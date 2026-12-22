// Permanent regression suite covering the v0.1.12 architectural review findings:
// 1. Routing counterexamples (4 KiB/64 KiB ASCII prefix + GBK tail, UTF-8 multibyte straddling sample boundary,
//    0xC2 0xA9 dual-valid bytes, pure-ASCII/empty files in GBK/CRLF repos, BOM/CRLF/mixed EOL, binary/ambiguous,
//    and unmappable GBK characters never silently becoming '?').
// 2. Shared-MCP multi-agent per-caller read receipts (`callerId` + `readReceipt`) and multi-file `expectedVersions`
//    (including "absent") on `enpin_apply_patch`.
// 3. CLI `check` fail-closed behavior (`READ_FAILED` / `unchecked: true`), `doctor` AGY `.agents` shadowing +
//    three-layer `protectionLayers`, and read-only `hook-config` templates.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedConfig } from "../src/config";
import { DEFAULT_AUTO_CANDIDATES } from "../src/encoding/classify";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server";
import { createReadScope, writeFileDetailed } from "../src/operations";
import { evaluateEncodingRoute } from "../src/routing";

const CLI = path.resolve("tools/enpin-cli.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRule(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    configDir: process.cwd(),
    sourceEncoding: "UTF-8",
    writeEncoding: "UTF-8",
    writeIntent: null,
    readStrategy: "auto",
    unmappable: "error",
    verifyWrite: true,
    protectUtf8: true,
    preferSourceOverUtf8: false,
    autoCandidates: [...DEFAULT_AUTO_CANDIDATES],
    force: false,
    newFileLineEnding: null,
    durability: null,
    matchedPattern: null,
    warnings: [],
    ...overrides,
  };
}

function runCli(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: typeof e.status === "number" ? e.status : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf8") : "",
    };
  }
}

