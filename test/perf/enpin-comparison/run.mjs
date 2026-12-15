#!/usr/bin/env node
// Portable benchmark harness comparing:
//   A: Pi SDK real native file tools only (no extensions, no Enpin, no shell)
//   B: Installed Enpin MCP stdio (expected v0.3.1) + version rules + native coexistence
//   C: Candidate Enpin MCP stdio (--candidate <path>) + candidate rules + native coexistence
//   D: Optional Pi direct Enpin file tools (read/edit/grep/write via Pi host whitelist, --client pi, no native file tools)
//
// Safe by default: runs --dry-run unless --self-test or explicit --live is specified.
// Never reads, inspects, or prints API keys, OAuth tokens, or auth files; delegates auth to Pi SDK.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPiSdk, resolveEnpinVariant } from "./resolve-env.mjs";
import {
  assessDirectTransport,
  buildSchedule,
  ENPIN_DIRECT_FILE_TOOLS,
  ENPIN_DIRECT_TOOL_NAMES,
  NATIVE_FILE_TOOLS,
  probeEnpinVariantMcp,
  runLiveTrial,
  runSelfTestTrial,
} from "./runner.mjs";
import { classifyTrialValidity, formatSummaryMarkdown, summarizeTrials } from "./summarize.mjs";
import { ALL_TASK_IDS, getTask } from "./tasks.mjs";

const VALID_VARIANTS = new Set(["A", "B", "C", "D"]);
const VALID_ORDERS = new Set(["interleaved", "rotate", "sequential"]);
const VALID_TOOL_MODES = new Set(["coexist", "mcp-only"]);
const VALID_RULES_MODES = new Set(["host-rules", "skill", "both", "none"]);
const VALID_MCP_ENGINES = new Set(["auto", "node", "native"]);
const VALID_D_TRANSPORTS = new Set(["auto", "extension", "bridge"]);
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function printHelp() {
  process.stdout.write(
    [
      "enpin-comparison — Portable A/B/C(/D) benchmark harness (Pi native tools vs Enpin MCP)",
      "",
      "Usage:",
      "  node test/perf/enpin-comparison/run.mjs [mode] [options]",
      "",
      "Modes (default: --dry-run):",
      "  --dry-run                    Resolve Pi SDK, probe B/C/D MCP initialize + tools/list, verify schedule (no model calls)",
      "  --self-test                  Run local no-model closed-loop test across real native tools & real MCP",
      "  --live                       Run real LLM sessions via Pi SDK normal auth (explicit opt-in)",
      "  --list-models                List available provider/model pairs from Pi SDK (no secrets read/printed)",
      "",
      "Variants & Enpin Targets:",
      "  --variants <A,B,C,D>         Comma-separated subset of A,B,C,D (default: A,B; or A,B,C when --candidate is set)",
      "  --enpin-b <path>             Override installed Enpin v0.3.1 path for variant B (env: ENPIN_BENCH_B)",
      "  --candidate <path>           Candidate Enpin package dir, tools/enpin-mcp.mjs, or binary for C (env: ENPIN_BENCH_C)",
      "  --enpin-d <path>             Override Enpin target for variant D (defaults to --candidate, repo fallback, or global; env: ENPIN_BENCH_D)",
      "  --d-transport <auto|extension|bridge>  Variant D transport: prefer official Pi extension direct, else stdio bridge (default: auto)",
      "  --mcp-engine <auto|node|native>  MCP server engine selection for package dirs (default: auto)",
      "  --tool-mode <coexist|mcp-only>   Native file tools alongside MCP tools in B/C (default: coexist; ignored by D)",
      "  --rules-mode <host-rules|skill|both|none>  Version rules source for B/C/D (default: host-rules)",
      "  --rules-file-b <path>        Override rules markdown file for variant B",
      "  --rules-file-c <path>        Override rules markdown file for variant C",
      "  --rules-file-d <path>        Override rules markdown file for variant D",
      "",
      "Tasks & Schedule:",
      `  --tasks <list|all>           Comma-separated task IDs (default: all). Available: ${ALL_TASK_IDS.join(", ")}`,
      "  --rounds <N>                 Number of repeated rounds (default: 1)",
      "  --order <interleaved|rotate|sequential>  Variant execution order across rounds/tasks (default: interleaved)",
      "",
      "Model & Safety (--live):",
      "  --provider <id>              Provider ID from Pi SDK",
      "  --model <id>                 Model ID (or provider/model shorthand)",
      "  --thinking <level>           off | minimal | low | medium | high | xhigh | max",
      "  --max-turns <N>              Max agent turns per trial before abort (default: 16)",
      "  --trial-timeout-ms <ms>      Wall-clock timeout per trial in ms (default: 180000)",
      "  --mcp-timeout-ms <ms>        Per-RPC MCP timeout in ms (default: 30000)",
      "",
      "Output & Portability:",
      "  --out <path>                 Write structured JSON report to file",
      "  --pi-sdk <path>              Explicit path to @earendil-works/pi-coding-agent (env: ENPIN_BENCH_PI_SDK)",
      "  --keep-workspaces            Preserve temporary synthetic workspaces after run for inspection",
      "  --quiet                      Suppress per-trial progress lines on stderr",
      "  -h, --help                   Show this help",
    ].join("\n") + "\n",
  );
}

