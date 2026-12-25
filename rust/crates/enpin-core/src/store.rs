//! Unified snapshot store, in-flight cold-read coalescing, Gate 1/2/3 verified atomic writes,
//! per-caller read receipts, zero-config sibling inference, and identity-verified undo journaling.

#[cfg(windows)]
mod recovery;
pub mod wal_recovery;
pub use wal_recovery::{
    inspect_mutation_recovery, list_mutation_recovery_ids, restore_mutation_recovery,
    MutationRecoveryInspect, MutationRecoveryState, MutationWalRecord,
};

use crate::config::{DurabilityMode, EffectiveRule, UnmappablePolicy};
use crate::encoding::{
    classify_bytes, classify_bytes_with_policy, decode_strict, detect_line_ending, dominant_line_ending,
    encode_strict, exact_round_trip, is_image_header, leading_bom_len, normalize_encoding,
    restore_line_endings_cow, EncodeError, FileKind, LineEndingKind, Verdict,
};
#[cfg(windows)]
use crate::lock::{
    canonical_path_from_handle, canonical_path_from_handle_fast, is_windows_transient_code,
    is_windows_transient_io_err, with_windows_wide_path,
};
use crate::lock::{
    canonical_lock_key, canonical_lock_path, file_identity_for_file, file_identity_for_path,
    normalize_path_key, validate_writable_path, with_path_locks, FileIdentity,
};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::HashMap;
use std::fs;
#[cfg(unix)]
use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
#[cfg(any(not(windows), test))]
use std::time::UNIX_EPOCH;

const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 4096;
const MAX_SINGLE_CACHE_BYTES: usize = 16 * 1024 * 1024;
const CONFIG_CACHE_TTL: Duration = Duration::from_millis(250);
pub const MAX_UNDO_ENTRIES: usize = 128;
const RECOVERY_ROOT_ENV: &str = "ENPIN_RECOVERY_ROOT";

/// Extensions whose specs or modern toolchains mandate UTF-8 (TS parity: `UTF8_NATIVE_EXT`):
/// a target with one of these never inherits a legacy sibling encoding, and such siblings never
/// outvote legacy same-group sources when the pool falls back.
const SIBLING_UTF8_NATIVE_EXT: &[&str] = &[
    "json", "jsonc", "json5", "jsonl", "toml", "yaml", "yml", "ts", "tsx", "mts", "cts", "mjs", "rs",
    "go", "md", "mdx", "svg",
];

/// Binary extensions never sampled as inference siblings (TS parity: `BINARY_SKIP_EXT`).
const SIBLING_BINARY_SKIP_EXT: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "pdf", "zip", "gz", "7z", "rar", "jar", "war",
    "class", "exe", "dll", "so", "bin", "o", "obj", "axf", "elf",
];

/// C-family extension group: members vote for each other before unrelated files do.
fn same_ext_group(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    const C_FAMILY: &[&str] = &["c", "h", "cpp", "hpp", "cc", "hh", "cxx", "hxx", "s", "asm", "inc"];
    C_FAMILY.contains(&a) && C_FAMILY.contains(&b)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryState {
    AtSource,
    InVault,
    Conflict,
}

/// List IDs visible in the pre-provisioned workspace vault, including incomplete records.
pub fn list_recovery_ids(workspace: &Path) -> std::io::Result<Vec<String>> {
    #[cfg(windows)]
    return recovery::list_ids(workspace);
    #[cfg(not(windows))]
    {
        let _ = workspace;
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "Recovery requires Windows NTFS"))
    }
}

/// Inspect a persistent recovery ID without changing the source, payload, or record.
pub fn inspect_recovery(workspace: &Path, id: &str) -> std::io::Result<RecoveryState> {
    #[cfg(windows)]
    return recovery::inspect(workspace, id);
    #[cfg(not(windows))]
    {
        let _ = (workspace, id);
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "Recovery requires Windows NTFS"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ns: u128,
    pub dev: u64,
    pub ino: u64,
}

impl FileStamp {
    pub fn from_meta_and_id(meta: &fs::Metadata, id: Option<FileIdentity>) -> Self {
        #[cfg(windows)]
        {
            let _ = id;
            Self::from_meta(meta)
        }
        #[cfg(not(windows))]
        {
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let (dev, ino) = id.map(|i| (i.dev, i.ino)).unwrap_or((0, 0));
            Self {
                size: meta.len(),
                mtime_ns,
                dev,
                ino,
            }
        }
    }

    #[cfg(windows)]
    pub fn from_win_handle_info(
        info: &windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION,
    ) -> Self {
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        let lwt = (((info.ftLastWriteTime.dwHighDateTime as u64) << 32)
            | (info.ftLastWriteTime.dwLowDateTime as u64)) as u128;
        let ct = ((info.ftCreationTime.dwHighDateTime as u64) << 32)
            | (info.ftCreationTime.dwLowDateTime as u64);
        Self {
            size,
            mtime_ns: lwt,
            dev: info.dwFileAttributes as u64,
            ino: ct,
        }
    }

    pub fn from_meta(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Self {
                size: meta.len(),
                mtime_ns,
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Zero extra syscalls on Windows NTFS: WIN32_FILE_ATTRIBUTE_DATA already carries
            // 100ns last_write_time, creation_time, file_size, and file_attributes.
            Self {
                size: meta.len(),
                mtime_ns: meta.last_write_time() as u128,
                dev: meta.file_attributes() as u64,
                ino: meta.creation_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            Self::from_meta_and_id(meta, None)
        }
    }

    pub fn for_path(_path: &Path, meta: &fs::Metadata) -> Self {
        Self::from_meta(meta)
    }
}

/// The complete policy that influences transcoding for cached decoded bytes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DecodePolicy {
    pub(crate) source: Option<String>,
    pub(crate) prefer_source: bool,
    pub(crate) force: bool,
}

impl DecodePolicy {
    pub(crate) fn classify(&self, raw: &[u8]) -> Verdict {
        classify_bytes_with_policy(raw, self.source.as_deref(), self.prefer_source, self.force)
    }
}

#[derive(Debug, Clone)]
pub struct FileSnapshot {
    pub abs_path: PathBuf,
    pub key: String,
    pub stamp: FileStamp,
    pub identity: Option<FileIdentity>,
    pub raw: Arc<Vec<u8>>,
    pub text: Arc<String>,
    pub sha1: String,
    pub verdict: Verdict,
    pub encoding: String,
    pub bom: bool,
    pub eol: LineEndingKind,
    pub config_hint: DecodePolicy,
    /// NTFS change journal USN captured under a write-exclusive handle (`FILE_SHARE_READ | FILE_SHARE_DELETE`).
    /// Only populated when zero external writers held the file open at snapshot time, so a matching live
    /// `(identity, stamp, usn > 0)` under a fresh write-exclusive handle proves unchanged bytes.
    #[cfg(windows)]
    pub usn: Option<i64>,
    /// Lazily populated symbol table validated against this exact snapshot's `stamp` & `sha1`.
    pub symbols: Arc<Mutex<Option<Arc<Vec<SymbolEntry>>>>>,
}

impl FileSnapshot {
    pub fn symbols(&self) -> Arc<Vec<SymbolEntry>> {
        let mut guard = self.symbols.lock();
        if let Some(cached) = guard.as_ref() {
            return Arc::clone(cached);
        }
        let (_, syms) = extract_all_symbols(&self.text, &self.abs_path);
        let arc = Arc::new(syms);
        *guard = Some(Arc::clone(&arc));
        arc
    }
}

/// Pre-validated write payload prepared entirely in memory before touching disk.
pub struct PreparedWrite {
    pub abs_path: PathBuf,
    pub canon_path: PathBuf,
    pub key: String,
    pub existed: bool,
    pub prev_raw: Option<Arc<Vec<u8>>>,
    pub prev_identity: Option<FileIdentity>,
    pub encoded: Arc<Vec<u8>>,
    pub final_text: Option<String>,
    pub config_hint: DecodePolicy,
    pub target_enc: String,
    pub add_bom: bool,
    pub final_eol: LineEndingKind,
    pub durability: DurabilityMode,
    pub auto_commit: bool,
    pub changed: bool,
    pub new_version: String,
    /// On Windows, when the planning read acquired a write-exclusive fence (`FILE_SHARE_READ | FILE_SHARE_DELETE`),
    /// keep it pinned until POSIX rename completes to avoid a second disk read and enable post-unlink ADS auditing.
    #[cfg(windows)]
    pub pinned_source: Option<fs::File>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteOutcome {
    pub applied: bool,
    pub changed: bool,
    pub verified: bool,
    pub committed: bool,
    pub version: String,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub bytes_on_disk: usize,
    pub undo_id: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct UndoEntry {
    pub id: u64,
    pub batch_id: Option<u64>,
    pub op: String,
    pub abs_path: PathBuf,
    pub before: Option<Arc<Vec<u8>>>,
    pub after: Option<Arc<Vec<u8>>>,
    pub after_identity: Option<FileIdentity>,
}

// Internal only. There is no production producer or executor for RenamePair
// in this increment. The normal UndoEntry and MCP reply formats stay intact.
#[derive(Debug, Clone)]
enum JournalRecord {
    Ordinary(UndoEntry),
    #[allow(dead_code)]
    RenamePair(Arc<RenamePair>),
}

/// Proof fields for one future paired reversal. Stream names are exact native
/// UTF-16 units, not lossy labels. These fields do not create or validate proof.
#[derive(Debug)]
#[allow(dead_code)]
struct RenamePair {
    id: u64,
    batch_id: Option<u64>,
    source: PathBuf,
    destination: PathBuf,
    volume_serial: u64,
    file_id: [u8; 16],
    main_bytes: Arc<Vec<u8>>,
    named_streams: Vec<RenameStreamProof>,
}

#[derive(Debug)]
#[allow(dead_code)]
struct RenameStreamProof {
    name: Vec<u16>,
    byte_len: u64,
    sha256: [u8; 32],
}

impl JournalRecord {
    fn id(&self) -> u64 {
        match self {
            Self::Ordinary(entry) => entry.id,
            Self::RenamePair(pair) => pair.id,
        }
    }

    fn batch_id(&self) -> Option<u64> {
        match self {
            Self::Ordinary(entry) => entry.batch_id,
            Self::RenamePair(pair) => pair.batch_id,
        }
    }

    fn affected_paths(&self) -> impl Iterator<Item = &Path> {
        let (first, second) = match self {
            Self::Ordinary(entry) => (entry.abs_path.as_path(), None),
            Self::RenamePair(pair) => (pair.source.as_path(), Some(pair.destination.as_path())),
        };
        std::iter::once(first).chain(second)
    }

    fn ordinary(&self) -> Option<&UndoEntry> {
        match self {
            Self::Ordinary(entry) => Some(entry),
            Self::RenamePair(_) => None,
        }
    }


}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoSummaryItem {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<u64>,
    pub op: String,
    pub path: String,
    pub before_bytes: Option<usize>,
    pub after_bytes: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoOutcomeItem {
    pub id: u64,
    pub op: String,
    pub action: String,
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct EolFixedFile {
    pub path: String,
    pub eol: String,
}

impl EolFixedFile {
    pub fn label(&self) -> String {
        format!("{} -> {}", self.path, self.eol)
    }
}

#[derive(Debug)]
pub struct AutoFixEolOutcome {
    pub files: Vec<EolFixedFile>,
    pub batch_id: Option<u64>,
}

#[derive(Debug)]
pub struct AutoFixEolError {
    pub message: String,
    pub completed: AutoFixEolOutcome,
    pub failed_path: Option<String>,
    /// The failing operation itself reached rename before verification failed.
    pub failed_operation_may_have_mutated: bool,
}

#[derive(Debug)]
struct NormalizeEolError {
    message: String,
    may_have_mutated: bool,
}

impl From<String> for NormalizeEolError {
    fn from(message: String) -> Self {
        Self { message, may_have_mutated: false }
    }
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum UndoTestPoint {
    BeforeStep(usize),
    BeforeRestoreVerification(usize),
    BeforeRemoveVerification(usize),
}

/// Reverse effects confirmed before a failure, plus journaled tickets still
/// present at the time this receipt was created. The latter are not a retry promise.
#[derive(Debug)]
pub struct UndoFailureReceipt {
    pub completed: Vec<UndoOutcomeItem>,
    pub failed_path: PathBuf,
    pub failed_item_id: u64,
    pub failed_operation_may_have_mutated: bool,
    pub remaining_ids: Vec<u64>,
    pub remaining_selector: Option<String>,
    pub touched_paths: Vec<PathBuf>,
}

#[derive(Debug)]
pub struct UndoError {
    pub message: String,
    pub receipt: Option<UndoFailureReceipt>,
}

pub(crate) struct PendingUndo<'a> {
    store: &'a CharsetStore,
    entries: Vec<UndoEntry>,
}

impl<'a> PendingUndo<'a> {
    pub(crate) fn new(store: &'a CharsetStore, capacity: usize) -> Self {
        Self { store, entries: Vec::with_capacity(capacity) }
    }

    pub(crate) fn record(&mut self, entry: UndoEntry) {
        self.entries.push(entry);
    }
}

impl Drop for PendingUndo<'_> {
    fn drop(&mut self) {
        // Publish the completed prefix even when a later operation fails.
        self.store.append_undo_entries(self.entries.drain(..));
    }
}

type InFlightSlot = Arc<(Mutex<Option<Result<Arc<FileSnapshot>, String>>>, Condvar)>;

struct SiblingCacheEntry {
    stamps: Vec<(std::ffi::OsString, u64, u128)>,
    encoding: String,
    eol: Option<LineEndingKind>,
}

/// Metadata hints can miss content changes that preserve size and timestamps.
/// These votes are never used for target identity or write verification.
struct SiblingFileEntry {
    len: u64,
    mtime_ns: u128,
    sampled: bool,
    kind: FileKind,
    encoding: String,
    eol: LineEndingKind,
}

pub struct CharsetStore {
    cache: Arc<Mutex<HashMap<String, Arc<FileSnapshot>>>>,
    cache_bytes: Arc<AtomicU64>,
    /// Optimistic canonical parent-directory hints (`normalized_dir_key -> canonical_dir`),
    /// always verified against live handle canonical path inside the lock.
    parent_dir_canon: Arc<Mutex<HashMap<String, PathBuf>>>,
    in_flight: Arc<Mutex<HashMap<String, InFlightSlot>>>,
    /// Full `.enpin.json` policy (overrides, writeEncoding, force) resolved per path.
    config: Arc<crate::config::ConfigResolver>,
    /// Stamp-validated cache for zero-config sibling inference per `(dirKey, ext, target)`.
    sibling_cache: Arc<Mutex<HashMap<(String, String, String), SiblingCacheEntry>>>,
    /// Per-file classification cache backing sibling inference (path key -> freshness + vote).
    sibling_file_cache: Arc<Mutex<HashMap<PathBuf, SiblingFileEntry>>>,
    /// Cumulative sibling inference scans and physical sibling file reads (regression diagnostics).
    sibling_scans: Arc<std::sync::atomic::AtomicU64>,
    sibling_file_reads: Arc<std::sync::atomic::AtomicU64>,
    /// Global observed SHA-1 baselines per canonical path key (isolated per session).
    baselines: Mutex<HashMap<String, String>>,
    /// Per-caller isolated SHA-1 baselines (`callerId -> pathKey -> sha1`, isolated per session).
    caller_baselines: Mutex<HashMap<String, HashMap<String, String>>>,
    /// Bounded undo journal (evicts whole batch groups atomically, isolated per session).
    journal: Mutex<Vec<JournalRecord>>,
    next_undo_id: AtomicU64,
    next_batch_id: AtomicU64,
    /// Optional runtime defaults (e.g. CLI `--encoding GBK --eol CRLF`).
    pub default_encoding: Option<String>,
    pub default_eol: Option<LineEndingKind>,
    pub prefer_legacy_over_utf8: bool,
}

impl Default for CharsetStore {
    fn default() -> Self {
        Self::new()
    }
}

/// `true` for the two configuration file names whose rewrite invalidates every policy cache.
fn is_config_file_name(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|name| matches!(name, ".enpin.json" | ".pi-charset.json"))
}

/// Assert target is a regular, non-symlink, single-link, writable file before mutating or unlinking.
pub fn assert_writable_regular_target(abs_path: &Path) -> Result<(fs::Metadata, Option<FileIdentity>), String> {
    let meta = fs::symlink_metadata(abs_path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
            } else {
                format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", abs_path.display())
            }
        })?;
    if meta.file_type().is_symlink() {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
    }
    if !meta.is_file() {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
    }
    if meta.permissions().readonly() {
        return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o222) == 0 {
            return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
        }
    }
    let id = file_identity_for_path(abs_path);
    if let Some(ident) = id {
        if ident.nlink > 1 {
            return Err(format!(
                "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
                ident.nlink,
                abs_path.display()
            ));
        }
    }
    Ok((meta, id))
}

/// Open a regular, non-symlink, single-link, writable target ONCE and capture both its `FileStamp`
/// and OS `FileIdentity` from the open handle (1 kernel open total, zero redundant `stat` or `CreateFileW`).
pub fn open_writable_regular_handle(abs_path: &Path) -> Result<(fs::File, FileStamp, Option<FileIdentity>), String> {
    #[cfg(windows)]
    {
        let (file, stamp, id, _) = open_writable_regular_fenced_status(abs_path, false)?;
        Ok((file, stamp, id))
    }
    #[cfg(not(windows))]
    {
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(abs_path).map_err(|e| {
                if e.raw_os_error() == Some(libc::ELOOP) {
                    format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display())
                } else if e.kind() == std::io::ErrorKind::NotFound {
                    format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
                } else if let Err(msg) = assert_writable_regular_target(abs_path) {
                    msg
                } else {
                    format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display())
                }
            })?
        };
        #[cfg(not(unix))]
        let file = fs::File::open(abs_path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display())
            } else {
                format!("[READ_FAILED; not_applied] Cannot open {}: {e}", abs_path.display())
            }
        })?;
        let meta = file
            .metadata()
            .map_err(|e| format!("[WRITE_FAILED; not_applied] Cannot inspect {}: {e}", abs_path.display()))?;
        if !meta.is_file() {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
        }
        if meta.permissions().readonly() {
            return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if (meta.permissions().mode() & 0o222) == 0 {
                return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
            }
            if meta.nlink() > 1 {
                return Err(format!(
                    "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
                    meta.nlink(),
                    abs_path.display()
                ));
            }
        }
        let id = file_identity_for_file(&file);
        let stamp = FileStamp::from_meta_and_id(&meta, id);
        Ok((file, stamp, id))
    }
}

/// Obtain the read stamp and identity from the same handle as the content.
/// On Windows, prefers a write-exclusive share mode (`FILE_SHARE_READ | FILE_SHARE_DELETE`) so the
/// kernel proves zero open writers (preventing NTFS same-handle USN coalescing), automatically
/// falling back to full sharing if an external writer holds the file open.
#[cfg(windows)]
fn open_read_snapshot(path: &Path) -> Result<(fs::File, FileStamp, Option<FileIdentity>, bool), String> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_READ_DATA,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, SYNCHRONIZE,
    };

    let access = FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    let mut write_exclusive = true;
    let mut handle = INVALID_HANDLE_VALUE;
    let mut last_err: u32 = 0;

    let open_res = with_windows_wide_path(path, |wide| {
        // Attempt write-exclusive open first (follows symlinks cleanly without OPEN_REPARSE_POINT).
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                access,
                FILE_SHARE_READ | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if h != INVALID_HANDLE_VALUE && !h.is_null() {
            handle = h;
            return;
        }
        let err = unsafe { GetLastError() };
        last_err = err;
        if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
            return;
        }
        // An external writer or transient scanner holds a conflicting share mode: fall back to
        // shared read mode with bounded retry on transient Windows sharing/delete-pending errors.
        if err == ERROR_SHARING_VIOLATION || is_windows_transient_code(err) {
            write_exclusive = false;
            for &delay in &[0u64, 2, 5, 10, 20] {
                if delay > 0 {
                    std::thread::sleep(Duration::from_millis(delay));
                }
                let h2 = unsafe {
                    CreateFileW(
                        wide.as_ptr(),
                        access,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        FILE_FLAG_BACKUP_SEMANTICS,
                        std::ptr::null_mut(),
                    )
                };
                if h2 != INVALID_HANDLE_VALUE && !h2.is_null() {
                    handle = h2;
                    return;
                }
                let e2 = unsafe { GetLastError() };
                last_err = e2;
                if !is_windows_transient_code(e2) {
                    return;
                }
            }
        }
    });
    if open_res.is_none() {
        return Err(format!("[READ_FAILED; not_applied] Invalid path containing NUL: {}", path.display()));
    }
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        let os_err = std::io::Error::from_raw_os_error(last_err as i32);
        let code = if last_err == ERROR_FILE_NOT_FOUND || last_err == ERROR_PATH_NOT_FOUND {
            "NOT_FOUND"
        } else if path.is_dir() {
            "UNSUPPORTED_FILE"
        } else {
            "READ_FAILED"
        };
        return Err(format!("[{code}; not_applied] Cannot open {}: {os_err}", path.display()));
    }
    let file = unsafe { fs::File::from_raw_handle(handle as _) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle as _, &mut info) } == 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("[READ_FAILED; not_applied] Cannot inspect {}: {err}", path.display()));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", path.display()));
    }
    let id = FileIdentity {
        dev: info.dwVolumeSerialNumber as u64,
        ino: ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
        nlink: info.nNumberOfLinks as u64,
    };
    Ok((file, FileStamp::from_win_handle_info(&info), Some(id), write_exclusive))
}

/// Obtain the read stamp and identity from the same handle as the content.
#[cfg(not(windows))]
fn open_read_snapshot(path: &Path) -> Result<(fs::File, FileStamp, Option<FileIdentity>), String> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let file = opts.open(path).map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            "NOT_FOUND"
        } else if path.is_dir() {
            "UNSUPPORTED_FILE"
        } else {
            "READ_FAILED"
        };
        format!("[{code}; not_applied] Cannot open {}: {e}", path.display())
    })?;
    let meta = file.metadata().map_err(|e| format!("[READ_FAILED; not_applied] Cannot inspect {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", path.display()));
    }
    let stamp = FileStamp::from_meta(&meta);
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        Some(FileIdentity { dev: stamp.dev, ino: stamp.ino, nlink: meta.nlink() })
    };
    #[cfg(not(unix))]
    let id = file_identity_for_file(&file);
    Ok((file, stamp, id))
}

fn read_snapshot_bytes(file: &mut fs::File, stamp: FileStamp, path: &Path) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::with_capacity(stamp.size.min(8 * 1024 * 1024) as usize);
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", path.display()))?;
    Ok(bytes)
}

pub fn open_and_read_writable_regular(abs_path: &Path) -> Result<(Vec<u8>, FileStamp, Option<FileIdentity>), String> {
    open_and_read_writable_regular_observed(abs_path, |_, _| {})
}

/// Opens the target ONCE, reads it, then hands the caller the same handle together with the
/// identity captured from it so observers never need a second `GetFileInformationByHandle`.
fn open_and_read_writable_regular_observed(
    abs_path: &Path, observe: impl FnOnce(&fs::File, Option<FileIdentity>),
) -> Result<(Vec<u8>, FileStamp, Option<FileIdentity>), String> {
    let (mut file, stamp, id) = open_writable_regular_handle(abs_path)?;
    let mut raw = Vec::with_capacity(stamp.size as usize);
    file.read_to_end(&mut raw)
        .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
    observe(&file, id);
    Ok((raw, stamp, id))
}

impl CharsetStore {
    pub fn new() -> Self {
        Self {
            cache: Arc::new(Mutex::new(HashMap::new())),
            cache_bytes: Arc::new(AtomicU64::new(0)),
            parent_dir_canon: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            config: Arc::new(crate::config::ConfigResolver::new(CONFIG_CACHE_TTL)),
            sibling_cache: Arc::new(Mutex::new(HashMap::new())),
            sibling_file_cache: Arc::new(Mutex::new(HashMap::new())),
            sibling_scans: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            sibling_file_reads: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            baselines: Mutex::new(HashMap::new()),
            caller_baselines: Mutex::new(HashMap::new()),
            journal: Mutex::new(Vec::new()),
            next_undo_id: AtomicU64::new(1),
            next_batch_id: AtomicU64::new(1),
            default_encoding: None,
            default_eol: None,
            prefer_legacy_over_utf8: false,
        }
    }

    /// Fork an isolated client session sharing decoded/classified/USN caches, config cache,
    /// sibling caches, and in-flight coalescing while keeping baselines and undo journal private.
    pub fn fork_session(
        &self,
        default_encoding: Option<String>,
        default_eol: Option<LineEndingKind>,
    ) -> Self {
        Self {
            cache: Arc::clone(&self.cache),
            cache_bytes: Arc::clone(&self.cache_bytes),
            parent_dir_canon: Arc::clone(&self.parent_dir_canon),
            in_flight: Arc::clone(&self.in_flight),
            config: Arc::clone(&self.config),
            sibling_cache: Arc::clone(&self.sibling_cache),
            sibling_file_cache: Arc::clone(&self.sibling_file_cache),
            sibling_scans: Arc::clone(&self.sibling_scans),
            sibling_file_reads: Arc::clone(&self.sibling_file_reads),
            baselines: Mutex::new(HashMap::new()),
            caller_baselines: Mutex::new(HashMap::new()),
            journal: Mutex::new(Vec::new()),
            next_undo_id: AtomicU64::new(1),
            next_batch_id: AtomicU64::new(1),
            default_encoding,
            default_eol,
            prefer_legacy_over_utf8: self.prefer_legacy_over_utf8,
        }
    }

    /// Background watcher warm-prefetch: if `abs_path` is already present in the shared cache
    /// (meaning an active session previously read or edited it) and its on-disk stamp/USN changed,
    /// refresh the cached snapshot asynchronously without touching any session baselines or journal.
    pub fn warm_refresh_if_cached(&self, abs_path: &Path) -> bool {
        let norm_key = normalize_path_key(abs_path);
        let is_cached = self.cache.lock().contains_key(&norm_key);
        if !is_cached {
            return false;
        }
        self.inspect_snapshot_cached(abs_path).is_ok()
    }

    pub fn allocate_undo_id(&self) -> u64 {
        self.next_undo_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn allocate_batch_id(&self) -> u64 {
        self.next_batch_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn record_baseline(&self, key: &str, version: &str, caller_id: Option<&str>) {
        self.baselines.lock().insert(key.to_string(), version.to_string());
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            self.caller_baselines
                .lock()
                .entry(cid.to_string())
                .or_default()
                .insert(key.to_string(), version.to_string());
        }
    }

    pub fn remove_baseline(&self, key: &str, caller_id: Option<&str>) {
        self.baselines.lock().remove(key);
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(m) = self.caller_baselines.lock().get_mut(cid) {
                m.remove(key);
            }
        }
    }

