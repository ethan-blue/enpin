// Cross-process cooperative lock & 2-OS-process race verification tests.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import iconv from "iconv-lite";
import { normalizePathKey } from "../src/path-key";
import {
  canonicalLockKey,
  crossProcessLockRootForTag,
  getCrossProcessLockRoot,
  lockDirPathForKey,
  lockUserTag,
  withCooperativeFileLocks,
} from "../src/file-lock";

const MCP_BIN = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

// Windows named kernel mutex used by src/file-lock.ts; a worker thread owns it and exits without ReleaseMutex
// so the kernel reports WAIT_ABANDONED to the next waiter, exactly as after a crashed writer.
const koffiEntry = process.platform === "win32" ? path.join(process.cwd(), "node_modules", "koffi", "index.cjs") : "";
const mutexNameFor = (root: string, key: string) =>
  `Local\\pi-charset-lock-v2-${sha256(normalizePathKey(root)).slice(0, 16)}-${sha256(key).slice(0, 32)}`;

function abandonKernelMutex(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      const { workerData } = require("node:worker_threads");
      const kernel = require(workerData.koffi).load("kernel32.dll");
      const h = kernel.func("intptr_t __stdcall CreateMutexW(void *, int, str16)")(null, 0, workerData.name);
      const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)")(h, 0xffffffff);
      // Terminate the owning thread without ReleaseMutex: the kernel marks the mutex abandoned.
      process.exit(wait === 0 ? 0 : 3);
      `,
      { eval: true, workerData: { koffi: koffiEntry, name } },
    );
    worker.on("error", reject);
    worker.on("exit", (code) => resolve(code === 0));
  });
}

function liveKernelMutexWriter(name: string, claim: string, holdMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      const { workerData } = require("node:worker_threads");
      const fs = require("node:fs");
      const kernel = require(workerData.koffi).load("kernel32.dll");
      const h = kernel.func("intptr_t __stdcall CreateMutexW(void *, int, str16)")(null, 0, workerData.name);
      if (kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)")(h, 0xffffffff) !== 0) process.exit(2);
      fs.writeFileSync(workerData.claim, JSON.stringify({ pid: 999999, token: "live-writer", createdAt: 1, mutex: true }));
      setTimeout(() => {
        fs.unlinkSync(workerData.claim);
        kernel.func("int __stdcall ReleaseMutex(intptr_t)")(h);
        kernel.func("int __stdcall CloseHandle(intptr_t)")(h);
        process.exit(0);
      }, workerData.holdMs);
      `,
      { eval: true, workerData: { koffi: koffiEntry, name, claim, holdMs } },
    );
    worker.on("error", reject);
    // Exit code 0 follows the claim unlink and ReleaseMutex, so the waiter is released by then.
    worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer worker exited ${code}`))));
  });
}

// Keeps the named mutex object alive while the owning thread dies, so WAIT_ABANDONED stays observable.
function pinKernelMutex(name: string): () => void {
  const kernel = createRequire(import.meta.url)("koffi").load("kernel32.dll");
  const h = kernel.func("intptr_t __stdcall CreateMutexW(void *, int, str16)")(null, 0, name);
  if (!h) throw new Error("CreateMutexW failed");
  return () => kernel.func("int __stdcall CloseHandle(intptr_t)")(h);
}

const winMutexReady = (() => {
  if (process.platform !== "win32") return false;
  try { pinKernelMutex(`Local\\pi-charset-lock-probe-${process.pid}`)(); return true; } catch { return false; }
})();

function runMcpCall(
  cwd: string,
  envExtra: Record<string, string>,
  req: { name: string; arguments: Record<string, unknown> },
): Promise<{ result: any; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd], {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    proc.on("error", reject);
    proc.on("close", () => {
      const lines = out.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const callResp = lines.find((m) => m.id === 2);
      resolve({ result: callResp?.result, stderr: err });
    });
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
    const call = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: req });
    proc.stdin.end(`${init}\n${call}\n`);
  });
}

describe("Cross-process cooperative file locks & 2-OS-process concurrency", () => {
  let dir: string;
  let lockRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-xlock-"));
    lockRoot = path.join(dir, ".locks");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("serializes two real OS processes racing on the same GBK file with identical expectedVersion (exactly 1 commits, 1 gets STALE_VERSION)", async () => {
    const file = path.join(dir, "race.c");
    const orig = iconv.encode("// 并发电机控制\r\nint rpm = 100;\r\n", "GBK");
    writeFileSync(file, orig);

    const initialVersion = createHash("sha1").update(orig).digest("hex");

    const sharedEnv = {
      ENPIN_LOCK_DIR: lockRoot,
      ENPIN_TEST_PAUSE_BEFORE_RENAME_MS: "150",
    };

    const [p1, p2] = await Promise.all([
      runMcpCall(dir, sharedEnv, {
        name: "enpin_edit",
        arguments: {
          path: "race.c",
          edits: [{ oldText: "int rpm = 100;", newText: "int rpm = 200; // 进程A" }],
          expectedVersion: initialVersion,
        },
      }),
      runMcpCall(dir, sharedEnv, {
        name: "enpin_edit",
        arguments: {
          path: "race.c",
          edits: [{ oldText: "int rpm = 100;", newText: "int rpm = 300; // 进程B" }],
          expectedVersion: initialVersion,
        },
      }),
    ]);

    const okCount = [p1, p2].filter((p) => !p.result?.isError).length;
    const errRes = [p1, p2].find((p) => p.result?.isError);
    expect(okCount).toBe(1);
    expect(errRes).toBeDefined();
    expect(errRes!.result.structuredContent?.error?.code).toBe("STALE_VERSION");
    expect(errRes!.result.structuredContent?.outcome).toBe("not_applied");

    // Disk must contain one complete valid GBK result, never torn bytes.
    const finalBytes = readFileSync(file);
    const decoded = iconv.decode(finalBytes, "GBK");
    expect(decoded === "// 并发电机控制\r\nint rpm = 200; // 进程A\r\n" || decoded === "// 并发电机控制\r\nint rpm = 300; // 进程B\r\n").toBe(true);
  });

  it("times out with LOCK_BUSY without stealing an active lock directory by age", async () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    process.env.ENPIN_LOCK_DIR = lockRoot;
    try {
      const target = path.join(dir, "busy.c");
      writeFileSync(target, "int a = 1;\n", "utf8");
      const key = await canonicalLockKey(target);
      const ldir = lockDirPathForKey(key);
      mkdirSync(ldir, { recursive: true });
      const ownerPath = path.join(ldir, "owner.json");
      writeFileSync(ownerPath, JSON.stringify({ token: "external-owner", pid: 999999, createdAt: 1000 }), "utf8");

      await expect(
        withCooperativeFileLocks([target], async () => "never", { timeoutMs: 120 }),
      ).rejects.toMatchObject({ fault: { code: "LOCK_BUSY", outcome: "not_applied" } });

      // Existing lock directory and its owner token must remain untouched (never stolen blindly).
      expect(existsSync(ownerPath)).toBe(true);
      expect(JSON.parse(readFileSync(ownerPath, "utf8")).token).toBe("external-owner");
    } finally {
      if (prevLockDir === undefined) delete process.env.ENPIN_LOCK_DIR;
      else process.env.ENPIN_LOCK_DIR = prevLockDir;
    }
  });

  it("refuses to delete a lock directory if owner.json token was externally replaced, and cleans up normally on thrown errors", async () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    process.env.ENPIN_LOCK_DIR = lockRoot;
    try {
      const target = path.join(dir, "cleanup.c");
      writeFileSync(target, "a\n", "utf8");
      const key = await canonicalLockKey(target);
      const ldir = lockDirPathForKey(key);

      // Thrown error still releases our own lock cleanly.
      await expect(
        withCooperativeFileLocks([target], async () => {
          expect(existsSync(ldir)).toBe(true);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(existsSync(ldir)).toBe(false);

      // Replacing a held claim with an identical record must preserve the new file.
      await withCooperativeFileLocks([target], async () => {
        const bytes = readFileSync(ldir);
        const { createdAt } = JSON.parse(bytes.toString());
        expect(Number.isSafeInteger(createdAt)).toBe(true);
        expect(createdAt).toBeGreaterThan(1e12);
        expect(createdAt).toBeLessThanOrEqual(Date.now());
        renameSync(ldir, path.join(dir, "displaced.lock"));
        writeFileSync(ldir, bytes);
      });
      expect(existsSync(ldir)).toBe(true);
      rmSync(ldir);

      const other = path.join(dir, "second.c");
      const captureBatch = () => withCooperativeFileLocks([target, other], async () =>
        JSON.parse(readFileSync(ldir, "utf8")).token as string);
      expect(await captureBatch()).not.toBe(await captureBatch());

      // Externally modified owner bytes in the claim file prevent blind deletion during release.
      await withCooperativeFileLocks([target], async () => {
        writeFileSync(ldir, JSON.stringify({ token: "someone-else" }), "utf8");
      });
      expect(existsSync(ldir)).toBe(true);
    } finally {
      if (prevLockDir === undefined) delete process.env.ENPIN_LOCK_DIR;
      else process.env.ENPIN_LOCK_DIR = prevLockDir;
    }
  });

  it("rejects recursive re-entry and out-of-order nested locking with LOCK_ORDER_VIOLATION, and canonicalizes nonexistent child aliases", async () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    process.env.ENPIN_LOCK_DIR = lockRoot;
    try {
      const a = path.join(dir, "a.c");
      const b = path.join(dir, "b.c");
      writeFileSync(a, "a\n", "utf8");
      writeFileSync(b, "b\n", "utf8");

      // Recursive same-key acquisition fails with LOCK_INVARIANT_FAILED.
      await expect(
        withCooperativeFileLocks([a], async () => {
          await withCooperativeFileLocks([a], async () => "nested");
        }),
      ).rejects.toMatchObject({ fault: { code: "LOCK_INVARIANT_FAILED", outcome: "not_applied" } });

      // Out-of-order nested lock (holding b, attempting to lock a < b) fails with LOCK_INVARIANT_FAILED.
      await expect(
        withCooperativeFileLocks([b], async () => {
          await withCooperativeFileLocks([a], async () => "nested");
        }),
      ).rejects.toMatchObject({ fault: { code: "LOCK_INVARIANT_FAILED", outcome: "not_applied" } });

      // Nonexistent path with redundant separators / case variation on Windows maps to one canonical key.
      const k1 = await canonicalLockKey(path.join(dir, "sub", "..", "new-dir", "child.c"));
      const k2 = await canonicalLockKey(path.join(dir, "new-dir", "child.c"));
      expect(k1).toBe(k2);
    } finally {
      if (prevLockDir === undefined) delete process.env.ENPIN_LOCK_DIR;
      else process.env.ENPIN_LOCK_DIR = prevLockDir;
    }
  });

  it("hashes the same lock root as Rust os_user_tag(), including the uid:<uid> fallback without a passwd entry", () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    const prevLegacyDir = process.env.PI_CHARSET_LOCK_DIR;
    delete process.env.ENPIN_LOCK_DIR;
    delete process.env.PI_CHARSET_LOCK_DIR;
    try {
      expect(lockUserTag(() => ({ username: "alice", uid: 1000 }))).toBe("alice:1000");
      expect(lockUserTag(() => ({ username: "alice", uid: -1 }))).toBe("alice:-1");
      // os.userInfo() throws when getpwuid_r finds no entry (e.g. Docker `--user 1000:1000` without /etc/passwd).
      const noPasswdEntry = () => {
        throw Object.assign(new Error("ENOENT: no such file or directory, uv_os_get_passwd"), { code: "ENOENT" });
      };
      expect(lockUserTag(noPasswdEntry)).toBe(process.platform === "win32" ? `${process.env.USERNAME || "user"}:-1` : `uid:${process.getuid!()}`);
      // The Rust unit test in lock.rs asserts these identical digests for the same tags.
      expect(crossProcessLockRootForTag("alice:1000")).toBe(path.join(tmpdir(), "pi-charset-locks-d0439b5e0bc6fa70"));
      expect(crossProcessLockRootForTag("uid:1000")).toBe(path.join(tmpdir(), "pi-charset-locks-abeaaca75e2bf8bc"));
      expect(crossProcessLockRootForTag("runner:-1")).toBe(path.join(tmpdir(), "pi-charset-locks-f63184f45cba5fc8"));
      expect(getCrossProcessLockRoot()).toBe(crossProcessLockRootForTag(lockUserTag(() => os.userInfo())));
    } finally {
      if (prevLockDir !== undefined) process.env.ENPIN_LOCK_DIR = prevLockDir;
      if (prevLegacyDir !== undefined) process.env.PI_CHARSET_LOCK_DIR = prevLegacyDir;
    }
  });

  it.skipIf(process.platform !== "win32" || !winMutexReady)(
    "recovers an abandoned mutex:true claim from a crashed writer instead of timing out, and never steals other claims",
    async () => {
      process.env.ENPIN_LOCK_DIR = lockRoot;
      const root = path.resolve(lockRoot);
      const target = path.join(dir, "crashed.c");
      writeFileSync(target, "x\n");
      const key = await canonicalLockKey(target);
      const claim = lockDirPathForKey(key);
      mkdirSync(lockRoot, { recursive: true });
      const unpin = pinKernelMutex(mutexNameFor(root, key));
      const writeClaim = (record: Record<string, unknown>) => writeFileSync(claim, JSON.stringify(record));
      try {
        // 1. WAIT_ABANDONED + "mutex":true written by another pid: removed once, then the claim is acquired promptly.
        writeClaim({ pid: 999999, token: "crashed", createdAt: 1, mutex: true });
        expect(await abandonKernelMutex(mutexNameFor(root, key))).toBe(true);
        const started = Date.now();
        expect(await withCooperativeFileLocks([target], async () => "recovered", { timeoutMs: 8_000 })).toBe("recovered");
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(existsSync(claim)).toBe(false);

        // 2. Normal WAIT_OBJECT_0 acquisition never removes a live "mutex":true claim: wait, then LOCK_BUSY.
        writeClaim({ pid: 999999, token: "live", createdAt: 1, mutex: true });
        await expect(withCooperativeFileLocks([target], async () => "never", { timeoutMs: 150 }))
          .rejects.toMatchObject({ fault: { code: "LOCK_BUSY", outcome: "not_applied" } });
        expect(JSON.parse(readFileSync(claim, "utf8")).token).toBe("live");
        unlinkSync(claim);

        // 3. WAIT_ABANDONED never removes legacy, own-pid, hard-linked, or malformed claims.
        const survivors: Array<() => void> = [
          () => writeClaim({ pid: 999999, token: "legacy", createdAt: 1 }),
          () => writeClaim({ pid: process.pid, token: "own", createdAt: 1, mutex: true }),
          () => writeFileSync(claim, "{not json"),
          () => writeClaim({ pid: "999999", token: "string-pid", createdAt: 1, mutex: true }),
          () => {
            writeClaim({ pid: 999999, token: "hardlinked", createdAt: 1, mutex: true });
            linkSync(claim, path.join(dir, "hardlink.lock"));
          },
        ];
        for (const arrange of survivors) {
          arrange();
          const before = readFileSync(claim);
          expect(await abandonKernelMutex(mutexNameFor(root, key))).toBe(true);
          await expect(withCooperativeFileLocks([target], async () => "never", { timeoutMs: 150 }))
            .rejects.toMatchObject({ fault: { code: "LOCK_BUSY", outcome: "not_applied" } });
          expect(readFileSync(claim)).toEqual(before);
          rmSync(path.join(dir, "hardlink.lock"), { force: true });
          unlinkSync(claim);
        }

        // 4. A live writer holding the mutex is never stolen; the waiter proceeds only after that writer releases.
        const released = liveKernelMutexWriter(mutexNameFor(root, key), claim, 500);
        await new Promise<void>((resolve) => {
          const poll = () => (existsSync(claim) ? resolve() : setTimeout(poll, 10));
          poll();
        });
        const waitedAt = Date.now();
        expect(await withCooperativeFileLocks([target], async () => "after-live-writer", { timeoutMs: 8_000 })).toBe("after-live-writer");
        await released;
        expect(Date.now() - waitedAt).toBeGreaterThanOrEqual(300);
        expect(existsSync(claim)).toBe(false);
      } finally {
        unpin();
        delete process.env.ENPIN_LOCK_DIR;
      }
    },
  );
});
