//! Bounded, local-only diagnostic records for the standalone MCP server.

use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const SLOTS: usize = 64;
const RETENTION_DAYS: u64 = 14;
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Maps a raw `--client` value or `initialize.clientInfo.name` onto a canonical client bucket.
/// The bucket set is identical to the TypeScript recorder's `CLIENTS` list
/// (`src/diagnostics/incidents.ts`) so native and JS records share one enum.
/// Matching is case-insensitive and treats spaces, underscores and hyphens alike, so vendor
/// spellings such as `Claude Code`, `claude-code`, `codex-cli`, `Antigravity IDE` and
/// `pi-coding-agent` are attributed instead of falling through to `unknown`.
pub(crate) fn canonical_client(raw: &str) -> &'static str {
    let mut normalized = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        match ch {
            ' ' | '_' | '\t' => normalized.push('-'),
            other => normalized.extend(other.to_lowercase()),
        }
    }
    match normalized.as_str() {
        "" | "generic" => return "generic",
        "agy" => return "agy",
        _ => {}
    }
    // Distinctive vendor names match as substrings before the `pi` token fallback so names like
    // `codex-pi` attribute to `codex` (matching TS `mapClientName`). Antigravity variants precede
    // the bare vendor name so `antigravity-ide` is not collapsed into the generic `agy` bucket.
    const VENDOR_BUCKETS: [(&str, &str); 7] = [
        ("antigravity-ide", "antigravity-ide"),
        ("antigravity-app", "antigravity-app"),
        ("antigravity", "agy"),
        ("codex", "codex"),
        ("claude", "claude"),
        ("cursor", "cursor"),
        ("windsurf", "windsurf"),
    ];
    for (needle, bucket) in VENDOR_BUCKETS {
        if normalized.contains(needle) {
            return bucket;
        }
    }
    // `pi` must be a whole hyphen-separated token so names like `pipeline-agent` are not
    // misattributed. The built-in Pi package bridge identifies itself as `enpin-extension`.
    if normalized == "enpin-extension" || normalized.split('-').any(|token| token == "pi") {
        return "pi";
    }
    "unknown"
}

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
    let client = canonical_client(client);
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
    // Stage to a sibling temp file and publish atomically via hard_link so concurrent
    // readers (`enpin feedback list`) never observe a half-written or empty slot file.
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!(".tmp-{}-{seq}.json", std::process::id()));
    let mut tmp_opts = OpenOptions::new();
    tmp_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        tmp_opts.mode(0o600);
    }
    let staged = match tmp_opts.open(&tmp_path) {
        Ok(mut f) => f.write_all(payload.as_bytes()).is_ok(),
        Err(_) => false,
    };

    for offset in 0..SLOTS {
        let path = dir.join(format!("slot-{:03}.json", (start + offset) % SLOTS));
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.is_file() || meta.len() > 4096 { continue; }
            if let Ok(previous) = fs::read_to_string(&path) {
                if previous == payload {
                    if staged { let _ = fs::remove_file(&tmp_path); }
                    return;
                }
                let expired = serde_json::from_str::<Value>(&previous).ok()
                    .and_then(|v| v["day"].as_u64()).is_some_and(|d| day.saturating_sub(d) >= RETENTION_DAYS);
                if !expired || fs::remove_file(&path).is_err() { continue; }
            } else {
                continue;
            }
        }
        if staged {
            match fs::hard_link(&tmp_path, &path) {
                Ok(()) => {
                    let _ = fs::remove_file(&tmp_path);
                    return;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => {}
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
            if staged { let _ = fs::remove_file(&tmp_path); }
            return;
        }
    }
    if staged {
        let _ = fs::remove_file(&tmp_path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mirrors the TypeScript recorder's `CLIENTS` list; `record` must only emit these values.
    const CLIENT_BUCKETS: [&str; 10] = [
        "pi", "codex", "agy", "antigravity-ide", "antigravity-app",
        "claude", "cursor", "windsurf", "generic", "unknown",
    ];

    #[test]
    fn vendor_spellings_map_to_canonical_buckets() {
        let cases = [
            ("claude-code", "claude"),
            ("Claude Code", "claude"),
            ("claude_desktop", "claude"),
            ("CLAUDE-CODE", "claude"),
            ("Cursor", "cursor"),
            ("cursor-vscode", "cursor"),
            ("Antigravity IDE", "antigravity-ide"),
            ("antigravity-ide", "antigravity-ide"),
            ("Antigravity App", "antigravity-app"),
            ("antigravity", "agy"),
            ("agy", "agy"),
            ("AGY", "agy"),
            ("codex-cli", "codex"),
            ("Codex CLI", "codex"),
            ("codex", "codex"),
            ("pi-coding-agent", "pi"),
            ("pi", "pi"),
            ("Pi", "pi"),
            ("enpin-extension", "pi"),
            ("Windsurf", "windsurf"),
            ("generic", "generic"),
            ("", "generic"),
            ("   ", "generic"),
            ("pipeline-agent", "unknown"),
            ("some-unknown-ide", "unknown"),
        ];
        for (raw, expected) in cases {
            assert_eq!(canonical_client(raw), expected, "raw client name {raw:?}");
        }
    }

    #[test]
    fn canonical_buckets_are_fixed_points() {
        for bucket in CLIENT_BUCKETS {
            assert_eq!(canonical_client(bucket), bucket);
        }
    }

    #[test]
    fn record_persists_the_canonical_client() {
        let root = std::env::temp_dir().join(format!("enpin-incidents-test-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&root).expect("create diagnostics dir");
        // Only this test touches the diagnostics directory env var.
        std::env::set_var("ENPIN_DIAGNOSTICS_DIR", &root);
        record("claude-code", "WRITE_VERIFY_FAILED", "write", "not_applied");
        std::env::remove_var("ENPIN_DIAGNOSTICS_DIR");

        let mut attributed = false;
        for entry in std::fs::read_dir(root.join("native")).expect("native slot dir") {
            let path = entry.expect("slot entry").path();
            let text = std::fs::read_to_string(&path).expect("slot json");
            let value: Value = serde_json::from_str(&text).expect("slot parses");
            if value["code"] == "WRITE_VERIFY_FAILED" && value["operation"] == "write" {
                assert_eq!(value["client"], "claude");
                attributed = true;
            }
        }
        let _ = std::fs::remove_dir_all(&root);
        assert!(attributed, "record wrote the verify incident with its canonical client");
    }

    fn now_ms() -> u128 {
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_millis()
    }
}
