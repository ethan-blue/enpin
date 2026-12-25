//! In-process Node-API v8 bridge exposing `enpin-core` directly inside `node.exe`
//! (Pi extension & Node hosts) with ZERO external N-API crates and ZERO child-process IPC.
//!
//! Runs inside the signed host `node.exe` process:
//! - Non-blocking `invokeAsync(sessionId, op, payloadJson) -> Promise<string>` executes on libuv
//!   worker threads via `napi_create_async_work` (never stalls the JS event loop on large files).
//! - Direct `invokeSync(sessionId, op, payloadJson) -> string` serves tiny control/state calls in ~5us.
//! - Every N-API call is status-checked and worker panics are contained with `catch_unwind`
//!   (the workspace release profile builds with `panic = "unwind"`), so a failing operation never
//!   unwinds into Node and no null `napi_value` reaches `napi_resolve_deferred`.

#![allow(non_camel_case_types)]

use parking_lot::Mutex;
use enpin_core::edit::{
    execute_apply_patch_with_receipt, execute_pi_exact_edit, execute_pi_exact_edit_try_fast,
    execute_single_edit_with_expected_plan_version, preview_single_edit_with_expected_plan_version,
    ExactEdit, HashlineEditOp,
};
use enpin_core::encoding::{normalize_encoding, LineEndingKind};
use enpin_core::lock::normalize_path_key;
use enpin_core::read_view::{
    build_file_outline_from_symbols, extract_symbol_view_from_symbols, format_line_ranges,
    format_pi_read_view, slice_lines_bounded,
};
use enpin_core::search::{SearchCursor, SearchEngine, SearchQuery};
use enpin_core::store::{CharsetStore, FileSnapshot, WriteOutcome};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::borrow::Cow;
use std::ffi::{c_char, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

const PKG_VERSION: &str = env!("CARGO_PKG_VERSION");

type napi_env = *mut c_void;
type napi_value = *mut c_void;
type napi_callback_info = *mut c_void;
type napi_deferred = *mut c_void;
type napi_async_work = *mut c_void;
type napi_status = i32;

const NAPI_OK: napi_status = 0;
/// Status reported when Node returns `napi_ok` together with a null value.
const NAPI_GENERIC_FAILURE: napi_status = 9;
const NAPI_AUTO_LENGTH: usize = usize::MAX;

/// Largest integer an `f64` represents exactly (JS `Number.MAX_SAFE_INTEGER`, 2^53 - 1).
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Envelope used when the native response itself cannot be encoded for JS. The operation has
/// already run, so the outcome is reported as uncertain.
const UNENCODABLE_RESPONSE_JSON: &str =
    r#"{"ok":false,"error":"[ENGINE_ERROR; uncertain] Native bridge could not encode the response. Re-read the target before retrying."}"#;
/// Nothing has executed when scheduling fails, so these outcomes are `not_applied`.
const SCHEDULE_FAILED_JSON: &str =
    r#"{"ok":false,"error":"[ENGINE_ERROR; not_applied] Failed to schedule N-API async work."}"#;
const QUEUE_FAILED_JSON: &str =
    r#"{"ok":false,"error":"[ENGINE_ERROR; not_applied] Failed to queue N-API async work."}"#;

type NapiCallback = unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value;
type NapiAsyncExecute = unsafe extern "C" fn(napi_env, *mut c_void);
type NapiAsyncComplete = unsafe extern "C" fn(napi_env, napi_status, *mut c_void);

type NapiGetCbInfo = unsafe extern "C" fn(
    napi_env, napi_callback_info, *mut usize, *mut napi_value, *mut napi_value, *mut *mut c_void,
) -> napi_status;
type NapiGetValueStringUtf8 = unsafe extern "C" fn(
    napi_env, napi_value, *mut c_char, usize, *mut usize,
) -> napi_status;
type NapiGetValueDouble = unsafe extern "C" fn(napi_env, napi_value, *mut f64) -> napi_status;
type NapiCreateStringUtf8 = unsafe extern "C" fn(
    napi_env, *const c_char, usize, *mut napi_value,
) -> napi_status;
type NapiCreateDouble = unsafe extern "C" fn(napi_env, f64, *mut napi_value) -> napi_status;
type NapiGetBoolean = unsafe extern "C" fn(napi_env, bool, *mut napi_value) -> napi_status;
type NapiCreateFunction = unsafe extern "C" fn(
    napi_env, *const c_char, usize, NapiCallback, *mut c_void, *mut napi_value,
) -> napi_status;
type NapiSetNamedProperty = unsafe extern "C" fn(
    napi_env, napi_value, *const c_char, napi_value,
) -> napi_status;
type NapiCreatePromise = unsafe extern "C" fn(
    napi_env, *mut napi_deferred, *mut napi_value,
) -> napi_status;
type NapiResolveDeferred = unsafe extern "C" fn(
    napi_env, napi_deferred, napi_value,
) -> napi_status;
type NapiCreateAsyncWork = unsafe extern "C" fn(
    napi_env, napi_value, napi_value, NapiAsyncExecute, NapiAsyncComplete, *mut c_void, *mut napi_async_work,
) -> napi_status;
type NapiQueueAsyncWork = unsafe extern "C" fn(napi_env, napi_async_work) -> napi_status;
type NapiDeleteAsyncWork = unsafe extern "C" fn(napi_env, napi_async_work) -> napi_status;

#[derive(Clone, Copy)]
struct Api {
    get_cb_info: NapiGetCbInfo,
    get_str: NapiGetValueStringUtf8,
    get_f64: NapiGetValueDouble,
    create_str: NapiCreateStringUtf8,
    create_f64: NapiCreateDouble,
    get_bool: NapiGetBoolean,
    create_fn: NapiCreateFunction,
    set_prop: NapiSetNamedProperty,
    create_promise: NapiCreatePromise,
    resolve_deferred: NapiResolveDeferred,
    create_async_work: NapiCreateAsyncWork,
    queue_async_work: NapiQueueAsyncWork,
    delete_async_work: NapiDeleteAsyncWork,
}

#[cfg(not(windows))]
extern "C" {
    fn napi_get_cb_info(e: napi_env, i: napi_callback_info, ac: *mut usize, av: *mut napi_value, t: *mut napi_value, d: *mut *mut c_void) -> napi_status;
    fn napi_get_value_string_utf8(e: napi_env, v: napi_value, b: *mut c_char, bl: usize, r: *mut usize) -> napi_status;
    fn napi_get_value_double(e: napi_env, v: napi_value, r: *mut f64) -> napi_status;
    fn napi_create_string_utf8(e: napi_env, s: *const c_char, l: usize, r: *mut napi_value) -> napi_status;
    fn napi_create_double(e: napi_env, v: f64, r: *mut napi_value) -> napi_status;
    fn napi_get_boolean(e: napi_env, v: bool, r: *mut napi_value) -> napi_status;
    fn napi_create_function(e: napi_env, n: *const c_char, l: usize, cb: NapiCallback, d: *mut c_void, r: *mut napi_value) -> napi_status;
    fn napi_set_named_property(e: napi_env, o: napi_value, n: *const c_char, v: napi_value) -> napi_status;
    fn napi_create_promise(e: napi_env, d: *mut napi_deferred, p: *mut napi_value) -> napi_status;
    fn napi_resolve_deferred(e: napi_env, d: napi_deferred, v: napi_value) -> napi_status;
    fn napi_create_async_work(e: napi_env, res: napi_value, name: napi_value, exec: NapiAsyncExecute, done: NapiAsyncComplete, data: *mut c_void, w: *mut napi_async_work) -> napi_status;
    fn napi_queue_async_work(e: napi_env, w: napi_async_work) -> napi_status;
    fn napi_delete_async_work(e: napi_env, w: napi_async_work) -> napi_status;
}

static API: OnceLock<Api> = OnceLock::new();

impl Api {
    #[cfg(not(windows))]
    fn load() -> Option<Api> {
        Some(Api {
            get_cb_info: napi_get_cb_info,
            get_str: napi_get_value_string_utf8,
            get_f64: napi_get_value_double,
            create_str: napi_create_string_utf8,
            create_f64: napi_create_double,
            get_bool: napi_get_boolean,
            create_fn: napi_create_function,
            set_prop: napi_set_named_property,
            create_promise: napi_create_promise,
            resolve_deferred: napi_resolve_deferred,
            create_async_work: napi_create_async_work,
            queue_async_work: napi_queue_async_work,
            delete_async_work: napi_delete_async_work,
        })
    }

    #[cfg(windows)]
    fn load() -> Option<Api> {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetModuleHandleA(module_name: *const u8) -> *mut c_void;
            fn GetProcAddress(module: *mut c_void, proc_name: *const u8) -> *mut c_void;
        }
        unsafe fn sym<T>(host: *mut c_void, name: &str) -> Option<T> {
            let mut b = Vec::with_capacity(name.len() + 1);
            b.extend_from_slice(name.as_bytes());
            b.push(0);
            let addr = GetProcAddress(host, b.as_ptr());
            if addr.is_null() {
                None
            } else {
                Some(std::mem::transmute_copy::<*mut c_void, T>(&addr))
            }
        }
        unsafe {
            let host = GetModuleHandleA(std::ptr::null());
            if host.is_null() {
                return None;
            }
            Some(Api {
                get_cb_info: sym(host, "napi_get_cb_info")?,
                get_str: sym(host, "napi_get_value_string_utf8")?,
                get_f64: sym(host, "napi_get_value_double")?,
                create_str: sym(host, "napi_create_string_utf8")?,
                create_f64: sym(host, "napi_create_double")?,
                get_bool: sym(host, "napi_get_boolean")?,
                create_fn: sym(host, "napi_create_function")?,
                set_prop: sym(host, "napi_set_named_property")?,
                create_promise: sym(host, "napi_create_promise")?,
                resolve_deferred: sym(host, "napi_resolve_deferred")?,
                create_async_work: sym(host, "napi_create_async_work")?,
                queue_async_work: sym(host, "napi_queue_async_work")?,
                delete_async_work: sym(host, "napi_delete_async_work")?,
            })
        }
    }
}

