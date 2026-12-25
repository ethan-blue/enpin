//! Cooperative cross-process single-file `wx` lock 100% interoperable with Node `src/file-lock.ts`.
//!
//! - Uses the exact same `<lockRoot>/<sha256(canonicalKey)[..32]>.lock` path as Node `src/file-lock.ts`.
//! - Derives lock-root user identity from OS APIs (`GetUserNameW` / `geteuid`+`getpwuid_r`) instead of spoofable env vars.
//! - Uses `OpenOptions::create_new(true)` (`O_CREAT | O_EXCL` / `CREATE_NEW`) for atomic claim.
//! - Pins single-file identities (and bounded small Windows batches <= 64 keys with fresh tokens)
//!   to avoid redundant reopen AV scans, closing large batch descriptors before entering the critical section.
//! - Verifies exact 64-bit OS `FileIdentity` `(dev, ino)` AND exact owner bytes before unlinking on release.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_LOCK_TIMEOUT_MS: u64 = 10_000;

static IN_PROCESS_LOCKS: std::sync::OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    std::sync::OnceLock::new();

fn process_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    IN_PROCESS_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Exact 64-bit OS file identity `(dev, ino)` plus hardlink count `nlink` (matches Node `BigInt` stat identity).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
    pub nlink: u64,
}

#[cfg(unix)]
pub fn file_identity_for_file(file: &fs::File) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        nlink: meta.nlink(),
    })
}

#[cfg(windows)]
pub fn file_identity_for_file(file: &fs::File) -> Option<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let handle = file.as_raw_handle();
    if handle.is_null() {
        return None;
    }
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(handle as _, &mut info) == 0 {
            return None;
        }
        let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        Some(FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino,
            nlink: info.nNumberOfLinks as u64,
        })
    }
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity_for_file(_file: &fs::File) -> Option<FileIdentity> {
    None
}

#[cfg(unix)]
pub fn file_identity_for_path(path: &Path) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() {
        return None;
    }
    Some(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        nlink: meta.nlink(),
    })
}

#[cfg(windows)]
pub(crate) fn is_windows_transient_code(code: u32) -> bool {
    // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32),
    // ERROR_LOCK_VIOLATION (33), ERROR_DELETE_PENDING (303).
    matches!(code, 5 | 32 | 33 | 303)
}

#[cfg(windows)]
pub(crate) fn is_windows_transient_io_err(err: &std::io::Error) -> bool {
    err.raw_os_error()
        .is_some_and(|code| is_windows_transient_code(code as u32))
}

/// Encode a Windows path as a NUL-terminated UTF-16 slice using a stack buffer for ordinary paths,
/// automatically promoting long paths (>= 248 UTF-16 code units) to verbatim `\\?\` / `\\?\UNC\`
/// form so Win32 APIs never fail with `ERROR_PATH_NOT_FOUND` on deep worktrees.
/// Returns `None` if the path contains an embedded NUL code unit.
#[cfg(windows)]
pub(crate) fn with_windows_wide_path<R>(path: &Path, f: impl FnOnce(&[u16]) -> R) -> Option<R> {
    use std::os::windows::ffi::OsStrExt;

    let mut stack = [0u16; 512];
    let mut heap: Vec<u16> = Vec::new();
    let mut len = 0usize;
    for u in path.as_os_str().encode_wide() {
        if u == 0 {
            return None;
        }
        if heap.is_empty() && len + 1 < stack.len() {
            stack[len] = u;
            len += 1;
        } else {
            if heap.is_empty() {
                heap.extend_from_slice(&stack[..len]);
            }
            heap.push(u);
            len += 1;
        }
    }

    let is_verbatim = if heap.is_empty() {
        len >= 4
            && stack[0] == b'\\' as u16
            && stack[1] == b'\\' as u16
            && stack[2] == b'?' as u16
            && stack[3] == b'\\' as u16
    } else {
        len >= 4
            && heap[0] == b'\\' as u16
            && heap[1] == b'\\' as u16
            && heap[2] == b'?' as u16
            && heap[3] == b'\\' as u16
    };

    if !is_verbatim && len >= 248 {
        let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        let mut raw: Vec<u16> = Vec::with_capacity(len + 16);
        for u in abs.as_os_str().encode_wide() {
            if u == 0 {
                return None;
            }
            raw.push(if u == b'/' as u16 { b'\\' as u16 } else { u });
        }
        let already_verbatim = raw.len() >= 4
            && raw[0] == b'\\' as u16
            && raw[1] == b'\\' as u16
            && raw[2] == b'?' as u16
            && raw[3] == b'\\' as u16;
        if already_verbatim {
            raw.push(0);
            return Some(f(&raw));
        }
        let is_unc = raw.len() >= 2 && raw[0] == b'\\' as u16 && raw[1] == b'\\' as u16;
        let is_drive = raw.len() >= 3
            && raw[0] < 128
            && (raw[0] as u8).is_ascii_alphabetic()
            && raw[1] == b':' as u16
            && raw[2] == b'\\' as u16;
        let mut extended = Vec::with_capacity(raw.len() + 9);
        if is_unc {
            for b in b"\\\\?\\UNC\\" {
                extended.push(*b as u16);
            }
            extended.extend_from_slice(&raw[2..]);
        } else if is_drive {
            for b in b"\\\\?\\" {
                extended.push(*b as u16);
            }
            extended.extend_from_slice(&raw);
        } else {
            extended = raw;
        }
        extended.push(0);
        return Some(f(&extended));
    }

    if heap.is_empty() {
        stack[len] = 0;
        Some(f(&stack[..len + 1]))
    } else {
        heap.push(0);
        Some(f(&heap))
    }
}

#[cfg(windows)]
pub fn file_identity_for_path(path: &Path) -> Option<FileIdentity> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    with_windows_wide_path(path, |wide| unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            0, // metadata-only query requires zero read/write access rights (skips AV data scans)
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(handle, &mut info);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        // Never follow symlinks when querying target identity.
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            if fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(true) {
                return None;
            }
        }
        let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        Some(FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino,
            nlink: info.nNumberOfLinks as u64,
        })
    })?
}

/// Query and cache the real physical volume serial for ASCII drive letters `A..=Z`.
/// Virtual `subst` drives (`\??\...`) cache `None` so callers fall back to `GetFinalPathNameByHandleW`.
#[cfg(windows)]
fn cached_real_drive_serial(drive_upper: u8) -> Option<u32> {
    use windows_sys::Win32::Storage::FileSystem::{GetVolumeInformationW, QueryDosDeviceW};
    if !drive_upper.is_ascii_uppercase() {
        return None;
    }
    let idx = (drive_upper - b'A') as usize;
    static DRIVE_CACHE: OnceLock<Mutex<[Option<Option<u32>>; 26]>> = OnceLock::new();
    let cache = DRIVE_CACHE.get_or_init(|| Mutex::new([None; 26]));
    if let Some(entry) = cache.lock()[idx] {
        return entry;
    }
    let dev_name: [u16; 3] = [drive_upper as u16, b':' as u16, 0];
    let mut target_buf = [0u16; 260];
    let qlen = unsafe { QueryDosDeviceW(dev_name.as_ptr(), target_buf.as_mut_ptr(), target_buf.len() as u32) } as usize;
    let serial = if qlen >= 4 && target_buf[0] == b'\\' as u16 && target_buf[1] == b'?' as u16 && target_buf[2] == b'?' as u16 && target_buf[3] == b'\\' as u16 {
        // `subst` virtual drive: always resolve via GetFinalPathNameByHandleW.
        None
    } else if qlen > 0 {
        let root: [u16; 4] = [drive_upper as u16, b':' as u16, b'\\' as u16, 0];
        let mut ser = 0u32;
        let ok = unsafe {
            GetVolumeInformationW(
                root.as_ptr(),
                std::ptr::null_mut(),
                0,
                &mut ser,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            )
        };
        if ok != 0 && ser != 0 { Some(ser) } else { None }
    } else {
        None
    };
    cache.lock()[idx] = Some(serial);
    serial
}

