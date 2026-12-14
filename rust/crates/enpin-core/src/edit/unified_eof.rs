//! Strictly positioned standard unified-diff planning for a file with an EOF marker.
use regex::Regex;
use std::sync::LazyLock;

use super::normalize_lf;

pub(super) const NO_NEWLINE: &str = "\\ No newline at end of file";
pub(super) static HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@(?:[ \t].*)?$").unwrap()
});

pub(super) fn has_standard_eof_marker(patch: &str) -> bool {
    patch.lines().any(|l| l.starts_with(NO_NEWLINE))
        && patch.lines().find(|l| !l.trim().is_empty()).is_none_or(|line| line.trim() != "*** Begin Patch")
}

pub(super) fn invalid(message: &str) -> String {
    format!("[INVALID_INPUT; not_applied] Unified EOF patch: {message}.")
}

pub(super) fn plan(before: &str, patch: &str) -> Result<String, String> {
    plan_impl(before, patch, false)
}

// Every section in a marker-bearing standard batch follows declared Git coordinates,
// even if that individual section does not contain a marker.
pub(super) fn plan_batch_section(before: &str, hunks: &str) -> Result<String, String> {
    plan_impl(before, hunks, true)
}

fn plan_impl(before: &str, patch: &str, batch_section: bool) -> Result<String, String> {
    let before = normalize_lf(before);
    let patch = normalize_lf(patch);
    if patch.contains('\r') {
        return Err(invalid("bare CR is not supported"));
    }
    let source: Vec<_> = before.split_terminator('\n').collect();
    let trailing_before = before.ends_with('\n');
    let mut trailing_after = trailing_before;
    let mut cursor = 0;
    let mut out = Vec::new();
    let mut lines = patch.lines().peekable();
    // One optional standard file header. The explicit tool path is the only target.
    if lines.peek().is_some_and(|l| l.starts_with("diff --git ")) {
        lines.next();
    }
    while lines.peek().is_some_and(|l| l.is_empty() || l.starts_with("index ")) {
        lines.next();
    }
    if lines.peek().is_some_and(|l| l.starts_with("--- ")) {
        let old = lines.next().unwrap();
        let new = lines.next().ok_or_else(|| invalid("missing +++ header"))?;
        if !new.starts_with("+++ ") || [old, new].iter().any(|l| l[4..].split('\t').next() == Some("/dev/null")) {
            return Err(invalid("expected a single existing-file update"));
        }
    }

    let mut marked = false;
    while let Some(header) = lines.next() {
        if header.is_empty() { continue; }
        if marked { return Err(invalid("unexpected data after the EOF hunk")); }
        let h = HEADER.captures(header).ok_or_else(|| invalid("malformed hunk header"))?;
        let number = |i: usize| {
            h.get(i).map_or(Ok(1), |m| m.as_str().parse::<usize>())
                .map_err(|_| invalid("hunk range overflows"))
        };
        let (old_line, old_count, new_line, new_count) =
            (number(1)?, number(2)?, number(3)?, number(4)?);
        if old_count == 0 && new_count == 0 { return Err(invalid("empty hunk")); }
        let start = old_line.checked_sub(usize::from(old_count != 0)).ok_or_else(|| invalid("invalid old range"))?;
        let end = start.checked_add(old_count).filter(|&n| n <= source.len())
            .ok_or_else(|| invalid("old range is outside the file"))?;
        if start < cursor { return Err(invalid("overlapping or out-of-order hunks")); }
        out.extend_from_slice(&source[cursor..start]);
        if new_line != out.len() + usize::from(new_count != 0) {
            return Err(invalid("new range does not follow the preceding hunks"));
        }

        let (mut old, mut new) = (0, 0);
        let (mut old_no_nl, mut new_no_nl) = (false, false);
        let mut last = None;
        while let Some(&line) = lines.peek() {
            if line.starts_with(NO_NEWLINE) {
                if line != NO_NEWLINE { return Err(invalid("malformed EOF marker")); }
                let (mark_old, mark_new) = last.take().ok_or_else(|| invalid("unattached or repeated EOF marker"))?;
                if mark_old && (old_no_nl || old != old_count) || mark_new && (new_no_nl || new != new_count) {
                    return Err(invalid("EOF marker does not follow the last line of its side"));
                }
                old_no_nl |= mark_old;
                new_no_nl |= mark_new;
                lines.next();
                continue;
            }
            if old == old_count && new == new_count { break; }
            let (on_old, on_new, text) = match line.as_bytes().first() {
                Some(b' ') => (true, true, &line[1..]),
                Some(b'-') => (true, false, &line[1..]),
                Some(b'+') => (false, true, &line[1..]),
                _ => return Err(invalid("invalid or truncated hunk body")),
            };
            if on_old {
                if old >= old_count { return Err(invalid("hunk exceeds old line count")); }
                if source[start + old] != text {
                    return Err("[NO_MATCH; not_applied] Unified EOF patch: old line did not match at its declared position.".into());
                }
                old += 1;
            }
            if on_new {
                if new >= new_count { return Err(invalid("hunk exceeds new line count")); }
                out.push(text);
                new += 1;
            }
            last = Some((on_old, on_new));
            lines.next();
        }
        if old != old_count || new != new_count { return Err(invalid("hunk counts do not match its body")); }
        cursor = end;
        if batch_section && end == source.len() {
            if !source.is_empty() && !trailing_before && !old_no_nl {
                return Err(invalid("missing old EOF marker"));
            }
            // With a complete ordinary Git hunk at EOF, all emitted rows end in LF
            // unless its new side explicitly marks the missing terminator.
            if !old_no_nl && !new_no_nl {
                trailing_after = true;
            }
        }
        if old_no_nl || new_no_nl {
            if end != source.len() || (old_count != 0 && old_no_nl == trailing_before) {
                return Err(invalid("EOF marker disagrees with the original boundary"));
            }
            marked = true;
            trailing_after = !new_no_nl;
        }
    }
    if !batch_section && !marked { return Err(invalid("no usable EOF marker")); }
    out.extend_from_slice(&source[cursor..]);
    let mut after = out.join("\n");
    if trailing_after && !out.is_empty() { after.push('\n'); }
    Ok(after)
}

