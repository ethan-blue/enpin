//! Bounded line-window views, multi-range slicing, strictly-budgeted outlines,
//! and embedded-C-aware symbol extraction (with `#if/#ifdef` preprocessor context).

use crate::hashline::{line_hash, push_line_hash};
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

/// Append the decimal digits of `n` to `out` (no `fmt` dispatch, no temporary buffer allocation).
fn push_decimal(out: &mut String, mut n: usize) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    // The slice holds ASCII digits only, so the check cannot fail.
    out.push_str(std::str::from_utf8(&buf[i..]).expect("decimal digits are ASCII"));
}

/// Number of decimal digits of `n` (`1` for zero), matching what `push_decimal` emits.
fn decimal_len(mut n: usize) -> usize {
    let mut d = 1;
    while n >= 10 {
        n /= 10;
        d += 1;
    }
    d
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
        push_decimal(&mut out, line);
        out.push(':');
        push_line_hash(&mut out, body);
        out.push('|');
        out.push_str(body);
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

/// Line count of `clean`: `\n`-separated segments, where a trailing newline does not add an empty line.
fn count_lines(clean: &str) -> usize {
    if clean.is_empty() {
        return 0;
    }
    memchr::memchr_iter(b'\n', clean.as_bytes()).count() + usize::from(!clean.ends_with('\n'))
}

/// First `max` lines of `clean` (all when fewer), each without a trailing `\r`; the vector is sized
/// exactly, and `\r` stripping is skipped for files without any CR.
fn split_lines_prefix(clean: &str, max: usize) -> Vec<&str> {
    if clean.is_empty() || max == 0 {
        return Vec::new();
    }
    let take = count_lines(clean).min(max);
    let has_cr = memchr::memchr(b'\r', clean.as_bytes()).is_some();
    let mut lines: Vec<&str> = Vec::with_capacity(take);
    for (i, l) in clean.split('\n').enumerate() {
        if i >= take {
            break;
        }
        lines.push(if has_cr { l.strip_suffix('\r').unwrap_or(l) } else { l });
    }
    lines
}

fn split_lines_preserve_count(clean: &str) -> Vec<&str> {
    split_lines_prefix(clean, usize::MAX)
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

/// Notice replacing a line too wide for `max_bytes`; quotes the raw line size and the full budget (TS parity).
fn first_line_exceeds_notice(ln: usize, line_bytes: usize, max_bytes: usize) -> String {
    format!(
        "[Line {ln} is {}, exceeds {} limit. Use grep or inspect smaller slices.]",
        format_pi_size(line_bytes),
        format_pi_size(max_bytes)
    )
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
    let total_lines = count_lines(clean);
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
    // Only the window itself is materialized; `total_lines` already came from one SIMD scan.
    let lines = split_lines_prefix(clean, end_idx);
    for idx in (start_line - 1)..end_idx {
        let ln = idx + 1;
        let body = lines[idx];
        // Row width: `<line>:<2-hex>|<body>`; the budget check must see the exact emitted size.
        let row_len = if hashlines { decimal_len(ln) + 4 + body.len() } else { body.len() };
        let extra = row_len + usize::from(emitted > 0);
        if out.len() + extra > budget {
            if emitted == 0 {
                // A line that cannot fit whole is reported, never emitted as a partial prefix (TS `sliceLinesBounded`).
                return ViewResult {
                    text: first_line_exceeds_notice(ln, body.len(), max_bytes),
                    total_lines,
                    truncated: true,
                };
            }
            truncated = true;
            break;
        }
        if emitted > 0 {
            out.push('\n');
        }
        if hashlines {
            push_decimal(&mut out, ln);
            out.push(':');
            push_line_hash(&mut out, body);
            out.push('|');
        }
        out.push_str(body);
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
    let total_lines = count_lines(clean);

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

    // Only lines up to the last requested range are materialized.
    let lines = split_lines_prefix(clean, merged.last().map_or(0, |&(_, e)| e));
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
            // Row width: `<line>:<2-hex>|<body>`; the budget check must see the exact emitted size.
            let row_len = if hashlines { decimal_len(ln) + 4 + body.len() } else { body.len() };
            if out.len() + 1 + row_len > budget {
                truncated = true;
                break 'outer;
            }
            out.push('\n');
            if hashlines {
                push_decimal(&mut out, ln);
                out.push(':');
                push_line_hash(&mut out, body);
                out.push('|');
            }
            out.push_str(body);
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
    Shell,
    Cmake,
    Ruby,
    Lua,
    Elixir,
    Sql,
    Schema,
    Css,
    Config,
    Other,
}

struct LangInfo {
    family: LangFamily,
    /// Headers (`.h`/`.hpp`/`.hh`/`.hxx`) and `.d.ts` files also declare symbols with a trailing `;`.
    is_header: bool,
    /// `.vue`/`.svelte` single-file components expose `<template>`/`<script>`/`<style>` blocks.
    is_markup_script: bool,
}

fn detect_lang(file_path: &Path) -> LangInfo {
    let base = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let family = match base.as_str() {
        "cmakelists.txt" => LangFamily::Cmake,
        "makefile" | "gnumakefile" => LangFamily::Shell,
        _ => match ext.as_str() {
            "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "ino" | "s" | "asm" => LangFamily::C,
            "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" | "vue" | "svelte" => LangFamily::Js,
            "py" | "pyi" => LangFamily::Py,
            "rs" => LangFamily::Rust,
            "go" => LangFamily::Go,
            "java" | "kt" | "kts" | "cs" | "scala" | "swift" | "php" | "dart" => LangFamily::Java,
            "md" | "mdx" | "markdown" | "rst" => LangFamily::Md,
            "cmake" => LangFamily::Cmake,
            "sh" | "bash" | "zsh" | "ps1" | "psm1" | "bat" | "cmd" | "mk" => LangFamily::Shell,
            "rb" | "rake" => LangFamily::Ruby,
            "lua" => LangFamily::Lua,
            "ex" | "exs" => LangFamily::Elixir,
            "sql" => LangFamily::Sql,
            "proto" | "graphql" | "gql" => LangFamily::Schema,
            "css" | "scss" | "sass" | "less" => LangFamily::Css,
            "json" | "jsonc" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf" | "properties" => LangFamily::Config,
            _ => LangFamily::Other,
        },
    };
    LangInfo {
        family,
        is_header: matches!(ext.as_str(), "h" | "hpp" | "hh" | "hxx") || base.ends_with(".d.ts"),
        is_markup_script: matches!(ext.as_str(), "vue" | "svelte"),
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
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

/// Compiles one declaration regex per process. Every pattern is a literal, so a failure is a build-time bug.
macro_rules! decl_regex {
    ($($(#[$meta:meta])* fn $name:ident = $pattern:expr;)*) => {
        $(
            $(#[$meta])*
            fn $name() -> &'static regex::Regex {
                static CELL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                CELL.get_or_init(|| regex::Regex::new(&$pattern).expect("static declaration regex is valid"))
            }
        )*
    };
}

/// ECMAScript identifier: Unicode ID_Start/ID_Continue plus `$` and ZWNJ/ZWJ (mirrors `src/read-view.ts`).
macro_rules! js_ident {
    () => {
        r"[\p{ID_Start}$_][\p{ID_Continue}$\u{200C}\u{200D}]*"
    };
}

/// Method names may additionally start with `#` (private class members).
macro_rules! js_method_ident {
    () => {
        r"[#\p{ID_Start}$_][\p{ID_Continue}$\u{200C}\u{200D}]*"
    };
}

decl_regex! {
    /// Control-flow keywords that open blocks but never name a symbol.
    fn control_kw_re = r"^(?:if|for|while|switch|else|return|case|goto|do|sizeof|catch|throw|delete|new|typeof|await|yield|assert|elif|except|try|finally|with|match)\b";
    /// C/C++ declarations complete on one line: `#define`, `typedef`, storage-class/`struct` headers, `ret name(...)`.
    fn c_single_decl_re = r"^(?:#\s*define\s+[A-Za-z_][0-9A-Za-z_]*|typedef\s|(?:static|inline|extern|const|volatile|unsigned|signed|struct|enum|union|class|namespace)\b[^;]{1,120}(?:\([^;]*\)\s*(?:\{|const\b|$)|\{)|template\s*<[^>]{1,120}>|[A-Za-z_][0-9A-Za-z_]*(?:\s*\*+)?\s+[A-Za-z_~][0-9A-Za-z_]*(?:::[A-Za-z_~][0-9A-Za-z_]*)?\s*\([^;]*\)\s*(?:\{|$))";
    /// `static int foo(`: return type, whitespace, then the function name directly before `(`.
    fn c_qualified_sig_start_re = r"^(?:(?:static|inline|extern|virtual|explicit|constexpr|consteval|friend|const|volatile|unsigned|signed|struct|enum|union)\s+)*[A-Za-z_][0-9A-Za-z_]*(?:::[A-Za-z_][0-9A-Za-z_]*)*(?:<[^>\n]{1,60}>)?(?:\s*[*&]+)?\s+[A-Za-z_~][0-9A-Za-z_]*(?:::[A-Za-z_~][0-9A-Za-z_]*)?\s*\(";
    /// `foo(` or `~Foo(` at line start: constructor, destructor, or second line of a two-line return type.
    fn c_ctor_dtor_start_re = r"^(?:(?:virtual|explicit|inline|constexpr)\s+)*~?[A-Za-z_][0-9A-Za-z_]*(?:::[A-Za-z_~][0-9A-Za-z_]*)?\s*\(";
    /// A bare (qualified) return type such as `static inline void` on the line before a function name.
    fn c_return_type_only_re = r"^(?:(?:static|inline|extern|virtual|constexpr|const|volatile|unsigned|signed|struct|enum|union)\s+)*[A-Za-z_][0-9A-Za-z_]*(?:::[A-Za-z_][0-9A-Za-z_]*)*(?:\s*[*&]+)?$";
    /// Indented C++ `class`/`struct`/`enum`/`namespace` header inside an enclosing type body.
    fn c_indented_type_re = r"^(?:  |\t)(?:virtual\s+|static\s+|inline\s+|explicit\s+|const\s+)*(?:class|struct|enum|namespace)\b";
    /// C++ type header whose `{` opens a scope where indented method declarations are symbols.
    fn c_type_scope_re = r"^(?:template\s*<[^>]{1,120}>\s*)?(?:(?:virtual|static|inline|explicit|const|export)\s+)*(?:class|struct|namespace)\b";
    /// Unqualified `name(args) {` call-shaped line inside a type scope.
    fn c_plain_call_re = r"^[A-Za-z_][0-9A-Za-z_]*\s*\([^)]*\)\s*\{";
    fn c_storage_class_re = r"^(?:virtual|static|inline|explicit|constexpr|friend)\b";
    /// `} name_t;`: the closing line of an anonymous `typedef struct {` supplies the typedef name.
    fn c_closing_typedef_name_re = r"^\}\s*([A-Za-z_][0-9A-Za-z_]*)\s*;";
    /// Tail tokens that continue a declaration onto the next line (Allman brace, `const`, `-> T`).
    fn allman_tail_re = r"^(?:const|noexcept|override|final|throws\b|where\b|:\s*\S|->\s*\S)";
    fn js_decl_re = concat!(
        r"^ {0,4}(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+",
        js_ident!(),
        r"(?:<[^>\n]{1,60}>)?\s*=|enum\b|namespace\b|const\s+",
        js_ident!(),
        r"\s*=\s*(?:async\s*)?(?:\([^)]*\)|",
        js_ident!(),
        r")\s*=>|const\s+",
        js_ident!(),
        r"\s*=\s*(?:async\s+)?function\b)"
    );
    /// `const name = async (`: an arrow function whose parameter list may span lines.
    fn js_arrow_start_re = concat!(
        r"^ {0,4}(?:export\s+)?const\s+",
        js_ident!(),
        r"(?:\s*:\s*[^=\n]{1,80})?\s*=\s*(?:async\s+)?(?:<[^>\n]{1,60}>)?\s*\("
    );
    /// Indented class/object method: `  async execute(`, `  static create(`, `  get value(`.
    fn js_method_start_re = concat!(
        r"^(?: {2,8}|\t{1,3})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*\*?",
        js_method_ident!(),
        r"(?:<[^>\n]{1,60}>)?\s*\("
    );
    fn vue_block_re = r"(?i)^<(?:template|script|style)(?:\s|>)";
    fn java_type_re = r"^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|data|value|inline|virtual|async|partial|readonly|extern|unsafe|fileprivate|mutating|nonmutating)\s+)*(?:class|interface|enum|record|struct|object|trait|protocol|extension|actor|namespace|delegate|fun|func|function|def)\b";
    /// Modifier-led method header: `  public static List<String> loadAll(`.
    fn java_method_start_re = r"^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|suspend|inline|virtual|async|native|default|fileprivate)\s+)+[^(;={]{1,100}\s+[A-Za-z_][0-9A-Za-z_]*(?:<[^>\n]{1,60}>)?\s*\(";
    fn java_throws_tail_re = r"^(?:throws|where)\b";
    fn go_decl_re = r"^(?:func\s+|type\s+[A-Za-z_][0-9A-Za-z_]*\b|package\s+)";
    fn generic_decl_re = r"^(?:export\s+)?(?:async\s+)?(?:function|class|def|func|fn|struct|interface|type)\s+[0-9A-Za-z_]+";
    /// ECMAScript identifier at the start of a string (the same class as `JS_IDENT` in `src/read-view.ts`).
    fn js_ident_re = js_ident!();
    /// Identifier without `$` at the start of a string; Unicode-aware like the ECMAScript class.
    fn word_ident_re = r"[\p{ID_Start}_][\p{ID_Continue}\u{200C}\u{200D}]*";
    /// Identifier ending a string (the method name before `(`); a JS `#` is not part of the name.
    fn js_ident_at_end_re = r"[\p{ID_Start}$_][\p{ID_Continue}$\u{200C}\u{200D}]*$";
    fn word_ident_at_end_re = r"[\p{ID_Start}_][\p{ID_Continue}\u{200C}\u{200D}]*$";
    /// Shell functions, `name() {` definitions, and make-style `target:` labels (never `:=`).
    fn shell_decl_re = r"^(?:function\s+[A-Za-z_][0-9A-Za-z_]*|[A-Za-z_][0-9A-Za-z_]*\s*\(\s*\)\s*\{?|[A-Za-z0-9_./-]+:(?:[^=]|$))";
    fn cmake_decl_re = r"(?i)^(?:project|add_executable|add_library|function|macro|set_target_properties)\s*\(";
    fn ruby_decl_re = r"^\s*(?:module|class|def)\s+[A-Za-z_][0-9A-Za-z_]*";
    fn lua_decl_re = r"^\s*(?:local\s+)?function\s+[A-Za-z_][0-9A-Za-z_.:]*";
    fn elixir_decl_re = r"^\s*(?:defmodule|defprotocol|defimpl|defmacro|defmacrop|defstruct|defp|def)\s+[A-Za-z_][0-9A-Za-z_]*";
    fn sql_decl_re = r"(?i)^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?(?:materialized\s+)?(?:table|view|index|function|procedure|trigger|type|schema)\b";
    fn schema_decl_re = r"^\s*(?:message|service|rpc|enum|oneof|type|interface|input|union|scalar|query|mutation|subscription|extend\s+type)\s+[A-Za-z_][0-9A-Za-z_]*";
    fn css_decl_re = r"^(?:@(?:media|keyframes|mixin|layer|supports|font-face)\b|[.#A-Za-z_*:\[][^{;]{0,100}\{\s*$)";
    fn config_decl_re = r#"^(?:\[[^\]\n]{1,120}\]|"[^"\n]{1,100}"\s*:|  "[^"\n]{1,100}"\s*:|[^\s":#;][^:\n]{0,80}\s*:(?:\s|$))"#;
    /// `key:` of a config entry (optionally quoted) or the `[section]` name.
    fn config_key_re = r#"^\[([^\]]{1,120})\]|^\s*"?([^"\s:]{1,100})"?\s*:"#;
    /// Object created by `CREATE [OR REPLACE] ... <kind> name`.
    fn sql_object_name_re = r#"(?i)^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?(?:materialized\s+)?(?:table|view|index|function|procedure|trigger|type|schema)\s+(?:if\s+not\s+exists\s+)?[`"]?([A-Za-z_][0-9A-Za-z_.$]*)"#;
}

// ------------------------------------------------------------------------------------------------
// Byte-level fast paths for the per-line declaration regexes above. A helper either decides the exact
// regex result (every class it touches is ASCII) or applies a necessary condition before the regex
// runs. Whenever a non-ASCII byte sits where a Unicode class (`\b`, `\s`, identifier categories) decides
// the outcome, the regex stays the single source of truth.
// ------------------------------------------------------------------------------------------------

/// ASCII alphanumeric or `_` (the ASCII members of the regex `\w`/identifier continue classes).
#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// `s` after one leading keyword of `keywords` plus its `\b`; `None` when no keyword is a prefix.
/// A keyword followed by a non-ASCII byte yields `None` as well, since the Unicode `\b` must decide.
fn after_keyword_boundary<'a>(s: &'a str, keywords: &[&str]) -> Option<Option<&'a str>> {
    let mut unicode_tail = false;
    for kw in keywords {
        if let Some(rest) = s.strip_prefix(kw) {
            match rest.as_bytes().first() {
                None => return Some(Some(rest)),
                Some(&b) if b.is_ascii() => {
                    if !is_word_byte(b) {
                        return Some(Some(rest));
                    }
                }
                Some(_) => unicode_tail = true,
            }
        }
    }
    unicode_tail.then_some(None)
}

/// `^(?:k1|k2|…)\b` for `s`, bypassing the regex engine unless a non-ASCII byte follows a keyword.
fn matches_keyword_boundary(s: &str, keywords: &[&str], re: &regex::Regex) -> bool {
    match after_keyword_boundary(s, keywords) {
        Some(Some(_)) => true,
        Some(None) => re.is_match(s),
        None => false,
    }
}

/// `s` after a leading keyword of `keywords` and its `\s+`; `None` when no such keyword is a prefix.
/// `\s` is Unicode whitespace, which `char::is_whitespace` defines identically.
fn strip_keyword_ws<'a>(s: &'a str, keywords: &[&str]) -> Option<&'a str> {
    for kw in keywords {
        if let Some(rest) = s.strip_prefix(kw) {
            if let Some(after) = strip_one_ws_run(rest) {
                return Some(after);
            }
        }
    }
    None
}

/// `s` with its leading whitespace run removed, or `None` when `s` does not start with whitespace.
fn strip_one_ws_run(s: &str) -> Option<&str> {
    let c = s.chars().next()?;
    c.is_whitespace().then(|| s[c.len_utf8()..].trim_start())
}

/// `(?:(?:mods)\s+)*(?:kws)\b` applied to `s`: `None` when a keyword is followed by a non-ASCII byte.
fn modifiers_then_keyword(mut s: &str, mods: &[&str], kws: &[&str]) -> Option<bool> {
    while let Some(after) = strip_keyword_ws(s, mods) {
        s = after;
    }
    after_keyword_boundary(s, kws).map(|rest| rest.is_some())
}

/// Control-flow keywords in `control_kw_re`, dispatched on the first two bytes so an unrelated line
/// costs two byte compares instead of a regex call.
fn is_control_kw(s: &str) -> bool {
    let b = s.as_bytes();
    let keywords: &[&str] = match (b.first().copied().unwrap_or(0), b.get(1).copied().unwrap_or(0)) {
        (b'i', b'f') => &["if"],
        (b'f', b'o') => &["for"],
        (b'f', b'i') => &["finally"],
        (b'w', b'h') => &["while"],
        (b'w', b'i') => &["with"],
        (b's', b'w') => &["switch"],
        (b's', b'i') => &["sizeof"],
        (b'e', b'l') => &["else", "elif"],
        (b'e', b'x') => &["except"],
        (b'r', b'e') => &["return"],
        (b'c', b'a') => &["case", "catch"],
        (b'g', b'o') => &["goto"],
        (b'd', b'o') => &["do"],
        (b'd', b'e') => &["delete"],
        (b'n', b'e') => &["new"],
        (b't', b'y') => &["typeof"],
        (b't', b'h') => &["throw"],
        (b't', b'r') => &["try"],
        (b'a', b'w') => &["await"],
        (b'a', b's') => &["assert"],
        (b'y', b'i') => &["yield"],
        (b'm', b'a') => &["match"],
        _ => return false,
    };
    matches_keyword_boundary(s, keywords, control_kw_re())
}

const RUST_ITEM_QUALIFIERS: [&str; 4] = ["default", "const", "async", "unsafe"];

/// Exact `rust_decl_re` (`^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|impl|mod|type|macro_rules!|static)(?:[^0-9A-Za-z_]|$)`):
/// ordered optional qualifiers, then an item keyword ending at a non-identifier byte. Every class
/// involved is ASCII or Unicode whitespace, so no regex is needed at runtime.
fn is_rust_decl(body: &str) -> bool {
    let mut s = body.trim_start();
    if let Some(rest) = s.strip_prefix("pub") {
        let after_group = match rest.strip_prefix('(') {
            Some(after) => match after.find(')') {
                Some(close) => &after[close + 1..],
                // The optional group fails, leaving `pub` at the keyword position: not an item keyword.
                None => return false,
            },
            None => rest,
        };
        match strip_one_ws_run(after_group) {
            Some(after) => s = after,
            None => return false,
        }
    }
    // Each qualifier is optional and may occur once, in this order (no keyword shares its first byte).
    for qualifier in RUST_ITEM_QUALIFIERS {
        if s.as_bytes().first() == Some(&qualifier.as_bytes()[0]) {
            if let Some(after) = strip_keyword_ws(s, &[qualifier]) {
                s = after;
            }
        }
    }
    if s.as_bytes().first() == Some(&b'e') {
        if let Some(after) = strip_keyword_ws(s, &["extern"]) {
            s = after;
            if let Some(quoted) = s.strip_prefix('"') {
                if let Some(close) = quoted.find('"') {
                    if let Some(after) = strip_one_ws_run(&quoted[close + 1..]) {
                        s = after;
                    }
                }
            }
        }
    }
    let first = s.as_bytes().first().copied().unwrap_or(0);
    let candidates: &[&str] = match first {
        b'f' => &["fn"],
        b's' => &["struct", "static"],
        b'e' => &["enum"],
        b't' => &["trait", "type"],
        b'i' => &["impl"],
        b'm' => &["mod", "macro_rules!"],
        _ => return false,
    };
    candidates.iter().any(|kw| {
        s.strip_prefix(kw)
            .is_some_and(|rest| rest.as_bytes().first().is_none_or(|b| !is_word_byte(*b)))
    })
}

/// Exact `py_decl_re`: `(async\s+)?(def|class)\s+` then an ASCII identifier start.
fn is_py_decl(body: &str) -> bool {
    let mut s = body.trim_start();
    if let Some(rest) = s.strip_prefix("async") {
        let Some(after) = strip_one_ws_run(rest) else { return false };
        let Some(after) = strip_keyword_ws(after, &["def"]) else { return false };
        s = after;
    } else if let Some(after) = strip_keyword_ws(s, &["def", "class"]) {
        s = after;
    } else {
        return false;
    }
    s.as_bytes().first().is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
}

/// Exact `md_decl_re`: one to six `#`, whitespace, then any non-whitespace character.
fn is_md_decl(body: &str) -> bool {
    let hashes = body.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return false;
    }
    let rest = &body[hashes..];
    let trimmed = rest.trim_start();
    trimmed.len() < rest.len() && !trimmed.is_empty()
}

/// Exact `go_decl_re`; only a non-ASCII byte after the `type` name needs the regex for `\b`.
fn is_go_decl(body: &str) -> bool {
    if let Some(rest) = body.strip_prefix("func") {
        return strip_one_ws_run(rest).is_some();
    }
    if let Some(rest) = body.strip_prefix("package") {
        return strip_one_ws_run(rest).is_some();
    }
    let Some(after) = body.strip_prefix("type").and_then(|rest| strip_one_ws_run(rest)) else {
        return false;
    };
    let bytes = after.as_bytes();
    if !bytes.first().is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_') {
        return false;
    }
    let end = bytes.iter().position(|b| !is_word_byte(*b)).unwrap_or(bytes.len());
    match bytes.get(end) {
        None => true,
        Some(&b) if b.is_ascii() => true,
        Some(_) => go_decl_re().is_match(body),
    }
}

/// `c_type_scope_re` / `c_indented_type_re` share one modifier chain (`virtual\s+` …) before a type
/// keyword; `None` means a non-ASCII byte follows the keyword and the regex must decide.
const C_TYPE_MODIFIERS: [&str; 6] = ["virtual", "static", "inline", "explicit", "const", "export"];
const C_TYPE_KEYWORDS: [&str; 3] = ["class", "struct", "namespace"];
const C_INDENTED_MODIFIERS: [&str; 5] = ["virtual", "static", "inline", "explicit", "const"];
const C_INDENTED_KEYWORDS: [&str; 4] = ["class", "struct", "enum", "namespace"];

/// Exact `c_type_scope_re`: optional `template <…>` header, modifiers, then a type keyword.
fn is_c_type_scope(trimmed: &str) -> bool {
    let mut s = trimmed;
    if let Some(rest) = s.strip_prefix("template") {
        // `\s*<[^>]{1,120}>\s*`: the first `>` must follow 1..=120 non-`>` characters.
        let Some(after_lt) = rest.trim_start().strip_prefix('<') else {
            return false;
        };
        let mut chars = 0usize;
        let mut cut = None;
        for (i, c) in after_lt.char_indices() {
            if c == '>' {
                cut = Some(i);
                break;
            }
            chars += 1;
            if chars > 120 {
                break;
            }
        }
        let Some(cut) = cut else { return false };
        if cut == 0 {
            return false;
        }
        s = after_lt[cut + 1..].trim_start();
    }
    match modifiers_then_keyword(s, &C_TYPE_MODIFIERS, &C_TYPE_KEYWORDS) {
        Some(found) => found,
        None => c_type_scope_re().is_match(trimmed),
    }
}

/// Exact `c_indented_type_re`: two spaces or one tab, modifiers, then a type keyword.
fn is_c_indented_type(body: &str) -> bool {
    let s = match (body.strip_prefix("  "), body.strip_prefix('\t')) {
        (Some(rest), _) => rest,
        (None, Some(rest)) => rest,
        (None, None) => return false,
    };
    match modifiers_then_keyword(s, &C_INDENTED_MODIFIERS, &C_INDENTED_KEYWORDS) {
        Some(found) => found,
        None => c_indented_type_re().is_match(body),
    }
}

/// `js_method_start_re` needs an indentation of two spaces or a tab and a parameter list.
fn js_method_may_start(body: &str) -> bool {
    (body.starts_with("  ") || body.starts_with('\t')) && memchr::memchr(b'(', body.as_bytes()).is_some()
}

/// After at most four leading spaces, the first two bytes must match one of the openings of the
/// `js_decl_re` alternatives (`export`, `declare`, `abstract`, `async`, `function`, `class`, `interface`,
/// `type`, `enum`, `namespace`, `const`).
fn js_decl_may_start(body: &str) -> bool {
    let mut s = body;
    let mut spaces = 0;
    while spaces < 4 && s.starts_with(' ') {
        s = &s[1..];
        spaces += 1;
    }
    let b = s.as_bytes();
    matches!(
        (b.first().copied().unwrap_or(0), b.get(1).copied().unwrap_or(0)),
        (b'e', b'x')
            | (b'd', b'e')
            | (b'a', b'b')
            | (b'a', b's')
            | (b'f', b'u')
            | (b'c', b'l')
            | (b'i', b'n')
            | (b't', b'y')
            | (b'e', b'n')
            | (b'n', b'a')
            | (b'c', b'o')
    )
}

/// After at most four leading spaces, `js_arrow_start_re` must see `const` or `export`.
fn js_arrow_may_start(body: &str) -> bool {
    let mut s = body;
    let mut spaces = 0;
    while spaces < 4 && s.starts_with(' ') {
        s = &s[1..];
        spaces += 1;
    }
    s.starts_with("const") || s.starts_with("export")
}

/// Exact `c_qualified_tail_re` (`^(?:const|override|final|noexcept)`, no word boundary).
fn is_c_qualified_tail(tail: &str) -> bool {
    match tail.as_bytes().first() {
        Some(b'c') => tail.starts_with("const"),
        Some(b'o') => tail.starts_with("override"),
        Some(b'f') => tail.starts_with("final"),
        Some(b'n') => tail.starts_with("noexcept"),
        _ => false,
    }
}

/// Exact `c_storage_class_re` (`^(?:virtual|static|inline|explicit|constexpr|friend)\b`).
fn is_c_storage_class(trimmed: &str) -> bool {
    matches_keyword_boundary(
        trimmed,
        &["virtual", "static", "inline", "explicit", "constexpr", "friend"],
        c_storage_class_re(),
    )
}

/// Exact `c_ternary_call_re` (`^:\s*[A-Za-z_$][0-9A-Za-z_$]*\s*\(`).
fn is_c_ternary_call(tail: &str) -> bool {
    let Some(after) = tail.strip_prefix(':') else { return false };
    let bytes = after.trim_start().as_bytes();
    if !bytes.first().is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_' || *b == b'$') {
        return false;
    }
    let end = bytes
        .iter()
        .position(|b| !(b.is_ascii_alphanumeric() || *b == b'_' || *b == b'$'))
        .unwrap_or(bytes.len());
    after.trim_start()[end..].trim_start().starts_with('(')
}

