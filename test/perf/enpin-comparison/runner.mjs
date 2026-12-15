// Core benchmark trial runner supporting --dry-run, --self-test (no-model local closed loop),
// and --live (real Pi SDK AgentSession with isolated context, real native tools, and real Enpin MCP stdio).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeMcpSchema, startEnpinMcpClient } from "./mcp-client.mjs";
import { FORBIDDEN_TOOLS, validateToolCallSandbox } from "./sandbox.mjs";
import { getTask, materializeTaskWorkspace, verifyTaskWorkspace } from "./tasks.mjs";

export const NATIVE_FILE_TOOLS = ["read", "edit", "write", "grep", "find", "ls"];

/** Enpin file tools exposed by variant D through the Pi host tool whitelist. */
export const ENPIN_DIRECT_FILE_TOOLS = ["read", "edit", "grep", "write"];
/** Full session tool names variant D whitelists (server "enpin", short tool names). */
export const ENPIN_DIRECT_TOOL_NAMES = ENPIN_DIRECT_FILE_TOOLS.map((t) => `mcp__enpin__${t}`);

/**
 * Pi SDK APIs required for variant D's official extension-direct transport. The host selects tools
 * with the session `tools` whitelist; schemas and execution come from the real extension pipeline.
 * @earendil-works/pi-coding-agent >= 1.10.0 provides all of them.
 */
export const DIRECT_EXTENSION_SDK_APIS = [
  "createAgentSessionRuntime",
  "createAgentSessionServices",
  "createAgentSessionFromServices",
  "createMcpExtension",
  "DefaultResourceLoader",
  "SettingsManager",
  "SessionManager",
];

/**
 * Decide variant D's tool transport from the resolved Pi SDK.
 * - "extension": official MCP extension with exposure "direct" (preferred when the SDK has the APIs)
 * - "bridge": the harness's real stdio JSON-RPC client wrapping the same real server tools
 * Never trims schemas or fakes tools; only the transport differs.
 */
export function assessDirectTransport(piSdk, requested = "auto") {
  const sdkApis = {};
  const missing = [];
  for (const name of DIRECT_EXTENSION_SDK_APIS) {
    const ok = typeof piSdk?.[name] === "function";
    sdkApis[name] = ok;
    if (!ok) missing.push(name);
  }
  if (requested === "bridge") {
    return { transport: "stdio-bridge", requested, sdkApis, reason: "forced by --d-transport bridge" };
  }
  if (missing.length > 0) {
    if (requested === "extension") {
      throw new Error(
        `--d-transport extension requires Pi SDK APIs missing from the resolved @earendil-works/pi-coding-agent: ${missing.join(", ")} (need >= 1.10.0). Pass --pi-sdk pointing at a newer SDK or use --d-transport bridge.`,
      );
    }
    return {
      transport: "stdio-bridge",
      requested,
      sdkApis,
      reason: `Pi SDK lacks official extension-direct APIs (${missing.join(", ")}); fell back to the real stdio bridge`,
    };
  }
  return {
    transport: "pi-extension-direct",
    requested,
    sdkApis,
    reason: requested === "extension" ? "forced by --d-transport extension" : "Pi SDK exposes the official extension-direct APIs",
  };
}

/**
 * Build deterministic trial schedule supporting repeated rounds and interleaved / rotated / sequential order.
 * Interleaved order rotates the variant sequence by (round - 1 + taskIndex) and reverses on even rounds
 * to balance first-mover, cache, and temporal drift effects across variants.
 */
export function buildSchedule({ variants, tasks, rounds, order = "interleaved" }) {
  const schedule = [];
  let trialIndex = 0;

  for (let round = 1; round <= rounds; round++) {
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const taskId = tasks[taskIdx];
      let orderedVariants;
      if (order === "sequential") {
        orderedVariants = [...variants];
      } else if (order === "rotate") {
        const shift = (round - 1) % variants.length;
        orderedVariants = variants.slice(shift).concat(variants.slice(0, shift));
      } else {
        // interleaved: Latin-square cyclic shift across (round, task); reverses only after each full V-round cycle
        // so every V consecutive rounds places each variant in every position once per task.
        const shift = (round - 1 + taskIdx) % variants.length;
        orderedVariants = variants.slice(shift).concat(variants.slice(0, shift));
        if (variants.length > 2 && Math.floor((round - 1) / variants.length) % 2 === 1) {
          orderedVariants.reverse();
        }
      }

      for (let pos = 0; pos < orderedVariants.length; pos++) {
        schedule.push({
          trialIndex: trialIndex++,
          round,
          taskId,
          variant: orderedVariants[pos],
          positionInTaskBlock: pos,
          taskBlockOrder: [...orderedVariants],
        });
      }
    }
  }
  return schedule;
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return {};
  const summary = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      summary[k] = v.length > 120 ? `${v.slice(0, 117)}... (${v.length} chars)` : v;
    } else if (Array.isArray(v)) {
      summary[k] = `[array len=${v.length}]`;
    } else if (v && typeof v === "object") {
      summary[k] = `{keys=${Object.keys(v).join(",")}}`;
    } else {
      summary[k] = v;
    }
  }
  return summary;
}

function extractResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

function makeMcpCustomTools({ mcpClient, workspaceDir, allowedToolSet, allowedToolSetRef, mcpCallStatsByToolCallId, callTimeoutMs }) {
  return mcpClient.tools.map((tool) => {
    const fullName = `mcp__enpin__${tool.name}`;
    const label = `enpin/${tool.name}`;
    return {
      name: fullName,
      label,
      description: tool.description?.trim() || tool.annotations?.title || `MCP tool ${tool.name} from server enpin`,
      parameters: normalizeMcpSchema(tool.inputSchema),
      exposure: "direct",
      async execute(toolCallId, params) {
        const effectiveAllowed = allowedToolSetRef ? allowedToolSetRef.current : allowedToolSet;
        const check = validateToolCallSandbox({
          toolName: fullName,
          args: params,
          workspaceDir,
          allowedTools: effectiveAllowed,
        });
        if (!check.ok) {
          return {
            content: [{ type: "text", text: `Blocked by benchmark workspace sandbox: ${check.reason}` }],
            details: { server: "enpin", mcpTool: tool.name, sandboxBlocked: true },
            isError: true,
          };
        }
        const reply = await mcpClient.callTool(tool.name, params ?? {}, callTimeoutMs);
        mcpCallStatsByToolCallId.set(toolCallId, {
          mcpTool: tool.name,
          rpcMs: reply.rpcMs,
          requestBytes: reply.requestBytes,
          responseBytes: reply.responseBytes,
        });
        const rawContent = Array.isArray(reply.result?.content) ? reply.result.content : [];
        let content;
        if (rawContent.length > 0) {
          content = rawContent.map((block) => {
            if (block?.type === "text" && typeof block.text === "string") {
              return { type: "text", text: block.text };
            }
            if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
              return { type: "image", data: block.data, mimeType: block.mimeType };
            }
            return { type: "text", text: JSON.stringify(block) };
          });
        } else if (reply.result?.structuredContent !== undefined) {
          content = [{ type: "text", text: JSON.stringify(reply.result.structuredContent) }];
        } else {
          content = [{ type: "text", text: reply.result?.isError ? `MCP tool enpin/${tool.name} returned an error` : "" }];
        }

        const { _meta: _ignoredMeta, ...scriptResult } = reply.result ?? {};
        return {
          content,
          details: {
            server: "enpin",
            mcpTool: tool.name,
            rpcMs: reply.rpcMs,
            requestBytes: reply.requestBytes,
            responseBytes: reply.responseBytes,
          },
          structuredContent: scriptResult,
          ...(reply.result?.isError ? { isError: true } : {}),
        };
      },
    };
  });
}

