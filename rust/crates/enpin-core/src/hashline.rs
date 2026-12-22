//! Bit-for-bit Hashline parity with `src/edit/hashline.ts`.
//!
//! Computes the exact 2-hex-char FNV-1a 32-bit hash over UTF-16 code units of each line
//! (ignoring trailing `\r` / `\n`), folded to 8 bits.

const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";

/// FNV-1a 32-bit over UTF-16 code units (two rounds for units above 0xff), folded to 8 bits.
/// An ASCII line has one code unit per byte, so the scalar byte loop needs no `encode_utf16` iterator.
fn folded_hash(trimmed: &str) -> u8 {
    let mut h: u32 = 0x811c_9dc5;
    if trimmed.is_ascii() {
        for &b in trimmed.as_bytes() {
            h ^= b as u32;
            h = h.wrapping_mul(0x0100_0193);
        }
    } else {
        for unit in trimmed.encode_utf16() {
            h ^= (unit & 0xff) as u32;
            h = h.wrapping_mul(0x0100_0193);
            if unit > 0xff {
                h ^= (unit >> 8) as u32;
                h = h.wrapping_mul(0x0100_0193);
            }
        }
    }
    h ^= h >> 16;
    h ^= h >> 8;
    (h & 0xff) as u8
}

/// Compute the exact 2-hex-char line hash matching TypeScript `lineHash(line)`.
pub fn line_hash(line: &str) -> String {
    let trimmed = line.strip_suffix('\n').unwrap_or(line);
    let trimmed = trimmed.strip_suffix('\r').unwrap_or(trimmed);
    let b = folded_hash(trimmed);
    let mut out = String::with_capacity(2);
    out.push(HEX_CHARS[(b >> 4) as usize] as char);
    out.push(HEX_CHARS[(b & 0x0f) as usize] as char);
    out
}

/// Append the `line_hash` digits of `line` to `out` without allocating a temporary `String`.
/// The hot formatters (`format_hashlines_body`, `slice_lines_bounded`, `format_line_ranges`) emit one
/// digest per line, so this keeps their per-line path free of heap allocations.
pub fn push_line_hash(out: &mut String, line: &str) {
    let trimmed = line.strip_suffix('\n').unwrap_or(line);
    let trimmed = trimmed.strip_suffix('\r').unwrap_or(trimmed);
    let b = folded_hash(trimmed);
    out.push(HEX_CHARS[(b >> 4) as usize] as char);
    out.push(HEX_CHARS[(b & 0x0f) as usize] as char);
}

/// Parse a `"<1-based-line>:<2-hex>"` anchor into `(line, lowercase_hex)`.
pub fn parse_anchor(anchor: &str) -> Result<(usize, String), String> {
    let s = anchor.trim();
    let (line_part, hash_part) = s
        .split_once(':')
        .ok_or_else(|| format!("Invalid hashline anchor \"{anchor}\": expected \"<line>:<2-hex>\"."))?;
    let line: usize = line_part
        .trim()
        .parse()
        .map_err(|_| format!("Invalid line number in anchor \"{anchor}\"."))?;
    if line < 1 {
        return Err(format!("Line number must be >= 1 in anchor \"{anchor}\"."));
    }
    let hex = hash_part.trim().to_ascii_lowercase();
    if hex.len() != 2 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid 2-hex hash in anchor \"{anchor}\"."));
    }
    Ok((line, hex))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_hash_handles_ascii_chinese_and_crlf() {
        assert_eq!(line_hash("int a = 1;"), line_hash("int a = 1;\r\n"));
        assert_eq!(line_hash("// 电机控制"), line_hash("// 电机控制\n"));
        assert_eq!(line_hash("").len(), 2);
    }

    #[test]
    fn ascii_fast_path_matches_utf16_path_and_push_form() {
        // Reference FNV-1a over UTF-16 code units (the TypeScript algorithm), independent of the
        // ASCII byte fast path; non-ASCII inputs force the UTF-16 branch inside `folded_hash`.
        fn reference(line: &str) -> u8 {
            let mut h: u32 = 0x811c_9dc5;
            for unit in line.encode_utf16() {
                h ^= (unit & 0xff) as u32;
                h = h.wrapping_mul(0x0100_0193);
                if unit > 0xff {
                    h ^= (unit >> 8) as u32;
                    h = h.wrapping_mul(0x0100_0193);
                }
            }
            h ^= h >> 16;
            h ^= h >> 8;
            (h & 0xff) as u8
        }
        for line in ["", "a", "int a = 1;", "// \u{7535}\u{673a}", "emoji \u{1F600} pair", "mixed ascii \u{100} tail"] {
            assert_eq!(folded_hash(line), reference(line), "{line:?}");
            let mut pushed = String::new();
            push_line_hash(&mut pushed, line);
            assert_eq!(pushed, line_hash(line), "{line:?}");
            assert_eq!(pushed.len(), 2);
        }
        let mut pushed = String::from("");
        push_line_hash(&mut pushed, "x\r\n");
        assert_eq!(pushed, line_hash("x"));
    }
}
