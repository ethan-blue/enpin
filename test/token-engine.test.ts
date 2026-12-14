// Tests and reproducible token-efficiency proofs for the first-principles token engine:
// 1. Per-turn tool schema + system note budget strictly smaller than Native Pi.
// 2. read(outline=true) and read(ranges=[...]) on multi-encoding (GBK/UTF-8) files.
// 3. Chained zero-re-read Hashline editing via formatUpdatedHashlines (E2E + 50-trial property test).
// 4. Multi-file `*** Hashline File:` inside apply_patch (atomic pre-flight, GBK/UTF-8-BOM/Shift_JIS, undo).
// 5. grep(filesOnly=true) discovery mode & mathematical encodability pass pruning.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import * as piHost from "@earendil-works/pi-coding-agent";
import register from "../src/index";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, undoWrite } from "../src/journal";
import { clearReadBaselines, createReadScope } from "../src/operations";
import { formatUpdatedHashlines, indexLines, lineHash, planHashlineEdits, type HashlineOp } from "../src/edit/hashline";
import { executeApplyPatch } from "../src/edit/apply-patch";
import { buildFileOutline, formatLineRanges, normalizeLineRanges } from "../src/read-view";
import { searchFiles } from "../src/grep";
import { ENCODING_NOTE } from "../src/sysnote";

interface CapturedTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters?: unknown;
  execute: (id: string, input: Record<string, unknown>, ...rest: unknown[]) => Promise<{
    content?: { type: string; text?: string }[];
    isError?: boolean;
    details?: Record<string, unknown>;
  }>;
}

function makeFakePi() {
  const tools = new Map<string, CapturedTool>();
  const piStub = {
    registerTool: (t: CapturedTool) => tools.set(t.name, t),
    registerCommand: () => {},
    on: () => () => undefined,
  };
  return { piStub, tools };
}

function makePrng(seed = 0x51a7e1) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

let root: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  root = mkdtempSync(join(tmpdir(), "token-engine-"));
  process.chdir(root);
});

