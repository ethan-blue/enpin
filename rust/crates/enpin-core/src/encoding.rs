//! Strict, deterministic encoding classification, decoding, encoding, and line-ending analysis.
//!
//! Design invariants (aligned with enpin v0.1.17 contract):
//! - Uses `encoding_rs` strictly via `without_replacement` APIs — never emits HTML numeric entities
//!   or U+FFFD replacement characters on strict write/decode paths.
//! - Implements dedicated strict UTF-16LE and UTF-16BE encoders/decoders (since `encoding_rs`
//!   does not provide UTF-16 encoders).
//! - Deterministic in-process byte classification across UTF-8, UTF-8-BOM, UTF-16LE/BE,
//!   GBK, GB18030, Big5, Shift_JIS, EUC-KR, EUC-JP, ASCII, BINARY, and UNKNOWN.
//! - Single-byte codecs (ISO-8859-1, windows-1252) round-trip any byte sequence, so they are never
//!   auto-detected: only a declared or forced `sourceEncoding` applies them (like `classify.ts`).

use encoding_rs::{
    BIG5, DecoderResult, EUC_JP, EUC_KR, EncoderResult, Encoding, GB18030, GBK, SHIFT_JIS, WINDOWS_1252,
};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileKind {
    Ascii,
    Utf8,
    Utf8Bom,
    Utf16le,
    Utf16be,
    Cjk,
    /// The declared or forced `sourceEncoding` decides the codec without byte evidence
    /// (`kind: "config"` in `src/encoding/classify.ts`).
    Config,
    Binary,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum LineEndingKind {
    CRLF,
    LF,
    MIXED,
    NONE,
}

impl LineEndingKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            LineEndingKind::CRLF => "CRLF",
            LineEndingKind::LF => "LF",
            LineEndingKind::MIXED => "MIXED",
            LineEndingKind::NONE => "NONE",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Verdict {
    pub kind: FileKind,
    pub encoding: String,
    pub bom: bool,
    pub candidates: Vec<String>,
    pub cross_family_ambiguous: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnmappableChar {
    pub line: usize,
    pub col: usize,
    pub ch: char,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EncodeError {
    UnsupportedEncoding(String),
    ContainsNul,
    Unmappable(Vec<UnmappableChar>),
}

impl std::fmt::Display for EncodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EncodeError::UnsupportedEncoding(e) => write!(f, "Unsupported encoding: {e}"),
            EncodeError::ContainsNul => write!(f, "Content contains NUL (0x00) byte"),
            EncodeError::Unmappable(items) => {
                let preview: Vec<String> = items
                    .iter()
                    .take(8)
                    .map(|u| format!("L{}:C{} '{}' (U+{:04X})", u.line, u.col, u.ch, u.ch as u32))
                    .collect();
                write!(f, "Unmappable characters: {}", preview.join(", "))
            }
        }
    }
}

impl std::error::Error for EncodeError {}

pub const NARROW_CJK_ORDER: &[&str] = &[
    "GBK",
    "Big5",
    "Shift_JIS",
    "EUC-KR",
    "EUC-JP",
    "GB18030",
];

pub fn normalize_encoding(raw: &str) -> Result<&'static str, EncodeError> {
    // Labels compare case-insensitively with `_` and inner whitespace removed, like `normalizeEncoding` in converter.ts.
    // The common exact spellings skip normalization; the rest fold into a stack buffer (labels are short).
    match raw.trim() {
        "UTF-8" | "UTF8" | "UTF-8-BOM" => return Ok("UTF-8"),
        "UTF-16LE" | "UTF16LE" => return Ok("UTF-16LE"),
        "UTF-16BE" | "UTF16BE" => return Ok("UTF-16BE"),
        "GBK" => return Ok("GBK"),
        "GB18030" => return Ok("GB18030"),
        "Big5" => return Ok("Big5"),
        "Shift_JIS" => return Ok("Shift_JIS"),
        "EUC-KR" => return Ok("EUC-KR"),
        "EUC-JP" => return Ok("EUC-JP"),
        "ASCII" | "US-ASCII" => return Ok("UTF-8"),
        "ISO-8859-1" => return Ok("ISO-8859-1"),
        "windows-1252" => return Ok("windows-1252"),
        _ => {}
    }
    let mut buf = [0u8; 64];
    let mut n = 0usize;
    for &b in raw.trim().as_bytes() {
        if b == b' ' {
            continue;
        }
        // `_` folds to `-`; every other byte is uppercased as ASCII (non-ASCII labels never match).
        let c = if b == b'_' { b'-' } else { b.to_ascii_uppercase() };
        if n == buf.len() {
            // Longer than any known label.
            return Err(EncodeError::UnsupportedEncoding(raw.to_string()));
        }
        buf[n] = c;
        n += 1;
    }
    let s = std::str::from_utf8(&buf[..n]).unwrap_or("");
    match s {
        "UTF-8" | "UTF8" | "UTF-8-BOM" => Ok("UTF-8"),
        "UTF-16LE" | "UTF16LE" | "UCS-2" | "UCS2" => Ok("UTF-16LE"),
        "UTF-16BE" | "UTF16BE" => Ok("UTF-16BE"),
        "GBK" | "CP936" | "MS936" | "WINDOWS-936" | "GB2312" => Ok("GBK"),
        "GB18030" => Ok("GB18030"),
        "BIG5" | "BIG5-HKSCS" | "CP950" => Ok("Big5"),
        "SHIFT-JIS" | "SHIFTJIS" | "SJIS" | "CP932" | "MS932" | "WINDOWS-31J" => Ok("Shift_JIS"),
        "EUC-KR" | "EUCKR" | "CP949" | "MS949" | "WINDOWS-949" | "KSC5601" => Ok("EUC-KR"),
        "EUC-JP" | "EUCJP" => Ok("EUC-JP"),
        "ASCII" | "US-ASCII" => Ok("UTF-8"),
        "ISO-8859-1" | "ISO8859-1" | "ISO88591" | "LATIN1" | "LATIN-1" | "CP819" | "L1" => Ok("ISO-8859-1"),
        "WINDOWS-1252" | "WINDOWS1252" | "WIN1252" | "CP1252" => Ok("windows-1252"),
        _ => Err(EncodeError::UnsupportedEncoding(raw.to_string())),
    }
}

/// Single-byte codecs are never auto-detected: every byte sequence round-trips, so they need a declared or
/// forced `sourceEncoding` (mirrors `isSingleByteEncoding` in `src/encoding/converter.ts`).
pub fn is_single_byte_encoding(norm: &str) -> bool {
    matches!(norm, "ISO-8859-1" | "windows-1252")
}

/// The five windows-1252 bytes without a Unicode mapping; they decode to U+FFFD like iconv-lite and never round-trip.
#[inline]
fn is_windows_1252_undefined(b: u8) -> bool {
    matches!(b, 0x81 | 0x8D | 0x8F | 0x90 | 0x9D)
}

/// SIMD scan for the five undefined windows-1252 bytes.
fn contains_windows_1252_undefined(raw: &[u8]) -> bool {
    memchr::memchr3(0x81, 0x8D, 0x8F, raw).is_some() || memchr::memchr2(0x90, 0x9D, raw).is_some()
}

/// Decode under a single-byte codec. ISO-8859-1 maps 0x00..=0xFF onto U+0000..=U+00FF exactly like iconv-lite's
/// `iso88591` table. windows-1252 follows the WHATWG table and surfaces its undefined bytes as U+FFFD the way
/// iconv-lite does, so reads show them instead of failing into a lossy UTF-8 fallback; `exact_round_trip`
/// still rejects them.
fn decode_single_byte(raw: &[u8], norm: &str) -> String {
    if norm == "ISO-8859-1" {
        if raw.is_ascii() {
            return String::from_utf8_lossy(raw).into_owned();
        }
        // Every byte becomes one scalar of at most two UTF-8 bytes, so the output never exceeds this capacity.
        let mut out = String::with_capacity(raw.len() * 2);
        let mut i = 0usize;
        while i < raw.len() {
            let run = crate::fast_codec::ascii_run_len(&raw[i..]);
            // Long ASCII runs copy wholesale; short ones cost more to validate than to push one by one.
            if run >= 32 {
                if let Ok(s) = std::str::from_utf8(&raw[i..i + run]) {
                    out.push_str(s);
                    i += run;
                    continue;
                }
            }
            for &b in &raw[i..i + run] {
                out.push(b as char);
            }
            i += run;
            if i < raw.len() {
                out.push(raw[i] as char);
                i += 1;
            }
        }
        return out;
    }
    // encoding_rs maps the five undefined bytes to C1 controls; iconv-lite parity needs U+FFFD, so inputs
    // carrying them take the per-byte path below.
    if !contains_windows_1252_undefined(raw) {
        let mut decoder = WINDOWS_1252.new_decoder_without_bom_handling();
        if let Some(cap) = decoder.max_utf8_buffer_length_without_replacement(raw.len()) {
            let mut out = String::with_capacity(cap);
            if let DecoderResult::InputEmpty = decoder.decode_to_string_without_replacement(raw, &mut out, true).0 {
                return out;
            }
        }
    }
    let mut out = String::with_capacity(raw.len() * 2);
    for &b in raw {
        if is_windows_1252_undefined(b) {
            out.push('\u{FFFD}');
        } else {
            // Every defined byte maps to exactly one scalar.
            out.push_str(WINDOWS_1252.decode_without_bom_handling_and_without_replacement(&[b]).as_deref().unwrap_or("\u{FFFD}"));
        }
    }
    out
}

pub fn encoding_rs_for(norm: &str) -> Option<&'static Encoding> {
    match norm {
        "GBK" => Some(GBK),
        "GB18030" => Some(GB18030),
        "Big5" => Some(BIG5),
        "Shift_JIS" => Some(SHIFT_JIS),
        "EUC-KR" => Some(EUC_KR),
        "EUC-JP" => Some(EUC_JP),
        _ => None,
    }
}

pub fn family_of(norm: &str) -> &'static str {
    match norm {
        "GBK" | "GB18030" => "GB",
        "Big5" => "BIG5",
        "Shift_JIS" => "SJIS",
        "EUC-KR" => "EUCKR",
        "EUC-JP" => "EUCJP",
        "UTF-8" => "UTF8",
        "UTF-16LE" | "UTF-16BE" => "UTF16",
        _ => "OTHER",
    }
}

pub fn bom_bytes_for(norm: &str) -> &'static [u8] {
    match norm {
        "UTF-8" => &[0xEF, 0xBB, 0xBF],
        "UTF-16LE" => &[0xFF, 0xFE],
        "UTF-16BE" => &[0xFE, 0xFF],
        _ => &[],
    }
}

pub fn leading_bom_len(raw: &[u8], norm: &str) -> usize {
    let bom = bom_bytes_for(norm);
    if !bom.is_empty() && raw.starts_with(bom) {
        bom.len()
    } else {
        0
    }
}

/// Sniff common image binary headers (PNG/JPEG/GIF/WebP/BMP) so image files are never treated as text.
pub fn is_image_header(raw: &[u8]) -> bool {
    if raw.len() >= 8 && raw.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return true;
    }
    if raw.len() >= 3 && raw.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return true;
    }
    if raw.len() >= 6 && (raw.starts_with(b"GIF87a") || raw.starts_with(b"GIF89a")) {
        return true;
    }
    if raw.len() >= 12 && raw.starts_with(b"RIFF") && &raw[8..12] == b"WEBP" {
        return true;
    }
    false
}

/// Fast SIMD-backed NUL check using `memchr`.
#[inline]
pub fn contains_nul(raw: &[u8]) -> bool {
    memchr::memchr(0, raw).is_some()
}

/// NUL probe window for the binary guard (README: "any 0x00 within the first 8192 bytes"), matching
/// `NUL_PROBE_LIMIT` in `src/encoding/classify.ts`.
pub const NUL_PROBE_LIMIT: usize = 8192;

/// Binary guard probe: NUL within the first `NUL_PROBE_LIMIT` bytes.
pub fn contains_nul_in_probe(raw: &[u8]) -> bool {
    contains_nul(&raw[..raw.len().min(NUL_PROBE_LIMIT)])
}

fn utf16_body(raw: &[u8], little_endian: bool) -> &[u8] {
    if little_endian && raw.starts_with(&[0xFF, 0xFE]) {
        &raw[2..]
    } else if !little_endian && raw.starts_with(&[0xFE, 0xFF]) {
        &raw[2..]
    } else {
        raw
    }
}

#[inline]
fn utf16_unit(chunk: &[u8], little_endian: bool) -> u16 {
    let b: [u8; 2] = chunk.try_into().expect("2-byte unit");
    if little_endian {
        u16::from_le_bytes(b)
    } else {
        u16::from_be_bytes(b)
    }
}

