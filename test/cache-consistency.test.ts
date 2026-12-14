// Tests for unified FileStamp cache evidence, cross-cache invalidation, async hot paths,
// grep cold-hit single-read reuse, and HASH_MISMATCH context deduplication.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import {
  clearConfigCache,
  configGeneration,
  findNearestConfig,
  inferAdaptiveRule,
  inferAdaptiveRuleAsync,
} from "../src/config";
import { clearClassifyCache, classifyBuffer, classifyFileWithRaw, FULL_SCAN_LIMIT } from "../src/encoding/classify";
import { fileStampKey, sameFileStamp, stampFromStat } from "../src/encoding/file-stamp";
import { findRg, findRgAsync, resetRgCache, searchFiles } from "../src/grep";
import { clearJournal, undoWrite } from "../src/journal";
import { clearEncodingNotes } from "../src/notify";
import { clearReadBaselines, createReadScope, makeWriteOperations } from "../src/operations";
import { _resetOsEncodingCache, osConsoleEncoding, osConsoleEncodingAsync } from "../src/shell";
import { lineHash, planHashlineEdits } from "../src/edit/hashline";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "charset-cache-"));
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Unified FileStamp evidence & cross-cache invalidation", () => {
  it("keeps on-disk candidate order and full scanner evidence independent of earlier callers", () => {
    const file = join(dir, "shared.c");
    for (const padding of [0, FULL_SCAN_LIMIT]) {
      const bytes = Buffer.concat([iconv.encode("温度", "GBK"), Buffer.alloc(padding, 32)]);
      writeFileSync(file, bytes);
      for (const candidateOrder of [["GBK", "GB18030"], ["GB18030", "GBK"], ["Big5", "EUC-KR"]]) {
        for (const exhaustive of [true, "all", true] as const) {
          const options = { candidateOrder, exhaustive };
          const fromDisk = classifyFileWithRaw(file, null, options).verdict;
          const fresh = classifyBuffer(Buffer.from(bytes), null, options);
          expect(fromDisk).toEqual(fresh);
          if (exhaustive === "all") expect(fromDisk.exhaustive).toBe(true);
        }
      }
    }
  });
  it("distinguishes changes across dev, ino, size, mtimeMs, and ctimeMs", () => {
    const base = stampFromStat({ dev: 1, ino: 100, size: 50, mtimeMs: 1000, ctimeMs: 1000 });
    expect(sameFileStamp(base, stampFromStat({ dev: 1, ino: 100, size: 50, mtimeMs: 1000, ctimeMs: 1000 }))).toBe(true);
    expect(sameFileStamp(base, stampFromStat({ dev: 1, ino: 101, size: 50, mtimeMs: 1000, ctimeMs: 1000 }))).toBe(false);
    expect(sameFileStamp(base, stampFromStat({ dev: 1, ino: 100, size: 50, mtimeMs: 1000, ctimeMs: 1001 }))).toBe(false);
    expect(sameFileStamp(base, stampFromStat({ dev: 2, ino: 100, size: 50, mtimeMs: 1000, ctimeMs: 1000 }))).toBe(false);
    expect(fileStampKey(base)).toBe("1:100:50:1000:1000");
  });

  it("invalidates directory sibling inference immediately on write and config cache on .enpin.json undo", async () => {
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    const sibA = join(dir, "a.c");
    const target = join(dir, "new.c");

    // Empty dir infers UTF-8 and caches the sibling inference entry.
    expect((await inferAdaptiveRuleAsync(target, null)).sourceEncoding).toBe("UTF-8");

    // Write a GBK sibling via raw disk + write tool -> write invalidates sibling inference for `dir`.
    writeFileSync(sibA, iconv.encode("/* 中文旧注释 */\r\nint a = 1;\r\n", "GBK"));
    await w.writeFile(sibA, "/* 中文新注释 */\r\nint a = 2;\r\n");

    const inferred = await inferAdaptiveRuleAsync(target, null);
    expect(inferred.sourceEncoding).toBe("GBK");
    expect(inferred.newFileLineEnding).toBe("CRLF");

    // Mutate .enpin.json via write tool and then undo it: config cache & generation must refresh on BOTH.
    const cfgPath = join(dir, ".enpin.json");
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK" }));
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("GBK");
    const genBefore = configGeneration();

    await w.writeFile(cfgPath, JSON.stringify({ sourceEncoding: "Big5" }));
    expect(configGeneration()).toBeGreaterThan(genBefore);
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("Big5");

    const genAfterWrite = configGeneration();
    const undone = await undoWrite(cfgPath, dir, scope);
    expect(undone.ok).toBe(true);
    expect(configGeneration()).toBeGreaterThan(genAfterWrite);
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("GBK");
    expect(readFileSync(cfgPath, "utf8")).toContain("GBK");
  });

  it("reuses cold-miss raw bytes in grep across MULTIPLE cold GBK files so each file is read at most once", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const files = [join(dir, "alpha.c"), join(dir, "beta.c"), join(dir, "gamma.c")];
    for (let i = 0; i < files.length; i++) {
      const body = `// 前置行 ${i}\r\nint speed_${i} = 100; // 核心报警\r\n// 后置行 ${i}\r\n`;
      writeFileSync(files[i], iconv.encode(body, "GBK"));
    }

    // Verify classifyFileWithRaw returns raw bytes on cold miss and null on warm hit.
    const cold = classifyFileWithRaw(files[0], { sourceEncoding: "GBK" }, { exhaustive: false });
    expect(cold.raw).not.toBeNull();
    expect(cold.stamp).toEqual(stampFromStat(statSync(files[0], { bigint: true })));
    const warm = classifyFileWithRaw(files[0], { sourceEncoding: "GBK" }, { exhaustive: false });
    expect(warm.raw).toBeNull();

    // Clear classify cache and count fs.readFileSync calls on every file during a multi-file context=1 grep.
    clearClassifyCache();
    const readCounts = new Map<string, number>(files.map((f) => [f, 0]));
    const origRead = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof origRead>) => {
      const p = String(args[0]);
      if (readCounts.has(p)) readCounts.set(p, readCounts.get(p)! + 1);
      return origRead(...args);
    });
    syncBuiltinESMExports();
    try {
      const res = await searchFiles(dir, { pattern: "核心报警", literal: true, context: 1 });
      expect(res).not.toBeNull();
      expect(res!.text).toContain("alpha.c:2: int speed_0 = 100; // 核心报警");
      expect(res!.text).toContain("beta.c:2: int speed_1 = 100; // 核心报警");
      expect(res!.text).toContain("gamma.c:2: int speed_2 = 100; // 核心报警");
      expect(res!.text).toContain("alpha.c-1- // 前置行 0");
      expect(res!.text).toContain("gamma.c-3- // 后置行 2");
      // Every cold file must share ONE disk read across classify + LineSource construction (never 2).
      for (const f of files) {
        expect(readCounts.get(f), f).toBe(1);
      }
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("bumps configGeneration and reloads when .enpin.json is modified or deleted externally", async () => {
    const cfgPath = join(dir, ".enpin.json");
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK" }));
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("GBK");
    const gen1 = configGeneration();

    // External modification with different length changes FileStamp -> must bump generation automatically.
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "Big5", protectUtf8: true }));
    expect((await findNearestConfig(dir))?.config.sourceEncoding).toBe("Big5");
    const gen2 = configGeneration();
    expect(gen2).toBeGreaterThan(gen1);

    // External deletion -> must bump generation and return null.
    rmSync(cfgPath);
    expect(await findNearestConfig(dir)).toBeNull();
    expect(configGeneration()).toBeGreaterThan(gen2);
  });
});

