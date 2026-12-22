#!/usr/bin/env node
// enpin team CI, pre-commit hook, doctor & MCP setup CLI — powered by the exact same compiled core (`dist/`)
// as the Pi extension and `enpin-mcp` (zero classifier drift across Pi, MCP, and CLI).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadRuntime, runtimeMode } from "./runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SCANNER = path.join(HERE, "scan-encoding.mjs");
const CONFIG_NAME = ".enpin.json";
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);

function failArg(msg) {
  console.error(`[enpin] ${msg}`);
  process.exit(2);
}

function readPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

async function loadCore() {
  const names = ["config", "encoding/classify", "encoding/converter", "encoding/line-endings",
    "maintenance", "grep-core", "version", "diagnostics/incidents", "setup/adapters"];
  const modules = await Promise.all(names.map(loadRuntime));
  return Object.assign({ runtimeMode: runtimeMode() }, ...modules);
}

function encodingCompatible(actual, expected, normalizeEncoding) {
  const a = normalizeEncoding(actual).toUpperCase();
  const e = normalizeEncoding(expected).toUpperCase();
  if (a === e) return true;
  if (e === "GB18030" && (a === "GBK" || a === "GB2312")) return true;
  if (e === "GBK" && a === "GB2312") return true;
  return false;
}

function collectFiles(targetPath, acc, readErrors) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (e) {
    readErrors?.push({ absPath: targetPath, error: e });
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { acc.push(targetPath); return; }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch (e) {
    readErrors?.push({ absPath: targetPath, error: e });
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.name === CONFIG_NAME || entry.name === ".pi-charset.json") continue;
    collectFiles(path.join(targetPath, entry.name), acc, readErrors);
  }
}

function gitText(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function gitBuffer(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: null, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
}

function gitTopLevel(cwd) {
  return gitText(cwd, ["rev-parse", "--show-toplevel"]).trim();
}

/** List unmerged index paths (stages 1/2/3) directly via `ls-files -u -z`. */
function gitUnmergedPaths(topLevel) {
  const raw = gitBuffer(topLevel, ["ls-files", "-u", "-z"]);
  const paths = new Set();
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      const entry = raw.subarray(start, i).toString("utf8");
      start = i + 1;
      const tab = entry.indexOf("\t");
      if (tab >= 0) {
        const relPath = entry.slice(tab + 1);
        if (relPath) paths.add(relPath);
      }
    }
  }
  return [...paths].sort();
}

/**
 * Resolve the exact staged index blob (stage-0) and raw unquoted path for every staged A/C/M/R file,
 * plus any unmerged conflict paths (stage > 0) that `--diff-filter=ACMR` would omit.
 * Uses `-z` so non-ASCII (e.g. Chinese) filenames, spaces, and brackets are never mangled or trimmed.
 */
function gitStagedBlobs(cwd) {
  const topLevel = gitTopLevel(cwd);
  const raw = gitBuffer(topLevel, ["diff", "--cached", "--raw", "--no-abbrev", "-z", "--diff-filter=ACMR"]);
  const parts = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      parts.push(raw.subarray(start, i).toString("utf8"));
      start = i + 1;
    }
  }
  const items = [];
  for (let i = 0; i < parts.length; ) {
    const header = parts[i++];
    if (!header || !header.startsWith(":")) continue;
    const fields = header.slice(1).split(" ");
    const newMode = fields[1];
    const newOid = fields[3];
    const status = fields[4] || "";
    const firstPath = parts[i++];
    const relPath = (status.startsWith("R") || status.startsWith("C")) ? parts[i++] : firstPath;
    // Gitlinks (160000) name commits and symlinks (120000) hold a target path; neither blob is text to check.
    if (!relPath || !newOid || /^0+$/.test(newOid) || (newMode !== "100644" && newMode !== "100755")) continue;
    items.push({
      relPath,
      absPath: path.resolve(topLevel, relPath),
      oid: newOid,
      topLevel,
    });
  }
  const unmerged = gitUnmergedPaths(topLevel);
  return { topLevel, items, unmerged };
}

/** Upper bound on the combined size of every staged blob held in memory by one batched fetch. */
const MAX_BATCHED_BLOB_BYTES = 256 * 1024 * 1024;

/**
 * Read every staged blob with one `git cat-file --batch` process instead of one spawn per file.
 * Output per object is `<oid> <type> <size>\n<contents>\n` (or `<oid> missing\n`), in input order.
 * Returns null when the batch cannot be used, so the caller falls back to per-file reads unchanged.
 */
function gitStagedBlobContents(topLevel, oids) {
  const unique = [...new Set(oids)];
  if (unique.length === 0) return new Map();
  let raw;
  try {
    raw = execFileSync("git", ["cat-file", "--batch"], {
      cwd: topLevel,
      input: Buffer.from(unique.join("\n") + "\n", "utf8"),
      encoding: null,
      windowsHide: true,
      maxBuffer: MAX_BATCHED_BLOB_BYTES,
    });
  } catch {
    return null;
  }
  const blobs = new Map();
  let pos = 0;
  for (let i = 0; i < unique.length && pos < raw.length; i++) {
    const eol = raw.indexOf(10, pos);
    if (eol === -1) return null;
    const header = raw.toString("latin1", pos, eol);
    pos = eol + 1;
    const space = header.indexOf(" ");
    if (space === -1 || header.slice(space + 1).startsWith("missing")) continue;
    const sizeEnd = header.indexOf(" ", space + 1);
    const size = Number(header.slice(sizeEnd + 1));
    if (!Number.isSafeInteger(size) || size < 0 || pos + size + 1 > raw.length || raw[pos + size] !== 10) return null;
    blobs.set(header.slice(0, space), raw.subarray(pos, pos + size));
    pos += size + 1;
  }
  return blobs;
}

function gitDiffFiles(cwd, ref) {
  const topLevel = gitTopLevel(cwd);
  const raw = gitBuffer(topLevel, ["diff", "--name-only", "-z", "--diff-filter=ACMR", ref]);
  const items = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      const relPath = raw.subarray(start, i).toString("utf8");
      start = i + 1;
      if (relPath) items.push({ relPath, absPath: path.resolve(topLevel, relPath), topLevel });
    }
  }
  return { topLevel, items };
}

function readGitAutocrlf(topLevel) {
  let raw = "";
  try {
    raw = gitText(topLevel, ["config", "--type=bool-or-str", "--get", "core.autocrlf"]);
  } catch (e) {
    // Exit status 1 means the key is unset; older Git (< 2.18) rejects --type=bool-or-str with non-1 status.
    if (e && e.status === 1) return false;
    try {
      raw = gitText(topLevel, ["config", "--get", "core.autocrlf"]);
    } catch {
      return false;
    }
  }
  const value = raw.trim().toLowerCase();
  // Both modes normalize on check-in; only "true" also produces CRLF on checkout.
  return value === "true" || value === "input";
}

function gitAttributesFor(topLevel, relPaths) {
  const attrs = new Map();
  if (relPaths.length === 0) return attrs;
  const autocrlf = readGitAutocrlf(topLevel);

  try {
    const raw = execFileSync(
      "git",
      ["--literal-pathspecs", "check-attr", "--cached", "-z", "--stdin", "text", "eol", "working-tree-encoding"],
      { cwd: topLevel, input: Buffer.from(relPaths.join("\0") + "\0", "utf8"), encoding: null, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    const toks = [];
    let s = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0) {
        toks.push(raw.subarray(s, i).toString("utf8"));
        s = i + 1;
      }
    }
    for (let i = 0; i + 2 < toks.length; i += 3) {
      const p = toks[i];
      const attr = toks[i + 1];
      const val = toks[i + 2];
      let rec = attrs.get(p);
      if (!rec) {
        rec = { autocrlf, text: "unspecified", eol: "unspecified", workingTreeEncoding: "unspecified" };
        attrs.set(p, rec);
      }
      if (attr === "text") rec.text = val;
      else if (attr === "eol") rec.eol = val;
      else if (attr === "working-tree-encoding") rec.workingTreeEncoding = val;
    }
  } catch (e) {
    // An unreadable attribute policy must not quietly turn into an unspecified policy.
    throw new Error(`Cannot read staged Git attributes: ${e.message}`, { cause: e });
  }
  return attrs;
}