struct NapiSession {
    store: CharsetStore,
    search: SearchEngine,
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);
static SESSIONS: OnceLock<Mutex<HashMap<u64, Arc<NapiSession>>>> = OnceLock::new();

fn sessions() -> &'static Mutex<HashMap<u64, Arc<NapiSession>>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_session(id: u64) -> Option<Arc<NapiSession>> {
    sessions().lock().get(&id).cloned()
}

unsafe fn read_js_string(api: &Api, env: napi_env, val: napi_value) -> Option<String> {
    if val.is_null() {
        return None;
    }
    let mut len = 0usize;
    if (api.get_str)(env, val, std::ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return None;
    }
    let mut buf = vec![0u8; len + 1];
    let mut copied = 0usize;
    if (api.get_str)(env, val, buf.as_mut_ptr() as *mut c_char, buf.len(), &mut copied) != NAPI_OK {
        return None;
    }
    buf.truncate(copied);
    String::from_utf8(buf).ok()
}

unsafe fn read_js_u64(api: &Api, env: napi_env, val: napi_value) -> Option<u64> {
    if val.is_null() {
        return None;
    }
    let mut num = 0.0f64;
    if (api.get_f64)(env, val, &mut num) != NAPI_OK {
        return None;
    }
    checked_u64_from_f64(num)
}

/// Strict conversion for JS numbers that must be integers (session ids). Fractional, negative,
/// non-finite and unsafe-integer values are rejected instead of being truncated by `as u64`.
fn checked_u64_from_f64(num: f64) -> Option<u64> {
    if !num.is_finite() || num < 0.0 || num.fract() != 0.0 || num > MAX_SAFE_INTEGER {
        return None;
    }
    Some(num as u64)
}

/// Creates a JS string or reports the Node status. Callers must never forward a null
/// `napi_value` to `napi_resolve_deferred` or `napi_create_async_work`.
unsafe fn make_js_string(api: &Api, env: napi_env, s: &str) -> Result<napi_value, napi_status> {
    make_js_bytes(api, env, s.as_bytes())
}

/// Same as [`make_js_string`] for raw UTF-8 bytes, so a serialized JSON response needs no `&str` detour.
/// `napi_create_string_utf8` copies the bytes; a null result is reported as a generic failure.
unsafe fn make_js_bytes(api: &Api, env: napi_env, bytes: &[u8]) -> Result<napi_value, napi_status> {
    let mut out = std::ptr::null_mut();
    let status = (api.create_str)(env, bytes.as_ptr() as *const c_char, bytes.len(), &mut out);
    if status != NAPI_OK {
        return Err(status);
    }
    if out.is_null() {
        return Err(NAPI_GENERIC_FAILURE);
    }
    Ok(out)
}

/// Serialize `value` straight into a byte buffer; the JSON wire form skips the `String` validation pass.
fn value_to_bytes(value: &Value, out: &mut Vec<u8>) -> bool {
    out.clear();
    serde_json::to_writer(out, value).is_ok()
}

/// Callback return value for a fallible string: `false` when Node cannot allocate the string.
/// The JS wrapper rejects a non-string envelope as a native failure instead of reading garbage.
/// A null return is the last resort: Node maps it to `undefined`, or propagates the exception
/// that made `napi_create_string_utf8` report `napi_pending_exception`.
unsafe fn js_string_or_false(api: &Api, env: napi_env, s: &str) -> napi_value {
    js_bytes_or_false(api, env, s.as_bytes())
}

unsafe fn js_bytes_or_false(api: &Api, env: napi_env, bytes: &[u8]) -> napi_value {
    match make_js_bytes(api, env, bytes) {
        Ok(value) => value,
        Err(_) => {
            let mut fallback = std::ptr::null_mut();
            if (api.get_bool)(env, false, &mut fallback) == NAPI_OK && !fallback.is_null() {
                fallback
            } else {
                std::ptr::null_mut()
            }
        }
    }
}

/// Resolves `deferred` with `payload`, degrading to a constant error envelope and then to the
/// boolean `false` when Node cannot allocate the string. `napi_resolve_deferred` dereferences its
/// value, so the promise is left pending instead of ever receiving null.
unsafe fn resolve_deferred_json(api: &Api, env: napi_env, deferred: napi_deferred, payload: &[u8]) {
    let value = match make_js_bytes(api, env, payload) {
        Ok(value) => value,
        Err(_) => match make_js_string(api, env, UNENCODABLE_RESPONSE_JSON) {
            Ok(value) => value,
            Err(_) => {
                let mut fallback = std::ptr::null_mut();
                if (api.get_bool)(env, false, &mut fallback) != NAPI_OK || fallback.is_null() {
                    return;
                }
                fallback
            }
        },
    };
    (api.resolve_deferred)(env, deferred, value);
}

