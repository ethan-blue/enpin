#!/usr/bin/env node
// Pi SDK "direct" MCP tool acceptance smoke test for one real `enpin-mcp` server (no model, no network).
//
// Drives the official Pi host path instead of a hand-rolled JSON-RPC client: the globally installed
// @earendil-works/pi-coding-agent creates cwd-bound services (createAgentSessionServices), builds the
// AgentSession from them (createAgentSessionFromServices, noTools: "builtin") inside an
// AgentSessionRuntime, loads one inline MCP extension (createMcpExtension with an in-memory loadConfig,
// stdio server, exposure "direct"), calls session.bindExtensions() so the server connects on
// session_start, invokes the registered `mcp__enpin__*` tools through the session's own tool registry,
// and always ends with `await runtime.dispose()`. No prompt is ever sent, so no provider credentials,
// network access, or model are involved.
//
// Everything runs in a fresh temporary directory: PI_CODING_AGENT_DIR is pointed at an empty `agent/`
// directory before the SDK loads, settings and sessions are in-memory, MCP config comes from the inline
// loader (the user's ~/.pi/agent/mcp.json, settings.json, auth.json, sessions and mcp.log are never read
// or written), and enpin diagnostics are disabled. Fixtures (UTF-8 multi-byte, GBK + CRLF) are built in
// memory, so nothing is checked into git.
//
// Usage:
//   node test/perf/enpin-comparison/pi-direct-smoke.mjs [--server <enpin-mcp exe | enpin-mcp.mjs>]
//       [--client pi] [--pi-sdk <path>] [--out <json>] [--pretty] [--keep]
//       [--timeout-ms 30000] [--connect-timeout-ms 30000] [--exit-watchdog-ms 15000]
//       [--fail-on any|new] [-h]
//
// Output: one compact JSON object on stdout (see `schema`). Checks listed in KNOWN_BASELINE_FAILURES are
// expected to fail on the installed baseline; anything else that fails is reported under
// `summary.newFailures`. Exit codes: 0 = no failure under --fail-on (default any), 1 = failure(s),
// 2 = fatal setup error, 3 = process still alive exit-watchdog-ms after runtime.dispose().
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeStrictGbk, encodeGbk } from "./encoding-utils.mjs";
import { discoverInstalledEnpinRoot } from "./resolve-env.mjs";

const TOOL_PREFIX = "mcp__enpin__";
const EXPECTED_TOOLS = ["check", "edit", "fix", "grep", "patch", "read", "write"];
const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
const RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const REQUIRED_SDK_APIS = [
  "createAgentSessionServices",
  "createAgentSessionFromServices",
  "createAgentSessionRuntime",
  "createMcpExtension",
  "DefaultResourceLoader",
  "ModelRuntime",
  "SessionManager",
  "SettingsManager",
];
// Pi host truncates model-facing MCP text above 20 KiB (middle cut, full text saved to a temp file).
const HOST_TRUNCATION_MAX_BYTES = 20 * 1024;
const HOST_TRUNCATION_HEADER_RE = /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/;
const HOST_FULL_OUTPUT_RE = /\n\n\[Full output: [^\]]+\]$/;
// enpin-mcp appends this notice when a window view does not reach the end of the file.
const PAGE_NOTICE_RE = /\n\n\[Showing lines (\d+)-(\d+) of (\d+)\. Use offset=\d+ or ranges=\[\[a,b\],\.\.\.\] to continue\.\]$/;
// enpin-mcp prefixes each requested range with this header line (Node `--- L2..4 (of 20) ---`, Rust `[L2..L4 / 20]` + `---`).
const RANGE_MARKER_RE = /^(?:--- L\d+\.\.\d+ \(of \d+\) ---|\[L\d+\.\.L\d+ \/ \d+\]|---)$/;
// Leading encoding badge of a read view (`[UTF-8 LF]`, `[GBK · CRLF]`, `[GBK CRLF]`, ...). Rust emits it
// for every window view; Node only when the file is not plain BOM-less UTF-8 LF. Text-only clients
// (agy/antigravity, and Pi window reads in newer servers) add an `[expectedVersion=<sha1>]` line.
const BADGE_RE = /^\[([^\]\n]{1,48})\]\n/;
const VERSION_LINE_RE = /^\[expectedVersion=([0-9a-f]{40})\]\n/;
const UTF8_LF_BADGE_RE = /^UTF-8(?: BOM)?(?: · | )LF$/;
const GBK_CRLF_BADGE_RE = /^GBK(?: BOM)?(?: · | )CRLF$/;
// Distinctive phrase from enpin-mcp's initialize instructions.
const ENPIN_INSTRUCTIONS_PHRASE = "Zero-config encoding-safe tools";
// Checks that already fail on the installed baseline (global enpin 0.3.1: bin/enpin-mcp-win32-x64.exe and
// tools/enpin-mcp.mjs, Pi SDK 1.10.0, --client pi). They are reported separately from new failures.
const KNOWN_BASELINE_FAILURES = {
  "0.3.1": {
    "rust-native": ["text-expected-version", "read-long-utf8-full"],
    node: ["text-expected-version", "read-long-utf8-full"],
  },
};

function printHelp() {
  process.stdout.write(
    [
      "pi-direct-smoke — real Pi SDK direct MCP tool acceptance for one enpin-mcp server (no model, no network)",
      "",
      "Usage: node test/perf/enpin-comparison/pi-direct-smoke.mjs [options]",
      "",
      "Options:",
      "  --server <path>            enpin-mcp native exe or tools/enpin-mcp.mjs (default: installed enpin, exe preferred; env: ENPIN_SMOKE_SERVER)",
      "  --client <name>            enpin-mcp --client value (default: pi)",
      "  --pi-sdk <path>            @earendil-works/pi-coding-agent dir or dist/index.js (default: global npm; env: ENPIN_SMOKE_PI_SDK)",
      "  --out <path>               also write the JSON report to this file",
      "  --pretty                   Indent the JSON report (default: one compact line)",
      "  --keep                     Keep the temporary directory for inspection",
      "  --extended                 Check batch, structural views, wide lines and mutation versions",
      "  --timeout-ms <ms>          Per MCP tool call timeout (default: 30000)",
      "  --connect-timeout-ms <ms>  Wait for the server's direct tools to register (default: 30000)",
      "  --exit-watchdog-ms <ms>    Force exit code 3 if the process is still alive this long after dispose (default: 15000)",
      "  --fail-on any|new          Exit 1 on any failed check (default) or ignore known failures only for the auto-detected Pi baseline",
      "  -h, --help                 Show this help",
    ].join("\n") + "\n",
  );
}

