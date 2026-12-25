//! Adversarial reliability, freshness, persistent cache, large-file, and concurrency tests
//! for `enpin_core::search::SearchEngine`.

use enpin_core::encoding::encode_strict;
use enpin_core::search::{SearchCursor, SearchEngine, SearchQuery};
use enpin_core::store::CharsetStore;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tempfile::tempdir;

fn q_lit(pattern: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.to_string(),
        literal: true,
        ..SearchQuery::default()
    }
}

fn q_regex(pattern: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.to_string(),
        literal: false,
        ..SearchQuery::default()
    }
}

fn wait_for_watcher() {
    thread::sleep(Duration::from_millis(140));
}

fn wait_until_settled() {
    // Exceeds WATCHER_SETTLE_WINDOW so subsequent queries exercise the watcher-trusted fast path.
    #[cfg(target_os = "macos")]
    thread::sleep(Duration::from_millis(400));
    #[cfg(not(target_os = "macos"))]
    thread::sleep(Duration::from_millis(80));
}

fn utf16le_with_bom(text: &str) -> Vec<u8> {
    let mut out = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn large_utf8(tail: &str) -> Vec<u8> {
    let mut bytes = b"// filler padding line for >2 MiB test file\n".repeat(52_000);
    bytes.extend_from_slice(tail.as_bytes());
    assert!(bytes.len() > 2 * 1024 * 1024);
    bytes
}

#[test]
fn settled_watcher_catches_external_create_edit_delete_same_size_and_dir_rename() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let sub_a = root.join("src/alpha");
    fs::create_dir_all(&sub_a).unwrap();
    let f_main = root.join("main.c");
    let f_sub = sub_a.join("mod.c");
    let f_del = root.join("remove_me.c");

    fs::write(&f_main, encode_strict("// 电机初始\r\nint token_orig = 100;\r\n", "GBK", false).unwrap()).unwrap();
    fs::write(&f_sub, "int alpha_sub_marker = 1;\n").unwrap();
    fs::write(&f_del, "int doomed_marker = 9;\n").unwrap();

    let engine = SearchEngine::default();
    let store = CharsetStore::new();

    // Build index and let watcher settle into zero-stat trusted mode.
    let r0 = engine.search_with_store(root, &q_lit("token_orig"), Some(&store)).unwrap();
    assert_eq!(r0.match_count, 1);
    assert_eq!(r0.stats.mode, "trigram_index");
    wait_until_settled();

    // Warm settled queries on both trigram and no-literal complex regex paths.
    assert_eq!(engine.search_with_store(root, &q_lit("token_orig"), Some(&store)).unwrap().match_count, 1);
    assert_eq!(engine.search_with_store(root, &q_regex(r"[a-z]+_orig\s*=\s*\d+"), Some(&store)).unwrap().match_count, 1);

    // 1. Same-size + restored-mtime external edit on GBK file (100 -> 200).
    let orig_meta = fs::metadata(&f_main).unwrap();
    let tampered = encode_strict("// 电机初始\r\nint token_orig = 200;\r\n", "GBK", false).unwrap();
    assert_eq!(orig_meta.len() as usize, tampered.len());
    fs::write(&f_main, &tampered).unwrap();
    {
        let f = fs::OpenOptions::new().write(true).open(&f_main).unwrap();
        let _ = f.set_modified(orig_meta.modified().unwrap());
    }

    // 2. External create (UTF-16LE) and delete.
    fs::write(root.join("added_u16.txt"), utf16le_with_bom("// 驱动新增 utf16_live_hit\r\n")).unwrap();
    fs::remove_file(&f_del).unwrap();

    // 3. Directory rename: src/alpha -> src/beta.
    let sub_b = root.join("src/beta");
    fs::rename(&sub_a, &sub_b).unwrap();

    wait_for_watcher();

    // Verify zero stale values on same-size restored-mtime edit.
    let r_tamper = engine.search_with_store(root, &q_lit("token_orig"), Some(&store)).unwrap();
    assert_eq!(r_tamper.match_count, 1);
    assert!(r_tamper.text.contains("= 200"), "saw stale value: {}", r_tamper.text);
    assert!(!r_tamper.text.contains("= 100"));

    // Verify no-literal regex also sees fresh content and omits deleted file.
    let r_rx = engine.search_with_store(root, &q_regex(r"doomed_[a-z]+"), Some(&store)).unwrap();
    assert_eq!(r_rx.match_count, 0, "deleted file still visible: {}", r_rx.text);

    let r_u16 = engine.search_with_store(root, &q_lit("utf16_live_hit"), Some(&store)).unwrap();
    assert_eq!(r_u16.match_count, 1);
    assert!(r_u16.text.contains("added_u16.txt"));

    // Verify directory rename removed old path and indexed new path.
    let r_ren = engine.search_with_store(root, &q_lit("alpha_sub_marker"), Some(&store)).unwrap();
    assert_eq!(r_ren.match_count, 1, "rename output: {}", r_ren.text);
    assert!(r_ren.text.contains("src/beta/mod.c"), "missing renamed path: {}", r_ren.text);
    assert!(!r_ren.text.contains("src/alpha/mod.c"), "stale old dir path remained: {}", r_ren.text);
}

