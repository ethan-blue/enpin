# Changelog

English | [简体中文](./CHANGELOG.zh-CN.md)

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

## [0.3.5] - 2026-12-26

- **Pi native tool identity & always-on identity note (`#2`) (`src/index.ts`, `src/sysnote.ts`, `skills/enpin-rules/SKILL.md`, `docs/{INSTALL,COMPATIBILITY,MCP-AND-MULTI-AGENT}.md`)**: Prefixed all five overridden Pi built-in tool descriptions with `[enpin]`, added `via enpin` to `promptSnippet` and `<tool> (enpin)` to `label`, injected a compact always-on `PI_IDENTITY_NOTE` via `piSystemNoteFor` with line-level idempotency and `/enpin-init` cache refresh (while preserving `systemNoteFor(cwd) === null` in zero-config directories), and documented how Pi recognizes Enpin-backed tools.
- **Windows Gate 2 `WRITE_VERIFY_FAILED`, retries/long-paths & NTFS USN warm-read fast paths (`rust/crates/enpin-core/src/{store,lock}.rs`, `rust/crates/enpin-core/src/store/{staged_file,wal_recovery}.rs`)**: Fixed false `WRITE_VERIFY_FAILED` by skipping alternate-stream checks on stream-free FAT/FAT32/exFAT volumes and retrying only transient Windows open/share errors (`5`/`32`/`33`/`303`) without masking real mismatches or `NotFound`; hardened Windows `\\?\` extended-length path handling across staging, WAL recovery, and locks; added a write-exclusive NTFS USN warm-read validation fast path (**14×–21×** faster 4 MiB UTF-8/GBK warm reads, **~1.5×** on 1 MiB) with full-byte fallback; and added bounded Windows batch lock handle pinning while preserving cross-process lock formats and fresh per-acquisition tokens.
- **MCP transport, `--shared` daemon deadlock fix, `SEARCH_ENGINE_FAILED` & N-API fast paths (`rust/crates/enpin-mcp/src/{main,daemon,incidents}.rs`, `rust/crates/enpin-napi/src/lib.rs`, `src/{native-napi,native-client,grep-core}.ts`, `src/setup/adapters.ts`)**: Replaced work-stealing RPC dispatch with dedicated non-work-stealing pools to eliminate multi-client `--shared` deadlocks under concurrent `edit`, `invalidate_path`, and `grep`; hardened Windows named-pipe accept backlogs, BOM framing, clean peer EOF/disconnects, atomic incident logging (`MCP_PROTOCOL_ERROR`), and `ENPIN_SHARED_DAEMON=auto` stop semantics; fixed `SEARCH_ENGINE_FAILED` in Node `grep-core` (missing path → `NOT_FOUND`, `>4 KiB` patterns via `rg -f -`, non-fatal exit code 2, sliding circuit-breaker recovery); and enabled raw `.dll` N-API loading, non-blocking libuv dispatch for contended `write`/`editGeneral`, and canonical baseline keys for `apply_patch`/`undo`.
- **Watcher-trusted zero-stat hot grep, persistent `ENPINIDX` cache & Rayon deadlock immunity (`rust/crates/enpin-core/src/search.rs`)**: Added a watcher-trusted zero-stat hot-search fast path with single-lock live-validated unsettled fallback, a large-file Bloom prefilter cache, wave-parallel regex scanning, private non-symlink persistent `ENPINIDX` index caching (`0o700`/`0o600` on Unix), and Rayon deadlock immunity (**24×** faster dense 2,000-file `filesOnly` warm grep, **81×** faster no-literal regex warm grep, **3.4×** faster warm-restart index load via persistent cache).
- **Legacy alias removal (`package.json`, `src/index.ts`)**: Removed the legacy `pi-charset` / `pi-charset-mcp` npm `"bin"` shims and stopped double-registering `/charset*` Pi slash-command aliases alongside `/enpin*`.
- **Rust search & trigram index performance (`rust/crates/enpin-core/src/search.rs`)**: Added UTF-16-aware raw-byte prefiltering, parallel per-candidate stamp validation with `GetFileAttributesExW` fast path, high-byte-sharded `TrigramIndex` parallel build merge, fast-hashed trigram deduplication, single-pass UTF-16 decode + pre-sized reads, zero-allocation in-place row formatting, and single-branch candidate intersection (**1.96×** cold index build, **3.2×–6.6×** hot literal/regex/filesOnly/hit-formatting).
- **Rust encoding & codec hot paths (`rust/crates/enpin-core/src/{encoding,fast_codec,common_scripts}.rs`)**: Optimized ASCII/NUL/UTF-16 SWAR validation, `decide_family` buffer reuse, `exact_round_trip` fast paths, and codec lookup loops (**2.29×** median `classify_bytes`, **1.67×** median `classify_bytes_policy`, **1.59×** median `encode_text`, **2.07×** median `exact_round_trip`).
- **Rust store, commit & lock hot paths (`rust/crates/enpin-core/src/{store,lock}.rs`)**: Precomputed lowercase sibling-inference sort keys (**−24%** warm inference in 400-file dirs), made `FSCTL_READ_FILE_USN_DATA` lazy on warm reads and reused cached derived fields on post-commit USN upgrade (**−5% to −13%** warm reads), skipped redundant undo canonicalization (**−8%** undo), used fast handle canonicalization on non-pinned mutations, added LUT hex encoding, and validated plain lock-root directories with a single `GetFileAttributesW` probe.
- **Rust edit planner, Hashline & read-view performance (`rust/crates/enpin-core/src/{edit,hashline,read_view}.rs`)**: Added byte-table scanner skip loops, exact hand-rolled/prefiltered declaration matchers, prefix line splitting, buffer-appending ASCII FNV-1a hashing, `memchr::memmem` exact-edit search, borrowed line tables for Hashline/unified/Codex planning, and single-stream `memchr_iter` diff windows (**1.8×–2.4×** outline/symbol, **2.0×–3.7×** exact/hashline/patch planning, **up to 9.1×** `slice_lines_bounded` hashlines).
- **MCP framing, daemon IPC, N-API & TS/CLI hot paths (`rust/crates/enpin-mcp/src/{main,daemon}.rs`, `rust/crates/enpin-napi/src/lib.rs`, `src/encoding/classify.ts`, `src/edit/hashline.ts`, `src/{config,grep-core,read-view,shell-guard}.ts`, `src/edit/patch.ts`, `src/mcp/validate.ts`, `tools/enpin-cli.mjs`)**: Reused framing/event buffers and zero-copy `Cow` N-API payload borrowing (**−11% to −18%** pipelined MCP/daemon, **−13%** p50 1 MiB N-API `pi_read`); accelerated TS `classifyBuffer` (**−21% to −78%**) and `formatHashlines` (**−35%**); cached compiled `micromatch` override matchers and per-search `grep-core` classifications; short-circuited `evaluateShellGuard` before config I/O for safe commands; made `validate.ts` copy-on-write with lazy error paths; and batched `enpin check --staged` via `git cat-file --batch` (**39×** faster) plus per-directory worktree policy memoization (**−36%**).

## [0.3.4] - 2026-12-22

- Broadened npm keywords and rewrote the package description for search discoverability. Added generic encoding terms (`iconv`, `codepage`, `cjk`, `legacy-encoding`), language keywords (`japanese`, `korean`), and the `coding-agent` scenario keyword; dropped the bare `pi` keyword.
- **Edit engine & patch parser**: tightened TS Hashline echoed-prefix stripping so legitimate `HH:MM|...` lines are never mangled; fixed false `OVERLAPPING_EDITS` when deleting an unterminated last line alongside an insertion; derived `EditError.toFaultMetadata().applied` from `commitState`; aligned `STALE_READ` vs `STALE_VERSION` on TS `edit`/`apply_patch`, added failing file path for single-file multi-patch failures, strictly capped `HASH_MISMATCH` summaries to 4 KiB UTF-8 bytes, and decoded Git `core.quotePath=true` C-quoted non-ASCII diff paths; aligned Rust unified/Codex patch parsing with whole-line hunk matching, positioned pure insertions, `*** End of File` anchoring, `@@ <header>` disambiguation, strict `*** End Patch`/`*** Add File` handling, declared `@@` counts, single-pass `a/`/`b/` stripping, Hashline overlap rejection, and 120-character `HASH_MISMATCH` excerpts.
- **Search (`grep`)**: fixed Rust regex `{n,m}` quantifier literals leaking into required prefilter needles; aligned Rust `CompiledGlob` with ripgrep `!` negation and root-anchored `/` globs; merged `>2 MiB` large files in path order so indexed and `bypassIndex` scans agree under `limit`; fixed TS `filesOnly` exact-limit truncation notice and aligned non-paged sorting with byte-order path comparison.
- **MCP server, daemon & N-API**: hardened Rust JSON-RPC framing (header-prefix detection, strict `Content-Length`, bounded line reads, explicit `-32600` framing errors, duplicate-ID checks before fast-meta methods, integral-float numeric arguments, and `applied: true` on uncertain post-write errors); aligned Antigravity/client matching and Node notification/error-tag handling; added Unix daemon socket lockfile + `setsid()` + child reaper, bounded Windows pipe-drop cancellation, canonical incident client attribution, and N-API null/integer safety checks.
- **Storage, locks & undo**: refused leaf symlinks on TS `edit`/`apply_patch` paths consistently with `write`; aligned Node and Rust container lock-root fallback (`uid:<uid>`); added Windows `WAIT_ABANDONED` recovery for crashed mutex-backed claims; added non-clobbering create-only commits on macOS/Unix (`renamex_np` / `hard_link`), random Rust staging suffixes, and `STALE_READ` code parity for baseline-guarded writes.
- **CLI, config & setup**: failed closed on non-UTF-8/UTF-16 host rule and Codex TOML files with byte-exact binary rollback; detected dotted-key Codex TOML entries and JSONC Pi `settings.json`; stripped leading UTF-8 BOM from `.enpin.json`; hardened malformed `overrides` and worktree `enpin check` policy validation; skipped staged submodules/symlinks, flagged unmerged (`U`) index entries, added older-Git `core.autocrlf` fallback, walked up to 3 parent directories in `enpin hints`, expanded `~` in `core.hooksPath` via Git, and fixed `enpin check` text output for `INVALID_CONFIG`/`READ_FAILED`.
- **Encoding & streaming transcoder**: fixed Rust `decide_family` dropping valid CJK families when the 8192-byte sample cut splits a multibyte character; wired single-byte `ISO-8859-1`/`windows-1252` and `force: true` support through Rust classification and `DecodePolicy`; aligned Rust's 8192-byte NUL probe window, UTF-16 BOM invalid-body `Unknown` verdict, and `\r\r\n` LF restoration; improved kana-only Japanese disambiguation in both Rust and TS; fixed 5 `stream-transcode` bugs (unset `priorityEncoding` cross-family detection, non-candidate `fallbackEncoding` boundary extension, split UTF-16 odd-byte/surrogate buffering, 1-byte chunk GB18030 4-byte streaming, and tiny `sampleBytes <= 2` prefix guards).
- **Property tests**: added seeded TS and Rust property test suites covering classifiers, codecs, binary guards, line endings, Gate 1 policies, and streaming transcoders.
- **Read views (`outline`/`symbol`)**: ported the full multi-language TS symbol scanner to Rust (`enpin-core::read_view`) with Python docstring tracking, nested Rust comments/raw strings, JS/TS class methods and private fields, C function-pointer typedefs, Unicode identifiers, bounded minified single-line notices, and linear-time regex-scan budget & `open_braces` gating across both engines.
- **ShellGuard**: closed compound-command, `cd`-folding, heredoc-pipeline, `>|`/`&>`, PowerShell, runner-wrapper, and line-continuation bypasses while eliminating false positives on `perl -M`/`-F`, `ruby -r`, `Bun.file().text()`, Python stdout/BytesIO writes, and read-only `iconv -l`/`iconv ... | grep`.
- **Documentation & schema**: synchronized English and Simplified Chinese `CONFIG-GUIDE`, `COMPATIBILITY`, `MCP-AND-MULTI-AGENT`, `README`, and `schema/enpin.schema.json` covering all config keys, environment variables, UTF-8-native zero-config inheritance, `shellGuard` scope, and Pi direct MCP `exposure`/`toolExposure` configuration.

## [0.3.3] - 2026-12-20

- `enpin doctor` detects four-tool Pi MCP direct setups, checks entrypoints and version guidance, and flags duplicate registrations.

## [0.3.2] - 2026-12-15

- Pi direct batch reads, outlines, symbols and ranges respect the 20 KiB text budget. Verified writes expose the new version. Oversized lines produce an explicit notice.
- Rust searches that bypass the index can switch to parallel scanning for sparse matches at small result limits while retaining early exit for dense matches.

- Fixed missing JavaScript and TypeScript symbols after regular expressions and template literals in Rust outlines and symbol reads. Added recognition of local arrow functions and type aliases.
- Shortened managed routing rules and MCP descriptions. With `--client pi`, ordinary text reads now show the SHA-1 version and paginate single-file output within Pi’s 20 KiB limit.

## [0.3.1] - 2026-12-14

### Changed

- **Short MCP Tool Names (`tools/list`)**: `enpin-mcp` now advertises only short tool names in `tools/list`: `read`, `write`, `edit`, `grep`, `patch`, `check`, and `fix` (`patch` corresponds to multi-file `apply_patch`).
- **Hidden Call Compatibility & Migration**: Legacy `enpin_*` and `charset_*` tool names remain supported as hidden compatibility aliases on `tools/call`. Upgrading MCP clients may require reconnecting or refreshing tool discovery, and host permission rules should be migrated to the new short names (for example, `mcp__enpin__read`). Pi's own built-in tools (`read`, `write`, `edit`, `apply_patch`, `grep`) remain unchanged.

## [0.3.0] - 2026-12-14

- Renamed the project to Enpin. The standalone MCP server and CLI run without Pi. See the [migration guide](docs/INSTALL.md) for command, configuration and tool compatibility.

### Added & Architecture

- The Node-API addon supports reads, exact edits, search and corresponding undo operations. A synchronous lock attempt for small cached files can still block on disk I/O. Other edits can run on libuv workers. Set `ENPIN_DISABLE_NAPI=1` to disable the addon.
- Use `--shared` or `ENPIN_SHARED_DAEMON=1` for the local daemon. Compatible sessions share the search index and decoded cache while retaining independent read baselines and undo journals.
- Set `ENPIN_RECOVERY_ROOT` to a workspace with a private `.enpin-recovery` directory. Rust records writes, edits, patch deletions and move sources, EOL normalization and conversion. Creation records require `ENPIN_RECOVERY_WAL=1`.

### Performance

- Run `node tools/pi-edit-gate.mjs <report.json>`. Each sample uses a fresh path and checks the written bytes. The gate reports edit and combined read plus edit p50 and p95 for 192 measured samples after warm-up. Native GBK decoding failures are excluded. Earlier results used different reset methods and are not comparable.
- **Bounded Single-Line Dense Patch Matcher**: Rust MCP uses a bounded single-line matcher for eligible dense patches (at least 128 hunks per file). Smaller patches and unsupported inputs still use sequential matching; the text buffer is reused between replacements. Matching order, encoding, and undo semantics are unchanged.

### Reliability & Hardening

- Fixed lock files left behind when Windows uses an 8.3 short path for the temporary directory. Subsequent edits and undo can now reacquire the lock. Legacy managed Git hooks, client registrations and recovery records remain supported.
- Windows writers retain a disk claim and validate live bytes before snapshot reuse. Rust defaults to `strict` and accepts an explicit `write-through` policy.
- **CI/Release Native Gate Parity (`.github/workflows/{ci,release}.yml`, `tools/candidate-gate.mjs`)**: Builds, tests, signs (on Windows when configured), stages, and gates both `enpin-mcp` and `enpin-napi` binaries from the unmodified frozen tarball.

## [0.2.5] - 2026-12-09

### Fixed

- Lock records use Unix millisecond timestamps. Single-key operations pin file identity, and batch operations use acquisition-specific tokens to preserve replacement claims on delayed release.
- In the matched Windows NTFS benchmark, the Rust backend reduced median unchanged-write latency from 5.30 ms to 1.21 ms versus v0.2.3. Median changed writes and edits took 1.8% and 2.6% longer, respectively.

## [0.2.4] - 2026-12-08

### Fixed

- Lock claims reuse their content on repeated acquisitions for the same process and key. On one Windows machine the median isolated lock cycle was 1.07 ms with stable content and 4.68 ms with varying content.

## [0.2.3] - 2026-12-08

### Fixed & Hardened

- **Windows snapshot cache never hit + post-write cache population (rust/crates/pi-charset-core/src/store.rs)**: unified FileStamp construction between the read cache and the write path (from_win_handle_info / from_meta_and_id) so the warm cache actually hits on Windows; the cache is populated directly from the Gate 2 read-back handle with a verdict.bom == plan.add_bom guard (a written literal leading U+FEFF keeps the cached text BOM-stripped).
- **0x80 (€) misclassified as a GBK two-byte lead (rust/crates/pi-charset-core/src/encoding.rs)**: contains_gb18030_four_byte now requires a strict four-byte sequence, so the single-byte euro sign no longer forces the GB18030 path.
- **Schema minItems/maxItems parity and in-place MCP validation (src/mcp/validate.ts, rust/crates/pi-charset-mcp/src/main.rs)**: both validators enforce array bounds; Rust caches tool schemas (OnceLock), validates batch members in place, and deserializes edits/expectedVersions without re-cloning.
- **Paged search correctness and performance (rust/crates/pi-charset-core/src/search.rs)**: bypassIndex paged scans now use a parallel walk with per-worker buffers and a BTreeMap merge — the cold 300-file first page measured 282 ms serial vs 41 ms parallel (6.9x), 2.1x faster than the Node reference (86 ms); the indexed cold page (52 ms) also beats it. The bypassIndex schema description documents the tradeoff so clients can choose.

### Optimized

- **Single-pass O(1) CJK codecs (rust/crates/pi-charset-core/src/fast_codec.rs)**: per-codec lookup tables built in one pass replace the O(N x 24k) encoder scans for exact_round_trip and encode_strict, verified byte-for-byte across all 65,536 BMP code points and 6 CJK codecs; restore_line_endings_cow returns a borrowed view when line endings already match. On Windows NTFS: 1 MiB GBK read 152.6 -> 8.0 ms, write 83.8 -> 18.1 ms, 4-file patch 64.8 -> 19.1 ms.
- **Index budget as a hard peak, LRU roots, watcher resilience (rust/crates/pi-charset-core/src/search.rs)**: per-document atomic reservation while decoding (peak near the budget instead of accounting after), full single-root budget with LRU eviction, Arc<IndexedDoc> zero-clone formatting, trigram/symbol posting reclamation on tombstone, and the watcher stays active when ancestor non-recursive watches fail.
- **Lock and staging overhead (rust/crates/pi-charset-core/src/{lock,store,edit,config}.rs)**: single-canonicalize locking, single-handle open/verify/read-back on Windows, a stamp-validated sibling-inference cache, Arc-shared undo bytes, and parallel temp-file staging with sync_all across 2+ non-move patch files (std::thread::scope, RAII cleanup).
- The release workflow supports signing the Windows native binary when certificate secrets are configured.

### Added

- **Real host-client acceptance (test/pi-cli-end-to-end.test.ts, test/pi-native-bridge.test.ts)**: a real Pi CLI runs search, read, and edit against the packaged candidate with byte verification; the native bridge keeps the child process referenced while requests are pending; structuredContent.text now carries grep/read bodies so Claude Code's model-visible results include match lines.
- **Paged-grep benchmark record (test/perf/native-review-v022.mjs, test/perf/results/windows-native-review-v022.json)**: A/B/A/B matrices for read/write/edit/patch/hot grep across the installed v0.2.2 binary, the candidate, and the Node reference.


## [0.2.2] - 2026-12-08

### Fixed & Hardened

- **Strict Main-Thread Input Schema Validation on Both Backends (`src/mcp/validate.ts`, `rust/crates/pi-charset-mcp/src/main.rs`)**: Enforced full JSON Schema type, enum, required-field, unknown-key, and `additionalProperties` checks (including objects without `properties` such as `expectedVersions`, plus `edits.items` / `hashlines.items`) before scheduling, locking, or mutating disk. Rejected invalid `dryRun` types (e.g. `"true"`), invalid `normalize_eol` targets (e.g. `"banana"`), and invalid `expectedVersions` maps cleanly with `[INVALID_INPUT; not_applied]` and zero side effects, while preserving documented LLM JSON-string array and `x-single-object` coercions consistently on Node and Rust.
- **Unified Encoding & Migration Policy Across Rust and Node (`rust/crates/pi-charset-core/src/{config,encoding,common_scripts,store}.rs`, `src/encoding/classify.ts`, `src/operations.ts`)**: Ported full `.pi-charset.json` rule resolution (`ConfigResolver` with deterministic `mtime+size` revalidation, `overrides` glob specificity, `writeEncoding` migration intent, `force`, `protectUtf8`, `unmappable` policies, and unified BOM-into-GB refusal + forced BOM stripping across both backends) and aligned cross-family CJK script disambiguation (`decide_family` with L1-cached 64 KiB BMP bitmask lookup table and minimum Hanzi evidence guard).
- **Live Index Freshness, Ignore Parity & Unicode Fold Coverage (`rust/crates/pi-charset-core/src/search.rs`, `src/grep-core.ts`)**: Fixed directory move-in/move-out subtree indexing and tombstoning, nested `.pi-charset.json` re-decoding (including newly added configs and ancestor `overrides`), `.gitignore`/`.ignore` ancestor directory rules with dotfile preservation (`.github/ci.yml`), and Unicode simple-fold equivalents (`k`↔`K`, `s`↔`ſ`) across prefilter, trigram index, and Node grep without skipping CJK passes on metacharacter regexes.
- **Live Read Freshness & POSIX Mode Preservation (`rust/crates/pi-charset-core/src/store.rs`)**: `charset_read` now verifies live bytes before reusing a cached decode (eliminating stale reads after same-length external edits with restored `mtime`), and atomic temp-file replacement preserves POSIX file permission bits on Unix.
- **Bounded Resources & In-Flight Cancellation (`rust/crates/pi-charset-core/src/search.rs`, `rust/crates/pi-charset-mcp/src/main.rs`)**: Per-document atomic budget reservation on index build, exact `mem_bytes` and trigram/symbol posting reclamation on `tombstone_doc`, `WalkParallel` concurrency capped within the configured thread budget, continuous per-path read DAG node pruning, and `notifications/cancelled` propagation through `parallel_cold_scan`, `trigram_index`, and `in_memory_parallel_regex`.

### Added & Optimized

- **Pi Thin Adapter Connected to Persistent Native Rust Core (`src/native-client.ts`, `src/grep.ts`, `src/index.ts`)**: Added `NativeCharsetClient` reusing one long-lived `pi-charset-mcp` child process per Pi session with exact version handshake, `AbortSignal` → `notifications/cancelled`, crash circuit breaker, `os.tmpdir()` working directory to avoid Windows folder locks, and transparent `PI_CHARSET_ENGINE=node` fallback. Pi `grep` and embedded-C `read({ symbol })` now run on the persistent Rust core, with `/charset-status` accurately reporting active backend routing.
- **L1 BMP Lookup Table, 1-Pass Confident Classification & Read-Lock-First Hot Grep (`rust/crates/pi-charset-core/src/{common_scripts,encoding,search}.rs`)**: Replaced SipHash `HashSet` script lookups with a 64 KiB BMP bitmask table, short-circuited confident single-family classification to 1 round-trip pass (cutting 500-file `charset_check` from `163.5 ms` → `62.1 ms` and 1,500-file single-agent cold index build from `560.6 ms` → `311.5 ms` on Windows 11 NTFS), and added a `RwLock::read()` fast path for concurrent hot trigram queries (16 concurrent Agent processes steady-state p50 `3.29 ms`, p99 `7.94 ms`).
- **Real Candidate-Package CI/Release Gate & 6-Property Invariant Suite (`tools/candidate-gate.mjs`, `.github/workflows/{ci,release}.yml`, `test/review-v021-*.test.ts`, `test/pi-native-bridge.test.ts`)**: Every merge and release now stages the actual npm tarball with the prebuilt native binary, verifies binary/tarball size budgets and dual-backend handshakes, and runs all Node↔Rust differential, freshness, Pi-bridge, and 6-property invariant suites with `PI_CHARSET_REQUIRE_RUST=1` before publishing.

## [0.2.1] - 2026-12-07

### Fixed & Hardened

- **Watcher-Backed Live Search Index, `> 2 MiB` Coverage & Brace Globs (`rust/crates/pi-charset-core/src/search.rs`)**: Attached OS filesystem watchers (`notify`: `ReadDirectoryChangesW` on Windows / `inotify` on Linux) with `need_rescan` overflow recovery to `RootIndex` so externally created, modified, renamed, or deleted files (plus `.gitignore` / `.pi-charset.json` changes) are reflected immediately without dropping the trigram index. Added `large_files` sidecar coverage so `> 2 MiB` files are never silently excluded, brace glob expansion (`*.{c,h}`), and accurate Unicode `ignoreCase` handling.
- **Write, Edit, Undo & Multi-File Patch Safety (`rust/crates/pi-charset-core/src/{store,edit,lock}.rs`)**:
  - Immune to same-size restored-mtime tampering: `inspect_live_for_mutation` always verifies live bytes on disk while reusing validated snapshots so `charset_edit` reads disk once and never refreshes caller baselines.
  - Strict `callerId` baseline isolation (no fallback to shared `baselines`), real 64-bit OS `FileIdentity` (`dev`/`ino`/`nlink`) verification on `undo` (preserving journal on external conflicts, evicting whole `batch_id` groups, and refreshing identities across chained undos), and Gate 2 + read-only/symlink/hardlink enforcement on `normalize_eol` and `convert`.
  - All-or-nothing Phase 1 `charset_apply_patch` preflight blocking existing `Move` destinations, unresolvable `missing/../file` (`AMBIGUOUS_PATH`) traversals, and `UNDO_LIMIT` overflows (`Move` = 2 slots), with real `allocate_undo_id()` IDs and `[PARTIAL_COMMIT; uncertain]` reporting.
  - OS-authoritative cross-process lock-root identity (`GetUserNameW` on Windows, `geteuid`+`getpwuid_r` on Unix) instead of spoofable environment variables.
- **Single-Worker Responsiveness, Non-Blocking DAG & Admission Bounds (`rust/crates/pi-charset-mcp/src/main.rs`)**: Main thread now owns framed `stdin` reading (32 MiB body / 8 KiB header limits), eliminating `RAYON_NUM_THREADS=1` deadlocks; non-blocking `DagNode` scheduling splits one bounded thread budget into `interactive` and `bulk` Rayon pools; out-of-band `notifications/cancelled` aborts queued writes cleanly (`[CANCELLED; not_applied]`); duplicate active IDs return `-32600`; admission is capped at 64 requests / 32 MiB; directory `charset_check` reports explicit `cappedAt: 500` and `truncated`.

### Performance

- **SIMD Raw-Byte Prefilter + `WalkParallel` + Streaming `limit` Early Exit (`rust/crates/pi-charset-core/src/search.rs`)**: Pre-encodes literal/alternation needles into UTF-8 and CJK bytes (`memchr` / `aho-corasick`) to skip ~99% of non-matching files before decoding, uses `WalkParallel` with reusable per-worker buffers, and streams early-exit on small `limit`.
- **Windows 11 NTFS `A-B-B-A` Benchmarks (`RAYON_NUM_THREADS=4`, 1,500 alternating UTF-8/GBK files vs `v0.2.0` & Node)**:
  - Short `charset_read` during 8 concurrent `bypassIndex` greps: `1472.18 ms -> 1.17 ms` p50 (**1,263× faster** than `v0.2.0`, **33.8× faster** than Node); total 8-grep completion `1660.82 ms -> 579.36 ms` (**2.87× faster**).
  - `charset_grep(bypassIndex: true, limit: 1)`: `172.36 ms -> 4.21 ms` p50 (**40.96× faster** than `v0.2.0`, **9.5× faster** than Node).
  - `charset_grep(bypassIndex: true)` full 1,500-file scan: ASCII `173.69 ms -> 117.41 ms` (**1.48× faster**), Chinese GBK+UTF-8 `172.88 ms -> 123.90 ms` (**1.40× faster**, **1.34× faster** than Node).
  - Hot watcher-backed trigram search: `1.30 ms` ASCII / `1.38 ms` Chinese (**89×–113× faster** than Node) with live external-file freshness (`true` vs `v0.2.0` `false`).
  - `charset_check` (32 KiB GBK): `0.71 ms -> 0.14 ms` p50 (**5.19× faster** than `v0.2.0`, **13.0× faster** than Node); `charset_read` (`0.31 ms`), `charset_edit` (`9.04 ms`), and 4-file `charset_apply_patch` (`37.66 ms`) hold full parity with `v0.2.0` (~`62.7 MB` WorkingSet64).

## [0.2.0] - 2026-12-07

### Added & Optimized

- **Unified Native Rust Core & Standalone `pi-charset-mcp` Binary (`rust/crates/pi-charset-core`, `rust/crates/pi-charset-mcp`)**: Implemented a zero-Node standalone native Rust MCP server (~2.47 MB stripped x64 binary, prebuilt in CI for Windows x64 and Linux x64 with automatic fallback to Node.js on other platforms). Uses `encoding_rs` strict `without_replacement` APIs + dedicated strict UTF-16LE/BE codecs, Gate 1/2/3 verification, bit-identical Hashline FNV-1a hashes, Node-interoperable cross-process `wx` file locks, 4 edit modes + multi-file `apply_patch`, undo journal, and true Rayon multi-threaded concurrency.
- **In-Process Single-Pass Multi-Encoding Search & Bounded Incremental UTF-8 Trigram/Symbol Index (`rust/crates/pi-charset-core/src/search.rs`)**: Eliminates `rg.exe` subprocess storms with single-pass parallel multi-encoding search (`ignore` + `rayon`) and a 64 MiB memory-budgeted incremental trigram + symbol index (validated against live `FileStamp` on every query and invalidated immediately on write/edit/patch). Measured on native Windows 11 NTFS (`AMD Ryzen 9 7945HX`):
  - **1,500-file GBK+UTF-8 Chinese search**: Node `484.74 ms` -> Rust hot trigram **`0.369 ms` p50** (**1,313.6× faster**; 1st index build `588.10 ms`, `9.37 MiB` index / `38.67 MiB` WorkingSet64).
  - **500-file GBK+UTF-8 search**: Node `231.11 ms` -> Rust cold scan **`65.20 ms`** (**3.5× faster** with 0 index) / Rust hot trigram **`0.375 ms`** (**616.3× faster**).
  - **Startup & idle memory**: `110.69 ms` -> **`23.56 ms`** (**4.7× faster**); `49.21 MiB` -> **`5.71 MiB`** WorkingSet64 (**8.6× less RAM**).
- **Strict 50 KiB Output Budget on `outline` & Batch `charset_read` (`src/read-view.ts`, `src/mcp/server.ts`, `rust/`)**: Fixed the batch-outline budget overflow (`534,928 B` on 16 files × 300 long symbols) by enforcing hard UTF-8 byte ceilings inside both `buildFileOutline` and batch response aggregation with accurate `truncated: true` reporting.
- **Embedded-C `symbol` Direct Read (`charset_read({ path, symbol })`)**: Extracts exact function/struct/macro ranges plus enclosing `#if/#ifdef/#elif` preprocessor guards and returns all candidates on multi-branch definitions (never silently picking one). Measured on a 2,500-line GBK C module: `51,083 B` -> **`194 B`** (**263.3× fewer output bytes**), Rust cached **`0.325 ms`** (**26.1× faster** than full read).
- **Direct Native Registration in `pi-charset setup` & `doctor` (`src/setup/adapters.ts`, `tools/pi-charset-cli.mjs`)**: Automatically detects prebuilt native `bin/pi-charset-mcp-<platform>-<arch>` binaries (opt out via `PI_CHARSET_ENGINE=node`), registers direct zero-Node execution while preserving existing CLI flags, and reports `mcpEngine: "rust-native" | "node"` in `doctor --json`.
- **Node↔Rust Differential & Cross-Process Lock Interop Suite (`test/rust-differential.test.ts`)**: Verifies bit-identical Hashlines, GBK/UTF-16LE round-trips, Gate 1/mixed-EOL refusals, 50 KiB batch outline budget, `#ifdef` symbol extraction, live post-edit trigram freshness, native setup migration, and real Node vs Rust cross-process lock mutual exclusion.

