// Privacy-first local incident recorder integrated into enpin's shared core.
// Zero network calls, zero raw exception text, zero source code, zero paths, zero credentials.
// Uses Node built-ins only; only call with structured, trusted internal metadata from typed faults.
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PLUGIN_VERSION } from "../version";

const SCHEMA = 1;

export type ReportableIncidentCode =
  | "WRITE_VERIFY_FAILED"
  | "ROLLBACK_FAILED"
  | "BYTE_INVARIANT_FAILED"
  | "MCP_PROTOCOL_ERROR"
  | "CLIENT_STARTUP_FAILED"
  | "PACKAGE_PROBE_FAILED"
  | "TOOL_BYPASS_DETECTED"
  | "LOCK_INVARIANT_FAILED"
  | "GIT_INDEX_INVARIANT_FAILED"
  | "SEARCH_ENGINE_FAILED"
  | "INTERNAL";

const CODES: Readonly<Record<ReportableIncidentCode, readonly [string, string]>> = Object.freeze({
  WRITE_VERIFY_FAILED: ["engine", "Verify rollback and reproduce using a synthetic encoded fixture."],
  ROLLBACK_FAILED: ["critical", "Stop further writes; inspect local recovery journal."],
  BYTE_INVARIANT_FAILED: ["critical", "Stop further writes; compare synthetic byte-preservation fixture."],
  MCP_PROTOCOL_ERROR: ["compatibility", "Reproduce initialize, tools/list and tools/call with a synthetic client."],
  CLIENT_STARTUP_FAILED: ["compatibility", "Check installed package entrypoint, runtime and stdio handshake."],
  PACKAGE_PROBE_FAILED: ["compatibility", "Run the standalone package smoke on a synthetic fixture. This does not verify any host."],
  TOOL_BYPASS_DETECTED: ["compatibility", "Check client rules and hooks; inspect local Git diff."],
  LOCK_INVARIANT_FAILED: ["engine", "Reproduce with separate processes and concurrent writes."],
  GIT_INDEX_INVARIANT_FAILED: ["critical", "Reproduce in a temporary repository with staged changes."],
  SEARCH_ENGINE_FAILED: ["compatibility", "Reproduce with synthetic legacy-encoded files and ripgrep."],
  INTERNAL: ["engine", "Reproduce the failed operation with a minimal synthetic fixture."],
});

const EXPECTED_REJECTIONS = new Set([
  "INVALID_INPUT",
  "UNMAPPABLE",
  "UNKNOWN_ENCODING",
  "AMBIGUOUS_ENCODING",
  "MIXED_EOL",
  "STALE_VERSION",
  "STALE_READ",
  "CONFLICT",
  "CANCELLED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "BINARY_FILE",
  "UNSUPPORTED_FILE",
  "LOCK_BUSY",
]);

const OPS = [
  "read", "write", "edit", "apply_patch", "grep", "check", "fix", "undo",
  "setup", "initialize", "tools_list", "hook", "package_probe", "unknown",
] as const;
const CLIENTS = [
  "pi", "codex", "agy", "antigravity-ide", "antigravity-app",
  "claude", "cursor", "windsurf", "generic", "unknown",
] as const;
const ENCODINGS = [
  "ASCII", "UTF-8", "UTF-16LE", "UTF-16BE", "GBK", "GB18030",
  "BIG5", "SHIFT_JIS", "EUC-KR", "EUC-JP", "ISO-8859-1", "UNKNOWN", "unknown",
] as const;
const PHASES = [
  "startup", "detect", "decode", "validate", "encode", "commit",
  "verify", "rollback", "transport", "search", "policy", "unknown",
] as const;
const OUTCOMES = ["not_applied", "rolled_back", "applied_verified", "uncertain", "unknown"] as const;
const PLATFORMS = ["win32", "linux", "darwin", "unknown"] as const;
const ARCHS = ["x64", "arm64", "ia32", "unknown"] as const;
const EOLS = ["LF", "CRLF", "CR", "MIXED", "NONE", "unknown"] as const;
const SIZE_BUCKETS = ["lt4KiB", "4-64KiB", "64KiB-1MiB", "1-10MiB", "gte10MiB", "unknown"] as const;

const PACKAGE_PROBE_STAGES = ["launch", "handshake", "protocol", "byte_oracle", "probe_io"] as const;
export type PackageProbeStage = (typeof PACKAGE_PROBE_STAGES)[number];