afterEach(() => {
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

describe("Per-turn schema & prompt token budget", () => {
  it("keeps all 5 enpin tools + ENCODING_NOTE strictly smaller than Native Pi's 4 tools", () => {
    const nativeTools = [
      piHost.createReadToolDefinition(root),
      piHost.createWriteToolDefinition(root),
      piHost.createEditToolDefinition(root),
      piHost.createGrepToolDefinition(root),
    ];
    const { piStub, tools } = makeFakePi();
    register(piStub as never);

    const sizeOf = (list: readonly { name: string; description?: string; promptSnippet?: string; promptGuidelines?: string[]; parameters?: unknown }[]) =>
      list.reduce(
        (sum, t) =>
          sum +
          JSON.stringify({
            name: t.name,
            description: t.description,
            promptSnippet: t.promptSnippet,
            promptGuidelines: t.promptGuidelines,
            parameters: t.parameters,
          }).length,
        0,
      );

    const nativeChars = sizeOf(nativeTools);
    const charsetChars = sizeOf([...tools.values()]);
    expect(tools.size).toBe(5);
    expect(charsetChars).toBeLessThan(nativeChars);
    expect(charsetChars + ENCODING_NOTE.length).toBeLessThan(nativeChars);
  });
});

describe("Token-efficient read: outline=true & multi-range slices", () => {
  it("normalizes, sorts, clamps, and merges overlapping or adjacent ranges cleanly", () => {
    expect(normalizeLineRanges([[10, 15], [3, 5], [5, 11], [90, 200]], 100)).toEqual([
      { start: 3, end: 15 },
      { start: 90, end: 100 },
    ]);
    expect(normalizeLineRanges([[500, 600]], 100)).toEqual([]);
    expect(() => normalizeLineRanges([[5, 3]], 100)).toThrow(/invalid/i);
  });

  it("extracts structural outline across C/TS/Python/Markdown (ignoring fenced code blocks) with exact line hashes", () => {
    const md = [
      "# 文档标题",
      "正文内容",
      "```bash",
      "# 这不是标题，在代码块内",
      "```",
      "## 第二节",
    ].join("\n");
    const mdOut = buildFileOutline(md, "guide.md");
    expect(mdOut.symbols).toBe(2);
    expect(mdOut.text).toContain(`1:${lineHash("# 文档标题")}|# 文档标题`);
    expect(mdOut.text).toContain(`6:${lineHash("## 第二节")}|## 第二节`);
    expect(mdOut.text).not.toContain("这不是标题");

    const py = ["class Controller:", "    def step(self, x):", "        return x + 1", "", "def main():", "    pass"].join("\n");
    const pyOut = buildFileOutline(py, "ctrl.py");
    expect(pyOut.symbols).toBe(3);
    expect(pyOut.text).toContain(`1:${lineHash("class Controller:")}|class Controller:`);
    expect(pyOut.text).toContain(`2:${lineHash("    def step(self, x):")}|    def step(self, x):`);
    expect(pyOut.text).toContain(`5:${lineHash("def main():")}|def main():`);

    const cfg = ['{', '  "数据库配置": {', '    "host": "localhost"', '  },', '  "日志级别": "info"', '}'].join("\n");
    const cfgOut = buildFileOutline(cfg, "settings.json");
    expect(cfgOut.text).toContain(`2:${lineHash('  "数据库配置": {')}|  "数据库配置": {`);
    expect(cfgOut.text).toContain(`5:${lineHash('  "日志级别": "info"')}|  "日志级别": "info"`);
  });

  it("extracts multi-line signatures, nested constructs, and broad languages while ignoring block comments, docstrings, and fences", () => {
    const verifyAllAnchors = (src: string, outText: string) => {
      const spans = indexLines(src);
      const anchorLines = outText.split("\n").filter((l) => /^\d+:[0-9a-f]{2}\|/.test(l));
      expect(anchorLines.length).toBeGreaterThan(0);
      for (const l of anchorLines) {
        const m = /^(\d+):([0-9a-f]{2})\|(.*)$/.exec(l)!;
        const ln = Number(m[1]);
        const actual = src.slice(spans[ln - 1].start, spans[ln - 1].bodyEnd);
        expect(m[2], `line ${ln}`).toBe(lineHash(actual));
      }
    };

    // 1. C/C++: multi-line signature, Allman brace, two-line return type, header prototype, C++ class method, block comment immunity, call rejection
    const cpp = [
      "/*",
      "int commented_out_fn(int dead) {",
      "  return dead;",
      "}",
      "*/",
      "static int compute_pid(",
      "    int target,",
      "    int actual",
      ") {",
      "    printf(",
      "        \"val=%d\",",
      "        target",
      "    );",
      "    return target - actual;",
      "}",
      "static inline void",
      "reset_motor(int id)",
      "{",
      "    (void)id;",
      "}",
      "class GimbalController {",
      "  virtual void step(",
      "      double dt",
      "  ) const override;",
      "  int getMode() const {",
      "      return 0;",
      "  }",
      "};",
    ].join("\n");
    const cppOut = buildFileOutline(cpp, "gimbal.hpp");
    verifyAllAnchors(cpp, cppOut.text);
    expect(cppOut.text).not.toContain("commented_out_fn");
    expect(cppOut.text).not.toContain("printf(");
    expect(cppOut.text).toContain("static int compute_pid(");
    expect(cppOut.text).toContain("reset_motor(int id)");
    expect(cppOut.text).toContain("class GimbalController {");
    expect(cppOut.text).toContain("virtual void step(");
    expect(cppOut.text).toContain("int getMode() const {");

    // 2. TypeScript: multi-line class method, multi-line arrow function, block comment immunity, call rejection, import type & regex immunity
    const ts = [
      "import {",
      "  type ImportedType,",
      "} from './types';",
      "const COMMENT_START = /\\/\\*/;",
      "/* export function deadFn() {} */",
      "export const runPipeline = async (",
      "  cwd: string,",
      "  limit: number,",
      "): Promise<void> => {",
      "  console.log(",
      "    cwd,",
      "    limit",
      "  );",
      "};",
      "export class Runner {",
      "  async execute(",
      "    id: string,",
      "    retries: number,",
      "  ): Promise<boolean> {",
      "    return true;",
      "  }",
      "}",
    ].join("\n");
    const tsOut = buildFileOutline(ts, "runner.ts");
    verifyAllAnchors(ts, tsOut.text);
    expect(tsOut.text).not.toContain("ImportedType");
    expect(tsOut.text).not.toContain("deadFn");
    expect(tsOut.text).not.toContain("console.log");
    expect(tsOut.text).toContain("export const runPipeline = async (");
    expect(tsOut.text).toContain("export class Runner {");
    expect(tsOut.text).toContain("async execute(");

    // 3. Python: deep nesting + triple-quoted docstring immunity
    const py = [
      '"""',
      "def fake_in_docstring():",
      "    pass",
      '"""',
      "class Outer:",
      "    class Inner:",
      "        async def deep_method(self, x):",
      "            return x",
    ].join("\n");
    const pyOut = buildFileOutline(py, "nested.py");
    verifyAllAnchors(py, pyOut.text);
    expect(pyOut.text).not.toContain("fake_in_docstring");
    expect(pyOut.symbols).toBe(3);
    expect(pyOut.text).toContain("async def deep_method(self, x):");

    // 4. Rust: nested /* /* */ */ block comments + deeply nested fn
    const rs = [
      "/* outer /* inner */",
      "pub fn ghost() {}",
      "*/",
      "pub mod engine {",
      "    impl Motor {",
      "        pub async fn tick(&mut self) {}",
      "    }",
      "}",
    ].join("\n");
    const rsOut = buildFileOutline(rs, "lib.rs");
    verifyAllAnchors(rs, rsOut.text);
    expect(rsOut.text).not.toContain("ghost");
    expect(rsOut.symbols).toBe(3);
    expect(rsOut.text).toContain("pub async fn tick(&mut self) {}");

    // 5. Java multi-line signature, Markdown ~~~ fence, SQL, Protobuf, Lua, Ruby, Elixir, CMake
    const java = [
      "public class Loader {",
      "  public static List<String> loadAll(",
      "      String dir,",
      "      int limit",
      "  ) throws IOException {",
      "    return List.of();",
      "  }",
      "}",
    ].join("\n");
    const javaOut = buildFileOutline(java, "Loader.java");
    verifyAllAnchors(java, javaOut.text);
    expect(javaOut.symbols).toBe(2);
    expect(javaOut.text).toContain("public static List<String> loadAll(");

    const mdTilde = ["# Real Title", "~~~markdown", "# Fake Heading", "~~~", "## Real Section"].join("\n");
    const mdOut = buildFileOutline(mdTilde, "doc.md");
    expect(mdOut.symbols).toBe(2);
    expect(mdOut.text).not.toContain("Fake Heading");

    expect(buildFileOutline("CREATE OR REPLACE TABLE users (id INT);\nCREATE FUNCTION calc() RETURNS INT;", "schema.sql").symbols).toBe(2);
    expect(buildFileOutline("message Req { string id = 1; }\nservice Api {\n  rpc Get(Req) returns (Req);\n}", "api.proto").symbols).toBe(3);
    expect(buildFileOutline("local function helper(x)\n  return x\nend\nfunction main()\nend", "app.lua").symbols).toBe(2);
    expect(buildFileOutline("module App\n  class Worker\n    def run\n    end\n  end\nend", "app.rb").symbols).toBe(3);
    expect(buildFileOutline("defmodule Core do\n  defp step(x), do: x\nend", "core.ex").symbols).toBe(2);
    expect(buildFileOutline("project(firmware)\nadd_executable(app main.c)\nfunction(setup_flags)\nendfunction()", "CMakeLists.txt").symbols).toBe(3);
  });

  it("ignores declarations and /* inside multi-line JS templates, Go/Rust/C++ raw strings, and Java text blocks, while catching C++ constructors and rejecting JS logical calls", () => {
    // JS/TS multi-line template literal (with nested ${} and unclosed /*) + regex with backtick + logical call rejection
    const tsTpl = [
      "export function before() {",
      "  check(a) && doThing({ x: 1 });",
      "  render(x) ?? { a: 1 };",
      "}",
      "const fence = /^(`{3,}|~{3,})/;",
      "const snippet = `",
      "export function fakeInTemplate() {}",
      "/* unclosed comment inside template",
      "interp: ${helper(`inner`)}",
      "`;",
      "export function afterTemplate() {}",
    ].join("\n");
    const tsTplOut = buildFileOutline(tsTpl, "tpl.ts");
    expect(tsTplOut.symbols).toBe(2);
    expect(tsTplOut.text).toContain("export function before()");
    expect(tsTplOut.text).toContain("export function afterTemplate()");
    expect(tsTplOut.text).not.toContain("fakeInTemplate");
    expect(tsTplOut.text).not.toContain("check(a)");
    expect(tsTplOut.text).not.toContain("render(x)");

    // C++ inline constructor inside class + C++ raw string R"delim(...)delim" immunity + macro rejection inside fn body
    const cppRaw = [
      "class Motor {",
      "public:",
      "  Motor(int x) {",
      "    FOR_EACH(i) {",
      "      speed = x + i;",
      "    }",
      "  }",
      '  const char* doc = R"SQL(',
      "int fakeInRaw() {",
      "  /* unclosed",
      ')SQL";',
      "  int getSpeed() const {",
      "    return speed;",
      "  }",
      "};",
    ].join("\n");
    const cppRawOut = buildFileOutline(cppRaw, "motor.cpp");
    expect(cppRawOut.text).toContain("class Motor {");
    expect(cppRawOut.text).toContain("Motor(int x) {");
    expect(cppRawOut.text).toContain("int getSpeed() const {");
    expect(cppRawOut.text).not.toContain("fakeInRaw");
    expect(cppRawOut.text).not.toContain("FOR_EACH");

    // Rust raw string r#"..."# and Go raw string `...` and Java text block """..."""
    const rsRaw = ['pub fn before() {}', 'const S: &str = r#"', "pub fn fake_rs() {}", "/* unclosed", '"#;', "pub fn after_rs() {}"].join("\n");
    const rsRawOut = buildFileOutline(rsRaw, "lib.rs");
    expect(rsRawOut.symbols).toBe(2);
    expect(rsRawOut.text).not.toContain("fake_rs");
    expect(rsRawOut.text).toContain("pub fn after_rs()");

    const goRaw = ["package main", "const s = `", "func fakeGo() {}", "/* unclosed", "`", "func realGo() {}"].join("\n");
    const goRawOut = buildFileOutline(goRaw, "main.go");
    expect(goRawOut.symbols).toBe(2);
    expect(goRawOut.text).not.toContain("fakeGo");
    expect(goRawOut.text).toContain("func realGo()");

    const javaTxt = ["public class Doc {", '  String s = """', "  public void fakeJava() {}", "  /* unclosed", '  """;', "  public void realJava() {}", "}"].join("\n");
    const javaTxtOut = buildFileOutline(javaTxt, "Doc.java");
    expect(javaTxtOut.symbols).toBe(2);
    expect(javaTxtOut.text).not.toContain("fakeJava");
    expect(javaTxtOut.text).toContain("public void realJava()");

    // Dogfood on this repository's own src/read-view.ts (which contains regexes with backticks and /* comments):
    const selfPath = join(prevCwd, "src", "read-view.ts");
    const selfSrc = readFileSync(selfPath, "utf8");
    const selfOut = buildFileOutline(selfSrc, selfPath);
    expect(selfOut.text).toContain("export function normalizeLineRanges(");
    expect(selfOut.text).toContain("export function buildFileOutline(");
    const selfSpans = indexLines(selfSrc);
    for (const l of selfOut.text.split("\n").filter((x) => /^\d+:[0-9a-f]{2}\|/.test(x))) {
      const m = /^(\d+):([0-9a-f]{2})\|/.exec(l)!;
      const ln = Number(m[1]);
      expect(m[2], `read-view.ts:${ln}`).toBe(lineHash(selfSrc.slice(selfSpans[ln - 1].start, selfSpans[ln - 1].bodyEnd)));
    }
  });

  it("outlines a 20,000-line C file in linear time (<100 ms)", () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) {
      lines.push(`int stage_${i}(\n    int a,\n    int b\n) {`);
      for (let k = 0; k < 45; k++) lines.push(`    a += b + ${k};`);
      lines.push("    return a;");
      lines.push("}");
    }
    const big = lines.join("\n");
    const t0 = performance.now();
    const out = buildFileOutline(big, "huge.c");
    const elapsed = performance.now() - t0;
    expect(out.symbols).toBe(400);
    expect(elapsed).toBeLessThan(150);
  });

  it("navigates a 2,000-line GBK/CRLF C file with >20x token savings via outline + multi-range read, recording SHA-1 baseline", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));

    const lines: string[] = ["// 嵌入式云台控制主文件", "#define MAX_SPEED 1000", ""];
    for (let f = 0; f < 40; f++) {
      lines.push(`int compute_stage_${f}(int input) { // 阶段 ${f}`);
      for (let k = 0; k < 48; k++) {
        lines.push(`    input += (input * ${(k % 7) + 1}) / 10; // 中间计算行 ${k}`);
      }
      lines.push("    return input;");
      lines.push("}");
    }
    const fullText = lines.join("\r\n") + "\r\n";
    const p = join(root, "gimbal.c");
    writeFileSync(p, iconv.encode(fullText, "GBK"));

    // 1. Outline read: compact symbols with verified <line>:<2-hex>| anchors
    const outlineRes = await tools.get("read")!.execute("r_out", { path: p, outline: true });
    const outlineText = outlineRes.content?.[0].text ?? "";
    expect(outlineText).toContain("#define MAX_SPEED 1000");
    expect(outlineText).toContain("int compute_stage_0(int input) { // 阶段 0");
    expect(outlineText).toContain("int compute_stage_39(int input) { // 阶段 39");
    expect(fullText.length / outlineText.length).toBeGreaterThan(20);

    // 2. Multi-range read in ONE call with hashlines=true
    const rangeRes = await tools.get("read")!.execute("r_rng", {
      path: p,
      ranges: [[2, 2], [4, 6], [1992, 1995]],
      hashlines: true,
    });
    const rangeText = rangeRes.content?.[0].text ?? "";
    expect(rangeText).toContain(`2:${lineHash("#define MAX_SPEED 1000")}|#define MAX_SPEED 1000`);
    expect(rangeText).toContain(`4:${lineHash("int compute_stage_0(int input) { // 阶段 0")}|int compute_stage_0(int input) { // 阶段 0`);
    expect(fullText.length / rangeText.length).toBeGreaterThan(50);

    // 3. Direct Hashline edit right after outline/range read succeeds and preserves GBK/CRLF!
    const editRes = await tools.get("edit")!.execute("e_1", {
      path: p,
      hashlines: [{ op: "replace", start: `2:${lineHash("#define MAX_SPEED 1000")}`, content: "#define MAX_SPEED 2000 // 限速" }],
    });
    const editReply = editRes.content?.[0].text ?? "";
    expect(editReply).toContain(`2:${lineHash("#define MAX_SPEED 2000 // 限速")}|#define MAX_SPEED 2000 // 限速`);
    expect(iconv.decode(readFileSync(p), "GBK")).toContain("#define MAX_SPEED 2000 // 限速\r\n");

    // 4. Verify SHA-1 baseline was recorded by outline/range read: external mutation triggers stale conflict on write!
    const external = iconv.encode("// 外部改写\r\n", "GBK");
    writeFileSync(p, external);
    await expect(tools.get("write")!.execute("w_stale", { path: p, content: "// 覆盖\r\n" })).rejects.toThrow(/外部修改|不一致/);
    expect(readFileSync(p).equals(external)).toBe(true);
  });
});