function failArg(msg) {
  process.stderr.write(`[pi-direct-smoke] Error: ${msg}\nRun with --help for usage.\n`);
  process.exit(2);
}

function parseCliArgs(argv) {
  const opts = {
    server: process.env.ENPIN_SMOKE_SERVER || null,
    client: "pi",
    piSdk: process.env.ENPIN_SMOKE_PI_SDK || null,
    out: null,
    pretty: false,
    keep: false,
    timeoutMs: 30000,
    connectTimeoutMs: 30000,
    exitWatchdogMs: 15000,
    failOn: "any",
    help: false,
  };
  const requireValue = (flag, i) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) failArg(`Missing value for ${flag}`);
    return argv[i + 1];
  };
  const ms = (flag, raw, min) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) failArg(`Invalid ${flag}: ${raw}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--server") { opts.server = requireValue(a, i); i++; }
    else if (a === "--client") { opts.client = requireValue(a, i); i++; }
    else if (a === "--pi-sdk") { opts.piSdk = requireValue(a, i); i++; }
    else if (a === "--out") { opts.out = requireValue(a, i); i++; }
    else if (a === "--extended") opts.extended = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--keep") opts.keep = true;
    else if (a === "--timeout-ms") { opts.timeoutMs = ms(a, requireValue(a, i), 1000); i++; }
    else if (a === "--connect-timeout-ms") { opts.connectTimeoutMs = ms(a, requireValue(a, i), 1000); i++; }
    else if (a === "--exit-watchdog-ms") { opts.exitWatchdogMs = ms(a, requireValue(a, i), 1000); i++; }
    else if (a === "--fail-on") {
      const v = requireValue(a, i); i++;
      if (v !== "any" && v !== "new") failArg(`Invalid --fail-on "${v}" (any|new)`);
      opts.failOn = v;
    } else failArg(`Unknown option: ${a}`);
  }
  return opts;
}

const sha1Hex = (buf) => createHash("sha1").update(buf).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => performance.now();
const round = (n) => (typeof n === "number" ? Number(n.toFixed(2)) : null);
const readJsonSafe = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

function resolveServer(serverOpt) {
  let target = serverOpt ? path.resolve(serverOpt) : null;
  let source = serverOpt ? "explicit" : null;
  if (!target) {
    const root = discoverInstalledEnpinRoot();
    if (!root) {
      throw new Error("Could not locate an installed enpin package. Pass --server <enpin-mcp exe | enpin-mcp.mjs>.");
    }
    const exe = path.join(root, "bin", `enpin-mcp-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`);
    const mjs = path.join(root, "tools", "enpin-mcp.mjs");
    if (fs.existsSync(exe)) {
      target = exe;
      source = "installed-exe";
    } else if (fs.existsSync(mjs)) {
      target = mjs;
      source = "installed-mjs";
    } else {
      throw new Error(`Installed enpin at ${root} has neither bin/enpin-mcp-${process.platform}-${process.arch} nor tools/enpin-mcp.mjs.`);
    }
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`--server path is not a file: ${target}`);
  }
  const kind = /\.(mjs|cjs|js)$/i.test(target) ? "mjs" : "exe";
  let packageVersion = null;
  let dir = path.dirname(target);
  for (let i = 0; i < 4 && !packageVersion; i++) {
    const pkg = readJsonSafe(path.join(dir, "package.json"));
    if (pkg?.name === "enpin" || pkg?.name === "pi-charset") packageVersion = pkg.version ?? null;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {
    path: target,
    source,
    kind,
    command: kind === "mjs" ? process.execPath : target,
    baseArgs: kind === "mjs" ? [target] : [],
    packageVersion,
  };
}

function globalNpmRoot() {
  const candidates = [];
  if (process.platform === "win32" && process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, "npm", "node_modules"));
  try {
    const res = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    });
    if (res.status === 0 && res.stdout.trim()) candidates.unshift(res.stdout.trim());
  } catch {
    // Fall through to well-known locations.
  }
  candidates.push(path.join(path.dirname(process.execPath), "node_modules"));
  return candidates.find((dir) => dir && fs.existsSync(dir)) ?? null;
}

function normalizeSdkEntry(dirOrFile) {
  const resolved = path.resolve(dirOrFile);
  if (!fs.existsSync(resolved)) return null;
  if (fs.statSync(resolved).isFile()) return resolved;
  const distEntry = path.join(resolved, "dist", "index.js");
  if (fs.existsSync(distEntry)) return distEntry;
  const pkg = readJsonSafe(path.join(resolved, "package.json"));
  const mainRel = pkg?.exports?.["."]?.import ?? pkg?.main;
  return typeof mainRel === "string" && fs.existsSync(path.resolve(resolved, mainRel)) ? path.resolve(resolved, mainRel) : null;
}

/**
 * Load @earendil-works/pi-coding-agent: --pi-sdk -> global npm root (the official 1.10.0 host) -> local ESM.
 * The local checkout's node_modules may hold an older SDK without the services/runtime APIs, so the
 * global install is preferred over ESM resolution.
 */
async function loadPiSdk(explicit) {
  if (explicit) {
    const entry = normalizeSdkEntry(explicit);
    if (!entry) throw new Error(`--pi-sdk path has no @earendil-works/pi-coding-agent entrypoint: ${explicit}`);
    const mod = await import(pathToFileURL(entry).href);
    return { mod, entryPath: entry, source: "explicit" };
  }
  const root = globalNpmRoot();
  const globalEntry = root ? normalizeSdkEntry(path.join(root, "@earendil-works", "pi-coding-agent")) : null;
  if (globalEntry) {
    const mod = await import(pathToFileURL(globalEntry).href);
    return { mod, entryPath: globalEntry, source: "global-npm" };
  }
  const mod = await import("@earendil-works/pi-coding-agent");
  return { mod, entryPath: fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")), source: "local-esm" };
}

function buildFixtures(workspaceDir) {
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Small UTF-8 LF file: ASCII + CJK + an astral character, so a BOM-less UTF-8 read has no badge line.
  const shortLines = [
    "# Enpin Pi direct smoke",
    "",
    "短名读取：电机 ✅ 𝄞",
    "const MOTOR_MAX_RPM = 3000; // 最大额定转速",
    "export const ok = true;",
  ];
  const shortBytes = Buffer.from(shortLines.join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "utf8-short.txt"), shortBytes);

  // Long UTF-8 LF file: every line mixes 2-, 3- and 4-byte characters so both the server's ~50 KiB read
  // budget and the Pi host's 20 KiB text limit cut inside multi-byte content.
  const longLines = [];
  for (let i = 1; i <= 600; i++) {
    longLines.push(`// 第${String(i).padStart(4, "0")}行 · 电机控制 ✅ 传感器「温度」= ${(i * 7) % 1000} °C — 汉字与 𝄞 混排，验证多字节分页与截断边界 (line ${i})`);
  }
  const longBytes = Buffer.from(longLines.join("\n") + "\n", "utf8");
  fs.mkdirSync(path.join(workspaceDir, "src"));
  fs.writeFileSync(path.join(workspaceDir, "src", "utf8-long.txt"), longBytes);

  // Strict GBK + CRLF embedded C file with Chinese comments and literals (no character outside GBK).
  const gbkLines = [
    "// 电机控制模块：过流保护与转速采样",
    "#include \"motor.h\"",
    "",
    "#define MOTOR_MAX_RPM 3000 // 最大额定转速",
    "#define OVERCURRENT_LIMIT_MA 4500 // 过流保护阈值（毫安）",
    "",
    "static const char *kFaultLabel = \"电机过流告警\";",
    "static const char *kNormalLabel = \"运行正常\";",
    "",
    "// 检查是否超过过流阈值或超速限制",
    "int motor_check_overcurrent(int current_ma, int rpm) {",
    "    if (current_ma > OVERCURRENT_LIMIT_MA) {",
    "        return 1; // 过流保护",
    "    }",
    "    if (rpm > MOTOR_MAX_RPM) {",
    "        return 2; // 超速告警",
    "    }",
    "    return 0;",
    "}",
  ];
  const gbkText = gbkLines.join("\r\n") + "\r\n";
  const gbkBytes = encodeGbk(gbkText);
  fs.mkdirSync(path.join(workspaceDir, "firmware"));
  const gbkAbs = path.join(workspaceDir, "firmware", "motor_ctrl.c");
  fs.writeFileSync(gbkAbs, gbkBytes);

  const edits = [
    { oldText: "#define MOTOR_MAX_RPM 3000", newText: "#define MOTOR_MAX_RPM 3600" },
    { oldText: "#define OVERCURRENT_LIMIT_MA 4500", newText: "#define OVERCURRENT_LIMIT_MA 5200" },
    { oldText: 'kFaultLabel = "电机过流告警"', newText: 'kFaultLabel = "电机过流停机"' },
  ];
  let editedText = gbkText;
  for (const e of edits) editedText = editedText.replace(e.oldText, e.newText);

  return {
    short: { rel: "utf8-short.txt", lines: shortLines, bytes: shortBytes },
    long: { rel: "src/utf8-long.txt", lines: longLines, bytes: longBytes },
    gbk: {
      rel: "firmware/motor_ctrl.c",
      abs: gbkAbs,
      lines: gbkLines,
      text: gbkText,
      bytes: gbkBytes,
      edits,
      editedBytes: encodeGbk(editedText),
    },
  };
}

