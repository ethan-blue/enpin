// Pure, Pi-independent multi-file `apply_patch` engine shared by Pi's apply_patch tool and enpin-mcp.
// Enforces all-or-nothing pre-flight validation before any disk mutation and acquires path locks in sorted order.
import { requirePlainStreams } from "../windows-streams";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import * as path from "node:path";
import {
  afterWrite,
  assertSafeRegularFileForDelete,
  atomicReplace,
  canonicalKey,
  checkEditAbort,
  commitPlanLocked,
  loadSnapshot,
  prepareEditWithPlan,
  prepareNewFileWrite,
  verifyWritten,
  withPathLocks,
  type FileSnapshot,
  type PreparedEdit,
  type ReadScope,
} from "../operations";
import { CharsetFault, isCharsetFault } from "../faults";
import { allocateBatchId, autoCommitBatch, recordWrite } from "../journal";
import type { ResolvedConfig } from "../config";
import { drainEncodingNotes, notesToSuffix, pushEncodingNote } from "../notify";
import { EditError, lineAt } from "./diagnostics";
import { formatUpdatedHashlines, planHashlineEdits } from "./hashline";
import { planEdits, type PlannedText } from "./plan";
import { parseMultiFilePatch, planHunks } from "./patch";
import { resolveEditPath } from "./paths";

export interface ApplyPatchFileResult {
  readonly action: "added" | "updated" | "unchanged" | "deleted" | "moved";
  readonly path: string;
  readonly movedTo?: string;
  readonly diff?: string;
}

export interface ApplyPatchDetails {
  readonly files: readonly ApplyPatchFileResult[];
  readonly batchId?: number;
  readonly committed?: boolean;
  readonly commitSkippedReason?: string;
  readonly commitError?: string;
}

type PreparedPatchOp =
  | { readonly kind: "add"; readonly displayPath: string; readonly absPath: string; readonly key: string; readonly prepared: Awaited<ReturnType<typeof prepareNewFileWrite>> }
  | { readonly kind: "delete"; readonly displayPath: string; readonly absPath: string; readonly snapshot: FileSnapshot }
  | { readonly kind: "update"; readonly displayPath: string; readonly absPath: string; readonly prepared: PreparedEdit; readonly diff: string; readonly isHashline: boolean }
  | { readonly kind: "move"; readonly displayPath: string; readonly moveToDisplay: string; readonly absPath: string; readonly destAbsPath: string; readonly destKey: string; readonly prepared: PreparedEdit; readonly diff: string; readonly isHashline: boolean };

/** Lightweight zero-dependency unified diff summary used when no Pi TUI diff renderer is supplied. */
export function compactRangeDiff(plan: PlannedText): string {
  if (!plan.changed || plan.ranges.length === 0) return "";
  const out: string[] = [];
  for (const r of plan.ranges.slice(0, 12)) {
    const startLine = lineAt(plan.before, r.start);
    const oldLines = plan.before.slice(r.start, r.end).replace(/\r\n/g, "\n").split("\n");
    const newLines = r.text.replace(/\r\n/g, "\n").split("\n");
    out.push(`@@ -${startLine},${oldLines.length} +${startLine},${newLines.length} @@`);
    for (const l of oldLines.slice(0, 12)) out.push(`-${l}`);
    for (const l of newLines.slice(0, 12)) out.push(`+${l}`);
  }
  return out.join("\n");
}

export interface ExecuteApplyPatchOptions {
  /** Optional map of target file paths (relative to cwd or absolute) to expected SHA-1 versions (or "absent" for new targets). */
  readonly expectedVersions?: Readonly<Record<string, string>>;
  /** Optional logical caller identifier for per-caller read-receipt isolation on a shared MCP dispatcher. */
  readonly callerId?: string;
}

