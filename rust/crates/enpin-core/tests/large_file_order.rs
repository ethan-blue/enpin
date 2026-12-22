// Tracked > 2 MiB files must merge with indexed candidates in relative-path order so `limit`
// truncation selects the same files as an indexed bypass scan.
use enpin_core::search::{SearchEngine, SearchQuery};
use std::fs;
use tempfile::tempdir;

fn large_file(tail: &[u8]) -> Vec<u8> {
    let mut bytes = b"// filler text\r\n".repeat(140_000);
    bytes.extend_from_slice(tail);
    assert!(bytes.len() > 2 * 1024 * 1024);
    bytes
}

/// Relative path of every result row (`rel:line: text` or `rel (n)`), ignoring the limit notice.
fn file_rows(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('['))
        .map(|l| match (l.find(':'), l.find(" (")) {
            (Some(c), Some(f)) => &l[..c.min(f)],
            (Some(c), None) => &l[..c],
            (None, Some(f)) => &l[..f],
            (None, None) => l,
        })
        .map(str::to_string)
        .collect()
}

fn assert_parity(engine: &SearchEngine, dir: &std::path::Path, path: Option<&str>) {
    for files_only in [false, true] {
        for limit in [1usize, 2, 3] {
            let expected: &[&str] = match limit {
                1 => &["a_large.c"],
                2 => &["a_large.c", "m_mid.c"],
                _ => &["a_large.c", "m_mid.c", "z_large.c"],
            };
            let mut texts = Vec::new();
            for bypass_index in [false, true] {
                let query = SearchQuery {
                    pattern: "needle".into(),
                    path: path.map(std::path::PathBuf::from),
                    literal: true,
                    files_only,
                    limit: Some(limit),
                    bypass_index,
                    ..SearchQuery::default()
                };
                let out = engine.search(dir, &query).unwrap();
                assert_eq!(
                    out.match_count, limit,
                    "files_only={files_only} limit={limit} bypass={bypass_index}"
                );
                assert_eq!(
                    file_rows(&out.text),
                    expected,
                    "files_only={files_only} limit={limit} bypass={bypass_index}"
                );
                if limit < 3 {
                    assert!(
                        out.match_limit_reached,
                        "files_only={files_only} limit={limit} bypass={bypass_index}"
                    );
                }
                texts.push((out.text, out.truncated, out.match_limit_reached));
            }
            assert_eq!(
                texts[0], texts[1],
                "indexed and bypass output must agree (files_only={files_only} limit={limit})"
            );
        }
    }
}

#[test]
fn large_files_merge_into_path_order_for_limit_truncation() {
    let root = tempdir().unwrap();
    let dir = root.path();
    fs::write(dir.join("a_large.c"), large_file(b"// needle A\r\n")).unwrap();
    fs::write(dir.join("m_mid.c"), b"needle M\n").unwrap();
    fs::write(dir.join("z_large.c"), large_file(b"// needle Z\r\n")).unwrap();

    let engine = SearchEngine::new(64 * 1024 * 1024, 1);
    assert_parity(&engine, dir, None);
}

#[test]
fn scoped_search_merges_large_files_in_path_order_under_a_workspace_index() {
    let root = tempdir().unwrap();
    let dir = root.path();
    // A workspace-level marker makes the index root the parent while the search scope is `sub`.
    fs::write(dir.join(".enpin.json"), b"{\"sourceEncoding\":\"UTF-8\"}\n").unwrap();
    fs::write(dir.join("root_noise.c"), b"needle at root\n").unwrap();
    let sub = dir.join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("a_large.c"), large_file(b"// needle A\r\n")).unwrap();
    fs::write(sub.join("m_mid.c"), b"needle M\n").unwrap();
    fs::write(sub.join("z_large.c"), large_file(b"// needle Z\r\n")).unwrap();

    let engine = SearchEngine::new(64 * 1024 * 1024, 1);
    assert_parity(&engine, dir, Some("sub"));
    // Files outside the scope never leak into the scoped result.
    for bypass_index in [false, true] {
        let out = engine
            .search(
                dir,
                &SearchQuery {
                    pattern: "needle".into(),
                    path: Some(std::path::PathBuf::from("sub")),
                    literal: true,
                    files_only: true,
                    bypass_index,
                    ..SearchQuery::default()
                },
            )
            .unwrap();
        assert_eq!(
            file_rows(&out.text),
            ["a_large.c", "m_mid.c", "z_large.c"],
            "bypass={bypass_index}"
        );
    }
}
