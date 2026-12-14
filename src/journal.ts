// Session undo journal, modelled on Aider's /undo: only writes this extension made in this session are
// undoable, and only while the file is unchanged since that write. Nothing here touches git history; the
// optional auto-commit is a separate, opt-in step that commits only the file this extension wrote.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { requirePlainStreams } from "./windows-streams";
import { access, lstat, mkdir, readFile, realpath, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { FileIdentity, ReadScope } from "./operations";
import { createHash } from "node:crypto";
import type { ResolvedConfig } from "./config";
import { CharsetFault, type FaultMetadata } from "./faults";

export type JournalOp = "write" | "edit" | "add" | "delete";

export interface ExternalUndoDelegate {
  readonly undoId: number;
  readonly beforeBytes: number | null;
  undo(dryRun: boolean, signal?: AbortSignal): Promise<{
    ok: true;
    action: "restored" | "removed";
    restoredVersion?: string | null;
  } | {
    ok: false;
    reason: string;
  }>;
  clearJournal?: () => void;
}

export interface JournalEntry {
  readonly id: number;
  /** Shared batch identifier for multi-file apply_patch commits so one /enpin-undo reverts the entire patch. */
  readonly batchId?: number;
  readonly op: JournalOp;
  readonly absPath: string;
  /** Canonical key, so a short (8.3) or differently cased spelling of the same file still matches. */
  readonly key: string;
  /** Bytes before the write; null when the write created the file, so undo removes it again. */
  readonly before: Buffer | null;
  /** Byte length before the write (available even for lightweight N-API backed entries). */
  readonly beforeBytes?: number | null;
  /** SHA-1 of bytes after the write; null when the operation deleted the file. */
  readonly afterSha1: string | null;
  /** Byte length after the write; null when deleted. Avoids pinning a second full buffer in heap. */
  readonly afterBytes: number | null;
  /** Recorded dev/ino identity immediately after writing/creating the file (null when deleted). */
  afterIdentity?: FileIdentity | null;
  readonly time: number;
  /** Optional native N-API undo delegate so undo runs in Rust without duplicating file bytes in JS heap. */
  readonly external?: ExternalUndoDelegate;
}

const MAX_ENTRIES = 64;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const entries: JournalEntry[] = [];
let journalBytes = 0;
let nextId = 1;
let nextBatchId = 1;

const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

/** Allocate a unique batch ID grouping all file mutations of one multi-file apply_patch execution. */
export function allocateBatchId(): number {
  return nextBatchId++;
}

function removeEntryAt(idx: number): void {
  const removed = entries.splice(idx, 1)[0];
  if (removed?.before) journalBytes -= removed.before.length;
}

function evictOldest(): void {
  const oldest = entries[0];
  if (!oldest) return;
  // Evict an older multi-file batch as one atomic unit whenever newer entries/batches exist,
  // so an older batch is never silently left half-undoable.
  if (oldest.batchId !== undefined) {
    const bid = oldest.batchId;
    if (entries.some((e) => e.batchId !== bid)) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].batchId === bid) removeEntryAt(i);
      }
      return;
    }
    // Single oversized batch exceeds the cap on its own: evict the oldest entry and strip batchId
    // from the remaining entries so they stay individually undoable without claiming whole-batch atomicity.
    removeEntryAt(0);
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].batchId === bid) {
        const { batchId: _dropped, ...rest } = entries[i];
        entries[i] = rest;
      }
    }
    return;
  }
  removeEntryAt(0);
}

