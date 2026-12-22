// Commercial-grade patch parser and planner (pure, zero Pi SDK imports):
// Supports three formats seamlessly against one immutable source snapshot:
//  1. OpenAI Codex V4A `apply_patch` (`*** Begin Patch` / `*** Update|Add|Delete File` / `*** Move to`)
//  2. Standard Unified Diff (`diff --git` / `---` / `+++` / `@@ -a,b +c,d @@` / `\ No newline at end of file`)
//  3. Aider `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE` fenced blocks
// Strict non-corrupting matching: exact anchored match first, then unique context match, never fuzzy guessing.
import { EditError, suggestLines } from "./diagnostics";
import { SourceLines, planHashlineEdits, type HashlineOp } from "./hashline";
import { assertNoMixedResult, assertUniformSource, assertValidText, planEdits, type EditRange, type EditReplacement, type PlannedText } from "./plan";

export interface PatchHunk {
  /** Optional 1-based line number from unified diff `@@ -oldStart,oldCount +... @@`. */
  readonly oldStart?: number;
  /** Optional context anchor header text after `@@ ` (Codex or unified diff function header). */
  readonly header?: string;
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly oldNoNewlineAtEof: boolean;
  readonly newNoNewlineAtEof: boolean;
  /** True when Codex `*** End of File` marker anchors the hunk to EOF. */
  readonly atEndOfFile: boolean;
}

export type MultiFilePatchOp =
  | { readonly type: "add"; readonly path: string; readonly content: string }
  | { readonly type: "delete"; readonly path: string }
  | {
      readonly type: "update";
      readonly path: string;
      readonly moveTo?: string;
      readonly hunks: readonly PatchHunk[];
      /** Populated when parsed from Aider multi-file SEARCH/REPLACE blocks. */
      readonly searchReplace?: readonly EditReplacement[];
      /** Populated when parsed from Codex-envelope `*** Hashline File: <path>` blocks. */
      readonly hashlines?: readonly HashlineOp[];
    };

const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s*(.*))?$/;
const UNIFIED_LIKE_HUNK_RE = /^@@\s+-\S+\s+\+\S+\s+@@/;
const CODEX_HUNK_RE = /^@@(?:\s+(.*))?$/;
const CODEX_BEGIN_RE = /^\*{3}\s*Begin Patch(?:\s*\*{3})?\s*$/;
const CODEX_END_RE = /^\*{3}\s*End Patch(?:\s*\*{3})?\s*$/;
const SEARCH_MARKER = /^<{7}\s*SEARCH\s*$/;
const SEP_MARKER = /^={7}\s*$/;
const REPLACE_MARKER = /^>{7}\s*REPLACE\s*$/;

/** Parse Aider-style `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` blocks into exact Search/Replace edits. */
export function parseSearchReplaceBlocks(text: string): EditReplacement[] | null {
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (!lines.some((l) => SEARCH_MARKER.test(l))) return null;

  const edits: EditReplacement[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!SEARCH_MARKER.test(lines[i])) {
      if (lines[i].trim() !== "") {
        throw new EditError("INVALID_INPUT", `Unexpected text outside SEARCH/REPLACE block at line ${i + 1}.`);
      }
      i++;
      continue;
    }
    const startLine = i + 1;
    i++;
    const oldLines: string[] = [];
    while (i < lines.length && !SEP_MARKER.test(lines[i])) oldLines.push(lines[i++]);
    if (i >= lines.length) {
      throw new EditError("INVALID_INPUT", `Unterminated SEARCH block starting at line ${startLine} (missing =======).`);
    }
    i++;
    const newLines: string[] = [];
    while (i < lines.length && !REPLACE_MARKER.test(lines[i])) newLines.push(lines[i++]);
    if (i >= lines.length) {
      throw new EditError("INVALID_INPUT", `Unterminated REPLACE block starting at line ${startLine} (missing >>>>>>> REPLACE).`);
    }
    i++;
    edits.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n") });
  }
  if (edits.length === 0) throw new EditError("INVALID_INPUT", "No SEARCH/REPLACE blocks found.");
  return edits;
}

