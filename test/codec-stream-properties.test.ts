// Seeded property tests for the encoding classifier, line-ending detection, streaming shell-output
// transcoder and Gate 1 unmappable policies (closes docs/DESIGN-REVIEW.md section 3 item 10).
//
// Design:
// - Every random input derives from a fixed xorshift32 seed, so any failure reproduces byte-for-byte.
// - Oracles below deliberately avoid src/ fast paths (plain iconv-lite encode/decode, plain character
//   scans), so each property is a differential check of the optimized code against an independent reference.
// - Buffers are re-copied before each classifyBuffer call: the verdict memo and the ICU clean-buffer
//   marker are keyed by Buffer identity, so fresh objects force the real computation to run again.
// - Known gaps exposed by these properties are isolated at the bottom in `it.fails` blocks with the exact
//   counterexample, so the suite documents them instead of silently weakening the properties.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { CharsetFault } from "../src/faults";
import { clearConfigCache } from "../src/config";
import {
  AUTO_CJK_CANDIDATES,
  canEncodeAll,
  canEncodeChar,
  decodeToUtf8,
  encodeFromUtf8,
  escapeUnmappable,
  unmappableChars,
} from "../src/encoding/converter";
import {
  classifyBuffer,
  clearClassifyCache,
  exactRoundTrip,
  familyOf,
  NUL_PROBE_LIMIT,
  type Verdict,
} from "../src/encoding/classify";
import { COMMON_HANGUL, JP_KANJI, TOP_HAN } from "../src/encoding/common-scripts";
import {
  detectLineEndingKind,
  detectLineEndingKindFromText,
  dominantLineEndingStyle,
  restoreLineEndings,
  type LineEndingKind,
} from "../src/encoding/line-endings";
import { createOutputTranscoder } from "../src/encoding/stream-transcode";
import { makeWriteOperations } from "../src/operations";
import { putConfig } from "./helpers/tree";

// ---------------------------------------------------------------------------------------------------------------
// Deterministic PRNG (xorshift32). Each test derives its own stream from SEED ^ testId.
// ---------------------------------------------------------------------------------------------------------------

const SEED = 0x5eedc0de;
type Rnd = () => number;

