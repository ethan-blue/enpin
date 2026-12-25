//! Cross-platform per-user shared local daemon for `enpin-mcp`.
//!
//! When multiple AI agents (Codex, Antigravity, Claude Code, Cursor, Pi) run concurrently with
//! `--shared` or `ENPIN_SHARED_DAEMON=1`, each client attaches to a single per-user local
//! daemon over a Windows Named Pipe (full-duplex `FILE_FLAG_OVERLAPPED`) or Unix Domain Socket
//! (`0o600`):
//! - Shares ONE warm `SearchEngine` (OS file watcher + incremental trigram/symbol index),
//!   ONE warm decoded/classified/USN `CharsetStore` cache with background watcher warm-prefetch,
//!   and ONE bounded worker pool (`Pools`).
//! - Preserves 100% per-client session isolation via `CharsetStore::fork_session(...)` (each
//!   agent keeps its own `baselines`, `caller_baselines`, undo `journal`, `default_cwd`, and
//!   cancellation map).
//! - Automatically elects a single daemon instance on concurrent launch, auto-exits when idle,
//!   and fails open transparently to standalone in-process execution if local IPC is unavailable.

use crate::{read_next_frame_into, serve_session, Pools, ServerState, SERVER_VERSION};
use enpin_core::encoding::{normalize_encoding, LineEndingKind};
use enpin_core::lock::os_user_digest16;
use enpin_core::search::SearchEngine;
use enpin_core::store::CharsetStore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_IDLE_SECS: u64 = 600;
const MAX_HANDSHAKE_LINE_BYTES: u64 = 64 * 1024;
#[cfg(windows)]
const PIPE_LISTEN_BACKLOG: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHandshake {
    pub cwd: String,
    pub client: String,
    pub default_hashlines: bool,
    pub default_encoding: Option<String>,
    pub default_eol: Option<String>,
    pub prefer_legacy_over_utf8: bool,
}

// The daemon cannot change process-wide write, diagnostics, thread-budget, or binary-identity
// settings per session; clients with a different policy digest cleanly run isolated/standalone.
fn policy_digest() -> String {
    let mut policy = SERVER_VERSION.as_bytes().to_vec();
    policy.push(0);
    // Include canonical executable identity so rebuilt binaries of the same version never collide
    // with an older running daemon binary.
    if let Ok(exe) = std::env::current_exe() {
        let canon = std::fs::canonicalize(&exe).unwrap_or(exe);
        policy.extend_from_slice(canon.as_os_str().as_encoded_bytes());
        policy.push(0);
        if let Ok(meta) = std::fs::metadata(&canon) {
            policy.extend_from_slice(&meta.len().to_le_bytes());
            if let Ok(mtime) = meta.modified() {
                if let Ok(dur) = mtime.duration_since(UNIX_EPOCH) {
                    policy.extend_from_slice(&dur.as_nanos().to_le_bytes());
                }
            }
        }
    }
    policy.push(0);
    for key in [
        "ENPIN_DURABILITY",
        "ENPIN_LOCK_DIR",
        "ENPIN_LOCK_TIMEOUT_MS",
        "ENPIN_RECOVERY_ROOT",
        "ENPIN_RECOVERY_WAL",
        "ENPIN_RESCUE_LATE_ADS",
        "ENPIN_DIAGNOSTICS",
        "ENPIN_DIAGNOSTICS_DIR",
    ] {
        let value = std::env::var_os(key).or_else(|| std::env::var_os(key.replacen("ENPIN_", "PI_CHARSET_", 1)));
        policy.push(u8::from(value.is_some()));
        if let Some(value) = value {
            policy.extend_from_slice(value.as_encoded_bytes());
        }
        policy.push(0);
    }
    let rayon_threads = std::env::var_os("RAYON_NUM_THREADS");
    policy.push(u8::from(rayon_threads.is_some()));
    if let Some(value) = rayon_threads {
        policy.extend_from_slice(value.as_encoded_bytes());
    }
    enpin_core::store::sha1_hex(&policy)
}

fn sanitized_version() -> String {
    SERVER_VERSION
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

fn normalize_endpoint_name(raw: &str) -> String {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        if trimmed.starts_with(r"\\.\pipe\") {
            return trimmed.to_string();
        }
        format!(r"\\.\pipe\{trimmed}")
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

pub fn daemon_endpoint(override_ep: Option<&str>) -> String {
    if let Some(custom) = override_ep.map(str::trim).filter(|s| !s.is_empty()) {
        return normalize_endpoint_name(custom);
    }
    if let Ok(custom) = std::env::var("ENPIN_DAEMON_ENDPOINT").or_else(|_| std::env::var("PI_CHARSET_DAEMON_ENDPOINT")) {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return normalize_endpoint_name(trimmed);
        }
    }
    let user = os_user_digest16();
    let ver = sanitized_version();
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\enpin-daemon-v1-{user}-{ver}")
    }
    #[cfg(not(windows))]
    {
        std::env::temp_dir()
            .join(format!("enpin-daemon-v1-{user}-{ver}.sock"))
            .to_string_lossy()
            .into_owned()
    }
}

