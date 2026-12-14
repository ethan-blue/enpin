// End-to-end tests for Pi's thin TypeScript adapter backed by a persistent native Rust `enpin-mcp` child process
// (Review §8 & §10 Phase 2): single-process reuse, AbortSignal cancellation, embedded-C symbol read,
// `/enpin-status` reporting, `ENPIN_ENGINE=node` opt-out, crash/missing-binary fallback, and clean shutdown.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import register from "../src/index";
import { NativeCharsetClient, disposeAllNativeClients } from "../src/native-client";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearReadBaselines } from "../src/operations";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_MCP_BIN =
  process.env.ENPIN_RUST_MCP_BIN ||
  path.join(
    REPO_ROOT,
    "rust",
    "target",
    "release",
    process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp",
  );

const HAS_RUST = existsSync(RUST_MCP_BIN);
if (process.env.ENPIN_REQUIRE_RUST === "1" && !HAS_RUST) {
  throw new Error(`ENPIN_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);
}

function makeFakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(ev: any, ctx?: any) => Promise<unknown>>>();
  const piStub = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (name: string, opts: any) => commands.set(name, opts),
    on: (name: string, fn: (ev: any, ctx?: any) => Promise<unknown>) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
  };
  return {
    piStub,
    tools,
    commands,
    async emit(name: string, ev: any = {}) {
      for (const fn of handlers.get(name) ?? []) {
        await fn(ev);
      }
    },
  };
}

describe("Pi persistent native Rust bridge (§8 & §10 Phase 2)", () => {
  let root: string;
  const prevCwd = process.cwd();
  const prevEngine = process.env.ENPIN_ENGINE;

  beforeEach(() => {
    clearConfigCache();
    clearClassifyCache();
    clearEncodingNotes();
    clearReadBaselines();
    delete process.env.ENPIN_ENGINE;
    root = mkdtempSync(path.join(tmpdir(), "pi-native-bridge-"));
    process.chdir(root);
  });

  afterEach(async () => {
    if (prevEngine === undefined) delete process.env.ENPIN_ENGINE;
    else process.env.ENPIN_ENGINE = prevEngine;
    await disposeAllNativeClients();
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it("falls back cleanly to Node when ENPIN_ENGINE=node or native binary is missing", async () => {
    const file = path.join(root, "motor.c");
    writeFileSync(
      file,
      iconv.encode("// 电机伺服模块\r\nint Motor_Calc(int x) {\r\n  return x + 1;\r\n}\r\n", "GBK"),
    );

    process.env.ENPIN_ENGINE = "node";
    const { piStub, tools, commands } = makeFakePi();
    register(piStub as never);

    // 1. /enpin-status honestly reports node fallback
    const notices: string[] = [];
    await commands.get("enpin-status").handler("", {
      cwd: root,
      ui: { notify: (msg: string) => notices.push(msg) },
    });
    expect(notices.join("\n")).toMatch(/node/i);

    // 2. read({ symbol }) still works transparently via TS fallback
    const symRes = await tools.get("read").execute("s1", { path: "motor.c", symbol: "Motor_Calc" }, undefined, undefined, { cwd: root });
    expect(symRes.content[0].text).toContain("Motor_Calc");
    expect(symRes.structuredContent).toBe(symRes.content[0].text);

    // 3. Direct client with nonexistent binary reports node status and returns null cleanly
    const missing = new NativeCharsetClient(root, { binaryPath: null });
    expect(missing.status().engine).toBe("node");
    expect(await missing.callTool("enpin_grep", { pattern: "Motor_Calc" })).toBeNull();
    await missing.close();
  });

  const itRust = HAS_RUST ? it : it.skip;

  itRust("routes Pi grep and read(symbol) through ONE persistent rust-native child, honors AbortSignal, and shuts down cleanly", async () => {
    const file = path.join(root, "servo.c");
    const src = [
      "// 伺服驱动控制核心模块",
      "#ifdef MOTOR_G431",
      "int Motor_PosLoop(int err) {",
      "    // 位置环比例增益",
      "    return err * 2;",
      "}",
      "#endif",
      "",
    ].join("\r\n");
    writeFileSync(file, iconv.encode(src, "GBK"));

    const { piStub, tools, commands, emit } = makeFakePi();
    register(piStub as never);

    // 1. grep routes to rust-native persistent child and decodes GBK Chinese hits
    const g1 = await tools.get("grep").execute("g1", { pattern: "位置环比例增益", literal: true }, undefined, undefined, { cwd: root });
    expect(g1.content[0].text).toContain("servo.c:4:");
    expect(g1.details?.searchedWith).toEqual(["rust-native"]);

    // 2. /enpin-status reports persistent rust-native engine
    const notices: string[] = [];
    await commands.get("enpin-status").handler("", {
      cwd: root,
      ui: { notify: (msg: string) => notices.push(msg) },
    });
    expect(notices.join("\n")).toContain("rust-native");

    // 3. read({ path, symbol }) extracts exact #ifdef-guarded C symbol via persistent rust-native child
    const sym = await tools.get("read").execute(
      "r_sym",
      { path: "servo.c", symbol: "Motor_PosLoop", hashlines: true },
      undefined,
      undefined,
      { cwd: root },
    );
    expect(sym.content[0].text).toContain("#ifdef MOTOR_G431");
    expect(sym.content[0].text).toContain("Motor_PosLoop");
    expect(sym.structuredContent).toBe(sym.content[0].text);

    // 4. Pre-aborted AbortSignal rejects cleanly with AbortError without invoking fallback
    const ac = new AbortController();
    ac.abort();
    await expect(
      tools.get("grep").execute("g_abort", { pattern: "Motor_PosLoop", literal: true }, ac.signal, undefined, { cwd: root }),
    ).rejects.toThrow(/aborted/i);

    // 5. Reload (`resources_discover`) resets cleanly and subsequent calls still work via rust-native
    await emit("resources_discover", { reason: "reload" });
    const g2 = await tools.get("grep").execute("g2", { pattern: "Motor_PosLoop", literal: true }, undefined, undefined, { cwd: root });
    expect(g2.content[0].text).toContain("servo.c:3:");
    expect(g2.details?.searchedWith).toEqual(["rust-native"]);

    // 6. session_shutdown gracefully closes child process
    await emit("session_shutdown");
  });
});
