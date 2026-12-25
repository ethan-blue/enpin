// Persistent stdio JSON-RPC client connecting Pi's thin TypeScript adapter to the native Rust `enpin-mcp` core.
// Reuses a single long-lived child process per Pi session, verifies exact version parity on handshake,
// forwards AbortSignal as `notifications/cancelled`, recovers from crashes with bounded retries, and
// falls back transparently to the TypeScript reference core when unavailable or opted out (`ENPIN_ENGINE=node`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveNativeMcpBinary } from "./setup/adapters";
import { PLUGIN_VERSION } from "./version";
import { IncidentRecorder } from "./diagnostics/incidents";

let nativeIncidents: IncidentRecorder | undefined;
function recordNativeIncident(code: string, operation: string, phase: string): void {
  nativeIncidents ??= new IncidentRecorder({ runtime: { client: "pi", backend: "rust-native" } });
  nativeIncidents.record({ code, operation, phase, outcome: "not_applied" });
}

const LIVE_CLIENTS = new Set<NativeCharsetClient>();
let exitHookRegistered = false;

function registerGlobalExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const c of LIVE_CLIENTS) {
      c.killNow();
    }
    LIVE_CLIENTS.clear();
  });
}

/** Gracefully close all active persistent native Rust clients (useful in tests before removing temp dirs on Windows). */
export async function disposeAllNativeClients(): Promise<void> {
  const all = [...LIVE_CLIENTS];
  await Promise.all(all.map((c) => c.close()));
}

export interface NativeToolResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structuredContent?: Record<string, unknown>;
}

export interface NativeClientStatus {
  readonly engine: "rust-native" | "node";
  readonly binaryPath: string | null;
  readonly running: boolean;
  readonly version: string | null;
  readonly reason: string;
}

class NativeProcessFailure extends Error {}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

const MAX_CRASHES_WINDOW_MS = 30_000;
const MAX_CRASHES_IN_WINDOW = 3;
const INIT_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

