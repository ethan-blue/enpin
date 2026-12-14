import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope, makeReadOperations, makeWriteOperations } from "../src/operations";
import { allocateBatchId, clearJournal, journalEntries, journalMemoryBytes, recordWrite, undoBatch, undoById, undoWrite } from "../src/journal";
import { executeApplyPatch } from "../src/edit/apply-patch";
import register from "../src/index";
import { clearEncodingNotes, drainEncodingNotes } from "../src/notify";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "enpin-undo-"));
  clearJournal(); clearConfigCache(); clearClassifyCache(); clearEncodingNotes();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const gbk = (t: string) => iconv.encode(t, "GBK");
const edit = (file: string, oldText: string, newText: string, scope = createReadScope()) =>
  createCharsetEditDefinition(dir, scope).execute("e", { path: file, edits: [{ oldText, newText }] }, undefined, undefined, { cwd: dir } as never);

describe("session undo journal", () => {
  it("restores the bytes before a write and before an edit, most recent first", async () => {
    const file = join(dir, "a.c");
    const original = gbk("int a = 1; // 中文\r\n");
    writeFileSync(file, original);
    const w = makeWriteOperations();
    await w.writeFile(file, "int a = 2; // 中文\r\n");
    expect(readFileSync(file)).toEqual(gbk("int a = 2; // 中文\r\n"));
    const scope = createReadScope();
    await makeReadOperations((k, h) => scope.baselines.set(k, h)).readFile(file);
    await edit(file, "int a = 2;", "int a = 3;", scope);
    expect(readFileSync(file)).toEqual(gbk("int a = 3; // 中文\r\n"));
    expect(journalEntries().map((e) => e.op)).toEqual(["edit", "write"]);

    const first = await undoWrite(undefined, dir, scope);
    expect(first.ok).toBe(true);
    expect(readFileSync(file)).toEqual(gbk("int a = 2; // 中文\r\n"));
    const second = await undoWrite(file, dir, scope);
    expect(second.ok).toBe(true);
    expect(readFileSync(file)).toEqual(original);
    expect(journalEntries()).toEqual([]);
    const none = await undoWrite(undefined, dir, scope);
    expect(none.ok).toBe(false);
  });

  it("removes a file the extension created", async () => {
    const file = join(dir, "new.c");
    await makeWriteOperations().writeFile(file, "int a = 1;\r\n");
    expect(existsSync(file)).toBe(true);
    const result = await undoWrite(file, dir, createReadScope());
    expect(result).toMatchObject({ ok: true, action: "removed" });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses to undo when the file changed or disappeared after the write, keeping newer work", async () => {
    const file = join(dir, "b.c");
    writeFileSync(file, "x\n");
    await makeWriteOperations().writeFile(file, "y\n");
    writeFileSync(file, "user work\n");
    const changed = await undoWrite(file, dir, createReadScope());
    expect(changed.ok).toBe(false);
    if (changed.ok) throw new Error("unreachable");
    expect(changed.reason).toMatch(/又有了修改/);
    expect(readFileSync(file, "utf8")).toBe("user work\n");
    rmSync(file);
    const gone = await undoWrite(file, dir, createReadScope());
    expect(gone.ok).toBe(false);
    if (gone.ok) throw new Error("unreachable");
    expect(gone.reason).toMatch(/已被删除/);
    expect(existsSync(file)).toBe(false);
  });

  it("updates the observed version after undo so a following edit is not stale", async () => {
    const file = join(dir, "c.c");
    const original = gbk("int value = 1; // 注释\r\n");
    writeFileSync(file, original);
    const scope = createReadScope();
    const reader = makeReadOperations((k, h) => scope.baselines.set(k, h));
    await reader.readFile(file);
    await edit(file, "value = 1", "value = 2", scope);
    await new Promise((r) => setTimeout(r, 50));
    const undone = await undoWrite(file, dir, scope);
    expect(undone.ok).toBe(true);
    expect(readFileSync(file)).toEqual(original);
    await expect(edit(file, "value = 1", "value = 3", scope)).resolves.toBeDefined();
    expect(readFileSync(file)).toEqual(gbk("int value = 3; // 注释\r\n"));
  });

  it("autoCommit commits only the file the extension wrote, leaving other staged work staged", async () => {
    const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
    if (!hasGit) return;
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "enpin test"], { cwd: dir });
    writeFileSync(join(dir, "base.txt"), "base\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", autoCommit: true }));
    writeFileSync(join(dir, "staged.txt"), "user staged\n");
    execFileSync("git", ["add", "staged.txt"], { cwd: dir });

    const target = join(dir, "t.c");
    writeFileSync(target, gbk("int a = 1; // 中文\r\n"));
    const w = makeWriteOperations();
    await w.writeFile(target, "int a = 2; // 中文\r\n");
    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().split("\n");
    expect(committed).toEqual(["t.c"]);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).trim()).toBe("enpin: write t.c");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" })).toContain("A  staged.txt");
    expect(drainEncodingNotes(target).some((n) => /autoCommit/.test(n))).toBe(false);
  });

  it("reports a failed autoCommit as a notice and never fails the write", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8", autoCommit: true }));
    const target = join(dir, "d.txt");
    writeFileSync(target, "x\n");
    await makeWriteOperations().writeFile(target, "y\n");
    expect(readFileSync(target, "utf8")).toBe("y\n");
    expect(drainEncodingNotes(target).some((n) => /autoCommit/.test(n))).toBe(true);
  });

  it("undoes repeated edits to the same named path newest-first (regression for find vs findLast)", async () => {
    const file = join(dir, "multi.c");
    writeFileSync(file, gbk("v0\r\n"));
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    await w.writeFile(file, "v1\r\n");
    await w.writeFile(file, "v2\r\n");
    await w.writeFile(file, "v3\r\n");

    expect((await undoWrite(file, dir, scope)).ok).toBe(true);
    expect(readFileSync(file)).toEqual(gbk("v2\r\n"));
    expect((await undoWrite(file, dir, scope)).ok).toBe(true);
    expect(readFileSync(file)).toEqual(gbk("v1\r\n"));
    expect((await undoWrite(file, dir, scope)).ok).toBe(true);
    expect(readFileSync(file)).toEqual(gbk("v0\r\n"));
  });

  it("caps journal heap retention at 32 MiB and stores afterBytes without pinning after buffers", async () => {
    const big = Buffer.alloc(12 * 1024 * 1024, 0x41);
    for (let i = 0; i < 4; i++) {
      await recordWrite(join(dir, `big_${i}.txt`), big, big, "write");
    }
    expect(journalMemoryBytes()).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(journalEntries().length).toBeLessThanOrEqual(2);
    expect(journalEntries()[0].afterBytes).toBe(big.length);
  });

  it("commits multi-file apply_patch (update + add + delete) in ONE atomic git commit without index.lock races", async () => {
    const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
    if (!hasGit) return;
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "enpin test"], { cwd: dir });
    writeFileSync(join(dir, "u.c"), gbk("int x = 1; // 旧\r\n"));
    writeFileSync(join(dir, "del.c"), gbk("int dead = 0;\r\n"));
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", autoCommit: true }));
    writeFileSync(join(dir, "keep-staged.txt"), "staged\n");
    execFileSync("git", ["add", "keep-staged.txt"], { cwd: dir });

    const patch = [
      "*** Begin Patch",
      "*** Update File: u.c",
      "@@",
      "-int x = 1; // 旧",
      "+int x = 2; // 新",
      "*** Add File: added.c",
      "+int y = 3; // 加",
      "*** Delete File: del.c",
      "*** End Patch",
    ].join("\n");
    const res = await executeApplyPatch(dir, patch, createReadScope());
    expect(res.text).not.toContain("autoCommit");
    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().split("\n").sort();
    expect(committed).toEqual(["added.c", "del.c", "u.c"]);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" })).toContain("A  keep-staged.txt");
  });

  it("atomically reverts an entire multi-file apply_patch batch (update + add + delete + move) in one undo", async () => {
    writeFileSync(
      join(dir, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "GBK",
        writeEncoding: "GBK",
        newFileLineEnding: "CRLF",
        overrides: [{ pattern: "*.md", encoding: "UTF-8", writeEncoding: "UTF-8", newFileLineEnding: "LF" }],
      }),
    );
    const scope = createReadScope();
    const uFile = join(dir, "u.c");
    const delFile = join(dir, "del.c");
    const mvSrc = join(dir, "old.md");
    const mvDst = join(dir, "sub", "new.md");
    const addFile = join(dir, "added.c");

    const origU = gbk("int x = 1; // 中文原值\r\n");
    const origDel = gbk("// 将被删除\r\n");
    const origMv = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\n旧行\n", "utf8")]);
    writeFileSync(uFile, origU);
    writeFileSync(delFile, origDel);
    writeFileSync(mvSrc, origMv);

    const patch = [
      "*** Begin Patch",
      "*** Update File: u.c",
      "@@",
      "-int x = 1; // 中文原值",
      "+int x = 2; // 中文改后",
      "*** Add File: added.c",
      "+int y = 3; // 新建",
      "*** Delete File: del.c",
      "*** Update File: old.md",
      "*** Move to: sub/new.md",
      "@@",
      "-旧行",
      "+新行",
      "*** End Patch",
    ].join("\n");

    const res = await executeApplyPatch(dir, patch, scope);
    expect(res.details.batchId).toBeDefined();
    const batchId = res.details.batchId!;
    const batchEntries = journalEntries().filter((e) => e.batchId === batchId);
    expect(batchEntries).toHaveLength(5); // update + add + delete + move(add+delete)

    expect(existsSync(addFile)).toBe(true);
    expect(existsSync(delFile)).toBe(false);
    expect(existsSync(mvSrc)).toBe(false);
    expect(existsSync(mvDst)).toBe(true);

    // One parameterless undo reverts ALL 5 entries atomically (restoring move source BEFORE deleting move destination).
    const undone = await undoWrite(undefined, dir, scope);
    expect(undone.ok).toBe(true);
    if (!undone.ok) throw new Error("unreachable");
    expect(undone.batchId).toBe(batchId);
    expect(undone.entries).toHaveLength(5);
    expect(readFileSync(uFile).equals(origU)).toBe(true);
    expect(readFileSync(delFile).equals(origDel)).toBe(true);
    expect(readFileSync(mvSrc).equals(origMv)).toBe(true);
    expect(existsSync(addFile)).toBe(false);
    expect(existsSync(mvDst)).toBe(false);
    expect(journalEntries()).toHaveLength(0);

    // Restored files have refreshed baselines so a subsequent edit succeeds cleanly.
    await expect(edit(uFile, "int x = 1;", "int x = 9;", scope)).resolves.toBeDefined();
  });

  it("pre-flight refuses entire batch undo if ANY file in the batch was externally modified (zero files mutated)", async () => {
    const scope = createReadScope();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a1\n");
    writeFileSync(b, "b1\n");

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a1",
      "+a2",
      "*** Update File: b.txt",
      "@@",
      "-b1",
      "+b2",
      "*** Add File: c.txt",
      "+c1",
      "*** End Patch",
    ].join("\n");
    const res = await executeApplyPatch(dir, patch, scope);
    // Externally edit b.txt after the patch.
    writeFileSync(b, "b_external_work\n");

    const attempt = await undoWrite(undefined, dir, scope);
    expect(attempt.ok).toBe(false);
    if (attempt.ok) throw new Error("unreachable");
    expect(attempt.batchId).toBe(res.details.batchId);
    expect(attempt.reason).toMatch(/又有了修改/);
    // Zero files were reverted: a.txt, b.txt, and c.txt all remain intact.
    expect(readFileSync(a, "utf8")).toBe("a2\n");
    expect(readFileSync(b, "utf8")).toBe("b_external_work\n");
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("c1\n");
  });

  it("blocks out-of-order batch/id undo when a newer write touched the same file, and supports exact #id and b<batch> undo", async () => {
    const scope = createReadScope();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a0\n");
    writeFileSync(b, "b0\n");

    const w = makeWriteOperations(undefined, scope);
    await w.writeFile(a, "a1\n");
    const firstId = journalEntries()[0].id;

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a1",
      "+a2",
      "*** Update File: b.txt",
      "@@",
      "-b0",
      "+b1",
      "*** End Patch",
    ].join("\n");
    const res = await executeApplyPatch(dir, patch, scope);
    const batchId = res.details.batchId!;

    await w.writeFile(a, "a3\n");
    const latestId = journalEntries()[0].id;

    // Out-of-order batch undo and older #id undo are refused without modifying disk.
    const badBatch = await undoBatch(batchId, scope);
    expect(badBatch.ok).toBe(false);
    if (!badBatch.ok) expect(badBatch.reason).toMatch(/更新的写入记录/);
    expect(readFileSync(b, "utf8")).toBe("b1\n");

    const badOlder = await undoById(firstId, scope);
    expect(badOlder.ok).toBe(false);

    // Undo newest entry via exact `#id`, then undo the batch via `b<id>`.
    expect((await undoWrite(`#${latestId}`, dir, scope)).ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a2\n");

    const goodBatch = await undoWrite(`b${batchId}`, dir, scope);
    expect(goodBatch.ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a1\n");
    expect(readFileSync(b, "utf8")).toBe("b0\n");
  });

  it("evicts an older batch as a whole unit under the 32 MiB cap without leaving half-evicted batches", async () => {
    const chunk = Buffer.alloc(6 * 1024 * 1024, 0x41);
    const oldBatch = allocateBatchId();
    await recordWrite(join(dir, "b1.bin"), chunk, chunk, "edit", oldBatch);
    await recordWrite(join(dir, "b2.bin"), chunk, chunk, "edit", oldBatch);
    await recordWrite(join(dir, "b3.bin"), chunk, chunk, "edit", oldBatch);
    expect(journalEntries().filter((e) => e.batchId === oldBatch)).toHaveLength(3);

    const big = Buffer.alloc(12 * 1024 * 1024, 0x42);
    await recordWrite(join(dir, "n1.bin"), big, big, "write");
    await recordWrite(join(dir, "n2.bin"), big, big, "write");

    expect(journalMemoryBytes()).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(journalEntries().filter((e) => e.batchId === oldBatch)).toHaveLength(0);
  });

  it("wires /enpin-undo list and batch undo cleanly through the registered extension command", async () => {
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const tools = new Map<string, { execute: (id: string, input: Record<string, unknown>) => Promise<unknown> }>();
      const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
      register({
        registerTool: (t: { name: string; execute: (id: string, input: Record<string, unknown>) => Promise<unknown> }) => tools.set(t.name, t),
        registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, opts),
        on: () => () => undefined,
      } as never);

      writeFileSync(join(dir, "x.txt"), "x1\n");
      writeFileSync(join(dir, "y.txt"), "y1\n");
      const patch = [
        "*** Begin Patch",
        "*** Update File: x.txt",
        "@@",
        "-x1",
        "+x2",
        "*** Update File: y.txt",
        "@@",
        "-y1",
        "+y2",
        "*** End Patch",
      ].join("\n");
      await tools.get("apply_patch")!.execute("ap1", { patch });

      const notes: string[] = [];
      const ctx = { ui: { notify: (msg: string) => notes.push(msg) } };
      await commands.get("enpin-undo")!.handler("list", ctx);
      expect(notes.at(-1)).toMatch(/\[B\d+\]/);

      await commands.get("enpin-undo")!.handler("", ctx);
      expect(notes.at(-1)).toContain("已整批撤销");
      expect(readFileSync(join(dir, "x.txt"), "utf8")).toBe("x1\n");
      expect(readFileSync(join(dir, "y.txt"), "utf8")).toBe("y1\n");

      // Files literally named `b1` or `12` are never shadowed by shorthand batch/entry IDs.
      const fileB1 = join(dir, "b1");
      const file12 = join(dir, "12");
      writeFileSync(fileB1, "orig-b1\n");
      writeFileSync(file12, "orig-12\n");
      await tools.get("write")!.execute("wb1", { path: "b1", content: "new-b1\n" });
      await tools.get("write")!.execute("w12", { path: "12", content: "new-12\n" });

      await commands.get("enpin-undo")!.handler("b1", ctx);
      expect(readFileSync(fileB1, "utf8")).toBe("orig-b1\n");
      await commands.get("enpin-undo")!.handler("12", ctx);
      expect(readFileSync(file12, "utf8")).toBe("orig-12\n");
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("pre-flight refuses batch undo before any disk mutation when a deleted file was replaced by a directory", async () => {
    const scope = createReadScope();
    const a = join(dir, "a.txt");
    const del = join(dir, "del.txt");
    writeFileSync(a, "a1\n");
    writeFileSync(del, "d1\n");

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a1",
      "+a2",
      "*** Delete File: del.txt",
      "*** End Patch",
    ].join("\n");
    await executeApplyPatch(dir, patch, scope);
    expect(existsSync(del)).toBe(false);

    // Recreate the deleted path as a directory: lstat pre-flight must reject before mutating a.txt.
    mkdirSync(del);
    const attempt = await undoWrite(undefined, dir, scope);
    expect(attempt.ok).toBe(false);
    if (!attempt.ok) expect(attempt.reason).toMatch(/重新创建/);
    expect(readFileSync(a, "utf8")).toBe("a2\n");
  });

  it("reports partial recovery cleanly on mid-batch I/O failure while keeping un-reverted entries undoable", async () => {
    const scope = createReadScope();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    const c = join(dir, "c.txt");
    writeFileSync(a, "a1\n");
    writeFileSync(b, "b1\n");
    writeFileSync(c, "c1\n");

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a1",
      "+a2",
      "*** Update File: b.txt",
      "@@",
      "-b1",
      "+b2",
      "*** Update File: c.txt",
      "@@",
      "-c1",
      "+c2",
      "*** End Patch",
    ].join("\n");
    const res = await executeApplyPatch(dir, patch, scope);
    const bid = res.details.batchId!;

    // Reverse chronological order reverts c.txt -> b.txt -> a.txt; inject EPERM on the 2nd file (b.txt).
    const { atomicReplace } = await import("../src/operations");
    let calls = 0;
    const partial = await undoBatch(bid, scope, {
      atomicReplace: async (p, bytes, prev) => {
        calls++;
        if (calls === 2) throw Object.assign(new Error("EPERM: simulated lock on b.txt"), { code: "EPERM" });
        return atomicReplace(p, bytes, prev);
      },
    });
    expect(partial.ok).toBe(false);
    if (partial.ok) throw new Error("unreachable");
    expect(partial.reason).toContain("已撤销 c.txt");
    expect(partial.entries).toHaveLength(1);
    expect(realpathSync.native(partial.entries![0].entry.absPath)).toBe(realpathSync.native(c));
    // c.txt was reverted and removed from journal; b.txt and a.txt remain undoable!
    expect(readFileSync(c, "utf8")).toBe("c1\n");
    expect(readFileSync(b, "utf8")).toBe("b2\n");
    expect(readFileSync(a, "utf8")).toBe("a2\n");
    expect(journalEntries().filter((e) => e.batchId === bid)).toHaveLength(2);

    // Once the transient lock clears, re-running undoBatch completes the remaining 2 files cleanly.
    const finish = await undoBatch(bid, scope);
    expect(finish.ok).toBe(true);
    expect(readFileSync(b, "utf8")).toBe("b1\n");
    expect(readFileSync(a, "utf8")).toBe("a1\n");
    expect(journalEntries()).toHaveLength(0);
  });

  it("strips batchId when a single oversized batch overflows the 32 MiB cap so it never pretends to be whole", async () => {
    const chunk = Buffer.alloc(14 * 1024 * 1024, 0x41);
    const bid = allocateBatchId();
    await recordWrite(join(dir, "huge1.bin"), chunk, chunk, "edit", bid);
    await recordWrite(join(dir, "huge2.bin"), chunk, chunk, "edit", bid);
    await recordWrite(join(dir, "huge3.bin"), chunk, chunk, "edit", bid);

    expect(journalMemoryBytes()).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(journalEntries()).toHaveLength(2);
    // Remaining entries stay individually undoable without claiming batch `bid` is still complete.
    expect(journalEntries().every((e) => e.batchId === undefined)).toBe(true);
    const batchAttempt = await undoBatch(bid, createReadScope());
    expect(batchAttempt.ok).toBe(false);
  });
});

