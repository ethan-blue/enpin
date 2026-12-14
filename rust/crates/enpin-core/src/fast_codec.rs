//! Compiled O(1) round-trip bitsets and BMP encoder LUTs derived directly from `encoding_rs`.
//!
//! Every entry in a `FastCjkTable` is verified at table construction time against `encoding_rs`
//! (`decode_without_bom_handling_and_without_replacement` + `encode_from_utf8_without_replacement`),
//! enforcing the exact same rules (including strict 2-byte GBK rejection of GB18030 4-byte forms).
//! Rare multi-byte/non-BMP cases (GB18030 4-byte pairs in `exact_round_trip`, EUC-JP `0x8F` 3-byte,
//! Big5-HKSCS non-BMP/multi-char pairs, or unmappable diagnostics) return `None` so callers fall back
//! cleanly to the reference path.

use crate::encoding::{decode_strict, encoding_rs_for};
use encoding_rs::{EncoderResult, Encoding};
use std::sync::OnceLock;

pub struct FastCjkTable {
    bmp_to_bytes: Box<[u16; 65536]>,
    single_high_rt: [bool; 128],
    pair_rt: Box<[u8; 4096]>,
    pair_fallback: Box<[u8; 4096]>,
    ascii_identity: bool,
    is_gb18030: bool,
    is_euc_jp: bool,
}

#[inline]
fn set_pair_bit(bitset: &mut [u8; 4096], b1: u8, b2: u8) {
    let idx = ((b1 - 0x80) as usize) * 256 + (b2 as usize);
    bitset[idx >> 3] |= 1u8 << (idx & 7);
}

#[inline]
fn get_pair_bit(bitset: &[u8; 4096], b1: u8, b2: u8) -> bool {
    let idx = ((b1 - 0x80) as usize) * 256 + (b2 as usize);
    (bitset[idx >> 3] & (1u8 << (idx & 7))) != 0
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
    let decoded = decode_strict(&out[..written], norm)?;
    if decoded == s {
        Some(written)
    } else {
        None
    }
}

fn build_table(norm: &'static str) -> FastCjkTable {
    let enc = encoding_rs_for(norm).expect("fast_codec called for unsupported encoding");
    let mut bmp_to_bytes: Box<[u16; 65536]> = vec![0u16; 65536]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut single_decodable = [false; 128];
    let mut single_high_rt = [false; 128];
    let mut pair_rt: Box<[u8; 4096]> = vec![0u8; 4096]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut pair_fallback: Box<[u8; 4096]> = vec![0u8; 4096]
        .into_boxed_slice()
        .try_into()
        .expect("fixed array size");
    let mut tmp = [0u8; 8];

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
        if let Some(s) = enc.decode_without_bom_handling_and_without_replacement(&[b]) {
            single_decodable[(b - 0x80) as usize] = true;
            if s.chars().count() == 1 {
                let ch = s.chars().next().unwrap();
                if matches!(encode_one_char_lossless(enc, norm, ch, &mut tmp), Some(1) if tmp[0] == b) {
                    single_high_rt[(b - 0x80) as usize] = true;
                    if (ch as u32) <= 0xFFFF {
                        bmp_to_bytes[ch as usize] = b as u16;
                    }
                }
            }
        }
    }

    for b1 in 0x80u8..=0xFF {
        if single_decodable[(b1 - 0x80) as usize] {
            continue;
        }
        for b2 in 0x00u8..=0xFF {
            let pair = [b1, b2];
            if let Some(s) = enc.decode_without_bom_handling_and_without_replacement(&pair) {
                let mut it = s.chars();
                let first = it.next();
                let second = it.next();
                match (first, second) {
                    (Some(ch), None) if (ch as u32) <= 0xFFFF => {
                        if matches!(encode_one_char_lossless(enc, norm, ch, &mut tmp), Some(2) if tmp[0] == b1 && tmp[1] == b2)
                        {
                            set_pair_bit(&mut pair_rt, b1, b2);
                            bmp_to_bytes[ch as usize] = ((b1 as u16) << 8) | (b2 as u16);
                        }
                    }
                    _ => {
                        set_pair_bit(&mut pair_fallback, b1, b2);
                    }
                }
            }
        }
    }

    FastCjkTable {
        bmp_to_bytes,
        single_high_rt,
        pair_rt,
        pair_fallback,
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
    // A tiny first GB read can use the already-strict reference codec without
    // generating an entire BMP lookup table. A populated table is reused.
    let initialize = raw.len() > 2048 || !matches!(norm, "GBK" | "GB18030");
    let tbl = table_for_with_init(norm, initialize)?;
    if !tbl.ascii_identity {
        return None;
    }
    let mut i = 0usize;
    let len = raw.len();
    while i < len {
        let b = raw[i];
        if b < 0x80 {
            i += 1;
            continue;
        }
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
    let mut out = Vec::with_capacity(bytes.len() + 16);
    let mut i = 0usize;
    let len = bytes.len();
    while i < len {
        let start = i;
        while i < len && bytes[i] < 0x80 {
            i += 1;
        }
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
            if i >= len {
                break;
            }
        }
        let ch = text[i..].chars().next()?;
        i += ch.len_utf8();
        let code = ch as u32;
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
}