// Git's i/-text is a content classification of the indexed blob, not an attribute.
function gitIndexIsEolBinary(topLevel, relPath, expectedOid) {
  const raw = gitBuffer(topLevel, ["--literal-pathspecs", "ls-files", "--stage", "--eol", "-z", "--", relPath]);
  for (const record of raw.toString("utf8").split("\0")) {
    const metaEnd = record.indexOf("\t");
    const eolEnd = record.indexOf("\t", metaEnd + 1);
    if (metaEnd < 0 || eolEnd < 0 || record.slice(eolEnd + 1) !== relPath) continue;
    const [, oid, stage] = record.slice(0, metaEnd).split(" ");
    if (stage === "0" && oid === expectedOid) return record.slice(metaEnd + 1, eolEnd).startsWith("i/-text ");
  }
  throw new Error("Git index no longer contains the staged blob inspected by the check");
}

/**
 * Nearest policy from stage-0 blobs only, bounded to the Git root. Untracked or
 * worktree-only policy must never flip the verdict for a fixed Git index.
 */
function stagedConfigLoader(topLevel, core, violations) {
  const raw = gitBuffer(topLevel, ["ls-files", "--stage", "-z", "--", `:(glob)**/${CONFIG_NAME}`, ":(glob)**/.pi-charset.json"]);
  const entries = new Map();
  for (const entry of raw.toString("utf8").split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, oid, stage] = entry.slice(0, tab).split(" ");
    const relPath = entry.slice(tab + 1);
    if (tab < 0 || !mode || !oid || !stage || !relPath) throw new Error("Unexpected Git index policy entry");
    // If the policy path itself is unmerged, never fall through to an ancestor.
    if (!entries.has(relPath) || stage === "0") entries.set(relPath, { mode, oid, stage });
  }
  const parsed = new Map();
  function read(relPath) {
    const entry = entries.get(relPath);
    if (!entry) return null;
    if (!parsed.has(relPath)) {
      const configPath = path.resolve(topLevel, relPath);
      try {
        if (entry.stage !== "0") throw new Error("Policy is unmerged in the Git index");
        if (entry.mode !== "100644" && entry.mode !== "100755") throw new Error("Policy is not a regular staged file");
        const bytes = gitBuffer(topLevel, ["cat-file", "blob", entry.oid]);
        // ignoreBOM:false (the default) strips a leading UTF-8 BOM so a BOM-prefixed policy parses like the worktree loader.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
        const found = core.parseConfigText(text, configPath);
        if (found.warnings.length) {
          // A policy that was not honored exactly as written must not judge files against silently substituted defaults.
          for (const message of found.warnings) {
            violations.push({
              file: relPath,
              code: "INVALID_CONFIG",
              unchecked: true,
              message: `Cannot use staged policy: ${message}`,
            });
          }
          parsed.set(relPath, { found: null });
        } else {
          parsed.set(relPath, { found: { ...found, configDir: path.dirname(configPath), configPath } });
        }
      } catch (e) {
        parsed.set(relPath, { found: null });
        violations.push({
          file: relPath,
          code: "INVALID_CONFIG",
          unchecked: true,
          message: `Cannot use staged policy: ${e?.message ?? String(e)}`,
        });
      }
    }
    return parsed.get(relPath);
  }
  return {
    read,
    nearest(relPath) {
      let dir = path.posix.dirname(relPath);
      while (true) {
        const prefix = dir === "." ? "" : `${dir}/`;
        const primary = prefix + CONFIG_NAME;
        const result = read(entries.has(primary) ? primary : prefix + ".pi-charset.json");
        if (result || dir === ".") return result;
        dir = path.posix.dirname(dir);
      }
    },
  };
}

/**
 * Expand core.hooksPath exactly as Git does before running hooks: `git config --type=path` applies Git's own
 * `~`/`~user` expansion (HOME-based on Windows, unlike os.homedir()), so the hook lands in the directory Git
 * actually executes. Git older than 2.18 lacks --type=path and falls back to expanding a leading `~/` manually.
 */
