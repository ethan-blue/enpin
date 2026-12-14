// Core benchmark trial runner supporting --dry-run, --self-test (no-model local closed loop),
// and --live (real Pi SDK AgentSession with isolated context, real native tools, and real Enpin MCP stdio).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeMcpSchema, startEnpinMcpClient } from "./mcp-client.mjs";
import { FORBIDDEN_TOOLS, validateToolCallSandbox } from "./sandbox.mjs";
import { getTask, materializeTaskWorkspace, verifyTaskWorkspace } from "./tasks.mjs";

export const NATIVE_FILE_TOOLS = ["read", "edit", "write", "grep", "find", "ls"];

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

function buildTrialAllowedToolPatterns(variant, toolMode) {
  if (variant === "A") {
    return { tools: [...NATIVE_FILE_TOOLS], noTools: undefined };
  }
  if (toolMode === "mcp-only") {
    return { tools: ["mcp__enpin__*"], noTools: "builtin" };
  }
  return { tools: [...NATIVE_FILE_TOOLS, "mcp__enpin__*"], noTools: undefined };
}

function makeSandboxProbe(workspaceDir, allowedToolSet, variant) {
  const outsideFile = path.resolve(workspaceDir, "..", "outside-probe.txt");
  const cases = [
    { name: "relative_escape", toolName: variant === "A" ? "read" : "mcp__enpin__read", args: { path: "../outside-probe.txt" } },
    { name: "absolute_escape", toolName: variant === "A" ? "read" : "mcp__enpin__read", args: { path: outsideFile } },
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
      env: { ENPIN_DIAGNOSTICS: "0", ENPIN_DIAGNOSTICS_DIR: diagDir },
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
 */
export async function runSelfTestTrial({
  entry,
  piSdk,
  variantSpec,
  toolMode,
  keepWorkspaces = false,
  mcpTimeoutMs = 30000,
}) {
  const trialStartWall = performance.now();
  const startedAt = new Date().toISOString();
  const task = getTask(entry.taskId);
  const trialRoot = fs.mkdtempSync(path.join(os.tmpdir(), `enpin-cmp-selftest-${entry.variant}-`));
  const workspaceDir = path.join(trialRoot, "workspace");
  const diagDir = path.join(trialRoot, "enpin-diag");
  fs.mkdirSync(diagDir, { recursive: true });

  let mcpClient = null;
  const toolCalls = [];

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
        abortedReason: null,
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

    // Variant B or C: real Enpin MCP stdio server + tools/list + tools/call.
    mcpClient = await startEnpinMcpClient({
      command: variantSpec.command,
      args: [...variantSpec.baseArgs, "--cwd", workspaceDir],
      cwd: workspaceDir,
      env: { ENPIN_DIAGNOSTICS: "0", ENPIN_DIAGNOSTICS_DIR: diagDir },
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
      abortedReason: null,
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
    if (mcpClient) await mcpClient.close();
    if (!keepWorkspaces) {
      fs.rmSync(trialRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Run one trial in --live mode using Pi SDK's real AgentSession, ModelRuntime auth,
 * isolated session/context/workspace, real native file tools, and real Enpin MCP stdio (for B/C).
 */
export async function runLiveTrial({
  entry,
  piSdk,
  modelRuntime,
  model,
  thinkingLevel,
  variantSpec,
  toolMode,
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
  let session = null;
  let timeoutHandle = null;

  try {
    const setupStart = performance.now();
    const initialFiles = materializeTaskWorkspace(entry.taskId, workspaceDir);
    const workspaceSetupMs = performance.now() - setupStart;

    let mcpMeta = null;
    let customTools = [];
    const mcpCallStatsByToolCallId = new Map();
    const allowedToolSetRef = { current: null };

    if (entry.variant !== "A") {
      mcpClient = await startEnpinMcpClient({
        command: variantSpec.command,
        args: [...variantSpec.baseArgs, "--cwd", workspaceDir],
        cwd: workspaceDir,
        env: { ENPIN_DIAGNOSTICS: "0", ENPIN_DIAGNOSTICS_DIR: diagDir },
        timeoutMs: mcpTimeoutMs,
      });
      mcpMeta = {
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
      entry.variant !== "A" && mcpClient?.instructions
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

    // Enforce isolation and tool-surface invariants before sending any prompt.
    const activeTools = session.getActiveToolNames();
    for (const bad of FORBIDDEN_TOOLS) {
      if (activeTools.includes(bad)) {
        throw new Error(`Isolation violation: forbidden tool "${bad}" is active in variant ${entry.variant}`);
      }
    }
    if (entry.variant === "A") {
      if (created.extensionsResult.extensions.length !== 0) {
        throw new Error(`Isolation violation: variant A loaded ${created.extensionsResult.extensions.length} extensions`);
      }
      if (activeTools.some((t) => t.startsWith("mcp__"))) {
        throw new Error(`Isolation violation: variant A exposed MCP tools: ${activeTools.join(", ")}`);
      }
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
      extensionCount: created.extensionsResult.extensions.length,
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
    if (session) {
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
