//! Symbol/outline parity regressions for `read_view` against `src/read-view.ts`: docstrings, string and
//! comment immunity, anchored C/C++/JS/Rust declarations, multi-line raw strings and macros, Python block
//! ranges, script/config comment immunity, and the bounded minified-file notice
//! (`extract_all_symbols` / `build_file_outline` / `extract_symbol_view` / `slice_lines_bounded`).

use enpin_core::hashline::line_hash;
use enpin_core::read_view::{
    build_file_outline, extract_all_symbols, extract_symbol_view, slice_lines_bounded, ViewResult,
};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// (name, start line, end line) of every symbol, in file order.
fn symbols(text: &str, file: &str) -> Vec<(String, usize, usize)> {
    extract_all_symbols(text, Path::new(file))
        .1
        .into_iter()
        .map(|s| (s.name, s.start_line, s.end_line))
        .collect()
}

fn names(text: &str, file: &str) -> Vec<String> {
    symbols(text, file).into_iter().map(|(n, _, _)| n).collect()
}

fn assert_symbols(text: &str, file: &str, expected: &[(&str, usize, usize)]) {
    let got = symbols(text, file);
    let want: Vec<(String, usize, usize)> = expected.iter().map(|(n, s, e)| (n.to_string(), *s, *e)).collect();
    assert_eq!(got, want, "symbol list mismatch for {file}");
}

fn assert_absent(text: &str, file: &str, forbidden: &[&str]) {
    let got = names(text, file);
    for name in forbidden {
        assert!(!got.iter().any(|n| n == name), "{file}: {name} must not be a symbol; got {got:?}");
    }
}

/// Outline rows (`<line>:<hash>|<signature>`), skipping the header and footer.
fn outline_rows(text: &str, file: &str) -> Vec<String> {
    build_file_outline(text, Path::new(file), None, None, None, 48 * 1024)
        .text
        .lines()
        .filter(|l| l.starts_with(|c: char| c.is_ascii_digit()))
        .map(str::to_string)
        .collect()
}

#[test]
fn python_docstrings_comments_and_strings_hide_fake_declarations() {
    let src = [
        "\"\"\"",
        "Module docstring.",
        "def fake_in_docstring(self):",
        "    pass",
        "class FakeInDocstring:",
        "    pass",
        "\"\"\"",
        "'''Another docstring with def fake_in_triple(): inside'''",
        "class Outer:",
        "    \"\"\"",
        "    def bar(self):",
        "        return 1",
        "    \"\"\"",
        "    def real_method(self, x):",
        "        s = \"def not_a_symbol():\"",
        "        c = 'class NotAClass:'",
        "        return x + len(s) + len(c)",
        "    # def commented_out(): pass",
        "",
        "async def main():",
        "    return Outer()",
    ]
    .join("\n");
    let expected = [
        ("Outer", 9, 18),
        ("real_method", 14, 18),
        ("main", 20, 21),
    ];
    assert_symbols(&src, "app.py", &expected);
    assert_absent(
        &src,
        "app.py",
        &["fake_in_docstring", "FakeInDocstring", "fake_in_triple", "bar", "not_a_symbol", "NotAClass", "commented_out"],
    );
    let view = build_file_outline(&src, Path::new("app.py"), None, None, None, 48 * 1024);
    assert!(view.text.contains("class Outer:  [..18]"), "{}", view.text);
    assert!(view.text.contains("async def main():  [..21]"), "{}", view.text);
    assert!(!view.truncated);

    // CRLF input yields the same symbols and ranges.
    let crlf = src.replace('\n', "\r\n");
    assert_symbols(&crlf, "app.py", &expected);
}

#[test]
fn python_block_ranges_follow_indentation() {
    let src = "class App:\n    def run(self):\n        return 1\n\ndef main():\n    return 0";
    assert_symbols(src, "app.py", &[("App", 1, 3), ("run", 2, 3), ("main", 5, 6)]);
}

#[test]
fn python_single_line_triple_quotes_do_not_leak_state() {
    let src = "x = '''a'''\ndef real():\n    pass\ny = \"\"\"b\"\"\"\ndef second():\n    pass\n";
    assert_eq!(names(src, "t.py"), ["real", "second"]);
    let src = "s = 'not \"\"\" a triple'\ndef after():\n    pass\n";
    assert_eq!(names(src, "t.py"), ["after"]);
}