function parseHunkLines(lines: readonly string[], startIndex: number, stopAt: (line: string) => boolean): { hunks: PatchHunk[]; nextIndex: number } {
  const hunks: PatchHunk[] = [];
  let i = startIndex;

  while (i < lines.length && !stopAt(lines[i])) {
    const line = lines[i];
    const uMatch = UNIFIED_HUNK_RE.exec(line);
    if (!uMatch && UNIFIED_LIKE_HUNK_RE.test(line)) {
      throw new EditError("INVALID_INPUT", `Malformed unified hunk header at patch line ${i + 1}: ${JSON.stringify(line.slice(0, 80))}.`);
    }
    const cMatch = !uMatch ? CODEX_HUNK_RE.exec(line) : null;
    if (!uMatch && !cMatch) {
      // Skip optional unified file headers (`diff --git`, `index`, `---`, `+++`) before first hunk.
      if (hunks.length === 0 && /^(?:diff --git |index |--- |\+\+\+ |old mode |new mode |similarity |rename )/.test(line)) {
        i++;
        continue;
      }
      if (line.trim() === "") {
        i++;
        continue;
      }
      throw new EditError("INVALID_INPUT", `Expected hunk header "@@" at patch line ${i + 1}, got ${JSON.stringify(line.slice(0, 80))}.`);
    }
    const hunkHeaderLine = i + 1;
    const oldStart = uMatch ? Number(uMatch[1]) : undefined;
    const oldCount = uMatch ? (uMatch[2] !== undefined ? Number(uMatch[2]) : 1) : undefined;
    const newStart = uMatch ? Number(uMatch[3]) : undefined;
    const newCount = uMatch ? (uMatch[4] !== undefined ? Number(uMatch[4]) : 1) : undefined;
    if (uMatch) {
      if (
        !Number.isSafeInteger(oldStart) ||
        !Number.isSafeInteger(oldCount) ||
        !Number.isSafeInteger(newStart) ||
        !Number.isSafeInteger(newCount) ||
        oldStart! < 0 ||
        oldCount! < 0 ||
        newStart! < 0 ||
        newCount! < 0 ||
        (oldStart === 0 && oldCount! > 0) ||
        (newStart === 0 && newCount! > 0)
      ) {
        throw new EditError("INVALID_INPUT", `Invalid unified hunk range at patch line ${hunkHeaderLine}: ${JSON.stringify(line.slice(0, 80))}.`);
      }
    }
    const isUnified = oldCount !== undefined && newCount !== undefined;
    const header = (uMatch ? uMatch[5] : cMatch?.[1])?.trim() || undefined;
    i++;

    const oldLines: string[] = [];
    const newLines: string[] = [];
    let oldNoNewlineAtEof = false;
    let newNoNewlineAtEof = false;
    let atEndOfFile = false;
    let lastKind: " " | "-" | "+" | null = null;

    while (i < lines.length) {
      const cur = lines[i];
      const needsOld = isUnified && oldLines.length < oldCount!;
      const needsNew = isUnified && newLines.length < newCount!;
      const needsMoreUnified = needsOld || needsNew;

      if (cur.startsWith("\\ No newline at end of file")) {
        if (lastKind === "-") oldNoNewlineAtEof = true;
        else if (lastKind === "+") newNoNewlineAtEof = true;
        else if (lastKind === " ") { oldNoNewlineAtEof = true; newNoNewlineAtEof = true; }
        i++;
        continue;
      }

      if (isUnified && !needsMoreUnified) {
        if (stopAt(cur) || UNIFIED_HUNK_RE.test(cur) || UNIFIED_LIKE_HUNK_RE.test(cur) || CODEX_HUNK_RE.test(cur)) {
          break;
        }
        if (cur === "") {
          i++;
          break;
        }
        throw new EditError(
          "INVALID_INPUT",
          `Unified hunk at patch line ${hunkHeaderLine} exceeds declared counts (-${oldCount}/+${newCount}) at line ${i + 1}.`,
        );
      }

      if (!isUnified && stopAt(cur)) break;
      // While a unified hunk still needs old/new lines, `--- ...` and `+++ ...` are body deletions/additions,
      // not new file headers; only non-body structural markers (`diff --git `, `*** ...`, `@@`) terminate early.
      if (isUnified && stopAt(cur) && !cur.startsWith("-") && !cur.startsWith("+") && !cur.startsWith(" ")) {
        break;
      }
      if (UNIFIED_HUNK_RE.test(cur) || UNIFIED_LIKE_HUNK_RE.test(cur) || CODEX_HUNK_RE.test(cur)) break;
      if (cur === "*** End of File") {
        atEndOfFile = true;
        i++;
        break;
      }
      if (cur.startsWith(" ")) {
        const body = cur.slice(1);
        oldLines.push(body);
        newLines.push(body);
        lastKind = " ";
        i++;
      } else if (cur.startsWith("-")) {
        oldLines.push(cur.slice(1));
        lastKind = "-";
        i++;
      } else if (cur.startsWith("+")) {
        newLines.push(cur.slice(1));
        lastKind = "+";
        i++;
      } else if (cur === "") {
        // Trailing blank line at end of patch text or empty context line inside unified diff.
        if (
          !needsMoreUnified &&
          (i === lines.length - 1 ||
            stopAt(lines[i + 1]) ||
            UNIFIED_HUNK_RE.test(lines[i + 1]) ||
            UNIFIED_LIKE_HUNK_RE.test(lines[i + 1]) ||
            CODEX_HUNK_RE.test(lines[i + 1]))
        ) {
          i++;
          break;
        }
        oldLines.push("");
        newLines.push("");
        lastKind = " ";
        i++;
      } else {
        throw new EditError("INVALID_INPUT", `Invalid hunk body line ${i + 1} (must start with ' ', '-', or '+'): ${JSON.stringify(cur.slice(0, 80))}.`);
      }
    }

    if (isUnified && (oldLines.length !== oldCount || newLines.length !== newCount)) {
      throw new EditError(
        "INVALID_INPUT",
        `Unified hunk at patch line ${hunkHeaderLine} declared -${oldCount}/+${newCount} lines, but body had -${oldLines.length}/+${newLines.length}.`,
      );
    }
    if (oldLines.length === 0 && newLines.length === 0) {
      throw new EditError("INVALID_INPUT", "Empty patch hunk is not allowed.");
    }
    hunks.push({ oldStart, header, oldLines, newLines, oldNoNewlineAtEof, newNoNewlineAtEof, atEndOfFile });
  }
  return { hunks, nextIndex: i };
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Unquote a Git C-style quoted header path (core.quotePath=true) before stripping a/ or b/. */
function unquoteGitPath(raw: string): string {
  const clean = raw.replace(/\t.*$/, "").trim();
  if (clean.length < 2 || clean[0] !== '"' || clean[clean.length - 1] !== '"') {
    return clean;
  }
  const bytes: number[] = [];
  const end = clean.length - 1;
  for (let i = 1; i < end; ) {
    const ch = clean[i];
    if (ch === "\\") {
      if (i + 1 >= end) {
        throw new EditError("INVALID_INPUT", `Unterminated escape in quoted Git path: ${clean}`);
      }
      const next = clean[i + 1];
      if (i + 3 < end && /^[0-7]{3}$/.test(clean.slice(i + 1, i + 4))) {
        const val = parseInt(clean.slice(i + 1, i + 4), 8);
        if (val > 0xff) {
          throw new EditError("INVALID_INPUT", `Invalid octal byte escape in quoted Git path: ${clean}`);
        }
        bytes.push(val);
        i += 4;
      } else {
        let b: number;
        switch (next) {
          case "a": b = 0x07; break;
          case "b": b = 0x08; break;
          case "f": b = 0x0c; break;
          case "n": b = 0x0a; break;
          case "r": b = 0x0d; break;
          case "t": b = 0x09; break;
          case "v": b = 0x0b; break;
          case "\\": b = 0x5c; break;
          case '"': b = 0x22; break;
          default:
            throw new EditError("INVALID_INPUT", `Unsupported escape "\\${next}" in quoted Git path: ${clean}`);
        }
        bytes.push(b);
        i += 2;
      }
    } else if (ch === '"') {
      throw new EditError("INVALID_INPUT", `Unescaped quote in quoted Git path: ${clean}`);
    } else {
      const cp = clean.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      for (const b of UTF8_ENCODER.encode(clean.slice(i, i + step))) bytes.push(b);
      i += step;
    }
  }
  try {
    return UTF8_DECODER.decode(new Uint8Array(bytes));
  } catch {
    throw new EditError("INVALID_INPUT", `Invalid UTF-8 byte sequence in quoted Git path: ${clean}`);
  }
}

function stripGitPrefix(raw: string, prefix: "a/" | "b/"): string {
  const clean = unquoteGitPath(raw);
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

const HASHLINE_DIR_RE = /^@(replace|delete|insert_after|insert_before)\s+(\S+)$/;

/** Parse `@replace/@delete/@insert_after/@insert_before` directives inside a `*** Hashline File:` section. */
function parseHashlineBlock(
  lines: readonly string[],
  startIndex: number,
  filePath: string,
  stopAt: (line: string) => boolean,
): { ops: HashlineOp[]; nextIndex: number } {
  const ops: HashlineOp[] = [];
  let i = startIndex;
  while (i < lines.length && !stopAt(lines[i])) {
    if (lines[i].trim() === "") {
      i++;
      continue;
    }
    const m = HASHLINE_DIR_RE.exec(lines[i].trim());
    if (!m) {
      throw new EditError(
        "INVALID_INPUT",
        `Hashline File "${filePath}" line ${i + 1}: expected "@replace|@delete|@insert_after|@insert_before <anchor>", got ${JSON.stringify(lines[i].slice(0, 80))}.`,
      );
    }
    const kind = m[1] as HashlineOp["op"];
    const refSpec = m[2];
    const dirLine = i + 1;
    i++;
    const body: string[] = [];
    while (i < lines.length && !stopAt(lines[i]) && !HASHLINE_DIR_RE.test(lines[i].trim())) {
      body.push(lines[i]);
      i++;
    }
    if (kind === "delete") {
      if (body.some((l) => l.trim() !== "")) {
        throw new EditError("INVALID_INPUT", `Hashline File "${filePath}" @delete at line ${dirLine} must not have body lines.`);
      }
      const [start, end] = refSpec.includes("..") ? refSpec.split("..", 2) : [refSpec, undefined];
      ops.push(end ? { op: "delete", start, end } : { op: "delete", start });
    } else if (kind === "replace") {
      const [start, end] = refSpec.includes("..") ? refSpec.split("..", 2) : [refSpec, undefined];
      const content = body.join("\n");
      ops.push(end ? { op: "replace", start, end, content } : { op: "replace", start, content });
    } else {
      if (body.length === 0) {
        throw new EditError("INVALID_INPUT", `Hashline File "${filePath}" @${kind} at line ${dirLine} requires at least one content line.`);
      }
      ops.push({ op: kind, anchor: refSpec, content: body.join("\n") });
    }
  }
  return { ops, nextIndex: i };
}

/** Unwrap a single outer Markdown code fence (e.g. ```patch ... ``` or ```diff ... ```) emitted by some models. */
function unwrapOuterFence(text: string): string {
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  let first = 0;
  while (first < lines.length && lines[first].trim() === "") first++;
  let last = lines.length - 1;
  while (last > first && lines[last].trim() === "") last--;
  if (last > first && /^```[A-Za-z0-9_-]*\s*$/.test(lines[first].trim()) && lines[last].trim() === "```") {
    // Only unwrap when no intermediate fence closes before `last` (preserves multi-block Aider fenced responses).
    const inner = lines.slice(first + 1, last);
    if (!inner.some((l) => l.trim().startsWith("```"))) {
      return inner.join("\n");
    }
  }
  return norm;
}

/** Parse a multi-file patch in Codex `*** Begin Patch` (Update/Hashline/Add/Delete/Move), Aider SEARCH/REPLACE, or unified diff format. */
export function parseMultiFilePatch(patchText: string): MultiFilePatchOp[] {
  assertValidText(patchText, "Patch", true);
  if (!patchText.trim()) throw new EditError("INVALID_INPUT", "Patch must be nonempty.");
  const lines = unwrapOuterFence(patchText).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  const ops: MultiFilePatchOp[] = [];
  const isCodexHeader = (l: string) =>
    CODEX_END_RE.test(l) ||
    l.startsWith("*** Update File: ") ||
    l.startsWith("*** Hashline File: ") ||
    l.startsWith("*** Add File: ") ||
    l.startsWith("*** Delete File: ");

  // 1. Codex V4A format (`*** Begin Patch` / `*** Begin Patch ***` ... `*** End Patch`)
  const beginIdx = lines.findIndex((l) => l.trim() !== "");
  if (beginIdx !== -1 && CODEX_BEGIN_RE.test(lines[beginIdx])) {
    let i = beginIdx + 1;
    let sawEnd = false;
    while (i < lines.length) {
      const l = lines[i];
      if (CODEX_END_RE.test(l)) {
        sawEnd = true;
        i++;
        break;
      }
      if (l.trim() === "") {
        i++;
        continue;
      }
      if (l.startsWith("*** Add File: ")) {
        const filePath = l.slice("*** Add File: ".length).trim();
        if (!filePath) throw new EditError("INVALID_INPUT", `Missing path in "${l}".`);
        i++;
        const body: string[] = [];
        let noTrailingNl = false;
        while (i < lines.length && !isCodexHeader(lines[i])) {
          if (lines[i] === "*** End of File" || lines[i].startsWith("\\ No newline at end of file")) {
            noTrailingNl = true;
            i++;
            continue;
          }
          if (!lines[i].startsWith("+")) {
            throw new EditError("INVALID_INPUT", `Add File "${filePath}" line ${i + 1} must start with '+'.`);
          }
          body.push(lines[i].slice(1));
          i++;
        }
        const content = body.length === 0 ? "" : body.join("\n") + (noTrailingNl ? "" : "\n");
        ops.push({ type: "add", path: filePath, content });
      } else if (l.startsWith("*** Delete File: ")) {
        const filePath = l.slice("*** Delete File: ".length).trim();
        if (!filePath) throw new EditError("INVALID_INPUT", `Missing path in "${l}".`);
        ops.push({ type: "delete", path: filePath });
        i++;
      } else if (l.startsWith("*** Hashline File: ")) {
        const filePath = l.slice("*** Hashline File: ".length).trim();
        if (!filePath) throw new EditError("INVALID_INPUT", `Missing path in "${l}".`);
        i++;
        let moveTo: string | undefined;
        if (i < lines.length && lines[i].startsWith("*** Move to: ")) {
          moveTo = lines[i].slice("*** Move to: ".length).trim();
          if (!moveTo) throw new EditError("INVALID_INPUT", `Missing destination in "${lines[i]}".`);
          i++;
        }
        const { ops: hashOps, nextIndex } = parseHashlineBlock(lines, i, filePath, isCodexHeader);
        if (hashOps.length === 0 && !moveTo) {
          throw new EditError("INVALID_INPUT", `Hashline File "${filePath}" has no directives and no Move to target.`);
        }
        ops.push({ type: "update", path: filePath, moveTo, hunks: [], hashlines: hashOps });
        i = nextIndex;
      } else if (l.startsWith("*** Update File: ")) {
        const filePath = l.slice("*** Update File: ".length).trim();
        if (!filePath) throw new EditError("INVALID_INPUT", `Missing path in "${l}".`);
        i++;
        let moveTo: string | undefined;
        if (i < lines.length && lines[i].startsWith("*** Move to: ")) {
          moveTo = lines[i].slice("*** Move to: ".length).trim();
          if (!moveTo) throw new EditError("INVALID_INPUT", `Missing destination in "${lines[i]}".`);
          i++;
        }
        const { hunks, nextIndex } = parseHunkLines(lines, i, isCodexHeader);
        if (hunks.length === 0 && !moveTo) {
          throw new EditError("INVALID_INPUT", `Update File "${filePath}" has no hunks and no Move to target.`);
        }
        ops.push({ type: "update", path: filePath, moveTo, hunks });
        i = nextIndex;
      } else {
        throw new EditError("INVALID_INPUT", `Unexpected Codex patch directive at line ${i + 1}: ${JSON.stringify(l.slice(0, 80))}.`);
      }
    }
    if (!sawEnd) throw new EditError("INVALID_INPUT", 'Missing "*** End Patch" terminator.');
    if (ops.length === 0) throw new EditError("INVALID_INPUT", "Patch contains no file operations.");
    return ops;
  }

  // 2. Aider multi-file SEARCH/REPLACE blocks (`path/to/file\n<<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE`)
  if (lines.some((l) => SEARCH_MARKER.test(l))) {
    const byFile = new Map<string, EditReplacement[]>();
    const order: string[] = [];
    let i = 0;
    while (i < lines.length) {
      while (i < lines.length && lines[i].trim() === "") i++;
      if (i >= lines.length) break;
      // Optional markdown code fence around Aider blocks (` ``` ` / ` ```c `).
      if (lines[i].startsWith("```")) { i++; continue; }
      const rawFile = lines[i].trim().replace(/^`|`$/g, "");
      if (SEARCH_MARKER.test(rawFile)) {
        throw new EditError("INVALID_INPUT", `Missing file path header before SEARCH block at line ${i + 1}.`);
      }
      i++;
      while (i < lines.length && (lines[i].trim() === "" || lines[i].startsWith("```"))) i++;
      if (i >= lines.length || !SEARCH_MARKER.test(lines[i])) {
        throw new EditError("INVALID_INPUT", `Expected "<<<<<<< SEARCH" after path "${rawFile}" at line ${i + 1}.`);
      }
      const startLine = i + 1;
      i++;
      const oldLines: string[] = [];
      while (i < lines.length && !SEP_MARKER.test(lines[i])) oldLines.push(lines[i++]);
      if (i >= lines.length) throw new EditError("INVALID_INPUT", `Unterminated SEARCH block for "${rawFile}" at line ${startLine}.`);
      i++;
      const newLines: string[] = [];
      while (i < lines.length && !REPLACE_MARKER.test(lines[i])) newLines.push(lines[i++]);
      if (i >= lines.length) throw new EditError("INVALID_INPUT", `Unterminated REPLACE block for "${rawFile}" at line ${startLine}.`);
      i++;
      if (i < lines.length && lines[i].startsWith("```")) i++;
      let list = byFile.get(rawFile);
      if (!list) {
        list = [];
        byFile.set(rawFile, list);
        order.push(rawFile);
      }
      list.push({ oldText: oldLines.join("\n"), newText: newLines.join("\n") });
    }
    if (order.length === 0) throw new EditError("INVALID_INPUT", "Patch contains no file operations.");
    return order.map((filePath) => ({
      type: "update" as const,
      path: filePath,
      hunks: [],
      searchReplace: byFile.get(filePath)!,
    }));
  }

  // 3. Standard Unified Multi-File Diff (`diff --git` / `--- ...` / `+++ ...`)
  const isUnifiedFileStart = (l: string) => l.startsWith("diff --git ") || l.startsWith("--- ");
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === "") { i++; continue; }
    if (!isUnifiedFileStart(lines[i])) {
      throw new EditError("INVALID_INPUT", `Expected "diff --git" or "--- " file header at line ${i + 1}.`);
    }
    let oldPath: string | null = null;
    let newPath: string | null = null;
    let renameFrom: string | undefined;
    let renameTo: string | undefined;
    if (lines[i].startsWith("diff --git ")) i++;
    while (i < lines.length && !lines[i].startsWith("@@") && !lines[i].startsWith("diff --git ")) {
      const l = lines[i];
      if (l.startsWith("--- ")) oldPath = unquoteGitPath(l.slice(4));
      else if (l.startsWith("+++ ")) newPath = unquoteGitPath(l.slice(4));
      else if (l.startsWith("rename from ")) renameFrom = unquoteGitPath(l.slice(12));
      else if (l.startsWith("rename to ")) renameTo = unquoteGitPath(l.slice(10));
      i++;
      if (oldPath !== null && newPath !== null) break;
    }
    const { hunks, nextIndex } = parseHunkLines(lines, i, isUnifiedFileStart);
    i = nextIndex;

    const isAdd = oldPath === "/dev/null" && newPath !== null && newPath !== "/dev/null";
    const isDelete = newPath === "/dev/null" && oldPath !== null && oldPath !== "/dev/null";
    if (isAdd) {
      const added: string[] = [];
      let noNl = false;
      for (const h of hunks) {
        if (h.oldLines.length > 0) throw new EditError("INVALID_INPUT", `Add file patch for ${newPath} contains old lines.`);
        added.push(...h.newLines);
        if (h.newNoNewlineAtEof) noNl = true;
      }
      const p = stripGitPrefix(newPath!, "b/");
      ops.push({ type: "add", path: p, content: added.length ? added.join("\n") + (noNl ? "" : "\n") : "" });
    } else if (isDelete) {
      ops.push({ type: "delete", path: stripGitPrefix(oldPath!, "a/") });
    } else {
      const rawOld = oldPath ?? renameFrom;
      const rawNew = newPath ?? renameTo;
      if (!rawOld || !rawNew) throw new EditError("INVALID_INPUT", "Unified diff section is missing ---/+++ file headers.");
      const hasGitPair = (rawOld.startsWith("a/") && rawNew.startsWith("b/"));
      const src = hasGitPair ? stripGitPrefix(rawOld, "a/") : rawOld;
      const dst = hasGitPair ? stripGitPrefix(rawNew, "b/") : rawNew;
      ops.push({ type: "update", path: src, moveTo: dst !== src ? dst : undefined, hunks });
    }
  }
  if (ops.length === 0) throw new EditError("INVALID_INPUT", "Patch contains no file operations.");
  return ops;
}

