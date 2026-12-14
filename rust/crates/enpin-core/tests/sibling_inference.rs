//! Zero-config sibling inference regression suite: TS-parity candidate selection
//! (target exclusion, same-extension-group preference, dotfile/binary skip),
//! stamp-fresh revalidation, and the per-file classification cache that stops
//! re-reading unchanged siblings on every ASCII/new-file write.

use enpin_core::edit::execute_single_edit;
use enpin_core::encoding::{encode_strict, LineEndingKind};
use enpin_core::store::CharsetStore;
use std::fs;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

fn gbk_sibling(path: &std::path::Path, text: &str) {
    fs::write(path, encode_strict(text, "GBK", false).unwrap()).unwrap();
}

/// Two distinct mtime ticks so stamp-freshness checks see rewritten siblings.
fn bump_mtime() {
    thread::sleep(Duration::from_millis(20));
}

#[test]
fn legacy_tie_is_stable_and_a_line_ending_tie_has_no_majority() {
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("a.c"), "// 电机一\r\n");
    fs::write(dir.path().join("b.c"), "// 电机二\n").unwrap();
    for _ in 0..16 {
        let store = CharsetStore::new();
        let result = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
        assert_eq!(result, ("GBK".into(), None));
    }
}

#[test]
fn all_sixteen_selected_siblings_vote() {
    let dir = tempdir().unwrap();
    for i in 0..16 {
        let path = dir.path().join(format!("s{i:02}.c"));
        if i < 7 {
            gbk_sibling(&path, "// 电机一\r\n");
        } else {
            fs::write(path, "// 电机二\n").unwrap();
        }
    }
    let store = CharsetStore::new();
    assert_eq!(store.infer_sibling_convention(dir.path(), "c").0, "UTF-8");
    assert_eq!(store.sibling_io_stats(), (1, 16));
}

#[test]
fn ascii_target_inherits_dominant_sibling_encoding_and_eol() {
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("left.c"), "// 电机一\r\nint a = 1;\r\n");
    gbk_sibling(&dir.path().join("right.c"), "// 电机二\r\nint b = 2;\r\n");

    let store = CharsetStore::new();
    let (enc, eol) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    assert_eq!(eol, Some(LineEndingKind::CRLF));
}

#[test]
fn write_uses_sibling_convention_for_ascii_target_bytes() {
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("left.c"), "// 电机一\r\nint a = 1;\r\n");
    gbk_sibling(&dir.path().join("right.c"), "// 电机二\r\nint b = 2;\r\n");

    let store = CharsetStore::new();
    let target = dir.path().join("target.c");
    let out = store
        .write_file_safe(&target, "// 中文注释\r\nint x = 3;\r\n", None, None, None, "write")
        .unwrap();
    assert!(out.applied);
    // On-disk bytes must be GBK + CRLF, inherited from the sibling convention.
    let raw = fs::read(&target).unwrap();
    assert_eq!(raw, encode_strict("// 中文注释\r\nint x = 3;\r\n", "GBK", false).unwrap());
    assert_eq!(out.encoding, "GBK");
    assert_eq!(out.eol, "CRLF");
}

#[test]
fn write_target_is_excluded_from_its_own_inference() {
    let dir = tempdir().unwrap();
    // One GBK LF sibling plus a pure-ASCII CRLF target file on disk.
    gbk_sibling(&dir.path().join("sibling.c"), "// 电机\nint a = 1;\n");
    fs::write(dir.path().join("target.c"), b"int ascii = 1;\r\nint more = 2;\r\n").unwrap();

    let store = CharsetStore::new();
    let (enc, eol) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    // If the target voted for itself, its two CRLF lines would outvote the sibling's two LF lines.
    assert_eq!(eol, Some(LineEndingKind::LF));
}

#[test]
fn same_extension_group_outvotes_unrelated_utf8_docs() {
    let dir = tempdir().unwrap();
    // One legacy .c sibling versus several non-ASCII UTF-8 .md docs: the .md files
    // must never outvote the same-group C-family source.
    gbk_sibling(&dir.path().join("legacy.c"), "// 电机\nint a = 1;\n");
    for i in 0..3 {
        let md = dir.path().join(format!("note{i}.md"));
        fs::write(&md, format!("文档 {i} 中文内容\n").as_bytes()).unwrap();
    }

    let store = CharsetStore::new();
    let (enc, eol) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    assert_eq!(eol, Some(LineEndingKind::LF));
}

