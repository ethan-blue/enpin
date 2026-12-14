// Independent multi-OS-process MCP concurrency, Windows complex path, typed fault envelope,
// AGY selective alwaysLoad metadata, and zero-noise diagnostics verification.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { IncidentRecorder } from "../src/diagnostics/incidents";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";
import { clearConfigCache, setRuntimeDefaults } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearJournal } from "../src/journal";
import { clearReadBaselines } from "../src/operations";

const MCP_BIN = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");
const gbk = (s: string) => iconv.encode(s, "GBK");

class LiveMcpClient {
  readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cwd: string, env: NodeJS.ProcessEnv = process.env) {
    this.proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd, "--client", "agy"], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      for (;;) {
        const nl = this.buf.indexOf("\n");
        if (nl === -1) break;
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) {
          this.waiters.delete(msg.id);
          w(msg);
        }
      }
    });
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`Timeout waiting for MCP response ${method} (#${id})`));
      }, 10000);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("close", () => resolve());
      setTimeout(() => { this.proc.kill(); resolve(); }, 3000);
    });
  }
}

let dir: string;
let diagDir: string;

beforeEach(() => {
  clearConfigCache();
  setRuntimeDefaults(null);
  clearClassifyCache();
  clearJournal();
  clearReadBaselines();
  dir = mkdtempSync(path.join(tmpdir(), "charset-multiproc-"));
  diagDir = path.join(dir, ".diag-state");
});

afterEach(() => {
  setRuntimeDefaults(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("Cross-process MCP concurrency, Windows complex paths, and typed fault contract", () => {
  it("prevents silent overwrites across TWO independent OS enpin-mcp processes via expectedVersion and supports complex Chinese/space/bracket paths", async () => {
    const subDir = path.join(dir, "项目 电机 (测试) [1]");
    mkdirSync(subDir, { recursive: true });
    const relFile = path.join("项目 电机 (测试) [1]", "驱动 主控.c");
    const absFile = path.join(dir, relFile);
    writeFileSync(absFile, gbk("// 嵌入式电机控制初始化\r\nint rpm = 100;\r\n"));

    const env = { ...process.env, ENPIN_DIAGNOSTICS_DIR: diagDir };
    const procA = new LiveMcpClient(dir, env);
    const procB = new LiveMcpClient(dir, env);
    try {
      await procA.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex", version: "1.0" } });
      await procB.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "antigravity", version: "1.0" } });

      // Both independent OS processes read version V1.
      const readA = await procA.call("tools/call", { name: "enpin_read", arguments: { path: relFile } });
      const readB = await procB.call("tools/call", { name: "enpin_read", arguments: { path: relFile } });
      const v1 = readA.result.structuredContent.version;
      expect(v1).toBe(readB.result.structuredContent.version);
      expect(readA.result.content[0].text).toContain("嵌入式电机控制初始化");

      // Process B edits with expectedVersion=v1 -> succeeds, moves file to V2.
      const editB = await procB.call("tools/call", {
        name: "enpin_edit",
        arguments: { path: relFile, expectedVersion: v1, edits: [{ oldText: "int rpm = 100;", newText: "int rpm = 250;" }] },
      });
      expect(editB.result.isError).toBeUndefined();
      expect(editB.result.structuredContent.applied).toBe(true);
      expect(editB.result.structuredContent.verified).toBe(true);
      expect(editB.result.structuredContent.encoding).toBe("GBK");
      expect(editB.result.structuredContent.eol).toBe("CRLF");

      // Process A attempts stale write with expectedVersion=v1 -> typed STALE_VERSION rejection, zero overwrite!
      const staleWriteA = await procA.call("tools/call", {
        name: "enpin_write",
        arguments: { path: relFile, expectedVersion: v1, content: "// 过期写入\nint rpm = 999;\n" },
      });
      expect(staleWriteA.result.isError).toBe(true);
      expect(staleWriteA.result.structuredContent).toMatchObject({
        status: "failed",
        error: { code: "STALE_VERSION", category: "conflict", phase: "validate", retryable: true },
        applied: false,
        verified: false,
        committed: false,
        outcome: "not_applied",
      });

      // Process A attempts stale edit with expectedVersion=v1 -> typed STALE_VERSION rejection!
      const staleEditA = await procA.call("tools/call", {
        name: "enpin_edit",
        arguments: { path: relFile, expectedVersion: v1, edits: [{ oldText: "int rpm = 100;", newText: "int rpm = 300;" }] },
      });
      expect(staleEditA.result.isError).toBe(true);
      expect(staleEditA.result.structuredContent.error.code).toBe("STALE_VERSION");
      expect(staleEditA.result.structuredContent.outcome).toBe("not_applied");

      // Process B's exact GBK+CRLF bytes remain untouched on disk!
      expect(readFileSync(absFile).equals(gbk("// 嵌入式电机控制初始化\r\nint rpm = 250;\r\n"))).toBe(true);
    } finally {
      await Promise.all([procA.close(), procB.close()]);
    }

    // Expected operational conflicts MUST NOT create diagnostic incident records!
    const rec = new IncidentRecorder({ root: diagDir });
    expect(await rec.list()).toHaveLength(0);
  });

  it("emits canonical typed McpErrorEnvelope on every rejection without polluting local diagnostics, and marks only 3 core tools alwaysLoad for AGY", async () => {
    const rec = new IncidentRecorder({ root: diagDir, runtime: { client: "agy", packageVersion: "0.1.8" } });
    const { handleRequest } = createMcpDispatcher(dir, undefined, { client: "agy", recorder: rec });

    // 1. Unmappable GBK character -> typed UNMAPPABLE, outcome=not_applied, NOT recorded as a bug.
    const f = path.join(dir, "gbk.c");
    writeFileSync(f, gbk("// 中文电机控制示例文件\r\nint x = 1;\r\n"));
    const unmap = await handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "enpin_write", arguments: { path: "gbk.c", content: "// 中文\n// rocket 🚀\n" } },
    });
    expect((unmap?.result as any).isError).toBe(true);
    expect((unmap?.result as any).structuredContent).toMatchObject({
      status: "failed",
      error: { code: "UNMAPPABLE", category: "policy", phase: "encode", retryable: false },
      applied: false,
      verified: false,
      committed: false,
      outcome: "not_applied",
    });

    // 2. Mixed EOL -> typed MIXED_EOL, outcome=not_applied.
    writeFileSync(path.join(dir, "mixed.c"), gbk("// 第一行\r\n// 第二行\n"));
    const mixed = await handleRequest({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "enpin_write", arguments: { path: "mixed.c", content: "// 改写\n" } },
    });
    expect((mixed?.result as any).structuredContent).toMatchObject({
      status: "failed",
      error: { code: "MIXED_EOL", category: "policy", phase: "validate", retryable: false },
      outcome: "not_applied",
    });

    // 3. Binary file on read -> typed BINARY_FILE.
    writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const bin = await handleRequest({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "enpin_read", arguments: { path: "bin.dat" } },
    });
    expect((bin?.result as any).structuredContent.error.code).toBe("BINARY_FILE");

    // Zero expected rejections recorded as incidents.
    await rec.flush();
    expect(await rec.list()).toHaveLength(0);

    // 4. AGY selective alwaysLoad metadata is ONLY on the 3 core tools (read, edit, grep).
    const alwaysLoaded = MCP_TOOLS.filter((t) => (t as { _meta?: Record<string, unknown> })._meta?.["antigravity/alwaysLoad"] === true).map((t) => t.name);
    expect(alwaysLoaded).toEqual(["enpin_read", "enpin_edit", "enpin_grep"]);
  });
});
