// Host Adapter Registry for idempotent, non-destructive `enpin setup`, `uninstall`, `rollback`, and `doctor`.
// Uses permanent absolute Node + MCP entrypoints (no npx cache flakiness, no shell interpolation, no network on startup)
// Keep configuration inspection separate from standalone package verification.
import { spawnSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { stripJsonComments } from "../config";
import { PLUGIN_VERSION } from "../version";
import type { PackageProbeStage } from "../diagnostics/incidents";

export type HostClientId = "pi" | "codex" | "agy" | "claude" | "cursor";

export type AdapterStatus =
  | "not_installed"
  | "unregistered"
  | "registered"
  | "handshake_verified" // Retained API value; not set by configuration/package checks.
  | "degraded";

export interface ClientInspection {
  readonly id: HostClientId;
  readonly label: string;
  readonly detected: boolean;
  readonly cliPath: string | null;
  readonly configPath: string;
  readonly status: AdapterStatus;
  readonly detail: string;
  readonly entrypoint?: { readonly command: string; readonly args: readonly string[] };
}

export interface SetupActionResult {
  readonly id: HostClientId;
  readonly label: string;
  readonly configPath: string;
  readonly action: "registered" | "updated" | "unchanged" | "uninstalled" | "rolled_back" | "skipped" | "failed";
  readonly status: AdapterStatus;
  readonly detail: string;
}

export interface HostRuleInspection {
  readonly client: HostClientId;
  readonly path: string;
  readonly aliases?: readonly string[];
  readonly status: "installed" | "missing" | "native" | "not_applicable" | "malformed";
  readonly detail: string;
}

export interface HostRuleActionResult {
  readonly client: HostClientId;
  readonly path: string;
  readonly aliases?: readonly string[];
  readonly action: "installed" | "updated" | "unchanged" | "uninstalled" | "rolled_back" | "skipped" | "failed";
  readonly detail: string;
}

export interface SetupOptions {
  readonly clients?: readonly HostClientId[];
  readonly dryRun?: boolean;
  readonly uninstall?: boolean;
  readonly rollback?: boolean;
  /** Install/update/remove managed host routing rules (AGENTS.md / CLAUDE.md / GEMINI.md). Defaults to true. */
  readonly rules?: boolean;
  readonly encoding?: string;
  readonly eol?: "CRLF" | "LF";
  readonly preferLegacy?: boolean;
  readonly hashlines?: boolean;
  readonly autoCommit?: boolean;
  /** Optional shared local daemon flag (`--shared`) for native Rust MCP registrations. */
  readonly shared?: boolean;
  readonly homeDir?: string;
  readonly stateDir?: string;
  readonly nodePath?: string;
  readonly mcpEntryPath?: string;
  /** Optional standalone native Rust MCP binary path; when set, registers direct execution with zero Node overhead. */
  readonly nativeBinPath?: string | null;
  readonly skipSmokeTest?: boolean;
}

export interface SmokeTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly protocolVersion?: string;
  readonly toolCount?: number;
  readonly engine?: "rust-native" | "node";
  readonly failureStage?: PackageProbeStage;
  readonly detail: string;
}

/**
 * Locate the prebuilt or locally-compiled native Rust `enpin-mcp` executable for the current OS/arch.
 * Respects `ENPIN_ENGINE=node` to opt out cleanly to the Node.js implementation.
 */
export function resolveNativeMcpBinary(packageRoot?: string): string | null {
  if (((process.env.ENPIN_ENGINE ?? process.env.PI_CHARSET_ENGINE) ?? "").trim().toLowerCase() === "node") return null;
  const root = packageRoot
    ? path.resolve(packageRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(root, "bin", `enpin-mcp-${process.platform}-${process.arch}${ext}`),
    path.join(root, "rust", "target", "release", `enpin-mcp${ext}`),
  ];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* absent */ }
  }
  return null;
}

export function checkNodeRequirement(versionStr = process.versions.node): { ok: boolean; current: string; required: string } {
  const [maj, min] = versionStr.split(".").map((n) => Number(n) || 0);
  const ok = maj > 22 || (maj === 22 && min >= 19);
  return { ok, current: versionStr, required: ">=22.19.0" };
}

function defaultHome(override?: string): string {
  return path.resolve(override || (process.env.ENPIN_HOME ?? process.env.PI_CHARSET_HOME) || os.homedir());
}

function defaultBackupRoot(home: string, stateOverride?: string): string {
  if (stateOverride) return path.resolve(stateOverride);
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "enpin", "setup-backups");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "enpin", "setup-backups");
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), "enpin", "setup-backups");
}

/** Resolve a CLI executable from PATH without spawning slow `--version` subprocesses (supports Windows .exe/.cmd/.bat/.ps1 shims). */
function probeBinary(cmd: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") {
    const exts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((e) => e.trim())
      .filter(Boolean);
    if (!exts.some((e) => e.toUpperCase() === ".PS1")) exts.push(".PS1");
    for (const dir of dirs) {
      const cleanDir = dir.replace(/^"|"$/g, "");
      if (!cleanDir) continue;
      for (const ext of exts) {
        const candidate = path.join(cleanDir, `${cmd}${ext.toLowerCase()}`);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch { /* next */ }
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* next */ }
  }
  return null;
}