## [0.1.17] - 2026-12-07

### Performance & Concurrency

- **Per-Path Concurrent `charset_apply_patch` (`src/mcp/server.ts`)**: Upgraded `write_path` to a deadlock-free arrival-order DAG `write_paths` lane that parses target paths (`path` + `moveTo`) in-memory via `parseMultiFilePatch`. Multi-file patches now serialize strictly against overlapping reads/writes while running in full parallel with reads, edits, and disjoint patches on unrelated files.
- **Parallel Ancestor Config Discovery & Zero-Sync Async Hot Paths (`src/config.ts`, `src/maintenance.ts`)**: Replaced sequential parent-directory `stat` walks in `findNearestConfig` with parallel `Promise.all` probing plus in-flight per-directory coalescing (`inFlightDirLoads`), and added non-blocking `detectProjectHintsAsync` / `inferFromProjectFilesAsync` so async read/write/edit/check hot paths avoid synchronous filesystem stalls.
- **Overlapped Cold Read/Write `realpath` & Faster Cross-Process Lock Wakeup (`src/operations.ts`, `src/file-lock.ts`)**: Overlapped `readFile` and `baselineKey` (`realpath`) in parallel via `Promise.all` on cold reads and pre-write checks, and tightened initial cross-process lock retry backoff from `5–10 ms` to `2–5 ms` (`max 40 ms`).
- **Expanded Concurrency Regression Tests (`test/concurrency-and-token-perf.test.ts`)**: Added end-to-end tests covering concurrent disjoint `charset_apply_patch` + overlapping follow-up `charset_edit` + concurrent reads over one stdio MCP process, as well as 16-way coalesced `findNearestConfig` and `detectProjectHintsAsync` parity.

