// MCP stdio protocol hardening tests:
// - queued notifications/cancelled aborts queued writes before disk mutation (initialize never cancelled)
// - duplicate active request ID rejected (-32600) without clobbering original cancellation ownership
// - initialize and tools/call notifications are fire-and-forget (no reply, no tool side effect); `id: null` is a request
// - batch member admission limit (>64 write members rejected boundedly with 0 disk writes; >64 notifications get 0 replies)
// - expected rejections return structured not_applied envelopes and record 0 incidents
// - tools/list destructiveHint accuracy for mutating vs read-only tools
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";

const MCP_BIN = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");

class RawMcpHarness {
  readonly proc;
  readonly messages: any[] = [];
  private waiters: Array<() => void> = [];
  private buf = "";
  stderr = "";

  constructor(cwd: string, envExtra: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd], {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line) {
          this.messages.push(JSON.parse(line));
          const pending = this.waiters;
          this.waiters = [];
          for (const w of pending) w();
        }
      }
    });
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  sendRaw(payload: unknown): void {
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  async waitForId(id: string | number, timeoutMs = 10_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.messages.find((m) => m.id === id);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for id=${String(id)}; received=${JSON.stringify(this.messages)} stderr=${this.stderr}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 100);
        this.waiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      setTimeout(() => { this.proc.kill(); resolve(); }, 3000);
    });
  }
}