async function callMcp(
  dispatcher: ReturnType<typeof createMcpDispatcher>,
  name: string,
  args: Record<string, unknown>,
  id = 1,
) {
  const res = await dispatcher.handleRequest({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return (res?.result ?? {}) as {
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
}

function errorCodeOf(res: { structuredContent?: Record<string, unknown> }): string | undefined {
  const err = res.structuredContent?.error as { code?: string } | undefined;
  return err?.code ?? (res.structuredContent?.code as string | undefined);
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Three-state encoding route evaluator & routing counterexamples", () => {
  it("routes 4 KiB and 64 KiB ASCII/LF prefixes with a GBK tail as protected_required (never prefix-bypassed)", () => {
    const rule = makeRule({ sourceEncoding: "GBK", writeEncoding: "GBK" });
    const tail = iconv.encode("\n// 中文注释在文件末尾\n", "GBK");

    const buf4k = Buffer.concat([Buffer.from("a".repeat(4096) + "\n", "ascii"), tail]);
    const r4k = evaluateEncodingRoute(buf4k, rule, "edit");
    expect(r4k.decision).toBe("protected_required");
    expect(r4k.verdict?.encoding).toBe("GBK");

    const buf64k = Buffer.concat([Buffer.from("b".repeat(65536) + "\n", "ascii"), tail]);
    const r64k = evaluateEncodingRoute(buf64k, rule, "edit");
    expect(r64k.decision).toBe("protected_required");
    expect(r64k.verdict?.encoding).toBe("GBK");
  });

  it("classifies a valid UTF-8 multibyte character straddling the 4096-byte boundary as native_safe", () => {
    const rule = makeRule({ sourceEncoding: "UTF-8", writeEncoding: "UTF-8" });
    const prefix = Buffer.from("x".repeat(4095), "ascii");
    const utf8Char = Buffer.from("中\n", "utf8"); // 3 bytes E4 B8 AD straddling 4095..4097
    const buf = Buffer.concat([prefix, utf8Char]);
    const res = evaluateEncodingRoute(buf, rule, "edit");
    expect(res.decision).toBe("native_safe");
    expect(res.verdict?.kind).toBe("utf8");
  });

  it("treats dual-valid 0xC2 0xA9 (UTF-8 '©' vs GBK '漏') as protected_required when preferSourceOverUtf8 is active", () => {
    const bytes = Buffer.from([0xc2, 0xa9]);
    const gbkPrefer = makeRule({ sourceEncoding: "GBK", writeEncoding: "GBK", preferSourceOverUtf8: true });
    const utf8Default = makeRule({ sourceEncoding: "UTF-8", writeEncoding: "UTF-8", preferSourceOverUtf8: false });

    expect(evaluateEncodingRoute(bytes, gbkPrefer, "read").decision).toBe("protected_required");
    expect(evaluateEncodingRoute(bytes, utf8Default, "read").decision).toBe("native_safe");
  });

  it("protects pure-ASCII, empty, and new files inside a GBK/CRLF repo on write/edit while allowing native_safe UTF-8 LF", () => {
    const gbkRule = makeRule({ sourceEncoding: "GBK", writeEncoding: "GBK", newFileLineEnding: "CRLF" });
    const utf8Rule = makeRule({ sourceEncoding: "UTF-8", writeEncoding: "UTF-8", newFileLineEnding: "LF" });

    expect(evaluateEncodingRoute(Buffer.from("int main() { return 0; }\n", "ascii"), gbkRule, "edit").decision).toBe("protected_required");
    expect(evaluateEncodingRoute(Buffer.alloc(0), gbkRule, "write").decision).toBe("protected_required");
    expect(evaluateEncodingRoute(null, gbkRule, "write").decision).toBe("protected_required");

    expect(evaluateEncodingRoute(Buffer.from("int main() { return 0; }\n", "ascii"), utf8Rule, "edit").decision).toBe("native_safe");
    expect(evaluateEncodingRoute(Buffer.alloc(0), utf8Rule, "write").decision).toBe("native_safe");
    expect(evaluateEncodingRoute(null, utf8Rule, "write").decision).toBe("native_safe");
  });

  it("routes UTF-8 BOM, CRLF, and MIXED EOL files as protected_required", () => {
    const utf8Rule = makeRule();
    expect(evaluateEncodingRoute(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello\n")]), utf8Rule, "edit").decision).toBe(
      "protected_required",
    );
    expect(evaluateEncodingRoute(Buffer.from("a\r\nb\r\n", "utf8"), utf8Rule, "edit").decision).toBe("protected_required");
    expect(evaluateEncodingRoute(Buffer.from("a\r\nb\nc\r\n", "utf8"), utf8Rule, "edit").decision).toBe("protected_required");
  });

  it("routes binary (NUL) and invalid/unknown byte sequences as insufficient_evidence", () => {
    const utf8Rule = makeRule();
    expect(evaluateEncodingRoute(Buffer.from([0x41, 0x00, 0x42]), utf8Rule, "read").decision).toBe("insufficient_evidence");
    // 0x80 alone is invalid in UTF-8 and fails multi-byte CJK round-trip
    expect(evaluateEncodingRoute(Buffer.from([0x80, 0x80, 0xff]), utf8Rule, "read").decision).toBe("insufficient_evidence");
  });

  it("rejects unmappable characters in GBK writes without substituting '?' or mutating disk", async () => {
    const dir = makeTempDir("enpin-unmappable-");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }), "utf8");
    const target = path.join(dir, "msg.c");
    const initial = iconv.encode("// 原始中文\r\n", "GBK");
    writeFileSync(target, initial);

    const scope = createReadScope();
    await expect(writeFileDetailed(target, "// 包含不可编码字符 🚀\r\n", scope)).rejects.toThrow(/GATE1|UNMAPPABLE|不可编码|cannot be encoded/i);
    // Original file bytes must remain completely untouched (never silently replaced with '?').
    expect(readFileSync(target).equals(initial)).toBe(true);
  });
});

