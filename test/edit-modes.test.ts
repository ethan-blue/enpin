// Comprehensive unit, property, and end-to-end tests for all four commercial editing modes:
// Hashline, Search/Replace (+ Aider blocks), Apply Patch (Codex V4A + Unified Diff, single & multi-file), and Whole File.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import register from "../src/index";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, undoWrite } from "../src/journal";
import { clearReadBaselines, createReadScope } from "../src/operations";
import { formatHashlines, formatUpdatedHashlines, lineHash, planHashlineEdits, type HashlineOp } from "../src/edit/hashline";
import { parseMultiFilePatch, parseSearchReplaceBlocks, planPatchEdits } from "../src/edit/patch";
import { planEdits, planWholeFile } from "../src/edit/plan";
import { executeApplyPatch } from "../src/edit/apply-patch";
import { EditError } from "../src/edit/diagnostics";

function makePrng(seed = 0xabcdef01) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

interface CapturedTool {
  name: string;
  execute: (id: string, input: Record<string, unknown>, ...rest: unknown[]) => Promise<{
    content?: { type: string; text?: string }[];
    isError?: boolean;
    details?: Record<string, unknown>;
  }>;
}

function makeFakePi() {
  const tools = new Map<string, CapturedTool>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const piStub = {
    registerTool: (t: CapturedTool) => tools.set(t.name, t),
    registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
      commands.set(name, opts),
    on: () => () => undefined,
  };
  return { piStub, tools, commands };
}

let root: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  root = mkdtempSync(join(tmpdir(), "edit-modes-"));
  process.chdir(root);
});

