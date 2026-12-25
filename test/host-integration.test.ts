import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
// Host integration tests: ExtensionAPI tool and command registration and discoverAndLoadExtensions loader verification.
import { ChildProcess } from "node:child_process";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import register from "../src/index";
import { PLUGIN_VERSION } from "../src/version";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearReadBaselines } from "../src/operations";
import { disposeAllNativeClients } from "../src/native-client";
import { clearEncodingNotes } from "../src/notify";

const pi = await import("@earendil-works/pi-coding-agent");
const { VERSION, discoverAndLoadExtensions } = pi as typeof pi & {
  discoverAndLoadExtensions: (
    configuredPaths: string[],
    cwd: string,
    agentDir?: string,
  ) => Promise<{ extensions: unknown[]; errors: { path: string; error: string }[] }>;
};

function hostPkgVersion(): string {
  let dir = fileURLToPath(new URL(".", import.meta.url));
  for (;;) {
    const pkgPath = join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { name?: string; version?: string };
      if (pkg.name === "@earendil-works/pi-coding-agent") return pkg.version!;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error("cannot locate pi-coding-agent package.json");
    dir = parent;
  }
}

interface CapturedTool {
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  execute: (id: string, input: Record<string, unknown>, ...rest: unknown[]) => Promise<{
    content?: { type: string; text?: string }[];
    isError?: boolean;
    details?: { diff?: string; patch?: string };
  }>;
}

function makeFakePi() {
  const tools = new Map<string, CapturedTool>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
  const piStub = {
    registerTool: (t: CapturedTool) => tools.set(t.name, t),
    registerCommand: (name: string, opts: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) =>
      commands.set(name, opts),
    on: () => () => undefined,
  };
  return { piStub, tools, commands };
}

