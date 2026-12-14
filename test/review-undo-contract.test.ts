// Undo contract tests:
// - mid-batch I/O failure reports applied: true, outcome: "uncertain", completedCount and preserves remaining journal entries
// - cancellation between batch members preserves remaining journal entries
// - read-back mismatch reports ROLLBACK_FAILED with applied: true, outcome: "uncertain"
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { executeApplyPatch } from "../src/edit/apply-patch-core";
import { clearJournal, journalEntries, undoBatch, undoById } from "../src/journal";
import { atomicReplace, createReadScope, writeFileDetailed } from "../src/operations";

describe("Undo partial-failure, cancellation, and read-back mismatch contracts", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-undo-contract-"));
    clearJournal();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    clearJournal();
  });

  it("reports applied=true outcome=uncertain completedCount=1 on mid-batch I/O failure and keeps the un-undone journal entry", async () => {
    const scope = createReadScope();
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "b.txt");
    writeFileSync(a, "a0\n", "utf8");
    writeFileSync(b, "b0\n", "utf8");

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a0",
      "+a1",
      "*** Update File: b.txt",
      "@@",
      "-b0",
      "+b1",
      "*** End Patch",
    ].join("\n");
    const applied = await executeApplyPatch(dir, patch, scope);
    expect(applied.details.batchId).toBeDefined();
    expect(journalEntries()).toHaveLength(2);

    let call = 0;
    const res = await undoBatch(applied.details.batchId!, scope, {
      atomicReplace: async (absPath, bytes, expected) => {
        call++;
        if (call === 2) throw new Error("simulated EIO on second file");
        return atomicReplace(absPath, bytes, expected);
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fault?.code).toBe("ROLLBACK_FAILED");
      expect(res.fault?.applied).toBe(true);
      expect(res.fault?.outcome).toBe("uncertain");
      expect(res.fault?.completedCount).toBe(1);
    }
    // First entry (b.txt, reversed order) was restored and popped; a.txt entry remains in journal!
    expect(journalEntries()).toHaveLength(1);
    expect(readFileSync(b, "utf8")).toBe("b0\n");
    expect(readFileSync(a, "utf8")).toBe("a1\n");
  });

  it("cancels between batch undo members, reporting completedCount=1 and preserving the remaining journal entry", async () => {
    const scope = createReadScope();
    const a = path.join(dir, "a.txt");
    const b = path.join(dir, "b.txt");
    writeFileSync(a, "a0\n", "utf8");
    writeFileSync(b, "b0\n", "utf8");

    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a0",
      "+a1",
      "*** Update File: b.txt",
      "@@",
      "-b0",
      "+b1",
      "*** End Patch",
    ].join("\n");
    const applied = await executeApplyPatch(dir, patch, scope);
    const ac = new AbortController();

    const res = await undoBatch(
      applied.details.batchId!,
      scope,
      {
        atomicReplace: async (absPath, bytes, expected) => {
          const out = await atomicReplace(absPath, bytes, expected);
          ac.abort(); // abort right after first item finishes
          return out;
        },
      },
      false,
      ac.signal,
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fault?.code).toBe("CANCELLED");
      expect(res.fault?.applied).toBe(true);
      expect(res.fault?.outcome).toBe("uncertain");
      expect(res.fault?.completedCount).toBe(1);
    }
    expect(journalEntries()).toHaveLength(1);
  });

  it("reports ROLLBACK_FAILED with applied=true outcome=uncertain on post-undo read-back mismatch", async () => {
    const scope = createReadScope();
    const f = path.join(dir, "single.txt");
    writeFileSync(f, "before\n", "utf8");
    const wr = await writeFileDetailed(f, "after\n", scope);

    const res = await undoById(
      wr.undoId!,
      scope,
      {
        readFile: async () => Buffer.from("corrupted-by-external-writer\n", "utf8"),
      },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fault?.code).toBe("ROLLBACK_FAILED");
      expect(res.fault?.applied).toBe(true);
      expect(res.fault?.outcome).toBe("uncertain");
    }
    expect(journalEntries()).toHaveLength(1);
  });
});