// Request payloads borrow their string fields from the JSON text instead of copying them, so a 1 MiB
// `content` or `patch` with no escape sequences is never duplicated on its way from JS to the store.
// `Cow` is required rather than `&str`: serde_json only produces borrowed strings for unescaped JSON
// strings, and a bare `&str` field rejects every escaped one (any Windows path, newline or quote).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiReadReq<'a> {
    #[serde(borrow)]
    abs_path: Cow<'a, str>,
    #[serde(borrow)]
    display_path: Option<Cow<'a, str>>,
    offset: Option<usize>,
    limit: Option<usize>,
    ranges: Option<Vec<[usize; 2]>>,
    outline: Option<bool>,
    #[serde(borrow)]
    symbol: Option<Cow<'a, str>>,
    hashlines: Option<bool>,
    #[serde(borrow)]
    caller_id: Option<Cow<'a, str>>,
    max_bytes: Option<usize>,
    max_lines: Option<usize>,
    full_text: Option<bool>,
    pi_format: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiEditReq<'a> {
    #[serde(borrow)]
    abs_path: Cow<'a, str>,
    #[serde(borrow)]
    display_path: Option<Cow<'a, str>>,
    edits: Option<Vec<ExactEdit>>,
    hashlines: Option<Vec<HashlineEditOp>>,
    #[serde(borrow)]
    patch: Option<Cow<'a, str>>,
    #[serde(borrow)]
    whole_file: Option<Cow<'a, str>>,
    #[serde(borrow)]
    expected_version: Option<Cow<'a, str>>,
    #[serde(borrow)]
    expected_plan_version: Option<Cow<'a, str>>,
    dry_run: Option<bool>,
    #[serde(borrow)]
    caller_id: Option<Cow<'a, str>>,
    window_pad: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiWriteReq<'a> {
    #[serde(borrow)]
    abs_path: Cow<'a, str>,
    #[serde(borrow)]
    content: Cow<'a, str>,
    #[serde(borrow)]
    expected_version: Option<Cow<'a, str>>,
    #[serde(borrow)]
    caller_id: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiUndoReq<'a> {
    #[serde(borrow)]
    target: Option<Cow<'a, str>>,
    #[serde(borrow)]
    cwd: Cow<'a, str>,
    dry_run: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiApplyPatchReq<'a> {
    #[serde(borrow)]
    cwd: Cow<'a, str>,
    #[serde(borrow)]
    patch: Cow<'a, str>,
    expected_versions: Option<HashMap<String, String>>,
    #[serde(borrow)]
    caller_id: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiGrepReq<'a> {
    #[serde(borrow)]
    pattern: Option<Cow<'a, str>>,
    #[serde(borrow)]
    patterns: Option<Vec<Cow<'a, str>>>,
    #[serde(borrow)]
    path: Option<Cow<'a, str>>,
    #[serde(borrow)]
    cwd: Cow<'a, str>,
    #[serde(borrow)]
    glob: Option<Cow<'a, str>>,
    ignore_case: Option<bool>,
    literal: Option<bool>,
    context: Option<usize>,
    limit: Option<usize>,
    files_only: Option<bool>,
    hashlines: Option<bool>,
    bypass_index: Option<bool>,
    page: Option<SearchCursor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiBaselineReq<'a> {
    #[serde(borrow)]
    key: Cow<'a, str>,
    #[serde(borrow)]
    version: Cow<'a, str>,
    #[serde(borrow)]
    caller_id: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiPathReq<'a> {
    #[serde(borrow)]
    abs_path: Cow<'a, str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PiFixReq<'a> {
    #[serde(borrow)]
    action: Cow<'a, str>,
    #[serde(borrow)]
    abs_path: Cow<'a, str>,
    #[serde(borrow)]
    to: Option<Cow<'a, str>>,
    bom: Option<bool>,
    dry_run: Option<bool>,
}

fn dispatch_op(session: &NapiSession, op: &str, payload: &str) -> Value {
    // Keep unwinding inside Rust. A panic may occur after a mutation became visible.
    // The envelope is assembled by moving `data` into place; `json!` would deep-copy the whole tree.
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dispatch_inner(session, op, payload))) {
        Ok(Ok(data)) => {
            let mut envelope = serde_json::Map::new();
            envelope.insert("ok".into(), Value::Bool(true));
            envelope.insert("data".into(), data);
            Value::Object(envelope)
        }
        Ok(Err(error)) => json!({ "ok": false, "error": error }),
        Err(_) => json!({ "ok": false, "error": "[ENGINE_ERROR; uncertain] Native operation panicked. Re-read the target before retrying." }),
    }
}

/// Read envelope shared by both view modes; `text` is moved in rather than copied through `json!`.
fn read_envelope(text: String, truncated: bool, truncation: Option<Value>, snap: &FileSnapshot) -> Value {
    let mut out = serde_json::Map::new();
    out.insert("text".into(), Value::String(text));
    out.insert("truncated".into(), Value::Bool(truncated));
    // The Pi view always carries the key (null when absent); the plain read omits it, exactly as before.
    if let Some(truncation) = truncation {
        out.insert("truncation".into(), truncation);
    }
    out.insert("version".into(), Value::String(snap.sha1.clone()));
    out.insert("key".into(), Value::String(snap.key.clone()));
    out.insert("encoding".into(), Value::String(snap.encoding.clone()));
    out.insert("kind".into(), Value::String(format!("{:?}", snap.verdict.kind).to_ascii_lowercase()));
    out.insert("bom".into(), Value::Bool(snap.bom));
    out.insert("eol".into(), Value::String(snap.eol.as_str().to_string()));
    out.insert("bytesOnDisk".into(), Value::Number(snap.raw.len().into()));
    out.insert("transcoded".into(), Value::Bool(snap.encoding != "UTF-8"));
    Value::Object(out)
}

fn execute_pi_read(session: &NapiSession, req: &PiReadReq<'_>) -> Result<Value, String> {
    let path = PathBuf::from(req.abs_path.as_ref());
    let snap = session.store.read_snapshot(&path, req.caller_id.as_deref())?;
    let max_bytes = req.max_bytes.unwrap_or(50 * 1024);
    let hashlines = match req.hashlines {
        Some(v) => v,
        None if req.pi_format == Some(true) => session.store.hashlines_for(&path),
        None => false,
    };
    if req.pi_format == Some(true) {
        let max_lines = req.max_lines.unwrap_or(2000);
        let display = req.display_path.as_deref().unwrap_or(req.abs_path.as_ref());
        let formatted = format_pi_read_view(
            &snap.text,
            display,
            req.offset,
            req.limit,
            hashlines,
            max_lines,
            max_bytes,
        )?;
        let truncation = Some(serde_json::to_value(&formatted.truncation).unwrap_or(Value::Null));
        return Ok(read_envelope(formatted.text, formatted.truncated, truncation, &snap));
    }
    let enc_label: Option<String> = if snap.encoding == "UTF-8"
        && !snap.bom
        && matches!(snap.eol.as_str(), "LF" | "NONE")
    {
        None
    } else {
        let enc = if snap.bom {
            format!("{} BOM", snap.encoding)
        } else {
            snap.encoding.clone()
        };
        Some(if snap.eol.as_str() == "NONE" {
            enc
        } else {
            format!("{enc} · {}", snap.eol.as_str())
        })
    };
    let (text, truncated) = if req.full_text == Some(true) {
        // The only unavoidable copy: the snapshot's text moves into the JSON tree.
        (snap.text.as_str().to_string(), false)
    } else if req.outline == Some(true) {
        let syms = snap.symbols();
        let total_lines = if snap.text.is_empty() {
            0
        } else {
            snap.text.as_bytes().iter().filter(|&&b| b == b'\n').count()
                + usize::from(!snap.text.ends_with('\n'))
        };
        let view = build_file_outline_from_symbols(
            &snap.text,
            total_lines,
            &syms,
            req.offset,
            req.limit,
            enc_label.as_deref(),
            max_bytes,
        );
        (view.text, view.truncated)
    } else if let Some(ref sym) = req.symbol {
        let syms = snap.symbols();
        let view = extract_symbol_view_from_symbols(
            &snap.text,
            &syms,
            sym,
            hashlines,
            enc_label.as_deref(),
            max_bytes,
        );
        (view.text, view.truncated)
    } else if let Some(ref ranges) = req.ranges {
        let pairs: Vec<(usize, usize)> = ranges.iter().map(|r| (r[0], r[1])).collect();
        let view = format_line_ranges(&snap.text, &pairs, hashlines, max_bytes)?;
        (view.text, view.truncated)
    } else {
        let offset = req.offset.unwrap_or(1);
        let limit = req.limit.unwrap_or(2000);
        let slice = slice_lines_bounded(&snap.text, offset, limit, hashlines, max_bytes);
        (slice.text, slice.truncated)
    };
    Ok(read_envelope(text, truncated, None, &snap))
}

