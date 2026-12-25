//! Cross-platform (Windows + Linux/POSIX) crash-safe persistent mutation recovery WAL.
//!
//! Activated exclusively when `ENPIN_RECOVERY_ROOT` points to a trusted workspace that
//! contains a pre-provisioned `.enpin-recovery` directory (zero overhead otherwise).
//! Every overwrite or delete mutation persists and `sync_all`s its checksummed SHA-256 pre-image
//! and intent record under `<workspace>/.enpin-recovery/mutations/` BEFORE mutating the
//! destination, enabling post-restart inspection and conflict-checked atomic restoration.
//! Vault writes also fsync the containing directory on POSIX, and bounded record trimming is
//! serialized against in-flight restores via a non-blocking vault lock.

use crate::lock::{
    canonical_lock_path, normalize_path_key, try_with_locked_canonical_key, with_locked_canonical_keys,
};
use crate::store::{sha1_hex, verify_written_bytes_and_identity, RECOVERY_ROOT_ENV};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const VAULT_DIR: &str = ".enpin-recovery";
const MUTATIONS_SUBDIR: &str = "mutations";
const WAL_FORMAT: u32 = 1;
const MAX_WAL_RECORDS: usize = 256;
const MAX_WAL_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_META_BYTES: u64 = 64 * 1024;

static WAL_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MutationRecoveryState {
    /// Target on disk still matches the pre-image (operation did not complete or was already restored).
    AtPreImage,
    /// Target on disk matches the committed post-image and the verified pre-image is available in the vault.
    Recoverable,
    /// Target on disk matches neither pre-image nor post-image (or metadata/payload integrity failed).
    Conflict,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationWalRecord {
    pub format: u32,
    pub id: String,
    pub op: String,
    pub rel_path: String,
    pub existed_before: bool,
    pub before_bytes: usize,
    pub before_sha1: Option<String>,
    pub before_sha256: Option<String>,
    pub after_bytes: Option<usize>,
    pub after_sha1: Option<String>,
    pub after_sha256: Option<String>,
    pub created_at_ms: u64,
    pub committed: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationRecoveryInspect {
    pub id: String,
    pub state: MutationRecoveryState,
    pub record: MutationWalRecord,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

// POSIX requires a directory flush for newly published names.
fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate_rel_path(rel: &str) -> io::Result<PathBuf> {
    if rel.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "empty relative path"));
    }
    let mut out = PathBuf::new();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg == VAULT_DIR || seg == ".pi-charset-recovery" {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "unsafe recovery relative path"));
        }
        if seg.contains('\\') || seg.contains('\0') || seg.contains(':') {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid path character in recovery record"));
        }
        out.push(seg);
    }
    Ok(out)
}

fn read_target(workspace: &Path, target: &Path) -> io::Result<Option<Vec<u8>>> {
    let mut path = workspace.to_path_buf();
    for component in target.strip_prefix(workspace).map_err(io::Error::other)?.components() {
        path.push(component);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        #[cfg(windows)]
        let redirected = std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0;
        #[cfg(not(windows))]
        let redirected = meta.file_type().is_symlink();
        if redirected || (path == target && !meta.is_file()) || (path != target && !meta.is_dir()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid recovery target or ancestor"));
        }
    }
    #[cfg(windows)]
    {
        let mut last_err = None;
        for &delay in &[0u64, 2, 5, 10, 20] {
            if delay > 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            match fs::read(target) {
                Ok(bytes) => return Ok(Some(bytes)),
                Err(e) if crate::lock::is_windows_transient_io_err(&e) => {
                    last_err = Some(e);
                }
                Err(e) => return Err(e),
            }
        }
        Err(last_err.unwrap_or_else(|| io::Error::other("transient read failure")))
    }
    #[cfg(not(windows))]
    fs::read(target).map(Some)
}

