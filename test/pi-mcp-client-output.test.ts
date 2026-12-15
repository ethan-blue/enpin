// Pi 1.10's official MCP client (`exposure: "direct"`) shows the model only the text blocks of a
// CallToolResult and cuts text over 20 KiB in the middle (`MCP_OUTPUT_MAX_BYTES` in
// `@earendil-works/pi-mcp`); `structuredContent` reaches only codemode scripts. A `--client pi`
// regular read therefore carries the exact version in text and keeps its response, pagination hint
// included, under Pi's limit. Batches, other views, other clients, and the Pi package's native
// bridge (`--client pi` + `clientInfo.name = "enpin-extension"`, which uses only those other views)
// keep their existing shapes. Both backends (Node `enpin-mcp` and the Rust binary) must agree.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Release gate: ENPIN_*_MCP_BIN point these at the backends inside the candidate npm package.
const NODE_MCP_BIN = process.env.ENPIN_NODE_MCP_BIN ?? path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");
const RUST_MCP_BIN = process.env.ENPIN_RUST_MCP_BIN ?? path.join(
  REPO_ROOT,
  "rust",
  "target",
  "release",
  process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp",
);
const HAS_RUST = existsSync(RUST_MCP_BIN);
// Pi's model-facing text limit for MCP results (`@earendil-works/pi-mcp` MCP_OUTPUT_MAX_BYTES).
const PI_OUTPUT_MAX_BYTES = 20 * 1024;
const MCP_BATCH_BUDGET = 50 * 1024;
const FOOTER_RE = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)\. Use offset=(\d+) or ranges=\[\[a,b\],\.\.\.\] to continue\.\]$/;
const HEADER_RE = /^((?:\[[^\]\n]+\]\n)?)\[expectedVersion=([0-9a-f]{40})\]\n/;

type TextBlock = { type: string; text?: string };
type PiLimit = (content: TextBlock[], saveOutput: undefined) => Promise<{ content: unknown[]; fullOutputPath?: string }>;
let piLimit: PiLimit | undefined;
try {
  // Hoisted beside @earendil-works/pi-coding-agent; the inline byte check below stays authoritative when absent.
  const specifier = "@earendil-works/pi-mcp";
  piLimit = (await import(specifier)).limitMcpContent as PiLimit;
} catch {
  piLimit = undefined;
}

/** Whether Pi's own `limitMcpContent` would middle-cut or rewrite this model-facing text. */
async function piWouldTruncate(text: string): Promise<boolean> {
  if (Buffer.byteLength(text, "utf8") > PI_OUTPUT_MAX_BYTES) return true;
  if (!piLimit) return false;
  const out = await piLimit([{ type: "text", text }], undefined);
  return out.fullOutputPath !== undefined || (out.content[0] as TextBlock).text !== text;
}

class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string) {
    this.proc = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Never touch real diagnostics, lock directories, journals, or auto-commit configuration.
      env: { ...process.env, ENPIN_DIAGNOSTICS: "0", ENPIN_LOCK_DIR: path.join(cwd, "locks"), ENPIN_AUTO_COMMIT: "0" },
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const waiter = this.waiters.get(msg.id);
        if (waiter) {
          this.waiters.delete(msg.id);
          waiter(msg);
        }
      }
    });
    this.proc.stderr.resume();
  }

  request(method: string, params?: Record<string, unknown>): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  async call(name: string, args: Record<string, unknown>): Promise<any> {
    return (await this.request("tools/call", { name, arguments: args })).result;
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

type Backend = { id: string; cmd: string; baseArgs: string[] };
const BACKENDS: Backend[] = [
  { id: "node", cmd: process.execPath, baseArgs: [NODE_MCP_BIN] },
  ...(HAS_RUST ? [{ id: "rust", cmd: RUST_MCP_BIN, baseArgs: [] as string[] }] : []),
];
const cases = BACKENDS.map((b) => [b.id, b] as [string, Backend]);
const sha1 = (bytes: Buffer) => createHash("sha1").update(bytes).digest("hex");

async function open(backend: Backend, dir: string, client?: string, clientName = "pi") {
  const client_ = new JsonRpcClient(backend.cmd, [...backend.baseArgs, "--cwd", dir, ...(client ? ["--client", client] : [])], dir);
  await client_.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: clientName, version: "1.10.0" } });
  return client_;
}

/** 1500 UTF-8 LF lines (~110 KiB): far above Pi's 20 KiB and above the 50 KiB MCP budget. */
function largeLines(): string[] {
  return Array.from({ length: 1500 }, (_, i) =>
    `line ${String(i + 1).padStart(4, "0")}: motor_speed = ${i}; // 电机参数 padding that keeps every page well formed`);
}

