import register from "../../src/index";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createFindTool } from "@earendil-works/pi-coding-agent";
import { it, expect, vi } from "vitest";
import { createEncodingGrepDefinition, findRg, resetRgCache } from "../../src/grep";

it("closes the limited rg process before returning", async () => {
  if (!findRg()) return;
  const root = mkdtempSync(join(tmpdir(), "grep-close-"));
  let starts = 0, closes = 0;
  const emit = ChildProcess.prototype.emit;
  const probe = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
    if (event === "spawn") {
      starts++;
      this.once("close", () => { closes++; });
    }
    return emit.call(this, event, ...args);
  });
  try {
    writeFileSync(join(root, "many.c"), "HIT\r\n".repeat(10000));
    const tool = createEncodingGrepDefinition(root);
    const hit = await tool.execute("limit", {pattern: "HIT", literal: true, limit: 1}, undefined, undefined, undefined as never);
    expect(hit.details?.matchLimitReached).toBe(1);
    expect(starts).toBe(1);
    expect(closes).toBe(starts);
  } finally {
    probe.mockRestore();
    rmSync(root, {recursive: true, force: true});
  }
});

it.skipIf(!findRg())("reports rg syntax failures and honors an expired deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "charset-errors-"));
  try {
    writeFileSync(join(root, "sample.txt"), "NEEDLE\n");
    const grep = createEncodingGrepDefinition(root);
    await expect(grep.execute("bad", {pattern: "("}, undefined, undefined, undefined as never)).rejects.toThrow(/regex parse error/i);


    const deadline = AbortSignal.timeout(1);
    await new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), {once: true}));
    const stopped = await grep.execute("deadline", {pattern: "NEEDLE"}, deadline, undefined, undefined as never);
    expect(stopped.details?.searchedWith).toEqual([]);
    expect(stopped.content).toEqual([{type: "text", text: "No matches found"}]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

async function profileContent(root: string, timings: Record<string, number[]>) {
  const previous = process.cwd();
  process.chdir(root);
  let grep: ReturnType<typeof createEncodingGrepDefinition> | undefined;
  try {
    register({
      on() {}, registerCommand() {},
      registerTool(tool: ReturnType<typeof createEncodingGrepDefinition>) {
        if (tool.name === "grep") grep = tool;
      },
    } as never);
  } finally {
    process.chdir(previous);
  }
  if (!grep) throw new Error("grep registration missing");
  const record = (key: string, value: number) => (timings[key] ??= []).push(value);
  for (const mode of ["literal", "regex", "limited"]) {
    for (let i = 0; i < 11; i++) {
      const commands: string[][] = [];
      let callbackMs = 0;
      const emit = ChildProcess.prototype.emit;
      const probe = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
        if (event === "spawn" && this.spawnargs.includes("--json")) {
          commands.push([...this.spawnargs]);
          const pass = commands.length;
          const start = performance.now();
          this.once("close", () => record(mode + ".child" + pass, performance.now() - start));
          let chunkStart = 0;
          this.stdout!.prependListener("data", () => { chunkStart = performance.now(); });
          this.stdout!.on("data", () => { callbackMs += performance.now() - chunkStart; });
        }
        return emit.call(this, event, ...args);
      });
      try {
        const start = performance.now();
        const pattern = mode === "literal" ? "NEEDLE" : "^NEEDL[E]";
        const result = await grep.execute("paired", {pattern, literal: mode === "literal", limit: mode === "limited" ? 1 : 100}, undefined, undefined, undefined as never);
        record(mode + ".total", performance.now() - start);
        record(mode + ".callbacks", callbackMs);
        const line = "src/group3/mod31/needle-file.c:2: NEEDLE";
        const output = result.content[0];
        expect(output.type === "text" && output.text.split("\n")[0]).toBe(line);
        expect(result.details?.matchLimitReached).toBe(mode === "limited" ? 1 : undefined);
        expect(result.details?.skippedPasses).toEqual([]);
        // Passes run concurrently. With limit one the UTF-8 pass trusts the ASCII target line first and
        // stops the other two, which still count as searched because they started.
        expect(result.details?.searchedWith).toEqual(mode === "literal" ? ["UTF-8"] : ["UTF-8", "BIG5", "GB18030"]);
      } finally {
        probe.mockRestore();
      }
      let rawHits = 0;
      for (const [index, [bin, ...args]] of commands.entries()) {
        const start = performance.now();
        const out = execFileSync(bin, args, {encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024});
        record(mode + ".replay" + (index + 1), performance.now() - start);
        for (const row of out.trim().split("\n")) {
          if (JSON.parse(row).type === "match") rawHits++;
        }
      }
      // One rg command per started pass; replayed in full, each finds the single target line.
      expect(rawHits).toBe(mode === "literal" ? 1 : 3);
    }
  }
}

