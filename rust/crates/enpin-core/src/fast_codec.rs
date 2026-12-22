//! Compiled O(1) round-trip bitsets, script-class LUTs and BMP encoder LUTs derived directly from
//! `encoding_rs`.
//!
//! Every entry in a `FastCjkTable` is verified at table construction time against `encoding_rs`
//! (`decode_without_bom_handling_and_without_replacement` + `encode_from_utf8_without_replacement`),
//! enforcing the exact same rules (including strict 2-byte GBK rejection of GB18030 4-byte forms).
//! Rare multi-byte/non-BMP cases (GB18030 4-byte pairs in `exact_round_trip`, EUC-JP `0x8F` 3-byte,
//! Big5-HKSCS non-BMP/multi-char pairs, or unmappable diagnostics) return `None` so callers fall back
//! cleanly to the reference path.

use crate::common_scripts;
use crate::encoding::encoding_rs_for;
use encoding_rs::{DecoderResult, EncoderResult, Encoding};
use std::sync::OnceLock;

/// `pair_class` slot for a pair that is malformed on its own (the reference decoder rejects it).
pub(crate) const PAIR_MALFORMED: u16 = 0xFFFF;
/// Class slot for a sequence the reference decoder owns: an incomplete GB18030 4-byte or EUC-JP `0x8F`
/// prefix, or a byte or pair yielding two scalars or U+FFFD.
pub(crate) const PAIR_FALLBACK: u16 = 0xFFFE;
/// `single_class` slot for a high byte that is a lead byte rather than a single-byte character.
const SINGLE_LEAD: u16 = 0xFFFF;

/// Tiny GB reads stay on the reference codec instead of paying the one-time table build; a populated
/// table is reused for every input size.
#[inline]
pub(crate) fn should_initialize(norm: &str, len: usize) -> bool {
    len > 2048 || !matches!(norm, "GBK" | "GB18030")
}

pub struct FastCjkTable {
    bmp_to_bytes: Box<[u16; 65536]>,
    single_high_rt: [bool; 128],
    pair_rt: Box<[u8; 4096]>,
    pair_fallback: Box<[u8; 4096]>,
    /// Script class of each high byte that decodes alone, `SINGLE_LEAD` when it is a lead byte instead.
    single_class: [u16; 128],
    /// Script class of pair `[b1, b2]` at index `((b1 - 0x80) << 8) | b2`, or `PAIR_MALFORMED` / `PAIR_FALLBACK`.
    pair_class: Box<[u16; 32768]>,
    ascii_identity: bool,
    is_gb18030: bool,
    is_euc_jp: bool,
}

/// Index of the first byte with its high bit set at or after `from`, scanning eight bytes per word.
/// Word loads are little-endian, so the first set bit in the mask is byte `bits / 8` of the word.
#[inline(always)]
pub(crate) fn next_non_ascii(bytes: &[u8], from: usize) -> usize {
    let len = bytes.len();
    let mut i = from;
    while i + 8 <= len {
        let w = u64::from_le_bytes(bytes[i..i + 8].try_into().expect("8 bytes")) & 0x8080_8080_8080_8080;
        if w != 0 {
            return i + (w.trailing_zeros() >> 3) as usize;
        }
        i += 8;
    }
    while i < len && bytes[i] < 0x80 {
        i += 1;
    }
    i
}

/// Number of leading ASCII bytes (`< 0x80`).
#[inline(always)]
pub(crate) fn ascii_run_len(bytes: &[u8]) -> usize {
    next_non_ascii(bytes, 0)
}

/// Index of the first non-ASCII byte at or after `from`, where `bytes[from]` is ASCII. An isolated ASCII
/// byte in dense non-ASCII text takes one scalar step; longer runs go through the word scan.
#[inline(always)]
pub(crate) fn skip_ascii_from(bytes: &[u8], from: usize) -> usize {
    if from + 1 < bytes.len() && bytes[from + 1] >= 0x80 {
        return from + 1;
    }
    next_non_ascii(bytes, from)
}

#[inline]
fn pair_index(b1: u8, b2: u8) -> usize {
    (((b1 - 0x80) as usize) << 8) | b2 as usize
}