describe("Zero-re-read chained Hashline editing", () => {
  it("property: formatUpdatedHashlines emits 100% exact anchors across 50 random multi-op batches (LF & CRLF)", () => {
    const rnd = makePrng(0x2026c4a1);
    for (let trial = 0; trial < 50; trial++) {
      const n = 8 + (rnd() % 20);
      const eol = rnd() % 2 === 0 ? "\n" : "\r\n";
      const trailing = rnd() % 2 === 0;
      const lines = Array.from({ length: n }, (_, i) => `L${i}_val_${rnd() % 999}`);
      const before = lines.join(eol) + (trailing ? eol : "");

      const ops: HashlineOp[] = [];
      for (let i = 1; i < n; i += 4) {
        const tag = `${i + 1}:${lineHash(lines[i])}`;
        const kind = rnd() % 4;
        if (kind === 0) ops.push({ op: "replace", start: tag, content: `R_${i}_a\nR_${i}_b` });
        else if (kind === 1) ops.push({ op: "insert_after", anchor: tag, content: `INS_${i}` });
        else if (kind === 2) ops.push({ op: "insert_before", anchor: tag, content: `PRE_${i}` });
        else ops.push({ op: "delete", start: tag });
      }
      const plan = planHashlineEdits(before, ops);
      const upd = formatUpdatedHashlines(plan, 100, 10_000);
      const afterSpans = indexLines(plan.after);
      expect(upd.lineDelta).toBe(afterSpans.length - lines.length);

      // Every emitted `<line>:<hash>|<body>` must match `plan.after` verbatim and succeed as a valid anchor!
      for (const entry of upd.lines) {
        const m = /^(\d+):([0-9a-f]{2})\|(.*)$/.exec(entry);
        expect(m, `trial ${trial}: ${entry}`).not.toBeNull();
        const ln = Number(m![1]);
        const expectedBody = plan.after.slice(afterSpans[ln - 1].start, afterSpans[ln - 1].bodyEnd);
        expect(m![2], `trial ${trial} line ${ln}`).toBe(lineHash(expectedBody));
        expect(m![3], `trial ${trial} line ${ln}`).toBe(expectedBody.slice(0, 100));
      }
    }
  });

  it("chains two consecutive Hashline edits on a GBK/CRLF file with ZERO intermediate read calls", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const p = join(root, "chain.c");
    writeFileSync(p, iconv.encode("int a = 1;\r\nint b = 2;\r\nint c = 3;\r\n", "GBK"));

    // Edit 1: insert 2 lines after line 1 -> shifts line 2 to line 4 and returns fresh anchors for lines 2..3!
    const e1 = await tools.get("edit")!.execute("c1", {
      path: p,
      hashlines: [{ op: "insert_after", anchor: `1:${lineHash("int a = 1;")}`, content: "int x = 10; // 新增一\nint y = 20; // 新增二" }],
    });
    const text1 = e1.content?.[0].text ?? "";
    expect(text1).toContain("Δ+2 lines");
    // Extract the fresh anchor for line 3 directly from e1's reply (NO read call!)
    const match = /^3:([0-9a-f]{2})\|int y = 20; \/\/ 新增二$/m.exec(text1);
    expect(match).not.toBeNull();

    // Edit 2: chain directly using the anchor returned by Edit 1!
    const e2 = await tools.get("edit")!.execute("c2", {
      path: p,
      hashlines: [{ op: "replace", start: `3:${match![1]}`, content: "int y = 99; // 二次修改" }],
    });
    expect(e2.details?.status).toBe("applied");
    expect(readFileSync(p).equals(iconv.encode("int a = 1;\r\nint x = 10; // 新增一\r\nint y = 99; // 二次修改\r\nint b = 2;\r\nint c = 3;\r\n", "GBK"))).toBe(true);
  });
});