let root: string;
const prevCwd = process.cwd();
beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearReadBaselines();
  root = mkdtempSync(join(tmpdir(), "charset-host-"));
  process.chdir(root);
});
afterEach(async () => {
  await disposeAllNativeClients();
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

describe("宿主与插件版本核对", () => {
  it("核对宿主 pi 版本", () => {
    expect(VERSION).toBe(hostPkgVersion());
    if (process.env.PI_HOST_VERSION) expect(VERSION).toBe(process.env.PI_HOST_VERSION);
  });
  it("PLUGIN_VERSION 与 package.json 版本一致", async () => {
    const pkg = JSON.parse(readFileSync(resolve(prevCwd, "package.json"), "utf-8")) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});

describe("扩展注册与工具调用", () => {
  it("注册 read/write/edit/apply_patch/grep 五工具与全部八个 /enpin* 命令", () => {
    const { piStub, tools, commands } = makeFakePi();
    register(piStub as never);
    expect([...tools.keys()].sort()).toEqual(["apply_patch", "edit", "grep", "read", "write"]);
    for (const tool of tools.values()) {
      expect(tool.description?.startsWith("[enpin] "), `${tool.name} description`).toBe(true);
      expect(tool.promptSnippet, `${tool.name} promptSnippet`).toMatch(/\benpin\b/i);
    }
    const names = [
      "enpin",
      "enpin-convert",
      "enpin-explain",
      "enpin-init",
      "enpin-normalize-eol",
      "enpin-scan",
      "enpin-status",
      "enpin-undo",
    ];
    expect([...commands.keys()].sort()).toEqual(names);
    expect([...commands.keys()].some((name) => name.startsWith("charset"))).toBe(false);
  });

  it("/enpin-init 支持预设模板与自动扫描脚手架，并拒绝无 --force 覆盖", async () => {
    const { piStub, commands } = makeFakePi();
    register(piStub as never);

    const previewNotes: string[] = [];
    await commands.get("enpin-init")!.handler("embedded-c --dry-run", {
      ui: { notify: (m: string) => previewNotes.push(m) },
    });
    expect(previewNotes.join("\n")).toContain("embedded-c");
    expect(existsSync(join(root, ".enpin.json"))).toBe(false);

    const writeNotes: string[] = [];
    await commands.get("enpin-init")!.handler("embedded-c", {
      ui: { notify: (m: string) => writeNotes.push(m) },
    });
    expect(existsSync(join(root, ".enpin.json"))).toBe(true);
    expect(readFileSync(join(root, ".enpin.json"), "utf-8")).toContain("src/**/*.c");

    const dupNotes: { msg: string; level: string }[] = [];
    await commands.get("enpin-init")!.handler("all-utf8", {
      ui: { notify: (msg: string, level: string) => dupNotes.push({ msg, level }) },
    });
    expect(dupNotes[0]?.level).toBe("warning");
    expect(readFileSync(join(root, ".enpin.json"), "utf-8")).toContain("src/**/*.c");

    writeFileSync(join(root, "legacy.c"), iconv.encode("/* 中文注释 */\r\nint x = 1;\r\n", "gbk"));
    const scanNotes: string[] = [];
    await commands.get("enpin-scan")!.handler("--ext c", {
      ui: { notify: (m: string) => scanNotes.push(m) },
    });
    expect(scanNotes.join("\n")).toContain("扫描根目录");
  });

  it("read -> edit -> read：GBK 文件中文替换并保持 GBK/CRLF", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "sample.c");
    const original = iconv.encode("/* 中文旧值 */\r\nint value = 1;\r\n", "gbk");
    writeFileSync(p, original);

    const r1 = await tools.get("read")!.execute("r1", { path: p });
    expect(r1.isError !== true).toBe(true);
    expect(r1.content!.some((c) => c.text?.includes("中文旧值"))).toBe(true);

    const e = await tools.get("edit")!.execute("e1", { path: p, edits: [{ oldText: "中文旧值", newText: "中文新值" }] });
    expect(e.isError !== true).toBe(true);
    expect(typeof e.details?.diff).toBe("string");
    expect(readFileSync(p).equals(iconv.encode("/* 中文新值 */\r\nint value = 1;\r\n", "gbk"))).toBe(true);

    const r2 = await tools.get("read")!.execute("r2", { path: p });
    expect(r2.content!.some((c) => c.text?.includes("中文新值"))).toBe(true);
  });

  it("write -> read -> grep：新建 GBK 文件后混合编码目录搜索双侧命中", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(
      join(root, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "UTF-8",
        overrides: [{ pattern: "*.c", encoding: "GBK", writeEncoding: "GBK" }],
      }),
    );
    mkdirSync(join(root, "src"), { recursive: true });

    const w = await tools.get("write")!.execute("w1", {
      path: join(root, "src", "gbk源.c"),
      content: "int gbk文件 = 1;\n",
    });
    expect(w.isError !== true).toBe(true);
    expect(iconv.decode(readFileSync(join(root, "src", "gbk源.c")), "gbk")).toBe("int gbk文件 = 1;\n");

    writeFileSync(join(root, "src", "utf8注.md"), "同一关键词：gbk文件\n", "utf-8");

    const g = await tools.get("grep")!.execute("g1", { pattern: "gbk文件", path: join(root, "src") });
    const text = (g.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(text.includes("gbk源.c")).toBe(true);
    expect(text.includes("utf8注.md")).toBe(true);
    expect(g.isError !== true).toBe(true);
  });

  it("混合换行文件：read 正常返回，edit 拒绝修改且字节不变", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "mixed.c");
    const original = iconv.encode("/* 中文 */\r\nint a;\n", "gbk");
    writeFileSync(p, original);

    const r = await tools.get("read")!.execute("r1", { path: p });
    expect(r.content!.some((c) => c.text?.includes("int a;"))).toBe(true);

    await expect(tools.get("edit")!.execute("e1", { path: p, edits: [{ oldText: "int a;", newText: "int b;" }] }))
      .rejects.toThrow(/混合换行/);
    expect(readFileSync(p).equals(original)).toBe(true);
  });

  it("读取后文件被外部修改：write 拒绝并保留外部内容", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "stale.c");
    writeFileSync(p, iconv.encode("/* v1 */\r\n", "gbk"));

    await tools.get("read")!.execute("r1", { path: p });
    const external = iconv.encode("/* 外部 v2 */\r\n", "gbk");
    writeFileSync(p, external);

    await expect(tools.get("write")!.execute("w1", { path: p, content: "/* v1 改 */\r\n" })).rejects.toThrow(
      /外部修改|不一致/,
    );
    expect(readFileSync(p).equals(external)).toBe(true);
  });

  it("/enpin-status 输出插件版本、Pi 版本、cwd 与配置位置", async () => {
    const { piStub, commands } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const notes: string[] = [];
    await commands.get("enpin-status")!.handler("", {
      ui: { notify: (m: string) => notes.push(m) },
    });
    const text = notes.join("\n");
    expect(text).toContain(PLUGIN_VERSION);
    expect(text).toContain(VERSION);
    expect(text).toContain(".enpin.json");
  });
});