/// Fast canonical path resolution (~2us via `FileNameInfo`) when `hint_path` lies on the same
/// physical non-`subst` volume as `id.dev`, falling back to `GetFinalPathNameByHandleW` otherwise.
#[cfg(windows)]
pub fn canonical_path_from_handle_fast(
    file: &fs::File,
    hint_path: &Path,
    id: Option<FileIdentity>,
) -> Option<PathBuf> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{FileNameInfo, GetFileInformationByHandleEx};

    if let Some(fid) = id {
        let hint_str = hint_path.to_str();
        if let Some(s) = hint_str {
            let trimmed = s.strip_prefix(r"\\?\").unwrap_or(s);
            let b = trimmed.as_bytes();
            if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
                let drive_upper = b[0].to_ascii_uppercase();
                if cached_real_drive_serial(drive_upper) == Some(fid.dev as u32) {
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
                            let mut u16s = [0u16; 520];
                            u16s[0] = drive_upper as u16;
                            u16s[1] = b':' as u16;
                            for i in 0..u16_count {
                                u16s[2 + i] = u16::from_le_bytes([name_buf[4 + i * 2], name_buf[5 + i * 2]]);
                            }
                            // FileNameInfo may preserve an 8.3 alias. Resolve the normalized
                            // handle path so Node realpath and Rust share one lock key.
                            if u16s[2] == b'\\' as u16 && !u16s[..2 + u16_count].contains(&(b'~' as u16)) {
                                use std::os::windows::ffi::OsStringExt;
                                return Some(PathBuf::from(std::ffi::OsString::from_wide(&u16s[..2 + u16_count])));
                            }
                        }
                    }
                }
            }
        }
    }
    canonical_path_from_handle(file)
}

/// Extract normalized DOS canonical path directly from an open Windows file handle without re-opening.
#[cfg(windows)]
pub fn canonical_path_from_handle(file: &fs::File) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;

    let mut stack_buf = [0u16; 512];
    let len = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle() as _, stack_buf.as_mut_ptr(), stack_buf.len() as u32, 0)
    } as usize;
    if len == 0 {
        return None;
    }
    let slice: Vec<u16> = if len < stack_buf.len() {
        stack_buf[..len].to_vec()
    } else {
        let mut heap_buf = vec![0u16; len + 1];
        let len2 = unsafe {
            GetFinalPathNameByHandleW(file.as_raw_handle() as _, heap_buf.as_mut_ptr(), heap_buf.len() as u32, 0)
        } as usize;
        if len2 == 0 || len2 >= heap_buf.len() {
            return None;
        }
        heap_buf.truncate(len2);
        heap_buf
    };
    let os = std::ffi::OsString::from_wide(&slice);
    Some(strip_windows_verbatim(Path::new(&os)))
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity_for_path(_path: &Path) -> Option<FileIdentity> {
    None
}

pub fn normalize_path_key(path: &Path) -> String {
    let raw = strip_windows_verbatim(path);
    #[cfg(windows)]
    {
        raw.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw.to_string_lossy().into_owned()
    }
}

pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

/// Reject write paths that traverse `..` through a missing parent directory (`missing/../file`),
/// which could otherwise produce an ambiguous lock key relative to the resolved target.
/// Normal resolvable `existing/../file` paths are normalized and permitted.
pub fn validate_writable_path(abs_path: &Path) -> Result<PathBuf, String> {
    let mut prefix = PathBuf::new();
    let comps: Vec<Component<'_>> = abs_path.components().collect();
    for (idx, comp) in comps.iter().enumerate() {
        match comp {
            Component::Prefix(p) => prefix.push(p.as_os_str()),
            Component::RootDir => prefix.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::Normal(seg) => {
                prefix.push(seg);
            }
            Component::ParentDir => {
                // If any ancestor preceding `..` does not exist on disk (or is a symlink we cannot safely resolve),
                // refuse the ambiguous traversal before acquiring locks or mutating disk.
                let meta = fs::symlink_metadata(&prefix).map_err(|_| {
                    format!(
                        "[AMBIGUOUS_PATH; not_applied] Refused path with unresolvable parent traversal before '..': {}",
                        abs_path.display()
                    )
                })?;
                if !meta.is_dir() && !meta.file_type().is_symlink() {
                    return Err(format!(
                        "[AMBIGUOUS_PATH; not_applied] Refused path traversing '..' through non-directory: {}",
                        abs_path.display()
                    ));
                }
                let resolved = fs::canonicalize(&prefix).map_err(|_| {
                    format!(
                        "[AMBIGUOUS_PATH; not_applied] Cannot resolve parent directory before '..': {}",
                        abs_path.display()
                    )
                })?;
                prefix = strip_windows_verbatim(&resolved);
                if !prefix.pop() && idx + 1 < comps.len() {
                    return Err(format!(
                        "[AMBIGUOUS_PATH; not_applied] Invalid '..' above filesystem root: {}",
                        abs_path.display()
                    ));
                }
            }
        }
    }
    Ok(prefix)
}

/// Resolve the deepest existing ancestor via `canonicalize` and re-attach remaining segments,
/// matching `canonicalLockPath` in `src/file-lock.ts`.
pub fn canonical_lock_path(abs_path: &Path) -> PathBuf {
    crate::phase::scope("lock:canonicalize", || canonical_lock_path_inner(abs_path))
}

/// Fast Windows canonicalization for an existing file or directory without MountPointManager RPC:
/// opens with `desired_access = 0` following reparse points (identical to `fs::canonicalize`) and
/// resolves via `FileNameInfo` when the object resides on a real non-`subst` physical volume.
#[cfg(windows)]
fn fast_canonicalize_existing_windows(path: &Path) -> Option<PathBuf> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_EXISTING,
    };

    with_windows_wide_path(path, |wide| {
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let file = unsafe { fs::File::from_raw_handle(handle as _) };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle as _, &mut info) } == 0 {
            return None;
        }
        let id = FileIdentity {
            dev: info.dwVolumeSerialNumber as u64,
            ino: ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64),
            nlink: info.nNumberOfLinks as u64,
        };
        canonical_path_from_handle_fast(&file, path, Some(id))
    })?
}

fn canonical_lock_path_inner(abs_path: &Path) -> PathBuf {
    let normalized = validate_writable_path(abs_path).unwrap_or_else(|_| abs_path.to_path_buf());
    let mut cur = normalized.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        #[cfg(windows)]
        if let Some(real) = fast_canonicalize_existing_windows(&cur) {
            let mut out = real;
            for seg in tail.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        if let Ok(real) = fs::canonicalize(&cur) {
            let mut out = strip_windows_verbatim(&real);
            for seg in tail.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        match (cur.file_name().map(|s| s.to_os_string()), cur.parent().map(|p| p.to_path_buf())) {
            (Some(name), Some(parent)) if parent != cur => {
                tail.push(name);
                cur = parent;
            }
            _ => return strip_windows_verbatim(&normalized),
        }
    }
}

pub fn canonical_lock_key(abs_path: &Path) -> String {
    normalize_path_key(&canonical_lock_path(abs_path))
}

fn hex_encode(digest: &[u8], out_len: usize) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(out_len);
    s.extend(digest.iter().flat_map(|&b| [HEX[(b >> 4) as usize] as char, HEX[(b & 0x0f) as usize] as char]));
    s
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex_encode(&digest, 64)
}

/// Pure user tag shared with Node `lockUserTag()`: `<name>:<uid>` with a passwd entry, `uid:<uid>` without.
fn user_tag_for(uid: i64, name: Option<&str>) -> String {
    match name {
        Some(name) => format!("{name}:{uid}"),
        None => format!("uid:{uid}"),
    }
}

