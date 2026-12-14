//! Effective encoding policy for a path, parsed from the nearest `.enpin.json`.
//!
//! This mirrors `src/config.ts::resolveFileRule` and `src/resolve.ts::resolveWritePlan` so that the
//! native core and the Node reference apply one write contract: override matching by glob
//! specificity, migration intent (`writeEncoding` differs from `sourceEncoding`), `force` as the
//! only key that authorizes a lossy or cross-encoding rewrite, and the Gate 1 unmappable policy.
use serde::{Deserialize, Deserializer};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::encoding::{normalize_encoding, LineEndingKind};

fn optional_bool<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    // An invalid preference does not invalidate the remaining file policy.
    Ok(serde_json::Value::deserialize(d)?.as_bool())
}

fn optional_durability<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?.as_str().map(str::to_owned))
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct OverrideRule {
    pub pattern: String,
    pub encoding: Option<String>,
    pub write_encoding: Option<String>,
    pub force: Option<bool>,
    pub unmappable: Option<String>,
    #[serde(rename = "protectUtf8")]
    pub protect_utf8: Option<bool>,
    #[serde(rename = "preferSourceOverUtf8", default, deserialize_with = "optional_bool")]
    pub prefer_source_over_utf8: Option<bool>,
    #[serde(rename = "newFileLineEnding")]
    pub new_file_line_ending: Option<String>,
    #[serde(default, deserialize_with = "optional_durability")]
    pub durability: Option<String>,
    #[serde(rename = "autoCommit", default, deserialize_with = "optional_bool")]
    pub auto_commit: Option<bool>,
    #[serde(default, deserialize_with = "optional_bool")]
    pub hashlines: Option<bool>,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct CharsetConfig {
    pub source_encoding: Option<String>,
    pub write_encoding: Option<String>,
    #[serde(rename = "overrides")]
    pub overrides: Vec<OverrideRule>,
    pub force: Option<bool>,
    pub unmappable: Option<String>,
    #[serde(rename = "protectUtf8")]
    pub protect_utf8: Option<bool>,
    #[serde(rename = "preferSourceOverUtf8", default, deserialize_with = "optional_bool")]
    pub prefer_source_over_utf8: Option<bool>,
    #[serde(rename = "newFileLineEnding")]
    pub new_file_line_ending: Option<String>,
    #[serde(default, deserialize_with = "optional_durability")]
    pub durability: Option<String>,
    #[serde(rename = "autoCommit", default, deserialize_with = "optional_bool")]
    pub auto_commit: Option<bool>,
    #[serde(default, deserialize_with = "optional_bool")]
    pub hashlines: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DurabilityMode {
    WriteThrough,
    Strict,
}

impl DurabilityMode {
    pub fn from_env_default() -> Self {
        match std::env::var("ENPIN_DURABILITY").or_else(|_| std::env::var("PI_CHARSET_DURABILITY"))
            .ok()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("write-through" | "write_through" | "normal" | "balanced") => Self::WriteThrough,
            _ => Self::Strict,
        }
    }

    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("strict" | "fsync" | "sync_all") => Some(Self::Strict),
            Some("write-through" | "write_through" | "normal" | "balanced") => Some(Self::WriteThrough),
            _ => None,
        }
    }

    pub fn is_strict(self) -> bool {
        matches!(self, Self::Strict)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnmappablePolicy {
    Error,
    Escape,
    DropToGb18030,
}

/// The policy in force for one path. `source_encoding`/`write_encoding` are normalized labels when known.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveRule {
    pub config_dir: Option<PathBuf>,
    /// None when no configuration declares an encoding; callers fall back to byte classification.
    pub source_encoding: Option<String>,
    pub write_encoding: Option<String>,
    /// Set when `writeEncoding` differs from `sourceEncoding`: an explicit transcode intent.
    pub write_intent: Option<String>,
    pub force: bool,
    pub unmappable: UnmappablePolicy,
    /// Keep valid UTF-8 files in UTF-8 inside a legacy-configured tree unless the rule forces conversion.
    pub protect_utf8: bool,
    pub prefer_source_over_utf8: bool,
    pub new_file_line_ending: Option<LineEndingKind>,
    pub durability: Option<DurabilityMode>,
    pub auto_commit: bool,
    pub hashlines: bool,
    pub matched_pattern: Option<String>,
    pub warnings: Vec<String>,
}

