// File I/O operations for Pi's read, write, and edit tools:
// - Read: single-read buffer -> image binary guard -> read plan -> decode to UTF-8 -> record SHA-1 baseline fingerprint.
// - Write: single pre-write disk read -> write plan & Gate 3 -> Gate 1 (unmappable code points) -> line-ending & BOM restoration
//          -> pre-write round-trip check -> SHA-1 baseline conflict check -> atomic replace -> Gate 2 (post-write read-back).
import { readFile, mkdir, access, rename, unlink, open, stat, lstat, realpath } from "node:fs/promises";
import { constants, realpathSync, type BigIntStats, type Stats } from "node:fs";
import * as path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
export interface ReadOperations {
  readFile: (absolutePath: string) => Promise<Buffer>;
  access: (absolutePath: string) => Promise<void>;
  detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
}

export interface WriteOperations {
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}
import { clearConfigCache, configGeneration, CONFIG_FILENAME, findNearestConfig, invalidateSiblingInference, resolveFileRule, resolveLocale, type LocaleMode, type ResolvedConfig } from "./config";
import { effectiveRuleFor, resolveReadPlan, resolveWritePlan, type WritePlan } from "./resolve";
import { normalizePathKey } from "./path-key";
import {
  canEncodeAll,
  charListMessage,
  decodeToUtf8,
  encodeFromUtf8,
  escapeUnmappable,
  formatUnmappableDetails,
  isGBEncoding,
  isWellFormed,
  normalizeEncoding,
  unmappableChars,
  unmappableDetails,
} from "./encoding/converter";
import { containsNul, invalidateClassifyCache, type Kind, type Verdict } from "./encoding/classify";
import { sameFileStamp, stampFromStat, toExactBigIntId, type FileStamp } from "./encoding/file-stamp";
import { fastCanEncodeAll, fastDecodeDbcs, hasCombiningSequences, spliceEditedBytes } from "./encoding/fast-codec";
import {
  detectLineEndingKind,
  dominantLineEndingStyle,
  restoreLineEndings,
  type LineEndingKind,
} from "./encoding/line-endings";
import iconv from "iconv-lite";
import { planEdits, type EditReplacement, type PlannedText } from "./edit/plan";
import { EditError } from "./edit/diagnostics";
import { requirePlainStreams } from "./windows-streams";
import { CharsetFault } from "./faults";
import { canonicalLockPath, withCooperativeFileLocks } from "./file-lock";
import { pushEncodingNote } from "./notify";
import { autoCommit, recordWrite } from "./journal";
import {
  detectSupportedImageMimeType,
  detectSupportedImageMimeTypeFromFile,
} from "./encoding/mime";

export const BOM_BYTES = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
  utf16be: Buffer.from([0xfe, 0xff]),
} as const;

export function bomBytesFor(encoding: string): Buffer | null {
  const up = encoding.toUpperCase();
  return up === "UTF-8" ? BOM_BYTES.utf8 : up === "UTF-16LE" ? BOM_BYTES.utf16le : up === "UTF-16BE" ? BOM_BYTES.utf16be : null;
}

export function leadingBomLength(raw: Buffer, encoding: string): number {
  const bom = bomBytesFor(encoding);
  return bom && raw.subarray(0, bom.length).equals(bom) ? bom.length : 0;
}

/**
 * SHA-1 fingerprint recorded when a file is read, checked before writes to detect external edits.
 * Entries hold a normalized path and a 40-character SHA-1; memory grows with files read in the session.
 * Session start and extension reload clear the map. Do not silently evict entries:
 * that would discard external-modification conflict detection for previously read files.
 */
export interface ReadScope {
  readonly baselines: Map<string, string>;
  /** Per-caller SHA-1 read receipts keyed by callerId -> canonicalPath -> sha1. */
  readonly callerBaselines?: Map<string, Map<string, string>>;
  epoch: number;
}
export const createReadScope = (): ReadScope => ({
  baselines: new Map(),
  callerBaselines: new Map(),
  epoch: 0,
});
const defaultReadScope = createReadScope();

