// Pi `grep` tool adapter wrapping the Pi-independent multi-encoding ripgrep core (`./grep-core`).
import { Type, type Static } from "typebox";
import {
  createGrepToolDefinition,
  type AgentToolResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  buildEncodingPasses,
  findRg,
  findRgAsync,
  resetRgCache,
  searchFiles,
  type GrepDetails,
  type SearchResult,
} from "./grep-core";
import type { NativeCharsetClient } from "./native-client";
import type { NapiCoreSession } from "./native-napi";

export { buildEncodingPasses, findRg, findRgAsync, resetRgCache, searchFiles, type GrepDetails, type SearchResult };

export const grepSchema = Type.Object({
  pattern: Type.String(),
  path: Type.Optional(Type.String()),
  glob: Type.Optional(Type.String()),
  ignoreCase: Type.Optional(Type.Boolean()),
  literal: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
  hashlines: Type.Optional(Type.Boolean({ description: "Add <line>:<2-hex>| anchors" })),
  filesOnly: Type.Optional(Type.Boolean({ description: "Files + hit counts only" })),
  bypassIndex: Type.Optional(Type.Boolean({ description: "Rust live scan; fallback unchanged." })),
});

export type GrepInput = Static<typeof grepSchema>;

export function createEncodingGrepDefinition(
  cwd: string,
  nativeClient?: NativeCharsetClient,
  napiCore?: NapiCoreSession,
): ToolDefinition<typeof grepSchema, GrepDetails> {
  const builtin = createGrepToolDefinition(cwd) as unknown as ToolDefinition<typeof grepSchema, GrepDetails>;

  return {
    name: "grep",
    label: "grep (encoding aware)",
    description: "Search files across UTF-8/GBK/GB18030/CJK encodings. Use filesOnly=true for discovery, hashlines=true for direct edits.",
    promptSnippet: "Multi-encoding search (supports filesOnly, hashlines)",
    parameters: grepSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(
      toolCallId: string,
      params: GrepInput,
      signal: AbortSignal | undefined,
      onUpdate: Parameters<typeof builtin.execute>[3],
      ctx: Parameters<typeof builtin.execute>[4],
    ): Promise<AgentToolResult<GrepDetails>> {
      const baseCwd = ctx?.cwd || cwd;
      if (napiCore?.isAvailable()) {
        const napiRes = await napiCore.grep(
          {
            cwd: baseCwd,
            pattern: params.pattern,
            ...(params.path !== undefined ? { path: params.path.replace(/^@/, "") } : {}),
            ...(params.glob !== undefined ? { glob: params.glob } : {}),
            ...(params.ignoreCase !== undefined ? { ignoreCase: params.ignoreCase } : {}),
            ...(params.literal !== undefined ? { literal: params.literal } : {}),
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.hashlines !== undefined ? { hashlines: params.hashlines } : {}),
            ...(params.filesOnly !== undefined ? { filesOnly: params.filesOnly } : {}),
            ...(params.bypassIndex === true ? { bypassIndex: true } : {}),
          },
          signal,
        );
        if (napiRes) {
          return {
            content: [{ type: "text", text: napiRes.text }],
            details: {
              searchedWith: ["rust-native"],
              skippedPasses: [],
              ...(napiRes.matchLimitReached && params.limit ? { matchLimitReached: params.limit } : {}),
              matchCount: napiRes.matchCount,
              ...(napiRes.truncated ? { truncated: true } : {}),
            } as GrepDetails,
          };
        }
      }
      if (nativeClient) {
        const nativeArgs: Record<string, unknown> = {
          cwd: baseCwd,
          pattern: params.pattern,
        };
        if (params.path !== undefined) nativeArgs.path = params.path.replace(/^@/, "");
        if (params.glob !== undefined) nativeArgs.glob = params.glob;
        if (params.ignoreCase !== undefined) nativeArgs.ignoreCase = params.ignoreCase;
        if (params.literal !== undefined) nativeArgs.literal = params.literal;
        if (params.context !== undefined) nativeArgs.context = params.context;
        if (params.limit !== undefined) nativeArgs.limit = params.limit;
        if (params.hashlines !== undefined) nativeArgs.hashlines = params.hashlines;
        if (params.filesOnly !== undefined) nativeArgs.filesOnly = params.filesOnly;
        if (params.bypassIndex === true) nativeArgs.bypassIndex = true;

        const nativeRes = await nativeClient.callTool("enpin_grep", nativeArgs, signal);
        if (nativeRes) {
          if (nativeRes.isError) {
            throw new Error(nativeRes.text || "Native Enpin MCP grep failed");
          }
          const truncated = nativeRes.structuredContent?.truncated === true;
          const matchLimitReached = nativeRes.structuredContent?.matchLimitReached === true;
          const matchCount = typeof nativeRes.structuredContent?.matchCount === "number"
            ? nativeRes.structuredContent.matchCount
            : undefined;
          return {
            content: [{ type: "text", text: nativeRes.text }],
            details: {
              searchedWith: ["rust-native"],
              skippedPasses: [],
              ...(matchLimitReached && params.limit ? { matchLimitReached: params.limit } : {}),
              ...(matchCount !== undefined ? { matchCount } : {}),
              ...(truncated ? { truncated: true } : {}),
            } as GrepDetails,
          };
        }
      }

      // The option belongs to the Rust backend, not either fallback's input.
      let fallbackInput = params;
      if (params.bypassIndex !== undefined) {
        fallbackInput = { ...params };
        delete fallbackInput.bypassIndex;
      }
      const res = await searchFiles(baseCwd, fallbackInput, signal);
      if (!res) {
        return builtin.execute(toolCallId, fallbackInput, signal, onUpdate, ctx);
      }
      if (res.status === "failed") {
        throw new Error(res.error || res.text);
      }
      return {
        content: [{ type: "text", text: res.text }],
        details: {
          ...res.details,
          searchedWith: res.searchedWith,
          skippedPasses: res.skippedPasses,
          ...(res.failedPasses.length ? { failedPasses: res.failedPasses } : {}),
        },
      };
    },
    renderCall: builtin.renderCall,
    renderResult: builtin.renderResult,
  };
}
