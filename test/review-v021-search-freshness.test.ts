// Differential regressions for review 5.3: hot-index freshness (directory moved in, nested config change,
// ignore rules under external modification) and the ignoreCase prefilter counterexamples. Node always scans
// live; the native default (indexed) and bypass paths must agree with it after the watcher settles.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { JsonRpcClient } from "./review-v021-differential.test";

const REPO_ROOT = path.resolve(__dirname, "..");
// Release gate: ENPIN_*_MCP_BIN point these at the backends inside the candidate npm package.
const NODE_MCP_BIN = process.env.ENPIN_NODE_MCP_BIN ?? path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");
const RUST_MCP_BIN = process.env.ENPIN_RUST_MCP_BIN ?? path.join(REPO_ROOT, "rust", "target", "release", process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp");
const HAS_RUST = existsSync(RUST_MCP_BIN);
if (process.env.ENPIN_REQUIRE_RUST === "1" && !HAS_RUST) throw new Error(`ENPIN_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hits = (text: string) => (text.match(/:\d+: /g) ?? []).length;
const engines: { id: string; start: (cwd: string) => Promise<JsonRpcClient>; bypass: boolean }[] = [
  { id: "node", start: async (cwd: string) => new JsonRpcClient(process.execPath, [NODE_MCP_BIN, "--cwd", cwd], cwd), bypass: false },
  ...(HAS_RUST ? [
    { id: "rust-index", start: async (cwd: string) => new JsonRpcClient(RUST_MCP_BIN, ["--cwd", cwd], cwd), bypass: false },
    { id: "rust-bypass", start: async (cwd: string) => new JsonRpcClient(RUST_MCP_BIN, ["--cwd", cwd], cwd), bypass: true },
  ] : []),
];

let root: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "enpin-fresh-"));
  outside = mkdtempSync(path.join(tmpdir(), "enpin-outside-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

async function settledSearch(client: JsonRpcClient, bypass: boolean, args: Record<string, unknown>, expectHits: number, maxMs = 4000) {
  const deadline = Date.now() + maxMs;
  let last = "";
  for (;;) {
    const r = await client.call("enpin_grep", { ...args, ...(bypass ? { bypassIndex: true } : {}) });
    last = r.text;
    if (hits(r.text) === expectHits || Date.now() > deadline) return { text: last, hits: hits(r.text) };
    await sleep(150);
  }
}

for (const engine of engines) {
  describe(`${engine.id}: index freshness and conservative filters`, () => {
    let client: JsonRpcClient;
    beforeEach(async () => {
      client = await engine.start(root);
      await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    });
    afterEach(async () => { await client?.close(); });

    it("finds files in a directory moved into the root after the index was built", async () => {
      writeFileSync(path.join(root, "base.c"), "int base = 0;\r\n");
      await client.call("enpin_grep", { pattern: "MOVEDNEEDLE", literal: true });
      mkdirSync(path.join(outside, "incoming", "deep"), { recursive: true });
      writeFileSync(path.join(outside, "incoming", "moved.c"), "int MOVEDNEEDLE = 1;\r\n");
      writeFileSync(path.join(outside, "incoming", "deep", "deeper.c"), "int MOVEDNEEDLE = 2;\r\n");
      renameSync(path.join(outside, "incoming"), path.join(root, "incoming"));
      const r = await settledSearch(client, engine.bypass, { pattern: "MOVEDNEEDLE", literal: true }, 2);
      expect(r.hits, r.text).toBe(2);
    });

    it("re-decodes a subtree when its own .enpin.json changes", async () => {
      writeFileSync(path.join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
      mkdirSync(path.join(root, "sub"));
      writeFileSync(path.join(root, "sub", ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
      // D6 D0 is "中" in GBK and "ﾖﾐ" in Shift_JIS; the bytes never change, only the declaration does.
      const file = path.join(root, "sub", "legacy.c");
      writeFileSync(file, Buffer.concat([Buffer.from("// "), Buffer.from([0xd6, 0xd0]), Buffer.from("\r\nint x = 0;\r\n")]));
      const before = await settledSearch(client, engine.bypass, { pattern: "中", literal: true }, 1);
      expect(hits(before.text)).toBe(1);
      const readBefore = await client.call("enpin_read", { path: file, ranges: "[[1,1]]" });
      expect(readBefore.text).toContain("中");
      writeFileSync(path.join(root, "sub", ".enpin.json"), JSON.stringify({ sourceEncoding: "Shift_JIS" }));
      const after = await settledSearch(client, engine.bypass, { pattern: "中", literal: true }, 0);
      expect(hits(after.text), after.text).toBe(0);
      const readAfter = await client.call("enpin_read", { path: file, ranges: "[[1,1]]" });
      expect(readAfter.text).toContain("ﾖﾐ");
      expect(readAfter.text).not.toContain("中");
    });

    it("re-decodes a scoped index when its ancestor configuration changes", async () => {
      const cfg = path.join(root, ".enpin.json");
      writeFileSync(cfg, JSON.stringify({ sourceEncoding: "GBK" }));
      mkdirSync(path.join(root, "src"));
      writeFileSync(path.join(root, "src", "legacy.c"), Buffer.from([0xd6, 0xd0]));
      const query = { path: "src", literal: true };
      const before = await client.call("enpin_grep", { ...query, pattern: "中", bypassIndex: engine.bypass });
      expect(hits(before.text)).toBe(1);
      expect(before.structured.text).toContain("legacy.c:1: 中");
      writeFileSync(cfg, JSON.stringify({ sourceEncoding: "Shift_JIS" }));
      const next = await settledSearch(client, engine.bypass, { ...query, pattern: "ﾖﾐ" }, 1);
      expect(next.hits, next.text).toBe(1);
      const old = await client.call("enpin_grep", { ...query, pattern: "中", bypassIndex: engine.bypass });
      expect(hits(old.text), old.text).toBe(0);
    });

    it.each([true, false])("keeps unreachable files out of the warm index (scoped=%s)", async (scoped) => {
      const subdir = path.join(root, "src");
      mkdirSync(subdir);
      const excluded = scoped ? subdir : path.join(subdir, "skip");
      if (!scoped) {
        mkdirSync(excluded);
        writeFileSync(path.join(excluded, ".ignore"), "!keep.c\n");
      }
      writeFileSync(path.join(root, ".ignore"), scoped ? "src/keep.c\n" : "src/skip/\n");
      const query = { path: scoped ? "src" : ".", literal: true, pattern: "EXCLUDED_NEEDLE", bypassIndex: engine.bypass };
      writeFileSync(path.join(excluded, "keep.c"), "int initial;\n");
      expect(hits((await client.call("enpin_grep", query)).text)).toBe(0);
      writeFileSync(path.join(excluded, "keep.c"), "int EXCLUDED_NEEDLE;\n");
      writeFileSync(path.join(subdir, "visible.c"), "int EXCLUDED_NEEDLE;\n");
      const next = await settledSearch(client, engine.bypass, query, 1);
      expect(next.hits, next.text).toBe(1);
      expect(next.text).toContain("visible.c");
      expect(next.text).not.toContain("keep.c");
    });

    it("never adds an .ignore-excluded file to the index when it is modified externally", async () => {
      writeFileSync(path.join(root, ".ignore"), "excluded.txt\n");
      writeFileSync(path.join(root, "kept.txt"), "KEEPNEEDLE here\r\n");
      writeFileSync(path.join(root, "excluded.txt"), "nothing yet\r\n");
      const warm = await settledSearch(client, engine.bypass, { pattern: "KEEPNEEDLE", literal: true }, 1);
      expect(hits(warm.text)).toBe(1);
      writeFileSync(path.join(root, "excluded.txt"), "KEEPNEEDLE slipped in\r\n");
      await sleep(700);
      const r = await client.call("enpin_grep", { pattern: "KEEPNEEDLE", literal: true, ...(engine.bypass ? { bypassIndex: true } : {}) });
      expect(hits(r.text), r.text).toBe(1);
      expect(r.text).not.toContain("excluded.txt");
    });

    it("matches Unicode case-fold equivalents of ASCII k and s under ignoreCase", async () => {
      const kelvin = "\u{212A}elvin scale"; // KELVIN SIGN
      const scope = "\u{017F}cope of work"; // LATIN SMALL LETTER LONG S
      writeFileSync(path.join(root, "fold.txt"), Buffer.from(`${kelvin}\r\n${scope}\r\nint kelvin = 0;\r\n`, "utf8"));
      mkdirSync(path.join(root, "gb18030"));
      writeFileSync(path.join(root, "gb18030", "fold.c"), iconv.encode(`// ${kelvin} 中文\r\n`, "GB18030"));
      const k = await client.call("enpin_grep", { pattern: "kelvin", literal: true, ignoreCase: true, ...(engine.bypass ? { bypassIndex: true } : {}) });
      expect(hits(k.text), k.text).toBe(3);
      const sc = await client.call("enpin_grep", { pattern: "scope", literal: true, ignoreCase: true, ...(engine.bypass ? { bypassIndex: true } : {}) });
      expect(hits(sc.text), sc.text).toBe(1);
      const single = await client.call("enpin_grep", { pattern: "kelvin", literal: true, ignoreCase: true, path: "fold.txt", ...(engine.bypass ? { bypassIndex: true } : {}) });
      expect(hits(single.text), single.text).toBe(2);
    });
  });
}