function packageProbeStage(v: unknown): PackageProbeStage | undefined {
  return typeof v === "string" && (PACKAGE_PROBE_STAGES as readonly string[]).includes(v)
    ? v as PackageProbeStage : undefined;
}

function enumValue<T extends readonly string[]>(v: unknown, allowed: T): T[number] {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T[number]) : "unknown";
}

function sanitizeVersion(v: unknown): string {
  return typeof v === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,24})?$/.test(v) ? v : "unknown";
}

function dayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function bucketSize(v: unknown): (typeof SIZE_BUCKETS)[number] {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return "unknown";
  if (v < 4096) return "lt4KiB";
  if (v < 65536) return "4-64KiB";
  if (v < 1048576) return "64KiB-1MiB";
  if (v < 10485760) return "1-10MiB";
  return "gte10MiB";
}

export interface IncidentRuntime {
  readonly client?: string;
  readonly packageVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly backend?: "rust-native" | "node";
}

export interface IncidentInput {
  readonly code: string;
  readonly operation?: string;
  readonly phase?: string;
  readonly outcome?: string;
  readonly encoding?: string;
  readonly eol?: string;
  readonly fileBytes?: number;
  readonly packageProbeStage?: PackageProbeStage;
}

export interface NormalizedIncident {
  readonly schema: 1;
  readonly code: ReportableIncidentCode;
  readonly category: string;
  readonly operation: string;
  readonly phase: string;
  readonly outcome: string;
  readonly client: string;
  readonly packageVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly nodeMajor: number;
  readonly encoding: string;
  readonly eol: string;
  readonly sizeBucket: string;
  readonly backend?: "rust-native" | "node";
  readonly packageProbeStage?: PackageProbeStage;
  readonly fingerprint: string;
}

function fingerprintFields(fields: Omit<NormalizedIncident, "fingerprint">): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

export function normalizeIncident(input: IncidentInput | Record<string, unknown> = {}, runtime: IncidentRuntime = {}): NormalizedIncident | null {
  if (!input || typeof input !== "object") return null;
  const code = (input as { code?: unknown }).code;
  if (typeof code !== "string" || EXPECTED_REJECTIONS.has(code) || !Object.hasOwn(CODES, code)) return null;
  const typedCode = code as ReportableIncidentCode;
  const stage = typedCode === "PACKAGE_PROBE_FAILED" ? packageProbeStage((input as IncidentInput).packageProbeStage) : undefined;
  if (typedCode === "PACKAGE_PROBE_FAILED" && !stage) return null;
  const fields: Omit<NormalizedIncident, "fingerprint"> = {
    schema: SCHEMA,
    code: typedCode,
    category: CODES[typedCode][0],
    operation: enumValue((input as IncidentInput).operation, OPS),
    phase: enumValue((input as IncidentInput).phase, PHASES),
    outcome: enumValue((input as IncidentInput).outcome, OUTCOMES),
    client: enumValue(runtime.client, CLIENTS),
    packageVersion: sanitizeVersion(runtime.packageVersion ?? PLUGIN_VERSION),
    platform: enumValue(runtime.platform ?? process.platform, PLATFORMS),
    arch: enumValue(runtime.arch ?? process.arch, ARCHS),
    nodeMajor: runtime.backend === "rust-native" ? 0 : Math.min(99, Math.max(0, Number(process.versions.node.split(".")[0]) || 0)),
    encoding: enumValue(
      typeof (input as IncidentInput).encoding === "string" ? (input as IncidentInput).encoding!.toUpperCase() : "unknown",
      ENCODINGS,
    ),
    eol: enumValue((input as IncidentInput).eol, EOLS),
    sizeBucket: bucketSize((input as IncidentInput).fileBytes),
    ...(runtime.backend ? { backend: runtime.backend } : {}),
    ...(stage ? { packageProbeStage: stage } : {}),
  };
  return Object.freeze({ ...fields, fingerprint: fingerprintFields(fields) });
}

export function diagnosticsStateRoot(): string {
  if ((process.env.ENPIN_DIAGNOSTICS_DIR ?? process.env.PI_CHARSET_DIAGNOSTICS_DIR)?.trim()) {
    return path.resolve((process.env.ENPIN_DIAGNOSTICS_DIR ?? process.env.PI_CHARSET_DIAGNOSTICS_DIR)!.trim());
  }
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "enpin", "diagnostics-v1");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "enpin", "diagnostics-v1");
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "enpin", "diagnostics-v1");
}

