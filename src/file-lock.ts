// Cooperative same-user cross-process file lock for enpin write/edit/patch/maintenance/undo critical sections.
// - Resolves deepest existing ancestor via realpath so directory aliases share one canonical lock key even for new files.
// - Acquires multi-file locks in strict sorted canonical-key order; rejects recursive and out-of-order nesting loudly.
// - Uses an atomic exclusive single-file `wx` claim at the exact v0.1.11 `<root>/<hash>.lock` path so legacy directory
//   claims and new single-file claims mutually exclude one another during upgrades; NEVER steals locks blindly by age.
// - On Windows a named kernel mutex precedes the claim. `WAIT_ABANDONED` (the previous owning thread terminated while
//   holding it) permits removing exactly one stale claim that was written under that mutex (`"mutex": true`, foreign pid).
// - Closes batch claim descriptors before invoking callbacks, checks AbortSignal while waiting, and verifies owner bytes
//   plus exact 64-bit BigInt (dev, ino) before unlinking on release.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { CharsetFault } from "./faults";
import { normalizePathKey } from "./path-key";

interface WinKernelMutexApi {
  createMutexW(sa: null, initialOwner: number, name: string): number | bigint;
  waitForSingleObject(handle: number | bigint, ms: number): number;
  releaseMutex(handle: number | bigint): number;
  closeHandle(handle: number | bigint): number;
}

let cachedWinMutexApi: WinKernelMutexApi | null | undefined;

function loadWinKernelMutexApi(): WinKernelMutexApi | null {
  if (process.platform !== "win32") return null;
  if (cachedWinMutexApi !== undefined) return cachedWinMutexApi;
  try {
    const ffi = createRequire(import.meta.url)("koffi");
    const kernel = ffi.load("kernel32.dll");
    cachedWinMutexApi = {
      createMutexW: kernel.func("intptr_t __stdcall CreateMutexW(void *, int, str16)"),
      waitForSingleObject: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
      releaseMutex: kernel.func("int __stdcall ReleaseMutex(intptr_t)"),
      closeHandle: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    };
  } catch {
    cachedWinMutexApi = null;
  }
  return cachedWinMutexApi;
}

function kernelMutexNameForKey(root: string, canonicalKey: string): string {
  const rootHash = sha256Hex(normalizePathKey(root)).slice(0, 16);
  const keyHash = sha256Hex(canonicalKey).slice(0, 32);
  return `Local\\pi-charset-lock-v2-${rootHash}-${keyHash}`;
}

interface HeldWinKernelMutex {
  readonly handle: number | bigint;
  /** `WAIT_ABANDONED`: the kernel reports the previous owning thread terminated without releasing the mutex. */
  readonly abandoned: boolean;
}

async function acquireWinKernelMutex(
  root: string,
  canonicalKey: string,
  deadline: number,
  timeoutMs: number,
  claimBasename: string,
  signal?: AbortSignal,
): Promise<HeldWinKernelMutex | null> {
  const api = loadWinKernelMutexApi();
  if (!api) return null;
  const h = api.createMutexW(null, 0, kernelMutexNameForKey(root, canonicalKey));
  if (!h || h === 0 || h === 0n) return null;
  let backoff = 2;
  for (;;) {
    if (signal?.aborted) {
      api.closeHandle(h);
      throw new CharsetFault("[CANCELLED; not_applied] Operation cancelled while waiting for cooperative file lock.", {
        code: "CANCELLED",
        category: "conflict",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Retry the operation if it should still be applied.",
      });
    }
    // Non-blocking poll (0ms) so the Node event loop stays responsive and honors AbortSignal.
    const wait = api.waitForSingleObject(h, 0);
    if (wait === 0 /* WAIT_OBJECT_0 */ || wait === 0x80 /* WAIT_ABANDONED */) {
      return { handle: h, abandoned: wait === 0x80 };
    }
    if (wait !== 0x102 /* WAIT_TIMEOUT */) {
      api.closeHandle(h);
      return null;
    }
    if (Date.now() >= deadline) {
      api.closeHandle(h);
      throw new CharsetFault(
        `[LOCK_BUSY; not_applied] Timed out after ${timeoutMs}ms waiting for cooperative lock (${claimBasename}). ` +
          `Another enpin process may be writing.`,
        {
          code: "LOCK_BUSY",
          category: "conflict",
          phase: "validate",
          outcome: "not_applied",
          retryable: true,
          actionHint: "Retry shortly once the concurrent enpin writer completes.",
        },
      );
    }
    const waitMs = Math.min(backoff, Math.max(1, deadline - Date.now()));
    await sleep(waitMs);
    backoff = Math.min(40, Math.round(backoff * 1.6));
  }
}

