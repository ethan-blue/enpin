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

use crate::{serve_session, Pools, ServerState, SERVER_VERSION};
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

// The daemon cannot change process-wide write settings per session.
fn policy_digest() -> String {
    let mut policy = SERVER_VERSION.as_bytes().to_vec();
    for key in [
        "ENPIN_DURABILITY", "ENPIN_LOCK_DIR", "ENPIN_LOCK_TIMEOUT_MS",
        "ENPIN_RECOVERY_ROOT", "ENPIN_RECOVERY_WAL", "ENPIN_RESCUE_LATE_ADS",
    ] {
        let value = std::env::var_os(key).or_else(|| std::env::var_os(key.replacen("ENPIN_", "PI_CHARSET_", 1)));
        policy.push(u8::from(value.is_some()));
        if let Some(value) = value {
            policy.extend_from_slice(value.as_encoded_bytes());
        }
        policy.push(0);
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
    const ERROR_IO_PENDING: u32 = 997;
    const ERROR_PIPE_CONNECTED: u32 = 535;
    const ERROR_BROKEN_PIPE: u32 = 109;
    const ERROR_PIPE_BUSY: u32 = 231;
    const ERROR_ACCESS_DENIED: u32 = 5;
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
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn CancelIoEx(handle: *mut c_void, ov: *mut Overlapped) -> i32;
        fn FlushFileBuffers(handle: *mut c_void) -> i32;
        fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub struct OwnedPipe {
        handle: *mut c_void,
        is_server: bool,
    }
    unsafe impl Send for OwnedPipe {}
    unsafe impl Sync for OwnedPipe {}

    impl Drop for OwnedPipe {
        fn drop(&mut self) {
            unsafe {
                if self.is_server {
                    // Wait until the client drains any unread response bytes in the kernel pipe
                    // buffer before calling DisconnectNamedPipe (which otherwise discards them
                    // and returns ERROR_PIPE_NOT_CONNECTED / 233 to the client).
                    let _ = FlushFileBuffers(self.handle);
                    let _ = CancelIoEx(self.handle, std::ptr::null_mut());
                    let _ = DisconnectNamedPipe(self.handle);
                } else {
                    let _ = CancelIoEx(self.handle, std::ptr::null_mut());
                }
                CloseHandle(self.handle);
            }
        }
    }

    struct AutoEvent(*mut c_void);
    impl AutoEvent {
        fn new() -> io::Result<Self> {
            let h = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if h.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(h))
        }
    }
    impl Drop for AutoEvent {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0); }
        }
    }

    pub struct PipeReader(pub Arc<OwnedPipe>);
    pub struct PipeWriter(pub Arc<OwnedPipe>);

    impl Read for PipeReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let ev = AutoEvent::new()?;
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: ev.0,
            };
            let mut got = 0u32;
            let to_read = buf.len().min(u32::MAX as usize) as u32;
            let ok = unsafe { ReadFile(self.0.handle, buf.as_mut_ptr(), to_read, &mut got, &mut ov) };
            if ok != 0 {
                return Ok(got as usize);
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE {
                return Ok(0);
            }
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            unsafe { WaitForSingleObject(ev.0, INFINITE) };
            let ok2 = unsafe { GetOverlappedResult(self.0.handle, &mut ov, &mut got, 1) };
            if ok2 != 0 {
                return Ok(got as usize);
            }
            let err2 = unsafe { GetLastError() };
            if err2 == ERROR_BROKEN_PIPE {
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
            let ev = AutoEvent::new()?;
            let mut ov = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: ev.0,
            };
            let mut wrote = 0u32;
            let to_write = buf.len().min(u32::MAX as usize) as u32;
            let ok = unsafe { WriteFile(self.0.handle, buf.as_ptr(), to_write, &mut wrote, &mut ov) };
            if ok != 0 {
                return Ok(wrote as usize);
            }
            let err = unsafe { GetLastError() };
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            unsafe { WaitForSingleObject(ev.0, INFINITE) };
            let ok2 = unsafe { GetOverlappedResult(self.0.handle, &mut ov, &mut wrote, 1) };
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
        Ok(OwnedPipe { handle: h, is_server: true })
    }

    pub fn wait_for_client(pipe: &OwnedPipe) -> io::Result<()> {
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
            return Ok(());
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            return Ok(());
        }
        if err != ERROR_IO_PENDING {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        unsafe { WaitForSingleObject(ev.0, INFINITE) };
        let mut dummy = 0u32;
        if unsafe { GetOverlappedResult(pipe.handle, &mut ov, &mut dummy, 1) } != 0 {
            return Ok(());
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
                let arc = Arc::new(OwnedPipe { handle: h, is_server: false });
                return Ok((PipeReader(Arc::clone(&arc)), PipeWriter(arc)));
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_PIPE_BUSY {
                let rem = deadline.saturating_duration_since(std::time::Instant::now()).as_millis() as u32;
                if rem == 0 {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "Named pipe busy"));
                }
                unsafe { WaitNamedPipeW(wide.as_ptr(), rem.min(100)) };
                continue;
            }
            return Err(io::Error::from_raw_os_error(err as i32));
        }
    }

    pub fn split_server(pipe: OwnedPipe) -> (PipeReader, PipeWriter) {
        let arc = Arc::new(pipe);
        (PipeReader(Arc::clone(&arc)), PipeWriter(arc))
    }
}