#[test]
fn rust_strings_comments_lifetimes_and_raw_strings_never_emit_symbols() {
    let src = [
        "/* outer /* inner */",
        "pub fn ghost() {}",
        "*/",
        "let s = \"fn fake_in_string\";",
        "let t = 1; // fn fake_in_comment",
        "let u = \"/* not a comment */ fn fake_after_comment_marker\";",
        "/// Doc comment: fn fake_in_doc_comment()",
        "//! fn fake_in_inner_doc()",
        "fn get<'a>(x: &'a str) -> &'a str { return x; }",
        "const RAW: &str = r#\"",
        "fn fake_in_raw() {}",
        "/* unclosed",
        "\"#;",
        "const BYTES: &[u8] = b\"\\x41\\x42 fn fake_in_bytes() {}\";",
        "const RAW2: &str = br##\"fn fake_in_raw2() {}\"##;",
        "pub mod engine {",
        "    impl Motor {",
        "        pub async fn tick(&mut self) {}",
        "    }",
        "}",
        "static MAX: usize = 42;",
        "pub(crate) const LIMIT: u32 = 7;",
        "pub(in crate::a) fn restricted() {}",
        "type Alias = Vec<u8>;",
        "macro_rules! square { ($x:expr) => { $x * $x }; }",
        "extern \"C\" fn c_abi(x: i32) -> i32 { x }",
        "const fn cf() -> u8 { 1 }",
        "unsafe fn dangerous() {}",
        "pub unsafe extern \"C\" fn both() {}",
        "enum Mode { On, Off }",
        "trait Drive {}",
        "struct Car;",
        "union U { a: i32 }",
        "impl Drive for Car {",
        "    fn go(&self) {}",
        "}",
        "impl<T> Display for Vec<T> where T: Clone {}",
        "impl Send for &Marker {}",
        "fn real_end() {",
        "    let ch = '}';",
        "    let quote = '\"';",
        "}",
        "fn following() {}",
    ]
    .join("\n");
    let expected = [
        ("get", 9, 9),
        ("engine", 16, 20),
        ("Motor", 17, 19),
        ("tick", 18, 18),
        ("MAX", 21, 21),
        ("restricted", 23, 23),
        ("Alias", 24, 24),
        ("square", 25, 25),
        ("c_abi", 26, 26),
        ("cf", 27, 27),
        ("dangerous", 28, 28),
        ("both", 29, 29),
        ("Mode", 30, 30),
        ("Drive", 31, 31),
        ("Car", 32, 36),
        ("Car", 34, 36),
        ("go", 35, 35),
        ("Vec", 37, 37),
        ("Marker", 38, 38),
        ("real_end", 39, 42),
        ("following", 43, 43),
    ];
    assert_symbols(&src, "lib.rs", &expected);
    assert_absent(
        &src,
        "lib.rs",
        &[
            "ghost",
            "fake_in_string",
            "fake_in_comment",
            "fake_after_comment_marker",
            "fake_in_doc_comment",
            "fake_in_inner_doc",
            "fake_in_raw",
            "fake_in_bytes",
            "fake_in_raw2",
            "RAW",
            "RAW2",
            "BYTES",
            "LIMIT",
            "U",
        ],
    );
    let view = extract_symbol_view(&src, Path::new("lib.rs"), "Motor", true, None, 48 * 1024);
    assert!(view.found);
    assert_eq!((view.start_line, view.end_line), (Some(17), Some(19)));
    let view = extract_symbol_view(&src, Path::new("lib.rs"), "Vec", false, None, 48 * 1024);
    assert!(view.found, "impl self type should be addressable: {}", view.text);
    assert!(view.text.contains("impl<T> Display for Vec<T>"));
}

#[test]
fn rust_declarations_anchor_to_code_not_strings_or_comments() {
    assert_eq!(names("fn real() -> &'static str {\n    \"fn fake_in_string() {}\"\n}\nlet t = 1; // fn fake_in_comment\n", "x.rs"), ["real"]);
    assert_eq!(names("let s = \"struct FakeStruct\";\nlet t = 1; // enum FakeEnum\nstruct Real;\n", "x.rs"), ["Real"]);
    assert_eq!(names("mod m {\n    fn a() {}\n    fn b() {}\n}\n", "x.rs"), ["m", "a", "b"]);
    // Nested block comments stay closed until every level is closed.
    let nested = "/* a /* b */ still comment\nfn ghost() {}\n*/\nfn real() {}\n";
    assert_eq!(names(nested, "x.rs"), ["real"]);
    // Char literals containing braces never drift depth; lifetimes are not strings.
    let chars = "fn open() {\n    let a = '{';\n    let b = '\\u{1F600}';\n    let escaped = '\\n';\n    let lt: &'a str = \"x\";\n}\nfn after() {}\n";
    assert_symbols(chars, "x.rs", &[("open", 1, 6), ("after", 7, 7)]);
}

#[test]
fn js_class_methods_modifiers_and_false_hits() {
    let src = [
        "const y = el.className === \"x class y\";",
        "const z = \"function fake_in_string() {}\";",
        "// function fake_in_comment() {}",
        "/* function fake_in_block_comment() {} */",
        "class Widget extends Base {",
        "  constructor(opts) { super(opts); }",
        "  render() {",
        "    return 1;",
        "  }",
        "  async load() {}",
        "  get value() { return 1; }",
        "  set value(v) {}",
        "  static create() {}",
        "  private helper() {}",
        "  protected step() {}",
        "  public run() {}",
        "  static async all() {}",
        "  *gen() {}",
        "  #secret() {}",
        "  compute<T>(x: T): T { return x; }",
        "  multi(",
        "    a,",
        "    b",
        "  ) {",
        "  }",
        "  methodCall(a) && doThing({ x: 1 });",
        "  render(x) ?? { a: 1 };",
        "}",
        "function after() {}",
        "export default class {}",
        "export const runPipeline = async (",
        "  cwd: string,",
        "): Promise<void> => {",
        "  run(cwd);",
        "};",
        "const double = n => n * 2;",
        "const handler = function named() {};",
        "export default function () {}",
    ]
    .join("\n");
    let expected = [
        ("Widget", 5, 28),
        ("constructor", 6, 6),
        ("render", 7, 9),
        ("load", 10, 10),
        ("value", 11, 11),
        ("value", 12, 12),
        ("create", 13, 13),
        ("helper", 14, 14),
        ("step", 15, 15),
        ("run", 16, 16),
        ("all", 17, 17),
        ("gen", 18, 18),
        ("secret", 19, 19),
        ("compute", 20, 20),
        ("multi", 21, 25),
        ("after", 29, 29),
        ("", 30, 30),
        ("runPipeline", 31, 35),
        ("double", 36, 36),
        ("handler", 37, 37),
        ("", 38, 38),
    ];
    assert_symbols(&src, "widget.ts", &expected);
    assert_absent(
        &src,
        "widget.ts",
        &["fake_in_string", "fake_in_comment", "fake_in_block_comment", "y", "z", "methodCall", "named"],
    );
    // `.d.ts` declarations end with `;` instead of a body.
    assert_eq!(names("export declare class Client {\n  fetch(url: string): Promise<void>;\n}\n", "client.d.ts"), ["Client", "fetch"]);
}