/// Query OS-authoritative `username:uid` tag matching Node's `os.userInfo()` (`uid=-1` on Windows).
fn os_user_tag() -> String {
    #[cfg(unix)]
    {
        unsafe {
            let uid = libc::geteuid();
            let mut pwd: libc::passwd = std::mem::zeroed();
            let mut buf = vec![0u8; 4096];
            let mut result: *mut libc::passwd = std::ptr::null_mut();
            let rc = libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut result,
            );
            let name = (rc == 0 && !result.is_null() && !pwd.pw_name.is_null()).then(|| {
                std::ffi::CStr::from_ptr(pwd.pw_name)
                    .to_string_lossy()
                    .into_owned()
            });
            return user_tag_for(uid as i64, name.as_deref());
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;
        let mut buf = vec![0u16; 256];
        let mut len: u32 = buf.len() as u32;
        let ok = unsafe { GetUserNameW(buf.as_mut_ptr(), &mut len) };
        let name = if ok != 0 && len > 1 {
            String::from_utf16_lossy(&buf[..(len as usize - 1)])
        } else {
            std::env::var("USERNAME").unwrap_or_else(|_| "user".into())
        };
        // Node reports uid -1 on Windows; the env fallback never invents a uid.
        return user_tag_for(-1, Some(&name));
    }
    #[cfg(not(any(unix, windows)))]
    {
        let user = std::env::var("USER").unwrap_or_else(|_| "user".into());
        user_tag_for(-1, Some(&user))
    }
}

/// Query cached OS-authoritative `<digest16>` tag matching Node's `os.userInfo()` (`uid=-1` on Windows).
fn os_user_root_suffix() -> &'static str {
    static DIGEST: OnceLock<String> = OnceLock::new();
    DIGEST.get_or_init(|| sha256_hex(&os_user_tag())[..16].to_string())
}

/// Public per-user 16-hex OS identity digest shared with the local daemon endpoint naming.
pub fn os_user_digest16() -> &'static str {
    os_user_root_suffix()
}

static DEFAULT_LOCK_ROOT_CACHE: OnceLock<(PathBuf, String, String)> = OnceLock::new();

fn default_cross_process_lock_root_cached() -> &'static (PathBuf, String, String) {
    DEFAULT_LOCK_ROOT_CACHE.get_or_init(|| {
        let p = std::env::temp_dir().join(format!("pi-charset-locks-{}", os_user_root_suffix()));
        let k = normalize_path_key(&p);
        let h = sha256_hex(&k)[..16].to_string();
        (p, k, h)
    })
}

fn default_cross_process_lock_root() -> PathBuf {
    default_cross_process_lock_root_cached().0.clone()
}

/// Exact lock root directory matching Node `getCrossProcessLockRoot()` in `src/file-lock.ts`.
pub fn cross_process_lock_root() -> PathBuf {
    if let Ok(v) = std::env::var("ENPIN_LOCK_DIR").or_else(|_| std::env::var("PI_CHARSET_LOCK_DIR")) {
        let t = v.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    default_cross_process_lock_root()
}

pub fn lock_claim_path_for_key(canonical_key: &str) -> PathBuf {
    let hash = &sha256_hex(canonical_key)[..32];
    cross_process_lock_root().join(format!("{hash}.lock"))
}

/// Fast non-mutating probe checking whether neither an in-process guard nor an on-disk `.lock`
/// claim is currently held for `canonical_key`. Used strictly as a negative filter to avoid
/// spawning speculative temp-file staging while another thread or process owns the lock.
#[cfg(windows)]
pub(crate) fn is_lock_likely_uncontended(canonical_key: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
    use windows_sys::Win32::Storage::FileSystem::{GetFileAttributesW, INVALID_FILE_ATTRIBUTES};

    if let Some(arc) = process_locks().lock().get(canonical_key) {
        if arc.is_locked() {
            return false;
        }
    }
    let claim_path = lock_claim_path_for_key(canonical_key);
    let mut stack = [0u16; 512];
    let mut heap: Vec<u16> = Vec::new();
    let mut len = 0usize;
    for u in claim_path.as_os_str().encode_wide() {
        if u == 0 {
            return false;
        }
        if heap.is_empty() && len + 1 < stack.len() {
            stack[len] = u;
            len += 1;
        } else {
            if heap.is_empty() {
                heap.extend_from_slice(&stack[..len]);
            }
            heap.push(u);
            len += 1;
        }
    }
    let ptr = if heap.is_empty() {
        stack[len] = 0;
        stack.as_ptr()
    } else {
        heap.push(0);
        heap.as_ptr()
    };
    let attrs = unsafe { GetFileAttributesW(ptr) };
    if attrs != INVALID_FILE_ATTRIBUTES {
        return false;
    }
    let err = unsafe { GetLastError() };
    err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND
}

struct HeldOsLock {
    #[cfg(windows)]
    kernel_mutex: Option<HeldKernelMutex>,
    file_claim: Option<HeldFileClaim>,
}

#[cfg(windows)]
struct HeldKernelMutex {
    handle: *mut std::ffi::c_void,
    cached: bool,
    /// `WAIT_ABANDONED`: the previous owning thread terminated without releasing the mutex.
    abandoned: bool,
}

#[cfg(windows)]
struct CachedLockMeta {
    mutex_handle: *mut std::ffi::c_void,
    claim_path: PathBuf,
    key_hash32: String,
    wakeup_event_name: Arc<Vec<u16>>,
    pinned_owner_bytes: Arc<Vec<u8>>,
}
#[cfg(windows)]
unsafe impl Send for CachedLockMeta {}
#[cfg(windows)]
unsafe impl Sync for CachedLockMeta {}

#[cfg(windows)]
static LOCK_META_CACHE: OnceLock<Mutex<HashMap<(String, String), Arc<CachedLockMeta>>>> = OnceLock::new();

#[cfg(windows)]
fn acquire_windows_lock_meta(
    root: &Path,
    canonical_key: &str,
    timeout_ms: u64,
) -> Result<(HeldKernelMutex, Arc<CachedLockMeta>), String> {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{CreateMutexW, WaitForSingleObject};

    let default_cached = default_cross_process_lock_root_cached();
    let is_default_root = root == default_cached.0.as_path() || normalize_path_key(root) == default_cached.1;
    let (root_key_owned, root_hash16_owned);
    let (root_key, root_hash16): (&str, &str) = if is_default_root {
        (&default_cached.1, &default_cached.2)
    } else {
        root_key_owned = normalize_path_key(root);
        root_hash16_owned = sha256_hex(&root_key_owned)[..16].to_string();
        (&root_key_owned, &root_hash16_owned)
    };

    let cache = LOCK_META_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let (meta, cached) = {
        let mut map = cache.lock();
        if let Some(entry) = map.get(&(root_key.to_string(), canonical_key.to_string())) {
            (Arc::clone(entry), true)
        } else {
            let key_hash32 = sha256_hex(canonical_key)[..32].to_string();
            let name: Vec<u16> = format!("Local\\pi-charset-lock-v2-{root_hash16}-{key_hash32}")
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
            if h.is_null() {
                return Err(format!("CreateMutexW failed: {}", std::io::Error::last_os_error()));
            }
            let claim_path = root.join(format!("{key_hash32}.lock"));
            let wakeup_event_name = Arc::new(wakeup_event_name_for_claim(&claim_path));
            let (nonce, epoch_ms) = process_owner();
            let pid = std::process::id();
            let token_full = sha256_hex(&format!("{pid}:{nonce}:0:{canonical_key}"));
            let token = &token_full[..24];
            let pinned_owner_bytes = Arc::new(
                format!(r#"{{"pid":{pid},"token":"{token}","createdAt":{epoch_ms},"mutex":true}}"#)
                    .into_bytes(),
            );
            let entry = Arc::new(CachedLockMeta {
                mutex_handle: h,
                claim_path,
                key_hash32,
                wakeup_event_name,
                pinned_owner_bytes,
            });
            if map.len() < 2048 {
                map.insert((root_key.to_string(), canonical_key.to_string()), Arc::clone(&entry));
                (entry, true)
            } else {
                (entry, false)
            }
        }
    };
    let h = meta.mutex_handle;
    let wait = unsafe { WaitForSingleObject(h, timeout_ms.min(u32::MAX as u64) as u32) };
    if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
        return Ok((
            HeldKernelMutex { handle: h, cached, abandoned: wait == WAIT_ABANDONED },
            meta,
        ));
    }
    if !cached {
        unsafe { CloseHandle(h); }
    }
    if wait == WAIT_TIMEOUT {
        return Err(format!(
            "[LOCK_BUSY; not_applied] Timed out after {timeout_ms}ms waiting for cooperative kernel lock."
        ));
    }
    Err(format!("WaitForSingleObject failed (code={wait}): {}", std::io::Error::last_os_error()))
}


#[cfg(windows)]
fn wakeup_event_name_for_claim(claim_path: &Path) -> Vec<u16> {
    let digest = sha256_hex(&claim_path.to_string_lossy().to_lowercase());
    format!("Local\\pi-charset-lock-ev-{}", &digest[..32])
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn signal_lock_wakeup(event_name: &[u16]) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE};
    unsafe {
        // OpenEventW fails in ~2us with zero kernel object allocation when no waiter is sleeping.
        let h = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
        if !h.is_null() {
            SetEvent(h);
            CloseHandle(h);
        }
    }
}