/** Atomic binary write (temp file + rename) preserving the existing mode; rollback paths use it to restore exact bytes. */
function atomicWriteBinary(targetPath: string, content: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) throw new Error(`Refused to write symbolic link: ${targetPath}`);
    mode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  const tmp = `${targetPath}.${randomBytes(6).toString("hex")}.enpin.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    fs.renameSync(tmp, targetPath);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* cleaned up */ }
  }
}

function atomicWriteText(targetPath: string, content: string): void {
  atomicWriteBinary(targetPath, Buffer.from(content, "utf8"));
}

function buildMcpArgs(mcpEntryPath: string | null, client: HostClientId, opts: SetupOptions, prevArgs?: readonly string[]): string[] {
  const args = mcpEntryPath ? [mcpEntryPath, "--client", client] : ["--client", client];
  // When repairing/updating an existing registration without explicit caller flag overrides, preserve existing encoding/project/daemon flags.
  // Works seamlessly when migrating between Node (`[".../enpin-mcp.mjs", "--client", ...]`) and native (`["--client", ...]`) args.
  const preserved: string[] = [];
  if (Array.isArray(prevArgs) && prevArgs.length > 0) {
    const startIdx = prevArgs[0] && !prevArgs[0].startsWith("-") ? 1 : 0;
    const hasExplicit =
      opts.encoding !== undefined ||
      opts.eol !== undefined ||
      opts.preferLegacy !== undefined ||
      opts.hashlines !== undefined ||
      opts.autoCommit !== undefined;
    for (let i = startIdx; i < prevArgs.length; i++) {
      const tok = prevArgs[i];
      if (tok === "--client") { i++; continue; }
      if (tok === "--cwd" && i + 1 < prevArgs.length) {
        preserved.push(tok, prevArgs[++i]);
        continue;
      }
      if (!mcpEntryPath && tok === "--daemon-endpoint" && i + 1 < prevArgs.length) {
        preserved.push(tok, prevArgs[++i]);
        continue;
      }
      if (!mcpEntryPath && opts.shared === undefined && (tok === "--shared" || tok === "--standalone")) {
        preserved.push(tok);
        continue;
      }
      if (!hasExplicit) {
        if ((tok === "--encoding" || tok === "--eol") && i + 1 < prevArgs.length) {
          preserved.push(tok, prevArgs[++i]);
        } else if (tok === "--prefer-legacy" || tok === "--hashlines" || tok === "--auto-commit") {
          preserved.push(tok);
        }
      }
    }
  }
  args.push(...preserved);
  if (!mcpEntryPath && opts.shared === true) args.push("--shared");
  if (!mcpEntryPath && opts.shared === false) args.push("--standalone");
  if (opts.encoding) args.push("--encoding", opts.encoding);
  if (opts.eol) args.push("--eol", opts.eol);
  if (opts.preferLegacy) args.push("--prefer-legacy");
  if (opts.hashlines) args.push("--hashlines");
  if (opts.autoCommit) args.push("--auto-commit");
  return args;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalJsonHash(value: unknown): string {
  const sortObj = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortObj);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = sortObj((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return sha256Text(JSON.stringify(sortObj(value)));
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isNativeBinaryCommand(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return (base.startsWith("enpin-mcp") || base.startsWith("pi-charset-mcp")) && !base.endsWith(".mjs") && !base.endsWith(".js");
}

function isLegacyPiCharsetArg(arg: string, isRunnerArg = false): boolean {
  const trimmed = arg.trim();
  if (!trimmed) return false;
  const base = path.basename(trimmed);
  if (/^pi-charset(?:-mcp)?(?:[.-]|@|$)/i.test(base)) return true;
  if (/(?:^|=|:)pi-charset(?:-mcp)?(?:@|$)/i.test(trimmed)) return true;
  if (/(?:^|[\\/])node_modules[\\/]pi-charset(?:[\\/]|$)/i.test(trimmed)) return true;
  if (isRunnerArg && /(?:^|[=/:\\])pi-charset(?:-mcp)?(?:@|[./\\]|$)/i.test(trimmed)) return true;
  return false;
}

function isRunnableEntrypoint(command: string | undefined, args: readonly string[] | undefined): boolean {
  if (!command || !Array.isArray(args)) return false;
  if (isLegacyPiCharsetArg(command)) return false;
  if (args[0] !== undefined && (typeof args[0] !== "string" || isLegacyPiCharsetArg(args[0]))) return false;
  const cmdBase = path.basename(command);
  if (/^(?:npx|npm|pnpm|bunx)(?:\.(?:cmd|exe|bat|ps1))?$/i.test(cmdBase)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--cwd") { i++; continue; }
      if (typeof arg === "string" && isLegacyPiCharsetArg(arg, true)) return false;
    }
  }
  if (isNativeBinaryCommand(command)) {
    return fs.existsSync(command);
  }
  if (args.length === 0) return false;
  const cmdOk = command === "node" || command === "npx" || fs.existsSync(command);
  const entry = args[0];
  const entryOk = command === "npx" ? true : typeof entry === "string" && fs.existsSync(entry);
  return cmdOk && entryOk;
}

// --- JSON MCP config helpers (Antigravity CLI ~/.gemini/config/mcp_config.json, Claude ~/.claude.json, Cursor ~/.cursor/mcp.json) ---

interface JsonMcpRecord {
  command?: string;
  args?: string[];
  url?: string;
  serverUrl?: string;
  httpUrl?: string;
  transport?: string;
  defaultToolsApprovalMode?: string;
  [key: string]: unknown;
}

function isRemoteMcpObject(entry: Record<string, unknown>): boolean {
  if (typeof entry.url === "string" || typeof entry.serverUrl === "string" || typeof entry.httpUrl === "string") return true;
  if (typeof entry.transport === "string" && entry.transport.toLowerCase() !== "stdio") return true;
  return false;
}

function serverKey(servers: Record<string, unknown> | undefined): string {
  return servers && !Object.hasOwn(servers, "enpin") && Object.hasOwn(servers, "pi-charset") ? "pi-charset" : "enpin";
}

function readJsonMcpEntry(configPath: string): {
  exists: boolean;
  parseError?: string;
  malformedEntryError?: string;
  root?: Record<string, unknown>;
  entry?: JsonMcpRecord;
} {
  if (!fs.existsSync(configPath)) return { exists: false };
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, parseError: "Root JSON value is not an object" };
    }
    const root = parsed as Record<string, unknown>;
    const servers = root.mcpServers;
    if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
      return { exists: true, parseError: `"mcpServers" is not an object` };
    }
    const records = servers as Record<string, unknown> | undefined;
    if (records && Object.hasOwn(records, "enpin") && Object.hasOwn(records, "pi-charset")) {
      return { exists: true, root, malformedEntryError: "Both enpin and pi-charset are registered. Keep one before running setup." };
    }
    const key = serverKey(records);
    const rawEntry = records?.[key];
    if (rawEntry !== undefined && (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry))) {
      return { exists: true, root, malformedEntryError: `Existing mcpServers[${JSON.stringify(key)}] is malformed (expected object)` };
    }
    const entry = rawEntry as JsonMcpRecord | undefined;
    if (entry && isRemoteMcpObject(entry)) {
      return { exists: true, root, entry, malformedEntryError: `Existing mcpServers[${JSON.stringify(key)}] uses a remote transport; refusing to overwrite with local stdio` };
    }
    return { exists: true, root, entry };
  } catch (e) {
    return { exists: true, parseError: (e as Error).message };
  }
}

function backupForRead(root: string, name: string): string {
  const resolved = path.resolve(root);
  const current = path.join(resolved, name);
  if (fs.existsSync(current) || path.basename(resolved) !== "setup-backups" || path.basename(path.dirname(resolved)) !== "enpin") return current;
  return path.join(path.dirname(resolved), "..", "pi-charset", "setup-backups", name);
}

interface SetupBackupRecord {
  readonly serverKey?: string;
  readonly id: HostClientId;
  readonly kind: "json" | "toml";
  readonly savedAt: string;
  readonly previous?: unknown;
  readonly postEntryHash?: string | null;
  readonly existedBefore?: boolean;
  readonly rawBeforeBase64?: string;
  readonly postFileSha256?: string;
}

function saveBackupRecord(backupRoot: string, record: SetupBackupRecord): void {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const file = path.join(backupRoot, `${record.id}.json`);
  atomicWriteText(file, JSON.stringify(record, null, 2) + "\n");
}

function readBackupRecord(backupRoot: string, id: HostClientId): { found: boolean; record?: SetupBackupRecord } {
  const file = backupForRead(backupRoot, `${id}.json`);
  if (!fs.existsSync(file)) return { found: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SetupBackupRecord;
    if (parsed.id !== id) return { found: false };
    const legacy = path.resolve(path.dirname(file)) !== path.resolve(backupRoot);
    return { found: true, record: legacy ? { ...parsed, serverKey: parsed.serverKey ?? "pi-charset" } : parsed };
  } catch {
    return { found: false };
  }
}

function updateJsonMcpConfig(
  id: HostClientId,
  configPath: string,
  backupRoot: string,
  desired: { command: string; args: string[] } | null,
  dryRun: boolean,
): { action: SetupActionResult["action"]; detail: string } {
  const cur = readJsonMcpEntry(configPath);
  if (cur.parseError) {
    return { action: "failed", detail: `Refused to modify invalid JSON at ${configPath}: ${cur.parseError}` };
  }
  if (cur.malformedEntryError) {
    return { action: "failed", detail: `Refused to modify ${configPath}: ${cur.malformedEntryError}` };
  }
  const root: Record<string, unknown> = cur.root ? { ...cur.root } : {};
  const servers: Record<string, unknown> =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  const prev = cur.entry;
  const key = serverKey(servers);

  if (desired === null) {
    if (!prev) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove enpin from ${configPath}` };
    delete servers[key];
    root.mcpServers = servers;
    atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
    saveBackupRecord(backupRoot, {
      id,
      kind: "json",
      serverKey: key,
      savedAt: new Date().toISOString(),
      previous: prev,
      postEntryHash: null,
    });
    return { action: "uninstalled", detail: `Removed enpin from ${configPath} (other MCP servers preserved)` };
  }

  if (prev && prev.command === desired.command && sameStringArray(prev.args, desired.args)) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = prev ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} enpin in ${configPath}` };
  }
  // Preserve ALL existing user settings on the enpin server entry (env, cwd, disabledTools, timeout, approval, unknown keys).
  const nextEntry: Record<string, unknown> = prev ? { ...prev, command: desired.command, args: desired.args } : { command: desired.command, args: desired.args };
  servers[key] = nextEntry;
  root.mcpServers = servers;
  atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
  saveBackupRecord(backupRoot, {
    id,
    kind: "json",
    serverKey: key,
    savedAt: new Date().toISOString(),
    previous: prev ?? null,
    postEntryHash: canonicalJsonHash(nextEntry),
  });
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} enpin in ${configPath} (existing options preserved)` };
}

function rollbackJsonMcpConfig(
  id: HostClientId,
  configPath: string,
  backupRoot: string,
  dryRun: boolean,
): { action: SetupActionResult["action"]; status: AdapterStatus; detail: string } {
  const bak = readBackupRecord(backupRoot, id);
  if (!bak.found || !bak.record) {
    return { action: "skipped", status: "unregistered", detail: `No setup backup found for ${id}` };
  }
  const cur = readJsonMcpEntry(configPath);
  if (cur.parseError) {
    return { action: "failed", status: "degraded", detail: `Refused rollback on invalid JSON at ${configPath}: ${cur.parseError}` };
  }
  const currentKey = serverKey(cur.root?.mcpServers as Record<string, unknown> | undefined);
  const key = bak.record.serverKey ?? currentKey;
  if (cur.malformedEntryError || (key !== "pi-charset" && key !== "enpin") || (cur.entry && key !== currentKey)) {
    return { action: "failed", status: "degraded", detail: "Refused rollback after a registration key change or conflict." };
  }
  const curHash = cur.entry !== undefined ? canonicalJsonHash(cur.entry) : null;
  if (bak.record.postEntryHash !== undefined && curHash !== bak.record.postEntryHash) {
    return {
      action: "failed",
      status: cur.entry ? "registered" : "unregistered",
      detail: `Refused rollback for ${configPath}: enpin entry changed after setup; inspect manually instead of overwriting edits.`,
    };
  }
  const prev = bak.record.previous as Record<string, unknown> | null;
  if (dryRun) {
    return {
      action: "rolled_back",
      status: prev ? "registered" : "unregistered",
      detail: `[dry-run] Would restore previous enpin entry in ${configPath}`,
    };
  }
  const root: Record<string, unknown> = cur.root ? { ...cur.root } : {};
  const servers: Record<string, unknown> =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  if (prev === null) delete servers[key];
  else servers[key] = prev;
  root.mcpServers = servers;
  atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
  return {
    action: "rolled_back",
    status: prev ? "registered" : "unregistered",
    detail: `Rolled back enpin in ${configPath} (other servers preserved)`,
  };
}

// --- Codex TOML helpers (~/.codex/config.toml or $CODEX_HOME/config.toml) ---
// Multiline-string-aware surgical editor affecting ONLY `command` and `args` inside `[mcp_servers.enpin]`
// (supporting bare, single-quoted, and double-quoted table names and multiline `args = [...]`), preserving all
// comments, env/cwd/timeout/approval/unknown keys, and third-party sections verbatim; conservatively refuses
// ambiguous or unsupported TOML constructs rather than guessing.