fn idle_timeout_secs() -> u64 {
    std::env::var("ENPIN_DAEMON_IDLE_SECS").or_else(|_| std::env::var("PI_CHARSET_DAEMON_IDLE_SECS"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_IDLE_SECS)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(windows)]
mod transport {
    use std::ffi::c_void;
    use std::io::{self, Read, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
    const PIPE_UNLIMITED_INSTANCES: u32 = 255;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    const ERROR_FILE_NOT_FOUND: u32 = 2;
    const ERROR_IO_PENDING: u32 = 997;
    const ERROR_PIPE_CONNECTED: u32 = 535;
    const ERROR_BROKEN_PIPE: u32 = 109;
    const ERROR_PIPE_BUSY: u32 = 231;
    const ERROR_NO_DATA: u32 = 232;
    const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_ABANDONED: u32 = 0x0000_0080;
    const WAIT_TIMEOUT: u32 = 258;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut c_void,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateNamedPipeW(
            name: *const u16,
            open_mode: u32,
            pipe_mode: u32,
            max_instances: u32,
            out_buf: u32,
            in_buf: u32,
            default_timeout: u32,
            sec_attr: *const c_void,
        ) -> *mut c_void;
        fn ConnectNamedPipe(pipe: *mut c_void, ov: *mut Overlapped) -> i32;
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            sec: *const c_void,
            disp: u32,
            flags: u32,
            template: *mut c_void,
        ) -> *mut c_void;
        fn WaitNamedPipeW(name: *const u16, timeout_ms: u32) -> i32;
        fn ReadFile(
            handle: *mut c_void,
            buf: *mut u8,
            len: u32,
            read: *mut u32,
            ov: *mut Overlapped,
        ) -> i32;
        fn WriteFile(
            handle: *mut c_void,
            buf: *const u8,
            len: u32,
            written: *mut u32,
            ov: *mut Overlapped,
        ) -> i32;
        fn GetOverlappedResult(
            handle: *mut c_void,
            ov: *mut Overlapped,
            transferred: *mut u32,
            wait: i32,
        ) -> i32;
        fn CreateEventW(sec: *const c_void, manual_reset: i32, initial: i32, name: *const u16) -> *mut c_void;
        fn ResetEvent(handle: *mut c_void) -> i32;
        fn SetEvent(handle: *mut c_void) -> i32;
        fn CreateMutexW(sec: *const c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        fn ReleaseMutex(handle: *mut c_void) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn WaitForMultipleObjects(count: u32, handles: *const *mut c_void, wait_all: i32, ms: u32) -> u32;
        fn CancelIoEx(handle: *mut c_void, ov: *mut Overlapped) -> i32;
        fn CancelSynchronousIo(thread: *mut c_void) -> i32;
        fn FlushFileBuffers(handle: *mut c_void) -> i32;
        fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub struct SpawnGuard {
        handle: *mut c_void,
        acquired: bool,
    }

    impl SpawnGuard {
        /// Serialize concurrent daemon auto-spawns per endpoint so an 8-client burst spawns one
        /// daemon instead of 8 competing processes.
        pub fn acquire(endpoint: &str, timeout_ms: u32) -> Option<Self> {
            let digest = &enpin_core::store::sha1_hex(endpoint.as_bytes())[..16];
            let name = to_wide(&format!(r"Local\enpin-daemon-spawn-{digest}"));
            let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
            if h.is_null() {
                return None;
            }
            let wait = unsafe { WaitForSingleObject(h, timeout_ms) };
            let acquired = wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
            if !acquired {
                unsafe { CloseHandle(h) };
                return None;
            }
            Some(Self { handle: h, acquired })
        }
    }

    impl Drop for SpawnGuard {
        fn drop(&mut self) {
            unsafe {
                if self.acquired {
                    let _ = ReleaseMutex(self.handle);
                }
                CloseHandle(self.handle);
            }
        }
    }

    pub struct OwnedPipe {
        handle: *mut c_void,
        is_server: bool,
        connected: AtomicBool,
    }
    unsafe impl Send for OwnedPipe {}
    unsafe impl Sync for OwnedPipe {}

    /// How long `OwnedPipe::drop` waits for the server pipe's final `FlushFileBuffers` before it
    /// cancels the drain, and again for the close helper to finish afterwards. `FlushFileBuffers`
    /// on the server end returns only once the client has read every pending byte, so an
    /// unbounded wait pins the connection thread (and the daemon's `active_clients` count, which
    /// gates idle shutdown) for as long as the client stays hung.
    const SERVER_CLOSE_WAIT_MS: u32 = 1000;

    /// Server-end teardown run by the close helper, which owns `handle` from call to `CloseHandle`.
    /// Draining first keeps a client that is still reading from observing
    /// `ERROR_PIPE_NOT_CONNECTED` instead of a clean EOF on its trailing response bytes.
    unsafe fn close_server_pipe(handle: *mut c_void) {
        let _ = FlushFileBuffers(handle);
        let _ = CancelIoEx(handle, std::ptr::null_mut());
        let _ = DisconnectNamedPipe(handle);
        CloseHandle(handle);
    }

    /// Server-end teardown without the drain, used only when the helper thread cannot be spawned.
    unsafe fn close_server_pipe_without_drain(handle: *mut c_void) {
        let _ = CancelIoEx(handle, std::ptr::null_mut());
        let _ = DisconnectNamedPipe(handle);
        CloseHandle(handle);
    }

    impl Drop for OwnedPipe {
        fn drop(&mut self) {
            use std::os::windows::io::AsRawHandle;
            unsafe {
                if self.is_server && self.connected.load(Ordering::Acquire) {
                    // The drain blocks on the client, so it runs on a helper that owns the handle
                    // from here to `CloseHandle`. The raw handle crosses threads as a `usize`
                    // because pointers are `!Send`.
                    let handle = self.handle as usize;
                    match std::thread::Builder::new()
                        .name("enpin-pipe-close".into())
                        .spawn(move || close_server_pipe(handle as *mut c_void))
                    {
                        Ok(helper) => {
                            let thread = helper.as_raw_handle();
                            if WaitForSingleObject(thread, SERVER_CLOSE_WAIT_MS) == WAIT_TIMEOUT {
                                // The client is not draining: abort the flush (it fails with
                                // ERROR_OPERATION_ABORTED) so the helper disconnects and closes now.
                                // If the cancellation is not honoured the helper still finishes by
                                // itself once the client disconnects or the daemon exits.
                                CancelSynchronousIo(thread);
                                let _ = WaitForSingleObject(thread, SERVER_CLOSE_WAIT_MS);
                            }
                        }
                        Err(_) => close_server_pipe_without_drain(handle as *mut c_void),
                    }
                } else {
                    let _ = CancelIoEx(self.handle, std::ptr::null_mut());
                    CloseHandle(self.handle);
                }
            }
        }
    }

    // A kernel event handle is an opaque integer owned by one pipe end at a time, so it may cross threads.
    struct AutoEvent(*mut c_void);
    unsafe impl Send for AutoEvent {}
    impl AutoEvent {
        fn new() -> io::Result<Self> {
            let h = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if h.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(h))
        }

        /// Manual-reset events stay signaled until cleared, so clear before issuing I/O that will signal it.
        fn reset(&self) {
            unsafe { ResetEvent(self.0); }
        }
    }
    impl Drop for AutoEvent {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0); }
        }
    }

    /// Manual-reset Win32 event shared across daemon threads to wake the overlapped acceptor
    /// immediately on `--daemon-stop` or idle timeout without racing against `PIPE_LISTEN_BACKLOG`.
    pub struct ShutdownEvent(*mut c_void);
    unsafe impl Send for ShutdownEvent {}
    unsafe impl Sync for ShutdownEvent {}
    impl ShutdownEvent {
        pub fn new() -> io::Result<Self> {
            let h = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if h.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(h))
        }

        pub fn signal(&self) {
            unsafe {
                let _ = SetEvent(self.0);
            }
        }
    }
    impl Drop for ShutdownEvent {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0); }
        }
    }

    /// One pipe end with a reusable completion event. Creating an event per overlapped call costs two kernel
    /// transitions per read or write; the event is reset before each call instead.
    pub struct PipeReader {
        pipe: Arc<OwnedPipe>,
        event: Option<AutoEvent>,
    }

    pub struct PipeWriter {
        pipe: Arc<OwnedPipe>,
        event: Option<AutoEvent>,
    }

    impl PipeReader {
        /// Lazily created, reset completion-event handle for the next overlapped read.
        fn event_handle(&mut self) -> io::Result<*mut c_void> {
            if self.event.is_none() {
                self.event = Some(AutoEvent::new()?);
            }
            let ev = self.event.as_ref().expect("event initialized above");
            ev.reset();
            Ok(ev.0)
        }
    }

    impl PipeWriter {
        fn event_handle(&mut self) -> io::Result<*mut c_void> {
            if self.event.is_none() {
                self.event = Some(AutoEvent::new()?);
            }
            let ev = self.event.as_ref().expect("event initialized above");
            ev.reset();
            Ok(ev.0)
        }
    }

    #[inline]
    fn is_pipe_eof(err: u32) -> bool {
        matches!(err, ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA)
    }

    impl Read for PipeReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let ev = self.event_handle()?;
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: ev,
            };
            let mut got = 0u32;
            let to_read = buf.len().min(u32::MAX as usize) as u32;
            let ok = unsafe { ReadFile(self.pipe.handle, buf.as_mut_ptr(), to_read, &mut got, &mut ov) };
            if ok != 0 {
                return Ok(got as usize);
            }
            let err = unsafe { GetLastError() };
            if is_pipe_eof(err) {
                return Ok(0);
            }
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            // GetOverlappedResult(..., bWait = TRUE) waits on ov.h_event internally.
            let ok2 = unsafe { GetOverlappedResult(self.pipe.handle, &mut ov, &mut got, 1) };
            if ok2 != 0 {
                return Ok(got as usize);
            }
            let err2 = unsafe { GetLastError() };
            if is_pipe_eof(err2) {
                return Ok(0);
            }
            Err(io::Error::from_raw_os_error(err2 as i32))
        }
    }

    impl Write for PipeWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let ev = self.event_handle()?;
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: ev,
            };
            let mut wrote = 0u32;
            let to_write = buf.len().min(u32::MAX as usize) as u32;
            let ok = unsafe { WriteFile(self.pipe.handle, buf.as_ptr(), to_write, &mut wrote, &mut ov) };
            if ok != 0 {
                return Ok(wrote as usize);
            }
            let err = unsafe { GetLastError() };
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            let ok2 = unsafe { GetOverlappedResult(self.pipe.handle, &mut ov, &mut wrote, 1) };
            if ok2 != 0 {
                return Ok(wrote as usize);
            }
            Err(io::Error::last_os_error())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    pub fn create_server_instance(endpoint: &str, first: bool) -> io::Result<OwnedPipe> {
        let wide = to_wide(endpoint);
        let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
        if first {
            open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        let h = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                std::ptr::null(),
            )
        };
        if h == INVALID_HANDLE_VALUE || h.is_null() {
            let err = unsafe { GetLastError() };
            if first && err == ERROR_ACCESS_DENIED {
                return Err(io::Error::new(io::ErrorKind::AddrInUse, "Daemon pipe already active"));
            }
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        Ok(OwnedPipe {
            handle: h,
            is_server: true,
            connected: AtomicBool::new(false),
        })
    }

    pub fn wait_for_client(pipe: &OwnedPipe, shutdown: Option<&ShutdownEvent>) -> io::Result<bool> {
        let ev = AutoEvent::new()?;
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: ev.0,
        };
        let ok = unsafe { ConnectNamedPipe(pipe.handle, &mut ov) };
        if ok != 0 {
            pipe.connected.store(true, Ordering::Release);
            return Ok(true);
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            pipe.connected.store(true, Ordering::Release);
            return Ok(true);
        }
        if err != ERROR_IO_PENDING {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        if let Some(sd) = shutdown {
            let handles = [ev.0, sd.0];
            let waited = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if waited == WAIT_OBJECT_0 + 1 {
                // Cancel the overlapped ConnectNamedPipe and drain it before `ov` leaves the stack.
                let mut dummy = 0u32;
                unsafe {
                    let _ = CancelIoEx(pipe.handle, &mut ov);
                    let _ = GetOverlappedResult(pipe.handle, &mut ov, &mut dummy, 1);
                }
                return Ok(false);
            }
            if waited != WAIT_OBJECT_0 {
                let mut dummy = 0u32;
                unsafe {
                    let _ = CancelIoEx(pipe.handle, &mut ov);
                    let _ = GetOverlappedResult(pipe.handle, &mut ov, &mut dummy, 1);
                }
                return Err(io::Error::last_os_error());
            }
        }
        let mut dummy = 0u32;
        if unsafe { GetOverlappedResult(pipe.handle, &mut ov, &mut dummy, 1) } != 0 {
            pipe.connected.store(true, Ordering::Release);
            return Ok(true);
        }
        Err(io::Error::last_os_error())
    }

    pub fn connect_client(endpoint: &str, wait_ms: u32) -> io::Result<(PipeReader, PipeWriter)> {
        let wide = to_wide(endpoint);
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(wait_ms as u64);
        loop {
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    std::ptr::null_mut(),
                )
            };
            if h != INVALID_HANDLE_VALUE && !h.is_null() {
                let arc = Arc::new(OwnedPipe {
                    handle: h,
                    is_server: false,
                    connected: AtomicBool::new(true),
                });
                return Ok((
                    PipeReader { pipe: Arc::clone(&arc), event: None },
                    PipeWriter { pipe: arc, event: None },
                ));
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_PIPE_BUSY {
                let rem = deadline.saturating_duration_since(std::time::Instant::now()).as_millis() as u32;
                if rem == 0 {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "Named pipe busy"));
                }
                let waited = unsafe { WaitNamedPipeW(wide.as_ptr(), rem.min(50)) };
                if waited == 0 {
                    let wait_err = unsafe { GetLastError() };
                    if wait_err == ERROR_FILE_NOT_FOUND {
                        return Err(io::Error::from_raw_os_error(wait_err as i32));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                continue;
            }
            return Err(io::Error::from_raw_os_error(err as i32));
        }
    }

    pub fn split_server(pipe: OwnedPipe) -> (PipeReader, PipeWriter) {
        let arc = Arc::new(pipe);
        (
            PipeReader { pipe: Arc::clone(&arc), event: None },
            PipeWriter { pipe: arc, event: None },
        )
    }
}