fn may_have_mutated_error(msg: &str) -> bool {
    msg.contains("; uncertain]") || msg.contains("; unknown]")
}

fn write_outcome_json(out: &WriteOutcome, path: &Path) -> Value {
    let key = normalize_path_key(path);
    let mut obj = serde_json::Map::with_capacity(12);
    obj.insert("applied".into(), Value::Bool(out.applied));
    obj.insert("changed".into(), Value::Bool(out.changed));
    obj.insert("verified".into(), Value::Bool(out.verified));
    obj.insert("committed".into(), Value::Bool(out.committed));
    obj.insert("version".into(), Value::String(out.version.clone()));
    obj.insert("encoding".into(), Value::String(out.encoding.clone()));
    obj.insert("bom".into(), Value::Bool(out.bom));
    obj.insert("eol".into(), Value::String(out.eol.clone()));
    obj.insert("bytesOnDisk".into(), Value::Number(out.bytes_on_disk.into()));
    obj.insert("key".into(), Value::String(key));
    if let Some(undo_id) = out.undo_id {
        obj.insert("undoId".into(), Value::Number(undo_id.into()));
    }
    Value::Object(obj)
}

fn execute_pi_write(session: &NapiSession, req: &PiWriteReq<'_>) -> Result<Value, String> {
    let path = PathBuf::from(req.abs_path.as_ref());
    match session.store.write_file_safe(
        &path,
        req.content.as_ref(),
        req.expected_version.as_deref(),
        req.caller_id.as_deref(),
        None,
        "write",
    ) {
        Ok(out) => {
            if out.changed {
                session.search.invalidate_path(&path);
            }
            Ok(write_outcome_json(&out, &path))
        }
        Err(msg) => {
            if may_have_mutated_error(&msg) {
                session.search.invalidate_path(&path);
            }
            Err(msg)
        }
    }
}

fn execute_pi_general_edit(session: &NapiSession, req: &PiEditReq<'_>) -> Result<Value, String> {
    let path = PathBuf::from(req.abs_path.as_ref());
    if req.dry_run == Some(true) {
        let plan = preview_single_edit_with_expected_plan_version(
            &session.store,
            &path,
            req.edits.as_deref(),
            req.hashlines.as_deref(),
            req.patch.as_deref(),
            req.whole_file.as_deref(),
            req.expected_version.as_deref(),
            req.caller_id.as_deref(),
            req.expected_plan_version.as_deref(),
        )?;
        return serde_json::to_value(plan).map_err(|e| e.to_string());
    }
    match execute_single_edit_with_expected_plan_version(
        &session.store,
        &path,
        req.edits.as_deref(),
        req.hashlines.as_deref(),
        req.patch.as_deref(),
        req.whole_file.as_deref(),
        req.expected_version.as_deref(),
        req.caller_id.as_deref(),
        req.expected_plan_version.as_deref(),
    ) {
        Ok(out) => {
            if out.changed {
                session.search.invalidate_path(&path);
            }
            Ok(write_outcome_json(&out, &path))
        }
        Err(msg) => {
            if may_have_mutated_error(&msg) {
                session.search.invalidate_path(&path);
            }
            Err(msg)
        }
    }
}

