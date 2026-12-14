// Comprehensive regression suite covering every P0, P1, P2, and multi-agent concurrency finding
// from the v0.1.6 independent audit (R01-R10, Gate 2 known-encoding, output budgets, Pi read outputSchema,
// grep error propagation & EUC-KR coverage, MCP JSON-RPC hardening & EOF drain, CLI UX, and expectedVersion).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { clearConfigCache, setRuntimeDefaults } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, journalEntries, undoWrite } from "../src/journal";
import { clearReadBaselines, createReadScope, makeWriteOperations, writeFileDetailed } from "../src/operations";
import { executeApplyPatch } from "../src/edit/apply-patch-core";
import { detectShellEncodingHazard, evaluateShellGuard } from "../src/shell-guard";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";
import { searchFiles } from "../src/grep-core";
import { formatLineRanges, sliceLinesBounded } from "../src/read-view";
import register from "../src/index";

const CLI_BIN = resolve(process.cwd(), "tools", "enpin-cli.mjs");
const MCP_BIN = resolve(process.cwd(), "tools", "enpin-mcp.mjs");
const gbk = (s: string) => iconv.encode(s, "GBK");

let dir: string;

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q"], { cwd, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd, windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd, windowsHide: true });
}

beforeEach(() => {
  clearConfigCache();
  setRuntimeDefaults(null);
  clearClassifyCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  dir = mkdtempSync(join(tmpdir(), "enpin-audit-"));
});

afterEach(() => {
  setRuntimeDefaults(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("P1 · R02: dryRun=true undo & strict boolean validation", () => {
  it("enpin_fix(action='undo', dryRun=true) previews without mutating disk or consuming journal", async () => {
    const scope = createReadScope();
    const { handleRequest } = createMcpDispatcher(dir, scope);

    const w = await handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "enpin_write", arguments: { path: "preview.txt", content: "hello\n" } },
    });
    expect((w?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(existsSync(join(dir, "preview.txt"))).toBe(true);
    expect(journalEntries()).toHaveLength(1);

    // Dry-run undo MUST NOT delete preview.txt or consume the journal entry.
    const dry = await handleRequest({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "enpin_fix", arguments: { action: "undo", dryRun: true } },
    });
    const dryRes = dry?.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
    expect(dryRes.isError).toBeUndefined();
    expect(dryRes.content[0].text).toContain("[dry-run] Would undo");
    expect(dryRes.structuredContent?.applied).toBe(false);
    expect(dryRes.structuredContent?.dryRun).toBe(true);
    expect(existsSync(join(dir, "preview.txt"))).toBe(true);
    expect(journalEntries()).toHaveLength(1);

    // Non-boolean dryRun:"true" MUST be rejected instead of silently treated as false!
    const badBool = await handleRequest({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "enpin_fix", arguments: { action: "undo", dryRun: "true" } },
    });
    expect((badBool?.result as { isError?: boolean })?.isError).toBe(true);
    expect(existsSync(join(dir, "preview.txt"))).toBe(true);

    // Real undo removes preview.txt cleanly.
    const real = await handleRequest({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "enpin_fix", arguments: { action: "undo" } },
    });
    expect((real?.result as { isError?: boolean })?.isError).toBeUndefined();
    expect(existsSync(join(dir, "preview.txt"))).toBe(false);
    expect(journalEntries()).toHaveLength(0);
  });
});

