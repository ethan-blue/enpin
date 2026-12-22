//! 4-mode exact editing (`edits`, `hashlines`, `patch`, `wholeFile`) and atomic-preflight
//! multi-file `apply_patch` (Codex `*** Begin Patch` / unified diff) preserving exact encoding, BOM, and EOL.

use crate::encoding::{encode_strict, restore_line_endings_cow, FileKind, LineEndingKind};
use crate::hashline::{line_hash, parse_anchor};
use crate::phase;
use crate::lock::{
    canonical_lock_key, canonical_lock_path, file_identity_for_path, normalize_path_key,
    try_with_locked_canonical_key, validate_writable_path, with_locked_canonical_keys,
    FileIdentity,
};
use crate::store::{
    open_writable_regular_handle, stage_temp_file_with_durability, CharsetStore,
    PendingUndo, PreparedWrite, UndoEntry, WriteOutcome,
};
#[cfg(windows)]
use crate::lock::is_lock_likely_uncontended;
#[cfg(windows)]
use crate::store::{
    create_ads_guard_for_pinned, late_ads_rescue_active, spawn_stage_task, sha1_hex, FileSnapshot,
    verify_pinned_write_exclusive_handle_nlink, volume_may_have_named_streams_cached,
    StageTask, StagedFile,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

mod unified_batch_eof;
mod unified_eof;

#[derive(Debug, Clone, Deserialize)]
pub struct ExactEdit {
    #[serde(rename = "oldText")]
    pub old_text: String,
    #[serde(rename = "newText")]
    pub new_text: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HashlineEditOp {
    pub op: String,
    pub start: Option<String>,
    pub end: Option<String>,
    pub anchor: Option<String>,
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyPatchFileResult {
    pub action: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_to: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyPatchResult {
    pub files: Vec<ApplyPatchFileResult>,
    pub batch_id: Option<u64>,
    pub summary: String,
}

/// Recoverable changes verified before a failed patch commit. A destination
/// written by an incomplete Move is not a completed operation.
#[derive(Debug)]
pub struct PatchCommitReceipt {
    pub completed_labels: Vec<String>,
    pub failed_operation_verified_change: Option<String>,
    pub batch_id: Option<u64>,
    pub failed_operation_may_have_mutated: bool,
}

#[derive(Debug)]
pub struct ApplyPatchError {
    pub message: String,
    pub receipt: Option<PatchCommitReceipt>,
}

fn failed_patch_receipt(
    error: &str,
    labels: &[String],
    batch_id: Option<u64>,
    destination_only: bool,
) -> Option<PatchCommitReceipt> {
    let explicitly_not_applied = error.strip_prefix('[')
        .and_then(|s| s.split_once(']'))
        .and_then(|(tag, _)| tag.split_once(';'))
        .is_some_and(|(_, outcome)| outcome.trim() == "not_applied");
    let failed_operation_may_have_mutated = destination_only || !explicitly_not_applied;
    if labels.is_empty() && !failed_operation_may_have_mutated {
        return None;
    }
    let (completed, destination) = if destination_only {
        let (destination, completed) = labels.split_last().expect("Move verified its destination");
        (completed, Some(destination.clone()))
    } else {
        (labels, None)
    };
    Some(PatchCommitReceipt {
        completed_labels: completed.to_vec(),
        failed_operation_verified_change: destination,
        batch_id: if labels.is_empty() { None } else { batch_id },
        failed_operation_may_have_mutated,
    })
}

fn normalize_lf(s: &str) -> Cow<'_, str> {
    restore_line_endings_cow(s, LineEndingKind::LF)
}

/// Byte offset of the first occurrence of `needle` in `text`. Both are valid UTF-8 and `needle` is a
/// whole string, so a byte-level match always lies on a character boundary exactly like `str::find`;
/// `memchr::memmem` searches with SIMD, which matters for the two full-file passes per edit below.
#[inline]
fn find_substring(text: &str, needle: &str) -> Option<usize> {
    memchr::memmem::find(text.as_bytes(), needle.as_bytes())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiDiffWindow {
    pub old_start_line: usize,
    pub new_start_line: usize,
    pub old_text: String,
    pub new_text: String,
    pub reaches_eof: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiEditOutcome {
    pub applied: bool,
    pub changed: bool,
    pub verified: bool,
    pub committed: bool,
    pub version: String,
    pub before_version: String,
    pub before_bytes: usize,
    pub bytes_on_disk: usize,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub key: String,
    pub undo_id: Option<u64>,
    pub edit_count: usize,
    pub max_lines: usize,
    pub auto_commit: bool,
    pub diff_windows: Vec<PiDiffWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preformatted_diff: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preformatted_patch: Option<String>,
    pub first_changed_line: Option<usize>,
}

/// Fast-path native Rust formatter matching Pi's `generateDiffString` + `generateUnifiedPatch`
/// for clean single-hunk line edits (99% of edits), avoiding JS Myers diff & large JSON copies.
fn try_format_simple_pi_diff(
    display_path: &str,
    windows: &[PiDiffWindow],
    max_lines: usize,
) -> Option<(String, String, Option<usize>)> {
    const DISPLAY_LIMIT: usize = 32 * 1024;
    const DIFF_CONTEXT: usize = 4;
    if windows.len() != 1 {
        return None;
    }
    let w = &windows[0];
    if !w.old_text.ends_with('\n') || !w.new_text.ends_with('\n') {
        return None;
    }
    let old_lines: Vec<&str> = w.old_text[..w.old_text.len() - 1].split('\n').collect();
    let new_lines: Vec<&str> = w.new_text[..w.new_text.len() - 1].split('\n').collect();
    let mut prefix = 0usize;
    let min_len = old_lines.len().min(new_lines.len());
    while prefix < min_len && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (min_len - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let old_mid_end = old_lines.len() - suffix;
    let new_mid_end = new_lines.len() - suffix;
    if prefix == old_mid_end && prefix == new_mid_end {
        return Some((String::new(), String::new(), None));
    }
    // Only use direct prefix/suffix framing for localized changes; complex multi-block edits
    // inside one window defer to JS Myers diff so interleaved unchanged lines align identically.
    let old_changed = old_mid_end - prefix;
    let new_changed = new_mid_end - prefix;
    if old_changed > 32 || new_changed > 32 {
        return None;
    }
    if old_changed > 1 && new_changed > 1 {
        // Check that no inner line is identical (otherwise Myers would split into 2 hunks).
        for ol in &old_lines[prefix..old_mid_end] {
            if new_lines[prefix..new_mid_end].contains(ol) {
                return None;
            }
        }
    }

    let first_changed_line = Some(w.new_start_line + prefix);
    let ctx_before_start = prefix.saturating_sub(DIFF_CONTEXT);
    let ctx_after_end = (old_mid_end + DIFF_CONTEXT).min(old_lines.len());

    // Early byte-budget check BEFORE allocating formatted strings!
    let mut est_diff_bytes = 0usize;
    for l in &old_lines[ctx_before_start..prefix] {
        est_diff_bytes += l.len() + 8;
    }
    for l in &old_lines[prefix..old_mid_end] {
        est_diff_bytes += l.len() + 8;
    }
    for l in &new_lines[prefix..new_mid_end] {
        est_diff_bytes += l.len() + 8;
    }
    for l in &old_lines[old_mid_end..ctx_after_end] {
        est_diff_bytes += l.len() + 8;
    }
    if est_diff_bytes > DISPLAY_LIMIT + 256 {
        return Some(("Diff omitted: exceeds display limit.".to_string(), String::new(), first_changed_line));
    }

    use std::fmt::Write as _;
    let width = max_lines.max(1).to_string().len();
    let mut diff = String::with_capacity(est_diff_bytes + 64);
    let needs_leading_ellipsis = w.old_start_line + ctx_before_start > 1;
    if needs_leading_ellipsis {
        let _ = writeln!(&mut diff, " {:width$} ...", "", width = width);
    }
    for (idx, line) in old_lines[ctx_before_start..prefix].iter().enumerate() {
        let ln = w.old_start_line + ctx_before_start + idx;
        let _ = writeln!(&mut diff, " {:>width$} {}", ln, line, width = width);
    }
    for (idx, line) in old_lines[prefix..old_mid_end].iter().enumerate() {
        let ln = w.old_start_line + prefix + idx;
        let _ = writeln!(&mut diff, "-{:>width$} {}", ln, line, width = width);
    }
    for (idx, line) in new_lines[prefix..new_mid_end].iter().enumerate() {
        let ln = w.new_start_line + prefix + idx;
        let _ = writeln!(&mut diff, "+{:>width$} {}", ln, line, width = width);
    }
    for (idx, line) in old_lines[old_mid_end..ctx_after_end].iter().enumerate() {
        let ln = w.old_start_line + old_mid_end + idx;
        let _ = writeln!(&mut diff, " {:>width$} {}", ln, line, width = width);
    }
    let reaches_eof = w.reaches_eof && ctx_after_end == old_lines.len();
    if !reaches_eof {
        let _ = writeln!(&mut diff, " {:width$} ...", "", width = width);
    }
    if diff.ends_with('\n') {
        diff.pop();
    }

    let final_diff = if diff.len() <= DISPLAY_LIMIT {
        diff
    } else {
        return Some(("Diff omitted: exceeds display limit.".to_string(), String::new(), first_changed_line));
    };

    let hunk_old_start = w.old_start_line + ctx_before_start;
    let hunk_new_start = w.new_start_line + ctx_before_start;
    let hunk_old_count = ctx_after_end - ctx_before_start;
    let hunk_new_count = (prefix - ctx_before_start) + new_changed + (ctx_after_end - old_mid_end);
    let mut patch = String::with_capacity(final_diff.len() + display_path.len() * 2 + 64);
    let _ = writeln!(&mut patch, "--- {display_path}");
    let _ = writeln!(&mut patch, "+++ {display_path}");
    let _ = writeln!(
        &mut patch,
        "@@ -{},{} +{},{} @@",
        hunk_old_start, hunk_old_count, hunk_new_start, hunk_new_count
    );
    for line in &old_lines[ctx_before_start..prefix] {
        let _ = writeln!(&mut patch, " {line}");
    }
    for line in &old_lines[prefix..old_mid_end] {
        let _ = writeln!(&mut patch, "-{line}");
    }
    for line in &new_lines[prefix..new_mid_end] {
        let _ = writeln!(&mut patch, "+{line}");
    }
    for line in &old_lines[old_mid_end..ctx_after_end] {
        let _ = writeln!(&mut patch, " {line}");
    }
    let final_patch = if patch.len() <= DISPLAY_LIMIT { patch } else { String::new() };
    Some((final_diff, final_patch, first_changed_line))
}

fn count_lf(bytes: &[u8]) -> usize {
    memchr::memchr_iter(b'\n', bytes).count()
}

/// Fixed-capacity ring of the most recent line starts (a window's leading context lines).
struct RecentStarts {
    buf: Vec<usize>,
    head: usize,
    len: usize,
}

impl RecentStarts {
    fn new(cap: usize) -> Self {
        RecentStarts { buf: vec![0; cap.max(1)], head: 0, len: 0 }
    }

    fn push(&mut self, v: usize) {
        let cap = self.buf.len();
        if self.len < cap {
            self.buf[(self.head + self.len) % cap] = v;
            self.len += 1;
        } else {
            self.buf[self.head] = v;
            self.head = (self.head + 1) % cap;
        }
    }

    fn front(&self) -> Option<usize> {
        (self.len > 0).then(|| self.buf[self.head])
    }
}

/// Consume every newline positioned before `target`; afterwards `line_start` is the start of the line
/// holding `target` and `cur_line` its 1-based number.
fn advance_to_newline_before(
    target: usize,
    newlines: &mut std::iter::Peekable<memchr::Memchr<'_>>,
    line_start: &mut usize,
    cur_line: &mut usize,
    recent: &mut RecentStarts,
) {
    while let Some(&pos) = newlines.peek() {
        if pos >= target {
            break;
        }
        newlines.next();
        *line_start = pos + 1;
        *cur_line += 1;
        recent.push(pos + 1);
    }
}

/// End offset and line number after `count` further newlines plus one more (or EOF), without
/// consuming from `newlines`.
fn lookahead_lines(
    from_line: usize,
    count: usize,
    newlines: &mut std::iter::Peekable<memchr::Memchr<'_>>,
    len: usize,
) -> (usize, usize, bool) {
    let mut look = newlines.clone();
    let mut l = from_line;
    for _ in 0..count {
        if look.next().is_none() {
            return (len, l, true);
        }
        l += 1;
    }
    match look.next() {
        Some(p) => (p + 1, l, p + 1 == len),
        None => (len, l, true),
    }
}

/// Extract compact +/-`pad`-line windows around sorted non-overlapping byte ranges inside `lf_before`
/// so host UIs can render exact diffs in O(changed) time without transferring megabyte files across FFI.
fn build_pi_diff_windows(
    lf_before: &str,
    ranges: &[(usize, usize, Cow<'_, str>)],
    pad: usize,
) -> (Vec<PiDiffWindow>, usize, Option<usize>) {
    if ranges.is_empty() {
        return (Vec::new(), count_lf(lf_before.as_bytes()) + 1, None);
    }
    let bytes = lf_before.as_bytes();
    let len = bytes.len();
    // One SIMD pass over the newlines drives every line-number computation (the previous walk issued
    // one `memchr` per line); `recent` keeps the last `pad + 1` line starts for the leading context.
    let mut newlines = memchr::memchr_iter(b'\n', bytes).peekable();
    let mut recent_starts = RecentStarts::new(pad + 1);
    recent_starts.push(0);
    let mut cur_line: usize = 1;
    let mut line_start: usize = 0;

    struct RawWin<'a> {
        old_start_line: usize,
        old_end_line: usize,
        char_start: usize,
        char_end: usize,
        reaches_eof: bool,
        spans: Vec<(usize, usize, &'a str)>,
    }

    let mut raw_windows: Vec<RawWin<'_>> = Vec::with_capacity(ranges.len());
    let mut first_line_hint: Option<usize> = None;
    const MAX_DIFF_WINDOW_BYTES: usize = 32 * 1024;
    let mut total_window_bytes: usize = 0;
    let mut exceeded_display = false;

    for (s, e, repl) in ranges {
        advance_to_newline_before(*s, &mut newlines, &mut line_start, &mut cur_line, &mut recent_starts);
        if first_line_hint.is_none() {
            first_line_hint = Some(cur_line);
        }
        let back_steps = recent_starts.len.saturating_sub(1);
        let w_start_line = cur_line.saturating_sub(back_steps);
        let w_char_start = recent_starts.front().unwrap_or(0);

        advance_to_newline_before(*e, &mut newlines, &mut line_start, &mut cur_line, &mut recent_starts);
        let (w_char_end, w_end_line, eof) = lookahead_lines(cur_line, pad, &mut newlines, len);

        if w_char_end.saturating_sub(w_char_start) > MAX_DIFF_WINDOW_BYTES
            || repl.len() > MAX_DIFF_WINDOW_BYTES
        {
            exceeded_display = true;
            break;
        }
        total_window_bytes = total_window_bytes.saturating_add(w_char_end.saturating_sub(w_char_start));
        if total_window_bytes > MAX_DIFF_WINDOW_BYTES {
            exceeded_display = true;
            break;
        }

        if let Some(prev) = raw_windows.last_mut() {
            if w_start_line <= prev.old_end_line + 10 {
                prev.old_end_line = prev.old_end_line.max(w_end_line);
                prev.char_end = prev.char_end.max(w_char_end);
                prev.reaches_eof |= eof;
                prev.spans.push((*s, *e, repl.as_ref()));
                continue;
            }
        }
        raw_windows.push(RawWin {
            old_start_line: w_start_line,
            old_end_line: w_end_line,
            char_start: w_char_start,
            char_end: w_char_end,
            reaches_eof: eof,
            spans: vec![(*s, *e, repl.as_ref())],
        });
    }

    // `newlines` sits exactly at `line_start`, so what is left is the tail line count.
    let total_before_lines = cur_line + newlines.count();
    if exceeded_display {
        return (Vec::new(), total_before_lines, first_line_hint);
    }
    let mut line_delta: isize = 0;
    let mut out = Vec::with_capacity(raw_windows.len());
    for w in raw_windows {
        let new_start_line = (w.old_start_line as isize + line_delta).max(1) as usize;
        let old_text = lf_before[w.char_start..w.char_end].to_string();
        let mut new_text = String::with_capacity(old_text.len() + 64);
        let mut pos = w.char_start;
        for (s, e, r) in &w.spans {
            new_text.push_str(&lf_before[pos..*s]);
            new_text.push_str(r);
            pos = *e;
            let added = count_lf(r.as_bytes()) as isize;
            let removed = count_lf(&bytes[*s..*e]) as isize;
            line_delta += added - removed;
        }
        new_text.push_str(&lf_before[pos..w.char_end]);
        out.push(PiDiffWindow {
            old_start_line: w.old_start_line,
            new_start_line,
            old_text,
            new_text,
            reaches_eof: w.reaches_eof,
        });
    }
    let total_after_lines = (total_before_lines as isize + line_delta).max(1) as usize;
    (out, total_before_lines.max(total_after_lines), first_line_hint)
}

/// Apply exact search-and-replace edits and also return compact diff windows for Pi's UI renderer.
pub fn plan_exact_edits_with_windows(
    before: &str,
    edits: &[ExactEdit],
    window_pad: usize,
) -> Result<(String, Vec<PiDiffWindow>, usize, Option<usize>), String> {
    if edits.is_empty() {
        return Err("[INVALID_INPUT; not_applied] edits[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let mut ranges: Vec<(usize, usize, Cow<'_, str>)> = Vec::with_capacity(edits.len());

    for (idx, ed) in edits.iter().enumerate() {
        if ed.old_text.is_empty() {
            return Err(format!("[INVALID_INPUT; not_applied] edits[{idx}].oldText cannot be empty."));
        }
        let needle = normalize_lf(&ed.old_text);
        let repl = normalize_lf(&ed.new_text);
        let first = find_substring(&lf, &needle).ok_or_else(|| {
            format!("[NO_MATCH; not_applied] edits[{idx}].oldText not found in file.")
        })?;
        let step = needle.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        if find_substring(&lf[first + step..], &needle).is_some() {
            return Err(format!(
                "[AMBIGUOUS_MATCH; not_applied] edits[{idx}].oldText matched multiple locations; include more surrounding context."
            ));
        }
        ranges.push((first, first + needle.len(), repl));
    }

    ranges.sort_by_key(|r| r.0);
    for w in ranges.windows(2) {
        if w[0].1 > w[1].0 {
            return Err("[OVERLAPPING_EDITS; not_applied] Two edits overlap in the target file.".into());
        }
    }

    let (windows, max_lines, first_line) = build_pi_diff_windows(lf.as_ref(), &ranges, window_pad);
    // When `before` has no CR and we only change small spans in a large file, capacity-exact memcpy
    // avoids reallocation overhead.
    let total_delta: isize = ranges
        .iter()
        .map(|(s, e, r)| r.len() as isize - (*e - *s) as isize)
        .sum();
    let out_cap = (lf.len() as isize + total_delta).max(0) as usize;
    let mut out = String::with_capacity(out_cap);
    let mut cursor = 0usize;
    for (s, e, repl) in ranges {
        out.push_str(&lf[cursor..s]);
        out.push_str(&repl);
        cursor = e;
    }
    out.push_str(&lf[cursor..]);
    Ok((out, windows, max_lines, first_line))
}

#[cfg(windows)]
struct SpeculativePiPlan {
    cached_snap: std::sync::Arc<FileSnapshot>,
    spec_configured: Option<crate::config::EffectiveRule>,
    plan: PreparedWrite,
    diff_windows: Vec<PiDiffWindow>,
    max_lines: usize,
    first_changed_line: Option<usize>,
}

/// Pure in-memory speculative edit planning from a warm snapshot before acquiring the lock.
/// Never touches disk and never trusts cached bytes without full under-lock live-byte verification.
#[cfg(windows)]
fn prepare_speculative_pi_edit(
    store: &CharsetStore,
    validated: &Path,
    edits: &[ExactEdit],
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    window_pad: usize,
) -> Option<SpeculativePiPlan> {
    let cached_snap = store.cached_snapshot_for(validated)?;
    if cached_snap.eol == LineEndingKind::MIXED {
        return None;
    }
    if let Some(exp) = expected_version {
        if cached_snap.sha1 != exp {
            return None;
        }
    } else if let Some(obs) = store.lookup_baseline(&cached_snap.key, caller_id) {
        if obs != cached_snap.sha1 {
            return None;
        }
    }
    let spec_configured = store.effective_rule_for(validated);
    if store.config_hint_for_file(validated) != cached_snap.config_hint {
        return None;
    }
    let (next_text, diff_windows, max_lines, first_changed_line) =
        phase::scope("edit:plan_edits", || plan_exact_edits_with_windows(&cached_snap.text, edits, window_pad)).ok()?;
    let defer_sha1 = cached_snap.raw.len() > 32 * 1024;
    let plan = phase::scope("edit:prepare_write", || {
        store.prepare_write_locked_owned(
            validated,
            next_text,
            Some(&cached_snap.sha1),
            caller_id,
            Some(std::sync::Arc::clone(&cached_snap)),
            defer_sha1,
        )
    })
    .ok()?;
    if !plan.changed {
        return None;
    }
    Some(SpeculativePiPlan {
        cached_snap,
        spec_configured,
        plan,
        diff_windows,
        max_lines,
        first_changed_line,
    })
}

fn finalize_pi_edit_outcome(
    outcome: WriteOutcome,
    exp_sha: String,
    before_bytes: usize,
    snap_key: String,
    edit_count: usize,
    max_lines: usize,
    auto_commit: bool,
    display_path: Option<&str>,
    mut diff_windows: Vec<PiDiffWindow>,
    mut first_changed_line: Option<usize>,
) -> PiEditOutcome {
    let (preformatted_diff, preformatted_patch) = if outcome.changed {
        if let Some(dp) = display_path {
            if let Some((d, p, fl)) = try_format_simple_pi_diff(dp, &diff_windows, max_lines) {
                diff_windows.clear();
                if fl.is_some() {
                    first_changed_line = fl;
                }
                (Some(d), Some(p))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        }
    } else {
        diff_windows.clear();
        (None, None)
    };
    PiEditOutcome {
        applied: outcome.applied,
        changed: outcome.changed,
        verified: outcome.verified,
        committed: outcome.committed,
        version: outcome.version,
        before_version: exp_sha,
        before_bytes,
        bytes_on_disk: outcome.bytes_on_disk,
        encoding: outcome.encoding,
        bom: outcome.bom,
        eol: outcome.eol,
        key: snap_key,
        undo_id: outcome.undo_id,
        edit_count,
        max_lines,
        auto_commit,
        diff_windows,
        preformatted_diff,
        preformatted_patch,
        first_changed_line: if outcome.changed { first_changed_line } else { None },
    }
}

enum LockedPiResult {
    Done(PiEditOutcome),
    KeyMismatch(String),
    TooLarge,
}

/// When a warm speculative plan exists, the target's attributes/stamp still match (not read-only
/// or a reparse point), and neither an in-process mutex nor an on-disk `.lock` claim is currently
/// held, start staging ONLY to a private random-named temp file while acquiring the lock.
/// Target inspection, byte/identity verification, ADS guard, rename, and Gate 2 still execute
/// strictly inside the cooperative lock, and any mismatch synchronously deletes the private stage.
#[cfg(windows)]
fn maybe_spawn_pre_lock_stage(
    validated: &Path,
    lock_key: &str,
    speculative: Option<&SpeculativePiPlan>,
) -> Option<StageTask<Result<StagedFile, String>>> {
    let spec = speculative?;
    if !CharsetStore::matches_live_fast_metadata(validated, spec.cached_snap.stamp) {
        return None;
    }
    if !is_lock_likely_uncontended(lock_key) {
        return None;
    }
    let stage_path = validated.to_path_buf();
    let stage_bytes = std::sync::Arc::clone(&spec.plan.encoded);
    let stage_durability = spec.plan.durability;
    Some(spawn_stage_task(move || {
        phase::scope("stage:open_write", || {
            stage_temp_file_with_durability(&stage_path, &stage_bytes, stage_durability)
        })
    }))
}

#[allow(clippy::too_many_arguments)]
fn run_locked_pi_exact_edit(
    store: &CharsetStore,
    validated: &Path,
    lock_key: &str,
    check_key_mismatch: bool,
    max_bytes_limit: Option<usize>,
    display_path: Option<&str>,
    edits: &[ExactEdit],
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    window_pad: usize,
    #[cfg(windows)] speculative: Option<SpeculativePiPlan>,
    #[cfg(windows)] pre_stage: Option<StageTask<Result<StagedFile, String>>>,
) -> Result<LockedPiResult, String> {
    #[cfg(windows)]
    let (snap, attached, pinned_source) = if let Some(mut spec) = speculative.filter(|s| {
        pre_stage.is_some()
            || CharsetStore::matches_live_fast_metadata(validated, s.cached_snap.stamp)
    }) {
        // Under the cooperative lock, reuse the uncontended pre-lock stage or start strict staging
        // (Create+Write+FlushFileBuffers) on the parked I/O worker while simultaneously verifying
        // live bytes/identity/config/ADS and creating the strict ADS hardlink guard on this thread.
        let stage_task = match pre_stage {
            Some(task) => task,
            None => {
                let stage_path = validated.to_path_buf();
                let stage_bytes = std::sync::Arc::clone(&spec.plan.encoded);
                let stage_durability = spec.plan.durability;
                spawn_stage_task(move || {
                    phase::scope("stage:open_write", || {
                        stage_temp_file_with_durability(&stage_path, &stage_bytes, stage_durability)
                    })
                })
            }
        };

        let (live_snap, attached, pinned_source) = store.inspect_live_for_single_edit_pinned(validated, true)?;
        if check_key_mismatch && live_snap.key != lock_key {
            drop(stage_task);
            return Ok(LockedPiResult::KeyMismatch(live_snap.key.clone()));
        }
        if max_bytes_limit.is_some_and(|m| live_snap.raw.len() > m) {
            drop(stage_task);
            return Ok(LockedPiResult::TooLarge);
        }
        if let Some(exp) = expected_version {
            if live_snap.sha1 != exp {
                drop(stage_task);
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to edit {}: expectedVersion={exp} does not match on-disk version ({}).",
                    validated.display(),
                    live_snap.sha1
                ));
            }
        } else if let Some(obs) = store.lookup_baseline(&live_snap.key, caller_id) {
            if obs != live_snap.sha1 {
                drop(stage_task);
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {}). Re-read before editing.",
                    validated.display(),
                    live_snap.sha1
                ));
            }
        }

        let live_configured = store.effective_rule_for(validated);
        let exact_match = live_snap.identity == spec.cached_snap.identity
            && *live_snap.raw == *spec.cached_snap.raw
            && live_snap.config_hint == spec.cached_snap.config_hint
            && live_configured == spec.spec_configured;

        if exact_match {
            if attached {
                drop(stage_task);
                return Err("[NAMED_STREAMS_EDIT_REFUSED; not_applied] Edit not applied: this file has Windows additional data streams. This edit could discard them.".into());
            }
            if let Some(pinned) = pinned_source {
                phase::scope("stage:pin_verify", || {
                    verify_pinned_write_exclusive_handle_nlink(
                        &pinned,
                        validated,
                        Some(lock_key),
                        live_snap.raw.len(),
                        live_snap.identity,
                        1,
                    )
                })?;
                let named_streams_possible = volume_may_have_named_streams_cached(&pinned, live_snap.identity);
                let ads_guard = if named_streams_possible && late_ads_rescue_active(spec.plan.durability) {
                    Some(create_ads_guard_for_pinned(validated, &pinned, live_snap.identity)?)
                } else {
                    None
                };
                if spec.plan.new_version.is_empty() {
                    spec.plan.new_version = sha1_hex(&spec.plan.encoded);
                }
                let stage = match stage_task.join() {
                    Ok(st) => st,
                    Err(e) => {
                        if let Some(g) = ads_guard {
                            g.remove();
                        }
                        return Err(e);
                    }
                };
                let exp_sha = live_snap.sha1.clone();
                let before_bytes = live_snap.raw.len();
                let snap_key = live_snap.key.clone();
                let auto_commit = spec.plan.auto_commit;
                let outcome = store.commit_pre_staged_and_guarded_locked(
                    spec.plan,
                    stage,
                    pinned,
                    ads_guard,
                    named_streams_possible,
                    caller_id,
                    None,
                    "edit",
                    |entry| {
                        store.push_undo(entry);
                    },
                )?;
                return Ok(LockedPiResult::Done(finalize_pi_edit_outcome(
                    outcome,
                    exp_sha,
                    before_bytes,
                    snap_key,
                    edits.len(),
                    spec.max_lines,
                    auto_commit,
                    display_path,
                    spec.diff_windows,
                    spec.first_changed_line,
                )));
            }
            if spec.plan.new_version.is_empty() {
                spec.plan.new_version = sha1_hex(&spec.plan.encoded);
            }
            let stage = stage_task.join()?;
            let exp_sha = live_snap.sha1.clone();
            let before_bytes = live_snap.raw.len();
            let snap_key = live_snap.key.clone();
            let auto_commit = spec.plan.auto_commit;
            let outcome = store.commit_staged_write_locked(
                spec.plan,
                Some(stage),
                caller_id,
                None,
                "edit",
                |entry| {
                    store.push_undo(entry);
                },
            )?;
            return Ok(LockedPiResult::Done(finalize_pi_edit_outcome(
                outcome,
                exp_sha,
                before_bytes,
                snap_key,
                edits.len(),
                spec.max_lines,
                auto_commit,
                display_path,
                spec.diff_windows,
                spec.first_changed_line,
            )));
        }
        // External change invalidated the speculative plan: drop stage cleanly and re-plan from live bytes.
        drop(stage_task);
        (live_snap, attached, pinned_source)
    } else {
        store.inspect_live_for_single_edit_pinned(validated, true)?
    };
    #[cfg(not(windows))]
    let snap = store.inspect_live_for_mutation(validated)?;

    if check_key_mismatch && snap.key != lock_key {
        return Ok(LockedPiResult::KeyMismatch(snap.key.clone()));
    }
    if max_bytes_limit.is_some_and(|m| snap.raw.len() > m) {
        return Ok(LockedPiResult::TooLarge);
    }

    if let Some(exp) = expected_version {
        if snap.sha1 != exp {
            return Err(format!(
                "[STALE_VERSION; not_applied] Refused to edit {}: expectedVersion={exp} does not match on-disk version ({}).",
                validated.display(),
                snap.sha1
            ));
        }
    } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
        if obs != snap.sha1 {
            return Err(format!(
                "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {}). Re-read before editing.",
                validated.display(),
                snap.sha1
            ));
        }
    }

    let (next_text, diff_windows, max_lines, first_changed_line) =
        phase::scope("edit:plan_edits", || plan_exact_edits_with_windows(&snap.text, edits, window_pad))?;
    let exp_sha = snap.sha1.clone();
    let before_bytes = snap.raw.len();
    let snap_key = snap.key.clone();

    #[cfg(windows)]
    let mut plan = phase::scope("edit:prepare_write", || {
        store.prepare_write_locked_owned(validated, next_text, Some(&exp_sha), caller_id, Some(std::sync::Arc::clone(&snap)), false)
    })?;
    #[cfg(windows)]
    {
        plan.pinned_source = pinned_source;
    }
    #[cfg(not(windows))]
    let plan = phase::scope("edit:prepare_write", || {
        store.prepare_write_locked_owned(validated, next_text, Some(&exp_sha), caller_id, Some(std::sync::Arc::clone(&snap)), false)
    })?;
    let auto_commit = plan.auto_commit;

    #[cfg(windows)]
    if attached && plan.changed {
        return Err("[NAMED_STREAMS_EDIT_REFUSED; not_applied] Edit not applied: this file has Windows additional data streams. This edit could discard them.".into());
    }

    let outcome = store.commit_prepared_write_locked(plan, caller_id, None, "edit", |entry| {
        store.push_undo(entry);
    })?;
    Ok(LockedPiResult::Done(finalize_pi_edit_outcome(
        outcome,
        exp_sha,
        before_bytes,
        snap_key,
        edits.len(),
        max_lines,
        auto_commit,
        display_path,
        diff_windows,
        first_changed_line,
    )))
}

/// Non-blocking fast path for small (<= 64 KiB) uncontended single-file Pi edits.
/// Returns `Ok(None)` immediately if larger than 64 KiB, if the path canonicalization changed,
/// or if either the in-process or cross-process lock is busy, allowing async worker dispatch.
pub fn execute_pi_exact_edit_try_fast(
    store: &CharsetStore,
    abs_path: &Path,
    display_path: Option<&str>,
    edits: &[ExactEdit],
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    window_pad: usize,
) -> Result<Option<PiEditOutcome>, String> {
    const FAST_MAX_BYTES: usize = 64 * 1024;
    let validated = phase::scope("edit:validate_path", || validate_writable_path(abs_path))?;
    let lock_key = if let Some(k) = store.cached_small_canon_key_for(&validated, FAST_MAX_BYTES) {
        k
    } else if CharsetStore::is_small_regular_for_sync_read(&validated, FAST_MAX_BYTES as u64) {
        match store.optimistic_lock_key_for(&validated) {
            Some(k) => k,
            None => return Ok(None),
        }
    } else {
        return Ok(None);
    };
    #[cfg(windows)]
    let speculative = prepare_speculative_pi_edit(store, &validated, edits, expected_version, caller_id, window_pad);
    #[cfg(windows)]
    let pre_stage = maybe_spawn_pre_lock_stage(&validated, &lock_key, speculative.as_ref());
    let locked_res = try_with_locked_canonical_key(&lock_key, || {
        match run_locked_pi_exact_edit(
            store,
            &validated,
            &lock_key,
            true,
            Some(FAST_MAX_BYTES),
            display_path,
            edits,
            expected_version,
            caller_id,
            window_pad,
            #[cfg(windows)]
            speculative,
            #[cfg(windows)]
            pre_stage,
        )? {
            LockedPiResult::Done(out) => Ok(Some(out)),
            LockedPiResult::KeyMismatch(_) | LockedPiResult::TooLarge => Ok(None),
        }
    })?;
    Ok(locked_res.flatten())
}

/// High-speed single-call edit entry point for in-process Pi N-API hosts: executes lock, pinned
/// live read, baseline/version check, exact edit planning, compact diff windowing, Gate 1/3,
/// atomic write-through/strict commit, post-unlink ADS check, same-handle Gate 2, and undo.
pub fn execute_pi_exact_edit(
    store: &CharsetStore,
    abs_path: &Path,
    display_path: Option<&str>,
    edits: &[ExactEdit],
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    window_pad: usize,
) -> Result<PiEditOutcome, String> {
    let validated = phase::scope("edit:validate_path", || validate_writable_path(abs_path))?;
    // Optimistically reuse the cached canonical key or cached canonical parent directory; verified
    // inside the lock against the live handle's true canonical path, retrying once on mismatch.
    let mut lock_key = store
        .optimistic_lock_key_for(&validated)
        .unwrap_or_else(|| canonical_lock_key(&validated));
    #[cfg(windows)]
    let mut speculative = prepare_speculative_pi_edit(store, &validated, edits, expected_version, caller_id, window_pad);
    #[cfg(windows)]
    let mut pre_stage = maybe_spawn_pre_lock_stage(&validated, &lock_key, speculative.as_ref());
    for attempt in 0..2 {
        #[cfg(windows)]
        let spec_for_attempt = speculative.take();
        #[cfg(windows)]
        let pre_stage_for_attempt = pre_stage.take();
        let retry_key: Result<PiEditOutcome, Result<String, String>> = with_locked_canonical_keys(&[lock_key.clone()], || {
            match run_locked_pi_exact_edit(
                store,
                &validated,
                &lock_key,
                attempt == 0,
                None,
                display_path,
                edits,
                expected_version,
                caller_id,
                window_pad,
                #[cfg(windows)]
                spec_for_attempt,
                #[cfg(windows)]
                pre_stage_for_attempt,
            )? {
                LockedPiResult::Done(out) => Ok(Ok(out)),
                LockedPiResult::KeyMismatch(live_key) => Ok(Err(live_key)),
                LockedPiResult::TooLarge => unreachable!("no size cap in async path"),
            }
        })
        .map_err(Err)
        .and_then(|inner| match inner {
            Ok(outcome) => Ok(outcome),
            Err(new_key) => Err(Ok(new_key)),
        });

        match retry_key {
            Ok(outcome) => return Ok(outcome),
            Err(Ok(new_key)) => {
                lock_key = new_key;
                continue;
            }
            Err(Err(e)) => return Err(e),
        }
    }
    Err("[STALE_PLAN; not_applied] Path canonicalization kept changing during edit.".into())
}

/// Apply exact search-and-replace edits cleanly against LF-normalized text (rejecting non-unique or missing matches).
pub fn plan_exact_edits(before: &str, edits: &[ExactEdit]) -> Result<String, String> {
    if edits.is_empty() {
        return Err("[INVALID_INPUT; not_applied] edits[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let mut ranges: Vec<(usize, usize, Cow<'_, str>)> = Vec::with_capacity(edits.len());

    for (idx, ed) in edits.iter().enumerate() {
        if ed.old_text.is_empty() {
            return Err(format!("[INVALID_INPUT; not_applied] edits[{idx}].oldText cannot be empty."));
        }
        let needle = normalize_lf(&ed.old_text);
        let repl = normalize_lf(&ed.new_text);
        let first = find_substring(&lf, &needle).ok_or_else(|| {
            format!("[NO_MATCH; not_applied] edits[{idx}].oldText not found in file.")
        })?;
        let step = needle.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        if find_substring(&lf[first + step..], &needle).is_some() {
            return Err(format!(
                "[AMBIGUOUS_MATCH; not_applied] edits[{idx}].oldText matched multiple locations; include more surrounding context."
            ));
        }
        ranges.push((first, first + needle.len(), repl));
    }

    ranges.sort_by_key(|r| r.0);
    for w in ranges.windows(2) {
        if w[0].1 > w[1].0 {
            return Err("[OVERLAPPING_EDITS; not_applied] Two edits overlap in the target file.".into());
        }
    }

    let mut out = String::with_capacity(lf.len());
    let mut cursor = 0usize;
    for (s, e, repl) in ranges {
        out.push_str(&lf[cursor..s]);
        out.push_str(&repl);
        cursor = e;
    }
    out.push_str(&lf[cursor..]);
    Ok(out)
}

/// Bound a source line quoted in a diagnostic to `max` characters so minified inputs cannot inflate error strings.
fn line_excerpt(line: &str, max: usize) -> String {
    match line.char_indices().nth(max) {
        Some((idx, _)) => format!("{}...", &line[..idx]),
        None => line.to_owned(),
    }
}

/// Apply content-addressed Hashline edits (`replace`, `delete`, `insert_after`, `insert_before`).
pub fn plan_hashline_edits(before: &str, ops: &[HashlineEditOp]) -> Result<String, String> {
    if ops.is_empty() {
        return Err("[INVALID_INPUT; not_applied] hashlines[] must be non-empty.".into());
    }
    let lf = normalize_lf(before);
    let had_trailing_nl = lf.ends_with('\n');
    // Line table borrowed from `lf`: each entry is (start offset, text without its `\n`). Untouched spans
    // are then copied out of `lf` as one slice each, so no per-line allocation happens on large files.
    let mut line_starts: Vec<usize> = Vec::new();
    let mut lines: Vec<&str> = Vec::new();
    {
        let bytes = lf.as_bytes();
        let mut start = 0usize;
        for pos in memchr::memchr_iter(b'\n', bytes) {
            line_starts.push(start);
            lines.push(&lf[start..pos]);
            start = pos + 1;
        }
        // The remainder after the last newline is a line unless it is the empty tail of a trailing newline.
        if start < bytes.len() {
            line_starts.push(start);
            lines.push(&lf[start..]);
        }
    }

    let verify_anchor = |a: &str| -> Result<usize, String> {
        let (ln, expected_hex) = parse_anchor(a)?;
        if ln > lines.len() {
            return Err(format!(
                "[HASH_MISMATCH; not_applied] Anchor {a} is out of range (file has {} lines).",
                lines.len()
            ));
        }
        let actual = line_hash(lines[ln - 1]);
        if actual != expected_hex {
            return Err(format!(
                "[HASH_MISMATCH; not_applied] Line {ln} changed: expected {ln}:{expected_hex}, actual {ln}:{actual}|{}",
                line_excerpt(lines[ln - 1], 120)
            ));
        }
        Ok(ln)
    };

    // Validated line-index operations. Slot keys match TS hashline.ts exactly: replace/delete of lines s..e
    // occupy [2s, 2e], insert_after(k) is 2k+1 and insert_before(k) is 2k-1, so the same line replaced twice,
    // nested ranges, or two inserts at one boundary share a slot and are rejected before anything is mutated.
    //
    // `content` is the replacement text with one trailing `\n` removed (so its lines are joined by `\n`),
    // held as a `Cow` so LF-normal input is borrowed rather than copied.
    struct Planned<'a> {
        slot: (usize, usize),
        index: usize,
        /// 0-based line index the patch starts at (insertion point or first replaced line).
        pos: usize,
        /// Number of lines removed at `pos` (zero for insertions).
        remove: usize,
        content: Option<Cow<'a, str>>,
    }

    let mut patches: Vec<Planned> = Vec::with_capacity(ops.len());
    let mut content_bytes = 0usize;
    for (index, op) in ops.iter().enumerate() {
        let new_lines: Option<Cow<'_, str>> = op.content.as_deref().map(|c| {
            let c_lf = normalize_lf(c);
            let trimmed = match c_lf {
                // Borrowed data outlives this scope (it is `op.content` itself); owned data is re-trimmed into
                // an owned string so nothing references the dropped `c_lf`.
                Cow::Borrowed(b) => Cow::Borrowed(b.strip_suffix('\n').unwrap_or(b)),
                Cow::Owned(o) => Cow::Owned(o.strip_suffix('\n').unwrap_or(&o).to_string()),
            };
            content_bytes += trimmed.len();
            trimmed
        });

        let (slot, pos, remove, content) = if op.op == "replace" || op.op == "delete" {
            let s_str = op.start.as_deref().or(op.anchor.as_deref())
                .ok_or_else(|| format!("[INVALID_INPUT; not_applied] {} requires start anchor.", op.op))?;
            let s_ln = verify_anchor(s_str)?;
            let e_ln = if let Some(e_str) = op.end.as_deref() {
                verify_anchor(e_str)?
            } else {
                s_ln
            };
            if e_ln < s_ln {
                return Err("[INVALID_INPUT; not_applied] end anchor must be >= start anchor.".into());
            }
            let repl = if op.op == "replace" { new_lines } else { None };
            ((s_ln * 2, e_ln * 2), s_ln - 1, e_ln - s_ln + 1, repl)
        } else if op.op == "insert_after" {
            let a_str = op.anchor.as_deref().or(op.start.as_deref())
                .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_after requires anchor.".to_string())?;
            let ln = verify_anchor(a_str)?;
            ((ln * 2 + 1, ln * 2 + 1), ln, 0, new_lines)
        } else if op.op == "insert_before" {
            let a_str = op.anchor.as_deref().or(op.start.as_deref())
                .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_before requires anchor.".to_string())?;
            let ln = verify_anchor(a_str)?;
            ((ln * 2 - 1, ln * 2 - 1), ln - 1, 0, new_lines)
        } else {
            return Err(format!("[INVALID_INPUT; not_applied] Unknown hashline op \"{}\".", op.op));
        };
        patches.push(Planned { slot, index, pos, remove, content });
    }

    patches.sort_by(|a, b| a.slot.cmp(&b.slot).then(a.index.cmp(&b.index)));
    for pair in patches.windows(2) {
        if pair[0].slot.1 >= pair[1].slot.0 {
            return Err(format!(
                "[OVERLAPPING_EDITS; not_applied] hashlines[{}] and hashlines[{}] overlap or target the same anchor point.",
                pair[0].index, pair[1].index
            ));
        }
    }

    // Slots are now strictly increasing, which orders the patches by line position: an insertion at a
    // boundary always precedes a replacement starting on that line (insert_before(k) < replace(k..),
    // insert_after(k) < replace(k+1..)) and a replacement precedes an insertion after its last line.
    // That is exactly the line order the previous bottom-up splice produced, so the result is assembled
    // in one forward pass: untouched spans are copied as single slices and replacement text is written
    // verbatim (its lines are already `\n`-joined).
    let mut out = String::with_capacity(lf.len() + content_bytes + 16);
    let mut cursor = 0usize;
    let mut emitted = false;
    let emit_untouched = |out: &mut String, from: usize, to: usize, emitted: &mut bool| {
        if to > from {
            if *emitted {
                out.push('\n');
            }
            let end = line_starts[to - 1] + lines[to - 1].len();
            out.push_str(&lf[line_starts[from]..end]);
            *emitted = true;
        }
    };
    for Planned { pos, remove, content, .. } in &patches {
        emit_untouched(&mut out, cursor, *pos, &mut emitted);
        if let Some(text) = content {
            if emitted {
                out.push('\n');
            }
            out.push_str(text);
            emitted = true;
        }
        cursor = pos + remove;
    }
    emit_untouched(&mut out, cursor, lines.len(), &mut emitted);
    if had_trailing_nl && emitted {
        out.push('\n');
    }
    Ok(out)
}

#[derive(Debug, Clone)]
pub enum PatchFileOp {
    Add { path: String, content: String },
    Delete { path: String },
    Update { path: String, move_to: Option<String>, hunks: Vec<Vec<String>> },
}

#[derive(Debug, Clone)]
struct ParsedHunk {
    old_start: Option<usize>,
    header: Option<String>,
    at_end_of_file: bool,
    old_no_newline_at_eof: bool,
    new_no_newline_at_eof: bool,
    old_lines: Vec<String>,
    new_lines: Vec<String>,
}

fn is_codex_header(line: &str) -> bool {
    line.trim() == "*** End Patch"
        || line.starts_with("*** Update File: ")
        || line.starts_with("*** Add File: ")
        || line.starts_with("*** Delete File: ")
}

fn parse_hunk_header(line: &str) -> (Option<usize>, Option<String>) {
    if let Some(cap) = unified_eof::HEADER.captures(line) {
        let old_start = cap.get(1).and_then(|m| m.as_str().parse::<usize>().ok());
        // Extract optional function/context header after the closing `@@`.
        let header = line
            .strip_prefix("@@ ")
            .and_then(|rest| rest.split_once(" @@"))
            .map(|(_, tail)| tail.trim())
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        (old_start, header)
    } else if let Some(rest) = line.strip_prefix("@@") {
        let header = rest.trim();
        let header = (!header.is_empty()).then(|| header.to_string());
        (None, header)
    } else {
        (None, None)
    }
}

fn build_parsed_hunk(
    hunk: &[String],
    old_start: Option<usize>,
    header: Option<String>,
    mut at_end_of_file: bool,
) -> ParsedHunk {
    let mut old_lines = Vec::new();
    let mut new_lines = Vec::new();
    let mut old_no_newline_at_eof = false;
    let mut new_no_newline_at_eof = false;
    let mut last_kind: Option<char> = None;

    for l in hunk {
        if l == unified_eof::NO_NEWLINE {
            match last_kind {
                Some('-') => old_no_newline_at_eof = true,
                Some('+') => new_no_newline_at_eof = true,
                Some(' ') => {
                    old_no_newline_at_eof = true;
                    new_no_newline_at_eof = true;
                }
                _ => {}
            }
            continue;
        }
        if l == "*** End of File" {
            at_end_of_file = true;
            break;
        }
        if let Some(rest) = l.strip_prefix('-') {
            old_lines.push(rest.to_string());
            last_kind = Some('-');
        } else if let Some(rest) = l.strip_prefix('+') {
            new_lines.push(rest.to_string());
            last_kind = Some('+');
        } else if let Some(rest) = l.strip_prefix(' ') {
            old_lines.push(rest.to_string());
            new_lines.push(rest.to_string());
            last_kind = Some(' ');
        } else {
            old_lines.push(l.clone());
            new_lines.push(l.clone());
            last_kind = Some(' ');
        }
    }

    ParsedHunk {
        old_start,
        header,
        at_end_of_file,
        old_no_newline_at_eof,
        new_no_newline_at_eof,
        old_lines,
        new_lines,
    }
}

/// Parse Codex `*** Begin Patch` or standard unified diff multi-file patches cleanly in memory.
pub fn parse_multi_file_patch(patch_text: &str) -> Result<Vec<PatchFileOp>, String> {
    if unified_batch_eof::matches(patch_text) {
        return unified_batch_eof::parse(patch_text).map(|(ops, _)| ops);
    }
    parse_legacy_multi_file_patch_meta(patch_text).map(|(ops, _)| ops)
}

fn parse_multi_file_patch_with_meta(
    patch_text: &str,
) -> Result<(Vec<PatchFileOp>, Vec<Option<Vec<ParsedHunk>>>), String> {
    if unified_batch_eof::matches(patch_text) {
        let (ops, _) = unified_batch_eof::parse(patch_text)?;
        let meta = vec![None; ops.len()];
        return Ok((ops, meta));
    }
    parse_legacy_multi_file_patch_meta(patch_text)
}

/// Resolve a `--- `/`+++ ` header field: drop an optional GNU `\t<timestamp>` suffix and strip `a/` or `b/`
/// at most once so nested prefixes such as `a/a/x` survive (mirrors TS `stripGitPrefix`).
fn diff_header_path<'a>(field: &'a str, side: &str) -> &'a str {
    let path = field.split('\t').next().unwrap_or(field).trim();
    path.strip_prefix(side).unwrap_or(path)
}

/**
 * A row that can only be hunk body: ` context`, `-removed` (but not a `--- ` file header), `+added`, or the
 * bare `\ No newline at end of file` marker.
 */
fn is_unified_body_row(line: &str) -> bool {
    line.starts_with(' ')
        || line.starts_with('+')
        || (line.starts_with('-') && !line.starts_with("--- "))
        || line == unified_eof::NO_NEWLINE
}

/// Consume one hunk body starting at `i`. Positioned hunks stop once the counts declared by their
/// `@@ -oldStart[,oldCount] +newStart[,newCount] @@` header are satisfied, so a removed line such as
/// `--- header comment` stays inside the hunk instead of ending it as a false file header (matches TS
/// `parseHunkLines`). A `@@` line is never a body row, and a positioned body that disagrees with its
/// declared counts (rows missing, or body rows left over after the counts are met) is rejected instead
/// of swallowing the next hunk/file header or silently applying a partial edit. Unpositioned hunks keep
/// the legacy lenient stop at the next structural line.
fn consume_hunk_body(raw_lines: &[&str], mut i: usize, counts: Option<(usize, usize)>) -> Result<(Vec<String>, usize), String> {
    let (mut old_left, mut new_left) = counts.unwrap_or((usize::MAX, usize::MAX));
    let mut hunk = Vec::new();
    while i < raw_lines.len() {
        if old_left == 0 && new_left == 0 {
            break;
        }
        let line = raw_lines[i];
        if line == unified_eof::NO_NEWLINE {
            i += 1;
            continue;
        }
        // `@@` and `diff --git` are structural for every hunk; only unpositioned hunks also stop at `--- `.
        if line.starts_with("@@") || line.starts_with("diff --git ") || (counts.is_none() && line.starts_with("--- ")) {
            break;
        }
        // Unprefixed rows (for example an empty context line) count as context, like apply_hunks_to_text.
        let (old_rows, new_rows) = match line.as_bytes().first() {
            Some(b'-') => (1, 0),
            Some(b'+') => (0, 1),
            _ => (1, 1),
        };
        if old_rows > old_left || new_rows > new_left {
            break;
        }
        old_left -= old_rows;
        new_left -= new_rows;
        hunk.push(line.to_string());
        i += 1;
    }
    if counts.is_some() {
        let missing = old_left != 0 || new_left != 0;
        let overflow = !missing && i < raw_lines.len() && is_unified_body_row(raw_lines[i]);
        if missing || overflow {
            return Err("[INVALID_INPUT; not_applied] Unified hunk body does not match declared counts.".into());
        }
    }
    Ok((hunk, i))
}

fn parse_legacy_multi_file_patch_meta(
    patch_text: &str,
) -> Result<(Vec<PatchFileOp>, Vec<Option<Vec<ParsedHunk>>>), String> {
    let lf = normalize_lf(patch_text);
    let raw_lines: Vec<&str> = lf.lines().collect();
    let mut ops: Vec<PatchFileOp> = Vec::new();
    let mut parsed_meta: Vec<Option<Vec<ParsedHunk>>> = Vec::new();
    let mut i = 0usize;

    // Codex `*** Begin Patch` envelope
    if raw_lines.iter().any(|l| l.trim() == "*** Begin Patch") {
        while i < raw_lines.len() && raw_lines[i].trim() != "*** Begin Patch" {
            i += 1;
        }
        i += 1;
        let mut saw_end = false;
        while i < raw_lines.len() {
            let line = raw_lines[i];
            if line.trim() == "*** End Patch" {
                saw_end = true;
                break;
            }
            if line.trim().is_empty() {
                i += 1;
                continue;
            }
            if let Some(p) = line.strip_prefix("*** Add File: ") {
                let path = p.trim().to_string();
                if path.is_empty() {
                    return Err(format!("[INVALID_INPUT; not_applied] Missing path in \"{line}\"."));
                }
                i += 1;
                let mut content_lines = Vec::new();
                let mut no_trailing_nl = false;
                while i < raw_lines.len() && !is_codex_header(raw_lines[i]) {
                    let l = raw_lines[i];
                    if l == "*** End of File" || l.starts_with(unified_eof::NO_NEWLINE) {
                        no_trailing_nl = true;
                        i += 1;
                        continue;
                    }
                    if l.starts_with("*** ") {
                        return Err(format!(
                            "[INVALID_INPUT; not_applied] Unexpected directive in Add File \"{path}\" at line {}: {l}",
                            i + 1
                        ));
                    }
                    if let Some(rest) = l.strip_prefix('+') {
                        content_lines.push(rest);
                        i += 1;
                    } else {
                        return Err(format!(
                            "[INVALID_INPUT; not_applied] Add File \"{path}\" line {} must start with '+'.",
                            i + 1
                        ));
                    }
                }
                let mut content = content_lines.join("\n");
                if !content.is_empty() && !no_trailing_nl {
                    content.push('\n');
                }
                parsed_meta.push(None);
                ops.push(PatchFileOp::Add { path, content });
            } else if let Some(p) = line.strip_prefix("*** Delete File: ") {
                let path = p.trim().to_string();
                if path.is_empty() {
                    return Err(format!("[INVALID_INPUT; not_applied] Missing path in \"{line}\"."));
                }
                parsed_meta.push(None);
                ops.push(PatchFileOp::Delete { path });
                i += 1;
            } else if let Some(p) = line.strip_prefix("*** Update File: ") {
                let path = p.trim().to_string();
                if path.is_empty() {
                    return Err(format!("[INVALID_INPUT; not_applied] Missing path in \"{line}\"."));
                }
                i += 1;
                let mut move_to = None;
                if i < raw_lines.len() {
                    if let Some(mp) = raw_lines[i].strip_prefix("*** Move to: ") {
                        let dest = mp.trim().to_string();
                        if dest.is_empty() {
                            return Err(format!(
                                "[INVALID_INPUT; not_applied] Missing destination in \"{}\".",
                                raw_lines[i]
                            ));
                        }
                        move_to = Some(dest);
                        i += 1;
                    }
                }
                let mut hunks: Vec<Vec<String>> = Vec::new();
                let mut parsed_hunks: Vec<ParsedHunk> = Vec::new();
                while i < raw_lines.len() && !is_codex_header(raw_lines[i]) {
                    let hdr_line = raw_lines[i];
                    if hdr_line.starts_with("@@") {
                        let (old_start, header) = parse_hunk_header(hdr_line);
                        i += 1;
                        let mut hunk = Vec::new();
                        let mut at_end_of_file = false;
                        while i < raw_lines.len()
                            && !raw_lines[i].starts_with("@@")
                            && !is_codex_header(raw_lines[i])
                        {
                            if raw_lines[i] == "*** End of File" {
                                at_end_of_file = true;
                                i += 1;
                                break;
                            }
                            hunk.push(raw_lines[i].to_string());
                            i += 1;
                        }
                        if !hunk.is_empty() {
                            parsed_hunks.push(build_parsed_hunk(
                                &hunk,
                                old_start,
                                header,
                                at_end_of_file,
                            ));
                            hunks.push(hunk);
                        }
                    } else if hdr_line.trim().is_empty() {
                        i += 1;
                    } else {
                        return Err(format!(
                            "[INVALID_INPUT; not_applied] Unexpected directive or line in Update File \"{path}\" at line {}: {hdr_line}",
                            i + 1
                        ));
                    }
                }
                parsed_meta.push(Some(parsed_hunks));
                ops.push(PatchFileOp::Update { path, move_to, hunks });
            } else {
                return Err(format!(
                    "[INVALID_INPUT; not_applied] Unexpected Codex patch directive at line {}: {line}",
                    i + 1
                ));
            }
        }
        if !saw_end {
            return Err("[INVALID_INPUT; not_applied] Missing \"*** End Patch\" terminator.".into());
        }
        return if ops.is_empty() {
            Err("[INVALID_INPUT; not_applied] Patch contains no file operations.".into())
        } else {
            Ok((ops, parsed_meta))
        };
    }

    // Standard unified diff (`--- a/...` / `+++ b/...`).
    while i < raw_lines.len() {
        if raw_lines[i].starts_with("--- ") && i + 1 < raw_lines.len() && raw_lines[i + 1].starts_with("+++ ") {
            let old_p = diff_header_path(&raw_lines[i][4..], "a/");
            let new_p = diff_header_path(&raw_lines[i + 1][4..], "b/");
            i += 2;
            let mut hunks: Vec<Vec<String>> = Vec::new();
            let mut parsed_hunks: Vec<ParsedHunk> = Vec::new();
            while i < raw_lines.len() {
                if let Some(h) = unified_eof::HEADER.captures(raw_lines[i]) {
                    let (old_start, header) = parse_hunk_header(raw_lines[i]);
                    let count = |idx: usize| h.get(idx).and_then(|m| m.as_str().parse::<usize>().ok()).unwrap_or(1);
                    let (hunk, next) = consume_hunk_body(&raw_lines, i + 1, Some((count(2), count(4))))?;
                    i = next;
                    if !hunk.is_empty() {
                        parsed_hunks.push(build_parsed_hunk(&hunk, old_start, header, false));
                        hunks.push(hunk);
                    }
                } else if raw_lines[i].starts_with("@@") {
                    let (old_start, header) = parse_hunk_header(raw_lines[i]);
                    let (hunk, next) = consume_hunk_body(&raw_lines, i + 1, None)?;
                    i = next;
                    if !hunk.is_empty() {
                        parsed_hunks.push(build_parsed_hunk(&hunk, old_start, header, false));
                        hunks.push(hunk);
                    }
                } else if raw_lines[i].starts_with("diff --git ")
                    || (raw_lines[i].starts_with("--- ")
                        && i + 1 < raw_lines.len()
                        && raw_lines[i + 1].starts_with("+++ "))
                {
                    break;
                } else {
                    i += 1;
                }
            }
            if old_p == "/dev/null" {
                let mut content: Vec<String> = Vec::new();
                for h in hunks {
                    for l in h {
                        if let Some(added) = l.strip_prefix('+') {
                            content.push(added.to_string());
                        }
                    }
                }
                let mut s = content.join("\n");
                if !s.is_empty() { s.push('\n'); }
                parsed_meta.push(None);
                ops.push(PatchFileOp::Add { path: new_p.to_string(), content: s });
            } else if new_p == "/dev/null" {
                parsed_meta.push(None);
                ops.push(PatchFileOp::Delete { path: old_p.to_string() });
            } else {
                parsed_meta.push(Some(parsed_hunks));
                ops.push(PatchFileOp::Update { path: new_p.to_string(), move_to: None, hunks });
            }
        } else {
            i += 1;
        }
    }

    if ops.is_empty() {
        Err("[INVALID_INPUT; not_applied] Unrecognized or empty patch format.".into())
    } else {
        Ok((ops, parsed_meta))
    }
}

fn build_hunk_blocks(hunk: &[String], needle: &mut String, repl: &mut String) {
    needle.clear();
    repl.clear();
    let (mut old_line, mut new_line) = (false, false);
    for l in hunk {
        if l == "\\ No newline at end of file" {
            continue;
        }
        let (old, new) = if let Some(rest) = l.strip_prefix('-') {
            (Some(rest), None)
        } else if let Some(rest) = l.strip_prefix('+') {
            (None, Some(rest))
        } else {
            let rest = l.strip_prefix(' ').unwrap_or(l);
            (Some(rest), Some(rest))
        };
        // Track line count, not byte length: a leading empty context line
        // contributes a separator before the second line just as join did.
        if let Some(line) = old {
            if old_line { needle.push('\n'); }
            needle.push_str(line);
            old_line = true;
        }
        if let Some(line) = new {
            if new_line { repl.push('\n'); }
            repl.push_str(line);
            new_line = true;
        }
    }
}

// Keep intermediate patches on the existing planner.
const MIN_DENSE_HUNKS: usize = 128;
const MAX_DENSE_HUNK_PATTERN_BYTES: usize = 256 * 1024;
const MAX_DENSE_HUNK_MATCHER_BYTES: usize = 8 * 1024 * 1024;

fn build_dense_hunk_matcher<'a>(
    needles: impl Iterator<Item = &'a String>,
) -> Option<aho_corasick::AhoCorasick> {
    use aho_corasick::{AhoCorasick, AhoCorasickKind};
    // Auto selection can choose a DFA for a small set of long needles;
    // its state-by-alphabet table is far larger than the bounded pattern bytes.
    let finder = AhoCorasick::builder()
        .kind(Some(AhoCorasickKind::ContiguousNFA))
        .dense_depth(1)
        .build(needles)
        .ok()?;
    (finder.memory_usage() <= MAX_DENSE_HUNK_MATCHER_BYTES).then_some(finder)
}

// Dense single-line needles cannot cross LF boundaries. The index tracks every
// occurrence (including overlaps and embedded substrings) in the current buffer.
// After changing one line only that line can change a later hunk's match count.
#[cold]
#[inline(never)]
fn try_indexed_line_hunks(before: &str, hunks: &[Vec<String>]) -> Option<Result<String, String>> {
    use std::collections::{BTreeMap, HashSet};

    if !(64 * 1024..=16 * 1024 * 1024).contains(&before.len())
        || !(MIN_DENSE_HUNKS..=2048).contains(&hunks.len())
    {
        return None;
    }
    let mut blocks = Vec::with_capacity(hunks.len());
    let mut pattern_bytes = 0usize;
    for hunk in hunks {
        if hunk.iter().any(|l| l == unified_eof::NO_NEWLINE || l == "*** End of File") {
            return None;
        }
        let (mut needle, mut repl) = (String::new(), String::new());
        build_hunk_blocks(hunk, &mut needle, &mut repl);
        if !(8..=2048).contains(&needle.len()) || repl.len() > 4096
            || memchr::memchr2(b'\n', b'\r', needle.as_bytes()).is_some()
            || memchr::memchr2(b'\n', b'\r', repl.as_bytes()).is_some()
        {
            return None;
        }
        pattern_bytes += needle.len();
        if pattern_bytes > MAX_DENSE_HUNK_PATTERN_BYTES { return None; }
        blocks.push((needle, repl));
    }
    let mut distinct = HashSet::with_capacity(blocks.len());
    if !blocks.iter().all(|(needle, _)| distinct.insert(needle)) { return None; }
    let finder = build_dense_hunk_matcher(blocks.iter().map(|(needle, _)| needle))?;
    let mut lines = Vec::new();
    for line in before.split('\n') {
        if lines.len() == 256 * 1024 || line.len() > 64 * 1024 { return None; }
        lines.push(Cow::Borrowed(line));
    }
    let mut matches = vec![BTreeMap::<usize, usize>::new(); blocks.len()];
    // Avoid making an index for adversarial repetitive data. A miss here just
    // selects the bounded-memory sequential planner on the immutable baseline.
    let max_matches = hunks.len() * 8;
    let mut total = 0usize;
    for (line_id, line) in lines.iter().enumerate() {
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            total += 1;
            if total > max_matches { return None; }
            *matches[hit.pattern().as_usize()].entry(line_id).or_default() += 1;
        }
    }
    for (hi, (needle, repl)) in blocks.iter().enumerate() {
        let line_hits = &matches[hi];
        let Some((&line_id, &count)) = line_hits.first_key_value() else {
            return Some(Err(format!("[NO_MATCH; not_applied] Hunk #{hi} context not found in target file.")));
        };
        if line_hits.len() > 1 || count > 1 {
            return Some(Err(format!("[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations.")));
        }
        if needle == repl { continue; }
        let line = &mut lines[line_id];
        if line.as_ref() != needle.as_str() { return None; }
        if repl.len() > 64 * 1024 { return None; }
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            if let Some(count) = matches[hit.pattern().as_usize()].remove(&line_id) {
                total -= count;
            }
        }
        *line = Cow::Owned(repl.clone());
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            total += 1;
            if total > max_matches { return None; }
            *matches[hit.pattern().as_usize()].entry(line_id).or_default() += 1;
        }
    }
    let mut result = String::with_capacity(before.len());
    for (i, line) in lines.into_iter().enumerate() {
        if i != 0 { result.push('\n'); }
        result.push_str(&line);
    }
    Some(Ok(result))
}

