# Write, Delete, Lock, and Rollback Safety Specification

This document defines the exact safety boundary and trust model for `enpin` file mutations (`write`, `edit`, `apply_patch`, `normalize_eol`, `auto_fix_eol`, `convert`, and `undo`).

With `--client agy`, MCP `read` includes `[expectedVersion=<SHA-1>]` in its text for clients that hide structured results. Pass that digest to the next edit. The header is metadata and is excluded from file content.

MCP undo accepts a file path, `#<undoId>` or `batch:<batchId>` in `target`. If omitted, it uses `path` or `file_path`. Only an unqualified undo selects the latest entry. Avoid bare numeric IDs.

## Windows streams and recovery

On Windows, Node and Pi load the optional Koffi dependency to inspect NTFS streams. The Rust backend queries Windows directly (`FileStreamInfo`). An additional data stream, even an empty one, or an incomplete inspection blocks the affected replacement or deletion. Keep optional dependencies installed for Windows writes. A blocked undo retains its session ticket. Preserve the file and its streams before resolving a conflict.

In strict mode or with `ENPIN_RESCUE_LATE_ADS=1` or `ENPIN_RECOVERY_ROOT`, Rust creates an `.adsguard.` hard link before replacing the original. Failure to create the link blocks replacement. A late stream or inconclusive audit after rename leaves the link for recovery and reports an uncertain outcome. The guard link is skipped on recognized FAT, FAT32 and exFAT volumes without named streams.

## Durability modes (`write-through` vs `strict`)

The Rust core supports two explicit durability policies, configured in `.enpin.json` (root or per-override `"durability": "strict" | "write-through"`) or process-wide via `ENPIN_DURABILITY=write-through|strict`. The default `strict` mode calls `sync_all` before rename. Explicit `write-through` uses `FILE_FLAG_WRITE_THROUGH` on Windows and `sync_data` elsewhere. Hardware power loss has not been tested.

Scope and backend limits:

- The tier applies to the Rust native backend only. The Node fallback keeps its default synchronous replacement (same-directory temp file, fsync, rename) for every mutation and never downgrades to a weaker tier.
- The Node fallback writes no cross-restart recovery WAL; the pre-mutation WAL and `--recovery-wal-*` inspection below are Rust-only.
- Neither backend makes multi-file operations (`apply_patch`, `auto_fix_eol`, `undoBatch`) atomic across files; partial failures stay `uncertain` (see section 3).

## Cross-platform pre-mutation recovery WAL & Windows creation quarantine

Set `ENPIN_RECOVERY_ROOT` to a workspace with a private `.enpin-recovery` directory. Rust records writes, edits, patch deletions and move sources, EOL normalization, conversion and undo overwrites. Creation records require `ENPIN_RECOVERY_WAL=1`. The WAL is a per-file, pre-rename journal kept by the Rust backend only: the Node fallback writes no records, and no WAL makes multi-file batches atomic (see section 3).

Records live under `.enpin-recovery/mutations/`. Restore rechecks the target under lock.
- **Post-restart CLI inspection & restore**:
  - `enpin-mcp --recovery-wal-list <ABS_WORKSPACE>`: lists all 64-hex WAL record IDs.
  - `enpin-mcp --recovery-wal-inspect <ABS_WORKSPACE> <ID>`: read-only state with exact SHA-1/SHA-256 digests — `recoverable` (target matches the committed post-image and the verified pre-image is in the vault), `at_pre_image` (target still matches the pre-image), or `conflict` (target matches neither image, or record integrity failed).
  - `enpin-mcp --recovery-wal-restore <ABS_WORKSPACE> <ID> [--force]`: restores exact pre-image bytes atomically; refuses with `[RECOVERY_CONFLICT; not_applied]` if the target diverged externally unless `--force` is passed after manual inspection.
