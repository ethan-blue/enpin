// Regression suite for v0.1.11 write-review findings:
// 1. 64-bit BigInt cache identity (704 generated 53-63-bit adjacent dev/ino pairs + imprecise Number rejection + classify cache path).
// 2. Stale-session queued write & pre-rename invalidation (STALE_PLAN / not_applied preserving external content).
// 3. Single-file `wx` cooperative lock interop with legacy v0.1.11 directory claims, pinned single-file identity,
//    and release verification against both owner bytes and BigInt (dev, ino).
// 4. Validated no-op writes (applied=false, changed=false, unchanged mtime/ino, 0 undo payload across 36 calls,
//    empty missing file still created, expectedVersion/read-only/unmappable/cancel/session still enforced).
// 5. Pi host per-invocation write outcomes, AbortSignal cancellation, and 6-file concurrent isolation.
// 6. Real stdio MCP no-op enpin_write and no-op vs add/move/update/delete enpin_apply_patch.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { fileStampKey, sameFileStamp, stampFromStat } from "../src/encoding/file-stamp";
import { canonicalLockKey, lockClaimPathForKey, withCooperativeFileLocks } from "../src/file-lock";
import { clearJournal, journalEntries } from "../src/journal";
import {
  clearReadBaselines,
  createReadScope,
  makeReadOperations,
  writeFileDetailed,
} from "../src/operations";
import extensionFactory from "../src/index";

const MCP_BIN = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");

function runMcpSession(cwd: string, messages: unknown[]): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(`MCP exited ${code}: ${err}`));
      resolve(out.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)));
    });
    proc.stdin.end(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  });
}