fn lines_match_at<T: AsRef<str>>(lines: &[T], at: usize, expected: &[String]) -> bool {
    at.checked_add(expected.len())
        .is_some_and(|end| end <= lines.len() && lines[at..end].iter().zip(expected).all(|(a, b)| a.as_ref() == b.as_str()))
}

/// Positions where `pattern` matches whole lines. The first line's bytes reject almost every position
/// before the full slice comparison runs.
fn find_whole_line_matches<T: AsRef<str>>(lines: &[T], pattern: &[String]) -> Vec<usize> {
    if pattern.is_empty() || pattern.len() > lines.len() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    let max_start = lines.len() - pattern.len();
    let first = pattern[0].as_str();
    for pos in 0..=max_start {
        if lines[pos].as_ref() == first && lines_match_at(lines, pos, pattern) {
            hits.push(pos);
        }
    }
    hits
}

fn find_unique_header_line(lines: &[&str], header: &str) -> Option<usize> {
    let mut found = None;
    for (pos, line) in lines.iter().enumerate() {
        if !line.contains(header) {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(pos);
    }
    found
}

fn try_indexed_parsed_hunks(before: &str, hunks: &[ParsedHunk]) -> Option<Result<String, String>> {
    use std::collections::{BTreeMap, HashSet};

    if !(64 * 1024..=16 * 1024 * 1024).contains(&before.len())
        || !(MIN_DENSE_HUNKS..=2048).contains(&hunks.len())
    {
        return None;
    }
    let mut blocks = Vec::with_capacity(hunks.len());
    let mut pattern_bytes = 0usize;
    for h in hunks {
        if h.old_start.is_some()
            || h.header.is_some()
            || h.at_end_of_file
            || h.old_no_newline_at_eof
            || h.new_no_newline_at_eof
            || h.old_lines.len() != 1
            || h.new_lines.len() != 1
        {
            return None;
        }
        let needle = &h.old_lines[0];
        let repl = &h.new_lines[0];
        if !(8..=2048).contains(&needle.len())
            || repl.len() > 4096
            || memchr::memchr2(b'\n', b'\r', needle.as_bytes()).is_some()
            || memchr::memchr2(b'\n', b'\r', repl.as_bytes()).is_some()
        {
            return None;
        }
        pattern_bytes += needle.len();
        if pattern_bytes > MAX_DENSE_HUNK_PATTERN_BYTES {
            return None;
        }
        blocks.push((needle, repl));
    }
    let mut distinct = HashSet::with_capacity(blocks.len());
    if !blocks.iter().all(|(needle, _)| distinct.insert(*needle)) {
        return None;
    }
    let finder = build_dense_hunk_matcher(blocks.iter().map(|(needle, _)| *needle))?;
    let mut lines = Vec::new();
    for line in before.split('\n') {
        if lines.len() == 256 * 1024 || line.len() > 64 * 1024 {
            return None;
        }
        lines.push(Cow::Borrowed(line));
    }
    let mut matches = vec![BTreeMap::<usize, usize>::new(); blocks.len()];
    let max_matches = hunks.len() * 8;
    let mut total = 0usize;
    for (line_id, line) in lines.iter().enumerate() {
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            total += 1;
            if total > max_matches {
                return None;
            }
            *matches[hit.pattern().as_usize()].entry(line_id).or_default() += 1;
        }
    }
    for (hi, (needle, repl)) in blocks.iter().enumerate() {
        let line_hits = &matches[hi];
        let Some((&line_id, &count)) = line_hits.first_key_value() else {
            return Some(Err(format!("[NO_MATCH; not_applied] Hunk #{hi} context not found in target file.")));
        };
        if line_hits.len() > 1 || count > 1 {
            return Some(Err(format!("[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations.")));
        }
        if needle == repl {
            continue;
        }
        let line = &mut lines[line_id];
        if line.as_ref() != needle.as_str() {
            return None;
        }
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            if let Some(count) = matches[hit.pattern().as_usize()].remove(&line_id) {
                total -= count;
            }
        }
        *line = Cow::Owned((*repl).clone());
        for hit in finder.find_overlapping_iter(line.as_bytes()) {
            if hit.start() != 0 || hit.end() != line.len() {
                continue;
            }
            total += 1;
            if total > max_matches {
                return None;
            }
            *matches[hit.pattern().as_usize()].entry(line_id).or_default() += 1;
        }
    }
    let mut result = String::with_capacity(before.len());
    for (i, line) in lines.into_iter().enumerate() {
        if i != 0 {
            result.push('\n');
        }
        result.push_str(&line);
    }
    Some(Ok(result))
}