describe("discoverAndLoadExtensions 加载器集成", () => {
  it("从源码路径加载扩展无错误", async () => {
    const extPath = resolve(prevCwd, "src", "index.ts");
    const result = await discoverAndLoadExtensions([extPath], root, root);
    expect(result.errors).toEqual([]);
    expect(result.extensions.length).toBeGreaterThan(0);

    // Verify loaded extension tools and before_agent_start handler carry enpin identity.
    const ext = result.extensions[0] as {
      tools?: Map<string, { definition?: { description?: string; promptSnippet?: string } }>;
      handlers?: Map<string, ((event: any, ctx?: any) => Promise<any>)[]>;
    };
    if (ext?.tools instanceof Map) {
      for (const name of ["read", "write", "edit", "apply_patch", "grep"]) {
        const def = ext.tools.get(name)?.definition;
        expect(def?.description?.startsWith("[enpin] "), `loaded ${name}.description`).toBe(true);
        expect(def?.promptSnippet, `loaded ${name}.promptSnippet`).toMatch(/\benpin\b/i);
      }
    }
    const startHandlers = ext?.handlers?.get("before_agent_start");
    if (Array.isArray(startHandlers) && startHandlers.length > 0) {
      const out = await startHandlers[0]({ type: "before_agent_start", systemPrompt: "Base" }, { cwd: root });
      expect(out?.systemPrompt).toMatch(/native extension/i);
      expect(out?.systemPrompt).toMatch(/do not search for MCP tools/i);
    }
  });
});

it("counts only verified distinct lines toward the registered grep limit", async () => {
  const { piStub, tools } = makeFakePi();
  register(piStub as never);
  writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
  const bytes = iconv.encode("丂\r\n丂\r\n@一\r\n@二\r\n", "gbk");
  expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x81, 0x40]));
  writeFileSync(join(root, "a.c"), bytes);
  writeFileSync(join(root, "b.c"), "中文 @\r\n");
  writeFileSync(join(root, "c.c"), "@ ascii\r\n");
  const grep = tools.get("grep")!;
  for (const limit of [1, 2]) {
    const result = await grep.execute("limited", { path: "a.c", literal: true, pattern: "@", limit, context: 1 });
    const actual = result.content?.[0].text ?? "";
    expect(actual.split("\n").filter(line => /^a\.c:\d+:/.test(line))).toEqual(["a.c:3: @一", "a.c:4: @二"].slice(0, limit));
    expect(actual).toContain("a.c-2- 丂");
    expect(actual).toContain(limit + " matches limit reached");
  }
  const mixed = await grep.execute("mixed", { glob: "*.c", pattern: "@|中文", limit: 6 });
  expect(mixed.content?.[0].text?.split("\n")).toEqual(["a.c:3: @一", "a.c:4: @二", "b.c:1: 中文 @", "c.c:1: @ ascii"]);
  expect(readFileSync(join(root, "a.c"))).toEqual(bytes);
});

it.skipIf(!process.env.CHARSET_LOOKUP_TIMINGS)("measures literal grep and host filename lookup", async () => {
  for (let i = 0; i < 256; i++) {
    const name = i === 255 ? "needle-file.c" : "unit-" + i + ".c";
    const body = "示例\r\n" + (i === 255 ? "NEEDLE" : "filler") + "\r\n";
    writeFileSync(join(root, name), iconv.encode(body, i % 2 ? "gbk" : "utf8"));
  }
  const { piStub, tools } = makeFakePi();
  register(piStub as never);
  expect(tools.has("find")).toBe(false);
  const grep = tools.get("grep")!;
  const find = pi.createFindTool(root);
  const times = { grep: [] as number[], find: [] as number[] };
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    const hit = await grep.execute("literal", { pattern: "NEEDLE", literal: true, glob: "*.c" });
    times.grep.push(performance.now() - start);
    expect(hit.content?.[0].text).toBe("needle-file.c:2: NEEDLE");
    const findStart = performance.now();
    const file = await find.execute("filename", { pattern: "needle-*.c" });
    times.find.push(performance.now() - findStart);
    expect(file.content).toEqual([{ type: "text", text: "needle-file.c" }]);
  }
  writeFileSync(process.env.CHARSET_LOOKUP_TIMINGS!, JSON.stringify(times));
}, 120_000);