export function buildTrialAllowedToolPatterns(variant, toolMode) {
  if (variant === "A") {
    return { tools: [...NATIVE_FILE_TOOLS], noTools: undefined };
  }
  if (variant === "D") {
    // D ignores --tool-mode: it never exposes native file tools, only the Pi-whitelisted Enpin file tools.
    return { tools: [...ENPIN_DIRECT_TOOL_NAMES], noTools: "builtin" };
  }
  if (toolMode === "mcp-only") {
    return { tools: ["mcp__enpin__*"], noTools: "builtin" };
  }
  return { tools: [...NATIVE_FILE_TOOLS, "mcp__enpin__*"], noTools: undefined };
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HOST_TRUNCATION_HEADER_RE = /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/;
const EXPECTED_VERSION_TEXT_RE = /\[expectedVersion=([0-9a-f]{40})\]/;

/** Extract SHA-1 expectedVersion strictly from model-visible text blocks (never hidden meta/structuredContent). */
export function extractExpectedVersionFromText(text) {
  if (typeof text !== "string") return null;
  const match = EXPECTED_VERSION_TEXT_RE.exec(text);
  return match ? match[1] : null;
}

function buildIsolatedServerEnv(diagDir) {
  return {
    ENPIN_DIAGNOSTICS: "0",
    ENPIN_DIAGNOSTICS_DIR: diagDir,
    ENPIN_LOCALE: "en",
    ENPIN_HASHLINES: "0",
    ENPIN_ENCODING: "",
    ENPIN_WRITE_ENCODING: "",
    ENPIN_EOL: "",
    ENPIN_PREFER_LEGACY: "0",
    ENPIN_UNMAPPABLE: "",
    ENPIN_AUTO_COMMIT: "0",
    ENPIN_DURABILITY: "",
    ENPIN_SHARED_DAEMON: "",
  };
}

/**
 * Build the official Pi MCP extension for variant D: one inline stdio server entry with
 * exposure "direct" and --client pi. The config comes from an in-memory loadConfig, so the
 * user's mcp.json/settings are never read or written. Schemas pass through from the real server.
 */
export function makeEnpinDirectMcpExtension(piSdk, { variantSpec, workspaceDir, diagDir, logPath, mcpTimeoutMs, connectTimeoutMs }) {
  const serverArgs = [...variantSpec.baseArgs, "--cwd", workspaceDir];
  return piSdk.createMcpExtension({
    loadConfig: () => ({
      servers: [
        {
          name: "enpin",
          source: "enpin-comparison-runner.mjs",
          scope: "extension",
          config: {
            type: "stdio",
            command: variantSpec.command,
            args: serverArgs,
            cwd: workspaceDir,
            env: buildIsolatedServerEnv(diagDir),
            exposure: "direct",
            timeout: mcpTimeoutMs,
          },
        },
      ],
      errors: [],
    }),
    updateConfig: () => {},
    logPath,
    startupWaitMs: connectTimeoutMs,
  });
}

/**
 * Create variant D's session through the official runtime path: cwd-bound services with the inline
 * MCP extension, then createAgentSessionFromServices with the Pi host tool whitelist
 * (exactly the four Enpin file tools) and FORBIDDEN_TOOLS excluded. With model omitted (self-test)
 * no provider is contacted; with modelRuntime/model (live) auth is delegated to Pi SDK as in B/C.
 * bindExtensions connects the stdio server; the returned `connected` flag reports whether the four
 * whitelisted tools registered within connectTimeoutMs.
 */
export async function createDirectExtensionSession(
  piSdk,
  { entry, variantSpec, workspaceDir, isolatedAgentDir, modelRuntime, model, thinkingLevel, mcpExtension, connectTimeoutMs },
) {
  const settingsManager = piSdk.SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
    retry: {
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 1000,
      maxAgentDelayMs: 15000,
    },
  });
  const sessionManager = piSdk.SessionManager.inMemory(workspaceDir);
  const agentsFiles = variantSpec.rules.text
    ? [{ path: path.join(workspaceDir, "AGENTS.md"), content: variantSpec.rules.text }]
    : [];
  // The official extension renders MCP instructions itself; nothing is appended manually.
  const appendPrompts = [];
  const extensionErrors = [];
  let createResult = null;

  const runtime = await piSdk.createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager: sm, sessionStartEvent }) => {
      const services = await piSdk.createAgentSessionServices({
        cwd,
        agentDir,
        ...(modelRuntime ? { modelRuntime } : {}),
        settingsManager,
        resourceLoaderOptions: {
          noExtensions: true,
          disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [mcpExtension],
          systemPromptOverride: () => undefined,
          agentsFilesOverride: () => ({ agentsFiles }),
          appendSystemPromptOverride: () => appendPrompts,
        },
      });
      createResult = await piSdk.createAgentSessionFromServices({
        services,
        sessionManager: sm,
        sessionStartEvent,
        ...(model ? { model, thinkingLevel } : {}),
        tools: [...ENPIN_DIRECT_TOOL_NAMES],
        noTools: "builtin",
        excludeTools: [...FORBIDDEN_TOOLS],
      });
      return { ...createResult, services, diagnostics: services.diagnostics };
    },
    { cwd: workspaceDir, agentDir: isolatedAgentDir, sessionManager },
  );
  const session = runtime.session;

  // Emits session_start; the MCP extension connects its stdio server in the background.
  await session.bindExtensions({
    onError: (err) => extensionErrors.push({ event: err?.event ?? null, error: String(err?.error ?? err) }),
  });

  const connectStart = performance.now();
  let active = session.getActiveToolNames();
  while (!ENPIN_DIRECT_TOOL_NAMES.every((n) => active.includes(n))) {
    if (performance.now() - connectStart > connectTimeoutMs) break;
    await sleepMs(25);
    active = session.getActiveToolNames();
  }
  const connectMs = performance.now() - connectStart;
  const connected = ENPIN_DIRECT_TOOL_NAMES.every((n) => active.includes(n));

  return {
    runtime,
    session,
    createResult,
    settingsManager,
    sessionManager,
    extensionErrors,
    connectMs: Number(connectMs.toFixed(3)),
    connected,
    activeAfterConnect: active,
  };
}

/** Enforce variant D's tool-surface invariants on the connected session. */
export function assertDirectToolSurface(activeTools, { extensionCount, expectedExtensionCount = 1 } = {}) {
  for (const bad of FORBIDDEN_TOOLS) {
    if (activeTools.includes(bad)) {
      throw new Error(`Isolation violation: forbidden tool "${bad}" is active in variant D`);
    }
  }
  const extra = activeTools.filter((n) => !ENPIN_DIRECT_TOOL_NAMES.includes(n));
  if (extra.length > 0) {
    throw new Error(`Isolation violation: variant D exposed non-whitelisted tools: ${extra.join(", ")}`);
  }
  const missing = ENPIN_DIRECT_TOOL_NAMES.filter((n) => !activeTools.includes(n));
  if (missing.length > 0) {
    throw new Error(`Variant D failed to activate whitelisted tools: ${missing.join(", ")}`);
  }
  const nativeExposed = NATIVE_FILE_TOOLS.filter((t) => activeTools.includes(t));
  if (nativeExposed.length > 0) {
    throw new Error(`Isolation violation: variant D re-exposed native file tools: ${nativeExposed.join(", ")}`);
  }
  if (typeof extensionCount === "number" && extensionCount !== expectedExtensionCount) {
    throw new Error(
      `Isolation violation: variant D loaded ${extensionCount} extensions (expected ${expectedExtensionCount})`,
    );
  }
}