describe("MCP cancellation, admission control, duplicate IDs, tool annotations, and zero-noise incidents", () => {
  let dir: string;
  let diagDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-mcp-review-"));
    diagDir = path.join(dir, ".diag");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("exposes destructiveHint=true on mutating tools and destructiveHint=false on read-only tools", async () => {
    const h = new RawMcpHarness(dir, { ENPIN_DIAGNOSTICS_DIR: diagDir });
    try {
      h.sendRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
      h.sendRaw({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const list = await h.waitForId(2);
      const tools: any[] = list.result.tools;
      expect(tools.map((t) => t.name)).toEqual(["read", "write", "edit", "patch", "grep", "check", "fix"]);
      const byName = new Map(tools.map((t) => [t.name, t]));

      for (const ro of ["read", "grep", "check"]) {
        expect(byName.get(ro)?.annotations?.readOnlyHint, ro).toBe(true);
        expect(byName.get(ro)?.annotations?.destructiveHint, ro).toBe(false);
      }
      for (const mut of ["write", "edit", "patch", "fix"]) {
        expect(byName.get(mut)?.annotations?.readOnlyHint, mut).toBe(false);
        expect(byName.get(mut)?.annotations?.destructiveHint, mut).toBe(true);
      }
    } finally {
      await h.close();
    }
  });

  it("treats initialize and tools/call notifications as fire-and-forget: zero replies and zero side effects", async () => {
    const h = new RawMcpHarness(dir, { ENPIN_DIAGNOSTICS_DIR: diagDir });
    try {
      h.sendRaw({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex" } } });
      h.sendRaw({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "write", arguments: { path: "notif-must-not-exist.txt", content: "nope\n" } },
      });
      h.sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
      // A request with `id: null` is NOT a notification: it executes and is answered with `id: null`.
      h.sendRaw({
        jsonrpc: "2.0",
        id: null,
        method: "tools/call",
        params: { name: "write", arguments: { path: "null-id-write.txt", content: "allowed\n" } },
      });
      h.sendRaw({ jsonrpc: "2.0", id: 1, method: "ping" });
      const pong = await h.waitForId(1);
      expect(pong.result).toEqual({});

      // Only the ping and the `id: null` write were answered; the three notifications produced nothing.
      expect(h.messages.filter((m) => m.id === undefined)).toHaveLength(0);
      expect(h.messages.filter((m) => m.id === null)).toHaveLength(1);
      expect(h.messages).toHaveLength(2);
      expect(existsSync(path.join(dir, "notif-must-not-exist.txt"))).toBe(false);
      expect(readFileSync(path.join(dir, "null-id-write.txt"), "utf8")).toBe("allowed\n");
    } finally {
      await h.close();
    }
  });

  it("cancels a queued write before touching disk, never cancels initialize, and rejects duplicate active IDs without breaking cancellation", async () => {
    const slowFile = path.join(dir, "slow.c");
    writeFileSync(slowFile, iconv.encode("// 慢写入\r\nint x = 1;\r\n", "GBK"));

    const h = new RawMcpHarness(dir, {
      ENPIN_DIAGNOSTICS_DIR: diagDir,
      ENPIN_TEST_PAUSE_BEFORE_RENAME_MS: "250",
    });
    try {
      // initialize + immediate cancel for initialize -> initialize still succeeds cleanly!
      h.sendRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
      h.sendRaw({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "ignore init cancel" } });
      const init = await h.waitForId(1);
      expect(init.result?.serverInfo?.name).toBe("enpin-mcp");

      // Send write #10 (paused 250ms in flight), then queued write #11, duplicate #11, and cancel #11.
      h.sendRaw({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "enpin_edit", arguments: { path: "slow.c", edits: [{ oldText: "int x = 1;", newText: "int x = 2;" }] } },
      });
      h.sendRaw({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "enpin_write", arguments: { path: "must-not-exist.c", content: "int nope = 1;\n" } },
      });
      // Duplicate active request ID 11 must be rejected as -32600 without overwriting cancellation ownership.
      h.sendRaw({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "enpin_write", arguments: { path: "dup-must-not-exist.c", content: "int dup = 1;\n" } },
      });
      // Cancel original queued request #11 while #10 is still executing.
      h.sendRaw({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 11, reason: "user aborted queued write" },
      });

      const r10 = await h.waitForId(10);
      expect(r10.result?.isError).toBeUndefined();

      // Wait for all responses with id=11 (duplicate error + cancelled result).
      const deadline = Date.now() + 5000;
      while (h.messages.filter((m) => m.id === 11).length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const id11Msgs = h.messages.filter((m) => m.id === 11);
      expect(id11Msgs.some((m) => m.error?.code === -32600)).toBe(true);
      expect(id11Msgs.some((m) => m.result?.structuredContent?.error?.code === "CANCELLED" && m.result?.structuredContent?.outcome === "not_applied")).toBe(true);
      expect(existsSync(path.join(dir, "must-not-exist.c"))).toBe(false);
      expect(existsSync(path.join(dir, "dup-must-not-exist.c"))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("rejects >64-member write batches boundedly with 0 created files and sends 0 responses for >64 notifications", async () => {
    const h = new RawMcpHarness(dir, { ENPIN_DIAGNOSTICS_DIR: diagDir });
    try {
      h.sendRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
      await h.waitForId(1);

      // 65-member write batch exceeds MAX_PENDING_REQUESTS (64) -> single bounded error, 0 files created.
      const bigBatch = Array.from({ length: 65 }, (_, i) => ({
        jsonrpc: "2.0",
        id: 100 + i,
        method: "tools/call",
        params: { name: "enpin_write", arguments: { path: `batch-${i}.txt`, content: `item ${i}\n` } },
      }));
      h.sendRaw(bigBatch);

      // Follow with a valid ping so we know the server processed the batch and stayed healthy.
      h.sendRaw({ jsonrpc: "2.0", id: 999, method: "ping" });
      const pong = await h.waitForId(999);
      expect(pong.result).toEqual({});

      const batchErr = h.messages.find((m) => m.error?.code === -32000);
      expect(batchErr).toBeDefined();
      for (let i = 0; i < 65; i++) {
        expect(existsSync(path.join(dir, `batch-${i}.txt`))).toBe(false);
      }

      // 65-member notification-only batch must produce ZERO error responses.
      const countBefore = h.messages.length;
      const notifBatch = Array.from({ length: 65 }, () => ({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }));
      h.sendRaw(notifBatch);
      h.sendRaw({ jsonrpc: "2.0", id: 1000, method: "ping" });
      await h.waitForId(1000);
      const added = h.messages.slice(countBefore);
      expect(added).toHaveLength(1);
      expect(added[0].id).toBe(1000);
    } finally {
      await h.close();
    }
  });

  it("returns structured not_applied envelopes for expected rejections without recording false internal incidents", async () => {
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error" }));
    writeFileSync(path.join(dir, "mixed.c"), Buffer.from("line1\r\nline2\n", "utf8"));
    writeFileSync(path.join(dir, "ok.c"), iconv.encode("// 正常\r\nint a = 1;\r\n", "GBK"));

    const h = new RawMcpHarness(dir, { ENPIN_DIAGNOSTICS_DIR: diagDir });
    try {
      h.sendRaw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
      await h.waitForId(1);

      // 1. Unsupported target encoding in enpin_fix(convert)
      h.sendRaw({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "enpin_fix", arguments: { action: "convert", path: "ok.c", to: "NOT_A_REAL_ENCODING" } } });
      const r2 = await h.waitForId(2);
      expect(r2.result?.isError).toBe(true);
      expect(r2.result?.structuredContent?.outcome).toBe("not_applied");

      // 2. Unmappable character in GBK write
      h.sendRaw({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "enpin_write", arguments: { path: "ok.c", content: "// 不可编码 🚀\r\n" } } });
      const r3 = await h.waitForId(3);
      expect(r3.result?.isError).toBe(true);
      expect(r3.result?.structuredContent?.error?.code).toBe("UNMAPPABLE");
      expect(r3.result?.structuredContent?.outcome).toBe("not_applied");

      // 3. Mixed EOL edit rejection (UNSUPPORTED_FILE) & convert rejection (MIXED_EOL)
      h.sendRaw({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "enpin_edit", arguments: { path: "mixed.c", edits: [{ oldText: "line1", newText: "line1b" }] } } });
      const r4 = await h.waitForId(4);
      expect(r4.result?.isError).toBe(true);
      expect(r4.result?.structuredContent?.error?.code).toBe("UNSUPPORTED_FILE");
      expect(r4.result?.structuredContent?.outcome).toBe("not_applied");

      h.sendRaw({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "enpin_fix", arguments: { action: "convert", path: "mixed.c", to: "GBK" } } });
      const r5 = await h.waitForId(5);
      expect(r5.result?.isError).toBe(true);
      expect(r5.result?.structuredContent?.error?.code).toBe("MIXED_EOL");
      expect(r5.result?.structuredContent?.outcome).toBe("not_applied");

      // Zero internal incidents should have been persisted for expected user/domain rejections.
      const incidentsPath = path.join(diagDir, "incidents.json");
      if (existsSync(incidentsPath)) {
        const data = JSON.parse(readFileSync(incidentsPath, "utf8"));
        expect(data.records ?? []).toHaveLength(0);
      }
    } finally {
      await h.close();
    }
  });
});