    /// Look up observed SHA-1 baseline. When `caller_id` is explicit, consult ONLY that caller's own
    /// receipt map — never fall back to shared `baselines` that another caller may have refreshed.
    pub fn lookup_baseline(&self, key: &str, caller_id: Option<&str>) -> Option<String> {
        if let Some(cid) = caller_id.map(str::trim).filter(|s| !s.is_empty()) {
            return self
                .caller_baselines
                .lock()
                .get(cid)
                .and_then(|m| m.get(key))
                .cloned();
        }
        self.baselines.lock().get(key).cloned()
    }

    pub fn invalidate_config_cache(&self) {
        self.config.invalidate();
    }

    /// Clear all cached snapshots, baselines, caller receipts, sibling caches, and config caches
    /// (used when a host session resets / reloads).
    /// Return cached canonical key for `abs_path` only when present and `raw.len() <= max_bytes`.
    pub fn cached_small_canon_key_for(&self, abs_path: &Path, max_bytes: usize) -> Option<String> {
        let norm = normalize_path_key(abs_path);
        let cache = self.cache.lock();
        cache.get(&norm).filter(|s| s.raw.len() <= max_bytes).map(|s| s.key.clone())
    }

    /// Return cached snapshot for pure in-memory speculative planning (never trusted without live-byte proof under lock).
    #[cfg(windows)]
    pub(crate) fn cached_snapshot_for(&self, abs_path: &Path) -> Option<Arc<FileSnapshot>> {
        let norm = normalize_path_key(abs_path);
        self.cache.lock().get(&norm).cloned()
    }

    /// Return cached effective config rule for `abs_path` (mtime+size revalidated on existing config files).
    #[cfg(windows)]
    pub(crate) fn effective_rule_for(&self, abs_path: &Path) -> Option<EffectiveRule> {
        self.config.effective_rule(abs_path)
    }

    /// Optimistic lock-key hint derived from a previously canonicalized parent directory.
    /// Callers MUST verify `snap.key == lock_key` from the live handle inside the lock and retry on mismatch.
    pub(crate) fn optimistic_lock_key_for(&self, abs_path: &Path) -> Option<String> {
        if let Some(k) = self.cached_canon_key_for(abs_path) {
            return Some(k);
        }
        let parent = abs_path.parent()?;
        let file_name = abs_path.file_name()?;
        let pkey = normalize_path_key(parent);
        let canon_parent = self.parent_dir_canon.lock().get(&pkey)?.clone();
        Some(normalize_path_key(&canon_parent.join(file_name)))
    }

    pub fn clear_session_state(&self) {
        self.cache.lock().clear();
        self.cache_bytes.store(0, Ordering::Relaxed);
        self.parent_dir_canon.lock().clear();
        self.baselines.lock().clear();
        self.caller_baselines.lock().clear();
        self.sibling_cache.lock().clear();
        self.sibling_file_cache.lock().clear();
        self.config.invalidate();
    }

    /// Clear in-memory undo journal entries (for test isolation / session reset).
    pub fn clear_undo_journal(&self) {
        self.journal.lock().clear();
    }

    /// Return a lightweight summary of active undo journal entries (newest first).
    pub fn list_undo_summary(&self) -> Vec<UndoSummaryItem> {
        self.journal
            .lock()
            .iter()
            .rev()
            .filter_map(|rec| rec.ordinary())
            .map(|e| UndoSummaryItem {
                id: e.id,
                batch_id: e.batch_id,
                op: e.op.clone(),
                path: e.abs_path.to_string_lossy().into_owned(),
                before_bytes: e.before.as_ref().map(|b| b.len()),
                after_bytes: e.after.as_ref().map(|b| b.len()),
            })
            .collect()
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        if is_config_file_name(abs_path) {
            self.config.invalidate();
        }
        let key1 = normalize_path_key(abs_path);
        let key2 = canonical_lock_key(abs_path);
        let mut cache = self.cache.lock();
        for k in [key1, key2] {
            if let Some(old) = cache.remove(&k) {
                let sz = (old.raw.len() + old.text.len()) as u64;
                self.cache_bytes
                    .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
            }
        }
    }

    /// Same as `invalidate_path` for a path that is already canonical (undo journal entries store
    /// `PreparedWrite::canon_path`): its normalized key IS its canonical lock key, so the
    /// `canonicalize` round-trip is skipped. Best-effort like `invalidate_path`; every later read
    /// revalidates live bytes, stamp, and identity anyway.
    fn invalidate_canonical_path(&self, canon_path: &Path) {
        if is_config_file_name(canon_path) {
            self.config.invalidate();
        }
        let key = normalize_path_key(canon_path);
        let mut cache = self.cache.lock();
        if let Some(old) = cache.remove(&key) {
            let sz = (old.raw.len() + old.text.len()) as u64;
            self.cache_bytes
                .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
        }
    }

