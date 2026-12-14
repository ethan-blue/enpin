//! Comprehensive regression suite covering every correctness and concurrency counterexample
//! identified in the v0.2.0 architectural review.

use enpin_core::edit::{execute_apply_patch, execute_single_edit, ExactEdit};
use enpin_core::encoding::{encode_strict, LineEndingKind};
use enpin_core::lock::{cross_process_lock_root, validate_writable_path};
use enpin_core::search::{SearchEngine, SearchQuery};
use enpin_core::store::{atomic_replace_with_retries, CharsetStore};
use std::collections::HashMap;
use std::fs;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

#[test]
fn guarded_replacement_keeps_external_content_and_removes_the_temp_file() {
    let root = tempdir().unwrap();
    let file = root.path().join("current.c");
    fs::write(&file, b"external").unwrap();
    for previous in [None, Some(&b"original"[..])] {
        let err = atomic_replace_with_retries(&file, b"planned!", previous, None).unwrap_err();
        assert!(err.contains("STALE_PLAN"), "{err}");
        assert_eq!(fs::read(&file).unwrap(), b"external");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }
}

fn wait_for_watcher() {
    // Allow OS watcher (ReadDirectoryChangesW / inotify) to deliver queued filesystem events.
    thread::sleep(Duration::from_millis(120));
}

#[test]
fn watcher_index_detects_external_new_file_modified_hit_and_stale_regex() {
    let dir = tempdir().unwrap();
    let f1 = dir.path().join("a.c");
    fs::write(&f1, encode_strict("// 初始电机\r\nint old_symbol = 1;\r\n", "GBK", false).unwrap()).unwrap();

    let engine = SearchEngine::default();
    let store = CharsetStore::new();

    // Build hot index
    let r1 = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "old_symbol".into(),
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(r1.match_count, 1);
    assert_eq!(r1.stats.mode, "trigram_index");

    // 1. External modification removes old_symbol and adds brand_new_token
    fs::write(&f1, encode_strict("// 改后电机\r\nint brand_new_token = 2;\r\n", "GBK", false).unwrap()).unwrap();
    // 2. External new file created after index build
    let f2 = dir.path().join("b_new.c");
    fs::write(&f2, encode_strict("// 新增中文注释\r\nint external_added = 3;\r\n", "GBK", false).unwrap()).unwrap();
    wait_for_watcher();

    // Must find new literal in modified file
    let r2 = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "brand_new_token".into(),
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(r2.match_count, 1);
    assert!(r2.text.contains("a.c"));

    // Must find new literal in externally created file
    let r3 = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "external_added".into(),
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(r3.match_count, 1);
    assert!(r3.text.contains("b_new.c"));

    // Complex regex must NOT return stale removed hit
    let r4 = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: r"old_[a-z]+".into(),
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(r4.match_count, 0);
}

#[test]
fn search_covers_over_2mb_files_brace_globs_unicode_icase_and_limit_1_early_stop() {
    let dir = tempdir().unwrap();
    let f_first = dir.path().join("00_first.c");
    let f_second = dir.path().join("01_second.h");
    let f_third = dir.path().join("02_third.txt");
    let f_big = dir.path().join("99_large.c");

    fs::write(&f_first, "int MATCH_TOKEN = 1;\n// Äpfel\n").unwrap();
    fs::write(&f_second, "int MATCH_TOKEN = 2;\n").unwrap();
    fs::write(&f_third, "int MATCH_TOKEN = 3;\n").unwrap();

    // > 2 MiB file with a unique marker at the very tail
    let mut big = vec![b'x'; 2 * 1024 * 1024 + 4096];
    big.extend_from_slice(b"\nint BIG_TAIL_MARKER = 42;\n");
    fs::write(&f_big, &big).unwrap();

    let engine = SearchEngine::default();
    let store = CharsetStore::new();

    // 1. limit=1 with bypassIndex checks ONLY the first matching file and sets truncated=true!
    let lim1 = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "MATCH_TOKEN".into(),
                limit: Some(1),
                bypass_index: true,
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(lim1.match_count, 1);
    assert_eq!(lim1.stats.candidates_checked, 1);
    assert!(lim1.truncated);

    // 2. Brace glob `*.{c,h}` matches .c and .h, excludes .txt
    let brace = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "MATCH_TOKEN".into(),
                glob: Some("*.{c,h}".into()),
                bypass_index: true,
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(brace.match_count, 2);
    assert!(brace.text.contains("00_first.c"));
    assert!(brace.text.contains("01_second.h"));
    assert!(!brace.text.contains("02_third.txt"));

    // 3. Unicode ignore-case (`äpfel` matches `Äpfel`)
    let uni = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "äpfel".into(),
                ignore_case: true,
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(uni.match_count, 1);
    assert!(uni.text.contains("Äpfel"));

    // 4. > 2 MiB file is found on BOTH bypassIndex and hot indexed paths!
    let big_cold = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "BIG_TAIL_MARKER".into(),
                bypass_index: true,
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(big_cold.match_count, 1);
    assert!(big_cold.text.contains("99_large.c"));

    let big_hot = engine
        .search_with_store(
            dir.path(),
            &SearchQuery {
                pattern: "BIG_TAIL_MARKER".into(),
                bypass_index: false,
                ..Default::default()
            },
            Some(&store),
        )
        .unwrap();
    assert_eq!(big_hot.match_count, 1);
    assert!(big_hot.text.contains("99_large.c"));
}