- **Windows creation-undo quarantine**: Run `--recovery-list <ABS_WORKSPACE>` and `--recovery-inspect <ABS_WORKSPACE> <ID>` to inspect quarantined creation-undo objects (`at_source`, `in_vault`, `conflict`). Keep `.enpin-recovery` excluded from version control, backups intended for publication, and search indexes.

## 1. Cross-Process Cooperative Locking (`src/file-lock.ts` & `rust/.../lock.rs`)

All mutating entrypoints serialize per canonical target path through `withCooperativeFileLocks` (Node/Pi) and `with_locked_canonical_key` (Rust N-API + Rust MCP):

- **Canonical key**: Resolves the deepest existing ancestor via `realpath`, joins remaining non-existent path segments, and normalizes Windows case/separators so aliases (`a/../b`, mixed case on Windows, directory symlinks) map to one lock key.
- Windows writers retain a disk claim and validate live bytes before snapshot reuse. Rust defaults to `strict` and accepts an explicit `write-through` policy.
- `ENPIN_LOCK_DIR` overrides the default per-user lock directory.
- All versions claim the same `<lockRoot>/<hash>.lock` entry. Single-file locks retain the original file handle until release to prevent file identity reuse. Batch locks use per-acquisition tokens and close claim descriptors before the callback. `createdAt` is the Unix time in milliseconds when this process initialized its lock records. Windows writers that hold the named kernel mutex add `"mutex": true`. Participants must leave active claims in place and confirm the holder has exited before manual cleanup.
- **No blind stale-lock theft**: Waiting callers retry with bounded backoff until timeout (default 10s, overridable via `ENPIN_LOCK_TIMEOUT_MS`) and then fail cleanly with `LOCK_BUSY` (`outcome: "not_applied"`). Existing lock claims are never stolen solely by age. The single exception is kernel proof: when Windows reports the mutex `WAIT_ABANDONED` (the previous owning thread terminated while holding it), a contender removes exactly one regular single-link claim tagged `"mutex": true` for another pid and proceeds. Legacy claims, own-pid claims, and normally acquired mutexes never trigger removal.
- **Identity- and byte-verified release**: Release unlinks `claimPath` only when live `lstat(..., { bigint: true })` matches exact `(dev, ino)` AND full `ownerBytes` match bit-for-bit. Unexpected cleanup failures preserve the on-disk claim and surface `LOCK_INVARIANT_FAILED` (`outcome: "uncertain"`).
- **Deadlock-free ordering**: Multi-path operations (`apply_patch`, `undoBatch`) acquire locks in strict sorted canonical order. An `AsyncLocalStorage` lock stack rejects recursive re-entry or out-of-order nested locking with `LOCK_INVARIANT_FAILED`.

### Explicit Trust Boundary

Cross-process locking serializes **cooperative `enpin` processes running as the same OS user** sharing the same stable private lock root (Pi, Codex, Antigravity, Claude Code, Cursor, or CLI; compatible with official `v0.1.11` directory claims, excluding unlocked `v0.1.10`). It does **not** lock out non-cooperative external editors (`notepad`, `vim`, IDEs, `git checkout`), nor does it provide crash-atomic multi-file transactions or power-loss guarantees across directory rename. For non-cooperative writers:

- Pre-rename byte verification, synchronous session-epoch validation immediately before each `rename` submission (never misreporting an already-submitted `rename` as `not_applied`), and Gate 2 post-write verification detect concurrent interference.
- Validated no-op writes (`applied: false, changed: false, verified: true, committed: false`) preserve `mtime`/`ino` and skip undo journaling only after all version, Gate 1/3, permission, identity, cancellation, and session-epoch checks pass; no-op success is not a durability barrier for earlier external writes.
- Gate 2 mismatch always preserves on-disk state without rolling back over the external writer and throws `WRITE_VERIFY_FAILED` with `applied: true, verified: false, outcome: "uncertain"`.

## 2. Non-Regular File & Pre-Unlink Safety

