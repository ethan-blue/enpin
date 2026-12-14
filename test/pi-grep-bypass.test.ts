import { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import iconv from "iconv-lite";
import { expect, it, vi } from "vitest";

type Result = { content: { type: string; text: string }[]; details?: { searchedWith?: string[]; matchCount?: number } };
type Tool = {
  parameters: { properties: Record<string, { type: string }>; required: string[] };
  execute(id: string, input: object, signal: undefined, onUpdate: undefined, ctx: { cwd: string }): Promise<Result>;
};
type Extension = {
  tools: Map<string, { definition: Tool }>;
  handlers: Map<string, Array<(event: object, ctx: { cwd: string }) => Promise<void>>>;
};
const pi = await import("@earendil-works/pi-coding-agent");
const discover = pi.discoverAndLoadExtensions as unknown as (
  paths: string[], cwd: string, agentDir: string,
) => Promise<{ errors: unknown[]; extensions: Extension[] }>;
const extensionRoot = resolve(process.env.ENPIN_TEST_EXTENSION_ROOT || process.cwd());
const filename = ["enpin-mcp", process.platform, process.arch].join("-") + (process.platform === "win32" ? ".exe" : "");
const nativeBin = resolve(process.env.ENPIN_RUST_MCP_BIN || join(extensionRoot, "bin", filename));
const options = [{}, { bypassIndex: false }, { bypassIndex: true }];
const originalEmit = ChildProcess.prototype.emit;

async function exercise(engine: "native" | "node" | "missing") {
  const parent = resolve(tmpdir());
  const root = mkdtempSync(join(parent, "charset-pi-grep-option-"));
  const staged = new Map([
    ["a.c", Buffer.from("// \u7535\u673a UTF8\r\n", "utf8")],
    ["b.c", iconv.encode("// \u7535\u673a GBK\r\n", "gbk")],
  ]);
  for (const [file, bytes] of staged) writeFileSync(join(root, file), bytes);
  writeFileSync(join(root, ".enpin.json"), JSON.stringify({
    sourceEncoding: "UTF-8",
    overrides: [{ pattern: "b.c", encoding: "GBK", force: true, preferSourceOverUtf8: true }],
  }));
  const captured: Record<string, unknown>[] = [];
  const tap = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
    if (event === "spawn" && this.stdin && this.spawnargs.includes("--client") && this.spawnargs.includes("pi")) {
      const underlying = this.stdin.write;
      this.stdin.write = function (this: NonNullable<ChildProcess["stdin"]>, chunk: unknown, ...rest: unknown[]) {
        try {
          const packet = JSON.parse(String(chunk));
          if (packet.method === "tools/call" && packet.params?.name === "enpin_grep") captured.push(packet.params.arguments);
        } catch {
          // Non-JSON fragments are not observed, never changed.
        }
        return Reflect.apply(underlying, this, [chunk, ...rest]) as boolean;
      } as typeof underlying;
    }
    return originalEmit.call(this, event, ...args);
  });
  let extension: Extension | undefined;
  const env = {
    ENPIN_ENGINE: process.env.ENPIN_ENGINE,
    ENPIN_RUST_MCP_BIN: process.env.ENPIN_RUST_MCP_BIN,
    ENPIN_DISABLE_NAPI: process.env.ENPIN_DISABLE_NAPI,
    ENPIN_DIAGNOSTICS: process.env.ENPIN_DIAGNOSTICS,
    ENPIN_LOCK_DIR: process.env.ENPIN_LOCK_DIR,
  };
  try {
    process.env.ENPIN_ENGINE = engine === "node" ? "node" : "rust";
    process.env.ENPIN_RUST_MCP_BIN = engine === "missing" ? join(root, "absent-native") : nativeBin;
    // Spy on the persistent child MCP protocol when verifying child-process packet forwarding;
    // keep N-API enabled for `"missing"` so missing-binary fallback is exercised end-to-end.
    if (engine === "native") process.env.ENPIN_DISABLE_NAPI = "1";
    else delete process.env.ENPIN_DISABLE_NAPI;
    process.env.ENPIN_DIAGNOSTICS = "0";
    process.env.ENPIN_LOCK_DIR = join(root, "locks");
    const loaded = await discover([join(extensionRoot, "src", "index.ts")], root, root);
    expect(loaded.errors).toEqual([]);
    extension = loaded.extensions[0];
    const grep = extension.tools.get("grep")!.definition;
    expect(grep.parameters.required).toEqual(["pattern"]);
    expect(grep.parameters.properties.bypassIndex.type).toBe("boolean");
    const runs: Result[] = [];
    for (const opt of options) {
      const sameOpt = { ...opt };
      const input = { pattern: "\u7535\u673a", literal: true, glob: "*.c", limit: 8, ...opt };
      const out = await grep.execute("grep", input, undefined, undefined, { cwd: root });
      expect(Object.hasOwn(input, "bypassIndex")).toBe(Object.hasOwn(sameOpt, "bypassIndex"));
      if ("bypassIndex" in sameOpt) expect(input.bypassIndex).toBe(sameOpt.bypassIndex);
      expect(out.content.map(x => x.text).join("\n")).toBe("a.c:1: // \u7535\u673a UTF8\nb.c:1: // \u7535\u673a GBK");
      expect(out.details?.searchedWith).toBeDefined();
      if (engine === "native") expect(out.details?.searchedWith).toEqual(["rust-native"]);
      else expect(out.details?.searchedWith).not.toContain("rust-native");
      runs.push(out);
    }
    expect(runs[2]).toEqual(runs[0]);
    expect(runs[1]).toEqual(runs[0]);
    expect(captured.map(x => [Object.hasOwn(x, "bypassIndex"), x.bypassIndex]))
      .toEqual(engine === "native" ? [[false, undefined], [false, undefined], [true, true]] : []);
    for (const [file, bytes] of staged) expect(readFileSync(join(root, file))).toEqual(bytes);
  } finally {
    try {
      for (const close of extension?.handlers.get("session_shutdown") ?? []) await close({}, { cwd: root });
    } finally {
      tap.mockRestore();
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (dirname(resolve(root)) === parent) rmSync(root, { recursive: true, force: true });
    }
  }
}