#[cfg(unix)]
mod transport {
    use std::io;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    pub type PipeReader = UnixStream;
    pub type PipeWriter = UnixStream;

    /// Upper bound on waiting for a concurrent starter to finish its probe/remove/bind section.
    const BIND_LOCK_WAIT: Duration = Duration::from_secs(5);

    fn bind_lock_path(endpoint: &str) -> PathBuf {
        PathBuf::from(format!("{endpoint}.lock"))
    }

    /// Opens the sibling lock file and takes an exclusive advisory lock with a bounded wait.
    /// The lock lives on the open file description only: the kernel drops it when the owner exits,
    /// so a leftover `.lock` file never blocks a later start and must not be unlinked (unlinking
    /// would let two starters lock different inodes at once).
    fn acquire_bind_lock(lock_path: &Path) -> io::Result<std::fs::File> {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(lock_path)?;
        let deadline = Instant::now() + BIND_LOCK_WAIT;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(std::fs::TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "Daemon socket bind lock is held by another starter",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::fs::TryLockError::Error(e)) => return Err(e),
            }
        }
    }

    pub fn bind_listener(endpoint: &str) -> io::Result<UnixListener> {
        let p = Path::new(endpoint);
        // Hold the sibling lock across probe + remove + bind so two starters cannot both judge
        // the socket stale and unlink a daemon the other one has just brought up.
        let _bind_lock = acquire_bind_lock(&bind_lock_path(endpoint))?;
        // `symlink_metadata` also catches dangling symlinks and non-socket files at the path.
        match std::fs::symlink_metadata(p) {
            Ok(_) => {
                if UnixStream::connect(p).is_ok() {
                    return Err(io::Error::new(io::ErrorKind::AddrInUse, "Daemon socket already active"));
                }
                let _ = std::fs::remove_file(p);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let listener = UnixListener::bind(p)?;
        let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
        Ok(listener)
    }

    pub fn connect_client(endpoint: &str, _wait_ms: u32) -> io::Result<(PipeReader, PipeWriter)> {
        let stream = UnixStream::connect(endpoint)?;
        let writer = stream.try_clone()?;
        Ok((stream, writer))
    }

    pub struct SpawnGuard {
        _file: std::fs::File,
    }

    impl SpawnGuard {
        pub fn acquire(endpoint: &str, _timeout_ms: u32) -> Option<Self> {
            acquire_bind_lock(&PathBuf::from(format!("{endpoint}.spawn.lock")))
                .ok()
                .map(|file| Self { _file: file })
        }
    }

    pub fn split_stream(stream: UnixStream) -> io::Result<(PipeReader, PipeWriter)> {
        let writer = stream.try_clone()?;
        Ok((stream, writer))
    }
}

/// Spawn a detached background daemon process running the exact same binary (`--daemon`).
/// On Windows, calls `CreateProcessW` with `bInheritHandles = FALSE` so the daemon never
/// inherits the client's stdio pipes (otherwise MCP hosts waiting on client pipe EOF hang).
fn spawn_detached_daemon(endpoint: &str) -> io::Result<()> {
    let exe = std::env::current_exe()?;
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;

        #[repr(C)]
        struct StartupInfoW {
            cb: u32,
            lp_reserved: *mut u16,
            lp_desktop: *mut u16,
            lp_title: *mut u16,
            dw_x: u32,
            dw_y: u32,
            dw_x_size: u32,
            dw_y_size: u32,
            dw_x_count_chars: u32,
            dw_y_count_chars: u32,
            dw_fill_attribute: u32,
            dw_flags: u32,
            w_show_window: u16,
            cb_reserved2: u16,
            lp_reserved2: *mut u8,
            h_std_input: *mut c_void,
            h_std_output: *mut c_void,
            h_std_error: *mut c_void,
        }

        #[repr(C)]
        struct ProcessInformation {
            h_process: *mut c_void,
            h_thread: *mut c_void,
            dw_process_id: u32,
            dw_thread_id: u32,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateProcessW(
                app_name: *const u16,
                cmd_line: *mut u16,
                proc_attr: *const c_void,
                thread_attr: *const c_void,
                inherit_handles: i32,
                creation_flags: u32,
                env: *const c_void,
                curr_dir: *const u16,
                startup_info: *const StartupInfoW,
                proc_info: *mut ProcessInformation,
            ) -> i32;
            fn CloseHandle(h: *mut c_void) -> i32;
        }

        fn quote_win_arg(s: &str) -> String {
            let mut out = String::with_capacity(s.len() + 2);
            out.push('"');
            let mut bs = 0usize;
            for ch in s.chars() {
                if ch == '\\' {
                    bs += 1;
                } else if ch == '"' {
                    for _ in 0..(bs * 2 + 1) {
                        out.push('\\');
                    }
                    out.push('"');
                    bs = 0;
                } else {
                    for _ in 0..bs {
                        out.push('\\');
                    }
                    bs = 0;
                    out.push(ch);
                }
            }
            for _ in 0..(bs * 2) {
                out.push('\\');
            }
            out.push('"');
            out
        }

        let exe_str = exe.to_string_lossy();
        let cmd_str = format!(
            "{} --daemon --daemon-endpoint {}",
            quote_win_arg(&exe_str),
            quote_win_arg(endpoint)
        );
        let app_wide: Vec<u16> = exe.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut cmd_wide: Vec<u16> = std::ffi::OsStr::new(&cmd_str)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let cwd_wide: Vec<u16> = std::env::temp_dir()
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut si: StartupInfoW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        let mut pi: ProcessInformation = unsafe { std::mem::zeroed() };

        let ok = unsafe {
            CreateProcessW(
                app_wide.as_ptr(),
                cmd_wide.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0, // bInheritHandles = FALSE (never inherit client stdout/stderr pipes!)
                CREATE_NO_WINDOW | DETACHED_PROCESS,
                std::ptr::null(),
                cwd_wide.as_ptr(), // Never pin the spawning client's workspace/temp directory.
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe {
            if !pi.h_thread.is_null() {
                CloseHandle(pi.h_thread);
            }
            if !pi.h_process.is_null() {
                CloseHandle(pi.h_process);
            }
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn setsid() -> i32;
        }

        let mut cmd = std::process::Command::new(exe);
        cmd.arg("--daemon")
            .arg("--daemon-endpoint")
            .arg(endpoint)
            .current_dir(std::env::temp_dir())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // A fresh session and process group before exec keeps group-targeted signals (Ctrl-C,
        // `kill -- -PGID` from an IDE tearing the client down) from reaching the daemon. A forked
        // child is never a process-group leader, so `setsid` cannot fail with EPERM here.
        unsafe {
            cmd.pre_exec(|| {
                if setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        // `Child` is not reaped on drop, so an idle or `--daemon-stop` exit would leave the daemon
        // as `<defunct>` under this client for the rest of its lifetime. The reaper thread owns the
        // handle and blocks in `waitpid` until then; it dies with this process otherwise.
        let _ = std::thread::Builder::new()
            .name("enpin-daemon-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }
}

/// Query or stop the running local daemon (`--daemon-status` / `--daemon-stop`).
pub fn control_daemon(command: &str, endpoint_override: Option<&str>) -> io::Result<Value> {
    let ep = daemon_endpoint(endpoint_override);
    let (reader, mut writer) = transport::connect_client(&ep, 500)?;
    let req = json!({ "__enpin_daemon__": command });
    writeln!(writer, "{req}")?;
    writer.flush()?;
    let mut line = String::new();
    let mut br = BufReader::new(reader);
    br.read_line(&mut line)?;
    drop(br);
    drop(writer);
    let val: Value = serde_json::from_str(line.trim())
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if command == "stop" {
        // Wait briefly for the daemon acceptor to drop its listening endpoint so callers can
        // immediately restart or remove watched temporary directories without racing shutdown.
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            match transport::connect_client(&ep, 10) {
                Ok(_) => std::thread::sleep(Duration::from_millis(15)),
                Err(_) => break,
            }
        }
    }
    Ok(val)
}

fn connect_or_spawn_daemon(ep: &str, allow_spawn: bool) -> io::Result<(transport::PipeReader, transport::PipeWriter)> {
    // Fast path: warm daemon already accepting connections.
    match transport::connect_client(ep, 80) {
        Ok(pair) => return Ok(pair),
        Err(e) if e.kind() == io::ErrorKind::TimedOut => {
            // Pipe is busy -> a live daemon is already running; wait instead of spawning another.
            return transport::connect_client(ep, 2500);
        }
        Err(e) if !allow_spawn => return Err(e),
        Err(_) => {}
    }

    // Serialize cold auto-spawn per endpoint so an 8-client burst spawns one daemon instead of 8.
    let _spawn_guard = transport::SpawnGuard::acquire(ep, 2500);
    match transport::connect_client(ep, 60) {
        Ok(pair) => return Ok(pair),
        Err(e) if e.kind() == io::ErrorKind::TimedOut => {
            return transport::connect_client(ep, 2500);
        }
        Err(_) => {}
    }

    let _ = spawn_detached_daemon(ep);
    let deadline = Instant::now() + Duration::from_millis(3000);
    loop {
        match transport::connect_client(ep, 100) {
            Ok(pair) => return Ok(pair),
            Err(e) => {
                if Instant::now() >= deadline {
                    return Err(e);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

fn connect_and_handshake(
    ep: &str,
    handshake: &SessionHandshake,
    allow_spawn: bool,
) -> io::Result<(transport::PipeReader, transport::PipeWriter)> {
    let init_line = json!({ "__enpin_session_v2__": handshake, "policy": policy_digest() }).to_string();
    let max_attempts = if allow_spawn { 3 } else { 1 };
    let mut last_err: Option<io::Error> = None;

    for attempt in 0..max_attempts {
        let (mut pipe_reader, mut pipe_writer) = connect_or_spawn_daemon(ep, allow_spawn)?;
        let send_ok = writeln!(pipe_writer, "{init_line}").and_then(|_| pipe_writer.flush());
        if let Err(e) = send_ok {
            last_err = Some(e);
            if attempt + 1 < max_attempts {
                std::thread::sleep(Duration::from_millis(15));
                continue;
            }
            return Err(last_err.unwrap());
        }
        // Do not consume stdin until the daemon accepts the client's write policy.
        let mut ack = [0u8; 1];
        match pipe_reader.read_exact(&mut ack) {
            Ok(()) if ack == [1] => return Ok((pipe_reader, pipe_writer)),
            Ok(()) => {
                // Policy mismatch is permanent for this daemon; fail open immediately to standalone.
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "incompatible daemon policy",
                ));
            }
            Err(e) => {
                // Transient EOF/BrokenPipe can occur if an idle daemon exited right as we connected.
                last_err = Some(e);
                if attempt + 1 < max_attempts {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("daemon handshake failed")))
}

fn spawn_proxy_out_thread(
    mut br: BufReader<transport::PipeReader>,
    pipe_dead: Arc<AtomicBool>,
) -> io::Result<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("enpin-proxy-out".into())
        .spawn(move || {
            let mut stdout = io::stdout().lock();
            // Flush any bytes already buffered while draining a replayed initialize reply.
            let buffered = br.buffer();
            if !buffered.is_empty() {
                if stdout.write_all(buffered).is_err() {
                    pipe_dead.store(true, Ordering::Release);
                    return;
                }
                let len = buffered.len();
                br.consume(len);
                let _ = stdout.flush();
            }
            let mut pipe_reader = br.into_inner();
            let mut buf = [0u8; 65536];
            while let Ok(n) = pipe_reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if stdout.write_all(&buf[..n]).is_err() {
                    break;
                }
                let _ = stdout.flush();
            }
            pipe_dead.store(true, Ordering::Release);
        })
}

fn encode_proxy_frame(body: &[u8], framed: bool, wire: &mut Vec<u8>) {
    wire.clear();
    if framed {
        let _ = write!(wire, "Content-Length: {}\r\n\r\n", body.len());
        wire.extend_from_slice(body);
    } else {
        wire.extend_from_slice(body);
        wire.push(b'\n');
    }
}

fn is_initialize_request_frame(body: &[u8]) -> bool {
    // Cheap pre-check so non-initialize frames skip JSON parsing completely.
    if body.len() > 16 * 1024 || !body.windows(10).any(|w| w == b"initialize") {
        return false;
    }
    serde_json::from_slice::<Value>(body)
        .ok()
        .is_some_and(|v| {
            v.get("method").and_then(Value::as_str) == Some("initialize") && v.get("id").is_some()
        })
}

/// Attach a stdio MCP client to the shared local daemon (auto-spawning the daemon on demand when
/// `allow_spawn` is true). Reconnects transparently if the daemon restarts while the client is idle.
/// Returns `Ok(())` when the proxied session finishes cleanly on stdin EOF, or `Err` if initial
/// daemon attachment failed so the caller can fall back seamlessly to standalone mode.
pub fn run_shared_client_proxy(
    handshake: &SessionHandshake,
    endpoint_override: Option<&str>,
    allow_spawn: bool,
) -> io::Result<()> {
    let ep = daemon_endpoint(endpoint_override);
    let (pipe_reader, mut pipe_writer) = connect_and_handshake(&ep, handshake, allow_spawn)?;

    let mut pipe_dead = Arc::new(AtomicBool::new(false));
    let mut out_thread = Some(spawn_proxy_out_thread(
        BufReader::with_capacity(64 * 1024, pipe_reader),
        Arc::clone(&pipe_dead),
    )?);

    let mut stdin_reader = BufReader::with_capacity(64 * 1024, io::stdin().lock());
    let mut frame_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut wire_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut saved_init: Option<Vec<u8>> = None;
    let mut saw_content_length = false;

    let reconnect = |out_thread: &mut Option<std::thread::JoinHandle<()>>,
                     pipe_writer: &mut transport::PipeWriter,
                     pipe_dead: &mut Arc<AtomicBool>,
                     saved_init: &Option<Vec<u8>>|
     -> io::Result<()> {
        if let Some(handle) = out_thread.take() {
            let _ = handle.join();
        }
        let (new_reader, mut new_writer) = connect_and_handshake(&ep, handshake, allow_spawn)?;
        let mut br = BufReader::with_capacity(64 * 1024, new_reader);
        // Replay cached `initialize` so the fresh daemon session restores client profile before
        // serving the next tool request, absorbing the duplicate initialize reply.
        if let Some(init_wire) = saved_init.as_deref() {
            new_writer.write_all(init_wire)?;
            new_writer.flush()?;
            let mut discard = Vec::new();
            let _ = read_next_frame_into(&mut br, &mut discard)?;
        }
        let next_dead = Arc::new(AtomicBool::new(false));
        *out_thread = Some(spawn_proxy_out_thread(br, Arc::clone(&next_dead))?);
        *pipe_writer = new_writer;
        *pipe_dead = next_dead;
        Ok(())
    };

    loop {
        let (raw_len, framed) = match read_next_frame_into(&mut stdin_reader, &mut frame_buf) {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                crate::incidents::record(
                    crate::effective_incident_client(&handshake.client),
                    "MCP_PROTOCOL_ERROR",
                    "unknown",
                    "not_applied",
                );
                if !pipe_dead.load(Ordering::Acquire) {
                    let _ = pipe_writer.write_all(b"\n{\"__enpin_eof__\":true}\n");
                    let _ = pipe_writer.flush();
                }
                drop(pipe_writer);
                if let Some(handle) = out_thread.take() {
                    let _ = handle.join();
                }
                let err_payload = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32600, "message": e.to_string() }
                })
                .to_string();
                let mut stdout = io::stdout().lock();
                if saw_content_length {
                    let _ = write!(stdout, "Content-Length: {}\r\n\r\n{err_payload}", err_payload.len());
                } else {
                    let _ = writeln!(stdout, "{err_payload}");
                }
                let _ = stdout.flush();
                return Ok(());
            }
        };
        if framed {
            saw_content_length = true;
        }
        encode_proxy_frame(&frame_buf[..raw_len], framed, &mut wire_buf);
        if saved_init.is_none() && is_initialize_request_frame(&frame_buf[..raw_len]) {
            saved_init = Some(wire_buf.clone());
        }

        // Self-heal transparently if the shared daemon restarted while this proxy was idle.
        if pipe_dead.load(Ordering::Acquire) {
            if reconnect(&mut out_thread, &mut pipe_writer, &mut pipe_dead, &saved_init).is_err() {
                break;
            }
        }
        if pipe_writer.write_all(&wire_buf).and_then(|_| pipe_writer.flush()).is_err() {
            if reconnect(&mut out_thread, &mut pipe_writer, &mut pipe_dead, &saved_init).is_err() {
                break;
            }
            if pipe_writer.write_all(&wire_buf).and_then(|_| pipe_writer.flush()).is_err() {
                break;
            }
        }
        if frame_buf.capacity() > 1024 * 1024 {
            frame_buf = Vec::new();
            wire_buf = Vec::new();
        }
    }

    // Windows Named Pipes lack TCP/Unix half-close (`shutdown(Write)`), so send an explicit
    // session EOF frame at a clean frame boundary; `serve_session` drains all queued work and
    // closes the server end cleanly.
    if !pipe_dead.load(Ordering::Acquire) {
        let _ = pipe_writer.write_all(b"\n{\"__enpin_eof__\":true}\n");
        let _ = pipe_writer.flush();
    }
    drop(pipe_writer);
    if let Some(handle) = out_thread.take() {
        let _ = handle.join();
    }
    Ok(())
}

struct DaemonContext {
    started_ms: u64,
    shared_store: Arc<CharsetStore>,
    shared_search: Arc<SearchEngine>,
    pools: Arc<Pools>,
    active_clients: AtomicUsize,
    in_flight_conns: AtomicUsize,
    total_sessions: AtomicU64,
    last_activity_ms: AtomicU64,
    shutdown: AtomicBool,
    #[cfg(windows)]
    shutdown_event: transport::ShutdownEvent,
    endpoint: String,
}

impl DaemonContext {
    fn request_shutdown(&self) {
        self.shutdown.store(true, Ordering::Release);
        #[cfg(windows)]
        self.shutdown_event.signal();
        #[cfg(unix)]
        {
            let ep = self.endpoint.clone();
            std::thread::spawn(move || wake_acceptor(&ep));
        }
    }
}

struct ConnGuard {
    ctx: Arc<DaemonContext>,
}

impl ConnGuard {
    fn new(ctx: &Arc<DaemonContext>) -> Self {
        ctx.in_flight_conns.fetch_add(1, Ordering::AcqRel);
        ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
        Self { ctx: Arc::clone(ctx) }
    }
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.ctx.in_flight_conns.fetch_sub(1, Ordering::AcqRel);
        self.ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
    }
}

struct ActiveClientGuard<'a> {
    ctx: &'a DaemonContext,
}

impl<'a> ActiveClientGuard<'a> {
    fn new(ctx: &'a DaemonContext) -> Self {
        ctx.active_clients.fetch_add(1, Ordering::AcqRel);
        ctx.total_sessions.fetch_add(1, Ordering::Relaxed);
        ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
        Self { ctx }
    }
}

impl Drop for ActiveClientGuard<'_> {
    fn drop(&mut self) {
        self.ctx.active_clients.fetch_sub(1, Ordering::AcqRel);
        self.ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
    }
}

#[cfg(unix)]
fn wake_acceptor(endpoint: &str) {
    let _ = transport::connect_client(endpoint, 50);
}

fn handle_daemon_connection(
    ctx: Arc<DaemonContext>,
    _conn_guard: ConnGuard,
    reader: transport::PipeReader,
    mut writer: transport::PipeWriter,
) {
    // A 64 KiB read buffer matches the pipe's kernel buffer so large requests cross in fewer overlapped reads.
    let mut br = BufReader::with_capacity(64 * 1024, reader);
    let mut first_line = String::new();
    match io::Read::take(&mut br, MAX_HANDSHAKE_LINE_BYTES).read_line(&mut first_line) {
        Ok(0) | Err(_) => return,
        Ok(_) => {}
    }
    let trimmed = first_line.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(cmd) = val.get("__enpin_daemon__").and_then(|v| v.as_str()) {
            ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
            match cmd {
                "status" => {
                    let resp = json!({
                        "ok": true,
                        "running": true,
                        "pid": std::process::id(),
                        "version": SERVER_VERSION,
                        "endpoint": ctx.endpoint,
                        "activeClients": ctx.active_clients.load(Ordering::Acquire),
                        "totalSessions": ctx.total_sessions.load(Ordering::Relaxed),
                        "uptimeMs": now_ms().saturating_sub(ctx.started_ms),
                    });
                    let _ = writeln!(writer, "{resp}");
                    let _ = writer.flush();
                }
                "stop" => {
                    let resp = json!({ "ok": true, "stopping": true, "pid": std::process::id() });
                    let _ = writeln!(writer, "{resp}");
                    let _ = writer.flush();
                    drop(writer);
                    ctx.request_shutdown();
                }
                _ => {
                    let _ = writeln!(writer, "{}", json!({ "ok": false, "error": "Unknown daemon command" }));
                    let _ = writer.flush();
                }
            }
            return;
        }
        if let Some(hs_val) = val.get("__enpin_session_v2__") {
            if let Ok(hs) = serde_json::from_value::<SessionHandshake>(hs_val.clone()) {
                if val.get("policy").and_then(Value::as_str) != Some(policy_digest().as_str()) {
                    let _ = writer.write_all(&[0]);
                    let _ = writer.flush();
                    return;
                }
                if writer.write_all(&[1]).and_then(|_| writer.flush()).is_err() {
                    return;
                }
                let _active_guard = ActiveClientGuard::new(&ctx);

                let enc = hs
                    .default_encoding
                    .as_deref()
                    .and_then(|e| normalize_encoding(e).ok())
                    .map(str::to_string);
                let eol = hs.default_eol.as_deref().and_then(|e| match e.to_ascii_uppercase().as_str() {
                    "CRLF" => Some(LineEndingKind::CRLF),
                    "LF" => Some(LineEndingKind::LF),
                    _ => None,
                });
                let mut session_store = ctx.shared_store.fork_session(enc, eol);
                session_store.prefer_legacy_over_utf8 = hs.prefer_legacy_over_utf8;

                let state = Arc::new(ServerState {
                    default_cwd: PathBuf::from(&hs.cwd),
                    store: session_store,
                    search: Arc::clone(&ctx.shared_search),
                    default_hashlines: hs.default_hashlines,
                    client: hs.client,
                });
                serve_session(br, Box::new(writer), state, Arc::clone(&ctx.pools));
            }
        }
    }
}

/// Run the shared local per-user daemon server until `--daemon-stop` or idle timeout.
pub fn run_daemon_server(total_threads: usize, endpoint_override: Option<&str>) -> io::Result<()> {
    let endpoint = daemon_endpoint(endpoint_override);
    let bulk_threads = if total_threads <= 1 {
        1
    } else {
        (total_threads - (total_threads / 2).max(1)).max(1)
    };
    let pools = Arc::new(Pools::new(total_threads));
    let shared_store = Arc::new(CharsetStore::new());
    let shared_search = Arc::new(SearchEngine::new(96 * 1024 * 1024, bulk_threads));

    // Wire OS watcher background warm-prefetch into the shared decoded/classified/USN store!
    {
        let warm_store = Arc::clone(&shared_store);
        shared_search.enable_warm_prefetch(Arc::new(move |path| {
            let _ = warm_store.warm_refresh_if_cached(path);
        }));
    }

    let ctx = Arc::new(DaemonContext {
        started_ms: now_ms(),
        shared_store,
        shared_search,
        pools,
        active_clients: AtomicUsize::new(0),
        in_flight_conns: AtomicUsize::new(0),
        total_sessions: AtomicU64::new(0),
        last_activity_ms: AtomicU64::new(now_ms()),
        shutdown: AtomicBool::new(false),
        #[cfg(windows)]
        shutdown_event: transport::ShutdownEvent::new()?,
        endpoint: endpoint.clone(),
    });

    // Idle auto-shutdown watchdog thread. Never terminates while any connection is active or
    // handshaking (`in_flight_conns > 0`).
    {
        let watch_ctx = Arc::clone(&ctx);
        let idle_ms = idle_timeout_secs() * 1000;
        let poll_ms = (idle_ms / 4).clamp(200, 5000);
        let _ = std::thread::Builder::new()
            .name("enpin-daemon-idle".into())
            .spawn(move || {
                while !watch_ctx.shutdown.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(poll_ms));
                    if watch_ctx.active_clients.load(Ordering::Acquire) == 0
                        && watch_ctx.in_flight_conns.load(Ordering::Acquire) == 0
                    {
                        let idle = now_ms().saturating_sub(watch_ctx.last_activity_ms.load(Ordering::Relaxed));
                        if idle >= idle_ms
                            && watch_ctx.active_clients.load(Ordering::Acquire) == 0
                            && watch_ctx.in_flight_conns.load(Ordering::Acquire) == 0
                        {
                            watch_ctx.request_shutdown();
                            break;
                        }
                    }
                }
            });
    }

    #[cfg(windows)]
    {
        use std::collections::VecDeque;
        // Pre-allocate the first pipe instance exclusively, then maintain a backlog of ready
        // listening instances so 8-32 simultaneous client bursts connect without ERROR_PIPE_BUSY.
        let mut backlog: VecDeque<transport::OwnedPipe> = VecDeque::with_capacity(PIPE_LISTEN_BACKLOG);
        match transport::create_server_instance(&endpoint, true) {
            Ok(p) => backlog.push_back(p),
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                // Another daemon instance won the startup race — exit cleanly.
                return Ok(());
            }
            Err(e) => return Err(e),
        }
        while backlog.len() < PIPE_LISTEN_BACKLOG {
            match transport::create_server_instance(&endpoint, false) {
                Ok(p) => backlog.push_back(p),
                Err(_) => break,
            }
        }
        while !ctx.shutdown.load(Ordering::Acquire) {
            let connected = match backlog.pop_front() {
                Some(p) => p,
                None => transport::create_server_instance(&endpoint, false)?,
            };
            match transport::wait_for_client(&connected, Some(&ctx.shutdown_event)) {
                Ok(true) => {}
                Ok(false) => break,
                Err(_) => {
                    while backlog.len() < PIPE_LISTEN_BACKLOG {
                        match transport::create_server_instance(&endpoint, false) {
                            Ok(p) => backlog.push_back(p),
                            Err(_) => break,
                        }
                    }
                    continue;
                }
            }
            if ctx.shutdown.load(Ordering::Acquire) {
                break;
            }
            // Replenish the listening backlog BEFORE spawning the handler thread so concurrent
            // burst clients attach immediately without hitting ERROR_PIPE_BUSY.
            while backlog.len() < PIPE_LISTEN_BACKLOG {
                match transport::create_server_instance(&endpoint, false) {
                    Ok(p) => backlog.push_back(p),
                    Err(_) => break,
                }
            }
            let conn_guard = ConnGuard::new(&ctx);
            let (reader, writer) = transport::split_server(connected);
            let conn_ctx = Arc::clone(&ctx);
            let _ = std::thread::Builder::new()
                .name("enpin-daemon-conn".into())
                .spawn(move || handle_daemon_connection(conn_ctx, conn_guard, reader, writer));
        }
        Ok(())
    }

    #[cfg(unix)]
    {
        let listener = match transport::bind_listener(&endpoint) {
            Ok(l) => l,
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => return Ok(()),
            Err(e) => return Err(e),
        };
        for incoming in listener.incoming() {
            if ctx.shutdown.load(Ordering::Acquire) {
                break;
            }
            let Ok(stream) = incoming else { continue };
            let Ok((reader, writer)) = transport::split_stream(stream) else { continue };
            let conn_guard = ConnGuard::new(&ctx);
            let conn_ctx = Arc::clone(&ctx);
            let _ = std::thread::Builder::new()
                .name("enpin-daemon-conn".into())
                .spawn(move || handle_daemon_connection(conn_ctx, conn_guard, reader, writer));
        }
        let _ = std::fs::remove_file(&endpoint);
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod windows_pipe_tests {
    use super::transport;
    use super::*;
    use std::io::{Read, Write};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    /// Bound the regression tests themselves: `OwnedPipe::drop` must return well before this.
    const DROP_MUST_RETURN_WITHIN: Duration = Duration::from_secs(10);

    /// Unique across tests that start in the same millisecond: a per-process counter plus a
    /// nanosecond timestamp, so parallel tests never collide on `FILE_FLAG_FIRST_PIPE_INSTANCE`.
    static ENDPOINT_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_endpoint() -> String {
        let seq = ENDPOINT_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        format!(r"\\.\pipe\enpin-daemon-test-{seq}-{nanos}")
    }

    /// Server thread: accept one client, buffer `payload` bytes (fits the 64 KiB kernel buffer, so
    /// the write itself never blocks), then drop both ends and report how long the drop took.
    /// The listening instance is created on the caller's thread so a client can connect at once.
    fn spawn_dropping_server(endpoint: &str, payload: usize) -> mpsc::Receiver<Duration> {
        let server = transport::create_server_instance(endpoint, true).expect("first pipe instance");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            assert!(transport::wait_for_client(&server, None).expect("client connects"));
            let (reader, mut writer) = transport::split_server(server);
            writer.write_all(&vec![b'x'; payload]).expect("buffered write");
            let started = Instant::now();
            drop(writer);
            drop(reader);
            tx.send(started.elapsed()).expect("report drop duration");
        });
        rx
    }

    #[test]
    fn server_pipe_drop_does_not_block_on_a_client_that_stops_reading() {
        let endpoint = unique_endpoint();
        let drop_elapsed = spawn_dropping_server(&endpoint, 4096);
        // Connect but never read: emulates an MCP host that stopped draining client stdout.
        let (_hung_reader, _hung_writer) = transport::connect_client(&endpoint, 5_000).expect("connect as hung client");
        let elapsed = drop_elapsed.recv_timeout(DROP_MUST_RETURN_WITHIN)
            .expect("OwnedPipe::drop returned within the bound");
        assert!(elapsed < DROP_MUST_RETURN_WITHIN, "drop blocked for {elapsed:?}");
    }

    #[test]
    fn server_pipe_drop_waits_for_a_draining_client_and_returns_promptly() {
        let endpoint = unique_endpoint();
        let drop_elapsed = spawn_dropping_server(&endpoint, 4096);
        let (mut reader, writer) = transport::connect_client(&endpoint, 5_000).expect("connect as reading client");
        let mut buf = [0u8; 4096];
        let mut got = 0usize;
        while got < buf.len() {
            let n = reader.read(&mut buf).expect("server must not discard undrained response bytes");
            assert!(n > 0, "server disconnected before the client drained the response");
            got += n;
        }
        let elapsed = drop_elapsed.recv_timeout(DROP_MUST_RETURN_WITHIN).expect("drop returned");
        // A client that has drained everything completes the flush immediately; `drop` must not
        // sit out its full wait bound on the clean path.
        assert!(elapsed < Duration::from_millis(900), "clean drop took {elapsed:?}");
        drop(writer);
    }
}