fn ensure_trusted_vault_root(workspace: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let ws_meta = fs::symlink_metadata(workspace)?;
    if ws_meta.file_type().is_symlink() || !ws_meta.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "recovery workspace must be a real directory"));
    }
    let ws_canon = canonical_lock_path(workspace);
    let vault = ws_canon.join(VAULT_DIR);
    let vault = if vault.try_exists()? { vault } else { ws_canon.join(".pi-charset-recovery") };
    let vault_meta = fs::symlink_metadata(&vault)?;
    if vault_meta.file_type().is_symlink() || !vault_meta.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "pre-provisioned .enpin-recovery directory is missing or invalid"));
    }
    let mutations_dir = vault.join(MUTATIONS_SUBDIR);
    if let Ok(m) = fs::symlink_metadata(&mutations_dir) {
        if m.file_type().is_symlink() || !m.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "mutations vault directory is invalid"));
        }
    } else {
        match fs::create_dir(&mutations_dir) {
            Ok(()) => {
                sync_dir(&vault)?;
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&mutations_dir)?.is_dir() { return Err(e); }
            }
            Err(e) => return Err(e),
        }
    }
    Ok((ws_canon, mutations_dir))
}

/// Configured recovery root from `ENPIN_RECOVERY_ROOT`, if set.
pub fn configured_recovery_root() -> Option<PathBuf> {
    std::env::var_os(RECOVERY_ROOT_ENV).or_else(|| std::env::var_os("PI_CHARSET_RECOVERY_ROOT"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Active WAL handle returned before mutation; call `mark_committed()` once Gate 2 passes.
pub struct ActiveWalGuard {
    meta_path: PathBuf,
    record: MutationWalRecord,
}

impl ActiveWalGuard {
    pub fn id(&self) -> &str {
        &self.record.id
    }

    /// Persist `committed = true` into the WAL metadata after Gate 2 passes.
    ///
    /// Failures are reported on stderr instead of being swallowed: a record left
    /// `committed = false` after a passed Gate 2 degrades later crash recovery of that
    /// write to a pre-image rollback. Every failure path removes the staging temp file,
    /// and stale residue from an interrupted earlier attempt is cleared first so
    /// `create_new` can never wedge the commit permanently.
    pub fn mark_committed(mut self) {
        if let Err(e) = self.persist_committed() {
            eprintln!(
                "[enpin WAL] mark_committed failed for {} (record stays uncommitted; crash recovery stays conservative): {e}",
                self.meta_path.display()
            );
        }
    }

    fn persist_committed(&mut self) -> io::Result<()> {
        self.record.committed = true;
        let bytes = serde_json::to_vec(&self.record)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("cannot serialize WAL record: {e}")))?;
        let tmp = self.meta_path.with_extension("tmp");
        // Clear residue from an interrupted earlier commit attempt so create_new cannot wedge.
        match fs::symlink_metadata(&tmp) {
            Ok(_) => fs::remove_file(&tmp)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let mut f = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        if let Err(e) = f.write_all(&bytes).and_then(|()| f.sync_all()) {
            drop(f);
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        drop(f);
        #[cfg(windows)]
        let rename_res = {
            let mut res = Ok(());
            for &delay in &[0u64, 2, 5, 10, 20] {
                if delay > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                }
                match fs::rename(&tmp, &self.meta_path) {
                    Ok(()) => {
                        res = Ok(());
                        break;
                    }
                    Err(e) if crate::lock::is_windows_transient_io_err(&e) => {
                        res = Err(e);
                    }
                    Err(e) => {
                        res = Err(e);
                        break;
                    }
                }
            }
            res
        };
        #[cfg(not(windows))]
        let rename_res = fs::rename(&tmp, &self.meta_path);
        if let Err(e) = rename_res {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        if let Some(parent) = self.meta_path.parent() {
            sync_dir(parent)?;
        }
        Ok(())
    }
}

/// Persist and `sync_all` a pre-mutation WAL entry if `ENPIN_RECOVERY_ROOT` is configured
/// AND `abs_path` lies inside that workspace. Fails closed if the configured recovery root is
/// invalid or unwritable while targeting a path inside it.
fn wal_strict_create_enabled() -> bool {
    std::env::var("ENPIN_RECOVERY_WAL").or_else(|_| std::env::var("PI_CHARSET_RECOVERY_WAL"))
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

pub fn begin_mutation_wal(
    abs_path: &Path,
    op: &str,
    before: Option<&[u8]>,
    after: Option<&[u8]>,
) -> Result<Option<ActiveWalGuard>, String> {
    let Some(ws_raw) = configured_recovery_root() else {
        return Ok(None);
    };
    // Preserve the existing create-file undo quarantine contract on `ENPIN_RECOVERY_ROOT`:
    // brand-new file creations (`before.is_none()`) are handled by `store::recovery` on undo
    // unless `ENPIN_RECOVERY_WAL=1` is explicitly enabled to WAL-journal creations too.
    if before.is_none() && !wal_strict_create_enabled() {
        return Ok(None);
    }
    begin_mutation_wal_in(&ws_raw, abs_path, op, before, after)
}

pub fn begin_mutation_wal_in(
    ws_raw: &Path,
    abs_path: &Path,
    op: &str,
    before: Option<&[u8]>,
    after: Option<&[u8]>,
) -> Result<Option<ActiveWalGuard>, String> {
    let ws_canon = canonical_lock_path(ws_raw);
    let target_canon = canonical_lock_path(abs_path);
    let ws_key = normalize_path_key(&ws_canon);
    let target_key = normalize_path_key(&target_canon);
    let prefix = if ws_key.ends_with(std::path::MAIN_SEPARATOR) {
        ws_key.clone()
    } else {
        format!("{ws_key}{}", std::path::MAIN_SEPARATOR)
    };
    if !target_key.starts_with(&prefix) {
        // Mutation targets a file outside the configured recovery workspace; do not interfere.
        return Ok(None);
    }

    let (ws_canon, mutations_dir) = ensure_trusted_vault_root(ws_raw)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Recovery workspace invalid: {e}"))?;
    let rel = target_canon
        .strip_prefix(&ws_canon)
        .map_err(|_| "[RECOVERY_REFUSED; not_applied] Cannot compute recovery-relative path.".to_string())?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => {
                let st = s.to_str().ok_or_else(|| "[RECOVERY_REFUSED; not_applied] Non-UTF-8 path component.".to_string())?;
                if st == VAULT_DIR || st == ".pi-charset-recovery" {
                    return Err("[RECOVERY_REFUSED; not_applied] Refused to mutate inside .enpin-recovery vault.".into());
                }
                parts.push(st);
            }
            _ => return Err("[RECOVERY_REFUSED; not_applied] Unsafe path component for recovery.".into()),
        }
    }
    let rel_str = parts.join("/");
    let _ = validate_rel_path(&rel_str)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] {e}"))?;

    let now_ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = WAL_SEQ.fetch_add(1, Ordering::Relaxed);
    let before_sha1 = before.map(sha1_hex);
    let before_sha256 = before.map(sha256_hex);
    let after_sha1 = after.map(sha1_hex);
    let after_sha256 = after.map(sha256_hex);

    let mut id_hasher = Sha256::new();
    id_hasher.update(b"enpin/mutation-wal/v1\0");
    id_hasher.update(op.as_bytes());
    id_hasher.update(b"\0");
    id_hasher.update(rel_str.as_bytes());
    id_hasher.update(b"\0");
    id_hasher.update(now_ns.to_le_bytes());
    id_hasher.update(seq.to_le_bytes());
    id_hasher.update(std::process::id().to_le_bytes());
    if let Some(ref b) = before_sha256 {
        id_hasher.update(b.as_bytes());
    }
    let id = format!("{:x}", id_hasher.finalize());

    // 1. Write & sync pre-image payload first (if target existed before mutation).
    if let Some(prev_bytes) = before {
        let payload_path = mutations_dir.join(format!("{id}.before"));
        let mut pf = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&payload_path)
            .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot create WAL payload: {e}"))?;
        pf.write_all(prev_bytes)
            .and_then(|()| pf.sync_all())
            .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot sync WAL payload: {e}"))?;
    }

    // 2. Write & sync metadata intent record.
    let record = MutationWalRecord {
        format: WAL_FORMAT,
        id: id.clone(),
        op: op.to_string(),
        rel_path: rel_str,
        existed_before: before.is_some(),
        before_bytes: before.map_or(0, |b| b.len()),
        before_sha1,
        before_sha256,
        after_bytes: after.map(|a| a.len()),
        after_sha1,
        after_sha256,
        created_at_ms: (now_ns / 1_000_000) as u64,
        committed: false,
    };
    let meta_bytes = serde_json::to_vec(&record)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot serialize WAL record: {e}"))?;
    let meta_path = mutations_dir.join(format!("{id}.meta.json"));
    let mut mf = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&meta_path)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot create WAL metadata: {e}"))?;
    mf.write_all(&meta_bytes)
        .and_then(|()| mf.sync_all())
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot sync WAL metadata: {e}"))?;
    // Durably link the payload + metadata vault entries on POSIX before mutating the target.
    sync_dir(&mutations_dir)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot sync WAL directory: {e}"))?;

    // Best-effort bounded pruning of oldest committed WAL entries.
    prune_old_wal_records(&mutations_dir);

    Ok(Some(ActiveWalGuard { meta_path, record }))
}

