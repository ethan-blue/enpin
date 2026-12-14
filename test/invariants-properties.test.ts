// Deterministic property-based tests encoding every major historical bug class and core invariant:
// 1. Lossless encode/decode round-trip & UTF-8 non-regression across CJK + UTF-16 + UTF-8 codecs.
// 2. Line-ending detection parity and restoreLineEndings strict idempotence across arbitrary \r/\n/\r\n inputs.
// 3. No-op edit zero-mutation & Gate 1/3/stale/NUL/surrogate non-destructive + zero-orphan-dir guarantees.
// 4. Write/edit/undo exact bit-for-bit inverse property and dry-run zero-side-effect invariant.
// 5. Shell-guard guaranteed bounded termination over adversarial redirect/quote/substitution fuzz inputs.
// 6. Zero-config UTF-8-native format isolation vs C-family sibling inheritance.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { clearConfigCache } from "../src/config";
import { classifyBuffer, clearClassifyCache, exactRoundTrip } from "../src/encoding/classify";
import { canEncodeAll, decodeToUtf8, encodeFromUtf8 } from "../src/encoding/converter";
import { detectLineEndingKind, dominantLineEndingStyle, restoreLineEndings } from "../src/encoding/line-endings";
import { planEdits, planWholeFile } from "../src/edit/plan";
import { planHashlineEdits, formatHashlines } from "../src/edit/hashline";
import { clearJournal, undoWrite } from "../src/journal";
import { clearDecodedReadCache, clearReadBaselines, createReadScope, makeReadOperations, writeFileDetailed } from "../src/operations";
import { detectShellEncodingHazard } from "../src/shell-guard";

// Deterministic PRNG (Mulberry32) so every property run is 100% reproducible across OS and CI.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function refDetectEol(text: string): "CRLF" | "LF" | "MIXED" | "NONE" {
  let hasCrlf = false;
  let hasLf = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      if (i > 0 && text[i - 1] === "\r") hasCrlf = true;
      else hasLf = true;
    }
  }
  if (hasCrlf && hasLf) return "MIXED";
  if (hasCrlf) return "CRLF";
  if (hasLf) return "LF";
  return "NONE";
}