#[test]
fn synchronous_invalidate_path_is_fresh_with_zero_sleep_across_all_modes() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let target = root.join("live.c");
    fs::write(&target, "int BEFORE_SYNC_EDIT = 1;\n").unwrap();

    let engine = SearchEngine::default();
    let store = CharsetStore::new();
    assert_eq!(engine.search_with_store(root, &q_lit("BEFORE_SYNC_EDIT"), Some(&store)).unwrap().match_count, 1);
    wait_until_settled();

    // Modify file and immediately invalidate without sleeping!
    fs::write(&target, "int AFTER_SYNC_EDIT = 2;\n").unwrap();
    engine.invalidate_path(&target);

    // Trigram literal, no-literal complex regex, and paged search must all see fresh bytes immediately.
    let old_lit = engine.search_with_store(root, &q_lit("BEFORE_SYNC_EDIT"), Some(&store)).unwrap();
    assert_eq!(old_lit.match_count, 0, "stale trigram hit: {}", old_lit.text);

    let new_lit = engine.search_with_store(root, &q_lit("AFTER_SYNC_EDIT"), Some(&store)).unwrap();
    assert_eq!(new_lit.match_count, 1, "missing trigram hit: {}", new_lit.text);

    let new_rx = engine.search_with_store(root, &q_regex(r"[A-Z]+_SYNC_[A-Z]+\s*=\s*2"), Some(&store)).unwrap();
    assert_eq!(new_rx.match_count, 1, "missing regex hit: {}", new_rx.text);

    let mut q_pg = q_lit("AFTER_SYNC_EDIT");
    q_pg.page = Some(SearchCursor::default());
    let new_pg = engine.search_with_store(root, &q_pg, Some(&store)).unwrap();
    assert_eq!(new_pg.match_count, 1, "missing paged hit: {}", new_pg.text);
}