/// Canonical lock key of the mutations vault; serializes record trimming against
/// concurrent recovery so an in-flight restore can never lose its record mid-flight.
fn vault_lock_key(mutations_dir: &Path) -> String {
    normalize_path_key(&canonical_lock_path(mutations_dir))
}

fn prune_old_wal_records(mutations_dir: &Path) {
    let key = vault_lock_key(mutations_dir);
    // Never block on the vault lock: WAL creation callers may already hold the target-path
    // lock, and blocking here could invert the restore lock order. Contention simply defers
    // pruning to the next WAL creation.
    let _ = try_with_locked_canonical_key(&key, || prune_old_wal_records_locked(mutations_dir));
}

fn prune_old_wal_records_locked(mutations_dir: &Path) -> Result<(), String> {
    let Ok(rd) = fs::read_dir(mutations_dir) else { return Ok(()) };
    let mut items: Vec<(u64, String, u64)> = Vec::new();
    let mut total_bytes: u64 = 0;
    for entry in rd.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else { continue };
        let Some(id) = name_str.strip_suffix(".meta.json") else { continue };
        if !is_lower_hex_64(id) { continue; }
        let Ok(rec) = load_wal_record(mutations_dir, id) else { continue };
        if !rec.committed { continue; }
        let Ok(meta) = entry.metadata() else { continue };
        let payload_len = fs::metadata(mutations_dir.join(format!("{id}.before")))
            .map(|m| m.len())
            .unwrap_or(0);
        let sz = meta.len().saturating_add(payload_len);
        total_bytes = total_bytes.saturating_add(sz);
        items.push((rec.created_at_ms, id.to_string(), sz));
    }
    if items.len() <= MAX_WAL_RECORDS && total_bytes <= MAX_WAL_TOTAL_BYTES {
        return Ok(());
    }
    items.sort_by_key(|(ts, _, _)| *ts);
    let mut remaining = items.len();
    let mut removed_any = false;
    for (_, id, sz) in items {
        if remaining <= MAX_WAL_RECORDS && total_bytes <= MAX_WAL_TOTAL_BYTES {
            break;
        }
        // Never discard the payload while the corresponding intent is still visible.
        if fs::remove_file(mutations_dir.join(format!("{id}.meta.json"))).is_err() {
            continue;
        }
        let _ = fs::remove_file(mutations_dir.join(format!("{id}.before")));
        remaining -= 1;
        total_bytes = total_bytes.saturating_sub(sz);
        removed_any = true;
    }
    if removed_any {
        let _ = sync_dir(mutations_dir);
    }
    Ok(())
}

