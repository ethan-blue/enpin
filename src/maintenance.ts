// Controlled encoding maintenance, rule inspection, and workspace health checks:
// - /enpin, /enpin fix, /enpin-explain, /enpin-normalize-eol, /enpin-convert
import { constants } from "node:fs";
import { access, lstat, readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { detectProjectHints, detectProjectHintsAsync, findNearestConfig, getRuntimeDefaults, resolveFileRule, resolveLocale, CONFIG_FILENAME, NARROW_CJK_ORDER, type ProjectHint, type ResolvedConfig } from "./config";
import { classifyBuffer, describeVerdict, exactRoundTrip, type Verdict } from "./encoding/classify";
import {
  canEncodeAll,
  decodeTextBody,
  decodeToUtf8,
  encodeFromUtf8,
  formatUnmappableDetails,
  isSupportedEncoding,
  isWellFormed,
  normalizeEncoding,
  unmappableDetails,
} from "./encoding/converter";
import { detectLineEndingKind, dominantLineEndingStyle, restoreLineEndings, type LineEndingStyle } from "./encoding/line-endings";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { CharsetFault, isCharsetFault, type FaultMetadata } from "./faults";
import { allocateBatchId, recordWrite } from "./journal";
import {
  afterWrite,
  atomicReplace,
  bomBytesFor,
  canonicalKey,
  checkEditAbort,
  leadingBomLength,
  verifyWritten,
  withPathLock,
  type ReadScope,
} from "./operations";
import { resolveReadPlan, resolveWritePlan } from "./resolve";

export { detectProjectHints, type ProjectHint };

export interface MaintenanceResult {
  readonly ok: boolean;
  readonly text: string;
  readonly changed?: boolean;
  readonly fault?: FaultMetadata;
  readonly completedCount?: number;
  readonly batchId?: number;
}

const MAX_ENCODING_DIAGNOSTIC_BYTES = 64 * 1024;
const DUAL_UTF8_GBK_NOTE =
  "  Encoding ambiguity (diagnostic only): UTF-8 and GBK both round-trip these bytes but decode to different text. Display remains UTF-8. Confirm the source encoding rule before a non-ASCII edit.";

function hasUtf8GbkDiagnostic(raw: Buffer | null, plan: Awaited<ReturnType<typeof resolveReadPlan>>): boolean {
  const defaults = getRuntimeDefaults();
  if (!raw || raw.length === 0 || raw.length > MAX_ENCODING_DIAGNOSTIC_BYTES || !plan.rule.adaptive ||
      defaults?.sourceEncoding || defaults?.writeEncoding || defaults?.preferSourceOverUtf8 ||
      plan.verdict.kind !== "utf8" || plan.verdict.bom || detectSupportedImageMimeType(raw)) return false;
  // Only the whole immutable snapshot may prove a second exact interpretation.
  if (!exactRoundTrip(raw, "GBK")) return false;
  const gbk = decodeToUtf8(raw, "GBK");
  return !gbk.includes("\uFFFD") && gbk !== raw.toString("utf8");
}

/** Produce a full `git check-ignore -v` style explanation of how enpin reads and writes `absPath`. */
export async function explainFileEncoding(absPath: string, cwd: string, checkUtf8GbkAmbiguity = false): Promise<MaintenanceResult> {
  const rel = path.relative(cwd, absPath) || absPath;
  const found = await findNearestConfig(path.dirname(absPath));
  let raw: Buffer | null = null;
  let statDesc = "does not exist yet (new file)";
  try {
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) statDesc = "symbolic link (write refused)";
    else if (!lst.isFile()) statDesc = "not a regular file";
    else {
      raw = await readFile(absPath);
      statDesc = `${raw.length}B${lst.nlink > 1 ? ` (${lst.nlink} hard links — write refused)` : ""}`;
    }
  } catch (e) {
    if ((e as { code?: string })?.code !== "ENOENT") {
      return { ok: false, text: `Cannot inspect ${rel}: ${(e as Error).message}` };
    }
  }

  const readPlan = await resolveReadPlan(absPath, raw, true);
  const writePlan = await resolveWritePlan(absPath, "", raw);
  const eol = raw ? detectLineEndingKind(raw, readPlan.verdict.encoding) : (readPlan.rule.newFileLineEnding ?? "default");
  const hints = await detectProjectHintsAsync(found?.configDir ?? cwd);

  const lines = [
    `[enpin-explain] ${rel} (${statDesc})`,
    `  Config: ${found ? `${found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)}${readPlan.rule.matchedPattern ? ` (override "${readPlan.rule.matchedPattern}")` : " (root rule)"}` : "zero-config adaptive mode"}`,
    `  Byte verdict: ${raw ? describeVerdict(readPlan.verdict) : "N/A (new file)"}`,
    `  Read encoding: ${readPlan.encoding}${readPlan.verdict.bom ? " (with BOM)" : ""}`,
    `  Write target: ${writePlan.encoding ?? "REJECTED"}${writePlan.addBom ? ` (BOM: ${writePlan.addBom})` : ""}`,
    `  Line endings: ${eol}${eol === "MIXED" ? " (writes refused; run /enpin-normalize-eol)" : ""}`,
    `  Gates: unmappable=${readPlan.rule.unmappable}, verifyWrite=${readPlan.rule.verifyWrite}, protectUtf8=${readPlan.rule.protectUtf8}, force=${readPlan.rule.force}`,
  ];
  if (readPlan.verdict.candidates.length > 1) {
    lines.push(`  Candidates: ${readPlan.verdict.candidates.join(", ")}${readPlan.verdict.crossFamilyAmbiguous ? " (AMBIGUOUS — declare encoding in .enpin.json)" : ""}`);
  }
  if (checkUtf8GbkAmbiguity && hasUtf8GbkDiagnostic(raw, readPlan)) lines.push(DUAL_UTF8_GBK_NOTE);
  if (writePlan.reject) lines.push(`  Write status: REJECTED — ${writePlan.reject}`);
  if (hints.length) {
    lines.push(`  Project hints: ${hints.map((h) => `${h.source}(${h.detail})`).join("; ")}`);
  }
  if (readPlan.warnings.length) {
    lines.push(`  Warnings: ${readPlan.warnings.join("; ")}`);
  }
  return { ok: true, text: lines.join("\n") };
}