/** Record a verified write/edit/add/delete so /enpin-undo can restore the previous state. */
export async function recordWrite(
  absPath: string,
  before: Buffer | null,
  after: Buffer | null,
  op: JournalOp,
  batchId?: number,
  expectedAfterIdentity?: FileIdentity | null,
): Promise<JournalEntry> {
  const { canonicalKey } = await import("./operations");
  let afterIdentity: FileIdentity | null = null;
  if (after !== null) {
    try {
      const st = await lstat(absPath, { bigint: true });
      if (st.isFile() && !st.isSymbolicLink() && (expectedAfterIdentity === undefined || st.nlink === 1n)) {
        afterIdentity = { dev: st.dev, ino: st.ino };
      }
    } catch { /* non-fatal only when no post-rename identity was requested */ }
  }
  if (expectedAfterIdentity !== undefined &&
      (!expectedAfterIdentity || !afterIdentity ||
       BigInt(expectedAfterIdentity.dev) !== BigInt(afterIdentity.dev) ||
       BigInt(expectedAfterIdentity.ino) !== BigInt(afterIdentity.ino))) {
    throw new CharsetFault("[VERIFY_FAILED; unknown] Replacement already ran, but the live target identity could not be verified. No undo entry was recorded.", {
      code: "WRITE_VERIFY_FAILED", category: "engine", phase: "verify", outcome: "uncertain",
      retryable: false, applied: false, verified: false, committed: false,
      actionHint: "Re-read and inspect the live target. Do not retry blindly; this edit has no undo entry.",
    });
  }
  const entry: JournalEntry = {
    id: nextId++,
    ...(batchId !== undefined ? { batchId } : {}),
    op,
    absPath,
    key: await canonicalKey(absPath),
    before,
    afterSha1: after ? sha1(after) : null,
    afterBytes: after ? after.length : null,
    afterIdentity,
    time: Date.now(),
  };
  entries.push(entry);
  if (before) journalBytes += before.length;
  // Enforce both entry-count and total-byte caps, always keeping at least the newest entry.
  while (entries.length > MAX_ENTRIES || (entries.length > 1 && journalBytes > MAX_JOURNAL_BYTES)) {
    evictOldest();
  }
  return entry;
}

/** Record a lightweight journal entry backed by the in-process Rust N-API undo store (zero JS buffer copy). */
export function recordExternalWrite(params: {
  absPath: string;
  key: string;
  op: JournalOp;
  afterSha1: string | null;
  afterBytes: number | null;
  beforeBytes: number | null;
  batchId?: number;
  external: ExternalUndoDelegate;
}): JournalEntry {
  const entry: JournalEntry = {
    id: nextId++,
    ...(params.batchId !== undefined ? { batchId: params.batchId } : {}),
    op: params.op,
    absPath: params.absPath,
    key: params.key,
    before: null,
    beforeBytes: params.beforeBytes,
    afterSha1: params.afterSha1,
    afterBytes: params.afterBytes,
    afterIdentity: null,
    time: Date.now(),
    external: params.external,
  };
  entries.push(entry);
  while (entries.length > MAX_ENTRIES || (entries.length > 1 && journalBytes > MAX_JOURNAL_BYTES)) {
    evictOldest();
  }
  return entry;
}

export function journalEntries(): readonly JournalEntry[] {
  return entries.slice().reverse();
}

export function clearJournal(): void {
  const seen = new Set<() => void>();
  for (const e of entries) {
    if (e.external?.clearJournal && !seen.has(e.external.clearJournal)) {
      seen.add(e.external.clearJournal);
      try { e.external.clearJournal(); } catch { /* non-fatal */ }
    }
  }
  entries.length = 0;
  journalBytes = 0;
}

export function journalMemoryBytes(): number {
  return journalBytes;
}

export interface UndoneItem {
  readonly entry: JournalEntry;
  readonly action: "restored" | "removed";
}

export type UndoResult =
  | { ok: true; dryRun?: boolean; entry: JournalEntry; action: "restored" | "removed"; entries?: readonly UndoneItem[]; batchId?: number }
  | {
      ok: false;
      dryRun?: boolean;
      reason: string;
      entry?: JournalEntry;
      batchId?: number;
      entries?: readonly UndoneItem[];
      fault?: FaultMetadata;
    };

export interface UndoIoSeam {
  readonly atomicReplace?: (absPath: string, bytes: Buffer, expectedPrevRaw?: Buffer | null) => Promise<void>;
  readonly unlink?: (absPath: string) => Promise<void>;
  readonly mkdir?: (dir: string, opts: { recursive: true }) => Promise<string | undefined>;
  readonly readFile?: (absPath: string) => Promise<Buffer>;
}

function findNewest(predicate: (entry: JournalEntry) => boolean): JournalEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (predicate(entries[i])) return entries[i];
  }
  return undefined;
}

type UndoSnapshot = { bytes: Buffer | null; identity: FileIdentity | null };