it.skipIf(!process.env.CHARSET_TREE_TIMINGS)("profiles a mixed tree with ignored hits", async () => {
  const root = mkdtempSync(join(tmpdir(), "charset-tree-"));
  const timings: Record<string, number[]> = {};
  const measure = async <T>(name: string, action: () => T | Promise<T>) => {
    const start = performance.now();
    const result = await action();
    (timings[name] ??= []).push(performance.now() - start);
    return result;
  };
  try {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".gitignore"), "ignored/\n");
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, "ignored", "needle-hidden.c"), "NEEDLE\r\n");
    for (let d = 0; d < 32; d++) {
      const dir = join(root, "src", "group" + (d % 4), "mod" + d);
      mkdirSync(dir, {recursive: true});
      for (let i = 0; i < 64; i++) {
        const target = d === 31 && i === 63;
        writeFileSync(join(dir, target ? "needle-file.c" : "unit" + i + ".c"),
          iconv.encode("示例\r\n" + (target ? "NEEDLE" : "filler") + "\r\n", i % 2 ? "gbk" : "utf8"));
      }
    }
    const grep = createEncodingGrepDefinition(root);
    const find = createFindTool(root);
    for (let i = 0; i < 11; i++) {
      resetRgCache();
      const rg = await measure("rgDiscovery", () => findRg());
      if (!rg) throw new Error("ripgrep required");
      await measure("rgVersion", () => execFileSync(rg, ["--version"]));
      await measure("rgFiles", () => execFileSync(rg, ["--files", "--glob", "!**/.git/**", root]));
      const expected = "src/group3/mod31/needle-file.c";
      const result = await measure("grep", () => grep.execute("literal", { pattern: "NEEDLE", literal: true }, undefined, undefined, undefined as never));
      expect(result.content).toEqual([{type: "text", text: expected + ":2: NEEDLE"}]);
      const emit = ChildProcess.prototype.emit;
      const startFind = performance.now();
      let fd = "";
      const probe = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event, ...args) {
        if (event === "spawn" && this.spawnargs.includes("--glob")) {
          fd = this.spawnfile;
          (timings.findToSpawn ??= []).push(performance.now() - startFind);
        }
        return emit.call(this, event, ...args);
      });
      try {
        const file = await measure("find", () => find.execute("filename", {pattern: "needle-*.c"}));
        expect(file.content[0].type === "text" && file.content[0].text.replaceAll("\\", "/")).toBe(expected);
      } finally {
        probe.mockRestore();
      }
      expect(fd).toBeTruthy();
      await measure("fdVersion", () => execFileSync(fd, ["--version"]));
      await measure("readDecode", () => iconv.decode(readFileSync(join(root, expected)), "gbk").split("\r\n"));
    }
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({
      sourceEncoding: "UTF-8", autoCandidates: ["GB18030", "BIG5"],
      overrides: [{ pattern: "**/needle-file.c", encoding: "GBK" }],
    }));
    await profileContent(root, timings);
    writeFileSync(process.env.CHARSET_TREE_TIMINGS!, JSON.stringify(timings));
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}, 120_000);
