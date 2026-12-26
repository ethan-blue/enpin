# Host Compatibility & Verification

English | [简体中文](./zh-CN/COMPATIBILITY.md)

---

## 1. Integration Forms per Host

Every host below drives the same core: the same deterministic byte classifier, Gate 1/2/3 write protection, and `.enpin.json` resolver described in the [configuration guide](./CONFIG-GUIDE.md). `enpin-mcp` advertises the short tool names `read`, `write`, `edit`, `grep`, `patch`, `check`, and `fix` in `tools/list` (since 0.3.1); the legacy `enpin_*`/`charset_*` names remain accepted as hidden aliases on `tools/call`, and the package smoke test fails if `apply_patch` or any legacy name leaks into `tools/list`.

| Host | Form | Registration file (`enpin setup` / `doctor`) | Managed routing rules |
|---|---|---|---|
| Pi (`@earendil-works/pi-coding-agent`) | **A. Native extension** via `pi install npm:enpin`. Overrides Pi's built-in tools (`read`, `write`, `edit`, `apply_patch`, `grep`) in place with `[enpin]` descriptions, adds `shellGuard` and `/enpin*` commands. | `~/.pi/agent/settings.json` (`packages`), or `$PI_CODING_AGENT_DIR/settings.json` | `native`: injects an always-on Pi identity note (even in zero-config mode) plus conditional `.enpin.json` rules, and loads the bundled `skills/enpin-rules` |
| Pi | **B. Direct MCP**: `mcpServers.enpin` started with `--client pi`; exposes four tools (`read`, `edit`, `grep`, `write`). Requires `toolExposure`; see section 2. | `~/.pi/agent/mcp.json`, or `$PI_CODING_AGENT_DIR/mcp.json` | Optional guidance in `~/.pi/agent/APPEND_SYSTEM.md` (`mcp__enpin__read` + `expectedVersion`); `enpin setup` never writes Pi files |
| Codex CLI/IDE (`codex`) | Stdio MCP | `~/.codex/config.toml` (honors `CODEX_HOME`) | `AGENTS.md` in `~/.codex` and every `~/.codex_*` profile directory |
| Antigravity CLI (`agy`) | Stdio MCP | `~/.gemini/config/mcp_config.json` | `~/.gemini/GEMINI.md` |
| Claude Code (`claude`) | Stdio MCP | `~/.claude.json` | `~/.claude/CLAUDE.md` |
| Cursor | Stdio MCP | `~/.cursor/mcp.json` | Not applicable: Cursor reads per-workspace `.cursor/rules` instead of one global Markdown file |

Use exactly one Pi form. When `settings.json` lists `enpin` **and** `mcp.json` registers the server, `enpin doctor` reports `Conflicting Pi extension and MCP registrations; keep one Enpin integration`; a leftover `pi-charset` package is reported as degraded with the command to remove it (`pi remove npm:pi-charset`), and a legacy `mcpServers.pi-charset` key must be renamed to `enpin`.

In **Form A (Pi native extension)**, Pi's built-in `read`, `write`, `edit`, `apply_patch`, and `grep` **are** `enpin` and are registered directly to the model (not deferred behind `tool_search`). Prompts or cross-agent rules asking for `enpin`, `enpin MCP`, or `mcp__enpin__*` map directly to those built-in tools without calling `tool_search("enpin")`. In **Form B (Pi direct MCP)** and external MCP hosts (Codex, Antigravity, Claude Code, Cursor), the same core is exposed via `enpin-mcp`'s short tool names (`read`, `write`, `edit`, `grep`, `patch`, `check`, `fix`, prefixed as `mcp__enpin__*` where the host namespaces MCP tools).

`enpin setup` registers Codex, Antigravity, Claude Code, and Cursor only (detected hosts unless `--clients` narrows the list). It writes permanent absolute `node` + `tools/enpin-mcp.mjs` paths (or the native `enpin-mcp` binary) with `--client <id>`, preserves every unrelated key on an existing `enpin` entry, keeps timestamped backups under `%LOCALAPPDATA%\enpin\setup-backups` (Windows) / `~/Library/Application Support/enpin/setup-backups` (macOS) / `$XDG_STATE_HOME/enpin/setup-backups` (Linux), and verifies a GBK + CRLF read/edit/undo round-trip in an isolated temp directory. It requires Node `>= 22.19.0`.

## 2. Pi Direct MCP Requires `toolExposure`

Pi exposes MCP server tools as `codemode` by default; only tools whose resolved exposure is `direct` are callable as ordinary tools. `enpin doctor` therefore requires `read`, `edit`, `grep`, and `write` to resolve to `direct`, mirroring Pi's `getMcpToolExposure`: the exact `toolExposure` key first, then `*` patterns in insertion order, then the server-level `exposure`, otherwise `codemode`.

