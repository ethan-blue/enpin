# Enpin

[![CI](https://github.com/ethan-blue/enpin/actions/workflows/ci.yml/badge.svg)](https://github.com/ethan-blue/enpin/actions/workflows/ci.yml)
[Migration guide](docs/INSTALL.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-brightgreen.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Enpin provides a standalone MCP server and CLI for UTF-8 and legacy encodings. The Pi extension is optional.

Download `enpin-0.3.5.tgz` and `SHA256SUMS` from [GitHub Releases](https://github.com/ethan-blue/enpin/releases). Verify the checksum and run `npm install -g ./enpin-0.3.5.tgz`. To run from source, use these commands at the repository root.

```sh
npm ci
npm run build
node tools/enpin-cli.mjs setup --dry-run
node tools/enpin-mcp.mjs --help
```

[Installation and migration](docs/INSTALL.md)

English | [简体中文](./README.zh-CN.md)

---

## Overview

Enpin provides read, write, edit and search tools via MCP and Pi to handle repositories that mix `GBK`, `GB18030`, `Big5`, `Shift_JIS`, `EUC-KR`, `ISO-8859-1`, `UTF-16`, and `UTF-8` files within the same workspace. All byte classification and transcoding run in-process without external Python or `chardet` subprocesses.

## Working with a GBK Project

For an existing GBK project, run `/enpin-init --dry-run` (or `/enpin-init embedded-c --dry-run`) inside Pi to review the suggested rules before generating `.enpin.json`. Keep `unmappable: "error"` and `verifyWrite: true`: characters that GBK cannot represent should stop a write rather than turn into `?`.

Use Pi's `read`, `edit`, `apply_patch`, and `write` tools for source changes. By default (`"shellGuard": "block"` when `.enpin.json` applies, or automatically in zero-config non-UTF-8 directories), `enpin` also hooks Pi's `tool_call` event to block accidental shell bypasses (`python -c` file writes/`chardet`, `iconv`, `dos2unix`, `sed -i`, `perl -pi`, `node -e writeFile*`, PowerShell `Set-Content`/`Out-File`/`[IO.File]::WriteAll*`, and source redirects) before execution, steering the agent back to encoding-safe tools (set `"shellGuard": "warn"` or `"off"` to relax). After installation, run `/enpin-status`, edit a small tracked file, and inspect the diff in your usual editor before wider use. When the bundled in-process Rust N-API addon (`enpin-napi`) is present, Pi executes `read`, exact `edit`, `grep`, and their `/enpin-undo` directly inside `node.exe` through the unified Rust core (falling back to the persistent `enpin-mcp` child or TypeScript when `ENPIN_ENGINE=node` or `ENPIN_DISABLE_NAPI=1` is set). Checking `/enpin-status` does not spawn a child process.

Byte detection is not proof of an encoding: GBK and GB18030 overlap, and some bytes also decode under other encodings. For a project that requires GBK, declare GBK explicitly instead of relying on inference, especially for new or ASCII-only files. This extension prevents new encoding damage; it cannot reconstruct text that was already saved as question marks or mojibake.

For a one-off Pi search, set `bypassIndex: true` on `grep` (for example, `{ "pattern": "MOTOR_EDGE", "path": "src", "bypassIndex": true }`). When Rust is active, this scans the requested scope on disk without using or warming its index. Omit the option or use `false` to keep the existing route, especially for repeated searches. If Rust is unavailable, Pi still uses its usual fallback, which ignores this option.

## Architecture

### 1. Deterministic Byte Classification

Files are classified in memory in a fixed order:
1. **BOM Detection**: `UTF-8 BOM`, `UTF-16LE`, `UTF-16BE` (`UTF-32 BOM` is classified as `BINARY`).
2. **Binary Guard**: Any `0x00` byte within the first 8192 bytes classifies the file as `BINARY`.
3. **Explicit `force`**: Rules with `force: true` apply the configured encoding directly.
4. **Pure ASCII**: Validated via Node's native `node:buffer` `isAscii` (`<= 0x7F`).
5. **Strict UTF-8**: Full-buffer validation via Node's native `node:buffer` `isUtf8` without heap string allocation.
6. **Multi-Byte CJK Round-Trip**: Candidates in `autoCandidates` are tested for `encode(decode(bytes)) == bytes` with zero `U+FFFD` replacement characters; `sourceEncoding` takes priority when multiple candidates pass.
7. **Fallback**: Unclassified byte sequences are marked `UNKNOWN`.

### 2. Write Safety Gates

- **Gate 1 (Unmappable Code Points)**: Checks every code point against the target encoding before writing. Default policy `error` aborts the write and lists unmappable characters with `U+XXXX` code points. Optional policies: `escape` (`\uXXXX`) and `drop-to-gb18030` (promotes GB-family writes to `GB18030`).
- **Gate 2 (Pre-Write Round-Trip & Post-Write Read-Back)**: Verifies `decode(encode(text)) === text` in memory before touching disk, then reads back the written file to verify byte and text equality. If post-write verification fails, `enpin` reports the mismatch and preserves the on-disk file without rolling back to a stale backup.
- **Gate 3 (Unknown & Lossy Conversion Guard)**: Rejects writes to `BINARY` or `UNKNOWN` files, preserves existing `UTF-8` files by default (`protectUtf8: true`), and rejects writes when existing on-disk bytes cannot losslessly round-trip in the target encoding.

### Exact edit tool, token-efficient views & multi-file `apply_patch`

`edit` supports four encoding-safe editing modes over the same immutable snapshot, shared preview, and Gate 1/2/3 verification: **Search/Replace** (`edits[{oldText,newText}]`), **Hashline** (`hashlines` anchored by `<line>:<2-hex>` tags from `read(hashlines=true)`, `read(outline=true)`, or `grep(hashlines=true)`; returns updated post-edit anchors so follow-up edits require zero re-reads), **Apply Patch** (`patch`: unified diff, Codex hunks, or Aider `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` blocks), and **Whole File** (`wholeFile`). Multi-file patches (`apply_patch`) support Codex (`*** Begin Patch` with `Update`/`Hashline`/`Add`/`Delete`/`Move`), Aider multi-file `SEARCH/REPLACE`, and `diff --git` with all-or-nothing pre-flight validation and deadlock-free path locks before mutating any file. `read` adds `outline=true` (structural symbols with Hashline anchors) and `ranges=[[start,end],...]` (multi-slice single-pass reads), while `grep` adds `filesOnly=true` discovery and mathematical encodability pass pruning. Total tool schema overhead across all 5 tools stays strictly smaller than Pi's 4 native tools. Whitespace, punctuation, and full-width characters are never silently rewritten; no-ops leave files untouched. See [Edit contract and verification](./docs/EDIT-ENGINE.md).

### Cross-family disambiguation

Byte-exact round-trips do not separate CJK families: most Big5, Shift_JIS and EUC-KR text also decodes and re-encodes losslessly as GBK, as different characters. When several families round-trip the same bytes, the extension decodes a sample under each and picks the family whose text is plausible (common and frequent Han characters for Chinese, kana plus common kanji for Japanese, frequent Hangul for Korean). A thin margin marks the bytes `crossFamilyAmbiguous`: `read` shows the best guess with a warning, and `write` or `edit` refuses non-ASCII content with `AMBIGUOUS_ENCODING` until the path has a declared `encoding`. ASCII-only replacements are identical in every family and stay allowed. Declare `encoding` in `.enpin.json` to override the decision.

### Undo and git

The session journal records verified `write`, `edit`, and `apply_patch` operations. Without arguments, `/enpin-undo` selects the latest single-file entry or the recorded entries from its patch batch. Use `/enpin-undo list` to inspect entries, `/enpin-undo b<batch>` to select a batch, `/enpin-undo #<id>` to select one entry, or `/enpin-undo <path>` to select one file. Undo preflights all selected entries. If it detects a conflict in file presence, primary bytes, recorded identity, or a newer session write, it refuses before changing the selected files. It then restores or removes files one at a time, restoring a move’s source first when both entries are selected. A later error or cancellation can leave some entries already undone; inspect the affected paths and any remaining entries before retrying. Undo does not guarantee restoration of all metadata or Windows alternate data streams. With `"autoCommit": true`, the tool can make a separate path-limited Git commit without including unrelated staged work.

### 3. Line Endings & Baseline Conflict Detection

- **Line-Ending Preservation**: Existing files keep their on-disk line endings (`CRLF` or `LF`, detected at the character level for UTF-16); files without newlines do not get trailing newlines appended.
- **Mixed Line-Ending Guard**: Files containing both `CRLF` and `LF` can be read via `read`, but `edit` and `write` are rejected.
- **New-File Line Endings**: Configurable via `newFileLineEnding: "CRLF" | "LF"` for newly created files.
- **Read Baseline Verification**: Records a SHA-1 fingerprint when a managed file is read; rejects writes if the on-disk file was modified or deleted externally after the read.

### 4. Zero-Config Self-Adaptive Mode & Sibling Inference

`enpin` works out-of-the-box without requiring a `.enpin.json` file:
- **Existing Files**: Automatically read in their byte-classified encoding (`GBK`, `GB18030`, `Big5`, `UTF-16`, `UTF-8`) and written back preserving their original encoding, line endings (`CRLF` or `LF`), and BOM.
- **New & Pure-ASCII Files**: When no `.enpin.json` is present, `enpin` inspects sibling files in the same directory (matching extension group first, e.g. `.c`/`.h`) and inherits the dominant encoding and line-ending style (defaulting to `UTF-8` when siblings are UTF-8 or ASCII). UTF-8-native extensions (such as `.md`, `.json`, `.yaml`, `.toml`, `.ts`, `.rs`, and `.go`) skip sibling inference and default to `UTF-8` directly rather than inheriting a legacy encoding from unrelated siblings; see the [Configuration Guide](./docs/CONFIG-GUIDE.md).
- **Multi-Encoding Search (`grep`)**: The first ripgrep pass searches UTF-8 and detects UTF-16 by BOM. Regex patterns and non-ASCII literals also run a GB18030 pass in zero-config mode, or the configured candidate passes when `.enpin.json` is present. Matches are verified against each file's classified encoding and deduplicated by `file:line`. A hit on a pure-ASCII line is exact in every encoding, so it is shown without reading the file — including in text whose encoding cannot be determined.

## Quick Start

### 1. Installation & Updates

```bash
# Install globally from npm (recommended; omit -l for global, add -l for project .pi/settings.json)
pi install npm:enpin

# Upgrade to the latest release at any time
pi update --extensions

# Or install directly from Git
pi install git:github.com/ethan-blue/enpin -l
```

### 2. Scaffold or Create `.enpin.json`

Inside a Pi session, generate `.enpin.json` directly with `/enpin-init` (auto-scan or preset template):

```text
/enpin-scan                        # Read-only encoding & line-ending profile
/enpin-scan --damaged              # Check for pre-existing U+FFFD / mojibake files
/enpin-init --dry-run              # Preview auto-inferred config without writing disk
/enpin-init                        # Generate .enpin.json from project declarations & bytes
/enpin-init embedded-c             # Or scaffold from preset: embedded-c | legacy-java-web | mixed-repo | all-utf8
/enpin-setup                       # Prompt template: guided workspace audit + config preview
```

Or run the standalone CLI scanner outside Pi:

```bash
node tools/scan-encoding.mjs /path/to/project --init --dry-run
node tools/scan-encoding.mjs /path/to/project --init
```

Or create `.enpin.json` manually in the project root (JSONC comments supported):

```jsonc
{
  "sourceEncoding": "UTF-8",
  "writeEncoding": "UTF-8",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
  "readStrategy": "auto",
  "autoCandidates": ["GB18030", "GBK", "GB2312", "Big5"],
  "overrides": [
    {
      "pattern": "src/**/*.c",
      "encoding": "GBK",
      "writeEncoding": "GBK",
      "newFileLineEnding": "CRLF"
    },
    {
      "pattern": "src/**/*.h",
      "encoding": "GBK",
      "writeEncoding": "GBK",
      "newFileLineEnding": "CRLF"
    }
  ]
}
```

### 3. Diagnostics, Recovery & CI Gate

**Zero-config works out of the box** — install once and edit normally (automatically detects GBK/GB18030/Big5/Shift_JIS/EUC-KR/EUC-JP/UTF-16/UTF-8, searches all CJK encodings, and inherits `.editorconfig` / `.gitattributes` / `pom.xml` / `CMakeLists.txt`). When you ever need help, remember just one command: `/enpin`:

```text
/enpin                                          # Instant health check ("everything OK" or exact next step)
/enpin fix [path]                               # Auto-normalize mixed CRLF/LF to majority style (preserves encoding; undoable)
/enpin setup                                    # Auto-generate .enpin.json from bytes + project hints
/enpin-undo [list|b<batch>|#<id>|<path>]        # Undo the latest write or whole apply_patch / fix batch
/enpin-explain <path>                           # Full decision trace (bytes, rule/override, BOM/EOL, project hints)
/enpin-convert <path> --to UTF-8 [--bom]        # Controlled Gate-1/2 transcoding without disabling shellGuard (undoable)
```

Run in CI or Git pre-commit hooks (uses the same `.enpin.json` rules, plus IDE autocomplete via [schema/enpin.schema.json](./schema/enpin.schema.json)):

```bash
npx enpin check --staged --strict-eol        # Fail CI/pre-commit on damaged bytes, mixed EOL, or encoding drift
npx enpin install-hook --strict-eol          # Install managed Git pre-commit gate (worktree-safe)
npx enpin mcp-config                         # Print Codex / Antigravity / Claude Code MCP config for enpin-mcp
npx enpin hints                              # Show .editorconfig / .gitattributes / pom.xml / CMakeLists.txt hints
```

`check --staged` reads repository `.gitattributes` and the nearest `.enpin.json` from the Git index, not the working tree. Stage a policy change to use it for the check. If no indexed enpin policy exists, use `--encoding` and `--eol` for a local policy. Local Git settings and attributes (such as `.git/info/attributes`) still apply.

## Scope & Boundaries

| Entry Point | Handled | Notes |
|---|---|---|
| `read`, `write`, `edit`, `grep` tools | Yes | Works out-of-the-box in zero-config adaptive mode; customizable via optional `.enpin.json` |
| `bash`, `powershell` stdout/stderr | Optional | Disabled by default; enable via `transcodeBash: "auto"` |
| Shell file writes (`echo >`, `Set-Content`, `iconv`, `sed -i`) | Blocked in Pi | Raw shell writes bypass the file tools and their gates if they execute. `shellGuard` hooks Pi's `tool_call` event and blocks them before execution by default (`"shellGuard": "block"` when `.enpin.json` applies; automatic in zero-config directories inferred as non-UTF-8), pointing you back to `write` or `edit`. Read-only commands (builds, tests, `git`, `sed` without `-i`, `Get-Content`, log or `/dev/null` redirects) and redirects whose targets all resolve to plain UTF-8 are allowed |
| CLI startup `@file` arguments | No | Read by the host before extensions load |

Atomic replacement avoids partially written files, but it is not a cross-process transaction or lock. Avoid editing the same file concurrently with external tools. Writes to symbolic links and to files with more than one hard link are rejected, because a replacement would silently break the link; edit the target directly or remove the extra link first. Existing permission modes are retained, but ownership, ACLs, extended attributes, and crash durability are not guaranteed by this replacement scheme.

## Documentation

- [Installation Guide](./docs/INSTALL.md)
- [Configuration Guide](./docs/CONFIG-GUIDE.md)
- [Multi-Agent & Same-Core MCP Guide](./docs/MCP-AND-MULTI-AGENT.md)
- [Host Compatibility Matrix](./docs/COMPATIBILITY.md)
- [Acceptance & Test Matrix](./docs/ACCEPTANCE.md)
- [Release Guide](./docs/RELEASING.md)
- [Contributing](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)
- [Configuration Examples](./examples)

## Development

```bash
npm run typecheck       # TypeScript type checking (tsc --noEmit)
npm test                # Run Vitest suite
npm run check:release   # Verify version sync, changelog, links, and package manifest
npm run verify          # Run typecheck + test + check:release
```

## License

[MIT](./LICENSE) © 2026 ethan-blue

[Editing plan](docs/EDITING-PLAN.md) · [Implementation and benchmarks](docs/PROGRESS.md) · [Model-task evaluation](docs/MODEL-EVAL.md) · [Design review](docs/DESIGN-REVIEW.md) · [Write safety](docs/WRITE-SAFETY.md) · [Verified invariants](docs/REVIEW-INVARIANTS.md) · [Windows ABBA benchmarks](docs/REVIEW-PERFORMANCE.md)