/** Respect user-level opt-out (env var only; never overridden by project .enpin.json or model prompts). */
export function isDiagnosticsEnabledByEnv(): boolean {
  const v = ((process.env.ENPIN_DIAGNOSTICS ?? process.env.PI_CHARSET_DIAGNOSTICS) ?? "").trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return true;
}

const isDayDir = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
const isSlotFile = (v: string) => /^slot-\d{3}\.json$/.test(v);
const isTempFile = (v: string) => /^\.tmp-[0-9a-f]{24}$/.test(v);

async function safeDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("unsafe diagnostic directory");
}

function validatePersisted(v: unknown): NormalizedIncident | null {
  if (!v || typeof v !== "object") return null;
  const obj = v as Record<string, unknown>;
  if (obj.schema !== SCHEMA || typeof obj.code !== "string" || !Object.hasOwn(CODES, obj.code)) return null;
  const typedCode = obj.code as ReportableIncidentCode;
  const stage = typedCode === "PACKAGE_PROBE_FAILED" ? packageProbeStage(obj.packageProbeStage) : undefined;
  if (typedCode === "PACKAGE_PROBE_FAILED" && !stage) return null;
  const fields: Omit<NormalizedIncident, "fingerprint"> = {
    schema: SCHEMA,
    code: typedCode,
    category: CODES[typedCode][0],
    operation: enumValue(obj.operation, OPS),
    phase: enumValue(obj.phase, PHASES),
    outcome: enumValue(obj.outcome, OUTCOMES),
    client: enumValue(obj.client, CLIENTS),
    packageVersion: sanitizeVersion(obj.packageVersion),
    platform: enumValue(obj.platform, PLATFORMS),
    arch: enumValue(obj.arch, ARCHS),
    nodeMajor: typeof obj.nodeMajor === "number" && Number.isInteger(obj.nodeMajor) && obj.nodeMajor >= 0 && obj.nodeMajor <= 99 ? obj.nodeMajor : 0,
    encoding: enumValue(obj.encoding, ENCODINGS),
    eol: enumValue(obj.eol, EOLS),
    sizeBucket: enumValue(obj.sizeBucket, SIZE_BUCKETS),
    ...(obj.backend === "node" || obj.backend === "rust-native" ? { backend: obj.backend } : {}),
    ...(stage ? { packageProbeStage: stage } : {}),
  };
  const fingerprint = fingerprintFields(fields);
  if (obj.fingerprint !== fingerprint) return null;
  return { ...fields, fingerprint };
}

async function readRecord(file: string): Promise<NormalizedIncident | null> {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
    return validatePersisted(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return null;
  }
}

// The standalone server publishes only enum metadata, in a separate bounded slot directory.
async function nativeSlotFiles(root: string): Promise<string[]> {
  const dir = path.join(root, "native");
  try {
    const meta = await fs.lstat(dir);
    if (!meta.isDirectory() || meta.isSymbolicLink()) return [];
    const slots = await fs.readdir(dir, { withFileTypes: true });
    return slots.filter((f) => f.isFile() && /^slot-0(?:[0-5][0-9]|6[0-3])[.]json$/.test(f.name))
      .map((f) => path.join(dir, f.name));
  } catch {
    return [];
  }
}

export function issueDraft(report: NormalizedIncident | Record<string, unknown>): { title: string; body: string } {
  const r = validatePersisted(report);
  if (!r) throw new Error("Invalid incident report");
  return {
    title: `[${r.code}] ${r.operation} / ${r.client} / ${r.platform}`,
    body:
      `## Sanitized diagnostic\n\n` +
      `Fingerprint: \`${r.fingerprint}\`\n\n` +
      `\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\`\n\n` +
      `## Suggested reproduction\n\n` +
      `${CODES[r.code][1]}\n\n` +
      `No project files, file paths, raw error messages, environment variables, credentials, or prompts are included. This is a diagnostic signal, not proof of root cause.\n`,
  };
}

export function buildIssueUrl(report: NormalizedIncident | Record<string, unknown>, repo = "ethan-blue/enpin"): string {
  const draft = issueDraft(report);
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set("title", draft.title);
  url.searchParams.set("body", draft.body);
  return url.href;
}

export interface IncidentRecorderOptions {
  readonly root?: string;
  readonly enabled?: boolean;
  readonly runtime?: IncidentRuntime;
  readonly slotsPerDay?: number;
  readonly retentionDays?: number;
  readonly maxPending?: number;
  readonly clock?: () => Date;
}

