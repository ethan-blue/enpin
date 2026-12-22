// End-to-end tests for:
// 1. Standalone zero-dependency stdio MCP server (`tools/enpin-mcp.mjs` + `src/mcp/server.ts`)
//    running on the exact same Pi-independent core (GBK/UTF-8 read/outline/ranges/edit/apply_patch/grep/check/fix/undo).
// 2. `preferSourceOverUtf8: true` defense against short GBK files accidentally forming valid UTF-8 byte sequences.
// 3. `enpin install-hook` (real Git pre-commit gate) and `enpin mcp-config` CLI helpers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as patchCore from "../src/edit/apply-patch-core";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { clearConfigCache } from "../src/config";
import { IncidentRecorder } from "../src/diagnostics/incidents";
import { classifyBuffer, clearClassifyCache } from "../src/encoding/classify";
import { clearJournal } from "../src/journal";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";
import { clearDecodedReadCache, clearReadBaselines } from "../src/operations";
import { resolveReadPlan, resolveWritePlan } from "../src/resolve";
import { PLUGIN_VERSION } from "../src/version";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_BIN = path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");
const CLI_BIN = path.join(REPO_ROOT, "tools", "enpin-cli.mjs");

class StdioMcpClient {
  private readonly proc;
  private readonly pending = new Map<number, (msg: any) => void>();
  private nextId = 1;
  private buf = "";
  public stderr = "";

