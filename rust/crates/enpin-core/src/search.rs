//! Single-pass parallel multi-encoding search (zero `rg.exe` child processes) +
//! SIMD raw-byte prefiltering + OS-watcher-backed incremental UTF-8 Trigram & Symbol Index.
//!
//! Architecture (standing on ripgrep + fff-search + Zoekt + notify):
//! - Cold / `bypassIndex` search: `ignore::WalkParallel` + thread-local reusable read buffer +
//!   multi-encoding SIMD raw-byte prefilter (`memchr::memmem` / `aho-corasick` over UTF-8 + GB18030/CJK
//!   encoded needles) rejects ~99% of non-matching files without classifying or decoding, and streams
//!   early-exit at the result budget (with one additional matching file to establish file truncation).
//! - Hot indexed search: OS kernel watcher (`ReadDirectoryChangesW` / `inotify` / `FSEvents`) tracks
//!   external creations, modifications (even same-size restored-mtime), deletions, and `need_rescan`
//!   overflows into a bounded dirty overlay, while large files (> 2 MiB) stay tracked on a sidecar list
//!   so they are never silently omitted.

use crate::encoding::{
    contains_nul, contains_nul_in_probe, decode_strict, decode_utf16_strict, is_image_header,
    normalize_encoding, FileKind,
};
use crate::hashline::line_hash;
use crate::lock::{canonical_lock_path, normalize_path_key};
use crate::read_view::{extract_all_symbols, SymbolEntry};
use crate::store::{CharsetStore, DecodePolicy, FileStamp};
use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use ignore::{WalkBuilder, WalkState};
use memchr::memmem;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Condvar, Mutex, RwLock};
use rayon::prelude::*;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::hash::BuildHasherDefault;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const DEFAULT_LIMIT: usize = 100;
const MAX_GREP_BYTES: usize = 50 * 1024;
const MAX_GREP_LINE_LEN: usize = 500;
const MAX_INDEX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// Upper bound on a single > 2 MiB file eligible for the lazy warm large-file cache.
const MAX_CACHED_LARGE_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// 16 KiB (131,072-bit) per-file trigram Bloom filter for O(1) large-file rejection.
const LARGE_BLOOM_WORDS: usize = 2048;
const DEFAULT_MAX_INDEX_MEM_BYTES: usize = 64 * 1024 * 1024;
const MAX_INDEX_ROOTS: usize = 4;
/// Upper bound on the read buffer reserved from a walked file size before the read proves it.
const MAX_PRESIZE_BYTES: u64 = 256 * 1024 * 1024;
/// Below this many candidates, per-file `stat` validation stays serial (cheaper than a rayon fork/join).
const PARALLEL_STAT_THRESHOLD: usize = 32;
/// Settle/quiet period after arming the OS watcher or seeing an OS filesystem event before
/// trusting zero-stat freshness. Longer on macOS because FSEvents coalesces with higher latency.
#[cfg(target_os = "macos")]
const WATCHER_SETTLE_WINDOW: Duration = Duration::from_millis(300);
#[cfg(not(target_os = "macos"))]
const WATCHER_SETTLE_WINDOW: Duration = Duration::from_millis(25);
/// Persistent on-disk index cache binary format header & bounds.
const INDEX_CACHE_MAGIC: &[u8; 8] = b"ENPINIDX";
const INDEX_CACHE_VERSION: u32 = 1;
const INDEX_CACHE_HEADER_LEN: usize = 40;
const INDEX_CACHE_MAX_FILES: usize = 16;
const INDEX_CACHE_MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const INDEX_CACHE_AUTO_MIN_DOCS: usize = 128;

fn default_scan_threads() -> usize {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    #[cfg(windows)]
    {
        // Windows NTFS + Defender minifilter latency scales well up to 16 concurrent openers.
        cpus.clamp(4, 16)
    }
    #[cfg(not(windows))]
    {
        cpus.clamp(2, 8)
    }
}

/// Dedicated Rayon thread pool isolated from any caller's global or custom Rayon pool,
/// preventing work-stealing self-deadlocks when callers invoke `SearchEngine` from Rayon threads.
fn search_rayon_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::env::var("RAYON_NUM_THREADS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or_else(|| {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
            })
            .clamp(2, 32);
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("enpin-search-{i}"))
            .build()
            .expect("failed to build enpin search thread pool")
    })
}

/// Component-boundary prefix check on normalized path keys (case-folded and verbatim-stripped on Windows).
fn path_key_within(candidate_key: &str, dir_key: &str) -> bool {
    if candidate_key == dir_key {
        return true;
    }
    if !candidate_key.starts_with(dir_key) {
        return false;
    }
    dir_key.ends_with('/')
        || dir_key.ends_with('\\')
        || matches!(candidate_key.as_bytes().get(dir_key.len()), Some(b'/' | b'\\'))
}

fn is_policy_file_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if matches!(name, ".gitignore" | ".ignore" | ".enpin.json" | ".pi-charset.json") {
        return true;
    }
    if name == "exclude" {
        if let Some(info_dir) = path.parent() {
            if info_dir.file_name().and_then(|n| n.to_str()) == Some("info") {
                if let Some(git_dir) = info_dir.parent() {
                    return git_dir.file_name().and_then(|n| n.to_str()) == Some(".git");
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone, Default)]
pub struct SearchQuery {
    pub pattern: String,
    pub path: Option<PathBuf>,
    pub glob: Option<String>,
    pub ignore_case: bool,
    pub literal: bool,
    pub context: usize,
    pub limit: Option<usize>,
    pub files_only: bool,
    pub hashlines: bool,
    pub page: Option<SearchCursor>,
    /// When true, bypasses the hot trigram index and runs SIMD-prefiltered live disk scan.
    pub bypass_index: bool,
    /// Observed between files and between candidates so a cancelled search stops burning CPU.
    pub cancel: Option<std::sync::Arc<AtomicBool>>,
}

fn cancelled(cancel: &Option<Arc<AtomicBool>>) -> bool {
    cancel.as_ref().is_some_and(|c| c.load(Ordering::Acquire))
}

fn check_cancel(cancel: &Option<Arc<AtomicBool>>) -> Result<(), String> {
    if cancelled(cancel) { Err("[CANCELLED; not_applied] Search cancelled.".into()) } else { Ok(()) }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchStats {
    pub mode: String, // "trigram_index" | "parallel_scan" | "single_file" | "in_memory_parallel_regex"
    pub indexed_files: usize,
    pub candidates_checked: usize,
    pub total_matches: usize,
    pub elapsed_us: u64,
    pub index_mem_bytes: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchCursor {
    pub after_path: Option<String>,
    pub after_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchOutput {
    pub text: String,
    pub match_count: usize,
    pub truncated: bool,
    pub match_limit_reached: bool,
    pub bytes_limit_reached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<SearchCursor>,
    pub stats: SearchStats,
}

/// One byte-level matcher: a single needle (`memchr::memmem`) or a needle set (`aho-corasick`).
/// Both answer exact byte-substring containment, so they never produce false negatives.
enum ByteMatcher {
    Single(Box<memmem::Finder<'static>>),
    Multi(AhoCorasick),
}

impl ByteMatcher {
    /// `needles` must be non-empty. `ignore_case` requires ASCII-only needles (callers guarantee it);
    /// `aho-corasick` folds ASCII letters byte-wise, which is also correct inside UTF-16LE/BE units.
    /// `None` when the automaton exceeds its size limits; callers then skip prefiltering entirely.
    fn build(mut needles: Vec<Vec<u8>>, ignore_case: bool) -> Option<Self> {
        if needles.len() == 1 && !ignore_case {
            return Some(Self::Single(Box::new(memmem::Finder::new(&needles.pop().unwrap()).into_owned())));
        }
        AhoCorasickBuilder::new()
            .ascii_case_insensitive(ignore_case)
            .build(&needles)
            .ok()
            .map(Self::Multi)
    }

    #[inline]
    fn is_match(&self, raw: &[u8]) -> bool {
        match self {
            Self::Single(f) => f.find(raw).is_some(),
            Self::Multi(ac) => ac.is_match(raw),
        }
    }
}

/// UTF-16 endianness declared by a BOM. `FF FE 00 00` is the UTF-32LE signature, not UTF-16.
fn utf16_bom_endian(raw: &[u8]) -> Option<bool> {
    if raw.len() >= 4 && raw[0] == 0xFF && raw[1] == 0xFE && raw[2] == 0 && raw[3] == 0 {
        return None;
    }
    if raw.starts_with(&[0xFF, 0xFE]) {
        Some(true)
    } else if raw.starts_with(&[0xFE, 0xFF]) {
        Some(false)
    } else {
        None
    }
}

/// UTF-16 endianness a decode policy forces onto BOM-less files (`force: true` + UTF-16 source).
fn forced_utf16_endian(policy: &DecodePolicy) -> Option<bool> {
    if !policy.force {
        return None;
    }
    match policy.source.as_deref().and_then(|s| normalize_encoding(s).ok()) {
        Some("UTF-16LE") => Some(true),
        Some("UTF-16BE") => Some(false),
        _ => None,
    }
}

/// Multi-encoding SIMD raw-byte prefilter: rejects non-matching files BEFORE decoding or allocating UTF-8 Strings.
/// Never produces false negatives for UTF-8, ASCII, GBK, GB18030, Big5, Shift_JIS, EUC-KR, or EUC-JP.
/// UTF-16 files (by BOM, or under a forced UTF-16 policy) are matched against the UTF-16LE/BE code-unit
/// spelling of the same needles, so they are also rejected without decoding; an odd-offset byte match can
/// only be a false positive, which the decoded matcher then discards.
struct RawBytePrefilter {
    /// UTF-8 + CJK double-byte spellings, applied to every file that is not UTF-16.
    utf8_dbcs: ByteMatcher,
    utf16_le: ByteMatcher,
    utf16_be: ByteMatcher,
    /// True when every branch contains at least one ASCII char, so every UTF-16 needle contains 0x00.
    all_branches_have_ascii: bool,
}

impl RawBytePrefilter {
    fn build(branches: &[String], ignore_case: bool) -> Option<Self> {
        if branches.is_empty() {
            return None;
        }
        // Unicode non-ASCII case folding has multi-byte equivalences; skip byte prefilter to guarantee 0 misses.
        if ignore_case && branches.iter().any(|b| !b.is_ascii()) {
            return None;
        }

        let all_branches_have_ascii = branches.iter().all(|b| b.bytes().any(|c| c < 0x80));
        let mut needles: Vec<Vec<u8>> = Vec::new();
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        let mut push_needle = |bytes: Vec<u8>| {
            if !bytes.is_empty() && seen.insert(bytes.clone()) {
                needles.push(bytes);
            }
        };

        let cjk_codecs: [&'static encoding_rs::Encoding; 5] = [
            encoding_rs::GB18030, // covers GBK & GB2312 byte sequences
            encoding_rs::BIG5,
            encoding_rs::SHIFT_JIS,
            encoding_rs::EUC_KR,
            encoding_rs::EUC_JP,
        ];

        for br in branches {
            push_needle(br.as_bytes().to_vec());
            if !br.is_ascii() {
                for enc in cjk_codecs {
                    let mut encoder = enc.new_encoder();
                    let mut out = vec![0u8; br.len() * 4 + 16];
                    let (res, _read, written) = encoder.encode_from_utf8_without_replacement(br, &mut out, true);
                    if matches!(res, encoding_rs::EncoderResult::InputEmpty) && written > 0 {
                        out.truncate(written);
                        push_needle(out);
                    }
                }
            }
        }

        if needles.is_empty() {
            return None;
        }
        let utf16_needles = |little_endian: bool| -> Vec<Vec<u8>> {
            let mut out: Vec<Vec<u8>> = Vec::new();
            let mut seen = HashSet::new();
            for br in branches {
                let mut bytes = Vec::with_capacity(br.len() * 2);
                for unit in br.encode_utf16() {
                    bytes.extend_from_slice(&if little_endian { unit.to_le_bytes() } else { unit.to_be_bytes() });
                }
                if !bytes.is_empty() && seen.insert(bytes.clone()) {
                    out.push(bytes);
                }
            }
            out
        };
        Some(Self {
            utf8_dbcs: ByteMatcher::build(needles, ignore_case)?,
            utf16_le: ByteMatcher::build(utf16_needles(true), ignore_case)?,
            utf16_be: ByteMatcher::build(utf16_needles(false), ignore_case)?,
            all_branches_have_ascii,
        })
    }

    #[inline]
    fn utf16_matcher(&self, little_endian: bool) -> &ByteMatcher {
        if little_endian { &self.utf16_le } else { &self.utf16_be }
    }

    /// BOM-aware, policy-free check: UTF-16 files use their UTF-16 code-unit spelling of the needles.
    #[inline]
    fn may_match(&self, raw: &[u8]) -> bool {
        match utf16_bom_endian(raw) {
            Some(little_endian) => self.utf16_matcher(little_endian).is_match(raw),
            None => self.utf8_dbcs.is_match(raw),
        }
    }

    /// Fast policy-free screen before consulting `CharsetStore` for a forced BOM-less UTF-16 rule:
    /// if neither UTF-16LE nor UTF-16BE bytes can match `raw`, no forced UTF-16 policy can salvage it.
    #[inline]
    fn may_match_any_utf16(&self, raw: &[u8]) -> bool {
        if self.all_branches_have_ascii && !contains_nul(raw) {
            return false;
        }
        self.utf16_le.is_match(raw) || self.utf16_be.is_match(raw)
    }

    /// Last word after `may_match` rejected: a policy forcing UTF-16 decodes BOM-less files as UTF-16,
    /// so the file is kept only if its UTF-16 spelling matches.
    fn may_match_forced_utf16(&self, raw: &[u8], policy: &DecodePolicy) -> bool {
        forced_utf16_endian(policy).is_some_and(|little_endian| self.utf16_matcher(little_endian).is_match(raw))
    }
}

#[derive(Debug, Clone)]
struct IndexedDoc {
    abs_path: PathBuf,
    rel_path: String,
    stamp: FileStamp,
    text: Arc<String>,
    /// Line start byte offsets inside `text` for O(log L) line-number lookup without re-splitting.
    line_starts: Vec<usize>,
    symbols: Vec<SymbolEntry>,
    dirty: bool,
    /// Encoding hint the text was decoded with; a config change alters it and forces a re-decode.
    enc_hint: DecodePolicy,
}

impl IndexedDoc {
    fn relative_to<'a>(&'a self, scope: &Path, workspace: &Path) -> Option<std::borrow::Cow<'a, str>> {
        if scope == workspace {
            return Some(std::borrow::Cow::Borrowed(&self.rel_path));
        }
        let rel = self.abs_path.strip_prefix(scope).ok()?;
        Some(std::borrow::Cow::Owned(rel.to_string_lossy().replace('\\', "/")))
    }

    fn from_raw_bytes(
        root: &Path,
        abs_path: PathBuf,
        stamp: FileStamp,
        raw: &[u8],
        policy: DecodePolicy,
        extract_syms: bool,
    ) -> Option<Self> {
        let rel_path = root_relative_path(&abs_path, root);
        Self::from_raw_bytes_with_rel(abs_path, rel_path, stamp, raw, policy, extract_syms)
    }

    fn from_raw_bytes_with_rel(
        abs_path: PathBuf,
        rel_path: String,
        stamp: FileStamp,
        raw: &[u8],
        policy: DecodePolicy,
        extract_syms: bool,
    ) -> Option<Self> {
        if raw.is_empty() || is_image_header(raw) {
            return None;
        }
        let text = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            // UTF-8 BOM stands even under `force`; validate once without building a `Verdict`.
            let body = &raw[3..];
            if contains_nul(body) {
                return None;
            }
            std::str::from_utf8(body).ok()?.to_string()
        } else if let Some(little_endian) = utf16_bom_endian(raw) {
            // UTF-16 BOM decides the codec outright (even under `force`), so decode once directly.
            decode_utf16_strict(raw, little_endian)?
        } else if contains_nul_in_probe(raw) {
            return None;
        } else if !policy.force && !policy.prefer_source {
            // Common UTF-8/ASCII fast path: one SIMD UTF-8 validation instead of classify + re-validate.
            match std::str::from_utf8(raw) {
                Ok(s) => s.to_string(),
                Err(_) => {
                    let v = policy.classify(raw);
                    if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                        return None;
                    }
                    decode_strict(raw, &v.encoding)?
                }
            }
        } else if !policy.force && raw.is_ascii() {
            // Pure ASCII resolves to UTF-8 even when `prefer_source` is set.
            std::str::from_utf8(raw).ok()?.to_string()
        } else {
            let v = policy.classify(raw);
            if v.kind == FileKind::Binary || v.kind == FileKind::Unknown {
                return None;
            }
            decode_strict(raw, &v.encoding)?
        };
        Some(Self::from_decoded_text(abs_path, rel_path, stamp, text, policy, extract_syms))
    }

    fn from_decoded_text(
        abs_path: PathBuf,
        rel_path: String,
        stamp: FileStamp,
        text: String,
        policy: DecodePolicy,
        extract_syms: bool,
    ) -> Self {
        Self::from_decoded_arc(abs_path, rel_path, stamp, Arc::new(text), policy, extract_syms)
    }

    fn from_decoded_arc(
        abs_path: PathBuf,
        rel_path: String,
        stamp: FileStamp,
        text: Arc<String>,
        policy: DecodePolicy,
        extract_syms: bool,
    ) -> Self {
        let line_starts = compute_line_starts(&text);
        let symbols = if extract_syms {
            extract_all_symbols(&text, &abs_path).1
        } else {
            Vec::new()
        };
        Self {
            enc_hint: policy,
            abs_path,
            rel_path,
            stamp,
            text,
            line_starts,
            symbols,
            dirty: false,
        }
    }

    fn from_disk(
        root: &Path,
        abs_path: PathBuf,
        policy: DecodePolicy,
        max_len: Option<u64>,
        extract_syms: bool,
    ) -> Option<Self> {
        let meta = fs::metadata(&abs_path).ok()?;
        if !meta.is_file() || meta.len() == 0 {
            return None;
        }
        if let Some(cap) = max_len {
            if meta.len() > cap {
                return None;
            }
        }
        let stamp = FileStamp::from_meta(&meta);
        let raw = read_file_sized(&abs_path, Some(meta.len()))?;
        Self::from_raw_bytes(root, abs_path, stamp, &raw, policy, extract_syms)
    }

    fn from_disk_with_stamp_into(
        abs_path: PathBuf,
        rel_path: String,
        stamp: FileStamp,
        policy: DecodePolicy,
        extract_syms: bool,
        buf: &mut Vec<u8>,
    ) -> Option<Self> {
        if stamp.size == 0 {
            return None;
        }
        read_file_into(&abs_path, Some(stamp.size), buf)?;
        Self::from_raw_bytes_with_rel(abs_path, rel_path, stamp, buf, policy, extract_syms)
    }

    fn line_count(&self) -> usize {
        self.line_starts.len()
    }

    fn line_text(&self, one_based: usize) -> Option<&str> {
        if one_based == 0 || one_based > self.line_starts.len() {
            return None;
        }
        let start = self.line_starts[one_based - 1];
        let end = if one_based < self.line_starts.len() {
            self.line_starts[one_based]
        } else {
            self.text.len()
        };
        let slice = &self.text[start..end];
        let slice = slice.strip_suffix('\n').unwrap_or(slice);
        Some(slice.strip_suffix('\r').unwrap_or(slice))
    }

    fn line_number_for_offset(&self, byte_off: usize) -> usize {
        match self.line_starts.binary_search(&byte_off) {
            Ok(idx) => idx + 1,
            Err(idx) => idx.max(1),
        }
    }

    /// Monotonic forward lookup when `byte_off` is non-decreasing across a scan (O(1) on same/next line).
    #[inline]
    fn line_number_for_offset_from(&self, byte_off: usize, cursor_idx: &mut usize) -> usize {
        let starts = &self.line_starts;
        let n = starts.len();
        if n == 0 {
            return 1;
        }
        let i = *cursor_idx;
        if i + 1 < n {
            if byte_off < starts[i + 1] {
                return i + 1;
            }
            if i + 2 < n {
                if byte_off < starts[i + 2] {
                    *cursor_idx = i + 1;
                    return i + 2;
                }
            } else {
                *cursor_idx = i + 1;
                return i + 2;
            }
        } else {
            return n;
        }
        let rel = match starts[i + 1..].binary_search(&byte_off) {
            Ok(idx) => i + 1 + idx,
            Err(idx) => i + idx,
        };
        *cursor_idx = rel;
        rel + 1
    }
}

fn compute_line_starts(text: &str) -> Vec<usize> {
    if text.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let mut starts = vec![0usize];
    for pos in memchr::memchr_iter(b'\n', bytes) {
        if pos + 1 < bytes.len() {
            starts.push(pos + 1);
        }
    }
    starts
}

/// Read a whole file into a fresh buffer pre-sized from `size_hint` (the walked or queried size), so
/// multi-MiB files never pay the doubling-growth reallocation chain of a blind `read_to_end`.
fn read_file_sized(path: &Path, size_hint: Option<u64>) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    read_file_into(path, size_hint, &mut buf)?;
    Some(buf)
}

/// Read a whole file into reusable `buf`, pre-sizing from `size_hint` when larger than current capacity.
fn read_file_into(path: &Path, size_hint: Option<u64>, buf: &mut Vec<u8>) -> Option<()> {
    let mut f = File::open(path).ok()?;
    buf.clear();
    if let Some(size) = size_hint {
        // Cap the reservation so a stale hint cannot trigger a huge allocation before the read proves it.
        buf.try_reserve(size.min(MAX_PRESIZE_BYTES) as usize).ok()?;
    }
    f.read_to_end(buf).ok()?;
    Some(())
}

/// Live `FileStamp` of a path for freshness validation. On Windows this is one
/// `GetFileAttributesExW` query instead of `fs::metadata`, which opens the file first (the same
/// cheap probe `store::matches_live_fast_metadata` relies on); any failure falls back to `fs::metadata`
/// so long paths and exotic reparse points keep the exact `fs::metadata` semantics.
fn live_file_stamp(path: &Path) -> Option<FileStamp> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileAttributesExW, GetFileExInfoStandard, WIN32_FILE_ATTRIBUTE_DATA,
        };
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let mut data: WIN32_FILE_ATTRIBUTE_DATA = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            GetFileAttributesExW(wide.as_ptr(), GetFileExInfoStandard, (&mut data as *mut WIN32_FILE_ATTRIBUTE_DATA).cast())
        };
        if ok != 0 {
            // Field-for-field identical to the Windows branch of `FileStamp::from_meta`.
            return Some(FileStamp {
                size: ((data.nFileSizeHigh as u64) << 32) | data.nFileSizeLow as u64,
                mtime_ns: (((data.ftLastWriteTime.dwHighDateTime as u64) << 32)
                    | data.ftLastWriteTime.dwLowDateTime as u64) as u128,
                dev: data.dwFileAttributes as u64,
                ino: ((data.ftCreationTime.dwHighDateTime as u64) << 32) | data.ftCreationTime.dwLowDateTime as u64,
            });
        }
    }
    fs::metadata(path).ok().map(|m| FileStamp::from_meta(&m))
}

/// Whether an indexed document still matches its on-disk stamp (dirty flag, then one live `stat`).
fn doc_is_current(doc: &IndexedDoc) -> bool {
    !doc.dirty && live_file_stamp(&doc.abs_path).is_some_and(|live| live == doc.stamp)
}

/// Validate many documents concurrently on the isolated search pool (callers must NOT hold any
/// `RootIndex` lock across this call). Each candidate still gets its own live `stat`.
fn docs_are_current(docs: &[Arc<IndexedDoc>], parallel: bool) -> Vec<bool> {
    if !parallel || docs.len() < PARALLEL_STAT_THRESHOLD {
        return docs.iter().map(|doc| doc_is_current(doc)).collect();
    }
    search_rayon_pool().install(|| docs.par_iter().map(|doc| doc_is_current(doc)).collect())
}

#[inline]
fn pack_trigram(a: u8, b: u8, c: u8) -> u32 {
    ((a as u32) << 16) | ((b as u32) << 8) | (c as u32)
}

/// Fx-style hash for `u32` trigram keys: SipHash costs more than the probe it protects, and the key is
/// already a compact 24-bit value. Rotating the product feeds the high bits into hashbrown's bucket
/// index (bits 7 and up) so all three bytes influence bucket placement.
#[derive(Default, Clone, Copy)]
struct TriHasher(u64);

impl std::hash::Hasher for TriHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        // `Hash for u32` only calls `write_u32`; keep the trait total with FNV-1a for any other key width.
        for &b in bytes {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x0100_0193);
        }
    }

    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.0 = (i as u64).wrapping_mul(0x517C_C1B7_2722_0A95).rotate_left(26);
    }
}

type TriMap = HashMap<u32, Vec<u32>, BuildHasherDefault<TriHasher>>;

/// Extract deduplicated sorted lowercase UTF-8 byte trigrams using a caller-owned scratch set.
fn extract_doc_trigrams_into(
    text: &str,
    set: &mut HashSet<u32, BuildHasherDefault<TriHasher>>,
) -> Vec<u32> {
    let bytes = text.as_bytes();
    if bytes.len() < 3 {
        return Vec::new();
    }
    set.clear();
    let mut a = bytes[0].to_ascii_lowercase();
    let mut b = bytes[1].to_ascii_lowercase();
    for &raw_c in &bytes[2..] {
        let c = raw_c.to_ascii_lowercase();
        set.insert(pack_trigram(a, b, c));
        a = b;
        b = c;
    }
    let mut tris: Vec<u32> = set.iter().copied().collect();
    tris.sort_unstable();
    tris
}

fn extract_doc_trigrams(text: &str) -> Vec<u32> {
    let mut set: HashSet<u32, BuildHasherDefault<TriHasher>> = HashSet::default();
    extract_doc_trigrams_into(text, &mut set)
}

/// 16 KiB (131,072-bit) conservative trigram Bloom filter for fast rejection of cached > 2 MiB files.
/// Zero false negatives for any literal/required branch >= 3 UTF-8 bytes under the same ASCII-icase
/// rules as `TrigramIndex`.
struct TrigramBloom {
    bits: Box<[u64; LARGE_BLOOM_WORDS]>,
}