describe("Shared-MCP per-caller read receipts & multi-file expectedVersions", () => {
  it("isolates per-caller read receipts on a shared MCP dispatcher even when expectedVersion is omitted", async () => {
    const dir = makeTempDir("enpin-multi-caller-");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }), "utf8");
    const file = path.join(dir, "shared.c");
    writeFileSync(file, iconv.encode("// 初始版本\r\nint x = 1;\r\n", "GBK"));

    const dispatcher = createMcpDispatcher(dir);

    // Agent A reads v1 with callerId="agent-a" and receives a structured readReceipt.
    const readA = await callMcp(dispatcher, "read", { path: "shared.c", callerId: "agent-a" }, 1);
    expect(readA.isError).toBeFalsy();
    const v1 = readA.structuredContent?.version as string;
    expect(v1).toMatch(/^[a-f0-9]{40}$/);
    expect(readA.structuredContent?.readReceipt).toEqual({
      path: file,
      version: v1,
      callerId: "agent-a",
    });

    // Agent B reads v1 and writes v2 using callerId="agent-b".
    const readB = await callMcp(dispatcher, "read", { path: "shared.c", callerId: "agent-b" }, 2);
    expect(readB.isError).toBeFalsy();
    const writeB = await callMcp(
      dispatcher,
      "write",
      { path: "shared.c", content: "// 代理B修改\r\nint x = 2;\r\n", callerId: "agent-b" },
      3,
    );
    expect(writeB.isError).toBeFalsy();

    // Agent A attempts write WITHOUT expectedVersion (only callerId="agent-a") -> MUST be rejected!
    const writeA = await callMcp(
      dispatcher,
      "write",
      { path: "shared.c", content: "// 代理A覆盖\r\nint x = 99;\r\n", callerId: "agent-a" },
      4,
    );
    expect(writeA.isError).toBe(true);
    // Baseline-guarded staleness reports STALE_READ (message tag, Rust server, and N-API bridge agree);
    // only an explicit expectedVersion mismatch reports STALE_VERSION.
    expect(errorCodeOf(writeA)).toBe("STALE_READ");
    expect(writeA.content?.[0]?.text).toContain("[STALE_READ; not_applied]");

    // Agent A attempts edit WITHOUT expectedVersion (only callerId="agent-a") -> MUST also be rejected!
    const editA = await callMcp(
      dispatcher,
      "edit",
      { path: "shared.c", edits: [{ oldText: "int x = 2;", newText: "int x = 100;" }], callerId: "agent-a" },
      5,
    );
    expect(editA.isError).toBe(true);
    expect(errorCodeOf(editA)).toBe("STALE_READ");
    expect(editA.content?.[0]?.text).toContain("[STALE_READ; not_applied]");

    // Agent B's GBK content must be preserved intact on disk.
    expect(iconv.decode(readFileSync(file), "GBK")).toBe("// 代理B修改\r\nint x = 2;\r\n");

    // Agent B's own chained write still succeeds because B's own receipt advanced to v2.
    const writeB2 = await callMcp(
      dispatcher,
      "write",
      { path: "shared.c", content: "// 代理B二次修改\r\nint x = 3;\r\n", callerId: "agent-b" },
      6,
    );
    expect(writeB2.isError).toBeFalsy();
    expect(iconv.decode(readFileSync(file), "GBK")).toBe("// 代理B二次修改\r\nint x = 3;\r\n");
  });

  it("enforces per-file expectedVersions (including 'absent') and callerId atomically in patch", async () => {
    const dir = makeTempDir("enpin-patch-versions-");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }), "utf8");
    const fileA = path.join(dir, "a.c");
    const fileB = path.join(dir, "b.c");
    writeFileSync(fileA, iconv.encode("// 文件A\r\nint a = 1;\r\n", "GBK"));
    writeFileSync(fileB, iconv.encode("// 文件B\r\nint b = 1;\r\n", "GBK"));

    const dispatcher = createMcpDispatcher(dir);
    const rA = await callMcp(dispatcher, "read", { path: "a.c", callerId: "agent-a" }, 1);
    const rB = await callMcp(dispatcher, "read", { path: "b.c", callerId: "agent-a" }, 2);
    const vA = rA.structuredContent?.version as string;
    const vB = rB.structuredContent?.version as string;

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.c",
      "@@",
      "-int a = 1;",
      "+int a = 10;",
      "*** Update File: b.c",
      "@@",
      "-int b = 1;",
      "+int b = 20;",
      "*** Add File: c.c",
      "+// 新增文件",
      "+int c = 30;",
      "*** End Patch",
    ].join("\n");

    // 1. Stale version on b.c must reject the ENTIRE multi-file patch (0 files mutated, c.c not created).
    const staleRes = await callMcp(
      dispatcher,
      "patch",
      {
        patch,
        expectedVersions: {
          "a.c": vA,
          "b.c": "0".repeat(40),
          "c.c": "absent",
        },
      },
      3,
    );
    expect(staleRes.isError).toBe(true);
    expect(iconv.decode(readFileSync(fileA), "GBK")).toContain("int a = 1;");
    expect(iconv.decode(readFileSync(fileB), "GBK")).toContain("int b = 1;");
    expect(() => readFileSync(path.join(dir, "c.c"))).toThrow();

    // 2. Agent B edits a.c -> Agent A's patch with callerId="agent-a" (even without expectedVersions) fails preflight cleanly.
    await callMcp(
      dispatcher,
      "edit",
      { path: "a.c", edits: [{ oldText: "int a = 1;", newText: "int a = 2;" }], callerId: "agent-b" },
      4,
    );
    const callerConflict = await callMcp(
      dispatcher,
      "patch",
      { patch, callerId: "agent-a" },
      5,
    );
    expect(callerConflict.isError).toBe(true);
    expect(iconv.decode(readFileSync(fileB), "GBK")).toContain("int b = 1;");

    // 3. Re-read a.c, pass exact expectedVersions + "absent" for c.c -> succeeds atomically!
    const rA2 = await callMcp(dispatcher, "read", { path: "a.c", callerId: "agent-a" }, 6);
    const vA2 = rA2.structuredContent?.version as string;
    const patch2 = patch.replace("-int a = 1;", "-int a = 2;");
    const okRes = await callMcp(
      dispatcher,
      "patch",
      {
        patch: patch2,
        callerId: "agent-a",
        expectedVersions: {
          "a.c": vA2,
          "b.c": vB,
          "c.c": "absent",
        },
      },
      7,
    );
    expect(okRes.isError).toBeFalsy();
    expect(iconv.decode(readFileSync(fileA), "GBK")).toContain("int a = 10;");
    expect(iconv.decode(readFileSync(fileB), "GBK")).toContain("int b = 20;");
    expect(iconv.decode(readFileSync(path.join(dir, "c.c")), "GBK")).toContain("新增文件");

    // 4. Attempting to add an already-existing file with expectedVersions["c.c"] = "absent" returns STALE_VERSION/STALE_READ conflict.
    const addExisting = await callMcp(
      dispatcher,
      "patch",
      {
        patch: "*** Begin Patch\n*** Add File: c.c\n+int dup = 1;\n*** End Patch",
        expectedVersions: { "c.c": "absent" },
      },
      8,
    );
    expect(addExisting.isError).toBe(true);
    expect(errorCodeOf(addExisting)).toBe("STALE_VERSION");
  });

  it("keeps all 7 MCP tools discoverable, compacts upfront schema size, and keeps alwaysLoad on the 3 core tools", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      "read",
      "write",
      "edit",
      "patch",
      "grep",
      "check",
      "fix",
    ]);
    const alwaysLoad = MCP_TOOLS.filter((t) => (t as { _meta?: Record<string, unknown> })._meta?.["antigravity/alwaysLoad"] === true).map(
      (t) => t.name,
    );
    expect(alwaysLoad).toEqual(["read", "edit", "grep"]);
    // Compact JSON stayed strictly below the v0.1.12 baseline (8,448 B) even after adding callerId & expectedVersions.
    expect(Buffer.byteLength(JSON.stringify(MCP_TOOLS), "utf8")).toBeLessThan(8000);
  });
});