/** Follow the `[Showing lines ...]` hints until the file ends, checking every page on the way. */
async function readAllPages(client: JsonRpcClient, file: string, sha: string): Promise<string[]> {
  const collected: string[] = [];
  let offset: number | undefined = undefined;
  for (let page = 0; page < 100; page++) {
    const res = await client.call("read", { path: file, ...(offset === undefined ? {} : { offset }) });
    expect(res.isError).toBeUndefined();
    const text = res.content[0].text as string;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(PI_OUTPUT_MAX_BYTES);
    expect(await piWouldTruncate(text)).toBe(false);
    const head = HEADER_RE.exec(text);
    expect(head, "every page names the version it was read at").not.toBeNull();
    expect(head![2]).toBe(sha);
    expect(res.structuredContent.version).toBe(sha);
    expect(res.structuredContent.text).toBe(text);
    const footer = FOOTER_RE.exec(text);
    const body = text.slice(head![0].length, footer ? footer.index : text.length);
    const lines = body.split("\n");
    if (offset === undefined) expect(lines[0]).toBe(largeLines()[0]);
    collected.push(...lines);
    if (!footer) {
      expect(res.structuredContent.truncated).toBe(false);
      return collected;
    }
    expect(res.structuredContent.truncated).toBe(true);
    expect(Number(footer[1])).toBe(offset ?? 1);
    expect(Number(footer[2])).toBe((offset ?? 1) + lines.length - 1);
    expect(Number(footer[4])).toBe(Number(footer[2]) + 1);
    offset = Number(footer[4]);
  }
  throw new Error("pagination did not terminate");
}

