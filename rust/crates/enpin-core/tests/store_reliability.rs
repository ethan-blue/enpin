//! Reliability, adversarial tamper detection, Gate 2 verification, long-path,
//! cross-process lock batch release, and 8-way concurrent swarm stress tests.

use enpin_core::edit::{execute_apply_patch, execute_single_edit, ExactEdit};
use enpin_core::encoding::encode_strict;
use enpin_core::lock::{
    canonical_lock_key, lock_claim_path_for_key, with_locked_canonical_keys,
};
use enpin_core::store::{
    wal_recovery::{begin_mutation_wal_in, inspect_mutation_recovery, restore_mutation_recovery, MutationRecoveryState},
    CharsetStore,
};
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

#[cfg(windows)]
#[test]
fn usn_warm_read_defeats_same_handle_open_writer_coalescing_and_restored_filetimes() {
    use std::io::{Seek, Write};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::Storage::FileSystem::{GetFileTime, SetFileTime};

    let dir = tempdir().unwrap();
    let target = dir.path().join("coalesce_tamper.c");
    let init = encode_strict("// 电机控制\r\nint secret = 1111;\r\n", "GBK", false).unwrap();
    let mid = encode_strict("// 电机控制\r\nint secret = 2222;\r\n", "GBK", false).unwrap();
    let final_bytes = encode_strict("// 电机控制\r\nint secret = 9999;\r\n", "GBK", false).unwrap();
    assert_eq!(init.len(), mid.len());
    assert_eq!(init.len(), final_bytes.len());
    fs::write(&target, &init).unwrap();

    let store = CharsetStore::new();
    // Phase 1: Cold read with zero open writers captures a valid NTFS USN.
    let s0 = store.read_snapshot(&target, Some("agent")).unwrap();
    assert!(s0.text.contains("1111"));
    assert!(s0.usn.is_some(), "expected NTFS USN on clean local NTFS volume");
    // Warm read hits the USN fast path and returns identical snapshot.
    let s0_warm = store.read_snapshot(&target, Some("agent")).unwrap();
    assert_eq!(s0_warm.sha1, s0.sha1);

    // Phase 2: External writer opens persistent handle W, writes `mid` + restores exact 100ns
    // FILETIMEs, and keeps W OPEN. Read must detect `mid` and MUST NOT record a USN while W is open.
    {
        let mut w = fs::OpenOptions::new().read(true).write(true).open(&target).unwrap();
        let (mut c_ft, mut a_ft, mut w_ft): (FILETIME, FILETIME, FILETIME) = unsafe { std::mem::zeroed() };
        assert_ne!(unsafe { GetFileTime(w.as_raw_handle() as _, &mut c_ft, &mut a_ft, &mut w_ft) }, 0);

        w.rewind().unwrap();
        w.write_all(&mid).unwrap();
        assert_ne!(unsafe { SetFileTime(w.as_raw_handle() as _, &c_ft, &a_ft, &w_ft) }, 0);

        let s1 = store.inspect_snapshot_cached(&target).unwrap();
        assert!(s1.text.contains("2222"), "failed to detect live write while writer open: {}", s1.text);
        assert!(s1.usn.is_none(), "snapshot captured with an open writer must never cache a USN");

        // Second write + SetFileTime on the SAME open handle W (NTFS coalesces USN here!).
        w.rewind().unwrap();
        w.write_all(&final_bytes).unwrap();
        assert_ne!(unsafe { SetFileTime(w.as_raw_handle() as _, &c_ft, &a_ft, &w_ft) }, 0);

        let s2 = store.inspect_snapshot_cached(&target).unwrap();
        assert!(
            s2.text.contains("9999"),
            "failed to detect same-handle coalesced-USN write with restored timestamps: {}",
            s2.text
        );
        assert_ne!(s2.sha1, s1.sha1);
        assert!(s2.usn.is_none());
    }

    // Phase 3: Once W closes, USN advances via USN_REASON_CLOSE and clean read re-acquires USN.
    let s3 = store.inspect_snapshot_cached(&target).unwrap();
    assert!(s3.text.contains("9999"));
    assert!(s3.usn.is_some());
    assert_ne!(s3.usn, s0.usn);

    // Phase 4: Caller baseline from s0 MUST still block edit with STALE_READ.
    let err = execute_single_edit(
        &store,
        &target,
        Some(&[ExactEdit { old_text: "9999".into(), new_text: "3333".into() }]),
        None,
        None,
        None,
        None,
        Some("agent"),
    )
    .unwrap_err();
    assert!(err.starts_with("[STALE_READ; not_applied]"), "{err}");
    assert_eq!(fs::read(&target).unwrap(), final_bytes);
}

