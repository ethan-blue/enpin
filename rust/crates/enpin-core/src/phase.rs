//! Optional phase latency instrumentation for latency attribution and regression hunting.
//!
//! Enabled only when `ENPIN_PHASE_TIMING=1` is set in the environment: every marked
//! phase accumulates `(count, total nanoseconds)` in a process-wide registry, and a summary
//! table is dumped to stderr periodically. When the variable is absent the guards compile
//! to a single atomic load and never record or print anything. Purely observational:
//! no locks, gates, validation, or durability behavior may depend on this module.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static ENABLED: AtomicBool = AtomicBool::new(false);
static INIT: std::sync::Once = std::sync::Once::new();

struct Registry {
    totals: Mutex<HashMap<&'static str, (u64, u128)>>,
    last_dump: Mutex<SystemTime>,
}

static REGISTRY: std::sync::OnceLock<Registry> = std::sync::OnceLock::new();

const DUMP_INTERVAL: Duration = Duration::from_secs(5);

fn dump_interval() -> Duration {
    std::env::var("ENPIN_PHASE_DUMP_SECS").or_else(|_| std::env::var("PI_CHARSET_PHASE_DUMP_SECS"))
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(DUMP_INTERVAL)
}

fn registry() -> &'static Registry {
    REGISTRY.get_or_init(|| Registry {
        totals: Mutex::new(HashMap::new()),
        last_dump: Mutex::new(SystemTime::now()),
    })
}

fn initialize() {
    let on = std::env::var("ENPIN_PHASE_TIMING").or_else(|_| std::env::var("PI_CHARSET_PHASE_TIMING"))
        .map(|v| v.trim() != "0" && !v.is_empty())
        .unwrap_or(false);
    ENABLED.store(on, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    INIT.call_once(initialize);
    ENABLED.load(Ordering::Relaxed)
}

/// Records one completed phase sample. Cheap no-op unless enabled.
pub fn record(id: &'static str, elapsed: Duration) {
    if !enabled() {
        return;
    }
    let reg = registry();
    {
        let mut totals = reg.totals.lock().unwrap();
        let entry = totals.entry(id).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += elapsed.as_nanos();
    }
    let due = {
        let mut last = reg.last_dump.lock().unwrap();
        let now = SystemTime::now();
        let interval = dump_interval();
        let due = interval.as_nanos() > 0
            && now.duration_since(*last).is_ok_and(|d| d >= interval);
        if due {
            *last = now;
        }
        due
    };
    if due {
        dump();
    }
}

/// RAII phase guard: measures from construction to drop.
pub struct Guard {
    id: &'static str,
    start: Instant,
}

impl Guard {
    #[inline]
    pub fn new(id: &'static str) -> Self {
        Guard { id, start: Instant::now() }
    }
}

impl Drop for Guard {
    #[inline]
    fn drop(&mut self) {
        record(self.id, self.start.elapsed());
    }
}

/// Times a closure as one phase sample.
#[inline]
pub fn scope<T>(id: &'static str, f: impl FnOnce() -> T) -> T {
    if !enabled() {
        return f();
    }
    let start = Instant::now();
    let out = f();
    record(id, start.elapsed());
    out
}

/// Prints the accumulated per-phase table to stderr (stable order: total descending).
pub fn dump() {
    if !enabled() {
        return;
    }
    let reg = registry();
    let totals = reg.totals.lock().unwrap();
    let mut rows: Vec<(&'static str, u64, u128)> =
        totals.iter().map(|(k, (n, t))| (*k, *n, *t)).collect();
    rows.sort_by(|a, b| b.2.cmp(&a.2).then(a.0.cmp(b.0)));
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    eprintln!("[enpin phase timing @{}]", since);
    eprintln!("  {:<38} {:>9} {:>12} {:>10}", "phase", "count", "total ms", "avg ms");
    for (id, n, t) in rows {
        let total_ms = t as f64 / 1e6;
        let avg_ms = total_ms / n as f64;
        eprintln!("  {:<38} {:>9} {:>12.3} {:>10.3}", id, n, total_ms, avg_ms);
    }
}

/// Clears accumulated samples (useful for staged measurement harnesses).
pub fn reset() {
    if !enabled() {
        return;
    }
    let reg = registry();
    reg.totals.lock().unwrap().clear();
    *reg.last_dump.lock().unwrap() = SystemTime::now();
}