async function loadEditableTarget(absPath: string): Promise<{ raw: Buffer; encoding: string; bomLen: number; rule: Awaited<ReturnType<typeof resolveReadPlan>>["rule"]; verdict: Awaited<ReturnType<typeof resolveReadPlan>>["verdict"] }> {
  const lst = await lstat(absPath);
  if (lst.isSymbolicLink()) {
    throw new CharsetFault(`[SYMLINK_REFUSED; not_applied] Refused to modify symbolic link: ${absPath}`, {
      code: "UNSUPPORTED_FILE", category: "policy", phase: "validate", outcome: "not_applied", retryable: false,
      actionHint: "Modify the real target file directly instead of a symbolic link.",
    });
  }
  if (!lst.isFile()) {
    throw new CharsetFault(`[UNSUPPORTED_FILE; not_applied] Not a regular file: ${absPath}`, {
      code: "UNSUPPORTED_FILE", category: "policy", phase: "validate", outcome: "not_applied", retryable: false,
      actionHint: "Only regular text files can be modified.",
    });
  }
  if (lst.nlink > 1) {
    throw new CharsetFault(`[HARDLINK_REFUSED; not_applied] Refused to modify hard-linked file (${lst.nlink} links): ${absPath}`, {
      code: "UNSUPPORTED_FILE", category: "policy", phase: "validate", outcome: "not_applied", retryable: false,
      actionHint: "Unlink extra hard links before replacing the file.",
    });
  }
  await access(absPath, constants.R_OK | constants.W_OK);
  const raw = await readFile(absPath);
  if (detectSupportedImageMimeType(raw)) {
    throw new CharsetFault(`[UNSUPPORTED_FILE; not_applied] Binary image file cannot be modified: ${absPath}`, {
      code: "BINARY_FILE", category: "policy", phase: "detect", outcome: "not_applied", retryable: false,
      actionHint: "Binary/image files are refused by text tools.", fileBytes: raw.length,
    });
  }
  const plan = await resolveReadPlan(absPath, raw, true);
  if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown") {
    throw new CharsetFault(`[GATE3_REJECTED; not_applied] Refused to modify ${plan.verdict.kind.toUpperCase()} file: ${absPath}`, {
      code: plan.verdict.kind === "binary" ? "BINARY_FILE" : "UNKNOWN_ENCODING",
      category: "policy", phase: "detect", outcome: "not_applied", retryable: false,
      actionHint: "Inspect the file with Enpin MCP check before attempting conversion.", fileBytes: raw.length,
    });
  }
  // Maintenance decodes the existing bytes, not the configured target for future writes.
  // In particular, an ASCII verdict is single-byte UTF-8 even under a UTF-16 rule.
  const encoding = plan.verdict.encoding;
  return { raw, encoding, bomLen: leadingBomLength(raw, encoding), rule: plan.rule, verdict: plan.verdict };
}