## [0.1.16] - 2026-12-07

### Fixed

- **Deterministic Ordering in Async Workspace Maintenance (`src/maintenance.ts`)**: Sorted directory entries, `runQuickCharsetCheck` issue lists, and `autoFixMixedLineEndings` target paths lexicographically after bounded-concurrency async scanning so Linux/macOS/Windows always produce identical diagnostic order and deterministic partial-failure boundaries.

## [0.1.15] - 2026-12-07

### Performance, Concurrency & Token Efficiency

- **Per-Path Concurrent MCP Scheduler & 16-Way Parallel Reads (`src/mcp/server.ts`)**: Replaced the coarse global `mutatingChain` convoy barrier with a fine-grained 4-lane per-path scheduler (`read_paths`, `read_global`, `write_path`, `write_global`) and raised `MAX_CONCURRENT_READS` from `8` to `16`. Independent-file reads and writes now execute concurrently over a single `pi-charset-mcp` process without stalling each other, while same-file `read -> edit -> read` (including batch `paths[]` reads) and global operations (`initialize`, batches, `charset_apply_patch`, `auto_fix_eol`, `undo`) remain strictly linearized.
- **Batch `charset_read({ paths: [...] })` (`src/mcp/server.ts`)**: Added parallel batch reading for up to 16 files in one MCP round-trip (supporting `outline`, `ranges`, `offset`/`limit`, `hashlines`, and `callerId`) with a shared `50 KiB` bounded output budget and per-file SHA-1 baseline + `readReceipt` recording. On 10 × 500-line GBK C modules, 1 batch `outline: true` call cut output from `273,070` to `4,098` chars (**66.6× fewer response tokens**, **10× fewer MCP round-trips**, `4.8 ms` warm / `60.6 ms` cold vs `76.5 ms` sequential).
- **Sound Literal-Alternation Pass Pruning in `charset_grep` (`src/grep-core.ts`)**: Pure-ASCII regex alternations (e.g. `Motor_Ctrl|Encoder_Read|Pos_Loop`) now execute **1 `rg` pass (`["UTF-8"]`) instead of 6**, and Simplified-only CJK alternations (e.g. `标记|驱动|编码`) execute **2 passes (`["UTF-8", "GB18030"]`) instead of 6**, verified against decoded lines. Measured across 80 GBK files under 8-way concurrent grep fan-out: `873.4 ms -> 181.7 ms` (**4.81× faster**, 48 -> 8 `rg` processes).
- **In-Flight Cold-Read Coalescing (`src/operations.ts`)**: Concurrent cold reads of the same uncached file now share a single disk read, deterministic classification, DBCS decode, and SHA-1 computation (keyed by path + config generation + size + mtimeNs and evicted on invalidation). Measured 12-way cold read of a 250 KB GBK file: `75.0 ms -> 3.3 ms` (**22.95× faster**, identical shared `Buffer` instance).
- **Non-Blocking Async Workspace Scan (`src/maintenance.ts`)**: Converted `runQuickCharsetCheck` and `autoFixMixedLineEndings` from synchronous `readdirSync`/`statSync`/`readFileSync` loops to 16-way bounded-concurrency async filesystem traversal with `AbortSignal` support, eliminating event-loop stalls during concurrent MCP traffic.
- **Compacted MCP Tool Schemas (`src/mcp/server.ts`)**: Trimmed verbose MCP tool descriptions while keeping all 7 tools, 3 `antigravity/alwaysLoad` markers, `annotations`, and all parameter contracts intact: `MCP_TOOLS` dropped `7,592 B -> 4,962 B` (**−34.6%** vs `v0.1.14`, **−41.3%** vs `v0.1.12`), and the 3 `alwaysLoad` core tools dropped `4,237 B -> 2,729 B` (**−35.6%**, ~680 tokens).
- **Concurrency & Token Regression Suite (`test/concurrency-and-token-perf.test.ts`)**: Added 5 permanent regression tests covering sound alternation pass pruning, 12-way cold-read coalescing, 10-file batch `charset_read(paths[], outline: true, callerId)` + immediate `expectedVersion` edits, schema byte budget enforcement, and 16-way concurrent reads + independent edits + async `charset_check` over one real stdio MCP process.