function textOf(result) {
  if (!result) return "";
  return (Array.isArray(result.content) ? result.content : [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

// The Pi MCP adapter returns the whole CallToolResult as `structuredContent`, so the server's own
// structured payload (version, encoding, ...) is nested one level down.
function serverMetaOf(result) {
  const sc = result?.structuredContent;
  if (sc && typeof sc === "object" && sc.structuredContent && typeof sc.structuredContent === "object") {
    return sc.structuredContent;
  }
  return sc && typeof sc === "object" ? sc : null;
}

function snippet(text, max = 160) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/** Split a window view into body lines and its trailing "[Showing lines a-b of n ...]" notice, if any. */
function splitPageNotice(body) {
  const m = PAGE_NOTICE_RE.exec(body);
  if (!m) return { lines: body.split("\n"), notice: null };
  return { lines: body.slice(0, m.index).split("\n"), notice: { from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) } };
}

/** Strip the optional leading encoding badge and `[expectedVersion=<sha1>]` line from a read view. */
function parseView(text) {
  let rest = text;
  let badge = null;
  let textVersion = null;
  for (let i = 0; i < 2; i++) {
    const v = VERSION_LINE_RE.exec(rest);
    if (v) {
      textVersion = v[1];
      rest = rest.slice(v[0].length);
      continue;
    }
    const b = BADGE_RE.exec(rest);
    if (b) {
      badge = b[1];
      rest = rest.slice(b[0].length);
      continue;
    }
    break;
  }
  return { badge, textVersion, body: rest };
}

function gbkDecodes(buf) {
  try {
    decodeStrictGbk(buf);
    return true;
  } catch {
    return false;
  }
}

async function run(opts) {
  const startedAt = now();
  const report = {
    schema: "enpin-pi-direct-smoke/v1",
    createdAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    piSdk: null,
    server: null,
    isolation: null,
    session: null,
    checks: [],
    exit: null,
    summary: null,
    fatal: null,
  };
  const checks = report.checks;
  const check = (id, status, ms, detail = {}) => {
    checks.push({ id, status, ms: round(ms), ...detail });
    return status;
  };

  let server;
  try {
    server = resolveServer(opts.server);
  } catch (err) {
    report.fatal = { phase: "resolve-server", message: err.message };
    return report;
  }

  // Isolated agent directory: set before the SDK loads so getAgentDir() never points at ~/.pi/agent.
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "enpin-pi-direct-"));
  const workspaceDir = path.join(tempRoot, "workspace");
  const agentDir = path.join(tempRoot, "agent");
  const diagDir = path.join(tempRoot, "diag");
  fs.mkdirSync(agentDir);
  fs.mkdirSync(diagDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  // Neutralize any ENPIN_*/PI_CHARSET_* variables inherited from the user's shell (names recorded below).
  const inheritedEnpinEnv = Object.keys(process.env).filter((k) => /^(ENPIN|PI_CHARSET)_/.test(k)).sort();
  const serverEnv = {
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
  const fullOutputPaths = [];
  let modelRuntime = null;
  const finish = async () => {
    for (const p of fullOutputPaths) {
      // Pi saved the full text of a truncated result under the OS temp dir; remove our own copies.
      if (path.dirname(p) === os.tmpdir() && path.basename(p).startsWith("pi-mcp-")) fs.rmSync(p, { force: true });
    }
    if (modelRuntime) await modelRuntime.settleCredentialWrites().catch(() => {});
    if (report.isolation) {
      const mcpLog = path.join(agentDir, "mcp.log");
      report.isolation.mcpLogBytes = fs.existsSync(mcpLog) ? fs.statSync(mcpLog).size : 0;
      report.isolation.agentDirEntries = fs.readdirSync(agentDir).sort();
    }
    if (!opts.keep) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
        if (report.isolation) report.isolation.tempRemoved = true;
      } catch (err) {
        if (report.isolation) {
          report.isolation.tempRemoved = false;
          report.isolation.tempRemoveError = err.message;
        }
      }
    } else if (report.isolation) {
      report.isolation.tempRemoved = false;
    }
  };

  let pi;
  try {
    pi = await loadPiSdk(opts.piSdk);
  } catch (err) {
    report.fatal = { phase: "load-pi-sdk", message: err.message };
    await finish();
    return report;
  }
  const sdk = pi.mod;
  const sdkDir = path.dirname(pi.entryPath);
  const sdkPkg = readJsonSafe(path.join(sdkDir, "..", "package.json"));
  const missingApis = REQUIRED_SDK_APIS.filter((name) => sdk[name] === undefined);
  report.piSdk = {
    version: sdkPkg?.version ?? sdk.VERSION ?? "unknown",
    source: pi.source,
    entry: pi.entryPath,
    requiredApis: Object.fromEntries(REQUIRED_SDK_APIS.map((n) => [n, sdk[n] !== undefined])),
  };
  if (missingApis.length > 0) {
    report.fatal = {
      phase: "pi-sdk-apis",
      message: `Pi SDK ${report.piSdk.version} (${pi.source}) lacks required APIs: ${missingApis.join(", ")}. Pass --pi-sdk pointing at @earendil-works/pi-coding-agent >= 1.10.0.`,
    };
    await finish();
    return report;
  }

  const fixtures = buildFixtures(workspaceDir);
  const serverArgs = [...server.baseArgs, "--client", opts.client, "--cwd", workspaceDir];
  report.server = {
    path: server.path,
    source: server.source,
    kind: server.kind,
    packageVersion: server.packageVersion,
    command: server.command,
    args: serverArgs,
    client: opts.client,
    envOverrides: Object.keys(serverEnv),
    inheritedEnpinEnv,
    engine: null,
    reported: null,
  };
  report.isolation = {
    tempRoot,
    workspaceDir,
    agentDir,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    settingsManager: "in-memory",
    sessionManager: "in-memory",
    mcpConfig: "inline loadConfig (no mcp.json read)",
    model: "none (no prompt sent)",
    network: "none (ModelRuntime refreshOnCreate=false, allowModelNetwork=false)",
    enpinDiagnostics: "disabled",
  };

  // ---- Optional transport capture (server pid / stderr / exit) ---------------------------------------
  // `createDefaultTransport` is not re-exported from the package root; it lives next to the entrypoint.
  // When unavailable the smoke test still runs, only without pid/stderr evidence.
  const transport = { capture: "unavailable", handle: null, pid: undefined, exit: null, closeStartedAt: null };
  let createDefaultTransport = null;
  try {
    const runtimeModule = await import(pathToFileURL(path.join(sdkDir, "extensions", "mcp", "runtime.js")).href);
    createDefaultTransport = runtimeModule.createDefaultTransport ?? null;
  } catch {
    createDefaultTransport = null;
  }
  const createTransport = createDefaultTransport
    ? (entry, cwd, authProvider) => {
        const t = createDefaultTransport(entry, cwd, authProvider);
        transport.capture = "wrapped";
        transport.handle = t;
        const origStart = t.start.bind(t);
        t.start = async () => {
          await origStart();
          const child = t.child;
          if (child) {
            transport.pid = child.pid ?? t.pid;
            child.once("exit", (code, signal) => {
              transport.exit = {
                code,
                signal,
                msAfterCloseStart: transport.closeStartedAt === null ? null : round(now() - transport.closeStartedAt),
              };
            });
          }
        };
        const origClose = t.close.bind(t);
        t.close = async () => {
          transport.closeStartedAt ??= now();
          await origClose();
        };
        return t;
      }
    : undefined;

  // ---- Runtime: services -> session -> runtime -------------------------------------------------------
  const extensionErrors = [];
  const mcpExtension = sdk.createMcpExtension({
    loadConfig: () => ({
      servers: [
        {
          name: "enpin",
          source: "pi-direct-smoke.mjs",
          scope: "extension",
          config: {
            type: "stdio",
            command: server.command,
            args: serverArgs,
            cwd: workspaceDir,
            env: serverEnv,
            exposure: "direct",
            timeout: opts.timeoutMs,
          },
        },
      ],
      errors: [],
    }),
    logPath: path.join(agentDir, "mcp.log"),
    ...(createTransport ? { createTransport } : {}),
    startupWaitMs: opts.connectTimeoutMs,
  });

  modelRuntime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const settingsManager = sdk.SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const sessionManager = sdk.SessionManager.inMemory(workspaceDir);
  const resourceLoaderOptions = {
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    extensionFactories: [mcpExtension],
  };

  let runtime = null;
  let session = null;
  let createResult = null;
  // Reported by the server's `check` tool once connected; used to classify baseline failures.
  let engine = null;
  let serverVersion = server.packageVersion;
  try {
    const t0 = now();
    runtime = await sdk.createAgentSessionRuntime(
      async ({ cwd, agentDir: dir, sessionManager: sm, sessionStartEvent }) => {
        const services = await sdk.createAgentSessionServices({
          cwd,
          agentDir: dir,
          settingsManager,
          modelRuntime,
          resourceLoaderOptions,
        });
        createResult = await sdk.createAgentSessionFromServices({
          services,
          sessionManager: sm,
          sessionStartEvent,
          noTools: "builtin",
        });
        return { ...createResult, services, diagnostics: services.diagnostics };
      },
      { cwd: workspaceDir, agentDir, sessionManager },
    );
    const createMs = now() - t0;
    session = runtime.session;

    // Emits session_start; the MCP extension connects its servers in the background.
    await session.bindExtensions({ onError: (err) => extensionErrors.push({ event: err.event, error: err.error }) });

    const wanted = EXPECTED_TOOLS.map((t) => TOOL_PREFIX + t);
    const tConnect = now();
    let active = session.getActiveToolNames();
    while (!wanted.every((n) => active.includes(n))) {
      if (transport.exit) break;
      if (now() - tConnect > opts.connectTimeoutMs) break;
      await sleep(25);
      active = session.getActiveToolNames();
    }
    const connectMs = now() - tConnect;
    const connected = wanted.every((n) => active.includes(n));

    const allTools = session.getAllTools();
    const extensions = createResult?.extensionsResult?.extensions ?? [];
    const toolNames = allTools.map((t) => t.name);
    const mcpTools = allTools.filter((t) => t.name.startsWith(TOOL_PREFIX));
    const nonMcpActive = active.filter((n) => !n.startsWith(TOOL_PREFIX));
    const builtinActive = nonMcpActive.filter((n) => BUILTIN_TOOL_NAMES.has(n));
    const resourceTools = toolNames.filter((n) => RESOURCE_TOOL_NAMES.has(n));
    const systemPrompt = session.systemPrompt ?? "";
    report.session = {
      createMs: round(createMs),
      connectMs: round(connectMs),
      connected,
      extensionCount: extensions.length,
      extensionPaths: extensions.map((e) => e.path ?? e.name ?? "?"),
      modelFallbackMessage: runtime.modelFallbackMessage ?? null,
      diagnostics: (runtime.diagnostics ?? []).map((d) => `${d.type}: ${d.message}`),
      extensionErrors,
      activeToolNames: active,
      allToolNames: toolNames,
      mcpToolNames: mcpTools.map((t) => t.name),
      mcpExposures: Object.fromEntries(mcpTools.map((t) => [t.name, t.exposure])),
      nonMcpActive,
      builtinActive,
      resourceTools,
      duplicateToolNames: toolNames.filter((n, i) => toolNames.indexOf(n) !== i),
      systemPromptBytes: Buffer.byteLength(systemPrompt, "utf8"),
      systemPromptHasEnpinInstructions: systemPrompt.includes(ENPIN_INSTRUCTIONS_PHRASE),
      execPath: null,
    };

    // Tool execution through the session's own registry: prefer the wrapped active AgentTool (the object
    // the model's calls go through, extension context bound), else the raw registered definition.
    const execPath = {};
    const call = async (name, args) => {
      const wrapped = session.agent?.state?.tools?.find((t) => t.name === name);
      const def = wrapped ? null : session.getToolDefinition(name);
      if (!wrapped && !def) throw new Error(`Tool ${name} is not registered in the session`);
      execPath[name] = wrapped ? "agent.state.tools" : "getToolDefinition";
      const t0 = now();
      const result = wrapped
        ? await wrapped.execute(`smoke-${checks.length}`, args)
        : await def.execute(`smoke-${checks.length}`, args, undefined, undefined, undefined);
      return { result, ms: now() - t0, text: textOf(result), meta: serverMetaOf(result), isError: result?.isError === true };
    };
    const skip = (id, why) => check(id, "skip", 0, { reason: why });
    const guard = connected;

    // ---- Check: MCP connect through the official extension ----------------------------------------
    if (!connected) {
      check("mcp-connect", "fail", connectMs, {
        reason: transport.exit
          ? `server exited before tools registered (code=${transport.exit.code}, signal=${transport.exit.signal})`
          : `direct tools not active within ${opts.connectTimeoutMs}ms`,
        activeToolNames: active,
        serverStderr: snippet(transport.handle?.stderr ?? "", 400),
        extensionErrors,
      });
    } else {
      check("mcp-connect", "pass", connectMs, { activeToolCount: active.length });
    }

    // ---- Check: short tool names --------------------------------------------------------------------
    if (!guard) skip("short-names", "MCP not connected");
    else {
      const t0 = now();
      const expected = wanted.slice().sort();
      const got = mcpTools.map((t) => t.name).sort();
      const legacy = toolNames.filter((n) => /_(enpin|charset)_(read|write|edit|apply_patch|grep|check|fix)$/.test(n));
      const ok = JSON.stringify(got) === JSON.stringify(expected) && legacy.length === 0 && mcpTools.every((t) => t.exposure === "direct");
      check("short-names", ok ? "pass" : "fail", now() - t0, {
        got: mcpTools.map((t) => t.name.replace(TOOL_PREFIX, "")),
        legacyAliasTools: legacy,
        exposures: report.session.mcpExposures,
      });
    }

    // ---- Check: native tools not registered alongside (no duplication) ------------------------------
    {
      const t0 = now();
      const orchestrators = nonMcpActive.filter((n) => n === "codemode" || n === "tool_search");
      const ok =
        builtinActive.length === 0 &&
        orchestrators.length === 0 &&
        resourceTools.length === 0 &&
        nonMcpActive.length === 0 &&
        report.session.duplicateToolNames.length === 0 &&
        extensions.length === 1;
      check("no-native-duplication", ok ? "pass" : "fail", now() - t0, {
        noTools: "builtin",
        nonMcpActive,
        builtinActive,
        resourceTools,
        duplicateToolNames: report.session.duplicateToolNames,
        extensionCount: extensions.length,
        allToolCount: toolNames.length,
        systemPromptBytes: report.session.systemPromptBytes,
        systemPromptHasEnpinInstructions: report.session.systemPromptHasEnpinInstructions,
      });
    }

    // ---- Checks needing the server -----------------------------------------------------------------
    if (guard) {
      // initialize.serverInfo is not surfaced by the session; `check` reports engine + serverVersion.
      const c = await call(`${TOOL_PREFIX}check`, {});
      engine = c.meta?.engine ?? null;
      serverVersion = c.meta?.serverVersion ?? serverVersion;
      report.server.engine = engine;
      report.server.reported = { name: "enpin-mcp", version: serverVersion, engine, via: "check" };
      check("check-workspace", !c.isError && c.meta?.ok === true && typeof engine === "string" ? "pass" : "fail", c.ms, {
        engine,
        serverVersion,
        text: snippet(c.text, 200),
      });
    } else {
      skip("check-workspace", "MCP not connected");
    }

    // ---- Check: short UTF-8 read + text expectedVersion --------------------------------------------
    if (guard) {
      const r = await call(`${TOOL_PREFIX}read`, { path: fixtures.short.rel });
      const expectedSha = sha1Hex(fixtures.short.bytes);
      const version = r.meta?.version ?? null;
      const view = parseView(r.text);
      // agy/antigravity (and newer pi servers) put the version in the text header; the baseline's pi
      // client leaves it in structuredContent only.
      const textHasVersion = view.textVersion === expectedSha;
      const badgeOk = view.badge === null || UTF8_LF_BADGE_RE.test(view.badge);
      const bodyOk = view.body === fixtures.short.lines.join("\n");
      check("read-short-utf8", !r.isError && badgeOk && bodyOk && version === expectedSha && r.meta?.truncated === false ? "pass" : "fail", r.ms, {
        encoding: r.meta?.encoding ?? null,
        eol: r.meta?.eol ?? null,
        badge: view.badge,
        versionMatches: version === expectedSha,
        textBytes: Buffer.byteLength(r.text, "utf8"),
        structuredContentCarriesText: typeof r.meta?.text === "string",
        structuredContentBytes: Buffer.byteLength(JSON.stringify(r.result?.structuredContent ?? null), "utf8"),
        text: snippet(r.text, 120),
      });
      check("text-expected-version", textHasVersion ? "pass" : "fail", 0, {
        textHasExpectedVersion: textHasVersion,
        versionSource: textHasVersion ? "text" : version ? "structuredContent.version" : "none",
        ...(textHasVersion ? {} : { note: "model-facing text lacks [expectedVersion=sha1]; only structuredContent.version carries it" }),
      });
    } else {
      skip("read-short-utf8", "MCP not connected");
      skip("text-expected-version", "MCP not connected");
    }

    // ---- Check: long UTF-8 multi-byte read (server budget, host truncation, pagination) ------------
    if (guard) {
      const longSha = sha1Hex(fixtures.long.bytes);
      const expectedLines = fixtures.long.lines;
      const totalLines = expectedLines.length;

      // (a) Full read. The server always stops at its read budget and appends the continuation notice.
      // When the server text exceeds the Pi host's 20 KiB limit the host middle-cuts what the model sees
      // (losing the middle lines) and saves the full text to a temp file; pi-sized servers stay under the
      // limit so the model sees one contiguous window. Both must keep the model text bounded, multi-byte
      // safe, and the lines the server showed must be an exact prefix of the file.
      const full = await call(`${TOOL_PREFIX}read`, { path: fixtures.long.rel });
      const hostTruncated = HOST_TRUNCATION_HEADER_RE.test(full.text);
      const hostPath = full.result?.details?.fullOutputPath ?? null;
      if (hostPath) fullOutputPaths.push(hostPath);
      const savedBytes = hostPath && fs.existsSync(hostPath) ? fs.readFileSync(hostPath) : null;
      const serverText = savedBytes ? savedBytes.toString("utf8") : full.text;
      const serverPage = splitPageNotice(parseView(serverText).body);
      const savedLinesMatchFile = serverPage.lines.length > 0 && serverPage.lines.every((l, i) => l === expectedLines[i]);
      // What the model actually reads: the head+tail the host kept, or the whole server text.
      const modelText = hostTruncated
        ? full.text.replace(HOST_TRUNCATION_HEADER_RE, "").replace(HOST_FULL_OUTPUT_RE, "")
        : full.text;
      const modelTextBytes = Buffer.byteLength(modelText, "utf8");
      check(
        "read-long-utf8-full",
        !full.isError && full.meta?.version === longSha && full.meta?.truncated === true && serverPage.notice !== null &&
          !hostTruncated && !hostPath && savedLinesMatchFile && serverPage.notice.from === 1 &&
          serverPage.notice.to === serverPage.lines.length && serverPage.notice.total === totalLines &&
          modelTextBytes <= HOST_TRUNCATION_MAX_BYTES && !full.text.includes("\uFFFD")
          ? "pass" : "fail",
        full.ms,
        {
          fileBytes: fixtures.long.bytes.length,
          totalLines,
          serverTruncated: full.meta?.truncated === true,
          serverLinesShown: serverPage.notice?.to ?? null,
          serverTextBytes: Buffer.byteLength(serverText, "utf8"),
          hostTruncated,
          hostFullOutputSaved: Boolean(hostPath),
          modelSeesContiguousWindow: !hostTruncated && !hostPath && savedLinesMatchFile,
          modelFacingTextBytes: modelTextBytes,
          structuredContentBytes: Buffer.byteLength(JSON.stringify(full.result?.structuredContent ?? null), "utf8"),
          containsReplacementChar: full.text.includes("\uFFFD"),
          textHead: snippet(full.text.split("\n")[0], 120),
        },
      );

      // (b) Pagination: fixed windows that each stay under the host limit; bodies must reassemble exactly.
      const pageSize = 80;
      const pages = [];
      let reassembled = [];
      let maxPageBytes = 0;
      const tPages = now();
      for (let offset = 1; offset <= totalLines; offset += pageSize) {
        const p = await call(`${TOOL_PREFIX}read`, { path: fixtures.long.rel, offset, limit: pageSize });
        const bytes = Buffer.byteLength(p.text, "utf8");
        maxPageBytes = Math.max(maxPageBytes, bytes);
        const page = splitPageNotice(parseView(p.text).body);
        const expect = expectedLines.slice(offset - 1, offset - 1 + pageSize);
        const isLast = offset - 1 + pageSize >= totalLines;
        const linesOk = page.lines.length === expect.length && page.lines.every((l, i) => l === expect[i]);
        const noticeOk = isLast
          ? page.notice === null && p.meta?.truncated === false
          : page.notice !== null && page.notice.from === offset && page.notice.to === offset - 1 + page.lines.length && p.meta?.truncated === true;
        const hostCut = HOST_TRUNCATION_HEADER_RE.test(p.text);
        const versionOk = p.meta?.version === longSha;
        const ok = !p.isError && linesOk && noticeOk && !hostCut && versionOk && !p.text.includes("\uFFFD");
        if (!ok) pages.push({ offset, lines: page.lines.length, bytes, truncated: p.meta?.truncated, notice: page.notice, hostCut, versionOk, linesOk });
        reassembled = reassembled.concat(page.lines);
      }
      const pagesMs = now() - tPages;
      const reassembledOk = reassembled.length === totalLines && reassembled.every((l, i) => l === expectedLines[i]);
      check("read-long-utf8-pagination", pages.length === 0 && reassembledOk ? "pass" : "fail", pagesMs, {
        pageSize,
        pageCount: Math.ceil(totalLines / pageSize),
        maxPageTextBytes: maxPageBytes,
        hostTruncationAvoided: maxPageBytes <= HOST_TRUNCATION_MAX_BYTES,
        reassembledLines: reassembled.length,
        reassembledMatchesFile: reassembledOk,
        ...(pages.length ? { failedPages: pages } : {}),
      });

      // (c) ranges view: two disjoint multi-byte slices in one call.
      const rg = await call(`${TOOL_PREFIX}read`, { path: fixtures.long.rel, ranges: [[10, 12], [590, 600]] });
      const rgLines = parseView(rg.text).body.split("\n").filter((l) => !RANGE_MARKER_RE.test(l));
      const rgExpect = [...expectedLines.slice(9, 12), ...expectedLines.slice(589, 600)];
      check("read-long-utf8-ranges", !rg.isError && rg.meta?.version === longSha && rgLines.length === rgExpect.length && rgLines.every((l, i) => l === rgExpect[i]) ? "pass" : "fail", rg.ms, {
        lines: rgLines.length,
        view: rg.meta?.view ?? null,
        truncated: rg.meta?.truncated ?? null,
      });
    } else {
      skip("read-long-utf8-full", "MCP not connected");
      skip("read-long-utf8-pagination", "MCP not connected");
      skip("read-long-utf8-ranges", "MCP not connected");
    }

    // Check the model-facing output independently of the server's structured copy.
    if (opts.extended && !guard) throw new Error("Extended checks require connected MCP tools");
    if (opts.extended && guard) {
      const source = "src/large.ts";
      const declarations = Array.from({ length: 220 }, (_, i) =>
        "export function item" + i + "() { return '" + "字符𝄞".repeat(12) + "'; }");
      const code = Buffer.from(["export function large() {", ...fixtures.long.lines, "}", ...declarations, ""].join("\n"));
      fs.writeFileSync(path.join(workspaceDir, source), code);
      const sha = sha1Hex(code);
      const wide = "src/wide.txt";
      const wideBytes = Buffer.from("汉𝄞".repeat(5000) + "\nend\n");
      fs.writeFileSync(path.join(workspaceDir, wide), wideBytes);
      const marker = (v) => "[expectedVersion=" + v + "]";
      const short = fixtures.short;
      const long = fixtures.long;
      const cases = [
        ["short-batch", { paths: [short.rel, fixtures.gbk.rel] }, [sha1Hex(short.bytes), sha1Hex(fixtures.gbk.bytes)], ["MOTOR_MAX_RPM", "过流保护"]],
        ["large-batch", { paths: [long.rel, source] }, [sha1Hex(long.bytes), sha], [long.lines[0], "function large"]],
        ["outline", { path: source, outline: true }, [sha], ["function large"]],
        ["symbol", { path: source, symbol: "large" }, [sha], ["function large"]],
        ["ranges", { path: long.rel, ranges: [[1, 250], [401, 600]] }, [sha1Hex(long.bytes)], [long.lines[0]]],
        ["hashlines", { path: long.rel, hashlines: true }, [sha1Hex(long.bytes)], [long.lines[0]]],
        ["wide-line", { path: wide }, [sha1Hex(wideBytes)], []],
      ];
      for (const [id, args, versions, fragments] of cases) {
        const res = await call(TOOL_PREFIX + "read", args);
        const saved = res.result?.details?.fullOutputPath;
        if (saved) fullOutputPaths.push(saved);
        const bytes = Buffer.byteLength(res.text);
        const bounded = !saved && !HOST_TRUNCATION_HEADER_RE.test(res.text) &&
          !res.text.includes("\uFFFD") && bytes <= HOST_TRUNCATION_MAX_BYTES;
        const visible = versions.every(v => res.text.includes(marker(v)));
        const intact = fragments.every(f => res.text.includes(f));
        const notice = id === "wide-line"
          ? /(?:exceed|too (?:long|large)|oversiz|truncat|omitted)/i.test(res.text) && /grep|smaller|split/i.test(res.text)
          : /truncat|showing|offset=|too (?:long|large)|exceed|omitted|smaller|split|budget|partial/i.test(res.text);
        const pass = bounded && !res.isError && visible && intact && (id === "short-batch" || notice);
        check("direct-" + id, pass ? "pass" : "fail", res.ms, {
          bytes, bounded, visible, intact, notice, isError: res.isError, tail: snippet(res.text.slice(-150)),
        });
      }
      const rel = "roundtrip.txt";
      const content = "测试 version\n";
      const w = await call(TOOL_PREFIX + "write", { path: rel, content });
      const exact = !w.isError && fs.readFileSync(path.join(workspaceDir, rel)).equals(Buffer.from(content));
      check("direct-write-version", exact && w.text.includes(marker(sha1Hex(Buffer.from(content)))) ? "pass" : "fail", w.ms, { exact });
    }

    // ---- Check: GBK + CRLF read, expectedVersion-guarded edit, stale rejection, undo --------------
    if (guard) {
      const rel = fixtures.gbk.rel;
      const originalBytes = fixtures.gbk.bytes;
      const originalSha = sha1Hex(originalBytes);

      const r = await call(`${TOOL_PREFIX}read`, { path: rel });
      const view = parseView(r.text);
      const badgeOk = view.badge !== null && GBK_CRLF_BADGE_RE.test(view.badge);
      const bodyOk = `${view.body.split("\n").join("\r\n")}\r\n` === fixtures.gbk.text;
      check("read-gbk-crlf", !r.isError && badgeOk && bodyOk && r.meta?.encoding === "GBK" && r.meta?.eol === "CRLF" && r.meta?.version === originalSha && r.meta?.truncated === false && !r.text.includes("\uFFFD") ? "pass" : "fail", r.ms, {
        encoding: r.meta?.encoding ?? null,
        eol: r.meta?.eol ?? null,
        badge: view.badge,
        versionMatches: r.meta?.version === originalSha,
        textBytes: Buffer.byteLength(r.text, "utf8"),
      });

      // Stale version first (file untouched): must be refused with on-disk bytes unchanged. Node reports
      // this through the read-baseline path (STALE_READ), Rust as STALE_VERSION; both are refusals.
      const s = await call(`${TOOL_PREFIX}edit`, { path: rel, edits: fixtures.gbk.edits, expectedVersion: "0".repeat(40) });
      const diskAfterStale = fs.readFileSync(fixtures.gbk.abs);
      const staleCode = s.meta?.code ?? s.meta?.error?.code ?? null;
      check("edit-gbk-crlf-stale-rejected", s.isError && /STALE_(VERSION|READ)/.test(s.text) && s.meta?.outcome === "not_applied" && diskAfterStale.equals(originalBytes) ? "pass" : "fail", s.ms, {
        isError: s.isError,
        code: staleCode,
        outcome: s.meta?.outcome ?? null,
        diskUnchanged: diskAfterStale.equals(originalBytes),
        text: snippet(s.text, 160),
      });

      // Correct expectedVersion from the read: on-disk bytes must become the exact GBK + CRLF expectation.
      const version = r.meta?.version ?? null;
      const e = await call(`${TOOL_PREFIX}edit`, { path: rel, edits: fixtures.gbk.edits, expectedVersion: version, callerId: "pi-direct-smoke" });
      const diskAfterEdit = fs.readFileSync(fixtures.gbk.abs);
      check("edit-gbk-crlf-expected-version", !e.isError && e.meta?.applied === true && diskAfterEdit.equals(fixtures.gbk.editedBytes) ? "pass" : "fail", e.ms, {
        expectedVersion: version,
        encodingAfter: e.meta?.encoding ?? null,
        eolAfter: e.meta?.eol ?? null,
        newVersion: e.meta?.version ?? null,
        undoId: e.meta?.undoId ?? null,
        editCount: e.meta?.editCount ?? null,
        diskMatchesExpectedGbkCrlf: diskAfterEdit.equals(fixtures.gbk.editedBytes),
        diskDecodesAsGbk: gbkDecodes(diskAfterEdit),
        text: snippet(e.text.split("\n")[0], 120),
      });

      // Re-read after the edit: new version, still GBK + CRLF.
      const editedSha = sha1Hex(fixtures.gbk.editedBytes);
      if (opts.extended) {
        check("direct-edit-version", e.text.includes("[expectedVersion=" + editedSha + "]") ? "pass" : "fail", e.ms, {});
      }
      const r2 = await call(`${TOOL_PREFIX}read`, { path: rel });
      const r2Badge = parseView(r2.text).badge;
      check("read-gbk-crlf-after-edit", r2.meta?.version === editedSha && r2.meta?.encoding === "GBK" && r2.meta?.eol === "CRLF" && r2Badge !== null && GBK_CRLF_BADGE_RE.test(r2Badge) ? "pass" : "fail", r2.ms, {
        versionMatches: r2.meta?.version === editedSha,
        encoding: r2.meta?.encoding ?? null,
        eol: r2.meta?.eol ?? null,
        badge: r2Badge,
      });

      // Undo restores the original bytes (and therefore the original version). Node reports `applied`, Rust does not.
      const u = await call(`${TOOL_PREFIX}fix`, { action: "undo", path: rel });
      const diskAfterUndo = fs.readFileSync(fixtures.gbk.abs);
      const r3 = await call(`${TOOL_PREFIX}read`, { path: rel });
      const undoItems = Array.isArray(u.meta?.items) ? u.meta.items.length : null;
      check("undo-gbk-crlf", !u.isError && u.meta?.ok === true && u.meta?.applied !== false && undoItems === 1 && diskAfterUndo.equals(originalBytes) && r3.meta?.version === originalSha ? "pass" : "fail", u.ms + r3.ms, {
        undoItems,
        diskRestored: diskAfterUndo.equals(originalBytes),
        versionRestored: r3.meta?.version === originalSha,
        text: snippet(u.text, 120),
      });
      report.session.execPath = execPath;
    } else {
      skip("read-gbk-crlf", "MCP not connected");
      skip("edit-gbk-crlf-stale-rejected", "MCP not connected");
      skip("edit-gbk-crlf-expected-version", "MCP not connected");
      skip("read-gbk-crlf-after-edit", "MCP not connected");
      skip("undo-gbk-crlf", "MCP not connected");
    }
  } catch (err) {
    report.fatal = { phase: "run", message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined };
  } finally {
    // ---- Always dispose: session_shutdown closes the stdio server, then the session is invalidated --
    if (runtime) {
      const t0 = now();
      let disposeError = null;
      try {
        await runtime.dispose();
      } catch (err) {
        disposeError = err instanceof Error ? err.message : String(err);
      }
      const disposeMs = now() - t0;
      await sleep(50);
      let serverGone = null;
      if (typeof transport.pid === "number") {
        try {
          process.kill(transport.pid, 0);
          serverGone = false;
        } catch (err) {
          serverGone = err?.code === "ESRCH";
        }
      }
      const activeResources = process.getActiveResourcesInfo().reduce((acc, name) => ((acc[name] = (acc[name] ?? 0) + 1), acc), {});
      report.exit = {
        disposeMs: round(disposeMs),
        disposeError,
        transportCapture: transport.capture,
        serverPid: transport.pid ?? null,
        serverExit: transport.exit,
        serverGoneAfterDispose: serverGone,
        serverStderrTail: transport.handle ? snippet(transport.handle.stderr ?? "", 600) || null : null,
        activeResourcesAfterDispose: activeResources,
        exitWatchdogMs: opts.exitWatchdogMs,
      };
      const captured = transport.capture === "wrapped";
      const exitOk = disposeError === null && (!captured || (transport.exit !== null && serverGone === true));
      check("exit-clean", exitOk ? "pass" : "fail", disposeMs, {
        serverExitCode: transport.exit?.code ?? null,
        serverExitSignal: transport.exit?.signal ?? null,
        serverMsAfterStdinClose: transport.exit?.msAfterCloseStart ?? null,
        serverGoneAfterDispose: serverGone,
      });
    }
    await finish();
  }

  // ---- Summary ----------------------------------------------------------------------------------------
  const failed = checks.filter((c) => c.status === "fail").map((c) => c.id);
  // Explicit candidates can share the installed release version. Never waive their failures.
  const baseline = server.source.startsWith("installed-") && opts.client === "pi";
  const knownFor = baseline ? KNOWN_BASELINE_FAILURES[serverVersion] ?? {} : {};
  const known = new Set([...(knownFor[engine ?? "unknown"] ?? []), ...(knownFor["*"] ?? [])]);
  const knownFailures = failed.filter((id) => known.has(id));
  const newFailures = failed.filter((id) => !known.has(id));
  report.summary = {
    ok: failed.length === 0 && !report.fatal,
    pass: checks.filter((c) => c.status === "pass").length,
    fail: failed.length,
    skip: checks.filter((c) => c.status === "skip").length,
    failedIds: failed,
    knownBaselineFailures: knownFailures,
    newFailures,
    baselineKey: `${serverVersion}/${engine ?? "unknown"}`,
    totalMs: round(now() - startedAt),
  };
  return report;
}

