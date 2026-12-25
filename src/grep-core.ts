// Pure, Pi-independent multi-encoding ripgrep core shared by the Pi grep tool and enpin-mcp:
// - Runs per-encoding ripgrep passes (UTF-8 + encodable CJK families in zero-config mode, or all configured encodings).
// - Verifies matches against each file's classified encoding and deduplicates by file:line.
import { execFile, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { findNearestConfig, findNearestConfigSync, resolveFileRule, type FoundConfig } from "./config";
import { classifyFileWithRaw, type ClassifiedFile } from "./encoding/classify";
import { sameFileStamp, stampFromStat, type FileStamp } from "./encoding/file-stamp";
import { canEncodeAll, decodeToUtf8, isSingleByteEncoding, isStatefulEncoding, normalizeEncoding } from "./encoding/converter";
import { lineHash } from "./edit/hashline";
import { resolveEditPath } from "./edit/paths";

export interface GrepCursor {
  afterPath: string;
  afterLine: number;
}

function displayedPath(searchPath: string, isDir: boolean, file: string): string {
  if (isDir) {
    const rel = path.relative(searchPath, file);
    if (rel && rel !== ".." && !rel.startsWith(".." + path.sep)) return rel.replace(/\\/g, "/");
  }
  return path.basename(file);
}

const comparePagePath = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
  hashlines?: boolean;
  filesOnly?: boolean;
  page?: Partial<GrepCursor>;
}

export interface HeadTruncation {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

const DEFAULT_EXCLUDE_DIRS = [".git", ".svn", ".hg", "node_modules"];
const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
export const DEFAULT_GREP_MAX_BYTES = 50 * 1024;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function truncateLine(line: string, maxChars = GREP_MAX_LINE_LENGTH): { text: string; wasTruncated: boolean } {
  if (line.length <= maxChars) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

function truncateHead(content: string, opts?: { maxLines?: number; maxBytes?: number }): HeadTruncation {
  const maxLines = opts?.maxLines ?? 2000;
  const maxBytes = opts?.maxBytes ?? DEFAULT_GREP_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = content.split("\n");
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content, truncated: false, truncatedBy: null, totalLines, totalBytes,
      outputLines: totalLines, outputBytes: totalBytes, lastLinePartial: false,
      firstLineExceedsLimit: false, maxLines, maxBytes,
    };
  }
  const firstBytes = Buffer.byteLength(lines[0], "utf-8");
  if (firstBytes > maxBytes) {
    return {
      content: "", truncated: true, truncatedBy: "bytes", totalLines, totalBytes,
      outputLines: 0, outputBytes: 0, lastLinePartial: false,
      firstLineExceedsLimit: true, maxLines, maxBytes,
    };
  }
  const kept: string[] = [];
  let outputBytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const lineBytes = Buffer.byteLength(lines[i], "utf-8") + (i > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(lines[i]);
    outputBytes += lineBytes;
  }
  return {
    content: kept.join("\n"),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes,
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

let _rgCache: string | null | undefined;
let _rgPromise: Promise<string | null> | null = null;

function tryRg(cmd: string): boolean {
  try {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return !r.error && r.status === 0;
  } catch { return false; }
}

const tryRgAsync = (cmd: string): Promise<boolean> =>
  new Promise((resolve) => execFile(cmd, ["--version"], { windowsHide: true, timeout: 5000 }, (err) => resolve(!err)));

const esmRequire = createRequire(import.meta.url);

function piAgentRgCandidates(): string[] {
  const exe = process.platform === "win32" ? "rg.exe" : "rg";
  return [os.homedir(), process.env.USERPROFILE, process.env.HOME]
    .filter((h): h is string => Boolean(h))
    .map((h) => path.join(h, ".pi", "agent", "bin", exe));
}

function vscodeRgCandidates(): string[] {
  const dirs = ["@vscode/ripgrep"];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm", "node_modules", "@vscode", "ripgrep"));
  dirs.push(path.join(path.dirname(process.execPath), "node_modules", "@vscode", "ripgrep"));
  const bins: string[] = [];
  for (const dir of dirs) {
    try {
      const { rgPath } = esmRequire(dir);
      if (rgPath) bins.push(rgPath);
    } catch { /* next */ }
  }
  return bins;
}

function firstExecutableSync(paths: readonly string[]): string | null {
  for (const bin of paths) {
    if (!existsSync(bin)) continue;
    try { accessSync(bin, constants.X_OK); return bin; } catch { /* next */ }
  }
  return null;
}

async function firstExecutableAsync(paths: readonly string[]): Promise<string | null> {
  for (const bin of paths) {
    try { await access(bin, constants.X_OK); return bin; } catch { /* next */ }
  }
  return null;
}

export function findRg(): string | null {
  if (_rgCache !== undefined) return _rgCache;
  _rgCache = firstExecutableSync(piAgentRgCandidates()) ?? (tryRg("rg") ? "rg" : firstExecutableSync(vscodeRgCandidates()));
  return _rgCache;
}

/** Non-blocking ripgrep discovery used on async search paths; shares the cached path with findRg(). */
export async function findRgAsync(): Promise<string | null> {
  if (_rgCache) return _rgCache;
  if (!_rgPromise) {
    _rgPromise = (async () => {
      const found =
        (await firstExecutableAsync(piAgentRgCandidates())) ??
        ((await tryRgAsync("rg")) ? "rg" : await firstExecutableAsync(vscodeRgCandidates()));
      if (found) _rgCache = found;
      _rgPromise = null;
      return found;
    })();
  }
  return _rgPromise;
}


function isWindowsSpawnError(error: unknown): error is NodeJS.ErrnoException {
  return process.platform === "win32" && error instanceof Error &&
    (error as NodeJS.ErrnoException).syscall === "spawn";
}

async function verifiedWindowsPathFallback(preferred: string, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== "win32" || signal?.aborted) return null;
  const normalized = path.isAbsolute(preferred) ? path.normalize(preferred).toLowerCase() : "";
  const fileStamp = async (bin: string): Promise<FileStamp | undefined> => {
    try {
      const st = await stat(bin, { bigint: true });
      return st.isFile() ? stampFromStat(st) : undefined;
    } catch { return undefined; }
  };
  const failed = path.isAbsolute(preferred) ? await fileStamp(preferred) : undefined;
  const deadline = performance.now() + 1500;
  const candidates: string[] = [];
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    candidates.push(path.join(dir, "rg.exe"));
  }
  candidates.push(...vscodeRgCandidates());
  const seenCand = new Set<string>();
  for (const bin of candidates) {
    const key = path.normalize(bin).toLowerCase();
    if (key === normalized || seenCand.has(key)) continue;
    seenCand.add(key);
    const before = await fileStamp(bin);
    if (!before || (failed && before.dev === failed.dev && before.ino === failed.ino)) continue;
    const remaining = Math.ceil(deadline - performance.now());
    if (signal?.aborted || remaining <= 0) return null;
    let healthy = false;
    try {
      healthy = await new Promise<boolean>((resolve) =>
        execFile(bin, ["--version"], { windowsHide: true, timeout: Math.min(1000, remaining),
          maxBuffer: 8192, encoding: "utf8", signal }, (err, stdout) =>
          resolve(!err && /^ripgrep \d+\.\d+/i.test(stdout))));
    } catch (error) {
      if (!isWindowsSpawnError(error)) throw error;
    }
    if (!healthy || signal?.aborted) continue;
    const after = await fileStamp(bin);
    if (after && sameFileStamp(before, after)) {
      _rgCache = bin;
      return bin;
    }
  }
  return null;
}

