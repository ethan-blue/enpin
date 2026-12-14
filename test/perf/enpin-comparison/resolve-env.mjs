// Portable environment discovery for Windows two-machine execution.
// Locates the installed Pi SDK (@earendil-works/pi-coding-agent), installed Enpin (variant B),
// candidate Enpin (variant C), and extracts each version's real host routing rules without modifying
// any global/user configuration or reading credentials.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_CANDIDATE = path.resolve(HERE, "../../..");

let cachedGlobalNpmRoot;

function getGlobalNpmRoot() {
  if (cachedGlobalNpmRoot !== undefined) return cachedGlobalNpmRoot;
  const candidates = [];

  if (process.platform === "win32" && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules"));
  }
  const nodeGlobal = path.join(path.dirname(process.execPath), "node_modules");
  candidates.push(nodeGlobal);

  try {
    const res = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    if (res.status === 0 && res.stdout.trim()) {
      candidates.unshift(res.stdout.trim());
    }
  } catch {
    // Fallback to well-known locations.
  }

  for (const dir of candidates) {
    if (dir && fs.existsSync(dir)) {
      cachedGlobalNpmRoot = dir;
      return dir;
    }
  }
  cachedGlobalNpmRoot = null;
  return null;
}

function probeCommandLocation(cmd) {
  const tool = process.platform === "win32" ? "where" : "which";
  try {
    const res = spawnSync(tool, [cmd], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function normalizePiSdkEntry(inputPath) {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) return null;
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return resolved;
  const distEntry = path.join(resolved, "dist", "index.js");
  if (fs.existsSync(distEntry)) return distEntry;
  const pkg = readJsonSafe(path.join(resolved, "package.json"));
  const mainRel = typeof pkg?.exports?.["."]?.import === "string"
    ? pkg.exports["."].import
    : typeof pkg?.main === "string"
      ? pkg.main
      : null;
  if (mainRel) {
    const candidate = path.resolve(resolved, mainRel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve and dynamically import @earendil-works/pi-coding-agent portably:
 * explicit --pi-sdk -> normal ESM resolution -> ancestor node_modules -> global npm root -> `where pi`.
 */
export async function loadPiSdk(explicitPath) {
  const tried = [];

  if (explicitPath) {
    const entry = normalizePiSdkEntry(explicitPath);
    if (!entry) {
      throw new Error(`--pi-sdk path does not contain a valid @earendil-works/pi-coding-agent entrypoint: ${explicitPath}`);
    }
    const mod = await import(pathToFileURL(entry).href);
    const pkgDir = findPackageRoot(path.dirname(entry), "@earendil-works/pi-coding-agent");
    const pkg = pkgDir ? readJsonSafe(path.join(pkgDir, "package.json")) : null;
    return { mod, entryPath: entry, version: pkg?.version ?? "unknown", source: "explicit" };
  }

  // 1. Standard ESM resolution (works when run inside the repo or any tree with node_modules).
  try {
    const mod = await import("@earendil-works/pi-coding-agent");
    const localPkg = path.join(REPO_ROOT_CANDIDATE, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
    const pkg = readJsonSafe(localPkg);
    return {
      mod,
      entryPath: "@earendil-works/pi-coding-agent",
      version: pkg?.version ?? mod.VERSION ?? "unknown",
      source: "local-esm",
    };
  } catch (err) {
    tried.push(`import("@earendil-works/pi-coding-agent"): ${err.message}`);
  }

  // 2. Global npm root.
  const globalRoot = getGlobalNpmRoot();
  if (globalRoot) {
    const globalPkgDir = path.join(globalRoot, "@earendil-works", "pi-coding-agent");
    const entry = normalizePiSdkEntry(globalPkgDir);
    if (entry) {
      const mod = await import(pathToFileURL(entry).href);
      const pkg = readJsonSafe(path.join(globalPkgDir, "package.json"));
      return { mod, entryPath: entry, version: pkg?.version ?? mod.VERSION ?? "unknown", source: "global-npm" };
    }
    tried.push(`global npm: ${globalPkgDir} (not found)`);
  }

  // 3. Probe `pi` executable location on PATH.
  for (const binPath of probeCommandLocation("pi")) {
    const binDir = path.dirname(binPath);
    const candidateDirs = [
      path.join(binDir, "node_modules", "@earendil-works", "pi-coding-agent"),
      path.resolve(binDir, "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent"),
    ];
    for (const dir of candidateDirs) {
      const entry = normalizePiSdkEntry(dir);
      if (entry) {
        const mod = await import(pathToFileURL(entry).href);
        const pkg = readJsonSafe(path.join(dir, "package.json"));
        return { mod, entryPath: entry, version: pkg?.version ?? mod.VERSION ?? "unknown", source: "path-probe" };
      }
    }
  }

  throw new Error(
    `Could not locate @earendil-works/pi-coding-agent. Pass --pi-sdk <path> or install @earendil-works/pi-coding-agent.\nTried:\n- ${tried.join("\n- ")}`,
  );
}

function findPackageRoot(startDir, expectedName = null) {
  let cursor = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = path.join(cursor, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = readJsonSafe(pkgPath);
      if (!expectedName || pkg?.name === expectedName) return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

/** Locate the globally installed Enpin package directory for Variant B. */
export function discoverInstalledEnpinRoot() {
  const globalRoot = getGlobalNpmRoot();
  if (globalRoot) {
    const dir = path.join(globalRoot, "enpin");
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  for (const binPath of probeCommandLocation("enpin-mcp")) {
    const binDir = path.dirname(binPath);
    const candidates = [
      path.join(binDir, "node_modules", "enpin"),
      path.resolve(binDir, "..", "lib", "node_modules", "enpin"),
      path.resolve(binDir, ".."),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, "package.json"))) {
        const pkg = readJsonSafe(path.join(c, "package.json"));
        if (pkg?.name === "enpin" || pkg?.name === "pi-charset") return c;
      }
    }
  }
  return null;
}

function resolveNativeBinaryInRoot(pkgRoot) {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(pkgRoot, "bin", `enpin-mcp-${process.platform}-${process.arch}${ext}`),
    path.join(pkgRoot, "rust", "target", "release", `enpin-mcp${ext}`),
  ];
  let best = null;
  let bestMtime = -1;
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && st.mtimeMs > bestMtime) {
        best = cand;
        bestMtime = st.mtimeMs;
      }
    } catch {
      // Absent.
    }
  }
  return best;
}

/** Extract HOST_RULES_BLOCK from source TypeScript if dist/setup/adapters.js is unavailable or stale. */
function extractHostRulesFromTsSource(tsPath) {
  if (!fs.existsSync(tsPath)) return null;
  const src = fs.readFileSync(tsPath, "utf8");
  const startMarker = /export const HOST_RULES_START\s*=\s*"([^"]+)"/.exec(src)?.[1] ?? "<!-- enpin:rules:start -->";
  const endMarker = /export const HOST_RULES_END\s*=\s*"([^"]+)"/.exec(src)?.[1] ?? "<!-- enpin:rules:end -->";
  const blockMatch = /export const HOST_RULES_BLOCK\s*=\s*\[([\s\S]*?)\]\.join\("\\n"\)/.exec(src);
  if (!blockMatch) return null;

  const lines = [];
  const rawBody = blockMatch[1];
  const tokenRe = /\b(HOST_RULES_START|HOST_RULES_END)\b|"((?:\\.|[^"\\])*)"/g;
  for (const m of rawBody.matchAll(tokenRe)) {
    if (m[1] === "HOST_RULES_START") lines.push(startMarker);
    else if (m[1] === "HOST_RULES_END") lines.push(endMarker);
    else if (m[2] !== undefined) {
      lines.push(JSON.parse(`"${m[2]}"`));
    }
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

function stripFrontmatter(md) {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

/**
 * Load an Enpin package's own rules according to rulesMode:
 * - "host-rules" (default): HOST_RULES_BLOCK from dist/setup/adapters.js (or src/setup/adapters.ts)
 * - "skill": skills/enpin-rules/SKILL.md
 * - "both": host-rules + skill
 * - "none": empty
 */
export async function loadVersionRules(pkgRoot, { rulesMode = "host-rules", rulesFile = null } = {}) {
  if (rulesFile) {
    const abs = path.resolve(rulesFile);
    if (!fs.existsSync(abs)) {
      throw new Error(`Custom rules file not found: ${abs}`);
    }
    const text = fs.readFileSync(abs, "utf8").trim();
    return {
      text,
      source: abs,
      bytes: Buffer.byteLength(text, "utf8"),
      warnings: [],
    };
  }

  if (rulesMode === "none" || !pkgRoot) {
    return { text: "", source: "none", bytes: 0, warnings: [] };
  }

  const warnings = [];
  let hostRules = null;
  let hostRulesSource = null;

  if (rulesMode === "host-rules" || rulesMode === "both") {
    const distAdapters = path.join(pkgRoot, "dist", "setup", "adapters.js");
    const srcAdapters = path.join(pkgRoot, "src", "setup", "adapters.ts");
    let preferSrc = false;
    if (fs.existsSync(distAdapters) && fs.existsSync(srcAdapters)) {
      if (fs.statSync(srcAdapters).mtimeMs > fs.statSync(distAdapters).mtimeMs + 1000) {
        preferSrc = true;
        warnings.push(
          `src/setup/adapters.ts is newer than dist/setup/adapters.js in ${pkgRoot}; extracted rules from src/ (run "npm run build" to sync dist/).`,
        );
      }
    }
    if (preferSrc) {
      hostRules = extractHostRulesFromTsSource(srcAdapters);
      if (hostRules) hostRulesSource = srcAdapters;
    }
    if (!hostRules && fs.existsSync(distAdapters)) {
      try {
        const mod = await import(pathToFileURL(distAdapters).href);
        if (typeof mod.HOST_RULES_BLOCK === "string" && mod.HOST_RULES_BLOCK.trim()) {
          hostRules = mod.HOST_RULES_BLOCK.trim();
          hostRulesSource = distAdapters;
        }
      } catch (err) {
        warnings.push(`Failed to import ${distAdapters} for HOST_RULES_BLOCK: ${err.message}`);
      }
    }
    if (!hostRules && fs.existsSync(srcAdapters)) {
      hostRules = extractHostRulesFromTsSource(srcAdapters);
      if (hostRules) hostRulesSource = srcAdapters;
    }
  }

  let skillText = null;
  let skillSource = null;
  if (rulesMode === "skill" || rulesMode === "both" || (rulesMode === "host-rules" && !hostRules)) {
    const skillPath = path.join(pkgRoot, "skills", "enpin-rules", "SKILL.md");
    if (fs.existsSync(skillPath)) {
      skillText = stripFrontmatter(fs.readFileSync(skillPath, "utf8"));
      skillSource = skillPath;
      if (rulesMode === "host-rules" && !hostRules) {
        warnings.push(`HOST_RULES_BLOCK not found in ${pkgRoot}; fell back to skills/enpin-rules/SKILL.md.`);
      }
    }
  }

  const parts = [];
  const sources = [];
  if (hostRules) {
    parts.push(hostRules);
    sources.push(hostRulesSource);
  }
  if (skillText && (rulesMode === "skill" || rulesMode === "both" || !hostRules)) {
    parts.push(skillText);
    sources.push(skillSource);
  }

  const text = parts.join("\n\n").trim();
  return {
    text,
    source: sources.length > 0 ? sources.join(" + ") : "none",
    bytes: Buffer.byteLength(text, "utf8"),
    warnings,
  };
}

/**
 * Resolve an Enpin MCP variant (B or C) into concrete spawn command, package metadata, and rules.
 */
export async function resolveEnpinVariant(
  variantId,
  {
    explicitPath = null,
    mcpEngine = "auto",
    rulesMode = "host-rules",
    rulesFile = null,
    allowRepoFallback = false,
  } = {},
) {
  let targetPath = explicitPath ? path.resolve(explicitPath) : null;
  let resolutionSource = explicitPath ? "explicit" : null;

  if (!targetPath && variantId === "B") {
    targetPath = discoverInstalledEnpinRoot();
    resolutionSource = "global-installed";
    if (!targetPath) {
      throw new Error(
        'Could not locate globally installed Enpin (variant B). Install enpin globally (`npm i -g enpin@0.3.1`) or pass `--enpin-b <path>`.',
      );
    }
  }

  if (!targetPath && variantId === "C") {
    if (allowRepoFallback && fs.existsSync(path.join(REPO_ROOT_CANDIDATE, "tools", "enpin-mcp.mjs"))) {
      targetPath = REPO_ROOT_CANDIDATE;
      resolutionSource = "repo-fallback";
    } else {
      throw new Error(
        'Variant C requires an explicit candidate path. Pass `--candidate <path>` (package directory, tools/enpin-mcp.mjs, or native enpin-mcp binary).',
      );
    }
  }

  if (!fs.existsSync(targetPath)) {
    throw new Error(`Variant ${variantId} path does not exist: ${targetPath}`);
  }

  const stat = fs.statSync(targetPath);
  const warnings = [];
  let pkgRoot = null;
  let command = null;
  let baseArgs = [];
  let engineSelected = null;

  if (stat.isFile()) {
    pkgRoot = findPackageRoot(path.dirname(targetPath));
    const ext = path.extname(targetPath).toLowerCase();
    if (ext === ".mjs" || ext === ".js" || ext === ".cjs") {
      command = process.execPath;
      baseArgs = [targetPath];
      engineSelected = "node-file";
    } else {
      command = targetPath;
      baseArgs = [];
      engineSelected = "native-file";
    }
  } else if (stat.isDirectory()) {
    pkgRoot = targetPath;
    const nodeEntry = path.join(pkgRoot, "tools", "enpin-mcp.mjs");
    const nativeEntry = resolveNativeBinaryInRoot(pkgRoot);

    if (mcpEngine === "native") {
      if (!nativeEntry) {
        throw new Error(`Variant ${variantId} requested --mcp-engine native, but no native binary found under ${pkgRoot}`);
      }
      command = nativeEntry;
      baseArgs = [];
      engineSelected = "rust-native";
    } else if (mcpEngine === "node") {
      if (!fs.existsSync(nodeEntry)) {
        throw new Error(`Variant ${variantId} missing Node MCP entrypoint: ${nodeEntry}`);
      }
      command = process.execPath;
      baseArgs = [nodeEntry];
      engineSelected = "node";
    } else {
      // auto: mirror `enpin setup` preference (native binary if present, else Node entrypoint).
      if (nativeEntry) {
        command = nativeEntry;
        baseArgs = [];
        engineSelected = "rust-native";
      } else if (fs.existsSync(nodeEntry)) {
        command = process.execPath;
        baseArgs = [nodeEntry];
        engineSelected = "node";
      } else {
        throw new Error(`Variant ${variantId} directory contains neither native binary nor tools/enpin-mcp.mjs: ${pkgRoot}`);
      }
    }

    if (engineSelected === "rust-native" && command) {
      const rustMain = path.join(pkgRoot, "rust", "crates", "enpin-mcp", "src", "main.rs");
      if (fs.existsSync(rustMain) && fs.statSync(rustMain).mtimeMs > fs.statSync(command).mtimeMs + 1000) {
        warnings.push(
          `rust/crates/enpin-mcp/src/main.rs is newer than ${command}; rebuild Rust or pass --mcp-engine node.`,
        );
      }
    }
    if (engineSelected === "node") {
      const distServer = path.join(pkgRoot, "dist", "mcp", "server.js");
      const srcServer = path.join(pkgRoot, "src", "mcp", "server.ts");
      if (!fs.existsSync(distServer)) {
        warnings.push(`dist/mcp/server.js missing in ${pkgRoot}; Node entrypoint may fail unless built.`);
      } else if (fs.existsSync(srcServer) && fs.statSync(srcServer).mtimeMs > fs.statSync(distServer).mtimeMs + 1000) {
        warnings.push(`src/mcp/server.ts is newer than dist/mcp/server.js in ${pkgRoot}; run "npm run build" before formal runs.`);
      }
    }
  } else {
    throw new Error(`Variant ${variantId} path is neither a file nor a directory: ${targetPath}`);
  }

  const pkg = pkgRoot ? readJsonSafe(path.join(pkgRoot, "package.json")) : null;
  const packageVersion = pkg?.version ?? "unknown";
  if (variantId === "B" && packageVersion !== "0.3.1") {
    warnings.push(`Variant B expected installed enpin v0.3.1, detected package.json version "${packageVersion}" at ${pkgRoot ?? targetPath}.`);
  }

  const rules = await loadVersionRules(pkgRoot, { rulesMode, rulesFile });
  warnings.push(...rules.warnings);

  return {
    variant: variantId,
    resolutionSource,
    targetPath,
    packageRoot: pkgRoot,
    packageName: pkg?.name ?? null,
    packageVersion,
    engineSelected,
    command,
    // Both MCP variants use the text-only profile configured on the two T3 hosts.
    baseArgs: [...baseArgs, "--client", "agy"],
    rules,
    warnings,
  };
}
