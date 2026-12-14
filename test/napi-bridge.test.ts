import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { NapiCoreSession, resolveNativeNapiBinary, _resetNapiLoaderCacheForTests } from "../src/native-napi";
import { clearJournal, journalEntries } from "../src/journal";
import { withCooperativeFileLocks } from "../src/file-lock";

const hasNapiBinary = (() => {
  const probe = new NapiCoreSession(tmpdir());
  const ok = probe.isAvailable();
  probe.destroy();
  return ok;
})();

if (!hasNapiBinary && process.env.ENPIN_CANDIDATE_ROOT) throw new Error("Candidate N-API addon failed to load");
const entry = path.resolve(process.env.ENPIN_CANDIDATE_ROOT || ".", "src/index.ts");
const describeNapi = hasNapiBinary ? describe : describe.skip;

describeNapi("in-process Rust N-API bridge (enpin-napi)", () => {
  let dir: string;

  beforeEach(() => {
    clearJournal();
    dir = mkdtempSync(path.join(tmpdir(), "pi-napi-test-"));
  });

  afterEach(() => {
    clearJournal();
    delete process.env.ENPIN_NAPI_FORCE_ASYNC;
    delete process.env.ENPIN_DISABLE_NAPI;
    _resetNapiLoaderCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("releases the speculative ADS guard if recovery logging refuses a cached edit", () => {
    const target = path.join(dir, "wal.c");
    writeFileSync(target, "before\n");
    const probe = spawnSync(process.execPath, ["-e", `
      const addon = require(process.argv[1]);
      const session = addon.createSession(process.cwd(), null);
      const absPath = process.argv[2];
      const call = (op, args) => JSON.parse(addon.invokeSync(session, op, JSON.stringify({ absPath, ...args })));
      if (!call("pi_read", {}).ok) process.exit(2);
      console.log(JSON.stringify(call("pi_edit", { edits: [{ oldText: "before", newText: "after" }] })));
      addon.destroySession(session);
    `, resolveNativeNapiBinary()!, target], {
      cwd: dir, env: { ...process.env, ENPIN_RECOVERY_ROOT: dir }, encoding: "utf8", timeout: 10000,
    });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout).toContain("RECOVERY_REFUSED");
    expect(readFileSync(target, "utf8")).toBe("before\n");
    expect(statSync(target).nlink).toBe(1);
    expect(readdirSync(dir)).toEqual(["wal.c"]);
  });

  it("reports a dispatched edit and keeps undo available after a late abort", async () => {
    process.env.ENPIN_NAPI_FORCE_ASYNC = "1";
    const session = new NapiCoreSession(dir);
    const absPath = path.join(dir, "cancel.c");
    writeFileSync(absPath, "before\n");
    const controller = new AbortController();
    try {
      const edit = session.editExact({ absPath, edits: [{ oldText: "before", newText: "after" }] }, controller.signal);
      controller.abort();
      expect((await edit)?.changed).toBe(true);
      expect(readFileSync(absPath, "utf8")).toBe("after\n");
      await session.undo({ cwd: dir });
      expect(readFileSync(absPath, "utf8")).toBe("before\n");
      await expect(session.editExact({ absPath, edits: [{ oldText: "before", newText: "after" }] }, controller.signal)).rejects.toThrow();
      expect(readFileSync(absPath, "utf8")).toBe("before\n");
    } finally {
      session.destroy();
    }
  });

  it("loads with matching version and honors ENPIN_DISABLE_NAPI opt-out", () => {
    const s1 = new NapiCoreSession(dir);
    expect(s1.isAvailable()).toBe(true);
    expect(s1.getStatus().engine).toBe("rust-napi");
    s1.destroy();

    process.env.ENPIN_DISABLE_NAPI = "1";
    const s2 = new NapiCoreSession(dir);
    expect(s2.isAvailable()).toBe(false);
    expect(s2.getStatus().engine).toBe("node");
    s2.destroy();
  });

  it("executes Pi read -> edit -> /enpin-undo preserving GBK+CRLF and UTF-8+LF across 862B, 32KiB, and 1MiB", async () => {
    const ctx = { cwd: dir, hasUI: false, ui: { notify() {} } } as any;
    const loaded = await discoverAndLoadExtensions([entry], dir, dir);
    const ext = loaded.extensions.find((e) => e.tools.has("edit"))!;
    expect(ext).toBeDefined();
    const read = ext.tools.get("read")!.definition;
    const edit = ext.tools.get("edit")!.definition;
    const grep = ext.tools.get("grep")!.definition;
    const undo = ext.commands.get("enpin-undo")!;

    for (const [name, encoding, eol, size] of [
      ["small_gbk.c", "GBK", "\r\n", 862],
      ["medium_utf8.c", "UTF-8", "\n", 32768],
      ["large_utf8.c", "UTF-8", "\n", 1048576],
    ] as const) {
      const f = path.join(dir, name);
      const prefix = [`// 电机控制`, `int motor_speed = 17;`, `// `].join(eol);
      const pad = Math.max(16, size - Buffer.byteLength(prefix + eol));
      const body = prefix + "a".repeat(pad) + eol;
      const orig = iconv.encode(body, encoding);
      const expected = iconv.encode(body.replace("17", "29"), encoding);
      writeFileSync(f, orig);

      const readRes = await read.execute("r1", { path: f }, undefined, undefined, ctx);
      expect(JSON.stringify(readRes.content)).toContain("电机控制");

      const editRes = await edit.execute(
        "e1",
        { path: f, edits: [{ oldText: "motor_speed = 17", newText: "motor_speed = 29" }] },
        undefined,
        undefined,
        ctx,
      );
      expect(readFileSync(f).equals(expected)).toBe(true);
      expect((editRes.details as any)?.status).toBe("applied");

      const notes: string[] = [];
      await undo.handler("list", { ...ctx, ui: { notify(msg: string) { notes.push(msg); } } });
      expect(notes.join("\n")).toContain(name);

      const grepRes = await grep.execute("g1", { pattern: "电机控制", path: dir }, undefined, undefined, ctx);
      expect((grepRes.details as any)?.searchedWith).toContain("rust-native");
      expect(JSON.stringify(grepRes.content)).toContain(name);

      await undo.handler("", ctx);
      expect(readFileSync(f).equals(orig)).toBe(true);
    }
  });

  it("enforces STALE_READ when file changes externally after N-API read and preserves NOOP_LOOP guard", async () => {
    const ctx = { cwd: dir, hasUI: false, ui: { notify() {} } } as any;
    const loaded = await discoverAndLoadExtensions([entry], dir, dir);
    const ext = loaded.extensions.find((e) => e.tools.has("edit"))!;
    const read = ext.tools.get("read")!.definition;
    const edit = ext.tools.get("edit")!.definition;

    const f = path.join(dir, "stale.c");
    writeFileSync(f, "int speed = 10;\n");
    await read.execute("r1", { path: f }, undefined, undefined, ctx);

    // No-op edit twice triggers NOOP_LOOP without modifying disk.
    const noop1 = await edit.execute(
      "n1",
      { path: f, edits: [{ oldText: "speed = 10", newText: "speed = 10" }] },
      undefined,
      undefined,
      ctx,
    );
    expect((noop1.details as any)?.status).toBe("unchanged");
    expect((noop1.details as any)?.noopLoop).toBe(false);

    const noop2 = await edit.execute(
      "n2",
      { path: f, edits: [{ oldText: "speed = 10", newText: "speed = 10" }] },
      undefined,
      undefined,
      ctx,
    );
    expect((noop2.details as any)?.noopLoop).toBe(true);

    // External modification must cause STALE_READ refusal.
    writeFileSync(f, "int speed = 11;\n");
    await expect(
      edit.execute(
        "e2",
        { path: f, edits: [{ oldText: "speed = 11", newText: "speed = 20" }] },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/STALE_READ/);
    expect(readFileSync(f, "utf8")).toBe("int speed = 11;\n");
  });

  it("matches behavior under ENPIN_NAPI_FORCE_ASYNC=1 and coordinates Windows kernel mutex with file-lock.ts", async () => {
    process.env.ENPIN_NAPI_FORCE_ASYNC = "1";
    const s = new NapiCoreSession(dir);
    try {
      const f = path.join(dir, "async_interop.c");
      writeFileSync(f, "int v = 1;\n");
      const r = await s.read({ absPath: f });
      expect(r?.text).toContain("int v = 1;");

      // Run N-API edit and Node file-lock critical section concurrently on the same file:
      // both share the same default lock root + Windows Named Mutex / .lock coordination.
      const order: string[] = [];
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      const nodeLockTask = withCooperativeFileLocks([f], async () => {
        order.push("node-enter");
        entered();
        await new Promise((res) => setTimeout(res, 60));
        order.push("node-exit");
      });
      await Promise.race([ready, nodeLockTask]);
      const rustEditTask = s.editExact({
        absPath: f,
        displayPath: "async_interop.c",
        edits: [{ oldText: "v = 1", newText: "v = 2" }],
      }).then((out) => {
        order.push("rust-done");
        return out;
      });
      const [, out] = await Promise.all([nodeLockTask, rustEditTask]);
      expect(out?.applied).toBe(true);
      expect(readFileSync(f, "utf8")).toBe("int v = 2;\n");
      // On Windows & POSIX, Rust must wait until Node releases the cooperative lock.
      expect(order.indexOf("node-exit")).toBeLessThan(order.indexOf("rust-done"));
    } finally {
      s.destroy();
    }
  });

  it("matches Pi read truncation, offset/limit, hashlines, mixed-EOL notice, image fallback, and ENOENT via N-API fast path", async () => {
    const ctx = { cwd: dir, hasUI: false, ui: { notify() {} } } as any;
    const loaded = await discoverAndLoadExtensions([entry], dir, dir);
    const ext = loaded.extensions.find((e) => e.tools.has("read"))!;
    const read = ext.tools.get("read")!.definition;

    // 1. 1MiB truncation parity (details.truncation + continuation footer)
    const bigPath = path.join(dir, "big.c");
    const bigLines = Array.from({ length: 4000 }, (_, i) => `int row_${String(i + 1).padStart(4, "0")} = ${"x".repeat(250)};`);
    writeFileSync(bigPath, bigLines.join("\n") + "\n", "utf8");
    const bigRes = await read.execute("r-big", { path: bigPath }, undefined, undefined, ctx);
    const bigText = (bigRes.content[0] as any)?.text ?? "";
    expect((bigRes.details as any)?.truncation?.truncated).toBe(true);
    expect((bigRes.details as any)?.truncation?.truncatedBy).toBe("bytes");
    expect(bigText).toContain("50.0KB limit). Use offset=");

    // 2. Single line exceeding 50KiB triggers firstLineExceedsLimit message
    const hugeLinePath = path.join(dir, "hugeline.txt");
    writeFileSync(hugeLinePath, "a".repeat(60 * 1024) + "\nnext\n", "utf8");
    const hugeRes = await read.execute("r-huge", { path: hugeLinePath }, undefined, undefined, ctx);
    expect((hugeRes.details as any)?.truncation?.firstLineExceedsLimit).toBe(true);
    expect((hugeRes.content[0] as any)?.text).toContain("exceeds 50.0KB limit");

    // 3. offset + limit slice and out-of-bounds offset error
    const slicePath = path.join(dir, "slice.c");
    writeFileSync(slicePath, "one\ntwo\nthree\nfour\nfive\n", "utf8");
    const sliceRes = await read.execute("r-slice", { path: slicePath, offset: 2, limit: 2 }, undefined, undefined, ctx);
    const sliceText = (sliceRes.content[0] as any)?.text ?? "";
    expect(sliceText).toContain("two\nthree");
    expect(sliceText).toContain("more lines in file. Use offset=4 to continue.");
    await expect(read.execute("r-oob", { path: slicePath, offset: 99 }, undefined, undefined, ctx)).rejects.toThrow(/beyond end of file/i);

    // 4. Explicit hashlines=true and .enpin.json hashlines: true formatting on UTF-8 BOM + CRLF
    const expHlRes = await read.execute("r-exp-hl", { path: slicePath, offset: 1, limit: 2, hashlines: true }, undefined, undefined, ctx);
    expect((expHlRes.content[0] as any)?.text ?? "").toMatch(/^1:[0-9a-f]{2}\|one\n2:[0-9a-f]{2}\|two/m);

    const hlDir = path.join(dir, "hl-sub");
    mkdirSync(hlDir, { recursive: true });
    writeFileSync(path.join(hlDir, ".enpin.json"), JSON.stringify({ hashlines: true }, null, 2), "utf8");
    const hlPath = path.join(hlDir, "hl.c");
    writeFileSync(hlPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\r\nbeta\r\n", "utf8")]));
    const hlRes = await read.execute("r-hl", { path: hlPath }, undefined, undefined, ctx);
    const hlText = (hlRes.content[0] as any)?.text ?? "";
    expect(hlText).toMatch(/^1:[0-9a-f]{2}\|alpha\n2:[0-9a-f]{2}\|beta/m);

    // 5. Mixed EOL notice header + charset metadata
    const mixedPath = path.join(dir, "mixed.c");
    writeFileSync(mixedPath, "line1\r\nline2\nline3\r\n", "utf8");
    const mixedRes = await read.execute("r-mixed", { path: mixedPath }, undefined, undefined, ctx);
    expect(JSON.stringify(mixedRes.content)).toContain("MIXED (CRLF+LF)");
    expect((mixedRes.details as any)?.charset?.lineEnding).toBe("MIXED");

    // 6. PNG image fallback returns image content block
    const pngPath = path.join(dir, "pixel.png");
    const png1x1 = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    writeFileSync(pngPath, png1x1);
    const pngRes = await read.execute("r-png", { path: pngPath }, undefined, undefined, ctx);
    expect(pngRes.content.some((c: any) => c.type === "image")).toBe(true);

    // 7. Missing file throws ENOENT
    await expect(read.execute("r-missing", { path: path.join(dir, "nope.c") }, undefined, undefined, ctx)).rejects.toThrow(/ENOENT|no such file|cannot find/i);
  });
});