/// Exact `allman_tail_re`; only `throws\b`/`where\b` before a non-ASCII byte need the regex.
fn is_allman_tail(tail: &str) -> bool {
    if tail.starts_with("const") || tail.starts_with("noexcept") || tail.starts_with("override") || tail.starts_with("final") {
        return true;
    }
    if tail.starts_with("throws") || tail.starts_with("where") {
        return matches_keyword_boundary(tail, &["throws", "where"], allman_tail_re());
    }
    if let Some(after) = tail.strip_prefix(':') {
        return !after.trim_start().is_empty();
    }
    if let Some(after) = tail.strip_prefix("->") {
        return !after.trim_start().is_empty();
    }
    false
}

/// Leading `(...)` group of `s` including both delimiters; `s` itself when it does not start with `(`.
fn skip_paren_group(s: &str) -> &str {
    if !s.starts_with('(') {
        return s;
    }
    let mut depth = 0i32;
    for (i, c) in s.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return &s[i + 1..];
                }
            }
            _ => {}
        }
    }
    s
}

/// Leading `<...>` group of `s` including both delimiters; `s` itself when it does not start with `<`.
fn skip_angle_group(s: &str) -> &str {
    if !s.starts_with('<') {
        return s;
    }
    let mut depth = 0i32;
    for (i, c) in s.char_indices() {
        match c {
            '<' => depth += 1,
            '>' => {
                depth -= 1;
                if depth == 0 {
                    return &s[i + 1..];
                }
            }
            _ => {}
        }
    }
    s
}