#[test]
fn dotfiles_and_binary_extensions_are_never_candidates() {
    let dir = tempdir().unwrap();
    // A GBK dotfile and a GBK-named .png would win the vote if sampled.
    gbk_sibling(&dir.path().join(".hidden.c"), "// 电机\nint a = 1;\n");
    gbk_sibling(&dir.path().join("image.png"), "// 电机\nint b = 2;\n");
    fs::write(dir.path().join("plain.txt"), b"ascii only\n").unwrap();

    let store = CharsetStore::new();
    let (enc, _eol) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    // Only plain.txt is eligible; it is ASCII, so the default wins.
    assert_eq!(enc, "UTF-8");
}

#[test]
fn utf8_native_target_extension_short_circuits_without_scanning() {
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("legacy.c"), "// 电机\nint a = 1;\n");

    let store = CharsetStore::new();
    let (enc, eol) = store.infer_sibling_convention_for_target(dir.path(), "md", Some("target.md"));
    assert_eq!(enc, "UTF-8");
    assert_eq!(eol, None);
    assert_eq!(store.sibling_io_stats(), (0, 0));
}

#[test]
fn rewritten_sibling_is_re_read_and_changes_the_vote() {
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("a.c"), "// 电机\nint a = 1;\n");
    gbk_sibling(&dir.path().join("b.c"), "// 电机\nint b = 2;\n");

    let store = CharsetStore::new();
    let (enc, _) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    let (scans, reads) = store.sibling_io_stats();
    assert_eq!((scans, reads), (1, 2));

    // A second identical inference must hit the stamp cache: no new scans or reads.
    let (enc, _) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    assert_eq!(store.sibling_io_stats(), (1, 2));

    // Rewrite both siblings as UTF-16LE: changed stamps must force re-reads and a new
    // Both rewritten files must contribute their updated votes.
    bump_mtime();
    for name in ["a.c", "b.c"] {
        let utf16 = enpin_core::encoding::encode_strict(
            "// 电机\nint x = 1;\n",
            "UTF-16LE",
            true,
        )
        .unwrap();
        fs::write(dir.path().join(name), utf16).unwrap();
    }
    let (enc, _) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "UTF-16LE");
    let (scans, reads) = store.sibling_io_stats();
    assert_eq!(scans, 2);
    // Only the rewritten siblings are re-read.
    assert_eq!(reads, 4);
}

#[test]
fn steady_state_ascii_edits_never_reread_unchanged_siblings() {
    const SIBLINGS: usize = 8;
    const EDITS: usize = 10;
    let dir = tempdir().unwrap();
    for i in 0..SIBLINGS {
        gbk_sibling(&dir.path().join(format!("s{i}.c")), &format!("// 电机{i}\r\nint s{i} = {i};\r\n"));
    }
    let target = dir.path().join("target.c");
    fs::write(&target, b"int motor = 17;\n").unwrap();

    let store = CharsetStore::new();
    for round in 0..EDITS {
        let edits = [enpin_core::edit::ExactEdit {
            old_text: if round % 2 == 0 { "int motor = 17;" } else { "int motor = 29;" }.into(),
            new_text: if round % 2 == 0 { "int motor = 29;" } else { "int motor = 17;" }.into(),
        }];
        let out = execute_single_edit(&store, &target, Some(&edits), None, None, None, None, None)
            .unwrap();
        assert!(out.applied);
    }
    let (scans, reads) = store.sibling_io_stats();
    // Every edit passes through the sibling scan, but only the FIRST one reads sibling files:
    // the write target itself is excluded, and unchanged siblings hit the per-file cache.
    assert_eq!(scans, 1, "dir-level stamp cache must hold across self-edits");
    assert_eq!(reads, SIBLINGS as u64, "unchanged siblings are never re-read");
}

#[test]
fn external_rewrite_of_target_invalidates_only_target_stale_paths() {
    // The sibling stamps exclude the write target, so external rewrites of the target
    // keep the directory inference cache valid (votes come from the other files).
    let dir = tempdir().unwrap();
    gbk_sibling(&dir.path().join("s1.c"), "// 电机\nint a = 1;\n");
    gbk_sibling(&dir.path().join("s2.c"), "// 电机\nint b = 2;\n");
    let target = dir.path().join("target.c");
    fs::write(&target, b"int motor = 17;\n").unwrap();

    let store = CharsetStore::new();
    let (enc, _) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    for _ in 0..3 {
        bump_mtime();
        fs::write(&target, b"int motor = 29;\n").unwrap();
    }
    let (enc, _) = store.infer_sibling_convention_for_target(dir.path(), "c", Some("target.c"));
    assert_eq!(enc, "GBK");
    // Target rewrites must not trigger sibling re-reads.
    assert_eq!(store.sibling_io_stats(), (1, 2));
}