describe("Property tests for historical bug classes & implicit invariants", () => {
  let dir: string;

  beforeEach(() => {
    clearConfigCache();
    clearClassifyCache();
    clearDecodedReadCache();
    clearReadBaselines();
    clearJournal();
    dir = mkdtempSync(path.join(tmpdir(), "enpin-prop-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("Property 1: decode(encode(s, enc), enc) === s and exactRoundTrip holds across 120 randomized multi-script texts", () => {
    const rand = mulberry32(0x20261206);
    const corpora: Array<{ enc: string; tokens: string[] }> = [
      { enc: "GBK", tokens: ["int ", "motor_rpm = 100;", "// 嵌入式电机控制", "状态正常", "电流保护", "\r\n", "\n", " ", "0xFF"] },
      { enc: "GB18030", tokens: ["// 扩展汉字", "𠮷", "𠀀", "€", "电机", "value=1;", "\r\n", "\t"] },
      { enc: "Big5", tokens: ["// 繁體中文驅動程式", "硬體檢測", "設定完成", "int x=0;", "\r\n"] },
      { enc: "Shift_JIS", tokens: ["// モーター制御", "初期化処理", "稼働中", "return 0;", "\n"] },
      { enc: "EUC-KR", tokens: ["// 임베디드 모터 제어", "상태 점검", "완료", "int ok=1;", "\n"] },
      { enc: "UTF-16LE", tokens: ["; 配置", "Ċ", "𠮷", "speed=100", "\r\n"] },
      { enc: "UTF-16BE", tokens: ["; 設定", "Ċ", "𠮷", "power=20", "\r\n"] },
      { enc: "UTF-8", tokens: ["// UTF-8 ", "🚀", "✅", "中文", "日本語", "한국어", "\n", "\r\n"] },
    ];

    for (const { enc, tokens } of corpora) {
      for (let trial = 0; trial < 15; trial++) {
        const count = 4 + Math.floor(rand() * 24);
        let text = "";
        for (let i = 0; i < count; i++) text += tokens[Math.floor(rand() * tokens.length)];
        expect(canEncodeAll(text, enc)).toBe(true);
        const bytes = encodeFromUtf8(text, enc);
        expect(decodeToUtf8(bytes, enc)).toBe(text);
        if (!enc.startsWith("UTF-")) {
          expect(exactRoundTrip(bytes, enc)).toBe(true);
        }
        if (enc === "UTF-8") {
          const v = classifyBuffer(bytes, null);
          expect(v.kind === "utf8" || v.kind === "ascii").toBe(true);
        }
      }
    }
  });

  it("Property 2: EOL detection matches reference & restoreLineEndings is strictly idempotent over 200 randomized inputs", () => {
    const rand = mulberry32(0x19990401);
    const pieces = ["a", "中", "Ċ", "\r", "\n", "\r\n", "", "line"];
    for (let trial = 0; trial < 200; trial++) {
      const len = Math.floor(rand() * 18);
      let s = "";
      for (let i = 0; i < len; i++) s += pieces[Math.floor(rand() * pieces.length)];
      const expected = refDetectEol(s);
      expect(detectLineEndingKind(s)).toBe(expected);
      expect(detectLineEndingKind(Buffer.from(s, "utf8"), "UTF-8")).toBe(expected);
      const u16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
      expect(detectLineEndingKind(u16le, "UTF-16LE")).toBe(expected);

      for (const style of ["LF", "CRLF"] as const) {
        const once = restoreLineEndings(s, style);
        const twice = restoreLineEndings(once, style);
        expect(twice).toBe(once);
        const kindAfter = detectLineEndingKind(once);
        expect(kindAfter === style || kindAfter === "NONE").toBe(true);
      }

      if (expected === "CRLF" || expected === "LF") {
        expect(dominantLineEndingStyle(s)).toBe(expected);
      }
    }
  });

  it("Property 3: No-op plans never report changed, and rejected writes never mutate disk or create orphan directories", async () => {
    const scope = createReadScope();
    const gbkPath = path.join(dir, "guard.c");
    const origBytes = iconv.encode("// 嵌入式保护测试文件\r\nint x = 1;\r\n", "GBK");
    writeFileSync(gbkPath, origBytes);
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error" }));

    // No-op edit plans across all 3 planners always report changed=false.
    const text = "// 嵌入式保护测试文件\nint x = 1;\n";
    expect(planWholeFile(text, text).changed).toBe(false);
    expect(planEdits(text, [{ oldText: "int x = 1;", newText: "int x = 1;" }]).changed).toBe(false);
    const hl = formatHashlines(text);
    const anchor2 = /^2:([0-9a-f]{2})\|/.exec(hl.split("\n")[1])![1];
    expect(planHashlineEdits(text, [{ op: "replace", start: `2:${anchor2}`, content: "int x = 1;" }]).changed).toBe(false);

    // Every forbidden write class must throw BEFORE mutating disk bytes.
    const badPayloads = [
      "// 不可编码 emoji 🚀\r\nint x = 2;\r\n",
      "// 含 NUL 字节 \u0000\r\nint x = 2;\r\n",
      "// 孤立代理 \uD800\r\nint x = 2;\r\n",
    ];
    for (const payload of badPayloads) {
      await expect(writeFileDetailed(gbkPath, payload, scope)).rejects.toThrow();
      expect(readFileSync(gbkPath).equals(origBytes)).toBe(true);
    }

    // Stale expectedVersion also rejects without mutating disk.
    await expect(writeFileDetailed(gbkPath, "// 正常修改\r\nint x = 2;\r\n", scope, "0".repeat(40))).rejects.toThrow();
    expect(readFileSync(gbkPath).equals(origBytes)).toBe(true);

    // Rejected writes to nested nonexistent paths never create orphan directories.
    const orphanTarget = path.join(dir, "never_created", "deep", "bad.c");
    await expect(writeFileDetailed(orphanTarget, "// emoji 🚀\n", scope)).rejects.toThrow();
    expect(existsSync(path.join(dir, "never_created"))).toBe(false);
  });

  it("Property 4: dryRun undo is side-effect-free and real undo is an exact bit-for-bit inverse across chained writes", async () => {
    const scope = createReadScope();
    const readOps = makeReadOperations();
    const file = path.join(dir, "chain.c");
    const v0 = iconv.encode("// 初始版本电机控制模块\r\nint rpm = 100;\r\n", "GBK");
    writeFileSync(file, v0);

    await readOps.readFile(file);
    const w1 = await writeFileDetailed(file, "// 第二版本电机控制模块\nint rpm = 200;\n", scope);
    const v1 = readFileSync(file);
    expect(v1.equals(iconv.encode("// 第二版本电机控制模块\r\nint rpm = 200;\r\n", "GBK"))).toBe(true);

    const w2 = await writeFileDetailed(file, "// 第三版本电机控制模块\nint rpm = 300;\n", scope, w1.version);
    const v2 = readFileSync(file);
    expect(w2.applied).toBe(true);

    // Dry-run undo leaves v2 intact and does not consume the journal entry.
    const dry = await undoWrite(undefined, dir, scope, { dryRun: true });
    expect(dry.ok).toBe(true);
    expect(readFileSync(file).equals(v2)).toBe(true);

    // Real undo #1 -> exact v1; real undo #2 -> exact v0.
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(file).equals(v1)).toBe(true);
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(file).equals(v0)).toBe(true);
  });

  it("Property 5: shellGuard terminates cleanly without throwing across 150 adversarial redirect/quoting/process-sub strings", () => {
    const rand = mulberry32(0xdeadbeef);
    const atoms = [
      "echo hi", "cat", "sed -i 's/a/b/' a.c", "<", "0<", "<>", "<<<", ">", ">>", "2>&1",
      "<(cat a.c)", ">(tee b.c)", "|", "&&", ";", "'unclosed", '"unclosed', "\\\\", "  ", "\t", "motor[1].c",
    ];
    for (let trial = 0; trial < 150; trial++) {
      const n = 1 + Math.floor(rand() * 10);
      let cmd = "";
      for (let i = 0; i < n; i++) cmd += (i ? " " : "") + atoms[Math.floor(rand() * atoms.length)];
      const res = detectShellEncodingHazard(cmd);
      expect(res === null || typeof res.rule === "string").toBe(true);
    }
  });

  it("Property 6: zero-config UTF-8-native formats stay UTF-8 inside a GBK+CRLF C directory while C siblings inherit GBK+CRLF", async () => {
    const scope = createReadScope();
    writeFileSync(path.join(dir, "motor.c"), iconv.encode("// 嵌入式电机驱动主程序\r\nint a = 1;\r\n", "GBK"));
    writeFileSync(path.join(dir, "motor.h"), iconv.encode("// 嵌入式电机驱动头文件\r\n#define A 1\r\n", "GBK"));

    const utf8Exts = [".json", ".toml", ".yaml", ".yml", ".ts", ".tsx", ".mjs", ".rs", ".go", ".md", ".svg"];
    for (const ext of utf8Exts) {
      const p = path.join(dir, `sample${ext}`);
      const content = `// UTF-8 原生格式测试 🚀 ${ext}\n`;
      const res = await writeFileDetailed(p, content, scope);
      expect(res.encoding, ext).toBe("UTF-8");
      expect(readFileSync(p).toString("utf8")).toBe(content);
    }

    // New C sibling in the exact same directory still inherits GBK + CRLF.
    const newC = path.join(dir, "driver.c");
    const cRes = await writeFileDetailed(newC, "// 新建驱动模块\nint b = 2;\n", scope);
    expect(cRes.encoding).toBe("GBK");
    expect(cRes.eol).toBe("CRLF");
    expect(readFileSync(newC).equals(iconv.encode("// 新建驱动模块\r\nint b = 2;\r\n", "GBK"))).toBe(true);
  });
});