export interface RecordOutcome {
  readonly status: "disabled" | "ignored" | "duplicate" | "queue_full" | "queued" | "unavailable";
  readonly fingerprint?: string;
}

export class IncidentRecorder {
  readonly root: string;
  readonly enabled: boolean;
  readonly runtime: IncidentRuntime;
  readonly slots: number;
  readonly retention: number;
  readonly maxPending: number;
  readonly clock: () => Date;

  #pending: { date: string; event: NormalizedIncident; key: string }[] = [];
  #drain: Promise<void> | null = null;
  #seen = new Set<string>();
  #lastPrune = "";

  constructor(opts: IncidentRecorderOptions = {}) {
    this.root = path.resolve(opts.root ?? diagnosticsStateRoot());
    this.enabled = opts.enabled !== undefined ? opts.enabled === true : isDiagnosticsEnabledByEnv();
    this.runtime = { packageVersion: PLUGIN_VERSION, ...opts.runtime };
    this.slots = Math.max(1, Math.min(256, Math.floor(opts.slotsPerDay ?? 64) || 64));
    this.retention = Math.max(1, Math.min(30, Math.floor(opts.retentionDays ?? 14) || 14));
    this.maxPending = Math.max(1, Math.min(128, Math.floor(opts.maxPending ?? 32) || 32));
    this.clock = opts.clock ?? (() => new Date());
  }

  /** Fire-and-forget on reportable failure only; bounded memory, zero stdout logging, never throws. */
  record(input: IncidentInput | Record<string, unknown>): RecordOutcome {
    try {
      if (!this.enabled) return { status: "disabled" };
      const event = normalizeIncident(input, this.runtime);
      if (!event) return { status: "ignored" };
      const date = dayString(this.clock());
      const key = `${date}:${event.fingerprint}`;
      if (this.#seen.has(key)) return { status: "duplicate", fingerprint: event.fingerprint };
      if (this.#pending.length >= this.maxPending) return { status: "queue_full" };
      this.#seen.add(key);
      if (this.#seen.size > 512) {
        this.#seen.clear();
        this.#seen.add(key);
      }
      this.#pending.push({ date, event, key });
      this.#startDrain();
      return { status: "queued", fingerprint: event.fingerprint };
    } catch {
      return { status: "unavailable" };
    }
  }

  #startDrain(): void {
    if (this.#drain) return;
    this.#drain = this.#run().finally(() => {
      this.#drain = null;
      if (this.#pending.length) this.#startDrain();
    });
  }

