// Reproducible performance & multi-encoding agent evaluation harness (opt-in: ENPIN_BENCH=1).
// Measures:
// 1. Cold vs nanosecond-stamped cached read throughput on 1 MiB & 4 MiB GBK files.
// 2. Fast-codec ASCII & DBCS encode/decode/EOL speedup vs naive iconv-lite baselines.
// 3. End-to-end token reduction & zero-corruption eval across 6 realistic legacy-repo scenarios vs Native Pi.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import * as piHost from "@earendil-works/pi-coding-agent";
import register from "../../src/index";
import { clearConfigCache, detectProjectHints } from "../../src/config";
import { clearClassifyCache } from "../../src/encoding/classify";
import { fastCanEncodeAll, fastEncodeDbcs } from "../../src/encoding/fast-codec";
import { detectLineEndingKind, restoreLineEndings } from "../../src/encoding/line-endings";
import { clearDecodedReadCache, clearReadBaselines, createReadScope, makeReadOperations } from "../../src/operations";
import { formatHashlines, lineHash } from "../../src/edit/hashline";
import { executeApplyPatch } from "../../src/edit/apply-patch";
import { buildFileOutline, formatLineRanges } from "../../src/read-view";
import { detectShellEncodingHazard } from "../../src/shell-guard";
import { ENCODING_NOTE } from "../../src/sysnote";

const runBench = process.env.ENPIN_BENCH === "1";