/** Reject bytes the source decoder cannot preserve before any maintenance plan is applied. */
function decodeMaintenanceSource(absPath: string, body: Buffer, encoding: string): string {
  const text = decodeTextBody(body, encoding);
  // The character itself is valid text (for example EF BF BD in UTF-8).
  // Only reject when the original source bytes cannot be proved round-trip safe.
  const invalidUtf16 = (encoding === "UTF-16LE" || encoding === "UTF-16BE") &&
    ((body.length & 1) !== 0 || !isWellFormed(text));
  if (invalidUtf16 || (text.includes("\ufffd") && !encodeFromUtf8(text, encoding).equals(body))) {
    throw new CharsetFault(`[UNKNOWN_ENCODING; not_applied] Cannot safely decode the original bytes of ${absPath} as ${encoding}.`, {
      code: "UNKNOWN_ENCODING", category: "policy", phase: "decode", outcome: "not_applied", retryable: false,
      applied: false, encoding,
      actionHint: "Inspect the original bytes and verify the source encoding before normalizing or converting.",
    });
  }
  return text;
}

async function commitMaintenanceWrite(
  absPath: string,
  raw: Buffer,
  out: Buffer,
  expectedText: string,
  encoding: string,
  rule: ResolvedConfig,
  bomLen: number,
  scope: ReadScope,
  epoch: number,
  batchId?: number,
  signal?: AbortSignal,
): Promise<void> {
  checkEditAbort(signal);
  await atomicReplace(absPath, out, raw, undefined, signal);
  await recordWrite(absPath, raw, out, "write", batchId);
  if (rule.verifyWrite !== false) {
    const problem = await verifyWritten(absPath, out, expectedText, encoding, rule, bomLen, true);
    if (problem) {
      throw new CharsetFault(`[GATE2_VERIFY_FAILED; unknown] Post-write check failed: ${problem}`, {
        code: "WRITE_VERIFY_FAILED", category: "engine", phase: "verify", outcome: "uncertain",
        retryable: false, applied: true, verified: false, committed: false,
        actionHint: "Re-read the file to verify on-disk bytes; disk was not rolled back.",
        encoding, fileBytes: out.length,
      });
    }
  }
  afterWrite(absPath, out, scope, await canonicalKey(absPath), epoch);
}

/**
 * Safely normalize line endings of `absPath` to CRLF or LF while preserving exact on-disk encoding and BOM.
 * Atomic replacement + Gate 2 verification + /enpin-undo journaling (resolves MIXED_EOL without shell bypass).
 */
