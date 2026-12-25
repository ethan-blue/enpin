//! Standalone native Rust stdio MCP server (`enpin-mcp`).
//!
//! Powered directly by `enpin-core` with zero Node.js runtime overhead:
//! - ~2-5ms startup & minimal idle memory footprint
//! - True multi-threaded Rayon concurrency across reads, edits, multi-file patches, and searches
//! - Strict Gate 1/2/3 encoding safety, Node-interoperable cross-process `wx` file locks,
//!   per-caller read receipts, strictly budgeted 50 KiB batch/outline views, embedded-C symbol
//!   extraction with `#if/#ifdef` guards, and bounded incremental UTF-8 trigram indexing.

mod daemon;
mod incidents;

use parking_lot::{Condvar, Mutex};
use enpin_core::edit::{execute_apply_patch_with_receipt, ApplyPatchError, execute_single_edit_with_expected_plan_version, preview_single_edit_with_expected_plan_version, parse_multi_file_patch, ExactEdit, HashlineEditOp, PatchFileOp};
use enpin_core::encoding::{
    detect_line_ending, normalize_encoding, FileKind, LineEndingKind,
};
use enpin_core::hashline::line_hash;
use enpin_core::lock::normalize_path_key;
use enpin_core::read_view::{
    build_file_outline_from_symbols, extract_symbol_view_from_symbols, format_line_ranges,
    slice_lines_bounded, ViewResult,
};
use enpin_core::search::{SearchCursor, SearchEngine, SearchQuery};
use enpin_core::store::CharsetStore;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

pub(crate) const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_READ_BYTES: usize = 50 * 1024;
// Pi's MCP client (direct exposure) shows the model only the text blocks and middle-cuts text
// over 20 KiB (@earendil-works/pi-mcp MCP_OUTPUT_MAX_BYTES); structuredContent never reaches the
// model. All Pi direct reads (window, paths[], outline, symbol, ranges, hashlines, wide lines)
// stay strictly <= 20 KiB and carry [expectedVersion=...] in model-facing text.
const PI_OUTPUT_MAX_BYTES: usize = 20 * 1024;
const PI_NOTICE_RESERVE: usize = 240;
const PI_BATCH_DISPLAY_PATH_MAX_BYTES: usize = 512;
const MAX_BATCH_READ_PATHS: usize = 16;
const DEFAULT_READ_LIMIT: usize = 2000;
const MAX_FRAME_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 8 * 1024;
const MAX_PENDING_REQUESTS: usize = 64;
const MAX_PENDING_BYTES: usize = 32 * 1024 * 1024;

const MCP_INSTRUCTIONS: &str = concat!(
    "Zero-config encoding-safe tools (read, write, edit, grep, patch, check, fix; no .enpin.json needed; preserves GBK/GB18030/Big5/Shift_JIS/EUC-KR/UTF-16/UTF-8, BOM, CRLF/LF, Gate-1/2/3, undo). ",
    "Prefer grep and partial read over full long files; pass version as expectedVersion(s) + callerId."
);

fn write_outcome_content(out: &enpin_core::store::WriteOutcome, path: &Path) -> Value {
    let mut content = serde_json::to_value(out).unwrap_or(json!({}));
    content["path"] = json!(path.to_string_lossy());
    // Keep the earlier native spellings as aliases for existing clients.
    content["bytesOnDisk"] = json!(out.bytes_on_disk);
    if let Some(undo_id) = out.undo_id {
        content["undoId"] = json!(undo_id);
    }
    content
}

fn mcp_tools_schema() -> Value {
    json!([
        {
            "name": "read",
            "description": "Encoding-safe read with SHA-1 version/readReceipt; prefer grep, outline, symbol (#if), 1-based [start,end] ranges, or offset/limit over full reads; max 16 paths",
            "annotations": { "title": "Read File (Encoding-Safe)", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "_meta": { "antigravity/alwaysLoad": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "offset": { "type": "number" },
                    "limit": { "type": "number" },
                    "ranges": { "type": "array", "items": { "type": "array", "items": { "type": "number" }, "minItems": 2, "maxItems": 2 } },
                    "outline": { "type": "boolean" },
                    "symbol": { "type": "string" },
                    "hashlines": { "type": "boolean" },
                    "callerId": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "write",
            "description": "Atomic write preserving encoding/BOM/EOL, undoable; expectedVersion: SHA-1 or absent",
            "annotations": { "title": "Write File (Encoding-Safe)", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["content"],
                "properties": {
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "content": { "type": "string" },
                    "expectedVersion": { "type": "string" },
                    "callerId": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "edit",
            "description": "Atomic edit (one of edits, hashlines, patch, wholeFile); dryRun previews primary bytes only; expectedPlanVersion checks fresh plan 40 lowercase hex SHA-1 with explicit expectedVersion; neither approves apply or checks ADS",
            "annotations": { "title": "Edit File (Encoding-Safe)", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
            "_meta": { "antigravity/alwaysLoad": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "edits": { "type": "array", "x-single-object": true, "items": { "type": "object", "additionalProperties": false, "required": ["oldText", "newText"], "properties": { "oldText": { "type": "string" }, "newText": { "type": "string" } } } },
                    "hashlines": { "type": "array", "x-single-object": true, "items": { "type": "object", "additionalProperties": false, "required": ["op"], "properties": { "op": { "type": "string", "enum": ["replace", "delete", "insert_after", "insert_before"] }, "start": { "type": "string" }, "end": { "type": "string" }, "anchor": { "type": "string" }, "content": { "type": "string" } } } },
                    "patch": { "type": "string" },
                    "wholeFile": { "type": "string" },
                    "expectedVersion": { "type": "string" },
                    "dryRun": { "type": "boolean" },
                    "expectedPlanVersion": { "type": "string", "pattern": "^[0-9a-f]{40}$" },
                    "callerId": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "patch",
            "description": "Preflighted multi-file Codex/Aider/diff; per-file atomic replace, version checks, batch undo",
            "annotations": { "title": "Apply Multi-File Patch (Encoding-Safe)", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["patch"],
                "properties": {
                    "patch": { "type": "string" },
                    "expectedVersions": { "type": "object", "additionalProperties": { "type": "string" } },
                    "callerId": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "grep",
            "description": "Multi-encoding search before read; patterns: literal union vs pattern; page: {} ordered or nextCursor; bypassIndex: disk scan (cold once faster, false if repeated/paged)",
            "annotations": { "title": "Search Files (Multi-Encoding)", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "_meta": { "antigravity/alwaysLoad": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "pattern": { "type": "string" },
                    "patterns": { "type": "array", "minItems": 1, "maxItems": 16, "items": { "type": "string" } },
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "glob": { "type": "string" },
                    "ignoreCase": { "type": "boolean" },
                    "literal": { "type": "boolean" },
                    "context": { "type": "number" },
                    "limit": { "type": "number" },
                    "filesOnly": { "type": "boolean" },
                    "hashlines": { "type": "boolean" },
                    "bypassIndex": { "type": "boolean" },
                    "page": { "type": "object", "additionalProperties": false, "properties": {
                        "afterPath": { "type": "string" },
                        "afterLine": { "type": "number" }
                    } },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "check",
            "description": "Path encoding/BOM/EOL or workspace health; returns engine, serverVersion",
            "annotations": { "title": "Check File or Workspace Encoding", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        },
        {
            "name": "fix",
            "description": "Repair or undo (dryRun ok); auto_fix_eol is per-file (partial error lists verified files, undoTarget); undo target: path, #id, batch:id (no bare number; default path then latest)",
            "annotations": { "title": "Fix Encoding / Line Endings / Undo", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["normalize_eol", "convert", "auto_fix_eol", "undo"] },
                    "path": { "type": "string" },
                    "file_path": { "type": "string" },
                    "to": { "type": "string" },
                    "bom": { "type": "boolean" },
                    "dryRun": { "type": "boolean" },
                    "target": { "type": "string" },
                    "cwd": { "type": "string" }
                }
            }
        }
    ])
}

pub(crate) struct ServerState {
    pub(crate) default_cwd: PathBuf,
    pub(crate) store: CharsetStore,
    pub(crate) search: Arc<SearchEngine>,
    pub(crate) default_hashlines: bool,
    pub(crate) client: String,
}

fn resolve_path(cwd: &Path, raw: &str) -> PathBuf {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
}

fn arg_path<'a>(args: &'a Value) -> Option<&'a str> {
    arg_str(args, "path").or_else(|| arg_str(args, "file_path"))
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(|v| v.as_bool())
}

/// Largest integer JSON number that round-trips losslessly through every MCP client (JavaScript
/// `Number.MAX_SAFE_INTEGER`); anything larger is refused instead of silently rounding.
const MAX_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;

/// Interpret a JSON number as a non-negative integer: integers and integral floats such as `2.0` are
/// accepted; negative, fractional, non-finite and unsafe-integer values yield `None`.
fn value_as_usize(v: &Value) -> Option<usize> {
    let n = v.as_number()?;
    if let Some(u) = n.as_u64() {
        return if u > MAX_SAFE_INTEGER_U64 { None } else { usize::try_from(u).ok() };
    }
    let f = n.as_f64()?;
    if !f.is_finite() || f < 0.0 || f.fract() != 0.0 || f > MAX_SAFE_INTEGER_U64 as f64 {
        return None;
    }
    Some(f as usize)
}

/// Validate an optional non-negative integer argument: `Ok(None)` when absent, an error naming the key
/// when present but negative, fractional or not a number, so a bad value is reported instead of dropped.
fn require_arg_usize(args: &Value, key: &str) -> Result<Option<usize>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(v) => value_as_usize(v).map(Some).ok_or_else(|| {
            format!("[INVALID_INPUT; not_applied] \"{key}\" must be a non-negative integer (received {v}).")
        }),
    }
}

/// Validate the optional `ranges` argument: absent yields `Ok(None)`; otherwise it must be an array (or a
/// JSON-array string) of two-item arrays of non-negative integers. `1 <= start <= end` is enforced by the
/// range slicer afterwards.
fn require_arg_ranges(args: &Value) -> Result<Option<Vec<(usize, usize)>>, String> {
    let Some(v) = args.get("ranges") else {
        return Ok(None);
    };
    let invalid = || "[INVALID_INPUT; not_applied] \"ranges\" must be an array of [startLine, endLine] pairs.".to_string();
    let parsed_val = match v.as_str() {
        Some(s) => serde_json::from_str::<Value>(s).map_err(|_| invalid())?,
        None => v.clone(),
    };
    let arr = parsed_val.as_array().ok_or_else(invalid)?;
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let pair = item.as_array().filter(|p| p.len() == 2).ok_or_else(|| {
            format!("[INVALID_INPUT; not_applied] ranges[{i}] must be a [startLine, endLine] pair.")
        })?;
        let mut bounds = [0usize; 2];
        for (j, raw) in pair.iter().enumerate() {
            bounds[j] = value_as_usize(raw).ok_or_else(|| {
                format!("[INVALID_INPUT; not_applied] ranges[{i}][{j}] must be a non-negative integer (received {raw}).")
            })?;
        }
        out.push((bounds[0], bounds[1]));
    }
    Ok(Some(out))
}

fn empty_json_object() -> &'static Value {
    static EMPTY: OnceLock<Value> = OnceLock::new();
    EMPTY.get_or_init(|| Value::Object(serde_json::Map::new()))
}

fn cached_tools_schema() -> &'static Value {
    static SCHEMA: OnceLock<Value> = OnceLock::new();
    SCHEMA.get_or_init(mcp_tools_schema)
}

fn cached_tool_input_schemas() -> &'static HashMap<String, &'static Value> {
    static MAP: OnceLock<HashMap<String, &'static Value>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut map = HashMap::new();
        if let Some(arr) = cached_tools_schema().as_array() {
            for tool in arr {
                if let (Some(name), Some(schema)) = (
                    tool.get("name").and_then(|v| v.as_str()),
                    tool.get("inputSchema"),
                ) {
                    map.insert(name.to_string(), schema);
                }
            }
        }
        map
    })
}

/**
 * Error path for schema diagnostics, built as a chain of segments and rendered only when an error is
 * reported, so validating valid arguments never allocates a path string per key or array item.
 */
enum SchemaPath<'a> {
    Root(&'a str),
    Key { parent: &'a SchemaPath<'a>, key: &'a str },
    Index { parent: &'a SchemaPath<'a>, index: usize },
}

impl SchemaPath<'_> {
    fn write_to(&self, out: &mut String) {
        match self {
            SchemaPath::Root(root) => out.push_str(root),
            SchemaPath::Key { parent, key } => {
                parent.write_to(out);
                out.push('.');
                out.push_str(key);
            }
            SchemaPath::Index { parent, index } => {
                parent.write_to(out);
                out.push('[');
                out.push_str(&index.to_string());
                out.push(']');
            }
        }
    }

    fn to_string(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }
}

/// Normalize documented LLM coercions (JSON-encoded array strings and `x-single-object`) and validate
/// `value` against `schema` in place without cloning large string payloads (`content` / `patch`).
fn validate_and_normalize_in_place(schema: &Value, value: &mut Value, path: &SchemaPath<'_>) -> Result<(), String> {
    let type_of = |v: &Value| match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    };
    let describe = |v: &Value| match v {
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\"")),
        other => type_of(other).to_string(),
    };

    if let Some(ty) = schema.get("type").and_then(|v| v.as_str()) {
        if ty == "array" {
            let single = schema.get("x-single-object").and_then(|v| v.as_bool()).unwrap_or(false);
            if let Some(text) = value.as_str() {
                let parsed: Value = serde_json::from_str(text).unwrap_or(Value::Null);
                if parsed.is_array() {
                    *value = parsed;
                } else if single && parsed.is_object() {
                    *value = Value::Array(vec![parsed]);
                } else {
                    return Err(format!(
                        "[INVALID_INPUT; not_applied] \"{}\" must be an array (received a string that is not a JSON array).",
                        path.to_string()
                    ));
                }
            } else if single && value.is_object() {
                let obj = std::mem::replace(value, Value::Null);
                *value = Value::Array(vec![obj]);
            }
        }
        let ok = match ty {
            "object" => value.is_object(),
            "array" => value.is_array(),
            "string" => value.is_string(),
            "number" => value.is_number(),
            "integer" => value.as_i64().is_some(),
            "boolean" => value.is_boolean(),
            _ => true,
        };
        if !ok {
            return Err(format!(
                "[INVALID_INPUT; not_applied] \"{}\" must be a {ty} (received {}).",
                path.to_string(),
                describe(value)
            ));
        }
    }

    if let Some(allowed) = schema.get("enum").and_then(|v| v.as_array()) {
        if !allowed.contains(value) {
            let list: Vec<String> = allowed.iter().map(describe).collect();
            return Err(format!(
                "[INVALID_INPUT; not_applied] \"{}\" must be one of {} (received {}).",
                path.to_string(),
                list.join(", "),
                describe(value)
            ));
        }
    }

    if let Some(obj) = value.as_object_mut() {
        if let Some(required) = schema.get("required").and_then(|v| v.as_array()) {
            for key in required.iter().filter_map(|k| k.as_str()) {
                if !obj.contains_key(key) {
                    return Err(format!("[INVALID_INPUT; not_applied] \"{key}\" is required."));
                }
            }
        }
        let props = schema.get("properties").and_then(|v| v.as_object());
        let additional = schema.get("additionalProperties");
        let disallow_additional = additional == Some(&Value::Bool(false));
        let additional_schema = additional.filter(|v| v.is_object());
        if props.is_some() || additional.is_some() {
            for (key, child) in obj.iter_mut() {
                if let Some(child_schema) = props.and_then(|p| p.get(key)) {
                    let child_path = SchemaPath::Key { parent: path, key };
                    validate_and_normalize_in_place(child_schema, child, &child_path)?;
                } else if disallow_additional {
                    return Err(format!("[INVALID_INPUT; not_applied] Unknown argument \"{key}\"."));
                } else if let Some(map_schema) = additional_schema {
                    let child_path = SchemaPath::Key { parent: path, key };
                    validate_and_normalize_in_place(map_schema, child, &child_path)?;
                }
            }
        }
    }

    if let Some(arr) = value.as_array_mut() {
        if let Some(min_items) = schema.get("minItems").and_then(|v| v.as_u64()) {
            if (arr.len() as u64) < min_items {
                return Err(format!(
                    "[INVALID_INPUT; not_applied] \"{}\" must contain at least {min_items} item(s) (received {}).",
                    path.to_string(),
                    arr.len()
                ));
            }
        }
        if let Some(max_items) = schema.get("maxItems").and_then(|v| v.as_u64()) {
            if (arr.len() as u64) > max_items {
                return Err(format!(
                    "[INVALID_INPUT; not_applied] \"{}\" must contain at most {max_items} item(s) (received {}).",
                    path.to_string(),
                    arr.len()
                ));
            }
        }
        if let Some(items_schema) = schema.get("items") {
            for (i, item) in arr.iter_mut().enumerate() {
                let item_path = SchemaPath::Index { parent: path, index: i };
                validate_and_normalize_in_place(items_schema, item, &item_path)?;
            }
        }
    }

    Ok(())
}

fn canonical_tool_name(name: &str) -> Option<&'static str> {
    match name {
        "read" | "enpin_read" | "charset_read" => Some("read"),
        "write" | "enpin_write" | "charset_write" => Some("write"),
        "edit" | "enpin_edit" | "charset_edit" => Some("edit"),
        "patch" | "enpin_apply_patch" | "charset_apply_patch" => Some("patch"),
        "grep" | "enpin_grep" | "charset_grep" => Some("grep"),
        "check" | "enpin_check" | "charset_check" => Some("check"),
        "fix" | "enpin_fix" | "charset_fix" => Some("fix"),
        _ => None,
    }
}

fn incident_operation(name: &str) -> &'static str {
    match canonical_tool_name(name) {
        Some("patch") => "apply_patch",
        Some(op) => op,
        None => "unknown",
    }
}

fn prefer_short_tool_names(mut text: String) -> String {
    if text.contains("enpin_") {
        text = text
            .replace("; use enpin_apply_patch.", "; use patch.")
            .replace(
                ". Normalize via enpin_fix(action='normalize_eol') first.",
                ". Normalize via fix(action='normalize_eol') first.",
            )
            .replace(
                ". Use outline=true or enpin_grep to locate it.]",
                ". Use outline=true or grep to locate it.]",
            );
    }
    text
}

/// Validate and normalize one `tools/call` JSON-RPC request in place before scheduling.
/// Returns `Some(isError_result)` on invalid arguments, or `None` when valid.
pub fn check_tool_call_in_place(req: &mut Value) -> Option<Value> {
    if req.get("method").and_then(|v| v.as_str()) != Some("tools/call") {
        return None;
    }
    if let Some(name) = req.get_mut("params").and_then(|p| p.get_mut("name")) {
        if let Some(canonical) = name.as_str().and_then(canonical_tool_name) {
            if name.as_str() != Some(canonical) {
                *name = Value::String(canonical.to_string());
            }
        }
    }
    let schema = req
        .get("params")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .and_then(|name| cached_tool_input_schemas().get(name).copied())?;
    let res = if let Some(args) = req
        .get_mut("params")
        .and_then(|p| p.as_object_mut())
        .and_then(|p| p.get_mut("arguments"))
    {
        if !args.is_object() {
            Err("[INVALID_INPUT; not_applied] \"arguments\" must be an object.".to_string())
        } else {
            validate_and_normalize_in_place(schema, args, &SchemaPath::Root("arguments"))
        }
    } else {
        let mut empty = Value::Object(serde_json::Map::new());
        validate_and_normalize_in_place(schema, &mut empty, &SchemaPath::Root("arguments"))
    };
    res.err().map(|msg| tool_err(msg, "INVALID_INPUT"))
}

/**
 * Assemble a tool result by moving `text` and `structured` into place. The `json!` macro serializes
 * every expression through `to_value(&x)`, which deep-copies whole `Value` trees and long strings, so
 * a 50 KiB read would be copied three extra times on this path.
 */
fn tool_ok(text: String, structured: Value) -> Value {
    let mut block = serde_json::Map::new();
    block.insert("type".into(), Value::String("text".into()));
    block.insert("text".into(), Value::String(text));
    let mut result = serde_json::Map::new();
    result.insert("content".into(), Value::Array(vec![Value::Object(block)]));
    result.insert("structuredContent".into(), structured);
    Value::Object(result)
}

fn tool_text(text: String, mut structured: Value) -> Value {
    // Some MCP hosts present only structuredContent to the model, so the text block is duplicated once.
    structured["text"] = Value::String(text.clone());
    tool_ok(text, structured)
}

/// Build an `isError` tool result from a message that normally carries a `[CODE; outcome]` tag.
/// `applied` is true only for post-write uncertainty (`uncertain` / `unknown` outcomes, where bytes may
/// already be on disk) and mirrors the Node Gate 2 envelope; `not_applied` keeps `applied: false`.
fn tool_err(message: String, fallback_code: &str) -> Value {
    let message = prefer_short_tool_names(message);
    let mut code = fallback_code;
    let mut outcome = "not_applied";
    if let Some(rest) = message.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let tag = &rest[..end];
            if let Some((c, o)) = tag.split_once(';') {
                let c_trim = c.trim();
                let o_trim = o.trim();
                if !c_trim.is_empty() {
                    code = c_trim;
                }
                if !o_trim.is_empty() {
                    outcome = o_trim;
                }
            }
        }
    }
    let applied = matches!(outcome, "uncertain" | "unknown");
    json!({
        "content": [{ "type": "text", "text": message }],
        "structuredContent": {
            "ok": false,
            "applied": applied,
            "verified": false,
            "committed": false,
            "code": code,
            "outcome": outcome,
            "message": message
        },
        "isError": true
    })
}

fn patch_tool_err(error: ApplyPatchError) -> Value {
    let mut response = tool_err(error.message, "PATCH_FAILED");
    if let Some(receipt) = error.receipt {
        let structured = &mut response["structuredContent"];
        structured["outcome"] = json!("uncertain");
        if receipt.completed_labels.is_empty() && receipt.failed_operation_verified_change.is_none() {
            structured.as_object_mut().expect("tool_err emits an object").remove("applied");
        } else {
            structured["applied"] = json!(true);
        }
        structured["completedCount"] = json!(receipt.completed_labels.len());
        structured["completedOperations"] = json!(receipt.completed_labels);
        if let Some(change) = receipt.failed_operation_verified_change {
            structured["failedOperationVerifiedChanges"] = json!([change]);
        }
        structured["failedOperationMayHaveMutated"] = json!(receipt.failed_operation_may_have_mutated);
        structured["retryable"] = json!(false);
        if let Some(batch_id) = receipt.batch_id {
            let target = format!("batch:{batch_id}");
            structured["batchId"] = json!(batch_id);
            structured["undoTarget"] = json!(target);
            structured["actionHint"] = json!(format!(
                "Re-read affected files before retrying. Undo target {target} covers only the completed operations and any listed verified substep, not the whole request."
            ));
        } else {
            structured["actionHint"] = json!("Re-read affected files before retrying; no verified undo receipt is available.");
        }
    }
    response
}

