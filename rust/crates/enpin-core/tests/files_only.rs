use enpin_core::encoding::encode_strict;
use enpin_core::search::{SearchEngine, SearchQuery};
use std::fs;
use tempfile::tempdir;

#[test]
fn files_only_counts_matching_lines_and_keeps_oversized_and_ignored_paths_distinct() {
    let root = tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join(".ignore"), b"ignored.c\n").unwrap();
    fs::write(dir.join("ignored.c"), b"needle\n").unwrap();
    fs::write(dir.join("empty-of-hits.c"), b"unrelated\n").unwrap();
    fs::write(
        dir.join("small.c"),
        encode_strict("// 电机 needle needle\r\n// needle\r\n// needle\r\n", "GBK", false).unwrap(),
    ).unwrap();
    let mut large = b"// filler text\r\n".repeat(140_000);
    large.extend_from_slice(
        &encode_strict("// 电机 needle\r\n// needle needle\r\n", "GBK", false).unwrap(),
    );
    assert!(large.len() > 2 * 1024 * 1024);
    fs::write(dir.join("large.c"), large).unwrap();

    let engine = SearchEngine::default();
    let query = |bypass_index, limit| SearchQuery {
        pattern: "needle".into(),
        literal: true,
        files_only: true,
        limit: Some(limit),
        glob: Some("*.c".into()),
        bypass_index,
        ..SearchQuery::default()
    };
    for bypass in [false, true] {
        for limit in [2, 3, 10] {
            let exact = engine.search(dir, &query(bypass, limit)).unwrap();
            assert_eq!(exact.text, "large.c (2)\nsmall.c (3)");
            assert_eq!(exact.match_count, 2);
            assert!(!exact.truncated);
            assert!(!exact.match_limit_reached);
        }
        let extra = engine.search(dir, &query(bypass, 1)).unwrap();
        assert_eq!(extra.match_count, 1);
        assert!(extra.match_limit_reached);
        // `large.c` sorts first, so both scan modes must keep it under `limit: 1`.
        assert_eq!(extra.text, "large.c (2)", "bypass={bypass}");
    }
}

#[test]
fn single_path_reports_exact_counts_or_no_files() {
    let root = tempdir().unwrap();
    fs::write(root.path().join("same.c"), b"needle needle\nneedle\n").unwrap();
    let engine = SearchEngine::default();
    let q = |pattern: &str| SearchQuery {
        pattern: pattern.into(),
        path: Some("same.c".into()),
        literal: true,
        files_only: true,
        limit: Some(1),
        ..SearchQuery::default()
    };
    let result = engine.search(root.path(), &q("needle")).unwrap();
    assert_eq!(result.text, "same.c (2)");
    assert_eq!(result.match_count, 1);
    assert!(!result.truncated);
    let missed = engine.search(root.path(), &q("not found")).unwrap();
    assert_eq!(missed.text, "No matches found");
    assert_eq!(missed.match_count, 0);
}

#[test]
fn files_only_does_not_count_synthetic_eof_as_a_line() {
    let root = tempdir().unwrap();
    fs::write(root.path().join("bom-only.c"), b"\xef\xbb\xbf").unwrap();
    fs::write(root.path().join("empty.c"), b"").unwrap();
    fs::write(root.path().join("nonempty.c"), b"not blank\r\n").unwrap();
    fs::write(root.path().join("one-blank.c"), b"not blank\r\n\r\n").unwrap();

    let engine = SearchEngine::default();
    for bypass_index in [false, true] {
        let query = SearchQuery {
            pattern: "(?R:^$)".into(),
            files_only: true,
            limit: Some(2),
            bypass_index,
            ..SearchQuery::default()
        };
        let out = engine.search(root.path(), &query).unwrap();
        assert_eq!(out.text, "one-blank.c (1)");
        assert_eq!(out.match_count, 1);
        assert!(!out.truncated);
    }
}