    fn insert_cache(&self, key: String, snap: Arc<FileSnapshot>) {
        if let (Some(raw_parent), Some(canon_parent)) = (Path::new(&key).parent(), snap.abs_path.parent()) {
            let mut pmap = self.parent_dir_canon.lock();
            if pmap.len() >= 512 {
                pmap.clear();
            }
            let raw_pkey = normalize_path_key(raw_parent);
            pmap.entry(raw_pkey).or_insert_with(|| canon_parent.to_path_buf());
        }
        if snap.raw.len() > MAX_SINGLE_CACHE_BYTES {
            return;
        }
        let mem = (snap.raw.len() + snap.text.len()) as u64;
        let mut cache = self.cache.lock();
        if let Some(old) = cache.remove(&key) {
            let old_mem = (old.raw.len() + old.text.len()) as u64;
            self.cache_bytes
                .fetch_sub(old_mem.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
        }
        if cache.len() >= MAX_CACHE_ENTRIES
            || self.cache_bytes.load(Ordering::Relaxed) + mem > MAX_CACHE_BYTES as u64
        {
            cache.clear();
            self.cache_bytes.store(0, Ordering::Relaxed);
        }
        cache.insert(key, snap);
        self.cache_bytes.fetch_add(mem, Ordering::Relaxed);
    }

    /// Read a text file for `enpin_read` (records caller/global read baseline).
    pub fn read_snapshot(
        &self,
        abs_path: &Path,
        caller_id: Option<&str>,
    ) -> Result<Arc<FileSnapshot>, String> {
        let snap = self.inspect_snapshot_cached(abs_path)?;
        self.record_baseline(&snap.key, &snap.sha1, caller_id);
        Ok(snap)
    }

    /// Fast `FileStamp` + config-validated read for read-only inspection (`enpin_check` / `enpin_read`).
    /// NEVER mutates caller or global read baselines!
    pub fn inspect_snapshot_cached(&self, abs_path: &Path) -> Result<Arc<FileSnapshot>, String> {
        self.inspect_snapshot_with_policy(abs_path, self.config_hint_for_file(abs_path))
    }

    /// Single-file explain takes a policy-scoped snapshot and reuses that
    /// snapshot for an optional check-only comparison. Never reopens it.
    pub fn inspect_snapshot_for_explain(&self, abs_path: &Path) -> Result<(Arc<FileSnapshot>, bool), String> {
        self.inspect_snapshot_for_explain_observed(abs_path, |_| {})
    }

    #[cfg(windows)]
    pub fn inspect_snapshot_for_explain_with_stream_notice(
        &self, abs_path: &Path,
    ) -> Result<(Arc<FileSnapshot>, bool, bool, Option<String>), String> {
        let mut has_named_data = false;
        let mut canonical_path = None;
        let (snapshot, encoding_note) = self.inspect_snapshot_for_explain_observed(abs_path, |file| {
            has_named_data = check_named_stream_warning::positive_on_selected_file(file, abs_path);
            if has_named_data {
                canonical_path = check_named_stream_warning::canonical_selected_name(file, abs_path);
            }
        })?;
        Ok((snapshot, encoding_note, has_named_data, canonical_path))
    }

    fn inspect_snapshot_for_explain_observed(
        &self, abs_path: &Path, observe: impl FnMut(&fs::File),
    ) -> Result<(Arc<FileSnapshot>, bool), String> {
        const MAX_ENCODING_DIAGNOSTIC_BYTES: usize = 64 * 1024;
        let rule = self.config.effective_rule(abs_path);
        let snapshot = self.inspect_snapshot_with_observer(abs_path, self.decode_policy(rule.as_ref()), observe)?;
        let different_gbk_text = rule.is_none() && self.default_encoding.is_none() && !self.prefer_legacy_over_utf8
            && !snapshot.raw.is_empty() && snapshot.raw.len() <= MAX_ENCODING_DIAGNOSTIC_BYTES
            && snapshot.verdict.kind == FileKind::Utf8 && !snapshot.bom
            && exact_round_trip(&snapshot.raw, "GBK")
            && decode_strict(&snapshot.raw, "GBK").is_some_and(|text| text != *snapshot.text);
        Ok((snapshot, different_gbk_text))
    }

    fn inspect_snapshot_with_policy(&self, abs_path: &Path, cfg: DecodePolicy) -> Result<Arc<FileSnapshot>, String> {
        self.inspect_snapshot_with_observer(abs_path, cfg, |_| {})
    }

    /// Fast lock-key lookup from warm cache (always re-verified against live handle identity inside the lock).
    pub(crate) fn cached_canon_key_for(&self, abs_path: &Path) -> Option<String> {
        let norm_key = normalize_path_key(abs_path);
        self.cache.lock().get(&norm_key).map(|s| s.key.clone())
    }

    fn inspect_snapshot_with_observer(
        &self, abs_path: &Path, cfg: DecodePolicy, mut observe: impl FnMut(&fs::File),
    ) -> Result<Arc<FileSnapshot>, String> {
        use crate::phase;
        let key = normalize_path_key(abs_path);

        let cached = self.cache.lock().get(&key).cloned();
        // Metadata alone cannot establish byte equality.

        // Bind metadata and bytes to the same object, even if the path changes mid-read.
        #[cfg(windows)]
        let (mut file, stamp, id, write_exclusive) = phase::scope("load:open", || open_read_snapshot(abs_path))?;
        #[cfg(not(windows))]
        let (mut file, stamp, id) = phase::scope("load:open", || open_read_snapshot(abs_path))?;
        if let Some(hit) = cached {
            let _pg = phase::Guard::new("snap:cache_validate");
            // NTFS USN fast path: when both the cached snapshot and this live handle excluded
            // `FILE_SHARE_WRITE` (eliminating same-handle USN coalescing), an identical kernel
            // `(identity, stamp, usn > 0)` proves bytes are unchanged without reading the file.
            #[cfg(windows)]
            if write_exclusive
                && hit.config_hint == cfg
                && hit.identity == id
                && hit.stamp == stamp
            {
                if let Some(cached_usn) = hit.usn.filter(|&u| u > 0) {
                    if read_ntfs_usn(&file) == Some(cached_usn) {
                        observe(&file);
                        return Ok(hit);
                    }
                }
            }
            let live = read_snapshot_bytes(&mut file, stamp, abs_path)?;
            observe(&file);
            if hit.config_hint == cfg && hit.identity == id && hit.stamp == stamp && live == *hit.raw {
                // Post-commit snapshots carry no USN (CloseHandle advances it); the first live
                // write-exclusive validation attaches the kernel USN. Verdict, text, EOL, symbols,
                // and SHA-1 are pure functions of the raw bytes and policy just proven equal.
                #[cfg(windows)]
                if hit.usn.is_none() && write_exclusive {
                    if let Some(live_usn) = read_ntfs_usn(&file) {
                        let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id)
                            .unwrap_or_else(|| canonical_lock_path(abs_path));
                        let upgraded = self.rebind_snapshot_with_usn(&hit, handle_canon, live_usn);
                        self.insert_cache(key, Arc::clone(&upgraded));
                        return Ok(upgraded);
                    }
                }
                return Ok(hit);
            }
            #[cfg(windows)]
            let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id);
            #[cfg(not(windows))]
            let handle_canon: Option<PathBuf> = None;
            #[cfg(windows)]
            let live_usn = if write_exclusive { read_ntfs_usn(&file) } else { None };
            let snap = self.build_snapshot_from_raw_with_canon(
                abs_path,
                handle_canon,
                live,
                stamp,
                id,
                #[cfg(windows)]
                live_usn,
                cfg,
            )?;
            self.insert_cache(key, Arc::clone(&snap));
            return Ok(snap);
        }
        #[cfg(windows)]
        let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id);
        #[cfg(windows)]
        let live_usn = if write_exclusive { read_ntfs_usn(&file) } else { None };
        #[cfg(not(windows))]
        let handle_canon: Option<PathBuf> = None;

        let inflight_key = format!("{key}\0{stamp:?}\0{id:?}\0{cfg:?}");
        let (slot, is_leader) = {
            let mut map = self.in_flight.lock();
            if let Some(existing) = map.get(&inflight_key) {
                (Arc::clone(existing), false)
            } else {
                let s = Arc::new((Mutex::new(None), Condvar::new()));
                map.insert(inflight_key.clone(), Arc::clone(&s));
                (s, true)
            }
        };

        if !is_leader {
            let (lock, cvar) = &*slot;
            let mut guard = lock.lock();
            while guard.is_none() {
                cvar.wait(&mut guard);
            }
            let result = guard.as_ref().unwrap().clone();
            drop(guard);
            if result.is_ok() {
                observe(&file);
            }
            return result;
        }

        // Leader executes the actual single disk read + classify + decode + SHA-1
        let result = phase::scope("snap:load_leader", || {
            let raw = phase::scope("load:read", || read_snapshot_bytes(&mut file, stamp, abs_path))?;
            let snapshot = phase::scope("load:build", || {
                self.build_snapshot_from_raw_with_canon(
                    abs_path,
                    handle_canon,
                    raw,
                    stamp,
                    id,
                    #[cfg(windows)]
                    live_usn,
                    cfg,
                )
            })?;
            observe(&file);
            Ok::<_, String>(snapshot)
        });
        if let Ok(ref snap) = result {
            self.insert_cache(key, Arc::clone(snap));
        }

        self.in_flight.lock().remove(&inflight_key);
        let (lock, cvar) = &*slot;
        *lock.lock() = Some(result.clone());
        cvar.notify_all();
        result
    }

    /// Always reads live bytes from disk via ONE handle for write/edit/patch authorization
    /// (immune to same-size restored-mtime tampering), while reusing cached `verdict`/`eol`/`sha1`/`text`
    /// ONLY when exact live stamp, bytes, AND config match.
    /// NEVER mutates caller or global baselines!
    pub fn inspect_live_for_mutation(&self, abs_path: &Path) -> Result<Arc<FileSnapshot>, String> {
        let cfg = self.config_hint_for_file(abs_path);
        self.inspect_live_for_mutation_with_hint(abs_path, cfg)
    }

    #[cfg(windows)]
    pub(crate) fn inspect_live_for_single_edit_with_stream_fence(
        &self, abs_path: &Path,
    ) -> Result<(Arc<FileSnapshot>, bool), String> {
        let (snap, attached, _pinned) = self.inspect_live_for_single_edit_pinned(abs_path, false)?;
        Ok((snap, attached))
    }

    #[cfg(windows)]
    pub(crate) fn inspect_live_for_single_edit_pinned(
        &self,
        abs_path: &Path,
        pin_for_commit: bool,
    ) -> Result<(Arc<FileSnapshot>, bool, Option<fs::File>), String> {
        use crate::phase;
        let cfg = self.config_hint_for_file(abs_path);
        let norm_key = normalize_path_key(abs_path);

        // Always prefer write-exclusive open so NTFS USN validation proves zero concurrent writers.
        let (mut file, stamp, id, write_exclusive) = phase::scope("live:open_read", || {
            open_writable_regular_fenced_status(abs_path, true)
        })?;
        let attached = plain_stream_verdict(&file)
            .ok_or("[STREAM_CHECK_FAILED; not_applied] Incomplete Windows stream list.")?;
        let cached = self.cache.lock().get(&norm_key).cloned();
        if let Some(ref hit) = cached {
            if write_exclusive
                && hit.identity == id
                && hit.stamp == stamp
                && hit.config_hint == cfg
            {
                if let Some(cached_usn) = hit.usn.filter(|&u| u > 0) {
                    if read_ntfs_usn(&file) == Some(cached_usn) {
                        let pinned = if pin_for_commit { Some(file) } else { None };
                        return Ok((Arc::clone(hit), attached, pinned));
                    }
                }
            }
        }
        let mut raw = Vec::with_capacity(stamp.size as usize);
        file.read_to_end(&mut raw)
            .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
        let live_usn = if write_exclusive { read_ntfs_usn(&file) } else { None };
        if let Some(hit) = cached {
            if hit.identity == id && hit.stamp == stamp && *hit.raw == raw && hit.config_hint == cfg {
                let out = if hit.usn.is_none() {
                    if let Some(u) = live_usn {
                        let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id)
                            .unwrap_or_else(|| canonical_lock_path(abs_path));
                        let upgraded = self.rebind_snapshot_with_usn(&hit, handle_canon, u);
                        self.insert_cache(norm_key, Arc::clone(&upgraded));
                        upgraded
                    } else {
                        hit
                    }
                } else {
                    hit
                };
                let pinned = if pin_for_commit && write_exclusive { Some(file) } else { None };
                return Ok((out, attached, pinned));
            }
        }
        let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id);
        let pinned = if pin_for_commit && write_exclusive { Some(file) } else { None };
        let snap = phase::scope("live:build", || {
            self.build_snapshot_from_raw_with_canon(abs_path, handle_canon, raw, stamp, id, live_usn, cfg)
        })?;
        self.insert_cache(norm_key, Arc::clone(&snap));
        Ok((snap, attached, pinned))
    }

    fn inspect_live_for_mutation_with_hint(
        &self,
        abs_path: &Path,
        cfg: DecodePolicy,
    ) -> Result<Arc<FileSnapshot>, String> {
        self.inspect_live_for_mutation_observed(abs_path, cfg, |_| {})
    }

    fn inspect_live_for_mutation_observed(
        &self,
        abs_path: &Path,
        cfg: DecodePolicy,
        observe: impl FnOnce(&fs::File),
    ) -> Result<Arc<FileSnapshot>, String> {
        use crate::phase;
        let norm_key = normalize_path_key(abs_path);
        #[cfg(windows)]
        {
            let (mut file, stamp, id, write_exclusive) = phase::scope("live:open_read", || {
                open_writable_regular_fenced_status(abs_path, true)
            })?;
            let cached = self.cache.lock().get(&norm_key).cloned();
            if let Some(ref hit) = cached {
                if write_exclusive
                    && hit.identity == id
                    && hit.stamp == stamp
                    && hit.config_hint == cfg
                {
                    if let Some(cached_usn) = hit.usn.filter(|&u| u > 0) {
                        if read_ntfs_usn(&file) == Some(cached_usn) {
                            observe(&file);
                            return Ok(Arc::clone(hit));
                        }
                    }
                }
            }
            let mut raw = Vec::with_capacity(stamp.size as usize);
            file.read_to_end(&mut raw)
                .map_err(|e| format!("[READ_FAILED; not_applied] Cannot read {}: {e}", abs_path.display()))?;
            let live_usn = if write_exclusive { read_ntfs_usn(&file) } else { None };
            observe(&file);
            if let Some(hit) = cached {
                if hit.identity == id && hit.stamp == stamp && *hit.raw == raw && hit.config_hint == cfg {
                    if hit.usn.is_none() {
                        if let Some(u) = live_usn {
                            let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id)
                                .unwrap_or_else(|| canonical_lock_path(abs_path));
                            let upgraded = self.rebind_snapshot_with_usn(&hit, handle_canon, u);
                            self.insert_cache(norm_key, Arc::clone(&upgraded));
                            return Ok(upgraded);
                        }
                    }
                    return Ok(hit);
                }
            }
            let handle_canon = canonical_path_from_handle_fast(&file, abs_path, id);
            let snap = phase::scope("live:build", || {
                self.build_snapshot_from_raw_with_canon(abs_path, handle_canon, raw, stamp, id, live_usn, cfg)
            })?;
            self.insert_cache(norm_key, Arc::clone(&snap));
            Ok(snap)
        }
        #[cfg(not(windows))]
        {
            let (raw, stamp, id) = phase::scope("live:open_read", || {
                open_and_read_writable_regular_observed(abs_path, |file, _id| {
                    observe(file);
                })
            })?;
            if let Some(hit) = self.cache.lock().get(&norm_key).cloned() {
                if hit.identity == id && hit.stamp == stamp && *hit.raw == raw && hit.config_hint == cfg {
                    return Ok(hit);
                }
            }
            let snap = phase::scope("live:build", || {
                self.build_snapshot_from_raw_with_canon(abs_path, None, raw, stamp, id, cfg)
            })?;
            self.insert_cache(norm_key, Arc::clone(&snap));
            Ok(snap)
        }
    }

    /// Re-key an exact-match snapshot under a freshly resolved canonical path and attach `usn`.
    /// Only valid after the caller proved live bytes, stamp, identity, and policy equal the
    /// cached snapshot's; derived fields (including cached symbols) are shared, never recomputed.
    #[cfg(windows)]
    fn rebind_snapshot_with_usn(&self, hit: &FileSnapshot, canon: PathBuf, usn: i64) -> Arc<FileSnapshot> {
        let key = normalize_path_key(&canon);
        Arc::new(FileSnapshot {
            abs_path: canon,
            key,
            stamp: hit.stamp,
            identity: hit.identity,
            raw: Arc::clone(&hit.raw),
            text: Arc::clone(&hit.text),
            sha1: hit.sha1.clone(),
            verdict: hit.verdict.clone(),
            encoding: hit.encoding.clone(),
            bom: hit.bom,
            eol: hit.eol,
            config_hint: hit.config_hint.clone(),
            usn: Some(usn),
            symbols: Arc::clone(&hit.symbols),
        })
    }

    fn build_snapshot_from_raw_with_canon(
        &self,
        abs_path: &Path,
        handle_canon: Option<PathBuf>,
        raw: Vec<u8>,
        stamp: FileStamp,
        identity: Option<FileIdentity>,
        #[cfg(windows)] usn: Option<i64>,
        cfg: DecodePolicy,
    ) -> Result<Arc<FileSnapshot>, String> {
        use crate::phase;
        if is_image_header(&raw) {
            return Err(format!(
                "[BINARY_FILE; not_applied] {} ({}B) is an image file; use a binary reader.",
                abs_path.display(),
                raw.len()
            ));
        }
        let verdict = phase::scope("build:classify", || cfg.classify(&raw));
        if verdict.kind == FileKind::Binary {
            return Err(format!(
                "[BINARY_FILE; not_applied] {} ({}B) contains NUL bytes and cannot be displayed as text.",
                abs_path.display(),
                raw.len()
            ));
        }
        let enc = if verdict.kind == FileKind::Unknown {
            "UTF-8".to_string()
        } else {
            verdict.encoding.clone()
        };
        let text = phase::scope("build:decode", || decode_strict(&raw, &enc))
            .unwrap_or_else(|| String::from_utf8_lossy(&raw).into_owned());
        let eol = phase::scope("build:eol", || detect_line_ending(&raw, &enc));
        let sha1 = phase::scope("build:sha1", || sha1_hex(&raw));
        let bom = verdict.bom;
        let canon = match handle_canon {
            Some(c) => c,
            None => phase::scope("build:canon", || canonical_lock_path(abs_path)),
        };
        let key = normalize_path_key(&canon);

        Ok(Arc::new(FileSnapshot {
            abs_path: canon,
            key,
            stamp,
            identity,
            raw: Arc::new(raw),
            text: Arc::new(text),
            sha1,
            verdict,
            encoding: enc,
            bom,
            eol,
            config_hint: cfg,
            #[cfg(windows)]
            usn,
            symbols: Arc::new(Mutex::new(None)),
        }))
    }

    /// Effective `.enpin.json` source encoding discovery backed by `ConfigResolver`
    /// (deterministically revalidated via config file mtime+size and honoring `overrides`).
    pub fn find_config_hint(&self, path_or_dir: &Path) -> Option<String> {
        self.config.effective_source_encoding(path_or_dir)
    }

    /// Effective encoding policy for a path (`.enpin.json` + `overrides` > CLI `--encoding`), shared with `SearchEngine`.
    pub fn effective_encoding_hint(&self, file_or_dir: &Path) -> Option<String> {
        self.config
            .effective_source_encoding(file_or_dir)
            .or_else(|| self.default_encoding.clone())
    }

    fn decode_policy(&self, rule: Option<&EffectiveRule>) -> DecodePolicy {
        DecodePolicy {
            source: rule.and_then(|r| r.source_encoding.clone()).or_else(|| self.default_encoding.clone()),
            prefer_source: rule.map_or(self.prefer_legacy_over_utf8, |r| {
                // A forced, named GB-family source wins a dual-valid UTF-8 tie.
                // The classifier still requires an exact round trip and handles BOM/NUL first.
                r.prefer_source_over_utf8
                    || (r.force && matches!(r.source_encoding.as_deref(), Some("GBK" | "GB18030")))
            }),
            force: rule.is_some_and(|r| r.force),
        }
    }

    pub(crate) fn config_hint_for_file(&self, abs_file: &Path) -> DecodePolicy {
        self.decode_policy(self.config.effective_rule(abs_file).as_ref())
    }

    pub(crate) fn durability_for(&self, path: &Path) -> DurabilityMode {
        self.config.effective_rule(path).and_then(|rule| rule.durability)
            .unwrap_or_else(DurabilityMode::from_env_default)
    }

    pub fn hashlines_for(&self, path: &Path) -> bool {
        self.config.effective_rule(path).is_some_and(|rule| rule.hashlines)
    }

    /// Metadata-only negative filter used ONLY to skip wasted speculative staging when another
    /// process already modified the file on disk. Never used to skip live byte verification.
    #[cfg(windows)]
    pub(crate) fn matches_live_fast_metadata(path: &Path, expected: FileStamp) -> bool {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileAttributesExW, GetFileExInfoStandard, FILE_ATTRIBUTE_DIRECTORY,
            FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT, WIN32_FILE_ATTRIBUTE_DATA,
        };
        let mut data: WIN32_FILE_ATTRIBUTE_DATA = unsafe { std::mem::zeroed() };
        let ok = with_windows_wide_path(path, |wide| unsafe {
            GetFileAttributesExW(
                wide.as_ptr(),
                GetFileExInfoStandard,
                (&mut data as *mut WIN32_FILE_ATTRIBUTE_DATA).cast(),
            )
        })
        .unwrap_or(0);
        if ok == 0 {
            return false;
        }
        if (data.dwFileAttributes
            & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_READONLY))
            != 0
        {
            return false;
        }
        let size = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
        let mtime_raw = ((data.ftLastWriteTime.dwHighDateTime as u64) << 32)
            | (data.ftLastWriteTime.dwLowDateTime as u64);
        size == expected.size && (mtime_raw as u128) == expected.mtime_ns
    }

    /// Cheap metadata-only check for sync read eligibility (avoids opening large files or symlinks on the JS thread).
    pub fn is_small_regular_for_sync_read(path: &Path, max_bytes: u64) -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileAttributesExW, GetFileExInfoStandard, FILE_ATTRIBUTE_DIRECTORY,
                FILE_ATTRIBUTE_REPARSE_POINT, WIN32_FILE_ATTRIBUTE_DATA,
            };
            let mut data: WIN32_FILE_ATTRIBUTE_DATA = unsafe { std::mem::zeroed() };
            let ok = with_windows_wide_path(path, |wide| unsafe {
                GetFileAttributesExW(
                    wide.as_ptr(),
                    GetFileExInfoStandard,
                    (&mut data as *mut WIN32_FILE_ATTRIBUTE_DATA).cast(),
                )
            })
            .unwrap_or(0);
            if ok == 0 {
                return false;
            }
            if (data.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
                return false;
            }
            let size = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
            size <= max_bytes
        }
        #[cfg(not(windows))]
        {
            match fs::symlink_metadata(path) {
                Ok(m) => m.is_file() && !m.file_type().is_symlink() && m.len() <= max_bytes,
                Err(_) => false,
            }
        }
    }

    pub(crate) fn config_hint_for_dir(&self, dir: &Path) -> DecodePolicy {
        self.decode_policy(self.config.directory_rule(dir).as_ref())
    }

    /// Classify bytes freshly read by diagnostics with the same policy as a file snapshot.
    pub fn classify_file_bytes(&self, abs_file: &Path, raw: &[u8]) -> Verdict {
        self.config_hint_for_file(abs_file).classify(raw)
    }

    /// Cumulative `(sibling inference scans, physical sibling file reads)`.
    /// Regression diagnostics only; never affects inference outcomes.
    #[doc(hidden)]
    pub fn sibling_io_stats(&self) -> (u64, u64) {
        (
            self.sibling_scans.load(Ordering::Relaxed),
            self.sibling_file_reads.load(Ordering::Relaxed),
        )
    }

    pub fn effective_encoding_hint_for_file(&self, abs_file: &Path) -> Option<String> {
        self.config
            .effective_source_encoding_for_file(abs_file)
            .or_else(|| self.default_encoding.clone())
    }

    pub fn effective_encoding_hint_for_dir(&self, abs_dir: &Path) -> Option<String> {
        self.config
            .effective_source_encoding_for_dir(abs_dir)
            .or_else(|| self.default_encoding.clone())
    }

    pub fn has_overrides_for_dir(&self, dir: &Path) -> bool {
        self.config.has_overrides_for_dir(dir)
    }

    /// Infer dominant legacy encoding and EOL from sibling files in `dir` for new/pure-ASCII files.
    /// Kept for callers without a target file; target-aware writes use
    /// `infer_sibling_convention_for_target` so the write target never votes for itself.
    pub fn infer_sibling_convention(&self, dir: &Path, ext: &str) -> (String, Option<LineEndingKind>) {
        self.infer_sibling_convention_for_target(dir, ext, None)
    }

    /// Zero-config sibling inference for the write target named `exclude_base` in `dir`, mirroring
    /// `inferFromSiblings` in `src/config.ts`: the target itself is never a candidate; hidden files
    /// and binary-skip extensions are skipped; same-extension-group siblings are preferred so
    /// unrelated UTF-8 docs never outvote legacy C-family sources. Results are cached per
    /// `(dir, ext, target)` and revalidated against the selected siblings' `(len, mtime)` stamps;
    /// a per-file classification cache then re-reads only the siblings whose stamp changed, so a
    /// directory where only the target changed costs one `read_dir` and zero sibling file reads.
    pub fn infer_sibling_convention_for_target(
        &self,
        dir: &Path,
        ext: &str,
        exclude_base: Option<&str>,
    ) -> (String, Option<LineEndingKind>) {
        use crate::phase;
        let _ptotal = phase::Guard::new("sibling:total");
        if SIBLING_UTF8_NATIVE_EXT.contains(&ext) {
            return ("UTF-8".into(), None);
        }
        if let Some(cfg_enc) = self.effective_encoding_hint_for_dir(dir) {
            return (cfg_enc, self.default_eol);
        }
        // Select candidates from directory entries (dirent metadata on Windows comes from the
        // enumeration itself, so collecting it costs no extra syscalls there).
        let mut eligible: Vec<(PathBuf, std::ffi::OsString, String, u64, u128)> = Vec::new();
        if let Ok(rd) = fs::read_dir(dir) {
            for entry in rd.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with('.') {
                    continue;
                }
                if exclude_base.is_some_and(|excl| name_str == excl) {
                    continue;
                }
                let cand_ext = name_str
                    .rsplit_once('.')
                    .map(|(_, e)| e.to_ascii_lowercase())
                    .unwrap_or_default();
                if SIBLING_BINARY_SKIP_EXT.contains(&cand_ext.as_str()) {
                    continue;
                }
                // Some filesystems cannot report the type from the dirent alone; fall back to a stat.
                let is_file = match entry.file_type() {
                    Ok(ft) if ft.is_file() => true,
                    Ok(ft) if ft.is_dir() || ft.is_symlink() => false,
                    _ => entry.metadata().map(|m| m.is_file()).unwrap_or(false),
                };
                if !is_file {
                    continue;
                }
                let Ok(meta) = entry.metadata() else { continue };
                let len = meta.len();
                if len == 0 || len > 256 * 1024 {
                    continue;
                }
                let mtime_ns = FileStamp::from_meta(&meta).mtime_ns;
                eligible.push((entry.path(), name, cand_ext, len, mtime_ns));
            }
        }
        // Prefer same-extension-group siblings exclusively when present (TS parity).
        // Each candidate carries its lowercased name once: sorting compares those keys instead of
        // allocating two fresh strings per comparison, which is O(n log n) allocations otherwise.
        type Sibling = (PathBuf, std::ffi::OsString, String, u64, u128);
        let same_group: Vec<&Sibling> = eligible
            .iter()
            .filter(|(_, _, cand_ext, _, _)| same_ext_group(cand_ext, ext))
            .collect();
        let pool: Vec<&Sibling> = if !same_group.is_empty() {
            same_group
        } else {
            let legacy_pool: Vec<&Sibling> = eligible
                .iter()
                .filter(|(_, _, cand_ext, _, _)| !SIBLING_UTF8_NATIVE_EXT.contains(&cand_ext.as_str()))
                .collect();
            if !legacy_pool.is_empty() {
                legacy_pool
            } else {
                eligible.iter().collect()
            }
        };
        let mut selected: Vec<(String, &Sibling)> = pool
            .into_iter()
            .map(|e| (e.1.to_string_lossy().to_lowercase(), e))
            .collect();
        selected.sort_by(|a, b| a.0.cmp(&b.0));
        selected.truncate(16);

        let cache_key = (
            normalize_path_key(dir),
            ext.to_string(),
            exclude_base.unwrap_or("").to_string(),
        );
        // Stamp comparison borrows the selected names; owned copies exist only on a cache miss.
        let stamps_current = |stamps: &[(std::ffi::OsString, u64, u128)]| {
            stamps.len() == selected.len()
                && stamps.iter().zip(selected.iter()).all(|((name, len, mtime), (_, e))| {
                    name == &e.1 && *len == e.3 && *mtime == e.4
                })
        };
        if let Some(hit) = self.sibling_cache.lock().get(&cache_key) {
            if stamps_current(&hit.stamps) {
                return (hit.encoding.clone(), hit.eol);
            }
        }
        self.sibling_scans.fetch_add(1, Ordering::Relaxed);

        let mut enc_votes: HashMap<String, usize> = HashMap::new();
        let mut crlf_votes = 0usize;
        let mut lf_votes = 0usize;
        let mut complete = true;
        {
            let _pg = phase::Guard::new("sibling:read_classify");
            for (_, e) in &selected {
                let (p, len, mtime) = (&e.0, &e.3, &e.4);
                let file_key = p.clone();
                let cache = self.sibling_file_cache.lock();
                let fresh = cache.get(&file_key).filter(|e| e.len == *len && e.mtime_ns == *mtime);
                let vote = match fresh {
                    Some(e) => (e.sampled, e.kind, e.encoding.clone(), e.eol),
                    None => {
                        drop(cache);
                        // Reuse our own warm snapshot cache when it already holds the exact
                        // `(len, mtime)` under default zero-config policy, avoiding redundant
                        // disk reads and Defender scans on freshly committed siblings.
                        let snap_vote = {
                            let snap_key = normalize_path_key(p);
                            let scache = self.cache.lock();
                            scache.get(&snap_key).and_then(|s| {
                                if s.stamp.size == *len
                                    && s.stamp.mtime_ns == *mtime
                                    && s.config_hint.source.is_none()
                                    && !s.config_hint.prefer_source
                                    && !s.config_hint.force
                                {
                                    let sampled = !matches!(s.verdict.kind, FileKind::Binary | FileKind::Unknown);
                                    Some((sampled, s.verdict.kind, s.verdict.encoding.clone(), s.eol))
                                } else {
                                    None
                                }
                            })
                        };
                        if let Some((sampled, kind, enc, eol)) = snap_vote {
                            let entry = SiblingFileEntry {
                                len: *len,
                                mtime_ns: *mtime,
                                sampled,
                                kind,
                                encoding: enc.clone(),
                                eol: if sampled { eol } else { LineEndingKind::NONE },
                            };
                            let mut cache = self.sibling_file_cache.lock();
                            if cache.len() >= 4096 {
                                cache.clear();
                            }
                            cache.insert(file_key, entry);
                            if !sampled {
                                continue;
                            }
                            (true, kind, enc, eol)
                        } else {
                            let raw = match fs::read(p) {
                                Ok(raw) => raw,
                                Err(_) => {
                                    complete = false;
                                    continue;
                                }
                            };
                            self.sibling_file_reads.fetch_add(1, Ordering::Relaxed);
                            let v = classify_bytes(&raw, None, false);
                            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                                let entry = SiblingFileEntry {
                                    len: *len,
                                    mtime_ns: *mtime,
                                    sampled: false,
                                    kind: v.kind,
                                    encoding: v.encoding.clone(),
                                    eol: LineEndingKind::NONE,
                                };
                                let mut cache = self.sibling_file_cache.lock();
                                if cache.len() >= 4096 {
                                    cache.clear();
                                }
                                cache.insert(file_key, entry);
                                continue;
                            }
                            let eol = detect_line_ending(&raw, &v.encoding);
                            let entry = SiblingFileEntry {
                                len: *len,
                                mtime_ns: *mtime,
                                sampled: true,
                                kind: v.kind,
                                encoding: v.encoding.clone(),
                                eol,
                            };
                            let mut cache = self.sibling_file_cache.lock();
                            if cache.len() >= 4096 {
                                cache.clear();
                            }
                            cache.insert(file_key, entry);
                            (true, v.kind, v.encoding, eol)
                        }
                    }
                };
                if !vote.0 {
                    continue;
                }
                if vote.1 != FileKind::Ascii {
                    *enc_votes.entry(vote.2).or_insert(0) += 1;
                }
                match vote.3 {
                    LineEndingKind::CRLF => crlf_votes += 1,
                    LineEndingKind::LF => lf_votes += 1,
                    _ => {}
                }
            }
        }
        let best_enc = enc_votes
            .into_iter()
            // Prefer legacy over UTF-8 on a tie, then use a stable encoding order.
            .max_by(|(a, na), (b, nb)| {
                na.cmp(nb)
                    .then_with(|| (b == "UTF-8").cmp(&(a == "UTF-8")))
                    .then_with(|| b.cmp(a))
            })
            .map(|(e, _)| e)
            .unwrap_or_else(|| "UTF-8".into());
        let best_eol = if crlf_votes > lf_votes {
            Some(LineEndingKind::CRLF)
        } else if lf_votes > crlf_votes {
            Some(LineEndingKind::LF)
        } else {
            self.default_eol
        };
        if !complete {
            return (best_enc, best_eol);
        }
        let mut sc = self.sibling_cache.lock();
        if sc.len() >= 512 {
            sc.clear();
        }
        sc.insert(
            cache_key,
            SiblingCacheEntry {
                stamps: selected
                    .iter()
                    .map(|(_, e)| (e.1.clone(), e.3, e.4))
                    .collect(),
                encoding: best_enc.clone(),
                eol: best_eol,
            },
        );
        (best_enc, best_eol)
    }

    /// Gate 1/2/3 encoding-safe atomic write with cooperative cross-process locking.
    pub fn write_file_safe(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        let validated = validate_writable_path(abs_path)?;
        let canon = canonical_lock_path(&validated);
        let key = normalize_path_key(&canon);
        crate::lock::with_locked_canonical_keys(&[key], || {
            self.write_file_locked(&validated, utf8_content, expected_version, caller_id, batch_id, op_name)
        })
    }

    /// Prepare a write completely in memory (version check, caller baseline check, Gate 3, Gate 1 encoding)
    /// without mutating disk. Optionally accepts an already-loaded live `FileSnapshot` to avoid a second read!
    pub(crate) fn prepare_write_locked(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        live_snap: Option<Arc<FileSnapshot>>,
    ) -> Result<PreparedWrite, String> {
        self.prepare_write_locked_inner(
            abs_path,
            std::borrow::Cow::Borrowed(utf8_content),
            expected_version,
            caller_id,
            live_snap,
            false,
            |_| {},
        )
    }

    /// Owned-string variant eliminating an extra megabyte-scale String copy into `final_text` and
    /// optionally deferring SHA-1 computation until under-lock I/O overlap.
    pub(crate) fn prepare_write_locked_owned(
        &self,
        abs_path: &Path,
        utf8_content: String,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        live_snap: Option<Arc<FileSnapshot>>,
        defer_sha1: bool,
    ) -> Result<PreparedWrite, String> {
        self.prepare_write_locked_inner(
            abs_path,
            std::borrow::Cow::Owned(utf8_content),
            expected_version,
            caller_id,
            live_snap,
            defer_sha1,
            |_| {},
        )
    }

    #[cfg(windows)]
    fn prepare_write_locked_observed(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        live_snap: Option<Arc<FileSnapshot>>,
        observe: impl FnOnce(&fs::File),
    ) -> Result<PreparedWrite, String> {
        self.prepare_write_locked_inner(
            abs_path,
            std::borrow::Cow::Borrowed(utf8_content),
            expected_version,
            caller_id,
            live_snap,
            false,
            observe,
        )
    }

    fn prepare_write_locked_inner(
        &self,
        abs_path: &Path,
        utf8_content_cow: std::borrow::Cow<'_, str>,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        live_snap: Option<Arc<FileSnapshot>>,
        defer_sha1: bool,
        observe: impl FnOnce(&fs::File),
    ) -> Result<PreparedWrite, String> {
        let utf8_content: &str = utf8_content_cow.as_ref();
        use crate::phase;
        let _ptotal = phase::Guard::new("prep:total");
        let validated = validate_writable_path(abs_path)?;
        let configured = phase::scope("prep:config_rule", || self.config.effective_rule(&validated));
        let config_hint = self.decode_policy(configured.as_ref());
        let (existed, snap_opt, canon_path, key, actual_version, prev_raw) = if let Some(snap) = live_snap {
            let c = snap.abs_path.clone();
            let k = snap.key.clone();
            let v = snap.sha1.clone();
            let r = Arc::clone(&snap.raw);
            (true, Some(snap), c, k, v, Some(r))
        } else {
            match phase::scope("prep:inspect_live", || self.inspect_live_for_mutation_observed(&validated, config_hint.clone(), observe)) {
                Ok(snap) => {
                    let c = snap.abs_path.clone();
                    let k = snap.key.clone();
                    let v = snap.sha1.clone();
                    let r = Arc::clone(&snap.raw);
                    (true, Some(snap), c, k, v, Some(r))
                }
                Err(e) if e.starts_with("[NOT_FOUND;") => {
                    let c = canonical_lock_path(&validated);
                    let k = normalize_path_key(&c);
                    (false, None, c, k, "absent".to_string(), None)
                }
                Err(e) => return Err(e),
            }
        };

        // Request-level `expectedVersion` and strict per-caller baseline check
        if let Some(exp) = expected_version {
            if actual_version != exp {
                return Err(format!(
                    "[STALE_VERSION; not_applied] Refused to write {}: expectedVersion={exp} does not match on-disk version ({actual_version}). Re-read before writing.",
                    validated.display()
                ));
            }
        } else if let Some(obs) = self.lookup_baseline(&key, caller_id) {
            if obs != actual_version {
                return Err(format!(
                    "[STALE_READ; not_applied] File {} changed externally since last read (expected {obs}, disk {actual_version}). Re-read before writing.",
                    validated.display()
                ));
            }
        }

        // Effective policy: the nearest `.enpin.json` rule when one applies, otherwise an
        // adaptive rule from the file's own bytes (zero-config). One write contract with the Node
        // reference: detected encodings are kept unless a migration intent is declared, and only `force`
        // authorizes a rewrite the existing bytes cannot survive losslessly.
        let ext = validated.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        let ascii_or_new = snap_opt.as_ref().map(|s| s.verdict.kind == FileKind::Ascii).unwrap_or(true);
        let (sib_enc, sib_eol) = if ascii_or_new && configured.is_none() {
            // The write target never votes for itself (TS parity: `excludeBase`).
            let target_base = validated.file_name().and_then(|n| n.to_str());
            let (e, l) = phase::scope(
                "prep:sibling_scan",
                || self.infer_sibling_convention_for_target(validated.parent().unwrap_or(&validated), &ext, target_base),
            );
            (Some(e), l)
        } else {
            (None, None)
        };
        let pref = configured.or_else(|| {
            let source = match &snap_opt {
                Some(s) if s.verdict.kind != FileKind::Ascii => s.verdict.encoding.clone(),
                _ => sib_enc.clone().filter(|e| e != "UTF-8").or_else(|| self.default_encoding.clone()).unwrap_or_else(|| "UTF-8".to_string()),
            };
            Some(EffectiveRule::adaptive(&source, if snap_opt.is_none() { sib_eol.or(self.default_eol) } else { None }))
        });
        let rule = pref.unwrap_or_else(|| EffectiveRule::adaptive("UTF-8", self.default_eol));
        let is_adaptive = rule.config_dir.is_none() && self.default_encoding.is_none();
        let target = rule
            .write_encoding
            .clone()
            .or_else(|| rule.source_encoding.clone())
            .or_else(|| self.default_encoding.clone())
            .unwrap_or_else(|| "UTF-8".to_string());

        // Gate 3: binary, unknown, cross-family ambiguous (under a declared preference) and mixed EOL.
        let (target_enc, add_bom, target_eol) = match &snap_opt {
            None => (target.clone(), bom_flag_for(&target, false, utf8_content), rule.new_file_line_ending.unwrap_or(LineEndingKind::NONE)),
            Some(snap) => {
                let v = &snap.verdict;
                if v.kind == FileKind::Binary {
                    return Err(format!("[BINARY_FILE; not_applied] Gate 3 refused binary file: {}", validated.display()));
                }
                if v.kind == FileKind::Unknown {
                    return Err(format!("[UNKNOWN_ENCODING; not_applied] Gate 3 refused unknown encoding: {}", validated.display()));
                }
                if v.cross_family_ambiguous && is_adaptive && !rule.force
                    && snap.text.chars().filter(|c| !c.is_ascii()).ne(utf8_content.chars().filter(|c| !c.is_ascii()))
                {
                    return Err(format!(
                        "[AMBIGUOUS_ENCODING; not_applied] Gate 3 refused cross-family ambiguous file ({}): {}",
                        v.candidates.join("/"),
                        validated.display()
                    ));
                }
                if snap.eol == LineEndingKind::MIXED {
                    return Err(format!(
                        "[MIXED_EOL; not_applied] Refused to write {}: file contains mixed CRLF and LF line endings. Normalize via Enpin MCP fix(action='normalize_eol') first.",
                        validated.display()
                    ));
                }
                match v.kind {
                    FileKind::Ascii => (target.clone(), bom_flag_for(&target, false, utf8_content), snap.eol),
                    FileKind::Utf8 | FileKind::Utf8Bom => {
                        let wants_other = target != "UTF-8";
                        let may_convert = rule.force || !rule.protect_utf8;
                        if wants_other && may_convert {
                            reject_if_bom_into_gb(utf8_content, &target, rule.force)?;
                            (target.clone(), bom_flag_for(&target, false, utf8_content), snap.eol)
                        } else {
                            ("UTF-8".to_string(), v.kind == FileKind::Utf8Bom, snap.eol)
                        }
                    }
                    FileKind::Utf16le | FileKind::Utf16be => {
                        let keep = v.encoding.clone();
                        let force_convert = rule.force && target != keep;
                        let enc = if force_convert { target.clone() } else { keep };
                        let bom = matches!(enc.as_str(), "UTF-16LE" | "UTF-16BE");
                        (enc, bom, snap.eol)
                    }
                    FileKind::Cjk | FileKind::Config => {
                        let detected = if rule.write_intent.is_none() { Some(v.encoding.clone()) } else { None };
                        let enc = detected.clone().unwrap_or_else(|| target.clone());
                        let already_verified_codec = enc == v.encoding || v.candidates.iter().any(|c| c == &enc);
                        if !rule.force && !already_verified_codec && !exact_round_trip(prev_raw.as_deref().map(Vec::as_slice).unwrap_or(&[]), &enc) {
                            return Err(format!(
                                "[GATE3_REJECTED; not_applied] 拒写 {}：磁盘字节判定为 {}，目标写编码 {}{}无法无损表示原文件字节（逐字节回环不相等）。若需强制转换，请在该 pattern 上设置 \"force\": true。",
                                validated.display(),
                                v.encoding,
                                enc,
                                rule.matched_pattern.as_deref().map(|p| format!("（来自 override \"{p}\"）")).unwrap_or_default()
                            ));
                        }
                        let bom = bom_flag_for(&enc, v.bom, utf8_content);
                        (enc, bom, snap.eol)
                    }
                    _ => (v.encoding.clone(), v.bom, snap.eol),
                }
            }
        };

        // Gate 3: reject leading U+FEFF (BOM) headed into a GB-family codec across ALL branches unless forced;
        // always strip leading U+FEFF before encoding when add_bom is true (re-added at byte level by encode_strict)
        // or when force-converting into GB so callers never get double BOMs or Gate 1 U+FEFF failures.
        reject_if_bom_into_gb(utf8_content, &target_enc, rule.force)?;
        let strip_leading_bom = content_starts_with_bom(utf8_content)
            && (add_bom || (rule.force && matches!(target_enc.as_str(), "GBK" | "GB18030" | "GB2312")));
        let content_for_encode = if strip_leading_bom {
            utf8_content.strip_prefix('\u{feff}').unwrap_or(utf8_content)
        } else {
            utf8_content
        };

        // Gate 1: restore EOL & strict lossless encoding under the configured unmappable policy.
        let restored = restore_line_endings_cow(content_for_encode, target_eol);
        let (target_enc, encoded, escaped_text) = phase::scope("prep:encode", || self.encode_with_policy(&restored, &target_enc, add_bom, &rule)).map_err(|e| {
            format!("[UNMAPPABLE; not_applied] Gate 1 refused write to {} ({target_enc}): {e}", validated.display())
        })?;

        let changed = match &prev_raw {
            Some(prev) => prev.as_slice() != encoded.as_slice(),
            None => true,
        };
        let new_version = if !changed {
            actual_version
        } else if defer_sha1 {
            String::new()
        } else {
            sha1_hex(&encoded)
        };
        let final_eol = if !changed {
            target_eol
        } else {
            detect_line_ending(&encoded, &target_enc)
        };
        let final_text = if changed {
            if let Some(escaped) = escaped_text {
                Some(escaped)
            } else {
                match restored {
                    std::borrow::Cow::Owned(s) => Some(s),
                    std::borrow::Cow::Borrowed(s) => {
                        if !strip_leading_bom {
                            match utf8_content_cow {
                                std::borrow::Cow::Owned(owned) => Some(owned),
                                std::borrow::Cow::Borrowed(_) => Some(s.to_owned()),
                            }
                        } else {
                            Some(s.to_owned())
                        }
                    }
                }
            }
        } else {
            None
        };

        let durability = rule.durability.unwrap_or_else(DurabilityMode::from_env_default);
        Ok(PreparedWrite {
            abs_path: validated,
            canon_path,
            key,
            existed,
            prev_raw,
            prev_identity: snap_opt.as_ref().and_then(|snap| snap.identity),
            encoded: Arc::new(encoded),
            final_text,
            config_hint,
            target_enc,
            add_bom,
            final_eol,
            durability,
            auto_commit: rule.auto_commit,
            changed,
            new_version,
            #[cfg(windows)]
            pinned_source: None,
        })
    }

    /// Commit an already-validated `PreparedWrite` atomically with `sync_all`, Gate 2 read-back verification,
    /// warm cache population, and identity-recorded undo journaling.
    pub(crate) fn commit_prepared_write_locked(
        &self,
        plan: PreparedWrite,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
        record_undo: impl FnOnce(UndoEntry),
    ) -> Result<WriteOutcome, String> {
        self.commit_staged_write_locked(plan, None, caller_id, batch_id, op_name, record_undo)
    }

    /// Commit an already-validated `PreparedWrite`, optionally reusing a pre-staged & synced temp file.
    pub(crate) fn commit_staged_write_locked(
        &self,
        plan: PreparedWrite,
        staged_tmp: Option<StagedFile>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
        record_undo: impl FnOnce(UndoEntry),
    ) -> Result<WriteOutcome, String> {
        use crate::phase;
        if !plan.changed {
            drop(staged_tmp);
            self.record_baseline(&plan.key, &plan.new_version, caller_id);
            return Ok(WriteOutcome {
                applied: false,
                changed: false,
                verified: true,
                committed: false,
                version: plan.new_version,
                encoding: plan.target_enc,
                bom: plan.add_bom,
                eol: plan.final_eol.as_str().to_string(),
                bytes_on_disk: plan.encoded.len(),
                undo_id: None,
            });
        }

        let prev_slice = plan.prev_raw.as_deref().map(Vec::as_slice);
        let wal_guard = wal_recovery::begin_mutation_wal(&plan.abs_path, op_name, prev_slice, Some(plan.encoded.as_slice()))?;
        #[cfg(windows)]
        let pinned_source = plan.pinned_source;
        let staged_id = if let Some(tmp_path) = staged_tmp {
            phase::scope("commit:staged_replace", || {
                finalize_staged_replace_with_pinned(
                    tmp_path,
                    &plan.abs_path,
                    Some(plan.key.as_str()),
                    prev_slice,
                    plan.prev_identity,
                    #[cfg(windows)]
                    pinned_source,
                )
            })?
        } else {
            if !plan.existed {
                if let Some(parent) = plan.abs_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("[WRITE_FAILED; not_applied] Failed creating parent dir: {e}"))?;
                }
            }
            phase::scope("commit:replace_with_identity", || {
                replace_with_identity_and_durability_pinned_arc(
                    &plan.abs_path,
                    Some(plan.key.as_str()),
                    Arc::clone(&plan.encoded),
                    prev_slice,
                    plan.prev_identity,
                    plan.durability,
                    #[cfg(windows)]
                    pinned_source,
                )
            })?
        };

        // Gate 2 post-write verification (single handle read + OS FileStamp & FileIdentity query)
        let (after_stamp, after_identity, _after_usn) = phase::scope("commit:verify_gate2", || {
            verify_written_bytes_identity_and_usn(&plan.abs_path, plan.encoded.as_slice(), staged_id)
        })
        .map_err(|e| {
            self.invalidate_path(&plan.abs_path);
            e
        })?;
        if let Some(wal) = wal_guard {
            wal.mark_committed();
        }
        let bytes_on_disk = plan.encoded.len();
        let encoded_arc = plan.encoded;
        let new_version = if plan.new_version.is_empty() {
            sha1_hex(&encoded_arc)
        } else {
            plan.new_version
        };
        let undo_id = self.allocate_undo_id();
        record_undo(UndoEntry {
            id: undo_id,
            batch_id,
            op: op_name.to_string(),
            abs_path: plan.canon_path.clone(),
            before: plan.prev_raw,
            after: Some(Arc::clone(&encoded_arc)),
            after_identity,
        });

        let is_config = plan.abs_path.file_name().and_then(|n| n.to_str()).is_some_and(|name| matches!(name, ".enpin.json" | ".pi-charset.json"));
        if is_config {
            self.invalidate_path(&plan.abs_path);
        } else {
            let verdict = plan.config_hint.classify(&encoded_arc);
            if matches!(verdict.kind, FileKind::Binary | FileKind::Unknown) {
                self.invalidate_path(&plan.abs_path);
            } else {
                let enc = verdict.encoding.clone();
                let text_str = match plan.final_text {
                    Some(t) if verdict.bom == plan.add_bom && (verdict.kind == FileKind::Ascii || enc == plan.target_enc) => t,
                    _ => decode_strict(&encoded_arc, &enc)
                        .unwrap_or_else(|| String::from_utf8_lossy(&encoded_arc).into_owned()),
                };
                let snap = Arc::new(FileSnapshot {
                    abs_path: plan.canon_path,
                    key: plan.key.clone(),
                    stamp: after_stamp,
                    identity: after_identity,
                    raw: encoded_arc,
                    text: Arc::new(text_str),
                    sha1: new_version.clone(),
                    bom: verdict.bom,
                    verdict,
                    encoding: enc,
                    eol: plan.final_eol,
                    config_hint: plan.config_hint,
                    #[cfg(windows)]
                    usn: _after_usn,
                    symbols: Arc::new(Mutex::new(None)),
                });
                let raw_key = normalize_path_key(&plan.abs_path);
                self.insert_cache(raw_key.clone(), Arc::clone(&snap));
                if raw_key != plan.key {
                    if let Some(old) = self.cache.lock().remove(&plan.key) {
                        let sz = (old.raw.len() + old.text.len()) as u64;
                        self.cache_bytes
                            .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
                    }
                }
            }
        }
        self.record_baseline(&plan.key, &new_version, caller_id);

        Ok(WriteOutcome {
            applied: true,
            changed: true,
            verified: true,
            committed: false,
            version: new_version,
            encoding: plan.target_enc,
            bom: plan.add_bom,
            eol: plan.final_eol.as_str().to_string(),
            bytes_on_disk,
            undo_id: Some(undo_id),
        })
    }

    /// Commit an already-staged and pre-guarded `PreparedWrite` on Windows where staging ran in
    /// parallel with live byte/identity verification and ADS hardlink guard creation under lock.
    #[cfg(windows)]
    pub(crate) fn commit_pre_staged_and_guarded_locked(
        &self,
        plan: PreparedWrite,
        stage: StagedFile,
        old_pinned: fs::File,
        ads_guard: Option<AdsGuard>,
        named_streams_possible: bool,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
        record_undo: impl FnOnce(UndoEntry),
    ) -> Result<WriteOutcome, String> {
        use crate::phase;
        let prev_slice = plan.prev_raw.as_deref().map(Vec::as_slice);
        let wal_guard = wal_recovery::begin_mutation_wal(&plan.abs_path, op_name, prev_slice, Some(plan.encoded.as_slice()))?;
        let staged_id = phase::scope("commit:staged_replace", || {
            finalize_pre_guarded_replace(
                stage,
                &plan.abs_path,
                Some(plan.key.as_str()),
                prev_slice,
                plan.prev_identity,
                old_pinned,
                ads_guard,
                named_streams_possible,
            )
        })?;
        let (after_stamp, after_identity, _after_usn) = phase::scope("commit:verify_gate2", || {
            verify_written_bytes_identity_and_usn(&plan.abs_path, plan.encoded.as_slice(), staged_id)
        })
        .map_err(|e| {
            self.invalidate_path(&plan.abs_path);
            e
        })?;
        if let Some(wal) = wal_guard {
            wal.mark_committed();
        }
        let bytes_on_disk = plan.encoded.len();
        let encoded_arc = plan.encoded;
        let new_version = if plan.new_version.is_empty() {
            sha1_hex(&encoded_arc)
        } else {
            plan.new_version
        };
        let undo_id = self.allocate_undo_id();
        record_undo(UndoEntry {
            id: undo_id,
            batch_id,
            op: op_name.to_string(),
            abs_path: plan.canon_path.clone(),
            before: plan.prev_raw,
            after: Some(Arc::clone(&encoded_arc)),
            after_identity,
        });

        let is_config = plan.abs_path.file_name().and_then(|n| n.to_str()).is_some_and(|name| matches!(name, ".enpin.json" | ".pi-charset.json"));
        if is_config {
            self.invalidate_path(&plan.abs_path);
        } else {
            let verdict = plan.config_hint.classify(&encoded_arc);
            if matches!(verdict.kind, FileKind::Binary | FileKind::Unknown) {
                self.invalidate_path(&plan.abs_path);
            } else {
                let enc = verdict.encoding.clone();
                let text_str = match plan.final_text {
                    Some(t) if verdict.bom == plan.add_bom && (verdict.kind == FileKind::Ascii || enc == plan.target_enc) => t,
                    _ => decode_strict(&encoded_arc, &enc)
                        .unwrap_or_else(|| String::from_utf8_lossy(&encoded_arc).into_owned()),
                };
                let snap = Arc::new(FileSnapshot {
                    abs_path: plan.canon_path,
                    key: plan.key.clone(),
                    stamp: after_stamp,
                    identity: after_identity,
                    raw: encoded_arc,
                    text: Arc::new(text_str),
                    sha1: new_version.clone(),
                    bom: verdict.bom,
                    verdict,
                    encoding: enc,
                    eol: plan.final_eol,
                    config_hint: plan.config_hint,
                    usn: _after_usn,
                    symbols: Arc::new(Mutex::new(None)),
                });
                let raw_key = normalize_path_key(&plan.abs_path);
                self.insert_cache(raw_key.clone(), Arc::clone(&snap));
                if raw_key != plan.key {
                    if let Some(old) = self.cache.lock().remove(&plan.key) {
                        let sz = (old.raw.len() + old.text.len()) as u64;
                        self.cache_bytes
                            .fetch_sub(sz.min(self.cache_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
                    }
                }
            }
        }
        self.record_baseline(&plan.key, &new_version, caller_id);

        Ok(WriteOutcome {
            applied: true,
            changed: true,
            verified: true,
            committed: false,
            version: new_version,
            encoding: plan.target_enc,
            bom: plan.add_bom,
            eol: plan.final_eol.as_str().to_string(),
            bytes_on_disk,
            undo_id: Some(undo_id),
        })
    }

    pub(crate) fn write_file_locked(
        &self,
        abs_path: &Path,
        utf8_content: &str,
        expected_version: Option<&str>,
        caller_id: Option<&str>,
        batch_id: Option<u64>,
        op_name: &str,
    ) -> Result<WriteOutcome, String> {
        #[cfg(windows)]
        let plan = {
            let mut attached = false;
            let plan = self.prepare_write_locked_observed(
                abs_path, utf8_content, expected_version, caller_id, None, |file| {
                    attached = check_named_stream_warning::positive_on_selected_file(file, abs_path);
                },
            )?;
            if attached && plan.existed && plan.changed {
                // Positive observation on the same handle that supplied the write plan.
                // Do not stage a replacement or allocate an undo record.
                return Err("[NAMED_STREAMS_WRITE_REFUSED; not_applied] Write not applied: this file has Windows additional data streams. This write could discard them.".into());
            }
            plan
        };
        #[cfg(not(windows))]
        let plan = self.prepare_write_locked(abs_path, utf8_content, expected_version, caller_id, None)?;
        self.commit_prepared_write_locked(plan, caller_id, batch_id, op_name, |entry| {
            self.push_undo(entry);
        })
    }

    pub fn normalize_eol(
        &self,
        abs_path: &Path,
        target: LineEndingKind,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        self.normalize_eol_recorded(
            abs_path, Some(target), dry_run, None, |entry| { self.push_undo(entry); },
            #[cfg(windows)]
            true,
            #[cfg(test)]
            |_| Ok(()),
        ).map(|(changed, message, _)| (changed, message)).map_err(|e| e.message)
    }

    /// None means normalize only if the latest bytes are still mixed, using
    /// their dominant EOL while guarded by the same per-path lock as the write.
    fn normalize_eol_recorded(
        &self,
        abs_path: &Path,
        target: Option<LineEndingKind>,
        dry_run: bool,
        batch_id: Option<u64>,
        record_undo: impl FnOnce(UndoEntry),
        #[cfg(windows)] protect_named_streams: bool,
        #[cfg(test)] before_verify: impl FnOnce(&Path) -> Result<(), String>,
    ) -> Result<(bool, String, LineEndingKind), NormalizeEolError> {
        let validated = validate_writable_path(abs_path)?;
        let mut may_have_mutated = false;
        with_path_locks(&[validated.clone()], || {
            #[cfg(windows)]
            let mut attached = false;
            #[cfg(windows)]
            let (raw, _, identity) = open_and_read_writable_regular_observed(&validated, |file, _| {
                if protect_named_streams && !dry_run {
                    attached = check_named_stream_warning::positive_on_selected_file(file, &validated);
                }
            })?;
            #[cfg(not(windows))]
            let (raw, _, identity) = open_and_read_writable_regular(&validated)?;
            let v = self.classify_file_bytes(&validated, &raw);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot normalize non-text file: {}", validated.display()));
            }
            let cur_eol = detect_line_ending(&raw, &v.encoding);
            let target = match target {
                Some(target) => target,
                None if cur_eol != LineEndingKind::MIXED => cur_eol,
                None => dominant_line_ending(&raw, &v.encoding),
            };
            if cur_eol == target || cur_eol == LineEndingKind::NONE {
                return Ok((false, format!("{} already uses {} (no change).", validated.display(), cur_eol.as_str()), cur_eol));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", validated.display()))?;
            let normalized = restore_line_endings_cow(&text, target);
            let encoded = encode_strict(&normalized, &v.encoding, v.bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] {e}"))?;
            if dry_run {
                return Ok((true, format!("[dry-run] Would normalize {} from {} to {}", validated.display(), cur_eol.as_str(), target.as_str()), target));
            }
            #[cfg(windows)]
            if attached {
                return Err("[NAMED_STREAMS_NORMALIZE_EOL_REFUSED; not_applied] Maintenance not applied: this file has Windows additional data streams. Replacing the file could discard them.".into());
            }
            let wal_guard = wal_recovery::begin_mutation_wal(&validated, "normalize_eol", Some(&raw), Some(&encoded))?;
            let staged_id = replace_with_identity_and_durability_pinned(
                            &validated, None, &encoded, Some(&raw), identity, self.durability_for(&validated),
                            #[cfg(windows)] None,
                        )?;
            may_have_mutated = true;
            let invalidate_after_failed_verification = |message| {
                self.invalidate_path(&validated);
                message
            };
            #[cfg(test)]
            before_verify(&validated).map_err(invalidate_after_failed_verification)?;
            // Do not journal the attempted write unless physical read-back proved it.
            let (_, after_identity) = verify_written_bytes_and_identity(&validated, &encoded, staged_id).map_err(invalidate_after_failed_verification)?;
            if let Some(wal) = wal_guard {
                wal.mark_committed();
            }
            let new_ver = sha1_hex(&encoded);
            let canon = canonical_lock_path(&validated);
            let key = normalize_path_key(&canon);
            record_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id,
                op: "normalize_eol".into(),
                abs_path: canon,
                before: Some(Arc::new(raw)),
                after: Some(Arc::new(encoded)),
                after_identity,
            });
            self.invalidate_path(&validated);
            self.record_baseline(&key, &new_ver, None);
            Ok((true, format!("Normalized {} to {} ({}, BOM={}).", validated.display(), target.as_str(), v.encoding, v.bom), target))
        }).map_err(|message| NormalizeEolError { message, may_have_mutated })
    }

    pub fn convert_encoding(
        &self,
        abs_path: &Path,
        target_enc_label: &str,
        bom_override: Option<bool>,
        dry_run: bool,
    ) -> Result<(bool, String), String> {
        let target_enc = normalize_encoding(target_enc_label)
            .map_err(|e| format!("[INVALID_INPUT; not_applied] {e}"))?;
        let validated = validate_writable_path(abs_path)?;
        with_path_locks(&[validated.clone()], || {
            #[cfg(windows)]
            let mut attached = false;
            #[cfg(windows)]
            let (raw, _, identity) = open_and_read_writable_regular_observed(&validated, |file, _| {
                if !dry_run {
                    attached = check_named_stream_warning::positive_on_selected_file(file, &validated);
                }
            })?;
            #[cfg(not(windows))]
            let (raw, _, identity) = open_and_read_writable_regular(&validated)?;
            let v = self.classify_file_bytes(&validated, &raw);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return Err(format!("[BINARY_FILE; not_applied] Cannot convert non-text file: {}", validated.display()));
            }
            if detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED {
                return Err(format!("[MIXED_EOL; not_applied] Normalize mixed line endings before converting {}.", validated.display()));
            }
            let text = decode_strict(&raw, &v.encoding)
                .ok_or_else(|| format!("[UNKNOWN_ENCODING; not_applied] Cannot decode {}", validated.display()))?;
            let add_bom = bom_override.unwrap_or(target_enc == "UTF-16LE" || target_enc == "UTF-16BE");
            let encoded = encode_strict(&text, target_enc, add_bom)
                .map_err(|e| format!("[UNMAPPABLE; not_applied] Gate 1 refused conversion to {target_enc}: {e}"))?;
            if encoded == raw {
                return Ok((false, format!("{} is already {target_enc} (no change).", validated.display())));
            }
            if dry_run {
                return Ok((true, format!("[dry-run] Would convert {} from {} to {target_enc} ({}B -> {}B)", validated.display(), v.encoding, raw.len(), encoded.len())));
            }
            #[cfg(windows)]
            if attached {
                return Err("[NAMED_STREAMS_CONVERT_REFUSED; not_applied] Maintenance not applied: this file has Windows additional data streams. Replacing the file could discard them.".into());
            }
            let wal_guard = wal_recovery::begin_mutation_wal(&validated, "convert", Some(&raw), Some(&encoded))?;
            let staged_id = replace_with_identity_and_durability_pinned(
                            &validated, None, &encoded, Some(&raw), identity, self.durability_for(&validated),
                            #[cfg(windows)] None,
                        )?;
            // Gate 2 read-back verification (single handle read + OS FileIdentity query)
            let (_, after_identity) = verify_written_bytes_and_identity(&validated, &encoded, staged_id).map_err(|e| {
                self.invalidate_path(&validated);
                e
            })?;
            if let Some(wal) = wal_guard {
                wal.mark_committed();
            }
            let new_ver = sha1_hex(&encoded);
            let canon = canonical_lock_path(&validated);
            let key = normalize_path_key(&canon);
            self.push_undo(UndoEntry {
                id: self.allocate_undo_id(),
                batch_id: None,
                op: "convert".into(),
                abs_path: canon,
                before: Some(Arc::new(raw)),
                after: Some(Arc::new(encoded)),
                after_identity,
            });
            self.invalidate_path(&validated);
            self.record_baseline(&key, &new_ver, None);
            Ok((true, format!("Converted {} from {} to {target_enc} (BOM={add_bom}).", validated.display(), v.encoding)))
        })
    }

    /// Pre-check undo capacity before committing a batch (`Move` consumes 2 entries).
    pub fn ensure_undo_capacity(&self, needed: usize) -> Result<(), String> {
        if needed > MAX_UNDO_ENTRIES {
            return Err(format!(
                "[UNDO_LIMIT; not_applied] Batch requires {needed} undo entries, exceeding limit ({MAX_UNDO_ENTRIES})."
            ));
        }
        Ok(())
    }

    /// Verify on-disk state matches recorded `after` bytes & identity before modifying disk or consuming journal!
    pub fn undo_last(&self, target_spec: Option<&str>, base_cwd: &Path, dry_run: bool) -> Result<Vec<UndoOutcomeItem>, String> {
        self.undo_last_with_receipt(target_spec, base_cwd, dry_run).map_err(|error| error.message)
    }

    pub fn undo_last_with_receipt(
        &self, target_spec: Option<&str>, base_cwd: &Path, dry_run: bool,
    ) -> Result<Vec<UndoOutcomeItem>, UndoError> {
        let mut receipt = None;
        self.undo_last_inner(target_spec, base_cwd, dry_run, &mut receipt, #[cfg(test)] |_| Ok(()))
            .map_err(|message| UndoError { message, receipt })
    }

    fn select_undo_records(&self, target_spec: Option<&str>, base_cwd: &Path) -> Result<Vec<JournalRecord>, String> {
        let j = self.journal.lock();
        if j.is_empty() {
            return Err("[NOT_FOUND; not_applied] Undo journal is empty.".into());
        }
        let spec = target_spec.map(str::trim).filter(|s| !s.is_empty());
        let entries: Vec<JournalRecord> = if let Some(s) = spec {
            let by_batch = |bid: u64| -> Vec<JournalRecord> {
                j.iter().rev().filter(|e| e.batch_id() == Some(bid)).cloned().collect()
            };
            let no_batch = |bid| format!("[NOT_FOUND; not_applied] No undo batch b{bid} found.");
            let by_path = || {
                let tk = canonical_lock_key(&base_cwd.join(s));
                j.iter().rev().find(|e| e.affected_paths().any(|path| canonical_lock_key(path) == tk))
            };
            let explicit_batch = s.split_once(':').filter(|(prefix, id)| {
                prefix.eq_ignore_ascii_case("batch")
                    && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
            });
            if let Some((_, raw_id)) = explicit_batch {
                let bid = raw_id.parse::<u64>()
                    .map_err(|_| format!("[INVALID_INPUT; not_applied] Invalid undo batch id: {s}"))?;
                let entries = by_batch(bid);
                if entries.is_empty() {
                    return Err(no_batch(bid));
                }
                entries
            } else if let Some(id_str) = s.strip_prefix('#') {
                let uid = id_str.parse::<u64>()
                    .map_err(|_| format!("[INVALID_INPUT; not_applied] Invalid undo id: {s}"))?;
                let idx = j.iter().rposition(|e| e.id() == uid)
                    .ok_or_else(|| format!("[NOT_FOUND; not_applied] No undo entry #{uid} found."))?;
                vec![j[idx].clone()]
            } else if let Some(bid) = s.strip_prefix('b').and_then(|id| id.parse::<u64>().ok()) {
                let path_entry = by_path();
                let entries = by_batch(bid);
                match (path_entry, entries.is_empty()) {
                    // Decide before preflight or mutation. Disk existence alone does not create an undo target.
                    (Some(_), false) => return Err(format!(
                        "[INVALID_INPUT; not_applied] Ambiguous undo target \"{s}\": use \"./{s}\" for the file or \"batch:{bid}\" for the batch."
                    )),
                    (Some(entry), true) => vec![entry.clone()],
                    (None, false) => entries,
                    (None, true) => return Err(no_batch(bid)),
                }
            } else {
                let entry = by_path()
                    .ok_or_else(|| "[NOT_FOUND; not_applied] No matching undo entry.".to_string())?;
                vec![entry.clone()]
            }
        } else {
            let last = &j[j.len() - 1];
            if let Some(bid) = last.batch_id() {
                j.iter().rev().filter(|e| e.batch_id() == Some(bid)).cloned().collect()
            } else {
                vec![last.clone()]
            }
        };
        Ok(entries)
    }

    fn invalidate_undo_record(&self, record: &JournalRecord) {
        // Journal paths are `PreparedWrite::canon_path`: already canonical.
        for path in record.affected_paths() {
            self.invalidate_canonical_path(path);
        }
    }

    fn undo_last_inner(
        &self, target_spec: Option<&str>, base_cwd: &Path, dry_run: bool,
        receipt: &mut Option<UndoFailureReceipt>,
        #[cfg(test)] mut probe: impl FnMut(UndoTestPoint) -> Result<(), String>,
    ) -> Result<Vec<UndoOutcomeItem>, String> {
        // Phase 1: select whole records without consuming tickets. An
        // internal paired record can never enter the ordinary byte executor.
        let targets = self.select_undo_records(target_spec, base_cwd)?;
        if targets.iter().any(|record| record.ordinary().is_none()) {
            return Err("[UNSUPPORTED_FILE; not_applied] Paired rename undo is not enabled.".into());
        }
        let selected_ids: Vec<u64> = targets.iter().map(JournalRecord::id).collect();
        let paths: Vec<PathBuf> = targets.iter().flat_map(JournalRecord::affected_paths).map(Path::to_path_buf).collect();
        with_path_locks(&paths, || {
            // Phase 2: Pre-verify ALL targets against expected post-write bytes & identity BEFORE mutating disk or consuming journal!
            #[cfg(windows)]
            let mut first_named_data_restore = None;
            #[cfg(windows)]
            let mut incomplete_stream_list = false;
            #[cfg(windows)]
            let can_pin_single_undo = !dry_run
                && targets.len() == 1
                && targets[0].ordinary().is_some_and(|e| e.before.is_some() && e.after.is_some());
            #[cfg(windows)]
            let mut single_pinned: Option<fs::File> = None;
            for record in &targets {
                let entry = record.ordinary().expect("paired records refused before execution");
                match &entry.after {
                    Some(expected_after) => {
                        #[cfg(windows)]
                        let live = if can_pin_single_undo {
                            open_writable_regular_fenced_status(&entry.abs_path, true).and_then(
                                |(mut file, stamp, id, write_exclusive)| {
                                    let mut raw = Vec::with_capacity(stamp.size as usize);
                                    file.read_to_end(&mut raw).map_err(|e| {
                                        format!("[READ_FAILED; not_applied] Cannot read {}: {e}", entry.abs_path.display())
                                    })?;
                                    match plain_stream_verdict(&file) {
                                        Some(true) => first_named_data_restore = Some(&entry.abs_path),
                                        None => incomplete_stream_list = true,
                                        Some(false) => {}
                                    }
                                    if write_exclusive {
                                        single_pinned = Some(file);
                                    }
                                    Ok((raw, stamp, id))
                                },
                            )
                        } else {
                            // Inspect the same file used for the undo byte/identity comparison.
                            // A positive observation blocks replacement; absence/unknown is not a
                            // whole-object guarantee or protection against later additions.
                            open_and_read_writable_regular_observed(&entry.abs_path, |file, _| {
                                match plain_stream_verdict(file) {
                                    Some(true) => first_named_data_restore = Some(&entry.abs_path),
                                    None => incomplete_stream_list = true,
                                    Some(false) => {}
                                }
                            })
                        };
                        #[cfg(not(windows))]
                        let live = open_and_read_writable_regular(&entry.abs_path);
                        let (live_bytes, _, live_id) = live.map_err(|e| {
                            if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
                                format!("[CONFLICT; not_applied] Cannot verify {} before undo: {e}", entry.abs_path.display())
                            } else {
                                e
                            }
                        })?;
                        if let (Some(exp_id), Some(cur_id)) = (entry.after_identity, live_id) {
                            if exp_id.dev != cur_id.dev || exp_id.ino != cur_id.ino {
                                return Err(format!(
                                    "[CONFLICT; not_applied] Refused undo for {}: file identity (dev/ino) changed externally; journal entry preserved.",
                                    entry.abs_path.display()
                                ));
                            }
                        }
                        if live_bytes.as_slice() != expected_after.as_slice() {
                            return Err(format!(
                                "[CONFLICT; not_applied] Refused undo for {}: file was modified externally after recorded write; journal entry preserved.",
                                entry.abs_path.display()
                            ));
                        }
                    }
                    None => {
                        // Recorded op was a delete; target must still be absent before restoring `before`.
                        if fs::symlink_metadata(&entry.abs_path).is_ok() {
                            return Err(format!(
                                "[CONFLICT; not_applied] Refused undo restore for {}: a new file now exists at that path; journal entry preserved.",
                                entry.abs_path.display()
                            ));
                        }
                    }
                }
            }

            // Leave the complete selection and every receipt unchanged, including
            // on dry run. Established byte/identity/absence errors above still win.
            #[cfg(windows)]
            if incomplete_stream_list {
                return Err("[STREAM_CHECK_FAILED; not_applied] Incomplete Windows stream list. Undo retained.".into());
            }
            #[cfg(windows)]
            if let Some(path) = first_named_data_restore {
                return Err(format!(
                    "[NAMED_STREAMS_UNDO_RESTORE_REFUSED; not_applied] Refused undo for {}: it would remove or replace a file with additional Windows data streams; journal entry preserved.",
                    path.display()
                ));
            }

            let recovery_root = targets.iter().any(|record| {
                record.ordinary().is_some_and(|entry| entry.before.is_none())
            }).then(|| std::env::var_os(RECOVERY_ROOT_ENV).or_else(|| std::env::var_os("PI_CHARSET_RECOVERY_ROOT"))).flatten();
            #[cfg(not(windows))]
            if recovery_root.is_some() {
                return Err("[RECOVERY_CONFIG_INVALID; not_applied] Recovery requires Windows NTFS.".into());
            }
            #[cfg(windows)]
            let recovery_plan = recovery_root.map(|root| {
                let workspace = recovery::Workspace::open(Path::new(&root)).map_err(|err| {
                    format!("[RECOVERY_CONFIG_INVALID; not_applied] Invalid {RECOVERY_ROOT_ENV}: {err}")
                })?;
                let sources = targets.iter().map(|record| {
                    let entry = record.ordinary().expect("paired records refused before execution");
                    if entry.before.is_some() {
                        return Ok(None);
                    }
                    let expected = entry.after.as_deref().zip(entry.after_identity).ok_or_else(|| {
                        format!("[RECOVERY_REFUSED; not_applied] Missing creation proof for {}.", entry.abs_path.display())
                    })?;
                    let source = workspace.bind_source(&entry.abs_path).map_err(|err| {
                        format!("[RECOVERY_REFUSED; not_applied] Cannot bind {}: {err}", entry.abs_path.display())
                    })?;
                    Ok::<_, String>(Some((source, expected)))
                }).collect::<Result<Vec<_>, _>>()?;
                Ok::<_, String>((workspace, sources))
            }).transpose()?;

            let mut items = Vec::with_capacity(targets.len());
            if dry_run {
                for record in &targets {
                    let entry = record.ordinary().expect("paired records refused before execution");
                    let action = if entry.before.is_some() { "restored" } else { "removed" };
                    items.push(UndoOutcomeItem {
                        id: entry.id,
                        op: entry.op.clone(),
                        action: action.to_string(),
                        path: entry.abs_path.to_string_lossy().into_owned(),
                    });
                }
                return Ok(items);
            }

            // Phase 3: Apply undo entries and consume only completed entries from the journal.
            let mut completed_ids: Vec<u64> = Vec::with_capacity(targets.len());
            for (_step_index, record) in targets.iter().enumerate() {
                let entry = record.ordinary().expect("paired records refused before execution");
                let action = if entry.before.is_some() { "restored" } else { "removed" };
                let mut failed_operation_may_have_mutated = false;
                let step_res: Result<(), String> = (|| {
                    #[cfg(test)]
                    probe(UndoTestPoint::BeforeStep(_step_index))?;
                    if let Some(ref before) = entry.before {
                        if let Some(parent) = entry.abs_path.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        let expected_after = entry.after.as_deref().map(Vec::as_slice);
                        // WAL-journal the restore before mutating: pre-image is the live post-write
                        // bytes and post-image is the restored pre-write bytes. Delete-undo recreation
                        // (expected_after == None) keeps the create-file quarantine contract via
                        // begin_mutation_wal's creation skip rule.
                        let wal_guard = wal_recovery::begin_mutation_wal(
                            &entry.abs_path,
                            "undo_restore",
                            expected_after,
                            Some(before.as_slice()),
                        )?;
                        let expected_key = normalize_path_key(&entry.abs_path);
                        replace_with_identity_and_durability_pinned_arc(
                            &entry.abs_path,
                            Some(expected_key.as_str()),
                            Arc::clone(before),
                            expected_after,
                            entry.after_identity,
                            self.durability_for(&entry.abs_path),
                            #[cfg(windows)]
                            single_pinned.take(),
                        ).and_then(|staged_id| {
                            failed_operation_may_have_mutated = true;
                            #[cfg(test)]
                            probe(UndoTestPoint::BeforeRestoreVerification(_step_index))?;
                            let (_after_stamp, new_id) = verify_written_bytes_and_identity(&entry.abs_path, before.as_slice(), staged_id).map_err(|_| {
                                format!("[ROLLBACK_FAILED; uncertain] Undo read-back failed for {}.", entry.abs_path.display())
                            })?;
                            if let Some(wal) = wal_guard {
                                wal.mark_committed();
                            }
                            let k = normalize_path_key(&entry.abs_path);
                            self.record_baseline(&k, &sha1_hex(before), None);
                            // Refresh immediately preceding journal entry's after_identity so chained undos stay valid!
                            let mut j = self.journal.lock();
                            for record in j.iter_mut().rev() {
                                match record {
                                    JournalRecord::Ordinary(prev) if prev.id != entry.id
                                        && normalize_path_key(&prev.abs_path) == k
                                        && prev.after.as_deref().map(Vec::as_slice) == Some(before.as_slice()) =>
                                    {
                                        prev.after_identity = new_id;
                                        break;
                                    }
                                    JournalRecord::RenamePair(_) if record.affected_paths().any(|path| normalize_path_key(path) == k) => {
                                        // Never relink identity across a paired path transition.
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                            drop(j);
                            // Drop any cached snapshot instead of backfilling metadata-only
                            // state; the next read re-reads and re-classifies live bytes under
                            // its own policy (this also refreshes config caches). The journal path
                            // is canonical, so no second canonicalization is needed.
                            self.invalidate_canonical_path(&entry.abs_path);
                            Ok(())
                        })
                    } else {
                        #[cfg(not(windows))]
                        let removed_recoverably = false;
                        #[cfg(windows)]
                        let removed_recoverably = if let Some((workspace, sources)) = &recovery_plan {
                            let (source, (expected, identity)) = sources[_step_index].as_ref()
                                .expect("creation proof required for recoverable removal");
                            workspace.remove_created(source, expected, *identity)?;
                            true
                        } else {
                            false
                        };
                        if !removed_recoverably {
                            verify_before_replace(&entry.abs_path, entry.after.as_deref().map(Vec::as_slice), entry.after_identity)?;
                            // On a reported remove failure, conservatively leave this path uncertain.
                            failed_operation_may_have_mutated = true;
                            fs::remove_file(&entry.abs_path)
                                .map_err(|e| format!("[ROLLBACK_FAILED; uncertain] Undo remove failed for {}: {e}", entry.abs_path.display()))?;
                        }
                        failed_operation_may_have_mutated = true;
                        #[cfg(test)]
                        probe(UndoTestPoint::BeforeRemoveVerification(_step_index))?;
                        if !matches!(fs::symlink_metadata(&entry.abs_path), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
                            return Err(format!("[ROLLBACK_FAILED; uncertain] Cannot verify removal of {}", entry.abs_path.display()));
                        }
                        let k = canonical_lock_key(&entry.abs_path);
                        self.remove_baseline(&k, None);
                        Ok(())
                    }
                })();

                if let Err(err) = step_res {
                    // Remove only confirmed reversals. Keep failed/unattempted
                    // entries and snapshot the selected tickets still present.
                    let completed_count = completed_ids.len();
                    let explicitly_not_applied = err.strip_prefix('[')
                        .and_then(|s| s.split_once(']'))
                        .and_then(|(tag, _)| tag.split_once(';'))
                        .is_some_and(|(_, outcome)| outcome.trim() == "not_applied");
                    failed_operation_may_have_mutated |= !explicitly_not_applied;
                    if completed_count > 0 || failed_operation_may_have_mutated {
                        let (remaining_ids, remaining_selector) = {
                            let mut journal = self.journal.lock();
                            journal.retain(|e| !completed_ids.contains(&e.id()));
                            let remaining_ids: Vec<_> = targets[_step_index..].iter()
                                .filter(|target| journal.iter().any(|e| e.id() == target.id()))
                                .map(JournalRecord::id).collect();
                            let selector = match remaining_ids.as_slice() {
                                [] => None,
                                [id] => Some(format!("#{id}")),
                                ids => entry.batch_id.filter(|bid| {
                                    let mut group = journal.iter().filter(|e| e.batch_id() == Some(*bid));
                                    group.clone().count() == ids.len() && group.all(|e| ids.contains(&e.id()))
                                }).map(|bid| format!("batch:{bid}")),
                            };
                            (remaining_ids, selector)
                        };
                        let mut touched_paths: Vec<_> = targets[..completed_count].iter()
                            .flat_map(JournalRecord::affected_paths).map(Path::to_path_buf).collect();
                        if failed_operation_may_have_mutated {
                            self.invalidate_undo_record(record);
                            touched_paths.extend(record.affected_paths().map(Path::to_path_buf));
                        }
                        *receipt = Some(UndoFailureReceipt {
                            completed: items,
                            failed_path: entry.abs_path.clone(),
                            failed_item_id: entry.id,
                            failed_operation_may_have_mutated,
                            remaining_ids,
                            remaining_selector,
                            touched_paths,
                        });
                    }
                    return Err(if completed_count > 0 {
                        format!("[ROLLBACK_FAILED; uncertain] Partial undo ({completed_count} completed): {err}")
                    } else {
                        err
                    });
                }

                if entry.before.is_none() {
                    self.invalidate_undo_record(record);
                }
                completed_ids.push(entry.id);
                items.push(UndoOutcomeItem {
                    id: entry.id,
                    op: entry.op.clone(),
                    action: action.to_string(),
                    path: entry.abs_path.to_string_lossy().into_owned(),
                });
            }

            self.journal.lock().retain(|e| !selected_ids.contains(&e.id()));
            Ok(items)
        })
    }

    /// Push an undo entry, evicting by WHOLE `batch_id` group whenever journal capacity is reached
    /// so a multi-file batch is never left partially evicted.
    pub fn push_undo(&self, entry: UndoEntry) -> u64 {
        let id = entry.id;
        self.append_undo_entries(std::iter::once(entry));
        id
    }

    fn append_undo_entries(&self, entries: impl ExactSizeIterator<Item = UndoEntry>) {
        self.append_journal_records(entries.map(JournalRecord::Ordinary));
    }

    fn append_journal_records(&self, entries: impl ExactSizeIterator<Item = JournalRecord>) {
        let count = entries.len();
        if count == 0 {
            return;
        }
        debug_assert!(count <= MAX_UNDO_ENTRIES);
        let mut j = self.journal.lock();
        while j.len() + count > MAX_UNDO_ENTRIES && !j.is_empty() {
            let oldest_batch = j[0].batch_id();
            if let Some(bid) = oldest_batch {
                j.retain(|e| e.batch_id() != Some(bid));
            } else {
                j.remove(0);
            }
        }
        j.extend(entries);
    }

    pub fn auto_fix_mixed_eol(&self, root: &Path, dry_run: bool) -> Result<AutoFixEolOutcome, AutoFixEolError> {
        self.auto_fix_mixed_eol_inner(root, dry_run, #[cfg(test)] |_| Ok(()))
    }

    fn auto_fix_mixed_eol_inner(
        &self,
        root: &Path,
        dry_run: bool,
        #[cfg(test)] mut before_verify: impl FnMut(&Path) -> Result<(), String>,
    ) -> Result<AutoFixEolOutcome, AutoFixEolError> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        for entry in ignore::WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .build()
            .flatten()
        {
            if candidates.len() >= 500 {
                break;
            }
            if entry.file_type().map(|t| t.is_file() && !t.is_symlink()).unwrap_or(false) {
                candidates.push(entry.into_path());
            }
        }
        candidates.sort();
        // Preflight journal capacity, not an atomicity promise and not a
        // decode/encode preflight. Commit still reopens and locks each path.
        let to_fix: Vec<PathBuf> = candidates.into_iter().filter(|p| {
            let Ok(raw) = fs::read(p) else { return false; };
            if raw.is_empty() || raw.len() > 2 * 1024 * 1024 || is_image_header(&raw) {
                return false;
            }
            let v = self.classify_file_bytes(p, &raw);
            !matches!(v.kind, FileKind::Binary | FileKind::Unknown)
                && detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED
        }).collect();
        if !dry_run {
            self.ensure_undo_capacity(to_fix.len()).map_err(|message| AutoFixEolError {
                message,
                completed: AutoFixEolOutcome { files: Vec::new(), batch_id: None },
                failed_path: None,
                failed_operation_may_have_mutated: false,
            })?;
        }
        let batch_id = (!dry_run && !to_fix.is_empty()).then(|| self.allocate_batch_id());
        let mut undo = PendingUndo::new(self, if dry_run { 0 } else { to_fix.len() });
        let mut fixed = Vec::new();
        for p in to_fix {
            let relative = match p.strip_prefix(root) {
                // For an explicitly selected file, stripping the file itself yields an empty path.
                Ok(relative) if relative.as_os_str().is_empty() => {
                    p.file_name().map(Path::new).unwrap_or(p.as_path())
                }
                Ok(relative) => relative,
                Err(_) => p.as_path(),
            }.to_string_lossy().replace('\\', "/");
            match self.normalize_eol_recorded(
                &p, None, dry_run, batch_id, |entry| undo.record(entry),
                #[cfg(windows)]
                true,
                #[cfg(test)]
                |path| before_verify(path),
            ) {
                Ok((true, _, target)) => fixed.push(EolFixedFile { path: relative, eol: target.as_str().into() }),
                Ok((false, _, _)) => {},
                Err(error) => {
                    // Predicted changes from a failed dry run are not completed writes.
                    if dry_run { fixed.clear(); }
                    let batch_id = if fixed.is_empty() { None } else { batch_id };
                    return Err(AutoFixEolError {
                        message: error.message,
                        completed: AutoFixEolOutcome { files: fixed, batch_id },
                        failed_path: Some(relative),
                        failed_operation_may_have_mutated: error.may_have_mutated,
                    });
                }
            }
        }
        let batch_id = if fixed.is_empty() { None } else { batch_id };
        Ok(AutoFixEolOutcome { files: fixed, batch_id })
    }
}


fn content_starts_with_bom(text: &str) -> bool {
    text.chars().next() == Some('\u{feff}')
}

/// Mirrors `bomFlagFor` in src/resolve.ts.
fn bom_flag_for(encoding: &str, had_bom: bool, content: &str) -> bool {
    match encoding {
        "UTF-16LE" | "UTF-16BE" => true,
        "UTF-8" => had_bom || content_starts_with_bom(content),
        _ => false,
    }
}

/// Mirrors `rejectIfBomIntoGB`: a leading U+FEFF headed for a GB-family codec would become '?'.
fn reject_if_bom_into_gb(content: &str, encoding: &str, force: bool) -> Result<(), String> {
    if !content_starts_with_bom(content) || force || !matches!(encoding, "GBK" | "GB18030" | "GB2312") {
        return Ok(());
    }
    Err(format!("[GATE3_REJECTED; not_applied] 拒写：内容含前导 U+FEFF（BOM），目标编码 {encoding} 会将其写成 '?'。请去掉 BOM 字符或设置 \"force\": true。"))
}

impl CharsetStore {
    /// Gate 1 encoding under the configured unmappable policy, mirroring src/operations.ts::applyGate1.
    fn encode_with_policy(
        &self,
        text: &str,
        encoding: &str,
        add_bom: bool,
        rule: &EffectiveRule,
    ) -> Result<(String, Vec<u8>, Option<String>), String> {
        let enc = normalize_encoding(encoding).map_err(|e| e.to_string())?;
        let attempt = |t: &str, e: &str| encode_strict(t, e, add_bom && e == enc).map(|b| (e.to_string(), b));
        let unmappable = match attempt(text, enc) {
            Ok((e, b)) => return Ok((e, b, None)),
            Err(err @ EncodeError::Unmappable(_)) => err,
            Err(err) => return Err(err.to_string()),
        };
        match rule.unmappable {
            UnmappablePolicy::Escape => match escape_unmappable(text, enc) {
                Ok(escaped) => {
                    let (e, b) = attempt(&escaped, enc).map_err(|err| err.to_string())?;
                    Ok((e, b, Some(escaped)))
                }
                Err(e) => Err(e.to_string()),
            },
            UnmappablePolicy::DropToGb18030 if matches!(enc, "GBK" | "GB2312") => {
                let (e, b) = attempt(text, "GB18030").map_err(|err| err.to_string())?;
                Ok((e, b, None))
            }
            _ => Err(unmappable.to_string()),
        }
    }
}

/// Replace code points the codec cannot represent with `\uXXXX` escapes (Node `escapeUnmappable`).
fn escape_unmappable(text: &str, norm: &str) -> Result<String, EncodeError> {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let mut probe = [0u8; 4];
        let encodable = encode_strict(ch.encode_utf8(&mut probe), norm, false).is_ok();
        if encodable {
            out.push(ch);
        } else {
            // Node writes lowercase hex and UTF-16 surrogate pairs for astral code points.
            let c = ch as u32;
            if c > 0xFFFF {
                let hi = 0xD800 + ((c - 0x10000) >> 10);
                let lo = 0xDC00 + ((c - 0x10000) & 0x3FF);
                out.push_str(&format!("\\u{hi:04x}\\u{lo:04x}"));
            } else {
                out.push_str(&format!("\\u{c:04x}"));
            }
        }
    }
    Ok(out)
}

pub fn sha1_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha1::digest(bytes);
    let mut s = String::with_capacity(40);
    s.extend(digest.iter().flat_map(|&b| [HEX[(b >> 4) as usize] as char, HEX[(b & 0x0f) as usize] as char]));
    s
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(windows)]
fn late_ads_rescue_enabled() -> bool {
    std::env::var("ENPIN_RESCUE_LATE_ADS").or_else(|_| std::env::var("PI_CHARSET_RESCUE_LATE_ADS"))
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes" | "on"))
        || std::env::var_os(RECOVERY_ROOT_ENV).or_else(|| std::env::var_os("PI_CHARSET_RECOVERY_ROOT")).is_some_and(|v| !v.is_empty())
}