async function verifyEntriesForUndo(
  targets: readonly JournalEntry[],
): Promise<{ ok: true; snapshots: Map<number, UndoSnapshot> } | { ok: false; entry: JournalEntry; reason: string }> {
  const targetIds = new Set(targets.map((e) => e.id));
  const snapshots = new Map<number, UndoSnapshot>();

  for (const entry of targets) {
    const idx = entries.indexOf(entry);
    if (idx === -1) {
      return { ok: false, entry, reason: `写入记录 #${entry.id} 已不存在，未撤销：${entry.absPath}` };
    }
    // Reject out-of-order undo if a newer session write touched the same canonical file.
    for (let j = idx + 1; j < entries.length; j++) {
      if (!targetIds.has(entries[j].id) && entries[j].key === entry.key) {
        return {
          ok: false,
          entry,
          reason: `文件在 #${entry.id} 之后已有更新的写入记录 #${entries[j].id}，请先撤销更新的修改：${entry.absPath}`,
        };
      }
    }

    let lst: import("node:fs").BigIntStats | null = null;
    try {
      lst = await lstat(entry.absPath, { bigint: true });
    } catch (e) {
      if ((e as { code?: string })?.code !== "ENOENT") {
        return { ok: false, entry, reason: `无法检查文件状态，未撤销：${entry.absPath}（${(e as Error).message}）` };
      }
    }

    const { canonicalKey } = await import("./operations");
    if (!lst?.isSymbolicLink() && (await canonicalKey(entry.absPath).catch(() => null)) !== entry.key) {
      return { ok: false, entry, reason: `文件路径已改变，未撤销：${entry.absPath}` };
    }
    if (entry.afterSha1 === null) {
      if (lst !== null) {
        return { ok: false, entry, reason: `文件在删除后已被重新创建，未撤销：${entry.absPath}` };
      }
      snapshots.set(entry.id, { bytes: null, identity: null });
      continue;
    }

    if (lst === null) {
      return { ok: false, entry, reason: `文件在写入后已被删除，未撤销：${entry.absPath}` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, entry, reason: `路径已成为符号链接，未撤销：${entry.absPath}` };
    }
    if (!lst.isFile()) {
      return { ok: false, entry, reason: `路径已不是普通文件，未撤销：${entry.absPath}` };
    }
    if (lst.nlink > 1n) {
      return { ok: false, entry, reason: `文件存在 ${lst.nlink} 个硬链接，未撤销：${entry.absPath}` };
    }
    if ((lst.mode & 0o222n) === 0n) {
      return { ok: false, entry, reason: `文件当前为只读状态，未撤销：${entry.absPath}` };
    }
    try {
      await access(entry.absPath, constants.W_OK);
    } catch {
      return { ok: false, entry, reason: `文件当前不可写（只读或权限不足），未撤销：${entry.absPath}` };
    }
    if (entry.afterIdentity && (lst.dev !== BigInt(entry.afterIdentity.dev) || lst.ino !== BigInt(entry.afterIdentity.ino))) {
      return { ok: false, entry, reason: `文件身份（dev/ino）已被外部替换，未撤销：${entry.absPath}` };
    }

    let current: Buffer;
    try {
      current = await readFile(entry.absPath);
    } catch (e) {
      return { ok: false, entry, reason: `无法读取文件，未撤销：${entry.absPath}（${(e as Error).message}）` };
    }
    if (sha1(current) !== entry.afterSha1) {
      return { ok: false, entry, reason: `文件在写入后又有了修改（可能含未保存的工作），未撤销：${entry.absPath}` };
    }
    try {
      requirePlainStreams(entry.absPath);
    } catch (error) {
      return { ok: false, entry, reason: (error as Error).message };
    }
    snapshots.set(entry.id, { bytes: current, identity: { dev: lst.dev, ino: lst.ino } });
  }

  return { ok: true, snapshots };
}

/**
 * Atomically pre-validate and revert one or more journal entries (in reverse chronological order so
 * a move's source is restored before its destination is removed) under sorted deadlock-free path locks.
 */
