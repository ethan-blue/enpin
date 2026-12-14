#!/usr/bin/env node
// Reproducible end-to-end I/O benchmark (32 KiB & 1 MiB GBK+CRLF cached read, verified write, and cold MCP startup).
// Supports CHARSET_DIST=<path-to-dist> and CHARSET_MCP_BIN=<path-to-mcp-bin> for honest ABBA comparisons.
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import iconv from "iconv-lite";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");
const distDir = path.resolve(process.env.CHARSET_DIST || path.join(repoRoot, "dist"));
const mcpBin = path.resolve(process.env.CHARSET_MCP_BIN || path.join(repoRoot, "tools", "enpin-mcp.mjs"));

const ops = await import(pathToFileURL(path.join(distDir, "operations.js")).href);
const { createReadScope, makeReadOperations, writeFileDetailed } = ops;

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(3));
}

async function measureAsync(runs, warmup, fn) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn(i + warmup);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return { p50Ms: pct(samples, 0.5), p95Ms: pct(samples, 0.95), minMs: pct(samples, 0) };
}

function makeGbkPayload(targetBytes) {
  const line = "// 嵌入式电机控制循环参数与故障诊断日志\r\nint motor_pwm_step = 1024;\r\n";
  const lineBytes = iconv.encode(line, "GBK").length;
  const repeat = Math.max(1, Math.ceil(targetBytes / lineBytes));
  return line.repeat(repeat);
}

const workDir = mkdtempSync(path.join(tmpdir(), "enpin-bench-io-"));
try {
  const f32k = path.join(workDir, "bench_32k.c");
  const f1m = path.join(workDir, "bench_1m.c");
  const txt32k = makeGbkPayload(32 * 1024);
  const txt1m = makeGbkPayload(1024 * 1024);
  writeFileSync(f32k, iconv.encode(txt32k, "GBK"));
  writeFileSync(f1m, iconv.encode(txt1m, "GBK"));

  const scope = createReadScope();
  const reader = makeReadOperations((k, h) => scope.baselines.set(k, h));

  // Warm cache once, then measure cached read.
  await reader.readFile(f32k);
  const cachedRead32k = await measureAsync(15, 3, async () => {
    await reader.readFile(f32k);
  });

  await reader.readFile(f1m);
  const cachedRead1m = await measureAsync(11, 2, async () => {
    await reader.readFile(f1m);
  });

  // Measure verified write (includes Gate 1, cross-process lock, atomic temp rename, Gate 2 read-back).
  const write32k = await measureAsync(11, 2, async (i) => {
    await writeFileDetailed(f32k, txt32k.replace("1024", String(1000 + i)), scope);
  });

  const write1m = await measureAsync(7, 1, async (i) => {
    await writeFileDetailed(f1m, txt1m.replace("1024", String(2000 + i)), scope);
  });

  // Measure cold MCP startup (initialize + tools/list).
  const coldStartup = await measureAsync(5, 1, async () => {
    const input =
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
      "\n";
    const r = spawnSync(process.execPath, [mcpBin, "--cwd", workDir], {
      cwd: workDir,
      input,
      encoding: "utf8",
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error(`MCP cold startup failed: ${r.stderr}`);
  });

  console.log(
    JSON.stringify(
      {
        distDir,
        platform: process.platform,
        node: process.version,
        benchmarks: {
          cachedRead32kGbkCrlf: cachedRead32k,
          cachedRead1mGbkCrlf: cachedRead1m,
          verifiedWrite32kGbkCrlf: write32k,
          verifiedWrite1mGbkCrlf: write1m,
          coldMcpStartup: coldStartup,
        },
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