function expandHooksPath(topLevel, raw) {
  try {
    return gitText(topLevel, ["config", "--type=path", "--get", "core.hooksPath"]).trim() || raw;
  } catch (e) {
    if (e?.status === 1) return raw; // unset between the two reads
  }
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolveEffectiveHooksDir(cwd) {
  const topLevel = gitTopLevel(cwd);
  let customHooksPath = null;
  try {
    const raw = gitText(topLevel, ["config", "--get", "core.hooksPath"]).trim();
    if (raw) customHooksPath = raw;
  } catch { /* unset */ }
  if (customHooksPath) {
    const expanded = expandHooksPath(topLevel, customHooksPath);
    // path.resolve keeps native separators for both relative values and absolute paths Git expanded from `~`.
    const resolved = path.resolve(topLevel, expanded);
    return { hooksDir: resolved, topLevel, customHooksPath };
  }
  const commonDir = gitText(cwd, ["rev-parse", "--git-common-dir"]).trim();
  return { hooksDir: path.resolve(cwd, commonDir, "hooks"), topLevel, customHooksPath: null };
}

/**
 * Worktree policy gate. findNearestConfig reports malformed JSON only as warnings (after substituting defaults) and
 * returns null when validation throws, so files judged against it can silently pass. Report each untrustworthy policy
 * once as INVALID_CONFIG (unchecked: true) and skip the files it governs, mirroring the staged path's broken-policy skip.
 */
function worktreePolicyGate(core, baseDir, violations) {
  const reported = new Set();
  const policyFiles = new Map();
  // Nearest existing policy file at or above dir (null when none) tells a broken policy apart from genuine zero-config.
  const policyFileAbove = (dir) => {
    if (policyFiles.has(dir)) return policyFiles.get(dir);
    const direct = [CONFIG_NAME, ".pi-charset.json"].map((name) => path.join(dir, name)).find((p) => fs.existsSync(p)) ?? null;
    const parent = path.dirname(dir);
    const found = direct ?? (parent === dir ? null : policyFileAbove(parent));
    policyFiles.set(dir, found);
    return found;
  };
  const report = (configPath, message) => {
    const key = configPath + "\n" + message;
    if (reported.has(key)) return;
    reported.add(key);
    violations.push({
      file: path.relative(baseDir, configPath).replace(/\\/g, "/") || configPath,
      code: "INVALID_CONFIG",
      unchecked: true,
      message: "Cannot use repository policy: " + message,
    });
  };
  return async (dir) => {
    const found = await core.findNearestConfig(dir);
    if (found) {
      const warnings = found.warnings ?? [];
      for (const warning of warnings) report(found.configPath ?? dir, warning);
      return { found: warnings.length ? null : found, ok: warnings.length === 0 };
    }
    const existing = policyFileAbove(dir);
    if (!existing) return { found: null, ok: true };
    if (!reported.has(existing)) {
      reported.add(existing);
      let message = "policy file exists but could not be loaded";
      try {
        core.parseConfigText(fs.readFileSync(existing, "utf8"), existing);
      } catch (e) {
        message = e?.message ?? String(e);
      }
      report(existing, message);
    }
    return { found: null, ok: false };
  };
}

function requireVal(args, flag, i) {
  if (i + 1 >= args.length || args[i + 1].startsWith("-")) {
    failArg(`Missing value for ${flag}.`);
  }
  return args[i + 1];
}

async function runCheck(args, core) {
  const cwd = process.cwd();
  let staged = false;
  let diffRef = null;
  let strictEol = false;
  let jsonOut = false;
  let cliEncoding = null;
  let cliEol = null;
  let cliPreferLegacy = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--staged") staged = true;
    else if (a === "--diff") { diffRef = requireVal(args, a, i); i++; }
    else if (a === "--strict-eol") strictEol = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--encoding") {
      const encRaw = requireVal(args, a, i);
      i++;
      try { cliEncoding = core.normalizeEncoding(encRaw); } catch (e) { failArg(e.message); }
    } else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      cliEol = v;
    } else if (a === "--prefer-legacy") cliPreferLegacy = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: enpin check [--staged | --diff <ref> | <paths...>] [options]",
          "Options:",
          "  --staged             Inspect Git index blobs and staged repository policy (.gitattributes, .enpin.json)",
          "  --diff <ref>         Inspect files changed relative to <ref>",
          "  --encoding <enc>     Default policy encoding when no .enpin.json exists",
          "  --eol <CRLF|LF>      Expected line ending style for --strict-eol when no .enpin.json exists",
          "  --prefer-legacy      Prefer --encoding over BOM-less UTF-8 when bytes satisfy both",
          "  --strict-eol         Fail when a file's EOL disagrees with configured/CLI EOL",
          "  --json               Emit machine-readable JSON output",
        ].join("\n"),
      );
      process.exit(0);
    } else if (!a.startsWith("-")) targets.push(path.resolve(cwd, a));
    else failArg(`Unknown option for check: ${a}`);
  }

  let items = [];
  let baseDir = cwd;
  let stagedAttrs = new Map();
  let stagedConfig = null;
  let stagedBlobs = null;
  const violations = [];
  if (staged) {
    try {
      const res = gitStagedBlobs(cwd);
      baseDir = res.topLevel;
      items = res.items;
      for (const relPath of res.unmerged) {
        const message = "Unchecked file: unmerged Git index conflict entry; resolve the conflict before checking";
        violations.push({ file: relPath, code: "READ_FAILED", unchecked: true, message, detail: message });
      }
      stagedAttrs = gitAttributesFor(res.topLevel, items.map((it) => it.relPath));
      if (items.length) {
        stagedConfig = stagedConfigLoader(res.topLevel, core, violations);
        stagedBlobs = gitStagedBlobContents(res.topLevel, items.map((it) => it.oid));
      }
    } catch (e) {
      console.error(`[enpin check] Failed to read staged files from Git: ${e.message}`);
      process.exit(2);
    }
  } else if (diffRef) {
    try {
      const res = gitDiffFiles(cwd, diffRef);
      baseDir = res.topLevel;
      items = res.items.filter((it) => fs.existsSync(it.absPath));
    } catch (e) {
      console.error(`[enpin check] Failed to read git diff "${diffRef}": ${e.message}`);
      process.exit(2);
    }
  } else {
    const roots = targets.length ? targets : [cwd];
    const files = [];
    const readErrors = [];
    for (const r of roots) collectFiles(r, files, readErrors);
    baseDir = targets.length === 1 && fs.existsSync(targets[0]) && fs.statSync(targets[0]).isDirectory() ? targets[0] : cwd;
    items = files.map((absPath) => ({ absPath, relPath: path.relative(baseDir, absPath).replace(/\\/g, "/") }));
    for (const errItem of readErrors) {
      violations.push({
        file: path.relative(baseDir, errItem.absPath).replace(/\\/g, "/") || errItem.absPath,
        code: "READ_FAILED",
        unchecked: true,
        message: `Unchecked path: failed to inspect/read (${errItem.error?.message ?? String(errItem.error)})`,
      });
    }
  }

  let checked = 0;
  // Worktree mode judges the policy itself first: a policy that was not honored exactly as written is INVALID_CONFIG,
  // and the files it governs are skipped instead of being checked against silently substituted defaults.
  const resolveWorktreePolicy = staged ? null : worktreePolicyGate(core, baseDir, violations);
  if (resolveWorktreePolicy && (targets.length === 0 || items.length === 0)) await resolveWorktreePolicy(baseDir);
  // The nearest policy is a property of the directory, not the file: resolve it once per directory instead of
  // once per file so a large tree costs one ancestor probe per directory rather than one per file.
  const policyByDir = new Map();
  const worktreePolicyFor = (dir) => {
    let pending = policyByDir.get(dir);
    if (pending === undefined) {
      pending = resolveWorktreePolicy(dir);
      policyByDir.set(dir, pending);
    }
    return pending;
  };
  for (const item of items) {
    const abs = item.absPath;
    const isPolicyFile = [CONFIG_NAME, ".pi-charset.json"].includes(path.basename(abs));
    if (isPolicyFile && staged) {
      stagedConfig?.read(item.relPath);
      continue;
    }

    const indexed = stagedConfig?.nearest(item.relPath);
    if (indexed && !indexed.found) continue;
    const policy = staged ? { found: indexed?.found, ok: true } : await worktreePolicyFor(path.dirname(abs));
    if (!policy.ok) continue;
    const found = policy.found;
    if (isPolicyFile) continue;
    const baseRule = found
      ? core.resolveFileRule(abs, found)
      : {
          configDir: path.dirname(abs),
          sourceEncoding: cliEncoding ?? "UTF-8",
          writeEncoding: cliEncoding ?? "UTF-8",
          writeIntent: null,
          readStrategy: "auto",
          unmappable: "error",
          verifyWrite: true,
          protectUtf8: true,
          preferSourceOverUtf8: cliPreferLegacy,
          autoCandidates: [...core.DEFAULT_AUTO_CANDIDATES],
          force: false,
          matchedPattern: null,
          newFileLineEnding: cliEol,
          autoCommit: false,
          hashlines: false,
          warnings: [],
        };
    const enforcePolicy = Boolean(found || cliEncoding);

    let buf;
    try {
      // Batched blobs are fetched up front; an object absent from the batch falls back to its own read so a
      // missing object still reports READ_FAILED for exactly that file.
      buf = staged && item.oid
        ? (stagedBlobs?.get(item.oid) ?? gitBuffer(item.topLevel, ["cat-file", "blob", item.oid]))
        : fs.readFileSync(abs);
    } catch (e) {
      violations.push({
        file: item.relPath,
        code: "READ_FAILED",
        unchecked: true,
        message: `Unchecked file: failed to read ${staged ? "staged blob" : "file"} (${e?.message ?? String(e)})`,
      });
      continue;
    }

    const attr = staged ? stagedAttrs.get(item.relPath) : null;
    const hasGitWorkingTreeEnc = attr && attr.workingTreeEncoding !== "unspecified" && attr.workingTreeEncoding !== "unset";
    const gitNormalizesIndexToLf =
      attr && attr.text !== "unset" &&
      (attr.eol === "lf" ||
        attr.eol === "crlf" ||
        attr.text === "set" ||
        attr.text === "auto" ||
        (attr.text === "unspecified" && attr.autocrlf));

    const rel = item.relPath || path.relative(baseDir, abs).replace(/\\/g, "/");
    // Git's transcoding changes the required index encoding, not whether encoding is checked.
    if (hasGitWorkingTreeEnc && !core.isValidUtf8Strict(buf)) {
      checked++;
      violations.push({
        file: rel,
        code: "ENCODING_MISMATCH",
        detail: "Expected valid UTF-8 in the Git index (working-tree-encoding), found invalid UTF-8 bytes",
      });
      continue;
    }
    const classifyCtx = hasGitWorkingTreeEnc
      ? { sourceEncoding: "UTF-8", autoCandidates: baseRule.autoCandidates, force: false, preferSourceOverUtf8: false }
      : {
          sourceEncoding: baseRule.sourceEncoding,
          autoCandidates: baseRule.autoCandidates,
          force: baseRule.force,
          preferSourceOverUtf8: baseRule.preferSourceOverUtf8,
        };
    const v = core.classifyBuffer(buf, classifyCtx);
    if (v.kind === "binary") continue;
    checked++;
    const eol = core.detectLineEndingKind(buf, v.encoding);

    if (v.kind === "unknown") {
      const hasBom = v.bom === true;
      if (!baseRule.force || hasBom) {
        violations.push({ file: rel, code: "UNKNOWN_ENCODING", detail: "Damaged or undecodable non-ASCII bytes" });
        continue;
      }
    }
    if (eol === "MIXED") {
      violations.push({ file: rel, code: "MIXED_EOL", detail: `Mixed CRLF and LF line endings (${v.encoding})` });
    }
    if (strictEol && baseRule.newFileLineEnding && eol !== "NONE" && eol !== "MIXED") {
      let normalized = staged && gitNormalizesIndexToLf;
      const automatic = attr && (attr.text === "auto" ||
        (attr.text === "unspecified" && attr.eol !== "lf" && attr.eol !== "crlf" && attr.autocrlf));
      // Ask Git only when auto would override an otherwise satisfied project EOL.
      // Never use the worktree w/ field or the content's existing EOL to waive a mismatch.
      if (normalized && automatic && eol !== "LF" && eol === baseRule.newFileLineEnding) {
        try {
          if (gitIndexIsEolBinary(item.topLevel, item.relPath, item.oid)) normalized = false;
        } catch (e) {
          const message = "Unchecked staged EOL: cannot verify Git's indexed content classification (" + e.message + ")";
          violations.push({ file: rel, code: "READ_FAILED", unchecked: true, message, detail: message });
          continue;
        }
      }
      const expectedIndexEol = normalized ? "LF" : baseRule.newFileLineEnding;
      if (eol !== expectedIndexEol) {
        violations.push({
          file: rel,
          code: "EOL_MISMATCH",
          detail: `Expected ${expectedIndexEol}${normalized ? " (Git index-normalized)" : ""}, found ${eol}`,
        });
      }
    }
    if (enforcePolicy && !hasGitWorkingTreeEnc && buf.length > 0 && v.kind !== "ascii" && !baseRule.force) {
      const utf8Protected =
        baseRule.protectUtf8 &&
        (v.kind === "utf8" || v.kind === "utf8-bom") &&
        baseRule.writeEncoding.toUpperCase() === baseRule.sourceEncoding.toUpperCase();
      if (!utf8Protected && !encodingCompatible(v.encoding, baseRule.writeEncoding, core.normalizeEncoding)) {
        violations.push({ file: rel, code: "ENCODING_MISMATCH", detail: `Found ${v.encoding}, expected ${baseRule.writeEncoding}` });
      }
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ ok: violations.length === 0, checked, staged, violations }, null, 2));
  } else if (violations.length === 0) {
    console.log(`[enpin check] OK: ${checked} file(s) verified, 0 violations.`);
  } else {
    console.error(`[enpin check] FAILED: ${violations.length} violation(s) across ${checked} file(s):`);
    for (const v of violations) {
      console.error(`  [${v.code}] ${v.file}: ${v.detail ?? v.message ?? ""}`);
    }
  }
  process.exit(violations.length === 0 ? 0 : 1);
}

