#!/usr/bin/env node
// Node-API-vs-stdio transport probe for enpin-core's classify_bytes.
//
// Compares, for the same inputs (862 B, 32 KiB, 1 MiB; plus a 1 MiB GBK-legacy variant for the
// CJK worst case) and the same Rust core operation:
//   napi  : in-process Node-API addon call (synchronous, zero-copy Buffer view)
//   stdio : persistent child process, length-framed request/response over stdin/stdout
//
// Per arm and size: warmup + 60 timed samples (p50/p95/max), a no-yield burst phase (for napi
// this is exact event-loop stall time; for stdio it is wall-clock throughput only) with a
// concurrent 5 ms heartbeat, cold start, RSS, and cross-arm verdict equality (correctness).
//
// The benchmark itself runs in a child node process: the addon DLL must unload before the temp
// dir can be deleted on Windows, and that only happens when the loading process exits.
//
// Usage: node test/perf/napi-probe/bench.mjs [report.json]
//
// Isolation: cargo builds into a temp target dir; the addon copy (.node), the child binary and
// all build artifacts are deleted on exit, so the repository keeps no binaries. Cargo.lock is
// (re)generated inside test/perf/napi-probe/ for reproducible dependency resolution.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const RUN_FLAG = "--run";
const SAMPLES = 60;
const HEARTBEAT_MS = 5;
const SIZES = [
  // mixed = same generator as test/perf/pi-mcp-roundtrip.mjs (ASCII source lines + CJK comments).
  // gbk-legacy = ASCII 'a' runs broken by GBK 中文/电機 words: invalid UTF-8, exercises the
  // legacy-CJK probing pipeline (the slowest realistic classification path in this product).
  { label: "862 mixed", bytes: 862, flavor: "mixed", warmupNapi: 300, warmupStdio: 150, burst: 2000 },
  { label: "32KiB mixed", bytes: 32768, flavor: "mixed", warmupNapi: 200, warmupStdio: 100, burst: 1000 },
  { label: "1MiB mixed", bytes: 1048576, flavor: "mixed", warmupNapi: 40, warmupStdio: 25, burst: 200 },
  { label: "1MiB gbk-legacy", bytes: 1048576, flavor: "gbk", warmupNapi: 20, warmupStdio: 20, burst: 100 },
];

const now = () => Number(process.hrtime.bigint()) / 1e6; // ms from a ns monotonic clock
const fmt = (ms) => ms.toFixed(3);
const us = (ms) => (ms * 1000).toFixed(1);
const mb = (bytes) => (bytes / 1048576).toFixed(1) + " MiB";
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const probeDir = import.meta.dirname;

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    p50: sorted[Math.floor((sorted.length - 1) * 0.5)],
    p95: sorted[Math.round((sorted.length - 1) * 0.95)],
    max: sorted[sorted.length - 1],
  };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function makeMixedInput(size) {
  const prefix = "int motor = 17;\n// 电机";
  const padding = size - Buffer.byteLength(prefix) - 1;
  const text = prefix + ("a".repeat(76) + "\n// ").repeat(Math.ceil(padding / 80)).slice(0, padding) + "\n";
  const raw = Buffer.from(text);
  if (raw.length !== size) throw new Error(`input generator produced ${raw.length}, expected ${size}`);
  return raw;
}

// GBK double-byte words (中文 = D6 D0 CE C4, 电机 = B5 E7 BB FA) between ASCII runs, LF endings.
function makeGbkLegacyInput(size) {
  const raw = Buffer.alloc(size);
  let offset = 0;
  const line = Buffer.concat([
    Buffer.from("// "),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x20, 0xb5, 0xe7, 0xbb, 0xfa]),
    Buffer.alloc(67, 0x61),
    Buffer.from("\n"),
  ]);
  while (offset < size) {
    const n = Math.min(line.length, size - offset);
    line.copy(raw, offset, 0, n);
    offset += n;
  }
  return raw;
}

function makeInput(spec) {
  return spec.flavor === "gbk" ? makeGbkLegacyInput(spec.bytes) : makeMixedInput(spec.bytes);
}

