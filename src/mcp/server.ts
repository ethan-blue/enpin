// Same-core stdio MCP server (`enpin-mcp`) for Codex, Antigravity, Claude Code, Cursor, and other MCP clients.
// Runs directly on enpin's Pi-independent core (deterministic classifier, Gate 1/2/3, SHA-1 baselines, request-level
// expectedVersion concurrency, atomic Windows retries, 4 edit modes, multi-file apply_patch, multi-encoding grep,
// bounded outline/ranges/window views, controlled repair, and zero-side-effect dry-run undo).
import { HeaderError, readFrames } from "./framing";
import { validateToolArguments as validateToolArgumentsAgainstSchema } from "./validate";
import { once } from "node:events";
import * as path from "node:path";
import { getRuntimeDefaults } from "../config";
import { getIncidentRecorder, type IncidentRecorder } from "../diagnostics/incidents";
import { containsNul } from "../encoding/classify";
import { detectSupportedImageMimeType } from "../encoding/mime";
import { compactRangeDiff, executeApplyPatch } from "../edit/apply-patch-core";
import { EditError } from "../edit/diagnostics";
import { CharsetFault, isCharsetFault, REPORTABLE_FAULT_CODES, toMcpErrorEnvelope, type FaultMetadata } from "../faults";
import { formatUpdatedHashlines, planHashlineEdits, type HashlineOp } from "../edit/hashline";
import { parseMultiFilePatch, planPatchEdits } from "../edit/patch";
import { resolveEditPath, resolveReadPathCompat } from "../edit/paths";
import { planEdits, planWholeFile, type EditReplacement, type PlannedText } from "../edit/plan";
import { searchFiles } from "../grep-core";
import { undoWrite } from "../journal";
import {
  autoFixMixedLineEndings,
  convertFileEncoding,
  explainFileEncoding,
  normalizeFileLineEndings,
  runQuickCharsetCheck,
} from "../maintenance";
import { drainEncodingNotes, notesToSuffix } from "../notify";
import {
  checkEditAbort,
  commitPlanLocked,
  createReadScope,
  makeReadOperations,
  plannedEditVersion,
  prepareEditWithPlan,
  previewPlanLocked,
  recordCallerBaseline,
  withPathLock,
  writeFileDetailed,
  type ReadFileMeta,
  type ReadScope,
} from "../operations";
import { normalizePathKey } from "../path-key";
import { buildFileOutline, extractSymbolView, formatLineRanges, sliceLinesBounded, type LineRange } from "../read-view";
import { PLUGIN_VERSION } from "../version";

const SUPPORTED_PROTOCOLS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_BYTES = 50 * 1024;
// Pi's MCP client (`--client pi` or `initialize.clientInfo.name = "pi"`, direct exposure) shows the
// model only the text blocks and cuts text over 20 KiB in the middle (@earendil-works/pi-mcp
// MCP_OUTPUT_MAX_BYTES); its structuredContent never reaches the model. All Pi direct reads
// (single-file and batch, including outline/symbol/ranges/hashlines/wide lines) stay within that
// limit and display [expectedVersion=...] in text, while the native `enpin-extension` bridge keeps
// its original behavior.
const PI_OUTPUT_MAX_BYTES = 20 * 1024;
const PI_PAGE_FOOTER_RE = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)\. Use offset=\d+ or ranges=\[\[a,b\],\.\.\.\] to continue\.\]$/;
const PI_VIEW_FOOTER_RE = /\n+(?:\[Output truncated at [^\]]+\]|\.\.\. \(\d+ more (?:symbols|candidates) omitted[^)]*\)|\[outline: no symbols[^\]]+\])$/;

function formatPiBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}

/** Trim an oversized view body on whole-line / UTF-8 boundaries so Pi direct output never exceeds its byte budget. */
function fitPiBodyToBudget(
  body: string,
  maxBodyBytes: number,
  viewKind: "outline" | "symbol" | "ranges" | "window",
  alreadyTruncated: boolean,
  startOffset = 1,
): { body: string; truncated: boolean } {
  const budget = Math.max(0, maxBodyBytes);
  if (Buffer.byteLength(body, "utf8") <= budget) {
    return { body, truncated: alreadyTruncated };
  }

  const pageMatch = viewKind === "window" ? PI_PAGE_FOOTER_RE.exec(body) : null;
  if (pageMatch) {
    const startLine = Number(pageMatch[1]);
    const totalLines = Number(pageMatch[3]);
    const lines = body.slice(0, pageMatch.index).split("\n");
    const prefixLines: string[] = [];
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nextShownEnd = startLine + i;
      const notice = `\n\n[Showing lines ${startLine}-${nextShownEnd} of ${totalLines}. Use offset=${nextShownEnd + 1} or ranges=[[a,b],...] to continue.]`;
      const addBytes = Buffer.byteLength(line, "utf8") + (prefixLines.length > 0 ? 1 : 0);
      if (used + addBytes + Buffer.byteLength(notice, "utf8") > budget) break;
      prefixLines.push(line);
      used += addBytes;
    }
    if (prefixLines.length > 0) {
      const shownEnd = startLine + prefixLines.length - 1;
      const notice = `\n\n[Showing lines ${startLine}-${shownEnd} of ${totalLines}. Use offset=${shownEnd + 1} or ranges=[[a,b],...] to continue.]`;
      return { body: `${prefixLines.join("\n")}${notice}`, truncated: true };
    }
    const oversizeNotice = `[Line ${startLine} exceeds ${formatPiBytes(budget)} remaining limit. Use grep or inspect smaller slices.]`;
    if (Buffer.byteLength(oversizeNotice, "utf8") <= budget) {
      return { body: oversizeNotice, truncated: true };
    }
  }

  const stripped = pageMatch
    ? body.slice(0, pageMatch.index)
    : body.replace(PI_VIEW_FOOTER_RE, "");
  const lines = stripped.split("\n");
  const fallbackNotice = viewKind === "window"
    ? `\n[Truncated to 20KB Pi limit. Use offset=${Math.max(1, Math.floor(startOffset))} or grep/smaller slices.]`
    : `\n[Output truncated to 20KB Pi limit. Use grep, narrower ranges, or smaller offset/limit.]`;
  const fallbackNoticeBytes = Buffer.byteLength(fallbackNotice, "utf8");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const addBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (used + addBytes + fallbackNoticeBytes > budget) break;
    kept.push(line);
    used += addBytes;
  }
  if (viewKind === "ranges") {
    while (kept.length > 0 && /^--- L\d+\.\.\d+ \(of \d+\) ---$/.test(kept[kept.length - 1])) {
      kept.pop();
    }
  }
  const hasContent =
    viewKind === "outline" ? kept.length > 1 :
    viewKind === "symbol" ? kept.some((l) => !l.startsWith("[symbol:") && !l.startsWith("[guards:") && !/^--- L\d+\.\.\d+/.test(l)) :
    kept.length > 0;
  if (hasContent) {
    if (viewKind === "window") {
      const startLine = Math.max(1, Math.floor(startOffset));
      const shownEnd = startLine + kept.length - 1;
      const pageNotice = `\n\n[Showing lines ${startLine}-${shownEnd}. Use offset=${shownEnd + 1} or grep/smaller slices to continue.]`;
      if (used + Buffer.byteLength(pageNotice, "utf8") <= budget) {
        return { body: `${kept.join("\n")}${pageNotice}`, truncated: true };
      }
    }
    return { body: `${kept.join("\n")}${fallbackNotice}`, truncated: true };
  }

  const concise = `[Truncated to 20KB Pi limit; read individually or use grep/smaller slices.]`;
  if (Buffer.byteLength(concise, "utf8") <= budget) return { body: concise, truncated: true };
  const minimal = `[truncated; use grep or read individually]`;
  if (Buffer.byteLength(minimal, "utf8") <= budget) return { body: minimal, truncated: true };
  return {
    body: Buffer.from(minimal, "utf8").subarray(0, budget).toString("utf8").replace(/\ufffd+$/, ""),
    truncated: true,
  };
}
const MAX_BATCH_READ_PATHS = 16;
const MAX_PENDING_REQUESTS = 64;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_READS = 16;
const READ_ONLY_TOOLS = new Set(["read", "grep", "check"]);
const MCP_INSTRUCTIONS =
  "Zero-config encoding-safe tools (read, write, edit, grep, patch, check, fix; no .enpin.json needed; preserves GBK/GB18030/Big5/Shift_JIS/EUC-KR/UTF-16/UTF-8, BOM, CRLF/LF, Gate-1/2/3, undo). " +
  "Prefer grep and partial read over full long files; pass version as expectedVersion(s) + callerId.";

const SHORT_TOOL_ALIASES: Record<string, string> = {
  read: "read",
  enpin_read: "read",
  charset_read: "read",
  write: "write",
  enpin_write: "write",
  charset_write: "write",
  edit: "edit",
  enpin_edit: "edit",
  charset_edit: "edit",
  patch: "patch",
  enpin_apply_patch: "patch",
  charset_apply_patch: "patch",
  grep: "grep",
  enpin_grep: "grep",
  charset_grep: "grep",
  check: "check",
  enpin_check: "check",
  charset_check: "check",
  fix: "fix",
  enpin_fix: "fix",
  charset_fix: "fix",
};

function normalizeMcpToolName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return Object.hasOwn(SHORT_TOOL_ALIASES, raw) ? SHORT_TOOL_ALIASES[raw] : raw;
}

const LEGACY_TOOL_HINT_RE = /\b(?:enpin|charset)_(read|write|edit|apply_patch|grep|check|fix)\b/g;
function preferShortToolNames(text: string): string {
  return text.replace(LEGACY_TOOL_HINT_RE, (_, op: string) => (op === "apply_patch" ? "patch" : op));
}

