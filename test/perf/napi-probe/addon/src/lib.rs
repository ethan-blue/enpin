//! In-process Node-API addon exposing `classify(buffer) -> string`.
//!
//! Raw Node-API FFI with no napi-rs and no external crates:
//! - non-Windows: `napi_*` are link-time undefined symbols; the host process (node) exports
//!   them with default visibility and the dynamic linker resolves them when the addon is
//!   dlopen'ed (classic C addon linkage).
//! - Windows: node ships no import library, so `napi_*` addresses are resolved at registration
//!   time via `GetProcAddress` on the host executable handle (`GetModuleHandleA(NULL)`).
//!
//! The probe release profile uses panic=abort (matching production), so a Rust panic would
//! abort the whole node process. The callback only runs total code: `classify_bytes` accepts
//! any byte slice and `classify_line` only formats.

// Raw C names kept lowercase to mirror the Node-API headers.
#![allow(non_camel_case_types)]

use std::ffi::c_char;
use std::ffi::c_void;
use std::sync::OnceLock;

use enpin_napi_probe_shared::classify_line;

type napi_env = *mut c_void;
type napi_value = *mut c_void;
type napi_callback_info = *mut c_void;
type napi_status = i32;

const NAPI_OK: napi_status = 0;
/// Length sentinel telling Node-API that a name string is NUL-terminated.
const NAPI_AUTO_LENGTH: usize = usize::MAX;
/// napi_typedarray_type value for Uint8Array, the typed-array kind of Buffer.
const NAPI_UINT8_ARRAY: i32 = 1;

type NapiCallback = unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value;
type NapiGetCbInfo = unsafe extern "C" fn(
    env: napi_env,
    cbinfo: napi_callback_info,
    argc: *mut usize,
    argv: *mut napi_value,
    this_arg: *mut napi_value,
    data: *mut *mut c_void,
) -> napi_status;
type NapiGetTypedarrayInfo = unsafe extern "C" fn(
    env: napi_env,
    value: napi_value,
    array_type: *mut i32,
    length: *mut usize,
    data: *mut *mut c_void,
    arraybuffer: *mut napi_value,
    byte_offset: *mut usize,
) -> napi_status;
type NapiCreateStringUtf8 = unsafe extern "C" fn(
    env: napi_env,
    string: *const c_char,
    length: usize,
    result: *mut napi_value,
) -> napi_status;
type NapiCreateFunction = unsafe extern "C" fn(
    env: napi_env,
    utf8name: *const c_char,
    length: usize,
    cb: NapiCallback,
    data: *mut c_void,
    result: *mut napi_value,
) -> napi_status;
type NapiSetNamedProperty = unsafe extern "C" fn(
    env: napi_env,
    object: napi_value,
    utf8name: *const c_char,
    value: napi_value,
) -> napi_status;

/// Resolved Node-API entry points (all five are stable since N-API v1..v3).
#[derive(Clone, Copy)]
struct Api {
    get_cb_info: NapiGetCbInfo,
    get_typedarray_info: NapiGetTypedarrayInfo,
    create_string_utf8: NapiCreateStringUtf8,
    create_function: NapiCreateFunction,
    set_named_property: NapiSetNamedProperty,
}

// Link-time undefined symbols: resolved by the host's dynamic linker when the cdylib is loaded.
#[cfg(not(windows))]
extern "C" {
    fn napi_get_cb_info(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status;
    fn napi_get_typedarray_info(
        env: napi_env,
        value: napi_value,
        array_type: *mut i32,
        length: *mut usize,
        data: *mut *mut c_void,
        arraybuffer: *mut napi_value,
        byte_offset: *mut usize,
    ) -> napi_status;
    fn napi_create_string_utf8(
        env: napi_env,
        string: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_function(
        env: napi_env,
        utf8name: *const c_char,
        length: usize,
        cb: NapiCallback,
        data: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_set_named_property(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> napi_status;
}

static API: OnceLock<Api> = OnceLock::new();

impl Api {
    #[cfg(not(windows))]
    fn load() -> Option<Api> {
        // Taking extern fn items as pointers does not call them; the host resolves them at load.
        Some(Api {
            get_cb_info: napi_get_cb_info,
            get_typedarray_info: napi_get_typedarray_info,
            create_string_utf8: napi_create_string_utf8,
            create_function: napi_create_function,
            set_named_property: napi_set_named_property,
        })
    }

    #[cfg(windows)]
    fn load() -> Option<Api> {
        static LOADED: OnceLock<Option<Api>> = OnceLock::new();
        LOADED.get_or_init(load_windows).clone()
    }
}

/// Windows resolution: look up `napi_*` in the host executable's export table.
#[cfg(windows)]
fn load_windows() -> Option<Api> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleA(module_name: *const u8) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, proc_name: *const u8) -> *mut c_void;
    }

    // GetProcAddress needs a NUL-terminated name; every name here is ASCII.
    unsafe fn proc(module: *mut c_void, name: &str) -> *mut c_void {
        let mut buf = Vec::with_capacity(name.len() + 1);
        buf.extend_from_slice(name.as_bytes());
        buf.push(0);
        GetProcAddress(module, buf.as_ptr())
    }

    // Fn pointers and *mut c_void are pointer-sized, so transmute_copy is size-compatible.
    fn as_fn<T>(address: *mut c_void) -> Option<T> {
        if address.is_null() {
            None
        } else {
            Some(unsafe { std::mem::transmute_copy::<*mut c_void, T>(&address) })
        }
    }

    unsafe {
        // NULL module name = the executable of the current process (node.exe), which exports napi_*.
        let host = GetModuleHandleA(std::ptr::null());
        if host.is_null() {
            return None;
        }
        Some(Api {
            get_cb_info: as_fn(proc(host, "napi_get_cb_info"))?,
            get_typedarray_info: as_fn(proc(host, "napi_get_typedarray_info"))?,
            create_string_utf8: as_fn(proc(host, "napi_create_string_utf8"))?,
            create_function: as_fn(proc(host, "napi_create_function"))?,
            set_named_property: as_fn(proc(host, "napi_set_named_property"))?,
        })
    }
}

/// Node-API version advertised to the host. 8 covers every call used here.
#[no_mangle]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    8
}