#[test]
fn same_size_tamper_and_internal_edit_inspect_never_bypass_stale_protection() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("motor.c");
    let orig = encode_strict("// 电机A\r\nint x = 11;\r\n", "GBK", false).unwrap();
    fs::write(&target, &orig).unwrap();

    let store = CharsetStore::new();
    // Agent A reads v1
    let snap_a = store.read_snapshot(&target, Some("agent-a")).unwrap();
    assert_eq!(snap_a.encoding, "GBK");

    // External writer writes SAME-SIZE content (11 -> 22) and restores exact mtime!
    let orig_mtime = fs::metadata(&target).unwrap().modified().unwrap();
    let tampered = encode_strict("// 电机A\r\nint x = 22;\r\n", "GBK", false).unwrap();
    assert_eq!(orig.len(), tampered.len());
    fs::write(&target, &tampered).unwrap();
    let f = fs::OpenOptions::new().write(true).open(&target).unwrap();
    let _ = f.set_modified(orig_mtime);
    drop(f);

    // 1. Agent A write with old expectedVersion MUST fail even with same size + restored mtime!
    let w_err = store
        .write_file_safe(&target, "// 电机A\r\nint x = 33;\r\n", Some(&snap_a.sha1), Some("agent-a"), None, "write")
        .unwrap_err();
    assert!(w_err.contains("STALE_VERSION"), "unexpected err: {w_err}");

    // 2. Agent A edit WITHOUT expectedVersion (relying on callerId baseline) MUST fail (edit inspect must NOT refresh baseline!)
    let e_err = execute_single_edit(
        &store,
        &target,
        Some(&[ExactEdit {
            old_text: "int x = 22;".into(),
            new_text: "int x = 44;".into(),
        }]),
        None,
        None,
        None,
        None,
        Some("agent-a"),
    )
    .unwrap_err();
    assert!(e_err.contains("STALE_READ"), "unexpected err: {e_err}");
    // Tampered disk bytes remain intact
    assert_eq!(fs::read(&target).unwrap(), tampered);
}

#[test]
fn undo_refuses_external_conflict_and_preserves_journal_and_readonly_normalize_is_blocked() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("ctrl.c");
    fs::write(&target, encode_strict("int a = 1;\r\n", "GBK", false).unwrap()).unwrap();

    let store = CharsetStore::new();
    let out = store
        .write_file_safe(&target, "int a = 2;\r\n", None, None, None, "write")
        .unwrap();
    assert!(out.applied);

    // External modification after recorded write
    fs::write(&target, encode_strict("int a = 999;\r\n", "GBK", false).unwrap()).unwrap();

    // Undo MUST refuse with CONFLICT and NOT overwrite external content or consume journal!
    let err1 = store.undo_last(None, dir.path(), false).unwrap_err();
    assert!(err1.contains("CONFLICT"), "unexpected err: {err1}");
    assert_eq!(fs::read(&target).unwrap(), encode_strict("int a = 999;\r\n", "GBK", false).unwrap());

    // Calling undo again still finds the preserved journal entry (not "empty")!
    let err2 = store.undo_last(None, dir.path(), false).unwrap_err();
    assert!(err2.contains("CONFLICT"), "journal should still contain entry, got: {err2}");

    // Read-only target refused by normalize_eol
    let ro = dir.path().join("mixed.c");
    fs::write(&ro, "a\r\nb\nc\r\n").unwrap();
    let mut perms = fs::metadata(&ro).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&ro, perms).unwrap();
    let ro_err = store.normalize_eol(&ro, LineEndingKind::LF, false).unwrap_err();
    assert!(ro_err.contains("PERMISSION_DENIED"), "unexpected err: {ro_err}");
    // Cleanup read-only bit so tempdir cleans up cleanly on Windows
    let mut perms2 = fs::metadata(&ro).unwrap().permissions();
    perms2.set_readonly(false);
    fs::set_permissions(&ro, perms2).unwrap();
}