#[inline]
fn utf16_word(chunk: &[u8], little_endian: bool) -> u64 {
    let b: [u8; 8] = chunk.try_into().expect("8-byte chunk");
    if little_endian {
        u64::from_le_bytes(b)
    } else {
        u64::from_be_bytes(b)
    }
}

/// Unit `k` (0..4) of a word loaded by `utf16_word`: lane `k` for little-endian input, lane `3 - k` for
/// big-endian input, so callers always see the units in stream order.
#[inline]
fn utf16_lane(word: u64, k: usize, little_endian: bool) -> u16 {
    let lane = if little_endian { k } else { 3 - k };
    (word >> (16 * lane)) as u16
}

/// A 16-bit lane of `word` is a surrogate iff `(lane & 0xF800) == 0xD800`; the zero-lane test then flags
/// the whole word. A borrow into a lane can only originate in a true zero lane, so the word verdict is exact.
#[inline]
fn utf16_word_has_surrogate(word: u64) -> bool {
    let eq = (word & 0xF800_F800_F800_F800) ^ 0xD800_D800_D800_D800;
    eq.wrapping_sub(0x0001_0001_0001_0001) & !eq & 0x8000_8000_8000_8000 != 0
}

/// Fold one unit into the pairing state; `false` reports an unpaired or doubled surrogate.
#[inline]
fn utf16_pairing_step(u: u16, pending_high: &mut Option<u32>) -> bool {
    match u {
        0xD800..=0xDBFF => {
            if pending_high.replace((u - 0xD800) as u32).is_some() {
                return false;
            }
        }
        0xDC00..=0xDFFF => {
            if pending_high.take().is_none() {
                return false;
            }
        }
        _ => {
            if pending_high.take().is_some() {
                return false;
            }
        }
    }
    true
}

/// Strict UTF-16 body validation without materializing the text: an odd byte length or an unpaired
/// surrogate fails. Words without surrogate lanes skip the per-unit pairing check.
pub fn utf16_body_valid(raw: &[u8], little_endian: bool) -> bool {
    let body = utf16_body(raw, little_endian);
    if body.len() % 2 != 0 {
        return false;
    }
    let mut pending_high: Option<u32> = None;
    let mut chunks = body.chunks_exact(8);
    for chunk in &mut chunks {
        let word = utf16_word(chunk, little_endian);
        if !utf16_word_has_surrogate(word) {
            // A high surrogate waiting here for its low partner is unpaired.
            if pending_high.is_some() {
                return false;
            }
            continue;
        }
        for k in 0..4 {
            if !utf16_pairing_step(utf16_lane(word, k, little_endian), &mut pending_high) {
                return false;
            }
        }
    }
    for chunk in chunks.remainder().chunks_exact(2) {
        if !utf16_pairing_step(utf16_unit(chunk, little_endian), &mut pending_high) {
            return false;
        }
    }
    pending_high.is_none()
}

/// Strict UTF-16LE or UTF-16BE decode (rejects odd byte length and unpaired surrogates). The text is
/// written straight into a pre-sized `String` (no intermediate unit buffer); an ASCII-only body, the
/// common UTF-16 source file, is gathered from its low bytes in one pass.
pub fn decode_utf16_strict(raw: &[u8], little_endian: bool) -> Option<String> {
    let body = utf16_body(raw, little_endian);
    if body.len() % 2 != 0 {
        return None;
    }
    let units = body.len() / 2;
    let chunks = body.chunks_exact(8);
    let ascii_only = chunks.clone().all(|chunk| utf16_word(chunk, little_endian) & 0xFF80_FF80_FF80_FF80 == 0)
        && chunks.remainder().chunks_exact(2).all(|c| utf16_unit(c, little_endian) < 0x80);
    if ascii_only {
        let mut bytes = Vec::with_capacity(units);
        if little_endian {
            bytes.extend(body.chunks_exact(2).map(|c| c[0]));
        } else {
            bytes.extend(body.chunks_exact(2).map(|c| c[1]));
        }
        // Pure ASCII is valid UTF-8 by construction; the check only guards the gather.
        return String::from_utf8(bytes).ok();
    }
    // Three UTF-8 bytes per unit bound every BMP scalar; a surrogate pair uses four bytes for two units.
    let mut out = String::with_capacity(units * 3);
    let mut pending_high: Option<u32> = None;
    for chunk in body.chunks_exact(2) {
        let u = utf16_unit(chunk, little_endian);
        match u {
            0xD800..=0xDBFF => {
                if pending_high.replace((u - 0xD800) as u32).is_some() {
                    return None;
                }
            }
            0xDC00..=0xDFFF => {
                let high = pending_high.take()?;
                out.push(char::from_u32(0x10000 + (high << 10) + (u - 0xDC00) as u32)?);
            }
            _ => {
                if pending_high.take().is_some() {
                    return None;
                }
                // Non-surrogate `u16` values are always valid scalars.
                out.push(char::from_u32(u as u32)?);
            }
        }
    }
    pending_high.is_none().then_some(out)
}

/// Strict UTF-16LE or UTF-16BE encode (independent of encoding_rs, which lacks UTF-16 encoders).
pub fn encode_utf16_strict(text: &str, little_endian: bool, add_bom: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2 + if add_bom { 2 } else { 0 });
    if add_bom {
        out.extend_from_slice(if little_endian { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
    }
    for u in text.encode_utf16() {
        let b = if little_endian { u.to_le_bytes() } else { u.to_be_bytes() };
        out.extend_from_slice(&b);
    }
    out
}

/// Strict decode without replacement characters (U+FFFD). Returns `None` if ANY malformed byte exists;
/// the only exception is a declared windows-1252 body, whose undefined bytes surface as U+FFFD like iconv-lite.
pub fn decode_strict(raw: &[u8], norm: &str) -> Option<String> {
    match norm {
        "UTF-8" => {
            let body = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) { &raw[3..] } else { raw };
            std::str::from_utf8(body).ok().map(|s| s.to_string())
        }
        "UTF-16LE" => decode_utf16_strict(raw, true),
        "UTF-16BE" => decode_utf16_strict(raw, false),
        "ISO-8859-1" | "windows-1252" => Some(decode_single_byte(raw, norm)),
        _ => {
            let enc = encoding_rs_for(norm)?;
            // Every legacy codec maps ASCII onto itself, so pure-ASCII input is plain UTF-8: `is_ascii` runs at
            // memory speed and spares the codec walk (the usual case for code files under a declared CJK codec).
            if raw.is_ascii() {
                return Some(String::from_utf8_lossy(raw).into_owned());
            }
            let mut decoder = enc.new_decoder_without_bom_handling();
            let cap = decoder.max_utf8_buffer_length_without_replacement(raw.len())?;
            let mut out = String::with_capacity(cap);
            let (res, _read) = decoder.decode_to_string_without_replacement(raw, &mut out, true);
            match res {
                DecoderResult::InputEmpty => Some(out),
                DecoderResult::Malformed(_, _) | DecoderResult::OutputFull => None,
            }
        }
    }
}

/// Strict encode without lossy HTML-entity fallbacks (Gate 1 enforcement).
/// Rejects NUL bytes and any character that cannot round-trip cleanly in `norm`.
pub fn encode_strict(text: &str, norm: &str, add_bom: bool) -> Result<Vec<u8>, EncodeError> {
    let norm = normalize_encoding(norm)?;
    if contains_nul(text.as_bytes()) {
        return Err(EncodeError::ContainsNul);
    }
    match norm {
        "UTF-8" => {
            let mut out = Vec::with_capacity(text.len() + if add_bom { 3 } else { 0 });
            if add_bom {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            out.extend_from_slice(text.as_bytes());
            Ok(out)
        }
        "UTF-16LE" => Ok(encode_utf16_strict(text, true, add_bom)),
        "UTF-16BE" => Ok(encode_utf16_strict(text, false, add_bom)),
        "ISO-8859-1" | "windows-1252" => encode_single_byte_strict(text, norm),
        _ => {
            if let Some(fast) = crate::fast_codec::fast_encode_strict(text, norm) {
                return Ok(fast);
            }
            encode_strict_slow(text, norm, add_bom)
        }
    }
}

/// Inverse of the WHATWG windows-1252 decode table for scalars below U+2200 (`0` = not encodable).
/// Latin-1 bytes fill U+0080..=U+00FF and the punctuation block (U+20AC, curly quotes, dashes, U+2122 ...)
/// lands in the same range. Every entry is verified against the `encoding_rs` encoder, so any disagreement
/// disables the table instead of changing an encode result.
fn windows_1252_encode_lut() -> Option<&'static [u8; 0x2200]> {
    static LUT: OnceLock<Option<Box<[u8; 0x2200]>>> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut lut: Box<[u8; 0x2200]> = vec![0u8; 0x2200].into_boxed_slice().try_into().ok()?;
        let mut encoder = WINDOWS_1252.new_encoder();
        let mut buf = [0u8; 1];
        let mut utf8_buf = [0u8; 4];
        for b in 0x80u8..=0xFF {
            let byte = [b];
            let Some(s) = WINDOWS_1252.decode_without_bom_handling_and_without_replacement(&byte) else {
                continue;
            };
            let mut it = s.chars();
            let (Some(ch), None) = (it.next(), it.next()) else {
                continue;
            };
            let cp = ch as u32;
            if ch == '\u{FFFD}' || cp >= 0x2200 {
                return None;
            }
            let (res, _, written) = encoder.encode_from_utf8_without_replacement(ch.encode_utf8(&mut utf8_buf), &mut buf, true);
            if !matches!(res, EncoderResult::InputEmpty) || written != 1 || buf[0] != b {
                return None;
            }
            lut[cp as usize] = b;
        }
        Some(lut)
    })
    .as_deref()
}

/// Encode one scalar under a single-byte codec; `None` reports Gate 1 failure.
fn encode_single_byte_char(ch: char, norm: &str, lut: Option<&[u8; 0x2200]>) -> Option<u8> {
    let cp = ch as u32;
    if norm == "ISO-8859-1" {
        return u8::try_from(cp).ok();
    }
    // ASCII is identity in windows-1252 (NUL was rejected by the caller).
    if cp < 0x80 {
        return Some(cp as u8);
    }
    match lut {
        Some(lut) if cp < 0x2200 => {
            let b = lut[cp as usize];
            (b != 0).then_some(b)
        }
        Some(_) => None,
        // Table unavailable: the reference encoder decides, one scalar at a time.
        None => {
            let mut encoder = WINDOWS_1252.new_encoder();
            let mut buf = [0u8; 1];
            let mut utf8_buf = [0u8; 4];
            let (res, _, written) = encoder.encode_from_utf8_without_replacement(ch.encode_utf8(&mut utf8_buf), &mut buf, true);
            match res {
                EncoderResult::InputEmpty if written == 1 => Some(buf[0]),
                _ => None,
            }
        }
    }
}

/// Strict single-byte encode (Gate 1): every character must exist in the codec table, otherwise the offending
/// positions are reported like `encode_strict_slow` does. Single-byte codecs carry no BOM.
fn encode_single_byte_strict(text: &str, norm: &str) -> Result<Vec<u8>, EncodeError> {
    // ASCII is identical in both single-byte codecs (NUL was rejected by the caller).
    if text.is_ascii() {
        return Ok(text.as_bytes().to_vec());
    }
    let lut = if norm == "windows-1252" { windows_1252_encode_lut() } else { None };
    let mut out = Vec::with_capacity(text.len());
    let mut failed = false;
    for ch in text.chars() {
        match encode_single_byte_char(ch, norm, lut) {
            Some(b) => out.push(b),
            None => {
                failed = true;
                break;
            }
        }
    }
    if !failed {
        return Ok(out);
    }
    // Positions are only worth tracking once a character has failed.
    let mut unmappable: Vec<UnmappableChar> = Vec::new();
    let mut line = 1usize;
    let mut col = 1usize;
    for ch in text.chars() {
        if encode_single_byte_char(ch, norm, lut).is_none() {
            unmappable.push(UnmappableChar { line, col, ch });
            if unmappable.len() >= 12 {
                break;
            }
        }
        if ch == '\n' {
            line += 1;
            col = 1;
        } else if ch != '\r' {
            col += 1;
        }
    }
    Err(EncodeError::Unmappable(unmappable))
}

