# Multi-Agent Collaboration & Same-Core MCP (`enpin-mcp`)

English | [简体中文](./zh-CN/MCP-AND-MULTI-AGENT.md)

When a team maintains a permanent legacy-encoded codebase (such as GBK embedded C/H firmware or legacy Java) across **Pi**, **Codex**, **Antigravity**, and **Claude Code**, mixing different third-party encoding tools causes subtle rule drift and silent corruption.

`enpin` solves this with **one shared core, two runtime form factors, and one Git commit gate** reading the same repository `.enpin.json`:

1. **Native Pi Extension (`src/index.ts`)**: Overrides Pi's built-in `read`, `write`, `edit`, `apply_patch`, and `grep` in place (marking every tool description with `[enpin]` and injecting a brief always-on Pi identity note on `before_agent_start`, even in zero-config mode) alongside `shellGuard` interception and `/enpin*` commands. Routes `read`, exact `edit`, `grep`, and their `/enpin-undo` through the in-process Rust N-API addon (`enpin-napi`) directly inside `node.exe` when available, with persistent child (`NativeCharsetClient`) and TypeScript (`src/operations.ts`) fallbacks.
2. **Same-Core Stdio MCP Server (`enpin-mcp`)**: Ships compiled standard ESM in `dist/` (runs cleanly when installed inside `node_modules/enpin/` with **no external MCP SDK dependencies** and **optional Pi peer dependencies** so standalone installs do not pull in Pi). Exposes the exact same deterministic byte classifier, Gate 1/2/3 write protection, SHA-1 baselines & request-level `expectedVersion` concurrency, Windows atomic retry replacement, 4 edit modes, multi-file `apply_patch`, multi-encoding `grep`, bounded views, controlled EOL/encoding repair, and zero-side-effect dry-run undo to **Codex**, **Antigravity**, **Claude Code**, **Cursor**, and **Windsurf**.
3. **Git Pre-Commit Encoding Gate (`enpin install-hook`)**: Runs on the exact same compiled core (`dist/`), inspects actual Git index stage-0 blobs (`--staged`, handling Chinese/special paths via `-z` and honoring `.gitattributes` + `core.hooksPath`), and blocks damaged bytes, mixed CRLF/LF, or encoding drift before they enter Git history.

---

## 1. Quick MCP Setup (Zero `.enpin.json` Required)

**No `.enpin.json` file is required in your repository.** `enpin-mcp` runs in zero-config adaptive mode out of the box (byte classification + 3-level sibling inference + `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` auto-inheritance + multi-CJK `grep`).

If you want to pin defaults for a strict GBK repo **without adding a `.enpin.json` file**, pass CLI flags (`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`) or `ENPIN_*` environment variables directly to `enpin-mcp`.

Print ready-to-paste snippets or run one-command idempotent setup (registers permanent absolute `node` + `enpin-mcp.mjs` paths without touching third-party MCP servers, and verifies GBK/CRLF round-trip in an isolated temp dir):

```bash
# Automatic detection & registration for Codex / Antigravity / Claude / Cursor
npx enpin setup --dry-run
npx enpin setup
npx enpin setup --uninstall
npx enpin setup --rollback

# Diagnostics, health JSON, and safe repair of stale enpin entries
npx enpin doctor --json
npx enpin doctor --fix

# Local-only sanitized incident feedback (never uploads or opens browsers; set ENPIN_DIAGNOSTICS=0 to disable)
npx enpin feedback list
npx enpin feedback preview <fingerprint>

# Or print config snippets manually
npx enpin mcp-config --client codex
npx enpin mcp-config --client cursor --local
npx enpin mcp-config --client antigravity
npx enpin mcp-config --client claude
```

### Pi native extension vs. MCP clients (multi-agent tool mapping)

In multi-client setups (such as orchestrators running Codex, Antigravity, Claude Code, and Pi against the same repository), **Pi should use the native extension (`~/.pi/agent/settings.json` `packages`) without duplicating `enpin` in `~/.pi/agent/mcp.json`**, while non-Pi hosts connect to `enpin-mcp`:

| Client / Form | Registration | Read / Search / Edit / Write / Patch | Check / Fix / Undo |
| --- | --- | --- | --- |
| Pi — Native extension (recommended) | `~/.pi/agent/settings.json` (`packages`) | Built-in `read`, `grep`, `edit`, `write`, `apply_patch` (all `[enpin]`) | `/enpin`, `/enpin-explain`, `/enpin-normalize-eol`, `/enpin-convert`, `/enpin-undo` |
| Pi — Direct MCP | `~/.pi/agent/mcp.json` (`--client pi`, `direct`) | `mcp__enpin__read`, `mcp__enpin__grep`, `mcp__enpin__edit`, `mcp__enpin__write` | Optional (`patch`, `check`, `fix` if exposed) or `enpin` CLI |
| Codex / Antigravity / Claude Code / Cursor | Client MCP config (`enpin-mcp`) | MCP `read`, `grep`, `edit`, `write`, `patch` (e.g. `mcp__enpin__*`) | MCP `check`, `fix` (includes `undo`) |

Because Pi's native extension registers `read`, `write`, `edit`, `apply_patch`, and `grep` as direct built-in tools (not deferred MCP tools), `tool_search("enpin")` will not list a separate MCP server—and does not need to. Each overridden tool description starts with `[enpin]`, and `enpin` injects a concise always-on Pi identity note so prompts or shared rules mentioning `enpin`, `enpin MCP`, or `mcp__enpin__*` route straight to Pi's built-in tools even when no `.enpin.json` file exists.

### Pi direct MCP

Start the server with `--client pi` for either backend. The Pi 1.10 direct client also identifies itself during initialization. Each successful text read shows `[expectedVersion=…]`. Pass that SHA-1 as `expectedVersion` for the next edit and use the new version returned after a verified write. Dry runs do not issue a new write version.

Pi limits model-visible text to 20 KiB. Batch reads share that budget. Headers use `paths[i]` for paths longer than 512 UTF-8 bytes, where `i` starts at zero. Follow the `offset` hint for ordinary windows. If an outline, symbol or range is truncated, read narrower line windows. For a line that cannot fit, use `grep` to locate the relevant text. These rules apply to direct MCP connections, not the built-in Pi extension.

Pi exposes MCP server tools in `codemode` mode by default. For the four file tools to appear as plain `mcp__enpin__read`, `mcp__enpin__edit`, `mcp__enpin__grep`, and `mcp__enpin__write` without codemode wrapping, the `enpin` entry in `~/.pi/agent/mcp.json` must resolve `read`, `edit`, `grep`, and `write` to `"direct"`: either through a server-level `"exposure": "direct"`, or through a `"toolExposure"` object keyed by exact tool name or `*` pattern (Pi checks exact keys first, then patterns in insertion order, then falls back to `exposure`, then to `codemode`). `toolExposure` must be an object; a bare `"toolExposure": "direct"` string is invalid. `npx enpin setup` does not write this file for Pi; until the entry is corrected, `npx enpin doctor` reports `Pi Enpin tools not exposed directly: ...`.

```jsonc
{
  "mcpServers": {
    "enpin": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/node_modules/enpin/tools/enpin-mcp.mjs", "--client", "pi"],
      "exposure": "direct",
      "toolExposure": { "patch": "hidden", "check": "hidden", "fix": "hidden" } // optional: keep only the four file tools model-visible
    }
  }
}
```

### Share a local diagnostic