impl EffectiveRule {
    /// Zero-config rule synthesized from the file's own bytes: write back what was classified.
    pub fn adaptive(source: &str, new_file_line_ending: Option<LineEndingKind>) -> Self {
        Self {
            config_dir: None,
            source_encoding: Some(source.to_string()),
            write_encoding: Some(source.to_string()),
            write_intent: None,
            force: false,
            unmappable: UnmappablePolicy::Error,
            protect_utf8: true,
            prefer_source_over_utf8: false,
            new_file_line_ending,
            durability: None,
            auto_commit: false,
            hashlines: false,
            matched_pattern: None,
            warnings: Vec::new(),
        }
    }
}

fn normalize_rule_label(raw: Option<&str>) -> Option<String> {
    raw.and_then(|s| normalize_encoding(s).ok()).map(|s| s.to_string())
}

fn parse_eol(raw: Option<&str>) -> Option<LineEndingKind> {
    match raw.map(|s| s.trim().to_ascii_uppercase()).as_deref() {
        Some("CRLF") => Some(LineEndingKind::CRLF),
        Some("LF") => Some(LineEndingKind::LF),
        _ => None,
    }
}

fn parse_unmappable(raw: Option<&str>) -> UnmappablePolicy {
    match raw {
        Some("escape") => UnmappablePolicy::Escape,
        Some("drop-to-gb18030") => UnmappablePolicy::DropToGb18030,
        _ => UnmappablePolicy::Error,
    }
}

pub fn load_config(config_path: &Path) -> Result<(CharsetConfig, Vec<String>), String> {
    let content = std::fs::read_to_string(config_path).map_err(|e| format!("{}: {e}", config_path.display()))?;
    let mut warnings = Vec::new();
    let cfg: CharsetConfig = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(e) => {
            warnings.push(format!("{}: 配置文件不是合法 JSON（{e}），按零配置处理", config_path.display()));
            return Ok((CharsetConfig::default(), warnings));
        }
    };
    if let Some(enc) = &cfg.source_encoding {
        if normalize_encoding(enc).is_err() {
            warnings.push(format!("{}: sourceEncoding={enc} 不是可用编码名", config_path.display()));
        }
    }
    if let Some(enc) = &cfg.write_encoding {
        if normalize_encoding(enc).is_err() {
            warnings.push(format!("{}: writeEncoding={enc} 不是可用编码名", config_path.display()));
        }
    }
    Ok((cfg, warnings))
}

fn score_specificity(pattern: &str) -> u32 {
    pattern
        .split('/')
        .map(|seg| {
            if seg == "**" {
                1
            } else if seg == "*" {
                2
            } else if seg.contains('*') || seg.contains('?') {
                5
            } else {
                10
            }
        })
        .sum()
}

fn glob_match(candidate: &str, pattern: &str) -> bool {
    use globset::GlobBuilder;
    // micromatch semantics: `*` and `?` never cross `/`, `**` does.
    match GlobBuilder::new(pattern).literal_separator(true).backslash_escape(true).build() {
        Ok(g) => g.compile_matcher().is_match(candidate),
        Err(_) => false,
    }
}

/// micromatch-compatible rule match: a pattern without `/` is matched against the basename
/// (`matchBase`), otherwise against the whole config-relative path.
pub fn rule_matches(rel: &str, pattern: &str) -> bool {
    if pattern.is_empty() {
        return false;
    }
    if pattern.contains('/') {
        glob_match(rel, pattern)
    } else {
        let base = rel.rsplit('/').next().unwrap_or(rel);
        glob_match(base, pattern)
    }
}

fn pick_override<'a>(rel: &str, overrides: &'a [OverrideRule]) -> Option<(&'a OverrideRule, u32)> {
    // max_by_key keeps the last equal score. Reverse the list to keep the first declared rule.
    overrides
        .iter()
        .rev()
        .filter(|r| rule_matches(rel, &r.pattern))
        .map(|r| (r, score_specificity(&r.pattern)))
        .max_by_key(|(_, score)| *score)
}

