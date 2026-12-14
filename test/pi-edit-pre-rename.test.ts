import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, lstat, readFile, rename } from "node:fs/promises";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope } from "../src/operations";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), lstat: vi.fn(fs.lstat), readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename) };
});

let root: string;
let file: string;
const before = Buffer.from("value=1\r\n");
const after = Buffer.from("value=2\r\n");

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-edit-pre-rename-")));
  file = join(root, "source.c");
  writeFileSync(file, before);
  vi.stubEnv("ENPIN_EXPERIMENTAL_SKIP_TEMP_SYNC", "0");
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const execute = (signal?: AbortSignal) => createCharsetEditDefinition(root, createReadScope()).execute(
  "edit", { path: file, edits: [{ oldText: "value=1", newText: "value=2" }] },
  signal, undefined, { cwd: root } as never,
);

async function observeCommit(onSync?: () => void) {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const events: string[] = [];
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await fs.open(...args);
    if (String(args[0]).endsWith(".enpin.tmp")) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        await sync();
        events.push("sync");
        onSync?.();
      });
    }
    return handle;
  });
  vi.mocked(lstat).mockImplementation((...args) => {
    if (args[0] === file && events.length > 0) events.push("stat");
    return fs.lstat(...args);
  });
  vi.mocked(readFile).mockImplementation(async (...args) => {
    const result = await fs.readFile(...args);
    if (args[0] === file && events.length > 0) {
      expect(result).toEqual(events.includes("rename") ? after : before);
      events.push("read");
    }
    return result;
  });
  vi.mocked(rename).mockImplementation(async (...args) => {
    if (args[1] === file) events.push("rename");
    await fs.rename(...args);
  });
  return events;
}

describe("Pi edit pre-rename verification", () => {
  it("syncs the stage, checks the destination once, and reads all bytes on both sides of rename", async () => {
    const events = await observeCommit();

    expect((await execute()).details.status).toBe("applied");

    expect(events).toEqual(["sync", "stat", "read", "rename", "read", "stat"]);
    expect(readFileSync(file)).toEqual(after);
  });

  it("rejects a same-byte identity replacement after the stage is synced", async () => {
    const other = join(root, "replacement.c");
    writeFileSync(other, before);
    const events = await observeCommit(() => renameSync(other, file));

    await expect(execute()).rejects.toThrow("STALE_PLAN");

    expect(events).toEqual(["sync", "stat"]);
    expect(readFileSync(file)).toEqual(before);
  });

  it("honors cancellation after sync and before rename", async () => {
    const abort = new AbortController();
    const events = await observeCommit(() => abort.abort());

    await expect(execute(abort.signal)).rejects.toThrow("CANCELLED");

    expect(events).toEqual(["sync"]);
    expect(readFileSync(file)).toEqual(before);
  });
});
