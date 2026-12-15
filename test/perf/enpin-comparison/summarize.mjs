#!/usr/bin/env node
// Aggregation and multi-machine report summarizer for enpin-comparison JSON outputs.
// Strictly preserves provider-reported usage semantics: missing/non-live usage stays null (never estimated).
// Usage: node test/perf/enpin-comparison/summarize.mjs <report1.json> [report2.json ...] [--out merged.json] [--format table|markdown|json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RATE_LIMIT_QUOTA_RE = /\b429\b|rate[_ -]?limit|too many requests|quota|insufficient[_ -]?quota|resource[_ -]?exhausted|usage[_ -]?limit|credit[_ -]?balance|billing|额度|限流|限额/i;

/** Whether a trial stopped due to its per-trial wall-clock timeout. */
export function isTimeoutTrial(trial) {
  return typeof trial?.abortedReason === "string" && /^timeout\(/i.test(trial.abortedReason.trim());
}

/** Detect HTTP 429 / rate-limit / quota signals on a trial's requests, retries, or errors. */
export function detectRateLimitOrQuotaReasons(trial) {
  const reasons = [];
  const pushUnique = (msg) => {
    if (msg && !reasons.includes(msg)) reasons.push(msg);
  };

  if (typeof trial?.fatalError === "string" && RATE_LIMIT_QUOTA_RE.test(trial.fatalError)) {
    pushUnique(`fatalError: ${trial.fatalError.slice(0, 160)}`);
  }
  if (typeof trial?.abortedReason === "string" && RATE_LIMIT_QUOTA_RE.test(trial.abortedReason)) {
    pushUnique(`abortedReason: ${trial.abortedReason.slice(0, 160)}`);
  }
  if (Array.isArray(trial?.requests)) {
    for (let i = 0; i < trial.requests.length; i++) {
      const r = trial.requests[i];
      if (Array.isArray(r?.httpStatuses) && r.httpStatuses.includes(429)) {
        pushUnique(`HTTP 429 on request #${r.requestIndex ?? i}`);
      }
      if (typeof r?.errorMessage === "string" && RATE_LIMIT_QUOTA_RE.test(r.errorMessage)) {
        pushUnique(`request #${r.requestIndex ?? i}: ${r.errorMessage.slice(0, 160)}`);
      }
    }
  }
  if (Array.isArray(trial?.retries?.retryEvents)) {
    for (const ev of trial.retries.retryEvents) {
      if (typeof ev?.errorMessage === "string" && RATE_LIMIT_QUOTA_RE.test(ev.errorMessage)) {
        pushUnique(`retry: ${ev.errorMessage.slice(0, 160)}`);
      }
      if (typeof ev?.finalError === "string" && RATE_LIMIT_QUOTA_RE.test(ev.finalError)) {
        pushUnique(`retry final: ${ev.finalError.slice(0, 160)}`);
      }
    }
  }
  return reasons;
}

/** Count missing provider usage across live requests in one trial. */
export function getTrialMissingUsageStats(trial) {
  if (trial?.mode !== "live") {
    return {
      isLive: false,
      totalRequests: 0,
      missingRequests: 0,
      trialUsageMissing: false,
      hasMissingUsage: false,
    };
  }
  let totalRequests = 0;
  let missingRequests = 0;
  if (Array.isArray(trial.requests) && trial.requests.length > 0) {
    totalRequests = trial.requests.length;
    missingRequests = trial.requests.filter((r) => r?.usageSource !== "provider" || !r?.usage).length;
  } else if (typeof trial?.totals?.requestCount === "number") {
    totalRequests = trial.totals.requestCount;
    const reported = typeof trial?.totals?.usageReportedRequestCount === "number" ? trial.totals.usageReportedRequestCount : 0;
    missingRequests = Math.max(0, totalRequests - reported);
  }
  const trialUsageMissing = trial.usageSource !== "provider" || !trial.totals?.usage;
  return {
    isLive: true,
    totalRequests,
    missingRequests,
    trialUsageMissing,
    hasMissingUsage: missingRequests > 0 || trialUsageMissing,
  };
}

/** Classify whether a trial is invalid due to per-trial timeout, 429/quota exhaustion, or fatal error. */
export function classifyTrialValidity(trial) {
  const timeout = isTimeoutTrial(trial);
  const rateLimitReasons = detectRateLimitOrQuotaReasons(trial);
  const lastReq = Array.isArray(trial?.requests) && trial.requests.length > 0 ? trial.requests[trial.requests.length - 1] : null;
  const endedUnsuccessfully =
    trial?.verification?.passed !== true ||
    Boolean(trial?.fatalError) ||
    Boolean(trial?.abortedReason) ||
    lastReq?.stopReason === "error" ||
    lastReq?.stopReason === "aborted";
  const rateLimitOrQuotaInvalid = rateLimitReasons.length > 0 && endedUnsuccessfully;
  const fatalError = Boolean(trial?.fatalError);
  const missingUsage = getTrialMissingUsageStats(trial);

  const invalidReasons = [];
  if (timeout) invalidReasons.push("timeout");
  if (rateLimitOrQuotaInvalid) invalidReasons.push("rate_limit_or_quota");
  if (fatalError) invalidReasons.push("fatal_error");

  return {
    isInvalid: invalidReasons.length > 0,
    invalidReasons,
    timeout,
    rateLimitOrQuotaInvalid,
    rateLimitEncountered: rateLimitReasons.length > 0,
    rateLimitReasons,
    fatalError,
    missingUsage,
  };
}

function statsOf(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const sum = nums.reduce((a, b) => a + b, 0);
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  const p95Idx = Math.min(nums.length - 1, Math.max(0, Math.ceil(nums.length * 0.95) - 1));
  return {
    n: nums.length,
    sum: Number(sum.toFixed(3)),
    mean: Number((sum / nums.length).toFixed(3)),
    median: Number(median.toFixed(3)),
    min: Number(nums[0].toFixed(3)),
    max: Number(nums[nums.length - 1].toFixed(3)),
    p95: Number(nums[p95Idx].toFixed(3)),
  };
}

function aggregateTrialGroup(trials) {
  const n = trials.length;
  const passedCount = trials.filter((t) => t.verification?.passed === true).length;
  const exactBytesCount = trials.filter((t) => t.verification?.exactBytesAllMatch === true).length;
  const encodingOkCount = trials.filter((t) => t.verification?.encodingAllPreserved === true).length;
  const eolOkCount = trials.filter((t) => t.verification?.eolAllPreserved === true).length;
  const fatalErrorCount = trials.filter((t) => Boolean(t.fatalError)).length;
  const abortedCount = trials.filter((t) => Boolean(t.abortedReason)).length;
  const classifications = trials.map((t) => classifyTrialValidity(t));
  const invalidTrialCount = classifications.filter((c) => c.isInvalid).length;
  const validTrialCount = n - invalidTrialCount;
  const timeoutCount = classifications.filter((c) => c.timeout).length;
  const rateLimitOrQuotaInvalidCount = classifications.filter((c) => c.rateLimitOrQuotaInvalid).length;
  const rateLimitEncounteredCount = classifications.filter((c) => c.rateLimitEncountered).length;
  const requestsMissingUsageCount = classifications.reduce((acc, c) => acc + c.missingUsage.missingRequests, 0);
  const trialsWithMissingRequestUsageCount = classifications.filter((c) => c.missingUsage.hasMissingUsage).length;
  const trialsMissingAllUsageCount = classifications.filter((c) => c.missingUsage.trialUsageMissing).length;

  const usageTrials = trials.filter((t) => t.usageSource === "provider" && t.totals?.usage);
  const usage =
    usageTrials.length > 0
      ? {
          usageReportedTrials: usageTrials.length,
          input: statsOf(usageTrials.map((t) => t.totals.usage.input)),
          output: statsOf(usageTrials.map((t) => t.totals.usage.output)),
          cacheRead: statsOf(usageTrials.map((t) => t.totals.usage.cacheRead)),
          cacheWrite: statsOf(usageTrials.map((t) => t.totals.usage.cacheWrite)),
          reasoning: statsOf(usageTrials.map((t) => t.totals.usage.reasoning)),
          totalTokens: statsOf(usageTrials.map((t) => t.totals.usage.totalTokens)),
        }
      : null;

  return {
    trials: n,
    validTrialCount,
    invalidTrialCount,
    passedCount,
    passRate: n > 0 ? Number((passedCount / n).toFixed(4)) : null,
    exactBytesPassRate: n > 0 ? Number((exactBytesCount / n).toFixed(4)) : null,
    encodingPreservedRate: n > 0 ? Number((encodingOkCount / n).toFixed(4)) : null,
    eolPreservedRate: n > 0 ? Number((eolOkCount / n).toFixed(4)) : null,
    fatalErrorCount,
    abortedCount,
    timeoutCount,
    rateLimitOrQuotaInvalidCount,
    rateLimitEncounteredCount,
    requestsMissingUsageCount,
    trialsWithMissingRequestUsageCount,
    trialsMissingAllUsageCount,
    requests: statsOf(trials.map((t) => t.totals?.requestCount)),
    retries: statsOf(trials.map((t) => t.totals?.retries)),
    toolCallsTotal: statsOf(trials.map((t) => t.totals?.toolCalls?.total)),
    toolCallsNative: statsOf(trials.map((t) => t.totals?.toolCalls?.nativeToolCalls)),
    toolCallsMcp: statsOf(trials.map((t) => t.totals?.toolCalls?.mcpToolCalls)),
    toolCallsErrors: statsOf(trials.map((t) => t.totals?.toolCalls?.failed)),
    sandboxBlocked: statsOf(trials.map((t) => t.totals?.toolCalls?.sandboxBlocked)),
    latencyWallMs: statsOf(trials.map((t) => t.totals?.latencyMs?.trialWallMs)),
    latencyLlmMs: statsOf(trials.map((t) => t.totals?.latencyMs?.llmTotalMs)),
    latencyToolMs: statsOf(trials.map((t) => t.totals?.latencyMs?.toolTotalMs)),
    usage,
  };
}

function deltaPair(base, target) {
  if (!base || !target) return null;
  const pct = (a, b) => (a && a !== 0 ? Number((((b - a) / a) * 100).toFixed(2)) : null);
  const diff = (a, b) => (typeof a === "number" && typeof b === "number" ? Number((b - a).toFixed(3)) : null);
  return {
    passRateDelta: diff(base.passRate, target.passRate),
    meanWallMsDelta: diff(base.latencyWallMs?.mean, target.latencyWallMs?.mean),
    meanWallMsPct: pct(base.latencyWallMs?.mean, target.latencyWallMs?.mean),
    meanToolCallsDelta: diff(base.toolCallsTotal?.mean, target.toolCallsTotal?.mean),
    meanInputTokensDelta: diff(base.usage?.input?.mean, target.usage?.input?.mean),
    meanInputTokensPct: pct(base.usage?.input?.mean, target.usage?.input?.mean),
    meanOutputTokensDelta: diff(base.usage?.output?.mean, target.usage?.output?.mean),
    meanOutputTokensPct: pct(base.usage?.output?.mean, target.usage?.output?.mean),
    meanTotalTokensDelta: diff(base.usage?.totalTokens?.mean, target.usage?.totalTokens?.mean),
    meanTotalTokensPct: pct(base.usage?.totalTokens?.mean, target.usage?.totalTokens?.mean),
    meanCacheReadDelta: diff(base.usage?.cacheRead?.mean, target.usage?.cacheRead?.mean),
    meanCacheWriteDelta: diff(base.usage?.cacheWrite?.mean, target.usage?.cacheWrite?.mean),
  };
}

function buildComparisons(byVariant) {
  const comparisons = {};
  if (byVariant.A && byVariant.B) comparisons.B_vs_A = deltaPair(byVariant.A, byVariant.B);
  if (byVariant.A && byVariant.C) comparisons.C_vs_A = deltaPair(byVariant.A, byVariant.C);
  if (byVariant.B && byVariant.C) comparisons.C_vs_B = deltaPair(byVariant.B, byVariant.C);
  if (byVariant.A && byVariant.D) comparisons.D_vs_A = deltaPair(byVariant.A, byVariant.D);
  if (byVariant.B && byVariant.D) comparisons.D_vs_B = deltaPair(byVariant.B, byVariant.D);
  if (byVariant.C && byVariant.D) comparisons.D_vs_C = deltaPair(byVariant.C, byVariant.D);
  return comparisons;
}

function summarizeCore(trials) {
  const variants = [...new Set(trials.map((t) => t.variant))].sort();
  const tasks = [...new Set(trials.map((t) => t.taskId))];
  const machines = [...new Set(trials.map((t) => t.machineHostname).filter(Boolean))];

  const byVariant = {};
  for (const v of variants) {
    byVariant[v] = aggregateTrialGroup(trials.filter((t) => t.variant === v));
  }

  const byTaskAndVariant = {};
  for (const taskId of tasks) {
    byTaskAndVariant[taskId] = {};
    for (const v of variants) {
      const group = trials.filter((t) => t.taskId === taskId && t.variant === v);
      if (group.length > 0) {
        byTaskAndVariant[taskId][v] = aggregateTrialGroup(group);
      }
    }
  }

  const byMachineAndVariant = {};
  for (const host of machines) {
    byMachineAndVariant[host] = {};
    for (const v of variants) {
      const group = trials.filter((t) => t.machineHostname === host && t.variant === v);
      if (group.length > 0) {
        byMachineAndVariant[host][v] = aggregateTrialGroup(group);
      }
    }
  }

  return {
    totalTrials: trials.length,
    variants,
    tasks,
    machines,
    byVariant,
    byTaskAndVariant,
    ...(machines.length > 1 ? { byMachineAndVariant } : {}),
    comparisons: buildComparisons(byVariant),
  };
}

/** Compute full summary object for an array of trial records, preserving raw stats alongside validity diagnostics. */
export function summarizeTrials(trials) {
  const core = summarizeCore(trials);
  const timeoutTrials = [];
  const rateLimitOrQuotaTrials = [];
  const missingRequestUsageTrials = [];
  const invalidTrials = [];
  const validTrials = [];
  let fatalErrorCount = 0;
  let rateLimitEncounteredCount = 0;
  let requestsMissingUsageCount = 0;
  let trialsMissingAllUsageCount = 0;

  for (const t of trials) {
    const c = classifyTrialValidity(t);
    const idMeta = {
      trialIndex: t.trialIndex ?? null,
      round: t.round ?? null,
      taskId: t.taskId ?? null,
      variant: t.variant ?? null,
    };
    if (c.fatalError) fatalErrorCount++;
    if (c.rateLimitEncountered) {
      rateLimitEncounteredCount++;
      rateLimitOrQuotaTrials.push({
        ...idMeta,
        invalid: c.rateLimitOrQuotaInvalid,
        reasons: c.rateLimitReasons,
      });
    }
    if (c.timeout) {
      timeoutTrials.push({
        ...idMeta,
        abortedReason: t.abortedReason,
      });
    }
    if (c.missingUsage.hasMissingUsage) {
      requestsMissingUsageCount += c.missingUsage.missingRequests;
      if (c.missingUsage.trialUsageMissing) trialsMissingAllUsageCount++;
      missingRequestUsageTrials.push({
        ...idMeta,
        totalRequests: c.missingUsage.totalRequests,
        missingRequests: c.missingUsage.missingRequests,
        trialUsageMissing: c.missingUsage.trialUsageMissing,
      });
    }
    if (c.isInvalid) {
      invalidTrials.push({
        ...idMeta,
        invalidReasons: c.invalidReasons,
        abortedReason: t.abortedReason ?? null,
        fatalError: t.fatalError ?? null,
        rateLimitReasons: c.rateLimitReasons,
      });
    } else {
      validTrials.push(t);
    }
  }

  const rateLimitOrQuotaInvalidCount = rateLimitOrQuotaTrials.filter((r) => r.invalid).length;

  return {
    ...core,
    diagnostics: {
      validTrialCount: validTrials.length,
      invalidTrialCount: invalidTrials.length,
      timeoutCount: timeoutTrials.length,
      rateLimitOrQuotaInvalidCount,
      rateLimitEncounteredCount,
      fatalErrorCount,
      requestsMissingUsageCount,
      trialsWithMissingRequestUsageCount: missingRequestUsageTrials.length,
      trialsMissingAllUsageCount,
      timeoutTrials,
      rateLimitOrQuotaTrials,
      missingRequestUsageTrials,
      invalidTrials,
    },
    validOnly: invalidTrials.length > 0 ? summarizeCore(validTrials) : null,
  };
}

function fmtNum(v, digits = 1) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "N/A";
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "N/A";
  return `${(v * 100).toFixed(0)}%`;
}

