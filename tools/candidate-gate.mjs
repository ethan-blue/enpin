#!/usr/bin/env node
// Check both backends inside an extracted candidate package. Release CI uses --as-is
// to verify the packed native binary without adding, overwriting, or chmodding it.
// The default developer overlay is only for testing a tarball before release staging.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = Object.fromEntries(argv.map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true] : null)).filter(Boolean));
const artifactExt = process.platform === "win32" ? ".exe" : "";
const artifact = opt.artifact ? path.resolve(ROOT, opt.artifact) : path.join(ROOT, "rust", "target", "release", `enpin-mcp${artifactExt}`);
const artifactName = `enpin-mcp-${process.platform}-${process.arch}${artifactExt}`;
const napiDefaultRel = process.platform === "win32"
  ? "enpin_napi.dll"
  : process.platform === "darwin"
    ? "libenpin_napi.dylib"
    : "libenpin_napi.so";
const napiArtifact = opt["napi-artifact"]
  ? path.resolve(ROOT, opt["napi-artifact"])
  : path.join(ROOT, "rust", "target", "release", napiDefaultRel);
const napiArtifactName = `enpin-napi-${process.platform}-${process.arch}.node`;
const requireNapi = Boolean(opt["napi-artifact"]);
const offline = opt.offline === true;
const asIs = opt["as-is"] === true;
const fail = (msg) => { console.error(`[candidate-gate] ERROR: ${msg}`); process.exit(1); };
const MiB = 1024 * 1024;
const BUDGET = { binaryBytes: 6 * MiB, tarballBytes: 10 * MiB };

const nodeDir = path.dirname(process.execPath);
const npmCliCandidates = [
  process.env.npm_execpath,
  path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
  path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].filter((p) => p && fs.existsSync(p));
const npmCli = npmCliCandidates[0] ?? null;
const npmCmd = npmCli ? process.execPath : (process.platform === "win32" ? "npm.cmd" : "npm");
const npmArgsFor = (...args) => (npmCli ? [npmCli, ...args] : args);
const skipTests = opt["skip-tests"] === true;

if (!fs.existsSync(artifact)) fail(`native binary not found at ${artifact}`);
const artifactStat = fs.statSync(artifact);
if (!artifactStat.isFile() || artifactStat.size === 0) fail("reference native binary is not a nonempty file");
const artifactSize = artifactStat.size;
if (artifactSize > BUDGET.binaryBytes) fail(`native binary is ${(artifactSize / MiB).toFixed(2)} MiB, budget ${BUDGET.binaryBytes / MiB} MiB`);
const hasNapiRef = fs.existsSync(napiArtifact);
if (requireNapi && !hasNapiRef) fail(`native N-API binary not found at ${napiArtifact}`);
let napiArtifactSize = 0;
if (hasNapiRef) {
  const ns = fs.statSync(napiArtifact);
  if (!ns.isFile() || ns.size === 0) fail("reference native N-API binary is not a nonempty file");
  napiArtifactSize = ns.size;
  if (napiArtifactSize > BUDGET.binaryBytes) fail(`native N-API binary is ${(napiArtifactSize / MiB).toFixed(2)} MiB, budget ${BUDGET.binaryBytes / MiB} MiB`);
}

