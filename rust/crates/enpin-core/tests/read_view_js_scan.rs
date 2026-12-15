//! Independent regressions for JS/TS symbol scanning in `read_view`: regex literals and
//! template literals must not corrupt brace/comment state, so symbols declared after them
//! stay visible (`extract_all_symbols` / `build_file_outline` / `extract_symbol_view`).

use enpin_core::read_view::{build_file_outline, extract_all_symbols, extract_symbol_view};
use std::path::{Path, PathBuf};

/// Absolute path to this repository's Node scanner source; used as a real-world fixture.
fn repo_read_view_ts() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../src/read-view.ts")
}

fn found_names(text: &str, file: &Path) -> Vec<String> {
    extract_all_symbols(text, file)
        .1
        .into_iter()
        .map(|s| s.name)
        .collect()
}

fn assert_all_found(text: &str, file: &Path, expected: &[&str]) {
    let found = found_names(text, file);
    for name in expected {
        assert!(found.iter().any(|n| n == name), "symbol {name} not found; got {:?}", found);
    }
}

/// The reported defect: scanning `src/read-view.ts` itself. The Node reference outline finds
/// 32 symbols including local arrows and a multiline type alias.
/// Before the fix the outline stalled at 15 symbols and `extractSymbolView` was not found.
#[test]
fn outline_of_repo_read_view_ts_finds_symbols_after_regex_consts() {
    let path = repo_read_view_ts();
    let text = std::fs::read_to_string(&path).expect("src/read-view.ts ships with this repository");

    let view = extract_symbol_view(&text, &path, "extractSymbolView", true, None, 48 * 1024);
    assert!(view.found, "extractSymbolView not found: {}", view.text);
    let (start, end) = (view.start_line.unwrap(), view.end_line.unwrap());
    assert!(end > start, "extractSymbolView body should span lines {start}..{end}");

    let (total, symbols) = extract_all_symbols(&text, &path);
    assert!(total > 1200, "src/read-view.ts line count drifted: {total}");
    assert!(
        symbols.len() >= 32,
        "expected >= 32 symbols, got {}: {:?}",
        symbols.len(),
        found_names(&text, &path)
    );
    for name in [
        "stripLeadingBom",
        "push",
        "LangFamily",
        "isIdentChar",
        "extractSymbolCandidates",
        "buildFileOutline",
        "matchCLine",
        "matchJsLine",
        "scanCStyleLine",
    ] {
        assert!(symbols.iter().any(|s| s.name == name), "symbol {name} missing");
    }
}

#[test]
fn js_arrow_and_type_declarations_exclude_ordinary_expressions() {
    let src = r#"type Result<T> = T | null;
const convert = async (value: string): Promise<number> => {
  const double = n => n * 2;
  return double(Number(value));
};
const label = "(value) => value";
const values = items.map(value => value);
const compare = (x) >= y;
const fake = /type Foo =/;
"#;
    assert_eq!(found_names(src, Path::new("sample.ts")), ["Result", "convert", "double"]);
}

/// Distilled from `src/read-view.ts`: `const X = /regex/` lines whose patterns contain
/// unbalanced `{`, quote characters, and `\/`-escaped slashes. Braces/quotes inside the
/// pattern must not leak into brace depth or open phantom strings.
#[test]
fn regex_literal_braces_quotes_and_slashes_do_not_drift_state() {
    let src = r#"const C_RE = /^(?:typedef\s+|(?:static)\b[^;]{1,120}(?:\{|const\b|$)|\{)/;
const CSS_RE = /^(?:@\b|[.#A-Za-z_*:\[][^{;]{0,100}\{\s*$)/;
const CONF_RE = /^(?:\[[^\]\n]{1,120}\]|"[^"\n]{1,100}"\s*:)/;
const URL_RE = /^https?:\/\//;
function matchCLine(body) {
  return 1;
}
function matchJsLine(body) {
  return 2;
}
"#;
    assert_all_found(src, Path::new("regex_consts.ts"), &["matchCLine", "matchJsLine"]);
}

/// `return`/`=`-preceded regex literals are skipped; the identifier-preceded `/` in real
/// division expressions is not. Both directions are needed so braces inside patterns
/// (`[{]`) never accumulate.
#[test]
fn regex_after_keywords_and_operators_but_not_division() {
    let src = r#"function classify(s) {
  return /[{]/.test(s);
}
const other = /[{]/g;
function ratio(a, b) {
  return a / b / c;
}
const parts = line.split("/");
const scale = width / 2;
function afterMix() {
  return classify("x") + ratio(parts.length, scale);
}
"#;
    assert_all_found(src, Path::new("mix.ts"), &["classify", "ratio", "afterMix"]);
}

/// Template literals isolate comment markers and unbalanced braces; an unclosed `/*`
/// inside a template must not swallow the rest of the file as a block comment.
#[test]
fn template_literals_isolate_comment_markers_and_braces() {
    let src = r#"const tpl = `has /* unclosed marker and {{ braces`;
const quotes = `text "quoted" and 'apostrophe' // slashes`;
function afterTemplates() {
  return tpl.length + quotes.length;
}
"#;
    assert_all_found(src, Path::new("tpl.ts"), &["afterTemplates"]);
}

/// Multi-line template literals keep the scanner in string state across lines, so brace
/// characters inside the template body never count.
#[test]
fn multiline_template_literals_span_lines() {
    let src = r#"const banner = `line one {
line two {
end`;
function afterBanner() {
  return banner.trim();
}
"#;
    assert_all_found(src, Path::new("ml.tpl.ts"), &["afterBanner"]);
}

/// `${...}` interpolations are scanned as code and nest: objects, ternaries with string
/// literals, callbacks, inner template literals, and regexes inside the interpolation.
#[test]
fn template_interpolation_nests_expressions() {
    let src = r#"const label = `count: ${count} of ${total}`;
const nested = `a${`b${inner}d`}e`;
const interp = `x${cond ? "yes" : 'no'}y`;
const deep = `v${list.map((i) => `${i}`).join("/")}w`;
const obj = `k${ {a: 1}.a }z`;
function afterInterpolation() {
  return label + nested + interp + deep + obj;
}
"#;
    assert_all_found(src, Path::new("interp.ts"), &["afterInterpolation"]);
}

/// Backslash escapes stay literal: `\`` does not close a template, `\${` does not open an
/// interpolation, and `\\`/`\/`/`[{{]` inside regex bodies are consumed by the regex skip.
#[test]
fn template_and_regex_escapes_stay_literal() {
    let src = r#"const esc = `before \` after`;
const dollar = `cost \${5} flat`;
const re = /a\\b\/c[{{]/g;
function afterEscapes() {
  return esc + dollar + re.source;
}
"#;
    assert_all_found(src, Path::new("esc.ts"), &["afterEscapes"]);
}

/// The outline output itself must list symbols declared after regex/template lines (and
/// not fall back to the first-10-lines sample when state drifts).
#[test]
fn outline_lists_symbols_after_regex_and_template_lines() {
    let filler: String = (1..=10).map(|i| format!("// filler line {i}\n")).collect();
    let src = format!(
        "{filler}const RE = /[{{]/g;\nconst msg = `tpl {{{{ text`;\nfunction visible() {{\n  return RE.test(msg);\n}}\n"
    );
    let view = build_file_outline(&src, Path::new("outline.ts"), None, None, None, 48 * 1024);
    assert!(
        view.text.contains("function visible"),
        "outline missed symbol: {}",
        view.text
    );
}