async function assertPathAbsent(absPath: string, expectAbsentConflict = false): Promise<void> {
  try {
    await lstat(absPath);
    throw new EditError(
      expectAbsentConflict ? "STALE_VERSION" : "INVALID_INPUT",
      expectAbsentConflict
        ? `Expected absent file, but target already exists: ${absPath}. Re-read before retrying.`
        : `Destination path already exists: ${absPath}`,
    );
  } catch (e) {
    if (e instanceof EditError) throw e;
    if ((e as { code?: string })?.code !== "ENOENT") {
      throw new EditError("UNSUPPORTED_FILE", `Cannot inspect destination ${absPath}: ${String(e)}`);
    }
  }
}

function plannerForPatchOp(op: Extract<ReturnType<typeof parseMultiFilePatch>[number], { type: "update" }>) {
  if (op.hashlines) {
    return (before: string) =>
      op.hashlines!.length ? planHashlineEdits(before, op.hashlines!) : { before, after: before, ranges: [], changed: false };
  }
  if (op.searchReplace) return (before: string) => planEdits(before, op.searchReplace!);
  return (before: string) => planHunks(before, op.hunks);
}

/** Execute a multi-file patch with all-or-nothing pre-flight validation and deadlock-free path locking. */
export async function executeApplyPatch(
  cwd: string,
  patchText: string,
  scope: ReadScope,
  signal?: AbortSignal,
  formatDiff: (displayPath: string, plan: PlannedText) => string = (_p, plan) => compactRangeDiff(plan),
  opts?: ExecuteApplyPatchOptions,
): Promise<{ text: string; details: ApplyPatchDetails }> {
  checkEditAbort(signal);
  const rawOps = parseMultiFilePatch(patchText);
  const expectedByKey = new Map<string, string>();
  if (opts?.expectedVersions) {
    for (const [rawKey, rawVer] of Object.entries(opts.expectedVersions)) {
      if (typeof rawVer !== "string" || !rawVer.trim()) {
        throw new EditError("INVALID_INPUT", `expectedVersions[${rawKey}] must be a non-empty SHA-1 string or "absent".`);
      }
      const canon = await canonicalKey(resolveEditPath(rawKey, cwd));
      const trimmed = rawVer.trim();
      const prev = expectedByKey.get(canon);
      if (prev !== undefined && prev !== trimmed) {
        throw new EditError("INVALID_INPUT", `Conflicting expectedVersions entries resolve to the same path: ${rawKey}`);
      }
      expectedByKey.set(canon, trimmed);
    }
  }
  const resolvedPaths: string[] = [];
  const resolvedOps = rawOps.map((op) => {
    const absPath = resolveEditPath(op.path, cwd);
    resolvedPaths.push(absPath);
    if (op.type === "update" && op.moveTo) {
      const destAbsPath = resolveEditPath(op.moveTo, cwd);
      resolvedPaths.push(destAbsPath);
      return { op, absPath, destAbsPath };
    }
    return { op, absPath, destAbsPath: undefined };
  });

  const seenTargets = new Set<string>();
  for (const { absPath, destAbsPath } of resolvedOps) {
    const k = await canonicalKey(absPath);
    if (seenTargets.has(k)) throw new EditError("INVALID_INPUT", `Patch targets the same path more than once: ${absPath}`);
    seenTargets.add(k);
    if (destAbsPath) {
      const dk = await canonicalKey(destAbsPath);
      if (seenTargets.has(dk)) throw new EditError("INVALID_INPUT", `Patch destination conflicts with another target in the same patch: ${destAbsPath}`);
      seenTargets.add(dk);
    }
  }

  const epoch = scope.epoch;
  return withPathLocks(resolvedPaths, async () => {
    checkEditAbort(signal);
    if (scope.epoch !== epoch) throw new EditError("STALE_PLAN", "Session changed before apply_patch execution.");

    const staged: PreparedPatchOp[] = [];
    const preflightErrors: { path: string; error: unknown }[] = [];
    for (const { op, absPath, destAbsPath } of resolvedOps) {
      checkEditAbort(signal);
      try {
        const key = await canonicalKey(absPath);
        const expectedVer = expectedByKey.get(key);
        if (op.type === "add") {
          if (expectedVer !== undefined && expectedVer !== "absent") {
            throw new EditError("STALE_VERSION", `Expected version ${expectedVer} does not match absent target ${absPath}.`);
          }
          await assertPathAbsent(absPath, expectedVer === "absent");
          const prepared = await prepareNewFileWrite(absPath, op.content);
          staged.push({ kind: "add", displayPath: op.path, absPath, key, prepared });
        } else if (op.type === "delete") {
          const snapshot = await loadSnapshot(absPath, scope, expectedVer, opts?.callerId);
          requirePlainStreams(snapshot.absPath);
          staged.push({ kind: "delete", displayPath: op.path, absPath: snapshot.absPath, snapshot });
        } else if (destAbsPath) {
          const destKey = await canonicalKey(destAbsPath);
          const destExpectedVer = expectedByKey.get(destKey);
          if (destExpectedVer !== undefined && destExpectedVer !== "absent") {
            throw new EditError("STALE_VERSION", `Expected version ${destExpectedVer} does not match absent destination ${destAbsPath}.`);
          }
          await assertPathAbsent(destAbsPath, destExpectedVer === "absent");
          const prepared = await prepareEditWithPlan(absPath, plannerForPatchOp(op), scope, expectedVer, opts?.callerId);
          requirePlainStreams(prepared.snapshot.absPath);
          const diff = formatDiff(op.moveTo!, prepared.plan);
          staged.push({
            kind: "move", displayPath: op.path, moveToDisplay: op.moveTo!,
            absPath: prepared.snapshot.absPath, destAbsPath, destKey,
            prepared, diff, isHashline: !!op.hashlines,
          });
        } else {
          const prepared = await prepareEditWithPlan(absPath, plannerForPatchOp(op), scope, expectedVer, opts?.callerId);
          if (prepared.plan.changed) requirePlainStreams(prepared.snapshot.absPath);
          const diff = formatDiff(op.path, prepared.plan);
          staged.push({ kind: "update", displayPath: op.path, absPath: prepared.snapshot.absPath, prepared, diff, isHashline: !!op.hashlines });
        }
      } catch (err) {
        preflightErrors.push({ path: op.path, error: err });
      }
    }
    if (preflightErrors.length === 1) {
      const { path: p, error } = preflightErrors[0];
      if (resolvedOps.length > 1) {
        if (error instanceof EditError) {
          const prefix = `[${error.code}; ${error.commitState}] `;
          const body = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
          throw new EditError(error.code, `${p}: ${body}`, error.commitState);
        }
        if (isCharsetFault(error)) {
          const prefixMatch = error.message.match(/^(\[[^\]]+\]\s*)/);
          const message = prefixMatch
            ? `${prefixMatch[1]}${p}: ${error.message.slice(prefixMatch[1].length)}`
            : `${p}: ${error.message}`;
          throw new CharsetFault(message, error.fault);
        }
      }
      throw error;
    }
    if (preflightErrors.length > 1) {
      const first = preflightErrors[0].error;
      const code = first instanceof EditError ? first.code : "INVALID_INPUT";
      const summary = preflightErrors.slice(0, 8).map(({ path: p, error }) => `- ${p}: ${error instanceof Error ? error.message : String(error)}`).join("\n");
      const more = preflightErrors.length > 8 ? `\n... (${preflightErrors.length - 8} more file errors)` : "";
      throw new EditError(code, `Pre-flight failed for ${preflightErrors.length} file(s); zero files modified:\n${summary}${more}`);
    }

    const batchId = allocateBatchId();
    const results: ApplyPatchFileResult[] = [];
    const summaryLines: string[] = [];
    const committedLabels: string[] = [];
    const autoCommitPaths: string[] = [];
    let autoCommitRule: ResolvedConfig | null = null;
    const trackCommit = (rule: ResolvedConfig | null, ...paths: string[]) => {
      if (rule?.autoCommit) {
        autoCommitRule ??= rule;
        autoCommitPaths.push(...paths);
      }
    };

    try {
      for (const item of staged) {
        checkEditAbort(signal);
        if (item.kind === "update") {
          await commitPlanLocked(item.prepared, scope, epoch, signal, undefined, true, batchId);
          const action = item.prepared.plan.changed ? "updated" : "unchanged";
          results.push({ action, path: item.displayPath, diff: item.diff });
          if (action === "updated") {
            committedLabels.push(`M ${item.displayPath}`);
            trackCommit(item.prepared.snapshot.rule, item.absPath);
          }
          if (item.isHashline && item.prepared.plan.changed) {
            const upd = formatUpdatedHashlines(item.prepared.plan, 8, 400);
            const delta = upd.lineDelta ? ` (Δ${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            summaryLines.push(`M ${item.displayPath}${delta}${upd.lines.length ? "\n  " + upd.lines.join("\n  ") : ""}`);
          } else {
            summaryLines.push(`${action === "updated" ? "M" : "="} ${item.displayPath}`);
          }
        } else if (item.kind === "add") {
          const { plan, g1, bytes, text, bomLen, provenLossless } = item.prepared;
          for (const w of plan.warnings) pushEncodingNote(item.absPath, w);
          if (g1.note) pushEncodingNote(item.absPath, g1.note);
          await mkdir(path.dirname(item.absPath), { recursive: true });
          await atomicReplace(item.absPath, bytes, null, undefined, signal);
          await recordWrite(item.absPath, null, bytes, "add", batchId);
          committedLabels.push(`A ${item.displayPath}`);
          if (plan.rule && plan.rule.verifyWrite !== false) {
            const problem = await verifyWritten(item.absPath, bytes, text, g1.encoding, plan.rule, bomLen, provenLossless);
            if (problem) throw new EditError("VERIFY_FAILED", `Post-write verification failed for ${item.displayPath}: ${problem}`, "unknown");
          }
          trackCommit(plan.rule, item.absPath);
          afterWrite(item.absPath, bytes, scope, item.key, epoch, opts?.callerId);
          results.push({ action: "added", path: item.displayPath });
          summaryLines.push(`A ${item.displayPath}`);
        } else if (item.kind === "delete") {
          await assertSafeRegularFileForDelete(item.absPath, item.snapshot.raw, item.snapshot.identity);
          checkEditAbort(signal);
          await unlink(item.absPath);
          await recordWrite(item.absPath, item.snapshot.raw, null, "delete", batchId);
          committedLabels.push(`D ${item.displayPath}`);
          trackCommit(item.snapshot.rule, item.absPath);
          afterWrite(item.absPath, null, scope, item.snapshot.key, epoch, opts?.callerId);
          results.push({ action: "deleted", path: item.displayPath });
          summaryLines.push(`D ${item.displayPath}`);
        } else {
          const { snapshot, bytes } = item.prepared;
          await assertSafeRegularFileForDelete(item.absPath, snapshot.raw, snapshot.identity);
          await mkdir(path.dirname(item.destAbsPath), { recursive: true });
          await atomicReplace(item.destAbsPath, bytes, null, undefined, signal);
          if (snapshot.rule.verifyWrite !== false) {
            const problem = await verifyWritten(item.destAbsPath, bytes, item.prepared.plan.after, snapshot.encoding, snapshot.rule, snapshot.bomLength, true);
            if (problem) throw new EditError("VERIFY_FAILED", `Post-write verification failed for moved destination ${item.moveToDisplay}: ${problem}`, "unknown");
          } else {
            const written = await readFile(item.destAbsPath).catch(() => null);
            if (!written?.equals(bytes)) throw new EditError("VERIFY_FAILED", `Post-write verification failed for moved destination ${item.moveToDisplay}.`, "unknown");
          }
          await recordWrite(item.destAbsPath, null, bytes, "add", batchId);
          afterWrite(item.destAbsPath, bytes, scope, item.destKey, epoch, opts?.callerId);
          const destLabelIdx = committedLabels.length;
          committedLabels.push(`A ${item.moveToDisplay}`);
          // Re-verify source identity, regular-file type, permissions, and exact bytes immediately before unlinking.
          try {
            await assertSafeRegularFileForDelete(item.absPath, snapshot.raw, snapshot.identity);
          } catch {
            throw new EditError(
              "STALE_PLAN",
              `Source file changed externally during move; preserved modified source ${item.displayPath} without deleting it.`,
              "unknown",
            );
          }
          checkEditAbort(signal);
          await unlink(item.absPath);
          await recordWrite(item.absPath, snapshot.raw, null, "delete", batchId);
          committedLabels[destLabelIdx] = `R ${item.displayPath} -> ${item.moveToDisplay}`;
          trackCommit(snapshot.rule, item.absPath, item.destAbsPath);
          afterWrite(item.absPath, null, scope, snapshot.key, epoch, opts?.callerId);
          results.push({ action: "moved", path: item.displayPath, movedTo: item.moveToDisplay, diff: item.diff });
          if (item.isHashline && item.prepared.plan.changed) {
            const upd = formatUpdatedHashlines(item.prepared.plan, 8, 400);
            const delta = upd.lineDelta ? ` (Δ${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            summaryLines.push(`R ${item.displayPath} -> ${item.moveToDisplay}${delta}${upd.lines.length ? "\n  " + upd.lines.join("\n  ") : ""}`);
          } else {
            summaryLines.push(`R ${item.displayPath} -> ${item.moveToDisplay}`);
          }
        }
      }
    } catch (error) {
      if (committedLabels.length > 0) {
        const baseMsg = error instanceof Error ? error.message : String(error);
        const faultCode = isCharsetFault(error)
          ? error.code
          : error instanceof EditError
            ? error.toFaultMetadata().code
            : "WRITE_FAILED";
        throw new CharsetFault(
          `Partial commit (${committedLabels.length} completed: ${committedLabels.join(", ")}; use /enpin-undo b${batchId} to revert): ${baseMsg}`,
          {
            code: faultCode,
            category: faultCode === "CANCELLED" || faultCode === "STALE_VERSION" || faultCode === "STALE_READ" ? "conflict" : "io",
            phase: "commit",
            outcome: "uncertain",
            retryable: false,
            applied: true,
            verified: false,
            committed: false,
            completedCount: committedLabels.length,
            batchId,
            actionHint: `Partial multi-file patch already modified ${committedLabels.length} file(s). Re-read affected files or inspect undo batch b${batchId}; do not blindly replay the whole patch.`,
          },
        );
      }
      throw error;
    }

    let commitRes: { committed: boolean; skippedReason?: string; error?: string } = { committed: false };
    if (autoCommitPaths.length > 0 && autoCommitRule) {
      commitRes = await autoCommitBatch(autoCommitPaths, autoCommitRule, "patch", (note) => pushEncodingNote(autoCommitPaths[0], note));
    }

    const collectedNotes: string[] = [];
    for (const p of resolvedPaths) {
      for (const n of drainEncodingNotes(p)) {
        if (collectedNotes.length < 6 && !collectedNotes.includes(n)) collectedNotes.push(n);
      }
    }
    const suffix = notesToSuffix(collectedNotes);
    return {
      text: `Applied patch to ${results.length} file(s):\n${summaryLines.join("\n")}${suffix}`,
      details: {
        files: results,
        ...(committedLabels.length > 0 ? { batchId } : {}),
        committed: commitRes.committed,
        ...(commitRes.skippedReason ? { commitSkippedReason: commitRes.skippedReason } : {}),
        ...(commitRes.error ? { commitError: commitRes.error } : {}),
      },
    };
  }, { signal });
}
