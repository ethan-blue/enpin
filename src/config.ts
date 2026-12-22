// Configuration loader, validator, and zero-config sibling inference (.enpin.json).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import micromatch from "micromatch";
import { normalizePathKey } from "./path-key";
import {
  UnsupportedEncodingError,
  isGBEncoding,
  isSingleByteEncoding,
  isStatefulEncoding,
  isSupportedEncoding,
  normalizeEncoding,
} from "./encoding/converter";
import { classifyBuffer, decideFamilyFromBuffers, DEFAULT_AUTO_CANDIDATES, exactRoundTrip, familyOf, preferFamily, quickKind, type Verdict } from "./encoding/classify";
import { fileStampKey, sameFileStamp, stampFromStat, type FileStamp } from "./encoding/file-stamp";
import { detectLineEndingKind, type LineEndingStyle } from "./encoding/line-endings";

export const CONFIG_FILENAME = ".enpin.json";

function resolveConfigPathSync(dir: string): { path: string; stamp: FileStamp } | null {
  for (const name of [CONFIG_FILENAME, ".pi-charset.json"]) {
    const p = path.join(dir, name);
    try {
      // `throwIfNoEntry: false` reports a missing file as undefined instead of building an Error for every probe.
      const st = statSync(p, { bigint: true, throwIfNoEntry: false });
      if (st) return { path: p, stamp: stampFromStat(st) };
    } catch { return null; }
  }
  return null;
}

async function resolveConfigPath(dir: string): Promise<{ path: string; stamp: FileStamp } | null> {
  for (const name of [CONFIG_FILENAME, ".pi-charset.json"]) {
    const p = path.join(dir, name);
    try { return { path: p, stamp: stampFromStat(await stat(p, { bigint: true })) }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
  }
  return null;
}

export type ReadStrategy = "auto" | "config";
export type UnmappableStrategy = "error" | "escape" | "drop-to-gb18030";
export type NewFileLineEnding = "CRLF" | "LF";
export type ShellGuardMode = "block" | "warn" | "off";
export type LocaleMode = "auto" | "en" | "zh-CN";
/** Write durability tier: "strict" (default; sync before rename) or "write-through" (direct-to-storage writes). */
export type DurabilityMode = "strict" | "write-through";

/** Resolve active diagnostic/UI locale ("en" or "zh-CN"). Defaults to "zh-CN" unless configured or ENPIN_LOCALE=en. */
export function resolveLocale(locale?: LocaleMode): "en" | "zh-CN" {
  if (locale === "en" || locale === "zh-CN") return locale;
  const env = ((process.env.ENPIN_LOCALE ?? process.env.PI_CHARSET_LOCALE) ?? "").trim().toLowerCase();
  if (env === "en" || env.startsWith("en-") || env.startsWith("en_")) return "en";
  if (env === "zh" || env.startsWith("zh-") || env.startsWith("zh_")) return "zh-CN";
  return "zh-CN";
}

function normalizeNewFileLineEnding(raw: unknown, where: string, warnings: string[]): NewFileLineEnding | undefined {
  if (raw === undefined) return undefined;
  if (raw === "CRLF" || raw === "LF") return raw;
  warnings.push(`${where}: newFileLineEnding 只接受 "CRLF"/"LF"，收到 ${JSON.stringify(raw)}，已忽略`);
  return undefined;
}

const DURABILITY_WRITE_THROUGH_LABELS = new Set(["write-through", "write_through", "normal", "balanced"]);
const DURABILITY_STRICT_LABELS = new Set(["strict", "fsync", "sync_all"]);

/**
 * Canonicalize a durability tier exactly like the Rust core: trim + lowercase, accept the documented
 * aliases, and drop anything else with a warning (null counts as unset, mirroring serde `Option`).
 */
function normalizeDurability(raw: unknown, where: string, warnings: string[]): DurabilityMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  const label = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (DURABILITY_STRICT_LABELS.has(label)) return "strict";
  if (DURABILITY_WRITE_THROUGH_LABELS.has(label)) return "write-through";
  warnings.push(`${where}: durability 只接受 "strict"/"write-through"，收到 ${JSON.stringify(raw)}，已忽略`);
  return undefined;
}

/** Process-wide default tier from ENPIN_DURABILITY; only write-through aliases downgrade, anything else keeps "strict". */
export function durabilityFromEnv(): DurabilityMode {
  const raw = ((process.env.ENPIN_DURABILITY ?? process.env.PI_CHARSET_DURABILITY) ?? "").trim().toLowerCase();
  return DURABILITY_WRITE_THROUGH_LABELS.has(raw) ? "write-through" : "strict";
}

export interface OverrideRule {
  pattern: string;
  encoding?: string;
  writeEncoding?: string;
  /** Bypass byte classification and use the rule's encoding directly (required for single-byte encodings). */
  force?: boolean;
  readStrategy?: ReadStrategy;
  unmappable?: UnmappableStrategy;
  autoCandidates?: string[];
  protectUtf8?: boolean;
  /** Prefer configured non-UTF-8 CJK encoding over BOM-less UTF-8 when bytes satisfy both (guards short GBK headers). */
  preferSourceOverUtf8?: boolean;
  verifyWrite?: boolean;
  newFileLineEnding?: NewFileLineEnding;
  /** Per-path durability tier; falls back to the root `durability` when unset. */
  durability?: DurabilityMode;
}

export interface EncodingConfig {
  sourceEncoding: string;
  writeEncoding?: string;
  readStrategy?: ReadStrategy;
  unmappable?: UnmappableStrategy;
  verifyWrite?: boolean;
  protectUtf8?: boolean;
  /** Prefer configured non-UTF-8 CJK encoding over BOM-less UTF-8 when bytes satisfy both (guards short GBK headers). */
  preferSourceOverUtf8?: boolean;
  autoCandidates?: string[];
  /** Shell output transcoding mode: false (default) | true/"auto" | explicit encoding name. */
  transcodeBash?: BashTranscodeMode;
  /** When transcodeBash is enabled, use the target file's own read encoding for single-file dump commands. */
  bashFileDump?: boolean;
  /** Opt-in: after a verified write or edit, commit only that file to git (Aider-style auto-commit). */
  autoCommit?: boolean;
  /** Opt-in: annotate text lines returned by read with `<line>:<2-hex>|` Hashline anchors. */
  hashlines?: boolean;
  /** Guard bash/powershell against encoding-corrupting file writes (python -c, iconv, sed -i, Set-Content, redirects). Default: "block". */
  shellGuard?: ShellGuardMode;
  /** Message locale for commands and write-gate diagnostics: "auto" | "en" | "zh-CN". */
  locale?: LocaleMode;
  newFileLineEnding?: NewFileLineEnding;
  /** Write durability tier; unset keeps the backend default ("strict" unless ENPIN_DURABILITY downgrades it). */
  durability?: DurabilityMode;
  overrides?: OverrideRule[];
}

export type BashTranscodeMode = false | "auto" | string;

interface CacheEntry {
  config: EncodingConfig;
  configPath: string;
  warnings: string[];
  stamp: FileStamp;
}

export interface FoundConfig {
  config: EncodingConfig;
  configDir: string;
  configPath?: string;
  warnings?: string[];
}

