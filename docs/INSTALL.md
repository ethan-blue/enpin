# Installation Guide

English | [简体中文](./zh-CN/INSTALL.md)

---

Enpin provides a standalone MCP server and CLI for UTF-8 and legacy encodings. The Pi extension is optional.

```sh
# Download the release archive and check SHA256SUMS first.
npm install -g ./enpin-0.3.4.tgz
enpin-mcp --help
```

## Migrating from pi-charset

- Use `enpin`, `enpin-mcp`, and `/enpin*` after installing Enpin. The legacy `pi-charset` / `pi-charset-mcp` bin aliases and `/charset*` Pi slash aliases have been removed. Uninstall any standalone `pi-charset` package (`npm uninstall -g pi-charset` and `pi remove npm:pi-charset`) before installing Enpin.
- Preview client changes with `enpin setup --dry-run`, then run `enpin setup`. New registrations use `enpin`. Existing `pi-charset` registrations are updated in place. Update manual absolute paths and keep one registration. Reconnect or refresh tool discovery in your client to pick up the short MCP tool names (`read`, `write`, `edit`, `grep`, `patch`, `check`, `fix`, where `patch` corresponds to `apply_patch`). Migrate any host permission rules (for example, to `mcp__enpin__read`). The server still accepts legacy `enpin_*` and `charset_*` calls as hidden compatibility aliases, and Pi's own tools (`read`, `write`, `edit`, `apply_patch`, `grep`) remain unchanged.
- The nearest configuration wins. Within each directory, `.enpin.json` takes precedence over `.pi-charset.json`. Each `ENPIN_*` variable overrides its `PI_CHARSET_*` equivalent.
- Recovery uses `.enpin-recovery` first and falls back to an existing `.pi-charset-recovery`. Keep a single vault. Both versions share file locks.
- Run `pi remove npm:pi-charset` before installing Enpin in Pi to avoid duplicate extensions. Before global npm installation, run `npm uninstall -g pi-charset` to free the old command names.
- `enpin doctor` detects four-tool Pi MCP direct setups, checks entrypoints and version guidance, and flags duplicate registrations. It checks `~/.pi/agent/mcp.json` and `APPEND_SYSTEM.md`. `--fix` leaves Pi configuration untouched. Run `pi mcp list` to verify connectivity.
- `enpin doctor --fix` can refresh legacy managed rules and stale entrypoints. Review your existing policy before running `enpin install-hook` to migrate an old managed hook. Avoid forcing replacement of custom hooks.

## 1. Prerequisites

| Component | Requirement |
|---|---|
| Node.js | `>= 22.19.0` |
| Pi (extension only) | `@earendil-works/pi-coding-agent >= 0.84.0` (verified on `0.84.3`, `1.2.0`, and `1.4.0`) |
| Runtime Dependencies | `iconv-lite`, `micromatch` (no Python required) |
| ripgrep | Automatically resolved from `~/.pi/agent/bin/rg(.exe)`, `rg` on `PATH`, or `@vscode/ripgrep` |

## 2. Installation & Updates

### Option A: Install from npm (Recommended)

```powershell
# Global user-level install (writes to ~/.pi/agent/settings.json)
pi install npm:enpin

# Project-level install (writes to <project>/.pi/settings.json)
pi install npm:enpin -l

# Upgrade installed packages to the latest release at any time
pi update --extensions
```

### Option B: Install from Git

```powershell
# Unpinned Git install (tracks main via pi update --extensions)
pi install git:github.com/ethan-blue/enpin

# Pin a specific release tag
pi install git:github.com/ethan-blue/enpin@v0.3.4 -l
```

When installing from a `git:` source, Pi clones the repository under `.pi/git/github.com/ethan-blue/enpin` (or `~/.pi/agent/git/...`) and runs `npm install` automatically.

### Option C: Install from a Local Directory (Offline / Intranet)

`pi install <local-path>` records the absolute path in `settings.json` without running `npm install`. When copying a source tree without `node_modules`, install production dependencies first:

```powershell
# 1. Install production dependencies inside the extension directory
cd D:\tools\enpin
npm install --omit=dev

# 2. Register the local extension path in your project
cd D:\path\to\your-project
pi install D:\tools\enpin -l
```

## 3. Optional: Scaffold `.enpin.json`

`enpin` works out-of-the-box in zero-config self-adaptive mode (automatically preserving existing file encodings and line endings, and inferring new-file encodings from same-directory siblings), and bundles the `enpin-rules` skill and `/enpin-setup` prompt template automatically.

To commit an explicit `.enpin.json` in your repository, run the built-in scaffolding commands directly inside Pi:

```text
/enpin-init --dry-run
/enpin-init
# or apply a preset template directly:
/enpin-init embedded-c
```

You can also run `scan-encoding.mjs` from the command line inside `<PKG_DIR>`:

| Install Method | Package Directory `<PKG_DIR>` |
|---|---|
| Git project-level (`-l`) | `.pi/git/github.com/ethan-blue/enpin` |
| Git user-level | `~/.pi/agent/git/github.com/ethan-blue/enpin` |
| npm project-level (`-l`) | `.pi/npm/node_modules/enpin` |
| npm user-level | `~/.pi/agent/npm/node_modules/enpin` |
| Local directory | Your local directory path (e.g., `D:\tools\enpin`) |

Run `--init` in your target project root:

```powershell
cd D:\path\to\your-project

# Preview the recommended configuration without writing to disk
node <PKG_DIR>/tools/scan-encoding.mjs . --init --dry-run

# Write .enpin.json
node <PKG_DIR>/tools/scan-encoding.mjs . --init
```

Restart Pi after creating `.enpin.json`.

## 4. Post-Install Verification

1. Run `/enpin-status` in Pi to confirm the installed Enpin version and the active mode or `.enpin.json` path.
2. Confirm how Pi routes `enpin` tools: when installed as a native Pi extension (`~/.pi/agent/settings.json` `packages`), `enpin` overrides Pi's built-in `read`, `write`, `edit`, `apply_patch`, and `grep` directly (each description starts with `[enpin]`, and an always-on identity note is injected even in zero-config mode). Do **not** register `enpin` in `~/.pi/agent/mcp.json` at the same time. In multi-client setups where prompts ask to use `enpin` or `enpin MCP`, Pi calls its built-in file tools directly rather than searching for `mcp__enpin__*` via `tool_search("enpin")`; see [MCP and multi-agent](./MCP-AND-MULTI-AGENT.md) for the full Pi-native vs. MCP-client mapping.
3. Edit a Chinese comment in a GBK file, then run `/enpin-scan` (or `node <PKG_DIR>/tools/scan-encoding.mjs <file>`) and verify the file remains `cjk/GBK`.
4. Optionally scan for pre-existing damaged files (`U+FFFD` or `锟斤拷`):
   ```text
   /enpin-scan --damaged
   ```