const HOOK_FLAGS = /^(?: --encoding [A-Za-z0-9._][A-Za-z0-9._-]*)?(?: --eol (?:CRLF|LF))?(?: --prefer-legacy)?(?: --strict-eol)?$/;

function quoteHookWord(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function renderOfflineHook(cliPosix, version, flags, brand = "enpin") {
  const variable = brand === "enpin" ? "enpin_cli" : "pi_charset_cli";
  const missingNote = `[${brand} pre-commit] Local ${brand} v` + version + " CLI is missing or unreadable. " +
    'Restore or relink the intended local installation, then rerun "' + brand + ' install-hook' + flags + '" in this repository. ' +
    "No package manager or registry was used.";
  return [
    "#!/bin/sh",
    `# ${brand}-managed-hook`,
    "set -e",
    variable + "=" + quoteHookWord(cliPosix),
    'if [ ! -f "$' + variable + '" ] || [ ! -r "$' + variable + '" ]; then',
    "  printf '%s\\n' " + quoteHookWord(missingNote) + " >&2",
    "  printf 'Expected CLI: %s\\n' \"$" + variable + "\" >&2",
    "  exit 1",
    "fi",
    'exec node "$' + variable + '" check --staged' + flags,
    "",
  ].join("\n");
}

function inspectManagedHook(raw) {
  // Recognize two complete built-in forms as inert data, not arbitrary shell
  // syntax. A matching marker, command, or comment by itself does not prove ownership.
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw)) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  if (text !== normalized && text !== normalized.replace(/\n/g, "\r\n")) return null;
  const lines = normalized.split("\n");
  const brand = lines[1] === "# pi-charset-managed-hook" ? "pi-charset" : "enpin";
  const variable = brand === "enpin" ? "enpin_cli" : "pi_charset_cli";
  const offlineCommand = 'exec node "$' + variable + '" check --staged';
  const fallback = "  npx --no-install " + brand + " check --staged";
  const validPath = (s) => /^(?:\/|[A-Za-z]:\/)/.test(s) && s.endsWith("/" + brand + "-cli.mjs") &&
    !/[\x00-\x1f\x7f]/.test(s);
  if (lines.length === 11 && lines[3].startsWith(variable + "='") && lines[3].endsWith("'") &&
      lines[9].startsWith(offlineCommand)) {
    const literal = lines[3].slice(variable.length + 1);
    const cli = literal.slice(1, -1).split("'\\''").join("'");
    const version = lines[5].match(/Local (?:enpin|pi-charset) v([A-Za-z0-9.+-]{1,128}) CLI is missing/)?.[1];
    const flags = lines[9].slice(offlineCommand.length);
    if (validPath(cli) && version && HOOK_FLAGS.test(flags) &&
        renderOfflineHook(cli, version, flags, brand) === normalized) return { brand, flags, cli };
  }
  if (lines.length === 9 && lines[3].startsWith('if [ -f "') && lines[3].endsWith('" ]; then') &&
      lines[6].startsWith(fallback)) {
    const cli = lines[3].slice('if [ -f "'.length, -'" ]; then'.length);
    const flags = lines[6].slice(fallback.length);
    // Earlier generated hooks put this field in double quotes. Only infer
    // policy when the recorded path could not have expanded at execution time.
    if (!validPath(cli) || /["$\x60\\]/.test(cli) || !HOOK_FLAGS.test(flags)) return null;
    const legacy = [
      "#!/bin/sh", `# ${brand}-managed-hook`, "set -e", 'if [ -f "' + cli + '" ]; then',
      '  node "' + cli + '" check --staged' + flags,
      "else", fallback + flags, "fi", "",
    ].join("\n");
    if (legacy === normalized) return { brand, flags, cli };
  }
  return null;
}

function installedHookFlags(raw) {
  return inspectManagedHook(raw)?.flags ?? null;
}

function readManagedHook(hookFile, existing) {
  if (!existing?.isFile() || existing.size > 64 * 1024) return null;
  try {
    return inspectManagedHook(fs.readFileSync(hookFile));
  } catch {
    return null;
  }
}

function isReadableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function runInstallHook(args) {
  const cwd = process.cwd();
  let strictEol = false;
  let force = false;
  let preferLegacy = false;
  let encoding = "";
  let eol = "";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: enpin install-hook [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--force]");
      process.exit(0);
    } else if (a === "--strict-eol") strictEol = true;
    else if (a === "--force") force = true;
    else if (a === "--prefer-legacy") preferLegacy = true;
    else if (a === "--encoding") {
      encoding = requireVal(args, a, i).replace(/[^A-Za-z0-9._-]/g, "");
      i++;
    } else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      eol = v;
    } else {
      failArg(`Unknown option for install-hook: ${a}`);
    }
  }

  let resolvedHooks;
  try {
    resolvedHooks = resolveEffectiveHooksDir(cwd);
  } catch {
    console.error("[enpin install-hook] Not inside a Git repository.");
    process.exit(1);
  }
  const { hooksDir, customHooksPath } = resolvedHooks;
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, "pre-commit");
  const absoluteCli = path.join(HERE, "enpin-cli.mjs");
  const cliPosix = process.platform === "win32" ? absoluteCli.replace(/\\/g, "/") : absoluteCli;
  const extraParts = [
    encoding ? `--encoding ${encoding}` : "",
    eol ? `--eol ${eol}` : "",
    preferLegacy ? "--prefer-legacy" : "",
    strictEol ? "--strict-eol" : "",
  ].filter(Boolean);
  const extraFlags = extraParts.length ? " " + extraParts.join(" ") : "";
  const existing = fs.lstatSync(hookPath, { throwIfNoEntry: false });
  if (existing && !force) {
    let installedFlags = null;
    if (existing.isFile() && existing.size <= 64 * 1024) {
      try { installedFlags = installedHookFlags(fs.readFileSync(hookPath)); } catch { installedFlags = null; }
    }
    if (installedFlags === null) {
      console.error(
        "[enpin install-hook] Refused to overwrite existing custom or unrecognized hook: " + hookPath + "\n" +
          (customHooksPath ? "(Active core.hooksPath=" + customHooksPath + ")\n" : "") +
          "Add the local check manually: node " + quoteHookWord(cliPosix) + " check --staged" + extraFlags + "\n" +
          "Or re-run with --force to replace the hook after reviewing it.",
      );
      process.exit(1);
    }
    if (installedFlags !== extraFlags) {
      console.error(
        "[enpin install-hook] Existing managed hook policy differs; hook left unchanged: " + hookPath + "\n" +
        "To refresh without changing policy, re-run: enpin install-hook" + installedFlags + "\n" +
        "After reviewing both policies, use --force if you intend to replace the installed policy.",
      );
      process.exit(1);
    }
  }

  const script = renderOfflineHook(cliPosix, readPackageVersion(), extraFlags);
  fs.writeFileSync(hookPath, script, { encoding: "utf8", mode: 0o755 });
  try { fs.chmodSync(hookPath, 0o755); } catch { /* Windows NTFS ignores POSIX mode bits */ }
  const viaNote = customHooksPath ? ` (active via core.hooksPath=${customHooksPath})` : "";
  console.log(`[enpin install-hook] Installed pre-commit encoding gate at ${hookPath}${viaNote}${extraFlags ? ` [${extraFlags.trim()}]` : ""}.`);
  process.exit(0);
}

