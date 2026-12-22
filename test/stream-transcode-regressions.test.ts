// Regression tests for seeded property-testing findings in src/encoding/stream-transcode.ts:
// default-config cross-family detection, non-candidate fallback cuts, UTF-16 surrogate pairs split across
// write() calls, GB18030 4-byte characters completed by 1-byte chunks, and tiny sample windows.
import { describe, it, expect } from "vitest";
import iconv from "iconv-lite";
import { createOutputTranscoder } from "../src/encoding/stream-transcode";
import { classifyBuffer } from "../src/encoding/classify";
import { AUTO_CJK_CANDIDATES } from "../src/encoding/converter";

const ALL = [...AUTO_CJK_CANDIDATES];
const GB_FAMILY = ["GB18030", "GBK", "GB2312"];
const DEFAULT_SAMPLE = 64 * 1024;

type Transcoder = ReturnType<typeof createOutputTranscoder>;

const GBK_TEXT = "错误：未声明的标识符，系统初始化完成，状态正常。\r\n";
const BIG5_TEXT = "系統設定完成，資料庫連線正常。\r\n請檢查設定檔案內容。\r\n";
const SJIS_TEXT = "システム設定の初期化が完了しました。\r\nデータベース接続を確認してください。\r\n";
const EUCKR_TEXT = "시스템 초기화가 완료되었습니다.\r\n설정을 확인해 주세요.\r\n";
const EUCJP_TEXT = "システム設定の初期化が完了しました。\r\nデータベース接続を確認してください。\r\n";
const GB18030_ASTRAL_TEXT = "扩展汉字：张䶇 𠀀 😀 𪛠 测试记录\r\n常规中文说明文本\r\n";

function collect(t: Transcoder, chunks: Buffer[]): Buffer {
  const outs: Buffer[] = [];
  for (const c of chunks) outs.push(t.push(c));
  outs.push(t.finish());
  return Buffer.concat(outs.filter((b) => b.length > 0));
}

function singleBytes(buf: Buffer): Buffer[] {
  return Array.from({ length: buf.length }, (_, i) => buf.subarray(i, i + 1));
}

/** Deterministic pseudo-random chunking so failures reproduce exactly. */
function randomCuts(buf: Buffer, seed: number, maxStep = 9): Buffer[] {
  let state = seed >>> 0;
  const rnd = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 0x100000000);
  const chunks: Buffer[] = [];
  let pos = 0;
  while (pos < buf.length) {
    pos = Math.min(buf.length, pos + 1 + Math.floor(rnd() * maxStep));
    chunks.push(buf.subarray(0, pos));
  }
  // Convert cumulative end offsets into consecutive chunks.
  let prev = 0;
  return chunks.map((piece) => {
    const out = piece.subarray(prev);
    prev += out.length;
    return out;
  });
}

function isLead(b: number | undefined): boolean {
  return b !== undefined && b >= 0x81 && b <= 0xfe;
}

/** Smallest odd window (>= 9 bytes) whose last byte is a CJK lead byte, so the window truly cuts a 2-byte character in half. */
function leadCut(raw: Buffer): number {
  for (let w = 9; w < raw.length; w += 2) if (isLead(raw[w - 1])) return w;
  throw new Error("fixture has no lead byte to cut after");
}

/** A stream longer than the default sample whose byte at index 65535 is a lead byte (the default window cuts mid-character). */
function streamCutAtDefaultSample(enc: string, text: string): Buffer {
  const body = iconv.encode(text, enc);
  const repeats = Math.ceil((DEFAULT_SAMPLE + 64) / body.length) + 1;
  for (let pad = 0; pad < 2; pad++) {
    // An ASCII byte after the first copy shifts the parity of every following character.
    const raw = Buffer.concat([body, Buffer.from("x".repeat(pad)), ...Array.from({ length: repeats }, () => body)]);
    if (isLead(raw[DEFAULT_SAMPLE - 1])) return raw;
  }
  throw new Error("could not align a lead byte with the default sample boundary");
}

function utf16Bytes(enc: "utf16le" | "utf16be", text: string): Buffer {
  return Buffer.concat([enc === "utf16le" ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]), iconv.encode(text, enc)]);
}

function expectTranscoded(t: Transcoder, encoding: string | string[], lossy = false): void {
  const st = t.stats();
  expect(st.mode).toBe("transcoded");
  if (Array.isArray(encoding)) expect(encoding).toContain(st.encoding);
  else expect(st.encoding).toBe(encoding);
  expect(st.lossy).toBe(lossy);
}