#[inline]
fn dispatch_parsed_hunks(before: &str, hunks: &[ParsedHunk]) -> Result<String, String> {
    if hunks.len() < MIN_DENSE_HUNKS {
        apply_parsed_hunks_to_text(before, hunks)
    } else {
        let normalized = normalize_lf(before);
        if let Some(result) = try_indexed_parsed_hunks(&normalized, hunks) {
            return result;
        }
        apply_parsed_hunks_to_text(&normalized, hunks)
    }
}

fn apply_parsed_hunks_to_text(before: &str, hunks: &[ParsedHunk]) -> Result<String, String> {
    let norm = normalize_lf(before);
    // Lines borrow `norm`; inserted lines borrow the hunk, which outlives this call. No per-line copy.
    let mut lines: Vec<&str> = if norm.is_empty() { Vec::new() } else { norm.split_terminator('\n').collect() };
    let mut has_trailing_nl = norm.ends_with('\n');
    let mut line_delta: isize = 0;

    for (hi, h) in hunks.iter().enumerate() {
        if h.old_lines.is_empty() {
            if h.new_lines.is_empty() {
                continue;
            }
            let insert_at = if lines.is_empty() {
                has_trailing_nl = !h.new_no_newline_at_eof;
                0
            } else if h.old_start == Some(0) {
                0
            } else if let Some(os) = h.old_start {
                let adjusted = os as isize + line_delta;
                if adjusted < 0 || (adjusted as usize) > lines.len() {
                    return Err(format!(
                        "[INVALID_INPUT; not_applied] Hunk #{hi} insertion line {os} is out of bounds."
                    ));
                }
                adjusted as usize
            } else {
                return Err(format!(
                    "[INVALID_INPUT; not_applied] Hunk #{hi} has no context lines and no valid insertion line."
                ));
            };
            let at_eof = insert_at == lines.len();
            if at_eof && h.new_no_newline_at_eof {
                has_trailing_nl = false;
            }
            lines.splice(insert_at..insert_at, h.new_lines.iter().map(String::as_str));
            line_delta += h.new_lines.len() as isize;
            continue;
        }

        let at = if h.at_end_of_file {
            let Some(pos) = lines.len().checked_sub(h.old_lines.len()) else {
                return Err(format!(
                    "[NO_MATCH; not_applied] Hunk #{hi} marked End of File did not match the end of the file."
                ));
            };
            if !lines_match_at(&lines, pos, &h.old_lines) {
                return Err(format!(
                    "[NO_MATCH; not_applied] Hunk #{hi} marked End of File did not match the end of the file."
                ));
            }
            pos
        } else {
            let anchored = h.old_start.filter(|&os| os >= 1).and_then(|os| {
                let base = os - 1;
                let adj = base as isize + line_delta;
                if adj >= 0 && lines_match_at(&lines, adj as usize, &h.old_lines) {
                    Some(adj as usize)
                } else if lines_match_at(&lines, base, &h.old_lines) {
                    Some(base)
                } else {
                    None
                }
            });

            if let Some(pos) = anchored {
                pos
            } else {
                let hits = find_whole_line_matches(&lines, &h.old_lines);
                if hits.is_empty() {
                    return Err(format!(
                        "[NO_MATCH; not_applied] Hunk #{hi} context not found in target file."
                    ));
                }
                if hits.len() == 1 {
                    hits[0]
                } else if let Some(ref hdr) = h.header {
                    let header_line = find_unique_header_line(&lines, hdr);
                    let narrowed = header_line.and_then(|hl| {
                        if hits.contains(&(hl + 1)) {
                            Some(hl + 1)
                        } else {
                            let after: Vec<usize> =
                                hits.iter().copied().filter(|&p| p >= hl).collect();
                            (after.len() == 1).then(|| after[0])
                        }
                    });
                    narrowed.ok_or_else(|| {
                        format!(
                            "[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations."
                        )
                    })?
                } else {
                    return Err(format!(
                        "[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations."
                    ));
                }
            }
        };

        let old_len = h.old_lines.len();
        let touches_eof = at + old_len == lines.len();
        if h.new_lines.is_empty() {
            lines.splice(at..at + old_len, std::iter::empty());
        } else {
            lines.splice(at..at + old_len, h.new_lines.iter().map(String::as_str));
            if touches_eof {
                if h.new_no_newline_at_eof {
                    has_trailing_nl = false;
                } else if h.old_no_newline_at_eof {
                    has_trailing_nl = true;
                }
            }
        }
        line_delta += h.new_lines.len() as isize - old_len as isize;
    }

    if lines.is_empty() {
        return Ok(String::new());
    }
    let mut out = lines.join("\n");
    if has_trailing_nl {
        out.push('\n');
    }
    Ok(out)
}

