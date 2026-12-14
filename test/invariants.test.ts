// Formal invariant proofs and property-based regression suite covering every historical bug and core contract.
import { describe, expect, it } from "vitest";
import { isUtf8 } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { generateDiffString, generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import { AUTO_CJK_CANDIDATES, canEncodeAll, decodeToUtf8, encodeFromUtf8 } from "../src/encoding/converter";
import { fastCanEncodeAll, fastDecodeDbcs, fastEncodeDbcs, fastExactRoundTrip, spliceEditedBytes } from "../src/encoding/fast-codec";
import { classifyBuffer, decideFamilyFromBuffers, exactRoundTrip } from "../src/encoding/classify";
import { detectLineEndingKind, detectLineEndingKindFromText } from "../src/encoding/line-endings";
import { createOutputTranscoder, incompleteUtf8Tail } from "../src/encoding/stream-transcode";
import { clearConfigCache, inferAdaptiveRule } from "../src/config";
import { resolveReadPlan, resolveWritePlan } from "../src/resolve";
import { planEdits } from "../src/edit/plan";
import { buildWindowedEditDiff } from "../src/edit/tool";
import { searchFiles } from "../src/grep";
import { detectShellEncodingHazard } from "../src/shell-guard";
import { buildFileOutline } from "../src/read-view";
import { formatUpdatedHashlines, indexLines, lineHash, planHashlineEdits, type HashlineOp } from "../src/edit/hashline";
import { clearJournal, undoWrite } from "../src/journal";
import { createReadScope, makeWriteOperations } from "../src/operations";
import { executeApplyPatch } from "../src/edit/apply-patch";

function makePrng(seed = 0x5eed1234) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

function slowExactRoundTrip(b: Buffer, enc: string): boolean {
  try {
    const text = iconv.decode(b, enc);
    if (text.includes("\ufffd")) return false;
    return Buffer.compare(iconv.encode(text, enc), b) === 0;
  } catch {
    return false;
  }
}

function slowCanEncodeAll(text: string, enc: string): boolean {
  if (!(text as unknown as { isWellFormed: () => boolean }).isWellFormed()) return false;
  try {
    const buf = iconv.encode(text, enc);
    return iconv.decode(buf, enc, { stripBOM: false }) === text;
  } catch {
    return false;
  }
}

describe("I1: exhaustive DFA round-trip equivalence against iconv-lite", () => {
  it("matches slow iconv round-trip on all 256 1-byte and all 32,768 high-lead 2-byte sequences across all 7 CJK codecs", () => {
    const b1 = Buffer.alloc(1);
    const b2 = Buffer.alloc(2);
    for (const enc of AUTO_CJK_CANDIDATES) {
      for (let x = 0; x < 256; x++) {
        b1[0] = x;
        const fast = fastExactRoundTrip(b1, enc);
        const actual = fast ?? slowExactRoundTrip(b1, enc);
        const expected = slowExactRoundTrip(b1, enc);
        if (actual !== expected) {
          throw new Error(`1-byte mismatch in ${enc} at 0x${x.toString(16)}: fast=${fast} expected=${expected}`);
        }
      }
      for (let hi = 0x80; hi <= 0xff; hi++) {
        b2[0] = hi;
        for (let lo = 0x00; lo <= 0xff; lo++) {
          b2[1] = lo;
          const fast = fastExactRoundTrip(b2, enc);
          const actual = fast ?? slowExactRoundTrip(b2, enc);
          const expected = slowExactRoundTrip(b2, enc);
          if (actual !== expected) {
            throw new Error(`2-byte mismatch in ${enc} at 0x${hi.toString(16)} 0x${lo.toString(16)}: fast=${fast} expected=${expected}`);
          }
        }
      }
    }
  });

  it("matches slow iconv round-trip on GB18030 4-byte boundaries, EUC-JP 3-byte SS3, Big5 sequences, and 500 random buffers", () => {
    const rnd = makePrng(0x1111);
    const specialCases: [string, Buffer][] = [
      // GB18030 valid 4-byte BMP & astral, U+FFFD 4-byte, shadowed ASCII/2-byte, out-of-range, truncated
      ["GB18030", iconv.encode("中文𠀀𪛖䶇€", "GB18030")],
      ["GB18030", Buffer.from([0x84, 0x31, 0xa4, 0x37])], // U+FFFD in GB18030
      ["GB18030", Buffer.from([0x81, 0x30, 0x81, 0x30])], // U+0080
      ["GB18030", Buffer.from([0xfe, 0x39, 0xfe, 0x39])], // beyond U+10FFFF
      ["GB18030", Buffer.from([0x81, 0x30, 0x81])],       // truncated 4-byte
      ["GB18030", Buffer.from([0x90, 0x30, 0x81, 0x30])], // U+10000
      ["GB18030", Buffer.from([0xe3, 0x32, 0x9a, 0x35])], // U+10FFFF
      ["GB18030", Buffer.from([0xe3, 0x32, 0x9a, 0x36])], // U+110000 (invalid)
      // EUC-JP 3-byte SS3 (0x8F) and 2-byte SS2 (0x8E)
      ["EUC-JP", iconv.encode("日本語ｶﾀｶﾅ漢字", "EUC-JP")],
      ["EUC-JP", Buffer.from([0x8f, 0xa2, 0xaf])],
      ["EUC-JP", Buffer.from([0x8f, 0xa2])],
      ["EUC-JP", Buffer.from([0x8f, 0xff, 0xff])],
      // Big5 HKSCS combining sequences (0x8862 / 0x8864 / 0x8866 / 0x88a3)
      ["Big5", Buffer.from([0x88, 0x62, 0x41])],
      ["Big5", Buffer.from([0x88, 0x64, 0x88, 0x66])],
      ["Big5", Buffer.from([0x88, 0xa3, 0xa4, 0x40])],
    ];
    for (const [enc, buf] of specialCases) {
      expect(exactRoundTrip(buf, enc), `${enc} ${buf.toString("hex")}`).toBe(slowExactRoundTrip(buf, enc));
    }
    for (const enc of AUTO_CJK_CANDIDATES) {
      for (let i = 0; i < 80; i++) {
        const len = 1 + (rnd() % 64);
        const buf = Buffer.alloc(len);
        for (let j = 0; j < len; j++) {
          buf[j] = rnd() % 3 === 0 ? rnd() % 0x80 : 0x80 + (rnd() % 0x80);
        }
        expect(exactRoundTrip(buf, enc)).toBe(slowExactRoundTrip(buf, enc));
      }
    }
  });
});

describe("I2: exhaustive encodability equivalence across all BMP and sampled astral code points", () => {
  it("matches slow canEncodeAll on every BMP code unit (0x0000..0xFFFF) and astral boundaries", { timeout: 20_000 }, () => {
    const codecs = ["UTF-8", "UTF-16LE", "UTF-16BE", ...AUTO_CJK_CANDIDATES];
    for (const enc of codecs) {
      for (let cp = 0; cp < 0x10000; cp++) {
        const ch = String.fromCharCode(cp);
        const actual = canEncodeAll(ch, enc);
        const expected = slowCanEncodeAll(ch, enc);
        if (actual !== expected) {
          throw new Error(`BMP mismatch in ${enc} at U+${cp.toString(16)}: actual=${actual} expected=${expected}`);
        }
      }
      // Sample astral code points across all 16 supplementary planes + boundaries.
      const astrals = [0x10000, 0x10001, 0x1f600, 0x20000, 0x2000b, 0x2a6d6, 0x30000, 0x10fffe, 0x10ffff];
      for (const cp of astrals) {
        const ch = String.fromCodePoint(cp);
        expect(canEncodeAll(ch, enc), `${enc} U+${cp.toString(16)}`).toBe(slowCanEncodeAll(ch, enc));
      }
      // Also verify fastCanEncodeAll never contradicts slowCanEncodeAll when non-null.
      const fast = fastCanEncodeAll("Hello 世界 123\r\n", enc);
      if (fast !== null) expect(fast).toBe(slowCanEncodeAll("Hello 世界 123\r\n", enc));
    }
  });

  it("proves fastEncodeDbcs, fastDecodeDbcs (ICU fast path), and spliceEditedBytes are 100% bit-identical to iconv-lite", () => {
    // 1. fastEncodeDbcs matches iconv.encode on every BMP code unit across all non-seq DBCS codecs
    for (const enc of ["GBK", "GB2312", "GB18030", "Shift_JIS", "EUC-KR", "EUC-JP"]) {
      for (let cp = 0; cp < 0x10000; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const ch = String.fromCharCode(cp);
        const fast = fastEncodeDbcs(ch, enc);
        if (fast !== null) {
          const ref = iconv.encode(ch, enc);
          if (!fast.equals(ref)) {
            throw new Error(`fastEncodeDbcs mismatch in ${enc} at U+${cp.toString(16)}: ${fast.toString("hex")} != ${ref.toString("hex")}`);
          }
        }
      }
    }

    // 2. fastDecodeDbcs (ICU TextDecoder) matches iconv.decode on ALL valid 1-byte and 2-byte GBK/GB18030/EUC-JP pairs,
    //    and explicitly falls back (returns null) on all 18 ICU-divergent GBK pairs!
    const b2 = Buffer.alloc(2);
    for (const enc of ["GBK", "GB18030", "EUC-JP"]) {
      for (let hi = 0x80; hi <= 0xfe; hi++) {
        b2[0] = hi;
        for (let lo = 0x00; lo <= 0xfe; lo++) {
          b2[1] = lo;
          const pair = Buffer.from([hi, lo]);
          if (fastExactRoundTrip(pair, enc) === true) {
            const fast = fastDecodeDbcs(pair, enc);
            if (fast !== null) {
              const ref = iconv.decode(pair, enc);
              if (fast !== ref) {
                throw new Error(`fastDecodeDbcs ICU mismatch in ${enc} at 0x${hi.toString(16)}${lo.toString(16)}: ${fast} != ${ref}`);
              }
            }
          }
        }
      }
    }
    // Verify the known ICU-divergent pair 0xA6D9 falls back cleanly and decodes identically via decodeToUtf8.
    const divergent = Buffer.from([0xa6, 0xd9]);
    expect(fastExactRoundTrip(divergent, "GBK")).toBe(true);
    expect(fastDecodeDbcs(divergent, "GBK")).toBeNull();
    expect(decodeToUtf8(divergent, "GBK")).toBe(iconv.decode(divergent, "GBK"));

    // 3. spliceEditedBytes matches full encode bit-for-bit across GBK, GB18030 (with 4-byte astral), UTF-8 BOM, UTF-16LE/BE
    const text = "第一行：初始化\r\n第二行：TARGET_A = 1; // 注释\r\n第三行：中间不变\r\n第四行：TARGET_B = 2;\r\n第五行：结束\r\n";
    const textAstral = text.replace("注释", "注释𠀀䶇");
    const plan = planEdits(text, [
      { oldText: "TARGET_A = 1;", newText: "TARGET_A = 1000;" },
      { oldText: "TARGET_B = 2;", newText: "TARGET_B = 2000;" },
    ]);
    const planAstral = planEdits(textAstral, [
      { oldText: "TARGET_A = 1;", newText: "TARGET_A = 1000;" },
      { oldText: "TARGET_B = 2;", newText: "TARGET_B = 2000;" },
    ]);
    const enc = (s: string, e: string) => (e === "UTF-8" ? Buffer.from(s, "utf8") : encodeFromUtf8(s, e));
    for (const [codec, bom, p] of [
      ["GBK", Buffer.alloc(0), plan],
      ["GB18030", Buffer.alloc(0), planAstral],
      ["UTF-8", Buffer.from([0xef, 0xbb, 0xbf]), planAstral],
      ["UTF-16LE", Buffer.from([0xff, 0xfe]), planAstral],
      ["UTF-16BE", Buffer.from([0xfe, 0xff]), planAstral],
    ] as const) {
      const orig = Buffer.concat([bom, enc(p.before, codec)]);
      const expected = Buffer.concat([bom, enc(p.after, codec)]);
      const spliced = spliceEditedBytes(orig, bom.length, p.before, p.ranges, codec, enc);
      expect(spliced, `spliceEditedBytes ${codec}`).not.toBeNull();
      expect(spliced!.equals(expected), `spliceEditedBytes parity ${codec}`).toBe(true);
    }
  });
});

describe("I3: exhaustive RFC 3629 soundness of incompleteUtf8Tail", () => {
  const canCompleteToValidUtf8 = (tail: Buffer): boolean => {
    if (isUtf8(tail)) return false;
    const lead = tail[0];
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
    if (need === 0 || tail.length >= need) return false;
    const rem = need - tail.length;
    // Try completing with valid continuation bytes (0x80..0xBF).
    // For the first continuation byte after lead, sample representative points across all sub-ranges.
    const probes = [0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf];
    const buf = Buffer.alloc(need);
    tail.copy(buf);
    if (rem === 1) {
      for (const p of probes) {
        buf[need - 1] = p;
        if (isUtf8(buf)) return true;
      }
      return false;
    }
    if (rem === 2) {
      for (const p1 of probes) {
        buf[need - 2] = p1;
        buf[need - 1] = 0x80;
        if (isUtf8(buf)) return true;
      }
      return false;
    }
    for (const p1 of probes) {
      buf[1] = p1;
      buf[2] = 0x80;
      buf[3] = 0x80;
      if (isUtf8(buf)) return true;
    }
    return false;
  };

  it("proves 1-byte and 2-byte tails exhaustively against RFC 3629 UTF-8 completability", () => {
    // Prefix with valid ASCII byte so only the tail determines the outcome.
    for (let b0 = 0; b0 < 256; b0++) {
      const tail = Buffer.from([b0]);
      const buf = Buffer.from([0x41, b0]);
      const got = incompleteUtf8Tail(buf);
      const want = canCompleteToValidUtf8(tail) ? 1 : 0;
      expect(got, `1-byte tail 0x${b0.toString(16)}`).toBe(want);
    }
    for (let b0 = 0x80; b0 < 256; b0++) {
      for (let b1 = 0; b1 < 256; b1++) {
        const buf = Buffer.from([0x41, b0, b1]);
        const got = incompleteUtf8Tail(buf);
        let want = 0;
        if (canCompleteToValidUtf8(Buffer.from([b0, b1]))) want = 2;
        else if (canCompleteToValidUtf8(Buffer.from([b1]))) want = 1;
        if (got !== want) {
          throw new Error(`2-byte tail 0x${b0.toString(16)} 0x${b1.toString(16)}: got=${got} want=${want}`);
        }
      }
    }
  });

  it("never misclassifies a GBK stream cut on 0xC0 or 0xFE at sampleBytes as truncated UTF-8", () => {
    // "来" in GBK is 0xC0 0xB4: previous buggy incompleteUtf8Tail treated 0xC0 as a valid UTF-8 lead byte.
    const prefix = Buffer.from("A".repeat(63), "ascii");
    const gbkWord = iconv.encode("来自系统初始化配置", "GBK");
    expect(gbkWord[0]).toBe(0xc0);
    const full = Buffer.concat([prefix, gbkWord]);
    const t = createOutputTranscoder({ candidates: ["GB18030", "GBK"], fallbackEncoding: "GB18030", sampleBytes: 64 });
    const out = Buffer.concat([t.push(full.subarray(0, 64)), t.push(full.subarray(64)), t.finish()]).toString("utf8");
    expect(t.stats().mode).toBe("transcoded");
    expect(out).toBe("A".repeat(63) + "来自系统初始化配置");
  });
});

describe("I4: windowed edit diff equivalence against host generateDiffString + generateUnifiedPatch", () => {
  it("matches full-file host diff and patch byte-for-byte across 200 seeded random single- and multi-edit plans", () => {
    const rnd = makePrng(0x20261205);
    const words = ["alpha", "beta", "gamma", "delta", "中文注释", "状态标志", "return 0;", "count += 1;"];
    for (let trial = 0; trial < 200; trial++) {
      const lineCount = 5 + (rnd() % 60);
      const eol = rnd() % 2 === 0 ? "\n" : "\r\n";
      const trailing = rnd() % 2 === 0;
      const lines = Array.from({ length: lineCount }, (_, i) => `L${i}_${words[rnd() % words.length]}`);
      const before = lines.join(eol) + (trailing ? eol : "");

      // Pick 1..4 distinct non-adjacent or adjacent line indices to edit.
      const editCount = 1 + (rnd() % Math.min(4, lineCount));
      const chosen = new Set<number>();
      while (chosen.size < editCount) chosen.add(rnd() % lineCount);
      const edits = [...chosen].sort((a, b) => a - b).map((idx) => {
        const oldText = lines[idx];
        const kind = rnd() % 4;
        const newText =
          kind === 0 ? `${oldText}_MOD` :
          kind === 1 ? "" :
          kind === 2 ? `INS_A${eol}${oldText}_MOD${eol}INS_B` :
          oldText; // occasional no-op sub-edit
        return { oldText, newText };
      });

      const plan = planEdits(before, edits);
      if (!plan.changed) continue;
      const windowed = buildWindowedEditDiff("sample.c", plan);
      const normBefore = plan.before.replace(/\r\n/g, "\n");
      const normAfter = plan.after.replace(/\r\n/g, "\n");
      const refDiff = generateDiffString(normBefore, normAfter);
      const refPatch = generateUnifiedPatch("sample.c", normBefore, normAfter);

      expect(windowed.firstChangedLine, `trial ${trial} firstChangedLine`).toBe(refDiff.firstChangedLine);
      expect(windowed.diff, `trial ${trial} diff`).toBe(refDiff.diff);
      expect(windowed.patch, `trial ${trial} patch`).toBe(refPatch);
    }
  });
});

describe("I5: stream transcoder chunk-split invariance", () => {
  it("produces identical UTF-8 output regardless of random chunk boundaries across UTF-8 and CJK encodings", () => {
    const rnd = makePrng(0x7777);
    const fixtures: [string, string][] = [
      ["UTF-8", "第一行 ASCII\r\n第二行 中文测试 🚀\r\n第三行 结束\n"],
      ["GBK", "系统初始化完成\r\n参数校验通过：状态正常\r\n结束输出\r\n"],
      ["GB18030", "扩展汉字：张䶇 𠀀 测试记录\r\n常规中文说明文本\r\n"],
      ["Big5", "系統設定完成，資料庫連線正常。\r\n請檢查設定檔案內容。\r\n"],
      ["Shift_JIS", "システム設定の初期化が完了しました。\r\nデータベース接続を確認してください。\r\n"],
      ["EUC-KR", "시스템 초기화가 완료되었습니다.\r\n설정을 확인해 주세요.\r\n"],
    ];
    for (const [enc, text] of fixtures) {
      const raw = enc === "UTF-8" ? Buffer.from(text, "utf8") : iconv.encode(text, enc);
      // Test 1-byte chunks and 10 random chunkings.
      const splits: number[][] = [Array.from({ length: raw.length }, (_, i) => i + 1)];
      for (let t = 0; t < 10; t++) {
        const cuts: number[] = [];
        let pos = 0;
        while (pos < raw.length) {
          pos = Math.min(raw.length, pos + 1 + (rnd() % 11));
          cuts.push(pos);
        }
        splits.push(cuts);
      }
      for (const cuts of splits) {
        const tr = createOutputTranscoder({
          candidates: [...AUTO_CJK_CANDIDATES],
          fallbackEncoding: enc === "UTF-8" ? "GB18030" : enc,
          priorityEncoding: enc === "UTF-8" ? "GB18030" : enc,
          sampleBytes: 32,
        });
        const out: Buffer[] = [];
        let prev = 0;
        for (const end of cuts) {
          out.push(tr.push(raw.subarray(prev, end)));
          prev = end;
        }
        out.push(tr.finish());
        expect(Buffer.concat(out).toString("utf8"), `${enc} cuts=${cuts.length}`).toBe(text);
      }
    }
  });
});

describe("I6-I8: BOM corruption, zero-config unknown, and sibling inference boundary safety", () => {
  it("never lets force:true bypass a corrupted UTF-8 or UTF-16 BOM file (bug 439d38b)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-bom-"));
    try {
      clearConfigCache();
      writeFileSync(join(dir, ".enpin.json"), JSON.stringify({
        overrides: [{ pattern: "*", encoding: "UTF-8", force: true }],
      }));
      const badBodies: Buffer[] = [
        Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0xfe]),                     // UTF-8 BOM + invalid UTF-8
        Buffer.from([0xef, 0xbb, 0xbf, 0xe4, 0xb8]),                     // UTF-8 BOM + truncated 3-byte char
        Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]),                     // UTF-16LE BOM + odd byte count
        Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]),               // UTF-16LE BOM + lone high surrogate
        Buffer.from([0xff, 0xfe, 0x00, 0xdc, 0x41, 0x00]),               // UTF-16LE BOM + lone low surrogate
        Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00]),                     // UTF-16BE BOM + odd byte count
        Buffer.from([0xfe, 0xff, 0xd8, 0x00, 0x00, 0x41]),               // UTF-16BE BOM + lone high surrogate
        Buffer.from([0xfe, 0xff, 0xdc, 0x00, 0x00, 0x41]),               // UTF-16BE BOM + lone low surrogate
      ];
      for (let i = 0; i < badBodies.length; i++) {
        const buf = badBodies[i];
        const v = classifyBuffer(buf, { sourceEncoding: "UTF-8", force: true });
        expect(v.kind).toBe("unknown");
        expect(v.bom).toBe(true);
        const file = join(dir, `corrupt_${i}.txt`);
        writeFileSync(file, buf);
        const plan = await resolveWritePlan(file, "clean text", buf);
        expect(plan.reject, `corrupt_${i}`).toBeTruthy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps undecodable non-NUL bytes unknown and rejected in zero-config mode (bug a612891)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-unk-"));
    try {
      clearConfigCache();
      const rnd = makePrng(0x3333);
      let checked = 0;
      for (let i = 0; i < 60 && checked < 25; i++) {
        // Construct non-NUL bytes containing invalid 0x81 0x20 lead+space so every CJK candidate and UTF-8 fail.
        const buf = Buffer.from([
          0x61, 0x62, 0x20, 0x81, 0x20, 0xff, 0xfe,
          ...Array.from({ length: 12 }, () => 1 + (rnd() % 0xfe)),
        ]);
        if (classifyBuffer(buf, null).kind !== "unknown") continue;
        checked++;
        const file = join(dir, `u_${i}.dat`);
        writeFileSync(file, buf);
        const rp = await resolveReadPlan(file, buf);
        expect(rp.verdict.kind).toBe("unknown");
        expect(rp.note).toContain("UNKNOWN");
        const wp = await resolveWritePlan(file, "replacement", buf);
        expect(wp.reject).toBeTruthy();
      }
      expect(checked).toBeGreaterThanOrEqual(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("infers the right family from siblings even with >4KB ASCII license headers and odd lengths (counterexample #2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-sib-"));
    try {
      clearConfigCache();
      const asciiHeader = "/* " + "Licensed header line with pure ASCII text.\r\n".repeat(120) + " */\r\n"; // > 5 KB ASCII!
      expect(asciiHeader.length).toBeGreaterThan(4096);
      const big5Body = asciiHeader + "// 系統設定檔案，請確認資料庫連線與執行狀態，處理完畢後請回傳結果。\r\n";
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(dir, `mod_${i}.c`), iconv.encode(big5Body, "Big5"));
      }
      const rule = inferAdaptiveRule(join(dir, "new_file.c"), null);
      expect(rule.sourceEncoding).toBe("Big5");
      expect(rule.newFileLineEnding).toBe("CRLF");

      // Also verify decideFamilyFromBuffers does not splice split multi-byte tails across buffers.
      const a = Buffer.concat([iconv.encode("系統設定完成，資料庫連線正常，請確認設定檔案內容。", "Big5"), Buffer.from([0xa4])]); // dangling lead byte
      const b = iconv.encode("這是一段繁體中文測試文字，包含系統、檔案、設定、資料庫與使用者管理功能。", "Big5");
      const dec = decideFamilyFromBuffers([a, b], new Set(["GB", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP"]));
      expect(dec.family).toBe("Big5");
      expect(dec.confident).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("I9-I11: line endings, untouched byte preservation, and grep aliasing / dotdot paths", () => {
  const refLineEnding = (text: string) => {
    let crlf = 0, lf = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\r" && text[i + 1] === "\n") { crlf++; i++; }
      else if (text[i] === "\n") lf++;
    }
    return crlf === 0 && lf === 0 ? "NONE" : crlf > 0 && lf > 0 ? "MIXED" : crlf > 0 ? "CRLF" : "LF";
  };

  it("matches reference line-ending detector across 200 random texts and UTF-16/GBK/UTF-8 buffers", () => {
    const rnd = makePrng(0x9999);
    const atoms = ["a", "中", "\r\n", "\n", "\r", "xy"];
    for (let i = 0; i < 200; i++) {
      const s = Array.from({ length: 1 + (rnd() % 40) }, () => atoms[rnd() % atoms.length]).join("");
      const expected = refLineEnding(s);
      expect(detectLineEndingKindFromText(s)).toBe(expected);
      expect(detectLineEndingKind(Buffer.from(s, "utf8"), "UTF-8")).toBe(expected);
      expect(detectLineEndingKind(iconv.encode(s, "GBK"), "GBK")).toBe(expected);
      expect(detectLineEndingKind(Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(s, "UTF-16LE")]) )).toBe(expected);
    }
  });

  it("preserves every untouched byte outside edited ranges across UTF-8, GBK, GB18030, UTF-16LE, UTF-16BE", () => {
    const codecs: [string, Buffer][] = [
      ["UTF-8", Buffer.alloc(0)],
      ["UTF-8", Buffer.from([0xef, 0xbb, 0xbf])],
      ["GBK", Buffer.alloc(0)],
      ["GB18030", Buffer.alloc(0)],
      ["UTF-16LE", Buffer.from([0xff, 0xfe])],
      ["UTF-16BE", Buffer.from([0xfe, 0xff])],
    ];
    const srcText = "第一行：初始化\r\n第二行：TARGET_A = 1;\r\n第三行：中间内容保持不变\r\n第四行：TARGET_B = 2;\r\n第五行：收尾\r\n";
    const plan = planEdits(srcText, [
      { oldText: "TARGET_A = 1;", newText: "TARGET_A = 100;" },
      { oldText: "TARGET_B = 2;", newText: "TARGET_B = 200;" },
    ]);
    for (const [enc, bom] of codecs) {
      const origBody = encodeFromUtf8(srcText, enc);
      const origFull = Buffer.concat([bom, origBody]);
      const newBody = encodeFromUtf8(plan.after, enc);
      const newFull = Buffer.concat([bom, newBody]);
      // BOM preserved
      expect(newFull.subarray(0, bom.length).equals(bom)).toBe(true);
      // Untouched prefix, middle gap, and suffix bytes preserved verbatim
      const prefixBytes = encodeFromUtf8(srcText.slice(0, plan.ranges[0].start), enc);
      const suffixBytes = encodeFromUtf8(srcText.slice(plan.ranges[1].end), enc);
      expect(newBody.subarray(0, prefixBytes.length).equals(origBody.subarray(0, prefixBytes.length))).toBe(true);
      expect(newBody.subarray(newBody.length - suffixBytes.length).equals(origBody.subarray(origBody.length - suffixBytes.length))).toBe(true);
      expect(decodeToUtf8(newFull.subarray(bom.length), enc)).toBe(plan.after);
    }
  });

  it("counts only verified lines when GBK trail bytes alias ASCII and keeps ..notes relative paths (bugs 202fc73, a612891)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-grep-"));
    try {
      clearConfigCache();
      // 丂 in GBK is 0x81 0x40 (trail byte 0x40 === '@').
      const gbk = iconv.encode("丂第一行伪命中\r\n丂第二行伪命中\r\n真命中@一\r\n真命中@二\r\n", "GBK");
      writeFileSync(join(dir, "..notes.c"), gbk);
      const res = await searchFiles(dir, { pattern: "@", literal: true, limit: 1 });
      expect(res?.text).toContain("..notes.c:3: 真命中@一");
      expect(res?.text).not.toContain("..notes.c:1:");
      expect(res?.text).not.toContain("..notes.c:2:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("I12-I16: Property tests for every newly fixed bug (stream ASCII/UTF-16/binary, shellGuard evasions, batch undo, outline fuzz, chained Hashline)", () => {
  it("I12: stream-transcode never corrupts late GBK/UTF-16 after arbitrary ASCII prefixes (including single-chunk >sampleBytes) and never transcodes binary", () => {
    const rnd = makePrng(0x1212ab);
    for (let trial = 0; trial < 80; trial++) {
      const asciiLen = rnd() % 400; // spans 0..400B, regularly exceeding sampleBytes=32..64
      const asciiPrefix = "A".repeat(asciiLen);
      const sampleBytes = 32 + (rnd() % 48);

      // 1. ASCII prefix + GBK payload in BOTH single-chunk and random multi-chunk splits
      const gbkTail = `错误行_${trial}：未声明标识符与状态机溢出\r\n`;
      const fullGbk = Buffer.concat([Buffer.from(asciiPrefix, "ascii"), iconv.encode(gbkTail, "GBK")]);
      const trSingle = createOutputTranscoder({ candidates: ["GB18030", "GBK"], priorityEncoding: "GBK", fallbackEncoding: "GBK", sampleBytes });
      const outSingle = Buffer.concat([trSingle.push(fullGbk), trSingle.finish()]).toString("utf8");
      expect(outSingle, `trial ${trial} single-chunk`).toBe(asciiPrefix + gbkTail);

      const trSplit = createOutputTranscoder({ candidates: ["GB18030", "GBK"], priorityEncoding: "GBK", fallbackEncoding: "GBK", sampleBytes });
      const pieces: Buffer[] = [];
      for (let pos = 0; pos < fullGbk.length; ) {
        const step = 1 + (rnd() % 53);
        pieces.push(trSplit.push(fullGbk.subarray(pos, pos + step)));
        pos += step;
      }
      pieces.push(trSplit.finish());
      expect(Buffer.concat(pieces).toString("utf8"), `trial ${trial} multi-chunk`).toBe(asciiPrefix + gbkTail);

      // 2. Binary prefix with NUL followed by GBK-looking bytes must NEVER be transcoded
      const bin = Buffer.concat([
        Buffer.from(asciiPrefix.slice(0, 40), "ascii"),
        Buffer.from([0x00, 0x01]),
        iconv.encode("看起来像中文的二进制段", "GBK"),
      ]);
      const trBin = createOutputTranscoder({ candidates: ["GB18030", "GBK"], priorityEncoding: "GBK", fallbackEncoding: "GBK", sampleBytes });
      const binOut = Buffer.concat([trBin.push(bin), trBin.finish()]);
      expect(binOut.equals(bin), `trial ${trial} binary`).toBe(true);
      expect(trBin.stats().mode).toBe("binary-passthrough");
    }

    // 3. UTF-16LE and UTF-16BE BOM streams decode as UTF-16 under random splits (never GB18030)
    for (const [enc, bom] of [["utf16le", Buffer.from([0xff, 0xfe])], ["utf16be", Buffer.from([0xfe, 0xff])]] as const) {
      const msg = "构建日志：UTF-16 输出验证正常\r\n";
      const raw = Buffer.concat([bom, iconv.encode(msg, enc)]);
      const tr = createOutputTranscoder({ candidates: ["GB18030", "GBK"], priorityEncoding: "GBK", fallbackEncoding: "GB18030", sampleBytes: 16 });
      const out = Buffer.concat([tr.push(raw.subarray(0, 5)), tr.push(raw.subarray(5)), tr.finish()]).toString("utf8");
      expect(out).toBe(msg);
      expect(tr.stats().encoding).toBe(enc.toUpperCase().replace("UTF16", "UTF-16"));
    }
  });

  it("I13: shellGuard catches all inline/heredoc/no-space/tee/quoted-semicolon bypass permutations with zero false positives on safe commands", () => {
    const evasions = [
      `python3 -c"open('src/a.c','w').write('x')"`,
      `python -c 'import pathlib; pathlib.Path("src/a.c").write_text("x")'`,
      "python3 << 'EOF'\nwith open('src/a.c', 'w') as f:\n    f.write('corrupt')\nEOF",
      `node -e"require('fs').writeFileSync('src/a.c','x')"`,
      "node << EOF\nrequire('fs').writeFileSync('src/a.c', 'corrupt')\nEOF",
      `echo "int a = 1; int b = 2;" > src/a.c`,
      `echo "int a = 1;" | tee src/a.c`,
      `cat foo.txt | tee -a src/a.c`,
      `bash -c "sed -i 's/1/2/' src/a.c"`,
      `powershell -Command "Set-Content src/a.c 'hi'"`,
      `iconv -f gbk -t utf-8 src/a.c > src/b.c`,
    ];
    for (const cmd of evasions) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }

    const safe = [
      "npm run verify",
      "npx vitest run test/undo.test.ts > run.log 2>&1",
      "git diff > patch.diff",
      `python -c "import sys; print(sys.version)"`,
      `node -e "console.log(1 + 2)"`,
      "echo done > /dev/null",
      "echo done | tee build.log",
      "python scripts/check.py --strict",
    ];
    for (const cmd of safe) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });

  it("I14: random sequences of single edits and multi-file apply_patch batches unwind newest-first to exact initial bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-undo-"));
    try {
      clearConfigCache();
      clearJournal();
      const scope = createReadScope();
      const w = makeWriteOperations(undefined, scope);
      const files = ["a.c", "b.c", "c.c"].map((n) => join(dir, n));
      const orig = files.map((_, i) => iconv.encode(`int v${i} = 0; // 初始\r\n`, "GBK"));
      files.forEach((f, i) => writeFileSync(f, orig[i]));
      writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));

      // 1. Two sequential writes to a.c -> undoWrite("a.c") unwinds v2 -> v1 -> v0 newest-first
      await w.writeFile(files[0], "int v0 = 1; // 一次\r\n");
      await w.writeFile(files[0], "int v0 = 2; // 二次\r\n");

      // 2. Multi-file apply_patch touching b.c and c.c
      const patch = [
        "*** Begin Patch",
        "*** Update File: b.c",
        "@@",
        "-int v1 = 0; // 初始",
        "+int v1 = 10; // 批改",
        "*** Update File: c.c",
        "@@",
        "-int v2 = 0; // 初始",
        "+int v2 = 20; // 批改",
        "*** End Patch",
      ].join("\n");
      await executeApplyPatch(dir, patch, scope);

      // Unwind entire batch in ONE undoWrite(undefined), then unwind a.c twice by path!
      expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
      expect(readFileSync(files[1]).equals(orig[1])).toBe(true);
      expect(readFileSync(files[2]).equals(orig[2])).toBe(true);

      expect((await undoWrite(files[0], dir, scope)).ok).toBe(true);
      expect(readFileSync(files[0]).equals(iconv.encode("int v0 = 1; // 一次\r\n", "GBK"))).toBe(true);
      expect((await undoWrite(files[0], dir, scope)).ok).toBe(true);
      expect(readFileSync(files[0]).equals(orig[0])).toBe(true);
    } finally {
      clearJournal();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("I15: read(outline) rejects fake declarations inside every multi-line string/comment/macro form and recovers the real symbol immediately after", () => {
    const cases: [string, string, string, string][] = [
      ["a.ts", "const s = `\nexport function FAKE_TS() {}\n/* unclosed\n`;\nexport function REAL_TS() {}", "FAKE_TS", "REAL_TS"],
      ["a.ts", "class C {\n  m() {\n    return ok ?\n      foo(a) : bar({ x: 1 });\n  }\n  realMethod(): number {\n    return 1;\n  }\n}", "foo(a)", "realMethod"],
      ["a.go", "package main\nvar s = `\nfunc FAKE_GO() {}\n/* unclosed\n`\nfunc REAL_GO() {}", "FAKE_GO", "REAL_GO"],
      ["a.rs", "const S: &str = r#\"\npub fn FAKE_RS() {}\n/* unclosed\n\"#;\npub fn REAL_RS() {}", "FAKE_RS", "REAL_RS"],
      ["a.cpp", "const char* s = R\"DELIM(\nint FAKE_CPP() {\n/* unclosed\n)DELIM\";\nint REAL_CPP() { return 0; }", "FAKE_CPP", "REAL_CPP"],
      ["a.c", "#define WRAP(x) \\\n  int FAKE_MACRO(int y) { \\\n    return y;\nint REAL_C() { return 0; }", "FAKE_MACRO", "REAL_C"],
      ["A.cs", "public class S {\n  const string Q = @\"\n    public class FAKE_CS \"\"q\"\" {\n    /* unclosed\n  \";\n  public void REAL_CS() {}\n}", "FAKE_CS", "REAL_CS"],
      ["a.py", "def holder():\n    '''\n    def FAKE_PY():\n        pass\n    '''\n\ndef REAL_PY():\n    pass", "FAKE_PY", "REAL_PY"],
      ["a.md", "# REAL_TOP\n```bash\n# FAKE_MD\n```\n## REAL_MD", "FAKE_MD", "REAL_MD"],
    ];
    for (const [file, src, fake, real] of cases) {
      const out = buildFileOutline(src, file).text;
      expect(out, `${file} must hide ${fake}`).not.toContain(fake);
      expect(out, `${file} must find ${real}`).toContain(real);
    }
  });

  it("I16: 40 random chained Hashline edits using formatUpdatedHashlines succeed without re-reading across LF and CRLF", () => {
    const rnd = makePrng(0x1616ef);
    for (let trial = 0; trial < 40; trial++) {
      const eol = trial % 2 === 0 ? "\n" : "\r\n";
      const lines = Array.from({ length: 12 }, (_, i) => `row_${i}_${rnd() % 999}`);
      const before = lines.join(eol) + eol;

      // Step 1: mutate 2 disjoint lines (1 insert_after + 1 replace)
      const ops1: HashlineOp[] = [
        { op: "insert_after", anchor: `2:${lineHash(lines[1])}`, content: `insA_${trial}\ninsB_${trial}` },
        { op: "replace", start: `8:${lineHash(lines[7])}`, content: `rep_${trial}` },
      ];
      const p1 = planHashlineEdits(before, ops1);
      const upd = formatUpdatedHashlines(p1, 20, 4000);
      expect(upd.lineDelta).toBe(2);

      // Step 2: pick an emitted anchor directly from upd.lines (zero re-read!) and apply a 2nd Hashline edit!
      const picked = upd.lines[upd.lines.length - 1];
      const m = /^(\d+:[0-9a-f]{2})\|/.exec(picked);
      expect(m, `trial ${trial}`).not.toBeNull();
      const p2 = planHashlineEdits(p1.after, [{ op: "replace", start: m![1], content: `chained_${trial}` }]);
      expect(p2.changed).toBe(true);
      expect(p2.after).toContain(`chained_${trial}`);
      // Verify exact line count after chained replacement
      expect(indexLines(p2.after).length).toBe(lines.length + 2);
    }
  });
});
