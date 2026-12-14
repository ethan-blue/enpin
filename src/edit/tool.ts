import { Type } from "typebox";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { createEditToolDefinition, generateDiffString, generateUnifiedPatch, renderDiff, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  capturePiEditSnapshot, checkEditAbort, commitPlanLocked, invalidatePathCaches, loadSnapshot, prepareEditOutput, withPathLock,
  type FileSnapshot, type ReadScope,
} from "../operations";
import { findNearestConfig, resolveFileRule } from "../config";
import { autoCommit, recordExternalWrite } from "../journal";
import { pushEncodingNote } from "../notify";
import { normalizePathKey } from "../path-key";
import type { NapiCoreSession, NapiDiffWindow } from "../native-napi";
import { renderEditPreview, type PreviewState } from "../edit-preview";
import { planEdits, planWholeFile, type EditReplacement, type PlannedText } from "./plan";
import { formatUpdatedHashlines, planHashlineEdits, type HashlineOp } from "./hashline";
import { planPatchEdits } from "./patch";
import { EditError, lineAt } from "./diagnostics";
import { resolveEditPath, resolveReadPathCompat } from "./paths";

export { resolveEditPath, resolveReadPathCompat };

const MAX_PREVIEWS = 8;
const DISPLAY_LIMIT = 32 * 1024;
const DIFF_CONTEXT = 4;
const WINDOW_PAD = 6;
const WINDOW_THRESHOLD = 16 * 1024;
const normalize = (text: string) => text.replace(/\r\n/g, "\n");

function countNewlines(text: string, from = 0, to = text.length): number {
  let n = 0;
  for (let p = text.indexOf("\n", from); p !== -1 && p < to; p = text.indexOf("\n", p + 1)) n++;
  return n;
}

interface DiffWindow {
  oldStartLine: number; // 1-based inclusive
  oldEndLine: number;   // 1-based inclusive
  newStartLine: number; // 1-based inclusive
  charStart: number;
  charEnd: number;
  reachesEof: boolean;
  ranges: PlannedText["ranges"][number][];
}

/**
 * Locate line-aligned windows around `plan.ranges` in a single zero-copy scan of `plan.before`.
 * Uses O(WINDOW_PAD) memory regardless of file size.
 */
function locateWindows(plan: PlannedText): { windows: DiffWindow[]; maxLines: number } {
  const src = plan.before;
  const len = src.length;
  const ranges = plan.ranges;

  // Ring buffer storing the char start offset of the last (WINDOW_PAD + 1) lines.
  const keep = WINDOW_PAD + 1;
  const recentStarts: number[] = [0];
  let curLine = 1;
  let lineStart = 0;

  const advanceTo = (targetOffset: number) => {
    while (lineStart <= targetOffset) {
      const nl = src.indexOf("\n", lineStart);
      if (nl === -1 || nl >= targetOffset) break;
      lineStart = nl + 1;
      curLine++;
      recentStarts.push(lineStart);
      if (recentStarts.length > keep) recentStarts.shift();
    }
  };

  const advanceLines = (count: number): { endOffset: number; endLine: number; eof: boolean } => {
    let rem = count;
    let p = lineStart;
    let l = curLine;
    while (true) {
      const nl = src.indexOf("\n", p);
      if (nl === -1) return { endOffset: len, endLine: l, eof: true };
      if (rem === 0) return { endOffset: nl + 1, endLine: l, eof: nl + 1 === len };
      p = nl + 1;
      l++;
      rem--;
    }
  };

  const rawWindows: Omit<DiffWindow, "newStartLine">[] = [];
  for (const r of ranges) {
    advanceTo(r.start);
    const backIdx = Math.max(0, recentStarts.length - 1 - WINDOW_PAD);
    const backSteps = recentStarts.length - 1 - backIdx;
    const wStartLine = curLine - backSteps;
    const wCharStart = recentStarts[backIdx];

    // If range ends right after a newline, the affected old line is the line containing r.end (or the preceding line if r.end === r.start).
    advanceTo(r.end);
    const tail = advanceLines(WINDOW_PAD);
    const prev = rawWindows[rawWindows.length - 1];
    // Merge windows whose untouched gap would be small enough to share context or touch in Diff.diffLines.
    if (prev && wStartLine <= prev.oldEndLine + DIFF_CONTEXT * 2 + 2) {
      prev.oldEndLine = Math.max(prev.oldEndLine, tail.endLine);
      prev.charEnd = Math.max(prev.charEnd, tail.endOffset);
      prev.reachesEof = prev.reachesEof || tail.eof;
      prev.ranges.push(r);
    } else {
      rawWindows.push({
        oldStartLine: wStartLine,
        oldEndLine: tail.endLine,
        charStart: wCharStart,
        charEnd: tail.endOffset,
        reachesEof: tail.eof,
        ranges: [r],
      });
    }
  }

  // Finish counting newlines to get exact total line counts for both before and after.
  const remainingNewlines = countNewlines(src, lineStart, len);
  const totalBeforeLines = curLine + remainingNewlines;
  let lineDelta = 0;
  const windows: DiffWindow[] = [];
  for (const w of rawWindows) {
    windows.push({ ...w, newStartLine: w.oldStartLine + lineDelta });
    for (const r of w.ranges) {
      lineDelta += countNewlines(r.text) - countNewlines(src, r.start, r.end);
    }
  }
  const totalAfterLines = totalBeforeLines + lineDelta;
  return { windows, maxLines: Math.max(totalBeforeLines, totalAfterLines) };
}