function linesMatchAt(spans: SourceLines, at: number, expected: readonly string[]): boolean {
  return at >= 0 && at + expected.length <= spans.length &&
    expected.every((line, k) => spans.body(at + k) === line);
}

/** Exclusive body end of the line starting at `start`: before `\n`/`\r\n`, or the end of `text` (mirrors SourceLines). */
function lineBodyEnd(text: string, start: number): number {
  const nl = text.indexOf("\n", start);
  if (nl === -1) return text.length;
  return nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
}

/** True when the line starting at `start` consists of exactly the body `expected` (no slicing involved). */
function lineEqualsAt(text: string, start: number, expected: string): boolean {
  return lineBodyEnd(text, start) - start === expected.length && text.startsWith(expected, start);
}

/** Start offset of every line of `text` (no phantom line after a trailing newline, matching SourceLines). */
function lineStartOffsets(text: string): Int32Array {
  const starts: number[] = [];
  const len = text.length;
  for (let pos = 0; pos < len; ) {
    starts.push(pos);
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return Int32Array.from(starts);
}

/** 0-based index of the line starting exactly at `offset`, which must be a real line start. */
function indexOfLineStart(starts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 0-based index of the line containing `offset`. */
function lineContaining(starts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid;
  }
  // `lo` is the first line starting after `offset`; the containing line precedes it (or is the last line).
  return starts[lo] <= offset ? lo : lo - 1;
}

/**
 * All 0-based line indexes where `pattern` occurs as complete consecutive lines, overlapping matches included.
 * The longest pattern line anchors a native `indexOf` scan; each candidate is then verified against its
 * neighbouring lines in place, so a hunk costs one substring scan instead of one slice-and-compare per file line.
 */
function* matchingLines(before: string, starts: Int32Array, pattern: readonly string[]): Generator<number> {
  const count = pattern.length;
  const len = before.length;
  let anchor = 0;
  for (let k = 1; k < count; k++) if (pattern[k].length > pattern[anchor].length) anchor = k;
  const needle = pattern[anchor];
  for (let from = 0; from <= len; ) {
    let at: number;
    if (needle.length > 0) {
      at = before.indexOf(needle, from);
      if (at === -1) break;
    } else if (from === 0) {
      at = 0;
    } else {
      // Only line starts can carry an empty anchor line.
      const nl = before.indexOf("\n", from - 1);
      if (nl === -1) break;
      at = nl + 1;
    }
    from = at + 1;
    // No line starts at or after the end of the text.
    if (at >= len) break;
    if (at > 0 && before.charCodeAt(at - 1) !== 10) continue;
    if (!lineEqualsAt(before, at, needle)) continue;
    let ok = true;
    // Lines before the anchor: `start` is the start of line k + 1 and its preceding `\n` sits at start - 1.
    let start = at;
    for (let k = anchor - 1; k >= 0; k--) {
      if (start === 0) { ok = false; break; }
      start = start > 1 ? before.lastIndexOf("\n", start - 2) + 1 : 0;
      if (!lineEqualsAt(before, start, pattern[k])) { ok = false; break; }
    }
    // Lines after the anchor.
    let next = at;
    for (let k = anchor + 1; ok && k < count; k++) {
      const nl = before.indexOf("\n", next);
      next = nl === -1 ? -1 : nl + 1;
      if (next < 0 || next >= len) { ok = false; break; }
      if (!lineEqualsAt(before, next, pattern[k])) ok = false;
    }
    if (ok) yield indexOfLineStart(starts, at) - anchor;
  }
}

/** Plan a parsed list of hunks against one immutable source snapshot `before`. */
export function planHunks(before: string, hunks: readonly PatchHunk[]): PlannedText {
  const kind = assertUniformSource(before);
  if (hunks.length === 0) return { before, after: before, ranges: [], changed: false };

  const spans = new SourceLines(before);
  const eol = kind === "CRLF" ? "\r\n" : "\n";

  interface MatchedHunk {
    readonly index: number;
    readonly lineStart: number; // 0-based inclusive index into spans
    readonly lineEnd: number;   // 0-based exclusive index into spans
    readonly hunk: PatchHunk;
  }

  const matched: MatchedHunk[] = [];
  // Built on first use: only hunks that miss their line anchor need the whole-file search.
  let lineStarts: Int32Array | null = null;
  const lineStartIndex = (): Int32Array => (lineStarts ??= lineStartOffsets(before));

  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    for (const l of h.newLines) {
      assertValidText(l, `Patch hunk #${hi + 1}`);
    }

    // Pure insertion into an empty file (`@@ -0,0 +1,N @@`).
    if (h.oldLines.length === 0) {
      if (spans.length === 0 || h.oldStart === 0) {
        matched.push({ index: hi, lineStart: 0, lineEnd: 0, hunk: h });
        continue;
      }
      if (h.oldStart !== undefined && h.oldStart >= 1 && h.oldStart <= spans.length) {
        matched.push({ index: hi, lineStart: h.oldStart, lineEnd: h.oldStart, hunk: h });
        continue;
      }
      throw new EditError("INVALID_INPUT", `Patch hunk #${hi + 1} has no context lines and no valid insertion line.`);
    }

    // 1. Anchored EOF match (`*** End of File`).
    if (h.atEndOfFile) {
      const at = spans.length - h.oldLines.length;
      if (!linesMatchAt(spans, at, h.oldLines)) {
        throw new EditError(
          "NOT_FOUND",
          `Patch hunk #${hi + 1} marked End of File did not match the end of the file.` +
            suggestLines(before, h.oldLines.join("\n")),
        );
      }
      matched.push({ index: hi, lineStart: at, lineEnd: spans.length, hunk: h });
      continue;
    }

    // 2. Exact unified-diff anchored line number match (`@@ -oldStart,... @@`).
    if (h.oldStart !== undefined && h.oldStart >= 1) {
      const anchored = h.oldStart - 1;
      if (linesMatchAt(spans, anchored, h.oldLines)) {
        matched.push({ index: hi, lineStart: anchored, lineEnd: anchored + h.oldLines.length, hunk: h });
        continue;
      }
    }

    // 3. Scope-narrowed or whole-file exact unique search (handles Codex `@@` and shifted unified hunks).
    let headerLine = -1;
    if (h.header) {
      // The unique line containing the header text narrows the scope; native indexOf finds candidates without
      // slicing every line. A second distinct containing line disables the scope, exactly as before.
      const starts = lineStartIndex();
      let pos = before.indexOf(h.header);
      if (pos !== -1) {
        let containing = lineContaining(starts, pos);
        for (pos = before.indexOf(h.header, pos + 1); pos !== -1; pos = before.indexOf(h.header, pos + 1)) {
          if (lineContaining(starts, pos) !== containing) { containing = -1; break; }
        }
        headerLine = containing;
      }
    }
    let count = 0;
    const firstHits: number[] = [];
    let afterCount = 0;
    let after = -1;
    let immediate = -1;
    for (const pos of matchingLines(before, lineStartIndex(), h.oldLines)) {
      count++;
      if (firstHits.length < 6) firstHits.push(pos);
      if (headerLine >= 0 && pos >= headerLine) {
        afterCount++;
        after = pos;
        if (pos === headerLine + 1) immediate = pos;
      }
    }
    if (count === 0) {
      throw new EditError(
        "NOT_FOUND",
        `Patch hunk #${hi + 1} could not be located in the file.` + suggestLines(before, h.oldLines.join("\n")),
      );
    }
    const at = count === 1 ? firstHits[0] : immediate >= 0 ? immediate : afterCount === 1 ? after : -1;
    if (at === -1) {
      const lineNums = firstHits.map((p) => p + 1).join(", ");
      throw new EditError("AMBIGUOUS_MATCH",
        `Patch hunk #${hi + 1} matched ${count} locations (lines ${lineNums}). Add more context lines.`);
    }
    matched.push({ index: hi, lineStart: at, lineEnd: at + h.oldLines.length, hunk: h });
  }

  matched.sort((a, b) => a.lineStart - b.lineStart || a.lineEnd - b.lineEnd || a.index - b.index);
  for (let i = 1; i < matched.length; i++) {
    const prev = matched[i - 1];
    const cur = matched[i];
    if (prev.lineEnd > cur.lineStart || (prev.lineStart === prev.lineEnd && cur.lineStart === cur.lineEnd && prev.lineStart === cur.lineStart)) {
      throw new EditError(
        "OVERLAPPING_EDITS",
        `Patch hunks #${prev.index + 1} and #${cur.index + 1} overlap in the original file.`,
      );
    }
  }

  const ranges: EditRange[] = [];
  const parts: string[] = [];
  let charPos = 0;

  for (const m of matched) {
    const { hunk, lineStart, lineEnd } = m;
    let start: number;
    let end: number;
    let text: string;

    if (lineStart === lineEnd) {
      // Pure insertion at lineStart (empty file or explicit `@@ -L,0 +... @@`).
      start = lineStart < spans.length ? spans.at(lineStart).start : before.length;
      end = start;
      const needsLeadEol = lineStart === spans.length && spans.length > 0 && !spans.at(spans.length - 1).hasEol;
      const trail = hunk.newNoNewlineAtEof && lineStart === spans.length ? "" : needsLeadEol ? "" : eol;
      text = hunk.newLines.length ? (needsLeadEol ? eol : "") + hunk.newLines.join(eol) + trail : "";
    } else {
      const firstSpan = spans.at(lineStart);
      const lastSpan = spans.at(lineEnd - 1);
      const touchesEof = lineEnd === spans.length;

      if (hunk.newLines.length === 0) {
        // Pure deletion of lines [lineStart..lineEnd).
        start = !lastSpan.hasEol && lineStart > 0 ? spans.at(lineStart - 1).bodyEnd : firstSpan.start;
        end = lastSpan.fullEnd;
        text = "";
      } else {
        start = firstSpan.start;
        end = lastSpan.fullEnd;
        let wantsTrail: boolean;
        if (!touchesEof) {
          wantsTrail = true;
        } else if (hunk.newNoNewlineAtEof) {
          wantsTrail = false;
        } else if (hunk.oldNoNewlineAtEof) {
          // Old lacked trailing newline, new did not mark No-newline -> adds trailing EOL.
          wantsTrail = true;
        } else {
          wantsTrail = lastSpan.hasEol;
        }
        text = hunk.newLines.join(eol) + (wantsTrail ? eol : "");
      }
    }

    if (start < charPos) {
      throw new EditError("OVERLAPPING_EDITS", `Patch hunk #${m.index + 1} overlaps a preceding hunk at the line boundary.`);
    }
    parts.push(before.slice(charPos, start), text);
    ranges.push({ index: m.index, start, end, text });
    charPos = end;
  }
  parts.push(before.slice(charPos));
  const after = parts.join("");
  assertNoMixedResult(after, kind, "Patch");
  return { before, after, ranges, changed: after !== before };
}

