//! Bounded, local-only diagnostic records for the standalone MCP server.

use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const SLOTS: usize = 64;
const RETENTION_DAYS: u64 = 14;

fn state_root() -> Option<PathBuf> {
    let nonempty = |name: &str| std::env::var_os(name).or_else(|| std::env::var_os(name.replacen("ENPIN_", "PI_CHARSET_", 1))).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(root) = nonempty("ENPIN_DIAGNOSTICS_DIR") {
        return Some(root);
    }
    let base = if cfg!(windows) {
        nonempty("LOCALAPPDATA").or_else(|| nonempty("USERPROFILE").map(|p| p.join("AppData").join("Local")))
    } else if cfg!(target_os = "macos") {
        nonempty("HOME").map(|p| p.join("Library").join("Application Support"))
    } else {
        nonempty("XDG_STATE_HOME").or_else(|| nonempty("HOME").map(|p| p.join(".local").join("state")))
    };
    base.map(|p| p.join("enpin").join("diagnostics-v1"))
}

fn secure_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    if fs::symlink_metadata(path)?.file_type().is_dir() {
        Ok(())
    } else {
        Err(io::Error::other("unsafe diagnostic directory"))
    }
}

pub fn record(client: &str, code: &str, operation: &str, outcome: &str) {
    let phase = match code {
        "WRITE_VERIFY_FAILED" | "BYTE_INVARIANT_FAILED" => "verify",
        "ROLLBACK_FAILED" => "rollback",
        "MCP_PROTOCOL_ERROR" => "transport",
        "LOCK_INVARIANT_FAILED" => "commit",
        "SEARCH_ENGINE_FAILED" => "search",
        "INTERNAL" => "unknown",
        _ => return,
    };
    let disabled = std::env::var("ENPIN_DIAGNOSTICS").or_else(|_| std::env::var("PI_CHARSET_DIAGNOSTICS")).unwrap_or_default();
    if matches!(disabled.trim().to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no") {
        return;
    }
    let operation = match operation {
        "read" | "write" | "edit" | "apply_patch" | "grep" | "check" | "fix" | "undo" => operation,
        _ => "unknown",
    };
    let client = match client {
        "pi" | "codex" | "agy" | "claude" | "cursor" | "generic" => client,
        _ => "unknown",
    };
    let outcome = match outcome {
        "not_applied" | "rolled_back" | "applied_verified" | "uncertain" => outcome,
        _ => "unknown",
    };
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        _ => "unknown",
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        _ => "unknown",
    };
    let Some(root) = state_root() else { return };
    let dir = root.join("native");
    if secure_dir(&root).and_then(|()| secure_dir(&dir)).is_err() {
        return;
    }
    let day = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() / 86400;
    let event = json!({
        "schema": 1, "day": day, "code": code, "operation": operation, "phase": phase,
        "outcome": outcome, "client": client, "platform": platform, "arch": arch,
        "packageVersion": env!("CARGO_PKG_VERSION"),
    });
    let payload = event.to_string();
    let mut hasher = DefaultHasher::new();
    payload.hash(&mut hasher);
    let start = (hasher.finish() % SLOTS as u64) as usize;
    for offset in 0..SLOTS {
        let path = dir.join(format!("slot-{:03}.json", (start + offset) % SLOTS));
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.is_file() || meta.len() > 4096 { continue; }
            if let Ok(previous) = fs::read_to_string(&path) {
                if previous == payload { return; }
                let expired = serde_json::from_str::<Value>(&previous).ok()
                    .and_then(|v| v["day"].as_u64()).is_some_and(|d| day.saturating_sub(d) >= RETENTION_DAYS);
                if !expired || fs::remove_file(&path).is_err() { continue; }
            } else {
                continue;
            }
        }
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        if let Ok(mut file) = opts.open(&path) {
            let _ = file.write_all(payload.as_bytes());
            return;
        }
    }
}