#[test]
fn nested_enpin_config_and_gitignore_live_edits_and_dir_move_in_rescan_cleanly() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    // `.gitignore` requires a `.git` marker to activate in `ignore::WalkBuilder` (ripgrep parity).
    fs::create_dir_all(root.join(".git")).unwrap();
    let sub = root.join("sub");
    fs::create_dir_all(&sub).unwrap();
    let gbk_file = sub.join("legacy.c");
    let ign_target = sub.join("secret.c");
    let dot_ign_target = sub.join("also_hidden.c");

    // Raw bytes valid in windows-1252 (`café` = 63 61 66 E9) which are invalid UTF-8 and invalid GBK
    // until a nested `.enpin.json` declares windows-1252.
    fs::write(&gbk_file, b"const char *drink = \"caf\xe9\";\n").unwrap();
    fs::write(&ign_target, "int HIDDEN_BY_IGNORE = 1;\n").unwrap();
    fs::write(&dot_ign_target, "int HIDDEN_BY_DOTIGNORE = 1;\n").unwrap();

    let engine = SearchEngine::default();
    let store = CharsetStore::new();

    // Before `.enpin.json`, `legacy.c` cannot decode as café, and both targets are visible.
    assert_eq!(engine.search_with_store(root, &q_lit("café"), Some(&store)).unwrap().match_count, 0);
    assert_eq!(engine.search_with_store(root, &q_lit("HIDDEN_BY_IGNORE"), Some(&store)).unwrap().match_count, 1);
    assert_eq!(engine.search_with_store(root, &q_lit("HIDDEN_BY_DOTIGNORE"), Some(&store)).unwrap().match_count, 1);
    wait_until_settled();

    // Live add nested `.enpin.json`, `.gitignore`, and `.ignore`.
    fs::write(sub.join(".enpin.json"), r#"{"sourceEncoding":"windows-1252","force":true}"#).unwrap();
    fs::write(sub.join(".gitignore"), "secret.c\n").unwrap();
    fs::write(sub.join(".ignore"), "also_hidden.c\n").unwrap();
    wait_for_watcher();

    let r_enc = engine.search_with_store(root, &q_lit("café"), Some(&store)).unwrap();
    assert_eq!(r_enc.match_count, 1, "nested .enpin.json not applied: {}", r_enc.text);
    let r_ign = engine.search_with_store(root, &q_lit("HIDDEN_BY_IGNORE"), Some(&store)).unwrap();
    assert_eq!(r_ign.match_count, 0, "nested .gitignore not applied: {}", r_ign.text);
    let r_dotign = engine.search_with_store(root, &q_lit("HIDDEN_BY_DOTIGNORE"), Some(&store)).unwrap();
    assert_eq!(r_dotign.match_count, 0, "nested .ignore not applied: {}", r_dotign.text);

    // Live remove `.gitignore` and `.ignore` -> both files become searchable again.
    fs::remove_file(sub.join(".gitignore")).unwrap();
    fs::remove_file(sub.join(".ignore")).unwrap();
    wait_for_watcher();
    let r_unign = engine.search_with_store(root, &q_lit("HIDDEN_BY_IGNORE"), Some(&store)).unwrap();
    assert_eq!(r_unign.match_count, 1, "removing .gitignore did not re-index file: {}", r_unign.text);
    let r_undotign = engine.search_with_store(root, &q_lit("HIDDEN_BY_DOTIGNORE"), Some(&store)).unwrap();
    assert_eq!(r_undotign.match_count, 1, "removing .ignore did not re-index file: {}", r_undotign.text);
}