#[test]
fn unicode_js_identifiers_are_symbols() {
    let src = [
        "const 计算 = (a) => a + 1;",
        "const 数据处理 = async (x) => { return x; };",
        "class 数据 {",
        "  方法() {}",
        "  static 创建() {}",
        "  async 加载() {}",
        "}",
        "type 配置 = { a: number };",
        "export const 直接 = n => n * 2;",
        "function 函数() {}",
        "const café = (a) => a;",
        "const Ω = (a) => a;",
        "const _私 = (a) => a;",
        "const $量 = (a) => a;",
    ]
    .join("\n");
    assert_eq!(
        names(&src, "unicode.ts"),
        ["计算", "数据处理", "数据", "方法", "创建", "加载", "配置", "直接", "函数", "café", "Ω", "_私", "$量"]
    );
    let view = build_file_outline(&src, Path::new("unicode.ts"), None, None, None, 48 * 1024);
    assert!(view.text.contains("class 数据 {  [..7]"), "{}", view.text);
}

#[test]
fn c_typedef_names_call_initializer_rejection_and_multi_line_signatures() {
    let src = [
        "#include <stdio.h>",
        "typedef int (*cb)(int);",
        "typedef void (*handler_t)(int, void *);",
        "typedef unsigned long u32;",
        "typedef int arr_t[16];",
        "static int g = init(1, 2);",
        "static const char *names[] = { \"a\", \"b\" };",
        "static int compute_pid(",
        "    int target,",
        "    int actual",
        ") {",
        "    printf(\"val=%d\", target);",
        "    return target - actual;",
        "}",
        "static inline void",
        "reset_motor(int id)",
        "{",
        "    (void)id;",
        "}",
        "struct point { int x; };",
        "enum class Color { Red, Green };",
        "class GimbalController {",
        "public:",
        "  virtual void step(",
        "      double dt",
        "  ) const override;",
        "  int getMode() const {",
        "      return 0;",
        "  }",
        "};",
        "typedef struct {",
        "  int a;",
        "} foo_t;",
        "int real_after_typedef(void) { return 0; }",
    ]
    .join("\n");
    let expected = [
        ("cb", 2, 2),
        ("handler_t", 3, 3),
        ("u32", 4, 4),
        ("arr_t", 5, 5),
        ("", 7, 7),
        ("compute_pid", 8, 14),
        ("reset_motor", 16, 19),
        ("point", 20, 20),
        ("Color", 21, 21),
        ("GimbalController", 22, 30),
        ("step", 24, 24),
        ("getMode", 27, 29),
        ("foo_t", 31, 33),
        ("real_after_typedef", 34, 34),
    ];
    assert_symbols(&src, "motor.c", &expected);
    assert_absent(&src, "motor.c", &["g", "init", "names", "stdio", "printf", "include"]);
    let view = extract_symbol_view(&src, Path::new("motor.c"), "cb", true, None, 48 * 1024);
    assert!(view.found, "typedef cb should be addressable: {}", view.text);
    assert!(view.text.contains("typedef int (*cb)(int);"));
    let view = extract_symbol_view(&src, Path::new("motor.c"), "foo_t", false, None, 48 * 1024);
    assert!(view.found, "typedef struct closing name should be addressable: {}", view.text);
    assert_eq!((view.start_line, view.end_line), (Some(31), Some(33)));
    assert!(view.text.contains("int a;"));
    let view = extract_symbol_view(&src, Path::new("motor.c"), "compute_pid", false, None, 48 * 1024);
    assert_eq!((view.start_line, view.end_line), (Some(8), Some(14)));
}

#[test]
fn c_header_prototypes_and_ifdef_guards() {
    let src = [
        "#ifndef MOTOR_H",
        "#define MOTOR_H",
        "#ifdef REV_2",
        "int Motor_PosLoop(int x);",
        "#else",
        "int Motor_PosLoop(int x);",
        "#endif",
        "void reset(void);",
        "#endif",
    ]
    .join("\n");
    let syms = extract_all_symbols(&src, Path::new("motor.h")).1;
    let by_line: Vec<(usize, String, Vec<String>)> = syms
        .iter()
        .map(|s| (s.start_line, s.name.clone(), s.guards.clone()))
        .collect();
    assert_eq!(by_line[0], (2, "MOTOR_H".into(), vec!["L1: #ifndef MOTOR_H".into()]));
    assert_eq!(by_line[1], (4, "Motor_PosLoop".into(), vec!["L1: #ifndef MOTOR_H".into(), "L3: #ifdef REV_2".into()]));
    assert_eq!(by_line[2], (6, "Motor_PosLoop".into(), vec!["L1: #ifndef MOTOR_H".into(), "L5: #else".into()]));
    assert_eq!(by_line[3], (8, "reset".into(), vec!["L1: #ifndef MOTOR_H".into()]));
    let view = extract_symbol_view(&src, Path::new("motor.h"), "Motor_PosLoop", true, None, 48 * 1024);
    assert!(view.found);
    assert_eq!(view.candidates.len(), 2, "both #ifdef branches are candidates");
    assert!(view.text.contains("[guards: L1: #ifndef MOTOR_H > L3: #ifdef REV_2]"), "{}", view.text);
    assert!(view.text.contains("[guards: L1: #ifndef MOTOR_H > L5: #else]"), "{}", view.text);
}

