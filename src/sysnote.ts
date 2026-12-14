// Conditional system prompt injection: injects ENCODING_NOTE only when a configuration file applies to the current working tree.
import { findNearestConfig, CONFIG_FILENAME } from "./config";
import { promises as fsp } from "node:fs";
import * as path from "node:path";

export const ENCODING_NOTE = `Encoding (\`${CONFIG_FILENAME}\`): file tools use deterministic byte classification. Existing encodings are preserved, UTF-8 files are protected, unencodable text fails loudly (never \`iconv\`). On \`[encoding: UNKNOWN]\` or refusal, stop and ask the user.`;

const SCAN_SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", "target", "build", "dist", ".next"]);
const SCAN_MAX_DIRS = 400;

export async function configAppliesTo(cwd: string): Promise<boolean> {
  if (await findNearestConfig(cwd)) return true;
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  while (stack.length && visited < SCAN_MAX_DIRS) {
    const { dir, depth } = stack.pop()!;
    visited++;
    let entries: import("node:fs").Dirent[];
    try {
      // Async traversal: this scan runs at session start and must not block the host event loop.
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => !e.isDirectory() && (e.name === CONFIG_FILENAME || e.name === ".pi-charset.json")) && depth > 0) return true;
    if (depth >= 3) continue;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !SCAN_SKIP_DIRS.has(e.name)) {
        stack.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
  }
  return false;
}

export async function systemNoteFor(cwd: string): Promise<string | null> {
  return (await configAppliesTo(cwd)) ? ENCODING_NOTE : null;
}
