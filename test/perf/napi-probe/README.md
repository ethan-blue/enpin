# Node-API vs stdio transport probe

An isolated, dependency-free experiment answering one question: for the same pure Rust core
operation (`enpin-core`'s `classify_bytes`), what does calling it in-process through a
Node-API addon actually buy (and cost) compared to the production architecture — a persistent
stdio child process (`enpin-mcp`, driven by `src/native-client.ts`)?

This is a **transport microbenchmark**. It must not be used to claim end-to-end read/edit
latency wins: the real `enpin_read`/`enpin_edit` path adds disk I/O, JSON-RPC, and Gate 1/2/3
safety machinery that dwarfs classification itself (see `test/perf/pi-mcp-roundtrip.mjs` and
`test/perf/results/` for real-path numbers).

## Layout

| Path | Role |
| --- | --- |
| `Cargo.toml` | Standalone workspace root (empty of members of `rust/`), production-matched release profile |
| `shared/` | The one pure operation both arms call: real `classify_bytes` -> one-line verdict |
| `addon/` | cdylib exposing `classify(buffer)` via raw Node-API FFI (no napi-rs, no new crates) |
| `child/` | Resident binary-framed stdio process: `[u32 LE len][payload]` in, `[u32 LE len][verdict]` out |
| `bench.mjs` | Build + benchmark + correctness + cleanup orchestrator |

## Running

```
node test/perf/napi-probe/bench.mjs [report.json]
```

Requirements: `node >= 20.11` (uses `import.meta.dirname`), `cargo`/`rustc` with an MSVC (or
platform-native) toolchain, and the repository's Rust dependencies already in the local cargo
cache (the build is attempted `--offline` first). The optional argument writes a JSON report
with raw samples in milliseconds, summary statistics, environment metadata, and artifact digests.
Use a fresh path. An existing report is never overwritten.

## Isolation guarantees

- No production code, `rust/` workspace, `package.json`, or npm dependencies are modified; this
  tree is a separate Cargo workspace path-depending on `enpin-core`.
- All build output goes to a temp `--target-dir`; the addon (`.node` copy), child binary, and
  every artifact are deleted on exit. The benchmark itself runs in a child node process because
  Windows cannot delete an addon DLL while it is loaded.
- `Cargo.lock` is (re)generated inside this directory and kept for reproducible dependency
  resolution; delete it to force re-resolution.
- No new npm or crates.io dependencies: the Node-API layer is hand-written FFI. On Windows the
  `napi_*` symbols are resolved at registration time via `GetProcAddress` on the host
  executable; elsewhere they are plain link-time undefined symbols resolved by the dynamic
  linker.

## Methodology

- Inputs: 862 B / 32 KiB / 1 MiB from the same generator as `test/perf/pi-mcp-roundtrip.mjs`
  (ASCII source lines + CJK comments, valid UTF-8), plus a 1 MiB GBK-legacy variant (invalid
  UTF-8) that exercises the slowest realistic path: legacy-CJK probing.
- Per arm and input: warmup, then 60 timed samples (p50/p95/max; sorted indices 29/56/59, the
  `test/perf` convention). The two methods alternate which runs first in each pair. Every
  timed result is checked after the timer stops.
- Burst phase: N calls with no timer yields. For the sync napi arm the wall time is the exact
  event-loop stall; for the async stdio arm it is throughput only. A 5 ms heartbeat runs during
  bursts to observe loop stalls (a quiescent Windows process has a ~11-15 ms timer-quantization
  floor, so compare burst columns, not absolute lags).
- Cold start, in-process RSS delta vs resident child RSS, and cross-arm verdict equality
  (byte-identical strings, including the GBK case) are reported as correctness gates.

## Interpreting results

The child uses binary frames. Its timing excludes the production MCP JSON protocol.
Use the paired samples to assess classification overhead for a given input. A synchronous
addon occupies the JavaScript thread for the entire call. Check burst wall time and timer
lag before considering it for interactive work. Measure real disk operations separately.