pub(crate) fn encode_strict_slow(text: &str, norm: &str, _add_bom: bool) -> Result<Vec<u8>, EncodeError> {
    let enc = encoding_rs_for(norm).ok_or_else(|| EncodeError::UnsupportedEncoding(norm.to_string()))?;
    let mut encoder = enc.new_encoder();
    let mut out = Vec::with_capacity(text.len() * 2 + 16);
    let mut src = text;
    let mut buf = [0u8; 4096];
    let mut unmappable: Vec<UnmappableChar> = Vec::new();
    let mut line = 1usize;
    let mut col = 1usize;
    let mut diagnostic_offset = 0usize;

    loop {
        let (res, read, written) = encoder.encode_from_utf8_without_replacement(src, &mut buf, true);
        if unmappable.is_empty() {
            out.extend_from_slice(&buf[..written]);
        }
        src = &src[read..];

        match res {
            EncoderResult::InputEmpty => break,
            EncoderResult::OutputFull => continue,
            EncoderResult::Unmappable(ch) => {
                // Count positions only for diagnostics. Successful encoding never needs to walk the same text.
                let end = text.len() - src.len();
                for consumed in text[diagnostic_offset..end].chars() {
                    if consumed == '\n' {
                        line += 1;
                        col = 1;
                    } else if consumed != '\r' {
                        col += 1;
                    }
                }
                diagnostic_offset = end;
                // GBK in encoding_rs uses GB18030 encoder; enforce strict 2-byte GBK rejection
                // if needed below. Here `encoding_rs` explicitly reports any unmappable char.
                unmappable.push(UnmappableChar { line, col, ch });
                if unmappable.len() >= 12 {
                    break;
                }
            }
        }
    }

    if !unmappable.is_empty() {
        return Err(EncodeError::Unmappable(unmappable));
    }

    // Note: In WHATWG / encoding_rs, `GBK.new_encoder()` produces GB18030 4-byte sequences for
    // non-GBK Unicode scalars (like emoji or CJK Ext-B). Enforce strict 2-byte GBK Gate 1 parity
    // with iconv-lite by rejecting any 4-byte GB18030 sequence when target is specifically "GBK".
    if norm == "GBK" && contains_gb18030_four_byte(&out) {
        let bad = find_gbk_four_byte_chars(text, 12);
        return Err(EncodeError::Unmappable(bad));
    }

    // Verify lossless round-trip on the encoded bytes (strict Gate 1 invariant).
    match decode_strict(&out, norm) {
        Some(rt) if rt == text => Ok(out),
        _ => {
            let bad = find_roundtrip_mismatches(text, norm, 12);
            Err(EncodeError::Unmappable(bad))
        }
    }
}

/// Detect 4-byte GB18030 sequences (`[0x81..=0xFE][0x30..=0x39][0x81..=0xFE][0x30..=0x39]`)
/// which are valid in GB18030 but invalid in strict 2-byte GBK (CP936).
pub(crate) fn contains_gb18030_four_byte(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] < 0x80 {
            i = crate::fast_codec::skip_ascii_from(bytes, i);
            if i >= bytes.len() {
                break;
            }
        }
        let b = bytes[i];
        // 0x80 is single-byte EUR ('€') in GBK/CP936; only 0x81..=0xFE are 2-byte lead bytes.
        if b <= 0x80 {
            i += 1;
        } else if i + 1 < bytes.len() {
            let b2 = bytes[i + 1];
            if (0x30..=0x39).contains(&b2) {
                return true;
            }
            i += 2;
        } else {
            return true;
        }
    }
    false
}

fn find_gbk_four_byte_chars(text: &str, max_items: usize) -> Vec<UnmappableChar> {
    let mut out = Vec::new();
    let mut line = 1usize;
    let mut col = 1usize;
    let mut tmp = [0u8; 8];
    let mut char_buf = [0u8; 4];
    for ch in text.chars() {
        if !ch.is_ascii() {
            let s = ch.encode_utf8(&mut char_buf);
            let mut enc = GBK.new_encoder();
            let (res, _, written) = enc.encode_from_utf8_without_replacement(s, &mut tmp, true);
            if !matches!(res, EncoderResult::InputEmpty) || written > 2 || contains_gb18030_four_byte(&tmp[..written]) {
                out.push(UnmappableChar { line, col, ch });
                if out.len() >= max_items {
                    break;
                }
            }
        }
        if ch == '\n' {
            line += 1;
            col = 1;
        } else if ch != '\r' {
            col += 1;
        }
    }
    out
}

fn find_roundtrip_mismatches(text: &str, norm: &str, max_items: usize) -> Vec<UnmappableChar> {
    let enc = match encoding_rs_for(norm) {
        Some(e) => e,
        None => return vec![],
    };
    let mut out = Vec::new();
    let mut line = 1usize;
    let mut col = 1usize;
    let mut tmp = [0u8; 16];
    let mut char_buf = [0u8; 4];
    for ch in text.chars() {
        if !ch.is_ascii() {
            let s = ch.encode_utf8(&mut char_buf);
            let mut encoder = enc.new_encoder();
            let (res, _, written) = encoder.encode_from_utf8_without_replacement(s, &mut tmp, true);
            let ok = matches!(res, EncoderResult::InputEmpty)
                && decode_strict(&tmp[..written], norm).as_deref() == Some(s);
            if !ok {
                out.push(UnmappableChar { line, col, ch });
                if out.len() >= max_items {
                    break;
                }
            }
        }
        if ch == '\n' {
            line += 1;
            col = 1;
        } else if ch != '\r' {
            col += 1;
        }
    }
    out
}

/// Single-byte round-trip: ISO-8859-1 reproduces every byte; windows-1252 only its defined bytes.
fn single_byte_round_trip(raw: &[u8], norm: &str) -> Option<bool> {
    if !is_single_byte_encoding(norm) {
        return None;
    }
    Some(norm == "ISO-8859-1" || !contains_windows_1252_undefined(raw))
}

/// Fast strict round-trip check backed by verified O(1) LUTs with slow reference fallback.
/// Codecs without an `encoding_rs` encoder (UTF-8, UTF-16) never round-trip here, exactly as before.
pub fn exact_round_trip(raw: &[u8], norm: &str) -> bool {
    if let Some(ok) = single_byte_round_trip(raw, norm) {
        return ok;
    }
    // For GBK the LUT walk rejects every GB18030 4-byte form (digit trail bytes never enter `pair_rt`),
    // so the dedicated pre-scan only runs on the reference path below.
    if let Some(ok) = crate::fast_codec::fast_exact_round_trip(raw, norm) {
        return ok;
    }
    exact_round_trip_slow(raw, norm)
}

pub(crate) fn exact_round_trip_slow(raw: &[u8], norm: &str) -> bool {
    if let Some(ok) = single_byte_round_trip(raw, norm) {
        return ok;
    }
    let Some(enc) = encoding_rs_for(norm) else {
        return false;
    };
    if norm == "GBK" && contains_gb18030_four_byte(raw) {
        return false;
    }
    let decoded = match decode_strict(raw, norm) {
        Some(s) => s,
        None => return false,
    };
    let mut encoder = enc.new_encoder();
    let mut out = Vec::with_capacity(raw.len() + 16);
    let mut src = decoded.as_str();
    let mut buf = [0u8; 4096];
    loop {
        let (res, read, written) = encoder.encode_from_utf8_without_replacement(src, &mut buf, true);
        out.extend_from_slice(&buf[..written]);
        src = &src[read..];
        match res {
            EncoderResult::InputEmpty => break,
            EncoderResult::OutputFull => continue,
            EncoderResult::Unmappable(_) => return false,
        }
    }
    out == raw
}

/// Deterministic in-process byte classifier aligned with `src/encoding/classify.ts`.
const SCRIPT_SAMPLE_BYTES: usize = 8192;
const CONFIDENT_SCORE: f64 = 0.25;
const CONFIDENT_MARGIN: f64 = 0.15;
/// Share of non-ASCII characters that must be kana before a Japanese decode counts as kana-dominant.
const KANA_DOMINANCE: f64 = 0.8;
/// Full-width kana exist only in Japanese codecs, so a kana-dominant decode outweighs any coincidental hanzi score
/// (Big5 reads the JIS kana rows as its most common hanzi rows, up to 3.0).
const FULL_KANA_DOMINANCE_BONUS: f64 = 3.0;
/// Half-width katakana also appear when GBK/Big5 hanzi bytes (rows 0xA1-0xDF) are read as Shift_JIS, so they only
/// tip the balance against top-free "common hanzi" readings (1.0) while staying below one top-frequency hanzi (1.5).
const HALF_KANA_DOMINANCE_BONUS: f64 = 0.75;
const HALF_KANA_MIN_EVIDENCE: usize = 6;

fn family_norm(family: &str) -> Option<&'static str> {
    match family {
        "GB" => Some("GB18030"),
        "BIG5" => Some("Big5"),
        "SJIS" => Some("Shift_JIS"),
        "EUCKR" => Some("EUC-KR"),
        "EUCJP" => Some("EUC-JP"),
        _ => None,
    }
}

#[derive(Default, Debug, PartialEq, Eq)]
struct ScriptProfile {
    han: usize,
    common: usize,
    top: usize,
    jp_kanji: usize,
    /// Hiragana and full-width katakana (U+3040..=U+30FF).
    kana: usize,
    /// Half-width katakana (U+FF66..=U+FF9F), excluding U+FF61..=U+FF65 half-width CJK punctuation.
    half_kana: usize,
    hangul: usize,
    common_hangul: usize,
    fffd: usize,
    other: usize,
}

/// Fold per-class counts into the profile. Each non-ASCII scalar carries exactly one primary class plus
/// its evidence bits, so the tests below mirror the per-character branches one for one.
fn profile_from_histogram(hist: &crate::fast_codec::ClassHistogram) -> ScriptProfile {
    use crate::common_scripts::*;
    let mut p = ScriptProfile::default();
    // Only a couple of dozen classes can occur; empty 16-slot blocks drop out with one vectorized compare.
    for (block, chunk) in hist.chunks_exact(16).enumerate() {
        if chunk.iter().all(|&count| count == 0) {
            continue;
        }
        for (k, &count) in chunk.iter().enumerate() {
            if count == 0 {
                continue;
            }
            let n = count as usize;
            let class = (block * 16 + k) as u16;
            if class == 0 {
                p.other += n;
            } else if class & CLASS_FFFD != 0 {
                p.fffd += n;
                continue;
            }
            if class & CLASS_HAN != 0 {
                p.han += n;
                if class & CLASS_COMMON_HAN != 0 {
                    p.common += n;
                }
                if class & CLASS_TOP_HAN != 0 {
                    p.top += n;
                }
                if class & CLASS_JP_KANJI != 0 {
                    p.jp_kanji += n;
                }
            }
            if class & CLASS_KANA != 0 {
                p.kana += n;
            }
            if class & CLASS_HALF_KANA != 0 {
                p.half_kana += n;
            }
            if class & CLASS_HANGUL != 0 {
                p.hangul += n;
                if class & CLASS_COMMON_HANGUL != 0 {
                    p.common_hangul += n;
                }
            }
        }
    }
    p
}

/// Decode the scoring sample under one codec into a caller-owned buffer reused across codecs. A sample cut
/// at the byte budget may end inside a multi-byte character; the decoder is then told the chunk is not the
/// last one, so a trailing partial sequence is held back instead of failing the decode and dropping the
/// family. Invalid bytes in the interior still reject the codec.
fn decode_sample(enc: &'static Encoding, slice: &[u8], truncated: bool, scratch: &mut String) -> Option<()> {
    let mut decoder = enc.new_decoder_without_bom_handling();
    let cap = decoder.max_utf8_buffer_length_without_replacement(slice.len())?;
    scratch.clear();
    if scratch.capacity() < cap {
        scratch.reserve(cap);
    }
    let (res, _read) = decoder.decode_to_string_without_replacement(slice, scratch, !truncated);
    match res {
        DecoderResult::InputEmpty => Some(()),
        DecoderResult::Malformed(_, _) | DecoderResult::OutputFull => None,
    }
}