function makeAbortError(message = "Operation aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

const NATIVE_TOOL_ALIASES: Record<string, string> = {
  read: "read",
  enpin_read: "read",
  charset_read: "read",
  write: "write",
  enpin_write: "write",
  charset_write: "write",
  edit: "edit",
  enpin_edit: "edit",
  charset_edit: "edit",
  patch: "patch",
  enpin_apply_patch: "patch",
  charset_apply_patch: "patch",
  grep: "grep",
  enpin_grep: "grep",
  charset_grep: "grep",
  check: "check",
  enpin_check: "check",
  charset_check: "check",
  fix: "fix",
  enpin_fix: "fix",
  charset_fix: "fix",
};

function normalizeNativeToolName(name: string): string {
  return Object.hasOwn(NATIVE_TOOL_ALIASES, name) ? NATIVE_TOOL_ALIASES[name] : name;
}

function nativeToolToOperation(name: string): string {
  const canonical = normalizeNativeToolName(name);
  if (canonical === "patch") return "apply_patch";
  if (Object.hasOwn(NATIVE_TOOL_ALIASES, name)) return canonical;
  return name.replace(/^(?:enpin|charset)_/, "");
}

/** Resolve the native Rust binary, honoring `ENPIN_ENGINE=node` and explicit `ENPIN_RUST_MCP_BIN`. */
export function resolvePiNativeBinary(packageRoot?: string): string | null {
  if (((process.env.ENPIN_ENGINE ?? process.env.PI_CHARSET_ENGINE) ?? "").trim().toLowerCase() === "node") return null;
  const override = (process.env.ENPIN_RUST_MCP_BIN ?? process.env.PI_CHARSET_RUST_MCP_BIN)?.trim();
  if (override) {
    return fs.existsSync(override) ? path.resolve(override) : null;
  }
  return resolveNativeMcpBinary(packageRoot);
}

export class NativeCharsetClient {
  private readonly cwd: string;
  private readonly binaryPath: string | null;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<boolean> | null = null;
  private verifiedVersion: string | null = null;
  private nextId = 1;
  private readonly stdoutParts: string[] = [];
  private pending = new Map<number, PendingRequest>();
  private crashTimestamps: number[] = [];
  private disabledReason: string | null = null;
  private lastNativeFailed = false;
  private closed = false;

  constructor(cwd: string, options?: { binaryPath?: string | null; packageRoot?: string }) {
    this.cwd = cwd;
    this.binaryPath = options?.binaryPath !== undefined
      ? options.binaryPath
      : resolvePiNativeBinary(options?.packageRoot);
    if (!this.binaryPath) {
      this.disabledReason = ((process.env.ENPIN_ENGINE ?? process.env.PI_CHARSET_ENGINE) ?? "").trim().toLowerCase() === "node"
        ? "opted out via ENPIN_ENGINE=node"
        : "native binary not present for this platform";
    }
    LIVE_CLIENTS.add(this);
    registerGlobalExitHook();
  }

  private isCircuitBreakerOpen(now = Date.now()): boolean {
    this.crashTimestamps = this.crashTimestamps.filter((t) => now - t < MAX_CRASHES_WINDOW_MS);
    return this.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW;
  }

  status(): NativeClientStatus {
    const breakerReason = !this.disabledReason && !this.closed && this.isCircuitBreakerOpen()
      ? "disabled after repeated child exits"
      : null;
    const fallback = this.disabledReason ?? (this.closed
      ? "client closed"
      : breakerReason ?? (this.lastNativeFailed ? "last native attempt failed; eligible calls may retry" : null));
    const running = this.proc !== null && this.proc.exitCode === null
      && this.proc.signalCode === null && this.verifiedVersion === PLUGIN_VERSION;
    return {
      engine: fallback ? "node" : "rust-native",
      binaryPath: this.binaryPath,
      running,
      version: running ? this.verifiedVersion : null,
      reason: fallback ?? (running ? "persistent child verified"
        : this.readyPromise ? "starting (not yet verified)" : "lazy start (not yet verified)"),
    };
  }

  /** Ensure the persistent Rust child is spawned and version-verified; returns false to trigger clean TS fallback. */
  async ensureReady(): Promise<boolean> {
    if (this.closed || this.disabledReason || !this.binaryPath) return false;
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null && this.verifiedVersion === PLUGIN_VERSION) {
      return true;
    }
    if (this.readyPromise) return this.readyPromise;

    const attempt = this.startAndHandshake().finally(() => {
      // A reset may let a replacement start before this attempt unwinds.
      if (this.readyPromise === attempt) this.readyPromise = null;
    });
    this.readyPromise = attempt;
    return attempt;
  }

  private async startAndHandshake(): Promise<boolean> {
    if (this.closed || this.disabledReason || !this.binaryPath) return false;
    if (this.isCircuitBreakerOpen()) {
      return false;
    }

    this.killImmediate();
    this.stdoutParts.length = 0;

    let child: ChildProcessWithoutNullStreams;
    try {
      // Spawn with OS tmpdir as process cwd so Windows never locks a workspace directory handle via process CWD.
      // Every tool call passes its explicit workspace `cwd` argument.
      child = spawn(this.binaryPath, ["--cwd", this.cwd, "--client", "pi"], {
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.unref();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      (child.stderr as unknown as { unref?: () => void }).unref?.();
    } catch {
      this.noteFailure(true);
      return false;
    }

    this.proc = child;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.proc === child) this.onStdout(chunk);
    });
    child.stderr.resume();
    const onFailure = () => this.failChild(child);
    child.stdin.on("error", onFailure);
    child.on("error", onFailure);
    child.on("exit", onFailure);

    try {
      const initMsg = await this.sendRawRequest(
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "enpin-extension", version: PLUGIN_VERSION },
        },
        undefined,
        INIT_TIMEOUT_MS,
      );
      if (this.proc !== child || this.closed) return false;
      const result = initMsg.result as { serverInfo?: { engine?: string; version?: string } } | undefined;
      const engine = result?.serverInfo?.engine;
      const version = result?.serverInfo?.version;
      if (engine !== "rust-native" || version !== PLUGIN_VERSION) {
        // Compatibility failures stay disabled, unlike a retryable launch failure.
        this.disabledReason = "native binary version/engine mismatch";
        this.failChild(child);
        return false;
      }
      this.verifiedVersion = version;
      this.lastNativeFailed = false;
      return true;
    } catch {
      this.failChild(child);
      return false;
    }
  }

  private onStdout(chunk: string): void {
    // Scan each chunk once. Joining an unfinished frame on every read is quadratic.
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        this.stdoutParts.push(chunk.slice(start));
        return;
      }
      let line = chunk.slice(start, nl);
      start = nl + 1;
      if (this.stdoutParts.length) {
        this.stdoutParts.push(line);
        line = this.stdoutParts.join("");
        this.stdoutParts.length = 0;
      }
      line = line.trim();
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        if (this.verifiedVersion === PLUGIN_VERSION) {
          recordNativeIncident("MCP_PROTOCOL_ERROR", "unknown", "transport");
        }
        continue;
      }
      const id = typeof msg.id === "number" ? msg.id : null;
      if (id === null) continue;
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        entry.cleanupAbort?.();
        entry.resolve(msg);
      }
    }
  }

  private noteFailure(startup: boolean): void {
    this.lastNativeFailed = true;
    this.crashTimestamps.push(Date.now());
    if (startup) recordNativeIncident("CLIENT_STARTUP_FAILED", "initialize", "startup");
    else recordNativeIncident("MCP_PROTOCOL_ERROR", "unknown", "transport");
  }

  private failChild(child: ChildProcessWithoutNullStreams): void {
    // Spawn errors, stdin errors, exit and the handshake rejection can report the
    // same failure. Only the current owner can retire and account for that child.
    if (this.proc !== child || this.closed) return;
    const startup = this.verifiedVersion !== PLUGIN_VERSION;
    this.killImmediate();
    this.rejectAllPending(new NativeProcessFailure("Native enpin-mcp process exited"));
    this.noteFailure(startup);
  }

  private sendRawRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const child = this.proc;
    if (!child || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) {
      if (child) this.failChild(child);
      return Promise.reject(new NativeProcessFailure("Native enpin-mcp process is not running"));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        this.sendCancelNotification(id);
        reject(new Error(`Native MCP timeout after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        cleanupAbort();
        this.sendCancelNotification(id);
        reject(makeAbortError());
      };

      const cleanupAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.proc === child && this.pending.size === 0) child.unref();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve, reject, cleanupAbort });
      // A headless Pi turn may have no other referenced handles while waiting for stdio.
      child.ref();
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        cleanupAbort();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendCancelNotification(requestId: number): void {
    const child = this.proc;
    if (!child || child.exitCode !== null || child.stdin.destroyed) return;
    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })}\n`,
      );
    } catch {
      // Best-effort cancellation on closing pipe.
    }
  }

  /**
   * Call a tool on the persistent native Rust MCP server.
   * Returns `null` when the native core is unavailable or failed transport so the caller can fall back to TS.
   * Propagates `AbortError` immediately when `signal` is aborted.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NativeToolResult | null> {
    if (signal?.aborted) throw makeAbortError();
    if (!(await this.ensureReady())) return null;

    const wireName = normalizeNativeToolName(name);
    const operation = nativeToolToOperation(name);

    try {
      const msg = await this.sendRawRequest("tools/call", { name: wireName, arguments: args }, signal);
      if (msg.error && typeof msg.error === "object") {
        recordNativeIncident("MCP_PROTOCOL_ERROR", operation, "transport");
        const em = (msg.error as { message?: string }).message ?? "Native JSON-RPC error";
        return { isError: true, text: em };
      }
      const res = msg.result as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
      } | undefined;
      if (!res) return null;
      const text = (res.content ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
      return {
        isError: res.isError === true,
        text,
        structuredContent: res.structuredContent,
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      if (!this.closed && !(err instanceof NativeProcessFailure)
          && !(err instanceof Error && err.message.endsWith("client reset"))) {
        recordNativeIncident("MCP_PROTOCOL_ERROR", operation, "transport");
      }
      return null;
    }
  }

  /** @internal Immediate synchronous termination used by the global process exit hook. */
  killNow(): void {
    this.killImmediate();
  }

  private killImmediate(): void {
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch { /* ignore */ }
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch { /* ignore */ }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  /** Restartable graceful shutdown (e.g. on Pi `/reload`): closes the current child so the next call respawns fresh. */
  async reset(): Promise<void> {
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    this.readyPromise = null;
    this.crashTimestamps = [];
    this.lastNativeFailed = false;
    this.rejectAllPending(new Error("Native enpin-mcp client reset"));
    if (!child) return;
    await this.gracefulStop(child);
  }

  async close(): Promise<void> {
    this.closed = true;
    LIVE_CLIENTS.delete(this);
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    this.readyPromise = null;
    this.rejectAllPending(new Error("Native enpin-mcp client closed"));
    if (!child) return;
    await this.gracefulStop(child);
  }

  private gracefulStop(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve();
      }, 1500);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        try { child.kill(); } catch { /* ignore */ }
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