export function resetRgCache(): void {
  _rgCache = undefined;
  _rgPromise = null;
}

const GB_SUPERSET = "GB18030";
const GB_FAMILY = new Set(["GBK", "GB2312", "GB_2312", "HZ-GB-2312", "CP936", "WINDOWS-936"]);
const ZERO_CONFIG_CJK = ["GB18030", "BIG5", "SHIFT_JIS", "EUC-KR", "EUC-JP"] as const;

const REGEX_META = /[\\^$.*+?()[\]{}|]/;
const REGEX_META_EXCEPT_PIPE = /[\\^$.*+?()[\]{}]/;

/**
 * If `pattern` is either a fixed literal or a pure top-level alternation of non-empty literals (`A|B|C` with no other
 * regex metacharacters), return its literal branches; otherwise return null.
 * Mathematically sound: `A|B` matches a line iff at least one literal branch matches it.
 */
function extractLiteralBranches(pattern: string, literal: boolean | undefined): string[] | null {
  if (literal) return [pattern];
  if (!REGEX_META.test(pattern)) return [pattern];
  if (!REGEX_META_EXCEPT_PIPE.test(pattern) && pattern.includes("|")) {
    const parts = pattern.split("|");
    if (parts.every((p) => p.length > 0)) return parts;
  }
  return null;
}

function canEncodeCaselessNonAscii(branch: string, enc: string): boolean {
  let caselessNonAscii = "";
  for (const ch of branch) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f && ch.toLowerCase() === ch.toUpperCase()) {
      caselessNonAscii += ch;
    }
  }
  return caselessNonAscii.length === 0 || canEncodeAll(caselessNonAscii, enc);
}