/// List all mutation WAL recovery IDs under `<workspace>/.enpin-recovery/mutations/`.
pub fn list_mutation_recovery_ids(workspace: &Path) -> io::Result<Vec<String>> {
    let (_, mutations_dir) = ensure_trusted_vault_root(workspace)?;
    let mut ids = Vec::new();
    for entry in fs::read_dir(&mutations_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(id) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".meta.json"))
            .filter(|id| is_lower_hex_64(id))
        {
            ids.push(id.to_owned());
        }
    }
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

fn load_wal_record(mutations_dir: &Path, id: &str) -> io::Result<MutationWalRecord> {
    if !is_lower_hex_64(id) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid recovery ID"));
    }
    let meta_path = mutations_dir.join(format!("{id}.meta.json"));
    let mut file = File::open(&meta_path)?;
    let mut raw = Vec::new();
    (&mut file).take(MAX_META_BYTES + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_META_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "WAL metadata exceeds size limit"));
    }
    let rec: MutationWalRecord = serde_json::from_slice(&raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("corrupt WAL metadata: {e}")))?;
    if rec.format != WAL_FORMAT || rec.id != id {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "WAL metadata ID/format mismatch"));
    }
    let _ = validate_rel_path(&rec.rel_path)?;
    Ok(rec)
}