function runMcpConfig(args) {
  let client = "generic";
  let useLocal = false;
  let versionPin = `enpin@${readPackageVersion()}`;
  const serverFlags = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: enpin mcp-config [--client codex|antigravity|claude|cursor|windsurf|generic] [options]",
          "Options:",
          "  --client <name>      Target MCP client (codex, antigravity, claude, cursor, windsurf, generic)",
          "  --local              Emit direct `node <path>/enpin-mcp.mjs` config (zero npx latency, Windows-safe)",
          "  --cwd <dir>          Pin workspace root passed to enpin-mcp",
          "  --encoding <enc>     Pass default --encoding to enpin-mcp",
          "  --eol <CRLF|LF>      Pass default --eol to enpin-mcp",
          "  --prefer-legacy      Pass --prefer-legacy (use only for legacy-first repos; check mixed UTF-8 files)",
          "  --hashlines          Pass --hashlines",
          "  --auto-commit        Pass --auto-commit",
        ].join("\n"),
      );
      process.exit(0);
    } else if (a === "--client") { client = requireVal(args, a, i).toLowerCase(); i++; }
    else if (a === "--local") useLocal = true;
    else if (a === "--cwd") { serverFlags.push("--cwd", path.resolve(requireVal(args, a, i))); i++; }
    else if (a === "--encoding") { serverFlags.push("--encoding", requireVal(args, a, i)); i++; }
    else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      serverFlags.push("--eol", v);
    } else if (a === "--prefer-legacy" || a === "--hashlines" || a === "--auto-commit") serverFlags.push(a);
    else if (!a.startsWith("-")) client = a.toLowerCase();
    else failArg(`Unknown option for mcp-config: ${a}`);
  }

  const normalizedClient = client === "cursor" || client === "windsurf" ? "antigravity" : client;
  const mcpBinPosix = path.join(HERE, "enpin-mcp.mjs").replace(/\\/g, "/");
  const command = useLocal ? "node" : "npx";
  const fullArgs = useLocal ? [mcpBinPosix, ...serverFlags] : ["-y", "-p", versionPin, "enpin-mcp", ...serverFlags];
  const cliLine = `${command} ${fullArgs.join(" ")}`;

  const blocks = [];
  if (normalizedClient === "codex" || normalizedClient === "generic") {
    blocks.push([
      "# Codex — one-command CLI install (no .enpin.json needed):",
      `codex mcp add enpin -- ${cliLine}`,
      "",
      "# Or ~/.codex/config.toml:",
      "[mcp_servers.enpin]",
      `command = ${JSON.stringify(command)}`,
      `args = ${JSON.stringify(fullArgs)}`,
      '# Optional (inherit host policy by default): default_tools_approval_mode = "approve"',
      ...(useLocal ? [] : [`# Direct local node alternative: command = "node", args = ${JSON.stringify([mcpBinPosix, ...serverFlags])}`]),
    ].join("\n"));
  }
  if (normalizedClient === "antigravity" || normalizedClient === "generic") {
    blocks.push([
      "// Antigravity / Cursor / Windsurf (no .enpin.json needed in repo):",
      JSON.stringify(
        {
          mcpServers: {
            "enpin": {
              command,
              args: fullArgs,
            },
          },
        },
        null,
        2,
      ),
    ].join("\n"));
  }
  if (normalizedClient === "claude" || normalizedClient === "generic") {
    blocks.push([
      "# Claude Code CLI (no .enpin.json needed):",
      `claude mcp add enpin -- ${cliLine}`,
      '# Optional read-only permission allowlist (.claude/settings.json): "permissions": { "allow": ["mcp__enpin__read", "mcp__enpin__grep", "mcp__enpin__check"] }',
      "# All 7 Enpin MCP tools (never confuse with host built-in Read/Edit/Write/Grep): mcp__enpin__read, mcp__enpin__write, mcp__enpin__edit, mcp__enpin__grep, mcp__enpin__patch, mcp__enpin__check, mcp__enpin__fix",
    ].join("\n"));
  }
  if (blocks.length === 0) {
    failArg(`Unknown client "${client}". Use codex | antigravity | cursor | windsurf | claude | generic.`);
  }
  console.log(blocks.join("\n\n"));
  process.exit(0);
}

async function runSetupCmd(args, core) {
  let dryRun = false;
  let uninstall = false;
  let rollback = false;
  let rules = true;
  let jsonOut = false;
  let preferLegacy = false;
  let hashlines = false;
  let autoCommit = false;
  let encoding;
  let eol;
  let clients;
  const ALLOWED_CLIENTS = new Set(["pi", "codex", "agy", "antigravity", "claude", "cursor"]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: enpin setup [options]",
          "Idempotently register permanent absolute node + enpin-mcp entrypoints and managed routing rules across detected clients (Codex, Antigravity, Claude, Cursor).",
          "Options:",
          "  --clients <list>     Comma-separated clients (codex,agy,claude,cursor,pi)",
          "  --dry-run            Preview planned changes without writing any files",
          "  --no-rules           Skip installing/updating managed host routing rules (AGENTS.md/CLAUDE.md/GEMINI.md)",
          "  --uninstall          Remove ONLY enpin entries & managed rules (preserves third-party MCPs & user rules)",
          "  --rollback           Restore prior enpin config & rule snapshots from local backup",
          "  --encoding <enc>     Optional default encoding flag for registered MCP servers",
          "  --eol <CRLF|LF>      Optional default new-file EOL flag",
          "  --prefer-legacy      Pass --prefer-legacy to registered MCP servers",
          "  --hashlines          Pass --hashlines to registered MCP servers",
          "  --auto-commit        Pass --auto-commit to registered MCP servers",
          "  --json               Emit machine-readable JSON summary",
        ].join("\n"),
      );
      process.exit(0);
    } else if (a === "--dry-run") dryRun = true;
    else if (a === "--no-rules") rules = false;
    else if (a === "--uninstall") uninstall = true;
    else if (a === "--rollback") rollback = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--prefer-legacy") preferLegacy = true;
    else if (a === "--hashlines") hashlines = true;
    else if (a === "--auto-commit") autoCommit = true;
    else if (a === "--encoding") { encoding = requireVal(args, a, i); i++; }
    else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      eol = v;
    } else if (a === "--clients") {
      const raw = requireVal(args, a, i).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      i++;
      for (const c of raw) {
        if (!ALLOWED_CLIENTS.has(c)) failArg(`Unknown client "${c}". Use pi, codex, agy, claude, or cursor.`);
      }
      clients = [...new Set(raw.map((c) => (c === "antigravity" ? "agy" : c)))];
    } else {
      failArg(`Unknown option for setup: ${a}`);
    }
  }

  const mcpEntryPath = path.join(HERE, "enpin-mcp.mjs");
  const nativeBinPath = core.resolveNativeMcpBinary(ROOT);
  const out = core.runSetup({
    clients,
    dryRun,
    uninstall,
    rollback,
    rules,
    encoding,
    eol,
    preferLegacy,
    hashlines,
    autoCommit,
    mcpEntryPath,
    nativeBinPath,
  });

  if (jsonOut) {
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }

  console.log(`enpin setup (v${core.PLUGIN_VERSION}, Node ${out.node.current})`);
  if (out.results.length === 0) {
    console.log("  No supported MCP client config directories auto-detected.");
    console.log("  Pass --clients codex,agy,claude,cursor to register explicitly.");
  } else {
    for (const r of out.results) {
      console.log(`  ${r.label.padEnd(18)} ${r.status.padEnd(19)} (${r.action}) — ${r.detail}`);
    }
  }
  if (Array.isArray(out.ruleResults) && out.ruleResults.length > 0) {
    for (const rr of out.ruleResults) {
      console.log(`  ${`Rules (${rr.client})`.padEnd(18)} ${rr.action.padEnd(19)} — ${rr.detail}`);
    }
  }
  if (out.smoke) {
    console.log(`  ${"Package smoke".padEnd(18)} ${out.smoke.ok ? "verified" : "FAILED"} — ${out.smoke.detail}`);
  }
  console.log(`  ${"Live host".padEnd(18)} not checked; registration and package smoke do not prove host execution`);
  console.log(`  ${"Protection".padEnd(18)} MCP + managed host routing rules; hard enforcement requires host hooks or pre-commit gate`);
  console.log(`  ${"Diagnostics".padEnd(18)} local only; no upload`);
  process.exit(out.ok ? 0 : 1);
}