  async #publishSlot(temp: string, dest: string, payload: string): Promise<"published" | "exists"> {
    try {
      await fs.link(temp, dest);
      return "published";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return "exists";
      // Safe fallback for filesystems without hard-link support (e.g. FAT32/exFAT/network mounts).
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "EACCES" || code === "ENOSYS") {
        try {
          await fs.writeFile(dest, payload, { flag: "wx", mode: 0o600 });
          return "published";
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException)?.code === "EEXIST") return "exists";
          throw wxErr;
        }
      }
      throw error;
    }
  }

  async #run(): Promise<void> {
    while (this.#pending.length) {
      const item = this.#pending.shift()!;
      const { date, event, key } = item;
      try {
        await safeDir(this.root);
        if (this.#lastPrune !== date) {
          await this.prune();
          this.#lastPrune = date;
        }
        const dir = path.join(this.root, date);
        await safeDir(dir);
        const payload = JSON.stringify(event) + "\n";
        const temp = path.join(dir, `.tmp-${randomBytes(12).toString("hex")}`);
        try {
          await fs.writeFile(temp, payload, { flag: "wx", mode: 0o600 });
          const start = parseInt(event.fingerprint.slice(0, 8), 16) % this.slots;
          for (let i = 0; i < this.slots; i++) {
            const dest = path.join(dir, `slot-${String((start + i) % this.slots).padStart(3, "0")}.json`);
            const pub = await this.#publishSlot(temp, dest, payload);
            if (pub === "published") break;
            const existing = await readRecord(dest);
            if (existing?.fingerprint === event.fingerprint) break;
          }
        } finally {
          await fs.unlink(temp).catch(() => undefined);
        }
      } catch {
        this.#seen.delete(key);
        // Diagnostic I/O must never alter or block tool results.
      }
    }
  }

  async flush(timeoutMs = 1500): Promise<void> {
    const waitAll = async () => {
      while (this.#drain) await this.#drain;
    };
    if (timeoutMs <= 0) {
      await waitAll();
      return;
    }
    await Promise.race([
      waitAll(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  async prune(): Promise<void> {
    const cutoff = new Date(this.clock().getTime() - (this.retention - 1) * 86400000).toISOString().slice(0, 10);
    let dirs;
    try { dirs = await fs.readdir(this.root, { withFileTypes: true }); } catch { return; }
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink() || !isDayDir(d.name)) continue;
      const expired = d.name < cutoff;
      const dir = path.join(this.root, d.name);
      try {
        for (const f of await fs.readdir(dir, { withFileTypes: true })) {
          if (!f.isFile() || f.isSymbolicLink() || !(isSlotFile(f.name) || isTempFile(f.name))) continue;
          const full = path.join(dir, f.name);
          if (
            (expired && isSlotFile(f.name)) ||
            (isTempFile(f.name) && this.clock().getTime() - (await fs.stat(full)).mtimeMs > 86400000)
          ) {
            await fs.unlink(full).catch(() => undefined);
          }
        }
        if (expired) await fs.rmdir(dir).catch(() => undefined);
      } catch { /* Concurrent process may prune first. */ }
    }
  }

  async clear(): Promise<number> {
    await this.flush();
    this.#seen.clear();
    let removed = 0;
    let dirs;
    try { dirs = await fs.readdir(this.root, { withFileTypes: true }); } catch { return 0; }
    for (const file of await nativeSlotFiles(this.root)) {
      try { await fs.unlink(file); removed++; } catch { /* Concurrent removal. */ }
    }
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink() || !isDayDir(d.name)) continue;
      const dir = path.join(this.root, d.name);
      try {
        for (const f of await fs.readdir(dir, { withFileTypes: true })) {
          if (!f.isFile() || f.isSymbolicLink() || !(isSlotFile(f.name) || isTempFile(f.name))) continue;
          await fs.unlink(path.join(dir, f.name)).catch(() => undefined);
          if (isSlotFile(f.name)) removed++;
        }
        await fs.rmdir(dir).catch(() => undefined);
      } catch { /* ignore */ }
    }
    return removed;
  }

  async list(): Promise<{ date: string; report: NormalizedIncident }[]> {
    await this.flush();
    const out: { date: string; report: NormalizedIncident }[] = [];
    let dirs;
    try { dirs = await fs.readdir(this.root, { withFileTypes: true }); } catch { return out; }
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink() || !isDayDir(d.name)) continue;
      const dir = path.join(this.root, d.name);
      let files;
      try { files = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const f of files) {
        if (!f.isFile() || !isSlotFile(f.name)) continue;
        const report = await readRecord(path.join(dir, f.name));
        if (report) out.push({ date: d.name, report });
      }
    }
    const nowDay = Math.floor(this.clock().getTime() / 86400000);
    for (const file of await nativeSlotFiles(this.root)) {
      try {
        const st = await fs.lstat(file);
        if (!st.isFile() || st.size > 4096) continue;
        const row = JSON.parse(await fs.readFile(file, "utf8"));
        if (row?.schema !== SCHEMA || !Number.isSafeInteger(row.day) || row.day < 0 ||
            row.day > nowDay || nowDay - row.day >= this.retention) continue;
        const report = normalizeIncident(
          { code: row.code, operation: row.operation, phase: row.phase, outcome: row.outcome },
          { backend: "rust-native", client: row.client, packageVersion: row.packageVersion, platform: row.platform, arch: row.arch },
        );
        if (report) out.push({ date: dayString(new Date(row.day * 86400000)), report });
      } catch { /* Ignore partial or invalid records. */ }
    }
    return out.sort((a, b) => b.date.localeCompare(a.date) || a.report.fingerprint.localeCompare(b.report.fingerprint));
  }
}

let singletonRecorder: IncidentRecorder | null = null;
let singletonClient = "generic";

/** Lazy process-level diagnostic recorder singleton; instantiated only on reportable failures or explicit CLI queries. */
export function getIncidentRecorder(client = singletonClient): IncidentRecorder {
  if (!singletonRecorder || (client !== "generic" && client !== singletonClient)) {
    singletonClient = client;
    singletonRecorder = new IncidentRecorder({ runtime: { client, packageVersion: PLUGIN_VERSION } });
  }
  return singletonRecorder;
}

export function resetIncidentRecorderForTests(): void {
  singletonRecorder = null;
  singletonClient = "generic";
}