#[cfg(windows)]
#[test]
fn usn_warm_read_detects_same_size_restored_mtime_across_sizes_and_config_changes() {
    use std::io::Write;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::Storage::FileSystem::{GetFileTime, SetFileTime};

    let dir = tempdir().unwrap();
    let store = CharsetStore::new();

    for &size in &[1024usize, 65_536, 1024 * 1024] {
        let target = dir.path().join(format!("tamper_{size}.c"));
        let mut body = String::with_capacity(size + 64);
        body.push_str("// 电机参数\r\nint mark = 1000;\r\n");
        while body.len() < size {
            body.push_str("int pad_line = 0;\r\n");
        }
        body.truncate(size);
        let bytes1 = encode_strict(&body, "GBK", false).unwrap();
        let body2 = body.replacen("int mark = 1000;", "int mark = 8888;", 1);
        let bytes2 = encode_strict(&body2, "GBK", false).unwrap();
        assert_eq!(bytes1.len(), bytes2.len());
        fs::write(&target, &bytes1).unwrap();

        let r1 = store.read_snapshot(&target, None).unwrap();
        assert!(r1.usn.is_some());
        let r1_warm = store.read_snapshot(&target, None).unwrap();
        assert_eq!(r1_warm.sha1, r1.sha1);

        let (mut c_ft, mut a_ft, mut w_ft): (FILETIME, FILETIME, FILETIME) = unsafe { std::mem::zeroed() };
        {
            let f = fs::File::open(&target).unwrap();
            assert_ne!(unsafe { GetFileTime(f.as_raw_handle() as _, &mut c_ft, &mut a_ft, &mut w_ft) }, 0);
        }
        {
            let mut f = fs::OpenOptions::new().write(true).open(&target).unwrap();
            f.write_all(&bytes2).unwrap();
            assert_ne!(unsafe { SetFileTime(f.as_raw_handle() as _, &c_ft, &a_ft, &w_ft) }, 0);
        }

        let r2 = store.read_snapshot(&target, None).unwrap();
        assert!(r2.text.contains("int mark = 8888;"), "size={size}: stale warm cache returned old text");
        assert_ne!(r2.sha1, r1.sha1);
        assert_ne!(r2.usn, r1.usn);
    }

    // Config change (.enpin.json) invalidates warm USN reuse even when file bytes/USN are untouched.
    let cfg_dir = tempdir().unwrap();
    let dual = cfg_dir.path().join("dual.c");
    // Valid in both UTF-8 ("©") and GBK ("漏"), decoded differently under each policy.
    fs::write(&dual, b"// \xc2\xa9\r\nint rpm = 4;\r\n").unwrap();
    let cfg_store = CharsetStore::new();
    let u = cfg_store.read_snapshot(&dual, None).unwrap();
    assert_eq!(u.encoding, "UTF-8");
    fs::write(
        cfg_dir.path().join(".enpin.json"),
        br#"{"sourceEncoding":"GBK","force":true}"#,
    )
    .unwrap();
    cfg_store.invalidate_config_cache();
    let g = cfg_store.read_snapshot(&dual, None).unwrap();
    assert_eq!(g.encoding, "GBK");
    assert_ne!(g.text, u.text);
}

