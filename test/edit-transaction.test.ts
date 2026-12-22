import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync, chmodSync, linkSync, symlinkSync, renameSync, readdirSync, lstatSync, mkdirSync, existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { executeApplyPatch } from "../src/edit/apply-patch-core";
import { atomicReplace, createReadScope, commitPlanLocked, makeReadOperations, makeWriteOperations, prepareEdit, withPathLock } from "../src/operations";
import { clearConfigCache } from "../src/config";

let dir: string;
beforeEach(() => {
  clearConfigCache();
  dir = mkdtempSync(join(tmpdir(), "edit-transaction-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const replace = [{ oldText: "value=1", newText: "value=2" }];
const fixture = (text = "/* 中文 */\r\nvalue=1", name = "file.c") => {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
};
const execute = (file: string, edits = replace, scope = createReadScope(), signal?: AbortSignal) =>
  createCharsetEditDefinition(dir, scope).execute("call", { path: file, edits }, signal, undefined, undefined as never);
// Symlink creation needs a privilege on some Windows hosts; tests skip instead of failing there.
const trySymlink = (target: string, link: string, type: "file" | "dir" | "junction"): boolean => {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
};

describe("byte-level edit safety", () => {
  it.each([["UTF-8", ""], ["UTF-8", "efbbbf"], ["GBK", ""], ["GB18030", ""], ["UTF-16LE", "fffe"], ["UTF-16BE", "feff"]])(
    "deleting the whole body keeps only the BOM (%s %s)",
    async (encoding, bom) => {
      const file = join(dir, "empty.c");
      const body = iconv.encode("int a = 1;\r\n中文\r\n", encoding);
      writeFileSync(file, Buffer.concat([Buffer.from(bom, "hex"), body]));
      const result = await execute(file, [{ oldText: iconv.decode(body, encoding), newText: "" }]);
      expect(result.details.status).toBe("applied");
      // The BOM is a file property; the emptied body must not add or drop one.
      expect(readFileSync(file)).toEqual(Buffer.from(bom, "hex"));
      expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
    },
  );

  it("rejects emptying a BOM-less UTF-16 body that classifies as binary without touching bytes", async () => {
    const file = join(dir, "utf16.c");
    const body = iconv.encode("int a = 1;\r\n中文\r\n", "UTF-16LE");
    writeFileSync(file, body);
    await expect(execute(file, [{ oldText: iconv.decode(body, "UTF-16LE"), newText: "" }])).rejects.toThrow("UNSUPPORTED_FILE");
    expect(readFileSync(file)).toEqual(body);
  });
  it.each([["UTF-8", ""], ["UTF-16LE", "fffe"]])(
    "rejects a leading NUL that would make %s output binary",
    async (encoding, bom) => {
      const file = join(dir, "nul.txt");
      const before = Buffer.concat([Buffer.from(bom, "hex"), iconv.encode("start 中文", encoding)]);
      writeFileSync(file, before);
      await expect(execute(file, [{ oldText: "start", newText: "\u0000start" }])).rejects.toThrow("UNENCODABLE");
      expect(readFileSync(file)).toEqual(before);
    },
  );

  it.each([
    ["UTF-8", "efbbbf", "\ufeff中文"], ["UTF-8", "", "中文"],
    ["UTF-16LE", "fffe", "\ufeff中文"], ["UTF-16BE", "feff", "中文"],
    ["GBK", "", "中文"], ["GB18030", "", "中文𠀀"],
  ])("preserves untouched bytes, BOM and no EOF newline: %s %s", async (encoding, bom, header) => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding }));
    const f = join(dir, "test.c");
    const prefix = Buffer.concat([Buffer.from(bom, "hex"), iconv.encode(header + "\r\n", encoding)]);
    const suffix = iconv.encode("\r\n/* trailing 中文 */", encoding);
    writeFileSync(f, Buffer.concat([prefix, iconv.encode("value=1", encoding), suffix]));
    await execute(f);
    expect(readFileSync(f)).toEqual(Buffer.concat([prefix, iconv.encode("value=2", encoding), suffix]));
  });

  it.each([
    ["UTF-8", ""], ["UTF-8", "efbbbf"], ["GBK", ""], ["GB18030", ""],
    ["UTF-16LE", "fffe"], ["UTF-16BE", "feff"],
  ])("matches independent byte fixtures for shuffled edit batches: %s %s", async (encoding, bom) => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding }));
    const file = join(dir, "随机.c");
    const marker = encoding === "GBK" ? "中文" : "中文𠀀";
    const flag = Buffer.from(bom, "hex");
    let seed = 5429;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let run = 0; run < 12; run++) {
      const lines = Array.from({ length: 16 }, (_, i) => `int value_${i} = ${next() % 2000}; /* ${marker} */`);
      const ending = run % 2 ? "\r\n" : "\n";
      const eof = run % 3 ? "" : ending;
      const chosen: number[] = [];
      for (let i = 0; i < lines.length - 1; i++) if (next() % 7 < 3) chosen.push(i);
      if (!chosen.length) chosen.push(0);
      const replacements = new Map(chosen.map((i) => [i, `int value_${i} = 0; /* 更改 */`]));
      const compose = (records: string[]) => Buffer.concat([flag, iconv.encode(records.join(ending) + eof, encoding)]);
      writeFileSync(file, compose(lines));
      const expected = compose(lines.map((line, i) => replacements.get(i) ?? line));
      const edits = chosen.reverse().map((i) => ({ oldText: lines[i], newText: replacements.get(i)! }));
      const result = await execute(file, edits);
      expect(result.details.status).toBe("applied");
      expect(readFileSync(file)).toEqual(expected);
    }
  });

  it("keeps declared GBK for ASCII C files and never uses write-tool escape/promotion as an edit fallback", async () => {
    const cfg = join(dir, ".enpin.json");
    writeFileSync(cfg, JSON.stringify({ sourceEncoding: "GBK", unmappable: "escape" }));
    const f = fixture("value=1");
    await execute(f, [{ oldText: "value", newText: "变量" }]);
    expect(readFileSync(f)).toEqual(iconv.encode("变量=1", "GBK"));
    await expect(execute(f, [{ oldText: "=1", newText: "=𠀀" }])).rejects.toThrow("UNENCODABLE");
    expect(readFileSync(f)).toEqual(iconv.encode("变量=1", "GBK"));
  });

  it("leaves mtime unchanged on a no-op and does not create missing files", async () => {
    const f = fixture();
    const stamp = new Date("2020-01-01T00:00:00Z");
    utimesSync(f, stamp, stamp);
    const result = await execute(f, [{ oldText: "value=1", newText: "value=1" }]);
    expect(result.details.status).toBe("unchanged");
    expect(statSync(f).mtimeMs).toBe(stamp.getTime());
    await expect(execute(join(dir, "missing.c"))).rejects.toThrow("NOT_FOUND");
  });