impl TrigramBloom {
    #[inline]
    fn hashes(tri: u32) -> (usize, usize) {
        let h1 = (tri as u64).wrapping_mul(0x517C_C1B7_2722_0A95);
        let h2 = (tri as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mask = (LARGE_BLOOM_WORDS * 64) - 1;
        (((h1 >> 32) as usize) & mask, ((h2 >> 32) as usize) & mask)
    }

    fn from_text(text: &str) -> Self {
        let mut bits = Box::new([0u64; LARGE_BLOOM_WORDS]);
        let bytes = text.as_bytes();
        if bytes.len() >= 3 {
            let mut a = bytes[0].to_ascii_lowercase();
            let mut b = bytes[1].to_ascii_lowercase();
            for &raw_c in &bytes[2..] {
                let c = raw_c.to_ascii_lowercase();
                let (b1, b2) = Self::hashes(pack_trigram(a, b, c));
                bits[b1 >> 6] |= 1u64 << (b1 & 63);
                bits[b2 >> 6] |= 1u64 << (b2 & 63);
                a = b;
                b = c;
            }
        }
        Self { bits }
    }

    #[inline]
    fn contains_tri(&self, tri: u32) -> bool {
        let (b1, b2) = Self::hashes(tri);
        (self.bits[b1 >> 6] & (1u64 << (b1 & 63))) != 0
            && (self.bits[b2 >> 6] & (1u64 << (b2 & 63))) != 0
    }

    fn may_contain_branches(&self, branches: &[String]) -> bool {
        if branches.is_empty() {
            return true;
        }
        for br in branches {
            let tris = query_trigrams(br);
            if tris.is_empty() {
                return true;
            }
            if tris.into_iter().all(|t| self.contains_tri(t)) {
                return true;
            }
        }
        false
    }
}

struct LargeCacheEntry {
    doc: Arc<IndexedDoc>,
    bloom: Arc<TrigramBloom>,
    est_bytes: usize,
    last_used: u64,
}

/// Bounded lazy cache for tracked > 2 MiB files (<= 8 MiB each, strictly bounded within
/// `RootIndex`'s memory budget). Eliminates multi-megabyte disk reads and re-decoding on hot queries.
#[derive(Default)]
struct LargeFileCache {
    entries: HashMap<String, LargeCacheEntry>,
    /// Number of indexed scans observed per large-file path key. Promoting on the 2nd scan avoids
    /// adding decode/bloom overhead to one-shot cold queries when the raw prefilter rejects the file.
    seen_scans: HashMap<String, u32>,
    total_bytes: usize,
    seq: u64,
}

impl LargeFileCache {
    fn get_snapshot(&self, key: &str) -> Option<(Arc<IndexedDoc>, Arc<TrigramBloom>)> {
        self.entries
            .get(key)
            .map(|e| (Arc::clone(&e.doc), Arc::clone(&e.bloom)))
    }

    fn record_scan(&mut self, key: &str) -> u32 {
        let entry = self.seen_scans.entry(key.to_string()).or_insert(0);
        let prev = *entry;
        *entry = prev.saturating_add(1);
        prev
    }

    fn insert(&mut self, key: String, doc: Arc<IndexedDoc>, bloom: Arc<TrigramBloom>, cap_bytes: usize) {
        let est = doc.text.len() + doc.line_starts.len() * 8 + LARGE_BLOOM_WORDS * 8;
        if est > cap_bytes {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.est_bytes);
        }
        while self.total_bytes + est > cap_bytes && !self.entries.is_empty() {
            let Some(victim) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&victim) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.est_bytes);
            }
        }
        if self.total_bytes + est > cap_bytes {
            return;
        }
        self.seq = self.seq.wrapping_add(1);
        self.total_bytes += est;
        self.entries.insert(
            key,
            LargeCacheEntry {
                doc,
                bloom,
                est_bytes: est,
                last_used: self.seq,
            },
        );
    }

    fn remove_key(&mut self, key: &str) {
        self.seen_scans.remove(key);
        if let Some(prev) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.est_bytes);
        }
    }

    fn remove_subtree(&mut self, dir_key: &str) {
        self.seen_scans.retain(|k, _| !path_key_within(k, dir_key));
        let mut dropped = 0usize;
        self.entries.retain(|k, e| {
            if path_key_within(k, dir_key) {
                dropped += e.est_bytes;
                false
            } else {
                true
            }
        });
        self.total_bytes = self.total_bytes.saturating_sub(dropped);
    }

    fn retain_live(&mut self, live_large: &HashMap<String, PathBuf>, store: Option<&CharsetStore>) {
        self.seen_scans.retain(|k, _| live_large.contains_key(k));
        let mut dropped = 0usize;
        self.entries.retain(|k, e| {
            let keep = live_large.contains_key(k)
                && doc_is_current(&e.doc)
                && store.map(|s| s.config_hint_for_file(&e.doc.abs_path)).unwrap_or_default() == e.doc.enc_hint;
            if !keep {
                dropped += e.est_bytes;
            }
            keep
        });
        self.total_bytes = self.total_bytes.saturating_sub(dropped);
    }
}

fn query_trigrams(literal: &str) -> Vec<u32> {
    let bytes = literal.as_bytes();
    if bytes.len() < 3 {
        return Vec::new();
    }
    let mut tris = Vec::with_capacity(bytes.len() - 2);
    for w in bytes.windows(3) {
        tris.push(pack_trigram(
            w[0].to_ascii_lowercase(),
            w[1].to_ascii_lowercase(),
            w[2].to_ascii_lowercase(),
        ));
    }
    tris.sort_unstable();
    tris.dedup();
    tris
}

/// Extract top-level literal branches (`foo|bar|baz`) if the pattern is a safe literal or pure alternation.
fn extract_literal_branches(pattern: &str, literal: bool) -> Option<Vec<String>> {
    if literal {
        return if pattern.is_empty() { None } else { Some(vec![pattern.to_string()]) };
    }
    let meta = ['\\', '.', '+', '*', '?', '(', ')', '[', ']', '{', '}', '^', '$'];
    if pattern.chars().any(|c| meta.contains(&c)) {
        return None;
    }
    let branches: Vec<String> = pattern.split('|').map(|s| s.to_string()).collect();
    if branches.is_empty() || branches.iter().any(|b| b.is_empty()) {
        return None;
    }
    Some(branches)
}

/// Length of the top-level counted repetition `{n}`, `{n,}` or `{n,m}` that starts at `br[idx] == '{'`,
/// measured up to and including the closing `}`. `None` for anything else (a literal `{`, a malformed
/// or unclosed repetition), which callers must treat as unsafe to prefilter.
fn counted_repetition_len(br: &[char], idx: usize) -> Option<usize> {
    let mut i = idx + 1;
    let mut digits = 0usize;
    while i < br.len() && br[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if digits == 0 {
        return None;
    }
    if i < br.len() && br[i] == ',' {
        i += 1;
        while i < br.len() && br[i].is_ascii_digit() {
            i += 1;
        }
    }
    (i < br.len() && br[i] == '}').then_some(i + 1 - idx)
}

/// Conservatively extract one required literal substring (>= 3 UTF-8 bytes) per top-level regex
/// branch for trigram-index and SIMD raw-byte prefiltering ONLY (full regex still runs on candidates).
/// Returns `None` on inline flags, `\Q`, or any branch without a provably required >=3-byte literal
/// so false negatives are impossible.
fn extract_required_regex_literals(pattern: &str) -> Option<Vec<String>> {
    if pattern.is_empty() || pattern.contains("(?") || pattern.contains("\\Q") {
        return None;
    }
    // Split on unescaped top-level `|` (outside `(...)` and `[...]`).
    let chars: Vec<char> = pattern.chars().collect();
    let mut top_branches: Vec<&[char]> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut paren_depth = 0usize;
    let mut in_class = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            i += 2;
            continue;
        }
        if in_class {
            if c == ']' {
                in_class = false;
            }
            i += 1;
            continue;
        }
        match c {
            '[' => {
                in_class = true;
                i += 1;
                if i < chars.len() && chars[i] == '^' {
                    i += 1;
                }
                if i < chars.len() && chars[i] == ']' {
                    i += 1;
                }
            }
            '(' => {
                paren_depth += 1;
                i += 1;
            }
            ')' => {
                if paren_depth == 0 {
                    return None;
                }
                paren_depth -= 1;
                i += 1;
            }
            '|' if paren_depth == 0 => {
                top_branches.push(&chars[start..i]);
                start = i + 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if in_class || paren_depth != 0 {
        return None;
    }
    top_branches.push(&chars[start..]);
    if top_branches.is_empty() || top_branches.len() > 16 {
        return None;
    }

    let mut out = Vec::with_capacity(top_branches.len());
    for br in top_branches {
        let mut best = String::new();
        let mut cur = String::new();
        let mut idx = 0usize;
        let mut depth = 0usize;
        let mut cls = false;
        while idx < br.len() {
            let c = br[idx];
            if c == '\\' {
                if cur.len() > best.len() {
                    best = std::mem::take(&mut cur);
                } else {
                    cur.clear();
                }
                idx += 2;
                continue;
            }
            if cls {
                if c == ']' {
                    cls = false;
                }
                idx += 1;
                continue;
            }
            if depth > 0 {
                match c {
                    '[' => {
                        cls = true;
                        idx += 1;
                        if idx < br.len() && br[idx] == '^' {
                            idx += 1;
                        }
                        if idx < br.len() && br[idx] == ']' {
                            idx += 1;
                        }
                    }
                    '(' => {
                        depth += 1;
                        idx += 1;
                    }
                    ')' => {
                        depth -= 1;
                        idx += 1;
                    }
                    _ => idx += 1,
                }
                continue;
            }
            match c {
                '[' => {
                    if cur.len() > best.len() {
                        best = std::mem::take(&mut cur);
                    } else {
                        cur.clear();
                    }
                    cls = true;
                    idx += 1;
                    if idx < br.len() && br[idx] == '^' {
                        idx += 1;
                    }
                    if idx < br.len() && br[idx] == ']' {
                        idx += 1;
                    }
                }
                '(' => {
                    if cur.len() > best.len() {
                        best = std::mem::take(&mut cur);
                    } else {
                        cur.clear();
                    }
                    depth = 1;
                    idx += 1;
                }
                '.' | '^' | '$' | '+' | '*' | '?' | '}' => {
                    if cur.len() > best.len() {
                        best = std::mem::take(&mut cur);
                    } else {
                        cur.clear();
                    }
                    idx += 1;
                }
                '{' => {
                    if cur.len() > best.len() {
                        best = std::mem::take(&mut cur);
                    } else {
                        cur.clear();
                    }
                    // A top-level `{n}`, `{n,}` or `{n,m}` quantifies the previous atom, so its digits and
                    // comma are never literal text. Any other `{` cannot be proven safe: reject the whole
                    // pattern instead of risking a prefilter that drops real matches.
                    idx += counted_repetition_len(br, idx)?;
                }
                _ => {
                    // If this literal char is immediately followed by `?`, `*`, or `{`, it may match 0 times.
                    let next = br.get(idx + 1).copied();
                    if matches!(next, Some('?' | '*' | '{')) {
                        if cur.len() > best.len() {
                            best = std::mem::take(&mut cur);
                        } else {
                            cur.clear();
                        }
                        idx += 1;
                    } else {
                        cur.push(c);
                        idx += 1;
                    }
                }
            }
        }
        if cur.len() > best.len() {
            best = cur;
        }
        if best.len() < 3 {
            return None;
        }
        out.push(best);
    }
    Some(out)
}

/// Under Unicode simple case folding, ASCII k/K also match U+212A (KELVIN SIGN) and s/S match
/// U+017F (LATIN SMALL LETTER LONG S). A byte or trigram filter built from the ASCII spelling alone would
/// drop such files, so every fold variant becomes an extra branch. None when the variants explode.
fn icase_branch_variants(branches: &[String], ignore_case: bool) -> Option<Vec<String>> {
    if !ignore_case {
        return Some(branches.to_vec());
    }
    let mut out: Vec<String> = Vec::new();
    for br in branches {
        let fold_positions: Vec<usize> = br
            .char_indices()
            .filter(|(_, c)| matches!(c, 'k' | 'K' | 's' | 'S'))
            .map(|(i, _)| i)
            .collect();
        let n = fold_positions.len();
        if n > 6 || out.len() + (1usize << n) > 64 {
            return None;
        }
        for mask in 0..(1usize << n) {
            let mut variant = String::with_capacity(br.len() + 2 * n);
            let mut next_pos = 0usize;
            let mut last = 0usize;
            for (i, ch) in br.char_indices() {
                if next_pos < n && fold_positions[next_pos] == i {
                    variant.push_str(&br[last..i]);
                    let replace = (mask >> next_pos) & 1 == 1;
                    variant.push(match (ch, replace) {
                        ('k' | 'K', true) => '\u{212A}',
                        ('s' | 'S', true) => '\u{017F}',
                        _ => ch,
                    });
                    next_pos += 1;
                    last = i + ch.len_utf8();
                }
            }
            variant.push_str(&br[last..]);
            if !out.contains(&variant) {
                out.push(variant);
            }
        }
    }
    Some(out)
}

/// Two-pointer intersection of two ascending lists into `out` (cleared first).
fn intersect_sorted_into(a: &[u32], b: &[u32], out: &mut Vec<u32>) {
    out.clear();
    out.reserve(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i] == b[j] {
            out.push(a[i]);
            i += 1;
            j += 1;
        } else if a[i] < b[j] {
            i += 1;
        } else {
            j += 1;
        }
    }
}

/// Postings map sharded by the high byte of the trigram key (its first lowercased byte). Sharding lets
/// the initial merge over every document run one shard per rayon task with no serial rehash, while
/// lookups and incremental updates touch exactly one shard. Posting lists are ascending by `doc_id`.
struct TrigramIndex {
    shards: Box<[TriMap]>,
}

impl TrigramIndex {
    /// Build from path-ordered documents; a document's `doc_id` is its index, so every posting list
    /// comes out ascending. Each document list is already sorted, so a shard takes one binary-searched range.
    fn build(parsed: &[(IndexedDoc, Vec<u32>)], parallel: bool) -> Self {
        let build_shard = |high: u32| -> TriMap {
            let (lo, hi) = (high << 16, (high + 1) << 16);
            let mut map = TriMap::default();
            for (doc_id, (_, tris)) in parsed.iter().enumerate() {
                if tris.is_empty() || *tris.last().unwrap() < lo || tris[0] >= hi {
                    continue;
                }
                let a = tris.partition_point(|t| *t < lo);
                let b = a + tris[a..].partition_point(|t| *t < hi);
                for tri in &tris[a..b] {
                    map.entry(*tri).or_default().push(doc_id as u32);
                }
            }
            map
        };
        let shards = if parallel && parsed.len() >= 16 {
            search_rayon_pool().install(|| (0..256u32).into_par_iter().map(build_shard).collect())
        } else {
            (0..256u32).map(build_shard).collect()
        };
        Self { shards }
    }

    #[inline]
    fn shard(&self, tri: u32) -> &TriMap {
        &self.shards[(tri >> 16) as usize]
    }

    #[inline]
    fn shard_mut(&mut self, tri: u32) -> &mut TriMap {
        &mut self.shards[(tri >> 16) as usize]
    }

    #[inline]
    fn get(&self, tri: u32) -> Option<&[u32]> {
        self.shard(tri).get(&tri).map(Vec::as_slice)
    }

    /// Insert `doc_id` keeping its posting list ascending.
    fn add(&mut self, tri: u32, doc_id: u32) {
        let list = self.shard_mut(tri).entry(tri).or_default();
        let pos = list.partition_point(|id| *id < doc_id);
        list.insert(pos, doc_id);
    }

    /// Remove `doc_id`; a posting list emptied here drops its key.
    fn remove(&mut self, tri: u32, doc_id: u32) {
        let shard = self.shard_mut(tri);
        if let Some(list) = shard.get_mut(&tri) {
            if let Ok(pos) = list.binary_search(&doc_id) {
                list.remove(pos);
            }
            if list.is_empty() {
                shard.remove(&tri);
            }
        }
    }
}

/// Expand single-level brace globs (`*.{c,h}` -> `["*.c", "*.h"]`) so brace filters match ripgrep behavior.
fn expand_brace_glob(glob: &str) -> Vec<String> {
    if let (Some(open), Some(close)) = (glob.find('{'), glob.find('}')) {
        if open < close {
            let prefix = &glob[..open];
            let suffix = &glob[close + 1..];
            let alts = &glob[open + 1..close];
            let mut out = Vec::new();
            for alt in alts.split(',') {
                for expanded in expand_brace_glob(&format!("{prefix}{}{suffix}", alt.trim())) {
                    out.push(expanded);
                }
            }
            if !out.is_empty() {
                return out;
            }
        }
    }
    vec![glob.to_string()]
}

/// `*.ext` or `**/*.ext` with a plain extension: matched by suffix without building a regex.
fn plain_extension(glob: &str) -> Option<&str> {
    let rest = glob.strip_prefix("**/*.").or_else(|| glob.strip_prefix("*."))?;
    (!rest.contains(['*', '?', '/', '[', ']'])).then_some(rest)
}

/// One side of a glob filter. A path matches when any extension suffix or any regex matches.
#[derive(Default)]
struct GlobRule {
    extensions: Vec<String>,
    regexes: Vec<regex::Regex>,
}

impl GlobRule {
    fn is_empty(&self) -> bool {
        self.extensions.is_empty() && self.regexes.is_empty()
    }

    #[inline]
    fn is_match(&self, rel_path: &str) -> bool {
        for ext in &self.extensions {
            if cfg!(windows) {
                if rel_path.len() >= ext.len()
                    && rel_path[rel_path.len() - ext.len()..].eq_ignore_ascii_case(ext)
                {
                    return true;
                }
            } else if rel_path.ends_with(ext) {
                return true;
            }
        }
        self.regexes.iter().any(|re| re.is_match(rel_path))
    }
}

struct CompiledGlob {
    /// Positive patterns. Empty means every path not matched by `excludes` is included.
    includes: GlobRule,
    /// `!`-prefixed patterns. A path matching any of them is excluded regardless of `includes`.
    excludes: GlobRule,
}

impl CompiledGlob {
    fn compile(glob_opt: Option<&str>) -> Option<Self> {
        let raw = glob_opt.map(str::trim).filter(|g| !g.is_empty())?;
        let mut includes = GlobRule::default();
        let mut excludes = GlobRule::default();
        for part in expand_brace_glob(raw) {
            let trimmed = part.trim();
            let (negated, body) = match trimmed.strip_prefix('!') {
                Some(rest) => (true, rest.trim()),
                None => (false, trimmed),
            };
            // `./src/**` and `/src/**` are root-relative spellings of `src/**`.
            let body = body.strip_prefix("./").or_else(|| body.strip_prefix('/')).unwrap_or(body);
            if body.is_empty() {
                continue;
            }
            let target = if negated { &mut excludes } else { &mut includes };
            if let Some(ext) = plain_extension(body) {
                target.extensions.push(format!(".{ext}"));
                continue;
            }
            let pat = regex::escape(body)
                .replace(r"\*\*", ".*")
                .replace(r"\*", "[^/]*")
                .replace(r"\?", ".");
            // Like ripgrep overrides, a glob containing `/` is relative to the search root; a bare
            // name pattern matches at any depth.
            let anchored = if body.contains('/') {
                format!("^{pat}$")
            } else {
                format!("^(?:.*/)?{pat}$")
            };
            if let Ok(re) = RegexBuilder::new(&anchored)
                .case_insensitive(cfg!(windows))
                .build()
            {
                target.regexes.push(re);
            }
        }
        Some(Self { includes, excludes })
    }

    #[inline]
    fn is_match(&self, rel_path: &str) -> bool {
        if self.excludes.is_match(rel_path) {
            return false;
        }
        self.includes.is_empty() || self.includes.is_match(rel_path)
    }
}

/// Fast 4-lane 64-bit integrity checksum (~10+ GB/s) for persistent index cache files.
/// Detects truncation, partial writes, and payload corruption without multi-10ms crypto overhead.
fn fast_checksum64(data: &[u8]) -> u64 {
    const P1: u64 = 0x9E37_79B1_85EB_CA87;
    const P2: u64 = 0xC2B2_AE3D_27D4_EB4F;
    const P3: u64 = 0x1656_67B1_9E37_79F9;
    const P4: u64 = 0x85EB_CA77_C2B2_AE63;
    let mut s0 = P1.wrapping_add(data.len() as u64);
    let mut s1 = P2;
    let mut s2 = P3;
    let mut s3 = P4;
    let mut chunks = data.chunks_exact(32);
    for c in &mut chunks {
        let v0 = u64::from_le_bytes(c[0..8].try_into().unwrap());
        let v1 = u64::from_le_bytes(c[8..16].try_into().unwrap());
        let v2 = u64::from_le_bytes(c[16..24].try_into().unwrap());
        let v3 = u64::from_le_bytes(c[24..32].try_into().unwrap());
        s0 = (s0 ^ v0.wrapping_mul(P2)).rotate_left(31).wrapping_mul(P1);
        s1 = (s1 ^ v1.wrapping_mul(P3)).rotate_left(29).wrapping_mul(P2);
        s2 = (s2 ^ v2.wrapping_mul(P4)).rotate_left(27).wrapping_mul(P3);
        s3 = (s3 ^ v3.wrapping_mul(P1)).rotate_left(25).wrapping_mul(P4);
    }
    let mut h = s0
        .rotate_left(1)
        .wrapping_add(s1.rotate_left(7))
        .wrapping_add(s2.rotate_left(12))
        .wrapping_add(s3.rotate_left(18));
    for &b in chunks.remainder() {
        h = (h ^ b as u64).wrapping_mul(P1).rotate_left(11);
    }
    h ^= h >> 33;
    h = h.wrapping_mul(P2);
    h ^= h >> 29;
    h = h.wrapping_mul(P3);
    h ^ (h >> 32)
}

#[derive(Clone, Debug)]
struct IndexCacheConfig {
    dir: Option<PathBuf>,
    explicit: bool,
}

impl IndexCacheConfig {
    fn from_env() -> Self {
        if let Ok(flag) = std::env::var("ENPIN_INDEX_CACHE") {
            let trimmed = flag.trim();
            if trimmed == "0" || trimmed.eq_ignore_ascii_case("false") || trimmed.eq_ignore_ascii_case("off") {
                return Self { dir: None, explicit: false };
            }
        }
        if let Ok(explicit_dir) = std::env::var("ENPIN_INDEX_CACHE_DIR") {
            let trimmed = explicit_dir.trim();
            if !trimmed.is_empty() {
                return Self {
                    dir: Some(PathBuf::from(trimmed)),
                    explicit: true,
                };
            }
        }
        let auto_dir = default_index_cache_dir();
        Self { dir: auto_dir, explicit: false }
    }

    fn cache_file_for(&self, root: &Path, root_key: &str) -> Option<PathBuf> {
        let dir = self.dir.as_ref()?;
        if !self.explicit && is_under_temp_dir(root) {
            return None;
        }
        let mut hasher = Sha256::new();
        hasher.update(root_key.as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(32);
        for b in &digest[..16] {
            let _ = write!(hex, "{b:02x}");
        }
        Some(dir.join(format!("{hex}.enpinidx")))
    }
}

fn default_index_cache_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join("enpin").join("index-cache-v1"))
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("enpin").join("index-cache-v1"));
        }
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join(".cache").join("enpin").join("index-cache-v1"))
    }
}

fn is_under_temp_dir(root: &Path) -> bool {
    let temp = canonical_lock_path(&std::env::temp_dir());
    let temp_key = normalize_path_key(&temp);
    let root_key = normalize_path_key(root);
    path_key_within(&root_key, &temp_key)
}

struct CachedDocRecord {
    rel_path: String,
    stamp: FileStamp,
    enc_hint: DecodePolicy,
    text: Arc<String>,
}

struct CachedIndexSnapshot {
    policy_files: HashMap<String, FileStamp>,
    /// Stored in ascending `rel_path` order so lookup is O(log N) binary search with zero SipHash churn.
    docs: Vec<CachedDocRecord>,
}

impl CachedIndexSnapshot {
    fn get(&self, rel: &str) -> Option<&CachedDocRecord> {
        self.docs
            .binary_search_by(|d| d.rel_path.as_str().cmp(rel))
            .ok()
            .map(|idx| &self.docs[idx])
    }
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        if end > self.buf.len() {
            return None;
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Some(s)
    }

    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }

    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }

    fn u128(&mut self) -> Option<u128> {
        Some(u128::from_le_bytes(self.take(16)?.try_into().ok()?))
    }

    fn str_owned(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }

    fn opt_str(&mut self) -> Option<Option<String>> {
        match self.u8()? {
            0 => Some(None),
            1 => Some(Some(self.str_owned()?)),
            _ => None,
        }
    }

    fn policy(&mut self) -> Option<DecodePolicy> {
        let source = self.opt_str()?;
        let prefer_source = self.u8()? != 0;
        let force = self.u8()? != 0;
        Some(DecodePolicy { source, prefer_source, force })
    }

    fn stamp(&mut self) -> Option<FileStamp> {
        Some(FileStamp {
            size: self.u64()?,
            mtime_ns: self.u128()?,
            dev: self.u64()?,
            ino: self.u64()?,
        })
    }
}

fn push_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

fn push_opt_str(out: &mut Vec<u8>, s: Option<&str>) {
    match s {
        None => out.push(0),
        Some(val) => {
            out.push(1);
            push_str(out, val);
        }
    }
}

fn push_policy(out: &mut Vec<u8>, p: &DecodePolicy) {
    push_opt_str(out, p.source.as_deref());
    out.push(u8::from(p.prefer_source));
    out.push(u8::from(p.force));
}

fn push_stamp(out: &mut Vec<u8>, st: &FileStamp) {
    out.extend_from_slice(&st.size.to_le_bytes());
    out.extend_from_slice(&st.mtime_ns.to_le_bytes());
    out.extend_from_slice(&st.dev.to_le_bytes());
    out.extend_from_slice(&st.ino.to_le_bytes());
}

/// Create or validate a private persistent cache directory (Unix `0o700`, never following symlinks).
fn ensure_private_cache_dir(dir: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "refused symlink or non-directory cache root",
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir)?;
        }
        Err(e) => return Err(e),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let final_meta = fs::symlink_metadata(dir)?;
    if final_meta.file_type().is_symlink() || !final_meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "refused symlink cache directory",
        ));
    }
    Ok(())
}

