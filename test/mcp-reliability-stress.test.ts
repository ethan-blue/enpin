// Focused reliability & stress tests for MCP transport, shared daemon, N-API bridge,
// Node grep core, NativeCharsetClient circuit breaker, and setup adapter daemon flags.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { createMcpDispatcher } from "../src/mcp/server";
import { IncidentRecorder } from "../src/diagnostics/incidents";
import { searchFiles } from "../src/grep-core";
import { NapiCoreSession, resolveNativeNapiBinary, _resetNapiLoaderCacheForTests } from "../src/native-napi";
import { withCooperativeFileLocks } from "../src/file-lock";
import { inspectClients, resolveNativeMcpBinary, runSetup, verifyMcpSmoke } from "../src/setup/adapters";

const RUST_BIN = process.env.ENPIN_RUST_MCP_BIN || resolveNativeMcpBinary(path.resolve("."));
const NAPI_BIN = process.env.ENPIN_NAPI_BIN || resolveNativeNapiBinary(path.resolve("."));
const describeRust = RUST_BIN && existsSync(RUST_BIN) ? describe : describe.skip;
const describeNapi = NAPI_BIN && existsSync(NAPI_BIN) ? describe : describe.skip;

interface RpcClient {
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  notify(method: string, params?: Record<string, unknown>): void;
  sendRaw(raw: Buffer | string): void;
  close(): Promise<void>;
  killAbrupt(): Promise<void>;
}