export interface ResolvedConfig {
  configDir: string;
  sourceEncoding: string;
  writeEncoding: string;
  /** Explicit transcoding target when writeEncoding differs from sourceEncoding; null keeps existing file encoding. */
  writeIntent: string | null;
  readStrategy: ReadStrategy;
  unmappable: UnmappableStrategy;
  verifyWrite: boolean;
  protectUtf8: boolean;
  preferSourceOverUtf8?: boolean;
  autoCandidates: string[];
  force: boolean;
  newFileLineEnding: NewFileLineEnding | null;
  /** Effective durability tier; null when unconfigured, so consumers apply the strict default (see durabilityFromEnv). */
  durability: DurabilityMode | null;
  matchedPattern: string | null;
  warnings: string[];
  /** Opt-in Aider-style auto-commit after verified writes; see src/journal.ts. */
  autoCommit?: boolean;
  /** Opt-in Hashline `<line>:<hash>|` annotations on `read` output. */
  hashlines?: boolean;
  /** Resolved message locale for diagnostics. */
  locale?: LocaleMode;
  /** True when synthesized by zero-config adaptive inference without a .enpin.json file. */
  adaptive?: boolean;
}

interface ConfigDefaults {
  sourceEncoding: string;
  readStrategy: ReadStrategy;
  unmappable: UnmappableStrategy;
  verifyWrite: boolean;
  protectUtf8: boolean;
  preferSourceOverUtf8?: boolean;
  autoCandidates: string[];
  transcodeBash: BashTranscodeMode;
  bashFileDump: boolean;
  autoCommit: boolean;
  hashlines: boolean;
  shellGuard: ShellGuardMode;
}

const DEFAULTS: ConfigDefaults = {
  sourceEncoding: "GB18030",
  readStrategy: "auto",
  unmappable: "error",
  verifyWrite: true,
  protectUtf8: true,
  autoCandidates: [...DEFAULT_AUTO_CANDIDATES],
  transcodeBash: false,
  bashFileDump: true,
  autoCommit: false,
  hashlines: false,
  shellGuard: "block",
};

export const NARROW_CJK_ORDER = ["GBK", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "GB18030"] as const;
const BINARY_SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico", ".pdf",
  ".zip", ".gz", ".7z", ".rar", ".jar", ".war", ".class", ".exe", ".dll", ".so", ".bin", ".o", ".obj", ".axf", ".elf",
]);

const dirCache = new Map<string, CacheEntry | null>();
const inFlightDirLoads = new Map<string, Promise<CacheEntry | null>>();
const MAX_DIR_CACHE = 2000;
let _configGen = 0;

function setDirCache(key: string, value: CacheEntry | null): void {
  const prev = dirCache.get(key);
  const changed =
    prev !== undefined &&
    ((prev === null) !== (value === null) ||
      (prev !== null && value !== null && (prev.configPath !== value.configPath || !sameFileStamp(prev.stamp, value.stamp))));
  if (dirCache.size >= MAX_DIR_CACHE && !dirCache.has(key)) dirCache.clear();
  dirCache.set(key, value);
  if (changed) {
    siblingInference.clear();
    _configGen++;
  }
}

export interface RuntimeConfigDefaults {
  sourceEncoding?: string;
  writeEncoding?: string;
  newFileLineEnding?: NewFileLineEnding;
  preferSourceOverUtf8?: boolean;
  protectUtf8?: boolean;
  unmappable?: UnmappableStrategy;
  hashlines?: boolean;
  autoCommit?: boolean;
  locale?: LocaleMode;
}

let runtimeDefaults: RuntimeConfigDefaults | null = null;

/**
 * Configure process-level defaults (used by `enpin-mcp` CLI flags and `ENPIN_*` env vars)
 * so users can run or pin encoding policies with zero `.enpin.json` files on disk.
 */
export function setRuntimeDefaults(defaults: RuntimeConfigDefaults | null): void {
  if (!defaults || Object.values(defaults).every((v) => v === undefined)) {
    runtimeDefaults = null;
  } else {
    const clean: RuntimeConfigDefaults = {};
    if (defaults.sourceEncoding) clean.sourceEncoding = normalizeEncoding(defaults.sourceEncoding);
    if (defaults.writeEncoding) clean.writeEncoding = normalizeEncoding(defaults.writeEncoding);
    if (defaults.newFileLineEnding === "CRLF" || defaults.newFileLineEnding === "LF") {
      clean.newFileLineEnding = defaults.newFileLineEnding;
    }
    if (typeof defaults.preferSourceOverUtf8 === "boolean") clean.preferSourceOverUtf8 = defaults.preferSourceOverUtf8;
    if (typeof defaults.protectUtf8 === "boolean") clean.protectUtf8 = defaults.protectUtf8;
    if (defaults.unmappable === "error" || defaults.unmappable === "escape" || defaults.unmappable === "drop-to-gb18030") {
      clean.unmappable = defaults.unmappable;
    }
    if (typeof defaults.hashlines === "boolean") clean.hashlines = defaults.hashlines;
    if (typeof defaults.autoCommit === "boolean") clean.autoCommit = defaults.autoCommit;
    if (defaults.locale === "auto" || defaults.locale === "en" || defaults.locale === "zh-CN") {
      clean.locale = defaults.locale;
    }
    runtimeDefaults = Object.keys(clean).length > 0 ? clean : null;
  }
  _configGen++;
}

export function getRuntimeDefaults(): RuntimeConfigDefaults | null {
  return runtimeDefaults;
}

function runtimeFoundConfig(startDir: string): FoundConfig | null {
  if (!runtimeDefaults?.sourceEncoding) return null;
  const config: EncodingConfig = {
    ...DEFAULTS,
    sourceEncoding: runtimeDefaults.sourceEncoding,
    ...(runtimeDefaults.writeEncoding ? { writeEncoding: runtimeDefaults.writeEncoding } : { writeEncoding: runtimeDefaults.sourceEncoding }),
    ...(runtimeDefaults.newFileLineEnding ? { newFileLineEnding: runtimeDefaults.newFileLineEnding } : {}),
    ...(runtimeDefaults.preferSourceOverUtf8 !== undefined ? { preferSourceOverUtf8: runtimeDefaults.preferSourceOverUtf8 } : {}),
    ...(runtimeDefaults.protectUtf8 !== undefined ? { protectUtf8: runtimeDefaults.protectUtf8 } : {}),
    ...(runtimeDefaults.unmappable ? { unmappable: runtimeDefaults.unmappable } : {}),
    ...(runtimeDefaults.hashlines !== undefined ? { hashlines: runtimeDefaults.hashlines } : {}),
    ...(runtimeDefaults.autoCommit !== undefined ? { autoCommit: runtimeDefaults.autoCommit } : {}),
    ...(runtimeDefaults.locale ? { locale: runtimeDefaults.locale } : {}),
  };
  return { config, configDir: path.resolve(startDir), configPath: "(runtime CLI/env flags)", warnings: [] };
}

export function configGeneration(): number {
  return _configGen;
}

export function clearConfigCache(): void {
  dirCache.clear();
  inFlightDirLoads.clear();
  siblingInference.clear();
  projectHintsCache.clear();
  _configGen++;
}

/** Invalidate cached zero-config sibling inference for one directory after any file mutation inside it. */
export function invalidateSiblingInference(dir: string): void {
  const prefix = normalizePathKey(path.resolve(dir)) + "\u0000";
  for (const key of [...siblingInference.keys()]) {
    if (key.startsWith(prefix)) siblingInference.delete(key);
  }
}

