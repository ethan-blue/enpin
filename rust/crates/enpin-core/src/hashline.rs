//! Bit-for-bit Hashline parity with `src/edit/hashline.ts`.
//!
//! Computes the exact 2-hex-char FNV-1a 32-bit hash over UTF-16 code units of each line
//! (ignoring trailing `\r` / `\n`), folded to 8 bits.

const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";

/// Compute the exact 2-hex-char line hash matching TypeScript `lineHash(line)`.
pub fn line_hash(line: &str) -> String {
    let trimmed = line.strip_suffix('\n').unwrap_or(line);
    let trimmed = trimmed.strip_suffix('\r').unwrap_or(trimmed);

    let mut h: u32 = 0x811c_9dc5;
    for unit in trimmed.encode_utf16() {
        h ^= (unit & 0xff) as u32;
        h = h.wrapping_mul(0x0100_0193);
        if unit > 0xff {
            h ^= (unit >> 8) as u32;
            h = h.wrapping_mul(0x0100_0193);
        }
    }
    h ^= h >> 16;
    h ^= h >> 8;
    let b = (h & 0xff) as usize;
    let mut out = String::with_capacity(2);
    out.push(HEX_CHARS[b >> 4] as char);
    out.push(HEX_CHARS[b & 0x0f] as char);
    out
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
}