- `writeEncodedLocked` and `atomicReplace` inspect `lstat` before reading or replacing and reject all non-regular targets (symlinks, directories, FIFOs, sockets, block/character devices) and multi-hardlink targets before touching disk or recording journal entries.
- Every unlink path (`apply_patch` Delete, `apply_patch` Move source removal, and `undo` of newly created files) runs `assertSafeRegularFileForDelete`, re-verifying:
  1. Regular file (`isFile() && !isSymbolicLink()`), single link (`nlink === 1`), writable mode (`(mode & 0o222) !== 0`) and `access(..., W_OK)`.
  2. Matching `(dev, ino)` file identity when recorded.
  3. Exact byte equality with the pre-validated snapshot.
- In `src/journal.ts`, each write records `afterIdentity` (`dev/ino`). When a chained undo replaces a file via temp-file rename, the immediately preceding matching journal entry refreshes its `afterIdentity` to the newly allocated inode, keeping chained session undos functional while still rejecting external unlink-and-recreate replacements even with identical bytes.

## 3. Partial-Batch Uncertainty Reporting

Multi-file operations (`apply_patch`, `auto_fix_eol`, `undoBatch`) cannot be made hardware-atomic across multiple paths on POSIX or NTFS. When a failure or cancellation happens **after one or more files have already mutated**:

- A partial-failure response can report `outcome: "uncertain"` and give a completed count, affected paths, or an undo target. Fields depend on the backend and which effects it could verify. A reported count need not cover every changed path; an unverified failed step may also have changed disk state.
- Do not assume automatic rollback of the whole batch. Re-read the affected paths before retrying. If the backend provides an undo target or remaining journal entries, inspect them in the same session; they do not guarantee that every change is reversible.

**Rust MCP auto-fix:** The native engine checks the number of mixed-EOL candidates before writing. A mutating request with more than 128 candidates returns `UNDO_LIMIT; not_applied`; narrow the directory or normalize selected files separately. A dry run may still preview a larger set and never creates undo entries. On a partial failure, `completedPaths` contains only verified writes. The returned `undoTarget` is scoped to that verified subset and the current MCP process; inspect the failed path separately if `failedOperationMayHaveMutated` is true.

## 4. MCP Protocol & Installer Safety

- **MCP protocol & multi-caller concurrency**:
  - **Cancellation**: `startMcpStdioServer` registers each request's `AbortController` at queue entry (never cancelling `initialize`), propagates `signal` into write/edit/patch/maintenance/undo paths, rejects duplicate active IDs (`-32600`) without breaking original cancellation ownership, and bounds admission by batch member count (`<= 64`) and raw bytes (`<= 32 MiB`) with zero responses for overloaded notifications.
  - **Per-caller read receipts & multi-file `expectedVersions`**: MCP `read` emits a structured `readReceipt` (`{ path, version, callerId? }`) and isolates baselines per `callerId` on `ReadScope.callerBaselines` so another logical agent's write on a shared MCP dispatcher never refreshes this caller's baseline. MCP `patch` (`apply_patch`) accepts per-target `expectedVersions` (SHA-1 or `"absent"`) and `callerId` and validates all targets in preflight before touching disk.
  - **Three-state route evaluation (`src/routing.ts`)**: `evaluateEncodingRoute` classifies full file bytes plus project policy into `native_safe`, `protected_required`, or `insufficient_evidence` (never prefix-only sniffing), keeping 4 KiB/64 KiB ASCII-prefix + GBK-tail files, dual-valid `0xC2 0xA9` bytes under legacy rules, and ASCII/empty/new files in GBK/CRLF repos on the protected path.
  - **Fail-closed CLI check & honest doctor layers**: `enpin check` reports unreadable or missing paths as `READ_FAILED` (`unchecked: true`) with non-zero exit code; `enpin doctor` detects AGY project-level `.agents` MCP config shadowing and separates `protectionLayers` (`mcpRegistered`, `mcpPackageSmokePassed`, `liveHostVerification: "not_checked"`, `gitPreCommitEnforced`, `nativeToolGuard: "not_enforced_by_mcp"`).
  - **Local package-probe feedback**: Failed `doctor` package probes record a local event when diagnostics are enabled, deduplicating repeated same-stage failures on the same runtime and day. This does not check a configured host. Feedback stores no command, arguments, paths or child output; `feedback preview` stays local and never submits automatically.
  - **Tool annotations**: Mutating MCP tools (`write`, `edit`, `patch`, `fix`) declare `destructiveHint: true`; read-only tools declare `readOnlyHint: true, destructiveHint: false`.