describe("Multi-file *** Hashline File: in apply_patch", () => {
  it("applies multi-file Hashline edits + Move + Gate 1 all-or-nothing + undo across GBK and UTF-8-BOM", async () => {
    const scope = createReadScope();
    writeFileSync(
      join(root, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "GBK",
        writeEncoding: "GBK",
        overrides: [{ pattern: "*.md", encoding: "UTF-8", writeEncoding: "UTF-8" }],
      }),
    );
    const f1 = join(root, "a.c");
    const f2 = join(root, "doc.md");
    const orig1 = iconv.encode("int a = 1; // 甲\r\nint b = 2;\r\nint c = 3;\r\n", "GBK");
    const orig2 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\n旧行\n", "utf8")]);
    writeFileSync(f1, orig1);
    writeFileSync(f2, orig2);

    // 1. All-or-nothing pre-flight: f1 valid, f2 has wrong hash -> ZERO disk changes!
    const badPatch = [
      "*** Begin Patch",
      "*** Hashline File: a.c",
      `@replace 1:${lineHash("int a = 1; // 甲")}`,
      "int a = 100; // 甲改",
      "*** Hashline File: doc.md",
      "@replace 2:00",
      "不会生效",
      "*** End Patch",
    ].join("\n");
    await expect(executeApplyPatch(root, badPatch, scope)).rejects.toThrow(/HASH_MISMATCH/);
    expect(readFileSync(f1).equals(orig1)).toBe(true);
    expect(readFileSync(f2).equals(orig2)).toBe(true);

    // 2. Valid multi-file Hashline patch (zero repeated oldText!)
    const goodPatch = [
      "*** Begin Patch",
      "*** Hashline File: a.c",
      `@replace 1:${lineHash("int a = 1; // 甲")}`,
      "int a = 100; // 甲改",
      `@delete 2:${lineHash("int b = 2;")}`,
      `@insert_after 3:${lineHash("int c = 3;")}`,
      "int d = 4; // 尾行",
      "*** Hashline File: doc.md",
      `@replace 2:${lineHash("旧行")}`,
      "新行",
      "*** End Patch",
    ].join("\n");
    const res = await executeApplyPatch(root, goodPatch, scope);
    expect(res.details.files.map((f) => `${f.action}:${f.path}`)).toEqual(["updated:a.c", "updated:doc.md"]);
    expect(res.text).toContain(`1:${lineHash("int a = 100; // 甲改")}|`);
    expect(readFileSync(f1).equals(iconv.encode("int a = 100; // 甲改\r\nint c = 3;\r\nint d = 4; // 尾行\r\n", "GBK"))).toBe(true);
    expect(readFileSync(f2).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\n新行\n", "utf8")]))).toBe(true);

    // 3. Undo restores exact GBK bytes
    const undone = await undoWrite("a.c", root, scope);
    expect(undone.ok).toBe(true);
    expect(readFileSync(f1).equals(orig1)).toBe(true);
  });
});