export function buildEncodingPasses(found: FoundConfig | null, pattern: string, regex = false, ignoreCase = false): string[] {
  const passes = ["UTF-8"];
  const hasNonAscii = /[^\x00-\x7f]/.test(pattern);
  const literalBranches = extractLiteralBranches(pattern, !regex);
  // ASCII k/s have non-ASCII simple-fold equivalents (U+212A, U+017F) that an ASCII-only byte pass misses.
  const foldSensitive = ignoreCase && /[kKsS]/.test(pattern);
  // Plain ASCII words and pure-ASCII literal alternations (`foo|bar|baz`) are byte-identical across UTF-8 and
  // every CJK encoding (and ripgrep auto-detects UTF-16 BOM on the UTF-8 pass); non-ASCII lines are verified
  // against each file's decoded lines in `trusted()`.
  if (literalBranches !== null && !hasNonAscii && !foldSensitive) return passes;
  // Only restrict legacy passes to fold-capable encodings when the pattern is a pure-ASCII literal/alternation
  // (which otherwise would have run a single UTF-8 pass). Regexes with metacharacters still need full CJK passes.
  const foldOnly = literalBranches !== null && !hasNonAscii && foldSensitive;
  const foldChars = `${/[kK]/.test(pattern) ? "\u212A" : ""}${/[sS]/.test(pattern) ? "\u017F" : ""}`;
  const canEncodeAnyFold = (enc: string) => [...foldChars].some((ch) => canEncodeAll(ch, enc));
  if (!found) {
    if (!hasNonAscii && !foldOnly) {
      // Actual regex with metacharacters (e.g. `TODO.*fix` or `status.*ok`) needs all zero-config CJK passes.
      passes.push(...ZERO_CONFIG_CJK);
      return passes;
    }
    for (const enc of ZERO_CONFIG_CJK) {
      if (foldOnly ? canEncodeAnyFold(enc) : isEncodingPassPossible(pattern, enc, !regex)) passes.push(enc);
    }
    if (passes.length === 1 && !foldOnly) passes.push(GB_SUPERSET);
    return passes;
  }
  const { config } = found;
  const declared = new Set<string>();
  const add = (name: string | undefined | null, forced = false) => {
    if (!name) return;
    let n: string | null = null;
    try { n = normalizeEncoding(name); } catch { n = null; }
    if (!n || n.toUpperCase() === "UTF-8") return;
    if (isSingleByteEncoding(n)) {
      if (!forced || (literalBranches !== null && !literalBranches.some((b) => canEncodeAll(b, n!)))) return;
    }
    declared.add(n.toUpperCase());
  };
  add(config.sourceEncoding);
  add(config.writeEncoding);
  for (const c of config.autoCandidates ?? []) add(c);
  for (const ov of config.overrides ?? []) {
    add(ov.encoding, ov.force === true);
    add(ov.writeEncoding, ov.force === true);
    for (const c of ov.autoCandidates ?? []) add(c);
  }
  const hasSuperset = declared.has(GB_SUPERSET);
  for (const enc of [...declared].sort()) {
    if (hasSuperset && GB_FAMILY.has(enc)) continue;
    if (foldOnly && !canEncodeAnyFold(enc)) continue;
    passes.push(enc);
  }
  return passes;
}

function isEncodingPassPossible(pattern: string, enc: string, literal: boolean | undefined): boolean {
  if (enc.toUpperCase() === "UTF-8") return true;
  const branches = extractLiteralBranches(pattern, literal);
  if (!branches) return true;
  return branches.some((b) => canEncodeCaselessNonAscii(b, enc));
}

function rgEncodingLabel(encoding: string): string | null {
  const up = encoding.toUpperCase();
  if (up === "UTF-8" || up === "UTF8") return null;
  return encoding.toLowerCase();
}

interface RawMatch {
  file: string;
  line: number;
  text: string | undefined;
  encoding: string;
  asciiLine?: boolean;
  rgTextTrusted?: boolean;
}

const ASCII_LINE = /^[\x00-\x7f]*$/;
const PUA_OR_VERTICAL = /[\ue000-\uf8ff\ufe10-\ufe19\ufffd]/;

const STDIN_PATTERN_THRESHOLD = 4000;
const FATAL_RG_STDERR_RE = /regex parse error|error parsing glob|unknown encoding|unsupported encoding|unrecognized|invalid value|flag .* requires/i;

function buildRgArgs(input: GrepInput, encoding: string, searchPath: string): { args: string[]; stdinPattern: string | null } {
  const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
  const enc = rgEncodingLabel(encoding);
  if (enc) args.push("--encoding", enc);
  if (input.ignoreCase) args.push("--ignore-case");
  if (input.literal) args.push("--fixed-strings");
  if (input.glob) args.push("--glob", input.glob);
  for (const d of DEFAULT_EXCLUDE_DIRS) args.push("--glob", `!**/${d}/**`);
  // Avoid Windows CreateProcessW / shim command-line length failures on large alternation patterns.
  const useStdinPattern =
    input.pattern.length > STDIN_PATTERN_THRESHOLD &&
    !input.pattern.includes("\n") &&
    !input.pattern.includes("\r") &&
    !input.pattern.includes("\0");
  if (useStdinPattern) {
    args.push("-f", "-", "--", searchPath);
    return { args, stdinPattern: input.pattern };
  }
  args.push("--", input.pattern, searchPath);
  return { args, stdinPattern: null };
}

export interface GrepPassFailure {
  readonly encoding: string;
  readonly error: string;
}

export interface GrepDetails {
  truncation?: HeadTruncation;
  matchLimitReached?: number;
  linesTruncated?: boolean;
  searchedWith?: string[];
  skippedPasses?: string[];
  failedPasses?: GrepPassFailure[];
  status?: "ok" | "partial" | "failed";
  nextCursor?: GrepCursor;
}