/** Render a human-readable Markdown table summarizing trials by variant and by task. */
export function formatSummaryMarkdown(summary, title = "Enpin Comparison Summary") {
  const lines = [`## ${title}`, ""];
  lines.push(
    "| Variant | Trials | Pass | ExactBytes | EncOK | EolOK | MeanReq | MeanTools (Native/MCP) | Retries | MeanIn | MeanOut | MeanCacheR | MeanCacheW | MeanTotalTok | MeanWallMs |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const v of summary.variants) {
    const s = summary.byVariant[v];
    const toolsSplit = `${fmtNum(s.toolCallsTotal?.mean)} (${fmtNum(s.toolCallsNative?.mean)}/${fmtNum(s.toolCallsMcp?.mean)})`;
    lines.push(
      `| ${v} | ${s.trials} | ${fmtPct(s.passRate)} | ${fmtPct(s.exactBytesPassRate)} | ${fmtPct(s.encodingPreservedRate)} | ${fmtPct(s.eolPreservedRate)} | ${fmtNum(s.requests?.mean)} | ${toolsSplit} | ${fmtNum(s.retries?.sum, 0)} | ${fmtNum(s.usage?.input?.mean)} | ${fmtNum(s.usage?.output?.mean)} | ${fmtNum(s.usage?.cacheRead?.mean)} | ${fmtNum(s.usage?.cacheWrite?.mean)} | ${fmtNum(s.usage?.totalTokens?.mean)} | ${fmtNum(s.latencyWallMs?.mean)} |`,
    );
  }

  lines.push("", "### By Task", "");
  lines.push(
    "| Task | Variant | Trials | Pass | EncOK | EolOK | MeanTools (N/M) | MeanIn | MeanOut | MeanCacheR | MeanTotalTok | MeanWallMs |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const taskId of summary.tasks) {
    for (const v of summary.variants) {
      const s = summary.byTaskAndVariant[taskId]?.[v];
      if (!s) continue;
      const toolsSplit = `${fmtNum(s.toolCallsTotal?.mean)} (${fmtNum(s.toolCallsNative?.mean)}/${fmtNum(s.toolCallsMcp?.mean)})`;
      lines.push(
        `| ${taskId} | ${v} | ${s.trials} | ${fmtPct(s.passRate)} | ${fmtPct(s.encodingPreservedRate)} | ${fmtPct(s.eolPreservedRate)} | ${toolsSplit} | ${fmtNum(s.usage?.input?.mean)} | ${fmtNum(s.usage?.output?.mean)} | ${fmtNum(s.usage?.cacheRead?.mean)} | ${fmtNum(s.usage?.totalTokens?.mean)} | ${fmtNum(s.latencyWallMs?.mean)} |`,
      );
    }
  }

  const cmpKeys = Object.keys(summary.comparisons ?? {});
  if (cmpKeys.length > 0) {
    lines.push("", "### Pairwise Deltas (Mean per Trial)", "");
    lines.push(
      "| Pair | PassDelta | WallMsDelta (%) | ToolsDelta | InTokDelta (%) | OutTokDelta (%) | TotalTokDelta (%) |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const key of cmpKeys) {
      const c = summary.comparisons[key];
      const fmtDeltaPct = (d, p) => (d === null ? "N/A" : `${d >= 0 ? "+" : ""}${fmtNum(d)}${p === null ? "" : ` (${p >= 0 ? "+" : ""}${p}%)`}`);
      lines.push(
        `| ${key} | ${c.passRateDelta === null ? "N/A" : `${c.passRateDelta >= 0 ? "+" : ""}${(c.passRateDelta * 100).toFixed(1)}%`} | ${fmtDeltaPct(c.meanWallMsDelta, c.meanWallMsPct)} | ${c.meanToolCallsDelta === null ? "N/A" : `${c.meanToolCallsDelta >= 0 ? "+" : ""}${fmtNum(c.meanToolCallsDelta)}`} | ${fmtDeltaPct(c.meanInputTokensDelta, c.meanInputTokensPct)} | ${fmtDeltaPct(c.meanOutputTokensDelta, c.meanOutputTokensPct)} | ${fmtDeltaPct(c.meanTotalTokensDelta, c.meanTotalTokensPct)} |`,
      );
    }
  }

  const d = summary.diagnostics;
  if (d) {
    lines.push("", "### Run Diagnostics & Invalid Trials (Raw Stats Preserved Above)", "");
    lines.push(
      `- Valid / Total trials: ${d.validTrialCount} / ${summary.totalTrials} (invalid: ${d.invalidTrialCount})`,
      `- Per-trial timeouts: ${d.timeoutCount}`,
      `- Live trials / requests missing usage: ${d.trialsWithMissingRequestUsageCount} trial(s), ${d.requestsMissingUsageCount} request(s) (all-usage missing trials: ${d.trialsMissingAllUsageCount})`,
      `- 429 / quota invalid trials: ${d.rateLimitOrQuotaInvalidCount} (any 429/quota signal encountered: ${d.rateLimitEncounteredCount})`,
      `- Fatal error trials: ${d.fatalErrorCount}`,
    );
    for (const t of d.timeoutTrials ?? []) {
      lines.push(`  - [timeout] trial=${t.trialIndex} round=${t.round} task=${t.taskId} variant=${t.variant}: ${t.abortedReason}`);
    }
    for (const t of d.missingRequestUsageTrials ?? []) {
      lines.push(
        `  - [missing-usage] trial=${t.trialIndex} round=${t.round} task=${t.taskId} variant=${t.variant}: missingRequests=${t.missingRequests}/${t.totalRequests}, trialUsageMissing=${t.trialUsageMissing}`,
      );
    }
    for (const t of d.rateLimitOrQuotaTrials ?? []) {
      lines.push(
        `  - [${t.invalid ? "429/quota-invalid" : "429/quota-retried"}] trial=${t.trialIndex} round=${t.round} task=${t.taskId} variant=${t.variant}: ${t.reasons.join("; ")}`,
      );
    }
  }

  if (summary.validOnly) {
    lines.push("", "### Valid-Only Variant Summary (Excluding Invalid Trials)", "");
    lines.push(
      "| Variant | ValidTrials | Pass | ExactBytes | MeanReq | MeanTools | MeanIn | MeanOut | MeanTotalTok | MeanWallMs |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const v of summary.validOnly.variants) {
      const s = summary.validOnly.byVariant[v];
      lines.push(
        `| ${v} | ${s.trials} | ${fmtPct(s.passRate)} | ${fmtPct(s.exactBytesPassRate)} | ${fmtNum(s.requests?.mean)} | ${fmtNum(s.toolCallsTotal?.mean)} | ${fmtNum(s.usage?.input?.mean)} | ${fmtNum(s.usage?.output?.mean)} | ${fmtNum(s.usage?.totalTokens?.mean)} | ${fmtNum(s.latencyWallMs?.mean)} |`,
      );
    }
  }
  return lines.join("\n");
}