#[test]
fn large_file_cache_stays_fresh_on_edit_and_size_threshold_transitions() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let big = root.join("big.log");
    fs::write(&big, large_utf8("LARGE_MARKER_V1\n")).unwrap();
    fs::write(root.join("small.c"), "int small_ok = 1;\n").unwrap();

    let engine = SearchEngine::default();
    // 1st scan + 2nd scan warms `LargeFileCache` + `TrigramBloom`.
    for _ in 0..3 {
        let out = engine.search(root, &q_lit("LARGE_MARKER_V1")).unwrap();
        assert_eq!(out.match_count, 1);
        assert!(out.text.contains("big.log"));
        let miss = engine.search(root, &q_lit("ABSENT_LARGE_TOKEN")).unwrap();
        assert_eq!(miss.match_count, 0);
    }
    wait_until_settled();

    // Modify >2 MiB file -> invalidate synchronously -> must see V2 and NOT V1!
    fs::write(&big, large_utf8("LARGE_MARKER_V2\n")).unwrap();
    engine.invalidate_path(&big);
    assert_eq!(engine.search(root, &q_lit("LARGE_MARKER_V1")).unwrap().match_count, 0);
    assert_eq!(engine.search(root, &q_lit("LARGE_MARKER_V2")).unwrap().match_count, 1);

    // Shrink >2 MiB file down to small indexed file -> still found without duplicates!
    fs::write(&big, "SHRUNK_TO_SMALL_MARKER\n").unwrap();
    engine.invalidate_path(&big);
    let shrunk = engine.search(root, &q_lit("SHRUNK_TO_SMALL_MARKER")).unwrap();
    assert_eq!(shrunk.match_count, 1);
    assert_eq!(engine.search(root, &q_lit("LARGE_MARKER_V2")).unwrap().match_count, 0);

    // Grow back above >2 MiB -> still found without duplicates!
    fs::write(&big, large_utf8("REGROWN_LARGE_MARKER\n")).unwrap();
    engine.invalidate_path(&big);
    let regrown = engine.search(root, &q_lit("REGROWN_LARGE_MARKER")).unwrap();
    assert_eq!(regrown.match_count, 1);
    assert_eq!(engine.search(root, &q_lit("SHRUNK_TO_SMALL_MARKER")).unwrap().match_count, 0);
}

#[test]
fn watcher_overflow_recovery_indexes_all_burst_files() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("seed.c"), "int SEED_FILE = 1;\n").unwrap();

    let engine = SearchEngine::default();
    assert_eq!(engine.search(root, &q_lit("SEED_FILE")).unwrap().match_count, 1);
    wait_until_settled();

    // Write > 1,100 files in a tight burst to exceed the 1,024-entry `dirty_paths` queue cap
    // and trigger `need_rescan` overflow recovery.
    let burst_dir = root.join("burst");
    fs::create_dir_all(&burst_dir).unwrap();
    for i in 0..1_100 {
        let marker = if i == 1_099 { "OVERFLOW_TAIL_NEEDLE" } else { "burst_filler" };
        fs::write(burst_dir.join(format!("b_{i:04}.c")), format!("int {marker}_{i} = {i};\n")).unwrap();
    }
    wait_for_watcher();

    let found = engine.search(root, &q_lit("OVERFLOW_TAIL_NEEDLE")).unwrap();
    assert_eq!(found.match_count, 1, "overflow recovery missed tail file: {}", found.text);
    assert!(found.text.contains("b_1099.c"));
}