#[cfg(windows)]
#[test]
fn windows_long_path_exceeding_max_path_reads_edits_and_undoes_cleanly() {
    let dir = tempdir().unwrap();
    let mut deep = dir.path().to_path_buf();
    while deep.to_string_lossy().len() < 235 {
        deep.push("worktree_segment_1234567890");
    }
    fs::create_dir_all(&deep).unwrap();
    let target = deep.join("deep_motor_ctrl.c");
    assert!(
        target.to_string_lossy().len() >= 250,
        "expected path near/over MAX_PATH, got {}",
        target.to_string_lossy().len()
    );
    let init = encode_strict("// 深层路径电机\r\nint rpm = 100;\r\n", "GBK", false).unwrap();
    fs::write(&target, &init).unwrap();

    let store = CharsetStore::new();
    let snap = store.read_snapshot(&target, Some("agy")).unwrap();
    assert_eq!(snap.encoding, "GBK");

    let out = execute_single_edit(
        &store,
        &target,
        Some(&[ExactEdit { old_text: "rpm = 100".into(), new_text: "rpm = 250".into() }]),
        None,
        None,
        None,
        Some(&snap.sha1),
        Some("agy"),
    )
    .unwrap();
    assert!(out.applied && out.verified && out.changed);
    let expected = encode_strict("// 深层路径电机\r\nint rpm = 250;\r\n", "GBK", false).unwrap();
    assert_eq!(fs::read(&target).unwrap(), expected);

    // Undo restores exact pre-image and leaves zero leftover staging temp files.
    let undone = store.undo_last(None, dir.path(), false).unwrap();
    assert_eq!(undone.len(), 1);
    assert_eq!(fs::read(&target).unwrap(), init);
    let leftovers: Vec<_> = fs::read_dir(&deep)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
}

#[cfg(windows)]
#[test]
fn rename_retries_transient_sharing_violation_from_non_delete_sharing_reader() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let dir = tempdir().unwrap();
    let target = dir.path().join("contended_reader.c");
    fs::write(&target, b"// reader\r\nint speed = 1;\r\n").unwrap();

    let store = CharsetStore::new();
    let snap = store.read_snapshot(&target, None).unwrap();

    // Hold a read handle WITHOUT FILE_SHARE_DELETE (typical of Windows tools/indexers),
    // which causes FileRenameInfoEx to fail with ERROR_SHARING_VIOLATION (os error 32).
    let reader = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&target)
        .unwrap();
    let releaser = thread::spawn(move || {
        thread::sleep(Duration::from_millis(25));
        drop(reader);
    });

    let out = execute_single_edit(
        &store,
        &target,
        Some(&[ExactEdit { old_text: "speed = 1".into(), new_text: "speed = 2".into() }]),
        None,
        None,
        None,
        Some(&snap.sha1),
        None,
    )
    .unwrap();
    releaser.join().unwrap();
    assert!(out.applied && out.verified && out.changed);
    assert_eq!(fs::read(&target).unwrap(), b"// reader\r\nint speed = 2;\r\n");
}

#[test]
fn over_4mb_gbk_file_caches_cleanly_and_detects_restored_mtime_tamper() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("big_4mb_plus.c");
    let mut text = String::with_capacity(4 * 1024 * 1024 + 512);
    text.push_str("// 大文件电机参数\r\nint top_marker = 1111;\r\n");
    while text.len() < 4 * 1024 * 1024 + 256 {
        text.push_str("int padding_entry_value = 123456789;\r\n");
    }
    let bytes1 = encode_strict(&text, "GBK", false).unwrap();
    assert!(bytes1.len() > 4 * 1024 * 1024);
    let bytes2 = encode_strict(&text.replacen("top_marker = 1111", "top_marker = 7777", 1), "GBK", false).unwrap();
    assert_eq!(bytes1.len(), bytes2.len());
    fs::write(&target, &bytes1).unwrap();

    let store = CharsetStore::new();
    let r1 = store.read_snapshot(&target, None).unwrap();
    assert_eq!(r1.encoding, "GBK");
    let r2 = store.read_snapshot(&target, None).unwrap();
    assert_eq!(r2.sha1, r1.sha1);
    assert!(Arc::ptr_eq(&r1, &r2), ">4 MiB file must stay cached and reuse snapshot");

    // External same-size tamper with restored mtime MUST invalidate the cached >4 MiB snapshot.
    let meta = fs::metadata(&target).unwrap();
    fs::write(&target, &bytes2).unwrap();
    let f = fs::OpenOptions::new().write(true).open(&target).unwrap();
    f.set_modified(meta.modified().unwrap()).unwrap();
    drop(f);

    let r3 = store.read_snapshot(&target, None).unwrap();
    assert!(r3.text.contains("top_marker = 7777"));
    assert_ne!(r3.sha1, r1.sha1);
}

