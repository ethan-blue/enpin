# Acceptance & Test Matrix

English | [简体中文](./zh-CN/ACCEPTANCE.md)

---

## Verification Commands

```bash
npm run typecheck       # tsc --noEmit (0 errors)
npm test                # vitest run; reports current pass/skip counts
npm run check:release   # version sync, changelog, markdown links, and tarball manifest
npm run verify          # typecheck + test + check:release
```

The matrix below maps expected behavior to test suites; it is not a live CI report. Use the commands above to verify the current checkout. Check skipped tests as well as failures: host integration and platform-specific cases depend on the installed host and operating system. A green Windows run does not establish POSIX permission or symlink behavior, and a smoke performance threshold is not a latency guarantee.

## 1. End-to-End Acceptance Matrix (A-01 ~ A-24)

| ID | Scenario | Status | Verification Suite |
|---|---|---|---|
| A-01 | Read GBK Chinese source files | PASS | `test/acceptance.test.ts` (with full-tree SHA-256 verification) |
| A-02 | Edit GBK Chinese and numeric literals preserving encoding and `CRLF` | PASS | `test/acceptance.test.ts`, `test/host-integration.test.ts` |
| A-03 | Zero-config self-adaptive read/write/sibling inference without `.enpin.json` | PASS | `test/zero-config.test.ts`, `test/operations.test.ts` |
| A-04 | Preserve single BOM when editing UTF-8 BOM files | PASS | `test/acceptance.test.ts`, `test/roundtrip.test.ts` |
| A-05 | Write pure-ASCII files as GBK when Chinese characters are first added | PASS | `test/acceptance.test.ts`, `test/roundtrip.test.ts` |
| A-06 | Apply `newFileLineEnding` (`GBK + CRLF`) to new `.c`/`.h` files; write new docs as `UTF-8` | PASS | `test/acceptance.test.ts`, `test/operations.test.ts` |
| A-07 | Preserve absence of trailing newline on edit | PASS | `test/acceptance.test.ts`, `test/operations.test.ts` |
| A-08 | Allow reading `MIXED` (`CRLF` + `LF`) files while rejecting `edit` and `write` | PASS | `test/acceptance.test.ts`, `test/operations.test.ts`, `test/regressions.test.ts` |
| A-09 | Reject unmappable code points (Gate 1) without writing `0x3F` (`?`) | PASS | `test/gates.test.ts`, `test/acceptance.test.ts` |
| A-10 | Classify truncated or invalid byte sequences as `UNKNOWN` and reject writes | PASS | `test/classify.test.ts`, `test/resolve.test.ts`, `test/gates.test.ts` |
| A-11 | Return raw image bytes and `image` content block for PNG/JPEG/GIF/WebP/BMP | PASS | `test/operations.test.ts`, `test/acceptance.test.ts` |
| A-12 | Search Chinese keywords across mixed GBK and UTF-8 files without duplicate hits | PASS | `test/grep.test.ts`, `test/acceptance.test.ts`, `test/perf/grep-scale.test.ts` |
| A-13 | Support `glob`, `literal`, `ignoreCase`, `context`, `limit`, and `AbortSignal` in `grep` | PASS | `test/grep.test.ts`, `test/perf/grep-scale.test.ts` |
| A-14 | Exclude `.git`, `.svn`, `.hg`, and `node_modules` from search results | PASS | `test/grep.test.ts`, `test/acceptance.test.ts` |
| A-15 | Emit warning and apply safe defaults when `.enpin.json` contains malformed JSON | PASS | `test/acceptance.test.ts`, `test/resolve.test.ts` |
| A-16 | Detect external file modification or deletion via SHA-1 read baseline and reject stale writes | PASS | `test/acceptance.test.ts`, `test/operations.test.ts`, `test/regressions.test.ts` |
| A-17 | Preserve on-disk file state without rollback when post-write verification detects conflict | PASS | `test/gates.test.ts`, `test/regressions.test.ts` |
| A-18 | Report write errors on read-only or locked files and clean up temporary `.tmp` files | PASS | `test/acceptance.test.ts`, `test/gates.test.ts` |
| A-19 | Serialize 20 concurrent writes to the same file without corruption or leftover temp files | PASS | `test/concurrency.test.ts` |
| A-20 | Invalidate caches automatically on config modification or session reload | PASS | `test/resolve.test.ts`, `test/edit-preview.test.ts` |
| A-21 | Sub-session tool inheritance | N/A | Host-dependent; documented in [`README.md`](../README.md) scope table |
| A-22 | Load `src/index.ts` via `discoverAndLoadExtensions` and CLI RPC mode | PASS | `test/host-integration.test.ts` |
| A-23 | Compute encoding-aware `edit` preview diffs and invalidate preview cache | PASS | `test/edit-preview.test.ts` |
| A-24 | Verify npm package contents and links, then load the installed package in a clean directory | PASS | `tools/check-release.mjs` and the [candidate acceptance record](PROGRESS.md) |
| A-25 | Resolve every edit against one snapshot with a unique exact match; reject ambiguous (including overlapping) occurrences and overlapping ranges before any write | PASS | `test/edit-plan.test.ts`, contract in [`EDIT-ENGINE.md`](EDIT-ENGINE.md) |
| A-26 | Use one plan for preview and execution; reject a stale preview or changed arguments with `STALE_PLAN` | PASS | `test/edit-preview.test.ts`, `test/edit-transaction.test.ts` |
| A-27 | Scope the observed version to the session: external changes after a model-visible read fail with `STALE_READ`; preview and internal reads never refresh it | PASS | `test/edit-preview.test.ts`, `test/edit-transaction.test.ts` |
| A-28 | Preserve encoding, BOM, line endings, EOF and untouched bytes across UTF-8 BOM, GBK, GB18030 and UTF-16LE/BE edits; reject unencodable or binary-classifying output and empty whole bodies without touching bytes | PASS | `test/edit-transaction.test.ts`, `test/roundtrip.test.ts` |
| A-29 | Recheck identity and bytes before replacement and read back afterwards; report `TEMP_WRITE_FAILED`, `VERIFY_FAILED` and `COMMIT_UNKNOWN` with commit state and never roll back | PASS | `test/edit-transaction.test.ts`, `test/edit-win-lock.test.ts` |
| A-30 | Reject symbolic links, hard links and read-only targets for `edit` and `write` with original bytes intact | PASS | `test/edit-transaction.test.ts`, `test/regressions.test.ts` |
| A-31 | Return bounded diagnostics from actual source within 4 KiB, including JSON-escaped text | PASS | `test/edit-plan.test.ts` |
| A-32 | Compare native `edit` and enpin on model-driven tasks over a mixed-encoding corpus | PASS | `test/eval/` harness and raw records; results in [`MODEL-EVAL.md`](MODEL-EVAL.md) |
| A-33 | In zero-config mode, undecodable bytes stay `unknown`: `read` reports the UNKNOWN notice and both `edit` and `write` refuse | PASS | `test/zero-config.test.ts` |
| A-34 | Sibling inference gives the same encoding and line ending as the exhaustive candidate list, is cached per directory, and is recomputed when a sibling changes | PASS | `test/zero-config.test.ts` |
| A-35 | Show a pure-ASCII hit line without reading the file, also in undecodable text; never surface binary files | PASS | `test/grep.test.ts` |
| A-36 | Tell CJK families apart by the decoded text: Big5, GBK, Shift_JIS, EUC-JP and EUC-KR files are read in their own encoding in zero-config mode, including short comments and files with mixed scripts | PASS | `test/family.test.ts`, `test/classify.test.ts` |
| A-37 | Mark bytes with no script evidence `crossFamilyAmbiguous`: warn on read, refuse non-ASCII `write`/`edit` with `AMBIGUOUS_ENCODING`, allow ASCII replacements, honour a declared `encoding` | PASS | `test/family.test.ts` |
| A-38 | Journal every verified write and undo it with `/enpin-undo`, restoring the exact prior bytes, removing created files, refusing when the file changed or disappeared, and keeping the observed version in step | PASS | `test/undo.test.ts`, command registration in `test/host-integration.test.ts` |
| A-39 | With `autoCommit`, commit only the written file to git and leave other staged work staged; a failed commit becomes a note, never a write failure | PASS | `test/undo.test.ts` |