/// Query the kernel-maintained NTFS Update Sequence Number (USN) on an open handle via
/// `FSCTL_READ_FILE_USN_DATA` (~5us). Returns `None` on non-NTFS volumes or if USN is 0/disabled.
#[cfg(windows)]
pub(crate) fn read_ntfs_usn(file: &fs::File) -> Option<i64> {
    use std::os::windows::io::AsRawHandle;
    const FSCTL_READ_FILE_USN_DATA: u32 = 0x0009_00EB;
    #[link(name = "kernel32")]
    extern "system" {
        fn DeviceIoControl(
            h: *mut std::ffi::c_void,
            code: u32,
            in_buf: *const std::ffi::c_void,
            in_len: u32,
            out_buf: *mut std::ffi::c_void,
            out_len: u32,
            ret: *mut u32,
            ov: *mut std::ffi::c_void,
        ) -> i32;
    }
    let mut buf = [0u8; 512];
    let mut ret = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle() as *mut _,
            FSCTL_READ_FILE_USN_DATA,
            std::ptr::null(),
            0,
            buf.as_mut_ptr() as *mut _,
            buf.len() as u32,
            &mut ret,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 || ret < 32 {
        return None;
    }
    let major = u16::from_le_bytes([buf[4], buf[5]]);
    let usn = if major == 2 && ret >= 32 {
        i64::from_le_bytes([buf[24], buf[25], buf[26], buf[27], buf[28], buf[29], buf[30], buf[31]])
    } else if major == 3 && ret >= 48 {
        i64::from_le_bytes([buf[40], buf[41], buf[42], buf[43], buf[44], buf[45], buf[46], buf[47]])
    } else {
        return None;
    };
    (usn > 0).then_some(usn)
}