describe("CLI check fail-closed, doctor .agents shadowing & protectionLayers, and hook-config", () => {
  it("fails closed with READ_FAILED (unchecked: true) and exit code 1 when a target path cannot be read", () => {
    const dir = makeTempDir("enpin-check-unreadable-");
    const res = runCli(["check", "does-not-exist.c", "--json"], dir);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      violations: Array<{ file: string; code: string; unchecked?: boolean }>;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.violations.some((v) => v.code === "READ_FAILED" && v.unchecked === true)).toBe(true);
  });

  it("detects AGY project-level .agents/mcp_config.json shadowing and reports honest protectionLayers in doctor --json", () => {
    const dir = makeTempDir("enpin-doctor-shadow-");
    mkdirSync(path.join(dir, ".agents"), { recursive: true });
    writeFileSync(
      path.join(dir, ".agents", "mcp_config.json"),
      JSON.stringify({ mcpServers: { "enpin": { command: "node", args: ["stale.mjs"] } } }),
      "utf8",
    );

    const res = runCli(["doctor", dir, "--json"], dir);
    const parsed = JSON.parse(res.stdout) as {
      projectShadowing: Array<{ client: string; path: string; shadowsGlobal: boolean }>;
      protectionLayers: {
        mcpRegistered: boolean;
        mcpHandshakeVerified: boolean;
        gitPreCommitEnforced: boolean;
        nativeToolGuard: string;
      };
    };
    expect(parsed.projectShadowing.length).toBeGreaterThanOrEqual(1);
    expect(parsed.projectShadowing[0].client).toBe("agy");
    expect(parsed.projectShadowing[0].shadowsGlobal).toBe(true);
    expect(parsed.protectionLayers.nativeToolGuard).toBe("not_enforced_by_mcp");
    expect(typeof parsed.protectionLayers.mcpRegistered).toBe("boolean");
    expect(typeof parsed.protectionLayers.mcpHandshakeVerified).toBe("boolean");
    expect(typeof parsed.protectionLayers.gitPreCommitEnforced).toBe("boolean");
  });

  it("emits read-only host hook reference templates for codex, claude, and agy without mutating disk", () => {
    const dir = makeTempDir("enpin-hook-config-");
    for (const client of ["codex", "claude", "agy"]) {
      const res = runCli(["hook-config", "--client", client, "--json"], dir);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        client: string;
        readOnlyReference: boolean;
        officialBoundaries: string[];
        permissionAllowExample?: { permissions: { allow: string[] } };
        snippet: { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
      };
      expect(parsed.client).toBe(client);
      expect(parsed.readOnlyReference).toBe(true);
      expect(parsed.officialBoundaries.length).toBeGreaterThanOrEqual(2);
      expect(Array.isArray(parsed.snippet.hooks.PreToolUse)).toBe(true);
      const serialized = JSON.stringify(parsed);
      expect(serialized).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);
      if (client === "claude") {
        expect(parsed.permissionAllowExample?.permissions.allow).toEqual([
          "mcp__enpin__read",
          "mcp__enpin__grep",
          "mcp__enpin__check",
        ]);
        expect(parsed.snippet.hooks.PreToolUse[0].hooks[0].command).toContain("mcp__enpin__read");
        expect(parsed.officialBoundaries.join("\n")).toContain("mcp__enpin__patch");
      }
      if (client === "agy") {
        expect(parsed.officialBoundaries.join("\n")).toContain("(read, edit, grep)");
        expect(parsed.officialBoundaries.join("\n")).toContain("(read, write, edit, grep, patch, check, fix)");
        expect(parsed.snippet.hooks.PreToolUse[0].hooks[0].command).toContain("mcp__enpin__read");
      }
      if (client === "codex") {
        expect(parsed.officialBoundaries.join("\n")).toContain("patch (corresponding to apply_patch)");
      }
    }

    const claudeMcp = runCli(["mcp-config", "--client", "claude", "--local"], dir);
    expect(claudeMcp.status).toBe(0);
    expect(claudeMcp.stdout).toContain("mcp__enpin__read");
    expect(claudeMcp.stdout).toContain("mcp__enpin__patch");
    expect(claudeMcp.stdout).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);
  });
});

