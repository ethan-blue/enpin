// Hashline content-addressed line editing (pure, zero Pi SDK imports):
// Every line is tagged `<1-based-line>:<2-hex>|` derived from an FNV-1a hash of the line body (CR ignored).
// Edits reference anchors (`42:a3`) and fail loudly with current hashes if any anchor line shifted or changed.
import { detectLineEndingKindFromText } from "../encoding/line-endings";
import { EditError } from "./diagnostics";
import { assertNoMixedResult, assertUniformSource, assertValidText, normalizeReplacementEol, type EditRange, type PlannedText } from "./plan";

const HEX2: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/**
 * Deterministic, zero-allocation 2-hex-char content tag for `text[start..end)` (trailing \r\n or \n or \r ignored).
 * Uses FNV-1a 32-bit folded to 8 bits for uniform distribution across 256 buckets.
 * The hash state starts as an int32 constant and the high byte is folded in with a second multiply
 * instead of a data-dependent branch; this shape is about 2x faster under V8 for ASCII-dominant text.
 */
export function lineHashRange(text: string, start: number, end: number): string {
  if (end > start && text.charCodeAt(end - 1) === 10) end--;
  if (end > start && text.charCodeAt(end - 1) === 13) end--;
  let h = 0x811c9dc5 | 0;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    const hi = c >>> 8;
    h = Math.imul(h ^ (c & 0xff), 0x01000193);
    const h2 = Math.imul(h ^ hi, 0x01000193);
    h = hi === 0 ? h : h2;
  }
  h ^= h >>> 16;
  h ^= h >>> 8;
  return HEX2[h & 0xff];
}

/** Deterministic, zero-allocation 2-hex-char content tag for a single line (trailing \r\n or \n or \r ignored). */
export function lineHash(line: string): string {
  return lineHashRange(line, 0, line.length);
}

export interface LineSpan {
  readonly line: number;    // 1-based line number
  readonly start: number;   // inclusive char start of line body
  readonly bodyEnd: number; // exclusive char end of line body (before \r\n or \n)
  readonly fullEnd: number; // exclusive char end including EOL terminator
  readonly hasEol: boolean;
}

/**
 * Sparse line index with one checkpoint per 256 lines, bidirectional scanning from the nearest anchor
 * (cursor, preceding checkpoint, next checkpoint, or EOF), and an O(1) last-span cache.
 * Sequential forward, sequential reverse, repeated, and small lookahead lookups all run in O(1) scans per access;
 * arbitrary random access scans at most 128 newlines.
 */
