// Streaming shell output transcoder:
// 1. Buffer output up to sampleBytes (or stream end) and classify the sample via classifyBuffer.
// 2. Pass valid UTF-8, ASCII, BINARY, and unforced UNKNOWN through unchanged.
// 3. Decode non-UTF-8 text with an iconv stateful decoder to handle multi-byte sequences split across chunks.
import { isAscii, isUtf8 } from "node:buffer";
import iconv from "iconv-lite";
import { classifyBuffer, type Verdict } from "./classify";
import { isSingleByteEncoding, isStatefulEncoding, normalizeEncoding } from "./converter";

export type TranscodeModeName = "passthrough" | "transcoded" | "binary-passthrough" | "empty";

export interface OutputTranscoderOptions {
  candidates: string[];
  /** Fallback encoding when byte classification is inconclusive (e.g., OS console codepage). */
  fallbackEncoding: string | null;
  /** Preferred candidate when multiple CJK encodings round-trip (project sourceEncoding). */
  priorityEncoding?: string | null;
  /** Explicit encoding override (e.g., configured encoding name or single-file dump encoding), applied only when non-UTF-8. */
  preferredEncoding?: string | null;
  sampleBytes?: number;
}

export interface TranscodeStats {
  mode: TranscodeModeName;
  encoding: string | null;
  inBytes: number;
  outBytes: number;
  lossy: boolean;
  verdict: Verdict | null;
  basis: string | null;
}

const DEFAULT_SAMPLE = 64 * 1024;
const MIN_NON_EOF_SAMPLE = 3;
const AMBIGUOUS_WAIT_LIMIT = 24;
const SHORT_UTF8_TAIL_GUARD = 16;

function normalizeEncodingSafe(label: string | null | undefined): string | null {
  if (!label) return null;
  try {
    return normalizeEncoding(label);
  } catch {
    return null;
  }
}

/**
 * Return the longest byte prefix ending on a complete GB18030 sequence boundary (1, 2, or 4 bytes,
 * or 1 byte for an invalid lead so resynchronization matches iconv-lite's DBCSDecoder).
 * Keeping incomplete trailing bytes out of DBCSDecoder prevents iconv-lite's buf.length*2 output
 * buffer from truncating a 4-byte supplementary character completed by a short chunk.
 */
function gb18030CompletePrefixLen(buf: Buffer): number {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b0 = buf[i];
    if (b0 <= 0x80 || b0 === 0xff) {
      i += 1;
      continue;
    }
    if (i + 1 >= n) return i;
    const b1 = buf[i + 1];
    if ((b1 >= 0x40 && b1 <= 0x7e) || (b1 >= 0x80 && b1 <= 0xfe)) {
      i += 2;
      continue;
    }
    if (b1 >= 0x30 && b1 <= 0x39) {
      if (i + 2 >= n) return i;
      const b2 = buf[i + 2];
      if (b2 >= 0x81 && b2 <= 0xfe) {
        if (i + 3 >= n) return i;
        const b3 = buf[i + 3];
        if (b3 >= 0x30 && b3 <= 0x39) {
          i += 4;
          continue;
        }
      }
    }
    // Invalid sequence starting at b0: consume 1 byte and resync at b1.
    i += 1;
  }
  return n;
}

export interface OutputTranscoder {
  push(chunk: Buffer): Buffer;
  finish(): Buffer;
  stats(): TranscodeStats;
}

