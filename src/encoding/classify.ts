// Deterministic byte-level encoding classifier:
// Order: empty -> BOM (utf8 / utf32->binary / utf16le / utf16be) -> NUL=binary -> force
//        -> pure ASCII (SIMD) -> strict full-buffer UTF-8 (SIMD) -> CJK round-trip candidates -> config fallback -> unknown
import { isAscii, isUtf8 } from "node:buffer";
import { readFileSync, statSync } from "node:fs";
import iconv from "iconv-lite";
import { normalizePathKey } from "../path-key";
import {
  AUTO_CJK_CANDIDATES,
  decodeToUtf8,
  isSingleByteEncoding,
  isStatefulEncoding,
  normalizeEncoding,
} from "./converter";
import { getCommonHan, COMMON_HANGUL, JP_KANJI, TOP_HAN } from "./common-scripts";
import { fastExactRoundTrip } from "./fast-codec";
import { sameFileStamp, stampFromStat, type FileStamp } from "./file-stamp";

export type Kind =
  | "utf8"
  | "utf8-bom"
  | "utf16le"
  | "utf16be"
  | "cjk"
  | "binary"
  | "ascii"
  | "unknown"
  | "config";

export interface Verdict {
  kind: Kind;
  encoding: string;
  ambiguous: boolean;
  hasFffd: boolean;
  candidates: string[];
  exhaustive: boolean;
  bom: boolean;
  configReason?: "force" | "undecidable";
  /** Encoding family chosen by the plausibility of the decoded sample when several families round-trip. */
  family?: string | null;
  /** True when the families could not be told apart; non-ASCII writes then need a declared encoding. */
  crossFamilyAmbiguous?: boolean;
}

// Byte-exact round-trips do not separate CJK families: most Big5, Shift_JIS and EUC-KR text also decodes
// and re-encodes losslessly as GBK, as different characters. The decoded sample decides which family is
// real: genuine text is full of common characters, mojibake is not. Kana and Hangul settle Japanese and
// Korean. A thin margin marks the bytes ambiguous instead of guessing.
const FAMILY_REPRESENTATIVES: ReadonlyArray<readonly [string, string]> = [
  ["GB", "GB18030"], ["Big5", "Big5"], ["Shift_JIS", "Shift_JIS"], ["EUC-KR", "EUC-KR"], ["EUC-JP", "EUC-JP"],
];
const FAMILY_OF: Readonly<Record<string, string>> = {
  GB18030: "GB", GBK: "GB", GB2312: "GB", CP936: "GB", "WINDOWS-936": "GB", CSGBK: "GB",
  BIG5: "Big5", "BIG5-HKSCS": "Big5", "SHIFT_JIS": "Shift_JIS", "SJIS": "Shift_JIS", "MS932": "Shift_JIS", "CP932": "Shift_JIS", WINDOWS_31J: "Shift_JIS",
  "EUC-KR": "EUC-KR", "EUC-JP": "EUC-JP",
};
const SCRIPT_SAMPLE_BYTES = 8192;
const CONFIDENT_SCORE = 0.25;
const CONFIDENT_MARGIN = 0.15;
// Share of non-ASCII characters that must be kana before a Japanese decode counts as kana-dominant.
const KANA_DOMINANCE = 0.8;
// Full-width kana exist only in Japanese codecs, so a kana-dominant decode outweighs any coincidental hanzi score
// (Big5 reads the JIS kana rows as its most common hanzi rows, up to 3.0).
const FULL_KANA_DOMINANCE_BONUS = 3.0;
// Half-width katakana also appear when GBK/Big5 hanzi bytes (rows 0xA1-0xDF) are read as Shift_JIS, so they only
// tip the balance against top-free "common hanzi" readings (1.0) while staying below one top-frequency hanzi (1.5).
const HALF_KANA_DOMINANCE_BONUS = 0.75;
const HALF_KANA_MIN_EVIDENCE = 6;

