// Strict workspace sandbox for benchmark tool execution.
// Enforces tool allowlists, blocks shell/unrelated tools, and ensures every file path argument
// (including path, file_path, paths[], cwd, fix.target, expectedVersions keys, and multi-file patch headers)
// resolves strictly inside the trial's isolated temporary workspace directory.
import fs from "node:fs";
import path from "node:path";

export const FORBIDDEN_TOOLS = new Set([
  "bash",
  "powershell",
  "codemode",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

function normalizeCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Resolve realpath of target if it exists, or of its nearest existing ancestor plus remaining segments. */
function resolveCanonicalTarget(absPath) {
  const resolved = path.resolve(absPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Check whether a candidate path stays strictly within workspaceDir (following existing symlinks). */
export function isPathInsideWorkspace(candidatePath, workspaceDir, baseDir = workspaceDir) {
  if (typeof candidatePath !== "string" || candidatePath.trim() === "") {
    return { ok: false, reason: "Empty or non-string path" };
  }
  const raw = candidatePath.trim();
  // Reject Windows UNC paths and NUL bytes unconditionally.
  if (raw.includes("\0") || raw.startsWith("\\\\") || raw.startsWith("//")) {
    return { ok: false, reason: `Disallowed path format: ${raw}` };
  }

  const realRoot = resolveCanonicalTarget(workspaceDir);
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
  const canonicalTarget = resolveCanonicalTarget(resolved);

  const rootCmp = normalizeCompare(realRoot);
  const targetCmp = normalizeCompare(canonicalTarget);
  const rel = path.relative(rootCmp, targetCmp);
  const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  if (!inside) {
    return {
      ok: false,
      reason: `Path escapes temporary workspace: "${raw}" -> "${canonicalTarget}" (workspace: "${realRoot}")`,
    };
  }
  return { ok: true, resolved: canonicalTarget };
}

/** Extract target file paths from Codex / Aider / unified patch payloads for pre-execution sandboxing. */
export function extractPatchTargetPaths(patchText) {
  if (typeof patchText !== "string") return [];
  const paths = [];
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    const codexMatch = /^\*\*\* (?:Update|Add|Delete|Hashline) File:\s*(.+?)\s*$/.exec(line);
    if (codexMatch) {
      paths.push(codexMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (moveMatch) {
      paths.push(moveMatch[1].trim());
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)(?:\t.*)?$/.exec(line);
    if (unifiedMatch) {
      const target = unifiedMatch[1].trim();
      if (target && target !== "/dev/null" && target !== "dev/null") {
        paths.push(target);
      }
    }
  }
  return paths;
}

/**
 * Validate a tool call against the allowed tool set and temporary workspace boundary.
 * Returns { ok: true } or { ok: false, reason: string }.
 */
export function validateToolCallSandbox({ toolName, args, workspaceDir, allowedTools }) {
  if (FORBIDDEN_TOOLS.has(toolName)) {
    return { ok: false, reason: `Tool "${toolName}" is forbidden in benchmark runs.` };
  }
  if (allowedTools && !allowedTools.has(toolName)) {
    return { ok: false, reason: `Tool "${toolName}" is not in the active benchmark tool allowlist.` };
  }
  if (!args || typeof args !== "object") {
    return { ok: true };
  }

  let effectiveBase = workspaceDir;
  if (typeof args.cwd === "string" && args.cwd.trim() !== "") {
    const cwdCheck = isPathInsideWorkspace(args.cwd, workspaceDir, workspaceDir);
    if (!cwdCheck.ok) {
      return { ok: false, reason: `[cwd] ${cwdCheck.reason}` };
    }
    effectiveBase = cwdCheck.resolved;
  }

  const singlePathFields = ["path", "file_path"];
  for (const field of singlePathFields) {
    if (args[field] !== undefined && args[field] !== null && args[field] !== "") {
      if (typeof args[field] !== "string") {
        return { ok: false, reason: `[${field}] must be a string path` };
      }
      const check = isPathInsideWorkspace(args[field], workspaceDir, effectiveBase);
      if (!check.ok) return { ok: false, reason: `[${field}] ${check.reason}` };
    }
  }

  if (Array.isArray(args.paths)) {
    for (let i = 0; i < args.paths.length; i++) {
      const check = isPathInsideWorkspace(args.paths[i], workspaceDir, effectiveBase);
      if (!check.ok) return { ok: false, reason: `[paths[${i}]] ${check.reason}` };
    }
  }

  if (typeof args.target === "string" && args.target.trim() !== "") {
    const t = args.target.trim();
    if (!t.startsWith("#") && !t.startsWith("batch:")) {
      const check = isPathInsideWorkspace(t, workspaceDir, effectiveBase);
      if (!check.ok) return { ok: false, reason: `[target] ${check.reason}` };
    }
  }

  if (args.expectedVersions && typeof args.expectedVersions === "object" && !Array.isArray(args.expectedVersions)) {
    for (const key of Object.keys(args.expectedVersions)) {
      const check = isPathInsideWorkspace(key, workspaceDir, effectiveBase);
      if (!check.ok) return { ok: false, reason: `[expectedVersions.${key}] ${check.reason}` };
    }
  }

  if (typeof args.patch === "string") {
    const patchPaths = extractPatchTargetPaths(args.patch);
    for (const pp of patchPaths) {
      const check = isPathInsideWorkspace(pp, workspaceDir, effectiveBase);
      if (!check.ok) return { ok: false, reason: `[patch] ${check.reason}` };
    }
  }

  return { ok: true };
}