fn dispatch_inner(session: &NapiSession, op: &str, payload: &str) -> Result<Value, String> {
    match op {
        "pi_read_try_fast" => {
            const SYNC_READ_MAX_BYTES: u64 = 64 * 1024;
            let req: PiReadReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_read_try_fast payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            if !CharsetStore::is_small_regular_for_sync_read(&path, SYNC_READ_MAX_BYTES) {
                return Ok(json!({ "asyncRequired": true }));
            }
            execute_pi_read(session, &req)
        }
        "pi_read" => {
            let req: PiReadReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_read payload: {e}"))?;
            execute_pi_read(session, &req)
        }
        "pi_edit_try_fast" => {
            let req: PiEditReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_edit_try_fast payload: {e}"))?;
            if req.dry_run == Some(true) || req.expected_plan_version.is_some() {
                return Ok(json!({ "busy": true }));
            }
            let Some(ref edits) = req.edits else {
                return Ok(json!({ "busy": true }));
            };
            if req.hashlines.is_some() || req.patch.is_some() || req.whole_file.is_some() {
                return Ok(json!({ "busy": true }));
            }
            let path = PathBuf::from(req.abs_path.as_ref());
            match execute_pi_exact_edit_try_fast(
                &session.store,
                &path,
                req.display_path.as_deref(),
                edits,
                req.expected_version.as_deref(),
                req.caller_id.as_deref(),
                req.window_pad.unwrap_or(6),
            ) {
                Ok(Some(out)) => {
                    if out.changed {
                        session.search.invalidate_path(&path);
                    }
                    serde_json::to_value(out).map_err(|e| e.to_string())
                }
                Ok(None) => Ok(json!({ "busy": true })),
                Err(msg) => {
                    if may_have_mutated_error(&msg) {
                        session.search.invalidate_path(&path);
                    }
                    Err(msg)
                }
            }
        }
        "pi_edit_general_try_fast" => {
            const SYNC_EDIT_MAX_BYTES: u64 = 64 * 1024;
            let req: PiEditReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_edit_general_try_fast payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            let payload_len = req.patch.as_ref().map_or(0, |s| s.len())
                + req.whole_file.as_ref().map_or(0, |s| s.len());
            if payload_len > SYNC_EDIT_MAX_BYTES as usize
                || !CharsetStore::is_small_regular_for_sync_read(&path, SYNC_EDIT_MAX_BYTES)
            {
                return Ok(json!({ "asyncRequired": true }));
            }
            execute_pi_general_edit(session, &req)
        }
        "pi_edit" => {
            let req: PiEditReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_edit payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            if req.dry_run != Some(true) && req.expected_plan_version.is_none() {
                if let Some(ref edits) = req.edits {
                    if req.hashlines.is_none() && req.patch.is_none() && req.whole_file.is_none() {
                        match execute_pi_exact_edit(
                            &session.store,
                            &path,
                            req.display_path.as_deref(),
                            edits,
                            req.expected_version.as_deref(),
                            req.caller_id.as_deref(),
                            req.window_pad.unwrap_or(6),
                        ) {
                            Ok(out) => {
                                if out.changed {
                                    session.search.invalidate_path(&path);
                                }
                                return serde_json::to_value(out).map_err(|e| e.to_string());
                            }
                            Err(msg) => {
                                if may_have_mutated_error(&msg) {
                                    session.search.invalidate_path(&path);
                                }
                                return Err(msg);
                            }
                        }
                    }
                }
            }
            execute_pi_general_edit(session, &req)
        }
        "pi_write_try_fast" => {
            const SYNC_WRITE_MAX_BYTES: usize = 64 * 1024;
            let req: PiWriteReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_write_try_fast payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            if req.content.len() > SYNC_WRITE_MAX_BYTES {
                return Ok(json!({ "asyncRequired": true }));
            }
            if let Ok(meta) = std::fs::symlink_metadata(&path) {
                if !meta.file_type().is_file() || meta.len() > SYNC_WRITE_MAX_BYTES as u64 {
                    return Ok(json!({ "asyncRequired": true }));
                }
            }
            execute_pi_write(session, &req)
        }
        "pi_write" => {
            let req: PiWriteReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_write payload: {e}"))?;
            execute_pi_write(session, &req)
        }
        "pi_undo" => {
            let req: PiUndoReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_undo payload: {e}"))?;
            let before_meta: HashMap<u64, (Option<u64>, Option<usize>, Option<usize>)> = session
                .store
                .list_undo_summary()
                .into_iter()
                .map(|s| (s.id, (s.batch_id, s.before_bytes, s.after_bytes)))
                .collect();
            let dry_run = req.dry_run.unwrap_or(false);
            let items = match session.store.undo_last(
                req.target.as_deref(),
                &PathBuf::from(req.cwd.as_ref()),
                dry_run,
            ) {
                Ok(items) => items,
                Err(msg) => {
                    if !dry_run && may_have_mutated_error(&msg) {
                        session.search.clear();
                    }
                    return Err(msg);
                }
            };
            let enriched: Vec<Value> = items
                .into_iter()
                .map(|item| {
                    let (batch_id, before_bytes, after_bytes) =
                        before_meta.get(&item.id).copied().unwrap_or((None, None, None));
                    let abs = PathBuf::from(&item.path);
                    if !dry_run {
                        session.search.invalidate_path(&abs);
                    }
                    let key = normalize_path_key(&abs);
                    let restored_version = if item.action == "restored" {
                        session.store.lookup_baseline(&key, None)
                    } else {
                        None
                    };
                    json!({
                        "id": item.id,
                        "op": item.op,
                        "action": item.action,
                        "path": item.path,
                        "key": key,
                        "batchId": batch_id,
                        "beforeBytes": before_bytes,
                        "afterBytes": after_bytes,
                        "restoredVersion": restored_version,
                    })
                })
                .collect();
            Ok(Value::Array(enriched))
        }
        "pi_journal_list" => {
            let items = session.store.list_undo_summary();
            serde_json::to_value(items).map_err(|e| e.to_string())
        }
        "pi_apply_patch" => {
            let req: PiApplyPatchReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_apply_patch payload: {e}"))?;
            let cwd = PathBuf::from(req.cwd.as_ref());
            let res = match execute_apply_patch_with_receipt(
                &session.store,
                &cwd,
                req.patch.as_ref(),
                req.expected_versions.as_ref(),
                req.caller_id.as_deref(),
            ) {
                Ok(res) => res,
                Err(err) => {
                    if err.receipt.is_some() || may_have_mutated_error(&err.message) {
                        session.search.clear();
                    }
                    return Err(err.message);
                }
            };
            let any_changed = res.files.iter().any(|f| f.action != "unchanged");
            let mut changed_files = Vec::with_capacity(res.files.len());
            for f in &res.files {
                let target_abs = cwd.join(&f.path);
                session.search.invalidate_path(&target_abs);
                let final_abs = if let Some(ref moved) = f.moved_to {
                    let m_abs = cwd.join(moved);
                    session.search.invalidate_path(&m_abs);
                    m_abs
                } else {
                    target_abs
                };
                let key = normalize_path_key(&final_abs);
                let version = if f.action == "delete" || f.action == "deleted" {
                    None
                } else {
                    session.store.lookup_baseline(&key, req.caller_id.as_deref())
                };
                changed_files.push(json!({
                    "op": f.action,
                    "action": f.action,
                    "path": f.path,
                    "movedTo": f.moved_to,
                    "key": key,
                    "version": version,
                }));
            }
            Ok(json!({
                "applied": any_changed,
                "changed": any_changed,
                "summary": res.summary,
                "batchId": res.batch_id,
                "changedFiles": changed_files,
                "files": res.files,
            }))
        }
        "pi_grep" => {
            let req: PiGrepReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_grep payload: {e}"))?;
            let (pattern, literal) = if let Some(pats) = req.patterns {
                let joined = pats
                    .iter()
                    .map(|p| {
                        let mut esc = String::with_capacity(p.len() * 2);
                        for ch in p.chars() {
                            if "\\.+*?()|[]{}^$".contains(ch) {
                                esc.push('\\');
                            }
                            esc.push(ch);
                        }
                        esc
                    })
                    .collect::<Vec<_>>()
                    .join("|");
                (joined, false)
            } else {
                (req.pattern.unwrap_or_default().into_owned(), req.literal.unwrap_or(false))
            };
            let cwd = PathBuf::from(req.cwd.as_ref());
            let target_path = req.path.map(|p| {
                let pb = PathBuf::from(&*p);
                if pb.is_absolute() { pb } else { cwd.join(pb) }
            });
            let query = SearchQuery {
                pattern,
                path: target_path,
                glob: req.glob.map(|g| g.into_owned()),
                ignore_case: req.ignore_case.unwrap_or(false),
                literal,
                context: req.context.unwrap_or(0),
                limit: req.limit,
                files_only: req.files_only.unwrap_or(false),
                hashlines: req.hashlines.unwrap_or(false),
                page: req.page,
                bypass_index: req.bypass_index.unwrap_or(false),
                cancel: None,
            };
            let out = session.search.search_with_store(&cwd, &query, Some(&session.store))?;
            Ok(json!({
                "text": out.text,
                "filesSearched": out.stats.candidates_checked.max(out.stats.indexed_files),
                "matchCount": out.match_count,
                "truncated": out.truncated,
                "matchLimitReached": out.match_limit_reached,
                "bytesLimitReached": out.bytes_limit_reached,
                "usedIndex": out.stats.mode == "trigram_index" || out.stats.mode == "in_memory_parallel_regex",
                "mode": out.stats.mode,
                "nextCursor": out.next_cursor,
            }))
        }
        "pi_check" => {
            let req: PiPathReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_check payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            let (snap, different_gbk_text) = session.store.inspect_snapshot_for_explain(&path)?;
            Ok(json!({
                "path": snap.abs_path.to_string_lossy(),
                "key": snap.key,
                "version": snap.sha1,
                "encoding": snap.verdict.encoding,
                "bom": snap.bom,
                "eol": snap.eol.as_str(),
                "bytes": snap.raw.len(),
                "candidates": snap.verdict.candidates,
                "differentGbkText": different_gbk_text,
            }))
        }
        "pi_fix" => {
            let req: PiFixReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid pi_fix payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            let dry = req.dry_run.unwrap_or(false);
            match req.action.as_ref() {
                "normalize_eol" => {
                    let target = match req.to.as_deref().map(|s| s.to_ascii_uppercase()) {
                        Some(ref s) if s == "CRLF" => LineEndingKind::CRLF,
                        Some(ref s) if s == "LF" => LineEndingKind::LF,
                        _ => return Err("[INVALID_INPUT; not_applied] normalize_eol requires to='CRLF'|'LF'.".into()),
                    };
                    match session.store.normalize_eol(&path, target, dry) {
                        Ok((changed, message)) => {
                            if changed && !dry {
                                session.search.invalidate_path(&path);
                            }
                            Ok(json!({ "changed": changed, "message": message }))
                        }
                        Err(msg) => {
                            if !dry && may_have_mutated_error(&msg) {
                                session.search.invalidate_path(&path);
                            }
                            Err(msg)
                        }
                    }
                }
                "convert" => {
                    let to = req.to.as_deref().ok_or("[INVALID_INPUT; not_applied] convert requires target encoding.")?;
                    match session.store.convert_encoding(&path, to, req.bom, dry) {
                        Ok((changed, message)) => {
                            if changed && !dry {
                                session.search.invalidate_path(&path);
                            }
                            Ok(json!({ "changed": changed, "message": message }))
                        }
                        Err(msg) => {
                            if !dry && may_have_mutated_error(&msg) {
                                session.search.invalidate_path(&path);
                            }
                            Err(msg)
                        }
                    }
                }
                "auto_fix_eol" => {
                    match session.store.auto_fix_mixed_eol(&path, dry) {
                        Ok(out) => {
                            if !dry && !out.files.is_empty() {
                                session.search.clear();
                            }
                            let labels: Vec<String> = out.files.iter().map(|f| f.label()).collect();
                            Ok(json!({ "files": labels, "batchId": out.batch_id }))
                        }
                        Err(err) => {
                            if !dry && (!err.completed.files.is_empty() || err.failed_operation_may_have_mutated) {
                                session.search.clear();
                            }
                            Err(err.message)
                        }
                    }
                }
                other => Err(format!("[INVALID_INPUT; not_applied] Unknown pi_fix action: {other}")),
            }
        }
        "pi_record_baseline" => {
            let req: PiBaselineReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid baseline payload: {e}"))?;
            session.store.record_baseline(req.key.as_ref(), req.version.as_ref(), req.caller_id.as_deref());
            Ok(json!({ "recorded": true }))
        }
        "pi_invalidate_path" => {
            let req: PiPathReq = serde_json::from_str(payload)
                .map_err(|e| format!("[INVALID_INPUT; not_applied] Invalid invalidate payload: {e}"))?;
            let path = PathBuf::from(req.abs_path.as_ref());
            session.store.invalidate_path(&path);
            session.search.invalidate_path(&path);
            Ok(json!({ "invalidated": true }))
        }
        "pi_clear_session" => {
            session.store.clear_session_state();
            session.search.clear();
            Ok(json!({ "cleared": true }))
        }
        "pi_clear_journal" => {
            session.store.clear_undo_journal();
            Ok(json!({ "cleared": true }))
        }
        other => Err(format!("[INVALID_INPUT; not_applied] Unknown N-API op: {other}")),
    }
}