/// `s` with a trailing `// comment` removed and trailing whitespace trimmed.
fn strip_line_comment(s: &str) -> &str {
    let cut = s.find("//").unwrap_or(s.len());
    s[..cut].trim_end()
}

/// `utf16_len(s) > max_units` without counting past the limit. Every scalar needs at most as many
/// UTF-16 units as UTF-8 bytes, so a short byte length already proves `false` (the common case:
/// this guard runs on every code line of every outline).
fn utf16_len_exceeds(s: &str, max_units: usize) -> bool {
    if s.len() <= max_units {
        return false;
    }
    let mut units = 0usize;
    for c in s.chars() {
        units += c.len_utf16();
        if units > max_units {
            return true;
        }
    }
    false
}

/// Longest prefix of `s` fitting `max_units` UTF-16 code units without splitting a scalar.
fn truncate_utf16_prefix(s: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max_units {
            return &s[..i];
        }
    }
    s
}

/// `s` with `word` and the following whitespace removed when `s` starts with that whole word.
fn strip_word<'a>(s: &'a str, word: &str) -> Option<&'a str> {
    let rest = s.strip_prefix(word)?;
    if rest.as_bytes().first().is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_') {
        return None;
    }
    Some(rest.trim_start())
}

/// Byte offset of the first whole-word occurrence of `word` in `s`. Candidates come from a SIMD scan
/// for the first byte; the word and boundary checks are byte-based exactly like `match_indices`.
fn find_word(s: &str, word: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let needle = word.as_bytes();
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    for pos in memchr::memchr_iter(*needle.first()?, bytes) {
        if bytes[pos..].starts_with(needle)
            && (pos == 0 || !is_ident(bytes[pos - 1]))
            && bytes.get(pos + needle.len()).is_none_or(|b| !is_ident(*b))
        {
            return Some(pos);
        }
    }
    None
}

/// Leftmost whole-word occurrence of any of `words` in `s` as `(position, word)`: the position-wise
/// minimum of `find_word` over the list, from one pass instead of one scan per word. Two list words
/// cannot both be whole words at one position unless one is a prefix of the other, which the trailing
/// boundary check then excludes, so the result never depends on list order.
fn find_word_any<'a>(s: &'a str, words: &[&'a str]) -> Option<(usize, &'a str)> {
    let bytes = s.as_bytes();
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    for pos in 0..bytes.len() {
        if pos > 0 && is_ident(bytes[pos - 1]) {
            continue;
        }
        for word in words {
            let needle = word.as_bytes();
            if needle[0] == bytes[pos]
                && bytes[pos..].starts_with(needle)
                && bytes.get(pos + needle.len()).is_none_or(|b| !is_ident(*b))
            {
                return Some((pos, word));
            }
        }
    }
    None
}

/// Leading identifier of `s` (`$` allowed only when `dollar`); empty when `s` does not start with one.
/// Uses the same Unicode `ID_Start`/`ID_Continue` classes as the declaration regexes, so combining
/// marks and non-ASCII names extract exactly as they match. An all-ASCII identifier is decided bytewise;
/// a non-ASCII byte at either edge defers to the regex, whose classes remain the source of truth.
fn leading_ident(s: &str, dollar: bool) -> &str {
    let bytes = s.as_bytes();
    let is_start = |b: u8| b.is_ascii_alphabetic() || b == b'_' || (dollar && b == b'$');
    let is_continue = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || (dollar && b == b'$');
    match bytes.first() {
        None => "",
        Some(&b) if b < 0x80 => {
            if !is_start(b) {
                return "";
            }
            let end = bytes.iter().position(|&b| b >= 0x80 || !is_continue(b)).unwrap_or(bytes.len());
            if bytes.get(end).is_some_and(|&b| b >= 0x80) {
                // The run stops at a non-ASCII byte that may still be `ID_Continue`.
                return leading_ident_re(s, dollar);
            }
            &s[..end]
        }
        Some(_) => leading_ident_re(s, dollar),
    }
}

fn leading_ident_re(s: &str, dollar: bool) -> &str {
    let re = if dollar { js_ident_re() } else { word_ident_re() };
    re.find(s).filter(|m| m.start() == 0).map_or("", |m| m.as_str())
}

/// Leading run of ECMAScript identifier characters.
fn js_ident(s: &str) -> &str {
    leading_ident(s, true)
}

/// `s` without a trailing balanced `<...>` group (generic parameters such as `compute<T>`).
fn strip_trailing_angle_group(s: &str) -> &str {
    if !s.ends_with('>') {
        return s;
    }
    let mut depth = 0i32;
    for (i, c) in s.char_indices().rev() {
        match c {
            '>' => depth += 1,
            '<' => {
                depth -= 1;
                if depth == 0 {
                    return s[..i].trim_end();
                }
            }
            _ => {}
        }
    }
    s
}

/// Identifier ending a string (the method name before `(`); a JS `#` is not part of the name.
/// ASCII-only input is decided bytewise: the maximal `[A-Za-z0-9_$]*` run at the end, minus leading
/// characters that cannot start an identifier. A non-ASCII byte adjoining the run defers to the regex.
fn ident_at_end(before: &str, js: bool) -> &str {
    let bytes = before.as_bytes();
    let is_start = |b: u8| b.is_ascii_alphabetic() || b == b'_' || (js && b == b'$');
    let is_continue = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || (js && b == b'$');
    let Some(&last) = bytes.last() else { return "" };
    if last >= 0x80 {
        return ident_at_end_re(before, js);
    }
    if !is_continue(last) {
        return "";
    }
    let mut start = bytes.len();
    while start > 0 && bytes[start - 1] < 0x80 && is_continue(bytes[start - 1]) {
        start -= 1;
    }
    if start > 0 && bytes[start - 1] >= 0x80 {
        return ident_at_end_re(before, js);
    }
    while start < bytes.len() && !is_start(bytes[start]) {
        start += 1;
    }
    &before[start..]
}

fn ident_at_end_re(before: &str, js: bool) -> &str {
    let re = if js { js_ident_at_end_re() } else { word_ident_at_end_re() };
    re.find(before).map_or("", |m| m.as_str())
}

/// Identifier immediately before the first `(` of `s` (whitespace, a leading `~`, generic parameters,
/// and a JS `#` excluded).
fn ident_before_paren(s: &str, js: bool) -> Option<String> {
    let paren = s.find('(')?;
    let before = strip_trailing_angle_group(s[..paren].trim_end());
    named(ident_at_end(before, js))
}

fn named(name: &str) -> Option<String> {
    (!name.is_empty()).then(|| name.to_string())
}

/// Reserved words that may precede `(` but never name a symbol.
const JS_RESERVED: [&str; 23] = [
    "function", "class", "return", "if", "for", "while", "switch", "catch", "typeof", "new", "delete", "void", "do",
    "else", "in", "of", "instanceof", "await", "yield", "case", "throw", "with", "default",
];

/// JS/TS: `function`/`class`/`type` names, else `const name =`, else the method name before `(`.
fn js_name(trimmed: &str) -> Option<String> {
    const KEYWORDS: [&str; 6] = ["function", "class", "interface", "enum", "namespace", "type"];
    let keyword = find_word_any(trimmed, &KEYWORDS);
    // `const name = function g() {}` binds `name`; the named function expression is not the outer symbol.
    if let Some(const_pos) = find_word(trimmed, "const").filter(|p| keyword.is_none_or(|(k, _)| *p < k)) {
        if let Some(name) = named(js_ident(trimmed[const_pos + 5..].trim_start())) {
            return Some(name);
        }
    }
    if let Some((pos, kw)) = &keyword {
        let after = trimmed[pos + kw.len()..].trim_start();
        let after = if *kw == "function" { after.trim_start_matches('*').trim_start() } else { after };
        if let Some(name) = named(js_ident(after)) {
            return Some(name);
        }
    }
    let name = ident_before_paren(trimmed, true)?;
    (!JS_RESERVED.contains(&name.as_str())).then_some(name)
}

/// Rust: the item name; `impl` resolves to the self type (after ` for ` when present).
fn rust_name(trimmed: &str) -> Option<String> {
    let mut rest = trimmed;
    loop {
        rest = rest.trim_start();
        if let Some(after) = strip_word(rest, "pub") {
            rest = skip_paren_group(after);
        } else if let Some(after) = strip_word(rest, "default") {
            rest = after;
        } else if let Some(after) = strip_word(rest, "extern") {
            let after = after.trim_start();
            rest = match after.find('"').and_then(|q| after[q + 1..].find('"').map(|e| q + 1 + e + 1)) {
                Some(end) => &after[end..],
                None => after,
            };
        } else if let Some(after) = strip_word(rest, "async") {
            rest = after;
        } else if let Some(after) = strip_word(rest, "unsafe") {
            rest = after;
        } else if let Some(after) = strip_word(rest, "const") {
            // `const fn`/`const impl` are qualifiers; `const NAME: T = ...` is the item itself.
            let next = leading_ident(after.trim_start(), false);
            if matches!(next, "fn" | "impl" | "extern" | "unsafe" | "async") {
                rest = after;
                continue;
            }
            break;
        } else {
            break;
        }
    }
    for kw in ["fn", "struct", "enum", "trait", "mod", "type", "static", "const"] {
        if let Some(after) = strip_word(rest, kw) {
            return named(leading_ident(after.trim_start(), false));
        }
    }
    if let Some(after) = strip_word(rest, "macro_rules") {
        return named(leading_ident(after.trim_start().trim_start_matches('!').trim_start(), false));
    }
    if let Some(after) = strip_word(rest, "impl") {
        return rust_impl_self_type(after);
    }
    None
}

/// Self type of an `impl` header: `impl<T> Display for Vec<T>` -> `Vec`, `impl Motor` -> `Motor`.
fn rust_impl_self_type(after_impl: &str) -> Option<String> {
    let head_end = after_impl.find(['{', ';']).unwrap_or(after_impl.len());
    let head = after_impl[..head_end].trim_end();
    let head = match head.rfind(" for ") {
        Some(pos) => &head[pos + 5..],
        None => head,
    }
    .trim();
    let head = skip_angle_group(head);
    let head = head.trim_start_matches(|c: char| c == '&' || c == '*' || c == '(' || c.is_whitespace());
    let end = head
        .find(['<', '>', ')', ','])
        .unwrap_or_else(|| head.find(char::is_whitespace).unwrap_or(head.len()));
    named(head[..end].trim_end().rsplit("::").next().unwrap_or(""))
}