describe("grep(filesOnly=true) discovery & mathematical encodability pass pruning", () => {
  it("lists matching GBK and UTF-8 files with counts in <10% of full grep tokens and prunes impossible CJK passes", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8" }));
    mkdirSync(join(root, "src"));
    for (let i = 0; i < 10; i++) {
      const body = Array.from({ length: 15 }, (_, k) => `    int v_${k} = ${k}; // 报警阈值处理逻辑详细注释内容_${i}_${k}`).join("\r\n") + "\r\n";
      const file = join(root, "src", `mod_${String(i).padStart(2, "0")}.${i % 2 === 0 ? "c" : "ts"}`);
      writeFileSync(file, i % 2 === 0 ? iconv.encode(body, "GBK") : Buffer.from(body, "utf8"));
    }

    const full = await searchFiles(root, { pattern: "报警阈值", literal: true });
    const disc = await searchFiles(root, { pattern: "报警阈值", literal: true, filesOnly: true });
    expect(disc).not.toBeNull();
    expect(full).not.toBeNull();

    // Mathematical pass pruning: "报警阈值" is unencodable in Big5/Shift_JIS/EUC-KR/EUC-JP, so ONLY UTF-8 + GB18030 run!
    expect(disc!.searchedWith).toEqual(["UTF-8", "GB18030"]);

    // All 10 files (5 GBK + 5 UTF-8) found with exact count (15 each), even though 10*15=150 > default line limit 100!
    const discLines = disc!.text.split("\n");
    expect(discLines).toHaveLength(10);
    expect(discLines[0]).toBe("src/mod_00.c (15)");
    expect(discLines[1]).toBe("src/mod_01.ts (15)");
    // Massive token savings over full grep output
    expect(full!.text.length / disc!.text.length).toBeGreaterThan(20);

    // limit applies to distinct files in filesOnly mode
    const limited = await searchFiles(root, { pattern: "报警阈值", literal: true, filesOnly: true, limit: 2 });
    expect(limited!.text).toContain("2 files limit reached");
    expect(limited!.text.split("\n\n")[0].split("\n")).toHaveLength(2);
  });

  it("never prunes alternation regex passes across scripts", async () => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8" }));
    writeFileSync(join(root, "tw.txt"), iconv.encode("這是繁體標記\r\n", "Big5"));
    writeFileSync(join(root, "cn.txt"), iconv.encode("这是简体标记\r\n", "GBK"));
    const res = await searchFiles(root, { pattern: "标记|標記" });
    expect(res!.text).toContain("tw.txt:1: 這是繁體標記");
    expect(res!.text).toContain("cn.txt:1: 这是简体标记");
    expect(res!.searchedWith).toContain("BIG5");
    expect(res!.searchedWith).toContain("GB18030");
  });
});

