// The in-process Rust bridge checks package version parity before use.
// Uncached or contended edits run on libuv workers. A synchronous attempt can still block on disk I/O.
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CharsetFault, type FaultCode } from "./faults";
import { EditError } from "./edit/diagnostics";
import { PLUGIN_VERSION } from "./version";

interface RawNapiAddon {
  version(): string;
  createSession(cwd: string, defaultEncoding: string | null): number;
  destroySession(sessionId: number): boolean;
  clearSession(sessionId: number): boolean;
  invokeSync(sessionId: number, op: string, payloadJson: string): string;
  invokeAsync(sessionId: number, op: string, payloadJson: string): Promise<string>;
}

export interface NapiDiffWindow {
  readonly oldStartLine: number;
  readonly newStartLine: number;
  readonly oldText: string;
  readonly newText: string;
  readonly reachesEof: boolean;
}

export interface NapiPiEditOutcome {
  readonly applied: boolean;
  readonly changed: boolean;
  readonly verified: boolean;
  readonly committed: boolean;
  readonly version: string;
  readonly beforeVersion: string;
  readonly beforeBytes: number;
  readonly bytesOnDisk: number;
  readonly encoding: string;
  readonly bom: boolean;
  readonly eol: string;
  readonly key: string;
  readonly undoId?: number;
  readonly editCount: number;
  readonly maxLines: number;
  readonly autoCommit: boolean;
  readonly diffWindows: readonly NapiDiffWindow[];
  readonly preformattedDiff?: string;
  readonly preformattedPatch?: string;
  readonly firstChangedLine?: number;
}

export interface NapiPiTruncationDetails {
  readonly content: string;
  readonly truncated: boolean;
  readonly truncatedBy: "lines" | "bytes" | null;
  readonly totalLines: number;
  readonly totalBytes: number;
  readonly outputLines: number;
  readonly outputBytes: number;
  readonly lastLinePartial: boolean;
  readonly firstLineExceedsLimit: boolean;
  readonly maxLines: number;
  readonly maxBytes: number;
}

export interface NapiReadResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly truncation?: NapiPiTruncationDetails | null;
  readonly version: string;
  readonly key: string;
  readonly encoding: string;
  readonly kind: string;
  readonly bom: boolean;
  readonly eol: string;
  readonly bytesOnDisk: number;
  readonly transcoded: boolean;
}

export interface NapiWriteOutcome {
  readonly applied: boolean;
  readonly changed: boolean;
  readonly verified: boolean;
  readonly committed: boolean;
  readonly version: string;
  readonly encoding: string;
  readonly bom: boolean;
  readonly eol: string;
  readonly bytesOnDisk: number;
  readonly key?: string;
  readonly undoId?: number;
}

export interface NapiUndoItem {
  readonly id: number;
  readonly op: string;
  readonly action: "restored" | "removed";
  readonly path: string;
  readonly key: string;
  readonly batchId?: number | null;
  readonly beforeBytes?: number | null;
  readonly afterBytes?: number | null;
  readonly restoredVersion?: string | null;
}

export interface NapiJournalSummary {
  readonly id: number;
  readonly batchId?: number | null;
  readonly op: string;
  readonly path: string;
  readonly beforeBytes?: number | null;
  readonly afterBytes?: number | null;
}

export interface NapiGrepCursor {
  readonly afterPath?: string;
  readonly afterLine?: number;
}

export interface NapiGrepResult {
  readonly text: string;
  readonly filesSearched: number;
  readonly matchCount: number;
  readonly truncated: boolean;
  readonly matchLimitReached: boolean;
  readonly bytesLimitReached?: boolean;
  readonly usedIndex: boolean;
  readonly mode?: string;
  readonly nextCursor?: NapiGrepCursor | null;
}

export interface NapiApplyPatchResult {
  readonly applied: boolean;
  readonly changed?: boolean;
  readonly summary: string;
  readonly batchId?: number | null;
  readonly changedFiles: readonly {
    readonly op: string;
    readonly action?: string;
    readonly path: string;
    readonly movedTo?: string | null;
    readonly key?: string;
    readonly version?: string | null;
    readonly encoding?: string | null;
    readonly eol?: string | null;
  }[];
}

export interface NapiCheckResult {
  readonly path: string;
  readonly key: string;
  readonly version: string;
  readonly encoding: string;
  readonly bom: boolean;
  readonly eol: string;
  readonly bytes: number;
  readonly candidates: readonly string[];
  readonly differentGbkText: boolean;
}