#[cfg(unix)]
mod transport {
    use std::io;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;

    pub type PipeReader = UnixStream;
    pub type PipeWriter = UnixStream;

    pub fn bind_listener(endpoint: &str) -> io::Result<UnixListener> {
        let p = Path::new(endpoint);
        if p.exists() {
            if UnixStream::connect(p).is_ok() {
                return Err(io::Error::new(io::ErrorKind::AddrInUse, "Daemon socket already active"));
            }
            let _ = std::fs::remove_file(p);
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
                std::ptr::null(),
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
    #[cfg(not(windows))]
    {
        let mut cmd = std::process::Command::new(exe);
        cmd.arg("--daemon")
            .arg("--daemon-endpoint")
            .arg(endpoint)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let _child = cmd.spawn()?;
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
    serde_json::from_str(line.trim()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

/// Attach a stdio MCP client to the shared local daemon (auto-spawning the daemon on demand).
/// Returns `Ok(())` when the proxied session finishes cleanly on stdin EOF, or `Err` if local
/// daemon attachment failed so the caller can fall back seamlessly to standalone mode.
pub fn run_shared_client_proxy(
    handshake: &SessionHandshake,
    endpoint_override: Option<&str>,
) -> io::Result<()> {
    let ep = daemon_endpoint(endpoint_override);
    let (mut pipe_reader, mut pipe_writer) = match transport::connect_client(&ep, 100) {
        Ok(pair) => pair,
        Err(_) => {
            let _ = spawn_detached_daemon(&ep);
            let deadline = Instant::now() + Duration::from_millis(2500);
            loop {
                match transport::connect_client(&ep, 100) {
                    Ok(pair) => break pair,
                    Err(e) => {
                        if Instant::now() >= deadline {
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(15));
                    }
                }
            }
        }
    };

    // Send 1-line session configuration header so the daemon forks an isolated CharsetStore session.
    let init_line = json!({ "__enpin_session_v2__": handshake, "policy": policy_digest() }).to_string();
    writeln!(pipe_writer, "{init_line}")?;
    pipe_writer.flush()?;
    // Do not consume stdin until the daemon accepts the client's write policy.
    let mut ack = [0u8; 1];
    pipe_reader.read_exact(&mut ack)?;
    if ack != [1] {
        return Err(io::Error::other("incompatible daemon policy"));
    }

    // Full-duplex zero-reparse byte proxy:
    // - Thread 1 copies daemon responses -> process stdout.
    // - Main thread copies process stdin -> daemon pipe, then signals half-close via an
    //   in-band EOF sentinel so the daemon drains all in-flight responses before disconnecting.
    let out_thread = std::thread::Builder::new()
        .name("enpin-proxy-out".into())
        .spawn(move || {
            let mut stdout = io::stdout().lock();
            let mut buf = [0u8; 16384];
            while let Ok(n) = pipe_reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if stdout.write_all(&buf[..n]).is_err() {
                    break;
                }
                let _ = stdout.flush();
            }
        })?;

    let mut stdin = io::stdin().lock();
    let mut buf = [0u8; 16384];
    while let Ok(n) = stdin.read(&mut buf) {
        if n == 0 {
            break;
        }
        if pipe_writer.write_all(&buf[..n]).is_err() {
            break;
        }
        let _ = pipe_writer.flush();
    }
    // Windows Named Pipes lack TCP/Unix half-close (`shutdown(Write)`), so send an explicit
    // session EOF frame; `serve_session` drains all queued work and closes the server end cleanly.
    let _ = pipe_writer.write_all(b"\n{\"__enpin_eof__\":true}\n");
    let _ = pipe_writer.flush();
    drop(pipe_writer);
    let _ = out_thread.join();
    Ok(())
}

struct DaemonContext {
    started_ms: u64,
    shared_store: Arc<CharsetStore>,
    shared_search: Arc<SearchEngine>,
    pools: Arc<Pools>,
    active_clients: AtomicUsize,
    total_sessions: AtomicU64,
    last_activity_ms: AtomicU64,
    shutdown: AtomicBool,
    endpoint: String,
}

fn wake_acceptor(endpoint: &str) {
    let _ = transport::connect_client(endpoint, 50);
}

fn handle_daemon_connection(
    ctx: Arc<DaemonContext>,
    reader: transport::PipeReader,
    mut writer: transport::PipeWriter,
) {
    let mut br = BufReader::new(reader);
    let mut first_line = String::new();
    match br.read_line(&mut first_line) {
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
                    ctx.shutdown.store(true, Ordering::Release);
                    let resp = json!({ "ok": true, "stopping": true, "pid": std::process::id() });
                    let _ = writeln!(writer, "{resp}");
                    let _ = writer.flush();
                    let ep = ctx.endpoint.clone();
                    std::thread::spawn(move || wake_acceptor(&ep));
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
                    return;
                }
                if writer.write_all(&[1]).and_then(|_| writer.flush()).is_err() {
                    return;
                }
                ctx.active_clients.fetch_add(1, Ordering::AcqRel);
                ctx.total_sessions.fetch_add(1, Ordering::Relaxed);
                ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);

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

                ctx.active_clients.fetch_sub(1, Ordering::AcqRel);
                ctx.last_activity_ms.store(now_ms(), Ordering::Relaxed);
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
        total_sessions: AtomicU64::new(0),
        last_activity_ms: AtomicU64::new(now_ms()),
        shutdown: AtomicBool::new(false),
        endpoint: endpoint.clone(),
    });

    // Idle auto-shutdown watchdog thread.
    {
        let watch_ctx = Arc::clone(&ctx);
        let idle_ms = idle_timeout_secs() * 1000;
        let _ = std::thread::Builder::new()
            .name("enpin-daemon-idle".into())
            .spawn(move || {
                while !watch_ctx.shutdown.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_secs(5));
                    if watch_ctx.active_clients.load(Ordering::Acquire) == 0 {
                        let idle = now_ms().saturating_sub(watch_ctx.last_activity_ms.load(Ordering::Relaxed));
                        if idle >= idle_ms {
                            watch_ctx.shutdown.store(true, Ordering::Release);
                            wake_acceptor(&watch_ctx.endpoint);
                            break;
                        }
                    }
                }
            });
    }

    #[cfg(windows)]
    {
        // Pre-allocate the first pipe instance exclusively, then keep a spare listening instance
        // ready immediately after each accept so 32+ simultaneous client bursts avoid ERROR_PIPE_BUSY.
        let mut next_pipe = match transport::create_server_instance(&endpoint, true) {
            Ok(p) => p,
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                // Another daemon instance won the startup race — exit cleanly.
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        while !ctx.shutdown.load(Ordering::Acquire) {
            let connected = next_pipe;
            if let Err(_) = transport::wait_for_client(&connected) {
                match transport::create_server_instance(&endpoint, false) {
                    Ok(p) => {
                        next_pipe = p;
                        continue;
                    }
                    Err(e) => return Err(e),
                }
            }
            if ctx.shutdown.load(Ordering::Acquire) {
                break;
            }
            // Create the next listening instance BEFORE spawning the handler thread so waiting
            // clients can immediately attach without hitting ERROR_PIPE_BUSY.
            next_pipe = transport::create_server_instance(&endpoint, false)?;
            let (reader, writer) = transport::split_server(connected);
            let conn_ctx = Arc::clone(&ctx);
            let _ = std::thread::Builder::new()
                .name("enpin-daemon-conn".into())
                .spawn(move || handle_daemon_connection(conn_ctx, reader, writer));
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
            let conn_ctx = Arc::clone(&ctx);
            let _ = std::thread::Builder::new()
                .name("enpin-daemon-conn".into())
                .spawn(move || handle_daemon_connection(conn_ctx, reader, writer));
        }
        let _ = std::fs::remove_file(&endpoint);
        Ok(())
    }
}
