// Pure, zero-dependency token-efficient file views for `read`:
// - Multi-range slicing (`ranges: [[start, end], ...]`) in one read pass with optional Hashline tags.
// - Structural outline extraction (`outline: true`) emitting `<line>:<2-hex>| <declaration>` so agents
//   can navigate large GBK/UTF-8 files in ~1-2% of full-file tokens and jump directly to ranges or Hashline edits.
import * as path from "node:path";
import { SourceLines, lineHash } from "./edit/hashline";

export type LineRange = readonly [number, number];

export interface NormalizedRange {
  readonly start: number; // 1-based inclusive
  readonly end: number;   // 1-based inclusive
}

/** Validate, clamp to [1..totalLines], sort, and merge overlapping or adjacent 1-based inclusive ranges. */
export function normalizeLineRanges(ranges: readonly LineRange[], totalLines: number): NormalizedRange[] {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw new Error("ranges must be a non-empty array of [startLine, endLine] pairs.");
  }
  const parsed: { start: number; end: number }[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const item = ranges[i];
    if (!Array.isArray(item) || item.length !== 2) {
      throw new Error(`ranges[${i}] must be a [startLine, endLine] pair.`);
    }
    const rawStart = Math.floor(Number(item[0]));
    const rawEnd = Math.floor(Number(item[1]));
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawStart < 1 || rawEnd < rawStart) {
      throw new Error(`ranges[${i}] [${item[0]}, ${item[1]}] is invalid (require 1 <= start <= end).`);
    }
    if (totalLines === 0 || rawStart > totalLines) continue;
    parsed.push({ start: rawStart, end: Math.min(rawEnd, totalLines) });
  }
  parsed.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const r of parsed) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

const DEFAULT_MAX_VIEW_BYTES = 48 * 1024;
const NOTICE_RESERVE_BYTES = 192;

function formatViewSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Strip a single leading UTF-8 BOM (U+FEFF) so line 1 hashes and outline matchers align with loadSnapshot(). */
const stripLeadingBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Count total 1-based lines matching indexLines(text).length without allocating any LineSpan objects. */
function countTotalLines(clean: string): number {
  const len = clean.length;
  if (len === 0) return 0;
  let lines = 1;
  let pos = 0;
  while (pos < len) {
    const nl = clean.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
    if (pos < len) lines++;
  }
  return lines;
}

/**
 * Bounded 1-based line window reader shared by MCP `enpin_read`.
 * Enforces a hard byte ceiling on EVERY line including line 1 (matching Pi's `firstLineExceedsLimit` contract)
 * so a minified 1 MiB single-line file never blows up context budgets.
 */
export function sliceLinesBounded(
  text: string,
  offset = 1,
  limit = 2000,
  hashlines = false,
  maxBytes = DEFAULT_MAX_VIEW_BYTES,
): { text: string; totalLines: number; emittedLines: number; truncated: boolean; firstLineExceedsLimit: boolean } {
  const startLine = Math.max(1, Math.floor(offset));
  const maxLines = Math.max(1, Math.floor(limit));
  const budget = Math.max(256, maxBytes - NOTICE_RESERVE_BYTES);
  const clean = stripLeadingBom(text);
  const totalLines = countTotalLines(clean);
  if (totalLines === 0) {
    return { text: "", totalLines: 0, emittedLines: 0, truncated: false, firstLineExceedsLimit: false };
  }
  if (startLine > totalLines) {
    return {
      text: `[Line ${startLine} exceeds end of file (${totalLines} lines).]`,
      totalLines,
      emittedLines: 0,
      truncated: false,
      firstLineExceedsLimit: false,
    };
  }

  const endLine = Math.min(totalLines, startLine + maxLines - 1);
  const out: string[] = [];
  let bytes = 0;
  let truncatedByBytes = false;
  let firstLineExceedsLimit = false;
  let pos = 0;
  let ln = 1;
  const len = clean.length;

  while (pos < len && ln <= endLine) {
    const nl = clean.indexOf("\n", pos);
    const bodyEnd = nl === -1 ? len : nl > pos && clean.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const nextPos = nl === -1 ? len : nl + 1;

    if (ln >= startLine) {
      const body = clean.slice(pos, bodyEnd);
      const formatted = hashlines ? `${ln}:${lineHash(body)}|${body}` : body;
      const lineBytes = Buffer.byteLength(formatted, "utf8");
      const needed = lineBytes + (out.length ? 1 : 0);
      if (bytes + needed > budget) {
        truncatedByBytes = true;
        if (out.length === 0) {
          firstLineExceedsLimit = true;
          const rawLineBytes = Buffer.byteLength(body, "utf8");
          return {
            text: `[Line ${ln} is ${formatViewSize(rawLineBytes)}, exceeds ${formatViewSize(maxBytes)} limit. Use grep or inspect smaller slices.]`,
            totalLines,
            emittedLines: 0,
            truncated: true,
            firstLineExceedsLimit: true,
          };
        }
        break;
      }
      out.push(formatted);
      bytes += needed;
    }
    pos = nextPos;
    ln++;
  }

  let body = out.join("\n");
  const shownEnd = startLine + out.length - 1;
  const truncated = truncatedByBytes || shownEnd < totalLines;
  if (truncated) {
    body += `\n\n[Showing lines ${startLine}-${shownEnd} of ${totalLines}. Use offset=${shownEnd + 1} or ranges=[[a,b],...] to continue.]`;
  }
  return { text: body, totalLines, emittedLines: out.length, truncated, firstLineExceedsLimit };
}

/**
 * Extract multiple disjoint line ranges from decoded `text` in a single zero-span-allocation linear pass
 * that stops immediately after the last requested line (O(maxEnd) extraction, O(1) extra memory).
 * Enforces a hard byte ceiling on EVERY line including line 1 so single giant lines cannot bypass budgets.
 */
export function formatLineRanges(
  text: string,
  ranges: readonly LineRange[],
  hashlines = false,
  maxBytes = DEFAULT_MAX_VIEW_BYTES,
): { text: string; totalLines: number; emittedLines: number; truncated: boolean; firstLineExceedsLimit?: boolean } {
  const clean = stripLeadingBom(text);
  const totalLines = countTotalLines(clean);
  const merged = normalizeLineRanges(ranges, totalLines);
  if (totalLines === 0) {
    return { text: "(empty file)", totalLines: 0, emittedLines: 0, truncated: false };
  }
  if (merged.length === 0) {
    return {
      text: `[All requested ranges are beyond end of file (${totalLines} lines).]`,
      totalLines,
      emittedLines: 0,
      truncated: false,
    };
  }

  const budget = Math.max(256, maxBytes - NOTICE_RESERVE_BYTES);
  const out: string[] = [];
  let bytes = 0;
  let emittedLines = 0;
  let truncated = false;
  let firstLineExceedsLimit = false;

  const push = (line: string, lineNumber?: number): boolean => {
    const lineBytes = Buffer.byteLength(line, "utf8");
    const b = lineBytes + (out.length ? 1 : 0);
    if (bytes + b > budget) {
      truncated = true;
      if (emittedLines === 0 && lineNumber !== undefined) {
        firstLineExceedsLimit = true;
        out.length = 0;
        out.push(
          `[Line ${lineNumber} is ${formatViewSize(lineBytes)}, exceeds ${formatViewSize(maxBytes)} limit. Use grep or narrow slices.]`,
        );
      }
      return false;
    }
    out.push(line);
    bytes += b;
    return true;
  };

  const len = clean.length;
  const maxWanted = merged[merged.length - 1].end;
  let ri = 0;
  let headerEmitted = false;
  let pos = 0;
  let ln = 1;

  while (pos < len && ln <= maxWanted && ri < merged.length && !truncated) {
    const nl = clean.indexOf("\n", pos);
    const bodyEnd = nl === -1 ? len : nl > pos && clean.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const nextPos = nl === -1 ? len : nl + 1;

    const r = merged[ri];
    if (ln >= r.start && ln <= r.end) {
      if (!headerEmitted) {
        headerEmitted = true;
        if (merged.length > 1 || r.start > 1 || r.end < totalLines) {
          if (!push(`--- L${r.start}..${r.end} (of ${totalLines}) ---`)) break;
        }
      }
      const body = clean.slice(pos, bodyEnd);
      const formatted = hashlines ? `${ln}:${lineHash(body)}|${body}` : body;
      if (!push(formatted, ln)) break;
      emittedLines++;
      if (ln === r.end) {
        ri++;
        headerEmitted = false;
      }
    }
    pos = nextPos;
    ln++;
  }

  if (truncated && !firstLineExceedsLimit) {
    out.push(`\n[Output truncated at ${Math.round(maxBytes / 1024)}KB. Narrow ranges to see remaining lines.]`);
  }
  return {
    text: out.join("\n"),
    totalLines,
    emittedLines,
    truncated,
    ...(firstLineExceedsLimit ? { firstLineExceedsLimit: true } : {}),
  };
}

