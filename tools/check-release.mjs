#!/usr/bin/env node
// Pre-release and CI verification script:
// 1. Verifies version parity across package.json, package-lock.json, src/version.ts, and optional --tag vX.Y.Z.
// 2. Verifies Pi package manifest conventions (pi-package keyword and pi.extensions entrypoints).
// 3. Verifies matching release sections exist in both CHANGELOG.md and CHANGELOG.zh-CN.md.
// 4. Verifies all relative Markdown links across root and docs/**/*.md resolve on disk.
// 5. Verifies npm pack --dry-run contents against required and forbidden file patterns.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

const argv = process.argv.slice(2);
const tagIdx = argv.indexOf("--tag");
const expectedTag = tagIdx >= 0 ? argv[tagIdx + 1] : null;
const skipPack = argv.includes("--no-pack");

function fail(msg) {
  errors.push(msg);
}

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), "utf-8"));
}

// 1. Version parity check
const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const versionSrc = fs.readFileSync(path.join(root, "src/version.ts"), "utf-8");
const pluginVersionMatch = /PLUGIN_VERSION\s*=\s*"([^"]+)"/.exec(versionSrc);
const pluginVersion = pluginVersionMatch ? pluginVersionMatch[1] : null;

const semverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
if (!semverRe.test(pkg.version)) {
  fail(`package.json version "${pkg.version}" is not valid SemVer`);
}
if (lock.version !== pkg.version) {
  fail(`package-lock.json version (${lock.version}) !== package.json version (${pkg.version})`);
}
if (lock.packages?.[""]?.version !== pkg.version) {
  fail(`package-lock.json packages[""].version (${lock.packages?.[""]?.version}) !== package.json version (${pkg.version})`);
}
if (pluginVersion !== pkg.version) {
  fail(`src/version.ts PLUGIN_VERSION (${pluginVersion}) !== package.json version (${pkg.version})`);
}
if (expectedTag !== null) {
  const normalizedTag = String(expectedTag || "").replace(/^refs\/tags\//, "");
  if (normalizedTag !== `v${pkg.version}`) {
    fail(`Git tag "${normalizedTag}" does not match package.json version "v${pkg.version}"`);
  }
}

// 2. Pi package manifest check
if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes("pi-package")) {
  fail(`package.json keywords must include "pi-package"`);
}
if (!Array.isArray(pkg.pi?.extensions) || pkg.pi.extensions.length === 0) {
  fail(`package.json must declare non-empty pi.extensions`);
} else {
  for (const extRel of pkg.pi.extensions) {
    if (!fs.existsSync(path.join(root, extRel))) {
      fail(`package.json pi.extensions entry does not exist: ${extRel}`);
    }
  }
}
if (Array.isArray(pkg.pi?.skills)) {
  for (const skillRel of pkg.pi.skills) {
    const skillFile = path.join(root, skillRel, "SKILL.md");
    if (!fs.existsSync(skillFile)) {
      fail(`package.json pi.skills entry missing SKILL.md: ${skillRel}`);
      continue;
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(skillFile, "utf-8"));
    if (!fm || !/^name:\s*[a-z0-9-]+$/m.test(fm[1]) || !/^description:\s*\S+/m.test(fm[1])) {
      fail(`${skillRel}/SKILL.md is missing valid Agent Skills frontmatter (name + description)`);
    }
  }
}
if (Array.isArray(pkg.pi?.prompts)) {
  for (const promptRel of pkg.pi.prompts) {
    if (!fs.existsSync(path.join(root, promptRel))) {
      fail(`package.json pi.prompts entry does not exist: ${promptRel}`);
    }
  }
}

// 3. Changelog check (English & Simplified Chinese)
function extractSection(content, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^## \\[${escaped}\\]\\s*-\\s*\\d{4}-\\d{2}-\\d{2}\\s*$`, "m");
  const m = headerRe.exec(content);
  if (!m) return null;
  const rest = content.slice(m.index + m[0].length);
  const nextHeader = /^## \[/m.exec(rest);
  return (nextHeader ? rest.slice(0, nextHeader.index) : rest).trim();
}

