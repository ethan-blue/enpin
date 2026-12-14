// Differential & cross-process interoperability tests between Node `enpin-mcp` and
// native Rust `enpin-mcp.exe` (automatically skips cleanly when Rust binary is not built).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { lineHash } from "../src/edit/hashline";
import { inspectClients, runSetup, verifyMcpSmoke } from "../src/setup/adapters";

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

class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string, extraEnv?: Record<string, string>) {
    this.proc = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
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

  request(method: string, params?: Record<string, unknown>, explicitId?: number): Promise<any> {
    const id = explicitId ?? this.nextId++;
    if (explicitId !== undefined && explicitId >= this.nextId) {
      this.nextId = explicitId + 1;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }

  sendRaw(obj: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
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

const REQUIRE_RUST = process.env.ENPIN_REQUIRE_RUST === "1";
const HAS_RUST = existsSync(RUST_MCP_BIN);

it.runIf(HAS_RUST)("exposes the raw byte digest in Antigravity text and structured reads", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-version-"));
  try {
    const file = path.join(dir, "motor.c");
    const raw = iconv.encode("// 电机\r\nint motor = 17;\r\n", "GBK");
    writeFileSync(file, raw);
    const sha = createHash("sha1").update(raw).digest("hex");
    for (const [cmd, ...args] of [[process.execPath, NODE_MCP_BIN], [RUST_MCP_BIN]]) {
      const client = new JsonRpcClient(cmd, [...args, "--client", "agy"], dir);
      try {
        await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
        const { result } = await client.request("tools/call", { name: "enpin_read", arguments: { path: file } });
        expect(result.content[0].text).toContain(`[expectedVersion=${sha}]`);
        expect(result.structuredContent.version).toBe(sha);
        expect(readFileSync(file)).toEqual(raw);
      } finally {
        await client.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
it.runIf(HAS_RUST)("undo path selects the requested file even when another file was edited last", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "undo-alias-"));
  try {
    for (const [cmd, ...args] of [[process.execPath, NODE_MCP_BIN], [RUST_MCP_BIN]]) {
      const client = new JsonRpcClient(cmd, args, dir);
      const call = async (name: string, input: Record<string, unknown>) =>
        (await client.request("tools/call", { name, arguments: input })).result;
      try {
        await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
        for (const name of ["first.c", "second.c"]) {
          const file = path.join(dir, name);
          writeFileSync(file, "int x = 1;\n");
          const read = await call("enpin_read", { path: file });
          const edit = await call("enpin_edit", { path: file, expectedVersion: read.structuredContent.version,
            edits: [{ oldText: "x = 1", newText: "x = 2" }] });
          expect(edit.isError).not.toBe(true);
        }
        const undo = await call("enpin_fix", { action: "undo", path: path.join(dir, "first.c") });
        expect(undo.isError).not.toBe(true);
        expect(readFileSync(path.join(dir, "first.c"), "utf8")).toBe("int x = 1;\n");
        expect(readFileSync(path.join(dir, "second.c"), "utf8")).toBe("int x = 2;\n");
      } finally {
        await client.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

if (REQUIRE_RUST && !HAS_RUST) {
  throw new Error(`ENPIN_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);
}
const describeRust = HAS_RUST ? describe : describe.skip;

describeRust("Rust native enpin-mcp differential parity & Node<->Rust lock interop", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "enpin-rust-diff-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== "win32")("preserves named streams, batch prefixes and refused undo tickets", async () => {
    for (const [cmd, args] of [[process.execPath, [NODE_MCP_BIN]], [RUST_MCP_BIN, []]] as const) {
      const client = new JsonRpcClient(cmd, [...args, "--cwd", dir], dir);
      const call = async (name: string, input: object) =>
        (await client.request("tools/call", { name, arguments: input })).result;
      try {
        await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
        for (const encoding of ["GBK", "UTF-8"]) {
          const eol = encoding === "GBK" ? "\r\n" : "\n";
          const body = "// 驱动测试" + eol + "int x = 1;" + eol;
          const raw = iconv.encode(body, encoding);
          writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding, writeEncoding: encoding, newFileLineEnding: eol === "\n" ? "LF" : "CRLF" }));
          for (const count of [2, 31, 32, 62]) {
            const name = `${encoding}-${count}.c`;
            const file = path.join(dir, name);
            writeFileSync(file, raw);
            const identity = statSync(file, { bigint: true }).ino;
            const streams = Array.from({ length: count }, (_, i) => [file + ":extra" + i, i ? "data-" + i : ""] as const);
            for (const [stream, data] of streams) writeFileSync(stream, data);
            const edit = await call("enpin_edit", { path: name, edits: [{ oldText: "x = 1", newText: "x = 2" }] });
            expect(edit.isError).toBe(true);
            expect(edit.structuredContent.applied).toBe(false);
            const patch = ["*** Begin Patch", "*** Add File: prefix.c", "+prefix", "*** Update File: " + name,
              "@@", "-int x = 1;", "+int x = 2;", "*** End Patch"].join("\n");
            expect((await call("enpin_apply_patch", { patch })).isError).toBe(true);
            expect(existsSync(path.join(dir, "prefix.c"))).toBe(false);
            expect(statSync(file, { bigint: true }).ino).toBe(identity);
            expect(readFileSync(file)).toEqual(raw);
            for (const [stream, data] of streams) expect(readFileSync(stream, "utf8")).toBe(data);
          }
          const file = path.join(dir, "created.c");
          const created = await call("enpin_write", { path: file, content: body, expectedVersion: "absent" });
          expect(created.isError).not.toBe(true);
          const target = "#" + created.structuredContent.undoId;
          writeFileSync(file + ":late", "attached");
          for (const dryRun of [true, false]) {
            expect((await call("enpin_fix", { action: "undo", target, dryRun })).isError).toBe(true);
            expect(readFileSync(file + ":late", "utf8")).toBe("attached");
            expect(readFileSync(file)).toEqual(raw);
          }
          unlinkSync(file + ":late");
          expect((await call("enpin_fix", { action: "undo", target })).isError).not.toBe(true);
          expect(existsSync(file)).toBe(false);
        }
      } finally {
        await client.close();
      }
    }
  }, 30_000);

  it("reports responding MCP identity from both read-only status scopes without changing the file version", async () => {
    const file = path.join(dir, "motor.c");
    const original = iconv.encode("// 电机校准 RCV-1843\r\nint limit = 123;\r\n", "GBK");
    writeFileSync(file, original);
    const fileVersion = createHash("sha1").update(original).digest("hex");
    const backends = [
      { engine: "node", command: process.execPath, args: [NODE_MCP_BIN, "--cwd", dir] },
      { engine: "rust-native", command: RUST_MCP_BIN, args: ["--cwd", dir] },
    ];

    for (const { engine, command, args } of backends) {
      const client = new JsonRpcClient(command, args, dir);
      try {
        const init = await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
        const version = init.result.serverInfo.version;
        expect(version).toMatch(/^\d+\.\d+\.\d+/);
        for (const scope of [{ path: "motor.c" }, {}]) {
          const { result } = await client.request("tools/call", { name: "enpin_check", arguments: scope });
          expect(result.isError).not.toBe(true);
          expect(result.structuredContent).toMatchObject({ engine, serverVersion: version });
        }
        const { result } = await client.request("tools/call", {
          name: "enpin_read",
          arguments: { path: "motor.c", limit: 2 },
        });
        expect(result.structuredContent.version).toBe(fileVersion);
        expect(result.structuredContent.readReceipt.version).toBe(fileVersion);
        expect(result.structuredContent.text).toContain("电机校准 RCV-1843");
        expect(result.structuredContent).not.toHaveProperty("serverVersion");
        expect(readFileSync(file)).toEqual(original);
      } finally {
        await client.close();
      }
    }
  });

  it.each(["UTF-8", "GBK"])("reports checked %s no-op edits as unchanged without writing or journaling", async (encoding) => {
    const name = "motor.c";
    const file = path.join(dir, name);
    const initial = "// 电机\r\nint rpm = 4;\r\n";
    const changed = initial.replace("rpm = 4;", "rpm = 5;");
    const bytes = iconv.encode(initial, encoding);
    writeFileSync(file, bytes);
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
      sourceEncoding: encoding, overrides: [{ pattern: "*.c", encoding, force: true }],
    }));
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    const tool = async (toolName: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name: toolName, arguments: { path: name, ...args } })).result;
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const version = (await tool("enpin_read", {})).structuredContent.version;
      for (const inputs of [
        { edits: [{ oldText: "rpm = 4;", newText: "rpm = 4;" }] },
        { wholeFile: initial },
      ]) {
        const noChange = await tool("enpin_edit", { expectedVersion: version, ...inputs });
        expect(noChange.isError).toBeUndefined();
        expect(noChange.content[0].text).toMatch(/^No changes made to /);
        expect(noChange.structuredContent).toMatchObject({
          applied: false, changed: false, verified: true, committed: false,
          encoding, eol: "CRLF", version, bytesOnDisk: bytes.length, undo_id: null,
        });
        expect(noChange.structuredContent.undoId).toBeUndefined();
        expect(readFileSync(file)).toEqual(bytes);
      }
      const journal = await tool("enpin_fix", { action: "undo", target: name });
      expect(journal.structuredContent.code).toBe("NOT_FOUND");
      const miss = await tool("enpin_edit", {
        expectedVersion: version, edits: [{ oldText: "not a match", newText: "not a match" }],
      });
      expect(miss.structuredContent.code).toBe("NO_MATCH");
      const stale = await tool("enpin_edit", {
        expectedVersion: "0".repeat(40), edits: [{ oldText: "rpm = 4;", newText: "rpm = 4;" }],
      });
      expect(stale.structuredContent.code).toBe("STALE_VERSION");
      expect(readFileSync(file)).toEqual(bytes);
      const edit = await tool("enpin_edit", {
        expectedVersion: version, edits: [{ oldText: "rpm = 4;", newText: "rpm = 5;" }],
      });
      expect(edit.content[0].text).toMatch(/^Successfully edited /);
      expect(edit.structuredContent).toMatchObject({ applied: true, changed: true, verified: true });
      expect(edit.structuredContent.undoId).toBeTypeOf("number");
      expect(readFileSync(file)).toEqual(iconv.encode(changed, encoding));
      expect((await tool("enpin_fix", { action: "undo", target: name })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(bytes);
    } finally {
      await rust.close();
    }
  });

  it("matches Node bit-for-bit on Hashlines, GBK/GB18030/UTF-16LE/BE round-trip, Gate 1 refusal, and mixed-EOL refusal", async () => {
    const gbkText = "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 1; }\r\n";
    const utf16Text = "// 编码器参数 🚀\r\nint Enc_Read(void) { return 7; }\r\n";
    writeFileSync(path.join(dir, "motor.c"), iconv.encode(gbkText, "GBK"));
    writeFileSync(path.join(dir, "enc.h"), Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(utf16Text, "utf16le")]));
    writeFileSync(path.join(dir, "mixed.c"), iconv.encode("// 混合换行\r\nint a = 1;\nint b = 2;\r\n", "GBK"));

    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      const init = await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(init.result.serverInfo.engine).toBe("rust-native");
      expect(init.result.instructions).toContain("no .enpin.json needed");

      // Hashline bit-for-bit parity with TypeScript lineHash()
      const readRes = await rust.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "motor.c", hashlines: true, callerId: "diff-agent" },
      });
      expect(readRes.result.isError).toBeUndefined();
      const expectedH1 = lineHash("// 伺服控制核心");
      const expectedH2 = lineHash("int Motor_PosLoop(int a) { return a + 1; }");
      expect(readRes.result.content[0].text).toContain(`1:${expectedH1}|// 伺服控制核心`);
      expect(readRes.result.content[0].text).toContain(`2:${expectedH2}|int Motor_PosLoop(int a) { return a + 1; }`);

      // Gate 1: emoji MUST be refused on GBK without mutating file
      const origGbk = readFileSync(path.join(dir, "motor.c"));
      const gate1Res = await rust.request("tools/call", {
        name: "enpin_edit",
        arguments: { path: "motor.c", edits: [{ oldText: "a + 1", newText: "a + 2 // 🚀" }] },
      });
      expect(gate1Res.result.isError).toBe(true);
      expect(gate1Res.result.content[0].text).toContain("UNMAPPABLE");
      expect(readFileSync(path.join(dir, "motor.c")).equals(origGbk)).toBe(true);

      // Valid GBK edit preserves exact GBK + CRLF and supports undo
      const editRes = await rust.request("tools/call", {
        name: "enpin_edit",
        arguments: {
          path: "motor.c",
          expectedVersion: readRes.result.structuredContent.version,
          callerId: "diff-agent",
          edits: [{ oldText: "return a + 1;", newText: "return a + 99; // 已验证" }],
        },
      });
      expect(editRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(path.join(dir, "motor.c")), "GBK")).toBe(
        "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 99; // 已验证 }\r\n",
      );

      // UTF-16LE BOM edit preserves exact UTF-16LE BOM + CRLF + emoji
      const u16Edit = await rust.request("tools/call", {
        name: "enpin_edit",
        arguments: { path: "enc.h", edits: [{ oldText: "return 7;", newText: "return 42; // 正常" }] },
      });
      expect(u16Edit.result.isError).toBeUndefined();
      const rawU16 = readFileSync(path.join(dir, "enc.h"));
      expect(rawU16[0]).toBe(0xff);
      expect(rawU16[1]).toBe(0xfe);
      expect(iconv.decode(rawU16.subarray(2), "utf16le")).toContain("return 42; // 正常 }\r\n");

      // Mixed EOL refused on write/edit
      const mixedErr = await rust.request("tools/call", {
        name: "enpin_edit",
        arguments: { path: "mixed.c", edits: [{ oldText: "int a = 1;", newText: "int a = 2;" }] },
      });
      expect(mixedErr.result.isError).toBe(true);
      expect(mixedErr.result.content[0].text).toContain("MIXED_EOL");

      // Undo restores bit-exact GBK bytes
      const undoRes = await rust.request("tools/call", {
        name: "enpin_fix",
        arguments: { action: "undo", target: "motor.c" },
      });
      expect(undoRes.result.isError).toBeUndefined();
      expect(readFileSync(path.join(dir, "motor.c")).equals(origGbk)).toBe(true);
    } finally {
      await rust.close();
    }
  });

  it("uses nearest GBK preference consistently in native read/check/grep/edit/undo and honors overrides", async () => {
    const raw = Buffer.from("2f2f20c2a90d0a696e742072706d203d20343b0d0a", "hex");
    const file = path.join(dir, "probe.c");
    writeFileSync(file, raw);
    writeFileSync(path.join(dir, "utf8.c"), raw);
    writeFileSync(path.join(dir, "bom.c"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
      sourceEncoding: "GBK", preferSourceOverUtf8: true,
      overrides: [
        { pattern: "utf8.c", encoding: "GBK", preferSourceOverUtf8: false },
        { pattern: "probe.c", encoding: "GBK", preferSourceOverUtf8: "invalid optional value" },
      ],
    }));
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name, arguments: args })).result;
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const read = (await tool("enpin_read", { path: "probe.c" })).structuredContent;
      expect(read).toMatchObject({ encoding: "GBK", eol: "CRLF" });
      expect(read.text).toContain("// 漏");
      expect((await tool("enpin_check", { path: "probe.c" })).structuredContent).toMatchObject({ encoding: "GBK" });
      expect((await tool("enpin_read", { path: "utf8.c" })).structuredContent.text).toContain("// ©");
      const bom = (await tool("enpin_read", { path: "bom.c" })).structuredContent;
      expect(bom.bom).toBe(true);
      expect(bom.text).toContain("// ©");

      for (const args of [{ path: "probe.c" }, { path: ".", bypassIndex: true }, { path: "." }]) {
        const result = await tool("enpin_grep", { ...args, glob: "probe.c", literal: true, pattern: "漏" });
        expect(result.content[0].text).toContain("// 漏");
      }
      const blocked = await tool("enpin_edit", {
        path: "probe.c", expectedVersion: read.version, edits: [{ oldText: "4;", newText: "4; // 🚀" }],
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.content[0].text).toContain("UNMAPPABLE");
      expect(readFileSync(file)).toEqual(raw);
      const edited = await tool("enpin_edit", {
        path: "probe.c", expectedVersion: read.version, edits: [{ oldText: "4;", newText: "4; // 电机" }],
      });
      expect(edited.structuredContent).toMatchObject({ encoding: "GBK", eol: "CRLF", verified: true });
      expect(readFileSync(file)).toEqual(Buffer.from("2f2f20c2a90d0a696e742072706d203d20343b202f2f20b5e7bbfa0d0a", "hex"));
      expect((await tool("enpin_fix", { action: "undo", target: "probe.c" })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(raw);
      expect((await tool("enpin_fix", { action: "convert", path: "probe.c", to: "UTF-8" })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(Buffer.from("// 漏\r\nint rpm = 4;\r\n", "utf8"));
    } finally {
      await rust.close();
    }
  });

  it.each([".enpin.json", ".pi-charset.json"])("invalidates native decode and grep caches when only a per-directory preference changes in %s", async (configName) => {
    const raw = Buffer.from("2f2f20c2a90d0a", "hex");
    const cfg = path.join(dir, ".enpin.json");
    const subdir = path.join(dir, "src");
    mkdirSync(subdir);
    const f = path.join(subdir, "probe.c");
    writeFileSync(f, raw);
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir, "--encoding", "GBK", "--prefer-legacy"], dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name, arguments: args })).result;
    async function waitForGrep(pattern: string) {
      for (let i = 0; i < 50; i++) {
        const hit = await tool("enpin_grep", { path: ".", glob: "src/probe.c", literal: true, pattern });
        if (hit.content[0].text.includes(`// ${pattern}`)) return;
        await new Promise((r) => setTimeout(r, 20)); // filesystem watcher, not the read-cache assertion
      }
      throw new Error(`Grep did not re-decode as ${pattern}`);
    }
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const runtime = (await tool("enpin_read", { path: "src/probe.c" })).structuredContent;
      expect(runtime.encoding).toBe("GBK");
      // Both files and ConfigResolver are warm before introducing/changing the rule.
      writeFileSync(cfg, '{"sourceEncoding":"GBK","preferSourceOverUtf8":false}');
      // Make nested config creation explicit; existing root defaults do not silently override it.
      const nestedConfig = path.join(subdir, configName);
      writeFileSync(nestedConfig, '{"sourceEncoding":"GBK","preferSourceOverUtf8":false}');
      await expect.poll(async () => (await tool("enpin_read", { path: "src/probe.c" })).structuredContent.encoding).toBe("UTF-8");
      await waitForGrep("©");
      writeFileSync(nestedConfig, '{"sourceEncoding":"GBK","preferSourceOverUtf8":true}');
      const updated = (await tool("enpin_read", { path: "src/probe.c" })).structuredContent;
      expect(updated).toMatchObject({ encoding: "GBK", version: runtime.version });
      await waitForGrep("漏");
      expect(readFileSync(f)).toEqual(raw);
    } finally {
      await rust.close();
    }
  });

  it.each(["GBK", "CP936", "GB18030"])("honors forced %s on canonical dual-valid C text without touching neighboring bytes", async (label) => {
    const encoding = label === "GB18030" ? label : "GBK";
    const text = "// 掳\r\nstatic int ticks = 4;\r\n";
    const raw = iconv.encode(text, encoding);
    expect(raw.subarray(3, 5)).toEqual(Buffer.from("c2b0", "hex"));
    expect(raw.toString("utf8")).toContain("// °");
    const file = path.join(dir, "motor.c");
    const config = path.join(dir, ".enpin.json");
    writeFileSync(file, raw);
    const policy = (force: boolean) => writeFileSync(config, JSON.stringify({
      sourceEncoding: label, preferSourceOverUtf8: false,
      overrides: [{ pattern: "*.c", encoding: label, force }],
    }));
    policy(false);
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir, "--encoding", label, "--prefer-legacy"], dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name, arguments: args })).result;
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const unforced = (await tool("enpin_read", { path: "motor.c" })).structuredContent;
      expect(unforced).toMatchObject({ encoding: "UTF-8", eol: "CRLF", bom: false });
      expect(unforced.text).toContain("// °"); // Explicit project false beats runtime prefer-legacy.
      policy(true);
      const read = (await tool("enpin_read", { path: "motor.c" })).structuredContent;
      expect(read).toMatchObject({ encoding, eol: "CRLF", bom: false, version: unforced.version });
      expect(read.text).toContain("// 掳");
      expect((await tool("enpin_check", { path: "motor.c" })).structuredContent).toMatchObject({ encoding });
      const hit = await tool("enpin_grep", { path: "motor.c", pattern: "掳", literal: true });
      expect(hit.content[0].text).toContain("// 掳");
      const edited = await tool("enpin_edit", {
        path: "motor.c", expectedVersion: read.version, edits: [{ oldText: "ticks = 4;", newText: "ticks = 5;" }],
      });
      expect(edited.structuredContent).toMatchObject({ encoding, verified: true, eol: "CRLF" });
      expect(readFileSync(file)).toEqual(iconv.encode(text.replace("ticks = 4;", "ticks = 5;"), encoding));
      expect((await tool("enpin_fix", { action: "undo", target: "motor.c" })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(raw);

      policy(false);
      const restored = (await tool("enpin_read", { path: "motor.c" })).structuredContent;
      expect(restored).toMatchObject({ encoding: "UTF-8", version: read.version });
      expect(restored.text).toContain("// °");
    } finally {
      await rust.close();
    }
  });

  it("does not let forced GBK replace BOM detection or bypass a damaged BOM/NUL", async () => {
    writeFileSync(path.join(dir, ".enpin.json"), '{"sourceEncoding":"GBK","overrides":[{"pattern":"*.c","encoding":"GBK","force":true}]}');
    const utf8Bom = Buffer.concat([Buffer.from("efbbbf", "hex"), Buffer.from("// °\r\nticks = 4;\r\n", "utf8")]);
    const utf16Bom = Buffer.concat([Buffer.from("fffe", "hex"), Buffer.from("// °\r\nticks = 4;\r\n", "utf16le")]);
    const invalidBom = Buffer.from("efbbbf2f2f20ff0d0a", "hex");
    const nul = Buffer.from("2f2f2000c2b00d0a", "hex");
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name, arguments: args })).result;
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      for (const [name, raw, encoding] of [
        ["b8.c", utf8Bom, "UTF-8"], ["b16.c", utf16Bom, "UTF-16LE"],
      ] as const) {
        writeFileSync(path.join(dir, name), raw);
        const read = (await tool("enpin_read", { path: name })).structuredContent;
        expect(read).toMatchObject({ encoding, bom: true });
        expect(read.text).toContain("// °");
        expect(readFileSync(path.join(dir, name))).toEqual(raw);
      }
      for (const [name, raw] of [["bad.c", invalidBom], ["nul.c", nul]] as const) {
        writeFileSync(path.join(dir, name), raw);
        const edit = await tool("enpin_edit", { path: name, edits: [{ oldText: "//", newText: "/*" }] });
        expect(edit.isError).toBe(true);
        expect(readFileSync(path.join(dir, name))).toEqual(raw);
      }
    } finally {
      await rust.close();
    }
  });

  it.each([
    { encoding: "UTF-8", bom: "", eol: "\n" },
    { encoding: "UTF-8", bom: "efbbbf", eol: "\r\n" },
    { encoding: "GBK", bom: "", eol: "\r\n" },
  ])("preserves exact $encoding/$bom source bytes while honoring unified EOF markers", async ({ encoding, bom, eol }) => {
    if (encoding === "GBK") writeFileSync(path.join(dir, ".enpin.json"),
      '{"sourceEncoding":"GBK","overrides":[{"pattern":"*.c","encoding":"GBK","force":true}]}');
    const file = path.join(dir, "motor.c");
    const encode = (t: string) => Buffer.concat([Buffer.from(bom, "hex"), iconv.encode(t.replace(/\n/g, eol), encoding)]);
    const marker = "\\ No newline at end of file\n";
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await rust.request("tools/call", { name, arguments: { path: "motor.c", ...args } })).result;
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      for (const [oldNl, newNl] of [[true, false], [false, true], [false, false], [true, true]]) {
        const before = encode("// 电机\nint ticks = 4;" + (oldNl ? "\n" : ""));
        const want = encode("// 电机\nint ticks = 5;" + (newNl ? "\n" : ""));
        writeFileSync(file, before);
        const read = (await tool("enpin_read", {})).structuredContent;
        const patch = [
          "--- a/motor.c\n+++ b/motor.c\n@@ -2 +2 @@\n-int ticks = 4;\n", oldNl ? "" : marker,
          "+int ticks = 5;\n", newNl ? "" : marker,
        ].join("");
        const edited = await tool("enpin_edit", { expectedVersion: read.version, patch });
        expect(edited.isError).toBeUndefined();
        expect(edited.structuredContent).toMatchObject({ verified: true, encoding, bom: !!bom });
        expect(readFileSync(file)).toEqual(want);
        expect((await tool("enpin_fix", { action: "undo" })).isError).toBeUndefined();
        expect(readFileSync(file)).toEqual(before);
      }
      // An ordinary exact-text edit still doesn't add an EOL to an unterminated source.
      writeFileSync(file, encode("// 电机\nint ticks = 4;"));
      const read = (await tool("enpin_read", {})).structuredContent;
      const edited = await tool("enpin_edit", { expectedVersion: read.version, edits: [{ oldText: "ticks = 4;", newText: "ticks = 5;" }] });
      expect(edited.isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(encode("// 电机\nint ticks = 5;"));
    } finally {
      await rust.close();
    }
  });

  it("refuses malformed and misplaced standard EOF markers or declared hunks outside the immutable source", async () => {
    const raw = Buffer.from("// 电机\nint ticks = 4;\n// last\n", "utf8");
    const file = path.join(dir, "motor.c");
    writeFileSync(file, raw);
    const header = "--- a/motor.c\n+++ b/motor.c\n";
    const marker = "\\ No newline at end of file\n";
    const patches = [
      header + "@@ -2 +2 @@\n-int ticks = 4;\n+int ticks = 5;\n" + marker,
      header + "@@ -999 +999 @@\n-// last\n+// changed\n" + marker,
      header + "@@ -3 +3 @@\n-// last\n" + marker + "+// changed\n",
      header + "@@ -3 +3 @@\n-// last\n+// changed\n" + marker.repeat(2),
      header + "@@ -3 +3,2 @@\n-// last\n+// changed\n" + marker,
      header + "@@ -3 +3 @@\n-// last\n+// changed\n" + marker.trimEnd() + " extra\n",
    ];
    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      for (const patch of patches) {
        const edited = await rust.request("tools/call", { name: "enpin_edit", arguments: { path: "motor.c", patch } });
        expect(edited.result.isError).toBe(true);
        expect(readFileSync(file)).toEqual(raw);
      }
    } finally {
      await rust.close();
    }
  });

  it("enforces 50 KiB shared budget on batch outline, extracts #ifdef C symbols, and keeps trigram grep fresh after edit", async () => {
    const names: string[] = [];
    for (let f = 0; f < 16; f++) {
      const lines = ["// 批量大纲预算测试"];
      for (let s = 0; s < 300; s++) {
        lines.push(
          `static int Motor_Module_${f}_Position_Loop_Encoder_Feedback_Configuration_Parameter_Diagnostics_Function_${s}(int value)`,
          "{",
          `    return value + ${s};`,
          "}",
          "",
        );
      }
      const name = `mod-${f}.c`;
      names.push(name);
      writeFileSync(path.join(dir, name), iconv.encode(lines.join("\r\n"), "GBK"));
    }
    writeFileSync(
      path.join(dir, "servo.c"),
      iconv.encode(
        "#ifdef REV_2\r\nint Motor_PosLoop(int x) {\r\n  return x + 1; // 位置环标志\r\n}\r\n#endif\r\n",
        "GBK",
      ),
    );

    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // 1. Batch outline MUST respect 50 KiB shared ceiling and mark truncated accurately
      const batch = await rust.request("tools/call", {
        name: "enpin_read",
        arguments: { paths: names, outline: true },
      });
      expect(batch.result.isError).toBeUndefined();
      expect(Buffer.byteLength(batch.result.content[0].text, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(batch.result.structuredContent.truncated).toBe(true);

      // 2. Symbol extraction includes #ifdef guard
      const sym = await rust.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "servo.c", symbol: "Motor_PosLoop" },
      });
      expect(sym.result.isError).toBeUndefined();
      expect(sym.result.structuredContent.found).toBe(true);
      expect(sym.result.content[0].text).toContain("REV_2");
      expect(sym.result.content[0].text).toContain("位置环标志");

      // 3. Hot trigram grep finds Chinese GBK hit, and reflects edit immediately (no stale index!)
      const g1 = await rust.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "位置环标志", literal: true },
      });
      expect(g1.result.content[0].text).toContain("servo.c:3:");
      expect(g1.result.structuredContent.stats.mode).toBe("trigram_index");

      await rust.request("tools/call", {
        name: "enpin_edit",
        arguments: { path: "servo.c", edits: [{ oldText: "位置环标志", newText: "全新控制标志" }] },
      });
      const g2 = await rust.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "全新控制标志", literal: true },
      });
      expect(g2.result.content[0].text).toContain("servo.c:3:");
      const gOld = await rust.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "位置环标志", literal: true },
      });
      expect(gOld.result.content[0].text).toContain("No matches found");
    } finally {
      await rust.close();
    }
  });

  it("interoperates cross-process cooperative wx locks between real Node and real Rust enpin-mcp processes", async () => {
    const shared = path.join(dir, "shared_motor.c");
    writeFileSync(shared, iconv.encode("// 共享电机参数\r\nint speed = 100;\r\n", "GBK"));

    const nodeClient = new JsonRpcClient(process.execPath, [NODE_MCP_BIN, "--cwd", dir], dir);
    const rustClient = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      await Promise.all([
        nodeClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
        rustClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
      ]);

      const [rNode, rRust] = await Promise.all([
        nodeClient.request("tools/call", { name: "enpin_read", arguments: { path: "shared_motor.c" } }),
        rustClient.request("tools/call", { name: "enpin_read", arguments: { path: "shared_motor.c" } }),
      ]);
      const ver = rNode.result.structuredContent.version;
      expect(rRust.result.structuredContent.version).toBe(ver);

      // Race BOTH OS processes (Node + Rust) simultaneously with the exact same expectedVersion!
      const [eNode, eRust] = await Promise.all([
        nodeClient.request("tools/call", {
          name: "enpin_edit",
          arguments: {
            path: "shared_motor.c",
            expectedVersion: ver,
            edits: [{ oldText: "speed = 100;", newText: "speed = 200; // Node赢" }],
          },
        }),
        rustClient.request("tools/call", {
          name: "enpin_edit",
          arguments: {
            path: "shared_motor.c",
            expectedVersion: ver,
            edits: [{ oldText: "speed = 100;", newText: "speed = 300; // Rust赢" }],
          },
        }),
      ]);

      const okCount = [eNode, eRust].filter((r) => !r.result?.isError && !r.error).length;
      const errCount = [eNode, eRust].filter((r) => r.result?.isError).length;
      expect(okCount).toBe(1);
      expect(errCount).toBe(1);

      const finalText = iconv.decode(readFileSync(shared), "GBK");
      expect(finalText === "// 共享电机参数\r\nint speed = 200; // Node赢\r\n" || finalText === "// 共享电机参数\r\nint speed = 300; // Rust赢\r\n").toBe(true);
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  });

  it("registers standalone native Rust MCP directly in Codex/AGY, preserves flags across Node->Rust upgrade, and passes native smoke test", () => {
    const fakeHome = path.join(dir, "home");
    const stateDir = path.join(dir, "state");
    const codexDir = path.join(fakeHome, ".codex");
    const agyDir = path.join(fakeHome, ".gemini", "config");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    // 1. Start from legacy Node registration with --encoding GBK
    const legacy = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      mcpEntryPath: NODE_MCP_BIN,
      encoding: "GBK",
      skipSmokeTest: true,
    });
    expect(legacy.ok).toBe(true);

    // 2. Upgrade to native Rust binary: preserves --encoding GBK, removes Node wrapper, and verifies rust-native smoke!
    const nativeUp = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      mcpEntryPath: NODE_MCP_BIN,
      nativeBinPath: RUST_MCP_BIN,
    });
    expect(nativeUp.ok, JSON.stringify(nativeUp)).toBe(true);
    expect(nativeUp.smoke?.ok).toBe(true);
    expect(nativeUp.smoke?.engine).toBe("rust-native");

    const inspected = inspectClients({ homeDir: fakeHome, skipCliProbe: true });
    const codex = inspected.find((c) => c.id === "codex")!;
    const agy = inspected.find((c) => c.id === "agy")!;
    expect(codex.status).toBe("registered");
    expect(codex.entrypoint?.command).toBe(RUST_MCP_BIN);
    expect(codex.entrypoint?.args).toEqual(["--client", "codex", "--encoding", "GBK"]);
    expect(agy.status).toBe("registered");
    expect(agy.entrypoint?.command).toBe(RUST_MCP_BIN);
    expect(agy.entrypoint?.args).toEqual(["--client", "agy", "--encoding", "GBK"]);

    const directSmoke = verifyMcpSmoke(RUST_MCP_BIN, null);
    expect(directSmoke.ok).toBe(true);
    expect(directSmoke.engine).toBe("rust-native");
  });

  it("handles RAYON_NUM_THREADS=1 without stdin deadlock, cancels queued writes, and isolates short reads during bulk grep", async () => {
    for (let i = 0; i < 60; i++) {
      const f = path.join(dir, `mod_${String(i).padStart(3, "0")}.c`);
      const body = `// 模块 ${i}\r\n${"int pad = 0;\r\n".repeat(40)}${i === 30 ? "int SPECIAL_NEEDLE = 42;\r\n" : ""}`;
      writeFileSync(f, iconv.encode(body, "GBK"));
    }

    // 1. RAYON_NUM_THREADS=1 must respond promptly BEFORE stdin EOF
    const single = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir, { RAYON_NUM_THREADS: "1" });
    try {
      const init = await single.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(init.result.serverInfo.engine).toBe("rust-native");
      const r = await single.request("tools/call", { name: "enpin_read", arguments: { path: "mod_030.c" } });
      expect(r.result.isError).toBeUndefined();
      expect(r.result.structuredContent.encoding).toBe("GBK");
      const g = await single.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "SPECIAL_NEEDLE", literal: true },
      });
      expect(g.result.content[0].text).toContain("mod_030.c");
    } finally {
      await single.close();
    }

    // 2. Queued cancellation + concurrent bulk grep isolation
    const multi = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir, { RAYON_NUM_THREADS: "4" });
    try {
      await multi.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // Queue two writes on the same path, then cancel the second immediately
      const w1 = multi.request(
        "tools/call",
        { name: "enpin_write", arguments: { path: "queued.c", content: "// first\r\nint x = 1;\r\n" } },
        101,
      );
      const w2 = multi.request(
        "tools/call",
        { name: "enpin_write", arguments: { path: "queued.c", content: "// cancelled_second\r\nint x = 2;\r\n" } },
        102,
      );
      multi.notify("notifications/cancelled", { requestId: 102 });

      const [res1, res2] = await Promise.all([w1, w2]);
      expect(res1.result.isError).toBeUndefined();
      // Either w2 was cancelled cleanly before starting, or raced into completion if w1 was instant.
      // When cancelled, it MUST report CANCELLED + not_applied and leave first content intact.
      if (res2.result?.isError) {
        expect(res2.result.structuredContent?.code).toBe("CANCELLED");
        expect(res2.result.structuredContent?.outcome).toBe("not_applied");
        expect(readFileSync(path.join(dir, "queued.c"), "utf8")).toContain("first");
      }

      // Launch 8 heavy bypassIndex greps + an interleaved short read
      const greps = Array.from({ length: 8 }, () =>
        multi.request("tools/call", {
          name: "enpin_grep",
          arguments: { pattern: "SPECIAL_NEEDLE", literal: true, bypassIndex: true },
        }),
      );
      const shortRead = multi.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "mod_000.c" },
      });

      const [shortRes, ...grepRes] = await Promise.all([shortRead, ...greps]);
      expect(shortRes.result.isError).toBeUndefined();
      for (const gr of grepRes) {
        expect(gr.result.isError).toBeUndefined();
        expect(gr.result.content[0].text).toContain("mod_030.c");
      }

      // Directory enpin_check reports cappedAt & truncated
      const chk = await multi.request("tools/call", { name: "enpin_check", arguments: {} });
      expect(chk.result.isError).toBeUndefined();
      expect(chk.result.structuredContent.cappedAt).toBe(500);
      expect(chk.result.structuredContent.truncated).toBe(false);
    } finally {
      await multi.close();
    }
  });
});