/// C/C++: `#define NAME`, typedef declarator (`typedef int (*cb)(int)` -> `cb`), type header, or `name(`.
fn c_name(trimmed: &str) -> Option<String> {
    if let Some(after_hash) = trimmed.strip_prefix('#') {
        return strip_word(after_hash.trim_start(), "define").and_then(|rest| named(leading_ident(rest, false)));
    }
    if let Some(after) = strip_word(trimmed, "typedef") {
        if let Some(statement) = trimmed.strip_suffix(';') {
            // Complete typedef: the declarator inside `(*name)` for function pointers, else the last identifier.
            if let Some(paren) = after.find('(') {
                let inner = after[paren + 1..].trim_start().trim_start_matches('*').trim_start();
                if let Some(name) = named(leading_ident(inner, false)) {
                    return Some(name);
                }
            }
            let last = statement
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .rfind(|t| !t.is_empty() && !t.as_bytes()[0].is_ascii_digit())?;
            return named(last);
        }
        // Incomplete multi-line typedef: `typedef struct tag` is addressed by its tag, while
        // `typedef struct {` takes its name from the closing `} name;` line.
        for kw in ["struct", "enum", "union"] {
            if let Some(pos) = find_word(after, kw) {
                let mut rest = after[pos + kw.len()..].trim_start();
                for inner in ["class", "struct"] {
                    if let Some(next) = strip_word(rest, inner) {
                        rest = next;
                    }
                }
                if let Some(name) = named(leading_ident(rest, false)) {
                    return Some(name);
                }
            }
        }
        return None;
    }
    for kw in ["struct", "enum", "union", "class", "namespace"] {
        if let Some(pos) = find_word(trimmed, kw) {
            let mut after = trimmed[pos + kw.len()..].trim_start();
            // `enum class Color` / `enum struct Color`.
            for inner in ["class", "struct"] {
                if let Some(next) = strip_word(after, inner) {
                    after = next;
                }
            }
            if let Some(name) = named(leading_ident(after, false)) {
                return Some(name);
            }
        }
    }
    ident_before_paren(trimmed, false)
}

fn go_name(trimmed: &str) -> Option<String> {
    if let Some(after) = strip_word(trimmed, "func") {
        if after.starts_with('(') {
            // Method with receiver: `func (r *Recv) name(`.
            return ident_before_paren(skip_paren_group(after).trim_start(), false);
        }
        return named(leading_ident(after, false));
    }
    for kw in ["type", "package"] {
        if let Some(after) = strip_word(trimmed, kw) {
            return named(leading_ident(after, false));
        }
    }
    None
}

fn java_name(trimmed: &str) -> Option<String> {
    const TYPE_KEYWORDS: [&str; 15] = [
        "class", "interface", "enum", "record", "struct", "object", "trait", "protocol", "extension", "actor", "namespace",
        "delegate", "fun", "func", "function",
    ];
    if let Some((pos, kw)) = find_word_any(trimmed, &TYPE_KEYWORDS) {
        return named(leading_ident(trimmed[pos + kw.len()..].trim_start(), false));
    }
    if let Some(after) = strip_word(trimmed, "def") {
        return named(leading_ident(after, false));
    }
    ident_before_paren(trimmed, false)
}

fn py_name(trimmed: &str) -> Option<String> {
    let rest = strip_word(trimmed, "async").unwrap_or(trimmed);
    for kw in ["def", "class"] {
        if let Some(after) = strip_word(rest, kw) {
            return named(leading_ident(after, false));
        }
    }
    None
}

/// Identifier following the first whole-word keyword of `keywords` in `s`.
fn keyword_name(s: &str, keywords: &[&str]) -> Option<String> {
    let (pos, kw) = find_word_any(s, keywords)?;
    named(leading_ident(s[pos + kw.len()..].trim_start(), false))
}

/// Shell: `function name`, `name() {`, or a make-style `target:` label.
fn shell_name(trimmed: &str) -> Option<String> {
    if let Some(after) = strip_word(trimmed, "function") {
        return named(leading_ident(after, false));
    }
    if let Some(name) = ident_before_paren(trimmed, false) {
        return Some(name);
    }
    let colon = trimmed.find(':')?;
    named(trimmed[..colon].trim_end())
}

/// Lua: `function M.init(` resolves to the final dotted segment.
fn lua_name(trimmed: &str) -> Option<String> {
    let rest = strip_word(trimmed, "local").unwrap_or(trimmed);
    let after = strip_word(rest, "function")?;
    let name: String = after
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':'))
        .collect();
    named(name.rsplit(['.', ':']).next().unwrap_or(&name))
}

fn css_selector_name(trimmed: &str) -> Option<String> {
    named(trimmed.trim_end_matches(|c: char| c == '{' || c.is_whitespace()))
}

fn extract_symbol_name(lang: LangFamily, trimmed: &str) -> Option<String> {
    match lang {
        LangFamily::C => c_name(trimmed),
        LangFamily::Js => js_name(trimmed),
        LangFamily::Py => py_name(trimmed),
        LangFamily::Rust => rust_name(trimmed),
        LangFamily::Go => go_name(trimmed),
        LangFamily::Java => java_name(trimmed),
        LangFamily::Md => named(trimmed.trim_start_matches('#').trim()),
        LangFamily::Shell => shell_name(trimmed),
        LangFamily::Cmake => ident_before_paren(trimmed, false),
        LangFamily::Ruby => keyword_name(trimmed, &["module", "class", "def"]),
        LangFamily::Lua => lua_name(trimmed),
        LangFamily::Elixir => keyword_name(
            trimmed,
            &["defmodule", "defprotocol", "defimpl", "defmacro", "defmacrop", "defstruct", "defp", "def"],
        ),
        LangFamily::Sql => sql_object_name_re().captures(trimmed).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()),
        LangFamily::Schema => keyword_name(
            trimmed,
            &["message", "service", "rpc", "enum", "oneof", "type", "interface", "input", "union", "scalar", "query", "mutation", "subscription"],
        ),
        LangFamily::Css => css_selector_name(trimmed),
        LangFamily::Config => config_key_re()
            .captures(trimmed)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str().to_string()),
        LangFamily::Other => keyword_name(trimmed, &["function", "class", "def", "func", "fn", "struct", "interface", "type"])
            .or_else(|| named(trimmed.trim_start_matches('#').trim())),
    }
}

/// End index (at the closing `'`) of a Rust char literal starting at `start`; lifetimes return `None`.
fn rust_char_literal_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    match bytes.get(i) {
        Some(b'\\') => {
            i += 1;
            while i < bytes.len() && i <= start + 10 {
                if bytes[i] == b'\'' {
                    return Some(i);
                }
                i += 1;
            }
            None
        }
        Some(&lead) => {
            // The input is valid UTF-8, so the lead byte fixes the scalar length.
            let len = if lead < 0x80 {
                1
            } else if lead >> 5 == 0b110 {
                2
            } else if lead >> 4 == 0b1110 {
                3
            } else {
                4
            };
            i += len;
            (bytes.get(i) == Some(&b'\'')).then_some(i)
        }
        None => None,
    }
}

/// Per-file C-style scanner state: comments, braces, multi-line strings, macro continuations, type scopes.
#[derive(Default)]
struct CStyleState {
    /// Block-comment nesting depth; Rust nests `/* /* */ */`, other languages do not.
    comment_depth: usize,
    brace_depth: i32,
    /// Closing delimiter of the active multi-line string (backtick, `"""`, Rust raw, C++ raw, C# verbatim).
    multiline_close: Option<Vec<u8>>,
    /// The active multi-line string interprets `\` escapes (JS templates, Java text blocks).
    multiline_escape: bool,
    /// The active multi-line string escapes `"` as `""` (C# verbatim strings).
    multiline_double_quote_escape: bool,
    /// Scanning continuation lines of a backslash-continued C/C++ preprocessor directive.
    in_macro_continuation: bool,
    /// Brace depths where JS `${...}` interpolations opened, so the matching `}` resumes the template.
    template_braces: Vec<i32>,
    /// Brace depths (inside the opening `{`) of active C++ `class`/`struct`/`namespace` bodies.
    type_scope_depths: Vec<i32>,
    /// A C++ type header was seen and its `{` has not opened yet (Allman style).
    pending_type_scope: bool,
}

struct CStyleScan {
    /// The line began inside a comment, multi-line string, or macro continuation.
    started_in_block: bool,
    /// The line holds code outside comments and strings.
    has_code: bool,
    brace_before: i32,
    in_type_scope: bool,
}

/// Never a UTF-8 byte, so it pads unused `memchr3` needle slots.
const NO_BYTE: u8 = 0xff;

/// Bytes that can start a construct in the code state (outside comments and multi-line strings):
/// `/`, the string delimiters `"`, `'`, `` ` ``, and braces, plus the language's raw-string/verbatim
/// prefix (`r`, `R`, `@`). All other bytes only feed `has_code`/`prev_non_space`.
const fn special_table(extra: &[u8]) -> [bool; 256] {
    let mut t = [false; 256];
    let base: &[u8] = b"/\"'`{}";
    let mut k = 0;
    while k < base.len() {
        t[base[k] as usize] = true;
        k += 1;
    }
    let mut k = 0;
    while k < extra.len() {
        t[extra[k] as usize] = true;
        k += 1;
    }
    t
}
const SPECIAL_DEFAULT: [bool; 256] = special_table(b"");
const SPECIAL_C: [bool; 256] = special_table(b"R");
/// C only: `;` cancels a type header still waiting for its `{` (the one mid-line state a `;` changes).
const SPECIAL_C_PENDING: [bool; 256] = special_table(b"R;");
const SPECIAL_RUST: [bool; 256] = special_table(b"r");
const SPECIAL_JAVA: [bool; 256] = special_table(b"@");