describe("leaf symlink refusal", () => {
  it("refuses to edit through a live or dangling leaf symlink without touching the target", async () => {
    const file = fixture();
    const sym = join(dir, "sym.c");
    const dangling = join(dir, "dangling.c");
    if (!trySymlink(file, sym, "file") || !trySymlink(join(dir, "missing.c"), dangling, "file")) return;
    await expect(execute(sym)).rejects.toThrow(/UNSUPPORTED_FILE.*symbolic link/);
    await expect(execute(dangling)).rejects.toThrow(/UNSUPPORTED_FILE.*symbolic link/);
    expect(readFileSync(file, "utf8")).toBe("/* 中文 */\r\nvalue=1");
    expect(lstatSync(sym).isSymbolicLink()).toBe(true);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "missing.c"))).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("refuses apply_patch update, delete, and move sources that are leaf symlinks with zero disk mutations", async () => {
    const file = fixture();
    const sym = join(dir, "sym.c");
    if (!trySymlink(file, sym, "file")) return;
    const scope = createReadScope();
    const update = ["*** Begin Patch", "*** Update File: sym.c", "@@", "-value=1", "+value=2", "*** End Patch"].join("\n");
    await expect(executeApplyPatch(dir, update, scope)).rejects.toThrow(/UNSUPPORTED_FILE.*symbolic link/);
    const del = ["*** Begin Patch", "*** Delete File: sym.c", "*** End Patch"].join("\n");
    await expect(executeApplyPatch(dir, del, scope)).rejects.toThrow(/UNSUPPORTED_FILE.*symbolic link/);
    const move = ["*** Begin Patch", "*** Update File: sym.c", "*** Move to: moved.c", "@@", "-value=1", "+value=2", "*** End Patch"].join("\n");
    await expect(executeApplyPatch(dir, move, scope)).rejects.toThrow(/UNSUPPORTED_FILE.*symbolic link/);
    expect(readFileSync(file, "utf8")).toBe("/* 中文 */\r\nvalue=1");
    expect(lstatSync(sym).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "moved.c"))).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("still edits the real file reached through a symlinked parent directory", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const file = join(real, "file.c");
    writeFileSync(file, "value=1\n");
    const link = join(dir, "link");
    if (!trySymlink(real, link, process.platform === "win32" ? "junction" : "dir")) return;
    await execute(join(link, "file.c"), [{ oldText: "value=1", newText: "value=2" }]);
    expect(readFileSync(file, "utf8")).toBe("value=2\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });
});

  it("rejects read-only targets and linked files without touching their original bytes", async () => {
    const file = fixture();
    chmodSync(file, 0o444);
    await expect(execute(file)).rejects.toThrow("UNSUPPORTED_FILE");
    chmodSync(file, 0o644);
    const hard = join(dir, "hard.c");
    linkSync(file, hard);
    await expect(execute(hard)).rejects.toThrow("UNSUPPORTED_FILE");
    if (trySymlink(file, join(dir, "sym.c"), "file")) {
      await expect(execute(join(dir, "sym.c"))).rejects.toThrow("UNSUPPORTED_FILE");
    }
    expect(readFileSync(file, "utf8")).toContain("value=1");
  });

  it("rejects damaged text, binary, and ambiguous edits without touching bytes", async () => {
    for (const raw of [Buffer.from("aaa"), Buffer.from([0xef, 0xbb, 0xbf, 0xc3]), Buffer.from([0, 7])]) {
      const f = join(dir, "reject.c");
      writeFileSync(f, raw);
      await expect(execute(f, [{ oldText: "aa", newText: "z" }])).rejects.toThrow(/AMBIGUOUS_MATCH|UNSUPPORTED_FILE/);
      expect(readFileSync(f)).toEqual(raw);
    }
  });
});