fn load_persistent_index(
    cache_path: &Path,
    expected_root_key: &str,
    expected_root_hint: &DecodePolicy,
    expected_default_enc: Option<&str>,
    expected_prefer_legacy: bool,
    expected_max_mem: usize,
) -> Option<CachedIndexSnapshot> {
    if cache_path
        .parent()
        .is_some_and(|p| fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()))
    {
        return None;
    }
    let meta = fs::symlink_metadata(cache_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let raw = fs::read(cache_path).ok()?;
    let parsed = (|| -> Option<CachedIndexSnapshot> {
        if raw.len() < INDEX_CACHE_HEADER_LEN || &raw[0..8] != INDEX_CACHE_MAGIC {
            return None;
        }
        let version = u32::from_le_bytes(raw[8..12].try_into().ok()?);
        if version != INDEX_CACHE_VERSION {
            return None;
        }
        let flags = u32::from_le_bytes(raw[12..16].try_into().ok()?);
        let cached_prefer_legacy = (flags & 1) != 0;
        let cached_max_mem = u64::from_le_bytes(raw[16..24].try_into().ok()?) as usize;
        let payload_len = u64::from_le_bytes(raw[24..32].try_into().ok()?) as usize;
        let expected_sum = u64::from_le_bytes(raw[32..40].try_into().ok()?);
        if payload_len != raw.len().saturating_sub(INDEX_CACHE_HEADER_LEN) {
            return None;
        }
        let payload = &raw[INDEX_CACHE_HEADER_LEN..];
        if fast_checksum64(payload) != expected_sum {
            return None;
        }
        if cached_prefer_legacy != expected_prefer_legacy || cached_max_mem != expected_max_mem {
            return None;
        }
        let mut r = BinReader::new(payload);
        let root_key = r.str_owned()?;
        if root_key != expected_root_key {
            return None;
        }
        let root_hint = r.policy()?;
        let default_enc = r.opt_str()?;
        if root_hint != *expected_root_hint || default_enc.as_deref() != expected_default_enc {
            return None;
        }
        let policy_count = r.u32()? as usize;
        if policy_count > 65_536 {
            return None;
        }
        let mut policy_files = HashMap::with_capacity(policy_count);
        for _ in 0..policy_count {
            let rel = r.str_owned()?;
            let stamp = r.stamp()?;
            policy_files.insert(rel, stamp);
        }
        let doc_count = r.u32()? as usize;
        if doc_count > 2_000_000 {
            return None;
        }
        let mut docs = Vec::with_capacity(doc_count);
        for _ in 0..doc_count {
            let rel_path = r.str_owned()?;
            let stamp = r.stamp()?;
            let enc_hint = r.policy()?;
            let text = Arc::new(r.str_owned()?);
            docs.push(CachedDocRecord { rel_path, stamp, enc_hint, text });
        }
        if r.pos != payload.len() {
            return None;
        }
        if !docs.windows(2).all(|w| w[0].rel_path <= w[1].rel_path) {
            docs.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        }
        Some(CachedIndexSnapshot { policy_files, docs })
    })();
    if parsed.is_none() {
        // Corrupt, truncated, or stale-format cache file: discard silently and rebuild cleanly.
        let _ = fs::remove_file(cache_path);
    }
    parsed
}

struct PersistJob {
    cache_path: PathBuf,
    root_key: String,
    root_enc_hint: DecodePolicy,
    store_default_enc: Option<String>,
    prefer_legacy: bool,
    max_mem_bytes: usize,
    policy_files: HashMap<String, FileStamp>,
    docs: Vec<Arc<IndexedDoc>>,
}

static CACHE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn write_persistent_index(job: PersistJob) {
    let Some(parent) = job.cache_path.parent() else { return };
    if ensure_private_cache_dir(parent).is_err() {
        return;
    }
    if fs::symlink_metadata(&job.cache_path).is_ok_and(|m| m.file_type().is_symlink()) {
        return;
    }
    let est_payload: usize = job.docs.iter().map(|d| d.rel_path.len() + d.text.len() + 64).sum::<usize>() + 1024;
    let mut payload = Vec::with_capacity(est_payload);
    push_str(&mut payload, &job.root_key);
    push_policy(&mut payload, &job.root_enc_hint);
    push_opt_str(&mut payload, job.store_default_enc.as_deref());
    payload.extend_from_slice(&(job.policy_files.len() as u32).to_le_bytes());
    for (rel, st) in &job.policy_files {
        push_str(&mut payload, rel);
        push_stamp(&mut payload, st);
    }
    payload.extend_from_slice(&(job.docs.len() as u32).to_le_bytes());
    for doc in &job.docs {
        push_str(&mut payload, &doc.rel_path);
        push_stamp(&mut payload, &doc.stamp);
        push_policy(&mut payload, &doc.enc_hint);
        push_str(&mut payload, &doc.text);
    }
    let checksum = fast_checksum64(&payload);
    let mut header = [0u8; INDEX_CACHE_HEADER_LEN];
    header[0..8].copy_from_slice(INDEX_CACHE_MAGIC);
    header[8..12].copy_from_slice(&INDEX_CACHE_VERSION.to_le_bytes());
    let flags = u32::from(job.prefer_legacy);
    header[12..16].copy_from_slice(&flags.to_le_bytes());
    header[16..24].copy_from_slice(&(job.max_mem_bytes as u64).to_le_bytes());
    header[24..32].copy_from_slice(&(payload.len() as u64).to_le_bytes());
    header[32..40].copy_from_slice(&checksum.to_le_bytes());

    let seq = CACHE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        job.cache_path.file_name().and_then(|n| n.to_str()).unwrap_or("idx"),
        std::process::id(),
        seq
    );
    let tmp_path = parent.join(tmp_name);
    let ok = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(&header)?;
        f.write_all(&payload)?;
        f.flush()?;
        drop(f);
        if fs::symlink_metadata(&job.cache_path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "refused symlink cache target",
            ));
        }
        fs::rename(&tmp_path, &job.cache_path)
    })();
    if ok.is_err() {
        let _ = fs::remove_file(&tmp_path);
        return;
    }
    prune_index_cache_dir(parent, &job.cache_path);
}

fn prune_index_cache_dir(dir: &Path, keep_path: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("enpinidx") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let len = meta.len();
        total = total.saturating_add(len);
        let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        files.push((p, len, mtime));
    }
    if files.len() <= INDEX_CACHE_MAX_FILES && total <= INDEX_CACHE_MAX_TOTAL_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, mtime)| *mtime);
    let mut remaining = files.len();
    for (p, len, _) in files {
        if remaining <= INDEX_CACHE_MAX_FILES && total <= INDEX_CACHE_MAX_TOTAL_BYTES {
            break;
        }
        if p == keep_path {
            continue;
        }
        if fs::remove_file(&p).is_ok() {
            remaining = remaining.saturating_sub(1);
            total = total.saturating_sub(len);
        }
    }
}

/// Lock-free dirty & event coordination state owned by `RootEntry` and shared with `LiveWatcher`.
/// Living outside `RwLock<RootIndex>` lets `SearchEngine::invalidate_path` record mutations
/// immediately without ever blocking on concurrent `grep` read or write locks.
struct DirtyState {
    root_key: String,
    need_rescan: AtomicBool,
    dirty_paths: Mutex<HashSet<PathBuf>>,
    /// Monotonic counter incremented on every watcher event, `invalidate_path`, or overflow.
    event_generation: AtomicU64,
    /// Nanoseconds since `epoch` when the last OS watcher event arrived (`0` = none yet).
    last_os_event_ns: AtomicU64,
    epoch: Instant,
}

impl DirtyState {
    fn new(root_key: String) -> Self {
        Self {
            root_key,
            need_rescan: AtomicBool::new(false),
            dirty_paths: Mutex::new(HashSet::new()),
            event_generation: AtomicU64::new(1),
            last_os_event_ns: AtomicU64::new(0),
            epoch: Instant::now(),
        }
    }

    #[inline]
    fn elapsed_ns(&self) -> u64 {
        self.epoch.elapsed().as_nanos().min(u64::MAX as u128) as u64
    }

    #[inline]
    fn bump_os_event(&self) {
        let now = self.elapsed_ns().max(1);
        self.last_os_event_ns.store(now, Ordering::Release);
        self.event_generation.fetch_add(1, Ordering::AcqRel);
    }

    fn mark_dirty(&self, abs_path: &Path) {
        let canon = canonical_lock_path(abs_path);
        let key = normalize_path_key(&canon);
        if is_policy_file_path(&canon) {
            let inside = path_key_within(&key, &self.root_key);
            let ancestor = canon
                .parent()
                .map(normalize_path_key)
                .is_some_and(|pk| path_key_within(&self.root_key, &pk));
            if inside || ancestor {
                self.need_rescan.store(true, Ordering::Release);
                self.event_generation.fetch_add(1, Ordering::AcqRel);
                return;
            }
        }
        if path_key_within(&key, &self.root_key) {
            let mut set = self.dirty_paths.lock();
            if set.len() >= 1024 {
                set.clear();
                self.need_rescan.store(true, Ordering::Release);
            } else {
                set.insert(canon);
            }
            self.event_generation.fetch_add(1, Ordering::AcqRel);
        }
    }
}

/// Shared OS filesystem watcher state attached to a `RootIndex`.
struct LiveWatcher {
    active: bool,
    armed_ns: u64,
    dirty: Arc<DirtyState>,
    has_unwatched_ancestors: bool,
    unwatched_ancestors: Mutex<Vec<(PathBuf, Option<(u64, u128)>)>>,
    _watcher: Option<RecommendedWatcher>,
}

fn policy_file_stamp(path: &Path) -> Option<(u64, u128)> {
    live_file_stamp(path).map(|stamp| (stamp.size, stamp.mtime_ns))
}

impl LiveWatcher {
    fn start(
        root: &Path,
        dirty: Arc<DirtyState>,
        warm_tx: Option<std::sync::mpsc::SyncSender<PathBuf>>,
    ) -> Self {
        let dirty_cb = Arc::clone(&dirty);

        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| match res {
            Ok(ev) => {
                // Ignore pure read-only access notifications (never `Close(Write)` or `Close(Any)`).
                if matches!(
                    ev.kind,
                    notify::EventKind::Access(
                        notify::event::AccessKind::Read
                            | notify::event::AccessKind::Open(_)
                            | notify::event::AccessKind::Close(notify::event::AccessMode::Read)
                    )
                ) {
                    return;
                }
                if ev.need_rescan() {
                    dirty_cb.need_rescan.store(true, Ordering::Release);
                    dirty_cb.bump_os_event();
                    return;
                }
                let is_content_change = matches!(
                    ev.kind,
                    notify::EventKind::Modify(_) | notify::EventKind::Create(_)
                );
                let mut set = dirty_cb.dirty_paths.lock();
                let mut recorded_any = false;
                for p in ev.paths {
                    if is_policy_file_path(&p) {
                        dirty_cb.need_rescan.store(true, Ordering::Release);
                        recorded_any = true;
                        continue;
                    }
                    let p_key = normalize_path_key(&p);
                    if p_key == dirty_cb.root_key {
                        if matches!(
                            ev.kind,
                            notify::EventKind::Remove(_)
                                | notify::EventKind::Modify(notify::event::ModifyKind::Name(_))
                        ) {
                            dirty_cb.need_rescan.store(true, Ordering::Release);
                            recorded_any = true;
                        }
                        continue;
                    }
                    let temporary = p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                        n.starts_with(".enpin-")
                            || (n.contains(".enpin.") && (n.ends_with(".tmp") || n.ends_with(".stage")))
                    });
                    if temporary || !path_key_within(&p_key, &dirty_cb.root_key) {
                        continue;
                    }
                    recorded_any = true;
                    if set.len() >= 1024 {
                        set.clear();
                        dirty_cb.need_rescan.store(true, Ordering::Release);
                        drop(set);
                        dirty_cb.bump_os_event();
                        return;
                    }
                    if is_content_change && set.len() <= 32 {
                        if let Some(ref tx) = warm_tx {
                            let _ = tx.try_send(p.clone());
                        }
                    }
                    set.insert(p);
                }
                drop(set);
                if recorded_any {
                    dirty_cb.bump_os_event();
                }
            }
            Err(_) => {
                dirty_cb.need_rescan.store(true, Ordering::Release);
                dirty_cb.bump_os_event();
            }
        });

        let mut active = false;
        let mut fallback_stamps = Vec::new();
        let _watcher = match watcher_res {
            Ok(mut w) => {
                if w.watch(root, RecursiveMode::Recursive).is_ok() {
                    // WalkBuilder and the encoding resolver both inherit policy from ancestors.
                    // If watching an ancestor fails (e.g. drive root or restricted dir), keep recursive
                    // root watching active and track ancestor policy-file stamps instead.
                    active = true;
                    for dir in root.ancestors().skip(1) {
                        if w.watch(dir, RecursiveMode::NonRecursive).is_err() {
                            for name in [".enpin.json", ".pi-charset.json", ".gitignore", ".ignore"] {
                                let p = dir.join(name);
                                fallback_stamps.push((p.clone(), policy_file_stamp(&p)));
                            }
                        }
                    }
                    Some(w)
                } else {
                    None
                }
            }
            Err(_) => None,
        };
        let armed_ns = dirty.elapsed_ns();
        let has_unwatched_ancestors = !fallback_stamps.is_empty();
        Self {
            active,
            armed_ns,
            dirty,
            has_unwatched_ancestors,
            unwatched_ancestors: Mutex::new(fallback_stamps),
            _watcher,
        }
    }

    fn unwatched_policy_changed(&self) -> bool {
        if !self.has_unwatched_ancestors {
            return false;
        }
        let list = self.unwatched_ancestors.lock();
        list.iter().any(|(p, prev)| policy_file_stamp(p) != *prev)
    }

    fn refresh_unwatched_stamps(&self) {
        if !self.has_unwatched_ancestors {
            return;
        }
        let mut list = self.unwatched_ancestors.lock();
        for (p, prev) in list.iter_mut() {
            *prev = policy_file_stamp(p);
        }
    }
}

fn search_walk_reaches(root: &Path, target: &Path) -> bool {
    let scope = target.to_path_buf();
    WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .ignore(true)
        .filter_entry(move |entry| scope.starts_with(entry.path()))
        .build()
        .flatten()
        .any(|entry| entry.path() == target)
}

enum ReconcileOutcome {
    Ready,
    /// Config/default changes require a full rebuild outside the `RootIndex` write lock.
    NeedsRebuild,
}

struct RootIndex {
    root: PathBuf,
    root_key: String,
    docs: Vec<Option<Arc<IndexedDoc>>>,
    /// Active doc IDs maintained in ascending `rel_path` order for fast ordered streaming.
    sorted_doc_ids: Vec<u32>,
    /// True when active `doc_id` order matches `rel_path` order (avoids re-sorting trigram candidates).
    ids_in_path_order: bool,
    free_ids: Vec<u32>,
    path_to_id: HashMap<String, u32>,
    /// Files > MAX_INDEX_FILE_BYTES tracked separately so they are NEVER excluded from search!
    large_files: HashMap<String, PathBuf>,
    /// Bounded lazy cache + trigram Bloom filters for tracked > 2 MiB files (shared with read-lock path).
    large_cache: Arc<RwLock<LargeFileCache>>,
    /// Tracked `.enpin.json`/`.pi-charset.json`/`.gitignore`/`.ignore` files discovered under `root`.
    policy_files: HashMap<String, FileStamp>,
    trigrams: TrigramIndex,
    symbols: HashMap<String, Vec<(u32, usize, usize)>>,
    dirty_ids: HashSet<u32>,
    reachable_scopes: Mutex<HashMap<PathBuf, bool>>,
    mem_bytes: usize,
    max_mem_bytes: usize,
    budget_exceeded: bool,
    watcher: LiveWatcher,
    warm_tx: Option<std::sync::mpsc::SyncSender<PathBuf>>,
    /// Snapshot of store's encoding hint at root when built, to detect config changes.
    root_enc_hint: DecodePolicy,
    store_default_enc: Option<String>,
    prefer_legacy: bool,
    has_nested_config: bool,
}

impl RootIndex {
    fn total_mem_bytes(&self) -> usize {
        self.mem_bytes.saturating_add(self.large_cache.read().total_bytes)
    }

    fn large_cache_cap(&self) -> usize {
        self.max_mem_bytes
            .saturating_sub(self.mem_bytes)
            .min(self.max_mem_bytes / 2)
    }

    fn is_scope_reachable(&self, target: &Path) -> bool {
        if let Some(&cached) = self.reachable_scopes.lock().get(target) {
            return cached;
        }
        let reachable = search_walk_reaches(&self.root, target);
        let mut map = self.reachable_scopes.lock();
        if map.len() >= 256 {
            map.clear();
        }
        map.insert(target.to_path_buf(), reachable);
        reachable
    }

    /// True ONLY when the live OS watcher is armed, settled (outside startup/post-event quiet window),
    /// has zero overflows or dirty paths, and all unwatched ancestor policies are clean.
    fn watcher_is_trusted(&self) -> bool {
        if !self.watcher.active
            || self.watcher.dirty.need_rescan.load(Ordering::Acquire)
            || !self.dirty_ids.is_empty()
            || !self.watcher.dirty.dirty_paths.lock().is_empty()
            || self.watcher.unwatched_policy_changed()
        {
            return false;
        }
        let now_ns = self.watcher.dirty.elapsed_ns();
        let settle_ns = WATCHER_SETTLE_WINDOW.as_nanos() as u64;
        if now_ns.saturating_sub(self.watcher.armed_ns) < settle_ns {
            return false;
        }
        let last_ev_ns = self.watcher.dirty.last_os_event_ns.load(Ordering::Acquire);
        if last_ev_ns != 0 && now_ns.saturating_sub(last_ev_ns) < settle_ns {
            return false;
        }
        true
    }

    fn rebuild_sorted_ids(&mut self) {
        let mut ids: Vec<u32> = self
            .docs
            .iter()
            .enumerate()
            .filter_map(|(i, d)| d.as_ref().map(|_| i as u32))
            .collect();
        ids.sort_by(|&a, &b| {
            let da = self.docs[a as usize].as_ref().unwrap();
            let db = self.docs[b as usize].as_ref().unwrap();
            da.rel_path.cmp(&db.rel_path)
        });
        self.ids_in_path_order = ids.windows(2).all(|w| w[0] < w[1]);
        self.sorted_doc_ids = ids;
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        root: &Path,
        max_mem_bytes: usize,
        scan_threads: usize,
        store: Option<&CharsetStore>,
        cancel: &Option<Arc<AtomicBool>>,
        dirty: Arc<DirtyState>,
        warm_tx: Option<std::sync::mpsc::SyncSender<PathBuf>>,
        cache_cfg: &IndexCacheConfig,
    ) -> Result<(Self, Option<PersistJob>), String> {
        check_cancel(cancel)?;
        let root_key = dirty.root_key.clone();
        // Start the OS watcher BEFORE walking so any edit during the walk lands in `dirty`.
        let watcher = LiveWatcher::start(root, Arc::clone(&dirty), warm_tx.clone());
        // Clear any pre-build dirty/rescan state now that the watcher is armed and we are about
        // to walk live disk; restore `need_rescan` if this build is cancelled before completion.
        dirty.need_rescan.store(false, Ordering::Release);
        dirty.dirty_paths.lock().clear();

        let fail_cancel = |err: String| -> String {
            dirty.need_rescan.store(true, Ordering::Release);
            err
        };

        let root_enc_hint = store.map(|s| s.config_hint_for_dir(root)).unwrap_or_default();
        let store_default_enc = store.and_then(|s| s.default_encoding.clone());
        let prefer_legacy = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(false);

        let mut files: Vec<(PathBuf, FileStamp)> = Vec::new();
        let mut large_files: HashMap<String, PathBuf> = HashMap::new();
        let mut policy_files: HashMap<String, FileStamp> = HashMap::new();
        let mut has_nested_config = store.map(|s| s.has_overrides_for_dir(root)).unwrap_or(false);

        // Resolve optional persistent cache path BEFORE walking so reading & verifying the cache
        // file overlaps concurrently with the live directory walk.
        let cache_path = cache_cfg.cache_file_for(root, &root_key);
        let cached_snap: Option<CachedIndexSnapshot> = std::thread::scope(|scope| {
            let load_handle = cache_path.as_ref().map(|cp| {
                let rk = &root_key;
                let reh = &root_enc_hint;
                let sde = store_default_enc.as_deref();
                scope.spawn(move || {
                    load_persistent_index(cp, rk, reh, sde, prefer_legacy, max_mem_bytes)
                })
            });

            // Record ancestor policy-file stamps so offline edits to an ancestor `.enpin.json`/`.gitignore`
            // (including glob `overrides` that do not alter `root_enc_hint`) invalidate cached docs.
            for (depth, dir) in root.ancestors().skip(1).enumerate() {
                for name in [".enpin.json", ".pi-charset.json", ".gitignore", ".ignore"] {
                    let p = dir.join(name);
                    if let Some(st) = live_file_stamp(&p) {
                        policy_files.insert(format!("../{depth}/{name}"), st);
                    }
                }
            }

            // Single-pass directory walk (zero OS thread-spawn overhead on typical repos; file decode
            // and trigram extraction run across the dedicated search pool below).
            for entry in WalkBuilder::new(root)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .build()
                .flatten()
            {
                if cancelled(cancel) {
                    break;
                }
                if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    if matches!(entry.file_name().to_str(), Some(".enpin.json" | ".pi-charset.json")) {
                        has_nested_config = true;
                    }
                    let Ok(m) = entry.metadata() else { continue };
                    let p = entry.into_path();
                    let stamp = FileStamp::from_meta(&m);
                    if is_policy_file_path(&p) {
                        policy_files.insert(root_relative_path(&p, root), stamp);
                    }
                    if m.len() == 0 {
                        continue;
                    }
                    if m.len() > MAX_INDEX_FILE_BYTES {
                        large_files.insert(normalize_path_key(&p), p);
                        continue;
                    }
                    files.push((p, stamp));
                }
            }
            load_handle.and_then(|h| h.join().ok().flatten())
        });
        check_cancel(cancel).map_err(&fail_cancel)?;
        files.sort_by(|a, b| a.0.cmp(&b.0));

        let policies_changed_offline = cached_snap
            .as_ref()
            .is_some_and(|c| c.policy_files != policy_files);
        if policies_changed_offline {
            if let Some(s) = store {
                s.invalidate_config_cache();
            }
        }
        let check_per_file_hint = has_nested_config || policies_changed_offline;
        let cache_hit_count = AtomicUsize::new(0);

        // Single-pass parallel file read + classify + decode + trigram extraction with per-worker
        // reusable read buffer & trigram scratch set (zero per-file raw-buf or HashSet rehash churn).
        let reserved = AtomicUsize::new(0);
        let exceeded = AtomicBool::new(false);
        let process_one = |item: (PathBuf, FileStamp),
                           scratch: &mut (Vec<u8>, HashSet<u32, BuildHasherDefault<TriHasher>>)|
         -> Option<(IndexedDoc, Vec<u32>)> {
            let (p, stamp) = item;
            if cancelled(cancel) || exceeded.load(Ordering::Acquire) {
                return None;
            }
            let pref = if check_per_file_hint {
                store
                    .map(|s| s.config_hint_for_file(&p))
                    .unwrap_or_else(|| root_enc_hint.clone())
            } else {
                root_enc_hint.clone()
            };
            let rel = root_relative_path(&p, root);
            let doc = if let Some(hit) = cached_snap
                .as_ref()
                .and_then(|c| c.get(&rel))
                .filter(|d| d.stamp == stamp && d.enc_hint == pref)
            {
                cache_hit_count.fetch_add(1, Ordering::Relaxed);
                IndexedDoc::from_decoded_arc(p, rel, stamp, Arc::clone(&hit.text), pref, false)
            } else {
                IndexedDoc::from_disk_with_stamp_into(p, rel, stamp, pref, false, &mut scratch.0)?
            };
            let tris = extract_doc_trigrams_into(&doc.text, &mut scratch.1);
            let est = doc.text.len() + doc.line_starts.len() * 8 + tris.len() * 4;
            let mut so_far = reserved.load(Ordering::Acquire);
            loop {
                if exceeded.load(Ordering::Acquire) || so_far + est > max_mem_bytes {
                    exceeded.store(true, Ordering::Release);
                    return None;
                }
                match reserved.compare_exchange_weak(
                    so_far,
                    so_far + est,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(actual) => so_far = actual,
                }
            }
            Some((doc, tris))
        };

        let parallel = scan_threads > 1;
        let parsed: Vec<(IndexedDoc, Vec<u32>)> = if parallel {
            search_rayon_pool().install(|| {
                files
                    .into_par_iter()
                    .map_init(
                        || (Vec::<u8>::with_capacity(64 * 1024), HashSet::default()),
                        |scratch, item| process_one(item, scratch),
                    )
                    .flatten()
                    .collect()
            })
        } else {
            let mut scratch = (Vec::<u8>::with_capacity(64 * 1024), HashSet::default());
            files
                .into_iter()
                .filter_map(|item| process_one(item, &mut scratch))
                .collect()
        };

        let trigrams = TrigramIndex::build(&parsed, parallel);

        let mut docs: Vec<Option<Arc<IndexedDoc>>> = Vec::with_capacity(parsed.len());
        let mut sorted_doc_ids: Vec<u32> = Vec::with_capacity(parsed.len());
        let mut path_to_id: HashMap<String, u32> = HashMap::with_capacity(parsed.len());
        let symbols: HashMap<String, Vec<(u32, usize, usize)>> = HashMap::new();
        let mut mem_bytes: usize = 0;
        let budget_exceeded = exceeded.load(Ordering::Acquire);

        for (doc, tris) in parsed {
            check_cancel(cancel).map_err(&fail_cancel)?;
            let id = docs.len() as u32;
            path_to_id.insert(normalize_path_key(&doc.abs_path), id);
            sorted_doc_ids.push(id);
            mem_bytes += doc.text.len() + doc.line_starts.len() * 8 + tris.len() * 4;
            docs.push(Some(Arc::new(doc)));
        }

        // Ensure `sorted_doc_ids` and `ids_in_path_order` reflect exact `/`-separated `rel_path` order
        // (PathBuf component ordering on Windows can differ around `-`/`_`/nested paths).
        let ids_in_path_order = docs.windows(2).all(|w| {
            let a = w[0].as_ref().map(|d| d.rel_path.as_str()).unwrap_or("");
            let b = w[1].as_ref().map(|d| d.rel_path.as_str()).unwrap_or("");
            a <= b
        });
        if !ids_in_path_order {
            sorted_doc_ids.sort_by(|&a, &b| {
                let da = docs[a as usize].as_ref().unwrap();
                let db = docs[b as usize].as_ref().unwrap();
                da.rel_path.cmp(&db.rel_path)
            });
        }