/// Score every candidate family by decoding a sample of the first non-ASCII bytes under each, exactly as
/// src/encoding/classify.ts does: common and frequent Han characters for the Chinese families, kana plus
/// common kanji for Japanese, frequency-skewed Hangul for Korean, with minimum evidence for script bonuses.
/// The sample is normally scored straight from its bytes through the per-codec class tables in `fast_codec`;
/// rare sequences those tables do not own fall back to the reference decoder and text-level classification.
pub fn decide_family(sample: &[u8], families: &[&'static str]) -> (Option<&'static str>, bool) {
    use crate::common_scripts;
    use crate::fast_codec::FastScore;
    let start = crate::fast_codec::ascii_run_len(sample);
    let end = sample.len().min(start + SCRIPT_SAMPLE_BYTES);
    let slice = &sample[start..end];
    let truncated = end < sample.len();
    let mut scratch = String::new();
    // Best entry with its runner-up score, equivalent to a stable descending sort of all entries.
    let mut best: Option<(&'static str, f64, bool)> = None;
    let mut second = 0.0f64;
    let mut count = 0usize;
    for &family in families {
        let Some(norm) = family_norm(family) else { continue };
        let Some(enc) = encoding_rs_for(norm) else { continue };
        let p = match crate::fast_codec::fast_score_sample(slice, norm, truncated, crate::fast_codec::should_initialize(norm, sample.len())) {
            Some(FastScore::Scored(hist)) => profile_from_histogram(&hist),
            Some(FastScore::Malformed) => continue,
            Some(FastScore::Fallback) | None => {
                if decode_sample(enc, slice, truncated, &mut scratch).is_none() {
                    continue;
                }
                let lut = common_scripts::bmp_flags();
                let mut hist = [0u32; 512];
                for ch in scratch.chars() {
                    hist[common_scripts::classify_scalar(ch as u32, lut) as usize] += 1;
                }
                profile_from_histogram(&hist)
            }
        };
        let kana_total = p.kana + p.half_kana;
        let non_ascii = (p.han + kana_total + p.hangul + p.fffd + p.other) as f64;
        if non_ascii == 0.0 {
            count += 1;
            record_score(&mut best, &mut second, family, 0.0, false);
            continue;
        }
        let han = p.han.max(1) as f64;
        let kana = kana_total as f64 / non_ascii;
        let hangul = p.hangul as f64 / non_ascii;
        let han_weight = if p.hangul > 0 { 1.0 - hangul } else { 1.0 };
        // Frequency carries twice the weight of commonness: GBK text read as Big5 still looks "common".
        let mut score = han_weight * (p.common as f64 / han + 2.0 * p.top as f64 / han) - 2.0 * p.fffd as f64 / non_ascii;
        let mut has_script_evidence = false;
        let japanese = family == "SJIS" || family == "EUCJP";
        // Script bonuses need enough evidence: a handful of noise syllables can hit the common set by chance.
        if japanese && kana_total >= 4 {
            // Kana rows are shared with GB2312, so the kanji decide: real Japanese kanji are common words.
            score += kana.min(0.5) + p.jp_kanji as f64 / han;
            has_script_evidence = true;
        }
        // Kana-dominant decodes are unambiguous Japanese: Chinese and Korean text never reads as kana under its
        // own codec, and a clean sample cannot be a misread (those always contain U+FFFD).
        if japanese && p.fffd == 0 && kana >= KANA_DOMINANCE {
            if p.kana >= 2 {
                score += FULL_KANA_DOMINANCE_BONUS * p.kana as f64 / non_ascii;
                has_script_evidence = true;
            }
            if p.half_kana >= HALF_KANA_MIN_EVIDENCE {
                score += HALF_KANA_DOMINANCE_BONUS * p.half_kana as f64 / non_ascii;
                has_script_evidence = true;
            }
        }
        if family == "EUCKR" && p.hangul >= 3 {
            let pure = p.common_hangul as f64 / p.hangul as f64;
            score += hangul * if (p.hangul >= 8 && pure >= 0.35) || pure >= 0.5 { 1.5 } else { 0.2 };
            has_script_evidence = true;
        }
        let enough_evidence = has_script_evidence || p.han >= 3;
        count += 1;
        record_score(&mut best, &mut second, family, score, enough_evidence);
    }
    match best {
        Some((family, score, enough))
            if count > 1
                && (enough || (score >= 2.5 && score - second >= 1.5))
                && score >= CONFIDENT_SCORE
                && score - second >= CONFIDENT_MARGIN =>
        {
            (Some(family), true)
        }
        other => (other.map(|(f, _, _)| f), false),
    }
}

/// Keep the best-scoring family and the highest score among the others. Ties keep the earlier family, which
/// is what a stable descending sort of the entries would select.
fn record_score(
    best: &mut Option<(&'static str, f64, bool)>,
    second: &mut f64,
    family: &'static str,
    score: f64,
    enough: bool,
) {
    match *best {
        Some((_, best_score, _)) if best_score >= score => *second = second.max(score),
        Some((_, best_score, _)) => {
            *second = second.max(best_score);
            *best = Some((family, score, enough));
        }
        None => *best = Some((family, score, enough)),
    }
}

/// Stack-allocated codec-name list: `NARROW_CJK_ORDER` plus at most one preferred encoding.
struct CodecList {
    items: [&'static str; NARROW_CJK_ORDER.len() + 1],
    len: usize,
}

impl CodecList {
    fn new() -> Self {
        CodecList { items: [""; NARROW_CJK_ORDER.len() + 1], len: 0 }
    }

    fn as_slice(&self) -> &[&'static str] {
        &self.items[..self.len]
    }

    fn contains(&self, c: &'static str) -> bool {
        self.as_slice().contains(&c)
    }

    fn push(&mut self, c: &'static str) {
        self.items[self.len] = c;
        self.len += 1;
    }

    /// Reorder candidates so the chosen family comes first; stable, so narrowest-first order holds inside it.
    fn prefer_family(&mut self, family: &str) {
        let mut items = [""; NARROW_CJK_ORDER.len() + 1];
        let mut len = 0;
        for &c in self.as_slice() {
            if family_of(c) == family {
                items[len] = c;
                len += 1;
            }
        }
        for &c in self.as_slice() {
            if family_of(c) != family {
                items[len] = c;
                len += 1;
            }
        }
        self.items = items;
    }
}

/// Verdict for bytes whose declared or forced `sourceEncoding` decides the codec without byte evidence
/// (`configVerdict` in `src/encoding/classify.ts`).
fn config_verdict(norm: &str) -> Verdict {
    Verdict {
        kind: FileKind::Config,
        encoding: norm.into(),
        bom: false,
        candidates: vec![norm.into()],
        cross_family_ambiguous: false,
    }
}

/// UTF-16 BOM present: strict body validation decides between the UTF-16 verdict and `Unknown` (odd length or
/// unpaired surrogate), never `Binary` — matching `quickKind` in classify.ts.
fn utf16_bom_verdict(raw: &[u8], little_endian: bool) -> Verdict {
    let (kind, enc): (FileKind, &str) = if little_endian { (FileKind::Utf16le, "UTF-16LE") } else { (FileKind::Utf16be, "UTF-16BE") };
    if utf16_body_valid(raw, little_endian) {
        return Verdict { kind, encoding: enc.into(), bom: true, candidates: vec![enc.into()], cross_family_ambiguous: false };
    }
    Verdict { kind: FileKind::Unknown, encoding: "UNKNOWN".into(), bom: true, candidates: vec![], cross_family_ambiguous: false }
}

/// Classify with a declared source encoding; `force` is off (the classifier alone decides).
pub fn classify_bytes(raw: &[u8], preferred_legacy: Option<&str>, prefer_legacy_over_utf8: bool) -> Verdict {
    classify_bytes_with_policy(raw, preferred_legacy, prefer_legacy_over_utf8, false)
}

/// Classify bytes under a declared `preferred_legacy` source encoding and the `force` flag of `.enpin.json`.
/// Order mirrors `classifyUncached` in `src/encoding/classify.ts`: empty -> image -> BOM -> NUL probe -> force
/// -> ASCII -> strict UTF-8 (optional legacy tie-break) -> declared single-byte codec -> CJK candidates.
/// A forced encoding wins over everything except BOM, image and NUL verdicts; a declared single-byte codec
/// (ISO-8859-1, windows-1252) is never auto-detected, so it only applies once the bytes are neither ASCII nor UTF-8.
pub fn classify_bytes_with_policy(
    raw: &[u8],
    preferred_legacy: Option<&str>,
    prefer_legacy_over_utf8: bool,
    force: bool,
) -> Verdict {
    if raw.is_empty() {
        return Verdict {
            kind: FileKind::Ascii,
            encoding: "UTF-8".into(),
            bom: false,
            candidates: vec!["UTF-8".into()],
            cross_family_ambiguous: false,
        };
    }

    if is_image_header(raw) {
        return Verdict {
            kind: FileKind::Binary,
            encoding: "BINARY".into(),
            bom: false,
            candidates: vec![],
            cross_family_ambiguous: false,
        };
    }

    // 1. Explicit BOM checks (stand even under force)
    if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        if std::str::from_utf8(&raw[3..]).is_ok() && !contains_nul(&raw[3..]) {
            return Verdict {
                kind: FileKind::Utf8Bom,
                encoding: "UTF-8".into(),
                bom: true,
                candidates: vec!["UTF-8".into()],
                cross_family_ambiguous: false,
            };
        }
        return Verdict {
            kind: FileKind::Unknown,
            encoding: "UNKNOWN".into(),
            bom: true,
            candidates: vec![],
            cross_family_ambiguous: false,
        };
    }
    // A UTF-32LE signature (FF FE 00 00) is binary, not a UTF-16LE BOM.
    if raw.starts_with(&[0xFF, 0xFE]) && !(raw.len() >= 4 && raw[2] == 0x00 && raw[3] == 0x00) {
        return utf16_bom_verdict(raw, true);
    }
    if raw.starts_with(&[0xFE, 0xFF]) {
        return utf16_bom_verdict(raw, false);
    }

    // 2. NUL byte within the probe window => binary (BOM-less UTF-16 is not auto-guessed unless explicit)
    if contains_nul_in_probe(raw) {
        return Verdict {
            kind: FileKind::Binary,
            encoding: "BINARY".into(),
            bom: false,
            candidates: vec![],
            cross_family_ambiguous: false,
        };
    }

    let pref_norm = preferred_legacy.and_then(|p| normalize_encoding(p).ok());

    // 3. A forced declared encoding decides outright, like `cfg.force` in classify.ts.
    if force {
        if let Some(pref) = pref_norm {
            return config_verdict(pref);
        }
    }

    // 4. Pure ASCII fast path
    if raw.is_ascii() {
        return Verdict {
            kind: FileKind::Ascii,
            encoding: "UTF-8".into(),
            bom: false,
            candidates: vec!["UTF-8".into()],
            cross_family_ambiguous: false,
        };
    }

    // 5. Strict UTF-8; optional prefer_legacy_over_utf8 tie-break for multi-byte CJK declared encodings
    let valid_utf8 = std::str::from_utf8(raw).is_ok();
    if valid_utf8 && !prefer_legacy_over_utf8 {
        return Verdict {
            kind: FileKind::Utf8,
            encoding: "UTF-8".into(),
            bom: false,
            candidates: vec!["UTF-8".into()],
            cross_family_ambiguous: false,
        };
    }
    if valid_utf8 && prefer_legacy_over_utf8 {
        if let Some(pref) = pref_norm {
            if pref != "UTF-8" && !is_single_byte_encoding(pref) && exact_round_trip(raw, pref) {
                return Verdict {
                    kind: FileKind::Cjk,
                    encoding: pref.into(),
                    bom: false,
                    candidates: vec![pref.into(), "UTF-8".into()],
                    cross_family_ambiguous: false,
                };
            }
        }
        return Verdict {
            kind: FileKind::Utf8,
            encoding: "UTF-8".into(),
            bom: false,
            candidates: vec!["UTF-8".into()],
            cross_family_ambiguous: false,
        };
    }

    // 6. A declared single-byte codec is never a candidate; the declaration decides (`configVerdict(..., "undecidable")`).
    if let Some(pref) = pref_norm {
        if is_single_byte_encoding(pref) {
            return config_verdict(pref);
        }
    }

    // 7. Legacy CJK candidate testing (narrowest-first, preferring configured legacy encoding if provided)
    let mut order = CodecList::new();
    if let Some(pref) = pref_norm {
        if encoding_rs_for(pref).is_some() {
            order.push(pref);
        }
    }
    for &c in NARROW_CJK_ORDER {
        if !order.contains(c) {
            order.push(c);
        }
    }

    // Without a declared preference, the decoded sample chooses the family before the round-trip loop;
    // a thin margin marks the bytes ambiguous instead of guessing (the TS core does the same).
    let mut decided_family: Option<&'static str> = None;
    let mut thin_evidence = false;
    if pref_norm.is_none() {
        let mut families = CodecList::new();
        for &c in order.as_slice() {
            let fam = family_of(c);
            if !families.contains(fam) {
                families.push(fam);
            }
        }
        if families.len > 1 {
            let (family, confident) = decide_family(raw, families.as_slice());
            if confident {
                if let Some(f) = family {
                    decided_family = Some(f);
                    order.prefer_family(f);
                }
            } else {
                thin_evidence = true;
            }
        }
    }

    let mut matched: Vec<String> = Vec::new();
    let mut pass_families: Vec<&'static str> = Vec::new();
    // Only scan all 6 codecs when evidence is thin; once a confident family passes full round-trip, stop in 1 pass!
    // If the chosen family fails full round-trip, automatically widen to `scan_all` for exact narrowed re-scoring.
    let mut scan_all = pref_norm.is_none() && thin_evidence;
    for &cand in order.as_slice() {
        if exact_round_trip(raw, cand) {
            let fam = family_of(cand);
            if !scan_all && pref_norm.is_none() && decided_family.is_some() && decided_family != Some(fam) {
                scan_all = true;
            }
            matched.push(cand.to_string());
            if !pass_families.contains(&fam) {
                pass_families.push(fam);
            }
            if pref_norm == Some(cand) {
                break;
            }
            if !scan_all {
                break;
            }
        }
    }

    if matched.is_empty() {
        return Verdict {
            kind: FileKind::Unknown,
            encoding: "UNKNOWN".into(),
            bom: false,
            candidates: vec![],
            cross_family_ambiguous: false,
        };
    }

    let mut cross_family_ambiguous = thin_evidence && pref_norm.is_none();
    if let Some(df) = decided_family {
        if !pass_families.contains(&df) {
            cross_family_ambiguous = true;
        }
    }
    if scan_all && cross_family_ambiguous {
        if pass_families.len() <= 1 {
            // Only a single encoding family round-tripped losslessly; impossible families cannot cause ambiguity.
            cross_family_ambiguous = false;
        } else {
            // Re-score strictly among families that actually passed lossless round-trip.
            let (narrowed_fam, narrowed_conf) = decide_family(raw, &pass_families);
            if narrowed_conf {
                if let Some(f) = narrowed_fam {
                    cross_family_ambiguous = false;
                    let (chosen_part, rest_part): (Vec<String>, Vec<String>) =
                        matched.into_iter().partition(|c| family_of(c) == f);
                    matched = chosen_part.into_iter().chain(rest_part).collect();
                }
            }
        }
    }

    let chosen = matched[0].clone();
    Verdict {
        kind: FileKind::Cjk,
        encoding: chosen,
        bom: false,
        candidates: matched,
        cross_family_ambiguous,
    }
}

/// Character-aware line-ending detection (works identically across UTF-8, DBCS, and UTF-16LE/BE).
pub fn detect_line_ending(raw: &[u8], norm_enc: &str) -> LineEndingKind {
    if norm_enc == "UTF-16LE" || norm_enc == "UTF-16BE" {
        let le = norm_enc == "UTF-16LE";
        let start = leading_bom_len(raw, norm_enc);
        let body = &raw[start..];
        let mut crlf = 0usize;
        let mut lf = 0usize;
        let mut prev_cr = false;
        for chunk in body.chunks_exact(2) {
            let u = if le {
                u16::from_le_bytes([chunk[0], chunk[1]])
            } else {
                u16::from_be_bytes([chunk[0], chunk[1]])
            };
            if u == 0x000A {
                if prev_cr { crlf += 1; } else { lf += 1; }
                prev_cr = false;
            } else {
                prev_cr = u == 0x000D;
            }
        }
        return match (crlf > 0, lf > 0) {
            (false, false) => LineEndingKind::NONE,
            (true, false) => LineEndingKind::CRLF,
            (false, true) => LineEndingKind::LF,
            (true, true) => LineEndingKind::MIXED,
        };
    }

    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'\n', &raw[pos..]) {
        let idx = pos + rel;
        if idx > 0 && raw[idx - 1] == b'\r' {
            crlf += 1;
        } else {
            lf += 1;
        }
        pos = idx + 1;
        if crlf > 0 && lf > 0 {
            return LineEndingKind::MIXED;
        }
    }
    match (crlf > 0, lf > 0) {
        (false, false) => LineEndingKind::NONE,
        (true, false) => LineEndingKind::CRLF,
        (false, true) => LineEndingKind::LF,
        (true, true) => LineEndingKind::MIXED,
    }
}

/// Zero-copy line-ending normalization returning `Cow::Borrowed` when `text` already matches `style`.
pub fn restore_line_endings_cow(text: &str, style: LineEndingKind) -> std::borrow::Cow<'_, str> {
    use std::borrow::Cow;
    match style {
        LineEndingKind::CRLF => {
            let bytes = text.as_bytes();
            let mut bare_lf = false;
            for idx in memchr::memchr_iter(b'\n', bytes) {
                if idx == 0 || bytes[idx - 1] != b'\r' {
                    bare_lf = true;
                    break;
                }
            }
            if !bare_lf {
                return Cow::Borrowed(text);
            }
            // One extra byte per bare LF: a 1/8 headroom covers lines of eight bytes or longer without the
            // mid-copy reallocation a tight `+64` caused; denser text still grows amortized like before.
            let mut out = String::with_capacity(text.len() + text.len() / 8 + 64);
            let mut last = 0usize;
            for idx in memchr::memchr_iter(b'\n', bytes) {
                if idx == 0 || bytes[idx - 1] != b'\r' {
                    out.push_str(&text[last..idx]);
                    out.push_str("\r\n");
                    last = idx + 1;
                }
            }
            out.push_str(&text[last..]);
            Cow::Owned(out)
        }
        LineEndingKind::LF => {
            let bytes = text.as_bytes();
            let mut out: Option<String> = None;
            // `last` is the start of the segment not yet copied.
            let mut last = 0usize;
            let mut pos = 0usize;
            while let Some(rel) = memchr::memchr(b'\n', &bytes[pos..]) {
                let idx = pos + rel;
                pos = idx + 1;
                if idx == 0 || bytes[idx - 1] != b'\r' {
                    // Bare LF is kept verbatim; it is copied with the next segment.
                    continue;
                }
                // Every "\r" run before this "\n" is one line break, like /\r+\n/ -> "\n" in line-endings.ts;
                // stripping only the adjacent "\r" would leave "a\r\n" (MIXED) out of "a\r\r\n".
                let out = out.get_or_insert_with(|| String::with_capacity(text.len()));
                let mut run = idx;
                while run > last && bytes[run - 1] == b'\r' {
                    run -= 1;
                }
                out.push_str(&text[last..run]);
                out.push('\n');
                last = idx + 1;
            }
            match out {
                None => Cow::Borrowed(text),
                Some(mut out) => {
                    out.push_str(&text[last..]);
                    Cow::Owned(out)
                }
            }
        }
        LineEndingKind::NONE | LineEndingKind::MIXED => Cow::Borrowed(text),
    }
}

pub fn restore_line_endings(text: &str, style: LineEndingKind) -> String {
    restore_line_endings_cow(text, style).into_owned()
}

pub fn dominant_line_ending(raw: &[u8], norm_enc: &str) -> LineEndingKind {
    if let Some(text) = decode_strict(raw, norm_enc) {
        let mut crlf = 0usize;
        let mut lf = 0usize;
        let b = text.as_bytes();
        for i in memchr::memchr_iter(b'\n', b) {
            if i > 0 && b[i - 1] == b'\r' {
                crlf += 1;
            } else {
                lf += 1;
            }
        }
        if crlf >= lf && crlf > 0 { LineEndingKind::CRLF } else { LineEndingKind::LF }
    } else {
        LineEndingKind::LF
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gbk_and_gb18030_strict_roundtrip_and_gate1() {
        let text = "// 电机位置环参数\r\nint Motor_PosLoop(void) { return 0; }\r\n";
        let gbk = encode_strict(text, "GBK", false).unwrap();
        assert_eq!(decode_strict(&gbk, "GBK").unwrap(), text);
        let v = classify_bytes(&gbk, None, false);
        assert_eq!(v.kind, FileKind::Cjk);
        assert_eq!(v.encoding, "GBK");
        assert_eq!(detect_line_ending(&gbk, "GBK"), LineEndingKind::CRLF);

        // Emoji MUST be rejected by strict GBK Gate 1 (never HTML-entity or silent 4-byte GB18030).
        let emoji_err = encode_strict("// rocket 🚀\n", "GBK", false);
        assert!(matches!(emoji_err, Err(EncodeError::Unmappable(_))));

        // Same emoji succeeds in strict GB18030 and round-trips losslessly.
        let gb18030 = encode_strict("// rocket 🚀\n", "GB18030", false).unwrap();
        assert_eq!(decode_strict(&gb18030, "GB18030").unwrap(), "// rocket 🚀\n");

        // Single-byte 0x80 ('€') in GBK is valid even before digits or multi-byte Han characters.
        let eur = encode_strict("€1中€", "GBK", false).unwrap();
        assert_eq!(eur, vec![0x80, b'1', 0xD6, 0xD0, 0x80]);
        assert!(exact_round_trip(&eur, "GBK"));
        assert!(exact_round_trip_slow(&eur, "GBK"));
    }

    #[test]
    fn utf16le_and_utf16be_strict_roundtrip() {
        let text = "// 伺服参数 🚀\r\nint x = 1;\r\n";
        for (enc, kind) in [("UTF-16LE", FileKind::Utf16le), ("UTF-16BE", FileKind::Utf16be)] {
            let bytes = encode_strict(text, enc, true).unwrap();
            let v = classify_bytes(&bytes, None, false);
            assert_eq!(v.kind, kind);
            assert_eq!(v.encoding, enc);
            assert!(v.bom);
            assert_eq!(decode_strict(&bytes, enc).unwrap(), text);
            assert_eq!(detect_line_ending(&bytes, enc), LineEndingKind::CRLF);
        }
    }

    #[test]
    fn family_scoring_survives_a_sample_cut_inside_a_multibyte_character() {
        // Each line is 25 bytes: "/* " + nine 2-byte characters + " */\n". Scoring starts at the first non-ASCII byte
        // (line 1 offset 3), so byte 8192 of the sample lands on the lead byte of the ninth character of a later
        // line. Strict decoding of that cut used to fail for every 2-byte family, dropping them all and leaving
        // "GBK + cross-family ambiguous" for files whose real codec round-trips losslessly.
        let cases = [
            ("Big5", "/* 這是一個測試程式， */\n"),
            ("GBK", "/* 这是一个测试程序， */\n"),
            ("Shift_JIS", "/* これはテストです。 */\n"),
            ("EUC-JP", "/* これはテストです。 */\n"),
            ("EUC-KR", "/* 이것은테스트입니다 */\n"),
        ];
        for (enc, line) in cases {
            let line_bytes = encode_strict(line, enc, false).unwrap();
            assert_eq!(line_bytes.len(), 25, "{enc}: line length is part of the reproduction");
            let raw = line_bytes.repeat(400);
            let start = raw.iter().position(|&b| b >= 0x80).unwrap();
            let cut = start + SCRIPT_SAMPLE_BYTES;
            // Precondition: the cut splits one character and one byte back is a clean boundary.
            assert!(decode_strict(&raw[start..cut], enc).is_none(), "{enc}: the cut must split a character");
            assert!(decode_strict(&raw[start..cut - 1], enc).is_some(), "{enc}: one byte back must decode");
            assert!(decode_strict(&raw[start..cut - 2], enc).is_none(), "{enc}: two bytes back splits the previous character");
            let v = classify_bytes(&raw, None, false);
            assert_eq!(v.kind, FileKind::Cjk, "{enc}");
            assert_eq!(v.encoding, enc, "{enc}");
            assert!(!v.cross_family_ambiguous, "{enc}: a decodable family must not be dropped by the cut");
            assert_eq!(v.candidates[0], enc, "{enc}");
        }
    }

    #[test]
    fn single_byte_codecs_follow_the_declared_or_forced_source_encoding() {
        // "Größe café\r\n" in ISO-8859-1: ö = 0xF6, ß = 0xDF, é = 0xE9.
        let latin1: Vec<u8> = vec![0x47, 0x72, 0xF6, 0xDF, 0x65, 0x20, 0x63, 0x61, 0x66, 0xE9, 0x0D, 0x0A];
        let text = "Größe café\r\n";
        // Without a declaration the bytes are neither UTF-8 nor any CJK codec.
        assert_eq!(classify_bytes(&latin1, None, false).kind, FileKind::Unknown);
        for label in ["ISO-8859-1", "iso_8859_1", "Latin1", "latin-1", "cp819"] {
            assert_eq!(normalize_encoding(label).unwrap(), "ISO-8859-1", "{label}");
            let v = classify_bytes(&latin1, Some(label), false);
            assert_eq!(v.kind, FileKind::Config, "{label}");
            assert_eq!(v.encoding, "ISO-8859-1", "{label}");
            assert_eq!(v.candidates, vec!["ISO-8859".to_string() + "-1"], "{label}");
            assert!(!v.bom && !v.cross_family_ambiguous, "{label}");
        }
        for label in ["windows-1252", "CP1252", "Windows1252"] {
            assert_eq!(normalize_encoding(label).unwrap(), "windows-1252", "{label}");
        }
        assert!(normalize_encoding("ISO-8859-2").is_err());

        // Decoding and encoding are exact; characters outside the codec are Gate 1 failures.
        assert_eq!(decode_strict(&latin1, "ISO-8859-1").as_deref(), Some(text));
        assert_eq!(encode_strict(text, "ISO-8859-1", false).unwrap(), latin1);
        assert_eq!(encode_strict(text, "latin1", true).unwrap(), latin1, "single-byte codecs carry no BOM");
        let err = encode_strict("Größe €\r\n", "ISO-8859-1", false).unwrap_err();
        assert!(matches!(&err, EncodeError::Unmappable(items) if items[0].ch == '€' && items[0].line == 1 && items[0].col == 7), "{err}");
        assert!(matches!(encode_strict("a\0b", "ISO-8859-1", false), Err(EncodeError::ContainsNul)));
        assert!(exact_round_trip(&latin1, "ISO-8859-1"));
        assert!(exact_round_trip(&[0x00, 0x80, 0xFF], "ISO-8859-1"));
        assert_eq!(decode_strict(&[0x80, 0x81, 0x9D, 0xFE], "ISO-8859-1").as_deref(), Some("\u{80}\u{81}\u{9D}\u{FE}"));

        // windows-1252 follows the WHATWG table; its five undefined bytes surface as U+FFFD and never round-trip.
        let cp1252: Vec<u8> = vec![0x80, 0x93, 0x94, 0x93, 0xE9];
        assert_eq!(decode_strict(&cp1252, "windows-1252").as_deref(), Some("€“”“é"));
        assert_eq!(encode_strict("€“”“é", "windows-1252", false).unwrap(), cp1252);
        assert!(exact_round_trip(&cp1252, "windows-1252"));
        assert!(exact_round_trip_slow(&cp1252, "windows-1252"));
        assert_eq!(decode_strict(&[0x93, 0x81], "windows-1252").as_deref(), Some("\u{201C}\u{FFFD}"));
        assert!(!exact_round_trip(&[0x93, 0x81], "windows-1252"));
        assert!(!exact_round_trip_slow(&[0x93, 0x81], "windows-1252"));
        // Latin-1 bytes in 0x80..=0x9F are C1 controls in ISO-8859-1 but punctuation in windows-1252.
        assert_eq!(decode_strict(&[0x93], "ISO-8859-1").as_deref(), Some("\u{93}"));
        assert!(matches!(encode_strict("\u{93}", "windows-1252", false), Err(EncodeError::Unmappable(_))));
        let v = classify_bytes(&cp1252, Some("cp1252"), false);
        assert_eq!((v.kind, v.encoding.as_str()), (FileKind::Config, "windows-1252"));

        // force: true wins over ASCII and UTF-8 verdicts, exactly like classify.ts, but never over BOM or NUL.
        let forced = classify_bytes_with_policy(&latin1, Some("latin1"), false, true);
        assert_eq!((forced.kind, forced.encoding.as_str()), (FileKind::Config, "ISO-8859-1"));
        let ascii = b"plain ascii\r\n";
        assert_eq!(classify_bytes(ascii, Some("ISO-8859-1"), false).kind, FileKind::Ascii);
        let v = classify_bytes_with_policy(ascii, Some("ISO-8859-1"), false, true);
        assert_eq!((v.kind, v.encoding.as_str()), (FileKind::Config, "ISO-8859-1"));
        let utf8 = "Größe café\r\n".as_bytes();
        assert_eq!(classify_bytes(utf8, Some("ISO-8859-1"), false).kind, FileKind::Utf8);
        let v = classify_bytes_with_policy(utf8, Some("ISO-8859-1"), true, true);
        assert_eq!((v.kind, v.encoding.as_str()), (FileKind::Config, "ISO-8859-1"));
        // A declared single-byte codec never enters the prefer-legacy tie-break either.
        assert_eq!(classify_bytes(utf8, Some("ISO-8859-1"), true).kind, FileKind::Utf8);
        assert_eq!(classify_bytes_with_policy(&[0xEF, 0xBB, 0xBF, 0x61], Some("ISO-8859-1"), false, true).kind, FileKind::Utf8Bom);
        assert_eq!(classify_bytes_with_policy(&[0x00, 0x41], Some("ISO-8859-1"), false, true).kind, FileKind::Binary);
        // An unsupported forced label leaves classification untouched.
        assert_eq!(classify_bytes_with_policy(&latin1, Some("ISO-8859-2"), false, true).kind, FileKind::Unknown);
        assert_eq!(classify_bytes_with_policy(&latin1, None, false, true).kind, FileKind::Unknown);

        // `.enpin.json` policy wiring: the resolved rule carries the normalized label and the force flag.
        let cfg = crate::config::CharsetConfig {
            source_encoding: Some("ISO-8859-1".into()),
            force: Some(true),
            ..Default::default()
        };
        let rule = crate::config::resolve_file_rule(std::path::Path::new("/w/readme.txt"), std::path::Path::new("/w"), &cfg);
        assert_eq!(rule.source_encoding.as_deref(), Some("ISO-8859-1"));
        assert_eq!(rule.write_encoding.as_deref(), Some("ISO-8859-1"));
        assert!(rule.force);
        let v = classify_bytes_with_policy(&latin1, rule.source_encoding.as_deref(), false, rule.force);
        assert_eq!(decode_strict(&latin1, &v.encoding).as_deref(), Some(text));
    }

    #[test]
    fn nul_probe_covers_the_first_8192_bytes_and_bad_utf16_bom_bodies_are_unknown() {
        // NUL inside the window => binary, at the window edge included; one byte past it => text.
        assert_eq!(classify_bytes(b"a\0b", None, false).kind, FileKind::Binary);
        let mut window: Vec<u8> = vec![b'x'; NUL_PROBE_LIMIT - 1];
        window.push(0);
        assert_eq!(classify_bytes(&window, None, false).kind, FileKind::Binary);
        window[NUL_PROBE_LIMIT - 1] = b'x';
        window.push(0);
        assert_eq!(classify_bytes(&window, None, false).kind, FileKind::Ascii);
        assert!(contains_nul(&window) && !contains_nul_in_probe(&window));
        let mut padded = vec![b'/'; NUL_PROBE_LIMIT];
        padded.extend_from_slice(&encode_strict("// 电机\r\n", "GBK", false).unwrap());
        padded.push(0);
        let v = classify_bytes(&padded, None, false);
        assert_eq!((v.kind, v.encoding.as_str()), (FileKind::Cjk, "GBK"), "a NUL past the window must not flip a text verdict");

        // UTF-16 BOM with an odd body or an unpaired surrogate is Unknown (BOM kept), never Binary.
        for raw in [
            vec![0xFF, 0xFE, 0x61, 0x00, 0x00],
            vec![0xFF, 0xFE, 0x00, 0xD8],
            vec![0xFF, 0xFE, 0x00, 0xDC],
            vec![0xFF, 0xFE, 0x3D, 0xD8, 0x00],
            vec![0xFE, 0xFF, 0xD8, 0x00],
            vec![0xFE, 0xFF, 0xDC, 0x00],
        ] {
            let v = classify_bytes(&raw, None, false);
            assert_eq!(v.kind, FileKind::Unknown, "{raw:02X?}");
            assert_eq!(v.encoding, "UNKNOWN");
            assert!(v.bom, "{raw:02X?}");
            assert!(v.candidates.is_empty());
        }
        assert_eq!(classify_bytes(&[0xFF, 0xFE, 0x3D, 0xD8, 0x00, 0xDE], None, false).kind, FileKind::Utf16le);
        assert_eq!(classify_bytes(&[0xFF, 0xFE], None, false).kind, FileKind::Utf16le);
        assert_eq!(classify_bytes(&[0xFE, 0xFF, 0x00, 0x61], None, false).kind, FileKind::Utf16be);
        // UTF-32 signatures and force do not bypass the guard.
        assert_eq!(classify_bytes(&[0xFF, 0xFE, 0x00, 0x00, 0x07, 0x68, 0x00, 0x00], None, false).kind, FileKind::Binary);
        assert_eq!(classify_bytes(&[0x00, 0x00, 0xFE, 0xFF], None, false).kind, FileKind::Binary);
        assert_eq!(classify_bytes_with_policy(&[0xFF, 0xFE, 0x00, 0xD8], Some("UTF-16LE"), false, true).kind, FileKind::Unknown);
    }

    #[test]
    fn kana_only_japanese_samples_are_not_read_as_chinese() {
        // Big5 reads the JIS katakana rows (0xA5) as its most common hanzi row and GBK/Big5/EUC-JP read
        // half-width katakana bytes as common hanzi, so short kana comments used to lose or end up ambiguous.
        let japanese = [
            ("EUC-JP", "// アイウエ\r\nint a = 1;\r\n"),
            ("EUC-JP", "// テスト\r\nint a = 1;\r\n"),
            ("EUC-JP", "// ナニヌネノ\r\nint a = 1;\r\n"),
            ("EUC-JP", "// あいうえおかきくけこ\r\nint a = 1;\r\n"),
            ("Shift_JIS", "// ｱｲｳｴｵｶ\r\nint a = 1;\r\n"),
            ("Shift_JIS", "// ﾃﾞｰﾀﾍﾞｰｽ\r\nint a = 1;\r\n"),
            ("Shift_JIS", "// カタカナ\r\nint a = 1;\r\n"),
            ("Shift_JIS", "// テストです\r\n"),
            ("Shift_JIS", "// ひらがなです\r\nint a = 1;\r\n"),
        ];
        for (enc, text) in japanese {
            let raw = encode_strict(text, enc, false).unwrap();
            let v = classify_bytes(&raw, None, false);
            assert_eq!(v.kind, FileKind::Cjk, "{enc} {text}");
            assert_eq!(v.encoding, enc, "{enc} {text}");
            assert_eq!(v.candidates[0], enc, "{enc} {text}");
            assert!(!v.cross_family_ambiguous, "{enc} {text}");
            assert_eq!(decode_strict(&raw, &v.encoding).as_deref(), Some(text));
            let (family, confident) = decide_family(&raw, &["GB", "BIG5", "SJIS", "EUCKR", "EUCJP"]);
            assert_eq!(family, Some(family_of(enc)), "{enc} {text}");
            assert!(confident, "{enc} {text}");
        }
        // Chinese and Korean text keeps its family, including GBK that itself carries Japanese kana.
        let controls = [
            ("GBK", "// 这是一个测试程序，用来验证编码判定是否正确\r\nint main(void) { return 0; }\r\n"),
            ("GBK", "// 电机位置环参数\r\nint Motor_PosLoop(void) { return 0; }\r\n"),
            ("GBK", "// 告警阈值=85.5，超过即触发短信\r\n"),
            ("GBK", "// 日本語のコメントを含む GBK 文件\r\nint main(void) { return 0; }\r\n"),
            ("Big5", "// 這是一個測試程式，用來驗證編碼判定是否正確\r\nint main(void) { return 0; }\r\n"),
            ("Big5", "// 唔該幫我檢查一下呢個程式嘅編碼係唔係正確\r\nint a = 1;\r\n"),
            ("Big5", "// 設備名稱=溫控器A\r\n"),
            ("EUC-KR", "// 이것은 테스트 프로그램입니다. 인코딩 판정을 확인합니다\r\nint main(void) { return 0; }\r\n"),
            ("EUC-KR", "// 한국어 텍스트 파일입니다\r\nint a = 1;\r\n"),
        ];
        for (enc, text) in controls {
            let raw = encode_strict(text, enc, false).unwrap();
            let v = classify_bytes(&raw, None, false);
            assert_eq!(family_of(&v.encoding), family_of(enc), "{enc} {text}: chose {}", v.encoding);
            assert!(!v.cross_family_ambiguous, "{enc} {text}");
            assert_eq!(decode_strict(&raw, &v.encoding).as_deref(), Some(text), "{enc} {text}");
        }
        // Full-width punctuation in Big5 (0xA1xx) decodes as half-width `｡` (U+FF61) in Shift_JIS; it must stay ambiguous.
        let punct = encode_strict("！？「」（），。：； token\r\n", "Big5", false).unwrap();
        assert!(classify_bytes(&punct, None, false).cross_family_ambiguous);
    }

    #[test]
    fn lf_restore_strips_every_cr_of_a_crlf_run() {
        use std::borrow::Cow;
        assert_eq!(restore_line_endings("a\r\r\nb\r\n", LineEndingKind::LF), "a\nb\n");
        assert_eq!(restore_line_endings("a\r\r\nb\n", LineEndingKind::LF), "a\nb\n");
        assert_eq!(restore_line_endings("\r\r\n", LineEndingKind::LF), "\n");
        assert_eq!(restore_line_endings("a\n\r\r\nb\r\n\n", LineEndingKind::LF), "a\n\nb\n\n");
        assert_eq!(restore_line_endings("x\ry\r\n", LineEndingKind::LF), "x\ry\n");
        assert_eq!(restore_line_endings("plain\r\ntext", LineEndingKind::LF), "plain\ntext");
        assert_eq!(restore_line_endings_cow("plain\n", LineEndingKind::LF), Cow::Borrowed("plain\n"));
        assert_eq!(restore_line_endings_cow("lone\r", LineEndingKind::LF), Cow::Borrowed("lone\r"));
        let restored = restore_line_endings("a\r\r\nb\r\n", LineEndingKind::LF);
        assert_eq!(detect_line_ending(restored.as_bytes(), "UTF-8"), LineEndingKind::LF, "restored LF text must not detect as MIXED");
        // CRLF restoration mirrors /\r\n/ -> \n/ -> \r\n/: lone CR runs are kept, bare LFs become CRLF.
        assert_eq!(restore_line_endings("a\r\r\nb\n", LineEndingKind::CRLF), "a\r\r\nb\r\n");
        assert_eq!(restore_line_endings("a\n", LineEndingKind::CRLF), "a\r\n");
        assert_eq!(restore_line_endings_cow("a\r\n", LineEndingKind::CRLF), Cow::Borrowed("a\r\n"));
        assert_eq!(restore_line_endings("a\r\r\nb\r\n", LineEndingKind::MIXED), "a\r\r\nb\r\n");
    }

    // -----------------------------------------------------------------------------------------------------------
    // Differential tests for the optimized paths: each is compared against the straightforward reference
    // implementation it replaced, over exhaustive small inputs and seeded random streams.
    // -----------------------------------------------------------------------------------------------------------

    struct Xorshift64(u64);

    impl Xorshift64 {
        fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
        fn chance(&mut self, p: f64) -> bool {
            ((self.next() >> 11) as f64 / (1u64 << 53) as f64) < p
        }
    }

    const FAMILY_CODECS: [&str; 6] = ["GBK", "GB18030", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP"];

    const SAMPLE_TEXTS: [(&str, &str); 6] = [
        ("GBK", "// 电机位置环参数，用来验证编码判定是否正确\r\nint main(void) { return 0; }\r\n"),
        ("GB18030", "// 测试 🚀 𠮷 与常用汉字\r\n"),
        ("Big5", "// 這是一個測試程式，用來驗證編碼判定是否正確\r\nint a = 1;\r\n"),
        ("Shift_JIS", "// テストｱｲｳｴｵ です カタカナ ひらがな\r\n"),
        ("EUC-KR", "// 이것은 테스트 프로그램입니다\r\n"),
        ("EUC-JP", "// テストです ①㈱\r\n"),
    ];

    fn random_streams(rng: &mut Xorshift64) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        for (enc, text) in SAMPLE_TEXTS {
            let bytes = encode_strict(text, enc, false).unwrap();
            let mut big = bytes.clone();
            while big.len() < 9000 {
                big.extend_from_slice(&bytes);
            }
            out.push(big.clone());
            for _ in 0..150 {
                let mut v = big[..rng.below(9000) + 1].to_vec();
                for _ in 0..rng.below(6) {
                    if !v.is_empty() {
                        let pos = rng.below(v.len());
                        v[pos] = (rng.next() >> 8) as u8;
                    }
                }
                out.push(v);
            }
            for _ in 0..60 {
                out.push(big[..rng.below(9000)].to_vec());
            }
        }
        out
    }

    /// Per-character profile exactly as `decide_family` computed it before the byte-level class tables.
    fn chars_profile_reference(text: &str) -> ScriptProfile {
        use crate::common_scripts;
        let lut = common_scripts::bmp_flags();
        let mut p = ScriptProfile::default();
        for ch in text.chars() {
            let c = ch as u32;
            if c < 0x80 {
                continue;
            }
            if (0x3040..=0x30FF).contains(&c) {
                p.kana += 1;
            } else if (0xFF66..=0xFF9F).contains(&c) {
                p.half_kana += 1;
            } else if (0xAC00..=0xD7A3).contains(&c) {
                p.hangul += 1;
                if (lut[c as usize] & common_scripts::BIT_COMMON_HANGUL) != 0 {
                    p.common_hangul += 1;
                }
            } else if (0x3400..=0x4DBF).contains(&c) || (0x4E00..=0x9FFF).contains(&c) || (0x20000..=0x3134F).contains(&c) {
                p.han += 1;
                if c <= 0xFFFF {
                    let b = lut[c as usize];
                    if (b & common_scripts::BIT_COMMON_HAN) != 0 {
                        p.common += 1;
                    }
                    if (b & common_scripts::BIT_TOP_HAN) != 0 {
                        p.top += 1;
                    }
                    if (b & common_scripts::BIT_JP_KANJI) != 0 {
                        p.jp_kanji += 1;
                    }
                }
            } else if c == 0xFFFD {
                p.fffd += 1;
            } else {
                p.other += 1;
            }
        }
        p
    }

    fn reference_decode_sample(enc: &'static Encoding, slice: &[u8], truncated: bool) -> Option<String> {
        let mut decoder = enc.new_decoder_without_bom_handling();
        let cap = decoder.max_utf8_buffer_length_without_replacement(slice.len())?;
        let mut out = String::with_capacity(cap);
        let (res, _) = decoder.decode_to_string_without_replacement(slice, &mut out, !truncated);
        match res {
            DecoderResult::InputEmpty => Some(out),
            DecoderResult::Malformed(_, _) | DecoderResult::OutputFull => None,
        }
    }

    #[test]
    fn fast_sample_scoring_matches_the_per_character_profile() {
        use crate::fast_codec::{fast_score_sample, FastScore};
        let mut rng = Xorshift64(0x5eed_0001);
        let mut compared = 0usize;
        let mut fallbacks = 0usize;
        for raw in random_streams(&mut rng) {
            let start = crate::fast_codec::ascii_run_len(&raw);
            let end = raw.len().min(start + SCRIPT_SAMPLE_BYTES);
            let truncated = end < raw.len();
            for &norm in &FAMILY_CODECS {
                let enc = encoding_rs_for(norm).unwrap();
                let expected = reference_decode_sample(enc, &raw[start..end], truncated);
                match (fast_score_sample(&raw[start..end], norm, truncated, true), expected) {
                    (Some(FastScore::Scored(hist)), Some(text)) => {
                        assert_eq!(profile_from_histogram(&hist), chars_profile_reference(&text), "{norm} len {}", raw.len());
                        compared += 1;
                    }
                    (Some(FastScore::Malformed), None) => {}
                    (Some(FastScore::Fallback), _) => fallbacks += 1,
                    (got, want) => panic!("{norm}: fast scoring said {got:?} but the reference decoded {}", want.map(|t| t.len()).unwrap_or(usize::MAX)),
                }
            }
        }
        assert!(compared > 1000, "expected thousands of compared samples, got {compared}");
        assert!(fallbacks > 0, "the GB18030 4-byte and Big5 two-scalar samples must exercise the fallback");
    }

    #[test]
    fn record_score_matches_a_stable_descending_sort() {
        let mut rng = Xorshift64(0x5eed_0003);
        for _ in 0..3000 {
            let n = rng.below(6);
            let entries: Vec<(&'static str, f64, bool)> = (0..n)
                .map(|i| {
                    let score = if rng.chance(0.2) {
                        [0.0, 1.5, 2.5, 3.0][rng.below(4)]
                    } else {
                        (rng.next() >> 11) as f64 / (1u64 << 53) as f64 * 4.0
                    };
                    (["GB", "BIG5", "SJIS", "EUCKR", "EUCJP", "OTHER"][i], score, rng.chance(0.5))
                })
                .collect();
            let mut sorted = entries.clone();
            sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            let best_ref = sorted.first().copied();
            let second_ref = sorted.get(1).map(|s| s.1).unwrap_or(0.0);
            let mut best = None;
            let mut second = 0.0f64;
            for &(f, s, e) in &entries {
                record_score(&mut best, &mut second, f, s, e);
            }
            assert_eq!(best, best_ref, "entries {entries:?}");
            assert_eq!(second, second_ref, "entries {entries:?}");
        }
    }

    #[test]
    fn surrogate_word_test_matches_scalar_check() {
        let mut rng = Xorshift64(0x5eed_0004);
        let biased: [u16; 10] = [0xD800, 0xDBFF, 0xDC00, 0xDFFF, 0x0000, 0x0001, 0x7FFF, 0x8000, 0x8001, 0xFFFF];
        for _ in 0..300_000 {
            let mut w = rng.next();
            if rng.chance(0.7) {
                for k in 0..4 {
                    if rng.chance(0.5) {
                        let lane = if rng.chance(0.5) { biased[rng.below(biased.len())] } else { rng.next() as u16 };
                        w = (w & !(0xFFFFu64 << (16 * k))) | ((lane as u64) << (16 * k));
                    }
                }
            }
            let scalar = (0..4).any(|k| {
                let u = (w >> (16 * k)) as u16;
                (0xD800..=0xDFFF).contains(&u)
            });
            assert_eq!(utf16_word_has_surrogate(w), scalar, "word {w:016X}");
        }
    }

    #[test]
    fn utf16_decode_and_validation_match_string_from_utf16() {
        fn reference(raw: &[u8], little_endian: bool) -> Option<String> {
            let body = utf16_body(raw, little_endian);
            if body.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = body
                .chunks_exact(2)
                .map(|c| if little_endian { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
                .collect();
            String::from_utf16(&units).ok()
        }
        fn bytes_of(units: &[u16], little_endian: bool) -> Vec<u8> {
            let mut v = Vec::new();
            for &u in units {
                v.extend_from_slice(&if little_endian { u.to_le_bytes() } else { u.to_be_bytes() });
            }
            v
        }
        let units = [0x0000u16, 0x0061, 0x0A0D, 0xD7FF, 0xD800, 0xD801, 0xDBFF, 0xDC00, 0xDFFF, 0xE000, 0xFFFF, 0x4E2D];
        let mut cases: Vec<Vec<u8>> = vec![vec![], vec![0xFF], vec![0xFF, 0xFE], vec![0xFE, 0xFF], vec![0xFF, 0xFE, 0x61], vec![0x00, 0xD8], vec![0x00, 0xDC], vec![0x3D, 0xD8, 0x00, 0xDE]];
        for &a in &units {
            for &b in &units {
                for &le in &[true, false] {
                    cases.push(bytes_of(&[a, b], le));
                    let mut with_bom = if le { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
                    with_bom.extend(bytes_of(&[a, b], le));
                    cases.push(with_bom);
                }
            }
        }
        let mut rng = Xorshift64(0x5eed_0005);
        for _ in 0..4000 {
            let n = rng.below(48);
            let mut v: Vec<u8> = (0..n).map(|_| (rng.next() >> 8) as u8).collect();
            if rng.chance(0.6) {
                // Bias whole units into the surrogate range.
                let units_n = v.len() / 2;
                for _ in 0..rng.below(units_n + 1) {
                    let k = rng.below(units_n);
                    let u = 0xD800 + (rng.next() % 0x800) as u16;
                    let b = if rng.chance(0.5) { u.to_le_bytes() } else { u.to_be_bytes() };
                    v[2 * k..2 * k + 2].copy_from_slice(&b);
                }
            }
            cases.push(v);
        }
        let mut valid = 0usize;
        for v in cases {
            for &le in &[true, false] {
                let expected = reference(&v, le);
                assert_eq!(decode_utf16_strict(&v, le), expected, "decode {} {v:02X?}", if le { "LE" } else { "BE" });
                assert_eq!(utf16_body_valid(&v, le), expected.is_some(), "validate {} {v:02X?}", if le { "LE" } else { "BE" });
                valid += expected.is_some() as usize;
            }
        }
        assert!(valid > 1000);
    }

    #[test]
    fn single_byte_codec_paths_match_their_references() {
        fn cp1252_decode_reference(raw: &[u8]) -> String {
            if !raw.iter().any(|&b| matches!(b, 0x81 | 0x8D | 0x8F | 0x90 | 0x9D)) {
                if let Some(text) = WINDOWS_1252.decode_without_bom_handling_and_without_replacement(raw) {
                    return text.into_owned();
                }
            }
            let mut out = String::with_capacity(raw.len());
            for &b in raw {
                if matches!(b, 0x81 | 0x8D | 0x8F | 0x90 | 0x9D) {
                    out.push('\u{FFFD}');
                } else {
                    out.push_str(WINDOWS_1252.decode_without_bom_handling_and_without_replacement(&[b]).as_deref().unwrap_or("\u{FFFD}"));
                }
            }
            out
        }

        fn encode_single_byte_reference(text: &str, norm: &str) -> Result<Vec<u8>, EncodeError> {
            let mut out = Vec::with_capacity(text.len());
            let mut unmappable: Vec<UnmappableChar> = Vec::new();
            let mut encoder = WINDOWS_1252.new_encoder();
            let mut buf = [0u8; 1];
            let mut utf8_buf = [0u8; 4];
            let mut line = 1usize;
            let mut col = 1usize;
            for ch in text.chars() {
                let byte = if norm == "ISO-8859-1" {
                    u8::try_from(ch as u32).ok()
                } else {
                    let (res, _, written) = encoder.encode_from_utf8_without_replacement(ch.encode_utf8(&mut utf8_buf), &mut buf, true);
                    match res {
                        EncoderResult::InputEmpty if written == 1 => Some(buf[0]),
                        _ => None,
                    }
                };
                match byte {
                    Some(b) => out.push(b),
                    None => {
                        unmappable.push(UnmappableChar { line, col, ch });
                        if unmappable.len() >= 12 {
                            break;
                        }
                    }
                }
                if ch == '\n' {
                    line += 1;
                    col = 1;
                } else if ch != '\r' {
                    col += 1;
                }
            }
            if !unmappable.is_empty() {
                return Err(EncodeError::Unmappable(unmappable));
            }
            Ok(out)
        }

        let mut rng = Xorshift64(0x5eed_0006);
        let mut inputs: Vec<Vec<u8>> = Vec::new();
        for b in 0u8..=0xFF {
            inputs.push(vec![b]);
            inputs.push(vec![b, 0x93]);
            inputs.push(vec![0x81, b, 0x9D]);
        }
        for _ in 0..3000 {
            let n = rng.below(200);
            let soup = rng.chance(0.4);
            let v: Vec<u8> = (0..n)
                .map(|_| {
                    if soup {
                        (rng.next() >> 8) as u8
                    } else if rng.chance(0.12) {
                        [0x80u8, 0xE9, 0xF6, 0xDF, 0x93, 0x94, 0x81, 0x8D, 0x9D, 0xA0][rng.below(10)]
                    } else {
                        b"abc XYZ 123\r\n/*}"[rng.below(16)]
                    }
                })
                .collect();
            inputs.push(v);
        }
        for v in inputs {
            assert_eq!(decode_strict(&v, "windows-1252").unwrap(), cp1252_decode_reference(&v), "{v:02X?}");
            assert_eq!(decode_strict(&v, "ISO-8859-1").unwrap(), v.iter().map(|&b| b as char).collect::<String>(), "{v:02X?}");
        }

        let mut char_buf = [0u8; 4];
        for code in 0x0001u32..=0xFFFF {
            if (0xD800..=0xDFFF).contains(&code) {
                continue;
            }
            let s = char::from_u32(code).unwrap().encode_utf8(&mut char_buf);
            assert_eq!(encode_strict(s, "windows-1252", false), encode_single_byte_reference(s, "windows-1252"), "U+{code:04X}");
            assert_eq!(encode_strict(s, "ISO-8859-1", false), encode_single_byte_reference(s, "ISO-8859-1"), "U+{code:04X}");
        }
        let pool: Vec<char> = "ab AB 12\r\n/*}".chars().chain("öéß€“”–—™·Áñç".chars()).chain("\u{81}\u{9D}".chars()).chain("中日本語한글🚀".chars()).collect();
        for _ in 0..1500 {
            let n = rng.below(80);
            let text: String = (0..n).map(|_| pool[rng.below(pool.len())]).collect();
            for norm in ["windows-1252", "ISO-8859-1"] {
                assert_eq!(encode_strict(&text, norm, false), encode_single_byte_reference(&text, norm), "{norm} {text:?}");
            }
        }
    }

    #[test]
    fn normalize_encoding_matches_the_string_based_reference() {
        fn reference(raw: &str) -> Result<&'static str, EncodeError> {
            let s = raw.trim().to_ascii_uppercase().replace('_', "-").replace(' ', "");
            match s.as_str() {
                "UTF-8" | "UTF8" | "UTF-8-BOM" => Ok("UTF-8"),
                "UTF-16LE" | "UTF16LE" | "UCS-2" | "UCS2" => Ok("UTF-16LE"),
                "UTF-16BE" | "UTF16BE" => Ok("UTF-16BE"),
                "GBK" | "CP936" | "MS936" | "WINDOWS-936" | "GB2312" => Ok("GBK"),
                "GB18030" => Ok("GB18030"),
                "BIG5" | "BIG5-HKSCS" | "CP950" => Ok("Big5"),
                "SHIFT-JIS" | "SHIFTJIS" | "SJIS" | "CP932" | "MS932" | "WINDOWS-31J" => Ok("Shift_JIS"),
                "EUC-KR" | "EUCKR" | "CP949" | "MS949" | "WINDOWS-949" | "KSC5601" => Ok("EUC-KR"),
                "EUC-JP" | "EUCJP" => Ok("EUC-JP"),
                "ASCII" | "US-ASCII" => Ok("UTF-8"),
                "ISO-8859-1" | "ISO8859-1" | "ISO88591" | "LATIN1" | "LATIN-1" | "CP819" | "L1" => Ok("ISO-8859-1"),
                "WINDOWS-1252" | "WINDOWS1252" | "WIN1252" | "CP1252" => Ok("windows-1252"),
                _ => Err(EncodeError::UnsupportedEncoding(raw.to_string())),
            }
        }
        let labels = [
            "UTF-8", "utf8", "uTf_8", " utf-8 ", "UTF 8", "UTF-8-BOM", "utf_8_bom", "UTF-16LE", "utf16le", "utf-16-le", "ucs-2", "UCS2", "UTF-16BE", "GBK", "gbk",
            "cp936", "ms936", "windows-936", "gb2312", "GB18030", "gb_18030", "Big5", "big5", "BIG5-HKSCS", "big5_hkscs", "cp950", "Shift_JIS", "shift-jis",
            "SHIFTJIS", "sjis", "cp932", "ms932", "windows-31j", "shift jis", "EUC-KR", "euckr", "euc_kr", "cp949", "ms949", "windows-949", "ksc5601", "EUC-JP",
            "eucjp", "euc jp", "ASCII", "us-ascii", "ISO-8859-1", "iso_8859_1", "Latin1", "latin-1", "cp819", "l1", "iso 8859 1", "WINDOWS-1252", "windows1252",
            "win1252", "cp1252", "windows 1252", "ISO-8859-2", "utf-8x", "", "   ", "x", "GBK ", "\tGBK", "G B K", "u t f - 8", "日本語", "utf-8\u{feff}", "utf-8\u{a0}",
        ];
        for label in labels {
            assert_eq!(normalize_encoding(label), reference(label), "{label:?}");
        }
        let long = "x".repeat(100);
        assert_eq!(normalize_encoding(&long), reference(&long));
        // Random case / separator mutations of every known label.
        let known = ["UTF-8", "UTF-8-BOM", "UTF-16LE", "UTF16LE", "UCS-2", "UTF-16BE", "GBK", "CP936", "GB2312", "GB18030", "BIG5-HKSCS", "CP950", "SHIFT_JIS", "WINDOWS-31J", "EUC-KR", "KSC5601", "EUC-JP", "US-ASCII", "ISO-8859-1", "LATIN1", "ISO88591", "WINDOWS-1252", "WIN1252"];
        let mut rng = Xorshift64(0x5eed_0007);
        for _ in 0..20000 {
            let base = known[rng.below(known.len())];
            let mut s = String::new();
            if rng.chance(0.3) {
                s.push(' ');
            }
            for ch in base.chars() {
                let c = if rng.chance(0.5) { ch.to_ascii_lowercase() } else { ch };
                s.push(match c {
                    '-' if rng.chance(0.3) => '_',
                    '-' | '_' if rng.chance(0.15) => ' ',
                    _ => c,
                });
                if rng.chance(0.05) {
                    s.push(' ');
                }
            }
            if rng.chance(0.3) {
                s.push('\t');
            }
            assert_eq!(normalize_encoding(&s), reference(&s), "{s:?}");
        }
    }

    #[test]
    fn line_ending_restore_matches_reference_on_random_input() {
        fn reference(text: &str, style: LineEndingKind) -> String {
            let b = text.as_bytes();
            let mut out = String::new();
            match style {
                LineEndingKind::CRLF => {
                    for (i, &c) in b.iter().enumerate() {
                        if c == b'\n' && (i == 0 || b[i - 1] != b'\r') {
                            out.push_str("\r\n");
                        } else {
                            out.push(c as char);
                        }
                    }
                }
                LineEndingKind::LF => {
                    // Every CR run followed by a LF is one line break (like /\r+\n/ -> "\n").
                    let mut i = 0usize;
                    while i < b.len() {
                        if b[i] == b'\r' {
                            let mut j = i;
                            while j < b.len() && b[j] == b'\r' {
                                j += 1;
                            }
                            if j < b.len() && b[j] == b'\n' {
                                out.push('\n');
                                i = j + 1;
                            } else {
                                for _ in i..j {
                                    out.push('\r');
                                }
                                i = j;
                            }
                        } else {
                            out.push(b[i] as char);
                            i += 1;
                        }
                    }
                }
                LineEndingKind::MIXED | LineEndingKind::NONE => out.push_str(text),
            }
            out
        }
        let mut rng = Xorshift64(0x5eed_0008);
        let mut cases = vec![String::new()];
        for _ in 0..20000 {
            let n = rng.below(40);
            let s: String = (0..n)
                .map(|_| [b'a', b'b', b'\r', b'\n'][rng.below(4)] as char)
                .collect();
            cases.push(s);
        }
        cases.push("x".repeat(100_000) + "\n");
        cases.push("a\n".repeat(50_000));
        for text in cases {
            for style in [LineEndingKind::CRLF, LineEndingKind::LF, LineEndingKind::MIXED, LineEndingKind::NONE] {
                assert_eq!(restore_line_endings(&text, style), reference(&text, style), "{style:?} {text:?}");
            }
            // The borrowed path only triggers when the text already matches the style.
            let crlf = restore_line_endings_cow(&text, LineEndingKind::CRLF);
            assert_eq!(matches!(crlf, std::borrow::Cow::Borrowed(_)), reference(&text, LineEndingKind::CRLF) == text, "{text:?}");
            let lf = restore_line_endings_cow(&text, LineEndingKind::LF);
            assert_eq!(matches!(lf, std::borrow::Cow::Borrowed(_)), reference(&text, LineEndingKind::LF) == text, "{text:?}");
        }
    }

    #[test]
    fn exact_round_trip_stays_false_for_codecs_without_an_encoder() {
        assert!(!exact_round_trip(b"plain ascii", "UTF-8"));
        assert!(!exact_round_trip("Größe\r\n".as_bytes(), "UTF-8"));
        assert!(!exact_round_trip(b"\xFF\xFE\x00", "UTF-8"));
        let utf16 = encode_strict("// 伺服\r\n", "UTF-16LE", true).unwrap();
        assert!(!exact_round_trip(&utf16, "UTF-16LE"));
        assert!(!exact_round_trip(&utf16, "UTF-16BE"));
        assert!(!exact_round_trip(&[], "UTF-8"));
        assert!(!exact_round_trip_slow(b"abc", "UTF-8"));
        assert!(!exact_round_trip(b"abc", "UTF-16LE"));
    }

    #[test]
    fn dominant_line_ending_matches_reference() {
        fn reference(raw: &[u8], norm_enc: &str) -> LineEndingKind {
            match decode_strict(raw, norm_enc) {
                Some(text) => {
                    let (mut crlf, mut lf) = (0usize, 0usize);
                    let b = text.as_bytes();
                    for (i, &c) in b.iter().enumerate() {
                        if c == b'\n' {
                            if i > 0 && b[i - 1] == b'\r' {
                                crlf += 1;
                            } else {
                                lf += 1;
                            }
                        }
                    }
                    if crlf >= lf && crlf > 0 {
                        LineEndingKind::CRLF
                    } else {
                        LineEndingKind::LF
                    }
                }
                None => LineEndingKind::LF,
            }
        }
        let mut rng = Xorshift64(0x5eed_0009);
        let mut cases: Vec<Vec<u8>> = vec![vec![], b"\n".to_vec(), b"\r\n".to_vec(), b"a\nb\r\n".to_vec(), vec![0xFF, 0xFE, 0x0D, 0x00, 0x0A, 0x00]];
        for _ in 0..3000 {
            let n = rng.below(60);
            let v: Vec<u8> = (0..n)
                .map(|_| {
                    if rng.chance(0.9) {
                        [b'a', b'\r', b'\n', b'\r', b'\n', b' '][rng.below(6)]
                    } else {
                        (rng.next() >> 8) as u8
                    }
                })
                .collect();
            cases.push(v);
        }
        for v in cases {
            for norm in ["UTF-8", "GBK", "UTF-16LE"] {
                assert_eq!(dominant_line_ending(&v, norm), reference(&v, norm), "{norm} {v:02X?}");
            }
        }
    }
}