#[test]
fn multiline_raw_strings_text_blocks_and_macros_keep_brace_depth() {
    let cases: Vec<(&str, &str, &str, &str, (usize, usize))> = vec![
        ("a.ts", "const s = `\nexport function FAKE_TS() {}\n/* unclosed\n`;\nexport function REAL_TS() {}", "FAKE_TS", "REAL_TS", (5, 5)),
        ("a.go", "package main\nvar s = `\nfunc FAKE_GO() {}\n/* unclosed\n`\nfunc REAL_GO() {}", "FAKE_GO", "REAL_GO", (6, 6)),
        ("a.rs", "const S: &str = r#\"\npub fn FAKE_RS() {}\n/* unclosed\n\"#;\npub fn REAL_RS() {}", "FAKE_RS", "REAL_RS", (5, 5)),
        ("a.rs", "const S: &str = r\"\npub fn FAKE_RS() {}\n\";\npub fn REAL_RS() {}", "FAKE_RS", "REAL_RS", (4, 4)),
        ("a.cpp", "const char* s = R\"DELIM(\nint FAKE_CPP() {\n/* unclosed\n)DELIM\";\nint REAL_CPP() { return 0; }", "FAKE_CPP", "REAL_CPP", (5, 5)),
        ("A.cs", "public class S {\n  const string Q = @\"\n    public class FAKE_CS \"\"q\"\" {\n    /* unclosed\n  \";\n  public void REAL_CS() {}\n}", "FAKE_CS", "REAL_CS", (6, 6)),
        ("a.java", "public class Doc {\n  String s = \"\"\"\n  public void fakeJava() {}\n  /* unclosed\n  \"\"\";\n  public void realJava() {}\n}", "fakeJava", "realJava", (6, 6)),
        ("a.c", "#define WRAP(x) \\\n  int FAKE_MACRO(int y) { \\\n    return y;\nint REAL_C() { return 0; }", "FAKE_MACRO", "REAL_C", (4, 4)),
        ("a.c", "#define WRAP(x) \\\n  int FAKE_MACRO(int y) { \\\n    return y; \\\n}\nint REAL_C() { return 0; }", "FAKE_MACRO", "REAL_C", (5, 5)),
    ];
    for (file, src, fake, real, (start, end)) in cases {
        let got = names(src, file);
        assert!(!got.iter().any(|n| n == fake), "{file}: {fake} leaked: {got:?}");
        let view = extract_symbol_view(src, Path::new(file), real, false, None, 48 * 1024);
        assert!(view.found, "{file}: {real} not found: {}", view.text);
        assert_eq!((view.start_line, view.end_line), (Some(start), Some(end)), "{file}: {real} range");
        let outline = build_file_outline(src, Path::new(file), None, None, None, 48 * 1024).text;
        assert!(!outline.contains(fake), "{file}: outline leaked {fake}: {outline}");
        assert!(outline.contains(real), "{file}: outline missed {real}: {outline}");
    }
    // Braces inside the raw strings never count: the constructor closes on its own line and the
    // method after the raw string sits at depth 1.
    let cpp = [
        "class Motor {",
        "public:",
        "  Motor(int x) {",
        "    FOR_EACH(i) { speed = x; }",
        "  }",
        "  const char* doc = R\"SQL(",
        "int fakeInRaw() {",
        "  /* unclosed",
        ")SQL\";",
        "  int getSpeed() const {",
        "    return speed;",
        "  }",
        "};",
    ]
    .join("\n");
    assert_symbols(&cpp, "motor.cpp", &[("Motor", 1, 13), ("Motor", 3, 5), ("getSpeed", 10, 12)]);
}

#[test]
fn markdown_fences_hide_fake_headings() {
    let src = "# REAL_TOP\n```bash\n# FAKE_MD\n```\n## REAL_MD\n~~~\n# FAKE2\n~~~\n### THIRD\n";
    assert_eq!(names(src, "a.md"), ["REAL_TOP", "REAL_MD", "THIRD"]);
}

#[test]
fn go_and_java_declarations() {
    let go = "package main\nimport \"fmt\"\ntype Server struct {\n}\nfunc (s *Server) Serve() {\n}\nfunc main() {\n}\n";
    assert_symbols(go, "main.go", &[("main", 1, 4), ("Server", 3, 4), ("Serve", 5, 6), ("main", 7, 8)]);
    let java = [
        "import java.util.List;",
        "public class Loader {",
        "  private int count;",
        "  public static List<String> loadAll(",
        "      String dir,",
        "      int limit",
        "  ) throws IOException {",
        "    return List.of();",
        "  }",
        "  public void run() {}",
        "  Loader() {}",
        "}",
    ]
    .join("\n");
    // `  Loader() {}` without a modifier is not a Java symbol (TypeScript parity).
    assert_symbols(&java, "Loader.java", &[("Loader", 2, 12), ("loadAll", 4, 9), ("run", 10, 10)]);
}