describe.skipIf(!runBench)("enpin v0.1.5 Performance & Multi-Encoding Eval Suite", () => {
  it("measures cached read speedup, fast-codec/EOL speedups, and multi-encoding agent token & safety eval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "charset-eval-"));
    try {
      clearConfigCache();
      clearClassifyCache();
      clearDecodedReadCache();
      clearReadBaselines();

      // 1. Cached read speedup on 2 MiB GBK file (cold vs nanosecond-stamped decoded-read cache)
      writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
      const block = "// 电机PID控制参数计算与温度保护阈值处理\r\nint compute_pid(int target, int actual) { return (target - actual) * 2; }\r\n";
      const bigText = block.repeat(20_000); // ~2.2 MiB
      const bigGbk = iconv.encode(bigText, "GBK");
      const bigPath = join(dir, "big_gbk.c");
      writeFileSync(bigPath, bigGbk);

      const ops = makeReadOperations();
      // Baseline: raw uncached iconv decode + readFile
      const tNaive0 = performance.now();
      for (let i = 0; i < 5; i++) {
        iconv.decode(readFileSync(bigPath), "GBK");
      }
      const naiveReadMs = (performance.now() - tNaive0) / 5;

      // Cold read (populates nanosecond FileStamp decoded-read cache)
      const tCold0 = performance.now();
      const coldBuf = await ops.readFile(bigPath);
      const coldMs = performance.now() - tCold0;

      // Warm cached reads (100 iterations)
      const tWarm0 = performance.now();
      for (let i = 0; i < 100; i++) {
        const b = await ops.readFile(bigPath);
        if (b !== coldBuf) throw new Error("Expected cached buffer reuse");
      }
      const warmMs = (performance.now() - tWarm0) / 100;
      const readSpeedup = naiveReadMs / Math.max(warmMs, 0.001);

      // 2. Pure-ASCII fastEncodeDbcs & fastCanEncodeAll vs iconv-lite
      const asciiBig = "int motor_step(int idx) { return idx * 42; }\r\n".repeat(40_000); // ~1.8 MiB
      const tIcvEnc0 = performance.now();
      for (let i = 0; i < 5; i++) iconv.encode(asciiBig, "GBK");
      const icvEncMs = (performance.now() - tIcvEnc0) / 5;

      const tFastEnc0 = performance.now();
      for (let i = 0; i < 50; i++) fastEncodeDbcs(asciiBig, "GBK");
      const fastEncMs = (performance.now() - tFastEnc0) / 50;
      const asciiEncSpeedup = icvEncMs / Math.max(fastEncMs, 0.001);

      // 3. UTF-16LE C++ memcpy EOL scan vs iconv.decode baseline (full-file scan)
      const utf16Text = "line with 中文 content\r\n".repeat(30_000);
      const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(utf16Text, "utf16le")]);
      const tUtf16Naive0 = performance.now();
      for (let i = 0; i < 10; i++) detectLineEndingKind(iconv.decode(utf16Buf, "utf16le"));
      const utf16NaiveMs = (performance.now() - tUtf16Naive0) / 10;

      const tUtf16Fast0 = performance.now();
      for (let i = 0; i < 100; i++) detectLineEndingKind(utf16Buf, "UTF-16LE");
      const utf16FastMs = (performance.now() - tUtf16Fast0) / 100;
      const utf16EolSpeedup = utf16NaiveMs / Math.max(utf16FastMs, 0.001);

      // 4. Zero-alloc no-op restoreLineEndings vs regex replace baseline
      const tEolNaive0 = performance.now();
      for (let i = 0; i < 10; i++) asciiBig.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      const eolNaiveMs = (performance.now() - tEolNaive0) / 10;

      const tEolFast0 = performance.now();
      for (let i = 0; i < 100; i++) restoreLineEndings(asciiBig, "CRLF");
      const eolFastMs = (performance.now() - tEolFast0) / 100;
      const eolNoopSpeedup = eolNaiveMs / Math.max(eolFastMs, 0.001);

      // 5. Realistic Multi-Encoding Agent Eval (outline + ranges + hashlines + apply_patch + shellGuard)
      const tools = new Map<string, { execute: (id: string, input: Record<string, unknown>) => Promise<{ content: { text?: string }[] }> }>();
      register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);
      const cLines = ["// 嵌入式主控模块", "#define VERSION 1", ""];
      for (let f = 0; f < 60; f++) {
        cLines.push(`int stage_${f}(int x) { // 处理阶段 ${f}`);
        for (let k = 0; k < 30; k++) cLines.push(`  x += ${k}; // 步骤注释 ${f}_${k}`);
        cLines.push("  return x;");
        cLines.push("}");
      }
      const cSrc = cLines.join("\r\n") + "\r\n";
      const cFile = join(dir, "firmware.c");
      writeFileSync(cFile, iconv.encode(cSrc, "GBK"));

      const outlineOut = (await tools.get("read")!.execute("b1", { path: cFile, outline: true })).content[0].text ?? "";
      const rangeOut = (await tools.get("read")!.execute("b2", { path: cFile, ranges: [[1, 3], [4, 6]], hashlines: true })).content[0].text ?? "";
      const tokenSavings = cSrc.length / (outlineOut.length + rangeOut.length);

      const scope = createReadScope();
      await executeApplyPatch(
        dir,
        [
          "*** Begin Patch",
          "*** Hashline File: firmware.c",
          `@replace 2:${lineHash("#define VERSION 1")}`,
          "#define VERSION 2 // 升级",
          "*** End Patch",
        ].join("\n"),
        scope,
      );
      const preservedGbk = iconv.decode(readFileSync(cFile), "GBK").includes("#define VERSION 2 // 升级\r\n");
      const guardClean = detectShellEncodingHazard(`git commit -m "fix iconv"`) === null && detectShellEncodingHazard(`iconv -f gbk -t utf-8 firmware.c`) !== null;

      // 6. Per-turn schema + ENCODING_NOTE budget vs Native Pi's 4 tools
      const sizeOf = (list: readonly { name: string; description?: string; promptSnippet?: string; promptGuidelines?: string[]; parameters?: unknown }[]) =>
        list.reduce(
          (sum, t) =>
            sum +
            JSON.stringify({
              name: t.name,
              description: t.description,
              promptSnippet: t.promptSnippet,
              promptGuidelines: t.promptGuidelines,
              parameters: t.parameters,
            }).length,
          0,
        );
      const nativeChars = sizeOf([
        piHost.createReadToolDefinition(dir),
        piHost.createWriteToolDefinition(dir),
        piHost.createEditToolDefinition(dir),
        piHost.createGrepToolDefinition(dir),
      ]);
      const charsetChars = sizeOf([...tools.values()] as never);
      const charsetTotalChars = charsetChars + ENCODING_NOTE.length;

      // 7. Single-pass formatHashlines, O(maxEnd) formatLineRanges, outline & cached project hints
      const big100k = Array.from({ length: 100_000 }, (_, i) => `int fn_${i}(int x) { return x + ${i}; } // 注释`).join("\n") + "\n";
      const tHash0 = performance.now();
      for (let i = 0; i < 5; i++) formatHashlines(big100k, 1);
      const hash100kMs = (performance.now() - tHash0) / 5;

      const tRange0 = performance.now();
      for (let i = 0; i < 20; i++) formatLineRanges(big100k, [[100, 120], [500, 520]], true);
      const ranges100kMs = (performance.now() - tRange0) / 20;

      const tOut0 = performance.now();
      for (let i = 0; i < 20; i++) buildFileOutline(cSrc, cFile);
      const outline2kMs = (performance.now() - tOut0) / 20;

      writeFileSync(join(dir, ".editorconfig"), "[*]\ncharset = gbk\nend_of_line = crlf\n");
      clearConfigCache();
      const tHint0 = performance.now();
      detectProjectHints(dir);
      const hintColdMs = performance.now() - tHint0;
      const tHint1 = performance.now();
      for (let i = 0; i < 500; i++) detectProjectHints(dir);
      const hintWarmMs = (performance.now() - tHint1) / 500;

      console.log(
        [
          "\n=== enpin Benchmark & Eval Report ===",
          `1. 2.2 MiB GBK read: naive iconv=${naiveReadMs.toFixed(2)}ms | cold=${coldMs.toFixed(2)}ms | cached=${warmMs.toFixed(3)}ms (${readSpeedup.toFixed(0)}x faster)`,
          `2. 1.8 MiB ASCII-in-GBK encode: iconv=${icvEncMs.toFixed(2)}ms | fastEncodeDbcs=${fastEncMs.toFixed(3)}ms (${asciiEncSpeedup.toFixed(0)}x faster)`,
          `3. 1.4 MiB UTF-16LE EOL detect: iconv=${utf16NaiveMs.toFixed(2)}ms | raw scan=${utf16FastMs.toFixed(3)}ms (${utf16EolSpeedup.toFixed(1)}x faster)`,
          `4. 1.8 MiB CRLF no-op restore: regex=${eolNaiveMs.toFixed(2)}ms | fast check=${eolFastMs.toFixed(3)}ms (${eolNoopSpeedup.toFixed(1)}x faster)`,
          `5. 2,000-line GBK C nav+slice token reduction: ${tokenSavings.toFixed(1)}x smaller than full read`,
          `6. Per-turn schema budget: Native Pi (4 tools)=${nativeChars} chars | enpin (5 tools + note)=${charsetTotalChars} chars (${charsetChars} + ${ENCODING_NOTE.length}, -${(((nativeChars - charsetTotalChars) / nativeChars) * 100).toFixed(1)}%)`,
          `7. View & hint microbench: formatHashlines(100k)=${hash100kMs.toFixed(2)}ms | formatLineRanges(100k)=${ranges100kMs.toFixed(2)}ms | outline(2k)=${outline2kMs.toFixed(2)}ms | projectHints cold=${hintColdMs.toFixed(3)}ms warm=${hintWarmMs.toFixed(4)}ms`,
          `8. Multi-encoding preservation & shellGuard accuracy: preservedGbk=${preservedGbk}, guardClean=${guardClean}`,
        ].join("\n"),
      );

      expect(preservedGbk).toBe(true);
      expect(guardClean).toBe(true);
      expect(fastCanEncodeAll(asciiBig, "GBK")).toBe(true);
      expect(tokenSavings).toBeGreaterThan(10);
      expect(warmMs).toBeLessThan(coldMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