/// Resolve the rule for `abs_file` under the configuration rooted at `config_dir`.
pub fn resolve_file_rule(abs_file: &Path, config_dir: &Path, cfg: &CharsetConfig) -> EffectiveRule {
    let rel = abs_file
        .strip_prefix(config_dir)
        .unwrap_or(abs_file)
        .to_string_lossy()
        .replace('\\', "/");
    let picked = pick_override(&rel, &cfg.overrides);
    let rule = picked.map(|(r, _)| r);
    let mut warnings = Vec::new();

    let override_read = normalize_rule_label(rule.and_then(|r| r.encoding.as_deref()));
    let source_encoding = override_read.clone().or_else(|| normalize_rule_label(cfg.source_encoding.as_deref()));
    let root_write = normalize_rule_label(cfg.write_encoding.as_deref());
    let root_source = normalize_rule_label(cfg.source_encoding.as_deref());
    let migration_intent = matches!((root_write.as_ref(), root_source.as_ref()), (Some(w), Some(s)) if w != s);
    let write_encoding = normalize_rule_label(rule.and_then(|r| r.write_encoding.as_deref())).or_else(|| {
        if override_read.is_some() && !migration_intent {
            override_read.clone()
        } else {
            root_write.clone().or_else(|| source_encoding.clone())
        }
    });
    if migration_intent && override_read.is_some() && root_write.is_some() && override_read != root_write
        && rule.and_then(|r| r.write_encoding.as_deref()).is_none()
    {
        warnings.push(format!(
            "{}: 根配置带迁移意图（sourceEncoding={} -> writeEncoding={}），override \"{}\" 仅声明了读编码 {}，\
             该目录下新建与纯 ASCII 文件仍按 {} 写入",
            config_dir.display(),
            root_source.as_deref().unwrap_or(""),
            root_write.as_deref().unwrap_or(""),
            rule.map(|r| r.pattern.as_str()).unwrap_or(""),
            override_read.as_deref().unwrap_or(""),
            root_write.as_deref().unwrap_or("")
        ));
    }
    let force = rule.and_then(|r| r.force).or(cfg.force).unwrap_or(false);
    let write_intent = match (&write_encoding, &source_encoding) {
        (Some(w), Some(s)) if w != s => Some(w.clone()),
        _ => None,
    };
    EffectiveRule {
        config_dir: Some(config_dir.to_path_buf()),
        source_encoding,
        write_encoding,
        write_intent,
        force,
        unmappable: parse_unmappable(rule.and_then(|r| r.unmappable.as_deref()).or(cfg.unmappable.as_deref())),
        protect_utf8: rule.and_then(|r| r.protect_utf8).or(cfg.protect_utf8).unwrap_or(true),
        prefer_source_over_utf8: rule.and_then(|r| r.prefer_source_over_utf8).or(cfg.prefer_source_over_utf8).unwrap_or(false),
        new_file_line_ending: parse_eol(rule.and_then(|r| r.new_file_line_ending.as_deref()).or(cfg.new_file_line_ending.as_deref())),
        durability: DurabilityMode::parse(rule.and_then(|r| r.durability.as_deref()))
            .or_else(|| DurabilityMode::parse(cfg.durability.as_deref())),
        auto_commit: rule.and_then(|r| r.auto_commit).or(cfg.auto_commit).unwrap_or(false),
        hashlines: rule.and_then(|r| r.hashlines).or(cfg.hashlines).unwrap_or(false),
        matched_pattern: rule.map(|r| r.pattern.clone()),
        warnings,
    }
}

struct ConfigCacheEntry {
    ts: Instant,
    rule: Option<Arc<EffectiveRuleRoot>>,
}

struct EffectiveRuleRoot {
    dir: PathBuf,
    cfg: CharsetConfig,
    /// (config path, mtime nanos, size): the entry is reused only while the file still carries this stamp,
    /// the same evidence the Node reference uses, so an external edit of the config takes effect at once.
    stamp: Option<(PathBuf, Option<u128>, u64)>,
}

fn config_stamp_from_meta(meta: &fs::Metadata) -> (Option<u128>, u64) {
    let mtime = meta.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos());
    (mtime, meta.len())
}

