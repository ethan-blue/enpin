import iconv from "iconv-lite";
import { fastCanEncodeAll, fastDecodeDbcs, fastEncodeDbcs } from "./fast-codec";

export class UnsupportedEncodingError extends Error {
  public readonly label: string;
  constructor(label: string) {
    super(
      `不支持的编码 "${label}"：iconv-lite 未收录该编码。` +
        `可用编码示例：UTF-8 / GB18030 / GBK / GB2312 / Big5 / Shift_JIS / EUC-KR / EUC-JP / ` +
        `ISO-8859-1 / windows-1252 / UTF-16LE / UTF-16BE / UTF-32LE。`,
    );
    this.label = label;
    this.name = "UnsupportedEncodingError";
  }
}

/** Multi-byte CJK encodings eligible for lossless byte round-trip classification (single-byte encodings excluded). */
export const AUTO_CJK_CANDIDATES = [
  "GB18030",
  "GBK",
  "GB2312",
  "Big5",
  "Shift_JIS",
  "EUC-KR",
  "EUC-JP",
] as const;

const ALIASES: Record<string, string> = {
  UTF8: "UTF-8",
  "UTF-8": "UTF-8",
  "UNICODE-1-1-UTF-8": "UTF-8",
  "UTF-16": "UTF-16LE",
  UTF16: "UTF-16LE",
  "UTF-16LE": "UTF-16LE",
  UCS2LE: "UTF-16LE",
  "UTF-16BE": "UTF-16BE",
  UCS2BE: "UTF-16BE",
  "UTF-32LE": "UTF-32LE",
  "UTF-32BE": "UTF-32BE",
  GB18030: "GB18030",
  GBK: "GBK",
  CP936: "GBK",
  MS936: "GBK",
  "X-CP936": "GBK",
  GB2312: "GB2312",
  "EUC-CN": "GB2312",
  CP937: "GB2312",
  BIG5: "Big5",
  "BIG-5": "Big5",
  CP950: "Big5",
  "MS-950": "Big5",
  "SHIFT-JIS": "Shift_JIS",
  SJIS: "Shift_JIS",
  CP932: "Shift_JIS",
  "X-SJIS": "Shift_JIS",
  "EUC-KR": "EUC-KR",
  CP949: "EUC-KR",
  UHC: "EUC-KR",
  "EUC-JP": "EUC-JP",
  "EUCJP-MS": "EUC-JP",
  "ISO-8859-1": "ISO-8859-1",
  LATIN1: "ISO-8859-1",
  "ISO8859-1": "ISO-8859-1",
  CP819: "ISO-8859-1",
  "ISO-8859-2": "ISO-8859-2",
  "ISO-8859-5": "ISO-8859-5",
  "ISO-8859-7": "ISO-8859-7",
  "ISO-8859-9": "ISO-8859-9",
  "ISO-8859-15": "ISO-8859-15",
  "WINDOWS-1250": "windows-1250",
  "WINDOWS-1251": "windows-1251",
  "WINDOWS-1252": "windows-1252",
  CP1252: "windows-1252",
  CP1251: "windows-1251",
  CP1250: "windows-1250",
  KOI8R: "KOI8-R",
  KOI8U: "KOI8-U",
  CP437: "CP437",
  CP850: "CP850",
  CP852: "CP852",
  MACINTOSH: "MACINTOSH",
  IBM866: "CP866",
  ASCII: "US-ASCII",
  "US-ASCII": "US-ASCII",
};

export function normalizeEncoding(label: string | undefined | null): string {
  const raw = String(label ?? "").trim();
  if (!raw) return "UTF-8";
  const key = raw.toUpperCase().replace(/_/g, "-").replace(/\s+/g, "");
  const alias = ALIASES[key] ?? ALIASES[key.replace(/-/g, "")];
  const candidate = alias ?? raw;
  if (!iconv.encodingExists(candidate)) {
    const loose = candidate.replace(/-/g, "");
    if (iconv.encodingExists(loose)) return loose;
    throw new UnsupportedEncodingError(raw);
  }
  return candidate;
}