/** Pick the narrowest encoding from NARROW_CJK_ORDER that appears in candidates (e.g. GBK over GB18030 when 2-byte clean). */
export function pickNarrowestCandidate(candidates: string[], fallback = "GB18030"): string {
  for (const pref of NARROW_CJK_ORDER) {
    if (candidates.includes(pref)) return pref;
  }
  return candidates[0] ?? fallback;
}

function sameExtGroup(extA: string, extB: string): boolean {
  if (extA === extB) return true;
  const cFamily = new Set([".c", ".h", ".cpp", ".hpp", ".cc", ".hh", ".cxx", ".hxx", ".s", ".asm", ".inc"]);
  return cFamily.has(extA) && cFamily.has(extB);
}

// Inference over a directory repeats for every read of an ASCII file and every new-file write, so it is
// cached per (directory, extension group, target name) and revalidated against the selected siblings'
// unified FileStamp (dev, ino, size, mtimeMs, ctimeMs).
const siblingInference = new Map<string, { signature: string; encoding: string; eol: NewFileLineEnding | null }>();

type SiblingCandidate = { name: string; abs: string; stamp: FileStamp };

function selectSiblingEntries(
  entries: readonly import("node:fs").Dirent[],
  targetExt: string,
  excludeBase: string,
): import("node:fs").Dirent[] {
  const eligible = entries.filter(
    (e) => e.isFile() && e.name !== excludeBase && !e.name.startsWith(".") && !BINARY_SKIP_EXT.has(path.extname(e.name).toLowerCase()),
  );
  // Prefer same-extension-group siblings exclusively when present so unrelated UTF-8 docs/configs
  // (e.g. README.md, package.json) never outvote legacy .c/.h siblings in a mixed repository root.
  const sameGroup = targetExt
    ? eligible.filter((e) => sameExtGroup(path.extname(e.name).toLowerCase(), targetExt))
    : [];
  const pool =
    sameGroup.length > 0
      ? sameGroup
      : eligible.filter((e) => !UTF8_NATIVE_EXT.has(path.extname(e.name).toLowerCase()));
  const finalPool = pool.length > 0 ? pool : eligible;
  return finalPool.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 16);
}

function scoreSiblingBuffers(buffers: readonly Buffer[]): { encoding: string; eol: NewFileLineEnding | null; hasSignal: boolean } {
  let cjkCount = 0;
  let utf8Count = 0;
  let crlfCount = 0;
  let lfCount = 0;
  let pending: Buffer[] = [];
  let legacyTotal = 0;
  for (const buf of buffers) {
    const quick = quickKind(buf);
    if (quick) {
      if (quick.kind === "binary" || quick.kind === "unknown") continue;
      const eol = detectLineEndingKind(buf);
      if (eol === "CRLF") crlfCount++;
      else if (eol === "LF") lfCount++;
      if (quick.kind === "utf8" || quick.kind === "utf8-bom") utf8Count++;
      continue;
    }
    const eol = detectLineEndingKind(buf);
    if (eol === "CRLF") crlfCount++;
    else if (eol === "LF") lfCount++;
    pending.push(buf);
    legacyTotal++;
  }
  // Candidates outside NARROW_CJK_ORDER still get tested, after the narrow ones, in their default order.
  const candidates = [...NARROW_CJK_ORDER, ...DEFAULT_AUTO_CANDIDATES.filter((c) => !(NARROW_CJK_ORDER as readonly string[]).includes(c))];
  // Score each sibling from its own first non-ASCII byte without concatenating raw multi-byte buffers.
  const decision = pending.length
    ? decideFamilyFromBuffers(pending, new Set(candidates.map(familyOf)), 4096)
    : { family: null, confident: false };
  const ordered = decision.confident ? preferFamily(candidates, decision.family) : candidates;
  let common: string | null = null;
  for (const enc of ordered) {
    if (!pending.length) break;
    const remaining: Buffer[] = [];
    for (const buf of pending) {
      if (exactRoundTrip(buf, enc)) common = enc;
      else remaining.push(buf);
    }
    pending = remaining;
  }
  // Legacy siblings still pending after every candidate are undecodable and ignored, as before.
  cjkCount = legacyTotal - pending.length;

  const dominantEol: NewFileLineEnding | null = crlfCount > lfCount ? "CRLF" : lfCount > crlfCount ? "LF" : null;
  if (cjkCount === 0 && utf8Count === 0) return { encoding: "UTF-8", eol: null, hasSignal: false };
  // Line endings are inherited only from legacy-encoded siblings; UTF-8 trees keep the host default.
  return cjkCount > 0 && cjkCount >= utf8Count
    ? { encoding: common ?? "GB18030", eol: dominantEol, hasSignal: true }
    : { encoding: "UTF-8", eol: null, hasSignal: true };
}

function siblingSignature(selected: readonly SiblingCandidate[]): string {
  return selected.map((s) => `${s.name}:${fileStampKey(s.stamp)}`).join("|");
}

function storeSiblingInference(cacheKey: string, signature: string, result: { encoding: string; eol: NewFileLineEnding | null }): void {
  if (siblingInference.size > 2000) siblingInference.clear();
  siblingInference.set(cacheKey, { signature, encoding: result.encoding, eol: result.eol });
}

const MAX_PARENT_SIBLING_DEPTH = 3;
const NORMALIZED_TMPDIR = normalizePathKey(path.resolve(os.tmpdir()));

function isBoundaryDir(dir: string): boolean {
  return normalizePathKey(path.resolve(dir)) === NORMALIZED_TMPDIR;
}

function hasGitRoot(dir: string): boolean {
  try { return existsSync(path.join(dir, ".git")); } catch { return false; }
}

async function hasGitRootAsync(dir: string): Promise<boolean> {
  try { await access(path.join(dir, ".git")); return true; } catch { return false; }
}

export interface ProjectHint {
  readonly source: string;
  readonly encoding?: string;
  readonly lineEnding?: LineEndingStyle;
  readonly detail: string;
}

const HINT_FILES = [".editorconfig", ".gitattributes", "pom.xml", "CMakeLists.txt"] as const;
const projectHintsCache = new Map<string, { sig: string; hints: ProjectHint[] }>();