#[test]
fn scripts_and_configs_skip_comment_lines_but_keep_declarations() {
    // Shell: `#` lines (shebang, comments) are never symbols; functions and make targets are.
    let sh = "#!/bin/bash\n# build everything\nfunction build() {\n  echo hi\n}\nclean() {\n  rm -rf out\n}\nall: build clean\nX := 1\n";
    assert_eq!(names(sh, "build.sh"), ["build", "clean", "all"]);
    let mk = "# comment\nCC := gcc\nall: build\nbuild:\n\t@echo ok\n";
    assert_eq!(names(mk, "Makefile"), ["all", "build"]);
    // JSON/YAML/TOML/INI: `#`/`;//` comment lines are skipped; keys are listed.
    assert_eq!(names("{\n  \"name\": \"x\",\n  # not a key\n  \"server\": {\n    \"port\": 8080\n  }\n}\n", "app.json"), ["name", "server"]);
    assert_eq!(names("# comment\nname: app\nserver:\n  port: 80\n", "app.yml"), ["name", "server"]);
    assert_eq!(names("; c\n[build]\ntarget = \"x\"\n", "app.ini"), ["build"]);
    // CSS selectors/rules at depth 0 only; `/* */` comments are immune.
    assert_eq!(names("/* .hidden { } */\n.card {\n  color: red;\n}\n@media (max-width: 600px) {\n  .card { }\n}\n", "a.css"), [".card", "@media (max-width: 600px)"]);
    // Ruby, Lua, Elixir, SQL, Protobuf, CMake.
    assert_eq!(names("# comment\nmodule App\n  class Worker\n    def run\n    end\n  end\nend\n", "app.rb"), ["App", "Worker", "run"]);
    assert_eq!(names("-- comment\nlocal function helper(x)\n  return x\nend\nfunction M.init()\nend\n", "app.lua"), ["helper", "init"]);
    assert_eq!(names("# c\ndefmodule Core do\n  defp step(x), do: x\nend\n", "core.ex"), ["Core", "step"]);
    assert_eq!(names("-- c\nCREATE OR REPLACE TABLE users (id INT);\nCREATE FUNCTION calc() RETURNS INT;\n", "schema.sql"), ["users", "calc"]);
    assert_eq!(names("message Req { string id = 1; }\nservice Api {\n  rpc Get(Req) returns (Req);\n}\n", "api.proto"), ["Req", "Api", "Get"]);
    assert_eq!(names("# c\nproject(firmware)\nadd_executable(app main.c)\nfunction(setup_flags)\nendfunction()\n", "CMakeLists.txt"), ["project", "add_executable", "function"]);
    // Unknown extensions keep the loose generic matcher.
    assert_eq!(names("some prose\nfunction shell_fn() {\n  echo hi\n}\n", "script.xyz"), ["shell_fn"]);
}

#[test]
fn outline_matches_typescript_reference_for_repo_read_view_ts() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../src/read-view.ts");
    let text = std::fs::read_to_string(&path).expect("src/read-view.ts ships with this repository");
    // The TypeScript `buildFileOutline` of itself: 36 symbols with these exact ranges.
    let expected = [
        ("LineRange", 8, 13),
        ("NormalizedRange", 10, 13),
        ("normalizeLineRanges", 16, 45),
        ("formatViewSize", 50, 54),
        ("stripLeadingBom", 57, 72),
        ("countTotalLines", 60, 72),
        ("sliceLinesBounded", 79, 152),
        ("formatLineRanges", 159, 249),
        ("push", 187, 204),
        ("LangFamily", 251, 251),
        ("LangInfo", 270, 274),
        ("detectLang", 289, 296),
        ("CStyleState", 300, 317),
        ("isIdentChar", 319, 319),
        ("scannerSpecialChars", 328, 340),
        ("leadingSpaces", 343, 347),
        ("firstCodeTable", 349, 353),
        ("canStartJsRegex", 371, 379),
        ("skipJsRegexLiteral", 381, 391),
        ("scanCStyleLine", 397, 625),
        ("scanPythonLine", 628, 656),
        ("tailAfterBalancedParen", 665, 705),
        ("matchCLine", 751, 804),
        ("isJsMethodTail", 806, 814),
        ("jsMethodShape", 821, 842),
        ("matchJsLine", 844, 875),
        ("matchJavaLine", 877, 891),
        ("OutlineOptions", 896, 905),
        ("OutlineHit", 907, 913),
        ("buildFileOutline", 919, 1183),
        ("SymbolReadOptions", 1185, 1189),
        ("SymbolCandidate", 1191, 1197),
        ("SymbolReadResult", 1199, 1206),
        ("escapeRegExp", 1208, 1210),
        ("extractSymbolCandidates", 1212, 1351),
        ("extractSymbolView", 1357, 1416),
    ];
    assert_symbols(&text, "src/read-view.ts", &expected);
    for name in ["extractSymbolView", "buildFileOutline", "scanCStyleLine", "matchJsLine", "push"] {
        let view = extract_symbol_view(&text, &path, name, true, None, 48 * 1024);
        assert!(view.found, "{name} not found: {}", view.text);
        assert!(view.end_line.unwrap() > view.start_line.unwrap(), "{name} should span lines");
    }
    let rows = outline_rows(&text, "src/read-view.ts");
    assert_eq!(rows.len(), 36, "outline rows must match the TypeScript reference count");
    assert!(
        rows[0].ends_with("export type LineRange = readonly [number, number];  [..13]"),
        "{}",
        rows[0]
    );
    assert!(rows.iter().all(|r| r.split('|').next().is_some_and(|tag| tag.split_once(':').is_some_and(|(ln, h)| {
        let n: usize = ln.parse().unwrap();
        line_hash(text.lines().nth(n - 1).unwrap()) == h
    }))), "every anchor hash must match its source line");
}

