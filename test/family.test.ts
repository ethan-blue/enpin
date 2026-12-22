import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { classifyBuffer } from "../src/encoding/classify";
import { inferAdaptiveRule } from "../src/config";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope, makeReadOperations, makeWriteOperations } from "../src/operations";
import { clearEncodingNotes, drainEncodingNotes } from "../src/notify";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "charset-family-"));
  clearConfigCache(); clearClassifyCache(); clearEncodingNotes();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const code = (comment: string) => `/*\r\n * ${comment}\r\n */\r\n#include <stdio.h>\r\n\r\nint main(void)\r\n{\r\n    int value = 0; // ${comment}\r\n    return value;\r\n}\r\n`;
const cases: [string, string, string][] = [
  ["Big5", "Big5", code("這是一個測試程式，用來驗證編碼判定是否正確")],
  ["GBK", "GBK", code("这是一个测试程序，用来验证编码判定是否正确")],
  ["GB2312 -> GBK family", "GB2312", code("这是一个测试程序，用来验证编码判定是否正确")],
  ["Shift_JIS", "Shift_JIS", code("これはテストプログラムです。エンコード判定を確認します")],
  ["EUC-JP", "EUC-JP", code("これはテストプログラムです。エンコード判定を確認します")],
  ["EUC-KR", "EUC-KR", code("이것은 테스트 프로그램입니다. 인코딩 판정을 확인합니다")],
  ["short Korean", "EUC-KR", "// 한국어 텍스트 파일입니다\r\nint a = 1;\r\n"],
  ["short Cantonese in Big5", "Big5", "// 唔該幫我檢查一下呢個程式嘅編碼係唔係正確\r\nint a = 1;\r\n"],
  ["short Cantonese in GBK", "GBK", "// 唔该帮我检查一下呢个程序嘅编码系唔系正确\r\nint a = 1;\r\n"],
  ["GBK with Japanese kana", "GBK", "// 日本語のコメントを含む GBK 文件\r\nint main(void) { return 0; }\r\n"],
  ["kana-only EUC-JP katakana", "EUC-JP", "// アイウエ\r\nint a = 1;\r\n"],
  ["kana-only EUC-JP short", "EUC-JP", "// テスト\r\nint a = 1;\r\n"],
  ["kana-only EUC-JP katakana 2", "EUC-JP", "// ナニヌネノ\r\nint a = 1;\r\n"],
  ["kana-only EUC-JP hiragana", "EUC-JP", "// あいうえおかきくけこ\r\nint a = 1;\r\n"],
  ["half-width katakana Shift_JIS", "Shift_JIS", "// ｱｲｳｴｵｶ\r\nint a = 1;\r\n"],
  ["half-width katakana Shift_JIS word", "Shift_JIS", "// ﾃﾞｰﾀﾍﾞｰｽ\r\nint a = 1;\r\n"],
  ["kana-only Shift_JIS katakana", "Shift_JIS", "// カタカナ\r\nint a = 1;\r\n"],
  ["kana-only Shift_JIS short", "Shift_JIS", "// テストです\r\n"],
  ["kana-only Shift_JIS hiragana", "Shift_JIS", "// ひらがなです\r\nint a = 1;\r\n"],
];