for (const changelogRel of ["CHANGELOG.md", "CHANGELOG.zh-CN.md"]) {
  const abs = path.join(root, changelogRel);
  if (!fs.existsSync(abs)) {
    fail(`Missing required changelog file: ${changelogRel}`);
    continue;
  }
  const body = extractSection(fs.readFileSync(abs, "utf-8"), pkg.version);
  if (!body) {
    fail(`${changelogRel} is missing a non-empty "## [${pkg.version}] - YYYY-MM-DD" section`);
  }
}

// 4. Relative Markdown link check
function collectMarkdownFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === root && !["docs", "skills", "prompts"].includes(entry.name)) continue;
      collectMarkdownFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      acc.push(full);
    }
  }
  return acc;
}

const mdFiles = collectMarkdownFiles(root);
const relativeLinks = new Map();
for (const mdPath of mdFiles) {
  const raw = fs.readFileSync(mdPath, "utf-8");
  const withoutFences = raw.replace(/```[\s\S]*?```/g, "");
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of withoutFences.matchAll(linkRe)) {
    const rawTarget = match[1].trim().split(/\s+/)[0];
    if (
      !rawTarget ||
      rawTarget.startsWith("#") ||
      /^(https?:|mailto:|git:|ssh:)/i.test(rawTarget)
    ) {
      continue;
    }
    const cleanTarget = rawTarget.split("#")[0];
    if (!cleanTarget) continue;
    const resolved = path.resolve(path.dirname(mdPath), cleanTarget);
    const relDoc = path.relative(root, mdPath).replace(/\\/g, "/");
    if (!fs.existsSync(resolved)) {
      fail(`${relDoc}: broken relative link "${rawTarget}"`);
      continue;
    }
    const target = path.relative(root, resolved).replace(/\\/g, "/");
    const links = relativeLinks.get(relDoc) ?? [];
    links.push({ rawTarget, target, directory: fs.statSync(resolved).isDirectory() });
    relativeLinks.set(relDoc, links);
  }
}