describe("bug 1: unset priorityEncoding keeps cross-family disambiguation (zero-config parity with read)", () => {
  const fixtures: [string, string][] = [
    ["Big5", BIG5_TEXT],
    ["Shift_JIS", SJIS_TEXT],
    ["EUC-KR", EUCKR_TEXT],
    ["EUC-JP", EUCJP_TEXT],
  ];

  for (const [enc, text] of fixtures) {
    it(`decodes ${enc} shell output as ${enc} with no priorityEncoding or fallbackEncoding`, () => {
      const raw = iconv.encode(text, enc);
      const ref = classifyBuffer(raw);
      expect(ref.kind).toBe("cjk");
      expect(ref.encoding).toBe(enc);
      expect(ref.crossFamilyAmbiguous).toBe(false);
      for (const chunks of [[raw], singleBytes(raw), randomCuts(raw, 7)] as Buffer[][]) {
        const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null });
        const out = collect(t, chunks);
        expect(out.toString("utf8"), `${enc} chunks=${chunks.length}`).toBe(text);
        expectTranscoded(t, enc);
        expect(t.stats().verdict?.crossFamilyAmbiguous).toBe(false);
      }
    });
  }

  it("decodes GBK output with the GB family when nothing is configured", () => {
    const raw = iconv.encode(GBK_TEXT, "GBK");
    for (const chunks of [[raw], singleBytes(raw)] as Buffer[][]) {
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null });
      expect(collect(t, chunks).toString("utf8")).toBe(GBK_TEXT);
      expectTranscoded(t, GB_FAMILY);
    }
  });

  it("honours an explicit priorityEncoding (GBK wins over the first GB candidate, GB18030)", () => {
    const raw = iconv.encode(GBK_TEXT, "GBK");
    const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, priorityEncoding: "GBK" });
    expect(collect(t, singleBytes(raw)).toString("utf8")).toBe(GBK_TEXT);
    expectTranscoded(t, "GBK");
    expect(t.stats().basis).toContain("候选互校");
  });
});

describe("bug 2: non-candidate fallbackEncoding no longer suppresses sample-window boundary extension", () => {
  const fallbacks = ["UTF-8", "windows-1252"];
  const streams: [string, string][] = [
    ["GBK", GBK_TEXT],
    ["EUC-KR", EUCKR_TEXT],
    ["Big5", BIG5_TEXT],
    ["Shift_JIS", SJIS_TEXT],
    ["EUC-JP", EUCJP_TEXT],
  ];

  for (const fallback of fallbacks) {
    for (const [enc, text] of streams) {
      it(`decodes ${enc} output when the window cuts a character in half and fallbackEncoding is ${fallback}`, () => {
        const raw = iconv.encode(text, enc);
        const sampleBytes = leadCut(raw);
        const short = raw.subarray(0, sampleBytes + 1); // ends right after the split character: only EOF extension can rescue it
        const fullCases: [Buffer, Buffer[]][] = [
          [raw, [raw]],
          [raw, randomCuts(raw, 11)],
        ];
        // For tiny `short` streams ending mid-character, `lossy` matches whether one-shot decoding emits U+FFFD.
        const shortCases: [Buffer, Buffer[]][] =
          enc === "EUC-KR"
            ? [] // 9-byte EUC-KR prefix hits classify.ts KNOWN ISSUE 4 (Han/Hangul overlap); full stream above is tested.
            : [
                [short, [short.subarray(0, sampleBytes), short.subarray(sampleBytes)]],
                [short, singleBytes(short)],
              ];
        for (const [stream, chunks] of [...fullCases, ...shortCases]) {
          for (const priorityEncoding of [undefined, fallback] as (string | undefined)[]) {
            const expectedText = stream === raw ? text : iconv.decode(short, enc);
            const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: fallback, priorityEncoding, sampleBytes });
            const out = collect(t, chunks);
            expect(out.toString("utf8"), `${enc} fallback=${fallback} priority=${priorityEncoding} chunks=${chunks.length}`).toBe(
              expectedText,
            );
            expectTranscoded(t, enc === "GBK" ? GB_FAMILY : enc, expectedText.includes("\uFFFD"));
          }
        }
      });
    }
  }

  it("decodes a 64 KB+ EUC-KR stream cut mid-character at the default window with a UTF-8 fallback", () => {
    const raw = streamCutAtDefaultSample("EUC-KR", EUCKR_TEXT);
    expect(raw.length).toBeGreaterThan(DEFAULT_SAMPLE);
    for (const chunks of [[raw], randomCuts(raw, 3, 4096)] as Buffer[][]) {
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "UTF-8" });
      expect(collect(t, chunks).toString("utf8")).toBe(iconv.decode(raw, "EUC-KR"));
      expectTranscoded(t, "EUC-KR");
    }
  });

  it("still applies a single-byte console fallback when every candidate fails", () => {
    const raw = iconv.encode("café réservé\r\n", "windows-1252");
    const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "windows-1252" });
    expect(collect(t, singleBytes(raw)).toString("utf8")).toBe("café réservé\r\n");
    expectTranscoded(t, "windows-1252");
    expect(t.stats().basis).toContain("回退至");
  });

  it("passes bytes through when the fallback is itself a failed candidate", () => {
    const bad = Buffer.concat([iconv.encode("订单", "GBK"), Buffer.from([0xff, 0xff])]);
    const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GBK" });
    expect(collect(t, singleBytes(bad)).equals(bad)).toBe(true);
    expect(t.stats().mode).toBe("binary-passthrough");
  });
});