describe("enpin check policy and index robustness", () => {
  const gbkLf = iconv.encode("// 电机\nint rpm = 4;\n", "GBK");
  const crlfPolicy = JSON.stringify({ sourceEncoding: "GBK", newFileLineEnding: "CRLF" });
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  let fixture: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  type Report = { ok: boolean; checked: number; violations: Array<{ file: string; code: string; message?: string; detail?: string; unchecked?: boolean }> };

  function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  function put(rel: string, data: string | Buffer): void {
    writeFileSync(path.join(repo, rel), data);
  }
  function check(args: string[]): { status: number; stdout: string; stderr: string } {
    const res = spawnSync(process.execPath, [CLI, "check", ...args], { cwd: repo, env, encoding: "utf8", windowsHide: true });
    expect(res.error).toBeUndefined();
    return { status: res.status!, stdout: res.stdout, stderr: res.stderr };
  }
  function checkJson(args: string[]): Report & { status: number } {
    const res = check([...args, "--json"]);
    expect(res.stderr).toBe("");
    return { status: res.status, ...JSON.parse(res.stdout) };
  }

  beforeEach(() => {
    fixture = makeTempDir("enpin-check-policy-");
    repo = path.join(fixture, "repo");
    mkdirSync(repo);
    const blank = path.join(fixture, "empty-attrs");
    writeFileSync(blank, "");
    env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: blank, GIT_ATTR_NOSYSTEM: "1" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("config", "core.attributesFile", blank);
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
  });

  it("skips staged gitlinks (submodules) and symlinks instead of failing git cat-file on them", { timeout: 30_000 }, () => {
    git("commit", "-q", "--allow-empty", "-m", "init");
    const commit = git("rev-parse", "HEAD");
    // Index-only entries: a gitlink naming a commit and a symlink whose "content" is the target path.
    const linkBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, env, input: "a.c", encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `160000,${commit},vendor/sub`);
    git("update-index", "--add", "--cacheinfo", `120000,${linkBlob},link.c`);
    put("a.c", gbkLf);
    git("add", "--", "a.c");
    expect(() => git("cat-file", "blob", commit)).toThrow(); // The gitlink OID is not a blob; this used to surface as READ_FAILED.
    // Only the regular file is inspected: the gitlink and symlink entries are neither checked nor reported.
    expect(checkJson(["--staged", "--strict-eol", "--encoding", "GBK", "--eol", "CRLF"])).toMatchObject({
      status: 1, ok: false, checked: 1, violations: [{ file: "a.c", code: "EOL_MISMATCH", detail: "Expected CRLF, found LF" }],
    });
  });

  it("prints the INVALID_CONFIG and READ_FAILED reasons in text output instead of undefined", { timeout: 30_000 }, () => {
    put(".enpin.json", "{ broken");
    put("a.c", gbkLf);
    git("add", "--", ".enpin.json", "a.c");
    const staged = check(["--staged"]);
    expect(staged.status).toBe(1);
    expect(staged.stderr).toContain("[INVALID_CONFIG] .enpin.json: Cannot use staged policy:");
    expect(staged.stderr).not.toContain("undefined");

    const worktree = check([]);
    expect(worktree.status).toBe(1);
    expect(worktree.stderr).toContain("[INVALID_CONFIG] .enpin.json: Cannot use repository policy:");
    expect(worktree.stderr).not.toContain("undefined");

    const unreadable = check(["missing.c"]);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain("[READ_FAILED] missing.c: Unchecked path:");
    expect(unreadable.stderr).not.toContain("undefined");
  });

  it("honors a UTF-8 BOM .enpin.json identically in check and check --staged", { timeout: 30_000 }, () => {
    put(".enpin.json", Buffer.concat([bom, Buffer.from(crlfPolicy, "utf8")]));
    put("a.c", gbkLf);
    git("add", "--", ".enpin.json", "a.c");
    const eolMismatch = [{ file: "a.c", code: "EOL_MISMATCH", detail: "Expected CRLF, found LF" }];
    // The BOM policy is read (no INVALID_CONFIG) and enforced in both modes.
    expect(checkJson(["--staged", "--strict-eol"])).toMatchObject({ status: 1, checked: 1, violations: eolMismatch });
    expect(checkJson(["a.c", "--strict-eol"])).toMatchObject({ status: 1, checked: 1, violations: eolMismatch });
    // Without --strict-eol the GBK bytes satisfy the GBK policy in both modes.
    expect(checkJson(["--staged"])).toMatchObject({ status: 0, ok: true, checked: 1, violations: [] });
    expect(checkJson([])).toMatchObject({ status: 0, ok: true, checked: 1, violations: [] });
  });

  it("surfaces malformed overrides as INVALID_CONFIG (unchecked) in both modes instead of silently passing", { timeout: 30_000 }, () => {
    // Previously validation threw, findNearestConfig swallowed it to null, and the worktree check reported
    // "OK ... 0 violations" against zero-config defaults; the staged path printed an internal TypeError.
    put(".enpin.json", JSON.stringify({ sourceEncoding: "GBK", newFileLineEnding: "CRLF", overrides: { "*.c": { encoding: "GBK" } } }));
    put("a.c", gbkLf);
    git("add", "--", ".enpin.json", "a.c");
    const expected = [{ file: ".enpin.json", code: "INVALID_CONFIG", unchecked: true, message: expect.stringContaining("overrides") }];
    expect(checkJson(["--strict-eol"])).toMatchObject({ status: 1, ok: false, checked: 0, violations: expected });
    expect(checkJson(["--staged", "--strict-eol"])).toMatchObject({ status: 1, ok: false, checked: 0, violations: expected });
    expect(check(["--json"]).stdout).toContain("Cannot use repository policy");
    expect(check(["--staged", "--json"]).stdout).toContain("Cannot use staged policy");

    // A syntactically broken policy file is also reported once per file rather than substituted with defaults.
    put(".enpin.json", "{ broken");
    expect(checkJson(["a.c"])).toMatchObject({ status: 1, checked: 0, violations: [{ file: ".enpin.json", code: "INVALID_CONFIG", unchecked: true }] });
    expect(checkJson(["a.c"]).violations).toHaveLength(1);

    // Genuine zero-config and an explicit valid policy target keep passing.
    rmSync(path.join(repo, ".enpin.json"));
    expect(checkJson(["a.c"])).toMatchObject({ status: 0, ok: true, checked: 1, violations: [] });
    put(".enpin.json", crlfPolicy);
    expect(checkJson([".enpin.json"])).toMatchObject({ status: 0, ok: true, checked: 0, violations: [] });
  });
});