function failArg(msg) {
  process.stderr.write(`[enpin-comparison] Error: ${msg}\nRun with --help for usage.\n`);
  process.exit(2);
}

function parseCliArgs(argv) {
  const opts = {
    mode: null,
    variantsRaw: null,
    tasksRaw: "all",
    rounds: 1,
    order: "interleaved",
    enpinB: process.env.ENPIN_BENCH_B || null,
    candidate: process.env.ENPIN_BENCH_C || null,
    enpinD: process.env.ENPIN_BENCH_D || null,
    piSdkPath: process.env.ENPIN_BENCH_PI_SDK || null,
    mcpEngine: "auto",
    dTransport: "auto",
    toolMode: "coexist",
    rulesMode: "host-rules",
    rulesFileB: null,
    rulesFileC: null,
    rulesFileD: null,
    provider: null,
    model: null,
    thinking: null,
    maxTurns: 16,
    trialTimeoutMs: 180000,
    mcpTimeoutMs: 30000,
    outPath: null,
    keepWorkspaces: false,
    quiet: false,
    help: false,
  };

  function requireValue(flag, i) {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
      failArg(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  }

  function setMode(nextMode) {
    if (opts.mode && opts.mode !== nextMode) {
      failArg(`Conflicting modes: --${opts.mode} and --${nextMode}`);
    }
    opts.mode = nextMode;
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--dry-run") {
      setMode("dry-run");
    } else if (a === "--self-test") {
      setMode("self-test");
    } else if (a === "--live") {
      setMode("live");
    } else if (a === "--list-models") {
      setMode("list-models");
    } else if (a === "--variants") {
      opts.variantsRaw = requireValue(a, i); i++;
    } else if (a === "--tasks") {
      opts.tasksRaw = requireValue(a, i); i++;
    } else if (a === "--rounds") {
      const n = Number(requireValue(a, i)); i++;
      if (!Number.isInteger(n) || n < 1 || n > 100) failArg(`Invalid --rounds: ${n} (expected integer 1..100)`);
      opts.rounds = n;
    } else if (a === "--order") {
      opts.order = requireValue(a, i); i++;
      if (!VALID_ORDERS.has(opts.order)) failArg(`Invalid --order "${opts.order}"`);
    } else if (a === "--enpin-b") {
      opts.enpinB = requireValue(a, i); i++;
    } else if (a === "--candidate" || a === "--enpin-c") {
      opts.candidate = requireValue(a, i); i++;
    } else if (a === "--enpin-d") {
      opts.enpinD = requireValue(a, i); i++;
    } else if (a === "--d-transport") {
      opts.dTransport = requireValue(a, i); i++;
      if (!VALID_D_TRANSPORTS.has(opts.dTransport)) failArg(`Invalid --d-transport "${opts.dTransport}"`);
    } else if (a === "--pi-sdk") {
      opts.piSdkPath = requireValue(a, i); i++;
    } else if (a === "--mcp-engine") {
      opts.mcpEngine = requireValue(a, i); i++;
      if (!VALID_MCP_ENGINES.has(opts.mcpEngine)) failArg(`Invalid --mcp-engine "${opts.mcpEngine}"`);
    } else if (a === "--tool-mode") {
      opts.toolMode = requireValue(a, i); i++;
      if (!VALID_TOOL_MODES.has(opts.toolMode)) failArg(`Invalid --tool-mode "${opts.toolMode}"`);
    } else if (a === "--rules-mode") {
      opts.rulesMode = requireValue(a, i); i++;
      if (!VALID_RULES_MODES.has(opts.rulesMode)) failArg(`Invalid --rules-mode "${opts.rulesMode}"`);
    } else if (a === "--rules-file-b") {
      opts.rulesFileB = requireValue(a, i); i++;
    } else if (a === "--rules-file-c") {
      opts.rulesFileC = requireValue(a, i); i++;
    } else if (a === "--rules-file-d") {
      opts.rulesFileD = requireValue(a, i); i++;
    } else if (a === "--provider") {
      opts.provider = requireValue(a, i); i++;
    } else if (a === "--model") {
      opts.model = requireValue(a, i); i++;
    } else if (a === "--thinking") {
      opts.thinking = requireValue(a, i); i++;
      if (!VALID_THINKING.has(opts.thinking)) failArg(`Invalid --thinking "${opts.thinking}"`);
    } else if (a === "--max-turns") {
      const n = Number(requireValue(a, i)); i++;
      if (!Number.isInteger(n) || n < 1 || n > 100) failArg(`Invalid --max-turns: ${n}`);
      opts.maxTurns = n;
    } else if (a === "--trial-timeout-ms") {
      const n = Number(requireValue(a, i)); i++;
      if (!Number.isInteger(n) || n < 100) failArg(`Invalid --trial-timeout-ms: ${n}`);
      opts.trialTimeoutMs = n;
    } else if (a === "--mcp-timeout-ms") {
      const n = Number(requireValue(a, i)); i++;
      if (!Number.isInteger(n) || n < 1000) failArg(`Invalid --mcp-timeout-ms: ${n}`);
      opts.mcpTimeoutMs = n;
    } else if (a === "--out") {
      opts.outPath = requireValue(a, i); i++;
    } else if (a === "--keep-workspaces") {
      opts.keepWorkspaces = true;
    } else if (a === "--quiet") {
      opts.quiet = true;
    } else {
      failArg(`Unknown option: ${a}`);
    }
  }

  if (!opts.mode) opts.mode = "dry-run";

  // Allow provider/model shorthand in --model when --provider is omitted.
  if (!opts.provider && opts.model && opts.model.includes("/")) {
    const slash = opts.model.indexOf("/");
    opts.provider = opts.model.slice(0, slash);
    opts.model = opts.model.slice(slash + 1);
  }

  const variants = opts.variantsRaw
    ? opts.variantsRaw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
    : opts.candidate
      ? ["A", "B", "C"]
      : ["A", "B"];

  if (variants.length === 0) failArg("--variants must include at least one of A, B, C, D");
  for (const v of variants) {
    if (!VALID_VARIANTS.has(v)) failArg(`Unknown variant "${v}". Valid: A, B, C, D`);
  }
  opts.variants = [...new Set(variants)];

  const tasks =
    opts.tasksRaw.trim().toLowerCase() === "all"
      ? [...ALL_TASK_IDS]
      : opts.tasksRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (tasks.length === 0) failArg("--tasks must specify at least one task ID or 'all'");
  for (const t of tasks) getTask(t);
  opts.tasks = [...new Set(tasks)];

  return opts;
}