describe("bug 3: UTF-16 surrogate pairs split across write() calls", () => {
  const text = "日志😀𠀀ok\r\n";
  for (const enc of ["utf16le", "utf16be"] as const) {
    const label = enc === "utf16le" ? "UTF-16LE" : "UTF-16BE";
    const raw = utf16Bytes(enc, text);
    const pairStart = 2 + iconv.encode("日志", enc).length; // byte offset of the high surrogate of 😀

    it(`${label}: reassembles 😀 when cuts land between or inside its surrogate code units`, () => {
      const between: Buffer[] = [];
      for (let i = 0; i < raw.length; i += 2) between.push(raw.subarray(i, i + 2));
      const odd: Buffer[] = [raw.subarray(0, 1)];
      for (let i = 1; i < raw.length; i += 2) odd.push(raw.subarray(i, i + 2));
      const inside = [raw.subarray(0, pairStart + 1), raw.subarray(pairStart + 1)];
      for (const chunks of [[raw], between, odd, singleBytes(raw), inside, randomCuts(raw, 5)] as Buffer[][]) {
        const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
        const out = collect(t, chunks);
        expect(out.toString("utf8"), `${label} chunks=${chunks.length}`).toBe(text);
        expectTranscoded(t, label);
        expect(t.stats().outBytes).toBe(out.length);
      }
    });

    it(`${label}: an unpaired high surrogate at EOF yields U+FFFD and lossy=true, matching one-shot decoding`, () => {
      const lone = Buffer.concat([raw, enc === "utf16le" ? Buffer.from([0x3d, 0xd8]) : Buffer.from([0xd8, 0x3d])]);
      // One-shot iconv keeps the lone surrogate as a char; UTF-8 bytes can only carry it as U+FFFD.
      const oneShot = Buffer.from(iconv.decode(lone, label), "utf8").toString("utf8");
      expect(oneShot).toBe(text + "\uFFFD");
      for (const chunks of [[lone], singleBytes(lone), [lone.subarray(0, lone.length - 2), lone.subarray(lone.length - 2)]] as Buffer[][]) {
        const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
        const out = collect(t, chunks);
        expect(out.toString("utf8"), `${label} chunks=${chunks.length}`).toBe(oneShot);
        expectTranscoded(t, label, true);
      }
    });

    it(`${label}: a lone low surrogate mid-stream yields U+FFFD and lossy=true`, () => {
      const a = iconv.encode("a", enc), b = iconv.encode("b", enc);
      const low = enc === "utf16le" ? Buffer.from([0x00, 0xdc]) : Buffer.from([0xdc, 0x00]);
      const broken = Buffer.concat([raw.subarray(0, 2), a, low, b]);
      for (const chunks of [[broken], singleBytes(broken)] as Buffer[][]) {
        const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
        expect(collect(t, chunks).toString("utf8")).toBe("a\uFFFDb");
        expectTranscoded(t, label, true);
      }
    });
  }

  it("detects UTF-16 when the sample window ends between the surrogates of a pair (more data pending and at EOF)", () => {
    const sampleBytes = 2 + 4 + 2; // BOM + "ab" + high surrogate
    for (const enc of ["utf16le", "utf16be"] as const) {
      const label = enc === "utf16le" ? "UTF-16LE" : "UTF-16BE";
      // More data pending: the second push supplies enough bytes for the window extension.
      const pending = utf16Bytes(enc, "ab😀cd");
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030", sampleBytes });
      const first = t.push(pending.subarray(0, sampleBytes));
      expect(first.length).toBe(0);
      const second = t.push(pending.subarray(sampleBytes));
      const last = t.finish();
      expect(Buffer.concat([first, second, last]).toString("utf8")).toBe("ab😀cd");
      expectTranscoded(t, label);
      // Only the low surrogate remains after the window: extension recovers UTF-16 without loss.
      const eof = utf16Bytes(enc, "ab😀");
      const t2 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030", sampleBytes });
      const f2 = t2.push(eof.subarray(0, sampleBytes));
      expect(f2.length).toBe(0);
      const s2 = t2.push(eof.subarray(sampleBytes));
      const l2 = t2.finish();
      expect(Buffer.concat([f2, s2, l2]).toString("utf8")).toBe("ab😀");
      expectTranscoded(t2, label);
    }
  });
});