// Keep indexed dispatch out of the sequential planner. This preserves the
// sparse loop without imposing the cold branch's register/layout tradeoffs.
#[inline]
fn dispatch_patch_hunks(before: &str, hunks: &[Vec<String>]) -> Result<String, String> {
    if hunks.len() < MIN_DENSE_HUNKS {
        apply_hunks_to_text(before, hunks)
    } else {
        apply_dense_or_fallback(before, hunks)
    }
}

#[cold]
#[inline(never)]
fn apply_dense_or_fallback(before: &str, hunks: &[Vec<String>]) -> Result<String, String> {
    let normalized = normalize_lf(before);
    if let Some(result) = try_indexed_line_hunks(&normalized, hunks) {
        return result;
    }
    apply_hunks_to_text(&normalized, hunks)
}

/// Apply parsed hunks to a single file's LF-normalized text using whole-line matching.
pub fn apply_hunks_to_text(before: &str, hunks: &[Vec<String>]) -> Result<String, String> {
    let parsed: Vec<ParsedHunk> = hunks
        .iter()
        .map(|h| build_parsed_hunk(h, None, None, false))
        .collect();
    apply_parsed_hunks_to_text(before, &parsed)
}


#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleEditPreview {
    pub changed: bool,
    pub observed_version: String,
    pub planned_version: String,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub before_bytes: usize,
    pub planned_bytes: usize,
    pub text_preview: Option<SingleEditPreviewText>,
    pub text_preview_note: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleEditPreviewText {
    pub start_line: usize,
    pub before: Vec<String>,
    pub after: Vec<String>,
    pub omitted_before_lines: usize,
    pub omitted_after_lines: usize,
    pub clipped_long_lines: bool,
}

fn preview_text_for_plan(plan: &PreparedWrite, source_encoding: &str) -> (Option<SingleEditPreviewText>, Option<&'static str>) {
    const MAX_PREVIEW_INPUT: usize = 64 * 1024;
    const MAX_LINES: usize = 12;
    const MAX_LINE_BYTES: usize = 160;
    if !plan.changed { return (None, None); }
    let Some(raw) = plan.prev_raw.as_deref() else { return (None, Some("source bytes unavailable")); };
    if raw.len().max(plan.encoded.len()) > MAX_PREVIEW_INPUT { return (None, Some("text exceeds preview input budget")); }
    let (Some(old), Some(new)) = (
        crate::encoding::decode_strict(raw, source_encoding),
        crate::encoding::decode_strict(&plan.encoded, &plan.target_enc),
    ) else { return (None, Some("text not available from the planned bytes")); };
    if old == new { return (None, Some("byte-level metadata or encoding differs; decoded text matches")); }
    let old: Vec<&str> = old.split_inclusive('\n').collect();
    let new: Vec<&str> = new.split_inclusive('\n').collect();
    let prefix = old.iter().zip(&new).take_while(|(a,b)| a==b).count();
    let suffix = old[prefix..].iter().rev().zip(new[prefix..].iter().rev()).take_while(|(a,b)| a==b).count();
    let old=&old[prefix..old.len()-suffix];
    let new=&new[prefix..new.len()-suffix];
    let mut long_line = false;
    let mut clip = |s: &str| {
        let s=s.strip_suffix('\n').unwrap_or(s);
        let s=s.strip_suffix('\r').unwrap_or(s);
        if s.len()<=MAX_LINE_BYTES { return s.to_string(); }
        long_line=true;
        let mut end=MAX_LINE_BYTES;
        while !s.is_char_boundary(end) { end-=1; }
        s[..end].to_string()
    };
    let before=old.iter().take(MAX_LINES).map(|x| clip(x)).collect();
    let after=new.iter().take(MAX_LINES).map(|x| clip(x)).collect();
    (Some(SingleEditPreviewText { start_line: prefix+1, before, after,
        omitted_before_lines: old.len().saturating_sub(MAX_LINES),
        omitted_after_lines: new.len().saturating_sub(MAX_LINES), clipped_long_lines: long_line }), None)
}
// A plan expectation compares only raw planned bytes. This is not a proof of the selected
// file identity, metadata, review origin, authorization, or future policy.
fn is_lower_hex_raw_sha1(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn execute_single_edit(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
) -> Result<WriteOutcome, String> {
    execute_single_edit_with_expected_plan_version(
        store, abs_path, edits, hashlines, patch, whole_file, expected_version, caller_id, None,
    )
}

pub fn execute_single_edit_with_expected_plan_version(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    expected_plan_version: Option<&str>,
) -> Result<WriteOutcome, String> {
    with_planned_single_edit(store, abs_path, edits, hashlines, patch, whole_file, expected_version, caller_id,
        expected_plan_version, true,
        |plan, _, _| store.commit_prepared_write_locked(plan, caller_id, None, "edit", |entry| {
            store.push_undo(entry);
        }),
    )
}

pub fn preview_single_edit(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
) -> Result<SingleEditPreview, String> {
    preview_single_edit_with_expected_plan_version(
        store, abs_path, edits, hashlines, patch, whole_file, expected_version, caller_id, None,
    )
}

pub fn preview_single_edit_with_expected_plan_version(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    expected_plan_version: Option<&str>,
) -> Result<SingleEditPreview, String> {
    with_planned_single_edit(store, abs_path, edits, hashlines, patch, whole_file, expected_version, caller_id,
        expected_plan_version, false,
        |plan, source_encoding, observed_version| {
            // Bounded optional text, after the exact ordinary planner/encodability/ADS checks.
            // This callback never reaches replacement, journaling, or version observation writes.
            let (text_preview, text_preview_note) = preview_text_for_plan(&plan, source_encoding);
            Ok(SingleEditPreview {
                changed: plan.changed, observed_version: observed_version.to_string(), planned_version: plan.new_version,
                encoding: plan.target_enc, bom: plan.add_bom, eol: plan.final_eol.as_str().into(),
                before_bytes: plan.prev_raw.as_ref().map_or(0, |b| b.len()), planned_bytes: plan.encoded.len(),
                text_preview, text_preview_note,
            })
        },
    )
}

// Inspect only the leading standard file headers, never hunk text or ordinary path labels.
fn require_existing_standard_patch(patch: &str) -> Result<(), String> {
    let mut lines = patch.lines().skip_while(|line| line.trim().is_empty()).peekable();
    let git = lines.peek().is_some_and(|line| line.starts_with("diff --git "));
    if git {
        lines.next();
    }
    while let Some(line) = lines.peek().copied() {
        if git && (line.starts_with("rename from ") || line.starts_with("rename to ")) {
            return Err("[INVALID_INPUT; not_applied] Single-file edit does not support a Git rename; use patch.".into());
        }
        if line.trim().is_empty() || line.starts_with("index ") || (git &&
            ["old mode ", "new mode ", "new file mode ", "deleted file mode ", "similarity index ", "dissimilarity index "]
                .iter().any(|prefix| line.starts_with(prefix))) {
            lines.next();
            continue;
        }
        break;
    }
    let old = lines.next().and_then(|line| line.strip_prefix("--- "));
    let new = lines.next().and_then(|line| line.strip_prefix("+++ "));
    if let (Some(old), Some(new)) = (old, new) {
        if [old, new].iter().any(|field| field.split('\t').next() == Some("/dev/null")) {
            return Err("[INVALID_INPUT; not_applied] Single-file edit does not support a /dev/null create/delete header; use patch.".into());
        }
    }
    Ok(())
}

// Single-file edit must not partially interpret a multi-file or structural operation.
fn plan_single_patch(before: &str, patch: &str) -> Result<String, String> {
    if unified_eof::has_standard_eof_marker(patch) {
        return unified_eof::plan(before, patch);
    }
    require_existing_standard_patch(patch)?;
    let (ops, meta) = parse_multi_file_patch_with_meta(patch)?;
    match (ops.as_slice(), meta.as_slice()) {
        ([PatchFileOp::Update { move_to: None, .. }], [Some(parsed)]) => {
            dispatch_parsed_hunks(before, parsed)
        }
        ([PatchFileOp::Update { move_to: None, hunks, .. }], _) => {
            dispatch_patch_hunks(before, hunks)
        }
        ([PatchFileOp::Update { move_to: Some(_), .. }], _) => Err(
            "[INVALID_INPUT; not_applied] Single-file edit does not support a Move; use patch.".into(),
        ),
        _ => Err(
            "[INVALID_INPUT; not_applied] Single-file edit patch must contain exactly one Update File entry; use patch.".into(),
        ),
    }
}

fn with_planned_single_edit<T>(
    store: &CharsetStore,
    abs_path: &Path,
    edits: Option<&[ExactEdit]>,
    hashlines: Option<&[HashlineEditOp]>,
    patch: Option<&str>,
    whole_file: Option<&str>,
    expected_version: Option<&str>,
    caller_id: Option<&str>,
    expected_plan_version: Option<&str>,
    pin_for_commit: bool,
    complete: impl FnOnce(PreparedWrite, &str, &str) -> Result<T, String>,
) -> Result<T, String> {
    #[cfg(not(windows))]
    let _ = pin_for_commit;
    if let Some(expected) = expected_plan_version {
        if !is_lower_hex_raw_sha1(expected) {
            return Err("[INVALID_INPUT; not_applied] expectedPlanVersion must be a lowercase 40-digit raw SHA-1.".into());
        }
        if !expected_version.is_some_and(is_lower_hex_raw_sha1) {
            return Err("[INVALID_INPUT; not_applied] expectedPlanVersion requires an explicit lowercase 40-digit expectedVersion for the original raw bytes.".into());
        }
    }
    let validated = phase::scope("edit:validate_path", || validate_writable_path(abs_path))?;
    let lock_key = canonical_lock_key(&validated);
    with_locked_canonical_keys(&[lock_key], || {
        // Read live bytes ONCE without refreshing caller/global read baselines!
        #[cfg(windows)]
        let (snap, attached, pinned_source) = store.inspect_live_for_single_edit_pinned(&validated, pin_for_commit)?;
        #[cfg(not(windows))]
        let snap = store.inspect_live_for_mutation(&validated)?;
        if let Some(exp) = expected_version {
            if snap.sha1 != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to edit {}: expectedVersion={exp} does not match on-disk version ({}).",
                    validated.display(),
                    snap.sha1
                ));
            }
        } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
            if obs != snap.sha1 {
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {}). Re-read before editing.",
                    validated.display(),
                    snap.sha1
                ));
            }
        }
        let next_text = if let Some(ed) = edits {
            phase::scope("edit:plan_edits", || plan_exact_edits(&snap.text, ed))?
        } else if let Some(hl) = hashlines {
            phase::scope("edit:plan_hashlines", || plan_hashline_edits(&snap.text, hl))?
        } else if let Some(pt) = patch {
            phase::scope("edit:plan_patch", || plan_single_patch(&snap.text, pt))?
        } else if let Some(wf) = whole_file {
            wf.to_string()
        } else {
            return Err("[INVALID_INPUT; not_applied] Supply one of: edits, hashlines, patch, or wholeFile.".into());
        };
        // Reuse the already-verified live snapshot so prepare_write_locked performs ZERO extra disk reads!
        let exp_sha = snap.sha1.clone();
        #[cfg(windows)]
        let mut plan = phase::scope("edit:prepare_write", || store.prepare_write_locked(&validated, &next_text, Some(&exp_sha), caller_id, Some(std::sync::Arc::clone(&snap))))?;
        #[cfg(windows)]
        {
            plan.pinned_source = pinned_source;
        }
        #[cfg(not(windows))]
        let plan = phase::scope("edit:prepare_write", || store.prepare_write_locked(&validated, &next_text, Some(&exp_sha), caller_id, Some(std::sync::Arc::clone(&snap))))?;
        #[cfg(windows)]
        if attached && plan.changed {
            // The same preflight handle positively saw a named data stream.
            // Stop before staging or accessing the undo journal. No negative safety proof.
            return Err("[NAMED_STREAMS_EDIT_REFUSED; not_applied] Edit not applied: this file has Windows additional data streams. This edit could discard them.".into());
        }
        // new_version is SHA-1 of these exact prepared encoded bytes (the existing
        // observed SHA-1 on no change). Both preview and commit run this before staging.
        if expected_plan_version.is_some_and(|expected| expected != plan.new_version) {
            return Err("[STALE_PLAN; not_applied] Planned output bytes no longer match expectedPlanVersion. Request a fresh preview before editing.".into());
        }
        complete(plan, &snap.encoding, &exp_sha)
    })
}