it.each(cases)("$id: --client pi read shows the exact version in text and a Gate-3 edit accepts it", async (_, backend) => {
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-version-"));
  try {
    const file = path.join(dir, "motor.c");
    const raw = iconv.encode("// 电机\r\nint motor = 17;\r\n", "GBK");
    writeFileSync(file, raw);
    const sha = sha1(raw);
    const client = await open(backend, dir, "pi");
    try {
      const res = await client.call("read", { path: file });
      expect(res.isError).toBeUndefined();
      const text = res.content[0].text as string;
      // Visible first: an optional encoding badge line, then the version line, then the file.
      const head = HEADER_RE.exec(text);
      expect(head).not.toBeNull();
      expect(head![2]).toBe(sha);
      expect(text.slice(head![0].length)).toContain("int motor = 17;");
      // The structured protocol is unchanged.
      expect(res.structuredContent.version).toBe(sha);
      expect(res.structuredContent.readReceipt.version).toBe(sha);
      expect(res.structuredContent.text).toBe(text);
      expect(await piWouldTruncate(text)).toBe(false);
      // The version parsed from text drives the edit; the same version is stale afterwards.
      const edited = await client.call("edit", { path: file, expectedVersion: head![2], edits: [{ oldText: "motor = 17", newText: "motor = 29" }] });
      expect(edited.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(file), "GBK")).toBe("// 电机\r\nint motor = 29;\r\n");
      const stale = await client.call("edit", { path: file, expectedVersion: head![2], edits: [{ oldText: "motor = 29", newText: "motor = 31" }] });
      expect(stale.isError).toBe(true);
      // Gate 3 is untouched. Only the label differs between backends (baseline vs on-disk mismatch)
      // and where `code` sits in the envelope; the refusal itself and the untouched bytes are the contract.
      expect(stale.content[0].text).toMatch(/^\[STALE_(?:VERSION|READ); not_applied\]/);
      expect(stale.structuredContent.code ?? stale.structuredContent.error?.code).toMatch(/^STALE_(?:VERSION|READ)$/);
      expect(stale.structuredContent.applied).toBe(false);
      expect(iconv.decode(readFileSync(file), "GBK")).toBe("// 电机\r\nint motor = 29;\r\n");
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(cases)("$id: --client pi keeps a large regular read under Pi's limit and pages without losing a line", async (_, backend) => {
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-large-"));
  try {
    const file = path.join(dir, "large.txt");
    const lines = largeLines();
    const raw = Buffer.from(lines.join("\n") + "\n", "utf8");
    writeFileSync(file, raw);
    const sha = sha1(raw);
    const client = await open(backend, dir, "pi");
    try {
      const first = await client.call("read", { path: file });
      const text = first.content[0].text as string;
      // Below Pi's limit: no middle cut by the host, and the existing pagination hint is kept.
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(PI_OUTPUT_MAX_BYTES);
      expect(await piWouldTruncate(text)).toBe(false);
      expect(HEADER_RE.exec(text)![2]).toBe(sha);
      expect(text).toMatch(FOOTER_RE);
      expect(first.structuredContent.truncated).toBe(true);
      // Every line comes back exactly once across the hinted pages.
      expect(await readAllPages(client, file, sha)).toEqual(lines);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it.each(cases)("$id: other clients keep the 50 KiB budget and version-less text", async (_, backend) => {
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-other-"));
  try {
    const file = path.join(dir, "large.txt");
    writeFileSync(file, largeLines().join("\n") + "\n");
    const sha = sha1(readFileSync(file));
    for (const clientArg of ["codex", "claude", undefined]) {
      const client = await open(backend, dir, clientArg, "codex");
      try {
        const res = await client.call("read", { path: file });
        const text = res.content[0].text as string;
        expect(text).not.toContain("[expectedVersion=");
        expect(text).not.toMatch(HEADER_RE);
        // Unchanged 50 KiB-class budget: above Pi's limit (Pi would middle-cut it) and within the MCP ceiling.
        expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(PI_OUTPUT_MAX_BYTES);
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MCP_BATCH_BUDGET);
        expect(text).toMatch(FOOTER_RE);
        expect(res.structuredContent.version).toBe(sha);
        expect(res.structuredContent.text).toBe(text);
      } finally {
        await client.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it("node: the official Pi handshake alone (clientInfo.name = \"pi\") selects pi mode", async () => {
  const backend = BACKENDS[0];
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-handshake-"));
  try {
    const file = path.join(dir, "large.txt");
    writeFileSync(file, largeLines().join("\n") + "\n");
    const sha = sha1(readFileSync(file));
    // Pi's own MCP client names itself "pi" in `initialize`; the Rust binary reads only `--client`.
    const pi = await open(backend, dir, undefined, "pi");
    try {
      const res = await pi.call("read", { path: file });
      expect(HEADER_RE.exec(res.content[0].text)![2]).toBe(sha);
      expect(Buffer.byteLength(res.content[0].text, "utf8")).toBeLessThanOrEqual(PI_OUTPUT_MAX_BYTES);
    } finally {
      await pi.close();
    }
    // Any other handshake stays generic.
    const other = await open(backend, dir, undefined, "enpin-extension");
    try {
      const res = await other.call("read", { path: file });
      expect(res.content[0].text).not.toMatch(HEADER_RE);
      expect(Buffer.byteLength(res.content[0].text, "utf8")).toBeGreaterThan(PI_OUTPUT_MAX_BYTES);
    } finally {
      await other.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(cases)("$id: --client pi batch reads keep the shared 50 KiB budget and section shape", async (_, backend) => {
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-batch-"));
  try {
    const small = path.join(dir, "a.txt");
    const big = path.join(dir, "big.txt");
    writeFileSync(small, "first\nsecond\n");
    writeFileSync(big, largeLines().join("\n") + "\n");
    const smallSha = sha1(readFileSync(small));
    const bigSha = sha1(readFileSync(big));
    const client = await open(backend, dir, "pi");
    try {
      const res = await client.call("read", { paths: ["a.txt", "big.txt"] });
      expect(res.isError).toBeUndefined();
      const text = res.content[0].text as string;
      // Batch semantics are untouched: 50 KiB shared budget, `=== path ===` sections, per-file
      // pagination inside that budget. Only the per-section version line is new.
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MCP_BATCH_BUDGET);
      expect(text).toContain("=== a.txt ===\n");
      expect(text).toContain("=== big.txt ===\n");
      const smallSection = text.slice(text.indexOf("=== a.txt ==="));
      expect(HEADER_RE.exec(smallSection.slice("=== a.txt ===\n".length))![2]).toBe(smallSha);
      const bigSection = text.slice(text.indexOf("=== big.txt ==="));
      expect(HEADER_RE.exec(bigSection.slice("=== big.txt ===\n".length))![2]).toBe(bigSha);
      expect(FOOTER_RE.test(bigSection)).toBe(true);
      expect(res.structuredContent.files).toHaveLength(2);
      expect(res.structuredContent.readReceipts.map((r: { version: string }) => r.version).sort()).toEqual([smallSha, bigSha].sort());
      expect(res.structuredContent.truncated).toBe(true);
      expect(res.structuredContent.errors).toBe(0);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(cases)("$id: --client pi leaves outline, symbol, and ranges views byte-identical (Pi package bridge)", async (_, backend) => {
  const dir = mkdtempSync(path.join(tmpdir(), "enpin-pi-bridge-"));
  try {
    const file = path.join(dir, "servo.c");
    const c = [
      "// 伺服控制",
      "#include <stdint.h>",
      "static int motor_calc(int value) {",
      "  return value * 2;",
      "}",
      "",
      ...largeLines().slice(0, 400),
      "",
    ].join("\n");
    writeFileSync(file, c);
    // The Pi package's native bridge spawns `enpin-mcp --client pi` and sends this handshake; it
    // uses only these views and its own edit tool refuses expectedVersion.
    const bridge = await open(backend, dir, "pi", "enpin-extension");
    const generic = await open(backend, dir, undefined, "enpin-extension");
    try {
      for (const args of [
        { path: file, outline: true },
        { path: file, ranges: [[3, 5]] },
        { path: file, symbol: "motor_calc" },
      ]) {
        const a = await bridge.call("read", args);
        const b = await generic.call("read", args);
        expect(a.isError).toBeUndefined();
        expect(a.content[0].text).toBe(b.content[0].text);
        expect(a.content[0].text).not.toMatch(HEADER_RE);
        expect(a.structuredContent.version).toBe(b.structuredContent.version);
      }
    } finally {
      await bridge.close();
      await generic.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