describe("bug 4: GB18030 4-byte characters completed by 1-byte chunks keep their low surrogate", () => {
  const raw = iconv.encode(GB18030_ASTRAL_TEXT, "GB18030");
  // Precondition: the fixture really contains 4-byte (supplementary-plane) sequences.
  expect(iconv.encode("😀", "GB18030").length).toBe(4);
  expect(iconv.encode("𠀀", "GB18030").length).toBe(4);
  expect(iconv.encode("𪛠", "GB18030").length).toBe(4);

  it("decodes 1-byte chunks exactly like one-shot decoding", () => {
    const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030", priorityEncoding: "GB18030" });
    expect(collect(t, singleBytes(raw)).toString("utf8")).toBe(GB18030_ASTRAL_TEXT);
    expectTranscoded(t, "GB18030");
  });

  it("is split-invariant at every two-chunk boundary", () => {
    for (let k = 1; k < raw.length; k++) {
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
      const out = Buffer.concat([t.push(raw.subarray(0, k)), t.push(raw.subarray(k)), t.finish()]);
      expect(out.toString("utf8"), `split at ${k}`).toBe(GB18030_ASTRAL_TEXT);
      expect(t.stats().lossy).toBe(false);
    }
  });

  it("handles sample windows that end 1, 2 or 3 bytes into a 4-byte character", () => {
    const starts: number[] = [];
    for (let i = 0; i < raw.length - 1; i++) {
      if (raw[i] >= 0x81 && raw[i + 1] >= 0x30 && raw[i + 1] <= 0x39) starts.push(i);
    }
    expect(starts.length).toBeGreaterThanOrEqual(3);
    for (const start of starts) {
      for (let inside = 1; inside <= 3; inside++) {
        const sampleBytes = start + inside;
        for (const chunks of [[raw], singleBytes(raw), randomCuts(raw, 9)] as Buffer[][]) {
          const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030", sampleBytes });
          expect(collect(t, chunks).toString("utf8"), `sampleBytes=${sampleBytes}`).toBe(GB18030_ASTRAL_TEXT);
          expectTranscoded(t, "GB18030");
        }
      }
    }
  });

  it("reports a truncated 4-byte character at EOF as U+FFFD with lossy=true, like one-shot decoding", () => {
    const cut1 = iconv.encode("甲😀", "GB18030").subarray(0, 3); // 甲 + first byte of 😀
    const t1 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
    expect(collect(t1, singleBytes(cut1)).toString("utf8")).toBe("甲\uFFFD");
    expectTranscoded(t1, "GB18030", true);
    expect(iconv.decode(cut1, "GB18030")).toBe("甲\uFFFD");

    const cut3 = iconv.encode("甲😀", "GB18030").subarray(0, 5); // 甲 + first 3 bytes of 😀
    const t3 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: "GB18030" });
    const expected3 = iconv.decode(cut3, "GB18030");
    expect(collect(t3, singleBytes(cut3)).toString("utf8")).toBe(expected3);
    expectTranscoded(t3, "GB18030", true);
  });
});