export function isSupportedEncoding(label: string): boolean {
  try {
    normalizeEncoding(label);
    return true;
  } catch {
    return false;
  }
}

const GB_RE = /^(GB18030|GBK|GB2312|EUC-?CN|CP936|CP937|GBK-?EUIPO)$/i;

export function isGBEncoding(encoding: string): boolean {
  const n = safeNormalize(encoding);
  return GB_RE.test(n) || n.toUpperCase().includes("GB");
}

function safeNormalize(label: string): string {
  try {
    return normalizeEncoding(label);
  } catch {
    return label;
  }
}

/** Single-byte encodings round-trip arbitrary byte sequences and require explicit force: true in configuration. */
const SINGLE_BYTE_RE =
  /^(ISO-8859-\d+|ISO-8859-1[0-6]|windows-125\d|windows-1250|CP125\d|CP437|CP850|CP852|CP855|CP866|CP874|KOI8-[RU]|MACINTOSH|IBM\d{3,4}|US-ASCII|LATIN\d)$/i;
export function isSingleByteEncoding(encoding: string): boolean {
  const n = safeNormalize(encoding);
  return SINGLE_BYTE_RE.test(n) || SINGLE_BYTE_RE.test(n.replace(/-/g, ""));
}

/** Stateful escape-sequence encodings cannot be verified via byte-exact round-trip. */
const STATEFUL_RE = /^(ISO-2022-|EBCDIC|CS|\d{4}$)/i;
export function isStatefulEncoding(encoding: string): boolean {
  return STATEFUL_RE.test(safeNormalize(encoding).toUpperCase());
}

export function decodeToUtf8(buffer: Buffer, encoding: string): string {
  if (encoding === "UTF-8") {
    // Match iconv-lite's default stripBOM: true for UTF-8 without going through JS decoder overhead.
    const start = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
    return buffer.toString("utf8", start);
  }
  const fast = fastDecodeDbcs(buffer, encoding);
  if (fast !== null) return fast;
  return iconv.decode(buffer, encoding);
}

/** Decode a text body whose outer BOM (if any) has already been separated. */
export function decodeTextBody(buffer: Buffer, encoding: string): string {
  if (encoding === "UTF-8") return buffer.toString("utf8");
  return fastDecodeDbcs(buffer, encoding) ?? iconv.decode(buffer, encoding, { stripBOM: false });
}

export function encodeFromUtf8(text: string, encoding: string): Buffer {
  if (encoding === "UTF-8") return Buffer.from(text, "utf8");
  const fast = fastEncodeDbcs(text, encoding);
  if (fast !== null) return fast;
  return iconv.encode(text, encoding);
}

/** Check whether a string contains only well-formed Unicode (rejecting lone UTF-16 surrogates). */
export function isWellFormed(s: string): boolean {
  return (s as unknown as { isWellFormed: () => boolean }).isWellFormed();
}

/** Fast check for whether a single character (or surrogate pair) can be losslessly represented in target encoding. */
export function canEncodeChar(ch: string, encoding: string): boolean {
  if (!isWellFormed(ch)) return false;
  const fast = fastCanEncodeAll(ch, encoding);
  if (fast !== null) return fast;
  try {
    const b = iconv.encode(ch, encoding);
    return iconv.decode(b, encoding, { stripBOM: false }) === ch;
  } catch {
    return false;
  }
}

/** Check whether all code points in text can be losslessly represented in the target encoding via round-trip verification. */
export function canEncodeAll(text: string, encoding: string): boolean {
  if (!isWellFormed(text)) return false;
  const fast = fastCanEncodeAll(text, encoding);
  if (fast !== null) return fast;
  try {
    const buf = iconv.encode(text, encoding);
    return iconv.decode(buf, encoding, { stripBOM: false }) === text;
  } catch {
    return false;
  }
}

/** Collect code points in text that cannot be losslessly encoded in the target encoding. */
export function unmappableChars(text: string, encoding: string): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const ch of text) {
    if (seen.has(ch)) continue;
    seen.add(ch);
    if (!canEncodeChar(ch, encoding)) bad.push(ch);
  }
  return bad;
}