Minimal `~/.pi/agent/mcp.json` (use absolute paths from `npm root -g`; a bare `node`/`nodejs` resolved from `PATH` is also accepted):

```json
{
  "mcpServers": {
    "enpin": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/enpin/tools/enpin-mcp.mjs", "--client", "pi"],
      "toolExposure": { "read": "direct", "edit": "direct", "grep": "direct", "write": "direct" }
    }
  }
}
```

Accepted variants: server-level `"exposure": "direct"`; `"toolExposure": { "*": "direct" }`; hiding the remaining tools alongside the direct mapping, e.g. `"toolExposure": { "read": "direct", "edit": "direct", "grep": "direct", "write": "direct", "patch": "hidden", "check": "hidden", "fix": "hidden" }`; or the native binary as `command` with `"args": ["--client", "pi"]`.

`enpin doctor` reports the Pi entry as `degraded` when any of the following holds: `enabled: false` or `disabled: true`; `toolExposure` is not an object (for example the string `"direct"`); one of the four tools resolves to anything but `direct` (`Pi Enpin tools not exposed directly: ...`); `type` is not `stdio` or the entry uses a remote `url`; `--client` is present with a value other than `pi`; the script or binary path does not exist; or `mcpServers.pi-charset` is still used instead of `enpin`. With a valid entry the status is `registered` (`Pi Enpin MCP direct configured (read, edit, grep, write)`).

Direct MCP output follows Pi's limits: model-visible text is bounded to 20 KiB per response and each successful text read shows `[expectedVersion=...]` to pass to the next `edit`. These rules apply to direct MCP connections only, not to the built-in extension. See [MCP and multi-agent](./MCP-AND-MULTI-AGENT.md).

## 3. Pi Host Matrix

`package.json` declares **optional** `peerDependencies` on `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and `@earendil-works/pi-tui` (all `>= 0.84.0`, plus `typebox`), so the standalone MCP server and CLI install into non-Pi hosts without pulling Pi in. `engines.node` is `>= 22.19.0`.

CI (`.github/workflows/ci.yml`) runs `npm run build`, `check:release`, `typecheck`, and the full test suite on `ubuntu-latest` and `windows-latest` with Node 22 and 24 against the lockfile host `1.8.0` (`PI_HOST_VERSION` defaults to `1.8.0`), plus Node 24 jobs that install host `0.84.0` (Ubuntu), `1.4.0` (Ubuntu and Windows), and `1.7.0` (Ubuntu and Windows) with `PI_HOST_VERSION` pinned to each.

Verified locally for this release (v0.3.5, Windows 11 / Node 24.18.0, lockfile host `1.8.0`, `PI_HOST_VERSION=1.8.0`, `ENPIN_REQUIRE_RUST=1`): `cargo test --release --workspace` 297 passed / 0 failed, `npm run build` PASS, `npm run typecheck` PASS, full Vitest suite 1,017 passed / 2 expected fail / 14 skipped across 87 files (5 files skipped), `check-release` PASS.

Historical measurements on the v0.1.x line (counts reflect the suite at that time):

| Environment | Host Version | Typecheck | Full Test Suite | Extension Loader (`discoverAndLoadExtensions`) | CLI Smoke (`pi --mode rpc`) |
|---|---|---|---|---|---|
| v0.1.5-rc.1 working tree, Windows 11 / Node 24.18.0 | `0.84.0`, `1.4.0`, `1.7.0` | PASS | 354 passed, 6 skipped per host | PASS | PASS on `1.4.0` from the installed tarball |
| v0.1.5-rc.1 candidate, Windows 11 / Node 22.23.4 | `1.4.0` | PASS | 325 passed, 6 skipped | PASS | — |
| v0.1.5-rc.1 working tree, Windows 11 / Node 24.18.0, global install | `1.8.0` | PASS | 354 passed, 6 skipped | PASS | PASS (`enpin-status`, `enpin-init`, `enpin-undo`, `enpin-scan` via RPC); also the host for the 720-run model evaluation |
| v0.1.5-rc.1 `ab27a68`, GitHub Actions `ubuntu-latest` / Node 22, 24 | `0.84.0`, `1.4.0`, `1.7.0` | PASS | 354 passed, 6 skipped per job; POSIX mode and symlink cases executed | PASS | — |
| v0.1.5-rc.1 `ab27a68`, GitHub Actions `windows-latest` / Node 22, 24 | `1.4.0`, `1.7.0` | PASS | 354 passed, 6 skipped per job | PASS | — |
| v0.1.2 lockfile, Windows / Node 24 | `1.4.0` | PASS | 271 passed, 2 POSIX-only tests skipped | PASS | — |
| v0.1.1 lockfile, Windows / Node 24 | `1.4.0` | PASS | 270 passed, 2 POSIX-only tests skipped | PASS | — |
| Historical v0.1.0 lockfile | `0.84.3` | PASS | PASS | PASS | — |
| Local Host Junction | `1.2.0` / `1.2.0` / `1.2.0` / `1.2.0` | PASS | PASS | PASS | PASS |
| Clean Tarball Unpack | `1.4.0` | — | — | PASS | — |

The `ab27a68` rows come from [CI run 47492178717](https://github.com/ethan-blue/enpin/actions/runs/47492178717), which exercises every job in `.github/workflows/ci.yml`; the first hosted run of the candidate was [47277976527](https://github.com/ethan-blue/enpin/actions/runs/47277976527) at `8f9e98e`. On-demand timing runs live in `.github/workflows/bench.yml` (see the progress record). The one-test difference between operating systems is the Windows-only sharing-lock case against the two POSIX-only cases in `test/regressions.test.ts`.

The root `overrides` entry keeps the checkout's host dependency on a patched `undici` and pins `minimatch`/`semver` under the host. npm ignores dependency-package overrides when this extension is installed into another application: update and audit your actual Pi installation separately.

## 4. Cross-Version API Adaptations (`0.84.0` – `1.8.0`)

| Location | Host Change | Adaptation |
|---|---|---|
| `src/grep.ts` tool `execute` 5th parameter | `ExtensionContext` in `0.84.3` -> `ExtensionToolContext` in `1.2.0+` (adds `tools` and `executeTool`) | Derived via `Parameters<typeof builtin.execute>[4]` so all versions typecheck cleanly |
| `test/host-integration.test.ts` | Extension loader verification | Calls `discoverAndLoadExtensions` exported by `@earendil-works/pi-coding-agent` |
| `src/index.ts` command registration | `pi.registerCommand` | Registers `/enpin`, `/enpin-status`, `/enpin-init`, `/enpin-undo`, `/enpin-scan`, `/enpin-explain`, `/enpin-normalize-eol`, and `/enpin-convert` (eight commands), verified across host versions |
| `src/mcp/server.ts` | MCP client identification | `--client pi` and the initialize handshake both select the Pi direct output budget (`20 KiB` text, `[expectedVersion=...]` headers); other clients keep the generic `50 KiB` read cap |

## 5. Host Junction Verification Workflow (Windows)

To run the full test suite against a globally installed Pi version without modifying the repository's lockfile:

```powershell
# 1. Locate global npm root and installed Pi version
npm root -g
pi --version