type LangFamily =
  | "c"
  | "js"
  | "py"
  | "java"
  | "go"
  | "rust"
  | "md"
  | "shell"
  | "cmake"
  | "ruby"
  | "lua"
  | "elixir"
  | "sql"
  | "schema"
  | "css"
  | "config"
  | "generic";

interface LangInfo {
  readonly family: LangFamily;
  readonly isHeader: boolean;
  readonly isMarkupScript: boolean;
}

const EXT_LANG: Record<string, LangFamily> = {
  ".cmake": "cmake", ".h": "c", ".hpp": "c", ".hh": "c", ".hxx": "c", ".c": "c", ".cpp": "c", ".cc": "c", ".cxx": "c", ".ino": "c", ".s": "c", ".asm": "c",
  ".vue": "js", ".svelte": "js", ".ts": "js", ".tsx": "js", ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js", ".mts": "js", ".cts": "js",
  ".py": "py", ".pyi": "py", ".go": "go", ".rs": "rust", ".rb": "ruby", ".rake": "ruby", ".lua": "lua", ".ex": "elixir", ".exs": "elixir", ".sql": "sql",
  ".java": "java", ".cs": "java", ".kt": "java", ".kts": "java", ".scala": "java", ".swift": "java", ".php": "java", ".dart": "java",
  ".md": "md", ".mdx": "md", ".markdown": "md", ".rst": "md",
  ".sh": "shell", ".bash": "shell", ".zsh": "shell", ".ps1": "shell", ".psm1": "shell", ".bat": "shell", ".cmd": "shell", ".mk": "shell",
  ".proto": "schema", ".graphql": "schema", ".gql": "schema",
  ".css": "css", ".scss": "css", ".sass": "css", ".less": "css",
  ".json": "config", ".jsonc": "config", ".yaml": "config", ".yml": "config", ".toml": "config", ".ini": "config", ".cfg": "config", ".conf": "config", ".properties": "config",
};
const C_HEADERS = new Set([".h", ".hpp", ".hh", ".hxx"]);

function detectLang(filePath: string): LangInfo {
  const base = path.basename(filePath).toLowerCase();
  if (base === "cmakelists.txt") return { family: "cmake", isHeader: false, isMarkupScript: false };
  if (base === "makefile" || base === "gnumakefile") return { family: "shell", isHeader: false, isMarkupScript: false };
  const ext = path.extname(base);
  const family = EXT_LANG[ext] ?? "generic";
  return { family, isHeader: C_HEADERS.has(ext) || base.endsWith(".d.ts"), isMarkupScript: ext === ".vue" || ext === ".svelte" };
}

const C_STYLE_COMMENT_LANGS = new Set<LangFamily>(["c", "js", "java", "go", "rust", "schema", "css"]);

interface CStyleState {
  commentDepth: number;
  braceDepth: number;
  /** Closing delimiter of an active multi-line template/raw/triple-quoted/verbatim string, or null when in code. */
  multilineClose: string | null;
  /** True when the active multi-line string interprets backslash escapes (JS template literals, Java text blocks). */
  multilineEscape: boolean;
  /** True when the active multi-line string escapes double quotes via `""` (C# verbatim @"..." strings). */
  multilineDoubleQuoteEscape: boolean;
  /** True while scanning continuation lines of a C/C++ backslash-continued preprocessor directive (`#define ... \`). */
  inMacroContinuation: boolean;
  /** Brace depths where JS `${...}` template interpolations opened, so matching `}` resumes the template. */
  templateBraces: number[];
  /** Active C++ `class`/`struct`/`namespace` brace depths (1-based depth inside the opening `{`). */
  typeScopeDepths: number[];
  /** True after a C++ `class`/`struct`/`namespace` header awaiting its opening `{` (supports Allman style). */
  pendingTypeScope: boolean;
}

const isIdentChar = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;

/**
 * Code units that can change `scanCStyleLine` state for a language family. Every other unit (identifier
 * characters, whitespace, non-ASCII text) only feeds `hasCode`/`prevNonSpace`, so the scanner's inner loop
 * consults one table instead of a chain of comparisons for it.
 */
const SCANNER_SPECIAL = new Map<LangFamily, Uint8Array>();
function scannerSpecialChars(lang: LangFamily): Uint8Array {
  let table = SCANNER_SPECIAL.get(lang);
  if (!table) {
    table = new Uint8Array(128);
    // " ' / ; ` { }
    for (const c of [34, 39, 47, 59, 96, 123, 125]) table[c] = 1;
    if (lang === "rust") table[114] = 1; // r"…" raw strings
    if (lang === "c") table[82] = 1; // R"…" raw strings
    if (lang === "java") table[64] = 1; // @"…" verbatim strings
    SCANNER_SPECIAL.set(lang, table);
  }
  return table;
}

/** Leading-space count of `body` (tabs are not spaces for the `^ {0,4}` style anchors). */
function leadingSpaces(body: string): number {
  let lead = 0;
  while (lead < body.length && body.charCodeAt(lead) === 32) lead++;
  return lead;
}

const firstCodeTable = (codes: readonly number[]): Uint8Array => {
  const table = new Uint8Array(128);
  for (const c of codes) table[c] = 1;
  return table;
};
// First code unit each `^ {0,4}…` declaration regex can continue with after its optional modifiers.
// e(xport) d(eclare) a(bstract|sync) f(unction) c(lass|onst) i(nterface) t(ype) (n)amespace (e)num
const JS_DECL_FIRST = firstCodeTable([101, 100, 97, 102, 99, 105, 116, 110]);
const JS_ARROW_FIRST = firstCodeTable([101, 99]); // export / const
// (t)emplate (v)irtual (s)tatic (i)nline (e)xplicit (c)lass|onst (n)amespace
const C_TYPE_SCOPE_FIRST = firstCodeTable([116, 118, 115, 105, 101, 99, 110]);
// ASCII units that can never appear before the `(` of a `JS_METHOD_START_RE` match: identifier characters,
// modifiers, `*`, `#`, `<…>` and whitespace are everything the regex admits there. Non-ASCII is always kept.
const JS_METHOD_FORBIDDEN = new Uint8Array(128);
for (let c = 33; c < 127; c++) {
  if (!(isIdentChar(c) || c === 35 || c === 42 || c === 60)) JS_METHOD_FORBIDDEN[c] = 1;
}

const JS_REGEX_PRECEDERS = new Set([0, 40, 91, 123, 44, 59, 58, 61, 33, 38, 124, 63, 126, 94, 43, 45, 42, 37, 60, 62]);
const JS_REGEX_KEYWORDS = new Set(["return", "case", "throw", "typeof", "void", "delete", "in", "of", "await", "yield", "else"]);
const C_TYPE_SCOPE_RE = /^(?:template\s*<[^>]{1,120}>\s*)?(?:(?:virtual|static|inline|explicit|const|export)\s+)*(?:class|struct|namespace)\b/;

