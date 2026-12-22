import { describe, it, expect } from "vitest";
import { planEdits } from "../src/edit/plan";
import { EditError } from "../src/edit/diagnostics";

const change = (oldText: string, newText: string) => ({ oldText, newText });

describe("EditError fault metadata", () => {
  it("reports applied=true only for unknown post-write commit states, matching Gate 2 reporting", () => {
    // VERIFY_FAILED / COMMIT_UNKNOWN are raised after bytes may have reached disk; they must not claim "nothing applied".
    expect(new EditError("VERIFY_FAILED", "x", "unknown").toFaultMetadata()).toMatchObject({
      code: "WRITE_VERIFY_FAILED",
      outcome: "uncertain",
      applied: true,
      verified: false,
      committed: false,
    });
    expect(new EditError("COMMIT_UNKNOWN", "x", "unknown").toFaultMetadata()).toMatchObject({ outcome: "uncertain", applied: true });
    expect(new EditError("STALE_PLAN", "x", "unknown").toFaultMetadata().applied).toBe(true);
    // Pre-write validation failures stay not_applied and keep distinct STALE_READ vs STALE_VERSION codes.
    expect(new EditError("STALE_READ", "x").toFaultMetadata()).toMatchObject({ code: "STALE_READ", outcome: "not_applied", applied: false, verified: false, committed: false });
    expect(new EditError("STALE_VERSION", "x").toFaultMetadata()).toMatchObject({ code: "STALE_VERSION", outcome: "not_applied", applied: false, verified: false, committed: false });
    for (const code of ["HASH_MISMATCH", "OVERLAPPING_EDITS", "NOT_FOUND", "STALE_READ", "STALE_VERSION", "INVALID_INPUT"] as const) {
      expect(new EditError(code, "x").toFaultMetadata()).toMatchObject({ outcome: "not_applied", applied: false, verified: false, committed: false });
    }
  });
});

describe("exact edits against one original snapshot", () => {
  it.each([
    ["aaa", [change("aa", "X")], "AMBIGUOUS_MATCH"],
    ["one one", [change("one", "Y")], "AMBIGUOUS_MATCH"],
    ["abc", [change("ab", "a"), change("bc", "c")], "OVERLAPPING_EDITS"],
    ["abc", [change("abc", "x"), change("b", "y")], "OVERLAPPING_EDITS"],
    ["abc", [change("b", "x"), change("b", "y")], "OVERLAPPING_EDITS"],
    ["abc", [change("a", "x"), change("x", "y")], "NOT_FOUND"],
    ["target and result", [change("missing", "result")], "NOT_FOUND"],
    ["Ａ target", [change("A target", "x")], "NOT_FOUND"],
    ["＂ai＂", [change('"ai"', "x")], "NOT_FOUND"],
    ["abc", [change("", "x")], "INVALID_INPUT"],
    ["abc", [change("a", "\ud800")], "INVALID_INPUT"],
    ["a\rx", [change("x", "y")], "UNSUPPORTED_FILE"],
    ["a\r\nb\nc", [change("b", "c")], "UNSUPPORTED_FILE"],
    ["abc", [change("b", "xyz\nxyz\r\n")], "INVALID_INPUT"],
  ] as const)("refuses invalid plan %s (%s)", (before, edits, code) => {
    expect(() => planEdits(before, edits)).toThrow(code);
  });

  it("keeps CRLF and EOF while joining adjacent and reversed edits", () => {
    const plan = planEdits("hello\r\nＹworld", [change("world", ""), change("hello\n", "bye\n")]);
    expect(plan.after).toBe("bye\r\nＹ");
    expect(plan.ranges.map((r) => r.index)).toEqual([1, 0]);
    expect(planEdits("abc", [change("c", "C"), change("b", "B")]).after).toBe("aBC");
  });

  it("distinguishes a true no-op from an explicit EOF change", () => {
    expect(planEdits("a\r\nb", [change("a\nb", "a\nb")]).changed).toBe(false);
    expect(planEdits("a\r\nb", [change("b", "b\n")]).after).toBe("a\r\nb\r\n");
  });

  it("returns actual bounded source suggestions without applying them", () => {
    const text = Array.from({ length: 50 }, (_, i) => `\tint sensor${i} = ${i};`).join("\n");
    try {
      planEdits(text, [change("int sensor2 = 6;", "void x;")]);
      throw new Error("expected failed plan");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("NOT_FOUND");
      expect(message).toContain("sensor2");
      expect(message.match(/^L[0-9]+:/gm)?.length).toBeLessThanOrEqual(3);
      expect(Buffer.byteLength(message)).toBeLessThan(4096);
    }
  });

  it("bounds diagnostic bytes even when source characters need JSON escapes", () => {
    const text = Array.from({ length: 4 }, (_, i) => `sensor${"\u0001".repeat(250)}${i}`).join("\n");
    try {
      planEdits(text, [change("sensor missing", "x")]);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/NOT_FOUND[\s\S]*L1: "sensor/);
      expect(Buffer.byteLength(message)).toBeLessThan(4096);
      return;
    }
    throw new Error("expected failed plan");
  });

  it("matches a deterministic independent splice for 100 shuffled batches", () => {
    let state = 42;
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    for (let run = 0; run < 100; run++) {
      const input = Array.from({ length: 30 }, (_, i) => `[field_${i}] ${next()} 漢字\r\n`);
      const indices = [...new Set(Array.from({ length: 10 }, () => next() % input.length))];
      const expected = input.map((line, i) => indices.includes(i) ? `<${i}>\r\n` : line).join("");
      const edits = indices.reverse().map((i) => change(input[i].replace(/\r\n/g, "\n"), `<${i}>\n`));
      expect(planEdits(input.join(""), edits).after).toBe(expected);
    }
  });
});
