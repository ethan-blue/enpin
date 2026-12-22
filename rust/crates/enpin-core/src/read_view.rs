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
                // A line that cannot fit whole is reported, never emitted as a partial prefix (TS `sliceLinesBounded`).
                return ViewResult {
                    text: first_line_exceeds_notice(ln, lines[idx].len(), max_bytes),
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
    fn c_qualified_tail_re = r"^(?:const|override|final|noexcept)";
    fn c_ternary_call_re = r"^:\s*[A-Za-z_$][0-9A-Za-z_$]*\s*\(";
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
    fn py_decl_re = r"^\s*(?:async\s+def|def|class)\s+[A-Za-z_][0-9A-Za-z_]*";
    fn java_type_re = r"^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|data|value|inline|virtual|async|partial|readonly|extern|unsafe|fileprivate|mutating|nonmutating)\s+)*(?:class|interface|enum|record|struct|object|trait|protocol|extension|actor|namespace|delegate|fun|func|function|def)\b";
    /// Modifier-led method header: `  public static List<String> loadAll(`.
    fn java_method_start_re = r"^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|suspend|inline|virtual|async|native|default|fileprivate)\s+)+[^(;={]{1,100}\s+[A-Za-z_][0-9A-Za-z_]*(?:<[^>\n]{1,60}>)?\s*\(";
    fn java_throws_tail_re = r"^(?:throws|where)\b";
    fn go_decl_re = r"^(?:func\s+|type\s+[A-Za-z_][0-9A-Za-z_]*\b|package\s+)";
    /// Anchored Rust item header: optional visibility and qualifiers, then one item keyword.
    /// Anchored Rust item header: optional visibility and qualifiers, then one item keyword (`macro_rules!`
    /// ends in `!`, so the boundary is a non-identifier character rather than `\b`).
    fn rust_decl_re = r#"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|impl|mod|type|macro_rules!|static)(?:[^0-9A-Za-z_]|$)"#;
    fn md_decl_re = r"^#{1,6}\s+\S";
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

/// Length in UTF-16 code units, matching the TypeScript reference's `string.length` checks.
fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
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

/// Byte offset of the first whole-word occurrence of `word` in `s`.
fn find_word(s: &str, word: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    s.match_indices(word).find_map(|(pos, _)| {
        let before_ok = pos == 0 || !is_ident(bytes[pos - 1]);
        let after_ok = bytes.get(pos + word.len()).is_none_or(|b| !is_ident(*b));
        (before_ok && after_ok).then_some(pos)
    })
}

/// Leading identifier of `s` (`$` allowed only when `dollar`); empty when `s` does not start with one.
/// Uses the same Unicode `ID_Start`/`ID_Continue` classes as the declaration regexes, so combining
/// marks and non-ASCII names extract exactly as they match.
fn leading_ident(s: &str, dollar: bool) -> &str {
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

/// Identifier immediately before the first `(` of `s` (whitespace, a leading `~`, generic parameters,
/// and a JS `#` excluded).
fn ident_before_paren(s: &str, js: bool) -> Option<String> {
    let paren = s.find('(')?;
    let before = strip_trailing_angle_group(s[..paren].trim_end());
    let re = if js { js_ident_at_end_re() } else { word_ident_at_end_re() };
    named(re.find(before).map_or("", |m| m.as_str()))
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
    let keyword = KEYWORDS
        .iter()
        .filter_map(|kw| find_word(trimmed, kw).map(|pos| (kw, pos)))
        .min_by_key(|(_, pos)| *pos);
    // `const name = function g() {}` binds `name`; the named function expression is not the outer symbol.
    if let Some(const_pos) = find_word(trimmed, "const").filter(|p| keyword.is_none_or(|(_, k)| *p < k)) {
        if let Some(name) = named(js_ident(trimmed[const_pos + 5..].trim_start())) {
            return Some(name);
        }
    }
    if let Some((kw, pos)) = keyword {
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
    if let Some((pos, kw)) = TYPE_KEYWORDS.iter().filter_map(|kw| find_word(trimmed, kw).map(|pos| (pos, *kw))).min_by_key(|(pos, _)| *pos) {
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
    let (pos, kw) = keywords
        .iter()
        .filter_map(|kw| find_word(s, kw).map(|pos| (pos, *kw)))
        .min_by_key(|(pos, _)| *pos)?;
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

/// Advance comment, multi-line string, and brace/type-scope state across one line in O(line) time
/// (port of `scanCStyleLine`).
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
fn scan_python_line(body: &[u8], triple: Option<PyTriple>) -> (bool, Option<PyTriple>) {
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
                    let continues = tail.is_empty() || allman_tail_re().is_match(&tail);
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
    if tail.starts_with(':') && !c_ternary_call_re().is_match(tail) {
        return tail.contains('{') || (is_header && tail.contains(';'));
    }
    false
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
    if control_kw_re().is_match(trimmed) {
        return false;
    }
    let indented = body.as_bytes().first().is_some_and(|b| *b == b' ' || *b == b'\t');

    if !indented {
        if c_single_decl_re().is_match(trimmed) {
            return true;
        }
        // Multi-line function signature or header prototype: `static int foo(\n  int a\n) {`
        if c_qualified_sig_start_re().is_match(trimmed) {
            if let Some(tail) = tail_after_balanced_paren(lines, idx) {
                if tail.contains('{') || (is_header && tail.starts_with(';')) {
                    return true;
                }
            }
        }
        // Two-line return type + function name: the previous non-empty line is a return type, current starts `name(`.
        if idx > 0 && c_ctor_dtor_start_re().is_match(trimmed) {
            let prev = strip_line_comment(lines[idx - 1]).trim();
            if !prev.is_empty() && !control_kw_re().is_match(prev) && c_return_type_only_re().is_match(prev) {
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
    if c_indented_type_re().is_match(body) {
        return true;
    }
    if (1..=2).contains(&brace_before) && (c_qualified_sig_start_re().is_match(trimmed) || c_ctor_dtor_start_re().is_match(trimmed)) {
        // Reject obvious function calls like `foo(a, b);` in .c/.cpp; allow C++ constructors/methods inside
        // type scopes or qualified methods/header declarations.
        let Some(tail) = tail_after_balanced_paren(lines, idx) else {
            return false;
        };
        if ["&&", "||", "?", ",", "."].iter().any(|p| tail.starts_with(p)) {
            return false;
        }
        let const_tail = tail.contains('{') || c_qualified_tail_re().is_match(&tail) || tail.starts_with(": ") || tail.starts_with("= 0") || tail.starts_with("= default") || tail.starts_with("= delete");
        if in_type_scope && const_tail {
            return true;
        }
        if tail.contains('{') && !c_plain_call_re().is_match(trimmed) {
            return true;
        }
        if c_storage_class_re().is_match(trimmed)
            && (tail.contains('{') || tail.starts_with(';') || c_qualified_tail_re().is_match(&tail))
        {
            return true;
        }
        if c_qualified_sig_start_re().is_match(trimmed)
            && (tail.contains('{') || (is_header && (tail.starts_with(';') || c_qualified_tail_re().is_match(&tail))))
        {
            return true;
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
    if is_markup_script && vue_block_re().is_match(trimmed) {
        return true;
    }
    if control_kw_re().is_match(trimmed) {
        return false;
    }
    if js_decl_re().is_match(body) {
        return true;
    }
    // Multi-line arrow function: `export const fn = async (\n  a: number\n) =>`
    if js_arrow_start_re().is_match(body) {
        if let Some(tail) = tail_after_balanced_paren(lines, idx) {
            if tail.contains("=>") {
                return true;
            }
        }
    }
    // Single- or multi-line class/object method: `  async execute(\n  ...\n): Promise<R> {`
    if brace_before >= 1 && js_method_start_re().is_match(body) {
        if let Some(tail) = tail_after_balanced_paren(lines, idx) {
            if is_js_method_tail(&tail, is_header) {
                return true;
            }
        }
    }
    false
}

fn match_java_line(lines: &[&str], idx: usize, body: &str, trimmed: &str) -> bool {
    if control_kw_re().is_match(trimmed) {
        return false;
    }
    if java_type_re().is_match(body) {
        return true;
    }
    if java_method_start_re().is_match(body) {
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
    if utf16_len(body) > MAX_OUTLINE_LINE_LEN {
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

        if trimmed.is_empty() || utf16_len(body) > 400 {
            continue;
        }

        let matched = match lang {
            LangFamily::C => match_c_line(&lines, idx, body, trimmed, brace_before, in_type_scope, lang_info.is_header),
            LangFamily::Js => match_js_line(&lines, idx, body, trimmed, brace_before, lang_info.is_markup_script, lang_info.is_header),
            LangFamily::Py => py_decl_re().is_match(body),
            LangFamily::Java => match_java_line(&lines, idx, body, trimmed),
            LangFamily::Go => go_decl_re().is_match(body),
            LangFamily::Rust => rust_decl_re().is_match(body),
            LangFamily::Md => md_decl_re().is_match(body),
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
            LangFamily::Other => md_decl_re().is_match(body) || generic_decl_re().is_match(trimmed),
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
    let lines = split_lines_preserve_count(clean);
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