## [0.1.14] - 2026-12-07

### Added & Improved

- **Managed Host Routing Rules in `pi-charset setup` (`src/setup/adapters.ts`, `tools/pi-charset-cli.mjs`)**: Closed the MCP-host adoption gap where Codex/Claude Code/Antigravity CLI registered `pi-charset-mcp` cleanly yet kept falling back to native PowerShell/`Get-Content`/raw `rg` (missing GBK Chinese matches). `pi-charset setup` now idempotently installs a marker-fenced routing block (`<!-- pi-charset:rules:start/end -->`) into detected `~/.codex*/AGENTS.md` (discovering sibling `.codex_*` profiles and preserving symlink aliases), `~/.claude/CLAUDE.md`, and `~/.gemini/GEMINI.md` while preserving all existing user rules and CRLF/LF line endings (opt out via `--no-rules`). `--uninstall` removes only the managed block, malformed partial markers are refused, and `--rollback` verifies post-setup SHA-256 before restoring.
- **`hostRules` Layer in `pi-charset doctor` (`tools/pi-charset-cli.mjs`, `src/setup/adapters.ts`)**: Added `inspectHostRules`, `hostRules` array, and `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients` to `pi-charset doctor` (JSON and human output) so missing host routing rules are flagged explicitly instead of showing an all-green MCP handshake alone.
- **Host-Rules Regression Matrix (`test/review-setup.test.ts`)**: Added end-to-end tests covering multi-profile `.codex*` installation, CRLF/LF and symlink preservation, `--no-rules`, idempotency, uninstall cleanup, SHA-256 tamper-safe rollback, malformed-marker refusal, and `doctor --json` before/after rule installation.

## [0.1.13] - 2026-12-07

### Security, Reliability & Observability

- **Fail-Closed `pi-charset check` on Unreadable/Missing Paths (`tools/pi-charset-cli.mjs`)**: Replaced silent `catch { continue; }` skips with explicit `READ_FAILED` (`unchecked: true`) violations and non-zero exit code `1` whenever a target file, directory, or staged Git blob cannot be inspected or read.
- **Per-Caller Read Receipts & Multi-File `expectedVersions` (`src/operations.ts`, `src/edit/apply-patch-core.ts`, `src/mcp/server.ts`)**: Added `ReadScope.callerBaselines`, optional `callerId` across `charset_read`/`charset_write`/`charset_edit`/`charset_apply_patch`, structured `readReceipt` on `charset_read`, and per-target `expectedVersions` (SHA-1 or `"absent"`) on `executeApplyPatch` / `charset_apply_patch` so logical agents sharing one MCP dispatcher cannot silently overwrite each other.
- **Pure Three-State Encoding Route Evaluator (`src/routing.ts`)**: Added `evaluateEncodingRoute` (`native_safe | protected_required | insufficient_evidence`) using full-file bytes and effective project policy (never prefix-only sniffing), with permanent counterexample regression tests in `test/review-routing-and-receipts.test.ts`.
- **Compacted MCP Metadata, AGY `.agents` Shadowing Check & Read-Only Host Hook Templates (`src/mcp/server.ts`, `tools/pi-charset-cli.mjs`)**: Tightened repetitive MCP tool descriptions and instructions while keeping all 7 tools discoverable and preserving the 3 `antigravity/alwaysLoad` markers (`allTools + instructions`: `8,924 B -> 7,872 B`, -11.8% even with `callerId`/`expectedVersions` added); enhanced `pi-charset doctor` with `.agents` project shadowing detection and explicit `protectionLayers` (`mcpRegistered`, `mcpHandshakeVerified`, `gitPreCommitEnforced`, `nativeToolGuard`); added read-only `pi-charset hook-config --client <codex|claude|agy>`.

## [0.1.12] - 2026-12-07

### Fixed & Optimized