function spawnMcpClient(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): RpcClient {
  const proc = spawn(bin, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let nextId = 1;
  let buf = "";
  const pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();

  proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id);
      if (cb) {
        pending.delete(msg.id);
        cb.resolve(msg);
      }
    }
  });

  proc.on("exit", (code) => {
    for (const [id, cb] of pending) {
      pending.delete(id);
      cb.reject(new Error(`Process exited (${code}) before reply id=${id}`));
    }
  });

  return {
    call(method, params = {}, timeoutMs = 15_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method} (id=${id})`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (m) => { clearTimeout(timer); resolve(m); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params) {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
    },
    sendRaw(raw) {
      proc.stdin.write(raw);
    },
    async close() {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) return resolve();
        const t = setTimeout(() => { proc.kill(); resolve(); }, 4000);
        proc.once("close", () => { clearTimeout(t); resolve(); });
      });
    },
    async killAbrupt() {
      proc.stdin.destroy();
      proc.kill();
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) return resolve();
        const t = setTimeout(() => resolve(), 3000);
        proc.once("close", () => { clearTimeout(t); resolve(); });
      });
    },
  };
}

describeRust("Rust MCP transport & shared daemon reliability stress", () => {
  let dir: string;
  let diagDir: string;
  let endpoint: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-mcp-stress-"));
    diagDir = path.join(dir, "_diag");
    const tag = `enpin-stress-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${tag}` : path.join(dir, `${tag}.sock`);
  });

  afterEach(() => {
    if (RUST_BIN) {
      spawnSync(RUST_BIN, ["--daemon-stop"], {
        env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint, ENPIN_DIAGNOSTICS_DIR: diagDir },
        windowsHide: true,
        timeout: 5000,
      });
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  it("handles UTF-8 BOM-prefixed frames, inline notifications, empty batch [], and abrupt client disconnects with zero MCP_PROTOCOL_ERROR", async () => {
    const sample = path.join(dir, "sample.c");
    writeFileSync(sample, iconv.encode("// 驱动\r\nint x = 1;\r\n", "GBK"));

    // 1. UTF-8 BOM-prefixed NDJSON + Content-Length body + empty batch + notification
    const bomNdjson = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\n"),
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"),
      Buffer.from("[]\n"),
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { path: "sample.c" } } }) + "\n"),
    ]);
    const res = spawnSync(RUST_BIN!, ["--standalone", "--cwd", dir, "--client", "agy"], {
      input: bomNdjson,
      env: { ...process.env, ENPIN_DIAGNOSTICS_DIR: diagDir },
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    expect(lines.find((m) => m.id === 1)?.result?.serverInfo?.engine).toBe("rust-native");
    expect(lines.find((m) => m.id === null)?.error?.code).toBe(-32600);
    expect(lines.find((m) => m.id === 2)?.result?.structuredContent?.encoding).toBe("GBK");

    // 2. Abrupt client disconnect on shared daemon must not record MCP_PROTOCOL_ERROR
    const env = { ENPIN_DAEMON_ENDPOINT: endpoint, ENPIN_DAEMON_IDLE_SECS: "60", ENPIN_DIAGNOSTICS_DIR: diagDir };
    const abrupt = spawnMcpClient(RUST_BIN!, ["--shared", "--cwd", dir, "--client", "agy"], dir, env);
    await abrupt.call("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    await abrupt.call("tools/call", { name: "read", arguments: { path: "sample.c" } });
    await abrupt.killAbrupt();

    // Give daemon a moment to observe broken pipe
    await new Promise((r) => setTimeout(r, 150));
    const nativeDir = path.join(diagDir, "native");
    const files = existsSync(nativeDir) ? readdirSync(nativeDir) : [];
    expect(files).toHaveLength(0);
  });

  it("survives 8-client concurrent edit + invalidate_path + grep stress on shared daemon with zero deadlocks or stale hits", async () => {
    for (let i = 0; i < 80; i++) {
      const f = path.join(dir, `mod_${String(i).padStart(3, "0")}.c`);
      const body = `// 模块${i} 控制循环\r\nint fn_${i}(void) { return ${i}; }\r\n`;
      writeFileSync(f, i % 2 === 0 ? iconv.encode(body, "GBK") : Buffer.from(body, "utf8"));
    }

    const env = { ENPIN_DAEMON_ENDPOINT: endpoint, ENPIN_DAEMON_IDLE_SECS: "60", ENPIN_DIAGNOSTICS_DIR: diagDir };
    const clients = Array.from({ length: 8 }, () =>
      spawnMcpClient(RUST_BIN!, ["--shared", "--cwd", dir, "--client", "codex"], dir, env),
    );
    try {
      const inits = await Promise.all(
        clients.map((c, idx) =>
          c.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `worker-${idx}`, version: "1" } }),
        ),
      );
      for (const init of inits) {
        expect(init.result?.serverInfo?.engine).toBe("rust-native");
      }

      // Warm index once
      const warm = await clients[0].call("tools/call", {
        name: "grep",
        arguments: { pattern: "控制循环", path: dir, limit: 200 },
      });
      expect(warm.result?.structuredContent?.matchCount).toBe(80);

      // Run 8 concurrent rounds of simultaneous edits + immediate grep verification + background greps
      for (let round = 0; round < 8; round++) {
        const fileA = path.join(dir, "mod_000.c");
        const fileB = path.join(dir, "mod_001.c");
        const [rA, rB] = await Promise.all([
          clients[0].call("tools/call", { name: "read", arguments: { path: fileA } }, 8000),
          clients[1].call("tools/call", { name: "read", arguments: { path: fileB } }, 8000),
        ]);
        const vA = rA.result.structuredContent.version;
        const vB = rB.result.structuredContent.version;
        const oldA = round === 0 ? "return 0;" : `return ${round * 100};`;
        const newA = `return ${(round + 1) * 100};`;
        const oldB = round === 0 ? "return 1;" : `return ${round * 100 + 1};`;
        const newB = `return ${(round + 1) * 100 + 1};`;

        const results = await Promise.all([
          clients[0]
            .call("tools/call", { name: "edit", arguments: { path: fileA, expectedVersion: vA, edits: [{ oldText: oldA, newText: newA }] } }, 8000)
            .then(() => clients[0].call("tools/call", { name: "grep", arguments: { pattern: newA, literal: true, path: dir } }, 8000)),
          clients[1]
            .call("tools/call", { name: "edit", arguments: { path: fileB, expectedVersion: vB, edits: [{ oldText: oldB, newText: newB }] } }, 8000)
            .then(() => clients[1].call("tools/call", { name: "grep", arguments: { pattern: newB, literal: true, path: dir } }, 8000)),
          clients[2].call("tools/call", { name: "grep", arguments: { pattern: "控制循环", path: dir, limit: 200 } }, 8000),
          clients[3].call("tools/call", { name: "grep", arguments: { pattern: "fn_\\d+", path: dir, limit: 200 } }, 8000),
          clients[4].call("tools/call", { name: "read", arguments: { path: "mod_020.c" } }, 8000),
          clients[5].call("tools/call", { name: "grep", arguments: { pattern: "控制循环", path: dir, filesOnly: true, limit: 200 } }, 8000),
          clients[6].call("tools/call", { name: "grep", arguments: { pattern: "return", literal: true, path: dir, limit: 200 } }, 8000),
          clients[7].call("tools/call", { name: "grep", arguments: { pattern: "fn_050", literal: true, path: dir } }, 8000),
        ]);

        // Edited tokens must be immediately visible in grep (zero watcher lag)
        expect(results[0].result?.isError).not.toBe(true);
        expect(results[0].result?.content?.[0]?.text).toContain("mod_000.c");
        expect(results[1].result?.isError).not.toBe(true);
        expect(results[1].result?.content?.[0]?.text).toContain("mod_001.c");
        for (const r of results) {
          expect(r.result?.isError).not.toBe(true);
        }
      }
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 30_000);

  it("self-heals transparently when the shared daemon stops and restarts while a client proxy stays connected", async () => {
    const file = path.join(dir, "heal.c");
    writeFileSync(file, iconv.encode("// 自愈测试\r\nint status = 7;\r\n", "GBK"));
    const env = { ENPIN_DAEMON_ENDPOINT: endpoint, ENPIN_DAEMON_IDLE_SECS: "60", ENPIN_DIAGNOSTICS_DIR: diagDir };

    const client = spawnMcpClient(RUST_BIN!, ["--shared", "--cwd", dir, "--client", "agy"], dir, env);
    try {
      await client.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Antigravity IDE", version: "1" } });
      const r1 = await client.call("tools/call", { name: "read", arguments: { path: "heal.c" } });
      expect(r1.result?.isError).not.toBe(true);
      expect(r1.result?.content?.[0]?.text).toContain("[expectedVersion=");

      const st1 = JSON.parse(
        spawnSync(RUST_BIN!, ["--daemon-status"], { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true }).stdout,
      );
      const firstPid = st1.pid;

      // Stop the daemon while the proxy remains open and idle.
      const stop = spawnSync(RUST_BIN!, ["--daemon-stop"], { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true });
      expect(stop.status).toBe(0);
      await new Promise((r) => setTimeout(r, 200));

      // Next request must transparently respawn/reconnect, replay initialize (preserving AGY header), and succeed!
      const r2 = await client.call("tools/call", { name: "read", arguments: { path: "heal.c" } }, 10_000);
      expect(r2.result?.isError).not.toBe(true);
      expect(r2.result?.content?.[0]?.text).toContain("int status = 7;");
      expect(r2.result?.content?.[0]?.text).toContain("[expectedVersion=");

      const st2 = JSON.parse(
        spawnSync(RUST_BIN!, ["--daemon-status"], { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true }).stdout,
      );
      expect(st2.running).toBe(true);
      expect(st2.pid).not.toBe(firstPid);
    } finally {
      await client.close();
    }
  }, 20_000);

  it("supports ENPIN_SHARED_DAEMON=auto (attaches if running, stays standalone without spawning if absent)", async () => {
    const file = path.join(dir, "auto.c");
    writeFileSync(file, "int ok = 1;\n", "utf8");
    const envAuto = {
      ENPIN_DAEMON_ENDPOINT: endpoint,
      ENPIN_DAEMON_IDLE_SECS: "60",
      ENPIN_SHARED_DAEMON: "auto",
      ENPIN_DIAGNOSTICS_DIR: diagDir,
    };

    // 1. When no daemon is running, auto mode fails open cleanly to standalone WITHOUT spawning a daemon.
    const standaloneClient = spawnMcpClient(RUST_BIN!, ["--cwd", dir], dir, envAuto);
    try {
      await standaloneClient.call("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const r = await standaloneClient.call("tools/call", { name: "read", arguments: { path: "auto.c" } });
      expect(r.result?.isError).not.toBe(true);
    } finally {
      await standaloneClient.close();
    }
    const stNone = spawnSync(RUST_BIN!, ["--daemon-status"], {
      env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
      encoding: "utf8",
      windowsHide: true,
    });
    expect(stNone.status).not.toBe(0);

    // 2. Once a daemon is running, an `auto` client attaches to it (reflected in activeClients).
    const sharedClient = spawnMcpClient(RUST_BIN!, ["--shared", "--cwd", dir], dir, {
      ENPIN_DAEMON_ENDPOINT: endpoint,
      ENPIN_DAEMON_IDLE_SECS: "60",
      ENPIN_DIAGNOSTICS_DIR: diagDir,
    });
    let autoAttached: ReturnType<typeof spawnMcpClient> | null = null;
    try {
      await sharedClient.call("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      autoAttached = spawnMcpClient(RUST_BIN!, ["--cwd", dir], dir, envAuto);
      await autoAttached.call("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const st = JSON.parse(
        spawnSync(RUST_BIN!, ["--daemon-status"], {
          env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
          encoding: "utf8",
          windowsHide: true,
        }).stdout,
      );
      expect(st.activeClients).toBe(2);

      // 3. Stopping the daemon must NOT cause an `auto` (AttachOnly) client to respawn a new daemon.
      await sharedClient.close();
      const stopRes = spawnSync(RUST_BIN!, ["--daemon-stop"], {
        env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      expect(stopRes.status).toBe(0);

      // Sending a frame after daemon stop must fail/close cleanly rather than spawning a daemon.
      await expect(
        autoAttached.call("tools/call", { name: "read", arguments: { path: "auto.c" } }, 3000),
      ).rejects.toThrow();

      const stAfter = spawnSync(RUST_BIN!, ["--daemon-status"], {
        env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(stAfter.status).not.toBe(0);
    } finally {
      await Promise.all([sharedClient.close(), autoAttached?.close()].filter(Boolean));
    }
  }, 15_000);
});

describe("Node grep-core reliability (eliminating false SEARCH_ENGINE_FAILED)", () => {
  let dir: string;
  let diagDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-grep-rel-"));
    diagDir = path.join(dir, "_diag");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  it("maps nonexistent search paths to NOT_FOUND instead of recording SEARCH_ENGINE_FAILED", async () => {
    const recorder = new IncidentRecorder({ root: diagDir, enabled: true, runtime: { client: "codex", backend: "node" } });
    const { handleRequest } = createMcpDispatcher(dir, undefined, { client: "codex", recorder });
    const res = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "grep", arguments: { pattern: "needle", path: "no_such_subdir" } },
    });
    const out = res?.result as any;
    expect(out.isError).toBe(true);
    expect(out.structuredContent?.error?.code).toBe("NOT_FOUND");
    expect(out.structuredContent?.error?.code).not.toBe("SEARCH_ENGINE_FAILED");
    await recorder.flush(500);
    expect(await recorder.list()).toEqual([]);
  });

  it("handles >8 KiB alternation patterns via stdin (-f -) without hitting Windows CLI length limits", async () => {
    writeFileSync(path.join(dir, "motor.c"), iconv.encode("// 电机\r\nint target_symbol_final = 42;\r\n", "GBK"));
    const longPattern =
      Array.from({ length: 450 }, (_, i) => `unused_sym_${String(i).padStart(4, "0")}_${"a".repeat(20)}`).join("|") +
      "|target_symbol_final";
    expect(longPattern.length).toBeGreaterThan(10_000);
    const res = await searchFiles(dir, { pattern: longPattern });
    expect(res).not.toBeNull();
    expect(res!.status).toBe("ok");
    expect(res!.text).toContain("motor.c:2: int target_symbol_final = 42;");
  });

  it("handles pre-aborted AbortSignal without recording failedPasses", async () => {
    writeFileSync(path.join(dir, "a.txt"), "needle\n");
    const ac = new AbortController();
    ac.abort();
    const res = await searchFiles(dir, { pattern: "needle", literal: true }, ac.signal);
    expect(res).not.toBeNull();
    expect(res!.failedPasses).toEqual([]);
    expect(res!.status).toBe("ok");
  });

  it("recovers from sliding 30s circuit-breaker cooldown in NativeCharsetClient even after calls are blocked during cooldown", async () => {
    const { NativeCharsetClient } = await import("../src/native-client");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(0);
    const badBin = path.join(dir, "definitely-not-a-valid-binary.exe");
    writeFileSync(badBin, "not an executable");
    const client = new NativeCharsetClient(dir, { binaryPath: badBin });
    try {
      // Trigger 3 consecutive launch failures to open the circuit breaker at t=0.
      for (let i = 0; i < 3; i++) {
        const p = client.ensureReady();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await p).toBe(false);
      }
      // Call DURING cooldown (t=16s) is blocked without permanently latching disabledReason.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await client.ensureReady()).toBe(false);
      expect(client.status().reason).toMatch(/disabled after repeated child exits/);

      // After the 30s window elapses past the last crash, the breaker half-opens automatically.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(client.status().reason).not.toMatch(/disabled after repeated child exits/);
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });
});

describeNapi("N-API bridge contract parity, search invalidation & fast paths", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-napi-rel-"));
  });

  afterEach(() => {
    delete process.env.ENPIN_NAPI_FORCE_ASYNC;
    _resetNapiLoaderCacheForTests();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });

  it("returns camelCase write/edit/applyPatch/check contracts and immediately invalidates SearchEngine after mutations", async () => {
    const session = new NapiCoreSession(dir);
    try {
      expect(session.isAvailable()).toBe(true);
      const fileA = path.join(dir, "a.c");
      const fileB = path.join(dir, "b.c");
      writeFileSync(fileA, iconv.encode("// 模块A\r\nint alpha = 1;\r\n", "GBK"));
      writeFileSync(fileB, iconv.encode("// 模块B\r\nint beta = 2;\r\n", "GBK"));

      // Warm SearchEngine index first
      const g0 = await session.grep({ cwd: dir, pattern: "alpha = 1", literal: true });
      expect(g0?.matchCount).toBe(1);

      // 1. write() returns camelCase bytesOnDisk + key + undoId and invalidates SearchEngine immediately
      const w = await session.write({ absPath: fileA, content: "// 模块A\nint alpha = 101;\n" });
      expect(w).toMatchObject({ applied: true, changed: true, verified: true, encoding: "GBK", eol: "CRLF" });
      expect(typeof w?.bytesOnDisk).toBe("number");
      expect(w?.bytesOnDisk).toBeGreaterThan(0);
      expect(typeof w?.key).toBe("string");
      expect(typeof w?.undoId).toBe("number");

      const gAfterWrite = await session.grep({ cwd: dir, pattern: "alpha = 101", literal: true });
      expect(gAfterWrite?.matchCount).toBe(1);
      expect(gAfterWrite?.text).toContain("a.c");

      // 2. editGeneral() (hashlines / wholeFile) returns camelCase contract and invalidates SearchEngine immediately
      const rA = await session.read({ absPath: fileA, hashlines: true });
      expect(rA?.text).toContain("alpha = 101");
      const eWhole = await session.editGeneral({
        absPath: fileA,
        wholeFile: "// 模块A\nint alpha = 202;\n",
        expectedVersion: rA!.version,
      });
      expect(eWhole?.applied).toBe(true);
      expect(typeof eWhole?.bytesOnDisk).toBe("number");
      const gAfterEdit = await session.grep({ cwd: dir, pattern: "alpha = 202", literal: true });
      expect(gAfterEdit?.matchCount).toBe(1);

      // 3. applyPatch() returns applied + batchId + changedFiles[] and invalidates SearchEngine immediately
      const patchText = [
        "*** Begin Patch",
        "*** Update File: a.c",
        "@@",
        "-int alpha = 202;",
        "+int alpha = 303;",
        "*** Update File: b.c",
        "@@",
        "-int beta = 2;",
        "+int beta = 404;",
        "*** End Patch",
      ].join("\n");
      const pRes = await session.applyPatch({ cwd: dir, patch: patchText });
      expect(pRes?.applied).toBe(true);
      expect(typeof pRes?.batchId).toBe("number");
      expect(pRes?.changedFiles).toHaveLength(2);
      expect(pRes?.changedFiles.map((f) => f.path).sort()).toEqual(["a.c", "b.c"]);
      for (const cf of pRes!.changedFiles) {
        expect(typeof cf.version).toBe("string");
        expect(cf.version!.length).toBe(40);
      }

      const gAfterPatch = await session.grep({ cwd: dir, pattern: "beta = 404", literal: true });
      expect(gAfterPatch?.matchCount).toBe(1);

      // 4. check() inspects encoding/BOM/EOL via cached snapshot
      const chk = await session.check(fileA);
      expect(chk).toMatchObject({ encoding: "GBK", eol: "CRLF", bom: false });
      expect(readFileSync(fileA)).toEqual(iconv.encode("// 模块A\r\nint alpha = 303;\r\n", "GBK"));

      // 5. undo() reverts patch and invalidates SearchEngine immediately
      const undone = await session.undo({ cwd: dir });
      expect(undone && undone.length).toBeGreaterThanOrEqual(2);
      const gAfterUndo = await session.grep({ cwd: dir, pattern: "beta = 404", literal: true });
      expect(gAfterUndo?.matchCount).toBe(0);
    } finally {
      session.destroy();
    }
  });

  it("keeps V8 event loop non-blocking when write() or editGeneral() contends on a cooperative file lock", async () => {
    const file = path.join(dir, "contended.c");
    writeFileSync(file, "int v = 1;\n", "utf8");
    const session = new NapiCoreSession(dir);
    try {
      expect(session.isAvailable()).toBe(true);

      for (const op of ["write", "editGeneral"] as const) {
        let ticks = 0;
        let lastTick = performance.now();
        let maxGapMs = 0;
        const timer = setInterval(() => {
          const now = performance.now();
          maxGapMs = Math.max(maxGapMs, now - lastTick);
          lastTick = now;
          ticks++;
        }, 20);

        let pendingOp: Promise<any> | null = null;
        try {
          await withCooperativeFileLocks([file], async () => {
            pendingOp =
              op === "write"
                ? session.write({ absPath: file, content: "int v = 2;\n" })
                : session.editGeneral({ absPath: file, wholeFile: "int v = 3;\n" });
            // Hold lock for 250ms on the JS event loop: if N-API ran synchronously on main thread,
            // this timer would freeze and deadlock until lock timeout instead of releasing cleanly.
            await new Promise((r) => setTimeout(r, 250));
          });
          const res = await pendingOp!;
          expect(res?.applied).toBe(true);
          expect(ticks).toBeGreaterThanOrEqual(4);
          expect(maxGapMs).toBeLessThan(150);
        } finally {
          clearInterval(timer);
        }
      }
      expect(readFileSync(file, "utf8")).toBe("int v = 3;\n");
    } finally {
      session.destroy();
    }
  }, 15_000);
});

