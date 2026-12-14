import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { clearConfigCache } from "../src/config";
import { createCharsetEditDefinition } from "../src/edit/tool";
import {
  clearDecodedReadCache, clearReadBaselines, createReadScope, makeReadOperations, withPathLock, type ReadScope,
} from "../src/operations";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile) };
});

let root: string;
let file: string;
let scope: ReadScope;
const before = "value=1\r\n";
const after = "value=2\r\n";

beforeEach(() => {
  clearConfigCache();
  clearDecodedReadCache();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-snapshot-fast-")));
  file = join(root, "source.c");
  scope = createReadScope();
  writeFileSync(file, before);
});

afterEach(() => {
  vi.resetAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const read = (session = scope) =>
  makeReadOperations((key, hash) => session.baselines.set(key, hash)).readFile(file);

const execute = (session = scope, oldText = "value=1", signal?: AbortSignal) =>
  createCharsetEditDefinition(root, session).execute(
    "edit", { path: file, edits: [{ oldText, newText: "value=2" }] }, signal, undefined, { cwd: root } as never,
  );

function holdPath() {
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const done = withPathLock(file, async () => {
    entered();
    await gate;
  });
  return { inside, release, done };
}

const sourceOpens = () => vi.mocked(open).mock.calls.filter(([p, flags]) => p === file && flags === "r");

describe("Pi direct edits with an observed source", () => {
  it.each([
    ["UTF-8", ""],
    ["UTF-16BE", "feff"],
  ])("reuses a recent %s read and verifies the bytes before and after replacement", async (encoding, bom) => {
    const encode = (text: string) => Buffer.concat([Buffer.from(bom, "hex"), iconv.encode(text, encoding)]);
    writeFileSync(file, encode(before));
    await read();
    vi.clearAllMocks();

    const result = await execute();

    expect(result.details.status).toBe("applied");
    expect(sourceOpens()).toHaveLength(0);
    expect(vi.mocked(readFile).mock.calls.filter(([p]) => p === file)).toHaveLength(2);
    expect(readFileSync(file)).toEqual(encode(after));
  });

  it("loads the latest bytes under the lock for a different session with no receipt", async () => {
    await read();
    const lock = holdPath();
    await lock.inside;
    const pending = execute(createReadScope(), "value=3");
    writeFileSync(file, "value=3\r\n");
    lock.release();
    await lock.done;

    expect((await pending).details.status).toBe("applied");
    expect(sourceOpens()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(after);
  });

  it("reads fresh after eviction and still enforces the observed version", async () => {
    await read();
    clearDecodedReadCache();
    writeFileSync(file, "value=3\r\n");

    await expect(execute()).rejects.toThrow("STALE_READ");
    expect(sourceOpens()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe("value=3\r\n");
  });

  it("reloads the source when a reader mutates its returned buffer", async () => {
    (await read()).fill(0x61);

    expect((await execute()).details.status).toBe("applied");
    expect(sourceOpens()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(after);
  });

  it.each([false, true])("rejects a same-byte replacement while queued, eviction=%s", async (evict) => {
    await read();
    const lock = holdPath();
    await lock.inside;
    const pending = expect(execute()).rejects.toThrow("STALE_PLAN");
    try {
      if (evict) clearDecodedReadCache();
      const replacement = join(root, "replacement");
      writeFileSync(replacement, before);
      renameSync(replacement, file);
    } finally {
      lock.release();
      await lock.done;
    }

    await pending;
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("rejects an external configuration change while queued", async () => {
    const config = join(root, ".enpin.json");
    writeFileSync(config, JSON.stringify({ sourceEncoding: "UTF-8", hashlines: false }));
    await read();
    const lock = holdPath();
    await lock.inside;
    const pending = expect(execute()).rejects.toThrow("STALE_PLAN");
    writeFileSync(config, JSON.stringify({ sourceEncoding: "UTF-8", hashlines: true }));
    lock.release();
    await lock.done;

    await pending;
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("rejects bytes changed immediately before the last pre-rename read", async () => {
    await read();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readFile).mockImplementation(async (p, options) => {
      if (p === file) writeFileSync(file, "value=3\r\n");
      return fs.readFile(p, options);
    });

    await expect(execute()).rejects.toThrow("STALE_PLAN");
    expect(sourceOpens()).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe("value=3\r\n");
  });

  it.each(["cancelled", "session changed"])("discards a queued edit when %s", async (reason) => {
    await read();
    const lock = holdPath();
    await lock.inside;
    const abort = new AbortController();
    const pending = expect(execute(scope, "value=1", abort.signal))
      .rejects.toThrow(reason === "cancelled" ? "CANCELLED" : "STALE_PLAN");
    if (reason === "cancelled") abort.abort();
    else clearReadBaselines(scope);
    lock.release();
    await lock.done;

    await pending;
    expect(sourceOpens()).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