it("keeps Chinese grep paths intact across UTF-8 byte boundaries", async () => {
  // Explicitly exercises the Node `rg --json` stream decoder with 1-byte stdout chunking.
  const prevEngine = process.env.ENPIN_ENGINE;
  process.env.ENPIN_ENGINE = "node";
  const { piStub, tools } = makeFakePi();
  register(piStub as never);
  writeFileSync(join(root, "控制.c"), "第一行\r\n控制 NEEDLE\r\n");
  const emit = ChildProcess.prototype.emit;
  let splitBytes = 0;
  const probe = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
    if (event === "spawn" && this.spawnargs.includes("--json")) {
      const stdout = this.stdout!;
      const push = stdout.push.bind(stdout);
      stdout.push = (chunk, encoding) => {
        if (!Buffer.isBuffer(chunk)) return push(chunk, encoding);
        // Feed the real rg JSON to the stream decoder one byte at a time.
        let ready = true;
        for (let i = 0; i < chunk.length; i++) {
          ready = push(chunk.subarray(i, i + 1));
          splitBytes++;
        }
        return ready;
      };
    }
    return emit.call(this, event, ...args);
  });
  try {
    const result = await tools.get("grep")!.execute("split", { pattern: "NEEDLE", literal: true });
    expect(splitBytes).toBeGreaterThan(0);
    expect(result.content).toEqual([{type: "text", text: "控制.c:2: 控制 NEEDLE"}]);
  } finally {
    probe.mockRestore();
    if (prevEngine === undefined) delete process.env.ENPIN_ENGINE;
    else process.env.ENPIN_ENGINE = prevEngine;
  }
});

it("checks dense grep context against independently rendered blocks", async () => {
  // White-box checks Node `rg --json` + `pi.truncateHead` details parity.
  const prevEngine = process.env.ENPIN_ENGINE;
  process.env.ENPIN_ENGINE = "node";
  try {
  const {piStub, tools} = makeFakePi();
  register(piStub as never);
  const files = ["a控制.c", "b模块.c", "c数据.c"];
  const encodings = ["utf8", "gbk", "gb18030"];
  const chars = ["中文", "模块", "𠀀"];
  const rows = files.map((_, f) => Array.from({length: 96}, (_, i) => `int HIT_${i}; // ${chars[f]}`));
  writeFileSync(join(root, ".enpin.json"), JSON.stringify({sourceEncoding: "UTF-8", overrides:
    files.map((pattern, i) => ({pattern, encoding: encodings[i]}))}));
  files.forEach((file, i) => writeFileSync(join(root, file), iconv.encode(rows[i].join("\r\n"), encodings[i])));
  const samples = [];
  const profile = process.env.CHARSET_DENSE_TIMINGS;
  for (let sample = 0; sample < (profile ? 6 : 1); sample++) {
    for (const [limit, context] of [[1,1], [95,0], [96,1], [97,2], [289,0], [289,64]]) {
      const single = limit < 200;
      const expected: string[] = [];
      for (let f = 0; f < (single ? 1 : files.length); f++) {
        for (let i = 0; i < Math.min(limit, rows[f].length); i++) {
          for (let j = Math.max(0,i-context); j <= Math.min(95,i+context); j++) {
            expected.push(j === i ? `${files[f]}:${j+1}: ${rows[f][j]}` : `${files[f]}-${j+1}- ${rows[f][j]}`);
          }
        }
      }
      const ref = pi.truncateHead(expected.join("\n"), {maxLines: Number.MAX_SAFE_INTEGER});
      let childMs = 0, callbackMs = 0, closedAt = 0;
      let fileReads = 0, readMs = 0;
      const targets = new Set(files.map(file => join(root, file)));
      const originalRead = fs.readFileSync;
      const readProbe = vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof originalRead>) => {
        if (!targets.has(String(args[0]))) return originalRead(...args);
        const start = performance.now();
        const bytes = originalRead(...args);
        readMs += performance.now() - start;
        fileReads++;
        return bytes;
      });
      syncBuiltinESMExports();
      const emit = ChildProcess.prototype.emit;
      const observer = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
        if (event === "spawn" && this.spawnargs.includes("--json")) {
          const start = performance.now();
          let chunk = 0;
          this.stdout!.prependListener("data", () => {chunk = performance.now();});
          this.stdout!.on("data", () => {callbackMs += performance.now()-chunk;});
          this.once("close", () => {closedAt = performance.now(); childMs += closedAt-start;});
        }
        return emit.call(this,event,...args);
      });
      const byteProbe = !profile && context === 64 ? vi.spyOn(Buffer, "byteLength") : undefined;
      try {
        const start = performance.now();
        const result = await tools.get("grep")!.execute("dense", {path: single ? files[0] : ".", pattern: "HIT_", literal: true, limit, context});
        const end = performance.now();
        if (byteProbe) {
          const largest = byteProbe.mock.calls.reduce((n, [value]) =>
            typeof value === "string" ? Math.max(n, value.length) : n, 0);
          expect(largest).toBeLessThan(52 * 1024);
        }
        const text = result.content?.[0].text ?? "";
        expect(text.split("\n\n[")[0]).toBe(ref.content);
        expect((result.details as {truncation?: unknown}).truncation).toEqual(ref.truncated ? ref : undefined);
        expect(text.includes("matches limit reached")).toBe(limit <= 96);
        samples.push({sample, limit, context, totalMs:end-start, childMs, callbackMs, afterCloseMs:end-closedAt,
          fileReads, readMs, bytes:ref.totalBytes, retained:ref.outputBytes});
      } finally {
        byteProbe?.mockRestore();
        observer.mockRestore();
        readProbe.mockRestore();
        syncBuiltinESMExports();
      }
    }
  }
  if (profile) writeFileSync(profile, JSON.stringify(samples));
  } finally {
    if (prevEngine === undefined) delete process.env.ENPIN_ENGINE;
    else process.env.ENPIN_ENGINE = prevEngine;
  }
}, 120_000);