describe.skipIf(process.platform !== "win32")("undo with a different spelling of the same path", () => {
  it("finds the journal entry through a junction alias of the real directory", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const alias = join(dir, "alias");
    execFileSync("cmd", ["/c", "mklink", "/J", alias, real], { stdio: "ignore" });
    const realFile = join(real, "j.c");
    writeFileSync(realFile, "x\n");
    await makeWriteOperations().writeFile(realFile, "y\n");
    // The entry stores the real spelling; the lookup arrives through the junction, which only the canonical key matches.
    const result = await undoWrite(join(alias, "j.c"), dir, createReadScope());
    expect(result.ok).toBe(true);
    expect(readFileSync(join(real, "j.c"), "utf8")).toBe("x\n");
  });

  it("selects the newest entry chronologically when an older entry matches raw spelling and newer entries use canonical spelling", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const alias = join(dir, "alias");
    execFileSync("cmd", ["/c", "mklink", "/J", alias, real], { stdio: "ignore" });

    const scope = createReadScope();
    const aliasFile = join(alias, "seq.c");
    const realFile = join(real, "seq.c");
    const w = makeWriteOperations(undefined, scope);

    // #1 recorded under the junction spelling; #2 and #3 recorded under the canonical real path.
    await w.writeFile(aliasFile, "v1\n");
    await w.writeFile(realFile, "v2\n");
    await w.writeFile(realFile, "v3\n");
    const [e3, e2, e1] = journalEntries();
    expect([e3.id, e2.id, e1.id]).toEqual([e1.id + 2, e1.id + 1, e1.id]);

    // Undo via the junction spelling must revert #3 -> #2 -> #1 instead of letting old #1 shadow #3.
    const u3 = await undoWrite("seq.c", alias, scope);
    expect(u3.ok).toBe(true);
    if (!u3.ok) throw new Error("unreachable");
    expect(u3.entry.id).toBe(e3.id);
    expect(readFileSync(realFile, "utf8")).toBe("v2\n");

    const u2 = await undoWrite("seq.c", alias, scope);
    expect(u2.ok).toBe(true);
    if (!u2.ok) throw new Error("unreachable");
    expect(u2.entry.id).toBe(e2.id);
    expect(readFileSync(realFile, "utf8")).toBe("v1\n");

    const u1 = await undoWrite("seq.c", alias, scope);
    expect(u1).toMatchObject({ ok: true, action: "removed" });
    if (!u1.ok) throw new Error("unreachable");
    expect(u1.entry.id).toBe(e1.id);
    expect(existsSync(realFile)).toBe(false);
  });

  it("selects the newest entry chronologically across Windows case variants and 8.3 short paths when available", async () => {
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);

    const lower = join(dir, "longfilename.c");
    const upper = join(dir, "LONGFILENAME.C");
    await w.writeFile(lower, "c1\n");
    await w.writeFile(upper, "c2\n");
    const [latest] = journalEntries();

    // Looking up via the older lowercase spelling must still undo the newer uppercase entry first.
    const undone = await undoWrite("longfilename.c", dir, scope);
    expect(undone.ok).toBe(true);
    if (!undone.ok) throw new Error("unreachable");
    expect(undone.entry.id).toBe(latest.id);
    expect(readFileSync(lower, "utf8")).toBe("c1\n");

    // Exercise actual 8.3 short-name vs long-name ordering when the volume generates short names.
    const longDir = join(dir, "enpinlongdir_test");
    mkdirSync(longDir);
    const shortDir = (() => {
      const res = spawnSync("cmd", ["/c", `for %I in ("${longDir}") do @echo %~sI`], {
        encoding: "utf8",
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      return res.status === 0 ? res.stdout.trim() : "";
    })();
    if (shortDir && shortDir !== longDir) {
      await w.writeFile(join(shortDir, "app.c"), "s1\n");
      await w.writeFile(join(longDir, "app.c"), "s2\n");
      const undoShort = await undoWrite("app.c", shortDir, scope);
      expect(undoShort.ok).toBe(true);
      if (!undoShort.ok) throw new Error("unreachable");
      expect(readFileSync(join(longDir, "app.c"), "utf8")).toBe("s1\n");
    }
  });

  it("preserves path-drift and missing-file protection after junction retargeting or deletion", async () => {
    const realA = join(dir, "realA");
    const realB = join(dir, "realB");
    mkdirSync(realA);
    mkdirSync(realB);
    const alias = join(dir, "alias");
    execFileSync("cmd", ["/c", "mklink", "/J", alias, realA], { stdio: "ignore" });

    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    writeFileSync(join(realA, "d.c"), "a0\n");
    writeFileSync(join(realB, "d.c"), "b0\n");
    await w.writeFile(join(alias, "d.c"), "a1\n");
    // A newer record on the new destination must not become the alias's undo target.
    await w.writeFile(join(realB, "d.c"), "a1\n");

    // Retarget the junction to realB (same byte content in d.c, different inode/dev): must refuse without mutating either dir.
    execFileSync("cmd", ["/c", "rmdir", alias], { stdio: "ignore" });
    execFileSync("cmd", ["/c", "mklink", "/J", alias, realB], { stdio: "ignore" });
    const drifted = await undoWrite(join(alias, "d.c"), dir, scope);
    expect(drifted.ok).toBe(false);
    expect(readFileSync(join(realA, "d.c"), "utf8")).toBe("a1\n");
    expect(readFileSync(join(realB, "d.c"), "utf8")).toBe("a1\n");

    // Also verify missing-target refusal selects the newest canonical entry when the file was deleted externally.
    rmSync(join(realA, "d.c"));
    await w.writeFile(join(realA, "m.c"), "m1\n");
    execFileSync("cmd", ["/c", "rmdir", alias], { stdio: "ignore" });
    execFileSync("cmd", ["/c", "mklink", "/J", alias, realA], { stdio: "ignore" });
    await w.writeFile(join(realA, "m.c"), "m2\n");
    rmSync(join(realA, "m.c"));

    const missing = await undoWrite(join(alias, "m.c"), dir, scope);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/已被删除/);
  });

  it("keeps numeric shorthand vs path precedence when a numeric filename is edited via a junction", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const alias = join(dir, "alias");
    execFileSync("cmd", ["/c", "mklink", "/J", alias, real], { stdio: "ignore" });

    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    // Entry #1 touches an unrelated file; #2 and #3 touch a literal file named after entry #1's numeric ID.
    await w.writeFile(join(dir, "other.c"), "o1\n");
    const [otherEntry] = journalEntries();
    const numName = String(otherEntry.id);
    await w.writeFile(join(alias, numName), "n1\n");
    await w.writeFile(join(real, numName), "n2\n");
    const [newestNumEntry] = journalEntries();

    // Target `numName` from `alias` must undo newest write #3 to file `numName`, not fail or resolve as otherEntry.
    const fileUndo = await undoWrite(numName, alias, scope);
    expect(fileUndo.ok).toBe(true);
    if (!fileUndo.ok) throw new Error("unreachable");
    expect(fileUndo.entry.id).toBe(newestNumEntry.id);
    expect(readFileSync(join(real, numName), "utf8")).toBe("n1\n");

    // Unrelated non-numeric path still reports NOT_FOUND without touching other entries.
    const unrelated = await undoWrite("nonexistent.c", alias, scope);
    expect(unrelated.ok).toBe(false);
    if (!unrelated.ok) expect(unrelated.fault?.code).toBe("NOT_FOUND");

    // Removing the remaining journaled entry for `numName`, then repeating `numName` falls back to numeric ID.
    expect((await undoWrite(numName, alias, scope)).ok).toBe(true);
    expect(existsSync(join(real, numName))).toBe(false);

    const idUndo = await undoWrite(numName, alias, scope);
    expect(idUndo).toMatchObject({ ok: true, action: "removed" });
    if (!idUndo.ok) throw new Error("unreachable");
    expect(idUndo.entry.id).toBe(otherEntry.id);
    expect(existsSync(join(dir, "other.c"))).toBe(false);
  });
});