- **Full-Width 64-Bit `BigInt` Cache Identities (`src/encoding/file-stamp.ts`, `src/encoding/classify.ts`, `src/config.ts`, `src/operations.ts`)**: Kept `(dev, ino)` as exact `bigint` across classification, config, sibling-inference, and read caches (collecting `{ bigint: true }` stats everywhere and rejecting imprecise `> 2^53` numeric identities loudly), preventing adjacent high-inode collisions such as `1152921504606846976` vs `1152921504606846977`.
- **Stale-Session Queued & Pre-Rename Write Guard (`src/operations.ts`, `src/index.ts`)**: Rejected writes whose session epoch was invalidated while queued or immediately before each `rename` submission (including retries, with zero intervening awaits) via `STALE_PLAN` (`not_applied`) without misreporting an already-submitted `rename` as unapplied.
- **Single-File `wx` Cooperative Lock Interoperable with `v0.1.11` (`src/file-lock.ts`)**: Replaced directory+file lock claims with a single exclusive `open(claimPath, "wx", 0o600)` claim at the exact `v0.1.11` `<lockRoot>/<hash>.lock` path (preserving mutual exclusion with legacy `v0.1.11` processes), cached root creation while always re-validating live root type/ownership/permissions, closed claim FDs before callbacks, and verified full owner bytes + exact 64-bit `BigInt` `(dev, ino)` on release.
- **Validated No-Op Write Fast Path & Accurate Pi/MCP Outcomes (`src/operations.ts`, `src/index.ts`, `src/mcp/server.ts`)**: Combined one adjacent duplicate preflight `lstat` (preserving `fh.sync()` and default Gate 2); returned `applied: false, changed: false, verified: true, committed: false` for byte-identical existing writes after all version/encoding/permission/identity/cancel/session checks pass (preserving `mtime`/`ino` and eliminating 100% of retained no-op undo bytes, while still creating missing empty files); isolated per-invocation Pi `write` outcomes + `AbortSignal` propagation across concurrent calls; distinguished pure no-op `charset_apply_patch` from moves/updates/adds/deletes.
- **Windows NTFS ABBA Benchmark & Regression Suite (`test/review-write-hardening.test.ts`, `test/perf/compare-write.mjs`, `.github/workflows/write-performance.yml`)**: Verified on Windows `D:` NTFS (62 pooled raw samples per variant/workload vs `v0.1.11`): 32 KiB changed write **8.053 → 7.512 ms** (-6.7% p50, -11.4% p95), 1 MiB changed write **19.218 → 18.119 ms** (-5.7% p50), 32 KiB no-op **7.961 → 3.335 ms** (2.39× faster, undo bytes `1.18 MB → 0 B`), 1 MiB no-op **19.045 → 11.842 ms** (1.61× faster, undo bytes `33.55 MB → 0 B`).

## [0.1.11] - 2026-12-06

### Security & Reliability Hardening

- **Same-User Cross-Process Cooperative File Locks (`src/file-lock.ts`, `src/operations.ts`, `src/edit/apply-patch-core.ts`, `src/journal.ts`)**: Added atomic per-canonical-path `mkdir` + `owner.json` token cooperative locking across all mutating entrypoints (`write`, `edit`, `apply_patch`, `normalize_eol`, `auto_fix_eol`, `convert`, `undo`). Never steals locks blindly by age (`LOCK_BUSY` on timeout), verifies owner token on release, enforces strict sorted multi-path ordering via `AsyncLocalStorage` (`LOCK_INVARIANT_FAILED` on recursive/out-of-order re-entry), and checks `AbortSignal` while waiting.
- **Non-Regular File Rejection & Pre-Unlink `dev/ino` Identity Verification (`src/operations.ts`, `src/edit/apply-patch-core.ts`, `src/journal.ts`)**: Rejected all non-regular targets (symlinks, directories, FIFOs, sockets, devices) before reading or replacing without forging journal entries; added `assertSafeRegularFileForDelete` before `apply_patch` Delete/Move unlinks and created-file undos (re-checking regular file, single link, writable permissions, `dev/ino` identity, and exact bytes); fixed Gate 2 `WRITE_VERIFY_FAILED` metadata to report `applied: true, verified: false, outcome: "uncertain"`; surfaced structured `completedCount` / `batchId` partial-failure faults across `apply_patch`, `auto_fix_eol`, and `undoBatch`.
- **MCP Cancellation, Batch Admission Control, Duplicate-ID Guard & Accurate Annotations (`src/mcp/server.ts`, `src/maintenance.ts`, `src/faults.ts`)**: Registered `AbortController` at queue entry (never cancelling `initialize`) so `notifications/cancelled` aborts queued writes before disk mutation (`CANCELLED`, `not_applied`); rejected duplicate active request IDs (`-32600`) without breaking original cancellation ownership; bounded JSON-RPC batches by member count (`<= 64`) and raw bytes (`<= 32 MiB`) with zero responses for overloaded notifications; set `destructiveHint: true` on all mutating MCP tools; replaced plain `Error` throws in `src/maintenance.ts` with typed `CharsetFault` so expected rejections record zero internal incidents.
- **Hardened Host Setup Adapters, Non-Escalating Codex Config & Verified Rollback (`src/setup/adapters.ts`, `tools/pi-charset-cli.mjs`)**: Preserved unknown fields and caller flags (`--encoding`/`--eol`/`--prefer-legacy`/`--hashlines`/`--auto-commit`/`--cwd`) during JSON and Codex TOML updates; stopped injecting blanket `default_tools_approval_mode = "approve"` (inherits host approval policy unless user explicitly configures one); parsed multiline TOML strings/arrays accurately, respected `CODEX_HOME` vs isolated `homeDir`, refused malformed/duplicate/inline/dotted/remote entries, resolved default MCP path via `fileURLToPath`, and added fingerprint/SHA-256 verified rollback that refuses to overwrite externally modified configs.

### Fixed & Optimized

- **Strict Unified Diff Parser (`src/edit/patch.ts`)**: Tracked remaining declared `oldCount`/`newCount` inside unified hunks so body lines starting with `--- ` or `+++ ` no longer prematurely split files, and strictly rejected mismatched hunk counts, invalid `0,N` ranges, unsafe integer overflows, and malformed unified-looking headers instead of silently falling through to Codex hunks.
- **Bidirectional `SourceLines` + Last-Span Cache (`src/edit/hashline.ts`)**: Eliminated pathological 255-line checkpoint rescans on reverse, repeated, and lookahead access by scanning forward/backward from the nearest of `{ cursor, prevCheckpoint, nextCheckpoint/EOF }` with an O(1) `lastSpan` cache. Verified in Windows ABBA benchmarks (`test/perf/review-line-access.mjs`): 50k-line CRLF reverse sweep **23.5× faster** (`48.89ms → 2.08ms`), 50k worst-case repeated lookup **142.7× faster** (`91.03ms → 0.64ms`), 5k multiline C functions outline **1.80× faster** (`17.73ms → 9.83ms`), and forward sweep flat (`1.12ms → 1.11ms`).
- **Comprehensive Review Verification & Bilingual Docs**: Added 9 dedicated test suites (`test/review-*.test.ts`), 2 reproducible ABBA benchmark drivers (`test/perf/review-line-access.mjs`, `test/perf/review-io.mjs`), and bilingual safety/invariants/performance docs (`docs/WRITE-SAFETY.md`, `docs/REVIEW-INVARIANTS.md`, `docs/REVIEW-PERFORMANCE.md` and `docs/zh-CN/` counterparts).

## [0.1.10] - 2026-12-06

### Changed & Optimized

- **186× Faster Repeated-Context Patch Planning & 1/3,300 Sparse Line-Index Memory (`src/edit/patch.ts`, `src/edit/hashline.ts`, `src/edit/plan.ts`, `src/read-view.ts`)**: Replaced quadratic overlapping context re-matching with linear line-comparison counting (24,001-line repeated patch planning: **266.8 ms → 1.42 ms**; ordinary short patches: **1.97 ms → 1.44 ms**). Replaced dense per-line span tables with a sparse 256-line checkpoint `SourceLines` index (1,000,000-line retained JS heap: **71 MiB → ~22 KiB**). Added native `git apply` byte-for-byte parity tests (`test/git-patch-parity.test.ts`), exhaustive planner property tests (`test/planner-properties.test.ts`), and reproducible workload benchmarks (`test/perf/patch-workloads.mjs`).
- **Unified Runtime Core, Smaller Tarball & Zero-Vulnerability Dev Baseline (`tools/runtime.mjs`, `tools/charset-core.mjs`, `tsconfig.build.json`, `package.json`)**: Deduplicated CLI/MCP/scanner runtime loading and classifier logic (net −153 lines across `src/` & `tools/`), omitted comments from compiled `dist/` files (tarball **581.7 kB → 566.7 kB**), and upgraded devDependencies Pi host to `1.8.0` (**0 npm audit vulnerabilities** across both production and development dependency trees while retaining Pi `0.84` / `1.4` / `1.7` compatibility CI).

### Fixed

- **Strict `restoreLineEndings(..., "LF")` Idempotence on `\r\r\n` (`src/encoding/line-endings.ts`)**: Collapsed `\r+\n` to `\n` in one pass so repeated LF normalization is strictly idempotent and leaves zero residual CRLF pairs.
- **Same-Extension Sibling Isolation in Mixed Repositories (`src/config.ts`)**: When same-extension-group siblings exist (e.g. legacy GBK `.c`/`.h`), zero-config sibling voting now uses that extension group exclusively instead of letting unrelated UTF-8 docs/configs (`README.md`, `package.json`, `.ts`) outvote legacy source files.
- **Full-File Classifier Consistency & Bounded Read Cache (`src/encoding/classify.ts`, `src/operations.ts`)**: Keyed file classification cache by candidate order, discarded sampled families that fail full-file lossless round-trip, and bounded the entry count of `decodedReadCache` for tiny/empty files.
- **Hardened Fragmented MCP Stdio Framing (`src/mcp/framing.ts`, `src/mcp/server.ts`, `test/mcp-framing.test.ts`)**: Extracted a dedicated streaming frame decoder supporting fragmented NDJSON and `Content-Length` messages with a 32 MiB message cap, 8 KiB header cap, and deterministic error shutdown on invalid lengths or truncated frames.

### Added

- **Deterministic Invariant Property Test Suite (`test/invariants-properties.test.ts`)**: Encoded all major historical bug classes and implicit invariants as deterministic reproducible property tests (8-encoding lossless round-trip, EOL detection & idempotence, non-destructive/zero-orphan-dir failure, exact bit-for-bit undo inverse, adversarial shell-guard termination, and mixed-repo sibling isolation).

## [0.1.9] - 2026-12-06

### Added

- **Standard MCP Tool Annotations (`src/mcp/server.ts`)**: Declared MCP `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint: false`) across all 7 tools (`charset_read`, `charset_grep`, `charset_check` marked read-only & non-destructive; all tools marked strictly local `openWorldHint: false`).
- **Codex `default_tools_approval_mode` Auto-Config & `doctor --fix` Upgrade (`src/setup/adapters.ts`, `tools/pi-charset-cli.mjs`)**: `pi-charset setup` and `mcp-config` now emit `default_tools_approval_mode = "approve"` under `[mcp_servers.pi-charset]` (preserving explicit user-configured values and exact rollback), and `pi-charset doctor` detects older Codex entries missing `default_tools_approval_mode` as `degraded` so `doctor --fix` upgrades them seamlessly for `workspace-write` / `codex exec`.
- **9-Encoding Adversarial & Protocol Hardening Matrix (`test/adversarial-matrix.test.ts`)**: Added end-to-end stdio MCP verification covering 9 encodings (including 4-byte GB18030 `𠮷`/`𠀀`/`€`, Big5, Shift_JIS, EUC-KR, UTF-16LE/BE BOM, UTF-8 BOM/plain), atomic 5-encoding multi-file `apply_patch` + batch undo, zero-orphan-directory rejected writes, `Content-Type`-first multi-header framing, concurrent read/write linearization, and short-GBK ambiguity regression.

