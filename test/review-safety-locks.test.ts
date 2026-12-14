// Cross-process cooperative lock & 2-OS-process race verification tests.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import {
  canonicalLockKey,
  lockDirPathForKey,
  withCooperativeFileLocks,
} from "../src/file-lock";

const MCP_BIN = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");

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
});