#[cfg(test)]
mod tests {
    use super::{has_standard_eof_marker, plan};

    #[test]
    fn wrapper_detection_does_not_treat_unified_body_context_as_a_header() {
        let marker = "\\ No newline at end of file\n";
        let ordinary = format!("--- a/motor.c\n+++ b/motor.c\n@@ -1,2 +1,2 @@\n *** Begin Patch\n-old\n+new\n{marker}");
        let wrapper = format!("\n*** Begin Patch\n*** Update File: motor.c\n@@\n-old\n+new\n{marker}*** End Patch\n");
        assert!(has_standard_eof_marker(&ordinary));
        assert!(!has_standard_eof_marker(&wrapper));
    }

    #[test]
    fn adjusts_new_coordinates_after_an_insert_and_preserves_early_lines() {
        let patch = "@@ -1 +1,2 @@\n first\n+insert\n@@ -3 +4 @@\n-last\n+done\n\\ No newline at end of file\n";
        assert_eq!(plan("first\r\nmiddle\r\nlast\r\n", patch).unwrap(), "first\ninsert\nmiddle\ndone");
    }

    #[test]
    fn context_marker_applies_to_both_sides_and_can_add_to_an_empty_file() {
        let context = "@@ -1,2 +1,2 @@\n-a\n+b\n last\n\\ No newline at end of file\n";
        assert_eq!(plan("a\nlast", context).unwrap(), "b\nlast");
        let empty = "@@ -0,0 +1 @@\n+new\n\\ No newline at end of file\n";
        assert_eq!(plan("", empty).unwrap(), "new");
    }

    #[test]
    fn rejects_duplicate_markers_wrong_counts_overlap_and_range_overflow() {
        let invalid = [
            "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n\\ No newline at end of file\n",
            "@@ -1 +1,2 @@\n-a\n+b\n\\ No newline at end of file\n",
            "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n@@ -1 +1 @@\n-a\n+c\n",
            "@@ -99999999999999999999999999 +1 @@\n-a\n+b\n\\ No newline at end of file\n",
        ];
        for patch in invalid { assert!(plan("a\n", patch).is_err(), "{patch}"); }
    }
}
