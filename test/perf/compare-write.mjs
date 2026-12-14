#!/usr/bin/env node
// Reproducible ABBA benchmark driver for verified writes (changed + no-op, exact 32 KiB & 1 MiB GBK+CRLF):
// - Runs independent child processes in A1 -> B1 -> B2 -> A2 order for untraced timing AND separate profile mode.
// - Pools all raw samples across processes for exact p50 / p95 (never averages per-process medians).
// - Independently verifies exact GBK bytes and SHA-1 version after every write, plus retained undo payload bytes.
// - Enforces `--require-ntfs` via Windows Get-Volume (rejects non-NTFS / Linux ext-family cleanly).
// - Supports `--experimental-skip-temp-sync` strictly for isolated research subprocesses (default preserves sync).
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import iconv from "iconv-lite";

function parseArgs(argv) {
  const opts = {
    baseline: "",
    candidate: "",
    workRoot: "",
    out: "",
    samples: 31,
    warmup: 5,
    sizes: [32768, 1048576],
    requireNtfs: false,
    experimentalSkipTempSync: false,
    workerMode: "",
    variant: "",
    distDir: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--baseline") opts.baseline = path.resolve(argv[++i]);
    else if (a === "--candidate") opts.candidate = path.resolve(argv[++i]);
    else if (a === "--work-root") opts.workRoot = path.resolve(argv[++i]);
    else if (a === "--out") opts.out = path.resolve(argv[++i]);
    else if (a === "--samples") opts.samples = Number(argv[++i]);
    else if (a === "--warmup") opts.warmup = Number(argv[++i]);
    else if (a === "--sizes") opts.sizes = argv[++i].split(",").map((s) => Number(s.trim())).filter((n) => n > 0);
    else if (a === "--require-ntfs") opts.requireNtfs = true;
    else if (a === "--experimental-skip-temp-sync") opts.experimentalSkipTempSync = true;
    else if (a === "--worker") opts.workerMode = argv[++i];
    else if (a === "--variant") opts.variant = argv[++i];
    else if (a === "--dist") opts.distDir = path.resolve(argv[++i]);
  }
  return opts;
}

function sha256Tree(distDir) {
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(".js")) files.push(full);
    }
  };
  walk(distDir);
  files.sort();
  const h = createHash("sha256");
  for (const f of files) {
    h.update(path.relative(distDir, f).replace(/\\/g, "/"));
    h.update("\0");
    h.update(readFileSync(f));
  }
  return h.digest("hex");
}

function detectFilesystem(targetDir) {
  if (process.platform === "win32") {
    const drive = path.parse(path.resolve(targetDir)).root.replace(/[:\\\/]+$/, "");
    const ps = spawnSync(
      "powershell",
      ["-NoProfile", "-Command", `(Get-Volume -DriveLetter '${drive}').FileSystemType`],
      { encoding: "utf8", windowsHide: true },
    );
    const fsType = (ps.stdout || "").trim() || "UNKNOWN";
    return { platform: "win32", drive, fsType };
  }
  const df = spawnSync("df", ["-T", targetDir], { encoding: "utf8" });
  const line = (df.stdout || "").trim().split(/\r?\n/)[1] || "";
  const fsType = line.split(/\s+/)[1] || "unknown";
  return { platform: process.platform, fsType };
}

function buildExactGbkPayload(targetBytes, valueTag) {
  const header = `// 精确字节 GBK+CRLF 基准样本 val=${valueTag}\r\n`;
  const line = "// 嵌入式电机控制循环参数与故障诊断日志 int pwm=1024;\r\n";
  let text = header;
  let curLen = iconv.encode(text, "GBK").length;
  const lineLen = iconv.encode(line, "GBK").length;
  const reps = Math.max(0, Math.floor((targetBytes - curLen - 2) / lineLen));
  text += line.repeat(reps);
  curLen += reps * lineLen;
  const remaining = targetBytes - curLen;
  if (remaining >= 2) {
    text += "a".repeat(remaining - 2) + "\r\n";
  } else if (remaining === 1) {
    text += "a";
  }
  const buf = iconv.encode(text, "GBK");
  if (buf.length !== targetBytes) {
    throw new Error(`Payload byte length mismatch: expected ${targetBytes}, got ${buf.length}`);
  }
  return { text, buf };
}

function pooledQuantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q));
  return Number(sorted[idx].toFixed(3));
}

function mean(values) {
  if (values.length === 0) return 0;
  return Number((values.reduce((s, v) => s + v, 0) / values.length).toFixed(3));
}

async function runWorker(opts) {
  const ops = await import(pathToFileURL(path.join(opts.distDir, "operations.js")).href);
  const journal = await import(pathToFileURL(path.join(opts.distDir, "journal.js")).href);
  const { createReadScope, writeFileDetailed } = ops;
  const { clearJournal, journalEntries } = journal;

  const subDir = path.join(opts.workRoot, `${opts.workerMode}-${opts.variant}-${process.pid}-${Date.now()}`);
  const lockDir = path.join(subDir, ".locks");
  mkdirSync(subDir, { recursive: true });
  process.env.ENPIN_LOCK_DIR = process.env.PI_CHARSET_LOCK_DIR = lockDir;

  try {
    writeFileSync(
      path.join(subDir, ".pi-charset.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error", verifyWrite: true, autoCommit: false }),
      "utf8",
    );

    const results = {};
    for (const sizeBytes of opts.sizes) {
      const fChanged = path.join(subDir, `changed_${sizeBytes}.c`);
      const fNoop = path.join(subDir, `noop_${sizeBytes}.c`);
      const pA = buildExactGbkPayload(sizeBytes, "100001");
      const pB = buildExactGbkPayload(sizeBytes, "200002");

      writeFileSync(fChanged, pA.buf);
      writeFileSync(fNoop, pA.buf);

      const scope = createReadScope();
      let expectedVer = createHash("sha1").update(pA.buf).digest("hex");

      // 1. Changed writes (alternating fixed-width payloads, explicit expectedVersion, verified after every call).
      clearJournal();
      const changedSamples = [];
      for (let i = 0; i < opts.warmup + opts.samples; i++) {
        const next = i % 2 === 0 ? pB : pA;
        const t0 = performance.now();
        const out = await writeFileDetailed(fChanged, next.text, scope, expectedVer);
        const dt = performance.now() - t0;
        const disk = readFileSync(fChanged);
        const diskSha = createHash("sha1").update(disk).digest("hex");
        if (!disk.equals(next.buf) || out.version !== diskSha) {
          throw new Error(`Changed write verification failed on ${sizeBytes}B iter=${i}`);
        }
        expectedVer = out.version;
        if (i >= opts.warmup) changedSamples.push(Number(dt.toFixed(4)));
      }
      const changedUndoBytes = journalEntries().reduce((s, e) => s + (e.before ? e.before.length : 0), 0);

      // 2. No-op writes (exact same content, explicit expectedVersion, verified after every call).
      clearJournal();
      const noopVer = createHash("sha1").update(pA.buf).digest("hex");
      const noopSamples = [];
      for (let i = 0; i < opts.warmup + opts.samples; i++) {
        const t0 = performance.now();
        const out = await writeFileDetailed(fNoop, pA.text, scope, noopVer);
        const dt = performance.now() - t0;
        const disk = readFileSync(fNoop);
        if (!disk.equals(pA.buf) || out.version !== noopVer) {
          throw new Error(`No-op write verification failed on ${sizeBytes}B iter=${i}`);
        }
        if (i >= opts.warmup) noopSamples.push(Number(dt.toFixed(4)));
      }
      const noopUndoEntries = journalEntries().length;
      const noopUndoBytes = journalEntries().reduce((s, e) => s + (e.before ? e.before.length : 0), 0);

      results[String(sizeBytes)] = {
        changedSamples,
        noopSamples,
        changedUndoBytes,
        noopUndoEntries,
        noopUndoBytes,
      };
    }
    console.log(JSON.stringify({ mode: opts.workerMode, variant: opts.variant, pid: process.pid, results }));
  } finally {
    rmSync(subDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.workerMode) {
    await runWorker(opts);
    return;
  }
  if (!opts.baseline || !opts.candidate || !opts.workRoot) {
    console.error("Usage: node test/perf/compare-write.mjs --baseline <repo> --candidate <repo> --work-root <dir> [--out <json>] [--samples 31] [--warmup 5] [--sizes 32768,1048576] [--require-ntfs] [--experimental-skip-temp-sync]");
    process.exit(2);
  }
  mkdirSync(opts.workRoot, { recursive: true });
  const fsInfo = detectFilesystem(opts.workRoot);
  if (opts.requireNtfs && fsInfo.fsType.toUpperCase() !== "NTFS") {
    console.error(`[compare-write] --require-ntfs failed: detected filesystem "${fsInfo.fsType}" on ${opts.workRoot}`);
    process.exit(1);
  }

  const baseDist = path.join(opts.baseline, "dist");
  const candDist = path.join(opts.candidate, "dist");
  if (!existsSync(path.join(baseDist, "operations.js")) || !existsSync(path.join(candDist, "operations.js"))) {
    console.error("[compare-write] Both baseline and candidate dist/ must be built first.");
    process.exit(1);
  }

  const thisScript = fileURLToPath(import.meta.url);
  const env = { ...process.env };
  for (const name of ["ENPIN_EXPERIMENTAL_SKIP_TEMP_SYNC", "PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC"]) {
    if (opts.experimentalSkipTempSync) env[name] = "1";
    else delete env[name];
  }

  const order = [
    ["A1", "baseline", baseDist],
    ["B1", "candidate", candDist],
    ["B2", "candidate", candDist],
    ["A2", "baseline", baseDist],
  ];

  const runs = [];
  for (const [slot, variant, distDir] of order) {
    const r = spawnSync(
      process.execPath,
      [
        thisScript,
        "--worker", "timing",
        "--variant", `${variant}_${slot}`,
        "--dist", distDir,
        "--work-root", opts.workRoot,
        "--samples", String(opts.samples),
        "--warmup", String(opts.warmup),
        "--sizes", opts.sizes.join(","),
      ],
      { env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    if (r.status !== 0) {
      console.error(`[compare-write] Worker ${slot} (${variant}) failed:\n${r.stderr}\n${r.stdout}`);
      process.exit(1);
    }
    runs.push({ slot, variant, data: JSON.parse(r.stdout.trim()) });
  }

  const summary = {};
  for (const sizeBytes of opts.sizes) {
    const key = String(sizeBytes);
    const pool = (variant, field) => runs.filter((r) => r.variant === variant).flatMap((r) => r.data.results[key][field]);
    const baseChanged = pool("baseline", "changedSamples");
    const candChanged = pool("candidate", "changedSamples");
    const baseNoop = pool("baseline", "noopSamples");
    const candNoop = pool("candidate", "noopSamples");
    summary[key] = {
      changed: {
        baseline: { samples: baseChanged.length, p50Ms: pooledQuantile(baseChanged, 0.5), p95Ms: pooledQuantile(baseChanged, 0.95), meanMs: mean(baseChanged) },
        candidate: { samples: candChanged.length, p50Ms: pooledQuantile(candChanged, 0.5), p95Ms: pooledQuantile(candChanged, 0.95), meanMs: mean(candChanged) },
      },
      noop: {
        baseline: { samples: baseNoop.length, p50Ms: pooledQuantile(baseNoop, 0.5), p95Ms: pooledQuantile(baseNoop, 0.95), meanMs: mean(baseNoop), undoBytes: runs.find((r) => r.variant === "baseline").data.results[key].noopUndoBytes },
        candidate: { samples: candNoop.length, p50Ms: pooledQuantile(candNoop, 0.5), p95Ms: pooledQuantile(candNoop, 0.95), meanMs: mean(candNoop), undoBytes: runs.find((r) => r.variant === "candidate").data.results[key].noopUndoBytes },
      },
    };
  }

  const report = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    node: process.version,
    uv: process.versions.uv,
    cpu: os.cpus()[0]?.model || "unknown",
    parallelism: os.availableParallelism ? os.availableParallelism() : os.cpus().length,
    filesystem: fsInfo,
    experimentalSkipTempSync: opts.experimentalSkipTempSync,
    samplesPerProcess: opts.samples,
    warmupPerProcess: opts.warmup,
    baselineRuntimeSha256: sha256Tree(baseDist),
    candidateRuntimeSha256: sha256Tree(candDist),
    summary,
    runs,
  };

  if (opts.out) {
    mkdirSync(path.dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, JSON.stringify(report, null, 2), "utf8");
  }
  console.log(JSON.stringify({ filesystem: fsInfo, experimentalSkipTempSync: opts.experimentalSkipTempSync, summary }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