/** Merge multiple JSON report files (e.g., from two Windows machines) into a combined report. */
export function mergeReportFiles(filePaths) {
  const sources = [];
  const allTrials = [];
  const warnings = [];
  const modes = new Set();
  const models = new Set();

  for (const fp of filePaths) {
    const abs = path.resolve(fp);
    const data = JSON.parse(fs.readFileSync(abs, "utf8"));
    if (data.schemaVersion !== "enpin-comparison/v1" && data.schemaVersion !== "enpin-comparison-merged/v1") {
      throw new Error(`Unsupported report schemaVersion in ${abs}: ${data.schemaVersion}`);
    }
    const host = data.machine?.hostname ?? "unknown-host";
    modes.add(data.mode ?? "unknown");
    if (data.config?.provider && data.config?.model) {
      models.add(`${data.config.provider}/${data.config.model}`);
    }
    sources.push({
      file: abs,
      runId: data.runId ?? null,
      mode: data.mode ?? null,
      machine: data.machine ?? null,
      config: data.config ?? null,
      trialCount: Array.isArray(data.trials) ? data.trials.length : 0,
    });
    for (const trial of data.trials ?? []) {
      allTrials.push({
        ...trial,
        machineHostname: trial.machineHostname ?? host,
        sourceRunId: trial.sourceRunId ?? data.runId ?? null,
      });
    }
  }

  if (modes.size > 1) {
    warnings.push(`Merged reports mix different modes (${[...modes].join(", ")}); interpret usage/pass metrics separately.`);
  }
  if (models.size > 1) {
    warnings.push(`Merged reports mix different models (${[...models].join(", ")}); token usage is not directly comparable across different models.`);
  }

  return {
    schemaVersion: "enpin-comparison-merged/v1",
    createdAt: new Date().toISOString(),
    warnings,
    sources,
    summary: summarizeTrials(allTrials),
    trials: allTrials,
  };
}