// 5. Tarball whitelist check (npm pack --dry-run --json)
if (!skipPack) {
  try {
    const bundledNpmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const npmCli =
      process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)
        ? process.env.npm_execpath
        : fs.existsSync(bundledNpmCli)
          ? bundledNpmCli
          : null;
    const out = npmCli
      ? execFileSync(process.execPath, [npmCli, "pack", "--dry-run", "--json"], {
          cwd: root,
          encoding: "utf-8",
          windowsHide: true,
        })
      : execFileSync("npm", ["pack", "--dry-run", "--json"], {
          cwd: root,
          encoding: "utf-8",
          shell: process.platform === "win32",
          windowsHide: true,
        });
    const parsed = JSON.parse(out);
    const files = new Set((parsed[0]?.files ?? []).map((f) => f.path));
    const directories = new Set();
    for (const file of files) {
      for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
        directories.add(dir);
      }
    }
    for (const [doc, links] of relativeLinks) {
      if (!files.has(doc)) continue;
      for (const { rawTarget, target, directory } of links) {
        if (!(directory ? target === "" || directories.has(target) : files.has(target))) {
          fail(`${doc}: relative link "${rawTarget}" is missing from the npm tarball`);
        }
      }
    }
    const requiredFiles = [
      "package.json",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "CHANGELOG.md",
      "CHANGELOG.zh-CN.md",
      "src/index.ts",
      "dist/mcp/server.js",
      "dist/config.js",
      "dist/faults.js",
      "dist/diagnostics/incidents.js",
      "dist/setup/adapters.js",
      "dist/encoding/classify.js",
      "dist/operations.js",
      "dist/grep-core.js",
      "skills/enpin-rules/SKILL.md",
      "prompts/enpin-setup.md",
      "tools/scan-encoding.mjs",
      "tools/enpin-cli.mjs",
      "tools/enpin-mcp.mjs",
    ];
    for (const req of requiredFiles) {
      if (!files.has(req)) {
        fail(`npm pack tarball is missing required file: ${req}`);
      }
    }
    for (const packed of files) {
      if (
        packed.startsWith("test/") ||
        packed.startsWith(".") ||
        packed.endsWith(".tmp") ||
        packed === "tools/build.mjs" ||
        packed === "tools/check-release.mjs" ||
        packed === "tools/sync-version.mjs" ||
        packed === "tools/extract-changelog.mjs"
      ) {
        fail(`npm pack tarball includes unexpected internal/test file: ${packed}`);
      }
    }

    // 6. Real installed-tarball smoke test inside an isolated `node_modules/enpin/` (no Pi peers present).
    // Catches Node's ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING and accidental Pi runtime imports before release.
    const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "enpin-pack-gate-"));
    try {
      const packArgs = ["pack", "--pack-destination", tmpSandbox, "--json"];
      const packOut = npmCli
        ? execFileSync(process.execPath, [npmCli, ...packArgs], { cwd: root, encoding: "utf-8", windowsHide: true })
        : execFileSync("npm", packArgs, { cwd: root, encoding: "utf-8", shell: process.platform === "win32", windowsHide: true });
      const tgzName = JSON.parse(packOut)[0]?.filename;
      if (!tgzName) throw new Error("npm pack returned no filename");
      const tgzPath = path.join(tmpSandbox, tgzName);
      const installedPkg = path.join(tmpSandbox, "node_modules", "enpin");
      fs.mkdirSync(installedPkg, { recursive: true });
      // Run from the sandbox with a bare file name: GNU tar reads "C:\\..." as host:path and tries to connect.
      execFileSync("tar", ["-xzf", tgzName, "-C", "node_modules/enpin", "--strip-components=1"], { cwd: tmpSandbox, windowsHide: true });

      // Copy ONLY declared direct runtime dependencies (and their transitive deps) — ZERO Pi peer packages.
      const runtimeDeps = new Set();
      const collectDeps = (depName) => {
        if (runtimeDeps.has(depName)) return;
        const depDir = path.join(root, "node_modules", depName);
        if (!fs.existsSync(depDir)) return;
        runtimeDeps.add(depName);
        try {
          const dp = JSON.parse(fs.readFileSync(path.join(depDir, "package.json"), "utf8"));
          for (const sub of Object.keys(dp.dependencies ?? {})) collectDeps(sub);
        } catch { /* ignore */ }
      };
      for (const dep of Object.keys(pkg.dependencies ?? {})) collectDeps(dep);
      if (process.platform === "win32") collectDeps("koffi");
      for (const dep of runtimeDeps) {
        const srcDep = path.join(root, "node_modules", dep);
        const dstDep = path.join(tmpSandbox, "node_modules", dep);
        fs.mkdirSync(path.dirname(dstDep), { recursive: true });
        fs.symlinkSync(srcDep, dstDep, process.platform === "win32" ? "junction" : "dir");
      }

      // Create a GBK + CRLF fixture outside the repo and run real stdio MCP initialize -> tools/list -> read -> edit -> write.
      const workDir = path.join(tmpSandbox, "work");
      fs.mkdirSync(workDir, { recursive: true });
      const gbkBytes = Buffer.from([
        0x2f, 0x2f, 0x20, 0xb5, 0xe7, 0xbb, 0xfa, 0x0d, 0x0a, // "// 电机\r\n" in GBK
        0x69, 0x6e, 0x74, 0x20, 0x78, 0x20, 0x3d, 0x20, 0x31, 0x3b, 0x0d, 0x0a, // "int x = 1;\r\n"
      ]);
      const sampleFile = path.join(workDir, "motor.c");
      fs.writeFileSync(sampleFile, gbkBytes);

      const mcpBin = path.join(installedPkg, "tools", "enpin-mcp.mjs");
      const rpcInput = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "release-gate", version: "1.0" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "motor.c" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "edit", arguments: { path: "motor.c", edits: [{ oldText: "int x = 1;", newText: "int x = 2;" }] } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "write", arguments: { path: "new.c", content: "// 电机\nint y = 3;\n" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "enpin_read", arguments: { path: "motor.c" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "charset_read", arguments: { path: "new.c" } } }),
      ].join("\n") + "\n";

      const run = spawnSync(process.execPath, [mcpBin, "--cwd", workDir], {
        input: rpcInput,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
      if (run.status !== 0) {
        throw new Error(`Installed node_modules MCP exited with status ${run.status}: ${run.stderr}`);
      }
      const replies = run.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const byId = new Map(replies.map((r) => [r.id, r]));
      if (byId.size !== 7) throw new Error(`Expected 7 MCP JSON-RPC responses, got ${byId.size}`);
      if (byId.get(1)?.result?.serverInfo?.version !== pkg.version) throw new Error("MCP initialize version mismatch");
      const expectedTools = ["read", "write", "edit", "grep", "patch", "check", "fix"];
      const listedTools = Array.isArray(byId.get(2)?.result?.tools) ? byId.get(2).result.tools.map((t) => t?.name) : [];
      if (
        listedTools.length !== expectedTools.length ||
        !expectedTools.every((name) => listedTools.includes(name)) ||
        listedTools.some((name) => typeof name !== "string" || /^(?:enpin|charset)_/.test(name) || name === "apply_patch")
      ) {
        throw new Error(`MCP tools/list contract mismatch: ${JSON.stringify(listedTools)}`);
      }
      if (!byId.get(3)?.result?.content?.[0]?.text?.includes("电机")) throw new Error("MCP read failed to decode GBK");
      if (byId.get(4)?.result?.isError || byId.get(5)?.result?.isError) {
        throw new Error(`MCP write/edit failed: ${JSON.stringify([byId.get(4), byId.get(5)])}`);
      }
      if (byId.get(6)?.result?.isError || !byId.get(6)?.result?.content?.[0]?.text?.includes("int x = 2;")) {
        throw new Error("MCP hidden compatibility alias enpin_read failed");
      }
      if (byId.get(7)?.result?.isError || !byId.get(7)?.result?.content?.[0]?.text?.includes("int y = 3;")) {
        throw new Error("MCP hidden compatibility alias charset_read failed");
      }
      const expectedEdited = Buffer.from([
        0x2f, 0x2f, 0x20, 0xb5, 0xe7, 0xbb, 0xfa, 0x0d, 0x0a,
        0x69, 0x6e, 0x74, 0x20, 0x78, 0x20, 0x3d, 0x20, 0x32, 0x3b, 0x0d, 0x0a,
      ]);
      if (!fs.readFileSync(sampleFile).equals(expectedEdited)) {
        throw new Error("Installed MCP edit did not preserve exact GBK+CRLF bytes");
      }
      const cliBin = path.join(installedPkg, "tools", "enpin-cli.mjs");
      const cliRun = spawnSync(process.execPath, [cliBin, "check", "--json", workDir], { encoding: "utf8", windowsHide: true, timeout: 10000 });
      if (cliRun.status !== 0) {
        throw new Error(`Installed node_modules CLI check failed (${cliRun.status}): ${cliRun.stderr || cliRun.stdout}`);
      }
      const fbRun = spawnSync(process.execPath, [cliBin, "feedback", "list"], {
        env: { ...process.env, ENPIN_DIAGNOSTICS_DIR: path.join(tmpSandbox, "diag") },
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      });
      if (fbRun.status !== 0 || fbRun.stdout.trim() !== "[]") {
        throw new Error(`Installed node_modules CLI feedback list failed (${fbRun.status}): ${fbRun.stderr || fbRun.stdout}`);
      }
    } finally {
      fs.rmSync(tmpSandbox, { recursive: true, force: true });
    }
  } catch (e) {
    fail(`npm pack --dry-run failed: ${e.message}`);
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`[check-release] ERROR: ${err}`);
  }
  process.exit(1);
}

console.log(
  `[check-release] OK: enpin v${pkg.version} (${mdFiles.length} markdown files verified${skipPack ? ", pack skipped" : ", tarball verified"})`,
);