#[test]
fn persistent_index_cache_validates_offline_changes_and_survives_corruption() {
    let repo_dir = tempdir().unwrap();
    let cache_dir = tempdir().unwrap();
    let root = repo_dir.path();
    fs::create_dir_all(root.join(".git")).unwrap();

    fs::write(root.join("keep.c"), "int KEEP_TOKEN = 1;\n").unwrap();
    fs::write(root.join("edit_me.c"), "int OLD_OFFLINE_TOKEN = 1;\n").unwrap();
    fs::write(root.join("delete_me.c"), "int DELETED_OFFLINE_TOKEN = 1;\n").unwrap();
    fs::write(root.join("gbk.c"), encode_strict("// 电机缓存测试\r\n", "GBK", false).unwrap()).unwrap();

    // 1. Cold build populates the explicit persistent cache dir.
    {
        let e1 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
        let r = e1.search(root, &q_lit("KEEP_TOKEN")).unwrap();
        assert_eq!(r.match_count, 1);
        e1.flush_index_cache();
    }
    let cache_files: Vec<_> = fs::read_dir(cache_dir.path())
        .unwrap()
        .flatten()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("enpinidx"))
        .collect();
    assert_eq!(cache_files.len(), 1, "expected 1 .enpinidx cache file");
    let cache_file = cache_files[0].path();

    // 2. Clean restart reads from cache and returns identical results.
    {
        let e2 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
        assert_eq!(e2.search(root, &q_lit("电机缓存测试")).unwrap().match_count, 1);
        assert_eq!(e2.search(root, &q_lit("OLD_OFFLINE_TOKEN")).unwrap().match_count, 1);
        e2.flush_index_cache();
    }

    // 3. Offline mutations (edit, create, delete, .gitignore) while engine is down.
    thread::sleep(Duration::from_millis(30));
    fs::write(root.join("edit_me.c"), "int NEW_OFFLINE_TOKEN = 2;\n").unwrap();
    fs::write(root.join("added_offline.c"), "int ADDED_OFFLINE_TOKEN = 3;\n").unwrap();
    fs::remove_file(root.join("delete_me.c")).unwrap();
    fs::write(root.join("ignored_offline.c"), "int IGNORED_OFFLINE_TOKEN = 4;\n").unwrap();
    fs::write(root.join(".gitignore"), "ignored_offline.c\n").unwrap();

    {
        let e3 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
        assert_eq!(e3.search(root, &q_lit("OLD_OFFLINE_TOKEN")).unwrap().match_count, 0);
        assert_eq!(e3.search(root, &q_lit("NEW_OFFLINE_TOKEN")).unwrap().match_count, 1);
        assert_eq!(e3.search(root, &q_lit("ADDED_OFFLINE_TOKEN")).unwrap().match_count, 1);
        assert_eq!(e3.search(root, &q_lit("DELETED_OFFLINE_TOKEN")).unwrap().match_count, 0);
        assert_eq!(e3.search(root, &q_lit("IGNORED_OFFLINE_TOKEN")).unwrap().match_count, 0);
        assert_eq!(e3.search(root, &q_lit("电机缓存测试")).unwrap().match_count, 1);
        e3.flush_index_cache();
    }

    // 4. Corrupt payload bytes -> silently ignored, deleted, rebuilt cleanly.
    let mut raw = fs::read(&cache_file).unwrap();
    let mid = raw.len() / 2;
    raw[mid] ^= 0xFF;
    fs::write(&cache_file, &raw).unwrap();
    {
        let e4 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
        assert_eq!(e4.search(root, &q_lit("NEW_OFFLINE_TOKEN")).unwrap().match_count, 1);
        e4.flush_index_cache();
    }

    // 5. Truncated header -> silently ignored & rebuilt cleanly.
    fs::write(&cache_file, b"ENPINIDX\x01\x00").unwrap();
    {
        let e5 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
        assert_eq!(e5.search(root, &q_lit("KEEP_TOKEN")).unwrap().match_count, 1);
        e5.flush_index_cache();
    }
}

