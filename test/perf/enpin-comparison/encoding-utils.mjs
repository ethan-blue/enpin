// Zero-dependency encoding and line-ending utilities for synthetic fixtures and byte-level verification.
// Uses Node's built-in ICU TextDecoder("gbk") to construct a deterministic reverse map so the harness
// remains portable across Windows machines without requiring external npm dependencies.
import { createHash } from "node:crypto";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const GBK_DECODER = new TextDecoder("gbk", { fatal: true });

let cachedGbkEncodeMap = null;

function getGbkEncodeMap() {
  if (cachedGbkEncodeMap) return cachedGbkEncodeMap;
  const map = new Map();
  const single = new Uint8Array(1);
  single[0] = 0x80;
  try {
    const euro = GBK_DECODER.decode(single);
    if (euro.length === 1) map.set(euro, [0x80]);
  } catch {
    // Ignore if ICU version does not map 0x80 as a standalone GBK euro sign.
  }
  const pair = new Uint8Array(2);
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      if (lo === 0x7f) continue;
      pair[0] = hi;
      pair[1] = lo;
      try {
        const ch = GBK_DECODER.decode(pair);
        if (ch.length === 1 && !map.has(ch)) {
          map.set(ch, [hi, lo]);
        }
      } catch {
        // Unassigned GBK byte pair.
      }
    }
  }
  cachedGbkEncodeMap = map;
  return map;
}

/** Encode a JavaScript string strictly into GBK bytes; throws on unmappable characters. */
export function encodeGbk(text) {
  const map = getGbkEncodeMap();
  const out = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) {
      out.push(cp);
      continue;
    }
    const bytes = map.get(ch);
    if (!bytes) {
      throw new Error(`Character U+${cp.toString(16).toUpperCase().padStart(4, "0")} ("${ch}") is not representable in GBK`);
    }
    for (const b of bytes) out.push(b);
  }
  return Buffer.from(out);
}

/** Encode text into UTF-8 (no BOM) or GBK according to expected encoding label. */
export function encodeText(text, encoding) {
  if (encoding === "UTF-8") return Buffer.from(text, "utf8");
  if (encoding === "UTF-8-BOM") return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  if (encoding === "GBK") return encodeGbk(text);
  throw new Error(`Unsupported synthetic fixture encoding: ${encoding}`);
}

export function decodeStrictUtf8(buf) {
  try {
    return UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

export function decodeStrictGbk(buf) {
  try {
    return GBK_DECODER.decode(buf);
  } catch {
    return null;
  }
}

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

export function hasHighBytes(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) return true;
  }
  return false;
}

/** Count CRLF vs bare LF occurrences directly on ASCII/GBK/UTF-8 byte streams. */
export function analyzeLineEndings(buf) {
  let crlfCount = 0;
  let lfOnlyCount = 0;
  let crOnlyCount = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d) {
      if (i + 1 < buf.length && buf[i + 1] === 0x0a) {
        crlfCount++;
        i++;
      } else {
        crOnlyCount++;
      }
    } else if (b === 0x0a) {
      lfOnlyCount++;
    }
  }
  let style = "NONE";
  if (crlfCount > 0 && lfOnlyCount === 0 && crOnlyCount === 0) style = "CRLF";
  else if (lfOnlyCount > 0 && crlfCount === 0 && crOnlyCount === 0) style = "LF";
  else if (crOnlyCount > 0 && crlfCount === 0 && lfOnlyCount === 0) style = "CR";
  else if (crlfCount + lfOnlyCount + crOnlyCount > 0) style = "MIXED";
  return { style, crlfCount, lfOnlyCount, crOnlyCount };
}

/** Classify byte buffer deterministically for benchmark reporting (ASCII / UTF-8 / UTF-8-BOM / GBK / UNKNOWN). */
export function classifyBuffer(buf) {
  if (hasUtf8Bom(buf)) {
    const valid = decodeStrictUtf8(buf.subarray(3)) !== null;
    return {
      encoding: valid ? "UTF-8-BOM" : "CORRUPT_UTF8_BOM",
      validUtf8: valid,
      validGbk: false,
      hasUtf8Bom: true,
      hasNonAscii: true,
      containsReplacementChar: valid ? decodeStrictUtf8(buf.subarray(3)).includes("\uFFFD") : false,
    };
  }
  const nonAscii = hasHighBytes(buf);
  const utf8Text = decodeStrictUtf8(buf);
  const gbkText = decodeStrictGbk(buf);
  const containsReplacementChar = utf8Text !== null && utf8Text.includes("\uFFFD");

  let encoding = "UNKNOWN";
  if (!nonAscii) {
    encoding = "ASCII";
  } else if (utf8Text !== null) {
    encoding = "UTF-8";
  } else if (gbkText !== null) {
    encoding = "GBK";
  }
  return {
    encoding,
    validUtf8: utf8Text !== null,
    validGbk: gbkText !== null,
    hasUtf8Bom: false,
    hasNonAscii: nonAscii,
    containsReplacementChar,
  };
}

/** Describe the first byte offset mismatch between expected and actual buffers for diagnostics. */
export function summarizeByteDiff(expectedBuf, actualBuf) {
  if (expectedBuf.equals(actualBuf)) return null;
  const minLen = Math.min(expectedBuf.length, actualBuf.length);
  let firstDiff = -1;
  for (let i = 0; i < minLen; i++) {
    if (expectedBuf[i] !== actualBuf[i]) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff === -1) {
    return `Length mismatch at end: expected ${expectedBuf.length} bytes, actual ${actualBuf.length} bytes`;
  }
  const expSlice = expectedBuf.subarray(Math.max(0, firstDiff - 8), Math.min(expectedBuf.length, firstDiff + 24));
  const actSlice = actualBuf.subarray(Math.max(0, firstDiff - 8), Math.min(actualBuf.length, firstDiff + 24));
  return (
    `First byte diff at offset ${firstDiff} (expected ${expectedBuf.length}B, actual ${actualBuf.length}B): ` +
    `exp=${expSlice.toString("hex")} act=${actSlice.toString("hex")}`
  );
}