// Freeze the input in a private stage before hashing and extracting it.
if (opt.tarball !== undefined && (typeof opt.tarball !== "string" || !opt.tarball.trim() || !asIs || skipTests)) {
  fail("--tarball requires an archive path, --as-is and the full test suite");
}
if (opt.sha256 !== undefined && !opt.tarball) fail("--sha256 requires --tarball");
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "enpin-candidate-"));
process.once("exit", () => {
  fs.rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
let filename;
if (opt.tarball) {
  filename = "candidate.tgz";
  fs.copyFileSync(path.resolve(ROOT, opt.tarball), path.join(stage, filename));
} else {
  const packOut = execFileSync(npmCmd, npmArgsFor("pack", "--pack-destination", stage, "--json"), {
    cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  filename = JSON.parse(packOut)[0].filename;
}
const tgzPath = path.join(stage, filename);
const pack = { filename, size: fs.statSync(tgzPath).size };
if (pack.size > BUDGET.tarballBytes) fail(`tarball is ${(pack.size / MiB).toFixed(2)} MiB, budget ${BUDGET.tarballBytes} MiB`);

const digest = createHash("sha256").update(fs.readFileSync(tgzPath)).digest("hex");
if (opt.sha256 !== undefined && digest !== opt.sha256) fail("frozen package SHA-256 mismatch");
console.log(`[candidate-gate] archive SHA-256 ${digest}`);

// 2. Extract the archive. In release mode the packed member must already be correct.
const pkgDir = path.join(stage, "node_modules", "enpin");
fs.mkdirSync(pkgDir, { recursive: true });
execFileSync("tar", ["-xzf", pack.filename, "-C", "node_modules/enpin", "--strip-components=1"], { cwd: stage, windowsHide: true });
const nativeDir = path.join(pkgDir, "bin");
const rustBin = path.join(nativeDir, artifactName);
const napiBin = path.join(nativeDir, napiArtifactName);
if (asIs) {
  const dirStat = fs.lstatSync(nativeDir, { throwIfNoEntry: false });
  const packedStat = dirStat?.isDirectory() ? fs.lstatSync(rustBin, { throwIfNoEntry: false }) : undefined;
  if (!packedStat?.isFile() || packedStat.size === 0 || packedStat.size > BUDGET.binaryBytes) {
    fail(`strict packed native member missing, not a regular file, empty, or above size budget: bin/${artifactName}`);
  }
  if (process.platform !== "win32" && (packedStat.mode & 0o111) === 0) {
    fail(`strict packed native member is not executable: bin/${artifactName}`);
  }
  const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (packedStat.size !== artifactSize || hash(rustBin) !== hash(artifact)) {
    fail(`strict packed native member differs from reference build: bin/${artifactName}`);
  }
  console.log(`[candidate-gate] verified untouched packed native member (SHA-256 matches): bin/${artifactName}`);
  if (requireNapi || fs.existsSync(napiBin)) {
    const packedNapiStat = dirStat?.isDirectory() ? fs.lstatSync(napiBin, { throwIfNoEntry: false }) : undefined;
    if (!packedNapiStat?.isFile() || packedNapiStat.size === 0 || packedNapiStat.size > BUDGET.binaryBytes) {
      fail(`strict packed N-API member missing, empty, or above size budget: bin/${napiArtifactName}`);
    }
    if (hasNapiRef && (packedNapiStat.size !== napiArtifactSize || hash(napiBin) !== hash(napiArtifact))) {
      fail(`strict packed N-API member differs from reference build: bin/${napiArtifactName}`);
    }
    console.log(`[candidate-gate] verified untouched packed N-API member (SHA-256 matches): bin/${napiArtifactName}`);
  }
} else {
  console.log("[candidate-gate] developer overlay only: supplying local native binaries; archive member not verified");
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.copyFileSync(artifact, rustBin);
  if (process.platform !== "win32") fs.chmodSync(rustBin, 0o755);
  if (hasNapiRef) {
    fs.copyFileSync(napiArtifact, napiBin);
    if (process.platform !== "win32") fs.chmodSync(napiBin, 0o755);
  }
}
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));

// 3. Runtime dependencies only (no Pi peers): install inside the staged package.
const npmArgs = npmArgsFor("install", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock");
if (offline) npmArgs.push("--offline");
const install = spawnSync(npmCmd, npmArgs, { cwd: pkgDir, encoding: "utf8", windowsHide: true });
if (install.status !== 0) fail(`staging npm install failed:\n${install.stderr || install.stdout}`);

const nodeBin = path.join(pkgDir, "tools", "enpin-mcp.mjs");
if (!fs.existsSync(nodeBin)) fail(`staged package has no Node launcher at ${nodeBin}`);
if (!fs.existsSync(path.join(pkgDir, "dist", "mcp", "server.js"))) fail("staged package has no compiled dist/mcp/server.js");

// 4. Both backends must answer initialize from inside the package.
const handshake = (cmd, args) => {
  const r = spawnSync(cmd, args, { input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })}\n`, encoding: "utf8", windowsHide: true, timeout: 20000 });
  const line = r.stdout.split("\n").find((l) => l.includes('"serverInfo"'));
  if (!line) fail(`no initialize response from ${cmd}\n${r.stderr}`);
  return JSON.parse(line).result.serverInfo;
};
const nodeInfo = handshake(process.execPath, [nodeBin, "--cwd", stage]);
const rustInfo = handshake(rustBin, ["--cwd", stage]);
if (nodeInfo.name !== "enpin-mcp" || nodeInfo.version !== pkg.version) fail(`Node backend identity ${JSON.stringify(nodeInfo)} != package ${pkg.version}`);
if (rustInfo.engine !== "rust-native" || rustInfo.version !== pkg.version) fail(`native backend identity ${JSON.stringify(rustInfo)} != package ${pkg.version}`);
const stagedNapiReady = fs.existsSync(napiBin);
if (stagedNapiReady) {
  // Probe in a short-lived child process so Windows releases the DLL file lock before temp cleanup.
  const probe = spawnSync(
    process.execPath,
    ["-e", "const m = require(process.argv[1]); console.log(typeof m?.version === 'function' ? m.version() : '');", napiBin],
    { encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  const napiVer = (probe.stdout || "").trim();
  if (probe.status !== 0 || napiVer !== pkg.version) {
    fail(`native N-API addon version ${napiVer || "<error>"} != package ${pkg.version}\n${probe.stderr || ""}`);
  }
  console.log(`[candidate-gate] napi addon: {"version":"${napiVer}","file":"bin/${napiArtifactName}"}`);
} else if (requireNapi) {
  fail(`staged package is missing required N-API addon at bin/${napiArtifactName}`);
}

console.log(`[candidate-gate] staged ${pack.filename} (${(pack.size / MiB).toFixed(2)} MiB) + ${artifactName} (${(artifactSize / MiB).toFixed(2)} MiB)`);
console.log(`[candidate-gate] node backend: ${JSON.stringify(nodeInfo)}`);
console.log(`[candidate-gate] rust backend: ${JSON.stringify(rustInfo)}`);
if (skipTests) { console.log("[candidate-gate] OK (tests skipped)"); process.exit(0); }

// 5. Contract + counterexample + property differentials + N-API & shared-daemon gates, all started from the staged package.
const suites = [
  "test/rust-differential.test.ts",
  "test/review-v021-differential.test.ts",
  "test/review-v021-search-freshness.test.ts",
  "test/review-v021-properties.test.ts",
  "test/pi-native-bridge.test.ts",
  "test/pi-cli-end-to-end.test.ts",
  "test/shared-daemon.test.ts",
  ...(stagedNapiReady ? ["test/napi-bridge.test.ts"] : []),
];
const vitest = spawnSync(process.execPath, [path.join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run",
  // A packaged test starts multiple processes and may issue dozens of disk-synced RPCs.
  "--testTimeout=45000", "--maxWorkers=2", ...suites], {
  cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 20 * 60 * 1000,
  env: {
    ...process.env,
    ENPIN_CANDIDATE_ROOT: pkgDir,
    ENPIN_REQUIRE_RUST: "1",
    ENPIN_NODE_MCP_BIN: nodeBin,
    ENPIN_RUST_MCP_BIN: rustBin,
    ...(stagedNapiReady ? { ENPIN_NAPI_BIN: napiBin } : {}),
  },
});
const summary = vitest.stdout.split("\n").filter((l) => /Test Files|Tests |Duration/.test(l));
console.log(summary.map((l) => `[candidate-gate] ${l.trim()}`).join("\n"));
if (vitest.status !== 0) {
  console.error(vitest.stdout.slice(-6000));
  console.error(vitest.stderr.slice(-2000));
  fail("differential suites failed against the staged package");
}
console.log("[candidate-gate] OK");