Review `feedback preview <fingerprint>` locally, then open the [plain GitHub issue page](https://github.com/ethan-blue/enpin/issues/new) and paste only the text you choose to share. The preview does not submit anything.

The legacy `feedback issue-url <fingerprint>` command puts the sanitized title and body in the URL query. It does not post an issue, but opening or sharing that URL exposes those fields. Use it only if you deliberately want a prefilled link.

A reported client label is not proof of a live host, and a package self-check does not verify the configured host. An `unknown` or `uncertain` outcome does not mean files were unchanged.

### Codex (one-command CLI or `~/.codex/config.toml`)

```bash
# Zero-config (no .enpin.json needed)
codex mcp add enpin -- npx -y -p enpin enpin-mcp

# Or pin GBK + CRLF + short-header protection via CLI flags (still zero JSON files in repo)
codex mcp add enpin -- npx -y -p enpin enpin-mcp --encoding GBK --eol CRLF --prefer-legacy
```

### Antigravity / Cursor / Windsurf (`mcp_config.json`)

```json
{
  "mcpServers": {
    "enpin": {
      "command": "npx",
      "args": ["-y", "-p", "enpin", "enpin-mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add enpin -- npx -y -p enpin enpin-mcp
```

---

## 2. Exposed MCP Tools

All 7 tools share one in-memory session `ReadScope` (SHA-1 read baselines + bounded undo journal + nanosecond-stamped content cache):

| Tool | Purpose |
| --- | --- |
| `read` | Encoding-safe read with `outline`, `ranges`, `offset`/`limit`, `hashlines`, strict byte budgets (including single giant lines), and SHA-1 `version` in `structuredContent` |
| `write` | Full-file write through Gate 1/2/3 (pre-write NUL guard, Gate 2 before `autoCommit`), optional `expectedVersion`, atomic Windows retry, undo, and structured status (`applied`/`verified`/`committed`/`undoId`/`version`/`encoding`/`eol`/`bytesOnDisk`) |
| `edit` | Exact edit supporting `edits` (S/R), `hashlines`, `patch`, and `wholeFile` with optional `expectedVersion`, updated anchors, and structured status; may advertise `dryRun` and `expectedPlanVersion` |
| `patch` | Pre-validated multi-file patch (corresponds to `apply_patch`: `*** Begin Patch`, Aider S/R, unified diff) with deadlock-free path locks, move source re-verification before unlink, and batch undo |
| `grep` | Multi-encoding ripgrep (`UTF-8`, `GB18030`, `GBK`, `Big5`, `Shift_JIS`, `EUC-KR`, `EUC-JP`, `UTF-16`) with `filesOnly` and `hashlines`, and explicit failure propagation (`isError: true` on invalid regex or execution failure; never disguised as no matches) |
| `check` | Read-only file rule trace (`path` provided) or workspace health scan (`path` omitted) |
| `fix` | Controlled `normalize_eol`, `auto_fix_eol`, `convert`, and `undo` (with zero-side-effect `dryRun: true` preview) without touching shell scripts |

`tools/list` exposes only these 7 short names (`read`, `write`, `edit`, `grep`, `patch`, `check`, `fix`, where `patch` corresponds to `apply_patch`). Legacy `enpin_*` and `charset_*` names remain accepted on `tools/call` as hidden compatibility aliases. Clients upgrading from `0.3.0` or earlier may need to reconnect or refresh tool discovery. For host tool prefixes and permission rules, migrate from legacy names (such as `mcp__enpin__enpin_*` or `mcp__charset__*`) to the short names (for example, `mcp__enpin__read`). Pi's own built-in tools (`read`, `write`, `edit`, `apply_patch`, `grep`) remain unchanged.

`read` and `grep` include the displayed text in `structuredContent.text` as well as in the standard MCP text block. Clients that prefer structured output can still see source text and matching lines. A file edit should use the `version` returned by the read as `expectedVersion`.

**Preview a single-file edit.** Use this only when the active MCP server advertises `edit.dryRun` in `tools/list`. With `dryRun: true`, the tool does not stage a replacement, replace the file, or create an undo entry. Review `structuredContent.plan`: current and proposed primary-byte SHA-1 digests (`observedVersion` and `plannedVersion`), encoding, BOM, line endings and byte counts. The text excerpt is bounded and may be omitted; it is not a full diff.

**Check the reviewed plan when applying.** For an existing file, if the server advertises `expectedPlanVersion`, send the same edit and set it to the reviewed `plan.plannedVersion`. When you supply this optional parameter, you must also set `expectedVersion` explicitly to the `version` returned by `read` for that file; both digests in this request must be 40 lowercase SHA-1 hex digits. A stale file is rejected as `STALE_VERSION`; if the file still matches but freshly planned output bytes differ, the request is rejected as `STALE_PLAN` before writing. Re-read or preview again and review the change before retrying.

Neither a preview nor a matching digest authorizes a write or proves that Windows alternate data streams (ADS) are absent or will be preserved, including streams added after preview. Some native Rust mutation paths refuse when they detect named streams; this does not cover every native operation or establish equivalent Node/Pi protection.

For a union of exact strings, pass `patterns` with up to 16 literals in place of `pattern`. Each matching line is returned once. For pagination, start with `page: {}` and a `limit` of up to 100. Continue with `page` set to the returned `nextCursor` and keep the same query, scope, and options. Pages use relative path and line order, require `context: 0`, and return matching lines. A cursor resumes a live query, so changes to the project can affect later pages.

In native files-only search, `limit` bounds the number of returned files. Each row counts distinct matching lines in that file; multiple hits on the same line count once. Line pagination does not combine with `filesOnly`.

Multi-file patches preflight their inputs, then apply operations one at a time. Each replacement is atomic for that file, not for the batch. An error or cancellation can leave partial changes on disk. Re-read the affected paths before retrying. If a batch undo target or ID is returned, it covers only the operations or substeps recorded in that session, not necessarily the entire request.

For a `fix` undo, use `target: "batch:1"` for the exact batch or `target: "./b1"` for the file. Bare `"b1"` is shorthand when only the batch is journaled. If both selectors match undo entries, the native backend refuses instead of guessing; Node keeps its existing literal-first behavior. Dry runs use the same selection.

---

## 3. Understanding Encoding Policies & `--prefer-legacy` (`preferSourceOverUtf8`)

Keep three distinct policy concepts clear when configuring a repository:

- **Preserve**: Existing files keep their detected encoding, BOM, and line endings by default (`protectUtf8: true` preserves UTF-8 files).
- **Default**: `--encoding` / `sourceEncoding` and `--eol` / `newFileLineEnding` choose the encoding/EOL for new files, pure-ASCII files, or tie-breaking when no stronger byte evidence exists.
- **Force**: For portable, schema-valid configuration, put `"force": true` inside the matching `overrides` entry in `.enpin.json`, not at the top level. Single-byte codepages such as `windows-1252` require it; it does not make ordinary edits transcode identically across backends.

Do not rely on ordinary editing to migrate existing files between GBK and UTF-8. In Windows previews with the same files and rules, Node retained existing GBK or UTF-8 BOM under a forced cross-encoding rule, while Rust could plan the target encoding; pure ASCII could also yield different plans. For an intentional migration use `fix` with `action: "convert"` and explicit `to`; first inspect its separate `dryRun: true` summary. A convert preview does not return the `edit` plan digest.

> **Scope `--prefer-legacy` / `preferSourceOverUtf8` carefully on mixed repos**: Whenever BOM-less UTF-8 bytes also decode losslessly as GBK (for example `# 你好` in UTF-8 is also valid GBK bytes `# 浣犲ソ`), `preferSourceOverUtf8: true` resolves the overlap in favor of GBK. For mixed repos containing both legacy C/H files and UTF-8 Markdown/JSON docs, scope `"preferSourceOverUtf8": true` to legacy source overrides (e.g. `src/**/*.c`, `include/**/*.h`) and keep `docs/**` / `*.md` / `*.json` on UTF-8, rather than passing `--prefer-legacy` globally.

```jsonc
{
  "$schema": "./node_modules/enpin/schema/enpin.schema.json",
  "sourceEncoding": "GBK",
  "writeEncoding": "GBK",
  "protectUtf8": true,
  "preferSourceOverUtf8": true,
  "transcodeBash": "auto",
  "newFileLineEnding": "CRLF",
  "overrides": [
    { "pattern": "docs/**", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" },
    { "pattern": "*.{md,json}", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" }
  ]
}
```

---

## 4. Parallel Multi-Agent Workflow (`expectedVersion`, `git worktree` & Pre-Commit Gate)

Know what each safety layer guarantees:

- **Request-level `expectedVersion`**: Pass the SHA-1 `version` returned by `read` (or `"absent"` for new files) to `write` / `edit`. Even when two logical agents share one MCP process, a stale writer is rejected with `[STALE_VERSION; not_applied]` instead of overwriting the other agent's edit.
- **Atomic replacement per file + cooperative path locks**: Replacement avoids exposing a partially written file. Path locks coordinate participating enpin processes under the same OS user and shared private lock root; they neither lock out external editors nor make a batch transactional.
- **Isolate concurrent agents with `git worktree`**: Give Pi, Codex, and Antigravity separate worktrees (e.g. main checkout for Keil + Pi, secondary worktree for Codex/Antigravity) so parallel writers never collide.
- **Install the Git pre-commit hard gate once** (honors `core.hooksPath` and automatically shares across linked worktrees via `git rev-parse --git-common-dir`):

```bash
enpin install-hook --strict-eol
```

Run this from a persistent local installation of enpin. The generated hook invokes the recorded bundled CLI directly. If that path is missing or unreadable, it blocks the commit locally without contacting a package registry. Restore or relink the local installation, then rerun the installer with the same policy flags to refresh a recognized managed hook. If the flags would change the policy, including by omitting a previous flag, the installer preserves the existing hook and prints the exact refresh flags. Unknown or hand-edited hooks are not refreshed automatically. Use `--force` only after reviewing an intentional replacement.

- **Declare agent rules in project `AGENTS.md` / `GEMINI.md`**: MCP `instructions` guide tool choice but cannot disable host-native tools on their own; instruct Codex and Antigravity explicitly to use `enpin` MCP tools for source files and keep the Git `pre-commit` hook active as the final gate. Shared rules that say "use `enpin` / `enpin` MCP" work across all hosts: MCP clients invoke `enpin-mcp` (`mcp__enpin__*`), while Pi with the native extension satisfies the rule through its built-in `[enpin]` tools directly.

---

## 5. Shared Local Rust Daemon & High-Concurrency Scaling (`--shared` / `--daemon`)

When running many concurrent MCP sessions (4–32+ parallel subagents across Codex, Antigravity, Claude Code, and Cursor) against the same codebase, launching separate standalone `enpin-mcp` instances causes each process to build its own trigram index and file cache.

The daemon shares the search index, watcher and decoded cache. Each session has its own read baselines, undo journal and cancellation state. Before reading requests, clients fall back to standalone mode if the version or environment settings for durability, locking, recovery or stream preservation differ.

```bash
# Attach any MCP client to the shared local daemon (auto-spawns once on demand; fails open to standalone)
enpin-mcp --shared --cwd /path/to/repo

# Or enable globally via environment variable
ENPIN_SHARED_DAEMON=1 enpin-mcp

# Force standalone mode even when ENPIN_SHARED_DAEMON=1 is set
enpin-mcp --standalone

# Inspect or stop the running local daemon (supports --daemon-endpoint / ENPIN_DAEMON_ENDPOINT)
enpin-mcp --daemon-status
enpin-mcp --daemon-stop
```

- **Transport & security**: Uses full-duplex `FILE_FLAG_OVERLAPPED` Windows Named Pipes (`\\.\pipe\enpin-daemon-v1-<user>-<ver>`, `PIPE_REJECT_REMOTE_CLIENTS`, `CreateProcessW` with `bInheritHandles = FALSE` so client stdio pipes never hang on exit) and `0o600` per-user Unix Domain Sockets on Linux/macOS. Concurrent daemon starters serialise stale-socket probing and rebinding through a sibling `<socket>.lock` file, and the spawned daemon runs in its own session (`setsid`). Auto-exits after `ENPIN_DAEMON_IDLE_SECS` (default `600` seconds) with zero active clients.
- **Measured 32-process scaling (400-file mixed GBK+UTF-8 workspace)**: Cuts P95 latency `5.69×` (`641.78 ms → 112.83 ms`), raises aggregate throughput `+56.3%` (`231.6 → 362.0 ops/s`), and reduces aggregate RSS memory by `56.8%` (`421.0 MiB → 182.0 MiB`).
