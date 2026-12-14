import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { resolveNativeMcpBinary } from "../src/setup/adapters";

const rustBin = process.env.ENPIN_RUST_MCP_BIN || resolveNativeMcpBinary(path.resolve("."));
if (!rustBin && process.env.ENPIN_REQUIRE_RUST === "1") throw new Error("Missing required Rust MCP binary");
const describeDaemon = rustBin ? describe : describe.skip;

interface RpcClient {
  call(method: string, params?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

function connectSharedMcp(bin: string, cwd: string, endpoint: string, env: NodeJS.ProcessEnv = {}): RpcClient {
  const proc = spawn(bin, ["--shared", "--cwd", cwd], {
    env: { ...process.env, ...env, ENPIN_DAEMON_ENDPOINT: endpoint, ENPIN_DAEMON_IDLE_SECS: "60" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let nextId = 1;
  let buf = "";
  const pending = new Map<number, (msg: any) => void>();

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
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
        cb(msg);
      }
    }
  });

  return {
    call(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method} (id=${id})`));
        }, 15_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async close() {
      proc.stdin.end();
      const closedCleanly = await new Promise<boolean>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            proc.kill();
            resolve(false);
          }
        }, 3000);
        // Listen for `close` (not just `exit`) so any leaked stdout/stderr pipe handle inherited
        // by the detached daemon immediately fails the test.
        proc.once("close", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(true);
          }
        });
      });
      expect(closedCleanly).toBe(true);
    },
  };
}

describeDaemon("shared local Rust daemon (--daemon / --shared)", () => {
  let dir: string;
  let endpoint: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "pi-daemon-test-"));
    const tag = `enpin-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${tag}` : path.join(dir, `${tag}.sock`);
  });

  afterEach(() => {
    if (rustBin) {
      spawnSync(rustBin, ["--daemon-stop"], {
        env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("restores a verified GBK pre-image after the daemon exits and refuses intervening edits", async () => {
    mkdirSync(path.join(dir, ".enpin-recovery"), { mode: 0o700 });
    const target = path.join(dir, "recover.c");
    const before = iconv.encode("// 电机\r\nint v = 1;\r\n", "GBK");
    writeFileSync(target, before);
    const client = connectSharedMcp(rustBin!, dir, endpoint, { ENPIN_RECOVERY_ROOT: dir });
    try {
      await client.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "wal", version: "1" } });
      const edit = await client.call("tools/call", {
        name: "enpin_edit", arguments: { path: target, edits: [{ oldText: "v = 1", newText: "v = 2" }] },
      });
      expect(edit.result?.isError).not.toBe(true);
      const undone = await client.call("tools/call", { name: "enpin_fix", arguments: { action: "undo" } });
      expect(undone.result?.isError).not.toBe(true);
      expect(readFileSync(target).equals(before)).toBe(true);
    } finally {
      await client.close();
    }
    const run = (...args: string[]) => spawnSync(rustBin!, args, {
      env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint }, windowsHide: true, timeout: 5000, encoding: "utf8",
    });
    expect(run("--daemon-stop").status).toBe(0);
    const ids = JSON.parse(run("--recovery-wal-list", dir).stdout).ids;
    expect(ids).toHaveLength(2);
    const undoId = ids.find((id: string) =>
      JSON.parse(run("--recovery-wal-inspect", dir, id).stdout).record.op === "undo_restore");
    expect(undoId).toBeDefined();
    const editId = ids.find((id: string) => id !== undoId);
    const restoredUndo = run("--recovery-wal-restore", dir, undoId);
    expect(restoredUndo.status, restoredUndo.stderr).toBe(0);
    expect(JSON.parse(restoredUndo.stdout).record.committed).toBe(true);
    const info = JSON.parse(run("--recovery-wal-inspect", dir, editId).stdout);
    expect(info.state).toBe("recoverable");
    expect(info.record.committed).toBe(true);
    const after = readFileSync(target);
    expect(iconv.decode(after, "GBK")).toContain("v = 2");
    writeFileSync(target, "changed by another editor");
    expect(run("--recovery-wal-restore", dir, editId).status).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe("changed by another editor");
    writeFileSync(target, after);
    for (let i = 0; i < 2; i++) {
      const restored = run("--recovery-wal-restore", dir, editId);
      expect(restored.status, restored.stderr).toBe(0);
      expect(JSON.parse(restored.stdout).state).toBe("at_pre_image");
      expect(readFileSync(target).equals(before)).toBe(true);
    }
  });

  it("auto-spawns once, shares warm trigram index across 8 concurrent clients, isolates sessions, and stops cleanly", async () => {
    // Seed 60 GBK+CRLF files so search index sharing is observable.
    for (let i = 0; i < 60; i++) {
      const text = `// 模块${i} 电机速度\r\nint motor_${i} = ${i};\r\n`;
      writeFileSync(path.join(dir, `mod_${i}.c`), iconv.encode(text, "GBK"));
    }

    // Launch 8 concurrent shared clients racing to auto-spawn and attach to ONE daemon.
    const clients = Array.from({ length: 8 }, () => connectSharedMcp(rustBin!, dir, endpoint));
    try {
      const inits = await Promise.all(
        clients.map((c, idx) =>
          c.call("initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: `agent-${idx}`, version: "1.0" },
          }),
        ),
      );
      for (const r of inits) {
        expect(r.result?.serverInfo?.engine).toBe("rust-native");
      }

      // Check daemon status while all 8 clients are attached.
      const st = spawnSync(rustBin!, ["--daemon-status"], {
        env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(st.status).toBe(0);
      const statusJson = JSON.parse(st.stdout.trim());
      expect(statusJson.ok).toBe(true);
      expect(statusJson.activeClients).toBe(8);

      // A daemon started without a recovery vault must not silently bypass a later client's policy.
      const isolated = connectSharedMcp(rustBin!, dir, endpoint, { ENPIN_RECOVERY_ROOT: dir });
      try {
        const target = path.join(dir, "policy.c");
        writeFileSync(target, "before\n");
        await isolated.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "policy", version: "1" } });
        await isolated.call("tools/call", { name: "enpin_read", arguments: { path: target } });
        const refused = await isolated.call("tools/call", {
          name: "enpin_edit", arguments: { path: target, edits: [{ oldText: "before", newText: "after" }] },
        });
        expect(refused.result?.isError).toBe(true);
        expect(refused.result?.content?.[0]?.text).toContain("RECOVERY_REFUSED");
        expect(readFileSync(target, "utf8")).toBe("before\n");
        expect(statSync(target).nlink).toBe(1);
      } finally {
        await isolated.close();
      }