/// Inspect a mutation WAL record without modifying disk.
pub fn inspect_mutation_recovery(workspace: &Path, id: &str) -> io::Result<MutationRecoveryInspect> {
    let (ws_canon, mutations_dir) = ensure_trusted_vault_root(workspace)?;
    let rec = load_wal_record(&mutations_dir, id)?;
    let rel_buf = validate_rel_path(&rec.rel_path)?;
    let target = ws_canon.join(&rel_buf);

    // Verify pre-image payload checksum when target existed before mutation.
    if rec.existed_before {
        let payload_path = mutations_dir.join(format!("{id}.before"));
        let Ok(payload) = fs::read(&payload_path) else {
            return Ok(MutationRecoveryInspect { id: id.to_string(), state: MutationRecoveryState::Conflict, record: rec });
        };
        if payload.len() != rec.before_bytes || Some(sha256_hex(&payload)) != rec.before_sha256 {
            return Ok(MutationRecoveryInspect { id: id.to_string(), state: MutationRecoveryState::Conflict, record: rec });
        }
    }

    let live = read_target(&ws_canon, &target)?;
    let live_sha256 = live.as_deref().map(sha256_hex);

    let state = match (&rec.existed_before, &rec.before_sha256, &rec.after_sha256, &live_sha256) {
        (true, Some(b), _, Some(cur)) if cur == b => MutationRecoveryState::AtPreImage,
        (false, None, _, None) => MutationRecoveryState::AtPreImage,
        (_, _, Some(a), Some(cur)) if cur == a => MutationRecoveryState::Recoverable,
        (true, _, None, None) => MutationRecoveryState::Recoverable,
        _ => MutationRecoveryState::Conflict,
    };
    Ok(MutationRecoveryInspect {
        id: id.to_string(),
        state,
        record: rec,
    })
}

