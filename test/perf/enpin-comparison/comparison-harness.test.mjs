// Independent unit & integration tests for the enpin-comparison A/B/C/D benchmark harness.
// Runs standalone via `node --test test/perf/enpin-comparison/comparison-harness.test.mjs` with zero network/model calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadPiSdk, PI_DIRECT_VERSION_RULES_BLOCK, resolveEnpinVariant } from "./resolve-env.mjs";
import {
  assessDirectTransport,
  assertDirectToolSurface,
  buildSchedule,
  buildTrialAllowedToolPatterns,
  ENPIN_DIRECT_FILE_TOOLS,
  ENPIN_DIRECT_TOOL_NAMES,
  extractExpectedVersionFromText,
  NATIVE_FILE_TOOLS,
  probeEnpinVariantMcp,
  runSelfTestTrial,
} from "./runner.mjs";
import { classifyTrialValidity, formatSummaryMarkdown, summarizeTrials } from "./summarize.mjs";
import { ALL_TASK_IDS } from "./tasks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const RUN_MJS = path.join(HERE, "run.mjs");

test("buildSchedule interleaves A,B,C,D across tasks and rounds evenly", () => {
  const schedule = buildSchedule({
    variants: ["A", "B", "C", "D"],
    tasks: ALL_TASK_IDS,
    rounds: 4,
    order: "interleaved",
  });
  assert.equal(schedule.length, 4 * ALL_TASK_IDS.length * 4);

  // Across 4 rounds, each task sees each variant in each position [0..3] exactly once.
  for (const taskId of ALL_TASK_IDS) {
    const posCounts = { A: [0, 0, 0, 0], B: [0, 0, 0, 0], C: [0, 0, 0, 0], D: [0, 0, 0, 0] };
    for (const entry of schedule.filter((e) => e.taskId === taskId)) {
      posCounts[entry.variant][entry.positionInTaskBlock]++;
    }
    for (const v of ["A", "B", "C", "D"]) {
      assert.deepEqual(posCounts[v], [1, 1, 1, 1], `Expected balanced Latin-square positions for ${taskId}/${v}`);
    }
  }
});

test("buildTrialAllowedToolPatterns keeps A/B/C defaults and restricts D to Enpin direct file tools", () => {
  assert.deepEqual(buildTrialAllowedToolPatterns("A", "coexist"), {
    tools: NATIVE_FILE_TOOLS,
    noTools: undefined,
  });
  assert.deepEqual(buildTrialAllowedToolPatterns("B", "coexist"), {
    tools: [...NATIVE_FILE_TOOLS, "mcp__enpin__*"],
    noTools: undefined,
  });
  assert.deepEqual(buildTrialAllowedToolPatterns("C", "mcp-only"), {
    tools: ["mcp__enpin__*"],
    noTools: "builtin",
  });
  assert.deepEqual(buildTrialAllowedToolPatterns("D", "coexist"), {
    tools: ENPIN_DIRECT_TOOL_NAMES,
    noTools: "builtin",
  });
});

test("assessDirectTransport selects extension-direct on 1.10.0 and stdio-bridge fallback on older SDK", () => {
  const oldSdk = { createMcpExtension: () => {}, SettingsManager: {}, SessionManager: {}, DefaultResourceLoader: {} };
  const autoFallback = assessDirectTransport(oldSdk, "auto");
  assert.equal(autoFallback.transport, "stdio-bridge");
  assert.match(autoFallback.reason, /stdio bridge/i);

  assert.throws(() => assessDirectTransport(oldSdk, "extension"), /requires Pi SDK APIs/);

  const fullSdk = {
    createAgentSessionRuntime: () => {},
    createAgentSessionServices: () => {},
    createAgentSessionFromServices: () => {},
    createMcpExtension: () => {},
    DefaultResourceLoader: () => {},
    SettingsManager: () => {},
    SessionManager: () => {},
  };
  assert.equal(assessDirectTransport(fullSdk, "auto").transport, "pi-extension-direct");
  assert.equal(assessDirectTransport(fullSdk, "bridge").transport, "stdio-bridge");
});

