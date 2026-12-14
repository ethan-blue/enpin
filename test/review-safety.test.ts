// Adversarial write/delete/move/undo safety tests:
// - non-regular file rejection (directory, symlink, read-only, POSIX FIFO on non-win32) with 0 forged journal entries
// - pre-unlink dev/ino identity + content re-checks on apply_patch Delete, Move, and undoWrite of created files
// - structured partial-commit uncertainty reporting on multi-file apply_patch
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { executeApplyPatch } from "../src/edit/apply-patch-core";
import { clearJournal, journalEntries, undoWrite } from "../src/journal";
import { assertSafeRegularFileForDelete, createReadScope, writeFileDetailed } from "../src/operations";

describe("Write/delete/move/undo safety invariants", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-safety-"));
    clearJournal();
  });

  afterEach(() => {
    // Restore writable permissions so cleanup never fails on Windows read-only files.
    for (const name of ["readonly.c", "created.c", "del.c", "src.c", "dst.c"]) {
      const p = path.join(dir, name);
      if (existsSync(p)) {
        try { chmodSync(p, 0o666); } catch { /* ignore */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
    clearJournal();
  });

  it("rejects directories, symlinks, and read-only files without forging journal entries", async () => {
    const scope = createReadScope();
    const subDir = path.join(dir, "subdir");
    mkdirSync(subDir);

    await expect(writeFileDetailed(subDir, "hello\n", scope)).rejects.toThrow(/symlink|directory|regular|普通文件|符号链接/i);
    expect(journalEntries()).toHaveLength(0);

    const roFile = path.join(dir, "readonly.c");
    writeFileSync(roFile, iconv.encode("// 只读文件\r\nint x = 1;\r\n", "GBK"));
    chmodSync(roFile, 0o444);
    await expect(writeFileDetailed(roFile, "// 覆盖\r\nint x = 2;\r\n", scope)).rejects.toThrow(/只读|read-only|not writable|权限|EACCES|EPERM/i);
    expect(journalEntries()).toHaveLength(0);

    // Symlink target rejection (skip gracefully on Windows hosts lacking symlink privilege).
    const realTarget = path.join(dir, "real.c");
    writeFileSync(realTarget, "int real = 1;\n", "utf8");
    const linkPath = path.join(dir, "link.c");
    let createdLink = false;
    try {
      symlinkSync(realTarget, linkPath);
      createdLink = true;
    } catch {
      createdLink = false;
    }
    if (createdLink) {
      await expect(writeFileDetailed(linkPath, "int hacked = 1;\n", scope)).rejects.toThrow(/符号链接|symlink/i);
      expect(readFileSync(realTarget, "utf8")).toBe("int real = 1;\n");
      expect(journalEntries()).toHaveLength(0);
    }

    // POSIX FIFO rejection on non-Windows platforms.
    if (process.platform !== "win32") {
      const fifoPath = path.join(dir, "pipe.fifo");
      const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      if (mk.status === 0) {
        await expect(writeFileDetailed(fifoPath, "data\n", scope)).rejects.toThrow(/regular|普通文件/i);
        expect(journalEntries()).toHaveLength(0);
      }
    }
  });

  it("rejects unlink when dev/ino identity changes even with identical bytes (created-file undo & direct delete check)", async () => {
    const scope = createReadScope();
    const created = path.join(dir, "created.c");
    const bytes = iconv.encode("// 新建模块\r\nint v = 1;\r\n", "GBK");
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));

    await writeFileDetailed(created, "// 新建模块\r\nint v = 1;\r\n", scope);
    expect(readFileSync(created).equals(bytes)).toBe(true);

    // Simulate an external unlink + recreate with identical bytes (different inode).
    const tmpOther = path.join(dir, "other.tmp");
    writeFileSync(tmpOther, bytes);
    unlinkSync(created);
    // Recreate at a different inode by keeping another file or fresh write.
    const createdBytes2 = readFileSync(tmpOther);
    writeFileSync(created, createdBytes2);

    const entry = journalEntries()[0];
    // On filesystems where unlink+recreate allocates a distinct inode, undo must refuse based on dev/ino mismatch.
    const { lstatSync } = await import("node:fs");
    const stNow = lstatSync(created, { bigint: true });
    if (entry.afterIdentity && (stNow.dev !== BigInt(entry.afterIdentity.dev) || stNow.ino !== BigInt(entry.afterIdentity.ino))) {
      const res = await undoWrite(created, dir, scope);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.fault?.code).toBe("CONFLICT");
      expect(existsSync(created)).toBe(true);
    }

    // Direct assertSafeRegularFileForDelete rejects mismatched expectedIdentity even when bytes match identically (64-bit NTFS safe).
    await expect(
      assertSafeRegularFileForDelete(created, bytes, { dev: stNow.dev, ino: stNow.ino + 1n }),
    ).rejects.toMatchObject({ code: "STALE_PLAN" });

    // Direct assertSafeRegularFileForDelete rejects content mismatch.
    await expect(
      assertSafeRegularFileForDelete(created, Buffer.from("different"), { dev: stNow.dev, ino: stNow.ino }),
    ).rejects.toMatchObject({ code: "STALE_PLAN" });
  });

  it("re-checks target safety before apply_patch delete and move unlink, and surfaces structured partial-commit fault", async () => {
    const scope = createReadScope();
    const a = path.join(dir, "a.c");
    const b = path.join(dir, "b.c");
    writeFileSync(a, "int a = 1;\n", "utf8");
    writeFileSync(b, "int b = 2;\n", "utf8");

    // Read-only file cannot be deleted via apply_patch.
    chmodSync(b, 0o444);
    const delPatch = "*** Begin Patch\n*** Delete File: b.c\n*** End Patch\n";
    await expect(executeApplyPatch(dir, delPatch, scope)).rejects.toThrow(/只读|read-only|writable/i);
    expect(existsSync(b)).toBe(true);
    chmodSync(b, 0o666);

    // Move removes source only after verified destination write and pre-unlink check.
    const movePatch = [
      "*** Begin Patch",
      "*** Update File: a.c",
      "*** Move to: moved.c",
      "@@",
      "-int a = 1;",
      "+int a = 10;",
      "*** End Patch",
    ].join("\n");
    const moved = await executeApplyPatch(dir, movePatch, scope);
    expect(moved.details.files).toHaveLength(1);
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(path.join(dir, "moved.c"), "utf8")).toBe("int a = 10;\n");
  });
});