export interface NapiFixResult {
  readonly changed?: boolean;
  readonly message?: string;
  readonly files?: readonly string[];
  readonly batchId?: number | null;
}

export interface NapiSessionStatus {
  readonly engine: "rust-napi" | "node";
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly reason: string;
}

function isNapiOptedOut(): boolean {
  const engine = ((process.env.ENPIN_ENGINE ?? process.env.PI_CHARSET_ENGINE) ?? "").trim().toLowerCase();
  if (engine === "node" || engine === "ts") return true;
  const disable = ((process.env.ENPIN_DISABLE_NAPI ?? process.env.PI_CHARSET_DISABLE_NAPI) ?? "").trim().toLowerCase();
  return disable === "1" || disable === "true" || disable === "yes";
}

export function resolveNativeNapiBinary(packageRoot?: string): string | null {
  if (isNapiOptedOut()) return null;
  const override = (process.env.ENPIN_NAPI_BIN ?? process.env.PI_CHARSET_NAPI_BIN)?.trim();
  if (override) {
    return fs.existsSync(override) ? path.resolve(override) : null;
  }
  const mcpOverride = (process.env.ENPIN_RUST_MCP_BIN ?? process.env.PI_CHARSET_RUST_MCP_BIN)?.trim();
  if (mcpOverride && !fs.existsSync(mcpOverride)) {
    // Respect explicit missing-native-binary fallback overrides when no explicit N-API bin is given.
    return null;
  }
  const root = packageRoot
    ? path.resolve(packageRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const candidates = [
    path.join(root, "bin", `enpin-napi-${process.platform}-${process.arch}.node`),
    path.join(
      root,
      "rust",
      "target",
      "release",
      process.platform === "win32" ? "enpin_napi.dll" : process.platform === "darwin" ? "libenpin_napi.dylib" : "libenpin_napi.so",
    ),
  ];
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* absent */ }
  }
  return null;
}

let cachedAddon: { path: string; addon: RawNapiAddon; version: string } | null | undefined;
let cachedAddonError = "";

function loadRawAddon(packageRoot?: string): { path: string; addon: RawNapiAddon; version: string } | null {
  if (isNapiOptedOut()) return null;
  if (cachedAddon !== undefined) return cachedAddon;
  const binPath = resolveNativeNapiBinary(packageRoot);
  if (!binPath) {
    cachedAddonError = "native N-API binary not found";
    cachedAddon = null;
    return null;
  }
  try {
    let loaded: Partial<RawNapiAddon>;
    if (binPath.toLowerCase().endsWith(".node")) {
      const req = createRequire(import.meta.url);
      loaded = req(binPath) as Partial<RawNapiAddon>;
    } else {
      // Node's `require()` only invokes dlopen for `.node` extensions; `.dll`/`.so`/`.dylib`
      // from `rust/target/release` or explicit `ENPIN_NAPI_BIN` must be loaded via `process.dlopen`.
      const mod = { exports: {} as Partial<RawNapiAddon> };
      process.dlopen(mod as unknown as NodeModule, binPath);
      loaded = mod.exports;
    }
    if (
      typeof loaded?.version !== "function" ||
      typeof loaded?.createSession !== "function" ||
      typeof loaded?.destroySession !== "function" ||
      typeof loaded?.clearSession !== "function" ||
      typeof loaded?.invokeSync !== "function" ||
      typeof loaded?.invokeAsync !== "function"
    ) {
      cachedAddonError = `invalid N-API exports in ${binPath}`;
      cachedAddon = null;
      return null;
    }
    const ver = loaded.version();
    if (ver !== PLUGIN_VERSION) {
      cachedAddonError = `version mismatch (addon=${ver}, package=${PLUGIN_VERSION})`;
      cachedAddon = null;
      return null;
    }
    cachedAddon = { path: binPath, addon: loaded as RawNapiAddon, version: ver };
    cachedAddonError = "";
    return cachedAddon;
  } catch (err) {
    cachedAddonError = err instanceof Error ? err.message : String(err);
    cachedAddon = null;
    return null;
  }
}

/** Reset cached module load state (tests only). */
export function _resetNapiLoaderCacheForTests(): void {
  cachedAddon = undefined;
  cachedAddonError = "";
}