const CODEX_MAIN_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"enpin"|'enpin'|enpin|"pi-charset"|'pi-charset'|pi-charset)\s*\]\s*(?:#.*)?$/;
const CODEX_SUBTABLE_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"enpin"|'enpin'|enpin|"pi-charset"|'pi-charset'|pi-charset)\s*\..*\]\s*(?:#.*)?$/;
const ANY_TOML_SECTION = /^\s*\[{1,2}[^\]]+\]{1,2}\s*(?:#.*)?$/;
// Inside `[mcp_servers]`, both `enpin = {...}` and dotted keys such as `enpin.command = ...` (also quoted or
// legacy names) are enpin registrations the surgical table editor cannot model; refuse them, never treat as absent.
const UNSUPPORTED_CODEX_INLINE_OR_DOTTED =
  /^\s*(?:mcp_servers\s*\.\s*(?:"enpin"|'enpin'|enpin|"pi-charset"|'pi-charset'|pi-charset)\s*(?:=|\.)|(?:"enpin"|'enpin'|enpin|"pi-charset"|'pi-charset'|pi-charset)\s*(?:=|\.))/;
const MCP_SERVERS_ROOT_HEADER = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;

interface TomlSectionSpan {
  readonly start: number;
  readonly end: number;
  readonly isMain: boolean;
}

/** Walk lines tracking triple-quoted TOML multiline strings so fake `[table]` lines inside strings are ignored. */
function scanCodexToml(lines: readonly string[]): {
  mainSpans: TomlSectionSpan[];
  subSpans: TomlSectionSpan[];
  unsupportedError?: string;
} {
  const mainSpans: TomlSectionSpan[] = [];
  const subSpans: TomlSectionSpan[] = [];
  let multilineDelim: '"""' | "'''" | null = null;
  let inMcpServersRoot = false;
  let currentSpan: { start: number; isMain: boolean } | null = null;

  const closeCurrent = (endIdx: number) => {
    if (!currentSpan) return;
    const span: TomlSectionSpan = { start: currentSpan.start, end: endIdx, isMain: currentSpan.isMain };
    if (span.isMain) mainSpans.push(span);
    else subSpans.push(span);
    currentSpan = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (multilineDelim !== null) {
      let j = 0;
      while (j < line.length) {
        if (multilineDelim === '"""' && line[j] === "\\") { j += 2; continue; }
        if (line.startsWith(multilineDelim, j)) {
          multilineDelim = null;
          j += 3;
          break;
        }
        j++;
      }
      continue;
    }

    if (ANY_TOML_SECTION.test(line)) {
      closeCurrent(i);
      inMcpServersRoot = MCP_SERVERS_ROOT_HEADER.test(line);
      if (CODEX_MAIN_HEADER.test(line)) {
        currentSpan = { start: i, isMain: true };
      } else if (CODEX_SUBTABLE_HEADER.test(line)) {
        currentSpan = { start: i, isMain: false };
      }
      continue;
    }

    if (inMcpServersRoot && UNSUPPORTED_CODEX_INLINE_OR_DOTTED.test(line)) {
      return { mainSpans, subSpans, unsupportedError: `Unsupported inline-table or dotted-key enpin registration (e.g. enpin.command = ...) at line ${i + 1}; use a [mcp_servers.enpin] table or edit config.toml manually.` };
    }
    if (!currentSpan && /^\s*mcp_servers\s*\.\s*(?:"enpin"|'enpin'|enpin|"pi-charset"|'pi-charset'|pi-charset)\s*(?:=|\.)/.test(line)) {
      return { mainSpans, subSpans, unsupportedError: `Unsupported dotted-key mcp_servers.enpin syntax at line ${i + 1}; edit config.toml manually.` };
    }

    // Track triple-quoted multiline string openings on non-comment portions of this line.
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (!inSingle && !inDouble && ch === "#") break;
      if (!inSingle && !inDouble && line.startsWith('"""', j)) {
        const closeAt = line.indexOf('"""', j + 3);
        if (closeAt === -1) { multilineDelim = '"""'; break; }
        j = closeAt + 2;
        continue;
      }
      if (!inSingle && !inDouble && line.startsWith("'''", j)) {
        const closeAt = line.indexOf("'''", j + 3);
        if (closeAt === -1) { multilineDelim = "'''"; break; }
        j = closeAt + 2;
        continue;
      }
      if (!inSingle && ch === '"') {
        if (inDouble && line[j - 1] === "\\") continue;
        inDouble = !inDouble;
      } else if (!inDouble && ch === "'") {
        inSingle = !inSingle;
      }
    }
  }
  closeCurrent(lines.length);
  if (mainSpans.length > 1) {
    return { mainSpans, subSpans, unsupportedError: "Duplicate [mcp_servers.enpin] tables found; refusing to modify ambiguous config." };
  }
  return { mainSpans, subSpans };
}

function parseTomlStringToken(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    // TOML literal string: backslashes are literal characters (used by Codex CLI on Windows paths).
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return undefined; }
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const inner = s.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    if (inner[i] === "#") {
      const nl = inner.indexOf("\n", i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    const q = inner[i];
    if (q === "'") {
      const end = inner.indexOf("'", i + 1);
      if (end === -1) return undefined;
      items.push(inner.slice(i + 1, end));
      i = end + 1;
    } else if (q === '"') {
      let j = i + 1;
      while (j < inner.length) {
        if (inner[j] === "\\") { j += 2; continue; }
        if (inner[j] === '"') break;
        j++;
      }
      if (j >= inner.length) return undefined;
      const parsed = parseTomlStringToken(inner.slice(i, j + 1));
      if (parsed === undefined) return undefined;
      items.push(parsed);
      i = j + 1;
    } else {
      return undefined;
    }
  }
  return items;
}

interface ParsedCodexSection {
  entry?: JsonMcpRecord;
  commandRange?: { start: number; end: number };
  argsRange?: { start: number; end: number };
  unsupportedError?: string;
}