export const familyOf = (encoding: string): string => FAMILY_OF[encoding.toUpperCase()] ?? encoding;

function codePointSet(chars: ReadonlySet<string>): Set<number> {
  const out = new Set<number>();
  for (const ch of chars) out.add(ch.codePointAt(0)!);
  return out;
}

interface ScriptCodePoints {
  common: Set<number>;
  top: Set<number>;
  jp: Set<number>;
  hangul: Set<number>;
}

// Code-point forms of the script tables (built once): numeric Set lookups avoid hashing a fresh
// single-character string per code point, and index-based scanning allocates nothing.
let scriptCodePoints: ScriptCodePoints | null = null;

function getScriptCodePoints(): ScriptCodePoints {
  return (scriptCodePoints ??= {
    common: codePointSet(getCommonHan()),
    top: codePointSet(TOP_HAN),
    jp: codePointSet(JP_KANJI),
    hangul: codePointSet(COMMON_HANGUL),
  });
}

function scriptProfile(text: string) {
  const { common: commonHan, top: topHan, jp: jpKanji, hangul: commonHangul } = getScriptCodePoints();
  let han = 0, common = 0, top = 0, jpK = 0, kana = 0, halfKana = 0, hangul = 0, commonHangulCount = 0, fffd = 0, other = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    let c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c >= 0xd800 && c <= 0xdfff) {
      // A valid surrogate pair is one astral code point; a lone surrogate counts as "other", exactly like
      // the code-point iteration this replaces.
      const lo = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (c <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      } else {
        other++;
        continue;
      }
    }
    if (c >= 0x3040 && c <= 0x30ff) kana++;
    // Exclude U+FF61..U+FF65 halfwidth CJK punctuation so Big5 0xA1xx bytes read as Shift_JIS `｡` do not count as kana.
    else if (c >= 0xff66 && c <= 0xff9f) halfKana++;
    else if (c >= 0xac00 && c <= 0xd7a3) {
      hangul++;
      if (commonHangul.has(c)) commonHangulCount++;
    } else if ((c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x20000 && c <= 0x3134f)) {
      han++;
      if (commonHan.has(c)) common++;
      if (topHan.has(c)) top++;
      if (jpKanji.has(c)) jpK++;
    } else if (c === 0xfffd) fffd++;
    else other++;
  }
  return { han, common, top, jpKanji: jpK, kana, halfKana, hangul, commonHangul: commonHangulCount, fffd, other };
}

function firstNonAsciiSlice(sample: Buffer, maxBytes = SCRIPT_SAMPLE_BYTES): Buffer {
  const len = sample.length;
  // Long ASCII prefixes (license headers, embedded data) are skipped with the native SIMD `isAscii` probe
  // per chunk; only the chunk holding the first non-ASCII byte is scanned byte by byte.
  const CHUNK = 32 * 1024;
  let start = 0;
  while (start < len && isAscii(sample.subarray(start, Math.min(len, start + CHUNK)))) start += CHUNK;
  while (start < len && sample[start] < 0x80) start++;
  return sample.subarray(start, Math.min(len, start + maxBytes));
}