function xorshift32(seed: number): Rnd {
  let x = (seed >>> 0) || 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

const int = (r: Rnd, n: number): number => Math.floor(r() * n);
const pick = <T>(r: Rnd, arr: readonly T[]): T => arr[int(r, arr.length)];
const hex = (b: Buffer): string => b.toString("hex");

function codePoints(lo: number, hi: number): string[] {
  const out: string[] = [];
  for (let cp = lo; cp <= hi; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    out.push(String.fromCodePoint(cp));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Character pools. Everything goes through an iconv-lite per-character round-trip filter so generated
// text only contains characters the target codec encodes and decodes back to the same scalar value.
// Backslash is never generated: it keeps the \uXXXX escape decoder in the Gate 1 tests unambiguous.
// ---------------------------------------------------------------------------------------------------------------

const ASCII_SAFE = Array.from(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 \t.,:;!?()[]{}<>+-=*/#%@&|~\"'`$^_",
);
const HAN_SIMPLIFIED = [...TOP_HAN];
const KANJI_JP = [...JP_KANJI];
const KANA = [...codePoints(0x3041, 0x309f), ...codePoints(0x30a0, 0x30ff)];
// Japanese prose is roughly half kana; kana are the only script evidence separating Japanese from Chinese.
const KANJI_JP_WITH_KANA = [...KANJI_JP, ...KANA, ...KANA];
const HANGUL = [...COMMON_HANGUL];
const HALF_WIDTH_KANA = codePoints(0xff61, 0xff9f);
const BOX_DRAWING = codePoints(0x2500, 0x257f);
const CJK_PUNCT = Array.from("。，、；：？！「」『』（）【】《》〈〉“”‘’…—·");
const FULLWIDTH_ASCII = codePoints(0xff01, 0xff5e);
const LATIN1 = codePoints(0x00a0, 0x00ff);
const EMOJI = Array.from("🚀😀✅❌⚠💡🔧📦🔍🧪🎯🔥📈🧭📌🛠🧩🎬🏁🚦🧨⚡Ω");
const EXT_B = [0x20000, 0x2000b, 0x20027, 0x2a6df, 0x2b740, 0x2ceaf, 0x2ffff].map((cp) => String.fromCodePoint(cp));
// Code units whose UTF-16 bytes contain 0x0A / 0x0D without being newlines (character-aware EOL scan must ignore them).
const UTF16_TRICKY = [0x0a0a, 0x0a0d, 0x0d0a, 0x0d0d, 0x4e0a, 0x4e0d, 0x0a4e, 0x0d4e, 0x0a41, 0x0d41, 0x410a, 0x410d].map((u) =>
  String.fromCharCode(u),
);
const JIS_X_0212_3BYTE = (() => {
  // JIS X 0212 characters encoded as EUC-JP 0x8F + 2 bytes; found deterministically by probing iconv-lite.
  const out: string[] = [];
  for (let cp = 0xa1; cp < 0x3000 && out.length < 6; cp++) {
    const ch = String.fromCodePoint(cp);
    const b = iconv.encode(ch, "EUC-JP");
    if (b.length === 3 && iconv.decode(b, "EUC-JP") === ch) out.push(ch);
  }
  return out;
})();

function lossless(ch: string, enc: string): boolean {
  if (ch === "\ufffd") return false;
  try {
    const b = iconv.encode(ch, enc);
    if (b.includes(0x0a) || b.includes(0x0d) || b.includes(0x00)) return false;
    return iconv.decode(b, enc, { stripBOM: false }) === ch;
  } catch {
    return false;
  }
}

function pool(enc: string, chars: readonly string[]): string[] {
  return chars.filter((ch) => lossless(ch, enc));
}

interface Profile {
  /** Encoding label passed to iconv-lite and expected from classifyBuffer. */
  enc: string;
  /** Expected classifier family (familyOf) when the text carries strong script evidence. */
  family: string;
  /** Non-ASCII pools; pool 0 is the script-defining pool and is drawn most often. */
  pools: string[][];
}

function profile(enc: string, family: string, pools: readonly (readonly string[])[]): Profile {
  return { enc, family, pools: pools.map((p) => pool(enc, p)) };
}

const LEGACY_PROFILES: Profile[] = [
  profile("GBK", "GB", [HAN_SIMPLIFIED, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING, ["€"]]),
  // GB18030-2005 2-byte subset: byte-identical to GBK for these characters, plus the single-byte 0x80 Euro.
  profile("GB18030", "GB", [HAN_SIMPLIFIED, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING, ["€"]]),
  profile("Big5", "Big5", [HAN_SIMPLIFIED, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING]),
  profile("Shift_JIS", "Shift_JIS", [KANJI_JP_WITH_KANA, KANA, HALF_WIDTH_KANA, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING]),
  profile("EUC-KR", "EUC-KR", [HANGUL, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING]),
  profile("EUC-JP", "EUC-JP", [KANJI_JP_WITH_KANA, KANA, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING, JIS_X_0212_3BYTE]),
];

/** GB18030 text that also contains 4-byte sequences (supplementary plane: emoji and CJK Extension B). */
const GB18030_4BYTE_POOLS = [HAN_SIMPLIFIED, EMOJI, EXT_B, CJK_PUNCT, BOX_DRAWING, ["€"]].map((p) => pool("GB18030", p));
const UNICODE_POOLS = [
  HAN_SIMPLIFIED,
  KANA,
  HANGUL,
  EMOJI,
  EXT_B,
  BOX_DRAWING,
  CJK_PUNCT,
  LATIN1,
  FULLWIDTH_ASCII,
  UTF16_TRICKY,
];
// Streaming UTF-16 profiles exclude astral characters: a surrogate pair split across decoder.write() calls is
// emitted as two U+FFFD by the transcoder (KNOWN BUG 8, isolated below).
const UNICODE_POOLS_BMP = UNICODE_POOLS.filter((p) => p !== EMOJI && p !== EXT_B);

// ---------------------------------------------------------------------------------------------------------------
// Text generation: lines joined by CRLF / LF / MIXED / no line ending, mixing ASCII with codec pools.
// ---------------------------------------------------------------------------------------------------------------

type EolStyle = "CRLF" | "LF" | "MIXED" | "NONE";

function genLine(r: Rnd, pools: readonly string[][], length: number, prose = false): string {
  let line = "";
  for (let i = 0; i < length; i++) {
    if (pools.length === 0 || r() < 0.45) {
      line += pick(r, ASCII_SAFE);
      continue;
    }
    // Pool 0 (the script-defining pool) carries most non-ASCII characters: 85% for prose-like text, 60% otherwise.
    const idx = pools.length === 1 || r() < (prose ? 0.85 : 0.6) ? 0 : 1 + int(r, pools.length - 1);
    const chars = pools[idx]!;
    if (chars.length > 0) line += pick(r, chars);
  }
  return line;
}

function genText(r: Rnd, pools: readonly string[][], style: EolStyle, leadScriptChars = 0, prose = false): string {
  const lineCount = style === "NONE" ? 1 : 1 + int(r, 6);
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    let line = i === 0 && leadScriptChars > 0 && pools.length > 0 && pools[0]!.length > 0
      ? Array.from({ length: leadScriptChars }, () => pick(r, pools[0]!)).join("")
      : "";
    line += genLine(r, pools, int(r, 30), prose);
    // A bare CR before a line is noise for every implementation (only "\n" and its predecessor matter).
    if (r() < 0.1) line = "\r" + line;
    lines.push(line);
  }
  const eolOf = (): string => {
    if (style === "CRLF") return "\r\n";
    if (style === "LF") return "\n";
    return r() < 0.5 ? "\r\n" : "\n";
  };
  let text = "";
  for (let i = 0; i < lines.length; i++) {
    text += lines[i]!;
    if (i < lines.length - 1) text += eolOf();
  }
  if (style !== "NONE" && r() < 0.5) text += eolOf();
  return text;
}

// ---------------------------------------------------------------------------------------------------------------
// Valid-case construction.
// ---------------------------------------------------------------------------------------------------------------

const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

interface ValidCase {
  enc: string;
  text: string;
  bytes: Buffer;
  bom: boolean;
  /** Expected familyOf(encoding) for strong-evidence text, or null when no family is expected. */
  family: string | null;
  strong: boolean;
  /** GB18030 case whose bytes contain 4-byte sequences. */
  fourByte?: boolean;
}

function encodeUtf16(text: string, littleEndian: boolean, bom: boolean): Buffer {
  const body = littleEndian ? iconv.encode(text, "utf16le") : iconv.encode(text, "utf16be");
  return bom ? Buffer.concat([littleEndian ? UTF16LE_BOM : UTF16BE_BOM, body]) : body;
}

function pushCase(out: ValidCase[], c: Omit<ValidCase, "bytes"> & { bytes?: Buffer }, encode: (text: string) => Buffer): void {
  const bytes = encode(c.text);
  // Generation invariant: every generated text must decode back to itself under its own codec.
  if (iconv.decode(bytes, c.enc) !== c.text) throw new Error(`generator produced non-round-tripping ${c.enc} text: ${JSON.stringify(c.text)}`);
  out.push({ ...c, bytes });
}

/** Builds valid texts for every codec; `perProfile` texts per profile variant, covering all four EOL styles.
 * Strong-evidence cases are prose-like (script characters dominate) so the family decision has real evidence. */
function buildValidCases(r: Rnd, perProfile: number): ValidCase[] {
  const out: ValidCase[] = [];
  const styles: EolStyle[] = ["CRLF", "LF", "MIXED", "NONE"];
  for (const p of LEGACY_PROFILES) {
    for (let i = 0; i < perProfile; i++) {
      const strong = i % 2 === 0;
      const text = genText(r, p.pools, styles[i % styles.length]!, strong ? 12 : 0, strong);
      pushCase(out, { enc: p.enc, text, bom: false, family: p.family, strong }, (t) => iconv.encode(t, p.enc));
    }
  }
  for (let i = 0; i < perProfile; i++) {
    const strong = i % 2 === 0;
    const text = genText(r, GB18030_4BYTE_POOLS, styles[i % styles.length]!, strong ? 12 : 0, strong);
    pushCase(out, { enc: "GB18030", text, bom: false, family: "GB", strong, fourByte: true }, (t) => iconv.encode(t, "GB18030"));
  }
  for (const bom of [false, true]) {
    for (let i = 0; i < perProfile; i++) {
      const text = genText(r, UNICODE_POOLS, styles[i % styles.length]!, 0);
      pushCase(out, { enc: "UTF-8", text, bom, family: null, strong: false }, (t) =>
        bom ? Buffer.concat([UTF8_BOM, Buffer.from(t, "utf8")]) : Buffer.from(t, "utf8"),
      );
    }
  }
  for (const [enc, le] of [["UTF-16LE", true], ["UTF-16BE", false]] as const) {
    for (const bom of [false, true]) {
      for (let i = 0; i < perProfile; i++) {
        const text = genText(r, UNICODE_POOLS, styles[i % styles.length]!, 0);
        pushCase(out, { enc, text, bom, family: null, strong: false }, (t) => encodeUtf16(t, le, bom));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Independent oracles.
// ---------------------------------------------------------------------------------------------------------------

function refEol(text: string): LineEndingKind {
  let crlf = false;
  let lf = false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0a) continue;
    if (i > 0 && text.charCodeAt(i - 1) === 0x0d) crlf = true;
    else lf = true;
  }
  if (crlf && lf) return "MIXED";
  if (crlf) return "CRLF";
  if (lf) return "LF";
  return "NONE";
}

/** iconv-lite oracle for byte-exact lossless round-trip (the definition exactRoundTrip's fast DFA must match). */
function refRoundTrip(buf: Buffer, enc: string): boolean {
  try {
    const text = iconv.decode(buf, enc);
    if (text.includes("\ufffd")) return false;
    return iconv.encode(text, enc).equals(buf);
  } catch {
    return false;
  }
}

/** iconv-lite oracle for encodability (the definition canEncodeAll / canEncodeChar must match). */
function refEncodable(text: string, enc: string): boolean {
  try {
    if (text.includes("\ufffd")) return false;
    return iconv.decode(iconv.encode(text, enc), enc, { stripBOM: false }) === text;
  } catch {
    return false;
  }
}

/** Reverses escapeUnmappable: every \uXXXX (or surrogate \uXXXX\uXXXX pair) becomes its code point again. */
function decodeEscapes(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const m = /^\\u([0-9a-f]{4})/i.exec(s.slice(i, i + 6));
    if (!m) {
      out += s[i];
      continue;
    }
    const hi = parseInt(m[1]!, 16);
    i += 5;
    if (hi >= 0xd800 && hi <= 0xdbff) {
      const lo = /^\\u([0-9a-f]{4})/i.exec(s.slice(i + 1, i + 7));
      const loVal = lo ? parseInt(lo[1]!, 16) : -1;
      if (loVal >= 0xdc00 && loVal <= 0xdfff) {
        out += String.fromCodePoint(0x10000 + ((hi - 0xd800) << 10) + (loVal - 0xdc00));
        i += 6;
        continue;
      }
    }
    out += String.fromCharCode(hi);
  }
  return out;
}

/** Random corruption: overwrite 1..3 bytes with high bytes, or splice in a random byte. */
function mutate(r: Rnd, src: Buffer): Buffer {
  const b = Buffer.from(src);
  const n = 1 + int(r, 3);
  for (let i = 0; i < n && b.length > 0; i++) {
    const at = int(r, b.length);
    if (r() < 0.3) return Buffer.concat([b.subarray(0, at), Buffer.from([int(r, 256)]), b.subarray(at)]);
    b[at] = 0x80 + int(r, 128);
  }
  return b;
}

const TEXT_KINDS = new Set(["ascii", "utf8", "utf8-bom", "utf16le", "utf16be", "cjk"]);
const bomLenOf = (v: Verdict): number => (v.kind === "utf8-bom" ? 3 : v.kind === "utf16le" || v.kind === "utf16be" ? 2 : 0);
const ctx = (c: ValidCase) => `${c.enc}${c.bom ? "+BOM" : ""} style-hex=${hex(c.bytes)} text=${JSON.stringify(c.text)}`;

// ---------------------------------------------------------------------------------------------------------------

describe("Seeded property tests: classifier (docs/DESIGN-REVIEW.md §3 #10)", () => {
  it("P1 soundness: every text verdict re-encodes decode(bytes) to the exact original bytes with zero U+FFFD; ICU and iconv decode paths agree", () => {
    const r = xorshift32(SEED ^ 1);
    const cases = buildValidCases(r, 30);
    let textVerdicts = 0;
    let cjkVerdicts = 0;
    let familyChecked = 0;
    for (const c of cases) {
      const v = classifyBuffer(Buffer.from(c.bytes));
      if (!TEXT_KINDS.has(v.kind)) continue;
      const body = c.bytes.subarray(bomLenOf(v));
      const text = decodeToUtf8(c.bytes, v.encoding);
      expect(text.includes("\ufffd"), `U+FFFD in ${ctx(c)}`).toBe(false);
      expect(encodeFromUtf8(text, v.encoding).equals(body), `re-encode mismatch ${v.encoding} ${ctx(c)}`).toBe(true);
      // A fresh Buffer skips the ICU clean-buffer marker, so the iconv path must produce the same text.
      expect(decodeToUtf8(Buffer.from(c.bytes), v.encoding), `ICU/iconv divergence ${ctx(c)}`).toBe(text);
      expect(v.bom, `bom flag ${ctx(c)}`).toBe(c.bom);
      textVerdicts++;
      if (v.kind === "cjk") {
        expect(v.candidates, `candidates ${ctx(c)}`).toContain(v.encoding);
        expect(v.hasFffd).toBe(false);
        for (const cand of v.candidates) {
          expect(exactRoundTrip(Buffer.from(c.bytes), cand), `candidate ${cand} not lossless ${ctx(c)}`).toBe(true);
        }
        cjkVerdicts++;
        if (c.strong && c.family !== "EUC-KR") {
          // Strong script evidence must pick the real family; 4-byte GB18030 is only representable in GB18030.
          // EUC-KR is excluded: see KNOWN ISSUE 4 below (ordinary Korean sentences flip to GB18030 mojibake).
          expect(c.fourByte ? v.encoding : familyOf(v.encoding), `family ${v.encoding} ${ctx(c)}`).toBe(c.fourByte ? "GB18030" : c.family);
          expect(v.crossFamilyAmbiguous, `ambiguous despite strong evidence ${ctx(c)}`).toBe(false);
          familyChecked++;
        }
      }
    }
    expect(textVerdicts).toBeGreaterThan(250);
    expect(cjkVerdicts).toBeGreaterThan(150);
    expect(familyChecked).toBeGreaterThan(80);
  });

  it("P2 determinism: repeated calls on fresh buffers are idempotent; exhaustive=false changes only the candidate list width", () => {
    const r = xorshift32(SEED ^ 2);
    for (const c of buildValidCases(r, 8)) {
      const v1 = classifyBuffer(Buffer.from(c.bytes));
      const v2 = classifyBuffer(Buffer.from(c.bytes));
      expect(v2).toEqual(v1);
      expect(v2).not.toBe(v1); // memo is per Buffer object; the verdict was recomputed
      const limited = classifyBuffer(Buffer.from(c.bytes), null, { exhaustive: false });
      expect(limited.kind, ctx(c)).toBe(v1.kind);
      expect(limited.encoding, ctx(c)).toBe(v1.encoding);
      expect(limited.bom).toBe(v1.bom);
      if (v1.kind === "cjk") {
        expect(limited.exhaustive).toBe(false);
        expect(limited.candidates).toHaveLength(1);
        expect(v1.exhaustive).toBe(true);
      }
    }
  });

  it("P2b candidate-order invariance: candidateOrder permutes preference but never kind, family or the passing candidate set", () => {
    const r = xorshift32(SEED ^ 22);
    const order = [...AUTO_CJK_CANDIDATES];
    for (const c of buildValidCases(r, 6).filter((x) => x.enc !== "UTF-8" && !x.bom)) {
      const base = classifyBuffer(Buffer.from(c.bytes));
      for (let k = 0; k < 3; k++) {
        const shuffled = [...order].sort(() => r() - 0.5);
        const v = classifyBuffer(Buffer.from(c.bytes), null, { candidateOrder: shuffled });
        expect(v.kind, `${shuffled.join(",")} ${ctx(c)}`).toBe(base.kind);
        expect(v.family, ctx(c)).toBe(base.family);
        expect(v.crossFamilyAmbiguous, ctx(c)).toBe(base.crossFamilyAmbiguous);
        if (base.kind === "cjk") expect([...v.candidates].sort(), `candidate set ${ctx(c)}`).toEqual([...base.candidates].sort());
      }
    }
  });

  it("P3 differential: exactRoundTrip agrees with the iconv-lite oracle for every auto candidate on valid, truncated and mutated bytes", () => {
    const r = xorshift32(SEED ^ 3);
    let compared = 0;
    let positives = 0;
    for (const c of buildValidCases(r, 10)) {
      const variants = [c.bytes, mutate(r, c.bytes), mutate(r, c.bytes), c.bytes.subarray(0, int(r, c.bytes.length + 1))];
      for (const variant of variants) {
        for (const enc of AUTO_CJK_CANDIDATES) {
          const buf = Buffer.from(variant);
          const expected = refRoundTrip(buf, enc);
          const actual = exactRoundTrip(buf, enc);
          expect(actual, `exactRoundTrip(${enc}, ${hex(buf)})`).toBe(expected);
          if (actual) positives++;
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(1500);
    expect(positives).toBeGreaterThan(200);
  });

  it("P4 binary guard: a NUL within bytes 0..8191 forces BINARY unless a UTF-16 BOM prefixes a valid body; the probe stops at NUL_PROBE_LIMIT", () => {
    const r = xorshift32(SEED ^ 4);
    let checked = 0;
    for (const c of buildValidCases(r, 8)) {
      if (c.bom && c.enc === "UTF-8") continue; // UTF-8 BOM + NUL is KNOWN GAP 3 (isolated below).
      const utf16 = c.enc === "UTF-16LE" || c.enc === "UTF-16BE";
      if (utf16 && c.bom) {
        if (c.text.length < 2) continue; // FF FE 00 00 is the UTF-32LE BOM, so U+0000 cannot follow the BOM directly.
        // Insert a U+0000 code unit at a boundary that is not inside a surrogate pair: the body stays valid.
        const units: number[] = [];
        for (let i = 1; i < c.text.length; i++) if (!(c.text.charCodeAt(i - 1) >= 0xd800 && c.text.charCodeAt(i - 1) <= 0xdbff)) units.push(i);
        const at = 2 + 2 * pick(r, units);
        const bytes = Buffer.concat([c.bytes.subarray(0, at), Buffer.from([0, 0]), c.bytes.subarray(at)]);
        const v = classifyBuffer(Buffer.from(bytes));
        expect(v.kind, `${c.enc} +U+0000 at unit ${at}`).toBe(c.enc === "UTF-16LE" ? "utf16le" : "utf16be");
        checked++;
        continue;
      }
      const at = int(r, Math.min(c.bytes.length, NUL_PROBE_LIMIT) + 1);
      const bytes = Buffer.concat([c.bytes.subarray(0, at), Buffer.from([0]), c.bytes.subarray(at)]);
      expect(classifyBuffer(Buffer.from(bytes)).kind, `${c.enc} NUL@${at}`).toBe("binary");
      checked++;
    }
    // FF FE 00 00 is the UTF-32LE BOM: binary, even though FF FE + a U+0000 code unit is also valid UTF-16LE.
    expect(classifyBuffer(Buffer.concat([UTF16LE_BOM, Buffer.from([0, 0]), Buffer.from("AB", "utf16le")])).kind).toBe("binary");
    // Exact probe boundary: NUL at index 8191 is binary, at index 8192 it is outside the probe window.
    expect(NUL_PROBE_LIMIT).toBe(8192);
    expect(classifyBuffer(Buffer.concat([Buffer.alloc(NUL_PROBE_LIMIT - 1, 0x41), Buffer.from([0]), Buffer.alloc(16, 0x41)])).kind).toBe("binary");
    expect(classifyBuffer(Buffer.concat([Buffer.alloc(NUL_PROBE_LIMIT, 0x41), Buffer.from([0]), Buffer.alloc(16, 0x41)])).kind).toBe("ascii");
    expect(checked).toBeGreaterThan(80);
  });

  it("P5 line endings: detectLineEndingKind matches an independent decoded-character scan for every codec and style, including UTF-16 code units with 0x0A/0x0D bytes", () => {
    const r = xorshift32(SEED ^ 5);
    const tally: Record<LineEndingKind, number> = { CRLF: 0, LF: 0, MIXED: 0, NONE: 0 };
    for (const c of buildValidCases(r, 24)) {
      const expected = refEol(c.text);
      tally[expected]++;
      expect(detectLineEndingKind(Buffer.from(c.bytes), c.enc), `encoding-aware ${ctx(c)}`).toBe(expected);
      expect(detectLineEndingKindFromText(c.text), ctx(c)).toBe(expected);
      if (c.bom) expect(detectLineEndingKind(Buffer.from(c.bytes)), `BOM sniff ${ctx(c)}`).toBe(expected);
      const dom = dominantLineEndingStyle(Buffer.from(c.bytes), c.enc);
      if (expected === "CRLF" || expected === "LF") expect(dom, ctx(c)).toBe(expected);
      for (const style of ["CRLF", "LF"] as const) {
        const once = restoreLineEndings(c.text, style);
        expect(restoreLineEndings(once, style), `restore idempotence ${ctx(c)}`).toBe(once);
        if (once.includes("\n")) expect(refEol(once), `restore ${style} ${ctx(c)}`).toBe(style);
      }
    }
    expect(tally.CRLF).toBeGreaterThan(20);
    expect(tally.LF).toBeGreaterThan(20);
    expect(tally.MIXED).toBeGreaterThan(20);
    expect(tally.NONE).toBeGreaterThan(20);
    // Why the character-aware path exists: raw byte scanning reads CRLF UTF-16 as LF (0x0D 0x00 0x0A 0x00).
    const crlfLe = encodeUtf16("a\r\nb", true, false);
    expect(detectLineEndingKind(crlfLe, "UTF-16LE")).toBe("CRLF");
    expect(detectLineEndingKind(Buffer.from(crlfLe), "UTF-16LE")).toBe("CRLF");
    expect(detectLineEndingKind(Buffer.concat([UTF16BE_BOM, encodeUtf16("a\r\nb", false, false)]))).toBe("CRLF");
    expect(detectLineEndingKind(encodeUtf16("上\r\n下", true, false), "UTF-16LE")).toBe("CRLF");
  });

  it("P6 ISO-8859-1: never auto-guessed (cjk verdicts are byte-exact mojibake, otherwise unknown/ascii/utf8/binary); force=>config decodes exactly", () => {
    const r = xorshift32(SEED ^ 6);
    const styles: EolStyle[] = ["CRLF", "LF", "MIXED", "NONE"];
    let cjk = 0;
    for (let i = 0; i < 200; i++) {
      const text = genText(r, [LATIN1], styles[i % styles.length]!, 0);
      if (text.length === 0) continue; // an empty buffer is always utf8, force notwithstanding
      const bytes = Buffer.from(text, "latin1");
      const v = classifyBuffer(Buffer.from(bytes));
      expect(["cjk", "unknown", "binary", "ascii", "utf8"], `latin1 ${hex(bytes)}`).toContain(v.kind);
      if (v.kind === "cjk") {
        expect(refRoundTrip(bytes, v.encoding), `mojibake verdict not byte-exact ${hex(bytes)}`).toBe(true);
        expect(v.encoding.toLowerCase()).not.toContain("8859");
        cjk++;
      }
      const forced = classifyBuffer(Buffer.from(bytes), { sourceEncoding: "ISO-8859-1", force: true });
      expect(forced.kind).toBe("config");
      expect(forced.configReason).toBe("force");
      expect(forced.encoding).toBe("ISO-8859-1");
      expect(forced.hasFffd).toBe(false);
      expect(iconv.decode(bytes, "ISO-8859-1")).toBe(text);
    }
    expect(cjk).toBeGreaterThan(10);
    // Documented edge: empty input ignores force because there are no bytes to decode.
    expect(classifyBuffer(Buffer.alloc(0), { sourceEncoding: "ISO-8859-1", force: true }).kind).toBe("utf8");
  });

  it("P7 UTF-16 edge cases: odd byte length or an unpaired surrogate never classifies as UTF-16; BOM-less UTF-16 is binary/ascii by design", () => {
    const r = xorshift32(SEED ^ 7);
    for (const c of buildValidCases(r, 6).filter((x) => x.enc.startsWith("UTF-16") && x.bom)) {
      const odd = c.bytes.subarray(0, c.bytes.length - 1);
      expect(classifyBuffer(Buffer.from(odd)).kind, `odd ${c.enc}`).not.toBe(c.enc === "UTF-16LE" ? "utf16le" : "utf16be");
      // Drop the low surrogate of the first astral character, keeping the high surrogate unpaired.
      const idx = Array.from(c.text).findIndex((ch) => ch.length === 2);
      if (idx >= 0) {
        let offset = 0;
        for (const ch of Array.from(c.text).slice(0, idx)) offset += ch.length;
        const at = 2 + 2 * offset;
        const broken = Buffer.concat([c.bytes.subarray(0, at + 2), c.bytes.subarray(at + 4)]);
        expect(classifyBuffer(Buffer.from(broken)).kind, `lone surrogate ${c.enc}`).not.toBe(c.enc === "UTF-16LE" ? "utf16le" : "utf16be");
      }
    }
    // Lone high surrogate followed by a BMP character, no NUL bytes anywhere (so the NUL guard is not what rejects it).
    const lone = Buffer.concat([UTF16LE_BOM, Buffer.from([0x3d, 0xd8, 0x2d, 0x4e])]);
    expect(classifyBuffer(Buffer.from(lone)).kind).not.toBe("utf16le");
    for (const c of buildValidCases(r, 6).filter((x) => x.enc.startsWith("UTF-16") && !x.bom)) {
      const kind = classifyBuffer(Buffer.from(c.bytes)).kind;
      expect(["binary", "ascii", "utf8", "unknown", "cjk"], `BOM-less ${c.enc} ${ctx(c)}`).toContain(kind);
    }
  });
});

describe("Seeded property tests: streaming shell-output transcoder", () => {
  interface StreamProfile {
    name: string;
    encode: (text: string) => Buffer;
    /** Bytes the transcoder must emit for valid input: passthrough input or the UTF-8 encoding of the text. */
    expected: (text: string, bytes: Buffer) => Buffer;
    family: string | null;
    /** Declared encoding passed as priorityEncoding; null lets BOM / UTF-8 detection decide. */
    priority: string | null;
    pools: string[][];
    mode: "passthrough" | "transcoded";
  }

  const STREAM_PROFILES: StreamProfile[] = [
    ...LEGACY_PROFILES.map(
      (p): StreamProfile => ({
        name: p.enc,
        encode: (t) => iconv.encode(t, p.enc),
        expected: (t) => Buffer.from(t, "utf8"),
        family: p.family,
        priority: p.enc,
        pools: p.pools,
        mode: "transcoded" as const,
      }),
    ),
    {
      name: "UTF-8",
      encode: (t) => Buffer.from(t, "utf8"),
      expected: (_t, bytes) => bytes,
      family: null,
      priority: null,
      pools: UNICODE_POOLS.map((p) => pool("UTF-8", p)),
      mode: "passthrough",
    },
    {
      name: "UTF-8+BOM",
      encode: (t) => Buffer.concat([UTF8_BOM, Buffer.from(t, "utf8")]),
      expected: (_t, bytes) => bytes,
      family: null,
      priority: null,
      pools: UNICODE_POOLS.map((p) => pool("UTF-8", p)),
      mode: "passthrough",
    },
    {
      name: "UTF-16LE+BOM",
      encode: (t) => encodeUtf16(t, true, true),
      expected: (t) => Buffer.from(t, "utf8"),
      family: null,
      priority: null,
      pools: UNICODE_POOLS_BMP.map((p) => pool("UTF-16LE", p)),
      mode: "transcoded",
    },
    {
      name: "UTF-16BE+BOM",
      encode: (t) => encodeUtf16(t, false, true),
      expected: (t) => Buffer.from(t, "utf8"),
      family: null,
      priority: null,
      pools: UNICODE_POOLS_BMP.map((p) => pool("UTF-16BE", p)),
      mode: "transcoded",
    },
  ];

  /** Byte length of every character in `enc`; GB18030 here only contains 2-byte characters (see KNOWN BUG 1). */
  function charLengths(text: string, enc: string): number[] {
    if (enc.startsWith("UTF-16")) return Array.from(text, (ch) => ch.length * 2);
    if (enc === "UTF-8" || enc === "UTF-8+BOM") return Array.from(text, (ch) => Buffer.byteLength(ch, "utf8"));
    return Array.from(text, (ch) => iconv.encode(ch, enc).length);
  }

  function run(chunks: Buffer[], sampleBytes: number, priorityEncoding: string | null) {
    // A declared priorityEncoding (the project sourceEncoding path) is the only configuration that transcodes
    // every family correctly today: null makes the classifier prefer GB18030 (KNOWN BUG 5), a non-candidate
    // fallback such as "UTF-8" turns unclassifiable windows into config/undecidable verdicts (KNOWN BUG 6),
    // and tiny windows can round-trip as Shift_JIS (KNOWN BUG 7). Those paths are isolated below.
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null, priorityEncoding, sampleBytes });
    const out: Buffer[] = [];
    for (const ch of chunks) out.push(tr.push(ch));
    out.push(tr.finish());
    return { out: Buffer.concat(out), stats: tr.stats() };
  }

  /** Split points inside every character (one chunk per byte), with occasional empty chunks. */
  function byteChunks(r: Rnd, bytes: Buffer): Buffer[] {
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.length; i++) {
      chunks.push(bytes.subarray(i, i + 1));
      if (r() < 0.05) chunks.push(Buffer.alloc(0));
    }
    if (r() < 0.5) chunks.push(Buffer.alloc(0));
    return chunks;
  }

  /** Character-aligned except that each character is split with probability 0.5; empty chunks interspersed. */
  function charChunks(r: Rnd, bytes: Buffer, lengths: number[], bom: number): Buffer[] {
    const chunks: Buffer[] = [];
    let pos = 0;
    if (bom > 0) {
      if (r() < 0.5) {
        for (let k = 0; k < bom; k++) chunks.push(bytes.subarray(k, k + 1));
      } else {
        chunks.push(bytes.subarray(0, bom));
      }
      pos = bom;
    }
    for (const len of lengths) {
      if (r() < 0.5) {
        for (let k = 0; k < len; k++) chunks.push(bytes.subarray(pos + k, pos + k + 1));
      } else {
        chunks.push(bytes.subarray(pos, pos + len));
      }
      if (r() < 0.1) chunks.push(Buffer.alloc(0));
      pos += len;
    }
    return chunks;
  }

  it("S1/S2 random chunk splits (1-byte, mid-character, mid-surrogate, mid-BOM, empty) reproduce single-shot decoding bit-for-bit", () => {
    const r = xorshift32(SEED ^ 11);
    const styles: EolStyle[] = ["CRLF", "LF", "MIXED", "NONE"];
    let strictChecked = 0;
    let runs = 0;
    for (const p of STREAM_PROFILES) {
      const pools = p.pools;
      for (let i = 0; i < 14; i++) {
        const text = genText(r, pools, styles[i % styles.length]!, p.family ? 12 : 0, true);
        const bytes = p.encode(text);
        const sampleBytes = 64 + int(r, 448);
        const single = run([Buffer.from(bytes)], sampleBytes, p.priority);
        const expected = p.expected(text, bytes);
        // Generator invariant: the codec must decode the text back unchanged (the split properties assume valid input).
        if (iconv.decode(bytes, p.name.replace("+BOM", "").replace("UTF-16LE", "utf16le").replace("UTF-16BE", "utf16be")) !== text) {
          throw new Error(`generator produced non-round-tripping ${p.name} text: ${JSON.stringify(text.slice(0, 120))}`);
        }
        const diag = `${p.name} sampleBytes=${sampleBytes} stats=${JSON.stringify(single.stats)}\n text=${JSON.stringify(text.slice(0, 160))}\n   out=${JSON.stringify(single.out.toString("utf8").slice(0, 160))}`;
        // S2 applies only when the classifier confidently identifies the family. EUC-KR is excluded: its score margin
        // is marginal, so a short sample window is often scored ambiguous even when the whole stream is not (KNOWN ISSUE 4).
        const full = classifyBuffer(Buffer.from(bytes));
        const confident =
          p.family === null ||
          (p.family !== "EUC-KR" && full.kind === "cjk" && !full.crossFamilyAmbiguous && familyOf(full.encoding) === p.family);
        if (confident) expect(single.out.equals(expected), `single-chunk ${diag}`).toBe(true);
        expect(single.stats.mode, p.name).toBe(p.mode);
        expect(single.stats.lossy, p.name).toBe(false);
        expect(single.stats.inBytes, p.name).toBe(bytes.length);
        expect(single.out.toString("utf8").includes("\ufffd"), `U+FFFD ${p.name}`).toBe(false);

        const bom = p.name.endsWith("+BOM") ? (p.name === "UTF-8+BOM" ? 3 : 2) : 0;
        const lengths = charLengths(text, p.name.replace("+BOM", ""));
        const splits = [
          byteChunks(r, bytes),
          charChunks(r, bytes, lengths, bom),
          // Random sizes 1..17 independent of character boundaries.
          (() => {
            const out: Buffer[] = [];
            for (let pos = 0; pos < bytes.length; ) {
              const step = 1 + int(r, 17);
              out.push(bytes.subarray(pos, Math.min(bytes.length, pos + step)));
              if (r() < 0.1) out.push(Buffer.alloc(0));
              pos += step;
            }
            return out;
          })(),
        ];
        for (const chunks of splits) {
          const res = run(chunks, sampleBytes, p.priority);
          runs++;
          expect(res.out.equals(single.out), `split drift ${p.name} sampleBytes=${sampleBytes} chunks=${chunks.length} text=${JSON.stringify(text.slice(0, 120))}`).toBe(true);
          expect(res.stats.mode, p.name).toBe(single.stats.mode);
          expect(res.stats.encoding, p.name).toBe(single.stats.encoding);
          expect(res.stats.inBytes, p.name).toBe(bytes.length);
          expect(res.stats.lossy, `lossy ${p.name} text=${JSON.stringify(text.slice(0, 120))}`).toBe(false);
          // S1: identical to a one-shot iconv-lite decode under the encoding the transcoder selected.
          const oneShot = res.stats.encoding ? Buffer.from(iconv.decode(bytes, res.stats.encoding), "utf8") : Buffer.from(bytes);
          expect(res.out.equals(oneShot), `vs one-shot ${res.stats.encoding} ${p.name} text=${JSON.stringify(text.slice(0, 120))}`).toBe(true);
          // S2: with a confidently identified family the output is the original text.
          if (confident) {
            expect(res.out.equals(expected), `text mismatch ${p.name} chosen=${res.stats.encoding} text=${JSON.stringify(text.slice(0, 120))}`).toBe(true);
            strictChecked++;
          }
        }
      }
    }
    expect(runs).toBeGreaterThan(400);
    expect(strictChecked).toBeGreaterThan(250);
  });
});

describe("Seeded property tests: Gate 1 unmappable policies", () => {
  const GATE_ENCODINGS = ["GBK", "GB2312", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "GB18030", "ISO-8859-1", "UTF-16LE", "UTF-16BE"];
  // Emoji, CJK Extension B, box drawing, CJK punctuation, noncharacters and unassigned BMP slots next to plain text.
  const GATE_POOLS = [EMOJI, EXT_B, BOX_DRAWING, CJK_PUNCT, LATIN1, ["\ufffe", "\uffff", "\u0378", "\ue000", "𠀋", "€", "〜", "─"], HAN_SIMPLIFIED, KANA, HANGUL];
  /** Characters GB18030 covers but strict GBK rejects (emoji, CJK Extension B): the drop-to-gb18030 upgrade cases. */
  const GB18030_ONLY = [...EMOJI, ...EXT_B].filter((ch) => !canEncodeChar(ch, "GBK") && canEncodeChar(ch, "GB18030"));

  function genGateText(r: Rnd): string {
    return genText(r, GATE_POOLS, pick(r, ["CRLF", "LF", "NONE"] as const), 0);
  }

  it("G1 error policy primitives: canEncodeAll <=> no unmappable chars <=> iconv-lite round-trip is lossless, per text and per char", () => {
    const r = xorshift32(SEED ^ 31);
    let rejections = 0;
    let acceptances = 0;
    for (let i = 0; i < 300; i++) {
      const text = genGateText(r);
      for (const enc of GATE_ENCODINGS) {
        const all = canEncodeAll(text, enc);
        const bad = unmappableChars(text, enc);
        expect(all, `canEncodeAll vs unmappableChars ${enc} ${JSON.stringify(text)}`).toBe(bad.length === 0);
        expect(all, `canEncodeAll vs iconv oracle ${enc} ${JSON.stringify(text)}`).toBe(refEncodable(text, enc));
        expect([...bad].sort(), `distinct unmappable ${enc}`).toEqual([...new Set(Array.from(text).filter((ch) => !canEncodeChar(ch, enc)))].sort());
        for (const ch of new Set(Array.from(text))) {
          expect(canEncodeChar(ch, enc), `canEncodeChar ${enc} U+${ch.codePointAt(0)!.toString(16)}`).toBe(refEncodable(ch, enc));
        }
        if (all) acceptances++;
        else rejections++;
      }
    }
    expect(acceptances).toBeGreaterThan(300);
    expect(rejections).toBeGreaterThan(1000);
  });

  it("G2 escape policy: escaped text is encodable, idempotent, U+FFFD-free and reverses exactly to the original", () => {
    const r = xorshift32(SEED ^ 32);
    let escapedCases = 0;
    for (let i = 0; i < 200; i++) {
      const text = genGateText(r);
      for (const enc of ["GBK", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "ISO-8859-1"]) {
        const escaped = escapeUnmappable(text, enc);
        expect(canEncodeAll(escaped, enc), `escaped not encodable ${enc}`).toBe(true);
        expect(escapeUnmappable(escaped, enc), `not idempotent ${enc}`).toBe(escaped);
        expect(escaped.includes("\ufffd"), `U+FFFD ${enc}`).toBe(false);
        expect(decodeEscapes(escaped), `escape not reversible ${enc} ${JSON.stringify(text)}`).toBe(text);
        if (canEncodeAll(text, enc)) expect(escaped, `identity ${enc}`).toBe(text);
        else {
          // Every escape sequence corresponds to an unmappable character and nothing else was altered.
          const stripped = escaped.replace(/\\u[0-9a-f]{4}/gi, "");
          const kept = Array.from(text).filter((ch) => canEncodeChar(ch, enc)).join("");
          expect(stripped, `kept characters ${enc}`).toBe(kept);
          escapedCases++;
        }
      }
    }
    expect(escapedCases).toBeGreaterThan(200);
  });

  it("G3 drop-to-gb18030: GBK bytes are a byte-identical subset of GB18030 (sole exception: U+20AC), so upgrading preserves every GBK-encodable prefix", () => {
    const r = xorshift32(SEED ^ 33);
    // U+20AC is excluded: iconv-lite encodes it as the single byte 0x80 in GBK but as A2 E3 in GB18030.
    expect(encodeFromUtf8("€", "GBK")).toEqual(Buffer.from([0x80]));
    expect(encodeFromUtf8("€", "GB18030")).toEqual(Buffer.from([0xa2, 0xe3]));
    expect(exactRoundTrip(Buffer.from([0x80]), "GBK")).toBe(true);
    expect(exactRoundTrip(Buffer.from([0x80]), "GB18030")).toBe(false);
    expect(exactRoundTrip(Buffer.from([0xa2, 0xe3]), "GB18030")).toBe(true);
    const gbkPools = [HAN_SIMPLIFIED, CJK_PUNCT, FULLWIDTH_ASCII, BOX_DRAWING].map((p) => pool("GBK", p));
    for (let i = 0; i < 150; i++) {
      const gbkText = genText(r, gbkPools, "LF", 3);
      expect(canEncodeAll(gbkText, "GBK"), `generator ${JSON.stringify(gbkText)}`).toBe(true);
      const gbkBytes = encodeFromUtf8(gbkText, "GBK");
      const gb18030Bytes = encodeFromUtf8(gbkText, "GB18030");
      expect(gb18030Bytes.equals(gbkBytes), `byte compatibility ${JSON.stringify(gbkText)}`).toBe(true);
      expect(gb18030Bytes.equals(iconv.encode(gbkText, "GB18030"))).toBe(true);
      expect(exactRoundTrip(Buffer.from(gb18030Bytes), "GBK")).toBe(true);

      const extra = GB18030_ONLY[int(r, GB18030_ONLY.length)]! + Array.from({ length: int(r, 4) }, () => pick(r, GB18030_ONLY)).join("");
      const upgraded = gbkText + extra;
      expect(canEncodeAll(upgraded, "GBK")).toBe(false);
      expect(unmappableChars(upgraded, "GB18030"), `GB18030 must cover ${JSON.stringify(extra)}`).toEqual([]);
      const bytes = encodeFromUtf8(upgraded, "GB18030");
      expect(bytes.subarray(0, gbkBytes.length).equals(gbkBytes), "GBK prefix bytes must be unchanged").toBe(true);
      expect(iconv.decode(bytes, "GB18030")).toBe(upgraded);
      expect(classifyBuffer(Buffer.from(bytes)).encoding, "4-byte content pins GB18030").toBe("GB18030");
    }
  });

  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined!;
  });

  it("G4 end-to-end write: error keeps disk bytes, escape writes \\uXXXX in GBK, drop-to-gb18030 writes GB18030 with the GBK prefix intact", async () => {
    const r = xorshift32(SEED ^ 34);
    expect(GB18030_ONLY.length).toBeGreaterThan(10);
    const gbkPools = [HAN_SIMPLIFIED, CJK_PUNCT].map((p) => pool("GBK", p));
    const ops = makeWriteOperations();
    const newDir = (): string => {
      clearConfigCache();
      clearClassifyCache();
      dir = mkdtempSync(join(tmpdir(), "enpin-gate1-prop-"));
      return dir;
    };
    let errorChecked = 0;
    let escapeChecked = 0;
    let dropChecked = 0;
    for (let i = 0; i < 10; i++) {
      const baseText = genText(r, gbkPools, "CRLF", 6);
      const baseBytes = iconv.encode(baseText, "GBK");
      // Extra content starts with a GB18030-only character and may mix in GBK-mappable punctuation.
      const extra = pick(r, GB18030_ONLY) + Array.from({ length: int(r, 4) }, () => (r() < 0.5 ? pick(r, gbkPools[1]!) : pick(r, GB18030_ONLY))).join("");
      const text = baseText + "// 注释 " + extra + "\r\n";
      expect(canEncodeAll(text, "GBK"), `case must be GBK-unmappable ${JSON.stringify(text)}`).toBe(false);

      // error (default): refuse, report UNMAPPABLE, leave the file untouched.
      let root = newDir();
      putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK" });
      let file = join(root, "Case.java");
      writeFileSync(file, baseBytes);
      let caught: unknown;
      try {
        await ops.writeFile(file, text);
      } catch (e) {
        caught = e;
      }
      expect(caught, "error policy must throw").toBeInstanceOf(CharsetFault);
      expect((caught as CharsetFault).code).toBe("UNMAPPABLE");
      expect((caught as CharsetFault).outcome).toBe("not_applied");
      expect(readFileSync(file).equals(baseBytes), "error policy must not touch disk").toBe(true);
      errorChecked++;

      // escape: file stays GBK and decodes to the escaped text.
      root = newDir();
      putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "escape" });
      file = join(root, "Case.java");
      writeFileSync(file, baseBytes);
      await ops.writeFile(file, text);
      const escapedDisk = readFileSync(file);
      expect(familyOf(classifyBuffer(Buffer.from(escapedDisk)).encoding), "escaped file stays in the GB family").toBe("GB");
      expect(iconv.decode(escapedDisk, "GBK"), "escaped content").toBe(escapeUnmappable(text, "GBK"));
      expect(decodeEscapes(iconv.decode(escapedDisk, "GBK"))).toBe(text);
      escapeChecked++;

      // drop-to-gb18030: file becomes GB18030, decodes exactly, and the GBK-encodable prefix keeps its bytes.
      root = newDir();
      putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "drop-to-gb18030" });
      file = join(root, "Case.java");
      writeFileSync(file, baseBytes);
      await ops.writeFile(file, text);
      const disk = readFileSync(file);
      expect(classifyBuffer(Buffer.from(disk)).encoding, "dropped file classifies as GB18030").toBe("GB18030");
      expect(iconv.decode(disk, "GB18030"), "dropped content").toBe(text);
      const prefixLen = encodeFromUtf8(baseText + "// 注释 ", "GBK").length;
      expect(disk.subarray(0, prefixLen).equals(encodeFromUtf8(baseText + "// 注释 ", "GBK")), "GBK prefix bytes unchanged").toBe(true);
      dropChecked++;
    }
    expect(errorChecked + escapeChecked + dropChecked).toBe(30);
  });
});