async function executeUndoEntries(
  targets: readonly JournalEntry[],
  scope: ReadScope,
  batchId?: number,
  io?: UndoIoSeam,
  dryRun = false,
  signal?: AbortSignal,
): Promise<UndoResult> {
  if (targets.length === 0) {
    return {
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      ...(batchId !== undefined ? { batchId } : {}),
      reason: "本会话还没有可撤销的写入。",
      fault: {
        code: "NOT_FOUND",
        category: "input",
        phase: "rollback",
        outcome: "not_applied",
        retryable: false,
        applied: false,
        actionHint: "No undoable writes exist in this session.",
      },
    };
  }
  if (signal?.aborted) {
    return {
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      ...(batchId !== undefined ? { batchId } : {}),
      reason: "[CANCELLED; not_applied] Undo cancelled before lock acquisition.",
      fault: {
        code: "CANCELLED",
        category: "conflict",
        phase: "rollback",
        outcome: "not_applied",
        retryable: false,
        applied: false,
        actionHint: "Retry undo if still desired.",
      },
    };
  }
  if (targets.length === 1 && targets[0].external && !io) {
    const entry = targets[0];
    const external = targets[0].external;
    const idx = entries.indexOf(entry);
    if (idx === -1) {
      return {
        ok: false,
        ...(dryRun ? { dryRun: true } : {}),
        entry,
        reason: `写入记录 #${entry.id} 已不存在，未撤销：${entry.absPath}`,
      };
    }
    for (let j = idx + 1; j < entries.length; j++) {
      if (entries[j].key === entry.key) {
        return {
          ok: false,
          ...(dryRun ? { dryRun: true } : {}),
          entry,
          reason: `文件在 #${entry.id} 之后已有更新的写入记录 #${entries[j].id}，请先撤销更新的修改：${entry.absPath}`,
        };
      }
    }
    const extRes = await external.undo(dryRun, signal);
    if (!extRes.ok) {
      return {
        ok: false,
        ...(dryRun ? { dryRun: true } : {}),
        entry,
        reason: extRes.reason,
        fault: {
          code: "CONFLICT",
          category: "conflict",
          phase: "rollback",
          outcome: "not_applied",
          retryable: false,
          applied: false,
          actionHint: "Inspect the file and session journal before retrying undo.",
        },
      };
    }
    if (!dryRun) {
      const liveIdx = entries.indexOf(entry);
      if (liveIdx !== -1) removeEntryAt(liveIdx);
      if (extRes.action === "removed") {
        scope.baselines.delete(entry.key);
      } else if (extRes.restoredVersion) {
        scope.baselines.set(entry.key, extRes.restoredVersion);
      } else {
        scope.baselines.delete(entry.key);
      }
    }
    return {
      ok: true,
      ...(dryRun ? { dryRun: true } : {}),
      entry,
      action: extRes.action,
      entries: [{ entry, action: extRes.action }],
      ...(batchId !== undefined ? { batchId } : {}),
    };
  }
  // Lazy imports keep operations.ts free of a cycle back into this module.
  const ops = await import("./operations");
  const { assertSafeRegularFileForDelete, invalidatePathCaches, rememberObserved, withPathLocks } = ops;
  const doUnlink = io?.unlink ?? unlink;
  const doMkdir = io?.mkdir ?? mkdir;
  const doReadFile = io?.readFile ?? readFile;

  return withPathLocks(targets.map((e) => e.absPath), async () => {
    if (signal?.aborted) {
      return {
        ok: false,
        ...(dryRun ? { dryRun: true } : {}),
        ...(batchId !== undefined ? { batchId } : {}),
        reason: "[CANCELLED; not_applied] Undo cancelled before execution.",
        fault: {
          code: "CANCELLED",
          category: "conflict",
          phase: "rollback",
          outcome: "not_applied",
          retryable: false,
          applied: false,
          actionHint: "Retry undo if still desired.",
        },
      };
    }
    const check = await verifyEntriesForUndo(targets);
    if (!check.ok) {
      return {
        ok: false,
        ...(dryRun ? { dryRun: true } : {}),
        entry: check.entry,
        ...(batchId !== undefined ? { batchId } : {}),
        reason: check.reason,
        fault: {
          code: "CONFLICT",
          category: "conflict",
          phase: "rollback",
          outcome: "not_applied",
          retryable: false,
          applied: false,
          actionHint: "Inspect the file and session journal before retrying undo.",
        },
      };
    }
    if (dryRun) {
      const planned: UndoneItem[] = targets.map((entry) => ({
        entry,
        action: entry.before === null ? "removed" : "restored",
      }));
      return {
        ok: true,
        dryRun: true,
        entry: planned[0].entry,
        action: planned[0].action,
        entries: planned,
        ...(batchId !== undefined ? { batchId } : {}),
      };
    }

    const done: UndoneItem[] = [];
    for (const entry of targets) {
      if (signal?.aborted) {
        const partial = done.length > 0 ? `（已撤销 ${done.length} 项：${done.map((d) => path.basename(d.entry.absPath)).join(", ")}）` : "";
        return {
          ok: false,
          entry,
          ...(batchId !== undefined ? { batchId } : {}),
          ...(done.length > 0 ? { entries: done } : {}),
          reason: `[CANCELLED] 撤销已取消${partial}。`,
          fault: {
            code: "CANCELLED",
            category: "conflict",
            phase: "rollback",
            outcome: done.length > 0 ? "uncertain" : "not_applied",
            retryable: false,
            applied: done.length > 0,
            verified: false,
            committed: false,
            ...(done.length > 0 ? { completedCount: done.length } : {}),
            ...(batchId !== undefined ? { batchId } : {}),
            actionHint: done.length > 0
              ? "Partial undo already ran before cancellation; inspect disk and remaining journal entries before retrying."
              : "Retry undo if still desired.",
          },
        };
      }
      const { bytes: current, identity } = check.snapshots.get(entry.id)!;
      let identityConflict = false;
      try {
        if (entry.before === null) {
          // Last-moment regular-file identity & exact-byte check immediately before unlinking created file.
          if (current !== null) {
            await assertSafeRegularFileForDelete(entry.absPath, current, entry.afterIdentity ?? undefined);
          }
          await doUnlink(entry.absPath);
        } else {
          await doMkdir(path.dirname(entry.absPath), { recursive: true });
          // Byte comparison alone cannot detect a different file with identical contents.
          // Revalidate the original preflight identity in the last pre-rename guard,
          // including native retries; restoring a deletion still expects an absent path.
          const guard = identity ? async () => {
            const latest = await lstat(entry.absPath, { bigint: true }).catch(() => null);
            if (!latest?.isFile() || latest.isSymbolicLink() || latest.nlink !== 1n ||
                (latest.mode & 0o222n) === 0n ||
                latest.dev !== BigInt(identity.dev) || latest.ino !== BigInt(identity.ino)) {
              identityConflict = true;
              throw new Error(`Target identity or file type changed before undo: ${entry.absPath}`);
            }
          } : undefined;
          if (io?.atomicReplace) await io.atomicReplace(entry.absPath, entry.before, current);
          else await ops.atomicReplace(entry.absPath, entry.before, current, guard);
        }
      } catch (error) {
        invalidatePathCaches(entry.absPath);
        const partial = done.length > 0 ? `（已撤销 ${done.map((d) => path.basename(d.entry.absPath)).join(", ")}）` : "";
        return {
          ok: false,
          entry,
          ...(batchId !== undefined ? { batchId } : {}),
          ...(done.length > 0 ? { entries: done } : {}),
          reason: identityConflict
            ? `[CONFLICT] Undo did not replace this target: ${(error as Error).message}${partial}`
            : `恢复失败${partial}，磁盘状态未确认，请手动检查：${(error as Error).message}`,
          fault: {
            code: identityConflict ? "CONFLICT" : "ROLLBACK_FAILED",
            category: identityConflict ? "conflict" : "io",
            phase: "rollback",
            outcome: done.length > 0 ? "uncertain" : "not_applied",
            retryable: false,
            applied: done.length > 0,
            verified: false,
            committed: false,
            ...(done.length > 0 ? { completedCount: done.length } : {}),
            ...(batchId !== undefined ? { batchId } : {}),
            actionHint: "Inspect affected files and remaining journal entries before retrying.",
          },
        };
      }
      const after = entry.before === null ? null : await doReadFile(entry.absPath).catch(() => null);
      const absent = entry.before === null && await lstat(entry.absPath).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
      if (entry.before === null ? !absent : !after || !after.equals(entry.before)) {
        invalidatePathCaches(entry.absPath);
        const partial = done.length > 0 ? `（已撤销 ${done.map((d) => path.basename(d.entry.absPath)).join(", ")}）` : "";
        return {
          ok: false,
          entry,
          ...(batchId !== undefined ? { batchId } : {}),
          ...(done.length > 0 ? { entries: done } : {}),
          reason: `恢复后回读与写入前的内容不一致${partial}，请手动检查：${entry.absPath}`,
          fault: {
            code: "ROLLBACK_FAILED",
            category: "engine",
            phase: "verify",
            outcome: "uncertain",
            retryable: false,
            applied: true,
            verified: false,
            committed: false,
            completedCount: done.length,
            ...(batchId !== undefined ? { batchId } : {}),
            actionHint: "Read-back mismatch after undo replacement; inspect disk state manually.",
          },
        };
      }
      // Keep caches and observed version in step with disk so the next read/edit/grep sees the restored state.
      invalidatePathCaches(entry.absPath);
      if (entry.before !== null) await rememberObserved(entry.absPath, entry.before, scope);
      else scope.baselines.delete(entry.key);
      const idx = entries.indexOf(entry);
      if (idx !== -1) removeEntryAt(idx);
      if (entry.before !== null) {
        // Atomic replacement allocates a fresh inode; refresh the immediately preceding journal entry's
        // expected identity so chained session undos succeed while external unlink+recreate is still rejected.
        const prev = findNewest((e) => e.key === entry.key);
        if (prev && prev.afterSha1 === sha1(entry.before)) {
          try {
            const st = await lstat(entry.absPath, { bigint: true });
            prev.afterIdentity = st.isFile() ? { dev: st.dev, ino: st.ino } : null;
          } catch {
            prev.afterIdentity = null;
          }
        }
      }
      done.push({ entry, action: entry.before === null ? "removed" : "restored" });
    }

    return {
      ok: true,
      entry: done[0].entry,
      action: done[0].action,
      entries: done,
      ...(batchId !== undefined ? { batchId } : {}),
    };
  }, { signal });
}