/// Restore a verified mutation WAL pre-image atomically under cross-process lock.
/// Refuses on `Conflict` unless `force == true`. Idempotent: when the target already
/// returned to its pre-image while this call waited for the lock (concurrent restore or
/// external rollback), the already-restored state is returned without touching disk.
/// The whole restore—including final verification—runs under the vault + target locks so
/// concurrent WAL pruning can never race an in-flight recovery.
pub fn restore_mutation_recovery(workspace: &Path, id: &str, force: bool) -> Result<MutationRecoveryInspect, String> {
    let (ws_canon, mutations_dir) = ensure_trusted_vault_root(workspace)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] {e}"))?;
    // Read only the routing information before locking. Decide from the locked snapshot.
    let route = load_wal_record(&mutations_dir, id)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] {e}"))?;
    let rel_buf = validate_rel_path(&route.rel_path)
        .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] {e}"))?;
    let target = ws_canon.join(&rel_buf);
    let target_key = normalize_path_key(&canonical_lock_path(&target));
    // The vault key serializes record/payload access against concurrent WAL pruning; the
    // target key excludes concurrent writers. Both are acquired together in sorted order,
    // while pruning itself only ever try-locks the vault key (no lock-order inversion).
    let vault_key = vault_lock_key(&mutations_dir);

    with_locked_canonical_keys(&[vault_key, target_key], || {
        // Re-inspect under both locks: the target may have returned to its pre-image while
        // we waited (idempotency), and a concurrently trimmed record is reported explicitly
        // instead of failing the in-flight restore with a confusing payload error.
        let inspected = match inspect_mutation_recovery(&ws_canon, id) {
            Ok(info) => info,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(format!(
                    "[RECOVERY_REFUSED; not_applied] WAL record {id} disappeared while waiting for the recovery lock (concurrently trimmed?)."
                ));
            }
            Err(e) => return Err(format!("[RECOVERY_REFUSED; not_applied] {e}")),
        };
        if inspected.record.rel_path != route.rel_path {
            return Err("[RECOVERY_CONFLICT; not_applied] Recovery target changed while acquiring locks.".into());
        }
        if inspected.state == MutationRecoveryState::AtPreImage {
            return Ok(inspected);
        }
        if inspected.state == MutationRecoveryState::Conflict && !force {
            return Err(format!(
                "[RECOVERY_CONFLICT; not_applied] Target {} does not match recorded post-image (pass --force to override after manual inspection).",
                inspected.record.rel_path
            ));
        }

        let live = read_target(&ws_canon, &target)
            .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Cannot inspect target: {e}"))?;
        if !force && live.as_deref().map(sha256_hex) != inspected.record.after_sha256 {
            return Err("[RECOVERY_CONFLICT; not_applied] Target changed while waiting for recovery lock.".into());
        }
        if live.is_some() {
            crate::store::assert_writable_regular_target(&target)?;
        }
        if inspected.record.existed_before {
            let payload_path = mutations_dir.join(format!("{id}.before"));
            let before_bytes = fs::read(&payload_path)
                .map_err(|e| format!("[RECOVERY_REFUSED; not_applied] Missing WAL payload: {e}"))?;
            if before_bytes.len() != inspected.record.before_bytes
                || Some(sha256_hex(&before_bytes)) != inspected.record.before_sha256
            {
                return Err("[RECOVERY_REFUSED; not_applied] WAL payload SHA-256 verification failed.".into());
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("[WRITE_FAILED; not_applied] Cannot create parent dir: {e}"))?;
            }
            let live_id = crate::lock::file_identity_for_path(&target);
            // Recovery writes honor the same path-configured durability as normal writes
            // (write-through vs strict fsync policy) instead of a hard-coded one.
            let durability = crate::store::CharsetStore::new().durability_for(&target);
            let committed = super::replace_with_identity_and_durability_pinned(
                &target,
                None,
                &before_bytes,
                live.as_deref(),
                live_id,
                durability,
                #[cfg(windows)]
                None,
            )?;
            verify_written_bytes_and_identity(&target, &before_bytes, committed)?;
        } else if let Some(ref bytes) = live {
            crate::store::verify_before_replace(&target, Some(bytes), crate::lock::file_identity_for_path(&target))?;
            fs::remove_file(&target)
                .map_err(|e| format!("[WRITE_FAILED; not_applied] Cannot remove created file: {e}"))?;
            if let Some(parent) = target.parent() {
                sync_dir(parent)
                    .map_err(|e| format!("[WRITE_VERIFY_FAILED; uncertain] Cannot sync restored directory: {e}"))?;
            }
        }
        // Verify inside the same lock hold so a completed restore can never be reported
        // as "uncertain" merely because a concurrent prune trimmed the record afterwards.
        let verified = inspect_mutation_recovery(&ws_canon, id)
            .map_err(|e| format!("[WRITE_VERIFY_FAILED; uncertain] Restored but re-inspection failed: {e}"))?;
        if verified.state != MutationRecoveryState::AtPreImage {
            return Err("[WRITE_VERIFY_FAILED; uncertain] Restored target does not match the pre-image.".into());
        }
        Ok(verified)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_recovery_workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join(VAULT_DIR)).unwrap();
        dir
    }

    #[test]
    fn wal_marks_committed_and_restores_both_committed_and_crashed_mutations() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        let target = ws.join("motor.c");
        let before = b"// pre-image bytes\r\nint speed = 10;\r\n";
        let after = b"// post-image bytes\r\nint speed = 20;\r\n";
        fs::write(&target, before).unwrap();

        // 1. Clean commit marks committed=true and retains verified pre-image for post-restart recovery.
        let guard = begin_mutation_wal_in(ws, &target, "edit", Some(before), Some(after))
            .unwrap()
            .expect("WAL enabled");
        let committed_id = guard.id().to_string();
        fs::write(&target, after).unwrap();
        guard.mark_committed();
        assert!(list_mutation_recovery_ids(ws).unwrap().contains(&committed_id));
        let committed_info = inspect_mutation_recovery(ws, &committed_id).unwrap();
        assert!(committed_info.record.committed);
        assert_eq!(committed_info.state, MutationRecoveryState::Recoverable);

        // 2. Simulated crash: WAL guard dropped without mark_committed(), target has post-image.
        fs::write(&target, before).unwrap();
        let crashed = begin_mutation_wal_in(ws, &target, "edit", Some(before), Some(after))
            .unwrap()
            .expect("WAL enabled");
        let crash_id = crashed.id().to_string();
        drop(crashed);
        fs::write(&target, after).unwrap();

        let ids = list_mutation_recovery_ids(ws).unwrap();
        assert!(ids.contains(&crash_id));
        let info = inspect_mutation_recovery(ws, &crash_id).unwrap();
        assert!(!info.record.committed);
        assert_eq!(info.state, MutationRecoveryState::Recoverable);

        let restored = restore_mutation_recovery(ws, &crash_id, false).unwrap();
        assert_eq!(restored.state, MutationRecoveryState::AtPreImage);
        assert_eq!(fs::read(&target).unwrap(), before);
    }

    #[test]
    fn wal_rejects_directory_even_when_forced() {
        let dir = new_recovery_workspace();
        let target = dir.path().join("created.c");
        let guard = begin_mutation_wal_in(dir.path(), &target, "create", None, Some(b"new")).unwrap().unwrap();
        fs::create_dir(&target).unwrap();
        assert!(inspect_mutation_recovery(dir.path(), guard.id()).is_err());
        assert!(restore_mutation_recovery(dir.path(), guard.id(), true).is_err());
        assert!(target.is_dir());
    }

    #[test]
    fn wal_conflict_refuses_without_force_and_restores_with_force() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        let target = ws.join("conflict.c");
        let before = b"original\n";
        let after = b"planned\n";
        let divergent = b"externally_edited\n";
        fs::write(&target, before).unwrap();

        let guard = begin_mutation_wal_in(ws, &target, "write", Some(before), Some(after))
            .unwrap()
            .expect("WAL enabled");
        let id = guard.id().to_string();
        drop(guard);
        fs::write(&target, divergent).unwrap();

        let info = inspect_mutation_recovery(ws, &id).unwrap();
        assert_eq!(info.state, MutationRecoveryState::Conflict);
        let err = restore_mutation_recovery(ws, &id, false).unwrap_err();
        assert!(err.starts_with("[RECOVERY_CONFLICT; not_applied]"), "{err}");
        assert_eq!(fs::read(&target).unwrap(), divergent);

        let forced = restore_mutation_recovery(ws, &id, true).unwrap();
        assert_eq!(forced.state, MutationRecoveryState::AtPreImage);
        assert_eq!(fs::read(&target).unwrap(), before);
    }

    #[test]
    fn wal_handles_created_file_rollback_and_deleted_file_restoration() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        // Created file crash recovery -> removes created file when post-image matches.
        let created = ws.join("added.c");
        let added_bytes = b"int created = 1;\n";
        let g1 = begin_mutation_wal_in(ws, &created, "add", None, Some(added_bytes))
            .unwrap()
            .expect("WAL enabled");
        let id1 = g1.id().to_string();
        drop(g1);
        fs::write(&created, added_bytes).unwrap();
        let r1 = restore_mutation_recovery(ws, &id1, false).unwrap();
        assert_eq!(r1.state, MutationRecoveryState::AtPreImage);
        assert!(!created.exists());

        // Deleted file crash recovery -> restores exact pre-image when absent.
        let deleted = ws.join("removed.c");
        let prev_bytes = b"int survived = 42;\n";
        fs::write(&deleted, prev_bytes).unwrap();
        let g2 = begin_mutation_wal_in(ws, &deleted, "delete", Some(prev_bytes), None)
            .unwrap()
            .expect("WAL enabled");
        let id2 = g2.id().to_string();
        drop(g2);
        fs::remove_file(&deleted).unwrap();
        let r2 = restore_mutation_recovery(ws, &id2, false).unwrap();
        assert_eq!(r2.state, MutationRecoveryState::AtPreImage);
        assert_eq!(fs::read(&deleted).unwrap(), prev_bytes);
    }

    #[test]
    fn wal_list_ignores_orphan_payload_without_deleting_it() {
        let dir = new_recovery_workspace();
        let (_, mutations) = ensure_trusted_vault_root(dir.path()).unwrap();
        let orphan = mutations.join(format!("{}.before", "a".repeat(64)));
        fs::write(&orphan, b"pending").unwrap();
        assert!(list_mutation_recovery_ids(dir.path()).unwrap().is_empty());
        assert_eq!(fs::read(orphan).unwrap(), b"pending");
    }

    #[test]
    fn wal_mark_committed_recovers_from_stale_tmp_residue() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        let target = ws.join("stale.c");
        let before = b"old\n";
        let after = b"new\n";
        fs::write(&target, before).unwrap();
        let guard = begin_mutation_wal_in(ws, &target, "write", Some(before), Some(after))
            .unwrap()
            .expect("WAL enabled");
        let id = guard.id().to_string();
        // Simulate residue from a previously interrupted mark_committed attempt: the old
        // create_new path silently no-opped and left the record uncommitted forever.
        let tmp = guard.meta_path.with_extension("tmp");
        fs::write(&tmp, b"interrupted").unwrap();
        fs::write(&target, after).unwrap();
        guard.mark_committed();
        assert!(!tmp.exists(), "mark_committed must not leave .meta.tmp residue");
        let info = inspect_mutation_recovery(ws, &id).unwrap();
        assert!(info.record.committed, "mark_committed must succeed past stale residue");
        assert_eq!(info.state, MutationRecoveryState::Recoverable);
    }

    #[test]
    fn wal_restore_is_idempotent_when_preimage_returned_while_waiting_for_lock() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        let target = ws.join("waiter.c");
        let before = b"pre\n";
        let after = b"post\n";
        fs::write(&target, before).unwrap();
        let guard = begin_mutation_wal_in(ws, &target, "write", Some(before), Some(after))
            .unwrap()
            .expect("WAL enabled");
        let id = guard.id().to_string();
        drop(guard);
        fs::write(&target, after).unwrap();

        // A concurrent restore completes while this call waits for the target lock: the
        // holder rolls the file back to the pre-image, then releases the lock. The waiter
        // must observe the already-restored state instead of failing with a conflict.
        let key = normalize_path_key(&canonical_lock_path(&target));
        let rollback_target = target.clone();
        let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            with_locked_canonical_keys(&[key], move || {
                held_tx.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(300));
                fs::write(&rollback_target, before).unwrap();
                Ok::<(), String>(())
            })
            .unwrap();
        });
        held_rx.recv().unwrap();
        let restored = restore_mutation_recovery(ws, &id, false).unwrap();
        holder.join().unwrap();
        assert_eq!(restored.state, MutationRecoveryState::AtPreImage);
        assert_eq!(fs::read(&target).unwrap(), before);
    }

    fn write_committed_record(mutations_dir: &Path, id: &str, created_at_ms: u64) {
        let rec = MutationWalRecord {
            format: WAL_FORMAT,
            id: id.to_string(),
            op: "write".to_string(),
            rel_path: "retention.c".to_string(),
            existed_before: true,
            before_bytes: 0,
            before_sha1: None,
            before_sha256: None,
            after_bytes: None,
            after_sha1: None,
            after_sha256: None,
            created_at_ms,
            committed: true,
        };
        fs::write(
            mutations_dir.join(format!("{id}.meta.json")),
            serde_json::to_vec(&rec).unwrap(),
        )
        .unwrap();
    }

    fn count_meta_records(mutations_dir: &Path) -> usize {
        fs::read_dir(mutations_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".meta.json"))
            .count()
    }

    #[test]
    fn wal_prune_skips_while_vault_lock_is_held_and_trims_oldest_committed_records() {
        let dir = new_recovery_workspace();
        let ws = dir.path();
        let (_, mutations_dir) = ensure_trusted_vault_root(ws).unwrap();
        let total = MAX_WAL_RECORDS + 4;
        for i in 0..total {
            write_committed_record(&mutations_dir, &format!("{:064x}", i), i as u64);
        }

        // While the vault lock is held (as a concurrent restore holds it), trimming must
        // not delete records an in-flight recovery may still need.
        let key = vault_lock_key(&mutations_dir);
        with_locked_canonical_keys(&[key], || {
            prune_old_wal_records(&mutations_dir);
            Ok::<(), String>(())
        })
        .unwrap();
        assert_eq!(count_meta_records(&mutations_dir), total);

        prune_old_wal_records(&mutations_dir);
        assert_eq!(count_meta_records(&mutations_dir), MAX_WAL_RECORDS);
        // Oldest records (lowest created_at_ms) were trimmed first.
        assert!(!mutations_dir.join(format!("{:064x}.meta.json", 0)).exists());
        assert!(mutations_dir.join(format!("{:064x}.meta.json", total - 1)).exists());
    }
}