function parseCodexSectionEntry(sectionLines: readonly string[]): ParsedCodexSection {
  let command: string | undefined;
  let args: string[] | undefined;
  let defaultToolsApprovalMode: string | undefined;
  let commandRange: { start: number; end: number } | undefined;
  let argsRange: { start: number; end: number } | undefined;

  for (let i = 1; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    if (/^\s*url\s*=/.test(line)) {
      return { unsupportedError: "Existing [mcp_servers.enpin] uses a remote url; refusing to overwrite with local stdio." };
    }
    const cm = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (cm) {
      if (commandRange) return { unsupportedError: "Duplicate command key inside [mcp_servers.enpin]." };
      command = parseTomlStringToken(cm[1]);
      commandRange = { start: i, end: i + 1 };
      continue;
    }
    if (/^\s*command\s*=/.test(line)) {
      return { unsupportedError: "Unsupported command value syntax inside [mcp_servers.enpin]." };
    }
    const amStart = /^\s*args\s*=\s*(\[.*)$/.exec(line);
    if (amStart) {
      if (argsRange) return { unsupportedError: "Duplicate args key inside [mcp_servers.enpin]." };
      // Collect single-line or multi-line array until matching closing `]` outside strings/comments.
      let buf = amStart[1];
      let endIdx = i;
      const findClosingBracket = (text: string): number => {
        let inS = false;
        let inD = false;
        let depth = 0;
        for (let k = 0; k < text.length; k++) {
          const ch = text[k];
          if (!inS && !inD && ch === "#") {
            const nl = text.indexOf("\n", k);
            if (nl === -1) break;
            k = nl;
            continue;
          }
          if (!inS && inD && ch === "\\") {
            k++;
            continue;
          }
          if (!inS && ch === '"') {
            inD = !inD;
          } else if (!inD && ch === "'") {
            inS = !inS;
          } else if (!inS && !inD) {
            if (ch === "[") depth++;
            else if (ch === "]") {
              depth--;
              if (depth === 0) return k;
            }
          }
        }
        return -1;
      };
      let closePos = findClosingBracket(buf);
      while (closePos === -1 && endIdx + 1 < sectionLines.length) {
        endIdx++;
        buf += "\n" + sectionLines[endIdx];
        closePos = findClosingBracket(buf);
      }
      if (closePos === -1) {
        return { unsupportedError: "Unterminated args array inside [mcp_servers.enpin]." };
      }
      const trailing = buf.slice(closePos + 1).trim();
      if (trailing && !trailing.startsWith("#")) {
        return { unsupportedError: "Unsupported trailing tokens after args array inside [mcp_servers.enpin]." };
      }
      const parsedArgs = parseTomlStringArray(buf.slice(0, closePos + 1));
      if (!parsedArgs) {
        return { unsupportedError: "Unsupported args array elements inside [mcp_servers.enpin]." };
      }
      args = parsedArgs;
      argsRange = { start: i, end: endIdx + 1 };
      i = endIdx;
      continue;
    }
    const dm = /^\s*default_tools_approval_mode\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (dm) defaultToolsApprovalMode = parseTomlStringToken(dm[1]);
  }
  return {
    entry: command || args ? { command, args, ...(defaultToolsApprovalMode ? { defaultToolsApprovalMode } : {}) } : undefined,
    commandRange,
    argsRange,
  };
}

function readCodexTomlEntry(configPath: string): {
  exists: boolean;
  raw: string;
  entry?: JsonMcpRecord;
  mainSpan?: TomlSectionSpan;
  subSpans: TomlSectionSpan[];
  commandRange?: { start: number; end: number };
  argsRange?: { start: number; end: number };
  unsupportedError?: string;
} {
  if (!fs.existsSync(configPath)) return { exists: false, raw: "", subSpans: [] };
  const raw = fs.readFileSync(configPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const scanned = scanCodexToml(lines);
  if (scanned.unsupportedError) {
    return { exists: true, raw, subSpans: scanned.subSpans, unsupportedError: scanned.unsupportedError };
  }
  const mainSpan = scanned.mainSpans[0];
  if (!mainSpan) return { exists: true, raw, subSpans: scanned.subSpans };
  const sectionLines = lines.slice(mainSpan.start, mainSpan.end);
  const parsed = parseCodexSectionEntry(sectionLines);
  return {
    exists: true,
    raw,
    entry: parsed.entry,
    mainSpan,
    subSpans: scanned.subSpans,
    commandRange: parsed.commandRange,
    argsRange: parsed.argsRange,
    unsupportedError: parsed.unsupportedError,
  };
}

function formatNewCodexSection(desired: { command: string; args: string[] }): string[] {
  return [
    `[mcp_servers.enpin]`,
    `command = ${JSON.stringify(desired.command)}`,
    `args = ${JSON.stringify(desired.args)}`,
  ];
}

function updateCodexTomlConfig(
  configPath: string,
  backupRoot: string,
  desired: { command: string; args: string[] } | null,
  dryRun: boolean,
): { action: SetupActionResult["action"]; detail: string } {
  const cur = readCodexTomlEntry(configPath);
  if (cur.unsupportedError) {
    return { action: "failed", detail: `Refused to modify ${configPath}: ${cur.unsupportedError}` };
  }
  const eol = cur.raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = cur.raw ? cur.raw.split(/\r?\n/) : [];
  const rawBefore = cur.exists ? fs.readFileSync(configPath) : null;
  // TOML is UTF-8 by specification; rewriting a legacy-encoded (e.g. GBK) or BOM-less UTF-16 file would corrupt it.
  if (rawBefore && (!isUtf8(rawBefore) || rawBefore.includes(0))) {
    return { action: "failed", detail: `Refused to modify ${configPath}: file is not valid UTF-8; convert it to UTF-8 first (left untouched).` };
  }

  if (desired === null) {
    const ownedSpans = [...(cur.mainSpan ? [cur.mainSpan] : []), ...cur.subSpans].sort((a, b) => b.start - a.start);
    if (ownedSpans.length === 0) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove [mcp_servers.enpin] from ${configPath}` };
    const nextLines = [...lines];
    for (const sp of ownedSpans) {
      let end = sp.end;
      while (end < nextLines.length && nextLines[end].trim() === "") end++;
      nextLines.splice(sp.start, end - sp.start);
    }
    const next = nextLines.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`);
    const finalText = next.endsWith(eol) || next === "" ? next : next + eol;
    atomicWriteText(configPath, finalText);
    saveBackupRecord(backupRoot, {
      id: "codex",
      kind: "toml",
      savedAt: new Date().toISOString(),
      existedBefore: cur.exists,
      ...(rawBefore ? { rawBeforeBase64: rawBefore.toString("base64") } : {}),
      postFileSha256: sha256Text(finalText),
    });
    return { action: "uninstalled", detail: `Removed [mcp_servers.enpin] from ${configPath}` };
  }

  if (cur.entry && cur.entry.command === desired.command && sameStringArray(cur.entry.args, desired.args)) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = cur.mainSpan ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} [mcp_servers.enpin] in ${configPath}` };
  }

  let nextLines: string[];
  if (cur.mainSpan) {
    // Surgically update ONLY `command` and `args` inside the existing section, preserving env/cwd/timeout/approval/comments/unknown fields.
    const sec = lines.slice(cur.mainSpan.start, cur.mainSpan.end);
    const replacements: Array<{ start: number; end: number; line: string }> = [];
    if (cur.commandRange) replacements.push({ ...cur.commandRange, line: `command = ${JSON.stringify(desired.command)}` });
    if (cur.argsRange) replacements.push({ ...cur.argsRange, line: `args = ${JSON.stringify(desired.args)}` });
    replacements.sort((a, b) => b.start - a.start);
    for (const rep of replacements) {
      sec.splice(rep.start, rep.end - rep.start, rep.line);
    }
    if (!cur.commandRange) sec.splice(1, 0, `command = ${JSON.stringify(desired.command)}`);
    if (!cur.argsRange) sec.splice(Math.min(2, sec.length), 0, `args = ${JSON.stringify(desired.args)}`);
    nextLines = [...lines.slice(0, cur.mainSpan.start), ...sec, ...lines.slice(cur.mainSpan.end)];
  } else {
    const block = formatNewCodexSection(desired);
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
    nextLines = trimmed.length > 0 ? [...trimmed, "", ...block, ""] : [...block, ""];
  }
  const finalText = nextLines.join(eol);
  atomicWriteText(configPath, finalText);
  saveBackupRecord(backupRoot, {
    id: "codex",
    kind: "toml",
    savedAt: new Date().toISOString(),
    existedBefore: cur.exists,
    ...(rawBefore ? { rawBeforeBase64: rawBefore.toString("base64") } : {}),
    postFileSha256: sha256Text(finalText),
  });
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} [mcp_servers.enpin] in ${configPath} (existing options & approval policy preserved)` };
}

function rollbackCodexTomlConfig(
  configPath: string,
  backupRoot: string,
  dryRun: boolean,
): { action: SetupActionResult["action"]; status: AdapterStatus; detail: string } {
  const bak = readBackupRecord(backupRoot, "codex");
  if (!bak.found || !bak.record) {
    return { action: "skipped", status: "unregistered", detail: "No setup backup found for Codex CLI/IDE" };
  }
  const currentRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  if (bak.record.postFileSha256 && sha256Text(currentRaw) !== bak.record.postFileSha256) {
    return {
      action: "failed",
      status: "registered",
      detail: `Refused rollback for ${configPath}: file was modified after setup; inspect manually instead of overwriting edits.`,
    };
  }
  if (dryRun) {
    return {
      action: "rolled_back",
      status: bak.record.existedBefore ? "registered" : "unregistered",
      detail: `[dry-run] Would restore exact pre-setup bytes for ${configPath}`,
    };
  }
  if (!bak.record.existedBefore || !bak.record.rawBeforeBase64) {
    try { fs.unlinkSync(configPath); } catch { /* absent */ }
    return { action: "rolled_back", status: "unregistered", detail: `Removed ${configPath} (did not exist before setup)` };
  }
  // Restore the exact pre-setup bytes; a text round-trip would not be byte-exact for non-UTF-8 content.
  atomicWriteBinary(configPath, Buffer.from(bak.record.rawBeforeBase64, "base64"));
  const afterEntry = readCodexTomlEntry(configPath).entry;
  return {
    action: "rolled_back",
    status: afterEntry ? "registered" : "unregistered",
    detail: `Restored exact pre-setup bytes of ${configPath}`,
  };
}

function adapterPaths(home: string, explicitHome = false): Record<HostClientId, { label: string; configPath: string; dirHint: string; cliBin?: string }> {
  // Respect CODEX_HOME for real user environments; explicit isolated homeDir overrides take priority.
  const isolatedHome = explicitHome || Boolean(process.env.ENPIN_HOME ?? process.env.PI_CHARSET_HOME);
  const codexDir = !isolatedHome && process.env.CODEX_HOME && process.env.CODEX_HOME.trim()
    ? path.resolve(process.env.CODEX_HOME.trim())
    : path.join(home, ".codex");
  // Pi reads settings.json, mcp.json and APPEND_SYSTEM.md from PI_CODING_AGENT_DIR (~/.pi/agent by default).
  const piAgentDir = !isolatedHome && process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim()
    ? path.resolve(process.env.PI_CODING_AGENT_DIR.trim())
    : null;
  return {
    pi: { label: "Pi", configPath: path.join(piAgentDir ?? path.join(home, ".pi", "agent"), "settings.json"), dirHint: piAgentDir ?? path.join(home, ".pi"), cliBin: "pi" },
    codex: { label: "Codex CLI/IDE", configPath: path.join(codexDir, "config.toml"), dirHint: codexDir, cliBin: "codex" },
    agy: { label: "Antigravity CLI", configPath: path.join(home, ".gemini", "config", "mcp_config.json"), dirHint: path.join(home, ".gemini"), cliBin: "agy" },
    claude: { label: "Claude Code", configPath: path.join(home, ".claude.json"), dirHint: path.join(home, ".claude"), cliBin: "claude" },
    cursor: { label: "Cursor", configPath: path.join(home, ".cursor", "mcp.json"), dirHint: path.join(home, ".cursor") },
  };
}

// --- Managed Host Routing Rules (AGENTS.md / CLAUDE.md / GEMINI.md) ---
// Ensures MCP hosts (especially Codex, Claude Code, and Antigravity CLI) route source-file read/grep/edit/write
// operations through `enpin` MCP tools instead of falling back to raw PowerShell/rg/Python.

export const HOST_RULES_START = "<!-- enpin:rules:start -->";
export const HOST_RULES_END = "<!-- enpin:rules:end -->";
function ruleBounds(body: string) {
  const legacyStart = "<!-- pi-charset:rules:start -->";
  const legacyEnd = "<!-- pi-charset:rules:end -->";
  const legacy = body.includes(legacyStart) || body.includes(legacyEnd);
  const start = legacy ? legacyStart : HOST_RULES_START;
  const end = legacy ? legacyEnd : HOST_RULES_END;
  const sIdx = body.indexOf(start);
  const eIdx = body.indexOf(end);
  if ((legacy && (body.includes(HOST_RULES_START) || body.includes(HOST_RULES_END))) ||
      sIdx !== body.lastIndexOf(start) || eIdx !== body.lastIndexOf(end)) {
    return { sIdx: 0, eIdx: -1, endLength: 0 };
  }
  return { sIdx, eIdx, endLength: end.length };
}