function detectProjectMcpShadowing(workspaceDir) {
  const roots = [path.resolve(workspaceDir)];
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    if (top) {
      const absTop = path.resolve(top);
      // Git and the caller may spell one Windows directory as long and 8.3 paths.
      const key = (dir) => {
        const real = fs.realpathSync.native(dir);
        return process.platform === "win32" ? real.toLowerCase() : real;
      };
      if (key(roots[0]) !== key(absTop)) roots.push(absTop);
    }
  } catch { /* not a git repo */ }

  const candidates = [];
  for (const root of roots) {
    candidates.push(
      { client: "agy", path: path.join(root, ".agents", "mcp_config.json") },
      { client: "agy", path: path.join(root, ".agents", "config", "mcp_config.json") },
    );
  }

  const findings = [];
  for (const c of candidates) {
    if (!fs.existsSync(c.path)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(c.path, "utf8"));
      const servers = parsed && typeof parsed === "object" ? parsed.mcpServers : null;
      const names = ["enpin", "pi-charset"].filter(
        (name) => servers && typeof servers === "object" && !Array.isArray(servers) && Object.hasOwn(servers, name),
      );
      if (names.length) {
        findings.push({
          client: c.client,
          path: c.path,
          shadowsGlobal: true,
          detail: `Defines ${names.map((name) => `mcpServers["${name}"]`).join(" and ")}, which may shadow user-level AGY mcp_config.json.`,
        });
      }
    } catch (e) {
      findings.push({
        client: c.client,
        path: c.path,
        shadowsGlobal: false,
        parseError: e instanceof Error ? e.message : String(e),
        detail: "Project .agents MCP config exists but could not be parsed as JSON.",
      });
    }
  }
  return findings;
}

function buildHookConfigTemplate(client) {
  const c = (client || "").toLowerCase();
  if (c === "codex") {
    return {
      client: "codex",
      readOnlyReference: true,
      targetFile: ".codex/hooks.json (or ~/.codex/hooks.json)",
      officialBoundaries: [
        "Codex hooks only run in trusted projects; enpin never alters Codex trust state or overwrites user hooks.",
        "Enpin MCP exposes read, write, edit, grep, patch (corresponding to apply_patch), check, fix; route source operations to Enpin MCP tools rather than host built-in apply_patch or shell commands.",
        "External Node hook commands incur ~80ms+ process startup; keep hooks scoped to write/commit boundaries rather than every read.",
        "Pair with `enpin install-hook` so Git pre-commit enforces fail-closed encoding/EOL checks on staged blobs.",
      ],
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "enpin check --staged --json",
                },
              ],
            },
          ],
        },
      },
    };
  }
  if (c === "claude") {
    return {
      client: "claude",
      readOnlyReference: true,
      targetFile: ".claude/settings.json (or ~/.claude/settings.json)",
      officialBoundaries: [
        "Claude Code PreToolUse hooks exit 2 (or return permissionDecision: 'deny') to block native Edit/Write/MultiEdit calls; confirm failure-mode flags (`onFailure`) against your installed Claude Code version.",
        "Claude Code exposes Enpin MCP short names as mcp__enpin__read, mcp__enpin__write, mcp__enpin__edit, mcp__enpin__grep, mcp__enpin__patch (formerly apply_patch), mcp__enpin__check, mcp__enpin__fix; migrate legacy mcp__enpin__enpin_* / mcp__charset__* permission rules and do not confuse with built-in Read/Edit/Write/Grep.",
        "This starter guard checks full-file bytes for invalid UTF-8, UTF-8/UTF-16 BOM, or CRLF; pure-ASCII files in legacy repos still rely on MCP tools and `enpin install-hook`.",
        "External Node hook commands incur ~80ms+ process startup; never forge expectedVersion by reading live disk inside a hook.",
      ],
      permissionAllowExample: {
        permissions: {
          allow: [
            "mcp__enpin__read",
            "mcp__enpin__grep",
            "mcp__enpin__check",
          ],
        },
      },
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "Write|Edit|MultiEdit",
              hooks: [
                {
                  type: "command",
                  command:
                    'node -e "const fs=require(\'fs\');const d=JSON.parse(fs.readFileSync(0,\'utf8\'));const p=d.tool_input?.file_path||d.tool_input?.path;if(p&&fs.existsSync(p)){const b=fs.readFileSync(p);const hasBom=(b.length>=3&&b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)||(b.length>=2&&((b[0]===0xff&&b[1]===0xfe)||(b[0]===0xfe&&b[1]===0xff)));const hasCrlf=b.includes(0x0d);const badUtf8=b.some(x=>x>0x7f)&&Buffer.from(b.toString(\'utf8\'),\'utf8\').compare(b)!==0;if(hasBom||hasCrlf||badUtf8){console.error(\'[enpin] Non-UTF-8/BOM/CRLF file detected; use enpin MCP tools (read / edit / write, e.g. mcp__enpin__read / mcp__enpin__edit / mcp__enpin__write).\');process.exit(2);}}"',
                },
              ],
            },
          ],
        },
      },
    };
  }
  if (c === "agy" || c === "antigravity") {
    return {
      client: "agy",
      readOnlyReference: true,
      targetFile: ".agents/hooks.json (project) or ~/.gemini/antigravity/settings.json (user)",
      officialBoundaries: [
        "Project-level .agents/mcp_config.json or .agents/config/mcp_config.json shallowly overrides user-level mcpServers['enpin']; run `enpin doctor` to detect shadowing.",
        "This starter guard checks full-file bytes for invalid UTF-8, UTF-8/UTF-16 BOM, or CRLF; pure-ASCII files in legacy repos still rely on MCP tools and `enpin install-hook`.",
        "Antigravity command hooks spawn an external process per trigger (~80ms+ for Node); keep hooks focused on non-UTF-8 write guards or commit gates.",
        "Only 3 core MCP tools (read, edit, grep) set antigravity/alwaysLoad: true; all 7 tools (read, write, edit, grep, patch, check, fix) remain stably discoverable (never confuse with host built-in file tools).",
      ],
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "write_to_file|replace_file_content|multi_replace_file_content",
              hooks: [
                {
                  type: "command",
                  command:
                    'node -e "const fs=require(\'fs\');const d=JSON.parse(fs.readFileSync(0,\'utf8\'));const p=d.tool_input?.TargetFile||d.tool_input?.path;if(p&&fs.existsSync(p)){const b=fs.readFileSync(p);const hasBom=(b.length>=3&&b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)||(b.length>=2&&((b[0]===0xff&&b[1]===0xfe)||(b[0]===0xfe&&b[1]===0xff)));const hasCrlf=b.includes(0x0d);const badUtf8=b.some(x=>x>0x7f)&&Buffer.from(b.toString(\'utf8\'),\'utf8\').compare(b)!==0;if(hasBom||hasCrlf||badUtf8){console.error(\'[enpin] Non-UTF-8/BOM/CRLF file detected; use enpin MCP tools (read / edit / write, e.g. mcp__enpin__read / mcp__enpin__edit / mcp__enpin__write).\');process.exit(2);}}"',
                },
              ],
            },
          ],
        },
      },
    };
  }
  return null;
}

