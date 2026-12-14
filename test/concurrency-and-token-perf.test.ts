// Concurrency, sound grep alternation pruning, cold-read coalescing, batch enpin_read, and MCP schema budget tests.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { clearConfigCache, detectProjectHints, detectProjectHintsAsync, findNearestConfig } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { buildEncodingPasses, searchFiles } from "../src/grep-core";
import { clearJournal } from "../src/journal";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";
import { clearDecodedReadCache, clearReadBaselines, makeReadOperations } from "../src/operations";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_BIN = path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");

let dir: string;

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearDecodedReadCache();
  clearReadBaselines();
  clearJournal();
  dir = mkdtempSync(path.join(tmpdir(), "enpin-perf-conc-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Sound grep alternation pass pruning", () => {
  it("prunes pure-ASCII alternations to 1 UTF-8 pass and Simplified Chinese alternations to 2 passes without losing matches", async () => {
    expect(buildEncodingPasses(null, "Motor|Encoder|PosCtrl", true)).toEqual(["UTF-8"]);
    expect(buildEncodingPasses(null, "标记|驱动|编码", true)).toEqual(["UTF-8", "GB18030"]);
    // Mixed Simplified Chinese + Japanese Kana preserves every encodable family.
    const mixedPasses = buildEncodingPasses(null, "标记|テスト", true);
    expect(mixedPasses).toContain("UTF-8");
    expect(mixedPasses).toContain("GB18030");
    expect(mixedPasses).toContain("SHIFT_JIS");
    expect(mixedPasses).toContain("EUC-JP");

    writeFileSync(path.join(dir, "motor.c"), iconv.encode("// 驱动与标记控制\r\nint g_MotorState = 0;\r\n", "GBK"));
    writeFileSync(path.join(dir, "encoder.c"), "// 编码读取\nint g_EncoderVal = 1;\n", "utf8");

    const asciiRes = await searchFiles(dir, { pattern: "MotorState|EncoderVal" });
    expect(asciiRes?.status).toBe("ok");
    expect(asciiRes?.searchedWith).toEqual(["UTF-8"]);
    expect(asciiRes?.text).toContain("motor.c:2:");
    expect(asciiRes?.text).toContain("encoder.c:2:");

    const cnRes = await searchFiles(dir, { pattern: "驱动|编码" });
    expect(cnRes?.status).toBe("ok");
    expect(cnRes?.searchedWith).toEqual(["UTF-8", "GB18030"]);
    expect(cnRes?.text).toContain("motor.c:1:");
    expect(cnRes?.text).toContain("encoder.c:1:");
  });
});

describe("In-flight cold read coalescing", () => {
  it("coalesces 12 simultaneous cold reads of the same GBK file into one shared Buffer decode", async () => {
    const bigPath = path.join(dir, "firmware.c");
    const body = "// 电机PID控制参数\r\nint pid_step(int x) { return x + 1; }\r\n".repeat(4000);
    writeFileSync(bigPath, iconv.encode(body, "GBK"));

    const ops = makeReadOperations();
    const metas: string[] = [];
    const results = await Promise.all(
      Array.from({ length: 12 }, () => {
        const localOps = makeReadOperations(undefined, undefined, (m) => metas.push(m.encoding));
        return localOps.readFile(bigPath);
      }),
    );
    expect(metas.length).toBe(12);
    expect(metas.every((e) => e === "GBK")).toBe(true);
    // Every concurrent caller receives the exact same decoded Buffer instance from the coalesced read.
    for (let i = 1; i < results.length; i++) {
      expect(results[i]).toBe(results[0]);
    }
    // Subsequent warm read also hits decodedReadCache cleanly.
    const warm = await ops.readFile(bigPath);
    expect(warm).toBe(results[0]);
  });
});

describe("Batch enpin_read(paths[]) and compact MCP schemas", () => {
  it("reads 10 mixed GBK/UTF-8 files in one call with per-caller readReceipts and tolerates partial missing files", async () => {
    const names: string[] = [];
    for (let i = 0; i < 10; i++) {
      const name = `mod_${i}.c`;
      names.push(name);
      const src = `// 模块 ${i} 注释\r\nint mod_${i}_init(void) { return ${i}; }\r\n`;
      writeFileSync(path.join(dir, name), i % 2 === 0 ? iconv.encode(src, "GBK") : Buffer.from(src.replace(/\r\n/g, "\n"), "utf8"));
    }

    const { handleRequest } = createMcpDispatcher(dir);
    const res = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "enpin_read",
        arguments: { paths: [...names, "missing.c"], outline: true, callerId: "agent-batch" },
      },
    });
    const result = res?.result as { content: { text: string }[]; structuredContent: any; isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.count).toBe(11);
    expect(result.structuredContent.errors).toBe(1);
    expect(result.structuredContent.readReceipts).toHaveLength(10);
    expect(result.structuredContent.readReceipts[0].callerId).toBe("agent-batch");
    expect(result.content[0].text).toContain("mod_0_init");
    expect(result.content[0].text).toContain("mod_9_init");
    expect(result.content[0].text).toContain("=== missing.c [ERROR] ===");

    // Batch receipt recorded in callerId scope allows immediate expectedVersion-guarded edit without re-reading.
    const receipt0 = result.structuredContent.readReceipts[0] as { path: string; version: string };
    const editRes = await handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "enpin_edit",
        arguments: {
          path: "mod_0.c",
          expectedVersion: receipt0.version,
          callerId: "agent-batch",
          edits: [{ oldText: "return 0;", newText: "return 42; // 已更新" }],
        },
      },
    });
    expect((editRes?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(iconv.decode(readFileSync(path.join(dir, "mod_0.c")), "GBK")).toContain("return 42; // 已更新");
  });

  it("shrinks total MCP_TOOLS schema below 6,200 bytes even with batch paths[] added", () => {
    const totalBytes = Buffer.byteLength(JSON.stringify(MCP_TOOLS), "utf8");
    const alwaysLoadBytes = Buffer.byteLength(
      JSON.stringify(MCP_TOOLS.filter((t) => (t as { _meta?: Record<string, unknown> })._meta?.["antigravity/alwaysLoad"] === true)),
      "utf8",
    );
    expect(totalBytes).toBeLessThan(6200);
    expect(alwaysLoadBytes).toBeLessThan(3500);
  });
});