impl Drop for HeldOsLock {
    fn drop(&mut self) {
        crate::phase::scope("lock:os_unlock", || {
            // Release any file claim BEFORE releasing the Windows kernel mutex so the next waiter
            // never observes a leftover `.lock` file.
            drop(self.file_claim.take());
            #[cfg(windows)]
            if let Some(m) = self.kernel_mutex.take() {
                unsafe {
                    windows_sys::Win32::System::Threading::ReleaseMutex(m.handle);
                    if !m.cached {
                        windows_sys::Win32::Foundation::CloseHandle(m.handle);
                    }
                }
            }
        });
    }
}

struct HeldFileClaim {
    claim_path: PathBuf,
    owner_bytes: Vec<u8>,
    _pin: Option<fs::File>,
    identity: FileIdentity,
    #[cfg(windows)]
    expected_vol_rel_lower: Option<String>,
    #[cfg(windows)]
    wakeup_event_name: Arc<Vec<u16>>,
}

/// Fast handle-only check proving `pin` is still bound to `expected_vol_rel_lower`, has link count 1,
/// is not delete-pending, and matches `expected_identity` and `expected_len` — zero `CreateFileW`.
#[cfg(windows)]
fn verify_pinned_claim_handle(
    pin: &fs::File,
    claim_path: &Path,
    expected_identity: FileIdentity,
    expected_len: usize,
    expected_vol_rel_lower: Option<&str>,
) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileNameInfo, FileStandardInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_STANDARD_INFO,
    };

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(pin.as_raw_handle() as _, &mut info) } == 0 {
        return false;
    }
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0 {
        return false;
    }
    let cur_dev = info.dwVolumeSerialNumber as u64;
    let cur_ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
    let cur_size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
    if cur_dev != expected_identity.dev
        || cur_ino != expected_identity.ino
        || info.nNumberOfLinks != 1
        || cur_size != expected_len as u64
    {
        return false;
    }
    let mut std_info: FILE_STANDARD_INFO = unsafe { std::mem::zeroed() };
    if unsafe {
        GetFileInformationByHandleEx(
            pin.as_raw_handle() as _,
            FileStandardInfo,
            (&mut std_info as *mut FILE_STANDARD_INFO).cast(),
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
    } == 0
        || std_info.DeletePending != 0
    {
        return false;
    }
    if let Some(expected_rel) = expected_vol_rel_lower {
        let mut name_buf = [0u8; 1040];
        let ok = unsafe {
            GetFileInformationByHandleEx(
                pin.as_raw_handle() as _,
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
                let live_rel = String::from_utf16_lossy(&u16s[..u16_count]).to_lowercase();
                // FileNameInfo can retain a DOS short name while canonicalize expands it.
                // On mismatch verify the original path by identity before deleting by handle.
                if live_rel == expected_rel {
                    return true;
                }
            }
        }
    }
    file_identity_for_path(claim_path) == Some(expected_identity)
}

impl Drop for HeldFileClaim {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            use std::io::Seek;
            use std::os::windows::io::{AsRawHandle, FromRawHandle};
            use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
            use windows_sys::Win32::Storage::FileSystem::{
                CreateFileW, FileDispositionInfo, FileDispositionInfoEx,
                GetFileInformationByHandle, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
                DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
                FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
                FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX, FILE_FLAG_OPEN_REPARSE_POINT,
                FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ,
                FILE_SHARE_WRITE, OPEN_EXISTING,
            };

            let mut released = false;
            if let Some(mut pin) = self._pin.take() {
                // Handle-only identity + DeletePending + FileNameInfo verification avoids a second
                // CreateFileW while still detecting renames, replacements, hardlinks, and edits.
                if verify_pinned_claim_handle(
                    &pin,
                    &self.claim_path,
                    self.identity,
                    self.owner_bytes.len(),
                    self.expected_vol_rel_lower.as_deref(),
                ) && pin.rewind().is_ok()
                {
                    let mut stack_buf = [0u8; 256];
                    let owner_matches = if self.owner_bytes.len() < stack_buf.len() {
                        let max_read = self.owner_bytes.len() + 1;
                        let mut total = 0usize;
                        let mut ok = true;
                        while total < max_read {
                            match pin.read(&mut stack_buf[total..max_read]) {
                                Ok(0) => break,
                                Ok(n) => total += n,
                                Err(_) => {
                                    ok = false;
                                    break;
                                }
                            }
                        }
                        ok && total == self.owner_bytes.len() && &stack_buf[..total] == self.owner_bytes.as_slice()
                    } else {
                        let mut cur_bytes = Vec::with_capacity(self.owner_bytes.len() + 1);
                        (&mut pin).take(self.owner_bytes.len() as u64 + 1).read_to_end(&mut cur_bytes).is_ok()
                            && cur_bytes == self.owner_bytes
                    };
                    if owner_matches {
                        let disp_ex = FILE_DISPOSITION_INFO_EX {
                            Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
                        };
                        let marked = unsafe {
                            SetFileInformationByHandle(
                                pin.as_raw_handle() as _,
                                FileDispositionInfoEx,
                                &disp_ex as *const _ as *const _,
                                std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                            )
                        };
                        if marked == 0 {
                            let disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
                            unsafe {
                                SetFileInformationByHandle(
                                    pin.as_raw_handle() as _,
                                    FileDispositionInfo,
                                    &disp as *const _ as *const _,
                                    std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                                )
                            };
                        }
                        released = true;
                    }
                }
                drop(pin);
            } else {
                // Retry transient Windows sharing/access errors (e.g. AV scanner briefly holding a
                // batch `.lock` claim) so a batch release never leaks an orphaned `.lock` file.
                let mut handle = INVALID_HANDLE_VALUE;
                for &delay in &[0u64, 2, 5, 10, 20, 40] {
                    if delay > 0 {
                        std::thread::sleep(Duration::from_millis(delay));
                    }
                    let Some(h) = with_windows_wide_path(&self.claim_path, |wide| unsafe {
                        CreateFileW(
                            wide.as_ptr(),
                            FILE_READ_DATA | FILE_READ_ATTRIBUTES | DELETE,
                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            std::ptr::null(),
                            OPEN_EXISTING,
                            FILE_FLAG_OPEN_REPARSE_POINT,
                            std::ptr::null_mut(),
                        )
                    }) else {
                        break;
                    };
                    if h != INVALID_HANDLE_VALUE && !h.is_null() {
                        handle = h;
                        break;
                    }
                    let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
                    if !is_windows_transient_code(err) {
                        break;
                    }
                }
                if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
                    let mut reopened = unsafe { fs::File::from_raw_handle(handle as _) };
                    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
                    let ok = unsafe { GetFileInformationByHandle(reopened.as_raw_handle() as _, &mut info) };
                    if ok != 0
                        && (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) == 0
                    {
                        let cur_dev = info.dwVolumeSerialNumber as u64;
                        let cur_ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
                        if self.identity.dev == cur_dev && self.identity.ino == cur_ino {
                            let mut cur_bytes = Vec::with_capacity(self.owner_bytes.len() + 1);
                            if (&mut reopened).take(self.owner_bytes.len() as u64 + 1).read_to_end(&mut cur_bytes).is_ok()
                                && cur_bytes == self.owner_bytes
                            {
                                let disp_ex = FILE_DISPOSITION_INFO_EX {
                                    Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
                                };
                                let marked = unsafe {
                                    SetFileInformationByHandle(
                                        reopened.as_raw_handle() as _,
                                        FileDispositionInfoEx,
                                        &disp_ex as *const _ as *const _,
                                        std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                                    )
                                };
                                if marked == 0 {
                                    let disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
                                    unsafe {
                                        SetFileInformationByHandle(
                                            reopened.as_raw_handle() as _,
                                            FileDispositionInfo,
                                            &disp as *const _ as *const _,
                                            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
                                        )
                                    };
                                }
                                released = true;
                            }
                        }
                    }
                    drop(reopened);
                }
            }
            if released {
                signal_lock_wakeup(&self.wakeup_event_name);
            }
        }
        #[cfg(not(windows))]
        {
            #[cfg(unix)]
            let opened = {
                use std::os::unix::fs::OpenOptionsExt;
                OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&self.claim_path)
            };
            #[cfg(not(unix))]
            let opened = fs::File::open(&self.claim_path);
            if let Ok(mut f) = opened {
                let is_reg = f.metadata().map(|m| m.is_file()).unwrap_or(false);
                let id_ok = file_identity_for_file(&f)
                    .is_some_and(|cur| self.identity.dev == cur.dev && self.identity.ino == cur.ino);
                if is_reg && id_ok {
                    let mut cur_bytes = Vec::with_capacity(self.owner_bytes.len());
                    if f.read_to_end(&mut cur_bytes).is_ok() && cur_bytes == self.owner_bytes {
                        drop(f);
                        let _ = fs::remove_file(&self.claim_path);
                    }
                }
            }
        }
    }
}