function createChildRpc(child) {
  let buffer = Buffer.alloc(0);
  let pending = null;
  const fail = (message) => {
    if (pending) {
      const waiter = pending;
      pending = null;
      waiter.reject(new Error(message));
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      const payload = buffer.subarray(4, 4 + length).toString("utf8");
      buffer = buffer.subarray(4 + length);
      if (pending) {
        const waiter = pending;
        pending = null;
        waiter.resolve(payload);
      } else {
        child.kill();
      }
    }
  });
  child.stdin.on("error", () => fail("child stdin closed"));
  child.on("exit", (code) => fail(`child exited with code ${code}`));
  return {
    // One request at a time (the realistic per-call IPC pattern the host uses).
    classify(bytes) {
      if (pending) return Promise.reject(new Error("probe protocol allows one request in flight"));
      const promise = new Promise((resolve, reject) => { pending = { resolve, reject }; });
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32LE(bytes.length, 0);
      // Two queued writes share the caller's buffer; the kernel pipe copy is the real IPC cost.
      child.stdin.write(header);
      child.stdin.write(bytes);
      return promise;
    },
  };
}

function startHeartbeat(intervalMs) {
  const lags = [];
  let stopped = false;
  let timer = null;
  const schedule = () => {
    const scheduledFor = performance.now() + intervalMs;
    timer = setTimeout(() => {
      lags.push(performance.now() - scheduledFor);
      if (!stopped) schedule();
    }, intervalMs);
  };
  schedule();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return lags.length ? stats(lags) : null;
    },
  };
}

function childRssBytes(pid) {
  try {
    if (process.platform === "win32") {
      const out = spawnSync("tasklist", ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], { encoding: "utf8" });
      const match = (out.stdout ?? "").match(/"([\d,]+)\s*K"/);
      return match ? Number(match[1].replace(/,/g, "")) * 1024 : null;
    }
    if (process.platform === "linux") {
      const match = readFileSync(`/proc/${pid}/status`, "utf8").match(/VmRSS:\s+(\d+) kB/);
      return match ? Number(match[1]) * 1024 : null;
    }
  } catch { /* best-effort measurement only */ }
  return null;
}

function buildProbe(targetDir) {
  const manifest = join(probeDir, "Cargo.toml");
  const base = ["build", "--release", "--manifest-path", manifest, "--target-dir", targetDir];
  console.log(`[probe] cargo build --release (isolated target dir: ${targetDir})`);
  let done = spawnSync("cargo", [...base, "--offline"], { stdio: "inherit", cwd: probeDir });
  if (done.status !== 0) {
    console.log("[probe] offline build failed; retrying with registry access");
    done = spawnSync("cargo", base, { stdio: "inherit", cwd: probeDir });
  }
  if (done.status !== 0) throw new Error(`cargo build failed (exit ${done.status})`);
}

function artifactPaths(targetDir) {
  const release = join(targetDir, "release");
  const addonFile = process.platform === "win32"
    ? "enpin_napi_probe_addon.dll"
    : process.platform === "darwin"
      ? "libenpin_napi_probe_addon.dylib"
      : "libenpin_napi_probe_addon.so";
  const childFile = process.platform === "win32" ? "enpin-napi-probe-child.exe" : "enpin-napi-probe-child";
  return { addon: join(release, addonFile), child: join(release, childFile) };
}