#[inline]
fn set_pair_bit(bitset: &mut [u8; 4096], b1: u8, b2: u8) {
    let idx = pair_index(b1, b2);
    bitset[idx >> 3] |= 1u8 << (idx & 7);
}

#[inline]
fn get_pair_bit(bitset: &[u8; 4096], b1: u8, b2: u8) -> bool {
    let idx = pair_index(b1, b2);
    (bitset[idx >> 3] & (1u8 << (idx & 7))) != 0
}

/// Reference decode straight through `encoding_rs`. Table construction verifies against this, never the LUT
/// path: re-entering `table_for_with_init` while a table is still being built would deadlock its `OnceLock`.
fn reference_decode(raw: &[u8], norm: &str) -> Option<String> {
    let enc = encoding_rs_for(norm)?;
    let mut decoder = enc.new_decoder_without_bom_handling();
    let cap = decoder.max_utf8_buffer_length_without_replacement(raw.len())?;
    let mut out = String::with_capacity(cap);
    let (res, _) = decoder.decode_to_string_without_replacement(raw, &mut out, true);
    match res {
        DecoderResult::InputEmpty => Some(out),
        DecoderResult::Malformed(_, _) | DecoderResult::OutputFull => None,
    }
}

fn encode_one_char_lossless(
    enc: &'static Encoding,
    norm: &str,
    ch: char,
    out: &mut [u8; 8],
) -> Option<usize> {
    let mut utf8_buf = [0u8; 4];
    let s: &str = ch.encode_utf8(&mut utf8_buf);
    let mut encoder = enc.new_encoder();
    let (res, _, written) = encoder.encode_from_utf8_without_replacement(s, out, true);
    if !matches!(res, EncoderResult::InputEmpty) || written == 0 {
        return None;
    }
    if norm == "GBK" && (written > 2 || (written == 2 && (0x30..=0x39).contains(&out[1]))) {
        return None;
    }
    let decoded = reference_decode(&out[..written], norm)?;
    if decoded == s {
        Some(written)
    } else {
        None
    }
}

/// A pair that is malformed on its own may still be the prefix of a longer sequence: the reference
/// decoder holds it back instead of reporting it when more input may follow.
fn is_incomplete_prefix(enc: &'static Encoding, pair: &[u8], scratch: &mut String) -> bool {
    let mut decoder = enc.new_decoder_without_bom_handling();
    scratch.clear();
    matches!(
        decoder.decode_to_string_without_replacement(pair, scratch, false).0,
        DecoderResult::InputEmpty
    )
}