describe("Documented gaps exposed by these properties (isolated; each `it.fails` flips to failing once the gap is fixed)", () => {
  it.fails("KNOWN BUG 1: iconv-lite's streaming GB18030 decoder drops the low surrogate when a 1-byte chunk completes a 4-byte sequence (DBCSDecoder.write sizes its UTF-16 output as buf.length*2)", () => {
    // Counterexample: "中文🚀B\r\n" in GB18030 = d6d0 cec4 95308b34 42 0d0a; after the 4-byte sample window is
    // classified, the emoji's last byte 0x34 arrives alone and iconv-lite returns only U+D83D, which becomes U+FFFD.
    const bytes = iconv.encode("中文🚀B\r\n", "GB18030");
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null, sampleBytes: 4 });
    const out: Buffer[] = [];
    for (const b of bytes) out.push(tr.push(Buffer.from([b])));
    out.push(tr.finish());
    expect(tr.stats().encoding).toBe("GB18030");
    expect(Buffer.concat(out).toString("utf8")).toBe("中文🚀B\r\n");
  });

  it.fails("KNOWN BUG 2: sampleBytes <= 2 lets a lone CJK lead byte masquerade as a truncated UTF-8 prefix, so the whole GBK stream is passed through raw", () => {
    // Counterexample: GBK "中文字\r\n" = d6d0 cec4 d7d6 0d0a pushed one byte at a time with sampleBytes=1;
    // decide() sees the single byte 0xD6 (a valid 2-byte UTF-8 lead), treats it as a cut UTF-8 character and
    // emits binary-passthrough. The same stream transcodes correctly with sampleBytes >= 3.
    const bytes = iconv.encode("中文字\r\n", "GBK");
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null, sampleBytes: 1 });
    const out: Buffer[] = [];
    for (const b of bytes) out.push(tr.push(Buffer.from([b])));
    out.push(tr.finish());
    expect(Buffer.concat(out).toString("utf8")).toBe("中文字\r\n");
  });

  it.fails("KNOWN BUG 5: without priorityEncoding/fallbackEncoding (the default on UTF-8 POSIX locales and chcp 65001) the transcoder sets classifier sourceEncoding=GB18030, which suppresses family detection, so Big5, Shift_JIS, EUC-KR and EUC-JP streams are all decoded as GB18030 mojibake", () => {
    // Counterexample: Big5 text, single chunk, default options; verdict cjk/GB18030 with crossFamilyAmbiguous=false.
    const text = "這是一個繁體中文的測試檔案，內容包含常見的字與標點符號。\r\n第二行：錯誤發生了，請檢查配置。\r\n";
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null });
    const out = Buffer.concat([tr.push(iconv.encode(text, "Big5")), tr.finish()]);
    expect(out.toString("utf8")).toBe(text);
  });

  it.fails("KNOWN BUG 6: with a non-candidate fallbackEncoding (\"UTF-8\" from a UTF-8 locale config, or \"windows-1252\" from chcp 1252) a sample window that no candidate round-trips yields config/<fallback>/undecidable instead of unknown, so the transcoder's boundary extension never runs and the whole stream is decoded with the fallback (UTF-8: U+FFFD garbage; windows-1252: mojibake)", () => {
    // Counterexample A: 91 KB EUC-KR stream in 4096-byte chunks, default sample size. classifyBuffer() alone
    // returns cjk/EUC-KR for a clean window, but the transcoder's 0x20 probe byte shifts the window parity after
    // the ASCII prefix, the window ends mid-character, and the verdict becomes config/UTF-8/undecidable.
    const sentence = "한국어 텍스트입니다. 오류가 발생했습니다. 설정을 확인하세요.";
    const text = sentence.repeat(Math.ceil((128 * 1024) / Buffer.byteLength(sentence, "utf8")));
    const bytes = iconv.encode(text, "EUC-KR");
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: "UTF-8" });
    const parts: Buffer[] = [];
    for (let p = 0; p < bytes.length; p += 4096) parts.push(tr.push(bytes.subarray(p, p + 4096)));
    parts.push(tr.finish());
    expect(Buffer.concat(parts).toString("utf8")).toBe(text);
    // Counterexample B: Western-Windows console fallback; every non-UTF-8 stream is decoded as windows-1252.
    const tr2 = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: "windows-1252" });
    expect(Buffer.concat([tr2.push(iconv.encode("电机位置环参数错误", "GBK")), tr2.finish()]).toString("utf8")).toBe("电机位置环参数错误");
  });

  it.fails("KNOWN BUG 7: a tiny sample window cut mid-character can round-trip byte-exactly as Shift_JIS (0xA1-0xDF are single-byte kana there), producing a cjk/Shift_JIS verdict that bypasses the boundary extension even when the caller declared priorityEncoding", () => {
    // Counterexample: Big5 "中文字測試" = a440 a446 a472 b4fa b855; the 3-byte window a4 40 a4 is "､@､" in Shift_JIS.
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null, priorityEncoding: "Big5", sampleBytes: 3 });
    const out = Buffer.concat([tr.push(iconv.encode("中文字測試", "Big5")), tr.finish()]);
    expect(out.toString("utf8")).toBe("中文字測試");
  });

  it.fails("KNOWN BUG 8: a UTF-16 surrogate pair split across decoder.write() calls is emitted as two U+FFFD (iconv-lite's StringDecoder returns the high and low surrogates separately and the transcoder UTF-8-encodes each result on its own) while stats.lossy stays false", () => {
    // Counterexample: UTF-16LE "a🛠b" = ff fe 6100 3dd8 e0de 6200. Node's StringDecoder holds back a complete
    // trailing high surrogate but not "high surrogate + one byte of the low surrogate" (an odd boundary).
    const tr = createOutputTranscoder({ candidates: [...AUTO_CJK_CANDIDATES], fallbackEncoding: null, sampleBytes: 4 });
    const out = Buffer.concat([
      tr.push(Buffer.from("fffe6100", "hex")),
      tr.push(Buffer.from("3dd8e0", "hex")),
      tr.push(Buffer.from("de6200", "hex")),
      tr.finish(),
    ]);
    expect(tr.stats().encoding).toBe("UTF-16LE");
    expect(out.toString("utf8")).toBe("a🛠b");
  });

  it.fails("KNOWN GAP 3: a UTF-8 BOM followed by NUL is reported as utf8-bom (quickKind checks BOMs before the NUL guard); the Rust core returns Unknown here and the NUL rule says BINARY", () => {
    expect(classifyBuffer(Buffer.from("efbbbf000041", "hex")).kind).toBe("binary");
  });

  it.fails("KNOWN ISSUE 4: decideFamily scores EUC-KR by hangulRatio alone while the GB reading of the same Hangul bytes (GB2312 Level-1 rows overlap the KS X 1001 Hangul rows) earns full common/top hanzi credit, so ordinary Korean sentences flip to ambiguous GB18030 mojibake, and Korean with roughly a third non-Hangul non-ASCII characters gets a confidently wrong Big5 verdict", () => {
    // Counterexample A (2 of 6 ordinary sentences in a probe): expected EUC-KR, verdict GB18030 with crossFamilyAmbiguous=true.
    const sentence = "이 파일을 읽어서 내용을 확인한 다음 수정해 주세요.";
    const a = classifyBuffer(Buffer.from(iconv.encode(sentence, "EUC-KR")));
    expect(a.encoding).toBe("EUC-KR");
    // Counterexample B: 33 common Hangul syllables followed by 20 box-drawing characters -> Big5, confident.
    const table = "한국어 테스트입니다 안녕하세요 오늘 날씨가 좋습니다 파일을 읽고 쓰는 중입니다" + "─│┌┐└┘├┤┬┴┼─│┌┐└┘├┤";
    const b = classifyBuffer(Buffer.from(iconv.encode(table, "EUC-KR")));
    expect(b.encoding).toBe("EUC-KR");
    expect(b.crossFamilyAmbiguous).toBe(false);
  });
});