export function charListMessage(chars: string[]): string {
  return chars.map((c) => `${c} U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(", ");
}

// Common LLM typographic characters and status symbols that frequently fail Gate 1 in legacy CJK/single-byte files.
const TYPO_SUGGESTIONS: Readonly<Record<number, string>> = {
  0x00a0: " ",
  0x200b: "",
  0x00a9: "(C)",
  0x00ae: "(R)",
  0x00b0: "deg",
  0x00b1: "+/-",
  0x00ab: '"',
  0x00bb: '"',
  0x00d7: "x",
  0x00f7: "/",
  0x2013: "-",
  0x2014: "--",
  0x2018: "'",
  0x2019: "'",
  0x201c: '"',
  0x201d: '"',
  0x2022: "-",
  0x2026: "...",
  0x2039: "'",
  0x203a: "'",
  0x2122: "(TM)",
  0x2190: "<-",
  0x2192: "->",
  0x21d2: "=>",
  0x2139: "[INFO]",
  0x221e: "inf",
  0x2248: "~=",
  0x2260: "!=",
  0x2264: "<=",
  0x2265: ">=",
  0x25aa: "*",
  0x25b8: ">",
  0x25ba: ">",
  0x2605: "*",
  0x2606: "*",
  0x26a0: "[WARN]",
  0x2713: "[OK]",
  0x2714: "[OK]",
  0x2705: "[OK]",
  0x2717: "[FAIL]",
  0x2718: "[FAIL]",
  0x274c: "[FAIL]",
  0x1f4a1: "[TIP]",
  0x1f4e6: "[PKG]",
  0x1f50d: "[SEARCH]",
  0x1f527: "[FIX]",
  0x1f680: "[LAUNCH]",
};

export interface UnmappableDetail {
  readonly char: string;
  readonly codePoint: string;
  readonly line: number;
  readonly col: number;
  readonly suggestion?: string;
}

/** Collect unmappable code points with their first 1-based line:col offset and safe ASCII replacement hint (if known). */
export function unmappableDetails(text: string, encoding: string, max = 12): UnmappableDetail[] {
  const out: UnmappableDetail[] = [];
  const seen = new Set<string>();
  let line = 1;
  let col = 1;
  for (const ch of text) {
    if (ch === "\n") {
      line++;
      col = 1;
      continue;
    }
    if (!seen.has(ch)) {
      seen.add(ch);
      if (!canEncodeChar(ch, encoding)) {
        const cp = ch.codePointAt(0)!;
        const codePoint = `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
        const suggestion = TYPO_SUGGESTIONS[cp];
        out.push(suggestion !== undefined ? { char: ch, codePoint, line, col, suggestion } : { char: ch, codePoint, line, col });
        if (out.length >= max) break;
      }
    }
    col++;
  }
  return out;
}

export function formatUnmappableDetails(details: readonly UnmappableDetail[]): string {
  return details
    .map((d) => {
      const hint = d.suggestion !== undefined ? ` (try ${JSON.stringify(d.suggestion)})` : "";
      return `${d.char} ${d.codePoint} @L${d.line}:${d.col}${hint}`;
    })
    .join(", ");
}

/** Replace unmappable code points with \uXXXX escapes (surrogate pairs for astral code points). */
export function escapeUnmappable(text: string, encoding: string): string {
  if (canEncodeAll(text, encoding)) return text;
  let out = "";
  // Local to this conversion: repeated source characters need only one codec round trip.
  const encodable = new Map<string, boolean>();
  for (const ch of text) {
    let supported = encodable.get(ch);
    if (supported === undefined) {
      supported = canEncodeChar(ch, encoding);
      encodable.set(ch, supported);
    }
    if (supported) {
      out += ch;
      continue;
    }
    const cp = ch.codePointAt(0)!;
    if (cp > 0xffff) {
      const hi = 0xd800 + ((cp - 0x10000) >> 10);
      const lo = 0xdc00 + ((cp - 0x10000) & 0x3ff);
      out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
    } else {
      out += `\\u${cp.toString(16).padStart(4, "0")}`;
    }
  }
  return out;
}