/** Atomically revert (or dry-run preview) every file operation belonging to one multi-file apply_patch batch. */
export async function undoBatch(batchId: number, scope: ReadScope, io?: UndoIoSeam, dryRun = false, signal?: AbortSignal): Promise<UndoResult> {
  const batchEntries: JournalEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].batchId === batchId) batchEntries.push(entries[i]);
  }
  if (batchEntries.length === 0) {
    return {
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      batchId,
      reason: `没有找到批次 B${batchId} 的写入记录。`,
      fault: {
        code: "NOT_FOUND",
        category: "input",
        phase: "rollback",
        outcome: "not_applied",
        retryable: false,
        applied: false,
        actionHint: "Check available batch IDs before retrying undo.",
      },
    };
  }
  return executeUndoEntries(batchEntries, scope, batchId, io, dryRun, signal);
}

/** Revert (or dry-run preview) a specific journal entry by its exact sequence ID. */
export async function undoById(id: number, scope: ReadScope, io?: UndoIoSeam, dryRun = false, signal?: AbortSignal): Promise<UndoResult> {
  const entry = entries.find((e) => e.id === id);
  if (!entry) {
    return {
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      reason: `没有序号为 ${id} 的写入记录。`,
      fault: {
        code: "NOT_FOUND",
        category: "input",
        phase: "rollback",
        outcome: "not_applied",
        retryable: false,
        applied: false,
        actionHint: "Check available journal IDs before retrying undo.",
      },
    };
  }
  return executeUndoEntries([entry], scope, undefined, io, dryRun, signal);
}