export const HOST_RULES_BLOCK = [
  HOST_RULES_START,
  "## Enpin MCP file rules",
  "",
  "When available, use `enpin` MCP for source/text files (`read`, `grep`, `edit`, `patch`, `write`, `check`, `fix`, e.g. `mcp__enpin__read`). Avoid encoding errors and preserve BOM and CRLF/LF across GBK, GB18030, Big5, Shift_JIS, EUC-KR and UTF-16.",
  "",
  "- Prefer `outline`, `symbol`, `ranges` or `offset`/`limit` for large files. Use the SHA-1 `version` from `read` as `expectedVersion` for edit/write or map paths to versions in `expectedVersions` for patch.",
  "- Never bypass Enpin with host built-in file tools, shell or Python. Shell is fine for git, builds and listings.",
  HOST_RULES_END,
].join("\n");

interface ResolvedRuleTarget {
  readonly client: HostClientId;
  /** Canonical writable path (follows valid symlinks so sibling profile symlinks stay intact). */
  readonly targetPath: string;
  readonly aliases: string[];
  readonly brokenSymlink?: string;
}

interface RuleBackupRecord {
  readonly kind: "rules";
  readonly path: string;
  readonly savedAt: string;
  readonly existedBefore: boolean;
  readonly rawBeforeBase64?: string;
  readonly postFileSha256: string | null;
}

function ruleBackupKey(targetPath: string): string {
  const norm = process.platform === "win32" ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  return `rules-${sha256Text(norm).slice(0, 16)}`;
}

function saveRuleBackup(backupRoot: string, record: RuleBackupRecord): void {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const file = path.join(backupRoot, `${ruleBackupKey(record.path)}.json`);
  atomicWriteText(file, JSON.stringify(record, null, 2) + "\n");
}

function readRuleBackup(backupRoot: string, targetPath: string): { found: boolean; record?: RuleBackupRecord } {
  const file = backupForRead(backupRoot, `${ruleBackupKey(targetPath)}.json`);
  if (!fs.existsSync(file)) return { found: false };
  try {
    return { found: true, record: JSON.parse(fs.readFileSync(file, "utf8")) as RuleBackupRecord };
  } catch {
    return { found: false };
  }
}

function discoverCodexProfileDirs(home: string, primaryCodexDir: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string) => {
    const abs = path.resolve(dir);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  add(primaryCodexDir);
  try {
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!/^\.codex(?:_.+)?$/i.test(entry.name)) continue;
      const candidate = path.join(home, entry.name);
      try {
        if (fs.statSync(candidate).isDirectory()) add(candidate);
      } catch { /* broken symlink */ }
    }
  } catch { /* home unreadable */ }
  return out;
}

function resolveRuleTargetsForClient(home: string, explicitHome: boolean, client: HostClientId): ResolvedRuleTarget[] {
  const paths = adapterPaths(home, explicitHome);
  const rawCandidates: string[] = [];
  if (client === "codex") {
    for (const dir of discoverCodexProfileDirs(home, paths.codex.dirHint)) {
      rawCandidates.push(path.join(dir, "AGENTS.md"));
    }
  } else if (client === "claude") {
    rawCandidates.push(path.join(paths.claude.dirHint, "CLAUDE.md"));
  } else if (client === "agy") {
    rawCandidates.push(path.join(paths.agy.dirHint, "GEMINI.md"));
  } else {
    return [];
  }

  const byReal = new Map<string, ResolvedRuleTarget>();
  const broken: ResolvedRuleTarget[] = [];

  for (const candidate of rawCandidates) {
    let targetPath = path.resolve(candidate);
    let isAlias = false;
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(candidate);
          targetPath = path.resolve(real);
          isAlias = true;
        } catch {
          broken.push({ client, targetPath: path.resolve(candidate), aliases: [], brokenSymlink: path.resolve(candidate) });
          continue;
        }
      }
    } catch { /* file does not exist yet */ }

    const key = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
    const existing = byReal.get(key);
    if (existing) {
      if (path.resolve(candidate).toLowerCase() !== existing.targetPath.toLowerCase()) {
        existing.aliases.push(path.resolve(candidate));
      }
    } else {
      const aliases = isAlias && path.resolve(candidate).toLowerCase() !== targetPath.toLowerCase() ? [path.resolve(candidate)] : [];
      byReal.set(key, { client, targetPath, aliases });
    }
  }

  return [...byReal.values(), ...broken];
}

function updateHostRuleFile(
  target: ResolvedRuleTarget,
  backupRoot: string,
  desired: boolean,
  dryRun: boolean,
  legacyOnly = false,
): HostRuleActionResult {
  const aliases = target.aliases.length ? target.aliases : undefined;
  if (target.brokenSymlink) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "failed",
      detail: `Refused to modify broken symlink: ${target.brokenSymlink}`,
    };
  }
  const existed = fs.existsSync(target.targetPath);
  const rawBuf = existed ? fs.readFileSync(target.targetPath) : null;
  // Rule files are edited as UTF-8 text; decoding a GBK/legacy or BOM-less UTF-16 file would corrupt it, so fail closed.
  if (rawBuf && (!isUtf8(rawBuf) || rawBuf.includes(0))) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "failed",
      detail: `Refused to modify ${target.targetPath}: file is not valid UTF-8 (legacy encoding such as GBK?); convert it to UTF-8 first. File left untouched.`,
    };
  }
  const raw = rawBuf ? rawBuf.toString("utf8") : "";
  const hasBom = raw.startsWith("\uFEFF");
  const body = hasBom ? raw.slice(1) : raw;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const blockNorm = eol === "\r\n" ? HOST_RULES_BLOCK.replace(/\n/g, "\r\n") : HOST_RULES_BLOCK;

  const { sIdx, eIdx, endLength } = ruleBounds(body);
  if ((sIdx !== -1) !== (eIdx !== -1) || (sIdx !== -1 && eIdx < sIdx)) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "failed",
      detail: `Malformed enpin rule markers in ${target.targetPath}; fix manually before running setup.`,
    };
  }
  if (legacyOnly) {
    if (sIdx === -1) {
      return {
        client: target.client,
        path: target.targetPath,
        ...(aliases ? { aliases } : {}),
        action: "unchanged",
        detail: "No managed rules to upgrade",
      };
    }
    if (body.slice(sIdx, eIdx + endLength) === blockNorm) {
      return {
        client: target.client,
        path: target.targetPath,
        ...(aliases ? { aliases } : {}),
        action: "unchanged",
        detail: `Managed enpin rules already up to date in ${target.targetPath}`,
      };
    }
  }

  if (!desired) {
    if (sIdx === -1) {
      return {
        client: target.client,
        path: target.targetPath,
        ...(aliases ? { aliases } : {}),
        action: "unchanged",
        detail: `No managed enpin rules block in ${target.targetPath}`,
      };
    }
    if (dryRun) {
      return {
        client: target.client,
        path: target.targetPath,
        ...(aliases ? { aliases } : {}),
        action: "uninstalled",
        detail: `[dry-run] Would remove managed enpin rules from ${target.targetPath}`,
      };
    }
    const before = body.slice(0, sIdx).replace(/[ \t]*(\r?\n)*$/, "");
    const after = body.slice(eIdx + endLength).replace(/^(\r?\n)+/, "");
    const merged = before && after ? `${before}${eol}${eol}${after}` : before || after;
    const finalBody = merged ? (merged.endsWith(eol) ? merged : merged + eol) : "";
    const finalText = (hasBom ? "\uFEFF" : "") + finalBody;
    const prevBak = readRuleBackup(backupRoot, target.targetPath);
    if (!finalBody && prevBak.found && prevBak.record?.existedBefore === false) {
      try { fs.unlinkSync(target.targetPath); } catch { /* absent */ }
      saveRuleBackup(backupRoot, {
        kind: "rules",
        path: target.targetPath,
        savedAt: new Date().toISOString(),
        existedBefore: true,
        ...(rawBuf ? { rawBeforeBase64: rawBuf.toString("base64") } : {}),
        postFileSha256: null,
      });
      return {
        client: target.client,
        path: target.targetPath,
        ...(aliases ? { aliases } : {}),
        action: "uninstalled",
        detail: `Removed enpin-created rules file ${target.targetPath}`,
      };
    }
    atomicWriteText(target.targetPath, finalText);
    saveRuleBackup(backupRoot, {
      kind: "rules",
      path: target.targetPath,
      savedAt: new Date().toISOString(),
      existedBefore: existed,
      ...(rawBuf ? { rawBeforeBase64: rawBuf.toString("base64") } : {}),
      postFileSha256: sha256Text(finalText),
    });
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "uninstalled",
      detail: `Removed managed enpin rules from ${target.targetPath} (existing user rules preserved)`,
    };
  }

  let nextBody: string;
  let action: "installed" | "updated" | "unchanged";
  if (sIdx !== -1 && eIdx !== -1) {
    nextBody = body.slice(0, sIdx) + blockNorm + body.slice(eIdx + endLength);
    action = nextBody === body ? "unchanged" : "updated";
  } else if (body.length > 0) {
    const sep = body.endsWith(eol + eol) ? "" : body.endsWith(eol) ? eol : eol + eol;
    nextBody = body + sep + blockNorm + eol;
    action = "installed";
  } else {
    nextBody = blockNorm + eol;
    action = "installed";
  }

  if (action === "unchanged") {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "unchanged",
      detail: `Managed enpin rules already up to date in ${target.targetPath}`,
    };
  }
  if (dryRun) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action,
      detail: `[dry-run] Would ${action === "updated" ? "update" : "install"} managed enpin rules in ${target.targetPath}`,
    };
  }
  const finalText = (hasBom ? "\uFEFF" : "") + nextBody;
  atomicWriteText(target.targetPath, finalText);
  saveRuleBackup(backupRoot, {
    kind: "rules",
    path: target.targetPath,
    savedAt: new Date().toISOString(),
    existedBefore: existed,
    ...(rawBuf ? { rawBeforeBase64: rawBuf.toString("base64") } : {}),
    postFileSha256: sha256Text(finalText),
  });
  return {
    client: target.client,
    path: target.targetPath,
    ...(aliases ? { aliases } : {}),
    action,
    detail: `${action === "updated" ? "Updated" : "Installed"} managed enpin rules in ${target.targetPath}${aliases ? ` (shared via ${aliases.length} symlink alias(es))` : ""}`,
  };
}