// Stable records can be reused while an open descriptor pins the original file identity.
// Batch claims use an acquisition counter so the callback can run with zero lock descriptors.
static PROCESS_OWNER: OnceLock<(u64, u64)> = OnceLock::new();
static CLAIM_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn process_owner() -> (u64, u64) {
    use std::hash::{BuildHasher, Hasher};
    *PROCESS_OWNER.get_or_init(|| {
        let nonce = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let epoch_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        (nonce, epoch_ms)
    })
}

static ENSURED_LOCK_ROOT: std::sync::OnceLock<Mutex<HashMap<PathBuf, Option<String>>>> =
    std::sync::OnceLock::new();

#[cfg(windows)]
fn canonical_vol_rel_lower(dir: &Path) -> Option<String> {
    let real = fs::canonicalize(dir).ok()?;
    let stripped = strip_windows_verbatim(&real);
    let s = stripped.to_string_lossy().to_lowercase();
    let b = s.as_bytes();
    if b.len() >= 3 && b[1] == b':' && b[2] == b'\\' {
        Some(s[2..].trim_end_matches('\\').to_string())
    } else {
        None
    }
}

/// Fast revalidation of a cached lock root on Windows with ONE attribute query.
/// `Some(true)`: a directory without `FILE_ATTRIBUTE_REPARSE_POINT`, which always satisfies
/// `is_dir() && !file_type().is_symlink()` (a name-surrogate reparse point always carries that
/// attribute). `Some(false)`: not a directory. `None`: query failed or the entry is a reparse
/// point, so the caller must fall back to the exact `symlink_metadata` predicate.
#[cfg(windows)]
fn lock_root_plain_directory(root: &Path) -> Option<bool> {
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, INVALID_FILE_ATTRIBUTES,
    };

    let attrs = with_windows_wide_path(root, |wide| unsafe { GetFileAttributesW(wide.as_ptr()) })?;
    if attrs == INVALID_FILE_ATTRIBUTES {
        return None;
    }
    if attrs & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Some(false);
    }
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return None;
    }
    Some(true)
}

fn ensure_lock_root_cached(root: &Path) -> Result<Option<String>, String> {
    let map = ENSURED_LOCK_ROOT.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(vol_rel) = map.lock().get(root).cloned() {
        #[cfg(windows)]
        let safe = match lock_root_plain_directory(root) {
            Some(plain) => plain,
            None => fs::symlink_metadata(root).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink()),
        };
        #[cfg(not(windows))]
        let safe = fs::symlink_metadata(root).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink());
        if safe {
            return Ok(vol_rel);
        }
        map.lock().remove(root);
    }
    fs::create_dir_all(root).map_err(|e| format!("Failed creating lock root {}: {e}", root.display()))?;
    let meta = fs::symlink_metadata(root)
        .map_err(|e| format!("Cannot inspect lock root {}: {e}", root.display()))?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(format!("[LOCK_INVARIANT_FAILED; not_applied] Unsafe lock root: {}", root.display()));
    }
    #[cfg(windows)]
    let vol_rel = canonical_vol_rel_lower(root);
    #[cfg(not(windows))]
    let vol_rel: Option<String> = None;
    map.lock().insert(root.to_path_buf(), vol_rel.clone());
    Ok(vol_rel)
}

/// True when `bytes` is a claim record written under the Windows kernel mutex (`"mutex": true`) by another pid.
/// Only such a record is removable after WAIT_ABANDONED; legacy records and our own pid never qualify.
#[cfg(any(windows, test))]
fn is_abandoned_mutex_claim(bytes: &[u8], self_pid: u32) -> bool {
    match serde_json::from_slice::<serde_json::Value>(bytes) {
        Ok(serde_json::Value::Object(map)) => {
            map.get("mutex") == Some(&serde_json::Value::Bool(true))
                && matches!(map.get("pid"), Some(serde_json::Value::Number(n))
                    if n.as_u64().is_some_and(|pid| pid > 0 && pid != self_pid as u64))
        }
        _ => false,
    }
}

/// Remove one stale claim left by a writer that terminated while owning the Windows kernel mutex.
/// Inspection and deletion use the same handle: a symlink, directory, hard link, or concurrently replaced
/// claim at the same name is never deleted. Returns whether an abandoned claim was removed.
#[cfg(windows)]
fn remove_abandoned_mutex_claim(claim_path: &Path, self_pid: u32) -> bool {
    use std::io::Read;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_FLAG_DELETE,
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, FileDispositionInfo, FileDispositionInfoEx, OPEN_EXISTING,
    };

    let Some(handle) = with_windows_wide_path(claim_path, |wide| unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_DATA | FILE_READ_ATTRIBUTES | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    }) else {
        return false;
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return false;
    }
    let mut file = unsafe { fs::File::from_raw_handle(handle as _) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0
        || (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0
        || info.nNumberOfLinks != 1
    {
        return false;
    }
    // One extra byte detects an oversized record without trusting an untrusted size.
    let mut bytes = Vec::new();
    if (&mut file).take(4097).read_to_end(&mut bytes).is_err()
        || bytes.is_empty()
        || bytes.len() > 4096
        || !is_abandoned_mutex_claim(&bytes, self_pid)
    {
        return false;
    }
    let disp_ex = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    let mut marked = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as _,
            FileDispositionInfoEx,
            &disp_ex as *const _ as *const _,
            std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    };
    if marked == 0 {
        let disp = FILE_DISPOSITION_INFO { DeleteFile: 1 };
        marked = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as _,
                FileDispositionInfo,
                &disp as *const _ as *const _,
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
    }
    marked != 0
}

fn acquire_os_lock(
    root: &Path,
    canonical_key: &str,
    timeout_ms: u64,
    pin_identity: bool,
) -> Result<HeldOsLock, String> {
    acquire_os_lock_inner(root, canonical_key, timeout_ms, pin_identity, pin_identity)
}

