import * as path from "node:path";
import { Type } from "typebox";
import * as piHost from "@earendil-works/pi-coding-agent";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createBashToolDefinition,
  createLocalBashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  makeReadOperations,
  makeWriteOperations,
  createReadScope,
  clearReadBaselines,
  type ReadFileMeta,
  type WriteOutcome,
} from "./operations";
import { createEncodingGrepDefinition } from "./grep";
import { createCharsetEditDefinition, resolveEditPath, resolveReadPathCompat } from "./edit/tool";
import { createApplyPatchDefinition } from "./edit/apply-patch";
import { formatHashlines } from "./edit/hashline";
import { buildFileOutline, extractSymbolView, formatLineRanges, type LineRange } from "./read-view";
import { NativeCharsetClient } from "./native-client";
import { NapiCoreSession } from "./native-napi";
import { normalizePathKey } from "./path-key";
import { clearConfigCache, findNearestConfig, getRuntimeDefaults, resolveLocale, shellRuleFor, CONFIG_FILENAME } from "./config";
import { clearClassifyCache, containsNul } from "./encoding/classify";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { readPiShellSettings } from "./pi-settings";
import { makeTranscodingShellOperations, _resetOsEncodingCache } from "./shell";
import { evaluateShellGuard } from "./shell-guard";
import { piSystemNoteFor } from "./sysnote";
import { clearEncodingNotes, drainEncodingNotes, drainShellNotes, pushEncodingNote, notesToSuffix } from "./notify";
import { runCharsetInit, runCharsetScan, tokenizeCommandArgs, PRESET_TEMPLATES } from "./scaffold";
import {
  autoFixMixedLineEndings,
  convertFileEncoding,
  explainFileEncoding,
  normalizeFileLineEndings,
  runQuickCharsetCheck,
} from "./maintenance";
import { journalEntries, undoWrite, UNDO_USAGE } from "./journal";
import { PLUGIN_VERSION } from "./version";

// Pi 0.84 has the Bash API but does not export a separate PowerShell tool.
const powerShellHost = piHost as typeof piHost & {
  createPowerShellToolDefinition?: typeof createBashToolDefinition;
  createLocalPowerShellOperations?: typeof createLocalBashOperations;
};

type AnyText = { type: "text"; text: string };
type AnyContentPart = AnyText | { type: "image"; data: string; mimeType: string };

/** Mirror Pi's native `toReadOutput` / `readOutputSchema` (`string | { type: "image", data, mimeType, note }`). */
function toReadStructuredContent(
  content: readonly AnyContentPart[],
): string | { type: "image"; data: string; mimeType: string; note: string } {
  const texts: string[] = [];
  let image: { data: string; mimeType: string } | undefined;
  for (const part of content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image" && !image) image = { data: part.data, mimeType: part.mimeType };
  }
  const joined = texts.join("\n");
  return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: joined } : joined;
}

function aliasFilePath(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return raw as undefined;
  const copy = { ...(raw as Record<string, unknown>) };
  if ("file_path" in copy && copy.path === undefined) copy.path = copy.file_path;
  return copy;
}

function normalizeReadArgs(raw: unknown): Record<string, unknown> | undefined {
  const copy = aliasFilePath(raw);
  if (copy && typeof copy.ranges === "string") {
    try {
      const parsed = JSON.parse(copy.ranges);
      if (Array.isArray(parsed)) copy.ranges = parsed;
    } catch { /* Preserve invalid string so normalizeLineRanges reports a clear error. */ }
  }
  return copy;
}

function formatCharsetBadge(meta: ReadFileMeta | undefined): string | undefined {
  if (!meta || (meta.encoding === "UTF-8" && !meta.bom && (meta.lineEnding === "LF" || meta.lineEnding === "NONE"))) return undefined;
  const enc = meta.encoding + (meta.bom ? " BOM" : "");
  return meta.lineEnding === "NONE" ? enc : `${enc} · ${meta.lineEnding}`;
}