fn auto_fix_eol_tool_error(error: enpin_core::store::AutoFixEolError, dry_run: bool) -> Value {
    let mut result = tool_err(error.message.clone(), "FIX_FAILED");
    let count = error.completed.files.len();
    let may_have_mutated = !dry_run && (count > 0 || error.failed_operation_may_have_mutated);
    let details = &mut result["structuredContent"];
    details["action"] = json!("auto_fix_eol");
    details["dryRun"] = json!(dry_run);
    details["completedCount"] = json!(count);
    details["completedPaths"] = json!(error.completed.files.iter().map(|x| x.path.as_str()).collect::<Vec<_>>());
    details["failedOperationMayHaveMutated"] = json!(error.failed_operation_may_have_mutated);
    if let Some(path) = error.failed_path.as_deref() {
        details["failedPath"] = json!(path);
    }
    if may_have_mutated {
        details["outcome"] = json!("uncertain");
        details["retryable"] = json!(false);
        if count > 0 {
            details["applied"] = json!(true);
            let completed = error.completed.files.iter().map(|x| x.label()).collect::<Vec<_>>().join(", ");
            let prior_code = details["code"].as_str().unwrap_or("FIX_FAILED");
            let mut msg = format!("[{prior_code}; uncertain] Partial auto_fix_eol ({count} verified file(s): {completed})");
            if let Some(id) = error.completed.batch_id {
                let target = format!("batch:{id}");
                msg.push_str(&format!("; undo verified files with target {target}"));
                details["batchId"] = json!(id);
                details["undoTarget"] = json!(target);
            }
            msg.push_str(&format!(": {}", error.message));
            details["message"] = json!(msg);
            details["actionHint"] = json!("Inspect disk before retrying. The undo target covers only the listed verified files, not the entire request.");
            result["content"][0]["text"] = json!(msg);
        } else {
            // Rename happened but read-back did not verify. Neither true nor
            // false is a reliable statement about the failed operation.
            details.as_object_mut().expect("tool_err structuredContent is an object").remove("applied");
            details["actionHint"] = json!("Re-read the failed path and reconcile disk state before retrying; no verified undo receipt was created.");
        }
    }
    result
}

fn undo_tool_error(error: enpin_core::store::UndoError) -> Value {
    let mut result = tool_err(error.message, "UNDO_FAILED");
    if let Some(receipt) = error.receipt {
        let details = &mut result["structuredContent"];
        details["action"] = json!("undo");
        details["outcome"] = json!("uncertain");
        details["retryable"] = json!(false);
        if receipt.completed.is_empty() {
            details.as_object_mut().expect("tool_err emits an object").remove("applied");
        } else {
            details["applied"] = json!(true);
        }
        details["completedCount"] = json!(receipt.completed.len());
        details["completedItems"] = json!(receipt.completed);
        details["failedPath"] = json!(receipt.failed_path.to_string_lossy());
        details["failedUndoId"] = json!(receipt.failed_item_id);
        details["failedOperationMayHaveMutated"] = json!(receipt.failed_operation_may_have_mutated);
        details["remainingUndoIds"] = json!(receipt.remaining_ids);
        if let Some(selector) = receipt.remaining_selector {
            details["remainingUndoTarget"] = json!(selector);
        }
        details["actionHint"] = json!("Inspect the affected paths before doing anything else. Listed remaining tickets were journaled at failure; they may now fail preflight. Do not retry automatically.");
    }
    result
}

fn is_pi_direct_client(client: &str) -> bool {
    client.trim().eq_ignore_ascii_case("pi")
}

fn pi_batch_display_label(req: &str, idx: usize, pi_direct: bool) -> std::borrow::Cow<'_, str> {
    if pi_direct && req.len() > PI_BATCH_DISPLAY_PATH_MAX_BYTES {
        std::borrow::Cow::Owned(format!("paths[{idx}]"))
    } else {
        std::borrow::Cow::Borrowed(req)
    }
}

/// Antigravity hosts show only text blocks to the model, so reads carry the version header in text.
/// Accepts both mapped names (`agy`, `antigravity-ide`, `antigravity-app`) and raw `--client` spellings.
fn is_agy_client(client: &str) -> bool {
    let s = client.trim().to_ascii_lowercase();
    s == "agy" || s.starts_with("antigravity")
}

/// Normalize a client name exactly like Node `mapClientName` (ordered case-insensitive substring matches), so
/// `clientInfo.name` values such as `"Antigravity IDE"` select the same per-client read header and incident
/// attribution on both backends.
fn map_client_name(raw: &str) -> &'static str {
    let s = raw.trim().to_ascii_lowercase();
    if s.contains("codex") {
        return "codex";
    }
    if s.contains("antigravity-ide") {
        return "antigravity-ide";
    }
    if s.contains("antigravity-app") {
        return "antigravity-app";
    }
    if s.contains("antigravity") || s == "agy" {
        return "agy";
    }
    if s.contains("claude") {
        return "claude";
    }
    if s.contains("cursor") {
        return "cursor";
    }
    if s.contains("windsurf") {
        return "windsurf";
    }
    if s == "pi" {
        return "pi";
    }
    "generic"
}

fn resolve_session_client(cli_client: &str, client_info_name: Option<&str>) -> String {
    let trimmed_cli = cli_client.trim();
    let info = client_info_name.map(str::trim).filter(|s| !s.is_empty());
    // Built-in Pi package bridge (`enpin-extension`) spawns `--client pi` but must keep
    // non-Pi-direct behavior (no version header on outline/symbol/ranges, 50 KiB budget).
    if info.is_some_and(|n| n.eq_ignore_ascii_case("enpin-extension"))
        && (trimmed_cli.is_empty() || trimmed_cli.eq_ignore_ascii_case("pi"))
    {
        return "enpin-extension".to_string();
    }
    // An explicit `--client` wins over `clientInfo.name`, exactly like Node's `opts.client`.
    if !trimmed_cli.is_empty() {
        return map_client_name(trimmed_cli).to_string();
    }
    map_client_name(info.unwrap_or("")).to_string()
}

fn effective_incident_client(client: &str) -> &str {
    let trimmed = client.trim();
    if trimmed.is_empty() { "generic" } else { trimmed }
}

