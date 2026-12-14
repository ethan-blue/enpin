import { expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createEncodingGrepDefinition, findRg, resetRgCache } from "../../src/grep";
import { clearConfigCache } from "../../src/config";
import { clearClassifyCache } from "../../src/encoding/classify";

it.skipIf(!findRg())("rejects wrong-pass regex hits and preserves GBK context, line numbers and limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "grep-mixed-"));
  const benchmark = !!process.env.CHARSET_GREP_TIMINGS;
  try {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8", autoCandidates: ["GB18030"], overrides: [
      { pattern: "*.c", encoding: "GBK" },
    ] }));
    const source = "中文";
    const wrong = iconv.decode(Buffer.from(source), "gb18030");
    const body = "line\r\n".repeat(benchmark ? 90000 : 8) + source + "\r\n";
    for (let i = 0; i < (benchmark ? 32 : 2); i++) writeFileSync(join(root, i + ".txt"), body);
    const gbk = iconv.encode("前文\r\n正确匹配\r\n后文\r\n", "gbk");
    const target = join(root, "target.c");
    writeFileSync(target, gbk);
    const tool = createEncodingGrepDefinition(root);
    clearClassifyCache();
    clearConfigCache();
    resetRgCache();
    const samples = [];
    for (let i = 0; i < (benchmark ? 16 : 1); i++) {
      const start = performance.now();
      const result = await tool.execute("grep", { pattern: wrong + "|正确匹配", context: 1, limit: 100 }, undefined, undefined, undefined as never);
      samples.push(performance.now() - start);
      expect(result.content).toEqual([{ type: "text", text: "target.c-1- 前文\ntarget.c:2: 正确匹配\ntarget.c-3- 后文" }]);
      expect(result.details?.searchedWith).toContain("GB18030");
    }
    const capped = await tool.execute("grep", { pattern: "正确匹配", literal: true, limit: 1 }, undefined, undefined, undefined as never);
    expect(capped.details?.matchLimitReached).toBe(1);
    expect(readFileSync(target)).toEqual(gbk);
    if (process.env.CHARSET_GREP_TIMINGS) writeFileSync(process.env.CHARSET_GREP_TIMINGS, JSON.stringify(samples));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