fn build_table(norm: &'static str) -> FastCjkTable {
    let enc = encoding_rs_for(norm).expect("fast_codec called for unsupported encoding");
    let flags = common_scripts::bmp_flags();
    let mut bmp_to_bytes: Box<[u16; 65536]> = vec![0u16; 65536]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut single_decodable = [false; 128];
    let mut single_high_rt = [false; 128];
    let mut single_class = [SINGLE_LEAD; 128];
    let mut pair_rt: Box<[u8; 4096]> = vec![0u8; 4096]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut pair_fallback: Box<[u8; 4096]> = vec![0u8; 4096]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut pair_class: Box<[u16; 32768]> = vec![PAIR_MALFORMED; 32768]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut tmp = [0u8; 8];
    let mut prefix_scratch = String::with_capacity(16);

    let mut ascii_identity = true;
    for b in 0u8..=0x7F {
        let ok = match enc.decode_without_bom_handling_and_without_replacement(&[b]) {
            Some(s) if s.chars().count() == 1 && s.chars().next() == Some(b as char) => {
                matches!(encode_one_char_lossless(enc, norm, b as char, &mut tmp), Some(1) if tmp[0] == b)
            }
            _ => false,
        };
        if ok {
            if b >= 1 {
                bmp_to_bytes[b as usize] = b as u16;
            }
        } else {
            ascii_identity = false;
            if b >= 1 {
                if let Some(written) = encode_one_char_lossless(enc, norm, b as char, &mut tmp) {
                    if written == 1 {
                        bmp_to_bytes[b as usize] = tmp[0] as u16;
                    } else if written == 2 {
                        bmp_to_bytes[b as usize] = ((tmp[0] as u16) << 8) | (tmp[1] as u16);
                    }
                }
            }
        }
    }

    for b in 0x80u8..=0xFF {
        let hi = (b - 0x80) as usize;
        if let Some(s) = enc.decode_without_bom_handling_and_without_replacement(&[b]) {
            single_decodable[hi] = true;
            let mut it = s.chars();
            let first = it.next();
            let second = it.next();
            match (first, second) {
                (Some(ch), None) => {
                    let cp = ch as u32;
                    if cp <= 0xFFFF && ch != '\u{FFFD}' {
                        single_class[hi] = common_scripts::classify_scalar(cp, flags);
                    } else {
                        single_class[hi] = PAIR_FALLBACK;
                    }
                    if matches!(encode_one_char_lossless(enc, norm, ch, &mut tmp), Some(1) if tmp[0] == b) {
                        single_high_rt[hi] = true;
                        if cp <= 0xFFFF {
                            bmp_to_bytes[cp as usize] = b as u16;
                        }
                    }
                }
                (Some(_), Some(_)) => single_class[hi] = PAIR_FALLBACK,
                _ => {}
            }
        }
    }

    for b1 in 0x80u8..=0xFF {
        if single_decodable[(b1 - 0x80) as usize] {
            continue;
        }
        for b2 in 0x00u8..=0xFF {
            let pair = [b1, b2];
            let idx = pair_index(b1, b2);
            if let Some(s) = enc.decode_without_bom_handling_and_without_replacement(&pair) {
                let mut it = s.chars();
                let first = it.next();
                let second = it.next();
                match (first, second) {
                    (Some(ch), None) if (ch as u32) <= 0xFFFF && ch != '\u{FFFD}' => {
                        let cp = ch as u32;
                        pair_class[idx] = common_scripts::classify_scalar(cp, flags);
                        if matches!(encode_one_char_lossless(enc, norm, ch, &mut tmp), Some(2) if tmp[0] == b1 && tmp[1] == b2)
                        {
                            set_pair_bit(&mut pair_rt, b1, b2);
                            bmp_to_bytes[cp as usize] = ((b1 as u16) << 8) | (b2 as u16);
                        }
                    }
                    _ => {
                        set_pair_bit(&mut pair_fallback, b1, b2);
                        pair_class[idx] = PAIR_FALLBACK;
                    }
                }
            } else if is_incomplete_prefix(enc, &pair, &mut prefix_scratch) {
                pair_class[idx] = PAIR_FALLBACK;
            }
        }
    }

    FastCjkTable {
        bmp_to_bytes,
        single_high_rt,
        pair_rt,
        pair_fallback,
        single_class,
        pair_class,
        ascii_identity,
        is_gb18030: norm == "GB18030",
        is_euc_jp: norm == "EUC-JP",
    }
}

fn table_for_with_init(norm: &str, initialize: bool) -> Option<&'static FastCjkTable> {
    static GBK_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    static GB18030_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    static BIG5_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    static SJIS_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    static EUCKR_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    static EUCJP_TBL: OnceLock<FastCjkTable> = OnceLock::new();
    match norm {
        "GBK" if initialize => Some(GBK_TBL.get_or_init(|| build_table("GBK"))),
        "GBK" => GBK_TBL.get(),
        "GB18030" if initialize => Some(GB18030_TBL.get_or_init(|| build_table("GB18030"))),
        "GB18030" => GB18030_TBL.get(),
        "Big5" if initialize => Some(BIG5_TBL.get_or_init(|| build_table("Big5"))),
        "Big5" => BIG5_TBL.get(),
        "Shift_JIS" if initialize => Some(SJIS_TBL.get_or_init(|| build_table("Shift_JIS"))),
        "Shift_JIS" => SJIS_TBL.get(),
        "EUC-KR" if initialize => Some(EUCKR_TBL.get_or_init(|| build_table("EUC-KR"))),
        "EUC-KR" => EUCKR_TBL.get(),
        "EUC-JP" if initialize => Some(EUCJP_TBL.get_or_init(|| build_table("EUC-JP"))),
        "EUC-JP" => EUCJP_TBL.get(),
        _ => None,
    }
}

