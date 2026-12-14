# Single-file edit & high-concurrency architecture

`v0.2.6` candidate

## Implemented unified Rust core (`enpin-napi` + shared local daemon)

1. The Node-API addon supports reads, exact edits, search and corresponding undo operations. A synchronous lock attempt for small cached files can still block on disk I/O. Other edits can run on libuv workers. Set `ENPIN_DISABLE_NAPI=1` to disable the addon.
2. Windows writers retain a disk claim and validate live bytes before snapshot reuse. Rust defaults to `strict` and accepts an explicit `write-through` policy.
3. Use `--shared` or `ENPIN_SHARED_DAEMON=1` for the local daemon. Compatible sessions share the search index and decoded cache while retaining independent read baselines and undo journals.

## Performance verification

Run `node tools/pi-edit-gate.mjs <report.json>`. Each sample uses a fresh path and checks the written bytes. The gate reports edit and combined read plus edit p50 and p95 for 192 measured samples after warm-up. Native GBK decoding failures are excluded. Earlier results used different reset methods and are not comparable.

---

## Historical design proposal & baseline record

2026-12-12 · Independent design by Blue · Historical record retained for traceability

## Timing and guarantees

On this machine, median Pi 1.8.0 single-line UTF-8 edit latency was 1.515 ms versus 9.677 ms for the extension. A separate 860-byte experiment measured 4.130 ms median for create, write, sync, rename and read-back together. The sync median was 1.979 ms. Do not add or subtract quantiles to infer component costs. These observations apply to this machine and path. They establish no hardware minimum. Retain synchronous flushing and treat faster-than-native latency as unproven.

## Design A — shorten lock occupancy in the existing process

1. In the execute handler in src/edit/tool.ts, distinguish previewed edits, direct edits with a read receipt and edits without a baseline. Consume a matching preview once. Start pure planning early only for direct edits backed by a valid receipt. Keep unobserved reads inside the lock so queued edits see current contents.
2. Retain immutable snapshots within the existing memory budget in src/operations.ts. Index by session epoch, caller, canonical path, content digest and configuration generation. Include file identity, raw bytes, encoding, line endings and policy. Require an exact match and use the existing path after eviction. A timestamp alone cannot establish content equality.
3. Overlap matching, representability checks, patching and diff generation with lock wait. Register queue order first. Avoid waiting inside the lock for work that needs the same lock. Bound the number of active plans per path and discard them on cancellation or session change. Never delay an uncontended edit to form a batch.
4. Under lock, validate the canonical path, identity, effective configuration, permissions and original bytes. Return conflicts for stale explicit versions and reviewed plans without automatic rebasing. Keep the existing commit path, final stage and destination checks, flush and post-write byte and identity checks. Record undo and return success only after verification. Never retry an uncertain commit on another backend.
5. Start with the Pi receipt-backed branch. Keep the Node and Rust MCP protocols and cooperative lock interoperable. Defer a daemon until its IPC, session isolation and recovery costs are justified. Expected benefits concern contention and repeated planning. Small individual edits must pass separately.

## Acceptance and stop conditions

- Instrument queue wait, lock occupancy, snapshot, encoding, staging, sync, rename, verification, unlock and total time. Measure tool entry to return and read plus edit separately. Include all speculative work in end-to-end timing.
- Interleave native, frozen baseline and experimental arms serially on the same machine with identical files, warmup and operations. Use at least three rounds of 64 samples per arm. Separate startup, warm, single-line, dense and concurrent work. Verify bytes, encoding, line endings, undo and streams each round. Report correctness alone when the native tool produces invalid output.
- Require both median and p95 below native in every round to claim a win for ordinary UTF-8 edits. Measure contention on one path and throughput across independent paths with 1, 2, 8 and 32 processes. Exclude rejected operations from successful throughput.
- Inject policy changes while queued, same-byte identity swaps, late streams, cancellation, process exits and replaced lock claims. Stop on data loss, false success or duplicate commits. Report any missed single-edit latency target even if concurrency improves.

## Design B — Ethan’s native Windows commit path

Pi owns previews and sessions. Node enters Rust through one asynchronous Node-API call. Rust MCP uses the same core directly. Pass source version, planned output digest, configuration and session generations, and cancellation state. Revalidate live bytes and identity in native code. Retain canonical paths, the private lock root, exclusive creation and exclusion of legacy directory claims. Only one layer owns the lock per commit. Rust must never reacquire a lock already held by Node.

- Retain the initial claim handle. Verify path identity and the complete owner record before testing deletion by handle. Report unlock failure separately without resubmitting the commit.
- Exclusively create a sibling stage. Keep its handle through writing, flushing, stream inspection and rename. On every retry check source identity, full bytes, permissions, link counts and streams on both files. Never overwrite a newly occupied creation target. A stage handle cannot bind an existing destination name to its previously checked object.
- Reopen the destination by name and compare stage identity and all output bytes. Preserve evidence on uncertain results without rollback or replay. Register verified undo and refresh predecessor identity on consecutive reversals. Session tickets cannot serve as persistent recovery IDs.

## Joint review and execution order

Measure individual commits under B before deciding on a native binding. Test A independently for queueing and planning. Toggle each optimization separately so throughput gains cannot mask individual latency. Five milliseconds is an experimental milestone only. The native comparison above remains the acceptance criterion.

1. Freeze a common source baseline. Measure claim handle reuse, stage handle reuse and complete Rust commits separately on one volume. Use separate tracing rounds for scheduling and sync. If commit alone exceeds total native edit latency, a binding alone cannot close the gap.
2. Prototype Node-API only if native savings can cover binding overhead. Distinguish unstarted, verified and uncertain outcomes. Switch backends only after proving no commit occurred. Retest Pi, Codex and Antigravity with the same archive.
3. Inject streams, hard links, identical-byte swaps, external writes and process exits around final inspection and after rename. Require the original or a verifiable recovery object. An uncertain outcome cannot repair a lost stream.
4. Design persistent recovery separately. Before mutation, flush an intent binding workspace, operation, version, identity and recovery ID. Preserve the original object on the same volume. Refuse name collisions and same-object aliases. Inspect only on restart without automatic moves, overwrites or cleanup. Verify directory binding, log and object consistency, and extra flush cost. Recovery and late external streams remain release blockers.

This review does not implement or validate the proposed native engine.