fn is_sha1_hex(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn may_have_mutated_error(msg: &str) -> bool {
    msg.contains("; uncertain]") || msg.contains("; unknown]")
}

fn has_trustworthy_post_write_version(out: &enpin_core::store::WriteOutcome) -> bool {
    out.verified && (out.applied || !out.changed) && is_sha1_hex(&out.version)
}

/// Pi-safe bounded line slicer: never breaks lines, hashlines, or UTF-8 characters, and reports
/// oversized lines explicitly with grep guidance instead of cutting mid-line and claiming offset=2.
fn slice_lines_bounded_pi(
    text: &str,
    offset: usize,
    limit: usize,
    hashlines: bool,
    max_bytes: usize,
) -> ViewResult {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut lines: Vec<&str> = if clean.is_empty() {
        Vec::new()
    } else {
        let mut v: Vec<&str> = clean.split('\n').collect();
        if clean.ends_with('\n') && v.last() == Some(&"") {
            v.pop();
        }
        for l in &mut v {
            if let Some(stripped) = l.strip_suffix('\r') {
                *l = stripped;
            }
        }
        v
    };
    let total_lines = lines.len();
    if total_lines == 0 {
        return ViewResult {
            text: String::new(),
            total_lines: 0,
            truncated: false,
        };
    }

    let start_line = offset.max(1);
    if start_line > total_lines {
        return ViewResult {
            text: format!("[Offset {start_line} exceeds file length ({total_lines} lines)]"),
            total_lines,
            truncated: false,
        };
    }

    let max_lines = limit.max(1);
    let end_idx = (start_line - 1 + max_lines).min(total_lines);
    let body_budget = max_bytes.saturating_sub(PI_NOTICE_RESERVE);
    let mut out = String::with_capacity(body_budget.min(32 * 1024));
    let mut emitted = 0usize;
    let mut stopped_oversized: Option<(usize, usize)> = None;

    for idx in (start_line - 1)..end_idx {
        let ln = idx + 1;
        let raw_line = lines.get(idx).copied().unwrap_or("");
        let formatted = if hashlines {
            format!("{ln}:{}|{raw_line}", line_hash(raw_line))
        } else {
            raw_line.to_string()
        };
        let extra = formatted.len() + usize::from(emitted > 0);
        if out.len() + extra > body_budget {
            if formatted.len() > body_budget {
                stopped_oversized = Some((ln, formatted.len()));
            }
            break;
        }
        if emitted > 0 {
            out.push('\n');
        }
        out.push_str(&formatted);
        emitted += 1;
    }

    // Clear lines borrow early; we only need total_lines and metrics below.
    lines.clear();

    if emitted == 0 {
        let line_bytes = stopped_oversized.map(|(_, len)| len).unwrap_or(0);
        let long_msg = if start_line < total_lines {
            format!(
                "[Line {start_line} of {total_lines} is {line_bytes} bytes, exceeds the {max_bytes}-byte output limit and was omitted (not truncated mid-line). Use grep to search within line {start_line}, or pass offset={} for remaining lines.]",
                start_line + 1
            )
        } else {
            format!(
                "[Line {start_line} of {total_lines} is {line_bytes} bytes, exceeds the {max_bytes}-byte output limit and was omitted (not truncated mid-line). Use grep to search within this line or split it into smaller lines.]"
            )
        };
        let msg = if long_msg.len() <= max_bytes {
            long_msg
        } else {
            let short_msg = if start_line < total_lines {
                format!(
                    "[Line {start_line} is {line_bytes}B, exceeds {max_bytes}B limit; use grep or offset={}.]",
                    start_line + 1
                )
            } else {
                format!("[Line {start_line} is {line_bytes}B, exceeds {max_bytes}B limit; use grep.]")
            };
            if short_msg.len() <= max_bytes {
                short_msg
            } else {
                "[Line exceeds limit; use grep.]".to_string()
            }
        };
        return ViewResult {
            text: msg,
            total_lines,
            truncated: true,
        };
    }

    let last_shown = start_line - 1 + emitted;
    let mut truncated = false;
    if last_shown < total_lines {
        truncated = true;
        let notice = if let Some((next_ln, next_len)) = stopped_oversized {
            if next_ln < total_lines {
                format!(
                    "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Line {next_ln} is {next_len} bytes and exceeds the {max_bytes}-byte output limit; use grep to search line {next_ln}, or offset={} to continue after it.]",
                    next_ln + 1
                )
            } else {
                format!(
                    "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Line {next_ln} is {next_len} bytes and exceeds the {max_bytes}-byte output limit; use grep to search it.]"
                )
            }
        } else {
            format!(
                "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Use offset={} or ranges=[[a,b],...] to continue.]",
                last_shown + 1
            )
        };
        if out.len() + notice.len() <= max_bytes {
            out.push_str(&notice);
        } else {
            let fallback = format!(
                "\n\n[Showing lines {start_line}-{last_shown} of {total_lines}. Use offset={} or ranges=[[a,b],...] to continue.]",
                last_shown + 1
            );
            if out.len() + fallback.len() <= max_bytes {
                out.push_str(&fallback);
            }
        }
    }

    ViewResult {
        text: out,
        total_lines,
        truncated,
    }
}

fn enrich_pi_empty_range_truncation(body: String, truncated: bool) -> String {
    const RANGE_NOTICE: &str = "\n[truncated to view budget; request narrower ranges]";
    if !truncated || !body.ends_with(RANGE_NOTICE) {
        return body;
    }
    let prefix = &body[..body.len() - RANGE_NOTICE.len()];
    let only_headers = prefix.lines().all(|line| {
        line.is_empty()
            || line == "---"
            || line.starts_with("[L")
            || line.starts_with("[symbol:")
            || line.starts_with("[guards:")
    });
    if only_headers {
        format!("{prefix}\n[truncated to view budget: line exceeds Pi output limit; use grep or narrower ranges]")
    } else {
        body
    }
}

fn clamp_pi_read_output(
    header: &str,
    body: &str,
    mixed_note: &str,
    per_file_budget: usize,
    truncated: &mut bool,
) -> String {
    if header.len() + body.len() + mixed_note.len() <= per_file_budget {
        return format!("{header}{body}{mixed_note}");
    }
    *truncated = true;
    let max_body = per_file_budget.saturating_sub(header.len() + mixed_note.len());
    let notice = "\n[truncated to Pi 20KB output limit; use grep, offset, or narrower ranges]";
    let notice = if notice.len() <= max_body {
        notice
    } else {
        "\n[truncated; use grep]"
    };
    let line_cap = max_body.saturating_sub(notice.len());
    let mut kept_end = 0usize;
    let mut pos = 0usize;
    for line in body.split('\n') {
        let end = pos + line.len();
        if end > line_cap {
            break;
        }
        kept_end = end;
        pos = end + 1;
    }
    let clamped_body = if kept_end > 0 {
        format!("{}{notice}", &body[..kept_end])
    } else {
        let trimmed = notice.trim_start_matches('\n');
        if trimmed.len() <= max_body {
            trimmed.to_string()
        } else {
            String::new()
        }
    };
    format!("{header}{clamped_body}{mixed_note}")
}

fn read_one_file_for_client(
    state: &ServerState,
    client: &str,
    base_cwd: &Path,
    target_path: &str,
    per_file_budget: usize,
    outline: bool,
    symbol: Option<&str>,
    ranges: Option<&[(usize, usize)]>,
    offset: Option<usize>,
    limit: Option<usize>,
    hashlines: bool,
    caller_id: Option<&str>,
) -> Result<(String, Value), String> {
    let abs = resolve_path(base_cwd, target_path);
    let snap = state.store.read_snapshot(&abs, caller_id)?;
    let badge = format!(
        "{}{}{}",
        snap.encoding,
        if snap.bom { " BOM" } else { "" },
        if snap.eol != LineEndingKind::NONE {
            format!(" {}", snap.eol.as_str())
        } else {
            String::new()
        }
    );
    let header = if !outline && symbol.is_none() {
        format!("[{badge}]\n")
    } else {
        String::new()
    };
    let pi_direct = is_pi_direct_client(client);
    // Antigravity and Pi direct MCP sessions expose only text blocks to the model, so all views
    // carry [expectedVersion=...] in text. The Pi package bridge (`enpin-extension`) keeps its
    // version-free outline/symbol/ranges shape.
    let header = if is_agy_client(client) || pi_direct {
        format!("{header}[expectedVersion={}]\n", snap.sha1)
    } else {
        header
    };
    let mixed_note = if snap.eol == LineEndingKind::MIXED {
        "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via fix(action='normalize_eol')]"
    } else {
        ""
    };
    let view_budget = if pi_direct {
        per_file_budget.saturating_sub(header.len() + mixed_note.len())
    } else {
        per_file_budget
            .saturating_sub(header.len() + mixed_note.len())
            .max(512)
    };

    let (body, mut truncated, view_kind, extra_meta) = if let Some(sym_name) = symbol {
        // Zero-reparse fast path: reuse version-validated cached snapshot symbol table!
        let syms = snap.symbols();
        let sym_res = extract_symbol_view_from_symbols(&snap.text, &syms, sym_name, hashlines, Some(&badge), view_budget);
        let sym_text = if sym_res.found {
            if pi_direct {
                enrich_pi_empty_range_truncation(sym_res.text, sym_res.truncated)
            } else {
                sym_res.text
            }
        } else {
            prefer_short_tool_names(sym_res.text)
        };
        let meta = json!({
            "symbol": sym_name,
            "found": sym_res.found,
            "candidateCount": sym_res.candidates.len(),
            "startLine": sym_res.start_line,
            "endLine": sym_res.end_line,
            "candidates": if sym_res.candidates.len() > 1 { Value::from(serde_json::to_value(&sym_res.candidates).unwrap_or(Value::Null)) } else { Value::Null },
        });
        (sym_text, sym_res.truncated, "symbol", Some(meta))
    } else if outline {
        let syms = snap.symbols();
        let total_lines = snap.text.as_bytes().iter().filter(|&&b| b == b'\n').count() + usize::from(!snap.text.ends_with('\n') && !snap.text.is_empty());
        let view = if pi_direct && syms.is_empty() && offset.unwrap_or(1) <= 1 && total_lines > 0 {
            slice_lines_bounded_pi(&snap.text, 1, 10, true, view_budget)
        } else {
            let outline_badge = if snap.encoding == "UTF-8" && !snap.bom && matches!(snap.eol, LineEndingKind::LF | LineEndingKind::NONE) {
                None
            } else if snap.eol == LineEndingKind::NONE {
                Some(badge)
            } else {
                Some(format!("{}{} · {}", snap.encoding, if snap.bom { " BOM" } else { "" }, snap.eol.as_str()))
            };
            build_file_outline_from_symbols(&snap.text, total_lines, &syms, offset, limit, outline_badge.as_deref(), view_budget)
        };
        (view.text, view.truncated, "outline", None)
    } else if let Some(r) = ranges {
        let view = format_line_ranges(&snap.text, r, hashlines, view_budget)?;
        let range_text = if pi_direct {
            enrich_pi_empty_range_truncation(view.text, view.truncated)
        } else {
            view.text
        };
        (range_text, view.truncated, "ranges", None)
    } else {
        let view = if pi_direct {
            slice_lines_bounded_pi(
                &snap.text,
                offset.unwrap_or(1),
                limit.unwrap_or(DEFAULT_READ_LIMIT),
                hashlines,
                view_budget,
            )
        } else {
            slice_lines_bounded(
                &snap.text,
                offset.unwrap_or(1),
                limit.unwrap_or(DEFAULT_READ_LIMIT),
                hashlines,
                view_budget,
            )
        };
        (view.text, view.truncated, "window", None)
    };

    let assembled = if pi_direct {
        clamp_pi_read_output(&header, &body, mixed_note, per_file_budget, &mut truncated)
    } else {
        format!("{header}{body}{mixed_note}")
    };

    let mut receipt = json!({
        "path": snap.abs_path.to_string_lossy(),
        "version": snap.sha1,
    });
    if let Some(cid) = caller_id {
        receipt["callerId"] = json!(cid);
    }

    let mut sc = json!({
        "path": snap.abs_path.to_string_lossy(),
        "view": view_kind,
        "version": snap.sha1,
        "readReceipt": receipt,
        "encoding": snap.encoding,
        "bom": snap.bom,
        "eol": snap.eol.as_str(),
        "bytesOnDisk": snap.raw.len(),
        "truncated": truncated,
    });
    if let Some(Value::Object(map)) = extra_meta {
        if let Some(sc_obj) = sc.as_object_mut() {
            for (k, v) in map {
                if !v.is_null() {
                    sc_obj.insert(k, v);
                }
            }
        }
    }

    Ok((assembled, sc))
}

fn handle_tool_call_for_client(
    state: &ServerState,
    client: &str,
    name: &str,
    args: &Value,
    cancel: Option<Arc<AtomicBool>>,
) -> Value {
    let Some(canonical) = canonical_tool_name(name) else {
        return tool_err(format!("[INVALID_INPUT; not_applied] Unknown tool: {name}"), "INVALID_INPUT");
    };
    let base_cwd = match arg_str(args, "cwd") {
        Some(c) => resolve_path(&state.default_cwd, c),
        None => state.default_cwd.clone(),
    };

    match canonical {
        "read" => {
            let path_opt = arg_path(args);
            let paths_opt: Option<Vec<String>> = args.get("paths").and_then(|v| {
                v.as_array().map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
            });
            if path_opt.is_some() && paths_opt.is_some() {
                return tool_err("[INVALID_INPUT; not_applied] Supply either path or paths[], not both.".into(), "INVALID_INPUT");
            }
            if path_opt.is_none() && paths_opt.is_none() {
                return tool_err("[INVALID_INPUT; not_applied] path (or paths[]) is required.".into(), "INVALID_INPUT");
            }
            let outline = arg_bool(args, "outline").unwrap_or(false);
            let symbol = arg_str(args, "symbol");
            let hashlines = arg_bool(args, "hashlines").unwrap_or(state.default_hashlines);
            // Integral floats such as `2.0` are accepted; negative or fractional values are rejected here
            // instead of being silently dropped (which would read the whole file).
            let (offset, limit, ranges) = match (require_arg_usize(args, "offset"), require_arg_usize(args, "limit"), require_arg_ranges(args)) {
                (Ok(o), Ok(l), Ok(r)) => (o, l, r),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => return tool_err(e, "INVALID_INPUT"),
            };
            let caller_id = arg_str(args, "callerId");

            let pi_direct = is_pi_direct_client(client);
            if let Some(paths) = paths_opt {
                if paths.is_empty() || paths.len() > MAX_BATCH_READ_PATHS {
                    return tool_err(
                        format!("[INVALID_INPUT; not_applied] paths[] must contain 1..{MAX_BATCH_READ_PATHS} paths."),
                        "INVALID_INPUT",
                    );
                }
                let batch_max = if pi_direct { PI_OUTPUT_MAX_BYTES } else { MAX_READ_BYTES };
                let hard_budget = batch_max - if pi_direct { 96 } else { 128 };
                let per_file_budget = if pi_direct {
                    let fixed_overhead: usize = paths
                        .iter()
                        .enumerate()
                        .map(|(idx, p)| pi_batch_display_label(p, idx, true).len() + 9)
                        .sum::<usize>()
                        + paths.len().saturating_sub(1) * 2;
                    (hard_budget.saturating_sub(fixed_overhead) / paths.len()).max(160)
                } else {
                    ((MAX_READ_BYTES.saturating_sub(paths.len() * 120)) / paths.len()).max(1024)
                };
                let outcomes: Vec<(String, Result<(String, Value), String>)> = paths
                    .par_iter()
                    .map(|p| {
                        let res = read_one_file_for_client(
                            state,
                            client,
                            &base_cwd,
                            p,
                            per_file_budget,
                            outline,
                            symbol,
                            ranges.as_deref(),
                            offset,
                            limit,
                            hashlines,
                            caller_id,
                        );
                        (p.clone(), res)
                    })
                    .collect();

                // Enforce strict shared output budget (20 KiB for Pi direct, 50 KiB otherwise).
                let mut sections: Vec<String> = Vec::new();
                let mut files: Vec<Value> = Vec::new();
                let mut receipts: Vec<Value> = Vec::new();
                let mut total_bytes = 0usize;
                let mut batch_truncated = false;
                let mut error_count = 0usize;

                for (idx, (req, res)) in outcomes.into_iter().enumerate() {
                    let sep = if sections.is_empty() { 0 } else { 2 };
                    let display = pi_batch_display_label(&req, idx, pi_direct);
                    match res {
                        Ok((text, mut sc)) => {
                            let mut sec = format!("=== {display} ===\n{text}");
                            if sc.get("truncated").and_then(|v| v.as_bool()) == Some(true) {
                                batch_truncated = true;
                            }
                            if total_bytes + sep + sec.len() > hard_budget {
                                batch_truncated = true;
                                sc["truncated"] = json!(true);
                                let avail = hard_budget.saturating_sub(total_bytes + sep);
                                if pi_direct {
                                    let sec_prefix_len = display.len() + 9;
                                    if avail > sec_prefix_len + 96 {
                                        if let Ok((text2, mut sc2)) = read_one_file_for_client(
                                            state,
                                            client,
                                            &base_cwd,
                                            &req,
                                            avail - sec_prefix_len,
                                            outline,
                                            symbol,
                                            ranges.as_deref(),
                                            offset,
                                            limit,
                                            hashlines,
                                            caller_id,
                                        ) {
                                            let sec2 = format!("=== {display} ===\n{text2}");
                                            if sec2.len() <= avail {
                                                sc2["truncated"] = json!(true);
                                                sc = sc2;
                                                total_bytes += sep + sec2.len();
                                                sections.push(sec2);
                                            }
                                        }
                                    }
                                } else if avail >= 96 {
                                    let notice = "\n[truncated to shared 50KB batch budget; read this file individually]";
                                    let allow = avail.saturating_sub(notice.len()).max(32);
                                    let mut end = allow.min(sec.len());
                                    while end > 0 && !sec.is_char_boundary(end) { end -= 1; }
                                    sec = format!("{}{notice}", &sec[..end]);
                                    total_bytes += sep + sec.len();
                                    sections.push(sec);
                                }
                            } else {
                                total_bytes += sep + sec.len();
                                sections.push(sec);
                            }
                            if let Some(rr) = sc.get("readReceipt").cloned() {
                                receipts.push(rr);
                            }
                            sc["requested"] = json!(req);
                            sc["ok"] = json!(true);
                            files.push(sc);
                        }
                        Err(msg) => {
                            error_count += 1;
                            let sec = format!("=== {display} [ERROR] ===\n{msg}");
                            if total_bytes + sep + sec.len() <= hard_budget {
                                total_bytes += sep + sec.len();
                                sections.push(sec);
                            } else {
                                batch_truncated = true;
                            }
                            files.push(json!({ "requested": req, "ok": false, "error": msg }));
                        }
                    }
                }
                let mut final_text = sections.join("\n\n");
                if batch_truncated && sections.len() < files.len() {
                    let omitted = files.len() - sections.len();
                    let label = if pi_direct { "20KB" } else { "50KB" };
                    let prefix = if final_text.is_empty() { "" } else { "\n\n" };
                    let notice = format!("{prefix}[batch budget {label} reached; {omitted} file(s) omitted]");
                    if final_text.len() + notice.len() <= batch_max {
                        final_text.push_str(&notice);
                    }
                }
                let mut resp = tool_text(
                    final_text,
                    json!({
                        "files": files,
                        "readReceipts": receipts,
                        "count": files.len(),
                        "errors": error_count,
                        "truncated": batch_truncated,
                    }),
                );
                if error_count == files.len() {
                    resp["isError"] = json!(true);
                }
                return resp;
            }

            // All single-file Pi direct views share the 20 KiB output limit; non-Pi keeps 50 KiB.
            match read_one_file_for_client(
                state,
                client,
                &base_cwd,
                path_opt.unwrap(),
                if pi_direct { PI_OUTPUT_MAX_BYTES } else { MAX_READ_BYTES },
                outline,
                symbol,
                ranges.as_deref(),
                offset,
                limit,
                hashlines,
                caller_id,
            ) {
                Ok((text, sc)) => tool_text(text, sc),
                Err(msg) => tool_err(msg, "READ_FAILED"),
            }
        }

        "write" => {
            let Some(p) = arg_path(args) else {
                return tool_err("[INVALID_INPUT; not_applied] path is required.".into(), "INVALID_INPUT");
            };
            let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
                return tool_err("[INVALID_INPUT; not_applied] content is required.".into(), "INVALID_INPUT");
            };
            let abs = resolve_path(&base_cwd, p);
            let exp = arg_str(args, "expectedVersion");
            let cid = arg_str(args, "callerId");
            match state.store.write_file_safe(&abs, content, exp, cid, None, "write") {
                Ok(out) => {
                    if out.changed {
                        state.search.invalidate_path(&abs);
                    }
                    let mut msg = if !out.applied && !out.changed {
                        format!("No changes made to {p} ({}B, {}, {})", out.bytes_on_disk, out.encoding, out.eol)
                    } else {
                        format!("Successfully wrote {p} ({}B, {}, {})", out.bytes_on_disk, out.encoding, out.eol)
                    };
                    if is_pi_direct_client(client) && has_trustworthy_post_write_version(&out) {
                        msg.push_str(&format!("\n[expectedVersion={}]", out.version));
                    }
                    tool_ok(msg, write_outcome_content(&out, &abs))
                }
                Err(msg) => {
                    if may_have_mutated_error(&msg) {
                        state.search.invalidate_path(&abs);
                    }
                    tool_err(msg, "WRITE_FAILED")
                }
            }
        }

        "edit" => {
            let Some(p) = arg_path(args) else {
                return tool_err("[INVALID_INPUT; not_applied] path is required.".into(), "INVALID_INPUT");
            };
            let abs = resolve_path(&base_cwd, p);
            let exp = arg_str(args, "expectedVersion");
            let cid = arg_str(args, "callerId");

            let edits: Option<Vec<ExactEdit>> = args.get("edits").and_then(|v| {
                if v.is_object() {
                    ExactEdit::deserialize(v).ok().map(|e| vec![e])
                } else {
                    Vec::<ExactEdit>::deserialize(v).ok()
                }
            });
            let hashlines: Option<Vec<HashlineEditOp>> = args.get("hashlines").and_then(|v| {
                if v.is_object() {
                    HashlineEditOp::deserialize(v).ok().map(|e| vec![e])
                } else {
                    Vec::<HashlineEditOp>::deserialize(v).ok()
                }
            });
            let patch = args.get("patch").and_then(|v| v.as_str());
            let whole_file = args.get("wholeFile").and_then(|v| v.as_str());

            let modes = [edits.is_some(), hashlines.is_some(), patch.is_some(), whole_file.is_some()]
                .iter()
                .filter(|&&b| b)
                .count();
            if modes != 1 {
                return tool_err(
                    "[INVALID_INPUT; not_applied] Supply exactly one of: edits, hashlines, patch, or wholeFile.".into(),
                    "INVALID_INPUT",
                );
            }

            let expected_plan = match args.get("expectedPlanVersion") {
                None => None,
                Some(Value::String(value)) => Some(value.as_str()),
                Some(_) => return tool_err(
                    "[INVALID_INPUT; not_applied] expectedPlanVersion must be a lowercase 40-digit raw SHA-1.".into(),
                    "INVALID_INPUT",
                ),
            };
            if arg_bool(args, "dryRun") == Some(true) {
                return match preview_single_edit_with_expected_plan_version(
                    &state.store, &abs, edits.as_deref(), hashlines.as_deref(), patch, whole_file, exp, cid, expected_plan,
                ) {
                    Ok(plan) => {
                        let text = if plan.changed {
                            format!(
                                "[dry-run] Would edit {p}. No changes were written.\nPreview versions (not permission to apply): {{\"expectedVersion\":\"{}\",\"expectedPlanVersion\":\"{}\"}}",
                                plan.observed_version, plan.planned_version
                            )
                        } else {
                            format!("[dry-run] No changes planned for {p}.")
                        };
                        tool_ok(text, json!({
                            "ok": true, "dryRun": true, "applied": false, "committed": false,
                            "verified": false, "path": abs.to_string_lossy(), "plan": plan
                        }))
                    }
                    Err(msg) => tool_err(msg, "EDIT_FAILED"),
                };
            }

            match execute_single_edit_with_expected_plan_version(
                &state.store,
                &abs,
                edits.as_deref(),
                hashlines.as_deref(),
                patch,
                whole_file,
                exp,
                cid,
                expected_plan,
            ) {
                Ok(out) => {
                    if out.changed {
                        state.search.invalidate_path(&abs);
                    }
                    let mut msg = if !out.applied && !out.changed {
                        format!("No changes made to {p} ({}B, {}, {})", out.bytes_on_disk, out.encoding, out.eol)
                    } else {
                        format!("Successfully edited {p} ({}, {}, {}B)", out.encoding, out.eol, out.bytes_on_disk)
                    };
                    if is_pi_direct_client(client) && has_trustworthy_post_write_version(&out) {
                        msg.push_str(&format!("\n[expectedVersion={}]", out.version));
                    }
                    tool_ok(msg, write_outcome_content(&out, &abs))
                }
                Err(msg) => {
                    if may_have_mutated_error(&msg) {
                        state.search.invalidate_path(&abs);
                    }
                    tool_err(msg, "EDIT_FAILED")
                }
            }
        }

        "patch" => {
            let Some(patch_text) = args.get("patch").and_then(|v| v.as_str()) else {
                return tool_err("[INVALID_INPUT; not_applied] patch is required.".into(), "INVALID_INPUT");
            };
            let exp_versions: Option<HashMap<String, String>> = match args.get("expectedVersions") {
                None => None,
                Some(v) => match HashMap::<String, String>::deserialize(v) {
                    Ok(map) => Some(map),
                    Err(_) => {
                        return tool_err(
                            "[INVALID_INPUT; not_applied] expectedVersions must be an object mapping file paths to SHA-1 version strings.".into(),
                            "INVALID_INPUT",
                        );
                    }
                },
            };
            let cid = arg_str(args, "callerId");

            match execute_apply_patch_with_receipt(&state.store, &base_cwd, patch_text, exp_versions.as_ref(), cid) {
                Ok(res) => {
                    for f in &res.files {
                        state.search.invalidate_path(&base_cwd.join(&f.path));
                        if let Some(ref m) = f.moved_to {
                            state.search.invalidate_path(&base_cwd.join(m));
                        }
                    }
                    let summary = format!("Applied patch ({}): {}", res.files.len(), res.summary);
                    tool_ok(summary, serde_json::to_value(&res).unwrap_or(json!({})))
                }
                Err(error) => {
                    if error.receipt.is_some() || may_have_mutated_error(&error.message) {
                        state.search.clear();
                    }
                    patch_tool_err(error)
                },
            }
        }

        "grep" => {
            let (pattern, literal) = match (arg_str(args, "pattern"), args["patterns"].as_array()) {
                (Some(p), None) if !p.is_empty() => (p.to_string(), arg_bool(args, "literal").unwrap_or(false)),
                (None, Some(items))
                    if !items.is_empty()
                        && items.len() <= 16
                        && items.iter().all(|v| v.as_str().is_some_and(|p| !p.is_empty())) =>
                {
                    if items.len() == 1 {
                        (items[0].as_str().unwrap_or_default().to_string(), true)
                    } else {
                        (items.iter().filter_map(Value::as_str).map(regex::escape).collect::<Vec<_>>().join("|"), false)
                    }
                }
                _ => return tool_err("[INVALID_INPUT; not_applied] Pass exactly one of pattern or patterns (non-empty literals).".into(), "INVALID_INPUT"),
            };
            let files_only = arg_bool(args, "filesOnly").unwrap_or(false);
            let (context, limit) = match (require_arg_usize(args, "context"), require_arg_usize(args, "limit")) {
                (Ok(c), Ok(l)) => (c, l),
                (Err(e), _) | (_, Err(e)) => return tool_err(e, "INVALID_INPUT"),
            };
            let page = if let Some(obj) = args["page"].as_object() {
                let p = obj.get("afterPath").and_then(Value::as_str);
                let line = obj.get("afterLine").and_then(value_as_usize);
                let valid_pair = p.is_some_and(|s| !s.is_empty()) && line.is_some_and(|n| n >= 1);
                if files_only || context.unwrap_or(0) != 0 || (!obj.is_empty() && !valid_pair) {
                    return tool_err("[INVALID_INPUT; not_applied] page requires zero context, line results, and either {} or a valid nextCursor.".into(), "INVALID_INPUT");
                }
                Some(SearchCursor { after_path: p.map(str::to_string), after_line: line.unwrap_or(0) })
            } else {
                None
            };
            let q = SearchQuery {
                pattern,
                path: arg_path(args).map(|p| resolve_path(&base_cwd, p)),
                glob: arg_str(args, "glob").map(|s| s.to_string()),
                ignore_case: arg_bool(args, "ignoreCase").unwrap_or(false),
                literal,
                context: context.unwrap_or(0),
                limit,
                files_only,
                page,
                hashlines: arg_bool(args, "hashlines").unwrap_or(state.default_hashlines),
                bypass_index: arg_bool(args, "bypassIndex").unwrap_or(false),
                cancel,
            };
            match state.search.search_with_store(&base_cwd, &q, Some(&state.store)) {
                Ok(out) => {
                    let mut details = json!({
                        "matchCount": out.match_count,
                        "truncated": out.truncated,
                        "matchLimitReached": out.match_limit_reached,
                        "bytesLimitReached": out.bytes_limit_reached,
                        "stats": out.stats,
                    });
                    if let Some(next) = out.next_cursor {
                        details["nextCursor"] = json!(next);
                    }
                    tool_text(out.text, details)
                },
                Err(msg) => tool_err(msg, "GREP_FAILED"),
            }
        }

        "check" => {
            if let Some(p) = arg_path(args) {
                let abs = resolve_path(&base_cwd, p);
                // Fast path: reuse FileStamp + config-validated cached snapshot (zero redundant read/classify, never mutates baselines!).
                #[cfg(windows)]
                let diagnosed = state.store.inspect_snapshot_for_explain_with_stream_notice(&abs);
                #[cfg(not(windows))]
                let diagnosed = state.store.inspect_snapshot_for_explain(&abs)
                    .map(|(snap, different_gbk_text)| (snap, different_gbk_text, false, None::<String>));
                match diagnosed {
                    Ok((snap, different_gbk_text, has_named_data, canonical_path)) => {
                        let mut text = format!(
                            "[enpin-explain] {p} ({}B)\n  Encoding: {}{}\n  Line endings: {}\n  Candidates: {}",
                            snap.raw.len(),
                            snap.verdict.encoding,
                            if snap.bom { " (BOM)" } else { "" },
                            snap.eol.as_str(),
                            snap.verdict.candidates.join(", ")
                        );
                        if different_gbk_text {
                            text.push_str("\n  Encoding ambiguity (diagnostic only): UTF-8 and GBK both round-trip these bytes but decode to different text. Display remains UTF-8. Confirm the source encoding rule before a non-ASCII edit.");
                        }
                        if has_named_data {
                            text.push_str("\n  Windows data warning: This file has additional data streams. Editing, moving, or undoing changes with these tools may discard them. Verify a whole-file backup first.");
                        }
                        let mut structured = json!({
                            "path": snap.abs_path.to_string_lossy(),
                            "encoding": snap.verdict.encoding,
                            "bom": snap.bom,
                            "eol": snap.eol.as_str(),
                            "bytes": snap.raw.len(),
                            "candidates": snap.verdict.candidates,
                            "engine": "rust-native",
                            "serverVersion": SERVER_VERSION,
                        });
                        if let Some(canonical_path) = canonical_path {
                            // Receipt describes this native read observation alone; the
                            // primary-byte SHA-1 is not whole-file identity or authorization.
                            structured["advisories"] = json!([{
                                "code": "WINDOWS_NAMED_DATA_STREAMS_PRESENT",
                                "canonicalPath": canonical_path,
                                "rawVersion": snap.sha1,
                            }]);
                        }
                        tool_ok(text, structured)
                    }
                    Err(_) => match fs::read(&abs) {
                        Ok(raw) => {
                            let v = state.store.classify_file_bytes(&abs, &raw);
                            let eol = detect_line_ending(&raw, &v.encoding);
                            let text = format!(
                                "[enpin-explain] {p} ({}B)\n  Encoding: {}{}\n  Line endings: {}\n  Candidates: {}",
                                raw.len(),
                                v.encoding,
                                if v.bom { " (BOM)" } else { "" },
                                eol.as_str(),
                                v.candidates.join(", ")
                            );
                            tool_ok(
                                text,
                                json!({
                                    "path": abs.to_string_lossy(),
                                    "encoding": v.encoding,
                                    "bom": v.bom,
                                    "eol": eol.as_str(),
                                    "bytes": raw.len(),
                                    "candidates": v.candidates,
                                    "engine": "rust-native",
                                    "serverVersion": SERVER_VERSION,
                                }),
                            )
                        }
                        Err(e) => tool_err(format!("[NOT_FOUND; not_applied] Cannot inspect {p}: {e}"), "NOT_FOUND"),
                    },
                }
            } else {
                // Bounded parallel workspace health scan (reports coverage cap explicitly!)
                let mut files: Vec<PathBuf> = Vec::new();
                let mut hit_cap = false;
                for entry in ignore::WalkBuilder::new(&base_cwd)
                    .hidden(false)
                    .git_ignore(true)
                    .build()
                    .flatten()
                {
                    if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        if files.len() >= 500 {
                            hit_cap = true;
                            break;
                        }
                        files.push(entry.into_path());
                    }
                }
                let scanned: Vec<(String, String, bool, bool)> = files
                    .par_iter()
                    .filter_map(|p| {
                        let raw = fs::read(p).ok()?;
                        if raw.is_empty() || raw.len() > 2 * 1024 * 1024 { return None; }
                        let v = state.store.classify_file_bytes(p, &raw);
                        if v.kind == FileKind::Binary { return None; }
                        let rel = p.strip_prefix(&base_cwd).unwrap_or(p).to_string_lossy().replace('\\', "/");
                        let is_unknown = v.kind == FileKind::Unknown;
                        let is_mixed = !is_unknown && detect_line_ending(&raw, &v.encoding) == LineEndingKind::MIXED;
                        Some((rel, v.encoding, is_mixed, is_unknown))
                    })
                    .collect();

                let mut enc_counts: HashMap<String, usize> = HashMap::new();
                let mut mixed = Vec::new();
                let mut unknown = Vec::new();
                for (rel, enc, is_m, is_u) in &scanned {
                    *enc_counts.entry(enc.clone()).or_insert(0) += 1;
                    if *is_m { mixed.push(rel.clone()); }
                    if *is_u { unknown.push(rel.clone()); }
                }
                mixed.sort();
                unknown.sort();
                let healthy = mixed.is_empty() && unknown.is_empty();
                let text = format!(
                    "{}: enpin-mcp (native Rust v{SERVER_VERSION})\n  Scanned {} text file(s){} | mixed-EOL: {} | unknown: {}",
                    if healthy { "OK" } else { "ATTENTION" },
                    scanned.len(),
                    if hit_cap { " (capped at 500 files)" } else { "" },
                    mixed.len(),
                    unknown.len()
                );
                tool_ok(
                    text,
                    json!({
                        "ok": healthy,
                        "scanned": scanned.len(),
                        "cappedAt": 500,
                        "truncated": hit_cap,
                        "encodings": enc_counts,
                        "mixedFiles": mixed,
                        "unknownFiles": unknown,
                        "engine": "rust-native",
                        "serverVersion": SERVER_VERSION,
                    }),
                )
            }
        }

        "fix" => {
            let Some(action) = arg_str(args, "action") else {
                return tool_err("[INVALID_INPUT; not_applied] action is required.".into(), "INVALID_INPUT");
            };
            let dry_run = arg_bool(args, "dryRun").unwrap_or(false);
            match action {
                "normalize_eol" => {
                    let Some(p) = arg_path(args) else {
                        return tool_err("[INVALID_INPUT; not_applied] path is required for normalize_eol.".into(), "INVALID_INPUT");
                    };
                    let target = match arg_str(args, "to").map(|t| t.trim().to_ascii_uppercase()).as_deref() {
                        Some("CRLF") => LineEndingKind::CRLF,
                        Some("LF") => LineEndingKind::LF,
                        _ => {
                            return tool_err("[INVALID_INPUT; not_applied] normalize_eol requires path and to='CRLF'|'LF'.".into(), "INVALID_INPUT");
                        }
                    };
                    let abs = resolve_path(&base_cwd, p);
                    match state.store.normalize_eol(&abs, target, dry_run) {
                        Ok((changed, text)) => {
                            if changed && !dry_run { state.search.invalidate_path(&abs); }
                            tool_ok(text, json!({ "ok": true, "action": "normalize_eol", "changed": changed, "dryRun": dry_run }))
                        }
                        Err(msg) => {
                            if !dry_run && may_have_mutated_error(&msg) {
                                state.search.invalidate_path(&abs);
                            }
                            tool_err(msg, "FIX_FAILED")
                        }
                    }
                }
                "convert" => {
                    let Some(p) = arg_path(args) else {
                        return tool_err("[INVALID_INPUT; not_applied] path is required for convert.".into(), "INVALID_INPUT");
                    };
                    let Some(to) = arg_str(args, "to") else {
                        return tool_err("[INVALID_INPUT; not_applied] to encoding is required for convert.".into(), "INVALID_INPUT");
                    };
                    let abs = resolve_path(&base_cwd, p);
                    match state.store.convert_encoding(&abs, to, arg_bool(args, "bom"), dry_run) {
                        Ok((changed, text)) => {
                            if changed && !dry_run { state.search.invalidate_path(&abs); }
                            tool_ok(text, json!({ "ok": true, "action": "convert", "changed": changed, "dryRun": dry_run }))
                        }
                        Err(msg) => {
                            if !dry_run && may_have_mutated_error(&msg) {
                                state.search.invalidate_path(&abs);
                            }
                            tool_err(msg, "FIX_FAILED")
                        }
                    }
                }
                "auto_fix_eol" => {
                    let root = arg_path(args).map(|p| resolve_path(&base_cwd, p)).unwrap_or(base_cwd);
                    match state.store.auto_fix_mixed_eol(&root, dry_run) {
                        Ok(outcome) => {
                            let count = outcome.files.len();
                            if count > 0 && !dry_run { state.search.clear(); }
                            let fixed: Vec<_> = outcome.files.iter().map(|item| item.label()).collect();
                            let text = if count == 0 {
                                "No mixed line-ending files found; nothing to fix.".into()
                            } else if dry_run {
                                format!("[dry-run] Would fix {count} mixed-EOL file(s):\n  {}", fixed.join("\n  "))
                            } else {
                                format!("Fixed {count} mixed-EOL file(s):\n  {}", fixed.join("\n  "))
                            };
                            let mut details = json!({ "ok": true, "action": "auto_fix_eol", "count": count, "files": fixed, "dryRun": dry_run });
                            if let Some(id) = outcome.batch_id {
                                details["batchId"] = json!(id);
                                details["undoTarget"] = json!(format!("batch:{id}"));
                            }
                            tool_ok(text, details)
                        }
                        Err(error) => {
                            if !dry_run && (!error.completed.files.is_empty() || error.failed_operation_may_have_mutated) {
                                state.search.clear();
                            }
                            auto_fix_eol_tool_error(error, dry_run)
                        }
                    }
                }
                "undo" => {
                    let target = arg_str(args, "target").or_else(|| arg_path(args));
                    match state.store.undo_last_with_receipt(target, &base_cwd, dry_run) {
                        Ok(items) => {
                            if !dry_run {
                                for it in &items {
                                    state.search.invalidate_path(Path::new(&it.path));
                                }
                            }
                            let text = format!(
                                "{} {} item(s)",
                                if dry_run { "[dry-run] Would undo" } else { "Undid" },
                                items.len()
                            );
                            tool_ok(text, json!({ "ok": true, "action": "undo", "dryRun": dry_run, "items": items }))
                        }
                        Err(error) => {
                            if let Some(receipt) = error.receipt.as_ref() {
                                for path in &receipt.touched_paths {
                                    state.search.invalidate_path(path);
                                }
                            }
                            undo_tool_error(error)
                        },
                    }
                }
                other => tool_err(format!("[INVALID_INPUT; not_applied] Unknown action \"{other}\"."), "INVALID_INPUT"),
            }
        }

        _ => tool_err(format!("[INVALID_INPUT; not_applied] Unknown tool: {name}"), "INVALID_INPUT"),
    }
}