#[cfg(all(test, unix))]
mod unix_bind_tests {
    use super::transport;
    use super::*;
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};

    fn temp_endpoint(tag: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("enpin-daemon-{tag}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let endpoint = dir.join("daemon.sock").to_str().expect("utf-8 temp path").to_string();
        (dir, endpoint)
    }

    #[test]
    fn bind_listener_replaces_stale_entries_and_never_touches_a_live_socket() {
        let (dir, endpoint) = temp_endpoint("stale");
        // A stale regular file at the socket path is removed and replaced by a live socket.
        std::fs::write(&endpoint, b"stale").expect("seed stale file");
        let listener = transport::bind_listener(&endpoint).expect("bind over stale file");

        // A live socket is reported as in use and left in place for its owner.
        let err = transport::bind_listener(&endpoint).expect_err("second starter must lose");
        assert_eq!(err.kind(), io::ErrorKind::AddrInUse);
        assert!(Path::new(&endpoint).exists(), "live socket was unlinked by a concurrent starter");
        let _probe = UnixStream::connect(&endpoint).expect("original listener still accepts clients");

        // The dead listener leaves a stale socket behind, which the next starter replaces.
        drop(listener);
        let rebound = transport::bind_listener(&endpoint).expect("bind over stale socket");
        let _probe = UnixStream::connect(&endpoint).expect("rebound listener accepts clients");
        drop(rebound);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_starters_elect_exactly_one_listener_per_round() {
        let (dir, endpoint) = temp_endpoint("race");
        const STARTERS: usize = 4;
        const ROUNDS: usize = 25;
        for round in 0..ROUNDS {
            // The previous round's dead listener (or nothing in round 0) is the stale input, and
            // the leftover `.lock` file from earlier rounds must never block a new start.
            let barrier = Arc::new(std::sync::Barrier::new(STARTERS));
            let starters: Vec<_> = (0..STARTERS)
                .map(|_| {
                    let barrier = Arc::clone(&barrier);
                    let endpoint = endpoint.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        transport::bind_listener(&endpoint)
                    })
                })
                .collect();
            let mut winners = Vec::new();
            for starter in starters {
                match starter.join().expect("starter thread") {
                    Ok(listener) => winners.push(listener),
                    Err(e) => assert_eq!(e.kind(), io::ErrorKind::AddrInUse, "round {round}: {e}"),
                }
            }
            assert_eq!(winners.len(), 1, "round {round}: exactly one starter must own the endpoint");
            // The winner's socket is still reachable, so no loser unlinked it on the way past.
            let _probe = UnixStream::connect(&endpoint)
                .unwrap_or_else(|e| panic!("round {round}: live socket was unlinked: {e}"));
            drop(winners);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
