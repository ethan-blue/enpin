import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearConfigCache,
  durabilityFromEnv,
  findNearestConfig,
  findNearestConfigSync,
  inferAdaptiveRuleAsync,
  parseConfigText,
  resolveFileRule,
  resolveOverrideEncoding,
} from "../src/config";

let root: string;
beforeEach(() => {
  clearConfigCache();
  root = mkdtempSync(join(tmpdir(), "cfg-"));
});

describe("findNearestConfig", () => {
  it("prefers the nearest policy, then Enpin over the legacy name in the same directory", async () => {
    const dir = join(root, "nested");
    mkdirSync(dir);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8" }));
    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    expect(findNearestConfigSync(dir)?.config.sourceEncoding).toBe("GBK");
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("GBK");
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "Big5" }));
    expect((await findNearestConfig(dir))?.configPath).toBe(join(dir, ".enpin.json"));
    expect(findNearestConfigSync(dir)?.configPath).toBe(join(dir, ".enpin.json"));
  });
  it("returns null when no config anywhere up the tree", async () => {
    const deep = join(root, "a", "b");
    mkdirSync(deep, { recursive: true });
    expect(await findNearestConfig(deep)).toBeNull();
  });

  it("finds .enpin.json in the same dir", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const found = await findNearestConfig(root);
    expect(found?.config.sourceEncoding).toBe("GBK");
    expect(found?.configDir).toBe(root);
  });

  it("picks the deepest (nearest) config when nested", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GB18030" }));
    const sub = join(root, "legacy");
    mkdirSync(sub);
    writeFileSync(join(sub, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const found = await findNearestConfig(sub);
    expect(found?.config.sourceEncoding).toBe("GBK");
    expect(found?.configDir).toBe(sub);
  });

  it("applies defaults for missing fields", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const found = await findNearestConfig(root);
    expect(found?.config.readStrategy).toBe("auto");
    expect(found?.config.unmappable).toBe("error");
    expect(found?.config.verifyWrite).toBe(true);
    expect(found?.config.protectUtf8).toBe(true);
  });
});

describe("resolveOverrideEncoding", () => {
  it("override glob is relative to configDir; most specific wins", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({
      sourceEncoding: "GB18030",
      overrides: [
        { pattern: "docs/**", encoding: "UTF-8" },
        { pattern: "docs/legacy/*.c", encoding: "GBK" },
      ],
    }));
    const found = (await findNearestConfig(root))!;
    expect(resolveOverrideEncoding(join(root, "docs", "readme.md"), found)).toBe("UTF-8");
    expect(resolveOverrideEncoding(join(root, "docs", "legacy", "x.c"), found)).toBe("GBK");
    expect(resolveOverrideEncoding(join(root, "src", "main.c"), found)).toBe("GB18030");
  });
});

describe("durability", () => {
  it("leaves durability null when neither root nor override sets it", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const found = (await findNearestConfig(root))!;
    expect(found.config.durability).toBeUndefined();
    expect(resolveFileRule(join(root, "a.c"), found).durability).toBeNull();
  });

  it("resolves a root tier for every path under the config", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", durability: "write-through" }));
    const found = (await findNearestConfig(root))!;
    expect(resolveFileRule(join(root, "src", "main.c"), found).durability).toBe("write-through");
  });

  it("override durability wins over the root tier", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({
      sourceEncoding: "GB18030",
      durability: "strict",
      overrides: [{ pattern: "cache/**", encoding: "UTF-8", durability: "write-through" }],
    }));
    const found = (await findNearestConfig(root))!;
    expect(resolveFileRule(join(root, "cache", "hot.bin"), found).durability).toBe("write-through");
    expect(resolveFileRule(join(root, "src", "main.c"), found).durability).toBe("strict");
  });

  it("accepts Rust alias labels and drops invalid tiers with a warning", () => {
    const { config, warnings } = parseConfigText(
      JSON.stringify({
        sourceEncoding: "GBK",
        durability: " Strict ",
        overrides: [{ pattern: "*.tmp", encoding: "UTF-8", durability: "balanced" }],
      }),
      root,
    );
    expect(config.durability).toBe("strict");
    expect(config.overrides?.[0]?.durability).toBe("write-through");
    expect(warnings).toHaveLength(0);

    const bad = parseConfigText(JSON.stringify({ sourceEncoding: "GBK", durability: "turbo" }), root);
    expect(bad.config.durability).toBeUndefined();
    expect(bad.config.overrides).toBeUndefined();
    expect(bad.warnings.some((w) => w.includes("durability"))).toBe(true);
  });

  it("zero-config adaptive rules leave durability unset for the env default", async () => {
    const rule = await inferAdaptiveRuleAsync(join(root, "new.txt"));
    expect(rule.adaptive).toBe(true);
    expect(rule.durability).toBeNull();
  });

  it("durabilityFromEnv defaults to strict and only honors write-through aliases", () => {
    const prev = process.env.ENPIN_DURABILITY;
    try {
      delete process.env.ENPIN_DURABILITY;
      expect(durabilityFromEnv()).toBe("strict");
      for (const alias of ["write-through", "write_through", "normal", "balanced"]) {
        process.env.ENPIN_DURABILITY = alias;
        expect(durabilityFromEnv()).toBe("write-through");
      }
      process.env.ENPIN_DURABILITY = "turbo";
      expect(durabilityFromEnv()).toBe("strict");
    } finally {
      if (prev === undefined) delete process.env.ENPIN_DURABILITY;
      else process.env.ENPIN_DURABILITY = prev;
    }
  });
});