describe("snapshot and commit boundaries", () => {
  it("separates the observed versions of two sessions", async () => {
    const file = fixture();
    const first = createReadScope();
    const other = createReadScope();
    await makeReadOperations((key, hash) => first.baselines.set(key, hash)).readFile(file);
    writeFileSync(file, "value=1; /* external */");
    await expect(execute(file, replace, first)).rejects.toThrow("STALE_READ");
    await execute(file, replace, other);
    expect(readFileSync(file, "utf8")).toBe("value=2; /* external */");
  });

  it("detects config change with same size and mtime, and same-byte inode replacement", async () => {
    const file = fixture("value=1");
    const cfg = join(dir, ".enpin.json");
    writeFileSync(cfg, '{"sourceEncoding":"UTF-8"}');
    const stamp = statSync(cfg).mtime;
    const scope = createReadScope();
    let planned = await prepareEdit(file, replace, scope);
    writeFileSync(cfg, '{"sourceEncoding":"ASCII"}');
    utimesSync(cfg, stamp, stamp);
    await expect(commitPlanLocked(planned, scope, 0)).rejects.toThrow("STALE_PLAN");
    planned = await prepareEdit(file, replace, scope);
    renameSync(fixture("value=1", "new.c"), file);
    await expect(commitPlanLocked(planned, scope, 0)).rejects.toThrow("STALE_PLAN");
    expect(readFileSync(file, "utf8")).toBe("value=1");
  });

  it("handles cancellation before commit and reports post-commit verification failure without rollback", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    const planned = await prepareEdit(file, replace, scope);
    const abort = new AbortController();
    abort.abort();
    await expect(commitPlanLocked(planned, scope, 0, abort.signal)).rejects.toThrow("CANCELLED");
    expect(readFileSync(file, "utf8")).toBe("value=1");
    await expect(commitPlanLocked(planned, scope, 0, undefined, async (...args) => {
      await atomicReplace(...args);
      writeFileSync(file, "external edit after rename");
    })).rejects.toThrow(/VERIFY_FAILED; unknown/);
    expect(readFileSync(file, "utf8")).toBe("external edit after rename");
  });

  it("keeps success truthful when cancellation arrives after replacement starts", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    const planned = await prepareEdit(file, replace, scope);
    const abort = new AbortController();
    await commitPlanLocked(planned, scope, 0, abort.signal, async (...args) => {
      await atomicReplace(...args);
      abort.abort();
    });
    expect(readFileSync(file, "utf8")).toBe("value=2");
  });

  it("serializes edit against write, not merely the rename", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const locked = withPathLock(file, async () => {
      entered();
      await gate;
      await atomicReplace(file, Buffer.from("value=1; locked"));
    });
    await inside;
    const pending = execute(file, replace, scope);
    release();
    await locked;
    await pending;
    expect(readFileSync(file, "utf8")).toBe("value=2; locked");
    await makeWriteOperations(undefined, scope).writeFile(file, "value=3");
    expect(readFileSync(file, "utf8")).toBe("value=3");
  });
});