it("exercises the tools on isolated repository samples", async () => {
  const names = ["version.ts", "grep.ts", "CONFIG-GUIDE.md"];
  const paths = ["src/version.ts", "src/grep-core.ts", "docs/CONFIG-GUIDE.md"];
  const original = paths.map(p => readFileSync(join(prevCwd, p)));
  names.forEach((name, i) => writeFileSync(join(root, name), original[i]));
  writeFileSync(join(root, ".ignore"), "ignored.ts\n");
  writeFileSync(join(root, "ignored.ts"), "const contextValue = 0;\n");
  const {piStub, tools} = makeFakePi();
  register(piStub as never);
  const timings: Record<string, number> = {};
  const measure = async <T,>(name: string, action: () => Promise<T>) => {
    const start = performance.now();
    const result = await action();
    timings[name] = Number((performance.now() - start).toFixed(2));
    return result;
  };
  const call = async (name: string, args: Record<string, unknown>) =>
    (await tools.get(name)!.execute("self", args)).content?.[0]?.text ?? "";
  for (const context of [0, 1]) {
    const pattern = "contextValue";
    const expected: string[] = [];
    names.forEach((name, f) => {
      const lines = original[f].toString("utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!line.includes(pattern)) return;
        for (let j = Math.max(0,i-context); j <= Math.min(lines.length-1,i+context); j++) {
          expected.push(i === j ? `${name}:${j+1}: ${lines[j]}` : `${name}-${j+1}- ${lines[j]}`);
        }
      });
    });
    expect(expected.length).toBeGreaterThan(1);
    const actual = await measure("grepContext"+context, () => call("grep", {path: ".", pattern, literal: true, context}));
    expect(actual === expected.join("\n")).toBe(true);
  }
  // The host find tool needs fd, which some hosted images download at run time; that download is
  // Pi's dependency, not this extension's, so an unavailable fd only skips this assertion.
  try {
    const found = await measure("find", () => pi.createFindTool(root).execute("self", {pattern: "*.ts"}));
    const first = found.content[0];
    expect(first.type === "text" && first.text.split(/\r?\n/).sort().join(",") === "grep.ts,version.ts").toBe(true);
  } catch (error) {
    if (!/fd is not available/.test(String(error))) throw error;
    timings.find = null as never;
  }
  const title = original[2].toString("utf8").split(/\r?\n/,1)[0];
  const doc = await measure("markdown", () => call("grep", {path: names[2], pattern: title, literal: true}));
  expect(doc === names[2]+":1: "+title).toBe(true);
  const path = names[0];
  const source = original[0].toString("utf8");
  const read = await measure("read", () => call("read", {path}));
  expect(read.trimEnd() === source.replace(/\r\n/g,"\n").trimEnd()).toBe(true);
  const oldText = "Synchronized with";
  const newText = "Kept in sync with";
  expect(source.split(oldText)).toHaveLength(2);
  const edit = (from: string, to: string) => call("edit", {path, edits: [{oldText: from, newText: to}]});
  await measure("edit", () => edit(oldText,newText));
  const changed = Buffer.from(source.replace(oldText,newText));
  expect(readFileSync(join(root,path)).equals(changed)).toBe(true);
  await expect(edit(oldText,newText)).rejects.toThrow();
  expect(readFileSync(join(root,path)).equals(changed)).toBe(true);
  await edit(newText,oldText);
  expect(readFileSync(join(root,path)).equals(original[0])).toBe(true);
  expect(paths.every((p,i) => readFileSync(join(prevCwd,p)).equals(original[i]))).toBe(true);
  if (process.env.CHARSET_SELF_TIMINGS) process.stdout.write(JSON.stringify(timings)+"\n");
});
