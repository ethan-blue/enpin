//! Shared pure operation for the Node-API-vs-stdio transport probe.
//!
//! Both arms (in-process Node-API addon and persistent stdio child) call this exact function,
//! so any measured difference is transport cost, not core cost.

use enpin_core::encoding::{classify_bytes, Verdict};

/// Compact deterministic one-line rendering of a Verdict. The harness compares this string
/// across both arms for exact equality, so it must stay free of timing, addresses, or randomness.
pub fn verdict_line(v: &Verdict) -> String {
    format!(
        "kind={:?} enc={} bom={} amb={} cand={}",
        v.kind,
        v.encoding,
        v.bom,
        v.cross_family_ambiguous,
        v.candidates.join("|")
    )
}

/// The probed operation: the real core `classify_bytes` with zero-config defaults
/// (no preferred legacy encoding, UTF-8 preferred over legacy when both decode).
pub fn classify_line(raw: &[u8]) -> String {
    verdict_line(&classify_bytes(raw, None, false))
}