function canStartJsRegex(body: string, slashIdx: number, prevNonSpace: number, prevNonSpaceIdx: number): boolean {
  if (JS_REGEX_PRECEDERS.has(prevNonSpace)) return true;
  if (prevNonSpaceIdx >= 0 && isIdentChar(prevNonSpace)) {
    let start = prevNonSpaceIdx;
    while (start > 0 && isIdentChar(body.charCodeAt(start - 1))) start--;
    return JS_REGEX_KEYWORDS.has(body.slice(start, prevNonSpaceIdx + 1));
  }
  return slashIdx === 0;
}

function skipJsRegexLiteral(body: string, startSlash: number): number {
  let inClass = false;
  for (let i = startSlash + 1; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c === 92) { i++; continue; } // escaped char
    if (c === 91) { inClass = true; continue; } // [
    if (c === 93) { inClass = false; continue; } // ]
    if (c === 47 && !inClass) return i; // closing /
  }
  return startSlash; // unclosed: not a regex literal
}

/**
 * Advance block-comment, multi-line string (JS templates, Go/Rust/C++ raw strings, Java text blocks),
 * and brace/type-scope state across one source line in O(line) time.
 */
function scanCStyleLine(
  body: string,
  trimmed: string,
  state: CStyleState,
  lang: LangFamily,
): { startedInBlock: boolean; hasCode: boolean; braceBefore: number; inTypeScope: boolean } {
  const startedInBlock = state.commentDepth > 0 || state.multilineClose !== null || state.inMacroContinuation;
  const braceBefore = state.braceDepth;
  const inTypeScope =
    state.typeScopeDepths.length > 0 && state.typeScopeDepths[state.typeScopeDepths.length - 1] === braceBefore;
  const nestedComments = lang === "rust";
  const skipSingleQuotes = lang !== "rust";
  let hasCode = false;
  let prevNonSpace = 0;
  let prevNonSpaceIdx = -1;
  const len = body.length;
  // Each regex-literal attempt is charged the code units it examined; once the budget is spent no further
  // attempts start on this line, so a line of unclosed `/[/[/...` scans in O(line) instead of O(line²).
  let regexScanBudget = 2 * len;

  // C/C++ backslash-continued preprocessor directives (`#define ... \`) are skipped on continuation lines so
  // multi-line macro bodies neither emit fake declarations nor drift brace depth.
  if (lang === "c") {
    const continues = body.trimEnd().endsWith("\\");
    if (state.inMacroContinuation) {
      state.inMacroContinuation = continues;
      return { startedInBlock: true, hasCode: false, braceBefore, inTypeScope };
    }
    if (!startedInBlock && trimmed.startsWith("#")) {
      state.inMacroContinuation = continues;
      return { startedInBlock: false, hasCode: true, braceBefore, inTypeScope };
    }
  }

  if (lang === "c" && !startedInBlock && C_TYPE_SCOPE_FIRST[trimmed.charCodeAt(0)] === 1 && C_TYPE_SCOPE_RE.test(trimmed) && !trimmed.endsWith(";")) {
    state.pendingTypeScope = true;
  }

  const special = scannerSpecialChars(lang);
  for (let i = 0; i < len; i++) {
    const c = body.charCodeAt(i);

    if (state.commentDepth > 0) {
      const n = i + 1 < len ? body.charCodeAt(i + 1) : 0;
      if (nestedComments && c === 47 && n === 42) { // /*
        state.commentDepth++;
        i++;
      } else if (c === 42 && n === 47) { // */
        state.commentDepth--;
        i++;
      }
      continue;
    }

    if (state.multilineClose !== null) {
      const n = i + 1 < len ? body.charCodeAt(i + 1) : 0;
      if (state.multilineEscape && c === 92) { // backslash escape
        i++;
        continue;
      }
      if (state.multilineDoubleQuoteEscape && c === 34 && n === 34) { // C# verbatim "" escape
        i++;
        continue;
      }
      if (lang === "js" && state.multilineClose === "`" && c === 36 && n === 123) { // ${
        state.templateBraces.push(state.braceDepth);
        state.braceDepth++;
        state.multilineClose = null;
        state.multilineEscape = false;
        state.multilineDoubleQuoteEscape = false;
        prevNonSpace = 123;
        prevNonSpaceIdx = i + 1;
        i++;
        continue;
      }
      if (body.startsWith(state.multilineClose, i)) {
        i += state.multilineClose.length - 1;
        state.multilineClose = null;
        state.multilineEscape = false;
        state.multilineDoubleQuoteEscape = false;
        prevNonSpace = 34;
        prevNonSpaceIdx = i;
      }
      continue;
    }

    if (c >= 128 || special[c] === 0) {
      // Ordinary code unit: no comment, string, brace or raw-string handling can apply on this line.
      if (c > 32) {
        hasCode = true;
        prevNonSpace = c;
        prevNonSpaceIdx = i;
      }
      continue;
    }
    const n = i + 1 < len ? body.charCodeAt(i + 1) : 0;

    if (c === 47 && n === 47) break; // // line comment
    if (c === 47 && n === 42) { // /* block comment
      state.commentDepth++;
      i++;
      continue;
    }

    if (c > 32) hasCode = true;

    // JS/TS regex literals (`/pattern/`) so embedded backticks, quotes, or `/*` never corrupt state.
    if (lang === "js" && regexScanBudget > 0 && c === 47 && canStartJsRegex(body, i, prevNonSpace, prevNonSpaceIdx)) {
      const end = skipJsRegexLiteral(body, i);
      regexScanBudget -= Math.max(1, (end > i ? end + 1 : len) - i);
      if (end > i) {
        i = end;
        prevNonSpace = 47;
        prevNonSpaceIdx = i;
        continue;
      }
    }

    // JS/TS template literals (`...`) with `${...}` nesting and Go raw strings (`...`).
    if (c === 96 && (lang === "js" || lang === "go")) {
      state.multilineClose = "`";
      state.multilineEscape = lang === "js";
      continue;
    }

    // Java/Kotlin/Swift/C# triple-quoted multi-line strings ("""...""").
    if (lang === "java" && c === 34 && body.startsWith('"""', i)) {
      state.multilineClose = '"""';
      state.multilineEscape = true;
      state.multilineDoubleQuoteEscape = false;
      i += 2;
      continue;
    }

    // C# verbatim strings (@"..." / $@"..." / @$"...") where `""` escapes a literal quote.
    if (lang === "java" && c === 64 && n === 34) {
      state.multilineClose = '"';
      state.multilineEscape = false;
      state.multilineDoubleQuoteEscape = true;
      i++;
      continue;
    }

    // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#.
    if (lang === "rust" && c === 114) {
      const prev = i > 0 ? body.charCodeAt(i - 1) : 0;
      const prev2 = i > 1 ? body.charCodeAt(i - 2) : 0;
      const validPrefix = !isIdentChar(prev) || ((prev === 98 || prev === 99) && !isIdentChar(prev2));
      if (validPrefix) {
        let hashes = 0;
        while (i + 1 + hashes < len && body.charCodeAt(i + 1 + hashes) === 35) hashes++;
        if (i + 1 + hashes < len && body.charCodeAt(i + 1 + hashes) === 34) {
          state.multilineClose = '"' + "#".repeat(hashes);
          state.multilineEscape = false;
          i += 1 + hashes;
          continue;
        }
      }
    }

    // C++ raw strings: R"delim(...)delim" (with optional u8/u/U/L prefix).
    if (lang === "c" && c === 82 && n === 34) {
      const prev = i > 0 ? body.charCodeAt(i - 1) : 0;
      const prev2 = i > 1 ? body.charCodeAt(i - 2) : 0;
      const prev3 = i > 2 ? body.charCodeAt(i - 3) : 0;
      const validPrefix =
        !isIdentChar(prev) ||
        ((prev === 76 || prev === 85 || prev === 117) && !isIdentChar(prev2)) ||
        (prev === 56 && prev2 === 117 && !isIdentChar(prev3));
      if (validPrefix) {
        let lp = -1;
        const maxDelim = Math.min(len, i + 19);
        for (let k = i + 2; k < maxDelim; k++) {
          const dc = body.charCodeAt(k);
          if (dc === 40) { lp = k; break; } // (
          if (dc <= 32 || dc === 41 || dc === 92) break;
        }
        if (lp !== -1) {
          state.multilineClose = `)${body.slice(i + 2, lp)}"`;
          state.multilineEscape = false;
          i = lp;
          continue;
        }
      }
    }

    // Skip single-line string literals so /*, //, {, } inside strings do not corrupt syntax tracking.
    if (c === 34 || c === 96 || (skipSingleQuotes && c === 39)) { // ", `, '
      const quote = c;
      i++;
      while (i < len) {
        const sc = body.charCodeAt(i);
        if (sc === 92) { i += 2; continue; } // backslash escape
        if (sc === quote) break;
        i++;
      }
      prevNonSpace = quote;
      prevNonSpaceIdx = Math.min(i, len - 1);
      continue;
    }

    if (c === 123) { // {
      state.braceDepth++;
      if (state.pendingTypeScope) {
        state.typeScopeDepths.push(state.braceDepth);
        state.pendingTypeScope = false;
      }
    } else if (c === 125) { // }
      if (state.braceDepth > 0) state.braceDepth--;
      while (state.typeScopeDepths.length > 0 && state.typeScopeDepths[state.typeScopeDepths.length - 1] > state.braceDepth) {
        state.typeScopeDepths.pop();
      }
      if (lang === "js" && state.templateBraces.length > 0 && state.templateBraces[state.templateBraces.length - 1] === state.braceDepth) {
        state.templateBraces.pop();
        state.multilineClose = "`";
        state.multilineEscape = true;
      }
    } else if (c === 59 && state.pendingTypeScope) { // ; cancels pending type scope
      state.pendingTypeScope = false;
    }

    if (c > 32) {
      prevNonSpace = c;
      prevNonSpaceIdx = i;
    }
  }

  return { startedInBlock, hasCode, braceBefore, inTypeScope };
}