/// Open a regular file on Windows with `FILE_READ_ATTRIBUTES` only (zero `FILE_READ_DATA` => skips AV scan),
/// returning `(handle, FileStamp, FileIdentity, Option<usn>)`. Test-only since undo now
/// invalidates the read cache instead of probing post-restore metadata.
#[cfg(all(test, windows))]
fn open_attrs_probe(abs_path: &Path, deny_write_share: bool) -> Result<(fs::File, FileStamp, FileIdentity, Option<i64>), ()> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    let wide: Vec<u16> = abs_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let share = if deny_write_share {
        FILE_SHARE_READ | FILE_SHARE_DELETE
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            share,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err(());
    }
    let file = unsafe { fs::File::from_raw_handle(handle as _) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle as _, &mut info) } == 0 {
        return Err(());
    }
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
        return Err(());
    }
    let stamp = FileStamp::from_win_handle_info(&info);
    let id = FileIdentity {
        dev: info.dwVolumeSerialNumber as u64,
        ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        nlink: info.nNumberOfLinks as u64,
    };
    let usn = read_ntfs_usn(&file);
    Ok((file, stamp, id, usn))
}

/// Same as `open_attrs_probe`, additionally asserting writable single-link regular file for mutation fencing.
#[cfg(all(test, windows))]
fn open_writable_attrs_fenced(abs_path: &Path) -> Result<(fs::File, FileStamp, FileIdentity, Option<i64>), ()> {
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;
    let (file, stamp, id, usn) = open_attrs_probe(abs_path, true)?;
    if (stamp.dev as u32 & FILE_ATTRIBUTE_READONLY) != 0 || id.nlink != 1 {
        return Err(());
    }
    Ok((file, stamp, id, usn))
}

/// Open an existing Windows target for pre-rename verification, preferring a write-exclusive share
/// mode (`FILE_SHARE_READ | FILE_SHARE_DELETE`, denying `FILE_SHARE_WRITE`) so external processes
/// cannot mutate the main stream during rename and so we retain a live handle to the unlinked MFT
/// record for post-unlink late-ADS detection. Falls back to full sharing on `ERROR_SHARING_VIOLATION`.
#[cfg(windows)]
fn open_writable_regular_fenced(
    abs_path: &Path,
    deny_write_share: bool,
) -> Result<(fs::File, FileStamp, Option<FileIdentity>), String> {
    let (file, stamp, id, _) = open_writable_regular_fenced_status(abs_path, deny_write_share)?;
    Ok((file, stamp, id))
}

/// Same as `open_writable_regular_fenced`, also reporting whether `FILE_SHARE_WRITE` was
/// successfully excluded (`true` => kernel guarantees zero external writes to `::$DATA` while held).
#[cfg(windows)]
fn open_writable_regular_fenced_status(
    abs_path: &Path,
    deny_write_share: bool,
) -> Result<(fs::File, FileStamp, Option<FileIdentity>, bool), String> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let mut write_exclusive = deny_write_share;
    let mut handle = INVALID_HANDLE_VALUE;
    let mut last_err: u32 = 0;

    let open_ok = with_windows_wide_path(abs_path, |wide| {
        if deny_write_share {
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_DELETE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                    std::ptr::null_mut(),
                )
            };
            if h != INVALID_HANDLE_VALUE && !h.is_null() {
                handle = h;
                return;
            }
            let err = unsafe { GetLastError() };
            last_err = err;
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                return;
            }
            if err != ERROR_SHARING_VIOLATION && !is_windows_transient_code(err) {
                return;
            }
            write_exclusive = false;
        }
        // Full-sharing open with bounded retry on transient Windows sharing/delete-pending errors.
        for &delay in &[0u64, 2, 5, 10, 20] {
            if delay > 0 {
                std::thread::sleep(Duration::from_millis(delay));
            }
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                    std::ptr::null_mut(),
                )
            };
            if h != INVALID_HANDLE_VALUE && !h.is_null() {
                handle = h;
                return;
            }
            let err = unsafe { GetLastError() };
            last_err = err;
            if !is_windows_transient_code(err) {
                return;
            }
        }
    });
    if open_ok.is_none() {
        return Err(format!("[READ_FAILED; not_applied] Invalid path containing NUL: {}", abs_path.display()));
    }
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        if last_err == ERROR_FILE_NOT_FOUND || last_err == ERROR_PATH_NOT_FOUND {
            return Err(format!("[NOT_FOUND; not_applied] File not found: {}", abs_path.display()));
        }
        let _ = assert_writable_regular_target(abs_path)?;
        let os_err = std::io::Error::from_raw_os_error(last_err as i32);
        return Err(format!("[READ_FAILED; not_applied] Cannot open {}: {os_err}", abs_path.display()));
    }
    let file = unsafe { fs::File::from_raw_handle(handle as _) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle as _, &mut info) } == 0 {
        let os_err = std::io::Error::last_os_error();
        return Err(format!("[READ_FAILED; not_applied] Cannot inspect {}: {os_err}", abs_path.display()));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        if let Ok(meta) = fs::symlink_metadata(abs_path) {
            if meta.file_type().is_symlink() {
                return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
            }
            if !meta.is_file() {
                return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
            }
        } else {
            return Err(format!("[UNSUPPORTED_FILE; not_applied] Refused to modify symbolic link: {}", abs_path.display()));
        }
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Not a regular file: {}", abs_path.display()));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0 {
        return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
    }
    if info.nNumberOfLinks > 1 {
        return Err(format!(
            "[UNSUPPORTED_FILE; not_applied] Refused to modify multi-hardlink file (nlink={}): {}",
            info.nNumberOfLinks,
            abs_path.display()
        ));
    }
    let stamp = FileStamp::from_win_handle_info(&info);
    let id = FileIdentity {
        dev: info.dwVolumeSerialNumber as u64,
        ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        nlink: info.nNumberOfLinks as u64,
    };
    Ok((file, stamp, Some(id), write_exclusive))
}

/// Fast verification of a handle that already excluded `FILE_SHARE_WRITE` since planning:
/// zero `CreateFileW` and zero disk re-read needed unless the object was renamed, unlinked, or modified.
#[cfg(windows)]
pub(crate) fn verify_pinned_write_exclusive_handle_nlink(
    file: &fs::File,
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    expected_len: usize,
    expected_identity: Option<FileIdentity>,
    expected_nlink: u32,
) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
        return Err(format!("[STALE_PLAN; not_applied] Cannot inspect pinned source {}: {}", abs_path.display(), std::io::Error::last_os_error()));
    }
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
        return Err(format!("[UNSUPPORTED_FILE; not_applied] Target is no longer a regular file: {}", abs_path.display()));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0 {
        return Err(format!("[PERMISSION_DENIED; not_applied] Refused to modify read-only file: {}", abs_path.display()));
    }
    if info.nNumberOfLinks != expected_nlink {
        return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
    }
    let cur_size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
    let cur_id = FileIdentity {
        dev: info.dwVolumeSerialNumber as u64,
        ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
        nlink: info.nNumberOfLinks as u64,
    };
    if let Some(exp) = expected_identity {
        if exp.dev != cur_id.dev || exp.ino != cur_id.ino {
            return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
        }
    }
    if cur_size as usize != expected_len {
        return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
    }
    // Verify the pinned handle is still bound to the exact canonical path.
    // Fast path (~2us): query volume-relative `FileNameInfo` directly from the kernel FCB without
    // MountPointManager RPC; fall back to `GetFinalPathNameByHandleW` on UNC or unusual paths.
    let expected_key = expected_canon_key
        .map(str::to_string)
        .unwrap_or_else(|| canonical_lock_key(abs_path));
    let mut path_bound = false;
    let ek_bytes = expected_key.as_bytes();
    if ek_bytes.len() >= 3 && ek_bytes[1] == b':' && ek_bytes[2] == b'\\' {
        use windows_sys::Win32::Storage::FileSystem::{FileNameInfo, GetFileInformationByHandleEx};
        let mut name_buf = [0u8; 1040];
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle() as _,
                FileNameInfo,
                name_buf.as_mut_ptr().cast(),
                name_buf.len() as u32,
            )
        };
        if ok != 0 {
            let byte_len = u32::from_le_bytes([name_buf[0], name_buf[1], name_buf[2], name_buf[3]]) as usize;
            if byte_len >= 2 && byte_len % 2 == 0 && 4 + byte_len <= name_buf.len() {
                let u16_count = byte_len / 2;
                let mut u16s = [0u16; 518];
                for i in 0..u16_count {
                    u16s[i] = u16::from_le_bytes([name_buf[4 + i * 2], name_buf[5 + i * 2]]);
                }
                let vol_rel = String::from_utf16_lossy(&u16s[..u16_count]).to_lowercase();
                if vol_rel == expected_key[2..] {
                    path_bound = true;
                }
            }
        }
    }
    if !path_bound {
        let live_canon = canonical_path_from_handle(file).map(|p| normalize_path_key(&p));
        if live_canon.as_deref() != Some(expected_key.as_str()) {
            return Err(format!("[STALE_PLAN; not_applied] Destination path binding changed before replacement: {}", abs_path.display()));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn verify_pinned_write_exclusive_handle(
    file: &fs::File,
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    expected_len: usize,
    expected_identity: Option<FileIdentity>,
) -> Result<(), String> {
    verify_pinned_write_exclusive_handle_nlink(file, abs_path, expected_canon_key, expected_len, expected_identity, 1)
}

/// Atomic single-handle verification before replacement (rejects symlink, read-only, multi-hardlink,
/// identity change, size change, or byte change in one kernel open). On Windows, returns the
/// pinned source handle so the caller can hold it across POSIX rename for post-unlink ADS auditing.
fn verify_before_replace_pinned(
    abs_path: &Path,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
    #[cfg(windows)] keep_pinned: bool,
) -> Result<Option<fs::File>, String> {
    if let Some(previous) = previous {
        #[cfg(windows)]
        let (mut file, cur_stamp, current_identity) = open_writable_regular_fenced(abs_path, keep_pinned).map_err(|e| {
            if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
                format!("[STALE_PLAN; not_applied] Cannot re-open {}: {e}", abs_path.display())
            } else {
                e
            }
        })?;
        #[cfg(not(windows))]
        let (mut file, cur_stamp, current_identity) = open_writable_regular_handle(abs_path).map_err(|e| {
            if e.starts_with("[NOT_FOUND;") || e.starts_with("[READ_FAILED;") {
                format!("[STALE_PLAN; not_applied] Cannot re-open {}: {e}", abs_path.display())
            } else {
                e
            }
        })?;
        #[cfg(windows)]
        require_plain_streams(&file)?;
        let identity_matches = match (identity, current_identity) {
            (Some(a), Some(b)) => a.dev == b.dev && a.ino == b.ino,
            (Some(_), None) => false,
            _ => true,
        };
        if !identity_matches || cur_stamp.size as usize != previous.len() {
            return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
        }
        let mut current = Vec::with_capacity(previous.len());
        if file.read_to_end(&mut current).is_err() || current != previous {
            return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
        }
        #[cfg(windows)]
        return Ok(if keep_pinned { Some(file) } else { None });
        #[cfg(not(windows))]
        return Ok(None);
    }
    if !matches!(fs::symlink_metadata(abs_path), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
        return Err(format!("[STALE_PLAN; not_applied] Destination changed before replacement: {}", abs_path.display()));
    }
    Ok(None)
}

fn verify_before_replace(abs_path: &Path, previous: Option<&[u8]>, identity: Option<FileIdentity>) -> Result<(), String> {
    verify_before_replace_pinned(
        abs_path,
        previous,
        identity,
        #[cfg(windows)]
        false,
    )
    .map(|_| ())
}

mod staged_file;
pub(crate) use staged_file::StagedFile;

/// Write & sync/write-through a uniquely named same-directory staging temp file prior to rename.
#[allow(dead_code)]
pub(crate) fn stage_temp_file(abs_path: &Path, bytes: &[u8]) -> Result<StagedFile, String> {
    stage_temp_file_with_durability(abs_path, bytes, DurabilityMode::from_env_default())
}

pub(crate) fn stage_temp_file_with_durability(
    abs_path: &Path,
    bytes: &[u8],
    durability: DurabilityMode,
) -> Result<StagedFile, String> {
    let dir = abs_path
        .parent()
        .ok_or_else(|| format!("Target path has no parent directory: {}", abs_path.display()))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    // Random nonce like Node's staging name: a reused PID after a crash must not collide with a leftover
    // stage file, since create_new would then fail every later write with TEMP_WRITE_FAILED.
    let nonce = {
        use std::hash::{BuildHasher, Hasher};
        std::collections::hash_map::RandomState::new().build_hasher().finish()
    };
    let tmp_path = dir.join(format!(".enpin-{}-{seq}-{nonce:016x}.tmp", std::process::id()));

    // A replacement inherits the directory's default mode, not the target's; carry the original permission
    // bits over so a 0750 script does not silently become 0644 (Node keeps them the same way).
    #[cfg(unix)]
    let original_mode: Option<u32> = fs::metadata(abs_path).ok().map(|m| {
        use std::os::unix::fs::MetadataExt;
        m.mode() & 0o7777
    });

    let stage = StagedFile::create_with_durability(&tmp_path, bytes, durability)
        .map_err(|e| format!("[TEMP_WRITE_FAILED; not_applied] Cannot stage {}: {e}", tmp_path.display()))?;
    #[cfg(unix)]
    if let Some(mode) = original_mode {
        use std::os::unix::fs::PermissionsExt;
        stage.file.set_permissions(fs::Permissions::from_mode(mode))
            .map_err(|e| format!("[TEMP_WRITE_FAILED; not_applied] Cannot preserve file permissions: {e}"))?;
    }

    Ok(stage)
}

/// Structured-concurrency helper pool (2 parked OS threads) used on Windows to overlap
/// independent strict I/O (e.g. `FlushFileBuffers` with live byte verification / ADS hardlink guard,
/// and post-rename `ads_guard` deletion with Gate-2 read-back). Every task MUST be joined before
/// returning; `Drop` enforces synchronous completion even on early error returns or unwinds.
#[cfg(windows)]
pub(crate) struct StageTask<T: Send + 'static> {
    slot: Option<Arc<(Mutex<Option<std::thread::Result<T>>>, Condvar)>>,
}