async function findNewestByPath(target: string, cwd: string): Promise<JournalEntry | undefined> {
  if (entries.length === 0) return undefined;
  const resolved = path.resolve(cwd, target);
  // Skip canonical key lookup when the leaf path itself is a symlink so an externally replaced
  // symlink cannot alias onto a newer journal entry of its symlink target.
  const lst = await lstat(resolved).catch(() => null);
  let wanted: string | null = null;
  if (!lst?.isSymbolicLink()) {
    // A different spelling of the same file (short 8.3 name, case, directory junction) resolves to the same key.
    const { canonicalKey } = await import("./operations");
    wanted = await canonicalKey(resolved).catch(() => null);
  }
  const exact = findNewest((e) => path.resolve(e.absPath) === resolved);
  // A retargeted junction must not redirect undo to another file's journal.
  if (!wanted || (exact && exact.key !== wanted)) return exact;
  return findNewest((e) => e.key === wanted);
}

/**
 * Undo (or dry-run preview) the most recent write (or entire apply_patch batch), a named batch (`batch:<id>` / `b<id>`),
 * a specific entry (`#<id>` / `<id>`), or the most recent write to one path.
 * Guards mirror Aider's: any file changed, missing, symlinked, or read-only causes refusal without mutating disk.
 */
export async function undoWrite(
  target: string | undefined,
  cwd: string,
  scope: ReadScope,
  opts?: { dryRun?: boolean; signal?: AbortSignal },
): Promise<UndoResult> {
  const dryRun = opts?.dryRun === true;
  const signal = opts?.signal;
  if (!target) {
    const newest = entries.at(-1);
    if (!newest) {
      return {
        ok: false,
        ...(dryRun ? { dryRun: true } : {}),
        reason: "本会话还没有可撤销的写入。",
        fault: {
          code: "NOT_FOUND",
          category: "input",
          phase: "rollback",
          outcome: "not_applied",
          retryable: false,
          applied: false,
          actionHint: "No undoable writes exist in this session.",
        },
      };
    }
    if (newest.batchId !== undefined) return undoBatch(newest.batchId, scope, undefined, dryRun, signal);
    return executeUndoEntries([newest], scope, undefined, undefined, dryRun, signal);
  }
  const explicitBatch = /^batch:(\d+)$/i.exec(target);
  if (explicitBatch) return undoBatch(Number(explicitBatch[1]), scope, undefined, dryRun, signal);

  const byHashId = /^#(\d+)$/.exec(target);
  if (byHashId) return undoById(Number(byHashId[1]), scope, undefined, dryRun, signal);

  // Prefer an exact journaled file path before shorthand `b<id>` / bare `<id>` so files literally named
  // `b1` or `12` are never shadowed (explicit `batch:<id>` and `#<id>` always target IDs directly).
  const pathEntry = await findNewestByPath(target, cwd);
  if (pathEntry) return executeUndoEntries([pathEntry], scope, undefined, undefined, dryRun, signal);

  const shortBatch = /^b(\d+)$/i.exec(target);
  if (shortBatch) return undoBatch(Number(shortBatch[1]), scope, undefined, dryRun, signal);

  const bareId = /^(\d+)$/.exec(target);
  if (bareId) return undoById(Number(bareId[1]), scope, undefined, dryRun, signal);

  return {
    ok: false,
    ...(dryRun ? { dryRun: true } : {}),
    reason: `没有找到对 ${target} 的写入记录。`,
    fault: {
      code: "NOT_FOUND",
      category: "input",
      phase: "rollback",
      outcome: "not_applied",
      retryable: false,
      applied: false,
      actionHint: "Check the path or undo ID and retry.",
    },
  };
}