export function createOutputTranscoder(opts: OutputTranscoderOptions): OutputTranscoder {
  const sampleBytes = opts.sampleBytes ?? DEFAULT_SAMPLE;
  const minSampleBytes = Math.max(sampleBytes, MIN_NON_EOF_SAMPLE);
  const normCandidates = new Set(opts.candidates.map((c) => normalizeEncodingSafe(c) ?? c));
  const isCandidate = (normEnc: string | null): boolean =>
    normEnc !== null && (normCandidates.has(normEnc) || opts.candidates.includes(normEnc));
  const priorityNorm = normalizeEncodingSafe(opts.priorityEncoding);
  // Only pass a candidate encoding as classifier sourceEncoding; non-candidate values (UTF-8, windows-1252, cp437)
  // suppress CJK classification or turn mid-character cuts into config/undecidable before boundary extension runs.
  const candidatePriority = priorityNorm && isCandidate(priorityNorm) ? priorityNorm : null;
  const fallbackNorm = normalizeEncodingSafe(opts.fallbackEncoding);
  const nonCandidateFallback =
    opts.fallbackEncoding &&
    fallbackNorm &&
    !isCandidate(fallbackNorm) &&
    (isSingleByteEncoding(fallbackNorm) || isStatefulEncoding(fallbackNorm))
      ? opts.fallbackEncoding
      : null;

  let pending: Buffer[] = [];
  let pendingLen = 0;
  let decided = false;
  let preDecisionBytes = 0;
  let decoder: ReturnType<typeof iconv.getDecoder> | null = null;
  let utf16Mode: "le" | "be" | null = null;
  let utf16CarryByte = -1;
  let utf16HighSurrogate = -1;
  let gb18030Mode = false;
  let gb18030Carry: Buffer = Buffer.alloc(0);
  const stats: TranscodeStats = {
    mode: "passthrough",
    encoding: null,
    inBytes: 0,
    outBytes: 0,
    lossy: false,
    verdict: null,
    basis: null,
  };

  function decodeUtf16Chunk(chunk: Buffer, le: boolean, isEof: boolean): string {
    let i = 0;
    let out = "";
    const emitUnit = (u: number) => {
      if (utf16HighSurrogate !== -1) {
        if (u >= 0xdc00 && u <= 0xdfff) {
          const cp = 0x10000 + ((utf16HighSurrogate - 0xd800) << 10) + (u - 0xdc00);
          out += String.fromCodePoint(cp);
          utf16HighSurrogate = -1;
          return;
        }
        out += "\uFFFD";
        utf16HighSurrogate = -1;
      }
      if (u >= 0xd800 && u <= 0xdbff) {
        utf16HighSurrogate = u;
      } else if (u >= 0xdc00 && u <= 0xdfff) {
        out += "\uFFFD";
      } else {
        out += String.fromCharCode(u);
      }
    };

    if (chunk.length > 0 && utf16CarryByte !== -1) {
      const b0 = utf16CarryByte;
      const b1 = chunk[0];
      utf16CarryByte = -1;
      emitUnit(le ? b0 | (b1 << 8) : (b0 << 8) | b1);
      i = 1;
    }
    for (; i + 1 < chunk.length; i += 2) {
      const b0 = chunk[i];
      const b1 = chunk[i + 1];
      emitUnit(le ? b0 | (b1 << 8) : (b0 << 8) | b1);
    }
    if (i < chunk.length) {
      utf16CarryByte = chunk[i];
    }
    if (isEof) {
      if (utf16HighSurrogate !== -1) {
        out += "\uFFFD";
        utf16HighSurrogate = -1;
      }
      if (utf16CarryByte !== -1) {
        out += "\uFFFD";
        utf16CarryByte = -1;
      }
    }
    return out;
  }

  function decodeGb18030Chunk(chunk: Buffer, isEof: boolean): string {
    const data = gb18030Carry.length > 0 ? Buffer.concat([gb18030Carry, chunk]) : chunk;
    if (isEof) {
      gb18030Carry = Buffer.alloc(0);
      if (data.length === 0) return "";
      const text = decoder ? decoder.write(data) + (decoder.end() ?? "") : "";
      return text;
    }
    const cut = gb18030CompletePrefixLen(data);
    gb18030Carry = cut < data.length ? Buffer.from(data.subarray(cut)) : Buffer.alloc(0);
    if (cut === 0) return "";
    return decoder ? decoder.write(data.subarray(0, cut)) : "";
  }

  function decodeChunk(chunk: Buffer, isEof: boolean): string {
    if (utf16Mode !== null) return decodeUtf16Chunk(chunk, utf16Mode === "le", isEof);
    if (gb18030Mode) return decodeGb18030Chunk(chunk, isEof);
    if (!decoder) return "";
    if (!isEof) return decoder.write(chunk);
    return (chunk.length > 0 ? decoder.write(chunk) : "") + (decoder.end() ?? "");
  }

  function firstNonAsciiIndex(buf: Buffer): number {
    for (let i = 0; i < buf.length; i++) if (buf[i] > 0x7f) return i;
    return -1;
  }

  function hasBinaryNulPrefix(buf: Buffer): boolean {
    const remaining = 8192 - preDecisionBytes;
    if (remaining <= 0) return false;
    return buf.subarray(0, Math.min(buf.length, remaining)).includes(0);
  }

  function decide(all: Buffer, isEof: boolean): boolean {
    if (all.length === 0) {
      decided = true;
      stats.mode = "empty";
      return true;
    }
    if (!isEof && all.length < minSampleBytes) return false;
    const emitRaw = (mode: TranscodeModeName, basis: string) => {
      decided = true;
      stats.mode = mode;
      stats.basis = basis;
      stats.outBytes += all.length;
      outBufs.push(all);
    };
    const cfg = {
      sourceEncoding: candidatePriority,
      autoCandidates: opts.candidates,
      force: false,
    };
    const probeLen = Math.min(all.length, Math.max(sampleBytes, minSampleBytes));
    let sample = all.subarray(0, probeLen);
    // Treat buffers ending with an incomplete UTF-8 multi-byte prefix as valid UTF-8 if the preceding bytes are valid.
    // On tiny non-EOF windows, wait for up to 3 extra bytes so a CJK lead byte or 2-byte sequence cannot masquerade as UTF-8.
    const truncated = incompleteUtf8Tail(sample);
    if (truncated > 0 && isUtf8Valid(sample.subarray(0, sample.length - truncated))) {
      if (!isEof && sample.length < SHORT_UTF8_TAIL_GUARD && all.length < probeLen + 3) {
        return false;
      }
      if (!isEof && sample.length < SHORT_UTF8_TAIL_GUARD) {
        const wider = all.subarray(0, Math.min(all.length, probeLen + 3));
        const wTrunc = incompleteUtf8Tail(wider);
        if (isUtf8Valid(wider) || (wTrunc > 0 && isUtf8Valid(wider.subarray(0, wider.length - wTrunc)))) {
          emitRaw("passthrough", "输出为合法 UTF-8（尾部含截断多字节前缀）");
          return true;
        }
        sample = wider;
      } else {
        emitRaw("passthrough", "输出为合法 UTF-8（尾部含截断多字节前缀）");
        return true;
      }
    }
    // Only byte 0 of the stream can carry a BOM; if an ASCII prefix was already streamed out,
    // prepend a single ASCII space to the classification probe so mid-stream FF FE / EF BB BF bytes are never misread as BOMs.
    const probeClassify = (buf: Buffer) =>
      classifyBuffer(preDecisionBytes > 0 ? Buffer.concat([Buffer.from([0x20]), buf]) : buf, cfg);
    let v = probeClassify(sample);
    // A mid-stream cut at sampleBytes can slice a 2..4 byte CJK character or UTF-16 surrogate pair in half,
    // turning a valid stream into "unknown". Extend up to 3 bytes to land on a boundary (even at EOF when all > probeLen).
    if (v.kind === "unknown") {
      for (let extra = 1; extra <= 3 && probeLen + extra <= all.length; extra++) {
        const wider = all.subarray(0, probeLen + extra);
        const wTrunc = incompleteUtf8Tail(wider);
        if (wTrunc > 0 && isUtf8Valid(wider.subarray(0, wider.length - wTrunc))) {
          emitRaw("passthrough", "输出为合法 UTF-8（尾部含截断多字节前缀）");
          return true;
        }
        const wv = probeClassify(wider);
        if (wv.kind !== "unknown") {
          sample = wider;
          v = wv;
          break;
        }
      }
      if (v.kind === "unknown" && !isEof && all.length < probeLen + 3) {
        return false;
      }
    }
    // Wait for more bytes (or widen inside `all`) when a tiny sample lands on a Shift_JIS half-width kana
    // byte (0xA1..0xDF), misses an explicit candidate priorityEncoding, or leaves cross-family detection ambiguous.
    if (v.kind === "cjk") {
      if (candidatePriority && v.encoding !== candidatePriority && sample.length < SHORT_UTF8_TAIL_GUARD) {
        for (let extra = 1; extra <= 3 && probeLen + extra <= all.length; extra++) {
          const wider = all.subarray(0, probeLen + extra);
          const wv = probeClassify(wider);
          if (wv.kind === "cjk" && wv.encoding === candidatePriority) {
            sample = wider;
            v = wv;
            break;
          }
        }
        if (!isEof && v.encoding !== candidatePriority && all.length < probeLen + 3) {
          return false;
        }
      }
      if (
        !candidatePriority &&
        v.encoding === "Shift_JIS" &&
        sample[sample.length - 1] >= 0xa1 &&
        sample[sample.length - 1] <= 0xdf
      ) {
        if (!isEof && all.length < probeLen + 3) {
          return false;
        }
        let bestSample = sample;
        let bestVerdict = v;
        for (let extra = 1; extra <= 3 && probeLen + extra <= all.length; extra++) {
          const wider = all.subarray(0, probeLen + extra);
          const wv = probeClassify(wider);
          if (wv.kind === "cjk" && wv.encoding !== "Shift_JIS") {
            bestSample = wider;
            bestVerdict = wv;
            if (!wv.crossFamilyAmbiguous) break;
          } else if (wv.kind === "cjk" && !wv.crossFamilyAmbiguous && bestVerdict.encoding === "Shift_JIS") {
            bestSample = wider;
            bestVerdict = wv;
          }
        }
        sample = bestSample;
        v = bestVerdict;
      }
      if (
        !candidatePriority &&
        (v.crossFamilyAmbiguous || sample.length < SHORT_UTF8_TAIL_GUARD)
      ) {
        const targetLen = Math.max(probeLen + 3, AMBIGUOUS_WAIT_LIMIT);
        if (!isEof && all.length < targetLen) {
          return false;
        }
        if (all.length > sample.length) {
          const baseLen = Math.min(all.length, targetLen);
          let resolved = false;
          for (let extra = 0; extra <= 3 && baseLen + extra <= all.length; extra++) {
            const wider = all.subarray(0, baseLen + extra);
            const wv = probeClassify(wider);
            if (wv.kind === "cjk") {
              sample = wider;
              v = wv;
              resolved = true;
              if (!wv.crossFamilyAmbiguous) break;
            }
          }
          if (!resolved && !isEof && all.length < baseLen + 3) {
            return false;
          }
        }
      }
    }
    // Pure ASCII is a common subset of UTF-8 and every legacy CJK encoding: before EOF, stream ASCII
    // chunks through immediately without locking the stream into passthrough, so non-ASCII GBK errors
    // arriving after 64 KB of English build logs still classify and transcode accurately.
    if (v.kind === "ascii" && !isEof && isAscii(all)) {
      stats.outBytes += all.length;
      outBufs.push(all);
      return true;
    }
    decided = true;
    stats.verdict = v;
    if (v.kind === "utf8" || v.kind === "utf8-bom" || v.kind === "ascii") {
      emitRaw("passthrough", `输出为合法 ${v.encoding}，原样透传`);
      return true;
    }
    if (v.kind === "binary") {
      emitRaw("binary-passthrough", "输出判定为 binary，不转码");
      return true;
    }
    const isUtf16Bom =
      preDecisionBytes === 0 &&
      all.length >= 2 &&
      ((all[0] === 0xff && all[1] === 0xfe && !(all.length >= 4 && all[2] === 0 && all[3] === 0)) ||
        (all[0] === 0xfe && all[1] === 0xff));
    const isTruncatedGb18030Eof = (() => {
      if (!isEof || v.kind !== "unknown" || fallbackNorm !== "GB18030") return false;
      const prefixEnd = gb18030CompletePrefixLen(all);
      return (
        prefixEnd > 0 &&
        prefixEnd < all.length &&
        classifyBuffer(all.subarray(0, prefixEnd), { autoCandidates: ["GB18030"], force: false }).kind === "cjk"
      );
    })();
    if (v.kind === "unknown" && !opts.preferredEncoding && !nonCandidateFallback && !isUtf16Bom && !isTruncatedGb18030Eof) {
      emitRaw("binary-passthrough", "输出判定为 unknown，不转码");
      return true;
    }
    let enc: string | null = null;
    let basis = "";
    let stripBom = v.bom;
    if (v.kind === "utf16le" || v.kind === "utf16be") {
      enc = v.encoding;
      basis = `检测到 ${enc} BOM`;
    } else if (v.kind === "unknown" && isUtf16Bom && !opts.preferredEncoding) {
      enc = all[0] === 0xff ? "UTF-16LE" : "UTF-16BE";
      basis = `检测到 ${enc} BOM`;
      stripBom = true;
    } else if (opts.preferredEncoding && !isUtf8Valid(sample)) {
      enc = opts.preferredEncoding;
      basis = `按显式指定的 ${enc} 转码`;
    } else if (v.kind === "cjk") {
      enc = v.encoding;
      basis = `字节判定为 ${enc}（候选互校）`;
    } else if (v.kind === "config") {
      enc = v.encoding;
      basis = `按配置编码 ${enc} 转码`;
    } else if (isTruncatedGb18030Eof) {
      enc = "GB18030";
      basis = "字节判定为 GB18030（尾部含截断字符）";
    } else if (nonCandidateFallback) {
      enc = nonCandidateFallback;
      basis = `字节未判定，回退至 ${enc}`;
    } else if (opts.fallbackEncoding) {
      enc = opts.fallbackEncoding;
      basis = `字节未判定，回退至 ${enc}`;
    }
    if (!enc || !iconv.encodingExists(enc)) {
      emitRaw("binary-passthrough", enc ? `编码 "${enc}" 不受支持，原样透传` : "无可用目标编码，原样透传");
      return true;
    }
    const encNorm = normalizeEncodingSafe(enc);
    let body = all;
    if (encNorm === "UTF-16LE" || encNorm === "UTF-16BE") {
      utf16Mode = encNorm === "UTF-16LE" ? "le" : "be";
      if (stripBom && body.length >= 2) body = body.subarray(2);
    } else {
      try {
        decoder = iconv.getDecoder(enc);
      } catch {
        emitRaw("binary-passthrough", `获取编码 "${enc}" 解码器失败，原样透传`);
        return true;
      }
      if (encNorm === "GB18030") gb18030Mode = true;
    }
    stats.mode = "transcoded";
    stats.encoding = enc;
    stats.basis = basis;
    pushOut(decodeChunk(body, isEof));
    return true;
  }

  function pushOut(text: string): void {
    if (!text) return;
    if (text.includes("\uFFFD")) stats.lossy = true;
    const buf = Buffer.from(text, "utf-8");
    stats.outBytes += buf.length;
    outBufs.push(buf);
  }

  let outBufs: Buffer[] = [];

  return {
    push(chunk: Buffer): Buffer {
      stats.inBytes += chunk.length;
      outBufs = [];
      if (!decided) {
        if (pendingLen === 0 && chunk.length > 0) {
          // Fast C++ SIMD path: stream pure-ASCII chunks with zero buffering while checking the first 8192 bytes for NUL.
          if (isAscii(chunk)) {
            if (hasBinaryNulPrefix(chunk)) {
              decided = true;
              stats.mode = "binary-passthrough";
              stats.basis = "输出判定为 binary，不转码";
              stats.outBytes += chunk.length;
              return chunk;
            }
            preDecisionBytes += chunk.length;
            stats.outBytes += chunk.length;
            return chunk;
          }
          // Chunk mixes an ASCII prefix with non-ASCII bytes: flush the pure-ASCII prefix first so the
          // sampleBytes classification window always starts right at the first non-ASCII byte (never missing late GBK).
          const idx = firstNonAsciiIndex(chunk);
          if (idx > 0) {
            const asciiPrefix = chunk.subarray(0, idx);
            if (hasBinaryNulPrefix(asciiPrefix)) {
              decided = true;
              stats.mode = "binary-passthrough";
              stats.basis = "输出判定为 binary，不转码";
              stats.outBytes += chunk.length;
              return chunk;
            }
            preDecisionBytes += idx;
            stats.outBytes += idx;
            outBufs.push(asciiPrefix);
            chunk = chunk.subarray(idx);
          }
        }
        pending.push(chunk);
        pendingLen += chunk.length;
        if (pendingLen < minSampleBytes) return outBufs.length ? Buffer.concat(outBufs) : Buffer.alloc(0);
        const all = Buffer.concat(pending, pendingLen);
        if (!decide(all, false)) {
          pending = [all];
          pendingLen = all.length;
          return outBufs.length ? Buffer.concat(outBufs) : Buffer.alloc(0);
        }
        pending = [];
        pendingLen = 0;
        return Buffer.concat(outBufs);
      }
      if (utf16Mode !== null || decoder) {
        pushOut(decodeChunk(chunk, false));
        return Buffer.concat(outBufs);
      }
      stats.outBytes += chunk.length;
      return chunk;
    },

    finish(): Buffer {
      outBufs = [];
      if (!decided) {
        const all = pending.length ? Buffer.concat(pending, pendingLen) : Buffer.alloc(0);
        pending = [];
        pendingLen = 0;
        if (all.length === 0 && stats.inBytes > 0) {
          // Earlier pure-ASCII chunks were already streamed out; mark stream as passthrough instead of empty.
          decided = true;
          stats.mode = "passthrough";
          stats.basis = "输出为合法 UTF-8，原样透传";
          return Buffer.alloc(0);
        }
        decide(all, true);
        if (utf16Mode !== null || decoder) {
          // Trailing state was already flushed by decodeChunk(body, true) inside decide().
          utf16Mode = null;
          gb18030Mode = false;
          decoder = null;
        }
        return Buffer.concat(outBufs);
      }
      if (utf16Mode !== null || decoder) {
        pushOut(decodeChunk(Buffer.alloc(0), true));
        utf16Mode = null;
        gb18030Mode = false;
        decoder = null;
      }
      return Buffer.concat(outBufs);
    },

    stats(): TranscodeStats {
      return { ...stats };
    },
  };
}