/** Resolve target model through Pi SDK's normal ModelRuntime without ever inspecting credentials. */
async function resolveLiveModel(piSdk, modelRuntime, { provider, model }) {
  const available = await modelRuntime.getAvailable();
  if (provider && model) {
    const exact = modelRuntime.getModel(provider, model);
    if (!exact) {
      const sameProvider = available.filter((m) => m.provider === provider).map((m) => m.id);
      throw new Error(
        `Model "${provider}/${model}" not found in Pi SDK registry.` +
          (sameProvider.length > 0 ? ` Available for ${provider}: ${sameProvider.slice(0, 10).join(", ")}` : ""),
      );
    }
    const authOk = modelRuntime.hasConfiguredAuth(provider);
    if (!authOk) {
      throw new Error(
        `Provider "${provider}" has no configured auth in Pi SDK. Authenticate via normal Pi login/config before using --live.`,
      );
    }
    return { model: exact, availableCount: available.length };
  }

  if (model && !provider) {
    const matches = available.filter((m) => m.id === model);
    if (matches.length === 1) return { model: matches[0], availableCount: available.length };
    if (matches.length > 1) {
      throw new Error(
        `Model "${model}" matches multiple configured providers (${matches.map((m) => m.provider).join(", ")}); pass --provider <id>.`,
      );
    }
    throw new Error(
      `Model "${model}" is not among configured available Pi SDK models (${available.map((m) => `${m.provider}/${m.id}`).slice(0, 12).join(", ")}).`,
    );
  }

  if (provider && !model) {
    const matches = available.filter((m) => m.provider === provider);
    if (matches.length === 0) {
      throw new Error(`No available models found for provider "${provider}" in Pi SDK.`);
    }
    return { model: matches[0], availableCount: available.length };
  }

  // Neither provider nor model specified: inspect Pi's default provider/model setting (read-only), else first available.
  try {
    const readOnlySettings = piSdk.SettingsManager.create(process.cwd(), piSdk.getAgentDir());
    const defProv = readOnlySettings.getDefaultProvider();
    const defModel = readOnlySettings.getDefaultModel();
    if (defProv && defModel) {
      const m = modelRuntime.getModel(defProv, defModel);
      if (m && modelRuntime.hasConfiguredAuth(defProv)) {
        return { model: m, availableCount: available.length };
      }
    }
  } catch {
    // Ignore unreadable user settings and fall back to first available model.
  }

  if (available.length === 0) {
    throw new Error(
      "Pi SDK reported 0 available authenticated models. Configure normal Pi provider auth (or check --list-models) before running --live.",
    );
  }
  return { model: available[0], availableCount: available.length };
}