function releaseWinKernelMutex(handle: number | bigint | null | undefined): void {
  if (!handle || handle === 0 || handle === 0n) return;
  const api = loadWinKernelMutexApi();
  if (!api) return;
  try {
    api.releaseMutex(handle);
  } finally {
    api.closeHandle(handle);
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const inProcessQueues = new Map<string, Promise<void>>();
const heldLockStack = new AsyncLocalStorage<readonly string[]>();
const ensuredLockRoots = new Set<string>();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function getLockTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  const envVal = Number((process.env.ENPIN_LOCK_TIMEOUT_MS ?? process.env.PI_CHARSET_LOCK_TIMEOUT_MS));
  if (Number.isFinite(envVal) && envVal > 0) return envVal;
  return DEFAULT_LOCK_TIMEOUT_MS;
}

/** Mirror of Rust `os_user_tag()` so Node and Rust hash the same lock root. */
export function lockUserTag(userInfo: () => { username: string; uid: number }): string {
  try {
    const info = userInfo();
    return `${info.username}:${info.uid}`;
  } catch {
    // No passwd entry (e.g. Docker `--user 1000:1000` without /etc/passwd): Rust reports `uid:<uid>`.
    // Windows reports uid -1 and Rust falls back to the USERNAME environment variable.
    return typeof process.getuid === "function"
      ? `uid:${process.getuid()}`
      : `${process.env.USERNAME || "user"}:-1`;
  }
}

/** Lock root for a user tag; Rust derives the identical `pi-charset-locks-<digest16>` directory. */
export function crossProcessLockRootForTag(userTag: string): string {
  return path.join(os.tmpdir(), `pi-charset-locks-${sha256Hex(userTag).slice(0, 16)}`);
}

export function getCrossProcessLockRoot(): string {
  const override = process.env.ENPIN_LOCK_DIR ?? process.env.PI_CHARSET_LOCK_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return crossProcessLockRootForTag(lockUserTag(() => os.userInfo()));
}

/**
 * Resolve the deepest existing ancestor via `realpath` and re-attach remaining normalized segments.
 * Prevents simple directory symlink/junction/case aliases from splitting lock keys for new or existing paths.
 */
export async function canonicalLockPath(absPath: string): Promise<string> {
  let cur = path.resolve(absPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(absPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export async function canonicalLockKey(absPath: string): Promise<string> {
  return normalizePathKey(await canonicalLockPath(absPath));
}

/** Exact claim path shared with official v0.1.11 directory claims so old and new processes mutually exclude. */
export function lockDirPathForKey(canonicalKey: string): string {
  const hash = sha256Hex(canonicalKey).slice(0, 32);
  return path.join(getCrossProcessLockRoot(), `${hash}.lock`);
}

export const lockClaimPathForKey = lockDirPathForKey;

interface LockOwnerRecord {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
  /** Present only when the Windows kernel mutex was held while writing this claim. */
  readonly mutex?: true;
}

/** Subset of `LockOwnerRecord` read back from disk; fields the recovery check does not trust are ignored. */
interface ParsedLockOwnerRecord {
  readonly pid: number;
  readonly mutex?: boolean;
}

function parseLockOwnerRecord(bytes: Buffer): ParsedLockOwnerRecord | null {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid)) return null;
    return { pid: record.pid, ...(record.mutex === true ? { mutex: true } : {}) };
  } catch {
    return null;
  }
}

/** A claim qualifies only when written under the kernel mutex for another pid; our own pid is never removed. */
function isAbandonedMutexClaim(record: ParsedLockOwnerRecord | null): boolean {
  return record?.mutex === true && record.pid > 0 && record.pid !== process.pid;
}

/**
 * Remove one stale claim left by a writer that terminated while owning the Windows kernel mutex (WAIT_ABANDONED).
 * Requires a regular single-link file whose record says `"mutex": true` for another pid; legacy records, symlinks,
 * hard links, directories, and our own pid are never removed, so a live claim can never be stolen.
 */
async function removeAbandonedMutexClaim(claimPath: string): Promise<void> {
  const MAX_RECORD_BYTES = 4096n;
  let inspected: import("node:fs").BigIntStats;
  try {
    const st = await lstat(claimPath, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size <= 0n || st.size > MAX_RECORD_BYTES) return;
    if (!isAbandonedMutexClaim(parseLockOwnerRecord(await readFile(claimPath)))) return;
    inspected = st;
  } catch {
    return; // Absent or unreadable: the normal claim loop reports any contention.
  }
  // Re-verify identity and timestamps immediately before unlinking so a concurrently replaced claim survives.
  const current = await lstat(claimPath, { bigint: true }).catch(() => null);
  if (!current || current.dev !== inspected.dev || current.ino !== inspected.ino || current.size !== inspected.size ||
      current.mtimeNs !== inspected.mtimeNs || current.ctimeNs !== inspected.ctimeNs) return;
  await unlink(claimPath).catch(() => undefined);
}

interface HeldOsLock {
  readonly claimPath: string;
  readonly ownerBytes: Buffer;
  readonly pin?: import("node:fs/promises").FileHandle;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly kernelMutex?: number | bigint | null;
}

function validateTrustedLockRoot(root: string, st: import("node:fs").BigIntStats): void {
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CharsetFault(`[LOCK_INVARIANT_FAILED; not_applied] Lock root is not a real directory: ${root}`, {
      code: "LOCK_INVARIANT_FAILED",
      category: "engine",
      phase: "validate",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Verify ENPIN_LOCK_DIR / temp lock root is a private directory owned by the current user.",
    });
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && st.uid !== BigInt(process.getuid())) {
      throw new CharsetFault(`[LOCK_INVARIANT_FAILED; not_applied] Lock root is not owned by the current user: ${root}`, {
        code: "LOCK_INVARIANT_FAILED",
        category: "engine",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Use a private lock directory owned by the current OS user.",
      });
    }
    if ((st.mode & 0o002n) !== 0n) {
      throw new CharsetFault(`[LOCK_INVARIANT_FAILED; not_applied] Lock root is world-writable: ${root}`, {
        code: "LOCK_INVARIANT_FAILED",
        category: "engine",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Restrict permissions on the lock root directory (e.g. chmod 700).",
      });
    }
  }
}