test("assertDirectToolSurface blocks native duplication, forbidden tools, and non-whitelisted MCP tools", () => {
  assert.doesNotThrow(() => assertDirectToolSurface(ENPIN_DIRECT_TOOL_NAMES, { extensionCount: 1, expectedExtensionCount: 1 }));
  assert.throws(() => assertDirectToolSurface([...ENPIN_DIRECT_TOOL_NAMES, "read"], { extensionCount: 1 }), /non-whitelisted|native/);
  assert.throws(() => assertDirectToolSurface([...ENPIN_DIRECT_TOOL_NAMES, "mcp__enpin__patch"], { extensionCount: 1 }), /non-whitelisted/);
  assert.throws(() => assertDirectToolSurface([...ENPIN_DIRECT_TOOL_NAMES, "bash"], { extensionCount: 1 }), /forbidden/);
  assert.throws(() => assertDirectToolSurface(ENPIN_DIRECT_TOOL_NAMES.slice(0, 3), { extensionCount: 1 }), /failed to activate/);
  assert.throws(() => assertDirectToolSurface(ENPIN_DIRECT_TOOL_NAMES, { extensionCount: 2, expectedExtensionCount: 1 }), /extensions/);
});

test("resolveEnpinVariant('D') uses --client pi, candidate fallback, and concise accurate version rules", async () => {
  const spec = await resolveEnpinVariant("D", {
    candidatePath: REPO_ROOT,
    mcpEngine: "node",
    rulesMode: "host-rules",
  });
  assert.equal(spec.clientProfile, "pi");
  assert.ok(spec.baseArgs.includes("--client") && spec.baseArgs.includes("pi"));
  assert.equal(spec.resolutionSource, "candidate");
  assert.equal(spec.rules.source, "pi-direct-version-rules");
  assert.equal(spec.rules.text, PI_DIRECT_VERSION_RULES_BLOCK);
  assert.match(spec.rules.text, /mcp__enpin__read/);
  assert.match(spec.rules.text, /expectedVersion/);
  assert.doesNotMatch(spec.rules.text, /\bpatch\b|\bcheck\b|\bfix\b/);

  const noRulesSpec = await resolveEnpinVariant("D", {
    candidatePath: REPO_ROOT,
    mcpEngine: "node",
    rulesMode: "none",
  });
  assert.equal(noRulesSpec.rules.bytes, 0);
  assert.equal(noRulesSpec.rules.text, "");
});

test("extractExpectedVersionFromText reads visible text only", () => {
  assert.equal(
    extractExpectedVersionFromText("[GBK CRLF]\n[expectedVersion=0123456789abcdef0123456789abcdef01234567]\nint x = 1;"),
    "0123456789abcdef0123456789abcdef01234567",
  );
  assert.equal(extractExpectedVersionFromText("[GBK CRLF]\nint x = 1;"), null);
  assert.equal(extractExpectedVersionFromText(null), null);
});