/// Fast O(N) strict byte round-trip check (`Some(bool)`), or `None` when rare multi-byte/non-BMP
/// sequences require the reference path.
pub fn fast_exact_round_trip(raw: &[u8], norm: &str) -> Option<bool> {
    let tbl = table_for_with_init(norm, should_initialize(norm, raw.len()))?;
    if !tbl.ascii_identity {
        return None;
    }
    let mut i = 0usize;
    let len = raw.len();
    while i < len {
        if raw[i] < 0x80 {
            i = skip_ascii_from(raw, i);
            if i >= len {
                break;
            }
        }
        let b = raw[i];
        if tbl.single_high_rt[(b - 0x80) as usize] {
            i += 1;
            continue;
        }
        if i + 1 < len {
            let b2 = raw[i + 1];
            if get_pair_bit(&tbl.pair_rt, b, b2) {
                i += 2;
                continue;
            }
            if get_pair_bit(&tbl.pair_fallback, b, b2) {
                return None;
            }
            if tbl.is_gb18030
                && i + 3 < len
                && (0x81..=0xFE).contains(&b)
                && (0x30..=0x39).contains(&b2)
            {
                return None;
            }
        }
        if tbl.is_euc_jp && b == 0x8F {
            return None;
        }
        return Some(false);
    }
    Some(true)
}

/// Per-class character counts of a scoring sample; index is a `common_scripts::CLASS_*` value.
pub type ClassHistogram = [u32; 512];

/// Outcome of scoring a sample straight from its bytes.
#[derive(Debug)]
pub enum FastScore {
    Scored(ClassHistogram),
    Malformed,
    Fallback,
}

/// Score a sample without materializing its text: ASCII is skipped, each high byte resolves to its
/// script class through `single_class` / `pair_class`. Mirrors `decode_sample` exactly: an interior
/// malformed sequence rejects the codec, while a trailing lead byte is held back when `truncated`.
pub fn fast_score_sample(slice: &[u8], norm: &str, truncated: bool, initialize: bool) -> Option<FastScore> {
    let tbl = table_for_with_init(norm, initialize)?;
    if !tbl.ascii_identity {
        return None;
    }
    let mut hist = [0u32; 512];
    let len = slice.len();
    let mut i = 0usize;
    while i < len {
        if slice[i] < 0x80 {
            i = skip_ascii_from(slice, i);
            if i >= len {
                break;
            }
        }
        let b = slice[i];
        let hi = (b - 0x80) as usize;
        let single = tbl.single_class[hi];
        if single != SINGLE_LEAD {
            if single == PAIR_FALLBACK {
                return Some(FastScore::Fallback);
            }
            hist[single as usize] += 1;
            i += 1;
            continue;
        }
        if i + 1 >= len {
            return Some(if truncated { FastScore::Scored(hist) } else { FastScore::Malformed });
        }
        let class = tbl.pair_class[pair_index(b, slice[i + 1])];
        if class >= PAIR_FALLBACK {
            return Some(if class == PAIR_FALLBACK { FastScore::Fallback } else { FastScore::Malformed });
        }
        hist[class as usize] += 1;
        i += 2;
    }
    Some(FastScore::Scored(hist))
}