#[allow(dead_code)]
fn handle_tool_call(state: &ServerState, name: &str, args: &Value, cancel: Option<Arc<AtomicBool>>) -> Value {
    handle_tool_call_for_client(state, &state.client, name, args, cancel)
}

#[allow(dead_code)]
fn handle_jsonrpc(state: &ServerState, req: &Value, cancel: Option<Arc<AtomicBool>>) -> Option<Value> {
    handle_jsonrpc_for_client(state, &state.client, req, cancel)
}

fn handle_jsonrpc_for_client(
    state: &ServerState,
    client: &str,
    req: &Value,
    cancel: Option<Arc<AtomicBool>>,
) -> Option<Value> {
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let id_val = match req.get("id") {
        Some(id) if !method.starts_with("notifications/") => id,
        _ => return None,
    };
    let params = req.get("params").unwrap_or_else(|| empty_json_object());

    let result = match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("2025-03-26");
            let protocol = match requested {
                "2025-06-18" | "2025-03-26" | "2024-11-05" => requested,
                _ => "2024-11-05",
            };
            let mut server_info = json!({ "name": "enpin-mcp", "version": SERVER_VERSION, "engine": "rust-native" });
            if protocol == "2025-06-18" {
                server_info["title"] = json!("Enpin");
            }
            json!({
                "protocolVersion": protocol,
                "capabilities": { "tools": {} },
                "serverInfo": server_info,
                "instructions": MCP_INSTRUCTIONS,
            })
        }
        "ping" | "logging/setLevel" => json!({}),
        "resources/list" => json!({ "resources": [] }),
        "resources/templates/list" => json!({ "resourceTemplates": [] }),
        "prompts/list" => json!({ "prompts": [] }),
        "tools/list" => json!({ "tools": cached_tools_schema() }),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if tool_name.is_empty() {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": { "code": -32602, "message": "Invalid params: tool name is required." }
                }));
            }
            let tool_args = params.get("arguments").unwrap_or_else(|| empty_json_object());
            let result = handle_tool_call_for_client(state, client, tool_name, tool_args, cancel);
            if result["isError"] == true {
                let error = &result["structuredContent"];
                let code = error["code"].as_str().unwrap_or("unknown");
                let outcome = error["outcome"].as_str().unwrap_or("unknown");
                incidents::record(effective_incident_client(client), code, incident_operation(tool_name), outcome);
            }
            result
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }));
        }
    };

    Some(json!({
        "jsonrpc": "2.0",
        "id": id_val,
        "result": result,
    }))
}

thread_local! {
    /// Per-thread scratch for serializing one framed response; grows to the largest response seen on the thread.
    static FRAME_OUT: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Serialize `payload` into the calling thread's scratch buffer, then write it under the writer lock.
/// Serialization stays outside the lock so concurrent worker threads never queue behind each other's
/// encoding, and the whole frame (header + body, or body + newline) leaves in a single buffered write.
fn write_frame(out: &Mutex<BufWriter<Box<dyn Write + Send>>>, use_content_length: bool, payload: &Value) {
    FRAME_OUT.with(|cell| {
        let mut buf = cell.borrow_mut();
        buf.clear();
        if serde_json::to_writer(&mut *buf, payload).is_err() {
            return;
        }
        let mut w = out.lock();
        let written = if use_content_length {
            write!(w, "Content-Length: {}\r\n\r\n", buf.len()).and_then(|_| w.write_all(&buf))
        } else {
            w.write_all(&buf).and_then(|_| w.write_all(b"\n"))
        };
        if written.is_ok() {
            let _ = w.flush();
        }
        // Bound the retained scratch after an unusually large response.
        if buf.capacity() > 4 * 1024 * 1024 {
            *buf = Vec::new();
        }
    })
}

fn framing_error(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

/// Read one line of at most `limit` bytes including its `\n` into `buf` (cleared first). Returns `Ok(None)`
/// at clean EOF before any byte, `Ok(Some(bytes))` for a newline-terminated or EOF-truncated line, and
/// `InvalidData` once the line exceeds `limit`, so a newline-less stream fails at the bound instead of
/// allocating without limit.
fn read_bounded_line_into<R: BufRead>(reader: &mut R, limit: usize, buf: &mut Vec<u8>) -> io::Result<Option<usize>> {
    buf.clear();
    let n = io::Read::take(&mut *reader, limit as u64 + 1).read_until(b'\n', buf)?;
    if n == 0 {
        return Ok(None);
    }
    if n > limit {
        return Err(framing_error(format!("Line exceeds the {limit} byte limit.")));
    }
    Ok(Some(n))
}

/// Decode raw line bytes strictly: replacement characters must never reach tool arguments.
fn utf8_str(line: &[u8]) -> io::Result<&str> {
    std::str::from_utf8(line).map_err(|e| framing_error(format!("Invalid UTF-8 line: {e}")))
}

/// `true` only for the two header prefixes that switch the stream into `Content-Length` framing mode;
/// any other line stays NDJSON so a stray line yields a parse error instead of swallowing later requests.
fn is_header_line(trimmed: &str) -> bool {
    ["content-length:", "content-type:"]
        .iter()
        .any(|prefix| trimmed.get(..prefix.len()).is_some_and(|head| head.eq_ignore_ascii_case(prefix)))
}

/// `Ok(Some(len))` for a `Content-Length` header whose value is non-empty ASCII digits, `Ok(None)` for any
/// other header, and an error for signed, blank or non-numeric lengths (which `usize::parse` would otherwise
/// accept or ignore).
fn parse_content_length_header(header: &str) -> io::Result<Option<usize>> {
    let Some((name, value)) = header.split_once(':') else {
        return Ok(None);
    };
    if !name.trim().eq_ignore_ascii_case("content-length") {
        return Ok(None);
    }
    let value = value.trim();
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(len) = value.parse::<usize>() {
            return Ok(Some(len));
        }
    }
    Err(framing_error(format!("Invalid Content-Length header: {value:?}.")))
}

/// Parse the remaining header lines after `first` up to the blank terminator, then read exactly
/// `Content-Length` body bytes into `body`. EOF before the terminator or before the last body byte is a
/// framing error. The body is returned untrimmed and unvalidated; the caller checks UTF-8.
fn read_header_framed_body<R: BufRead>(reader: &mut R, first_bytes: usize, first: &str, body: &mut Vec<u8>) -> io::Result<()> {
    if first_bytes > MAX_HEADER_BYTES {
        return Err(framing_error("Headers exceed 8 KiB limit."));
    }
    let mut content_len = parse_content_length_header(first)?;
    let mut header_bytes = first_bytes;
    let mut line: Vec<u8> = Vec::with_capacity(256);
    loop {
        let Some(n) = read_bounded_line_into(reader, MAX_HEADER_BYTES, &mut line)? else {
            return Err(framing_error("Incomplete framed MCP message: EOF inside headers."));
        };
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES {
            return Err(framing_error("Headers exceed 8 KiB limit."));
        }
        let trimmed = utf8_str(&line[..n])?.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some(len) = parse_content_length_header(trimmed)? {
            if content_len.is_some() {
                return Err(framing_error("Duplicate Content-Length header."));
            }
            content_len = Some(len);
        }
    }
    let len = content_len.ok_or_else(|| framing_error("Missing Content-Length header."))?;
    if len > MAX_FRAME_BODY_BYTES {
        return Err(framing_error("Content-Length exceeds 32 MiB limit."));
    }
    body.clear();
    body.resize(len, 0);
    reader.read_exact(body).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            framing_error("Incomplete framed MCP message: EOF inside body.")
        } else {
            e
        }
    })?;
    std::str::from_utf8(body).map_err(|e| framing_error(format!("Invalid UTF-8 frame: {e}")))?;
    if body.starts_with(&[0xEF, 0xBB, 0xBF]) {
        body.drain(..3);
    }
    Ok(())
}

/// Read the next JSON-RPC frame into `body`, transparently supporting both NDJSON and `Content-Length`
/// headers with strict header (8 KiB) and body (32 MiB) bounds. Blank lines are skipped; any other
/// non-header line is returned unframed (trimmed, as NDJSON) so the caller reports a parse error and keeps
/// reading. Clean peer disconnect (`BrokenPipe` / `ConnectionReset` / `ConnectionAborted`) between frames
/// yields `Ok(None)` instead of a spurious framing error. Malformed framing is an `Err`. Returns
/// `Ok(Some((valid_bytes, header_framed)))` or `Ok(None)` at clean EOF. The buffer is reused across frames
/// so steady-state parsing allocates nothing beyond the `Value` itself.
pub(crate) fn read_next_frame_into<R: BufRead>(reader: &mut R, body: &mut Vec<u8>) -> io::Result<Option<(usize, bool)>> {
    loop {
        let Some(n) = (match read_bounded_line_into(reader, MAX_FRAME_BODY_BYTES, body) {
            Ok(v) => v,
            Err(e) if matches!(
                e.kind(),
                io::ErrorKind::BrokenPipe
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
            ) => return Ok(None),
            Err(e) => return Err(e),
        }) else {
            return Ok(None);
        };
        // The NDJSON payload is trimmed in place (including an optional leading UTF-8 BOM from Windows pipes)
        // instead of copied into a String; header frames keep their exact Content-Length body bytes.
        let raw = std::str::from_utf8(&body[..n]).map_err(|e| framing_error(format!("Invalid UTF-8 line: {e}")))?;
        let trimmed = raw.trim().trim_start_matches('\u{FEFF}').trim();
        if trimmed.is_empty() {
            continue;
        }
        let start = trimmed.as_ptr() as usize - raw.as_ptr() as usize;
        let trimmed_len = trimmed.len();
        let is_header = is_header_line(trimmed);
        let first = if is_header { Some(trimmed.to_string()) } else { None };
        if start > 0 {
            body.drain(..start);
        }
        body.truncate(trimmed_len);
        match first {
            None => return Ok(Some((body.len(), false))),
            Some(first) => return read_header_framed_body(reader, n, &first, body).map(|_| Some((body.len(), true))),
        }
    }
}

#[cfg(test)]
/// Allocating convenience wrapper over [`read_bounded_line_into`] for the framing tests.
fn read_bounded_line<R: BufRead>(reader: &mut R, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    read_bounded_line_into(reader, limit, &mut buf).map(|n| n.map(|_| buf))
}

#[cfg(test)]
/// Allocating convenience wrapper over [`read_next_frame_into`] for tests and one-shot readers.
fn read_next_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<(String, bool)>> {
    let mut body = Vec::new();
    match read_next_frame_into(reader, &mut body)? {
        Some((_, framed)) => Ok(Some((String::from_utf8(std::mem::take(&mut body)).map_err(|_| framing_error("Invalid UTF-8 frame"))?, framed))),
        None => Ok(None),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PoolKind {
    Interactive,
    Bulk,
}

type WorkerJob = Box<dyn FnOnce() + Send + 'static>;

/// Dedicated non-work-stealing RPC worker pool.
///
/// Top-level MCP requests MUST NOT execute directly on a Rayon work-stealing pool shared with inner
/// `.par_iter()` calls (such as `SearchEngine`'s `docs_are_current` or index builds): otherwise Rayon
/// can steal a sibling `grep` acquiring `RwLock::write()` onto a thread already holding `RwLock::read()`,
/// self-deadlocking the pool. Running RPC tasks on plain FIFO workers keeps Rayon strictly for inner
/// lock-free data parallelism while preserving interactive-vs-bulk isolation.
struct WorkerPool {
    queue: Arc<(Mutex<(std::collections::VecDeque<WorkerJob>, bool)>, Condvar)>,
}

impl WorkerPool {
    fn new(num_threads: usize, prefix: &'static str) -> Self {
        let queue = Arc::new((
            Mutex::new((std::collections::VecDeque::<WorkerJob>::new(), false)),
            Condvar::new(),
        ));
        for i in 0..num_threads {
            let q = Arc::clone(&queue);
            let _ = std::thread::Builder::new()
                .name(format!("{prefix}-{i}"))
                .spawn(move || {
                    loop {
                        let job = {
                            let (lock, cv) = &*q;
                            let mut guard = lock.lock();
                            while guard.0.is_empty() && !guard.1 {
                                cv.wait(&mut guard);
                            }
                            if let Some(job) = guard.0.pop_front() {
                                job
                            } else {
                                break;
                            }
                        };
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                    }
                });
        }
        Self { queue }
    }

    fn spawn(&self, f: impl FnOnce() + Send + 'static) {
        let (lock, cv) = &*self.queue;
        lock.lock().0.push_back(Box::new(f));
        cv.notify_one();
    }
}

impl Drop for WorkerPool {
    fn drop(&mut self) {
        let (lock, cv) = &*self.queue;
        lock.lock().1 = true;
        cv.notify_all();
    }
}

pub(crate) struct Pools {
    interactive: Arc<WorkerPool>,
    bulk: Arc<WorkerPool>,
}

impl Pools {
    pub(crate) fn new(total_threads: usize) -> Self {
        let total = total_threads.clamp(1, 16);
        if total == 1 {
            let shared = Arc::new(WorkerPool::new(1, "enpin-worker"));
            return Self {
                interactive: Arc::clone(&shared),
                bulk: shared,
            };
        }
        // Split the single total thread budget between interactive (reads/checks/edits) and bulk (grep)
        // so heavy searches NEVER starve short interactive reads!
        let interactive_n = (total / 2).max(1);
        let bulk_n = (total - interactive_n).max(1);
        let interactive = Arc::new(WorkerPool::new(interactive_n, "enpin-io"));
        let bulk = Arc::new(WorkerPool::new(bulk_n, "enpin-bulk"));
        Self { interactive, bulk }
    }

    fn spawn(&self, kind: PoolKind, f: impl FnOnce() + Send + 'static) {
        match kind {
            PoolKind::Interactive => self.interactive.spawn(f),
            PoolKind::Bulk => self.bulk.spawn(f),
        }
    }
}

struct InFlightCounter {
    pending_requests: AtomicUsize,
    pending_bytes: AtomicUsize,
    drain_lock: Mutex<()>,
    drain_cv: Condvar,
}

impl InFlightCounter {
    fn new() -> Self {
        Self {
            pending_requests: AtomicUsize::new(0),
            pending_bytes: AtomicUsize::new(0),
            drain_lock: Mutex::new(()),
            drain_cv: Condvar::new(),
        }
    }

    fn try_admit(&self, reqs: usize, bytes: usize) -> bool {
        let cur_r = self.pending_requests.load(Ordering::Acquire);
        let cur_b = self.pending_bytes.load(Ordering::Acquire);
        if cur_r + reqs > MAX_PENDING_REQUESTS || cur_b + bytes > MAX_PENDING_BYTES {
            return false;
        }
        self.pending_requests.fetch_add(reqs, Ordering::AcqRel);
        self.pending_bytes.fetch_add(bytes, Ordering::AcqRel);
        true
    }

    fn release(&self, reqs: usize, bytes: usize) {
        self.pending_bytes.fetch_sub(bytes, Ordering::AcqRel);
        let prev = self.pending_requests.fetch_sub(reqs, Ordering::AcqRel);
        if prev == reqs {
            let _g = self.drain_lock.lock();
            self.drain_cv.notify_all();
        }
    }

    fn wait_all_done(&self) {
        let mut g = self.drain_lock.lock();
        while self.pending_requests.load(Ordering::Acquire) > 0 {
            self.drain_cv.wait(&mut g);
        }
    }
}

/// Non-blocking dependency node: NEVER parks a worker thread waiting for prerequisites!
/// Only once `remaining_deps` drops to 0 is the task spawned onto its target pool.
struct DagNode {
    done: AtomicBool,
    remaining_deps: AtomicUsize,
    dependents: Mutex<Vec<Arc<DagNode>>>,
    cancelled: Arc<AtomicBool>,
    cancel_id: Option<String>,
    pool_kind: PoolKind,
    req_count: usize,
    raw_bytes: usize,
    payload: Mutex<Option<Value>>,
}

impl DagNode {
    fn new(
        pool_kind: PoolKind,
        cancel_id: Option<String>,
        req_count: usize,
        raw_bytes: usize,
        payload: Value,
    ) -> Arc<Self> {
        Arc::new(Self {
            done: AtomicBool::new(false),
            remaining_deps: AtomicUsize::new(0),
            dependents: Mutex::new(Vec::new()),
            cancelled: Arc::new(AtomicBool::new(false)),
            cancel_id,
            pool_kind,
            req_count,
            raw_bytes,
            payload: Mutex::new(Some(payload)),
        })
    }

    fn is_done(&self) -> bool {
        self.done.load(Ordering::Acquire)
    }

    /// Attach `child` as dependent on `self`; returns true if dependency is active (child must wait).
    fn add_dependent(&self, child: &Arc<DagNode>) -> bool {
        if self.done.load(Ordering::Acquire) {
            return false;
        }
        let mut deps = self.dependents.lock();
        if self.done.load(Ordering::Acquire) {
            return false;
        }
        child.remaining_deps.fetch_add(1, Ordering::AcqRel);
        deps.push(Arc::clone(child));
        true
    }
}

fn spawn_ready_node(
    node: Arc<DagNode>,
    pools: Arc<Pools>,
    state: Arc<ServerState>,
    session_client: Arc<str>,
    stdout: Arc<Mutex<BufWriter<Box<dyn Write + Send>>>>,
    use_cl: Arc<AtomicBool>,
    counter: Arc<InFlightCounter>,
    cancel_map: Arc<Mutex<HashMap<String, Arc<DagNode>>>>,
) {
    let kind = node.pool_kind;
    let pools_cl = Arc::clone(&pools);
    pools.spawn(kind, move || {
        let payload = node.payload.lock().take();
        if let Some(mut parsed) = payload {
            let req_id_for_panic = parsed.get("id").cloned();
            let exec_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if node.cancelled.load(Ordering::Acquire) {
                    if let Some(id_val) = parsed.get("id") {
                        let is_tool_call = parsed.get("method").and_then(|v| v.as_str()) == Some("tools/call");
                        let resp = if is_tool_call {
                            json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "result": tool_err("[CANCELLED; not_applied] Request cancelled while queued before execution.".into(), "CANCELLED")
                            })
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "error": { "code": -32800, "message": "Request cancelled while queued." }
                            })
                        };
                        write_frame(&stdout, use_cl.load(Ordering::Relaxed), &resp);
                    }
                } else if let Some(arr) = parsed.as_array_mut() {
                    let responses: Vec<Value> = arr
                        .iter_mut()
                        .filter_map(|item| {
                            if item.get("id").is_some() {
                                if let Some(result) = check_tool_call_in_place(item) {
                                    return Some(json!({
                                        "jsonrpc": "2.0",
                                        "id": item.get("id").unwrap_or(&Value::Null),
                                        "result": result
                                    }));
                                }
                            }
                            handle_jsonrpc_for_client(&state, &session_client, item, Some(Arc::clone(&node.cancelled)))
                        })
                        .collect();
                    if !responses.is_empty() {
                        write_frame(&stdout, use_cl.load(Ordering::Relaxed), &Value::Array(responses));
                    }
                } else if let Some(resp) = handle_jsonrpc_for_client(&state, &session_client, &parsed, Some(Arc::clone(&node.cancelled))) {
                    write_frame(&stdout, use_cl.load(Ordering::Relaxed), &resp);
                }
            }));
            if exec_res.is_err() {
                incidents::record(effective_incident_client(&session_client), "INTERNAL", "unknown", "uncertain");
                if let Some(id_val) = req_id_for_panic {
                    write_frame(
                        &stdout,
                        use_cl.load(Ordering::Relaxed),
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "error": { "code": -32603, "message": "Internal error: worker panicked while handling request." }
                        }),
                    );
                }
            }
        }

        if let Some(ref cid) = node.cancel_id {
            let mut cm = cancel_map.lock();
            if cm.get(cid).map(|a| Arc::ptr_eq(a, &node)).unwrap_or(false) {
                cm.remove(cid);
            }
        }

        // Mark completed and wake any dependents whose last prerequisite just finished!
        let ready_children: Vec<Arc<DagNode>> = {
            let mut deps = node.dependents.lock();
            node.done.store(true, Ordering::Release);
            std::mem::take(&mut *deps)
        };
        counter.release(node.req_count, node.raw_bytes);

        for child in ready_children {
            if child.remaining_deps.fetch_sub(1, Ordering::AcqRel) == 1 {
                spawn_ready_node(
                    child,
                    Arc::clone(&pools_cl),
                    Arc::clone(&state),
                    Arc::clone(&session_client),
                    Arc::clone(&stdout),
                    Arc::clone(&use_cl),
                    Arc::clone(&counter),
                    Arc::clone(&cancel_map),
                );
            }
        }
    });
}