fn verify_before_unlink(abs: &Path, expected_bytes: &[u8], expected_id: Option<FileIdentity>) -> Result<(), String> {
    let (mut file, stamp, cur_id) = open_writable_regular_handle(abs).map_err(|e| {
        if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
            format!("[STALE_PLAN; not_applied] Cannot verify before delete {}: {e}", abs.display())
        } else {
            e
        }
    })?;
    #[cfg(windows)]
    crate::store::require_plain_streams(&file)?;
    if let (Some(exp), Some(cur)) = (expected_id, cur_id) {
        if exp.dev != cur.dev || exp.ino != cur.ino {
            return Err(format!(
                "[STALE_PLAN; not_applied] Target file identity (dev/ino) changed externally before delete: {}",
                abs.display()
            ));
        }
    }
    if stamp.size as usize != expected_bytes.len() {
        return Err(format!(
            "[STALE_PLAN; not_applied] Target file bytes changed externally before delete: {}",
            abs.display()
        ));
    }
    let mut live = Vec::with_capacity(expected_bytes.len());
    file.read_to_end(&mut live)
        .map_err(|e| format!("[STALE_PLAN; not_applied] Cannot re-read before delete {}: {e}", abs.display()))?;
    if live != expected_bytes {
        return Err(format!(
            "[STALE_PLAN; not_applied] Target file bytes changed externally before delete: {}",
            abs.display()
        ));
    }
    Ok(())
}

/// All-or-nothing pre-flight multi-file `apply_patch` holding sorted cross-process locks across all targets.
pub fn execute_apply_patch(
    store: &CharsetStore,
    cwd: &Path,
    patch_text: &str,
    expected_versions: Option<&HashMap<String, String>>,
    caller_id: Option<&str>,
) -> Result<ApplyPatchResult, String> {
    execute_apply_patch_with_receipt(store, cwd, patch_text, expected_versions, caller_id)
        .map_err(|error| error.message)
}

pub fn execute_apply_patch_with_receipt(
    store: &CharsetStore,
    cwd: &Path,
    patch_text: &str,
    expected_versions: Option<&HashMap<String, String>>,
    caller_id: Option<&str>,
) -> Result<ApplyPatchResult, ApplyPatchError> {
    let mut receipt = None;
    execute_apply_patch_inner(store, cwd, patch_text, expected_versions, caller_id, &mut receipt, #[cfg(test)] |_| Ok(()))
        .map_err(|message| ApplyPatchError { message, receipt })
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum PatchTestPoint {
    BeforeOperation(usize),
    AfterMoveDestinationVerified,
}

fn execute_apply_patch_inner(
    store: &CharsetStore,
    cwd: &Path,
    patch_text: &str,
    expected_versions: Option<&HashMap<String, String>>,
    caller_id: Option<&str>,
    receipt: &mut Option<PatchCommitReceipt>,
    #[cfg(test)] mut before_commit: impl FnMut(PatchTestPoint) -> Result<(), String>,
) -> Result<ApplyPatchResult, String> {
    let (ops, standard_hunks, parsed_hunks) = if unified_batch_eof::matches(patch_text) {
        let (ops, sections) = unified_batch_eof::parse(patch_text)?;
        (ops, Some(sections), None)
    } else {
        let (ops, meta) = parse_legacy_multi_file_patch_meta(patch_text)?;
        (ops, None, Some(meta))
    };

    struct ResolvedTarget {
        abs: PathBuf,
        key: String,
        dest: Option<(PathBuf, PathBuf, String)>,
    }

    // Validate and canonicalize every target ONCE up front.
    let mut lock_keys: Vec<String> = Vec::with_capacity(ops.len() * 2);
    let mut resolved_targets: Vec<ResolvedTarget> = Vec::with_capacity(ops.len());
    let mut seen_keys: HashSet<String> = HashSet::with_capacity(ops.len() * 2);
    let mut undo_slots_needed: usize = 0;

    for op in &ops {
        match op {
            PatchFileOp::Add { path, .. } | PatchFileOp::Delete { path } => {
                let abs = validate_writable_path(&cwd.join(path))?;
                let canon = canonical_lock_path(&abs);
                let k = normalize_path_key(&canon);
                if !seen_keys.insert(k.clone()) {
                    return Err(format!("[INVALID_INPUT; not_applied] Patch targets the same path more than once: {path}"));
                }
                lock_keys.push(k.clone());
                resolved_targets.push(ResolvedTarget { abs, key: k, dest: None });
                undo_slots_needed += 1;
            }
            PatchFileOp::Update { path, move_to, .. } => {
                let abs = validate_writable_path(&cwd.join(path))?;
                let canon = canonical_lock_path(&abs);
                let k = normalize_path_key(&canon);
                if !seen_keys.insert(k.clone()) {
                    return Err(format!("[INVALID_INPUT; not_applied] Patch targets the same path more than once: {path}"));
                }
                lock_keys.push(k.clone());
                let dest = if let Some(m) = move_to {
                    let dest_abs = validate_writable_path(&cwd.join(m))?;
                    let dest_canon = canonical_lock_path(&dest_abs);
                    let dk = normalize_path_key(&dest_canon);
                    if !seen_keys.insert(dk.clone()) {
                        return Err(format!("[INVALID_INPUT; not_applied] Patch destination conflicts with another target: {m}"));
                    }
                    lock_keys.push(dk.clone());
                    undo_slots_needed += 2; // Move records destination add + source delete
                    Some((dest_abs, dest_canon, dk))
                } else {
                    undo_slots_needed += 1;
                    None
                };
                resolved_targets.push(ResolvedTarget { abs, key: k, dest });
            }
        }
    }
    store.ensure_undo_capacity(undo_slots_needed)?;

    // Normalize expectedVersions keys for reliable lookup
    let mut exp_map: HashMap<String, String> = HashMap::new();
    if let Some(m) = expected_versions {
        for (k, v) in m {
            let trimmed = v.trim();
            if trimmed.is_empty() {
                return Err(format!("[INVALID_INPUT; not_applied] expectedVersions[{k}] must be a non-empty SHA-1 or \"absent\"."));
            }
            let canon = canonical_lock_key(&cwd.join(k));
            if let Some(prev) = exp_map.get(&canon) {
                if prev != trimmed {
                    return Err(format!("[INVALID_INPUT; not_applied] Conflicting expectedVersions entries for path: {k}"));
                }
            }
            exp_map.insert(canon, trimmed.to_string());
        }
    }

    with_locked_canonical_keys(&lock_keys, || {
        // Phase 1: Complete all-or-nothing pre-flight planning (including Gate 1/3 encoding & version checks)
        // BEFORE mutating a single file on disk!
        enum PlannedOp {
            Add {
                display: String,
                plan: PreparedWrite,
            },
            Delete {
                display: String,
                abs: PathBuf,
                canon: PathBuf,
                key: String,
                prev_raw: std::sync::Arc<Vec<u8>>,
                identity: Option<FileIdentity>,
            },
            Update {
                display: String,
                plan: PreparedWrite,
            },
            Move {
                display: String,
                move_to_display: String,
                src_abs: PathBuf,
                src_canon: PathBuf,
                src_key: String,
                src_raw: std::sync::Arc<Vec<u8>>,
                src_identity: Option<FileIdentity>,
                dest_plan: PreparedWrite,
            },
        }

        let mut planned = Vec::with_capacity(ops.len());
        // Positive evidence only on the already-open planning source. Delay
        // refusing until the whole original planner succeeds, preserving
        // existing stale/collision/hunk/codec precedence across all paths.
        #[cfg(windows)]
        let mut blocked_stream_source: Option<(&str, &str)> = None;
        for (idx, (op, target)) in ops.iter().zip(resolved_targets.into_iter()).enumerate() {
            match op {
                PatchFileOp::Add { path, content } => {
                    let ResolvedTarget { abs, key, .. } = target;
                    let exp = exp_map.get(&key).map(String::as_str);
                    if fs::symlink_metadata(&abs).is_ok() {
                        return Err(format!("[STALE_VERSION; not_applied] Cannot add existing file: {path}"));
                    }
                    if let Some(e) = exp {
                        if e != "absent" {
                            return Err(format!("[STALE_VERSION; not_applied] Expected {e} for new file {path}, found absent."));
                        }
                    }
                    let plan = store.prepare_write_locked(&abs, content, exp, caller_id, None)?;
                    planned.push(PlannedOp::Add { display: path.clone(), plan });
                }
                PatchFileOp::Delete { path } => {
                    let ResolvedTarget { abs, .. } = target;
                    #[cfg(windows)]
                    let (snap, attached) = store.inspect_live_for_single_edit_with_stream_fence(&abs)?;
                    #[cfg(not(windows))]
                    let snap = store.inspect_live_for_mutation(&abs)?;
                    let exp = exp_map.get(&snap.key).map(String::as_str);
                    if let Some(e) = exp {
                        if snap.sha1 != e {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Delete version mismatch for {path} (expected {e}, actual {}).",
                                snap.sha1
                            ));
                        }
                    } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
                        if obs != snap.sha1 {
                            return Err(format!(
                                "[STALE_READ; not_applied] File {path} changed externally since last read (expected {obs}, disk {}).",
                                snap.sha1
                            ));
                        }
                    }
                    if let Some(hunks) = standard_hunks.as_ref().and_then(|sections| sections.get(&idx)) {
                        if matches!(snap.verdict.kind, FileKind::Binary | FileKind::Unknown)
                            || snap.eol == LineEndingKind::MIXED
                        {
                            return Err(unified_eof::invalid("standard deletion in an EOF-marker batch requires verified text with uniform line endings"));
                        }
                        if !unified_eof::plan_batch_section(&snap.text, hunks)?.is_empty() {
                            return Err(unified_eof::invalid("delete hunks do not remove the full file"));
                        }
                    }
                    #[cfg(windows)]
                    if attached && blocked_stream_source.is_none() {
                        blocked_stream_source = Some(("NAMED_STREAMS_DELETE_REFUSED", path.as_str()));
                    }
                    planned.push(PlannedOp::Delete {
                        display: path.clone(),
                        abs: snap.abs_path.clone(),
                        canon: snap.abs_path.clone(),
                        key: snap.key.clone(),
                        prev_raw: std::sync::Arc::clone(&snap.raw),
                        identity: snap.identity,
                    });
                }
                PatchFileOp::Update { path, move_to, hunks } => {
                    let ResolvedTarget { abs, dest, .. } = target;
                    #[cfg(windows)]
                    let (snap, attached) = store.inspect_live_for_single_edit_with_stream_fence(&abs)?;
                    #[cfg(not(windows))]
                    let snap = store.inspect_live_for_mutation(&abs)?;
                    let exp = exp_map.get(&snap.key).map(String::as_str);
                    if let Some(e) = exp {
                        if snap.sha1 != e {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Version mismatch for {path} (expected {e}, actual {}).",
                                snap.sha1
                            ));
                        }
                    } else if let Some(obs) = store.lookup_baseline(&snap.key, caller_id) {
                        if obs != snap.sha1 {
                            return Err(format!(
                                "[STALE_READ; not_applied] File {path} changed externally since last read (expected {obs}, disk {}).",
                                snap.sha1
                            ));
                        }
                    }
                    let next_text = if let Some(standard_patch) = standard_hunks.as_ref().and_then(|sections| sections.get(&idx)) {
                        unified_eof::plan_batch_section(&snap.text, standard_patch)?
                    } else if let Some(parsed) = parsed_hunks.as_ref().and_then(|m| m.get(idx)).and_then(Option::as_deref) {
                        dispatch_parsed_hunks(&snap.text, parsed)?
                    } else {
                        dispatch_patch_hunks(&snap.text, hunks)?
                    };

                    if let (Some(mv_disp), Some((dest_abs, dest_canon, dest_key))) = (move_to, dest) {
                        if fs::symlink_metadata(&dest_abs).is_ok() {
                            return Err(format!(
                                "[STALE_VERSION; not_applied] Move destination already exists: {mv_disp}"
                            ));
                        }
                        if let Some(dest_exp) = exp_map.get(&dest_key) {
                            if dest_exp != "absent" {
                                return Err(format!(
                                    "[STALE_VERSION; not_applied] Expected {dest_exp} for move destination {mv_disp}, found absent."
                                ));
                            }
                        }
                        // Preserve source file's exact encoding, BOM, and EOL on the moved destination!
                        if snap.verdict.kind == FileKind::Binary || snap.verdict.kind == FileKind::Unknown {
                            return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused moving non-text file: {path}"));
                        }
                        if snap.eol == LineEndingKind::MIXED {
                            return Err(format!("[MIXED_EOL; not_applied] Refused to move mixed-EOL file: {path}"));
                        }
                        let restored = restore_line_endings_cow(&next_text, snap.eol);
                        let encoded = encode_strict(&restored, &snap.encoding, snap.bom).map_err(|e| {
                            format!("[UNMAPPABLE; not_applied] Gate 1 refused move destination {mv_disp} ({}): {e}", snap.encoding)
                        })?;
                        let new_ver = crate::store::sha1_hex(&encoded);
                        let dest_plan = PreparedWrite {
                            config_hint: store.config_hint_for_file(&dest_abs),
                            durability: store.durability_for(&dest_abs),
                            abs_path: dest_abs,
                            canon_path: dest_canon,
                            key: dest_key,
                            existed: false,
                            prev_raw: None,
                            prev_identity: None,
                            encoded: std::sync::Arc::new(encoded),
                            final_text: Some(restored.into_owned()),
                            target_enc: snap.encoding.clone(),
                            add_bom: snap.bom,
                            final_eol: snap.eol,

                            auto_commit: false,
                            changed: true,
                            new_version: new_ver,
                            #[cfg(windows)]
                            pinned_source: None,
                        };
                        #[cfg(windows)]
                        if attached && blocked_stream_source.is_none() {
                            blocked_stream_source = Some(("NAMED_STREAMS_MOVE_REFUSED", path.as_str()));
                        }
                        planned.push(PlannedOp::Move {
                            display: path.clone(),
                            move_to_display: mv_disp.clone(),
                            src_abs: snap.abs_path.clone(),
                            src_canon: snap.abs_path.clone(),
                            src_key: snap.key.clone(),
                            src_raw: std::sync::Arc::clone(&snap.raw),
                            src_identity: snap.identity,
                            dest_plan,
                        });
                    } else {
                        let exp_sha = snap.sha1.clone();
                        let plan = store.prepare_write_locked(&abs, &next_text, Some(&exp_sha), caller_id, Some(snap))?;
                        #[cfg(windows)]
                        if attached && plan.changed && blocked_stream_source.is_none() {
                            blocked_stream_source = Some(("NAMED_STREAMS_EDIT_REFUSED", path.as_str()));
                        }
                        planned.push(PlannedOp::Update { display: path.clone(), plan });
                    }
                }
            }
        }

        #[cfg(windows)]
        if let Some((code, path)) = blocked_stream_source {
            return Err(format!(
                "[{code}; not_applied] Patch not applied: original file {path} has Windows additional data streams that this operation could discard."
            ));
        }

        // Phase 1.5: When 2+ non-Move targets write to existing directories, stage & sync their
        // temporary files in parallel BEFORE mutating any destination file (overlap NTFS FlushFileBuffers!).
        type Stage = crate::store::StagedFile;
        let mut staged: Vec<Option<Stage>> = (0..planned.len()).map(|_| None).collect();
        let stage_jobs: Vec<(usize, &PreparedWrite)> = planned
            .iter()
            .enumerate()
            .filter_map(|(idx, op)| match op {
                PlannedOp::Update { plan, .. } if plan.changed => Some((idx, plan)),
                PlannedOp::Add { plan, .. }
                    if plan.changed && plan.abs_path.parent().is_some_and(|d| d.is_dir()) =>
                {
                    Some((idx, plan))
                }
                _ => None,
            })
            .collect();

        if stage_jobs.len() >= 2 {
            let outcomes: Vec<parking_lot::Mutex<Option<Result<Stage, String>>>> =
                (0..stage_jobs.len()).map(|_| parking_lot::Mutex::new(None)).collect();
            let cursor = AtomicUsize::new(0);
            let workers = stage_jobs.len().min(4);
            let run_worker = || loop {
                let job_idx = cursor.fetch_add(1, Ordering::Relaxed);
                if job_idx >= stage_jobs.len() {
                    break;
                }
                let (_, plan) = stage_jobs[job_idx];
                let res = stage_temp_file_with_durability(&plan.abs_path, &plan.encoded, plan.durability);
                *outcomes[job_idx].lock() = Some(res);
            };
            std::thread::scope(|s| {
                for _ in 1..workers {
                    s.spawn(&run_worker);
                }
                run_worker();
            });
            let mut first_err: Option<String> = None;
            for (job_idx, (plan_idx, _)) in stage_jobs.into_iter().enumerate() {
                if let Some(res) = outcomes[job_idx].lock().take() {
                    match res {
                        Ok(tmp_path) => staged[plan_idx] = Some(tmp_path),
                        Err(e) if first_err.is_none() => first_err = Some(e),
                        Err(_) => {}
                    }
                }
            }
            if let Some(err) = first_err {
                return Err(err);
            }
        }

        // Phase 2: Commit under one shared batch_id, reporting partial commits honestly as `uncertain`.
        let batch_id = if planned.len() > 1 || planned.iter().any(|p| matches!(p, PlannedOp::Move { .. })) {
            Some(store.allocate_batch_id())
        } else {
            None
        };
        let mut pending_undo = PendingUndo::new(store, undo_slots_needed);
        let mut results = Vec::with_capacity(planned.len());
        let mut committed_labels: Vec<String> = Vec::new();
        let mut wrap_partial = |err: String, labels: &[String], destination_only: bool| -> String {
            *receipt = failed_patch_receipt(&err, labels, batch_id, destination_only);
            if receipt.is_some() {
                // Do not leave preflight or just-published snapshots authoritative
                // after a partial or uncertain mutation; keep stale-version guards.
                for operation in &ops {
                    match operation {
                        PatchFileOp::Add { path, .. } | PatchFileOp::Delete { path } => {
                            store.invalidate_path(&cwd.join(path));
                        }
                        PatchFileOp::Update { path, move_to, .. } => {
                            store.invalidate_path(&cwd.join(path));
                            if let Some(dest) = move_to {
                                store.invalidate_path(&cwd.join(dest));
                            }
                        }
                    }
                }
            }
            if labels.is_empty() {
                err
            } else {
                let btag = batch_id.map(|b| format!("; undo via batch b{b}")).unwrap_or_default();
                format!(
                    "[PARTIAL_COMMIT; uncertain] Partial commit ({} completed: {}{btag}): {err}",
                    labels.len(),
                    labels.join(", ")
                )
            }
        };

        for (idx, p) in planned.into_iter().enumerate() {
            #[cfg(test)]
            if let Err(e) = before_commit(PatchTestPoint::BeforeOperation(idx)) {
                return Err(wrap_partial(e, &committed_labels, false));
            }
            match p {
                PlannedOp::Add { display, plan } => {
                    let pre_tmp = staged[idx].take();
                    if let Err(e) = store.commit_staged_write_locked(plan, pre_tmp, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        return Err(wrap_partial(e, &committed_labels, false));
                    }
                    committed_labels.push(format!("A {display}"));
                    results.push(ApplyPatchFileResult { action: "added".into(), path: display, moved_to: None });
                }
                PlannedOp::Delete { display, abs, canon, key, prev_raw, identity } => {
                    if let Err(e) = verify_before_unlink(&abs, &prev_raw, identity) {
                        return Err(wrap_partial(e, &committed_labels, false));
                    }
                    let wal_guard = match crate::store::wal_recovery::begin_mutation_wal(&abs, "apply_patch_delete", Some(&prev_raw), None) {
                        Ok(g) => g,
                        Err(e) => return Err(wrap_partial(e, &committed_labels, false)),
                    };
                    if let Err(e) = fs::remove_file(&abs) {
                        return Err(wrap_partial(
                            format!("[WRITE_FAILED; uncertain] Delete failed for {display}: {e}"),
                            &committed_labels,
                            false,
                        ));
                    }
                    if let Some(wal) = wal_guard {
                        wal.mark_committed();
                    }
                    pending_undo.record(UndoEntry {
                        id: store.allocate_undo_id(),
                        batch_id,
                        op: "apply_patch".into(),
                        abs_path: canon,
                        before: Some(prev_raw),
                        after: None,
                        after_identity: None,
                    });
                    store.invalidate_path(&abs);
                    store.remove_baseline(&key, caller_id);
                    committed_labels.push(format!("D {display}"));
                    results.push(ApplyPatchFileResult { action: "deleted".into(), path: display, moved_to: None });
                }
                PlannedOp::Update { display, plan } => {
                    let pre_tmp = staged[idx].take();
                    let out = match store.commit_staged_write_locked(plan, pre_tmp, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        Ok(o) => o,
                        Err(e) => return Err(wrap_partial(e, &committed_labels, false)),
                    };
                    if out.changed {
                        committed_labels.push(format!("M {display}"));
                    }
                    results.push(ApplyPatchFileResult {
                        action: if out.changed { "updated" } else { "unchanged" }.into(),
                        path: display,
                        moved_to: None,
                    });
                }
                PlannedOp::Move {
                    display,
                    move_to_display,
                    src_abs,
                    src_canon,
                    src_key,
                    src_raw,
                    src_identity,
                    dest_plan,
                } => {
                    if let Err(e) = verify_before_unlink(&src_abs, &src_raw, src_identity) {
                        return Err(wrap_partial(e, &committed_labels, false));
                    }
                    if let Err(e) = store.commit_prepared_write_locked(dest_plan, caller_id, batch_id, "apply_patch", |entry| {
                        pending_undo.record(entry);
                    }) {
                        return Err(wrap_partial(e, &committed_labels, false));
                    }
                    let label_idx = committed_labels.len();
                    committed_labels.push(format!("A {move_to_display}"));
                    #[cfg(test)]
                    if let Err(e) = before_commit(PatchTestPoint::AfterMoveDestinationVerified) {
                        return Err(wrap_partial(e, &committed_labels, true));
                    }
                    // Re-verify source immediately before unlinking so external modifications are never deleted!
                    if let Err(e) = verify_before_unlink(&src_abs, &src_raw, src_identity) {
                        return Err(wrap_partial(
                            format!("Source changed externally during move; preserved modified source {display}: {e}"),
                            &committed_labels,
                            true,
                        ));
                    }
                    let wal_guard = match crate::store::wal_recovery::begin_mutation_wal(&src_abs, "apply_patch_move_source", Some(&src_raw), None) {
                        Ok(g) => g,
                        Err(e) => return Err(wrap_partial(e, &committed_labels, true)),
                    };
                    if let Err(e) = fs::remove_file(&src_abs) {
                        return Err(wrap_partial(
                            format!("[WRITE_FAILED; uncertain] Failed removing move source {display}: {e}"),
                            &committed_labels,
                            true,
                        ));
                    }
                    if let Some(wal) = wal_guard {
                        wal.mark_committed();
                    }
                    pending_undo.record(UndoEntry {
                        id: store.allocate_undo_id(),
                        batch_id,
                        op: "apply_patch".into(),
                        abs_path: src_canon,
                        before: Some(src_raw),
                        after: None,
                        after_identity: file_identity_for_path(&src_abs),
                    });
                    store.invalidate_path(&src_abs);
                    store.remove_baseline(&src_key, caller_id);
                    committed_labels[label_idx] = format!("R {display} -> {move_to_display}");
                    results.push(ApplyPatchFileResult {
                        action: "moved".into(),
                        path: display,
                        moved_to: Some(move_to_display),
                    });
                }
            }
        }

        let summary = results
            .iter()
            .map(|r| format!("{}: {}", r.action, r.path))
            .collect::<Vec<_>>()
            .join(", ");
        Ok(ApplyPatchResult { files: results, batch_id, summary })
    })
}

