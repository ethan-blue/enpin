//! `enpin-core`: Unified native Rust core for encoding-safe file operations,
//! strict Gate 1/2/3 verification, Node-interoperable cross-process locking, embedded-C
//! symbol extraction, single-pass parallel multi-encoding search, and bounded trigram indexing.

pub mod edit;
pub mod common_scripts;
pub mod config;
pub mod encoding;
pub mod fast_codec;
pub mod hashline;
pub mod lock;
#[doc(hidden)]
pub mod phase;
pub mod read_view;
pub mod search;
pub mod store;
