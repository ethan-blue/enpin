// Unified diff parser hardening tests:
// - real `git diff` / `git apply` reference comparison on header-like hunk body lines (`--- `, `+++ `, `diff --git `, `@@`)
// - 4x4 hunk count combinations across multi-file diffs
// - strict rejection of malformed hunk counts (`@@ -1,999 +1,999 @@`) and invalid/unsafe integer ranges
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseMultiFilePatch, planHunks, planPatchEdits } from "../src/edit/patch";

function runGit(cwd: string, args: string[], input?: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, input, encoding: "utf8", windowsHide: true });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("Unified diff parser strictness & git diff/apply parity", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-diff-review-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("matches real `git diff` and `git apply` on multi-file diffs containing header-like body lines (`--- `, `+++ `, `diff --git `, `@@`)", () => {
    const repoA = path.join(dir, "repo-a");
    const repoB = path.join(dir, "repo-b");
    for (const r of [repoA, repoB]) {
      spawnSync("git", ["init", "-q", r], { windowsHide: true });
      runGit(r, ["config", "user.email", "test@example.com"]);
      runGit(r, ["config", "user.name", "Test"]);
      runGit(r, ["config", "core.autocrlf", "false"]);
    }

    const aBefore = [
      "-- header comment",
      "++ counter",
      "diff --git a/fake b/fake",
      "@@ -1,1 +1,1 @@ not a real hunk",
      "tail",
      "",
    ].join("\n");
    const aAfter = [
      "++ updated header",
      "-- another divider",
      "diff --git a/still-body b/still-body",
      "@@ still body",
      "tail",
      "",
    ].join("\n");

    const bBefore = ["-- old sql comment", "SELECT 1;", ""].join("\n");
    const bAfter = ["++ new marker", "-- kept comment", "SELECT 2;", ""].join("\n");

    for (const r of [repoA, repoB]) {
      writeFileSync(path.join(r, "a.sql"), aBefore, "utf8");
      writeFileSync(path.join(r, "b.sql"), bBefore, "utf8");
      runGit(r, ["add", "."]);
      runGit(r, ["commit", "-q", "-m", "init"]);
    }

    writeFileSync(path.join(repoA, "a.sql"), aAfter, "utf8");
    writeFileSync(path.join(repoA, "b.sql"), bAfter, "utf8");
    const diffRes = runGit(repoA, ["diff"]);
    expect(diffRes.status).toBe(0);
    const patchText = diffRes.stdout;
    // Confirm the real git diff genuinely emitted `--- ` and `+++ ` body lines inside hunks!
    expect(patchText).toContain("\n--- header comment\n");
    expect(patchText).toContain("\n+++ updated header\n");

    // Reference: `git apply` in repoB.
    const applyRes = runGit(repoB, ["apply", "--whitespace=nowarn"], patchText);
    expect(applyRes.status).toBe(0);

    // Candidate: parseMultiFilePatch + planHunks must match git apply output bit-for-bit.
    const ops = parseMultiFilePatch(patchText);
    expect(ops).toHaveLength(2);
    expect(ops[0].type).toBe("update");
    expect(ops[1].type).toBe("update");
    const plannedA = planHunks(aBefore, (ops[0] as any).hunks);
    const plannedB = planHunks(bBefore, (ops[1] as any).hunks);
    expect(plannedA.after).toBe(readFileSync(path.join(repoB, "a.sql"), "utf8"));
    expect(plannedB.after).toBe(readFileSync(path.join(repoB, "b.sql"), "utf8"));
  });

  it("handles 4x4 oldCount/newCount combinations including pure add (0,N) and pure delete (N,0)", () => {
    for (const oldCount of [0, 1, 2, 3]) {
      for (const newCount of [0, 1, 2, 3]) {
        if (oldCount === 0 && newCount === 0) continue;
        const oldLines = Array.from({ length: oldCount }, (_, i) => `-- old ${i}`);
        const newLines = Array.from({ length: newCount }, (_, i) => `++ new ${i}`);
        const before = oldCount > 0 ? oldLines.join("\n") + "\n" : "";
        const oldRange = oldCount === 0 ? "0,0" : `1,${oldCount}`;
        const newRange = newCount === 0 ? "0,0" : `1,${newCount}`;
        const patch = [
          `--- a/f.txt`,
          `+++ b/f.txt`,
          `@@ -${oldRange} +${newRange} @@`,
          ...oldLines.map((l) => `-${l}`),
          ...newLines.map((l) => `+${l}`),
          "",
        ].join("\n");
        const planned = planPatchEdits(before, patch);
        const expected = newCount > 0 ? newLines.join("\n") + "\n" : "";
        expect(planned.after, `old=${oldCount} new=${newCount}`).toBe(expected);
      }
    }
  });

  it("rejects malformed unified hunk counts and invalid/unsafe integer ranges instead of degrading to Codex hunks", () => {
    const before = "a\nb\nc\n";

    // Declared 999 lines, actual 1 line.
    expect(() =>
      planPatchEdits(before, "@@ -1,999 +1,999 @@\n-a\n+x\n"),
    ).toThrow(/declared -999\/\+999/i);

    // Extra body lines beyond declared count.
    expect(() =>
      planPatchEdits(before, "@@ -1,1 +1,1 @@\n-a\n-b\n+x\n+y\n"),
    ).toThrow(/exceeds declared|declared -1\/\+1/i);

    // Line 0 with non-zero count is invalid in unified diff.
    expect(() =>
      planPatchEdits(before, "@@ -0,1 +1,1 @@\n-a\n+x\n"),
    ).toThrow(/Invalid unified hunk range/i);

    expect(() =>
      planPatchEdits(before, "@@ -1,1 +0,1 @@\n-a\n+x\n"),
    ).toThrow(/Invalid unified hunk range/i);

    // Malformed unified-looking header must NOT silently fall through to Codex `@@` header matching!
    expect(() =>
      planPatchEdits(before, "@@ -1,-2 +1,1 @@\n-a\n+x\n"),
    ).toThrow(/Malformed unified hunk header/i);

    // Unsafe integer overflow in hunk header.
    expect(() =>
      planPatchEdits(before, "@@ -99999999999999999999,1 +1,1 @@\n-a\n+x\n"),
    ).toThrow(/Invalid unified hunk range/i);
  });
});