### Fixed

- **Short-GBK Cross-Family Scoring & Single-Family Ambiguity (`src/encoding/classify.ts`)**: Eliminated EUC-KR Hangul+Hanja double-counting above 100% total weight by scaling the Hanzi term by `(1 - hangulRatio)` when Hangul is present and raising the 8+ syllable common-Hangul threshold to `0.35`, and narrowed `crossFamilyAmbiguous` strictly to encoding families that actually pass lossless round-trip (eliminating false ambiguity rejections on short GBK files while preserving GBK-with-kana, Big5, Shift_JIS, and EUC-KR accuracy).
- **Zero-Config UTF-8-Native Format Guard (`src/config.ts`)**: Prevented zero-config sibling inference from inheriting legacy CJK encodings from unrelated `.c`/`.h`/`.txt` siblings onto new or pure-ASCII UTF-8-mandated formats (`.json`, `.toml`, `.yaml`, `.yml`, `.ts`, `.tsx`, `.mjs`, `.rs`, `.go`, `.md`, `.svg`), while preserving existing legacy files and explicit `.pi-charset.json` rules.
- **Readers-Writer Concurrent MCP Dispatch & Multi-Header Framing (`src/mcp/server.ts`)**: Replaced global FIFO serialization with a Readers-Writer barrier allowing up to 8 concurrent read-only calls (`charset_read`, `charset_grep`, `charset_check`) with linearizable write-after-read / read-after-write ordering, atomic stdout frame serialization, LSP/MCP `Content-Type`-before-`Content-Length` header support, 32 MiB frame bounds checking, and corrected the `charset_read` missing-path fault operation tag (`"read"`).
- **Zero-Orphan-Directory Non-Destructive Write (`src/operations.ts`, `src/mcp/server.ts`)**: Deferred `mkdir(dirname, { recursive: true })` until after `expectedVersion`, Gate 3, Gate 1, NUL checks, and `STALE_READ` all pass.
- **Lazy DBCS Encodability Bitset & Fast ASCII-Run DFA Scan (`src/encoding/fast-codec.ts`)**: Deferred the 65,536-iteration `bmpEncodable` table build until first write/edit check (eliminating unnecessary warm-up work on read/classify/grep paths) and hoisted an inner ASCII-run loop in `fastExactRoundTrip`.
- **Windows `.cmd`/`.ps1` CLI Discovery (`src/setup/adapters.ts`)**: Replaced slow `spawnSync("--version")` probing in `probeBinary` with direct `PATH`/`PATHEXT` resolution (including `.cmd`/`.bat`/`.ps1` on Windows), fixing `cliPath: null` false negatives for `pi`, `codex`, and `claude` on Windows and speeding up `pi-charset doctor`.

## [0.1.8] - 2026-12-06

### Added

- **Unified Typed Fault Contract (`src/faults.ts`)**: Replaced ad-hoc string errors across core I/O (`src/operations.ts`), edit/patch diagnostics (`src/edit/diagnostics.ts`), and MCP (`src/mcp/server.ts`) with typed `CharsetFault` / `FaultMetadata` (`code`, `category`, `phase`, `outcome`, `retryable`, `actionHint`) and a consistent machine-readable MCP error envelope (`status: "failed"`, `error`, `applied`, `verified`, `committed`, `outcome`, `actionHint`) on every failure branch.
- **Privacy-First Local Incident Recorder (`src/diagnostics/incidents.ts`) & `pi-charset feedback`**: Integrated a zero-network, bounded, allowlist-only local diagnostic recorder (never records source code, paths, raw exception strings, prompts, or secrets; ignores expected operational rejections; deduplicates across independent OS processes with daily slot caps, 14-day retention pruning, fingerprint tamper verification, and safe fallback on filesystems without hard-link support; disable via `PI_CHARSET_DIAGNOSTICS=0`). Added `pi-charset feedback list | preview <fp> | issue-url <fp> | prune | clear`.
- **Host Adapter Registry & One-Command `pi-charset setup` (`src/setup/adapters.ts`)**: Added idempotent, atomic, non-destructive setup, `--dry-run`, `--uninstall`, and `--rollback` for Codex (`~/.codex/config.toml`), Antigravity (`~/.gemini/config/mcp_config.json`), Claude Code, and Cursor using permanent absolute `node` + `pi-charset-mcp.mjs` entrypoints (preserving all third-party MCP servers and refusing to overwrite invalid JSON), paired with an isolated temp-dir synthetic GBK+CRLF `read`/`edit`/`undo` smoke test.
- **Upgraded `pi-charset doctor --json` / `--fix` & Selective AGY `_meta`**: `doctor --json` now reports Node compatibility, live MCP smoke verification, honest per-client status (`not_installed` / `unregistered` / `registered` / `handshake_verified` / `degraded`), Git hook enforcement, and local diagnostics state; `doctor --fix` repairs only broken `pi-charset`-owned MCP entries. Added selective `_meta: { "antigravity/alwaysLoad": true }` to the 3 high-frequency core MCP tools (`charset_read`, `charset_edit`, `charset_grep`).
- **Cross-Process & Windows Path Hardening Tests**: Added independent multi-OS-process `pi-charset-mcp` concurrency tests (`expectedVersion` across separate processes), complex Chinese/space/parenthesis/bracket path tests, full privacy/dedup/retention tests, and isolated `HOME` adapter setup/rollback tests (`test/diagnostics-incidents.test.ts`, `test/setup-adapters.test.ts`, `test/cross-process-and-faults.test.ts`).

## [0.1.7] - 2026-12-06

### Fixed

- **P0 — Compiled ESM delivery (`dist/`) for installed `node_modules/` packages**: Compile all Pi-independent core + MCP + CLI modules into standard Node ESM under `dist/` (`tsconfig.build.json`, `tools/build.mjs`) and mark Pi peer dependencies as optional in `peerDependenciesMeta`, eliminating `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` after `npm install pi-charset` / `npx -p pi-charset pi-charset-mcp` and cutting standalone install footprint from ~131 packages to direct runtime dependencies only. Added an automated isolated `node_modules/pi-charset/` tarball install + stdio MCP handshake + GBK read/edit/write smoke gate to `tools/check-release.mjs`.
- **P1 — Zero-side-effect `dryRun: true` undo & strict boolean validation**: `undoWrite(..., { dryRun: true })` and `charset_fix(action="undo", dryRun=true)` now perform read-only verification without modifying disk, consuming journal entries, or mutating baselines; non-boolean safety flags (e.g. `dryRun: "true"`) are rejected with `[INVALID_INPUT; not_applied]`.
- **P1 — Pre-write NUL guard & Gate 2 before `autoCommit`**: `encodeForWrite` now rejects NUL-bearing content before touching disk (shared across `write` and `apply_patch add`), and `writeEncodedLocked` / `apply_patch add` now verify Gate 2 BEFORE calling `autoCommit` so unverified or tampered writes never enter Git history.
- **P1 — Safe Git `autoCommit` pathspecs & index preservation**: All Git mutations in `src/journal.ts` now pass `--literal-pathspecs` (preventing bracket filenames like `motor[1].c` from glob-matching `motor1.c`), skip `autoCommit` safely when a target file already has user-staged changes (preserving partial staging), and snapshot/restore exact index stage entries on commit/hook failure without affecting other staged work.
- **P1 — True Git staged-blob checking, Chinese/special paths & `core.hooksPath`**: Rebuilt `tools/pi-charset-cli.mjs` directly on the compiled shared core (`dist/`, eliminating CLI/core classifier drift). `pi-charset check --staged` now reads actual index stage-0 blobs via `git diff --cached --raw -z` + `git cat-file blob` (honoring `.gitattributes` `text`/`eol`/`working-tree-encoding` and non-ASCII/Chinese filenames without quoting or trimming bugs), and `pi-charset install-hook` now resolves active `core.hooksPath` before falling back to `--git-common-dir`.
- **P1 — Shell guard infinite-loop fix**: Handled single `<` input redirections, here-strings (`<<<`), fd redirections (`0<`), and process substitutions (`<(...)` / `>(...)`, inspecting nested commands) with an unbreakable loop-progress invariant in `src/shell-guard.ts`, and short-circuited `shellGuard: "off"` before parsing.
- **P1 — `apply_patch` Move source re-verification before unlink**: Re-checks source file `lstat` identity and exact bytes immediately prior to unlinking so external modifications landing during the move window are preserved rather than deleted.
- **P2 — Gate 2 known-encoding verification, strict output budgets, Pi `read` `outputSchema`, `grep` error propagation & EUC-KR coverage, MCP JSON-RPC hardening**: Stopped `verifyWritten` from re-guessing UTF-8 against known GBK targets (eliminating false failures on GBK `"漏"` `c2 a9`); enforced strict byte budgets even on 1 MiB single-line files across MCP `charset_read` and Pi/MCP `ranges`; aligned Pi `read` `structuredContent` with Pi 1.4.0's `readOutputSchema`; propagated ripgrep syntax/execution failures explicitly (`status: "failed"` / `isError: true` / thrown error) and fixed zero-config ASCII/regex search across `EUC-KR`/`Big5`/`Shift_JIS`/`EUC-JP`; added JSON-RPC 2.0 envelope validation, per-request error isolation, `notifications/cancelled` aborts, bounded request queue, and clean stdout backpressure drain on EOF.

### Added

- Add request-level `expectedVersion` optimistic concurrency on `charset_write` / `charset_edit` (safe across multiple logical agents sharing one MCP instance) and machine-readable `structuredContent` (`applied`, `verified`, `committed`, `undoId`, `version`, `encoding`, `bom`, `eol`, `bytesOnDisk`) across MCP tools.
- Add `pi-charset --version`, `pi-charset doctor`, `pi-charset explain <file>`, `mcp-config --help` / `--client cursor|windsurf` / `--local`, and strict CLI option validation.

## [0.1.6] - 2026-12-06

### Added