unsafe extern "C" fn js_version(env: napi_env, _info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    js_string_or_false(api, env, PKG_VERSION)
}

thread_local! {
    /// Reusable scratch buffer for synchronous N-API JSON responses.
    static SYNC_OUT: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

unsafe extern "C" fn js_create_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    let mut argc = 2usize;
    let mut argv = [std::ptr::null_mut(); 2];
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());

    let mut store = CharsetStore::new();
    if argc >= 2 {
        if let Some(raw_enc) = read_js_string(api, env, argv[1]) {
            let trimmed = raw_enc.trim();
            if !trimmed.is_empty() {
                if let Ok(norm) = normalize_encoding(trimmed) {
                    store.default_encoding = Some(norm.to_string());
                }
            }
        }
    }
    let scan_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16);
    let search = SearchEngine::new(64 * 1024 * 1024, scan_threads);
    let warm_store = store.fork_session(store.default_encoding.clone(), store.default_eol);
    search.enable_warm_prefetch(Arc::new(move |path| {
        let _ = warm_store.warm_refresh_if_cached(path);
    }));

    let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    let session = Arc::new(NapiSession { store, search });
    sessions().lock().insert(id, session);
    let mut out = std::ptr::null_mut();
    (api.create_f64)(env, id as f64, &mut out);
    out
}

unsafe extern "C" fn js_destroy_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    let mut argc = 1usize;
    let mut argv = [std::ptr::null_mut(); 1];
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());
    let removed = read_js_u64(api, env, argv[0])
        .and_then(|id| sessions().lock().remove(&id))
        .is_some();
    let mut out = std::ptr::null_mut();
    (api.get_bool)(env, removed, &mut out);
    out
}

unsafe extern "C" fn js_clear_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    let mut argc = 1usize;
    let mut argv = [std::ptr::null_mut(); 1];
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());
    let cleared = read_js_u64(api, env, argv[0])
        .and_then(get_session)
        .map(|s| {
            s.store.clear_session_state();
            s.search.clear();
            true
        })
        .unwrap_or(false);
    let mut out = std::ptr::null_mut();
    (api.get_bool)(env, cleared, &mut out);
    out
}

unsafe extern "C" fn js_invoke_sync(env: napi_env, info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    let mut argc = 3usize;
    let mut argv = [std::ptr::null_mut(); 3];
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());
    let resp = match (
        read_js_u64(api, env, argv[0]).and_then(get_session),
        read_js_string(api, env, argv[1]),
        read_js_string(api, env, argv[2]),
    ) {
        (Some(session), Some(op), Some(payload)) => dispatch_op(&session, &op, &payload),
        (None, _, _) => json!({ "ok": false, "error": "[INVALID_INPUT; not_applied] Unknown N-API sessionId." }),
        _ => json!({ "ok": false, "error": "[INVALID_INPUT; not_applied] invokeSync requires (sessionId, op, payloadJson)." }),
    };
    SYNC_OUT.with(|cell| {
        let mut out = cell.borrow_mut();
        let ret = if !value_to_bytes(&resp, &mut out) {
            js_string_or_false(api, env, UNENCODABLE_RESPONSE_JSON)
        } else {
            js_bytes_or_false(api, env, &out)
        };
        if out.capacity() > 1024 * 1024 {
            *out = Vec::new();
        }
        ret
    })
}

struct AsyncJob {
    session: Option<Arc<NapiSession>>,
    op: String,
    payload: String,
    deferred: napi_deferred,
    work: napi_async_work,
    /// Serialized JSON response; empty means the worker produced no outcome.
    result_json: Vec<u8>,
}

unsafe extern "C" fn async_execute(_env: napi_env, data: *mut c_void) {
    let job = &mut *(data as *mut AsyncJob);
    let resp = match &job.session {
        Some(session) => dispatch_op(session, &job.op, &job.payload),
        None => json!({ "ok": false, "error": "[INVALID_INPUT; not_applied] Unknown N-API sessionId." }),
    };
    value_to_bytes(&resp, &mut job.result_json);
}

unsafe extern "C" fn async_complete(env: napi_env, status: napi_status, data: *mut c_void) {
    let job = Box::from_raw(data as *mut AsyncJob);
    if let Some(api) = API.get() {
        let response = if status == NAPI_OK && !job.result_json.is_empty() {
            &job.result_json[..]
        } else {
            br#"{"ok":false,"error":"[ENGINE_ERROR; uncertain] Native worker did not return an outcome."}"#
        };
        resolve_deferred_json(api, env, job.deferred, response);
        if !job.work.is_null() {
            (api.delete_async_work)(env, job.work);
        }
    }
}