describe("cross-family classification", () => {
  it.each(cases)("%s bytes are read as %s, not as the first candidate that round-trips", (_name, truth, text) => {
    const bytes = iconv.encode(text, truth);
    const verdict = classifyBuffer(bytes, null);
    const rule = inferAdaptiveRule(join(dir, "x.c"), bytes);
    // GB2312 is a GBK subset; the narrowest lossless GB-family codec is GBK.
    const expected = truth === "GB2312" ? "GBK" : truth;
    expect(rule.sourceEncoding).toBe(expected);
    expect(verdict.family).toBe(truth === "GB2312" || truth === "GBK" ? "GB" : truth);
    expect(verdict.crossFamilyAmbiguous).toBe(false);
    expect(iconv.decode(bytes, rule.sourceEncoding)).toBe(text);
  });

  it("marks bytes with no script evidence as ambiguous, warns on read and refuses non-ASCII writes but not ASCII ones", async () => {
    // Full-width punctuation exists in both GBK and Big5 with different bytes and offers no character evidence.
    const symbols = "！？「」（），。：； token\r\n";
    const file = join(dir, "symbols.txt");
    const bytes = iconv.encode(symbols, "Big5");
    writeFileSync(file, bytes);
    const verdict = classifyBuffer(bytes, null);
    expect(verdict.crossFamilyAmbiguous).toBe(true);

    const notes: string[] = [];
    const reader = makeReadOperations(() => {}, (n) => notes.push(n));
    await reader.readFile(file);
    expect(notes.some((n) => /无法确定真实编码/.test(n))).toBe(true);

    const w = makeWriteOperations();
    await expect(w.writeFile(file, symbols + "中文\r\n")).rejects.toThrow(/无法确定真实编码/);
    expect(readFileSync(file)).toEqual(bytes);

    const scope = createReadScope();
    await makeReadOperations((k, h) => scope.baselines.set(k, h)).readFile(file);
    const tool = createCharsetEditDefinition(dir, scope);
    await expect(tool.execute("e", { path: file, edits: [{ oldText: "token", newText: "中文" }] }, undefined, undefined, { cwd: dir } as never))
      .rejects.toThrow("AMBIGUOUS_ENCODING");
    expect(readFileSync(file)).toEqual(bytes);
    // ASCII replacements are identical in every encoding family and stay allowed.
    await tool.execute("a", { path: file, edits: [{ oldText: "token", newText: "TOKEN" }] }, undefined, undefined, { cwd: dir } as never);
    expect(readFileSync(file)).toEqual(iconv.encode(symbols.replace("token", "TOKEN"), "Big5"));
  });

  it("lets a declared encoding override the ambiguity", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "Big5" }));
    const file = join(dir, "symbols.txt");
    const bytes = iconv.encode("！？「」\r\n", "Big5");
    writeFileSync(file, bytes);
    await makeWriteOperations().writeFile(file, "！？「」中文\r\n");
    expect(readFileSync(file)).toEqual(iconv.encode("！？「」中文\r\n", "Big5"));
  });

  it("infers the family for new files from legacy siblings", () => {
    for (const [enc, text] of [["Big5", "int a = 1; // 這是繁體\r\n"], ["EUC-KR", "int a = 1; // 한국어 텍스트\r\n"], ["Shift_JIS", "int a = 1; // 日本語のテキスト\r\n"]] as const) {
      const d = mkdtempSync(join(tmpdir(), "charset-family-sib-"));
      try {
        for (let i = 0; i < 4; i++) writeFileSync(join(d, `s${i}.c`), iconv.encode(text, enc));
        expect(inferAdaptiveRule(join(d, "new.c"), null).sourceEncoding).toBe(enc);
      } finally { rmSync(d, { recursive: true, force: true }); }
    }
  });

  it("keeps the search and edit paths consistent with the family decision", async () => {
    const file = join(dir, "big5.c");
    const text = "int main(void)\r\n{\r\n    // 這是註解 NEEDLE\r\n    return 0;\r\n}\r\n";
    writeFileSync(file, iconv.encode(text, "Big5"));
    const scope = createReadScope();
    await makeReadOperations((k, h) => scope.baselines.set(k, h)).readFile(file);
    const tool = createCharsetEditDefinition(dir, scope);
    await tool.execute("e", { path: file, edits: [{ oldText: "這是註解", newText: "這是新的註解" }] }, undefined, undefined, { cwd: dir } as never);
    // The replacement is Big5-encoded and the untouched bytes are unchanged.
    const after = readFileSync(file);
    expect(iconv.decode(after, "Big5")).toBe(text.replace("這是註解", "這是新的註解"));
    expect(after.subarray(0, iconv.encode("int main(void)\r\n{\r\n    // ", "Big5").length)).toEqual(iconv.encode("int main(void)\r\n{\r\n    // ", "Big5"));
  });
});