/**
 * Build diff and unified patch over only the changed windows of `plan`, producing output identical to
 * full-file `generateDiffString` + `generateUnifiedPatch` while avoiding O(file) copies and Myers diffs.
 */
export function buildWindowedEditDiff(file: string, plan: PlannedText) {
  const { windows, maxLines } = locateWindows(plan);
  const targetWidth = String(maxLines).length;
  const diffParts: string[] = [];
  const patchHunks: string[] = [];
  let firstChangedLine: number | undefined;
  let prevEndedWithEllipsis = false;
  let lastEmittedReachesEof = false;

  for (let wi = 0; wi < windows.length; wi++) {
    const w = windows[wi];
    const oldRaw = plan.before.slice(w.charStart, w.charEnd);
    const newChunks: string[] = [];
    let pos = w.charStart;
    for (const r of w.ranges) {
      newChunks.push(plan.before.slice(pos, r.start), r.text);
      pos = r.end;
    }
    newChunks.push(plan.before.slice(pos, w.charEnd));
    const oldWin = normalize(oldRaw);
    const newWin = normalize(newChunks.join(""));
    if (oldWin === newWin) continue;
    lastEmittedReachesEof = w.reachesEof;

    const oldOff = w.oldStartLine - 1;
    const newOff = w.newStartLine - 1;
    const winDiff = generateDiffString(oldWin, newWin, DIFF_CONTEXT);
    if (winDiff.firstChangedLine !== undefined && firstChangedLine === undefined) {
      firstChangedLine = winDiff.firstChangedLine + newOff;
    }

    if (winDiff.diff) {
      const lines = winDiff.diff.split("\n");
      const hasLeadingEllipsis = /^\s+\.\.\.$/.test(lines[0]);
      const hasTrailingEllipsis = /^\s+\.\.\.$/.test(lines[lines.length - 1]);
      if (diffParts.length === 0) {
        if (w.oldStartLine > 1 && !hasLeadingEllipsis) {
          diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
        }
      } else if (!prevEndedWithEllipsis && !hasLeadingEllipsis) {
        diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
      } else if (prevEndedWithEllipsis && hasLeadingEllipsis) {
        lines.shift();
      }
      for (const line of lines) {
        if (/^\s+\.\.\.$/.test(line)) {
          diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
          continue;
        }
        const m = /^([ +-])(\s*\d+) (.*)$/.exec(line);
        if (!m) {
          diffParts.push(line);
          continue;
        }
        const sign = m[1];
        const num = Number(m[2].trim()) + (sign === "+" ? newOff : oldOff);
        diffParts.push(`${sign}${String(num).padStart(targetWidth, " ")} ${m[3]}`);
      }
      prevEndedWithEllipsis = hasTrailingEllipsis;
    }

    const winPatch = generateUnifiedPatch(file, oldWin, newWin, DIFF_CONTEXT);
    const headerEnd = winPatch.indexOf("@@");
    if (headerEnd !== -1) {
      const body = winPatch.slice(headerEnd).replace(
        /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/gm,
        (_, a, aCount = "", b, bCount = "") => `@@ -${Number(a) + oldOff}${aCount} +${Number(b) + newOff}${bCount} @@`,
      );
      patchHunks.push(body);
    }
  }

  if (diffParts.length > 0 && !lastEmittedReachesEof && !prevEndedWithEllipsis) {
    diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
  }

  const diff = diffParts.join("\n");
  const patch = patchHunks.length ? `--- ${file}\n+++ ${file}\n${patchHunks.join("")}` : "";
  return {
    diff: diff.length <= DISPLAY_LIMIT ? diff : "Diff omitted: exceeds display limit.",
    patch: patch.length <= DISPLAY_LIMIT ? patch : "",
    firstChangedLine,
  };
}