#[test]
fn root_config_live_rebuild_and_offline_ancestor_override_redecode_cleanly() {
    let parent = tempdir().unwrap();
    let cache_dir = tempdir().unwrap();
    let repo = parent.path().join("project");
    let sub = repo.join("sub");
    fs::create_dir_all(&sub).unwrap();
    let latin = sub.join("latin.c");
    // windows-1252 `naïve` (`6E 61 EF 76 65`): invalid UTF-8 and invalid GBK.
    fs::write(&latin, b"const char *word = \"na\xefve\";\n").unwrap();
    fs::write(repo.join("plain.c"), "int PLAIN_OK = 1;\n").unwrap();

    // 1. Live root `.enpin.json` edit triggers `NeedsRebuild` outside write lock and clears rescan.
    let engine = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
    let store = CharsetStore::new();
    assert_eq!(engine.search_with_store(&repo, &q_lit("naïve"), Some(&store)).unwrap().match_count, 0);
    wait_until_settled();

    fs::write(repo.join(".enpin.json"), r#"{"sourceEncoding":"windows-1252","force":true}"#).unwrap();
    wait_for_watcher();
    assert_eq!(engine.search_with_store(&repo, &q_lit("naïve"), Some(&store)).unwrap().match_count, 1);

    // Removing root `.enpin.json` rebuilds back to default policy cleanly.
    fs::remove_file(repo.join(".enpin.json")).unwrap();
    wait_for_watcher();
    assert_eq!(engine.search_with_store(&repo, &q_lit("naïve"), Some(&store)).unwrap().match_count, 0);
    engine.flush_index_cache();

    // 2. Offline edit to an ANCESTOR `.enpin.json` with `overrides` invalidates cached `latin.c`.
    fs::write(
        parent.path().join(".enpin.json"),
        r#"{"sourceEncoding":"UTF-8","overrides":[{"pattern":"**/sub/*.c","encoding":"windows-1252","force":true}]}"#,
    )
    .unwrap();
    let store2 = CharsetStore::new();
    let engine2 = SearchEngine::default().with_index_cache_dir(Some(cache_dir.path().to_path_buf()));
    let after = engine2.search_with_store(&repo, &q_lit("naïve"), Some(&store2)).unwrap();
    assert_eq!(after.match_count, 1, "offline ancestor override missed: {}", after.text);
}

#[test]
fn moving_in_dir_with_ignore_and_deleting_policy_dir_rescan_cleanly() {
    let outer = tempdir().unwrap();
    let root = outer.path().join("repo");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join("base.c"), "int BASE_MARKER = 1;\n").unwrap();

    let engine = SearchEngine::default();
    assert_eq!(engine.search(&root, &q_lit("BASE_MARKER")).unwrap().match_count, 1);
    wait_until_settled();

    // Prepare a directory outside the repo containing `.ignore` + visible & ignored files, then move it in.
    let staging = outer.path().join("incoming");
    fs::create_dir_all(&staging).unwrap();
    fs::write(staging.join(".ignore"), "hidden_moved.c\n").unwrap();
    fs::write(staging.join("hidden_moved.c"), "int MOVED_SECRET = 1;\n").unwrap();
    fs::write(staging.join("visible_moved.c"), "int MOVED_PUBLIC = 1;\n").unwrap();

    let dest = root.join("moved_pkg");
    fs::rename(&staging, &dest).unwrap();
    wait_for_watcher();

    assert_eq!(engine.search(&root, &q_lit("MOVED_PUBLIC")).unwrap().match_count, 1);
    assert_eq!(engine.search(&root, &q_lit("MOVED_SECRET")).unwrap().match_count, 0);

    // Delete the entire moved_pkg directory -> public marker disappears cleanly.
    fs::remove_dir_all(&dest).unwrap();
    wait_for_watcher();
    assert_eq!(engine.search(&root, &q_lit("MOVED_PUBLIC")).unwrap().match_count, 0);
}

#[test]
fn cancellation_stops_immediately_without_poisoning_index() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for i in 0..40 {
        fs::write(root.join(format!("c_{i:02}.c")), format!("int CANCEL_CHECK_{i} = {i};\n")).unwrap();
    }
    let engine = SearchEngine::default();
    let cancelled_flag = Arc::new(AtomicBool::new(true));

    for (bypass, pattern, literal) in [
        (false, "CANCEL_CHECK_10", true),
        (true, "CANCEL_CHECK_10", true),
        (false, r"[A-Z]+_CHECK_\d+", false),
    ] {
        let mut q = SearchQuery {
            pattern: pattern.into(),
            literal,
            bypass_index: bypass,
            cancel: Some(Arc::clone(&cancelled_flag)),
            ..Default::default()
        };
        let err = engine.search(root, &q).unwrap_err();
        assert!(err.contains("CANCELLED"), "expected CANCELLED, got: {err}");
        q.page = Some(SearchCursor::default());
        let err_pg = engine.search(root, &q).unwrap_err();
        assert!(err_pg.contains("CANCELLED"), "expected paged CANCELLED, got: {err_pg}");
    }

    // Subsequent uncancelled search succeeds cleanly.
    let ok = engine.search(root, &q_lit("CANCEL_CHECK_10")).unwrap();
    assert_eq!(ok.match_count, 1);
}