/** Track Python triple-quoted strings (""" / ''') so docstring examples never produce false outline hits. */
function scanPythonLine(body: string, triple: '"""' | "'''" | null): { startedInTriple: boolean; nextTriple: '"""' | "'''" | null } {
  const startedInTriple = triple !== null;
  let cur = triple;
  const len = body.length;
  for (let i = 0; i < len; i++) {
    const c = body[i];
    if (cur !== null) {
      if (c === "\\") { i++; continue; }
      if (body.startsWith(cur, i)) {
        cur = null;
        i += 2;
      }
      continue;
    }
    if (c === "#") break;
    if (body.startsWith('"""', i)) { cur = '"""'; i += 2; continue; }
    if (body.startsWith("'''", i)) { cur = "'''"; i += 2; continue; }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < len) {
        if (body[i] === "\\") { i += 2; continue; }
        if (body[i] === q) break;
        i++;
      }
    }
  }
  return { startedInTriple, nextTriple: cur };
}

const MAX_LOOKAHEAD = 8;

/**
 * Bounded O(1) lookahead from the first `(` on `spans[lineIdx]` until its matching `)`.
 * Returns the trimmed tail after `)` (plus the first non-empty token of the next line for Allman `{`).
 * Returns null if no balanced `)` is reached within MAX_LOOKAHEAD lines.
 */
function tailAfterBalancedParen(clean: string, spans: SourceLines, lineIdx: number): string | null {
  const first = spans.body(lineIdx);
  const openPos = first.indexOf("(");
  if (openPos === -1) return null;

  let depth = 0;
  const maxLine = Math.min(spans.length - 1, lineIdx + MAX_LOOKAHEAD);
  for (let li = lineIdx; li <= maxLine; li++) {
    const line = li === lineIdx ? first : spans.body(li);
    const startCol = li === lineIdx ? openPos : 0;
    for (let j = startCol; j < line.length; j++) {
      const c = line.charCodeAt(j);
      const n = j + 1 < line.length ? line.charCodeAt(j + 1) : 0;
      if (c === 47 && n === 47) break; // //
      if (c === 34 || c === 39 || c === 96) {
        const q = c;
        j++;
        while (j < line.length) {
          if (line.charCodeAt(j) === 92) { j += 2; continue; }
          if (line.charCodeAt(j) === q) break;
          j++;
        }
        continue;
      }
      if (c === 40) depth++; // (
      else if (c === 41) { // )
        depth--;
        if (depth === 0) {
          let tail = line.slice(j + 1).replace(/\/\/.*$/, "").trim();
          // Support Allman-style opening brace or trailing `=>` / `throws ... {` on the next line.
          if (li + 1 < spans.length && (!tail || /^(?:const|noexcept|override|final|throws\b|where\b|:\s*\S|->\s*\S)/.test(tail)) && !tail.includes("{") && !tail.includes(";") && !tail.includes("=>")) {
            const next = spans.body(li + 1).replace(/\/\/.*$/, "").trim();
            if (next) tail = tail ? `${tail} ${next}` : next;
          }
          return tail;
        }
      }
    }
  }
  return null;
}

// Conservative, linear-time (ReDoS-free) declaration matchers per language family.
const CONTROL_KW_RE = /^(?:if|for|while|switch|else|return|case|goto|do|sizeof|catch|throw|delete|new|typeof|await|yield|assert|elif|except|try|finally|with|match)\b/;