#[cfg(windows)]
impl<T: Send + 'static> StageTask<T> {
    pub(crate) fn join(mut self) -> T {
        let slot = self.slot.take().expect("StageTask joined once");
        let (lock, cvar) = &*slot;
        let mut guard = lock.lock();
        while guard.is_none() {
            cvar.wait(&mut guard);
        }
        guard.take().expect("StageTask result populated").unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    }
}

#[cfg(windows)]
impl<T: Send + 'static> Drop for StageTask<T> {
    fn drop(&mut self) {
        if let Some(slot) = self.slot.take() {
            let (lock, cvar) = &*slot;
            let mut guard = lock.lock();
            while guard.is_none() {
                cvar.wait(&mut guard);
            }
            drop(guard.take());
        }
    }
}

#[cfg(windows)]
struct StageWorkerPool {
    queue: Mutex<std::collections::VecDeque<Box<dyn FnOnce() + Send>>>,
    cvar: Condvar,
}

#[cfg(windows)]
static STAGE_POOL: std::sync::OnceLock<(Arc<StageWorkerPool>, usize)> = std::sync::OnceLock::new();

#[cfg(windows)]
pub(crate) fn spawn_stage_task<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> StageTask<T> {
    let pool = STAGE_POOL.get_or_init(|| {
        let mut workers = 0;
        let p = Arc::new(StageWorkerPool {
            queue: Mutex::new(std::collections::VecDeque::with_capacity(8)),
            cvar: Condvar::new(),
        });
        for idx in 0..2 {
            let p_clone = Arc::clone(&p);
            if std::thread::Builder::new()
                .name(format!("enpin-io-{idx}"))
                .spawn(move || loop {
                    let job = {
                        let mut q = p_clone.queue.lock();
                        while q.is_empty() {
                            p_clone.cvar.wait(&mut q);
                        }
                        q.pop_front()
                    };
                    if let Some(task) = job {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(task));
                    }
                }).is_ok() { workers += 1; }
        }
        (p, workers)
    });
    let slot: Arc<(Mutex<Option<std::thread::Result<T>>>, Condvar)> = Arc::new((Mutex::new(None), Condvar::new()));
    let slot_tx = Arc::clone(&slot);
    let job: Box<dyn FnOnce() + Send> = Box::new(move || {
        let val = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
        let (lock, cvar) = &*slot_tx;
        *lock.lock() = Some(val);
        cvar.notify_one();
    });
    if pool.1 == 0 {
        job();
    } else {
        pool.0.queue.lock().push_back(job);
        pool.0.cvar.notify_one();
    }
    StageTask { slot: Some(slot) }
}


#[cfg(all(test, windows))]
#[test]
fn staging_panic_wakes_waiter_and_pool_stays_usable() {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let failed = std::panic::catch_unwind(|| spawn_stage_task(|| panic!("stage fault")).join());
        tx.send(failed.is_err() && spawn_stage_task(|| 42).join() == 42).unwrap();
    });
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(true));
}
/// Strict late-ADS rescue hardlink along with an optional pre-opened `DELETE`-only handle
/// (opened during the `FlushFileBuffers` wait window) so post-rename cleanup avoids a `CreateFileW`.
#[cfg(windows)]
pub(crate) struct AdsGuard {
    pub path: PathBuf,
    del_handle: Option<fs::File>,
}

#[cfg(windows)]
impl Drop for AdsGuard {
    fn drop(&mut self) {
        if !self.path.as_os_str().is_empty() {
            self.remove_link();
        }
    }
}

#[cfg(windows)]
impl AdsGuard {
    /// Delete the hardlink using the pre-opened `DELETE` handle (`FileDispositionInfoEx`),
    /// falling back to `fs::remove_file` if unavailable.
    pub(crate) fn remove(self) {
        drop(self);
    }

    fn remove_link(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, FileDispositionInfoEx, SetFileInformationByHandle,
            FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
            FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
        };
        if let Some(h) = self.del_handle.take() {
            let disp_ex = FILE_DISPOSITION_INFO_EX {
                Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
            };
            let ok = unsafe {
                SetFileInformationByHandle(
                    h.as_raw_handle() as _,
                    FileDispositionInfoEx,
                    (&disp_ex as *const FILE_DISPOSITION_INFO_EX).cast(),
                    std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                )
            };
            if ok == 0 {
                let disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
                let ok2 = unsafe {
                    SetFileInformationByHandle(
                        h.as_raw_handle() as _,
                        FileDispositionInfo,
                        (&disp as *const FILE_DISPOSITION_INFO).cast(),
                        std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                    )
                };
                drop(h);
                if ok2 == 0 {
                    let _ = fs::remove_file(&self.path);
                }
            } else {
                drop(h);
            }
        } else {
            let _ = fs::remove_file(&self.path);
        }
    }

    /// Preserve the hardlink untouched on disk (used when a late ADS appeared on the old file).
    pub(crate) fn preserve(mut self) -> PathBuf {
        drop(self.del_handle.take());
        std::mem::take(&mut self.path)
    }
}