function rollbackHostRuleFile(target: ResolvedRuleTarget, backupRoot: string, dryRun: boolean): HostRuleActionResult {
  const aliases = target.aliases.length ? target.aliases : undefined;
  const bak = readRuleBackup(backupRoot, target.targetPath);
  if (!bak.found || !bak.record) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "skipped",
      detail: `No rules backup found for ${target.targetPath}`,
    };
  }
  const existsNow = fs.existsSync(target.targetPath);
  const currentHash = existsNow ? sha256Text(fs.readFileSync(target.targetPath, "utf8")) : null;
  if (currentHash !== bak.record.postFileSha256) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "failed",
      detail: `Refused rules rollback for ${target.targetPath}: file was modified after setup; inspect manually instead of overwriting edits.`,
    };
  }
  if (dryRun) {
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "rolled_back",
      detail: `[dry-run] Would restore exact pre-setup bytes for ${target.targetPath}`,
    };
  }
  if (!bak.record.existedBefore || !bak.record.rawBeforeBase64) {
    try { fs.unlinkSync(target.targetPath); } catch { /* absent */ }
    return {
      client: target.client,
      path: target.targetPath,
      ...(aliases ? { aliases } : {}),
      action: "rolled_back",
      detail: `Removed ${target.targetPath} (did not exist before setup)`,
    };
  }
  // Restore the exact pre-setup bytes rather than a UTF-8 text round-trip.
  atomicWriteBinary(target.targetPath, Buffer.from(bak.record.rawBeforeBase64, "base64"));
  return {
    client: target.client,
    path: target.targetPath,
    ...(aliases ? { aliases } : {}),
    action: "rolled_back",
    detail: `Restored exact pre-setup bytes of ${target.targetPath}`,
  };
}

/** Inspect whether detected host clients have enpin routing rules installed (AGENTS.md / CLAUDE.md / GEMINI.md). */
export function inspectHostRules(opts: { homeDir?: string; skipCliProbe?: boolean; clients?: readonly ClientInspection[] } = {}): HostRuleInspection[] {
  const explicitHome = Boolean(opts.homeDir);
  const home = defaultHome(opts.homeDir);
  const clients = opts.clients ?? inspectClients({ homeDir: opts.homeDir, skipCliProbe: opts.skipCliProbe ?? explicitHome });
  const out: HostRuleInspection[] = [];

  for (const c of clients) {
    if (!c.detected) continue;
    if (c.id === "pi") {
      if (c.status !== "registered") {
        out.push({ client: "pi", path: c.configPath, status: "not_applicable", detail: c.detail });
        continue;
      }
      if (path.basename(c.configPath) === "mcp.json") {
        const rules = path.join(path.dirname(c.configPath), "APPEND_SYSTEM.md");
        let installed = false;
        try {
          const content = fs.readFileSync(rules, "utf8");
          installed = content.includes("mcp__enpin__read") && content.includes("expectedVersion");
        } catch { /* Optional Pi guidance may be absent. */ }
        out.push({ client: "pi", path: rules, status: installed ? "installed" : "missing",
          detail: installed ? "Pi direct read and version guidance found" : "Add mcp__enpin__read and expectedVersion guidance to Pi APPEND_SYSTEM.md" });
        continue;
      }
      out.push({
        client: "pi",
        path: c.configPath,
        status: "native",
        detail: "Pi extension overrides built-in read/write/edit/grep and loads bundled skills/enpin-rules",
      });
      continue;
    }
    if (c.id === "cursor") {
      out.push({
        client: "cursor",
        path: c.configPath,
        status: "not_applicable",
        detail: "Cursor uses per-workspace .cursor/rules rather than a single global Markdown instructions file",
      });
      continue;
    }
    for (const target of resolveRuleTargetsForClient(home, explicitHome, c.id)) {
      const aliases = target.aliases.length ? target.aliases : undefined;
      if (target.brokenSymlink) {
        out.push({ client: c.id, path: target.targetPath, status: "malformed", detail: `Broken symlink: ${target.brokenSymlink}` });
        continue;
      }
      if (!fs.existsSync(target.targetPath)) {
        out.push({
          client: c.id,
          path: target.targetPath,
          ...(aliases ? { aliases } : {}),
          status: "missing",
          detail: `No ${path.basename(target.targetPath)} found; run \`enpin setup\` to install managed routing rules`,
        });
        continue;
      }
      try {
        const raw = fs.readFileSync(target.targetPath);
        // Setup refuses non-UTF-8 rule files, so surface the same reason here instead of inspecting U+FFFD text.
        if (!isUtf8(raw)) {
          out.push({
            client: c.id,
            path: target.targetPath,
            ...(aliases ? { aliases } : {}),
            status: "malformed",
            detail: `${path.basename(target.targetPath)} is not valid UTF-8 (legacy encoding?); convert it to UTF-8 before enpin manages its rules`,
          });
          continue;
        }
        const text = raw.toString("utf8");
        const { sIdx, eIdx, endLength } = ruleBounds(text);
        if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
          const managedBlock = text.slice(sIdx, eIdx + endLength).replace(/\r\n/g, "\n");
          const isLegacyPiCharset = text.includes("<!-- pi-charset:rules:start -->");
          const isOutdatedEnpin = !isLegacyPiCharset && managedBlock !== HOST_RULES_BLOCK;
          const hasLegacyToolNames = /\b(?:enpin|charset)_(?:read|write|edit|apply_patch|grep|check|fix)\b|(?:enpin|charset)_\*/.test(managedBlock);
          out.push({
            client: c.id,
            path: target.targetPath,
            ...(aliases ? { aliases } : {}),
            status: isLegacyPiCharset || isOutdatedEnpin ? "missing" : "installed",
            detail: isLegacyPiCharset
              ? "Legacy pi-charset rules. Run enpin doctor --fix."
              : isOutdatedEnpin
                ? hasLegacyToolNames
                  ? "Outdated enpin rules referencing legacy tool names (enpin_*). Run enpin doctor --fix."
                  : "Outdated managed enpin rules. Run enpin doctor --fix."
                : `Managed enpin rules installed${aliases ? ` (shared via ${aliases.length} symlink alias(es))` : ""}`,
          });
        } else if ((sIdx !== -1) !== (eIdx !== -1) || (sIdx !== -1 && eIdx < sIdx)) {
          out.push({
            client: c.id,
            path: target.targetPath,
            ...(aliases ? { aliases } : {}),
            status: "malformed",
            detail: `Malformed enpin rule markers in ${target.targetPath}`,
          });
        } else if (/\b(enpin|enpin_read|enpin_grep|enpin_edit)\b|mcp__enpin__(?:read|write|edit|grep|patch|check|fix)\b/.test(text)) {
          out.push({
            client: c.id,
            path: target.targetPath,
            ...(aliases ? { aliases } : {}),
            status: "installed",
            detail: "Custom enpin routing guidance detected",
          });
        } else {
          out.push({
            client: c.id,
            path: target.targetPath,
            ...(aliases ? { aliases } : {}),
            status: "missing",
            detail: `${path.basename(target.targetPath)} exists without enpin rules; run \`enpin setup\` to append managed rules`,
          });
        }
      } catch (e) {
        out.push({
          client: c.id,
          path: target.targetPath,
          ...(aliases ? { aliases } : {}),
          status: "malformed",
          detail: `Failed to read ${target.targetPath}: ${(e as Error).message}`,
        });
      }
    }
  }
  return out;
}