it.skipIf(!existsSync(nativeBin))("real Pi loads the optional flag and sends only explicit true to the native binary", async () => {
  await exercise("native");
});
it.each(["node", "missing"] as const)("real Pi preserves the %s fallback and keeps all results exact", async (mode) => {
  await exercise(mode);
});
it("real Pi honors bypassIndex through the in-process Rust N-API engine without spawning a child", async () => {
  const { NapiCoreSession } = await import("../src/native-napi");
  const probe = new NapiCoreSession(tmpdir());
  const available = probe.isAvailable();
  probe.destroy();
  if (!available) return;

  const parent = resolve(tmpdir());
  const root = mkdtempSync(join(parent, "charset-pi-grep-napi-bypass-"));
  try {
    writeFileSync(join(root, "a.c"), Buffer.from("// \u7535\u673a UTF8\r\n", "utf8"));
    writeFileSync(join(root, "b.c"), iconv.encode("// \u7535\u673a GBK\r\n", "gbk"));
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({
      sourceEncoding: "UTF-8",
      overrides: [{ pattern: "b.c", encoding: "GBK", force: true, preferSourceOverUtf8: true }],
    }));
    const s = new NapiCoreSession(root);
    try {
      const live = await s.grep({ cwd: root, pattern: "\u7535\u673a", literal: true, glob: "*.c", bypassIndex: true });
      expect(live?.usedIndex).toBe(false);
      expect(live?.text).toBe("a.c:1: // \u7535\u673a UTF8\nb.c:1: // \u7535\u673a GBK");
    } finally {
      s.destroy();
    }
  } finally {
    if (dirname(resolve(root)) === parent) rmSync(root, { recursive: true, force: true });
  }
});