unsafe extern "C" fn js_invoke_async(env: napi_env, info: napi_callback_info) -> napi_value {
    let Some(api) = API.get() else { return std::ptr::null_mut(); };
    let mut argc = 3usize;
    let mut argv = [std::ptr::null_mut(); 3];
    (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());

    let mut deferred = std::ptr::null_mut();
    let mut promise = std::ptr::null_mut();
    if (api.create_promise)(env, &mut deferred, &mut promise) != NAPI_OK {
        return std::ptr::null_mut();
    }

    let session = read_js_u64(api, env, argv[0]).and_then(get_session);
    let op = read_js_string(api, env, argv[1]).unwrap_or_default();
    let payload = read_js_string(api, env, argv[2]).unwrap_or_default();

    let job = Box::into_raw(Box::new(AsyncJob {
        session,
        op,
        payload,
        deferred,
        work: std::ptr::null_mut(),
        result_json: Vec::new(),
    }));
    let resource_name = match make_js_string(api, env, "enpin_napi_work") {
        Ok(name) => name,
        Err(_) => {
            let job = Box::from_raw(job);
            resolve_deferred_json(api, env, job.deferred, SCHEDULE_FAILED_JSON.as_bytes());
            return promise;
        }
    };
    let mut work = std::ptr::null_mut();
    if (api.create_async_work)(
        env,
        std::ptr::null_mut(),
        resource_name,
        async_execute,
        async_complete,
        job as *mut c_void,
        &mut work,
    ) != NAPI_OK
    {
        let job = Box::from_raw(job);
        resolve_deferred_json(api, env, job.deferred, SCHEDULE_FAILED_JSON.as_bytes());
        return promise;
    }
    (*job).work = work;
    if (api.queue_async_work)(env, work) != NAPI_OK {
        let job = Box::from_raw(job);
        (api.delete_async_work)(env, work);
        resolve_deferred_json(api, env, job.deferred, QUEUE_FAILED_JSON.as_bytes());
        return promise;
    }
    promise
}