fn acquire_os_lock_inner(
    root: &Path,
    canonical_key: &str,
    timeout_ms: u64,
    stable_token: bool,
    pin_handle: bool,
) -> Result<HeldOsLock, String> {
    // One shared deadline bounds the Windows kernel-mutex wait AND the file-claim retry
    // loop below; computing a fresh deadline per stage could block for up to 2x timeout_ms.
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);

    // A mutex cannot exclude legacy or file-only clients that arrive after acquisition.
    // Keep the disk claim for the entire critical section on every backend.
    #[cfg(windows)]
    let (kernel_mutex, abandoned, lock_meta) = {
        // The mutex wait consumes the REMAINING budget of the shared deadline so the
        // file-claim loop below never restarts the clock with a second full timeout.
        let mutex_timeout_ms = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
        let (m, meta) = acquire_windows_lock_meta(root, canonical_key, mutex_timeout_ms)?;
        let abandoned = m.abandoned;
        (Some(m), abandoned, meta)
    };

    // Guard so if file-claim acquisition fails we always release the kernel mutex cleanly.
    #[cfg(windows)]
    struct MutexGuard(Option<HeldKernelMutex>);
    #[cfg(windows)]
    impl Drop for MutexGuard {
        fn drop(&mut self) {
            if let Some(m) = self.0.take() {
                unsafe {
                    windows_sys::Win32::System::Threading::ReleaseMutex(m.handle);
                    if !m.cached {
                        windows_sys::Win32::Foundation::CloseHandle(m.handle);
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    let mut mutex_guard = MutexGuard(kernel_mutex);

    #[cfg(windows)]
    let (claim_path, key_hash32) = (lock_meta.claim_path.clone(), lock_meta.key_hash32.as_str());
    #[cfg(not(windows))]
    let hash = sha256_hex(canonical_key);
    #[cfg(not(windows))]
    let claim_path = root.join(format!("{}.lock", &hash[..32]));

    let root_vol_rel = ensure_lock_root_cached(root)?;
    #[cfg(windows)]
    let expected_vol_rel_lower = root_vol_rel.map(|prefix| format!("{prefix}\\{key_hash32}.lock"));
    #[cfg(not(windows))]
    let _ = root_vol_rel;
    let pid = std::process::id();
    #[cfg(windows)]
    let owner_bytes = if stable_token {
        lock_meta.pinned_owner_bytes.as_ref().clone()
    } else {
        let (nonce, epoch_ms) = process_owner();
        let sequence = CLAIM_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let token_full = sha256_hex(&format!("{pid}:{nonce}:{sequence}:{canonical_key}"));
        let token = &token_full[..24];
        format!(r#"{{"pid":{pid},"token":"{token}","createdAt":{epoch_ms},"mutex":true}}"#).into_bytes()
    };
    #[cfg(not(windows))]
    let owner_bytes = {
        let (nonce, epoch_ms) = process_owner();
        let sequence = if stable_token { 0 } else { CLAIM_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) };
        let token_full = sha256_hex(&format!("{pid}:{nonce}:{sequence}:{canonical_key}"));
        let token = &token_full[..24];
        format!(r#"{{"pid":{pid},"token":"{token}","createdAt":{epoch_ms}}}"#).into_bytes()
    };

    // WAIT_ABANDONED is kernel proof that the previous mutex owner terminated abnormally. A claim tagged
    // "mutex":true is written under that mutex and unlinked before it is released, so it is stale once the
    // owner is gone. Recover it exactly once; legacy claims and normal acquisitions never trigger removal.
    #[cfg(windows)]
    if abandoned {
        crate::phase::scope("lock:recover_abandoned_claim", || remove_abandoned_mutex_claim(&claim_path, pid));
    }

    let mut backoff_ms: u64 = 1;
    let mut retry_iter: u64 = 0;
    #[cfg(windows)]
    let wakeup_event_name = Arc::clone(&lock_meta.wakeup_event_name);
    #[cfg(windows)]
    let mut wait_event: *mut std::ffi::c_void = std::ptr::null_mut();

    #[cfg(windows)]
    struct EventGuard(*mut std::ffi::c_void);
    #[cfg(windows)]
    impl Drop for EventGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0); }
            }
        }
    }
    #[cfg(windows)]
    let mut _event_guard = EventGuard(std::ptr::null_mut());

    loop {
        let mut open_opts = OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
            use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_ATTRIBUTE_TEMPORARY};

            open_opts.attributes(FILE_ATTRIBUTE_TEMPORARY);
            if pin_handle {
                // Read the owner and delete by handle when releasing this same claim.
                open_opts.access_mode(GENERIC_READ | GENERIC_WRITE | DELETE);
            }
        }
        match open_opts.open(&claim_path) {
            Ok(mut f) => {
                let identity = file_identity_for_file(&f)
                    .filter(|id| id.ino != 0)
                    .ok_or_else(|| format!("Cannot verify lock file identity: {}", claim_path.display()))?;
                if let Err(e) = f.write_all(&owner_bytes) {
                    if file_identity_for_path(&claim_path) == Some(identity) {
                        let _ = fs::remove_file(&claim_path);
                    }
                    return Err(format!("Failed writing lock claim: {e}"));
                }
                let pin = pin_handle.then_some(f);
                return Ok(HeldOsLock {
                    #[cfg(windows)]
                    kernel_mutex: mutex_guard.0.take(),
                    file_claim: Some(HeldFileClaim {
                        claim_path,
                        owner_bytes,
                        identity,
                        _pin: pin,
                        #[cfg(windows)]
                        expected_vol_rel_lower,
                        #[cfg(windows)]
                        wakeup_event_name,
                    }),
                });
            }
            Err(e) => {
                use std::io::ErrorKind;
                if e.kind() == ErrorKind::NotFound {
                    if let Some(map) = ENSURED_LOCK_ROOT.get() {
                        map.lock().remove(root);
                    }
                    let _ = fs::create_dir_all(root);
                    continue;
                }
                #[cfg(windows)]
                let win_transient = is_windows_transient_io_err(&e);
                #[cfg(not(windows))]
                let win_transient = false;
                let retryable = win_transient
                    || matches!(e.kind(), ErrorKind::AlreadyExists | ErrorKind::PermissionDenied);
                if !retryable {
                    return Err(format!("Lock acquisition failed for {}: {e}", claim_path.display()));
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err(format!(
                        "[LOCK_BUSY; not_applied] Timed out after {timeout_ms}ms waiting for cooperative lock ({}).",
                        claim_path.file_name().unwrap_or_default().to_string_lossy()
                    ));
                }
                let remaining_ms = deadline.saturating_duration_since(now).as_millis() as u64;
                let jitter = (pid as u64).wrapping_add(retry_iter) % 3;
                retry_iter = retry_iter.wrapping_add(1);
                let wait_ms = backoff_ms.saturating_add(jitter).min(remaining_ms.max(1));
                #[cfg(windows)]
                {
                    use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
                    if wait_event.is_null() {
                        wait_event = unsafe {
                            CreateEventW(std::ptr::null(), 0 /* auto-reset */, 0, wakeup_event_name.as_ptr())
                        };
                        _event_guard.0 = wait_event;
                    }
                    if !wait_event.is_null() {
                        // Event-driven wakeup: unblocks in ~10us when another Rust writer releases the claim,
                        // while still falling back to bounded backoff when an external/Node writer holds it.
                        unsafe { WaitForSingleObject(wait_event, wait_ms as u32); }
                    } else {
                        std::thread::sleep(Duration::from_millis(wait_ms));
                    }
                }
                #[cfg(not(windows))]
                {
                    std::thread::sleep(Duration::from_millis(wait_ms));
                }
                backoff_ms = (backoff_ms * 16 / 10).clamp(1, 32);
            }
        }
    }
}

fn lock_timeout_ms() -> u64 {
    std::env::var("ENPIN_LOCK_TIMEOUT_MS").or_else(|_| std::env::var("PI_CHARSET_LOCK_TIMEOUT_MS"))
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_LOCK_TIMEOUT_MS)
}

/// Non-blocking single-key fast lock: immediately returns `Ok(None)` if either the in-process
/// mutex or OS cross-process lock is contended, without sleeping or blocking the calling thread.
pub fn try_with_locked_canonical_key<T, F>(key: &str, f: F) -> Result<Option<T>, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let arc = {
        let mut map = process_locks().lock();
        map.entry(key.to_string()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    };
    let Some(_in_proc_guard) = arc.try_lock() else {
        return Ok(None);
    };
    let root = cross_process_lock_root();
    let _os_guard = match crate::phase::scope("lock:os_claim", || {
        acquire_os_lock(&root, key, 0, true)
    }) {
        Ok(g) => g,
        Err(e) if e.starts_with("[LOCK_BUSY;") => return Ok(None),
        Err(e) => return Err(e),
    };
    crate::phase::scope("lock:held_scope", f).map(Some)
}