export class SourceLines {
  readonly length: number;
  private readonly checkpoints: number[] = [];
  private cursorLine = 0;
  private cursorOffset = 0;
  private lastSpan: LineSpan | null = null;
  private scanOps = 0;
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
    let count = 0;
    for (let pos = 0; pos < source.length;) {
      if ((count & 255) === 0) this.checkpoints.push(pos);
      count++;
      const nl = source.indexOf("\n", pos);
      if (nl === -1) break;
      pos = nl + 1;
    }
    this.length = count;
  }

  /** Number of newline boundary scans performed by lookups since construction (diagnostic/test metric). */
  get scanCount(): number {
    return this.scanOps;
  }

  private nextEnd(lineIdx: number, lineStart: number): number {
    if (lineIdx + 1 >= this.length) return this.source.length;
    this.scanOps++;
    const nl = this.source.indexOf("\n", lineStart);
    return nl === -1 ? this.source.length : nl + 1;
  }

  private prevStart(nextLine: number, nextOffset: number): number {
    if (nextLine <= 1) return 0;
    this.scanOps++;
    const searchFrom =
      nextLine === this.length && this.source.charCodeAt(nextOffset - 1) !== 10
        ? nextOffset - 1
        : nextOffset - 2;
    return this.source.lastIndexOf("\n", searchFrom) + 1;
  }

  private start(index: number): number {
    if (index === 0) {
      this.cursorLine = 0;
      this.cursorOffset = 0;
      return 0;
    }
    if (index === this.length) return this.source.length;
    if ((index & 255) === 0) {
      const off = this.checkpoints[index >>> 8];
      this.cursorLine = index;
      this.cursorOffset = off;
      return off;
    }

    const block = index >>> 8;
    let bestLine = block * 256;
    let bestOff = this.checkpoints[block];
    let bestDist = index - bestLine;

    const hiLine = block + 1 < this.checkpoints.length ? (block + 1) * 256 : this.length;
    const hiOff = block + 1 < this.checkpoints.length ? this.checkpoints[block + 1] : this.source.length;
    const hiDist = hiLine - index;
    if (hiDist < bestDist) {
      bestLine = hiLine;
      bestOff = hiOff;
      bestDist = hiDist;
    }

    const curDist = Math.abs(index - this.cursorLine);
    if (curDist < bestDist) {
      bestLine = this.cursorLine;
      bestOff = this.cursorOffset;
    }

    while (bestLine < index) {
      bestOff = this.nextEnd(bestLine, bestOff);
      bestLine++;
    }
    while (bestLine > index) {
      bestOff = this.prevStart(bestLine, bestOff);
      bestLine--;
    }

    this.cursorLine = index;
    this.cursorOffset = bestOff;
    return bestOff;
  }

  at(index: number): LineSpan {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) throw new RangeError("Line index out of bounds.");
    if (this.lastSpan !== null && this.lastSpan.line === index + 1) {
      return this.lastSpan;
    }

    let start: number;
    let fullEnd: number;
    if (this.lastSpan !== null && this.lastSpan.line === index) {
      start = this.lastSpan.fullEnd;
      fullEnd = this.nextEnd(index, start);
      this.cursorLine = index;
      this.cursorOffset = start;
    } else if (this.lastSpan !== null && this.lastSpan.line === index + 2) {
      fullEnd = this.lastSpan.start;
      start = this.prevStart(index + 1, fullEnd);
      this.cursorLine = index;
      this.cursorOffset = start;
    } else {
      start = this.start(index);
      fullEnd = this.nextEnd(index, start);
    }

    const hasEol = fullEnd > start && this.source.charCodeAt(fullEnd - 1) === 10;
    let bodyEnd = hasEol ? fullEnd - 1 : fullEnd;
    if (hasEol && bodyEnd > start && this.source.charCodeAt(bodyEnd - 1) === 13) bodyEnd--;
    const span: LineSpan = { line: index + 1, start, bodyEnd, fullEnd, hasEol };
    this.lastSpan = span;
    return span;
  }

  body(index: number): string {
    const span = this.at(index);
    return this.source.slice(span.start, span.bodyEnd);
  }
}

export function indexLines(text: string): LineSpan[] {
  const lines = new SourceLines(text);
  return Array.from({ length: lines.length }, (_, i) => lines.at(i));
}

/** Annotate each line of `text` with `<line>:<hash>|` starting at `startLine` (1-based) in a single pass. */
export function formatHashlines(text: string, startLine = 1): string {
  if (!text) return text;
  // Strip leading UTF-8 BOM on line 1 so line-1 hashes match edit's loadSnapshot() (which preserves BOM separately).
  const len = text.length;
  let pos = startLine === 1 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (pos >= len) return "";
  const out: string[] = [];
  let line = startLine;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const bodyEnd = nl === -1 ? len : nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    out.push(`${line}:${lineHashRange(text, pos, bodyEnd)}|${text.slice(pos, bodyEnd)}`);
    line++;
    if (nl === -1) return out.join("\n");
    pos = nl + 1;
  }
  return out.join("\n") + "\n";
}

export interface HashlineAnchor {
  readonly line: number;
  readonly hash: string;
}