- **Host setup adapters (`src/setup/adapters.ts`)**:
  - JSON merge updates only `command` and `args`, preserving unknown fields (`env`, `cwd`, `timeout`, permissions, extra flags) and refusing malformed or remote-URL entries.
  - Codex TOML updates surgically edit only `command` and `args`, inherit the host's approval policy by default (never injecting blanket `default_tools_approval_mode = "approve"`), respect multiline strings and `CODEX_HOME`, and refuse duplicate/inline/dotted/remote forms.
  - **Managed host routing rules (`src/setup/adapters.ts`)**: `enpin setup` installs an idempotent marker-fenced routing block (`<!-- enpin:rules:start/end -->`) into detected host instruction files (`~/.codex*/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`; opt-out via `--no-rules`), preserving existing user rules, original CRLF/LF line endings, and symlink aliases across `.codex_*` profiles. Refuses malformed partial markers, removes only the managed block on `--uninstall`, and verifies post-setup SHA-256 on `--rollback`. `enpin doctor` reports `hostRules` and `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients`.
  - Rollback verifies exact post-setup fingerprints (JSON entry SHA-256 / Codex file SHA-256 / rule file SHA-256) and refuses to overwrite files modified after setup.

## Pi edit performance check

From the repository root, run `node tools/pi-edit-gate.mjs report.json` with a new output path. An optional second argument names an extracted previous package root. Use a quiet machine with a local temporary directory. The harness uses Pi SDK tools in a separate session per implementation. Three rounds rotate and reverse the order. Each leg discards four warmups and measures 32 single-line edits. The report includes raw samples and the median and P95 of 192 edits per valid group.

The gate times Pi SDK tool execution, excluding UI rendering and model calls. It covers small UTF-8 LF and CRLF files, GBK CRLF, and UTF-8 LF files of 32 KiB and 1 MiB with a long trailing comment. A separate small UTF-8 case omits the preceding read in a reused session. Only edit execution is timed for the gate. Reading, byte checks, plugin undo and native fixture reset happen separately. Incorrect native GBK decoding excludes that group from comparison. A completed report with `passed: false` exits 1 if either percentile fails to beat native for any comparable encoding. This check does not measure model latency or establish crash durability.

## Rust sibling inference and diagnostics

For unconfigured ASCII or new files, the Rust backend excludes the target from sibling voting and prefers related extensions. Up to 16 selected siblings vote. Equal counts favor a legacy encoding over UTF-8, then the lexicographically first encoding name. Tied line endings use the configured default. The inference cache uses sibling sizes and modification times. Preserving both when replacing content can leave stale hints. Set an explicit project encoding for mixed trees. These hints never replace target-byte verification.

Set `ENPIN_PHASE_TIMING=1` before starting Rust MCP to emit cumulative count, total and average phase time to stderr. `ENPIN_PHASE_DUMP_SECS` sets the reporting interval in seconds (default 5, zero disables periodic output). Disable instrumentation for comparative benchmarks.

## Windows read-back after Rust replacement

After renaming the staged file, Rust retains the original writer while reopening the destination by name and checking its bytes. The writer allows shared reads and excludes competing opens for writing or deleting the primary stream during this check. Verification reads at most the planned byte count plus one to detect trailing data. The writer closes before the final timestamp query. This protection does not cover all races involving named streams or parent directory changes.
