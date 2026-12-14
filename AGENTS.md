# Repository Engineering Rules

## Architecture & Module Boundaries

- `src/encoding/`: Pure byte-level classification (`classify.ts`), codec normalization and unmappable detection (`converter.ts`), character-aware line-ending detection (`line-endings.ts`), image header sniffing (`mime.ts`), and streaming shell output transcoding (`stream-transcode.ts`). No Pi SDK imports belong in `src/encoding/`.
- `src/config.ts` & `src/resolve.ts`: Configuration discovery, validation, zero-config sibling inference, and side-effect-free read/write plan resolution.
- `src/edit/`: Pure exact edit planning, paths, and multi-file patch core (`paths.ts`, `plan.ts`, `hashline.ts`, `patch.ts`, `apply-patch-core.ts`, `diagnostics.ts`); only `tool.ts` and `apply-patch.ts` depend on Pi.
- `src/operations.ts` & `src/grep-core.ts`: Pi-independent read/write/edit I/O, Gate 1/2/3 enforcement, SHA-1 read baselines, path-serialized write locks, atomic temp-file replacement, and multi-encoding ripgrep core.
- `src/mcp/server.ts` & `tools/enpin-mcp.mjs`: Zero-dependency same-core stdio MCP server (`enpin-mcp`) for Codex, Antigravity, Claude Code, and other MCP clients without Pi SDK runtime imports.
- `src/grep.ts`, `src/edit-preview.ts`, `src/shell.ts`, `src/scaffold.ts`, `src/index.ts`: Pi host integration (`read`, `write`, `edit`, `apply_patch`, `grep`, optional `bash`/`powershell`, and `/enpin*` commands).
- `skills/enpin-rules/` & `prompts/enpin-setup.md`: Bundled Pi package skill and prompt template declared under `package.json` `"pi"`.

## Core Invariants

1. **Deterministic In-Process Classification**: Never shell out to Python, `file`, or `chardet`. Classification must remain deterministic and in-memory.
2. **Non-Destructive Failure**: Gate 1, Gate 3, mixed line endings, symlink targets, read-only targets, and stale SHA-1 baselines must fail before mutating the destination file. Gate 2 post-write mismatches must report the conflict and preserve on-disk state without rolling back over concurrent external edits.
3. **No Binary Test Fixtures in Git**: Construct multi-encoding byte buffers in `test/fixtures/build.ts` or inline within `test/*.test.ts`. `test/fixtures/out/` remains gitignored.

## Code & Documentation Conventions

- **Comments**: All comments in `src/`, `tools/`, `test/`, and `examples/` must be concise, factual English explaining invariants, edge cases, or platform behavior.
- **Bilingual Documentation Split**: Keep English and Simplified Chinese in separate files—never mixed in a single Markdown document:
  - Root: `README.md` <-> `README.zh-CN.md`, `CHANGELOG.md` <-> `CHANGELOG.zh-CN.md`, `CONTRIBUTING.md` <-> `CONTRIBUTING.zh-CN.md`.
  - Docs: `docs/*.md` <-> `docs/zh-CN/*.md`.
  - Update both languages together whenever user-visible behavior, commands, or configuration fields change.

## Verification & Release Gate

Run `npm run verify` before committing or tagging a release:
- `npm run typecheck` (`tsc --noEmit`)
- `npm test` (`vitest run`)
- `npm run check:release` (`tools/check-release.mjs`: verifies version parity across `package.json`, `package-lock.json`, `src/version.ts`, `CHANGELOG.md`, and `CHANGELOG.zh-CN.md`; validates `package.json` `pi` manifest resources; checks all relative Markdown links; and audits `npm pack --dry-run` tarball contents).

Read the [editing plan](docs/EDITING-PLAN.md) and [implementation record](docs/PROGRESS.md) before changing matching or search.