  constructor(cwd: string, extraArgs: string[] = []) {
    this.proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd, ...extraArgs], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolve = this.pending.get(msg.id);
        if (resolve) {
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  request(method: string, params?: Record<string, unknown>, framed = false): Promise<any> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout waiting for ${method} (stderr: ${this.stderr})`)), 15_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      if (framed) {
        this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);
      } else {
        this.proc.stdin.write(`${payload}\n`);
      }
    });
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

let dir: string;

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearDecodedReadCache();
  clearReadBaselines();
  clearJournal();
  dir = mkdtempSync(path.join(tmpdir(), "enpin-mcp-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Same-core stdio MCP server (enpin-mcp)", () => {
  it.each([
    ["UTF-16LE", "int before = 4;\r\n"],
    ["UTF-16BE", "int before = 4;\r\n"],
    ["UTF-16LE", "// x\r\n// y\r\n"],
    ["UTF-16BE", "// x\r\n// y\r\n"],
  ])("normalizes existing ASCII without using the %s write target (%j)", async (encoding, input) => {
    const name = "ascii-only.c";
    const absPath = path.join(dir, name);
    const original = Buffer.from(input, "ascii");
    const normalized = input.replaceAll("\r\n", "\n");
    const expectedLf = Buffer.from(normalized, "ascii");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
      sourceEncoding: encoding, writeEncoding: encoding, verifyWrite: true,
    }));
    writeFileSync(absPath, original);

    const client = new StdioMcpClient(dir);
    try {
      const fix = async (arguments_: Record<string, unknown>) =>
        (await client.request("tools/call", {
          name: "enpin_fix", arguments: { path: name, ...arguments_ },
        })).result;

      const alreadyUtf8 = await fix({ action: "convert", to: "UTF-8" });
      expect(alreadyUtf8.isError).toBeUndefined();
      expect(alreadyUtf8.structuredContent).toMatchObject({ changed: false, applied: false });
      expect(readFileSync(absPath)).toEqual(original);

      const preview = await fix({ action: "normalize_eol", to: "LF", dryRun: true });
      expect(preview.isError).toBeUndefined();
      expect(preview.structuredContent).toMatchObject({ changed: true, applied: false, dryRun: true });
      expect(readFileSync(absPath)).toEqual(original);

      const actual = await fix({ action: "normalize_eol", to: "LF" });
      expect(actual.isError).toBeUndefined();
      expect(actual.structuredContent).toMatchObject({ changed: true, applied: true });
      expect(readFileSync(absPath)).toEqual(expectedLf);

      const again = await fix({ action: "normalize_eol", to: "LF" });
      expect(again.structuredContent).toMatchObject({ changed: false, applied: false });
      expect(readFileSync(absPath)).toEqual(expectedLf);

      const explicit = await fix({ action: "convert", to: encoding });
      expect(explicit.isError).toBeUndefined();
      expect(explicit.structuredContent).toMatchObject({ changed: true, applied: true });
      const bom = Buffer.from(encoding === "UTF-16LE" ? "fffe" : "feff", "hex");
      expect(readFileSync(absPath)).toEqual(Buffer.concat([bom, iconv.encode(normalized, encoding)]));

      const read = await client.request("tools/call", {
        name: "enpin_read", arguments: { path: name },
      });
      expect(read.result.structuredContent).toMatchObject({ encoding, bom: true, eol: "LF" });
      for (const line of normalized.trimEnd().split("\n")) {
        expect(read.result.content[0].text).toContain(line);
      }
    } finally {
      await client.close();
    }
  });

  it.each([
    ["2025-06-18", "2025-06-18", "Enpin"],
    ["2025-03-26", "2025-03-26", undefined],
    ["2024-11-05", "2024-11-05", undefined],
    ["2099-01-01", "2024-11-05", undefined],
  ])("advertises the Enpin title only for supported modern MCP (%s)", async (requested, expected, title) => {
    const client = new StdioMcpClient(dir);
    try {
      const initialized = await client.request("initialize", {
        protocolVersion: requested, capabilities: {},
        clientInfo: { name: "charset-title-test", version: "1.0" },
      });
      expect(initialized.result.protocolVersion).toBe(expected);
      expect(initialized.result.serverInfo).toEqual({
        name: "enpin-mcp",
        version: expect.any(String),
        ...(title === undefined ? {} : { title }),
      });
      expect((await client.request("tools/list")).result.tools.map((tool: any) => tool.name)).toEqual([
        "read", "write", "edit", "patch",
        "grep", "check", "fix",
      ]);
    } finally {
      await client.close();
    }
  });

  it("runs full read/outline/ranges/edit/Gate-1/SHA-1/apply_patch/grep/check/fix/undo lifecycle over real stdio JSON-RPC", async () => {
    writeFileSync(
      path.join(dir, ".enpin.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error", verifyWrite: true }, null, 2),
    );
    const gbkSrc = [
      "// 电机控制主模块",
      "#define MOTOR_RPM 1200",
      "int init_motor(void) {",
      "  return MOTOR_RPM;",
      "}",
      "",
    ].join("\r\n");
    const motorPath = path.join(dir, "motor.c");
    writeFileSync(motorPath, iconv.encode(gbkSrc, "GBK"));

    const mixedPath = path.join(dir, "mixed.c");
    writeFileSync(mixedPath, iconv.encode("// 混合换行\r\nint a = 1;\nint b = 2;\r\n", "GBK"));

    const client = new StdioMcpClient(dir);
    try {
      const initRes = await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex-test", version: "1.0" },
      });
      expect(initRes.result.serverInfo.name).toBe("enpin-mcp");
      expect(initRes.result.protocolVersion).toBe("2025-03-26");
      expect(client.stderr.trim()).toBe("");

      const listRes = await client.request("tools/list");
      const names = listRes.result.tools.map((t: any) => t.name);
      expect(names).toEqual([
        "read",
        "write",
        "edit",
        "patch",
        "grep",
        "check",
        "fix",
      ]);
      // Every tool declares standard MCP annotations with openWorldHint: false (100% local, zero-network).
      for (const tool of listRes.result.tools) {
        expect(tool.annotations?.openWorldHint).toBe(false);
        const isReadOnly = ["read", "grep", "check"].includes(tool.name);
        expect(tool.annotations?.readOnlyHint).toBe(isReadOnly);
        if (isReadOnly) expect(tool.annotations?.destructiveHint).toBe(false);
      }

      // 1. enpin_read with outline & hashlines records SHA-1 baseline and surfaces GBK/CRLF badge
      const outlineRes = await client.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "motor.c", outline: true },
      });
      expect(outlineRes.result.isError).toBeUndefined();
      const outlineText = outlineRes.result.content[0].text as string;
      expect(outlineText).toContain("GBK · CRLF");
      expect(outlineText).toContain("init_motor");

      const hashRead = await client.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "motor.c", ranges: [[1, 3]], hashlines: true },
      });
      const hashText = hashRead.result.content[0].text as string;
      const line2Anchor = /2:([0-9a-f]{2})\|#define MOTOR_RPM 1200/.exec(hashText)?.[1];
      expect(line2Anchor).toBeTruthy();

      // 2. Gate 1 rejects unmappable emoji without mutating disk
      const badEdit = await client.request("tools/call", {
        name: "enpin_edit",
        arguments: {
          path: "motor.c",
          hashlines: [{ op: "replace", start: `2:${line2Anchor}`, content: "#define MOTOR_RPM 1500 🚀" }],
        },
      });
      expect(badEdit.result.isError).toBe(true);
      expect(badEdit.result.content[0].text).toContain("UNENCODABLE");
      expect(iconv.decode(readFileSync(motorPath), "GBK")).toBe(gbkSrc);

      // 3. Valid Hashline edit updates GBK/CRLF file losslessly and returns new anchor
      const okEdit = await client.request("tools/call", {
        name: "enpin_edit",
        arguments: {
          path: "motor.c",
          hashlines: [{ op: "replace", start: `2:${line2Anchor}`, content: "#define MOTOR_RPM 1500 // 提速" }],
        },
      });
      expect(okEdit.result.isError).toBeUndefined();
      expect(okEdit.result.content[0].text).toContain("Updated anchors");
      const rawAfterEdit = readFileSync(motorPath);
      expect(iconv.decode(rawAfterEdit, "GBK")).toContain("#define MOTOR_RPM 1500 // 提速\r\n");

      // 4. SHA-1 read baseline catches external modification before enpin_write
      writeFileSync(motorPath, iconv.encode(gbkSrc.replace("1200", "9999"), "GBK"));
      const staleWrite = await client.request("tools/call", {
        name: "enpin_write",
        arguments: { path: "motor.c", content: "// 覆盖尝试\r\n" },
      });
      expect(staleWrite.result.isError).toBe(true);
      expect(staleWrite.result.content[0].text).toContain("STALE_READ");

      // Restore expected content & re-read to refresh baseline for undo/patch tests
      writeFileSync(motorPath, rawAfterEdit);
      await client.request("tools/call", { name: "charset_read", arguments: { path: "motor.c" } });

      // 5. enpin_apply_patch atomically updates GBK and adds a new file
      const patchRes = await client.request("tools/call", {
        name: "enpin_apply_patch",
        arguments: {
          patch: [
            "*** Begin Patch",
            "*** Update File: motor.c",
            "@@",
            "-  return MOTOR_RPM;",
            "+  return MOTOR_RPM + 1;",
            "*** Add File: note.c",
            "+// 新增模块注释",
            "*** End Patch",
          ].join("\n"),
        },
      });
      expect(patchRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(motorPath), "GBK")).toContain("return MOTOR_RPM + 1;\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "note.c")), "GBK")).toContain("新增模块注释");

      // 6. enpin_grep finds Chinese text inside GBK files
      const grepRes = await client.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "新增模块注释", literal: true, filesOnly: true },
      });
      expect(grepRes.result.isError).toBeUndefined();
      expect(grepRes.result.content[0].text).toContain("note.c (1)");

      // 7. enpin_check explains single file and scans workspace health
      const checkFile = await client.request("tools/call", {
        name: "enpin_check",
        arguments: { path: "mixed.c" },
      });
      expect(checkFile.result.content[0].text).toContain("MIXED");
      const checkAll = await client.request("tools/call", {
        name: "enpin_check",
        arguments: {},
      });
      expect(checkAll.result.content[0].text).toContain("mixed.c");

      // 8. enpin_fix normalizes mixed EOLs and supports session undo
      const fixRes = await client.request("tools/call", {
        name: "enpin_fix",
        arguments: { action: "normalize_eol", path: "mixed.c", to: "CRLF" },
      });
      expect(fixRes.result.isError).toBeUndefined();
      expect(readFileSync(mixedPath).includes(Buffer.from("\r\n"))).toBe(true);
      expect(iconv.decode(readFileSync(mixedPath), "GBK")).toBe("// 混合换行\r\nint a = 1;\r\nint b = 2;\r\n");

      const undoRes = await client.request("tools/call", {
        name: "enpin_fix",
        arguments: { action: "undo" },
      });
      expect(undoRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(mixedPath), "GBK")).toBe("// 混合换行\r\nint a = 1;\nint b = 2;\r\n");
    } finally {
      await client.close();
    }
  });

  it("runs 100% zero-config with NO .enpin.json, coerces LLM args, inherits sibling GBK/CRLF, and answers MCP probes", async () => {
    const drvPath = path.join(dir, "driver.c");
    writeFileSync(drvPath, iconv.encode("// 驱动初始化\r\nint drv_init(void) { return 0; }\r\n", "GBK"));

    const client = new StdioMcpClient(dir);
    try {
      const initRes = await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(initRes.result.instructions).toContain("no .enpin.json needed");
      expect((await client.request("ping")).result).toEqual({});
      expect((await client.request("resources/list")).result).toEqual({ resources: [] });
      expect((await client.request("prompts/list")).result).toEqual({ prompts: [] });

      // file_path alias + JSON-stringified ranges work with ZERO .enpin.json
      const readRes = await client.request("tools/call", {
        name: "enpin_read",
        arguments: { file_path: "driver.c", ranges: "[[1,2]]" },
      });
      expect(readRes.result.isError).toBeUndefined();
      expect(readRes.result.content[0].text).toContain("驱动初始化");

      // Single-object edits coercion works on GBK/CRLF without .enpin.json
      const editRes = await client.request("tools/call", {
        name: "enpin_edit",
        arguments: { file_path: "driver.c", edits: { oldText: "return 0;", newText: "return 1; // 完成" } },
      });
      expect(editRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(drvPath), "GBK")).toContain("return 1; // 完成 }\r\n");

      // New file automatically inherits GBK + CRLF from sibling driver.c with NO .enpin.json
      const writeRes = await client.request("tools/call", {
        name: "enpin_write",
        arguments: { file_path: "helper.c", content: "// 辅助函数\nint helper(void) { return 2; }\n" },
      });
      expect(writeRes.result.isError).toBeUndefined();
      const helperRaw = readFileSync(path.join(dir, "helper.c"));
      expect(iconv.decode(helperRaw, "GBK")).toBe("// 辅助函数\r\nint helper(void) { return 2; }\r\n");

      // Zero-config grep finds Chinese in GBK files
      const grepRes = await client.request("tools/call", {
        name: "enpin_grep",
        arguments: { pattern: "辅助函数", literal: true },
      });
      expect(grepRes.result.content[0].text).toContain("helper.c:1:");
    } finally {
      await client.close();
    }
  });

  it("supports CLI flags (--encoding GBK --eol CRLF --prefer-legacy --hashlines) with ZERO .enpin.json files", async () => {
    const collidingPath = path.join(dir, "short.h");
    writeFileSync(collidingPath, iconv.encode("/* 涓浗 */\r\n", "GBK"));

    const client = new StdioMcpClient(dir, ["--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--hashlines"]);
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // Colliding tiny GBK header is read as GBK (not hijacked as UTF-8) and auto-annotated with hashlines
      const readRes = await client.request("tools/call", {
        name: "enpin_read",
        arguments: { path: "short.h" },
      });
      expect(readRes.result.isError).toBeUndefined();
      const txt = readRes.result.content[0].text as string;
      expect(txt).toContain("[GBK · CRLF]");
      expect(txt).toMatch(/1:[0-9a-f]{2}\|\/\* 涓浗 \*\//);

      // Brand-new file in an otherwise empty directory writes as GBK + CRLF without any .enpin.json
      const newRes = await client.request("tools/call", {
        name: "enpin_write",
        arguments: { path: "fresh.c", content: "// 串口驱动\nint uart(void) { return 0; }\n" },
      });
      expect(newRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(path.join(dir, "fresh.c")), "GBK")).toBe("// 串口驱动\r\nint uart(void) { return 0; }\r\n");

      // CLI check gate also enforces GBK + CRLF + prefer-legacy with ZERO .enpin.json
      const cliOut = execFileSync(
        process.execPath,
        [CLI_BIN, "check", dir, "--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--strict-eol", "--json"],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(cliOut);
      expect(parsed.ok).toBe(true);
      expect(parsed.violations).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("Node maintenance never persists source decoding errors", () => {
  const crlf = Buffer.from("int rpm = 4;\r\n// ", "utf8");
  const tail = Buffer.from(" next\r\n", "utf8");
  const malformed = (hex: string) => Buffer.concat([crlf, Buffer.from(hex, "hex"), tail]);

  function prepare(encoding: string, raw: Buffer) {
    const file = path.join(dir, "motor.c");
    writeFileSync(file, raw);
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
      sourceEncoding: encoding, overrides: [{ pattern: "*.c", encoding, force: true }],
    }));
    const client = new StdioMcpClient(dir);
    const fix = async (args: Record<string, unknown>) => (await client.request("tools/call", {
      name: "enpin_fix", arguments: { path: file, ...args },
    })).result;
    return { file, client, fix };
  }

  it.each([
    { encoding: "UTF-8", raw: malformed("ff"), action: "normalize_eol", to: "LF" },
    { encoding: "UTF-8", raw: malformed("ff"), action: "convert", to: "UTF-16LE" },
    { encoding: "GBK", raw: malformed("81"), action: "convert", to: "UTF-8" },
    // The iconv decoder can silently drop an odd final UTF-16 byte, or expose a lone surrogate.
    { encoding: "UTF-16LE", raw: Buffer.from("4142434461", "hex"), action: "convert", to: "UTF-8" },
    { encoding: "UTF-16BE", raw: Buffer.from("4141d801", "hex"), action: "convert", to: "UTF-8" },
  ])("refuses unchanged bytes for damaged $encoding $action → $to", async ({ encoding, raw, action, to }) => {
    const { file, client, fix } = prepare(encoding, raw);
    try {
      for (const dryRun of [true, false]) {
        const res = await fix({ action, to, dryRun });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: { code: "UNKNOWN_ENCODING", phase: "decode" }, applied: false, outcome: "not_applied",
        });
        expect(readFileSync(file)).toEqual(raw);
      }
    } finally {
      await client.close();
    }
  });

  it("does not rewrite malformed bytes for an already-satisfied line-ending request", async () => {
    const raw = malformed("ff");
    const { file, client, fix } = prepare("UTF-8", raw);
    try {
      const res = await fix({ action: "normalize_eol", to: "CRLF" });
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent.changed).toBe(false);
      expect(readFileSync(file)).toEqual(raw);
    } finally {
      await client.close();
    }
  });

  it.each([
    { encoding: "UTF-8", raw: malformed("efbfbd"), action: "normalize_eol", to: "LF",
      output: Buffer.from("int rpm = 4;\n// \ufffd next\n", "utf8") },
    { encoding: "UTF-8", raw: malformed("efbfbd"), action: "convert", to: "UTF-8",
      output: malformed("efbfbd") },
    { encoding: "GB18030", raw: malformed("8431a437"), action: "convert", to: "UTF-8",
      output: malformed("efbfbd") },
    { encoding: "UTF-16LE", raw: Buffer.concat([Buffer.from("fffe", "hex"), Buffer.from("// \ufffd🚀\r\n", "utf16le")]),
      action: "convert", to: "UTF-8", output: Buffer.from("// \ufffd🚀\r\n", "utf8") },
  ])("preserves literal U+FFFD and valid Unicode boundaries for $encoding $action", async ({ encoding, raw, action, to, output }) => {
    const { file, client, fix } = prepare(encoding, raw);
    try {
      const res = await fix({ action, to, bom: false });
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent.changed).toBe(!output.equals(raw));
      expect(readFileSync(file)).toEqual(output);
    } finally {
      await client.close();
    }
  });
});

describe("Node maintenance separates the outer BOM from leading U+FEFF content", () => {
  const boms = {
    "UTF-8": Buffer.from("efbbbf", "hex"),
    "UTF-16LE": Buffer.from("fffe", "hex"),
    "UTF-16BE": Buffer.from("feff", "hex"),
  };
  type Codec = keyof typeof boms;
  const codecs = Object.keys(boms) as Codec[];
  function encoded(encoding: Codec, text: string, bom = true): Buffer {
    const body = iconv.encode(text, encoding, { addBOM: false });
    return bom ? Buffer.concat([boms[encoding], body]) : body;
  }
  const payload = "// 位置 \ufffd 🚀";
  const sha1 = async (bytes: Buffer) =>
    (await import("node:crypto")).createHash("sha1").update(bytes).digest("hex");
  const use = (client: StdioMcpClient, name: string, args: Record<string, unknown>) =>
    client.request("tools/call", { name, arguments: { path: "motor.c", ...args } }).then((rpc) => rpc.result);

  it.each(codecs)("normalizes both ways and undoes exact %s bytes for 0/1/2 leading FEFF content chars", async (encoding) => {
    const client = new StdioMcpClient(dir);
    const file = path.join(dir, "motor.c");
    try {
      for (const count of [0, 1, 2]) {
        const text = "\ufeff".repeat(count) + (count === 1 ? "// 位置 🚀" : payload);
        for (const to of ["LF", "CRLF"]) {
          const input = encoded(encoding, text + (to === "LF" ? "\r\n" : "\n"));
          const expected = encoded(encoding, text + (to === "LF" ? "\n" : "\r\n"));
          writeFileSync(file, input);
          const normalize = (dryRun = false) => use(client, "enpin_fix", { action: "normalize_eol", to, dryRun });
          expect((await normalize(true)).structuredContent).toMatchObject({ changed: true, dryRun: true });
          expect(readFileSync(file)).toEqual(input);
          expect((await normalize()).structuredContent).toMatchObject({ changed: true, applied: true });
          expect(readFileSync(file)).toEqual(expected);
          const read = await use(client, "enpin_read", { hashlines: false });
          expect(read.structuredContent).toMatchObject({ version: await sha1(expected), bom: true, eol: to });
          expect((await normalize()).structuredContent).toMatchObject({ changed: false, applied: false });
          expect(readFileSync(file)).toEqual(expected);
          expect((await use(client, "enpin_fix", { action: "undo" })).isError).toBeUndefined();
          expect(readFileSync(file)).toEqual(input);
        }
      }
    } finally {
      await client.close();
    }
  });

  it.each(codecs)("converts from %s without consuming FEFF when keeping or removing the outer BOM", async (encoding) => {
    const client = new StdioMcpClient(dir);
    const file = path.join(dir, "motor.c");
    try {
      for (const count of [0, 1, 2]) {
        const text = "\ufeff".repeat(count) + payload + "\r\n";
        const input = encoded(encoding, text);
        for (const to of [encoding, encoding === "UTF-8" ? "UTF-16BE" : "UTF-8"] as Codec[]) {
          for (const bom of [true, false]) {
            writeFileSync(file, input);
            const expected = encoded(to, text, bom);
            const out = await use(client, "enpin_fix", { action: "convert", to, bom });
            expect(out.isError).toBeUndefined();
            expect(out.structuredContent.changed).toBe(!input.equals(expected));
            expect(readFileSync(file)).toEqual(expected);
          }
        }
      }
    } finally {
      await client.close();
    }
  });

  it("does not invent a BOM when normalizing ordinary BOM-less UTF-8", async () => {
    const client = new StdioMcpClient(dir);
    const file = path.join(dir, "motor.c");
    const input = encoded("UTF-8", payload + "\r\n", false);
    const expected = encoded("UTF-8", payload + "\n", false);
    writeFileSync(file, input);
    try {
      expect((await use(client, "enpin_fix", { action: "normalize_eol", to: "LF" })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(expected);
      const read = await use(client, "enpin_read", { hashlines: false });
      expect(read.structuredContent).toMatchObject({ version: await sha1(expected), bom: false, eol: "LF" });
    } finally {
      await client.close();
    }
  });
});

describe("Node edit honors an explicitly forced GB policy for exactly zero bytes", () => {
  const shaEmpty = "da39a3ee5e6b4b0d3255bfef95601890afd80709";
  const forceGbk = { sourceEncoding: "GBK", overrides: [{ pattern: "*.c", encoding: "GBK", force: true }] };
  const use = (client: StdioMcpClient, name: string, args: Record<string, unknown> = {}) =>
    client.request("tools/call", { name, arguments: { path: "motor.c", ...args } }).then((r) => r.result);
  const putConfig = (config: object) => writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify(config));
  const file = () => path.join(dir, "motor.c");

  it.each([
    { cfg: forceGbk, encoding: "GBK", eol: "\r\n" },
    { cfg: { sourceEncoding: "GBK", protectUtf8: false }, encoding: "UTF-8", eol: "\n" },
    { cfg: { sourceEncoding: "UTF-8", overrides: [{ pattern: "*.c", encoding: "UTF-8", force: true }] }, encoding: "UTF-8", eol: "\r\n" },
    { cfg: { sourceEncoding: "GBK" }, encoding: "UTF-8", eol: "\n" },
    { cfg: null, encoding: "UTF-8", eol: "\r\n" },
  ])("edits and undoes existing empty files with the write policy $encoding", async ({ cfg, encoding, eol }) => {
    if (cfg) putConfig(cfg);
    const abs = file();
    writeFileSync(abs, "");
    const c = new StdioMcpClient(dir);
    try {
      const read = () => use(c, "enpin_read", { hashlines: false });
      expect((await read()).structuredContent).toMatchObject({ version: shaEmpty, encoding: "UTF-8", bom: false });
      const noop = await use(c, "enpin_edit", { wholeFile: "", expectedVersion: shaEmpty });
      expect(noop.structuredContent).toMatchObject({ applied: false, changed: false, version: shaEmpty, encoding: "UTF-8" });

      const marker = "\\ No newline at end of file";
      const patch = '--- a/motor.c\n+++ b/motor.c\n@@ -0,0 +1 @@\n+// 电机\n' + marker + '\n';
      const patched = await use(c, "enpin_edit", { patch, expectedVersion: shaEmpty });
      expect(patched.structuredContent).toMatchObject({ encoding, verified: true, eol: "NONE" });
      expect(readFileSync(abs)).toEqual(iconv.encode("// 电机", encoding));
      expect((await use(c, "enpin_fix", { action: "undo", target: "motor.c" })).isError).toBeUndefined();
      expect(existsSync(abs)).toBe(true);
      expect(readFileSync(abs)).toEqual(Buffer.alloc(0));
      expect((await read()).structuredContent).toMatchObject({ version: shaEmpty, encoding: "UTF-8" });

      const wholeFile = "// 电机" + eol + "int x;" + eol;
      const edited = await use(c, "enpin_edit", { wholeFile, expectedVersion: shaEmpty });
      expect(edited.structuredContent).toMatchObject({ applied: true, verified: true, encoding, eol: eol === "\n" ? "LF" : "CRLF" });
      const expected = iconv.encode(wholeFile, encoding);
      expect(readFileSync(abs)).toEqual(expected);
      expect((await use(c, "enpin_fix", { action: "undo", target: "motor.c" })).isError).toBeUndefined();
      expect(readFileSync(abs)).toEqual(Buffer.alloc(0));
      const written = await use(c, "enpin_write", { content: wholeFile, expectedVersion: shaEmpty });
      const writeEncoding = cfg && "protectUtf8" in cfg && cfg.protectUtf8 === false ? "GBK" : encoding;
      expect(written.structuredContent).toMatchObject({ encoding: writeEncoding, verified: true });
      expect(readFileSync(abs)).toEqual(iconv.encode(wholeFile, writeEncoding));
    } finally {
      await c.close();
    }
  });

  it.each([
    { name: "forced", cfg: forceGbk, encoding: "GBK", body: "2f2f20c2a90a" },
    { name: "non-force opt-out", cfg: { sourceEncoding: "GBK", protectUtf8: false }, encoding: "UTF-8", body: "2f2f20e6bc8f0a" },
    { name: "unconfigured", cfg: null, encoding: "UTF-8", body: "2f2f20e6bc8f0a" },
  ])("round-trips text with dual-valid GBK/UTF-8 bytes under $name rules", async ({ cfg, encoding, body }) => {
    if (cfg) putConfig(cfg);
    const abs = file();
    writeFileSync(abs, "");
    const c = new StdioMcpClient(dir);
    try {
      const source = "// \u6f0f\n";
      const edited = await use(c, "enpin_edit", { wholeFile: source, expectedVersion: shaEmpty });
      expect(edited.structuredContent).toMatchObject({ applied: true, verified: true, encoding });
      expect(readFileSync(abs)).toEqual(Buffer.from(body, "hex"));
      const result = await use(c, "enpin_read", { hashlines: false });
      expect(result.structuredContent).toMatchObject({ encoding, version: edited.structuredContent.version });
      expect(result.structuredContent.text.split("\n")).toContain("// \u6f0f");
      expect((await use(c, "enpin_fix", { action: "undo", target: "motor.c" })).isError).toBeUndefined();
      expect(readFileSync(abs)).toEqual(Buffer.alloc(0));
    } finally {
      await c.close();
    }
  });

  it("does not reuse the empty UTF-8 verdict after a large GBK edit", async () => {
    putConfig(forceGbk);
    const abs = file();
    writeFileSync(abs, "");
    const c = new StdioMcpClient(dir);
    try {
      const wholeFile = "// 电机 ready for test\r\n".repeat(4096);
      const expected = iconv.encode(wholeFile, "GBK");
      expect(expected.length).toBeGreaterThanOrEqual(64 * 1024);
      expect((await use(c, "enpin_edit", { wholeFile, expectedVersion: shaEmpty })).structuredContent.encoding).toBe("GBK");
      expect(readFileSync(abs)).toEqual(expected);
      const read = await use(c, "enpin_read", { limit: 2, hashlines: false });
      expect(read.structuredContent).toMatchObject({ encoding: "GBK", kind: "config", eol: "CRLF" });
      expect(read.structuredContent.text).toContain("// 电机 ready for test");
    } finally {
      await c.close();
    }
  });

  it("keeps the unmappable and stale version guards, and does not treat a BOM file as empty", async () => {
    putConfig(forceGbk);
    const abs = file();
    writeFileSync(abs, "");
    const c = new StdioMcpClient(dir);
    try {
      const rejected = await use(c, "enpin_edit", { wholeFile: "// 电机 🚀\n", expectedVersion: shaEmpty });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent.error.code).toBe("UNMAPPABLE");
      expect(readFileSync(abs)).toEqual(Buffer.alloc(0));

      const bom = Buffer.from("efbbbf", "hex");
      writeFileSync(abs, bom);
      const stale = await use(c, "enpin_edit", { wholeFile: "// 电机\n", expectedVersion: shaEmpty });
      expect(stale.isError).toBe(true);
      expect(stale.structuredContent.error.code).toBe("STALE_VERSION");
      expect(readFileSync(abs)).toEqual(bom);

      const newer = (await use(c, "enpin_read")).structuredContent;
      const edited = await use(c, "enpin_edit", { wholeFile: "// 电机\n", expectedVersion: newer.version });
      expect(edited.structuredContent).toMatchObject({ encoding: "UTF-8", bom: true });
      expect(readFileSync(abs)).toEqual(Buffer.concat([bom, Buffer.from("// 电机\n", "utf8")]));
    } finally {
      await c.close();
    }
  });
});

describe("preferSourceOverUtf8 short-file GBK-in-UTF-8 collision defense", () => {
  it("prevents short GBK bytes that accidentally form valid UTF-8 from being hijacked when preferSourceOverUtf8=true", async () => {
    // Bytes E4 B8 AD E5 9B BD are simultaneously valid UTF-8 ("中国") and lossless GBK ("涓浗").
    const collidingBytes = iconv.encode("/* 涓浗 */\r\n", "GBK");
    const utf8WithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("// 中国\n", "utf8")]);
    const nonGbkUtf8 = Buffer.from("// 你好吗 pure utf8\n", "utf8"); // 9 UTF-8 bytes cannot form valid 2-byte GBK pairs

    // Default behavior (preferSourceOverUtf8=false): UTF-8 wins on colliding bytes.
    expect(classifyBuffer(collidingBytes, { sourceEncoding: "GBK" }).kind).toBe("utf8");

    // With preferSourceOverUtf8=true: colliding BOM-less bytes classify as GBK, while BOM and non-GBK UTF-8 stay UTF-8!
    const vGbk = classifyBuffer(collidingBytes, { sourceEncoding: "GBK", preferSourceOverUtf8: true });
    expect(vGbk.kind).toBe("cjk");
    expect(vGbk.encoding).toBe("GBK");
    expect(classifyBuffer(utf8WithBom, { sourceEncoding: "GBK", preferSourceOverUtf8: true }).kind).toBe("utf8-bom");
    expect(classifyBuffer(nonGbkUtf8, { sourceEncoding: "GBK", preferSourceOverUtf8: true }).kind).toBe("utf8");

    // End-to-end config + resolveReadPlan + resolveWritePlan + CLI check gate parity
    writeFileSync(
      path.join(dir, ".enpin.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", protectUtf8: true, preferSourceOverUtf8: true }),
    );
    const shortHeader = path.join(dir, "short.h");
    writeFileSync(shortHeader, collidingBytes);

    const readPlan = await resolveReadPlan(shortHeader, collidingBytes, true);
    expect(readPlan.encoding).toBe("GBK");
    const writePlan = await resolveWritePlan(shortHeader, "/* 涓浗更新 */\r\n", collidingBytes);
    expect(writePlan.encoding).toBe("GBK");
    expect(writePlan.reject).toBeNull();

    const cliOut = execFileSync(process.execPath, [CLI_BIN, "check", dir, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(cliOut);
    expect(parsed.ok).toBe(true);
    expect(parsed.violations).toEqual([]);
  });
});

describe("Node MCP decoded cache tracks external charset policy", () => {
  function fixture() {
    const file = path.join(dir, "dual.c");
    const config = path.join(dir, ".enpin.json");
    const original = Buffer.from("2f2f20c2a90d0a", "hex");
    const prev = '{"sourceEncoding":"GBK","preferSourceOverUtf8":false}';
    const next = '{"sourceEncoding":"GBK","preferSourceOverUtf8":true} ';
    const fixedTime = new Date("2024-03-01T12:00:00.000Z");
    writeFileSync(file, original);
    utimesSync(file, fixedTime, fixedTime);
    writeFileSync(config, prev);
    utimesSync(config, fixedTime, fixedTime);
    function replacePolicy() {
      const tmp = path.join(dir, "new-policy.tmp");
      expect(Buffer.byteLength(next)).toBe(Buffer.byteLength(prev));
      writeFileSync(tmp, next);
      utimesSync(tmp, fixedTime, fixedTime);
      renameSync(tmp, config);
      expect(statSync(config).mtimeMs).toBe(fixedTime.getTime());
    }
    return { file, original, replacePolicy };
  }

  it.each([false, true, undefined])("revalidates a warm dual-valid read after same-size policy replacement (hashlines=%s)", async (hashlines) => {
    const { file, original, replacePolicy } = fixture();
    const client = new StdioMcpClient(dir);
    try {
      const read = () => client.request("tools/call", { name: "enpin_read", arguments: { path: file, hashlines } });
      const initial = (await read()).result.structuredContent;
      expect(initial.encoding).toBe("UTF-8");
      expect(initial.text).toContain("// ©");
      replacePolicy();
      for (let i = 0; i < 3; i++) {
        const updated = (await read()).result.structuredContent;
        expect(updated).toMatchObject({ encoding: "GBK", version: initial.version, eol: "CRLF" });
        expect(updated.text).toContain("// 漏");
      }
      expect(readFileSync(file)).toEqual(original);
    } finally {
      await client.close();
    }
  });

  it("reclassifies a cached versioned edit with no intervening read after preference changes", async () => {
    const { file, original, replacePolicy } = fixture();
    const client = new StdioMcpClient(dir);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await client.request("tools/call", { name, arguments: args })).result;
    try {
      const before = await tool("enpin_read", { path: file, hashlines: false });
      expect(before.structuredContent.encoding).toBe("UTF-8");
      replacePolicy();
      // Neither a read, a grep nor a check has refreshed the warmed cache.
      const edit = await tool("enpin_edit", {
        path: file, expectedVersion: before.structuredContent.version,
        edits: [{ oldText: "//", newText: "// 电机 " }],
      });
      expect(edit.structuredContent).toMatchObject({ encoding: "GBK", eol: "CRLF", applied: true, verified: true });
      expect(readFileSync(file)).toEqual(Buffer.from("2f2f20b5e7bbfa2020c2a90d0a", "hex"));
      expect((await tool("enpin_fix", { action: "undo", target: file })).isError).toBeUndefined();
      expect(readFileSync(file)).toEqual(original);
    } finally {
      await client.close();
    }
  });
});

describe("CLI install-hook and mcp-config helpers", () => {
  it("installs a managed pre-commit hook safely without clobbering custom hooks and outputs client MCP configs", () => {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    const out = execFileSync(process.execPath, [CLI_BIN, "install-hook", "--strict-eol"], { cwd: dir, encoding: "utf8" });
    expect(out).toContain("Installed pre-commit encoding gate");

    const hookPath = path.join(dir, ".git", "hooks", "pre-commit");
    expect(existsSync(hookPath)).toBe(true);
    const script = readFileSync(hookPath, "utf8");
    expect(script).toContain("# enpin-managed-hook");
    expect(script).toContain("--staged --strict-eol");

    // Refresh the managed hook idempotently without dropping its original strict policy.
    execFileSync(process.execPath, [CLI_BIN, "install-hook", "--strict-eol"], { cwd: dir, encoding: "utf8" });
    expect(readFileSync(hookPath, "utf8")).toBe(script);
    expect(() => execFileSync(process.execPath, [CLI_BIN, "install-hook"], { cwd: dir, stdio: "pipe" }))
      .toThrow("enpin install-hook --strict-eol");
    expect(readFileSync(hookPath, "utf8")).toBe(script);

    // Custom hook without marker is protected unless --force is specified.
    writeFileSync(hookPath, "#!/bin/sh\necho custom\n");
    let refused = false;
    try {
      execFileSync(process.execPath, [CLI_BIN, "install-hook"], { cwd: dir, stdio: "pipe" });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);

    const codexCfg = execFileSync(process.execPath, [CLI_BIN, "mcp-config", "--client", "codex"], { encoding: "utf8" });
    expect(codexCfg).toContain("[mcp_servers.enpin]");
    expect(codexCfg).toContain("enpin-mcp");

    const agCfg = execFileSync(process.execPath, [CLI_BIN, "mcp-config", "--client", "antigravity"], { encoding: "utf8" });
    expect(agCfg).toContain('"mcpServers"');
    expect(agCfg).toContain("enpin-mcp");
  });
});

describe("MCP 0.3.1 seven-tool surface, hidden legacy aliases, and unchanged protections", () => {
  it("exposes strictly the 7 new tools in tools/list while hiding all legacy enpin_*/charset_* names", async () => {
    const client = new StdioMcpClient(dir);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex", version: "1.0" },
      });
      expect(init.result.instructions).toContain("read, write, edit, grep, patch, check, fix");

      const list = await client.request("tools/list");
      const tools = list.result.tools as Array<{ name: string; _meta?: Record<string, unknown> }>;
      expect(tools).toHaveLength(7);
      expect(tools.map((t) => t.name)).toEqual(["read", "write", "edit", "patch", "grep", "check", "fix"]);
      for (const name of tools.map((t) => t.name)) {
        expect(name).not.toMatch(/^(?:enpin|charset)_/);
      }
      expect(tools.filter((t) => t._meta?.["antigravity/alwaysLoad"] === true).map((t) => t.name)).toEqual([
        "read",
        "edit",
        "grep",
      ]);
      expect(MCP_TOOLS.map((t) => t.name)).toEqual(["read", "write", "edit", "patch", "grep", "check", "fix"]);
    } finally {
      await client.close();
    }
  });

  it.each(["new", "enpin", "charset"] as const)(
    "executes all 7 tools via %s names over stdio with unchanged read/write protection and structuredContent",
    async (family) => {
      const toolName = (canonical: "read" | "write" | "edit" | "patch" | "grep" | "check" | "fix"): string => {
        if (family === "new") return canonical;
        const suffix = canonical === "patch" ? "apply_patch" : canonical;
        return `${family}_${suffix}`;
      };

      const seedPath = path.join(dir, "seed.c");
      writeFileSync(seedPath, iconv.encode("// 电机初始\r\nint rpm = 100;\r\n", "GBK"));

      const client = new StdioMcpClient(dir);
      try {
        await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

        // 1. write (creates new file, returns structuredContent + version)
        const w = await client.request("tools/call", {
          name: toolName("write"),
          arguments: { path: "app.c", expectedVersion: "absent", content: "// 驱动\nint v = 1;\n// enpin_read literal\n" },
        });
        expect(w.result.isError).toBeUndefined();
        expect(w.result.structuredContent).toMatchObject({
          applied: true,
          verified: true,
          encoding: "GBK",
          eol: "CRLF",
          version: expect.stringMatching(/^[0-9a-f]{40}$/),
        });
        const v1 = w.result.structuredContent.version as string;

        // 2. read (reads literal content verbatim without rewriting 'enpin_read' inside file text)
        const r = await client.request("tools/call", {
          name: toolName("read"),
          arguments: { path: "app.c", hashlines: false },
        });
        expect(r.result.isError).toBeUndefined();
        expect(r.result.content[0].text).toContain("// enpin_read literal");
        expect(r.result.structuredContent).toMatchObject({
          version: v1,
          encoding: "GBK",
          eol: "CRLF",
          readReceipt: { version: v1 },
        });

        // 3. edit (enforces expectedVersion, rejects stale version, succeeds with valid version)
        const staleEdit = await client.request("tools/call", {
          name: toolName("edit"),
          arguments: {
            path: "app.c",
            expectedVersion: "0".repeat(40),
            edits: [{ oldText: "int v = 1;", newText: "int v = 2;" }],
          },
        });
        expect(staleEdit.result.isError).toBe(true);
        expect(staleEdit.result.structuredContent.error.code).toBe("STALE_VERSION");
        expect(staleEdit.result.structuredContent.actionHint).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);

        const e = await client.request("tools/call", {
          name: toolName("edit"),
          arguments: {
            path: "app.c",
            expectedVersion: v1,
            edits: [{ oldText: "int v = 1;", newText: "int v = 2;" }],
          },
        });
        expect(e.result.isError).toBeUndefined();
        expect(e.result.structuredContent).toMatchObject({
          applied: true,
          verified: true,
          encoding: "GBK",
          eol: "CRLF",
          mode: "edits",
        });
        const v2 = e.result.structuredContent.version as string;

        // 4. patch (new 'patch' / legacy '*_apply_patch') with expectedVersions protection
        const p = await client.request("tools/call", {
          name: toolName("patch"),
          arguments: {
            expectedVersions: { "app.c": v2 },
            patch: [
              "*** Begin Patch",
              "*** Update File: app.c",
              "@@",
              "-int v = 2;",
              "+int v = 3;",
              "*** End Patch",
            ].join("\n"),
          },
        });
        expect(p.result.isError).toBeUndefined();
        expect(p.result.structuredContent).toMatchObject({
          applied: true,
          changed: true,
          verified: true,
          batchId: expect.any(Number),
        });
        expect(iconv.decode(readFileSync(path.join(dir, "app.c")), "GBK")).toContain("int v = 3;\r\n");

        // 5. grep
        const g = await client.request("tools/call", {
          name: toolName("grep"),
          arguments: { pattern: "驱动", literal: true },
        });
        expect(g.result.isError).toBeUndefined();
        expect(g.result.content[0].text).toContain("app.c:1:");
        expect(g.result.structuredContent.status).toBe("ok");

        // 6. check
        const c = await client.request("tools/call", {
          name: toolName("check"),
          arguments: { path: "app.c" },
        });
        expect(c.result.isError).toBeUndefined();
        expect(c.result.structuredContent).toMatchObject({ ok: true, engine: "node" });

        // 7. fix (undo)
        const f = await client.request("tools/call", {
          name: toolName("fix"),
          arguments: { action: "undo", target: "app.c" },
        });
        expect(f.result.isError, JSON.stringify(f.result.content)).toBeUndefined();
        expect(f.result.structuredContent).toMatchObject({ ok: true, action: "undo", applied: true });
        expect(iconv.decode(readFileSync(path.join(dir, "app.c")), "GBK")).toContain("int v = 2;\r\n");
      } finally {
        await client.close();
      }
    },
  );

  it("preserves legacy tool names inside user paths in errors", async () => {
    const { handleRequest } = createMcpDispatcher(dir);
    const res = await handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "read", arguments: { path: "enpin_read.c" } },
    });
    const out = res?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain("enpin_read.c");
  });

  it("rejects non-existent tool aliases, updates MIXED/symbol hints to short names, and records 'apply_patch' operation for patch faults", async () => {
    const diagDir = path.join(dir, ".diag");
    const rec = new IncidentRecorder({ root: diagDir, runtime: { client: "codex", packageVersion: "0.3.1" } });
    const { handleRequest } = createMcpDispatcher(dir, undefined, { client: "codex", recorder: rec });

    // Non-existent aliases (enpin_patch, charset_patch, bare apply_patch) must fail cleanly.
    for (const badName of ["enpin_patch", "charset_patch", "apply_patch"]) {
      const res = await handleRequest({
        jsonrpc: "2.0",
        id: badName,
        method: "tools/call",
        params: { name: badName, arguments: { patch: "*** Begin Patch\n*** End Patch" } },
      });
      const out = res?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: any };
      expect(out.isError).toBe(true);
      expect(out.content[0].text).toContain(`Unknown tool: ${badName}`);
      expect(out.structuredContent.error.code).toBe("INVALID_INPUT");
    }

    // MIXED_EOL read note and missing symbol hint reference short tool names (`fix`, `grep`).
    writeFileSync(path.join(dir, "mixed.c"), Buffer.from("int a = 1;\r\nint b = 2;\n", "utf8"));
    const mixedRead = await handleRequest({
      jsonrpc: "2.0",
      id: "mixed",
      method: "tools/call",
      params: { name: "read", arguments: { path: "mixed.c" } },
    });
    expect((mixedRead?.result as any).content[0].text).toContain("fix(action='normalize_eol')");
    expect((mixedRead?.result as any).content[0].text).not.toContain("enpin_fix");

    const symMiss = await handleRequest({
      jsonrpc: "2.0",
      id: "sym",
      method: "tools/call",
      params: { name: "read", arguments: { path: "mixed.c", symbol: "Missing_Fn" } },
    });
    expect((symMiss?.result as any).content[0].text).toContain("or grep to locate it");
    expect((symMiss?.result as any).content[0].text).not.toContain("enpin_grep");

    // A reportable INTERNAL fault on `patch` must still record `operation: "apply_patch"` in diagnostics.
    const failure = vi.spyOn(patchCore, "executeApplyPatch").mockRejectedValueOnce(new Error("Injected patch failure"));
    const faultRes = await handleRequest({
      jsonrpc: "2.0",
      id: "patch-fault",
      method: "tools/call",
      params: {
        name: "patch",
        arguments: {
          patch: [
            "*** Begin Patch",
            "*** Add File: blocker/target.c",
            "+int x = 2;",
            "*** End Patch",
          ].join("\n"),
        },
      },
    }).finally(() => failure.mockRestore());
    expect((faultRes?.result as any).isError).toBe(true);
    expect((faultRes?.result as any).structuredContent.error.code).toBe("INTERNAL");
    await rec.flush();
    const incidents = await rec.list();
    expect(incidents).toHaveLength(1);
    expect(incidents[0].report).toMatchObject({ code: "INTERNAL", operation: "apply_patch" });
  });
});

describe("JSON-RPC notifications never produce replies or tool side effects", () => {
  function makeDispatcher(dir: string) {
    const rec = new IncidentRecorder({ root: path.join(dir, ".diag"), runtime: { client: "codex", packageVersion: PLUGIN_VERSION } });
    return { rec, ...createMcpDispatcher(dir, undefined, { client: "codex", recorder: rec }) };
  }

  it("answers initialize only when it carries an id; `id: null` is a request, not a notification", async () => {
    const { handleRequest } = makeDispatcher(dir);
    const params = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex" } };

    expect(await handleRequest({ jsonrpc: "2.0", method: "initialize", params })).toBeNull();

    const nullId = await handleRequest({ jsonrpc: "2.0", id: null, method: "initialize", params });
    expect(nullId?.id).toBeNull();
    expect((nullId?.result as any)?.serverInfo?.name).toBe("enpin-mcp");

    const numbered = await handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params });
    expect(numbered?.id).toBe(1);
    expect((numbered?.result as any)?.protocolVersion).toBe("2025-03-26");
  });

  it("never executes tools/call notifications while the same call with an id executes once", async () => {
    const { handleRequest, rec } = makeDispatcher(dir);
    const writeNotification = {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "write", arguments: { path: "must-not-exist.txt", content: "side effect\n" } },
    };

    expect(await handleRequest(writeNotification)).toBeNull();
    expect(existsSync(path.join(dir, "must-not-exist.txt"))).toBe(false);

    // Malformed notifications are silent too: no -32602 replies, no fault records.
    expect(await handleRequest({ jsonrpc: "2.0", method: "tools/call", params: { name: "enpin_patch", arguments: {} } })).toBeNull();
    expect(await handleRequest({ jsonrpc: "2.0", method: "tools/call", params: { name: "write", arguments: [] } })).toBeNull();

    const res = await handleRequest({ ...writeNotification, id: 7 });
    expect(res?.id).toBe(7);
    expect((res?.result as any)?.isError).toBeUndefined();
    expect(readFileSync(path.join(dir, "must-not-exist.txt"), "utf8")).toBe("side effect\n");

    await rec.flush();
    expect(await rec.list()).toHaveLength(0);
  });
});

describe("Tool error texts open with a machine-readable [CODE; outcome] tag", () => {
  function makeDispatcher(dir: string) {
    const rec = new IncidentRecorder({ root: path.join(dir, ".diag"), runtime: { client: "codex", packageVersion: PLUGIN_VERSION } });
    return { rec, ...createMcpDispatcher(dir, undefined, { client: "codex", recorder: rec }) };
  }
  const call = (handleRequest: ReturnType<typeof createMcpDispatcher>["handleRequest"], args: Record<string, unknown>) =>
    handleRequest({ jsonrpc: "2.0", id: "t", method: "tools/call", params: { name: "read", arguments: args } });

  it("tags a single-path read of a missing file as [NOT_FOUND; not_applied] like Rust", async () => {
    const { handleRequest } = makeDispatcher(dir);
    const res = await call(handleRequest, { path: "does-not-exist.txt" });
    const out = res?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: any };
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/^\[NOT_FOUND; not_applied\] ENOENT: no such file or directory/);
    expect(out.structuredContent).toMatchObject({ error: { code: "NOT_FOUND" }, outcome: "not_applied", applied: false, verified: false, committed: false });
  });

  it("tags each failed member of a paths[] batch and never double-tags an already tagged message", async () => {
    const { handleRequest } = makeDispatcher(dir);
    writeFileSync(path.join(dir, "present.txt"), "here\n", "utf8");

    const batch = await call(handleRequest, { paths: ["present.txt", "missing-a.txt", "missing-b.txt"] });
    const text = (batch?.result as any).content[0].text as string;
    expect(text).toContain("=== missing-a.txt [ERROR] ===\n[NOT_FOUND; not_applied] ");
    expect(text).toContain("=== missing-b.txt [ERROR] ===\n[NOT_FOUND; not_applied] ");
    expect(text).toContain("=== present.txt ===\nhere");

    // Messages produced with a tag keep exactly one.
    const twice = await call(handleRequest, { path: "present.txt", paths: ["present.txt"] });
    const tagged = (twice?.result as any).content[0].text as string;
    expect(tagged.match(/^\[INVALID_INPUT; not_applied\] Supply either path/)).not.toBeNull();
    expect(tagged.match(/\[INVALID_INPUT; not_applied\]/g)).toHaveLength(1);

    // Binary targets carry the envelope code in the text as well.
    writeFileSync(path.join(dir, "nul.bin"), Buffer.from("a\0b\n", "utf8"));
    const binary = await call(handleRequest, { path: "nul.bin" });
    expect((binary?.result as any).content[0].text).toMatch(/^\[BINARY_FILE; not_applied\] .*contains NUL bytes/);
    expect((binary?.result as any).structuredContent.error.code).toBe("BINARY_FILE");
  });

  it("tags fix(action=undo) failures with the envelope code and outcome", async () => {
    const { handleRequest } = makeDispatcher(dir);
    const res = await handleRequest({
      jsonrpc: "2.0",
      id: "undo",
      method: "tools/call",
      params: { name: "fix", arguments: { action: "undo" } },
    });
    const out = res?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: any };
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/^\[NOT_FOUND; not_applied\] /);
    expect(out.structuredContent).toMatchObject({ action: "undo", outcome: "not_applied", applied: false, error: { code: "NOT_FOUND" } });
  });
});