describe("P1 · R03: pre-write NUL guard & Gate 2 before autoCommit", () => {
  it("refuses NUL content before disk mutation and never auto-commits unverified or tampered writes", async () => {
    initGitRepo(dir);
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", autoCommit: true }));
    writeFileSync(join(dir, "ok.c"), gbk("// 初始\r\nint x = 1;\r\n"));
    execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim();

    const scope = createReadScope();
    // 1. NUL byte rejected BEFORE disk mutation and never committed.
    await expect(writeFileDetailed(join(dir, "ok.c"), "// 损坏\n\u0000", scope)).rejects.toThrow(/\[UNENCODABLE; not_applied\]/);
    expect(readFileSync(join(dir, "ok.c")).equals(gbk("// 初始\r\nint x = 1;\r\n"))).toBe(true);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim()).toBe(headBefore);

    // 2. Simulated Gate 2 failure (tampered bytes written by seam) MUST fail Gate 2 WITHOUT auto-committing.
    const tamperSeam = {
      writeBytes: async (absPath: string) => {
        writeFileSync(absPath, Buffer.from("TAMPERED_EXTERNAL_BYTES", "utf8"));
      },
    };
    await expect(writeFileDetailed(join(dir, "ok.c"), "// 新内容\nint x = 2;\n", scope, undefined, tamperSeam))
      .rejects.toThrow(/\[GATE2_VERIFY_FAILED; unknown\]/);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim()).toBe(headBefore);
  });
});

describe("P1 · R04 & R08: literal Git pathspecs, partial-staging protection, and failed-hook index restore", () => {
  it("autoCommit on motor[1].c does not stage or commit motor1.c", async () => {
    initGitRepo(dir);
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", autoCommit: true }));
    writeFileSync(join(dir, "motor[1].c"), gbk("int a = 1;\r\n"));
    writeFileSync(join(dir, "motor1.c"), gbk("int b = 1;\r\n"));
    execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });

    // User modifies motor1.c locally.
    writeFileSync(join(dir, "motor1.c"), gbk("int b = 999;\r\n"));
    const scope = createReadScope();
    const out = await writeFileDetailed(join(dir, "motor[1].c"), "int a = 2;\n", scope);
    expect(out.committed).toBe(true);

    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: dir, encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/);
    expect(committed).toEqual(["motor[1].c"]);
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(status).toContain(" M motor1.c");
  });

  it("skips autoCommit without clobbering user's partial staging and restores index when pre-commit hook fails", async () => {
    initGitRepo(dir);
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8", writeEncoding: "UTF-8", autoCommit: true }));
    const f = join(dir, "part.txt");
    writeFileSync(f, "a0\nb0\n");
    writeFileSync(join(dir, "other.txt"), "o0\n");
    execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });

    // Case 1: User partially staged part.txt (index has a0/b1, worktree has a0/b2).
    writeFileSync(f, "a0\nb1\n");
    execFileSync("git", ["add", "part.txt"], { cwd: dir, windowsHide: true });
    writeFileSync(f, "a0\nb2\n");
    const indexBefore = execFileSync("git", ["show", ":part.txt"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(indexBefore).toBe("a0\nb1\n");

    const scope = createReadScope();
    const res1 = await writeFileDetailed(f, "a3\nb2\n", scope);
    expect(res1.applied).toBe(true);
    expect(res1.committed).toBe(false);
    expect(res1.commitSkippedReason).toMatch(/暂存/);
    // User's staged blob in index MUST remain untouched!
    expect(execFileSync("git", ["show", ":part.txt"], { cwd: dir, encoding: "utf8", windowsHide: true })).toBe("a0\nb1\n");

    // Case 2: No prior staged changes on other.txt, unrelated keep.txt IS staged, and a failing pre-commit hook runs.
    writeFileSync(join(dir, "keep.txt"), "staged-by-user\n");
    execFileSync("git", ["add", "keep.txt"], { cwd: dir, windowsHide: true });
    const hookDir = join(dir, ".git", "hooks");
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(join(hookDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const res2 = await writeFileDetailed(join(dir, "other.txt"), "o1\n", scope);
    expect(res2.applied).toBe(true);
    expect(res2.committed).toBe(false);
    expect(res2.commitError).toBeTruthy();
    // Index for other.txt MUST be restored to HEAD (o0), NOT left staged as o1, and keep.txt stays staged!
    expect(execFileSync("git", ["show", ":other.txt"], { cwd: dir, encoding: "utf8", windowsHide: true })).toBe("o0\n");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8", windowsHide: true })).toContain("A  keep.txt");
  });
});