describe("Async hot-path parity & diagnostic deduplication", () => {
  it("keeps async inferAdaptiveRuleAsync, findRgAsync, and osConsoleEncodingAsync identical to sync counterparts", async () => {
    const gbkFile = join(dir, "legacy.c");
    writeFileSync(gbkFile, iconv.encode("/* 中文 */\r\nint x = 1;\r\n", "GBK"));
    const syncRule = inferAdaptiveRule(join(dir, "fresh.c"), null);
    clearConfigCache();
    const asyncRule = await inferAdaptiveRuleAsync(join(dir, "fresh.c"), null);
    expect(asyncRule.sourceEncoding).toBe(syncRule.sourceEncoding);
    expect(asyncRule.newFileLineEnding).toBe(syncRule.newFileLineEnding);

    resetRgCache();
    const [rg1, rg2] = await Promise.all([findRgAsync(), findRgAsync()]);
    expect(rg1).toBe(rg2);
    expect(rg1).toBe(findRg());

    _resetOsEncodingCache();
    const osAsync = await osConsoleEncodingAsync();
    expect(osAsync).toBe(osConsoleEncoding());
  });

  it("deduplicates overlapping surrounding context lines across adjacent HASH_MISMATCH diagnostics", () => {
    const lines = ["line1", "line2", "line3", "line4", "line5", "line6"];
    const src = lines.join("\n") + "\n";
    const badHash = (s: string) => (lineHash(s) === "00" ? "ff" : "00");
    let msg = "";
    try {
      planHashlineEdits(src, [
        { op: "replace", start: `3:${badHash("line3")}`, content: "x" },
        { op: "replace", start: `4:${badHash("line4")}`, content: "y" },
      ]);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("HASH_MISMATCH");
    // Both target lines appear with `>` marker, while shared context line `2:<hash>|line2` appears only once.
    expect(msg).toContain(`>3:${lineHash("line3")}|line3`);
    expect(msg).toContain(`>4:${lineHash("line4")}|line4`);
    const line2Count = msg.split(`2:${lineHash("line2")}|line2`).length - 1;
    expect(line2Count).toBe(1);
  });
});