describe("undo path-lookup protection invariants", () => {
  it("refuses unrelated paths without touching existing journaled files and preserves numeric ID semantics", async () => {
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    const a = join(dir, "a.c");
    const b = join(dir, "b.c");
    writeFileSync(a, "a0\n");
    writeFileSync(b, "b0\n");
    await w.writeFile(a, "a1\n");
    await w.writeFile(b, "b1\n");
    const [entryB, entryA] = journalEntries();

    const miss = await undoWrite("c.c", dir, scope);
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.fault?.code).toBe("NOT_FOUND");
    expect(readFileSync(a, "utf8")).toBe("a1\n");
    expect(readFileSync(b, "utf8")).toBe("b1\n");

    // Bare numeric ID targets entryB, while `#id` targets entryA.
    const byNum = await undoWrite(String(entryB.id), dir, scope);
    expect(byNum.ok).toBe(true);
    expect(readFileSync(b, "utf8")).toBe("b0\n");
    const byHash = await undoWrite(`#${entryA.id}`, dir, scope);
    expect(byHash.ok).toBe(true);
    expect(readFileSync(a, "utf8")).toBe("a0\n");
  });

  it("refuses leaf-symlink replacement without following the symlink to a newer write on its target", async () => {
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    const target = join(dir, "target.txt");
    const other = join(dir, "other.txt");
    writeFileSync(target, "t0\n");
    writeFileSync(other, "o0\n");
    await w.writeFile(target, "t1\n");
    await w.writeFile(other, "o1\n");

    rmSync(target);
    try {
      symlinkSync(other, target);
    } catch {
      return;
    }

    const res = await undoWrite("target.txt", dir, scope);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/符号链接/);
    expect(readFileSync(other, "utf8")).toBe("o1\n");
  });
});