fn id_to_cancel_key(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

enum DispatchLane {
    ReadPaths(Vec<String>),
    ReadGlobal,
    WritePaths(Vec<String>),
    WriteGlobal,
}

fn classify_dispatch_lane(req: &Value, default_cwd: &Path) -> (DispatchLane, PoolKind) {
    let Some(obj) = req.as_object() else {
        return (DispatchLane::WriteGlobal, PoolKind::Interactive);
    };
    let method = obj.get("method").and_then(|v| v.as_str()).unwrap_or("");
    if method != "tools/call" {
        return (DispatchLane::WriteGlobal, PoolKind::Interactive);
    }
    let Some(params) = obj.get("params").and_then(|v| v.as_object()) else {
        return (DispatchLane::WriteGlobal, PoolKind::Interactive);
    };
    let tool = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let Some(canonical_tool) = canonical_tool_name(tool) else {
        return (DispatchLane::WriteGlobal, PoolKind::Interactive);
    };
    let args = params.get("arguments").unwrap_or_else(|| empty_json_object());
    let cwd = arg_str(args, "cwd")
        .map(|c| resolve_path(default_cwd, c))
        .unwrap_or_else(|| default_cwd.to_path_buf());
    let key_for = |raw: &str| normalize_path_key(&resolve_path(&cwd, raw));

    match canonical_tool {
        "read" => {
            if let Some(arr) = args.get("paths").and_then(|v| v.as_array()) {
                let mut keys: Vec<String> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(&key_for))
                    .collect();
                keys.sort();
                keys.dedup();
                if !keys.is_empty() {
                    return (DispatchLane::ReadPaths(keys), PoolKind::Interactive);
                }
            }
            if let Some(p) = arg_path(args) {
                return (DispatchLane::ReadPaths(vec![key_for(p)]), PoolKind::Interactive);
            }
            (DispatchLane::ReadGlobal, PoolKind::Interactive)
        }
        "check" => {
            if let Some(p) = arg_path(args) {
                (DispatchLane::ReadPaths(vec![key_for(p)]), PoolKind::Interactive)
            } else {
                (DispatchLane::ReadGlobal, PoolKind::Bulk)
            }
        }
        "grep" => (DispatchLane::ReadGlobal, PoolKind::Bulk),
        "write" | "edit" => {
            if let Some(p) = arg_path(args) {
                (DispatchLane::WritePaths(vec![key_for(p)]), PoolKind::Interactive)
            } else {
                (DispatchLane::WriteGlobal, PoolKind::Interactive)
            }
        }
        "patch" => {
            if let Some(patch_str) = args.get("patch").and_then(|v| v.as_str()) {
                if let Ok(ops) = parse_multi_file_patch(patch_str) {
                    let mut keys = Vec::new();
                    for op in ops {
                        match op {
                            PatchFileOp::Add { path, .. } | PatchFileOp::Delete { path } => {
                                keys.push(key_for(&path));
                            }
                            PatchFileOp::Update { path, move_to, .. } => {
                                keys.push(key_for(&path));
                                if let Some(m) = move_to {
                                    keys.push(key_for(&m));
                                }
                            }
                        }
                    }
                    keys.sort();
                    keys.dedup();
                    if !keys.is_empty() {
                        return (DispatchLane::WritePaths(keys), PoolKind::Interactive);
                    }
                }
            }
            (DispatchLane::WriteGlobal, PoolKind::Interactive)
        }
        "fix" => {
            let action = arg_str(args, "action").unwrap_or("");
            if (action == "normalize_eol" || action == "convert") && arg_path(args).is_some() {
                (DispatchLane::WritePaths(vec![key_for(arg_path(args).unwrap())]), PoolKind::Interactive)
            } else {
                (DispatchLane::WriteGlobal, PoolKind::Interactive)
            }
        }
        _ => (DispatchLane::WriteGlobal, PoolKind::Interactive),
    }
}

fn configured_worker_threads() -> usize {
    if let Ok(raw) = std::env::var("RAYON_NUM_THREADS") {
        if let Ok(n) = raw.trim().parse::<usize>() {
            if n > 0 {
                return n.clamp(1, 16);
            }
        }
    }
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16)
}

fn recovery_query(args: &[String]) -> std::io::Result<Value> {
    use enpin_core::store::{
        inspect_mutation_recovery, inspect_recovery, list_mutation_recovery_ids, list_recovery_ids,
        restore_mutation_recovery,
    };
    let invalid = || std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        "Usage: --recovery-list|--recovery-wal-list ABS_WORKSPACE | --recovery-inspect|--recovery-wal-inspect ABS_WORKSPACE ID | --recovery-wal-restore ABS_WORKSPACE ID [--force]",
    );
    let root = args.get(2).map(Path::new).filter(|p| p.is_absolute()).ok_or_else(invalid)?;
    match (args[1].as_str(), args.len()) {
        ("--recovery-list", 3) => Ok(json!({ "ids": list_recovery_ids(root)? })),
        ("--recovery-inspect", 4) => Ok(json!({ "id": args[3], "state": inspect_recovery(root, &args[3])? })),
        ("--recovery-wal-list", 3) => Ok(json!({ "ids": list_mutation_recovery_ids(root)? })),
        ("--recovery-wal-inspect", 4) => Ok(serde_json::to_value(inspect_mutation_recovery(root, &args[3])?)
            .map_err(|e| std::io::Error::other(e.to_string()))?),
        ("--recovery-wal-restore", 4) => {
            let res = restore_mutation_recovery(root, &args[3], false)
                .map_err(std::io::Error::other)?;
            serde_json::to_value(res).map_err(|e| std::io::Error::other(e.to_string()))
        }
        ("--recovery-wal-restore", 5) if args[4] == "--force" => {
            let res = restore_mutation_recovery(root, &args[3], true)
                .map_err(std::io::Error::other)?;
            serde_json::to_value(res).map_err(|e| std::io::Error::other(e.to_string()))
        }
        _ => Err(invalid()),
    }
}

pub(crate) fn serve_session<R: BufRead>(
    mut reader: R,
    writer: Box<dyn Write + Send>,
    state: Arc<ServerState>,
    pools: Arc<Pools>,
) {
    // 128 KiB keeps a standard 50 KiB read response (about 100 KiB of JSON) in a single stdout write.
    let stdout = Arc::new(Mutex::new(BufWriter::with_capacity(128 * 1024, writer)));
    let use_cl = Arc::new(AtomicBool::new(false));
    let counter = Arc::new(InFlightCounter::new());
    let cancel_map: Arc<Mutex<HashMap<String, Arc<DagNode>>>> = Arc::new(Mutex::new(HashMap::new()));

    let mut session_client: Arc<str> = Arc::from(state.client.as_str());
    let mut global_barrier: Option<Arc<DagNode>> = None;
    let mut path_last_write: HashMap<String, Arc<DagNode>> = HashMap::new();
    let mut path_active_reads: HashMap<String, Vec<Arc<DagNode>>> = HashMap::new();
    let mut all_active_reads: Vec<Arc<DagNode>> = Vec::new();
    let mut all_active_writes: Vec<Arc<DagNode>> = Vec::new();
    // Reused across frames; parsed straight from bytes so a request body is never copied into a String.
    let mut frame_buf: Vec<u8> = Vec::new();

    loop {
        let (raw_len, framed) = match read_next_frame_into(&mut reader, &mut frame_buf) {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(e) => {
                // Malformed framing is unrecoverable for the rest of the stream: report it instead of
                // silently dropping every later request, then close the session.
                incidents::record(effective_incident_client(&session_client), "MCP_PROTOCOL_ERROR", "unknown", "not_applied");
                write_frame(
                    &stdout,
                    use_cl.load(Ordering::Relaxed),
                    &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": e.to_string() } }),
                );
                break;
            }
        };
        if framed {
            use_cl.store(true, Ordering::Relaxed);
        }
        let mut parsed: Value = match serde_json::from_slice(&frame_buf[..raw_len]) {
            Ok(v) => v,
            Err(e) => {
                incidents::record(effective_incident_client(&session_client), "MCP_PROTOCOL_ERROR", "unknown", "not_applied");
                write_frame(
                    &stdout,
                    use_cl.load(Ordering::Relaxed),
                    &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("Parse error: {e}") } }),
                );
                continue;
            }
        };
        // Release an oversized frame buffer so one 32 MiB request is not retained for the whole session.
        if frame_buf.capacity() > 1024 * 1024 {
            frame_buf = Vec::new();
        }

        // Clean in-band session EOF sentinel from shared-daemon client proxies (Windows Named Pipes
        // lack half-close shutdown, so proxy writes this sentinel on client stdin EOF).
        if parsed.get("__enpin_eof__").and_then(|v| v.as_bool()) == Some(true) {
            break;
        }

        // Handle out-of-band `notifications/cancelled` immediately on the reader thread!
        if parsed.get("method").and_then(|v| v.as_str()) == Some("notifications/cancelled") {
            if let Some(req_id) = parsed.get("params").and_then(|p| p.get("requestId")) {
                if let Some(ckey) = id_to_cancel_key(req_id) {
                    if let Some(node) = cancel_map.lock().get(&ckey) {
                        node.cancelled.store(true, Ordering::Release);
                    }
                }
            }
            continue;
        }

        // Ignore all other JSON-RPC notifications inline (never stall the server with a WriteGlobal barrier).
        if parsed.get("method").and_then(|v| v.as_str()).is_some_and(|m| m.starts_with("notifications/")) {
            continue;
        }

        // Reject empty JSON-RPC batches per JSON-RPC 2.0 (matching Node server.ts).
        if parsed.as_array().is_some_and(|a| a.is_empty()) {
            write_frame(
                &stdout,
                use_cl.load(Ordering::Relaxed),
                &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "Invalid Request: empty batch." } }),
            );
            continue;
        }

        // Reject duplicate active request IDs before any lane, including the inline fast-metadata path,
        // without breaking the original owner's cancellation key.
        let cancel_key = parsed.get("id").and_then(id_to_cancel_key);
        if let Some(ref ckey) = cancel_key {
            if cancel_map.lock().contains_key(ckey) {
                write_frame(
                    &stdout,
                    use_cl.load(Ordering::Relaxed),
                    &json!({
                        "jsonrpc": "2.0",
                        "id": parsed.get("id").cloned().unwrap_or(Value::Null),
                        "error": { "code": -32600, "message": "Duplicate active request id." }
                    }),
                );
                continue;
            }
        }

        // Fast metadata methods run inline on the reader thread (never cancelled, zero pool handoff latency).
        let is_fast_meta = parsed
            .get("method")
            .and_then(|v| v.as_str())
            .map(|m| matches!(m, "initialize" | "ping" | "tools/list" | "resources/list" | "resources/templates/list" | "prompts/list"))
            .unwrap_or(false);

        if is_fast_meta {
            if parsed.get("method").and_then(|v| v.as_str()) == Some("initialize") {
                let client_info_name = parsed
                    .get("params")
                    .and_then(|p| p.get("clientInfo"))
                    .and_then(|c| c.get("name"))
                    .and_then(|v| v.as_str());
                session_client = Arc::from(resolve_session_client(&state.client, client_info_name));
            }
            if let Some(resp) = handle_jsonrpc_for_client(&state, &session_client, &parsed, None) {
                write_frame(&stdout, use_cl.load(Ordering::Relaxed), &resp);
            }
            continue;
        }

        // Fire-and-forget non-array notifications (no `id`) never execute tools or send replies.
        if parsed.is_object() && parsed.get("id").is_none() {
            continue;
        }

        // Schema-validate tool calls before they can occupy a queue, a lock, or touch a byte.
        if !parsed.is_array() {
            if let Some(result) = check_tool_call_in_place(&mut parsed) {
                write_frame(
                    &stdout,
                    use_cl.load(Ordering::Relaxed),
                    &json!({ "jsonrpc": "2.0", "id": parsed.get("id").unwrap_or(&Value::Null), "result": result }),
                );
                continue;
            }
        }

        // Enforce strict admission control (64 members / 32 MiB raw queued bytes); 0 responses for overloaded notifications.
        let req_count = parsed.as_array().map(|a| a.len().max(1)).unwrap_or(1);
        if !counter.try_admit(req_count, raw_len) {
            if let Some(arr) = parsed.as_array() {
                let errs: Vec<Value> = arr
                    .iter()
                    .filter_map(|item| {
                        let id = item.get("id")?;
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": "Server overloaded: too many pending requests or bytes." }
                        }))
                    })
                    .collect();
                if !errs.is_empty() {
                    write_frame(&stdout, use_cl.load(Ordering::Relaxed), &Value::Array(errs));
                }
            } else if let Some(id) = parsed.get("id") {
                write_frame(
                    &stdout,
                    use_cl.load(Ordering::Relaxed),
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32000, "message": "Server overloaded: too many pending requests or bytes." }
                    }),
                );
            }
            continue;
        }

        // Periodically prune completed DAG nodes so long-running servers stay strictly O(active) memory.
        if all_active_reads.len() > 64 {
            all_active_reads.retain(|s| !s.is_done());
        }
        if all_active_writes.len() > 64 {
            all_active_writes.retain(|s| !s.is_done());
        }
        if path_last_write.len() > 256 {
            path_last_write.retain(|_, v| !v.is_done());
        }
        if path_active_reads.len() > 256 {
            path_active_reads.retain(|_, list| {
                list.retain(|n| !n.is_done());
                !list.is_empty()
            });
        }

        let (lane, pool_kind) = classify_dispatch_lane(&parsed, &state.default_cwd);
        let node = DagNode::new(pool_kind, cancel_key.clone(), req_count, raw_len, parsed);
        if let Some(ckey) = cancel_key {
            cancel_map.lock().insert(ckey, Arc::clone(&node));
        }

        // Hold one synthetic dependency while wiring edges so `node` cannot be spawned twice mid-wiring!
        node.remaining_deps.store(1, Ordering::Release);

        if let Some(ref gb) = global_barrier {
            gb.add_dependent(&node);
        }

        match lane {
            DispatchLane::ReadPaths(keys) => {
                for k in &keys {
                    if let Some(w) = path_last_write.get(k) {
                        w.add_dependent(&node);
                    }
                    let list = path_active_reads.entry(k.clone()).or_default();
                    if list.len() >= 64 {
                        list.retain(|n| !n.is_done());
                    }
                    list.push(Arc::clone(&node));
                }
                all_active_reads.push(Arc::clone(&node));
            }
            DispatchLane::ReadGlobal => {
                for w in &all_active_writes {
                    w.add_dependent(&node);
                }
                all_active_reads.push(Arc::clone(&node));
            }
            DispatchLane::WritePaths(keys) => {
                for k in &keys {
                    if let Some(w) = path_last_write.get(k) {
                        w.add_dependent(&node);
                    }
                    if let Some(rs) = path_active_reads.remove(k) {
                        for r in rs {
                            r.add_dependent(&node);
                        }
                    }
                    path_last_write.insert(k.clone(), Arc::clone(&node));
                }
                all_active_writes.push(Arc::clone(&node));
            }
            DispatchLane::WriteGlobal => {
                for r in all_active_reads.drain(..) {
                    r.add_dependent(&node);
                }
                for w in all_active_writes.drain(..) {
                    w.add_dependent(&node);
                }
                path_active_reads.clear();
                path_last_write.clear();
                global_barrier = Some(Arc::clone(&node));
            }
        }

        // Release synthetic dependency; if all real prerequisites already finished, spawn immediately!
        if node.remaining_deps.fetch_sub(1, Ordering::AcqRel) == 1 {
            spawn_ready_node(
                node,
                Arc::clone(&pools),
                Arc::clone(&state),
                Arc::clone(&session_client),
                Arc::clone(&stdout),
                Arc::clone(&use_cl),
                Arc::clone(&counter),
                Arc::clone(&cancel_map),
            );
        }
    }

    // Drain all in-flight tasks cleanly before closing this session on input EOF.
    counter.wait_all_done();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|arg| arg.starts_with("--recovery-")) {
        match recovery_query(&args) {
            Ok(result) => println!("{result}"),
            Err(err) => {
                eprintln!("Recovery inspection failed: {err}");
                std::process::exit(2);
            }
        }
        return;
    }
    let mut daemon_endpoint_override: Option<String> = None;
    {
        let mut j = 1;
        while j < args.len() {
            if args[j] == "--daemon-endpoint" && j + 1 < args.len() {
                daemon_endpoint_override = Some(args[j + 1].clone());
                j += 2;
            } else {
                j += 1;
            }
        }
    }
    if args.get(1).map(|s| s.as_str()) == Some("--daemon") {
        let total_threads = configured_worker_threads();
        if let Err(err) = daemon::run_daemon_server(total_threads, daemon_endpoint_override.as_deref()) {
            eprintln!("Daemon failed: {err}");
            std::process::exit(2);
        }
        return;
    }
    if args.get(1).map(|s| s.as_str()) == Some("--daemon-status") {
        match daemon::control_daemon("status", daemon_endpoint_override.as_deref()) {
            Ok(val) => println!("{val}"),
            Err(err) => {
                println!("{}", json!({ "ok": false, "running": false, "endpoint": daemon::daemon_endpoint(daemon_endpoint_override.as_deref()), "error": err.to_string() }));
                std::process::exit(1);
            }
        }
        return;
    }
    if args.get(1).map(|s| s.as_str()) == Some("--daemon-stop") {
        match daemon::control_daemon("stop", daemon_endpoint_override.as_deref()) {
            Ok(val) => println!("{val}"),
            Err(err) => {
                println!("{}", json!({ "ok": false, "error": err.to_string() }));
                std::process::exit(1);
            }
        }
        return;
    }

    let mut cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut store = CharsetStore::new();
    let mut default_hashlines = false;
    let mut client = String::new();
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum SharedMode {
        Disabled,
        AttachOnly,
        Enabled,
    }
    let mut shared_mode = match std::env::var("ENPIN_SHARED_DAEMON")
        .or_else(|_| std::env::var("PI_CHARSET_SHARED_DAEMON"))
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("1" | "true" | "yes" | "on") => SharedMode::Enabled,
        Some("auto") => SharedMode::AttachOnly,
        _ => SharedMode::Disabled,
    };

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--version" | "-v" => {
                println!("enpin-mcp {SERVER_VERSION} (rust-native)");
                return;
            }
            "--shared" => {
                shared_mode = SharedMode::Enabled;
                i += 1;
            }
            "--standalone" => {
                shared_mode = SharedMode::Disabled;
                i += 1;
            }
            "--daemon-endpoint" if i + 1 < args.len() => {
                i += 2;
            }
            "--cwd" if i + 1 < args.len() => {
                cwd = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--encoding" if i + 1 < args.len() => {
                if let Ok(norm) = normalize_encoding(&args[i + 1]) {
                    store.default_encoding = Some(norm.to_string());
                }
                i += 2;
            }
            "--eol" if i + 1 < args.len() => {
                store.default_eol = match args[i + 1].to_ascii_uppercase().as_str() {
                    "CRLF" => Some(LineEndingKind::CRLF),
                    "LF" => Some(LineEndingKind::LF),
                    _ => None,
                };
                i += 2;
            }
            "--prefer-legacy" => {
                store.prefer_legacy_over_utf8 = true;
                i += 1;
            }
            "--hashlines" => {
                default_hashlines = true;
                i += 1;
            }
            "--client" if i + 1 < args.len() => {
                client = args[i + 1].trim().to_string();
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }

    if shared_mode != SharedMode::Disabled {
        let hs = daemon::SessionHandshake {
            cwd: cwd.to_string_lossy().into_owned(),
            client: client.clone(),
            default_hashlines,
            default_encoding: store.default_encoding.clone(),
            default_eol: store.default_eol.map(|e| e.as_str().to_string()),
            prefer_legacy_over_utf8: store.prefer_legacy_over_utf8,
        };
        if daemon::run_shared_client_proxy(
            &hs,
            daemon_endpoint_override.as_deref(),
            shared_mode == SharedMode::Enabled,
        )
        .is_ok()
        {
            return;
        }
        // Fail open transparently to standalone in-process execution if local daemon IPC is unavailable.
    }

    let total_threads = configured_worker_threads();
    let bulk_threads = if total_threads <= 1 { 1 } else { (total_threads - (total_threads / 2).max(1)).max(1) };
    let pools = Arc::new(Pools::new(total_threads));

    let search = Arc::new(SearchEngine::new(64 * 1024 * 1024, bulk_threads));
    let warm_store = store.fork_session(store.default_encoding.clone(), store.default_eol);
    search.enable_warm_prefetch(Arc::new(move |path| {
        let _ = warm_store.warm_refresh_if_cached(path);
    }));

    let state = Arc::new(ServerState {
        default_cwd: cwd,
        store,
        search,
        default_hashlines,
        client,
    });
    let stdin = io::stdin();
    let reader = BufReader::new(stdin.lock());
    serve_session(reader, Box::new(io::stdout()), state, pools);
}


#[cfg(test)]
mod auto_fix_eol_receipt_tests {
    use super::*;
    use enpin_core::store::{AutoFixEolError, AutoFixEolOutcome, EolFixedFile};

    #[test]
    fn uncertain_first_write_does_not_claim_applied_false_or_invent_a_batch() {
        let error = AutoFixEolError {
            message: "[WRITE_VERIFY_FAILED; uncertain] test error".into(),
            completed: AutoFixEolOutcome { files: Vec::new(), batch_id: None },
            failed_path: Some("a.c".into()),
            failed_operation_may_have_mutated: true,
        };
        let result = auto_fix_eol_tool_error(error, false);
        let reply = &result["structuredContent"];
        assert_eq!(reply["outcome"], "uncertain");
        assert_eq!(reply["completedCount"], 0);
        assert!(reply.get("batchId").is_none() && reply.get("applied").is_none());
        assert_eq!(reply["failedPath"], "a.c");
        assert_eq!(reply["retryable"], false);
    }

