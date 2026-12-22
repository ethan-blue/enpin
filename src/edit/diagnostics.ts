import type { FaultMetadata } from "../faults";

export type EditErrorCode =
  | "INVALID_INPUT" | "NOT_FOUND" | "AMBIGUOUS_MATCH" | "OVERLAPPING_EDITS" | "HASH_MISMATCH"
  | "UNSUPPORTED_FILE" | "UNENCODABLE" | "AMBIGUOUS_ENCODING" | "STALE_READ" | "STALE_VERSION" | "STALE_PLAN"
  | "CANCELLED" | "TEMP_WRITE_FAILED" | "VERIFY_FAILED" | "COMMIT_UNKNOWN";

const EDIT_ERROR_MAP: Readonly<Record<EditErrorCode, Omit<FaultMetadata, "outcome" | "applied" | "verified" | "committed">>> = {
  INVALID_INPUT: { code: "INVALID_INPUT", category: "input", phase: "validate", retryable: false, actionHint: "Fix the edit input parameters and retry." },
  NOT_FOUND: { code: "NOT_FOUND", category: "conflict", phase: "validate", retryable: true, actionHint: "Re-read the file with Enpin MCP read to confirm target text or path." },
  AMBIGUOUS_MATCH: { code: "CONFLICT", category: "conflict", phase: "validate", retryable: true, actionHint: "Provide more context or use hashlines anchors for an exact match." },
  OVERLAPPING_EDITS: { code: "INVALID_INPUT", category: "input", phase: "validate", retryable: false, actionHint: "Make edit ranges disjoint and retry." },
  HASH_MISMATCH: { code: "STALE_VERSION", category: "conflict", phase: "validate", retryable: true, actionHint: "Re-read the file with hashlines=true and use the updated anchors." },
  UNSUPPORTED_FILE: { code: "UNSUPPORTED_FILE", category: "policy", phase: "detect", retryable: false, actionHint: "Inspect the file with Enpin MCP check; symlinks, hardlinks, read-only, and binary files are refused." },
  UNENCODABLE: { code: "UNMAPPABLE", category: "policy", phase: "encode", retryable: false, actionHint: "Replace unmappable characters or convert the file encoding explicitly via Enpin MCP fix." },
  AMBIGUOUS_ENCODING: { code: "AMBIGUOUS_ENCODING", category: "policy", phase: "detect", retryable: false, actionHint: "Inspect with Enpin MCP check and declare the intended encoding before non-ASCII writes." },
  STALE_READ: { code: "STALE_READ", category: "conflict", phase: "validate", retryable: true, actionHint: "Re-read using Enpin MCP read, then rebuild the edit with the latest version." },
  STALE_VERSION: { code: "STALE_VERSION", category: "conflict", phase: "validate", retryable: true, actionHint: "Re-read using Enpin MCP read, then retry with the latest version." },
  STALE_PLAN: { code: "CONFLICT", category: "conflict", phase: "commit", retryable: true, actionHint: "Re-read using Enpin MCP read and retry the edit against the current file state." },
  CANCELLED: { code: "CANCELLED", category: "io", phase: "commit", retryable: true, actionHint: "Retry if the cancellation was unintentional." },
  TEMP_WRITE_FAILED: { code: "WRITE_FAILED", category: "io", phase: "commit", retryable: true, actionHint: "Check directory permissions and free disk space, then retry." },
  VERIFY_FAILED: { code: "WRITE_VERIFY_FAILED", category: "engine", phase: "verify", retryable: false, actionHint: "Re-read the file to inspect on-disk state before retrying; use Enpin MCP fix(action='undo') if needed." },
  COMMIT_UNKNOWN: { code: "WRITE_FAILED", category: "io", phase: "commit", retryable: false, actionHint: "Re-read the file to confirm on-disk state before retrying." },
};

export class EditError extends Error {
  readonly code: EditErrorCode;
  readonly commitState: "not_applied" | "unknown";
  constructor(code: EditErrorCode, message: string, commitState: "not_applied" | "unknown" = "not_applied") {
    super(`[${code}; ${commitState}] ${message}`);
    this.code = code;
    this.commitState = commitState;
    this.name = "EditError";
  }

  toFaultMetadata(): FaultMetadata {
    const base = EDIT_ERROR_MAP[this.code];
    // "unknown" means bytes may already be on disk (post-write verification failed or commit outcome unknown),
    // matching operations.ts GATE2 reporting; it must never be presented as "nothing was applied".
    const uncertain = this.commitState === "unknown";
    return {
      ...base,
      outcome: uncertain ? "uncertain" : "not_applied",
      applied: uncertain,
      verified: false,
      committed: false,
    };
  }
}

export function lineAt(text: string, offset: number): number {
  let count = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

/** Hints are actual source lines, never replacement candidates selected by the tool. */
export function suggestLines(text: string, oldText: string): string {
  const first = oldText.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 120);
  if (!first) return "";
  const tokens = first.match(/[\p{L}\p{N}_]+/gu)?.filter((t) => t.length >= 2).slice(0, 8) ?? [];
  const hints: { score: number; line: number; content: string }[] = [];
  let start = 0;
  let line = 1;
  while (start < text.length) {
    const next = text.indexOf("\n", start);
    const raw = text.slice(start, next < 0 ? text.length : next);
    const trimmed = raw.trim();
    const score = trimmed.includes(first) ? 100 : tokens.reduce((sum, token) => sum + Number(trimmed.includes(token)), 0);
    if (score && (hints.length < 3 || score > hints[2].score)) {
      // JSON can use six bytes per code unit. Three 200-unit prefixes fit within 4 KiB.
      hints.push({ score, line, content: raw.replace(/\r$/, "").slice(0, 200) });
      hints.sort((a, b) => b.score - a.score || a.line - b.line);
      if (hints.length > 3) hints.pop();
    }
    if (next < 0) break;
    start = next + 1;
    line++;
  }
  return hints.length ? "\nSource lines:\n" +
    hints.map((hint) => `L${hint.line}: ${JSON.stringify(hint.content)}`).join("\n") : "";
}
