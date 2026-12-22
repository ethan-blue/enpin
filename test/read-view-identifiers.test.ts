// Outline matching for non-ASCII JS/TS identifiers, `#private` methods, and Rust `macro_rules!`
// (`src/read-view.ts` JS_DECL_RE / JS_ARROW_START_RE / JS_METHOD_START_RE / RUST_DECL_RE).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildFileOutline, extractSymbolView } from "../src/read-view";
import { lineHash } from "../src/edit/hashline";

const prevCwd = process.cwd();

function rows(text: string, file: string): string[] {
  return buildFileOutline(text, file).text.split("\n").filter((l) => /^\d+:[0-9a-f]{2}\|/.test(l));
}

describe("read-view identifier classes", () => {
  it("lists Unicode-named const arrows, type aliases, classes, and class methods", () => {
    const src = [
      "const 计算 = (a) => a + 1;",
      "const 数据处理 = async (x) => { return x; };",
      "const 直接 = n => n * 2;",
      "type 配置 = { a: number };",
      "class 数据 {",
      "  方法() {}",
      "  static 创建() {}",
      "  async 加载() {}",
      "  get 值() { return 1; }",
      "}",
      "function 函数() {}",
      "const café = (a) => a;",
      "const Ω = (a) => a;",
      "const _私 = (a) => a;",
      "const $量 = (a) => a;",
      "const still_ascii = (a) => a;",
    ].join("\n");
    const out = rows(src, "unicode.ts");
    expect(out).toHaveLength(15);
    const bodies = out.map((r) => r.replace(/^\d+:[0-9a-f]{2}\|/, "").replace(/\s+\[\.\.\d+\]$/, ""));
    for (const line of ["const 计算 = (a) => a + 1;", "const 数据处理 = async (x) => { return x; };", "const 直接 = n => n * 2;",
      "type 配置 = { a: number };", "class 数据 {", "  方法() {}", "  static 创建() {}", "  async 加载() {}", "  get 值() { return 1; }",
      "function 函数() {}", "const café = (a) => a;", "const Ω = (a) => a;", "const _私 = (a) => a;", "const $量 = (a) => a;"]) {
      expect(bodies, line).toContain(line);
    }
    expect(buildFileOutline(src, "unicode.ts").symbols).toBe(15);

    // `read_symbol` resolves Unicode names and the class block spans to its closing brace.
    const cls = extractSymbolView(src, "unicode.ts", "数据");
    expect(cls.found).toBe(true);
    expect([cls.startLine, cls.endLine]).toEqual([5, 10]);
    const m = extractSymbolView(src, "unicode.ts", "方法");
    expect(m.found).toBe(true);
    expect(m.startLine).toBe(6);
  });

  it("keeps ASCII behaviour: private #methods, generators, modifiers, and generic method names", () => {
    const src = [
      "class Widget {",
      "  #secret() {}",
      "  *gen() {}",
      "  static async all() {}",
      "  compute<T>(x: T): T { return x; }",
      "  onEvent = (e) => {};",
      "  readonly size = 1;",
      "}",
      "const y = el.className === \"x class y\";",
    ].join("\n");
    const out = rows(src, "widget.ts");
    expect(out.map((l) => l.replace(/^\d+:[0-9a-f]{2}\|/, "").replace(/\s+\[\..\d+\]$/, ""))).toEqual([
      "class Widget {",
      "  #secret() {}",
      "  *gen() {}",
      "  static async all() {}",
      "  compute<T>(x: T): T { return x; }",
    ]);
    expect(extractSymbolView(src, "widget.ts", "secret").startLine).toBe(2);
  });

  it("anchors Rust macro_rules! declarations without matching identifier suffixes", () => {
    const src = [
      "macro_rules! square { ($x:expr) => { $x * $x }; }",
      "fnx not_a_fn() {}",
      "staticx NOT_STATIC: u8 = 0;",
      "pub fn real() {}",
    ].join("\n");
    const out = buildFileOutline(src, "lib.rs");
    expect(out.symbols).toBe(2);
    expect(out.text).toContain("macro_rules! square { ($x:expr) => { $x * $x }; }");
    expect(out.text).not.toContain("fnx");
    expect(out.text).not.toContain("staticx");
    expect(out.text).toContain("pub fn real() {}");
    expect(extractSymbolView(src, "lib.rs", "square").startLine).toBe(1);
  });

  it("keeps the TypeScript self-outline of src/read-view.ts at the same 36 anchored symbols", () => {
    const selfPath = join(prevCwd, "src", "read-view.ts");
    const selfSrc = readFileSync(selfPath, "utf8");
    const out = buildFileOutline(selfSrc, selfPath);
    expect(out.symbols).toBe(36);
    expect(out.text).toContain("export function buildFileOutline(");
    expect(out.text).toContain("export function extractSymbolView(");
    expect(out.text).toContain("export type LineRange = readonly [number, number];  [..13]");
    const lines = selfSrc.split("\n");
    for (const l of rows(selfSrc, selfPath)) {
      const m = /^(\d+):([0-9a-f]{2})\|/.exec(l)!;
      expect(m![2], `read-view.ts:${m![1]}`).toBe(lineHash(lines[Number(m![1]) - 1]));
    }
  });
});