function runRgPass(
  rg: string,
  args: string[],
  stdinPattern: string | null,
  isDir: boolean,
  limit: number,
  accept: (match: RawMatch) => boolean,
  signal?: AbortSignal,
  stop?: AbortSignal,
): Promise<{ matches: RawMatch[]; error: string | null; hitLimit: boolean; binaryFailed: boolean }> {
  return new Promise((resolve, reject) => {
    const matches: RawMatch[] = [];
    let stderr = "";
    let hitLimit = false;
    let settled = false;
    const stopNow = () => { hitLimit = true; child.kill(); };
    let spawned = false;
    let sawMatchEvent = false;
    let sawScanEvent = false;
    const done = (error: string | null, abnormal = false) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      stop?.removeEventListener("abort", stopNow);
      const binaryFailed = abnormal && !sawMatchEvent && !hitLimit && !signal?.aborted && !stop?.aborted;
      resolve({ matches, error, hitLimit, binaryFailed });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rg, args, {
        stdio: [stdinPattern !== null ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      if (!isWindowsSpawnError(error)) throw error;
      resolve({ matches, error: error.message, hitLimit, binaryFailed: !signal?.aborted && !stop?.aborted });
      return;
    }
    if (stdinPattern !== null && child.stdin) {
      child.stdin.on("error", () => { /* child may exit early on bad flags or match limit */ });
      try {
        child.stdin.end(`${stdinPattern}\n`, "utf8");
      } catch { /* ignore closing pipe */ }
    }
    const abort = () => child.kill();
    const processLine = (line: string): boolean => {
      if (!line || settled || hitLimit || signal?.aborted) return false;
      let ev: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
      try { ev = JSON.parse(line); } catch { return true; }
      if (ev.type === "begin" || ev.type === "summary") {
        sawScanEvent = true;
        return true;
      }
      if (ev.type !== "match") return true;
      sawMatchEvent = true;
      sawScanEvent = true;
      const match: RawMatch = {
        file: ev.data?.path?.text ?? "",
        line: ev.data?.line_number as number,
        text: ev.data?.lines?.text,
        encoding: "",
      };
      try {
        if (!accept(match)) return true;
      } catch (err) {
        settled = true;
        signal?.removeEventListener("abort", abort);
        stop?.removeEventListener("abort", stopNow);
        child.kill();
        reject(err);
        return false;
      }
      matches.push(match);
      if (limit > 0 && matches.length >= limit) {
        hitLimit = true;
        child.kill();
        return false;
      }
      return true;
    };
    let carry = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (settled || hitLimit || signal?.aborted) return;
      const text = carry ? carry + chunk : chunk;
      carry = "";
      let pos = 0;
      for (;;) {
        const nl = text.indexOf("\n", pos);
        if (nl < 0) { carry = text.slice(pos); break; }
        const line = text.slice(pos, nl);
        pos = nl + 1;
        if (!processLine(line)) return;
      }
    });
    child.stdout?.on("end", () => {
      if (carry) {
        const tail = carry;
        carry = "";
        processLine(tail);
      }
    });
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("spawn", () => { spawned = true; });
    child.on("error", (e) => {
      if (hitLimit || stop?.aborted || signal?.aborted) {
        done(null, false);
      } else {
        done(e.message, !spawned);
      }
    });
    child.on("close", (code) => {
      if (hitLimit || stop?.aborted || signal?.aborted) {
        done(null, false);
        return;
      }
      // Ripgrep exits with code 2 when a directory walk encounters an unreadable/locked file or
      // broken symlink (common on Windows NTFS) even though it scanned the rest of the tree.
      const nonFatalWalkError = code === 2 && isDir && sawScanEvent && !FATAL_RG_STDERR_RE.test(stderr);
      const ok = code === 0 || code === 1 || nonFatalWalkError;
      done(ok ? null : stderr.trim() || `rg exited with code ${code}`, !ok && code !== 2);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    stop?.addEventListener("abort", stopNow, { once: true });
    if (stop?.aborted) stopNow();
  });
}

/** Decode policy of one hit under the configuration nearest to it (already resolved by the caller). */
function ruleContextFor(abs: string, found: FoundConfig | null) {
  // The nearest configuration to the hit decides its decode policy: a nested .enpin.json overrides
  // the search root's declaration for the files under it, exactly as read does for the same file.
  if (!found) return null;
  const rule = resolveFileRule(abs, found);
  return {
    sourceEncoding: rule.sourceEncoding,
    autoCandidates: rule.autoCandidates,
    force: rule.force,
    preferSourceOverUtf8: rule.preferSourceOverUtf8,
  };
}

function sameDecodeFamily(vEncoding: string, passEncoding: string): boolean {
  const a = normalizeEncoding(vEncoding);
  const b = normalizeEncoding(passEncoding);
  if (!a || !b) return false;
  const up = (x: string) => x.toUpperCase();
  if (up(a) === up(b)) return true;
  return (up(a) === GB_SUPERSET && GB_FAMILY.has(up(b))) || (up(b) === GB_SUPERSET && GB_FAMILY.has(up(a)));
}

export interface SearchResult {
  text: string;
  details: GrepDetails;
  searchedWith: string[];
  skippedPasses: string[];
  failedPasses: GrepPassFailure[];
  status: "ok" | "partial" | "failed";
  error?: string;
}

export async function searchFiles(rootAbs: string, input: GrepInput, signal?: AbortSignal): Promise<SearchResult | null> {
  const rg = await findRgAsync();
  if (!rg) return null;
  return searchWithRg(rg, rootAbs, input, signal, process.platform === "win32");
}

async function searchWithRg(rg: string, rootAbs: string, input: GrepInput, signal: AbortSignal | undefined,
                            mayFallback: boolean, originalFailure?: SearchResult): Promise<SearchResult | null> {
  // Propagate path-resolution and ENOENT/EACCES errors directly instead of returning null (which
  // callers cannot distinguish from a missing ripgrep binary and misreport as SEARCH_ENGINE_FAILED).
  const searchPath = resolveEditPath(input.path || ".", rootAbs);
  const isDir = (await stat(searchPath)).isDirectory();
  const found = await findNearestConfig(isDir ? searchPath : path.dirname(searchPath));

  const allPasses = buildEncodingPasses(found, input.pattern, !input.literal, input.ignoreCase === true);
  const passes = allPasses.filter((enc) => isEncodingPassPossible(input.pattern, enc, input.literal));
  const page = input.page;
  const effectiveLimit = page ? Math.max(1, Math.min(100, Math.floor(input.limit ?? DEFAULT_LIMIT))) : Math.max(1, input.limit ?? DEFAULT_LIMIT);
  // Displayed (relative) paths are computed once per file instead of once per sort comparison.
  const shownPaths = new Map<string, string>();
  const showPath = (file: string): string => {
    let shown = shownPaths.get(file);
    if (shown === undefined) {
      shown = displayedPath(searchPath, isDir, file);
      shownPaths.set(file, shown);
    }
    return shown;
  };
  const compareMatches = (a: RawMatch, b: RawMatch) => comparePagePath(showPath(a.file), showPath(b.file)) || a.line - b.line;
  const filesOnly = input.filesOnly === true;
  const collected: RawMatch[] = [];
  const seen = new Set<string>();
  const matchedFiles = new Set<string>();
  const used: string[] = [];
  const skipped: string[] = [];
  const failedPasses: GrepPassFailure[] = [];

  const MAX_RAW_CACHE_BYTES = 16 * 1024 * 1024;
  const MAX_SINGLE_RAW_BYTES = 4 * 1024 * 1024;
  const rawCache = new Map<string, { raw: Buffer; stamp: FileStamp | null }>();
  let rawCacheBytes = 0;
  const stashRaw = (abs: string, raw: Buffer, stamp: FileStamp | null) => {
    if (raw.length > MAX_SINGLE_RAW_BYTES) return;
    const prev = rawCache.get(abs);
    if (prev) { rawCacheBytes -= prev.raw.length; rawCache.delete(abs); }
    while (rawCacheBytes + raw.length > MAX_RAW_CACHE_BYTES && rawCache.size > 0) {
      const oldestKey = rawCache.keys().next().value!;
      rawCacheBytes -= rawCache.get(oldestKey)!.raw.length;
      rawCache.delete(oldestKey);
    }
    rawCache.set(abs, { raw, stamp });
    rawCacheBytes += raw.length;
  };
  const takeRaw = (abs: string, stamp: FileStamp | null): Buffer | undefined => {
    const cached = rawCache.get(abs);
    if (!cached) return undefined;
    rawCache.delete(abs);
    rawCacheBytes -= cached.raw.length;
    if (stamp && cached.stamp && !sameFileStamp(stamp, cached.stamp)) return undefined;
    return cached.raw;
  };
  // Classifications resolved during this search, keyed by absolute path (see classifyHit).
  const classifiedHits = new Map<string, ClassifiedFile | null>();
  // One search is one snapshot: the walk up the directory tree repeats once per directory and the override
  // matching once per file, instead of once per non-ASCII hit line, which blocked the loop that drains rg.
  const nearestByDir = new Map<string, FoundConfig | null>();
  const ruleContexts = new Map<string, ReturnType<typeof ruleContextFor> | null>();
  const ruleContextOnce = (abs: string) => {
    let ctx = ruleContexts.get(abs);
    if (ctx === undefined) {
      const dir = path.dirname(abs);
      let nearest = nearestByDir.get(dir);
      if (nearest === undefined) {
        nearest = findNearestConfigSync(dir);
        nearestByDir.set(dir, nearest);
      }
      ctx = ruleContextFor(abs, nearest);
      ruleContexts.set(abs, ctx);
    }
    return ctx;
  };
  const classifyHit = (abs: string): ClassifiedFile | null => {
    // One search is one snapshot: every non-ASCII hit line of a file would otherwise repeat the stat probe,
    // directory walk and classification of the same path, blocking the event loop that drains rg's output.
    const memo = classifiedHits.get(abs);
    if (memo !== undefined) return memo;
    let res: ClassifiedFile;
    try {
      res = classifyFileWithRaw(abs, ruleContextOnce(abs), { exhaustive: false });
    } catch {
      // Transient ENOENT/EBUSY/EPERM on a file removed or locked mid-search must not abort the whole grep.
      classifiedHits.set(abs, null);
      return null;
    }
    if (res.raw) stashRaw(abs, res.raw, res.stamp);
    // The memo keeps the verdict only; raw bytes stay solely under the bounded rawCache budget.
    const hit = res.verdict.kind === "binary" || res.verdict.kind === "unknown" ? null : { ...res, raw: null };
    classifiedHits.set(abs, hit);
    return hit;
  };
  const verdictFor = (abs: string) => classifyHit(abs)?.verdict ?? null;
  let source: LineSource | null = null;
  const sourceFor = (abs: string): LineSource | null => {
    if (source && source.abs === abs) return source;
    const hit = classifyHit(abs);
    if (!hit) return null;
    source = lineSourceFor(abs, hit.verdict.encoding, takeRaw(abs, hit.stamp), hit.stamp);
    return source;
  };

  const literalBranches = extractLiteralBranches(input.pattern, input.literal);
  const literalBranchesLower = literalBranches && input.ignoreCase ? literalBranches.map((b) => b.toLowerCase()) : null;
  const treatAsLiteral = literalBranches !== null;
  const literalHitsLine = (line: string): boolean => {
    if (!literalBranches) return false;
    if (literalBranchesLower) {
      const lower = line.toLowerCase();
      return literalBranchesLower.some((b) => lower.includes(b));
    }
    return literalBranches.some((b) => line.includes(b));
  };

  const trusted = (abs: string, m: RawMatch): boolean => {
    if (m.text !== undefined && ASCII_LINE.test(m.text)) {
      m.asciiLine = true;
      return true;
    }
    const v = verdictFor(abs);
    if (!v) return false;
    if (m.encoding === "UTF-8" && (v.kind === "utf16le" || v.kind === "utf16be")) {
      if (m.text !== undefined && !m.text.includes("\ufffd")) m.rgTextTrusted = true;
      return true;
    }
    if (v.kind === "ascii" || sameDecodeFamily(v.encoding, m.encoding)) {
      if (m.text !== undefined) {
        const exactCodec = v.kind === "utf8" || v.kind === "utf8-bom" || v.kind === "ascii";
        if (exactCodec ? !m.text.includes("\ufffd") : !PUA_OR_VERTICAL.test(m.text)) {
          m.rgTextTrusted = true;
        }
      }
      return true;
    }
    if (isUtf16Or32Encoding(v.encoding) || isUtf16Or32Encoding(m.encoding)) return false;
    if (!treatAsLiteral) return false;
    const line = sourceFor(abs)?.text(m.line);
    return line !== undefined && literalHitsLine(line);
  };

  const full = new AbortController();
  let accepted = 0;
  // Set only when a verified matching file beyond `effectiveLimit` is seen; exactly `effectiveLimit`
  // matching files is not truncation.
  let sawFileBeyondLimit = false;
  let binaryFailures = 0;
  await Promise.all(passes.map(async (enc) => {
    if (signal?.aborted) return;
    const passKeys = new Set<string>();
    const passStop = new AbortController();
    const onFull = () => passStop.abort();
    full.signal.addEventListener("abort", onFull, { once: true });
    if (full.signal.aborted) passStop.abort();
    const pageMatches: RawMatch[] = [];
    const passLimit = filesOnly || page ? 0 : effectiveLimit;
    const { args: rgArgs, stdinPattern } = buildRgArgs(input, enc, searchPath);
    const { matches, error, binaryFailed } = await runRgPass(rg, rgArgs, stdinPattern, isDir, passLimit, (match) => {
      if (signal?.aborted || !match.file || typeof match.line !== "number") return false;
      match.file = path.resolve(searchPath, match.file);
      if (page) {
        const order = page.afterPath === undefined ? 1 : comparePagePath(showPath(match.file), page.afterPath);
        if (order < 0 || (order === 0 && match.line <= (page.afterLine ?? 0))) return false;
        const cursor = pageMatches.findIndex((other) => compareMatches(other, match) >= 0);
        if (cursor < 0 && pageMatches.length > effectiveLimit) return false;
        if (cursor >= 0 && compareMatches(pageMatches[cursor], match) === 0) return false;
        match.encoding = enc;
        if (!trusted(match.file, match)) return false;
        pageMatches.splice(cursor < 0 ? pageMatches.length : cursor, 0, match);
        if (pageMatches.length > effectiveLimit + 1) pageMatches.pop();
        return false;
      }
      if (!filesOnly && accepted >= effectiveLimit) {
        return false;
      }
      match.encoding = enc;
      const key = `${match.file}:${match.line}`;
      if (seen.has(key) || passKeys.has(key) || !trusted(match.file, match)) return false;
      if (filesOnly && !matchedFiles.has(match.file) && matchedFiles.size >= effectiveLimit) {
        // Checked after verification so pseudo-hits from other encoding passes never raise the limit notice.
        sawFileBeyondLimit = true;
        passStop.abort();
        return false;
      }
      passKeys.add(key);
      seen.add(key);
      if (filesOnly) matchedFiles.add(match.file);
      else if (++accepted >= effectiveLimit) full.abort();
      return true;
    }, signal, passStop.signal);
    full.signal.removeEventListener("abort", onFull);
    if (error) {
      if (binaryFailed) binaryFailures++;
      failedPasses.push({ encoding: enc, error });
      skipped.push(`${enc}（${error.slice(0, 60)}）`);
      for (const key of passKeys) seen.delete(key);
      if (!filesOnly) accepted -= passKeys.size;
      return;
    }
    used.push(enc);
    for (const match of page ? pageMatches : matches) collected.push(match);
  }));
  const passOrder = (a: string, b: string) => passes.indexOf(a) - passes.indexOf(b);
  used.sort(passOrder);
  skipped.sort(passOrder);
  failedPasses.sort((a, b) => passOrder(a.encoding, b.encoding));

  if (used.length === 0 && failedPasses.length > 0 && !signal?.aborted) {
    const primaryError = failedPasses[0].error;
    const failure: SearchResult = {
      text: `[GREP_FAILED] Search failed across all encoding passes (${failedPasses.map((f) => f.encoding).join(", ")}): ${primaryError}`,
      details: { searchedWith: used, skippedPasses: skipped, failedPasses, status: "failed" },
      searchedWith: used,
      skippedPasses: skipped,
      failedPasses,
      status: "failed",
      error: primaryError,
    };
    // Don't retry successful, partial, non-matching or normal rg status-2 outcomes.
    if (binaryFailures > 0 && binaryFailures === passes.length) {
      if (originalFailure) return originalFailure;
      if (mayFallback) {
        const alternate = await verifiedWindowsPathFallback(rg, signal);
        if (alternate && !signal?.aborted) {
          return (await searchWithRg(alternate, rootAbs, input, signal, false, failure)) ?? failure;
        }
      }
    }
    return failure;
  }

  const emitHashlines = input.hashlines !== undefined ? input.hashlines : found?.config.hashlines === true;
  const pageResults = page
    ? collected.sort(compareMatches).filter((match, i) => i === 0 || compareMatches(collected[i - 1], match) !== 0).slice(0, effectiveLimit + 1)
    : collected;
  return formatLikeBuiltin(searchPath, isDir, pageResults, effectiveLimit, input, used, skipped, failedPasses, {
    text: (abs, line) => sourceFor(abs)?.text(line),
    count: (abs) => sourceFor(abs)?.count ?? 0,
  }, emitHashlines, filesOnly && sawFileBeyondLimit);
}

function formatLikeBuiltin(
  searchPath: string,
  isDir: boolean,
  matches: RawMatch[],
  effectiveLimit: number,
  input: GrepInput,
  used: string[],
  skipped: string[],
  failedPasses: GrepPassFailure[],
  lines: { text(abs: string, line: number): string | undefined; count(abs: string): number },
  emitHashlines = false,
  filesLimitReached = false,
): SearchResult {
  const status: "ok" | "partial" = failedPasses.length > 0 ? "partial" : "ok";
  const partialNotice = failedPasses.length > 0
    ? `Warning: ${failedPasses.length} encoding pass(es) failed (${failedPasses.map((f) => `${f.encoding}: ${f.error.slice(0, 80)}`).join("; ")})`
    : null;
  const details: SearchResult["details"] = {
    status,
    ...(failedPasses.length > 0 ? { failedPasses } : {}),
  };
  if (matches.length === 0) {
    const text = partialNotice ? `No matches found\n\n[${partialNotice}]` : "No matches found";
    return { text, details, searchedWith: used, skippedPasses: skipped, failedPasses, status };
  }
  // Byte-order path comparison keeps non-paged, paged and filesOnly rows in one deterministic order
  // that also matches the Rust engine, independent of the host locale. Displayed paths and their byte keys
  // are computed once per file instead of twice per comparison.
  const relPaths = new Map<string, string>();
  const formatPath = (file: string): string => {
    let rel = relPaths.get(file);
    if (rel === undefined) {
      rel = displayedPath(searchPath, isDir, file);
      relPaths.set(file, rel);
    }
    return rel;
  };
  const pathKeys = new Map<string, Buffer>();
  const pathKey = (rel: string): Buffer => {
    let key = pathKeys.get(rel);
    if (key === undefined) {
      key = Buffer.from(rel);
      pathKeys.set(rel, key);
    }
    return key;
  };
  if (!input.page) matches.sort((a, b) => Buffer.compare(pathKey(formatPath(a.file)), pathKey(formatPath(b.file))) || a.line - b.line);
  if (input.filesOnly) {
    const counts = new Map<string, number>();
    for (const m of matches) {
      const rel = formatPath(m.file);
      counts.set(rel, (counts.get(rel) ?? 0) + 1);
    }
    const rows = [...counts.entries()].sort((a, b) => Buffer.compare(pathKey(a[0]), pathKey(b[0]))).map(([rel, n]) => `${rel} (${n})`);
    const truncation = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
    let output = truncation.content;
    const notices: string[] = [];
    if (filesLimitReached) {
      notices.push(`${effectiveLimit} files limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
      details.matchLimitReached = effectiveLimit;
    }
    if (truncation.truncated) {
      notices.push(`${formatSize(DEFAULT_GREP_MAX_BYTES)} limit reached`);
      details.truncation = truncation;
    }
    if (partialNotice) notices.push(partialNotice);
    if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
    return { text: output, details, searchedWith: used, skippedPasses: skipped, failedPasses, status };
  }
  const contextValue = input.context && input.context > 0 ? input.context : 0;
  let linesTruncated = false;
  const outputLines: string[] = [];
  let totalBytes = 0;
  let totalLines = 0;
  const appendLine = (line: string) => {
    if (totalBytes <= DEFAULT_GREP_MAX_BYTES) outputLines.push(line);
    totalBytes += Buffer.byteLength(line) + (totalLines ? 1 : 0);
    totalLines++;
    for (let pos = line.indexOf("\n"); pos !== -1; pos = line.indexOf("\n", pos + 1)) totalLines++;
  };
  const formatHit = (rel: string, lineNum: number, rawLine: string, truncatedText: string, isMatch: boolean) => {
    if (emitHashlines) {
      const cleanLine = lineNum === 1 && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
      const cleanDisplay = lineNum === 1 && truncatedText.charCodeAt(0) === 0xfeff ? truncatedText.slice(1) : truncatedText;
      const h = lineHash(cleanLine);
      return isMatch ? `${rel}:${lineNum}:${h}| ${cleanDisplay}` : `${rel}-${lineNum}-${h}| ${cleanDisplay}`;
    }
    return isMatch ? `${rel}:${lineNum}: ${truncatedText}` : `${rel}-${lineNum}- ${truncatedText}`;
  };
  for (const m of input.page ? matches.slice(0, effectiveLimit) : matches) {
    const plainPath = formatPath(m.file);
    const rel = input.page ? plainPath.replace(/\r/g, "\\r").replace(/\n/g, "\\n") : plainPath;
    if (contextValue === 0) {
      const lineText = m.asciiLine || m.rgTextTrusted ? m.text! : lines.text(m.file, m.line) ?? m.text ?? "";
      const sanitized = lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
      const { text: t, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      appendLine(formatHit(rel, m.line, sanitized, input.page ? t.replace(/\n/g, "\\n") : t, true));
      continue;
    }
    const total = lines.count(m.file);
    if (!total) {
      const ownRaw = m.asciiLine ? m.text!.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "") : undefined;
      const own = ownRaw !== undefined ? truncateLine(ownRaw) : undefined;
      appendLine(own ? formatHit(rel, m.line, ownRaw!, own.text, true) : `${rel}:${m.line}: (unable to read file)`);
      if (own?.wasTruncated) linesTruncated = true;
      continue;
    }
    const start = Math.max(1, m.line - contextValue);
    const end = Math.min(total, m.line + contextValue);
    for (let cur = start; cur <= end; cur++) {
      const sanitized = (lines.text(m.file, cur) ?? "").replace(/\r/g, "");
      const { text: t, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      appendLine(formatHit(rel, cur, sanitized, t, cur === m.line));
    }
  }
  const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  if (truncation.truncated) {
    truncation.totalBytes = totalBytes;
    truncation.totalLines = totalLines;
  }
  let output = truncation.content;
  const notices: string[] = [];
  if (input.page && !partialNotice && truncation.outputLines > 0 && truncation.outputLines < matches.length) {
    const last = matches[truncation.outputLines - 1];
    details.nextCursor = { afterPath: formatPath(last.file), afterLine: last.line };
    notices.push(`Continue with page=${JSON.stringify(details.nextCursor)}`);
  } else if (!input.page && matches.length >= effectiveLimit) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_GREP_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (partialNotice) notices.push(partialNotice);
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
  return { text: output, details, searchedWith: used, skippedPasses: skipped, failedPasses, status };
}

interface LineSource {
  abs: string;
  encoding: string;
  stamp: FileStamp | null;
  count: number;
  text(line: number): string | undefined;
}

const WHOLE_DECODE_LIMIT = 64 * 1024;
const WHOLE_DECODE_AFTER = 64;

function lineSourceFor(abs: string, encoding: string, preloadedRaw?: Buffer, stamp: FileStamp | null = null): LineSource | null {
  let raw: Buffer;
  if (preloadedRaw) raw = preloadedRaw;
  else { try { raw = readFileSync(abs); } catch { return null; } }
  const whole = (): LineSource | null => {
    try {
      const rows = decodeToUtf8(raw, encoding).split("\n");
      return { abs, encoding, stamp, count: rows.length, text: (line) => rows[line - 1] };
    } catch { return null; }
  };
  if (raw.length <= WHOLE_DECODE_LIMIT || isUtf16Or32Encoding(encoding) || isStatefulEncoding(encoding)) return whole();
  const starts: number[] = [0];
  for (let i = 0; i < raw.length; i++) if (raw[i] === 0x0a) starts.push(i + 1);
  let requests = 0;
  let rows: string[] | null = null;
  return {
    abs, encoding, stamp, count: starts.length,
    text: (line) => {
      const from = starts[line - 1];
      if (from === undefined) return undefined;
      if (rows) return rows[line - 1];
      const to = starts[line] ?? raw.length;
      const decoded = decodeToUtf8(raw.subarray(from, to), encoding);
      if (++requests >= WHOLE_DECODE_AFTER) {
        try { rows = decodeToUtf8(raw, encoding).split("\n"); } catch { /* Keep range decoding. */ }
      }
      return decoded.endsWith("\n") ? decoded.slice(0, -1) : decoded;
    },
  };
}

function isUtf16Or32Encoding(encoding: string): boolean {
  try {
    const norm = normalizeEncoding(encoding).toUpperCase();
    return norm.startsWith("UTF-16") || norm.startsWith("UTF-32");
  } catch { return false; }
}