#[test]
fn eight_way_concurrent_edits_patches_and_reads_have_zero_verify_or_lock_failures() {
    let dir = tempdir().unwrap();
    let hot = dir.path().join("hot.c");
    let init = encode_strict("// 并发测试\r\nint counter = 0;\r\n", "GBK", false).unwrap();
    fs::write(&hot, &init).unwrap();

    let mut patch_files = Vec::new();
    for i in 0..4 {
        let p = dir.path().join(format!("batch_{i}.c"));
        let b = encode_strict(&format!("// 批处理{i}\r\nint val = 0;\r\n"), "GBK", false).unwrap();
        fs::write(&p, b).unwrap();
        patch_files.push(p);
    }

    let store = Arc::new(CharsetStore::new());
    let applied_hot = Arc::new(AtomicUsize::new(0));
    let applied_patch = Arc::new(AtomicUsize::new(0));
    let read_ok = Arc::new(AtomicUsize::new(0));
    let unexpected_errors = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));

    thread::scope(|s| {
        // 4 concurrent writers contending on the exact same hot GBK+CRLF file.
        for tid in 0..4 {
            let store = Arc::clone(&store);
            let hot = hot.clone();
            let applied = Arc::clone(&applied_hot);
            let errs = Arc::clone(&unexpected_errors);
            s.spawn(move || {
                let caller = format!("hot-writer-{tid}");
                for step in 0..8 {
                    loop {
                        let snap = match store.read_snapshot(&hot, Some(&caller)) {
                            Ok(s) => s,
                            Err(e) => {
                                errs.lock().push(format!("hot read: {e}"));
                                break;
                            }
                        };
                        let cur_line = snap.text.lines().find(|l| l.starts_with("int counter = ")).unwrap();
                        let cur_val: usize = cur_line
                            .trim_start_matches("int counter = ")
                            .trim_end_matches(';')
                            .trim()
                            .parse()
                            .unwrap();
                        let next_line = format!("int counter = {};", cur_val + 1);
                        match execute_single_edit(
                            &store,
                            &hot,
                            Some(&[ExactEdit {
                                old_text: cur_line.to_string(),
                                new_text: next_line,
                            }]),
                            None,
                            None,
                            None,
                            Some(&snap.sha1),
                            Some(&caller),
                        ) {
                            Ok(out) => {
                                assert!(out.applied && out.verified && out.encoding == "GBK" && out.eol == "CRLF");
                                applied.fetch_add(1, Ordering::Relaxed);
                                break;
                            }
                            Err(e) if e.starts_with("[STALE_VERSION;") || e.starts_with("[STALE_READ;") => {
                                // Expected optimistic concurrency conflict; retry with fresh read.
                                let _ = step;
                                continue;
                            }
                            Err(e) => {
                                errs.lock().push(format!("hot edit: {e}"));
                                break;
                            }
                        }
                    }
                }
            });
        }

        // 2 concurrent multi-file patchers updating disjoint pairs of GBK files.
        for pid in 0..2 {
            let store = Arc::clone(&store);
            let root = dir.path().to_path_buf();
            let applied = Arc::clone(&applied_patch);
            let errs = Arc::clone(&unexpected_errors);
            s.spawn(move || {
                let f_a = format!("batch_{}.c", pid * 2);
                let f_b = format!("batch_{}.c", pid * 2 + 1);
                for iter in 0..6 {
                    let patch = format!(
                        "*** Begin Patch\n*** Update File: {f_a}\n@@\n-int val = {iter};\n+int val = {};\n*** Update File: {f_b}\n@@\n-int val = {iter};\n+int val = {};\n*** End Patch",
                        iter + 1,
                        iter + 1
                    );
                    match execute_apply_patch(&store, &root, &patch, None, Some(&format!("patcher-{pid}"))) {
                        Ok(res) => {
                            assert_eq!(res.files.len(), 2);
                            applied.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(e) => errs.lock().push(format!("patch-{pid} iter {iter}: {e}")),
                    }
                }
            });
        }

        // 2 continuous concurrent readers verifying zero torn reads or transient errors.
        for _ in 0..2 {
            let store = Arc::clone(&store);
            let hot = hot.clone();
            let reads = Arc::clone(&read_ok);
            let errs = Arc::clone(&unexpected_errors);
            s.spawn(move || {
                for _ in 0..40 {
                    match store.read_snapshot(&hot, None) {
                        Ok(s) => {
                            if s.encoding != "GBK" || !s.text.contains("// 并发测试") {
                                errs.lock().push(format!("corrupt hot read: enc={}", s.encoding));
                            } else {
                                reads.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                        Err(e) => errs.lock().push(format!("bg read: {e}")),
                    }
                    thread::sleep(Duration::from_millis(2));
                }
            });
        }
    });

    let errs = unexpected_errors.lock();
    assert!(errs.is_empty(), "unexpected concurrent errors: {errs:#?}");
    assert_eq!(applied_hot.load(Ordering::Relaxed), 32);
    assert_eq!(applied_patch.load(Ordering::Relaxed), 12);
    assert_eq!(read_ok.load(Ordering::Relaxed), 80);

    let final_hot = store.read_snapshot(&hot, None).unwrap();
    assert!(final_hot.text.contains("int counter = 32;"), "got: {}", final_hot.text);
    let leftovers: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "leftover temp files after 8-way stress: {leftovers:?}");
}

#[test]
fn batch_locks_pinned_and_unpinned_leave_zero_orphan_claims_and_preserve_wal_restore() {
    let dir = tempdir().unwrap();

    // Exercise both bounded pinned batches (10 keys <= 64) and unpinned batches (70 keys > 64).
    for count in [1usize, 10, 70] {
        let keys: Vec<String> = (0..count)
            .map(|i| canonical_lock_key(&dir.path().join(format!("lk_{count}_{i}.c"))))
            .collect();
        with_locked_canonical_keys(&keys, || -> Result<(), String> {
            for k in &keys {
                let claim = lock_claim_path_for_key(k);
                assert!(claim.exists(), "claim missing inside critical section: {}", claim.display());
            }
            Ok(())
        })
        .unwrap();
        for k in &keys {
            let claim = lock_claim_path_for_key(k);
            assert!(!claim.exists(), "orphan claim leaked after unlock: {}", claim.display());
        }
    }

    // WAL commit & restore sanity under concurrent reader pressure.
    fs::create_dir_all(dir.path().join(".enpin-recovery")).unwrap();
    let target = dir.path().join("wal_target.c");
    let before = b"// before\r\nint x = 1;\r\n";
    let after = b"// after\r\nint x = 2;\r\n";
    fs::write(&target, before).unwrap();
    let guard = begin_mutation_wal_in(dir.path(), &target, "edit", Some(before), Some(after))
        .unwrap()
        .unwrap();
    let id = guard.id().to_string();
    fs::write(&target, after).unwrap();
    guard.mark_committed();
    assert_eq!(inspect_mutation_recovery(dir.path(), &id).unwrap().state, MutationRecoveryState::Recoverable);
    let restored = restore_mutation_recovery(dir.path(), &id, false).unwrap();
    assert_eq!(restored.state, MutationRecoveryState::AtPreImage);
    assert_eq!(fs::read(&target).unwrap(), before);
}