describe("read-view scanner budgets and preprocessor parity", () => {
  it("scans a 256 KiB line of unclosed regex classes in linear time without losing later symbols", () => {
    // Every `/` may open a character class that never closes; without the per-line scan budget each
    // attempt rescans to end of line (O(n²), tens of seconds for this input).
    const src = "/[/[".repeat(64 * 1024) + "\nfunction after() {}\n";
    const t0 = performance.now();
    const out = buildFileOutline(src, "re.js");
    const elapsed = performance.now() - t0;
    expect(out.symbols).toBe(1);
    expect(out.text).toContain("function after() {}");
    expect(elapsed).toBeLessThan(100);
  });

  it("keeps brace-range bookkeeping linear for files of declarations that never open their body", () => {
    // No line changes the brace depth or holds `;`, so the open-brace bookkeeping has nothing to update.
    const src = Array.from({ length: 50_000 }, (_, i) => `typedef struct foo_${i}`).join("\n");
    const t0 = performance.now();
    const out = buildFileOutline(src, "big.h");
    const elapsed = performance.now() - t0;
    expect(out.symbols).toBe(50_000);
    expect(out.text).toContain("|typedef struct foo_249");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("treats `#define ... \\` with trailing whitespace as a continuation and ignores non-directives like `#ifx`", () => {
    const macro = ["#define FOO 1 \\ ", "int fake_space(void) {", "}", "#define BAR 2 \\	", "int fake_tab(void) {}", "#define BAZ 3", "int real_after(void) {}"].join("\n");
    const out = buildFileOutline(macro, "m.c");
    expect(out.text).toContain("#define FOO 1");
    expect(out.text).not.toContain("fake_space");
    expect(out.text).not.toContain("fake_tab");
    expect(out.text).toContain("int real_after(void) {}");

    const guards = ["#ifx REV", "int a(void) {", "}", "#endif", "#ifdef2 Y", "int b(void) {", "}", "#endifx", "# ifdef REV_2", "int c(void);", "# endif"].join("\n");
    expect(extractSymbolView(guards, "g.h", "a").candidates[0].guards).toEqual([]);
    expect(extractSymbolView(guards, "g.h", "b").candidates[0].guards).toEqual([]);
    expect(extractSymbolView(guards, "g.h", "c").candidates[0].guards).toEqual(["L9: # ifdef REV_2"]);
    expect(buildFileOutline("# comment\nproject(firmware)\nadd_executable(app main.c)\n", "C.cmake").symbols).toBe(2);
  });
});