function normalizeFaultForMcp(fault: FaultMetadata): FaultMetadata {
  return fault.actionHint
    ? { ...fault, actionHint: preferShortToolNames(fault.actionHint) }
    : fault;
}

class InputValidationError extends CharsetFault {
  constructor(message: string) {
    super(`[INVALID_INPUT; not_applied] ${message}`, {
      code: "INVALID_INPUT",
      category: "input",
      phase: "validate",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Fix the tool input parameters and retry.",
    });
    this.name = "InputValidationError";
  }
}

function mapClientName(raw: unknown): string {
  if (typeof raw !== "string") return "generic";
  const s = raw.trim().toLowerCase();
  if (s.includes("codex")) return "codex";
  if (s.includes("antigravity-ide")) return "antigravity-ide";
  if (s.includes("antigravity-app")) return "antigravity-app";
  if (s.includes("antigravity") || s === "agy") return "agy";
  if (s.includes("claude")) return "claude";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("windsurf")) return "windsurf";
  if (s === "pi") return "pi";
  return "generic";
}

function toolToOperation(toolName: string): string {
  switch (normalizeMcpToolName(toolName)) {
    case "read": return "read";
    case "write": return "write";
    case "edit": return "edit";
    case "patch": return "apply_patch";
    case "grep": return "grep";
    case "check": return "check";
    case "fix": return "fix";
    default: return "unknown";
  }
}

function faultFromCaught(err: unknown): FaultMetadata {
  if (isCharsetFault(err)) return err.fault;
  if (err instanceof EditError) return err.toFaultMetadata();
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return { code: "NOT_FOUND", category: "io", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Check the file path and retry." };
  }
  if (code === "EACCES" || code === "EPERM") {
    return { code: "PERMISSION_DENIED", category: "io", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Check file permissions and retry." };
  }
  if (code === "EBUSY") {
    return { code: "LOCK_BUSY", category: "io", phase: "commit", retryable: true, outcome: "not_applied", actionHint: "Close external editors locking the file and retry." };
  }
  return {
    code: "INTERNAL",
    category: "engine",
    phase: "unknown",
    outcome: "unknown",
    retryable: false,
    actionHint: "Re-read the target file to verify on-disk state; run `enpin feedback list` to inspect sanitized local diagnostics.",
  };
}

// Every error text opens with a machine-readable `[CODE; outcome]` tag (matching Rust `tool_err`) so hosts that
// surface only text blocks still see the code. Text that already carries a tag is returned untouched.
const TAGGED_ERROR_TEXT = /^\[[A-Z][A-Z0-9_]*; [a-z_]+\] /;
function tagErrorText(text: string, fault: Pick<FaultMetadata, "code" | "outcome">): string {
  return TAGGED_ERROR_TEXT.test(text) ? text : `[${fault.code}; ${fault.outcome}] ${text}`;
}

function coercePathArg(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  return raw && raw.trim() ? raw : undefined;
}

function validEditVersion(value: string | undefined): value is string {
  return value !== undefined && value.length === 40 && /^[0-9a-f]{40}$/.test(value);
}

function assertExpectedEditPlan(expected: string | undefined, observed: string): void {
  if (expected !== undefined && expected !== observed) {
    throw new CharsetFault("[STALE_PLAN; not_applied] Planned bytes differ from expectedPlanVersion. Preview again and review the changed plan.", {
      code: "STALE_PLAN",
      category: "conflict",
      phase: "validate",
      outcome: "not_applied",
      retryable: true,
      actionHint: "Preview again and review the current plan before a separate edit request.",
    });
  }
}

function coerceOptionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "boolean") return val;
  throw new InputValidationError(`"${key}" must be a boolean (received ${JSON.stringify(val)}).`);
}

function coerceOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "string") return val;
  throw new InputValidationError(`"${key}" must be a string (received ${typeof val}).`);
}

function coerceNumberArg(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  throw new InputValidationError(`"${key}" must be a finite number (received ${JSON.stringify(val)}).`);
}

function coerceArrayArg<T>(val: unknown, key: string, wrapSingleObject = false): T[] | undefined {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) return val as T[];
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed as T[];
      if (wrapSingleObject && parsed && typeof parsed === "object") return [parsed as T];
    } catch { /* fall through */ }
  }
  if (wrapSingleObject && val && typeof val === "object") return [val as T];
  throw new InputValidationError(`"${key}" must be an array.`);
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallOutcome {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function coerceStringRecord(val: unknown, key: string): Record<string, string> | undefined {
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new InputValidationError(`"${key}" must be an object mapping file paths to SHA-1 version strings (or "absent").`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new InputValidationError(`"${key}[${k}]" must be a string (received ${typeof v}).`);
    }
    out[k] = v;
  }
  return out;
}

const HASHLINE_ITEM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["op"],
  properties: {
    op: { type: "string", enum: ["replace", "delete", "insert_after", "insert_before"] },
    start: { type: "string" },
    end: { type: "string" },
    anchor: { type: "string" },
    content: { type: "string" },
  },
} as const;

export const MCP_TOOLS = [
  {
    name: "read",
    description:
      "Encoding-safe read with SHA-1 version/readReceipt; prefer grep, outline, symbol (#if), 1-based [start,end] ranges, or offset/limit over full reads; max 16 paths",
    annotations: {
      title: "Read File (Encoding-Safe)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        file_path: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
        offset: { type: "number" },
        limit: { type: "number" },
        ranges: {
          type: "array",
          items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        },
        outline: { type: "boolean" },
        symbol: { type: "string" },
        hashlines: { type: "boolean" },
        callerId: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "write",
    description: "Atomic write preserving encoding/BOM/EOL, undoable; expectedVersion: SHA-1 or absent",
    annotations: {
      title: "Write File (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        path: { type: "string" },
        file_path: { type: "string" },
        content: { type: "string" },
        expectedVersion: { type: "string" },
        callerId: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "edit",
    description:
      "Atomic edit (one of edits, hashlines, patch, wholeFile); dryRun previews primary bytes only; expectedPlanVersion checks fresh plan 40 lowercase hex SHA-1 with explicit expectedVersion; neither approves apply or checks ADS",
    annotations: {
      title: "Edit File (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        file_path: { type: "string" },
        edits: { "x-single-object": true,
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["oldText", "newText"],
            properties: { oldText: { type: "string" }, newText: { type: "string" } },
          },
        },
        hashlines: { type: "array", "x-single-object": true, items: HASHLINE_ITEM_SCHEMA },
        patch: { type: "string" },
        wholeFile: { type: "string" },
        expectedVersion: { type: "string" },
        dryRun: { type: "boolean" },
        expectedPlanVersion: { type: "string" },
        callerId: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "patch",
    description: "Preflighted multi-file Codex/Aider/diff; per-file atomic replace, version checks, batch undo",
    annotations: {
      title: "Apply Multi-File Patch (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["patch"],
      properties: {
        patch: { type: "string" },
        expectedVersions: { type: "object", additionalProperties: { type: "string" } },
        callerId: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "grep",
    description:
      "Multi-encoding search before read; patterns: literal union vs pattern; page: {} ordered or nextCursor; bypassIndex: disk scan (cold once faster, false if repeated/paged)",
    annotations: {
      title: "Search Files (Multi-Encoding)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        pattern: { type: "string" },
        patterns: { type: "array", minItems: 1, maxItems: 16, items: { type: "string" } },
        path: { type: "string" },
        file_path: { type: "string" },
        glob: { type: "string" },
        ignoreCase: { type: "boolean" },
        literal: { type: "boolean" },
        context: { type: "number" },
        limit: { type: "number" },
        hashlines: { type: "boolean" },
        filesOnly: { type: "boolean" },
        bypassIndex: { type: "boolean" },
        page: { type: "object", additionalProperties: false, properties: {
          afterPath: { type: "string" },
          afterLine: { type: "number" },
        } },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "check",
    description: "Path encoding/BOM/EOL or workspace health; returns engine, serverVersion",
    annotations: {
      title: "Check Encoding & Health",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        file_path: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "fix",
    description:
      "Repair or undo (dryRun ok); auto_fix_eol is per-file (partial error lists verified files, undoTarget); undo target: path, #id, batch:id (no bare number; default path then latest)",
    annotations: {
      title: "Fix Encoding / EOL / Undo",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["normalize_eol", "convert", "auto_fix_eol", "undo"] },
        path: { type: "string" },
        file_path: { type: "string" },
        to: { type: "string" },
        bom: { type: "boolean" },
        dryRun: { type: "boolean" },
        target: { type: "string" },
        cwd: { type: "string" },
      },
    },
  },
] as const;

function formatBadge(meta: ReadFileMeta | undefined): string | undefined {
  if (!meta || (meta.encoding === "UTF-8" && !meta.bom && (meta.lineEnding === "LF" || meta.lineEnding === "NONE"))) return undefined;
  const enc = meta.encoding + (meta.bom ? " BOM" : "");
  return meta.lineEnding === "NONE" ? enc : `${enc} · ${meta.lineEnding}`;
}

function validateRpcEnvelope(
  raw: unknown,
): { ok: true; req: JsonRpcRequest } | { ok: false; response: JsonRpcResponse } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: expected JSON-RPC object." } } };
  }
  const obj = raw as Record<string, unknown>;
  const rawId = obj.id;
  const validId = rawId === undefined || rawId === null || typeof rawId === "string" || typeof rawId === "number";
  const replyId = validId && rawId !== undefined ? (rawId as string | number | null) : null;
  if (!validId) {
    return { ok: false, response: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be string, number, or null." } } };
  }
  if (obj.jsonrpc !== undefined && obj.jsonrpc !== "2.0") {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0".' } } };
  }
  if (typeof obj.method !== "string" || obj.method.trim() === "") {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32600, message: "Invalid Request: method must be a non-empty string." } } };
  }
  if (obj.params !== undefined && (typeof obj.params !== "object" || obj.params === null || Array.isArray(obj.params))) {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32602, message: "Invalid params: expected an object." } } };
  }
  return { ok: true, req: obj as unknown as JsonRpcRequest };
}