fn config_stamp(path: &Path) -> Option<(Option<u128>, u64)> {
    fs::metadata(path).ok().map(|meta| config_stamp_from_meta(&meta))
}

/// Finds the nearest `.enpin.json` above a path and resolves the rule, caching the parsed
/// configuration per starting directory with deterministic mtime+size validation on found configs.
pub struct ConfigResolver {
    ttl: Duration,
    cache: parking_lot::Mutex<HashMap<PathBuf, ConfigCacheEntry>>,
}

impl ConfigResolver {
    pub fn new(ttl: Duration) -> Self {
        Self { ttl, cache: parking_lot::Mutex::new(HashMap::new()) }
    }

    pub fn invalidate(&self) {
        self.cache.lock().clear();
    }

    fn find_root(&self, start_dir: &Path) -> Option<Arc<EffectiveRuleRoot>> {
        let now = Instant::now();
        {
            let cached = self.cache.lock().get(start_dir).map(|entry| (entry.ts, entry.rule.clone()));
            if let Some((stamp_time, rule)) = cached {
                let fresh = match &rule {
                    Some(root) => {
                        let stamp_ok = root
                            .stamp
                            .as_ref()
                            .and_then(|(p, m, len)| config_stamp(p).map(|(m2, len2)| m2 == *m && len2 == *len))
                            .unwrap_or(false);
                        // When the nearest config lives in an ancestor above `start_dir`, also re-probe after `ttl`
                        // so a newly created closer `.enpin.json` inside `start_dir` is picked up promptly.
                        stamp_ok && (root.dir == start_dir && root.stamp.as_ref().is_some_and(|(p, _, _)| p.ends_with(".enpin.json")) || now.duration_since(stamp_time) <= self.ttl)
                    }
                    // No configuration above this directory: re-walk after the TTL so a newly created file is noticed.
                    None => now.duration_since(stamp_time) <= self.ttl,
                };
                if fresh {
                    return rule;
                }
            }
        }
        let mut cur = start_dir.to_path_buf();
        let mut found: Option<Arc<EffectiveRuleRoot>> = None;
        loop {
            let cfg_path = cur.join(".enpin.json");
            let cfg_path = if matches!(cfg_path.try_exists(), Ok(false)) { cur.join(".pi-charset.json") } else { cfg_path };
            if let Ok(meta) = std::fs::metadata(&cfg_path) {
                if meta.is_file() {
                    if let Ok((cfg, _)) = load_config(&cfg_path) {
                        let (mtime, len) = config_stamp_from_meta(&meta);
                        found = Some(Arc::new(EffectiveRuleRoot { dir: cur.clone(), cfg, stamp: Some((cfg_path.clone(), mtime, len)) }));
                        break;
                    }
                }
            }
            if !cur.pop() {
                break;
            }
        }
        let mut cache = self.cache.lock();
        if cache.len() >= 1024 {
            cache.clear();
        }
        cache.insert(start_dir.to_path_buf(), ConfigCacheEntry { ts: now, rule: found.clone() });
        found
    }

    /// Effective rule for a path, or `None` when no configuration file applies (zero-config mode).
    pub fn effective_rule(&self, abs_file: &Path) -> Option<EffectiveRule> {
        let start = abs_file.parent().unwrap_or(abs_file);
        let root = self.find_root(start)?;
        Some(resolve_file_rule(abs_file, &root.dir, &root.cfg))
    }

    /// Effective rule for a directory (used for search scopes): overrides do not apply, the root settings do.
    pub fn directory_rule(&self, dir: &Path) -> Option<EffectiveRule> {
        let root = self.find_root(dir)?;
        let mut rule = resolve_file_rule(&root.dir, &root.dir, &root.cfg);
        rule.matched_pattern = None;
        rule.prefer_source_over_utf8 = root.cfg.prefer_source_over_utf8.unwrap_or(false);
        rule.force = root.cfg.force.unwrap_or(false);
        Some(rule)
    }

    /// Effective declared source encoding for a regular file (honoring `overrides`, zero `is_dir` stat).
    pub fn effective_source_encoding_for_file(&self, abs_file: &Path) -> Option<String> {
        self.effective_rule(abs_file).and_then(|r| r.source_encoding)
    }