// Parent: build, spawn the runner in a child node process, then delete the temp dir once the
// runner (and therefore the loaded addon DLL) has exited.
async function orchestrate(reportPath) {
  const tmp = mkdtempSync(join(os.tmpdir(), "enpin-napi-probe-"));
  const targetDir = join(tmp, "target");
  try {
    buildProbe(targetDir);
    const paths = artifactPaths(targetDir);
    const nodePath = join(tmp, "enpin_napi_probe_addon.node");
    cpSync(paths.addon, nodePath);
    const meta = {
      timestamp: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: os.cpus()[0]?.model?.trim() ?? null,
      os: `${os.type()} ${os.release()}`,
      cargo: spawnSync("cargo", ["--version"], { encoding: "utf8" }).stdout?.trim() ?? null,
      rustc: spawnSync("rustc", ["--version"], { encoding: "utf8" }).stdout?.trim() ?? null,
      samples: SAMPLES,
      heartbeatIntervalMs: HEARTBEAT_MS,
      sizes: SIZES,
      addonSha256: sha256(nodePath),
      childSha256: sha256(paths.child),
      childBinary: paths.child,
    };
    writeFileSync(join(tmp, "meta.json"), JSON.stringify(meta));
    const runner = spawn(process.execPath, [import.meta.filename, RUN_FLAG, tmp, reportPath ?? ""], { stdio: "inherit" });
    const code = await new Promise((done) => runner.on("exit", done));
    if (code !== 0) process.exitCode = code;
  } finally {
    // Windows may hold brief locks on fresh binaries (AV scan); retry the removal.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(tmp, { recursive: true, force: true });
        console.log("[probe] temp build dir removed; no binaries left behind");
        break;
      } catch (err) {
        if (attempt === 4) console.warn(`[probe] WARNING: could not remove ${tmp}: ${err.message}`);
        else await new Promise((done) => setTimeout(done, 300));
      }
    }
  }
}