# 2. Copy repository excluding node_modules and .git
robocopy D:\path\to\enpin D:\tmp\pi-host-check /E /XD node_modules .git

# 3. Junction non-@earendil-works dependencies from the repository lockfile
node -e "const fs=require('fs'),p=require('path');const src='D:/path/to/enpin/node_modules',dst='D:/tmp/pi-host-check/node_modules';fs.mkdirSync(dst,{recursive:true});for(const e of fs.readdirSync(src)){if(e==='@earendil-works')continue;fs.symlinkSync(p.join(src,e),p.join(dst,e),'junction')}"

# 4. Junction @earendil-works packages from the global Pi installation
node -e "const fs=require('fs');const g='<npm-root-g>/@earendil-works/pi-coding-agent',dst='D:/tmp/pi-host-check/node_modules/@earendil-works';fs.mkdirSync(dst,{recursive:true});for(const n of ['pi-coding-agent','pi-ai','pi-tui','pi-agent-core'])fs.symlinkSync(n==='pi-coding-agent'?g:g+'/node_modules/@earendil-works/'+n,dst+'/'+n,'junction')}"

# 5. Run typecheck and full test suite (PI_HOST_VERSION asserts the active host version)
cd D:\tmp\pi-host-check
npm run typecheck
$env:PI_HOST_VERSION='1.8.0'; npx vitest run

# 6. CLI RPC smoke check
cd $env:TEMP
pi --mode rpc -e D:/tmp/pi-host-check/src/index.ts --no-mcp --no-session < NUL
```

## 6. Version Consistency Assertions

`test/host-integration.test.ts` enforces three version invariants:
1. The runtime `VERSION` exported by `@earendil-works/pi-coding-agent` must match `node_modules/@earendil-works/pi-coding-agent/package.json`.
2. When `PI_HOST_VERSION` is set in the environment, `VERSION` must equal `process.env.PI_HOST_VERSION`.
3. `PLUGIN_VERSION` from `src/version.ts` must equal the `version` field of `package.json`.