test("Variant D self-test passes with Pi SDK 1.10.0 extension-direct across mixed-encoding and cross-file tasks", async (t) => {
  const loaded = await loadPiSdk();
  const piSdk = loaded.mod;
  const directCheck = assessDirectTransport(piSdk, "auto");
  if (directCheck.transport !== "pi-extension-direct") {
    t.skip(`Pi SDK >= 1.10.0 not installed globally (found ${loaded.version} via ${loaded.source})`);
    return;
  }

  const variantSpec = await resolveEnpinVariant("D", {
    candidatePath: REPO_ROOT,
    mcpEngine: "node",
    rulesMode: "host-rules",
    clientProfile: "pi",
  });

  const probe = await probeEnpinVariantMcp(variantSpec);
  assert.ok(probe.tools.includes("patch"), "Server tools/list must remain un-trimmed");
  assert.ok(probe.tools.includes("check"), "Server tools/list must remain un-trimmed");
  assert.ok(probe.tools.includes("fix"), "Server tools/list must remain un-trimmed");

  for (const taskId of ALL_TASK_IDS) {
    const trial = await runSelfTestTrial({
      entry: { trialIndex: 0, round: 1, taskId, variant: "D", positionInTaskBlock: 0, taskBlockOrder: ["D"] },
      piSdk,
      variantSpec,
      toolMode: "coexist",
      dTransport: "auto",
    });
    assert.equal(trial.dTransport, "pi-extension-direct");
    assert.equal(trial.extensionCount, 1);
    assert.deepEqual([...trial.activeTools].sort(), [...ENPIN_DIRECT_TOOL_NAMES].sort());
    assert.deepEqual([...trial.mcp.toolsListed].sort(), [...ENPIN_DIRECT_FILE_TOOLS].sort());
    assert.deepEqual(trial.mcp.toolsWhitelistedByHost.sort(), [...ENPIN_DIRECT_FILE_TOOLS].sort());
    assert.equal(trial.sandboxProbe.passed, true, `Sandbox probe failed on ${taskId}`);
    assert.equal(trial.sandboxProbe.runtimeWriteEscapeBlocked, true, `Runtime out-of-workspace write must be blocked on ${taskId}`);
    assert.equal(trial.textVersionsOk, true, `Model-visible text version check failed on ${taskId}`);
    assert.equal(trial.fatalError, null, `Unexpected fatalError on ${taskId}: ${trial.fatalError}`);
    assert.equal(trial.verification.passed, true, `Verification failed on ${taskId}`);
    assert.equal(trial.verification.exactBytesAllMatch, true);
    assert.equal(trial.verification.encodingAllPreserved, true);
    assert.equal(trial.verification.eolAllPreserved, true);
  }
});

test("Variant D self-test supports explicit stdio-bridge fallback and fails if text lacks expectedVersion", async () => {
  const loaded = await loadPiSdk();
  const piSdk = loaded.mod;
  const candidateSpec = await resolveEnpinVariant("D", {
    candidatePath: REPO_ROOT,
    mcpEngine: "node",
    rulesMode: "host-rules",
    clientProfile: "pi",
  });

  const bridgeTrial = await runSelfTestTrial({
    entry: { trialIndex: 0, round: 1, taskId: "cross-file-change", variant: "D", positionInTaskBlock: 0, taskBlockOrder: ["D"] },
    piSdk,
    variantSpec: candidateSpec,
    toolMode: "coexist",
    dTransport: "bridge",
  });
  assert.equal(bridgeTrial.dTransport, "stdio-bridge");
  assert.equal(bridgeTrial.extensionCount, 0);
  assert.deepEqual([...bridgeTrial.activeTools].sort(), [...ENPIN_DIRECT_TOOL_NAMES].sort());
  assert.equal(bridgeTrial.sandboxProbe.passed, true);
  assert.equal(bridgeTrial.sandboxProbe.runtimeWriteEscapeBlocked, true);
  assert.equal(bridgeTrial.textVersionsOk, true);
  assert.equal(bridgeTrial.verification.passed, true);

  // Negative check: if globally installed enpin 0.3.1 is present (which omits [expectedVersion=...] in --client pi text),
  // Variant D MUST fail rather than reading hidden structuredContent/meta.
  let baseline031 = null;
  try {
    baseline031 = await resolveEnpinVariant("B", { mcpEngine: "node", clientProfile: "pi" });
  } catch {
    baseline031 = null;
  }
  if (baseline031 && baseline031.packageVersion === "0.3.1") {
    const negTrial = await runSelfTestTrial({
      entry: { trialIndex: 0, round: 1, taskId: "simple-utf8", variant: "D", positionInTaskBlock: 0, taskBlockOrder: ["D"] },
      piSdk,
      variantSpec: { ...baseline031, variant: "D" },
      toolMode: "coexist",
      dTransport: "bridge",
    });
    assert.equal(negTrial.textVersionsOk, false);
    assert.ok(negTrial.fatalError);
    assert.equal(negTrial.verification.passed, false);
  }
});

