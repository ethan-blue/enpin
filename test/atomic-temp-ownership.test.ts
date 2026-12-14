import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const state = vi.hoisted(() => ({ recreate: false, afterRenamePath: "" }));
vi.mock("node:fs/promises", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...real,
    rename: async (...args: Parameters<typeof real.rename>) => {
      await real.rename(...args);
      if (state.recreate && typeof args[0] === "string" && args[0].endsWith(".enpin.tmp")) {
        state.afterRenamePath = args[0];
        await real.writeFile(args[0], "unrelated bytes after rename", { flag: "wx" });
      }
    },
  };
});
import { atomicReplace } from "../src/operations";

const roots: string[] = [];
async function fixture() {
  const d = await mkdtemp(join(tmpdir(), "pi-phase-next-test-"));
  roots.push(d);
  return d;
}
afterEach(async () => {
  state.recreate = false;
  for (const d of roots.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("atomic replace temp-name ownership", () => {
  it.runIf(process.platform === "win32")("keeps streams attached before a failing guard", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    await writeFile(file, "before");
    let stage = "";
    await expect(atomicReplace(file, Buffer.from("after"), Buffer.from("before"), async () => {
      stage = join(root, (await readdir(root)).find(n => n.endsWith(".enpin.tmp"))!);
      await writeFile(stage + ":note", "keep");
      throw new Error("guard failed");
    })).rejects.toThrow("guard failed");
    expect(await readFile(stage + ":note", "utf8")).toBe("keep");
    expect(await readFile(file, "utf8")).toBe("before");
  });
  it("does not delete a successor at the old temp name after a successful rename", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    await writeFile(file, "value=1\r\n");
    state.recreate = true;
    await atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("value=1\r\n"));
    expect(await readFile(file)).toEqual(Buffer.from("value=2\r\n"));
    expect(await readFile(state.afterRenamePath)).toEqual(Buffer.from("unrelated bytes after rename"));
  });

  it("does not unlink different bytes-identical staging identity after a pre-rename failure", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    const unrelated = join(root, "unrelated.txt");
    await writeFile(file, "value=1\r\n");
    await writeFile(unrelated, "do not touch");
    let stagedName = "";
    await expect(atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("value=1\r\n"), async () => {
      stagedName = (await readdir(root)).find((n) => n.endsWith(".enpin.tmp"))!;
      const stagedPath = join(root, stagedName);
      await rename(stagedPath, join(root, "moved-original.tmp"));
      await writeFile(stagedPath, "value=2\r\n", { flag: "wx" });
      throw new Error("simulate rejected pre-rename guard");
    })).rejects.toThrow("simulate rejected pre-rename guard");
    expect(await readFile(file, "utf8")).toBe("value=1\r\n");
    expect(await readFile(unrelated, "utf8")).toBe("do not touch");
    expect(await readFile(join(root, stagedName), "utf8")).toBe("value=2\r\n");
  });

  it("does not touch a reused staging name when rename performed the move then rejected", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    await writeFile(file, "value=1\r\n");
    let stagedPath = "";
    await expect(atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("value=1\r\n"), undefined, undefined,
      async (from, to) => {
        stagedPath = String(from);
        await rename(from, to);
        await writeFile(from, "reused after unknown result", { flag: "wx" });
        throw Object.assign(new Error("ambiguous provider failure"), { code: "EIO" });
      })).rejects.toThrow("ambiguous provider failure");
    expect(await readFile(file, "utf8")).toBe("value=2\r\n");
    expect(await readFile(stagedPath, "utf8")).toBe("reused after unknown result");
  });

  it("retains possible staged data after an unknowable rename result", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    await writeFile(file, "value=1\r\n");
    let stagedPath = "";
    await expect(atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("value=1\r\n"), undefined, undefined,
      async (from) => {
        stagedPath = String(from);
        throw Object.assign(new Error("unknown filesystem result"), { code: "EIO" });
      })).rejects.toThrow("unknown filesystem result");
    expect(await readFile(file, "utf8")).toBe("value=1\r\n");
    expect(await readFile(stagedPath, "utf8")).toBe("value=2\r\n");
  });

  it("does not retry a transient rejection with a replaced staging file", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    await writeFile(file, "value=1\r\n");
    let calls = 0;
    let stagedPath = "";
    await expect(atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("value=1\r\n"), undefined, undefined,
      async (from, to) => {
        calls++;
        stagedPath = String(from);
        if (calls > 1) return rename(from, to);
        await rename(from, join(root, "moved-original.tmp"));
        await writeFile(from, "replacement input belonging to somebody else", { flag: "wx" });
        throw Object.assign(new Error("transient lock with changed staging"), { code: "EBUSY" });
      })).rejects.toThrow("transient lock with changed staging");
    expect(calls).toBe(1);
    expect(await readFile(file, "utf8")).toBe("value=1\r\n");
    expect(await readFile(stagedPath, "utf8")).toBe("replacement input belonging to somebody else");
  });

  it("still removes its named stage on a definite stale pre-rename failure", async () => {
    const root = await fixture();
    const file = join(root, "input.c");
    const unrelated = join(root, "other.enpin.tmp");
    await writeFile(file, "value=1\r\n");
    await writeFile(unrelated, "not ours");
    await expect(atomicReplace(file, Buffer.from("value=2\r\n"), Buffer.from("different bytes"))).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["input.c", "other.enpin.tmp"]);
    expect(await readFile(file, "utf8")).toBe("value=1\r\n");
    expect(await readFile(unrelated, "utf8")).toBe("not ours");
  });
});