describe("P1 · R05, R06, R07 & CLI UX: staged blobs, Chinese paths, core.hooksPath, --version, cursor, doctor", () => {
  it("checks actual staged blobs (not working tree) and handles Chinese filenames", () => {
    initGitRepo(dir);
    const zh = join(dir, "电机.c");
    // Stage LF content, then mutate working tree to CRLF -> staged check MUST STILL FAIL on the staged LF blob!
    writeFileSync(zh, gbk("// 电机控制\nint rpm = 0;\n"));
    execFileSync("git", ["add", "电机.c"], { cwd: dir, windowsHide: true });
    writeFileSync(zh, gbk("// 电机控制\r\nint rpm = 0;\r\n"));

    const bad = spawnSync(
      process.execPath,
      [CLI_BIN, "check", "--staged", "--encoding", "GBK", "--eol", "CRLF", "--strict-eol", "--json"],
      { cwd: dir, encoding: "utf8", windowsHide: true },
    );
    expect(bad.status).toBe(1);
    const parsedBad = JSON.parse(bad.stdout);
    expect(parsedBad.ok).toBe(false);
    expect(parsedBad.checked).toBe(1);
    expect(parsedBad.violations[0].code).toBe("EOL_MISMATCH");
    expect(parsedBad.violations[0].file).toBe("电机.c");

    // Stage CRLF content, then mutate working tree to LF -> staged check MUST PASS!
    execFileSync("git", ["add", "电机.c"], { cwd: dir, windowsHide: true });
    writeFileSync(zh, gbk("// 电机控制\nint rpm = 0;\n"));
    const good = spawnSync(
      process.execPath,
      [CLI_BIN, "check", "--staged", "--encoding", "GBK", "--eol", "CRLF", "--strict-eol", "--json"],
      { cwd: dir, encoding: "utf8", windowsHide: true },
    );
    expect(good.status).toBe(0);
    const parsedGood = JSON.parse(good.stdout);
    expect(parsedGood.ok).toBe(true);
    expect(parsedGood.checked).toBe(1);
  });

  it("installs pre-commit hook into core.hooksPath when configured and actually blocks violating commits", () => {
    initGitRepo(dir);
    execFileSync("git", ["config", "core.hooksPath", ".hooks"], { cwd: dir, windowsHide: true });

    const install = spawnSync(
      process.execPath,
      [CLI_BIN, "install-hook", "--encoding", "GBK", "--eol", "CRLF", "--strict-eol"],
      { cwd: dir, encoding: "utf8", windowsHide: true },
    );
    expect(install.status).toBe(0);
    expect(existsSync(join(dir, ".hooks", "pre-commit"))).toBe(true);
    expect(existsSync(join(dir, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(install.stdout).toContain(".hooks");

    writeFileSync(join(dir, "bad.c"), gbk("// 违规换行\nint x = 1;\n"));
    execFileSync("git", ["add", "bad.c"], { cwd: dir, windowsHide: true });
    const commit = spawnSync("git", ["commit", "-m", "should fail"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(commit.status).not.toBe(0);
  });

  it("supports --version, mcp-config --help, --client cursor, doctor, and rejects invalid CLI flags", () => {
    const ver = spawnSync(process.execPath, [CLI_BIN, "--version"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const help = spawnSync(process.execPath, [CLI_BIN, "mcp-config", "--help"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: enpin mcp-config");

    const cur = spawnSync(process.execPath, [CLI_BIN, "mcp-config", "--client", "cursor", "--local"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(cur.status).toBe(0);
    expect(cur.stdout).toContain("mcpServers");
    expect(cur.stdout).toContain("enpin-mcp.mjs");

    const badEol = spawnSync(process.execPath, [CLI_BIN, "check", "--eol", "BOGUS"], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(badEol.status).toBe(2);

    const doc = spawnSync(process.execPath, [CLI_BIN, "doctor", dir], { cwd: dir, encoding: "utf8", windowsHide: true });
    expect(doc.status).toBe(0);
    expect(doc.stdout).toContain("enpin v");
  });
});

describe("P1 · R09: Shell guard bounded parsing on input redirections & process substitutions", () => {
  it("terminates immediately on < redirections and <(cmd) process substitutions and inspects nested commands", async () => {
    const cases = [
      "cat < motor.c",
      "git diff --no-index before.c after.c < /dev/null",
      "cat 0<input.txt",
      "cat <(printf x)",
      "cat <<< 'hello'",
      "cmd <> file.txt",
      "broken 'unclosed < > ( ) <(",
      "<<< <> <&0 0< 1>&2 <(unclosed",
    ];
    const t0 = performance.now();
    for (const c of cases) {
      expect(detectShellEncodingHazard(c)).toBeNull();
    }
    expect(performance.now() - t0).toBeLessThan(200);

    // Nested hazard inside process substitution IS caught!
    const nestedHazard = detectShellEncodingHazard(`cat <(python -c "open('a.c','w').write('x')")`);
    expect(nestedHazard?.rule).toBe("python-inline-write");

    // shellGuard: "off" short-circuits safely.
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", shellGuard: "off" }));
    const offVerdict = await evaluateShellGuard("cat < motor.c", dir);
    expect(offVerdict.action).toBe("allow");
  });
});

describe("P1 · R10: apply_patch Move preserves externally modified source file", () => {
  it("detects external source edit during move before unlinking source and preserves modified source", async () => {
    const src = join(dir, "src.c");
    const dst = join(dir, "dst.c");
    writeFileSync(src, gbk("int x = 1; // 原始\r\n"));

    // Hook into atomicReplace via a filesystem watcher on dir: as soon as dst.c appears, externally modify src.c.
    // To avoid flaky timing, use a large ~6 MiB GBK file so writing dst takes long enough OR verify via real concurrent watcher.
    const bigBody = gbk("// 电机数据\r\n".repeat(400_000) + "int target = 1;\r\n");
    writeFileSync(src, bigBody);
    const scope = createReadScope();
    const patch = [
      "*** Begin Patch",
      "*** Update File: src.c",
      "*** Move to: dst.c",
      "@@",
      "-int target = 1;",
      "+int target = 2;",
      "*** End Patch",
    ].join("\n");

    const externalPayload = gbk("// EXTERNAL EDIT MUST SURVIVE\r\n");
    let fired = false;
    const poller = setInterval(() => {
      if (!fired && existsSync(dst)) {
        fired = true;
        try { writeFileSync(src, externalPayload); } catch { /* ignore */ }
      }
    }, 1);

    try {
      let caught: Error | null = null;
      try {
        await executeApplyPatch(dir, patch, scope);
      } catch (e) {
        caught = e as Error;
      }
      if (fired) {
        // When external write landed during move, move MUST refuse unlink and preserve externalPayload on src.c!
        expect(caught).not.toBeNull();
        expect(caught!.message).toMatch(/changed externally during move|Partial commit/i);
        expect(existsSync(src)).toBe(true);
        expect(readFileSync(src).equals(externalPayload)).toBe(true);
      }
    } finally {
      clearInterval(poller);
    }
  });
});

describe("P2 · Gate 2 known encoding, output budgets, Pi read outputSchema, grep errors & EUC-KR", () => {
  it("Gate 2 does not false-positive when writing GBK '漏' (c2 a9, valid UTF-8 ©)", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", verifyWrite: true }));
    const p = join(dir, "leak.c");
    const scope = createReadScope();
    const out = await writeFileDetailed(p, "漏", scope);
    expect(out.applied).toBe(true);
    expect(out.verified).toBe(true);
    expect(readFileSync(p).equals(Buffer.from([0xc2, 0xa9]))).toBe(true);
  });

  it("enforces strict output byte budget on 1 MiB single-line files in MCP read, MCP ranges, and Pi ranges", async () => {
    const bigLine = "x".repeat(1024 * 1024);
    const p = join(dir, "giant.txt");
    writeFileSync(p, bigLine, "utf8");

    const win = sliceLinesBounded(bigLine, 1, 100, false, 50 * 1024);
    expect(win.firstLineExceedsLimit).toBe(true);
    expect(Buffer.byteLength(win.text, "utf8")).toBeLessThan(1024);

    const rng = formatLineRanges(bigLine, [[1, 1]], false, 48 * 1024);
    expect(rng.truncated).toBe(true);
    expect(Buffer.byteLength(rng.text, "utf8")).toBeLessThan(1024);

    const { handleRequest } = createMcpDispatcher(dir);
    const r1 = await handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "enpin_read", arguments: { path: "giant.txt" } } });
    const t1 = (r1?.result as { content: { text: string }[] }).content[0].text;
    expect(Buffer.byteLength(t1, "utf8")).toBeLessThan(1024);

    const r2 = await handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "enpin_read", arguments: { path: "giant.txt", ranges: [[1, 1]] } } });
    const t2 = (r2?.result as { content: { text: string }[] }).content[0].text;
    expect(Buffer.byteLength(t2, "utf8")).toBeLessThan(1024);
  });

  it("Pi read structuredContent conforms to native Pi 1.4.0 readOutputSchema (plain string for text)", async () => {
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const nativeRead = createReadToolDefinition(dir) as { outputSchema?: unknown };
      if (process.env.PI_HOST_VERSION !== "0.84.0") {
        expect(nativeRead.outputSchema).toBeDefined();
      }
      const tools = new Map<string, any>();
      register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);
      const read = tools.get("read");
      const p = join(dir, "sample.c");
      writeFileSync(p, gbk("int main(void) {\r\n  return 0; // 中文\r\n}\r\n"));

      for (const args of [{ path: p }, { path: p, outline: true }, { path: p, ranges: [[1, 2]] }]) {
        const res = await read.execute("id", args);
        expect(typeof res.structuredContent).toBe("string");
      }
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("grep propagates invalid regex errors as failed/isError and finds TODO in EUC-KR in zero-config mode", async () => {
    writeFileSync(join(dir, "kr.c"), iconv.encode("// 한국어 주석으로 모터 제어를 처리합니다 TODO fix\nint k = 1;\n", "EUC-KR"));

    // 1. Default regex `TODO` (non-literal) finds EUC-KR line with Korean text!
    const hitWord = await searchFiles(dir, { pattern: "TODO" });
    expect(hitWord?.status).toBe("ok");
    expect(hitWord?.text).toContain("kr.c:1:");
    expect(hitWord?.text).toContain("한국어");

    // 2. Regex with metacharacters `TODO.*fix` also finds EUC-KR line!
    const hitRegex = await searchFiles(dir, { pattern: "TODO.*fix" });
    expect(hitRegex?.status).toBe("ok");
    expect(hitRegex?.text).toContain("kr.c:1:");

    // 3. Invalid regex `[` returns status="failed" (and MCP isError=true), NEVER "No matches found"!
    const bad = await searchFiles(dir, { pattern: "[" });
    expect(bad?.status).toBe("failed");
    expect(bad?.text).not.toBe("No matches found");

    const { handleRequest } = createMcpDispatcher(dir);
    const mcpBad = await handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "enpin_grep", arguments: { pattern: "[" } },
    });
    expect((mcpBad?.result as { isError?: boolean })?.isError).toBe(true);
  });
});

describe("P2 & Batch 3 · MCP JSON-RPC resilience, EOF drain, schema alignment, and multi-agent expectedVersion", () => {
  it("survives malformed JSON-RPC envelopes/batches and flushes large responses cleanly on stdin EOF", async () => {
    const bigFile = join(dir, "medium.txt");
    writeFileSync(bigFile, Array.from({ length: 800 }, (_, i) => `line_${i}_padding_${"a".repeat(40)}`).join("\n") + "\n");

    const inputs = [
      "null",
      '"just-a-string"',
      "{}",
      "[]",
      JSON.stringify([123, { jsonrpc: "2.0", id: 10, method: "ping" }]),
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "enpin_read", arguments: { path: "medium.txt" } } }),
    ].join("\n") + "\n";

    const proc = spawnSync(process.execPath, [MCP_BIN, "--cwd", dir], {
      input: inputs,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    expect(proc.status).toBe(0);
    const lines = proc.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(lines).toHaveLength(6);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0].error.code).toBe(-32600);
    expect(parsed[1].error.code).toBe(-32600);
    expect(parsed[2].error.code).toBe(-32600);
    expect(parsed[3].error.code).toBe(-32600);
    expect(Array.isArray(parsed[4])).toBe(true);
    expect(parsed[4][0].error.code).toBe(-32600);
    expect(parsed[4][1].id).toBe(10);
    expect(parsed[5].id).toBe(11);
    expect(parsed[5].result.content[0].text).toContain("line_799_padding_");
  });

  it("enforces request-level expectedVersion across two logical agents sharing one MCP instance", async () => {
    const shared = join(dir, "shared.c");
    writeFileSync(shared, gbk("int v = 1; // 这是一个用于多智能体并发测试的共享文件\r\n"));

    const scope = createReadScope();
    const { handleRequest } = createMcpDispatcher(dir, scope);

    // Agent A reads shared.c -> obtains version V1.
    const readA = await handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "enpin_read", arguments: { file_path: "shared.c" } },
    });
    const v1 = (readA?.result as { structuredContent: { version: string } }).structuredContent.version;
    expect(v1).toMatch(/^[0-9a-f]{40}$/);

    // Agent B reads and edits shared.c on the SAME shared scope -> disk moves to V2 (and shared scope refreshes to V2!).
    await handleRequest({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "enpin_read", arguments: { path: "shared.c" } },
    });
    const editB = await handleRequest({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: {
        name: "enpin_edit",
        arguments: { path: "shared.c", expectedVersion: v1, edits: [{ oldText: "int v = 1;", newText: "int v = 2;" }] },
      },
    });
    const editBStruct = (editB?.result as { isError?: boolean; structuredContent: Record<string, unknown> });
    expect(editBStruct.isError).toBeUndefined();
    expect(editBStruct.structuredContent.applied).toBe(true);
    expect(editBStruct.structuredContent.verified).toBe(true);
    expect(editBStruct.structuredContent.encoding).toBe("GBK");
    expect(editBStruct.structuredContent.eol).toBe("CRLF");
    expect(typeof editBStruct.structuredContent.undoId).toBe("number");
    const v2 = editBStruct.structuredContent.version as string;
    expect(v2).not.toBe(v1);

    // Agent A attempts stale write with expectedVersion=v1 -> MUST BE REJECTED despite shared scope having v2!
    const staleWriteA = await handleRequest({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "enpin_write",
        arguments: { path: "shared.c", expectedVersion: v1, content: "int v = 999; // 覆盖失败\n" },
      },
    });
    expect((staleWriteA?.result as { isError?: boolean }).isError).toBe(true);
    expect((staleWriteA?.result as { content: { text: string }[] }).content[0].text).toMatch(/STALE_VERSION/);

    // Agent A attempts stale edit with expectedVersion=v1 -> MUST ALSO BE REJECTED!
    const staleEditA = await handleRequest({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: {
        name: "enpin_edit",
        arguments: { path: "shared.c", expectedVersion: v1, wholeFile: "int v = 888;\n" },
      },
    });
    expect((staleEditA?.result as { isError?: boolean }).isError).toBe(true);
    // Agent B's edit on disk MUST remain completely intact!
    expect(readFileSync(shared).equals(gbk("int v = 2; // 这是一个用于多智能体并发测试的共享文件\r\n"))).toBe(true);

    // MCP schemas declare file_path, expectedVersion, and explicit hashlines item properties.
    const editSchema = MCP_TOOLS.find((t) => t.name === "enpin_edit")!.inputSchema;
    expect(editSchema.properties).toHaveProperty("file_path");
    expect(editSchema.properties).toHaveProperty("expectedVersion");
    expect(editSchema.properties.hashlines.items.properties).toHaveProperty("op");
  });
});
