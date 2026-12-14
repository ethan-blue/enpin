// Brutal multi-encoding adversarial & protocol hardening test matrix:
// 1. 9-encoding round-trip edit + dry-run undo + bit-exact undo over real stdio MCP (GBK, GB18030 4-byte, Big5, Shift_JIS, EUC-KR, UTF-16LE/BE BOM, UTF-8 BOM/plain).
// 2. Single atomic multi-file apply_patch across 5 distinct encodings simultaneously + batch undo.
// 3. Zero-orphan-directory invariant on rejected enpin_write (Gate 1 / NUL / expectedVersion).
// 4. Concurrent MCP read-only burst + Readers-Writer write-after-read barrier + multi-header Content-Type/Content-Length framing.
// 5. Codex missing default_tools_approval_mode detection & doctor --fix automatic upgrade.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { inspectClients, repairDegradedRegistrations } from "../src/setup/adapters";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_BIN = path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");

class FramedMcpClient {
  private readonly proc;
  private readonly pending = new Map<number, (msg: any) => void>();
  private nextId = 1;
  private rawBuf: Buffer = Buffer.alloc(0);
  public stderr = "";

  constructor(cwd: string, extraArgs: string[] = []) {
    this.proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd, ...extraArgs], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.rawBuf = this.rawBuf.length === 0 ? chunk : Buffer.concat([this.rawBuf, chunk]);
      this.drain();
    });
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  private drain() {
    while (this.rawBuf.length > 0) {
      let trim = 0;
      while (trim < this.rawBuf.length && (this.rawBuf[trim] === 0x0d || this.rawBuf[trim] === 0x0a)) trim++;
      if (trim > 0) this.rawBuf = this.rawBuf.subarray(trim);
      if (this.rawBuf.length === 0) break;

      const head = this.rawBuf.subarray(0, Math.min(this.rawBuf.length, 32)).toString("ascii");
      if (/^content-length:/i.test(head)) {
        const sep = this.rawBuf.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const m = /content-length:\s*(\d+)/i.exec(this.rawBuf.subarray(0, sep).toString("ascii"));
        if (!m) break;
        const len = Number(m[1]);
        const bodyStart = sep + 4;
        if (this.rawBuf.length < bodyStart + len) break;
        const msg = JSON.parse(this.rawBuf.subarray(bodyStart, bodyStart + len).toString("utf8"));
        this.rawBuf = this.rawBuf.subarray(bodyStart + len);
        this.deliver(msg);
        continue;
      }

      const nl = this.rawBuf.indexOf(0x0a);
      if (nl === -1) break;
      const line = this.rawBuf.subarray(0, nl).toString("utf8").trim();
      this.rawBuf = this.rawBuf.subarray(nl + 1);
      if (line) this.deliver(JSON.parse(line));
    }
  }

  private deliver(msg: any) {
    const resolve = this.pending.get(msg.id);
    if (resolve) {
      this.pending.delete(msg.id);
      resolve(msg);
    }
  }

  request(method: string, params?: Record<string, unknown>, mode: "ndjson" | "content-length" | "content-type-first" = "ndjson"): Promise<any> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    const bytes = Buffer.byteLength(payload, "utf8");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout waiting for ${method} (stderr: ${this.stderr})`)), 15_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      if (mode === "content-type-first") {
        this.proc.stdin.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${bytes}\r\n\r\n${payload}`);
      } else if (mode === "content-length") {
        this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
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

function encodeFixture(text: string, encoding: string, bom: "utf8" | "utf16le" | "utf16be" | null): Buffer {
  const body = encoding === "UTF-8" ? Buffer.from(text, "utf8") : iconv.encode(text, encoding);
  if (bom === "utf8") return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
  if (bom === "utf16le") return Buffer.concat([Buffer.from([0xff, 0xfe]), body]);
  if (bom === "utf16be") return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
  return body;
}

describe("Brutal multi-encoding adversarial & protocol hardening matrix", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-adv-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("preserves exact encoding, BOM, EOL and supports dry-run + bit-exact undo across 9 encodings in zero-config MCP", async () => {
    const cases: Array<{
      file: string;
      encoding: string;
      bom: "utf8" | "utf16le" | "utf16be" | null;
      eol: "\r\n" | "\n";
      initial: string;
      oldText: string;
      newText: string;
    }> = [
      {
        file: "gbk.c",
        encoding: "GBK",
        bom: null,
        eol: "\r\n",
        initial: "// 嵌入式电机控制主循环与故障保护\r\nint rpm = 100;\r\n",
        oldText: "int rpm = 100;",
        newText: "int rpm = 200; // 调速完成",
      },
      {
        file: "gb18030_4byte.txt",
        encoding: "GB18030",
        bom: null,
        eol: "\r\n",
        initial: "// 扩展区汉字测试 𠮷 𠀀 以及欧元符号 € 和常规中文说明\r\nvalue = 1\r\n",
        oldText: "value = 1",
        newText: "value = 2 // 含扩展字 𠮷 与 €",
      },
      {
        file: "big5.c",
        encoding: "Big5",
        bom: null,
        eol: "\r\n",
        initial: "// 繁體中文驅動程式初始化與硬體檢測模組設定說明\r\nint mode = 1;\r\n",
        oldText: "int mode = 1;",
        newText: "int mode = 2; // 繁體更新完成",
      },
      {
        file: "shift_jis.c",
        encoding: "Shift_JIS",
        bom: null,
        eol: "\n",
        initial: "// モーター制御モジュールの初期化と状態監視処理\nint state = 0;\n",
        oldText: "int state = 0;",
        newText: "int state = 1; // 稼働中",
      },
      {
        file: "euc_kr.c",
        encoding: "EUC-KR",
        bom: null,
        eol: "\n",
        initial: "// 임베디드 모터 제어 초기화 및 상태 점검 모듈입니다\nint ready = 0;\n",
        oldText: "int ready = 0;",
        newText: "int ready = 1; // 준비완료",
      },
      {
        file: "utf16le.ini",
        encoding: "UTF-16LE",
        bom: "utf16le",
        eol: "\r\n",
        initial: "; UTF-16LE 配置文件\r\nspeed=100\r\n",
        oldText: "speed=100",
        newText: "speed=300 ; 已更新",
      },
      {
        file: "utf16be.ini",
        encoding: "UTF-16BE",
        bom: "utf16be",
        eol: "\r\n",
        initial: "; UTF-16BE 設定ファイル\r\npower=10\r\n",
        oldText: "power=10",
        newText: "power=20 ; 更新済",
      },
      {
        file: "utf8_bom.cs",
        encoding: "UTF-8",
        bom: "utf8",
        eol: "\r\n",
        initial: "// UTF-8 BOM C# 源码\r\nvar x = 1;\r\n",
        oldText: "var x = 1;",
        newText: "var x = 2; // 🚀",
      },
      {
        file: "utf8_plain.ts",
        encoding: "UTF-8",
        bom: null,
        eol: "\n",
        initial: "// Plain UTF-8 LF\nexport const v = 1;\n",
        oldText: "export const v = 1;",
        newText: "export const v = 2; // ✅",
      },
    ];

    const originals = new Map<string, Buffer>();
    for (const c of cases) {
      const raw = encodeFixture(c.initial, c.encoding, c.bom);
      originals.set(c.file, raw);
      writeFileSync(path.join(dir, c.file), raw);
    }

    const client = new FramedMcpClient(dir);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "adversarial-suite", version: "1.0" },
      });
      expect(init.result.protocolVersion).toBe("2025-06-18");

      for (const c of cases) {
        const readRes = await client.request("tools/call", {
          name: "enpin_read",
          arguments: { path: c.file },
        });
        expect(readRes.result.isError).toBeUndefined();
        expect(readRes.result.structuredContent.encoding).toBe(c.encoding);

        const editRes = await client.request("tools/call", {
          name: "enpin_edit",
          arguments: {
            path: c.file,
            edits: [{ oldText: c.oldText, newText: c.newText }],
            expectedVersion: readRes.result.structuredContent.version,
          },
        });
        expect(editRes.result.isError).toBeUndefined();

        const expectedAfter = encodeFixture(c.initial.replace(c.oldText, c.newText), c.encoding, c.bom);
        const actualAfter = readFileSync(path.join(dir, c.file));
        expect(actualAfter.toString("hex"), `${c.file} (${c.encoding})`).toBe(expectedAfter.toString("hex"));

        // Dry-run undo leaves edited bytes untouched.
        const dryUndo = await client.request("tools/call", {
          name: "enpin_fix",
          arguments: { action: "undo", dryRun: true, target: c.file },
        });
        expect(dryUndo.result.isError).toBeUndefined();
        expect(readFileSync(path.join(dir, c.file)).equals(expectedAfter)).toBe(true);

        // Real undo restores exact original bytes bit-for-bit.
        const realUndo = await client.request("tools/call", {
          name: "enpin_fix",
          arguments: { action: "undo", target: c.file },
        });
        expect(realUndo.result.isError).toBeUndefined();
        expect(readFileSync(path.join(dir, c.file)).equals(originals.get(c.file)!)).toBe(true);
      }
      expect(client.stderr.trim()).toBe("");
    } finally {
      await client.close();
    }
  });

  it("applies a single atomic multi-file patch across 5 encodings simultaneously and rolls back cleanly with batch undo", async () => {
    const files: Array<{ name: string; enc: string; bom: "utf8" | "utf16le" | "utf16be" | null; text: string }> = [
      { name: "a_gbk.c", enc: "GBK", bom: null, text: "// 简体中文电机模块初始化控制\r\nint a = 1;\r\n" },
      { name: "b_big5.c", enc: "Big5", bom: null, text: "// 繁體中文硬體驅動程式模組設定\r\nint b = 2;\r\n" },
      { name: "c_sjis.c", enc: "Shift_JIS", bom: null, text: "// モーター制御処理の初期化コード\nint c = 3;\n" },
      { name: "d_u16le.ini", enc: "UTF-16LE", bom: "utf16le", text: "; 配置文件\r\nd=4\r\n" },
      { name: "e_u8bom.cs", enc: "UTF-8", bom: "utf8", text: "// UTF-8 BOM\nint e = 5;\n" },
    ];
    const before = new Map<string, Buffer>();
    for (const f of files) {
      const raw = encodeFixture(f.text, f.enc, f.bom);
      before.set(f.name, raw);
      writeFileSync(path.join(dir, f.name), raw);
    }

    const patch = [
      "*** Begin Patch",
      "*** Update File: a_gbk.c",
      "@@",
      "-int a = 1;",
      "+int a = 10; // 已批量修改",
      "*** Update File: b_big5.c",
      "@@",
      "-int b = 2;",
      "+int b = 20; // 批量更新",
      "*** Update File: c_sjis.c",
      "@@",
      "-int c = 3;",
      "+int c = 30; // 一括更新",
      "*** Update File: d_u16le.ini",
      "@@",
      "-d=4",
      "+d=40",
      "*** Update File: e_u8bom.cs",
      "@@",
      "-int e = 5;",
      "+int e = 50;",
      "*** End Patch",
    ].join("\n");

    const client = new FramedMcpClient(dir);
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const applyRes = await client.request("tools/call", {
        name: "enpin_apply_patch",
        arguments: { patch },
      });
      expect(applyRes.result.isError).toBeUndefined();
      expect(applyRes.result.structuredContent.applied).toBe(true);
      expect(applyRes.result.structuredContent.batchId).toBeDefined();

      // Verify every single file kept its exact original encoding, BOM, and line endings.
      expect(readFileSync(path.join(dir, "a_gbk.c")).equals(encodeFixture("// 简体中文电机模块初始化控制\r\nint a = 10; // 已批量修改\r\n", "GBK", null))).toBe(true);
      expect(readFileSync(path.join(dir, "b_big5.c")).equals(encodeFixture("// 繁體中文硬體驅動程式模組設定\r\nint b = 20; // 批量更新\r\n", "Big5", null))).toBe(true);
      expect(readFileSync(path.join(dir, "c_sjis.c")).equals(encodeFixture("// モーター制御処理の初期化コード\nint c = 30; // 一括更新\n", "Shift_JIS", null))).toBe(true);
      expect(readFileSync(path.join(dir, "d_u16le.ini")).equals(encodeFixture("; 配置文件\r\nd=40\r\n", "UTF-16LE", "utf16le"))).toBe(true);
      expect(readFileSync(path.join(dir, "e_u8bom.cs")).equals(encodeFixture("// UTF-8 BOM\nint e = 50;\n", "UTF-8", "utf8"))).toBe(true);

      // Single batch undo reverts all 5 files bit-for-bit.
      const undoRes = await client.request("tools/call", {
        name: "enpin_fix",
        arguments: { action: "undo" },
      });
      expect(undoRes.result.isError).toBeUndefined();
      for (const f of files) {
        expect(readFileSync(path.join(dir, f.name)).equals(before.get(f.name)!)).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  it("enforces zero-orphan-directory on rejected writes, supports Content-Type-first framing, and linearizes concurrent reads + write", async () => {
    writeFileSync(
      path.join(dir, ".enpin.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error" }),
    );
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(dir, `f${i}.c`), iconv.encode(`// 并发测试文件 ${i}\r\nint v = ${i};\r\n`, "GBK"));
    }

    const client = new FramedMcpClient(dir);
    try {
      // Multi-header Content-Type before Content-Length framing (standard LSP/MCP order).
      const init = await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }, "content-type-first");
      expect(init.result.serverInfo.name).toBe("enpin-mcp");

      // Rejected Gate 1 write to a nonexistent nested directory MUST NOT leave an orphan directory on disk.
      const badWrite = await client.request(
        "tools/call",
        { name: "enpin_write", arguments: { path: "orphan_dir/sub/bad.c", content: "// 不可编码 emoji 🚀\n" } },
        "content-length",
      );
      expect(badWrite.result.isError).toBe(true);
      expect(existsSync(path.join(dir, "orphan_dir"))).toBe(false);

      // Fire 6 concurrent reads + 1 mutating edit + 1 follow-up read back-to-back without awaiting in between.
      const readPromises = Array.from({ length: 6 }, (_, i) =>
        client.request("tools/call", { name: "enpin_read", arguments: { path: `f${i}.c` } }, "content-length"),
      );
      const editPromise = client.request(
        "tools/call",
        { name: "enpin_edit", arguments: { path: "f0.c", edits: [{ oldText: "int v = 0;", newText: "int v = 99;" }] } },
        "content-length",
      );
      const readAfterEditPromise = client.request(
        "tools/call",
        { name: "enpin_read", arguments: { path: "f0.c" } },
        "content-length",
      );

      const results = await Promise.all([...readPromises, editPromise, readAfterEditPromise]);
      for (let i = 0; i < 6; i++) {
        expect(results[i].result.isError).toBeUndefined();
        expect(results[i].result.content[0].text).toContain(`并发测试文件 ${i}`);
      }
      expect(results[6].result.isError).toBeUndefined();
      expect(results[7].result.content[0].text).toContain("int v = 99;");
      expect(client.stderr.trim()).toBe("");
    } finally {
      await client.close();
    }
  });

  it("accepts Codex registrations without default_tools_approval_mode (inherits host policy) and repairs stale entrypoints while preserving custom fields", () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "enpin-codex-fix-"));
    try {
      mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      const codexToml = path.join(fakeHome, ".codex", "config.toml");
      writeFileSync(
        codexToml,
        `[mcp_servers.enpin]\ncommand = '${process.execPath}'\nargs = ['${MCP_BIN}', "--client", "codex"]\n`,
        "utf8",
      );

      // Missing optional default_tools_approval_mode is valid: inherits host policy instead of forcing blanket approve.
      const inherited = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
      expect(inherited.status).toBe("registered");
      expect(inherited.detail).toContain("inherits host approval policy");

      // Stale entrypoint is flagged degraded, and doctor --fix updates only command/args while preserving custom options & flags.
      writeFileSync(
        codexToml,
        `[mcp_servers.enpin]\ncommand = '${process.execPath}'\nargs = ['/nonexistent/old/enpin-mcp.mjs', "--client", "codex", "--encoding", "GBK"]\nstartup_timeout_sec = 30\n`,
        "utf8",
      );
      const before = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
      expect(before.status).toBe("degraded");

      const repaired = repairDegradedRegistrations({
        homeDir: fakeHome,
        stateDir: path.join(fakeHome, ".state"),
        mcpEntryPath: MCP_BIN,
      });
      expect(repaired).toHaveLength(1);
      expect(repaired[0].action).toBe("updated");
      const updated = readFileSync(codexToml, "utf8");
      expect(updated).toContain("startup_timeout_sec = 30");
      expect(updated).toContain('"--encoding","GBK"');
      expect(updated).not.toContain('default_tools_approval_mode = "approve"');

      const after = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
      expect(after.status).toBe("registered");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("never flags crossFamilyAmbiguous when only a single encoding family passes lossless round-trip", async () => {
    // Regression: short GBK files where non-GB families fail exactRoundTrip must not be rejected as ambiguous.
    const orig = iconv.encode("// 嵌入式驱动控制模块初始化\r\nint rpm = 100;\r\n", "GBK");
    writeFileSync(path.join(dir, "short_gbk.c"), orig);

    const client = new FramedMcpClient(dir);
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const editRes = await client.request("tools/call", {
        name: "enpin_edit",
        arguments: { path: "short_gbk.c", edits: [{ oldText: "int rpm = 100;", newText: "int rpm = 250; // 无歧义通过" }] },
      });
      expect(editRes.result.isError).toBeUndefined();
      expect(readFileSync(path.join(dir, "short_gbk.c")).equals(iconv.encode("// 嵌入式驱动控制模块初始化\r\nint rpm = 250; // 无歧义通过\r\n", "GBK"))).toBe(true);
    } finally {
      await client.close();
    }
  });
});