- Add same-core zero-dependency stdio MCP server (`src/mcp/server.ts`, `tools/pi-charset-mcp.mjs`, `bin.pi-charset-mcp`) exposing `charset_read`, `charset_write`, `charset_edit`, `charset_apply_patch`, `charset_grep`, `charset_check`, and `charset_fix` so Codex, Antigravity, Claude Code, and Cursor run on the exact same Pi-independent core (`src/grep-core.ts`, `src/edit/paths.ts`, `src/edit/apply-patch-core.ts`) with **zero `.pi-charset.json` files required** (supports pure zero-config mode plus optional CLI flags `--encoding`/`--eol`/`--prefer-legacy`/`--hashlines`/`--auto-commit` and `PI_CHARSET_*` env vars, MCP `initialize.instructions`, `resources/list` & `prompts/list` probes, JSON-RPC batch arrays, `EPIPE` safe exit, and defensive LLM `file_path`/JSON-string argument coercion).
- Add opt-in `preferSourceOverUtf8` config/override option (and JSON Schema + CLI parity) to prevent tiny BOM-less GBK headers whose bytes accidentally satisfy UTF-8 grammar from being hijacked as UTF-8.
- Add `pi-charset install-hook [--strict-eol] [--force]` (worktree-safe Git `pre-commit` gate installer) and `pi-charset mcp-config [--client codex|antigravity|claude|generic]` to `tools/pi-charset-cli.mjs`, plus bilingual multi-agent guide (`docs/MCP-AND-MULTI-AGENT.md` / `docs/zh-CN/MCP-AND-MULTI-AGENT.md`).

### Fixed

- Fix `tools/charset-core.mjs` to honor an explicitly declared multi-byte `sourceEncoding` directly when it round-trips losslessly (matching `src/encoding/classify.ts` and preventing short GBK comments from being misclassified as `EUC-KR` by `pi-charset check`).

## [0.1.5] - 2026-12-06

### Changed