function runHookConfig(args) {
  let client = "";
  let jsonOut = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: enpin hook-config --client <codex|claude|agy> [--json]");
      process.exit(0);
    } else if (a === "--client") {
      client = requireVal(args, a, i);
      i++;
    } else if (a === "--json") jsonOut = true;
    else failArg(`Unknown option for hook-config: ${a}`);
  }
  if (!client) failArg("Missing required --client <codex|claude|agy>.");
  const tpl = buildHookConfigTemplate(client);
  if (!tpl) failArg(`Unsupported --client "${client}". Expected codex, claude, or agy.`);
  if (jsonOut) {
    console.log(JSON.stringify(tpl, null, 2));
    process.exit(0);
  }
  console.log([
    `# enpin read-only host hook reference (${tpl.client})`,
    `# Target file: ${tpl.targetFile}`,
    `# NOTE: This command does NOT modify any host config file.`,
    ...tpl.officialBoundaries.map((b) => `# - ${b}`),
    "",
    JSON.stringify(tpl.snippet, null, 2),
    ...(tpl.permissionAllowExample
      ? [
          "",
          "# Optional read-only permission allowlist (merge into .claude/settings.json):",
          ...JSON.stringify(tpl.permissionAllowExample, null, 2)
            .split("\n")
            .map((line) => `# ${line}`),
        ]
      : []),
  ].join("\n"));
  process.exit(0);
}

async function runDoctor(args, core) {
  let jsonOut = false;
  let fix = false;
  let targetArg = ".";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: enpin doctor [dir] [--json] [--fix]");
      process.exit(0);
    } else if (a === "--json") jsonOut = true;
    else if (a === "--fix") fix = true;
    else if (!a.startsWith("-")) targetArg = a;
    else failArg(`Unknown option for doctor: ${a}`);
  }

  const targetDir = path.resolve(process.cwd(), targetArg);
  const nodeReq = core.checkNodeRequirement();
  const mcpEntryPath = path.join(HERE, "enpin-mcp.mjs");
  const nativeBinPath = core.resolveNativeMcpBinary(ROOT);
  let repaired = [];
  if (fix) {
    repaired = core.repairDegradedRegistrations({ mcpEntryPath, nativeBinPath });
  }
  const found = await core.findNearestConfig(targetDir);
  const rg = await core.findRgAsync();
  const hints = core.detectProjectHints(found?.configDir ?? targetDir);
  const clients = core.inspectClients();
  const hostRules = core.inspectHostRules({ clients });
  const smoke = nativeBinPath ? core.verifyMcpSmoke(nativeBinPath, null) : core.verifyMcpSmoke(process.execPath, mcpEntryPath);
  const recorder = core.getIncidentRecorder("generic");
  if (!smoke.ok && smoke.failureStage) {
    // Only a package probe failed; no registered host was started. Persist only the stage enum.
    const stage = smoke.failureStage;
    recorder.record({
      code: "PACKAGE_PROBE_FAILED",
      operation: "package_probe",
      phase: stage === "launch" ? "startup" : stage === "byte_oracle" || stage === "probe_io" ? "verify" : "transport",
      outcome: "not_applied",
      packageProbeStage: stage,
    });
  }
  const incidents = await recorder.list();

  let gitHook = { inGitRepo: false, hooksDir: null, customHooksPath: null, preCommitState: "not_applicable" };
  let resolvedHooks = null;
  try {
    resolvedHooks = resolveEffectiveHooksDir(targetDir);
  } catch { /* not a git repo */ }
  if (resolvedHooks) {
    const { hooksDir, customHooksPath } = resolvedHooks;
    const hookFile = path.join(hooksDir, "pre-commit");
    const existing = fs.lstatSync(hookFile, { throwIfNoEntry: false });
    const managed = readManagedHook(hookFile, existing);
    const preCommitState = !existing ? "not_installed" : !managed ? "custom_hook"
      : managed.brand === "pi-charset" ? "legacy_managed"
      : !isReadableFile(managed.cli) ? "missing_managed_cli" : "enforced_managed";
    const refreshCommand = managed && preCommitState !== "enforced_managed" ? "enpin install-hook" + managed.flags : undefined;
    gitHook = { inGitRepo: true, hooksDir, customHooksPath, preCommitState, refreshCommand };
  }

  const projectShadowing = detectProjectMcpShadowing(targetDir);
  const registeredClients = clients.filter((c) => c.status === "registered").map((c) => c.id);
  const applicableRules = hostRules.filter((r) => r.status !== "not_applicable" && r.status !== "native");
  const missingRuleClients = [...new Set(applicableRules.filter((r) => r.status !== "installed").map((r) => r.client))];
  const hostRulesInstalled = applicableRules.length > 0 ? missingRuleClients.length === 0 : hostRules.some((r) => r.status === "native");
  const protectionLayers = {
    mcpRegistered: registeredClients.length > 0,
    mcpRegisteredClients: registeredClients,
    mcpHandshakeVerified: smoke.ok, // Backward-compatible alias for the standalone package probe.
    mcpPackageSmokePassed: smoke.ok,
    liveHostVerification: "not_checked",
    hostRulesInstalled,
    hostRulesMissingClients: missingRuleClients,
    gitPreCommitEnforced: gitHook.preCommitState === "enforced_managed",
    nativeToolGuard: "not_enforced_by_mcp",
    nativeToolGuardNote:
      "MCP registration and host routing rules guide agents to enpin. The standalone package smoke does not verify host execution. MCP does not hard-intercept host native tools; use host hooks (`enpin hook-config --client <codex|claude|agy>`) and/or `enpin install-hook`.",
  };

  const payload = {
    version: core.PLUGIN_VERSION,
    node: nodeReq.current,
    nodeSupported: nodeReq.ok,
    runtimeMode: core.runtimeMode,
    mcpEngine: nativeBinPath ? "rust-native" : "node",
    nativeBinary: nativeBinPath,
    workspace: targetDir,
    config: found ? (found.configPath ?? path.join(found.configDir, CONFIG_NAME)) : null,
    ripgrep: rg,
    gitHook,
    projectHints: hints,
    projectShadowing,
    hostRules,
    mcpSmoke: smoke,
    mcpPackageSmokePassed: smoke.ok,
    liveHostVerification: "not_checked",
    clients,
    repaired,
    diagnostics: {
      enabled: recorder.enabled,
      stateRoot: recorder.root,
      incidentCount: incidents.length,
      networkUpload: false,
    },
    protectionLayers,
    protectionSummary:
      gitHook.preCommitState === "enforced_managed"
        ? (hostRulesInstalled
            ? "MCP registered + host routing rules installed + Git pre-commit staged-blob gate active"
            : `MCP registered + Git pre-commit active, but host routing rules missing for [${missingRuleClients.join(", ")}] (run \`enpin setup\`)`)
        : (hostRulesInstalled
            ? "MCP + host routing rules installed (native host tools still require host hooks or `enpin install-hook`)"
            : `MCP only — host routing rules missing for [${missingRuleClients.join(", ")}] (run \`enpin setup\` so Codex/Claude/AGY route file ops to enpin)`),
  };

  if (jsonOut) {
    console.log(JSON.stringify(payload, null, 2));
    process.exit(nodeReq.ok && smoke.ok ? 0 : 1);
  }

  console.log(
    [
      `enpin v${payload.version} (Node ${payload.node} [${payload.nodeSupported ? "OK" : `requires ${nodeReq.required}`}], runtime=${payload.runtimeMode})`,
      `Workspace:   ${payload.workspace}`,
      `Config:      ${payload.config ?? "zero-config adaptive mode"}`,
      `ripgrep:     ${payload.ripgrep ?? "NOT FOUND (grep will fail or fall back)"}`,
      `Package MCP smoke: ${smoke.ok ? `OK — ${smoke.detail}` : `FAILED — ${smoke.detail}`}`,
      `Git hook:    ${gitHook.inGitRepo ? `${gitHook.hooksDir}${gitHook.customHooksPath ? ` (core.hooksPath=${gitHook.customHooksPath})` : ""} [${gitHook.preCommitState}]` : "not a git repository"}`,
      ...(gitHook.refreshCommand ? [`Refresh hook: ${gitHook.refreshCommand}`] : []),
      ...(projectShadowing.length
        ? [
            `Shadowing:   WARNING — ${projectShadowing.length} project .agents MCP config(s) detected:`,
            ...projectShadowing.map((s) => `  - [${s.client}] ${s.path} — ${s.detail}`),
          ]
        : []),
      `Clients (configuration only; live host not checked):`,
      ...payload.clients.map((c) => `  - ${c.label.padEnd(16)} ${c.status.padEnd(19)} ${c.detail}`),
      ...(hostRules.length
        ? [
            `Host rules:`,
            ...hostRules.map((r) => `  - ${r.client.padEnd(16)} ${r.status.padEnd(19)} ${r.path} (${r.detail})`),
          ]
        : []),
      ...(repaired.length ? [`Repaired:`, ...repaired.map((r) => `  - ${r.label}: ${r.action} (${r.detail})`)] : []),
      `Diagnostics: ${payload.diagnostics.enabled ? `local only (${payload.diagnostics.incidentCount} record(s) at ${payload.diagnostics.stateRoot})` : "disabled"}`,
      `Layers:      mcpRegistered=${protectionLayers.mcpRegistered} | mcpPackageSmoke=${protectionLayers.mcpPackageSmokePassed} | liveHost=${protectionLayers.liveHostVerification} | hostRules=${protectionLayers.hostRulesInstalled} | gitPreCommit=${protectionLayers.gitPreCommitEnforced} | nativeToolGuard=${protectionLayers.nativeToolGuard}`,
      `Protection:  ${payload.protectionSummary}`,
      `Hints:       ${hints.length ? hints.map((h) => `${h.source}(${h.detail})`).join("; ") : "none"}`,
    ].join("\n"),
  );
  process.exit(nodeReq.ok && smoke.ok ? 0 : 1);
}