const workTreeDirs = new Map<string, boolean>();
// Serialize git index mutations per working tree to prevent concurrent `.git/index.lock` collisions.
const gitQueues = new Map<string, Promise<void>>();

function withGitLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = gitQueues.get(repoKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const guard = next.then(() => undefined, () => undefined);
  gitQueues.set(repoKey, guard);
  return next.finally(() => {
    if (gitQueues.get(repoKey) === guard) gitQueues.delete(repoKey);
  });
}

async function resolveGitRelative(absPath: string, topLevel: string): Promise<string> {
  let target = absPath;
  try {
    target = await realpath(absPath);
  } catch {
    // Deleted file: resolve parent directory realpath so 8.3 short names / junctions still match toplevel.
    try {
      target = path.join(await realpath(path.dirname(absPath)), path.basename(absPath));
    } catch {
      target = path.resolve(absPath);
    }
  }
  return path.relative(topLevel, target).replace(/\\/g, "/");
}

async function insideWorkTree(dir: string): Promise<boolean> {
  const cached = workTreeDirs.get(dir);
  if (cached !== undefined) return cached;
  const inside = await new Promise<boolean>((resolve) => {
    execFile("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, windowsHide: true, timeout: 5000 }, (err, stdout) => {
      resolve(!err && stdout.trim() === "true");
    });
  });
  if (workTreeDirs.size > 500) workTreeDirs.clear();
  workTreeDirs.set(dir, inside);
  return inside;
}

function git(dir: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd: dir, windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout);
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

export interface AutoCommitResult {
  readonly committed: boolean;
  readonly skippedReason?: string;
  readonly error?: string;
}

interface SavedIndexEntry {
  readonly mode: string;
  readonly oid: string;
  readonly stage: string;
}

async function readIndexStageEntries(topLevel: string, relatives: readonly string[]): Promise<Map<string, SavedIndexEntry>> {
  const out = await git(topLevel, ["--literal-pathspecs", "ls-files", "-z", "--stage", "--", ...relatives]);
  const map = new Map<string, SavedIndexEntry>();
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab === -1) continue;
    const meta = rec.slice(0, tab).split(" ");
    const file = rec.slice(tab + 1);
    if (meta.length >= 3 && meta[2] === "0") {
      map.set(file, { mode: meta[0], oid: meta[1], stage: meta[2] });
    }
  }
  return map;
}