    #[test]
    fn verified_prefix_has_recoverable_batch_and_original_cause() {
        let error = AutoFixEolError {
            message: "[UNMAPPABLE; not_applied] test error".into(),
            completed: AutoFixEolOutcome {
                files: vec![EolFixedFile { path: "a.c".into(), eol: "CRLF".into() }],
                batch_id: Some(7),
            },
            failed_path: Some("z.c".into()),
            failed_operation_may_have_mutated: false,
        };
        let result = auto_fix_eol_tool_error(error, false);
        let reply = &result["structuredContent"];
        assert_eq!(result["isError"], true);
        assert_eq!(reply["code"], "UNMAPPABLE");
        assert_eq!(reply["outcome"], "uncertain");
        assert_eq!(reply["applied"], true);
        assert_eq!(reply["verified"], false);
        assert_eq!(reply["committed"], false);
        assert_eq!(reply["completedPaths"], json!(["a.c"]));
        assert_eq!(reply["failedPath"], "z.c");
        assert_eq!(reply["undoTarget"], "batch:7");
    }
}


#[cfg(test)]
mod patch_receipt_tests {
    use super::*;
    use enpin_core::edit::PatchCommitReceipt;

    #[test]
    fn shapes_confirmed_prefix_without_claiming_full_batch() {
        let error = std::env::var("REPLAY_BASELINE_CORE_ERROR").unwrap_or_else(|_| {
            "[PARTIAL_COMMIT; uncertain] Partial commit (1 completed: M a.c; undo via batch b1): [WRITE_FAILED; not_applied] isolated ordinary second-step fault".into()
        });
        let result = patch_tool_err(ApplyPatchError { message: error.clone(), receipt: Some(PatchCommitReceipt {
            completed_labels: vec!["M a.c".into()], failed_operation_verified_change: None,
            batch_id: Some(1), failed_operation_may_have_mutated: false,
        }) });
        println!("FIXED_MCP_RESPONSE={result}");
        let details = &result["structuredContent"];
        assert_eq!(details["applied"], true);
        assert_eq!(details["completedCount"], 1);
        assert_eq!(details["completedOperations"], json!(["M a.c"]));
        assert_eq!(details["batchId"], 1);
        assert_eq!(details["undoTarget"], "batch:1");
        assert_eq!(details["verified"], false);
        assert_eq!(details["committed"], false);
        assert_eq!(details["code"], "PARTIAL_COMMIT");
        assert_eq!(details["outcome"], "uncertain");
        assert_eq!(details["retryable"], false);
        assert_eq!(details["message"], error);
    }

    #[test]
    fn destination_only_has_undo_without_claiming_a_completed_move() {
        let result = patch_tool_err(ApplyPatchError {
            message: "[PARTIAL_COMMIT; uncertain] fixture move failure".into(),
            receipt: Some(PatchCommitReceipt {
                completed_labels: vec![], failed_operation_verified_change: Some("A to.c".into()),
                batch_id: Some(3), failed_operation_may_have_mutated: true,
            }),
        });
        let details = &result["structuredContent"];
        assert_eq!(details["applied"], true);
        assert_eq!(details["completedCount"], 0);
        assert_eq!(details["completedOperations"], json!([]));
        assert_eq!(details["failedOperationVerifiedChanges"], json!(["A to.c"]));
        assert_eq!(details["undoTarget"], "batch:3");
    }

    #[test]
    fn preserves_preflight_and_omits_applied_on_unknown_without_verified_changes() {
        let msg = "[NO_MATCH; not_applied] before mutation";
        assert_eq!(patch_tool_err(ApplyPatchError { message: msg.into(), receipt: None }), tool_err(msg.into(), "PATCH_FAILED"));
        let result = patch_tool_err(ApplyPatchError {
            message: "[WRITE_VERIFY_FAILED; uncertain] fixture".into(),
            receipt: Some(PatchCommitReceipt {
                completed_labels: vec![], failed_operation_verified_change: None,
                batch_id: None, failed_operation_may_have_mutated: true,
            }),
        });
        let details = &result["structuredContent"];
        assert_eq!(details["completedCount"], 0);
        assert_eq!(details["outcome"], "uncertain");
        assert_eq!(details["failedOperationMayHaveMutated"], true);
        assert!(details.get("applied").is_none() && details.get("batchId").is_none());
    }
}


#[cfg(test)]
mod reverse_undo_receipt_tests {
    use super::*;
    use enpin_core::store::{UndoError, UndoFailureReceipt, UndoOutcomeItem};

    fn make_receipt(prefix: bool) -> UndoFailureReceipt {
        let completed = prefix.then(|| UndoOutcomeItem {
            id: 2, op: "apply_patch".into(), action: "restored".into(), path: "b.c".into(),
        }).into_iter().collect();
        UndoFailureReceipt {
            completed, failed_path: PathBuf::from("a.c"), failed_item_id: 1,
            failed_operation_may_have_mutated: !prefix,
            remaining_ids: vec![1], remaining_selector: Some("#1".into()),
            touched_paths: vec![PathBuf::from(if prefix { "b.c" } else { "a.c" })],
        }
    }

    #[test]
    fn verified_reverse_prefix_serializes_but_does_not_instruct_a_retry() {
        let error = std::env::var("REPLAY_BASELINE_UNDO_CORE_ERROR").unwrap_or_else(|_| {
            "[ROLLBACK_FAILED; uncertain] Partial undo (1 completed): [WRITE_FAILED; not_applied] isolated stop before second undo step".into()
        });
        let out = undo_tool_error(UndoError { message: error.clone(), receipt: Some(make_receipt(true)) });
        println!("FIXED_UNDO_MCP_RESPONSE={out}");
        let row = &out["structuredContent"];
        assert_eq!(row["message"], error);
        assert_eq!(row["code"], "ROLLBACK_FAILED");
        assert_eq!(row["outcome"], "uncertain");
        assert_eq!(row["applied"], true);
        assert_eq!(row["verified"], false);
        assert_eq!(row["committed"], false);
        assert_eq!(row["retryable"], false);
        assert_eq!(row["completedCount"], 1);
        assert_eq!(row["completedItems"][0]["id"], 2);
        assert_eq!(row["failedUndoId"], 1);
        assert_eq!(row["failedOperationMayHaveMutated"], false);
        assert_eq!(row["remainingUndoTarget"], "#1");
    }

    #[test]
    fn preserves_preflight_and_uncertain_first_effect_never_claims_applied() {
        let no_effect = "[CONFLICT; not_applied] test error";
        assert_eq!(undo_tool_error(UndoError { message: no_effect.into(), receipt: None }), tool_err(no_effect.into(), "UNDO_FAILED"));
        let out = undo_tool_error(UndoError {
            message: "[ROLLBACK_FAILED; uncertain] test read-back failure".into(),
            receipt: Some(make_receipt(false)),
        });
        let row = &out["structuredContent"];
        assert_eq!(row["outcome"], "uncertain");
        assert!(row.get("applied").is_none());
        assert_eq!(row["completedCount"], 0);
        assert_eq!(row["failedOperationMayHaveMutated"], true);
        assert_eq!(row["retryable"], false);
    }
}


#[cfg(test)]
mod tool_name_compat_tests {
    use super::*;
    use enpin_core::encoding::encode_strict;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    struct TempWorkspace {
        root: PathBuf,
    }

    impl TempWorkspace {
        fn new(prefix: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, AtomicOrdering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "enpin-mcp-test-{prefix}-{}-{n}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).expect("create temp workspace");
            Self { root }
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn make_state(root: &Path) -> Arc<ServerState> {
        Arc::new(ServerState {
            default_cwd: root.to_path_buf(),
            store: CharsetStore::new(),
            search: Arc::new(SearchEngine::new(8 * 1024 * 1024, 1)),
            default_hashlines: false,
            client: "generic".to_string(),
        })
    }

    #[test]
    fn tools_list_exposes_only_seven_short_names_with_clean_descriptions() {
        let ws = TempWorkspace::new("list");
        let state = make_state(&ws.root);
        let req = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
        let resp = handle_jsonrpc(&state, &req, None).expect("tools/list response");
        let tools = resp["result"]["tools"].as_array().expect("tools array");
        let names: Vec<&str> = tools
            .iter()
            .map(|t| t["name"].as_str().expect("tool name"))
            .collect();
        assert_eq!(
            names,
            vec!["read", "write", "edit", "patch", "grep", "check", "fix"]
        );
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            assert!(!name.starts_with("enpin_") && !name.starts_with("charset_"));
            let desc = tool["description"].as_str().unwrap_or("");
            assert!(
                !desc.contains("enpin_") && !desc.contains("charset_"),
                "description for {name} still mentions legacy name: {desc}"
            );
        }
    }

    #[test]
    fn tools_call_normalizes_short_enpin_and_charset_names_and_rejects_unknown() {
        let ws = TempWorkspace::new("aliases");
        let state = make_state(&ws.root);

        let groups: [(&str, [&str; 3], Value); 7] = [
            ("read", ["read", "enpin_read", "charset_read"], json!({ "path": "a.txt" })),
            ("write", ["write", "enpin_write", "charset_write"], json!({ "path": "a.txt", "content": "hi" })),
            (
                "edit",
                ["edit", "enpin_edit", "charset_edit"],
                json!({ "path": "a.txt", "edits": { "oldText": "a", "newText": "b" } }),
            ),
            ("patch", ["patch", "enpin_apply_patch", "charset_apply_patch"], json!({ "patch": "*** Begin Patch\n*** End Patch" })),
            ("grep", ["grep", "enpin_grep", "charset_grep"], json!({ "pattern": "hi" })),
            ("check", ["check", "enpin_check", "charset_check"], json!({ "path": "a.txt" })),
            ("fix", ["fix", "enpin_fix", "charset_fix"], json!({ "action": "auto_fix_eol", "dryRun": true })),
        ];

        for (expected_canonical, aliases, sample_args) in groups {
            for alias in aliases {
                let mut req = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": { "name": alias, "arguments": sample_args }
                });
                assert!(
                    check_tool_call_in_place(&mut req).is_none(),
                    "valid call should pass schema check for {alias}"
                );
                assert_eq!(req["params"]["name"], expected_canonical);
                if expected_canonical == "edit" {
                    assert!(req["params"]["arguments"]["edits"].is_array());
                }

                let raw_req = json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": { "name": alias, "arguments": sample_args }
                });
                let (lane, pool) = classify_dispatch_lane(&raw_req, &ws.root);
                match expected_canonical {
                    "read" | "check" => {
                        assert!(matches!(lane, DispatchLane::ReadPaths(_)));
                        assert!(pool == PoolKind::Interactive);
                    }
                    "grep" => {
                        assert!(matches!(lane, DispatchLane::ReadGlobal));
                        assert!(pool == PoolKind::Bulk);
                    }
                    "write" | "edit" | "patch" => {
                        assert!(pool == PoolKind::Interactive);
                        assert!(matches!(lane, DispatchLane::WritePaths(_) | DispatchLane::WriteGlobal));
                    }
                    "fix" => {
                        assert!(pool == PoolKind::Interactive);
                        assert!(matches!(lane, DispatchLane::WriteGlobal));
                    }
                    _ => unreachable!(),
                }
            }
        }

        // Invalid arguments for legacy names are still rejected by schema validation.
        let mut bad_patch = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "charset_apply_patch", "arguments": {} }
        });
        let err = check_tool_call_in_place(&mut bad_patch).expect("missing patch rejected");
        assert_eq!(err["isError"], true);
        assert_eq!(err["structuredContent"]["code"], "INVALID_INPUT");

        // Unknown names (including unshipped combinations) remain rejected.
        for unknown in ["enpin_patch", "charset_patch", "unknown_tool"] {
            let mut req = json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": unknown, "arguments": {} }
            });
            assert!(check_tool_call_in_place(&mut req).is_none());
            let resp = handle_jsonrpc(&state, &req, None).expect("unknown tool response");
            assert_eq!(resp["result"]["isError"], true);
            assert_eq!(resp["result"]["structuredContent"]["code"], "INVALID_INPUT");
            assert!(resp["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(&format!("Unknown tool: {unknown}")));
        }
    }

    #[test]
    fn incident_operation_keeps_diagnostic_contract_unchanged() {
        for (input, expected) in [
            ("read", "read"),
            ("enpin_read", "read"),
            ("charset_read", "read"),
            ("write", "write"),
            ("enpin_write", "write"),
            ("charset_write", "write"),
            ("edit", "edit"),
            ("enpin_edit", "edit"),
            ("charset_edit", "edit"),
            ("patch", "apply_patch"),
            ("enpin_apply_patch", "apply_patch"),
            ("charset_apply_patch", "apply_patch"),
            ("grep", "grep"),
            ("enpin_grep", "grep"),
            ("charset_grep", "grep"),
            ("check", "check"),
            ("enpin_check", "check"),
            ("charset_check", "check"),
            ("fix", "fix"),
            ("enpin_fix", "fix"),
            ("charset_fix", "fix"),
            ("enpin_patch", "unknown"),
            ("bogus", "unknown"),
        ] {
            assert_eq!(incident_operation(input), expected, "for {input}");
        }
    }

    #[test]
    fn all_tools_execute_across_aliases_with_protections_and_structured_output() {
        let ws = TempWorkspace::new("e2e");
        let gbk_path = ws.root.join("gbk.c");
        let gbk_bytes = encode_strict("// 中文注释\r\nint value = 1;\r\n", "GBK", false).unwrap();
        fs::write(&gbk_path, &gbk_bytes).unwrap();

        let state = make_state(&ws.root);

        // 1. read via short name, enpin_read, charset_read
        let read_res = handle_tool_call(&state, "read", &json!({ "path": "gbk.c" }), None);
        assert_ne!(read_res["isError"], true);
        let ver = read_res["structuredContent"]["version"].as_str().unwrap().to_string();
        assert_eq!(read_res["structuredContent"]["encoding"], "GBK");
        assert_eq!(read_res["structuredContent"]["eol"], "CRLF");
        assert_eq!(read_res["structuredContent"]["readReceipt"]["version"], ver);

        for alias in ["enpin_read", "charset_read"] {
            let res = handle_tool_call(&state, alias, &json!({ "path": "gbk.c" }), None);
            assert_eq!(res["structuredContent"]["version"], ver);
            assert_eq!(res["structuredContent"]["encoding"], "GBK");
        }

        // 2. write protection: stale expectedVersion fails, matching succeeds
        let stale_write = handle_tool_call(
            &state,
            "write",
            &json!({
                "path": "gbk.c",
                "content": "// 中文注释\nint value = 2;\n",
                "expectedVersion": "0000000000000000000000000000000000000000"
            }),
            None,
        );
        assert_eq!(stale_write["isError"], true);
        assert_eq!(stale_write["structuredContent"]["code"], "STALE_VERSION");

        let unmappable_write = handle_tool_call(
            &state,
            "enpin_write",
            &json!({
                "path": "gbk.c",
                "content": "// café 🚀\nint value = 2;\n",
                "expectedVersion": ver
            }),
            None,
        );
        assert_eq!(unmappable_write["isError"], true);
        assert_eq!(unmappable_write["structuredContent"]["code"], "UNMAPPABLE");

        // 3. edit via short name preserves GBK + CRLF and returns structured output
        let edit_res = handle_tool_call(
            &state,
            "edit",
            &json!({
                "path": "gbk.c",
                "edits": [{ "oldText": "int value = 1;", "newText": "int value = 2;" }],
                "expectedVersion": ver
            }),
            None,
        );
        assert_ne!(edit_res["isError"], true);
        assert_eq!(edit_res["structuredContent"]["encoding"], "GBK");
        assert_eq!(edit_res["structuredContent"]["eol"], "CRLF");
        assert!(edit_res["structuredContent"]["bytesOnDisk"].as_u64().unwrap() > 0);
        let ver_after_edit = edit_res["structuredContent"]["version"].as_str().unwrap().to_string();

        // 4. patch via short name, enpin_apply_patch, and charset_apply_patch
        let patch_body = "*** Begin Patch\n*** Update File: gbk.c\n@@\n-int value = 2;\n+int value = 3;\n*** End Patch";
        let patch_res = handle_tool_call(
            &state,
            "patch",
            &json!({
                "patch": patch_body,
                "expectedVersions": { "gbk.c": ver_after_edit }
            }),
            None,
        );
        assert_ne!(patch_res["isError"], true);
        assert_eq!(patch_res["structuredContent"]["files"][0]["path"], "gbk.c");
        assert!(patch_res["structuredContent"].get("batch_id").is_some());
        assert!(patch_res["structuredContent"]["summary"].is_string());

        let reread = handle_tool_call(&state, "read", &json!({ "path": "gbk.c" }), None);
        let ver_after_patch = reread["structuredContent"]["version"].as_str().unwrap().to_string();

        let legacy_patch = "*** Begin Patch\n*** Update File: gbk.c\n@@\n-int value = 3;\n+int value = 4;\n*** End Patch";
        let legacy_patch_res = handle_tool_call(
            &state,
            "enpin_apply_patch",
            &json!({
                "patch": legacy_patch,
                "expectedVersions": { "gbk.c": ver_after_patch }
            }),
            None,
        );
        assert_ne!(legacy_patch_res["isError"], true);

        let reread2 = handle_tool_call(&state, "read", &json!({ "path": "gbk.c" }), None);
        let ver_after_legacy_patch = reread2["structuredContent"]["version"].as_str().unwrap().to_string();

        let charset_patch = "*** Begin Patch\n*** Update File: gbk.c\n@@\n-int value = 4;\n+int value = 5;\n*** End Patch";
        let charset_patch_res = handle_tool_call(
            &state,
            "charset_apply_patch",
            &json!({
                "patch": charset_patch,
                "expectedVersions": { "gbk.c": ver_after_legacy_patch }
            }),
            None,
        );
        assert_ne!(charset_patch_res["isError"], true);

        // 5. grep finds GBK Chinese text
        for alias in ["grep", "enpin_grep", "charset_grep"] {
            let grep_res = handle_tool_call(&state, alias, &json!({ "pattern": "中文注释" }), None);
            assert_ne!(grep_res["isError"], true);
            assert_eq!(grep_res["structuredContent"]["matchCount"], 1);
        }

        // 6. check file & workspace
        let check_res = handle_tool_call(&state, "check", &json!({ "path": "gbk.c" }), None);
        assert_eq!(check_res["structuredContent"]["encoding"], "GBK");
        assert_eq!(check_res["structuredContent"]["engine"], "rust-native");
        assert_eq!(check_res["structuredContent"]["serverVersion"], SERVER_VERSION);

        let ws_check = handle_tool_call(&state, "charset_check", &json!({}), None);
        assert_eq!(ws_check["structuredContent"]["ok"], true);
        assert_eq!(ws_check["structuredContent"]["engine"], "rust-native");

        // 7. fix (normalize_eol & undo)
        let norm_res = handle_tool_call(
            &state,
            "fix",
            &json!({ "action": "normalize_eol", "path": "gbk.c", "to": "LF" }),
            None,
        );
        assert_eq!(norm_res["structuredContent"]["ok"], true);
        assert_eq!(norm_res["structuredContent"]["changed"], true);

        let undo_res = handle_tool_call(&state, "enpin_fix", &json!({ "action": "undo", "path": "gbk.c" }), None);
        assert_eq!(undo_res["structuredContent"]["ok"], true);
    }

    #[test]
    fn returned_hints_prefer_short_names_without_mutating_file_content() {
        let ws = TempWorkspace::new("hints");
        let mixed_path = ws.root.join("mixed.txt");
        fs::write(&mixed_path, b"first\r\nsecond\n").unwrap();

        let literal_path = ws.root.join("literals.txt");
        let literal_content = "Keep literal references: . Use outline=true or enpin_grep to locate it.] and ; use enpin_apply_patch. and Normalize via enpin_fix(action='normalize_eol') first.\n";
        fs::write(&literal_path, literal_content).unwrap();

        let state = make_state(&ws.root);

        // Mixed-EOL read note recommends fix(action='normalize_eol')
        let mixed_read = handle_tool_call(&state, "read", &json!({ "path": "mixed.txt" }), None);
        let read_text = mixed_read["content"][0]["text"].as_str().unwrap();
        assert!(read_text.contains("fix(action='normalize_eol')"), "got: {read_text}");
        assert!(!read_text.contains("enpin_fix"), "got: {read_text}");

        // Mixed-EOL write refusal recommends fix(action='normalize_eol')
        let ver = mixed_read["structuredContent"]["version"].as_str().unwrap();
        let mixed_write = handle_tool_call(
            &state,
            "write",
            &json!({ "path": "mixed.txt", "content": "x\n", "expectedVersion": ver }),
            None,
        );
        assert_eq!(mixed_write["isError"], true);
        let err_text = mixed_write["content"][0]["text"].as_str().unwrap();
        assert!(err_text.contains("fix(action='normalize_eol')"), "got: {err_text}");
        assert!(!err_text.contains("enpin_fix"), "got: {err_text}");
        assert_eq!(mixed_write["structuredContent"]["message"], err_text);

        // Single-file edit structural patch error recommends patch
        let lit_read = handle_tool_call(&state, "read", &json!({ "path": "literals.txt" }), None);
        let lit_ver = lit_read["structuredContent"]["version"].as_str().unwrap();
        let bad_edit = handle_tool_call(
            &state,
            "edit",
            &json!({
                "path": "literals.txt",
                "patch": "*** Begin Patch\n*** Update File: literals.txt\n*** Move to: moved.txt\n@@\n-a\n+b\n*** End Patch",
                "expectedVersion": lit_ver
            }),
            None,
        );
        assert_eq!(bad_edit["isError"], true);
        let bad_edit_text = bad_edit["content"][0]["text"].as_str().unwrap();
        assert!(bad_edit_text.contains("; use patch."), "got: {bad_edit_text}");
        assert!(!bad_edit_text.contains("enpin_apply_patch"), "got: {bad_edit_text}");

        // Missing symbol hint recommends grep
        let missing_sym = handle_tool_call(
            &state,
            "read",
            &json!({ "path": "literals.txt", "symbol": "no_such_symbol" }),
            None,
        );
        let sym_text = missing_sym["content"][0]["text"].as_str().unwrap();
        assert!(sym_text.contains("Use outline=true or grep to locate it."), "got: {sym_text}");
        assert!(!sym_text.contains("enpin_grep"), "got: {sym_text}");

        // Reading actual file contents preserves literal enpin_* strings verbatim
        let lit_text = lit_read["content"][0]["text"].as_str().unwrap();
        assert!(lit_text.contains(literal_content.trim_end()), "got: {lit_text}");
    }

    #[test]
    fn serve_session_handles_tools_list_and_legacy_and_short_calls() {
        let ws = TempWorkspace::new("session");
        fs::write(ws.root.join("note.txt"), "hello\n").unwrap();

        let state = make_state(&ws.root);
        let pools = Arc::new(Pools::new(2));

        let input = [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}).to_string(),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}).to_string(),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"charset_read","arguments":{"path":"note.txt"}}}).to_string(),
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"enpin_apply_patch","arguments":{"patch":"*** Begin Patch\n*** Update File: note.txt\n@@\n-hello\n+world\n*** End Patch"}}}).to_string(),
            json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"patch","arguments":{"patch":"*** Begin Patch\n*** Update File: note.txt\n@@\n-world\n+final\n*** End Patch"}}}).to_string(),
            json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"enpin_fix","arguments":{"action":"bogus"}}}).to_string(),
        ]
        .join("\n")
            + "\n";

        let out_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        struct SharedVecWriter(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedVecWriter {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().write(buf)
            }
            fn flush(&mut self) -> io::Result<()> {
                self.0.lock().flush()
            }
        }

        serve_session(
            Cursor::new(input.into_bytes()),
            Box::new(SharedVecWriter(Arc::clone(&out_buf))),
            state,
            pools,
        );

        let raw_out = String::from_utf8(out_buf.lock().clone()).expect("utf8 output");
        let mut by_id: HashMap<u64, Value> = HashMap::new();
        for line in raw_out.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).expect("valid jsonrpc line");
            let id = v["id"].as_u64().expect("numeric id");
            by_id.insert(id, v);
        }

        let listed: Vec<&str> = by_id[&2]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(listed, vec!["read", "write", "edit", "patch", "grep", "check", "fix"]);

        assert_ne!(by_id[&3]["result"]["isError"], true);
        assert!(by_id[&3]["result"]["content"][0]["text"].as_str().unwrap().contains("hello"));
        assert_ne!(by_id[&4]["result"]["isError"], true);
        assert_ne!(by_id[&5]["result"]["isError"], true);
        assert_eq!(fs::read_to_string(ws.root.join("note.txt")).unwrap(), "final\n");
        assert_eq!(by_id[&6]["result"]["isError"], true);
        assert_eq!(by_id[&6]["result"]["structuredContent"]["code"], "INVALID_INPUT");
    }
}

