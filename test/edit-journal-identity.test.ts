import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ effect: null as null | ((file: string) => Promise<void>) }));
vi.mock("node:fs/promises", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...real,
    rename: async (...args: Parameters<typeof real.rename>) => {
      await real.rename(...args);
      if (state.effect && typeof args[0] === "string" && args[0].endsWith(".enpin.tmp") && typeof args[1] === "string") {
        const effect = state.effect; state.effect = null;
        await effect(args[1]);
      }
    },
  };
});

import { clearJournal, journalEntries, undoWrite } from "../src/journal";
import { commitPlanLocked, createReadScope, prepareEdit } from "../src/operations";
const dirs: string[] = [];
afterEach(async () => {
  state.effect = null;
  clearJournal();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
describe.skipIf(process.platform !== "win32")("single edit post-rename ownership", () => {
  it("does not attach an undo journal to an immediate equal-byte foreign destination", async () => {
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const root = await mkdtemp(join(tmpdir(), "single-edit-owned-readback-")); dirs.push(root);
    const target = join(root, "motor.c");
    const external = join(root, "external.c");
    const before = Buffer.from("int speed = 1;\r\n");
    const after = Buffer.from("int speed = 2;\r\n");
    await writeFile(target, before);
    await writeFile(external, after);
    const foreign = await stat(external, { bigint: true });
    const scope = createReadScope();
    const edit = await prepareEdit(target, [{ oldText: "speed = 1", newText: "speed = 2" }], scope);
    state.effect = file => real.rename(external, file);
    await expect(commitPlanLocked(edit, scope, scope.epoch)).rejects.toThrow("VERIFY_FAILED");
    expect(await readFile(target)).toEqual(after);
    expect((await stat(target, { bigint: true })).ino).toBe(foreign.ino);
    expect(journalEntries()).toEqual([]);
    expect(await undoWrite(target, root, scope)).toMatchObject({ ok: false });
    expect(await readdir(root)).toEqual(["motor.c"]);
  });
});