/// Fast O(N) strict encode without BOM (`Some(bytes)`) when all characters encode cleanly via LUT
/// (plus inline single-char 4-byte GB18030). Returns `None` on unmappable characters or multi-byte
/// fallback cases so the slow path emits exact `L:C` diagnostics.
///
/// Precondition: caller already rejected NUL bytes in `text`.
pub fn fast_encode_strict(text: &str, norm: &str) -> Option<Vec<u8>> {
    let tbl = table_for_with_init(norm, true)?;
    if !tbl.ascii_identity {
        return None;
    }
    let bytes = text.as_bytes();
    // Every LUT mapping writes at most as many bytes as its UTF-8 form uses, so this never grows.
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    let len = bytes.len();
    while i < len {
        if bytes[i] < 0x80 {
            let start = i;
            i = skip_ascii_from(bytes, i);
            out.extend_from_slice(&bytes[start..i]);
            if i >= len {
                break;
            }
        }
        // `text` is valid UTF-8, so the scalar decodes arithmetically from its lead byte.
        let b0 = bytes[i];
        let code: u32 = if b0 < 0xE0 {
            i += 2;
            (((b0 & 0x1F) as u32) << 6) | ((bytes[i - 1] & 0x3F) as u32)
        } else if b0 < 0xF0 {
            i += 3;
            (((b0 & 0x0F) as u32) << 12) | (((bytes[i - 2] & 0x3F) as u32) << 6) | ((bytes[i - 1] & 0x3F) as u32)
        } else {
            i += 4;
            (((b0 & 0x07) as u32) << 18)
                | (((bytes[i - 3] & 0x3F) as u32) << 12)
                | (((bytes[i - 2] & 0x3F) as u32) << 6)
                | ((bytes[i - 1] & 0x3F) as u32)
        };
        if code <= 0xFFFF {
            let mapped = tbl.bmp_to_bytes[code as usize];
            if mapped != 0 {
                if mapped > 0xFF {
                    out.push((mapped >> 8) as u8);
                }
                out.push((mapped & 0xFF) as u8);
                continue;
            }
        }
        if tbl.is_gb18030 {
            let mut tmp = [0u8; 8];
            let ch = char::from_u32(code)?;
            let written = encode_one_char_lossless(encoding_rs::GB18030, "GB18030", ch, &mut tmp)?;
            out.extend_from_slice(&tmp[..written]);
            continue;
        }
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{encode_strict_slow, exact_round_trip_slow};

    const CODECS: [&str; 6] = ["GBK", "GB18030", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP"];

    #[test]
    fn exhaustive_bmp_and_byte_equivalence_across_all_cjk_codecs() {
        for &codec in &CODECS {
            // Exercise the fast checks even when small reads no longer initialize GB tables.
            let _ = table_for_with_init(codec, true).expect("known CJK codec");
            // 1. All 256 single bytes
            for b in 0u8..=0xFF {
                let raw = [b];
                if let Some(fast) = fast_exact_round_trip(&raw, codec) {
                    assert_eq!(
                        fast,
                        exact_round_trip_slow(&raw, codec),
                        "single byte 0x{b:02X} mismatch on {codec}"
                    );
                }
            }

            // 2. All 32,768 high-lead 2-byte pairs
            for b1 in 0x80u8..=0xFF {
                for b2 in 0x00u8..=0xFF {
                    let raw = [b1, b2];
                    if let Some(fast) = fast_exact_round_trip(&raw, codec) {
                        assert_eq!(
                            fast,
                            exact_round_trip_slow(&raw, codec),
                            "pair [0x{b1:02X}, 0x{b2:02X}] mismatch on {codec}"
                        );
                    }
                }
            }

            // 3. All 65,536 BMP scalars (excluding NUL and UTF-16 surrogates)
            let mut char_buf = [0u8; 4];
            for code in 0x0001u32..=0xFFFF {
                if (0xD800..=0xDFFF).contains(&code) {
                    continue;
                }
                let ch = char::from_u32(code).unwrap();
                let s = ch.encode_utf8(&mut char_buf);
                if let Some(fast_bytes) = fast_encode_strict(s, codec) {
                    let slow_bytes = encode_strict_slow(s, codec, false).unwrap_or_else(|e| {
                        panic!("fast encoded U+{code:04X} on {codec} but slow failed: {e}")
                    });
                    assert_eq!(fast_bytes, slow_bytes, "U+{code:04X} encode mismatch on {codec}");
                }
            }
        }
    }

    #[test]
    fn rare_multibyte_and_supplementary_cases_match_slow_reference() {
        // GB18030 4-byte emoji + Ext-B Han
        let gb18030_text = "// 测试 🚀 𠮷\r\n";
        let fast = fast_encode_strict(gb18030_text, "GB18030").unwrap();
        let slow = encode_strict_slow(gb18030_text, "GB18030", false).unwrap();
        assert_eq!(fast, slow);
        assert!(fast_exact_round_trip(&fast, "GB18030").is_none());
        assert!(exact_round_trip_slow(&fast, "GB18030"));

        // Strict GBK rejects 4-byte GB18030
        assert!(fast_encode_strict(gb18030_text, "GBK").is_none());

        // EUC-JP 3-byte JIS X 0212 (0x8F) & Big5-HKSCS (0x88 0x62) delegate cleanly
        let euc_jp_3byte = [0x8F, 0xB0, 0xA1];
        assert!(fast_exact_round_trip(&euc_jp_3byte, "EUC-JP").is_none());
        let hkscs = [0x88, 0x62];
        assert!(fast_exact_round_trip(&hkscs, "Big5").is_none());
    }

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
    }

    /// Every pair and high single byte: a `Scored` verdict means the reference decoder accepts the bytes,
    /// `Malformed` means it rejects them, and `Fallback` defers to it.
    #[test]
    fn fast_sample_verdicts_match_the_reference_decoder() {
        for &codec in &CODECS {
            let _ = table_for_with_init(codec, true).unwrap();
            for b in 0x80u8..=0xFF {
                let one = [b];
                let padded = [b, b' '];
                for raw in [&one[..], &padded[..]] {
                    let decodes = reference_decode(raw, codec).is_some();
                    match fast_score_sample(raw, codec, false, true) {
                        Some(FastScore::Scored(_)) => assert!(decodes, "{codec} {raw:02X?}"),
                        Some(FastScore::Malformed) => assert!(!decodes, "{codec} {raw:02X?}"),
                        _ => {}
                    }
                }
            }
            for b1 in 0x80u8..=0xFF {
                for b2 in 0x00u8..=0xFF {
                    let pair = [b1, b2];
                    let padded = [b1, b2, b' '];
                    for raw in [&pair[..], &padded[..]] {
                        let decodes = reference_decode(raw, codec).is_some();
                        match fast_score_sample(raw, codec, false, true) {
                            Some(FastScore::Scored(_)) => assert!(decodes, "{codec} {raw:02X?}"),
                            Some(FastScore::Malformed) => assert!(!decodes, "{codec} {raw:02X?}"),
                            _ => {}
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn ascii_run_len_matches_scalar_scan() {
        let mut rng = Xorshift64(7);
        for len in 0..300 {
            let mut v: Vec<u8> = (0..len).map(|_| (rng.next() >> 8) as u8).collect();
            if rng.next() & 1 == 0 {
                for b in &mut v {
                    *b &= 0x7F;
                }
            }
            let expected = v.iter().take_while(|&&b| b < 0x80).count();
            assert_eq!(ascii_run_len(&v), expected, "len {len}");
            // A non-ASCII byte followed by ASCII stops at the first high byte.
            if let Some(first) = v.iter().position(|&b| b >= 0x80) {
                let mut w = v.clone();
                w[first + 1..].fill(b'a');
                assert_eq!(ascii_run_len(&w), first);
            }
        }
    }

    /// `exact_round_trip` runs the GBK LUT walk before the dedicated GB18030 4-byte pre-scan, so a `Some(true)`
    /// answer must guarantee that the pre-scan would have stayed silent too.
    #[test]
    fn gbk_fast_round_trip_implies_no_gb18030_four_byte_form() {
        use crate::encoding::{contains_gb18030_four_byte, exact_round_trip, exact_round_trip_slow};
        let _ = table_for_with_init("GBK", true).unwrap();
        for b1 in 0x80u8..=0xFF {
            for b2 in 0x00u8..=0xFF {
                let raw = [b1, b2];
                if fast_exact_round_trip(&raw, "GBK") == Some(true) {
                    assert!(!contains_gb18030_four_byte(&raw), "pair {raw:02X?}");
                }
            }
        }
        let unit = encode_strict_slow("// 电机位置环参数\r\nint x = 1;\r\n", "GBK", false).unwrap();
        let mut rng = Xorshift64(11);
        let mut positives = 0usize;
        for _ in 0..2000 {
            let mut v = Vec::new();
            while v.len() < 3000 {
                v.extend_from_slice(&unit);
            }
            v.truncate(200 + rng.below(2800));
            for _ in 0..rng.below(12) {
                let pos = rng.below(v.len());
                v[pos] = if rng.next() & 1 == 0 { 0x30 + (rng.next() % 10) as u8 } else { (rng.next() >> 8) as u8 };
            }
            if fast_exact_round_trip(&v, "GBK") == Some(true) {
                assert!(!contains_gb18030_four_byte(&v), "len {}", v.len());
                positives += 1;
            }
            assert_eq!(exact_round_trip(&v, "GBK"), exact_round_trip_slow(&v, "GBK"), "len {}", v.len());
        }
        assert!(positives > 0, "the unmutated prefix must round-trip");
    }
}