export function createMcpDispatcher(
  defaultCwd: string,
  scope: ReadScope = createReadScope(),
  opts?: { client?: string; recorder?: IncidentRecorder },
) {
  const explicitClient = opts?.client?.trim() ? mapClientName(opts.client) : undefined;
  let activeClient = explicitClient ?? "generic";
  let piBridge = false;
  const isPiDirect = () => activeClient === "pi" && !piBridge;
  const recordFault = (fault: FaultMetadata, operation: string) => {
    if (!REPORTABLE_FAULT_CODES.has(fault.code)) return;
    const rec = opts?.recorder ?? getIncidentRecorder(activeClient);
    rec.record({
      code: fault.code,
      operation,
      phase: fault.phase,
      outcome: fault.outcome,
      encoding: fault.encoding,
      eol: fault.eol,
      fileBytes: fault.fileBytes,
    });
  };

  const failTool = (message: string, fault: FaultMetadata, operation: string): ToolCallOutcome => {
    recordFault(fault, operation);
    return {
      text: tagErrorText(message, fault),
      isError: true,
      structuredContent: toMcpErrorEnvelope(normalizeFaultForMcp(fault)) as unknown as Record<string, unknown>,
    };
  };

  const resolveCwd = (args: Record<string, unknown>) => {
    const cwdArg = coerceOptionalString(args, "cwd");
    return cwdArg && cwdArg.trim() ? path.resolve(defaultCwd, cwdArg) : defaultCwd;
  };

  async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolCallOutcome> {
    const baseCwd = resolveCwd(args);

    if (name === "read") {
      const pathArg = coercePathArg(args);
      const rawPaths = args.paths !== undefined ? coerceArrayArg<unknown>(args.paths, "paths", false) : undefined;
      if (pathArg && rawPaths !== undefined) {
        return failTool(
          "[INVALID_INPUT; not_applied] Supply either path/file_path or paths[], not both.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path for a single file or paths[] for batch read." },
          "read",
        );
      }
      if (!pathArg && rawPaths === undefined) {
        return failTool(
          "[INVALID_INPUT; not_applied] path (or paths[]) is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path, file_path, or paths[]." },
          "read",
        );
      }
      const outlineArg = coerceOptionalBoolean(args, "outline") ?? false;
      const symbolArg = coerceOptionalString(args, "symbol")?.trim() || undefined;
      const hashlinesOpt = coerceOptionalBoolean(args, "hashlines");
      const offsetArg = coerceNumberArg(args, "offset");
      const limitArg = coerceNumberArg(args, "limit");
      const rangesArg = coerceArrayArg<LineRange>(args.ranges, "ranges", false);
      const callerId = coerceOptionalString(args, "callerId");

      type LoadedReadTarget = {
        absPath: string;
        observed: { key: string; version: string } | undefined;
        meta: ReadFileMeta | undefined;
        decoded: string;
        cfgHashlines: boolean;
        badge: string | undefined;
        suffix: string;
      };

      const loadReadTarget = async (
        targetPath: string,
      ): Promise<{ ok: true; data: LoadedReadTarget } | { ok: false; outcome: ToolCallOutcome & { absPath?: string } }> => {
        const absPath = await resolveReadPathCompat(targetPath, baseCwd);
        const epoch = scope.epoch;
        let observed: { key: string; version: string } | undefined;
        let meta: ReadFileMeta | undefined;
        const notes: string[] = [];
        const readOps = makeReadOperations(
          (key, version) => { observed = { key, version }; },
          (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
          (m) => { meta = m; },
        );
        const buf = await readOps.readFile(absPath);
        if (detectSupportedImageMimeType(buf)) {
          return {
            ok: false,
            outcome: {
              ...failTool(
                `[BINARY_FILE; not_applied] ${absPath} (${buf.length}B) is an image file; use a binary/image reader.`,
                { code: "BINARY_FILE", category: "policy", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Use an image/binary reader for image files.", fileBytes: buf.length },
                "read",
              ),
              absPath,
            },
          };
        }
        if (containsNul(buf)) {
          return {
            ok: false,
            outcome: {
              ...failTool(
                `[BINARY_FILE; not_applied] ${absPath} (${buf.length}B) contains NUL bytes and cannot be displayed as text.`,
                { code: "BINARY_FILE", category: "policy", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Binary files are refused by text tools.", fileBytes: buf.length },
                "read",
              ),
              absPath,
            },
          };
        }
        if (scope.epoch === epoch && observed) {
          scope.baselines.set(observed.key, observed.version);
          recordCallerBaseline(scope, callerId, observed.key, observed.version);
        }

        const cfgHashlines = hashlinesOpt ?? (meta?.hashlines ?? getRuntimeDefaults()?.hashlines) === true;
        const decoded = buf.toString("utf8");
        const badge = formatBadge(meta);
        const mixedNote = meta?.lineEnding === "MIXED"
          ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via fix(action='normalize_eol')]"
          : "";
        const suffix = notesToSuffix(notes) + mixedNote;
        return {
          ok: true,
          data: { absPath, observed, meta, decoded, cfgHashlines, badge, suffix },
        };
      };

      const computeReadHeader = (data: LoadedReadTarget, piDirect: boolean): string => {
        const badgeLine = data.badge && !outlineArg && !symbolArg ? `[${data.badge}]\n` : "";
        // Antigravity may expose only MCP text to the model. Pi direct MCP tools likewise see only
        // text, so every Pi direct view carries [expectedVersion=...]. The Pi package's native
        // bridge (`enpin-extension`) keeps its original behavior on outline/symbol/ranges.
        const textOnlyClient = activeClient === "agy" || activeClient.startsWith("antigravity-") || piDirect;
        return data.observed && textOnlyClient ? `${badgeLine}[expectedVersion=${data.observed.version}]\n` : badgeLine;
      };

      const formatReadTarget = (
        data: LoadedReadTarget,
        perFileBudget: number,
        piDirect: boolean,
        sectionPrefix = "",
      ): ToolCallOutcome & { absPath?: string } => {
        const header = computeReadHeader(data, piDirect);
        const prefix = `${sectionPrefix}${header}`;
        const prefixBytes = Buffer.byteLength(prefix, "utf8");
        let effectiveSuffix = data.suffix;
        let suffixBytes = Buffer.byteLength(effectiveSuffix, "utf8");
        if (piDirect && prefixBytes + suffixBytes > perFileBudget) {
          effectiveSuffix = "";
          suffixBytes = 0;
        }
        const rawBodyBudget = perFileBudget - prefixBytes - suffixBytes;
        const viewBudget = piDirect ? Math.max(256, rawBodyBudget) : Math.max(512, rawBodyBudget);

        let body: string;
        let truncated = false;
        let viewKind: "outline" | "symbol" | "ranges" | "window" = "window";
        let symbolMeta: Record<string, unknown> | undefined;
        if (symbolArg) {
          viewKind = "symbol";
          const view = extractSymbolView(data.decoded, data.absPath, symbolArg, {
            hashlines: data.cfgHashlines,
            maxBytes: viewBudget,
            encodingLabel: data.badge,
          });
          body = view.text;
          truncated = view.truncated;
          symbolMeta = {
            symbol: symbolArg,
            found: view.found,
            candidateCount: view.candidates.length,
            ...(view.startLine !== undefined ? { startLine: view.startLine, endLine: view.endLine } : {}),
            ...(view.candidates.length > 1 ? { candidates: view.candidates } : {}),
          };
        } else if (outlineArg) {
          viewKind = "outline";
          const view = buildFileOutline(data.decoded, data.absPath, {
            offset: offsetArg,
            limit: limitArg,
            encodingLabel: data.badge,
            maxBytes: viewBudget,
          });
          body = view.text;
          truncated = view.truncated;
        } else if (rangesArg !== undefined) {
          viewKind = "ranges";
          const view = formatLineRanges(data.decoded, rangesArg, data.cfgHashlines, viewBudget);
          body = view.text;
          truncated = view.truncated;
        } else {
          const view = sliceLinesBounded(
            data.decoded,
            offsetArg ?? 1,
            limitArg ?? DEFAULT_READ_LIMIT,
            data.cfgHashlines,
            viewBudget,
          );
          body = view.text;
          truncated = view.truncated;
        }

        if (piDirect) {
          const fitted = fitPiBodyToBudget(body, Math.max(0, rawBodyBudget), viewKind, truncated, offsetArg ?? 1);
          body = fitted.body;
          truncated = fitted.truncated;
        }

        return {
          absPath: data.absPath,
          text: `${prefix}${body}${effectiveSuffix}`,
          structuredContent: {
            path: data.absPath,
            view: viewKind,
            ...(symbolMeta ? symbolMeta : {}),
            ...(data.observed
              ? {
                  version: data.observed.version,
                  readReceipt: {
                    path: data.absPath,
                    version: data.observed.version,
                    ...(callerId?.trim() ? { callerId: callerId.trim() } : {}),
                  },
                }
              : {}),
            ...(data.meta
              ? {
                  encoding: data.meta.encoding,
                  bom: data.meta.bom,
                  eol: data.meta.lineEnding,
                  kind: data.meta.kind,
                  bytesOnDisk: data.meta.bytesOnDisk,
                }
              : {}),
            truncated,
          },
        };
      };

      const readOne = async (targetPath: string, perFileBudget: number, piDirect: boolean): Promise<ToolCallOutcome & { absPath?: string }> => {
        const loaded = await loadReadTarget(targetPath);
        if (!loaded.ok) return loaded.outcome;
        return formatReadTarget(loaded.data, perFileBudget, piDirect);
      };

      const piDirect = isPiDirect();

      if (rawPaths !== undefined) {
        if (rawPaths.length === 0 || rawPaths.length > MAX_BATCH_READ_PATHS) {
          return failTool(
            `[INVALID_INPUT; not_applied] paths[] must contain 1..${MAX_BATCH_READ_PATHS} file paths.`,
            { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: `Pass between 1 and ${MAX_BATCH_READ_PATHS} paths.` },
            "read",
          );
        }
        const batchPaths: string[] = [];
        for (let i = 0; i < rawPaths.length; i++) {
          const item = rawPaths[i];
          if (typeof item !== "string" || !item.trim()) {
            return failTool(
              `[INVALID_INPUT; not_applied] paths[${i}] must be a non-empty string.`,
              { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass valid file path strings in paths[]." },
              "read",
            );
          }
          batchPaths.push(item);
        }

        if (piDirect) {
          // Bound display labels only. Keep the original path for access and receipts.
          const labels = batchPaths.map((p, i) => Buffer.byteLength(p, "utf8") > 512 ? `paths[${i}]` : p);
          type PiBatchEntry =
            | { requested: string; ok: true; data: LoadedReadTarget; minBytes: number }
            | { requested: string; ok: false; outcome: ToolCallOutcome; minBytes: number };
          const entries: PiBatchEntry[] = await Promise.all(
            batchPaths.map(async (p, i) => {
              try {
                const loaded = await loadReadTarget(p);
                if (!loaded.ok) {
                  const errText = `=== ${labels[i]} [ERROR] ===\n${loaded.outcome.text}`;
                  return { requested: p, ok: false as const, outcome: loaded.outcome, minBytes: Math.min(Buffer.byteLength(errText, "utf8"), 192) };
                }
                const header = computeReadHeader(loaded.data, true);
                const prefixBytes = Buffer.byteLength(`=== ${labels[i]} ===\n${header}`, "utf8");
                const suffixBytes = Buffer.byteLength(loaded.data.suffix, "utf8");
                const minBody = loaded.data.decoded.length === 0 ? 0 : 64;
                return { requested: p, ok: true as const, data: loaded.data, minBytes: prefixBytes + suffixBytes + minBody };
              } catch (err) {
                const fault = faultFromCaught(err);
                recordFault(fault, "read");
                const msg = err instanceof Error ? err.message : String(err);
                const errText = `=== ${labels[i]} [ERROR] ===\n${msg}`;
                return {
                  requested: p,
                  ok: false as const,
                  outcome: {
                    text: tagErrorText(msg, fault),
                    isError: true,
                    structuredContent: { path: p, error: toMcpErrorEnvelope(fault) },
                  },
                  minBytes: Math.min(Buffer.byteLength(errText, "utf8"), 192),
                };
              }
            }),
          );

          const sections: string[] = [];
          const files: Record<string, unknown>[] = [];
          const readReceipts: Record<string, unknown>[] = [];
          let errorCount = 0;
          let batchTruncated = false;
          let totalTextBytes = 0;

          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const sepBytes = sections.length > 0 ? 2 : 0;
            let reservedAfter = 0;
            for (let j = i + 1; j < entries.length; j++) {
              reservedAfter += 2 + entries[j].minBytes;
            }
            const hardCap = Math.max(0, PI_OUTPUT_MAX_BYTES - totalTextBytes - sepBytes);
            const maxForSection = Math.max(0, hardCap - reservedAfter);
            const remainingFiles = entries.length - i;
            const remainingPool = Math.max(0, hardCap - (remainingFiles - 1) * 2);
            const fairShare = Math.floor(remainingPool / remainingFiles);
            const sectionBudget = Math.min(
              hardCap,
              Math.max(Math.min(entry.minBytes, hardCap), Math.min(maxForSection, fairShare)),
            );

            if (!entry.ok) {
              const rawSection = `=== ${labels[i]} [ERROR] ===\n${entry.outcome.text}`;
              let sectionText = rawSection;
              if (Buffer.byteLength(sectionText, "utf8") > sectionBudget) {
                const clip = "\n[truncated]";
                const allow = Math.max(0, sectionBudget - Buffer.byteLength(clip, "utf8"));
                sectionText = Buffer.from(sectionText, "utf8").subarray(0, allow).toString("utf8").replace(/\ufffd+$/, "") +
                  (allow > 0 ? clip : "");
                if (Buffer.byteLength(sectionText, "utf8") > hardCap) {
                  sectionText = Buffer.from(sectionText, "utf8").subarray(0, hardCap).toString("utf8").replace(/\ufffd+$/, "");
                }
                batchTruncated = true;
              }
              sections.push(sectionText);
              totalTextBytes += sepBytes + Buffer.byteLength(sectionText, "utf8");
              errorCount++;
              const sc = entry.outcome.structuredContent ? { ...entry.outcome.structuredContent } : {};
              files.push({ requested: entry.requested, ok: false, ...sc });
              continue;
            }

            const formatted = formatReadTarget(entry.data, Math.min(sectionBudget, hardCap), true, `=== ${labels[i]} ===\n`);
            const sc = formatted.structuredContent ? { ...formatted.structuredContent } : {};
            if (sc.truncated === true) batchTruncated = true;
            sections.push(formatted.text);
            totalTextBytes += sepBytes + Buffer.byteLength(formatted.text, "utf8");
            files.push({ requested: entry.requested, ok: true, ...sc });
            if (sc.readReceipt && typeof sc.readReceipt === "object") {
              readReceipts.push(sc.readReceipt as Record<string, unknown>);
            }
          }

          return {
            text: sections.join("\n\n"),
            ...(errorCount === entries.length ? { isError: true } : {}),
            structuredContent: { files, readReceipts, count: entries.length, errors: errorCount, truncated: batchTruncated },
          };
        }

        const perFileBudget = Math.max(1024, Math.floor((MAX_READ_BYTES - batchPaths.length * 120) / batchPaths.length));
        const outcomes = await Promise.all(
          batchPaths.map(async (p) => {
            try {
              return { requested: p, outcome: await readOne(p, perFileBudget, false) };
            } catch (err) {
              const fault = faultFromCaught(err);
              recordFault(fault, "read");
              const msg = err instanceof Error ? err.message : String(err);
              return {
                requested: p,
                outcome: {
                  text: tagErrorText(msg, fault),
                  isError: true,
                  structuredContent: { path: p, error: toMcpErrorEnvelope(fault) },
                },
              };
            }
          }),
        );
        const sections: string[] = [];
        const files: Record<string, unknown>[] = [];
        const readReceipts: Record<string, unknown>[] = [];
        let errorCount = 0;
        let batchTruncated = false;
        let totalTextBytes = 0;
        const FINAL_BATCH_RESERVE = 128;
        const batchHardBudget = MAX_READ_BYTES - FINAL_BATCH_RESERVE;

        for (const { requested, outcome } of outcomes) {
          const sepBytes = sections.length > 0 ? 2 : 0;
          const sc = outcome.structuredContent ? { ...outcome.structuredContent } : {};
          let sectionText = outcome.isError
            ? `=== ${requested} [ERROR] ===\n${outcome.text}`
            : `=== ${requested} ===\n${outcome.text}`;
          const sectionBytes = Buffer.byteLength(sectionText, "utf8");

          if (totalTextBytes + sepBytes + sectionBytes > batchHardBudget) {
            const avail = Math.max(0, batchHardBudget - totalTextBytes - sepBytes);
            batchTruncated = true;
            sc.truncated = true;
            if (avail >= 96) {
              const clipNotice = "\n[truncated to shared 50KB batch budget; read this file individually]";
              const bodyAllow = Math.max(32, avail - Buffer.byteLength(clipNotice, "utf8"));
              sectionText =
                Buffer.from(sectionText, "utf8").subarray(0, bodyAllow).toString("utf8").replace(/\ufffd+$/, "") +
                clipNotice;
              sections.push(sectionText);
              totalTextBytes += sepBytes + Buffer.byteLength(sectionText, "utf8");
            }
          } else {
            if (sc.truncated === true) batchTruncated = true;
            sections.push(sectionText);
            totalTextBytes += sepBytes + sectionBytes;
          }

          if (outcome.isError) {
            errorCount++;
            files.push({ requested, ok: false, ...sc });
          } else {
            files.push({ requested, ok: true, ...sc });
            if (sc.readReceipt && typeof sc.readReceipt === "object") {
              readReceipts.push(sc.readReceipt as Record<string, unknown>);
            }
          }
        }
        let finalText = sections.join("\n\n");
        if (batchTruncated && Buffer.byteLength(finalText, "utf8") + 64 <= MAX_READ_BYTES && sections.length < outcomes.length) {
          finalText += `\n\n[batch budget 50KB reached; ${outcomes.length - sections.length} file(s) omitted]`;
        }
        return {
          text: finalText,
          ...(errorCount === outcomes.length ? { isError: true } : {}),
          structuredContent: { files, readReceipts, count: outcomes.length, errors: errorCount, truncated: batchTruncated },
        };
      }

      const single = await readOne(pathArg!, piDirect ? PI_OUTPUT_MAX_BYTES : MAX_READ_BYTES, piDirect);
      return {
        text: single.text,
        ...(single.isError ? { isError: true } : {}),
        ...(single.structuredContent ? { structuredContent: single.structuredContent } : {}),
      };
    }

    if (name === "write") {
      const pathArg = coercePathArg(args);
      if (!pathArg || typeof args.content !== "string") {
        return failTool(
          "[INVALID_INPUT; not_applied] path and content are required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path (or file_path) and content." },
          "write",
        );
      }
      const expectedVersion = coerceOptionalString(args, "expectedVersion");
      const callerId = coerceOptionalString(args, "callerId");
      const absPath = resolveEditPath(pathArg, baseCwd);
      // Parent directory creation happens inside writeFileDetailed ONLY after expectedVersion + Gate 1/3 pass.
      const outcome = await writeFileDetailed(absPath, args.content, scope, expectedVersion, undefined, signal, undefined, callerId);
      const suffix = notesToSuffix(drainEncodingNotes(absPath));
      const versionLine = isPiDirect() && outcome.verified === true && validEditVersion(outcome.version)
        ? `\n[expectedVersion=${outcome.version}]`
        : "";
      const summary = !outcome.applied && !outcome.changed
        ? `No changes made to ${pathArg} (${outcome.bytesOnDisk}B, ${outcome.encoding}, ${outcome.eol})${suffix}${versionLine}`
        : `Successfully wrote ${pathArg} (${outcome.bytesOnDisk}B, ${outcome.encoding}, ${outcome.eol})${suffix}${versionLine}`;
      return {
        text: summary,
        structuredContent: { ...outcome, path: absPath },
      };
    }

    if (name === "edit") {
      const pathArg = coercePathArg(args);
      if (!pathArg) {
        return failTool(
          "[INVALID_INPUT; not_applied] path is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path or file_path." },
          "edit",
        );
      }
      const expectedVersion = coerceOptionalString(args, "expectedVersion");
      const expectedPlanVersion = coerceOptionalString(args, "expectedPlanVersion");
      if (expectedPlanVersion !== undefined) {
        if (!validEditVersion(expectedPlanVersion)) {
          throw new InputValidationError("expectedPlanVersion must be 40 lowercase hexadecimal SHA-1 characters.");
        }
        if (!validEditVersion(expectedVersion)) {
          throw new InputValidationError("expectedPlanVersion requires explicit expectedVersion as 40 lowercase hexadecimal SHA-1 characters.");
        }
      }
      const callerId = coerceOptionalString(args, "callerId");
      const presentModes = [
        args.edits !== undefined ? "edits" : null,
        args.hashlines !== undefined ? "hashlines" : null,
        args.patch !== undefined ? "patch" : null,
        args.wholeFile !== undefined ? "wholeFile" : null,
      ].filter((m): m is "edits" | "hashlines" | "patch" | "wholeFile" => m !== null);
      if (presentModes.length !== 1) {
        return failTool(
          "[INVALID_INPUT; not_applied] Supply exactly one of: edits, hashlines, patch, or wholeFile.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass exactly one edit payload: edits, hashlines, patch, or wholeFile." },
          "edit",
        );
      }
      const mode = presentModes[0];
      const editsArg = mode === "edits" ? coerceArrayArg<EditReplacement>(args.edits, "edits", true) : undefined;
      const hashlinesArg = mode === "hashlines" ? coerceArrayArg<HashlineOp>(args.hashlines, "hashlines", true) : undefined;
      const patchArg = mode === "patch" ? coerceOptionalString(args, "patch") : undefined;
      const wholeFileArg = mode === "wholeFile" ? coerceOptionalString(args, "wholeFile") : undefined;

      const absPath = resolveEditPath(pathArg, baseCwd);
      const planner = (before: string): PlannedText => {
        if (mode === "edits") return planEdits(before, editsArg!);
        if (mode === "hashlines") return planHashlineEdits(before, hashlinesArg!);
        if (mode === "patch") return planPatchEdits(before, patchArg!);
        return planWholeFile(before, wholeFileArg!);
      };
      const epoch = scope.epoch;
      return withPathLock(absPath, async () => {
        if (signal?.aborted) {
          throw new CharsetFault("[CANCELLED; not_applied] Edit cancelled before execution.", {
            code: "CANCELLED",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: false,
            actionHint: "Retry the edit if it should still be applied.",
          });
        }
        const prepared = await prepareEditWithPlan(absPath, planner, scope, expectedVersion, callerId,
          expectedPlanVersion !== undefined);
        if (args.dryRun === true) {
          const plan = await previewPlanLocked(prepared, scope, epoch, signal);
          assertExpectedEditPlan(expectedPlanVersion, plan.plannedVersion);
          const text = plan.changed ? `[dry-run] Planned a primary-byte edit for ${pathArg}. No changes were written.`
            : `[dry-run] No primary-byte changes planned for ${pathArg}.`;
          const versions = plan.changed ? "\nPreview versions (not permission to apply): " + JSON.stringify({
            expectedVersion: plan.observedVersion, expectedPlanVersion: plan.plannedVersion,
          }) : "";
          return {
            text: `${text} Additional Windows data streams were not checked. This is not permission to apply.` + versions,
            structuredContent: {
              ok: true, dryRun: true, applied: false, committed: false, verified: false,
              approvesApply: false, windowsNamedDataStreamsChecked: false, path: absPath, plan,
            },
          };
        }
        if (expectedPlanVersion !== undefined) {
          checkEditAbort(signal);
          assertExpectedEditPlan(expectedPlanVersion, plannedEditVersion(prepared));
        }
        const outcome = await commitPlanLocked(prepared, scope, epoch, signal);
        const suffix = notesToSuffix(drainEncodingNotes(absPath));
        const versionLine = isPiDirect() && outcome.verified === true && validEditVersion(outcome.version)
          ? `\n[expectedVersion=${outcome.version}]`
          : "";
        if (!prepared.plan.changed) {
          return {
            text: `No changes made to ${pathArg}.${suffix}${versionLine}`,
            structuredContent: { ...outcome, path: absPath, mode, editCount: 0 },
          };
        }
        const diff = compactRangeDiff(prepared.plan);
        let anchorBlock = "";
        if (mode === "hashlines") {
          const upd = formatUpdatedHashlines(prepared.plan);
          if (upd.lines.length > 0 || upd.lineDelta !== 0) {
            const delta = upd.lineDelta ? ` (lineDelta=${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            const more = upd.omitted > 0 ? `\n... (+${upd.omitted} more lines)` : "";
            anchorBlock = `\nUpdated anchors${delta}:\n${upd.lines.join("\n")}${more}`;
          }
        }
        let text = `Successfully edited ${pathArg} (${prepared.snapshot.encoding}).${diff ? `\n${diff}` : ""}${anchorBlock}${suffix}${versionLine}`;
        if (isPiDirect() && Buffer.byteLength(text, "utf8") > PI_OUTPUT_MAX_BYTES) {
          const head = `Successfully edited ${pathArg} (${prepared.snapshot.encoding}).${versionLine}${suffix}`;
          const notice = `\n[diff omitted to stay within 20KB Pi output limit]`;
          const budget = Math.max(0, PI_OUTPUT_MAX_BYTES - Buffer.byteLength(head + notice, "utf8"));
          const extraLines = `${diff ? `\n${diff}` : ""}${anchorBlock}`.split("\n");
          const kept: string[] = [];
          let used = 0;
          for (const line of extraLines) {
            const b = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
            if (used + b > budget) break;
            kept.push(line);
            used += b;
          }
          text = kept.length > 0 ? `${head}\n${kept.join("\n")}${notice}` : `${head}${notice}`;
        }
        return {
          text,
          structuredContent: { ...outcome, path: absPath, mode, editCount: prepared.plan.ranges.length },
        };
      }, { signal });
    }

    if (name === "patch") {
      if (typeof args.patch !== "string" || !args.patch.trim()) {
        return failTool(
          "[INVALID_INPUT; not_applied] patch is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass a non-empty patch string." },
          "apply_patch",
        );
      }
      const callerId = coerceOptionalString(args, "callerId");
      const expectedVersions = coerceStringRecord(args.expectedVersions, "expectedVersions");
      const res = await executeApplyPatch(baseCwd, args.patch, scope, signal, undefined, { expectedVersions, callerId });
      const anyChanged = res.details.files.some((f) => f.action !== "unchanged");
      return {
        text: res.text,
        structuredContent: {
          applied: anyChanged,
          changed: anyChanged,
          verified: true,
          committed: res.details.committed ?? false,
          ...(res.details.commitSkippedReason ? { commitSkippedReason: res.details.commitSkippedReason } : {}),
          ...(res.details.commitError ? { commitError: res.details.commitError } : {}),
          ...(res.details.batchId !== undefined ? { batchId: res.details.batchId } : {}),
          files: res.details.files,
        },
      };
    }

    if (name === "grep") {
      const literals = Array.isArray(args.patterns) ? args.patterns as string[] : undefined;
      const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
      if (literals ? pattern !== undefined || literals.some((part) => !part) : !pattern) {
        return failTool(
          "[INVALID_INPUT; not_applied] Pass exactly one of pattern or patterns (non-empty literals).",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass a pattern or up to 16 non-empty literal patterns." },
          "grep",
        );
      }
      const ignoreCase = coerceOptionalBoolean(args, "ignoreCase") ?? false;
      const literal = literals ? literals.length === 1 : coerceOptionalBoolean(args, "literal") ?? false;
      const query = literals
        ? literal ? literals[0] : literals.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
        : pattern!;
      const hashlinesOpt = coerceOptionalBoolean(args, "hashlines");
      const filesOnly = coerceOptionalBoolean(args, "filesOnly") ?? false;
      const glob = coerceOptionalString(args, "glob");
      const context = coerceNumberArg(args, "context");
      const limit = coerceNumberArg(args, "limit");
      const page = args.page as { afterPath?: string; afterLine?: number } | undefined;
      if (page && (filesOnly || (context !== undefined && context !== 0) ||
          ((page.afterPath !== undefined || page.afterLine !== undefined) &&
            (!page.afterPath || !Number.isSafeInteger(page.afterLine) || page.afterLine! < 1)))) {
        return failTool(
          "[INVALID_INPUT; not_applied] page requires zero context, line results, and either {} or a valid nextCursor.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Set page={} or pass the returned nextCursor; omit context and filesOnly." },
          "grep",
        );
      }

      const res = await searchFiles(
        baseCwd,
        {
          pattern: query,
          path: coercePathArg(args),
          glob,
          ignoreCase,
          literal,
          context,
          limit,
          hashlines: hashlinesOpt !== undefined ? hashlinesOpt : getRuntimeDefaults()?.hashlines,
          filesOnly,
          page,
        },
        signal,
      );
      if (!res) {
        return failTool(
          "[SEARCH_ENGINE_FAILED; not_applied] ripgrep (rg) was not found or search path is invalid.",
          { code: "SEARCH_ENGINE_FAILED", category: "compatibility", phase: "search", outcome: "not_applied", retryable: false, actionHint: "Run `enpin doctor` to verify ripgrep availability and search path." },
          "grep",
        );
      }
      if (res.status === "failed") {
        const isSyntax = /regex parse error/i.test(res.error ?? "");
        return failTool(
          res.text,
          isSyntax
            ? { code: "INVALID_INPUT", category: "input", phase: "search", outcome: "not_applied", retryable: false, actionHint: "Fix the regular expression or pass literal=true." }
            : { code: "SEARCH_ENGINE_FAILED", category: "compatibility", phase: "search", outcome: "not_applied", retryable: true, actionHint: "Check search pattern and ripgrep status via `enpin doctor`." },
          "grep",
        );
      }
      return {
        text: res.text,
        structuredContent: {
          status: res.status,
          searchedWith: res.searchedWith,
          ...(res.failedPasses.length ? { failedPasses: res.failedPasses } : {}),
          truncated: Boolean(res.details.truncation?.truncated || res.details.nextCursor),
          ...(res.details.nextCursor ? { nextCursor: res.details.nextCursor } : {}),
          ...(res.details.matchLimitReached !== undefined ? { matchLimitReached: res.details.matchLimitReached } : {}),
        },
      };
    }

    if (name === "check") {
      const pathArg = coercePathArg(args);
      if (pathArg) {
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await explainFileEncoding(absPath, baseCwd, true);
        return {
          text: res.text,
          ...(res.ok ? {} : { isError: true }),
          structuredContent: { ok: res.ok, path: absPath, engine: "node", serverVersion: PLUGIN_VERSION },
        };
      }
      const res = await runQuickCharsetCheck(baseCwd, signal);
      return {
        text: res.text,
        structuredContent: { ok: res.ok, workspace: baseCwd, engine: "node", serverVersion: PLUGIN_VERSION },
      };
    }

    if (name === "fix") {
      const action = coerceOptionalString(args, "action") ?? "";
      const dryRun = coerceOptionalBoolean(args, "dryRun") ?? false;
      const bom = coerceOptionalBoolean(args, "bom");
      const pathArg = coercePathArg(args);
      const toArg = coerceOptionalString(args, "to");
      const targetArg = coerceOptionalString(args, "target");

      if (action === "normalize_eol") {
        const to = (toArg ?? "").toUpperCase();
        if (!pathArg || (to !== "CRLF" && to !== "LF")) {
          return failTool(
            "[INVALID_INPUT; not_applied] normalize_eol requires path and to='CRLF'|'LF'.",
            { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path and to='CRLF' or to='LF'." },
            "fix",
          );
        }
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await normalizeFileLineEndings(absPath, to, scope, dryRun, undefined, signal);
        if (!res.ok) {
          return failTool(
            res.text,
            res.fault ?? { code: "INTERNAL", category: "engine", phase: "commit", outcome: "uncertain", retryable: false, actionHint: "Re-read the file to inspect state." },
            "fix",
          );
        }
        return {
          text: res.text,
          structuredContent: { ok: true, action, dryRun, applied: !dryRun && Boolean(res.changed), changed: Boolean(res.changed), path: absPath },
        };
      }
      if (action === "convert") {
        if (!pathArg || !toArg || !toArg.trim()) {
          return failTool(
            "[INVALID_INPUT; not_applied] convert requires path and to='<encoding>'.",
            { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path and target encoding in to." },
            "fix",
          );
        }
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await convertFileEncoding(absPath, toArg, scope, { bom, dryRun, signal });
        if (!res.ok) {
          return failTool(
            res.text,
            res.fault ?? { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Check target encoding and file state." },
            "fix",
          );
        }
        return {
          text: res.text,
          structuredContent: { ok: true, action, dryRun, applied: !dryRun && Boolean(res.changed), changed: Boolean(res.changed), path: absPath },
        };
      }
      if (action === "auto_fix_eol") {
        const targetAbs = pathArg ? resolveEditPath(pathArg, baseCwd) : null;
        const res = await autoFixMixedLineEndings(baseCwd, targetAbs, scope, dryRun, signal);
        if (!res.ok) {
          return failTool(
            res.text,
            res.fault ?? { code: "INTERNAL", category: "engine", phase: "commit", outcome: "uncertain", retryable: false, actionHint: "Re-read affected files to inspect state." },
            "fix",
          );
        }
        return {
          text: res.text,
          structuredContent: {
            ok: true,
            action,
            dryRun,
            applied: !dryRun && Boolean(res.changed),
            changed: Boolean(res.changed),
            ...(res.completedCount !== undefined ? { completedCount: res.completedCount } : {}),
            ...(res.batchId !== undefined ? { batchId: res.batchId } : {}),
          },
        };
      }
      if (action === "undo") {
        const target = targetArg?.trim() || pathArg;
        const res = await undoWrite(target, baseCwd, scope, { dryRun, signal });
        if (!res.ok) {
          const fault: FaultMetadata = res.fault ?? {
            code: "CONFLICT",
            category: "conflict",
            phase: "rollback",
            outcome: res.entries && res.entries.length > 0 ? "uncertain" : "not_applied",
            retryable: false,
            applied: Boolean(res.entries && res.entries.length > 0),
            ...(res.entries && res.entries.length > 0 ? { completedCount: res.entries.length } : {}),
            ...(res.batchId !== undefined ? { batchId: res.batchId } : {}),
            actionHint: "Inspect the file and session journal before retrying undo.",
          };
          recordFault(fault, "fix");
          return {
            text: tagErrorText(res.reason, fault),
            isError: true,
            structuredContent: {
              ...toMcpErrorEnvelope(fault),
              ok: false,
              action: "undo",
              dryRun,
              reason: res.reason,
            },
          };
        }
        const items = res.entries ?? [{ entry: res.entry, action: res.action }];
        const verb = dryRun
          ? (a: "restored" | "removed", len?: number) => (a === "removed" ? "would remove created file" : `would restore ${len}B`)
          : (a: "restored" | "removed", len?: number) => (a === "removed" ? "removed created file" : `restored ${len}B`);
        const lines = items.map(({ entry: e, action: a }) =>
          `#${e.id} (${e.op}): ${verb(a, e.before?.length)} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
        );
        return {
          text: `${dryRun ? "[dry-run] Would undo" : "Undid"} ${items.length} item(s):\n${lines.join("\n")}`,
          structuredContent: {
            ok: true,
            action: "undo",
            dryRun,
            applied: !dryRun,
            ...(res.batchId !== undefined ? { batchId: res.batchId } : {}),
            items: items.map(({ entry: e, action: a }) => ({
              id: e.id,
              op: e.op,
              action: a,
              path: e.absPath,
            })),
          },
        };
      }
      return failTool(
        `[INVALID_INPUT; not_applied] Unknown action "${action}".`,
        { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Use action: normalize_eol, convert, auto_fix_eol, or undo." },
        "fix",
      );
    }

    return failTool(
      `[INVALID_INPUT; not_applied] Unknown tool: ${name}`,
      { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Call tools/list to inspect available tool names." },
      "unknown",
    );
  }

  async function handleRequest(rawReq: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    const validated = validateRpcEnvelope(rawReq);
    if (!validated.ok) return validated.response;
    const req = validated.req;
    const id = req.id;
    const isNotification = id === undefined;

    if (req.method.startsWith("notifications/")) {
      return null;
    }
    if (req.method === "initialize") {
      const clientInfo = req.params?.clientInfo as Record<string, unknown> | undefined;
      const rawClientName = typeof clientInfo?.name === "string" ? clientInfo.name.trim() : "";
      piBridge = rawClientName.toLowerCase() === "enpin-extension";
      if (!explicitClient) {
        activeClient = mapClientName(rawClientName);
      }
      // A notification still selects the client profile but must never be answered.
      if (isNotification) return null;
      const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: "enpin-mcp",
            version: PLUGIN_VERSION,
            ...(protocolVersion === "2025-06-18" ? { title: "Enpin" } : {}),
          },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }
    if (req.method === "ping" || req.method === "logging/setLevel") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: {} };
    }
    if (req.method === "resources/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { resources: [] } };
    }
    if (req.method === "resources/templates/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { resourceTemplates: [] } };
    }
    if (req.method === "prompts/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { prompts: [] } };
    }
    if (req.method === "tools/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { tools: MCP_TOOLS } };
    }
    if (req.method === "tools/call") {
      // JSON-RPC notifications never execute tools: a side effect without a reply is unrecoverable for the caller.
      if (isNotification) return null;
      const toolName = normalizeMcpToolName(req.params?.name);
      if (!toolName) {
        return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params: tool name is required." } };
      }
      const rawArgs = req.params?.arguments;
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params: arguments must be an object." } };
      }
      let toolArgs = (rawArgs ?? {}) as Record<string, unknown>;
      try {
        // Published inputSchema is binding: wrong types, bad enums and unknown keys fail before any work.
        try {
          toolArgs = validateToolArgumentsAgainstSchema(MCP_TOOLS, toolName, toolArgs);
        } catch (err) {
          throw new InputValidationError((err as Error).message.replace(/^\[INVALID_INPUT; not_applied\] /, ""));
        }
        const res = await callTool(toolName, toolArgs, signal);
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [{ type: "text", text: res.text }],
            ...(res.structuredContent ? {
              structuredContent: !res.isError && (toolName === "read" || toolName === "grep")
                ? { ...res.structuredContent, text: res.text }
                : res.structuredContent,
            } : {}),
            ...(res.isError ? { isError: true } : {}),
          },
        };
      } catch (err) {
        const fault = faultFromCaught(err);
        const editPreview = toolName === "edit" &&
          (rawArgs as Record<string, unknown> | undefined)?.dryRun === true;
        // Preview cannot enter the write/journal path; it must not spool diagnostics either.
        if (!editPreview) recordFault(fault, toolToOperation(toolName));
        const previewInspectionFailed = editPreview && fault.outcome !== "not_applied";
        const reportedFault: FaultMetadata = previewInspectionFailed
          ? { ...fault, phase: "validate", outcome: "not_applied", applied: false, verified: false, committed: false,
              actionHint: "Preview failed. No edit was attempted." }
          : fault;
        const msg = previewInspectionFailed
          ? "[PREVIEW_FAILED; not_applied] Could not inspect the target for preview. No edit was attempted."
          : err instanceof EditError || err instanceof CharsetFault || err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [{ type: "text", text: tagErrorText(msg, reportedFault) }],
            structuredContent: toMcpErrorEnvelope(normalizeFaultForMcp(reportedFault)),
            isError: true,
          },
        };
      }
    }
    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  return { handleRequest, scope };
}