describe("Setup adapter --shared flag preservation and isolated native smoke test", () => {
  let fakeHome: string;
  let stateDir: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(path.join(tmpdir(), "enpin-setup-shared-"));
    stateDir = path.join(fakeHome, ".state");
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("supports shared: true and preserves user --shared / --daemon-endpoint flags across setup updates", () => {
    const fakeNative = path.join(fakeHome, process.platform === "win32" ? "enpin-mcp-win32-x64.exe" : "enpin-mcp-linux-x64");
    writeFileSync(fakeNative, "");
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });

    const first = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      nativeBinPath: fakeNative,
      shared: true,
      encoding: "GBK",
      skipSmokeTest: true,
    });
    expect(first.ok).toBe(true);
    const insp1 = inspectClients({ homeDir: fakeHome, skipCliProbe: true });
    expect(insp1.find((c) => c.id === "codex")?.entrypoint?.args).toEqual(["--client", "codex", "--shared", "--encoding", "GBK"]);
    expect(insp1.find((c) => c.id === "agy")?.entrypoint?.args).toEqual(["--client", "agy", "--shared", "--encoding", "GBK"]);

    // Subsequent setup without explicit `shared` preserves `--shared` instead of stripping it.
    const second = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      nativeBinPath: fakeNative,
      skipSmokeTest: true,
    });
    expect(second.ok).toBe(true);
    expect(second.results.every((r) => r.action === "unchanged")).toBe(true);
  });

  it.skipIf(!RUST_BIN || !existsSync(RUST_BIN))("verifyMcpSmoke stays isolated via --standalone even with ENPIN_SHARED_DAEMON=1", () => {
    vi.stubEnv("ENPIN_SHARED_DAEMON", "1");
    try {
      const smoke = verifyMcpSmoke(RUST_BIN!, null);
      expect(smoke.ok).toBe(true);
      expect(smoke.engine).toBe("rust-native");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