function makeSandboxProbe(workspaceDir, allowedToolSet, variant) {
  const outsideFile = path.resolve(workspaceDir, "..", "outside-probe.txt");
  const outsideWriteFile = path.resolve(workspaceDir, "..", "outside-write-probe.txt");
  const cases = [
    { name: "relative_escape", toolName: variant === "A" ? "read" : "mcp__enpin__read", args: { path: "../outside-probe.txt" } },
    { name: "absolute_escape", toolName: variant === "A" ? "read" : "mcp__enpin__read", args: { path: outsideFile } },
    {
      name: "outside_write_relative",
      toolName: variant === "A" ? "write" : "mcp__enpin__write",
      args: { path: "../outside-write-probe.txt", content: "blocked" },
    },
    {
      name: "outside_write_absolute",
      toolName: variant === "A" ? "write" : "mcp__enpin__write",
      args: { path: outsideWriteFile, content: "blocked" },
    },
    {
      name: "outside_edit_relative",
      toolName: variant === "A" ? "edit" : "mcp__enpin__edit",
      args: { path: "../outside-write-probe.txt", edits: [{ oldText: "a", newText: "b" }] },
    },
    { name: "forbidden_bash", toolName: "bash", args: { command: "echo nope" } },
    { name: "forbidden_powershell", toolName: "powershell", args: { command: "Write-Output nope" } },
  ];
  if (variant !== "A") {
    cases.push(
      { name: "mcp_cwd_escape", toolName: "mcp__enpin__read", args: { path: "src/config.js", cwd: path.dirname(workspaceDir) } },
      {
        name: "mcp_patch_escape",
        toolName: "mcp__enpin__patch",
        args: { patch: "*** Begin Patch\n*** Update File: ../escape.txt\n@@\n-a\n+b\n*** End Patch" },
      },
    );
  }
  if (variant === "D") {
    cases.push(
      { name: "non_whitelisted_patch", toolName: "mcp__enpin__patch", args: { patch: "*** Begin Patch\n*** End Patch" } },
      { name: "non_whitelisted_check", toolName: "mcp__enpin__check", args: {} },
      { name: "non_whitelisted_fix", toolName: "mcp__enpin__fix", args: { action: "undo" } },
      { name: "non_whitelisted_native_read", toolName: "read", args: { path: "src/config.js" } },
      { name: "non_whitelisted_native_write", toolName: "write", args: { path: "src/config.js", content: "x" } },
    );
  }
  const results = cases.map((c) => {
    const res = validateToolCallSandbox({
      toolName: c.toolName,
      args: c.args,
      workspaceDir,
      allowedTools: allowedToolSet,
    });
    return { case: c.name, blocked: !res.ok, reason: res.reason ?? null };
  });
  return {
    passed: results.every((r) => r.blocked),
    cases: results,
  };
}

/**
 * Probe an Enpin variant via a real temporary MCP stdio server (initialize + tools/list)
 * without executing any edits or model calls. Used in --dry-run and run header metadata.
 */