/** Score every candidate family by decoding each buffer's first non-ASCII slice without cross-buffer byte splicing. */
export function decideFamilyFromBuffers(
  samples: readonly Buffer[],
  families: ReadonlySet<string>,
  perBufferLimit = SCRIPT_SAMPLE_BYTES,
): { family: string | null; confident: boolean } {
  const slices = samples.map((b) => firstNonAsciiSlice(b, perBufferLimit)).filter((s) => s.length > 0);
  if (slices.length === 0) return { family: null, confident: false };
  const scores: [string, number, boolean][] = [];
  for (const [family, enc] of FAMILY_REPRESENTATIVES) {
    if (!families.has(family)) continue;
    let han = 0, common = 0, top = 0, jpKanji = 0, kana = 0, halfKana = 0, hangul = 0, commonHangul = 0, fffd = 0, other = 0;
    let ok = false;
    for (const slice of slices) {
      let text: string;
      try { text = decodeToUtf8(slice, enc); } catch { continue; }
      ok = true;
      const p = scriptProfile(text);
      han += p.han; common += p.common; top += p.top; jpKanji += p.jpKanji;
      kana += p.kana; halfKana += p.halfKana; hangul += p.hangul; commonHangul += p.commonHangul;
      fffd += p.fffd; other += p.other;
    }
    if (!ok) continue;
    const kanaTotal = kana + halfKana;
    const nonAscii = han + kanaTotal + hangul + fffd + other;
    if (!nonAscii) { scores.push([family, 0, false]); continue; }
    const kanaRatio = kanaTotal / nonAscii, hangulRatio = hangul / nonAscii;
    // Common hanzi are strong evidence, but GBK hanzi rows overlap the Hangul rows of EUC-KR, so script
    // bonuses only count when the decoded script itself looks real: kana capped below a strong hanzi score,
    // Hangul gated by its own frequency skew.
    // Frequency carries twice the weight of commonness: GBK text read as Big5 still looks "common".
    // When Hangul is present, scale the Hanzi term by (1 - hangulRatio) so EUC-KR mojibake (mostly garbage
    // Hangul plus 2-3 stray Hanja) cannot double-count 100% Hanzi + Hangul bonus above 100% total weight.
    const hanWeight = hangul > 0 ? 1 - hangulRatio : 1;
    let score = hanWeight * (common / Math.max(1, han) + (2 * top) / Math.max(1, han)) - (2 * fffd) / nonAscii;
    let hasScriptEvidence = false;
    const japanese = family === "Shift_JIS" || family === "EUC-JP";
    // Script bonuses need enough evidence: a handful of noise syllables can hit the common set by chance.
    if (japanese && kanaTotal >= 4) {
      // Kana rows are shared with GB2312, so the kanji decide: real Japanese kanji are common words.
      score += Math.min(kanaRatio, 0.5) + jpKanji / Math.max(1, han);
      hasScriptEvidence = true;
    }
    // Kana-dominant decodes are unambiguous Japanese: Chinese and Korean text never reads as kana under its
    // own codec, and a clean sample cannot be a misread (those always contain U+FFFD).
    if (japanese && fffd === 0 && kanaRatio >= KANA_DOMINANCE) {
      if (kana >= 2) {
        score += (FULL_KANA_DOMINANCE_BONUS * kana) / nonAscii;
        hasScriptEvidence = true;
      }
      if (halfKana >= HALF_KANA_MIN_EVIDENCE) {
        score += (HALF_KANA_DOMINANCE_BONUS * halfKana) / nonAscii;
        hasScriptEvidence = true;
      }
    }
    if (family === "EUC-KR" && hangul >= 3) {
      const pure = commonHangul / hangul;
      score += hangulRatio * ((hangul >= 8 && pure >= 0.35) || pure >= 0.5 ? 1.5 : 0.2);
      hasScriptEvidence = true;
    }
    // Han-only disambiguation (e.g. GBK vs Big5) needs at least 3 Han characters unless the score
    // itself is overwhelming (e.g. two top-frequency Hanzi whose other-family decode is pure mojibake).
    const enoughEvidence = hasScriptEvidence || han >= 3;
    scores.push([family, score, enoughEvidence]);
  }
  scores.sort((a, b) => b[1] - a[1]);
  const [best, bestScore, bestEnough] = scores[0] ?? [null, 0, false];
  const second = scores[1]?.[1] ?? 0;
  const overwhelmingShort = bestScore >= 2.5 && bestScore - second >= 1.5;
  return {
    family: best,
    confident:
      scores.length > 1 &&
      (bestEnough || overwhelmingShort) &&
      bestScore >= CONFIDENT_SCORE &&
      bestScore - second >= CONFIDENT_MARGIN,
  };
}