describe("replacement retry seam", () => {
  it("reports a partial temporary write as not applied and removes the temporary file", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    const planned = await prepareEdit(file, replace, scope);
    let renameAttempts = 0;
    await expect(commitPlanLocked(planned, scope, 0, undefined, (...args) =>
      atomicReplace(args[0], args[1], args[2], args[3], args[4], async () => { renameAttempts++; },
        async (...openArgs) => {
          const fh = await open(...openArgs);
          Object.defineProperty(fh, "writeFile", { value: async () => {
            await fh.write(Buffer.from("partial"));
            throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
          } });
          return fh;
        }))).rejects.toThrow(/TEMP_WRITE_FAILED; not_applied/);
    expect(renameAttempts).toBe(0);
    expect(readFileSync(file)).toEqual(Buffer.from("value=1"));
    expect(readdirSync(dir)).toEqual(["file.c"]);
  });

  it("retries a transient lock and rechecks the target before every attempt", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    const planned = await prepareEdit(file, replace, scope);
    let attempts = 0;
    await commitPlanLocked(planned, scope, 0, undefined, (...args) =>
      atomicReplace(args[0], args[1], args[2], args[3], args[4], async (from, to) => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("simulated Windows lock"), { code: "EBUSY" });
        renameSync(from, to);
      }));
    expect(attempts).toBe(2);
    expect(readFileSync(file, "utf8")).toBe("value=2");
  });

  it("does not lose bytes changed during the retry delay", async () => {
    const file = fixture("value=1");
    const scope = createReadScope();
    const planned = await prepareEdit(file, replace, scope);
    let attempts = 0;
    await expect(commitPlanLocked(planned, scope, 0, undefined, (...args) =>
      atomicReplace(args[0], args[1], args[2], args[3], args[4], async () => {
        attempts++;
        writeFileSync(file, "value=3");
        throw Object.assign(new Error("simulated Windows lock"), { code: "EBUSY" });
      }))).rejects.toThrow("STALE_PLAN");
    expect(attempts).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("value=3");
  });
});