/// Create the strict late-ADS recovery hardlink next to `abs_path`, confirm `old_pinned`
/// observes `nlink == 2` on the same `(dev, ino)`, and pre-open a `DELETE`-only handle
/// to the hardlink while `FlushFileBuffers` is in flight so cleanup requires zero `CreateFileW`.
#[cfg(windows)]
pub(crate) fn create_ads_guard_for_pinned(
    abs_path: &Path,
    old_pinned: &fs::File,
    expected_identity: Option<FileIdentity>,
) -> Result<AdsGuard, String> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let dir = abs_path.parent().unwrap_or_else(|| Path::new("."));
    let base = abs_path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let guard = dir.join(format!(".{base}.enpin.adsguard.{}.{seq}.tmp", std::process::id()));
    fs::hard_link(abs_path, &guard).map_err(|e| {
        format!("[WRITE_FAILED; not_applied] Cannot preserve source for stream recovery: {e}")
    })?;
    let cur = file_identity_for_file(old_pinned);
    let linked_ok = match (expected_identity, cur) {
        (Some(exp), Some(c)) => exp.dev == c.dev && exp.ino == c.ino && c.nlink == 2,
        (None, Some(c)) => c.nlink == 2,
        _ => false,
    };
    if !linked_ok {
        let _ = fs::remove_file(&guard);
        return Err(format!(
            "[STALE_PLAN; not_applied] Destination changed before replacement: {}",
            abs_path.display()
        ));
    }
    let h = with_windows_wide_path(&guard, |wide| unsafe {
        CreateFileW(
            wide.as_ptr(),
            DELETE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    })
    .unwrap_or(INVALID_HANDLE_VALUE);
    let del_handle = if h != INVALID_HANDLE_VALUE && !h.is_null() {
        let f = unsafe { fs::File::from_raw_handle(h as _) };
        if let (Some(cur_id), Some(dh_id)) = (cur, file_identity_for_file(&f)) {
            if cur_id.dev == dh_id.dev && cur_id.ino == dh_id.ino {
                Some(f)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    Ok(AdsGuard { path: guard, del_handle })
}

/// Recheck the destination and preserve staging data if stream inspection fails.
// Keep the Windows writer bound to the renamed object until Gate 2 finishes verification.
// FILE_SHARE_READ permits read verification while excluding other writers and renames.
pub(crate) struct CommittedStage {
    identity: Option<FileIdentity>,
    #[cfg(windows)]
    writer: Option<StagedFile>,
    #[cfg(windows)]
    old_pinned: Option<fs::File>,
    #[cfg(windows)]
    deferred_cleanup: Option<StageTask<()>>,
}

#[allow(dead_code)]
pub(crate) fn finalize_staged_replace(
    stage: StagedFile,
    abs_path: &Path,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
) -> Result<CommittedStage, String> {
    finalize_staged_replace_with_pinned(
        stage,
        abs_path,
        None,
        previous,
        identity,
        #[cfg(windows)]
        None,
    )
}

pub(crate) fn finalize_staged_replace_with_pinned(
    mut stage: StagedFile,
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
    #[cfg(windows)] mut pre_pinned: Option<fs::File>,
) -> Result<CommittedStage, String> {
    #[cfg(not(windows))]
    let _ = expected_canon_key;
    #[cfg(any(windows, unix))]
    let staged_id = Some(file_identity_for_file(&stage.file)
        .ok_or("[TEMP_WRITE_FAILED; not_applied] Cannot identify staged file")?);
    #[cfg(not(any(windows, unix)))]
    let staged_id = None;
    let retry_ms = [0u64, 8, 16, 32, 64, 128];
    let mut last_err = None;
    #[cfg(windows)]
    let mut pin_source = true;
    // The staged temp file lives on the destination volume. FAT/exFAT volumes support
    // neither named data streams nor hard links, so late-ADS auditing and the rescue
    // hardlink guard are unenforceable (and meaningless) there.
    #[cfg(windows)]
    let named_streams_possible = volume_may_have_named_streams_cached(&stage.file, staged_id);
    for &delay in &retry_ms {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        #[cfg(windows)]
        if let Err(err) = require_plain_streams(&stage.file) {
            stage.preserve = true;
            return Err(err);
        }
        #[cfg(windows)]
        let old_pinned = crate::phase::scope("stage:pin_verify", || {
            if let (Some(pinned), Some(prev)) = (pre_pinned.take(), previous) {
                if pin_source {
                    verify_pinned_write_exclusive_handle(&pinned, abs_path, expected_canon_key, prev.len(), identity)?;
                    Ok(Some(pinned))
                } else {
                    drop(pinned);
                    verify_before_replace_pinned(abs_path, previous, identity, false)
                }
            } else {
                verify_before_replace_pinned(abs_path, previous, identity, pin_source)
            }
        })?;
        #[cfg(not(windows))]
        let _old_pinned = verify_before_replace_pinned(abs_path, previous, identity)?;
        // Retain the verified source through rename. Strict mode also preserves a recovery link
        // with a pre-opened DELETE handle so post-rename cleanup uses FileDispositionInfoEx.
        #[cfg(windows)]
        let ads_guard: Option<AdsGuard> = if let Some(ref old_file) = old_pinned {
            if named_streams_possible && (stage.strict_durability || late_ads_rescue_enabled()) {
                Some(create_ads_guard_for_pinned(abs_path, old_file, identity)?)
            } else {
                None
            }
        } else {
            None
        };
        match crate::phase::scope("stage:rename", || stage.commit(abs_path, previous.is_some())) {
            Ok(()) => {
                // Rename already succeeded. A directory flush failure cannot be retried as a rename.
                #[cfg(unix)]
                if stage.strict_durability {
                    let parent = abs_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
                    fs::File::open(parent).and_then(|dir| dir.sync_all()).map_err(|e| format!(
                        "[WRITE_VERIFY_FAILED; uncertain] Renamed {} but failed to sync its directory: {e}",
                        abs_path.display()
                    ))?;
                }
                #[cfg(windows)]
                if let Some(old_file) = old_pinned {
                    // Post-unlink MFT stream audit: if an external writer attached a late ADS
                    // during the sub-microsecond window between pre-check and POSIX rename,
                    // `old_file` still pins the unlinked MFT record so we detect it deterministically.
                    let post_streams = crate::phase::scope("stage:post_ads_check", || {
                        if named_streams_possible {
                            check_named_stream_warning::observe(&old_file)
                        } else {
                            // Stream-free volume: the unlinked object cannot carry named streams.
                            Some(false)
                        }
                    });
                    if post_streams != Some(false) {
                        drop(old_file);
                        drop(stage);
                        let rescued_note = if let Some(g) = ads_guard {
                            let gp = g.preserve();
                            format!(" Preserved original object with late stream(s) at {}.", gp.display())
                        } else {
                            String::new()
                        };
                        return Err(format!(
                            "[LATE_NAMED_STREAM_DETECTED; uncertain] Windows additional data stream appeared on {} right before atomic replacement.{rescued_note}",
                            abs_path.display()
                        ));
                    }
                    let cleanup = spawn_stage_task(move || {
                        crate::phase::scope("stage:drop_old", || drop(old_file));
                        if let Some(g) = ads_guard {
                            g.remove();
                        }
                    });
                    return Ok(CommittedStage {
                        identity: staged_id,
                        writer: Some(stage),
                        old_pinned: None,
                        deferred_cleanup: Some(cleanup),
                    });
                }
                return Ok(CommittedStage {
                    identity: staged_id,
                    #[cfg(windows)]
                    writer: Some(stage),
                    #[cfg(windows)]
                    old_pinned: None,
                    #[cfg(windows)]
                    deferred_cleanup: None,
                });
            }
            Err(e) => {
                #[cfg(windows)]
                {
                    drop(old_pinned);
                    if let Some(g) = ads_guard {
                        g.remove();
                    }
                    // If a non-NTFS filesystem rejected POSIX replace over an open source handle,
                    // retry once without holding the source handle open. On a stream-free volume
                    // strict mode may also unpin safely: there is no late-ADS window to audit.
                    if pin_source
                        && (e.kind() == std::io::ErrorKind::PermissionDenied || is_windows_transient_io_err(&e))
                        && ((!stage.strict_durability && !late_ads_rescue_enabled()) || !named_streams_possible)
                    {
                        pin_source = false;
                        last_err = Some(e);
                        continue;
                    }
                }
                use std::io::ErrorKind;
                #[cfg(windows)]
                let win_transient = is_windows_transient_io_err(&e);
                #[cfg(not(windows))]
                let win_transient = false;
                let transient = win_transient
                    || matches!(e.kind(), ErrorKind::PermissionDenied | ErrorKind::AlreadyExists);
                last_err = Some(e);
                if !transient {
                    break;
                }
            }
        }
    }
    Err(format!(
        "[WRITE_FAILED; not_applied] Atomic rename failed for {}: {}",
        abs_path.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

pub fn atomic_replace_with_retries(
    abs_path: &Path,
    bytes: &[u8],
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
) -> Result<(), String> {
    replace_with_identity(abs_path, bytes, previous, identity).map(|_| ())
}

fn replace_with_identity(
    abs_path: &Path,
    bytes: &[u8],
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
) -> Result<CommittedStage, String> {
    replace_with_identity_and_durability_pinned(
        abs_path,
        None,
        bytes,
        previous,
        identity,
        DurabilityMode::from_env_default(),
        #[cfg(windows)]
        None,
    )
}

#[cfg(windows)]
fn finalize_pre_guarded_replace(
    mut stage: StagedFile,
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
    old_pinned: fs::File,
    ads_guard: Option<AdsGuard>,
    named_streams_possible: bool,
) -> Result<CommittedStage, String> {
    let staged_id = Some(
        file_identity_for_file(&stage.file)
            .ok_or("[TEMP_WRITE_FAILED; not_applied] Cannot identify staged file")?,
    );
    if let Err(err) = require_plain_streams(&stage.file) {
        if let Some(g) = ads_guard {
            g.remove();
        }
        stage.preserve = true;
        return Err(err);
    }
    let Some(prev) = previous else {
        if let Some(g) = ads_guard {
            g.remove();
        }
        return finalize_staged_replace_with_pinned(
            stage,
            abs_path,
            expected_canon_key,
            previous,
            identity,
            Some(old_pinned),
        );
    };
    let expected_nlink = if ads_guard.is_some() { 2 } else { 1 };
    if let Err(err) = crate::phase::scope("stage:pin_verify", || {
        verify_pinned_write_exclusive_handle_nlink(
            &old_pinned,
            abs_path,
            expected_canon_key,
            prev.len(),
            identity,
            expected_nlink,
        )
    }) {
        if let Some(g) = ads_guard {
            g.remove();
        }
        return Err(err);
    }

    match crate::phase::scope("stage:rename", || stage.commit(abs_path, true)) {
        Ok(()) => {
            let post_streams = crate::phase::scope("stage:post_ads_check", || {
                if named_streams_possible {
                    check_named_stream_warning::observe(&old_pinned)
                } else {
                    Some(false)
                }
            });
            if post_streams != Some(false) {
                drop(old_pinned);
                drop(stage);
                let rescued_note = if let Some(g) = ads_guard {
                    let gp = g.preserve();
                    format!(" Preserved original object with late stream(s) at {}.", gp.display())
                } else {
                    String::new()
                };
                return Err(format!(
                    "[LATE_NAMED_STREAM_DETECTED; uncertain] Windows additional data stream appeared on {} right before atomic replacement.{rescued_note}",
                    abs_path.display()
                ));
            }
            // Overlap closing the already-audited unlinked source handle and removing any ADS guard
            // on the I/O worker concurrently with Gate 2 read-back and writer close; Gate 2 joins
            // synchronously before returning.
            let cleanup = spawn_stage_task(move || {
                crate::phase::scope("stage:drop_old", || drop(old_pinned));
                if let Some(g) = ads_guard {
                    g.remove();
                }
            });
            Ok(CommittedStage {
                identity: staged_id,
                writer: Some(stage),
                old_pinned: None,
                deferred_cleanup: Some(cleanup),
            })
        }
        Err(_) => {
            drop(old_pinned);
            if let Some(g) = ads_guard {
                g.remove();
            }
            // Transient rename error: fall back cleanly to the full retry loop with the already-synced stage.
            finalize_staged_replace_with_pinned(
                stage,
                abs_path,
                expected_canon_key,
                previous,
                identity,
                None,
            )
        }
    }
}

fn replace_with_identity_and_durability_pinned(
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    bytes: &[u8],
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
    durability: DurabilityMode,
    #[cfg(windows)] pre_pinned: Option<fs::File>,
) -> Result<CommittedStage, String> {
    #[cfg(windows)]
    if let (Some(pinned), Some(prev)) = (pre_pinned, previous) {
        let named_streams_possible = volume_may_have_named_streams_cached(&pinned, identity);
        if named_streams_possible && (durability.is_strict() || late_ads_rescue_enabled()) {
            return replace_with_identity_and_durability_pinned_arc(
                abs_path,
                expected_canon_key,
                Arc::new(bytes.to_vec()),
                Some(prev),
                identity,
                durability,
                Some(pinned),
            );
        }
        let tmp_path = crate::phase::scope("stage:open_write", || {
            stage_temp_file_with_durability(abs_path, bytes, durability)
        })?;
        return finalize_staged_replace_with_pinned(
            tmp_path,
            abs_path,
            expected_canon_key,
            previous,
            identity,
            Some(pinned),
        );
    }
    let tmp_path = crate::phase::scope("stage:open_write", || {
        stage_temp_file_with_durability(abs_path, bytes, durability)
    })?;
    finalize_staged_replace_with_pinned(
        tmp_path,
        abs_path,
        expected_canon_key,
        previous,
        identity,
        #[cfg(windows)]
        None,
    )
}

fn replace_with_identity_and_durability_pinned_arc(
    abs_path: &Path,
    expected_canon_key: Option<&str>,
    bytes: Arc<Vec<u8>>,
    previous: Option<&[u8]>,
    identity: Option<FileIdentity>,
    durability: DurabilityMode,
    #[cfg(windows)] pre_pinned: Option<fs::File>,
) -> Result<CommittedStage, String> {
    #[cfg(windows)]
    if let (Some(pinned), Some(prev)) = (pre_pinned, previous) {
        let named_streams_possible = volume_may_have_named_streams_cached(&pinned, identity);
        if named_streams_possible && (durability.is_strict() || late_ads_rescue_enabled()) {
            crate::phase::scope("stage:pin_verify", || {
                verify_pinned_write_exclusive_handle_nlink(
                    &pinned,
                    abs_path,
                    expected_canon_key,
                    prev.len(),
                    identity,
                    1,
                )
            })?;
            // Overlap Create+Write+FlushFileBuffers with CreateHardLinkW(ads_guard) on the pinned source.
            let stage_path = abs_path.to_path_buf();
            let stage_bytes = Arc::clone(&bytes);
            let stage_task = spawn_stage_task(move || {
                crate::phase::scope("stage:open_write", || {
                    stage_temp_file_with_durability(&stage_path, &stage_bytes, durability)
                })
            });
            let guard_res = create_ads_guard_for_pinned(abs_path, &pinned, identity);
            let stage_res = stage_task.join();
            let guard = match guard_res {
                Ok(g) => g,
                Err(e) => {
                    drop(stage_res);
                    return Err(e);
                }
            };
            let stage = match stage_res {
                Ok(st) => st,
                Err(e) => {
                    guard.remove();
                    return Err(e);
                }
            };
            return finalize_pre_guarded_replace(
                stage,
                abs_path,
                expected_canon_key,
                Some(prev),
                identity,
                pinned,
                Some(guard),
                true,
            );
        }
        let tmp_path = crate::phase::scope("stage:open_write", || {
            stage_temp_file_with_durability(abs_path, &bytes, durability)
        })?;
        return finalize_staged_replace_with_pinned(
            tmp_path,
            abs_path,
            expected_canon_key,
            previous,
            identity,
            Some(pinned),
        );
    }
    let tmp_path = crate::phase::scope("stage:open_write", || {
        stage_temp_file_with_durability(abs_path, &bytes, durability)
    })?;
    finalize_staged_replace_with_pinned(
        tmp_path,
        abs_path,
        expected_canon_key,
        previous,
        identity,
        #[cfg(windows)]
        None,
    )
}

/// Gate 2 verification: verify exact bytes match `expected` and confirm live OS `FileStamp` and
/// `FileIdentity`. On Windows, when the committed writer handle (`FILE_SHARE_READ`, excluding all
/// other writers and deletes) is still bound to the renamed object, read back through that same
/// handle and verify the directory entry via a metadata-only (`desired_access = 0`) open—avoiding
/// a redundant synchronous AV scan on `GENERIC_READ` while keeping stronger write exclusion.
fn verify_written_bytes_and_identity(
    abs_path: &Path,
    expected: &[u8],
    committed: CommittedStage,
) -> Result<(FileStamp, Option<FileIdentity>), String> {
    let (stamp, id, _) = verify_written_bytes_identity_and_usn(abs_path, expected, committed)?;
    Ok((stamp, id))
}

/// Open `abs_path` for path-based Gate 2 verification, retrying ONLY transient Windows OS
/// sharing/access errors (e.g. AV scanner or indexer briefly holding the renamed target).
/// Never retries `NotFound` or masks content/identity mismatches.
fn open_for_gate2_verify(abs_path: &Path) -> std::io::Result<fs::File> {
    #[cfg(windows)]
    {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{GetLastError, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_GENERIC_READ, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        };
        let mut last_err = 0u32;
        for &delay in &[0u64, 4, 8, 16, 32, 64] {
            if delay > 0 {
                std::thread::sleep(Duration::from_millis(delay));
            }
            let Some(h) = with_windows_wide_path(abs_path, |wide| unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS,
                    std::ptr::null_mut(),
                )
            }) else {
                return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
            };
            if h != INVALID_HANDLE_VALUE && !h.is_null() {
                return Ok(unsafe { fs::File::from_raw_handle(h as _) });
            }
            last_err = unsafe { GetLastError() };
            if !is_windows_transient_code(last_err) {
                break;
            }
        }
        Err(std::io::Error::from_raw_os_error(last_err as i32))
    }
    #[cfg(not(windows))]
    {
        fs::File::open(abs_path)
    }
}

/// Gate 2 stream check on the committed writer handle: provably stream-free volumes (FAT/exFAT)
/// pass cleanly (matching `require_plain_streams`), while stream-capable volumes retry only
/// transient `None` (incomplete/filter-busy) responses and immediately fail on `Some(true)`.
#[cfg(windows)]
fn verify_committed_writer_streams(file: &fs::File, observed: FileIdentity) -> bool {
    if !volume_may_have_named_streams_cached(file, Some(observed)) {
        return true;
    }
    for &delay in &[0u64, 2, 5, 10] {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        match check_named_stream_warning::observe(file) {
            Some(false) => return true,
            Some(true) => return false,
            None => {}
        }
    }
    false
}

fn verify_written_bytes_identity_and_usn(
    abs_path: &Path,
    expected: &[u8],
    committed: CommittedStage,
) -> Result<(FileStamp, Option<FileIdentity>, Option<i64>), String> {
    let staged_id = committed.identity;
    #[cfg(windows)]
    if let Some(mut writer) = committed.writer {
        use std::io::Seek;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        // 1. While the exclusive writer handle (`FILE_SHARE_READ`) blocks all external writes and
        //    deletes, prove from the handle itself (zero `CreateFileW`, zero AV scan):
        //    (a) live OS identity matches staged_id, nlink == 1, size == expected.len();
        //    (b) zero additional named ADS streams on stream-capable volumes;
        //    (c) exact byte-for-byte read-back through the handle with +1 trailing-byte guard.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(writer.file.as_raw_handle() as _, &mut info) } == 0 {
            return Err(format!(
                "[WRITE_VERIFY_FAILED; uncertain] Gate 2 cannot inspect committed handle for {}: {}",
                abs_path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let observed = FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
            nlink: info.nNumberOfLinks as u64,
        };
        let named_streams_possible = volume_may_have_named_streams_cached(&writer.file, Some(observed));
        let id_ok = match staged_id {
            None => true,
            Some(expected_id) if named_streams_possible => expected_id == observed,
            // On FAT/FAT32/exFAT, renaming the same open handle can update its synthesized
            // directory-slot file index; volume serial and link count remain invariant.
            Some(expected_id) => expected_id.dev == observed.dev && observed.nlink == 1,
        };
        if !id_ok {
            return Err(format!(
                "[WRITE_VERIFY_FAILED; uncertain] Target identity changed after rename: {}",
                abs_path.display()
            ));
        }
        if info.nNumberOfLinks != 1 {
            return Err(format!(
                "[WRITE_VERIFY_FAILED; uncertain] Target link count unexpected after rename ({}): {}",
                info.nNumberOfLinks,
                abs_path.display()
            ));
        }
        if !verify_committed_writer_streams(&writer.file, observed) {
            return Err(format!(
                "[WRITE_VERIFY_FAILED; uncertain] Gate 2 stream check failed on {}",
                abs_path.display()
            ));
        }
        writer.file.rewind().map_err(|e| {
            format!(
                "[WRITE_VERIFY_FAILED; uncertain] Gate 2 cannot seek {}: {e}",
                abs_path.display()
            )
        })?;
        if expected.len() < 4096 {
            let mut stack_buf = [0u8; 4096];
            let max_read = expected.len() + 1;
            let mut total = 0usize;
            while total < max_read {
                match writer.file.read(&mut stack_buf[total..max_read]) {
                    Ok(0) => break,
                    Ok(n) => total += n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        return Err(format!(
                            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 failed reading {}: {e}",
                            abs_path.display()
                        ));
                    }
                }
            }
            if total != expected.len() || &stack_buf[..total] != expected {
                return Err(format!(
                    "[WRITE_VERIFY_FAILED; uncertain] Gate 2 mismatch on {} (read {}B with limit, expected {}B); preserved disk state without rollback.",
                    abs_path.display(),
                    total,
                    expected.len()
                ));
            }
        } else {
            let mut written = Vec::with_capacity(expected.len());
            (&mut writer.file)
                .take(expected.len() as u64 + 1)
                .read_to_end(&mut written)
                .map_err(|e| {
                    format!(
                        "[WRITE_VERIFY_FAILED; uncertain] Gate 2 failed reading {}: {e}",
                        abs_path.display()
                    )
                })?;
            if written != expected {
                return Err(format!(
                    "[WRITE_VERIFY_FAILED; uncertain] Gate 2 mismatch on {} (read {}B with limit, expected {}B); preserved disk state without rollback.",
                    abs_path.display(),
                    written.len(),
                    expected.len()
                ));
            }
        }
        let stamp = FileStamp::from_win_handle_info(&info);
        // Close writer handle cleanly so the destination is unlocked immediately.
        // USN advances by one USN_REASON_CLOSE record on CloseHandle, so leave `usn: None` here;
        // the next read validates live bytes and upgrades the snapshot's USN.
        crate::phase::scope("gate2:drop_writer", || drop(writer));
        if let Some(old) = committed.old_pinned {
            crate::phase::scope("stage:drop_old", || drop(old));
        }
        // Ensure any overlapped post-rename cleanup (unlinking ads_guard) has completed
        // synchronously before Gate 2 returns and before the lock is released.
        if let Some(cleanup) = committed.deferred_cleanup {
            cleanup.join();
        }
        return Ok((stamp, Some(observed), None));
    }

    let mut f = open_for_gate2_verify(abs_path).map_err(|e| {
        format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 cannot re-read {}: {e}",
            abs_path.display()
        )
    })?;
    // Bound the read even if a different object is substituted.
    let mut written = Vec::with_capacity(expected.len());
    (&mut f).take(expected.len() as u64 + 1).read_to_end(&mut written).map_err(|e| {
        format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 failed reading {}: {e}",
            abs_path.display()
        )
    })?;
    if written != expected {
        return Err(format!(
            "[WRITE_VERIFY_FAILED; uncertain] Gate 2 mismatch on {} (read {}B with limit, expected {}B); preserved disk state without rollback.",
            abs_path.display(),
            written.len(),
            expected.len()
        ));
    }
    let stamp = f
        .metadata()
        .map(|m| FileStamp::from_meta(&m))
        .unwrap_or(FileStamp {
            size: expected.len() as u64,
            mtime_ns: 0,
            dev: 0,
            ino: 0,
        });
    let observed = file_identity_for_file(&f);
    if staged_id.is_some() && staged_id != observed {
        return Err(format!("[WRITE_VERIFY_FAILED; uncertain] Target identity changed after rename: {}", abs_path.display()));
    }
    // Shared reopen did not exclude external writers; leave USN None so the next read upgrades cleanly.
    Ok((stamp, observed, None))
}

pub fn strip_bom_len_from_raw(raw: &[u8], norm_enc: &str) -> usize {
    leading_bom_len(raw, norm_enc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn committed_writer_guards_the_name_until_verification() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("committed.txt");
        let moved = dir.path().join("moved.txt");
        let committed = replace_with_identity(&path, b"abc", None, None).unwrap();
        assert!(fs::rename(&path, &moved).is_err());
        assert!(fs::OpenOptions::new().write(true).open(&path).is_err());
        let (_, identity) = verify_written_bytes_and_identity(&path, b"abc", committed).unwrap();
        assert!(identity.is_some());
        fs::rename(&path, &moved).unwrap();
        assert_eq!(fs::read(moved).unwrap(), b"abc");
    }

    #[test]
    fn gate_two_detects_trailing_data_and_releases_the_file_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("long.txt");
        let committed = replace_with_identity(&path, b"abcdef", None, None).unwrap();
        let err = verify_written_bytes_and_identity(&path, b"abc", committed).unwrap_err();
        assert!(err.contains("uncertain"));
        assert_eq!(fs::read(&path).unwrap(), b"abcdef");
        fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn gate_two_fallback_retries_transient_sharing_violation_and_still_rejects_mismatch() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transient_gate2.c");
        fs::write(&path, b"int verified = 42;\r\n").unwrap();
        let id = file_identity_for_path(&path).unwrap();

        // Hold an exclusive handle (share_mode = 0) briefly to simulate AV/indexer contention
        // causing ERROR_SHARING_VIOLATION (os error 32) on Gate 2 path reopen.
        let excl = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            drop(excl);
        });
        let detached = CommittedStage {
            identity: Some(id),
            writer: None,
            old_pinned: None,
            deferred_cleanup: None,
        };
        let (_, verified_id) =
            verify_written_bytes_and_identity(&path, b"int verified = 42;\r\n", detached).unwrap();
        releaser.join().unwrap();
        assert_eq!(verified_id, Some(id));

        // Genuine 1-byte content mismatch MUST NEVER be masked or retried into success.
        let detached_mismatch = CommittedStage {
            identity: Some(id),
            writer: None,
            old_pinned: None,
            deferred_cleanup: None,
        };
        let err = verify_written_bytes_and_identity(&path, b"int verified = 99;\r\n", detached_mismatch)
            .unwrap_err();
        assert!(err.starts_with("[WRITE_VERIFY_FAILED; uncertain]"), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"int verified = 42;\r\n");
    }

    #[cfg(windows)]
    #[test]
    fn gate_two_committed_writer_rejects_late_ads_attached_after_rename() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("late_writer_ads.c");
        let committed = replace_with_identity(&path, b"int x = 1;\n", None, None).unwrap();
        // Even while writer holds FILE_SHARE_READ on ::$DATA, NTFS allows creating a named ADS.
        // Gate 2 stream verification must detect it and fail closed with WRITE_VERIFY_FAILED.
        fs::write(format!("{}:injected:$DATA", path.display()), b"extra").unwrap();
        let err = verify_written_bytes_and_identity(&path, b"int x = 1;\n", committed).unwrap_err();
        assert!(err.starts_with("[WRITE_VERIFY_FAILED; uncertain]"), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"int x = 1;\n");
    }

    #[test]
    fn concurrent_journal_pressure_cannot_evict_part_of_pending_patch() {
        let store = CharsetStore::new();
        let entry = |batch_id| UndoEntry {
            id: store.allocate_undo_id(),
            batch_id,
            op: "test".into(),
            abs_path: PathBuf::new(),
            before: None,
            after: None,
            after_identity: None,
        };
        let batch_id = Some(store.allocate_batch_id());
        let mut pending = PendingUndo::new(&store, 2);
        pending.record(entry(batch_id));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for _ in 0..MAX_UNDO_ENTRIES {
                    store.push_undo(entry(None));
                }
            }).join().unwrap();
        });
        assert!(store.journal.lock().iter().all(|e| e.batch_id() != batch_id));

        pending.record(entry(batch_id));
        drop(pending);
        let journal = store.journal.lock();
        assert_eq!(journal.len(), MAX_UNDO_ENTRIES);
        assert_eq!(journal.iter().filter(|e| e.batch_id() == batch_id).count(), 2);
    }

    #[test]
    fn open_and_read_writable_regular_stamp_matches_from_meta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.c");
        fs::write(&path, b"// \xd6\xd0\xce\xc4\r\nint x = 1;\r\n").unwrap();
        let meta = fs::metadata(&path).unwrap();
        let expected = FileStamp::from_meta(&meta);
        let (raw, stamp, _id) = open_and_read_writable_regular(&path).unwrap();
        assert_eq!(raw.len(), meta.len() as usize);
        assert_eq!(stamp, expected);
    }

    #[cfg(windows)]
    #[test]
    fn warm_mutation_refreshes_identity_for_completed_equal_body_save() {
        use std::os::windows::fs::FileTimesExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("motor.c");
        let stage = dir.path().join("first.c");
        let later = dir.path().join("second.c");
        let raw = b"int motor = 1;\r\n";
        let fixed = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for name in [&path, &stage, &later] {
            fs::write(name, raw).unwrap();
            let f = fs::File::options().write(true).open(name).unwrap();
            f.set_times(fs::FileTimes::new().set_created(fixed).set_modified(fixed)).unwrap();
        }

        let store = CharsetStore::new();
        let cached = store.read_snapshot(&path, Some("agent")).unwrap();
        let reader = CharsetStore::new();
        let original = reader.inspect_snapshot_cached(&path).unwrap();
        fs::rename(&stage, &path).unwrap();
        let replacement = reader.inspect_snapshot_cached(&path).unwrap();
        assert_ne!(original.identity, replacement.identity);
        assert_eq!(replacement.identity, file_identity_for_path(&path));
        let (_, current_stamp, current_identity) = open_and_read_writable_regular(&path).unwrap();
        assert_eq!(cached.stamp, current_stamp);
        assert!(current_identity.is_some() && cached.identity != current_identity);

        let planned = store.inspect_live_for_mutation(&path).unwrap();
        assert_eq!(planned.identity, current_identity, "a fresh mutation must use the newly opened object");
        assert_eq!(planned.raw.as_slice(), raw);
        assert_eq!(planned.sha1, cached.sha1);
        verify_before_replace(&path, Some(raw), planned.identity).unwrap();

        // If a second equal-body save happens after planning, the final guard must still reject it.
        fs::rename(&later, &path).unwrap();
        let (_, later_stamp, later_identity) = open_and_read_writable_regular(&path).unwrap();
        assert_eq!(later_stamp, current_stamp);
        assert!(later_identity.is_some() && later_identity != current_identity);
        let err = atomic_replace_with_retries(&path, b"int motor = 2;\r\n", Some(raw), planned.identity).unwrap_err();
        assert!(err.contains("STALE_PLAN"), "{err}");
        assert_eq!(fs::read(&path).unwrap(), raw);
        assert_eq!(file_identity_for_path(&path), later_identity);
    }

    #[test]
    fn cached_reader_rechecks_live_bytes_and_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reader.c");
        let store = CharsetStore::new();
        fs::write(&path, b"int a;").unwrap();
        let first = store.inspect_snapshot_cached(&path).unwrap();
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, b"int b;").unwrap();
        fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(mtime).unwrap();
        let changed = store.inspect_snapshot_cached(&path).unwrap();
        assert_eq!(changed.raw.as_slice(), b"int b;");
        assert_ne!(first.sha1, changed.sha1);
        fs::remove_file(&path).unwrap();
        assert!(store.inspect_snapshot_cached(&path).unwrap_err().contains("NOT_FOUND"));
    }

    #[test]
    fn warm_cache_after_write_still_catches_restored_mtime_tamper() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("motor.c");
        fs::write(&path, b"// \xb5\xe7\xbb\xfa\r\nint speed = 100;\r\n").unwrap();

        let store = CharsetStore::new();
        let r1 = store.read_snapshot(&path, Some("agent")).unwrap();
        assert!(r1.text.contains("speed = 100"));

        let w1 = store
            .write_file_safe(&path, "// 电机\nint speed = 200;\n", Some(&r1.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(w1.applied && w1.changed);

        // Warm cache read returns written version
        let r2 = store.read_snapshot(&path, Some("agent")).unwrap();
        assert_eq!(r2.sha1, w1.version);
        assert!(r2.text.contains("speed = 200"));

        // Identical write succeeds as unchanged no-op
        let w2 = store
            .write_file_safe(&path, "// 电机\nint speed = 200;\n", Some(&r2.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(!w2.changed);
        assert_eq!(w2.version, w1.version);

        // External same-length edit with restored mtime
        let meta = fs::metadata(&path).unwrap();
        fs::write(&path, b"// \xb5\xe7\xbb\xfa\r\nint speed = 999;\r\n").unwrap();
        let f = fs::File::options().write(true).open(&path).unwrap();
        f.set_times(fs::FileTimes::new().set_modified(meta.modified().unwrap())).unwrap();
        drop(f);

        let r3 = store.inspect_snapshot_cached(&path).unwrap();
        assert!(r3.text.contains("speed = 999"), "cache returned stale text: {}", r3.text);
        assert_ne!(r3.sha1, w1.version);

        // Baseline-guarded write without expectedVersion still refuses with STALE_READ
        let err = store
            .write_file_safe(&path, "// 电机\nint speed = 300;\n", None, Some("agent"), None, "write")
            .unwrap_err();
        assert!(err.contains("STALE_READ"), "expected STALE_READ, got: {err}");
    }

    #[test]
    fn utf8_write_with_leading_bom_caches_bom_stripped_text() {
        let dir = tempfile::tempdir().unwrap();
        let new_file = dir.path().join("new_bom.txt");
        let existing_file = dir.path().join("existing_nobom.txt");
        fs::write(&existing_file, b"plain\n").unwrap();

        let store = CharsetStore::new();
        let out_new = store
            .write_file_safe(&new_file, "\u{feff}hello\n", Some("absent"), Some("agent"), None, "write")
            .unwrap();
        assert!(out_new.applied && out_new.bom);
        let snap_new = store.inspect_snapshot_cached(&new_file).unwrap();
        assert!(snap_new.bom);
        assert_eq!(snap_new.text.as_str(), "hello\n");

        // Overwriting an existing non-BOM UTF-8 file with literal U+FEFF must also keep cached text BOM-free
        let r0 = store.read_snapshot(&existing_file, Some("agent")).unwrap();
        let out_ov = store
            .write_file_safe(&existing_file, "\u{feff}hello\n", Some(&r0.sha1), Some("agent"), None, "write")
            .unwrap();
        assert!(out_ov.applied);
        let snap_ov = store.inspect_snapshot_cached(&existing_file).unwrap();
        assert!(snap_ov.bom);
        assert_eq!(snap_ov.text.as_str(), "hello\n");
    }
}


#[cfg(test)]
mod auto_fix_receipt_tests {
    use super::*;

    const MIXED: &[u8] = b"int a;\r\nint b;\r\nint c;\n";
    const NORMALIZED: &[u8] = b"int a;\r\nint b;\r\nint c;\r\n";

    #[test]
    fn auto_fix_preview_labels_selected_files_without_changing_directory_labels() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let nested = sub.join("child.c");
        let top = dir.path().join("sample.c");
        fs::write(&nested, MIXED).unwrap();
        fs::write(&top, MIXED).unwrap();
        let store = CharsetStore::new();

        for (root, expected) in [
            (top.as_path(), vec!["sample.c -> CRLF"]),
            (nested.as_path(), vec!["child.c -> CRLF"]),
            (sub.as_path(), vec!["child.c -> CRLF"]),
            (dir.path(), vec!["sample.c -> CRLF", "sub/child.c -> CRLF"]),
        ] {
            let preview = store.auto_fix_mixed_eol(root, true).unwrap();
            assert_eq!(preview.files.iter().map(|item| item.label()).collect::<Vec<_>>(), expected);
            assert!(preview.batch_id.is_none());
        }
        assert_eq!(fs::read(top).unwrap(), MIXED);
        assert_eq!(fs::read(nested).unwrap(), MIXED);
    }

    #[test]
    fn post_rename_failure_journals_only_the_verified_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.c");
        let z = dir.path().join("z.c");
        fs::write(&a, MIXED).unwrap();
        fs::write(&z, MIXED).unwrap();
        let store = CharsetStore::new();
        let fail = store.auto_fix_mixed_eol_inner(dir.path(), false, |path| {
            if path == z {
                assert_eq!(fs::read(path).unwrap(), NORMALIZED);
                return Err("[WRITE_VERIFY_FAILED; uncertain] simulated failed read-back".into());
            }
            Ok(())
        }).unwrap_err();
        assert!(fail.failed_operation_may_have_mutated);
        assert_eq!(fail.failed_path.as_deref(), Some("z.c"));
        assert_eq!(fail.completed.files.len(), 1);
        assert_eq!(fail.completed.files[0].path, "a.c");
        let target = format!("batch:{}", fail.completed.batch_id.unwrap());
        assert_eq!(store.undo_last(Some(&target), dir.path(), true).unwrap().len(), 1);
        assert_eq!(fs::read(&a).unwrap(), NORMALIZED);
        let undo = store.undo_last(Some(&target), dir.path(), false).unwrap();
        assert_eq!(undo.len(), 1);
        assert_eq!(fs::read(&a).unwrap(), MIXED);
        assert_eq!(fs::read(&z).unwrap(), NORMALIZED);
        assert!(store.undo_last(Some("z.c"), dir.path(), false).is_err());
    }

    #[test]
    fn first_unverified_write_has_no_batch_or_known_completed_file() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.c");
        fs::write(&a, MIXED).unwrap();
        let store = CharsetStore::new();
        let fail = store.auto_fix_mixed_eol_inner(dir.path(), false, |_| {
            Err("[WRITE_VERIFY_FAILED; uncertain] simulated failed read-back".into())
        }).unwrap_err();
        assert!(fail.failed_operation_may_have_mutated);
        assert_eq!(fail.failed_path.as_deref(), Some("a.c"));
        assert!(fail.completed.files.is_empty());
        assert!(fail.completed.batch_id.is_none());
        assert_eq!(fs::read(&a).unwrap(), NORMALIZED);
        assert!(store.undo_last(None, dir.path(), false).is_err());
    }

    #[test]
    fn oversized_auto_fix_stops_before_first_write_that_requires_undo_capacity() {
        let dir = tempfile::tempdir().unwrap();
        let paths: Vec<_> = (0..=MAX_UNDO_ENTRIES).map(|i| dir.path().join(format!("{i:03}.c"))).collect();
        for target in &paths {
            fs::write(target, MIXED).unwrap();
        }
        let store = CharsetStore::new();
        let preview = store.auto_fix_mixed_eol(dir.path(), true).unwrap();
        assert_eq!(preview.files.len(), MAX_UNDO_ENTRIES + 1);
        assert!(preview.batch_id.is_none());
        let fail = store.auto_fix_mixed_eol(dir.path(), false).unwrap_err();
        assert!(fail.message.starts_with("[UNDO_LIMIT; not_applied]"), "{fail:?}");
        assert!(fail.completed.batch_id.is_none());
        assert!(fail.completed.files.is_empty());
        assert!(!fail.failed_operation_may_have_mutated);
        assert!(paths.iter().all(|p| fs::read(p).unwrap() == MIXED));
        assert!(store.undo_last(None, dir.path(), false).is_err());
    }
}

#[cfg(test)]
mod check_encoding_ambiguity_tests {
    use super::*;

    #[test]
    fn adaptive_check_compares_only_a_complete_exact_alternate_interpretation() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        let ambiguous = b"// \xc2\xa9\r\nint rpm = 4;\r\n";
        let cases = [
            ("both.c", ambiguous.to_vec(), true),
            ("ascii.c", b"// ordinary\n".to_vec(), false),
            ("bom.c", [b"\xef\xbb\xbf".as_slice(), ambiguous].concat(), false),
            ("gbk.c", b"// \xb5\xe7\xbb\xfa\n".to_vec(), false),
            ("late-conflict.c", [ambiguous.as_slice(), "// 中\n".as_bytes()].concat(), false),
            ("oversize.c", [ambiguous.as_slice(), &vec![b' '; 64 * 1024]].concat(), false),
        ];
        for (name, bytes, expected) in cases {
            let path = root.path().join(name);
            fs::write(&path, &bytes).unwrap();
            let (snapshot, note) = store.inspect_snapshot_for_explain(&path).unwrap();
            assert_eq!(note, expected, "{name}");
            assert_eq!(snapshot.raw.as_slice(), bytes);
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }

        let path = root.path().join("both.c");
        fs::write(root.path().join(".enpin.json"), br#"{"sourceEncoding":"UTF-8","overrides":[{"pattern":"both.c","encoding":"GBK","force":true}]}"#).unwrap();
        // New store models a separate configured run without relying on config-cache timing.
        let (snapshot, note) = CharsetStore::new().inspect_snapshot_for_explain(&path).unwrap();
        assert_eq!(snapshot.encoding, "GBK");
        assert!(!note);
    }
}


#[cfg(test)]
mod reverse_undo_receipt_tests {
    use super::*;

    const A0: &[u8] = b"// \xb5\xe7\xbb\xfa\r\nint rpm = 1;\r\n";
    const A1: &[u8] = b"// \xb5\xe7\xbb\xfa\r\nint rpm = 2;\r\n";
    const B0: &[u8] = b"\xef\xbb\xbf// UTF8\nint mode = 1;\n";
    const B1: &[u8] = b"\xef\xbb\xbf// UTF8\nint mode = 2;\n";