/// Acquire in-process + cross-process cooperative locks in strict sorted canonical-key order (deadlock-free).
pub fn with_locked_canonical_keys<T, F>(raw_keys: &[String], f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let mut keys = raw_keys.to_vec();
    keys.sort();
    keys.dedup();

    // Acquire in-process mutexes in sorted order first so intra-process contention doesn't hit disk.
    let arcs: Vec<Arc<Mutex<()>>> = {
        let mut map = process_locks().lock();
        keys.iter()
            .map(|k| map.entry(k.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone())
            .collect()
    };
    let mut _in_proc_guards = Vec::with_capacity(arcs.len());
    for a in &arcs {
        _in_proc_guards.push(a.lock());
    }

    let timeout = lock_timeout_ms();
    let stable_token = keys.len() == 1;
    // On Windows, pin creator handles for bounded batches (<= 64 files) while still assigning
    // fresh tokens per acquisition; this eliminates synchronous AV scans on lock-file reopen
    // during release without risking descriptor exhaustion on very large batches.
    #[cfg(windows)]
    let pin_handle = keys.len() <= 64;
    #[cfg(not(windows))]
    let pin_handle = keys.len() == 1;
    let mut _os_guards = Vec::with_capacity(keys.len());
    for k in &keys {
        _os_guards.push(crate::phase::scope("lock:os_claim", || {
            acquire_os_lock_inner(
                &cross_process_lock_root(),
                k,
                timeout,
                stable_token,
                pin_handle,
            )
        })?);
    }

    crate::phase::scope("lock:held_scope", f)
}

/// Acquire in-process + cross-process cooperative locks in strict sorted canonical-key order (deadlock-free).
pub fn with_path_locks<T, F>(paths: &[PathBuf], f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let mut keys: Vec<String> = Vec::with_capacity(paths.len());
    for p in paths {
        let validated = validate_writable_path(p)?;
        keys.push(canonical_lock_key(&validated));
    }
    with_locked_canonical_keys(&keys, f)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::Seek;

    #[test]
    fn single_lock_keeps_creator_handle_and_releases_claim() {
        let root = tempfile::tempdir().unwrap();
        let mut held = acquire_os_lock(root.path(), "key", 0, true).unwrap();
        let fc = held.file_claim.as_mut().unwrap();
        let claim_path = fc.claim_path.clone();
        let owner_bytes = fc.owner_bytes.clone();
        let pin = fc._pin.as_mut().unwrap();
        assert_eq!(pin.stream_position().unwrap(), owner_bytes.len() as u64);
        assert_eq!(fs::read(&claim_path).unwrap(), owner_bytes);

        let err = acquire_os_lock(root.path(), "key", 0, true).err().unwrap();
        assert!(err.starts_with("[LOCK_BUSY;"));

        drop(held);
        assert!(!claim_path.exists());
        let reacquired = acquire_os_lock(root.path(), "key", 0, true).unwrap();
        drop(reacquired);
        assert!(!claim_path.exists());
    }

    #[test]
    fn claim_release_rechecks_identity_when_handle_spelling_differs() {
        let root = tempfile::tempdir().unwrap();
        let mut held = acquire_os_lock(root.path(), "alias", 0, true).unwrap();
        let claim = held.file_claim.as_mut().unwrap();
        let path = claim.claim_path.clone();
        // Exercise the alias fallback even on volumes with 8.3 names disabled.
        claim.expected_vol_rel_lower = Some(r"\users\runner~1\temp\alias.lock".into());
        drop(held);
        assert!(!path.exists());
        drop(acquire_os_lock(root.path(), "alias", 0, true).unwrap());
        assert!(!path.exists());
    }

    #[test]
    fn single_lock_preserves_claim_with_appended_owner_bytes() {
        let root = tempfile::tempdir().unwrap();
        let held = acquire_os_lock(root.path(), "key", 0, true).unwrap();
        let fc = held.file_claim.as_ref().unwrap();
        let claim_path = fc.claim_path.clone();
        let mut modified = fc.owner_bytes.clone();
        modified.push(b'\n');
        fs::write(&claim_path, &modified).unwrap();

        drop(held);
        assert_eq!(fs::read(&claim_path).unwrap(), modified);
    }

    #[test]
    fn single_lock_preserves_same_bytes_at_replaced_claim_path() {
        let root = tempfile::tempdir().unwrap();
        let held = acquire_os_lock(root.path(), "key", 0, true).unwrap();
        let fc = held.file_claim.as_ref().unwrap();
        let claim_path = fc.claim_path.clone();
        let displaced_path = root.path().join("displaced.lock");
        let owner_bytes = fc.owner_bytes.clone();
        let identity = fc.identity;
        fs::rename(&claim_path, &displaced_path).unwrap();
        fs::write(&claim_path, &owner_bytes).unwrap();
        assert_ne!(file_identity_for_path(&claim_path), Some(identity));

        drop(held);
        assert_eq!(fs::read(&claim_path).unwrap(), owner_bytes);
        assert_eq!(fs::read(&displaced_path).unwrap(), owner_bytes);
    }

    #[test]
    fn mutex_and_claim_waits_share_one_deadline() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject, INFINITE};

        // External state: the kernel mutex is held ~250ms while the claim file exists for
        // the whole window. A shared 600ms deadline must time out near 600ms; per-stage
        // deadlines would wait ~250ms (mutex) + 600ms (claim) ~= 850ms.
        let root = tempfile::tempdir().unwrap();
        let key = "deadline";
        let hash = sha256_hex(key);
        let claim_path = root.path().join(format!("{}.lock", &hash[..32]));
        fs::write(&claim_path, b"externally held claim").unwrap();
        let root_hash16 = sha256_hex(&normalize_path_key(root.path()))[..16].to_string();
        let mutex_name: Vec<u16> = format!("Local\\pi-charset-lock-v2-{root_hash16}-{}", &hash[..32])
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let holder_ready = Arc::new(AtomicBool::new(false));
        let holder = {
            let holder_ready = Arc::clone(&holder_ready);
            let mutex_name = mutex_name.clone();
            std::thread::spawn(move || {
                unsafe {
                    let h = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
                    assert!(!h.is_null());
                    assert_eq!(WaitForSingleObject(h, INFINITE), WAIT_OBJECT_0);
                    holder_ready.store(true, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(250));
                    assert_ne!(ReleaseMutex(h), 0);
                    CloseHandle(h);
                }
            })
        };
        while !holder_ready.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(1));
        }

        let started = Instant::now();
        let err = acquire_os_lock(root.path(), key, 600, true).err().unwrap();
        let elapsed = started.elapsed();
        assert!(err.starts_with("[LOCK_BUSY;"), "{err}");
        // ~600ms plus scheduling/backoff slack; never ~250ms + 600ms from a doubled deadline.
        assert!(elapsed < Duration::from_millis(700), "shared deadline violated: {elapsed:?}");
        holder.join().unwrap();
    }

    #[test]
    fn canonical_path_from_handle_fast_matches_full_and_uncontended_probe_tracks_claims() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("sub").join("deep");
        fs::create_dir_all(&nested).unwrap();
        let target = nested.join("电机_check.c");
        fs::write(&target, b"int x = 1;\n").unwrap();

        let f = fs::File::open(&target).unwrap();
        let fast = canonical_path_from_handle_fast(&f, &target, file_identity_for_file(&f)).unwrap();
        let full = canonical_path_from_handle(&f).unwrap();
        assert_eq!(normalize_path_key(&fast), normalize_path_key(&full));

        let key = canonical_lock_key(&target);
        assert!(is_lock_likely_uncontended(&key));

        // While in-process + OS lock is held, probe MUST report contended.
        with_locked_canonical_keys(&[key.clone()], || {
            assert!(!is_lock_likely_uncontended(&key));
            Ok(())
        })
        .unwrap();
        assert!(is_lock_likely_uncontended(&key));

        // External legacy `.lock` file on disk alone MUST also report contended.
        let claim = lock_claim_path_for_key(&key);
        if let Some(parent) = claim.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&claim, b"{\"pid\":999999,\"token\":\"ext\",\"createdAt\":1}").unwrap();
        let uncontended = is_lock_likely_uncontended(&key);
        let _ = fs::remove_file(&claim);
        assert!(!uncontended);
        assert!(is_lock_likely_uncontended(&key));
    }

    fn claim_path_for(root: &Path, key: &str) -> PathBuf {
        root.join(format!("{}.lock", &sha256_hex(key)[..32]))
    }

    /// Named mutex derived exactly as `acquire_os_lock` does for a non-default lock root.
    fn mutex_name_for(root: &Path, key: &str) -> Vec<u16> {
        let root_hash16 = sha256_hex(&normalize_path_key(root))[..16].to_string();
        format!("Local\\pi-charset-lock-v2-{root_hash16}-{}", &sha256_hex(key)[..32])
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect()
    }

    struct PinnedMutex(*mut std::ffi::c_void);
    impl Drop for PinnedMutex {
        fn drop(&mut self) {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0); }
        }
    }

    /// Keep the named mutex object alive while a doomed thread acquires it and exits without ReleaseMutex,
    /// so the kernel reports WAIT_ABANDONED to the next waiter exactly as after a crashed writer.
    fn abandon_kernel_mutex(mutex_name: &[u16]) -> PinnedMutex {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{CreateMutexW, WaitForSingleObject, INFINITE};
        let keeper = unsafe { CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr()) };
        assert!(!keeper.is_null());
        let name: Vec<u16> = mutex_name.to_vec();
        let owner = std::thread::spawn(move || unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            assert!(!h.is_null());
            assert_eq!(WaitForSingleObject(h, INFINITE), WAIT_OBJECT_0);
            // Exiting the owning thread without ReleaseMutex abandons the mutex.
        });
        owner.join().unwrap();
        PinnedMutex(keeper)
    }

    #[test]
    fn abandoned_mutex_recovers_stale_mutex_claim_from_crashed_writer() {
        let root = tempfile::tempdir().unwrap();
        let key = "abandoned-recovery";
        let claim_path = claim_path_for(root.path(), key);
        let _keeper = abandon_kernel_mutex(&mutex_name_for(root.path(), key));
        fs::write(&claim_path, br#"{"pid":999999,"token":"crashed","createdAt":1,"mutex":true}"#).unwrap();

        let started = Instant::now();
        let held = acquire_os_lock(root.path(), key, 10_000, true).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5), "stale claim was not recovered promptly");
        let fc = held.file_claim.as_ref().unwrap();
        let owner = String::from_utf8_lossy(&fc.owner_bytes).into_owned();
        assert!(owner.contains(&format!(r#""pid":{},"#, std::process::id())), "{owner}");
        assert!(owner.contains(r#""mutex":true"#), "{owner}");
        assert_eq!(fs::read(&claim_path).unwrap(), fc.owner_bytes);
        drop(held);
        assert!(!claim_path.exists());
    }

    #[test]
    fn abandoned_mutex_never_removes_legacy_own_pid_or_linked_claims() {
        let root = tempfile::tempdir().unwrap();
        let own_pid = std::process::id();
        let cases: Vec<(&str, Vec<u8>, bool)> = vec![
            ("legacy", br#"{"pid":999999,"token":"legacy","createdAt":1}"#.to_vec(), false),
            ("own-pid", format!(r#"{{"pid":{own_pid},"token":"own","createdAt":1,"mutex":true}}"#).into_bytes(), false),
            ("malformed", b"{not json".to_vec(), false),
            ("string-pid", br#"{"pid":"999999","token":"str","createdAt":1,"mutex":true}"#.to_vec(), false),
            ("hardlinked", br#"{"pid":999999,"token":"hard","createdAt":1,"mutex":true}"#.to_vec(), true),
        ];
        for (name, bytes, hardlink) in cases {
            let claim_path = claim_path_for(root.path(), name);
            fs::write(&claim_path, &bytes).unwrap();
            let twin = root.path().join(format!("{name}.twin"));
            if hardlink {
                fs::hard_link(&claim_path, &twin).unwrap();
            }
            let _keeper = abandon_kernel_mutex(&mutex_name_for(root.path(), name));
            let err = acquire_os_lock(root.path(), name, 150, true).err().unwrap();
            assert!(err.starts_with("[LOCK_BUSY;"), "{name}: {err}");
            assert_eq!(fs::read(&claim_path).unwrap(), bytes, "{name}");
            if hardlink {
                fs::remove_file(&twin).unwrap();
            }
            fs::remove_file(&claim_path).unwrap();
        }
    }

    #[test]
    fn normal_acquisition_never_steals_live_mutex_claim() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject, INFINITE};

        let root = tempfile::tempdir().unwrap();
        let key = "live-mutex-writer";
        let claim_path = claim_path_for(root.path(), key);
        let ready = Arc::new(AtomicBool::new(false));
        let holder = {
            let ready = Arc::clone(&ready);
            let mutex_name = mutex_name_for(root.path(), key);
            let claim_path = claim_path.clone();
            std::thread::spawn(move || unsafe {
                let h = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
                assert!(!h.is_null());
                assert_eq!(WaitForSingleObject(h, INFINITE), WAIT_OBJECT_0);
                fs::write(&claim_path, br#"{"pid":999999,"token":"live","createdAt":1,"mutex":true}"#).unwrap();
                ready.store(true, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(400));
                fs::remove_file(&claim_path).unwrap();
                assert_ne!(ReleaseMutex(h), 0);
                CloseHandle(h);
            })
        };
        while !ready.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(1));
        }

        // Short timeout: the live claim tagged "mutex":true must survive untouched (LOCK_BUSY).
        let err = acquire_os_lock(root.path(), key, 150, true).err().unwrap();
        assert!(err.starts_with("[LOCK_BUSY;"), "{err}");
        assert!(claim_path.exists());

        // Long timeout: acquisition proceeds only after the live writer releases the mutex and its claim.
        let started = Instant::now();
        let held = acquire_os_lock(root.path(), key, 10_000, true).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(100));
        drop(held);
        holder.join().unwrap();
        assert!(!claim_path.exists());
    }
}

#[cfg(test)]
mod user_tag_tests {
    use super::*;

    // test/review-safety-locks.test.ts asserts these identical tags and digests from Node `lockUserTag()`.
    #[test]
    fn user_tag_and_root_digest_match_node_lock_user_tag() {
        assert_eq!(user_tag_for(1000, Some("alice")), "alice:1000");
        // No passwd entry (Docker `--user 1000:1000` without /etc/passwd) must yield `uid:<uid>` on POSIX.
        assert_eq!(user_tag_for(1000, None), "uid:1000");
        // Windows reports uid -1 and never invents a uid in the env fallback.
        assert_eq!(user_tag_for(-1, Some("runner")), "runner:-1");
        assert_eq!(&sha256_hex("alice:1000")[..16], "d0439b5e0bc6fa70");
        assert_eq!(&sha256_hex("uid:1000")[..16], "abeaaca75e2bf8bc");
        assert_eq!(&sha256_hex("runner:-1")[..16], "f63184f45cba5fc8");
        // The live OS tag always drives the default root suffix.
        assert_eq!(&sha256_hex(&os_user_tag())[..16], os_user_digest16());
    }

    #[test]
    fn abandoned_claim_predicate_requires_mutex_flag_and_foreign_integer_pid() {
        assert!(is_abandoned_mutex_claim(br#"{"pid":999999,"token":"x","createdAt":1,"mutex":true}"#, 1));
        assert!(!is_abandoned_mutex_claim(br#"{"pid":999999,"token":"x","createdAt":1}"#, 1), "legacy");
        assert!(!is_abandoned_mutex_claim(br#"{"pid":1,"token":"x","createdAt":1,"mutex":true}"#, 1), "own pid");
        assert!(!is_abandoned_mutex_claim(br#"{"pid":0,"token":"x","createdAt":1,"mutex":true}"#, 1), "pid 0");
        assert!(!is_abandoned_mutex_claim(br#"{"pid":"999999","token":"x","createdAt":1,"mutex":true}"#, 1), "string pid");
        assert!(!is_abandoned_mutex_claim(br#"{"pid":999999,"token":"x","createdAt":1,"mutex":"true"}"#, 1), "string flag");
        assert!(!is_abandoned_mutex_claim(b"{not json", 1));
        assert!(!is_abandoned_mutex_claim(b"[]", 1));
    }
}