#[cfg(test)]
mod dense_hunk_tests {
    use super::*;

    // Whole-line reference oracle matching the line-aligned patch semantics.
    fn baseline_hunks(before: &str, hunks: &[Vec<String>]) -> Result<String, String> {
        let norm = normalize_lf(before);
        let mut lines: Vec<String> = if norm.is_empty() {
            Vec::new()
        } else {
            norm.split_terminator('\n').map(str::to_string).collect()
        };
        let mut has_trailing_nl = norm.ends_with('\n');
        for (hi, hunk) in hunks.iter().enumerate() {
            let parsed = build_parsed_hunk(hunk, None, None, false);
            if parsed.old_lines.is_empty() {
                if parsed.new_lines.is_empty() {
                    continue;
                }
                if lines.is_empty() {
                    has_trailing_nl = !parsed.new_no_newline_at_eof;
                    lines.extend(parsed.new_lines);
                    continue;
                }
                return Err(format!(
                    "[INVALID_INPUT; not_applied] Hunk #{hi} has no context lines and no valid insertion line."
                ));
            }
            let hits = find_whole_line_matches(&lines, &parsed.old_lines);
            let Some(&at) = hits.first() else {
                return Err(format!("[NO_MATCH; not_applied] Hunk #{hi} context not found in target file."));
            };
            if hits.len() > 1 {
                return Err(format!("[AMBIGUOUS_MATCH; not_applied] Hunk #{hi} matched multiple locations."));
            }
            let old_len = parsed.old_lines.len();
            let touches_eof = at + old_len == lines.len();
            if parsed.new_lines.is_empty() {
                lines.splice(at..at + old_len, std::iter::empty());
            } else {
                lines.splice(at..at + old_len, parsed.new_lines);
                if touches_eof {
                    if parsed.new_no_newline_at_eof {
                        has_trailing_nl = false;
                    } else if parsed.old_no_newline_at_eof {
                        has_trailing_nl = true;
                    }
                }
            }
        }
        if lines.is_empty() {
            return Ok(String::new());
        }
        let mut out = lines.join("\n");
        if has_trailing_nl {
            out.push('\n');
        }
        Ok(out)
    }

    fn h(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn hunks_see_each_prior_replacement_and_preserve_eof() {
        let work = [
            h(&["-第一行", "+开始"]),
            h(&["-开始", "+起点"]),
            h(&["-", "-末尾", "+", "+结束", "\\ No newline at end of file"]),
        ];
        let before = "第一行\r\n\r\n末尾";
        assert_eq!(dispatch_patch_hunks(before, &work).unwrap(), "起点\n\n结束");
        assert_eq!(dispatch_patch_hunks(before, &work), baseline_hunks(before, &work));
        let mixed_roles = [
            h(&[" ", " 保留", "-末尾", "+改", "\\ No newline at end of file"]),
            h(&[" 保留", "-改", "++plus", "+-minus"]),
        ];
        assert_eq!(dispatch_patch_hunks("\n保留\n末尾\n", &mixed_roles).unwrap(), "\n保留\n+plus\n-minus");
    }

    #[test]
    fn sequential_replacement_preserves_grow_shrink_and_identical_hunk_checks() {
        let before = "首行\r\n驱动=启动\r\n尾行";
        let hunks = [
            h(&["-驱动=启动", "+驱动=初始化完成"]),
            h(&["-驱动=初始化完成", "+停"]),
            h(&["-尾行", "+尾行"]),
        ];
        let complete = dispatch_patch_hunks(before, &hunks);
        assert_eq!(complete, baseline_hunks(before, &hunks));
        assert_eq!(complete.unwrap(), "首行\n停\n尾行");
        // Intra-line substrings must not match whole lines.
        let sub_err = dispatch_patch_hunks("aaaa", &[h(&["-aaa", "+aaa"])]).unwrap_err();
        assert!(sub_err.starts_with("[NO_MATCH; not_applied]"), "{sub_err}");
        let dup_err = dispatch_patch_hunks("dup\ndup", &[h(&["-dup", "+dup"])]).unwrap_err();
        assert!(dup_err.starts_with("[AMBIGUOUS_MATCH; not_applied]"), "{dup_err}");
    }

    #[test]
    fn overlapping_and_newly_introduced_matches_are_ambiguous() {
        // Whole-line duplicates are ambiguous, while intra-line substrings do not match.
        let err = dispatch_patch_hunks("中国中\n中国中", &[h(&["-中国中", "+改"])]).unwrap_err();
        assert!(err.starts_with("[AMBIGUOUS_MATCH; not_applied] Hunk #0"), "{err}");
        let err = dispatch_patch_hunks("中国中国中", &[h(&["-中国中", "+改"])]).unwrap_err();
        assert!(err.starts_with("[NO_MATCH; not_applied] Hunk #0"), "{err}");
        let err = dispatch_patch_hunks("唯一\n另一个", &[h(&["-另一个", "+唯一"]), h(&["-唯一", "+改"])]).unwrap_err();
        assert!(err.starts_with("[AMBIGUOUS_MATCH; not_applied] Hunk #1"), "{err}");
        let err = dispatch_patch_hunks("唯一\n另一个", &[h(&["-唯一", "+非原文"]), h(&["-唯一", "+改"])]).unwrap_err();
        assert!(err.starts_with("[NO_MATCH; not_applied] Hunk #1"), "{err}");
    }

    #[test]
    fn planner_matches_baseline_for_varied_unicode_and_hunk_order() {
        // Deterministic differential corpus, no time/randomness dependencies.
        let mut seed = 0x5c04_47ceu64;
        let mut next = |n| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n) as usize
        };
        let words = ["", "a", "aaaa", "a中国a", "注释", "西安", "👩集", "+代码", "-字", " 空格"];
        for case in 0..2_048 {
            let eol = ["\n", "\r\n", "\r"][next(3)];
            let before = (0..2 + next(10)).map(|_| words[next(words.len() as u64)]).collect::<Vec<_>>().join(eol);
            let rounds = 1 + next(8);
            let mut hunks = Vec::new();
            let mut working = before.clone();
            for _ in 0..rounds {
                let lines: Vec<&str> = working.lines().collect();
                let selected = lines.get(next(lines.len().max(1) as u64)).copied().unwrap_or("");
                let token = words[next(words.len() as u64)];
                let hunk = match next(6) {
                    0 => h(&[&format!("-{selected}"), &format!("+{token}")]),
                    1 => h(&[&format!("-{token}"), &format!("+{selected}")]),
                    2 => h(&[&format!("+{token}"), "\\ No newline at end of file"]),
                    3 => h(&[" ", &format!(" {selected}"), &format!("+{token}")]),
                    4 => h(&[&format!("-{selected}"), "\\ No newline at end of file"]),
                    _ => h(&[&format!(" {selected}")]),
                };
                hunks.push(hunk);
                if let Ok(s) = baseline_hunks(&before, &hunks) { working = s; }
            }
            assert_eq!(dispatch_patch_hunks(&before, &hunks), baseline_hunks(&before, &hunks), "case {case}");
        }
    }

    fn indexed_fixture() -> (String, Vec<Vec<String>>) {
        let lines: Vec<String> = (0..1400)
            .map(|i| format!("channel-{i:04} 中国{}", " ".repeat(38)))
            .collect();
        let hunks = (0..MIN_DENSE_HUNKS)
            .map(|i| h(&[&format!("-{}", lines[i]), &format!("-adjusted-{i:04} 中国").replace("-adjusted-", "+adjusted-")]))
            .collect();
        (lines.join("\n"), hunks)
    }

    #[test]
    fn checks_density_threshold_against_sequential_oracle() {
        let (before, hunks) = indexed_fixture();
        let intermediate = &hunks[..MIN_DENSE_HUNKS - 1];
        assert!(try_indexed_line_hunks(&before, intermediate).is_none());
        assert_eq!(
            dispatch_patch_hunks(&before, intermediate),
            baseline_hunks(&before, intermediate),
        );
        let indexed = try_indexed_line_hunks(&before, &hunks).expect("eligible at threshold");
        assert_eq!(indexed, baseline_hunks(&before, &hunks));
        assert_eq!(dispatch_patch_hunks(&before, &hunks), indexed);
    }

    #[test]
    fn indexed_planner_tracks_dynamic_whole_lines_and_duplicates() {
        let (mut before, mut hunks) = indexed_fixture();
        let target_line = format!("channel-0002 中国{}", " ".repeat(38));
        before.push_str("\n需要组合\n新行");
        hunks[1] = h(&["-需要组合", "+已生成随后"]);
        hunks[2] = h(&["-已生成随后", "+替换注释"]);
        let result = try_indexed_line_hunks(&before, &hunks).expect("eligible");
        assert!(result.as_ref().unwrap().ends_with("替换注释\n新行"));
        assert_eq!(result, baseline_hunks(&before, &hunks));
        hunks[1] = h(&["-需要组合", &format!("+{target_line}")]);
        hunks[2] = h(&[&format!("-{target_line}"), "+新的注释"]);
        let result = try_indexed_line_hunks(&before, &hunks).expect("eligible");
        assert!(result.as_ref().unwrap_err().starts_with("[AMBIGUOUS_MATCH; not_applied] Hunk #2"));
        assert_eq!(result, baseline_hunks(&before, &hunks));
        // Partial prefix of a line must not match.
        hunks[1] = h(&["-需要组合", "+需要组合后"]);
        hunks[2] = h(&["-需要", "+新的注释"]);
        let result = try_indexed_line_hunks(&before, &hunks);
        assert!(result.is_none() || result.unwrap() == baseline_hunks(&before, &hunks));
    }

    #[test]
    fn matcher_budget_handles_long_diverse_patterns_without_a_dfa() {
        let mut x = 0x2b94_314du32;
        let patterns = (0..100).map(|_| {
            (0..2048).map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                char::from(b'!' + (x % 94) as u8)
            }).collect::<String>()
        }).collect::<Vec<_>>();
        assert!(patterns.iter().map(String::len).sum::<usize>() <= MAX_DENSE_HUNK_PATTERN_BYTES);
        let matcher = build_dense_hunk_matcher(patterns.iter()).expect("bounded NFA");
        assert_eq!(matcher.kind(), aho_corasick::AhoCorasickKind::ContiguousNFA);
        assert!(matcher.memory_usage() <= MAX_DENSE_HUNK_MATCHER_BYTES);
        for (i, word) in patterns.iter().enumerate() {
            assert_eq!(matcher.find(word).unwrap().pattern().as_usize(), i);
        }
    }

    #[test]
    fn indexed_planner_falls_back_for_multiline_duplicate_and_eof_markers() {
        let (before, mut hunks) = indexed_fixture();
        let line3 = format!("channel-0003 中国{}", " ".repeat(38));
        hunks[3] = h(&[&format!("-{line3}"), "+first line", "+second line"]);
        assert!(try_indexed_line_hunks(&before, &hunks).is_none());
        assert_eq!(dispatch_patch_hunks(&before, &hunks), baseline_hunks(&before, &hunks));
        hunks[3] = hunks[4].clone();
        assert!(try_indexed_line_hunks(&before, &hunks).is_none());
        assert_eq!(dispatch_patch_hunks(&before, &hunks), baseline_hunks(&before, &hunks));
        hunks[3] = h(&[&format!("-{line3}"), "+replacement", "\\ No newline at end of file"]);
        assert!(try_indexed_line_hunks(&before, &hunks).is_none());
        assert_eq!(dispatch_patch_hunks(&before, &hunks), baseline_hunks(&before, &hunks));
    }

    #[test]
    fn dense_preflight_error_does_not_touch_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.c");
        let b = dir.path().join("b.c");
        let before: String = (0..4_200).map(|i| format!("origin-{i:04} // padded input\r\n")).collect();
        fs::write(&a, &before).unwrap();
        fs::write(&b, b"dup-line\r\ndup-line\r\n").unwrap();
        let store = CharsetStore::new();
        let mut patch = String::from("*** Begin Patch\n*** Update File: a.c\n");
        for i in 0..MIN_DENSE_HUNKS {
            patch += &format!("@@\n-origin-{i:04} // padded input\n+new-{i:04} // padded input\n");
        }
        patch += "*** Update File: b.c\n@@\n-dup-line\n+changed\n*** End Patch\n";
        let error = execute_apply_patch(&store, dir.path(), &patch, None, None).unwrap_err();
        assert!(error.starts_with("[AMBIGUOUS_MATCH; not_applied]"), "{error:?}");
        let stale = HashMap::from([("a.c".into(), "f".repeat(40))]);
        let error = execute_apply_patch(&store, dir.path(), &patch, Some(&stale), None).unwrap_err();
        assert!(error.starts_with("[STALE_VERSION; not_applied]"), "{error:?}");
        assert_eq!(fs::read(a).unwrap(), before.as_bytes());
        assert_eq!(fs::read(b).unwrap(), b"dup-line\r\ndup-line\r\n");
    }
}


#[cfg(test)]
mod patch_receipt_tests {
    use super::*;