/// Required registration entry point: adds `classify` to the module exports.
#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    let api = match Api::load() {
        Some(api) => api,
        None => {
            // Symbol resolution failed (not a node host?): report on stderr and load empty exports.
            eprintln!("enpin-napi-probe: could not resolve napi_* symbols in the host process");
            return exports;
        }
    };
    let _ = API.set(api);
    let name = b"classify\0";
    let mut classify: napi_value = std::ptr::null_mut();
    let status = (api.create_function)(
        env,
        name.as_ptr() as *const c_char,
        NAPI_AUTO_LENGTH,
        classify_callback,
        std::ptr::null_mut(),
        &mut classify,
    );
    if status == NAPI_OK && !classify.is_null() {
        let _ = (api.set_named_property)(env, exports, name.as_ptr() as *const c_char, classify);
    }
    exports
}

/// `classify(buffer) -> verdict line`. Zero-copy: reads the Buffer's backing store in place.
unsafe extern "C" fn classify_callback(env: napi_env, info: napi_callback_info) -> napi_value {
    let api = API.get().expect("API resolved during registration");
    let mut argc: usize = 1;
    let mut argv: [napi_value; 1] = [std::ptr::null_mut()];
    let mut this_arg: napi_value = std::ptr::null_mut();
    let mut data: *mut c_void = std::ptr::null_mut();
    let args_ok = (api.get_cb_info)(env, info, &mut argc, argv.as_mut_ptr(), &mut this_arg, &mut data)
        == NAPI_OK
        && argc >= 1
        && !argv[0].is_null();
    if !args_ok {
        return make_string(api, env, "ERR: expected exactly one Buffer argument");
    }
    let mut array_type: i32 = 0;
    let mut length: usize = 0;
    let mut data_ptr: *mut c_void = std::ptr::null_mut();
    let mut array_buffer: napi_value = std::ptr::null_mut();
    let mut byte_offset: usize = 0;
    let buffer_ok = (api.get_typedarray_info)(
        env,
        argv[0],
        &mut array_type,
        &mut length,
        &mut data_ptr,
        &mut array_buffer,
        &mut byte_offset,
    ) == NAPI_OK
        && array_type == NAPI_UINT8_ARRAY;
    if !buffer_ok {
        return make_string(api, env, "ERR: argument must be a Buffer (Uint8Array)");
    }
    // napi_get_typedarray_info points `data` at the first element (byte_offset already applied).
    // Empty typed arrays may have a null data pointer. Even empty Rust slices require alignment.
    let bytes = if length == 0 {
        &[][..]
    } else if data_ptr.is_null() || length > isize::MAX as usize {
        return make_string(api, env, "ERR: invalid typed array bounds");
    } else {
        std::slice::from_raw_parts(data_ptr as *const u8, length)
    };
    let verdict = classify_line(bytes);
    make_string(api, env, &verdict)
}

/// Create a UTF-8 JS string; returning null only if Node-API itself fails (not expected here).
fn make_string(api: &Api, env: napi_env, text: &str) -> napi_value {
    let mut out: napi_value = std::ptr::null_mut();
    let status =
        unsafe { (api.create_string_utf8)(env, text.as_ptr() as *const c_char, text.len(), &mut out) };
    if status == NAPI_OK {
        out
    } else {
        std::ptr::null_mut()
    }
}