        check_cancel(cancel).map_err(&fail_cancel)?;
        let persist_job = if !budget_exceeded {
            cache_path.and_then(|cp| {
                let qualifies = cache_cfg.explicit || docs.len() >= INDEX_CACHE_AUTO_MIN_DOCS;
                if !qualifies {
                    return None;
                }
                let exact_reuse = cached_snap.as_ref().is_some_and(|c| {
                    !policies_changed_offline
                        && c.docs.len() == docs.len()
                        && cache_hit_count.load(Ordering::Relaxed) == docs.len()
                });
                if exact_reuse {
                    return None;
                }
                Some(PersistJob {
                    cache_path: cp,
                    root_key: root_key.clone(),
                    root_enc_hint: root_enc_hint.clone(),
                    store_default_enc: store_default_enc.clone(),
                    prefer_legacy,
                    max_mem_bytes,
                    policy_files: policy_files.clone(),
                    docs: docs.iter().filter_map(|d| d.as_ref().map(Arc::clone)).collect(),
                })
            })
        } else {
            None
        };

        Ok((
            Self {
                root: root.to_path_buf(),
                root_key,
                docs,
                sorted_doc_ids,
                ids_in_path_order,
                free_ids: Vec::new(),
                path_to_id,
                large_files,
                large_cache: Arc::new(RwLock::new(LargeFileCache::default())),
                policy_files,
                trigrams,
                symbols,
                dirty_ids: HashSet::new(),
                reachable_scopes: Mutex::new(HashMap::new()),
                mem_bytes,
                max_mem_bytes,
                budget_exceeded,
                watcher,
                warm_tx,
                root_enc_hint,
                store_default_enc,
                prefer_legacy,
                has_nested_config,
            },
            persist_job,
        ))
    }

    /// Use the same parent rules and directory reachability as the full walk.
    fn is_excluded(&self, canon: &Path) -> bool {
        !search_walk_reaches(&self.root, canon)
    }

    /// Remove an indexed document, reclaiming its exact `mem_bytes` and pruning stale trigram/symbol postings.
    fn tombstone_doc(&mut self, doc_id: u32) {
        let Some(old) = self.docs.get_mut(doc_id as usize).and_then(Option::take) else {
            return;
        };
        self.path_to_id.remove(&normalize_path_key(&old.abs_path));
        self.free_ids.push(doc_id);
        let old_tris = extract_doc_trigrams(&old.text);
        let est_old = old.text.len() + old.line_starts.len() * 8 + old_tris.len() * 4;
        self.mem_bytes = self.mem_bytes.saturating_sub(est_old);
        for tri in old_tris {
            self.trigrams.remove(tri, doc_id);
        }
        if !old.symbols.is_empty() {
            for sym in &old.symbols {
                if let Some(list) = self.symbols.get_mut(&sym.name) {
                    list.retain(|(id, _, _)| *id != doc_id);
                    if list.is_empty() {
                        self.symbols.remove(&sym.name);
                    }
                }
            }
        }
    }

    /// Re-index or remove a single path from live disk bytes (used for watcher events & internal mutations).
    /// Directories are walked so a tree moved into the root is indexed as a whole.
    fn upsert_or_remove_path(&mut self, abs_path: &Path, store: Option<&CharsetStore>) {
        let canon = canonical_lock_path(abs_path);
        let key = normalize_path_key(&canon);
        if !path_key_within(&key, &self.root_key) {
            return;
        }
        if canon.is_dir() {
            self.reachable_scopes.lock().clear();
            if self.is_excluded(&canon) {
                return;
            }
            let mut saw_policy = false;
            for entry in WalkBuilder::new(&canon)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .build()
                .flatten()
            {
                if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    let ep = entry.into_path();
                    if is_policy_file_path(&ep) {
                        saw_policy = true;
                        if matches!(
                            ep.file_name().and_then(|n| n.to_str()),
                            Some(".enpin.json" | ".pi-charset.json")
                        ) {
                            self.has_nested_config = true;
                        }
                    }
                    self.upsert_or_remove_path(&ep, store);
                }
            }
            if saw_policy {
                if let Some(s) = store {
                    s.invalidate_config_cache();
                }
                self.watcher.dirty.need_rescan.store(true, Ordering::Release);
            }
            return;
        }
        if is_policy_file_path(&canon) {
            if matches!(
                canon.file_name().and_then(|n| n.to_str()),
                Some(".enpin.json" | ".pi-charset.json")
            ) {
                self.has_nested_config = true;
            }
            if let Some(s) = store {
                s.invalidate_config_cache();
            }
            self.watcher.dirty.need_rescan.store(true, Ordering::Release);
        }
        if canon.is_file()
            && !self.path_to_id.contains_key(&key)
            && !self.large_files.contains_key(&key)
            && self.is_excluded(&canon)
        {
            return;
        }
        match fs::metadata(&canon) {
            Ok(meta) if meta.is_file() => {
                // Evict any cached large-file snapshot before updating or re-indexing.
                self.large_cache.write().remove_key(&key);
                if meta.len() > MAX_INDEX_FILE_BYTES {
                    self.large_files.insert(key.clone(), canon);
                    if let Some(&id) = self.path_to_id.get(&key) {
                        self.tombstone_doc(id);
                    }
                    return;
                }
                self.large_files.remove(&key);
                let pref = if self.has_nested_config {
                    store
                        .map(|s| s.config_hint_for_file(&canon))
                        .unwrap_or_else(|| self.root_enc_hint.clone())
                } else {
                    self.root_enc_hint.clone()
                };
                match IndexedDoc::from_disk(&self.root, canon, pref, Some(MAX_INDEX_FILE_BYTES), false) {
                    Some(fresh) => {
                        let tris = extract_doc_trigrams(&fresh.text);
                        let est_mem = fresh.text.len() + fresh.line_starts.len() * 8 + tris.len() * 4;
                        if let Some(&doc_id) = self.path_to_id.get(&key) {
                            self.tombstone_doc(doc_id);
                        }
                        if self.budget_exceeded || self.mem_bytes + est_mem > self.max_mem_bytes {
                            self.budget_exceeded = true;
                            return;
                        }
                        let doc_id = self.free_ids.pop().unwrap_or_else(|| {
                            let id = self.docs.len() as u32;
                            self.docs.push(None);
                            id
                        });
                        for tri in tris {
                            self.trigrams.add(tri, doc_id);
                        }
                        for sym in &fresh.symbols {
                            self.symbols
                                .entry(sym.name.clone())
                                .or_default()
                                .push((doc_id, sym.start_line, sym.end_line));
                        }
                        self.path_to_id.insert(key, doc_id);
                        self.mem_bytes += est_mem;
                        self.docs[doc_id as usize] = Some(Arc::new(fresh));
                    }
                    None => {
                        if let Some(&id) = self.path_to_id.get(&key) {
                            self.tombstone_doc(id);
                        }
                    }
                }
            }
            _ => {
                // Deleted file OR deleted/moved-out directory: tombstone the exact key AND any indexed
                // documents or tracked large files whose path lived under `canon` (case-aware on Windows).
                self.large_files.remove(&key);
                self.large_cache.write().remove_subtree(&key);
                if let Some(&id) = self.path_to_id.get(&key) {
                    self.tombstone_doc(id);
                }
                let subtree_ids: Vec<u32> = self
                    .docs
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, slot)| {
                        slot.as_ref()
                            .filter(|d| path_key_within(&normalize_path_key(&d.abs_path), &key))
                            .map(|_| idx as u32)
                    })
                    .collect();
                let had_subtree = !subtree_ids.is_empty();
                for id in subtree_ids {
                    self.tombstone_doc(id);
                }
                let had_large_subtree = self
                    .large_files
                    .keys()
                    .any(|lk| path_key_within(lk, &key));
                self.large_files.retain(|lk, _| !path_key_within(lk, &key));
                if had_subtree || had_large_subtree {
                    self.reachable_scopes.lock().clear();
                }
                // If a removed/moved-out directory contained a tracked policy file (`.enpin.json`/`.gitignore`),
                // schedule a full rescan so ignore/encoding rules refresh immediately.
                let removed_policy = self.policy_files.keys().any(|rel| {
                    let abs_pf = self.root.join(rel);
                    path_key_within(&normalize_path_key(&abs_pf), &key)
                });
                if removed_policy {
                    if let Some(s) = store {
                        s.invalidate_config_cache();
                    }
                    self.watcher.dirty.need_rescan.store(true, Ordering::Release);
                }
            }
        }
    }

    /// Reconcile index against OS watcher events (sub-microsecond when nothing changed; incremental on
    /// dirty paths; full stat-reconcile on `need_rescan` overflow or inactive watcher). Returns
    /// `NeedsRebuild` instead of invoking `RootIndex::build` while the write lock is held.
    fn reconcile(
        &mut self,
        store: Option<&CharsetStore>,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Result<ReconcileOutcome, String> {
        check_cancel(cancel)?;
        // Fast in-memory check whether store runtime defaults changed (0 syscalls!).
        let cur_default = store.and_then(|s| s.default_encoding.clone());
        let cur_pref = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(self.prefer_legacy);
        if cur_default != self.store_default_enc || cur_pref != self.prefer_legacy {
            return Ok(ReconcileOutcome::NeedsRebuild);
        }

        let unwatched_dirty = self.watcher.unwatched_policy_changed();
        let need_full = !self.watcher.active
            || self.watcher.dirty.need_rescan.swap(false, Ordering::AcqRel)
            || unwatched_dirty;
        if need_full {
            self.reachable_scopes.lock().clear();
            self.watcher.refresh_unwatched_stamps();
            if let Some(s) = store {
                s.invalidate_config_cache();
            }
            let cur_hint = store.map(|s| s.config_hint_for_dir(&self.root)).unwrap_or_default();
            if cur_hint != self.root_enc_hint || self.budget_exceeded {
                self.watcher.dirty.need_rescan.store(true, Ordering::Release);
                return Ok(ReconcileOutcome::NeedsRebuild);
            }
        }
        let dirty: Vec<PathBuf> = {
            let mut set = self.watcher.dirty.dirty_paths.lock();
            if set.is_empty() {
                Vec::new()
            } else {
                set.drain().collect()
            }
        };

        if need_full {
            // Re-walk directory to discover added/deleted/modified files cleanly.
            let mut live_keys: HashSet<String> = HashSet::new();
            let mut to_reload: Vec<PathBuf> = Vec::new();
            let mut new_large: HashMap<String, PathBuf> = HashMap::new();
            let mut new_policies: HashMap<String, FileStamp> = HashMap::new();
            let mut saw_nested_config = store.map(|s| s.has_overrides_for_dir(&self.root)).unwrap_or(false);

            for entry in WalkBuilder::new(&self.root)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .build()
                .flatten()
            {
                if let Err(err) = check_cancel(cancel) {
                    self.watcher.dirty.need_rescan.store(true, Ordering::Release);
                    return Err(err);
                }
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                if matches!(entry.file_name().to_str(), Some(".enpin.json" | ".pi-charset.json")) {
                    saw_nested_config = true;
                }
                let is_symlink = entry.path_is_symlink();
                let walked_meta = if is_symlink { None } else { entry.metadata().ok() };
                let p = entry.into_path();
                let key = normalize_path_key(&p);
                let Some(stamp) = walked_meta
                    .as_ref()
                    .map(FileStamp::from_meta)
                    .or_else(|| live_file_stamp(&p))
                else {
                    continue;
                };
                if is_policy_file_path(&p) {
                    new_policies.insert(root_relative_path(&p, &self.root), stamp);
                }
                live_keys.insert(key.clone());
                if stamp.size > MAX_INDEX_FILE_BYTES {
                    if let Some(&id) = self.path_to_id.get(&key) {
                        self.tombstone_doc(id);
                    }
                    new_large.insert(key, p);
                    continue;
                }
                // A changed .enpin.json in any ancestor alters the decode hint: such files re-decode
                // even though their bytes and mtime did not change.
                let cur_hint = store.map(|s| s.config_hint_for_file(&p)).unwrap_or_default();
                let up_to_date = self
                    .path_to_id
                    .get(&key)
                    .and_then(|&id| self.docs.get(id as usize))
                    .and_then(|d| d.as_ref())
                    .map(|doc| !doc.dirty && doc.stamp == stamp && cur_hint == doc.enc_hint)
                    .unwrap_or(false);
                if !up_to_date {
                    to_reload.push(p);
                }
            }
            self.has_nested_config = saw_nested_config;
            self.policy_files = new_policies;
            self.large_files = new_large;
            self.large_cache.write().retain_live(&self.large_files, store);
            // Tombstone deleted docs (reclaiming mem_bytes and pruning stale trigram postings)
            let dead_ids: Vec<u32> = self
                .path_to_id
                .iter()
                .filter(|(k, _)| !live_keys.contains(*k))
                .map(|(_, &id)| id)
                .collect();
            for id in dead_ids {
                self.tombstone_doc(id);
            }
            for p in to_reload {
                if let Err(err) = check_cancel(cancel) {
                    self.watcher.dirty.need_rescan.store(true, Ordering::Release);
                    return Err(err);
                }
                self.upsert_or_remove_path(&p, store);
            }
            self.dirty_ids.clear();
            self.rebuild_sorted_ids();
            check_cancel(cancel)?;
            return Ok(ReconcileOutcome::Ready);
        }

        // Fast incremental path: process only watcher-reported dirty paths + internal dirty_ids!
        let mut mutated = false;
        for p in dirty {
            if let Err(err) = check_cancel(cancel) {
                self.watcher.dirty.need_rescan.store(true, Ordering::Release);
                return Err(err);
            }
            mutated = true;
            self.upsert_or_remove_path(&p, store);
        }
        if !self.dirty_ids.is_empty() {
            mutated = true;
            let ids: Vec<u32> = self.dirty_ids.drain().collect();
            for id in ids {
                if let Some(abs) = self
                    .docs
                    .get(id as usize)
                    .and_then(|d| d.as_ref())
                    .map(|d| d.abs_path.clone())
                {
                    self.upsert_or_remove_path(&abs, store);
                }
            }
        }
        if mutated {
            self.rebuild_sorted_ids();
        }
        // If processing dirty paths discovered a newly moved-in or removed policy file, run the full
        // rescan inside the same reconcile call so the very first query sees the new rules.
        if self.watcher.dirty.need_rescan.load(Ordering::Acquire) {
            return self.reconcile(store, cancel);
        }
        check_cancel(cancel)?;
        Ok(ReconcileOutcome::Ready)
    }

    /// Cheap read-only check whether this index requires a write lock to reconcile before querying.
    fn needs_write_reconcile(&self, store: Option<&CharsetStore>) -> bool {
        if !self.watcher.active || self.watcher.dirty.need_rescan.load(Ordering::Acquire) {
            return true;
        }
        if !self.dirty_ids.is_empty() || !self.watcher.dirty.dirty_paths.lock().is_empty() {
            return true;
        }
        if self.watcher.unwatched_policy_changed() {
            return true;
        }
        let cur_default = store.and_then(|s| s.default_encoding.as_deref());
        let cur_pref = store.map(|s| s.prefer_legacy_over_utf8).unwrap_or(self.prefer_legacy);
        cur_default != self.store_default_enc.as_deref() || cur_pref != self.prefer_legacy
    }

    fn ensure_fresh(&mut self, doc_id: u32, store: Option<&CharsetStore>) -> Option<&Arc<IndexedDoc>> {
        let idx = doc_id as usize;
        let need_reload = !doc_is_current(self.docs.get(idx)?.as_ref()?);
        if need_reload {
            let abs = self.docs[idx].as_ref()?.abs_path.clone();
            self.upsert_or_remove_path(&abs, store);
            self.rebuild_sorted_ids();
        }
        self.docs[idx].as_ref()
    }

    /// Refresh a previously snapshotted document by path key (immune to concurrent `doc_id` slot reuse).
    fn refresh_stale_doc(&mut self, prev: &IndexedDoc, store: Option<&CharsetStore>) -> Option<Arc<IndexedDoc>> {
        let key = normalize_path_key(&prev.abs_path);
        self.upsert_or_remove_path(&prev.abs_path, store);
        self.rebuild_sorted_ids();
        self.path_to_id
            .get(&key)
            .and_then(|&id| self.docs.get(id as usize))
            .and_then(|d| d.as_ref())
            .cloned()
    }

    /// Sorted document IDs that may contain any of the literal `branches` (conservative; the real matcher
    /// runs on every candidate). `None` when a branch is too short to filter (< 3 bytes).
    fn candidate_ids_for_branches(&self, branches: &[String]) -> Option<Vec<u32>> {
        // Intersect one branch's posting lists smallest-first; `None` marks an unfilterable branch.
        let branch_ids = |b: &str, scratch: &mut Vec<u32>| -> Option<Vec<u32>> {
            let tris = query_trigrams(b);
            if tris.is_empty() {
                return None;
            }
            let mut lists: Vec<&[u32]> = Vec::with_capacity(tris.len());
            for tri in tris {
                match self.trigrams.get(tri) {
                    Some(list) if !list.is_empty() => lists.push(list),
                    // A trigram absent from the index cannot occur in any indexed document.
                    _ => return Some(Vec::new()),
                }
            }
            lists.sort_by_key(|l| l.len());
            let mut cur = lists[0].to_vec();
            for next in &lists[1..] {
                intersect_sorted_into(&cur, next, scratch);
                std::mem::swap(&mut cur, scratch);
                if cur.is_empty() {
                    break;
                }
            }
            Some(cur)
        };
        let mut scratch: Vec<u32> = Vec::new();
        let first = branch_ids(&branches[0], &mut scratch)?;
        if branches.len() == 1 {
            // A single intersection is already sorted; skip the union set and the re-sort.
            return Some(first);
        }
        let mut union_set: HashSet<u32> = first.into_iter().collect();
        for b in &branches[1..] {
            union_set.extend(branch_ids(b, &mut scratch)?);
        }
        let mut out: Vec<u32> = union_set.into_iter().collect();
        out.sort_unstable();
        Some(out)
    }
}

struct RootEntry {
    index: Arc<RwLock<RootIndex>>,
    /// Lock-free dirty state shared with `LiveWatcher`, allowing `invalidate_path` to record
    /// mutations immediately without acquiring `index.read()` or blocking on `reconcile`.
    dirty: Arc<DirtyState>,
    last_used: AtomicU64,
    mem_bytes: AtomicUsize,
}

/// Multi-root bounded search & symbol index engine shared across all concurrent MCP calls.
pub struct SearchEngine {
    roots: RwLock<HashMap<String, Arc<RootEntry>>>,
    /// Per-root single-flight gates so concurrent builds for the same root coalesce without
    /// holding a global mutex across `RootIndex::build`, while distinct roots build concurrently.
    in_flight_builds: Mutex<HashMap<String, Arc<(Mutex<bool>, Condvar)>>>,
    access_seq: AtomicU64,
    max_index_mem_bytes: usize,
    scan_threads: usize,
    parallel_scan_gate: Mutex<()>,
    warm_tx: Mutex<Option<std::sync::mpsc::SyncSender<PathBuf>>>,
    index_cache: IndexCacheConfig,
    pending_saves: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl Default for SearchEngine {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_INDEX_MEM_BYTES, default_scan_threads())
    }
}

impl SearchEngine {
    pub fn new(max_index_mem_bytes: usize, scan_threads: usize) -> Self {
        Self {
            roots: RwLock::new(HashMap::new()),
            in_flight_builds: Mutex::new(HashMap::new()),
            access_seq: AtomicU64::new(1),
            max_index_mem_bytes,
            scan_threads: scan_threads.clamp(1, 32),
            parallel_scan_gate: Mutex::new(()),
            warm_tx: Mutex::new(None),
            index_cache: IndexCacheConfig::from_env(),
            pending_saves: Mutex::new(Vec::new()),
        }
    }