      // Client 0 warms the shared trigram index; Clients 1..7 should hit the shared warm index immediately!
      const g0 = await clients[0].call("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "电机速度", path: dir, filesOnly: true },
      });
      expect(g0.result?.isError).not.toBe(true);
      expect(g0.result?.structuredContent?.matchCount).toBe(60);

      const tWarm = performance.now();
      const parallelGreps = await Promise.all(
        clients.slice(1).map((c) =>
          c.call("tools/call", {
            name: "enpin_grep",
            arguments: { pattern: "电机速度", path: dir, filesOnly: true },
          }),
        ),
      );
      const warmElapsedMs = performance.now() - tWarm;
      for (const g of parallelGreps) {
        expect(g.result?.isError).not.toBe(true);
        expect(g.result?.structuredContent?.matchCount).toBe(60);
      }
      expect(warmElapsedMs).toBeLessThan(3000);

      // Session isolation: both Client 0 and Client 1 read mod_0.c, then Client 0 edits it.
      // Client 1's subsequent edit WITHOUT re-reading must fail with STALE_READ (isolated baselines!),
      // and Client 1's undo must NOT see or revert Client 0's edit (isolated undo journals!).
      const targetFile = path.join(dir, "mod_0.c");
      const r0 = await clients[0].call("tools/call", { name: "enpin_read", arguments: { path: targetFile } });
      const r1 = await clients[1].call("tools/call", { name: "enpin_read", arguments: { path: targetFile } });
      expect(r0.result?.structuredContent?.version).toBe(r1.result?.structuredContent?.version);

      const e0 = await clients[0].call("tools/call", {
        name: "enpin_edit",
        arguments: { path: targetFile, edits: [{ oldText: "motor_0 = 0;", newText: "motor_0 = 42;" }] },
      });
      expect(e0.result?.isError).not.toBe(true);
      expect(iconv.decode(readFileSync(targetFile), "GBK")).toContain("motor_0 = 42;");

      const e1Stale = await clients[1].call("tools/call", {
        name: "enpin_edit",
        arguments: { path: targetFile, edits: [{ oldText: "motor_0 = 42;", newText: "motor_0 = 99;" }] },
      });
      expect(e1Stale.result?.isError).toBe(true);
      expect(e1Stale.result?.content?.[0]?.text).toContain("STALE_READ");

      const u1Empty = await clients[1].call("tools/call", {
        name: "enpin_fix",
        arguments: { action: "undo" },
      });
      expect(u1Empty.result?.isError).toBe(true);
      expect(iconv.decode(readFileSync(targetFile), "GBK")).toContain("motor_0 = 42;");

      // Client 0 CAN undo its own edit cleanly, restoring original GBK+CRLF bytes.
      const u0 = await clients[0].call("tools/call", {
        name: "enpin_fix",
        arguments: { action: "undo" },
      });
      expect(u0.result?.isError).not.toBe(true);
      expect(iconv.decode(readFileSync(targetFile), "GBK")).toContain("motor_0 = 0;");

      // Every contender starts from the same version. Exactly one edit can commit.
      const snapshots = await Promise.all(clients.map(c => c.call("tools/call", {
        name: "enpin_read", arguments: { path: targetFile },
      })));
      const version = snapshots[0].result.structuredContent.version;
      expect(version).toMatch(/^[a-f0-9]{40}$/);
      for (const snapshot of snapshots) expect(snapshot.result.structuredContent.version).toBe(version);
      const original = readFileSync(targetFile);
      const writes = await Promise.all(clients.map((c, i) => c.call("tools/call", {
        name: "enpin_edit", arguments: { path: targetFile, expectedVersion: version,
          edits: [{ oldText: "motor_0 = 0;", newText: `motor_0 = ${100 + i};` }] },
      })));
      const winners = writes.flatMap((w, i) => w.result && !w.result.isError ? [i] : []);
      expect(winners).toHaveLength(1);
      for (const [i, reply] of writes.entries()) {
        if (i !== winners[0]) expect(reply.result?.content?.[0]?.text).toMatch(/STALE_(READ|VERSION|PLAN)/);
      }
      expect(iconv.decode(readFileSync(targetFile), "GBK")).toContain(`motor_0 = ${100 + winners[0]};`);
      const undoWinner = await clients[winners[0]].call("tools/call", { name: "enpin_fix", arguments: { action: "undo" } });
      expect(undoWinner.result?.isError).not.toBe(true);
      expect(readFileSync(targetFile).equals(original)).toBe(true);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }

    // Explicit stop terminates the daemon cleanly.
    const stop = spawnSync(rustBin!, ["--daemon-stop"], {
      env: { ...process.env, ENPIN_DAEMON_ENDPOINT: endpoint },
      encoding: "utf8",
      windowsHide: true,
    });
    expect(stop.status).toBe(0);
    expect(JSON.parse(stop.stdout.trim()).stopping).toBe(true);
  });
});