const ANCHOR_RE = /^L?(\d+)[:#]([0-9a-fA-F]{2})\|?$/;
const ECHOED_PREFIX_RE = /^(?:L?(\d+))[:#]([0-9a-fA-F]{2})\|/;
const ANY_ECHOED_PREFIX_RE = /(?:^|\n)L?\d+[:#][0-9a-fA-F]{2}\|/;

/**
 * Absorb accidentally echoed `<line>:<2-hex>|` read prefixes (OMP Context Echo Absorption) only when the
 * content is provably an echo: every non-empty line carries a prefix whose tag equals `lineHash` of the text
 * after it, or the real read-view tag of that source line inside the operation's line window, and the source
 * lines concerned do not already store read-view output. Timestamp-like data such as `12:30|lunch` fails both
 * tag checks and is kept verbatim.
 */
function stripEchoedHashPrefixes(
  content: string,
  window: (count: number) => readonly [number, number],
  guardedText: string,
  sourceHashAt: (line: number) => string | null,
): string {
  if (!content) return content;
  const parts = content.split("\n");
  const echoed: { line: number; hash: string; rest: string; matchesSource: boolean }[] = [];
  for (const line of parts) {
    if (line === "" || line === "\r") continue;
    const m = ECHOED_PREFIX_RE.exec(line);
    if (!m) return content;
    const lineNo = Number(m[1]);
    const hash = m[2].toLowerCase();
    echoed.push({ line: lineNo, hash, rest: line.slice(m[0].length), matchesSource: sourceHashAt(lineNo) === hash });
  }
  if (echoed.length === 0) return content;
  if (ANY_ECHOED_PREFIX_RE.test(guardedText)) return content;
  const [lo, hi] = window(echoed.length);
  const verified = echoed.every((e) => lineHash(e.rest) === e.hash || (e.matchesSource && e.line >= lo && e.line <= hi));
  if (!verified) return content;
  return parts.map((line) => (line === "" || line === "\r" ? line : line.replace(ECHOED_PREFIX_RE, ""))).join("\n");
}

export function parseHashlineAnchor(ref: unknown, label: string): HashlineAnchor {
  if (typeof ref !== "string") {
    throw new EditError("INVALID_INPUT", `${label} must be a "<line>:<2-hex>" anchor string (e.g. "42:a3").`);
  }
  const m = ANCHOR_RE.exec(ref.trim());
  if (!m) {
    throw new EditError("INVALID_INPUT", `${label} "${ref}" is not a valid "<line>:<2-hex>" anchor.`);
  }
  const line = Number(m[1]);
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new EditError("INVALID_INPUT", `${label} line number must be >= 1.`);
  }
  return { line, hash: m[2].toLowerCase() };
}

export type HashlineOp =
  | { readonly op: "replace"; readonly start: string; readonly end?: string; readonly content: string }
  | { readonly op: "delete"; readonly start: string; readonly end?: string }
  | { readonly op: "insert_after"; readonly anchor: string; readonly content: string }
  | { readonly op: "insert_before"; readonly anchor: string; readonly content: string };

interface ResolvedHashOp {
  readonly index: number;
  readonly slotStart: number;
  readonly slotEnd: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** Delete of an unterminated final line whose range was widened back over the preceding EOL. */
  readonly widened?: true;
}

/**
 * Plan content-addressed Hashline edits against one immutable source snapshot.
 * Every anchor is validated before applying any change; any mismatch reports all stale anchors with their
 * actual current `<line>:<hash>|<prefix>` lines (bounded within 4 KiB) so the caller can recover in one turn.
 */
export function planHashlineEdits(before: string, ops: readonly HashlineOp[]): PlannedText {
  const kind = assertUniformSource(before);
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new EditError("INVALID_INPUT", "hashlines must contain at least one operation.");
  }

  const lines = new SourceLines(before);
  const eol = kind === "CRLF" ? "\r\n" : "\n";
  const mismatches: string[] = [];
  const shownContextLines = new Set<number>();
  const sourceHashAt = (line: number): string | null => {
    if (line < 1 || line > lines.length) return null;
    const sp = lines.at(line - 1);
    return lineHashRange(before, sp.start, sp.bodyEnd);
  };

  const verifyAnchor = (anchor: HashlineAnchor, label: string): LineSpan | null => {
    if (anchor.line < 1 || anchor.line > lines.length) {
      mismatches.push(`${label} ${anchor.line}:${anchor.hash} -> out of range (${lines.length} lines)`);
      return null;
    }
    const span = lines.at(anchor.line - 1);
    const actual = lineHashRange(before, span.start, span.bodyEnd);
    if (actual !== anchor.hash) {
      // OMP-style contextual recovery: include +-2 surrounding lines (deduplicated across adjacent mismatches)
      // and detect if the expected hash shifted within +-25 lines.
      const ctxLines: string[] = [];
      const lo = Math.max(0, anchor.line - 3);
      const hi = Math.min(lines.length - 1, anchor.line + 1);
      for (let k = lo; k <= hi; k++) {
        const isTarget = k === anchor.line - 1;
        if (!isTarget && shownContextLines.has(k)) continue;
        shownContextLines.add(k);
        const sp = lines.at(k);
        ctxLines.push(`${isTarget ? ">" : " "}${k + 1}:${lineHashRange(before, sp.start, sp.bodyEnd)}|${before.slice(sp.start, Math.min(sp.bodyEnd, sp.start + 120))}`);
      }
      const movedHits: number[] = [];
      const searchLo = Math.max(0, anchor.line - 26);
      const searchHi = Math.min(lines.length - 1, anchor.line + 24);
      for (let k = searchLo; k <= searchHi; k++) {
        if (k === anchor.line - 1) continue;
        const sp = lines.at(k);
        if (lineHashRange(before, sp.start, sp.bodyEnd) === anchor.hash) movedHits.push(k);
      }
      let hint = "";
      if (movedHits.length === 1) {
        const idx = movedHits[0];
        const sp = lines.at(idx);
        hint = `\n  hint: hash ${anchor.hash} moved to ${idx + 1}:${anchor.hash}|${before.slice(sp.start, Math.min(sp.bodyEnd, sp.start + 120))}`;
      }
      mismatches.push(
        `${label} expected ${anchor.line}:${anchor.hash} (actual ${anchor.line}:${actual}):\n${ctxLines.join("\n")}${hint}`,
      );
      return null;
    }
    return span;
  };

  const parsedOps: {
    index: number;
    op: HashlineOp["op"];
    startAnchor: HashlineAnchor;
    endAnchor?: HashlineAnchor;
    content?: string;
  }[] = [];

  for (let i = 0; i < ops.length; i++) {
    const raw = ops[i];
    if (!raw || typeof raw !== "object") {
      throw new EditError("INVALID_INPUT", `hashlines[${i}] must be an operation object.`);
    }
    if (raw.op === "replace" || raw.op === "delete") {
      const startAnchor = parseHashlineAnchor(raw.start, `hashlines[${i}].start`);
      const endAnchor = raw.end !== undefined ? parseHashlineAnchor(raw.end, `hashlines[${i}].end`) : startAnchor;
      if (endAnchor.line < startAnchor.line) {
        throw new EditError("INVALID_INPUT", `hashlines[${i}] end line (${endAnchor.line}) precedes start line (${startAnchor.line}).`);
      }
      if (raw.op === "replace") {
        assertValidText(raw.content, `hashlines[${i}].content`);
        parsedOps.push({ index: i, op: "replace", startAnchor, endAnchor, content: raw.content });
      } else {
        parsedOps.push({ index: i, op: "delete", startAnchor, endAnchor });
      }
    } else if (raw.op === "insert_after" || raw.op === "insert_before") {
      const startAnchor = parseHashlineAnchor(raw.anchor, `hashlines[${i}].anchor`);
      assertValidText(raw.content, `hashlines[${i}].content`);
      parsedOps.push({ index: i, op: raw.op, startAnchor, content: raw.content });
    } else {
      throw new EditError("INVALID_INPUT", `hashlines[${i}].op must be "replace", "delete", "insert_after", or "insert_before".`);
    }
  }

  const resolved: ResolvedHashOp[] = [];
  for (const item of parsedOps) {
    const startSpan = verifyAnchor(item.startAnchor, `hashlines[${item.index}]`);
    const endSpan =
      item.endAnchor && item.endAnchor !== item.startAnchor
        ? verifyAnchor(item.endAnchor, `hashlines[${item.index}].end`)
        : startSpan;
    if (!startSpan || !endSpan) continue;

    if (item.op === "replace") {
      const cleanContent = stripEchoedHashPrefixes(
        item.content!,
        () => [startSpan.line, endSpan.line],
        before.slice(startSpan.start, endSpan.bodyEnd),
        sourceHashAt,
      );
      const text = normalizeReplacementEol(cleanContent, kind);
      resolved.push({
        index: item.index,
        slotStart: startSpan.line * 2,
        slotEnd: endSpan.line * 2,
        start: startSpan.start,
        end: endSpan.bodyEnd,
        text,
      });
    } else if (item.op === "delete") {
      // Deleting the final line of a file without trailing EOL also removes the preceding line's EOL so no
      // stray trailing newline is synthesized.
      const widened = !endSpan.hasEol && startSpan.line > 1;
      const deleteFrom = widened ? lines.at(startSpan.line - 2).bodyEnd : startSpan.start;
      const deleteTo = endSpan.fullEnd;
      resolved.push({
        index: item.index,
        slotStart: startSpan.line * 2,
        slotEnd: endSpan.line * 2,
        start: deleteFrom,
        end: deleteTo,
        text: "",
        ...(widened ? { widened: true as const } : {}),
      });
    } else if (item.op === "insert_after") {
      const cleanContent = stripEchoedHashPrefixes(
        item.content!,
        (count) => [startSpan.line - count, startSpan.line + count],
        before.slice(startSpan.start, startSpan.bodyEnd),
        sourceHashAt,
      );
      const body = normalizeReplacementEol(cleanContent, kind);
      const opEol = kind === "NONE" && detectLineEndingKindFromText(body) === "CRLF" ? "\r\n" : eol;
      const pos = startSpan.hasEol ? startSpan.fullEnd : startSpan.bodyEnd;
      const text = startSpan.hasEol ? body + opEol : opEol + body;
      resolved.push({
        index: item.index,
        slotStart: startSpan.line * 2 + 1,
        slotEnd: startSpan.line * 2 + 1,
        start: pos,
        end: pos,
        text,
      });
    } else {
      const cleanContent = stripEchoedHashPrefixes(
        item.content!,
        (count) => [startSpan.line - count, startSpan.line + count],
        before.slice(startSpan.start, startSpan.bodyEnd),
        sourceHashAt,
      );
      const body = normalizeReplacementEol(cleanContent, kind);
      const opEol = kind === "NONE" && detectLineEndingKindFromText(body) === "CRLF" ? "\r\n" : eol;
      resolved.push({
        index: item.index,
        slotStart: startSpan.line * 2 - 1,
        slotEnd: startSpan.line * 2 - 1,
        start: startSpan.start,
        end: startSpan.start,
        text: body + opEol,
      });
    }
  }

  if (mismatches.length > 0) {
    const MAX_ERROR_BYTES = 4096;
    const prefixBytes = Buffer.byteLength("[HASH_MISMATCH; not_applied] ", "utf8");
    const header = "Hashline anchor verification failed; no changes applied. Current lines:\n";
    const maxBodyBytes = MAX_ERROR_BYTES - prefixBytes - Buffer.byteLength(header, "utf8");
    const truncateUtf8 = (str: string, maxBytes: number): string => {
      if (maxBytes <= 0) return "";
      if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
      let bytes = 0;
      let end = 0;
      for (const ch of str) {
        const chBytes = Buffer.byteLength(ch, "utf8");
        if (bytes + chBytes > maxBytes) break;
        bytes += chBytes;
        end += ch.length;
      }
      return str.slice(0, end);
    };

    const fullBytes = mismatches.reduce(
      (sum, m, idx) => sum + (idx > 0 ? 1 : 0) + Buffer.byteLength(m, "utf8"),
      0,
    );
    let body: string;
    if (fullBytes <= maxBodyBytes) {
      body = mismatches.join("\n");
    } else if (mismatches.length === 1) {
      body = truncateUtf8(mismatches[0], maxBodyBytes - 4) + "\n...";
    } else {
      // Reserve worst-case suffix length so the final error message never exceeds 4 KiB UTF-8 bytes.
      const reserveBytes = Buffer.byteLength(`\n... (+${mismatches.length} more stale anchors)`, "utf8");
      const summaryBudget = Math.max(0, maxBodyBytes - reserveBytes);
      let summary = "";
      let summaryBytes = 0;
      let shown = 0;
      for (const m of mismatches) {
        const sep = summary ? "\n" : "";
        const sepBytes = sep.length;
        const mBytes = Buffer.byteLength(m, "utf8");
        if (summaryBytes + sepBytes + mBytes > summaryBudget) break;
        summary += sep + m;
        summaryBytes += sepBytes + mBytes;
        shown++;
      }
      if (shown === 0) {
        summary = truncateUtf8(mismatches[0], summaryBudget);
        shown = 1;
      }
      const remaining = mismatches.length - shown;
      const more = remaining > 0 ? `\n... (+${remaining} more stale anchors)` : "";
      body = summary + more;
    }
    throw new EditError("HASH_MISMATCH", `${header}${body}`);
  }

  // A widened delete of the unterminated final line k swallows the EOL of line k-1, so a zero-width insert at
  // that boundary (insert_after(k-1) or insert_before(k)) lands inside the widened range. Re-anchor it to the
  // widened start and swap `body + eol` for `eol + body`: it becomes the new unterminated final line instead of
  // falsely overlapping the delete.
  for (let i = 0; i < resolved.length; i++) {
    const del = resolved[i];
    if (!del.widened) continue;
    for (let j = 0; j < resolved.length; j++) {
      const ins = resolved[j];
      if (ins === del || ins.slotStart !== del.slotStart - 1 || ins.start <= del.start || ins.start > del.end) continue;
      resolved[j] = { ...ins, start: del.start, end: del.start, text: eol + ins.text.slice(0, -eol.length) };
    }
  }

  // Sort by slot position so overlap detection and assembly are completely order-independent.
  resolved.sort((a, b) => a.slotStart - b.slotStart || a.slotEnd - b.slotEnd || a.index - b.index);
  for (let i = 1; i < resolved.length; i++) {
    const prev = resolved[i - 1];
    const cur = resolved[i];
    const slotOverlap = prev.slotEnd >= cur.slotStart;
    const charOverlap = prev.end > cur.start || (prev.start === prev.end && cur.start === cur.end && prev.start === cur.start);
    if (slotOverlap || charOverlap) {
      throw new EditError(
        "OVERLAPPING_EDITS",
        `hashlines[${prev.index}] and hashlines[${cur.index}] overlap or target the same anchor point.`,
      );
    }
  }

  const parts: string[] = [];
  let pos = 0;
  const ranges: EditRange[] = [];
  for (const r of resolved) {
    parts.push(before.slice(pos, r.start), r.text);
    ranges.push({ index: r.index, start: r.start, end: r.end, text: r.text });
    pos = r.end;
  }
  parts.push(before.slice(pos));
  const after = parts.join("");
  assertNoMixedResult(after, kind);
  return { before, after, ranges, changed: after !== before };
}

function countLf(text: string, from: number, to: number): number {
  let n = 0;
  for (let p = text.indexOf("\n", from); p !== -1 && p < to; p = text.indexOf("\n", p + 1)) n++;
  return n;
}

/**
 * Format compact post-edit `<newLine>:<newHash>|` anchors for modified/inserted spans in `plan.after`,
 * plus net line delta, so the model can chain subsequent Hashline edits without re-reading the file.
 * Runs in O(last edited offset) with zero full-file line array allocation.
 */
export function formatUpdatedHashlines(plan: PlannedText, maxLines = 20, maxChars = 1200): { lines: string[]; lineDelta: number; omitted: number } {
  if (!plan.changed || plan.ranges.length === 0) return { lines: [], lineDelta: 0, omitted: 0 };
  const after = plan.after;
  const out: string[] = [];
  let chars = 0;
  let omitted = 0;
  let charDelta = 0;
  let lineDelta = 0;
  let scanPos = 0;
  let scanLine = 1;
  const emitted = new Set<number>();

  const advanceTo = (offset: number) => {
    while (scanPos < offset) {
      const nl = after.indexOf("\n", scanPos);
      if (nl === -1 || nl >= offset) break;
      scanPos = nl + 1;
      scanLine++;
    }
  };

  for (const r of plan.ranges) {
    const newStart = r.start + charDelta;
    const newEnd = newStart + r.text.length;
    const oldNls = countLf(plan.before, r.start, r.end);
    const newNls = countLf(r.text, 0, r.text.length);
    lineDelta += newNls - oldNls;
    charDelta += r.text.length - (r.end - r.start);

    if (r.text.length === 0) {
      // Pure line deletion removes the line completely; only replacing a line body with "" keeps an empty line to anchor.
      if (oldNls > 0 || (r.start === 0 && r.end === plan.before.length)) continue;
      advanceTo(newStart);
      if (!emitted.has(scanLine) && scanLine >= 1) {
        emitted.add(scanLine);
        const tag = `${scanLine}:${lineHash("")}|`;
        if (out.length < maxLines && chars + tag.length + 1 <= maxChars) {
          out.push(tag);
          chars += tag.length + 1;
        } else {
          omitted++;
        }
      }
      continue;
    }

    advanceTo(newStart);
    let ls = scanPos;
    let ln = scanLine;
    // When inserting after a last line that lacked a trailing EOL, newStart sits at the preceding line's bodyEnd
    // (scanPos < newStart) and r.text begins with the separator EOL; advance past that untouched line first.
    if (ls < newStart && (r.text.charCodeAt(0) === 10 || (r.text.charCodeAt(0) === 13 && r.text.charCodeAt(1) === 10))) {
      const firstNl = after.indexOf("\n", ls);
      if (firstNl !== -1 && firstNl < newEnd) {
        ls = firstNl + 1;
        ln++;
      }
    }
    while (ls < newEnd && ls < after.length) {
      const nl = after.indexOf("\n", ls);
      const fullEnd = nl === -1 ? after.length : nl + 1;
      const bodyEnd = nl === -1 ? after.length : nl > ls && after.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (!emitted.has(ln)) {
        emitted.add(ln);
        const body = after.slice(ls, bodyEnd);
        const tag = `${ln}:${lineHash(body)}|${body.slice(0, 100)}`;
        if (out.length < maxLines && chars + tag.length + 1 <= maxChars) {
          out.push(tag);
          chars += tag.length + 1;
        } else {
          omitted++;
        }
      }
      if (nl === -1) break;
      ls = fullEnd;
      ln++;
    }
    scanPos = ls;
    scanLine = ln;
  }
  return { lines: out, lineDelta, omitted };
}