async function runFeedbackCmd(args, core) {
  const [sub = "help", arg] = args;
  const recorder = core.getIncidentRecorder("generic");
  if (sub === "list") {
    console.log(JSON.stringify(await recorder.list(), null, 2));
    process.exit(0);
  }
  if (sub === "preview" || sub === "issue-url") {
    if (!/^[a-f0-9]{32}$/.test(arg ?? "")) {
      failArg(`Usage: enpin feedback ${sub} <32-hex-fingerprint>`);
    }
    const item = (await recorder.list()).find((x) => x.report.fingerprint === arg);
    if (!item) {
      console.error(`[enpin feedback] No matching local diagnostic for fingerprint ${arg}.`);
      process.exit(1);
    }
    if (sub === "preview") {
      const draft = core.issueDraft(item.report);
      console.log(`# ${draft.title}\n\n${draft.body}`);
    } else {
      console.log(core.buildIssueUrl(item.report));
    }
    process.exit(0);
  }
  if (sub === "prune") {
    await recorder.prune();
    console.log("[enpin feedback] Expired diagnostic records pruned (local only).");
    process.exit(0);
  }
  if (sub === "clear") {
    const n = await recorder.clear();
    console.log(`[enpin feedback] Cleared ${n} local diagnostic record(s).`);
    process.exit(0);
  }
  console.log(
    [
      "Usage: enpin feedback <list | preview <fingerprint> | issue-url <fingerprint> | prune | clear>",
      "Local only — never sends network requests, opens browsers, or includes source code/paths/secrets.",
    ].join("\n"),
  );
  process.exit(sub === "help" || sub === "--help" || sub === "-h" ? 0 : 2);
}

const MAX_PARENT_HINT_DEPTH = 3;

function isTempBoundaryDir(dir) {
  const a = path.resolve(dir);
  const b = path.resolve(os.tmpdir());
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Match zero-config inference in src/config.ts: walk up to 3 parents, stopping at .git root or tmpdir. */
function detectProjectHintsWithParents(startDir, detectProjectHints) {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= MAX_PARENT_HINT_DEPTH; depth++) {
    if (depth > 0 && isTempBoundaryDir(cur)) break;
    const hints = detectProjectHints(cur);
    if (hints.length > 0) {
      return hints.map((h) => ({ ...h, sourcePath: path.join(cur, h.source), depth }));
    }
    if (fs.existsSync(path.join(cur, ".git"))) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return [];
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log([
    `enpin v${readPackageVersion()} — encoding governance, one-command setup, pre-commit hook, doctor & local diagnostics`,
    "Usage:",
    "  enpin setup [--clients codex,agy,claude,cursor] [--no-rules] [--dry-run] [--uninstall] [--rollback] [--json]",
    "  enpin doctor [dir] [--json] [--fix]",
    "  enpin check [--staged | --diff <ref> | <paths...>] [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--json]",
    "  enpin install-hook [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--force]",
    "  enpin hook-config --client <codex|claude|agy> [--json]",
    "  enpin mcp-config [--client codex|antigravity|cursor|windsurf|claude|generic] [--local] [--cwd <dir>] [...]",
    "  enpin feedback <list | preview <fp> | issue-url <fp> | prune | clear>",
    "  enpin explain <file>",
    "  enpin scan [dir] [--init [--force]] [--dry-run] [--damaged] [--list-unknown]",
    "  enpin hints [dir]",
    "  enpin --version",
  ].join("\n"));
  process.exit(0);
}
if (cmd === "--version" || cmd === "-v") {
  console.log(readPackageVersion());
  process.exit(0);
}

if (cmd === "install-hook") runInstallHook(rest);
else if (cmd === "hook-config") runHookConfig(rest);
else if (cmd === "mcp-config") runMcpConfig(rest);
else if (cmd === "scan") {
  try {
    execFileSync(process.execPath, [SCANNER, ...rest], { stdio: "inherit" });
  } catch (e) {
    process.exit(e.status ?? 1);
  }
} else if (cmd === "setup") {
  const core = await loadCore();
  await runSetupCmd(rest, core);
} else if (cmd === "check") {
  const core = await loadCore();
  await runCheck(rest, core);
} else if (cmd === "doctor") {
  const core = await loadCore();
  await runDoctor(rest, core);
} else if (cmd === "feedback") {
  const core = await loadCore();
  await runFeedbackCmd(rest, core);
} else if (cmd === "explain") {
  if (rest.includes("--help") || rest.includes("-h") || rest.length === 0) {
    console.log("Usage: enpin explain <file>");
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const core = await loadCore();
  const target = path.resolve(process.cwd(), rest[0]);
  const res = await core.explainFileEncoding(target, process.cwd());
  console.log(res.text);
  process.exit(res.ok ? 0 : 1);
} else if (cmd === "hints") {
  const core = await loadCore();
  const hints = detectProjectHintsWithParents(path.resolve(process.cwd(), rest[0] || "."), core.detectProjectHints);
  console.log(
    hints.length
      ? hints.map((h) => `${h.depth > 0 ? h.sourcePath : h.source}: ${h.detail}`).join("\n")
      : "No .editorconfig / .gitattributes / pom.xml / CMakeLists.txt encoding hints found.",
  );
} else {
  failArg(`Unknown subcommand "${cmd}". Run "enpin --help".`);
}