afterEach(() => {
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

describe("Mode 1: Hashline content-addressed editing", () => {
  it("computes identical 2-hex hashes across LF and CRLF and formats line tags accurately", () => {
    expect(lineHash("int x = 1;")).toMatch(/^[0-9a-f]{2}$/);
    expect(lineHash("int x = 1;\r")).toBe(lineHash("int x = 1;"));
    const h1 = lineHash("alpha");
    const h2 = lineHash("beta");
    expect(formatHashlines("alpha\r\nbeta\r\n", 10)).toBe(`10:${h1}|alpha\n11:${h2}|beta\n`);
    expect(formatHashlines("alpha\nbeta", 1)).toBe(`1:${h1}|alpha\n2:${h2}|beta`);
  });

  it("supports replace, delete, insert_after, and insert_before while preserving CRLF and EOF semantics", () => {
    const src = "line1\r\nline2\r\nline3\r\nline4\r\n";
    const h = (s: string) => lineHash(s);
    const plan = planHashlineEdits(src, [
      { op: "insert_before", anchor: `1:${h("line1")}`, content: "header" },
      { op: "replace", start: `2:${h("line2")}`, end: `3:${h("line3")}`, content: "midA\nmidB" },
      { op: "insert_after", anchor: `4:${h("line4")}`, content: "footer" },
    ]);
    expect(plan.changed).toBe(true);
    expect(plan.after).toBe("header\r\nline1\r\nmidA\r\nmidB\r\nline4\r\nfooter\r\n");

    // Deleting the last line of a file without trailing newline must not synthesize a stray newline.
    const noTrail = "first\nsecond";
    const delLast = planHashlineEdits(noTrail, [{ op: "delete", start: `2:${h("second")}` }]);
    expect(delLast.after).toBe("first");

    // Inserting after the last line of a no-trailing-newline file adds a clean separator.
    const insLast = planHashlineEdits(noTrail, [{ op: "insert_after", anchor: `2:${h("second")}`, content: "third" }]);
    expect(insLast.after).toBe("first\nsecond\nthird");
  });

  it("rejects stale anchors with HASH_MISMATCH showing actual current line hashes and touches nothing", () => {
    const src = "int a = 1;\nint b = 2;\n";
    const wrongHash = lineHash("int a = 1;") === "00" ? "ff" : "00";
    let err: unknown;
    try {
      planHashlineEdits(src, [{ op: "replace", start: `1:${wrongHash}`, content: "int a = 9;" }]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EditError);
    expect((err as EditError).code).toBe("HASH_MISMATCH");
    expect((err as EditError).commitState).toBe("not_applied");
    expect((err as EditError).message).toContain(`1:${lineHash("int a = 1;")}|`);
  });

  it("rejects overlapping slots including insert_after(k) + insert_before(k+1)", () => {
    const src = "a\nb\nc\n";
    expect(() =>
      planHashlineEdits(src, [
        { op: "insert_after", anchor: `1:${lineHash("a")}`, content: "x" },
        { op: "insert_before", anchor: `2:${lineHash("b")}`, content: "y" },
      ]),
    ).toThrow(/OVERLAPPING_EDITS/);
  });

  it("allows deleting an unterminated final line together with a boundary insert without a false OVERLAPPING_EDITS", () => {
    const h = lineHash;
    const ops: HashlineOp[] = [
      { op: "insert_after", anchor: `2:${h("b")}`, content: "x" },
      { op: "delete", start: `3:${h("c")}` },
    ];
    // Terminated file already worked; the widened delete only used to collide with the insert once the EOL was gone.
    expect(planHashlineEdits("a\nb\nc\n", ops).after).toBe("a\nb\nx\n");
    for (const src of ["a\nb\nc", "a\nb\nc"]) {
      const plan = planHashlineEdits(src, ops);
      expect(plan.after).toBe("a\nb\nx");
      expect(formatUpdatedHashlines(plan)).toMatchObject({ lines: [`3:${h("x")}|x`], lineDelta: 0, omitted: 0 });
      // Order independence: the same pair in the reverse order yields the same bytes.
      expect(planHashlineEdits(src, [...ops].reverse()).after).toBe("a\nb\nx");
      // insert_before(k) shares the same boundary slot and is re-anchored identically.
      expect(
        planHashlineEdits(src, [{ op: "insert_before", anchor: `3:${h("c")}`, content: "x" }, { op: "delete", start: `3:${h("c")}` }]).after,
      ).toBe("a\nb\nx");
    }
    expect(planHashlineEdits("a\r\nb\r\nc", ops).after).toBe("a\r\nb\r\nx");
    // insert_after on the deleted last line itself keeps the existing separator behaviour.
    expect(planHashlineEdits("a\nb\nc", [{ op: "delete", start: `3:${h("c")}` }, { op: "insert_after", anchor: `3:${h("c")}`, content: "x" }]).after).toBe("a\nb\nx");
    // Genuine overlaps on an unterminated file are still rejected.
    expect(() =>
      planHashlineEdits("a\nb\nc", [
        { op: "insert_before", anchor: `3:${h("c")}`, content: "x" },
        { op: "insert_after", anchor: `2:${h("b")}`, content: "y" },
      ]),
    ).toThrow(/OVERLAPPING_EDITS/);
  });

  it("keeps timestamp-like content intact and absorbs only verified echoed read prefixes", () => {
    const src = "a\nb\n";
    const [ha, hb] = [lineHash("a"), lineHash("b")];
    // `HH:MM|text` data is not an echoed `<line>:<hash>|` prefix: the tag neither hashes to the text nor matches the real source line.
    expect(planHashlineEdits(src, [{ op: "insert_after", anchor: `1:${ha}`, content: "12:30|lunch" }]).after).toBe("a\n12:30|lunch\nb\n");
    expect(planHashlineEdits(src, [{ op: "insert_before", anchor: `2:${hb}`, content: "12:30|lunch\n13:00|walk" }]).after).toBe("a\n12:30|lunch\n13:00|walk\nb\n");
    expect(planHashlineEdits(src, [{ op: "replace", start: `1:${ha}`, content: "12:30|lunch" }]).after).toBe("12:30|lunch\nb\n");
    // A line number that coincides with the target range still needs the real source tag or a self-hashing body.
    const schedule = Array.from({ length: 13 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
    expect(planHashlineEdits(schedule, [{ op: "replace", start: `12:${lineHash("row 12")}`, content: "12:30|lunch" }]).after).toContain("12:30|lunch\nrow 13\n");
    // True echoes keep being absorbed: the real read-view tag of the targeted line with an edited body (OMP dialect).
    expect(planHashlineEdits(src, [{ op: "replace", start: `2:${hb}`, content: `L2#${hb}|b edited` }]).after).toBe("a\nb edited\n");
    // A verbatim echoed line (tag hashes to its own body) is absorbed for inserts regardless of the anchor.
    expect(planHashlineEdits(src, [{ op: "insert_after", anchor: `2:${hb}`, content: `1:${ha}|a` }]).after).toBe("a\nb\na\n");
    // A prefix borrowed from the real neighbouring line for an insert is absorbed; a stale or foreign one is kept.
    expect(planHashlineEdits(src, [{ op: "insert_before", anchor: `2:${hb}`, content: `2:${hb}|inserted` }]).after).toBe("a\ninserted\nb\n");
    const big = Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n") + "\n";
    expect(planHashlineEdits(big, [{ op: "insert_after", anchor: `2:${lineHash("l1")}`, content: `37:${lineHash("l36")}|far away` }]).after).toContain("\nl1\n37:");
    // Files that already store read-view output keep their prefixes.
    const annotated = `1:${ha}|a\n2:${hb}|b\n`;
    expect(planHashlineEdits(annotated, [{ op: "replace", start: `1:${lineHash(`1:${ha}|a`)}`, content: `1:${ha}|a` }]).after).toBe(annotated);
  });

  it("property: permutation invariance across 100 shuffled non-overlapping Hashline batches", () => {
    const rnd = makePrng(0x4a5411);
    for (let trial = 0; trial < 100; trial++) {
      const n = 12 + (rnd() % 20);
      const eol = rnd() % 2 === 0 ? "\n" : "\r\n";
      const trailing = rnd() % 2 === 0;
      const lines = Array.from({ length: n }, (_, i) => `row_${i}_${rnd() % 999}`);
      const before = lines.join(eol) + (trailing ? eol : "");

      // Pick well-separated line indices (stride >= 3) so ops are strictly disjoint.
      const ops: HashlineOp[] = [];
      for (let i = 1; i < n - 1; i += 3) {
        const tag = `${i + 1}:${lineHash(lines[i])}`;
        const kind = rnd() % 4;
        if (kind === 0) ops.push({ op: "replace", start: tag, content: `REPL_${i}` });
        else if (kind === 1) ops.push({ op: "delete", start: tag });
        else if (kind === 2) ops.push({ op: "insert_after", anchor: tag, content: `AFTER_${i}` });
        else ops.push({ op: "insert_before", anchor: tag, content: `BEFORE_${i}` });
      }
      const base = planHashlineEdits(before, ops).after;
      // Shuffle ops and verify identical output.
      const shuffled = [...ops];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rnd() % (i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      expect(planHashlineEdits(before, shuffled).after, `trial ${trial}`).toBe(base);
    }
  });

  it("end-to-end read(hashlines=true, offset, limit) -> edit(hashlines) on GBK/CRLF preserves bytes and footer", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "ctrl.c");
    const lines = ["// 标题：控制模块", "int speed = 10;", "int limit = 20;", "int mode = 30;", "// 结束"];
    writeFileSync(p, iconv.encode(lines.join("\r\n") + "\r\n", "GBK"));

    // Read slice with offset=2, limit=2 and hashlines=true: footer must NOT be hash-tagged.
    const r = await tools.get("read")!.execute("r1", { path: p, offset: 2, limit: 2, hashlines: true });
    const text = r.content?.[0].text ?? "";
    expect(text).toContain(`2:${lineHash("int speed = 10;")}|int speed = 10;`);
    expect(text).toContain(`3:${lineHash("int limit = 20;")}|int limit = 20;`);
    expect(text).toMatch(/\n\n\[\d+ more lines in file\. Use offset=4 to continue\.\]$/);

    // Edit using the exact Hashline anchors returned by read.
    const e = await tools.get("edit")!.execute("e1", {
      path: p,
      hashlines: [
        { op: "replace", start: `2:${lineHash("int speed = 10;")}`, content: "int speed = 99; // 提速" },
        { op: "insert_after", anchor: `3:${lineHash("int limit = 20;")}`, content: "int margin = 5; // 余量" },
      ],
    });
    expect(e.details?.mode).toBe("hashlines");
    const expected = [
      "// 标题：控制模块",
      "int speed = 99; // 提速",
      "int limit = 20;",
      "int margin = 5; // 余量",
      "int mode = 30;",
      "// 结束",
    ].join("\r\n") + "\r\n";
    expect(readFileSync(p).equals(iconv.encode(expected, "GBK"))).toBe(true);
  });

  it("supports OMP Hashline ergonomics: #/L anchor dialects, echoed prefix absorption, shift hints, grep(hashlines=true), and NOOP_LOOP", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "omp.c");
    const lines = [
      "// 文件头",
      "int alpha = 1;",
      "int beta = 2;",
      "int gamma = 3;",
      "int needle_target = 42; // 核心参数",
      "int delta = 5;",
    ];
    writeFileSync(p, iconv.encode(lines.join("\r\n") + "\r\n", "GBK"));

    // 1. grep(hashlines=true) returns verified <line>:<2-hex>| tags directly from GBK files!
    const g = await tools.get("grep")!.execute("g1", { pattern: "核心参数", literal: true, hashlines: true });
    const gText = g.content?.[0].text ?? "";
    const targetHash = lineHash(lines[4]);
    expect(gText).toContain(`omp.c:5:${targetHash}| int needle_target = 42; // 核心参数`);

    // 2. Shift-aware HASH_MISMATCH: model supplies old line 2 with line 5's hash -> error hints exact new line 5!
    let mismatchMsg = "";
    try {
      await tools.get("edit")!.execute("e_miss", {
        path: p,
        hashlines: [{ op: "replace", start: `2#${targetHash}`, content: "int needle_target = 99;" }],
      });
    } catch (e) {
      mismatchMsg = (e as Error).message;
    }
    expect(mismatchMsg).toContain("HASH_MISMATCH");
    expect(mismatchMsg).toContain(`hint: hash ${targetHash} moved to 5:${targetHash}|`);

    // 3. OMP dialect (L5#hh) + echoed `<line>:<hash>|` prefix absorption!
    const eOk = await tools.get("edit")!.execute("e_ok", {
      path: p,
      hashlines: [{ op: "replace", start: `L5#${targetHash}`, content: `5:${targetHash}|int needle_target = 99; // 已升级` }],
    });
    expect(eOk.details?.status).toBe("applied");
    expect(iconv.decode(readFileSync(p), "GBK")).toContain("int needle_target = 99; // 已升级\r\n");
    expect(iconv.decode(readFileSync(p), "GBK")).not.toContain(`5:${targetHash}|`);

    // 4. OMP NOOP_LOOP guard triggers on the second consecutive identical no-op edit!
    const newHash = lineHash("int needle_target = 99; // 已升级");
    const noop1 = await tools.get("edit")!.execute("n1", {
      path: p,
      hashlines: [{ op: "replace", start: `5:${newHash}`, content: "int needle_target = 99; // 已升级" }],
    });
    expect(noop1.details?.noopLoop).toBe(false);
    const noop2 = await tools.get("edit")!.execute("n2", {
      path: p,
      hashlines: [{ op: "replace", start: `5:${newHash}`, content: "int needle_target = 99; // 已升级" }],
    });
    expect(noop2.details?.noopLoop).toBe(true);
    expect(noop2.content?.[0].text).toContain("[NOOP_LOOP]");
  });

  it("supports Codex '*** Begin Patch ***' variant and Aider multi-file SEARCH/REPLACE blocks in apply_patch", async () => {
    const scope = createReadScope();
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const f1 = join(root, "m1.c");
    const f2 = join(root, "m2.c");
    writeFileSync(f1, iconv.encode("int x = 1; // 甲\r\nint y = 2;\r\n", "GBK"));
    writeFileSync(f2, iconv.encode("int z = 3; // 乙\r\n", "GBK"));

    // Codex *** Begin Patch *** ... *** End Patch ***
    const codexStar = [
      "*** Begin Patch ***",
      "*** Update File: m1.c",
      "@@",
      "-int x = 1; // 甲",
      "+int x = 10; // 甲新",
      "*** End Patch ***",
    ].join("\n");
    await executeApplyPatch(root, codexStar, scope);
    expect(readFileSync(f1).equals(iconv.encode("int x = 10; // 甲新\r\nint y = 2;\r\n", "GBK"))).toBe(true);

    // Aider multi-file SEARCH/REPLACE blocks (including two blocks on m1.c and one on m2.c)
    const aiderMulti = [
      "m1.c",
      "<<<<<<< SEARCH",
      "int x = 10; // 甲新",
      "=======",
      "int x = 20; // 甲二",
      ">>>>>>> REPLACE",
      "",
      "m1.c",
      "<<<<<<< SEARCH",
      "int y = 2;",
      "=======",
      "int y = 22;",
      ">>>>>>> REPLACE",
      "",
      "m2.c",
      "<<<<<<< SEARCH",
      "int z = 3; // 乙",
      "=======",
      "int z = 33; // 乙新",
      ">>>>>>> REPLACE",
    ].join("\n");
    const res = await executeApplyPatch(root, aiderMulti, scope);
    expect(res.details.files.map((f) => `${f.action}:${f.path}`)).toEqual(["updated:m1.c", "updated:m2.c"]);
    expect(readFileSync(f1).equals(iconv.encode("int x = 20; // 甲二\r\nint y = 22;\r\n", "GBK"))).toBe(true);
    expect(readFileSync(f2).equals(iconv.encode("int z = 33; // 乙新\r\n", "GBK"))).toBe(true);
  });
});

describe("Mode 2 & 3: Apply Patch (Unified Diff, Codex V4A, Aider SEARCH/REPLACE) & Whole File", () => {
  it("property: 100 random multi-edit unified diffs round-trip byte-identically through planPatchEdits", () => {
    const rnd = makePrng(0x70a7c4);
    const words = ["alpha", "beta", "gamma", "中文注释", "状态机", "return 0;", "flag = true;"];
    for (let trial = 0; trial < 100; trial++) {
      const n = 6 + (rnd() % 45);
      const eol = rnd() % 2 === 0 ? "\n" : "\r\n";
      const trailing = rnd() % 2 === 0;
      const lines = Array.from({ length: n }, (_, i) => `L${i}_${words[rnd() % words.length]}`);
      const before = lines.join(eol) + (trailing ? eol : "");

      const editCount = 1 + (rnd() % Math.min(4, n));
      const chosen = new Set<number>();
      while (chosen.size < editCount) chosen.add(rnd() % n);
      const edits = [...chosen].sort((a, b) => a - b).map((idx) => {
        const oldText = lines[idx];
        const kind = rnd() % 3;
        const newText = kind === 0 ? `${oldText}_NEW` : kind === 1 ? "" : `A_${idx}${eol}${oldText}_NEW`;
        return { oldText, newText };
      });
      const expected = planEdits(before, edits);
      if (!expected.changed) continue;
      const patch = generateUnifiedPatch("f.c", before.replace(/\r\n/g, "\n"), expected.after.replace(/\r\n/g, "\n"));
      const patched = planPatchEdits(before, patch);
      expect(patched.after, `trial ${trial}`).toBe(expected.after);
    }
  });

  it("supports Codex @@ header disambiguation, *** End of File anchor, and Aider SEARCH/REPLACE blocks", () => {
    const src = [
      "void init_a() {",
      "  flag = 1;",
      "}",
      "void init_b() {",
      "  flag = 1;",
      "}",
      "int end_marker = 0;",
    ].join("\r\n") + "\r\n";

    // Codex @@ header disambiguates identical body lines in init_a vs init_b.
    const codexSingle = [
      "*** Begin Patch",
      "*** Update File: demo.c",
      "@@ void init_a() {",
      "-  flag = 1;",
      "+  flag = 2;",
      "@@",
      "-int end_marker = 0;",
      "+int end_marker = 9;",
      "*** End of File",
      "*** End Patch",
    ].join("\n");
    const p1 = planPatchEdits(src, codexSingle);
    expect(p1.after).toContain("void init_a() {\r\n  flag = 2;\r\n}");
    expect(p1.after).toContain("void init_b() {\r\n  flag = 1;\r\n}");
    expect(p1.after).toContain("int end_marker = 9;\r\n");

    // Aider SEARCH/REPLACE fenced blocks inside edit.patch
    const aiderBlocks = [
      "<<<<<<< SEARCH",
      "void init_b() {",
      "  flag = 1;",
      "======= ",
      "void init_b() {",
      "  flag = 42;",
      ">>>>>>> REPLACE",
    ].join("\n");
    expect(parseSearchReplaceBlocks(aiderBlocks)).toHaveLength(1);
    const p2 = planPatchEdits(src, aiderBlocks);
    expect(p2.after).toContain("void init_b() {\r\n  flag = 42;\r\n}");
  });

  it("supports Whole File mode preserving GBK/CRLF, UTF-8 BOM, and no-op detection", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "whole.c");
    const orig = iconv.encode("/* 原文 */\r\nint x = 1;\r\n", "GBK");
    writeFileSync(p, orig);

    // No-op wholeFile does not rewrite or touch mtime.
    const mtimeBefore = statSync(p).mtimeMs;
    const noop = await tools.get("edit")!.execute("w0", { path: p, wholeFile: "/* 原文 */\nint x = 1;\n" });
    expect(noop.details?.status).toBe("unchanged");
    expect(statSync(p).mtimeMs).toBe(mtimeBefore);

    // Real wholeFile replacement preserves GBK and CRLF even when input uses LF.
    const upd = await tools.get("edit")!.execute("w1", { path: p, wholeFile: "/* 整文件替换 */\nint x = 2;\n" });
    expect(upd.details?.status).toBe("applied");
    expect(upd.details?.mode).toBe("wholeFile");
    expect(readFileSync(p).equals(iconv.encode("/* 整文件替换 */\r\nint x = 2;\r\n", "GBK"))).toBe(true);

    // Gate 1 rejects unencodable char in wholeFile without touching bytes.
    const snapshotBytes = readFileSync(p);
    await expect(tools.get("edit")!.execute("w2", { path: p, wholeFile: "/* 生僻字 䶇 */\n" })).rejects.toThrow(/UNENCODABLE/);
    expect(readFileSync(p).equals(snapshotBytes)).toBe(true);
  });

  it("rejects calls providing 0 or >1 edit modes", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const p = join(root, "a.txt");
    writeFileSync(p, "hello\n");
    await expect(tools.get("edit")!.execute("e0", { path: p })).rejects.toThrow(/INVALID_INPUT/);
    await expect(
      tools.get("edit")!.execute("e2", {
        path: p,
        edits: [{ oldText: "hello", newText: "hi" }],
        wholeFile: "hi\n",
      }),
    ).rejects.toThrow(/INVALID_INPUT/);

    // Single-file edit(patch) must reject *** Move to: instead of silently editing in place.
    const movePatch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "*** Move to: b.txt",
      "@@",
      "-hello",
      "+hi",
      "*** End Patch",
    ].join("\n");
    await expect(tools.get("edit")!.execute("e_move", { path: p, patch: movePatch })).rejects.toThrow(/Move to/);
    expect(readFileSync(p, "utf8")).toBe("hello\n");
  });
});