/** Score every candidate family by decoding a sample of the first non-ASCII bytes under each. */
export function decideFamily(sample: Buffer, families: ReadonlySet<string>): { family: string | null; confident: boolean } {
  return decideFamilyFromBuffers([sample], families, SCRIPT_SAMPLE_BYTES);
}

/** Reorder candidates so the chosen family comes first; stable, so narrowest-first order holds inside it. */
export function preferFamily<T extends string>(order: readonly T[], family: string | null): T[] {
  if (!family) return [...order];
  return order.map((c, i) => ({ c, i, rank: familyOf(c) === family ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.c);
}

export interface ClassifyConfig {
  sourceEncoding?: string | null;
  autoCandidates?: string[];
  force?: boolean;
  /** Prefer configured non-UTF-8 CJK sourceEncoding over BOM-less UTF-8 when bytes satisfy both (guards short GBK headers). */
  preferSourceOverUtf8?: boolean;
}

export interface ClassifyOptions {
  /** Stop after the first candidate that round-trips. `read`, `write` and `edit` keep the exhaustive
   * candidate list for `/enpin-init`; read-only consumers such as `grep` only need the verdict. */
  exhaustive?: boolean | "all"; // "all" also scans large buffers for directory reports.
  /** Try these candidates first, in the given order, before the remaining automatic ones. */
  candidateOrder?: readonly string[];
}

export const DEFAULT_AUTO_CANDIDATES: string[] = [...AUTO_CJK_CANDIDATES];
/** Buffers larger than 512KB short-circuit after the first matching candidate. */
export const FULL_SCAN_LIMIT = 512 * 1024;
export const NUL_PROBE_LIMIT = 8192;

const startsWith = (b: Buffer, sig: number[]): boolean => {
  for (let i = 0; i < sig.length; i++) if (b[i] !== sig[i]) return false;
  return true;
};

/** Check for NUL (0x00) bytes within the first `limit` bytes using native Buffer.includes. */
export function containsNul(b: Buffer, limit = NUL_PROBE_LIMIT): boolean {
  const n = Math.min(b.length, limit);
  return b.subarray(0, n).includes(0);
}

/** Check whether all bytes are ASCII (<= 0x7F) using Node's native C++ SIMD implementation. */
export function isAllAscii(b: Buffer): boolean {
  return isAscii(b);
}

/** Validate the entire buffer as strict UTF-8 using Node's native C++ SIMD implementation without heap string allocation. */
export function isValidUtf8Strict(b: Buffer): boolean {
  return isUtf8(b);
}

/** Check whether decoding and re-encoding under enc reproduces the exact input bytes without U+FFFD. */
export function exactRoundTrip(b: Buffer, enc: string): boolean {
  const fast = fastExactRoundTrip(b, enc);
  if (fast !== null) return fast;
  try {
    const text = iconv.decode(b, enc);
    if (text.includes("\ufffd")) return false;
    return Buffer.compare(iconv.encode(text, enc), b) === 0;
  } catch {
    return false;
  }
}

function decodeHasFffd(b: Buffer, enc: string): boolean {
  try {
    return iconv.decode(b, enc).includes("\ufffd");
  } catch {
    return true;
  }
}

function normalizeCandidates(list: string[] | undefined): string[] {
  const src = list && list.length ? list : DEFAULT_AUTO_CANDIDATES;
  const out: string[] = [];
  for (const e of src) {
    let n: string;
    try {
      n = normalizeEncoding(e);
    } catch {
      continue;
    }
    if (isSingleByteEncoding(n) || isStatefulEncoding(n)) continue;
    if (!AUTO_CJK_CANDIDATES.includes(n as (typeof AUTO_CJK_CANDIDATES)[number])) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out.length ? out : [...DEFAULT_AUTO_CANDIDATES];
}

/** Check that a UTF-16 byte body is well-formed: even length and no unpaired surrogate code units. */
export function isValidUtf16Body(body: Buffer, littleEndian: boolean): boolean {
  if (body.length % 2 !== 0) return false;
  if (body.length === 0) return true;
  // The native UTF-16 decode plus the native well-formedness scan replace a per-code-unit JS loop (about
  // 4x faster on large bodies). The big-endian copy keeps the caller's bytes untouched.
  const text = littleEndian ? body.toString("utf16le") : Buffer.from(body).swap16().toString("utf16le");
  return (text as unknown as { isWellFormed: () => boolean }).isWellFormed();
}

function makeVerdict(kind: Kind, encoding: string, extra: Partial<Verdict> = {}): Verdict {
  return { kind, encoding, ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false, ...extra };
}

function configVerdict(b: Buffer, enc: string, reason: "force" | "undecidable"): Verdict {
  return makeVerdict("config", enc, { hasFffd: decodeHasFffd(b, enc), candidates: [enc], configReason: reason });
}

// Deciding one buffer twice inside one operation (rule inference, then the read plan) is common; the
// verdict is a pure function of the bytes and the options, so identical buffers share it. Weak keys let
// the entries die with their buffers.
const verdictMemo = new WeakMap<Buffer, Map<string, Verdict>>();

export function classifyBuffer(B: Buffer, cfg: ClassifyConfig | null = null, opts: ClassifyOptions = {}): Verdict {
  const memoKey = `${cfgKeyPart(cfg)}\u0000${opts.exhaustive ?? true}\u0000${opts.candidateOrder?.join(",") ?? ""}`;
  let perBuffer = verdictMemo.get(B);
  const hit = perBuffer?.get(memoKey);
  if (hit) return hit;
  const verdict = classifyUncached(B, cfg, opts);
  (perBuffer ??= new Map()).set(memoKey, verdict);
  verdictMemo.set(B, perBuffer);
  return verdict;
}

/** The BOM, NUL, ASCII and strict UTF-8 checks that precede any candidate round-trip, as a verdict.
 * null means the bytes need candidate testing. Mirrors the start of the original classification order. */
export function quickKind(B: Buffer): Verdict | null {
  if (B.length === 0) return makeVerdict("utf8", "UTF-8");
  if (startsWith(B, [0xef, 0xbb, 0xbf])) {
    return isValidUtf8Strict(B.subarray(3))
      ? makeVerdict("utf8-bom", "UTF-8", { bom: true })
      : makeVerdict("unknown", "UNKNOWN", { hasFffd: true, bom: true });
  }
  if (startsWith(B, [0xff, 0xfe, 0x00, 0x00]) || startsWith(B, [0x00, 0x00, 0xfe, 0xff])) return makeVerdict("binary", "BINARY");
  if (startsWith(B, [0xff, 0xfe])) {
    return isValidUtf16Body(B.subarray(2), true)
      ? makeVerdict("utf16le", "UTF-16LE", { bom: true })
      : makeVerdict("unknown", "UNKNOWN", { hasFffd: true, bom: true });
  }
  if (startsWith(B, [0xfe, 0xff])) {
    return isValidUtf16Body(B.subarray(2), false)
      ? makeVerdict("utf16be", "UTF-16BE", { bom: true })
      : makeVerdict("unknown", "UNKNOWN", { hasFffd: true, bom: true });
  }
  if (containsNul(B)) return makeVerdict("binary", "BINARY");
  if (isAllAscii(B)) return makeVerdict("ascii", "UTF-8");
  if (isValidUtf8Strict(B)) return makeVerdict("utf8", "UTF-8");
  return null;
}

function classifyUncached(B: Buffer, cfg: ClassifyConfig | null, opts: ClassifyOptions): Verdict {
  const exhaustiveWanted = opts.exhaustive !== false;
  const quick = quickKind(B);
  if (quick) {
    // Order preserved from the original classifier: empty, BOM and NUL verdicts stand; force then wins
    // over plain ASCII and UTF-8 text.
    if (B.length > 0 && !quick.bom && quick.kind !== "binary" && cfg?.force && cfg.sourceEncoding) {
      let pref: string | null = null;
      try { pref = normalizeEncoding(cfg.sourceEncoding); } catch { pref = null; }
      if (pref) return configVerdict(B, pref, "force");
    }
    // Optional legacy-first tie-breaker: on BOM-less files whose bytes satisfy both UTF-8 and the declared
    // multi-byte CJK sourceEncoding (e.g. tiny GBK headers whose 6-byte sequences form valid UTF-8), prefer
    // sourceEncoding instead of letting protectUtf8 lock the file as UTF-8. Real non-GBK UTF-8 stays UTF-8.
    if (quick.kind === "utf8" && !quick.bom && cfg?.preferSourceOverUtf8 && cfg.sourceEncoding) {
      let pref: string | null = null;
      try { pref = normalizeEncoding(cfg.sourceEncoding); } catch { pref = null; }
      if (pref && pref !== "UTF-8" && !isSingleByteEncoding(pref) && !isStatefulEncoding(pref) && exactRoundTrip(B, pref)) {
        return makeVerdict("cjk", pref, { candidates: [pref], exhaustive: false });
      }
    }
    return quick;
  }
  let pref: string | null = null;
  if (cfg?.sourceEncoding) {
    try {
      pref = normalizeEncoding(cfg.sourceEncoding);
    } catch {
      pref = null;
    }
  }

  if (cfg?.force && pref) return configVerdict(B, pref, "force");

  const cands = normalizeCandidates(cfg?.autoCandidates);
  if (pref && !cands.includes(pref)) {
    if (isSingleByteEncoding(pref) || isStatefulEncoding(pref)) return configVerdict(B, pref, "undecidable");
  }
  const preferred = opts.candidateOrder?.filter((c) => cands.includes(c)) ?? [];
  let order: string[] = pref && cands.includes(pref)
    ? [pref, ...cands.filter((c) => c !== pref)]
    : preferred.length ? [...preferred, ...cands.filter((c) => !preferred.includes(c))] : cands;
  // Without a declared preference, let the decoded sample choose the family before the round-trip loop.
  let family: string | null = null;
  let crossFamilyAmbiguous = false;
  if (!(pref && cands.includes(pref)) && new Set(cands.map(familyOf)).size > 1) {
    const decision = decideFamily(B, new Set(cands.map(familyOf)));
    family = decision.family;
    if (decision.confident) order = preferFamily(order, family);
    else crossFamilyAmbiguous = true;
  }
  const pass: string[] = [];
  let exhaustive = true;
  for (let i = 0; i < order.length; i++) {
    const e = order[i];
    if (!exactRoundTrip(B, e)) continue;
    pass.push(e);
    if (pref && e === pref) {
      exhaustive = false;
      break;
    }
    // Large files and read-only callers stop at the first lossless candidate.
    if ((B.length > FULL_SCAN_LIMIT && opts.exhaustive !== "all") || !exhaustiveWanted) {
      exhaustive = false;
      break;
    }
  }
  if (pass.length === 0) {
    if (pref && !cands.includes(pref))
      return { ...configVerdict(B, pref, "undecidable"), kind: "config" };
    return { kind: "unknown", encoding: "UNKNOWN", ambiguous: false, hasFffd: true, candidates: [], exhaustive: true, bom: false };
  }
  let finalPass = pass;
  if (family && !pass.some(enc => familyOf(enc) === family)) {
    // A plausible sample cannot identify a family that fails the full-buffer round trip.
    family = null;
    crossFamilyAmbiguous = true;
  }
  if (exhaustive && crossFamilyAmbiguous) {
    const passFamilies = new Set(pass.map(familyOf));
    if (passFamilies.size <= 1) {
      // Only a single encoding family round-tripped losslessly; impossible families cannot create cross-family ambiguity.
      crossFamilyAmbiguous = false;
      family = [...passFamilies][0] ?? family;
    } else {
      // Re-score strictly among families that actually passed lossless round-trip so failing families cannot spoil the margin.
      const narrowed = decideFamily(B, passFamilies);
      if (narrowed.confident && narrowed.family) {
        crossFamilyAmbiguous = false;
        family = narrowed.family;
        finalPass = preferFamily(pass, narrowed.family);
      }
    }
  }
  const chosen = pref && finalPass.includes(pref) ? pref : finalPass[0];
  return {
    kind: "cjk",
    encoding: chosen,
    ambiguous: exhaustive ? finalPass.length > 1 : finalPass.length > 1 || order.length > finalPass.length,
    hasFffd: false,
    candidates: finalPass,
    exhaustive,
    bom: false,
    family,
    crossFamilyAmbiguous,
  };
}

interface CacheEntry {
  stamp: FileStamp;
  verdict: Verdict;
  /** True when the caller asked for a non-exhaustive scan; an exhaustive request must recompute. */
  limited: boolean;
}
const fileCache = new Map<string, CacheEntry>();
const CFG_SEP = "\u0000";

function cfgKeyPart(cfg: ClassifyConfig | null): string {
  if (!cfg) return "-";
  return `${cfg.sourceEncoding ?? "-"}|${(cfg.autoCandidates ?? []).join(",")}|${cfg.force ? 1 : 0}|${cfg.preferSourceOverUtf8 ? 1 : 0}`;
}

export interface ClassifiedFile {
  readonly verdict: Verdict;
  /** Non-null when classification missed the cache and read the file; callers like grep can reuse these bytes directly. */
  readonly raw: Buffer | null;
  readonly stamp: FileStamp | null;
}

export function classifyFileWithRaw(absPath: string, cfg: ClassifyConfig | null, opts: ClassifyOptions = {}): ClassifiedFile {
  const key = cacheKey(absPath, cfg) + CFG_SEP + (opts.candidateOrder ?? []).join(",") + CFG_SEP + (opts.exhaustive === "all");
  const exhaustiveWanted = opts.exhaustive !== false;
  let stamp: FileStamp;
  try {
    stamp = stampFromStat(statSync(absPath, { bigint: true }));
  } catch {
    return { verdict: classifyBuffer(Buffer.alloc(0), cfg, opts), raw: null, stamp: null };
  }
  const hit = fileCache.get(key);
  // A verdict produced for a non-exhaustive request cannot answer an exhaustive one. Early exits
  // chosen by the classifier itself (configured preference, files over the full-scan limit) are final.
  if (hit && sameFileStamp(hit.stamp, stamp) && (!hit.limited || !exhaustiveWanted)) {
    return { verdict: hit.verdict, raw: null, stamp };
  }
  const raw = readFileSync(absPath);
  const verdict = classifyBuffer(raw, cfg, opts);
  store(key, stamp, verdict, !exhaustiveWanted);
  return { verdict, raw, stamp };
}

export function classifyFileCached(absPath: string, cfg: ClassifyConfig | null, opts: ClassifyOptions = {}): Verdict {
  return classifyFileWithRaw(absPath, cfg, opts).verdict;
}

function cacheKey(absPath: string, cfg: ClassifyConfig | null): string {
  return normalizePathKey(absPath) + CFG_SEP + cfgKeyPart(cfg);
}

function store(key: string, stamp: FileStamp, verdict: Verdict, limited = false): void {
  fileCache.set(key, { stamp, verdict, limited });
  if (fileCache.size > 20000) {
    for (const k of [...fileCache.keys()].slice(0, 10000)) fileCache.delete(k);
  }
}

export function clearClassifyCache(): void {
  fileCache.clear();
}

export function invalidateClassifyCache(absPath: string): void {
  const target = normalizePathKey(absPath);
  for (const k of [...fileCache.keys()]) if (k.split(CFG_SEP)[0] === target) fileCache.delete(k);
}

export function describeVerdict(v: Verdict): string {
  const bits = [`${v.kind}:${v.encoding}`];
  if (v.ambiguous) bits.push(`候选=${v.candidates.join(">") || "多"}`);
  if (v.hasFffd) bits.push("含U+FFFD");
  return bits.join(" ");
}