/** Inspect only the leading standard file headers, never hunk text or ordinary path labels. */
function requireExistingStandardPatch(lines: readonly string[]): void {
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  const git = lines[i]?.startsWith("diff --git ") ?? false;
  if (git) i++;
  while (i < lines.length) {
    const line = lines[i];
    if (git && (line.startsWith("rename from ") || line.startsWith("rename to "))) {
      throw new EditError("INVALID_INPUT", "Single-file edit does not support a Git rename; use the batch apply_patch tool.");
    }
    if (line.trim() === "" || line.startsWith("index ") ||
        (git && /^(?:old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index )/.test(line))) {
      i++;
      continue;
    }
    break;
  }
  const oldHeader = lines[i], newHeader = lines[i + 1];
  if (oldHeader?.startsWith("--- ") && newHeader?.startsWith("+++ ") &&
      [oldHeader, newHeader].some((line) => line.slice(4).split("\t", 1)[0] === "/dev/null")) {
    throw new EditError("INVALID_INPUT", "Single-file edit does not support a /dev/null create/delete header; use the batch apply_patch tool.");
  }
}

/**
 * Plan a single-file patch string in any of the three formats:
 * Aider SEARCH/REPLACE blocks, Codex single-file patch, or standard unified diff / bare hunks.
 */
