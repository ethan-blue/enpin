// Differential regressions for the v0.2.1 external review: every counterexample runs against the Node
// reference and the native Rust core, and both must agree. Rust cases skip cleanly when the binary is not
// built unless ENPIN_REQUIRE_RUST=1 demands it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { IncidentRecorder } from "../src/diagnostics/incidents";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Release gate: ENPIN_*_MCP_BIN point these at the backends inside the candidate npm package.
const NODE_MCP_BIN = process.env.ENPIN_NODE_MCP_BIN ?? path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");
const RUST_MCP_BIN = process.env.ENPIN_RUST_MCP_BIN ?? path.join(REPO_ROOT, "rust", "target", "release", process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp");

export class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string) {
    this.proc = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w(msg); }
      }
    });
  }
  request(method: string, params?: Record<string, unknown>): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }
  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }
  sendRaw(obj: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }
  async call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; structured: any }> {
    const res = await this.request("tools/call", { name, arguments: args });
    const r = res.result ?? res;
    return {
      text: r?.content?.[0]?.text ?? JSON.stringify(res.error ?? r),
      isError: r?.isError === true || res.error !== undefined,
      structured: r?.structuredContent ?? res.error ?? null,
    };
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
if (REQUIRE_RUST && !HAS_RUST) {
  throw new Error(`ENPIN_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);
}

it.skipIf(!HAS_RUST)("records a native parse failure locally without retaining the request", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "enpin-native-diagnostic-"));
  try {
    const invalid = '{"private-fixture-marker":';
    for (const enabled of ["0", "1", "1"]) {
      const child = spawnSync(RUST_MCP_BIN, ["--client", "codex"], {
        cwd: root, input: invalid + "\n", encoding: "utf8", windowsHide: true,
        env: { ...process.env, ENPIN_DIAGNOSTICS: enabled, ENPIN_DIAGNOSTICS_DIR: root },
      });
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout).error.code).toBe(-32700);
      const recorder = new IncidentRecorder({ root });
      const rows = await recorder.list();
      if (enabled === "0") {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toHaveLength(1);
        expect(rows[0].report).toMatchObject({ code: "MCP_PROTOCOL_ERROR", backend: "rust-native", client: "codex", phase: "transport" });
        const files = readdirSync(path.join(root, "native"));
        expect(files).toHaveLength(1);
        expect(readFileSync(path.join(root, "native", files[0]), "utf8")).not.toContain("private-fixture-marker");
      }
    }
    expect(await new IncidentRecorder({ root }).clear()).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

type Backend = { id: string; start: (cwd: string) => Promise<JsonRpcClient> };
const backends: Backend[] = [
  { id: "node", start: async (cwd) => new JsonRpcClient(process.execPath, [NODE_MCP_BIN, "--cwd", cwd], cwd) },
  ...(HAS_RUST ? [{ id: "rust", start: async (cwd: string) => new JsonRpcClient(RUST_MCP_BIN, ["--cwd", cwd], cwd) }] : []),
];

const gbk = (t: string) => iconv.encode(t, "GBK");
const GBK_BODY = "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 1; }\r\n";

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "enpin-v21-review-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

for (const backend of backends) {
  describe(`${backend.id}: v0.2.1 review counterexamples`, () => {
    let client: JsonRpcClient;
    beforeEach(async () => { client = await backend.start(dir); await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }); });
    afterEach(async () => { await client?.close(); });

    it.each(["UTF-16LE", "UTF-16BE"])("writes a new %s file that the same backend can read and write again", async (encoding) => {
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding, newFileLineEnding: "CRLF" }));
      const args = { path: "new.txt", content: "// 控制\nvalue=17", expectedVersion: "absent" };
      const file = path.join(dir, args.path);
      const initial = await client.call("enpin_write", args);
      expect(initial.isError, initial.text).toBe(false);
      const before = iconv.encode("// 控制\r\nvalue=17", encoding, { addBOM: true });
      expect(readFileSync(file)).toEqual(before);
      expect(initial.structured).toMatchObject({ applied: true, verified: true, bom: true, encoding, bytesOnDisk: before.length, undoId: expect.any(Number) });
      const read = await client.call("enpin_read", { path: args.path });
      expect(read.isError, read.text).toBe(false);
      expect(read.structured).toMatchObject({ version: initial.structured.version, text: expect.stringContaining("// 控制") });
      const changed = await client.call("enpin_write", { ...args, content: args.content.replace("17", "29"), expectedVersion: read.structured.version });
      expect(changed.isError, changed.text).toBe(false);
      expect(readFileSync(file)).toEqual(iconv.encode("// 控制\r\nvalue=29", encoding, { addBOM: true }));
    });

    it.each([false, true])("uses the first matching override on equal specificity (first force=%s)", async (force) => {
      const file = path.join(dir, "a.c");
      const before = gbk(GBK_BODY);
      writeFileSync(file, before);
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
        sourceEncoding: "GBK", writeEncoding: "UTF-8",
        overrides: [{ pattern: "*.c", encoding: "GBK", force }, { pattern: "?.c", encoding: "GBK", force: !force }],
      }));
      const changed = GBK_BODY.replace("a + 1", "a + 2");
      const result = await client.call("enpin_write", { path: file, content: changed });
      expect(result.isError, result.text).toBe(!force);
      expect(readFileSync(file)).toEqual(force ? Buffer.from(changed) : before);
    });

    it("resumes ordered pages across file and encoding boundaries without dropping hits", async () => {
      mkdirSync(path.join(dir, "a"));
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
      writeFileSync(path.join(dir, "a", "next.c"), gbk("// 电机\r\n// 控制\r\n"));
      writeFileSync(path.join(dir, "a-first.txt"), "// 控制\n");
      writeFileSync(path.join(dir, "z.txt"), "// 电机\n// no\n// 控制\n");
      const args = { patterns: ["电机", "控制"], limit: 2 };
      const fetched: string[] = [];
      let page = {};
      for (let i = 0; i < 3; i++) {
        const result = await client.call("enpin_grep", { ...args, page });
        expect(result.isError, result.text).toBe(false);
        fetched.push(...result.text.split("\n").filter((line) => /:[0-9]+:/.test(line)));
        if (i === 2) expect(result.structured.nextCursor).toBeUndefined();
        else expect(result.structured.nextCursor).toMatchObject({ afterPath: expect.any(String), afterLine: expect.any(Number) });
        page = result.structured.nextCursor;
      }
      expect(fetched).toEqual([
        "a-first.txt:1: // 控制", "a/next.c:1: // 电机", "a/next.c:2: // 控制", "z.txt:1: // 电机", "z.txt:3: // 控制",
      ]);
      const invalid = await client.call("enpin_grep", { ...args, page: { afterPath: "z.txt" } });
      expect(invalid.isError).toBe(true);
    });

    it("merges literal patterns without duplicate hits or losing regular expression metacharacters", async () => {
      writeFileSync(path.join(dir, "one.c"), gbk("// 控制 a.b\r\n// axb\r\n// 控制\r\n"));
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
      const result = await client.call("enpin_grep", { patterns: ["控制", "a.b"], path: "one.c" });
      expect(result.isError, result.text).toBe(false);
      expect(result.text).toBe("one.c:1: // 控制 a.b\none.c:3: // 控制");
      expect(result.structured.text).toBe(result.text);
      const invalid = await client.call("enpin_grep", { pattern: "one", patterns: ["two"] });
      expect(invalid.isError).toBe(true);
    });

    it("rejects wrong-typed, out-of-enum and unknown arguments before any side effect", async () => {
      const file = path.join(dir, "motor.c");
      writeFileSync(file, gbk(GBK_BODY));
      const before = readFileSync(file);
      const invalid: [string, Record<string, unknown>][] = [
        ["enpin_fix", { action: "normalize_eol", to: "LF", dryRun: "true", path: "motor.c" }],
        ["enpin_fix", { action: "normalize_eol", to: "banana", path: "motor.c" }],
        ["enpin_fix", { action: "normalize_eol", to: "LF", path: "motor.c", unexpected: 1 }],
        ["enpin_fix", { action: "reencode", path: "motor.c" }],
        ["enpin_grep", { pattern: "Motor", limit: "10" }],
        ["enpin_grep", { pattern: "Motor", ignoreCase: "yes" }],
        ["enpin_grep", { pattern: 42 }],
        ["enpin_edit", { path: "motor.c", edits: [{ oldText: "a + 1", newText: 2 }] }],
        ["enpin_edit", { path: "motor.c", edits: "a + 1" }],
        ["enpin_write", { path: "motor.c", content: null }],
        ["enpin_read", { paths: "motor.c" }],
      ];
      for (const [tool, args] of invalid) {
        const r = await client.call(tool, args);
        expect(r.isError, `${tool} ${JSON.stringify(args)} -> ${r.text}`).toBe(true);
        expect(r.text).toContain("INVALID_INPUT");
        expect(r.text).toContain("not_applied");
      }
      // No invalid call touched the bytes, left a temporary file, or recorded an undo entry.
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(readdirSync(dir).filter((n) => n.includes(".tmp"))).toEqual([]);
      const undo = await client.call("enpin_fix", { action: "undo", dryRun: true });
      expect(undo.isError).toBe(true);
    });

    it("keeps a migration intent without force refused, and honours an explicit force override", async () => {
      mkdirSync(path.join(dir, "legacy"));
      const file = path.join(dir, "legacy", "motor.c");
      writeFileSync(file, gbk(GBK_BODY));
      const before = readFileSync(file);
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "UTF-8" }));

      const refused = await client.call("enpin_write", { path: file, content: GBK_BODY.replace("a + 1", "a + 2") });
      expect(refused.isError, refused.text).toBe(true);
      expect(refused.text).toContain("GATE3_REJECTED");
      expect(readFileSync(file).equals(before)).toBe(true);

      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
        sourceEncoding: "GBK", writeEncoding: "UTF-8", overrides: [{ pattern: "*.c", encoding: "GBK", force: true }],
      }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const forced = await client.call("enpin_write", { path: file, content: GBK_BODY.replace("a + 1", "a + 2") });
      expect(forced.isError, forced.text).toBe(false);
      expect(readFileSync(file)).toEqual(Buffer.from(GBK_BODY.replace("a + 1", "a + 2"), "utf8"));
    });

    it("follows an override's own encoding when the root declares no migration intent", async () => {
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({
        sourceEncoding: "GB18030", overrides: [{ pattern: "*.txt", encoding: "Big5" }],
      }));
      const file = path.join(dir, "note.txt");
      const r = await client.call("enpin_write", { path: file, content: "繁體註解\r\n" });
      expect(r.isError, r.text).toBe(false);
      expect(readFileSync(file)).toEqual(iconv.encode("繁體註解\r\n", "Big5"));
    });

    it("applies the unmappable policies and new-file line endings identically", async () => {
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "escape", newFileLineEnding: "CRLF" }));
      const escaped = await client.call("enpin_write", { path: path.join(dir, "a.c"), content: "// 中文 🚀 ok\n" });
      expect(escaped.isError, escaped.text).toBe(false);
      expect(readFileSync(path.join(dir, "a.c"))).toEqual(gbk("// 中文 \\ud83d\\ude80 ok\r\n"));

      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "drop-to-gb18030" }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const dropped = await client.call("enpin_write", { path: path.join(dir, "b.c"), content: "// 中文𠀀 ok\n" });
      expect(dropped.isError, dropped.text).toBe(false);
      expect(readFileSync(path.join(dir, "b.c"))).toEqual(iconv.encode("// 中文𠀀 ok\n", "GB18030"));

      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const strict = await client.call("enpin_write", { path: path.join(dir, "c.c"), content: "// 🚀\n" });
      expect(strict.isError).toBe(true);
      expect(existsSync(path.join(dir, "c.c"))).toBe(false);
    });

    it("serves fresh text after a same-length external edit with a restored mtime, and still refuses the stale write", async () => {
      const file = path.join(dir, "pos.c");
      writeFileSync(file, "int position = 100;\r\n");
      const first = await client.call("enpin_read", { path: file, callerId: "reader" });
      expect(first.structured.version).toMatch(/^[0-9a-f]{40}$/);
      const stamp = statSync(file).mtime;
      writeFileSync(file, "int position = 200;\r\n");
      utimesSync(file, stamp, stamp);
      const second = await client.call("enpin_read", { path: file, callerId: "reader" });
      expect(second.text).toContain("int position = 200;");
      expect(second.structured.version).not.toBe(first.structured.version);
      const stale = await client.call("enpin_write", { path: file, content: "int position = 300;\r\n", expectedVersion: first.structured.version, callerId: "reader" });
      expect(stale.isError).toBe(true);
      expect(stale.text).toContain("STALE");
      expect(readFileSync(file, "utf8")).toBe("int position = 200;\r\n");
    });

    it.skipIf(process.platform === "win32")("keeps the original POSIX permission bits across a replacement", async () => {
      const file = path.join(dir, "run.sh");
      writeFileSync(file, "echo one\n");
      chmodSync(file, 0o750);
      const r = await client.call("enpin_write", { path: file, content: "echo two\n" });
      expect(r.isError, r.text).toBe(false);
      expect(statSync(file).mode & 0o777).toBe(0o750);
    });

    it("still honours the documented LLM coercions: JSON-string arrays and single-object edits", async () => {
      const file = path.join(dir, "drv.c");
      writeFileSync(file, gbk("// 驱动初始化\r\nint drv_init(void) { return 0; }\r\n"));
      const read = await client.call("enpin_read", { file_path: "drv.c", ranges: "[[2,2]]" });
      expect(read.isError, read.text).toBe(false);
      expect(read.text).toContain("int drv_init(void)");
      expect(read.text).not.toContain("驱动初始化");
      const edit = await client.call("enpin_edit", { file_path: "drv.c", edits: { oldText: "return 0;", newText: "return 1; // 完成" } });
      expect(edit.isError, edit.text).toBe(false);
      expect(iconv.decode(readFileSync(file), "GBK")).toContain("return 1; // 完成 }\r\n");
      const bad = await client.call("enpin_edit", { file_path: "drv.c", edits: "not json" });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("INVALID_INPUT");
    });

    it("keeps a UTF-8 file in UTF-8 inside a GBK tree unless force asks for conversion, and refuses a BOM into GB", async () => {
      writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
      const file = path.join(dir, "u8.c");
      writeFileSync(file, Buffer.from("// 中文 utf8\r\nint a = 1;\r\n", "utf8"));
      const kept = await client.call("enpin_edit", { path: file, edits: [{ oldText: "int a = 1;", newText: "int a = 2;" }] });
      expect(kept.isError, kept.text).toBe(false);
      expect(readFileSync(file)).toEqual(Buffer.from("// 中文 utf8\r\nint a = 2;\r\n", "utf8"));
      const bom = await client.call("enpin_write", { path: path.join(dir, "gb.c"), content: "\ufeff中文\n" });
      expect(bom.isError, bom.text).toBe(true);
      expect(existsSync(path.join(dir, "gb.c"))).toBe(false);
    });

    it("rejects empty and over-limit patterns[] with INVALID_INPUT", async () => {
      writeFileSync(path.join(dir, "p.c"), "alpha\nbeta\n");
      const emptyRes = await client.call("enpin_grep", { patterns: [] });
      expect(emptyRes.isError).toBe(true);
      expect(emptyRes.text).toContain("INVALID_INPUT");

      const tooMany = Array.from({ length: 17 }, (_, i) => `pat_${i}`);
      const overRes = await client.call("enpin_grep", { patterns: tooMany });
      expect(overRes.isError).toBe(true);
      expect(overRes.text).toContain("INVALID_INPUT");
    });

    it("matches page pagination identically across warm index and bypassIndex including subdirs and >2MB files", async () => {
      mkdirSync(path.join(dir, "sub"), { recursive: true });
      writeFileSync(path.join(dir, "outside.c"), gbk("// HIT_TOKEN 外部\r\nint out = 1;\r\n"));
      writeFileSync(path.join(dir, "sub", "a.c"), gbk("// HIT_TOKEN 一\r\nint x = 0;\r\n// HIT_TOKEN 二\r\n// HIT_TOKEN 三\r\n"));
      writeFileSync(path.join(dir, "sub", "b.c"), "int HIT_TOKEN_B1 = 1;\nint ok = 2;\nint HIT_TOKEN_B2 = 3;\n", "utf8");
      const bigPadding = "// filler line\n".repeat(145_000);
      writeFileSync(path.join(dir, "sub", "big.c"), `${bigPadding}// HIT_TOKEN_BIG_1\n// HIT_TOKEN_BIG_2\n`, "utf8");

      const collectAllPages = async (bypassIndex: boolean) => {
        const lines: string[] = [];
        const cursors: Array<Record<string, unknown> | undefined> = [];
        let page: Record<string, unknown> = {};
        for (let guard = 0; guard < 16; guard++) {
          const res = await client.call("enpin_grep", {
            pattern: "HIT_TOKEN",
            path: "sub",
            limit: 2,
            page,
            bypassIndex,
          });
          expect(res.isError, res.text).toBe(false);
          const body = res.text.split("\n\n[")[0];
          if (body && body !== "No matches found") {
            lines.push(...body.split(/\r?\n/).filter(Boolean));
          }
          const next = res.structured?.nextCursor;
          cursors.push(next);
          if (!next) break;
          page = next;
        }
        return { lines, cursors };
      };

      const warmSeed = await client.call("enpin_grep", { pattern: "HIT_TOKEN", path: "sub" });
      expect(warmSeed.isError, warmSeed.text).toBe(false);
      expect(warmSeed.text).not.toContain("outside.c");

      const warm = await collectAllPages(false);
      const cold = await collectAllPages(true);
      expect(warm.lines).toEqual(cold.lines);
      expect(warm.cursors).toEqual(cold.cursors);
      expect(warm.lines).toHaveLength(7);
      expect(warm.lines.some((l) => l.startsWith("a.c:"))).toBe(true);
      expect(warm.lines.some((l) => l.startsWith("b.c:"))).toBe(true);
      expect(warm.lines.some((l) => l.startsWith("big.c:"))).toBe(true);
    });
  });
}

describe.skipIf(!HAS_RUST)("cross-backend agreement", () => {
  it("returns the same INVALID_INPUT decision for every invalid argument on both backends", async () => {
    const node = await backends[0].start(dir);
    const rust = backends[1] ? await backends[1].start(dir) : null;
    try {
      if (!rust) return;
      await node.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const probes: [string, Record<string, unknown>][] = [
        ["enpin_fix", { action: "normalize_eol", to: "LF", dryRun: "true", path: "x.c" }],
        ["enpin_fix", { action: "normalize_eol", to: "banana", path: "x.c" }],
      ];
      for (const [tool, args] of probes) {
        const a = await node.call(tool, args);
        const b = await rust.call(tool, args);
        expect(b.isError).toBe(a.isError);
        expect(b.text.replace(/\s+/g, " ").trim()).toBe(a.text.replace(/\s+/g, " ").trim());
      }
    } finally {
      await node.close();
      await rust?.close();
    }
  });
});
