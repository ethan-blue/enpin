import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ afterSync: null as null | (() => Promise<void>) }));
vi.mock("node:fs/promises", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>): Promise<FileHandle> => {
      const fh = await real.open(...args);
      if (typeof args[0] === "string" && args[0].endsWith(".enpin.tmp") && state.afterSync) {
        const sync = fh.sync.bind(fh);
        Object.defineProperty(fh, "sync", { value: async () => {
          await sync();
          const effect = state.afterSync;
          state.afterSync = null;
          await effect?.();
        } });
      }
      return fh;
    },
  };
});

import { clearJournal, journalEntries, recordWrite, undoById, undoWrite } from "../src/journal";
import { createReadScope } from "../src/operations";
const dirs: string[] = [];
afterEach(async () => {
  state.afterSync = null;
  clearJournal();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
describe("undo final target identity", () => {
  it("keeps the ticket when another file appears immediately after removal", async () => {
    const root = await mkdtemp(join(tmpdir(), "undo-recreated-")); dirs.push(root);
    const target = join(root, "new.c");
    await writeFile(target, "created");
    const entry = await recordWrite(target, null, Buffer.from("created"), "add");
    const result = await undoById(entry.id, createReadScope(), {
      unlink: async file => {
        await rm(file);
        await writeFile(file, "successor", { flag: "wx" });
      },
    });
    expect(result).toMatchObject({ ok: false, fault: { outcome: "uncertain", verified: false } });
    expect(await readFile(target, "utf8")).toBe("successor");
    expect(journalEntries().map(e => e.id)).toEqual([entry.id]);
  });
  it("retains an external replacement with identical bytes and leaves the journal retryable for inspection", async () => {
    const root = await mkdtemp(join(tmpdir(), "undo-final-identity-")); dirs.push(root);
    const target = join(root, "motor.c");
    const external = join(root, "external.c");
    const before = Buffer.from("int speed = 1;\r\n");
    const written = Buffer.from("int speed = 2;\r\n");
    await writeFile(target, written);
    const entry = await recordWrite(target, before, written, "edit");
    await writeFile(external, written);
    const newIdentity = await stat(external, { bigint: true });
    expect(newIdentity.ino).not.toBe((await stat(target, { bigint: true })).ino);
    state.afterSync = async () => { await rename(external, target); };
    const undone = await undoWrite(target, root, createReadScope());
    expect(undone).toMatchObject({ ok: false, fault: { code: "CONFLICT", outcome: "not_applied", applied: false } });
    expect(await readFile(target)).toEqual(written);
    expect((await stat(target, { bigint: true })).ino).toBe(newIdentity.ino);
    expect(journalEntries().map(({ id }) => id)).toEqual([entry.id]);
    expect(await readdir(root)).toEqual(["motor.c"]);
  });
});