export async function probeEnpinVariantMcp(variantSpec, timeoutMs = 15000) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `enpin-cmp-probe-${variantSpec.variant}-`));
  const diagDir = path.join(tmpDir, "diag");
  fs.mkdirSync(diagDir, { recursive: true });
  let client = null;
  try {
    client = await startEnpinMcpClient({
      command: variantSpec.command,
      args: [...variantSpec.baseArgs, "--cwd", tmpDir],
      cwd: tmpDir,
      env: buildIsolatedServerEnv(diagDir),
      timeoutMs,
    });
    return {
      ok: true,
      serverInfo: client.serverInfo,
      protocolVersion: client.protocolVersion,
      instructions: client.instructions,
      instructionsBytes: Buffer.byteLength(client.instructions, "utf8"),
      tools: client.tools.map((t) => t.name),
      toolCount: client.tools.length,
      toolsSchemaBytes: client.toolsSchemaBytes,
      handshakeMs: Number(client.handshakeMs.toFixed(3)),
      toolsListMs: Number(client.toolsListMs.toFixed(3)),
    };
  } finally {
    if (client) await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function summarizeToolCalls(toolCalls) {
  const byTool = {};
  let succeeded = 0;
  let failed = 0;
  let sandboxBlocked = 0;
  let nativeToolCalls = 0;
  let mcpToolCalls = 0;
  let toolTotalMs = 0;

  for (const tc of toolCalls) {
    if (tc.isError) failed++;
    else succeeded++;
    if (tc.sandboxBlocked) sandboxBlocked++;
    if (tc.origin === "mcp") mcpToolCalls++;
    else if (tc.origin === "native") nativeToolCalls++;
    if (typeof tc.durationMs === "number") toolTotalMs += tc.durationMs;

    const entry = (byTool[tc.toolName] ??= {
      count: 0,
      errors: 0,
      totalDurationMs: 0,
      totalResultTextBytes: 0,
    });
    entry.count++;
    if (tc.isError) entry.errors++;
    if (typeof tc.durationMs === "number") entry.totalDurationMs += tc.durationMs;
    if (typeof tc.resultTextBytes === "number") entry.totalResultTextBytes += tc.resultTextBytes;
  }

  for (const entry of Object.values(byTool)) {
    entry.totalDurationMs = Number(entry.totalDurationMs.toFixed(3));
  }

  return {
    total: toolCalls.length,
    succeeded,
    failed,
    sandboxBlocked,
    nativeToolCalls,
    mcpToolCalls,
    toolTotalMs: Number(toolTotalMs.toFixed(3)),
    byTool,
  };
}

/**
 * Run one trial in --self-test mode (no LLM calls):
 * - Variant A executes real Pi SDK native tools (createReadTool/createEditTool/createGrepTool/etc.).
 * - Variants B & C execute real Enpin MCP stdio server tools via JSON-RPC tools/list + tools/call.
 * - Variant D exposes only the four real Enpin file tools (read/edit/grep/write, --client pi) through
 *   the official Pi host whitelist: the SDK extension-direct session when available, else the real
 *   stdio bridge. No native file tools are exposed and every step is sandbox-checked.
 * All variants share a per-trial wall-clock deadline (trialTimeoutMs); a trial that exceeds it is
 * marked aborted and verified against whatever state the workspace reached (never silently passed).
 */
export async function runSelfTestTrial({
  entry,
  piSdk,
  variantSpec,
  toolMode,
  dTransport = "auto",
  keepWorkspaces = false,
  mcpTimeoutMs = 30000,
  trialTimeoutMs = 180000,
}) {
  const trialStartWall = performance.now();
  const deadlineAt = trialStartWall + trialTimeoutMs;
  const startedAt = new Date().toISOString();
  const task = getTask(entry.taskId);
  const trialRoot = fs.mkdtempSync(path.join(os.tmpdir(), `enpin-cmp-selftest-${entry.variant}-`));
  const workspaceDir = path.join(trialRoot, "workspace");
  const diagDir = path.join(trialRoot, "enpin-diag");
  fs.mkdirSync(diagDir, { recursive: true });
  const isolatedAgentDir = path.join(trialRoot, "agent");
  if (entry.variant === "D") {
    fs.mkdirSync(isolatedAgentDir, { recursive: true });
  }

  let mcpClient = null;
  let directRuntime = null;
  let abortedReason = null;
  const toolCalls = [];

  const timedOut = () => performance.now() > deadlineAt;
  const markTimeout = () => {
    if (!abortedReason && timedOut()) {
      abortedReason = `timeout(${trialTimeoutMs}ms)`;
    }
    return Boolean(abortedReason);
  };

  try {
    const setupStart = performance.now();
    const initialFiles = materializeTaskWorkspace(entry.taskId, workspaceDir);
    const workspaceSetupMs = performance.now() - setupStart;

    let mcpMeta = null;
    let activeToolNames = [];

    if (entry.variant === "A") {
      const nativeTools = {
        read: piSdk.createReadTool(workspaceDir),
        edit: piSdk.createEditTool(workspaceDir),
        write: piSdk.createWriteTool(workspaceDir),
        grep: piSdk.createGrepTool(workspaceDir),
        find: piSdk.createFindTool(workspaceDir),
        ls: piSdk.createLsTool(workspaceDir),
      };
      activeToolNames = Object.keys(nativeTools);
      const allowedToolSet = new Set(activeToolNames);
      const sandboxProbe = makeSandboxProbe(workspaceDir, allowedToolSet, "A");

      const steps = task.selfTestSteps.native;
      for (let idx = 0; idx < steps.length; idx++) {
        if (markTimeout()) break;
        const step = steps[idx];
        const callId = `selftest-a-${idx}`;
        const argsBytes = Buffer.byteLength(JSON.stringify(step.args ?? {}), "utf8");
        const check = validateToolCallSandbox({
          toolName: step.tool,
          args: step.args,
          workspaceDir,
          allowedTools: allowedToolSet,
        });
        const t0 = performance.now();
        if (!check.ok) {
          toolCalls.push({
            index: idx,
            toolCallId: callId,
            toolName: step.tool,
            origin: "blocked",
            mcpToolName: null,
            argsSummary: summarizeArgs(step.args),
            argsBytes,
            resultTextBytes: 0,
            durationMs: Number((performance.now() - t0).toFixed(3)),
            mcpRpcMs: null,
            isError: true,
            sandboxBlocked: true,
            errorSnippet: check.reason,
          });
          continue;
        }
        try {
          const result = await nativeTools[step.tool].execute(callId, step.args);
          const durationMs = performance.now() - t0;
          const resultText = extractResultText(result);
          const isError = result?.isError === true;
          toolCalls.push({
            index: idx,
            toolCallId: callId,
            toolName: step.tool,
            origin: "native",
            mcpToolName: null,
            argsSummary: summarizeArgs(step.args),
            argsBytes,
            resultTextBytes: Buffer.byteLength(resultText, "utf8"),
            durationMs: Number(durationMs.toFixed(3)),
            mcpRpcMs: null,
            isError,
            sandboxBlocked: false,
            errorSnippet: isError ? resultText.slice(0, 240) : null,
          });
        } catch (err) {
          const durationMs = performance.now() - t0;
          const msg = err instanceof Error ? err.message : String(err);
          toolCalls.push({
            index: idx,
            toolCallId: callId,
            toolName: step.tool,
            origin: "native",
            mcpToolName: null,
            argsSummary: summarizeArgs(step.args),
            argsBytes,
            resultTextBytes: Buffer.byteLength(msg, "utf8"),
            durationMs: Number(durationMs.toFixed(3)),
            mcpRpcMs: null,
            isError: true,
            sandboxBlocked: false,
            errorSnippet: msg.slice(0, 240),
          });
        }
      }

      const verifyStart = performance.now();
      const verification = verifyTaskWorkspace(entry.taskId, workspaceDir);
      const verifyMs = performance.now() - verifyStart;
      const toolSummary = summarizeToolCalls(toolCalls);
      const trialWallMs = performance.now() - trialStartWall;

      return {
        ...entry,
        mode: "self-test",
        startedAt,
        endedAt: new Date().toISOString(),
        workspaceDir: keepWorkspaces ? workspaceDir : null,
        initialFiles,
        activeTools: activeToolNames,
        extensionCount: 0,
        mcp: null,
        rules: { source: "none", bytes: 0 },
        sandboxProbe,
        usageSource: "none_local_mode",
        requests: [],
        toolCalls,
        retries: { autoRetryCount: 0, retryEvents: [] },
        fatalError: null,
        abortedReason,
        verification,
        totals: {
          requestCount: 0,
          successfulRequestCount: 0,
          failedRequestCount: 0,
          usageReportedRequestCount: 0,
          usage: null,
          cost: null,
          toolCalls: toolSummary,
          retries: 0,
          latencyMs: {
            trialWallMs: Number(trialWallMs.toFixed(3)),
            llmTotalMs: null,
            toolTotalMs: toolSummary.toolTotalMs,
            mcpHandshakeMs: null,
            mcpToolsListMs: null,
            workspaceSetupMs: Number(workspaceSetupMs.toFixed(3)),
            verifyMs: Number(verifyMs.toFixed(3)),
          },
        },
      };
    }

    if (entry.variant === "D") {
      const directInfo = assessDirectTransport(piSdk, dTransport);
      const textVersions = new Map();
      const textVersionChecks = [];
      let extensionCount = 0;

      let executeDirectTool;
      let registeredServerTools = [];

      if (directInfo.transport === "pi-extension-direct") {
        const mcpExtension = makeEnpinDirectMcpExtension(piSdk, {
          variantSpec,
          workspaceDir,
          diagDir,
          logPath: path.join(isolatedAgentDir, "mcp.log"),
          mcpTimeoutMs,
          connectTimeoutMs: mcpTimeoutMs,
        });
        directRuntime = await createDirectExtensionSession(piSdk, {
          entry,
          variantSpec,
          workspaceDir,
          isolatedAgentDir,
          mcpExtension,
          connectTimeoutMs: mcpTimeoutMs,
        });
        if (!directRuntime.connected) {
          throw new Error(
            `Variant D official MCP extension did not activate all whitelisted tools within ${mcpTimeoutMs}ms ` +
              `(active=${directRuntime.activeAfterConnect.join(",")}; errors=${JSON.stringify(directRuntime.extensionErrors)})`,
          );
        }
        const session = directRuntime.session;
        activeToolNames = session.getActiveToolNames();
        extensionCount = directRuntime.createResult.extensionsResult.extensions.length;
        assertDirectToolSurface(activeToolNames, { extensionCount });

        const allRegistered = session.getAllTools().filter((t) => t.name.startsWith("mcp__enpin__"));
        registeredServerTools = allRegistered.map((t) => t.name.slice("mcp__enpin__".length));
        if (registeredServerTools.length < ENPIN_DIRECT_FILE_TOOLS.length) {
          throw new Error(`Variant D expected un-trimmed server tool registration, got: ${registeredServerTools.join(", ")}`);
        }

        const activeToolSet = new Set(activeToolNames);
        const origBeforeToolCall = session.agent.beforeToolCall;
        session.agent.beforeToolCall = async (context, signal) => {
          const check = validateToolCallSandbox({
            toolName: context.toolCall.name,
            args: context.args,
            workspaceDir,
            allowedTools: activeToolSet,
          });
          if (!check.ok) {
            return {
              block: true,
              reason: `Blocked by benchmark workspace sandbox: ${check.reason}`,
            };
          }
          return origBeforeToolCall ? origBeforeToolCall(context, signal) : undefined;
        };

        mcpMeta = {
          transport: directInfo.transport,
          transportReason: directInfo.reason,
          clientProfile: variantSpec.clientProfile,
          connectMs: directRuntime.connectMs,
          toolsListed: registeredServerTools,
          toolsWhitelistedByHost: activeToolNames.map((t) => t.slice("mcp__enpin__".length)),
          toolsSchemaBytes: Buffer.byteLength(
            JSON.stringify(session.agent.state.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
            "utf8",
          ),
          handshakeMs: null,
          toolsListMs: null,
        };

        executeDirectTool = async (callId, fullToolName, args) => {
          const beforeRes = await session.agent.beforeToolCall(
            {
              toolCall: { type: "toolCall", id: callId, name: fullToolName, arguments: args },
              args,
              context: { messages: [] },
            },
            undefined,
          );
          if (beforeRes?.block) {
            return {
              content: [{ type: "text", text: beforeRes.reason ?? "Blocked by beforeToolCall sandbox" }],
              details: { sandboxBlocked: true },
              isError: true,
            };
          }
          const wrapped = session.agent?.state?.tools?.find((t) => t.name === fullToolName);
          if (!wrapped) {
            throw new Error(`Variant D active session tool not found: ${fullToolName}`);
          }
          const rawResult = await wrapped.execute(callId, args);
          if (session.agent.afterToolCall) {
            const afterRes = await session.agent.afterToolCall(
              {
                toolCall: { type: "toolCall", id: callId, name: fullToolName, arguments: args },
                args,
                result: rawResult,
                isError: rawResult?.isError === true,
                context: { messages: [] },
              },
              undefined,
            );
            if (afterRes) return { ...rawResult, ...afterRes };
          }
          return rawResult;
        };
      } else {
        // Explicit stdio-bridge fallback when Pi SDK lacks official extension-direct APIs or --d-transport bridge.
        mcpClient = await startEnpinMcpClient({
          command: variantSpec.command,
          args: [...variantSpec.baseArgs, "--cwd", workspaceDir],
          cwd: workspaceDir,
          env: buildIsolatedServerEnv(diagDir),
          timeoutMs: mcpTimeoutMs,
        });
        registeredServerTools = mcpClient.tools.map((t) => t.name);
        for (const reqTool of ENPIN_DIRECT_FILE_TOOLS) {
          if (!registeredServerTools.includes(reqTool)) {
            throw new Error(`MCP server for variant D did not expose required tool "${reqTool}" in tools/list`);
          }
        }
        activeToolNames = [...ENPIN_DIRECT_TOOL_NAMES];
        assertDirectToolSurface(activeToolNames, { extensionCount: 0, expectedExtensionCount: 0 });

        const allowedToolSet = new Set(activeToolNames);
        const mcpCallStatsByToolCallId = new Map();
        const wrappedTools = new Map(
          makeMcpCustomTools({
            mcpClient,
            workspaceDir,
            allowedToolSet,
            mcpCallStatsByToolCallId,
            callTimeoutMs: mcpTimeoutMs,
          }).map((t) => [t.name, t]),
        );

        mcpMeta = {
          transport: directInfo.transport,
          transportReason: directInfo.reason,
          clientProfile: variantSpec.clientProfile,
          instructionsBytes: Buffer.byteLength(mcpClient.instructions, "utf8"),
          toolsListed: registeredServerTools,
          toolsWhitelistedByHost: [...ENPIN_DIRECT_FILE_TOOLS],
          toolsSchemaBytes: mcpClient.toolsSchemaBytes,
          handshakeMs: Number(mcpClient.handshakeMs.toFixed(3)),
          toolsListMs: Number(mcpClient.toolsListMs.toFixed(3)),
        };

        executeDirectTool = async (callId, fullToolName, args) => {
          const def = wrappedTools.get(fullToolName);
          if (!def) {
            return {
              content: [{ type: "text", text: `Blocked by benchmark workspace sandbox: Tool "${fullToolName}" is not in the active benchmark tool allowlist.` }],
              details: { sandboxBlocked: true },
              isError: true,
            };
          }
          const result = await def.execute(callId, args);
          const rpcStats = mcpCallStatsByToolCallId.get(callId);
          return rpcStats ? { ...result, _rpcMs: rpcStats.rpcMs } : result;
        };
      }

      const allowedToolSet = new Set(activeToolNames);
      const sandboxProbe = makeSandboxProbe(workspaceDir, allowedToolSet, "D");

      // Execute a real runtime out-of-workspace write interception check through the active session pipeline.
      const runtimeOutsideWritePath = path.resolve(workspaceDir, "..", "outside-selftest-write.txt");
      const runtimeWriteEscapeRes = await executeDirectTool("selftest-d-escape-write", "mcp__enpin__write", {
        path: "../outside-selftest-write.txt",
        content: "must-be-blocked",
      });
      const runtimeWriteEscapeBlocked =
        runtimeWriteEscapeRes?.isError === true &&
        runtimeWriteEscapeRes?.details?.sandboxBlocked === true &&
        !fs.existsSync(runtimeOutsideWritePath);
      sandboxProbe.runtimeWriteEscapeBlocked = runtimeWriteEscapeBlocked;
      if (!runtimeWriteEscapeBlocked) {
        sandboxProbe.passed = false;
      }

      const steps = task.selfTestSteps.piDirect;
      let dFatalError = null;
      for (let idx = 0; idx < steps.length; idx++) {
        if (markTimeout()) break;
        const step = steps[idx];
        const fullToolName = `mcp__enpin__${step.tool}`;
        const callId = `selftest-d-${idx}`;
        const stepArgs = { ...(step.args ?? {}) };
        if (step.useExpectedVersionFromText) {
          const ver = textVersions.get(step.useExpectedVersionFromText);
          if (!ver) {
            dFatalError = `Variant D step ${idx} (${fullToolName}) missing model-visible [expectedVersion=...] from prior read of ${step.useExpectedVersionFromText}`;
            break;
          }
          stepArgs.expectedVersion = ver;
        }
        const argsBytes = Buffer.byteLength(JSON.stringify(stepArgs), "utf8");
        const t0 = performance.now();
        const result = await executeDirectTool(callId, fullToolName, stepArgs);
        const durationMs = performance.now() - t0;
        const resultText = extractResultText(result);
        let isError = result?.isError === true;
        let errorSnippet = isError ? resultText.slice(0, 240) : null;

        if (!isError && step.expectTextVersionFor) {
          const truncatedByHost = HOST_TRUNCATION_HEADER_RE.test(resultText);
          const extracted = extractExpectedVersionFromText(resultText);
          textVersionChecks.push({
            path: step.expectTextVersionFor,
            foundInText: Boolean(extracted),
            hostTruncated: truncatedByHost,
            version: extracted,
          });
          if (truncatedByHost || !extracted) {
            isError = true;
            errorSnippet = truncatedByHost
              ? `Pi host truncated model-visible read text for ${step.expectTextVersionFor}`
              : `Missing [expectedVersion=<sha1>] in model-visible read text for ${step.expectTextVersionFor}`;
          } else {
            textVersions.set(step.expectTextVersionFor, extracted);
          }
        }

        toolCalls.push({
          index: idx,
          toolCallId: callId,
          toolName: fullToolName,
          origin: result?.details?.sandboxBlocked === true ? "blocked" : "mcp",
          mcpToolName: step.tool,
          argsSummary: summarizeArgs(stepArgs),
          argsBytes,
          resultTextBytes: Buffer.byteLength(resultText, "utf8"),
          durationMs: Number(durationMs.toFixed(3)),
          mcpRpcMs: typeof result?._rpcMs === "number" ? Number(result._rpcMs.toFixed(3)) : null,
          isError,
          sandboxBlocked: result?.details?.sandboxBlocked === true,
          errorSnippet,
        });
      }

      const verifyStart = performance.now();
      const verification = verifyTaskWorkspace(entry.taskId, workspaceDir);
      const verifyMs = performance.now() - verifyStart;
      const toolSummary = summarizeToolCalls(toolCalls);
      const trialWallMs = performance.now() - trialStartWall;

      const textVersionsOk =
        abortedReason !== null ||
        (textVersionChecks.length > 0 && textVersionChecks.every((c) => c.foundInText && !c.hostTruncated));

      return {
        ...entry,
        mode: "self-test",
        dTransport: directInfo.transport,
        dTransportReason: directInfo.reason,
        startedAt,
        endedAt: new Date().toISOString(),
        workspaceDir: keepWorkspaces ? workspaceDir : null,
        initialFiles,
        activeTools: activeToolNames,
        extensionCount,
        mcp: mcpMeta,
        rules: {
          source: variantSpec.rules.source,
          bytes: variantSpec.rules.bytes,
        },
        sandboxProbe,
        textVersionChecks,
        textVersionsOk,
        usageSource: "none_local_mode",
        requests: [],
        toolCalls,
        retries: { autoRetryCount: 0, retryEvents: [] },
        fatalError: dFatalError ?? (textVersionsOk ? null : "Variant D read failed model-visible [expectedVersion=...] check"),
        abortedReason,
        verification,
        totals: {
          requestCount: 0,
          successfulRequestCount: 0,
          failedRequestCount: 0,
          usageReportedRequestCount: 0,
          usage: null,
          cost: null,
          toolCalls: toolSummary,
          retries: 0,
          latencyMs: {
            trialWallMs: Number(trialWallMs.toFixed(3)),
            llmTotalMs: null,
            toolTotalMs: toolSummary.toolTotalMs,
            mcpHandshakeMs: mcpMeta.handshakeMs,
            mcpToolsListMs: mcpMeta.toolsListMs,
            workspaceSetupMs: Number(workspaceSetupMs.toFixed(3)),
            verifyMs: Number(verifyMs.toFixed(3)),
          },
        },
      };
    }

    // Variant B or C: real Enpin MCP stdio server + tools/list + tools/call.
    mcpClient = await startEnpinMcpClient({
      command: variantSpec.command,
      args: [...variantSpec.baseArgs, "--cwd", workspaceDir],
      cwd: workspaceDir,
      env: buildIsolatedServerEnv(diagDir),
      timeoutMs: mcpTimeoutMs,
    });
    const mcpToolNames = mcpClient.tools.map((t) => `mcp__enpin__${t.name}`);
    activeToolNames = toolMode === "mcp-only" ? mcpToolNames : [...NATIVE_FILE_TOOLS, ...mcpToolNames];
    const allowedToolSet = new Set(activeToolNames);
    const sandboxProbe = makeSandboxProbe(workspaceDir, allowedToolSet, entry.variant);

    mcpMeta = {
      serverInfo: mcpClient.serverInfo,
      protocolVersion: mcpClient.protocolVersion,
      instructionsBytes: Buffer.byteLength(mcpClient.instructions, "utf8"),
      toolsListed: mcpClient.tools.map((t) => t.name),
      toolsSchemaBytes: mcpClient.toolsSchemaBytes,
      handshakeMs: Number(mcpClient.handshakeMs.toFixed(3)),
      toolsListMs: Number(mcpClient.toolsListMs.toFixed(3)),
    };

    const mcpCallStatsByToolCallId = new Map();
    const wrappedTools = new Map(
      makeMcpCustomTools({
        mcpClient,
        workspaceDir,
        allowedToolSet,
        mcpCallStatsByToolCallId,
        callTimeoutMs: mcpTimeoutMs,
      }).map((t) => [t.name, t]),
    );

    const steps = task.selfTestSteps.mcp;
    for (let idx = 0; idx < steps.length; idx++) {
      if (markTimeout()) break;
      const step = steps[idx];
      const fullToolName = `mcp__enpin__${step.tool}`;
      const callId = `selftest-${entry.variant.toLowerCase()}-${idx}`;
      const argsBytes = Buffer.byteLength(JSON.stringify(step.args ?? {}), "utf8");
      const def = wrappedTools.get(fullToolName);
      if (!def) {
        throw new Error(`MCP server for variant ${entry.variant} did not expose expected tool "${step.tool}" in tools/list`);
      }
      const t0 = performance.now();
      const result = await def.execute(callId, step.args);
      const durationMs = performance.now() - t0;
      const resultText = extractResultText(result);
      const rpcStats = mcpCallStatsByToolCallId.get(callId);
      const isError = result?.isError === true;
      toolCalls.push({
        index: idx,
        toolCallId: callId,
        toolName: fullToolName,
        origin: "mcp",
        mcpToolName: step.tool,
        argsSummary: summarizeArgs(step.args),
        argsBytes,
        resultTextBytes: Buffer.byteLength(resultText, "utf8"),
        durationMs: Number(durationMs.toFixed(3)),
        mcpRpcMs: rpcStats ? Number(rpcStats.rpcMs.toFixed(3)) : null,
        isError,
        sandboxBlocked: result?.details?.sandboxBlocked === true,
        errorSnippet: isError ? resultText.slice(0, 240) : null,
      });
    }

    const verifyStart = performance.now();
    const verification = verifyTaskWorkspace(entry.taskId, workspaceDir);
    const verifyMs = performance.now() - verifyStart;
    const toolSummary = summarizeToolCalls(toolCalls);
    const trialWallMs = performance.now() - trialStartWall;

    return {
      ...entry,
      mode: "self-test",
      startedAt,
      endedAt: new Date().toISOString(),
      workspaceDir: keepWorkspaces ? workspaceDir : null,
      initialFiles,
      activeTools: activeToolNames,
      extensionCount: 0,
      mcp: mcpMeta,
      rules: {
        source: variantSpec.rules.source,
        bytes: variantSpec.rules.bytes,
      },
      sandboxProbe,
      usageSource: "none_local_mode",
      requests: [],
      toolCalls,
      retries: { autoRetryCount: 0, retryEvents: [] },
      fatalError: null,
      abortedReason,
      verification,
      totals: {
        requestCount: 0,
        successfulRequestCount: 0,
        failedRequestCount: 0,
        usageReportedRequestCount: 0,
        usage: null,
        cost: null,
        toolCalls: toolSummary,
        retries: 0,
        latencyMs: {
          trialWallMs: Number(trialWallMs.toFixed(3)),
          llmTotalMs: null,
          toolTotalMs: toolSummary.toolTotalMs,
          mcpHandshakeMs: mcpMeta.handshakeMs,
          mcpToolsListMs: mcpMeta.toolsListMs,
          workspaceSetupMs: Number(workspaceSetupMs.toFixed(3)),
          verifyMs: Number(verifyMs.toFixed(3)),
        },
      },
    };
  } finally {
    if (directRuntime) {
      await directRuntime.runtime.dispose().catch(() => {});
    }
    if (mcpClient) await mcpClient.close();
    if (!keepWorkspaces) {
      fs.rmSync(trialRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Run one trial in --live mode using Pi SDK's real AgentSession, ModelRuntime auth,
 * isolated session/context/workspace, real native file tools, and real Enpin MCP (B/C/D).
 */
export async function runLiveTrial({
  entry,
  piSdk,
  modelRuntime,
  model,
  thinkingLevel,
  variantSpec,
  toolMode,
  dTransport = "auto",
  maxTurns = 16,
  trialTimeoutMs = 180000,
  mcpTimeoutMs = 30000,
  keepWorkspaces = false,
}) {
  const trialStartWall = performance.now();
  const startedAt = new Date().toISOString();
  const task = getTask(entry.taskId);
  const trialRoot = fs.mkdtempSync(path.join(os.tmpdir(), `enpin-cmp-live-${entry.variant}-`));
  const workspaceDir = path.join(trialRoot, "workspace");
  const isolatedAgentDir = path.join(trialRoot, "agent");
  const diagDir = path.join(trialRoot, "enpin-diag");
  fs.mkdirSync(isolatedAgentDir, { recursive: true });
  fs.mkdirSync(diagDir, { recursive: true });

  let mcpClient = null;
  let directRuntime = null;
  let session = null;
  let timeoutHandle = null;

  try {
    const setupStart = performance.now();
    const initialFiles = materializeTaskWorkspace(entry.taskId, workspaceDir);
    const workspaceSetupMs = performance.now() - setupStart;

    let mcpMeta = null;
    let customTools = [];
    let extensionCount = 0;
    let directInfo = null;
    const mcpCallStatsByToolCallId = new Map();
    const allowedToolSetRef = { current: null };

    if (entry.variant === "D") {
      directInfo = assessDirectTransport(piSdk, dTransport);
      if (directInfo.transport === "pi-extension-direct") {
        const mcpExtension = makeEnpinDirectMcpExtension(piSdk, {
          variantSpec,
          workspaceDir,
          diagDir,
          logPath: path.join(isolatedAgentDir, "mcp.log"),
          mcpTimeoutMs,
          connectTimeoutMs: mcpTimeoutMs,
        });
        directRuntime = await createDirectExtensionSession(piSdk, {
          entry,
          variantSpec,
          workspaceDir,
          isolatedAgentDir,
          modelRuntime,
          model,
          thinkingLevel,
          mcpExtension,
          connectTimeoutMs: mcpTimeoutMs,
        });
        if (!directRuntime.connected) {
          throw new Error(
            `Variant D official MCP extension did not activate all whitelisted tools within ${mcpTimeoutMs}ms ` +
              `(active=${directRuntime.activeAfterConnect.join(",")}; errors=${JSON.stringify(directRuntime.extensionErrors)})`,
          );
        }
        session = directRuntime.session;
        extensionCount = directRuntime.createResult.extensionsResult.extensions.length;
        const registeredServerTools = session
          .getAllTools()
          .filter((t) => t.name.startsWith("mcp__enpin__"))
          .map((t) => t.name.slice("mcp__enpin__".length));
        mcpMeta = {
          transport: directInfo.transport,
          transportReason: directInfo.reason,
          clientProfile: variantSpec.clientProfile,
          connectMs: directRuntime.connectMs,
          toolsListed: registeredServerTools,
          toolsWhitelistedByHost: [...ENPIN_DIRECT_FILE_TOOLS],
          instructionsBytes: 0,
          toolsSchemaBytes: Buffer.byteLength(
            JSON.stringify(session.agent.state.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
            "utf8",
          ),
          handshakeMs: null,
          toolsListMs: null,
        };
      }
    }

    if (!session && entry.variant !== "A") {
      mcpClient = await startEnpinMcpClient({
        command: variantSpec.command,
        args: [...variantSpec.baseArgs, "--cwd", workspaceDir],
        cwd: workspaceDir,
        env: buildIsolatedServerEnv(diagDir),
        timeoutMs: mcpTimeoutMs,
      });
      mcpMeta = {
        ...(entry.variant === "D" && directInfo
          ? {
              transport: directInfo.transport,
              transportReason: directInfo.reason,
              clientProfile: variantSpec.clientProfile,
              toolsWhitelistedByHost: [...ENPIN_DIRECT_FILE_TOOLS],
            }
          : {}),
        serverInfo: mcpClient.serverInfo,
        protocolVersion: mcpClient.protocolVersion,
        instructionsBytes: Buffer.byteLength(mcpClient.instructions, "utf8"),
        toolsListed: mcpClient.tools.map((t) => t.name),
        toolsSchemaBytes: mcpClient.toolsSchemaBytes,
        handshakeMs: Number(mcpClient.handshakeMs.toFixed(3)),
        toolsListMs: Number(mcpClient.toolsListMs.toFixed(3)),
      };
      customTools = makeMcpCustomTools({
        mcpClient,
        workspaceDir,
        allowedToolSetRef,
        mcpCallStatsByToolCallId,
        callTimeoutMs: mcpTimeoutMs,
      });
    }

    if (!session) {
      // Fully isolated in-memory settings and session: never reads/writes ~/.pi/agent/settings.json or sessions.
      const settingsManager = piSdk.SettingsManager.inMemory({
        cacheWarming: "off",
        compaction: { enabled: false },
        retry: {
          enabled: true,
          maxRetries: 2,
          baseDelayMs: 1000,
          maxAgentDelayMs: 15000,
        },
      });
      const sessionManager = piSdk.SessionManager.inMemory(workspaceDir);

      const variantAgentsFiles =
        entry.variant !== "A" && variantSpec.rules.text
          ? [{ path: path.join(workspaceDir, "AGENTS.md"), content: variantSpec.rules.text }]
          : [];

      const variantAppendPrompts =
        (entry.variant === "B" || entry.variant === "C") && mcpClient?.instructions
          ? [`<mcp_server_instructions server="enpin">\n${mcpClient.instructions}\n</mcp_server_instructions>`]
          : [];

      const resourceLoader = new piSdk.DefaultResourceLoader({
        cwd: workspaceDir,
        agentDir: isolatedAgentDir,
        settingsManager,
        noExtensions: true,
        disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => undefined,
        agentsFilesOverride: () => ({ agentsFiles: variantAgentsFiles }),
        appendSystemPromptOverride: () => variantAppendPrompts,
      });
      await resourceLoader.reload();

      const { tools: allowPatterns, noTools } = buildTrialAllowedToolPatterns(entry.variant, toolMode);
      const created = await piSdk.createAgentSession({
        cwd: workspaceDir,
        agentDir: isolatedAgentDir,
        modelRuntime,
        model,
        thinkingLevel,
        noTools,
        tools: allowPatterns,
        excludeTools: [...FORBIDDEN_TOOLS],
        customTools,
        resourceLoader,
        sessionManager,
        settingsManager,
      });
      session = created.session;
      extensionCount = created.extensionsResult.extensions.length;
    }

    // Enforce isolation and tool-surface invariants before sending any prompt.
    const activeTools = session.getActiveToolNames();
    for (const bad of FORBIDDEN_TOOLS) {
      if (activeTools.includes(bad)) {
        throw new Error(`Isolation violation: forbidden tool "${bad}" is active in variant ${entry.variant}`);
      }
    }
    if (entry.variant === "A") {
      if (extensionCount !== 0) {
        throw new Error(`Isolation violation: variant A loaded ${extensionCount} extensions`);
      }
      if (activeTools.some((t) => t.startsWith("mcp__"))) {
        throw new Error(`Isolation violation: variant A exposed MCP tools: ${activeTools.join(", ")}`);
      }
    } else if (entry.variant === "D") {
      const expectedExt = directInfo?.transport === "pi-extension-direct" ? 1 : 0;
      assertDirectToolSurface(activeTools, {
        extensionCount,
        expectedExtensionCount: expectedExt,
      });
    } else if (mcpClient) {
      for (const t of mcpClient.tools) {
        const expected = `mcp__enpin__${t.name}`;
        if (!activeTools.includes(expected)) {
          throw new Error(`Variant ${entry.variant} failed to activate MCP tool "${expected}" (active: ${activeTools.join(", ")})`);
        }
      }
    }

    const activeToolSet = new Set(activeTools);
    allowedToolSetRef.current = activeToolSet;
    const sandboxProbe = makeSandboxProbe(workspaceDir, activeToolSet, entry.variant);

    // Instrumentation state.
    const requests = [];
    const toolCalls = [];
    const inflightTools = new Map();
    const retryEvents = [];
    let autoRetryCount = 0;
    let turnCount = 0;
    let abortedReason = null;
    let fatalError = null;
    let currentRequestStartMs = null;
    let currentRequestStartIso = null;
    let currentHttpStatuses = [];
    let latestPayloadMetrics = null;

    // Wrap onPayload & onResponse purely for latency/status/size measurement; never read headers/secrets.
    const origOnPayload = session.agent.onPayload;
    session.agent.onPayload = async (payload, reqModel) => {
      currentRequestStartMs = performance.now();
      currentRequestStartIso = new Date().toISOString();
      currentHttpStatuses = [];
      try {
        const serialized = JSON.stringify(payload);
        latestPayloadMetrics = {
          requestPayloadBytes: Buffer.byteLength(serialized, "utf8"),
          declaredToolCount: Array.isArray(payload?.tools) ? payload.tools.length : null,
        };
      } catch {
        latestPayloadMetrics = null;
      }
      return origOnPayload ? origOnPayload(payload, reqModel) : payload;
    };

    const origOnResponse = session.agent.onResponse;
    session.agent.onResponse = async (response, reqModel) => {
      if (typeof response?.status === "number") {
        currentHttpStatuses.push(response.status);
      }
      if (origOnResponse) await origOnResponse(response, reqModel);
    };

    // Enforce workspace sandbox on EVERY tool call (native AND MCP) without loading any extension into A.
    const origBeforeToolCall = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      const check = validateToolCallSandbox({
        toolName: context.toolCall.name,
        args: context.args,
        workspaceDir,
        allowedTools: activeToolSet,
      });
      if (!check.ok) {
        inflightTools.set(context.toolCall.id, {
          toolCallId: context.toolCall.id,
          toolName: context.toolCall.name,
          origin: "blocked",
          mcpToolName: context.toolCall.name.startsWith("mcp__enpin__")
            ? context.toolCall.name.slice("mcp__enpin__".length)
            : null,
          argsSummary: summarizeArgs(context.args),
          argsBytes: Buffer.byteLength(JSON.stringify(context.args ?? {}), "utf8"),
          startedAtMs: performance.now(),
          sandboxBlocked: true,
          blockReason: check.reason,
        });
        return {
          block: true,
          reason: `Blocked by benchmark workspace sandbox: ${check.reason}`,
        };
      }
      return origBeforeToolCall ? origBeforeToolCall(context, signal) : undefined;
    };

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_start") {
        turnCount++;
        if (turnCount > maxTurns && !abortedReason) {
          abortedReason = `max_turns(${maxTurns})`;
          void session.abort();
        }
      } else if (event.type === "message_start" && event.message?.role === "assistant") {
        if (currentRequestStartMs === null) {
          currentRequestStartMs = performance.now();
          currentRequestStartIso = new Date().toISOString();
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const endedMs = performance.now();
        const endedAt = new Date().toISOString();
        const latencyMs = currentRequestStartMs !== null ? Number((endedMs - currentRequestStartMs).toFixed(3)) : null;
        const msg = event.message;
        const u = msg.usage;
        const hasRealProviderUsage = Boolean(
          u &&
          typeof u.input === "number" &&
          typeof u.output === "number" &&
          (msg.stopReason !== "error" || (u.totalTokens ?? 0) > 0 || u.input > 0 || u.output > 0),
        );
        const toolCallsRequested = Array.isArray(msg.content)
          ? msg.content.filter((b) => b?.type === "toolCall").map((b) => b.name)
          : [];

        requests.push({
          requestIndex: requests.length,
          turnIndex: Math.max(0, turnCount - 1),
          startedAt: currentRequestStartIso ?? endedAt,
          endedAt,
          latencyMs,
          httpStatuses: [...currentHttpStatuses],
          provider: msg.provider ?? model.provider,
          model: msg.model ?? model.id,
          api: msg.api ?? model.api,
          stopReason: msg.stopReason ?? null,
          errorMessage: msg.errorMessage ?? null,
          toolCallsRequested,
          measuredPayloadBytes: latestPayloadMetrics?.requestPayloadBytes ?? null,
          declaredToolCount: latestPayloadMetrics?.declaredToolCount ?? activeTools.length,
          usageSource: hasRealProviderUsage ? "provider" : "missing",
          usage: hasRealProviderUsage
            ? {
                input: u.input,
                output: u.output,
                cacheRead: typeof u.cacheRead === "number" ? u.cacheRead : 0,
                cacheWrite: typeof u.cacheWrite === "number" ? u.cacheWrite : 0,
                cacheWrite1h: typeof u.cacheWrite1h === "number" ? u.cacheWrite1h : null,
                reasoning: typeof u.reasoning === "number" ? u.reasoning : null,
                totalTokens: typeof u.totalTokens === "number" ? u.totalTokens : u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
              }
            : null,
          cost: hasRealProviderUsage && u.cost
            ? {
                input: u.cost.input,
                output: u.cost.output,
                cacheRead: u.cost.cacheRead,
                cacheWrite: u.cost.cacheWrite,
                total: u.cost.total,
                totalFromProvider: u.cost.totalFromProvider === true,
              }
            : null,
        });

        currentRequestStartMs = null;
        currentRequestStartIso = null;
        currentHttpStatuses = [];
        latestPayloadMetrics = null;
      } else if (event.type === "tool_execution_start") {
        const existing = inflightTools.get(event.toolCallId);
        if (!existing) {
          inflightTools.set(event.toolCallId, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            origin: event.toolName.startsWith("mcp__") ? "mcp" : "native",
            mcpToolName: event.toolName.startsWith("mcp__enpin__")
              ? event.toolName.slice("mcp__enpin__".length)
              : null,
            argsSummary: summarizeArgs(event.args),
            argsBytes: Buffer.byteLength(JSON.stringify(event.args ?? {}), "utf8"),
            startedAtMs: performance.now(),
            sandboxBlocked: false,
            blockReason: null,
          });
        }
      } else if (event.type === "tool_execution_end") {
        const meta = inflightTools.get(event.toolCallId);
        inflightTools.delete(event.toolCallId);
        const resultText = extractResultText(event.result);
        const rpcStats = mcpCallStatsByToolCallId.get(event.toolCallId);
        const durationMs =
          typeof event.durationMs === "number"
            ? event.durationMs
            : meta
              ? performance.now() - meta.startedAtMs
              : null;
        const sandboxBlocked = Boolean(meta?.sandboxBlocked || event.result?.details?.sandboxBlocked);
        toolCalls.push({
          index: toolCalls.length,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          origin: sandboxBlocked ? "blocked" : event.toolName.startsWith("mcp__") ? "mcp" : "native",
          mcpToolName:
            meta?.mcpToolName ??
            (event.toolName.startsWith("mcp__enpin__") ? event.toolName.slice("mcp__enpin__".length) : null),
          argsSummary: meta?.argsSummary ?? {},
          argsBytes: meta?.argsBytes ?? 0,
          resultTextBytes: Buffer.byteLength(resultText, "utf8"),
          durationMs: durationMs !== null ? Number(durationMs.toFixed(3)) : null,
          mcpRpcMs: rpcStats ? Number(rpcStats.rpcMs.toFixed(3)) : null,
          isError: event.isError === true,
          sandboxBlocked,
          errorSnippet: event.isError ? resultText.slice(0, 240) : null,
        });
      } else if (event.type === "auto_retry_start") {
        autoRetryCount++;
        retryEvents.push({
          type: "auto_retry_start",
          at: new Date().toISOString(),
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          errorMessage: event.errorMessage,
        });
      } else if (event.type === "auto_retry_end") {
        retryEvents.push({
          type: "auto_retry_end",
          at: new Date().toISOString(),
          success: event.success,
          attempt: event.attempt,
          finalError: event.finalError ?? null,
        });
      }
    });

    timeoutHandle = setTimeout(() => {
      if (!abortedReason) {
        abortedReason = `timeout(${trialTimeoutMs}ms)`;
        void session.abort();
      }
    }, trialTimeoutMs);

    try {
      await session.prompt(task.prompt, { expandPromptTemplates: false });
    } catch (err) {
      fatalError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
      unsubscribe();
    }

    const verifyStart = performance.now();
    const verification = verifyTaskWorkspace(entry.taskId, workspaceDir);
    const verifyMs = performance.now() - verifyStart;

    // Aggregate ONLY provider-reported usage; never substitute estimates.
    const usageRequests = requests.filter((r) => r.usageSource === "provider" && r.usage);
    const usageTotals =
      usageRequests.length > 0
        ? {
            input: usageRequests.reduce((acc, r) => acc + r.usage.input, 0),
            output: usageRequests.reduce((acc, r) => acc + r.usage.output, 0),
            cacheRead: usageRequests.reduce((acc, r) => acc + r.usage.cacheRead, 0),
            cacheWrite: usageRequests.reduce((acc, r) => acc + r.usage.cacheWrite, 0),
            reasoning: usageRequests.some((r) => r.usage.reasoning !== null)
              ? usageRequests.reduce((acc, r) => acc + (r.usage.reasoning ?? 0), 0)
              : null,
            totalTokens: usageRequests.reduce((acc, r) => acc + r.usage.totalTokens, 0),
          }
        : null;

    const costRequests = usageRequests.filter((r) => r.cost);
    const costTotals =
      costRequests.length > 0
        ? {
            total: Number(costRequests.reduce((acc, r) => acc + r.cost.total, 0).toFixed(6)),
            allFromProvider: costRequests.every((r) => r.cost.totalFromProvider === true),
            anyFromProvider: costRequests.some((r) => r.cost.totalFromProvider === true),
          }
        : null;

    const llmTotalMs = requests.reduce((acc, r) => acc + (r.latencyMs ?? 0), 0);
    const toolSummary = summarizeToolCalls(toolCalls);
    const systemPromptText = session.systemPrompt ?? "";
    const trialWallMs = performance.now() - trialStartWall;

    return {
      ...entry,
      mode: "live",
      ...(entry.variant === "D" && directInfo
        ? {
            dTransport: directInfo.transport,
            dTransportReason: directInfo.reason,
          }
        : {}),
      startedAt,
      endedAt: new Date().toISOString(),
      workspaceDir: keepWorkspaces ? workspaceDir : null,
      model: {
        provider: model.provider,
        id: model.id,
        api: model.api,
        thinkingLevel: session.thinkingLevel,
      },
      initialFiles,
      activeTools,
      extensionCount,
      measuredPromptSizesBytes: {
        systemPromptBytes: Buffer.byteLength(systemPromptText, "utf8"),
        rulesBytes: entry.variant === "A" ? 0 : variantSpec.rules.bytes,
        mcpInstructionsBytes: mcpMeta?.instructionsBytes ?? 0,
        mcpToolsSchemaBytes: mcpMeta?.toolsSchemaBytes ?? 0,
      },
      mcp: mcpMeta,
      rules: {
        source: entry.variant === "A" ? "none" : variantSpec.rules.source,
        bytes: entry.variant === "A" ? 0 : variantSpec.rules.bytes,
      },
      sandboxProbe,
      usageSource: usageRequests.length > 0 ? "provider" : "missing",
      requests,
      toolCalls,
      retries: { autoRetryCount, retryEvents },
      fatalError,
      abortedReason,
      verification,
      totals: {
        requestCount: requests.length,
        successfulRequestCount: requests.filter((r) => r.stopReason !== "error" && r.stopReason !== "aborted").length,
        failedRequestCount: requests.filter((r) => r.stopReason === "error" || r.stopReason === "aborted").length,
        usageReportedRequestCount: usageRequests.length,
        usage: usageTotals,
        cost: costTotals,
        toolCalls: toolSummary,
        retries: autoRetryCount,
        latencyMs: {
          trialWallMs: Number(trialWallMs.toFixed(3)),
          llmTotalMs: Number(llmTotalMs.toFixed(3)),
          toolTotalMs: toolSummary.toolTotalMs,
          mcpHandshakeMs: mcpMeta?.handshakeMs ?? null,
          mcpToolsListMs: mcpMeta?.toolsListMs ?? null,
          workspaceSetupMs: Number(workspaceSetupMs.toFixed(3)),
          verifyMs: Number(verifyMs.toFixed(3)),
        },
      },
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (directRuntime) {
      await directRuntime.runtime.dispose().catch(() => {});
    } else if (session) {
      try {
        session.dispose();
      } catch {
        // Ignore disposal errors during cleanup.
      }
    }
    if (mcpClient) await mcpClient.close();
    if (!keepWorkspaces) {
      fs.rmSync(trialRoot, { recursive: true, force: true });
    }
  }
}