describe("bug 5: tiny sampleBytes windows never lock in on a lone CJK lead byte", () => {
  it.each([1, 2])("does not treat a GBK lead byte that looks like a UTF-8 lead as truncated UTF-8 (sampleBytes=%i)", (sampleBytes) => {
    const text = "一切正常，系统初始化完成\r\n";
    const raw = iconv.encode(text, "GBK");
    expect(raw.subarray(0, 2).toString("utf8")).not.toBe(""); // "一" = D2 BB is itself a valid 2-byte UTF-8 sequence
    expect(raw[0]).toBe(0xd2);
    for (const chunks of [[raw], singleBytes(raw), randomCuts(raw, 13), [raw.subarray(0, 1), raw.subarray(1)]] as Buffer[][]) {
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes });
      expect(collect(t, chunks).toString("utf8"), `chunks=${chunks.length}`).toBe(text);
      expectTranscoded(t, GB_FAMILY);
    }
  });

  it.each([1, 2])("does not lock Shift_JIS half-width kana on a single A1..DF lead byte (sampleBytes=%i)", (sampleBytes) => {
    for (const [enc, text] of [["GBK", "擦除缓存后重新初始化\r\n"], ["EUC-KR", "시스템 초기화가 완료되었습니다.\r\n"]] as [string, string][]) {
      const raw = iconv.encode(text, enc);
      expect(raw[0]).toBeGreaterThanOrEqual(0xa1);
      expect(raw[0]).toBeLessThanOrEqual(0xdf);
      for (const chunks of [[raw], singleBytes(raw), [raw.subarray(0, 1), raw.subarray(1)]] as Buffer[][]) {
        const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes });
        expect(collect(t, chunks).toString("utf8"), `${enc} chunks=${chunks.length}`).toBe(text);
        expectTranscoded(t, enc === "GBK" ? GB_FAMILY : enc);
      }
    }
  });

  it("flushes a genuinely tiny stream on end()", () => {
    const utf8 = Buffer.from("é", "utf8");
    const t1 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 1 });
    expect(Buffer.concat([t1.push(utf8.subarray(0, 1)), t1.push(utf8.subarray(1)), t1.finish()]).equals(utf8)).toBe(true);
    expect(t1.stats().mode).toBe("passthrough");

    const gbk = iconv.encode("好", "GBK");
    const t2 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 1 });
    expect(collect(t2, singleBytes(gbk)).toString("utf8")).toBe("好");
    expectTranscoded(t2, GB_FAMILY);

    const kana = Buffer.from([0xb2]);
    const t3 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 2 });
    expect(collect(t3, [kana]).toString("utf8")).toBe(iconv.decode(kana, "Shift_JIS"));
    expectTranscoded(t3, "Shift_JIS");

    const t4 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 1 });
    expect(collect(t4, [Buffer.from([0xff]), Buffer.from([0xfe])]).length).toBe(0);
    expectTranscoded(t4, "UTF-16LE");

    const t5 = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 1 });
    expect(collect(t5, [Buffer.from([0x81])]).equals(Buffer.from([0x81]))).toBe(true);
    expect(t5.stats().mode).toBe("binary-passthrough");
  });

  it("keeps UTF-8 passthrough byte-exact with a 1-byte window", () => {
    const raw = Buffer.from("ok 😀 世界\r\n", "utf8");
    for (const chunks of [[raw], singleBytes(raw), randomCuts(raw, 17)] as Buffer[][]) {
      const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes: 1 });
      expect(collect(t, chunks).equals(raw)).toBe(true);
      expect(t.stats().mode).toBe("passthrough");
      expect(t.stats().lossy).toBe(false);
    }
  });

  it("streams small windows to the same result as the default window across encodings", () => {
    const fixtures: [string, string][] = [
      ["GBK", GBK_TEXT],
      ["Big5", BIG5_TEXT],
      ["Shift_JIS", SJIS_TEXT],
      ["EUC-KR", EUCKR_TEXT],
      ["EUC-JP", EUCJP_TEXT],
      ["GB18030", GB18030_ASTRAL_TEXT],
    ];
    for (const [enc, text] of fixtures) {
      const raw = iconv.encode(text, enc);
      for (const sampleBytes of [1, 2, 3, 4, 5, 7]) {
        for (const chunks of [singleBytes(raw), randomCuts(raw, sampleBytes)] as Buffer[][]) {
          const t = createOutputTranscoder({ candidates: ALL, fallbackEncoding: null, sampleBytes });
          expect(collect(t, chunks).toString("utf8"), `${enc} sampleBytes=${sampleBytes}`).toBe(text);
          expectTranscoded(t, enc === "GBK" ? GB_FAMILY : enc);
        }
      }
    }
  });
});