function parseProjectHints(texts: readonly (string | null)[]): ProjectHint[] {
  const normSupported = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const clean = raw.toLowerCase() === "utf-8-bom" ? "UTF-8" : raw;
    return isSupportedEncoding(clean) ? normalizeEncoding(clean) : undefined;
  };

  const hints: ProjectHint[] = [];
  const ec = texts[0];
  if (ec) {
    const cm = /^\s*charset\s*=\s*([^\s#;]+)/im.exec(ec);
    const em = /^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(ec);
    if (cm || em) {
      const rawCharset = cm?.[1]?.trim();
      const encoding = normSupported(rawCharset);
      const lineEnding = em ? (em[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".editorconfig",
        ...(encoding ? { encoding } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [rawCharset ? `charset=${rawCharset}` : "", lineEnding ? `end_of_line=${lineEnding.toLowerCase()}` : ""].filter(Boolean).join(", "),
      });
    }
  }

  const ga = texts[1];
  if (ga) {
    const wm = /working-tree-encoding=([^\s#]+)/i.exec(ga);
    const em = /\beol=(crlf|lf)\b/i.exec(ga);
    if (wm || em) {
      const encoding = normSupported(wm?.[1]);
      const lineEnding = em ? (em[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".gitattributes",
        ...(encoding ? { encoding } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [wm ? `working-tree-encoding=${wm[1]}` : "", em ? `eol=${em[1].toLowerCase()}` : ""].filter(Boolean).join(", "),
      });
    }
  }

  const pom = texts[2];
  const pm = pom && /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(pom);
  if (pm) {
    const encoding = normSupported(pm[1]);
    if (encoding) hints.push({ source: "pom.xml", encoding, detail: `project.build.sourceEncoding=${pm[1]}` });
  }

  const cmk = texts[3];
  const cm = cmk && /(?:\/source-charset:|-finput-charset=)([A-Za-z0-9._-]+)/i.exec(cmk);
  if (cm) {
    const encoding = normSupported(cm[1]);
    if (encoding) hints.push({ source: "CMakeLists.txt", encoding, detail: cm[0] });
  }
  return hints;
}

/**
 * Inspect .editorconfig, .gitattributes, pom.xml, and CMakeLists.txt in `dir` for declared encoding/EOL conventions.
 * Stamp-validated cache avoids re-reading or re-parsing unchanged hint files across repeated zero-config lookups.
 */
export function detectProjectHints(dir: string): ProjectHint[] {
  const absDir = path.resolve(dir);
  const key = normalizePathKey(absDir);
  const stamps: (FileStamp | null)[] = HINT_FILES.map((name) => {
    try {
      const st = statSync(path.join(absDir, name), { bigint: true, throwIfNoEntry: false });
      return st && st.isFile() && st.size <= 256n * 1024n ? stampFromStat(st) : null;
    } catch {
      return null;
    }
  });
  const sig = stamps.map((s) => (s ? fileStampKey(s) : "-")).join("|");
  const cached = projectHintsCache.get(key);
  if (cached && cached.sig === sig) return cached.hints;

  const texts = HINT_FILES.map((name, idx) => {
    if (!stamps[idx]) return null;
    try { return readFileSync(path.join(absDir, name), "utf8"); } catch { return null; }
  });
  const hints = parseProjectHints(texts);
  if (projectHintsCache.size > MAX_DIR_CACHE) projectHintsCache.clear();
  projectHintsCache.set(key, { sig, hints });
  return hints;
}

/** Non-blocking counterpart to `detectProjectHints` used on async hot paths. */
export async function detectProjectHintsAsync(dir: string): Promise<ProjectHint[]> {
  const absDir = path.resolve(dir);
  const key = normalizePathKey(absDir);
  const stamps = await Promise.all(
    HINT_FILES.map(async (name): Promise<FileStamp | null> => {
      const st = await stat(path.join(absDir, name), { bigint: true }).catch(() => null);
      return st && st.isFile() && st.size <= 256n * 1024n ? stampFromStat(st) : null;
    }),
  );
  const sig = stamps.map((s) => (s ? fileStampKey(s) : "-")).join("|");
  const cached = projectHintsCache.get(key);
  if (cached && cached.sig === sig) return cached.hints;

  const texts = await Promise.all(
    HINT_FILES.map((name, idx) =>
      stamps[idx] ? readFile(path.join(absDir, name), "utf8").catch(() => null) : Promise.resolve(null),
    ),
  );
  const hints = parseProjectHints(texts);
  if (projectHintsCache.size > MAX_DIR_CACHE) projectHintsCache.clear();
  projectHintsCache.set(key, { sig, hints });
  return hints;
}

/**
 * Zero-config fallback: inspect existing project declaration files in `dir` and up to 3 parent directories
 * so users never need to duplicate existing team encoding/EOL settings into .enpin.json.
 */
function inferFromProjectFiles(dir: string): { encoding: string; eol: NewFileLineEnding | null } | null {
  let cur = path.resolve(dir);
  for (let depth = 0; depth <= MAX_PARENT_SIBLING_DEPTH; depth++) {
    if (depth > 0 && isBoundaryDir(cur)) break;
    let enc: string | null = null;
    let eol: NewFileLineEnding | null = null;
    for (const h of detectProjectHints(cur)) {
      if (!enc && h.encoding && !isSingleByteEncoding(h.encoding) && !isStatefulEncoding(h.encoding)) enc = h.encoding;
      if (!eol && h.lineEnding) eol = h.lineEnding;
    }
    if (enc || eol) return { encoding: enc ?? "UTF-8", eol };
    if (hasGitRoot(cur)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

async function inferFromProjectFilesAsync(dir: string): Promise<{ encoding: string; eol: NewFileLineEnding | null } | null> {
  let cur = path.resolve(dir);
  for (let depth = 0; depth <= MAX_PARENT_SIBLING_DEPTH; depth++) {
    if (depth > 0 && isBoundaryDir(cur)) break;
    let enc: string | null = null;
    let eol: NewFileLineEnding | null = null;
    for (const h of await detectProjectHintsAsync(cur)) {
      if (!enc && h.encoding && !isSingleByteEncoding(h.encoding) && !isStatefulEncoding(h.encoding)) enc = h.encoding;
      if (!eol && h.lineEnding) eol = h.lineEnding;
    }
    if (enc || eol) return { encoding: enc ?? "UTF-8", eol };
    if (await hasGitRootAsync(cur)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function finalizeSiblingBuffers(
  cacheKey: string,
  signature: string,
  buffers: readonly Buffer[],
  origDir: string,
): { encoding: string; eol: NewFileLineEnding | null } {
  const result = scoreSiblingBuffers(buffers);
  const resolved = result.hasSignal
    ? { encoding: result.encoding, eol: result.eol }
    : (inferFromProjectFiles(origDir) ?? { encoding: "UTF-8", eol: null });
  storeSiblingInference(cacheKey, signature, resolved);
  return resolved;
}

async function finalizeSiblingBuffersAsync(
  cacheKey: string,
  signature: string,
  buffers: readonly Buffer[],
  origDir: string,
): Promise<{ encoding: string; eol: NewFileLineEnding | null }> {
  const result = scoreSiblingBuffers(buffers);
  const resolved = result.hasSignal
    ? { encoding: result.encoding, eol: result.eol }
    : ((await inferFromProjectFilesAsync(origDir)) ?? { encoding: "UTF-8", eol: null });
  storeSiblingInference(cacheKey, signature, resolved);
  return resolved;
}

function siblingCacheLookup(cur: string, targetExt: string, excludeBase: string, selected: readonly SiblingCandidate[]) {
  const signature = siblingSignature(selected);
  const cacheKey = `${normalizePathKey(cur)}\u0000${targetExt}\u0000${excludeBase}`;
  const cached = siblingInference.get(cacheKey);
  return {
    cacheKey,
    signature,
    hit: cached && cached.signature === signature ? { encoding: cached.encoding, eol: cached.eol } : null,
  };
}

function nextParentDir(cur: string): string | null {
  if (hasGitRoot(cur)) return null;
  const parent = path.dirname(cur);
  return parent === cur ? null : parent;
}

async function nextParentDirAsync(cur: string): Promise<string | null> {
  if (await hasGitRootAsync(cur)) return null;
  const parent = path.dirname(cur);
  return parent === cur ? null : parent;
}

/**
 * Scan up to 16 sibling text files in `dir` (falling back up to 3 parent dirs for newly created/empty subdirectories)
 * to infer the dominant encoding and line-ending style when creating a new file or adding non-ASCII text to a pure-ASCII file.
 */
// Formats whose specifications or modern toolchains mandate UTF-8: in zero-config mode, new or pure-ASCII files
// with these extensions never inherit legacy CJK encodings from unrelated sibling files (e.g. `.c`/`.h`/`.txt`).
// Existing files that already contain non-ASCII legacy bytes on disk are still classified by their own bytes.
const UTF8_NATIVE_EXT = new Set([
  ".json", ".jsonc", ".json5", ".jsonl",
  ".toml", ".yaml", ".yml",
  ".ts", ".tsx", ".mts", ".cts", ".mjs",
  ".rs", ".go",
  ".md", ".mdx", ".svg",
]);

function inferFromSiblings(dir: string, targetExt: string, excludeBase: string): { encoding: string; eol: NewFileLineEnding | null } {
  if (UTF8_NATIVE_EXT.has(targetExt)) return { encoding: "UTF-8", eol: null };
  let cur: string | null = path.resolve(dir);
  for (let depth = 0; cur && depth <= MAX_PARENT_SIBLING_DEPTH; depth++) {
    if (depth > 0 && isBoundaryDir(cur)) break;
    let entries: import("node:fs").Dirent[] | null = null;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { entries = null; }
    if (entries) {
      const excl = depth === 0 ? excludeBase : "";
      const selected: SiblingCandidate[] = [];
      for (const f of selectSiblingEntries(entries, targetExt, excl)) {
        const abs = path.join(cur, f.name);
        try {
          const st = statSync(abs, { bigint: true, throwIfNoEntry: false });
          if (st && st.size > 0n && st.size <= 256n * 1024n) selected.push({ name: f.name, abs, stamp: stampFromStat(st) });
        } catch { /* unreadable sibling */ }
      }
      if (selected.length > 0) {
        const { cacheKey, signature, hit } = siblingCacheLookup(cur, targetExt, excl, selected);
        if (hit) return hit;
        const buffers: Buffer[] = [];
        for (const s of selected) {
          try { buffers.push(readFileSync(s.abs)); } catch { /* unreadable sibling */ }
        }
        return finalizeSiblingBuffers(cacheKey, signature, buffers, dir);
      }
    }
    cur = nextParentDir(cur);
  }
  return inferFromProjectFiles(dir) ?? { encoding: "UTF-8", eol: null };
}

/** Non-blocking sibling inference (with parent & project-file fallback for empty/new subdirectories) used on async hot paths. */
async function inferFromSiblingsAsync(dir: string, targetExt: string, excludeBase: string): Promise<{ encoding: string; eol: NewFileLineEnding | null }> {
  if (UTF8_NATIVE_EXT.has(targetExt)) return { encoding: "UTF-8", eol: null };
  let cur: string | null = path.resolve(dir);
  for (let depth = 0; cur && depth <= MAX_PARENT_SIBLING_DEPTH; depth++) {
    if (depth > 0 && isBoundaryDir(cur)) break;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => null);
    if (entries) {
      const excl = depth === 0 ? excludeBase : "";
      const statResults = await Promise.all(
        selectSiblingEntries(entries, targetExt, excl).map(async (f): Promise<SiblingCandidate | null> => {
          const abs = path.join(cur!, f.name);
          const st = await stat(abs, { bigint: true }).catch(() => null);
          return st && st.size > 0n && st.size <= 256n * 1024n ? { name: f.name, abs, stamp: stampFromStat(st) } : null;
        }),
      );
      const selected = statResults.filter((s): s is SiblingCandidate => s !== null);
      if (selected.length > 0) {
        const { cacheKey, signature, hit } = siblingCacheLookup(cur, targetExt, excl, selected);
        if (hit) return hit;
        const buffers = (await Promise.all(selected.map((s) => readFile(s.abs).catch(() => null)))).filter((b) => b !== null);
        return finalizeSiblingBuffersAsync(cacheKey, signature, buffers, dir);
      }
    }
    cur = await nextParentDirAsync(cur);
  }
  return (await inferFromProjectFilesAsync(dir)) ?? { encoding: "UTF-8", eol: null };
}

// The verdict behind an adaptive rule, keyed by the very buffer it classified, so the read plan that
// immediately follows can reuse it instead of classifying the same bytes again under the inferred rule.
const adaptiveVerdicts = new WeakMap<Buffer, Verdict>();
export function adaptiveVerdictFor(raw: Buffer): Verdict | undefined {
  return adaptiveVerdicts.get(raw);
}

function makeAdaptiveRule(dir: string, encoding: string, newFileLineEnding: NewFileLineEnding | null = null): ResolvedConfig {
  const rd = runtimeDefaults;
  return {
    configDir: dir,
    sourceEncoding: encoding,
    writeEncoding: encoding,
    writeIntent: null,
    readStrategy: "auto",
    unmappable: rd?.unmappable ?? "error",
    verifyWrite: true,
    protectUtf8: rd?.protectUtf8 ?? true,
    preferSourceOverUtf8: rd?.preferSourceOverUtf8 ?? false,
    autoCandidates: [...DEFAULT_AUTO_CANDIDATES],
    force: false,
    autoCommit: rd?.autoCommit ?? false,
    hashlines: rd?.hashlines ?? false,
    locale: rd?.locale,
    newFileLineEnding: newFileLineEnding ?? rd?.newFileLineEnding ?? null,
    durability: null,
    matchedPattern: null,
    warnings: [],
    adaptive: true,
  };
}

function adaptiveRuleFromBytes(dir: string, raw: Buffer | null | undefined): ResolvedConfig | null {
  if (!raw || raw.length === 0) return null;
  // Narrowest-first with an early stop: the verdict's encoding is the narrowest candidate that
  // round-trips, which is what pickNarrowestCandidate would select from the exhaustive list.
  const v = classifyBuffer(raw, null, { exhaustive: false, candidateOrder: NARROW_CJK_ORDER });
  adaptiveVerdicts.set(raw, v);
  if (v.kind === "cjk" || v.kind === "utf16le" || v.kind === "utf16be") return makeAdaptiveRule(dir, v.encoding);
  if (v.kind === "utf8" || v.kind === "utf8-bom" || v.kind === "binary" || v.kind === "unknown") return makeAdaptiveRule(dir, "UTF-8");
  return null;
}

/**
 * Synthesize a self-adaptive ResolvedConfig when no .enpin.json file is present:
 * - Existing non-ASCII files use their own byte-classified encoding.
 * - New files and pure-ASCII files inherit the dominant encoding and line ending of sibling files in the same directory (defaulting to UTF-8).
 */
export function inferAdaptiveRule(absFilePath: string, rawBytes?: Buffer | null): ResolvedConfig {
  const dir = path.dirname(absFilePath);
  let raw = rawBytes;
  if (raw === undefined) {
    try {
      raw = readFileSync(absFilePath);
    } catch {
      raw = null;
    }
  }
  const direct = adaptiveRuleFromBytes(dir, raw);
  if (direct) return direct;

  // Target file is either new or pure ASCII: infer from sibling files in the same directory.
  const sib = inferFromSiblings(dir, path.extname(absFilePath).toLowerCase(), path.basename(absFilePath));
  return makeAdaptiveRule(dir, sib.encoding, sib.eol);
}

/** Non-blocking counterpart to inferAdaptiveRule used on async read/write/edit paths. */
export async function inferAdaptiveRuleAsync(absFilePath: string, rawBytes?: Buffer | null): Promise<ResolvedConfig> {
  const dir = path.dirname(absFilePath);
  const raw = rawBytes !== undefined ? rawBytes : await readFile(absFilePath).catch(() => null);
  const direct = adaptiveRuleFromBytes(dir, raw);
  if (direct) return direct;

  const sib = await inferFromSiblingsAsync(dir, path.extname(absFilePath).toLowerCase(), path.basename(absFilePath));
  return makeAdaptiveRule(dir, sib.encoding, sib.eol);
}

function parseAndCacheConfig(cKey: string, p: string, stamp: FileStamp, text: string): CacheEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch (e) {
    // Fall back to default configuration with a warning if the JSON file is malformed, avoiding raw UTF-8 passthrough.
    const entry: CacheEntry = {
      config: { ...DEFAULTS },
      configPath: p,
      warnings: [`${p} 不是合法 JSON（${(e as Error).message}）；本次按默认值处理，请修正该文件`],
      stamp,
    };
    setDirCache(cKey, entry);
    return entry;
  }
  const { config, warnings } = validateConfig((parsed ?? {}) as Record<string, unknown>, p);
  const entry: CacheEntry = { config, configPath: p, warnings, stamp };
  setDirCache(cKey, entry);
  return entry;
}

function loadConfigInDirSync(dir: string): CacheEntry | null {
  const cKey = normalizePathKey(dir);
  const cached = dirCache.get(cKey);
  const found = resolveConfigPathSync(dir);
  if (!found) {
    setDirCache(cKey, null);
    return null;
  }
  const { path: p, stamp } = found;
  if (cached && cached.configPath === p && sameFileStamp(cached.stamp, stamp)) return cached;
  try {
    return parseAndCacheConfig(cKey, p, stamp, readFileSync(p, "utf-8"));
  } catch {
    setDirCache(cKey, null);
    return null;
  }
}

export function findNearestConfigSync(startDir: string): FoundConfig | null {
  let cur = path.resolve(startDir);
  const warnings: string[] = [];
  while (true) {
    const entry = loadConfigInDirSync(cur);
    if (entry) {
      if (entry.warnings.length) warnings.push(...entry.warnings);
      return { config: entry.config, configDir: cur, configPath: entry.configPath, warnings };
    }
    const parent = path.dirname(cur);
    if (parent === cur) return runtimeFoundConfig(startDir);
    cur = parent;
  }
}

/** Strip // line comments and /* *\/ block comments from JSONC while preserving string literals.
 * Also drops a single leading UTF-8 BOM (Node keeps it when decoding; JSON.parse rejects it). */
export function stripJsonComments(src: string, strict = false): string {
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const len = src.length;
  // Literal runs between comments are copied with slice(); only string bodies and comment delimiters are walked.
  let out = "";
  let chunkStart = 0;
  let i = 0;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 34 || c === 39) { // " or '
      // The literal stays inside the current chunk; a backslash always consumes the following code unit.
      i++;
      while (i < len) {
        const sc = src.charCodeAt(i);
        i++;
        if (sc === 92) i++;
        else if (sc === c) break;
      }
      continue;
    }
    if (c === 47) { // /
      const n = i + 1 < len ? src.charCodeAt(i + 1) : 0;
      if (n === 47) { // //
        out += src.slice(chunkStart, i);
        const nl = src.indexOf("\n", i);
        i = nl === -1 ? len : nl + 1;
        out += "\n";
        chunkStart = i;
        continue;
      }
      if (n === 42) { // /*
        out += src.slice(chunkStart, i);
        const close = src.indexOf("*/", i + 2);
        i = close === -1 ? len : close + 2;
        if (close === -1 && strict) throw new SyntaxError("Unterminated JSON block comment");
        chunkStart = i;
        continue;
      }
    }
    i++;
  }
  return out + src.slice(chunkStart);
}

export function normalizeBashMode(raw: unknown, where: string, warnings: string[]): BashTranscodeMode {
  if (raw === undefined || raw === false || raw === "false" || raw === "off") return false;
  if (raw === true || raw === "auto" || raw === "on") return "auto";
  if (typeof raw === "string") {
    try {
      const n = normalizeEncoding(raw);
      if (n === "UTF-8") {
        warnings.push(`${where}: transcodeBash="${raw}" 目标已是 UTF-8，按 false 处理`);
        return false;
      }
      if (isStatefulEncoding(n)) {
        warnings.push(`${where}: transcodeBash="${raw}" 为状态转义编码，无法做流式判定，改用 "auto"`);
        return "auto";
      }
      return n;
    } catch {
      warnings.push(`${where}: transcodeBash="${raw}" 不是可用编码名，改用 "auto"`);
      return "auto";
    }
  }
  warnings.push(`${where}: transcodeBash 只接受 false/"auto"/编码名，收到 ${JSON.stringify(raw)}，按 false 处理`);
  return false;
}

/** Parse a configuration from snapshot bytes, without consulting or updating the live config cache. */
export function parseConfigText(text: string, where: string): { config: EncodingConfig; warnings: string[] } {
  const parsed: unknown = JSON.parse(stripJsonComments(text, true));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError("Expected a JSON object");
  }
  return validateConfig(parsed as Record<string, unknown>, where);
}

function validateConfig(parsed: Record<string, unknown>, where: string): { config: EncodingConfig; warnings: string[] } {
  const warnings: string[] = [];
  const merged = { ...DEFAULTS, ...(parsed ?? {}) } as EncodingConfig;
  try {
    merged.sourceEncoding = normalizeEncoding(String(merged.sourceEncoding ?? "GB18030"));
  } catch (e) {
    warnings.push(`${where}: sourceEncoding "${merged.sourceEncoding}" 不可用（${(e as Error).message}），按 GB18030 处理`);
    merged.sourceEncoding = "GB18030";
  }
  if (merged.writeEncoding) {
    try {
      merged.writeEncoding = normalizeEncoding(String(merged.writeEncoding));
    } catch {
      warnings.push(`${where}: writeEncoding "${merged.writeEncoding}" 不可用，回退至 sourceEncoding`);
      merged.writeEncoding = merged.sourceEncoding;
    }
  }
  if (merged.readStrategy !== "auto" && merged.readStrategy !== "config") {
    warnings.push(`${where}: readStrategy "${merged.readStrategy}" 非法，已回退为 "auto"`);
    merged.readStrategy = "auto";
  }
  if (merged.unmappable !== "error" && merged.unmappable !== "escape" && merged.unmappable !== "drop-to-gb18030") {
    warnings.push(`${where}: unmappable "${merged.unmappable}" 非法，已回退为 "error"`);
    merged.unmappable = "error";
  }
  if (typeof merged.verifyWrite !== "boolean") merged.verifyWrite = true;
  if (typeof merged.protectUtf8 !== "boolean") merged.protectUtf8 = true;
  if (!Array.isArray(merged.autoCandidates) || merged.autoCandidates.length === 0) {
    merged.autoCandidates = [...DEFAULT_AUTO_CANDIDATES];
  } else {
    const kept: string[] = [];
    for (const c of merged.autoCandidates) {
      let n: string;
      try {
        n = normalizeEncoding(String(c));
      } catch {
        warnings.push(`${where}: autoCandidates 中的 "${c}" 不是可用编码，已忽略（支持列表：${DEFAULT_AUTO_CANDIDATES.join("/")}）`);
        continue;
      }
      if (isSingleByteEncoding(n) || isStatefulEncoding(n)) {
        warnings.push(
          `${where}: autoCandidates 不支持单字节或转义序列编码 "${n}"，需在 overrides 中通过 "force": true 指定`,
        );
        continue;
      }
      kept.push(n);
    }
    if (kept.length === 0) {
      warnings.push(`${where}: autoCandidates 全部无效，已回退默认候选链`);
      merged.autoCandidates = [...DEFAULT_AUTO_CANDIDATES];
    } else merged.autoCandidates = kept;
  }
  const checkBool = (field: string, val: unknown, def: boolean): boolean => {
    if (val === undefined) return def;
    if (typeof val === "boolean") return val;
    warnings.push(`${where}: ${field} 只接受 true/false，收到 ${JSON.stringify(val)}，按 ${def} 处理`);
    return def;
  };
  const checkEnum = <T extends string>(field: string, val: unknown, allowed: readonly T[], def: T): T => {
    if (val === undefined) return def;
    if (typeof val === "string" && (allowed as readonly string[]).includes(val)) return val as T;
    warnings.push(`${where}: ${field} 只接受 ${allowed.map((x) => `"${x}"`).join("/")}，收到 ${JSON.stringify(val)}，已回退为 "${def}"`);
    return def;
  };
  merged.transcodeBash = normalizeBashMode(parsed.transcodeBash, where, warnings);
  merged.autoCommit = checkBool("autoCommit", parsed.autoCommit, false);
  merged.hashlines = checkBool("hashlines", parsed.hashlines, false);
  merged.preferSourceOverUtf8 = checkBool("preferSourceOverUtf8", parsed.preferSourceOverUtf8, false);
  merged.shellGuard = checkEnum("shellGuard", parsed.shellGuard, ["block", "warn", "off"] as const, DEFAULTS.shellGuard);
  merged.locale = parsed.locale === undefined ? undefined : checkEnum("locale", parsed.locale, ["auto", "en", "zh-CN"] as const, "auto");
  merged.newFileLineEnding = normalizeNewFileLineEnding(parsed.newFileLineEnding, where, warnings);
  merged.durability = normalizeDurability(parsed.durability, where, warnings);
  merged.bashFileDump = checkBool("bashFileDump", parsed.bashFileDump, DEFAULTS.bashFileDump);
  if (merged.overrides == null) {
    // `null` is accepted like the Rust Option<Vec> and normalized to the declared optional type.
    merged.overrides = undefined;
  } else if (!Array.isArray(merged.overrides)) {
    // A non-array `overrides` must not abort validation (callers fall back to zero-config on a throw); warn and ignore.
    warnings.push(`${where}: overrides 必须是数组，收到 ${typeof merged.overrides}，已忽略`);
    merged.overrides = undefined;
  } else {
    // Drop entries that are not objects with a non-empty string pattern; they could never match and may carry non-object values.
    const usable = merged.overrides.filter((r, index) => {
      const ok = Boolean(r) && typeof r === "object" && !Array.isArray(r) && typeof r.pattern === "string" && r.pattern !== "";
      if (!ok) warnings.push(`${where}: overrides[${index}] 必须是带非空 pattern 字符串的对象，已忽略`);
      return ok;
    });
    merged.overrides = usable.map((r) => {
      const rule: OverrideRule = { ...r };
      // Normalize before the missing-encoding bail-out so a kept rule never carries a raw tier label.
      rule.durability = normalizeDurability(r.durability, `${where}: override "${r.pattern}"`, warnings);
      const label = r.encoding;
      if (!label) {
        // Like the Rust core, an override without `encoding` still applies its other fields (EOL, durability,
        // write encoding, force, ...); only a rule setting none of them has no effect and deserves a warning.
        const hasEffect = r.writeEncoding !== undefined || r.readStrategy !== undefined || r.unmappable !== undefined
          || r.autoCandidates !== undefined || r.protectUtf8 !== undefined || r.preferSourceOverUtf8 !== undefined
          || r.verifyWrite !== undefined || r.newFileLineEnding !== undefined || r.durability !== undefined || r.force !== undefined;
        if (!hasEffect) warnings.push(`${where}: override "${r.pattern}" 未设置 encoding 或其他字段，不生效`);
      } else {
        try {
          const n = normalizeEncoding(String(label));
          rule.encoding = n;
          if ((isSingleByteEncoding(n) || isStatefulEncoding(n)) && rule.force !== true) {
            warnings.push(
              `${where}: override "${r.pattern}" 的编码 ${n} 为单字节或转义序列编码，需设置 "force": true 才会生效`,
            );
          }
        } catch (e) {
          warnings.push(`${where}: override "${r.pattern}" 的编码 "${label}" 不可用（${(e as UnsupportedEncodingError).message}）`);
        }
      }
      if (rule.writeEncoding) {
        try {
          rule.writeEncoding = normalizeEncoding(rule.writeEncoding);
        } catch {
          warnings.push(`${where}: override "${r.pattern}" 的 writeEncoding 不可用，已回退`);
          rule.writeEncoding = undefined;
        }
      }
      rule.newFileLineEnding = normalizeNewFileLineEnding(r.newFileLineEnding, `${where}: override "${r.pattern}"`, warnings);
      return rule;
    });
  }
  return { config: merged, warnings };
}

async function loadConfigInDir(dir: string, fresh = false): Promise<CacheEntry | null> {
  const cKey = normalizePathKey(dir);
  if (!fresh) {
    const inflight = inFlightDirLoads.get(cKey);
    if (inflight) return inflight;
  }
  const task = (async (): Promise<CacheEntry | null> => {
    const cached = dirCache.get(cKey);
    const found = await resolveConfigPath(dir);
    if (!found) {
      setDirCache(cKey, null);
      return null;
    }
    const { path: p, stamp } = found;
    if (!fresh && cached && cached.configPath === p && sameFileStamp(cached.stamp, stamp)) return cached;
    try {
      return parseAndCacheConfig(cKey, p, stamp, await readFile(p, "utf-8"));
    } catch {
      setDirCache(cKey, null);
      return null;
    }
  })();
  if (!fresh) {
    inFlightDirLoads.set(cKey, task);
    void task.finally(() => {
      if (inFlightDirLoads.get(cKey) === task) inFlightDirLoads.delete(cKey);
    });
  }
  return task;
}

export async function findNearestConfig(startDir: string, fresh = false): Promise<FoundConfig | null> {
  const dirs: string[] = [];
  let cur = path.resolve(startDir);
  while (true) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Probe all ancestor directories in parallel (coalescing concurrent in-flight stats on the same directory)
  // so zero-config lookups avoid N sequential stat round-trips up to the filesystem root.
  const entries = await Promise.all(dirs.map((d) => loadConfigInDir(d, fresh)));
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry) {
      const warnings = entry.warnings.length ? [...entry.warnings] : [];
      return { config: entry.config, configDir: dirs[i], configPath: entry.configPath, warnings };
    }
  }
  return runtimeFoundConfig(startDir);
}

function scoreSpecificity(pattern: string): number {
  if (!pattern) return 0;
  let score = 0;
  for (const seg of pattern.split("/")) {
    if (seg === "**") score += 1;
    else if (seg === "*") score += 2;
    else if (seg.includes("*") || seg.includes("?")) score += 5;
    else score += 10;
  }
  return score;
}

interface CompiledOverride {
  readonly rule: OverrideRule;
  readonly score: number;
  readonly index: number;
  readonly match: (rel: string) => boolean;
}

// picomatch compiles a fresh RegExp for every `micromatch.isMatch` call, so matchers are compiled once per
// config snapshot. `validateConfig` builds a fresh `overrides` array whenever the file is reloaded, which
// retires the previous entries without any explicit invalidation.
const compiledOverrides = new WeakMap<readonly OverrideRule[], readonly CompiledOverride[]>();

function compiledOverrideMatchers(overrides: readonly OverrideRule[]): readonly CompiledOverride[] {
  let compiled = compiledOverrides.get(overrides);
  if (!compiled) {
    compiled = overrides.map((rule, index) => {
      // Identical construction to `micromatch.isMatch`: one matcher closed over the same options object.
      const match = micromatch.matcher(rule.pattern, rule.pattern.includes("/") ? undefined : { matchBase: true });
      return { rule, score: scoreSpecificity(rule.pattern), index, match };
    });
    compiledOverrides.set(overrides, compiled);
  }
  return compiled;
}

function pickOverride(absFilePath: string, found: FoundConfig): { rule: OverrideRule | null; score: number } {
  const { config, configDir } = found;
  const overrides = config.overrides;
  if (!overrides?.length) return { rule: null, score: 0 };
  const rel = path.relative(configDir, absFilePath).replace(/\\/g, "/");
  // Highest specificity wins; ties go to the earliest declared rule (same order as the former sort).
  let best: CompiledOverride | undefined;
  for (const it of compiledOverrideMatchers(overrides)) {
    if (it.match(rel) && (!best || it.score > best.score)) best = it;
  }
  return best ? { rule: best.rule, score: best.score } : { rule: null, score: 0 };
}

export function resolveFileRule(absFilePath: string, found: FoundConfig): ResolvedConfig {
  const { config, configDir } = found;
  const { rule } = pickOverride(absFilePath, found);
  const warnings = [...(found.warnings ?? [])];
  const overrideRead = normalizeRuleLabel(rule?.encoding);
  const sourceEncoding = overrideRead ?? config.sourceEncoding;
  const rootWrite = normalizeRuleLabel(config.writeEncoding);
  const rootSource = normalizeRuleLabel(config.sourceEncoding);
  const migrationIntent = !!rootWrite && !!rootSource && rootWrite !== rootSource;
  // When an override specifies only encoding and the root config has no migration intent, writeEncoding follows the override.
  const writeEncoding =
    normalizeRuleLabel(rule?.writeEncoding) ??
    (overrideRead && !migrationIntent ? overrideRead : rootWrite ?? sourceEncoding);
  if (migrationIntent && overrideRead && rootWrite && overrideRead !== rootWrite && !rule?.writeEncoding) {
    warnings.push(
      `${configDir}: 根配置带迁移意图（sourceEncoding=${rootSource} -> writeEncoding=${rootWrite}），` +
        `override "${rule?.pattern}" 仅声明了读编码 ${overrideRead}，该目录下新建与纯 ASCII 文件仍按 ${rootWrite} 写入；` +
        `若需按 ${overrideRead} 写入，请在该 override 中显式设置 "writeEncoding": "${overrideRead}"。`,
    );
  }
  if (rule?.writeEncoding && rule.encoding === undefined) {
    warnings.push(`${configDir}: override "${rule.pattern}" 仅设置了 writeEncoding，读编码沿用 ${sourceEncoding}`);
  }
  const force = rule?.force ?? false;
  const writeIntent = cachedNormalizeEncoding(writeEncoding) !== cachedNormalizeEncoding(sourceEncoding) ? writeEncoding : null;
  if (isGBEncoding(writeEncoding) && isGBEncoding(sourceEncoding) && writeEncoding !== sourceEncoding) {
    if (writeEncoding.toUpperCase() === "GBK" && sourceEncoding.toUpperCase() === "GB18030") {
      warnings.push(
        `${configDir}: writeEncoding=GBK 而 sourceEncoding=GB18030，文件中的 4 字节扩展区字符在写出时将被闸门 1 拦截`,
      );
    }
  }
  return {
    configDir,
    sourceEncoding,
    writeEncoding,
    writeIntent,
    readStrategy: rule?.readStrategy ?? config.readStrategy ?? DEFAULTS.readStrategy,
    unmappable: rule?.unmappable ?? config.unmappable ?? DEFAULTS.unmappable,
    verifyWrite: rule?.verifyWrite ?? config.verifyWrite ?? DEFAULTS.verifyWrite,
    protectUtf8: rule?.protectUtf8 ?? config.protectUtf8 ?? DEFAULTS.protectUtf8,
    preferSourceOverUtf8: rule?.preferSourceOverUtf8 ?? config.preferSourceOverUtf8 ?? false,
    autoCandidates: rule?.autoCandidates?.length
      ? (rule.autoCandidates.map((c) => safeNormalize(String(c))).filter(Boolean) as string[])
      : config.autoCandidates ?? DEFAULTS.autoCandidates,
    force,
    matchedPattern: rule?.pattern ?? null,
    newFileLineEnding: rule?.newFileLineEnding ?? config.newFileLineEnding ?? null,
    durability: rule?.durability ?? config.durability ?? null,
    autoCommit: config.autoCommit === true,
    hashlines: config.hashlines === true,
    locale: config.locale,
    warnings,
  };
}

function safeNormalize(label: string): string | null {
  try {
    return cachedNormalizeEncoding(label);
  } catch {
    return null;
  }
}

// `normalizeEncoding` is a pure function of its label, yet resolving one file rule consults it several times.
const normalizedLabels = new Map<string, string>();
function cachedNormalizeEncoding(label: string): string {
  let normalized = normalizedLabels.get(label);
  if (normalized === undefined) {
    normalized = normalizeEncoding(label);
    if (normalizedLabels.size >= 1024) normalizedLabels.clear();
    normalizedLabels.set(label, normalized);
  }
  return normalized;
}

function normalizeRuleLabel(label: string | undefined): string | null {
  if (!label) return null;
  return safeNormalize(label);
}

export function resolveOverrideEncoding(absFilePath: string, found: FoundConfig): string {
  return resolveFileRule(absFilePath, found).sourceEncoding;
}

export interface ShellTranscodeRule {
  mode: BashTranscodeMode;
  fileDump: boolean;
  sourceEncoding: string;
  autoCandidates: string[];
  configDir: string;
  warnings: string[];
}

export function shellRuleFor(startDir: string): ShellTranscodeRule | null {
  const found = findNearestConfigSync(startDir);
  if (!found) return null;
  const warnings: string[] = [...(found.warnings ?? [])];
  const mode = normalizeBashMode(found.config.transcodeBash, found.configDir, warnings);
  if (mode === false) return null;
  return {
    mode,
    fileDump: found.config.bashFileDump !== false,
    sourceEncoding: found.config.sourceEncoding,
    autoCandidates: found.config.autoCandidates ?? [...DEFAULT_AUTO_CANDIDATES],
    configDir: found.configDir,
    warnings,
  };
}