## 2. Test Suite Breakdown

| Test File | Coverage |
|---|---|
| `test/classify.test.ts` | 16 fixture classifications, UTF-8 priority, single-byte exclusion, 1MB classification latency & cache |
| `test/converter.test.ts` | Encoding alias normalization, GB-family detection, unmappable code point detection & `\uXXXX` escaping |
| `test/regressions.test.ts` | GBK question marks and emoji; UTF-8/UTF-16 line endings and BOM; external deletion and pre-rename conflicts; platform path keys; unsupported shell encodings; Rust regex; POSIX mode/symlink checks (platform-conditional) |
| `test/config.test.ts` | `.enpin.json` nearest-directory lookup, override specificity scoring & validation |
| `test/resolve.test.ts` | Read/write decision matrix, `writeIntent` resolution, UTF-8 protection, BOM rules, config hot-reload |
| `test/gates.test.ts` | Gate 1 (`error`/`escape`/`drop-to-gb18030`), Gate 2 (read-back verification preserving disk state), Gate 3 |
| `test/roundtrip.test.ts` | Byte-exact `read -> write` round-trip across 12 encodings, ASCII-to-GBK writes, `CRLF` idempotency |
| `test/utf8-protect.test.ts` | UTF-8 preservation inside GBK trees and full-tree mixed-encoding verification |
| `test/line-endings.test.ts` | `CRLF`, `LF`, `MIXED`, and `NONE` detection and restoration |
| `test/operations.test.ts` | `read`/`write`/`edit` operations, `newFileLineEnding`, mixed line-ending guard, SHA-1 baseline check |
| `test/grep.test.ts` | Multi-pass search, per-file classification filtering, context decoding, zero-config multi-encoding search |
| `test/edit-preview.test.ts` | Shared preview and execution plan, stale plan and stale read rejection, latest-arguments-only rendering |
| `test/edit-plan.test.ts` | Pure exact planning: uniqueness with overlapping occurrences, batch overlap, CRLF mapping, no-op versus explicit EOF change, bounded diagnostics, 100 shuffled batches against an independent splice |
| `test/edit-transaction.test.ts` | Byte-level edit safety across encodings, BOM and EOF preservation, whole-body deletion, links and read-only targets, session snapshots, cancellation and commit fault injection |
| `test/edit-win-lock.test.ts` | Native Windows sharing violation outlasting retries (Windows only) |
| `test/shell.test.ts` | Streaming shell output transcoding, split multi-byte chunks, incomplete UTF-8 tail detection, file dump detection |
| `test/sysnote.test.ts` | Conditional system prompt injection and `tool_result` notice queue |
| `test/zero-config.test.ts` | Zero-config self-adaptive read, write, edit, and same-directory sibling inference |
| `test/scan-init.test.ts` | `tools/scan-encoding.mjs` CLI validation, `--init` declaration extraction, narrowest encoding selection, `--damaged` |
| `test/concurrency.test.ts` | 20-way concurrent single-file writes and multi-file concurrent writes |
| `test/host-integration.test.ts` | Extension registration, `/enpin-status` + `/enpin-init` + `/enpin-scan` scaffolding commands, and `discoverAndLoadExtensions` loader test |
| `test/perf/io-latency.test.ts` | 300x 8.7KB GBK read/write loop and 1MB file read/write latency |
| `test/perf/grep-scale.test.ts` | 2,000-file mixed GBK/UTF-8 search and `AbortSignal` cancellation latency |
| `test/perf/grep-mismatched-pass.test.ts`, `test/perf/search-tree.test.ts` | Wrong-pass regex rejection with GBK context and line numbers, child-process teardown, opt-in timing probes |
| `test/perf/grep-hits.test.ts` | Per-hit file access: hits across many GBK files, ASCII-line identifier search and one deep hit in a large file, warm and cold classifier; opt-in timings with `CHARSET_HITS_TIMINGS`
| `test/perf/read-zero-config.test.ts` | Zero-config read path: legacy file, ASCII file among legacy siblings, directory cache, read-plus-edit; opt-in timings with `CHARSET_READ_TIMINGS` |
| `test/perf/grep-native-vs-charset.test.ts` | Opt-in side-by-side of the native and encoding-aware grep on identical UTF-8 and GBK trees (`CHARSET_NATIVE_VS`): latency, hit counts, U+FFFD and Chinese shown; asserts only the extension's results |
| `test/edit-modes.test.ts` | Four commercial editing modes (Hashline, Search/Replace + Aider blocks, single/multi-file Apply Patch in Codex & unified diff formats, Whole File), 100-trial Hashline permutation invariance, 100-trial unified-diff round-trip parity, all-or-nothing multi-file pre-flight & deadlock-free locking |
| `test/invariants.test.ts` | Exhaustive DFA round-trip proof (231k byte sequences), BMP encodability proof (655k checks), RFC 3629 incomplete UTF-8 tail proof, 200-trial windowed-diff byte-parity test, and property tests for historical bug fixes |
| `test/family.test.ts` | Cross-family disambiguation for all five CJK families, ambiguity refusal and ASCII allowance, declared override, sibling inference by family, Big5 edit round trip |
| `test/undo.test.ts` | Session undo journal: restore after write and edit, remove created files, refusal guards, observed-version update, path-limited auto-commit and its failure notice |
| `test/perf/edit-engine.bench.test.ts`, `test/perf/edit-engine-phases.bench.test.ts` | Opt-in 36-scenario edit benchmark and per-stage timings (`CHARSET_BENCH_OUT`, `CHARSET_PHASES_OUT`); raw samples under `test/perf/results/` |
| `test/eval/` | Paired model-task harness, frozen task set, corpus provenance and raw records for the native versus enpin comparison; run with Node, not vitest |
