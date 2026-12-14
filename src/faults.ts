// Canonical typed fault contract shared across core I/O, edit/patch engines, grep, CLI, and MCP.
// Error classification always originates from typed codes at the source — never parsed from human-readable text.

export type FaultCode =
  // Expected operational / policy rejections (never recorded as internal bugs)
  | "INVALID_INPUT"
  | "UNMAPPABLE"
  | "UNKNOWN_ENCODING"
  | "AMBIGUOUS_ENCODING"
  | "MIXED_EOL"
  | "STALE_VERSION"
  | "STALE_PLAN"
  | "STALE_READ"
  | "CONFLICT"
  | "CANCELLED"
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "BINARY_FILE"
  | "UNSUPPORTED_FILE"
  | "LOCK_BUSY"
  | "WRITE_FAILED"
  // Reportable internal / invariant / compatibility faults
  | "WRITE_VERIFY_FAILED"
  | "ROLLBACK_FAILED"
  | "BYTE_INVARIANT_FAILED"
  | "MCP_PROTOCOL_ERROR"
  | "CLIENT_STARTUP_FAILED"
  | "TOOL_BYPASS_DETECTED"
  | "LOCK_INVARIANT_FAILED"
  | "GIT_INDEX_INVARIANT_FAILED"
  | "SEARCH_ENGINE_FAILED"
  | "INTERNAL";

export type FaultCategory =
  | "input"
  | "policy"
  | "conflict"
  | "io"
  | "engine"
  | "compatibility"
  | "critical";

export type FaultPhase =
  | "startup"
  | "detect"
  | "decode"
  | "validate"
  | "encode"
  | "commit"
  | "verify"
  | "rollback"
  | "transport"
  | "search"
  | "policy"
  | "unknown";

export type FaultOutcome =
  | "not_applied"
  | "rolled_back"
  | "applied_verified"
  | "uncertain"
  | "unknown";

export interface FaultMetadata {
  readonly code: FaultCode;
  readonly category: FaultCategory;
  readonly phase: FaultPhase;
  readonly outcome: FaultOutcome;
  readonly retryable: boolean;
  readonly actionHint: string;
  readonly applied?: boolean;
  readonly verified?: boolean;
  readonly committed?: boolean;
  readonly completedCount?: number;
  readonly batchId?: number;
  readonly encoding?: string;
  readonly eol?: string;
  readonly fileBytes?: number;
}

export const REPORTABLE_FAULT_CODES: ReadonlySet<FaultCode> = new Set([
  "WRITE_VERIFY_FAILED",
  "ROLLBACK_FAILED",
  "BYTE_INVARIANT_FAILED",
  "MCP_PROTOCOL_ERROR",
  "CLIENT_STARTUP_FAILED",
  "TOOL_BYPASS_DETECTED",
  "LOCK_INVARIANT_FAILED",
  "GIT_INDEX_INVARIANT_FAILED",
  "SEARCH_ENGINE_FAILED",
  "INTERNAL",
]);

export interface McpErrorEnvelope {
  readonly status: "failed";
  readonly error: {
    readonly code: FaultCode;
    readonly category: FaultCategory;
    readonly phase: FaultPhase;
    readonly retryable: boolean;
  };
  readonly applied: boolean;
  readonly verified: boolean;
  readonly committed: boolean;
  readonly outcome: FaultOutcome;
  readonly actionHint: string;
  readonly completedCount?: number;
  readonly batchId?: number;
}

export class CharsetFault extends Error {
  readonly fault: FaultMetadata;

  constructor(message: string, fault: FaultMetadata) {
    super(message);
    this.name = "CharsetFault";
    this.fault = Object.freeze({ ...fault });
  }

  get code(): FaultCode {
    return this.fault.code;
  }

  get outcome(): FaultOutcome {
    return this.fault.outcome;
  }

  get reportable(): boolean {
    return REPORTABLE_FAULT_CODES.has(this.fault.code);
  }

  toMcpEnvelope(): McpErrorEnvelope {
    return toMcpErrorEnvelope(this.fault);
  }
}

export function isCharsetFault(err: unknown): err is CharsetFault {
  return err instanceof CharsetFault;
}

export function toMcpErrorEnvelope(fault: FaultMetadata): McpErrorEnvelope {
  return {
    status: "failed",
    error: {
      code: fault.code,
      category: fault.category,
      phase: fault.phase,
      retryable: fault.retryable,
    },
    applied: fault.applied ?? false,
    verified: fault.verified ?? false,
    committed: fault.committed ?? false,
    outcome: fault.outcome,
    actionHint: fault.actionHint,
    ...(fault.completedCount !== undefined ? { completedCount: fault.completedCount } : {}),
    ...(fault.batchId !== undefined ? { batchId: fault.batchId } : {}),
  };
}