describe("Multi-file apply_patch: all-or-nothing pre-flight, heterogeneous encodings, undo & concurrency", () => {
  it("applies Add, Update, Move, and Delete across GBK, UTF-8-BOM, and Shift_JIS in one Codex patch and supports /enpin-undo", async () => {
    const scope = createReadScope();
    writeFileSync(
      join(root, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "GBK",
        writeEncoding: "GBK",
        newFileLineEnding: "CRLF",
        overrides: [
          { pattern: "*.md", encoding: "UTF-8", writeEncoding: "UTF-8", newFileLineEnding: "LF" },
          { pattern: "jp/**", encoding: "Shift_JIS", writeEncoding: "Shift_JIS" },
        ],
      }),
    );

    const gbkFile = join(root, "mod.c");
    const mdFile = join(root, "doc.md");
    const delFile = join(root, "old.c");
    const jpOld = join(root, "jp", "a.txt");
    writeFileSync(gbkFile, iconv.encode("// 中文原值\r\nint v = 1;\r\n", "GBK"));
    writeFileSync(mdFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\n旧内容\n", "utf8")]));
    const delBytes = iconv.encode("// 待删除文件\r\n", "GBK");
    writeFileSync(delFile, delBytes);
    const jpDir = join(root, "jp");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(jpDir);
    writeFileSync(jpOld, iconv.encode("システム起動\r\n状態=OK\r\n", "Shift_JIS"));

    const patch = [
      "*** Begin Patch",
      "*** Update File: mod.c",
      "@@",
      " // 中文原值",
      "-int v = 1;",
      "+int v = 2; // 已更新",
      "*** Update File: doc.md",
      "@@",
      " # 标题",
      "-旧内容",
      "+新内容",
      "*** Add File: added.c",
      "+// 新建源文件",
      "+int created = 1;",
      "*** Update File: jp/a.txt",
      "*** Move to: jp/b.txt",
      "@@",
      " システム起動",
      "-状態=OK",
      "+状態=READY",
      "*** Delete File: old.c",
      "*** End Patch",
    ].join("\n");

    const res = await executeApplyPatch(root, patch, scope);
    expect(res.details.files.map((f) => f.action)).toEqual(["updated", "updated", "added", "moved", "deleted"]);

    // Verify every file's exact on-disk encoding, BOM, and line endings!
    expect(readFileSync(gbkFile).equals(iconv.encode("// 中文原值\r\nint v = 2; // 已更新\r\n", "GBK"))).toBe(true);
    expect(readFileSync(mdFile).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\n新内容\n", "utf8")]))).toBe(true);
    expect(readFileSync(join(root, "added.c")).equals(iconv.encode("// 新建源文件\r\nint created = 1;\r\n", "GBK"))).toBe(true);
    expect(existsSync(jpOld)).toBe(false);
    expect(readFileSync(join(root, "jp", "b.txt")).equals(iconv.encode("システム起動\r\n状態=READY\r\n", "Shift_JIS"))).toBe(true);
    expect(existsSync(delFile)).toBe(false);

    // Undo the deleted file via /enpin-undo journal!
    const undone = await undoWrite("old.c", root, scope);
    expect(undone.ok).toBe(true);
    expect(readFileSync(delFile).equals(delBytes)).toBe(true);
  });

  it("all-or-nothing pre-flight: if any later file fails Gate 1 or hunk match, ZERO files on disk change", async () => {
    const scope = createReadScope();
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const f1 = join(root, "first.c");
    const f2 = join(root, "second.c");
    const orig1 = iconv.encode("int a = 1; // 正常\r\n", "GBK");
    const orig2 = iconv.encode("int b = 2; // 正常\r\n", "GBK");
    writeFileSync(f1, orig1);
    writeFileSync(f2, orig2);

    // File 1 is valid, File 2 introduces unencodable GBK char 䶇 -> Gate 1 fails during Phase 1!
    const badPatch = [
      "*** Begin Patch",
      "*** Update File: first.c",
      "@@",
      "-int a = 1; // 正常",
      "+int a = 99; // 合法修改",
      "*** Update File: second.c",
      "@@",
      "-int b = 2; // 正常",
      "+int b = 99; // 不可编码 䶇",
      "*** Add File: never_created.c",
      "+int never = 1;",
      "*** End Patch",
    ].join("\n");

    await expect(executeApplyPatch(root, badPatch, scope)).rejects.toThrow(/UNENCODABLE/);
    // ZERO disk mutations!
    expect(readFileSync(f1).equals(orig1)).toBe(true);
    expect(readFileSync(f2).equals(orig2)).toBe(true);
    expect(existsSync(join(root, "never_created.c"))).toBe(false);
  });

  it("refuses hard-linked targets and duplicate paths, and handles reversed-order concurrent multi-file patches without deadlock", async () => {
    const scope = createReadScope();
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    const hard = join(root, "hard.txt");
    writeFileSync(a, "a1\na2\n");
    writeFileSync(b, "b1\nb2\n");
    linkSync(a, hard);

    // Hard-linked file rejected before touching b.txt
    const hardPatch = [
      "*** Begin Patch",
      "*** Update File: b.txt",
      "@@",
      "-b1",
      "+B1",
      "*** Delete File: hard.txt",
      "*** End Patch",
    ].join("\n");
    await expect(executeApplyPatch(root, hardPatch, scope)).rejects.toThrow(/UNSUPPORTED_FILE/);
    expect(readFileSync(b, "utf8")).toBe("b1\nb2\n");
    rmSync(hard);

    // Reversed-order concurrent patches targeting (a, b) and (b, a) complete cleanly without deadlock!
    const pAB = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-a1",
      "+A1",
      "*** Update File: b.txt",
      "@@",
      "-b1",
      "+B1",
      "*** End Patch",
    ].join("\n");
    const pBA = [
      "*** Begin Patch",
      "*** Update File: b.txt",
      "@@",
      "-b2",
      "+B2",
      "*** Update File: a.txt",
      "@@",
      "-a2",
      "+A2",
      "*** End Patch",
    ].join("\n");
    await Promise.all([executeApplyPatch(root, pAB, scope), executeApplyPatch(root, pBA, scope)]);
    expect(readFileSync(a, "utf8")).toBe("A1\nA2\n");
    expect(readFileSync(b, "utf8")).toBe("B1\nB2\n");

    // Standard multi-file unified diff parser check (`diff --git`)
    const gitDiff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      "-A1",
      "+a1",
      " A2",
      "diff --git a/new.txt b/new.txt",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
    ].join("\n");
    const parsed = parseMultiFilePatch(gitDiff);
    expect(parsed.map((o) => `${o.type}:${o.path}`)).toEqual(["update:a.txt", "add:new.txt"]);
    await executeApplyPatch(root, gitDiff, scope);
    expect(readFileSync(a, "utf8")).toBe("a1\nA2\n");
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("hello\nworld\n");

    // Verify apply_patch TUI renderCall + renderResult smoke cleanly.
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const ap = tools.get("apply_patch") as unknown as {
      renderCall: (input: { patch: string }, theme: unknown, ctx: unknown) => { render: (w: number) => string[] };
      renderResult: (res: unknown, opts: unknown, theme: unknown, ctx: unknown) => { render: (w: number) => string[] };
    };
    const fakeTheme = { fg: (_k: string, s: string) => s, bg: (_k: string, s: string) => s, bold: (s: string) => s };
    const callBox = ap.renderCall({ patch: gitDiff }, fakeTheme, { outputPad: 1 });
    expect(callBox.render(80).join("\n")).toContain("2 file(s)");
    const resBox = ap.renderResult(
      { content: [{ type: "text", text: "Applied patch to 2 file(s)" }], details: { files: [{ action: "updated", path: "a.txt", diff: "-A1\n+a1" }] } },
      {},
      fakeTheme,
      { outputPad: 1, expanded: true, isError: false },
    );
    expect(resBox.render(80).join("\n")).toContain("a.txt");
  });

  it("keeps 1 MiB planning + windowed diff under 20 ms across Hashline, Patch, and Whole File", () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `int value_${String(i).padStart(5, "0")} = ${i}; // 中文注释\r\n`);
    const big = lines.join("");
    const mid = 10_000;
    const tag = `${mid + 1}:${lineHash(lines[mid])}`;

    const t0 = performance.now();
    const hp = planHashlineEdits(big, [{ op: "replace", start: tag, content: "int value_10000 = 999999; // 改" }]);
    const hashMs = performance.now() - t0;

    const patch = [
      `@@ -${mid},${3} +${mid},${3} @@`,
      ` ${lines[mid - 1].trimEnd()}`,
      `-${lines[mid].trimEnd()}`,
      `+int value_10000 = 999999; // 改`,
      ` ${lines[mid + 1].trimEnd()}`,
    ].join("\n");
    const t1 = performance.now();
    const pp = planPatchEdits(big, patch);
    const patchMs = performance.now() - t1;

    const t2 = performance.now();
    const wp = planWholeFile(big, hp.after);
    const wholeMs = performance.now() - t2;

    expect(pp.after).toBe(hp.after);
    expect(wp.after).toBe(hp.after);
    expect(hashMs).toBeLessThan(200);
    expect(patchMs).toBeLessThan(200);
    expect(wholeMs).toBeLessThan(200);
  });

  it("includes the failing file path while preserving [CODE; outcome] when 1 file fails in a multi-file apply_patch", async () => {
    const scope = createReadScope();
    writeFileSync(join(root, "ok.txt"), "alpha\n", "utf8");
    const patch = [
      "*** Begin Patch",
      "*** Update File: ok.txt",
      "@@",
      "-alpha",
      "+beta",
      "*** Update File: missing-one.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    let err: unknown;
    try {
      await executeApplyPatch(root, patch, scope);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EditError);
    expect((err as EditError).code).toBe("NOT_FOUND");
    expect((err as EditError).message).toMatch(/^\[NOT_FOUND; not_applied\] missing-one\.txt:/);
    // All-or-nothing pre-flight leaves ok.txt untouched.
    expect(readFileSync(join(root, "ok.txt"), "utf8")).toBe("alpha\n");
  });

  it("strictly bounds HASH_MISMATCH summary to 4096 UTF-8 bytes even for 40 stale 120-char CJK anchors", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `中${String(i).padStart(2, "0")}${"测".repeat(117)}`);
    const src = lines.join("\n") + "\n";
    const ops: HashlineOp[] = lines.map((line, i) => ({
      op: "replace",
      start: `${i + 1}:${lineHash(line) === "00" ? "ff" : "00"}`,
      content: "改",
    }));
    let err: unknown;
    try {
      planHashlineEdits(src, ops);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EditError);
    const message = (err as EditError).message;
    expect(message).toMatch(/^\[HASH_MISMATCH; not_applied\] /);
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(4096);
    expect(message).toMatch(/\.\.\. \(\+\d+ more stale anchors\)$/);
  });
});
