//! Split marker-bearing standard batches by hunk counts, not diff-looking source lines.
//! Every section in a marked batch uses declared Git positions. No-marker batches stay on the legacy path.

use std::collections::HashMap;

use super::unified_eof::{invalid, plan_batch_section, HEADER, NO_NEWLINE};
use super::{normalize_lf, PatchFileOp};

pub(super) fn matches(patch: &str) -> bool {
    patch.contains(NO_NEWLINE)
        && !patch
            .lines()
            .find(|line| !line.trim().is_empty())
            .is_some_and(|line| line.trim() == "*** Begin Patch")
        && patch.lines().any(|line| line.starts_with(NO_NEWLINE))
}

fn file_path(line: &str, side: &str) -> Result<String, String> {
    let p = line[4..].split('\t').next().unwrap();
    if p.is_empty() || p.starts_with('"') {
        return Err(invalid("empty or quoted file header path is unsupported"));
    }
    Ok(p.strip_prefix(side).unwrap_or(p).to_owned())
}

pub(super) fn parse(patch: &str) -> Result<(Vec<PatchFileOp>, HashMap<usize, String>), String> {
    let patch = normalize_lf(patch);
    if patch.contains('\r') {
        return Err(invalid("bare CR is not supported"));
    }
    let lines: Vec<_> = patch.lines().collect();
    let mut ops = Vec::new();
    let mut section_hunks = HashMap::new();
    let mut found_marker = false;
    let mut i = 0;
    while i < lines.len() {
        if lines[i].is_empty() {
            i += 1;
            continue;
        }
        if lines[i].starts_with("diff --git ") {
            i += 1;
            while let Some(line) = lines.get(i) {
                if let Some(mode) = line
                    .strip_prefix("new file mode ")
                    .or_else(|| line.strip_prefix("deleted file mode "))
                {
                    if mode != "100644" {
                        return Err(invalid("only regular non-executable file additions/deletions are supported"));
                    }
                } else if !line.starts_with("index ") {
                    break;
                }
                i += 1;
            }
        }
        if i + 1 >= lines.len()
            || !lines[i].starts_with("--- ")
            || !lines[i + 1].starts_with("+++ ")
        {
            return Err(invalid("expected standard file headers"));
        }
        let old = file_path(lines[i], "a/")?;
        let new = file_path(lines[i + 1], "b/")?;
        let add = old == "/dev/null";
        let delete = new == "/dev/null";
        if add && delete || !add && !delete && old != new {
            return Err(invalid("renames or missing file paths are unsupported"));
        }
        i += 2;
        let section = i;
        let mut spans = Vec::new();
        while let Some(h) = lines.get(i).and_then(|line| HEADER.captures(line)) {
            let count = |idx| -> Result<usize, String> {
                h.get(idx).map_or(Ok(1), |m| {
                    m.as_str()
                        .parse()
                        .map_err(|_| invalid("hunk range overflows"))
                })
            };
            let (mut old_left, mut new_left) = (count(2)?, count(4)?);
            if old_left == 0 && new_left == 0 {
                return Err(invalid("empty hunk"));
            }
            i += 1;
            let start = i;
            let mut last = None;
            while let Some(&line) = lines.get(i) {
                if line.starts_with(NO_NEWLINE) {
                    if line != NO_NEWLINE {
                        return Err(invalid("malformed EOF marker"));
                    }
                    let (old_row, new_row) = last.take()
                        .ok_or_else(|| invalid("unattached or repeated EOF marker"))?;
                    if old_row > 0 && old_left != 0 || new_row > 0 && new_left != 0 {
                        return Err(invalid("EOF marker does not follow the last line of its side"));
                    }
                    found_marker = true;
                } else {
                    if old_left == 0 && new_left == 0 {
                        break;
                    }
                    let (old_row, new_row) = match line.as_bytes().first() {
                        Some(b' ') => (1, 1),
                        Some(b'-') => (1, 0),
                        Some(b'+') => (0, 1),
                        _ => return Err(invalid("invalid or truncated hunk body")),
                    };
                    old_left = old_left.checked_sub(old_row)
                        .ok_or_else(|| invalid("hunk exceeds old line count"))?;
                    new_left = new_left.checked_sub(new_row)
                        .ok_or_else(|| invalid("hunk exceeds new line count"))?;
                    last = Some((old_row, new_row));
                }
                i += 1;
            }
            if old_left != 0 || new_left != 0 {
                return Err(invalid("hunk counts do not match its body"));
            }
            spans.push(start..i);
        }
        if spans.is_empty() {
            return Err(invalid("missing or malformed hunk header"));
        }
        let body = lines[section..i].join("\n");
        if add {
            let content = plan_batch_section("", &body)?;
            ops.push(PatchFileOp::Add { path: new, content });
        } else {
            section_hunks.insert(ops.len(), body);
            if delete {
                ops.push(PatchFileOp::Delete { path: old });
            } else {
                let hunks = spans.into_iter().map(|span| {
                    lines[span].iter().map(|l| (*l).to_owned()).collect()
                }).collect();
                ops.push(PatchFileOp::Update { path: new, move_to: None, hunks });
            }
        }
    }
    if !found_marker {
        return Err(invalid("no usable EOF marker"));
    }
    Ok((ops, section_hunks))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_structural_markers_outside_the_codex_envelope() {
        let marker = "\\ No newline at end of file";
        assert!(!matches(&format!("\n*** Begin Patch\n{marker}\n")));
        assert!(!matches(&format!("--- a/x\n+++ b/x\n+{marker}\n")));
        assert!(matches(&format!("--- a/x\n+++ b/x\n+*** Begin Patch\n{marker}\n")));
        assert!(matches(&format!("--- a/x\n+++ b/x\n{marker} wrong\n")));
    }

    #[test]
    fn does_not_treat_removed_or_added_text_as_a_file_header() {
        let patch = "--- a/one\n+++ b/one\n@@ -1 +1 @@\n--- a/fake\n+++ b/fake\n\\ No newline at end of file\n--- a/two\n+++ b/two\n@@ -1 +1 @@\n-old\n+new\n";
        let (ops, marked) = parse(patch).unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(plan_batch_section("-- a/fake\n", &marked[&0]).unwrap(), "++ b/fake");
        let PatchFileOp::Update { path, hunks, .. } = &ops[1] else { panic!("expected update") };
        assert_eq!(path, "two");
        assert_eq!(hunks, &[vec!["-old".to_owned(), "+new".to_owned()]]);
    }

    #[test]
    fn unmarked_neighbors_follow_git_coordinates_and_line_counts() {
        let patch = concat!(
            "--- a/marked\n+++ b/marked\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n",
            "--- /dev/null\n+++ b/blank\n@@ -0,0 +1 @@\n+\n",
            "--- a/earlier\n+++ b/earlier\n@@ -0,0 +1 @@\n+first\n",
            "--- a/untouched\n+++ b/untouched\n@@ -1 +1 @@\n-old\n+new\n",
        );
        let (ops, sections) = parse(patch).unwrap();
        assert!(matches!(&ops[1], PatchFileOp::Add { content, .. } if content == "\n"));
        assert_eq!(
            plan_batch_section("old\nrest\n", &sections[&2]).unwrap(),
            "first\nold\nrest\n"
        );
        assert_eq!(
            plan_batch_section("old\nrest", &sections[&3]).unwrap(),
            "new\nrest"
        );
    }

    #[test]
    fn rejects_misplaced_markers_and_unsupported_adjacent_sections() {
        let valid = "--- a/one\n+++ b/one\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n";
        for invalid in [
            "\\ No newline at end of file\n",
            "diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n",
            "--- a/x\n+++ b/y\n@@ -1 +1 @@\n-x\n+y\n",
            "diff --git a/x b/x\nnew file mode 120000\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+target\n",
            "--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-x\n+y\n",
        ] {
            assert!(parse(&format!("{valid}{invalid}")).is_err(), "{invalid:?}");
        }
    }
}