type DispatchLane =
  | { readonly kind: "read_paths"; readonly pathKeys: readonly string[] }
  | { readonly kind: "read_global" }
  | { readonly kind: "write_paths"; readonly pathKeys: readonly string[] }
  | { readonly kind: "write_global" };

function classifyDispatchLane(parsed: unknown, defaultCwd: string): DispatchLane {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "write_global" };
  const req = parsed as Record<string, unknown>;
  const method = req.method;
  if (method === "ping" || method === "tools/list" || method === "resources/list" || method === "resources/templates/list" || method === "prompts/list") {
    return { kind: "read_global" };
  }
  if (method !== "tools/call") return { kind: "write_global" };
  const params = req.params as Record<string, unknown> | undefined;
  const toolName = normalizeMcpToolName(params?.name);
  const rawArgs = params?.arguments;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  const cwdArg = typeof args.cwd === "string" && args.cwd.trim() ? path.resolve(defaultCwd, args.cwd) : defaultCwd;
  const rawPath = typeof args.path === "string" && args.path.trim()
    ? args.path
    : typeof args.file_path === "string" && args.file_path.trim()
      ? args.file_path
      : null;

  const tryKey = (p: string): string | null => {
    try { return normalizePathKey(resolveEditPath(p, cwdArg)); } catch { return null; }
  };

  if (READ_ONLY_TOOLS.has(toolName)) {
    if (toolName === "read" && args.paths !== undefined) {
      let rawPaths: unknown = args.paths;
      if (typeof rawPaths === "string") {
        try { rawPaths = JSON.parse(rawPaths); } catch { rawPaths = undefined; }
      }
      if (Array.isArray(rawPaths) && rawPaths.length > 0 && rawPaths.length <= MAX_BATCH_READ_PATHS) {
        const keys = new Set<string>();
        let allValid = true;
        for (const p of rawPaths) {
          if (typeof p !== "string" || !p.trim()) { allValid = false; break; }
          const k = tryKey(p);
          if (!k) { allValid = false; break; }
          keys.add(k);
        }
        if (allValid && keys.size > 0) return { kind: "read_paths", pathKeys: [...keys] };
      }
      return { kind: "read_global" };
    }
    if ((toolName === "read" || toolName === "check") && rawPath) {
      const k = tryKey(rawPath);
      if (k) return { kind: "read_paths", pathKeys: [k] };
    }
    return { kind: "read_global" };
  }
  if (toolName === "write" || toolName === "edit") {
    const k = rawPath ? tryKey(rawPath) : null;
    if (k) return { kind: "write_paths", pathKeys: [k] };
  }
  if (toolName === "patch" && typeof args.patch === "string" && args.patch.trim()) {
    try {
      const ops = parseMultiFilePatch(args.patch);
      if (ops.length > 0) {
        const keys = new Set<string>();
        let allValid = true;
        for (const op of ops) {
          const k = tryKey(op.path);
          if (!k) { allValid = false; break; }
          keys.add(k);
          if (op.type === "update" && op.moveTo) {
            const mk = tryKey(op.moveTo);
            if (!mk) { allValid = false; break; }
            keys.add(mk);
          }
        }
        if (allValid && keys.size > 0) return { kind: "write_paths", pathKeys: [...keys] };
      }
    } catch { /* malformed patch falls back safely to write_global */ }
  }
  if (toolName === "fix") {
    const action = typeof args.action === "string" ? args.action : "";
    if ((action === "normalize_eol" || action === "convert") && rawPath) {
      const k = tryKey(rawPath);
      if (k) return { kind: "write_paths", pathKeys: [k] };
    }
  }
  return { kind: "write_global" };
}

