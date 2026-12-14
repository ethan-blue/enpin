#!/usr/bin/env node
// Matched native MCP benchmarks. Both executables use the same synthetic corpus and byte oracles.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import iconv from "iconv-lite";

const [reference, candidate, oldNode, newNode] = process.argv.slice(2).map((p) => resolve(p));
if (Boolean(oldNode) !== Boolean(newNode)) throw new Error("Supply both Node MCP entrypoints for the four-way lock benchmark.");
const fourWay = Boolean(oldNode);
if (!reference || !candidate) throw new Error("Pass the released baseline binary and the rebuilt candidate binary.");
const root = await mkdtemp(join(tmpdir(), "enpin-native-bench-"));
const code = "// 电机控制模块：校验 GBK 读写与尾延迟\r\n";
const body = code.repeat(660);
const padding = fourWay ? " ".repeat(32768 - iconv.encode("int motor_speed = 100;\r\n" + body, "GBK").length) : "";
const text = (i) => `int motor_speed = ${i};\r\n` + body + padding;
const bytes = (value) => iconv.encode(text(value), "GBK");
const quantile = (arr, q) => [...arr].sort((a,b) => a-b)[Math.ceil(arr.length * q) - 1];
const cases = fourWay ? ["read", "checkedWrite", "unchangedWrite", "checkedEdit"] : ["read", "checkedWrite", "unchangedWrite", "checkedEdit", "patch4", "hotGrep", "hotGrep16"];
const ready = { protocolVersion: "2025-03-26", capabilities: {} };

async function run(bin, nodeBackend) {
  const child = spawn(nodeBackend ? process.execPath : bin, [...(nodeBackend ? [bin] : []), "--cwd", root], { env: { ...process.env, RAYON_NUM_THREADS: "4" }, windowsHide: true });
  const lineInput = createInterface({ input: child.stdout });
  const pending = new Map();
  let id = 0;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s) => { stderr += s; });
  child.once("exit", () => {
    for (const handler of pending.values()) handler({ error: { message: stderr || "Native process exited" } });
  });
  lineInput.on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const request = (method, params) => new Promise((res, rej) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); rej(new Error(`Timed out: ${method}`)); }, 20_000);
    pending.set(current, (message) => {
      clearTimeout(timer);
      pending.delete(current);
      if (message.error || message.result.isError) rej(new Error(JSON.stringify(message.error ?? message.result)));
      else res(message.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: current, method, params }) + "\n");
  });
  const tool = (name, args) => request("tools/call", { name, arguments: args });
  const samples = Object.fromEntries(cases.map((name) => [name, []]));
  try {
    const server = (await request("initialize", ready)).serverInfo;
    const one = "motor-0.c";
    const g = async () => {
      const r = await tool("enpin_grep", { pattern: "GREP_BENCH_MARKER", literal: true });
      assert.equal(r.structuredContent.matchCount, 1);
      assert.equal(r.content[0].text, "lookup.c:1: // GREP_BENCH_MARKER");
    };
    const cold = performance.now();
    if (!fourWay) await g();
    const coldMs = performance.now() - cold;
    let current = 100;
    const rec = async (name, i, call) => {
      const start = performance.now();
      const result = await call();
      if (i >= 3) samples[name].push(performance.now() - start);
      return result;
    };
    const assertFile = async (file, value) => assert.deepEqual(await readFile(join(root, file)), bytes(value));
    for (let i = 0; i < 18; i++) {
      const read = await rec("read", i, () => tool("enpin_read", { path: one, limit: 2 }));
      assert.ok(read.content[0].text.includes(`motor_speed = ${current}`));
      const write = await rec("checkedWrite", i, () =>
        tool("enpin_write", { path: one, content: text(current + 1), expectedVersion: read.structuredContent.version }));
      await assertFile(one, ++current);
      const version = createHash("sha1").update(bytes(current)).digest("hex");
      assert.equal(write.structuredContent.version, version);
      const noop = await rec("unchangedWrite", i, () =>
        tool("enpin_write", { path: one, content: text(current), expectedVersion: write.structuredContent.version }));
      assert.equal(noop.structuredContent.version, write.structuredContent.version);
      await assertFile(one, current);
      const edit = await rec("checkedEdit", i, () => tool("enpin_edit", {
        path: one, expectedVersion: write.structuredContent.version,
        edits: [{ oldText: `motor_speed = ${current}`, newText: `motor_speed = ${current + 1}` }],
      }));
      assert.equal(edit.structuredContent.verified, true);
      await assertFile(one, ++current);
      assert.equal(edit.structuredContent.version, createHash("sha1").update(bytes(current)).digest("hex"));
      if (fourWay) continue;
      const patch = ["*** Begin Patch"];
      for (let f = 1; f <= 4; f++) {
        patch.push(`*** Update File: motor-${f}.c`, "@@", `-int motor_speed = ${100 + i};`, `+int motor_speed = ${101 + i};`);
      }
      patch.push("*** End Patch");
      await rec("patch4", i, () => tool("enpin_apply_patch", { patch: patch.join("\n") }));
      for (let f = 1; f <= 4; f++) await assertFile(`motor-${f}.c`, 101 + i);
      await g();
      await rec("hotGrep", i, g);
      await rec("hotGrep16", i, () => Promise.all(Array.from({ length: 16 }, g)));
    }
    return { server, coldMs: fourWay ? null : coldMs, samples };
  } finally {
    lineInput.close();
    if (child.exitCode === null) {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 3000);
      await once(child, "exit").catch(() => undefined);
      clearTimeout(timeout);
    }
  }
}