function normalizeCallerId(callerId?: string): string | undefined {
  if (typeof callerId !== "string") return undefined;
  const trimmed = callerId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function recordBaseline(scope: ReadScope, key: string, hash: string): void {
  scope.baselines.set(key, hash);
}

/** Record a per-caller read receipt so concurrent callers sharing one MCP process cannot mask each other's writes. */
export function recordCallerBaseline(scope: ReadScope, callerId: string | undefined, key: string, hash: string): void {
  const id = normalizeCallerId(callerId);
  if (!id || !scope.callerBaselines) return;
  let map = scope.callerBaselines.get(id);
  if (!map) {
    map = new Map();
    scope.callerBaselines.set(id, map);
  }
  map.set(key, hash);
}

/**
 * Look up the observed SHA-1 baseline for a canonical path.
 * When `callerId` is supplied, inspect ONLY that caller's own receipt map so another caller's write
 * never silently refreshes this caller's observed baseline.
 */
export function lookupObservedBaseline(scope: ReadScope, key: string, callerId?: string): string | undefined {
  const id = normalizeCallerId(callerId);
  if (id) return scope.callerBaselines?.get(id)?.get(key);
  return scope.baselines.get(key);
}

/** Canonical identity of a path (parent realpath plus name, case-folded on Windows); shared by the undo journal. */
export async function canonicalKey(absPath: string): Promise<string> {
  return baselineKey(absPath);
}

/** Record the session's observed version for bytes that are known to be on disk (used by undo). */
export async function rememberObserved(absPath: string, bytes: Buffer, scope: ReadScope): Promise<void> {
  recordBaseline(scope, await baselineKey(absPath), sha1(bytes));
}

export function clearReadBaselines(scope = defaultReadScope): void {
  scope.baselines.clear();
  scope.callerBaselines?.clear();
  scope.epoch++;
  clearDecodedReadCache();
}

async function canonicalTarget(absPath: string): Promise<string> {
  return canonicalLockPath(absPath);
}
const baselineKey = async (absPath: string) => normalizePathKey(await canonicalTarget(absPath));
const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

export interface ReadFileMeta {
  readonly encoding: string;
  readonly kind: Kind;
  readonly bom: boolean;
  readonly lineEnding: LineEndingKind;
  readonly transcoded: boolean;
  readonly bytesOnDisk: number;
  /** Same resolved policy as the decoded response; never rediscovered after rendering. */
  readonly hashlines?: boolean;
}

interface DecodedReadEntry {
  readonly stamp: FileStamp;
  readonly configGen: number;
  readonly fromRead?: true;
  readonly raw: Buffer;
  readonly utf8Buf: Buffer;
  readonly rawSha1: string;
  readonly key: string;
  readonly meta: ReadFileMeta;
  readonly verdict: Verdict;
  readonly rule: ResolvedConfig;
  readonly warnings: readonly string[];
  readonly note: string | null;
  readonly memBytes: number;
}

// Bounded 16 MiB unified file-content cache validated by nanosecond FileStamp + configGeneration().
// Eliminates redundant disk reads, classification, DBCS decoding, and SHA-1 hashing across read -> read and read -> edit.
const MAX_READ_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_READ_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_READ_CACHE_ENTRIES = 1024;
const decodedReadCache = new Map<string, DecodedReadEntry>();
let decodedReadCacheBytes = 0;

interface ColdReadPayload {
  readonly utf8Buf: Buffer;
  readonly isBinaryOrImage: boolean;
  readonly key?: string;
  readonly rawSha1?: string;
  readonly meta?: ReadFileMeta;
  readonly warnings: readonly string[];
  readonly note: string | null;
}
const inFlightReads = new Map<string, Promise<ColdReadPayload>>();

export function clearDecodedReadCache(): void {
  decodedReadCache.clear();
  decodedReadCacheBytes = 0;
  inFlightReads.clear();
}

export function decodedReadCacheStats(): { entries: number; bytes: number } {
  return { entries: decodedReadCache.size, bytes: decodedReadCacheBytes };
}

function invalidateDecodedReadCache(absPath: string): void {
  const keys = new Set<string>([normalizePathKey(path.resolve(absPath))]);
  try {
    const dirReal = realpathSync.native(path.dirname(absPath));
    keys.add(normalizePathKey(path.join(dirReal, path.basename(absPath))));
  } catch { /* parent may not exist */ }
  for (const k of [...inFlightReads.keys()]) {
    const base = k.slice(0, k.indexOf("\u0000"));
    if (keys.has(base)) inFlightReads.delete(k);
  }
  for (const [k, entry] of decodedReadCache) {
    if (keys.has(k) || keys.has(entry.key)) {
      decodedReadCacheBytes -= entry.memBytes;
      decodedReadCache.delete(k);
    }
  }
}

function stashDecodedRead(cacheKey: string, entry: DecodedReadEntry): void {
  if (entry.raw.length > MAX_SINGLE_READ_CACHE_BYTES) return;
  const size = entry.memBytes;
  if (size > MAX_READ_CACHE_BYTES) return;
  const prev = decodedReadCache.get(cacheKey);
  if (prev) {
    decodedReadCacheBytes -= prev.memBytes;
    decodedReadCache.delete(cacheKey);
  }
  while (decodedReadCache.size >= MAX_READ_CACHE_ENTRIES || decodedReadCacheBytes + size > MAX_READ_CACHE_BYTES) {
    const oldestKey = decodedReadCache.keys().next().value!;
    decodedReadCacheBytes -= decodedReadCache.get(oldestKey)!.memBytes;
    decodedReadCache.delete(oldestKey);
  }
  decodedReadCache.set(cacheKey, entry);
  decodedReadCacheBytes += size;
}

function reusableDecodedRead(cacheKey: string): DecodedReadEntry | undefined {
  const entry = decodedReadCache.get(cacheKey);
  // An adaptive ASCII read still needs to infer the policy from live sibling files.
  return entry?.rule.adaptive && entry.verdict.kind === "ascii" ? undefined : entry;
}

function isFreshCacheHit(entry: DecodedReadEntry | undefined, curStamp: FileStamp | null, curGen: number): entry is DecodedReadEntry {
  return (
    entry !== undefined &&
    curStamp !== null &&
    entry.configGen === curGen &&
    sameFileStamp(entry.stamp, curStamp) &&
    (curStamp.size >= 64 * 1024 || Date.now() - curStamp.mtimeMs >= 50)
  );
}

function mixedLineEndingError(absPath: string, locale?: LocaleMode, suggested?: "CRLF" | "LF"): CharsetFault {
  const rec = (suggested ?? "lf").toLowerCase();
  const msg =
    resolveLocale(locale) === "en"
      ? `[MIXED_EOL; not_applied] Refused to write ${absPath}: file contains mixed CRLF and LF line endings. ` +
        `Run /enpin fix ${absPath} (or /enpin-normalize-eol ${absPath} --to ${rec}) before editing.`
      : `[MIXED_EOL; not_applied] 拒写 ${absPath}：文件同时包含 CRLF 与 LF（混合换行）。` +
        `直接写入会将全文行尾统一，已拒绝修改；文件仍可正常读取。` +
        `请先执行 /enpin fix（或 /enpin-normalize-eol ${absPath} --to ${rec}）一键统一为多数行尾后再修改。`;
  return new CharsetFault(msg, {
    code: "MIXED_EOL",
    category: "policy",
    phase: "validate",
    outcome: "not_applied",
    retryable: false,
    actionHint: `Normalize line endings first via Enpin MCP fix(action='normalize_eol', to='${(suggested ?? "LF").toUpperCase()}').`,
    eol: "MIXED",
  });
}

async function readAsUtf8Buffer(
  absPath: string,
  opts?: {
    observe?: (key: string, hash: string) => void;
    notify?: (note: string) => void;
    onMeta?: (meta: ReadFileMeta) => void;
  },
): Promise<Buffer> {
  const cacheKey = normalizePathKey(path.resolve(absPath));
  const cached = reusableDecodedRead(cacheKey);
  const [curStamp, found] = await Promise.all([
    stat(absPath, { bigint: true }).then((st) => st.isFile() ? stampFromStat(st) : null, () => null),
    // An external config edit cannot increment the generation until it is observed.
    cached ? findNearestConfig(path.dirname(absPath)) : null,
  ]);
  const curGen = configGeneration();
  if (isFreshCacheHit(cached, curStamp, curGen) &&
      (found ? sameResolvedRule(cached.rule, resolveFileRule(absPath, found)) : cached.rule.adaptive === true)) {
    const notify = opts?.notify ?? ((note: string) => pushEncodingNote(absPath, note));
    for (const warning of cached.warnings) notify(warning);
    if (cached.note) notify(cached.note);
    if (opts?.observe) opts.observe(cached.key, cached.rawSha1);
    opts?.onMeta?.(cached.meta);
    return cached.utf8Buf;
  }

  // Coalesce concurrent cold reads of the exact same path+stamp+configGen so N parallel callers share
  // 1 disk read, 1 classification, 1 DBCS decode, and 1 SHA-1 computation instead of N redundant copies.
  const inflightKey = curStamp ? `${cacheKey}\u0000${curGen}\u0000${curStamp.size}\u0000${curStamp.mtimeNs ?? curStamp.mtimeMs}` : null;
  let pending = inflightKey ? inFlightReads.get(inflightKey) : undefined;
  if (!pending) {
    const loadPromise = (async (): Promise<ColdReadPayload> => {
      const [raw, key] = await Promise.all([readFile(absPath), baselineKey(absPath)]);
      if (detectSupportedImageMimeType(raw)) {
        return { utf8Buf: raw, isBinaryOrImage: true, warnings: [], note: null };
      }
      const plan = await resolveReadPlan(absPath, raw);
      if (plan.verdict.kind === "binary") {
        return { utf8Buf: raw, isBinaryOrImage: true, warnings: plan.warnings, note: plan.note };
      }
      const rawSha1 = sha1(raw);
      const utf8Buf =
        plan.encoding === "UTF-8" || plan.encoding === "BINARY" || plan.encoding === "UNKNOWN"
          ? raw
          : Buffer.from(decodeToUtf8(raw, plan.encoding), "utf-8");
      const meta: ReadFileMeta = {
        encoding: plan.encoding,
        kind: plan.verdict.kind,
        bom: plan.verdict.bom,
        lineEnding: detectLineEndingKind(raw, plan.verdict.encoding),
        transcoded: plan.transcoded,
        bytesOnDisk: raw.length,
        hashlines: plan.rule.hashlines,
      };
      if (curStamp && curStamp.size === raw.length) {
        const memBytes = raw === utf8Buf ? raw.length : raw.length + utf8Buf.length;
        stashDecodedRead(cacheKey, {
          stamp: curStamp,
          configGen: configGeneration(),
          fromRead: true,
          raw,
          utf8Buf,
          rawSha1,
          key,
          meta,
          verdict: plan.verdict,
          rule: plan.rule,
          warnings: plan.warnings,
          note: plan.note,
          memBytes,
        });
      }
      return { utf8Buf, isBinaryOrImage: false, key, rawSha1, meta, warnings: plan.warnings, note: plan.note };
    })();
    pending = loadPromise;
    if (inflightKey) {
      inFlightReads.set(inflightKey, loadPromise);
      void loadPromise.finally(() => {
        if (inFlightReads.get(inflightKey) === loadPromise) inFlightReads.delete(inflightKey);
      });
    }
  }

  const payload = await pending;
  const notify = opts?.notify ?? ((note: string) => pushEncodingNote(absPath, note));
  for (const warning of payload.warnings) notify(warning);
  if (payload.note) notify(payload.note);
  if (payload.isBinaryOrImage) return payload.utf8Buf;
  if (opts?.observe && payload.key && payload.rawSha1) opts.observe(payload.key, payload.rawSha1);
  if (payload.meta) opts?.onMeta?.(payload.meta);
  return payload.utf8Buf;
}

function isNotFound(e: unknown): boolean {
  return (e as { code?: string })?.code === "ENOENT";
}

/** Replacing a hard-linked path with a fresh inode would silently leave the other names on stale content. */
function hardLinkError(absPath: string, nlink: number, locale?: LocaleMode): CharsetFault {
  const msg =
    resolveLocale(locale) === "en"
      ? `[HARDLINK_REFUSED; not_applied] Refused to write ${absPath}: file has ${nlink} hard links; atomic replacement would detach sibling links.`
      : `[HARDLINK_REFUSED; not_applied] 拒写 ${absPath}：该文件有 ${nlink} 个硬链接。替换会断开与其他路径名的关联，已拒绝写入。请直接修改原文件或先解除硬链接。`;
  return new CharsetFault(msg, {
    code: "UNSUPPORTED_FILE",
    category: "policy",
    phase: "validate",
    outcome: "not_applied",
    retryable: false,
    actionHint: "Unlink extra hard links or modify a single-link file directly.",
  });
}

const symlinkError = (absPath: string, locale?: LocaleMode): CharsetFault =>
  new CharsetFault(
    resolveLocale(locale) === "en"
      ? `[SYMLINK_REFUSED; not_applied] Refused to write ${absPath}: path is a symbolic link. Edit the link target directly.`
      : `[SYMLINK_REFUSED; not_applied] 拒写 ${absPath}：该路径为符号链接（symlink）。为防止替换符号链接本身或引发安全竞态，已拒绝写入。请直接对目标文件进行修改。`,
    {
      code: "UNSUPPORTED_FILE",
      category: "policy",
      phase: "validate",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Resolve and target the real file behind the symbolic link.",
    },
  );

/** Read the target file once prior to writing (returns null if the file does not exist yet). Rejects symlinks. */
async function readExistingOrNull(absPath: string, checkedStat?: BigIntStats): Promise<Buffer | null> {
  try {
    const lst = checkedStat ?? await lstat(absPath);
    if (lst.isSymbolicLink()) throw symlinkError(absPath);
    if (lst.isFile() && lst.nlink > 1) throw hardLinkError(absPath, Number(lst.nlink));
    if (!lst.isFile()) return null;
    return await readFile(absPath);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

function gate1Message(
  absPath: string,
  text: string,
  bad: string[],
  enc: string,
  strategy: string,
  locale?: LocaleMode,
): string {
  const details = unmappableDetails(text, enc, 12);
  const list = details.length > 0 ? formatUnmappableDetails(details) : charListMessage(bad.slice(0, 12));
  const more = bad.length > 12 ? (resolveLocale(locale) === "en" ? `... (${bad.length} distinct chars)` : `…共 ${bad.length} 个不同字符`) : "";
  const isGb = isGBEncoding(enc);
  const isGb18030 = normalizeEncoding(enc) === "GB18030";

  if (resolveLocale(locale) === "en") {
    const suggestion = isGb && !isGb18030
      ? `Replace unsupported chars, or set "writeEncoding" to "GB18030" or "UTF-8".`
      : `Replace unsupported chars, or set "writeEncoding" to "UTF-8".`;
    return `[GATE1_UNMAPPABLE; not_applied] Refused to write ${absPath}: ${enc} cannot represent ${list}${more}. ${suggestion} (unmappable="${strategy}")`;
  }

  let suggestion: string;
  if (isGb && !isGb18030) {
    suggestion = `建议替换上述字符，或将该目录/pattern 的 "writeEncoding" 改为 "GB18030"（GBK 超集，原 GBK 字节保持不变）或 "UTF-8"。`;
  } else if (isGb18030) {
    suggestion = `建议替换上述字符，或将 "writeEncoding" 改为 "UTF-8"。`;
  } else {
    suggestion = `建议替换上述字符，或将 "writeEncoding" 改为可覆盖上述码点的编码（如 UTF-8 或 GB18030）。`;
  }

  const stratOptions =
    isGb && !isGb18030
      ? `（当前 unmappable="${strategy}"；也可设为 "escape" 转为 \\uXXXX，或设为 "drop-to-gb18030" 自动升为 GB18030）`
      : `（当前 unmappable="${strategy}"；也可设为 "escape" 转为 \\uXXXX）`;

  return (
    `[GATE1_UNMAPPABLE; not_applied] 闸门 1 拒写 ${absPath}：目标编码 ${enc} 无法表示以下内容（写出将变为 '?'）：` +
    `${list}${more}。${suggestion}${stratOptions}`
  );
}

function applyGate1(
  plan: WritePlan,
  text: string,
  absPath: string,
): { encoding: string; text: string; note: string | null } {
  const enc = plan.encoding!;
  const strategy = plan.rule?.unmappable ?? "error";
  const locale = plan.rule?.locale;
  // Leading U+FEFF is already gated by Gate 3 (`rejectIfBomIntoGB`) and stripped by `encodeForWrite`
  // (re-applied at the byte level via `plan.addBom`), so Gate 1 checks the body text.
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (canEncodeAll(body, enc)) return { encoding: enc, text: body, note: null };
  const bad = unmappableChars(body, enc);
  if (bad.length === 0) return { encoding: enc, text: body, note: null };
  if (strategy === "escape") {
    const escaped = escapeUnmappable(body, enc);
    return {
      encoding: enc,
      text: escaped,
      note:
        `闸门 1（escape）：${bad.length} 个 ${enc} 无法表示的字符已转为 \\uXXXX 转义：` +
        `${charListMessage(bad.slice(0, 12))}`,
    };
  }
  if (strategy === "drop-to-gb18030" && isGBEncoding(enc) && normalizeEncoding(enc) !== "GB18030") {
    if (unmappableChars(body, "GB18030").length === 0) {
      return {
        encoding: "GB18030",
        text: body,
        note:
          `闸门 1（drop-to-gb18030）：${enc} 无法表示 ${charListMessage(bad.slice(0, 12))}，` +
          `本次已升为 GB18030 写出`,
      };
    }
    throw new CharsetFault(gate1Message(absPath, text, unmappableChars(text, "GB18030"), "GB18030", strategy, locale), {
      code: "UNMAPPABLE",
      category: "policy",
      phase: "encode",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Replace unsupported characters or change target encoding explicitly.",
      encoding: "GB18030",
    });
  }
  throw new CharsetFault(gate1Message(absPath, text, bad, enc, strategy, locale), {
    code: "UNMAPPABLE",
    category: "policy",
    phase: "encode",
    outcome: "not_applied",
    retryable: false,
    actionHint: `Replace unsupported characters for ${enc} or change target encoding explicitly.`,
    encoding: enc,
  });
}

function encodeForWrite(
  plan: WritePlan,
  encoding: string,
  text: string,
  absPath: string,
  prevRaw: Buffer | null,
): { bytes: Buffer; text: string; bomLen: number; provenLossless: boolean } {
  // Strip any leading U+FEFF from the text body and restore BOM at the byte level via plan.addBom.
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  // Unified line ending handling across all encodings
  const kind: LineEndingKind | null =
    prevRaw === null ? null : detectLineEndingKind(prevRaw, plan.verdict?.encoding ?? encoding);
  if (kind === "MIXED") {
    const suggested = dominantLineEndingStyle(prevRaw!, plan.verdict?.encoding ?? encoding);
    throw mixedLineEndingError(absPath, plan.rule?.locale, suggested);
  }
  let restored = body;
  if (kind === "CRLF" || kind === "LF") {
    restored = restoreLineEndings(body, kind);
  } else if (kind === null && plan.rule?.newFileLineEnding) {
    restored = restoreLineEndings(body, plan.rule.newFileLineEnding);
  }

  const upper = encoding.toUpperCase();
  if (!isWellFormed(restored)) {
    throw new CharsetFault(
      resolveLocale(plan.rule?.locale) === "en"
        ? `[INVALID_UNICODE; not_applied] Refused to write ${absPath}: content contains lone UTF-16 surrogates.`
        : upper === "UTF-8"
          ? `[INVALID_UNICODE; not_applied] 拒写 ${absPath}：内容含孤立 UTF-16 代理项，UTF-8 编码会产生 U+FFFD，已拒绝落盘。`
          : `[INVALID_UNICODE; not_applied] 拒写 ${absPath}：内容含孤立 UTF-16 代理项，已拒绝落盘。`,
      {
        code: "UNMAPPABLE",
        category: "input",
        phase: "encode",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Remove lone UTF-16 surrogate code units from the text before writing.",
        encoding,
      },
    );
  }
  if (upper === "UTF-8") {
    const bom = plan.addBom === "utf8" ? BOM_BYTES.utf8 : Buffer.alloc(0);
    const bodyBytes = Buffer.from(restored, "utf-8");
    const out = bom.length ? Buffer.concat([bom, bodyBytes]) : bodyBytes;
    if (bom.length === 0 && containsNul(out)) {
      throw new CharsetFault(
        resolveLocale(plan.rule?.locale) === "en"
          ? `[UNENCODABLE; not_applied] Refused to write ${absPath}: content contains NUL bytes and would classify as binary.`
          : `[UNENCODABLE; not_applied] 拒写 ${absPath}：内容包含 NUL 字节，落盘后将被判为二进制文件，已拒绝写入。`,
        {
          code: "UNMAPPABLE",
          category: "policy",
          phase: "encode",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Remove NUL (0x00) characters before writing text files.",
          encoding: "UTF-8",
        },
      );
    }
    return { bytes: out, text: restored, bomLen: bom.length, provenLossless: true };
  }

  const bytes = encodeFromUtf8(restored, encoding);
  const bom =
    plan.addBom === "utf16le" ? BOM_BYTES.utf16le : plan.addBom === "utf16be" ? BOM_BYTES.utf16be : Buffer.alloc(0);
  const out = bom.length ? Buffer.concat([bom, bytes]) : bytes;
  if ((bom.length === 0 && containsNul(out)) || (upper === "UTF-16LE" && bom.length > 0 && restored.startsWith("\u0000"))) {
    throw new CharsetFault(
      resolveLocale(plan.rule?.locale) === "en"
        ? `[UNENCODABLE; not_applied] Refused to write ${absPath}: encoded output contains NUL bytes that would classify as binary.`
        : `[UNENCODABLE; not_applied] 拒写 ${absPath}：编码输出包含 NUL 字节，落盘后将被判为二进制文件，已拒绝写入。`,
      {
        code: "UNMAPPABLE",
        category: "policy",
        phase: "encode",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Remove NUL (0x00) characters before writing text files.",
        encoding,
      },
    );
  }
  // When fastCanEncodeAll already proved every scalar value round-trips cleanly without combining sequences,
  // decoding the full output buffer again is redundant.
  const fastOk = fastCanEncodeAll(restored, encoding) === true;
  if (!fastOk && decodeToUtf8(out.subarray(bom.length), encoding) !== restored) {
    throw new CharsetFault(
      `拒写 ${absPath}：内容经 ${encoding} 编码后解码不一致，已拒绝落盘。可将 writeEncoding 改为 UTF-8 或 GB18030。`,
      {
        code: "UNMAPPABLE",
        category: "policy",
        phase: "encode",
        outcome: "not_applied",
        retryable: false,
        actionHint: `Replace characters that do not round-trip in ${encoding}, or change target encoding.`,
        encoding,
      },
    );
  }
  return { bytes: out, text: restored, bomLen: bom.length, provenLossless: true };
}

/**
 * Verify written bytes, BOM integrity, and explicit target-encoding decoding on disk.
 * Never re-guesses against UTF-8 when the target encoding is already known (avoids false positives on
 * valid GBK byte sequences like `c2 a9` ("漏") that also satisfy UTF-8 grammar).
 */
export async function verifyWritten(
  absPath: string,
  expectedBytes: Buffer,
  expectedText: string,
  encoding: string,
  _rule: ResolvedConfig,
  bomLen = 0,
  provenLossless = false,
): Promise<string | null> {
  let written: Buffer;
  try {
    written = await readFile(absPath);
  } catch (e) {
    return `写后无法回读（${(e as Error).message}）`;
  }
  if (Buffer.compare(written, expectedBytes) !== 0) {
    return `写后回读的字节与预期不一致（${written.length}B vs ${expectedBytes.length}B，可能被其它进程改写）`;
  }
  const encU = normalizeEncoding(encoding).toUpperCase();
  if (bomLen > 0) {
    const expectedBom = bomBytesFor(encU);
    if (!expectedBom || written.length < expectedBom.length || !written.subarray(0, expectedBom.length).equals(expectedBom)) {
      return `写后 BOM 与期望 ${encU} 不符`;
    }
  } else if (encU !== "UTF-16LE" && encU !== "UTF-16BE" && containsNul(written)) {
    return `写后字节包含 NUL（将被判定为 BINARY），与期望文本编码 ${encU} 不符`;
  }
  const body = bomLen > 0 ? written.subarray(bomLen) : written;
  if (encU === "UTF-8" && !isUtf8(body)) {
    return `写后字节未通过严格 UTF-8 校验`;
  }
  // written is already byte-identical to expectedBytes; only re-decode if caller did not prove lossless round-trip.
  if (!provenLossless && fastCanEncodeAll(expectedText, encU) !== true) {
    const text = encU === "UTF-8" ? body.toString("utf-8") : decodeToUtf8(body, encU);
    if (text !== expectedText) {
      const i = firstDiffIndex(text, expectedText);
      return `写后按 ${encU} 解码与期望文本不一致（首个差异偏移 ${i}）`;
    }
  }
  return null;
}

function firstDiffIndex(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export interface WriteSeam {
  writeBytes: (absPath: string, bytes: Buffer, expectedPrevRaw?: Buffer | null) => Promise<void>;
}

export const defaultWriteSeam: WriteSeam = { writeBytes: atomicReplace };

export interface WriteOutcome {
  readonly applied: boolean;
  readonly changed?: boolean;
  readonly verified: boolean;
  readonly committed: boolean;
  readonly commitSkippedReason?: string;
  readonly commitError?: string;
  readonly undoId?: number;
  readonly version: string;
  readonly encoding: string;
  readonly bom: boolean;
  readonly eol: LineEndingKind;
  readonly bytesOnDisk: number;
}

function assertSessionEpoch(scope: ReadScope, epoch: number): void {
  if (scope.epoch !== epoch) {
    throw new EditError("STALE_PLAN", "Session changed while write was pending. Re-read before writing.");
  }
}

export async function writeFileDetailed(
  absPath: string,
  utf8content: string,
  scope = defaultReadScope,
  expectedVersion?: string,
  seam: WriteSeam = defaultWriteSeam,
  signal?: AbortSignal,
  capturedEpoch?: number,
  callerId?: string,
): Promise<WriteOutcome> {
  const epoch = capturedEpoch ?? scope.epoch;
  checkEditAbort(signal);
  assertSessionEpoch(scope, epoch);
  return withPathLock(
    absPath,
    () => writeEncodedLocked(absPath, utf8content, seam, scope, epoch, expectedVersion, signal, callerId),
    { signal },
  );
}

async function writeEncoded(
  absPath: string,
  utf8content: string,
  seam: WriteSeam = defaultWriteSeam,
  scope = defaultReadScope,
  opts?: { signal?: AbortSignal; epoch?: number; onOutcome?: (outcome: WriteOutcome) => void },
): Promise<void> {
  const epoch = opts?.epoch ?? scope.epoch;
  checkEditAbort(opts?.signal);
  assertSessionEpoch(scope, epoch);
  const outcome = await withPathLock(
    absPath,
    () => writeEncodedLocked(absPath, utf8content, seam, scope, epoch, undefined, opts?.signal),
    { signal: opts?.signal },
  );
  opts?.onOutcome?.(outcome);
}

async function writeEncodedLocked(
  absPath: string,
  utf8content: string,
  seam: WriteSeam,
  scope: ReadScope,
  epoch: number,
  expectedVersion?: string,
  signal?: AbortSignal,
  callerId?: string,
): Promise<WriteOutcome> {
  checkEditAbort(signal);
  assertSessionEpoch(scope, epoch);
  // Single preflight lstat + write-permission check shared with atomicReplace (eliminates one redundant adjacent lstat)
  // and rejects non-regular, hardlinked, symlinked, or read-only targets before reading or taking the no-op path.
  let preflightStat: { readonly dev: bigint; readonly ino: bigint; readonly mode: number } | null = null;
  try {
    const lst = await lstat(absPath, { bigint: true });
    if (lst.isSymbolicLink()) throw symlinkError(absPath);
    if (!lst.isFile()) {
      throw new CharsetFault(`[UNSUPPORTED_FILE; not_applied] Refused to write non-regular file: ${absPath}`, {
        code: "UNSUPPORTED_FILE",
        category: "policy",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Only regular text files may be written.",
      });
    }
    if (lst.nlink > 1n) throw hardLinkError(absPath, Number(lst.nlink));
    await access(absPath, constants.W_OK);
    if ((lst.mode & 0o222n) === 0n) {
      throw new CharsetFault(`[PERMISSION_DENIED; not_applied] EACCES: Refused to write read-only file: ${absPath}`, {
        code: "PERMISSION_DENIED",
        category: "io",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Make the file writable before retrying.",
      });
    }
    preflightStat = { dev: lst.dev, ino: lst.ino, mode: Number(lst.mode) };
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  // Overlap pre-write disk read and canonical baseline key resolution in parallel.
  const [prevRaw, key] = await Promise.all([readExistingOrNull(absPath), baselineKey(absPath)]);
  // Check explicit request-level expectedVersion BEFORE plan/Gate checks so stale multi-agent writers
  // always receive a deterministic STALE_VERSION rejection.
  if (expectedVersion !== undefined) {
    const actualVersion = prevRaw === null ? "absent" : sha1(prevRaw);
    if (actualVersion !== expectedVersion) {
      throw new CharsetFault(
        resolveLocale() === "en"
          ? `[STALE_VERSION; not_applied] Refused to write ${absPath}: expectedVersion=${expectedVersion} does not match on-disk version (${actualVersion}). Re-read before writing.`
          : `[STALE_VERSION; not_applied] 拒写 ${absPath}：请求版本 ${expectedVersion} 与磁盘当前版本（${actualVersion}）不一致。请重新读取后再写入。`,
        {
          code: "STALE_VERSION",
          category: "conflict",
          phase: "validate",
          outcome: "not_applied",
          retryable: true,
          actionHint: "Re-read using Enpin MCP read, then retry with the latest version.",
          fileBytes: prevRaw?.length,
        },
      );
    }
  }
  const plan = await resolveWritePlan(absPath, utf8content, prevRaw);
  const locale = plan.rule?.locale;
  if (plan.reject) {
    const rejectCode =
      plan.kind === "binary"
        ? "BINARY_FILE"
        : plan.verdict?.crossFamilyAmbiguous
          ? "AMBIGUOUS_ENCODING"
          : "UNKNOWN_ENCODING";
    throw new CharsetFault(`[GATE3_REJECTED; not_applied] ${plan.reject}`, {
      code: rejectCode,
      category: "policy",
      phase: "detect",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Inspect the file with Enpin MCP check and resolve or declare its encoding before writing.",
      encoding: plan.verdict?.encoding,
      fileBytes: prevRaw?.length,
    });
  }
  for (const w of plan.warnings) pushEncodingNote(absPath, w);

  const g1 = applyGate1(plan, utf8content, absPath);
  if (g1.note) pushEncodingNote(absPath, g1.note);
  const { bytes, text, bomLen, provenLossless } = encodeForWrite(plan, g1.encoding, g1.text, absPath, prevRaw);

  if (expectedVersion === undefined) {
    const remembered = lookupObservedBaseline(scope, key, callerId);
    if (remembered !== undefined) {
      if (prevRaw === null) {
        throw new CharsetFault(
          resolveLocale(locale) === "en"
            ? `[STALE_READ; not_applied] Refused to write ${absPath}: file was deleted externally after the last read.`
            : `[STALE_READ; not_applied] 拒写 ${absPath}：文件自上次读取后已被外部删除。请重新确认后再操作。`,
          {
            // Baseline-guarded staleness reports STALE_READ like Rust and the N-API bridge; only an
            // explicit expectedVersion mismatch below reports STALE_VERSION.
            code: "STALE_READ",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: true,
            actionHint: "Verify file existence and re-read before writing.",
          },
        );
      }
      if (sha1(prevRaw) !== remembered) {
        throw new CharsetFault(
          resolveLocale(locale) === "en"
            ? `[STALE_READ; not_applied] Refused to write ${absPath}: file was modified externally since the last read. Re-read before writing.`
            : `[STALE_READ; not_applied] 拒写 ${absPath}：文件自上次读取后已被外部修改（磁盘内容与读取基线不一致）。请重新读取该文件后再修改。`,
          {
            code: "STALE_READ",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: true,
            actionHint: "Re-read using Enpin MCP read, then rebuild the write.",
            fileBytes: prevRaw.length,
          },
        );
      }
    }
  }

  const verify = plan.rule?.verifyWrite !== false;
  const existed = prevRaw !== null;
  checkEditAbort(signal);
  assertSessionEpoch(scope, epoch);

  // Validated no-op fast path: when an existing regular writable file already has exact byte parity after all
  // expectedVersion, Gate 1/3, encoding, BOM, EOL, STALE_READ, cancellation, and session checks pass, re-verify
  // live identity + bytes and return without replacement, mtime/inode churn, undo payload, or auto-commit.
  // Missing files (including empty new files) always proceed to create the file on disk.
  if (existed && prevRaw !== null && bytes.equals(prevRaw)) {
    let liveStat: import("node:fs").BigIntStats;
    try {
      liveStat = await lstat(absPath, { bigint: true });
    } catch {
      throw new EditError("STALE_PLAN", `Target file disappeared while validating no-op write: ${absPath}`);
    }
    if (liveStat.isSymbolicLink()) throw symlinkError(absPath);
    if (!liveStat.isFile()) {
      throw new CharsetFault(`[UNSUPPORTED_FILE; not_applied] Refused to write non-regular file: ${absPath}`, {
        code: "UNSUPPORTED_FILE",
        category: "policy",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Only regular text files may be written.",
      });
    }
    if (liveStat.nlink > 1n) throw hardLinkError(absPath, Number(liveStat.nlink));
    await access(absPath, constants.W_OK);
    if ((liveStat.mode & 0o222n) === 0n) {
      throw new CharsetFault(`[PERMISSION_DENIED; not_applied] EACCES: Refused to write read-only file: ${absPath}`, {
        code: "PERMISSION_DENIED",
        category: "io",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Make the file writable before retrying.",
      });
    }
    if (preflightStat && (liveStat.dev !== preflightStat.dev || liveStat.ino !== preflightStat.ino)) {
      throw new EditError("STALE_PLAN", `Target file identity changed while validating no-op write: ${absPath}`);
    }
    const current = await readExistingOrNull(absPath);
    if (current === null || !current.equals(prevRaw)) {
      throw new CharsetFault(
        resolveLocale(locale) === "en"
          ? `[STALE_VERSION; not_applied] File changed externally while validating no-op write: ${absPath}. Re-read before retrying.`
          : `[STALE_VERSION; not_applied] 验证无变更写入期间文件已被外部修改：${absPath}。请重新读取后再操作。`,
        {
          code: "STALE_VERSION",
          category: "conflict",
          phase: "validate",
          outcome: "not_applied",
          retryable: true,
          actionHint: "Re-read using Enpin MCP read before retrying.",
        },
      );
    }
    checkEditAbort(signal);
    assertSessionEpoch(scope, epoch);
    const version = sha1(prevRaw);
    if (scope.epoch === epoch) {
      recordBaseline(scope, key, version);
      recordCallerBaseline(scope, callerId, key, version);
    }
    return {
      applied: false,
      changed: false,
      verified: true,
      committed: false,
      version,
      encoding: g1.encoding,
      bom: bomLen > 0,
      eol: detectLineEndingKind(prevRaw, g1.encoding),
      bytesOnDisk: prevRaw.length,
    };
  }

  try {
    // Ensure parent directory exists ONLY after all validation gates (expectedVersion, Gate 3, Gate 1, STALE_READ, abort, epoch) pass.
    if (!existed) await mkdir(path.dirname(absPath), { recursive: true });
    if (seam === defaultWriteSeam) {
      await atomicReplace(
        absPath,
        bytes,
        prevRaw,
        undefined,
        signal,
        rename,
        open,
        {
          preflightChecked: true,
          preflightMode: preflightStat?.mode,
          beforeRenameSync: () => assertSessionEpoch(scope, epoch),
        },
      );
    } else {
      assertSessionEpoch(scope, epoch);
      await seam.writeBytes(absPath, bytes, prevRaw);
    }
  } catch (e) {
    if (e instanceof CharsetFault || e instanceof EditError) throw e;
    throw new CharsetFault(
      resolveLocale(locale) === "en"
        ? `[WRITE_FAILED; unknown] Failed writing ${absPath}: ${(e as Error).message}. Disk state is unverified; re-read before retrying.`
        : `[WRITE_FAILED; unknown] 写入 ${absPath} 失败：${(e as Error).message}。磁盘当前状态未验证，请重新读取确认后再重试。` +
          `${g1.note ? `（${g1.note}）` : ""}`,
      {
        code: "WRITE_FAILED",
        category: "io",
        phase: "commit",
        outcome: "uncertain",
        retryable: false,
        actionHint: "Re-read the file to confirm on-disk state before retrying.",
        encoding: g1.encoding,
        eol: detectLineEndingKind(bytes, g1.encoding),
        fileBytes: prevRaw?.length ?? bytes.length,
      },
    );
  }
  const entry = await recordWrite(absPath, prevRaw, bytes, "write");
  // Gate 2 MUST pass before autoCommit is allowed to touch Git history.
  if (verify && plan.rule) {
    const problem = await verifyWritten(absPath, bytes, text, g1.encoding, plan.rule, bomLen, provenLossless);
    if (problem) {
      invalidatePathCaches(absPath);
      throw new CharsetFault(
        resolveLocale(locale) === "en"
          ? `[GATE2_VERIFY_FAILED; unknown] Post-write verification failed for ${absPath}: ${problem}. On-disk state was preserved without rollback and nothing was auto-committed; re-read before retrying.`
          : `[GATE2_VERIFY_FAILED; unknown] 闸门 2（写后自校验）失败：${problem}。` +
            (existed
              ? `磁盘内容与本次写入不一致（可能被其它进程改写，外部修改冲突），已保留磁盘现状（未回滚、未自动提交）；请重新读取后决定。`
              : `文件写前不存在，已保留写出的内容供检查（未删除、未自动提交）；请读取核对后决定。`) +
            `${g1.note ? `（${g1.note}）` : ""}`,
        {
          code: "WRITE_VERIFY_FAILED",
          category: "engine",
          phase: "verify",
          outcome: "uncertain",
          retryable: false,
          applied: true,
          verified: false,
          committed: false,
          actionHint: "Re-read the file to inspect on-disk bytes; nothing was auto-committed.",
          encoding: g1.encoding,
          eol: detectLineEndingKind(bytes, g1.encoding),
          fileBytes: prevRaw?.length ?? bytes.length,
        },
      );
    }
  }
  const commitRes = await autoCommit(absPath, plan.rule, "write", (note) => pushEncodingNote(absPath, note));
  afterWrite(absPath, bytes, scope, key, epoch, callerId);
  return {
    applied: true,
    changed: prevRaw === null || !prevRaw.equals(bytes),
    verified: verify && !!plan.rule,
    committed: commitRes.committed,
    ...(commitRes.skippedReason ? { commitSkippedReason: commitRes.skippedReason } : {}),
    ...(commitRes.error ? { commitError: commitRes.error } : {}),
    undoId: entry.id,
    version: sha1(bytes),
    encoding: g1.encoding,
    bom: bomLen > 0,
    eol: detectLineEndingKind(bytes, g1.encoding),
    bytesOnDisk: bytes.length,
  };
}

export async function prepareNewFileWrite(absPath: string, utf8content: string) {
  const prevRaw = await readExistingOrNull(absPath);
  if (prevRaw !== null) {
    throw new EditError("INVALID_INPUT", `Target file already exists: ${absPath}`);
  }
  const plan = await resolveWritePlan(absPath, utf8content, null);
  if (plan.reject) throw new EditError("UNENCODABLE", plan.reject);
  const g1 = applyGate1(plan, utf8content, absPath);
  const encoded = encodeForWrite(plan, g1.encoding, g1.text, absPath, null);
  return { plan, g1, ...encoded };
}

/** Invalidate every path-scoped cache (classify, decoded-read, sibling inference, and config if .enpin.json changed). */
export function invalidatePathCaches(absPath: string): void {
  invalidateClassifyCache(absPath);
  invalidateDecodedReadCache(absPath);
  invalidateSiblingInference(path.dirname(absPath));
  if ([CONFIG_FILENAME, ".pi-charset.json"].includes(path.basename(absPath))) {
    clearConfigCache();
  }
}

/** Pre-fill the unified content cache after a verified write/edit so chained edits and subsequent reads hit warm in ~0.03ms. */
async function warmCacheAfterWrite(
  absPath: string,
  key: string,
  raw: Buffer,
  text: string,
  encoding: string,
  bomLen: number,
  rule: ResolvedConfig,
  verdict: Verdict,
  version: string,
  eol: ReturnType<typeof detectLineEndingKind>,
): Promise<void> {
  if (raw.length > MAX_SINGLE_READ_CACHE_BYTES || rule.adaptive) return;
  try {
    const st = await stat(absPath, { bigint: true });
    if (!st.isFile() || Number(st.size) !== raw.length) return;
    const utf8Buf = encoding.toUpperCase() === "UTF-8" ? raw : Buffer.from(text, "utf8");
    const memBytes = raw === utf8Buf ? raw.length : raw.length + utf8Buf.length;
    stashDecodedRead(key, {
      stamp: stampFromStat(st),
      configGen: configGeneration(),
      raw,
      utf8Buf,
      rawSha1: version,
      key,
      meta: {
        encoding,
        kind: verdict.kind,
        bom: bomLen > 0,
        lineEnding: eol,
        transcoded: encoding.toUpperCase() !== "UTF-8",
        bytesOnDisk: raw.length,
      },
      verdict,
      rule,
      warnings: [],
      note: null,
      memBytes,
    });
  } catch { /* Non-fatal: cache simply stays cold on stat error. */ }
}

export function afterWrite(
  absPath: string,
  written: Buffer | null,
  scope: ReadScope,
  key: string,
  epoch: number,
  callerId?: string,
): void {
  updateWriteBaseline(absPath, written, scope, key, epoch, callerId);
}

function updateWriteBaseline(
  absPath: string, written: Buffer | string | null, scope: ReadScope, key: string, epoch: number, callerId?: string,
): void {
  invalidatePathCaches(absPath);
  if (scope.epoch === epoch) {
    const normCaller = normalizeCallerId(callerId);
    if (written === null) {
      scope.baselines.delete(key);
      if (normCaller) scope.callerBaselines?.get(normCaller)?.delete(key);
    } else {
      const hash = typeof written === "string" ? written : sha1(written);
      recordBaseline(scope, key, hash);
      if (normCaller) recordCallerBaseline(scope, normCaller, key, hash);
    }
  }
}

export function makeReadOperations(
  observe: (key: string, hash: string) => void = (key, hash) => recordBaseline(defaultReadScope, key, hash),
  notify?: (note: string) => void,
  onMeta?: (meta: ReadFileMeta) => void,
): ReadOperations {
  return {
    readFile: (absPath) => readAsUtf8Buffer(absPath, { observe, notify, onMeta }),
    access: (absPath) => access(absPath, constants.R_OK),
    detectImageMimeType: detectSupportedImageMimeTypeFromFile,
  };
}

export function makeWriteOperations(
  seam: WriteSeam = defaultWriteSeam,
  scope = defaultReadScope,
  opts?: { signal?: AbortSignal; epoch?: number; onOutcome?: (outcome: WriteOutcome) => void },
): WriteOperations {
  return {
    writeFile: (absPath, content) => writeEncoded(absPath, content, seam, scope, opts),
    mkdir: (dir) => mkdir(dir, { recursive: true }).then(() => undefined),
  };
}

const RENAME_RETRY_MS = [0, 8, 16, 32, 64, 128];

function isTransientLockError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  return code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "ENOTEMPTY" || code === "EDELET";
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function temporaryWriteFailure(error: unknown, isEdit: boolean): unknown {
  return isEdit
    ? new EditError("TEMP_WRITE_FAILED", `Could not prepare the temporary file. Target was not replaced: ${String(error)}`)
    : error;
}

/**
 * Atomic file replacement via same-directory temp file + fsync + rename with Windows transient-lock retries.
 * Rejects symbolic links explicitly to prevent replacing symlink targets or race vulnerabilities.
 * Preserves existing POSIX file permissions/mode.
 *
 * TOCTOU note:
 * When expectedPrevRaw is provided, destination state is re-checked immediately before rename.
 * Standard OS filesystem rename cannot perform cross-process atomic CAS without specialized platform
 * locks; this re-check minimizes the TOCTOU race window but cannot guarantee absolute elimination.
 */
export interface AtomicReplaceOptions {
  /** True when the caller already validated lstat/regular/nlink/W_OK under the same lock immediately before calling. */
  readonly preflightChecked?: boolean;
  /** Existing POSIX file mode captured during the caller's preflight lstat. */
  readonly preflightMode?: number;
  /** Synchronous invariant check invoked immediately before each rename submission (including retries) with zero intervening awaits. */
  readonly beforeRenameSync?: () => void;
  /** Optional observation of the renamed file; still requires live destination verification. */
  readonly renamedStageIdentity?: { value?: FileIdentity };
}

export async function atomicReplace(
  absPath: string,
  bytes: Buffer,
  expectedPrevRaw?: Buffer | null,
  // A guard may return a fresh lstat of absPath from this attempt for the ensuing byte check.
  beforeRename?: () => Promise<void | BigIntStats>,
  signal?: AbortSignal,
  renameFile = rename,
  openTemp = open,
  opts?: AtomicReplaceOptions,
): Promise<void> {
  let existingMode: number | undefined = opts?.preflightMode;
  if (!opts?.preflightChecked) {
    try {
      const lst = await lstat(absPath, { bigint: true });
      if (lst.isSymbolicLink()) throw symlinkError(absPath);
      if (!lst.isFile()) {
        throw new CharsetFault(`[UNSUPPORTED_FILE; not_applied] Refused to replace non-regular file: ${absPath}`, {
          code: "UNSUPPORTED_FILE",
          category: "policy",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Only regular text files may be replaced.",
        });
      }
      // The write path reports this before the replacement; the check stays here for any other caller.
      if (lst.nlink > 1n) throw hardLinkError(absPath, Number(lst.nlink));
      // POSIX rename checks directory permissions, not the destination's write
      // bit. Respect the existing file's access policy before replacing it.
      await access(absPath, constants.W_OK);
      if ((lst.mode & 0o222n) === 0n) {
        throw new CharsetFault(`[PERMISSION_DENIED; not_applied] EACCES: Refused to replace read-only file: ${absPath}`, {
          code: "PERMISSION_DENIED",
          category: "io",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Make the file writable before retrying.",
        });
      }
      existingMode = Number(lst.mode);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  const tmp = `${absPath}.${randomBytes(6).toString("hex")}.enpin.tmp`;
  const openMode = existingMode !== undefined ? existingMode & 0o777 : undefined;
  // Exclusive creation avoids following an unexpected existing temporary path.
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await openTemp(tmp, "wx", openMode);
  } catch (error) {
    throw temporaryWriteFailure(error, !!beforeRename);
  }
  // Remember the identity while the exclusive handle still refers to the file we made.
  // This proof is for cleanup only; inability to stat it does not change replacement behavior.
  let stagedIdentity: import("node:fs").BigIntStats | undefined;
  let leaveStageAlone = false;
  const ownsStageName = async () => {
    if (!stagedIdentity || stagedIdentity.ino === 0n) return false;
    const staged = stagedIdentity;
    const current = await lstat(tmp, { bigint: true }).catch(() => null);
    return current?.isFile() && !current.isSymbolicLink() && current.nlink === 1n &&
      current.dev === staged.dev && current.ino === staged.ino && current.birthtimeNs === staged.birthtimeNs;
  };
  try {
    try {
      try {
        stagedIdentity = await fh.stat({ bigint: true }).catch(() => undefined);
        await fh.writeFile(bytes);
        if (existingMode !== undefined) await fh.chmod(existingMode & 0o7777);
        // Temporary data sync stays enabled by default; the env flag is reserved exclusively for isolated
        // benchmark subprocesses measuring sync cost (`test/perf/compare-write.mjs --experimental-skip-temp-sync`).
        if ((process.env.ENPIN_EXPERIMENTAL_SKIP_TEMP_SYNC ?? process.env.PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC) !== "1") {
          await fh.sync();
        }
      } finally {
        await fh.close();
      }
    } catch (error) {
      throw temporaryWriteFailure(error, !!beforeRename);
    }

    for (let i = 0; ; i++) {
      // Recheck on every attempt, including after a Windows lock retry.
      const testPauseMs = Number((process.env.ENPIN_TEST_PAUSE_BEFORE_RENAME_MS ?? process.env.PI_CHARSET_TEST_PAUSE_BEFORE_RENAME_MS));
      if (i === 0 && Number.isFinite(testPauseMs) && testPauseMs > 0) {
        await sleep(Math.min(testPauseMs, 5000));
      }
      const checkedStat = await beforeRename?.();
      if (expectedPrevRaw !== undefined) {
        const current = await readExistingOrNull(absPath, checkedStat || undefined);
        const mismatch = expectedPrevRaw === null
          ? current !== null
          : current === null || !current.equals(expectedPrevRaw);
        if (mismatch) {
          const message = `拒写 ${absPath}：落盘前复核发现文件已被外部进程修改或删除。请重新读取确认后再操作。`;
          throw beforeRename ? new EditError("STALE_PLAN", message) : new CharsetFault(message, {
            code: "STALE_VERSION",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: true,
            actionHint: "Re-read the file before retrying.",
          });
        }
      }
      // Synchronous final check immediately before submitting rename (zero intervening awaits).
      checkEditAbort(signal);
      opts?.beforeRenameSync?.();
      if (process.platform === "win32") {
        if (existingMode !== undefined || expectedPrevRaw != null) requirePlainStreams(absPath);
        try {
          requirePlainStreams(tmp);
        } catch (error) {
          leaveStageAlone = true;
          throw error;
        }
      }
      try {
        leaveStageAlone = true;
        await renameFile(tmp, absPath);
        if (stagedIdentity && stagedIdentity.ino !== 0n && opts?.renamedStageIdentity) {
          opts.renamedStageIdentity.value = { dev: stagedIdentity.dev, ino: stagedIdentity.ino };
        }
        return;
      } catch (e) {
        const blocked = isTransientLockError(e);
        // For the native filesystem operation, the known lock/share errors can be
        // cleaned up if the original staged identity is still present. Unknown
        // results and injected providers are deliberately not assumed to be safe.
        if (renameFile === rename && blocked) leaveStageAlone = false;
        if (i >= RENAME_RETRY_MS.length - 1 || !blocked) throw e;
        // Keep the already-written temporary file rather than rewriting it.
        await sleep(RENAME_RETRY_MS[i + 1]);
        if (!(await ownsStageName())) {
          leaveStageAlone = true;
          throw e;
        }
      }
    }
  } finally {
    // A successful rename consumed the source name; any new occupant is not ours.
    // Do not touch the name after success or ambiguous submission. In cleanup
    // cases Node does not support conditional unlink by file handle. Checking
    // ownership narrows, but cannot remove, the race with external changes.
    if (!leaveStageAlone && await ownsStageName()) {
      try {
        if (process.platform === "win32") requirePlainStreams(tmp);
        await unlink(tmp);
      } catch {
        // Preserve the original failure and leave unverified staging data alone.
      }
    }
  }
}

/** Serialize in-process and same-user cross-process operations targeting the same canonical path. */
export async function withPathLock<T>(
  absPath: string,
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  return withCooperativeFileLocks([absPath], fn, opts);
}

export type FileIdentity = { readonly dev: number | bigint; readonly ino: number | bigint };
const sameIdentity = (a: FileIdentity, b: FileIdentity) =>
  toExactBigIntId(a.dev, "dev") === toExactBigIntId(b.dev, "dev") &&
  toExactBigIntId(a.ino, "ino") === toExactBigIntId(b.ino, "ino");

/**
 * Shared last-moment pre-unlink verification (used by patch delete, patch move, and undo of created files).
 * Verifies regular-file type, single link, writable permissions, optional dev/ino identity (64-bit BigInt safe for NTFS),
 * and exact bytes immediately before unlinking so externally replaced files (even with identical bytes) are preserved.
 */
export async function assertSafeRegularFileForDelete(
  absPath: string,
  expectedBytes: Buffer,
  expectedIdentity?: FileIdentity,
): Promise<void> {
  let st: import("node:fs").BigIntStats;
  try {
    st = await lstat(absPath, { bigint: true });
  } catch (e) {
    throw new EditError("STALE_PLAN", `Target file missing or unreadable before delete: ${absPath} (${(e as Error).message})`);
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || (st.mode & 0o222n) === 0n) {
    throw new EditError("UNSUPPORTED_FILE", `Refused to delete non-regular, linked, or read-only target: ${absPath}`);
  }
  try {
    await access(absPath, constants.W_OK);
  } catch {
    throw new EditError("UNSUPPORTED_FILE", `Target file is not writable before delete: ${absPath}`);
  }
  if (expectedIdentity && !sameIdentity(expectedIdentity, { dev: st.dev, ino: st.ino })) {
    throw new EditError("STALE_PLAN", `Target file identity (dev/ino) changed externally before delete: ${absPath}`);
  }
  const actual = await readFile(absPath).catch(() => null);
  if (!actual || !actual.equals(expectedBytes)) {
    throw new EditError("STALE_PLAN", `Target file bytes changed externally before delete: ${absPath}`);
  }
  requirePlainStreams(absPath);
}

export interface FileSnapshot {
  readonly absPath: string;
  readonly key: string;
  readonly raw: Buffer;
  readonly text: string;
  readonly encoding: string;
  readonly bomLength: number;
  readonly version: string;
  readonly generation: number;
  readonly rule: ResolvedConfig;
  readonly identity: FileIdentity;
  readonly verdict: Verdict;
  readonly piObservedPath?: string;
  readonly explicitVersion?: boolean;
  readonly callerId?: string;
}

function assertEditableFile(st: Stats, absPath: string): void {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o222) === 0) {
    throw new EditError("UNSUPPORTED_FILE", `Expected a regular writable file with no symbolic or hard links: ${absPath}`);
  }
}

/**
 * Refuse a leaf symbolic link before canonical resolution. `canonicalTarget` follows the leaf link through
 * `realpath`, which would silently redirect the edit onto the link target; the write tool rejects the same
 * path with SYMLINK_REFUSED and the Rust core checks `symlink_metadata` before canonicalizing.
 */
async function resolveEditableTarget(absPath: string): Promise<string> {
  const leafPath = path.resolve(absPath);
  let leaf: import("node:fs").BigIntStats | null;
  try {
    leaf = await lstat(leafPath, { bigint: true });
  } catch (e) {
    if (!isNotFound(e)) throw new EditError("UNSUPPORTED_FILE", `Cannot inspect ${leafPath}: ${String(e)}`);
    leaf = null;
  }
  if (leaf?.isSymbolicLink()) {
    throw new EditError("UNSUPPORTED_FILE", `Refused to edit symbolic link: ${leafPath}. Edit the link target directly.`);
  }
  return canonicalTarget(absPath);
}

function encodeExact(text: string, encoding: string): Buffer {
  return encoding === "UTF-8" ? Buffer.from(text, "utf8") : encodeFromUtf8(text, encoding);
}

function decodeExact(bytes: Buffer, encoding: string): string {
  if (encoding === "UTF-8") return bytes.toString("utf8");
  const fast = fastDecodeDbcs(bytes, encoding);
  if (fast !== null) return fast;
  return iconv.decode(bytes, encoding, { stripBOM: false });
}

export function loadSnapshot(
  absPath: string,
  scope: ReadScope,
  expectedVersion?: string,
  callerId?: string,
  freshSnapshot = false,
): Promise<FileSnapshot> {
  return loadEditSnapshot(absPath, scope, expectedVersion, callerId, freshSnapshot);
}

/** Capture the cache entry selected by Pi's session-local read baseline before queueing. */
export function capturePiEditSnapshot(absPath: string, scope: ReadScope): (() => Promise<FileSnapshot>) | undefined {
  const cacheKey = normalizePathKey(path.resolve(absPath));
  const entry = decodedReadCache.get(cacheKey);
  if (!entry?.fromRead || entry.key !== cacheKey || entry.configGen !== configGeneration() ||
      lookupObservedBaseline(scope, entry.key) !== entry.rawSha1) return undefined;
  const { stamp, rawSha1, configGen } = entry;
  const epoch = scope.epoch;

  // A queued edit holds only the receipt. Eviction sends it through the fresh path.
  return () => {
    assertSessionEpoch(scope, epoch);
    const candidate = decodedReadCache.get(cacheKey);
    if (configGeneration() !== configGen) {
      throw new EditError("STALE_PLAN", "Encoding configuration changed while the edit was queued.");
    }
    if (lookupObservedBaseline(scope, cacheKey) !== rawSha1) {
      throw new EditError("STALE_READ", "Observed source version changed while the edit was queued.");
    }
    if (candidate?.stamp !== stamp) {
      return loadSnapshot(absPath, scope, undefined, undefined, true).then((snapshot) => {
        if (snapshot.key !== cacheKey || !sameIdentity(stamp, snapshot.identity) || configGeneration() !== configGen) {
          throw new EditError("STALE_PLAN", "Target or configuration changed after snapshot eviction.");
        }
        if (snapshot.version !== rawSha1) throw new EditError("STALE_READ", "Source changed after snapshot eviction.");
        return snapshot;
      });
    }
    return loadEditSnapshot(absPath, scope, undefined, undefined, true, candidate);
  };
}

async function loadEditSnapshot(
  absPath: string,
  scope: ReadScope,
  expectedVersion: string | undefined,
  callerId: string | undefined,
  freshSnapshot: boolean,
  observedRead?: DecodedReadEntry,
): Promise<FileSnapshot> {
  const normCaller = normalizeCallerId(callerId);
  const resolved = await resolveEditableTarget(absPath);
  const key = normalizePathKey(resolved);
  let raw: Buffer;
  let identity: FileIdentity;
  let cachedHit: DecodedReadEntry | undefined;
  try {
    const initial = await lstat(resolved, { bigint: true });
    assertEditableFile(
      {
        isFile: () => initial.isFile(),
        isSymbolicLink: () => initial.isSymbolicLink(),
        nlink: Number(initial.nlink),
        mode: Number(initial.mode),
      } as Stats,
      absPath,
    );
    await access(resolved, constants.R_OK | constants.W_OK);
    const curStamp = stampFromStat(initial);
    const curGen = configGeneration();
    if (observedRead && (observedRead.key !== key || !sameIdentity(observedRead.stamp, initial))) {
      throw new EditError("STALE_PLAN", "Target path or file identity changed after the read.");
    }
    // Reviewed MCP output and Pi edits without a matching receipt use a fresh source.
    const candidate = observedRead ?? (freshSnapshot ? undefined
      : reusableDecodedRead(key) ?? reusableDecodedRead(normalizePathKey(path.resolve(absPath))));
    const fromPiRead = observedRead !== undefined && resolved === path.resolve(absPath) &&
      observedRead.configGen === curGen && observedRead.stamp.ino !== 0n && sameFileStamp(observedRead.stamp, curStamp);
    // The read API also exposes buffers. Take ownership and check the digest before planning.
    const observedRaw = fromPiRead ? Buffer.from(observedRead.raw) : undefined;
    if (
      candidate &&
      (observedRead ? observedRaw && sha1(observedRaw) === candidate.rawSha1 : isFreshCacheHit(candidate, curStamp, curGen)) &&
      candidate.verdict.kind !== "binary" &&
      candidate.verdict.kind !== "unknown" &&
      !detectSupportedImageMimeType(observedRaw ?? candidate.raw)
    ) {
      cachedHit = candidate;
      raw = observedRaw ?? candidate.raw;
      identity = { dev: initial.dev, ino: initial.ino };
    } else {
      const fh = await open(resolved, "r");
      try {
        const before = await fh.stat({ bigint: true });
        if (initial.dev !== before.dev || initial.ino !== before.ino) {
          throw new EditError("STALE_PLAN", "File identity changed during snapshot.");
        }
        raw = await fh.readFile();
        const after = await fh.stat({ bigint: true });
        if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
          throw new EditError("STALE_PLAN", "File changed during snapshot.");
        }
        identity = { dev: after.dev, ino: after.ino };
      } finally {
        await fh.close();
      }
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    if (isNotFound(error) && lookupObservedBaseline(scope, key, normCaller) !== undefined) {
      throw new EditError("STALE_READ", `Previously read file is missing: ${absPath}. Re-read it before editing.`);
    }
    throw new EditError(isNotFound(error) ? "NOT_FOUND" : "UNSUPPORTED_FILE", `Cannot open ${absPath}: ${String(error)}`);
  }
  const version = cachedHit ? cachedHit.rawSha1 : sha1(raw);
  if (expectedVersion !== undefined) {
    if (version !== expectedVersion) {
      throw new EditError(
        "STALE_VERSION",
        `Expected version ${expectedVersion} does not match on-disk version ${version} for ${absPath}. Re-read before editing.`,
      );
    }
  } else {
    const observed = lookupObservedBaseline(scope, key, normCaller);
    if (observed !== undefined && observed !== version) {
      throw new EditError("STALE_READ", `File changed after the last read: ${absPath}. Re-read it before editing.`);
    }
  }
  let plan: { encoding: string; verdict: Verdict; rule: ResolvedConfig; note: string | null };
  if (cachedHit) {
    const fromPiRead = cachedHit === observedRead;
    const canonicalRule = await effectiveRuleFor(resolved, raw, fromPiRead);
    // The shared cache can match aliases such as Windows 8.3 names.
    const cachedRule = fromPiRead ? cachedHit.rule : { ...cachedHit.rule, configDir: canonicalRule.configDir };
    const sameRule = sameResolvedRule(cachedRule, canonicalRule);
    if (fromPiRead && (cachedHit.configGen !== configGeneration() || !sameRule)) {
      throw new EditError("STALE_PLAN", "Encoding configuration changed after the read.");
    }
    if (sameRule) {
      plan = { encoding: cachedHit.meta.encoding, verdict: cachedHit.verdict, rule: canonicalRule, note: cachedHit.note };
    } else {
      cachedHit = undefined;
      plan = await resolveReadPlan(resolved, raw, true);
    }
  } else {
    plan = await resolveReadPlan(resolved, raw, true);
  }
  // Capture the config generation corresponding to the resolved plan so commitPlanLocked
  // detects any subsequent config reload or external .enpin.json change.
  const generation = configGeneration();
  if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown" || detectSupportedImageMimeType(raw)) {
    throw new EditError("UNSUPPORTED_FILE", plan.note ?? `File encoding is not known text: ${absPath}`);
  }
  // The read classifier calls an empty file UTF-8, but there are no source bytes to preserve.
  // Use an explicitly forced GB encoding for the first content, only for zero bytes.
  const declaredEmptyTarget = raw.length === 0 && plan.rule.force
    ? normalizeEncoding(plan.rule.writeEncoding || plan.rule.sourceEncoding) : null;
  const emptyGbTarget = declaredEmptyTarget && isGBEncoding(declaredEmptyTarget) ? declaredEmptyTarget : null;
  const encoding = emptyGbTarget ?? (plan.verdict.kind === "ascii"
    ? normalizeEncoding(plan.rule.writeEncoding || plan.rule.sourceEncoding) : plan.verdict.encoding);
  const bomLength = leadingBomLength(raw, encoding);
  const body = bomLength ? raw.subarray(bomLength) : raw;
  const text = cachedHit && cachedHit !== observedRead && cachedHit.meta.encoding === encoding && cachedHit.rule.readStrategy !== "config"
    ? (bomLength > 0 && cachedHit.utf8Buf.length >= 3 && cachedHit.utf8Buf[0] === 0xef && cachedHit.utf8Buf[1] === 0xbb && cachedHit.utf8Buf[2] === 0xbf
        ? cachedHit.utf8Buf.toString("utf8", 3)
        : cachedHit.utf8Buf.toString("utf8"))
    : decodeExact(body, encoding);
  // Skip redundant full-file re-encoding when the classifier already proved exact round-trip for these bytes.
  const provenByClassifier =
    !plan.verdict.hasFffd &&
    (plan.verdict.kind === "utf8" ||
      plan.verdict.kind === "utf8-bom" ||
      plan.verdict.kind === "utf16le" ||
      plan.verdict.kind === "utf16be" ||
      (plan.verdict.kind === "cjk" && plan.verdict.encoding === encoding));
  if (!provenByClassifier && (!isWellFormed(text) || plan.verdict.hasFffd || !encodeExact(text, encoding).equals(body))) {
    throw new EditError("UNSUPPORTED_FILE", `Original bytes do not round-trip as ${encoding}: ${absPath}`);
  }
  if (plan.encoding !== encoding && !emptyGbTarget && !(plan.verdict.kind === "ascii" && text === raw.toString("utf8"))) {
    throw new EditError("UNSUPPORTED_FILE", `Read encoding ${plan.encoding} conflicts with source encoding ${encoding}: ${absPath}`);
  }
  return {
    absPath: resolved,
    key,
    raw,
    text,
    encoding,
    bomLength,
    version,
    generation,
    rule: plan.rule,
    verdict: plan.verdict,
    identity,
    ...(cachedHit && cachedHit === observedRead ? { piObservedPath: absPath } : {}),
    ...(expectedVersion !== undefined ? { explicitVersion: true } : {}),
    ...(normCaller ? { callerId: normCaller } : {}),
  };
}

/** Acquire in-process and same-user cross-process locks in deterministic sorted canonical-key order to prevent deadlocks. */
export async function withPathLocks<T>(
  absPaths: readonly string[],
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  return withCooperativeFileLocks(absPaths, fn, opts);
}

export async function prepareEditWithPlan(
  absPath: string,
  planner: (before: string) => PlannedText,
  scope: ReadScope,
  expectedVersion?: string,
  callerId?: string,
  freshSnapshot = false,
) {
  const snapshot = await loadSnapshot(absPath, scope, expectedVersion, callerId, freshSnapshot);
  return prepareEditOutput(snapshot, planner(snapshot.text));
}

export async function prepareEdit(absPath: string, edits: readonly EditReplacement[], scope: ReadScope) {
  return prepareEditWithPlan(absPath, (before) => planEdits(before, edits), scope);
}

const unencodableEditError = (sample: string, encoding: string) => {
  const details = unmappableDetails(sample, encoding, 12);
  const formatted = details.length > 0 ? formatUnmappableDetails(details) : charListMessage(unmappableChars(sample, encoding).slice(0, 12));
  return new EditError("UNENCODABLE", `Not lossless in ${encoding}: ${formatted}`);
};

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameResolvedRule(a: ResolvedConfig, b: ResolvedConfig): boolean {
  return (
    a.configDir === b.configDir &&
    a.sourceEncoding === b.sourceEncoding &&
    a.writeEncoding === b.writeEncoding &&
    a.writeIntent === b.writeIntent &&
    a.readStrategy === b.readStrategy &&
    a.unmappable === b.unmappable &&
    a.verifyWrite === b.verifyWrite &&
    a.protectUtf8 === b.protectUtf8 &&
    a.preferSourceOverUtf8 === b.preferSourceOverUtf8 &&
    a.force === b.force &&
    a.newFileLineEnding === b.newFileLineEnding &&
    a.matchedPattern === b.matchedPattern &&
    a.autoCommit === b.autoCommit &&
    a.hashlines === b.hashlines &&
    a.locale === b.locale &&
    a.adaptive === b.adaptive &&
    sameStringArray(a.autoCandidates, b.autoCandidates) &&
    sameStringArray(a.warnings, b.warnings)
  );
}

export function prepareEditOutput(snapshot: FileSnapshot, plan: PlannedText) {
  if (plan.before !== snapshot.text) throw new EditError("STALE_PLAN", "The text plan was built from a different snapshot.");
  if (!plan.changed) return { snapshot, plan, bytes: snapshot.raw };
  // ASCII replacements are identical in every encoding family, so they stay safe on undecidable bytes;
  // anything else could be encoded in the wrong codec and mix encodings inside the file.
  if (snapshot.rule.adaptive && snapshot.verdict.crossFamilyAmbiguous && plan.ranges.some((r) => /[^\x00-\x7f]/.test(r.text))) {
    throw new EditError("AMBIGUOUS_ENCODING",
      `Ambiguous bytes (${snapshot.verdict.candidates.join(", ")}); non-ASCII edits could mix encodings. Declare "encoding" in ${CONFIG_FILENAME} or keep ASCII.`);
  }
  // snapshot.text was already proven lossless in snapshot.encoding at loadSnapshot; for non-combining codecs,
  // checking only the changed range texts is mathematically equivalent to checking all of plan.after (O(changed)).
  const combining = hasCombiningSequences(snapshot.encoding);
  let fastEnc: boolean | null;
  if (!combining) {
    fastEnc = true;
    for (const r of plan.ranges) {
      const check = fastCanEncodeAll(r.text, snapshot.encoding);
      if (check === false) { fastEnc = false; break; }
      if (check === null) { fastEnc = null; break; }
    }
  } else {
    fastEnc = fastCanEncodeAll(plan.after, snapshot.encoding);
  }
  if (fastEnc === false) {
    throw unencodableEditError(plan.after, snapshot.encoding);
  }
  // When every scalar value is proven encodable without combining sequences, splice untouched regions
  // directly from snapshot.raw via C++ memcpy and encode only the changed ranges.
  let bytes: Buffer | null = null;
  if (fastEnc === true && snapshot.raw.length > 16 * 1024) {
    bytes = spliceEditedBytes(snapshot.raw, snapshot.bomLength, plan.before, plan.ranges, snapshot.encoding, encodeExact);
  }
  let body: Buffer;
  if (bytes) {
    body = snapshot.bomLength ? bytes.subarray(snapshot.bomLength) : bytes;
  } else {
    body = encodeExact(plan.after, snapshot.encoding);
    if (fastEnc !== true && decodeExact(body, snapshot.encoding) !== plan.after) {
      throw unencodableEditError(plan.after, snapshot.encoding);
    }
    bytes = snapshot.bomLength ? Buffer.concat([snapshot.raw.subarray(0, snapshot.bomLength), body]) : body;
  }
  if (snapshot.encoding === "UTF-8" && snapshot.bomLength === 0 && body.subarray(0, 3).equals(BOM_BYTES.utf8)) {
    throw new EditError("UNENCODABLE", "A leading U+FEFF would introduce a BOM into a file without one.");
  }
  // The classifier probes BOM-less files for NUL and tests the UTF-32LE marker before UTF-16LE.
  if ((snapshot.bomLength === 0 && containsNul(body)) ||
      (snapshot.encoding === "UTF-16LE" && snapshot.bomLength > 0 && plan.after.startsWith("\u0000"))) {
    throw new EditError("UNENCODABLE", "Replacement would make the edited file classify as binary.");
  }
  // Some legacy codecs combine adjacent code points. Reject edits crossing an encoding boundary.
  if (combining) {
    const original: Buffer[] = [];
    const edited: Buffer[] = [];
    let end = 0;
    for (const edit of plan.ranges) {
      const untouched = encodeExact(plan.before.slice(end, edit.start), snapshot.encoding);
      original.push(untouched, encodeExact(plan.before.slice(edit.start, edit.end), snapshot.encoding));
      edited.push(untouched, encodeExact(edit.text, snapshot.encoding));
      end = edit.end;
    }
    const tail = encodeExact(plan.before.slice(end), snapshot.encoding);
    original.push(tail);
    edited.push(tail);
    if (!Buffer.concat(original).equals(snapshot.raw.subarray(snapshot.bomLength)) || !Buffer.concat(edited).equals(body)) {
      throw new EditError("UNENCODABLE", "Replacement crosses an encoding boundary and could change bytes outside the edit.");
    }
  }
  return { snapshot, plan, bytes };
}

export type PreparedEdit = Awaited<ReturnType<typeof prepareEdit>>;

export function plannedEditVersion(prepared: PreparedEdit): string {
  return prepared.plan.changed ? sha1(prepared.bytes) : prepared.snapshot.version;
}

export function checkEditAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new EditError("CANCELLED", "Operation cancelled before replacement.");
}

function assertCurrentEditContext(s: FileSnapshot, scope: ReadScope, epoch: number): void {
  if (scope.epoch !== epoch || s.generation !== configGeneration()) {
    throw new EditError("STALE_PLAN", "Session or encoding configuration changed during edit.");
  }
}

async function validatePreparedEditEnvironment(s: FileSnapshot, scope: ReadScope, epoch: number, signal?: AbortSignal) {
  const abs = s.absPath;
  checkEditAbort(signal);
  assertCurrentEditContext(s, scope, epoch);
  const [currentRule, currentPath] = await Promise.all([
    effectiveRuleFor(abs, s.raw, true),
    s.piObservedPath ? canonicalTarget(s.piObservedPath) : abs,
  ]);
  if (s.piObservedPath && normalizePathKey(currentPath) !== s.key) {
    throw new EditError("STALE_PLAN", "Target canonical path changed.");
  }
  // Check the destination after policy I/O so the replacement can reuse this stat immediately before reading its bytes.
  const current = await lstat(abs, { bigint: true }).catch(() => null);
  if (!current || !sameIdentity(s.identity, current)) throw new EditError("STALE_PLAN", "Target file identity changed.");
  assertEditableFile(
    {
      isFile: () => current.isFile(),
      isSymbolicLink: () => current.isSymbolicLink(),
      nlink: Number(current.nlink),
      mode: Number(current.mode),
    } as Stats,
    abs,
  );
  if (!sameResolvedRule(currentRule, s.rule)) {
    throw new EditError("STALE_PLAN", "Encoding configuration changed during edit.");
  }
  assertCurrentEditContext(s, scope, epoch);
  if (!s.explicitVersion) {
    const observed = lookupObservedBaseline(scope, s.key, s.callerId);
    if (observed !== undefined && observed !== s.version) throw new EditError("STALE_READ", "Observed source version changed.");
  }
  checkEditAbort(signal);
  return current;
}

function boundedSingleEditText(prepared: PreparedEdit) {
  const {snapshot, plan, bytes} = prepared;
  if (!plan.changed) return { textPreview: null, textPreviewNote: null };
  if (Math.max(snapshot.raw.length, bytes.length) > 64 * 1024) {
    return { textPreview: null, textPreviewNote: "text exceeds preview input budget" };
  }
  const old = decodeExact(snapshot.raw.subarray(snapshot.bomLength), snapshot.encoding);
  const next = decodeExact(bytes.subarray(snapshot.bomLength), snapshot.encoding);
  if (old !== plan.before || next !== plan.after || !isWellFormed(old) || !isWellFormed(next)) {
    return { textPreview: null, textPreviewNote: "text not available from the planned bytes" };
  }
  if (old === next) {
    return { textPreview: null, textPreviewNote: "byte-level metadata or encoding differs; decoded text matches" };
  }
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const before = lines(old);
  const after = lines(next);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  let clippedLongLines = false;
  const clip = (line: string) => {
    const content = line.replace(/\r?\n$/, "").replace(/\r$/, "");
    let bytes = 0;
    let chars = 0;
    for (const cp of content) {
      bytes += Buffer.byteLength(cp);
      if (bytes > 160) { clippedLongLines = true; break; }
      chars += cp.length;
    }
    return content.slice(0, chars);
  };
  return {
    textPreview: {
      startLine: prefix + 1,
      before: before.slice(prefix, Math.min(before.length - suffix, prefix + 12)).map(clip),
      after: after.slice(prefix, Math.min(after.length - suffix, prefix + 12)).map(clip),
      omittedBeforeLines: Math.max(0, before.length - prefix - suffix - 12),
      omittedAfterLines: Math.max(0, after.length - prefix - suffix - 12),
      clippedLongLines,
    },
    textPreviewNote: null,
  };
}

/** Requires the normal edit lock. Preview is a primary-stream observation, never a write or an apply ticket. */
export async function previewPlanLocked(prepared: PreparedEdit, scope: ReadScope, epoch: number, signal?: AbortSignal) {
  const { snapshot: s, plan, bytes } = prepared;
  await validatePreparedEditEnvironment(s, scope, epoch, signal);
  let file;
  let closeFailed = false;
  try {
    file = await open(s.absPath, "r");
    const before = await file.stat({ bigint: true });
    if (!sameIdentity(s.identity, before) || before.size !== BigInt(s.raw.length)) {
      throw new EditError("STALE_PLAN", "Target changed during preview.");
    }
    const probe = Buffer.allocUnsafe(Math.min(64 * 1024, s.raw.length + 1));
    for (let pos = 0; pos < s.raw.length;) {
      checkEditAbort(signal);
      const length = Math.min(probe.length, s.raw.length - pos);
      const { bytesRead } = await file.read(probe, 0, length, pos);
      if (bytesRead === 0 || !probe.subarray(0, bytesRead).equals(s.raw.subarray(pos, pos + bytesRead))) {
        throw new EditError("STALE_PLAN", "Target changed during preview.");
      }
      pos += bytesRead;
    }
    const { bytesRead: tail } = await file.read(probe, 0, 1, s.raw.length);
    const after = await file.stat({ bigint: true });
    const current = await lstat(s.absPath, { bigint: true });
    if (tail !== 0 || !sameFileStamp(stampFromStat(before), stampFromStat(after)) ||
        !sameFileStamp(stampFromStat(after), stampFromStat(current)) || !current.isFile() ||
        current.isSymbolicLink() || current.nlink !== 1n || (current.mode & 0o222n) === 0n) {
      throw new EditError("STALE_PLAN", "Target changed during preview.");
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    throw new EditError("STALE_PLAN", "Cannot re-read the original bytes for preview.");
  } finally {
    try { await file?.close(); } catch { closeFailed = true; }
  }
  if (closeFailed) throw new EditError("STALE_PLAN", "Cannot close the original file after preview.");
  assertCurrentEditContext(s, scope, epoch);
  checkEditAbort(signal);
  return {
    changed: plan.changed,
    observedVersion: s.version,
    plannedVersion: plannedEditVersion(prepared),
    encoding: !plan.changed && s.raw.length === 0 ? s.verdict.encoding : s.encoding,
    bom: s.bomLength > 0,
    eol: detectLineEndingKind(bytes, s.encoding),
    beforeBytes: s.raw.length,
    plannedBytes: bytes.length,
    ...boundedSingleEditText(prepared),
  };
}

export async function commitPlanLocked(
  prepared: PreparedEdit, scope: ReadScope, epoch: number, signal?: AbortSignal,
  replace = atomicReplace, skipAutoCommit = false, batchId?: number,
): Promise<WriteOutcome> {
  checkEditAbort(signal);
  if (scope.epoch !== epoch) throw new EditError("STALE_PLAN", "Session changed during edit.");
  const { snapshot: s, plan, bytes } = prepared;
  const abs = s.absPath;
  const checkEpochAndConfig = () => assertCurrentEditContext(s, scope, epoch);
  const guard = () => validatePreparedEditEnvironment(s, scope, epoch, signal);
  if (!plan.changed) {
    await guard();
    const current = await readFile(abs).catch(() => null);
    if (!current?.equals(s.raw)) throw new EditError("STALE_PLAN", "File changed while checking the no-op.");
    checkEditAbort(signal);
    return {
      applied: false,
      changed: false,
      verified: true,
      committed: false,
      version: s.version,
      encoding: s.raw.length === 0 ? s.verdict.encoding : s.encoding,
      bom: s.bomLength > 0,
      eol: detectLineEndingKind(s.raw, s.encoding),
      bytesOnDisk: s.raw.length,
    };
  }
  const renamedStageIdentity: { value?: FileIdentity } | undefined =
    process.platform === "win32" && batchId === undefined && replace === atomicReplace ? {} : undefined;
  try {
    if (replace === atomicReplace) {
      await atomicReplace(abs, bytes, s.raw, guard, signal, rename, open, {
        beforeRenameSync: checkEpochAndConfig, renamedStageIdentity,
      });
    } else {
      await replace(abs, bytes, s.raw, async () => { await guard(); }, signal);
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    throw new EditError("COMMIT_UNKNOWN", `Replacement did not report success. Re-read before retrying: ${String(error)}`, "unknown");
  }
  const written = await readFile(abs).catch(() => null);
  if (!written?.equals(bytes)) {
    invalidatePathCaches(abs);
    throw new EditError("VERIFY_FAILED", "Replacement already ran, but read-back differs or failed. Disk was not rolled back; re-read.", "unknown");
  }
  const entry = await recordWrite(
    abs, s.raw, bytes, "edit", batchId, renamedStageIdentity ? renamedStageIdentity.value ?? null : undefined,
  ).catch((error: unknown) => {
    invalidatePathCaches(abs);
    throw error;
  });
  const commitRes = skipAutoCommit
    ? { committed: false }
    : await autoCommit(abs, s.rule, "edit", (note) => pushEncodingNote(abs, note));
  const version = entry.afterSha1 ?? sha1(bytes);
  updateWriteBaseline(abs, version, scope, s.key, epoch, s.callerId);
  const eol = detectLineEndingKind(bytes, s.encoding);
  // The pre-edit verdict can't describe bytes newly encoded under the empty-file write policy.
  if (bytes.length >= 64 * 1024 && s.verdict.kind !== "ascii" && s.verdict.encoding === s.encoding) {
    await warmCacheAfterWrite(abs, s.key, bytes, plan.after, s.encoding, s.bomLength, s.rule, s.verdict, version, eol);
  }
  return {
    applied: true,
    changed: true,
    verified: true,
    committed: commitRes.committed,
    ...(commitRes.skippedReason ? { commitSkippedReason: commitRes.skippedReason } : {}),
    ...(commitRes.error ? { commitError: commitRes.error } : {}),
    undoId: entry.id,
    version,
    encoding: s.encoding,
    bom: s.bomLength > 0,
    eol,
    bytesOnDisk: bytes.length,
  };
}
