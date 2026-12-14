import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { explainFileEncoding } from "../src/maintenance";

it("explains only proven complete adaptive UTF-8/GBK disagreement in the opt-in single-file check", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pc-check-ambiguity-"));
  const positive = Buffer.from("2f2f20c2a90d0a696e742072706d203d20343b0d0a", "hex");
  const cases = {
    "both.c": positive,
    "ascii.c": Buffer.from("// text\n"),
    "bom.c": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), positive]),
    "gbk.c": Buffer.from("2f2f20b5e7bbfa0a", "hex"),
    "late-conflict.c": Buffer.concat([positive, Buffer.from("// 中\n")]),
    "oversize.c": Buffer.concat([positive, Buffer.alloc(64 * 1024, 0x20)]),
  };
  try {
    for (const [name, raw] of Object.entries(cases)) {
      const target = path.join(root, name);
      await writeFile(target, raw);
      const shown = await explainFileEncoding(target, root, true);
      expect(shown.ok).toBe(true);
      expect(shown.text.includes("Encoding ambiguity (diagnostic only)")).toBe(name === "both.c");
      expect(shown.text).not.toMatch(/©|漏/);
      expect(await readFile(target)).toEqual(raw);
      if (name === "both.c") {
        expect((await explainFileEncoding(target, root)).text).not.toContain("diagnostic only");
      }
    }
    await writeFile(path.join(root, ".enpin.json"), '{"sourceEncoding":"UTF-8","overrides":[{"pattern":"both.c","encoding":"GBK","force":true}]}');
    const explicit = await explainFileEncoding(path.join(root, "both.c"), root, true);
    expect(explicit.text).toContain("Read encoding: GBK");
    expect(explicit.text).not.toContain("diagnostic only");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