function makeAbortError(): Error {
  const err = new Error("Operation aborted");
  err.name = "AbortError";
  return err;
}

/** Map Rust `[CODE; outcome] message` errors to matching Pi `EditError` / `CharsetFault` instances. */
export function mapRustCoreError(rawMessage: string): Error {
  const match = /^\[([A-Z0-9_]+);\s*([a-z_]+)\]\s*(.*)$/s.exec(rawMessage.trim());
  if (!match) return new Error(rawMessage);
  const [, code, outcomeRaw, detailRaw] = match;
  const detail = (detailRaw || rawMessage).trim();
  const outcome = outcomeRaw === "uncertain" ? "uncertain" : outcomeRaw === "applied" ? "applied" : "not_applied";
  const commitState = outcome === "not_applied" ? "not_applied" : "unknown";

  if (code === "MIXED_EOL") {
    return new CharsetFault(
      `[MIXED_EOL; ${outcome}] 拒绝修改混合换行（CRLF/LF）文件：${detail}`,
      {
        code: "MIXED_EOL",
        category: "policy",
        phase: "detect",
        outcome: outcome === "applied" ? "uncertain" : outcome,
        retryable: false,
        actionHint: "Normalize line endings explicitly with /enpin-normalize-eol or Enpin MCP fix(action='normalize_eol').",
      },
    );
  }

  if (
    code === "NAMED_STREAMS_EDIT_REFUSED" ||
    code === "NAMED_STREAMS_WRITE_REFUSED" ||
    code === "NAMED_STREAMS_REFUSED" ||
    code === "LATE_NAMED_STREAM_DETECTED"
  ) {
    return new EditError(
      "UNSUPPORTED_FILE",
      `[NAMED_STREAMS_REFUSED; ${outcome}] ${detail}`,
      commitState,
    );
  }

  const editCodeMap: Record<string, ConstructorParameters<typeof EditError>[0]> = {
    INVALID_INPUT: "INVALID_INPUT",
    NO_MATCH: "NOT_FOUND",
    NOT_FOUND: "NOT_FOUND",
    AMBIGUOUS_MATCH: "AMBIGUOUS_MATCH",
    OVERLAPPING_EDITS: "OVERLAPPING_EDITS",
    HASH_MISMATCH: "HASH_MISMATCH",
    STALE_READ: "STALE_READ",
    STALE_VERSION: "STALE_READ",
    STALE_PLAN: "STALE_PLAN",
    UNMAPPABLE: "UNENCODABLE",
    UNENCODABLE: "UNENCODABLE",
    GATE3_REJECTED: "UNENCODABLE",
    BINARY_FILE: "UNSUPPORTED_FILE",
    UNKNOWN_ENCODING: "AMBIGUOUS_ENCODING",
    AMBIGUOUS_ENCODING: "AMBIGUOUS_ENCODING",
    UNSUPPORTED_FILE: "UNSUPPORTED_FILE",
    PERMISSION_DENIED: "UNSUPPORTED_FILE",
    AMBIGUOUS_PATH: "UNSUPPORTED_FILE",
    WRITE_VERIFY_FAILED: "VERIFY_FAILED",
    VERIFY_FAILED: "VERIFY_FAILED",
    CANCELLED: "CANCELLED",
  };
  const mappedCode = editCodeMap[code];
  if (mappedCode) {
    return new EditError(mappedCode, detail, commitState);
  }
  return new CharsetFault(rawMessage, {
    code: code as FaultCode,
    category: code === "LOCK_BUSY" || code === "CONFLICT" ? "conflict" : "engine",
    phase: "commit",
    outcome: outcome === "applied" ? "uncertain" : outcome,
    retryable: code === "LOCK_BUSY",
    actionHint: detail || rawMessage,
  });
}

function parseEnvelope<T>(rawJson: unknown, mayHaveMutated = false): T {
  if (typeof rawJson !== "string") {
    throw mapRustCoreError(
      mayHaveMutated
        ? "[ENGINE_ERROR; uncertain] Native bridge returned a non-string response. Re-read the target before retrying."
        : "[ENGINE_ERROR; not_applied] Native bridge returned a non-string response.",
    );
  }
  const parsed = JSON.parse(rawJson) as { ok?: boolean; data?: T; error?: string };
  if (!parsed || parsed.ok !== true) {
    throw mapRustCoreError(parsed?.error || "[ENGINE_ERROR; not_applied] Native N-API call failed.");
  }
  return parsed.data as T;
}

