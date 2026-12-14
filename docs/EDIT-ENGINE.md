# Exact edit engine

English | [简体中文](./zh-CN/EDIT-ENGINE.md)

## Contract

- Each call edits one existing writable regular file. Links, invalid source bytes, a conflicting read encoding, bare CR, and mixed line endings are rejected. If multiple legacy codecs round-trip, the configured preference and candidate order determine the verdict.
- `edit` supports four encoding-safe modes against the same immutable snapshot and shared preview (provide exactly one per call):
  - **Search/Replace (`edits`)**: literal unique `oldText -> newText` blocks (default Pi contract).
  - **Hashline (`hashlines`)**: content-addressed line edits (`replace` / `delete` / `insert_after` / `insert_before`) anchored by `<line>:<2-hex>` tags from `read(hashlines=true)`, `read(outline=true)`, or `grep(hashlines=true)` (or `"hashlines": true` in `.enpin.json`). Accepts `:`/`#`/`L` anchor dialects, safely strips echoed prefixes, returns updated post-edit anchors + line delta so chained edits need zero re-reads, and detects repeated identical no-op edits (`NOOP_LOOP`). Any shifted or altered line fails with `HASH_MISMATCH` reporting deduplicated ±2 context lines and ±25 shift hints so recovery takes one turn.
  - **Apply Patch (`patch`)**: single-file unified diff (`@@ -a,b +c,d @@`), Codex hunk (`@@ [header]` / `*** End of File`), or Aider `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` blocks (rejects `*** Move to:` explicitly). Multi-file Codex (`*** Begin Patch`, including `*** Hashline File:`), Aider multi-file `SEARCH/REPLACE`, and `diff --git` patches use the dedicated `apply_patch` tool with all-or-nothing pre-flight validation, deadlock-free sorted path locks, TUI diff rendering, one path-limited Git commit when batch `autoCommit` applies, and batch-level `/enpin-undo`. Batch undo preflights every selected entry, then restores or removes files one at a time. A later failure or cancellation can leave partial results; neither applying nor undoing a batch is a cross-file transaction.
  - **Whole File (`wholeFile`)**: full replacement preserving original encoding, BOM, uniform line endings, and `unchanged` no-op detection.
- Match `oldText` literally against one original snapshot, using the source's uniform line endings. An empty search, a repeated match (including overlapping occurrences), or overlapping replacements reject the entire batch. An empty replacement deletes the match. Replacements cannot refer to text inserted earlier in the batch.
- There is no fuzzy, indentation, quote, NFKC, or full-width/half-width rewrite. Suggestions are bounded actual source excerpts, never implicit replacements.
- The original BOM and encoding are preserved; unaffected text is not changed. For uniform LF/CRLF files, replacement line endings adopt that style. Changes to trailing newlines must be explicit. If the file has no newlines, a replacement may introduce one uniform style. Byte-identical changes return `unchanged` without updating mtime.
- A successful text read records an observed file version for this extension session. Preview and internal I/O do not refresh that observation. A preview reused at execution stays bound to its original bytes, file identity, and effective configuration. A stale read or plan requires a fresh read and fresh call.
- Edits and writes serialize by local path within the extension process. The edit verifies encoded output before replacement and reads it back afterward. It checks cancellation before replacement; after replacement starts it reports the actual result. It never automatically replays or rolls back a failed verification.
- A same-directory temporary file and atomic rename give local-file atomic visibility. The last identity/byte checks reduce but cannot eliminate races with unrelated processes. This is not a multi-file transaction, cross-process CAS, or power-loss durability guarantee. Nonstandard ACLs, streams, and network shares are not qualified.

## Failure and recovery

| Code | What to do |
| --- | --- |
| `NOT_FOUND`, `AMBIGUOUS_MATCH`, `OVERLAPPING_EDITS`, `INVALID_INPUT` | Re-read and send a unique exact block or independent non-overlapping edits. |
| `HASH_MISMATCH` | One or more Hashline `<line>:<2-hex>` anchors no longer match the file. Use the actual current `<line>:<hash>\|...` lines reported in the error to retry. |
| `STALE_READ`, `STALE_PLAN` | Re-read. Review changed content/configuration before making a new call. |
| `UNENCODABLE`, `UNSUPPORTED_FILE` | Review the source encoding or revise the replacement. Edits that would make a text file classify as binary are rejected before writing. Explicit conversion belongs to `write`. |
| `AMBIGUOUS_ENCODING` | The bytes round-trip under more than one encoding family and the real one is undecidable. ASCII-only replacements are allowed; for anything else declare `encoding` in `.enpin.json`. Nothing was written. |
| `CANCELLED` | Replacement had not started. |
| `TEMP_WRITE_FAILED` | The temporary file could not be prepared. No replacement was attempted. Check disk space or write permissions. |
| `VERIFY_FAILED`, `COMMIT_UNKNOWN` | Re-read the actual file. Do not repeat or roll back blindly. |

## Verify a candidate

Run `npm ci` and `npm run verify` using Node 22.19+ or Node 24. Use the pinned Pi host (see lockfile); also smoke-test the Pi version you actually use. A successful Linux run is not evidence that the native Windows locking and local path cases passed. Use a disposable Git checkout and the test fixtures before changing a real legacy workspace.

Opt-in end-to-end timing under PowerShell:

```powershell
$env:CHARSET_BENCH_OUT = "$PWD/edit-bench.json"
npx vitest run test/perf/edit-engine.bench.test.ts
```

The fixture generates checked edits for UTF-8, GBK, GB18030 and UTF-16LE at roughly 10 KiB, 100 KiB and 1 MiB, with 1, 5 or 20 replacements. Collect baseline and candidate results on the same machine, filesystem, Node and Pi versions; keep byte validation enabled. The first result per case is reported separately (not a fresh process for each case); the report includes raw warm samples and peak RSS for the test process.

`CHARSET_BENCH_SIZES` (KiB) and `CHARSET_BENCH_EDITS` replace the default grid, `CHARSET_BENCH_FILTER` selects cases by `encoding:KiB:edits`, and `CHARSET_PHASES_SIZES` does the same for the stage probe. A 10 MiB size is a stress diagnostic, not a budget target. Search timings have their own opt-in probes: `CHARSET_HITS_TIMINGS` (`test/perf/grep-hits.test.ts`), `CHARSET_GREP_TIMINGS`, `CHARSET_TREE_TIMINGS`, `CHARSET_DENSE_TIMINGS` and `CHARSET_LOOKUP_TIMINGS`. `.github/workflows/bench.yml` runs all of them on hosted Ubuntu and Windows runners on demand and uploads the JSON as artifacts.