    /// Override the persistent on-disk index cache directory (`None` disables on-disk caching).
    pub fn with_index_cache_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.index_cache = IndexCacheConfig {
            explicit: dir.is_some(),
            dir,
        };
        self
    }

    /// Wait for any in-flight background persistent index cache writes to finish.
    pub fn flush_index_cache(&self) {
        let handles: Vec<_> = self.pending_saves.lock().drain(..).collect();
        for h in handles {
            let _ = h.join();
        }
    }

    fn schedule_persist(&self, job: Option<PersistJob>) {
        let Some(job) = job else { return };
        let mut guard = self.pending_saves.lock();
        guard.retain(|h| !h.is_finished());
        if guard.len() >= 4 {
            return;
        }
        if let Ok(handle) = std::thread::Builder::new()
            .name("enpin-idx-cache".into())
            .spawn(move || write_persistent_index(job))
        {
            guard.push(handle);
        }
    }

    /// Attach a debounced background warm-prefetch worker (bounded 64-path queue) that refreshes
    /// cached `CharsetStore` snapshots when the OS watcher detects external edits.
    pub fn enable_warm_prefetch(&self, callback: Arc<dyn Fn(&Path) + Send + Sync>) {
        let mut guard = self.warm_tx.lock();
        if guard.is_some() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::sync_channel::<PathBuf>(64);
        *guard = Some(tx);
        drop(guard);
        let _ = std::thread::Builder::new()
            .name("enpin-warm-prefetch".into())
            .spawn(move || {
                while let Ok(first) = rx.recv() {
                    // Coalesce bursty filesystem events over a short 15ms debounce window.
                    std::thread::sleep(std::time::Duration::from_millis(15));
                    let mut batch = HashSet::new();
                    batch.insert(first);
                    while let Ok(next) = rx.try_recv() {
                        if batch.len() < 32 {
                            batch.insert(next);
                        }
                    }
                    for path in batch {
                        callback(&path);
                    }
                }
            });
    }

    pub fn invalidate_path(&self, abs_path: &Path) {
        let entries: Vec<Arc<RootEntry>> = self.roots.read().values().cloned().collect();
        for entry in entries {
            entry.dirty.mark_dirty(abs_path);
        }
    }

    pub fn clear(&self) {
        self.roots.write().clear();
    }

    fn touch_entry(&self, entry: &RootEntry) {
        let seq = self.access_seq.fetch_add(1, Ordering::Relaxed);
        entry.last_used.store(seq, Ordering::Relaxed);
    }

    fn reconcile_entry(
        &self,
        entry: &RootEntry,
        store: Option<&CharsetStore>,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Result<(), String> {
        let outcome = {
            let mut idx = entry.index.write();
            let out = idx.reconcile(store, cancel)?;
            entry.mem_bytes.store(idx.total_mem_bytes(), Ordering::Relaxed);
            out
        };
        if matches!(outcome, ReconcileOutcome::NeedsRebuild) {
            let (root, warm_tx) = {
                let idx = entry.index.read();
                (idx.root.clone(), idx.warm_tx.clone())
            };
            // Build completely outside `entry.index.write()` so concurrent readers/writers never
            // stall or deadlock across parallel build work.
            let (rebuilt, persist_job) = RootIndex::build(
                &root,
                self.max_index_mem_bytes,
                self.scan_threads,
                store,
                cancel,
                Arc::clone(&entry.dirty),
                warm_tx,
                &self.index_cache,
            )?;
            self.schedule_persist(persist_job);
            let mut idx = entry.index.write();
            *idx = rebuilt;
            entry.mem_bytes.store(idx.total_mem_bytes(), Ordering::Relaxed);
        }
        Ok(())
    }

    fn get_or_build_root(
        &self,
        root: &Path,
        store: Option<&CharsetStore>,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Result<Arc<RootEntry>, String> {
        check_cancel(cancel)?;
        if let Some(existing) = self.roots.read().get(&normalize_path_key(root)) {
            self.touch_entry(existing);
            return Ok(Arc::clone(existing));
        }
        let canon = canonical_lock_path(root);
        let key = normalize_path_key(&canon);
        loop {
            check_cancel(cancel)?;
            if let Some(existing) = self.roots.read().get(&key) {
                self.touch_entry(existing);
                return Ok(Arc::clone(existing));
            }
            let wait_pair = {
                let mut inflight = self.in_flight_builds.lock();
                if let Some(existing) = self.roots.read().get(&key) {
                    self.touch_entry(existing);
                    return Ok(Arc::clone(existing));
                }
                if let Some(pair) = inflight.get(&key) {
                    Some(Arc::clone(pair))
                } else {
                    inflight.insert(key.clone(), Arc::new((Mutex::new(false), Condvar::new())));
                    None
                }
            };
            if let Some(pair) = wait_pair {
                let (lock, cv) = &*pair;
                let mut done = lock.lock();
                while !*done {
                    check_cancel(cancel)?;
                    cv.wait_for(&mut done, Duration::from_millis(10));
                }
                continue;
            }
            // This thread owns the single-flight slot for `key`; always release & notify on exit.
            struct FlightGuard<'a> {
                map: &'a Mutex<HashMap<String, Arc<(Mutex<bool>, Condvar)>>>,
                key: String,
            }
            impl Drop for FlightGuard<'_> {
                fn drop(&mut self) {
                    if let Some(pair) = self.map.lock().remove(&self.key) {
                        let (lock, cv) = &*pair;
                        *lock.lock() = true;
                        cv.notify_all();
                    }
                }
            }
            let _guard = FlightGuard {
                map: &self.in_flight_builds,
                key: key.clone(),
            };
            let warm_tx = self.warm_tx.lock().clone();
            let dirty = Arc::new(DirtyState::new(key.clone()));
            let (built_idx, persist_job) = RootIndex::build(
                &canon,
                self.max_index_mem_bytes,
                self.scan_threads,
                store,
                cancel,
                Arc::clone(&dirty),
                warm_tx,
                &self.index_cache,
            )?;
            self.schedule_persist(persist_job);
            let built_mem = built_idx.total_mem_bytes();
            let entry = Arc::new(RootEntry {
                index: Arc::new(RwLock::new(built_idx)),
                dirty,
                last_used: AtomicU64::new(self.access_seq.fetch_add(1, Ordering::Relaxed)),
                mem_bytes: AtomicUsize::new(built_mem),
            });
            let mut map = self.roots.write();
            map.remove(&key);
            let mut total_mem: usize = map.values().map(|e| e.mem_bytes.load(Ordering::Relaxed)).sum();
            while map.len() >= MAX_INDEX_ROOTS
                || (!map.is_empty() && total_mem + built_mem > self.max_index_mem_bytes)
            {
                let Some(victim_key) = map
                    .iter()
                    .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                if let Some(removed) = map.remove(&victim_key) {
                    total_mem = total_mem.saturating_sub(removed.mem_bytes.load(Ordering::Relaxed));
                }
            }
            map.insert(key, Arc::clone(&entry));
            return Ok(entry);
        }
    }

    fn resolve_scope_index(
        &self,
        default_root: &Path,
        target: &Path,
        store: Option<&CharsetStore>,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Result<(PathBuf, PathBuf, Arc<RootEntry>), String> {
        if target == default_root {
            let entry = self.get_or_build_root(target, store, cancel)?;
            let ws = entry.index.read().root.clone();
            return Ok((ws.clone(), ws, entry));
        }
        let target_canon = canonical_lock_path(target);
        let ws_canon = canonical_lock_path(default_root);
        let target_key = normalize_path_key(&target_canon);
        let ws_key = normalize_path_key(&ws_canon);
        if target_key != ws_key
            && path_key_within(&target_key, &ws_key)
            && (ws_canon.join(".git").exists()
                || ws_canon.join(".enpin.json").is_file()
                || ws_canon.join(".pi-charset.json").is_file())
        {
            let ws_entry = self.get_or_build_root(&ws_canon, store, cancel)?;
            let needs_rec = ws_entry.index.read().needs_write_reconcile(store);
            if needs_rec {
                self.reconcile_entry(&ws_entry, store, cancel)?;
            }
            if ws_entry.index.read().is_scope_reachable(&target_canon) {
                let ws = ws_entry.index.read().root.clone();
                return Ok((target_canon, ws, ws_entry));
            }
        }
        let entry = self.get_or_build_root(&target_canon, store, cancel)?;
        let ws = entry.index.read().root.clone();
        Ok((ws.clone(), ws, entry))
    }

    /// Instant workspace-wide symbol lookup using the watcher-validated symbol index.
    pub fn lookup_symbol(&self, root: &Path, symbol_name: &str) -> Vec<(PathBuf, usize, usize)> {
        let Ok(entry) = self.get_or_build_root(root, None, &None) else {
            return Vec::new();
        };
        if self.reconcile_entry(&entry, None, &None).is_err() {
            return Vec::new();
        }
        let mut idx = entry.index.write();
        let raw_hits = match idx.symbols.get(symbol_name) {
            Some(v) => v.clone(),
            None => return Vec::new(),
        };
        let mut out = Vec::new();
        for (doc_id, _s, _e) in raw_hits {
            if let Some(doc) = idx.ensure_fresh(doc_id, None) {
                for sym in &doc.symbols {
                    if sym.name == symbol_name {
                        out.push((doc.abs_path.clone(), sym.start_line, sym.end_line));
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        out
    }

    /// Execute strict multi-encoding search using optional `store` for encoding policy parity.
    pub fn search(&self, default_root: &Path, query: &SearchQuery) -> Result<SearchOutput, String> {
        self.search_with_store(default_root, query, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_ordered_trigram_pass(
        &self,
        indexed_docs: Vec<Arc<IndexedDoc>>,
        large_entries: &[(String, PathBuf, String)],
        large_cache: &RwLock<LargeFileCache>,
        large_cap: usize,
        indexed_validated: bool,
        large_trusted: bool,
        target: &Path,
        workspace: &Path,
        query: &SearchQuery,
        compiled_glob: Option<&CompiledGlob>,
        filter_branches: Option<&[String]>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
    ) -> Result<Option<OrderedScan>, String> {
        let mut scan = OrderedScan::new();
        let mut di = 0usize;
        let mut li = 0usize;
        let mut stat_verified_until = 0usize;
        let parallel = self.scan_threads > 1;

        while di < indexed_docs.len() || li < large_entries.len() {
            if cancelled(&query.cancel) {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }
            if !query.files_only && scan.total_hits >= limit {
                scan.hit_limit_early = true;
                break;
            }
            let take_indexed = match (indexed_docs.get(di), large_entries.get(li)) {
                (Some(doc), Some((_, _, lrel))) => doc.rel_path.as_str() <= lrel.as_str(),
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (None, None) => break,
            };
            if take_indexed {
                if !indexed_validated && di >= stat_verified_until {
                    let end = (di + PARALLEL_STAT_THRESHOLD).min(indexed_docs.len());
                    if docs_are_current(&indexed_docs[di..end], parallel)
                        .into_iter()
                        .any(|fresh| !fresh)
                    {
                        return Ok(None);
                    }
                    stat_verified_until = end;
                }
                let doc = Arc::clone(&indexed_docs[di]);
                di += 1;
                if !scan.scan_indexed(
                    doc,
                    target,
                    workspace,
                    query,
                    compiled_glob,
                    finder,
                    regex,
                    limit,
                ) {
                    break;
                }
            } else {
                let (lkey, lpath, _) = &large_entries[li];
                li += 1;
                if !scan.scan_large(
                    lkey,
                    lpath,
                    large_cache,
                    large_cap,
                    large_trusted,
                    true,
                    target,
                    workspace,
                    query,
                    compiled_glob,
                    filter_branches,
                    prefilter,
                    finder,
                    regex,
                    store,
                    limit,
                ) {
                    break;
                }
            }
        }
        Ok(Some(scan))
    }

    #[allow(clippy::too_many_arguments)]
    fn run_ordered_wave_regex_pass(
        &self,
        mut scan: OrderedScan,
        indexed_docs: Vec<Arc<IndexedDoc>>,
        large_entries: &[(String, PathBuf, String)],
        large_start: usize,
        large_cache: &RwLock<LargeFileCache>,
        large_cap: usize,
        indexed_validated: bool,
        large_trusted: bool,
        target: &Path,
        workspace: &Path,
        query: &SearchQuery,
        compiled_glob: Option<&CompiledGlob>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
    ) -> Result<Option<OrderedScan>, String> {
        let parallel = self.scan_threads > 1;
        let per_file_cap = if query.files_only { None } else { Some(limit) };
        let mut di = 0usize;
        let mut li = large_start;
        let mut wave_size = 32usize;

        while di < indexed_docs.len() || li < large_entries.len() {
            if cancelled(&query.cancel) {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }
            if (!query.files_only && scan.total_hits >= limit)
                || (query.files_only && scan.matched_docs.len() > limit)
            {
                scan.hit_limit_early = true;
                break;
            }
            let next_large_rel = large_entries.get(li).map(|(_, _, r)| r.as_str());
            if di < indexed_docs.len()
                && next_large_rel.is_none_or(|lr| indexed_docs[di].rel_path.as_str() <= lr)
            {
                // Collect an ordered batch of indexed docs that sort before the next large file.
                let mut end = di;
                while end < indexed_docs.len() && (end - di) < wave_size {
                    if next_large_rel.is_some_and(|lr| indexed_docs[end].rel_path.as_str() > lr) {
                        break;
                    }
                    end += 1;
                }
                let batch = &indexed_docs[di..end];
                di = end;
                if !indexed_validated
                    && docs_are_current(batch, parallel).into_iter().any(|fresh| !fresh)
                {
                    return Ok(None);
                }
                if parallel && batch.len() >= 8 {
                    let wave_hits: Vec<(bool, Vec<usize>, bool)> = search_rayon_pool().install(|| {
                        batch
                            .par_iter()
                            .map(|doc| {
                                if cancelled(&query.cancel) {
                                    return (false, Vec::new(), false);
                                }
                                let (lines, more) = collect_search_preview(doc, finder, regex, per_file_cap);
                                (true, lines, more)
                            })
                            .collect()
                    });
                    if cancelled(&query.cancel) {
                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                    }
                    for (doc, (ran, lines, more)) in batch.iter().zip(wave_hits) {
                        if !ran {
                            continue;
                        }
                        if !query.files_only && scan.total_hits >= limit {
                            scan.hit_limit_early = true;
                            break;
                        }
                        scan.checked += 1;
                        if !lines.is_empty() {
                            if query.files_only && scan.matched_docs.len() >= limit {
                                scan.hit_limit_early = true;
                                break;
                            }
                            if more {
                                scan.hit_limit_early = true;
                            }
                            let scoped = match doc.relative_to(target, workspace) {
                                Some(std::borrow::Cow::Owned(s)) => Some(s),
                                Some(std::borrow::Cow::Borrowed(_)) => None,
                                None => continue,
                            };
                            let take_lines = if query.files_only {
                                lines
                            } else {
                                let rem = limit - scan.total_hits;
                                if lines.len() > rem {
                                    scan.hit_limit_early = true;
                                    lines.into_iter().take(rem).collect()
                                } else {
                                    lines
                                }
                            };
                            scan.total_hits += take_lines.len();
                            scan.matched_docs.push((Arc::clone(doc), scoped, take_lines));
                        }
                    }
                } else {
                    for doc in batch {
                        if cancelled(&query.cancel) {
                            return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                        }
                        if !scan.scan_indexed(
                            Arc::clone(doc),
                            target,
                            workspace,
                            query,
                            compiled_glob,
                            finder,
                            regex,
                            limit,
                        ) {
                            break;
                        }
                    }
                }
                wave_size = (wave_size * 2).min(128);
            } else {
                let (lkey, lpath, _) = &large_entries[li];
                li += 1;
                if !scan.scan_large(
                    lkey,
                    lpath,
                    large_cache,
                    large_cap,
                    large_trusted,
                    false,
                    target,
                    workspace,
                    query,
                    compiled_glob,
                    None,
                    prefilter,
                    finder,
                    regex,
                    store,
                    limit,
                ) {
                    break;
                }
            }
        }
        Ok(Some(scan))
    }

    pub fn search_with_store(
        &self,
        default_root: &Path,
        query: &SearchQuery,
        store: Option<&CharsetStore>,
    ) -> Result<SearchOutput, String> {
        let t0 = Instant::now();
        check_cancel(&query.cancel)?;
        let target = match &query.path {
            Some(p) if p.is_absolute() => p.clone(),
            Some(p) => default_root.join(p),
            None => default_root.to_path_buf(),
        };
        let meta = fs::metadata(&target)
            .map_err(|e| format!("[NOT_FOUND; not_applied] Search path not found {}: {e}", target.display()))?;
        let limit = query.limit.unwrap_or(DEFAULT_LIMIT).max(1);
        let compiled_glob = CompiledGlob::compile(query.glob.as_deref());

        // Compile matchers once
        let branches = extract_literal_branches(&query.pattern, query.literal);
        let single_literal_case_sensitive = if !query.ignore_case {
            branches.as_ref().and_then(|b| if b.len() == 1 { Some(b[0].as_str()) } else { None })
        } else {
            None
        };
        let finder = single_literal_case_sensitive.map(|s| memmem::Finder::new(s.as_bytes()));
        let regex = if finder.is_none() {
            let pat = if query.literal {
                regex::escape(&query.pattern)
            } else {
                query.pattern.clone()
            };
            Some(
                RegexBuilder::new(&pat)
                    .case_insensitive(query.ignore_case)
                    .multi_line(true)
                    .build()
                    .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid search pattern: {e}"))?,
            )
        } else {
            None
        };
        // Fold variants keep the byte prefilter and the trigram candidate set conservative under ignoreCase.
        let prefilter_branches_owned = if branches.is_none() && !query.literal {
            extract_required_regex_literals(&query.pattern)
        } else {
            None
        };
        let effective_branches = branches.as_deref().or(prefilter_branches_owned.as_deref());
        let filter_branches = effective_branches.and_then(|b| icase_branch_variants(b, query.ignore_case));
        let prefilter = filter_branches.as_deref().and_then(|b| RawBytePrefilter::build(b, query.ignore_case));

        if let Some(cursor) = &query.page {
            if !meta.is_file() && !query.bypass_index {
                if let Some(res) = self.search_page_indexed(
                    default_root,
                    &target,
                    query,
                    cursor,
                    compiled_glob.as_ref(),
                    effective_branches,
                    filter_branches.as_deref(),
                    prefilter.as_ref(),
                    finder.as_ref(),
                    regex.as_ref(),
                    store,
                    limit.min(100),
                    t0,
                )? {
                    return Ok(res);
                }
            }
            return search_page(
                &target,
                meta.is_file(),
                query,
                cursor,
                compiled_glob.as_ref(),
                prefilter.as_ref(),
                finder.as_ref(),
                regex.as_ref(),
                store,
                limit.min(100),
                t0,
            );
        }

        // Single-file search fast path (supports > 2 MiB files too!)
        if meta.is_file() {
            let pref = store.map(|s| s.config_hint_for_file(&target)).unwrap_or_default();
            let doc = IndexedDoc::from_disk(
                target.parent().unwrap_or(&target),
                target.clone(),
                pref,
                None,
                false,
            )
            .ok_or_else(|| "[BINARY_FILE; not_applied] Target file is binary or unreadable.".to_string())?;
            check_cancel(&query.cancel)?;
            let per_file_cap = if query.files_only { None } else { Some(limit) };
            let (hits, more_in_file) = collect_search_preview(&doc, finder.as_ref(), regex.as_ref(), per_file_cap);
            check_cancel(&query.cancel)?;
            return render_search_output(
                &[(&doc, &doc.rel_path, &hits)],
                query,
                limit,
                finder.as_ref(),
                regex.as_ref(),
                more_in_file,
                SearchStats {
                    mode: "single_file".into(),
                    indexed_files: 1,
                    candidates_checked: 1,
                    total_matches: 0,
                    elapsed_us: t0.elapsed().as_micros() as u64,
                    index_mem_bytes: 0,
                },
            );
        }

        // Cold / no-index SIMD-prefiltered live disk scan
        if query.bypass_index {
            return self.parallel_cold_scan(
                &target,
                query,
                compiled_glob.as_ref(),
                prefilter.as_ref(),
                finder.as_ref(),
                regex.as_ref(),
                store,
                limit,
                t0,
            );
        }

        let (target, workspace, entry) = self.resolve_scope_index(default_root, &target, store, &query.cancel)?;
        let idx_arc = &entry.index;
        let target_key = normalize_path_key(&target);
        let can_use_trigrams_query =
            !(query.ignore_case && effective_branches.map(|b| b.iter().any(|s| !s.is_ascii())).unwrap_or(false));

        // Read-lock-first fast path: runs BOTH trigram queries and no-literal regex queries in parallel
        // under `RwLock::read()`. When the live OS watcher is armed, settled, and clean, skips all
        // per-candidate `stat` syscalls and verifies `event_generation` after scanning to rule out
        // mid-query races. Always drops `idx_ro` BEFORE any parallel work, stats, or disk I/O!
        {
            let idx_ro = idx_arc.read();
            if !idx_ro.budget_exceeded && !idx_ro.needs_write_reconcile(store) {
                let gen_before = entry.dirty.event_generation.load(Ordering::Acquire);
                let trusted = idx_ro.watcher_is_trusted();
                let large_cache = Arc::clone(&idx_ro.large_cache);
                let large_cap = idx_ro.large_cache_cap();
                let mut large_entries: Vec<(String, PathBuf, String)> = if idx_ro.large_files.is_empty() {
                    Vec::new()
                } else {
                    idx_ro
                        .large_files
                        .iter()
                        .filter(|(k, _)| path_key_within(k, &target_key))
                        .map(|(k, p)| (k.clone(), p.clone(), root_relative_path(p, &workspace)))
                        .collect()
                };
                large_entries.sort_by(|a, b| a.2.cmp(&b.2));
                let indexed_files = idx_ro.docs.len() + large_entries.len();
                let base_mem_bytes = idx_ro.mem_bytes;

                let trigram_cands = if can_use_trigrams_query {
                    filter_branches
                        .as_deref()
                        .and_then(|br| idx_ro.candidate_ids_for_branches(br))
                } else {
                    None
                };

                if let Some(cand_ids) = trigram_cands {
                    if cancelled(&query.cancel) {
                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                    }
                    let mut snapshots: Vec<Arc<IndexedDoc>> = Vec::with_capacity(cand_ids.len());
                    let mut saw_dirty = false;
                    for doc_id in cand_ids {
                        let Some(doc) = idx_ro.docs.get(doc_id as usize).and_then(|d| d.as_ref()) else {
                            continue;
                        };
                        let Some(relative) = doc.relative_to(&target, &workspace) else {
                            continue;
                        };
                        if doc.dirty {
                            saw_dirty = true;
                            break;
                        }
                        if compiled_glob.as_ref().is_some_and(|g| !g.is_match(&relative)) {
                            continue;
                        }
                        snapshots.push(Arc::clone(doc));
                    }
                    let already_sorted = idx_ro.ids_in_path_order;
                    // Release read lock BEFORE any stat, matching, or > 2 MiB disk I/O.
                    drop(idx_ro);

                    if !saw_dirty {
                        if !already_sorted {
                            snapshots.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
                        }
                        if let Some(scan) = self.run_ordered_trigram_pass(
                            snapshots,
                            &large_entries,
                            &large_cache,
                            large_cap,
                            trusted,
                            trusted,
                            &target,
                            &workspace,
                            query,
                            compiled_glob.as_ref(),
                            filter_branches.as_deref(),
                            prefilter.as_ref(),
                            finder.as_ref(),
                            regex.as_ref(),
                            store,
                            limit,
                        )? {
                            if entry.dirty.event_generation.load(Ordering::Acquire) == gen_before
                                && !entry.dirty.need_rescan.load(Ordering::Acquire)
                            {
                                let checked = scan.checked;
                                let total_hits = scan.total_hits;
                                let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
                                entry.mem_bytes.store(final_mem, Ordering::Relaxed);
                                return scan.render(
                                    query,
                                    limit,
                                    finder.as_ref(),
                                    regex.as_ref(),
                                    SearchStats {
                                        mode: "trigram_index".into(),
                                        indexed_files,
                                        candidates_checked: checked,
                                        total_matches: total_hits,
                                        elapsed_us: t0.elapsed().as_micros() as u64,
                                        index_mem_bytes: final_mem,
                                    },
                                );
                            }
                        }
                    }
                } else {
                    // Complex no-literal regex or Unicode ignore_case read-lock fast path!
                    // Wave 0 probes up to 8 in-memory docs directly without cloning all 1k-50k `Arc`s
                    // or touching Rayon; dense regexes finish in sub-millisecond time.
                    if cancelled(&query.cancel) {
                        return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                    }
                    let mut scan = OrderedScan::new();
                    let mut di = 0usize;
                    let mut li = 0usize;
                    let mut wave0_done = false;
                    let mut wave0_probed = 0usize;
                    const WAVE0_BUDGET: usize = 24;

                    if trusted {
                        while wave0_probed < WAVE0_BUDGET
                            && (di < idx_ro.sorted_doc_ids.len() || li < large_entries.len())
                        {
                            if cancelled(&query.cancel) {
                                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                            }
                            if (!query.files_only && scan.total_hits >= limit)
                                || (query.files_only && scan.matched_docs.len() > limit)
                            {
                                scan.hit_limit_early = true;
                                wave0_done = true;
                                break;
                            }
                            let next_doc = idx_ro
                                .sorted_doc_ids
                                .get(di)
                                .and_then(|&id| idx_ro.docs.get(id as usize))
                                .and_then(|d| d.as_ref());
                            let take_indexed = match (next_doc, large_entries.get(li)) {
                                (Some(doc), Some((_, _, lrel))) => doc.rel_path.as_str() <= lrel.as_str(),
                                (Some(_), None) => true,
                                (None, Some(_)) => false,
                                (None, None) => {
                                    wave0_done = true;
                                    break;
                                }
                            };
                            if take_indexed {
                                di += 1;
                                let Some(doc) = next_doc else { continue };
                                if doc.dirty {
                                    break;
                                }
                                let Some(relative) = doc.relative_to(&target, &workspace) else {
                                    continue;
                                };
                                if compiled_glob.as_ref().is_some_and(|g| !g.is_match(&relative)) {
                                    continue;
                                }
                                wave0_probed += 1;
                                if !scan.scan_indexed(
                                    Arc::clone(doc),
                                    &target,
                                    &workspace,
                                    query,
                                    compiled_glob.as_ref(),
                                    finder.as_ref(),
                                    regex.as_ref(),
                                    limit,
                                ) {
                                    wave0_done = true;
                                    break;
                                }
                            } else {
                                // Only scan cached large files in Wave 0; uncached disk I/O runs after dropping `idx_ro`.
                                let (lkey, _, _) = &large_entries[li];
                                let cached = large_cache.read().get_snapshot(lkey);
                                let Some((ldoc, _)) = cached else {
                                    break;
                                };
                                li += 1;
                                let Some(relative) = ldoc.relative_to(&target, &workspace) else {
                                    continue;
                                };
                                if compiled_glob.as_ref().is_some_and(|g| !g.is_match(&relative)) {
                                    continue;
                                }
                                wave0_probed += 1;
                                if !scan.scan_indexed(
                                    ldoc,
                                    &target,
                                    &workspace,
                                    query,
                                    compiled_glob.as_ref(),
                                    finder.as_ref(),
                                    regex.as_ref(),
                                    limit,
                                ) {
                                    wave0_done = true;
                                    break;
                                }
                            }
                        }
                        if di >= idx_ro.sorted_doc_ids.len() && li >= large_entries.len() {
                            wave0_done = true;
                        }
                    }

                    if wave0_done {
                        drop(idx_ro);
                        if entry.dirty.event_generation.load(Ordering::Acquire) == gen_before
                            && !entry.dirty.need_rescan.load(Ordering::Acquire)
                        {
                            let checked = scan.checked;
                            let total_hits = scan.total_hits;
                            let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
                            return scan.render(
                                query,
                                limit,
                                finder.as_ref(),
                                regex.as_ref(),
                                SearchStats {
                                    mode: "in_memory_parallel_regex".into(),
                                    indexed_files,
                                    candidates_checked: checked,
                                    total_matches: total_hits,
                                    elapsed_us: t0.elapsed().as_micros() as u64,
                                    index_mem_bytes: final_mem,
                                },
                            );
                        }
                    } else {
                        // Snapshot remaining in-scope glob-matching docs, drop `idx_ro`, and stream waves in parallel!
                        let mut remaining: Vec<Arc<IndexedDoc>> =
                            Vec::with_capacity(idx_ro.sorted_doc_ids.len().saturating_sub(di));
                        let mut saw_dirty = false;
                        for &doc_id in &idx_ro.sorted_doc_ids[di..] {
                            let Some(doc) = idx_ro.docs.get(doc_id as usize).and_then(|d| d.as_ref()) else {
                                continue;
                            };
                            if doc.dirty {
                                saw_dirty = true;
                                break;
                            }
                            let Some(relative) = doc.relative_to(&target, &workspace) else {
                                continue;
                            };
                            if compiled_glob.as_ref().is_some_and(|g| !g.is_match(&relative)) {
                                continue;
                            }
                            remaining.push(Arc::clone(doc));
                        }
                        drop(idx_ro);

                        if !saw_dirty {
                            if let Some(scan) = self.run_ordered_wave_regex_pass(
                                scan,
                                remaining,
                                &large_entries,
                                li,
                                &large_cache,
                                large_cap,
                                trusted,
                                trusted,
                                &target,
                                &workspace,
                                query,
                                compiled_glob.as_ref(),
                                prefilter.as_ref(),
                                finder.as_ref(),
                                regex.as_ref(),
                                store,
                                limit,
                            )? {
                                if entry.dirty.event_generation.load(Ordering::Acquire) == gen_before
                                    && !entry.dirty.need_rescan.load(Ordering::Acquire)
                                {
                                    let checked = scan.checked;
                                    let total_hits = scan.total_hits;
                                    let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
                                    entry.mem_bytes.store(final_mem, Ordering::Relaxed);
                                    return scan.render(
                                        query,
                                        limit,
                                        finder.as_ref(),
                                        regex.as_ref(),
                                        SearchStats {
                                            mode: "in_memory_parallel_regex".into(),
                                            indexed_files,
                                            candidates_checked: checked,
                                            total_matches: total_hits,
                                            elapsed_us: t0.elapsed().as_micros() as u64,
                                            index_mem_bytes: final_mem,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        // Write-reconciled fallback: reconcile under write lock (rebuilding outside lock if needed),
        // snapshot candidate `Arc<IndexedDoc>`s inside ONE single read lock (preventing any 2-lock
        // `doc_id` reuse race), then ALWAYS live-stat validate (`docs_are_current` + `large_trusted = false`)
        // so a stale doc rejected by the fast path can never slip through if the settle window expires.
        self.reconcile_entry(&entry, store, &query.cancel)?;

        let (
            budget_exceeded,
            indexed_files,
            base_mem_bytes,
            large_cache,
            large_cap,
            large_entries,
            is_trigram,
            initial_docs,
            needs_rel_sort,
        ) = {
            let idx_ro = idx_arc.read();
            if idx_ro.budget_exceeded {
                (
                    true,
                    0,
                    0,
                    Arc::clone(&idx_ro.large_cache),
                    0,
                    Vec::new(),
                    false,
                    Vec::new(),
                    false,
                )
            } else {
                let mut large_entries: Vec<(String, PathBuf, String)> = if idx_ro.large_files.is_empty() {
                    Vec::new()
                } else {
                    idx_ro
                        .large_files
                        .iter()
                        .filter(|(k, _)| path_key_within(k, &target_key))
                        .map(|(k, p)| (k.clone(), p.clone(), root_relative_path(p, &workspace)))
                        .collect()
                };
                large_entries.sort_by(|a, b| a.2.cmp(&b.2));
                let trigram_ids = if can_use_trigrams_query {
                    filter_branches
                        .as_deref()
                        .and_then(|br| idx_ro.candidate_ids_for_branches(br))
                } else {
                    None
                };
                let is_trigram = trigram_ids.is_some();
                let needs_rel_sort = is_trigram && !idx_ro.ids_in_path_order;
                let id_slice: &[u32] = match trigram_ids.as_deref() {
                    Some(ids) => ids,
                    None => &idx_ro.sorted_doc_ids,
                };
                let mut docs = Vec::with_capacity(id_slice.len());
                for &id in id_slice {
                    let Some(doc) = idx_ro.docs.get(id as usize).and_then(|d| d.as_ref()) else {
                        continue;
                    };
                    let Some(relative) = doc.relative_to(&target, &workspace) else {
                        continue;
                    };
                    if compiled_glob.as_ref().is_some_and(|g| !g.is_match(&relative)) {
                        continue;
                    }
                    docs.push(Arc::clone(doc));
                }
                (
                    false,
                    idx_ro.docs.len() + large_entries.len(),
                    idx_ro.mem_bytes,
                    Arc::clone(&idx_ro.large_cache),
                    idx_ro.large_cache_cap(),
                    large_entries,
                    is_trigram,
                    docs,
                    needs_rel_sort,
                )
            }
        };

        if budget_exceeded {
            return self.parallel_cold_scan(
                &target,
                query,
                compiled_glob.as_ref(),
                prefilter.as_ref(),
                finder.as_ref(),
                regex.as_ref(),
                store,
                limit,
                t0,
            );
        }

        let parallel = self.scan_threads > 1;
        let fresh = docs_are_current(&initial_docs, parallel);
        let mut docs: Vec<Arc<IndexedDoc>> = if fresh.iter().all(|&ok| ok) {
            initial_docs
        } else {
            let mut idx_w = idx_arc.write();
            let mut out = Vec::with_capacity(initial_docs.len());
            for (doc, ok) in initial_docs.into_iter().zip(fresh) {
                if cancelled(&query.cancel) {
                    return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
                }
                let cur = if ok {
                    Some(doc)
                } else {
                    idx_w.refresh_stale_doc(&doc, store)
                };
                if let Some(d) = cur {
                    if let Some(relative) = d.relative_to(&target, &workspace) {
                        if compiled_glob.as_ref().is_none_or(|g| g.is_match(&relative)) {
                            out.push(d);
                        }
                    }
                }
            }
            entry.mem_bytes.store(idx_w.total_mem_bytes(), Ordering::Relaxed);
            out
        };
        if needs_rel_sort {
            docs.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        }

        if is_trigram {
            let scan = self
                .run_ordered_trigram_pass(
                    docs,
                    &large_entries,
                    &large_cache,
                    large_cap,
                    true,  // indexed docs already live-stat validated above
                    false, // always live-stat validate cached >2 MiB docs on fallback path
                    &target,
                    &workspace,
                    query,
                    compiled_glob.as_ref(),
                    filter_branches.as_deref(),
                    prefilter.as_ref(),
                    finder.as_ref(),
                    regex.as_ref(),
                    store,
                    limit,
                )?
                .unwrap_or_else(OrderedScan::new);
            let checked = scan.checked;
            let total_hits = scan.total_hits;
            let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
            entry.mem_bytes.store(final_mem, Ordering::Relaxed);
            return scan.render(
                query,
                limit,
                finder.as_ref(),
                regex.as_ref(),
                SearchStats {
                    mode: "trigram_index".into(),
                    indexed_files,
                    candidates_checked: checked,
                    total_matches: total_hits,
                    elapsed_us: t0.elapsed().as_micros() as u64,
                    index_mem_bytes: final_mem,
                },
            );
        }

        let scan = self
            .run_ordered_wave_regex_pass(
                OrderedScan::new(),
                docs,
                &large_entries,
                0,
                &large_cache,
                large_cap,
                true,  // indexed docs already live-stat validated above
                false, // always live-stat validate cached >2 MiB docs on fallback path
                &target,
                &workspace,
                query,
                compiled_glob.as_ref(),
                prefilter.as_ref(),
                finder.as_ref(),
                regex.as_ref(),
                store,
                limit,
            )?
            .unwrap_or_else(OrderedScan::new);
        let checked = scan.checked;
        let total_hits = scan.total_hits;
        let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
        entry.mem_bytes.store(final_mem, Ordering::Relaxed);
        scan.render(
            query,
            limit,
            finder.as_ref(),
            regex.as_ref(),
            SearchStats {
                mode: "in_memory_parallel_regex".into(),
                indexed_files,
                candidates_checked: checked,
                total_matches: total_hits,
                elapsed_us: t0.elapsed().as_micros() as u64,
                index_mem_bytes: final_mem,
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn search_page_indexed(
        &self,
        default_root: &Path,
        target: &Path,
        query: &SearchQuery,
        cursor: &SearchCursor,
        glob: Option<&CompiledGlob>,
        branches: Option<&[String]>,
        filter_branches: Option<&[String]>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
        start: Instant,
    ) -> Result<Option<SearchOutput>, String> {
        let (scope, workspace, entry) = self.resolve_scope_index(default_root, target, store, &query.cancel)?;
        let idx_arc = &entry.index;
        let scope_key = normalize_path_key(&scope);
        let parallel = self.scan_threads > 1;
        let can_use_trigrams = !(query.ignore_case
            && branches.as_ref().map(|b| b.iter().any(|s| !s.is_ascii())).unwrap_or(false));

        // Read-lock fast path for warm paged queries (zero-stat when watcher is trusted;
        // releases `idx_ro` before any parallel stat validation or > 2 MiB disk I/O).
        {
            let idx_ro = idx_arc.read();
            if idx_ro.budget_exceeded {
                return Ok(None);
            }
            if !idx_ro.needs_write_reconcile(store) {
                let gen_before = entry.dirty.event_generation.load(Ordering::Acquire);
                let trusted = idx_ro.watcher_is_trusted();
                let large_cache = Arc::clone(&idx_ro.large_cache);
                let large_cap = idx_ro.large_cache_cap();
                let cand_opt: Option<Vec<u32>> = if can_use_trigrams {
                    filter_branches.and_then(|br| idx_ro.candidate_ids_for_branches(br))
                } else {
                    None
                };
                let mode = if cand_opt.is_some() { "trigram_page" } else { "in_memory_page" };
                let indexed_files = idx_ro.docs.len() + idx_ro.large_files.len();
                let mem_bytes = idx_ro.total_mem_bytes();
                let mut large_entries: Vec<(String, PathBuf, String)> = if idx_ro.large_files.is_empty() {
                    Vec::new()
                } else {
                    idx_ro
                        .large_files
                        .iter()
                        .filter(|(k, _)| path_key_within(k, &scope_key))
                        .map(|(k, p)| (k.clone(), p.clone(), root_relative_path(p, &scope)))
                        .collect()
                };
                large_entries.sort_by(|a, b| a.2.cmp(&b.2));

                let already_sorted = cand_opt.is_none() || idx_ro.ids_in_path_order;
                let iter_ids: &[u32] = match cand_opt.as_deref() {
                    Some(ids) => ids,
                    None => &idx_ro.sorted_doc_ids,
                };
                let mut snapshots: Vec<Arc<IndexedDoc>> = Vec::with_capacity(iter_ids.len());
                let mut saw_dirty = false;
                for &doc_id in iter_ids {
                    let Some(doc) = idx_ro.docs.get(doc_id as usize).and_then(|d| d.as_ref()) else {
                        continue;
                    };
                    if doc.dirty {
                        saw_dirty = true;
                        break;
                    }
                    let Some(relative) = doc.relative_to(&scope, &workspace) else {
                        continue;
                    };
                    if glob.is_some_and(|g| !g.is_match(&relative)) {
                        continue;
                    }
                    if let Some(after) = cursor.after_path.as_deref() {
                        if relative.as_ref() < after {
                            continue;
                        }
                    }
                    snapshots.push(Arc::clone(doc));
                }
                drop(idx_ro);

                if !saw_dirty {
                    if !already_sorted {
                        snapshots.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
                    }
                    let mut saw_stale = false;
                    let mut hits: BTreeMap<(String, usize), String> = BTreeMap::new();
                    let mut checked = 0usize;
                    let mut stat_verified_until = 0usize;
                    for (i, doc) in snapshots.iter().enumerate() {
                        check_cancel(&query.cancel)?;
                        let Some(relative) = doc.relative_to(&scope, &workspace) else { continue };
                        if hits.len() > limit
                            && hits
                                .last_key_value()
                                .is_some_and(|((path, _), _)| relative.as_ref() > path.as_str())
                        {
                            break;
                        }
                        if !trusted && i >= stat_verified_until {
                            let end = (i + PARALLEL_STAT_THRESHOLD).min(snapshots.len());
                            if docs_are_current(&snapshots[i..end], parallel)
                                .into_iter()
                                .any(|fresh| !fresh)
                            {
                                saw_stale = true;
                                break;
                            }
                            stat_verified_until = end;
                        }
                        checked += 1;
                        push_paged_doc_hits(
                            &relative,
                            doc,
                            cursor,
                            finder,
                            regex,
                            query.hashlines,
                            limit,
                            &query.cancel,
                            &mut hits,
                        )?;
                    }
                    if !saw_stale {
                        if !large_entries.is_empty() {
                            let mut buf = Vec::new();
                            for (lkey, lp, rel) in &large_entries {
                                check_cancel(&query.cancel)?;
                                if glob.is_some_and(|g| !g.is_match(rel)) {
                                    continue;
                                }
                                if let Some(after) = cursor.after_path.as_deref() {
                                    if rel.as_str() < after {
                                        continue;
                                    }
                                }
                                if hits.len() > limit
                                    && hits
                                        .last_key_value()
                                        .is_some_and(|((path, _), _)| rel.as_str() > path.as_str())
                                {
                                    break;
                                }
                                checked += 1;
                                let Some(doc) = load_large_doc_cached(
                                    lkey,
                                    lp,
                                    &workspace,
                                    &large_cache,
                                    large_cap,
                                    trusted,
                                    can_use_trigrams,
                                    filter_branches,
                                    prefilter,
                                    store,
                                    &mut buf,
                                ) else {
                                    continue;
                                };
                                push_paged_doc_hits(
                                    rel,
                                    &doc,
                                    cursor,
                                    finder,
                                    regex,
                                    query.hashlines,
                                    limit,
                                    &query.cancel,
                                    &mut hits,
                                )?;
                            }
                        }
                        if entry.dirty.event_generation.load(Ordering::Acquire) == gen_before
                            && !entry.dirty.need_rescan.load(Ordering::Acquire)
                        {
                            return Ok(Some(finish_paged_output(
                                hits,
                                limit,
                                mode,
                                indexed_files,
                                checked,
                                mem_bytes,
                                start,
                            )));
                        }
                    }
                }
            }
        }

        // Write-reconciled warm fallback: snapshot docs under ONE single read lock (no 2-lock
        // `doc_id` reuse window) and ALWAYS live-stat validate both indexed and cached large docs.
        self.reconcile_entry(&entry, store, &query.cancel)?;
        let (mode, initial_docs, needs_rel_sort, indexed_files, base_mem_bytes, large_cache, large_cap, large_entries) = {
            let idx_ro = idx_arc.read();
            if idx_ro.budget_exceeded {
                return Ok(None);
            }
            let cand_opt = if can_use_trigrams {
                filter_branches.and_then(|br| idx_ro.candidate_ids_for_branches(br))
            } else {
                None
            };
            let is_trigram = cand_opt.is_some();
            let mode = if is_trigram { "trigram_page" } else { "in_memory_page" };
            let needs_rel_sort = is_trigram && !idx_ro.ids_in_path_order;
            let iter_ids: &[u32] = match cand_opt.as_deref() {
                Some(ids) => ids,
                None => &idx_ro.sorted_doc_ids,
            };
            let mut docs = Vec::with_capacity(iter_ids.len());
            for &doc_id in iter_ids {
                let Some(doc) = idx_ro.docs.get(doc_id as usize).and_then(|d| d.as_ref()) else {
                    continue;
                };
                let Some(relative) = doc.relative_to(&scope, &workspace) else { continue };
                if glob.is_some_and(|g| !g.is_match(&relative)) {
                    continue;
                }
                if let Some(after) = cursor.after_path.as_deref() {
                    if relative.as_ref() < after {
                        continue;
                    }
                }
                docs.push(Arc::clone(doc));
            }
            let mut large_entries: Vec<(String, PathBuf, String)> = if idx_ro.large_files.is_empty() {
                Vec::new()
            } else {
                idx_ro
                    .large_files
                    .iter()
                    .filter(|(k, _)| path_key_within(k, &scope_key))
                    .map(|(k, p)| (k.clone(), p.clone(), root_relative_path(p, &scope)))
                    .collect()
            };
            large_entries.sort_by(|a, b| a.2.cmp(&b.2));
            (
                mode,
                docs,
                needs_rel_sort,
                idx_ro.docs.len() + idx_ro.large_files.len(),
                idx_ro.mem_bytes,
                Arc::clone(&idx_ro.large_cache),
                idx_ro.large_cache_cap(),
                large_entries,
            )
        };
        let fresh = docs_are_current(&initial_docs, parallel);
        let mut docs: Vec<Arc<IndexedDoc>> = if fresh.iter().all(|&ok| ok) {
            initial_docs
        } else {
            let mut idx_w = idx_arc.write();
            let mut out = Vec::with_capacity(initial_docs.len());
            for (doc, ok) in initial_docs.into_iter().zip(fresh) {
                check_cancel(&query.cancel)?;
                let cur = if ok {
                    Some(doc)
                } else {
                    idx_w.refresh_stale_doc(&doc, store)
                };
                if let Some(d) = cur {
                    out.push(d);
                }
            }
            entry.mem_bytes.store(idx_w.total_mem_bytes(), Ordering::Relaxed);
            out
        };
        if needs_rel_sort {
            docs.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        }

        let mut hits = BTreeMap::new();
        let mut checked = 0usize;
        for doc in docs {
            check_cancel(&query.cancel)?;
            let Some(relative) = doc.relative_to(&scope, &workspace) else { continue };
            if glob.is_some_and(|g| !g.is_match(&relative)) {
                continue;
            }
            checked += 1;
            push_paged_doc_hits(
                &relative,
                &doc,
                cursor,
                finder,
                regex,
                query.hashlines,
                limit,
                &query.cancel,
                &mut hits,
            )?;
        }
        if !large_entries.is_empty() {
            let mut buf = Vec::new();
            for (lkey, lp, rel) in &large_entries {
                check_cancel(&query.cancel)?;
                if glob.is_some_and(|g| !g.is_match(rel)) {
                    continue;
                }
                if let Some(after) = cursor.after_path.as_deref() {
                    if rel.as_str() < after {
                        continue;
                    }
                }
                checked += 1;
                let Some(doc) = load_large_doc_cached(
                    lkey,
                    lp,
                    &workspace,
                    &large_cache,
                    large_cap,
                    false, // always live-stat validate cached >2 MiB docs on fallback path
                    can_use_trigrams,
                    filter_branches,
                    prefilter,
                    store,
                    &mut buf,
                ) else {
                    continue;
                };
                push_paged_doc_hits(
                    rel,
                    &doc,
                    cursor,
                    finder,
                    regex,
                    query.hashlines,
                    limit,
                    &query.cancel,
                    &mut hits,
                )?;
            }
        }
        let final_mem = base_mem_bytes.saturating_add(large_cache.read().total_bytes);
        entry.mem_bytes.store(final_mem, Ordering::Relaxed);
        Ok(Some(finish_paged_output(
            hits,
            limit,
            mode,
            indexed_files,
            checked,
            final_mem,
            start,
        )))
    }

    #[allow(clippy::too_many_arguments)]
    fn parallel_cold_scan(
        &self,
        root: &Path,
        query: &SearchQuery,
        compiled_glob: Option<&CompiledGlob>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
        t0: Instant,
    ) -> Result<SearchOutput, String> {
        // Adaptive cold scan:
        // - When `limit` is small (<= 8) and parallel workers are allowed, probe a tiny ordered serial
        //   prefix first. Dense matches return within a handful of files with zero thread-spawn
        //   overhead, while sparse matches bail out early (4 misses or `probe_cap` files) and escalate
        //   to `WalkParallel` so small `limit` never degrades to a full-tree serial scan.
        let mut scan_guard = if limit > 8 && self.scan_threads > 1 {
            self.parallel_scan_gate.try_lock()
        } else {
            None
        };

        let mut matched: Vec<(IndexedDoc, Vec<usize>)> = Vec::new();
        let mut checked = 0usize;
        let mut total_hits = 0usize;
        let mut truncated = false;
        let mut probed_paths: Vec<PathBuf> = Vec::new();
        let mut escalate_to_parallel = false;

        if scan_guard.is_none() {
            let mut probe_cap = if self.scan_threads > 1 && limit <= 8 {
                Some(limit.saturating_mul(2).clamp(4, 16))
            } else {
                None
            };
            let mut walked_files = 0usize;
            let mut was_cancelled = false;
            let mut buf = Vec::with_capacity(64 * 1024);

            for entry in WalkBuilder::new(root)
                .hidden(false)
                .git_ignore(true)
                .ignore(true)
                .sort_by_file_path(|a, b| a.cmp(b))
                .build()
                .flatten()
            {
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                let p = entry.into_path();
                if cancelled(&query.cancel) {
                    was_cancelled = true;
                    break;
                }
                walked_files += 1;
                if let Some(g) = compiled_glob {
                    let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    if !g.is_match(&rel) {
                        if let Some(cap) = probe_cap {
                            if matched.is_empty() && walked_files >= cap.max(32) {
                                if let Some(guard) = self.parallel_scan_gate.try_lock() {
                                    scan_guard = Some(guard);
                                    escalate_to_parallel = true;
                                    break;
                                }
                                probe_cap = None;
                                probed_paths.clear();
                            }
                        }
                        continue;
                    }
                }
                if !query.files_only && total_hits >= limit {
                    truncated = true;
                    break;
                }
                checked += 1;
                if probe_cap.is_some() {
                    probed_paths.push(p.clone());
                }
                let rem = if query.files_only { None } else { Some(limit - total_hits) };
                if let Some((doc, lines, more)) = scan_single_disk_file(
                    root,
                    p,
                    &mut buf,
                    false,
                    prefilter,
                    finder,
                    regex,
                    store,
                    rem,
                ) {
                    if query.files_only && matched.len() >= limit {
                        truncated = true;
                        break;
                    }
                    if more {
                        truncated = true;
                    }
                    total_hits += lines.len();
                    matched.push((doc, lines));
                    if !query.files_only && total_hits >= limit {
                        truncated = true;
                        break;
                    }
                }
                if let Some(cap) = probe_cap {
                    if (matched.is_empty() && checked >= 4) || checked >= cap {
                        if let Some(guard) = self.parallel_scan_gate.try_lock() {
                            scan_guard = Some(guard);
                            escalate_to_parallel = true;
                            break;
                        }
                        probe_cap = None;
                        probed_paths.clear();
                    }
                }
            }
            if was_cancelled {
                return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
            }
            if !escalate_to_parallel {
                let refs: Vec<(&IndexedDoc, &str, &[usize])> = matched
                    .iter()
                    .map(|(d, l)| (d, d.rel_path.as_str(), l.as_slice()))
                    .collect();
                return render_search_output(
                    &refs,
                    query,
                    limit,
                    finder, regex,
                    truncated,
                    SearchStats {
                        mode: "parallel_scan".into(),
                        indexed_files: 0,
                        candidates_checked: checked,
                        total_matches: total_hits,
                        elapsed_us: t0.elapsed().as_micros() as u64,
                        index_mem_bytes: 0,
                    },
                );
            }
        }

        let allowed_threads = if scan_guard.is_some() { self.scan_threads } else { 1 };

        // High-throughput `WalkParallel` with per-worker reusable `Vec<u8>` buffer + SIMD raw-byte prefilter!
        // Zero intermediate file-list allocation; rejects ~99% of non-matching files without decoding.
        struct LocalFlush<'a> {
            hits: Vec<(IndexedDoc, Vec<usize>)>,
            sink: &'a Mutex<Vec<(IndexedDoc, Vec<usize>)>>,
        }
        impl Drop for LocalFlush<'_> {
            fn drop(&mut self) {
                if !self.hits.is_empty() {
                    self.sink.lock().append(&mut self.hits);
                }
            }
        }

        let initial_hits = if query.files_only { matched.len() } else { total_hits };
        let sink: Mutex<Vec<(IndexedDoc, Vec<usize>)>> = Mutex::new(matched);
        let checked_cnt = AtomicUsize::new(checked);
        let hits_cnt = AtomicUsize::new(initial_hits);
        let trunc_flag = AtomicBool::new(truncated);
        let scan_limit = limit.saturating_add(usize::from(query.files_only));
        let skip_paths = &probed_paths;

        let walker = WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .ignore(true)
            .threads(allowed_threads)
            .build_parallel();

        walker.run(|| {
            let mut local_buf = Vec::<u8>::with_capacity(64 * 1024);
            let mut flusher = LocalFlush { hits: Vec::new(), sink: &sink };
            let checked_ref = &checked_cnt;
            let hits_ref = &hits_cnt;
            let trunc_ref = &trunc_flag;
            Box::new(move |entry_res| {
                if cancelled(&query.cancel) || hits_ref.load(Ordering::Relaxed) >= scan_limit {
                    trunc_ref.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let Ok(entry) = entry_res else {
                    return WalkState::Continue;
                };
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }
                let p = entry.into_path();
                if !skip_paths.is_empty() && skip_paths.iter().any(|sp| sp == &p) {
                    return WalkState::Continue;
                }
                if let Some(g) = compiled_glob {
                    let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    if !g.is_match(&rel) {
                        return WalkState::Continue;
                    }
                }
                checked_ref.fetch_add(1, Ordering::Relaxed);
                let per_file_cap = if query.files_only { None } else { Some(limit) };
                if let Some((doc, lines, more)) = scan_single_disk_file(
                    root,
                    p,
                    &mut local_buf,
                    false,
                    prefilter,
                    finder,
                    regex,
                    store,
                    per_file_cap,
                ) {
                    if query.files_only {
                        if hits_ref.fetch_add(1, Ordering::Relaxed) >= limit {
                            trunc_ref.store(true, Ordering::Relaxed);
                            return WalkState::Quit;
                        }
                        flusher.hits.push((doc, lines));
                    } else {
                        if more {
                            trunc_ref.store(true, Ordering::Relaxed);
                        }
                        let added = lines.len();
                        flusher.hits.push((doc, lines));
                        if hits_ref.fetch_add(added, Ordering::Relaxed) + added >= limit {
                            trunc_ref.store(true, Ordering::Relaxed);
                            return WalkState::Quit;
                        }
                    }
                }
                WalkState::Continue
            })
        });

        if cancelled(&query.cancel) {
            return Err("[CANCELLED; not_applied] Search cancelled.".to_string());
        }
        let mut matched = sink.into_inner();
        matched.sort_by(|a, b| a.0.rel_path.cmp(&b.0.rel_path));
        let total_hits: usize = matched.iter().map(|(_, l)| l.len()).sum();
        let refs: Vec<(&IndexedDoc, &str, &[usize])> = matched
            .iter()
            .map(|(d, l)| (d, d.rel_path.as_str(), l.as_slice()))
            .collect();
        render_search_output(
            &refs,
            query,
            limit,
            finder, regex,
            trunc_flag.load(Ordering::Relaxed),
            SearchStats {
                mode: "parallel_scan".into(),
                indexed_files: 0,
                candidates_checked: checked_cnt.load(Ordering::Relaxed),
                total_matches: total_hits,
                elapsed_us: t0.elapsed().as_micros() as u64,
                index_mem_bytes: 0,
            },
        )
    }
}

/// Read a single file into reusable `buf`, run SIMD raw-byte prefilter, and decode/match ONLY if it may match!
/// Supports files of any size (including > 2 MiB!).
#[allow(clippy::too_many_arguments)]
fn scan_single_disk_file(
    root: &Path,
    abs_path: PathBuf,
    buf: &mut Vec<u8>,
    presize_from_handle: bool,
    prefilter: Option<&RawBytePrefilter>,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    store: Option<&CharsetStore>,
    max_hits: Option<usize>,
) -> Option<(IndexedDoc, Vec<usize>, bool)> {
    let doc = load_search_doc(root, abs_path, buf, presize_from_handle, prefilter, store)?;
    let (lines, more) = collect_search_preview(&doc, finder, regex, max_hits);
    if lines.is_empty() {
        None
    } else {
        Some((doc, lines, more))
    }
}

/// Root-relative `/`-separated spelling of an absolute path, matching `IndexedDoc::rel_path`.
fn root_relative_path(abs: &Path, root: &Path) -> String {
    abs.strip_prefix(root).unwrap_or(abs).to_string_lossy().replace('\\', "/")
}

/// Resolve a tracked > 2 MiB file via the bounded lazy `LargeFileCache` + 16 KiB `TrigramBloom`,
/// falling back to SIMD-prefiltered live disk read when uncached or > 8 MiB.
#[allow(clippy::too_many_arguments)]
fn load_large_doc_cached(
    large_key: &str,
    large_path: &Path,
    workspace: &Path,
    large_cache: &RwLock<LargeFileCache>,
    large_cap: usize,
    watcher_trusted: bool,
    can_use_trigrams: bool,
    filter_branches: Option<&[String]>,
    prefilter: Option<&RawBytePrefilter>,
    store: Option<&CharsetStore>,
    buf: &mut Vec<u8>,
) -> Option<Arc<IndexedDoc>> {
    if let Some((doc, bloom)) = large_cache.read().get_snapshot(large_key) {
        if watcher_trusted || doc_is_current(&doc) {
            if can_use_trigrams {
                if let Some(br) = filter_branches {
                    if !bloom.may_contain_branches(br) {
                        return None;
                    }
                }
            }
            return Some(doc);
        }
        large_cache.write().remove_key(large_key);
    }

    let prior_scans = if large_cap > 0 {
        large_cache.write().record_scan(large_key)
    } else {
        0
    };
    let mut f = File::open(large_path).ok()?;
    let meta = f.metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let stamp = FileStamp::from_meta(&meta);
    buf.clear();
    buf.try_reserve(meta.len().min(MAX_PRESIZE_BYTES) as usize).ok()?;
    f.read_to_end(buf).ok()?;
    if buf.is_empty() || is_image_header(buf) {
        return None;
    }

    let can_promote = large_cap > 0 && meta.len() <= MAX_CACHED_LARGE_FILE_BYTES;
    if prior_scans >= 1 && can_promote {
        // Warm repeated queries: decode once and promote into `large_cache` with a 16 KiB trigram
        // Bloom filter so all future hot queries reject in ~10ns or scan RAM directly.
        let pref = store.map(|s| s.config_hint_for_file(large_path)).unwrap_or_default();
        let doc = Arc::new(IndexedDoc::from_raw_bytes(
            workspace,
            large_path.to_path_buf(),
            stamp,
            buf,
            pref,
            false,
        )?);
        let bloom = Arc::new(TrigramBloom::from_text(&doc.text));
        large_cache.write().insert(
            large_key.to_string(),
            Arc::clone(&doc),
            Arc::clone(&bloom),
            large_cap,
        );
        if can_use_trigrams {
            if let Some(br) = filter_branches {
                if !bloom.may_contain_branches(br) {
                    return None;
                }
            }
        }
        return Some(doc);
    }

    // First cold scan (or > 8 MiB / tight budget): run SIMD prefilter first so non-matching large
    // files never pay decode cost during one-shot cold queries.
    let mut pref: Option<DecodePolicy> = None;
    if let Some(pf) = prefilter {
        if !pf.may_match(buf) {
            if store.is_none() || !pf.may_match_any_utf16(buf) {
                return None;
            }
            let p = store.map(|s| s.config_hint_for_file(large_path)).unwrap_or_default();
            if !pf.may_match_forced_utf16(buf, &p) {
                return None;
            }
            pref = Some(p);
        }
    }
    let pref = pref.unwrap_or_else(|| store.map(|s| s.config_hint_for_file(large_path)).unwrap_or_default());
    let doc = Arc::new(IndexedDoc::from_raw_bytes(
        workspace,
        large_path.to_path_buf(),
        stamp,
        buf,
        pref,
        false,
    )?);
    // Defer `TrigramBloom` construction until the 2nd scan (`prior_scans >= 1`) so one-shot cold
    // queries never pay bloom-building overhead on multi-MiB files.
    Some(doc)
}

/// Accumulator for one path-ordered pass over indexed and tracked > 2 MiB candidates.
struct OrderedScan {
    checked: usize,
    matched_docs: Vec<(Arc<IndexedDoc>, Option<String>, Vec<usize>)>,
    total_hits: usize,
    hit_limit_early: bool,
    buf: Vec<u8>,
}

impl OrderedScan {
    fn new() -> Self {
        Self {
            checked: 0,
            matched_docs: Vec::new(),
            total_hits: 0,
            hit_limit_early: false,
            buf: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn scan_indexed(
        &mut self,
        doc: Arc<IndexedDoc>,
        target: &Path,
        workspace: &Path,
        query: &SearchQuery,
        glob: Option<&CompiledGlob>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        limit: usize,
    ) -> bool {
        if !query.files_only && self.total_hits >= limit {
            self.hit_limit_early = true;
            return false;
        }
        let Some(relative) = doc.relative_to(target, workspace) else { return true };
        if glob.is_some_and(|g| !g.is_match(&relative)) {
            return true;
        }
        self.checked += 1;
        let rem = if query.files_only { None } else { Some(limit - self.total_hits) };
        let (lines, more) = collect_search_preview(&doc, finder, regex, rem);
        if more {
            self.hit_limit_early = true;
        }
        if !lines.is_empty() {
            if query.files_only && self.matched_docs.len() >= limit {
                self.hit_limit_early = true;
                return false;
            }
            self.total_hits += lines.len();
            let scoped = match relative {
                std::borrow::Cow::Borrowed(_) => None,
                std::borrow::Cow::Owned(s) => Some(s),
            };
            self.matched_docs.push((doc, scoped, lines));
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn scan_large(
        &mut self,
        large_key: &str,
        large_path: &Path,
        large_cache: &RwLock<LargeFileCache>,
        large_cap: usize,
        watcher_trusted: bool,
        can_use_trigrams: bool,
        target: &Path,
        workspace: &Path,
        query: &SearchQuery,
        glob: Option<&CompiledGlob>,
        filter_branches: Option<&[String]>,
        prefilter: Option<&RawBytePrefilter>,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        store: Option<&CharsetStore>,
        limit: usize,
    ) -> bool {
        if !query.files_only && self.total_hits >= limit {
            self.hit_limit_early = true;
            return false;
        }
        let rel = large_path
            .strip_prefix(target)
            .unwrap_or(large_path)
            .to_string_lossy()
            .replace('\\', "/");
        if glob.is_some_and(|g| !g.is_match(&rel)) {
            return true;
        }
        self.checked += 1;
        let Some(doc) = load_large_doc_cached(
            large_key,
            large_path,
            workspace,
            large_cache,
            large_cap,
            watcher_trusted,
            can_use_trigrams,
            filter_branches,
            prefilter,
            store,
            &mut self.buf,
        ) else {
            return true;
        };
        let rem = if query.files_only { None } else { Some(limit - self.total_hits) };
        let (lines, more) = collect_search_preview(&doc, finder, regex, rem);
        if more {
            self.hit_limit_early = true;
        }
        if !lines.is_empty() {
            if query.files_only && self.matched_docs.len() >= limit {
                self.hit_limit_early = true;
                return false;
            }
            self.total_hits += lines.len();
            let scoped = if target == workspace { None } else { Some(rel) };
            self.matched_docs.push((doc, scoped, lines));
        }
        true
    }

    fn render(
        mut self,
        query: &SearchQuery,
        limit: usize,
        finder: Option<&memmem::Finder<'_>>,
        regex: Option<&regex::Regex>,
        stats: SearchStats,
    ) -> Result<SearchOutput, String> {
        self.matched_docs.sort_by(|a, b| {
            let ra = a.1.as_deref().unwrap_or(&a.0.rel_path);
            let rb = b.1.as_deref().unwrap_or(&b.0.rel_path);
            ra.cmp(rb)
        });
        let refs: Vec<(&IndexedDoc, &str, &[usize])> = self
            .matched_docs
            .iter()
            .map(|(d, rel, l)| (&**d, rel.as_deref().unwrap_or(&d.rel_path), l.as_slice()))
            .collect();
        render_search_output(&refs, query, limit, finder, regex, self.hit_limit_early, stats)
    }
}

/// Read a single file into reusable `buf`, run SIMD raw-byte prefilter, and decode/match ONLY if it may match!
/// `presize_from_handle` reserves the file's size first (one cheap handle query), which tracked > 2 MiB
/// files need because `buf` starts empty per query and would otherwise grow through a doubling chain.
#[allow(clippy::too_many_arguments)]
fn load_search_doc(
    root: &Path,
    abs_path: PathBuf,
    buf: &mut Vec<u8>,
    presize_from_handle: bool,
    prefilter: Option<&RawBytePrefilter>,
    store: Option<&CharsetStore>,
) -> Option<IndexedDoc> {
    let mut f = File::open(&abs_path).ok()?;
    buf.clear();
    if presize_from_handle {
        if let Ok(meta) = f.metadata() {
            buf.reserve(meta.len().min(MAX_PRESIZE_BYTES) as usize);
        }
    }
    f.read_to_end(buf).ok()?;
    if buf.is_empty() || is_image_header(buf) {
        return None;
    }
    let mut pref: Option<DecodePolicy> = None;
    if let Some(pf) = prefilter {
        // SIMD raw-byte prefilter rejects ~99% of files in ~2 microseconds without decoding, stat'ing, or
        // allocating String! UTF-16 files are checked against their UTF-16 byte spelling instead of decoded.
        if !pf.may_match(buf) {
            // Skip `CharsetStore` config lookup unless raw bytes could match a forced BOM-less UTF-16 rule.
            if store.is_none() || !pf.may_match_any_utf16(buf) {
                return None;
            }
            let p = store.map(|s| s.config_hint_for_file(&abs_path)).unwrap_or_default();
            if !pf.may_match_forced_utf16(buf, &p) {
                return None;
            }
            pref = Some(p);
        }
    }
    let pref = pref.unwrap_or_else(|| store.map(|s| s.config_hint_for_file(&abs_path)).unwrap_or_default());
    let stamp = FileStamp { size: buf.len() as u64, mtime_ns: 0, dev: 0, ino: 0 };
    IndexedDoc::from_raw_bytes(root, abs_path, stamp, buf, pref, false)
}

#[allow(clippy::too_many_arguments)]
fn push_paged_doc_hits(
    rel: &str,
    doc: &IndexedDoc,
    cursor: &SearchCursor,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    hashlines: bool,
    limit: usize,
    cancel: &Option<Arc<AtomicBool>>,
    hits: &mut BTreeMap<(String, usize), String>,
) -> Result<(), String> {
    let after_line = match cursor.after_path.as_deref().map(|after| rel.cmp(after)) {
        Some(std::cmp::Ordering::Less) => return Ok(()),
        Some(std::cmp::Ordering::Equal) => cursor.after_line,
        _ => 0,
    };
    if hits.len() > limit
        && hits
            .last_key_value()
            .is_some_and(|((path, _), _)| rel > path.as_str())
    {
        return Ok(());
    }
    let (lines, _) = collect_doc_matches_after(doc, finder, regex, limit + 1, after_line);
    if lines.is_empty() {
        return Ok(());
    }
    let display = if rel.contains(['\r', '\n']) {
        std::borrow::Cow::Owned(rel.replace('\r', "\\r").replace('\n', "\\n"))
    } else {
        std::borrow::Cow::Borrowed(rel)
    };
    for line in lines {
        check_cancel(cancel)?;
        let raw = doc.line_text(line).unwrap_or("");
        let mut end = raw.len().min(MAX_GREP_LINE_LEN);
        while !raw.is_char_boundary(end) {
            end -= 1;
        }
        let text = &raw[..end];
        let suffix = if end < raw.len() { "…" } else { "" };
        let mut row = String::with_capacity(display.len() + 12 + text.len() + 3);
        if hashlines {
            let _ = write!(row, "{display}:{line}:{}| {text}{suffix}", line_hash(raw));
        } else {
            let _ = write!(row, "{display}:{line}: {text}{suffix}");
        }
        hits.insert((rel.to_string(), line), row);
        if hits.len() > limit + 1 {
            hits.pop_last();
        }
    }
    Ok(())
}

fn finish_paged_output(
    hits: BTreeMap<(String, usize), String>,
    limit: usize,
    mode: &str,
    indexed_files: usize,
    checked: usize,
    index_mem_bytes: usize,
    start: Instant,
) -> SearchOutput {
    let mut text = String::new();
    let mut count = 0;
    let mut last = None;
    let mut bytes_limit_reached = false;
    let more_by_count = hits.len() > limit;
    for ((path, line), row) in hits.into_iter().take(limit) {
        if text.len() + row.len() + usize::from(!text.is_empty()) > MAX_GREP_BYTES {
            bytes_limit_reached = true;
            break;
        }
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&row);
        count += 1;
        last = Some(SearchCursor {
            after_path: Some(path),
            after_line: line,
        });
    }
    let truncated = more_by_count || bytes_limit_reached;
    let next_cursor = if truncated { last } else { None };
    if let Some(cursor) = &next_cursor {
        text.push_str(&format!(
            "\n\n[Continue with page={}]",
            serde_json::to_string(cursor).unwrap_or_default()
        ));
    } else if text.is_empty() {
        text.push_str("No matches found");
    }
    SearchOutput {
        text,
        match_count: count,
        truncated,
        match_limit_reached: more_by_count,
        bytes_limit_reached,
        next_cursor,
        stats: SearchStats {
            mode: mode.into(),
            indexed_files,
            candidates_checked: checked,
            total_matches: count,
            elapsed_us: start.elapsed().as_micros() as u64,
            index_mem_bytes,
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn search_page(
    target: &Path, single_file: bool, query: &SearchQuery, cursor: &SearchCursor, glob: Option<&CompiledGlob>,
    prefilter: Option<&RawBytePrefilter>, finder: Option<&memmem::Finder<'_>>, regex: Option<&regex::Regex>,
    store: Option<&CharsetStore>, limit: usize, start: Instant,
) -> Result<SearchOutput, String> {
    let root = if single_file { target.parent().unwrap_or(target) } else { target };
    // A serial walk pays per-file real-time scanner latency one file at a time (measured 282 ms for 300
    // cold files vs 22 ms warm); directory walks run in parallel with per-worker buffers instead. The
    // BTreeMap merge preserves the ordered-page contract and the cursor filter stays exact.
    let mut hits = BTreeMap::new();
    let mut buf = Vec::new();
    let mut checked = 0;
    if single_file {
        for entry in WalkBuilder::new(target).hidden(false).git_ignore(true).ignore(true).build().flatten() {
            check_cancel(&query.cancel)?;
            if !entry.file_type().is_some_and(|kind| kind.is_file()) { continue; }
            let file = entry.into_path();
            let rel = file.strip_prefix(root).unwrap_or(&file).to_string_lossy().replace('\\', "/");
            if glob.is_some_and(|g| !g.is_match(&rel)) { continue; }
            checked += 1;
            let Some(doc) = load_search_doc(root, file, &mut buf, true, prefilter, store) else { continue };
            push_paged_doc_hits(&rel, &doc, cursor, finder, regex, query.hashlines, limit, &query.cancel, &mut hits)?;
        }
    } else {
        struct PageFlush<'a> {
            hits: BTreeMap<(String, usize), String>,
            sink: &'a parking_lot::Mutex<BTreeMap<(String, usize), String>>,
            checked: usize,
            checked_total: &'a AtomicUsize,
            limit: usize,
        }
        impl Drop for PageFlush<'_> {
            fn drop(&mut self) {
                if self.checked > 0 {
                    self.checked_total.fetch_add(self.checked, Ordering::Relaxed);
                }
                if !self.hits.is_empty() {
                    let mut sink = self.sink.lock();
                    for (k, v) in std::mem::take(&mut self.hits) {
                        // Keep the smallest keys: pop the largest while over limit, matching the serial trim.
                        if sink.len() > self.limit {
                            if k >= *sink.last_key_value().unwrap().0 { continue; }
                            sink.pop_last();
                        }
                        sink.insert(k, v);
                    }
                }
            }
        }
        let sink = parking_lot::Mutex::new(BTreeMap::new());
        let checked_total = AtomicUsize::new(0);
        let walker = WalkBuilder::new(target).hidden(false).git_ignore(true).ignore(true).build_parallel();
        walker.run(|| {
            let mut local_buf = Vec::with_capacity(64 * 1024);
            let sink_ref = &sink;
            let mut flusher = PageFlush { hits: BTreeMap::new(), sink: sink_ref, checked: 0, checked_total: &checked_total, limit };
            Box::new(move |entry_res| {
                if cancelled(&query.cancel) {
                    return WalkState::Quit;
                }
                let Ok(entry) = entry_res else { return WalkState::Continue };
                if !entry.file_type().is_some_and(|kind| kind.is_file()) { return WalkState::Continue; }
                let file = entry.into_path();
                let rel = file.strip_prefix(root).unwrap_or(&file).to_string_lossy().replace('\\', "/");
                if glob.is_some_and(|g| !g.is_match(&rel)) { return WalkState::Continue; }
                if let Some(after) = cursor.after_path.as_deref() {
                    if rel.as_str() < after { return WalkState::Continue; }
                }
                flusher.checked += 1;
                let Some(doc) = load_search_doc(root, file, &mut local_buf, false, prefilter, store) else { return WalkState::Continue };
                let push_err = push_paged_doc_hits(&rel, &doc, cursor, finder, regex, query.hashlines, limit, &query.cancel, &mut flusher.hits);
                if push_err.is_err() { return WalkState::Quit; }
                WalkState::Continue
            })
        });
        check_cancel(&query.cancel)?;
        hits = sink.into_inner();
        checked = checked_total.load(Ordering::Relaxed);
    }
    check_cancel(&query.cancel)?;
    Ok(finish_paged_output(hits, limit, "paged_scan", 0, checked, 0, start))
}

/// Files-only selection checks presence (no per-file line budget).
/// Line-output searches retain their original bounded collector.
fn collect_search_preview(
    doc: &IndexedDoc,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    line_cap: Option<usize>,
) -> (Vec<usize>, bool) {
    if let Some(cap) = line_cap {
        return collect_doc_matches(doc, finder, regex, cap);
    }
    let first = if let Some(f) = finder {
        f.find(doc.text.as_bytes())
    } else {
        let eof_is_line = !doc.line_starts.is_empty() && !doc.text.ends_with('\n');
        regex.and_then(|re| {
            re.find(&doc.text)
                .filter(|m| m.start() < doc.text.len() || eof_is_line)
                .map(|m| m.start())
        })
    };
    (first.map(|pos| vec![doc.line_number_for_offset(pos)]).unwrap_or_default(), false)
}

/// Returns `(matched_1_based_lines, has_more_beyond_max_hits)`.
fn collect_doc_matches(
    doc: &IndexedDoc,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    max_hits: usize,
) -> (Vec<usize>, bool) {
    collect_doc_matches_after(doc, finder, regex, max_hits, 0)
}

fn collect_doc_matches_after(
    doc: &IndexedDoc,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    max_hits: usize,
    after_line: usize,
) -> (Vec<usize>, bool) {
    let mut lines: Vec<usize> = Vec::new();
    let mut last_line = after_line;
    let mut more = false;
    let mut cursor_idx = 0usize;
    if let Some(f) = finder {
        let start_off = if after_line > 0 {
            doc.line_starts.get(after_line).copied().unwrap_or(doc.text.len())
        } else {
            0
        };
        if start_off < doc.text.len() {
            cursor_idx = after_line.min(doc.line_starts.len().saturating_sub(1));
            for rel_off in f.find_iter(&doc.text.as_bytes()[start_off..]) {
                let ln = doc.line_number_for_offset_from(start_off + rel_off, &mut cursor_idx);
                if ln > last_line {
                    if lines.len() >= max_hits {
                        more = true;
                        break;
                    }
                    lines.push(ln);
                    last_line = ln;
                }
            }
        }
    } else if let Some(re) = regex {
        let eof_is_line = !doc.line_starts.is_empty() && !doc.text.ends_with('\n');
        for m in re.find_iter(&doc.text) {
            // The regex haystack permits a zero-width match after the final terminator.
            // Do not map that synthetic position back to the last physical line.
            if m.start() == doc.text.len() && !eof_is_line {
                continue;
            }
            let ln = doc.line_number_for_offset_from(m.start(), &mut cursor_idx);
            if ln > last_line {
                if lines.len() >= max_hits {
                    more = true;
                    break;
                }
                lines.push(ln);
                last_line = ln;
            }
        }
    }
    (lines, more)
}

#[allow(clippy::too_many_arguments)]
fn render_search_output(
    docs: &[(&IndexedDoc, &str, &[usize])],
    query: &SearchQuery,
    limit: usize,
    finder: Option<&memmem::Finder<'_>>,
    regex: Option<&regex::Regex>,
    truncated_upstream: bool,
    mut stats: SearchStats,
) -> Result<SearchOutput, String> {
    if !query.files_only {
        return Ok(format_search_output(docs, query, limit, truncated_upstream, stats));
    }

    let count_started = Instant::now();
    // Selection probes only for presence. Count distinct matching lines in the
    // returned snapshots, without retaining a line number per hit or reopening files.
    let mut text = String::with_capacity((docs.len().min(limit) * 32).min(MAX_GREP_BYTES));
    let mut match_count = 0;
    let mut match_limit_reached = truncated_upstream;
    let mut bytes_limit_reached = false;
    for (doc, relative, hits) in docs {
        if hits.is_empty() {
            continue;
        }
        if match_count >= limit {
            match_limit_reached = true;
            break;
        }
        check_cancel(&query.cancel)?;
        let count = if let Some(f) = finder {
            let start_line_idx = hits[0].saturating_sub(1);
            let start_off = doc.line_starts.get(start_line_idx).copied().unwrap_or(0);
            count_matching_lines(
                doc,
                f.find_iter(&doc.text.as_bytes()[start_off..]).map(|o| o + start_off),
                start_line_idx,
                &query.cancel,
            )?
        } else if let Some(re) = regex {
            count_matching_lines(doc, re.find_iter(&doc.text).map(|m| m.start()), 0, &query.cancel)?
        } else {
            0
        };
        // Row is `relative (count)`: known length before formatting, so `text` is written in place.
        if text.len() + relative.len() + decimal_len(count) + 3 + 1 > MAX_GREP_BYTES {
            bytes_limit_reached = true;
            break;
        }
        if !text.is_empty() {
            text.push('\n');
        }
        let _ = write!(text, "{relative} ({count})");
        match_count += 1;
    }
    check_cancel(&query.cancel)?;
    if text.is_empty() && !bytes_limit_reached {
        text.push_str("No matches found");
    }
    stats.total_matches = match_count;
    stats.elapsed_us = stats.elapsed_us.saturating_add(count_started.elapsed().as_micros() as u64);
    Ok(SearchOutput {
        text,
        match_count,
        truncated: match_limit_reached || bytes_limit_reached,
        match_limit_reached,
        bytes_limit_reached,
        next_cursor: None,
        stats,
    })
}

fn count_matching_lines(
    doc: &IndexedDoc,
    positions: impl Iterator<Item = usize>,
    initial_line_idx: usize,
    cancel: &Option<Arc<AtomicBool>>,
) -> Result<usize, String> {
    let mut count = 0;
    let mut last_line = 0;
    let mut cursor_idx = initial_line_idx.min(doc.line_starts.len().saturating_sub(1));
    let eof_is_line = !doc.line_starts.is_empty() && !doc.text.ends_with('\n');
    for (i, pos) in positions.enumerate() {
        if i % 1024 == 0 {
            check_cancel(cancel)?;
        }
        // Match the line collector: a synthetic trailing offset is not a physical line.
        if pos == doc.text.len() && !eof_is_line {
            continue;
        }
        let line = doc.line_number_for_offset_from(pos, &mut cursor_idx);
        if line > last_line {
            count += 1;
            last_line = line;
        }
    }
    Ok(count)
}

/// Number of decimal digits of `n` (at least one).
fn decimal_len(mut n: usize) -> usize {
    let mut digits = 1;
    while n >= 10 {
        n /= 10;
        digits += 1;
    }
    digits
}

/// Body of one grep row: the line truncated on a char boundary to `MAX_GREP_LINE_LEN` bytes.
/// The flag tells whether the `…` truncation marker must follow.
fn grep_body(raw_line: &str) -> (&str, bool) {
    if raw_line.len() <= MAX_GREP_LINE_LEN {
        return (raw_line, false);
    }
    let mut end = MAX_GREP_LINE_LEN;
    while !raw_line.is_char_boundary(end) {
        end -= 1;
    }
    (&raw_line[..end], true)
}

/// Append one row directly into `out`: `path:line: body`, `path-line- body` for context lines, or
/// `path:line:ab| body` (context: `ab-`) when `hashlines` is set.
#[allow(clippy::too_many_arguments)]
fn push_grep_row(
    out: &mut String,
    rel_path: &str,
    line: usize,
    sep: char,
    body: &str,
    truncated: bool,
    hashlines: bool,
    raw_line: &str,
) {
    if hashlines {
        let link = if sep == ':' { '|' } else { '-' };
        let _ = write!(out, "{rel_path}:{line}:{}{link} ", line_hash(raw_line));
    } else {
        let _ = write!(out, "{rel_path}{sep}{line}{sep} ");
    }
    out.push_str(body);
    if truncated {
        out.push('…');
    }
}

fn format_search_output(
    docs: &[(&IndexedDoc, &str, &[usize])],
    query: &SearchQuery,
    limit: usize,
    truncated_upstream: bool,
    mut stats: SearchStats,
) -> SearchOutput {
    if docs.is_empty() {
        return SearchOutput {
            text: "No matches found".into(),
            match_count: 0,
            truncated: false,
            match_limit_reached: false,
            bytes_limit_reached: false,
            next_cursor: None,
            stats,
        };
    }

    let mut out = String::with_capacity((limit.min(512) * 80).min(MAX_GREP_BYTES));
    let mut scratch = String::new();
    let mut match_count = 0usize;
    let mut match_limit_reached = truncated_upstream;
    let mut bytes_limit_reached = false;

    'outer: for (doc, rel_path, lines) in docs {
        let total_l = doc.line_count();
        for &ln in *lines {
            if match_count >= limit {
                match_limit_reached = true;
                break 'outer;
            }
            let ctx_start = ln.saturating_sub(query.context).max(1);
            let ctx_end = (ln + query.context).min(total_l);
            for cur_ln in ctx_start..=ctx_end {
                let Some(raw_line) = doc.line_text(cur_ln) else { continue };
                let (body, truncated) = grep_body(raw_line);
                let sep = if cur_ln == ln { ':' } else { '-' };
                // Upper bound on the row: path, separators, at most 20 line-number digits, 2 hash chars.
                let row_bound = rel_path.len() + 20 + 6 + body.len() + 3;
                if out.len() + row_bound + 1 > MAX_GREP_BYTES {
                    // Near the byte cap: format into `scratch` to measure the exact row before committing.
                    scratch.clear();
                    push_grep_row(&mut scratch, rel_path, cur_ln, sep, body, truncated, query.hashlines, raw_line);
                    if out.len() + scratch.len() + 1 > MAX_GREP_BYTES {
                        bytes_limit_reached = true;
                        break 'outer;
                    }
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(&scratch);
                } else {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    push_grep_row(&mut out, rel_path, cur_ln, sep, body, truncated, query.hashlines, raw_line);
                }
            }
            match_count += 1;
        }
    }

    if match_count >= limit {
        match_limit_reached = true;
    }
    let truncated = match_limit_reached || bytes_limit_reached;
    if match_limit_reached && bytes_limit_reached {
        out.push_str(&format!("\n\n[{limit} matches limit reached; 50KB output limit reached]"));
    } else if match_limit_reached {
        out.push_str(&format!("\n\n[{limit} matches limit reached]"));
    } else if bytes_limit_reached {
        out.push_str("\n\n[50KB output limit reached]");
    }
    stats.total_matches = match_count;
    SearchOutput {
        text: out,
        match_count,
        truncated,
        match_limit_reached,
        bytes_limit_reached,
        next_cursor: None,
        stats,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn q_lit(pattern: &str) -> SearchQuery {
        SearchQuery {
            pattern: pattern.to_string(),
            path: None,
            glob: None,
            ignore_case: false,
            literal: true,
            context: 0,
            limit: None,
            files_only: false,
            page: None,
            hashlines: false,
            bypass_index: false,
            cancel: None,
        }
    }

    #[test]
    fn zero_width_regex_at_eof_never_labels_a_nonexistent_line() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("line.c");
        let cases: &[(&[u8], &str, &[usize])] = &[
            (b"", "^$", &[]),
            (b"\xEF\xBB\xBF", "^$", &[]),
            (b"nonempty\n", "^$", &[]),
            (b"nonempty\r\n", r"(?R:^$)", &[]),
            (b"nonempty\n\n", "^$", &[2]),
            (b"nonempty\r\n\r\n", "^$", &[]),
            (b"nonempty\r\n\r\n", r"(?R:^$)", &[2]),
            (b"nonempty\r\n\r\nlast", r"(?R:^$)", &[2]),
            (b"\n", "^$", &[1]),
            (b"nonempty\n", "^", &[1]),
            (b"nonempty\n", "$", &[1]),
            (b"one\nlast", r"\z", &[2]),
            (b"one\nlast\n", r"\z", &[]),
            (b"one\r\nlast\r\n", r"last\r$", &[2]),
        ];
        for (raw, pat, want) in cases {
            fs::write(&file, raw).unwrap();
            let ordered_regex = RegexBuilder::new(pat).multi_line(true).build().unwrap();
            let actual = IndexedDoc::from_disk(dir.path(), file.clone(), DecodePolicy::default(), None, false)
                .map(|doc| collect_doc_matches(&doc, None, Some(&ordered_regex), 1))
                .unwrap_or_default();
            assert_eq!(actual.0, *want, "raw={raw:?} pattern={pat:?}");
            assert!(!actual.1, "phantom EOF inflated the hit limit for raw={raw:?} pattern={pat:?}");
        }
    }

    #[test]
    fn search_engine_full_single_root_budget_and_lru_eviction() {
        // 1. Single root exceeding cap / 4 (2048B) must fit under full 8192B budget
        let single_dir = tempdir().unwrap();
        let body = "TARGET_BUDGET_TOKEN_AA row\n".repeat(120);
        fs::write(single_dir.path().join("budget.c"), body).unwrap();

        let single_engine = SearchEngine::new(8192, 1);
        let out = single_engine.search(single_dir.path(), &q_lit("TARGET_BUDGET_TOKEN_AA")).unwrap();
        assert_eq!(out.stats.mode, "trigram_index");
        assert!(out.stats.index_mem_bytes > 2048, "expected > cap/4, got {}", out.stats.index_mem_bytes);
        assert!(out.stats.index_mem_bytes <= 8192, "exceeded cap, got {}", out.stats.index_mem_bytes);

        // 2. Indexing 5 workspaces evicts LRU while retaining recently re-queried root
        let engine = SearchEngine::new(64 * 1024, 1);
        let dirs: Vec<_> = (0..5)
            .map(|i| {
                let d = tempdir().unwrap();
                fs::write(d.path().join("item.c"), format!("LRU_TOKEN_{i}\n")).unwrap();
                d
            })
            .collect();

        for (i, d) in dirs.iter().take(4).enumerate() {
            let res = engine.search(d.path(), &q_lit(&format!("LRU_TOKEN_{i}"))).unwrap();
            assert_eq!(res.stats.mode, "trigram_index");
        }
        // Bump dirs[0] so dirs[1] becomes the least recently used entry
        let bump = engine.search(dirs[0].path(), &q_lit("LRU_TOKEN_0")).unwrap();
        assert_eq!(bump.stats.mode, "trigram_index");

        let fifth = engine.search(dirs[4].path(), &q_lit("LRU_TOKEN_4")).unwrap();
        assert_eq!(fifth.stats.mode, "trigram_index");

        let key = |p: &Path| normalize_path_key(&canonical_lock_path(p));
        let roots = engine.roots.read();
        assert_eq!(roots.len(), MAX_INDEX_ROOTS);
        assert!(roots.contains_key(&key(dirs[0].path())), "re-queried root should remain warm");
        assert!(roots.contains_key(&key(dirs[4].path())), "newest root should be cached");
        assert!(!roots.contains_key(&key(dirs[1].path())), "LRU root should have been evicted");
    }

    #[test]
    fn extract_required_regex_literals_soundness_and_boundaries() {
        assert_eq!(
            extract_required_regex_literals(r"target_speed\s*=\s*\d+"),
            Some(vec!["target_speed".into()])
        );
        assert_eq!(
            extract_required_regex_literals(r"foo_bar\d+|baz_qux\s+\d+"),
            Some(vec!["foo_bar".into(), "baz_qux".into()])
        );
        assert_eq!(extract_required_regex_literals("foob?"), Some(vec!["foo".into()]));
        assert_eq!(extract_required_regex_literals("(foo|bar)baz"), Some(vec!["baz".into()]));
        assert_eq!(extract_required_regex_literals("(?:alpha|beta)gamma"), None);
        assert_eq!(extract_required_regex_literals("foo?"), None);
        assert_eq!(extract_required_regex_literals("(?i)target_speed"), None);
        assert_eq!(extract_required_regex_literals(r"\Qtarget_speed\E?"), None);
        assert_eq!(extract_required_regex_literals("a+b+c+"), None);
        assert_eq!(extract_required_regex_literals("ab|target_speed"), None);
    }

    #[test]
    fn counted_repetition_quantifiers_never_leak_into_required_literals() {
        // Quantifier digits and commas are syntax, never literal text that a prefilter may require.
        assert_eq!(extract_required_regex_literals("abc{1,2}"), None);
        assert_eq!(extract_required_regex_literals("[A-Z]{2,4}"), None);
        assert_eq!(extract_required_regex_literals(r"foo\s{0,10}bar"), Some(vec!["foo".into()]));
        assert_eq!(extract_required_regex_literals(r"\d{2,5}"), None);
        // A literal directly followed by `{` may still be optional, so only the preceding run is required.
        assert_eq!(extract_required_regex_literals("abcde{2}"), Some(vec!["abcd".into()]));
        assert_eq!(extract_required_regex_literals("abcde{2,}"), Some(vec!["abcd".into()]));
        assert_eq!(extract_required_regex_literals("abcde{2,3}fgh"), Some(vec!["abcd".into()]));
        assert_eq!(extract_required_regex_literals("ab{0,2}cdefgh"), Some(vec!["cdefgh".into()]));
        assert_eq!(extract_required_regex_literals("目标{2}"), Some(vec!["目".into()]));
        // Quantifiers inside a class or group stay scoped to it.
        assert_eq!(extract_required_regex_literals("[a{2}]bcd"), Some(vec!["bcd".into()]));
        assert_eq!(extract_required_regex_literals("(abc{2})defg"), Some(vec!["defg".into()]));
        assert_eq!(extract_required_regex_literals(r"(\d{2,5})"), None);
        // Any branch without a provably literal disables the whole prefilter.
        assert_eq!(extract_required_regex_literals("abc{2}|def{3}"), None);
        // Malformed, unclosed, empty or non-digit repetitions fail safe instead of guessing.
        for malformed in ["abc{2,x}", "abc{2", "abc{", "abc{,2}", "abc{ 2}", "abc{}"] {
            assert_eq!(extract_required_regex_literals(malformed), None, "pattern={malformed:?}");
        }
    }

    /// File rows of either output form (`rel:line: text` or `rel (n)`), sorted by relative path.
    fn sorted_file_rows(txt: &str) -> Vec<String> {
        let mut v: Vec<String> = txt
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty() && !l.starts_with('['))
            .map(|l| match (l.find(':'), l.find(" (")) {
                (Some(c), Some(f)) => &l[..c.min(f)],
                (Some(c), None) => &l[..c],
                (None, Some(f)) => &l[..f],
                (None, None) => l,
            })
            .map(str::to_string)
            .collect();
        v.sort();
        v
    }

    #[test]
    fn counted_repetition_regexes_match_bypass_on_indexed_search() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join("hits.c"),
            "abcd\nabc\nABCDE\nfoobar\nfoo          bar\n42\n12345\n",
        )
        .unwrap();
        fs::write(dir.path().join("miss.c"), "ab\nfoo           bar\n7\na\n").unwrap();
        let (gbk, _, _) = encoding_rs::GBK.encode("// 电机 abcd\r\n// foo bar\r\n");
        fs::write(dir.path().join("gbk_hit.c"), gbk.as_ref()).unwrap();

        let engine = SearchEngine::new(4 * 1024 * 1024, 1);
        for (pat, expected_hits, expected_files) in [
            ("abc{1,2}", vec!["gbk_hit.c:1: // 电机 abcd", "hits.c:1: abcd", "hits.c:2: abc"],
                vec!["gbk_hit.c", "hits.c"]),
            ("[A-Z]{2,4}", vec!["hits.c:3: ABCDE"], vec!["hits.c"]),
            (r"foo\s{0,10}bar", vec!["gbk_hit.c:2: // foo bar", "hits.c:4: foobar", "hits.c:5: foo          bar"],
                vec!["gbk_hit.c", "hits.c"]),
            (r"\d{2,5}", vec!["hits.c:6: 42", "hits.c:7: 12345"], vec!["hits.c"]),
        ] {
            for files_only in [false, true] {
                let mut q_idx = q_lit(pat);
                q_idx.literal = false;
                q_idx.files_only = files_only;
                let mut q_byp = q_idx.clone();
                q_byp.bypass_index = true;
                let indexed = engine.search(dir.path(), &q_idx).unwrap();
                let bypass = engine.search(dir.path(), &q_byp).unwrap();
                assert_eq!(indexed.match_count, bypass.match_count, "pattern={pat} files_only={files_only}");
                assert_eq!(indexed.text, bypass.text, "pattern={pat} files_only={files_only}");
                if files_only {
                    assert_eq!(sorted_file_rows(&indexed.text), expected_files, "pattern={pat}");
                } else {
                    assert_eq!(indexed.text.split('\n').collect::<Vec<_>>(), expected_hits, "pattern={pat}");
                }
            }
        }
        // The one pattern with a provably required literal must take the trigram prefilter path.
        let mut q_tri = q_lit(r"foo\s{0,10}bar");
        q_tri.literal = false;
        assert_eq!(engine.search(dir.path(), &q_tri).unwrap().stats.mode, "trigram_index");
    }

    #[test]
    fn glob_filters_support_negation_root_anchoring_and_braces() {
        let dir = tempdir().unwrap();
        for rel in [
            "a.test.ts",
            "b.ts",
            "z.h",
            "q.txt",
            "src/x.ts",
            "src/sub/y.c",
            "other/src/x.ts",
        ] {
            let p = dir.path().join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "needle\n").unwrap();
        }

        let engine = SearchEngine::new(4 * 1024 * 1024, 1);
        for (glob, expected) in [
            // `!` patterns exclude; with no positive pattern everything else is included.
            ("!*.test.ts", vec!["b.ts", "other/src/x.ts", "q.txt", "src/sub/y.c", "src/x.ts", "z.h"]),
            // A glob containing `/` is anchored to the search root, with or without `./` or `/` prefixes.
            ("src/**", vec!["src/sub/y.c", "src/x.ts"]),
            ("./src/**", vec!["src/sub/y.c", "src/x.ts"]),
            ("/src/**", vec!["src/sub/y.c", "src/x.ts"]),
            ("src/*", vec!["src/x.ts"]),
            ("src/*.ts", vec!["src/x.ts"]),
            // Bare name globs keep matching at any depth; braces expand before classification.
            ("*.ts", vec!["a.test.ts", "b.ts", "other/src/x.ts", "src/x.ts"]),
            ("*.{c,h}", vec!["src/sub/y.c", "z.h"]),
            ("src/**/*.{c,h}", vec!["src/sub/y.c"]),
            // Positive and negative patterns combine: include match AND no exclude match.
            ("{*.ts,!*.test.ts}", vec!["b.ts", "other/src/x.ts", "src/x.ts"]),
        ] {
            for bypass_index in [false, true] {
                for files_only in [false, true] {
                    let q = SearchQuery {
                        pattern: "needle".into(),
                        literal: true,
                        files_only,
                        glob: Some(glob.into()),
                        bypass_index,
                        ..SearchQuery::default()
                    };
                    let out = engine.search(dir.path(), &q).unwrap();
                    assert_eq!(
                        sorted_file_rows(&out.text),
                        expected,
                        "glob={glob:?} bypass={bypass_index} files_only={files_only}: {}",
                        out.text
                    );
                }
            }
        }
    }

    #[test]
    fn indexed_regex_prefilter_matches_bypass_on_utf8_gbk_and_unicode_icase() {
        let dir = tempdir().unwrap();
        let (gbk_bytes, _, _) = encoding_rs::GBK.encode("// 驱动目标 FIND_01\nint target_speed = 42;\n");
        fs::write(dir.path().join("gbk_hit.c"), gbk_bytes.as_ref()).unwrap();
        fs::write(dir.path().join("utf8_hit.c"), "// 驱动目标 FIND_02\nint target_speed = 99;\n").unwrap();
        fs::write(dir.path().join("kelvin.c"), "temp = 300\u{212A}elvin_marker;\n").unwrap();
        fs::write(dir.path().join("miss.c"), "// ordinary noise\nint other_var = 0;\n").unwrap();

        let engine = SearchEngine::new(4 * 1024 * 1024, 1);
        for (pat, ignore_case, expected_files) in [
            (r"target_speed\s*=\s*\d+", false, vec!["gbk_hit.c", "utf8_hit.c"]),
            (r"驱动目标\s+FIND_\d+", false, vec!["gbk_hit.c", "utf8_hit.c"]),
            (r"target_speed|kelvin_marker", true, vec!["gbk_hit.c", "kelvin.c", "utf8_hit.c"]),
            (r"kelvin_marker", true, vec!["kelvin.c"]),
        ] {
            let mut q_idx = q_lit(pat);
            q_idx.literal = false;
            q_idx.ignore_case = ignore_case;
            q_idx.files_only = true;
            q_idx.bypass_index = false;
            let indexed = engine.search(dir.path(), &q_idx).unwrap();

            let mut q_byp = q_idx.clone();
            q_byp.bypass_index = true;
            let bypass = engine.search(dir.path(), &q_byp).unwrap();

            let parse_names = |txt: &str| -> Vec<String> {
                let mut v: Vec<String> = txt
                    .lines()
                    .map(|l| l.trim())
                    .filter(|l| !l.is_empty() && !l.starts_with('['))
                    .map(|l| l.split(" (").next().unwrap_or(l))
                    .map(|l| Path::new(l).file_name().unwrap().to_string_lossy().into_owned())
                    .collect();
                v.sort();
                v
            };
            let idx_files = parse_names(&indexed.text);
            let byp_files = parse_names(&bypass.text);
            assert_eq!(idx_files, expected_files, "indexed mismatch for pattern={pat} icase={ignore_case}");
            assert_eq!(byp_files, expected_files, "bypass mismatch for pattern={pat} icase={ignore_case}");

            let mut q_lines_idx = q_idx.clone();
            q_lines_idx.files_only = false;
            let mut q_lines_byp = q_byp.clone();
            q_lines_byp.files_only = false;
            let lines_idx = engine.search(dir.path(), &q_lines_idx).unwrap();
            let lines_byp = engine.search(dir.path(), &q_lines_byp).unwrap();
            assert_eq!(lines_idx.match_count, lines_byp.match_count, "line count mismatch for pattern={pat}");
            assert_eq!(lines_idx.text, lines_byp.text, "line output mismatch for pattern={pat}");
        }
    }

    /// Reference trigram extraction (sort every raw trigram, then dedup) for equivalence checks.
    fn reference_trigrams(text: &str) -> Vec<u32> {
        let bytes = text.as_bytes();
        if bytes.len() < 3 {
            return Vec::new();
        }
        let mut tris: Vec<u32> = bytes
            .windows(3)
            .map(|w| pack_trigram(w[0].to_ascii_lowercase(), w[1].to_ascii_lowercase(), w[2].to_ascii_lowercase()))
            .collect();
        tris.sort_unstable();
        tris.dedup();
        tris
    }

    #[test]
    fn extract_doc_trigrams_matches_reference_and_keeps_postings_sorted() {
        let samples = [
            "",
            "ab",
            "abc",
            "ABC abc AbC aBc",
            "int target_speed = 42; // 电机控制\r\nint other = 7;\r\n",
            "aaaabbbbccccaaaa\\\0\\\0\"'`~",
        ];
        for text in samples {
            assert_eq!(extract_doc_trigrams(text), reference_trigrams(text), "text={text:?}");
        }

        // Document 0 and 2 share "neenee"; document 1 only has "zzz". Lists stay ascending through
        // the parallel build, `add`, and `remove`, and an emptied posting drops its key.
        let mk = |rel: &str, tris: Vec<u32>| {
            (
                IndexedDoc {
                    abs_path: PathBuf::from(rel),
                    rel_path: rel.to_string(),
                    stamp: FileStamp { size: 1, mtime_ns: 0, dev: 0, ino: 0 },
                    text: Arc::new(String::new()),
                    line_starts: Vec::new(),
                    symbols: Vec::new(),
                    dirty: false,
                    enc_hint: DecodePolicy::default(),
                },
                tris,
            )
        };
        let mut doc0 = reference_trigrams("neenee");
        doc0.extend(reference_trigrams("mmmm"));
        doc0.sort_unstable();
        doc0.dedup();
        let parsed = vec![mk("b.txt", doc0), mk("a.txt", reference_trigrams("zzz")), mk("c.txt", reference_trigrams("neenee"))];
        let mut index = TrigramIndex::build(&parsed, true);
        let nee = pack_trigram(b'n', b'e', b'e');
        let zzz = pack_trigram(b'z', b'z', b'z');
        assert_eq!(index.get(nee), Some(&[0u32, 2][..]));
        assert_eq!(index.get(zzz), Some(&[1u32][..]));
        assert_eq!(index.get(pack_trigram(b'q', b'q', b'q')), None);

        index.add(nee, 3);
        index.add(zzz, 0);
        assert_eq!(index.get(nee), Some(&[0u32, 2, 3][..]));
        assert_eq!(index.get(zzz), Some(&[0u32, 1][..]));
        index.remove(nee, 2);
        index.remove(zzz, 1);
        index.remove(zzz, 0);
        assert_eq!(index.get(nee), Some(&[0u32, 3][..]));
        assert_eq!(index.get(zzz), None, "an emptied posting list drops its key");
    }

    #[test]
    fn candidate_ids_single_branch_is_sorted_and_absent_trigrams_yield_no_candidates() {
        let dir = tempdir().unwrap();
        for (name, body) in [("a.c", "needle_one\nnoise\n"), ("b.c", "nothing here\n"), ("c.c", "needle_two and needle_one\n")] {
            fs::write(dir.path().join(name), body).unwrap();
        }
        let dirty = Arc::new(DirtyState::new(normalize_path_key(dir.path())));
        let cache_cfg = IndexCacheConfig { dir: None, explicit: false };
        let (idx, _) = RootIndex::build(dir.path(), 16 * 1024 * 1024, 1, None, &None, dirty, None, &cache_cfg).unwrap();
        let single = idx.candidate_ids_for_branches(&["needle_one".to_string()]).unwrap();
        assert!(single.windows(2).all(|w| w[0] < w[1]), "single-branch candidates must stay sorted: {single:?}");
        let names: Vec<&str> = single.iter().map(|&id| idx.docs[id as usize].as_ref().unwrap().rel_path.as_str()).collect();
        assert_eq!(names, vec!["a.c", "c.c"]);

        let both = idx.candidate_ids_for_branches(&["needle_one".to_string(), "needle_two".to_string()]).unwrap();
        assert_eq!(both, vec![0, 2], "a.c, c.c");
        assert_eq!(idx.candidate_ids_for_branches(&["absentneedle".to_string()]), Some(Vec::new()));
        assert_eq!(idx.candidate_ids_for_branches(&["ab".to_string()]), None, "< 3 bytes cannot be filtered");
        assert_eq!(idx.candidate_ids_for_branches(&["needle_one".to_string(), "xy".to_string()]), None);
    }

    /// The formatter as implemented before rows were written in place (kept verbatim as the oracle).
    fn reference_format(
        docs: &[(&IndexedDoc, &str, &[usize])],
        query: &SearchQuery,
        limit: usize,
        truncated_upstream: bool,
    ) -> (String, usize, bool, bool) {
        let mut out = String::new();
        let mut match_count = 0usize;
        let mut match_limit_reached = truncated_upstream;
        let mut bytes_limit_reached = false;
        'outer: for (doc, rel_path, lines) in docs {
            let total_l = doc.line_count();
            for &ln in *lines {
                if match_count >= limit {
                    match_limit_reached = true;
                    break 'outer;
                }
                let ctx_start = ln.saturating_sub(query.context).max(1);
                let ctx_end = (ln + query.context).min(total_l);
                for cur_ln in ctx_start..=ctx_end {
                    let Some(raw_line) = doc.line_text(cur_ln) else { continue };
                    let body = if raw_line.len() > MAX_GREP_LINE_LEN {
                        let mut end = MAX_GREP_LINE_LEN;
                        while end > 0 && !raw_line.is_char_boundary(end) { end -= 1; }
                        format!("{}…", &raw_line[..end])
                    } else {
                        raw_line.to_string()
                    };
                    let sep = if cur_ln == ln { ':' } else { '-' };
                    let hsep = if cur_ln == ln { '|' } else { '-' };
                    let row = if query.hashlines {
                        format!("{rel_path}:{cur_ln}:{}{hsep} {body}", line_hash(raw_line))
                    } else {
                        format!("{rel_path}{sep}{cur_ln}{sep} {body}")
                    };
                    if out.len() + row.len() + 1 > MAX_GREP_BYTES {
                        bytes_limit_reached = true;
                        break 'outer;
                    }
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(&row);
                }
                match_count += 1;
            }
        }
        if match_limit_reached && bytes_limit_reached {
            out.push_str(&format!("\n\n[{limit} matches limit reached; 50KB output limit reached]"));
        } else if match_limit_reached {
            out.push_str(&format!("\n\n[{limit} matches limit reached]"));
        } else if bytes_limit_reached {
            out.push_str("\n\n[50KB output limit reached]");
        }
        (out, match_count, match_limit_reached, bytes_limit_reached)
    }

    #[test]
    fn in_place_row_formatting_is_byte_identical_to_the_reference() {
        let dir = tempdir().unwrap();
        // Multibyte characters straddle the 500-byte truncation point; lines mix widths (2, 3 and 4 bytes).
        let wide = "电机控制".repeat(40);
        let mut docs: Vec<IndexedDoc> = Vec::new();
        for i in 0..6 {
            let path = dir.path().join(format!("src/dir_{i}/file_{i}.ts"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut body = String::new();
            for ln in 0..90 {
                body.push_str(&format!("{ln}: prefix é {} 🚀 needle_{i} tail {}\r\n", "x".repeat((ln * 7 + i) % 40), wide));
            }
            fs::write(&path, body).unwrap();
            docs.push(IndexedDoc::from_disk(dir.path(), path, DecodePolicy::default(), None, false).unwrap());
        }
        let hits: Vec<Vec<usize>> = docs.iter().map(|d| (1..=d.line_count()).step_by(7).collect()).collect();
        let refs: Vec<(&IndexedDoc, &str, &[usize])> = hits.iter().enumerate().map(|(i, h)| (&docs[i], docs[i].rel_path.as_str(), h.as_slice())).collect();
        for context in [0usize, 1, 2] {
            for hashlines in [false, true] {
                for (limit, truncated_upstream) in [(usize::MAX, false), (20, false), (5, true)] {
                    let query = SearchQuery { context, hashlines, ..q_lit("needle") };
                    let out = format_search_output(&refs, &query, limit, truncated_upstream, SearchStats {
                        mode: "test".into(), indexed_files: 0, candidates_checked: 0, total_matches: 0, elapsed_us: 0, index_mem_bytes: 0,
                    });
                    let (text, count, match_limit, bytes_limit) = reference_format(&refs, &query, limit, truncated_upstream);
                    assert_eq!(out.text, text, "context={context} hashlines={hashlines} limit={limit}");
                    assert_eq!((out.match_count, out.match_limit_reached, out.bytes_limit_reached), (count, match_limit, bytes_limit));
                    assert_eq!(out.stats.total_matches, count);
                }
            }
        }
        // The no-match early return is preserved as well.
        let empty = format_search_output(&[], &q_lit("needle"), 10, false, SearchStats {
            mode: "test".into(), indexed_files: 0, candidates_checked: 0, total_matches: 0, elapsed_us: 0, index_mem_bytes: 0,
        });
        assert_eq!(empty.text, "No matches found");
        assert!(!empty.truncated);
    }

    #[test]
    fn live_stamp_matches_fs_metadata_and_detects_external_changes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("stamp.txt");
        fs::write(&path, "line one\n").unwrap();
        let via_fs = fs::metadata(&path).map(|m| FileStamp::from_meta(&m)).unwrap();
        assert_eq!(live_file_stamp(&path), Some(via_fs));
        let doc = Arc::new(IndexedDoc::from_disk(dir.path(), path.clone(), DecodePolicy::default(), None, false).unwrap());
        assert_eq!(docs_are_current(&[Arc::clone(&doc)], true), vec![true]);
        // A different size and mtime without touching the indexed snapshot is an external change.
        std::thread::sleep(Duration::from_millis(30));
        fs::write(&path, "line one\nline two appended\n").unwrap();
        assert_eq!(docs_are_current(&[Arc::clone(&doc)], true), vec![false]);
        assert_eq!(live_file_stamp(&path), fs::metadata(&path).ok().map(|m| FileStamp::from_meta(&m)));
        assert_eq!(live_file_stamp(&dir.path().join("missing")), None);
    }

    fn utf16_body(little_endian: bool, text: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(text.len() * 2);
        for unit in text.encode_utf16() {
            out.extend_from_slice(&if little_endian { unit.to_le_bytes() } else { unit.to_be_bytes() });
        }
        out
    }

    #[test]
    fn utf16_prefilter_finds_bom_files_in_bypass_and_large_file_scans() {
        let dir = tempdir().unwrap();
        let utf16 = |little: bool, text: &str| -> Vec<u8> {
            let mut out = if little { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
            out.extend_from_slice(&utf16_body(little, text));
            out
        };
        fs::write(dir.path().join("le_hit.txt"), utf16(true, "plain\n// 电机控制 needle_le\r\nend")).unwrap();
        fs::write(dir.path().join("be_hit.txt"), utf16(false, "plain\n// 驱动目标 needle_be\r\nend")).unwrap();
        fs::write(dir.path().join("le_miss.txt"), utf16(true, "plain\n// nothing relevant here at all\r\nend")).unwrap();
        // > 2 MiB UTF-16 large file: only scanned live, so it exercises the prefilter on big inputs.
        let mut big = utf16(true, &"filler line with no keywords at all\n".repeat(60_000));
        big.extend_from_slice(&utf16_body(true, "// 电机控制 in a large file\n"));
        big.extend_from_slice(&utf16_body(true, &"trailing filler line\n".repeat(20_000)));
        assert!(big.len() as u64 > MAX_INDEX_FILE_BYTES);
        fs::write(dir.path().join("big_le.txt"), &big).unwrap();
        fs::write(dir.path().join("ascii_miss.txt"), "just ascii noise\n").unwrap();

        let engine = SearchEngine::default();
        for (pattern, ignore_case, expected) in [
            ("电机控制", false, vec!["big_le.txt:60001: // 电机控制 in a large file", "le_hit.txt:2: // 电机控制 needle_le"]),
            ("驱动目标", false, vec!["be_hit.txt:2: // 驱动目标 needle_be"]),
            ("NEEDLE_LE", true, vec!["le_hit.txt:2: // 电机控制 needle_le"]),
            ("needle_be", false, vec!["be_hit.txt:2: // 驱动目标 needle_be"]),
            ("absentneedle", false, vec![]),
        ] {
            let mut indexed = q_lit(pattern);
            indexed.ignore_case = ignore_case;
            let mut bypass = indexed.clone();
            bypass.bypass_index = true;
            let a = engine.search(dir.path(), &indexed).unwrap();
            let b = engine.search(dir.path(), &bypass).unwrap();
            assert_eq!(a.stats.mode, "trigram_index");
            let rows = |t: &str| -> Vec<String> {
                if t == "No matches found" {
                    return Vec::new();
                }
                t.lines().filter(|l| !l.starts_with('[')).map(str::to_string).collect()
            };
            assert_eq!(rows(&a.text), expected, "pattern={pattern}");
            // Indexed and bypass output stay byte-identical, including the > 2 MiB UTF-16 row.
            assert_eq!(a.text, b.text, "pattern={pattern}");
            assert_eq!(a.match_count, b.match_count);
        }
    }
}