#[no_mangle]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    8
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    let Some(api) = Api::load() else { return exports; };
    let _ = API.set(api);
    let bindings: [(&[u8], NapiCallback); 6] = [
        (b"version\0", js_version),
        (b"createSession\0", js_create_session),
        (b"destroySession\0", js_destroy_session),
        (b"clearSession\0", js_clear_session),
        (b"invokeSync\0", js_invoke_sync),
        (b"invokeAsync\0", js_invoke_async),
    ];
    for (name, cb) in bindings {
        let mut func = std::ptr::null_mut();
        if (api.create_fn)(env, name.as_ptr() as *const c_char, NAPI_AUTO_LENGTH, cb, std::ptr::null_mut(), &mut func) == NAPI_OK {
            (api.set_prop)(env, exports, name.as_ptr() as *const c_char, func);
        }
    }
    exports
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI32, AtomicI64, AtomicU64, AtomicUsize, Ordering::SeqCst};

    #[test]
    fn checked_u64_rejects_fractional_negative_and_unsafe_values() {
        for rejected in [1.5, 0.5, -0.5, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 1e30] {
            assert_eq!(checked_u64_from_f64(rejected), None, "{rejected}");
        }
        // 2^53 is the first integer `f64` can represent but JS cannot hold safely.
        assert_eq!(checked_u64_from_f64(9_007_199_254_740_992.0), None);
    }

    #[test]
    fn checked_u64_accepts_exact_safe_integers() {
        assert_eq!(checked_u64_from_f64(0.0), Some(0));
        assert_eq!(checked_u64_from_f64(42.0), Some(42));
        assert_eq!(checked_u64_from_f64(1e15), Some(1_000_000_000_000_000));
        assert_eq!(checked_u64_from_f64(MAX_SAFE_INTEGER), Some(9_007_199_254_740_991));
    }

    #[test]
    fn fallback_envelopes_are_valid_json_with_explicit_outcomes() {
        let uncertain: Value = serde_json::from_str(UNENCODABLE_RESPONSE_JSON).expect("valid json");
        assert_eq!(uncertain["ok"], false);
        assert!(uncertain["error"].as_str().expect("error text").contains("[ENGINE_ERROR; uncertain]"));
        for not_applied in [SCHEDULE_FAILED_JSON, QUEUE_FAILED_JSON] {
            let value: Value = serde_json::from_str(not_applied).expect("valid json");
            assert_eq!(value["ok"], false);
            assert!(value["error"].as_str().expect("error text").contains("[ENGINE_ERROR; not_applied]"));
        }
    }

    // Fake node.exe: stubs return sentinel addresses that are compared but never dereferenced,
    // so the null-safety of the deferred path is exercised without a JS runtime.
    static FAKE_HOST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    static CREATE_STR_STATUS: AtomicI32 = AtomicI32::new(NAPI_OK);
    static CREATE_STR_CALLS: AtomicUsize = AtomicUsize::new(0);
    static FAILING_CALL_INDEX: AtomicI64 = AtomicI64::new(-1);
    static RESOLVED_VALUE: AtomicUsize = AtomicUsize::new(0);
    static F64_VALUE: AtomicU64 = AtomicU64::new(0);
    const STRING_SENTINEL: usize = 0x1000;
    const BOOL_SENTINEL: usize = 0x2000;

    unsafe extern "C" fn stub_create_str(_env: napi_env, _s: *const c_char, _len: usize, out: *mut napi_value) -> napi_status {
        let call = CREATE_STR_CALLS.fetch_add(1, SeqCst) as i64;
        let status = if call == FAILING_CALL_INDEX.load(SeqCst) {
            NAPI_GENERIC_FAILURE
        } else {
            CREATE_STR_STATUS.load(SeqCst)
        };
        if status == NAPI_OK {
            out.write(STRING_SENTINEL as napi_value);
        } else {
            out.write(std::ptr::null_mut());
        }
        status
    }

    unsafe extern "C" fn stub_get_bool(_env: napi_env, _value: bool, out: *mut napi_value) -> napi_status {
        out.write(BOOL_SENTINEL as napi_value);
        NAPI_OK
    }

    unsafe extern "C" fn stub_get_f64(_env: napi_env, _value: napi_value, out: *mut f64) -> napi_status {
        out.write(f64::from_bits(F64_VALUE.load(SeqCst)));
        NAPI_OK
    }

    unsafe extern "C" fn stub_resolve_deferred(_env: napi_env, _deferred: napi_deferred, value: napi_value) -> napi_status {
        RESOLVED_VALUE.store(value as usize, SeqCst);
        NAPI_OK
    }

    // Any other host call is a test bug.
    unsafe extern "C" fn unexpected_cb_info(_: napi_env, _: napi_callback_info, _: *mut usize, _: *mut napi_value, _: *mut napi_value, _: *mut *mut c_void) -> napi_status {
        panic!("unexpected napi_get_cb_info")
    }
    unsafe extern "C" fn unexpected_get_str(_: napi_env, _: napi_value, _: *mut c_char, _: usize, _: *mut usize) -> napi_status {
        panic!("unexpected napi_get_value_string_utf8")
    }
    unsafe extern "C" fn unexpected_create_f64(_: napi_env, _: f64, _: *mut napi_value) -> napi_status {
        panic!("unexpected napi_create_double")
    }
    unsafe extern "C" fn unexpected_create_fn(_: napi_env, _: *const c_char, _: usize, _: NapiCallback, _: *mut c_void, _: *mut napi_value) -> napi_status {
        panic!("unexpected napi_create_function")
    }
    unsafe extern "C" fn unexpected_set_prop(_: napi_env, _: napi_value, _: *const c_char, _: napi_value) -> napi_status {
        panic!("unexpected napi_set_named_property")
    }
    unsafe extern "C" fn unexpected_create_promise(_: napi_env, _: *mut napi_deferred, _: *mut napi_value) -> napi_status {
        panic!("unexpected napi_create_promise")
    }
    unsafe extern "C" fn unexpected_create_work(_: napi_env, _: napi_value, _: napi_value, _: NapiAsyncExecute, _: NapiAsyncComplete, _: *mut c_void, _: *mut napi_async_work) -> napi_status {
        panic!("unexpected napi_create_async_work")
    }
    unsafe extern "C" fn unexpected_queue_work(_: napi_env, _: napi_async_work) -> napi_status {
        panic!("unexpected napi_queue_async_work")
    }
    unsafe extern "C" fn unexpected_delete_work(_: napi_env, _: napi_async_work) -> napi_status {
        panic!("unexpected napi_delete_async_work")
    }

    fn fake_api() -> Api {
        Api {
            get_cb_info: unexpected_cb_info,
            get_str: unexpected_get_str,
            get_f64: stub_get_f64,
            create_str: stub_create_str,
            create_f64: unexpected_create_f64,
            get_bool: stub_get_bool,
            create_fn: unexpected_create_fn,
            set_prop: unexpected_set_prop,
            create_promise: unexpected_create_promise,
            resolve_deferred: stub_resolve_deferred,
            create_async_work: unexpected_create_work,
            queue_async_work: unexpected_queue_work,
            delete_async_work: unexpected_delete_work,
        }
    }

    fn reset_host(status: napi_status, failing_call: i64) {
        CREATE_STR_STATUS.store(status, SeqCst);
        FAILING_CALL_INDEX.store(failing_call, SeqCst);
        CREATE_STR_CALLS.store(0, SeqCst);
        RESOLVED_VALUE.store(0, SeqCst);
    }

    #[test]
    fn make_js_string_reports_host_status_instead_of_null() {
        let _guard = FAKE_HOST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let api = fake_api();
        let env = std::ptr::null_mut::<c_void>();
        unsafe {
            reset_host(NAPI_OK, -1);
            assert_eq!(make_js_string(&api, env, "ok"), Ok(STRING_SENTINEL as napi_value));
            reset_host(NAPI_GENERIC_FAILURE, -1);
            assert_eq!(make_js_string(&api, env, "x"), Err(NAPI_GENERIC_FAILURE));
            // Callback return path degrades to `false` rather than a null value.
            assert_eq!(js_string_or_false(&api, env, "x"), BOOL_SENTINEL as napi_value);
        }
    }

    #[test]
    fn resolve_deferred_json_never_hands_null_to_node() {
        let _guard = FAKE_HOST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let api = fake_api();
        let env = std::ptr::null_mut::<c_void>();
        let deferred = 0x30 as napi_deferred;
        unsafe {
            // Healthy host: the payload value is forwarded unchanged.
            reset_host(NAPI_OK, -1);
            resolve_deferred_json(&api, env, deferred, br#"{"ok":true}"#);
            assert_eq!(RESOLVED_VALUE.load(SeqCst), STRING_SENTINEL);
            assert_eq!(CREATE_STR_CALLS.load(SeqCst), 1);

            // Payload encoding fails once: the constant uncertain envelope is resolved instead.
            reset_host(NAPI_OK, 0);
            resolve_deferred_json(&api, env, deferred, br#"{"ok":true}"#);
            assert_eq!(RESOLVED_VALUE.load(SeqCst), STRING_SENTINEL);
            assert_eq!(CREATE_STR_CALLS.load(SeqCst), 2);

            // Every string fails: the boolean fallback is resolved, never null.
            reset_host(NAPI_GENERIC_FAILURE, -1);
            resolve_deferred_json(&api, env, deferred, br#"{"ok":true}"#);
            assert_eq!(RESOLVED_VALUE.load(SeqCst), BOOL_SENTINEL);
        }
    }

    #[test]
    fn read_js_u64_rejects_fractional_session_ids() {
        let _guard = FAKE_HOST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let api = fake_api();
        let env = std::ptr::null_mut::<c_void>();
        let value = 0x10 as napi_value;
        unsafe {
            assert_eq!(read_js_u64(&api, env, std::ptr::null_mut()), None);
            for rejected in [1.5, -3.0, f64::NAN, f64::INFINITY, 9_007_199_254_740_992.0] {
                F64_VALUE.store(rejected.to_bits(), SeqCst);
                assert_eq!(read_js_u64(&api, env, value), None, "{rejected}");
            }
            F64_VALUE.store(7.0f64.to_bits(), SeqCst);
            assert_eq!(read_js_u64(&api, env, value), Some(7));
        }
    }

    #[test]
    fn write_edit_patch_emit_camel_case_contracts_and_invalidate_search_immediately() {
        let dir = std::env::temp_dir().join(format!(
            "enpin-napi-unit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file = dir.join("unit.c");
        std::fs::write(&file, "int alpha = 1;\n").expect("seed file");

        let session = NapiSession {
            store: CharsetStore::new(),
            search: SearchEngine::new(8 * 1024 * 1024, 2),
        };
        let cwd = dir.to_string_lossy().into_owned();
        let abs = file.to_string_lossy().into_owned();

        // Warm search index
        let g0 = dispatch_op(&session, "pi_grep", &json!({ "cwd": cwd, "pattern": "alpha = 1", "literal": true }).to_string());
        assert_eq!(g0["ok"], true);
        assert_eq!(g0["data"]["matchCount"], 1);

        // pi_write_try_fast returns camelCase bytesOnDisk + key + undoId and invalidates SearchEngine
        let w = dispatch_op(&session, "pi_write_try_fast", &json!({ "absPath": abs, "content": "int alpha = 77;\n" }).to_string());
        assert_eq!(w["ok"], true);
        assert_eq!(w["data"]["applied"], true);
        assert!(w["data"]["bytesOnDisk"].as_u64().unwrap() > 0);
        assert!(w["data"]["key"].is_string());
        assert!(w["data"]["undoId"].is_u64());

        let g1 = dispatch_op(&session, "pi_grep", &json!({ "cwd": cwd, "pattern": "alpha = 77", "literal": true }).to_string());
        assert_eq!(g1["data"]["matchCount"], 1);

        // pi_apply_patch (multi-file) returns applied + batchId + changedFiles and invalidates SearchEngine
        let file2 = dir.join("unit2.c");
        std::fs::write(&file2, "int beta = 2;\n").expect("seed second file");
        let patch = "*** Begin Patch\n*** Update File: unit.c\n@@\n-int alpha = 77;\n+int alpha = 88;\n*** Update File: unit2.c\n@@\n-int beta = 2;\n+int beta = 99;\n*** End Patch";
        let p = dispatch_op(&session, "pi_apply_patch", &json!({ "cwd": cwd, "patch": patch }).to_string());
        assert_eq!(p["ok"], true);
        assert_eq!(p["data"]["applied"], true);
        assert!(p["data"]["batchId"].is_u64());
        assert_eq!(p["data"]["changedFiles"][0]["path"], "unit.c");
        assert_eq!(p["data"]["changedFiles"][1]["path"], "unit2.c");

        let g2 = dispatch_op(&session, "pi_grep", &json!({ "cwd": cwd, "pattern": "alpha = 88", "literal": true }).to_string());
        assert_eq!(g2["data"]["matchCount"], 1);
        let g3 = dispatch_op(&session, "pi_grep", &json!({ "cwd": cwd, "pattern": "beta = 99", "literal": true }).to_string());
        assert_eq!(g3["data"]["matchCount"], 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