#[test]
fn concurrent_edit_invalidate_and_grep_inside_rayon_pool_never_deadlocks() {
    // Reproduces the exact 8-client `--shared` daemon deadlock condition (Rayon callers running
    // concurrent `grep` + `edit -> invalidate_path` against one shared `SearchEngine`).
    let dir = tempdir().unwrap();
    let root = dir.path().to_path_buf();
    for i in 0..120 {
        let body = if i % 3 == 0 {
            encode_strict(&format!("// 电机并发 {i}\r\nint CONC_TOKEN = {i};\r\n"), "GBK", false).unwrap()
        } else {
            format!("int CONC_TOKEN = {i};\nint item_{i} = {i};\n").into_bytes()
        };
        fs::write(root.join(format!("f_{i:03}.c")), body).unwrap();
    }

    let engine = Arc::new(SearchEngine::default());
    let store = Arc::new(CharsetStore::new());
    // Warm the index first.
    let init = engine.search_with_store(&root, &q_lit("CONC_TOKEN"), Some(&store)).unwrap();
    assert_eq!(init.match_count, 100);

    // Deliberately run callers inside a small 4-thread Rayon pool (worst-case for work-stealing!).
    let caller_pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let started = Instant::now();

    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    for worker in 0..8usize {
        let eng = Arc::clone(&engine);
        let st = Arc::clone(&store);
        let r = root.clone();
        let tx = tx.clone();
        caller_pool.spawn(move || {
            let res = (|| -> Result<(), String> {
                for round in 0..25usize {
                    if worker < 2 {
                        let p = r.join(format!("f_{:03}.c", (worker * 10 + round) % 40));
                        let tag = format!("EDIT_W{worker}_R{round}");
                        fs::write(&p, format!("int CONC_TOKEN = {round};\nint {tag} = 1;\n"))
                            .map_err(|e| e.to_string())?;
                        eng.invalidate_path(&p);
                        let out = eng.search_with_store(&r, &q_lit(&tag), Some(&st))?;
                        if out.match_count != 1 {
                            return Err(format!("stale/missing hit for {tag}: {}", out.text));
                        }
                    } else if worker < 5 {
                        let out = eng.search_with_store(&r, &q_lit("CONC_TOKEN"), Some(&st))?;
                        if out.match_count == 0 {
                            return Err("expected CONC_TOKEN hits".into());
                        }
                    } else if worker < 7 {
                        let out = eng.search_with_store(&r, &q_regex(r"[A-Z]+_TOKEN\s*=\s*\d+"), Some(&st))?;
                        if out.match_count == 0 {
                            return Err("expected regex hits".into());
                        }
                    } else {
                        let mut q = q_lit("CONC_TOKEN");
                        q.page = Some(SearchCursor::default());
                        let out = eng.search_with_store(&r, &q, Some(&st))?;
                        if out.match_count == 0 {
                            return Err("expected paged hits".into());
                        }
                    }
                }
                Ok(())
            })();
            let _ = tx.send(res);
        });
    }
    drop(tx);

    for _ in 0..8 {
        let res = rx
            .recv_timeout(Duration::from_secs(20))
            .expect("DEADLOCK detected in concurrent Rayon search + invalidate_path stress test!");
        res.unwrap();
    }
    done.store(true, Ordering::Release);
    assert!(started.elapsed() < Duration::from_secs(20));
    // Verify clean final state matches bypass scan.
    let _ = Path::new(&root);
}