async function findPreStagedTargets(topLevel: string, relatives: readonly string[]): Promise<string[]> {
  const out = await git(topLevel, ["--literal-pathspecs", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--", ...relatives]);
  const preStaged: string[] = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const file = entry.slice(3);
    // Rename/copy entries consume an extra NUL-terminated source path.
    if (x === "R" || x === "C") i++;
    // Non-space, non-'?' index status means the user already staged changes on this target file.
    if (x !== " " && x !== "?") {
      preStaged.push(file);
    }
  }
  return preStaged;
}

async function restoreIndexEntries(
  topLevel: string,
  relatives: readonly string[],
  saved: Map<string, SavedIndexEntry>,
): Promise<void> {
  const toRemove: string[] = [];
  const toRestore: string[] = [];
  for (const rel of relatives) {
    const prev = saved.get(rel);
    if (!prev) {
      toRemove.push(rel);
    } else {
      toRestore.push(`${prev.mode} ${prev.oid} 0\t${rel}\0`);
    }
  }
  if (toRemove.length > 0) {
    await git(topLevel, ["--literal-pathspecs", "rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...toRemove]).catch(() => undefined);
  }
  if (toRestore.length > 0) {
    await git(topLevel, ["update-index", "-z", "--index-info"], toRestore.join("")).catch(() => undefined);
  }
}

/**
 * Opt-in Aider-style auto-commit: stage and commit only the exact literal file(s) this extension touched,
 * preserving other staged work, skipping files that already have user-staged changes (partial staging),
 * and restoring exact pre-commit index entries if git commit / pre-commit hooks fail.
 * Serialized per repo to avoid `.git/index.lock` races. Failures become notices; the file write already succeeded.
 */
export async function autoCommitBatch(
  absPaths: readonly string[],
  rule: ResolvedConfig | null,
  op: JournalOp | "patch",
  notify: (note: string) => void,
): Promise<AutoCommitResult> {
  if (!rule?.autoCommit || absPaths.length === 0) return { committed: false };
  const dir = path.dirname(absPaths[0]);
  try {
    if (!(await insideWorkTree(dir))) {
      const msg = `autoCommit 已启用，但 ${dir} 不在 git 工作树内，未提交。`;
      notify(msg);
      return { committed: false, skippedReason: msg };
    }
    const rawTop = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
    const topLevel = await realpath(rawTop).catch(() => path.resolve(rawTop));
    return await withGitLock(topLevel, async (): Promise<AutoCommitResult> => {
      const relatives: string[] = [];
      const seen = new Set<string>();
      for (const p of absPaths) {
        const rel = await resolveGitRelative(p, topLevel);
        if (!rel || rel.startsWith("..")) continue;
        if (!seen.has(rel)) {
          seen.add(rel);
          relatives.push(rel);
        }
      }
      if (relatives.length === 0) return { committed: false };

      // Protect user's existing partial/manual staging on any target path: never silently overwrite or swallow it.
      const preStaged = await findPreStagedTargets(topLevel, relatives);
      if (preStaged.length > 0) {
        const msg = `autoCommit 已跳过（文件已存在用户暂存改动，已保留原暂存区未修改）：${preStaged.join(", ")}`;
        notify(msg);
        return { committed: false, skippedReason: msg };
      }

      const savedIndex = await readIndexStageEntries(topLevel, relatives);
      // `--literal-pathspecs` prevents glob expansion on filenames containing `[` `]` `*` `?`.
      await git(topLevel, ["--literal-pathspecs", "add", "-A", "--", ...relatives]);
      const subject = relatives.length === 1
        ? `enpin: ${op} ${relatives[0]}`
        : `enpin: ${op} ${relatives.length} files (${relatives.slice(0, 3).join(", ")}${relatives.length > 3 ? ", ..." : ""})`;
      try {
        await git(topLevel, ["--literal-pathspecs", "commit", "-q", "-m", subject, "--", ...relatives]);
        return { committed: true };
      } catch (commitErr) {
        // Commit/hook failed: restore target index entries cleanly without touching other staged files or working tree.
        await restoreIndexEntries(topLevel, relatives, savedIndex);
        throw commitErr;
      }
    });
  } catch (error) {
    const errMsg = (error as Error).message;
    notify(`autoCommit 提交 ${absPaths.length === 1 ? path.basename(absPaths[0]) : `${absPaths.length} 个文件`} 失败（磁盘写入已成功，暂存区已恢复）：${errMsg}`);
    return { committed: false, error: errMsg };
  }
}

export async function autoCommit(
  absPath: string,
  rule: ResolvedConfig | null,
  op: JournalOp,
  notify: (note: string) => void,
): Promise<AutoCommitResult> {
  return autoCommitBatch([absPath], rule, op, notify);
}

export const UNDO_USAGE = `用法: /enpin-undo [list | b<批次号> | #<序号> | <路径>]
不带参数撤销本会话最近一次写入（若为 apply_patch 批次则整批原子撤销）。
文件在写入后若有新改动或已被删除，拒绝撤销且不修改磁盘。只记录本扩展在本会话中的 write / edit / apply_patch。`;