// ---- Entry ---------------------------------------------------------------------------------------------
const opts = parseCliArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
  process.exit(0);
}

run(opts).then(
  (report) => {
    const json = JSON.stringify(report, null, opts.pretty ? 2 : 0);
    process.stdout.write(json + "\n");
    if (opts.out) {
      const absOut = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, json + "\n", "utf8");
    }
    const failed = report.summary ? (opts.failOn === "new" ? report.summary.newFailures : report.summary.failedIds) : [];
    const code = report.fatal ? 2 : failed.length > 0 ? 1 : 0;
    if (report.summary) {
      process.stderr.write(
        `[pi-direct-smoke] ${report.summary.baselineKey} pi-sdk ${report.piSdk?.version ?? "?"} (${report.piSdk?.source ?? "?"}) ` +
          `pass=${report.summary.pass} fail=${report.summary.fail} skip=${report.summary.skip} known-baseline=${report.summary.knownBaselineFailures.length} ` +
          `new=${report.summary.newFailures.length} dispose=${report.exit?.disposeMs ?? "n/a"}ms exit=${code}\n`,
      );
    } else {
      process.stderr.write(`[pi-direct-smoke] fatal: ${report.fatal?.phase}: ${report.fatal?.message} exit=2\n`);
    }
    // If anything keeps the event loop alive after runtime.dispose() (a server that ignored stdin close,
    // an unclosed pipe), the process will not exit on its own; report that as a hang instead of stalling.
    const watchdog = setTimeout(() => {
      process.stderr.write(`[pi-direct-smoke] EXIT HANG: still alive ${opts.exitWatchdogMs}ms after runtime.dispose()\n`);
      process.exit(3);
    }, opts.exitWatchdogMs);
    watchdog.unref();
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`[pi-direct-smoke] Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(2);
  },
);