- Slim and consolidate shared core plumbing across `src/` and `tools/` (net −125 production lines with zero API or behavior regressions): unify project-hint discovery onto one stamp-validated cached `detectProjectHints` in `src/config.ts` (**42× faster** warm lookups), share BOM/lock/workspace-scan helpers across `src/operations.ts` and `src/maintenance.ts`, unify sync/async `rg` executable discovery in `src/grep.ts`, share CLI argument tokenization across `src/scaffold.ts` and `src/index.ts`, cache per-directory config lookup in `tools/pi-charset-cli.mjs`, fix single-entry raw-size gating in `decodedReadCache` so 2.2 MiB GBK files hit warm cache (**0.04–0.06 ms**, **166×–254× faster**), and upgrade `formatHashlines` and anchor verification (`src/edit/hashline.ts`) to single-pass zero-slice `lineHashRange` scanning (**19.7 ms** for 100k lines).
- Unify `tools/scan-encoding.mjs` and `tools/pi-charset-cli.mjs` onto one shared classifier/EOL/hint module (`tools/charset-core.mjs`, eliminating duplicate classifier drift and adding UTF-16 lone-surrogate & CJK cross-family parity to the CI gate); upgrade `decodedReadCache` into a unified `read` + `edit` snapshot cache (`loadSnapshot` reuses fresh `read` buffers); stream `formatLineRanges` without full-file `LineSpan[]` allocation (O(1) memory, stops at max requested line); extend `locale: "en"` across Gate 3, `/charset-status`, and `/charset-undo`; unwrap outer Markdown fences in `edit(patch)` and `apply_patch`; add proactive `[EOL: MIXED]` hints on `read`, `$schema` links to `examples/*.jsonc`, and smart mixed-repo UTF-8 redirect pass-through in `shellGuard`.
- Count distinct, encoding-verified grep matches toward the result limit.
- Use one exact edit plan for preview and execution in all encodings. Repeated or overlapping matches are rejected; fuzzy normalization is no longer applied. A no-op does not overwrite the file.
- Bind edits to a per-session observed version and immutable snapshot, preserving encoding, BOM, line endings, and untouched bytes. Reject stale previews, unsupported links, and unencodable replacements before writing.
- Return bounded source hints and distinguish pre-replacement errors from uncertain or failed post-replacement verification.
- Decode only the lines a search prints or verifies and classify hit files without the exhaustive candidate list; the first search over a legacy-encoded tree is about 3.5× faster with byte-identical output. ASCII-only hit lines skip classification and file access entirely, which also surfaces them in text whose encoding cannot be determined.
- Compile zero-allocation DBCS round-trip DFA, BMP encodability bitsets, flat `Uint16Array` encoder, proven-clean native ICU `TextDecoder` decode, and exact raw byte-splicing for edits (`src/encoding/fast-codec.ts`); 1 MiB GBK edit drops to **18.5 ms** (10 MiB GBK 879 → **132.8 ms**, 10 MiB UTF-8 415 → **67.6 ms**); lazily build `COMMON_HAN`, window large-file edit diffs, and reuse ripgrep's verified line text without extra ConHost overhead on Windows (tying native `grep` at ~17 ms on UTF-8 trees and running 3.2× faster on GBK trees).
- Run the encoding search passes concurrently with sound encodability pass pruning (skipping non-UTF-8 passes that cannot represent caseless non-ASCII literal characters, cutting 2,000-file mixed-encoding search to **142 ms**) and stop remaining passes once one fills the limit: a regex over a 2,048-file tree 463 → 271 ms, a Chinese literal over a GBK tree 109 → 34 ms.
- Compress all 5 registered tool schemas (`read`, `write`, `edit`, `apply_patch`, `grep`) and `ENCODING_NOTE` so total per-turn prompt overhead drops **−50.3%** (6,068 → 3,016 chars; **−27.4% smaller than Native Pi's 4 tools**, and still **−21.4% smaller** even with `ENCODING_NOTE`).
- Classify legacy bytes narrowest-first with an early stop, reuse that verdict for the read and write plans, and cache sibling inference per directory: zero-config reads of legacy files are about 4× faster, and repeated reads inside a legacy directory about 50× faster.

### Added

- Add zero-config "install & forget" upgrades: auto-search all encodable East Asian CJK families (GB18030 / Big5 / Shift_JIS / EUC-KR / EUC-JP) in zero-config `grep` with zero extra passes for Simplified Chinese via encodability pruning; auto-inherit declared encoding/EOL from `.editorconfig`, `.gitattributes`, `pom.xml`, and `CMakeLists.txt` in zero-config mode; add write-through hot caching after verified >=64 KiB `edit` commits for instant chained edits; expand Gate 1 typographic replacement hints (40+ symbols) and majority-EOL recommendations; add one-command `/charset` health check & `/charset fix` batch auto-repair (with atomic `/charset-undo`) plus a once-per-session `U+FFFD` shell mojibake auto-hint.
- Add nanosecond-stamped 16 MiB decoded-read cache (`src/operations.ts`, `src/encoding/file-stamp.ts`, **300×+ faster** cached 2 MiB GBK reads at **0.036 ms**), pure-ASCII C++ fast paths in `fastEncodeDbcs`/`fastCanEncodeAll` (**14× faster**), zero-alloc no-op `restoreLineEndings` (**7× faster**), and C++ UTF-16LE/BE EOL detection (`src/encoding/line-endings.ts`), plus reproducible perf/eval harness `test/perf/eval-benchmark.test.ts`.
- Add controlled maintenance & observability commands (`src/maintenance.ts`): `/charset-explain <path>` (full decision trace + `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` project hints), `/charset-normalize-eol <path> --to crlf|lf [--dry-run]`, and `/charset-convert <path> --to <encoding> [--bom|--no-bom] [--dry-run]` (Gate 1/2 verified + `/charset-undo` journaled), non-UTF-8 `details.charset` metadata & TUI badge on `read`, unified machine-readable error codes (`[GATE1_UNMAPPABLE; not_applied]`, `[MIXED_EOL; not_applied]`, `[STALE_READ; not_applied]`, etc.), `locale` (`"auto" | "en" | "zh-CN"`), and Gate 1 `@L<line>:<col>` + safe ASCII replacement suggestions for common LLM typography characters.
- Add exact `[..endLine]` block ranges and `offset`/`limit` pagination to `read(outline=true)`, aggregated multi-file pre-flight diagnostics to `apply_patch`, zero-config parent-directory sibling fallback (up to 3 levels) for newly created subdirectories, `force: true` single-byte encoding search in `grep` (e.g. `windows-1252`), IDE JSON Schema (`schema/pi-charset.schema.json`), and team CI/pre-commit gate CLI (`tools/pi-charset-cli.mjs` / `npx pi-charset check --staged --strict-eol`).
- Add `shellGuard` (`"block"` | `"warn"` | `"off"`, default `"block"` when `.pi-charset.json` applies or when targeting non-UTF-8 files/directories in zero-config mode) via Pi's `tool_call` hook: blocks encoding-bypassing shell commands (`python -c` file writes / `chardet`, `iconv`/`dos2unix`, `sed -i`/`perl -pi`/`awk -i inplace`, `node -e` `writeFile*`, PowerShell `Set-Content`/`Out-File`/`[IO.File]::WriteAll*`, and source-file heredoc/echo redirects) before execution while allowing builds, tests, git, and read-only scripts.
- Four encoding-safe editing modes on `edit` (`edits` Search/Replace, `hashlines` content-addressed line anchors with post-edit updated-anchor feedback, OMP anchor dialects, echoed-prefix absorption, shift-aware `HASH_MISMATCH` recovery, and `NOOP_LOOP` guard, `patch` supporting unified diff / Codex hunks / Aider `SEARCH/REPLACE` blocks, and `wholeFile`), plus multi-file `apply_patch` (Codex `*** Begin Patch` including `*** Hashline File:`, Aider multi-file `SEARCH/REPLACE`, and `diff --git`) with all-or-nothing pre-flight validation, deadlock-free sorted path locking, and `/charset-undo` support for added and deleted files.
- Token-efficient views on `read` (`outline: true` structural symbol outlines with `<line>:<2-hex>|` anchors supporting multi-line signatures, nested constructs, C++ class constructors, C/C++/TS/JS/Python/Java/Go/Rust/SQL/Proto/Lua/Ruby/Elixir/CMake/CSS/Markdown/config, and immunity to block comments, multi-line JS templates, Go/Rust/C++ raw strings, Java text blocks, Python docstrings, and Markdown fences; plus `ranges: [[start, end], ...]` single-pass multi-slice reads, cutting large-file navigation/inspection tokens by **17×–42×**) and `grep` (`filesOnly: true` file+count discovery and `hashlines: true` direct-to-edit anchors).
- `/charset-undo`: session-scoped undo (32 MiB bounded) with atomic batch undo for multi-file `apply_patch` (all-or-nothing `lstat` + writability + hash pre-flight verification across updates, adds, deletes, and moves under sorted path locks), supporting `list`, `b<batch>` / `batch:<batch>`, `#<id>`, and `<path>` (without shadowing filenames like `b1` or `12`), plus out-of-order and external-edit refusal guards.
- `autoCommit` option: after a verified write, commit only that file to git with a path-limited commit.

### Fixed

- Achieve 100% native Pi tool parity across `read`, `write`, `edit`, `apply_patch`, `grep`, and `bash`/`powershell`: keep `read` `structuredContent` synchronized after `hashlines`/`outline`/`ranges`/notes, skip hash-tagging on `firstLineExceedsLimit` errors, support `file_path` alias and macOS NFD/curly-apostrophe/AM-PM path resolution in `read`/`write`, coerce JSON-stringified/single-object `hashlines` and `ranges` (including alongside explicit `undefined` keys), scope `NOOP_LOOP` detection to session epoch, emit empty-line anchors on empty-string Hashline replacements, colorize expanded `edit` diffs via `renderDiff`, honor `ctx.cwd` and `~`/`@path` expansion in `grep`, expose `constrainedSampling` and `renderShell: "self"` on `apply_patch` (plus Gate 2 verification and updated-hashline feedback on `Move`), forward `shellPath` and `commandPrefix` when `transcodeBash` is enabled, and upgrade `shellGuard` to a quote- and heredoc-aware command segmenter eliminating false positives on `git commit`/`rg`/`echo` arguments while catching nested `bash -c`/`pwsh -Command`/`node -p`/quoted-semicolon evasions.
- Fix `stream-transcode.ts` locking into passthrough after >64 KiB of pure-ASCII output (so late GBK compiler errors still transcode) and mis-decoding UTF-16LE/BE BOM shell output as GB18030; fix PowerShell `Get-Content` flag-value parsing and per-cwd dynamic shell rules in `src/shell.ts`; upgrade `tools/scan-encoding.mjs` to match v0.1.5 BOM/UTF-32/UTF-16 validation and CJK cross-family disambiguation so `/charset-init` never mis-scaffolds Shift_JIS/Big5/EUC-KR repos as GBK.
- Unify cache evidence across `classify`, `config`, `siblingInference`, and `grep` (`src/encoding/file-stamp.ts`: `dev`/`ino`/`size`/`mtimeMs`/`ctimeMs`), bump `configGeneration()` on external `.pi-charset.json` changes, share one `invalidatePathCaches` path across `write`/`edit`/`apply_patch`/`undo`, move sibling inference, ripgrep discovery, config lookup in `read`/`/charset-status`, and Windows `chcp` detection onto non-blocking async hot paths, reuse cold-miss `raw` bytes across multi-file `grep` (bounded at 16 MiB, one disk read per cold file instead of two), and deduplicate `HASH_MISMATCH` surrounding context lines and edit input validators.
- Fix `/charset-undo <path>` selecting the oldest instead of newest journal entry when a file was edited multiple times, fix `/charset-undo #<id>` resolving via path instead of exact ID, bound session journal heap retention to 32 MiB (storing `afterSha1`/`afterBytes` and evicting expired batches atomically), serialize git `autoCommit` per repo with atomic batch commits for `apply_patch`, reject `*** Move to:` in single-file `edit(patch)`, report already-committed files and revert batch ID on partial `apply_patch` failures, and add TUI `renderCall`/`renderResult` rendering to `apply_patch`.
- Align line-1 Hashline hashes and `outline` detection across `read(outline)`, `read(hashlines)`, `read(ranges)`, `grep(hashlines)`, and `edit(hashlines)` on UTF-8 BOM files while preserving the BOM on disk.
- Keep UTF-16 BOM matches from ripgrep's automatic pass and preserve line numbering with bare CR.
- Reject edits that would turn a text file into a binary file under the byte classifier.
- Keep escaped source hints within the diagnostic byte budget.
- Check relative links against the packaged files and include both contribution guides.
- Keep prereleases on the npm `next` channel and mark them as prereleases on GitHub.
- Reject `write` to a hard-linked file instead of silently breaking the link, matching `edit`.
- Refuse `write` over bytes that no encoding can decode in zero-config mode. The second classification under the rule's UTF-8 preference used to relabel them as decodable and overwrite them as UTF-8.
- Enforce RFC 3629 validity in `incompleteUtf8Tail`, handle mid-character `sampleBytes` cuts in streaming shell transcoding, slice each sibling from its first non-ASCII byte without cross-file byte concatenation, and clean up the `stop` AbortSignal listener in `runRgPass`.
- Report the UNKNOWN notice when reading undecidable bytes in zero-config mode, not only under a configuration.
- Tell CJK families apart by the decoded text. Big5, Shift_JIS, EUC-JP and EUC-KR files used to be read as GBK (and new text written as GBK into them) because they also round-trip as GBK; bytes with no script evidence are now marked `crossFamilyAmbiguous` and refuse non-ASCII writes with `AMBIGUOUS_ENCODING` until an encoding is declared.

### Removed

- Unused helpers: `verdictForBuffer`, `planBomBytes`, `detectLineEnding`, `detectLineEndingFromText`, `buildEncodingGroups` and `globDirPrefix`.

## [0.1.4] - 2026-10-28

### Fixed

- Validate the body of UTF-8 BOM files with strict UTF-8 checking; a BOM followed by invalid or truncated sequences now classifies as UNKNOWN and is rejected for writing instead of being treated as valid UTF-8.
- Validate UTF-16 BOM bodies: odd byte lengths and unpaired surrogates classify as UNKNOWN instead of being loss-decoded on read and written back with dropped or replaced units.
- `force: true` no longer bypasses write rejection for files whose own BOM contradicts their bytes, and writes to UNKNOWN files containing U+FFFD are rejected to avoid baking replacement characters into damaged files.
- UTF-16 forced conversions now emit the target endianness's BOM (LE<->BE) instead of dropping it.

## [0.1.3] - 2026-10-28

### Changed

- Configure `.github/workflows/release.yml` for tokenless npm OIDC Trusted Publishing with Sigstore provenance attestations and automatic `--latest` GitHub Release promotion.
- Update installation guides and badges to recommend `pi install npm:pi-charset` and `pi update --extensions` as the primary installation and upgrade path.

## [0.1.2] - 2026-10-28

### Added

- Add in-session `/charset-init` and `/charset-scan` scaffolding commands (`src/scaffold.ts`, `src/index.ts`) supporting scan-based `.pi-charset.json` generation, preset templates (`embedded-c`, `legacy-java-web`, `mixed-repo`, `all-utf8`), `--dry-run` preview, `--force` overwrite control, and immediate session cache refresh.
- Bundle the `charset-rules` Agent Skill (`skills/charset-rules/SKILL.md`) and `/charset-setup` prompt template (`prompts/charset-setup.md`) in the Pi package manifest (`package.json` `pi.skills` and `pi.prompts`).
- Add automated release verification (`tools/check-release.mjs`), `npm version` synchronization (`tools/sync-version.mjs`), changelog section extraction (`tools/extract-changelog.mjs`), tag-triggered GitHub Release & optional npm provenance workflow (`.github/workflows/release.yml`), and repository engineering rules (`AGENTS.md`, `.editorconfig`, `CONTRIBUTING.md`, `docs/RELEASING.md`).

### Changed

- Split all English and Simplified Chinese documentation into standalone, cross-linked files (`README.md` / `README.zh-CN.md`, `CHANGELOG.md` / `CHANGELOG.zh-CN.md`, `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`, `docs/*.md` / `docs/zh-CN/*.md`).

## [0.1.1] - 2026-10-27

### Fixed

- Preserve literal question marks when escaping characters that the target encoding cannot represent; use encoding round trips rather than replacement-byte heuristics.
- Detect UTF-16 line endings at the character level, including characters whose bytes resemble CR or LF.
- Check destination write access before atomic replacement so read-only files remain protected on POSIX systems.
- Keep path keys case-sensitive outside Windows and reset classification caches when the extension reloads.
- Load the optional ripgrep package through an ESM-compatible module loader; deduplicate search results only after validation.
- Apply line-ending guards to UTF-8 writes as well as legacy encodings; detect deletion after a read and recheck destination content before each rename attempt.
- Leave regex matching to ripgrep, including ASCII patterns such as `\p{Han}` that can match non-ASCII text.
- Validate shell fallback encodings before constructing a streaming decoder.

### Changed

- Reuse per-character encoding checks within each conversion, and reuse the prepared temporary file during Windows rename retries instead of rewriting it.
- Preserve existing file modes during atomic replacement and reject writes to symbolic links instead of replacing the link itself.
- Add GBK setup guidance and document the permanent content changes caused by `escape`, as well as the I/O cost of write verification.
- Add Node 24 to the CI matrix and make strict I/O timing checks opt-in with `STRICT_PERF=1`.
- Update Vitest and the dependency lockfile; pin the checkout's transitive `undici` to a patched range. Overrides do not update a separately installed Pi host.

## [0.1.0] - 2026-10-27

### Added

- **Deterministic Byte Classifier** (`src/encoding/classify.ts`)
  - In-memory classification pipeline powered by Node native C++ SIMD (`node:buffer` `isAscii` / `isUtf8`): `BOM -> NUL binary check -> force rule -> pure ASCII -> strict UTF-8 -> CJK lossless round-trip -> config fallback`.
  - Zero-config self-adaptive mode with same-directory sibling inference for newly created and pure-ASCII files.
  - File-level classification cache keyed by `(path, mtimeMs, size, configKey)`.

- **Write Safety Gates & Conflict Detection** (`src/operations.ts`, `src/resolve.ts`)
  - Gate 1: Unmappable code point detection supporting `error`, `escape` (`\uXXXX`), and `drop-to-gb18030` strategies.
  - Gate 2: Pre-write in-memory round-trip verification and post-write disk read-back verification, preserving on-disk state on conflict without rolling back over external changes.
  - Gate 3: Rejects writes to `BINARY` and `UNKNOWN` files, blocks writing `U+FEFF` BOM into GB-family encodings, and blocks lossy re-encoding of existing files.
  - SHA-1 read baseline tracking to detect external file modifications between `read` and `write`.
  - Per-file serialized write locks and atomic temp-file `fsync + rename` replacement with Windows lock retries.

- **Line-Ending Handling** (`src/encoding/line-endings.ts`)
  - Preserves existing `CRLF` or `LF` line endings; allows reading `MIXED` (`CRLF` + `LF`) files while rejecting `edit` and `write`.
  - Supports `newFileLineEnding: "CRLF" | "LF"` for newly created files.

- **Multi-Encoding Search & Edit Preview** (`src/grep.ts`, `src/edit-preview.ts`)
  - Multi-pass `ripgrep` execution across configured encodings with per-file classification verification and `file:line` deduplication.
  - Encoding-aware `edit` diff preview for non-UTF-8 managed files, delegating UTF-8 files to Pi's built-in renderer.

- **Configuration, Scanner CLI & Diagnostics** (`src/config.ts`, `tools/scan-encoding.mjs`, `src/index.ts`)
  - Configuration file `.pi-charset.json` with JSONC comment support.
  - Standalone scanner `tools/scan-encoding.mjs` supporting directory profiling, `--damaged` inspection, and `--init` config generation.
  - Diagnostic command `/charset-status`.