/// Advance comment, multi-line string, and brace/type-scope state across one line in O(line) time
/// (port of `scanCStyleLine`). Inert bytes are skipped with `memchr`/a byte-class table, so only bytes
/// that can start a construct, close a comment, or end a string reach the state machine.
fn scan_c_style_line(body: &[u8], trimmed: &str, state: &mut CStyleState, lang: LangFamily) -> CStyleScan {
    let started_in_block = state.comment_depth > 0 || state.multiline_close.is_some() || state.in_macro_continuation;
    let brace_before = state.brace_depth;
    let in_type_scope = state.type_scope_depths.last().is_some_and(|&d| d == brace_before);
    let nested_comments = lang == LangFamily::Rust;
    let skip_single_quotes = lang != LangFamily::Rust;
    let mut has_code = false;
    let mut prev_non_space: u8 = 0;
    let mut prev_non_space_idx: i64 = -1;
    let len = body.len();
    // Each regex-literal attempt is charged the bytes it examined; once the budget is spent no further
    // attempts start on this line, so a line of unclosed `/[/[/...` scans in O(line) instead of O(line²).
    let mut regex_scan_budget = 2 * len;

    // Backslash-continued `#define` bodies are skipped so macro contents neither emit symbols nor drift brace depth.
    if lang == LangFamily::C {
        let continues = trimmed.trim_end().ends_with('\\');
        if state.in_macro_continuation {
            state.in_macro_continuation = continues;
            return CStyleScan { started_in_block: true, has_code: false, brace_before, in_type_scope };
        }
        if !started_in_block && trimmed.starts_with('#') {
            state.in_macro_continuation = continues;
            return CStyleScan { started_in_block: false, has_code: true, brace_before, in_type_scope };
        }
    }

    if lang == LangFamily::C && !started_in_block && !trimmed.ends_with(';') && is_c_type_scope(trimmed) {
        state.pending_type_scope = true;
    }

    // `prev_non_space` is consumed only by the JS regex-literal gate.
    let track_prev = lang == LangFamily::Js;
    let special: &[bool; 256] = match lang {
        LangFamily::C => {
            if state.pending_type_scope {
                &SPECIAL_C_PENDING
            } else {
                &SPECIAL_C
            }
        }
        LangFamily::Rust => &SPECIAL_RUST,
        LangFamily::Java => &SPECIAL_JAVA,
        _ => &SPECIAL_DEFAULT,
    };

    let mut i = 0;
    while i < len {
        if state.comment_depth > 0 {
            // Only `*` and `/` change comment nesting; every other byte is inert.
            let Some(rel) = memchr::memchr2(b'*', b'/', &body[i..]) else { break };
            i += rel;
            let c = body[i];
            let n = if i + 1 < len { body[i + 1] } else { 0 };
            if nested_comments && c == b'/' && n == b'*' {
                state.comment_depth += 1;
                i += 1;
            } else if c == b'*' && n == b'/' {
                state.comment_depth -= 1;
                i += 1;
            }
            i += 1;
            continue;
        }

        if state.multiline_close.is_some() {
            let (close0, is_backtick) = {
                let close = state.multiline_close.as_ref().expect("checked above");
                (close[0], close.as_slice() == b"`")
            };
            let escaped = if state.multiline_escape { b'\\' } else { NO_BYTE };
            // `""` escapes apply to `"`-closed strings; `${` interpolation only to JS backticks.
            let third = if state.multiline_double_quote_escape {
                b'"'
            } else if lang == LangFamily::Js && is_backtick {
                b'$'
            } else {
                NO_BYTE
            };
            let Some(rel) = memchr::memchr3(close0, escaped, third, &body[i..]) else { break };
            i += rel;
            let c = body[i];
            let n = if i + 1 < len { body[i + 1] } else { 0 };
            if state.multiline_escape && c == b'\\' {
                i += 2;
                continue;
            }
            if state.multiline_double_quote_escape && c == b'"' && n == b'"' {
                i += 2;
                continue;
            }
            let (closes, close_len) = state
                .multiline_close
                .as_ref()
                .map_or((false, 0), |close| (body[i..].starts_with(close.as_slice()), close.len()));
            if lang == LangFamily::Js && is_backtick && c == b'$' && n == b'{' {
                state.template_braces.push(state.brace_depth);
                state.brace_depth += 1;
                state.multiline_close = None;
                state.multiline_escape = false;
                state.multiline_double_quote_escape = false;
                prev_non_space = b'{';
                prev_non_space_idx = i as i64 + 1;
                i += 2;
                continue;
            }
            if closes {
                i += close_len - 1;
                state.multiline_close = None;
                state.multiline_escape = false;
                state.multiline_double_quote_escape = false;
                prev_non_space = b'"';
                prev_non_space_idx = i as i64;
            }
            i += 1;
            continue;
        }

        // Code state: skip the run of inert bytes (they only feed `has_code`/`prev_non_space`),
        // then run the state machine on the one byte that can start a construct.
        let mut j = i;
        while j < len && !special[body[j] as usize] {
            j += 1;
        }
        if j > i {
            if body[i..j].iter().any(|&b| b > 32) {
                has_code = true;
                if track_prev {
                    let mut k = j;
                    while body[k - 1] <= 32 {
                        k -= 1;
                    }
                    prev_non_space = body[k - 1];
                    prev_non_space_idx = k as i64 - 1;
                }
            }
            i = j;
            if i >= len {
                break;
            }
        }
        let c = body[i];
        let n = if i + 1 < len { body[i + 1] } else { 0 };

        if c == b'/' && n == b'/' {
            break;
        }
        if c == b'/' && n == b'*' {
            state.comment_depth += 1;
            i += 2;
            continue;
        }

        if c > 32 {
            has_code = true;
        }

        // JS/TS regex literals so embedded backticks, quotes, `//`, or `/*` never corrupt state.
        if lang == LangFamily::Js && regex_scan_budget > 0 && c == b'/' && can_start_js_regex(body, i, prev_non_space, prev_non_space_idx) {
            let end = skip_js_regex_literal(body, i);
            regex_scan_budget = regex_scan_budget.saturating_sub(if end > i { end + 1 - i } else { len - i });
            if end > i {
                prev_non_space = b'/';
                prev_non_space_idx = end as i64;
                i = end + 1;
                continue;
            }
            // Unclosed: not a regex literal; the `/` is ordinary code.
        }

        // JS/TS template literals (`...`) with `${...}` nesting and Go raw strings.
        if c == b'`' && (lang == LangFamily::Js || lang == LangFamily::Go) {
            state.multiline_close = Some(vec![b'`']);
            state.multiline_escape = lang == LangFamily::Js;
            i += 1;
            continue;
        }

        // Java/Kotlin/Swift/C# triple-quoted text blocks.
        if lang == LangFamily::Java && c == b'"' && body[i..].starts_with(b"\"\"\"") {
            state.multiline_close = Some(b"\"\"\"".to_vec());
            state.multiline_escape = true;
            state.multiline_double_quote_escape = false;
            i += 3;
            continue;
        }

        // C# verbatim strings (`@"..."`, `$@"..."`) escape a quote as `""`.
        if lang == LangFamily::Java && c == b'@' && n == b'"' {
            state.multiline_close = Some(vec![b'"']);
            state.multiline_escape = false;
            state.multiline_double_quote_escape = true;
            i += 2;
            continue;
        }

        // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#.
        if lang == LangFamily::Rust && c == b'r' {
            let prev = if i > 0 { body[i - 1] } else { 0 };
            let prev2 = if i > 1 { body[i - 2] } else { 0 };
            let valid_prefix = !is_ident_char(prev) || ((prev == b'b' || prev == b'c') && !is_ident_char(prev2));
            if valid_prefix {
                let mut hashes = 0;
                while i + 1 + hashes < len && body[i + 1 + hashes] == b'#' {
                    hashes += 1;
                }
                if i + 1 + hashes < len && body[i + 1 + hashes] == b'"' {
                    let mut close = vec![b'"'];
                    close.extend(std::iter::repeat_n(b'#', hashes));
                    state.multiline_close = Some(close);
                    state.multiline_escape = false;
                    i += 2 + hashes;
                    continue;
                }
            }
        }

        // C++ raw strings: R"delim(...)delim" (optional u8/u/U/L prefix) end at `)delim"`.
        if lang == LangFamily::C && c == b'R' && n == b'"' {
            let prev = if i > 0 { body[i - 1] } else { 0 };
            let prev2 = if i > 1 { body[i - 2] } else { 0 };
            let prev3 = if i > 2 { body[i - 3] } else { 0 };
            let valid_prefix = !is_ident_char(prev)
                || ((prev == b'L' || prev == b'U' || prev == b'u') && !is_ident_char(prev2))
                || (prev == b'8' && prev2 == b'u' && !is_ident_char(prev3));
            if valid_prefix {
                let max_delim = len.min(i + 19);
                let mut lp = None;
                let mut k = i + 2;
                while k < max_delim {
                    let dc = body[k];
                    if dc == b'(' {
                        lp = Some(k);
                        break;
                    }
                    if dc <= 32 || dc == b')' || dc == b'\\' {
                        break;
                    }
                    k += 1;
                }
                if let Some(lp) = lp {
                    let mut close = vec![b')'];
                    close.extend_from_slice(&body[i + 2..lp]);
                    close.push(b'"');
                    state.multiline_close = Some(close);
                    state.multiline_escape = false;
                    i = lp + 1;
                    continue;
                }
            }
        }

        // Single-line string literals: braces and comment markers inside them are text.
        if c == b'"' || c == b'`' || (skip_single_quotes && c == b'\'') {
            i += 1;
            while i < len {
                match memchr::memchr2(b'\\', c, &body[i..]) {
                    None => {
                        i = len;
                        break;
                    }
                    Some(rel) => {
                        i += rel;
                        if body[i] == b'\\' {
                            i += 2;
                        } else {
                            break;
                        }
                    }
                }
            }
            prev_non_space = c;
            prev_non_space_idx = i.min(len - 1) as i64;
            i += 1;
            continue;
        }

        // Rust char literals (`'{'`, `'\n'`) are text; lifetimes (`'a`, `'static`) stay code.
        if lang == LangFamily::Rust && c == b'\'' {
            if let Some(end) = rust_char_literal_end(body, i) {
                prev_non_space = b'\'';
                prev_non_space_idx = end as i64;
                i = end + 1;
                continue;
            }
        }

        if c == b'{' {
            state.brace_depth += 1;
            if state.pending_type_scope {
                state.type_scope_depths.push(state.brace_depth);
                state.pending_type_scope = false;
            }
        } else if c == b'}' {
            if state.brace_depth > 0 {
                state.brace_depth -= 1;
            }
            while state.type_scope_depths.last().is_some_and(|&d| d > state.brace_depth) {
                state.type_scope_depths.pop();
            }
            if lang == LangFamily::Js && state.template_braces.last().is_some_and(|&d| d == state.brace_depth) {
                state.template_braces.pop();
                state.multiline_close = Some(vec![b'`']);
                state.multiline_escape = true;
            }
        } else if c == b';' && state.pending_type_scope {
            state.pending_type_scope = false;
        }

        if c > 32 {
            prev_non_space = c;
            prev_non_space_idx = i as i64;
        }
        i += 1;
    }

    CStyleScan { started_in_block, has_code, brace_before, in_type_scope }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PyTriple {
    Double,
    Single,
}

impl PyTriple {
    fn seq(self) -> &'static [u8] {
        match self {
            PyTriple::Double => b"\"\"\"",
            PyTriple::Single => b"'''",
        }
    }
}

/// Track Python triple-quoted strings across lines (port of `scanPythonLine`) so docstring examples
/// never become outline hits. Returns whether the line started inside a triple and the state after it.
/// Outside a string only `#` and quotes matter, inside one only `\` and the closing delimiter, so
/// inert runs are skipped with `memchr`.
fn scan_python_line(body: &[u8], triple: Option<PyTriple>) -> (bool, Option<PyTriple>) {
    let started_in_triple = triple.is_some();
    let mut cur = triple;
    let len = body.len();
    let mut i = 0;
    while i < len {
        if let Some(t) = cur {
            let Some(rel) = memchr::memchr2(b'\\', t.seq()[0], &body[i..]) else { break };
            i += rel;
            if body[i] == b'\\' {
                i += 2;
                continue;
            }
            if body[i..].starts_with(t.seq()) {
                cur = None;
                i += 3;
                continue;
            }
            i += 1;
            continue;
        }
        let Some(rel) = memchr::memchr3(b'#', b'"', b'\'', &body[i..]) else { break };
        i += rel;
        let c = body[i];
        if c == b'#' {
            break;
        }
        if body[i..].starts_with(b"\"\"\"") {
            cur = Some(PyTriple::Double);
            i += 3;
            continue;
        }
        if body[i..].starts_with(b"'''") {
            cur = Some(PyTriple::Single);
            i += 3;
            continue;
        }
        // Single-quoted string: skip to the closing quote, honoring `\` escapes.
        i += 1;
        while i < len {
            match memchr::memchr2(b'\\', c, &body[i..]) {
                None => {
                    i = len;
                    break;
                }
                Some(rel) => {
                    i += rel;
                    if body[i] == b'\\' {
                        i += 2;
                    } else {
                        break;
                    }
                }
            }
        }
        i += 1;
    }
    (started_in_triple, cur)
}

const MAX_LOOKAHEAD: usize = 8;

/// Bounded lookahead from the first `(` on line `line_idx` to its matching `)`: the trimmed tail after
/// the `)` plus (for Allman-style continuations) the next line's first token. `None` when no balanced
/// `)` is reached within `MAX_LOOKAHEAD` lines.
fn tail_after_balanced_paren(lines: &[&str], line_idx: usize) -> Option<String> {
    let open_pos = memchr::memchr(b'(', lines[line_idx].as_bytes())?;
    let max_line = (lines.len() - 1).min(line_idx + MAX_LOOKAHEAD);
    let mut depth = 0i32;
    for li in line_idx..=max_line {
        let line = lines[li].as_bytes();
        let mut j = if li == line_idx { open_pos } else { 0 };
        while j < line.len() {
            let c = line[j];
            let n = if j + 1 < line.len() { line[j + 1] } else { 0 };
            if c == b'/' && n == b'/' {
                break;
            }
            if c == b'"' || c == b'\'' || c == b'`' {
                let q = c;
                j += 1;
                while j < line.len() {
                    if line[j] == b'\\' {
                        j += 2;
                        continue;
                    }
                    if line[j] == q {
                        break;
                    }
                    j += 1;
                }
                j += 1;
                continue;
            }
            if c == b'(' {
                depth += 1;
            } else if c == b')' {
                depth -= 1;
                if depth == 0 {
                    let mut tail = strip_line_comment(&lines[li][j + 1..]).trim().to_string();
                    let continues = tail.is_empty() || is_allman_tail(&tail);
                    if li + 1 < lines.len() && continues && !tail.contains('{') && !tail.contains(';') && !tail.contains("=>") {
                        let next = strip_line_comment(lines[li + 1]).trim();
                        if !next.is_empty() {
                            if tail.is_empty() {
                                tail = next.to_string();
                            } else {
                                tail.push(' ');
                                tail.push_str(next);
                            }
                        }
                    }
                    return Some(tail);
                }
            }
            j += 1;
        }
    }
    None
}

fn is_js_method_tail(tail: &str, is_header: bool) -> bool {
    if tail.starts_with('{') {
        return true;
    }
    if is_header && tail.starts_with(';') {
        return true;
    }
    // TypeScript return type annotation before `{` (or `;` in `.d.ts`), excluding ternary calls like `foo(a) : bar({ ... })`.
    if tail.starts_with(':') && !is_c_ternary_call(tail) {
        return tail.contains('{') || (is_header && tail.contains(';'));
    }
    false
}

/// Necessary condition for `c_return_type_only_re` (`^…ident…[*&]*$`): an identifier start, ending on
/// an identifier byte, `*`, or `&` (never `;`, `{`, `)`, `:`).
fn c_return_type_only_may_match(prev: &str) -> bool {
    let b = prev.as_bytes();
    let first = b.first().copied().unwrap_or(0);
    let last = b.last().copied().unwrap_or(0);
    (first.is_ascii_alphabetic() || first == b'_')
        && (last.is_ascii_alphanumeric() || last == b'_' || last == b'*' || last == b'&')
}

/// Necessary conditions for the C/C++ declaration regexes, evaluated before the regex engine runs.
/// `c_single_decl_re` alternatives start with `#define`, `typedef`, `template <…>`, a storage/struct
/// keyword, or a return type — and every alternative but the first three needs `(` or `{`.
fn c_single_decl_may_match(trimmed: &str, first: u8, ident_start: bool, has_paren: bool, has_brace: bool) -> bool {
    (first == b'#' || ident_start)
        && (first == b'#' || trimmed.starts_with("typedef") || trimmed.starts_with("template") || has_paren || has_brace)
}

/// `c_qualified_sig_start_re` ends in `name(` and starts with a modifier or type identifier.
fn c_qualified_sig_may_match(ident_start: bool, has_paren: bool) -> bool {
    ident_start && has_paren
}

/// `c_ctor_dtor_start_re` ends in `name(` and starts with `~`, a modifier, or a name.
fn c_ctor_dtor_may_match(first: u8, ident_start: bool, has_paren: bool) -> bool {
    (ident_start || first == b'~') && has_paren
}

/// `c_plain_call_re` is `name(args) {`.
fn c_plain_call_may_match(ident_start: bool, has_brace: bool) -> bool {
    ident_start && has_brace
}