#[test]
fn minified_single_line_outline_returns_notice_not_noise() {
    let src = "x".repeat(1024 * 1024);
    let ViewResult { text, total_lines, truncated } = build_file_outline(&src, Path::new("min.js"), None, None, None, 48 * 1024);
    assert_eq!(total_lines, 1);
    assert!(truncated);
    assert_eq!(text, "[Line 1 is 1.0MB, exceeds 48.0KB limit. Use grep or inspect smaller slices.]");

    // Smaller giant lines still report the raw size and the requested budget, never a partial prefix.
    let src = "y".repeat(100 * 1024);
    let ViewResult { text, truncated, .. } = build_file_outline(&src, Path::new("bundle.min.css"), None, None, None, 50 * 1024);
    assert_eq!(text, "[Line 1 is 100.0KB, exceeds 50.0KB limit. Use grep or inspect smaller slices.]");
    assert!(truncated);

    // The window reader agrees with the TypeScript `sliceLinesBounded` notice for the same input.
    let win = slice_lines_bounded(&src, 1, 2000, true, 50 * 1024);
    assert_eq!(win.text, "[Line 1 is 100.0KB, exceeds 50.0KB limit. Use grep or inspect smaller slices.]");
    assert!(win.truncated);
    assert_eq!(win.total_lines, 1);

    // Tiny budgets stay bounded too.
    let ViewResult { text, truncated, .. } = build_file_outline(&src, Path::new("min.js"), None, None, Some("GBK · CRLF"), 256);
    assert_eq!(text, "[Line 1 is 100.0KB, exceeds 256B limit. Use grep or inspect smaller slices.]");
    assert!(truncated);

    // A multi-line minified bundle shows the fitting first line and stops before the wide one.
    let bundle = format!("{{\"a\":1}}\n{}\n", "z".repeat(60 * 1024));
    let ViewResult { text, truncated, .. } = build_file_outline(&bundle, Path::new("data.txt"), None, None, None, 48 * 1024);
    let head = "{\"a\":1}";
    assert_eq!(
        text,
        format!("1:{}|{head}\n[outline: no symbols in 2 lines; showing L1..1. Use ranges or offset/limit.]", line_hash(head))
    );
    assert!(truncated);
}

#[test]
fn wide_line_mid_window_reports_that_line_and_keeps_earlier_lines() {
    // Line 1 fits; line 2 cannot, so a window starting there reports line 2 instead of a partial prefix.
    let src = format!("head\n{}\ntail\n", "z".repeat(60 * 1024));
    let win = slice_lines_bounded(&src, 2, 2000, false, 48 * 1024);
    assert_eq!(win.text, "[Line 2 is 60.0KB, exceeds 48.0KB limit. Use grep or inspect smaller slices.]");
    assert!(win.truncated);
    assert_eq!(win.total_lines, 3);
    // From line 1 the fitting first line is emitted whole and the footer points at line 2.
    let win = slice_lines_bounded(&src, 1, 2000, true, 48 * 1024);
    assert_eq!(win.text, format!("1:{}|head\n\n[Showing lines 1-1 of 3. Use offset=2 or ranges=[[a,b],...] to continue.]", line_hash("head")));
    assert!(win.truncated);
    // A long-but-fitting line is still emitted whole (the trailing newline is not part of the view).
    let fitting = format!("{}\nshort\n", "w".repeat(40 * 1024));
    let win = slice_lines_bounded(&fitting, 1, 2000, false, 48 * 1024);
    assert_eq!(win.text, fitting.trim_end_matches('\n'));
    assert!(!win.truncated);
}