/** Run the MCP server over stdin/stdout (newline/Content-Length framing, per-path concurrent read/write scheduling, backpressure drain, cancellation, and error isolation). */
export function startMcpStdioServer(defaultCwd = process.cwd(), opts?: { client?: string }): void {
  const { handleRequest } = createMcpDispatcher(defaultCwd, createReadScope(), { client: opts?.client });
  let useContentLength = false;
  let sendChain = Promise.resolve();
  let globalBarrier = Promise.resolve();
  const pathMutatingChains = new Map<string, Promise<void>>();
  const pathActiveReads = new Map<string, Set<Promise<void>>>();
  const allActiveReads = new Set<Promise<void>>();
  const allActiveMutations = new Set<Promise<void>>();
  let pendingCount = 0;
  let pendingBytes = 0;
  let activeReads = 0;
  const readWaiters: Array<() => void> = [];
  const activeTasks = new Set<Promise<void>>();
  const inFlight = new Map<string | number, AbortController>();

  let stdoutClosed = false;
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      stdoutClosed = true;
      process.exitCode = 0;
    }
  });

  const send = (payload: JsonRpcResponse | JsonRpcResponse[]): Promise<void> => {
    sendChain = sendChain.then(async () => {
      if (stdoutClosed || process.stdout.destroyed) return;
      const json = JSON.stringify(payload);
      const frame = useContentLength
        ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
        : `${json}\n`;
      if (!process.stdout.write(frame)) {
        await once(process.stdout, "drain").catch(() => undefined);
      }
    });
    return sendChain;
  };

  const flushStdout = async (): Promise<void> => {
    await sendChain;
    if (stdoutClosed || process.stdout.destroyed) return;
    await new Promise<void>((resolve) => {
      process.stdout.write("", () => resolve());
    });
  };

  const acquireReadSlot = async (): Promise<void> => {
    if (activeReads < MAX_CONCURRENT_READS) {
      activeReads++;
      return;
    }
    await new Promise<void>((resolve) => readWaiters.push(resolve));
  };

  const releaseReadSlot = (): void => {
    const next = readWaiters.shift();
    if (next) next();
    else activeReads--;
  };

  const trackTask = (p: Promise<void>): Promise<void> => {
    activeTasks.add(p);
    p.finally(() => activeTasks.delete(p));
    return p;
  };

  const cancelIfNotification = (parsed: unknown): boolean => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    if (obj.method === "notifications/cancelled" && obj.params && typeof obj.params === "object") {
      const rid = (obj.params as Record<string, unknown>).requestId;
      if (typeof rid === "string" || typeof rid === "number") {
        inFlight.get(rid)?.abort();
      }
      return true;
    }
    return false;
  };

  const extractIdKey = (item: unknown): string | number | null => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const id = (item as Record<string, unknown>).id;
    return typeof id === "string" || typeof id === "number" ? id : null;
  };

  const isNotificationObj = (item: unknown): boolean =>
    Boolean(item && typeof item === "object" && !Array.isArray(item) && (item as Record<string, unknown>).id === undefined);

  const isInitializeObj = (item: unknown): boolean =>
    Boolean(item && typeof item === "object" && !Array.isArray(item) && (item as Record<string, unknown>).method === "initialize");

  const runSingle = async (item: unknown, preRegistered?: { idKey: string | number; controller: AbortController }): Promise<JsonRpcResponse | null> => {
    const idKey = preRegistered?.idKey ?? extractIdKey(item);
    const controller = preRegistered?.controller;
    if (controller?.signal.aborted && !isInitializeObj(item)) {
      if (isNotificationObj(item)) return null;
      const isToolCall = item && typeof item === "object" && (item as Record<string, unknown>).method === "tools/call";
      if (isToolCall) {
        const cancelFault: FaultMetadata = {
          code: "CANCELLED",
          category: "conflict",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          applied: false,
          actionHint: "Request was cancelled while queued; retry if still desired.",
        };
        return {
          jsonrpc: "2.0",
          id: idKey,
          result: {
            content: [{ type: "text", text: "[CANCELLED; not_applied] Request cancelled while queued before execution." }],
            structuredContent: toMcpErrorEnvelope(cancelFault),
            isError: true,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id: idKey,
        error: { code: -32800, message: "Request cancelled while queued." },
      };
    }
    try {
      return await handleRequest(item, controller?.signal);
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: idKey,
        error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` },
      };
    } finally {
      if (preRegistered && inFlight.get(preRegistered.idKey) === preRegistered.controller) {
        inFlight.delete(preRegistered.idKey);
      }
    }
  };

  const dispatchRaw = (raw: string) => {
    const rawBytes = Buffer.byteLength(raw, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      void trackTask(send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } }));
      return;
    }
    // Handle cancellation notifications immediately out-of-band so they can abort queued or in-flight calls.
    if (cancelIfNotification(parsed)) return;

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        void trackTask(send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch." } }));
        return;
      }
      // Process out-of-band cancellation notifications inside the batch immediately.
      const remaining: unknown[] = [];
      for (const item of parsed) {
        if (cancelIfNotification(item)) continue;
        remaining.push(item);
      }
      if (remaining.length === 0) return;

      const memberCount = remaining.length;
      if (memberCount > MAX_PENDING_REQUESTS || pendingCount + memberCount > MAX_PENDING_REQUESTS || pendingBytes + rawBytes > MAX_PENDING_BYTES) {
        // Notifications receive zero responses even under overload.
        const nonNotifications = remaining.filter((it) => !isNotificationObj(it));
        if (nonNotifications.length === 0) return;
        if (memberCount > MAX_PENDING_REQUESTS) {
          void trackTask(send({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: `Server busy: batch size (${memberCount}) exceeds queue limit (${MAX_PENDING_REQUESTS}).` },
          }));
          return;
        }
        const rejections: JsonRpcResponse[] = nonNotifications.map((it) => ({
          jsonrpc: "2.0",
          id: extractIdKey(it),
          error: { code: -32000, message: `Server busy: queue limit (${MAX_PENDING_REQUESTS}) exceeded.` },
        }));
        void trackTask(send(rejections));
        return;
      }

      // Register cancellation controllers at queue entry for every non-initialize request with an ID,
      // rejecting duplicate active IDs immediately without clobbering existing ownership.
      const registrations: Array<{ item: unknown; dupError?: JsonRpcResponse; reg?: { idKey: string | number; controller: AbortController } }> = [];
      for (const item of remaining) {
        const idKey = extractIdKey(item);
        if (idKey !== null && !isInitializeObj(item)) {
          if (inFlight.has(idKey)) {
            registrations.push({
              item,
              dupError: { jsonrpc: "2.0", id: idKey, error: { code: -32600, message: `Invalid Request: duplicate active request id (${String(idKey)}).` } },
            });
            continue;
          }
          const controller = new AbortController();
          inFlight.set(idKey, controller);
          registrations.push({ item, reg: { idKey, controller } });
        } else {
          registrations.push({ item });
        }
      }

      pendingCount += memberCount;
      pendingBytes += rawBytes;
      const waitForReads = [...allActiveReads];
      const waitForMutations = [...allActiveMutations];
      const task = globalBarrier.then(async () => {
        try {
          if (waitForReads.length > 0) await Promise.allSettled(waitForReads);
          if (waitForMutations.length > 0) await Promise.allSettled(waitForMutations);
          const responses: JsonRpcResponse[] = [];
          for (const entry of registrations) {
            if (entry.dupError) {
              responses.push(entry.dupError);
              continue;
            }
            const res = await runSingle(entry.item, entry.reg);
            if (res) responses.push(res);
          }
          if (responses.length > 0) await send(responses);
        } catch (err) {
          await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
        } finally {
          for (const entry of registrations) {
            if (entry.reg && inFlight.get(entry.reg.idKey) === entry.reg.controller) {
              inFlight.delete(entry.reg.idKey);
            }
          }
          pendingCount -= memberCount;
          pendingBytes -= rawBytes;
        }
      });
      globalBarrier = task;
      void trackTask(task);
      return;
    }

    if (pendingCount + 1 > MAX_PENDING_REQUESTS || pendingBytes + rawBytes > MAX_PENDING_BYTES) {
      if (isNotificationObj(parsed)) return;
      void trackTask(send({
        jsonrpc: "2.0",
        id: extractIdKey(parsed),
        error: { code: -32000, message: `Server busy: queue limit (${MAX_PENDING_REQUESTS}) exceeded.` },
      }));
      return;
    }

    const idKey = extractIdKey(parsed);
    let preReg: { idKey: string | number; controller: AbortController } | undefined;
    if (idKey !== null && !isInitializeObj(parsed)) {
      if (inFlight.has(idKey)) {
        void trackTask(send({
          jsonrpc: "2.0",
          id: idKey,
          error: { code: -32600, message: `Invalid Request: duplicate active request id (${String(idKey)}).` },
        }));
        return;
      }
      const controller = new AbortController();
      inFlight.set(idKey, controller);
      preReg = { idKey, controller };
    }

    pendingCount++;
    pendingBytes += rawBytes;

    const lane = classifyDispatchLane(parsed, defaultCwd);

    // 1. Path-scoped read (single or batch `enpin_read` / single-path `enpin_check`):
    // runs concurrently with unrelated reads AND unrelated file writes; waits only for globalBarrier
    // and prior writes targeting the exact same file path(s).
    if (lane.kind === "read_paths") {
      const waitGlobal = globalBarrier;
      const waitSamePathWrites: Promise<void>[] = [];
      for (const k of lane.pathKeys) {
        const chain = pathMutatingChains.get(k);
        if (chain) waitSamePathWrites.push(chain);
      }
      const readPromise = (async () => {
        try {
          await waitGlobal;
          if (waitSamePathWrites.length > 0) await Promise.allSettled(waitSamePathWrites);
          await acquireReadSlot();
          try {
            const res = await runSingle(parsed, preReg);
            if (res) await send(res);
          } finally {
            releaseReadSlot();
          }
        } catch (err) {
          await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
        } finally {
          if (preReg && inFlight.get(preReg.idKey) === preReg.controller) inFlight.delete(preReg.idKey);
          pendingCount--;
          pendingBytes -= rawBytes;
        }
      })();
      for (const k of lane.pathKeys) {
        let set = pathActiveReads.get(k);
        if (!set) {
          set = new Set();
          pathActiveReads.set(k, set);
        }
        set.add(readPromise);
      }
      allActiveReads.add(readPromise);
      void readPromise.finally(() => {
        for (const k of lane.pathKeys) {
          const set = pathActiveReads.get(k);
          if (set) {
            set.delete(readPromise);
            if (set.size === 0 && pathActiveReads.get(k) === set) pathActiveReads.delete(k);
          }
        }
        allActiveReads.delete(readPromise);
      });
      void trackTask(readPromise);
      return;
    }

    // 2. Multi-file / workspace-wide read (`enpin_grep`, `enpin_read(paths)`, `enpin_check()`):
    // runs up to MAX_CONCURRENT_READS in parallel after prior mutations settle, never stalling unrelated reads.
    if (lane.kind === "read_global") {
      const waitGlobal = globalBarrier;
      const waitMutations = [...allActiveMutations];
      const readPromise = (async () => {
        try {
          await waitGlobal;
          if (waitMutations.length > 0) await Promise.allSettled(waitMutations);
          await acquireReadSlot();
          try {
            const res = await runSingle(parsed, preReg);
            if (res) await send(res);
          } finally {
            releaseReadSlot();
          }
        } catch (err) {
          await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
        } finally {
          if (preReg && inFlight.get(preReg.idKey) === preReg.controller) inFlight.delete(preReg.idKey);
          pendingCount--;
          pendingBytes -= rawBytes;
        }
      })();
      allActiveReads.add(readPromise);
      void readPromise.finally(() => allActiveReads.delete(readPromise));
      void trackTask(readPromise);
      return;
    }

    // 3. Path-scoped mutation (`enpin_edit`, `enpin_write`, `enpin_apply_patch`, single-file `enpin_fix`):
    // serializes strictly against earlier reads/writes targeting overlapping paths (strict arrival-order DAG,
    // deadlock-free) while running in full parallel with reads and writes on all unrelated files!
    if (lane.kind === "write_paths") {
      const waitGlobal = globalBarrier;
      const waitPrevChains: Promise<void>[] = [];
      const waitSamePathReads: Promise<void>[] = [];
      for (const k of lane.pathKeys) {
        const prev = pathMutatingChains.get(k);
        if (prev) waitPrevChains.push(prev);
        const active = pathActiveReads.get(k);
        if (active) {
          for (const p of active) waitSamePathReads.push(p);
        }
      }
      const task = (async () => {
        try {
          await waitGlobal;
          if (waitPrevChains.length > 0) await Promise.allSettled(waitPrevChains);
          if (waitSamePathReads.length > 0) await Promise.allSettled(waitSamePathReads);
          const res = await runSingle(parsed, preReg);
          if (res) await send(res);
        } catch (err) {
          await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
        } finally {
          if (preReg && inFlight.get(preReg.idKey) === preReg.controller) inFlight.delete(preReg.idKey);
          pendingCount--;
          pendingBytes -= rawBytes;
        }
      })();
      for (const k of lane.pathKeys) pathMutatingChains.set(k, task);
      allActiveMutations.add(task);
      void task.finally(() => {
        for (const k of lane.pathKeys) {
          if (pathMutatingChains.get(k) === task) pathMutatingChains.delete(k);
        }
        allActiveMutations.delete(task);
      });
      void trackTask(task);
      return;
    }

    // 4. Global mutation (`initialize`, malformed/unscoped `enpin_apply_patch`, `auto_fix_eol`, `undo`):
    // linearizes cleanly across the whole server without starving subsequent per-path concurrency.
    const waitForReads = [...allActiveReads];
    const waitForMutations = [...allActiveMutations];
    const task = globalBarrier.then(async () => {
      try {
        if (waitForReads.length > 0) await Promise.allSettled(waitForReads);
        if (waitForMutations.length > 0) await Promise.allSettled(waitForMutations);
        const res = await runSingle(parsed, preReg);
        if (res) await send(res);
      } catch (err) {
        await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
      } finally {
        if (preReg && inFlight.get(preReg.idKey) === preReg.controller) inFlight.delete(preReg.idKey);
        pendingCount--;
        pendingBytes -= rawBytes;
      }
    });
    globalBarrier = task;
    void trackTask(task);
  };

  void (async () => {
    try {
      for await (const frame of readFrames(process.stdin)) {
        if (frame.framed) useContentLength = true;
        dispatchRaw(frame.raw);
      }
    } catch (err) {
      if (err instanceof HeaderError) useContentLength = true;
      await send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: (err as Error).message } });
    }
    await Promise.allSettled([...activeTasks]);
    await getIncidentRecorder(mapClientName(opts?.client)).flush(500).catch(() => undefined);
    await flushStdout();
    process.exitCode = 0;
  })();
}