export function buildDiffFromWindows(
  file: string,
  windows: readonly NapiDiffWindow[],
  maxLines: number,
  fallbackFirstChangedLine?: number,
) {
  if (windows.length === 0) {
    return {
      diff: fallbackFirstChangedLine !== undefined ? "Diff omitted: edited text exceeds display limit." : "",
      patch: "",
      firstChangedLine: fallbackFirstChangedLine,
    };
  }
  const targetWidth = String(Math.max(1, maxLines)).length;
  const diffParts: string[] = [];
  const patchHunks: string[] = [];
  let firstChangedLine: number | undefined;
  let prevEndedWithEllipsis = false;
  let lastEmittedReachesEof = false;

  for (const w of windows) {
    const oldWin = normalize(w.oldText);
    const newWin = normalize(w.newText);
    if (oldWin === newWin) continue;
    lastEmittedReachesEof = w.reachesEof;

    const oldOff = w.oldStartLine - 1;
    const newOff = w.newStartLine - 1;
    const winDiff = generateDiffString(oldWin, newWin, DIFF_CONTEXT);
    if (winDiff.firstChangedLine !== undefined && firstChangedLine === undefined) {
      firstChangedLine = winDiff.firstChangedLine + newOff;
    }

    if (winDiff.diff) {
      const lines = winDiff.diff.split("\n");
      const hasLeadingEllipsis = /^\s+\.\.\.$/.test(lines[0]);
      const hasTrailingEllipsis = /^\s+\.\.\.$/.test(lines[lines.length - 1]);
      if (diffParts.length === 0) {
        if (w.oldStartLine > 1 && !hasLeadingEllipsis) {
          diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
        }
      } else if (!prevEndedWithEllipsis && !hasLeadingEllipsis) {
        diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
      } else if (prevEndedWithEllipsis && hasLeadingEllipsis) {
        lines.shift();
      }
      for (const line of lines) {
        if (/^\s+\.\.\.$/.test(line)) {
          diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
          continue;
        }
        const m = /^([ +-])(\s*\d+) (.*)$/.exec(line);
        if (!m) {
          diffParts.push(line);
          continue;
        }
        const sign = m[1];
        const num = Number(m[2].trim()) + (sign === "+" ? newOff : oldOff);
        diffParts.push(`${sign}${String(num).padStart(targetWidth, " ")} ${m[3]}`);
      }
      prevEndedWithEllipsis = hasTrailingEllipsis;
    }

    const winPatch = generateUnifiedPatch(file, oldWin, newWin, DIFF_CONTEXT);
    const headerEnd = winPatch.indexOf("@@");
    if (headerEnd !== -1) {
      const body = winPatch.slice(headerEnd).replace(
        /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/gm,
        (_, a, aCount = "", b, bCount = "") => `@@ -${Number(a) + oldOff}${aCount} +${Number(b) + newOff}${bCount} @@`,
      );
      patchHunks.push(body);
    }
  }

  if (diffParts.length > 0 && !lastEmittedReachesEof && !prevEndedWithEllipsis) {
    diffParts.push(` ${"".padStart(targetWidth, " ")} ...`);
  }

  const diff = diffParts.join("\n");
  const patch = patchHunks.length ? `--- ${file}\n+++ ${file}\n${patchHunks.join("")}` : "";
  return {
    diff: diff.length <= DISPLAY_LIMIT ? diff : "Diff omitted: exceeds display limit.",
    patch: patch.length <= DISPLAY_LIMIT ? patch : "",
    firstChangedLine: firstChangedLine ?? fallbackFirstChangedLine,
  };
}