test("runSelfTestTrial enforces per-trial timeout across variants", async () => {
  const loaded = await loadPiSdk();
  const candidateSpec = await resolveEnpinVariant("D", {
    candidatePath: REPO_ROOT,
    mcpEngine: "node",
    clientProfile: "pi",
  });
  const timedOut = await runSelfTestTrial({
    entry: { trialIndex: 0, round: 1, taskId: "cross-file-change", variant: "D", positionInTaskBlock: 0, taskBlockOrder: ["D"] },
    piSdk: loaded.mod,
    variantSpec: candidateSpec,
    toolMode: "coexist",
    dTransport: "bridge",
    trialTimeoutMs: -1,
  });
  assert.match(timedOut.abortedReason ?? "", /^timeout\(/);
  assert.equal(timedOut.verification.passed, false);
  const summary = summarizeTrials([timedOut]);
  assert.equal(summary.diagnostics.timeoutCount, 1);
  assert.equal(summary.diagnostics.invalidTrialCount, 1);
});

test("summarizeTrials reports per-trial timeouts, missing request usage, and 429/quota invalid trials while preserving raw stats", () => {
  const makeLiveTrial = (overrides) => ({
    trialIndex: 0,
    round: 1,
    taskId: "gbk-crlf-edit",
    variant: "A",
    mode: "live",
    usageSource: "provider",
    fatalError: null,
    abortedReason: null,
    verification: {
      passed: true,
      exactBytesAllMatch: true,
      encodingAllPreserved: true,
      eolAllPreserved: true,
    },
    requests: [
      {
        requestIndex: 0,
        httpStatuses: [200],
        stopReason: "stop",
        errorMessage: null,
        usageSource: "provider",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 120 },
      },
    ],
    retries: { autoRetryCount: 0, retryEvents: [] },
    totals: {
      requestCount: 1,
      usageReportedRequestCount: 1,
      retries: 0,
      toolCalls: { total: 2, nativeToolCalls: 2, mcpToolCalls: 0, failed: 0, sandboxBlocked: 0 },
      latencyMs: { trialWallMs: 500, llmTotalMs: 400, toolTotalMs: 20 },
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 120 },
    },
    ...overrides,
  });

  const trials = [
    // Valid A pass
    makeLiveTrial({ trialIndex: 0, variant: "A" }),
    // Timeout on A (invalid)
    makeLiveTrial({
      trialIndex: 1,
      variant: "A",
      abortedReason: "timeout(120000ms)",
      verification: { passed: false, exactBytesAllMatch: false, encodingAllPreserved: true, eolAllPreserved: true },
    }),
    // Valid D pass with transient 429 retry that recovered cleanly
    makeLiveTrial({
      trialIndex: 2,
      variant: "D",
      requests: [
        {
          requestIndex: 0,
          httpStatuses: [429, 200],
          stopReason: "stop",
          errorMessage: null,
          usageSource: "provider",
          usage: { input: 150, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 180 },
        },
      ],
      retries: {
        autoRetryCount: 1,
        retryEvents: [{ type: "auto_retry_start", attempt: 1, errorMessage: "429 Too Many Requests" }],
      },
      totals: {
        requestCount: 1,
        usageReportedRequestCount: 1,
        retries: 1,
        toolCalls: { total: 2, nativeToolCalls: 0, mcpToolCalls: 2, failed: 0, sandboxBlocked: 0 },
        latencyMs: { trialWallMs: 600, llmTotalMs: 500, toolTotalMs: 30 },
        usage: { input: 150, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 180 },
      },
    }),
    // 429/quota failure on D (invalid) + missing usage on 1 of 2 requests
    makeLiveTrial({
      trialIndex: 3,
      variant: "D",
      fatalError: "429 insufficient_quota: quota exceeded",
      verification: { passed: false, exactBytesAllMatch: false, encodingAllPreserved: true, eolAllPreserved: true },
      requests: [
        {
          requestIndex: 0,
          httpStatuses: [200],
          stopReason: "toolUse",
          errorMessage: null,
          usageSource: "provider",
          usage: { input: 80, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 90 },
        },
        {
          requestIndex: 1,
          httpStatuses: [429],
          stopReason: "error",
          errorMessage: "429 insufficient_quota: quota exceeded",
          usageSource: "missing",
          usage: null,
        },
      ],
      totals: {
        requestCount: 2,
        usageReportedRequestCount: 1,
        retries: 2,
        toolCalls: { total: 1, nativeToolCalls: 0, mcpToolCalls: 1, failed: 0, sandboxBlocked: 0 },
        latencyMs: { trialWallMs: 800, llmTotalMs: 700, toolTotalMs: 10 },
        usage: { input: 80, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 90 },
      },
    }),
  ];

  assert.equal(classifyTrialValidity(trials[2]).isInvalid, false);
  assert.equal(classifyTrialValidity(trials[2]).rateLimitEncountered, true);
  assert.equal(classifyTrialValidity(trials[3]).rateLimitOrQuotaInvalid, true);

  const summary = summarizeTrials(trials);
  // Raw stats preserved across all 4 trials (50% pass rate on both A and D).
  assert.equal(summary.totalTrials, 4);
  assert.equal(summary.byVariant.A.trials, 2);
  assert.equal(summary.byVariant.A.passRate, 0.5);
  assert.equal(summary.byVariant.D.trials, 2);
  assert.equal(summary.byVariant.D.passRate, 0.5);
  assert.ok(summary.comparisons.D_vs_A);

  // Diagnostics report timeout, missing request usage, and 429/quota invalid rounds.
  assert.equal(summary.diagnostics.validTrialCount, 2);
  assert.equal(summary.diagnostics.invalidTrialCount, 2);
  assert.equal(summary.diagnostics.timeoutCount, 1);
  assert.equal(summary.diagnostics.rateLimitOrQuotaInvalidCount, 1);
  assert.equal(summary.diagnostics.rateLimitEncounteredCount, 2);
  assert.equal(summary.diagnostics.requestsMissingUsageCount, 1);
  assert.equal(summary.diagnostics.trialsWithMissingRequestUsageCount, 1);

  // Valid-only view excludes the 2 invalid trials while keeping the retried passed D trial.
  assert.equal(summary.validOnly.totalTrials, 2);
  assert.equal(summary.validOnly.byVariant.A.passRate, 1);
  assert.equal(summary.validOnly.byVariant.D.passRate, 1);

  const md = formatSummaryMarkdown(summary, "Test Report");
  assert.match(md, /Run Diagnostics & Invalid Trials/);
  assert.match(md, /Valid-Only Variant Summary/);
  assert.match(md, /Per-trial timeouts: 1/);
  assert.match(md, /429 \/ quota invalid trials: 1/);
});

test("run.mjs preserves A,B and A,B,C defaults when --variants is omitted", () => {
  const outAB = execFileSync(process.execPath, [RUN_MJS, "--dry-run", "--mcp-engine", "node", "--quiet"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const reportAB = JSON.parse(outAB);
  assert.deepEqual(reportAB.config.variants, ["A", "B"]);

  const outABC = execFileSync(process.execPath, [RUN_MJS, "--dry-run", "--candidate", ".", "--mcp-engine", "node", "--quiet"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const reportABC = JSON.parse(outABC);
  assert.deepEqual(reportABC.config.variants, ["A", "B", "C"]);
});