    /// Effective declared source encoding for a directory (root `sourceEncoding`, zero `is_dir` stat).
    pub fn effective_source_encoding_for_dir(&self, dir: &Path) -> Option<String> {
        self.directory_rule(dir).and_then(|r| r.source_encoding)
    }

    /// Effective declared source encoding for a file (honoring `overrides`) or directory (root `sourceEncoding`).
    pub fn effective_source_encoding(&self, file_or_dir: &Path) -> Option<String> {
        if file_or_dir.is_dir() {
            self.effective_source_encoding_for_dir(file_or_dir)
        } else {
            self.effective_source_encoding_for_file(file_or_dir)
        }
    }

    /// True when the nearest `.enpin.json` governing `dir` declares any per-file `overrides`.
    pub fn has_overrides_for_dir(&self, dir: &Path) -> bool {
        self.find_root(dir)
            .map(|r| !r.cfg.overrides.is_empty())
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_durability_keeps_root_policy_and_encoding() {
        for invalid in [serde_json::json!("turbo"), serde_json::json!(true)] {
            let cfg: CharsetConfig = serde_json::from_value(serde_json::json!({
                "sourceEncoding": "GBK", "durability": "strict",
                "overrides": [{ "pattern": "*.c", "durability": invalid }]
            })).unwrap();
            let rule = resolve_file_rule(Path::new("/w/main.c"), Path::new("/w"), &cfg);
            assert_eq!(rule.durability, Some(DurabilityMode::Strict));
            assert_eq!(rule.source_encoding.as_deref(), Some("GBK"));
        }
    }

    #[test]
    fn bare_patterns_match_basename_and_slashed_patterns_match_the_relative_path() {
        assert!(rule_matches("src/a.c", "*.c"));
        assert!(rule_matches("src/deep/a.c", "**/*.c"));
        assert!(rule_matches("legacy/A.java", "legacy/*.java"));
        assert!(!rule_matches("legacy/deep/A.java", "legacy/*.java"));
        assert!(rule_matches("legacy/deep/A.java", "legacy/**/*.java"));
        assert!(!rule_matches("src/a.h", "*.c"));
        assert!(rule_matches("needle-file.c", "**/needle-file.c"));
    }

    #[test]
    fn migration_intent_and_force_follow_node_resolution() {
        let cfg = CharsetConfig {
            source_encoding: Some("GBK".into()),
            write_encoding: Some("UTF-8".into()),
            ..Default::default()
        };
        let rule = resolve_file_rule(Path::new("/w/a.c"), Path::new("/w"), &cfg);
        assert_eq!(rule.source_encoding.as_deref(), Some("GBK"));
        assert_eq!(rule.write_encoding.as_deref(), Some("UTF-8"));
        assert_eq!(rule.write_intent.as_deref(), Some("UTF-8"));
        assert!(!rule.force);

        let cfg = CharsetConfig {
            source_encoding: Some("GBK".into()),
            write_encoding: Some("UTF-8".into()),
            overrides: vec![OverrideRule { pattern: "*.c".into(), encoding: Some("GBK".into()), force: Some(true), ..Default::default() }],
            ..Default::default()
        };
        let rule = resolve_file_rule(Path::new("/w/a.c"), Path::new("/w"), &cfg);
        assert_eq!(rule.write_encoding.as_deref(), Some("UTF-8"));
        assert!(rule.force);
        assert_eq!(rule.matched_pattern.as_deref(), Some("*.c"));
        assert!(!rule.warnings.is_empty());
    }

    #[test]
    fn override_without_migration_intent_sets_the_write_encoding() {
        let cfg = CharsetConfig {
            source_encoding: Some("GB18030".into()),
            overrides: vec![OverrideRule { pattern: "*.txt".into(), encoding: Some("Big5".into()), ..Default::default() }],
            ..Default::default()
        };
        let rule = resolve_file_rule(Path::new("/w/x.txt"), Path::new("/w"), &cfg);
        assert_eq!(rule.write_encoding.as_deref(), Some("Big5"));
        assert_eq!(rule.write_intent, None);
    }
}