export function buildEditDiff(file: string, plan: PlannedText) {
  if (!plan.changed) return { diff: "", patch: "", firstChangedLine: undefined };
  const touched = plan.ranges.reduce((total, range) => total + range.end - range.start + range.text.length, 0);
  if (touched > DISPLAY_LIMIT) {
    return { diff: "Diff omitted: edited text exceeds display limit.", patch: "",
      firstChangedLine: lineAt(plan.before, plan.ranges[0].start) };
  }
  if (plan.before.length > WINDOW_THRESHOLD) {
    return buildWindowedEditDiff(file, plan);
  }
  const before = normalize(plan.before);
  const after = normalize(plan.after);
  const result = generateDiffString(before, after);
  const patch = generateUnifiedPatch(file, before, after);
  return {
    diff: result.diff.length <= DISPLAY_LIMIT ? result.diff : "Diff omitted: exceeds display limit.",
    patch: patch.length <= DISPLAY_LIMIT ? patch : "",
    firstChangedLine: result.firstChangedLine,
  };
}

const hashlineOpSchema = Type.Object({
  op: Type.String({ enum: ["replace", "delete", "insert_after", "insert_before"] }),
  start: Type.Optional(Type.String()),
  end: Type.Optional(Type.String()),
  anchor: Type.Optional(Type.String()),
  content: Type.Optional(Type.String()),
});

export const charsetEditSchema = Type.Object({
  path: Type.String(),
  edits: Type.Optional(
    Type.Array(
      Type.Object({
        oldText: Type.String(),
        newText: Type.String(),
      }),
      { description: "Exact unique Search/Replace" },
    ),
  ),
  hashlines: Type.Optional(Type.Array(hashlineOpSchema, { description: "<line>:<2-hex> line edits" })),
  patch: Type.Optional(Type.String({ description: "Unified/Codex/Aider patch" })),
  wholeFile: Type.Optional(Type.String({ description: "Full replacement" })),
});

export interface CharsetEditInput {
  path: string;
  edits?: EditReplacement[];
  hashlines?: HashlineOp[];
  patch?: string;
  wholeFile?: string;
}

type EditMode = "edits" | "hashlines" | "patch" | "wholeFile";

function selectPlanner(input: CharsetEditInput): { mode: EditMode; plan: (before: string) => PlannedText } {
  const modes: EditMode[] = [];
  if (input.edits !== undefined) modes.push("edits");
  if (input.hashlines !== undefined) modes.push("hashlines");
  if (input.patch !== undefined) modes.push("patch");
  if (input.wholeFile !== undefined) modes.push("wholeFile");
  if (modes.length === 0) {
    throw new EditError("INVALID_INPUT", "Provide exactly one of edits (Search/Replace), hashlines, patch, or wholeFile.");
  }
  if (modes.length > 1) {
    throw new EditError("INVALID_INPUT", `Only one edit mode may be provided per call (got ${modes.join(", ")}).`);
  }
  const mode = modes[0];
  if (mode === "edits") return { mode, plan: (before) => planEdits(before, input.edits!) };
  if (mode === "hashlines") return { mode, plan: (before) => planHashlineEdits(before, input.hashlines!) };
  if (mode === "patch") return { mode, plan: (before) => planPatchEdits(before, input.patch!) };
  return { mode, plan: (before) => planWholeFile(before, input.wholeFile!) };
}

function hasEditPayload(args: CharsetEditInput | undefined): boolean {
  if (!args) return false;
  return (
    (Array.isArray(args.edits) && args.edits.length > 0) ||
    (Array.isArray(args.hashlines) && args.hashlines.length > 0) ||
    (typeof args.patch === "string" && args.patch.length > 0) ||
    typeof args.wholeFile === "string"
  );
}

const MCP_ONLY_EDIT_FIELDS = ["dryRun", "expectedVersion", "expectedPlanVersion"] as const;
const MCP_ONLY_EDIT_MESSAGE =
  "Pi's local edit does not support dryRun, expectedVersion, or expectedPlanVersion. Use Enpin MCP edit on a server that advertises the requested field.";

function hasMcpOnlyEditField(input: unknown): boolean {
  return input !== null && typeof input === "object" &&
    MCP_ONLY_EDIT_FIELDS.some((field) => Object.hasOwn(input, field));
}