export function planPatchEdits(before: string, patchText: string): PlannedText {
  assertValidText(patchText, "patch", true);
  if (!patchText.trim()) throw new EditError("INVALID_INPUT", "patch must be nonempty.");
  const unwrapped = unwrapOuterFence(patchText);

  // 1. Aider SEARCH/REPLACE blocks
  const srBlocks = parseSearchReplaceBlocks(unwrapped);
  if (srBlocks) return planEdits(before, srBlocks);

  // 2. Codex single-file `*** Begin Patch` wrapper
  const trimmed = unwrapped.trimStart();
  if (CODEX_BEGIN_RE.test(trimmed.split(/\r?\n/, 1)[0] ?? "")) {
    const ops = parseMultiFilePatch(unwrapped);
    if (ops.length !== 1 || ops[0].type !== "update") {
      throw new EditError("INVALID_INPUT", "Single-file edit patch must contain exactly one Update File entry; use apply_patch for multi-file patches.");
    }
    if (ops[0].moveTo) {
      throw new EditError("INVALID_INPUT", "Single-file edit does not support '*** Move to:'; use apply_patch instead.");
    }
    return ops[0].hashlines ? planHashlineEdits(before, ops[0].hashlines) : planHunks(before, ops[0].hunks);
  }

  // 3. Standard unified diff or bare `@@` hunks
  const lines = unwrapped.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  requireExistingStandardPatch(lines);
  const { hunks } = parseHunkLines(lines, 0, () => false);
  if (hunks.length === 0) {
    throw new EditError("INVALID_INPUT", "Patch contains no hunks.");
  }
  return planHunks(before, hunks);
}