const C_SINGLE_DECL_RE = /^(?:#\s*define\s+[A-Za-z_]\w*|typedef\s+|(?:static|inline|extern|const|volatile|unsigned|signed|struct|enum|union|class|namespace)\b[^;]{1,120}(?:\([^;]*\)\s*(?:\{|const\b|$)|\{)|template\s*<[^>]{1,120}>|[A-Za-z_]\w*(?:\s*\*+)?\s+[A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?\s*\([^;]*\)\s*(?:\{|$))/;
const C_QUALIFIED_SIG_START_RE = /^(?:(?:static|inline|extern|virtual|explicit|constexpr|consteval|friend|const|volatile|unsigned|signed|struct|enum|union)\s+)*[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*(?:<[^>\n]{1,60}>)?(?:\s*[*&]+)?\s+[A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?\s*\(/;
const C_CTOR_DTOR_START_RE = /^(?:(?:virtual|explicit|inline|constexpr)\s+)*~?[A-Za-z_]\w*(?:::[A-Za-z_~]\w*)?\s*\(/;
const C_RETURN_TYPE_ONLY_RE = /^(?:(?:static|inline|extern|virtual|constexpr|const|volatile|unsigned|signed|struct|enum|union)\s+)*[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*(?:\s*[*&]+)?$/;
const C_INDENTED_TYPE_RE = /^(?:  |\t)(?:virtual\s+|static\s+|inline\s+|explicit\s+|const\s+)*(?:class|struct|enum|namespace)\b/;

/** ECMAScript identifier: Unicode `ID_Start`/`ID_Continue` plus `$` and ZWNJ/ZWJ; method names may also start with `#`. */
const JS_IDENT = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*`;
const JS_METHOD_IDENT = String.raw`[#\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*`;
const JS_DECL_RE = new RegExp(
  String.raw`^ {0,4}(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+${JS_IDENT}(?:<[^>\n]{1,60}>)?\s*=|enum\b|namespace\b|const\s+${JS_IDENT}\s*=\s*(?:async\s*)?(?:\([^)]*\)|${JS_IDENT})\s*=>|const\s+${JS_IDENT}\s*=\s*(?:async\s+)?function\b)`,
  "u",
);
const JS_ARROW_START_RE = new RegExp(
  String.raw`^ {0,4}(?:export\s+)?const\s+${JS_IDENT}(?:\s*:\s*[^=\n]{1,80})?\s*=\s*(?:async\s+)?(?:<[^>\n]{1,60}>)?\s*\(`,
  "u",
);
const JS_METHOD_START_RE = new RegExp(
  String.raw`^(?: {2,8}|\t{1,3})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*\*?${JS_METHOD_IDENT}(?:<[^>\n]{1,60}>)?\s*\(`,
  "u",
);
const VUE_BLOCK_RE = /^<(?:template|script|style)(?:\s|>)/i;

const PY_DECL_RE = /^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/;
const JAVA_TYPE_RE = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|data|value|inline|virtual|async|partial|readonly|extern|unsafe|fileprivate|mutating|nonmutating)\s+)*(?:class|interface|enum|record|struct|object|trait|protocol|extension|actor|namespace|delegate|fun|func|function|def)\b/;
const JAVA_METHOD_START_RE = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|sealed|suspend|inline|virtual|async|native|default|fileprivate)\s+)+[^(;={]{1,100}\s+[A-Za-z_]\w*(?:<[^>\n]{1,60}>)?\s*\(/;

const GO_DECL_RE = /^(?:func\s+|type\s+[A-Za-z_]\w*\b|package\s+)/;
// `macro_rules!` ends in `!`, so the keyword boundary must be "no identifier character next" rather than `\b`.
const RUST_DECL_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|impl|mod|type|macro_rules!|static)(?!\w)/;
const MD_DECL_RE = /^#{1,6}\s+\S/;
const SHELL_DECL_RE = /^(?:function\s+[A-Za-z_]\w*|[A-Za-z_]\w*\s*\(\s*\)\s*\{?|[A-Za-z0-9_./-]+:(?!=))/;
const CMAKE_DECL_RE = /^(?:project|add_executable|add_library|function|macro|set_target_properties)\s*\(/i;
const RUBY_DECL_RE = /^\s*(?:module|class|def)\s+[A-Za-z_]\w*/;
const LUA_DECL_RE = /^\s*(?:local\s+)?function\s+[A-Za-z_][\w.:]*/;
const ELIXIR_DECL_RE = /^\s*(?:defmodule|defprotocol|defimpl|defmacro|defmacrop|defstruct|defp|def)\s+[A-Za-z_]\w*/;
const SQL_DECL_RE = /^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?(?:materialized\s+)?(?:table|view|index|function|procedure|trigger|type|schema)\b/i;
const SCHEMA_DECL_RE = /^\s*(?:message|service|rpc|enum|oneof|type|interface|input|union|scalar|query|mutation|subscription|extend\s+type)\s+[A-Za-z_]\w*/;
const CSS_DECL_RE = /^(?:@(?:media|keyframes|mixin|layer|supports|font-face)\b|[.#A-Za-z_*:\[][^{;]{0,100}\{\s*$)/;
const CONFIG_DECL_RE = /^(?:\[[^\]\n]{1,120}\]|"[^"\n]{1,100}"\s*:|  "[^"\n]{1,100}"\s*:|[^\s":#;][^:\n]{0,80}\s*:(?:\s|$))/;

function matchCLine(
  clean: string,
  spans: SourceLines,
  idx: number,
  body: string,
  trimmed: string,
  braceBefore: number,
  inTypeScope: boolean,
  isHeader: boolean,
): boolean {
  if (CONTROL_KW_RE.test(trimmed)) return false;
  const indented = body.charCodeAt(0) === 32 || body.charCodeAt(0) === 9;

  if (!indented) {
    if (C_SINGLE_DECL_RE.test(trimmed)) return true;
    // Both signature matchers end in `\s*\(`, so a line without an opening paren can satisfy neither.
    if (trimmed.includes("(")) {
      // Multi-line function signature or header prototype: `static int foo(\n  int a\n) {`
      if (C_QUALIFIED_SIG_START_RE.test(trimmed)) {
        const tail = tailAfterBalancedParen(clean, spans, idx);
        if (tail !== null && (tail.includes("{") || (isHeader && tail.startsWith(";")))) return true;
      }
      // Two-line return type + function name: previous non-empty line is a return type, current starts `name(`.
      if (idx > 0 && C_CTOR_DTOR_START_RE.test(trimmed)) {
        const prev = spans.body(idx - 1).replace(/\/\/.*$/, "").trim();
        if (prev && !CONTROL_KW_RE.test(prev) && C_RETURN_TYPE_ONLY_RE.test(prev)) {
          const tail = tailAfterBalancedParen(clean, spans, idx);
          if (tail !== null && (tail.includes("{") || (isHeader && tail.startsWith(";")))) return true;
        }
      }
    }
    return false;
  }

  // Indented C++ declarations inside class/struct/namespace bodies (not deep inside function bodies).
  if (C_INDENTED_TYPE_RE.test(body)) return true;
  if (braceBefore >= 1 && braceBefore <= 2 && trimmed.includes("(") && (C_QUALIFIED_SIG_START_RE.test(trimmed) || C_CTOR_DTOR_START_RE.test(trimmed))) {
    // Reject obvious function calls like `foo(a, b);` in .c/.cpp; allow C++ constructors/methods inside type scopes
    // or qualified methods/header declarations.
    const tail = tailAfterBalancedParen(clean, spans, idx);
    if (tail === null || /^(?:&&|\|\||\?|,|\.)/.test(tail)) return false;
    if (inTypeScope && (tail.includes("{") || /^(?:const|override|final|noexcept|:\s*\S|= 0|= default|= delete)/.test(tail))) {
      return true;
    }
    if (tail.includes("{") && !/^[A-Za-z_]\w*\s*\([^)]*\)\s*\{/.test(trimmed)) return true;
    if (/^(?:virtual|static|inline|explicit|constexpr|friend)\b/.test(trimmed) && (tail.includes("{") || tail.startsWith(";") || /^(?:const|override|final|noexcept|= 0|= default|= delete)/.test(tail))) {
      return true;
    }
    if (C_QUALIFIED_SIG_START_RE.test(trimmed) && (tail.includes("{") || (isHeader && (tail.startsWith(";") || /^(?:const|override|final|noexcept)/.test(tail))))) {
      return true;
    }
  }
  return false;
}

function isJsMethodTail(tail: string, isHeader: boolean): boolean {
  if (tail.startsWith("{")) return true;
  if (isHeader && tail.startsWith(";")) return true;
  // TypeScript return type annotation before `{` (or `;` in `.d.ts`), excluding ternary calls like `foo(a) : bar({ ... })`.
  if (tail.startsWith(":") && !/^:\s*[A-Za-z_$]\w*\s*\(/.test(tail)) {
    return tail.includes("{") || (isHeader && tail.includes(";"));
  }
  return false;
}

/**
 * Cheap necessary shape for `JS_METHOD_START_RE`: 2-8 spaces or 1-3 tabs of indentation, then nothing but
 * identifier characters, modifiers, `*`, `#`, `<…>` and whitespace up to the first `(`. It never rejects a line
 * the regex accepts; non-ASCII units always pass so Unicode method names reach the regex.
 */
function jsMethodShape(body: string, lead: number, tabs: number): boolean {
  let start: number;
  if (tabs > 0) {
    if (tabs > 3 || body.charCodeAt(tabs) === 32) return false;
    start = tabs;
  } else {
    if (lead < 2 || lead > 8 || body.charCodeAt(lead) === 9) return false;
    start = lead;
  }
  for (let i = start; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c === 40) return true; // (
    if (c >= 128 || c <= 32) continue;
    if (JS_METHOD_FORBIDDEN[c] === 1) return false;
    if (c === 60) { // <…>: generic arguments may contain any unit but `>`
      const close = body.indexOf(">", i + 1);
      if (close === -1) return false;
      i = close;
    }
  }
  return false;
}

function matchJsLine(
  clean: string,
  spans: SourceLines,
  idx: number,
  body: string,
  trimmed: string,
  braceBefore: number,
  isMarkupScript: boolean,
  isHeader: boolean,
): boolean {
  if (isMarkupScript && VUE_BLOCK_RE.test(trimmed)) return true;
  if (CONTROL_KW_RE.test(trimmed)) return false;
  const lead = leadingSpaces(body);
  const c0 = lead < body.length ? body.charCodeAt(lead) : 0;
  // Both declaration regexes anchor at `^ {0,4}` and continue with a fixed set of first code units.
  if (lead <= 4 && JS_DECL_FIRST[c0] === 1) {
    if (JS_DECL_RE.test(body)) return true;
    // Multi-line arrow function: `export const fn = async (\n  a: number\n) =>`
    if (JS_ARROW_FIRST[c0] === 1 && JS_ARROW_START_RE.test(body)) {
      const tail = tailAfterBalancedParen(clean, spans, idx);
      if (tail !== null && tail.includes("=>")) return true;
    }
  }
  // Single- or multi-line class/object method: `  async execute(\n  ...\n): Promise<R> {`
  let tabs = 0;
  if (lead === 0) while (tabs < body.length && body.charCodeAt(tabs) === 9) tabs++;
  if (braceBefore >= 1 && jsMethodShape(body, lead, tabs) && JS_METHOD_START_RE.test(body)) {
    const tail = tailAfterBalancedParen(clean, spans, idx);
    if (tail !== null && isJsMethodTail(tail, isHeader)) return true;
  }
  return false;
}

function matchJavaLine(
  clean: string,
  spans: SourceLines,
  idx: number,
  body: string,
  trimmed: string,
): boolean {
  if (CONTROL_KW_RE.test(trimmed)) return false;
  if (JAVA_TYPE_RE.test(body)) return true;
  if (JAVA_METHOD_START_RE.test(body)) {
    const tail = tailAfterBalancedParen(clean, spans, idx);
    if (tail !== null && (tail.includes("{") || tail.startsWith(";") || /^(?:throws|where)\b/.test(tail))) return true;
  }
  return false;
}

const MAX_OUTLINE_ITEMS = 250;
const MAX_OUTLINE_LINE_LEN = 140;

export interface OutlineOptions {
  /** Optional 1-based start line to paginate large outlines (>250 symbols). */
  readonly offset?: number;
  /** Optional maximum number of symbols to emit (clamped to MAX_OUTLINE_ITEMS). */
  readonly limit?: number;
  /** Optional compact encoding/EOL label (e.g. "GBK CRLF") surfaced in the outline header. */
  readonly encodingLabel?: string;
  /** Hard UTF-8 byte ceiling for the entire outline response (default 48 KiB). */
  readonly maxBytes?: number;
}

interface OutlineHit {
  readonly line: number;
  readonly hash: string;
  readonly display: string;
  endLine?: number;
  readonly guards?: readonly string[];
}

/**
 * Produce a compact, deterministic structural outline with `<line>:<2-hex>|` Hashline anchors and exact `[..endLine]`
 * block ranges for multi-line declarations. Strictly enforces `maxBytes` so outline never overflows shared budgets.
 */
export function buildFileOutline(
  text: string,
  filePath: string,
  opts?: OutlineOptions,
): { text: string; totalLines: number; symbols: number; truncated: boolean } {
  const clean = stripLeadingBom(text);
  const spans = new SourceLines(clean);
  const totalLines = spans.length;
  if (totalLines === 0) {
    return { text: "[outline: 0 lines (empty file)]", totalLines: 0, symbols: 0, truncated: false };
  }

  const { family: lang, isHeader, isMarkupScript } = detectLang(filePath);
  const usesCStyleComments = C_STYLE_COMMENT_LANGS.has(lang);
  const cState: CStyleState = {
    commentDepth: 0,
    braceDepth: 0,
    multilineClose: null,
    multilineEscape: false,
    multilineDoubleQuoteEscape: false,
    inMacroContinuation: false,
    templateBraces: [],
    typeScopeDepths: [],
    pendingTypeScope: false,
  };
  let pyTriple: '"""' | "'''" | null = null;
  let mdFenceChar = "";
  let mdFenceLen = 0;

  const minLine = opts?.offset && opts.offset > 1 ? Math.floor(opts.offset) : 1;
  const maxItems = opts?.limit && opts.limit >= 1 ? Math.min(Math.floor(opts.limit), MAX_OUTLINE_ITEMS) : MAX_OUTLINE_ITEMS;

  const hits: OutlineHit[] = [];
  const openBraces: { hit: OutlineHit; targetDepth: number; opened: boolean }[] = [];
  const openPyBlocks: { hit: OutlineHit; indent: number }[] = [];
  let totalMatched = 0;
  let totalVisible = 0;

  for (let i = 0; i < totalLines; i++) {
    const sp = spans.at(i);
    const body = clean.slice(sp.start, sp.bodyEnd);
    const trimmed = body.trimStart();

    // Close Python indentation-scoped symbol ranges once indentation returns to <= header indent.
    if (lang === "py" && trimmed && !trimmed.startsWith("#") && pyTriple === null && openPyBlocks.length > 0) {
      const indent = body.length - trimmed.length;
      while (openPyBlocks.length > 0 && indent <= openPyBlocks[openPyBlocks.length - 1].indent) {
        const closed = openPyBlocks.pop()!;
        let endLn = sp.line - 1;
        while (endLn > closed.hit.line && spans.body(endLn - 1).trim() === "") {
          endLn--;
        }
        if (endLn > closed.hit.line) closed.hit.endLine = endLn;
      }
    }

    // Language-specific block-state updates run on every line (even long lines) so state never drifts.
    if (lang === "md") {
      const fence = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fence) {
        const ch = fence[1][0];
        const len = fence[1].length;
        if (!mdFenceChar) {
          mdFenceChar = ch;
          mdFenceLen = len;
          continue;
        }
        if (ch === mdFenceChar && len >= mdFenceLen && trimmed.slice(len).trim() === "") {
          mdFenceChar = "";
          mdFenceLen = 0;
          continue;
        }
      }
      if (mdFenceChar) continue;
    }

    let braceBefore = 0;
    let inTypeScope = false;
    if (usesCStyleComments) {
      const scan = scanCStyleLine(body, trimmed, cState, lang);
      braceBefore = scan.braceBefore;
      inTypeScope = scan.inTypeScope;
      // Update any open brace-delimited symbol ranges whose block just opened or closed on this line. Nothing
      // can change while the depth holds and the line has no `;`, which keeps imbalanced files linear.
      if (cState.braceDepth !== braceBefore || trimmed.includes(";")) {
        for (let k = openBraces.length - 1; k >= 0; k--) {
          const ob = openBraces[k];
          if (!ob.opened && cState.braceDepth > ob.targetDepth) {
            ob.opened = true;
          } else if (!ob.opened && cState.braceDepth === ob.targetDepth && trimmed.includes(";")) {
            openBraces.splice(k, 1);
            continue;
          }
          if (ob.opened && cState.braceDepth <= ob.targetDepth) {
            if (sp.line > ob.hit.line) ob.hit.endLine = sp.line;
            openBraces.splice(k, 1);
          }
        }
      }
      if (scan.startedInBlock || !scan.hasCode) continue;
    }

    if (lang === "py") {
      const scan = scanPythonLine(body, pyTriple);
      pyTriple = scan.nextTriple;
      if (scan.startedInTriple) continue;
    }

    if (!trimmed || body.length > 400) continue;

    let matched = false;
    switch (lang) {
      case "c":
        matched = matchCLine(clean, spans, i, body, trimmed, braceBefore, inTypeScope, isHeader);
        break;
      case "js":
        matched = matchJsLine(clean, spans, i, body, trimmed, braceBefore, isMarkupScript, isHeader);
        break;
      case "py":
        matched = PY_DECL_RE.test(body);
        break;
      case "java":
        matched = matchJavaLine(clean, spans, i, body, trimmed);
        break;
      case "go":
        matched = GO_DECL_RE.test(body);
        break;
      case "rust":
        matched = RUST_DECL_RE.test(body);
        break;
      case "md":
        matched = MD_DECL_RE.test(body);
        break;
      case "shell":
        matched = !trimmed.startsWith("#") && SHELL_DECL_RE.test(body);
        break;
      case "cmake":
        matched = !trimmed.startsWith("#") && CMAKE_DECL_RE.test(trimmed);
        break;
      case "ruby":
        matched = !trimmed.startsWith("#") && RUBY_DECL_RE.test(body);
        break;
      case "lua":
        matched = !trimmed.startsWith("--") && LUA_DECL_RE.test(body);
        break;
      case "elixir":
        matched = !trimmed.startsWith("#") && ELIXIR_DECL_RE.test(body);
        break;
      case "sql":
        matched = !trimmed.startsWith("--") && SQL_DECL_RE.test(body);
        break;
      case "schema":
        matched = !trimmed.startsWith("#") && SCHEMA_DECL_RE.test(body);
        break;
      case "css":
        matched = braceBefore === 0 && CSS_DECL_RE.test(body);
        break;
      case "config":
        matched = !trimmed.startsWith("#") && !trimmed.startsWith(";") && !trimmed.startsWith("//") && CONFIG_DECL_RE.test(body);
        break;
      default:
        matched = MD_DECL_RE.test(body) || /^(?:export\s+)?(?:async\s+)?(?:function|class|def|func|fn|struct|interface|type)\s+\w+/.test(trimmed);
        break;
    }

    if (matched) {
      totalMatched++;
      if (sp.line >= minLine) {
        totalVisible++;
        if (hits.length < maxItems) {
          const display = body.length > MAX_OUTLINE_LINE_LEN ? body.slice(0, MAX_OUTLINE_LINE_LEN - 1) + "…" : body;
          const hit: OutlineHit = { line: sp.line, hash: lineHash(body), display };
          hits.push(hit);
          if (usesCStyleComments) {
            const openedOnLine = cState.braceDepth > braceBefore;
            const hasSingleLineBody = !openedOnLine && body.includes("{") && body.includes("}");
            if (!hasSingleLineBody && !trimmed.startsWith("#")) {
              openBraces.push({ hit, targetDepth: braceBefore, opened: openedOnLine });
            }
          } else if (lang === "py") {
            openPyBlocks.push({ hit, indent: body.length - trimmed.length });
          }
        }
      }
    }
  }

  // Close any Python blocks reaching EOF.
  if (lang === "py" && openPyBlocks.length > 0) {
    let lastNonEmpty = totalLines;
    while (lastNonEmpty > 1 && spans.body(lastNonEmpty - 1).trim() === "") {
      lastNonEmpty--;
    }
    for (const ob of openPyBlocks) {
      if (lastNonEmpty > ob.hit.line) ob.hit.endLine = lastNonEmpty;
    }
  }

  const encTag = opts?.encodingLabel ? ` · ${opts.encodingLabel}` : "";
  const maxBytes = opts?.maxBytes !== undefined ? Math.max(256, Math.floor(opts.maxBytes)) : DEFAULT_MAX_VIEW_BYTES;
  if (hits.length === 0) {
    if (minLine > 1 && totalMatched > 0) {
      return {
        text: `[outline: no symbols from L${minLine}..${totalLines} (${totalMatched} total symbols${encTag})]`,
        totalLines,
        symbols: totalMatched,
        truncated: false,
      };
    }
    // Fallback for plain data/prose files: emit first 10 lines with anchors bounded by maxBytes.
    const headCount = Math.min(10, totalLines);
    const sample: string[] = [];
    const sampleBudget = Math.max(128, maxBytes - NOTICE_RESERVE_BYTES);
    let sampleBytes = 0;
    let clippedSample = false;
    for (let i = 0; i < headCount; i++) {
      const sp = spans.at(i);
      const body = clean.slice(sp.start, sp.bodyEnd);
      const display = body.length > MAX_OUTLINE_LINE_LEN ? body.slice(0, MAX_OUTLINE_LINE_LEN - 1) + "…" : body;
      const row = `${sp.line}:${lineHash(body)}|${display}`;
      const rowBytes = Buffer.byteLength(row, "utf8") + (sample.length > 0 ? 1 : 0);
      if (sample.length > 0 && sampleBytes + rowBytes > sampleBudget) {
        clippedSample = true;
        break;
      }
      sample.push(row);
      sampleBytes += rowBytes;
    }
    const truncated = totalLines > sample.length || clippedSample;
    const footer = truncated ? `\n[outline: no symbols in ${totalLines} lines${encTag}; showing L1..${sample.length}. Use ranges or offset/limit.]` : "";
    return { text: sample.join("\n") + footer, totalLines, symbols: 0, truncated };
  }

  const rangeTag = minLine > 1 ? ` from L${minLine}` : "";
  const header = `[outline: ${totalLines} lines, ${totalMatched} symbols${rangeTag}${encTag}; use read(ranges) or edit(hashlines)]`;
  const headerBytes = Buffer.byteLength(header, "utf8");
  const bodyBudget = Math.max(128, maxBytes - headerBytes - NOTICE_RESERVE_BYTES);

  const formatted: string[] = [];
  let usedBytes = 0;
  let budgetClipped = false;
  for (const h of hits) {
    const row = `${h.line}:${h.hash}|${h.display}${h.endLine ? `  [..${h.endLine}]` : ""}`;
    const rowBytes = Buffer.byteLength(row, "utf8") + 1;
    if (formatted.length > 0 && usedBytes + rowBytes > bodyBudget) {
      budgetClipped = true;
      break;
    }
    if (formatted.length === 0 && rowBytes > bodyBudget) {
      // Even a single very long symbol line must respect the byte budget.
      const sliced = Buffer.from(row, "utf8").subarray(0, Math.max(48, bodyBudget - 4)).toString("utf8").replace(/\ufffd+$/, "") + "…";
      formatted.push(sliced);
      budgetClipped = true;
      break;
    }
    formatted.push(row);
    usedBytes += rowBytes;
  }

  const omitted = totalVisible - formatted.length;
  const truncated = omitted > 0 || budgetClipped;
  const nextOffset = omitted > 0 ? hits[formatted.length - 1].line + 1 : 0;
  const extra = omitted > 0 ? `\n... (${omitted} more symbols omitted; pass offset=${nextOffset})` : "";
  return { text: `${header}\n${formatted.join("\n")}${extra}`, totalLines, symbols: totalMatched, truncated };
}

export interface SymbolReadOptions {
  readonly hashlines?: boolean;
  readonly maxBytes?: number;
  readonly encodingLabel?: string;
}

export interface SymbolCandidate {
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
  readonly guards: readonly string[];
}

export interface SymbolReadResult {
  readonly text: string;
  readonly found: boolean;
  readonly candidates: readonly SymbolCandidate[];
  readonly startLine?: number;
  readonly endLine?: number;
  readonly truncated: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSymbolCandidates(clean: string, filePath: string, symbolName: string): SymbolCandidate[] {
  const spans = new SourceLines(clean);
  const totalLines = spans.length;
  if (totalLines === 0) return [];

  const { family: lang, isHeader, isMarkupScript } = detectLang(filePath);
  const usesCStyleComments = C_STYLE_COMMENT_LANGS.has(lang);
  const cState: CStyleState = {
    commentDepth: 0,
    braceDepth: 0,
    multilineClose: null,
    multilineEscape: false,
    multilineDoubleQuoteEscape: false,
    inMacroContinuation: false,
    templateBraces: [],
    typeScopeDepths: [],
    pendingTypeScope: false,
  };
  let pyTriple: '"""' | "'''" | null = null;
  const guardStack: string[] = [];
  const allHits: OutlineHit[] = [];
  const openBraces: { hit: OutlineHit; targetDepth: number; opened: boolean }[] = [];
  const openPyBlocks: { hit: OutlineHit; indent: number }[] = [];

  for (let i = 0; i < totalLines; i++) {
    const sp = spans.at(i);
    const body = clean.slice(sp.start, sp.bodyEnd);
    const trimmed = body.trimStart();

    if (lang === "c" && trimmed.startsWith("#")) {
      if (/^#\s*(?:if|ifdef|ifndef)\b/.test(trimmed)) {
        guardStack.push(`L${sp.line}: ${trimmed.slice(0, 120)}`);
      } else if (/^#\s*(?:elif|else)\b/.test(trimmed)) {
        if (guardStack.length > 0) guardStack[guardStack.length - 1] = `L${sp.line}: ${trimmed.slice(0, 120)}`;
      } else if (/^#\s*endif\b/.test(trimmed)) {
        guardStack.pop();
      }
    }

    if (lang === "py" && trimmed && !trimmed.startsWith("#") && pyTriple === null && openPyBlocks.length > 0) {
      const indent = body.length - trimmed.length;
      while (openPyBlocks.length > 0 && indent <= openPyBlocks[openPyBlocks.length - 1].indent) {
        const closed = openPyBlocks.pop()!;
        let endLn = sp.line - 1;
        while (endLn > closed.hit.line && spans.body(endLn - 1).trim() === "") endLn--;
        if (endLn > closed.hit.line) closed.hit.endLine = endLn;
      }
    }

    let braceBefore = 0;
    let inTypeScope = false;
    if (usesCStyleComments) {
      const scan = scanCStyleLine(body, trimmed, cState, lang);
      braceBefore = scan.braceBefore;
      inTypeScope = scan.inTypeScope;
      if (cState.braceDepth !== braceBefore || trimmed.includes(";")) {
        for (let k = openBraces.length - 1; k >= 0; k--) {
          const ob = openBraces[k];
          if (!ob.opened && cState.braceDepth > ob.targetDepth) {
            ob.opened = true;
          } else if (!ob.opened && cState.braceDepth === ob.targetDepth && trimmed.includes(";")) {
            openBraces.splice(k, 1);
            continue;
          }
          if (ob.opened && cState.braceDepth <= ob.targetDepth) {
            if (sp.line > ob.hit.line) ob.hit.endLine = sp.line;
            openBraces.splice(k, 1);
          }
        }
      }
      if (scan.startedInBlock || !scan.hasCode) continue;
    }

    if (lang === "py") {
      const scan = scanPythonLine(body, pyTriple);
      pyTriple = scan.nextTriple;
      if (scan.startedInTriple) continue;
    }

    if (!trimmed || body.length > 400) continue;

    let matched = false;
    switch (lang) {
      case "c": matched = matchCLine(clean, spans, i, body, trimmed, braceBefore, inTypeScope, isHeader); break;
      case "js": matched = matchJsLine(clean, spans, i, body, trimmed, braceBefore, isMarkupScript, isHeader); break;
      case "py": matched = PY_DECL_RE.test(body); break;
      case "java": matched = matchJavaLine(clean, spans, i, body, trimmed); break;
      case "go": matched = GO_DECL_RE.test(body); break;
      case "rust": matched = RUST_DECL_RE.test(body); break;
      default: matched = /^(?:export\s+)?(?:async\s+)?(?:function|class|def|func|fn|struct|interface|type)\s+\w+/.test(trimmed); break;
    }

    if (matched) {
      const display = body.length > MAX_OUTLINE_LINE_LEN ? body.slice(0, MAX_OUTLINE_LINE_LEN - 1) + "…" : body;
      const hit: OutlineHit = {
        line: sp.line,
        hash: lineHash(body),
        display,
        guards: guardStack.length > 0 ? [...guardStack] : undefined,
      };
      allHits.push(hit);
      if (usesCStyleComments) {
        const openedOnLine = cState.braceDepth > braceBefore;
        const hasSingleLineBody = !openedOnLine && body.includes("{") && body.includes("}");
        if (!hasSingleLineBody && !trimmed.startsWith("#")) {
          openBraces.push({ hit, targetDepth: braceBefore, opened: openedOnLine });
        }
      } else if (lang === "py") {
        openPyBlocks.push({ hit, indent: body.length - trimmed.length });
      }
    }
  }

  if (lang === "py" && openPyBlocks.length > 0) {
    let lastNonEmpty = totalLines;
    while (lastNonEmpty > 1 && spans.body(lastNonEmpty - 1).trim() === "") lastNonEmpty--;
    for (const ob of openPyBlocks) {
      if (lastNonEmpty > ob.hit.line) ob.hit.endLine = lastNonEmpty;
    }
  }

  // Identifier boundaries must be Unicode-aware so `数据` never matches inside `数据处理`.
  const identRe = new RegExp(`(?<![\\p{ID_Continue}$])${escapeRegExp(symbolName)}(?![\\p{ID_Continue}$])`, "u");
  const candidates: SymbolCandidate[] = [];
  for (const h of allHits) {
    // Match exact identifier in the declaration header (excluding trailing arguments when possible).
    const declHead = h.display.includes("(") ? h.display.slice(0, h.display.indexOf("(")) : h.display;
    const matchTarget = h.display.trimStart().startsWith("#define") ? h.display : declHead;
    if (identRe.test(matchTarget)) {
      candidates.push({
        name: symbolName,
        startLine: h.line,
        endLine: h.endLine ?? h.line,
        signature: h.display.trim(),
        guards: h.guards ?? [],
      });
    }
  }
  return candidates;
}

/**
 * Extract an exact symbol definition (with enclosing `#if/#ifdef` preprocessor guards for embedded C/C++).
 * Returns ALL candidates when overloaded or defined across multiple `#ifdef` branches — never silently picks one.
 */
export function extractSymbolView(
  text: string,
  filePath: string,
  symbolName: string,
  opts?: SymbolReadOptions,
): SymbolReadResult {
  const clean = stripLeadingBom(text);
  const maxBytes = opts?.maxBytes !== undefined ? Math.max(256, Math.floor(opts.maxBytes)) : DEFAULT_MAX_VIEW_BYTES;
  const candidates = extractSymbolCandidates(clean, filePath, symbolName);
  const encTag = opts?.encodingLabel ? ` · ${opts.encodingLabel}` : "";

  if (candidates.length === 0) {
    return {
      text: `[symbol: "${symbolName}" not found${encTag}. Use outline=true or grep to locate it.]`,
      found: false,
      candidates: [],
      truncated: false,
    };
  }

  if (candidates.length > 1) {
    const header = `[symbol: "${symbolName}" has ${candidates.length} candidates${encTag}; pass ranges=[[start,end]] to read a specific branch]`;
    const budget = Math.max(128, maxBytes - Buffer.byteLength(header, "utf8") - NOTICE_RESERVE_BYTES);
    const rows: string[] = [];
    let used = 0;
    let truncated = false;
    for (const c of candidates) {
      const guardStr = c.guards.length > 0 ? `  [guards: ${c.guards.join(" > ")}]` : "";
      const row = `L${c.startLine}..L${c.endLine}: ${c.signature}${guardStr}`;
      const b = Buffer.byteLength(row, "utf8") + 1;
      if (rows.length > 0 && used + b > budget) {
        truncated = true;
        break;
      }
      rows.push(row);
      used += b;
    }
    const extra = truncated ? `\n... (${candidates.length - rows.length} more candidates omitted)` : "";
    return {
      text: `${header}\n${rows.join("\n")}${extra}`,
      found: true,
      candidates,
      truncated,
    };
  }

  const c = candidates[0];
  const guardPrefix = c.guards.length > 0 ? `[guards: ${c.guards.join(" > ")}]\n` : "";
  const header = `[symbol: ${symbolName} L${c.startLine}..L${c.endLine}${encTag}]\n${guardPrefix}`;
  const rangeBudget = Math.max(256, maxBytes - Buffer.byteLength(header, "utf8"));
  const sliced = formatLineRanges(clean, [[c.startLine, c.endLine]], opts?.hashlines === true, rangeBudget);
  return {
    text: `${header}${sliced.text}`,
    found: true,
    candidates,
    startLine: c.startLine,
    endLine: c.endLine,
    truncated: sliced.truncated,
  };
}