function isUtf8Valid(buf: Buffer): boolean {
  return isUtf8(buf);
}

/**
 * Return the byte length (1..3) of an incomplete RFC 3629 valid UTF-8 multi-byte prefix at the end of buf,
 * or 0 if the tail cannot be completed into a valid UTF-8 scalar value.
 * Rejects overlong prefixes (0xC0, 0xC1, 0xE0 0x80..0x9F, 0xF0 0x80..0x8F), UTF-16 surrogates (0xED 0xA0..0xBF),
 * and out-of-range leads (0xF4 0x90..0xBF, 0xF5..0xFF).
 */
export function incompleteUtf8Tail(buf: Buffer): number {
  const max = Math.min(3, buf.length);
  for (let k = max; k >= 1; k--) {
    const start = buf.length - k;
    const lead = buf[start];
    let need = 0;
    if (lead >= 0xc2 && lead <= 0xdf) need = 2;
    else if (lead >= 0xe0 && lead <= 0xef) need = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) need = 4;
    else continue;
    if (k >= need) continue;
    if (k >= 2) {
      const b1 = buf[start + 1];
      if (lead === 0xe0 && (b1 < 0xa0 || b1 > 0xbf)) continue;
      if (lead === 0xed && (b1 < 0x80 || b1 > 0x9f)) continue;
      if (lead === 0xf0 && (b1 < 0x90 || b1 > 0xbf)) continue;
      if (lead === 0xf4 && (b1 < 0x80 || b1 > 0x8f)) continue;
      if ((b1 & 0xc0) !== 0x80) continue;
    }
    if (k === 3 && (buf[start + 2] & 0xc0) !== 0x80) continue;
    return k;
  }
  return 0;
}