// CLI entrypoint when run directly.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const argv = process.argv.slice(2);
  const files = [];
  let outPath = null;
  let format = "markdown";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      process.stdout.write(
        [
          "Usage: node test/perf/enpin-comparison/summarize.mjs <report1.json> [report2.json ...] [options]",
          "Options:",
          "  --out <path>                 Write merged JSON report to file",
          "  --format <markdown|json>     Stdout output format (default: markdown)",
          "  -h, --help                   Show this help",
        ].join("\n") + "\n",
      );
      process.exit(0);
    } else if (a === "--out") {
      outPath = argv[++i];
    } else if (a === "--format") {
      format = argv[++i];
    } else if (a.startsWith("-")) {
      process.stderr.write(`Unknown option: ${a}\n`);
      process.exit(2);
    } else {
      files.push(a);
    }
  }

  if (files.length === 0) {
    process.stderr.write("Provide at least one JSON report path. Run with --help for usage.\n");
    process.exit(2);
  }

  const merged = mergeReportFiles(files);
  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, JSON.stringify(merged, null, 2) + "\n", "utf8");
  }
  for (const w of merged.warnings) {
    process.stderr.write(`[warn] ${w}\n`);
  }
  if (format === "json") {
    process.stdout.write(JSON.stringify(merged.summary, null, 2) + "\n");
  } else {
    process.stdout.write(formatSummaryMarkdown(merged.summary) + "\n");
  }
}
