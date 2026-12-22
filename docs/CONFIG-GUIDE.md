# Configuration Guide (`.enpin.json`)

English | [简体中文](./zh-CN/CONFIG-GUIDE.md)

---

**Exact edit:** `edit` keeps the detected encoding and original BOM and always verifies written bytes. Explicit whole-file conversion, `unmappable` fallbacks, and `verifyWrite: false` belong to `write`, not `edit`. For pure ASCII targets, `edit` can adopt the configured or inferred scope encoding only when existing bytes remain identical. See [the edit contract](./EDIT-ENGINE.md).

## 1. Quick Initialization & Scaffolding

Inside a Pi session, scaffold `.enpin.json` directly without looking up package paths (updates take effect immediately without restarting Pi):

```text
/enpin-scan                        # Read-only encoding & line-ending profile
/enpin-scan --damaged              # Inspect files containing U+FFFD or mojibake
/enpin-init --dry-run              # Preview auto-inferred rules without writing disk
/enpin-init                        # Generate .enpin.json from project declarations & bytes
/enpin-init embedded-c             # Or scaffold from preset: embedded-c | legacy-java-web | mixed-repo | all-utf8
/enpin-setup                       # Guided prompt template: audit + preview before writing
```

Or run the standalone scanner from a terminal:

```bash
# 1. Inspect encoding distribution across a directory (read-only)
node tools/scan-encoding.mjs D:/path/to/project
node tools/scan-encoding.mjs D:/path/to/project --out report.csv

# 2. Generate .enpin.json from project declarations and byte analysis
node tools/scan-encoding.mjs D:/path/to/project --init --dry-run
node tools/scan-encoding.mjs D:/path/to/project --init
```

`--init` resolves the root encoding and `overrides` in the following order:
1. **Project Declarations**: Reads Eclipse `.settings/org.eclipse.core.resources.prefs`, IDEA `.idea/encodings.xml`, Maven `pom.xml`, Gradle `build.gradle`, `.editorconfig`, and `.gitattributes`. Path-level declarations that conflict with more than 50% of non-ASCII files in their scope are skipped and documented in header comments.
2. **Unique Byte Candidates**: If no project declaration exists, counts files that round-trip under a single candidate encoding.
3. **Narrowest Covering Encoding**: When all CJK files are ambiguous across multiple candidates, selects the first encoding in `GBK -> Big5 -> Shift_JIS -> EUC-KR -> EUC-JP -> GB18030` that losslessly covers every observed file.
4. **Overwrite Protection**: Exits with code `1` if `.enpin.json` already exists; pass `--force` to overwrite.

## 2. Zero-Config Self-Adaptive Behavior (Default)