// Runner: performs the actual benchmark inside the child node process.
async function runBenchmark(tmp, reportPath) {
  const meta = JSON.parse(readFileSync(join(tmp, "meta.json"), "utf8"));
  const nodePath = join(tmp, "enpin_napi_probe_addon.node");
  const childPath = meta.childBinary;
  const require = createRequire(import.meta.url);

  const rssBefore = process.memoryUsage().rss;
  let t0 = now();
  const addon = require(nodePath);
  const addonRequireMs = now() - t0;
  assert.equal(typeof addon.classify, "function", "addon did not register a classify export");
  const addonRssDelta = process.memoryUsage().rss - rssBefore;

  t0 = now();
  const firstVerdict = addon.classify(makeMixedInput(862));
  const addonFirstCallMs = now() - t0;

  t0 = now();
  const child = spawn(childPath, { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume(); // drain: the child contract is "stderr stays silent"
  const rpc = createChildRpc(child);
  await rpc.classify(makeMixedInput(862));
  const childFirstResponseMs = now() - t0;

  // Idle heartbeat baseline: Windows timer quantization sets the noise floor (~10-15 ms here).
  const idleHeartbeat = startHeartbeat(HEARTBEAT_MS);
  await new Promise((done) => setTimeout(done, 500));
  const idleLag = idleHeartbeat.stop();

  const rows = [];
  try {
    assert.equal(addon.classify(Buffer.alloc(0)), addon.classify(new Uint8Array(0)));
    for (const spec of SIZES) {
      const input = makeInput(spec);
      const inputSha256 = createHash("sha256").update(input).digest("hex");
      for (let i = 0; i < spec.warmupNapi; i++) addon.classify(input);
      for (let i = 0; i < spec.warmupStdio; i++) await rpc.classify(input);

      const napiSamples = [];
      const stdioSamples = [];
      const napiVerdict = addon.classify(input);
      const expectKind = spec.flavor === "gbk" ? "kind=Cjk enc=GBK" : "kind=Utf8 enc=UTF-8";
      assert(napiVerdict.startsWith(expectKind), `unexpected verdict for ${spec.label}: ${napiVerdict}`);
      for (let i = 0; i < SAMPLES; i++) {
        for (const local of i % 2 ? [true, false] : [false, true]) {
          const start = now();
          const verdict = local ? addon.classify(input) : await rpc.classify(input);
          const elapsed = now() - start;
          assert.equal(verdict, napiVerdict, `verdict mismatch for ${spec.label} sample ${i}`);
          (local ? napiSamples : stdioSamples).push(elapsed);
        }
      }

      // Burst: as many calls as the arm allows with no timer yields in between. For napi this is
      // one synchronous JS block, so the wall time is exact event-loop stall. For stdio every
      // await parks the caller, so the loop stays free and the heartbeat stays at the idle floor.
      // stop() must run after a yield so the pending heartbeat timer can record its lateness.
      const napiBeat = startHeartbeat(HEARTBEAT_MS);
      t0 = now();
      for (let i = 0; i < spec.burst; i++) addon.classify(input);
      const napiBurstMs = now() - t0;
      // Let the heartbeat run a few intervals post-burst so its catch-up lag gets recorded.
      await sleep(HEARTBEAT_MS * 3);
      const napiLag = napiBeat.stop();

      const stdioBeat = startHeartbeat(HEARTBEAT_MS);
      t0 = now();
      for (let i = 0; i < spec.burst; i++) await rpc.classify(input);
      const stdioBurstMs = now() - t0;
      await sleep(HEARTBEAT_MS * 3);
      const stdioLag = stdioBeat.stop();

      rows.push({
        label: spec.label,
        bytes: spec.bytes,
        burstCalls: spec.burst,
        inputSha256,
        samplesMs: { napi: napiSamples, stdio: stdioSamples },
        napi: stats(napiSamples),
        stdio: stats(stdioSamples),
        burst: { napiWallMs: napiBurstMs, stdioWallMs: stdioBurstMs },
        heartbeat: { napi: napiLag, stdio: stdioLag },
        verdict: napiVerdict,
      });
    }

    const childRss = childRssBytes(child.pid);

    console.log("\nper-call latency (us, warmup + 60 samples; napi calls block the JS thread for the full call):");
    console.table(rows.map((row) => ({
      input: row.label,
      "napi p50": us(row.napi.p50),
      "napi p95": us(row.napi.p95),
      "napi max": us(row.napi.max),
      "stdio p50": us(row.stdio.p50),
      "stdio p95": us(row.stdio.p95),
      "stdio max": us(row.stdio.max),
      "p50 ratio stdio/napi": (row.stdio.p50 / row.napi.p50).toFixed(1) + "x",
    })));
    console.log("burst phase (no yields; napi wall = exact loop stall, stdio wall = throughput only):");
    console.table(rows.map((row) => ({
      input: row.label,
      calls: row.burstCalls,
      "napi wall ms": fmt(row.burst.napiWallMs),
      "stdio wall ms": fmt(row.burst.stdioWallMs),
    })));
    console.log(`heartbeat max lag (ms, ${HEARTBEAT_MS} ms interval). Quiescent-process floor is Windows timer`);
    console.log(`quantization; an active loop delivers sub-ms precision, so compare the burst columns:`);;
    console.table(rows.map((row) => ({
      input: row.label,
      "idle quiescent": fmt(idleLag?.max ?? NaN),
      "napi burst lag": fmt(row.heartbeat.napi?.max ?? NaN),
      "stdio burst lag": fmt(row.heartbeat.stdio?.max ?? NaN),
    })));
    console.log("correctness: verdicts byte-identical across arms for all inputs (PASS)");
    for (const row of rows) console.log(`  ${row.label} -> ${row.verdict}`);
    console.log("cold start:");
    console.log(`  addon require()=${fmt(addonRequireMs)} ms, first classify=${fmt(addonFirstCallMs)} ms`);
    console.log(`  child spawn+first reply=${fmt(childFirstResponseMs)} ms`);
    console.log(`  first verdict: ${firstVerdict}`);
    console.log(`rss: addon in-process delta=${mb(addonRssDelta)}, resident child=${childRss === null ? "n/a" : mb(childRss)}`);

    if (reportPath) {
      writeFileSync(reportPath, JSON.stringify({
        metadata: meta,
        idleHeartbeatLag: idleLag,
        cold: {
          addonRequireMs,
          addonFirstCallMs,
          childFirstResponseMs,
          addonRssDeltaBytes: addonRssDelta,
          childRssBytes: childRss,
        },
        rows,
      }, null, 2), { flag: "wx" });
      console.log(`[probe] report written to ${reportPath}`);
    }
  } finally {
    child.kill();
    await new Promise((done) => (child.exitCode !== null ? done() : child.once("exit", done)));
  }
}

if (process.argv[2] === RUN_FLAG) {
  runBenchmark(process.argv[3], process.argv[4] || null).catch((err) => {
    console.error(`[probe] FAILED: ${err.message}`);
    process.exitCode = 1;
  });
} else {
  orchestrate(process.argv[2] ?? null).catch((err) => {
    console.error(`[probe] FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}