export default function (pi: ExtensionAPI) {
  const registerCommand: ExtensionAPI["registerCommand"] = (name, options) => {
    pi.registerCommand(name, options);
  };
  const cwd = process.cwd();

  const scope = createReadScope();
  const napiCore = new NapiCoreSession(cwd);
  const nativeClient = new NativeCharsetClient(cwd);
  const read = createReadToolDefinition(cwd);
  const readParams = Type.Object({
    path: Type.String(),
    offset: Type.Optional(Type.Number({ description: "1-based start line" })),
    limit: Type.Optional(Type.Number({ description: "Max lines" })),
    ranges: Type.Optional(
      Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), {
        description: "[[start,end],...] 1-based line slices",
      }),
    ),
    outline: Type.Optional(Type.Boolean({ description: "Symbols with <line>:<2-hex>| anchors" })),
    symbol: Type.Optional(Type.String({ description: "Extract exact symbol/function range + #if guards" })),
    hashlines: Type.Optional(Type.Boolean({ description: "Add <line>:<2-hex>| anchors" })),
  });
  pi.registerTool({
    ...read,
    label: "read (enpin)",
    description:
      "[enpin] Read a text or image file (encoding-aware). Use outline=true or ranges=[[a,b],...] on large files; hashlines=true for edit anchors.",
    promptSnippet: "Read files via enpin (outline, ranges, hashlines, multi-encoding)",
    promptGuidelines: undefined,
    parameters: readParams as unknown as typeof read.parameters,
    prepareArguments: normalizeReadArgs as unknown as typeof read.prepareArguments,
    async execute(...args: Parameters<typeof read.execute>) {
      const epoch = scope.epoch;
      const rawInput = normalizeReadArgs(args[1]) as {
        path?: string;
        offset?: number;
        limit?: number;
        ranges?: LineRange[];
        outline?: boolean;
        symbol?: string;
        hashlines?: boolean;
      } | undefined;
      const baseCwd = args[4]?.cwd || cwd;
      const symbol = typeof rawInput?.symbol === "string" ? rawInput.symbol.trim() : "";

      // Direct in-process Rust N-API fast path for plain text reads: single OS file open,
      // in-Rust Pi-exact 2000-line/50KiB truncation (no multi-MiB FFI/JSON/Buffer copies),
      // and zero extra fs.access/detectImageMimeType opens. Images, binary, non-integer
      // ranges, and missing files fall through to Pi's read tool definition untouched.
      const isSimpleRange =
        (rawInput?.offset === undefined || (Number.isInteger(rawInput.offset) && rawInput.offset >= 0)) &&
        (rawInput?.limit === undefined || (Number.isInteger(rawInput.limit) && rawInput.limit >= 0));
      if (
        typeof rawInput?.path === "string" &&
        !symbol &&
        rawInput.outline !== true &&
        rawInput.ranges === undefined &&
        isSimpleRange &&
        napiCore.isAvailable()
      ) {
        if (args[2]?.aborted) throw new Error("Operation aborted");
        let fastPath: string | null = null;
        try {
          fastPath = resolveEditPath(rawInput.path, baseCwd);
        } catch {
          fastPath = null;
        }
        if (fastPath) {
          let napiRes: Awaited<ReturnType<NapiCoreSession["readPiFormatted"]>> = null;
          let fallbackToPi = false;
          const tryFastRead = (targetPath: string) =>
            napiCore.readPiFormatted(
              {
                absPath: targetPath,
                displayPath: rawInput.path,
                offset: rawInput.offset,
                limit: rawInput.limit,
                hashlines: rawInput.hashlines ?? (getRuntimeDefaults()?.hashlines ? true : undefined),
              },
              args[2],
            );
          const isFallbackableReadErr = (m: string) =>
            m.includes("[BINARY_FILE;") ||
            m.includes("[UNSUPPORTED_FILE;") ||
            m.includes("[UNKNOWN_ENCODING;") ||
            m.includes("[AMBIGUOUS_ENCODING;");
          try {
            napiRes = await tryFastRead(fastPath);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (isFallbackableReadErr(msg)) {
              fallbackToPi = true;
            } else if (msg.includes("[NOT_FOUND;")) {
              const compat = await resolveReadPathCompat(rawInput.path, baseCwd);
              if (compat !== fastPath) {
                try {
                  napiRes = await tryFastRead(compat);
                } catch (err2) {
                  const msg2 = err2 instanceof Error ? err2.message : String(err2);
                  if (isFallbackableReadErr(msg2) || msg2.includes("[NOT_FOUND;")) {
                    fallbackToPi = true;
                  } else {
                    throw err2;
                  }
                }
              } else {
                fallbackToPi = true;
              }
            } else {
              throw err;
            }
          }
          if (!fallbackToPi && napiRes) {
            if (!args[2]?.aborted && scope.epoch === epoch && napiRes.version) {
              scope.baselines.set(napiRes.key, napiRes.version);
            }
            const meta: ReadFileMeta = {
              encoding: napiRes.encoding,
              lineEnding: napiRes.eol as ReadFileMeta["lineEnding"],
              bom: napiRes.bom,
              kind:
                napiRes.encoding === "UTF-8"
                  ? napiRes.bom
                    ? "utf8-bom"
                    : "utf8"
                  : napiRes.encoding === "UTF-16BE"
                    ? "utf16be"
                    : napiRes.encoding === "UTF-16LE"
                      ? "utf16le"
                      : "cjk",
              transcoded: napiRes.transcoded,
              bytesOnDisk: napiRes.bytesOnDisk,
            };
            const mixedNote = meta.lineEnding === "MIXED"
              ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via /enpin-normalize-eol]"
              : "";
            const content: AnyContentPart[] = mixedNote
              ? [{ type: "text", text: napiRes.text }, { type: "text", text: mixedNote }]
              : [{ type: "text", text: napiRes.text }];
            const badge = formatCharsetBadge(meta);
            let details: Record<string, unknown> | undefined;
            if (napiRes.truncation || badge) {
              details = {};
              if (napiRes.truncation) details.truncation = napiRes.truncation;
              if (badge) {
                details.charset = { encoding: meta.encoding, lineEnding: meta.lineEnding, bom: meta.bom, badge };
              }
            }
            return {
              content,
              details: details as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
              structuredContent: toReadStructuredContent(content),
            };
          }
        }
      }

      let observed: { key: string; version: string } | undefined;
      let fileMeta: ReadFileMeta | undefined;
      const notes: string[] = [];
      const readOps = makeReadOperations(
        (key, version) => { observed = { key, version }; },
        (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
        (meta) => { fileMeta = meta; },
      );
      const absPath = typeof rawInput?.path === "string" ? await resolveReadPathCompat(rawInput.path, baseCwd) : null;
      const cfgHashlines = rawInput?.hashlines !== undefined
        ? rawInput.hashlines
        : (await findNearestConfig(absPath ? path.dirname(absPath) : baseCwd))?.config.hashlines === true;
      // Specialized text views use the in-process Rust N-API core first (zero child-process IPC),
      // falling back to the persistent Rust stdio client and then TypeScript.
      if (absPath && (symbol || rawInput?.outline === true || rawInput?.ranges !== undefined)) {
        if (args[2]?.aborted) throw new Error("Operation aborted");
        if (napiCore.isAvailable()) {
          let napiView: Awaited<ReturnType<NapiCoreSession["read"]>> = null;
          try {
            napiView = await napiCore.read(
              {
                absPath,
                hashlines: cfgHashlines,
                ...(symbol
                  ? { symbol }
                  : rawInput?.outline === true
                    ? { outline: true, offset: rawInput.offset, limit: rawInput.limit }
                    : { ranges: rawInput?.ranges }),
              },
              args[2],
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes("[BINARY_FILE;") && !msg.includes("[UNKNOWN_ENCODING;")) {
              throw err;
            }
          }
          if (napiView) {
            if (!args[2]?.aborted && scope.epoch === epoch && napiView.version) {
              scope.baselines.set(napiView.key, napiView.version);
            }
            const content = [{ type: "text" as const, text: napiView.text }];
            const meta: ReadFileMeta = {
              encoding: napiView.encoding,
              lineEnding: napiView.eol as ReadFileMeta["lineEnding"],
              bom: napiView.bom,
              kind: napiView.encoding === "UTF-8" ? (napiView.bom ? "utf8-bom" : "utf8") : napiView.encoding === "UTF-16BE" ? "utf16be" : napiView.encoding === "UTF-16LE" ? "utf16le" : "cjk",
              transcoded: napiView.transcoded,
              bytesOnDisk: napiView.bytesOnDisk,
            };
            const badge = formatCharsetBadge(meta);
            const charsetDetail = badge ? { charset: { encoding: meta.encoding, lineEnding: meta.lineEnding, bom: meta.bom, badge } } : undefined;
            return {
              content,
              details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
              structuredContent: toReadStructuredContent(content),
            };
          }
        }
        const nativeRes = await nativeClient.callTool(
          "enpin_read",
          {
            cwd: baseCwd,
            path: absPath,
            hashlines: cfgHashlines,
            ...(symbol ? { symbol } : rawInput?.outline === true
              ? { outline: true, offset: rawInput.offset, limit: rawInput.limit }
              : { ranges: rawInput?.ranges }),
          },
          args[2],
        );
        if (nativeRes?.isError && !["BINARY_FILE", "UNKNOWN_ENCODING"].includes(String(nativeRes.structuredContent?.code))) {
          throw new Error(nativeRes.text || "Native Enpin MCP read view failed");
        }
        if (nativeRes && !nativeRes.isError) {
          const ver = typeof nativeRes.structuredContent?.version === "string" ? nativeRes.structuredContent.version : null;
          const canonicalPath = typeof nativeRes.structuredContent?.path === "string" ? nativeRes.structuredContent.path : absPath;
          if (!args[2]?.aborted && scope.epoch === epoch && ver) {
            scope.baselines.set(normalizePathKey(canonicalPath), ver);
          }
          const content = [{ type: "text" as const, text: nativeRes.text }];
          const enc = typeof nativeRes.structuredContent?.encoding === "string" ? nativeRes.structuredContent.encoding : undefined;
          const eol = typeof nativeRes.structuredContent?.eol === "string" ? nativeRes.structuredContent.eol : undefined;
          const bom = nativeRes.structuredContent?.bom === true;
          const bytesOnDisk = typeof nativeRes.structuredContent?.bytesOnDisk === "number" ? nativeRes.structuredContent.bytesOnDisk : 0;
          const meta: ReadFileMeta | undefined = enc && eol
            ? {
                encoding: enc,
                lineEnding: eol as ReadFileMeta["lineEnding"],
                bom,
                kind: enc === "UTF-8" ? (bom ? "utf8-bom" : "utf8") : enc === "UTF-16BE" ? "utf16be" : enc === "UTF-16LE" ? "utf16le" : "cjk",
                transcoded: enc !== "UTF-8",
                bytesOnDisk,
              }
            : undefined;
          const badge = formatCharsetBadge(meta);
          const charsetDetail = badge && meta ? { charset: { encoding: meta.encoding, lineEnding: meta.lineEnding, bom: meta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

      if (absPath && symbol) {
        const buf = await readOps.readFile(absPath);
        if (args[2]?.aborted) throw new Error("Operation aborted");
        if (!detectSupportedImageMimeType(buf) && !containsNul(buf)) {
          if (!args[2]?.aborted && scope.epoch === epoch && observed) {
            scope.baselines.set(observed.key, observed.version);
          }
          const decoded = buf.toString("utf-8");
          const badge = formatCharsetBadge(fileMeta);
          const view = extractSymbolView(decoded, absPath, symbol, {
            hashlines: cfgHashlines,
            encodingLabel: badge,
          });
          const suffix = notesToSuffix(notes);
          const text = suffix ? view.text + suffix : view.text;
          const content = [{ type: "text" as const, text }];
          const charsetDetail = badge && fileMeta ? { charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

      // Token-efficient views (`outline` or multi-range `ranges`) run in one encoding-safe pass without Pi's full-slice overhead.
      if (absPath && (rawInput?.outline === true || rawInput?.ranges !== undefined)) {
        if (args[2]?.aborted) throw new Error("Operation aborted");
        const buf = await readOps.readFile(absPath);
        if (args[2]?.aborted) throw new Error("Operation aborted");
        if (!detectSupportedImageMimeType(buf) && !containsNul(buf)) {
          if (!args[2]?.aborted && scope.epoch === epoch && observed) {
            scope.baselines.set(observed.key, observed.version);
          }
          const decoded = buf.toString("utf-8");
          const badge = formatCharsetBadge(fileMeta);
          const view = rawInput.outline === true
            ? buildFileOutline(decoded, absPath, {
                offset: rawInput.offset,
                limit: rawInput.limit,
                encodingLabel: badge,
              })
            : formatLineRanges(decoded, rawInput.ranges!, cfgHashlines);
          const suffix = notesToSuffix(notes);
          const text = suffix ? view.text + suffix : view.text;
          const content = [{ type: "text" as const, text }];
          const charsetDetail = badge && fileMeta ? { charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

      // Plain text reads warm the in-process Rust N-API cache + NTFS USN snapshot so subsequent
      // edits validate against live kernel USN in ~55us, while delegating final truncation/image
      // formatting to Pi's read tool definition.
      const effectiveReadOps = absPath && napiCore.isAvailable()
        ? {
            ...readOps,
            async readFile(targetPath: string): Promise<Buffer> {
              try {
                const res = await napiCore.read({ absPath: targetPath, fullText: true }, args[2]);
                if (res) {
                  observed = { key: res.key, version: res.version };
                  fileMeta = {
                    encoding: res.encoding,
                    lineEnding: res.eol as ReadFileMeta["lineEnding"],
                    bom: res.bom,
                    kind: res.encoding === "UTF-8" ? (res.bom ? "utf8-bom" : "utf8") : res.encoding === "UTF-16BE" ? "utf16be" : res.encoding === "UTF-16LE" ? "utf16le" : "cjk",
                    transcoded: res.transcoded,
                    bytesOnDisk: res.bytesOnDisk,
                  };
                  return Buffer.from(res.text, "utf8");
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (
                  !msg.includes("[BINARY_FILE;") &&
                  !msg.includes("[UNSUPPORTED_FILE;") &&
                  !msg.includes("[UNKNOWN_ENCODING;") &&
                  !msg.includes("[AMBIGUOUS_ENCODING;")
                ) {
                  throw err;
                }
              }
              return readOps.readFile(targetPath);
            },
          }
        : readOps;

      const call = createReadToolDefinition(baseCwd, { operations: effectiveReadOps });
      const callArgs = (rawInput !== undefined ? [args[0], rawInput, args[2], args[3], args[4]] : args) as Parameters<typeof read.execute>;
      const result = await call.execute(...callArgs);
      if (!args[2]?.aborted && scope.epoch === epoch && observed && result.content.some((part) => part.type === "text")) {
        scope.baselines.set(observed.key, observed.version);
      }
      let content = result.content;
      const firstLineExceeded = (result.details as { truncation?: { firstLineExceedsLimit?: boolean } } | undefined)?.truncation?.firstLineExceedsLimit === true;
      if (cfgHashlines && !firstLineExceeded && content.length > 0 && content[0].type === "text") {
        const startLine = rawInput?.offset && rawInput.offset >= 1 ? Math.floor(rawInput.offset) : 1;
        const rawText = content[0].text;
        // Preserve Pi's trailing read footers ("\n\n[Showing lines ...]" or "\n\n[N more lines in file. ...]")
        // verbatim without hash-tagging them.
        const footerMatch = /\n\n\[(?:Showing lines |\d+ more lines in file\.|Line \d+ exceeds |Output truncated)[^\n]*\]$/.exec(rawText);
        const annotated = footerMatch
          ? formatHashlines(rawText.slice(0, footerMatch.index), startLine) + rawText.slice(footerMatch.index)
          : formatHashlines(rawText, startLine);
        content = [{ ...content[0], text: annotated }, ...content.slice(1)];
      }
      const suffix = notesToSuffix(notes);
      const mixedNote = fileMeta?.lineEnding === "MIXED"
        ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via /enpin-normalize-eol]"
        : "";
      const finalSuffix = suffix + mixedNote;
      const finalContent = finalSuffix ? [...content, { type: "text" as const, text: finalSuffix }] : content;
      const badge = formatCharsetBadge(fileMeta);
      const details = badge && fileMeta
        ? { ...(result.details ?? {}), charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } }
        : result.details;
      return {
        ...result,
        content: finalContent,
        details: details as typeof result.details,
        structuredContent: toReadStructuredContent(finalContent as AnyContentPart[]),
      };
    },
    renderResult(result, options, theme, context) {
      const comp = read.renderResult ? read.renderResult(result, options, theme, context) : undefined;
      const badge = (result.details as { charset?: { badge?: string } } | undefined)?.charset?.badge;
      const textComp = comp as unknown as { text?: string; setText?: (t: string) => void } | undefined;
      if (badge && textComp && typeof textComp.setText === "function" && typeof textComp.text === "string") {
        if (!textComp.text.includes(`[${badge}]`)) {
          textComp.setText(`${theme.fg("dim", `[${badge}]`)}${textComp.text}`);
        }
      }
      return comp!;
    },
  });
  const writeDef = createWriteToolDefinition(cwd, { operations: makeWriteOperations(undefined, scope) });
  const writeParams = Type.Object({
    path: Type.String(),
    content: Type.String(),
  });
  pi.registerTool({
    ...writeDef,
    label: "write (enpin)",
    description: "[enpin] Write a file (creates parent dirs; preserves encoding/BOM/EOL).",
    promptSnippet: "Write a file via enpin (encoding-safe)",
    promptGuidelines: undefined,
    parameters: writeParams as unknown as typeof writeDef.parameters,
    prepareArguments: aliasFilePath as unknown as typeof writeDef.prepareArguments,
    async execute(...args: Parameters<typeof writeDef.execute>) {
      const normalized = aliasFilePath(args[1]);
      const baseCwd = args[4]?.cwd || cwd;
      const signal = args[2];
      const epoch = scope.epoch;
      let outcome: WriteOutcome | undefined;
      const invocationOps = makeWriteOperations(undefined, scope, {
        signal,
        epoch,
        onOutcome: (o) => { outcome = o; },
      });
      const call = createWriteToolDefinition(baseCwd, { operations: invocationOps });
      const callArgs = (normalized !== undefined ? [args[0], normalized, args[2], args[3], args[4]] : args) as Parameters<typeof writeDef.execute>;
      const result = await call.execute(...callArgs);
      if (outcome?.changed && typeof normalized?.path === "string") {
        try {
          napiCore.invalidatePath(resolveEditPath(normalized.path, baseCwd));
        } catch { /* non-fatal */ }
      }
      if (!outcome) return result;
      const details = { ...(result.details && typeof result.details === "object" ? result.details : {}), charset: outcome };
      if (!outcome.applied && !outcome.changed) {
        const displayPath = typeof normalized?.path === "string" ? normalized.path : "";
        const text = `No changes made to ${displayPath || "file"} (${outcome.bytesOnDisk}B, ${outcome.encoding}, ${outcome.eol}).`;
        return {
          ...result,
          content: [{ type: "text" as const, text }],
          details: details as unknown as typeof result.details,
        };
      }
      return {
        ...result,
        details: details as unknown as typeof result.details,
      };
    },
  });
  const editDef = createCharsetEditDefinition(cwd, scope, napiCore);
  pi.registerTool({
    ...editDef,
    label: "edit (enpin)",
    description: `[enpin] ${editDef.description}`,
    promptSnippet: "Edit one file via enpin (hashlines, edits[], patch, wholeFile)",
  });
  const applyPatchDef = createApplyPatchDefinition(cwd, scope);
  pi.registerTool({
    ...applyPatchDef,
    label: "apply_patch (enpin)",
    description: `[enpin] ${applyPatchDef.description}`,
    promptSnippet: "Multi-file patch via enpin (Codex/Hashline/Aider/diff)",
  });

  const grepDef = createEncodingGrepDefinition(cwd, nativeClient, napiCore);
  pi.registerTool({
    ...grepDef,
    label: "grep (enpin)",
    description: `[enpin] ${grepDef.description}`,
    promptSnippet: "Multi-encoding search via enpin (filesOnly, hashlines)",
  });

  let notePromise: Promise<string> | null = null;
  const noteOnce = (baseCwd: string) => {
    if (baseCwd === cwd) {
      if (!notePromise) notePromise = piSystemNoteFor(cwd);
      return notePromise;
    }
    return piSystemNoteFor(baseCwd);
  };

  const resetAllCaches = () => {
    clearConfigCache();
    clearEncodingNotes();
    clearReadBaselines(scope);
    clearClassifyCache();
    _resetOsEncodingCache();
    napiCore.clearSession();
    notePromise = null;
  };

  const shellRule = shellRuleFor(cwd);
  const registeredShellTools = !!shellRule;
  let warnedBashMojibake = false;

  const statusHandler = async (_args: string, ctx: any) => {
    const baseCwd = ctx?.cwd || cwd;
    const found = await findNearestConfig(baseCwd);
    const isEn = resolveLocale(found?.config.locale) === "en";
    const cfgFile = found ? (found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)) : null;
    const st = nativeClient.status();
    const napiSt = napiCore.getStatus();
    const engineSummaryEn = napiSt.engine === "rust-napi"
      ? `rust-native (in-process N-API core for read, edit, grep, and undo; ${napiSt.reason})`
      : st.engine === "rust-native"
        ? st.running
          ? `rust-native (grep and read symbol/outline/ranges via persistent child; plain read/write/edit/patch via ts; ${st.reason})`
          : "rust-native configured (" + st.reason + ")"
        : `node (${st.reason})`;
    const engineSummaryZh = napiSt.engine === "rust-napi"
      ? `rust-native（进程内原生 Rust N-API 核心统一接管 read、edit、grep 与撤销；${napiSt.reason}）`
      : st.engine === "rust-native"
        ? st.running
          ? `rust-native（grep、read 的 symbol/outline/ranges 走常驻原生子进程；普通 read、write/edit/patch 走 ts；${st.reason}）`
          : "rust-native 已配置（" + st.reason + "）"
        : `node（${st.reason}）`;
    const lines = isEn
      ? [
          `enpin v${PLUGIN_VERSION} (Pi ${VERSION})`,
          `Engine: ${engineSummaryEn}`,
          `cwd: ${baseCwd}`,
          cfgFile
            ? `Config: ${cfgFile}`
            : `Config: zero-config adaptive mode (no ${CONFIG_FILENAME}; deterministic byte classification + sibling inference)`,
          "Tools: read (outline, symbol, ranges, hashlines) / write / edit (edits, hashlines, patch, wholeFile) / apply_patch / grep (multi-encoding)",
          "Commands: /enpin-status | /enpin-explain <path> | /enpin-normalize-eol <path> --to crlf|lf | /enpin-convert <path> --to <enc> | /enpin-undo | /enpin-scan | /enpin-init",
        ]
      : [
          `enpin v${PLUGIN_VERSION}（Pi ${VERSION}）`,
          `核心引擎: ${engineSummaryZh}`,
          `cwd: ${baseCwd}`,
          cfgFile
            ? `配置: ${cfgFile}`
            : `配置: 零配置自适应模式（未放置 ${CONFIG_FILENAME}，按文件字节与同目录上下文自动读写）`,
          "接管: read（支持 outline、symbol、ranges、hashlines）/ write / edit（Search/Replace、Hashline、Patch、Whole File）/ apply_patch / grep（多编码搜索）",
          `命令: /enpin-status | /enpin-explain <路径> | /enpin-normalize-eol <路径> --to crlf|lf | /enpin-convert <路径> --to <编码> | /enpin-undo | /enpin-scan | /enpin-init`,
        ];
    if (found?.config.transcodeBash && !registeredShellTools) {
      lines.push(
        isEn
          ? "Note: transcodeBash is enabled in config, but shell transcoding tools were not registered at startup. Run /reload to activate."
          : "提示: 配置已开启 transcodeBash，当前会话尚未注册转码 Shell 工具，请执行 /reload 使其生效。",
      );
    }
    const journal = journalEntries();
    if (journal.length) {
      const recent = journal.slice(0, 3).map((e) => `${e.batchId !== undefined ? `[B${e.batchId}] ` : ""}#${e.id} ${e.op} ${path.relative(baseCwd, e.absPath) || e.absPath}`).join(isEn ? "; " : "；");
      lines.push(isEn ? `Undoable writes (session): ${journal.length}, latest ${recent}` : `可撤销写入（本会话）: ${journal.length} 条，最近 ${recent}`);
    }
    if (found?.warnings?.length) lines.push(isEn ? `Config warnings: ${found.warnings.join("; ")}` : `配置警告: ${found.warnings.join("；")}`);
    lines.push(
      isEn
        ? "Note: if another extension registers the same file tools, Pi's extension load order applies (last registered wins)."
        : "说明: 若其它扩展注册了同名文件工具，以 Pi 的扩展加载顺序为准（后注册者生效）。",
    );
    lines.push(
      napiSt.engine === "rust-napi"
        ? isEn
          ? "Pi routes: read, exact edit, grep, and their /enpin-undo use the in-process Rust N-API core (with TypeScript fallback for write, hashlines/patch/wholeFile, apply_patch, and images)."
          : "Pi 工具路由：read、精确 edit、grep 及其 /enpin-undo 走进程内原生 Rust N-API 核心（write、hashlines/patch/wholeFile、apply_patch 和图片走本地 TypeScript 或回退）。"
        : isEn
          ? "Pi routes: plain read, write, edit, apply_patch and /enpin-undo use local TypeScript. Only grep and read with symbol, outline or ranges can use Rust and may fall back. Engine status is not the last tool route."
          : "Pi 工具路由：普通 read、write、edit、apply_patch 和 /enpin-undo 走本地 TypeScript。只有 grep 和带 symbol、outline 或 ranges 的 read 可走 Rust，并可能回退。核心引擎状态不代表上一次工具实际走的后端。",
    );
    ctx.ui?.notify?.(lines.join("\n"), "info");
  };

  const notifyResult = (ctx: any, res: { ok: boolean; text: string }) =>
    ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");

  const runSafe = async (ctx: any, fn: () => Promise<{ ok: boolean; text: string }>) => {
    try { notifyResult(ctx, await fn()); } catch (e) { ctx.ui?.notify?.(e instanceof Error ? e.message : String(e), "warning"); }
  };

  registerCommand("enpin", {
    description: "零门槛一键体检与修复（无参数体检 | fix [路径] 一键修混合换行 | setup 生成配置）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      const sub = (toks[0] ?? "").toLowerCase();
      if (!sub) return notifyResult(ctx, await runQuickCharsetCheck(baseCwd));
      if (sub === "fix") {
        const dryRun = toks.includes("--dry-run");
        const targetArg = toks.slice(1).find((t) => !t.startsWith("-"));
        return runSafe(ctx, () => autoFixMixedLineEndings(baseCwd, targetArg ? resolveEditPath(targetArg, baseCwd) : null, scope, dryRun));
      }
      if (sub === "setup" || sub === "init") {
        const res = await runCharsetInit(baseCwd, toks.slice(1).join(" "));
        if (res.wroteFile) resetAllCaches();
        return notifyResult(ctx, res);
      }
      if (sub === "status") return statusHandler("", ctx);
      ctx.ui?.notify?.("用法: /enpin [fix [路径] [--dry-run] | setup | status]", "info");
    },
  });

  registerCommand("enpin-status", {
    description: "编码扩展状态：插件与 Pi 版本、cwd、生效模式与接管范围",
    handler: statusHandler,
  });

  registerCommand("enpin-init", {
    description: `生成 ${CONFIG_FILENAME} 配置脚手架（支持自动扫描或模板 ${PRESET_TEMPLATES.join("/")}）`,
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetInit(ctx?.cwd || cwd, args);
      if (res.wroteFile) resetAllCaches();
      notifyResult(ctx, res);
    },
  });

  registerCommand("enpin-undo", {
    description: "撤销本会话最近一次 write/edit 或整批 apply_patch（恢复写入前字节；文件其后有改动则拒绝）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const isEn = resolveLocale((await findNearestConfig(baseCwd))?.config.locale) === "en";
      const target = args.trim();
      if (target === "list") {
        const journal = journalEntries();
        const text = journal.length
          ? journal.map((e) => {
              const tag = e.batchId !== undefined ? `[B${e.batchId}]`.padEnd(6) : "      ";
              const beforeLen = e.before?.length ?? e.beforeBytes ?? null;
              const beforeLabel = beforeLen !== null ? `${beforeLen}B` : isEn ? "new" : "新建";
              const afterLabel = e.afterBytes !== null ? `${e.afterBytes}B` : isEn ? "deleted" : "删除";
              return `${tag} #${e.id}  ${new Date(e.time).toLocaleTimeString()}  ${e.op.padEnd(6)}  ${path.relative(baseCwd, e.absPath) || e.absPath}  (${beforeLabel} → ${afterLabel})`;
            }).join("\n")
          : isEn ? "No undoable writes recorded in this session." : "本会话还没有可撤销的写入。";
        ctx.ui?.notify?.(text, "info");
        return;
      }
      if (/^--?h(elp)?$/.test(target)) {
        ctx.ui?.notify?.(
          isEn
            ? "Usage: /enpin-undo [list | b<batchId> | #<id> | <path>]\nReverts the latest session write (or whole apply_patch batch); refuses if modified externally."
            : UNDO_USAGE,
          "info",
        );
        return;
      }
      const result = await undoWrite(target || undefined, baseCwd, scope);
      if (result.ok) {
        const items = result.entries ?? [{ entry: result.entry, action: result.action }];
        if (items.length > 1) {
          const detail = items.map(({ entry: e, action }) => {
            const restoredLen = e.before?.length ?? e.beforeBytes ?? 0;
            return isEn
              ? `  #${e.id} ${e.op}: ${action === "removed" ? "removed added file" : `restored ${restoredLen}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`
              : `  #${e.id} ${e.op}: ${action === "removed" ? "已删除新建文件" : `已恢复 ${restoredLen}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`;
          }).join("\n");
          ctx.ui?.notify?.(
            isEn
              ? `Reverted batch${result.batchId !== undefined ? ` B${result.batchId}` : ""} (${items.length} items):\n${detail}`
              : `已整批撤销${result.batchId !== undefined ? ` B${result.batchId}` : ""}（共 ${items.length} 项）：\n${detail}`,
            "info",
          );
        } else {
          const e = result.entry;
          const restoredLen = e.before?.length ?? e.beforeBytes ?? 0;
          ctx.ui?.notify?.(
            isEn
              ? `Undid${result.batchId !== undefined ? ` [B${result.batchId}]` : ""} #${e.id} (${e.op}): ${result.action === "removed" ? "removed created file" : `restored ${restoredLen}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`
              : `已撤销${result.batchId !== undefined ? ` [B${result.batchId}]` : ""} #${e.id}（${e.op}）：${result.action === "removed" ? "已删除本扩展新建的文件" : `已恢复写入前的 ${restoredLen} 字节`} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
            "info",
          );
        }
      } else {
        ctx.ui?.notify?.(
          isEn
            ? `${result.reason}\nUsage: /enpin-undo [list | b<batchId> | #<id> | <path>]`
            : `${result.reason}\n${UNDO_USAGE}`,
          "warning",
        );
      }
    },
  });

  registerCommand("enpin-scan", {
    description: "扫描当前工程目录的编码与行尾分布（支持 --damaged 排查历史乱码）",
    handler: async (args: string, ctx: any) => notifyResult(ctx, await runCharsetScan(ctx?.cwd || cwd, args)),
  });

  registerCommand("enpin-explain", {
    description: "解释指定文件的字节判定、命中规则、读写编码、BOM/EOL 与项目线索",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      if (toks.length !== 1 || /^--?h(elp)?$/i.test(toks[0])) {
        ctx.ui?.notify?.("用法: /enpin-explain <文件路径>", "info");
        return;
      }
      notifyResult(ctx, await explainFileEncoding(resolveEditPath(toks[0], baseCwd), baseCwd));
    },
  });

  registerCommand("enpin-normalize-eol", {
    description: "安全统一混合换行文件（保持原编码与 BOM，可 /enpin-undo）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      let filePath = "", to: "CRLF" | "LF" | null = null, dryRun = false;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === "--dry-run") dryRun = true;
        else if (t === "--to" && i + 1 < toks.length) {
          const v = toks[++i].toUpperCase();
          if (v === "CRLF" || v === "LF") to = v;
        } else if (!t.startsWith("-") && !filePath) filePath = t;
      }
      if (!filePath || !to) return ctx.ui?.notify?.("用法: /enpin-normalize-eol <文件路径> --to crlf|lf [--dry-run]", "warning");
      await runSafe(ctx, () => normalizeFileLineEndings(resolveEditPath(filePath, baseCwd), to!, scope, dryRun));
    },
  });

  registerCommand("enpin-convert", {
    description: "受控转码（带闸门 1/2 预检与 /enpin-undo，无需关闭 shellGuard 或手跑 iconv）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      let filePath = "", to = "", bom: boolean | undefined, dryRun = false;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === "--dry-run") dryRun = true;
        else if (t === "--bom") bom = true;
        else if (t === "--no-bom") bom = false;
        else if (t === "--to" && i + 1 < toks.length) to = toks[++i];
        else if (!t.startsWith("-") && !filePath) filePath = t;
      }
      if (!filePath || !to) {
        return ctx.ui?.notify?.("用法: /enpin-convert <文件路径> --to <UTF-8|GB18030|GBK|UTF-16LE|...> [--bom|--no-bom] [--dry-run]", "warning");
      }
      await runSafe(ctx, () => convertFileEncoding(resolveEditPath(filePath, baseCwd), to, scope, { bom, dryRun }));
    },
  });

  // Register custom bash/powershell tools only when transcodeBash is explicitly enabled in the nearest config.
  if (shellRule) {
    const shell = readPiShellSettings(cwd);
    const localBashOps = createLocalBashOperations(shell.shellPath ? { shellPath: shell.shellPath } : undefined);
    pi.registerTool(
      createBashToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(localBashOps, shellRule) as never,
        ...(shell.shellPath ? { shellPath: shell.shellPath } : {}),
        ...(shell.shellCommandPrefix ? { commandPrefix: shell.shellCommandPrefix } : {}),
      }),
    );
    if (powerShellHost.createPowerShellToolDefinition && powerShellHost.createLocalPowerShellOperations) {
      pi.registerTool(powerShellHost.createPowerShellToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(powerShellHost.createLocalPowerShellOperations(), shellRule) as never,
        ...(shell.shellCommandPrefix ? { commandPrefix: shell.shellCommandPrefix } : {}),
      }));
    }
    for (const w of shellRule.warnings) pushEncodingNote(cwd, w);
  }

  pi.on("session_start", async () => {
    warnedBashMojibake = false;
    resetAllCaches();
  });
  pi.on("session_shutdown", async () => {
    napiCore.destroy();
    await nativeClient.close();
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason === "reload") {
      warnedBashMojibake = false;
      resetAllCaches();
      await nativeClient.reset();
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const note = await noteOnce(ctx?.cwd || cwd);
    if (!note) return undefined;
    const base = event.systemPrompt ?? "";
    const missing = note
      .split("\n")
      .filter((line) => line && !base.includes(line))
      .join("\n");
    if (!missing) return undefined;
    return { systemPrompt: base ? `${base}\n\n${missing}` : missing };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const command = typeof input.command === "string" ? input.command : "";
    if (!command) return undefined;
    const baseCwd = ctx?.cwd || cwd;
    const verdict = await evaluateShellGuard(command, baseCwd);
    if (verdict.action === "block") {
      ctx?.ui?.notify?.(verdict.reason!, "warning");
      return { block: true, reason: verdict.reason };
    }
    if (verdict.action === "warn" && verdict.reason) {
      ctx?.ui?.notify?.(verdict.reason, "warning");
    }
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const name = event.toolName;
    if (name === "bash" || name === "powershell") {
      const sn = drainShellNotes();
      if (sn.length > 0) {
        for (const n of sn) ctx.ui?.notify?.(n, "info");
        if (event.isError) return undefined;
        const suffix = notesToSuffix(sn);
        const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
        return { content: [...content, { type: "text", text: suffix }] };
      }
      // Once per session, gently alert users when unconfigured bash/powershell output contains U+FFFD mojibake.
      if (!registeredShellTools && !warnedBashMojibake) {
        const parts = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
        if (parts.some((p) => p.type === "text" && p.text.includes("\ufffd"))) {
          warnedBashMojibake = true;
          const isEn = resolveLocale((await findNearestConfig(ctx?.cwd || cwd))?.config.locale) === "en";
          ctx.ui?.notify?.(
            isEn
              ? `[enpin] Detected garbled shell output (U+FFFD). Run /enpin setup and enable "transcodeBash": true (then /reload) to auto-transcode compiler output.`
              : `[enpin] 检测到终端输出含乱码（U+FFFD）。可执行 /enpin setup 并在 .enpin.json 中设 "transcodeBash": true（然后 /reload）自动转码编译输出。`,
            "info",
          );
        }
      }
      return undefined;
    }
    if (name !== "edit" && name !== "write") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const rel = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : null;
    if (!rel) return undefined;
    const baseCwd = ctx?.cwd || cwd;
    let abs: string;
    try {
      abs = resolveEditPath(rel, baseCwd);
    } catch {
      abs = path.isAbsolute(rel) ? rel : path.resolve(baseCwd, rel);
    }
    const notes = drainEncodingNotes(abs);
    if (notes.length === 0) return undefined;
    for (const n of notes) ctx.ui?.notify?.(n, "info");
    if (event.isError) return undefined;
    const suffix = notesToSuffix(notes);
    if (!suffix) return undefined;
    const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
    return { content: [...content, { type: "text", text: suffix }] };
  });
}