    fn edited_fixture() -> (tempfile::TempDir, CharsetStore, u64) {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join(".enpin.json"), br#"{"sourceEncoding":"GBK"}"#).unwrap();
        fs::write(root.path().join("a.c"), A0).unwrap();
        fs::write(root.path().join("b.c"), B0).unwrap();
        let store = CharsetStore::new();
        let patch = "*** Begin Patch\n*** Update File: a.c\n@@\n-int rpm = 1;\n+int rpm = 2;\n*** Update File: b.c\n@@\n-int mode = 1;\n+int mode = 2;\n*** End Patch";
        let result = crate::edit::execute_apply_patch(&store, root.path(), patch, None, None).unwrap();
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A1);
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), B1);
        (root, store, result.batch_id.unwrap())
    }

    #[test]
    fn confirmed_prefix_is_consumed_and_only_exact_remaining_target_is_reported() {
        let (root, store, bid) = edited_fixture();
        let target = format!("batch:{bid}");
        let mut receipt = None;
        let err = store.undo_last_inner(Some(&target), root.path(), false, &mut receipt, |point| {
            if point == UndoTestPoint::BeforeStep(1) {
                Err("[WRITE_FAILED; not_applied] isolated stop before second undo step".into())
            } else { Ok(()) }
        }).unwrap_err();
        assert_eq!(err, "[ROLLBACK_FAILED; uncertain] Partial undo (1 completed): [WRITE_FAILED; not_applied] isolated stop before second undo step");
        let receipt = receipt.unwrap();
        assert_eq!(receipt.completed.iter().map(|item| item.id).collect::<Vec<_>>(), [2]);
        assert_eq!(receipt.failed_item_id, 1);
        assert!(!receipt.failed_operation_may_have_mutated);
        assert_eq!(receipt.remaining_ids, [1]);
        assert_eq!(receipt.remaining_selector.as_deref(), Some("#1"));
        assert_eq!(receipt.touched_paths.len(), 1);
        assert!(receipt.touched_paths[0].ends_with("b.c"));
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A1);
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), B0);
        assert_eq!(store.read_snapshot(&root.path().join("b.c"), None).unwrap().raw.as_slice(), B0);
        assert!(store.undo_last(Some("#2"), root.path(), true).is_err());
        assert_eq!(store.undo_last(Some(&target), root.path(), true).unwrap()[0].id, 1);
        assert_eq!(store.undo_last(receipt.remaining_selector.as_deref(), root.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A0);
    }

    #[test]
    fn second_undo_landed_but_not_verified_keeps_its_ticket_and_never_claims_it_completed() {
        let (root, store, bid) = edited_fixture();
        let target = format!("batch:{bid}");
        let mut receipt = None;
        let err = store.undo_last_inner(Some(&target), root.path(), false, &mut receipt, |point| {
            if point == UndoTestPoint::BeforeRestoreVerification(1) {
                Err("[ROLLBACK_FAILED; uncertain] test-only loss of second verification".into())
            } else { Ok(()) }
        }).unwrap_err();
        assert!(err.starts_with("[ROLLBACK_FAILED; uncertain] Partial undo (1 completed)"));
        let receipt = receipt.unwrap();
        assert_eq!(receipt.completed.iter().map(|item| item.id).collect::<Vec<_>>(), [2]);
        assert_eq!(receipt.failed_item_id, 1);
        assert!(receipt.failed_operation_may_have_mutated);
        assert_eq!(receipt.remaining_ids, [1]);
        assert_eq!(receipt.remaining_selector.as_deref(), Some("#1"));
        assert_eq!(receipt.touched_paths.len(), 2);
        assert!(receipt.touched_paths[1].ends_with("a.c"));
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A0);
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), B0);
        assert!(store.undo_last(Some("#1"), root.path(), true).unwrap_err().starts_with("[CONFLICT; not_applied]"));
        assert!(store.undo_last(Some("#2"), root.path(), true).unwrap_err().starts_with("[NOT_FOUND; not_applied]"));
        assert_eq!(store.read_snapshot(&root.path().join("a.c"), None).unwrap().raw.as_slice(), A0);
    }

    #[test]
    fn remaining_batch_selector_resolves_to_exact_unconsumed_set_in_reverse_order() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        for name in ["a.c", "b.c", "c.c"] {
            fs::write(root.path().join(name), b"before\n").unwrap();
        }
        let patch = "*** Begin Patch\n*** Update File: a.c\n@@\n-before\n+after\n*** Update File: b.c\n@@\n-before\n+after\n*** Update File: c.c\n@@\n-before\n+after\n*** End Patch";
        let batch = crate::edit::execute_apply_patch(&store, root.path(), patch, None, None).unwrap().batch_id.unwrap();
        let selector = format!("batch:{batch}");
        let mut receipt = None;
        store.undo_last_inner(Some(&selector), root.path(), false, &mut receipt, |point| {
            if point == UndoTestPoint::BeforeStep(1) {
                Err("[WRITE_FAILED; not_applied] ordinary isolated prewrite stop".into())
            } else { Ok(()) }
        }).unwrap_err();
        let receipt = receipt.unwrap();
        assert_eq!(receipt.completed[0].id, 3);
        assert_eq!(receipt.remaining_ids, [2, 1]);
        assert_eq!(receipt.remaining_selector.as_deref(), Some(selector.as_str()));
        assert_eq!(store.undo_last(receipt.remaining_selector.as_deref(), root.path(), true).unwrap()
            .into_iter().map(|item| item.id).collect::<Vec<_>>(), [2, 1]);
        assert_eq!(fs::read(root.path().join("c.c")).unwrap(), b"before\n");
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), b"after\n");
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), b"after\n");
    }

    #[test]
    fn no_verified_prefix_differentiates_prewrite_refusal_and_first_unknown() {
        let (root, store, bid) = edited_fixture();
        let target = format!("batch:{bid}");
        let mut receipt = None;
        let err = store.undo_last_inner(Some(&target), root.path(), false, &mut receipt, |_| {
            Err("[WRITE_FAILED; not_applied] test-only stop before any mutation".into())
        }).unwrap_err();
        assert!(err.starts_with("[WRITE_FAILED; not_applied]"));
        assert!(receipt.is_none());
        let preview = store.undo_last(Some(&target), root.path(), true).unwrap();
        assert_eq!(preview.iter().map(|e| e.id).collect::<Vec<_>>(), [2, 1]);
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A1);
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), B1);

        let err = store.undo_last_inner(Some("#1"), root.path(), false, &mut receipt, |point| {
            if point == UndoTestPoint::BeforeRestoreVerification(0) {
                Err("[ROLLBACK_FAILED; uncertain] test-only loss of first verification".into())
            } else { Ok(()) }
        }).unwrap_err();
        assert!(err.starts_with("[ROLLBACK_FAILED; uncertain]"));
        let receipt = receipt.unwrap();
        assert!(receipt.completed.is_empty());
        assert!(receipt.failed_operation_may_have_mutated);
        assert_eq!(receipt.remaining_ids, [1]); // The unchanged sibling ticket was not selected.
        assert_eq!(receipt.remaining_selector.as_deref(), Some("#1"));
        assert_eq!(fs::read(root.path().join("a.c")).unwrap(), A0);
        assert_eq!(fs::read(root.path().join("b.c")).unwrap(), B1);
    }
}

#[cfg(test)]
mod rename_pair_scaffold_tests {
    use super::*;

    fn pair(id: u64, batch: u64, root: &Path) -> JournalRecord {
        JournalRecord::RenamePair(Arc::new(RenamePair {
            id, batch_id: Some(batch), source: root.join("a.c"), destination: root.join("b.c"),
            volume_serial: 777, file_id: [8; 16],
            main_bytes: Arc::new(b"original main bytes".to_vec()),
            named_streams: vec![RenameStreamProof { name: "note".encode_utf16().collect(), byte_len: 0, sha256: [9; 32] }],
        }))
    }

    fn ordinary(id: u64, batch: Option<u64>, abs_path: PathBuf, before: &[u8], after: &[u8]) -> UndoEntry {
        UndoEntry {
            id, batch_id: batch, op: "apply_patch".into(),
            before: Some(Arc::new(before.to_vec())), after: Some(Arc::new(after.to_vec())),
            after_identity: file_identity_for_path(&abs_path), abs_path,
        }
    }

    #[test]
    fn paired_selectors_keep_named_proof_and_both_paths_in_one_record() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        fs::write(root.path().join("b.c"), b"not authoritative; selector does not inspect the contents").unwrap();
        store.append_journal_records(std::iter::once(pair(1, 9, root.path())));
        for selector in [Some("a.c"), Some("./b.c"), Some("#1"), Some("batch:9"), Some("b9"), None] {
            let chosen = store.select_undo_records(selector, root.path()).unwrap();
            assert_eq!(chosen.len(), 1);
            let JournalRecord::RenamePair(proof) = &chosen[0] else { panic!("a pair must never flatten into ordinary entries"); };
            assert_eq!((proof.id, proof.batch_id, proof.volume_serial, proof.file_id), (1, Some(9), 777, [8; 16]));
            assert_eq!(proof.main_bytes.as_slice(), b"original main bytes");
            assert_eq!(proof.named_streams[0].name, vec![110, 111, 116, 101]);
            assert_eq!(proof.named_streams[0].byte_len, 0);
            assert_eq!(proof.named_streams[0].sha256, [9; 32]);
            assert_eq!(chosen[0].affected_paths().collect::<Vec<_>>(), [proof.source.as_path(), proof.destination.as_path()]);
        }
    }

    #[test]
    fn dormant_pair_rejects_entire_selected_batch_before_any_legacy_write() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        let c = root.path().join("ordinary.c");
        fs::write(&c, b"after\n").unwrap();
        store.append_journal_records(std::iter::once(pair(1, 9, root.path())));
        store.push_undo(ordinary(2, Some(9), c.clone(), b"before\n", b"after\n"));
        assert_eq!(store.select_undo_records(Some("batch:9"), root.path()).unwrap().iter()
            .map(JournalRecord::id).collect::<Vec<_>>(), [2, 1]);
        for dry_run in [true, false] {
            let err = store.undo_last_with_receipt(Some("batch:9"), root.path(), dry_run).unwrap_err();
            assert!(err.message.starts_with("[UNSUPPORTED_FILE; not_applied]"));
            assert!(err.receipt.is_none());
            assert_eq!(fs::read(&c).unwrap(), b"after\n");
            assert!(!root.path().join("a.c").exists() && !root.path().join("b.c").exists());
            assert_eq!(store.journal.lock().len(), 2);
        }
        // Exact ID still selects only its existing ordinary entry.
        assert_eq!(store.undo_last(Some("#2"), root.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&c).unwrap(), b"before\n");
        assert_eq!(store.journal.lock()[0].id(), 1);
    }

    #[test]
    fn paired_ticket_evicts_as_one_slot_with_its_oldest_batch() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        store.append_journal_records(std::iter::once(pair(1, 2, root.path())));
        store.push_undo(ordinary(2, Some(2), root.path().join("older.c"), b"before", b"after"));
        for i in 3..=MAX_UNDO_ENTRIES as u64 {
            store.push_undo(ordinary(i, None, root.path().join(format!("f-{i}.c")), b"before", b"after"));
        }
        assert_eq!(store.journal.lock().len(), MAX_UNDO_ENTRIES);
        store.push_undo(ordinary(900, None, root.path().join("newest.c"), b"before", b"after"));
        assert_eq!(store.journal.lock().len(), MAX_UNDO_ENTRIES - 1);
        for selector in ["a.c", "b.c", "#1", "#2", "batch:2"] {
            assert!(store.select_undo_records(Some(selector), root.path()).is_err());
        }
        assert_eq!(store.select_undo_records(None, root.path()).unwrap()[0].id(), 900);
    }

    #[test]
    fn paired_affected_paths_invalidate_both_read_snapshots_without_erasing_baselines() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        let a = root.path().join("a.c");
        let b = root.path().join("b.c");
        let c = root.path().join("unrelated.c");
        let keys: Vec<_> = [&a, &b, &c].into_iter().map(|p| {
            fs::write(p, b"real snapshot bytes\n").unwrap();
            let snap = store.read_snapshot(p, Some("agent")).unwrap();
            (snap.key.clone(), snap.sha1.clone())
        }).collect();
        assert!(keys.iter().all(|(key, _)| store.cache.lock().contains_key(key)));
        store.invalidate_undo_record(&pair(1, 9, root.path()));
        assert!(!store.cache.lock().contains_key(&keys[0].0));
        assert!(!store.cache.lock().contains_key(&keys[1].0));
        assert!(store.cache.lock().contains_key(&keys[2].0));
        for (key, version) in keys {
            assert_eq!(store.lookup_baseline(&key, Some("agent")).as_deref(), Some(version.as_str()));
        }
    }

    #[test]
    fn chained_ordinary_undo_does_not_rebind_across_a_paired_endpoint() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        let a = root.path().join("a.c");
        fs::write(&a, b"latest\n").unwrap();
        let first = ordinary(1, None, a.clone(), b"earliest\n", b"middle\n");
        let earlier_id = first.after_identity;
        store.push_undo(first);
        store.append_journal_records(std::iter::once(pair(2, 9, root.path())));
        store.push_undo(ordinary(3, None, a.clone(), b"middle\n", b"latest\n"));
        assert_eq!(store.undo_last(Some("#3"), root.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&a).unwrap(), b"middle\n");
        let chosen = store.select_undo_records(Some("#2"), root.path()).unwrap();
        let JournalRecord::RenamePair(p) = &chosen[0] else { panic!("paired record was altered"); };
        assert_eq!((p.volume_serial, p.file_id), (777, [8; 16]));
        let older = store.select_undo_records(Some("#1"), root.path()).unwrap();
        assert_eq!(older[0].ordinary().unwrap().after_identity, earlier_id);
        if earlier_id.is_some() && earlier_id != file_identity_for_path(&a) {
            assert!(store.undo_last(Some("#1"), root.path(), true).unwrap_err().starts_with("[CONFLICT; not_applied]"));
        }
    }

    #[test]
    fn unpaired_ordinary_chain_still_refreshes_the_preceding_ticket() {
        let root = tempfile::tempdir().unwrap();
        let store = CharsetStore::new();
        let a = root.path().join("a.c");
        fs::write(&a, b"latest\n").unwrap();
        store.push_undo(ordinary(1, None, a.clone(), b"earliest\n", b"middle\n"));
        store.push_undo(ordinary(3, None, a.clone(), b"middle\n", b"latest\n"));
        assert_eq!(store.undo_last(Some("#3"), root.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&a).unwrap(), b"middle\n");
        assert_eq!(store.undo_last(Some("#1"), root.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&a).unwrap(), b"earliest\n");
    }

    #[test]
    fn durability_write_through_and_strict_both_commit_and_verify() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(".enpin.json"),
            r#"{"sourceEncoding":"GBK","durability":"strict"}"#,
        )
        .unwrap();
        let target = dir.path().join("strict_motor.c");
        let gbk_init = crate::encoding::encode_strict("// 电机\r\nint x = 1;\r\n", "GBK", false).unwrap();
        fs::write(&target, &gbk_init).unwrap();

        let store = CharsetStore::new();
        let out = crate::edit::execute_pi_exact_edit(
            &store,
            &target,
            Some("strict_motor.c"),
            &[crate::edit::ExactEdit { old_text: "x = 1".into(), new_text: "x = 2".into() }],
            None,
            None,
            4,
        )
        .unwrap();
        assert!(out.applied && out.verified && out.changed);
        assert_eq!(out.encoding, "GBK");
        assert_eq!(out.eol, "CRLF");
        let gbk_after = crate::encoding::encode_strict("// 电机\r\nint x = 2;\r\n", "GBK", false).unwrap();
        assert_eq!(fs::read(&target).unwrap(), gbk_after);

        // Exercise the explicitly selected write-through policy.
        let wt_dir = tempfile::tempdir().unwrap();
        fs::write(wt_dir.path().join(".enpin.json"), r#"{"sourceEncoding":"UTF-8","durability":"write-through"}"#).unwrap();
        let wt_target = wt_dir.path().join("wt.c");
        fs::write(&wt_target, b"int y = 7;\n").unwrap();
        let wt_out = crate::edit::execute_pi_exact_edit(
            &store,
            &wt_target,
            Some("wt.c"),
            &[crate::edit::ExactEdit { old_text: "y = 7".into(), new_text: "y = 9".into() }],
            None,
            None,
            4,
        )
        .unwrap();
        assert!(wt_out.applied && wt_out.verified);
        assert_eq!(fs::read(&wt_target).unwrap(), b"int y = 9;\n");
    }

    #[test]
    fn fork_session_shares_cache_while_isolating_baselines_and_undo_journal() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("shared.c");
        fs::write(&target, b"int shared = 1;\n").unwrap();

        let root_store = CharsetStore::new();
        let s1 = root_store.fork_session(None, None);
        let s2 = root_store.fork_session(None, None);

        let snap1 = s1.read_snapshot(&target, None).unwrap();
        let snap2 = s2.read_snapshot(&target, None).unwrap();
        assert_eq!(snap1.sha1, snap2.sha1);

        // s1 edits the file; s2's baseline still reflects the old SHA-1 and MUST fail with STALE_READ.
        let edited = crate::edit::execute_pi_exact_edit(
            &s1,
            &target,
            Some("shared.c"),
            &[crate::edit::ExactEdit { old_text: "shared = 1".into(), new_text: "shared = 2".into() }],
            None,
            None,
            4,
        )
        .unwrap();
        assert!(edited.applied);

        let err = crate::edit::execute_pi_exact_edit(
            &s2,
            &target,
            Some("shared.c"),
            &[crate::edit::ExactEdit { old_text: "shared = 2".into(), new_text: "shared = 3".into() }],
            None,
            None,
            4,
        )
        .unwrap_err();
        assert!(err.starts_with("[STALE_READ; not_applied]"), "{err}");
        // s2's undo journal is empty and cannot undo s1's edit.
        assert!(s2.undo_last(None, dir.path(), false).is_err());
        // s1 can undo its own edit cleanly.
        assert_eq!(s1.undo_last(None, dir.path(), false).unwrap().len(), 1);
        assert_eq!(fs::read(&target).unwrap(), b"int shared = 1;\n");
    }

    #[cfg(windows)]
    #[test]
    fn ntfs_usn_cache_detects_same_size_and_restored_timestamp_tampering() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::Storage::FileSystem::{GetFileTime, SetFileTime};

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("tamper.c");
        fs::write(&target, b"int secret = 1111;\n").unwrap();

        let store = CharsetStore::new();
        let first = store.read_snapshot(&target, None).unwrap();

        // Capture exact 100ns Created/LastAccess/LastWrite FILETIMEs.
        let (mut c_ft, mut a_ft, mut w_ft): (FILETIME, FILETIME, FILETIME) = unsafe { std::mem::zeroed() };
        {
            let f = fs::File::open(&target).unwrap();
            assert_ne!(unsafe { GetFileTime(f.as_raw_handle() as _, &mut c_ft, &mut a_ft, &mut w_ft) }, 0);
        }

        // Overwrite with IDENTICAL byte length AND restore exact 100ns timestamps!
        {
            let mut f = fs::OpenOptions::new().write(true).open(&target).unwrap();
            std::io::Write::write_all(&mut f, b"int secret = 9999;\n").unwrap();
            assert_ne!(unsafe { SetFileTime(f.as_raw_handle() as _, &c_ft, &a_ft, &w_ft) }, 0);
        }

        // Next read_snapshot MUST return the live tampered bytes. The cached-snapshot path
        // re-reads live bytes, so the same-size restored-timestamp tamper is caught with or
        // without a USN journal — do not skip on non-USN volumes. When a USN exists it must
        // also have bumped as a second detection channel.
        let second = store.read_snapshot(&target, None).unwrap();
        assert_eq!(&*second.text, "int secret = 9999;\n");
        assert_ne!(first.sha1, second.sha1);
        if first.usn.is_some() {
            assert_ne!(first.usn, second.usn);
        }
    }

    #[cfg(windows)]
    #[test]
    fn post_unlink_late_ads_is_detected_and_rescued_via_hardlink_guard() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("late_ads.c");
        fs::write(&target, b"original payload\n").unwrap();

        // Simulate a write-exclusive pinned handle captured BEFORE an external writer attaches a late ADS.
        let (old_pinned, _stamp, id, _usn) = open_writable_attrs_fenced(&target).unwrap();
        assert_eq!(check_named_stream_warning::observe(&old_pinned), Some(false));

        // External process attaches a late named ADS after planning!
        let ads_path = format!("{}:late:$DATA", target.display());
        fs::write(&ads_path, b"precious late stream bytes").unwrap();

        // Strict mode must preserve late streams without an environment override.
        let stage = stage_temp_file_with_durability(&target, b"replaced payload\n", crate::config::DurabilityMode::Strict).unwrap();
        let canon_key = canonical_lock_key(&target);
        let res = finalize_staged_replace_with_pinned(
            stage,
            &target,
            Some(&canon_key),
            Some(b"original payload\n"),
            Some(id),
            Some(old_pinned),
        );


        let err = res.err().expect("late ADS must be detected after POSIX replace");
        assert!(err.starts_with("[LATE_NAMED_STREAM_DETECTED; uncertain]"), "{err}");
        assert!(err.contains("Preserved original object with late stream(s) at "), "{err}");

        // Verify the rescued hardlink guard preserved 100% of the late ADS bytes!
        let rescued_str = err
            .split("Preserved original object with late stream(s) at ")
            .nth(1)
            .unwrap()
            .trim_end_matches('.');
        let rescued_ads = format!("{rescued_str}:late:$DATA");
        assert_eq!(fs::read(&rescued_ads).unwrap(), b"precious late stream bytes");
        assert_eq!(fs::read(rescued_str).unwrap(), b"original payload\n");
    }

    #[test]
    fn undo_invalidates_read_cache_instead_of_backfilling_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("motor.c");
        fs::write(&target, b"int before = 1;\r\n").unwrap();

        let store = CharsetStore::new();
        let first = store.read_snapshot(&target, Some("agent")).unwrap();
        store
            .write_file_safe(&target, "int after = 2;\r\n", Some(&first.sha1), Some("agent"), None, "write")
            .unwrap();
        // The write path leaves a warm cache entry for the post-write bytes.
        let key1 = normalize_path_key(&target);
        let key2 = canonical_lock_key(&target);
        {
            let cache = store.cache.lock();
            assert!(cache.get(&key1).is_some() || cache.get(&key2).is_some());
        }

        let undone = store.undo_last(None, dir.path(), false).unwrap();
        assert_eq!(undone.len(), 1);
        assert_eq!(fs::read(&target).unwrap(), b"int before = 1;\r\n");

        // No warm entry may survive the undo restore: the next read must re-read and
        // re-classify live bytes instead of trusting metadata-only post-undo state.
        {
            let cache = store.cache.lock();
            assert!(cache.get(&key1).is_none(), "normalize-key cache entry survived undo");
            assert!(cache.get(&key2).is_none(), "canonical-key cache entry survived undo");
        }
        let restored = store.read_snapshot(&target, Some("agent")).unwrap();
        assert!(restored.text.contains("before = 1"));
    }

    #[test]
    fn undo_restore_wal_commits_after_gate2() {
        use std::process::Command;

        const CASE: &str = "ENPIN_TEST_UNDO_WAL_CASE";
        const ROOT: &str = "ENPIN_TEST_UNDO_WAL_ROOT";
        const BEFORE: &[u8] = b"int motor = 1;\r\n";
        const AFTER: &[u8] = b"int motor = 2;\r\n";
        if let Some(case) = std::env::var_os(CASE) {
            let case = case.to_str().unwrap();
            let root = PathBuf::from(std::env::var_os(ROOT).unwrap());
            let ws = root.join("workspace");
            fs::create_dir_all(ws.join(".enpin-recovery")).unwrap();
            let target = ws.join("motor.c");
            fs::write(&target, BEFORE).unwrap();

            let store = CharsetStore::new();
            let snap = store.read_snapshot(&target, None).unwrap();
            store
                .write_file_safe(&target, "int motor = 2;\r\n", Some(&snap.sha1), None, None, "write")
                .unwrap();
            assert_eq!(fs::read(&target).unwrap(), AFTER);

            if case == "crash" {
                // Fail between the restore replace and Gate 2 verification: the WAL
                // record must exist but stay uncommitted for crash recovery.
                let mut receipt = None;
                let err = store.undo_last_inner(None, &root, false, &mut receipt, |point| {
                    if point == UndoTestPoint::BeforeRestoreVerification(0) {
                        return Err("[ROLLBACK_FAILED; uncertain] simulated pre-verification crash.".into());
                    }
                    Ok(())
                })
                .unwrap_err();
                assert!(err.starts_with("[ROLLBACK_FAILED;"), "{err}");
            } else {
                store.undo_last(None, &root, false).unwrap();
                assert_eq!(fs::read(&target).unwrap(), BEFORE);
            }

            let ids = wal_recovery::list_mutation_recovery_ids(&ws).unwrap();
            assert_eq!(ids.len(), 2, "expected write + undo_restore WAL records: {ids:?}");
            let mut records = Vec::new();
            for id in &ids {
                let info = wal_recovery::inspect_mutation_recovery(&ws, id).unwrap();
                records.push((info.record.op, info.record.committed));
            }
            assert!(records.contains(&("write".to_owned(), true)), "{records:?}");
            assert!(records.contains(&("undo_restore".to_owned(), case != "crash")), "{records:?}");
            return;
        }

        for case in ["commit", "crash"] {
            let root = tempfile::tempdir().unwrap();
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args(["--exact", "store::rename_pair_scaffold_tests::undo_restore_wal_commits_after_gate2"])
                .env(CASE, case)
                .env(ROOT, root.path())
                .env(RECOVERY_ROOT_ENV, root.path().join("workspace"));
            let result = command.output().unwrap();
            assert!(root.path().join("workspace/motor.c").exists(), "undo WAL child did not run");
            assert!(result.status.success(), "{case}: {}", String::from_utf8_lossy(&result.stdout));
        }
    }

    #[cfg(windows)]
    #[test]
    fn stream_free_volume_classification_and_guard_semantics() {
        // Only the FAT family (no named data streams, no hard links) makes an
        // unenumerable stream list provably plain; everything else fails closed.
        assert!(named_stream_free_filesystem("FAT"));
        assert!(named_stream_free_filesystem("fat32"));
        assert!(named_stream_free_filesystem(" exFAT "));
        assert!(!named_stream_free_filesystem("NTFS"));
        assert!(!named_stream_free_filesystem("ReFS"));
        assert!(!named_stream_free_filesystem("CDFS"));
        assert!(!named_stream_free_filesystem(""));

        let dir = tempfile::tempdir().unwrap();
        let plain = dir.path().join("plain.c");
        fs::write(&plain, b"x").unwrap();
        let plain_handle = fs::File::open(&plain).unwrap();
        require_plain_streams(&plain_handle).unwrap();

        // Positive named-stream detection still refuses on stream-capable volumes.
        let streamed = dir.path().join("streamed.c");
        fs::write(&streamed, b"x").unwrap();
        fs::write(format!("{}:note:$DATA", streamed.display()), b"y").unwrap();
        let streamed_handle = fs::File::open(&streamed).unwrap();
        let err = require_plain_streams(&streamed_handle).unwrap_err();
        assert!(err.starts_with("[NAMED_STREAMS_REFUSED;"), "{err}");
    }
}

#[cfg(windows)]
mod check_named_stream_warning;

/// Strict named-stream guard with volume capability awareness, delegating to
/// `check_named_stream_warning::require_plain`. FAT and exFAT support neither named
/// data streams nor hard links, so an unenumerable stream list there cannot hide a
/// named stream and resolves to plain. On every other volume an incomplete list
/// cannot prove the absence of named streams and the caller must fail closed.
#[cfg(windows)]
pub(crate) fn require_plain_streams(file: &fs::File) -> Result<(), String> {
    match check_named_stream_warning::require_plain(file) {
        Ok(()) => Ok(()),
        Err(e) if e.starts_with("[STREAM_CHECK_FAILED;") && !volume_may_have_named_streams(file) => {
            // Stream-free volume: enumeration failure cannot hide a named stream.
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// `check_named_stream_warning::observe` resolved with stream-free-volume compatibility.
#[cfg(windows)]
fn plain_stream_verdict(file: &fs::File) -> Option<bool> {
    match check_named_stream_warning::observe(file) {
        Some(verdict) => Some(verdict),
        None if !volume_may_have_named_streams(file) => Some(false),
        None => None,
    }
}

/// Serial numbers can recur after remount. Cache only the conservative verdict.
#[cfg(windows)]
pub(crate) fn volume_may_have_named_streams_cached(file: &fs::File, id: Option<FileIdentity>) -> bool {
    let serial = id.map(|i| i.dev as u32).unwrap_or(0);
    if serial == 0 {
        return volume_may_have_named_streams(file);
    }
    static VOL_CACHE: std::sync::OnceLock<Mutex<HashMap<u32, bool>>> = std::sync::OnceLock::new();
    let cache = VOL_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(&cached) = cache.lock().get(&serial) {
        return cached;
    }
    let val = volume_may_have_named_streams(file);
    let mut map = cache.lock();
    if val && map.len() < 64 {
        map.insert(serial, val);
    }
    val
}

#[cfg(windows)]
pub(crate) fn late_ads_rescue_active(durability: DurabilityMode) -> bool {
    durability.is_strict() || late_ads_rescue_enabled()
}

/// True unless the handle's volume runs a filesystem that provably supports neither
/// named data streams nor hard links. Unknown or unreadable filesystems fail closed.
#[cfg(windows)]
fn volume_may_have_named_streams(file: &fs::File) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::GetVolumeInformationByHandleW;

    let mut fs_name = [0u16; 32];
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle() as _,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_name.as_mut_ptr(),
            fs_name.len() as u32,
        )
    };
    if ok == 0 {
        return true;
    }
    let len = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
    !named_stream_free_filesystem(&String::from_utf16_lossy(&fs_name[..len]))
}

/// FAT variants and exFAT report these filesystem names; they can host neither named
/// data streams nor hard links, so stream enumeration failure is provably benign there.
#[cfg(windows)]
fn named_stream_free_filesystem(fs_name: &str) -> bool {
    matches!(fs_name.trim().to_ascii_lowercase().as_str(), "fat" | "fat32" | "exfat")
}