    #[test]
    fn ordinary_injected_second_step_reports_real_first_edit_and_exact_undo() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.c");
        let b = dir.path().join("b.c");
        fs::write(&a, b"before A\n").unwrap();
        fs::write(&b, b"before B\n").unwrap();
        let store = CharsetStore::new();
        let patch = "*** Begin Patch\n*** Update File: a.c\n@@\n-before A\n+after A\n*** Update File: b.c\n@@\n-before B\n+after B\n*** End Patch";
        let failure = "[WRITE_FAILED; not_applied] isolated ordinary second-step fault";
        let mut receipt = None;
        let error = execute_apply_patch_inner(&store, dir.path(), patch, None, None, &mut receipt, |idx| {
            if idx == PatchTestPoint::BeforeOperation(1) { Err(failure.into()) } else { Ok(()) }
        }).unwrap_err();
        assert_eq!(error, "[PARTIAL_COMMIT; uncertain] Partial commit (1 completed: M a.c; undo via batch b1): [WRITE_FAILED; not_applied] isolated ordinary second-step fault");
        println!("FIXED_CORE_ERROR={error}");
        let receipt = receipt.unwrap();
        assert_eq!(receipt.completed_labels, ["M a.c"]);
        assert_eq!(receipt.batch_id, Some(1));
        assert!(receipt.failed_operation_verified_change.is_none());
        assert!(!receipt.failed_operation_may_have_mutated);
        assert_eq!(fs::read(&a).unwrap(), b"after A\n");
        assert_eq!(fs::read(&b).unwrap(), b"before B\n");
        assert_eq!(store.undo_last(Some("batch:1"), dir.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&a).unwrap(), b"before A\n");
        assert_eq!(fs::read(&b).unwrap(), b"before B\n");
    }

    #[test]
    fn receipt_tracks_real_destination_as_failed_move_substep_and_undoes_only_it() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.c");
        let b = dir.path().join("b.c");
        fs::write(&a, b"before A\n").unwrap();
        let store = CharsetStore::new();
        let patch = "*** Begin Patch\n*** Update File: a.c\n*** Move to: b.c\n@@\n-before A\n+after A\n*** End Patch";
        let mut receipt = None;
        let err = execute_apply_patch_inner(&store, dir.path(), patch, None, None, &mut receipt, |point| {
            if point == PatchTestPoint::AfterMoveDestinationVerified {
                // An ordinary early return at the already verified destination step.
                // No permission, lock, system or live-file failures are forced.
                Err("[WRITE_FAILED; not_applied] isolated stop before source step".into())
            } else {
                Ok(())
            }
        }).unwrap_err();
        assert!(err.starts_with("[PARTIAL_COMMIT; uncertain]"));
        let receipt = receipt.unwrap();
        assert!(receipt.completed_labels.is_empty());
        assert_eq!(receipt.failed_operation_verified_change.as_deref(), Some("A b.c"));
        assert!(receipt.failed_operation_may_have_mutated);
        assert_eq!(receipt.batch_id, Some(1));
        assert_eq!(fs::read(&a).unwrap(), b"before A\n");
        assert_eq!(fs::read(&b).unwrap(), b"after A\n");
        let removed = store.undo_last(Some("batch:1"), dir.path(), false).unwrap();
        assert_eq!(removed.len(), 1);
        assert!(removed[0].path.ends_with("b.c"));
        assert_eq!(fs::read(&a).unwrap(), b"before A\n");
        assert!(!b.exists());
    }

    #[test]
    fn uncertain_zero_prefix_preserves_unknown_and_has_no_undo() {
        assert!(failed_patch_receipt("[NO_MATCH; not_applied] before mutation", &[], Some(3), false).is_none());
        let receipt = failed_patch_receipt("[WRITE_VERIFY_FAILED; uncertain] fixture", &[], Some(3), false).unwrap();
        assert!(receipt.completed_labels.is_empty());
        assert!(receipt.failed_operation_verified_change.is_none());
        assert!(receipt.failed_operation_may_have_mutated);
        assert!(receipt.batch_id.is_none());
    }

    #[test]
    fn single_file_patch_admission_rejects_multi_file_and_structural_intent() {
        let hunk = "@@ -1 +1 @@\n-alpha\n+first\n";
        let section = |name| format!("diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n{hunk}");
        let two_updates = section("a.c") + &section("b.c");
        let mixed_batch = "*** Begin Patch\n*** Update File: a.c\n*** Move to: moved.c\n@@\n-alpha\n+first\n\
                           *** Add File: added.c\n+added\n*** Delete File: removed.c\n*** End Patch\n";
        let rename = format!("diff --git a/a.c b/moved.c\nsimilarity index 80%\nrename from a.c\nrename to moved.c\n\
                              --- a/a.c\n+++ b/moved.c\n{hunk}");
        for patch in [
            two_updates.as_str(), mixed_batch, rename.as_str(),
            "--- /dev/null\t1970-01-01 00:00:00 +0000\n+++ b/a.c\n@@ -0,0 +1 @@\n+first\n",
            "--- a/a.c\n+++ /dev/null\t1970-01-01 00:00:00 +0000\n@@ -1 +0,0 @@\n-alpha\n",
        ] {
            let error = plan_single_patch("alpha\n", patch).unwrap_err();
            assert!(error.starts_with("[INVALID_INPUT; not_applied]"), "{error}");
        }
        assert!(matches!(
            parse_multi_file_patch(&two_updates).unwrap().as_slice(),
            [PatchFileOp::Update { path: a, move_to: None, .. },
             PatchFileOp::Update { path: b, move_to: None, .. }] if a == "a.c" && b == "b.c"
        ));
        assert!(matches!(
            parse_multi_file_patch(mixed_batch).unwrap().as_slice(),
            [PatchFileOp::Update { path: a, move_to: Some(dst), .. },
             PatchFileOp::Add { path: b, content }, PatchFileOp::Delete { path: c }] if
             a == "a.c" && dst == "moved.c" && b == "added.c" && content == "added\n" && c == "removed.c"
        ));
    }

    #[test]
    fn single_file_patch_admission_preserves_labels_hunk_text_and_eof() {
        let hunk = "@@ -1 +1 @@\n-alpha\n+first\n";
        let labels = "--- old name.c\n+++ different.c\n";
        let comment = "/*\nrename from text\nrename to text\n--- /dev/null\n+++ /dev/null\n*/\n";
        let context: String = comment.lines().map(|line| format!(" {line}\n")).collect();
        let patch = format!("{labels}@@ -1,7 +1,7 @@\n{context}-alpha\n+first\n");
        assert_eq!(plan_single_patch(&format!("{comment}alpha\n"), &patch).unwrap(), format!("{comment}first\n"));
        let dev_null_label = format!("--- a/dev/null\n+++ b/dev/null\n{hunk}");
        assert_eq!(plan_single_patch("alpha\n", &dev_null_label).unwrap(), "first\n");
        let eof = format!("{labels}{hunk}\\ No newline at end of file\n");
        assert_eq!(plan_single_patch("alpha\n", &eof).unwrap(), "first");
    }

    fn list_dir_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn speculative_pi_edit_catches_same_size_same_mtime_tamper_and_leaves_no_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tamper.c");
        fs::write(&file, b"int motor_speed = 17;\nint torque = 10;\n").unwrap();
        let orig_mtime = fs::metadata(&file).unwrap().modified().unwrap();

        let store = CharsetStore::new();
        let snap = store.read_snapshot(&file, Some("agent-a")).unwrap();
        assert_eq!(snap.raw.len(), 39);

        // Overwrite externally with identical byte length AND restore exact mtime so
        // metadata-only filters still match; live byte verification MUST still detect tamper.
        let tampered = b"int motor_speed = 17;\nint torque = 99;\n";
        assert_eq!(tampered.len(), snap.raw.len());
        fs::write(&file, tampered).unwrap();
        fs::OpenOptions::new().write(true).open(&file).unwrap().set_modified(orig_mtime).unwrap();

        let err = execute_pi_exact_edit(
            &store,
            &file,
            Some("tamper.c"),
            &[ExactEdit {
                old_text: "motor_speed = 17".into(),
                new_text: "motor_speed = 29".into(),
            }],
            None,
            Some("agent-a"),
            4,
        )
        .unwrap_err();
        assert!(err.starts_with("[STALE_READ; not_applied]"), "{err}");
        assert_eq!(fs::read(&file).unwrap(), tampered);
        assert_eq!(list_dir_names(dir.path()), vec!["tamper.c"]);

        // A different caller without a prior baseline must re-plan against live bytes, preserving
        // `torque = 99` instead of clobbering it with cached `torque = 10`.
        let out = execute_pi_exact_edit(
            &store,
            &file,
            Some("tamper.c"),
            &[ExactEdit {
                old_text: "motor_speed = 17".into(),
                new_text: "motor_speed = 29".into(),
            }],
            None,
            Some("agent-b"),
            4,
        )
        .unwrap();
        assert!(out.applied && out.changed);
        assert_eq!(fs::read(&file).unwrap(), b"int motor_speed = 29;\nint torque = 99;\n");
        assert_eq!(list_dir_names(dir.path()), vec!["tamper.c"]);
    }

    #[test]
    fn speculative_pi_edit_refuses_readonly_and_single_file_undo_refuses_tamper() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("guard.c");
        fs::write(&file, b"int speed = 1;\n").unwrap();

        let store = CharsetStore::new();
        let _ = store.read_snapshot(&file, Some("c1")).unwrap();
        let mut perms = fs::metadata(&file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&file, perms).unwrap();

        let ro_err = execute_pi_exact_edit(
            &store,
            &file,
            Some("guard.c"),
            &[ExactEdit { old_text: "speed = 1".into(), new_text: "speed = 2".into() }],
            None,
            Some("c1"),
            4,
        )
        .unwrap_err();
        assert!(ro_err.contains("not_applied"), "{ro_err}");
        assert_eq!(list_dir_names(dir.path()), vec!["guard.c"]);

        let mut perms = fs::metadata(&file).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&file, perms).unwrap();

        let out = execute_pi_exact_edit(
            &store,
            &file,
            Some("guard.c"),
            &[ExactEdit { old_text: "speed = 1".into(), new_text: "speed = 2".into() }],
            None,
            Some("c1"),
            4,
        )
        .unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"int speed = 2;\n");
        assert_eq!(list_dir_names(dir.path()), vec!["guard.c"]);

        // Single-file pinned undo restores exact original bytes with zero leftover temp files.
        let undone = store.undo_last(Some(&format!("#{}", out.undo_id.unwrap())), dir.path(), false).unwrap();
        assert_eq!(undone.len(), 1);
        assert_eq!(fs::read(&file).unwrap(), b"int speed = 1;\n");
        assert_eq!(list_dir_names(dir.path()), vec!["guard.c"]);

        // Re-read after undo so caller baseline matches restored bytes, re-edit, tamper externally,
        // and verify pinned undo refuses to overwrite external changes.
        let _ = store.read_snapshot(&file, Some("c1")).unwrap();
        let out2 = execute_pi_exact_edit(
            &store,
            &file,
            Some("guard.c"),
            &[ExactEdit { old_text: "speed = 1".into(), new_text: "speed = 3".into() }],
            None,
            Some("c1"),
            4,
        )
        .unwrap();
        fs::write(&file, b"int speed = 999;\n").unwrap();
        let undo_err = store.undo_last(Some(&format!("#{}", out2.undo_id.unwrap())), dir.path(), false).unwrap_err();
        assert!(undo_err.contains("changed") || undo_err.contains("STALE") || undo_err.contains("not_applied"), "{undo_err}");
        assert_eq!(fs::read(&file).unwrap(), b"int speed = 999;\n");
        assert_eq!(list_dir_names(dir.path()), vec!["guard.c"]);
    }

    #[cfg(windows)]
    #[test]
    fn speculative_pi_edit_refuses_attached_ads_and_leaves_no_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ads_spec.c");
        fs::write(&file, b"int speed = 17;\n").unwrap();

        let store = CharsetStore::new();
        let _ = store.read_snapshot(&file, Some("ads-caller")).unwrap();

        // Attach a Windows Alternate Data Stream after the file was warmed in cache.
        let stream = format!("{}:zone", file.display());
        fs::write(&stream, b"ZoneId=3").unwrap();

        let err = execute_pi_exact_edit(
            &store,
            &file,
            Some("ads_spec.c"),
            &[ExactEdit { old_text: "speed = 17".into(), new_text: "speed = 29".into() }],
            None,
            Some("ads-caller"),
            4,
        )
        .unwrap_err();
        assert!(err.starts_with("[NAMED_STREAMS_EDIT_REFUSED; not_applied]"), "{err}");
        assert_eq!(fs::read(&file).unwrap(), b"int speed = 17;\n");
        assert_eq!(fs::read(&stream).unwrap(), b"ZoneId=3");
        assert_eq!(list_dir_names(dir.path()), vec!["ads_spec.c"]);
    }
}

#[cfg(test)]
mod planner_fast_path_parity_tests {
    use super::*;
    use crate::hashline::line_hash;