// Seeded Git-shaped inputs keep these planner-only tests independent of a Git executable.
describe("Single-file patch admission", () => {
  const hunk = "@@ -1 +1 @@\n-alpha\n+first\n";
  const section = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunk}`;
  const twoUpdates = section("a.c") + section("b.c");
  const mixedBatch = "*** Begin Patch\n*** Update File: a.c\n*** Move to: moved.c\n@@\n-alpha\n+first\n" +
    "*** Add File: added.c\n+added\n*** Delete File: removed.c\n*** End Patch\n";

  it("rejects multi-file and structural patches rather than planning a partial edit", () => {
    const rejected = [
      twoUpdates,
      mixedBatch,
      "diff --git a/a.c b/moved.c\nsimilarity index 80%\nrename from a.c\nrename to moved.c\n" +
        "--- a/a.c\n+++ b/moved.c\n" + hunk,
      "--- /dev/null\t1970-01-01 00:00:00 +0000\n+++ b/a.c\n@@ -0,0 +1 @@\n+first\n",
      "--- a/a.c\n+++ /dev/null\t1970-01-01 00:00:00 +0000\n@@ -1 +0,0 @@\n-alpha\n",
    ];
    for (const patch of rejected) {
      expect(() => planPatchEdits("alpha\n", patch)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
    expect(parseMultiFilePatch(twoUpdates)).toMatchObject([
      { type: "update", path: "a.c" }, { type: "update", path: "b.c" },
    ]);
    expect(parseMultiFilePatch(mixedBatch)).toMatchObject([
      { type: "update", path: "a.c", moveTo: "moved.c" },
      { type: "add", path: "added.c", content: "added\n" },
      { type: "delete", path: "removed.c" },
    ]);
  });

  it("preserves ordinary labels, literal C hunk text, and standard EOF planning", () => {
    const labels = "--- old name.c\n+++ different.c\n";
    const comment = "/*\nrename from text\nrename to text\n--- /dev/null\n+++ /dev/null\n*/\n";
    // The lookalike metadata is hunk context, not the file header.
    const context = comment.trimEnd().split("\n").map((line) => ` ${line}\n`).join("");
    const patch = labels + "@@ -1,7 +1,7 @@\n" + context + "-alpha\n+first\n";
    expect(planPatchEdits(comment + "alpha\n", patch).after).toBe(comment + "first\n");
    expect(planPatchEdits("alpha\n", "--- a/dev/null\n+++ b/dev/null\n" + hunk).after).toBe("first\n");
    expect(planPatchEdits("alpha\n", labels + hunk + "\\ No newline at end of file\n").after).toBe("first");
  });
});

describe("Git C-quoted non-ASCII diff paths", () => {
  it("unquotes UTF-8 octal sequences and C escapes before stripping a/ and b/ prefixes", () => {
    const patch = [
      'diff --git "a/\\346\\272\\220.c" "b/\\346\\272\\220.c"',
      '--- "a/\\346\\272\\220.c"',
      '+++ "b/\\346\\272\\220.c"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      'diff --git "a/dir\\\\sub\\"q\\tfile\\n.txt" "b/dir\\\\sub\\"q\\tfile\\n.txt"',
      '--- "a/dir\\\\sub\\"q\\tfile\\n.txt"\t2024-01-01 00:00:00 +0000',
      '+++ "b/dir\\\\sub\\"q\\tfile\\n.txt"\t2024-01-02 00:00:00 +0000',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/dev/null \"b/\\346\\226\\260.txt\"",
      "--- /dev/null",
      '+++ "b/\\346\\226\\260.txt"',
      "@@ -0,0 +1 @@",
      "+created",
      'diff --git "a/\\346\\227\\247.txt" /dev/null',
      '--- "a/\\346\\227\\247.txt"',
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "",
    ].join("\n");

    const ops = parseMultiFilePatch(patch);
    expect(ops).toMatchObject([
      { type: "update", path: "源.c", moveTo: undefined },
      { type: "update", path: 'dir\\sub"q\tfile\n.txt', moveTo: undefined },
      { type: "add", path: "新.txt", content: "created\n" },
      { type: "delete", path: "旧.txt" },
    ]);
  });

  it("rejects invalid escapes, out-of-range octal bytes, and invalid UTF-8 in quoted Git paths", () => {
    const bad = [
      '--- "a/\\400.c"\n+++ "b/\\400.c"\n@@ -1 +1 @@\n-a\n+b\n',
      '--- "a/\\x41.c"\n+++ "b/\\x41.c"\n@@ -1 +1 @@\n-a\n+b\n',
      '--- "a/\\377.c"\n+++ "b/\\377.c"\n@@ -1 +1 @@\n-a\n+b\n',
    ];
    for (const p of bad) {
      expect(() => parseMultiFilePatch(p)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
  });

  it("parses real `git diff` output with default core.quotePath=true on a non-ASCII filename", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "enpin-quote-path-"));
    try {
      spawnSync("git", ["init", "-q", repo], { windowsHide: true });
      runGit(repo, ["config", "user.email", "test@example.com"]);
      runGit(repo, ["config", "user.name", "Test"]);
      runGit(repo, ["config", "core.autocrlf", "false"]);
      runGit(repo, ["config", "core.quotePath", "true"]);

      const filePath = path.join(repo, "源.c");
      writeFileSync(filePath, "int a = 1;\n", "utf8");
      runGit(repo, ["add", "--", "."]);
      runGit(repo, ["commit", "-q", "-m", "init"]);

      writeFileSync(filePath, "int a = 2;\n", "utf8");
      const diffRes = runGit(repo, ["diff"]);
      expect(diffRes.status).toBe(0);
      expect(diffRes.stdout).toContain('--- "a/\\346\\272\\220.c"');
      expect(diffRes.stdout).toContain('+++ "b/\\346\\272\\220.c"');

      const ops = parseMultiFilePatch(diffRes.stdout);
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({ type: "update", path: "源.c", moveTo: undefined });
      expect(planHunks("int a = 1;\n", (ops[0] as any).hunks).after).toBe("int a = 2;\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