export function createCharsetEditDefinition(cwd: string, scope: ReadScope, napiCore?: NapiCoreSession) {
  const host = createEditToolDefinition(cwd);
  function coerceArrayArg(raw: unknown): unknown {
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object") return [parsed];
      } catch { /* Preserve invalid string so schema/planner reports a clear error. */ }
      return raw;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return [raw];
    }
    return raw;
  }

  function prepare(input: unknown): CharsetEditInput {
    if (hasMcpOnlyEditField(input)) throw new EditError("INVALID_INPUT", MCP_ONLY_EDIT_MESSAGE);
    if (!input || typeof input !== "object") return input as CharsetEditInput;
    const copy: Record<string, unknown> = { ...(input as Record<string, unknown>) };
    if ("file_path" in copy && copy.path === undefined) {
      copy.path = copy.file_path;
    }
    if (copy.hashlines !== undefined) {
      copy.hashlines = coerceArrayArg(copy.hashlines);
    }
    // Delegate to host.prepareArguments whenever legacy Search/Replace fields are used (ignoring explicit undefined keys).
    if (copy.hashlines === undefined && copy.patch === undefined && copy.wholeFile === undefined) {
      return (host.prepareArguments?.(copy) ?? copy) as CharsetEditInput;
    }
    return copy as unknown as CharsetEditInput;
  }
  async function compute(
    input: CharsetEditInput,
    load: () => Promise<FileSnapshot>,
    signal?: AbortSignal,
  ) {
    const { mode, plan } = selectPlanner(input);
    const snapshot = await load();
    checkEditAbort(signal);
    const prepared = prepareEditOutput(snapshot, plan(snapshot.text));
    return { mode, prepared, ...buildEditDiff(input.path, prepared.plan) };
  }
  type PreviewEntry = { key: string; epoch: number; result: ReturnType<typeof compute> };
  const previews = new Map<string, PreviewEntry>();
  const executed = new WeakSet<object>();
  // OMP-inspired Noop-Loop Guard: detects repeated identical no-op edits against the same file version & session epoch.
  const MAX_NOOP_ENTRIES = 256;
  const lastNoop = new Map<string, { key: string; version: string; epoch: number }>();
  const keyFor = (absolutePath: string, input: CharsetEditInput) =>
    JSON.stringify([absolutePath, input.edits, input.hashlines, input.patch, input.wholeFile]);
  return {
    ...host,
    description:
      "Edit one file (pick one mode): hashlines (preferred with <line>:<2-hex> anchors; returns updated anchors), edits (exact unique Search/Replace), patch (unified/Codex/Aider), or wholeFile.",
    promptSnippet: "Edit one file (hashlines, edits[], patch, wholeFile)",
    promptGuidelines: undefined,
    parameters: charsetEditSchema as unknown as typeof host.parameters,
    prepareArguments: prepare as unknown as typeof host.prepareArguments,
    async execute(toolCallId, input, signal, _onUpdate, context) {
      checkEditAbort(signal);
      const args = prepare(input);
      if (typeof args?.path !== "string") throw new EditError("INVALID_INPUT", "A file path is required.");
      const target = resolveEditPath(args.path, context?.cwd || cwd);
      const cached = previews.size > 0 ? previews.get(toolCallId) : undefined;
      let key: string | undefined;
      const getKey = () => (key ??= keyFor(target, args));
      const preview = cached && cached.key === getKey() ? cached : undefined;
      if (cached) previews.delete(toolCallId);
      const epoch = scope.epoch;
      // The native session selects a synchronous attempt or worker dispatch once per edit.
      if (
        napiCore?.isAvailable() &&
        !preview &&
        Array.isArray(args.edits) &&
        args.edits.length > 0 &&
        args.hashlines === undefined &&
        args.patch === undefined &&
        args.wholeFile === undefined
      ) {
        if (scope.epoch !== epoch) {
          throw new EditError("STALE_PLAN", "Session changed before execution; start a new edit.");
        }
        const normKey = normalizePathKey(target);
        const jsBaseline = scope.baselines.get(normKey);
        if (jsBaseline) {
          napiCore.syncBaselineIfNeeded(normKey, jsBaseline);
        }
        const req = {
          absPath: target,
          displayPath: args.path,
          edits: args.edits,
          windowPad: WINDOW_PAD,
        };
        let outcome;
        try {
          outcome = await napiCore.editExact(req, signal);
        } catch (err) {
          invalidatePathCaches(target);
          throw err;
        }
        if (outcome) {
          const status = outcome.changed ? "applied" : "unchanged";
          const { diff, patch, firstChangedLine } = !outcome.changed
            ? { diff: "", patch: "", firstChangedLine: undefined }
            : outcome.preformattedDiff !== undefined
              ? {
                  diff: outcome.preformattedDiff,
                  patch: outcome.preformattedPatch ?? "",
                  firstChangedLine: outcome.firstChangedLine,
                }
              : buildDiffFromWindows(args.path, outcome.diffWindows, outcome.maxLines, outcome.firstChangedLine);
          if (status === "applied") {
            if (scope.epoch === epoch) {
              scope.baselines.set(outcome.key, outcome.version);
              if (normKey !== outcome.key) scope.baselines.set(normKey, outcome.version);
            }
            if (outcome.undoId !== undefined) {
              const undoId = outcome.undoId;
              const baseDir = context?.cwd || cwd;
              recordExternalWrite({
                absPath: target,
                key: outcome.key,
                op: "edit",
                afterSha1: outcome.version,
                afterBytes: outcome.bytesOnDisk,
                beforeBytes: outcome.beforeBytes,
                external: {
                  undoId,
                  beforeBytes: outcome.beforeBytes,
                  clearJournal: () => napiCore.clearJournal(),
                  undo: async (dryRun, undoSignal) => {
                    try {
                      const undone = await napiCore.undo(
                        { target: `#${undoId}`, cwd: baseDir, dryRun },
                        undoSignal,
                      );
                      if (!undone || undone.length === 0) {
                        return { ok: false, reason: `Undo #${undoId} returned no items.` };
                      }
                      return {
                        ok: true,
                        action: undone[0].action,
                        restoredVersion: undone[0].restoredVersion ?? null,
                      };
                    } catch (e) {
                      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
                    }
                  },
                },
              });
            }
            if (outcome.autoCommit) {
              const found = await findNearestConfig(target);
              if (found?.config.autoCommit) {
                const rule = resolveFileRule(target, found);
                await autoCommit(target, rule, "edit", (note) => pushEncodingNote(target, note));
              }
            }
            lastNoop.delete(outcome.key);
            return {
              content: [{ type: "text", text: `Successfully replaced ${outcome.editCount} block(s) in ${args.path}.` }],
              details: { engine: "rust-napi" as const, diff, patch, firstChangedLine, status, mode: "edits" as const, noopLoop: false, editCount: outcome.editCount },
            };
          }
          const editKey = getKey();
          const prevNoop = lastNoop.get(outcome.key);
          const noopLoop = prevNoop?.key === editKey && prevNoop.version === outcome.version && prevNoop.epoch === epoch;
          if (lastNoop.size >= MAX_NOOP_ENTRIES && !lastNoop.has(outcome.key)) {
            const oldest = lastNoop.keys().next().value;
            if (oldest !== undefined) lastNoop.delete(oldest);
          }
          lastNoop.set(outcome.key, { key: editKey, version: outcome.version, epoch });
          const replyText = noopLoop
            ? `[NOOP_LOOP] Repeated identical no-op edit on ${args.path}; file already matches this state. Re-read or change your edit.`
            : `No changes needed in ${args.path}; file was not rewritten.`;
          return {
            content: [{ type: "text", text: replyText }],
            details: { engine: "rust-napi" as const, diff: "", patch: "", firstChangedLine: undefined, status, mode: "edits" as const, noopLoop, editCount: outcome.editCount },
          };
        }
      }

      const fallbackKey = getKey();
      const observed = preview ? undefined : capturePiEditSnapshot(target, scope);
      const fresh = () => loadSnapshot(target, scope, undefined, undefined, true);
      return withPathLock(target, async () => {
        checkEditAbort(signal);
        if (scope.epoch !== epoch || (preview && preview.epoch !== epoch)) {
          throw new EditError("STALE_PLAN", "Session changed before execution; start a new edit.");
        }
        const { mode, prepared, diff, patch, firstChangedLine } = preview
          ? await preview.result : await compute(args, observed ?? fresh, signal);
        await commitPlanLocked(prepared, scope, epoch, signal);
        if (prepared.plan.changed) napiCore?.invalidatePath(target);
        const status = prepared.plan.changed ? "applied" : "unchanged";
        const prevNoop = lastNoop.get(prepared.snapshot.key);
        let noopLoop = false;
        if (status === "applied") {
          lastNoop.delete(prepared.snapshot.key);
        } else {
          noopLoop = prevNoop?.key === fallbackKey && prevNoop.version === prepared.snapshot.version && prevNoop.epoch === epoch;
          if (lastNoop.size >= MAX_NOOP_ENTRIES && !lastNoop.has(prepared.snapshot.key)) {
            const oldest = lastNoop.keys().next().value;
            if (oldest !== undefined) lastNoop.delete(oldest);
          }
          lastNoop.set(prepared.snapshot.key, { key: fallbackKey, version: prepared.snapshot.version, epoch });
        }
        let replyText: string;
        if (status === "applied") {
          if (mode === "hashlines") {
            const upd = formatUpdatedHashlines(prepared.plan);
            const delta = upd.lineDelta ? `, Δ${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta} lines` : "";
            const header = `Updated ${args.path} (${prepared.plan.ranges.length} block(s)${delta}).`;
            const body = upd.lines.length
              ? `\n${upd.lines.join("\n")}${upd.omitted ? `\n... (+${upd.omitted} more lines)` : ""}`
              : "";
            replyText = header + body;
          } else {
            replyText = `Successfully replaced ${prepared.plan.ranges.length} block(s) in ${args.path}.`;
          }
        } else if (noopLoop) {
          replyText = `[NOOP_LOOP] Repeated identical no-op edit on ${args.path}; file already matches this state. Re-read or change your edit.`;
        } else {
          replyText = `No changes needed in ${args.path}; file was not rewritten.`;
        }
        return {
          content: [{ type: "text", text: replyText }],
          details: { diff, patch, firstChangedLine, status, mode, noopLoop, editCount: prepared.plan.ranges.length },
        };
      }, { signal });
    },
    renderCall(input, theme, context) {
      if (hasMcpOnlyEditField(input)) {
        if (context.toolCallId) previews.delete(context.toolCallId);
        // Mark any earlier asynchronous render stale; do not start a preview.
        const state = context.state;
        state.key = undefined;
        state.preview = undefined;
        state.pending = false;
        state.revision = (state.revision ?? 0) + 1;
        return new Text(theme.fg("error", MCP_ONLY_EDIT_MESSAGE), 0, 0);
      }
      const args = prepare(input);
      let target: string | undefined;
      if (typeof args?.path === "string") {
        try { target = resolveEditPath(args.path, context.cwd || cwd); } catch { /* Execute reports invalid paths. */ }
      }
      const key = target && hasEditPayload(args) ? keyFor(target, args) : undefined;
      return renderEditPreview(args?.path, key, async () => {
        if (executed.has(context.state) || !context.toolCallId ||
          (!previews.has(context.toolCallId) && previews.size >= MAX_PREVIEWS)) return {};
        const result = compute(args, () => loadSnapshot(target!, scope));
        previews.set(context.toolCallId, { key: key!, epoch: scope.epoch, result });
        try {
          return { diff: (await result).diff };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      }, theme, context);
    },
    renderResult(result, _options, theme, context) {
      executed.add(context.state);
      previews.delete(context.toolCallId);
      if (!context.isPartial) {
        const state = context.state;
        state.revision = (state.revision ?? 0) + 1;
        state.pending = false;
        state.preview = context.isError ? undefined : { diff: result.details?.diff };
      }
      const pad = "outputPad" in context && typeof context.outputPad === "number" ? context.outputPad : 1;
      const box = new Box(pad, 0, (text) => theme.bg(context.isError ? "toolErrorBg" : "toolSuccessBg", text));
      const summary = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      box.addChild(new Text(summary, 0, 0));
      if (!context.isError && context.expanded && result.details?.diff) {
        box.addChild(new Spacer(1));
        const rawArgs = context.args as unknown as { path?: unknown; file_path?: unknown } | undefined;
        const rawPath = typeof rawArgs?.path === "string"
          ? rawArgs.path
          : typeof rawArgs?.file_path === "string"
            ? rawArgs.file_path
            : undefined;
        let rendered = result.details.diff;
        try { rendered = renderDiff(result.details.diff, { filePath: rawPath }); } catch { /* Plain text fallback outside TUI. */ }
        box.addChild(new Text(rendered, 0, 0));
      }
      return box;
    },
  } satisfies ToolDefinition<typeof host.parameters, Parameters<NonNullable<typeof host.renderResult>>[0]["details"], PreviewState>;
}