#[test]
fn apply_patch_preflight_is_all_or_nothing_blocks_existing_move_dest_and_ambiguous_parent() {
    let dir = tempdir().unwrap();
    let f1 = dir.path().join("a.c");
    let f2 = dir.path().join("b.c");
    let existing_dest = dir.path().join("dest.c");
    fs::write(&f1, encode_strict("// 电机位置控制A\r\nint a = 1;\r\n", "GBK", false).unwrap()).unwrap();
    fs::write(&f2, encode_strict("// 电机位置控制B\r\nint b = 1;\r\n", "GBK", false).unwrap()).unwrap();
    fs::write(&existing_dest, "existing dest\n").unwrap();

    let store = CharsetStore::new();

    // 1. Patch where file #2 fails Gate 1 (unmappable emoji in GBK) MUST leave file #1 completely untouched!
    let bad_patch = "\
*** Begin Patch
*** Update File: a.c
@@
-int a = 1;
+int a = 100;
*** Update File: b.c
@@
-int b = 1;
+int b = 200; // 🚀
*** End Patch";
    let err = execute_apply_patch(&store, dir.path(), bad_patch, None, None).unwrap_err();
    assert!(err.contains("UNMAPPABLE"), "unexpected err: {err}");
    assert_eq!(fs::read(&f1).unwrap(), encode_strict("// 电机位置控制A\r\nint a = 1;\r\n", "GBK", false).unwrap());

    // 2. Move into already-existing dest.c MUST be rejected without modifying a.c or dest.c!
    let move_patch = "\
*** Begin Patch
*** Update File: a.c
*** Move to: dest.c
@@
-int a = 1;
+int a = 2;
*** End Patch";
    let mut exp = HashMap::new();
    exp.insert("dest.c".to_string(), "absent".to_string());
    let mv_err = execute_apply_patch(&store, dir.path(), move_patch, Some(&exp), None).unwrap_err();
    assert!(mv_err.contains("STALE_VERSION"), "unexpected err: {mv_err}");
    assert_eq!(fs::read_to_string(&existing_dest).unwrap(), "existing dest\n");
    assert!(f1.exists());

    // 3. Unresolvable missing/../file traversal rejected with AMBIGUOUS_PATH, while existing/../file works
    let bad_path = dir.path().join("nonexistent_dir").join("..").join("a.c");
    let p_err = validate_writable_path(&bad_path).unwrap_err();
    assert!(p_err.contains("AMBIGUOUS_PATH"), "unexpected err: {p_err}");

    let sub = dir.path().join("sub");
    fs::create_dir(&sub).unwrap();
    let good_path = sub.join("..").join("a.c");
    assert!(validate_writable_path(&good_path).is_ok());

    // 4. Default lock root is non-empty and deterministic
    assert!(!cross_process_lock_root().to_string_lossy().is_empty());
}

#[test]
fn plain_read_is_fresh_after_a_same_length_external_edit_with_restored_mtime() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("pos.c");
    fs::write(&path, b"int position = 100;\r\n").unwrap();
    let store = CharsetStore::new();
    let first = store.inspect_snapshot_cached(&path).unwrap();
    assert!(first.text.contains("position = 100"));

    // External edit of identical length with the original mtime restored: stamp matches, bytes do not.
    let meta = fs::metadata(&path).unwrap();
    fs::write(&path, b"int position = 200;\r\n").unwrap();
    let file = fs::File::options().write(true).open(&path).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(meta.modified().unwrap())).unwrap();
    drop(file);

    let second = store.inspect_snapshot_cached(&path).unwrap();
    assert!(second.text.contains("position = 200"), "reader saw stale text: {}", second.text);
    assert_ne!(second.sha1, first.sha1);
    // A write with the stale version is still refused, and the live bytes stay.
    let err = store.write_file_safe(&path, "int position = 300;\r\n", Some(&first.sha1), None, None, "write").unwrap_err();
    assert!(err.contains("STALE_VERSION"), "{err}");
    assert_eq!(fs::read(&path).unwrap(), b"int position = 200;\r\n");
}

#[cfg(unix)]
#[test]
fn replacement_keeps_the_original_permission_bits() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let path = dir.path().join("run.sh");
    fs::write(&path, "echo one\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
    let store = CharsetStore::new();
    store.write_file_safe(&path, "echo two\n", None, None, None, "write").unwrap();
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o750);
    assert_eq!(fs::read_to_string(&path).unwrap(), "echo two\n");
}