function log(opts, msg) {
  if (!opts.quiet) {
    process.stderr.write(`[enpin-comparison] ${msg}\n`);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const piLoaded = await loadPiSdk(opts.piSdkPath);
  const piSdk = piLoaded.mod;

  if (opts.mode === "list-models") {
    const rt = await piSdk.ModelRuntime.create({ refreshOnCreate: false });
    try {
      const avail = await rt.getAvailable();
      const grouped = {};
      for (const m of avail) {
        (grouped[m.provider] ??= []).push({ id: m.id, api: m.api, reasoning: Boolean(m.reasoning) });
      }
      process.stdout.write(
        JSON.stringify(
          {
            piSdk: { version: piLoaded.version, source: piLoaded.source },
            availableModelCount: avail.length,
            providers: grouped,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await rt.settleCredentialWrites();
    }
    return;
  }

  // Resolve variant specifications (A = native baseline; B = installed Enpin; C = candidate Enpin).
  const variantSpecs = {};
  const resolvedVariantsMeta = {};

  for (const v of opts.variants) {
    if (v === "A") {
      variantSpecs.A = { variant: "A" };
      resolvedVariantsMeta.A = {
        variant: "A",
        kind: "pi-native-baseline",
        extensionsLoaded: false,
        nativeTools: [...NATIVE_FILE_TOOLS],
        mcp: null,
        rules: { source: "none", bytes: 0 },
      };
    } else if (v === "B") {
      const spec = await resolveEnpinVariant("B", {
        explicitPath: opts.enpinB,
        mcpEngine: opts.mcpEngine,
        rulesMode: opts.rulesMode,
        rulesFile: opts.rulesFileB,
      });
      variantSpecs.B = spec;
      for (const w of spec.warnings) log(opts, `[warn:B] ${w}`);
      const probe = await probeEnpinVariantMcp(spec, opts.mcpTimeoutMs);
      resolvedVariantsMeta.B = {
        variant: "B",
        kind: "enpin-mcp-stdio",
        resolutionSource: spec.resolutionSource,
        packageRoot: spec.packageRoot,
        packageVersion: spec.packageVersion,
        engineSelected: spec.engineSelected,
        launch: { command: spec.command, args: spec.baseArgs },
        toolMode: opts.toolMode,
        rules: { source: spec.rules.source, bytes: spec.rules.bytes },
        mcpProbe: probe,
        warnings: spec.warnings,
      };
    } else if (v === "C") {
      const spec = await resolveEnpinVariant("C", {
        explicitPath: opts.candidate,
        mcpEngine: opts.mcpEngine,
        rulesMode: opts.rulesMode,
        rulesFile: opts.rulesFileC,
        allowRepoFallback: opts.mode !== "live",
      });
      variantSpecs.C = spec;
      for (const w of spec.warnings) log(opts, `[warn:C] ${w}`);
      const probe = await probeEnpinVariantMcp(spec, opts.mcpTimeoutMs);
      resolvedVariantsMeta.C = {
        variant: "C",
        kind: "enpin-mcp-stdio-candidate",
        resolutionSource: spec.resolutionSource,
        packageRoot: spec.packageRoot,
        packageVersion: spec.packageVersion,
        engineSelected: spec.engineSelected,
        launch: { command: spec.command, args: spec.baseArgs },
        toolMode: opts.toolMode,
        rules: { source: spec.rules.source, bytes: spec.rules.bytes },
        mcpProbe: probe,
        warnings: spec.warnings,
      };
    } else if (v === "D") {
      const dTransportInfo = assessDirectTransport(piSdk, opts.dTransport);
      const spec = await resolveEnpinVariant("D", {
        explicitPath: opts.enpinD,
        candidatePath: opts.candidate,
        mcpEngine: opts.mcpEngine,
        rulesMode: opts.rulesMode,
        rulesFile: opts.rulesFileD,
        allowRepoFallback: opts.mode !== "live",
        clientProfile: "pi",
      });
      variantSpecs.D = spec;
      for (const w of spec.warnings) log(opts, `[warn:D] ${w}`);
      log(opts, `[info:D] transport=${dTransportInfo.transport} (${dTransportInfo.reason})`);
      const probe = await probeEnpinVariantMcp(spec, opts.mcpTimeoutMs);
      const missingDirect = ENPIN_DIRECT_FILE_TOOLS.filter((t) => !probe.tools.includes(t));
      if (missingDirect.length > 0) {
        throw new Error(`Variant D server did not expose required tools in tools/list: ${missingDirect.join(", ")}`);
      }
      resolvedVariantsMeta.D = {
        variant: "D",
        kind: "pi-enpin-direct",
        transport: dTransportInfo.transport,
        transportRequested: dTransportInfo.requested,
        transportReason: dTransportInfo.reason,
        sdkApis: dTransportInfo.sdkApis,
        resolutionSource: spec.resolutionSource,
        packageRoot: spec.packageRoot,
        packageVersion: spec.packageVersion,
        engineSelected: spec.engineSelected,
        clientProfile: spec.clientProfile,
        launch: { command: spec.command, args: spec.baseArgs },
        toolModeEffective: "direct-whitelist",
        whitelistedTools: [...ENPIN_DIRECT_TOOL_NAMES],
        nativeToolsExposed: false,
        rules: { source: spec.rules.source, bytes: spec.rules.bytes },
        mcpProbe: probe,
        warnings: spec.warnings,
      };
    }
  }

  const schedule = buildSchedule({
    variants: opts.variants,
    tasks: opts.tasks,
    rounds: opts.rounds,
    order: opts.order,
  });

  const machine = {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
  };

  let modelRuntime = null;
  let resolvedModel = null;
  let modelCheckNote = null;

  if (opts.mode === "live" || opts.mode === "dry-run") {
    modelRuntime = await piSdk.ModelRuntime.create({ refreshOnCreate: false });
    try {
      const mRes = await resolveLiveModel(piSdk, modelRuntime, { provider: opts.provider, model: opts.model });
      resolvedModel = mRes.model;
      modelCheckNote = `Resolved ${resolvedModel.provider}/${resolvedModel.id} (api=${resolvedModel.api}) among ${mRes.availableCount} configured Pi SDK model(s).`;
    } catch (err) {
      if (opts.mode === "live") {
        await modelRuntime.settleCredentialWrites();
        throw err;
      }
      modelCheckNote = `Live model check (non-fatal in --dry-run): ${err.message}`;
    }
  }

  try {
    const runId = randomUUID();
    const createdAt = new Date().toISOString();
    const trials = [];

    if (opts.mode === "dry-run") {
      log(opts, `DRY-RUN OK | Pi SDK v${piLoaded.version} (${piLoaded.source}) | ${schedule.length} scheduled trials`);
      if (modelCheckNote) log(opts, modelCheckNote);
      const report = {
        schemaVersion: "enpin-comparison/v1",
        runId,
        mode: "dry-run",
        createdAt,
        machine,
        piSdk: { version: piLoaded.version, source: piLoaded.source },
        config: {
          variants: opts.variants,
          tasks: opts.tasks,
          rounds: opts.rounds,
          order: opts.order,
          toolMode: opts.toolMode,
          rulesMode: opts.rulesMode,
          mcpEngine: opts.mcpEngine,
          dTransport: opts.variants.includes("D") ? (resolvedVariantsMeta.D?.transport ?? opts.dTransport) : null,
          provider: resolvedModel?.provider ?? opts.provider,
          model: resolvedModel?.id ?? opts.model,
          thinkingLevel: opts.thinking ?? "default",
          maxTurns: opts.maxTurns,
          trialTimeoutMs: opts.trialTimeoutMs,
          mcpTimeoutMs: opts.mcpTimeoutMs,
        },
        modelCheckNote,
        resolvedVariants: resolvedVariantsMeta,
        schedule,
        trials: [],
        summary: summarizeTrials([]),
      };

      if (opts.outPath) {
        const absOut = path.resolve(opts.outPath);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, JSON.stringify(report, null, 2) + "\n", "utf8");
        log(opts, `Wrote dry-run report to ${absOut}`);
      }
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }

    log(
      opts,
      `Starting ${opts.mode.toUpperCase()} run ${runId} | variants=${opts.variants.join(",")} tasks=${opts.tasks.join(",")} rounds=${opts.rounds} order=${opts.order} (${schedule.length} trials)` +
        (resolvedModel ? ` | model=${resolvedModel.provider}/${resolvedModel.id} thinking=${opts.thinking ?? "default"}` : ""),
    );

    for (const entry of schedule) {
      log(
        opts,
        `[${entry.trialIndex + 1}/${schedule.length}] round=${entry.round} task=${entry.taskId} variant=${entry.variant} (blockOrder=${entry.taskBlockOrder.join(",")})`,
      );
      let trial;
      if (opts.mode === "self-test") {
        trial = await runSelfTestTrial({
          entry,
          piSdk,
          variantSpec: variantSpecs[entry.variant],
          toolMode: opts.toolMode,
          dTransport: opts.dTransport,
          keepWorkspaces: opts.keepWorkspaces,
          mcpTimeoutMs: opts.mcpTimeoutMs,
          trialTimeoutMs: opts.trialTimeoutMs,
        });
      } else {
        trial = await runLiveTrial({
          entry,
          piSdk,
          modelRuntime,
          model: resolvedModel,
          thinkingLevel: opts.thinking ?? undefined,
          variantSpec: variantSpecs[entry.variant],
          toolMode: opts.toolMode,
          dTransport: opts.dTransport,
          maxTurns: opts.maxTurns,
          trialTimeoutMs: opts.trialTimeoutMs,
          mcpTimeoutMs: opts.mcpTimeoutMs,
          keepWorkspaces: opts.keepWorkspaces,
        });
      }
      trial.machineHostname = machine.hostname;
      trials.push(trial);

      const u = trial.totals.usage;
      const usageStr = u
        ? `in=${u.input} out=${u.output} cacheR=${u.cacheRead} cacheW=${u.cacheWrite} tot=${u.totalTokens}`
        : "usage=N/A(local)";
      const validity = classifyTrialValidity(trial);
      const anomalyFlags = [
        ...(validity.timeout ? ["TIMEOUT"] : []),
        ...(validity.rateLimitOrQuotaInvalid ? ["429/QUOTA_INVALID"] : validity.rateLimitEncountered ? ["429/QUOTA_RETRIED"] : []),
        ...(validity.missingUsage.hasMissingUsage
          ? [`MISSING_USAGE=${validity.missingUsage.missingRequests}/${validity.missingUsage.totalRequests}`]
          : []),
      ];
      log(
        opts,
        `  -> pass=${trial.verification.passed} exactBytes=${trial.verification.exactBytesAllMatch} encOK=${trial.verification.encodingAllPreserved} eolOK=${trial.verification.eolAllPreserved} tools=${trial.totals.toolCalls.total}(N:${trial.totals.toolCalls.nativeToolCalls}/M:${trial.totals.toolCalls.mcpToolCalls}) wall=${trial.totals.latencyMs.trialWallMs}ms ${usageStr}` +
          (trial.dTransport ? ` dTransport=${trial.dTransport}` : "") +
          (anomalyFlags.length > 0 ? ` [${anomalyFlags.join(" ")}]` : "") +
          (trial.fatalError ? ` ERROR=${trial.fatalError}` : "") +
          (trial.abortedReason ? ` ABORTED=${trial.abortedReason}` : ""),
      );
    }

    const summary = summarizeTrials(trials);
    const report = {
      schemaVersion: "enpin-comparison/v1",
      runId,
      mode: opts.mode,
      createdAt,
      completedAt: new Date().toISOString(),
      machine,
      piSdk: { version: piLoaded.version, source: piLoaded.source },
      config: {
        variants: opts.variants,
        tasks: opts.tasks,
        rounds: opts.rounds,
        order: opts.order,
        toolMode: opts.toolMode,
        rulesMode: opts.rulesMode,
        mcpEngine: opts.mcpEngine,
        dTransport: opts.variants.includes("D") ? (resolvedVariantsMeta.D?.transport ?? opts.dTransport) : null,
        provider: resolvedModel?.provider ?? opts.provider,
        model: resolvedModel?.id ?? opts.model,
        thinkingLevel: opts.thinking ?? "default",
        maxTurns: opts.maxTurns,
        trialTimeoutMs: opts.trialTimeoutMs,
        mcpTimeoutMs: opts.mcpTimeoutMs,
      },
      resolvedVariants: resolvedVariantsMeta,
      schedule,
      summary,
      trials,
    };

    if (opts.outPath) {
      const absOut = path.resolve(opts.outPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, JSON.stringify(report, null, 2) + "\n", "utf8");
      log(opts, `Wrote JSON report to ${absOut}`);
    }

    process.stdout.write(formatSummaryMarkdown(summary, `Enpin Comparison (${opts.mode})`) + "\n");
  } finally {
    if (modelRuntime) {
      await modelRuntime.settleCredentialWrites();
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[enpin-comparison] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
