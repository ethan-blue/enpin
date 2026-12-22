import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  stripJsonComments,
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

describe("UTF-8 BOM policy files", () => {
  const policy = JSON.stringify({ sourceEncoding: "GBK", newFileLineEnding: "CRLF" });

  it("stripJsonComments drops exactly one leading BOM", () => {
    expect(stripJsonComments("\uFEFF" + policy)).toBe(policy);
    expect(stripJsonComments("\uFEFF// c\n" + policy)).toBe("\n" + policy);
    // A second BOM is malformed content, not an encoding marker, and must survive for JSON.parse to reject.
    expect(stripJsonComments("\uFEFF\uFEFF" + policy)).toBe("\uFEFF" + policy);
    expect(stripJsonComments(policy)).toBe(policy);
  });

  it("parses identically with and without a BOM across parseConfigText, findNearestConfig and findNearestConfigSync", async () => {
    const plain = parseConfigText(policy, root);
    const bom = parseConfigText("\uFEFF" + policy, root);
    expect(bom).toEqual(plain);
    expect(bom.warnings).toEqual([]);
    expect(bom.config.sourceEncoding).toBe("GBK");

    writeFileSync(join(root, ".enpin.json"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(policy, "utf8")]));
    expect(readFileSync(join(root, ".enpin.json"), "utf8").startsWith("\uFEFF")).toBe(true); // Node keeps the BOM when decoding
    const viaSync = findNearestConfigSync(root);
    const viaAsync = await findNearestConfig(root);
    for (const found of [viaSync, viaAsync]) {
      expect(found?.configPath).toBe(join(root, ".enpin.json"));
      expect(found?.warnings).toEqual([]);
      expect(found?.config.sourceEncoding).toBe("GBK");
      expect(found?.config.newFileLineEnding).toBe("CRLF");
    }
    expect(resolveFileRule(join(root, "a.c"), viaAsync!)).toMatchObject({ sourceEncoding: "GBK", newFileLineEnding: "CRLF" });
  });
});

describe("malformed overrides never disable the policy", () => {
  it("a non-array overrides value is reported as a warning and ignored while the rest of the policy applies", async () => {
    for (const bad of [{ "*.c": { encoding: "GBK" } }, "*.c", 42, true]) {
      clearConfigCache();
      const text = JSON.stringify({ sourceEncoding: "GBK", newFileLineEnding: "CRLF", overrides: bad });
      const direct = parseConfigText(text, root);
      expect(direct.config.sourceEncoding, JSON.stringify(bad)).toBe("GBK");
      expect(direct.config.newFileLineEnding, JSON.stringify(bad)).toBe("CRLF");
      expect(direct.config.overrides, JSON.stringify(bad)).toBeUndefined();
      expect(direct.warnings.some((w) => w.includes("overrides")), JSON.stringify(bad)).toBe(true);

      writeFileSync(join(root, ".enpin.json"), text);
      // Previously validation threw inside overrides.map, findNearestConfig swallowed it, and the directory
      // silently behaved as zero-config (policy dropped) for both the async and sync lookup paths.
      const found = await findNearestConfig(root);
      expect(found, JSON.stringify(bad)).not.toBeNull();
      expect(found?.configPath, JSON.stringify(bad)).toBe(join(root, ".enpin.json"));
      expect(found?.config.sourceEncoding, JSON.stringify(bad)).toBe("GBK");
      expect(found?.warnings?.some((w) => w.includes("overrides")), JSON.stringify(bad)).toBe(true);
      expect(findNearestConfigSync(root)?.config.sourceEncoding, JSON.stringify(bad)).toBe("GBK");
      expect(resolveFileRule(join(root, "a.c"), found!).sourceEncoding, JSON.stringify(bad)).toBe("GBK");
    }
  });

  it("null treats overrides as unset without a warning", () => {
    const { config, warnings } = parseConfigText(JSON.stringify({ sourceEncoding: "GBK", overrides: null }), root);
    expect(config.overrides).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("drops entries that are not objects with a non-empty string pattern instead of throwing", () => {
    const { config, warnings } = parseConfigText(
      JSON.stringify({ sourceEncoding: "GBK", overrides: [null, "*.c", { encoding: "GBK" }, "", { pattern: "docs/**", encoding: "UTF-8" }] }),
      root,
    );
    expect(config.overrides).toEqual([expect.objectContaining({ pattern: "docs/**", encoding: "UTF-8" })]);
    expect(warnings.filter((w) => w.includes("overrides["))).toHaveLength(4);
  });

  it("keeps encoding-less overrides effective (EOL, durability, force) and only warns when they set nothing", () => {
    const eolOnly = parseConfigText(
      JSON.stringify({ sourceEncoding: "GB18030", overrides: [{ pattern: "docs/**", newFileLineEnding: "LF" }] }),
      root,
    );
    expect(eolOnly.warnings).toEqual([]);
    expect(resolveFileRule(join(root, "docs", "a.md"), { ...eolOnly, configDir: root })).toMatchObject({
      sourceEncoding: "GB18030", newFileLineEnding: "LF",
    });

    const forceOnly = parseConfigText(JSON.stringify({ sourceEncoding: "GBK", overrides: [{ pattern: "*.c", force: true }] }), root);
    expect(forceOnly.warnings).toEqual([]);
    expect(resolveFileRule(join(root, "a.c"), { ...forceOnly, configDir: root })).toMatchObject({ sourceEncoding: "GBK", force: true });

    const inert = parseConfigText(JSON.stringify({ sourceEncoding: "GBK", overrides: [{ pattern: "*.c" }] }), root);
    expect(inert.warnings.some((w) => w.includes('"*.c"') && w.includes("不生效"))).toBe(true);
  });
});