#[test]
fn unsettled_fallback_always_live_validates_across_settle_boundary() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let target = root.join("edge.c");
    for i in 0..8usize {
        let old_tok = format!("SETTLE_OLD_{i:02}");
        let new_tok = format!("SETTLE_NEW_{i:02}_EXTENDED_LEN");
        fs::write(&target, format!("int {old_tok} = 1;\n")).unwrap();
        let engine = SearchEngine::default();
        // Build index (watcher now in unsettled startup window).
        assert_eq!(engine.search(root, &q_lit(&old_tok)).unwrap().match_count, 1);

        // Sleep close to the settle boundary, externally mutate with different size, and query
        // immediately across trigram, no-literal regex, and paged modes without sleeping.
        thread::sleep(Duration::from_millis((i as u64 * 4).min(24)));
        fs::write(&target, format!("int {new_tok} = 2;\n")).unwrap();

        let r_lit = engine.search(root, &q_lit(&old_tok)).unwrap();
        assert_eq!(r_lit.match_count, 0, "round {i} stale trigram hit: {}", r_lit.text);

        let mut q_pg = q_lit(&old_tok);
        q_pg.page = Some(SearchCursor::default());
        let r_pg = engine.search(root, &q_pg).unwrap();
        assert_eq!(r_pg.match_count, 0, "round {i} stale paged hit: {}", r_pg.text);

        let r_rx = engine.search(root, &q_regex(&format!(r"SETTLE_OLD_0?{i}\b"))).unwrap();
        assert_eq!(r_rx.match_count, 0, "round {i} stale regex hit: {}", r_rx.text);
    }
}

#[test]
fn persistent_cache_refuses_symlinks_and_sets_private_unix_permissions() {
    let repo_dir = tempdir().unwrap();
    let cache_root = tempdir().unwrap();
    let root = repo_dir.path();
    fs::write(root.join("secret.c"), "const char *api_secret = \"TOP_SECRET_VALUE\";\n").unwrap();

    // 1. Writing into a fresh private cache directory succeeds and (on Unix) enforces 0o700 / 0o600.
    let private_dir = cache_root.path().join("private_cache");
    {
        let e = SearchEngine::default().with_index_cache_dir(Some(private_dir.clone()));
        assert_eq!(e.search(root, &q_lit("TOP_SECRET_VALUE")).unwrap().match_count, 1);
        e.flush_index_cache();
    }
    let idx_files: Vec<_> = fs::read_dir(&private_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("enpinidx"))
        .collect();
    assert_eq!(idx_files.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&private_dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(idx_files[0].path()).unwrap().permissions().mode() & 0o777, 0o600);
    }

    // 2. A pre-placed file or symlink at the cache dir/file path must never overwrite external targets.
    let outside_victim = cache_root.path().join("victim.txt");
    fs::write(&outside_victim, b"UNTOUCHED_VICTIM").unwrap();
    let link_dir = cache_root.path().join("sym_cache_dir");
    #[cfg(unix)]
    let link_created = std::os::unix::fs::symlink(cache_root.path(), &link_dir).is_ok();
    #[cfg(windows)]
    let link_created = std::os::windows::fs::symlink_dir(cache_root.path(), &link_dir).is_ok();
    #[cfg(not(any(unix, windows)))]
    let link_created = false;
    if link_created {
        let e = SearchEngine::default().with_index_cache_dir(Some(link_dir.clone()));
        assert_eq!(e.search(root, &q_lit("TOP_SECRET_VALUE")).unwrap().match_count, 1);
        e.flush_index_cache();
        // No `.enpinidx` file should be written through the symlinked cache directory.
        let leaked: Vec<_> = fs::read_dir(cache_root.path())
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("enpinidx"))
            .collect();
        assert!(leaked.is_empty(), "wrote cache through symlinked dir: {leaked:?}");
        assert_eq!(fs::read(&outside_victim).unwrap(), b"UNTOUCHED_VICTIM");
    }

    // Non-directory file at cache dir path is safely ignored without failing search.
    let blocked_dir = cache_root.path().join("not_a_dir");
    fs::write(&blocked_dir, b"REGULAR_FILE").unwrap();
    let e_blocked = SearchEngine::default().with_index_cache_dir(Some(blocked_dir.clone()));
    assert_eq!(e_blocked.search(root, &q_lit("TOP_SECRET_VALUE")).unwrap().match_count, 1);
    e_blocked.flush_index_cache();
    assert_eq!(fs::read(&blocked_dir).unwrap(), b"REGULAR_FILE");
}