function isForceAsyncEnabled(): boolean {
  return ((process.env.ENPIN_NAPI_FORCE_ASYNC ?? process.env.PI_CHARSET_NAPI_FORCE_ASYNC) ?? "").trim() === "1";
}

const LIVE_SESSIONS = new Set<NapiCoreSession>();
let exitHookInstalled = false;

function ensureExitCleanup(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const s of LIVE_SESSIONS) {
      s.destroy();
    }
    LIVE_SESSIONS.clear();
  });
}

export class NapiCoreSession {
  private readonly loaded: { path: string; addon: RawNapiAddon; version: string } | null;
  private sessionId: number | null;
  private readonly cwd: string;
  private readonly knownBaselines = new Map<string, string>();

  constructor(cwd: string, defaultEncoding: string | null = null, packageRoot?: string) {
    this.cwd = path.resolve(cwd);
    this.loaded = loadRawAddon(packageRoot);
    if (this.loaded) {
      const id = this.loaded.addon.createSession(this.cwd, defaultEncoding);
      this.sessionId = id > 0 ? id : null;
      if (this.sessionId !== null) {
        ensureExitCleanup();
        LIVE_SESSIONS.add(this);
      }
    } else {
      this.sessionId = null;
    }
  }

  isAvailable(): boolean {
    return !isNapiOptedOut() && this.loaded !== null && this.sessionId !== null;
  }

  getStatus(): NapiSessionStatus {
    if (this.isAvailable() && this.loaded) {
      return {
        engine: "rust-napi",
        binaryPath: this.loaded.path,
        version: this.loaded.version,
        reason: "in-process native Rust N-API core active",
      };
    }
    return {
      engine: "node",
      binaryPath: null,
      version: null,
      reason: isNapiOptedOut() ? "opted out via ENPIN_ENGINE / ENPIN_DISABLE_NAPI" : (cachedAddonError || "unavailable"),
    };
  }

  private async invokeAsync<T>(op: string, payload: unknown, signal?: AbortSignal): Promise<T | null> {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    const raw = await this.loaded.addon.invokeAsync(this.sessionId, op, JSON.stringify(payload));
    const readOnly = op === "pi_read" || op === "pi_grep" || op === "pi_check";
    // A dispatched mutation may already be durable. Preserve its outcome and undo state.
    if (signal?.aborted && readOnly) throw makeAbortError();
    return parseEnvelope<T>(raw, !readOnly);
  }

  private invokeSync<T>(op: string, payload: unknown, mayHaveMutated = false): T | null {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    const raw = this.loaded.addon.invokeSync(this.sessionId, op, JSON.stringify(payload));
    return parseEnvelope<T>(raw, mayHaveMutated);
  }

