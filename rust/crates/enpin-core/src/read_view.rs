//! Bounded line-window views, multi-range slicing, strictly-budgeted outlines,
//! and embedded-C-aware symbol extraction (with `#if/#ifdef` preprocessor context).

use crate::hashline::line_hash;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const DEFAULT_MAX_VIEW_BYTES: usize = 48 * 1024;
const NOTICE_RESERVE_BYTES: usize = 192;
const MAX_OUTLINE_ITEMS: usize = 250;
const MAX_OUTLINE_LINE_LEN: usize = 140;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewResult {
    pub text: String,
    pub total_lines: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiTruncationDetails {
    pub content: String,
    pub truncated: bool,
    pub truncated_by: Option<String>,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub output_lines: usize,
    pub output_bytes: usize,
    pub last_line_partial: bool,
    pub first_line_exceeds_limit: bool,
    pub max_lines: usize,
    pub max_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiFormattedRead {
    pub text: String,
    pub truncated: bool,
    pub truncation: Option<PiTruncationDetails>,
}

fn format_pi_size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn format_hashlines_body(text: &str, start_line: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    let clean = if start_line == 1 {
        text.strip_prefix('\u{FEFF}').unwrap_or(text)
    } else {
        text
    };
    if clean.is_empty() {
        return String::new();
    }
    let bytes = clean.as_bytes();
    let mut out = String::with_capacity(clean.len() + 256);
    let mut pos = 0usize;
    let mut line = start_line;
    let mut first = true;
    while pos < bytes.len() {
        let nl = memchr::memchr(b'\n', &bytes[pos..]).map(|rel| pos + rel);
        let raw_end = nl.unwrap_or(bytes.len());
        let body_end = if raw_end > pos && bytes[raw_end - 1] == b'\r' {
            raw_end - 1
        } else {
            raw_end
        };
        let body = &clean[pos..body_end];
        if !first {
            out.push('\n');
        }
        first = false;
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{line}:{}|{body}", line_hash(body));
        line += 1;
        match nl {
            Some(i) => pos = i + 1,
            None => return out,
        }
    }
    out.push('\n');
    out
}

/// Exact parity formatter for Pi's `read` tool (`read.js` + `truncate.js`):
/// truncates directly in Rust to `max_lines` (2000) / `max_bytes` (50 KiB) without
/// copying or JSON-serializing multi-megabyte tails across FFI.
pub fn format_pi_read_view(
    text: &str,
    display_path: &str,
    offset: Option<usize>,
    limit: Option<usize>,
    hashlines: bool,
    max_lines: usize,
    max_bytes: usize,
) -> Result<PiFormattedRead, String> {
    let bytes = text.as_bytes();
    let start_line = offset.map(|o| o.saturating_sub(1)).unwrap_or(0);
    let start_line_display = start_line + 1;

    // Locate byte start of `start_line` and count total `\n`-separated segments in one SIMD scan.
    let mut line_idx = 0usize;
    let mut sel_start_byte: Option<usize> = if start_line == 0 { Some(0) } else { None };
    let mut sel_end_byte: Option<usize> = None;
    let end_line_cap = limit.map(|l| start_line.saturating_add(l));
    let mut total_newlines = 0usize;

    if limit == Some(0) {
        total_newlines = memchr::memchr_iter(b'\n', bytes).count();
        let total_file_lines = total_newlines + 1;
        if start_line >= total_file_lines {
            return Err(format!(
                "Offset {} is beyond end of file ({total_file_lines} lines total)",
                offset.unwrap_or(1)
            ));
        }
        let remaining = total_file_lines - start_line;
        let next_offset = start_line + 1;
        let out_text = if start_line < total_file_lines {
            format!("\n\n[{remaining} more lines in file. Use offset={next_offset} to continue.]")
        } else {
            String::new()
        };
        return Ok(PiFormattedRead {
            text: out_text,
            truncated: false,
            truncation: None,
        });
    }

    // Fast path when offset is unset/1 and limit is unset (most reads):
    // scan ONLY until caps are exceeded, then count remaining newlines with SIMD memchr.
    let mut selected_slice_end = bytes.len();
    let total_file_lines;

    if start_line == 0 && end_line_cap.is_none() {
        total_newlines = memchr::memchr_iter(b'\n', bytes).count();
        total_file_lines = total_newlines + 1;
    } else {
        for nl in memchr::memchr_iter(b'\n', bytes) {
            total_newlines += 1;
            line_idx += 1;
            if sel_start_byte.is_none() && line_idx == start_line {
                sel_start_byte = Some(nl + 1);
            }
            if let Some(cap) = end_line_cap {
                if sel_end_byte.is_none() && line_idx == cap {
                    sel_end_byte = Some(nl);
                }
            }
        }
        total_file_lines = total_newlines + 1;
        if start_line >= total_file_lines {
            return Err(format!(
                "Offset {} is beyond end of file ({total_file_lines} lines total)",
                offset.unwrap_or(1)
            ));
        }
        selected_slice_end = sel_end_byte.unwrap_or(bytes.len());
    }

    let sel_start = sel_start_byte.unwrap_or(bytes.len());
    let selected = &text[sel_start..selected_slice_end];
    let selected_bytes = selected.len();

    // `splitLinesForCounting` in Pi's truncate.js drops a single trailing empty line if `selected.ends_with('\n')`.
    let selected_lines_count = if selected.is_empty() {
        0usize
    } else {
        let sel_nls = if sel_start == 0 && selected_slice_end == bytes.len() {
            total_newlines
        } else {
            memchr::memchr_iter(b'\n', selected.as_bytes()).count()
        };
        if selected.ends_with('\n') {
            sel_nls
        } else {
            sel_nls + 1
        }
    };

    let end_line_actual = end_line_cap.map(|c| c.min(total_file_lines)).unwrap_or(total_file_lines);
    let user_limited_more = limit.is_some() && end_line_actual < total_file_lines;

    if selected_lines_count <= max_lines && selected_bytes <= max_bytes {
        let body = if hashlines {
            format_hashlines_body(selected, start_line_display)
        } else {
            selected.to_string()
        };
        let out_text = if user_limited_more {
            let remaining = total_file_lines - end_line_actual;
            let next_offset = end_line_actual + 1;
            format!("{body}\n\n[{remaining} more lines in file. Use offset={next_offset} to continue.]")
        } else {
            body
        };
        return Ok(PiFormattedRead {
            text: out_text,
            truncated: false,
            truncation: None,
        });
    }

    // Check if the first selected line alone exceeds `max_bytes`.
    let sel_raw = selected.as_bytes();
    let first_nl = memchr::memchr(b'\n', sel_raw);
    let first_line_bytes = first_nl.unwrap_or(sel_raw.len());
    if first_line_bytes > max_bytes {
        let out_text = format!(
            "[Line {start_line_display} is {}, exceeds {} limit. Use bash: sed -n '{start_line_display}p' {display_path} | head -c {max_bytes}]",
            format_pi_size(first_line_bytes),
            format_pi_size(max_bytes),
        );
        return Ok(PiFormattedRead {
            text: out_text,
            truncated: true,
            truncation: Some(PiTruncationDetails {
                content: String::new(),
                truncated: true,
                truncated_by: Some("bytes".into()),
                total_lines: selected_lines_count,
                total_bytes: selected_bytes,
                output_lines: 0,
                output_bytes: 0,
                last_line_partial: false,
                first_line_exceeds_limit: true,
                max_lines,
                max_bytes,
            }),
        });
    }

    // Collect complete lines up to `max_lines` and `max_bytes` using a single zero-copy prefix slice!
    let mut output_lines = 0usize;
    let mut output_bytes = 0usize;
    let mut prefix_end = 0usize;
    let mut pos = 0usize;
    let mut truncated_by = "lines";
    let body_limit = if selected.ends_with('\n') { sel_raw.len() - 1 } else { sel_raw.len() };

    while output_lines < max_lines && output_lines < selected_lines_count {
        let line_end = memchr::memchr(b'\n', &sel_raw[pos..body_limit])
            .map(|rel| pos + rel)
            .unwrap_or(body_limit);
        let line_len = line_end - pos;
        let needed = line_len + usize::from(output_lines > 0);
        if output_bytes + needed > max_bytes {
            truncated_by = "bytes";
            break;
        }
        output_bytes += needed;
        output_lines += 1;
        prefix_end = line_end;
        if line_end >= body_limit {
            break;
        }
        pos = line_end + 1;
    }
    if output_lines >= max_lines && output_bytes <= max_bytes {
        truncated_by = "lines";
    }

    let trunc_content = &selected[..prefix_end];
    let body = if hashlines {
        format_hashlines_body(trunc_content, start_line_display)
    } else {
        trunc_content.to_string()
    };
    let end_line_display = start_line_display + output_lines - 1;
    let next_offset = end_line_display + 1;
    let footer = if truncated_by == "lines" {
        format!("\n\n[Showing lines {start_line_display}-{end_line_display} of {total_file_lines}. Use offset={next_offset} to continue.]")
    } else {
        format!(
            "\n\n[Showing lines {start_line_display}-{end_line_display} of {total_file_lines} ({} limit). Use offset={next_offset} to continue.]",
            format_pi_size(max_bytes)
        )
    };
    let mut out_text = String::with_capacity(body.len() + footer.len());
    out_text.push_str(&body);
    out_text.push_str(&footer);

    Ok(PiFormattedRead {
        text: out_text,
        truncated: true,
        truncation: Some(PiTruncationDetails {
            content: trunc_content.to_string(),
            truncated: true,
            truncated_by: Some(truncated_by.into()),
            total_lines: selected_lines_count,
            total_bytes: selected_bytes,
            output_lines,
            output_bytes,
            last_line_partial: false,
            first_line_exceeds_limit: false,
            max_lines,
            max_bytes,
        }),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolEntry {
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub hash: String,
    pub guards: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolViewResult {
    pub text: String,
    pub found: bool,
    pub candidates: Vec<SymbolEntry>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub truncated: bool,
}

fn strip_leading_bom(text: &str) -> &str {
    text.strip_prefix('\u{FEFF}').unwrap_or(text)
}

fn split_lines_preserve_count(clean: &str) -> Vec<&str> {
    if clean.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<&str> = clean.split('\n').collect();
    if clean.ends_with('\n') && lines.last() == Some(&"") {
        lines.pop();
    }
    for l in &mut lines {
        if let Some(stripped) = l.strip_suffix('\r') {
            *l = stripped;
        }
    }
    lines
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Bounded 1-based line window reader enforcing a strict UTF-8 byte ceiling on every line.
pub fn slice_lines_bounded(
    text: &str,
    offset: usize,
    limit: usize,
    hashlines: bool,
    max_bytes: usize,
) -> ViewResult {
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();
    if total_lines == 0 {
        return ViewResult {
            text: String::new(),
            total_lines: 0,
            truncated: false,
        };
    }

    let start_line = offset.max(1);
    if start_line > total_lines {
        return ViewResult {
            text: format!("[Offset {start_line} exceeds file length ({total_lines} lines)]"),
            total_lines,
            truncated: false,
        };
    }

    let max_lines = limit.max(1);
    let budget = max_bytes.saturating_sub(NOTICE_RESERVE_BYTES).max(256);
    let mut out = String::with_capacity(budget.min(64 * 1024));
    let mut emitted = 0usize;
    let mut truncated = false;

    let end_idx = (start_line - 1 + max_lines).min(total_lines);
    for idx in (start_line - 1)..end_idx {
        let ln = idx + 1;
        let body = lines[idx];
        let formatted = if hashlines {
            format!("{ln}:{}|{body}", line_hash(body))
        } else {
            body.to_string()
        };
        let extra = formatted.len() + if emitted > 0 { 1 } else { 0 };
        if out.len() + extra > budget {
            if emitted == 0 {
                let prefix = truncate_utf8_prefix(&formatted, budget.saturating_sub(4));
                out.push_str(prefix);
                out.push('…');
                emitted = 1;
            }
            truncated = true;
            break;
        }
        if emitted > 0 {
            out.push('\n');
        }
        out.push_str(&formatted);
        emitted += 1;
    }

    let last_shown = start_line - 1 + emitted;
    if last_shown < total_lines {
        truncated = true;
        out.push_str(&format!(
            "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Use offset={} or ranges=[[a,b],...] to continue.]",
            last_shown + 1
        ));
    }

    ViewResult {
        text: out,
        total_lines,
        truncated,
    }
}

/// Multi-range 1-based inclusive slicer, strictly bounded by `max_bytes`.
pub fn format_line_ranges(
    text: &str,
    ranges: &[(usize, usize)],
    hashlines: bool,
    max_bytes: usize,
) -> Result<ViewResult, String> {
    if ranges.is_empty() {
        return Err("ranges must be a non-empty array of [startLine, endLine] pairs.".into());
    }
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();

    let mut parsed: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (i, &(s, e)) in ranges.iter().enumerate() {
        if s < 1 || e < s {
            return Err(format!("ranges[{i}] [{s}, {e}] is invalid (require 1 <= start <= end)."));
        }
        if total_lines == 0 || s > total_lines {
            continue;
        }
        parsed.push((s, e.min(total_lines)));
    }
    parsed.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(parsed.len());
    for (s, e) in parsed {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + 1 {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        merged.push((s, e));
    }

    let budget = max_bytes.saturating_sub(NOTICE_RESERVE_BYTES).max(256);
    let mut out = String::new();
    let mut truncated = false;

    'outer: for (ri, &(s, e)) in merged.iter().enumerate() {
        if ri > 0 {
            let sep = "\n---";
            if out.len() + sep.len() > budget {
                truncated = true;
                break;
            }
            out.push_str(sep);
        }
        let header = format!("[L{s}..L{e} / {total_lines}]");
        if !out.is_empty() {
            out.push('\n');
        }
        if out.len() + header.len() > budget {
            truncated = true;
            break;
        }
        out.push_str(&header);

        for ln in s..=e {
            let body = lines[ln - 1];
            let row = if hashlines {
                format!("{ln}:{}|{body}", line_hash(body))
            } else {
                body.to_string()
            };
            if out.len() + 1 + row.len() > budget {
                truncated = true;
                break 'outer;
            }
            out.push('\n');
            out.push_str(&row);
        }
    }

    if truncated {
        out.push_str("\n[truncated to view budget; request narrower ranges]");
    }
    Ok(ViewResult {
        text: out,
        total_lines,
        truncated,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LangFamily {
    C,
    Js,
    Py,
    Rust,
    Go,
    Java,
    Md,
    Other,
}

fn detect_lang(file_path: &Path) -> LangFamily {
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "ino" => LangFamily::C,
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" => LangFamily::Js,
        "py" | "pyi" => LangFamily::Py,
        "rs" => LangFamily::Rust,
        "go" => LangFamily::Go,
        "java" | "kt" | "cs" => LangFamily::Java,
        "md" | "mdx" => LangFamily::Md,
        _ => LangFamily::Other,
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn extract_c_symbol_name(trimmed: &str) -> Option<String> {
    if let Some(rest) = trimmed.strip_prefix("#define") {
        let rest = rest.trim_start();
        let name: String = rest
            .bytes()
            .take_while(|&b| is_ident_char(b))
            .map(|b| b as char)
            .collect();
        return if name.is_empty() { None } else { Some(name) };
    }
    // struct / enum / union / typedef
    for kw in ["struct ", "enum ", "union "] {
        if let Some(pos) = trimmed.find(kw) {
            let after = trimmed[pos + kw.len()..].trim_start();
            let name: String = after
                .bytes()
                .take_while(|&b| is_ident_char(b))
                .map(|b| b as char)
                .collect();
            if !name.is_empty() && name != "{" {
                return Some(name);
            }
        }
    }
    // Function definition/declaration: identifier immediately before '('
    if let Some(paren) = trimmed.find('(') {
        let before = trimmed[..paren].trim_end();
        let rev: String = before
            .bytes()
            .rev()
            .take_while(|&b| is_ident_char(b))
            .map(|b| b as char)
            .collect();
        let name: String = rev.chars().rev().collect();
        if !name.is_empty()
            && !matches!(
                name.as_str(),
                "if" | "for" | "while" | "switch" | "catch" | "return" | "sizeof" | "else" | "do"
            )
        {
            return Some(name);
        }
    }
    None
}

fn extract_generic_symbol_name(trimmed: &str, lang: LangFamily) -> Option<String> {
    match lang {
        LangFamily::C => extract_c_symbol_name(trimmed),
        LangFamily::Rust => {
            for kw in ["fn ", "struct ", "enum ", "trait ", "type ", "mod ", "const "] {
                if let Some(pos) = trimmed.find(kw) {
                    let after = trimmed[pos + kw.len()..].trim_start();
                    let name: String = after
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            None
        }
        LangFamily::Py => {
            for kw in ["def ", "class ", "async def "] {
                if let Some(rest) = trimmed.strip_prefix(kw) {
                    let name: String = rest
                        .trim_start()
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            None
        }
        LangFamily::Js | LangFamily::Go | LangFamily::Java | LangFamily::Other => {
            for kw in ["function ", "class ", "interface ", "type ", "func ", "const ", "let "] {
                if let Some(pos) = trimmed.find(kw) {
                    let after = trimmed[pos + kw.len()..].trim_start();
                    let name: String = after
                        .bytes()
                        .take_while(|&b| is_ident_char(b))
                        .map(|b| b as char)
                        .collect();
                    if !name.is_empty() {
                        return Some(name);
                    }
                }
            }
            extract_c_symbol_name(trimmed)
        }
        LangFamily::Md => {
            if trimmed.starts_with('#') {
                Some(trimmed.trim_start_matches('#').trim().to_string())
            } else {
                None
            }
        }
    }
}

/// Match declaration prefixes only. A callback passed to a call does not name the result.
fn js_alias_or_arrow(line: &str) -> bool {
    static DECL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    DECL.get_or_init(|| {
        regex::Regex::new(concat!(
            r"^(?:export\s+)?(?:declare\s+)?(?:",
            r"type\s+[A-Za-z_$][\w$]*(?:<[^>]+>)?\s*=",
            r"|const\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s*)?",
            r"(?:<[^>]+>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=>)",
        )).expect("valid JS declaration pattern")
    }).is_match(line)
}

/// JS-only regex-literal gate (port of the Node scanner's `canStartJsRegex`): a `/` starts
/// a regex literal after an operator, `(`/`[`/`{`, a regex-position keyword, or at line
/// start — never after a plain identifier, where `/` is division.
fn can_start_js_regex(bytes: &[u8], slash_idx: usize, prev_non_space: u8, prev_non_space_idx: i64) -> bool {
    if matches!(
        prev_non_space,
        0 | b'(' | b'[' | b'{' | b',' | b';' | b':' | b'=' | b'!' | b'&' | b'|' | b'?' | b'~' | b'^' | b'+' | b'-'
            | b'*' | b'%' | b'<' | b'>'
    ) {
        return true;
    }
    if prev_non_space_idx >= 0 && is_ident_char(prev_non_space) {
        let mut start = prev_non_space_idx as usize;
        while start > 0 && is_ident_char(bytes[start - 1]) {
            start -= 1;
        }
        // Only these keywords are followed by a regex literal rather than an operand.
        matches!(
            &bytes[start..prev_non_space_idx as usize + 1],
            b"return" | b"case" | b"throw" | b"typeof" | b"void" | b"delete" | b"in" | b"of" | b"await"
                | b"yield" | b"else"
        )
    } else {
        slash_idx == 0
    }
}

/// JS-only regex-literal skip (port of `skipJsRegexLiteral`): find the closing `/` while
/// honoring `\` escapes and `[...]` classes; returns `start_slash` when unclosed, so the
/// caller falls back to treating the `/` as an ordinary character.
fn skip_js_regex_literal(bytes: &[u8], start_slash: usize) -> usize {
    let mut in_class = false;
    let mut i = start_slash + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'[' => {
                in_class = true;
                i += 1;
            }
            b']' => {
                in_class = false;
                i += 1;
            }
            b'/' if !in_class => return i,
            _ => i += 1,
        }
    }
    start_slash
}

/// Fast comment/string/brace-aware structural symbol extractor shared by `outline`, `read_symbol`, and the hot Symbol Index.
pub fn extract_all_symbols(text: &str, file_path: &Path) -> (usize, Vec<SymbolEntry>) {
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();
    if total_lines == 0 {
        return (0, Vec::new());
    }

    let lang = detect_lang(file_path);
    let c_like = matches!(
        lang,
        LangFamily::C | LangFamily::Js | LangFamily::Rust | LangFamily::Go | LangFamily::Java
    );

    let mut symbols: Vec<SymbolEntry> = Vec::new();
    let mut guard_stack: Vec<String> = Vec::new();
    let mut open_braces: Vec<(usize, i32, bool)> = Vec::new(); // (sym_idx, target_depth, opened)
    let mut brace_depth: i32 = 0;
    let mut in_block_comment = false;
    // JS template-literal state: inside a backtick template (spans lines), plus the brace
    // depths where its `${...}` interpolations opened so the matching `}` resumes the template.
    let mut in_template = false;
    let mut template_braces: Vec<i32> = Vec::new();

    for (idx, &body) in lines.iter().enumerate() {
        let ln = idx + 1;
        let trimmed = body.trim_start();

        if lang == LangFamily::C && !in_block_comment && trimmed.starts_with('#') {
            let after_hash = trimmed[1..].trim_start();
            if after_hash.starts_with("if") {
                let g = format!("L{ln}: {}", truncate_utf8_prefix(trimmed, 120));
                guard_stack.push(g);
            } else if after_hash.starts_with("elif") || after_hash.starts_with("else") {
                let g = format!("L{ln}: {}", truncate_utf8_prefix(trimmed, 120));
                if let Some(top) = guard_stack.last_mut() {
                    *top = g;
                }
            } else if after_hash.starts_with("endif") {
                guard_stack.pop();
            }
        }

        let brace_before = brace_depth;
        let started_in_comment = in_block_comment;
        let started_in_template = in_template;
        let mut has_code = false;

        if c_like {
            let bytes = body.as_bytes();
            let mut i = 0;
            let mut in_str: u8 = 0;
            // Previous non-space byte on this line (0 = none yet); drives the JS regex-vs-division call.
            let mut prev_non_space: u8 = 0;
            let mut prev_non_space_idx: i64 = -1;
            while i < bytes.len() {
                if in_block_comment {
                    if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        in_block_comment = false;
                        i += 2;
                    } else {
                        i += 1;
                    }
                    continue;
                }
                // Inside a JS template literal: only `\` escapes, `${` interpolations, and the
                // closing backtick are significant; everything else (including `//` and `/*`)
                // is template text and never touches comment, string, or brace state.
                if in_template {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                        template_braces.push(brace_depth);
                        brace_depth += 1;
                        in_template = false;
                        prev_non_space = b'{';
                        prev_non_space_idx = i as i64 + 1;
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'`' {
                        in_template = false;
                        prev_non_space = b'"';
                        prev_non_space_idx = i as i64;
                    }
                    i += 1;
                    continue;
                }
                if in_str != 0 {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == in_str {
                        prev_non_space = in_str;
                        prev_non_space_idx = i as i64;
                        in_str = 0;
                    }
                    i += 1;
                    continue;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                    break;
                }
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    in_block_comment = true;
                    i += 2;
                    continue;
                }
                let b = bytes[i];
                // JS regex literals: skip the whole `/.../` so braces, quotes, and `//`/`/*`
                // sequences inside the pattern never corrupt string/brace state.
                if lang == LangFamily::Js
                    && b == b'/'
                    && can_start_js_regex(bytes, i, prev_non_space, prev_non_space_idx)
                {
                    let end = skip_js_regex_literal(bytes, i);
                    if end > i {
                        has_code = true;
                        i = end;
                        prev_non_space = b'/';
                        prev_non_space_idx = i as i64;
                        i += 1;
                        continue;
                    }
                    // Unclosed: not a regex literal; treat the `/` as ordinary code.
                }
                // JS template literals: backtick strings span lines and nest `${...}` code.
                if lang == LangFamily::Js && b == b'`' {
                    in_template = true;
                    has_code = true;
                    i += 1;
                    continue;
                }
                if b == b'"' || b == b'\'' {
                    in_str = b;
                    has_code = true;
                } else if b == b'{' {
                    brace_depth += 1;
                    has_code = true;
                } else if b == b'}' {
                    if brace_depth > 0 {
                        brace_depth -= 1;
                    }
                    has_code = true;
                    if template_braces.last().is_some_and(|&d| d == brace_depth) {
                        template_braces.pop();
                        in_template = true;
                    }
                } else if !b.is_ascii_whitespace() {
                    has_code = true;
                }
                if !b.is_ascii_whitespace() {
                    prev_non_space = b;
                    prev_non_space_idx = i as i64;
                }
                i += 1;
            }

            // Close open brace-delimited symbols
            let mut k = open_braces.len();
            while k > 0 {
                k -= 1;
                let (sym_idx, target_depth, opened) = open_braces[k];
                if !opened && brace_depth > target_depth {
                    open_braces[k].2 = true;
                } else if !opened && brace_depth == target_depth && trimmed.contains(';') {
                    open_braces.remove(k);
                    continue;
                }
                if open_braces[k].2 && brace_depth <= target_depth {
                    if ln > symbols[sym_idx].start_line {
                        symbols[sym_idx].end_line = ln;
                    }
                    open_braces.remove(k);
                }
            }

            if started_in_comment || started_in_template || !has_code {
                continue;
            }
        }

        if trimmed.is_empty() || body.len() > 400 {
            continue;
        }

        let is_decl = match lang {
            LangFamily::C => {
                if trimmed.starts_with("#define ") {
                    true
                } else if brace_before == 0 && !trimmed.starts_with('#') {
                    let has_paren = trimmed.contains('(');
                    let looks_type = trimmed.starts_with("typedef ")
                        || trimmed.starts_with("struct ")
                        || trimmed.starts_with("enum ")
                        || trimmed.starts_with("union ");
                    let is_ctrl = trimmed.starts_with("if")
                        || trimmed.starts_with("for")
                        || trimmed.starts_with("while")
                        || trimmed.starts_with("switch")
                        || trimmed.starts_with("return")
                        || trimmed.starts_with("else");
                    let ends_stmt_call = trimmed.ends_with(';') && !trimmed.contains(' ') && !looks_type;
                    !is_ctrl && !ends_stmt_call && (has_paren || looks_type)
                } else {
                    false
                }
            }
            LangFamily::Rust => {
                brace_before <= 1
                    && (trimmed.contains("fn ")
                        || trimmed.contains("struct ")
                        || trimmed.contains("enum ")
                        || trimmed.contains("trait ")
                        || trimmed.starts_with("impl ")
                        || trimmed.starts_with("pub impl "))
            }
            LangFamily::Py => {
                trimmed.starts_with("def ")
                    || trimmed.starts_with("async def ")
                    || trimmed.starts_with("class ")
            }
            LangFamily::Js => {
                brace_before <= 1
                    && (trimmed.contains("function ")
                        || trimmed.contains("class ")
                        || trimmed.contains("interface ")
                        || trimmed.starts_with("export ")
                        || js_alias_or_arrow(trimmed))
            }
            LangFamily::Go => trimmed.starts_with("func ") || trimmed.starts_with("type "),
            LangFamily::Java => {
                brace_before <= 1
                    && (trimmed.contains("class ")
                        || trimmed.contains("interface ")
                        || (trimmed.contains('(') && !trimmed.starts_with("if") && !trimmed.starts_with("for")))
            }
            LangFamily::Md => trimmed.starts_with('#'),
            LangFamily::Other => {
                trimmed.starts_with("function ")
                    || trimmed.starts_with("def ")
                    || trimmed.starts_with("fn ")
                    || trimmed.starts_with("class ")
                    || trimmed.starts_with('#')
            }
        };

        if !is_decl {
            continue;
        }

        let Some(name) = extract_generic_symbol_name(trimmed, lang) else {
            continue;
        };

        let display = if body.len() > MAX_OUTLINE_LINE_LEN {
            format!("{}…", truncate_utf8_prefix(body, MAX_OUTLINE_LINE_LEN - 3))
        } else {
            body.to_string()
        };

        let sym_idx = symbols.len();
        symbols.push(SymbolEntry {
            name,
            start_line: ln,
            end_line: ln,
            signature: display,
            hash: line_hash(body),
            guards: guard_stack.clone(),
        });

        if c_like && !trimmed.starts_with('#') {
            let opened = brace_depth > brace_before;
            let single_line = !opened && body.contains('{') && body.contains('}');
            if !single_line {
                open_braces.push((sym_idx, brace_before, opened));
            }
        }
    }

    (total_lines, symbols)
}

/// Strictly-budgeted structural outline (never overflows `max_bytes`, sets `truncated` accurately).
pub fn build_file_outline(
    text: &str,
    file_path: &Path,
    offset: Option<usize>,
    limit: Option<usize>,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> ViewResult {
    let (total_lines, symbols) = extract_all_symbols(text, file_path);
    build_file_outline_from_symbols(text, total_lines, &symbols, offset, limit, encoding_label, max_bytes)
}

/// Zero-reparse outline builder reusing a version-validated cached symbol list.
pub fn build_file_outline_from_symbols(
    text: &str,
    total_lines: usize,
    symbols: &[SymbolEntry],
    offset: Option<usize>,
    limit: Option<usize>,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> ViewResult {
    if total_lines == 0 {
        return ViewResult {
            text: "[outline: 0 lines (empty file)]".into(),
            total_lines: 0,
            truncated: false,
        };
    }

    let enc_tag = encoding_label
        .filter(|s| !s.is_empty())
        .map(|s| format!(" · {s}"))
        .unwrap_or_default();
    let min_line = offset.unwrap_or(1).max(1);
    let max_items = limit.unwrap_or(MAX_OUTLINE_ITEMS).clamp(1, MAX_OUTLINE_ITEMS);
    let budget = max_bytes.max(256);

    let visible: Vec<&SymbolEntry> = symbols.iter().filter(|s| s.start_line >= min_line).collect();
    if visible.is_empty() {
        if min_line > 1 && !symbols.is_empty() {
            return ViewResult {
                text: format!(
                    "[outline: no symbols from L{min_line}..{total_lines} ({} total symbols{enc_tag})]",
                    symbols.len()
                ),
                total_lines,
                truncated: false,
            };
        }
        return slice_lines_bounded(text, 1, 10, true, budget);
    }

    let range_tag = if min_line > 1 { format!(" from L{min_line}") } else { String::new() };
    let header = format!(
        "[outline: {total_lines} lines, {} symbols{range_tag}{enc_tag}; use read(ranges) or edit(hashlines)]",
        symbols.len()
    );
    let body_budget = budget
        .saturating_sub(header.len())
        .saturating_sub(NOTICE_RESERVE_BYTES)
        .max(128);

    let mut rows: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut budget_clipped = false;
    let take_limit = visible.len().min(max_items);

    for sym in &visible[..take_limit] {
        let range_suffix = if sym.end_line > sym.start_line {
            format!("  [..{}]", sym.end_line)
        } else {
            String::new()
        };
        let row = format!("{}:{}|{}{range_suffix}", sym.start_line, sym.hash, sym.signature);
        let row_bytes = row.len() + 1;
        if !rows.is_empty() && used + row_bytes > body_budget {
            budget_clipped = true;
            break;
        }
        if rows.is_empty() && row_bytes > body_budget {
            rows.push(format!("{}…", truncate_utf8_prefix(&row, body_budget.saturating_sub(4))));
            budget_clipped = true;
            break;
        }
        used += row_bytes;
        rows.push(row);
    }

    let emitted = rows.len();
    let omitted = visible.len().saturating_sub(emitted);
    let truncated = omitted > 0 || budget_clipped;
    let extra = if omitted > 0 {
        let next_offset = visible[emitted.saturating_sub(1)].start_line + 1;
        format!("\n... ({omitted} more symbols omitted; pass offset={next_offset})")
    } else {
        String::new()
    };

    ViewResult {
        text: format!("{header}\n{}{extra}", rows.join("\n")),
        total_lines,
        truncated,
    }
}

/// Extract exact symbol body + enclosing `#if/#ifdef` guards; returns ALL candidates on multi-branch definitions.
pub fn extract_symbol_view(
    text: &str,
    file_path: &Path,
    symbol_name: &str,
    hashlines: bool,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> SymbolViewResult {
    let (_, all) = extract_all_symbols(text, file_path);
    extract_symbol_view_from_symbols(text, &all, symbol_name, hashlines, encoding_label, max_bytes)
}

/// Zero-reparse symbol extractor reusing a version-validated cached symbol list.
pub fn extract_symbol_view_from_symbols(
    text: &str,
    all_symbols: &[SymbolEntry],
    symbol_name: &str,
    hashlines: bool,
    encoding_label: Option<&str>,
    max_bytes: usize,
) -> SymbolViewResult {
    let candidates: Vec<SymbolEntry> = all_symbols
        .iter()
        .filter(|s| s.name == symbol_name)
        .cloned()
        .collect();
    let enc_tag = encoding_label
        .filter(|s| !s.is_empty())
        .map(|s| format!(" · {s}"))
        .unwrap_or_default();

    if candidates.is_empty() {
        return SymbolViewResult {
            text: format!(
                "[symbol: \"{symbol_name}\" not found{enc_tag}. Use outline=true or grep to locate it.]"
            ),
            found: false,
            candidates: Vec::new(),
            start_line: None,
            end_line: None,
            truncated: false,
        };
    }

    if candidates.len() > 1 {
        let header = format!(
            "[symbol: \"{symbol_name}\" has {} candidates{enc_tag}; pass ranges=[[start,end]] to read a specific branch]",
            candidates.len()
        );
        let budget = max_bytes
            .saturating_sub(header.len())
            .saturating_sub(NOTICE_RESERVE_BYTES)
            .max(128);
        let mut rows = Vec::new();
        let mut used = 0usize;
        let mut truncated = false;
        for c in &candidates {
            let guard_str = if c.guards.is_empty() {
                String::new()
            } else {
                format!("  [guards: {}]", c.guards.join(" > "))
            };
            let row = format!("L{}..L{}: {}{guard_str}", c.start_line, c.end_line, c.signature.trim());
            if !rows.is_empty() && used + row.len() + 1 > budget {
                truncated = true;
                break;
            }
            used += row.len() + 1;
            rows.push(row);
        }
        let extra = if truncated {
            format!("\n... ({} more candidates omitted)", candidates.len() - rows.len())
        } else {
            String::new()
        };
        return SymbolViewResult {
            text: format!("{header}\n{}{extra}", rows.join("\n")),
            found: true,
            candidates,
            start_line: None,
            end_line: None,
            truncated,
        };
    }

    let c = &candidates[0];
    let guard_prefix = if c.guards.is_empty() {
        String::new()
    } else {
        format!("[guards: {}]\n", c.guards.join(" > "))
    };
    let header = format!("[symbol: {symbol_name} L{}..L{}{enc_tag}]\n{guard_prefix}", c.start_line, c.end_line);
    let range_budget = max_bytes.saturating_sub(header.len()).max(256);
    let sliced = format_line_ranges(text, &[(c.start_line, c.end_line)], hashlines, range_budget)
        .unwrap_or(ViewResult {
            text: String::new(),
            total_lines: 0,
            truncated: false,
        });
    SymbolViewResult {
        text: format!("{header}{}", sliced.text),
        found: true,
        start_line: Some(c.start_line),
        end_line: Some(c.end_line),
        truncated: sliced.truncated,
        candidates,
    }
}

#[cfg(test)]
mod pi_read_view_tests {
    use super::*;

    #[test]
    fn pi_read_view_handles_empty_small_offset_limit_and_oob() {
        let empty = format_pi_read_view("", "empty.c", None, None, false, 2000, 50 * 1024).unwrap();
        assert_eq!(empty.text, "");
        assert!(!empty.truncated);
        assert!(empty.truncation.is_none());

        let text = "line1\nline2\nline3\nline4\nline5";
        let full = format_pi_read_view(text, "small.c", None, None, false, 2000, 50 * 1024).unwrap();
        assert_eq!(full.text, text);
        assert!(!full.truncated);

        let sliced = format_pi_read_view(text, "small.c", Some(2), Some(2), false, 2000, 50 * 1024).unwrap();
        assert!(!sliced.truncated);
        assert!(sliced.text.starts_with("line2\nline3\n\n[2 more lines in file. Use offset=4 to continue.]"));

        let err = format_pi_read_view(text, "small.c", Some(6), None, false, 2000, 50 * 1024).unwrap_err();
        assert!(err.contains("Offset 6 is beyond end of file (5 lines total)"), "{err}");
    }

    #[test]
    fn pi_read_view_truncates_by_lines_bytes_and_first_line_limit() {
        let many_lines = (1..=2500).map(|i| format!("row_{i:04}")).collect::<Vec<_>>().join("\n");
        let by_lines = format_pi_read_view(&many_lines, "many.c", None, None, false, 2000, 50 * 1024).unwrap();
        assert!(by_lines.truncated);
        let tr = by_lines.truncation.as_ref().unwrap();
        assert_eq!(tr.truncated_by.as_deref(), Some("lines"));
        assert_eq!(tr.output_lines, 2000);
        assert!(by_lines.text.contains("Showing lines 1-2000 of 2500. Use offset=2001 to continue."));

        let wide_lines = (1..=400).map(|i| format!("L{i:03}_{}", "x".repeat(300))).collect::<Vec<_>>().join("\n");
        let by_bytes = format_pi_read_view(&wide_lines, "wide.c", None, None, false, 2000, 50 * 1024).unwrap();
        assert!(by_bytes.truncated);
        let trb = by_bytes.truncation.as_ref().unwrap();
        assert_eq!(trb.truncated_by.as_deref(), Some("bytes"));
        assert!(trb.output_bytes <= 50 * 1024);
        assert!(by_bytes.text.contains("50.0KB limit). Use offset="), "{}", by_bytes.text);

        let huge_first = format!("{}\nsecond\n", "a".repeat(60 * 1024));
        let first_ex = format_pi_read_view(&huge_first, "huge.c", None, None, false, 2000, 50 * 1024).unwrap();
        assert!(first_ex.truncated);
        let trf = first_ex.truncation.as_ref().unwrap();
        assert!(trf.first_line_exceeds_limit);
        assert!(first_ex.text.contains("exceeds 50.0KB limit"), "{}", first_ex.text);
    }

    #[test]
    fn pi_read_view_hashlines_strips_bom_and_crlf() {
        let text = "\u{FEFF}alpha\r\nbeta\r\n";
        let out = format_pi_read_view(text, "bom.c", None, None, true, 2000, 50 * 1024).unwrap();
        assert!(!out.truncated);
        assert!(!out.text.contains('\r'));
        let lines: Vec<&str> = out.text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("1:") && lines[0].ends_with("|alpha"), "{lines:?}");
        assert!(lines[1].starts_with("2:") && lines[1].ends_with("|beta"), "{lines:?}");
    }
}