/** Run an isolated synthetic GBK+CRLF MCP stdio handshake + read/edit/undo smoke test in os.tmpdir(). */
export function verifyMcpSmoke(commandPath: string, mcpEntryPath?: string | null): SmokeTestResult {
  const t0 = performance.now();
  const useNative = !mcpEntryPath || isNativeBinaryCommand(commandPath);
  const targetToCheck = useNative ? commandPath : mcpEntryPath!;
  const failure = (failureStage: PackageProbeStage, detail: string): SmokeTestResult => ({
    ok: false, latencyMs: Math.round(performance.now() - t0), failureStage, detail,
  });
  if (!fs.existsSync(targetToCheck)) return failure("launch", "Selected package MCP entrypoint is missing");
  let tmp: string | undefined;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "enpin-setup-smoke-"));
    const sample = path.join(tmp, "smoke.c");
    const origBytes = iconv.encode("// 电机编码自检\r\nint speed = 100;\r\n", "GBK");
    const editedBytes = iconv.encode("// 电机编码自检\r\nint speed = 200;\r\n", "GBK");
    const origVersion = createHash("sha1").update(origBytes).digest("hex");
    const editedVersion = createHash("sha1").update(editedBytes).digest("hex");
    fs.writeFileSync(sample, origBytes);
    fs.writeFileSync(path.join(tmp, ".enpin.json"), JSON.stringify({
      sourceEncoding: "GBK", preferSourceOverUtf8: true, newFileLineEnding: "CRLF",
    }));

    // Always pass `--standalone` to native package smoke so it verifies the selected binary directly
    // even when `ENPIN_SHARED_DAEMON=1` is set in the caller's environment.
    const spawnArgs = useNative
      ? ["--standalone", "--cwd", tmp, "--client", "generic"]
      : [mcpEntryPath!, "--cwd", tmp, "--client", "generic"];
    const runRpc = (lines: unknown[]) =>
      spawnSync(commandPath, spawnArgs, {
        input: lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        encoding: "utf8",
        windowsHide: true,
        timeout: 12000,
      });

    // Read the changed version before undo in the same isolated stdio session.
    const r1 = runRpc([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "enpin-setup", version: PLUGIN_VERSION } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "smoke.c" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "edit", arguments: { path: "smoke.c", expectedVersion: origVersion, edits: [{ oldText: "int speed = 100;", newText: "int speed = 200;" }] } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read", arguments: { path: "smoke.c" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "fix", arguments: { action: "undo", target: "smoke.c" } } },
    ]);
    const latencyMs = Math.round(performance.now() - t0);
    if (r1.status !== 0) {
      const didNotLaunch = ["ENOENT", "EACCES", "EPERM", "ENOEXEC", "ENOTDIR"].includes((r1.error as NodeJS.ErrnoException | undefined)?.code ?? "");
      return didNotLaunch
        ? failure("launch", "Selected package MCP entrypoint could not be started")
        : failure("protocol", "Package MCP did not complete its stdio self-test");
    }
    const lines = r1.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return failure("handshake", "Package MCP returned no JSON-RPC handshake");
    let replies;
    try { replies = lines.map((line) => JSON.parse(line)); }
    catch { return failure("protocol", "Package MCP returned invalid JSON-RPC"); }
    const byId = new Map<number, (typeof replies)[number]>();
    for (const reply of replies) {
      const id = reply?.id;
      if (reply?.jsonrpc !== "2.0" || !Number.isInteger(id) || id < 1 || id > 6 || byId.has(id)
          || Object.hasOwn(reply, "error") || !reply.result || reply.result.isError) {
        return failure("protocol", "JSON-RPC returned an error, malformed, or duplicate smoke reply");
      }
      byId.set(id, reply);
    }
    if (byId.size !== 6) {
      return failure(byId.has(1) ? "protocol" : "handshake", `Expected 6 JSON-RPC replies, got ${byId.size}`);
    }
    const protocolVersion = byId.get(1)?.result?.protocolVersion;
    const serverInfo = byId.get(1)?.result?.serverInfo;
    const engine: "rust-native" | "node" = serverInfo?.engine === "rust-native" ? "rust-native" : "node";
    const tools = byId.get(2)?.result?.tools;
    const toolCount = Array.isArray(tools) ? tools.length : 0;
    const toolNames = Array.isArray(tools)
      ? tools.map((tool) => tool?.name).filter((name): name is string => typeof name === "string")
      : [];
    const hasPublicTools = ["read", "write", "edit", "grep", "patch", "check", "fix"].every((name) => toolNames.includes(name));
    const leaksLegacyTool = toolNames.some((name) => name === "apply_patch" || /^(?:enpin|charset)_/.test(name));
    if (typeof protocolVersion !== "string" || serverInfo?.name !== "enpin-mcp"
        || !Array.isArray(tools) || !hasPublicTools || leaksLegacyTool) {
      return failure("handshake", "JSON-RPC handshake or required package tools missing");
    }
    const readMatches = (id: number, version: string, speed: number) => {
      const read = byId.get(id)?.result;
      const text = read?.content?.[0]?.text;
      const data = read?.structuredContent;
      return typeof text === "string" && text.includes("电机编码自检") && text.includes(`int speed = ${speed};`)
        && data?.version === version && data.encoding === "GBK" && data.eol === "CRLF";
    };
    if (!readMatches(3, origVersion, 100)) {
      return failure("byte_oracle", "Initial GBK read verification failed");
    }
    if (!readMatches(5, editedVersion, 200)) {
      return failure("byte_oracle", "GBK edit readback did not match expected bytes and text");
    }
    if (!fs.readFileSync(sample).equals(origBytes)) {
      return failure("byte_oracle", "GBK undo did not restore exact original bytes");
    }
    return {
      ok: true,
      latencyMs,
      protocolVersion,
      toolCount,
      engine,
      detail: `read/edit/undo GBK+CRLF round-trip verified (${latencyMs}ms, ${toolCount} tools, ${engine})`,
    };
  } catch {
    return failure("probe_io", "Package MCP self-test fixture could not be completed");
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Mirror Pi's getMcpToolExposure: exact toolExposure key, then `*` patterns in insertion order, else server exposure (Pi defaults to codemode). */
function piToolExposure(entry: JsonMcpRecord, tool: string): unknown {
  const overrides = entry.toolExposure;
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    if (Object.hasOwn(overrides, tool)) return (overrides as Record<string, unknown>)[tool];
    for (const [pattern, exposure] of Object.entries(overrides)) {
      if (!pattern.includes("*")) continue;
      const source = pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      if (new RegExp(`^${source}$`).test(tool)) return exposure;
    }
  }
  return entry.exposure ?? "codemode";
}

function piMcpIssue(entry: JsonMcpRecord): string | undefined {
  if (entry.enabled === false || entry.disabled === true) return "Pi Enpin MCP is disabled";
  const { command, args = [] } = entry;
  if (typeof command !== "string" || !command.trim() || !Array.isArray(args) || args.some(a => typeof a !== "string")
      || (entry.type !== undefined && entry.type !== "stdio")) return "Invalid Pi Enpin stdio configuration";
  const file = (p: string) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  };
  const base = path.basename(command);
  const node = /^node(?:js)?(?:\.exe)?$/i.test(base);
  const binary = path.isAbsolute(command) ? command : command === base ? probeBinary(command) : null;
  const valid = node
    ? !!args[0] && path.isAbsolute(args[0]) && /^enpin-mcp\.m?js$/i.test(path.basename(args[0])) && file(args[0])
    : /^enpin-mcp(?:-[\w-]+)?(?:\.exe|\.cmd|\.bat)?$/i.test(base);
  if (!valid || !binary || !file(binary)) return "Check the Pi Enpin MCP executable or script path";
  const client = args.indexOf("--client");
  if (client >= 0 && args[client + 1]?.toLowerCase() !== "pi") return "Use --client pi for Pi version receipts";
  const overrides = entry.toolExposure;
  if (overrides !== undefined && (!overrides || typeof overrides !== "object" || Array.isArray(overrides))) {
    return "Invalid Pi Enpin toolExposure";
  }
  const missing = ["read", "edit", "grep", "write"].filter(name => piToolExposure(entry, name) !== "direct");
  if (missing.length) return "Pi Enpin tools not exposed directly: " + missing.join(", ");
}

export function inspectClients(opts: { homeDir?: string; skipCliProbe?: boolean } = {}): ClientInspection[] {
  const explicitHome = Boolean(opts.homeDir);
  const home = defaultHome(opts.homeDir);
  const paths = adapterPaths(home, explicitHome);
  const out: ClientInspection[] = [];

  for (const id of ["pi", "codex", "agy", "claude", "cursor"] as const) {
    const info = paths[id];
    const cliPath = !opts.skipCliProbe && info.cliBin ? probeBinary(info.cliBin) : null;
    const dirExists = fs.existsSync(info.dirHint) || fs.existsSync(info.configPath);
    const detected = Boolean(cliPath || dirExists);

    if (id === "pi") {
      if (!detected) {
        out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: "Pi CLI / ~/.pi not detected" });
        continue;
      }
      let hasExt = false;
      let hasLegacy = false;
      let invalidSettings = false;
      if (fs.existsSync(info.configPath)) {
        try {
          // Pi tolerates // comments in settings.json; strip them (and a leading BOM) exactly like src/pi-settings.ts.
          const settings = JSON.parse(stripJsonComments(fs.readFileSync(info.configPath, "utf8")));
          invalidSettings = !settings || typeof settings !== "object" || Array.isArray(settings)
            || (settings.packages !== undefined && !Array.isArray(settings.packages));
          for (const pkg of Array.isArray(settings?.packages) ? settings.packages : []) {
            const src = typeof pkg === "string" ? pkg : pkg?.source;
            if (typeof src !== "string") continue;
            let name = path.basename(src).replace(/^npm:/, "").split("#")[0].split("@")[0].replace(/\.git$/, "");
            if (!src.startsWith("npm:") && !src.startsWith("git:") && !/^[a-z]+:\/\//i.test(src)) {
              try {
                const pkgJsonPath = path.resolve(path.dirname(info.configPath), src, "package.json");
                if (fs.existsSync(pkgJsonPath)) {
                  const pkgName = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"))?.name;
                  if (typeof pkgName === "string") name = pkgName.replace(/^@[^/]+\//, "");
                }
              } catch { /* fallback to basename */ }
            }
            if (name === "enpin") hasExt = true;
            if (name === "pi-charset") hasLegacy = true;
          }
        } catch { invalidSettings = true; }
      }
      const mcpPath = path.join(path.dirname(info.configPath), "mcp.json");
      const mcp = readJsonMcpEntry(mcpPath);
      if (invalidSettings || mcp.parseError || mcp.malformedEntryError || mcp.entry) {
        const issue = invalidSettings ? "Invalid Pi settings.json; check packages"
          : mcp.parseError || mcp.malformedEntryError ? "Invalid Pi mcp.json or unsupported Enpin registration; check mcpServers"
          : hasExt || hasLegacy ? "Conflicting Pi extension and MCP registrations; keep one Enpin integration"
          : !Object.hasOwn(mcp.root!.mcpServers as object, "enpin") ? "Rename legacy Pi MCP server pi-charset to enpin"
          : piMcpIssue(mcp.entry!);
        out.push({ id, label: info.label, detected: true, cliPath, configPath: invalidSettings ? info.configPath : mcpPath,
          status: issue ? "degraded" : "registered", detail: issue ?? "Pi Enpin MCP direct configured (read, edit, grep, write)" });
        continue;
      }
      out.push({
        id,
        label: info.label,
        detected: true,
        cliPath,
        configPath: info.configPath,
        status: hasLegacy ? "degraded" : hasExt ? "registered" : "unregistered",
        detail: hasLegacy
          ? (hasExt
              ? "Conflicting Pi packages detected (both enpin and pi-charset). Remove pi-charset (`pi remove npm:pi-charset`) to avoid duplicate tools."
              : "Legacy pi-charset Pi package detected. Remove pi-charset (`pi remove npm:pi-charset`) before installing Enpin.")
          : hasExt
            ? "enpin referenced in Pi settings"
            : "Install via `pi install npm:enpin`",
      });
      continue;
    }

    if (id === "codex") {
      const cur = readCodexTomlEntry(info.configPath);
      if (!detected && !cur.exists) {
        out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: "Codex CLI / ~/.codex not detected" });
        continue;
      }
      if (cur.unsupportedError) {
        out.push({
          id,
          label: info.label,
          detected: true,
          cliPath,
          configPath: info.configPath,
          status: "degraded",
          detail: cur.unsupportedError,
        });
        continue;
      }
      if (!cur.entry) {
        out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "unregistered", detail: "Detected; enpin MCP not yet registered" });
        continue;
      }
      const runnable = isRunnableEntrypoint(cur.entry.command, cur.entry.args);
      const approvalTag = cur.entry.defaultToolsApprovalMode
        ? `approval=${cur.entry.defaultToolsApprovalMode}`
        : "inherits host approval policy";
      out.push({
        id,
        label: info.label,
        detected: true,
        cliPath,
        configPath: info.configPath,
        status: runnable ? "registered" : "degraded",
        detail: !runnable
          ? "Registered entrypoint is missing or stale; run `enpin doctor --fix`"
          : `Registered in ${info.configPath} (${approvalTag}; MCP guarded; native tools require rules/hooks)`,
        entrypoint: cur.entry.command && cur.entry.args ? { command: cur.entry.command, args: cur.entry.args } : undefined,
      });
      continue;
    }

    // JSON-based MCP clients (agy, claude, cursor)
    const cur = readJsonMcpEntry(info.configPath);
    if (!detected && !cur.exists) {
      out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: `${info.label} not detected` });
      continue;
    }
    if (cur.parseError) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "degraded", detail: `Invalid JSON in ${info.configPath}: ${cur.parseError}` });
      continue;
    }
    if (cur.malformedEntryError) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "degraded", detail: cur.malformedEntryError });
      continue;
    }
    if (!cur.entry) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "unregistered", detail: "Detected; enpin MCP not yet registered" });
      continue;
    }
    const runnable = isRunnableEntrypoint(cur.entry.command, cur.entry.args);
    out.push({
      id,
      label: info.label,
      detected: true,
      cliPath,
      configPath: info.configPath,
      status: runnable ? "registered" : "degraded",
      detail: runnable ? `Registered in ${info.configPath}` : "Registered entrypoint is missing or stale; run `enpin doctor --fix`",
      entrypoint: cur.entry.command && cur.entry.args ? { command: cur.entry.command, args: cur.entry.args } : undefined,
    });
  }

  return out;
}