fn match_c_line(
    lines: &[&str],
    idx: usize,
    body: &str,
    trimmed: &str,
    brace_before: i32,
    in_type_scope: bool,
    is_header: bool,
) -> bool {
    if is_control_kw(trimmed) {
        return false;
    }
    let bytes = trimmed.as_bytes();
    let first = bytes.first().copied().unwrap_or(0);
    let ident_start = first.is_ascii_alphabetic() || first == b'_';
    let indented = body.as_bytes().first().is_some_and(|b| *b == b' ' || *b == b'\t');

    if !indented {
        // Necessary conditions run first: `c_single_decl_re` needs `#`, `typedef`, `template`, `(`, or `{`;
        // the signature regexes need an identifier start and a `(`.
        let has_paren = memchr::memchr(b'(', bytes).is_some();
        let has_brace = memchr::memchr(b'{', bytes).is_some();
        if c_single_decl_may_match(trimmed, first, ident_start, has_paren, has_brace) && c_single_decl_re().is_match(trimmed) {
            return true;
        }
        // Multi-line function signature or header prototype: `static int foo(\n  int a\n) {`
        if c_qualified_sig_may_match(ident_start, has_paren) && c_qualified_sig_start_re().is_match(trimmed) {
            if let Some(tail) = tail_after_balanced_paren(lines, idx) {
                if tail.contains('{') || (is_header && tail.starts_with(';')) {
                    return true;
                }
            }
        }
        // Two-line return type + function name: the previous non-empty line is a return type, current starts `name(`.
        if idx > 0 && c_ctor_dtor_may_match(first, ident_start, has_paren) && c_ctor_dtor_start_re().is_match(trimmed) {
            let prev = strip_line_comment(lines[idx - 1]).trim();
            if !prev.is_empty() && !is_control_kw(prev) && c_return_type_only_may_match(prev) && c_return_type_only_re().is_match(prev) {
                if let Some(tail) = tail_after_balanced_paren(lines, idx) {
                    if tail.contains('{') || (is_header && tail.starts_with(';')) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    // Indented C++ declarations inside class/struct/namespace bodies (not deep inside function bodies).
    if is_c_indented_type(body) {
        return true;
    }
    if (1..=2).contains(&brace_before) {
        let has_paren = memchr::memchr(b'(', bytes).is_some();
        let qualified = c_qualified_sig_may_match(ident_start, has_paren) && c_qualified_sig_start_re().is_match(trimmed);
        let ctor_dtor = c_ctor_dtor_may_match(first, ident_start, has_paren) && c_ctor_dtor_start_re().is_match(trimmed);
        if qualified || ctor_dtor {
            // Reject obvious function calls like `foo(a, b);` in .c/.cpp; allow C++ constructors/methods inside
            // type scopes or qualified methods/header declarations.
            let Some(tail) = tail_after_balanced_paren(lines, idx) else {
                return false;
            };
            if ["&&", "||", "?", ",", "."].iter().any(|p| tail.starts_with(p)) {
                return false;
            }
            let const_tail = tail.contains('{') || is_c_qualified_tail(&tail) || tail.starts_with(": ") || tail.starts_with("= 0") || tail.starts_with("= default") || tail.starts_with("= delete");
            if in_type_scope && const_tail {
                return true;
            }
            let has_brace = memchr::memchr(b'{', bytes).is_some();
            let plain_call = c_plain_call_may_match(ident_start, has_brace) && c_plain_call_re().is_match(trimmed);
            if tail.contains('{') && !plain_call {
                return true;
            }
            if is_c_storage_class(trimmed) && (tail.contains('{') || tail.starts_with(';') || is_c_qualified_tail(&tail)) {
                return true;
            }
            if qualified && (tail.contains('{') || (is_header && (tail.starts_with(';') || is_c_qualified_tail(&tail)))) {
                return true;
            }
        }
    }
    false
}

fn match_js_line(
    lines: &[&str],
    idx: usize,
    body: &str,
    trimmed: &str,
    brace_before: i32,
    is_markup_script: bool,
    is_header: bool,
) -> bool {
    if is_markup_script && trimmed.starts_with('<') && vue_block_re().is_match(trimmed) {
        return true;
    }
    if is_control_kw(trimmed) {
        return false;
    }
    if js_decl_may_start(body) && js_decl_re().is_match(body) {
        return true;
    }
    // Multi-line arrow function: `export const fn = async (\n  a: number\n) =>`
    if js_arrow_may_start(body) && js_arrow_start_re().is_match(body) {
        if let Some(tail) = tail_after_balanced_paren(lines, idx) {
            if tail.contains("=>") {
                return true;
            }
        }
    }
    // Single- or multi-line class/object method: `  async execute(\n  ...\n): Promise<R> {`
    if brace_before >= 1 && js_method_may_start(body) && js_method_start_re().is_match(body) {
        if let Some(tail) = tail_after_balanced_paren(lines, idx) {
            if is_js_method_tail(&tail, is_header) {
                return true;
            }
        }
    }
    false
}

fn match_java_line(lines: &[&str], idx: usize, body: &str, trimmed: &str) -> bool {
    if is_control_kw(trimmed) {
        return false;
    }
    if java_type_re().is_match(body) {
        return true;
    }
    // `java_method_start_re` needs a parameter list.
    if memchr::memchr(b'(', body.as_bytes()).is_some() && java_method_start_re().is_match(body) {
        if let Some(tail) = tail_after_balanced_paren(lines, idx) {
            if tail.contains('{') || tail.starts_with(';') || java_throws_tail_re().is_match(&tail) {
                return true;
            }
        }
    }
    false
}

/// Triple-backtick or triple-tilde fence opener at line start, as (fence char, run length).
fn md_fence_start(trimmed: &str) -> Option<(u8, usize)> {
    let bytes = trimmed.as_bytes();
    let first = *bytes.first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let len = bytes.iter().take_while(|&&b| b == first).count();
    (len >= 3).then_some((first, len))
}

/// Whether a preprocessor directive body starts with one of `keywords` as a whole word (`#if` but not `#ifx`).
fn is_directive(directive: &str, keywords: &[&str]) -> bool {
    keywords.iter().any(|kw| {
        directive.strip_prefix(kw).is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    })
}

fn display_line(body: &str) -> String {
    if utf16_len_exceeds(body, MAX_OUTLINE_LINE_LEN) {
        format!("{}…", truncate_utf16_prefix(body, MAX_OUTLINE_LINE_LEN - 1))
    } else {
        body.to_string()
    }
}

fn last_non_empty_line(lines: &[&str]) -> usize {
    (1..=lines.len()).rev().find(|&ln| !lines[ln - 1].trim().is_empty()).unwrap_or(1)
}

/// Brace-delimited symbol ranges: entries whose body `{` has opened, then entries still waiting for it
/// (`entries[..opened_count]` are opened). Invariants: an opened entry's target depth is below the current
/// depth and a pending entry's is at or above it, so each line only touches the region that can change.
#[derive(Default)]
struct OpenBraces {
    /// (symbol index, brace depth before the declaration).
    entries: Vec<(usize, i32)>,
    opened_count: usize,
}

impl OpenBraces {
    fn push(&mut self, sym_idx: usize, target: i32, opened: bool) {
        if opened {
            self.entries.insert(self.opened_count, (sym_idx, target));
            self.opened_count += 1;
        } else {
            self.entries.push((sym_idx, target));
        }
    }

    /// Applies the transitions driven by one scanned line, appending the symbol indices whose block closed.
    /// Nothing can change while the depth holds and the line has no `;`, which keeps imbalanced files linear.
    fn update(&mut self, depth_before: i32, depth_after: i32, has_semicolon: bool, closed: &mut Vec<usize>) {
        if depth_after == depth_before && !has_semicolon {
            return;
        }
        if depth_after > depth_before {
            // Depth rose: opened entries cannot close; pending entries below the new depth open, and a
            // pending entry exactly at it is cancelled by `;`.
            let mut write = self.opened_count;
            let mut newly_opened = Vec::new();
            for k in self.opened_count..self.entries.len() {
                let entry = self.entries[k];
                if depth_after > entry.1 {
                    newly_opened.push(entry);
                } else if !(has_semicolon && depth_after == entry.1) {
                    self.entries[write] = entry;
                    write += 1;
                }
            }
            self.entries.truncate(write);
            let count = newly_opened.len();
            if count > 0 {
                self.entries.splice(self.opened_count..self.opened_count, newly_opened);
                self.opened_count += count;
            }
            return;
        }
        // Depth fell (or held with `;`): pending entries cannot open; `;` at their target depth cancels them.
        if has_semicolon {
            let mut write = self.opened_count;
            for k in self.opened_count..self.entries.len() {
                let entry = self.entries[k];
                if depth_after != entry.1 {
                    self.entries[write] = entry;
                    write += 1;
                }
            }
            self.entries.truncate(write);
        }
        if depth_after < depth_before {
            // Opened entries close once the depth returns to their target; pending entries stay.
            let mut write = 0;
            for k in 0..self.opened_count {
                let entry = self.entries[k];
                if depth_after <= entry.1 {
                    closed.push(entry.0);
                } else {
                    self.entries[write] = entry;
                    write += 1;
                }
            }
            let removed = self.opened_count - write;
            if removed > 0 {
                self.entries.copy_within(self.opened_count.., write);
                self.entries.truncate(self.entries.len() - removed);
                self.opened_count = write;
            }
        }
    }
}

/// Fast comment/string/brace-aware structural symbol extractor shared by `outline`, `read_symbol`, and the
/// hot Symbol Index. Mirrors `src/read-view.ts` so both engines emit the same declaration lines.
pub fn extract_all_symbols(text: &str, file_path: &Path) -> (usize, Vec<SymbolEntry>) {
    let clean = strip_leading_bom(text);
    let lines = split_lines_preserve_count(clean);
    let total_lines = lines.len();
    if total_lines == 0 {
        return (0, Vec::new());
    }

    let lang_info = detect_lang(file_path);
    let lang = lang_info.family;
    let c_like = matches!(
        lang,
        LangFamily::C | LangFamily::Js | LangFamily::Rust | LangFamily::Go | LangFamily::Java | LangFamily::Schema | LangFamily::Css
    );

    let mut symbols: Vec<SymbolEntry> = Vec::new();
    let mut guard_stack: Vec<String> = Vec::new();
    let mut open_braces = OpenBraces::default();
    let mut closed_braces: Vec<usize> = Vec::new();
    let mut open_py_blocks: Vec<(usize, usize)> = Vec::new(); // (sym_idx, header indent)
    let mut state = CStyleState::default();
    let mut py_triple: Option<PyTriple> = None;
    let mut md_fence: Option<(u8, usize)> = None;

    for (idx, &body) in lines.iter().enumerate() {
        let ln = idx + 1;
        let trimmed = body.trim_start();

        if lang == LangFamily::C && state.comment_depth == 0 && trimmed.starts_with('#') {
            let directive = trimmed[1..].trim_start();
            let guard = format!("L{ln}: {}", truncate_utf16_prefix(trimmed, 120));
            if is_directive(directive, &["if", "ifdef", "ifndef"]) {
                guard_stack.push(guard);
            } else if is_directive(directive, &["elif", "else"]) {
                if let Some(top) = guard_stack.last_mut() {
                    *top = guard;
                }
            } else if is_directive(directive, &["endif"]) {
                guard_stack.pop();
            }
        }

        // Close Python indentation-scoped ranges once indentation returns to the header indent.
        if lang == LangFamily::Py && !trimmed.is_empty() && !trimmed.starts_with('#') && py_triple.is_none() {
            let indent = body.len() - trimmed.len();
            while open_py_blocks.last().is_some_and(|&(_, ind)| indent <= ind) {
                let (sym_idx, _) = open_py_blocks.pop().unwrap();
                let end = (symbols[sym_idx].start_line + 1..ln).rev().find(|&l| !lines[l - 1].trim().is_empty());
                if let Some(end) = end {
                    symbols[sym_idx].end_line = end;
                }
            }
        }

        if lang == LangFamily::Md {
            if let Some((ch, len)) = md_fence_start(trimmed) {
                match md_fence {
                    None => {
                        md_fence = Some((ch, len));
                        continue;
                    }
                    Some((open_ch, open_len)) if ch == open_ch && len >= open_len && trimmed[len..].trim().is_empty() => {
                        md_fence = None;
                        continue;
                    }
                    _ => {}
                }
            }
            if md_fence.is_some() {
                continue;
            }
        }

        let mut brace_before = 0;
        let mut in_type_scope = false;
        if c_like {
            let scan = scan_c_style_line(body.as_bytes(), trimmed, &mut state, lang);
            brace_before = scan.brace_before;
            in_type_scope = scan.in_type_scope;

            // Update brace-delimited symbol ranges whose block opened or closed on this line.
            if !open_braces.entries.is_empty() {
                closed_braces.clear();
                open_braces.update(brace_before, state.brace_depth, trimmed.contains(';'), &mut closed_braces);
                for &sym_idx in &closed_braces {
                    if ln > symbols[sym_idx].start_line {
                        symbols[sym_idx].end_line = ln;
                        if lang == LangFamily::C && symbols[sym_idx].name.is_empty() {
                            if let Some(name) = c_closing_typedef_name_re().captures(trimmed).and_then(|c| c.get(1)) {
                                symbols[sym_idx].name = name.as_str().to_string();
                            }
                        }
                    }
                }
            }

            if scan.started_in_block || !scan.has_code {
                continue;
            }
        }

        if lang == LangFamily::Py {
            let (started_in_triple, next) = scan_python_line(body.as_bytes(), py_triple);
            py_triple = next;
            if started_in_triple {
                continue;
            }
        }

        if trimmed.is_empty() || utf16_len_exceeds(body, 400) {
            continue;
        }

        let matched = match lang {
            LangFamily::C => match_c_line(&lines, idx, body, trimmed, brace_before, in_type_scope, lang_info.is_header),
            LangFamily::Js => match_js_line(&lines, idx, body, trimmed, brace_before, lang_info.is_markup_script, lang_info.is_header),
            LangFamily::Py => is_py_decl(body),
            LangFamily::Java => match_java_line(&lines, idx, body, trimmed),
            LangFamily::Go => is_go_decl(body),
            LangFamily::Rust => is_rust_decl(body),
            LangFamily::Md => is_md_decl(body),
            LangFamily::Shell => !trimmed.starts_with('#') && shell_decl_re().is_match(trimmed),
            LangFamily::Cmake => !trimmed.starts_with('#') && cmake_decl_re().is_match(trimmed),
            LangFamily::Ruby => !trimmed.starts_with('#') && ruby_decl_re().is_match(body),
            LangFamily::Lua => !trimmed.starts_with("--") && lua_decl_re().is_match(body),
            LangFamily::Elixir => !trimmed.starts_with('#') && elixir_decl_re().is_match(body),
            LangFamily::Sql => !trimmed.starts_with("--") && sql_decl_re().is_match(body),
            LangFamily::Schema => !trimmed.starts_with('#') && schema_decl_re().is_match(body),
            LangFamily::Css => brace_before == 0 && css_decl_re().is_match(body),
            LangFamily::Config => {
                !trimmed.starts_with('#') && !trimmed.starts_with(';') && !trimmed.starts_with("//") && config_decl_re().is_match(body)
            }
            LangFamily::Other => is_md_decl(body) || generic_decl_re().is_match(trimmed),
        };
        if !matched {
            continue;
        }

        let sym_idx = symbols.len();
        symbols.push(SymbolEntry {
            name: extract_symbol_name(lang, trimmed).unwrap_or_default(),
            start_line: ln,
            end_line: ln,
            signature: display_line(body),
            hash: line_hash(body),
            guards: guard_stack.clone(),
        });

        if c_like {
            if !trimmed.starts_with('#') {
                let opened = state.brace_depth > brace_before;
                let single_line = !opened && body.contains('{') && body.contains('}');
                if !single_line {
                    open_braces.push(sym_idx, brace_before, opened);
                }
            }
        } else if lang == LangFamily::Py {
            open_py_blocks.push((sym_idx, body.len() - trimmed.len()));
        }
    }

    // Python blocks still open at EOF end on the last non-empty line.
    if lang == LangFamily::Py && !open_py_blocks.is_empty() {
        let last = last_non_empty_line(&lines);
        for (sym_idx, _) in open_py_blocks {
            if last > symbols[sym_idx].start_line {
                symbols[sym_idx].end_line = last;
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

/// Fallback preview for files without symbols: the first 10 lines with Hashline anchors, each clipped to
/// `MAX_OUTLINE_LINE_LEN`; a line wider than the whole budget yields the grep notice instead of partial noise.
fn outline_line_sample(text: &str, total_lines: usize, enc_tag: &str, max_bytes: usize) -> ViewResult {
    let clean = strip_leading_bom(text);
    let lines = split_lines_prefix(clean, total_lines.min(10));
    let sample_budget = max_bytes.saturating_sub(NOTICE_RESERVE_BYTES).max(128);
    let mut sample: Vec<String> = Vec::new();
    let mut sample_bytes = 0usize;
    let mut clipped = false;
    for (idx, &body) in lines.iter().take(total_lines.min(10)).enumerate() {
        // A line wider than the whole budget is never partially shown: reported first, or the sample stops before it.
        if body.len() > max_bytes {
            if sample.is_empty() {
                return ViewResult {
                    text: first_line_exceeds_notice(idx + 1, body.len(), max_bytes),
                    total_lines,
                    truncated: true,
                };
            }
            clipped = true;
            break;
        }
        let row = format!("{}:{}|{}", idx + 1, line_hash(body), display_line(body));
        let row_bytes = row.len() + usize::from(!sample.is_empty());
        if !sample.is_empty() && sample_bytes + row_bytes > sample_budget {
            clipped = true;
            break;
        }
        sample_bytes += row_bytes;
        sample.push(row);
    }
    let shown = sample.len();
    let truncated = total_lines > shown || clipped;
    let footer = if truncated {
        format!("\n[outline: no symbols in {total_lines} lines{enc_tag}; showing L1..{shown}. Use ranges or offset/limit.]")
    } else {
        String::new()
    };
    ViewResult {
        text: format!("{}{footer}", sample.join("\n")),
        total_lines,
        truncated,
    }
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
        return outline_line_sample(text, total_lines, &enc_tag, max_bytes);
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

/// Differential parity for the byte-level fast paths: every hand-rolled matcher is compared with the
/// regex it replaces, every prefilter must accept whatever its regex matches, and the skipping scanners
/// are compared line by line (state included) against a verbatim copy of the per-byte reference loop.
#[cfg(test)]
mod fast_path_parity_tests {
    use super::*;

    /// xorshift64*: deterministic, dependency-free.
    struct Rng(u64);

    impl Rng {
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

    fn repo_file(relative: &str) -> Option<String> {
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../").join(relative)).ok()
    }

    /// Multi-line constructs that exercise every scanner state transition.
    fn construct_snippets() -> Vec<String> {
        let raw = [
            "/* open", "  /* nested? */ still open", "*/ int after;", "/* a /* b */ c */", "// trailing /* not open",
            "int a = 1; /* c */ int b = 2; // t", "R\"delim(x)y\"delim\";", "u8R\"(x)\";", "LR\"x(y)x\";", "R\"unclosed",
            "static const char *s = \"a\\\"b\";", "char c = 'x';", "'unterminated", "\"unterminated",
            "#define X \\", "  continuation line", "#define Y 1", "#include <stdio.h>", "#if defined(A) && defined(B)", "#else", "#endif",
            "class Foo {", "  struct Bar {", "    virtual void f() = 0;", "    static int x;", "  };", "};",
            "namespace ns {", "template <typename T>", "class Baz {", "};", "template <int N> struct Q;",
            "typedef struct {", "  int kind;", "} Kind;", "typedef int (*cb)(int);", "static int foo(", "  int a", ") {",
            "~Foo();", "explicit Foo(int);", "foo(a, b);", "foo(a, b) {", "operator+(const T&) const;", "x : y({ });",
            "`a ${b ? `{c}` : \"d\"} e`;	", "`multi", "line ${", "} end`;", "const re = /ab[/]c/;", "x = a / b / c;", "y = /foo\\/bar/.test(s);",
            "return /x/.test(y);", "case /x/: break;", "let s = 'it\\'s';", "let q = \"a`b\";", "const t = `${ {k: 1} }`;	",
            "\"\"\"text\"\" \"more\"\"\";", "@\"a\"\"b\";", "@\"unterminated", "public class A {", "  private int x;",
            "  public static List<String> loadAll(", "  int a) throws IOException {", "}", "fun main() {", "def f(x): pass", "class B(object):",
            "r#\"raw \"quoted\" text\"#;", "br##\"x\"##;", "cr#\"…\"#;", "let c = '{';", "let n = '\\n';", "let l: &'a str = &x;",
            "'static", "'a", "pub (crate) fn f() {}", "pub(crate) async unsafe extern \"C\" fn g() {}", "const fn h() {}",
            "pub const X: usize = 1;", "impl<T> Display for Vec<T> {", "macro_rules! m { () => {} }", "type A = B;",
            "`go raw`", "package main", "func (r *R) M(a int) int {", "type T struct {", "type Alias = int",
            "message M {", "rpc R (Req) returns (Res);", "}", ".cls {", "  color: red;", "}", "@media (min-width: 1px) {",
            "# heading", "## h2 # x", "####### seven", "#nope", "```rust", "fn fenced() {}", "~~~", "```",
            "\"key\": 1,", "[section]", "name = value # c", "CREATE TABLE t (id INT);", "defmodule M do",
            "  def f, do", "function name() {", "target:", "local function M.init()", "def ruby_method; end",
            "  async execute(", "  a: number", "  ): Promise<R> {", "export const fn = async (", "  a: number", ") =>",
            "  private count = 0", "export default class D extends B {", "  constructor(private x: number) {}",
            "", " ", "\t", "a\u{00A0}b", "let\u{00A0}x = 1", "fn\u{200C}x() {}", "class é {}", "struct 中;",
        ];
        raw.iter().map(|s| s.to_string()).collect()
    }

    fn corpus() -> Vec<String> {
        let mut lines: Vec<String> = Vec::new();
        for file in [
            "src/read-view.ts",
            "src/edit/hashline.ts",
            "src/operations.ts",
            "rust/crates/enpin-core/src/read_view.rs",
            "rust/crates/enpin-core/src/edit.rs",
            "rust/crates/enpin-core/src/store.rs",
            "rust/crates/enpin-core/src/search.rs",
            "README.md",
            "package.json",
            "tools/enpin-cli.mjs",
            "test/perf/rg-memory-win.py",
        ] {
            if let Some(text) = repo_file(file) {
                lines.extend(text.lines().map(str::to_string));
            }
        }
        lines.extend(construct_snippets());
        // Keyword-focused mutations: every fast-path keyword against boundary-relevant suffixes.
        let keywords = [
            "if", "in", "for", "finally", "while", "with", "switch", "sizeof", "else", "elif", "except", "return", "case", "catch",
            "goto", "do", "delete", "new", "typeof", "throw", "try", "await", "assert", "yield", "match", "fn", "struct", "static", "enum",
            "trait", "type", "impl", "mod", "macro_rules!", "pub", "default", "const", "async", "unsafe", "extern", "def", "class", "#",
            "##", "######", "#######", "func", "package", "virtual", "inline", "explicit", "export", "namespace", "record", "interface",
            "template", "typedef", "const", "override", "final", "noexcept", "throws", "where", "->", ":", "function", "declare", "abstract", "enum",
        ];
        for kw in keywords {
            for suffix in ["", " ", "(", "(", "x", "é", " {", ";", "\t", "_", "1", "中", "() {}", "<T> class Y {", "(crate) fn f() {}"] {
                lines.push(format!("{kw}{suffix}"));
                lines.push(format!("  {kw}{suffix} foo"));
                lines.push(format!("pub {kw}{suffix}"));
            }
        }
        // Pseudo-random strings over an alphabet weighted toward scanner/regex-significant bytes.
        let alphabet: Vec<char> = "abcdefgilnopqrstuvwy_ABCDEFGHIJ0123456789 \t(){};#/*\"'`<>:=.,@!~+-?|&%^$\\é中\u{200C}\u{00A0}"
            .chars()
            .collect();
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        for _ in 0..30_000 {
            let len = rng.below(40);
            lines.push((0..len).map(|_| alphabet[rng.below(alphabet.len())]).collect());
        }
        lines
    }

    fn assert_same(name: &str, line: &str, fast: bool, re: &regex::Regex) {
        assert_eq!(fast, re.is_match(line), "{name}: fast path and regex disagree on {line:?}");
    }

    /// A prefilter may only reject a line its regex also rejects.
    fn assert_necessary(name: &str, line: &str, may: bool, re: &regex::Regex) {
        if re.is_match(line) {
            assert!(may, "{name}: prefilter rejected a matching line {line:?}");
        }
    }

    fn state_parts(s: &CStyleState) -> (usize, i32, Option<&[u8]>, bool, bool, bool, &[i32], &[i32], bool) {
        (
            s.comment_depth,
            s.brace_depth,
            s.multiline_close.as_deref(),
            s.multiline_escape,
            s.multiline_double_quote_escape,
            s.in_macro_continuation,
            &s.template_braces,
            &s.type_scope_depths,
            s.pending_type_scope,
        )
    }

    /// Verbatim copy of the pre-optimization per-byte scanner, kept as the parity oracle.
    fn scan_reference(body: &[u8], trimmed: &str, state: &mut CStyleState, lang: LangFamily) -> CStyleScan {
        let started_in_block = state.comment_depth > 0 || state.multiline_close.is_some() || state.in_macro_continuation;
        let brace_before = state.brace_depth;
        let in_type_scope = state.type_scope_depths.last().is_some_and(|&d| d == brace_before);
        let nested_comments = lang == LangFamily::Rust;
        let skip_single_quotes = lang != LangFamily::Rust;
        let mut has_code = false;
        let mut prev_non_space: u8 = 0;
        let mut prev_non_space_idx: i64 = -1;
        let len = body.len();
        let mut regex_scan_budget = 2 * len;

        if lang == LangFamily::C {
            let continues = trimmed.trim_end().ends_with('\\');
            if state.in_macro_continuation {
                state.in_macro_continuation = continues;
                return CStyleScan { started_in_block: true, has_code: false, brace_before, in_type_scope };
            }
            if !started_in_block && trimmed.starts_with('#') {
                state.in_macro_continuation = continues;
                return CStyleScan { started_in_block: false, has_code: true, brace_before, in_type_scope };
            }
        }

        if lang == LangFamily::C && !started_in_block && c_type_scope_re().is_match(trimmed) && !trimmed.ends_with(';') {
            state.pending_type_scope = true;
        }

        let mut i = 0;
        while i < len {
            let c = body[i];
            let n = if i + 1 < len { body[i + 1] } else { 0 };

            if state.comment_depth > 0 {
                if nested_comments && c == b'/' && n == b'*' {
                    state.comment_depth += 1;
                    i += 1;
                } else if c == b'*' && n == b'/' {
                    state.comment_depth -= 1;
                    i += 1;
                }
                i += 1;
                continue;
            }

            if state.multiline_close.is_some() {
                if state.multiline_escape && c == b'\\' {
                    i += 2;
                    continue;
                }
                if state.multiline_double_quote_escape && c == b'"' && n == b'"' {
                    i += 2;
                    continue;
                }
                let (is_backtick, closes, close_len) = state
                    .multiline_close
                    .as_ref()
                    .map_or((false, false, 0), |close| (close.as_slice() == b"`", body[i..].starts_with(close.as_slice()), close.len()));
                if lang == LangFamily::Js && is_backtick && c == b'$' && n == b'{' {
                    state.template_braces.push(state.brace_depth);
                    state.brace_depth += 1;
                    state.multiline_close = None;
                    state.multiline_escape = false;
                    state.multiline_double_quote_escape = false;
                    prev_non_space = b'{';
                    prev_non_space_idx = i as i64 + 1;
                    i += 2;
                    continue;
                }
                if closes {
                    i += close_len - 1;
                    state.multiline_close = None;
                    state.multiline_escape = false;
                    state.multiline_double_quote_escape = false;
                    prev_non_space = b'"';
                    prev_non_space_idx = i as i64;
                }
                i += 1;
                continue;
            }

            if c == b'/' && n == b'/' {
                break;
            }
            if c == b'/' && n == b'*' {
                state.comment_depth += 1;
                i += 2;
                continue;
            }

            if c > 32 {
                has_code = true;
            }

            if lang == LangFamily::Js && regex_scan_budget > 0 && c == b'/' && can_start_js_regex(body, i, prev_non_space, prev_non_space_idx) {
                let end = skip_js_regex_literal(body, i);
                regex_scan_budget = regex_scan_budget.saturating_sub(if end > i { end + 1 - i } else { len - i });
                if end > i {
                    prev_non_space = b'/';
                    prev_non_space_idx = end as i64;
                    i = end + 1;
                    continue;
                }
            }

            if c == b'`' && (lang == LangFamily::Js || lang == LangFamily::Go) {
                state.multiline_close = Some(vec![b'`']);
                state.multiline_escape = lang == LangFamily::Js;
                i += 1;
                continue;
            }

            if lang == LangFamily::Java && c == b'"' && body[i..].starts_with(b"\"\"\"") {
                state.multiline_close = Some(b"\"\"\"".to_vec());
                state.multiline_escape = true;
                state.multiline_double_quote_escape = false;
                i += 3;
                continue;
            }

            if lang == LangFamily::Java && c == b'@' && n == b'"' {
                state.multiline_close = Some(vec![b'"']);
                state.multiline_escape = false;
                state.multiline_double_quote_escape = true;
                i += 2;
                continue;
            }

            if lang == LangFamily::Rust && c == b'r' {
                let prev = if i > 0 { body[i - 1] } else { 0 };
                let prev2 = if i > 1 { body[i - 2] } else { 0 };
                let valid_prefix = !is_ident_char(prev) || ((prev == b'b' || prev == b'c') && !is_ident_char(prev2));
                if valid_prefix {
                    let mut hashes = 0;
                    while i + 1 + hashes < len && body[i + 1 + hashes] == b'#' {
                        hashes += 1;
                    }
                    if i + 1 + hashes < len && body[i + 1 + hashes] == b'"' {
                        let mut close = vec![b'"'];
                        close.extend(std::iter::repeat_n(b'#', hashes));
                        state.multiline_close = Some(close);
                        state.multiline_escape = false;
                        i += 2 + hashes;
                        continue;
                    }
                }
            }

            if lang == LangFamily::C && c == b'R' && n == b'"' {
                let prev = if i > 0 { body[i - 1] } else { 0 };
                let prev2 = if i > 1 { body[i - 2] } else { 0 };
                let prev3 = if i > 2 { body[i - 3] } else { 0 };
                let valid_prefix = !is_ident_char(prev)
                    || ((prev == b'L' || prev == b'U' || prev == b'u') && !is_ident_char(prev2))
                    || (prev == b'8' && prev2 == b'u' && !is_ident_char(prev3));
                if valid_prefix {
                    let max_delim = len.min(i + 19);
                    let mut lp = None;
                    let mut k = i + 2;
                    while k < max_delim {
                        let dc = body[k];
                        if dc == b'(' {
                            lp = Some(k);
                            break;
                        }
                        if dc <= 32 || dc == b')' || dc == b'\\' {
                            break;
                        }
                        k += 1;
                    }
                    if let Some(lp) = lp {
                        let mut close = vec![b')'];
                        close.extend_from_slice(&body[i + 2..lp]);
                        close.push(b'"');
                        state.multiline_close = Some(close);
                        state.multiline_escape = false;
                        i = lp + 1;
                        continue;
                    }
                }
            }

            if c == b'"' || c == b'`' || (skip_single_quotes && c == b'\'') {
                i += 1;
                while i < len {
                    if body[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if body[i] == c {
                        break;
                    }
                    i += 1;
                }
                prev_non_space = c;
                prev_non_space_idx = i.min(len - 1) as i64;
                i += 1;
                continue;
            }

            if lang == LangFamily::Rust && c == b'\'' {
                if let Some(end) = rust_char_literal_end(body, i) {
                    prev_non_space = b'\'';
                    prev_non_space_idx = end as i64;
                    i = end + 1;
                    continue;
                }
            }

            if c == b'{' {
                state.brace_depth += 1;
                if state.pending_type_scope {
                    state.type_scope_depths.push(state.brace_depth);
                    state.pending_type_scope = false;
                }
            } else if c == b'}' {
                if state.brace_depth > 0 {
                    state.brace_depth -= 1;
                }
                while state.type_scope_depths.last().is_some_and(|&d| d > state.brace_depth) {
                    state.type_scope_depths.pop();
                }
                if lang == LangFamily::Js && state.template_braces.last().is_some_and(|&d| d == state.brace_depth) {
                    state.template_braces.pop();
                    state.multiline_close = Some(vec![b'`']);
                    state.multiline_escape = true;
                }
            } else if c == b';' && state.pending_type_scope {
                state.pending_type_scope = false;
            }

            if c > 32 {
                prev_non_space = c;
                prev_non_space_idx = i as i64;
            }
            i += 1;
        }

        CStyleScan { started_in_block, has_code, brace_before, in_type_scope }
    }

    /// Verbatim copy of the pre-optimization Python line scanner.
    fn scan_python_reference(body: &[u8], triple: Option<PyTriple>) -> (bool, Option<PyTriple>) {
        let started_in_triple = triple.is_some();
        let mut cur = triple;
        let len = body.len();
        let mut i = 0;
        while i < len {
            let c = body[i];
            if let Some(t) = cur {
                if c == b'\\' {
                    i += 2;
                    continue;
                }
                if body[i..].starts_with(t.seq()) {
                    cur = None;
                    i += 3;
                    continue;
                }
                i += 1;
                continue;
            }
            if c == b'#' {
                break;
            }
            if body[i..].starts_with(b"\"\"\"") {
                cur = Some(PyTriple::Double);
                i += 3;
                continue;
            }
            if body[i..].starts_with(b"'''") {
                cur = Some(PyTriple::Single);
                i += 3;
                continue;
            }
            if c == b'"' || c == b'\'' {
                let q = c;
                i += 1;
                while i < len {
                    if body[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if body[i] == q {
                        break;
                    }
                    i += 1;
                }
            }
            i += 1;
        }
        (started_in_triple, cur)
    }

    #[test]
    fn skipping_scanners_match_reference_state_for_state() {
        let lines = corpus();
        for (lang_idx, lang) in [
            LangFamily::C,
            LangFamily::Js,
            LangFamily::Go,
            LangFamily::Rust,
            LangFamily::Java,
            LangFamily::Schema,
            LangFamily::Css,
        ]
        .into_iter()
        .enumerate()
        {
            let mut fast = CStyleState::default();
            let mut reference = CStyleState::default();
            for line in &lines {
                let trimmed = line.trim_start();
                let a = scan_c_style_line(line.as_bytes(), trimmed, &mut fast, lang);
                let b = scan_reference(line.as_bytes(), trimmed, &mut reference, lang);
                assert!(
                    (a.started_in_block, a.has_code, a.brace_before, a.in_type_scope)
                        == (b.started_in_block, b.has_code, b.brace_before, b.in_type_scope),
                    "lang #{lang_idx}: scan result differs on {line:?}"
                );
                assert!(state_parts(&fast) == state_parts(&reference), "lang #{lang_idx}: state differs after {line:?}");
            }
        }
        let mut fast = None;
        let mut reference = None;
        for line in &lines {
            let a = scan_python_line(line.as_bytes(), fast);
            let b = scan_python_reference(line.as_bytes(), reference);
            assert!(a == b, "python scan differs on {line:?}");
            fast = a.1;
            reference = b.1;
        }
    }

    #[test]
    fn hand_rolled_matchers_match_their_regexes() {
        let lines = corpus();
        let rust_decl = regex::Regex::new(
            r#"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|impl|mod|type|macro_rules!|static)(?:[^0-9A-Za-z_]|$)"#,
        )
        .unwrap();
        let py_decl = regex::Regex::new(r"^\s*(?:async\s+def|def|class)\s+[A-Za-z_][0-9A-Za-z_]*").unwrap();
        let md_decl = regex::Regex::new(r"^#{1,6}\s+\S").unwrap();
        let c_qualified_tail = regex::Regex::new(r"^(?:const|override|final|noexcept)").unwrap();
        let c_ternary_call = regex::Regex::new(r"^:\s*[A-Za-z_$][0-9A-Za-z_$]*\s*\(").unwrap();
        for line in &lines {
            let trimmed = line.trim_start();
            assert_same("control_kw", trimmed, is_control_kw(trimmed), control_kw_re());
            assert_same("control_kw(body)", line, is_control_kw(line), control_kw_re());
            assert_same("rust_decl", line, is_rust_decl(line), &rust_decl);
            assert_same("py_decl", line, is_py_decl(line), &py_decl);
            assert_same("md_decl", line, is_md_decl(line), &md_decl);
            assert_same("go_decl", line, is_go_decl(line), go_decl_re());
            assert_same("c_type_scope", trimmed, is_c_type_scope(trimmed), c_type_scope_re());
            assert_same("c_indented_type", line, is_c_indented_type(line), c_indented_type_re());
            assert_same("c_storage_class", trimmed, is_c_storage_class(trimmed), c_storage_class_re());
            assert_same("allman_tail", trimmed, is_allman_tail(trimmed), allman_tail_re());
            assert_same("c_qualified_tail", trimmed, is_c_qualified_tail(trimmed), &c_qualified_tail);
            assert_same("c_ternary_call", trimmed, is_c_ternary_call(trimmed), &c_ternary_call);
        }
    }

    #[test]
    fn prefilters_accept_everything_their_regex_matches() {
        let lines = corpus();
        for line in &lines {
            let trimmed = line.trim_start();
            let bytes = trimmed.as_bytes();
            let first = bytes.first().copied().unwrap_or(0);
            let ident_start = first.is_ascii_alphabetic() || first == b'_';
            let has_paren = memchr::memchr(b'(', bytes).is_some();
            let has_brace = memchr::memchr(b'{', bytes).is_some();
            assert_necessary("c_single_decl", trimmed, c_single_decl_may_match(trimmed, first, ident_start, has_paren, has_brace), c_single_decl_re());
            assert_necessary("c_qualified_sig_start", trimmed, c_qualified_sig_may_match(ident_start, has_paren), c_qualified_sig_start_re());
            assert_necessary("c_ctor_dtor_start", trimmed, c_ctor_dtor_may_match(first, ident_start, has_paren), c_ctor_dtor_start_re());
            assert_necessary("c_return_type_only", trimmed, c_return_type_only_may_match(trimmed), c_return_type_only_re());
            assert_necessary("c_plain_call", trimmed, c_plain_call_may_match(ident_start, has_brace), c_plain_call_re());
            assert_necessary("vue_block", trimmed, trimmed.starts_with('<'), vue_block_re());
            assert_necessary("js_decl", line, js_decl_may_start(line), js_decl_re());
            assert_necessary("js_arrow_start", line, js_arrow_may_start(line), js_arrow_start_re());
            assert_necessary("js_method_start", line, js_method_may_start(line), js_method_start_re());
            assert_necessary("java_method_start", line, memchr::memchr(b'(', line.as_bytes()).is_some(), java_method_start_re());
        }
    }

    /// The pre-optimization `find_word`: one `match_indices` scan per word.
    fn find_word_reference(s: &str, word: &str) -> Option<usize> {
        let bytes = s.as_bytes();
        let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        s.match_indices(word).find_map(|(pos, _)| {
            let before_ok = pos == 0 || !is_ident(bytes[pos - 1]);
            let after_ok = bytes.get(pos + word.len()).is_none_or(|b| !is_ident(*b));
            (before_ok && after_ok).then_some(pos)
        })
    }

    #[test]
    fn word_search_fast_paths_match_match_indices() {
        let lines = corpus();
        let lists: [&[&str]; 6] = [
            &["function", "class", "interface", "enum", "namespace", "type"],
            &[
                "class", "interface", "enum", "record", "struct", "object", "trait", "protocol", "extension", "actor", "namespace",
                "delegate", "fun", "func", "function",
            ],
            &["module", "class", "def"],
            &["defmodule", "defprotocol", "defimpl", "defmacro", "defmacrop", "defstruct", "defp", "def"],
            &[
                "message", "service", "rpc", "enum", "oneof", "type", "interface", "input", "union", "scalar", "query", "mutation",
                "subscription",
            ],
            &["struct", "enum", "union", "class", "namespace"],
        ];
        for line in &lines {
            for s in [line.as_str(), line.trim_start()] {
                for list in lists {
                    for word in list {
                        assert_eq!(find_word(s, word), find_word_reference(s, word), "{word} in {s:?}");
                    }
                    let reference = list
                        .iter()
                        .filter_map(|kw| find_word_reference(s, kw).map(|pos| (pos, *kw)))
                        .min_by_key(|(pos, _)| *pos);
                    assert_eq!(find_word_any(s, list), reference, "{list:?} in {s:?}");
                }
                for word in ["const", "async", "pub", "default", "extern", "define", "typedef"] {
                    assert_eq!(find_word(s, word), find_word_reference(s, word), "{word} in {s:?}");
                }
            }
        }
    }

    #[test]
    fn identifier_fast_paths_match_their_regexes() {
        let lines = corpus();
        for line in &lines {
            for s in [line.as_str(), line.trim_start()] {
                assert_eq!(leading_ident(s, false), leading_ident_re(s, false), "word leading ident {s:?}");
                assert_eq!(leading_ident(s, true), leading_ident_re(s, true), "js leading ident {s:?}");
            }
            let before = line.trim_end();
            assert_eq!(ident_at_end(before, false), ident_at_end_re(before, false), "word ident at end {before:?}");
            assert_eq!(ident_at_end(before, true), ident_at_end_re(before, true), "js ident at end {before:?}");
        }
    }

    #[test]
    fn utf16_guard_and_line_splitting_match_reference_semantics() {
        let lines = corpus();
        for line in &lines {
            let reference: usize = line.chars().map(char::len_utf16).sum();
            for max in [0usize, 1, 5, 140, 400] {
                assert_eq!(utf16_len_exceeds(line, max), reference > max, "{line:?} max {max}");
            }
        }
        let texts = [
            "", "\n", "a", "a\n", "a\n\n", "\n\n\n", "a\r\nb\r\n", "a\r\nb", "\r\n", "x\r", "x\r\n", "\u{FEFF}bom\nz",
            "a\nb\nc", "a\rb", "a\rb\r\n", "one\ntwo\r\nthree\n\n", "a\nb\n\n\n",
        ];
        for text in texts {
            let full = split_lines_preserve_count(text);
            assert_eq!(count_lines(text), full.len(), "{text:?}");
            for max in [0usize, 1, 2, 3, 5, usize::MAX] {
                let prefix = split_lines_prefix(text, max);
                let expect: Vec<&str> = full.iter().copied().take(max).collect();
                assert_eq!(prefix, expect, "{text:?} max {max}");
            }
        }
    }
}