try {
  await writeFile(join(root, ".enpin.json"), '{"sourceEncoding":"GBK"}\n');
  await writeFile(join(root, "lookup.c"), "// GREP_BENCH_MARKER\n");
  for (let f = 0; f < (fourWay ? 0 : 300); f++) await writeFile(join(root, `fixture-${f}.c`), iconv.encode(code.repeat(8), "GBK"));
  const runs = [];
  const nodeRuntimeDigest = async (entrypoint) => {
    const dist = resolve(dirname(entrypoint), "../dist");
    const files = (await readdir(dist, { recursive: true })).filter((f) => f.endsWith(".js")).sort();
    assert.ok(files.length > 0);
    const hash = createHash("sha256");
    for (const file of files) hash.update(file.replaceAll("\\", "/")).update("\0").update(await readFile(join(dist, file)));
    return hash.digest("hex");
  };
  const arms = { A: reference, B: candidate, C: oldNode, D: newNode };
  const order = fourWay ? ["ABDC", "BCAD", "CDBA", "DACB"].join("") : "ABBA";
  for (const label of order) {
    const executable = arms[label];
    for (let f = 0; f <= 4; f++) await writeFile(join(root, `motor-${f}.c`), bytes(100));
    const nodeBackend = label === "C" || label === "D";
    const runResult = await run(executable, nodeBackend);
    assert.equal(runResult.server.engine === "rust-native", !nodeBackend);
    runs.push({ label, runtimeSha256: nodeBackend ? await nodeRuntimeDigest(executable) : undefined, entrySha256: createHash("sha256").update(await readFile(executable)).digest("hex"), ...runResult });
  }
  const summary = Object.fromEntries(cases.map((name) => [name, Object.fromEntries([...new Set(order)].map((label) => {
    const sample = runs.filter((r) => r.label === label).flatMap((r) => r.samples[name]);
    return [label, { p50: quantile(sample, 0.5), p95: quantile(sample, 0.95), n: sample.length }];
  }))]));
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, arms: fourWay ? { A: "baseline Rust", B: "candidate Rust", C: "baseline Node", D: "candidate Node" } : undefined, bytesPerFile: bytes(100).length, warmupPerRun: 3, runs, summary }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
