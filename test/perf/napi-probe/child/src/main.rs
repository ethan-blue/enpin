//! Persistent stdio child for the Node-API-vs-stdio transport probe.
//!
//! Minimal binary framing keeps the protocol overhead as low as possible, so the measured gap
//! vs in-process calls is pure transport cost. Real stdio transports (JSON-RPC MCP) add strictly
//! more per call, which makes these numbers a lower bound for the stdio side.
//!
//! Frames: request = [u32 LE payload length][payload bytes] -> response = [u32 LE length][verdict
//! UTF-8]. The process stays resident and answers requests until stdin reaches EOF. Nothing else
//! is ever written to stdout; stderr is left silent.
//!
//! Mirrors the production `enpin-mcp` model: one long-lived child process per session,
//! work done in a separate process, host event loop free while requests are in flight.

use std::io::{Read, Write};

use enpin_napi_probe_shared::classify_line;

fn main() {
    let mut stdin = std::io::stdin().lock();
    let mut stdout = std::io::stdout().lock();
    let mut header = [0u8; 4];
    let mut payload = Vec::new();
    while stdin.read_exact(&mut header).is_ok() {
        let payload_len = u32::from_le_bytes(header) as usize;
        // Reuse the allocation across requests; per-request alloc noise stays out of the numbers.
        payload.resize(payload_len, 0);
        if stdin.read_exact(&mut payload).is_err() {
            break;
        }
        let verdict = classify_line(&payload);
        let response = verdict.as_bytes();
        let out_header = (response.len() as u32).to_le_bytes();
        if stdout.write_all(&out_header).is_err()
            || stdout.write_all(response).is_err()
            || stdout.flush().is_err()
        {
            break;
        }
    }
}