export async function normalizeFileLineEndings(
  absPath: string,
  style: LineEndingStyle,
  scope: ReadScope,
  dryRun = false,
  batchId?: number,
  signal?: AbortSignal,
): Promise<MaintenanceResult> {
  checkEditAbort(signal);
  return withPathLock(absPath, async () => {
    checkEditAbort(signal);
    const epoch = scope.epoch;
    const { raw, encoding, bomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === style || currentEol === "NONE") {
      return { ok: true, changed: false, text: `No change needed: ${absPath} already uses ${currentEol} (${encoding}).` };
    }
    const bodyRaw = bomLen ? raw.subarray(bomLen) : raw;
    const text = decodeMaintenanceSource(absPath, bodyRaw, encoding);
    const normalized = restoreLineEndings(text, style);
    const encodedBody = encoding === "UTF-8" ? Buffer.from(normalized, "utf8") : encodeFromUtf8(normalized, encoding);
    if (decodeTextBody(encodedBody, encoding) !== normalized) {
      throw new CharsetFault(`[GATE1_UNMAPPABLE; not_applied] Round-trip check failed for ${encoding} during EOL normalization.`, {
        code: "UNMAPPABLE", category: "policy", phase: "encode", outcome: "not_applied", retryable: false,
        actionHint: "Check unmappable characters or convert to UTF-8/GB18030 first.", encoding,
      });
    }
    const out = bomLen ? Buffer.concat([raw.subarray(0, bomLen), encodedBody]) : encodedBody;
    if (dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would normalize ${absPath} EOL: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B).`,
      };
    }
    await commitMaintenanceWrite(absPath, raw, out, normalized, encoding, rule, bomLen, scope, epoch, batchId, signal);
    return {
      ok: true,
      changed: true,
      text: `Normalized ${absPath} line endings: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B; /enpin-undo available).`,
    };
  }, { signal });
}

const HEALTH_SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);
const MAX_HEALTH_FILES = 500;
const MAX_HEALTH_FILE_BYTES = 2 * 1024 * 1024;
const HEALTH_CONCURRENCY = 16;

async function collectWorkspaceFilesAsync(rootDir: string, acc: string[]): Promise<void> {
  const stack = [rootDir];
  while (stack.length > 0 && acc.length < MAX_HEALTH_FILES) {
    const cur = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try { entries = await readdir(cur, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (acc.length >= MAX_HEALTH_FILES) break;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!HEALTH_SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) stack.push(path.join(cur, e.name));
      } else if (e.isFile() && e.name !== CONFIG_FILENAME && e.name !== ".pi-charset.json") {
        acc.push(path.join(cur, e.name));
      }
    }
  }
}

async function forEachWorkspaceTextFileAsync(
  candidates: readonly string[],
  visit: (abs: string, buf: Buffer, verdict: Verdict) => void,
  signal?: AbortSignal,
  classify?: (abs: string, buf: Buffer) => Promise<Verdict>,
): Promise<void> {
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < candidates.length) {
      if (signal?.aborted) return;
      const abs = candidates[nextIdx++];
      let st: Awaited<ReturnType<typeof stat>>;
      try { st = await stat(abs); } catch { continue; }
      if (!st.isFile() || st.size === 0 || st.size > MAX_HEALTH_FILE_BYTES) continue;
      let buf: Buffer;
      try { buf = await readFile(abs); } catch { continue; }
      if (detectSupportedImageMimeType(buf)) continue;
      const v = classify ? await classify(abs, buf) : classifyBuffer(buf, null, { exhaustive: false });
      if (v.kind === "binary") continue;
      visit(abs, buf, v);
    }
  };
  const workers = Math.min(HEALTH_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

/** Foolproof one-command workspace health check (`/enpin` with no arguments). */
export async function runQuickCharsetCheck(cwd: string, signal?: AbortSignal): Promise<MaintenanceResult> {
  const found = await findNearestConfig(cwd);
  const isEn = resolveLocale(found?.config.locale) === "en";
  const hints = await detectProjectHintsAsync(found?.configDir ?? cwd);
  const files: string[] = [];
  await collectWorkspaceFilesAsync(cwd, files);

  const encCounts = new Map<string, number>();
  const mixedFiles: string[] = [];
  const unknownFiles: string[] = [];
  let textFiles = 0;
  // Resolve each directory once per report, but still select per-file overrides.
  const rulesByDir = new Map<string, ReturnType<typeof findNearestConfig>>([
    [path.resolve(cwd), Promise.resolve(found)],
  ]);
  const classifyForHealth = async (abs: string, buf: Buffer): Promise<Verdict> => {
    const dir = path.dirname(abs);
    let config = rulesByDir.get(dir);
    if (!config) {
      config = findNearestConfig(dir);
      rulesByDir.set(dir, config);
    }
    const nearest = await config;
    if (nearest) return classifyBuffer(buf, resolveFileRule(abs, nearest), { exhaustive: false });
    // Same narrow-first candidate order as per-file zero-config adaptation.
    return classifyBuffer(buf, null, { exhaustive: false, candidateOrder: NARROW_CJK_ORDER });
  };

  await forEachWorkspaceTextFileAsync(files, (abs, buf, v) => {
    textFiles++;
    const label = v.kind === "ascii" ? "UTF-8/ASCII" : v.encoding;
    encCounts.set(label, (encCounts.get(label) ?? 0) + 1);
    const rel = path.relative(cwd, abs).replace(/\\/g, "/");
    if (v.kind === "unknown" || (v.kind === "config" && v.configReason === "force" && v.hasFffd)) unknownFiles.push(rel);
    else if (detectLineEndingKind(buf, v.encoding) === "MIXED") mixedFiles.push(rel);
  }, signal, classifyForHealth);

  mixedFiles.sort();
  unknownFiles.sort();

  const dist = [...encCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([enc, n]) => `${enc} ${n}`)
    .join(" / ") || (isEn ? "none" : "无");
  const modeStr = found
    ? (isEn ? `config (${path.basename(found.configPath ?? CONFIG_FILENAME)})` : `已配置 (${path.basename(found.configPath ?? CONFIG_FILENAME)})`)
    : (isEn ? "zero-config auto-protection — no setup needed" : "零配置自动保护已开启，无需任何手动配置");

  const healthy = mixedFiles.length === 0 && unknownFiles.length === 0;
  const preview = (list: string[]) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? " ..." : ""}`;
  const lines: string[] = isEn
    ? [
        `${healthy ? "OK" : "ATTENTION"}: enpin (${modeStr})`,
        `  Scanned ${textFiles} text file(s): ${dist} | mixed-EOL: ${mixedFiles.length} | damaged/unknown: ${unknownFiles.length}`,
      ]
    : [
        `${healthy ? "正常" : "需处理"}：enpin（${modeStr}）`,
        `  已体检 ${textFiles} 个文本文件：${dist}｜混合换行：${mixedFiles.length}｜受损/未知：${unknownFiles.length}`,
      ];
  if (hints.length) {
    lines.push(
      isEn
        ? `  Auto-detected project hints: ${hints.map((h) => `${h.source}(${h.detail})`).join("; ")}`
        : `  已自动识别项目线索：${hints.map((h) => `${h.source}(${h.detail})`).join("；")}`,
    );
  }
  if (mixedFiles.length) lines.push(isEn ? `  Mixed line endings: ${preview(mixedFiles)} -> run /enpin fix` : `  混合换行文件：${preview(mixedFiles)} -> 输入 /enpin fix 一键修复`);
  if (unknownFiles.length) lines.push(isEn ? `  Damaged/unknown: ${preview(unknownFiles)} -> run /enpin-scan --damaged` : `  受损/未知文件：${preview(unknownFiles)} -> 输入 /enpin-scan --damaged 排查`);
  if (healthy) lines.push(isEn ? `  Everything looks clean. Just edit normally; /enpin-undo reverts any write.` : `  一切正常，直接读写编辑即可；随时可用 /enpin-undo 撤回。`);
  return { ok: healthy, text: lines.join("\n") };
}

/** Foolproof one-command auto-fix (`/enpin fix [path]`): normalizes mixed EOLs to each file's majority style under one undo batch. */
export async function autoFixMixedLineEndings(
  cwd: string,
  targetAbs: string | null,
  scope: ReadScope,
  dryRun = false,
  signal?: AbortSignal,
): Promise<MaintenanceResult> {
  checkEditAbort(signal);
  const isEn = resolveLocale((await findNearestConfig(cwd))?.config.locale) === "en";
  const candidates: string[] = targetAbs ? [targetAbs] : [];
  if (!targetAbs) await collectWorkspaceFilesAsync(cwd, candidates);

  const toFix: { abs: string; style: LineEndingStyle }[] = [];
  await forEachWorkspaceTextFileAsync(candidates, (abs, buf, v) => {
    if (v.kind !== "unknown" && detectLineEndingKind(buf, v.encoding) === "MIXED") {
      toFix.push({ abs, style: dominantLineEndingStyle(buf, v.encoding) });
    }
  }, signal);

  toFix.sort((a, b) => a.abs.localeCompare(b.abs));

  if (toFix.length === 0) {
    return {
      ok: true,
      changed: false,
      text: isEn ? "No mixed line-ending files found; nothing to fix." : "未发现混合换行文件，一切正常无需修复。",
    };
  }

  const batchId = toFix.length > 1 && !dryRun ? allocateBatchId() : undefined;
  const fixed: string[] = [];
  try {
    for (const item of toFix) {
      checkEditAbort(signal);
      const res = await normalizeFileLineEndings(item.abs, item.style, scope, dryRun, batchId, signal);
      if (res.changed) fixed.push(`${path.relative(cwd, item.abs).replace(/\\/g, "/")} -> ${item.style}`);
    }
  } catch (err) {
    if (fixed.length > 0 && !dryRun) {
      const msg = err instanceof Error ? err.message : String(err);
      const faultCode = isCharsetFault(err) ? err.code : "WRITE_FAILED";
      throw new CharsetFault(
        `Partial auto_fix_eol (${fixed.length} completed: ${fixed.join(", ")}): ${msg}`,
        {
          code: faultCode,
          category: faultCode === "CANCELLED" ? "conflict" : "io",
          phase: "commit",
          outcome: "uncertain",
          retryable: false,
          applied: true,
          verified: false,
          committed: false,
          completedCount: fixed.length,
          ...(batchId !== undefined ? { batchId } : {}),
          actionHint: `Partial EOL normalization modified ${fixed.length} file(s). Inspect disk state or undo completed entries before retrying.`,
        },
      );
    }
    throw err;
  }
  if (dryRun) {
    return {
      ok: true,
      changed: fixed.length > 0,
      text: isEn
        ? `[dry-run] Would normalize ${fixed.length} file(s):\n  ${fixed.join("\n  ")}`
        : `[dry-run] 将统一 ${fixed.length} 个混合换行文件：\n  ${fixed.join("\n  ")}`,
    };
  }
  return {
    ok: true,
    changed: fixed.length > 0,
    completedCount: fixed.length,
    ...(batchId !== undefined ? { batchId } : {}),
    text: isEn
      ? `Fixed ${fixed.length} mixed-EOL file(s) (original encoding & BOM preserved; /enpin-undo reverts):\n  ${fixed.join("\n  ")}`
      : `已一键修复 ${fixed.length} 个混合换行文件（原编码与 BOM 不变，可 /enpin-undo 撤回）：\n  ${fixed.join("\n  ")}`,
  };
}

/**
 * Controlled encoding conversion with Gate 1 unmappable pre-flight, BOM control, Gate 2 verification,
 * and /enpin-undo journaling — removes any need to disable shellGuard or invoke `iconv`.
 */
export async function convertFileEncoding(
  absPath: string,
  targetLabel: string,
  scope: ReadScope,
  opts?: { bom?: boolean; dryRun?: boolean; signal?: AbortSignal },
): Promise<MaintenanceResult> {
  checkEditAbort(opts?.signal);
  if (!isSupportedEncoding(targetLabel)) {
    return {
      ok: false,
      text: `[INVALID_INPUT; not_applied] Unsupported target encoding: "${targetLabel}".`,
      fault: {
        code: "INVALID_INPUT",
        category: "input",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        applied: false,
        actionHint: "Pass a supported encoding such as UTF-8, GBK, GB18030, Big5, Shift_JIS, EUC-KR, UTF-16LE, or UTF-16BE.",
      },
    };
  }
  const targetEncoding = normalizeEncoding(targetLabel);
  return withPathLock(absPath, async () => {
    checkEditAbort(opts?.signal);
    const epoch = scope.epoch;
    const { raw, encoding: srcEncoding, bomLen: srcBomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === "MIXED") {
      throw new CharsetFault(
        `[MIXED_EOL; not_applied] Refused to convert ${absPath}: file has mixed CRLF/LF. Run /enpin-normalize-eol first.`,
        {
          code: "MIXED_EOL", category: "policy", phase: "validate", outcome: "not_applied", retryable: false,
          actionHint: "Normalize line endings via Enpin MCP fix(action='normalize_eol') before converting encoding.",
          eol: "MIXED",
        },
      );
    }
    const bodyRaw = srcBomLen ? raw.subarray(srcBomLen) : raw;
    const text = decodeMaintenanceSource(absPath, bodyRaw, srcEncoding);
    if (!canEncodeAll(text, targetEncoding)) {
      const details = unmappableDetails(text, targetEncoding, 12);
      throw new CharsetFault(
        `[GATE1_UNMAPPABLE; not_applied] Cannot convert ${absPath} to ${targetEncoding}: unmappable chars ${formatUnmappableDetails(details)}.`,
        {
          code: "UNMAPPABLE", category: "policy", phase: "encode", outcome: "not_applied", retryable: false,
          actionHint: `Replace unmappable characters or convert to UTF-8 / GB18030 instead of ${targetEncoding}.`,
          encoding: targetEncoding,
        },
      );
    }
    const up = targetEncoding.toUpperCase();
    const wantBom =
      opts?.bom !== undefined
        ? opts.bom
        : up === "UTF-16LE" || up === "UTF-16BE"
          ? true
          : up === "UTF-8"
            ? srcBomLen > 0
            : false;
    const targetBom = (wantBom ? bomBytesFor(targetEncoding) : null) ?? Buffer.alloc(0);
    const encodedBody = up === "UTF-8" ? Buffer.from(text, "utf8") : encodeFromUtf8(text, targetEncoding);
    if (up !== "UTF-8" && decodeTextBody(encodedBody, targetEncoding) !== text) {
      throw new CharsetFault(`[GATE1_UNMAPPABLE; not_applied] Lossless round-trip failed for target encoding ${targetEncoding}.`, {
        code: "UNMAPPABLE", category: "policy", phase: "encode", outcome: "not_applied", retryable: false,
        actionHint: `Convert to UTF-8 or GB18030 instead of ${targetEncoding}.`, encoding: targetEncoding,
      });
    }
    const out = targetBom.length ? Buffer.concat([targetBom, encodedBody]) : encodedBody;
    if (out.equals(raw)) {
      return { ok: true, changed: false, text: `No change needed: ${absPath} is already ${targetEncoding}${targetBom.length ? " (BOM)" : ""}.` };
    }
    if (opts?.dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would convert ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B).`,
      };
    }
    await commitMaintenanceWrite(absPath, raw, out, text, targetEncoding, rule, targetBom.length, scope, epoch, undefined, opts?.signal);
    return {
      ok: true,
      changed: true,
      text: `Converted ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B; /enpin-undo available).`,
    };
  }, { signal: opts?.signal });
}
