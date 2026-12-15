use enpin_core::encoding::encode_strict;
use enpin_core::search::{SearchEngine, SearchQuery};
use std::fs;
use tempfile::tempdir;

#[test]
fn adaptive_cold_scan_escalates_sparse_mixed_and_skips_probed_without_duplicates() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    // First 20 files (sorted early) do not match; later files include both UTF-8 and GBK hits.
    for i in 0..20 {
        fs::write(root.join(format!("a_{i:02}.c")), format!("int clean_{i} = {i};\n")).unwrap();
    }
    fs::write(
        root.join("m_utf8.c"),
        "// 电机转速 target_hit_token\nint ok = 1;\n",
    )
    .unwrap();
    fs::write(
        root.join("z_gbk.c"),
        encode_strict("// 传感器 电机转速 target_hit_token\r\n", "GBK", false).unwrap(),
    )
    .unwrap();

    let engine = SearchEngine::new(64 * 1024 * 1024, 4);
    let q_bypass = SearchQuery {
        pattern: "电机转速".into(),
        literal: true,
        limit: Some(4),
        bypass_index: true,
        ..Default::default()
    };
    let out_byp = engine.search(root, &q_bypass).unwrap();
    assert_eq!(out_byp.match_count, 2);
    assert!(!out_byp.truncated);
    assert_eq!(out_byp.stats.candidates_checked, 22);
    assert!(out_byp.text.contains("m_utf8.c:1:"));
    assert!(out_byp.text.contains("z_gbk.c:1:"));

    let out_idx = engine
        .search(
            root,
            &SearchQuery {
                bypass_index: false,
                ..q_bypass
            },
        )
        .unwrap();
    assert_eq!(out_idx.text, out_byp.text);
    assert_eq!(out_idx.match_count, 2);
}

#[test]
fn adaptive_cold_scan_preserves_partial_prefix_hits_without_double_counting() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    // First file matches once (< limit=4), next 12 files miss, last file is GBK and matches twice.
    fs::write(root.join("000_first.c"), "int HIT_TOKEN = 1;\n").unwrap();
    for i in 1..=12 {
        fs::write(root.join(format!("001_miss_{i:02}.c")), "int nope = 0;\n").unwrap();
    }
    fs::write(
        root.join("099_last_gbk.c"),
        encode_strict("// 中文 HIT_TOKEN a\r\n// 中文 HIT_TOKEN b\r\n", "GBK", false).unwrap(),
    )
    .unwrap();

    let engine = SearchEngine::new(64 * 1024 * 1024, 4);
    let out = engine
        .search(
            root,
            &SearchQuery {
                pattern: "HIT_TOKEN".into(),
                literal: true,
                limit: Some(4),
                bypass_index: true,
                ..Default::default()
            },
        )
        .unwrap();

    assert_eq!(out.match_count, 3);
    assert!(!out.truncated);
    assert_eq!(out.stats.candidates_checked, 14);
    assert_eq!(out.text.matches("000_first.c:1:").count(), 1);
    assert_eq!(out.text.matches("099_last_gbk.c:").count(), 2);
}

#[test]
fn adaptive_cold_scan_dense_hits_stop_early_in_serial_prefix() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for i in 0..40 {
        fs::write(root.join(format!("dense_{i:02}.ts")), format!("export const DENSE_HIT = {i};\n")).unwrap();
    }

    let engine = SearchEngine::new(64 * 1024 * 1024, 4);
    let out = engine
        .search(
            root,
            &SearchQuery {
                pattern: "DENSE_HIT".into(),
                literal: true,
                limit: Some(4),
                bypass_index: true,
                ..Default::default()
            },
        )
        .unwrap();

    assert_eq!(out.match_count, 4);
    assert!(out.truncated);
    assert_eq!(out.stats.candidates_checked, 4);
}

#[test]
fn adaptive_cold_scan_files_only_and_glob_prefix_escalation_keep_exact_truncation() {
    let dir = tempdir().unwrap();
    let root = dir.path();

    // 40 non-matching .txt files before .c files ensure glob-skipping still escalates.
    for i in 0..40 {
        fs::write(root.join(format!("00_skip_{i:02}.txt")), "NEEDLE_FO\n").unwrap();
    }
    fs::write(root.join("10_hit_a.c"), "NEEDLE_FO\nNEEDLE_FO\n").unwrap();
    for i in 0..10 {
        fs::write(root.join(format!("20_miss_{i:02}.c")), "other\n").unwrap();
    }
    fs::write(root.join("90_hit_b.c"), "NEEDLE_FO\n").unwrap();
    fs::write(root.join("91_hit_c.c"), "NEEDLE_FO\n").unwrap();

    let engine = SearchEngine::new(64 * 1024 * 1024, 4);

    // limit=2 with 3 matching .c files must escalate and report truncated=true
    let trunc = engine
        .search(
            root,
            &SearchQuery {
                pattern: "NEEDLE_FO".into(),
                literal: true,
                glob: Some("*.c".into()),
                files_only: true,
                limit: Some(2),
                bypass_index: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(trunc.match_count, 2);
    assert!(trunc.truncated);
    assert!(trunc.match_limit_reached);

    // limit=3 with 3 matching .c files must report truncated=false
    let exact = engine
        .search(
            root,
            &SearchQuery {
                pattern: "NEEDLE_FO".into(),
                literal: true,
                glob: Some("*.c".into()),
                files_only: true,
                limit: Some(3),
                bypass_index: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(exact.match_count, 3);
    assert!(!exact.truncated);
    assert_eq!(exact.stats.candidates_checked, 13);
    assert_eq!(exact.text, "10_hit_a.c (2)\n90_hit_b.c (1)\n91_hit_c.c (1)");
}
