// Contract and cross-backend parity tests for MCP initialize.instructions and tools/list schemas.
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_MCP_BIN =
  process.env.ENPIN_RUST_MCP_BIN ??
  path.join(REPO_ROOT, "rust", "target", "release", process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp");
const HAS_RUST = existsSync(RUST_MCP_BIN);

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (key === "description") continue;
      out[key] = stripDescriptions((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function queryRustHandshake(): Promise<{ instructions: string; tools: any[]; rawToolsListLine: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(RUST_MCP_BIN, ["--cwd", REPO_ROOT], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buf = "";
    let stderr = "";
    let initRes: any;
    let listRes: any;
    let rawToolsListLine = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Rust MCP handshake timed out. stderr=${stderr}`));
    }, 15_000);

    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) initRes = msg;
        if (msg.id === 2) {
          listRes = msg;
          rawToolsListLine = line;
        }
        if (initRes && listRes) {
          clearTimeout(timer);
          proc.kill();
          resolve({
            instructions: initRes.result.instructions,
            tools: listRes.result.tools,
            rawToolsListLine,
          });
        }
      }
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      if (!initRes || !listRes) {
        clearTimeout(timer);
        reject(new Error(`Rust MCP exited (${code}) before completing handshake. stderr=${stderr}`));
      }
    });

    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "schema-parity", version: "1.0" } },
      }) + "\n",
    );
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  });
}

describe("MCP schema description compression and cross-backend parity", () => {
  it("keeps compact descriptions, localized-read/grep guidance, and all safety/receipt contracts in Node", async () => {
    const { handleRequest } = createMcpDispatcher(REPO_ROOT);
    const init = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    });
    const list = await handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

    const instructions = (init?.result as { instructions: string }).instructions;
    const tools = (list?.result as { tools: any[] }).tools;

    expect(instructions).toContain("no .enpin.json needed");
    expect(instructions).toContain("read, write, edit, grep, patch, check, fix");
    expect(instructions).toContain("grep");
    expect(instructions).toContain("partial read");
    expect(instructions).toContain("expectedVersion");
    expect(instructions).not.toMatch(/\b(?:enpin|charset)_/);

    expect(tools.map((t) => t.name)).toEqual(["read", "write", "edit", "patch", "grep", "check", "fix"]);
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const tool of tools) {
      expect(tool.description).toBeTypeOf("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.description).not.toMatch(/\b(?:enpin|charset)_/);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    // Critical semantics, protections, receipts, and localized-read/grep nudges remain explicit.
    expect(byName.get("read").description).toMatch(/SHA-1.*readReceipt/);
    expect(byName.get("read").description).toMatch(/grep.*outline.*symbol.*#if.*1-based.*\[start,end\].*offset\/limit/);
    expect(byName.get("read").description).toContain("max 16 paths");

    expect(byName.get("write").description).toContain("absent");
    expect(byName.get("write").description).toContain("undoable");

    expect(byName.get("edit").description).toMatch(/one of edits, hashlines, patch, wholeFile/);
    expect(byName.get("edit").description).toMatch(/dryRun.*primary bytes/);
    expect(byName.get("edit").description).toMatch(/expectedPlanVersion.*40 lowercase hex SHA-1.*explicit expectedVersion/);
    expect(byName.get("edit").description).toMatch(/neither approves apply or checks ADS/);

    expect(byName.get("patch").description).toMatch(/per-file atomic.*batch undo/);

    expect(byName.get("grep").description).toMatch(/before read/);
    expect(byName.get("grep").description).toMatch(/patterns:.*pattern/);
    expect(byName.get("grep").description).toMatch(/page:.*\{\}.*nextCursor/);
    expect(byName.get("grep").description).toMatch(/bypassIndex:.*cold/);

    expect(byName.get("check").description).toMatch(/engine.*serverVersion/);

    expect(byName.get("fix").description).toMatch(/dryRun/);
    expect(byName.get("fix").description).toMatch(/auto_fix_eol.*per-file.*undoTarget/);
    expect(byName.get("fix").description).toMatch(/#id.*batch:id.*no bare number/);

    // Compact JSON budget stays tightly bounded.
    const totalBytes = Buffer.byteLength(JSON.stringify(MCP_TOOLS), "utf8");
    const alwaysLoadBytes = Buffer.byteLength(
      JSON.stringify(MCP_TOOLS.filter((t) => (t as { _meta?: Record<string, unknown> })._meta?.["antigravity/alwaysLoad"] === true)),
      "utf8",
    );
    expect(totalBytes).toBeLessThan(5500);
    expect(alwaysLoadBytes).toBeLessThan(3300);
  });

  it.runIf(HAS_RUST)(
    "matches Node and Rust exactly on instructions, all descriptions, and non-description schema structure",
    async () => {
      const { handleRequest } = createMcpDispatcher(REPO_ROOT);
      const nodeInit = await handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {} },
      });
      const nodeList = await handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

      const nodeInstructions = (nodeInit?.result as { instructions: string }).instructions;
      const nodeTools = (nodeList?.result as { tools: any[] }).tools;
      const rust = await queryRustHandshake();

      // Identical instructions and tool/property descriptions across both backends.
      expect(rust.instructions).toBe(nodeInstructions);
      expect(rust.tools.map((t) => t.name)).toEqual(nodeTools.map((t) => t.name));

      for (let i = 0; i < nodeTools.length; i++) {
        expect(rust.tools[i].description, nodeTools[i].name).toBe(nodeTools[i].description);
        const nodeProps = nodeTools[i].inputSchema?.properties ?? {};
        const rustProps = rust.tools[i].inputSchema?.properties ?? {};
        expect(Object.keys(rustProps).sort(), nodeTools[i].name).toEqual(Object.keys(nodeProps).sort());
        for (const propName of Object.keys(nodeProps)) {
          expect(rustProps[propName].description, `${nodeTools[i].name}.${propName}`).toBe(nodeProps[propName].description);
        }
      }

      // Stripping descriptions leaves identical schemas except the 3 pre-existing v0.3.1 metadata/constraint items:
      // Rust edit.inputSchema.properties.expectedPlanVersion.pattern and check/fix annotations.title.
      const nodeStripped = stripDescriptions(nodeTools) as any[];
      const rustStripped = stripDescriptions(rust.tools) as any[];

      expect(rustStripped[2].inputSchema.properties.expectedPlanVersion.pattern).toBe("^[0-9a-f]{40}$");
      expect(nodeStripped[5].annotations.title).toBe("Check Encoding & Health");
      expect(rustStripped[5].annotations.title).toBe("Check File or Workspace Encoding");
      expect(nodeStripped[6].annotations.title).toBe("Fix Encoding / EOL / Undo");
      expect(rustStripped[6].annotations.title).toBe("Fix Encoding / Line Endings / Undo");

      const rustNormalized = structuredClone(rustStripped);
      delete rustNormalized[2].inputSchema.properties.expectedPlanVersion.pattern;
      rustNormalized[5].annotations.title = nodeStripped[5].annotations.title;
      rustNormalized[6].annotations.title = nodeStripped[6].annotations.title;
      expect(rustNormalized).toEqual(nodeStripped);

      // Rust compact tools[] payload also stays within the compressed budget.
      expect(Buffer.byteLength(JSON.stringify(rust.tools), "utf8")).toBeLessThan(5500);
    },
  );
});