#[cfg(test)]
mod pi_direct_tests {
    use super::*;
    use std::io::Cursor;

    struct SharedVecWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for SharedVecWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().write(buf)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.lock().flush()
        }
    }

    struct TempDirGuard {
        root: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let uniq = format!(
                "enpin_pi_direct_{prefix}_{}_{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            let root = std::env::temp_dir().join(uniq);
            fs::create_dir_all(&root).expect("create temp test workspace");
            Self { root }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn make_client_state(root: &Path, client: &str) -> Arc<ServerState> {
        Arc::new(ServerState {
            default_cwd: root.to_path_buf(),
            store: CharsetStore::new(),
            search: Arc::new(SearchEngine::new(8 * 1024 * 1024, 1)),
            default_hashlines: false,
            client: client.to_string(),
        })
    }

    fn run_session(state: Arc<ServerState>, requests: &[Value]) -> HashMap<u64, Value> {
        let input = requests
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let out_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let pools = Arc::new(Pools::new(2));
        serve_session(
            Cursor::new(input.into_bytes()),
            Box::new(SharedVecWriter(Arc::clone(&out_buf))),
            state,
            pools,
        );
        let raw_out = String::from_utf8(out_buf.lock().clone()).expect("utf8 output");
        let mut by_id = HashMap::new();
        for line in raw_out.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).expect("valid jsonrpc response");
            if let Some(id) = v.get("id").and_then(Value::as_u64) {
                by_id.insert(id, v);
            }
        }
        by_id
    }

    #[test]
    fn client_detection_handles_initialize_pi_explicit_non_pi_and_enpin_extension() {
        assert_eq!(resolve_session_client("", Some("pi")), "pi");
        assert_eq!(resolve_session_client("", Some("  Pi  ")), "pi");
        assert_eq!(resolve_session_client("", Some("PI")), "pi");
        assert_eq!(resolve_session_client("", Some("codex")), "codex");
        assert_eq!(resolve_session_client("", None), "generic");
        assert_eq!(resolve_session_client("codex", Some("pi")), "codex");
        assert_eq!(resolve_session_client("generic", Some("Pi")), "generic");
        assert_eq!(resolve_session_client("pi", Some("enpin-extension")), "enpin-extension");
        assert_eq!(resolve_session_client("pi", None), "pi");

        let ws = TempDirGuard::new("client_detect");
        let long_lines: Vec<String> = (1..=300)
            .map(|i| format!("export function fn_{i}() {{ return '第{i:03}行 电机控制 𝄞'; }}"))
            .collect();
        let code = long_lines.join("\n") + "\n";
        let file = ws.root.join("large.ts");
        fs::write(&file, code.as_bytes()).unwrap();
        let expected_sha = enpin_core::store::sha1_hex(code.as_bytes());

        // 1. No --client + initialize clientInfo.name="Pi" => Pi direct active
        let auto_pi = run_session(
            make_client_state(&ws.root, ""),
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"Pi"}}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"large.ts","outline":true}}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"write","arguments":{"path":"out.txt","content":"ok\n"}}}),
            ],
        );
        let outline_text = auto_pi[&2]["result"]["content"][0]["text"].as_str().unwrap();
        assert!(outline_text.len() <= PI_OUTPUT_MAX_BYTES);
        assert!(outline_text.contains(&format!("[expectedVersion={expected_sha}]")));
        let write_text = auto_pi[&3]["result"]["content"][0]["text"].as_str().unwrap();
        let out_sha = enpin_core::store::sha1_hex(b"ok\n");
        assert!(write_text.contains(&format!("[expectedVersion={out_sha}]")));

        // 2. Explicit non-pi (--client codex) overrides initialize clientInfo.name="pi"
        let explicit_non_pi = run_session(
            make_client_state(&ws.root, "codex"),
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"pi"}}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"large.ts","outline":true}}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"write","arguments":{"path":"out2.txt","content":"ok\n"}}}),
            ],
        );
        let codex_outline = explicit_non_pi[&2]["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!codex_outline.contains("[expectedVersion="));
        let codex_write = explicit_non_pi[&3]["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!codex_write.contains("[expectedVersion="));

        // 3. --client pi + clientInfo.name="enpin-extension" keeps bridge behavior untouched
        let bridge = run_session(
            make_client_state(&ws.root, "pi"),
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"enpin-extension"}}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"large.ts","outline":true}}}),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read","arguments":{"path":"large.ts","ranges":[[1,220]]}}}),
            ],
        );
        let bridge_outline = bridge[&2]["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!bridge_outline.contains("[expectedVersion="));
        let bridge_ranges = bridge[&3]["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!bridge_ranges.contains("[expectedVersion="));
        assert!(bridge_ranges.len() <= MAX_READ_BYTES);
    }

    #[test]
    fn antigravity_client_names_keep_the_expected_version_header_like_node() {
        // Same mapping table as Node `mapClientName`.
        for (raw, mapped) in [
            ("Antigravity IDE", "agy"),
            ("antigravity", "agy"),
            ("AGY", "agy"),
            ("Antigravity-IDE", "antigravity-ide"),
            ("Antigravity-App", "antigravity-app"),
            // Only the hyphenated product spellings map to their own names; a space falls through to `agy` like Node.
            ("Antigravity App", "agy"),
            ("codex-test", "codex"),
            ("Claude Code", "claude"),
            ("cursor", "cursor"),
            ("Windsurf", "windsurf"),
            ("pi", "pi"),
            ("pi-bridge", "generic"),
            ("", "generic"),
        ] {
            assert_eq!(map_client_name(raw), mapped, "{raw}");
            assert_eq!(resolve_session_client("", Some(raw)), mapped, "{raw}");
            if !raw.is_empty() {
                assert_eq!(resolve_session_client(raw, Some("pi")), mapped, "--client {raw}");
            }
        }
        assert!(is_agy_client("agy") && is_agy_client("antigravity-ide") && is_agy_client(" Antigravity IDE "));
        assert!(!is_agy_client("codex") && !is_agy_client("generic") && !is_agy_client(""));

        let ws = TempDirGuard::new("agy_header");
        let file = ws.root.join("note.txt");
        let body = "第一行\r\nline two\r\n";
        fs::write(&file, body.as_bytes()).unwrap();
        let sha = enpin_core::store::sha1_hex(body.as_bytes());
        for client_info in ["Antigravity IDE", "antigravity", "AGY", "Antigravity-IDE", "Antigravity App"] {
            let replies = run_session(
                make_client_state(&ws.root, ""),
                &[
                    json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":client_info}}}),
                    json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"note.txt"}}}),
                ],
            );
            let text = replies[&2]["result"]["content"][0]["text"].as_str().unwrap();
            assert!(text.contains(&format!("[expectedVersion={sha}]")), "{client_info}: {text}");
            // Antigravity keeps the non-Pi 50 KiB budget, unlike Pi direct.
            assert!(text.len() <= MAX_READ_BYTES);
        }
        // A raw `--client "Antigravity IDE"` spelling is recognized too, while Codex stays header-free.
        let raw_cli = run_session(
            make_client_state(&ws.root, "Antigravity IDE"),
            &[json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"note.txt"}}})],
        );
        assert!(raw_cli[&2]["result"]["content"][0]["text"].as_str().unwrap().contains(&format!("[expectedVersion={sha}]")));
        let codex = run_session(
            make_client_state(&ws.root, ""),
            &[
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"codex"}}}),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"note.txt"}}}),
            ],
        );
        assert!(!codex[&2]["result"]["content"][0]["text"].as_str().unwrap().contains("[expectedVersion="));
    }

    #[test]
    fn pi_direct_views_stay_within_20kib_with_versions_and_intact_lines() {
        let ws = TempDirGuard::new("views");
        let body_lines: Vec<String> = (1..=600)
            .map(|i| format!("// 第{i:04}行 · 电机控制 ✅ 传感器「温度」= {} °C — 汉字与 𝄞 混排 (line {i})", (i * 7) % 1000))
            .collect();
        let decl_lines: Vec<String> = (0..220)
            .map(|i| format!("export function item{i}() {{ return '{}'; }}", "字符𝄞".repeat(12)))
            .collect();
        let mut source_lines = vec!["export function large() {".to_string()];
        source_lines.extend(body_lines.clone());
        source_lines.push("}".to_string());
        source_lines.extend(decl_lines);
        let source_text = source_lines.join("\n") + "\n";
        let long_text = body_lines.join("\n") + "\n";

        fs::write(ws.root.join("large.ts"), source_text.as_bytes()).unwrap();
        fs::write(ws.root.join("long.txt"), long_text.as_bytes()).unwrap();
        let source_sha = enpin_core::store::sha1_hex(source_text.as_bytes());
        let long_sha = enpin_core::store::sha1_hex(long_text.as_bytes());

        let state = make_client_state(&ws.root, "pi");
        let calls = vec![
            ("outline", json!({"path": "large.ts", "outline": true}), vec![source_sha.clone()]),
            ("symbol", json!({"path": "large.ts", "symbol": "large"}), vec![source_sha.clone()]),
            ("ranges", json!({"path": "long.txt", "ranges": [[1, 250], [401, 600]]}), vec![long_sha.clone()]),
            ("hashlines", json!({"path": "long.txt", "hashlines": true}), vec![long_sha.clone()]),
            ("large_batch", json!({"paths": ["long.txt", "large.ts"]}), vec![long_sha.clone(), source_sha.clone()]),
            ("large_batch_hashlines", json!({"paths": ["long.txt", "large.ts"], "hashlines": true}), vec![long_sha.clone(), source_sha.clone()]),
        ];

        for (label, args, versions) in calls {
            let res = handle_tool_call(&state, "read", &args, None);
            assert_ne!(res["isError"], true, "{label} failed: {res}");
            let text = res["content"][0]["text"].as_str().unwrap();
            assert!(
                text.len() <= PI_OUTPUT_MAX_BYTES,
                "{label} exceeded 20 KiB: {} bytes",
                text.len()
            );
            assert!(!text.contains('\u{FFFD}'), "{label} contained U+FFFD");
            for ver in versions {
                assert!(text.contains(&format!("[expectedVersion={ver}]")), "{label} missing version {ver}");
            }
            assert_eq!(res["structuredContent"]["truncated"], true, "{label} should mark truncated=true");
            assert_eq!(res["structuredContent"]["text"], text);
        }

        // Verify batch gave both large files real body text and valid pagination
        let batch = handle_tool_call(&state, "read", &json!({"paths": ["long.txt", "large.ts"]}), None);
        let batch_text = batch["content"][0]["text"].as_str().unwrap();
        assert!(batch_text.contains("=== long.txt ===\n"));
        assert!(batch_text.contains("=== large.ts ===\n"));
        assert!(batch_text.contains(&body_lines[0]));
        assert!(batch_text.contains("export function large() {"));
        assert_eq!(batch["structuredContent"]["files"].as_array().unwrap().len(), 2);
        assert_eq!(batch["structuredContent"]["readReceipts"].as_array().unwrap().len(), 2);

        // Verify hashlines view never breaks a line or hashline prefix
        let hl = handle_tool_call(&state, "read", &json!({"path": "long.txt", "hashlines": true}), None);
        let hl_text = hl["content"][0]["text"].as_str().unwrap();
        for line in hl_text.lines().skip(2) {
            if line.is_empty() || line.starts_with("[Showing lines") {
                continue;
            }
            let (tag, body) = line.split_once('|').expect("intact hashline separator");
            let (num, hex) = tag.split_once(':').expect("intact line:hash");
            let ln: usize = num.parse().expect("numeric line number");
            assert_eq!(hex, line_hash(body), "hash mismatch at line {ln}");
            assert_eq!(body, body_lines[ln - 1], "line body intact at line {ln}");
        }
    }

    #[test]
    fn pi_direct_wide_line_never_silently_drops_tail_or_breaks_hashline() {
        let ws = TempDirGuard::new("wide_line");
        let wide_line = "汉𝄞".repeat(5000); // 35,000 UTF-8 bytes
        let content = format!("{wide_line}\nend\n");
        fs::write(ws.root.join("wide.txt"), content.as_bytes()).unwrap();
        let sha = enpin_core::store::sha1_hex(content.as_bytes());

        // Also test a file where line 1 is short and line 2 is 35KB
        let second_wide = format!("head\n{wide_line}\ntail\n");
        fs::write(ws.root.join("second_wide.txt"), second_wide.as_bytes()).unwrap();
        let second_sha = enpin_core::store::sha1_hex(second_wide.as_bytes());

        let state = make_client_state(&ws.root, "pi");

        for extra in [
            json!({}),
            json!({"hashlines": true}),
            json!({"outline": true}),
            json!({"ranges": [[1, 2]]}),
        ] {
            let mut args = json!({"path": "wide.txt"});
            if let Some(obj) = extra.as_object() {
                for (k, v) in obj {
                    args[k] = v.clone();
                }
            }
            let res = handle_tool_call(&state, "read", &args, None);
            assert_ne!(res["isError"], true);
            let text = res["content"][0]["text"].as_str().unwrap();
            assert!(text.len() <= PI_OUTPUT_MAX_BYTES, "exceeded 20 KiB: {}", text.len());
            assert!(text.contains(&format!("[expectedVersion={sha}]")));
            assert!(!text.contains('…'), "must not cut wide line mid-line: {text}");
            assert!(!text.contains("[Showing lines 1-1 of 2"), "must not claim line 1 was shown completely: {text}");
            let lower = text.to_ascii_lowercase();
            assert!(lower.contains("exceed"), "must mention exceeds limit: {text}");
            assert!(lower.contains("grep"), "must recommend grep: {text}");
            assert_eq!(res["structuredContent"]["truncated"], true);
            assert_eq!(res["structuredContent"]["version"], sha);
            assert_eq!(res["structuredContent"]["readReceipt"]["version"], sha);
        }

        // offset=2 still reads the second line cleanly
        let page2 = handle_tool_call(&state, "read", &json!({"path": "wide.txt", "offset": 2}), None);
        let p2_text = page2["content"][0]["text"].as_str().unwrap();
        assert!(p2_text.ends_with("end"));
        assert_eq!(page2["structuredContent"]["truncated"], false);

        // Line 1 short + Line 2 35KB warns explicitly about line 2 instead of silently pretending offset=2 works
        let s1 = handle_tool_call(&state, "read", &json!({"path": "second_wide.txt"}), None);
        let s1_text = s1["content"][0]["text"].as_str().unwrap();
        assert!(s1_text.contains(&format!("[expectedVersion={second_sha}]")));
        assert!(s1_text.contains("head"));
        assert!(s1_text.to_ascii_lowercase().contains("exceeds"));
        assert!(s1_text.to_ascii_lowercase().contains("grep"));
        assert_eq!(s1["structuredContent"]["truncated"], true);
    }

    #[test]
    fn pi_direct_single_file_write_and_edit_attach_post_write_version_excluding_dry_run() {
        let ws = TempDirGuard::new("write_edit_ver");
        let state = make_client_state(&ws.root, "pi");

        // write attaches exact post-write [expectedVersion=...] and keeps structuredContent
        let c1 = "alpha\nbeta\n";
        let sha1 = enpin_core::store::sha1_hex(c1.as_bytes());
        let w = handle_tool_call(&state, "write", &json!({"path": "a.txt", "content": c1}), None);
        assert_ne!(w["isError"], true);
        let w_text = w["content"][0]["text"].as_str().unwrap();
        assert!(w_text.contains(&format!("[expectedVersion={sha1}]")), "got: {w_text}");
        assert_eq!(w["structuredContent"]["version"], sha1);
        assert_eq!(w["structuredContent"]["applied"], true);
        assert_eq!(w["structuredContent"]["verified"], true);

        // edit dryRun MUST NOT emit post-write [expectedVersion=...]
        let dry = handle_tool_call(
            &state,
            "edit",
            &json!({
                "path": "a.txt",
                "edits": [{"oldText": "beta", "newText": "gamma"}],
                "expectedVersion": sha1,
                "dryRun": true
            }),
            None,
        );
        assert_ne!(dry["isError"], true);
        let dry_text = dry["content"][0]["text"].as_str().unwrap();
        assert!(!dry_text.contains("[expectedVersion="), "dryRun must not emit version header: {dry_text}");

        // Real edit attaches exact post-write [expectedVersion=...]
        let c2 = "alpha\ngamma\n";
        let sha2 = enpin_core::store::sha1_hex(c2.as_bytes());
        let e = handle_tool_call(
            &state,
            "edit",
            &json!({
                "path": "a.txt",
                "edits": [{"oldText": "beta", "newText": "gamma"}],
                "expectedVersion": sha1
            }),
            None,
        );
        assert_ne!(e["isError"], true);
        let e_text = e["content"][0]["text"].as_str().unwrap();
        assert!(e_text.contains(&format!("[expectedVersion={sha2}]")), "got: {e_text}");
        assert_eq!(e["structuredContent"]["version"], sha2);
        assert_eq!(e["structuredContent"]["applied"], true);
        assert_eq!(e["structuredContent"]["verified"], true);

        // Stale edit must fail without [expectedVersion=...]
        let stale = handle_tool_call(
            &state,
            "edit",
            &json!({
                "path": "a.txt",
                "edits": [{"oldText": "gamma", "newText": "delta"}],
                "expectedVersion": sha1
            }),
            None,
        );
        assert_eq!(stale["isError"], true);
        let stale_text = stale["content"][0]["text"].as_str().unwrap();
        assert!(!stale_text.contains("[expectedVersion="));
    }

    #[test]
    fn pi_direct_16_file_batch_with_long_paths_never_exceeds_20kib() {
        let ws = TempDirGuard::new("batch16");
        let mut paths = Vec::new();
        for i in 0..16 {
            let name = format!("file_{i:02}_{}.txt", "p".repeat(60));
            let body: String = (1..=40).map(|ln| format!("row_{i:02}_{ln:02} {}", "汉𝄞".repeat(10))).collect::<Vec<_>>().join("\n") + "\n";
            fs::write(ws.root.join(&name), body.as_bytes()).unwrap();
            paths.push(name);
        }
        let state = make_client_state(&ws.root, "pi");
        let res = handle_tool_call(&state, "read", &json!({"paths": paths}), None);
        assert_ne!(res["isError"], true);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.len() <= PI_OUTPUT_MAX_BYTES, "16-file batch exceeded 20 KiB: {}", text.len());
        assert!(!text.contains('\u{FFFD}'));
        assert_eq!(res["structuredContent"]["count"], 16);
        assert_eq!(res["structuredContent"]["truncated"], true);
    }

    #[test]
    fn pi_direct_16_oversized_paths_use_indexed_headers_and_keep_all_versions() {
        let ws = TempDirGuard::new("batch16_oversized_paths");
        let pkg = "{\n  \"name\": \"oversized-path-test\",\n  \"version\": \"1.0.0\"\n}\n";
        fs::write(ws.root.join("package.json"), pkg.as_bytes()).unwrap();
        let pkg_sha = enpin_core::store::sha1_hex(pkg.as_bytes());
        let short_txt = "short file line\n";
        fs::write(ws.root.join("short.txt"), short_txt.as_bytes()).unwrap();

        let paths: Vec<String> = (0..16)
            .map(|i| format!("{}package.json", "./".repeat(750 + i)))
            .collect();
        let pi_state = make_client_state(&ws.root, "pi");
        let res = handle_tool_call(&pi_state, "read", &json!({"paths": paths, "limit": 1}), None);
        assert_ne!(res["isError"], true);
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.len() <= PI_OUTPUT_MAX_BYTES, "exceeded 20 KiB: {}", text.len());
        assert_eq!(text.matches(&format!("[expectedVersion={pkg_sha}]")).count(), 16);
        for (i, req) in paths.iter().enumerate() {
            assert!(text.contains(&format!("=== paths[{i}] ===\n")), "missing paths[{i}]");
            assert!(!text.contains(&format!("=== {req} ===\n")), "unexpected raw oversized title for {i}");
            assert_eq!(res["structuredContent"]["files"][i]["requested"], *req);
            assert_eq!(res["structuredContent"]["files"][i]["version"], pkg_sha);
        }
        assert_eq!(res["structuredContent"]["readReceipts"].as_array().unwrap().len(), 16);

        // Paths <= 512 bytes keep their normal display title even in Pi direct; non-Pi keeps full path even > 512B
        let mixed = handle_tool_call(&pi_state, "read", &json!({"paths": ["short.txt", paths[0]], "limit": 1}), None);
        let mixed_text = mixed["content"][0]["text"].as_str().unwrap();
        assert!(mixed_text.contains("=== short.txt ===\n"));
        assert!(mixed_text.contains("=== paths[1] ===\n"));

        let codex_state = make_client_state(&ws.root, "codex");
        let codex_res = handle_tool_call(&codex_state, "read", &json!({"paths": [paths[0]], "limit": 1}), None);
        let codex_text = codex_res["content"][0]["text"].as_str().unwrap();
        assert!(codex_text.contains(&format!("=== {} ===\n", paths[0])));
        assert!(!codex_text.contains("=== paths[0] ==="));
    }
}