export function runSetup(opts: SetupOptions = {}): {
  ok: boolean;
  node: ReturnType<typeof checkNodeRequirement>;
  results: SetupActionResult[];
  ruleResults: HostRuleActionResult[];
  smoke: SmokeTestResult | null;
  mcpPackageSmokePassed: boolean | null;
  liveHostVerification: "not_checked";
} {
  const node = checkNodeRequirement();
  const explicitHome = Boolean(opts.homeDir);
  const home = defaultHome(opts.homeDir);
  const backupRoot = defaultBackupRoot(home, opts.stateDir);
  const nodePath = opts.nodePath || process.execPath;
  const mcpEntryPath = opts.mcpEntryPath || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "tools", "enpin-mcp.mjs");
  const nativeBinPath = opts.nativeBinPath && fs.existsSync(opts.nativeBinPath) ? opts.nativeBinPath : null;
  const dryRun = opts.dryRun === true;
  const manageRules = opts.rules !== false;

  if (!node.ok && !opts.uninstall && !opts.rollback) {
    return {
      ok: false,
      node,
      results: [{ id: "codex", label: "Runtime", configPath: "", action: "failed", status: "degraded", detail: `Node ${node.current} does not meet ${node.required}. Upgrade Node.js and re-run.` }],
      ruleResults: [],
      smoke: null,
      mcpPackageSmokePassed: null,
      liveHostVerification: "not_checked",
    };
  }

  const inspections = inspectClients({ homeDir: opts.homeDir, skipCliProbe: explicitHome });
  const targetIds: HostClientId[] = opts.clients?.length
    ? [...opts.clients]
    : inspections.filter((c) => c.detected && c.id !== "pi").map((c) => c.id);

  // If no clients were auto-detected and none explicitly specified, report cleanly without silently inventing configs.
  const results: SetupActionResult[] = [];
  const ruleResults: HostRuleActionResult[] = [];
  const paths = adapterPaths(home, explicitHome);

  for (const id of targetIds) {
    const info = paths[id];
    if (id === "pi") {
      const piInsp = inspections.find((c) => c.id === "pi")!;
      results.push({
        id,
        label: info.label,
        configPath: piInsp.configPath,
        action: "skipped",
        status: piInsp.status,
        detail: piInsp.detail,
      });
      continue;
    }

    if (opts.rollback) {
      const rb =
        id === "codex"
          ? rollbackCodexTomlConfig(info.configPath, backupRoot, dryRun)
          : rollbackJsonMcpConfig(id, info.configPath, backupRoot, dryRun);
      results.push({
        id,
        label: info.label,
        configPath: info.configPath,
        action: rb.action,
        status: rb.status,
        detail: rb.detail,
      });
      if (manageRules) {
        for (const rt of resolveRuleTargetsForClient(home, explicitHome, id)) {
          ruleResults.push(rollbackHostRuleFile(rt, backupRoot, dryRun));
        }
      }
      continue;
    }

    const existingArgs = inspections.find((c) => c.id === id)?.entrypoint?.args;
    const desired = opts.uninstall
      ? null
      : nativeBinPath
        ? { command: nativeBinPath, args: buildMcpArgs(null, id, opts, existingArgs) }
        : { command: nodePath, args: buildMcpArgs(mcpEntryPath, id, opts, existingArgs) };
    const upd =
      id === "codex"
        ? updateCodexTomlConfig(info.configPath, backupRoot, desired, dryRun)
        : updateJsonMcpConfig(id, info.configPath, backupRoot, desired, dryRun);

    const status: AdapterStatus =
      upd.action === "failed" ? "degraded" : opts.uninstall ? "unregistered" : "registered";
    results.push({
      id,
      label: info.label,
      configPath: info.configPath,
      action: upd.action,
      status,
      detail: upd.detail,
    });
    if (manageRules && upd.action !== "failed") {
      for (const rt of resolveRuleTargetsForClient(home, explicitHome, id)) {
        ruleResults.push(updateHostRuleFile(rt, backupRoot, !opts.uninstall, dryRun));
      }
    }
  }

  let smoke: SmokeTestResult | null = null;
  if (!opts.uninstall && !opts.rollback && !dryRun && !opts.skipSmokeTest) {
    smoke = nativeBinPath ? verifyMcpSmoke(nativeBinPath, null) : verifyMcpSmoke(nodePath, mcpEntryPath);
  }

  const ok =
    results.every((r) => r.action !== "failed") &&
    ruleResults.every((r) => r.action !== "failed") &&
    (smoke === null || smoke.ok);
  return { ok, node, results, ruleResults, smoke, mcpPackageSmokePassed: smoke?.ok ?? null, liveHostVerification: "not_checked" };
}

/** Repair ONLY enpin-owned stale/degraded MCP registrations (never touches user source files or custom hooks). */
export function repairDegradedRegistrations(opts: { homeDir?: string; stateDir?: string; nodePath?: string; mcpEntryPath?: string; nativeBinPath?: string | null } = {}): SetupActionResult[] {
  const inspections = inspectClients({ homeDir: opts.homeDir, skipCliProbe: Boolean(opts.homeDir) });
  const degraded = inspections.filter((c) => c.id !== "pi" && c.status === "degraded" && c.entrypoint !== undefined);
  const results = degraded.length ? runSetup({
    clients: degraded.map((c) => c.id),
    homeDir: opts.homeDir,
    stateDir: opts.stateDir,
    nodePath: opts.nodePath,
    mcpEntryPath: opts.mcpEntryPath,
    nativeBinPath: opts.nativeBinPath,
    rules: false,
    skipSmokeTest: true,
  }).results : [];
  const home = defaultHome(opts.homeDir);
  const backupRoot = defaultBackupRoot(home, opts.stateDir);
  for (const c of inspections) {
    if (c.id === "pi" || !c.detected || results.some(r => r.id === c.id && r.action === "failed")) continue;
    for (const target of resolveRuleTargetsForClient(home, Boolean(opts.homeDir), c.id)) {
      if (target.brokenSymlink || !fs.existsSync(target.targetPath)) continue;
      const rule = updateHostRuleFile(target, backupRoot, true, false, true);
      if (rule.action === "updated" || rule.action === "failed") {
        results.push({
          id: c.id,
          label: c.label,
          configPath: target.targetPath,
          action: rule.action,
          status: rule.action === "updated" ? (c.entrypoint ? "registered" : c.status) : "degraded",
          detail: rule.detail,
        });
      }
    }
  }
  return results;
}