#[test]
fn no_symbol_files_preview_first_lines_within_budget() {
    let small = "hello world\nsecond line\nthird";
    let ViewResult { text, truncated, .. } = build_file_outline(small, Path::new("notes.txt"), None, None, None, 48 * 1024);
    assert_eq!(text, format!("1:{}|hello world\n2:{}|second line\n3:{}|third", line_hash("hello world"), line_hash("second line"), line_hash("third")));
    assert!(!truncated);

    let many: Vec<String> = (1..=30).map(|i| format!("row {i}")).collect();
    let ViewResult { text, truncated, .. } =
        build_file_outline(&many.join("\n"), Path::new("notes.txt"), None, None, Some("GBK · CRLF"), 48 * 1024);
    let rows: Vec<String> = many[..10].iter().enumerate().map(|(i, r)| format!("{}:{}|{r}", i + 1, line_hash(r))).collect();
    let expected = format!(
        "{}\n[outline: no symbols in 30 lines · GBK · CRLF; showing L1..10. Use ranges or offset/limit.]",
        rows.join("\n")
    );
    assert_eq!(text, expected);
    assert!(truncated);

    // Long prose lines are clipped to the outline display width instead of flooding the budget.
    let long_row = format!("{}{}", "p".repeat(300), " end");
    let ViewResult { text, truncated, .. } =
        build_file_outline(&format!("{long_row}\nnext\n"), Path::new("notes.txt"), None, None, None, 48 * 1024);
    let rows: Vec<&str> = text.lines().collect();
    assert_eq!(rows.len(), 2);
    assert!(rows[0].ends_with('…') && rows[0].chars().count() <= 140 + 8, "{}", rows[0]);
    assert_eq!(rows[1], format!("2:{}|next", line_hash("next")));
    assert!(!truncated);

    // A very small budget clips the sample and reports it.
    let ViewResult { text, truncated, .. } = build_file_outline(&many.join("\n"), Path::new("notes.txt"), None, None, None, 600);
    assert!(text.len() <= 600, "{}", text.len());
    assert!(truncated);
    assert!(text.contains("showing L1.."), "{}", text);
}

#[test]
fn outline_pagination_and_budget_invariants_hold() {
    let mut lines: Vec<String> = Vec::new();
    for i in 0..300 {
        lines.push(format!("int fn_{i}(void) {{"));
        lines.push(format!("  return {i};"));
        lines.push("}".to_string());
    }
    let src = lines.join("\n");
    let all = extract_all_symbols(&src, Path::new("huge.c")).1;
    assert_eq!(all.len(), 300);
    assert_eq!((all[0].name.as_str(), all[0].start_line, all[0].end_line), ("fn_0", 1, 3));

    let page1 = build_file_outline(&src, Path::new("huge.c"), None, Some(10), None, 48 * 1024);
    assert!(page1.text.contains("fn_0(") && page1.text.contains("fn_9(") && !page1.text.contains("fn_10("));
    assert!(page1.text.contains("pass offset=29"));
    assert!(page1.truncated);
    let page2 = build_file_outline(&src, Path::new("huge.c"), Some(895), Some(10), None, 48 * 1024);
    assert!(page2.text.contains("fn_298(") && page2.text.contains("fn_299("));
    assert!(page2.text.contains(" from L895"));

    let tight = build_file_outline(&src, Path::new("huge.c"), None, None, None, 1024);
    assert!(tight.text.len() <= 1024, "{}", tight.text.len());
    assert!(tight.truncated);
}

#[test]
fn regex_literal_scan_budget_keeps_unclosed_slash_lines_linear() {
    // Every `/` may open a character class that never closes; without the per-line budget each attempt
    // rescans to end of line (O(n²) for a 256 KiB line).
    let src = format!("{}\nfunction after() {{}}\n", "/[/[".repeat(64 * 1024));
    let start = Instant::now();
    let (_, syms) = extract_all_symbols(&src, Path::new("re.js"));
    let elapsed = start.elapsed();
    assert_eq!(syms.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["after"], "state after the line must stay intact");
    assert!(elapsed < Duration::from_millis(100), "256 KiB `/[/[/` line took {elapsed:?}");

    // Closed literals, nested classes, and escapes still scan exactly as before the budget existed.
    let src = "function a() { return /[\\[\\]]/g; }\nfunction b() { return /a\\/b[{}]/; }\nfunction c() { return /[/;/; }\nfunction afterRegexes() {\n  return a() && b() && c();\n}\n";
    assert_eq!(names(src, "re.ts"), ["a", "b", "c", "afterRegexes"]);
}

#[test]
fn imbalanced_symbol_files_stay_linear() {
    // Declarations without a body brace or `;` accumulate as pending; such lines can transition nothing.
    let pending: Vec<String> = (0..50_000).map(|i| format!("typedef struct foo_{i}")).collect();
    let start = Instant::now();
    let syms = extract_all_symbols(&pending.join("\n"), Path::new("pending.h")).1;
    let pending_elapsed = start.elapsed();
    assert_eq!(syms.len(), 50_000);
    assert!(syms.iter().all(|s| s.name == format!("foo_{}", s.start_line - 1) && s.end_line == s.start_line));
    assert!(pending_elapsed < Duration::from_secs(2), "50k pending declarations took {pending_elapsed:?}");

    // Bodies that never close raise the depth on every line, so only pending entries (none) need a look.
    let opened: Vec<String> = (0..50_000).map(|i| format!("int bar_{i}(void) {{")).collect();
    let start = Instant::now();
    let syms = extract_all_symbols(&opened.join("\n"), Path::new("opened.c")).1;
    let opened_elapsed = start.elapsed();
    assert_eq!(syms.len(), 50_000);
    assert!(syms.iter().all(|s| s.end_line == s.start_line), "no block ever closes");
    assert!(opened_elapsed < Duration::from_secs(2), "50k unclosed bodies took {opened_elapsed:?}");

    // Bulk transitions stay exact: one `{` opens every pending entry and one `}` closes them all.
    let mut src = (0..2_000).map(|i| format!("typedef struct foo_{i}")).collect::<Vec<_>>();
    src.push("{".to_string());
    src.push("}".to_string());
    let syms = extract_all_symbols(&src.join("\n"), Path::new("bulk.h")).1;
    assert_eq!(syms.len(), 2_000);
    assert!(syms.iter().all(|s| s.start_line <= 2_000 && s.end_line == 2_002));
}