describe("Per-path concurrent stdio MCP scheduling", () => {
  it("runs 16 concurrent reads, independent-file edits, and async workspace check simultaneously over one stdio server", async () => {
    for (let i = 0; i < 16; i++) {
      writeFileSync(path.join(dir, `f_${i}.c`), iconv.encode(`// 文件 ${i}\r\nint v_${i} = ${i};\r\n`, "GBK"));
    }

    const proc = spawn(process.execPath, [MCP_BIN, "--cwd", dir], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const responses = new Map<number, any>();
    const waiters = new Map<number, (msg: any) => void>();
    let buf = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        responses.set(msg.id, msg);
        const w = waiters.get(msg.id);
        if (w) { waiters.delete(msg.id); w(msg); }
      }
    });
    const send = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout id=${id}`)), 15_000);
        waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });

    try {
      await send(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // Fire 16 concurrent single-file reads + 2 edits on independent files + 1 workspace health check concurrently.
      const tasks: Promise<any>[] = [];
      for (let i = 0; i < 16; i++) {
        tasks.push(send(10 + i, "tools/call", { name: "enpin_read", arguments: { path: `f_${i}.c` } }));
      }
      tasks.push(send(100, "tools/call", { name: "enpin_check", arguments: {} }));
      tasks.push(
        send(101, "tools/call", {
          name: "enpin_edit",
          arguments: { path: "f_0.c", edits: [{ oldText: "v_0 = 0;", newText: "v_0 = 100; // 改A" }] },
        }),
      );
      tasks.push(
        send(102, "tools/call", {
          name: "enpin_edit",
          arguments: { path: "f_1.c", edits: [{ oldText: "v_1 = 1;", newText: "v_1 = 200; // 改B" }] },
        }),
      );

      const settled = await Promise.all(tasks);
      for (const r of settled) {
        expect(r.error).toBeUndefined();
        expect(r.result?.isError).toBeUndefined();
      }
      expect(iconv.decode(readFileSync(path.join(dir, "f_0.c")), "GBK")).toContain("v_0 = 100; // 改A\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "f_1.c")), "GBK")).toContain("v_1 = 200; // 改B\r\n");
    } finally {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) return resolve();
        proc.once("exit", () => resolve());
        setTimeout(() => { proc.kill(); resolve(); }, 3000);
      });
    }
  });

  it("schedules multi-file enpin_apply_patch on per-path write_paths lanes with strict overlapping FIFO and disjoint parallelism", async () => {
    for (let i = 0; i < 8; i++) {
      writeFileSync(path.join(dir, `p_${i}.c`), iconv.encode(`// 补丁文件 ${i}\r\nint k_${i} = ${i};\r\n`, "GBK"));
    }

    const proc = spawn(process.execPath, [MCP_BIN, "--cwd", dir], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const waiters = new Map<number, (msg: any) => void>();
    let buf = "";
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiters.get(msg.id);
        if (w) { waiters.delete(msg.id); w(msg); }
      }
    });
    const send = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout id=${id}`)), 15_000);
        waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });

    try {
      await send(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      const patchA = [
        "*** Begin Patch",
        "*** Update File: p_0.c",
        "@@",
        "-int k_0 = 0;",
        "+int k_0 = 10; // 补丁A0",
        "*** Update File: p_1.c",
        "@@",
        "-int k_1 = 1;",
        "+int k_1 = 11; // 补丁A1",
        "*** End Patch",
      ].join("\n");
      const patchB = [
        "*** Begin Patch",
        "*** Update File: p_2.c",
        "@@",
        "-int k_2 = 2;",
        "+int k_2 = 22; // 补丁B2",
        "*** Update File: p_3.c",
        "@@",
        "-int k_3 = 3;",
        "+int k_3 = 23; // 补丁B3",
        "*** End Patch",
      ].join("\n");

      // Fire 2 disjoint multi-file patches + 1 overlapping follow-up edit on p_0.c + 4 concurrent reads on p_4..p_7.
      const tasks = [
        send(10, "tools/call", { name: "enpin_apply_patch", arguments: { patch: patchA } }),
        send(11, "tools/call", { name: "enpin_apply_patch", arguments: { patch: patchB } }),
        send(12, "tools/call", {
          name: "enpin_edit",
          arguments: { path: "p_0.c", edits: [{ oldText: "k_0 = 10; // 补丁A0", newText: "k_0 = 100; // 顺序追加" }] },
        }),
        send(13, "tools/call", { name: "enpin_read", arguments: { path: "p_4.c" } }),
        send(14, "tools/call", { name: "enpin_read", arguments: { path: "p_5.c" } }),
        send(15, "tools/call", { name: "enpin_read", arguments: { path: "p_6.c" } }),
        send(16, "tools/call", { name: "enpin_read", arguments: { path: "p_7.c" } }),
      ];
      const settled = await Promise.all(tasks);
      for (const r of settled) {
        expect(r.error).toBeUndefined();
        expect(r.result?.isError).toBeUndefined();
      }
      expect(iconv.decode(readFileSync(path.join(dir, "p_0.c")), "GBK")).toContain("k_0 = 100; // 顺序追加\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "p_1.c")), "GBK")).toContain("k_1 = 11; // 补丁A1\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "p_2.c")), "GBK")).toContain("k_2 = 22; // 补丁B2\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "p_3.c")), "GBK")).toContain("k_3 = 23; // 补丁B3\r\n");
    } finally {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) return resolve();
        proc.once("exit", () => resolve());
        setTimeout(() => { proc.kill(); resolve(); }, 3000);
      });
    }
  });

  it("coalesces concurrent ancestor config discovery and matches sync project hints asynchronously", async () => {
    const deepDir = path.join(dir, "a", "b", "c", "d");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(path.join(dir, ".editorconfig"), "[*]\ncharset = gbk\nend_of_line = crlf\n");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));

    clearConfigCache();
    const results = await Promise.all(Array.from({ length: 16 }, () => findNearestConfig(deepDir)));
    for (const r of results) {
      expect(r?.config.sourceEncoding).toBe("GBK");
      expect(r?.configDir).toBe(dir);
    }

    clearConfigCache();
    const asyncHints = await detectProjectHintsAsync(dir);
    const syncHints = detectProjectHints(dir);
    expect(asyncHints).toEqual(syncHints);
    expect(asyncHints[0]?.source).toBe(".editorconfig");
    expect(asyncHints[0]?.encoding).toBe("GBK");
  });

  it("strictly enforces the 50 KiB shared output budget on batch outline=true (16 files x 300 long symbols) and marks truncated accurately", async () => {
    const names: string[] = [];
    for (let f = 0; f < 16; f++) {
      const lines = ["// Synthetic motor-control declarations for output-budget validation."];
      for (let s = 0; s < 300; s++) {
        lines.push(
          `static int Motor_Module_${f}_Position_Loop_Encoder_Feedback_Configuration_Parameter_Diagnostics_Function_${s}(int value)`,
          "{",
          `    return value + ${s};`,
          "}",
          "",
        );
      }
      const name = `module-${f}.c`;
      names.push(name);
      writeFileSync(path.join(dir, name), iconv.encode(lines.join("\r\n"), "GBK"));
    }

    const { handleRequest } = createMcpDispatcher(dir);
    const res = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "enpin_read", arguments: { paths: names, outline: true } },
    });
    const result = res?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: { truncated: boolean; files: Array<{ truncated: boolean }> };
    };
    expect(result.isError).toBeUndefined();
    const responseBytes = Buffer.byteLength(result.content[0].text, "utf8");
    expect(responseBytes).toBeLessThanOrEqual(50 * 1024);
    expect(result.structuredContent.truncated).toBe(true);
    expect(result.structuredContent.files.some((f) => f.truncated === true)).toBe(true);
  });

  it("extracts exact embedded-C symbol ranges with #ifdef guards and returns all candidates on multi-branch definitions", async () => {
    const cSrc = [
      "// 伺服控制核心模块",
      "#ifdef MOTOR_BOARD_REV2",
      "int Motor_PosLoop(int target, int fb) {",
      "  return target - fb; // 二代板位置环",
      "}",
      "#endif",
      "",
      "#ifdef USE_FAST_PWM",
      "int Pwm_Update(int duty) {",
      "  return duty * 2;",
      "}",
      "#else",
      "int Pwm_Update(int duty) {",
      "  return duty;",
      "}",
      "#endif",
      "",
    ].join("\r\n");
    writeFileSync(path.join(dir, "servo.c"), iconv.encode(cSrc, "GBK"));

    const { handleRequest } = createMcpDispatcher(dir);
    // Single exact symbol -> returns body + enclosing #ifdef guard + exact version/readReceipt.
    const singleRes = await handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "enpin_read", arguments: { path: "servo.c", symbol: "Motor_PosLoop", callerId: "c-agent" } },
    });
    const single = singleRes?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: { view: string; found: boolean; startLine: number; endLine: number; version: string };
    };
    expect(single.isError).toBeUndefined();
    expect(single.structuredContent.view).toBe("symbol");
    expect(single.structuredContent.found).toBe(true);
    expect(single.structuredContent.startLine).toBe(3);
    expect(single.structuredContent.endLine).toBe(5);
    expect(single.structuredContent.version).toMatch(/^[0-9a-f]{40}$/);
    expect(single.content[0].text).toContain("MOTOR_BOARD_REV2");
    expect(single.content[0].text).toContain("二代板位置环");

    // Multi-branch #ifdef/#else symbol -> returns ALL candidates (never silently picks first).
    const multiRes = await handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "enpin_read", arguments: { path: "servo.c", symbol: "Pwm_Update" } },
    });
    const multi = multiRes?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: { found: boolean; candidateCount: number; candidates: Array<{ startLine: number; guards: string[] }> };
    };
    expect(multi.isError).toBeUndefined();
    expect(multi.structuredContent.found).toBe(true);
    expect(multi.structuredContent.candidateCount).toBe(2);
    expect(multi.content[0].text).toContain("USE_FAST_PWM");
    expect(multi.content[0].text).toContain("#else");
  });
});