#[cfg(test)]
mod framing_and_numeric_argument_tests {
    use super::*;
    use enpin_core::lock::with_path_locks;
    use std::io::{Cursor, Read};
    use std::sync::mpsc;
    use std::time::Duration;

    struct SharedVecWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for SharedVecWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().write(buf)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.lock().flush()
        }
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let uniq = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let root = std::env::temp_dir().join(format!("enpin-mcp-framing-{tag}-{}-{uniq}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).expect("create temp dir");
            Self(root)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn make_state(root: &Path) -> Arc<ServerState> {
        Arc::new(ServerState {
            default_cwd: root.to_path_buf(),
            store: CharsetStore::new(),
            search: Arc::new(SearchEngine::new(8 * 1024 * 1024, 1)),
            default_hashlines: false,
            client: "generic".to_string(),
        })
    }

    fn read_all_frames(input: &[u8]) -> Result<Vec<(String, bool)>, String> {
        let mut reader = Cursor::new(input.to_vec());
        let mut out = Vec::new();
        loop {
            match read_next_frame(&mut reader) {
                Ok(Some(frame)) => out.push(frame),
                Ok(None) => return Ok(out),
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    fn run_session(state: Arc<ServerState>, input: impl Into<Vec<u8>>) -> String {
        let out_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let pools = Arc::new(Pools::new(2));
        serve_session(
            Cursor::new(input.into()),
            Box::new(SharedVecWriter(Arc::clone(&out_buf))),
            state,
            pools,
        );
        let bytes = out_buf.lock().clone();
        String::from_utf8(bytes).expect("utf8 output")
    }

    /// Split session output into JSON values whether replies are NDJSON or `Content-Length` framed.
    fn parse_replies(raw: &str) -> Vec<Value> {
        let mut rest = raw;
        let mut values = Vec::new();
        while !rest.trim().is_empty() {
            if rest.get(..15).is_some_and(|head| head.eq_ignore_ascii_case("content-length:")) {
                let (head, body) = rest.split_once("\r\n\r\n").expect("framed header terminator");
                let len: usize = head.split(':').nth(1).expect("content-length").trim().parse().expect("numeric length");
                assert!(body.len() >= len, "framed body shorter than declared {len}");
                values.push(serde_json::from_str(&body[..len]).expect("framed JSON value"));
                rest = &body[len..];
            } else {
                let end = rest.find('\n').unwrap_or(rest.len());
                let line = rest[..end].trim();
                if !line.is_empty() {
                    values.push(serde_json::from_str(line).expect("NDJSON JSON value"));
                }
                rest = rest[end..].strip_prefix('\n').unwrap_or(&rest[end..]);
            }
        }
        values
    }

    fn responses_by_id<'a>(replies: &'a [Value], id: u64) -> Vec<&'a Value> {
        replies.iter().filter(|v| v["id"].as_u64() == Some(id)).collect()
    }

    #[test]
    fn stray_non_json_lines_are_returned_unframed_and_reading_continues() {
        let ping = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}";
        let input = format!("garbage\r\n\n   \n{ping}\n[1,2]\n");
        assert_eq!(
            read_all_frames(input.as_bytes()).unwrap(),
            vec![
                ("garbage".to_string(), false),
                (ping.to_string(), false),
                ("[1,2]".to_string(), false),
            ]
        );
    }

    #[test]
    fn header_framing_is_case_insensitive_and_content_type_may_precede_content_length() {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}";
        for template in ["CONTENT-LENGTH: {}\r\n\r\n", "Content-Length:{}\n\n", "content-length:   {}  \r\n\r\n"] {
            let input = template.replace("{}", &body.len().to_string()) + body;
            assert_eq!(read_all_frames(input.as_bytes()).unwrap(), vec![(body.to_string(), true)], "{template:?}");
        }
        let input = format!("Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        assert_eq!(read_all_frames(input.as_bytes()).unwrap(), vec![(body.to_string(), true)]);
    }

    #[test]
    fn duplicate_content_length_is_a_framing_error() {
        for sep in ["\r\n", "\n"] {
            let input = format!("Content-Length: 2{sep}Content-Type: application/json{sep}content-length: 3{sep}{sep}{{}}");
            let err = read_all_frames(input.as_bytes()).unwrap_err();
            assert!(err.contains("Duplicate Content-Length"), "{sep:?}: {err}");
        }
    }

    #[test]
    fn signed_or_non_numeric_content_length_is_rejected() {
        for bad in ["+2", "-1", "3x", "", " 2 3", "0x10", "\u{662}"] {
            let input = format!("Content-Length: {bad}\r\n\r\n{{}}");
            let err = read_all_frames(input.as_bytes()).unwrap_err();
            assert!(err.contains("Invalid Content-Length"), "{bad:?}: {err}");
        }
    }

    #[test]
    fn missing_content_length_is_a_framing_error() {
        for input in ["Content-Type: application/json\r\n\r\n{}", "Content-Type: application/json\r\nX-Other: 1\r\n\r\n{}"] {
            let err = read_all_frames(input.as_bytes()).unwrap_err();
            assert!(err.contains("Missing Content-Length"), "{input:?}: {err}");
        }
    }

    #[test]
    fn oversized_headers_fail_fast_at_the_8_kib_bound() {
        // One newline-less header line past 8 KiB followed by more bytes: rejected without touching the body.
        let mut input = format!("Content-Type: {}", "x".repeat(MAX_HEADER_BYTES)).into_bytes();
        input.extend(std::iter::repeat(b'y').take(64 * 1024));
        input.extend_from_slice(b"\r\n\r\n{}");
        let err = read_all_frames(&input).unwrap_err();
        assert!(err.contains("8 KiB"), "{err}");

        // Many well-formed lines whose total exceeds 8 KiB.
        let mut input = String::from("Content-Length: 2\r\n");
        while input.len() <= MAX_HEADER_BYTES {
            input.push_str("X-Pad: 0123456789abcdef0123\r\n");
        }
        input.push_str("\r\n{}");
        let err = read_all_frames(input.as_bytes()).unwrap_err();
        assert!(err.contains("8 KiB"), "{err}");
    }

    #[test]
    fn truncated_headers_or_body_at_eof_is_a_framing_error() {
        for input in ["Content-Length: 21", "Content-Type: json\n", "Content-Length: 5\nContent-Type: json\n"] {
            let err = read_all_frames(input.as_bytes()).unwrap_err();
            assert!(err.contains("EOF inside headers"), "{input:?}: {err}");
        }
        for input in ["Content-Length: 21\r\n\r\n{}", "Content-Length: 5\r\n\r\n{}", "Content-Length: 3\n\n{}"] {
            let err = read_all_frames(input.as_bytes()).unwrap_err();
            assert!(err.contains("EOF inside body"), "{input:?}: {err}");
        }
        // EOF before any header line is a clean end of stream; a complete body is delivered.
        assert_eq!(read_all_frames(b"").unwrap(), vec![]);
        assert_eq!(read_all_frames(b"\n\n").unwrap(), vec![]);
        assert_eq!(
            read_all_frames(b"Content-Length: 2\r\n\r\n{}").unwrap(),
            vec![("{}".to_string(), true)]
        );
    }

    #[test]
    fn content_length_counts_bytes_and_multibyte_payloads_round_trip() {
        let body = "{\"text\":\"\u{20BB7}\u{4E2D}\u{6587} caf\u{E9}\"}";
        let ndjson = "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}";
        let mut input = format!(
            "Content-Length: {}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n{body}",
            body.len()
        )
        .into_bytes();
        input.extend_from_slice(ndjson.as_bytes());
        input.push(b'\n');
        assert_eq!(
            read_all_frames(&input).unwrap(),
            vec![(body.to_string(), true), (ndjson.to_string(), false)]
        );

        let overlong = format!("Content-Length: {}\r\n\r\n{body}", body.len() + 1);
        let err = read_all_frames(overlong.as_bytes()).unwrap_err();
        assert!(err.contains("EOF inside body"), "{err}");
    }

    /// Reader that yields `x` bytes forever without a newline or EOF.
    struct EndlessX;
    static CHUNK: [u8; 8192] = [b'x'; 8192];
    impl Read for EndlessX {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            buf.fill(b'x');
            Ok(buf.len())
        }
    }
    impl BufRead for EndlessX {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            Ok(&CHUNK)
        }
        fn consume(&mut self, _n: usize) {}
    }

    #[test]
    fn newline_less_streams_fail_at_the_byte_bound_instead_of_allocating_forever() {
        let err = read_bounded_line(&mut EndlessX, 64).unwrap_err();
        assert!(err.to_string().contains("64 byte limit"), "{err}");
        let err = read_next_frame(&mut EndlessX).unwrap_err();
        assert!(err.to_string().contains(&format!("{MAX_FRAME_BODY_BYTES} byte limit")), "{err}");
    }

    #[test]
    fn serve_session_reports_stray_lines_as_parse_errors_and_keeps_serving() {
        let dir = TempDir::new("stray");
        fs::write(dir.0.join("note.txt"), "hello\n").unwrap();
        std::env::set_var("ENPIN_DIAGNOSTICS_DIR", &dir.0);
        let input = [
            "garbage".to_string(),
            json!({"jsonrpc":"2.0","id":1,"method":"ping"}).to_string(),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read","arguments":{"path":"note.txt"}}}).to_string(),
        ]
        .join("\n")
        + "\n";
        let replies = parse_replies(&run_session(make_state(&dir.0), input));
        assert_eq!(replies[0]["error"]["code"], -32700);
        assert!(replies[0]["id"].is_null());
        assert!(replies[0]["error"]["message"].as_str().unwrap().contains("Parse error"));
        assert_eq!(responses_by_id(&replies, 1)[0]["result"], json!({}));
        let read = responses_by_id(&replies, 2)[0];
        assert_ne!(read["result"]["isError"], true);
        assert!(read["result"]["content"][0]["text"].as_str().unwrap().contains("hello"));
    }

    #[test]
    fn serve_session_reports_framing_errors_as_32600_and_closes_the_session() {
        let dir = TempDir::new("framing-error");
        std::env::set_var("ENPIN_DIAGNOSTICS_DIR", &dir.0);
        let input = "Content-Length: 100\r\n\r\n{}\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n";
        let replies = parse_replies(&run_session(make_state(&dir.0), input));
        assert_eq!(replies.len(), 1, "{replies:?}");
        assert_eq!(replies[0]["error"]["code"], -32600);
        assert!(replies[0]["id"].is_null());
        assert!(replies[0]["error"]["message"].as_str().unwrap().contains("Incomplete"), "{replies:?}");
    }

    #[test]
    fn serve_session_accepts_content_length_framed_requests_and_replies_in_kind() {
        let dir = TempDir::new("framed");
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string();
        let input = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let raw = run_session(make_state(&dir.0), input);
        assert!(raw.starts_with("Content-Length: "), "{raw}");
        let replies = parse_replies(&raw);
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0]["id"], 1);
        assert!(replies[0]["result"]["tools"].is_array());
    }

    #[test]
    fn fast_meta_requests_with_a_duplicate_active_id_are_rejected_before_execution() {
        let dir = TempDir::new("dup-fast-meta");
        let held = dir.0.join("held.txt");
        // Hold the target's cooperative lock from another thread so the first write stays in flight
        // while the reader thread processes the fast-metadata requests that reuse its id.
        let (tx, rx) = mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            with_path_locks(&[held], || {
                let _ = tx.send(());
                std::thread::sleep(Duration::from_millis(400));
                Ok::<(), String>(())
            })
        });
        rx.recv().unwrap();
        let input = [
            json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"write","arguments":{"path":"held.txt","content":"x\n"}}}).to_string(),
            json!({"jsonrpc":"2.0","id":7,"method":"ping"}).to_string(),
            json!({"jsonrpc":"2.0","id":7,"method":"tools/list"}).to_string(),
            json!({"jsonrpc":"2.0","id":8,"method":"ping"}).to_string(),
        ]
        .join("\n")
        + "\n";
        let replies = parse_replies(&run_session(make_state(&dir.0), input));
        holder.join().unwrap().unwrap();

        let id7 = responses_by_id(&replies, 7);
        assert_eq!(id7.len(), 3, "{replies:?}");
        assert_eq!(id7.iter().filter(|v| v["error"]["code"] == -32600).count(), 2, "{replies:?}");
        assert!(id7.iter().any(|v| v["result"]["isError"] != true && v["result"]["structuredContent"].is_object()), "{replies:?}");
        assert_eq!(responses_by_id(&replies, 8)[0]["result"], json!({}));
        assert_eq!(fs::read_to_string(dir.0.join("held.txt")).unwrap(), "x\n");
    }

    #[test]
    fn value_as_usize_accepts_integral_floats_and_rejects_everything_else() {
        assert_eq!(value_as_usize(&json!(2)), Some(2));
        assert_eq!(value_as_usize(&json!(2.0)), Some(2));
        assert_eq!(value_as_usize(&json!(1e3)), Some(1000));
        assert_eq!(value_as_usize(&json!(0.0)), Some(0));
        assert_eq!(value_as_usize(&json!(9_007_199_254_740_991u64)), Some(9_007_199_254_740_991));
        for bad in [
            json!(-1), json!(-0.5), json!(2.5), json!("2"), json!(true), json!(null), json!([2]),
            json!(9_007_199_254_740_992u64), json!(1e19), json!(1.5e300),
        ] {
            assert_eq!(value_as_usize(&bad), None, "{bad}");
        }
        assert_eq!(require_arg_usize(&json!({}), "limit").unwrap(), None);
        assert_eq!(require_arg_usize(&json!({"limit": 3.0}), "limit").unwrap(), Some(3));
        assert!(require_arg_usize(&json!({"limit": -3}), "limit").unwrap_err().contains("\"limit\""));
    }

    #[test]
    fn read_and_grep_accept_integral_float_numbers_and_reject_invalid_ones() {
        let dir = TempDir::new("numbers");
        let lines: String = (1..=10).map(|i| format!("row{i:02}\n")).collect();
        fs::write(dir.0.join("ten.txt"), &lines).unwrap();
        let state = make_state(&dir.0);

        for args in [
            json!({"path":"ten.txt","offset":2.0,"limit":2.0}),
            json!({"path":"ten.txt","ranges":[[2.0,3.0]]}),
        ] {
            let res = handle_tool_call(&state, "read", &args, None);
            assert_ne!(res["isError"], true, "{args}: {res}");
            let text = res["content"][0]["text"].as_str().unwrap();
            assert!(text.contains("row02") && text.contains("row03"), "{args}: {text}");
            assert!(!text.contains("row01") && !text.contains("row04"), "{args}: {text}");
        }

        for (args, needle) in [
            (json!({"path":"ten.txt","offset":-1}), "\"offset\""),
            (json!({"path":"ten.txt","limit":2.5}), "\"limit\""),
            (json!({"path":"ten.txt","ranges":[[1.5,3]]}), "ranges[0][0]"),
            (json!({"path":"ten.txt","ranges":[[1,3.5]]}), "ranges[0][1]"),
            (json!({"path":"ten.txt","ranges":[[-2,3]]}), "ranges[0][0]"),
            (json!({"path":"ten.txt","ranges":[[1]]}), "ranges[0]"),
            (json!({"path":"ten.txt","ranges":"not json"}), "\"ranges\""),
        ] {
            let res = handle_tool_call(&state, "read", &args, None);
            assert_eq!(res["isError"], true, "{args}: {res}");
            assert_eq!(res["structuredContent"]["code"], "INVALID_INPUT", "{args}: {res}");
            assert!(res["content"][0]["text"].as_str().unwrap().contains(needle), "{args}: {res}");
        }

        for args in [
            json!({"pattern":"row","literal":true,"context":1.0,"limit":5.0}),
            json!({"pattern":"row","literal":true,"page":{"afterPath":"ten.txt","afterLine":2.0}}),
        ] {
            let res = handle_tool_call(&state, "grep", &args, None);
            assert_ne!(res["isError"], true, "{args}: {res}");
        }
        for (args, needle) in [
            (json!({"pattern":"row","literal":true,"context":-1}), "\"context\""),
            (json!({"pattern":"row","literal":true,"limit":1.5}), "\"limit\""),
        ] {
            let res = handle_tool_call(&state, "grep", &args, None);
            assert_eq!(res["isError"], true, "{args}: {res}");
            assert_eq!(res["structuredContent"]["code"], "INVALID_INPUT", "{args}: {res}");
            assert!(res["content"][0]["text"].as_str().unwrap().contains(needle), "{args}: {res}");
        }
        for after_line in [json!(2.5), json!(0), json!(-1), json!("2")] {
            let res = handle_tool_call(&state, "grep", &json!({"pattern":"row","literal":true,"page":{"afterPath":"ten.txt","afterLine":after_line}}), None);
            assert_eq!(res["isError"], true, "{after_line}: {res}");
            assert_eq!(res["structuredContent"]["code"], "INVALID_INPUT", "{after_line}: {res}");
        }
    }
}

#[cfg(test)]
mod tool_err_outcome_tests {
    use super::*;
    use enpin_core::edit::PatchCommitReceipt;

    #[test]
    fn applied_is_true_only_for_post_write_uncertainty() {
        for (message, code, outcome, applied) in [
            ("[NOT_FOUND; not_applied] Cannot open a.c", "NOT_FOUND", "not_applied", false),
            ("[INVALID_INPUT; not_applied] bad args", "INVALID_INPUT", "not_applied", false),
            ("[STALE_VERSION; not_applied] re-read first", "STALE_VERSION", "not_applied", false),
            ("[WRITE_VERIFY_FAILED; uncertain] read-back mismatch", "WRITE_VERIFY_FAILED", "uncertain", true),
            ("[ROLLBACK_FAILED; uncertain] undo read-back mismatch", "ROLLBACK_FAILED", "uncertain", true),
            ("[PARTIAL_COMMIT; uncertain] move failure", "PARTIAL_COMMIT", "uncertain", true),
            ("[WRITE_FAILED; unknown] disk state unverified", "WRITE_FAILED", "unknown", true),
            ("[VERIFY_FAILED; unknown] identity not verified", "VERIFY_FAILED", "unknown", true),
            ("plain message without a tag", "GREP_FAILED", "not_applied", false),
        ] {
            let res = tool_err(message.to_string(), "GREP_FAILED");
            let sc = &res["structuredContent"];
            assert_eq!(res["isError"], true, "{message}");
            assert_eq!(sc["ok"], false, "{message}");
            assert_eq!(sc["code"], code, "{message}");
            assert_eq!(sc["outcome"], outcome, "{message}");
            assert_eq!(sc["applied"], applied, "{message}");
            assert_eq!(sc["verified"], false, "{message}");
            assert_eq!(sc["committed"], false, "{message}");
            assert_eq!(res["content"][0]["text"], message, "{message}");
            assert_eq!(sc["message"], message, "{message}");
        }
    }

    #[test]
    fn receipt_helpers_still_override_applied_for_uncertain_outcomes() {
        // Without a receipt the derived `applied: true` stands for an uncertain outcome.
        let res = patch_tool_err(ApplyPatchError { message: "[PARTIAL_COMMIT; uncertain] x".into(), receipt: None });
        assert_eq!(res["structuredContent"]["outcome"], "uncertain");
        assert_eq!(res["structuredContent"]["applied"], true);

        // A receipt that verified nothing omits `applied` instead of claiming either value.
        let res = patch_tool_err(ApplyPatchError {
            message: "[PARTIAL_COMMIT; uncertain] x".into(),
            receipt: Some(PatchCommitReceipt {
                completed_labels: vec![],
                failed_operation_verified_change: None,
                batch_id: None,
                failed_operation_may_have_mutated: true,
            }),
        });
        assert_eq!(res["structuredContent"]["outcome"], "uncertain");
        assert!(res["structuredContent"].get("applied").is_none());

        // A verified completed prefix reports `applied: true` explicitly.
        let res = patch_tool_err(ApplyPatchError {
            message: "[PARTIAL_COMMIT; uncertain] x".into(),
            receipt: Some(PatchCommitReceipt {
                completed_labels: vec!["A a.c".into()],
                failed_operation_verified_change: None,
                batch_id: Some(1),
                failed_operation_may_have_mutated: true,
            }),
        });
        assert_eq!(res["structuredContent"]["applied"], true);
        assert_eq!(res["structuredContent"]["completedCount"], 1);
    }

    #[test]
    fn bom_prefixed_frames_and_abrupt_pipe_disconnect_between_frames_do_not_trigger_protocol_errors() {
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let bom_ndjson = format!("\u{FEFF}{ping}\n");
        assert_eq!(
            read_next_frame(&mut std::io::Cursor::new(bom_ndjson.into_bytes())).unwrap(),
            Some((ping.to_string(), false))
        );

        let bom_body = format!("\u{FEFF}{ping}");
        let framed = format!("Content-Length: {}\r\n\r\n{bom_body}", bom_body.len());
        assert_eq!(
            read_next_frame(&mut std::io::Cursor::new(framed.into_bytes())).unwrap(),
            Some((ping.to_string(), true))
        );

        struct AbruptPipeReader;
        impl std::io::Read for AbruptPipeReader {
            fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "client pipe closed abruptly"))
            }
        }
        impl std::io::BufRead for AbruptPipeReader {
            fn fill_buf(&mut self) -> io::Result<&[u8]> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "client pipe closed abruptly"))
            }
            fn consume(&mut self, _amt: usize) {}
        }
        let mut buf = Vec::new();
        assert_eq!(read_next_frame_into(&mut AbruptPipeReader, &mut buf).unwrap(), None);
    }
}