#[test]
fn open_brace_bookkeeping_matches_reference_transitions() {
    // Pending and opened entries interleave: `inner` (pending at depth 1) outlives `outer`, opens once the
    // depth exceeds its target, and closes before `z`. Ranges match the TypeScript reference.
    let src = "typedef struct outer\n{\ntypedef struct inner\n}\ntypedef int z\n{\n{\n}\n}\n";
    assert_symbols(src, "t.c", &[("outer", 1, 4), ("inner", 3, 8), ("", 5, 9)]);
    // A `;` on the next declaration line cancels a pending prototype; the block after absorbs the next one.
    let src = "int a(void);\nint b(void);\n\nint c(void) {\n}\n";
    assert_symbols(src, "t.h", &[("a", 1, 1), ("b", 2, 5), ("c", 4, 5)]);
}

#[test]
fn macro_continuation_tolerates_trailing_whitespace() {
    // `#define ... \` followed by spaces or a tab still continues (TypeScript trims the line end first).
    let src = "#define FOO 1 \\ \nint fake_space(void) {\n}\n#define BAR 2 \\	\nint fake_tab(void) {}\n#define BAZ 3\nint real_after(void) {}\n";
    assert_eq!(names(src, "m.c"), ["FOO", "BAR", "BAZ", "real_after"]);
    assert!(extract_symbol_view(src, Path::new("m.c"), "real_after", false, None, 48 * 1024).found);
}

#[test]
fn preprocessor_guards_require_whole_directive_words() {
    let src = "#ifx REV\nint a(void) {\n}\n#endif\n#ifdef2 Y\nint b(void) {\n}\n#endifx\n# ifdef REV_2\nint c(void);\n# endif\n";
    let view = extract_symbol_view(src, Path::new("g.h"), "a", false, None, 48 * 1024);
    assert!(view.found);
    assert!(view.candidates[0].guards.is_empty(), "#ifx must not open a guard: {:?}", view.candidates[0].guards);
    let view = extract_symbol_view(src, Path::new("g.h"), "b", false, None, 48 * 1024);
    assert!(view.candidates[0].guards.is_empty(), "#ifdef2 must not open a guard: {:?}", view.candidates[0].guards);
    let view = extract_symbol_view(src, Path::new("g.h"), "c", false, None, 48 * 1024);
    assert_eq!(view.candidates[0].guards, ["L9: # ifdef REV_2"], "`# ifdef` with a space is a real guard");
    // `.cmake` files use the CMake family (comments skipped, commands listed) like the TypeScript reference.
    assert_eq!(names("# comment\nproject(firmware)\nadd_executable(app main.c)\n", "C.cmake"), ["project", "add_executable"]);
}

#[test]
fn identifier_names_use_the_unicode_identifier_classes() {
    // NFD combining marks stay inside the name (ID_Continue), exactly as the declaration regex matched it.
    assert_eq!(names("const e\u{301}x = (a) => a;\n", "n.ts"), ["e\u{301}x"]);
    assert_eq!(names("class Caf\u{301}\u{e9} {\n  m\u{e9}\u{301}thode() {}\n}\n", "m.ts"), ["Caf\u{301}\u{e9}", "m\u{e9}\u{301}thode"]);
    // Private methods are addressed without `#`.
    assert_eq!(names("class C {\n  #priv() {}\n}\n", "p.ts"), ["C", "priv"]);
    // Rust items may carry Unicode identifiers.
    let rs = "fn \u{6570}\u{636e}() {}\nstruct \u{7ed3}\u{6784};\nimpl \u{7279}\u{5f81} for \u{7ed3}\u{6784} {}\n";
    assert_eq!(names(rs, "u.rs"), ["\u{6570}\u{636e}", "\u{7ed3}\u{6784}", "\u{7ed3}\u{6784}"]);
    assert!(extract_symbol_view(rs, Path::new("u.rs"), "\u{6570}\u{636e}", false, None, 48 * 1024).found);
}

#[test]
fn line_length_limits_count_utf16_units_not_bytes() {
    // 130 CJK characters are ~390 bytes but 130 UTF-16 units: the declaration is not skipped and the
    // display keeps 139 units plus an ellipsis instead of ~45 CJK characters.
    let comment = "\u{4e2d}".repeat(130);
    let src = format!("int motor(void) {{ // {comment}\n}}\n");
    let syms = extract_all_symbols(&src, Path::new("c.c")).1;
    assert_eq!(syms.len(), 1, "under 400 units must not be skipped");
    assert_eq!(syms[0].name, "motor");
    assert_eq!(syms[0].end_line, 2);
    let signature = &syms[0].signature;
    assert!(signature.ends_with('…') && signature.chars().count() == 140, "{} chars", signature.chars().count());
    assert!(signature.starts_with("int motor(void) { // "));
    // A CJK declaration name is still addressed exactly (the C matchers stay ASCII, like the TypeScript reference).
    assert!(names("int \u{7535}\u{673a}(void) {\n}\n", "c.c").is_empty());

    // Over 400 UTF-16 units the line is skipped in both engines.
    let long = format!("int skipped(void) {{ // {}\n}}\n", "\u{4e2d}".repeat(400));
    assert!(extract_all_symbols(&long, Path::new("c.c")).1.is_empty());
}