    /// Deterministic LCG so the random corpora are reproducible without dependencies.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            self.0 >> 11
        }

        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    fn random_file(rng: &mut Rng) -> String {
        let alphabet: Vec<char> = "abz_09 \t{}();/*\"'`#$@é中".chars().collect();
        let line_count = 1 + rng.below(40);
        let mut text = String::new();
        for _ in 0..line_count {
            for _ in 0..rng.below(30) {
                text.push(alphabet[rng.below(alphabet.len())]);
            }
            text.push('\n');
        }
        match rng.below(4) {
            0 => {
                text.pop();
            }
            1 => {
                text = text.replace('\n', "\r\n");
            }
            _ => {}
        }
        text
    }

    /// Lines of `text` as the planner sees them (LF-normalized, no trailing empty line).
    fn file_lines(text: &str) -> Vec<String> {
        let lf = normalize_lf(text);
        let mut lines: Vec<String> = lf.split('\n').map(str::to_owned).collect();
        if lf.ends_with('\n') && lines.last().map(String::is_empty).unwrap_or(false) {
            lines.pop();
        }
        lines
    }

    fn anchor(lines: &[String], ln: usize) -> String {
        format!("{ln}:{}", line_hash(&lines[ln - 1]))
    }

    fn random_ops(rng: &mut Rng, text: &str) -> Vec<HashlineEditOp> {
        let lines = file_lines(text);
        let n = lines.len();
        let contents = [None, Some(""), Some("x"), Some("a\nb"), Some("a\nb\n"), Some("\n"), Some("p\n\nq\n"), Some("ü\n"), Some("r\ns\r\n")];
        let mut ops = Vec::new();
        for _ in 0..1 + rng.below(6) {
            // Mostly in-range anchors, occasionally out of range, with a wrong hash, or reversed, so the
            // error paths are compared too.
            let in_range = rng.below(8) != 0;
            let ln = if in_range { 1 + rng.below(n) } else { n + 1 + rng.below(2) };
            let a = if in_range { anchor(&lines, ln) } else { format!("{ln}:00") };
            let content = contents[rng.below(contents.len())].map(str::to_owned);
            let op = match rng.below(4) {
                0 | 3 => {
                    // End anchors: none, a valid later line, a reversed earlier line, or a wrong hash.
                    let end = match rng.below(4) {
                        0 | 1 | 2 if !in_range => None,
                        0 => None,
                        1 => Some(anchor(&lines, ln + rng.below(n - ln + 1))),
                        2 => Some(anchor(&lines, ln.saturating_sub(1).max(1))),
                        _ => Some(format!("{}:00", ln.max(1))),
                    };
                    let kind = if rng.below(4) == 0 { "delete" } else { "replace" };
                    HashlineEditOp { op: kind.into(), start: Some(a), end, anchor: None, content }
                }
                1 => HashlineEditOp { op: "insert_after".into(), start: None, end: None, anchor: Some(a), content },
                _ => HashlineEditOp { op: "insert_before".into(), start: Some(a), end: None, anchor: None, content },
            };
            ops.push(op);
        }
        ops
    }

    /// Verbatim copy of the previous splice-based Hashline planner: the parity oracle for the
    /// borrowed-line forward merge now used by `plan_hashline_edits`.
    fn plan_hashline_reference(before: &str, ops: &[HashlineEditOp]) -> Result<String, String> {
        if ops.is_empty() {
            return Err("[INVALID_INPUT; not_applied] hashlines[] must be non-empty.".into());
        }
        let lf = normalize_lf(before);
        let had_trailing_nl = lf.ends_with('\n');
        let mut lines: Vec<String> = if lf.is_empty() {
            Vec::new()
        } else {
            let mut v: Vec<String> = lf.split('\n').map(|s| s.to_string()).collect();
            if had_trailing_nl && v.last().map(String::is_empty).unwrap_or(false) {
                v.pop();
            }
            v
        };

        let verify_anchor = |a: &str| -> Result<usize, String> {
            let (ln, expected_hex) = parse_anchor(a)?;
            if ln > lines.len() {
                return Err(format!(
                    "[HASH_MISMATCH; not_applied] Anchor {a} is out of range (file has {} lines).",
                    lines.len()
                ));
            }
            let actual = line_hash(&lines[ln - 1]);
            if actual != expected_hex {
                return Err(format!(
                    "[HASH_MISMATCH; not_applied] Line {ln} changed: expected {ln}:{expected_hex}, actual {ln}:{actual}|{}",
                    line_excerpt(&lines[ln - 1], 120)
                ));
            }
            Ok(ln)
        };

        enum LinePatch {
            Replace(usize, usize, Vec<String>),
            InsertAt(usize, Vec<String>),
        }
        struct Planned {
            slot: (usize, usize),
            index: usize,
            patch: LinePatch,
        }

        let mut patches: Vec<Planned> = Vec::with_capacity(ops.len());
        for (index, op) in ops.iter().enumerate() {
            let new_lines: Vec<String> = op
                .content
                .as_deref()
                .map(|c| {
                    let c_lf = normalize_lf(c);
                    let trimmed = c_lf.strip_suffix('\n').unwrap_or(&c_lf);
                    trimmed.split('\n').map(|s| s.to_string()).collect()
                })
                .unwrap_or_default();

            let (slot, patch) = if op.op == "replace" || op.op == "delete" {
                let s_str = op.start.as_deref().or(op.anchor.as_deref())
                    .ok_or_else(|| format!("[INVALID_INPUT; not_applied] {} requires start anchor.", op.op))?;
                let s_ln = verify_anchor(s_str)?;
                let e_ln = if let Some(e_str) = op.end.as_deref() {
                    verify_anchor(e_str)?
                } else {
                    s_ln
                };
                if e_ln < s_ln {
                    return Err("[INVALID_INPUT; not_applied] end anchor must be >= start anchor.".into());
                }
                let repl = if op.op == "replace" { new_lines } else { Vec::new() };
                ((s_ln * 2, e_ln * 2), LinePatch::Replace(s_ln - 1, e_ln, repl))
            } else if op.op == "insert_after" {
                let a_str = op.anchor.as_deref().or(op.start.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_after requires anchor.".to_string())?;
                let ln = verify_anchor(a_str)?;
                ((ln * 2 + 1, ln * 2 + 1), LinePatch::InsertAt(ln, new_lines))
            } else if op.op == "insert_before" {
                let a_str = op.anchor.as_deref().or(op.start.as_deref())
                    .ok_or_else(|| "[INVALID_INPUT; not_applied] insert_before requires anchor.".to_string())?;
                let ln = verify_anchor(a_str)?;
                ((ln * 2 - 1, ln * 2 - 1), LinePatch::InsertAt(ln - 1, new_lines))
            } else {
                return Err(format!("[INVALID_INPUT; not_applied] Unknown hashline op \"{}\".", op.op));
            };
            patches.push(Planned { slot, index, patch });
        }

        patches.sort_by(|a, b| a.slot.cmp(&b.slot).then(a.index.cmp(&b.index)));
        for pair in patches.windows(2) {
            if pair[0].slot.1 >= pair[1].slot.0 {
                return Err(format!(
                    "[OVERLAPPING_EDITS; not_applied] hashlines[{}] and hashlines[{}] overlap or target the same anchor point.",
                    pair[0].index, pair[1].index
                ));
            }
        }

        for Planned { patch, .. } in patches.into_iter().rev() {
            match patch {
                LinePatch::Replace(s, e, repl) => {
                    lines.splice(s..e, repl);
                }
                LinePatch::InsertAt(pos, ins) => {
                    lines.splice(pos..pos, ins);
                }
            }
        }

        let mut out = lines.join("\n");
        if had_trailing_nl && !lines.is_empty() {
            out.push('\n');
        }
        Ok(out)
    }

    #[test]
    fn hashline_forward_merge_matches_splice_reference() {
        let mut rng = Rng(0x2545_F491_4F6C_DD1D);
        let mut planned_multi = 0usize;
        let mut planned_single = 0usize;
        let mut rejected = 0usize;
        for _ in 0..4000 {
            let text = random_file(&mut rng);
            let ops = random_ops(&mut rng, &text);
            let got = plan_hashline_edits(&text, &ops);
            let want = plan_hashline_reference(&text, &ops);
            assert_eq!(got, want, "text {text:?} ops {ops:?}");
            match (&got, ops.len()) {
                (Ok(_), 1) => planned_single += 1,
                (Ok(_), _) => planned_multi += 1,
                (Err(_), _) => rejected += 1,
            }
        }
        // Accepted single- and multi-patch merges and the rejected paths were all exercised.
        assert!(planned_single > 300 && planned_multi > 300 && rejected > 500, "single {planned_single} multi {planned_multi} rejected {rejected}");
    }

    /// Verbatim copy of the previous per-line `memchr` walk at the top of `build_pi_diff_windows`.
    fn window_walk_reference(
        lf_before: &str,
        ranges: &[(usize, usize, Cow<'_, str>)],
        pad: usize,
    ) -> (usize, Option<usize>, Vec<(usize, usize, usize, usize, bool)>) {
        use std::collections::VecDeque;
        let bytes = lf_before.as_bytes();
        let len = bytes.len();
        let mut recent_starts: VecDeque<usize> = VecDeque::with_capacity(pad + 2);
        recent_starts.push_back(0);
        let mut cur_line: usize = 1;
        let mut line_start: usize = 0;

        let advance_to = |target: usize, line_start: &mut usize, cur_line: &mut usize, recent: &mut VecDeque<usize>| {
            while *line_start <= target {
                match memchr::memchr(b'\n', &bytes[*line_start..target]) {
                    None => break,
                    Some(rel) => {
                        *line_start += rel + 1;
                        *cur_line += 1;
                        recent.push_back(*line_start);
                        if recent.len() > pad + 1 {
                            recent.pop_front();
                        }
                    }
                }
            }
        };

        let advance_lines = |from: usize, from_line: usize, count: usize| -> (usize, usize, bool) {
            let mut rem = count;
            let mut p = from;
            let mut l = from_line;
            loop {
                match memchr::memchr(b'\n', &bytes[p..len]) {
                    None => return (len, l, true),
                    Some(rel) => {
                        let end = p + rel + 1;
                        if rem == 0 {
                            return (end, l, end == len);
                        }
                        p = end;
                        l += 1;
                        rem -= 1;
                    }
                }
            }
        };

        let mut raw = Vec::new();
        let mut first_line_hint = None;
        for (s, e, _) in ranges {
            advance_to(*s, &mut line_start, &mut cur_line, &mut recent_starts);
            if first_line_hint.is_none() {
                first_line_hint = Some(cur_line);
            }
            let back_steps = recent_starts.len().saturating_sub(1);
            let w_start_line = cur_line.saturating_sub(back_steps);
            let w_char_start = *recent_starts.front().unwrap_or(&0);
            advance_to(*e, &mut line_start, &mut cur_line, &mut recent_starts);
            let (w_char_end, w_end_line, eof) = advance_lines(line_start, cur_line, pad);
            raw.push((w_start_line, w_char_start, w_char_end, w_end_line, eof));
        }
        let total_before_lines = cur_line + count_lf(&bytes[line_start..len]);
        (total_before_lines, first_line_hint, raw)
    }

    #[test]
    fn newline_stream_walk_matches_per_line_reference() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let mut single = 0usize;
        let mut multi = 0usize;
        for _ in 0..4000 {
            let text = random_file(&mut rng);
            let lf = normalize_lf(&text);
            // Real ranges come from `find_substring`, so they always sit on character boundaries.
            let boundaries: Vec<usize> = lf.char_indices().map(|(i, _)| i).chain(std::iter::once(lf.len())).collect();
            let range_count = rng.below(4);
            // Sorted, non-overlapping `(start, end)` spans on character boundaries, like planned edits
            // (`OVERLAPPING_EDITS` rejects anything else before the window walk sees it).
            let mut ranges: Vec<(usize, usize, Cow<'_, str>)> = Vec::new();
            let mut cursor = 0usize;
            for _ in 0..range_count {
                let first = boundaries.partition_point(|&b| b < cursor);
                let s = boundaries[first + rng.below(boundaries.len() - first)];
                let last = boundaries.partition_point(|&b| b <= s + 40) - 1;
                let si = boundaries.partition_point(|&b| b < s);
                let e = boundaries[si + rng.below(last - si + 1)];
                ranges.push((s, e, Cow::Owned(rng.below(3).to_string())));
                cursor = e;
            }
            let pad = rng.below(5);
            let (windows, max_lines, first_line) = build_pi_diff_windows(&lf, &ranges, pad);
            let (ref_total, ref_first, ref_raw) = window_walk_reference(&lf, &ranges, pad);
            assert_eq!(max_lines, ref_total, "text {text:?} ranges {ranges:?} pad {pad}");
            assert_eq!(first_line, ref_first, "text {text:?} ranges {ranges:?} pad {pad}");
            // Adjacent raw windows merge in the unchanged tail of the builder, so exact per-window values
            // are compared for a single range; multi-range runs pin the totals and the window count bound.
            if ranges.len() == 1 {
                single += 1;
                let (start_line, char_start, char_end, _end_line, eof) = ref_raw[0];
                assert_eq!(windows.len(), 1, "text {text:?} ranges {ranges:?} pad {pad}");
                let w = &windows[0];
                assert_eq!(w.old_start_line, start_line, "text {text:?} ranges {ranges:?} pad {pad}");
                assert_eq!(w.reaches_eof, eof, "text {text:?} ranges {ranges:?} pad {pad}");
                assert_eq!(w.old_text.len(), char_end - char_start, "text {text:?} ranges {ranges:?} pad {pad}");
                assert!(w.old_text == lf[char_start..char_end], "text {text:?} ranges {ranges:?} pad {pad}");
            } else {
                multi += 1;
                assert!(windows.len() <= ref_raw.len(), "text {text:?} ranges {ranges:?} pad {pad}");
                if let (Some(first), Some(r)) = (windows.first(), ref_raw.first()) {
                    assert_eq!(first.old_start_line, r.0, "text {text:?} ranges {ranges:?} pad {pad}");
                }
                if let (Some(last), Some(r)) = (windows.last(), ref_raw.last()) {
                    assert!(last.reaches_eof || !r.4, "text {text:?} ranges {ranges:?} pad {pad}");
                }
            }
        }
        assert!(single > 500 && multi > 500, "single {single} multi {multi}");
    }

    #[test]
    fn whole_line_matcher_and_substring_search_match_naive_references() {
        let mut rng = Rng(0xDEAD_BEEF_CAFE_F00D);
        let alphabet: Vec<char> = "ab()\"'`{};\n".chars().collect();
        for _ in 0..3000 {
            let mut s = String::new();
            for _ in 0..rng.below(60) {
                s.push(alphabet[rng.below(alphabet.len())]);
            }
            let lines: Vec<String> = s.split('\n').map(str::to_owned).collect();
            let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
            let pat_len = 1 + rng.below(3);
            let pattern: Vec<String> = (0..pat_len).map(|_| lines[rng.below(lines.len())].clone()).collect();
            let naive: Vec<usize> = (0..lines.len().saturating_sub(pat_len - 1))
                .filter(|&p| lines[p..p + pat_len] == pattern)
                .collect();
            assert_eq!(find_whole_line_matches(&refs, &pattern), naive, "lines {lines:?} pattern {pattern:?}");
            let needle: String = (0..rng.below(5)).map(|_| alphabet[rng.below(alphabet.len())]).collect();
            assert_eq!(find_substring(&s, &needle), s.find(&needle), "hay {s:?} needle {needle:?}");
        }
    }
}

#[cfg(test)]
mod hashline_unified_regression_tests {
    use super::{apply_hunks_to_text, line_excerpt, parse_multi_file_patch, plan_hashline_edits, HashlineEditOp, PatchFileOp};
    use crate::hashline::line_hash;

    fn op(kind: &str, anchor: &str, content: Option<&str>) -> HashlineEditOp {
        HashlineEditOp { op: kind.into(), start: Some(anchor.into()), end: None, anchor: None, content: content.map(str::to_owned) }
    }

    fn tag(line: usize, text: &str) -> String {
        format!("{line}:{}", line_hash(text))
    }

    #[test]
    fn hashline_rejects_overlapping_targets_before_mutating_any_line() {
        let src = "a\nb\nc\n";
        let (t2, t3) = (tag(2, "b"), tag(3, "c"));
        let mut nested_delete = op("delete", &t2, None);
        nested_delete.end = Some(t3.clone());
        let overlapping = [
            vec![op("replace", &t2, Some("x")), op("replace", &t2, Some("y"))],
            vec![op("replace", &t2, Some("x")), nested_delete],
            vec![op("insert_after", &t2, Some("x")), op("insert_after", &t2, Some("y"))],
            vec![op("insert_after", &t2, Some("x")), op("insert_before", &t3, Some("y"))],
        ];
        for ops in overlapping {
            let err = plan_hashline_edits(src, &ops).unwrap_err();
            assert!(err.starts_with("[OVERLAPPING_EDITS; not_applied] hashlines[0] and hashlines[1]"), "{err}");
        }
        // Adjacent but disjoint targets stay valid and order-independent in both insertion directions.
        let forward = [
            op("insert_after", &t2, Some("x")),
            op("replace", &t3, Some("z")),
            op("insert_before", &tag(1, "a"), Some("h")),
        ];
        let expected = "h\na\nb\nx\nz\n";
        assert_eq!(plan_hashline_edits(src, &forward).unwrap(), expected);
        let mut reversed = forward.clone();
        reversed.reverse();
        assert_eq!(plan_hashline_edits(src, &reversed).unwrap(), expected);
        // Deleting an unterminated final line next to a boundary insert stays clean, matching TS parity.
        let no_trail = [
            op("insert_after", &tag(2, "b"), Some("x")),
            op("delete", &tag(3, "c"), None),
        ];
        assert_eq!(plan_hashline_edits("a\nb\nc", &no_trail).unwrap(), "a\nb\nx");
        assert_eq!(plan_hashline_edits("a\nb\nc\n", &no_trail).unwrap(), "a\nb\nx\n");
    }

    #[test]
    fn hashline_mismatch_excerpt_is_bounded() {
        let long = format!("{}tail", "x".repeat(200_000));
        let err = plan_hashline_edits(&format!("{long}\n"), &[op("replace", "1:00", Some("y"))]).unwrap_err();
        assert!(err.starts_with("[HASH_MISMATCH; not_applied] Line 1 changed: expected 1:00, actual 1:"), "{err}");
        assert!(err.ends_with("..."), "{err}");
        assert!(err.len() < 300, "{}", err.len());
        assert_eq!(line_excerpt("short", 120), "short");
        assert_eq!(line_excerpt("12345", 5), "12345");
        assert_eq!(line_excerpt("123456", 5), "12345...");
        // Truncation never splits a multi-byte character.
        assert_eq!(line_excerpt(&"汉".repeat(130), 120), format!("{}...", "汉".repeat(120)));
    }

    #[test]
    fn unified_hunk_counts_keep_removed_dash_dash_lines_inside_the_hunk() {
        let patch = "--- a/schema.sql\n+++ b/schema.sql\n@@ -1,3 +1,3 @@\n CREATE TABLE t;\n--- header comment\n+-- new header\n SELECT 1;\n";
        let PatchFileOp::Update { path, hunks, .. } = &parse_multi_file_patch(patch).unwrap()[0] else {
            panic!("expected update")
        };
        assert_eq!(path, "schema.sql");
        assert_eq!(
            hunks,
            &[
                vec![" CREATE TABLE t;".to_owned(), "--- header comment".to_owned(), "+-- new header".to_owned(), " SELECT 1;".to_owned()],
            ]
        );
        assert_eq!(
            apply_hunks_to_text("CREATE TABLE t;\n-- header comment\nSELECT 1;\n", hunks).unwrap(),
            "CREATE TABLE t;\n-- new header\nSELECT 1;\n"
        );
        // A removed `-- ` line as the very first body row used to collapse the hunk into an empty no-op.
        let first = "--- a/x.c\n+++ b/x.c\n@@ -1,1 +1,0 @@\n--- header comment\n";
        let PatchFileOp::Update { hunks, .. } = &parse_multi_file_patch(first).unwrap()[0] else {
            panic!("expected update")
        };
        assert_eq!(hunks, &[vec!["--- header comment".to_owned()]]);
        // The following file section still starts at its real header.
        let two = format!(
            "{patch}--- a/next.c\n+++ b/next.c\n@@ -1 +1 @@\n-old\n+new\n"
        );
        let ops = parse_multi_file_patch(&two).unwrap();
        assert!(matches!(&ops[1], PatchFileOp::Update { path, hunks, .. } if path == "next.c" && hunks == &[vec!["-old".to_owned(), "+new".to_owned()]]));
    }

    #[test]
    fn unified_header_paths_strip_timestamps_and_only_one_git_prefix() {
        let patch = "--- a/a/file.c\t2024-01-01 00:00:00.000000000 +0000\n+++ b/a/file.c\t2024-01-02 00:00:00.000000000 +0000\n@@ -1 +1 @@\n-old\n+new\n";
        let ops = parse_multi_file_patch(patch).unwrap();
        assert!(matches!(&ops[0], PatchFileOp::Update { path, move_to: None, .. } if path == "a/file.c"));
        let add = "--- /dev/null\t1970-01-01 00:00:00 +0000\n+++ b/added.c\t1970-01-01 00:00:00 +0000\n@@ -0,0 +1 @@\n+hello\n";
        assert!(matches!(&parse_multi_file_patch(add).unwrap()[0], PatchFileOp::Add { path, content } if path == "added.c" && content == "hello\n"));
        let delete = "--- a/gone.c\t1970-01-01 00:00:00 +0000\n+++ /dev/null\t1970-01-01 00:00:00 +0000\n@@ -1 +0,0 @@\n-bye\n";
        assert!(matches!(&parse_multi_file_patch(delete).unwrap()[0], PatchFileOp::Delete { path } if path == "gone.c"));
    }

    #[test]
    fn unified_hunks_reject_bodies_that_disagree_with_declared_counts() {
        let mismatch = "[INVALID_INPUT; not_applied] Unified hunk body does not match declared counts.";
        // Over-declared counts: the next `@@` hunk header is never swallowed as a body row.
        let over_next_hunk = "--- a/f.c\n+++ b/f.c\n@@ -1,5 +1,5 @@\n a\n b\n@@ -10 +10 @@\n-x\n+y\n";
        // Over-declared counts: the next `--- `/`+++ ` file header only fits as removal/addition rows, so the
        // declared counts still cannot be met before the following `@@` and the patch is refused whole.
        let over_next_file = "--- a/f.c\n+++ b/f.c\n@@ -1,5 +1,5 @@\n a\n b\n--- a/g.c\n+++ b/g.c\n@@ -1 +1 @@\n-x\n+y\n";
        // Over-declared counts: `diff --git` ends the hunk and the unmet remainder is reported.
        let over_git = "--- a/f.c\n+++ b/f.c\n@@ -1,5 +1,5 @@\n a\n b\ndiff --git a/g.c b/g.c\n--- a/g.c\n+++ b/g.c\n@@ -1 +1 @@\n-x\n+y\n";
        // Under-declared counts: the surplus `+d` row is refused instead of being dropped by the caller's skip.
        let under = "--- a/f.c\n+++ b/f.c\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n+d\n";
        for patch in [over_next_hunk, over_next_file, over_git, under] {
            assert_eq!(parse_multi_file_patch(patch).unwrap_err(), mismatch, "{patch}");
            // The single-file admission path propagates the same typed rejection.
            assert_eq!(super::plan_single_patch("a\nb\n", patch).unwrap_err(), mismatch, "{patch}");
        }
        // Positive control: exactly satisfied hunks followed by real structure still parse every section.
        let ok = concat!(
            "--- a/f.c\n+++ b/f.c\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
            "--- a/g.c\n+++ b/g.c\n@@ -1 +1 @@\n-x\n+y\n",
            "diff --git a/n.c b/n.c\n--- /dev/null\n+++ b/n.c\n@@ -0,0 +1 @@\n+new\n",
        );
        let ops = parse_multi_file_patch(ok).unwrap();
        assert!(matches!(&ops[0], PatchFileOp::Update { path, hunks, .. } if path == "f.c" && hunks == &[vec![" a".to_owned(), "-b".to_owned(), "+c".to_owned()]]));
        assert!(matches!(&ops[1], PatchFileOp::Update { path, hunks, .. } if path == "g.c" && hunks == &[vec!["-x".to_owned(), "+y".to_owned()]]));
        assert!(matches!(&ops[2], PatchFileOp::Add { path, content } if path == "n.c" && content == "new\n"));
    }

    #[test]
    fn pure_insertion_hunks_respect_declared_line_position() {
        // Insert at start of non-empty file (@@ -0,0 +1 @@).
        let at_start = "--- a/f.txt\n+++ b/f.txt\n@@ -0,0 +1 @@\n+HEADER\n";
        assert_eq!(super::plan_single_patch("a\nb\n", at_start).unwrap(), "HEADER\na\nb\n");
        assert_eq!(super::plan_single_patch("a\nb", at_start).unwrap(), "HEADER\na\nb");

        // Insert after line 1 (@@ -1,0 +2 @@).
        let after_one = "--- a/f.txt\n+++ b/f.txt\n@@ -1,0 +2 @@\n+MID\n";
        assert_eq!(super::plan_single_patch("a\nb\n", after_one).unwrap(), "a\nMID\nb\n");

        // Insert after line 2 / at EOF (@@ -2,0 +3 @@).
        let after_two = "--- a/f.txt\n+++ b/f.txt\n@@ -2,0 +3 @@\n+TAIL\n";
        assert_eq!(super::plan_single_patch("a\nb\n", after_two).unwrap(), "a\nb\nTAIL\n");
        assert_eq!(super::plan_single_patch("a\nb", after_two).unwrap(), "a\nb\nTAIL");

        // Insert into empty file.
        assert_eq!(super::plan_single_patch("", at_start).unwrap(), "HEADER\n");

        // Out-of-bounds insertion line and unpositioned insertion on non-empty file fail.
        let oob = "--- a/f.txt\n+++ b/f.txt\n@@ -5,0 +6 @@\n+OOB\n";
        assert!(super::plan_single_patch("a\nb\n", oob).unwrap_err().starts_with("[INVALID_INPUT; not_applied]"));
        let codex_unpos = "*** Begin Patch\n*** Update File: f.txt\n@@\n+NO_ANCHOR\n*** End Patch\n";
        assert!(super::plan_single_patch("a\nb\n", codex_unpos).unwrap_err().starts_with("[INVALID_INPUT; not_applied]"));
    }

    #[test]
    fn hunk_matching_is_strictly_whole_line_aligned() {
        let indent_err = apply_hunks_to_text(
            "    return -1;\n",
            &[vec!["-return -1;".to_owned(), "+return 0;".to_owned()]],
        )
        .unwrap_err();
        assert!(indent_err.starts_with("[NO_MATCH; not_applied]"), "{indent_err}");

        let inline_brace_err = apply_hunks_to_text(
            "int main() { return 0; }\n",
            &[vec!["-}".to_owned(), "+};".to_owned()]],
        )
        .unwrap_err();
        assert!(inline_brace_err.starts_with("[NO_MATCH; not_applied]"), "{inline_brace_err}");

        let exact = apply_hunks_to_text(
            "    return -1;\n",
            &[vec!["-    return -1;".to_owned(), "+    return 0;".to_owned()]],
        )
        .unwrap();
        assert_eq!(exact, "    return 0;\n");
    }

    #[test]
    fn codex_end_of_file_anchors_and_header_disambiguates() {
        let src = "line\nmiddle\nline\n";
        let eof_patch = "*** Begin Patch\n*** Update File: f.txt\n@@\n-line\n+last\n*** End of File\n*** End Patch\n";
        assert_eq!(super::plan_single_patch(src, eof_patch).unwrap(), "line\nmiddle\nlast\n");

        // End of File mismatch fails instead of matching the earlier identical line.
        let eof_miss = "*** Begin Patch\n*** Update File: f.txt\n@@\n-middle\n+x\n*** End of File\n*** End Patch\n";
        assert!(super::plan_single_patch(src, eof_miss).unwrap_err().starts_with("[NO_MATCH; not_applied]"));

        // Subsequent hunk after `*** End of File` in a multi-file patch is not dropped.
        let two_files = concat!(
            "*** Begin Patch\n",
            "*** Update File: a.txt\n@@\n-line\n+last\n*** End of File\n",
            "*** Update File: b.txt\n@@\n-old\n+new\n",
            "*** End Patch\n",
        );
        let ops = parse_multi_file_patch(two_files).unwrap();
        assert_eq!(ops.len(), 2);

        // `@@ <header>` disambiguates identical hunk bodies across functions.
        let funcs = "void a() {\n    return 1;\n}\nvoid b() {\n    return 1;\n}\n";
        let patch_a = "*** Begin Patch\n*** Update File: f.c\n@@ void a() {\n-    return 1;\n+    return 2;\n*** End Patch\n";
        assert_eq!(
            super::plan_single_patch(funcs, patch_a).unwrap(),
            "void a() {\n    return 2;\n}\nvoid b() {\n    return 1;\n}\n"
        );
        let patch_b = "*** Begin Patch\n*** Update File: f.c\n@@ void b() {\n-    return 1;\n+    return 3;\n*** End Patch\n";
        assert_eq!(
            super::plan_single_patch(funcs, patch_b).unwrap(),
            "void a() {\n    return 1;\n}\nvoid b() {\n    return 3;\n}\n"
        );
        // Without a header, duplicate body lines remain ambiguous.
        let patch_no_hdr = "*** Begin Patch\n*** Update File: f.c\n@@\n-    return 1;\n+    return 4;\n*** End Patch\n";
        assert!(super::plan_single_patch(funcs, patch_no_hdr).unwrap_err().starts_with("[AMBIGUOUS_MATCH; not_applied]"));
    }

    #[test]
    fn codex_add_file_and_envelope_strictness() {
        // Missing `*** End Patch` terminator is rejected.
        let truncated = "*** Begin Patch\n*** Add File: a.txt\n+hello\n";
        assert!(parse_multi_file_patch(truncated).unwrap_err().starts_with("[INVALID_INPUT; not_applied]"));

        // `\ No newline at end of file` inside Add File suppresses trailing newline instead of being literal text.
        let no_nl = "*** Begin Patch\n*** Add File: a.txt\n+hello\n+world\n\\ No newline at end of file\n*** End Patch\n";
        assert!(matches!(
            parse_multi_file_patch(no_nl).unwrap().as_slice(),
            [PatchFileOp::Add { path, content }] if path == "a.txt" && content == "hello\nworld"
        ));

        // `*** End of File` inside Add File suppresses trailing newline.
        let eof_add = "*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End of File\n*** End Patch\n";
        assert!(matches!(
            parse_multi_file_patch(eof_add).unwrap().as_slice(),
            [PatchFileOp::Add { path, content }] if path == "a.txt" && content == "hello"
        ));

        // Unknown `*** ...` directive and non-`+` lines inside Add File are rejected.
        let unknown_dir = "*** Begin Patch\n*** Add File: a.txt\n+hello\n*** Unknown Directive\n*** End Patch\n";
        assert!(parse_multi_file_patch(unknown_dir).unwrap_err().starts_with("[INVALID_INPUT; not_applied]"));
        let missing_plus = "*** Begin Patch\n*** Add File: a.txt\nhello\n*** End Patch\n";
        assert!(parse_multi_file_patch(missing_plus).unwrap_err().starts_with("[INVALID_INPUT; not_applied]"));
    }
}