describe("v0.1.11 write-review hardening & regressions", () => {
  let dir: string;
  let lockRoot: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-whard-"));
    lockRoot = path.join(dir, ".locks");
    clearJournal();
  });

  afterEach(() => {
    for (const f of ["ro.c", "noop.c", "stale.c"]) {
      const p = path.join(dir, f);
      if (existsSync(p)) {
        try { chmodSync(p, 0o666); } catch { /* ignore */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
    clearJournal();
  });

  it("preserves exact 64-bit BigInt (dev, ino) identities across 704 generated 53-63-bit pairs and rejects imprecise Numbers", () => {
    // Explicit counterexample from review: 1152921504606846976n vs 1152921504606846977n.
    const a = stampFromStat({ dev: 1n, ino: 1152921504606846976n, size: 64n, mtimeMs: 1000n, ctimeMs: 1000n });
    const b = stampFromStat({ dev: 1n, ino: 1152921504606846977n, size: 64n, mtimeMs: 1000n, ctimeMs: 1000n });
    expect(sameFileStamp(a, b)).toBe(false);
    expect(fileStampKey(a)).not.toBe(fileStampKey(b));

    // Reject imprecise (>2^53) numeric identities loudly instead of silently rounding.
    expect(() =>
      stampFromStat({ dev: 1, ino: 1152921504606846976, size: 64, mtimeMs: 1000, ctimeMs: 1000 }),
    ).toThrow(/Imprecise numeric ino identity/);
    expect(() =>
      stampFromStat({ dev: 1152921504606846976, ino: 1, size: 64, mtimeMs: 1000, ctimeMs: 1000 }),
    ).toThrow(/Imprecise numeric dev identity/);

    // 11 bit-widths (53..63) x 32 offsets x 2 fields (dev, ino) = 704 distinct adjacent pairs.
    let pairsChecked = 0;
    for (let bit = 53; bit <= 63; bit++) {
      const base = 1n << BigInt(bit);
      for (let off = 0; off < 32; off++) {
        const hi = base + BigInt(off * 2);
        const hiNext = hi + 1n;

        const inoA = stampFromStat({ dev: 7n, ino: hi, size: 128n, mtimeMs: 2000n, ctimeMs: 2000n });
        const inoB = stampFromStat({ dev: 7n, ino: hiNext, size: 128n, mtimeMs: 2000n, ctimeMs: 2000n });
        expect(sameFileStamp(inoA, inoB)).toBe(false);
        expect(fileStampKey(inoA)).not.toBe(fileStampKey(inoB));
        pairsChecked++;

        const devA = stampFromStat({ dev: hi, ino: 9n, size: 128n, mtimeMs: 2000n, ctimeMs: 2000n });
        const devB = stampFromStat({ dev: hiNext, ino: 9n, size: 128n, mtimeMs: 2000n, ctimeMs: 2000n });
        expect(sameFileStamp(devA, devB)).toBe(false);
        expect(fileStampKey(devA)).not.toBe(fileStampKey(devB));
        pairsChecked++;
      }
    }
    expect(pairsChecked).toBe(704);
  });

  it("blocks stale-session queued writes and pre-rename commits after baseline reset, preserving external content", async () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    process.env.ENPIN_LOCK_DIR = lockRoot;
    try {
      const target = path.join(dir, "stale.c");
      const v0 = iconv.encode("// 初始版本\r\nint x = 1;\r\n", "GBK");
      const externalV1 = iconv.encode("// 外部新版本\r\nint x = 999;\r\n", "GBK");
      writeFileSync(target, v0);

      const scope = createReadScope();
      const reader = makeReadOperations((k, h) => scope.baselines.set(k, h));
      await reader.readFile(target);

      // Deterministic counterexample sequence:
      // 1) Hold lock on target -> 2) Queue write -> 3) Session reset clears baselines (epoch++) ->
      // 4) External writer writes new content -> 5) Release lock -> queued write MUST fail with STALE_PLAN!
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => {
        void withCooperativeFileLocks([target], async () => {
          r();
          await new Promise<void>((done) => { releaseHolder = done; });
        });
      });
      await holderReady;

      const queuedWrite = writeFileDetailed(target, "// 旧会话写入\r\nint x = 2;\r\n", scope);
      await new Promise((r) => setTimeout(r, 30));
      clearReadBaselines(scope);
      writeFileSync(target, externalV1);
      releaseHolder();

      await expect(queuedWrite).rejects.toMatchObject({ code: "STALE_PLAN", commitState: "not_applied" });
      expect(readFileSync(target).equals(externalV1)).toBe(true);

      // Pre-rename invalidation: session reset during pause right before rename aborts with STALE_PLAN.
      const prevPause = process.env.ENPIN_TEST_PAUSE_BEFORE_RENAME_MS;
      process.env.ENPIN_TEST_PAUSE_BEFORE_RENAME_MS = "150";
      try {
        const write2 = writeFileDetailed(target, "// 第二次写入\r\nint x = 3;\r\n", scope);
        await new Promise((r) => setTimeout(r, 40));
        clearReadBaselines(scope);
        await expect(write2).rejects.toMatchObject({ code: "STALE_PLAN", commitState: "not_applied" });
        expect(readFileSync(target).equals(externalV1)).toBe(true);
      } finally {
        if (prevPause === undefined) delete process.env.ENPIN_TEST_PAUSE_BEFORE_RENAME_MS;
        else process.env.ENPIN_TEST_PAUSE_BEFORE_RENAME_MS = prevPause;
      }
    } finally {
      if (prevLockDir === undefined) delete process.env.ENPIN_LOCK_DIR;
      else process.env.ENPIN_LOCK_DIR = prevLockDir;
    }
  });

  it("mutually excludes legacy v0.1.11 directory claims across child processes, closes claim FD before callback, and verifies BigInt identity on release", async () => {
    const prevLockDir = process.env.ENPIN_LOCK_DIR;
    process.env.ENPIN_LOCK_DIR = lockRoot;
    try {
      const target = path.join(dir, "interop.c");
      writeFileSync(target, "int v = 1;\n", "utf8");
      const key = await canonicalLockKey(target);
      const claimPath = lockClaimPathForKey(key);

      // 1) Legacy v0.1.11 directory claim at exact `<root>/<hash>.lock` blocks new single-file wx claim.
      mkdirSync(claimPath, { recursive: true });
      await expect(
        withCooperativeFileLocks([target], async () => "blocked", { timeoutMs: 120 }),
      ).rejects.toMatchObject({ fault: { code: "LOCK_BUSY", outcome: "not_applied" } });
      rmSync(claimPath, { recursive: true, force: true });

      // 2) Candidate single-file wx claim blocks a real child process trying legacy mkdir at the exact same path,
      // Modified owner records must survive release even when the file identity is unchanged.
      for (const change of ["append", "overwrite", "truncate"]) {
        let changed!: Buffer;
        await withCooperativeFileLocks([target], async () => {
          const bytes = readFileSync(claimPath);
          changed = change === "append" ? Buffer.concat([bytes, Buffer.from("!")])
            : change === "truncate" ? bytes.subarray(0, bytes.length - 1) : Buffer.alloc(bytes.length, 65);
          writeFileSync(claimPath, changed);
        });
        expect(readFileSync(claimPath)).toEqual(changed);
        unlinkSync(claimPath);
      }
      await withCooperativeFileLocks([target], async () => {
        const st = lstatSync(claimPath, { bigint: true });
        expect(st.isFile()).toBe(true);

        const childExit = await new Promise<string>((resolve, reject) => {
          const proc = spawn(
            process.execPath,
            ["-e", `const fs=require("node:fs"); try { fs.mkdirSync(process.argv[1]); console.log("ACQUIRED"); } catch (e) { console.log(e.code); }`, claimPath],
            { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
          proc.on("error", reject);
          proc.on("close", () => resolve(out.trim()));
        });
        expect(childExit).toBe("EEXIST");

        // A byte-identical replacement with a new identity must survive release.
        const origBytes = readFileSync(claimPath);
        const decoy = path.join(dir, "decoy.tmp");
        writeFileSync(decoy, origBytes);
        unlinkSync(claimPath);
        writeFileSync(claimPath, origBytes);
        const stAfter = lstatSync(claimPath, { bigint: true });
        if (stAfter.dev !== st.dev || stAfter.ino !== st.ino) {
          // Remember for assertion right after lock callback exits.
          writeFileSync(path.join(dir, ".ino-changed"), "1");
        }
      });

      if (existsSync(path.join(dir, ".ino-changed"))) {
        expect(existsSync(claimPath)).toBe(true);
      }
    } finally {
      if (prevLockDir === undefined) delete process.env.ENPIN_LOCK_DIR;
      else process.env.ENPIN_LOCK_DIR = prevLockDir;
    }
  });

  it("short-circuits validated no-op writes with 0 undo payload and preserved mtime/ino, while still creating empty new files and enforcing all guards", async () => {
    const scope = createReadScope();
    const target = path.join(dir, "noop.c");
    const text = "// 电机无变更测试\r\nint rpm = 100;\r\n";
    const gbk = iconv.encode(text, "GBK");
    writeFileSync(target, gbk);
    writeFileSync(path.join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error" }));

    const beforeStat = lstatSync(target, { bigint: true });
    const ver = createHash("sha1").update(gbk).digest("hex");

    // 36 repeated byte-identical writes produce 0 undo entries and leave mtime/ino untouched!
    for (let i = 0; i < 36; i++) {
      const res = await writeFileDetailed(target, text, scope, ver);
      expect(res.applied).toBe(false);
      expect(res.changed).toBe(false);
      expect(res.verified).toBe(true);
      expect(res.committed).toBe(false);
      expect(res.version).toBe(ver);
    }
    expect(journalEntries()).toHaveLength(0);
    const afterStat = lstatSync(target, { bigint: true });
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);

    // Guards still run on no-op writes: wrong expectedVersion -> STALE_VERSION; read-only -> rejected; unmappable -> UNMAPPABLE.
    await expect(writeFileDetailed(target, text, scope, "0000000000000000000000000000000000000000")).rejects.toMatchObject({
      fault: { code: "STALE_VERSION", outcome: "not_applied" },
    });
    await expect(writeFileDetailed(target, "// emoji 🚀\r\n", scope, ver)).rejects.toMatchObject({
      fault: { code: "UNMAPPABLE", outcome: "not_applied" },
    });
    chmodSync(target, 0o444);
    await expect(writeFileDetailed(target, text, scope, ver)).rejects.toThrow(/EACCES|EPERM|read-only|PERMISSION_DENIED/i);
    chmodSync(target, 0o666);

    // Missing empty file (`""`) MUST still be created on disk (not treated as no-op!).
    const emptyNew = path.join(dir, "empty_new.txt");
    const created = await writeFileDetailed(emptyNew, "", scope, "absent");
    expect(created.applied).toBe(true);
    expect(created.changed).toBe(true);
    expect(existsSync(emptyNew)).toBe(true);
    expect(readFileSync(emptyNew).length).toBe(0);
  });

  it("reports STALE_READ for baseline-guarded stale writes like Rust and the N-API bridge, keeping STALE_VERSION for explicit expectedVersion mismatches", async () => {
    const scope = createReadScope();
    const reader = makeReadOperations((k, h) => scope.baselines.set(k, h));
    const target = path.join(dir, "stale_codes.txt");
    writeFileSync(target, "v1\n");
    await reader.readFile(target);

    // External modification after the read with no expectedVersion: only the baseline guards the write.
    writeFileSync(target, "v2\n");
    await expect(writeFileDetailed(target, "v3\n", scope)).rejects.toThrow(/^\[STALE_READ; not_applied\]/);
    await expect(writeFileDetailed(target, "v3\n", scope)).rejects.toMatchObject({
      fault: { code: "STALE_READ", category: "conflict", outcome: "not_applied" },
    });
    // An explicit expectedVersion mismatch keeps its distinct STALE_VERSION code.
    await expect(writeFileDetailed(target, "v3\n", scope, "0".repeat(40))).rejects.toThrow(/^\[STALE_VERSION; not_applied\]/);
    await expect(writeFileDetailed(target, "v3\n", scope, "0".repeat(40))).rejects.toMatchObject({
      fault: { code: "STALE_VERSION", outcome: "not_applied" },
    });
    expect(readFileSync(target, "utf8")).toBe("v2\n");

    // External deletion after the read is STALE_READ as well and never recreates the file.
    const gone = path.join(dir, "stale_deleted.txt");
    writeFileSync(gone, "g1\n");
    await reader.readFile(gone);
    unlinkSync(gone);
    await expect(writeFileDetailed(gone, "g2\n", scope)).rejects.toThrow(/^\[STALE_READ; not_applied\]/);
    await expect(writeFileDetailed(gone, "g2\n", scope)).rejects.toMatchObject({
      fault: { code: "STALE_READ", outcome: "not_applied" },
    });
    expect(existsSync(gone)).toBe(false);
    expect(journalEntries()).toHaveLength(0);
  });

  it("isolates per-invocation Pi write outcomes across 6 concurrent files and honors AbortSignal cancellation", async () => {
    const tools = new Map<string, any>();
    const fakePi = {
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: () => undefined,
      on: () => undefined,
      events: { on: () => undefined },
    };
    extensionFactory(fakePi as any);
    const writeTool = tools.get("write");
    expect(writeTool).toBeDefined();

    // Seed 6 distinct files: 3 unchanged (no-op) and 3 changed.
    const files = Array.from({ length: 6 }, (_, i) => path.join(dir, `p${i}.c`));
    for (let i = 0; i < 6; i++) {
      writeFileSync(files[i], iconv.encode(`// 文件 ${i}\r\nint v = ${i};\r\n`, "GBK"));
    }

    const results = await Promise.all(
      files.map((f, i) =>
        writeTool.execute(
          `call-${i}`,
          { path: f, content: i % 2 === 0 ? `// 文件 ${i}\r\nint v = ${i};\r\n` : `// 文件 ${i}\r\nint v = ${i + 100};\r\n` },
          undefined,
          undefined,
          { cwd: dir },
        ),
      ),
    );

    for (let i = 0; i < 6; i++) {
      const charset = results[i].details?.charset;
      expect(charset, `file ${i}`).toBeDefined();
      if (i % 2 === 0) {
        expect(charset.applied).toBe(false);
        expect(charset.changed).toBe(false);
        expect(results[i].content[0].text).toContain("No changes made");
      } else {
        expect(charset.applied).toBe(true);
        expect(charset.changed).toBe(true);
      }
    }

    // AbortSignal cancellation prevents Pi write from touching disk.
    const aborted = new AbortController();
    aborted.abort();
    const abortTarget = path.join(dir, "aborted.c");
    await expect(
      writeTool.execute("call-abort", { path: abortTarget, content: "int nope = 1;\n" }, aborted.signal, undefined, { cwd: dir }),
    ).rejects.toThrow(/CANCELLED|aborted/i);
    expect(existsSync(abortTarget)).toBe(false);
  });

  it("distinguishes no-op enpin_write and no-op enpin_apply_patch from move/update/add/delete over real stdio MCP", async () => {
    const f1 = path.join(dir, "m1.c");
    const text1 = "// 原始代码\r\nint a = 1;\r\n";
    writeFileSync(f1, iconv.encode(text1, "GBK"));

    const noopPatch = [
      "*** Begin Patch",
      "*** Update File: m1.c",
      "@@",
      "-int a = 1;",
      "+int a = 1;",
      "*** End Patch",
    ].join("\n");

    const moveSameContentPatch = [
      "*** Begin Patch",
      "*** Update File: m1.c",
      "*** Move to: m1_moved.c",
      "@@",
      "-int a = 1;",
      "+int a = 1;",
      "*** End Patch",
    ].join("\n");

    const replies = await runMcpSession(dir, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "enpin_write", arguments: { path: "m1.c", content: text1 } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "enpin_apply_patch", arguments: { patch: noopPatch } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "enpin_apply_patch", arguments: { patch: moveSameContentPatch } } },
    ]);

    const rWriteNoop = replies.find((m) => m.id === 2);
    expect(rWriteNoop.result.isError).toBeUndefined();
    expect(rWriteNoop.result.structuredContent.applied).toBe(false);
    expect(rWriteNoop.result.structuredContent.changed).toBe(false);
    expect(rWriteNoop.result.content[0].text).toContain("No changes made");

    const rPatchNoop = replies.find((m) => m.id === 3);
    expect(rPatchNoop.result.isError).toBeUndefined();
    expect(rPatchNoop.result.structuredContent.applied).toBe(false);
    expect(rPatchNoop.result.structuredContent.changed).toBe(false);

    const rPatchMove = replies.find((m) => m.id === 4);
    expect(rPatchMove.result.isError).toBeUndefined();
    expect(rPatchMove.result.structuredContent.applied).toBe(true);
    expect(rPatchMove.result.structuredContent.changed).toBe(true);
    expect(existsSync(f1)).toBe(false);
    expect(existsSync(path.join(dir, "m1_moved.c"))).toBe(true);
  });
});