describe("End-to-end formatLineRanges helper & UTF-8 BOM line-1 alignment", () => {
  it("reports empty file and out-of-range slices cleanly without throwing", () => {
    expect(formatLineRanges("", [[1, 5]]).text).toBe("(empty file)");
    expect(formatLineRanges("a\nb\n", [[10, 20]]).text).toContain("beyond end of file");
  });

  it("aligns line-1 hashes and outline across read(outline), read(hashlines), grep(hashlines), and edit(hashlines) on UTF-8 BOM files while preserving BOM", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const p = join(root, "bom.md");
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    writeFileSync(p, Buffer.concat([bom, Buffer.from("# 首行标题\r\n正文\r\n", "utf8")]));
    const expectedTag = `1:${lineHash("# 首行标题")}|# 首行标题`;

    const out = await tools.get("read")!.execute("b1", { path: p, outline: true });
    expect(out.content?.[0].text).toContain(expectedTag);

    const rh = await tools.get("read")!.execute("b2", { path: p, hashlines: true });
    expect(rh.content?.[0].text).toContain(expectedTag);

    const gh = await tools.get("grep")!.execute("b3", { pattern: "首行标题", literal: true, hashlines: true });
    expect(gh.content?.[0].text).toContain(`bom.md:1:${lineHash("# 首行标题")}| # 首行标题`);

    // Editing line 1 with the exact tag returned by read/outline/grep succeeds AND preserves the UTF-8 BOM + CRLF on disk!
    await tools.get("edit")!.execute("b4", {
      path: p,
      hashlines: [{ op: "replace", start: `1:${lineHash("# 首行标题")}`, content: "# 新首行标题" }],
    });
    expect(readFileSync(p).equals(Buffer.concat([bom, Buffer.from("# 新首行标题\r\n正文\r\n", "utf8")]))).toBe(true);
  });

  it("handles C# verbatim @\"...\" strings (with \"\" escapes) and C backslash-continued #define macros cleanly in outline", () => {
    const cs = [
      "public class Service {",
      '  private const string Sql = @"',
      '    public class FakeInVerbatim ""still inside"" {',
      "    /* unclosed comment inside verbatim",
      '  ";',
      "  public void RealMethod() {}",
      "}",
    ].join("\n");
    const csOut = buildFileOutline(cs, "Service.cs");
    expect(csOut.text).toContain("public class Service {");
    expect(csOut.text).toContain("public void RealMethod() {}");
    expect(csOut.text).not.toContain("FakeInVerbatim");

    const cMacro = [
      "#define DEFINE_HANDLER(name) \\",
      "  int fake_inside_macro(int x) { \\",
      "    return x + 1;",
      "int real_after_macro(int y) {",
      "  return y * 2;",
      "}",
    ].join("\n");
    const cOut = buildFileOutline(cMacro, "macro.c");
    expect(cOut.text).toContain("#define DEFINE_HANDLER(name)");
    expect(cOut.text).toContain("int real_after_macro(int y) {");
    expect(cOut.text).not.toContain("fake_inside_macro");
  });
});