  async read(
    req: {
      absPath: string;
      displayPath?: string;
      offset?: number;
      limit?: number;
      ranges?: readonly (readonly [number, number])[];
      outline?: boolean;
      symbol?: string;
      hashlines?: boolean;
      callerId?: string;
      maxBytes?: number;
      maxLines?: number;
      fullText?: boolean;
      piFormat?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<NapiReadResult | null> {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    const payloadJson = JSON.stringify(req);
    if (!isForceAsyncEnabled()) {
      const fastRaw = this.loaded.addon.invokeSync(this.sessionId, "pi_read_try_fast", payloadJson);
      const fastData = parseEnvelope<NapiReadResult | { asyncRequired: true }>(fastRaw, false);
      if (!("asyncRequired" in fastData && fastData.asyncRequired === true)) {
        const res = fastData as NapiReadResult;
        if (!req.callerId) this.knownBaselines.set(res.key, res.version);
        return res;
      }
    }
    const raw = await this.loaded.addon.invokeAsync(this.sessionId, "pi_read", payloadJson);
    if (signal?.aborted) throw makeAbortError();
    const res = parseEnvelope<NapiReadResult>(raw, false);
    if (!req.callerId) {
      this.knownBaselines.set(res.key, res.version);
    }
    return res;
  }

  /** Fast Pi-formatted read: serves <=64 KiB regular files synchronously (zero libuv hop), falling back to async for larger files or symlinks. */
  async readPiFormatted(
    req: {
      absPath: string;
      displayPath?: string;
      offset?: number;
      limit?: number;
      hashlines?: boolean;
      callerId?: string;
      maxBytes?: number;
      maxLines?: number;
    },
    signal?: AbortSignal,
  ): Promise<NapiReadResult | null> {
    return this.read({ ...req, piFormat: true }, signal);
  }

  /** Try executing a <=64 KiB uncontended cached edit synchronously; returns null if async dispatch is needed. */
  tryEditExactSync(
    req: {
      absPath: string;
      displayPath?: string;
      edits: readonly { oldText: string; newText: string }[];
      expectedVersion?: string;
      callerId?: string;
      windowPad?: number;
    },
    signal?: AbortSignal,
  ): NapiPiEditOutcome | null {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    if (isForceAsyncEnabled()) return null;
    const fastRaw = this.loaded.addon.invokeSync(this.sessionId, "pi_edit_try_fast", JSON.stringify(req));
    const fastData = parseEnvelope<NapiPiEditOutcome | { busy: true }>(fastRaw, true);
    if ("busy" in fastData && fastData.busy === true) return null;
    const out = fastData as NapiPiEditOutcome;
    if (!req.callerId) this.knownBaselines.set(out.key, out.version);
    return out;
  }

  async editExact(
    req: {
      absPath: string;
      displayPath?: string;
      edits: readonly { oldText: string; newText: string }[];
      expectedVersion?: string;
      callerId?: string;
      windowPad?: number;
    },
    signal?: AbortSignal,
  ): Promise<NapiPiEditOutcome | null> {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    const fast = this.tryEditExactSync(req, signal);
    if (fast) return fast;
    const raw = await this.loaded.addon.invokeAsync(this.sessionId, "pi_edit", JSON.stringify(req));
    // Report the actual commit result even if cancellation raced the worker.
    const out = parseEnvelope<NapiPiEditOutcome>(raw, true);
    if (!req.callerId) this.knownBaselines.set(out.key, out.version);
    return out;
  }

  async editGeneral(
    req: {
      absPath: string;
      edits?: readonly { oldText: string; newText: string }[];
      hashlines?: readonly unknown[];
      patch?: string;
      wholeFile?: string;
      expectedVersion?: string;
      expectedPlanVersion?: string;
      dryRun?: boolean;
      callerId?: string;
    },
    signal?: AbortSignal,
  ): Promise<NapiWriteOutcome | null> {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    const payloadJson = JSON.stringify(req);
    if (!isForceAsyncEnabled()) {
      const fastRaw = this.loaded.addon.invokeSync(this.sessionId, "pi_edit_general_try_fast", payloadJson);
      const fastData = parseEnvelope<NapiWriteOutcome | { asyncRequired: true }>(fastRaw, req.dryRun !== true);
      if (!("asyncRequired" in fastData && fastData.asyncRequired === true)) {
        const out = fastData as NapiWriteOutcome;
        if (!req.callerId && req.dryRun !== true && out.key && out.version) {
          this.knownBaselines.set(out.key, out.version);
        }
        return out;
      }
    }
    const raw = await this.loaded.addon.invokeAsync(this.sessionId, "pi_edit", payloadJson);
    const out = parseEnvelope<NapiWriteOutcome>(raw, req.dryRun !== true);
    if (!req.callerId && req.dryRun !== true && out.key && out.version) {
      this.knownBaselines.set(out.key, out.version);
    }
    return out;
  }

  async write(
    req: { absPath: string; content: string; expectedVersion?: string; callerId?: string },
    signal?: AbortSignal,
  ): Promise<NapiWriteOutcome | null> {
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return null;
    if (signal?.aborted) throw makeAbortError();
    const payloadJson = JSON.stringify(req);
    if (!isForceAsyncEnabled() && req.content.length <= 64 * 1024) {
      const fastRaw = this.loaded.addon.invokeSync(this.sessionId, "pi_write_try_fast", payloadJson);
      const fastData = parseEnvelope<NapiWriteOutcome | { asyncRequired: true }>(fastRaw, true);
      if (!("asyncRequired" in fastData && fastData.asyncRequired === true)) {
        const out = fastData as NapiWriteOutcome;
        if (!req.callerId && out.key && out.version) {
          this.knownBaselines.set(out.key, out.version);
        }
        return out;
      }
    }
    const raw = await this.loaded.addon.invokeAsync(this.sessionId, "pi_write", payloadJson);
    const out = parseEnvelope<NapiWriteOutcome>(raw, true);
    if (!req.callerId && out.key && out.version) {
      this.knownBaselines.set(out.key, out.version);
    }
    return out;
  }

  async undo(
    req: { target?: string; cwd: string; dryRun?: boolean },
    signal?: AbortSignal,
  ): Promise<NapiUndoItem[] | null> {
    const items = await this.invokeAsync<NapiUndoItem[]>("pi_undo", req, signal);
    if (items && !req.dryRun) {
      for (const it of items) {
        if (it.action === "removed" || !it.restoredVersion) {
          this.knownBaselines.delete(it.key);
        } else {
          this.knownBaselines.set(it.key, it.restoredVersion);
        }
      }
    }
    return items;
  }

  listJournal(): NapiJournalSummary[] {
    if (!this.isAvailable()) return [];
    try {
      return this.invokeSync<NapiJournalSummary[]>("pi_journal_list", {}) ?? [];
    } catch {
      return [];
    }
  }

  async grep(
    req: {
      pattern?: string;
      patterns?: readonly string[];
      path?: string;
      cwd: string;
      glob?: string;
      ignoreCase?: boolean;
      literal?: boolean;
      context?: number;
      limit?: number;
      filesOnly?: boolean;
      hashlines?: boolean;
      bypassIndex?: boolean;
      page?: NapiGrepCursor;
    },
    signal?: AbortSignal,
  ): Promise<NapiGrepResult | null> {
    return this.invokeAsync<NapiGrepResult>("pi_grep", req, signal);
  }

  async check(absPath: string, signal?: AbortSignal): Promise<NapiCheckResult | null> {
    return this.invokeAsync<NapiCheckResult>("pi_check", { absPath }, signal);
  }

  async fix(
    req: { action: "normalize_eol" | "convert" | "auto_fix_eol"; absPath: string; to?: string; bom?: boolean; dryRun?: boolean },
    signal?: AbortSignal,
  ): Promise<NapiFixResult | null> {
    const res = await this.invokeAsync<NapiFixResult>("pi_fix", req, signal);
    if (res && !req.dryRun && (res.changed || (res.files && res.files.length > 0))) {
      this.knownBaselines.clear();
    }
    return res;
  }

  async applyPatch(
    req: { cwd: string; patch: string; expectedVersions?: Record<string, string>; callerId?: string },
    signal?: AbortSignal,
  ): Promise<NapiApplyPatchResult | null> {
    const res = await this.invokeAsync<NapiApplyPatchResult>("pi_apply_patch", req, signal);
    if (res && !req.callerId) {
      for (const f of res.changedFiles) {
        if (!f.key) continue;
        if (f.version) this.knownBaselines.set(f.key, f.version);
        else this.knownBaselines.delete(f.key);
      }
    }
    return res;
  }

  syncBaselineIfNeeded(key: string, version: string, callerId?: string): void {
    if (!callerId && this.knownBaselines.get(key) === version) return;
    this.recordBaseline(key, version, callerId);
  }

  recordBaseline(key: string, version: string, callerId?: string): void {
    if (!this.isAvailable()) return;
    try {
      this.invokeSync("pi_record_baseline", { key, version, callerId });
      if (!callerId) this.knownBaselines.set(key, version);
    } catch { /* non-fatal sync */ }
  }

  invalidatePath(absPath: string): void {
    const norm = process.platform === "win32" ? path.resolve(absPath).toLowerCase() : path.resolve(absPath);
    this.knownBaselines.delete(norm);
    if (!this.isAvailable()) return;
    try {
      this.invokeSync("pi_invalidate_path", { absPath });
    } catch { /* non-fatal sync */ }
  }

  clearSession(): void {
    this.knownBaselines.clear();
    if (!this.isAvailable() || !this.loaded || this.sessionId === null) return;
    try {
      this.loaded.addon.clearSession(this.sessionId);
    } catch { /* non-fatal */ }
  }

  clearJournal(): void {
    if (!this.isAvailable()) return;
    try {
      this.invokeSync("pi_clear_journal", {});
    } catch { /* non-fatal */ }
  }

  destroy(): void {
    if (this.loaded && this.sessionId !== null) {
      try {
        this.loaded.addon.destroySession(this.sessionId);
      } catch { /* non-fatal */ }
      this.sessionId = null;
    }
    LIVE_SESSIONS.delete(this);
  }
}