#[test]
fn apply_patch_parallel_staging_is_all_or_nothing_and_cleans_temps() {
    let dir = tempdir().unwrap();
    let files: Vec<_> = (0..4).map(|i| dir.path().join(format!("f{i}.c"))).collect();
    for (i, path) in files.iter().enumerate() {
        let initial = format!("// 电机参数{i}\r\nint v{i} = {i};\r\n");
        fs::write(path, encode_strict(&initial, "GBK", false).unwrap()).unwrap();
    }

    let store = CharsetStore::new();
    let patch_ok = "\
*** Begin Patch
*** Update File: f0.c
@@
-int v0 = 0;
+int v0 = 10; // 更新0
*** Update File: f1.c
@@
-int v1 = 1;
+int v1 = 11; // 更新1
*** Update File: f2.c
@@
-int v2 = 2;
+int v2 = 12; // 更新2
*** Update File: f3.c
@@
-int v3 = 3;
+int v3 = 13; // 更新3
*** End Patch";
    let ok = execute_apply_patch(&store, dir.path(), patch_ok, None, None).unwrap();
    assert_eq!(ok.files.len(), 4);
    for (i, path) in files.iter().enumerate() {
        let expected = format!("// 电机参数{i}\r\nint v{i} = {}; // 更新{i}\r\n", 10 + i);
        assert_eq!(fs::read(path).unwrap(), encode_strict(&expected, "GBK", false).unwrap());
    }
    let temps_after_ok: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(temps_after_ok.is_empty(), "leftover temps: {temps_after_ok:?}");

    // 4-file patch where file #3 fails Gate 1 (unmappable emoji in GBK) MUST leave all 4 files untouched
    let patch_bad = "\
*** Begin Patch
*** Update File: f0.c
@@
-int v0 = 10; // 更新0
+int v0 = 90;
*** Update File: f1.c
@@
-int v1 = 11; // 更新1
+int v1 = 91;
*** Update File: f2.c
@@
-int v2 = 12; // 更新2
+int v2 = 92; // 😀
*** Update File: f3.c
@@
-int v3 = 13; // 更新3
+int v3 = 93;
*** End Patch";
    let err = execute_apply_patch(&store, dir.path(), patch_bad, None, None).unwrap_err();
    assert!(err.contains("UNMAPPABLE"), "unexpected err: {err}");
    for (i, path) in files.iter().enumerate() {
        let expected = format!("// 电机参数{i}\r\nint v{i} = {}; // 更新{i}\r\n", 10 + i);
        assert_eq!(fs::read(path).unwrap(), encode_strict(&expected, "GBK", false).unwrap());
    }
    let temps_after_err: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(temps_after_err.is_empty(), "leftover temps after error: {temps_after_err:?}");
}

#[test]
fn lock_claim_content_is_stable_per_process_and_key() {
    // Single-key claims reuse stable bytes while their original file identity is pinned.
    // Exercise the default policy, including a late file-only contender.

    use enpin_core::lock::with_locked_canonical_keys;
    let dir = tempdir().unwrap();
    let key1 = enpin_core::lock::canonical_lock_key(&dir.path().join("a.c")).to_string();
    let key2 = enpin_core::lock::canonical_lock_key(&dir.path().join("b.c")).to_string();

    let claim_bytes = |key: &str| -> Vec<u8> {
        let mut captured = Vec::new();
        // Read the claim file from inside the critical section.
        let root = enpin_core::lock::cross_process_lock_root();
        let hash = {
            use sha2::{Digest, Sha256};
            let mut h = Sha256::new();
            h.update(key.as_bytes());
            h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let claim = root.join(format!("{}.lock", &hash[..32]));
        with_locked_canonical_keys(&[key.to_string()], || -> Result<(), String> {
            captured = fs::read(&claim).unwrap();
            let legacy = fs::OpenOptions::new().write(true).create_new(true).open(&claim);
            assert!(legacy.is_err(), "file-only client entered a held critical section");
            Ok(())
        })
        .unwrap();
        captured
    };

    let first = claim_bytes(&key1);
    let owner: serde_json::Value = serde_json::from_slice(&first).unwrap();
    let epoch_ms = owner["createdAt"].as_u64().unwrap();
    assert!((1_000_000_000_000..=9_007_199_254_740_991).contains(&epoch_ms));
    let second = claim_bytes(&key1);
    assert_eq!(first, second, "same (pid, key) must write byte-stable claim content");
    let other = claim_bytes(&key2);
    assert_ne!(first, other, "different keys must produce different claim content");

    let claim = enpin_core::lock::lock_claim_path_for_key(&key1);
    let keys = [key1.clone(), key2.clone()];
    let batch_record = || with_locked_canonical_keys(&keys, || {
        fs::read(&claim).map_err(|err| err.to_string())
    }).unwrap();
    assert_ne!(batch_record(), batch_record());
    let displaced = claim.with_extension("displaced");
    with_locked_canonical_keys(&[key1], || -> Result<(), String> {
        fs::rename(&claim, &displaced).unwrap();
        fs::write(&claim, &first).unwrap();
        Ok(())
    }).unwrap();
    assert_eq!(fs::read(&claim).unwrap(), first);
    fs::remove_file(claim).unwrap();
    fs::remove_file(displaced).unwrap();
}