When no `.enpin.json` is present up the directory tree, `enpin` operates in **zero-config self-adaptive mode**:
- **Existing Files**: `read`, `write`, and `edit` classify each file by its bytes. Existing `GBK`, `GB18030`, `Big5`, `UTF-16`, and `UTF-8` files are decoded to UTF-8 on read and written back in their original encoding, line-ending style (`CRLF` or `LF`), and BOM, with all three write safety gates active.
- **New & Pure-ASCII Files**: `enpin` infers the encoding and line ending for a new or pure-ASCII file from the directory around it, defaulting to `UTF-8`. Formats that mandate UTF-8 never inherit a legacy encoding; the full resolution order is listed in [2.1](#21-inheritance-order-for-new--pure-ascii-files).
- **Multi-Encoding `grep`**: The first pass searches UTF-8 and detects UTF-16 by BOM. Zero-config searches add a GB18030 pass for regex and non-ASCII literals, then deduplicate by `file:line`. Hits on pure-ASCII lines need no classification or file access. ASCII-only regexes can also match legacy text, for example when using `\p{Han}`.
- `.enpin.json` is only needed when you want to override defaults (e.g., strict GBK enforcement for new/ASCII files, single-byte `ISO-8859-1` with `force: true`, explicit encoding migration, a non-UTF-8 policy for UTF-8-native formats such as `docs/*.md`, or enabling `transcodeBash`).

### 2.1 Inheritance Order for New & Pure-ASCII Files

1. **UTF-8-native formats never inherit a legacy encoding.** New or pure-ASCII files with these extensions resolve to `UTF-8` directly, without consulting siblings or project declaration files: `.json`, `.jsonc`, `.json5`, `.jsonl`, `.toml`, `.yaml`, `.yml`, `.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`, `.rs`, `.go`, `.md`, `.mdx`, `.svg`. A GBK + CRLF `.c` tree therefore produces UTF-8 `.md`, `.json`, and `.ts` files by default. Existing files of these types that already hold non-ASCII legacy bytes on disk are still classified by their own bytes, so a legacy GBK `.md` file round-trips as GBK. Note that `.js`, `.jsx`, `.cjs`, `.py`, `.java`, `.xml`, `.html`, `.css`, and `.txt` are **not** on this list and do inherit from siblings.
2. **Same-extension-group siblings vote first.** For every other extension, `enpin` scans up to 16 sibling text files in the same directory. When the target has siblings in its own extension family (`.c`, `.h`, `.cpp`, `.hpp`, `.cc`, `.hh`, `.cxx`, `.hxx`, `.s`, `.asm`, `.inc`), only those vote; otherwise the UTF-8-native formats above are excluded from the vote so `README.md` or `package.json` can never outvote legacy `.c`/`.txt` files. Dot-files, binary extensions (`.png`, `.pdf`, `.exe`, ...), empty files, and files larger than 256 KiB are ignored.
3. **Parent directories.** When the directory has no usable siblings (for example a freshly created subdirectory), the same scan runs in up to 3 parent directories and stops at a `.git` root or the system temp directory.
4. **Project declarations.** Only when the siblings carry no signal (all pure ASCII) does `enpin` read `.editorconfig` (`charset`, `end_of_line`), `.gitattributes` (`working-tree-encoding`, `eol`), `pom.xml` (`project.build.sourceEncoding`), and `CMakeLists.txt` (`/source-charset:`, `-finput-charset=`) in the directory and up to 3 parents. Declared single-byte and stateful encodings are ignored; an `end_of_line`/`eol` alone yields `UTF-8` with that line ending.
5. **Fallback**: `UTF-8`.

Line endings are inherited only from legacy-encoded siblings. UTF-8 results keep the line endings of the submitted content unless `newFileLineEnding` (or `ENPIN_EOL`) is set. Sibling results are cached per directory and revalidated against file stamps, so creating or editing a sibling immediately affects the next inference.

**Explicit configuration always wins.** The nearest `.enpin.json` up the tree replaces this inference: its root keys and `overrides` apply to every extension, including the UTF-8-native ones. To keep, for example, a legacy GBK `docs/*.md` tree, add `{ "pattern": "docs/**/*.md", "encoding": "GBK" }` (or run `/enpin-init`, which generates such rules from project declarations and bytes).

## 3. Configuration Reference

Enpin loads the **nearest** `.enpin.json` from the target file's directory upward; the deepest one wins and a nested file does not merge with its parents. Within one directory, `.enpin.json` takes precedence over the legacy `.pi-charset.json` name. `//` and `/* */` comments are allowed (JSONC). A malformed file is reported as a warning and the defaults below apply instead of silently passing raw bytes through; unknown keys are ignored and invalid enum values fall back to the documented default with a warning. Editors can validate the file against [`schema/enpin.schema.json`](../schema/enpin.schema.json).

| Key | Default | Description |
|---|---|---|
| `sourceEncoding` | `"GB18030"` | Preferred candidate when multiple CJK encodings round-trip; also used as default encoding for pure-ASCII and newly created files. |
| `writeEncoding` | `= sourceEncoding` | Target write encoding. Existing non-ASCII files are transcoded only when `writeEncoding` differs from the scope's read encoding. |
| `unmappable` | `"error"` | Gate 1 policy: `"error"` (abort and list code points), `"escape"` (`\uXXXX`), or `"drop-to-gb18030"` (auto-promote GB-family writes to `GB18030`). |
| `verifyWrite` | `true` | Gate 2 toggle: pre-write in-memory round-trip check + post-write disk read-back verification. |
| `protectUtf8` | `true` | Keeps valid non-ASCII UTF-8 files in UTF-8 when written inside a GB-configured tree. |
| `preferSourceOverUtf8` | `false` | When a BOM-less file's bytes are valid both as UTF-8 and as the configured multi-byte CJK `sourceEncoding` (for example short GBK headers), classify it as `sourceEncoding` instead of UTF-8. Enable only in trees known to be entirely legacy-encoded. CLI: `--prefer-legacy`; env: `ENPIN_PREFER_LEGACY=1`. |
| `readStrategy` | `"auto"` | `"auto"` uses byte classification; `"config"` forces decoding with `sourceEncoding` for display. |
| `autoCandidates` | `["GB18030","GBK","GB2312","Big5","Shift_JIS","EUC-KR","EUC-JP"]` | Ordered list of multi-byte CJK candidates for byte classification. Single-byte and stateful encodings are rejected. |
| `newFileLineEnding` | `undefined` | Line-ending style for newly created files (`"CRLF"` or `"LF"`). Does not alter existing files. |
| `transcodeBash` | `false` | Shell output transcoding: `false` (disabled), `true` / `"auto"`, or an explicit encoding name (e.g., `"GBK"`); `"on"`/`"off"` are accepted synonyms. The `bash`/`powershell` wrappers are registered when the Pi session starts, so turning the option on or off needs a restart; changing the value afterwards applies on the next shell call. |
| `bashFileDump` | `true` | When `transcodeBash` is enabled, single-file dump commands (`type`, `cat`, `head`, `tail`, `Get-Content`) use the file's own read encoding. |
| `autoCommit` | `false` | Opt-in: after a verified `write` or `edit`, `git add` and `git commit` only that file (Aider-style). Needs the file inside a git work tree; failures become notes, never write failures. |
| `hashlines` | `false` | Prefix text lines returned by `read`/`grep` with `<line>:<2-hex>|` Hashline anchors, which `edit` accepts through its `hashlines` input (`replace`, `delete`, `insert_after`, `insert_before` by `anchor`) to address lines without retyping them. Per call, `hashlines: true` on `read`/`grep` enables anchors without config. Env: `ENPIN_HASHLINES=1`. |
| `shellGuard` | `"block"` | Pi extension `bash`/`powershell` guard against writes that bypass the write gates (`python -c`, `iconv`, `sed -i`, `Set-Content`, `>`/`>>` redirects into source files): `"block"` refuses the command, `"warn"` runs it with a warning, `"off"` disables the guard. Use `/enpin-convert` for deliberate transcoding instead of disabling it. |
| `locale` | unset, resolves to `"zh-CN"` (`"en"` when `ENPIN_LOCALE` starts with `en`) | Language for command output and write-gate diagnostics: `"en"`, `"zh-CN"`, or `"auto"` (same resolution as unset: `ENPIN_LOCALE` / `PI_CHARSET_LOCALE`, then `"zh-CN"`). |
| `durability` | unset; backend default `"strict"`, downgraded only by `ENPIN_DURABILITY` | Durability of the staged temp file before the atomic rename: `"strict"` syncs it to storage first (a crash right after the rename never leaves a partially written target); `"write-through"` skips that sync for throughput. A matching `overrides` entry's `durability` wins over the root value. Aliases `fsync`/`sync_all` and `write_through`/`normal`/`balanced` are accepted. Enforced by the Rust core (`enpin-napi` addon, native `enpin-mcp`, shared daemon); the TypeScript fallback writer always syncs, i.e. behaves as `strict`. |
| `overrides` | `[]` | Path-based glob override rules. |

### Choosing an Unmappable-Character Policy

Keep `error` for source files unless the project explicitly requires another policy. `escape` changes file contents permanently: an unsupported character becomes literal `\uXXXX` text (a surrogate pair for supplementary characters). Reads do not reverse these escapes. Whether the result has the intended meaning depends on the language and the exact string, comment, or identifier context; it is not a general-purpose repair for C, Java, JSON, or configuration files.

`drop-to-gb18030` changes the output encoding for GB-family writes. Use it only if the compiler, editor, and downstream tools accept GB18030; it is not a way to keep a strict GBK requirement.

Keep `verifyWrite: true` for normal use. Verification adds an in-memory conversion and a full disk read after writing, so large or frequently rewritten files incur additional I/O. Disabling it trades away verification, not just logging.

### 3.1 `overrides` Matching & Specificity

- Paths are matched relative to the directory containing `.enpin.json`, with backslashes normalized to `/`; always write patterns with `/`.
- Bare patterns without `/` (e.g., `*.properties`) match basenames at any depth (`matchBase: true`); patterns containing `/` (e.g., `src/**/*.c`) match relative to the directory containing `.enpin.json` and never match the same suffix under a different parent (`src/**/*.c` does not match `lib/src/x.c`).
- Matching is **case-sensitive on every platform, including Windows**: `*.md` does not match `README.MD`, and `Docs/**` does not match `docs/readme.md`. Write patterns with the exact letter case of the on-disk relative path.
- `!` is **not** an exclusion prefix. Each rule is tested with `micromatch.isMatch(path, pattern)`, so a pattern such as `!src/skip/**` matches every path *outside* `src/skip/` and nothing inside it. Because its literal segments still count toward specificity (21 for `!src/skip/**` versus 11 for `src/**`), it also outranks the broader rule for exactly those paths and silently applies its own encoding to them. To exempt a subtree, add a more specific rule that re-declares the encoding that subtree should keep, e.g. `{ "pattern": "src/skip/**", "encoding": "UTF-8" }`.
- When multiple rules match a file, the rule with the highest segment specificity wins: literal segment `+10`, wildcard segment `+5`, `*` `+2`, `**` `+1`. Ties break by array order.
- Set `encoding` on every rule. An override that omits `encoding` is reported as ignored in the load warnings even when it only meant to tune `writeEncoding`, `newFileLineEnding`, or `durability`.
- If an override specifies `encoding` without `writeEncoding` and the root config has no migration intent (`writeEncoding == sourceEncoding`), new and pure-ASCII files in that override scope default to `override.encoding`.
- Single-byte encodings (`ISO-8859-1`, `windows-1252`) round-trip arbitrary bytes and require `"force": true` in the override rule.

### 3.2 Write Target Resolution Matrix

The table below describes configuration intent, not identical behavior across MCP `edit` backends. For portable configuration, set `force` on a matching `overrides` entry. Use explicit MCP `fix` conversion for deliberate migration of an existing file; see [MCP edit previews and encoding policies](./MCP-AND-MULTI-AGENT.md).

| On-Disk File State | No Transcode Intent (`writeEncoding == readEncoding`) | Explicit Transcode Intent (`writeEncoding != readEncoding`) |
|---|---|---|
| New file | Scope read encoding (`override.encoding` > root) | `writeEncoding` |
| Pure ASCII file | Scope read encoding | `writeEncoding` |
| UTF-8 / UTF-8 BOM | Keep UTF-8 (and existing BOM) | Keep UTF-8 when `protectUtf8: true`; convert to `writeEncoding` only when `force: true` or `protectUtf8: false` |
| Multi-byte CJK (`GBK`, `GB18030`, `Big5`, etc.) | Keep the file's classified encoding | Write as `writeEncoding` (rejected by Gate 3 if existing bytes cannot round-trip in `writeEncoding`) |
| UTF-16LE / UTF-16BE | Keep original UTF-16 with BOM | Convert to `writeEncoding` only when `force: true` |
| `force: true` or single-byte rule | Write as rule `encoding` | Write as `writeEncoding` |

### 3.3 Environment Variables & CLI Flags (No `.enpin.json`)

`enpin-mcp` and the `enpin` CLI accept flags and `ENPIN_*` variables that pin runtime defaults, so a strict GBK repository needs no config file. The legacy `PI_CHARSET_*` names are accepted as aliases for every variable below.

| Variable | `enpin-mcp` flag | Replaces | Notes |
|---|---|---|---|
| `ENPIN_ENCODING` | `--encoding <enc>` | `sourceEncoding` | Ignored as soon as a `.enpin.json` is found up the tree; that file wins outright. |
| `ENPIN_WRITE_ENCODING` | `--write-encoding <enc>` | `writeEncoding` | Same precedence as above. |
| `ENPIN_EOL` | `--eol <CRLF\|LF>` | `newFileLineEnding` | Must be `CRLF` or `LF` (case-insensitive); any other value aborts `enpin-mcp` startup. |
| `ENPIN_UNMAPPABLE` | `--unmappable <mode>` | `unmappable` | `error`, `escape`, or `drop-to-gb18030`. |
| `ENPIN_PREFER_LEGACY` | `--prefer-legacy` | `preferSourceOverUtf8` | Truthy: `1`/`true`/`yes`/`on`; falsy: `0`/`false`/`no`/`off`. Same booleans for `ENPIN_HASHLINES` and `ENPIN_AUTO_COMMIT`. |
| `ENPIN_HASHLINES` | `--hashlines` | `hashlines` | |
| `ENPIN_AUTO_COMMIT` | `--auto-commit` | `autoCommit` | |
| `ENPIN_LOCALE` | `--locale <auto\|en\|zh-CN>` | `locale` | Also consulted by `resolveLocale` when a config file exists but leaves `locale` unset or `"auto"`; accepts `en`, `en-*`, `zh`, `zh-*` (anything else resolves to `zh-CN`). |
| `ENPIN_DURABILITY` | — | `durability` | Only the write-through aliases (`write-through`, `write_through`, `normal`, `balanced`) downgrade; anything else keeps `strict`. Applied when neither the root nor the matched override sets `durability`, even with a config file present. |

## 4. Configuration Recipes

See ready-to-copy templates in [`examples/`](../examples):

### 4.1 Embedded C Project (GBK + CRLF Sources, UTF-8 Docs)

```jsonc
{
  "sourceEncoding": "UTF-8",
  "writeEncoding": "UTF-8",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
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

### 4.2 Legacy Java Web Project (GBK Primary + UTF-8 Subtrees + ISO-8859-1 Properties)

```jsonc
{
  "sourceEncoding": "GBK",
  "writeEncoding": "GBK",
  "unmappable": "error",
  "verifyWrite": true,
  "protectUtf8": true,
  "autoCandidates": ["GB18030", "GBK", "GB2312", "Big5"],
  "overrides": [
    { "pattern": "WebContent/Mobile/**", "encoding": "UTF-8" },
    { "pattern": "conf/tplt/**", "encoding": "UTF-8" },
    {
      "pattern": "*.properties",
      "encoding": "ISO-8859-1",
      "force": true,
      "writeEncoding": "ISO-8859-1",
      "unmappable": "escape"
    }
  ]
}
```

## 5. Gate Error Reference

- **Gate 1 (Unmappable Characters)**: The file on disk is untouched. Either change `writeEncoding` to `"GB18030"` / `"UTF-8"`, set `unmappable` to `"escape"` or `"drop-to-gb18030"`, or replace the unmappable character.
- **Gate 2 (Post-Write Verification Mismatch)**: The on-disk file is preserved as-is without rolling back to avoid clobbering concurrent external edits. Read the file again to inspect the current disk state before retrying.
- **Gate 3 (Unknown or Lossy Conversion Blocked)**: Check the file's actual encoding and keep a version-controlled copy before changing rules. Choose a compatible target encoding if appropriate. `force: true` overrides detection; it does not repair damaged bytes or waive round-trip checks. Do not use it merely to silence an error.