/** Cache root directory creation while always re-validating the live root's type, ownership, and permissions. */
async function ensureTrustedLockRoot(root: string): Promise<void> {
  if (!ensuredLockRoots.has(root)) {
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  let st: import("node:fs").BigIntStats;
  try {
    st = await lstat(root, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    ensuredLockRoots.delete(root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    st = await lstat(root, { bigint: true });
  }
  validateTrustedLockRoot(root, st);
  ensuredLockRoots.add(root);
}

// A single-key claim pins its file identity so a later file cannot reuse its inode.
// Batches close descriptors before callbacks and use a fresh token for each claim.
const PROCESS_EPOCH_MS = Date.now();
const PROCESS_NONCE = randomBytes(12).toString("hex");

async function acquireOsLockClaim(
  canonicalKey: string,
  pinIdentity: boolean,
  signal?: AbortSignal,
  timeoutMsOverride?: number,
): Promise<HeldOsLock> {
  const root = getCrossProcessLockRoot();
  await ensureTrustedLockRoot(root);
  const claimPath = lockClaimPathForKey(canonicalKey);
  const token = pinIdentity ? createHash("sha256").update(`${process.pid}:${PROCESS_NONCE}:${canonicalKey}`).digest("hex").slice(0, 24) : randomBytes(12).toString("hex");
  const timeoutMs = getLockTimeoutMs(timeoutMsOverride);
  const deadline = Date.now() + timeoutMs;
  // The disk claim remains mandatory for clients without the Windows mutex API.
  const kernelMutex = await acquireWinKernelMutex(
    root,
    canonicalKey,
    deadline,
    timeoutMs,
    path.basename(claimPath),
    signal,
  );
  // WAIT_ABANDONED is kernel proof that the previous mutex owner terminated abnormally. A claim tagged "mutex":true
  // is unlinked before that mutex is released, so it is stale once the owner is gone. Recover it exactly once instead
  // of waiting for LOCK_BUSY; legacy records and normally acquired mutexes never trigger removal.
  if (kernelMutex?.abandoned) await removeAbandonedMutexClaim(claimPath);
  const kernelHandle = kernelMutex?.handle ?? null;
  let backoff = 2;

  try {
  for (;;) {
    if (signal?.aborted) {
      throw new CharsetFault("[CANCELLED; not_applied] Operation cancelled while waiting for cooperative file lock.", {
        code: "CANCELLED",
        category: "conflict",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Retry the operation if it should still be applied.",
      });
    }
    try {
      // Single atomic exclusive file claim at `<root>/<hash>.lock` mutually excludes both new `wx` claims
      // and legacy v0.1.11 `mkdir` claims at the exact same directory entry.
      const fh = await open(claimPath, pinIdentity && process.platform === "win32" ? "wx+" : "wx", 0o600);
      const record: LockOwnerRecord = {
        pid: process.pid,
        token,
        createdAt: PROCESS_EPOCH_MS,
        ...(kernelMutex ? { mutex: true as const } : {}),
      };
      const ownerBytes = Buffer.from(JSON.stringify(record), "utf8");
      let dev = 0n;
      let ino = 0n;
      try {
        const st = await fh.stat({ bigint: true });
        dev = st.dev;
        ino = st.ino;
        if (ino === 0n) throw new Error("Cannot verify lock file identity: " + claimPath);
        await fh.writeFile(ownerBytes);
      } catch (initErr) {
        // Only clean up when we still see the exact file we just created.
        try {
          const cur = await lstat(claimPath, { bigint: true });
          if (cur.isFile() && !cur.isSymbolicLink() && ino !== 0n && cur.dev === dev && cur.ino === ino) {
            await unlink(claimPath).catch(() => undefined);
          }
        } catch { /* absent or inaccessible */ }
        await fh.close();
        throw initErr;
      }
      if (pinIdentity) return { claimPath, ownerBytes, dev, ino, pin: fh, kernelMutex: kernelHandle };
      await fh.close();
      return { claimPath, ownerBytes, dev, ino, kernelMutex: kernelHandle };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        ensuredLockRoots.delete(root);
        await ensureTrustedLockRoot(root);
        continue;
      }
      if (code !== "EEXIST" && code !== "EISDIR" && code !== "EPERM") throw err;
      // On Windows, opening a path that already exists as a legacy v0.1.11 lock directory can yield EPERM or EACCES;
      // check whether the claim path exists before treating EPERM as contention.
      if (code === "EPERM") {
        const exists = await lstat(claimPath, { bigint: true }).then(() => true, () => false);
        if (!exists) throw err;
      }
      if (Date.now() >= deadline) {
        throw new CharsetFault(
          `[LOCK_BUSY; not_applied] Timed out after ${timeoutMs}ms waiting for cooperative lock (${path.basename(claimPath)}). ` +
            `Another enpin process may be writing, or a crashed process left a stale lock claim. Verify no active writer before removing ${claimPath}.`,
          {
            code: "LOCK_BUSY",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: true,
            actionHint: "Retry shortly; if a process was force-killed, verify no active writer and remove the lock claim manually.",
          },
        );
      }
      const jitter = Math.floor(Math.random() * 4);
      const waitMs = Math.min(backoff + jitter, Math.max(1, deadline - Date.now()));
      await sleep(waitMs);
      backoff = Math.min(40, Math.round(backoff * 1.6));
    }
  }
  } catch (err) {
    releaseWinKernelMutex(kernelHandle);
    throw err;
  }
}

async function releaseOsLockClaim(held: HeldOsLock): Promise<void> {
  // Read through the pinned claim before checking that its name still refers to it.
  // One extra byte detects appended data without allocating for an untrusted size.
  if (held.pin && process.platform === "win32") {
    const probe = Buffer.allocUnsafe(held.ownerBytes.length + 1);
    try {
      const { bytesRead } = await held.pin.read(probe, 0, probe.length, 0);
      if (bytesRead !== held.ownerBytes.length || !probe.subarray(0, bytesRead).equals(held.ownerBytes)) return;
    } catch {
      return;
    }
  }
  let st: import("node:fs").BigIntStats;
  try {
    st = await lstat(held.claimPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw new CharsetFault(
      `[LOCK_INVARIANT_FAILED; uncertain] Failed to inspect lock claim during release (preserved on disk): ${held.claimPath}`,
      {
        code: "LOCK_INVARIANT_FAILED",
        category: "io",
        phase: "commit",
        outcome: "uncertain",
        retryable: false,
        applied: true,
        verified: false,
        actionHint: "Inspect the lock claim manually before retrying.",
      },
    );
  }
  // Cooperating writers leave active claims in place throughout this check and unlink.
  if (!st.isFile() || st.isSymbolicLink() || st.dev !== held.dev || st.ino !== held.ino || st.size !== BigInt(held.ownerBytes.length) || held.ino === 0n) {
    return;
  }
  if (!held.pin || process.platform !== "win32") {
    try {
      if (!(await readFile(held.claimPath)).equals(held.ownerBytes)) return;
    } catch {
      return;
    }
  }
  try {
    await unlink(held.claimPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw new CharsetFault(
      `[LOCK_INVARIANT_FAILED; uncertain] Failed to release lock claim (preserved on disk): ${held.claimPath} (${(err as Error).message})`,
      {
        code: "LOCK_INVARIANT_FAILED",
        category: "io",
        phase: "commit",
        outcome: "uncertain",
        retryable: false,
        applied: true,
        verified: false,
        actionHint: "Verify no active writer and clean up the lock claim manually.",
      },
    );
  }
}

function runInProcessQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const tail = inProcessQueues.get(key) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  const guard = run.then(() => undefined, () => undefined);
  inProcessQueues.set(key, guard);
  return run.finally(() => {
    if (inProcessQueues.get(key) === guard) inProcessQueues.delete(key);
  });
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Acquire both in-process and same-user cross-process cooperative locks for `absPaths` in deterministic sorted order.
 * Rejects recursive acquisition of an already-held key and out-of-order nested locking to eliminate lock-order deadlocks.
 */
export async function withCooperativeFileLocks<T>(
  absPaths: readonly string[],
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  const resolvedKeys = [...new Set(await Promise.all(absPaths.map(canonicalLockKey)))].sort(compareKeys);
  if (resolvedKeys.length === 0) return fn();

  const alreadyHeld = heldLockStack.getStore() ?? [];
  if (alreadyHeld.length > 0) {
    const heldSet = new Set(alreadyHeld);
    const maxHeld = alreadyHeld[alreadyHeld.length - 1];
    for (const k of resolvedKeys) {
      if (heldSet.has(k)) {
        throw new CharsetFault("[LOCK_ORDER_VIOLATION; not_applied] Recursive lock acquisition on the same canonical path is forbidden.", {
          code: "LOCK_INVARIANT_FAILED",
          category: "engine",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Internal lock ordering invariant violated; report this issue.",
        });
      }
      if (compareKeys(k, maxHeld) < 0) {
        throw new CharsetFault("[LOCK_ORDER_VIOLATION; not_applied] Out-of-order nested lock acquisition is forbidden.", {
          code: "LOCK_INVARIANT_FAILED",
          category: "engine",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Acquire multi-path locks together via withCooperativeFileLocks in sorted order.",
        });
      }
    }
  }

  const nextHeld = [...alreadyHeld, ...resolvedKeys].sort(compareKeys);
  const acquireRecursive = (idx: number): Promise<T> => {
    if (idx >= resolvedKeys.length) {
      if (opts?.signal?.aborted) {
        return Promise.reject(
          new CharsetFault("[CANCELLED; not_applied] Operation cancelled before entering critical section.", {
            code: "CANCELLED",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: false,
            actionHint: "Retry the operation if it should still be applied.",
          }),
        );
      }
      return heldLockStack.run(nextHeld, fn);
    }
    const key = resolvedKeys[idx];
    return runInProcessQueue(key, async () => {
      const held = await acquireOsLockClaim(key, nextHeld.length === 1, opts?.signal, opts?.timeoutMs);
      let callbackErr: unknown;
      let hasCallbackErr = false;
      let result!: T;
      try {
        result = await acquireRecursive(idx + 1);
      } catch (err) {
        hasCallbackErr = true;
        callbackErr = err;
      }
      try {
        await releaseOsLockClaim(held);
      } catch (releaseErr) {
        if (!hasCallbackErr) throw releaseErr;
      } finally {
        try {
          await held.pin?.close();
        } finally {
          releaseWinKernelMutex(held.kernelMutex);
        }
      }
      if (hasCallbackErr) throw callbackErr;
      return result;
    });
  };

  return acquireRecursive(0);
}
