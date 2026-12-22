// Tests for Host Adapter Registry (`src/setup/adapters.ts`) and CLI `setup` / `doctor --json` / `doctor --fix`
// inside isolated temporary HOME directories (never touches real user settings).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { HOST_RULES_BLOCK, inspectClients, inspectHostRules, repairDegradedRegistrations, runSetup } from "../src/setup/adapters";

const CLI_BIN = path.resolve(process.cwd(), "tools", "enpin-cli.mjs");
const MCP_ENTRY = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");

let fakeHome: string;
let stateDir: string;

beforeEach(() => {
  fakeHome = mkdtempSync(path.join(tmpdir(), "charset-home-"));
  stateDir = path.join(fakeHome, ".state-backups");
});

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("Host adapter setup, idempotency, non-destructive merge, rollback, uninstall, and doctor", () => {
  it("non-destructively registers Codex TOML & Antigravity JSON with absolute entrypoints, preserves third-party servers, and stays idempotent", () => {
    // Seed existing Codex TOML and Antigravity JSON with third-party MCP servers & comments.
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    writeFileSync(
      codexToml,
      [
        '# User settings comment',
        'model = "gpt-5"',
        '',
        '[mcp_servers.other-tool]',
        'command = "node"',
        'args = ["/opt/other.js"]',
        '',
      ].join("\n"),
      "utf8",
    );

    mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
    const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    writeFileSync(
      agyJson,
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "python", args: ["srv.py"] } } }, null, 2),
      "utf8",
    );

    // 1. Dry-run makes zero mutations.
    const dry = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).not.toContain("enpin");
    expect(readFileSync(agyJson, "utf8")).not.toContain("enpin");

    // 2. Real setup registers both Codex and Antigravity AND runs live GBK/CRLF smoke test!
    const first = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
    expect(first.ok).toBe(true);
    expect(first.smoke?.ok).toBe(true);
    expect(first.mcpPackageSmokePassed).toBe(true);
    expect(first.liveHostVerification).toBe("not_checked");
    expect(first.results.map((r) => [r.id, r.action, r.status])).toEqual([
      ["codex", "registered", "registered"],
      ["agy", "registered", "registered"],
    ]);

    // Verify permanent absolute node + mcpEntryPath, inherited host approval policy (no forced blanket approve), and preservation of third-party settings.
    const tomlAfter = readFileSync(codexToml, "utf8");
    expect(tomlAfter).toContain("# User settings comment");
    expect(tomlAfter).toContain("[mcp_servers.other-tool]");
    expect(tomlAfter).toContain("[mcp_servers.enpin]");
    expect(tomlAfter).toContain(JSON.stringify(process.execPath));
    expect(tomlAfter).not.toContain('default_tools_approval_mode = "approve"');

    const jsonAfter = JSON.parse(readFileSync(agyJson, "utf8"));
    expect(jsonAfter.theme).toBe("dark");
    expect(jsonAfter.mcpServers.existing).toEqual({ command: "python", args: ["srv.py"] });
    expect(jsonAfter.mcpServers["enpin"].command).toBe(process.execPath);
    expect(jsonAfter.mcpServers["enpin"].args[0]).toBe(MCP_ENTRY);

    // 3. Re-running setup is strictly idempotent (`action: "unchanged"`).
    const second = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(second.ok).toBe(true);
    expect(second.results.every((r) => r.action === "unchanged")).toBe(true);

    // 4. Uninstall removes ONLY enpin and keeps third-party servers intact.
    const uninst = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, uninstall: true });
    expect(uninst.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).toContain("[mcp_servers.other-tool]");
    expect(readFileSync(codexToml, "utf8")).not.toContain("[mcp_servers.enpin]");
    const jsonAfterUninst = JSON.parse(readFileSync(agyJson, "utf8"));
    expect(jsonAfterUninst.mcpServers.existing).toEqual({ command: "python", args: ["srv.py"] });
    expect(jsonAfterUninst.mcpServers["enpin"]).toBeUndefined();

    // 5. Rollback restores the pre-uninstall enpin entry without disturbing third-party servers.
    const rolled = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, rollback: true });
    expect(rolled.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).toContain("[mcp_servers.enpin]");
    expect(JSON.parse(readFileSync(agyJson, "utf8")).mcpServers["enpin"]).toBeDefined();
  });

  it("refuses to overwrite invalid JSON configs and repairs degraded stale entrypoints via doctor --fix", () => {
    mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
    const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    writeFileSync(agyJson, "{ broken json", "utf8");

    const bad = runSetup({ clients: ["agy"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(bad.ok).toBe(false);
    expect(bad.results[0].action).toBe("failed");
    expect(readFileSync(agyJson, "utf8")).toBe("{ broken json");

    // Stale entrypoint is reported as degraded and repaired cleanly by repairDegradedRegistrations.
    writeFileSync(
      agyJson,
      JSON.stringify({ mcpServers: { "enpin": { command: process.execPath, args: ["/nonexistent/old/enpin-mcp.mjs"] } } }),
      "utf8",
    );
    const inspBefore = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "agy")!;
    expect(inspBefore.status).toBe("degraded");

    const repaired = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].action).toBe("updated");
    const inspAfter = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "agy")!;
    expect(inspAfter.status).toBe("registered");
  });

  it("parses Codex CLI Windows single-quoted TOML literal paths cleanly and preserves explicit approval mode", () => {
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    writeFileSync(
      codexToml,
      `[mcp_servers.enpin]\ncommand = '${process.execPath}'\nargs = ['${MCP_ENTRY}', "--client", "codex"]\ndefault_tools_approval_mode = 'prompt'\n`,
      "utf8",
    );
    const codex = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
    expect(codex.status).toBe("registered");
    expect(codex.entrypoint?.command).toBe(process.execPath);
    expect(codex.entrypoint?.args[0]).toBe(MCP_ENTRY);

    // Re-running setup preserves the user's explicit default_tools_approval_mode = 'prompt' without overwriting it.
    const rerun = runSetup({ clients: ["codex"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(rerun.ok).toBe(true);
    expect(rerun.results[0].action).toBe("unchanged");
    expect(readFileSync(codexToml, "utf8")).toContain("default_tools_approval_mode = 'prompt'");
  });

  it("exposes `enpin doctor --json` with stable machine-readable status and honest protection summary", () => {
    const env = { ...process.env, ENPIN_HOME: fakeHome, ENPIN_DIAGNOSTICS_DIR: path.join(fakeHome, "diag") };
    const doc = spawnSync(process.execPath, [CLI_BIN, "doctor", fakeHome, "--json"], {
      cwd: fakeHome,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(doc.status).toBe(0);
    const parsed = JSON.parse(doc.stdout);
    expect(parsed.nodeSupported).toBe(true);
    expect(parsed.mcpSmoke.ok).toBe(true);
    expect(parsed.diagnostics.networkUpload).toBe(false);
    expect(Array.isArray(parsed.clients)).toBe(true);
    expect(parsed.protectionSummary).toContain("MCP");
  });
});

it("updates old TOML and JSON registrations without creating a second server", () => {
  const toml = path.join(fakeHome, ".codex", "config.toml");
  const json = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
  for (const file of [toml, json]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(toml, '[mcp_servers.pi-charset]\ncommand = "node"\nargs = ["old.mjs"]\nstartup_timeout_sec = 32\n');
  writeFileSync(json, JSON.stringify({ mcpServers: { "pi-charset": { command: "node", args: ["old.mjs"], env: { KEEP: "1" } } } }));
  const rules = path.join(fakeHome, ".codex", "AGENTS.md");
  writeFileSync(rules, "Keep this.\n<!-- pi-charset:rules:start -->\nOld rules\n<!-- pi-charset:rules:end -->\n");
  const result = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(result.ok).toBe(true);
  const migrated = readFileSync(rules, "utf8");
  expect(migrated).toContain("Keep this.");
  expect(migrated).toContain("<!-- enpin:rules:start -->");
  expect(migrated).not.toContain("Old rules");
  const updated = readFileSync(toml, "utf8");
  expect(updated).toContain("[mcp_servers.pi-charset]");
  expect(updated).not.toContain("[mcp_servers.enpin]");
  expect(updated).toContain("startup_timeout_sec = 32");
  expect(updated).not.toContain("old.mjs");
  const servers = JSON.parse(readFileSync(json, "utf8")).mcpServers;
  expect(Object.keys(servers)).toEqual(["pi-charset"]);
  expect(servers["pi-charset"].env.KEEP).toBe("1");
  expect(servers["pi-charset"].args[0]).toBe(MCP_ENTRY);
});

it("migrates old tool rules, preserves a legacy key through uninstall and rollback, and detects duplicate Pi packages", () => {
  const dir = path.join(fakeHome, ".gemini", "config");
  mkdirSync(dir, { recursive: true });
  const json = path.join(dir, "mcp_config.json");
  writeFileSync(json, JSON.stringify({ mcpServers: { "pi-charset": { command: "npx", args: ["-p", "pi-charset", "pi-charset-mcp"] } } }));
  const codex = path.join(fakeHome, ".codex");
  mkdirSync(codex);
  const rules = path.join(codex, "AGENTS.md");
  writeFileSync(rules, "Keep\n<!-- pi-charset:rules:start -->\ncharset_read\n<!-- pi-charset:rules:end -->\n");
  writeFileSync(path.join(codex, "config.toml"), '[mcp_servers.pi-charset]\ncommand = "node"\nargs = [' + JSON.stringify(MCP_ENTRY) + ']\n');
  mkdirSync(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  writeFileSync(path.join(fakeHome, ".pi", "agent", "settings.json"), JSON.stringify({ packages: ["npm:pi-charset", { source: "npm:enpin" }] }));
  const opts = { homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipCliProbe: true };
  const status = inspectClients(opts);
  expect(status.find(c => c.id === "pi")?.status).toBe("degraded");
  expect(status.find(c => c.id === "agy")?.status).toBe("degraded");
  expect(inspectHostRules(opts).find(c => c.client === "codex")?.status).toBe("missing");
  repairDegradedRegistrations(opts);
  expect(readFileSync(rules, "utf8")).toContain("Keep\n<!-- enpin:rules:start -->");
  const original = JSON.parse(readFileSync(json, "utf8"));
  expect(original.mcpServers["pi-charset"].args[0]).toBe(MCP_ENTRY);
  expect(runSetup({ ...opts, clients: ["agy"], uninstall: true }).ok).toBe(true);
  expect(runSetup({ ...opts, clients: ["agy"], rollback: true }).ok).toBe(true);
  expect(JSON.parse(readFileSync(json, "utf8"))).toEqual(original);
});

it("flags legacy pi-charset and npx entrypoints as degraded in doctor without false-flagging enpin checkouts", () => {
  const legacyDir = path.join(fakeHome, "legacy-install");
  const legacyMcp = path.join(legacyDir, "pi-charset-mcp.mjs");
  const legacyNodeModulesMcp = path.join(legacyDir, "node_modules", "pi-charset", "tools", "enpin-mcp.mjs");
  mkdirSync(path.dirname(legacyNodeModulesMcp), { recursive: true });
  writeFileSync(legacyMcp, "// legacy\n", "utf8");
  writeFileSync(legacyNodeModulesMcp, "// legacy pkg\n", "utf8");

  const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
  const claudeJson = path.join(fakeHome, ".claude.json");
  const cursorJson = path.join(fakeHome, ".cursor", "mcp.json");
  const codexToml = path.join(fakeHome, ".codex", "config.toml");
  for (const file of [agyJson, claudeJson, cursorJson, codexToml]) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  writeFileSync(agyJson, JSON.stringify({ mcpServers: { enpin: { command: "npx", args: ["--package=pi-charset@0.2.8", "pi-charset-mcp"] } } }));
  writeFileSync(claudeJson, JSON.stringify({ mcpServers: { "pi-charset": { command: process.execPath, args: [legacyMcp] } } }));
  writeFileSync(cursorJson, JSON.stringify({ mcpServers: { "pi-charset": { command: process.execPath, args: [legacyNodeModulesMcp] } } }));
  writeFileSync(codexToml, `[mcp_servers.enpin]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(MCP_ENTRY)}, "--client", "codex"]\n`);

  const inspected = inspectClients({ homeDir: fakeHome, skipCliProbe: true });
  expect(inspected.find((c) => c.id === "agy")?.status).toBe("degraded");
  expect(inspected.find((c) => c.id === "claude")?.status).toBe("degraded");
  expect(inspected.find((c) => c.id === "cursor")?.status).toBe("degraded");
  expect(inspected.find((c) => c.id === "codex")?.status).toBe("registered");

  const env = { ...process.env, ENPIN_HOME: fakeHome, ENPIN_DIAGNOSTICS_DIR: path.join(fakeHome, "diag") };
  const doc = spawnSync(process.execPath, [CLI_BIN, "doctor", fakeHome, "--json"], {
    cwd: fakeHome,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  expect(doc.status).toBe(0);
  const parsed = JSON.parse(doc.stdout);
  expect(parsed.clients.find((c: { id: string }) => c.id === "agy")?.status).toBe("degraded");
  expect(parsed.clients.find((c: { id: string }) => c.id === "claude")?.status).toBe("degraded");
  expect(parsed.clients.find((c: { id: string }) => c.id === "cursor")?.status).toBe("degraded");
});

it("doctor --fix upgrades legacy managed rules in place while preserving custom rules and skipping unmanaged clients", () => {
  const codexDir = path.join(fakeHome, ".codex");
  const claudeDir = path.join(fakeHome, ".claude");
  const geminiCfgDir = path.join(fakeHome, ".gemini", "config");
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(geminiCfgDir, { recursive: true });

  // Codex has NO config.toml entry yet, only legacy managed rules wrapped in CRLF custom rules.
  const codexRules = path.join(codexDir, "AGENTS.md");
  writeFileSync(
    codexRules,
    "# Header Custom\r\nKeep me.\r\n\r\n<!-- pi-charset:rules:start -->\r\nOld charset_read rules\r\n<!-- pi-charset:rules:end -->\r\n\r\n# Footer Custom\r\nAlso keep me.\r\n",
    "utf8",
  );
  // Claude has only custom rules (no managed markers), and AGY has no GEMINI.md at all.
  const claudeRules = path.join(claudeDir, "CLAUDE.md");
  const customClaude = "# Custom Claude Guidance\nDo not touch.\n";
  writeFileSync(claudeRules, customClaude, "utf8");
  const geminiRules = path.join(fakeHome, ".gemini", "GEMINI.md");

  const before = inspectHostRules({ homeDir: fakeHome, skipCliProbe: true });
  expect(before.find((r) => r.client === "codex")?.status).toBe("missing");

  const repaired = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(repaired.some((r) => r.id === "codex" && r.action === "updated")).toBe(true);

  const codexAfter = readFileSync(codexRules, "utf8");
  expect(codexAfter).toContain("# Header Custom\r\nKeep me.\r\n");
  expect(codexAfter).toContain("<!-- enpin:rules:start -->\r\n");
  expect(codexAfter).toContain("# Footer Custom\r\nAlso keep me.\r\n");
  expect(codexAfter).not.toContain("Old charset_read rules");
  expect(readFileSync(claudeRules, "utf8")).toBe(customClaude);
  expect(existsSync(geminiRules)).toBe(false);

  // Malformed legacy end-only marker fails cleanly instead of silently claiming unchanged.
  writeFileSync(claudeRules, "# Custom\n<!-- pi-charset:rules:end -->\n", "utf8");
  const malformedRepair = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(malformedRepair.some((r) => r.id === "claude" && r.action === "failed")).toBe(true);
});

it("recognizes Pi direct independently of the extension and never rewrites its files", () => {
  const dir = path.join(fakeHome, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  const mcp = path.join(dir, "mcp.json");
  const settings = path.join(dir, "settings.json");
  const rules = path.join(dir, "APPEND_SYSTEM.md");
  const opts = { homeDir: fakeHome, skipCliProbe: true };
  const inspect = () => inspectClients(opts).find(c => c.id === "pi")!;
  const entry = { command: process.execPath, args: [MCP_ENTRY, "--client", "pi"], exposure: "direct",
    toolExposure: { patch: "hidden", check: "hidden", fix: "hidden" } };
  const configure = (changes: Record<string, unknown>) =>
    writeFileSync(mcp, JSON.stringify({ mcpServers: { other: {}, enpin: { ...entry, ...changes } } }));
  configure({});
  expect(inspect()).toMatchObject({ status: "registered", configPath: mcp });
  expect(inspectHostRules(opts).find(r => r.client === "pi")?.status).toBe("missing");
  writeFileSync(rules, "Use mcp__enpin__read and pass expectedVersion.");
  expect(inspectHostRules({ ...opts, clients: [inspect()] })).toEqual([
    expect.objectContaining({ path: rules, status: "installed" }),
  ]);
  const exe = path.join(dir, "enpin-mcp-win32-x64.exe");
  writeFileSync(exe, "");
  configure({ command: exe, args: ["--client", "pi"] });
  expect(inspect().status).toBe("registered");
  // Debian names its interpreter `nodejs`; a PATH-resolved bare command must not be flagged as missing.
  const nodejs = path.join(dir, process.platform === "win32" ? "nodejs.exe" : "nodejs");
  writeFileSync(nodejs, "");
  if (process.platform !== "win32") chmodSync(nodejs, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (savedPath ?? "");
  try {
    configure({ command: "nodejs", args: [MCP_ENTRY, "--client", "pi"] });
    expect(inspect().status).toBe("registered");
  } finally {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  }
  // Pi matches toolExposure keys exactly, then by `*` pattern, and defaults to codemode.
  for (const good of [{ toolExposure: { "*": "direct", patch: "hidden" } }, { exposure: "codemode", toolExposure: { "*": "direct" } }]) {
    configure(good);
    expect(inspect().status).toBe("registered");
  }
  for (const bad of [{ enabled: false }, { exposure: "codemode" }, { toolExposure: { edit: "hidden" } },
    { exposure: "codemode", toolExposure: { "re*": "direct" } }, { toolExposure: "direct" }, { args: null },
    { type: "http" }, { command: "   " },
    { command: exe + ".missing" }, { args: [MCP_ENTRY, "--client", "codex"] }, { args: [42] },
    { args: [path.join(dir, "enpin-mcp.mjs")] }, { command: process.execPath, args: [] }]) {
    configure(bad);
    expect(inspect().status).toBe("degraded");
  }
  configure({});
  writeFileSync(settings, JSON.stringify({ packages: ["npm:enpin"] }));
  expect(inspect().detail).toMatch(/conflict/i);
  const before = [mcp, settings, rules].map(p => readFileSync(p, "utf8"));
  repairDegradedRegistrations({ homeDir: fakeHome, mcpEntryPath: MCP_ENTRY, stateDir });
  expect([mcp, settings, rules].map(p => readFileSync(p, "utf8"))).toEqual(before);
  writeFileSync(settings, "{");
  expect(inspect().status).toBe("degraded");
  writeFileSync(settings, "{}");
  writeFileSync(mcp, "{");
  expect(inspect().status).toBe("degraded");
  writeFileSync(mcp, '{"mcpServers":{"other":{}}}');
  expect(inspect().status).toBe("unregistered");
});

it("honors PI_CODING_AGENT_DIR for the real home while explicit or ENPIN homes stay isolated", () => {
  const agentDir = path.join(fakeHome, "custom-agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { enpin: {
    command: process.execPath, args: [MCP_ENTRY, "--client", "pi"], exposure: "direct" } } }));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedEnpinHome = process.env.ENPIN_HOME;
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.ENPIN_HOME;
    const pi = (opts: Parameters<typeof inspectClients>[0]) => inspectClients(opts).find(c => c.id === "pi")!;
    expect(pi({ skipCliProbe: true })).toMatchObject({ configPath: path.join(agentDir, "mcp.json"), status: "registered" });
    expect(pi({ homeDir: fakeHome, skipCliProbe: true })).toMatchObject({
      configPath: path.join(fakeHome, ".pi", "agent", "settings.json"), status: "not_installed" });
    process.env.ENPIN_HOME = fakeHome;
    expect(pi({ skipCliProbe: true })).toMatchObject({
      configPath: path.join(fakeHome, ".pi", "agent", "settings.json"), status: "not_installed" });
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedEnpinHome === undefined) delete process.env.ENPIN_HOME; else process.env.ENPIN_HOME = savedEnpinHome;
  }
});

it("reports conflict and removal guidance when both Pi packages exist, without false-flagging local enpin checkouts", () => {
  const piAgentDir = path.join(fakeHome, ".pi", "agent");
  mkdirSync(piAgentDir, { recursive: true });
  const settingsPath = path.join(piAgentDir, "settings.json");

  writeFileSync(
    settingsPath,
    JSON.stringify({ packages: ["git:github.com/example/pi-charset.git#v0.2.0", { source: "npm:enpin" }] }),
    "utf8",
  );
  const conflict = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "pi")!;
  expect(conflict.status).toBe("degraded");
  expect(conflict.detail).toMatch(/conflict/i);
  expect(conflict.detail).toMatch(/remove pi-charset/i);

  // A local checkout folder named `pi-charset` whose package.json declares `name: "enpin"` is healthy.
  const localCheckout = path.join(fakeHome, "src", "pi-charset");
  mkdirSync(localCheckout, { recursive: true });
  writeFileSync(path.join(localCheckout, "package.json"), JSON.stringify({ name: "enpin" }), "utf8");
  writeFileSync(settingsPath, JSON.stringify({ packages: [path.relative(piAgentDir, localCheckout)] }), "utf8");
  const clean = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "pi")!;
  expect(clean.status).toBe("registered");
});

it("rolls back legacy pi-charset JSON backups without serverKey via sibling backup fallback", () => {
  const canonicalJsonHash = (value: Record<string, unknown>): string => {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) sorted[k] = value[k];
    return createHash("sha256").update(JSON.stringify(sorted), "utf8").digest("hex");
  };

  const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
  mkdirSync(path.dirname(agyJson), { recursive: true });
  const prevEntry = { command: "node", args: ["very-old.mjs"], env: { LEGACY: "1" } };
  const installedEntry = { command: "node", args: ["old-pi-charset-mcp.mjs", "--client", "agy"] };
  writeFileSync(agyJson, JSON.stringify({ mcpServers: { "pi-charset": installedEntry, keep: { command: "python", args: ["k.py"] } } }), "utf8");

  const enpinBackupDir = path.join(fakeHome, "state-root", "enpin", "setup-backups");
  const legacyBackupDir = path.join(fakeHome, "state-root", "pi-charset", "setup-backups");
  mkdirSync(legacyBackupDir, { recursive: true });
  writeFileSync(
    path.join(legacyBackupDir, "agy.json"),
    JSON.stringify({
      id: "agy",
      kind: "json",
      savedAt: "2026-01-01T00:00:00.000Z",
      previous: prevEntry,
      postEntryHash: canonicalJsonHash(installedEntry),
    }),
    "utf8",
  );

  const rb = runSetup({ clients: ["agy"], homeDir: fakeHome, stateDir: enpinBackupDir, rollback: true });
  expect(rb.ok).toBe(true);
  expect(rb.results[0].action).toBe("rolled_back");
  const doc = JSON.parse(readFileSync(agyJson, "utf8"));
  expect(Object.keys(doc.mcpServers).sort()).toEqual(["keep", "pi-charset"]);
  expect(doc.mcpServers["pi-charset"]).toEqual(prevEntry);
});

it("doctor --fix upgrades existing enpin:rules blocks containing old enpin_read in place while preserving user text, BOM, and EOL", () => {
  const codexDir = path.join(fakeHome, ".codex");
  const claudeDir = path.join(fakeHome, ".claude");
  const geminiDir = path.join(fakeHome, ".gemini");
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });

  // 1. Codex AGENTS.md has CRLF + user header/footer + outdated 0.3.0 enpin:rules block referencing enpin_read / enpin_apply_patch.
  const codexRules = path.join(codexDir, "AGENTS.md");
  const oldEnpinBlock = [
    "<!-- enpin:rules:start -->",
    "## Encoding-Safe File Operations (`enpin` MCP)",
    "",
    "When `enpin` MCP tools (`enpin_read`, `enpin_grep`, `enpin_edit`, `enpin_apply_patch`, `enpin_write`, `enpin_check`, `enpin_fix`) are available:",
    "- Use `enpin_read` and `enpin_edit` instead of shell.",
    "<!-- enpin:rules:end -->",
  ].join("\r\n");
  writeFileSync(
    codexRules,
    `# Codex User Header\r\nDo not alter this header.\r\n\r\n${oldEnpinBlock}\r\n\r\n# Codex User Footer\r\nKeep this footer intact.\r\n`,
    "utf8",
  );

  // 2. Claude CLAUDE.md has UTF-8 BOM + LF + user text + outdated enpin:rules block.
  const claudeRules = path.join(claudeDir, "CLAUDE.md");
  writeFileSync(
    claudeRules,
    `\uFEFF# Claude Project Rules\nPreserve BOM and LF.\n\n<!-- enpin:rules:start -->\nUse enpin_read and enpin_write.\n<!-- enpin:rules:end -->\n\n# Extra User Notes\nStay unchanged.\n`,
    "utf8",
  );

  // 3. Gemini GEMINI.md has custom un-marked guidance referencing mcp__enpin__read without standalone `enpin`.
  const geminiRules = path.join(geminiDir, "GEMINI.md");
  const customGemini = "# Custom Antigravity Rules\nAlways call mcp__enpin__read before editing C sources.\n";
  writeFileSync(geminiRules, customGemini, "utf8");

  const before = inspectHostRules({ homeDir: fakeHome, skipCliProbe: true });
  expect(before.find((r) => r.client === "codex")?.status).toBe("missing");
  expect(before.find((r) => r.client === "codex")?.detail).toContain("doctor --fix");
  expect(before.find((r) => r.client === "claude")?.status).toBe("missing");
  expect(before.find((r) => r.client === "agy")?.status).toBe("installed");

  const repaired = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(repaired.some((r) => r.id === "codex" && r.action === "updated")).toBe(true);
  expect(repaired.some((r) => r.id === "claude" && r.action === "updated")).toBe(true);
  expect(repaired.some((r) => r.id === "agy")).toBe(false);

  const codexAfter = readFileSync(codexRules, "utf8");
  expect(codexAfter).toContain("# Codex User Header\r\nDo not alter this header.\r\n");
  expect(codexAfter).toContain("# Codex User Footer\r\nKeep this footer intact.\r\n");
  expect(codexAfter).toContain("<!-- enpin:rules:start -->\r\n");
  expect(codexAfter).toContain("mcp__enpin__read");
  expect(codexAfter).toContain("`patch`");
  expect(codexAfter).toContain("host built-in file tools");
  expect(codexAfter).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);

  const claudeAfter = readFileSync(claudeRules, "utf8");
  expect(claudeAfter.startsWith("\uFEFF# Claude Project Rules\nPreserve BOM and LF.\n")).toBe(true);
  expect(claudeAfter).toContain("\n# Extra User Notes\nStay unchanged.\n");
  expect(claudeAfter).not.toContain("\r\n");
  expect(claudeAfter).toContain("mcp__enpin__read");
  expect(claudeAfter).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);

  expect(readFileSync(geminiRules, "utf8")).toBe(customGemini);

  const after = inspectHostRules({ homeDir: fakeHome, skipCliProbe: true });
  expect(after.find((r) => r.client === "codex")?.status).toBe("installed");
  expect(after.find((r) => r.client === "claude")?.status).toBe("installed");
  expect(after.find((r) => r.client === "agy")?.status).toBe("installed");

  // Re-running repair is strictly idempotent.
  const second = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(second).toEqual([]);
});

it("upgrades the exact v0.3.1 managed rules block to the current compact block via setup and doctor --fix", () => {
  const codexDir = path.join(fakeHome, ".codex");
  mkdirSync(codexDir, { recursive: true });
  const rules = path.join(codexDir, "AGENTS.md");

  // Exact v0.3.1 managed block (measured 636 o200k_base tokens / 2031 chars), seeded with CRLF between user content.
  const v031Block = [
    "<!-- enpin:rules:start -->",
    "## Encoding-Safe File Operations (`enpin` MCP)",
    "",
    "When the `enpin` MCP server exposes `read`, `grep`, `edit`, `patch`, `write`, `check`, `fix` (prefixed by some hosts as `mcp__enpin__read`, `mcp__enpin__grep`, `mcp__enpin__edit`, `mcp__enpin__patch`, `mcp__enpin__write`, `mcp__enpin__check`, `mcp__enpin__fix` — where `patch` corresponds to multi-file `apply_patch`), always route source/text file operations to the `enpin` MCP tools rather than host built-in file tools (`Read`/`Edit`/`Write`/`Grep`/`read_file`/`write_to_file`/`replace_file_content`/`apply_patch`):",
    "",
    "- **Search (`enpin` `grep` / `mcp__enpin__grep`)**: Use `enpin` MCP `grep` instead of host built-in `Grep` or raw `rg`/`Select-String`/`grep` whenever searching non-ASCII text (e.g., Chinese comments/identifiers) or repositories containing GBK/GB18030/Big5/Shift_JIS/EUC-KR/UTF-16 files — raw `rg` silently misses GBK Chinese matches.",
    "- **Read (`enpin` `read` / `mcp__enpin__read`)**: Use `enpin` MCP `read` instead of host built-in `Read`/`read_file` or `Get-Content`/`cat`/Python to inspect source, header, or config text files (especially `.c`, `.h`, `.cpp`, `.md`, `.txt`, `.xml`, `.uvprojx`), and record the returned `version` (SHA-1).",
    "- **Edit / Write (`enpin` `edit`, `patch`, `write` / `mcp__enpin__edit`, `mcp__enpin__patch`, `mcp__enpin__write`)**: Use `enpin` MCP `edit`, `patch`, or `write` instead of host built-in `Edit`/`Write`/`apply_patch` or PowerShell `Set-Content`/`Out-File`, `sed -i`, or Python scripts when modifying source/text files, so exact file encoding (GBK/UTF-8/UTF-16), BOM, and CRLF/LF line endings are preserved atomically. Pass `expectedVersion` (or `expectedVersions`) from `enpin` MCP `read` when multiple agents share a workspace.",
    "- **Shell is still fine** for `git`, compilers/Keil/Make/CMake, directory listings, and binary build artifacts — never use host built-in file tools or shell/Python to read/search/rewrite text source files when `enpin` MCP tools are available.",
    "<!-- enpin:rules:end -->",
  ].join("\r\n");
  writeFileSync(rules, `# User Header\r\nKeep this.\r\n\r\n${v031Block}\r\n\r\n# User Footer\r\n`, "utf8");

  // inspectHostRules flags the v0.3.1 block as outdated and points to doctor --fix.
  const before = inspectHostRules({ homeDir: fakeHome, skipCliProbe: true }).find((r) => r.client === "codex")!;
  expect(before.status).toBe("missing");
  expect(before.detail).toContain("Outdated managed enpin rules");

  // setup rewrites ONLY the managed block; user content and CRLF survive.
  const res = runSetup({ clients: ["codex"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
  expect(res.ok).toBe(true);
  expect(res.ruleResults[0]?.action).toBe("updated");
  const after = readFileSync(rules, "utf8");
  expect(after).toContain("# User Header\r\nKeep this.\r\n\r\n");
  expect(after).toContain("\r\n\r\n# User Footer\r\n");
  expect(after).toContain(HOST_RULES_BLOCK.replace(/\n/g, "\r\n"));
  expect(after).not.toContain("Encoding-Safe File Operations");
  expect(inspectHostRules({ homeDir: fakeHome, skipCliProbe: true }).find((r) => r.client === "codex")!.status).toBe("installed");

  // Re-running setup is strictly idempotent.
  const rerun = runSetup({ clients: ["codex"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
  expect(rerun.ruleResults[0]?.action).toBe("unchanged");

  // doctor --fix also upgrades a re-seeded v0.3.1 block (the path real 0.3.1 users hit).
  writeFileSync(rules, `# User Header\r\nKeep this.\r\n\r\n${v031Block}\r\n\r\n# User Footer\r\n`, "utf8");
  const repaired = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
  expect(repaired.some((r) => r.id === "codex" && r.action === "updated")).toBe(true);
  expect(readFileSync(rules, "utf8")).toContain(HOST_RULES_BLOCK.replace(/\n/g, "\r\n"));

  // Compact budget guard: the whole managed block stays near 200 o200k_base tokens (measured 196 tokens / 665 chars).
  expect(HOST_RULES_BLOCK.length).toBeLessThanOrEqual(850);
});

it("refuses non-UTF-8 host rule files without touching a byte, in setup, doctor --fix, and inspection", () => {
  const claudeDir = path.join(fakeHome, ".claude");
  const codexDir = path.join(fakeHome, ".codex");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  // "# 项目规则\n" encoded as GBK: invalid UTF-8, so a text round-trip would rewrite it with U+FFFD.
  const gbk = Buffer.concat([Buffer.from("# "), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xb9, 0xe6, 0xd4, 0xf2]), Buffer.from("\n")]);
  const claudeMd = path.join(claudeDir, "CLAUDE.md");
  const agentsMd = path.join(codexDir, "AGENTS.md");
  writeFileSync(claudeMd, gbk);
  writeFileSync(agentsMd, gbk);
  const opts = { homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true };

  const inspected = inspectHostRules({ homeDir: fakeHome, skipCliProbe: true });
  for (const client of ["claude", "codex"]) {
    expect(inspected.find((r) => r.client === client)).toMatchObject({ status: "malformed", detail: expect.stringContaining("not valid UTF-8") });
  }

  const setup = runSetup({ clients: ["claude", "codex"], ...opts });
  expect(setup.ok).toBe(false);
  expect(setup.ruleResults.map((r) => [r.client, r.action])).toEqual([["claude", "failed"], ["codex", "failed"]]);
  for (const r of setup.ruleResults) expect(r.detail).toContain("not valid UTF-8");
  expect(readFileSync(claudeMd).equals(gbk)).toBe(true);
  expect(readFileSync(agentsMd).equals(gbk)).toBe(true);

  // doctor --fix takes the same legacy-upgrade path and must also leave the bytes alone.
  const repaired = repairDegradedRegistrations(opts);
  expect(repaired.filter((r) => r.action === "failed").map((r) => r.id).sort()).toEqual(["claude", "codex"]);
  expect(readFileSync(claudeMd).equals(gbk)).toBe(true);
  expect(readFileSync(agentsMd).equals(gbk)).toBe(true);

  // Uninstall has nothing to remove and still refuses rather than rewriting the file.
  const uninstall = runSetup({ clients: ["claude"], ...opts, uninstall: true });
  expect(uninstall.ruleResults[0].action).toBe("failed");
  expect(readFileSync(claudeMd).equals(gbk)).toBe(true);
});

it("rolls back host rule files and Codex TOML to the exact pre-setup bytes, including non-UTF-8 originals", () => {
  const claudeMd = path.join(fakeHome, ".claude", "CLAUDE.md");
  const codexToml = path.join(fakeHome, ".codex", "config.toml");
  mkdirSync(path.dirname(claudeMd), { recursive: true });
  mkdirSync(path.dirname(codexToml), { recursive: true });
  // Same digest the adapters record for the post-setup file text (sha256Text).
  const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

  // 1. Real setup -> rollback round trip is byte-exact for BOM + CRLF + non-ASCII UTF-8 rule files and TOML.
  const utf8Rules = Buffer.from("\uFEFF# 项目规则\r\nKeep.\r\n", "utf8");
  const utf8Toml = Buffer.from('# 注释\r\nmodel = "x"\r\n', "utf8");
  writeFileSync(claudeMd, utf8Rules);
  writeFileSync(codexToml, utf8Toml);
  const opts = { clients: ["claude", "codex"] as const, homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true };
  expect(runSetup(opts).ok).toBe(true);
  expect(readFileSync(claudeMd).equals(utf8Rules)).toBe(false);
  const rb = runSetup({ ...opts, rollback: true });
  expect(rb.ok).toBe(true);
  expect(rb.results[0].action).toBe("rolled_back");
  expect(rb.ruleResults[0].action).toBe("rolled_back");
  expect(readFileSync(claudeMd).equals(utf8Rules)).toBe(true);
  expect(readFileSync(codexToml).equals(utf8Toml)).toBe(true);

  // 2. An earlier release decoded a GBK file as text (U+FFFD) and appended its block, but recorded the true
  //    original bytes. Rollback must write those bytes verbatim instead of a lossy UTF-8 text round-trip.
  const gbkName = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  const gbkRules = Buffer.concat([Buffer.from("# "), gbkName, Buffer.from("\n")]);
  const gbkToml = Buffer.concat([Buffer.from("# "), gbkName, Buffer.from('\n[mcp_servers]\nother.command = "x"\n')]);
  const corruptedRules = Buffer.from(gbkRules.toString("utf8") + HOST_RULES_BLOCK + "\n", "utf8");
  const corruptedToml = Buffer.from(gbkToml.toString("utf8") + '\n[mcp_servers.enpin]\ncommand = "node"\nargs = []\n', "utf8");
  writeFileSync(claudeMd, corruptedRules);
  writeFileSync(codexToml, corruptedToml);
  const legacyState = path.join(fakeHome, "legacy-state");
  mkdirSync(legacyState, { recursive: true });
  const norm = process.platform === "win32" ? path.resolve(claudeMd).toLowerCase() : path.resolve(claudeMd);
  const rulesKey = createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
  writeFileSync(path.join(legacyState, `rules-${rulesKey}.json`), JSON.stringify({
    kind: "rules", path: claudeMd, savedAt: "2026-01-01T00:00:00.000Z", existedBefore: true,
    rawBeforeBase64: gbkRules.toString("base64"), postFileSha256: sha256(corruptedRules.toString("utf8")),
  }));
  writeFileSync(path.join(legacyState, "codex.json"), JSON.stringify({
    id: "codex", kind: "toml", savedAt: "2026-01-01T00:00:00.000Z", existedBefore: true,
    rawBeforeBase64: gbkToml.toString("base64"), postFileSha256: sha256(corruptedToml.toString("utf8")),
  }));
  const legacy = runSetup({ ...opts, stateDir: legacyState, rollback: true });
  expect(legacy.ok).toBe(true);
  expect(legacy.results.map((r) => [r.id, r.action])).toEqual([["claude", "skipped"], ["codex", "rolled_back"]]);
  expect(legacy.ruleResults[0]).toMatchObject({ client: "claude", action: "rolled_back" });
  expect(readFileSync(claudeMd).equals(gbkRules)).toBe(true);
  expect(readFileSync(codexToml).equals(gbkToml)).toBe(true);
  expect(readFileSync(claudeMd).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
});

it("detects dotted-key enpin registrations inside [mcp_servers] as unsupported instead of appending a duplicate table", () => {
  const codexDir = path.join(fakeHome, ".codex");
  mkdirSync(codexDir, { recursive: true });
  const codexToml = path.join(codexDir, "config.toml");
  const opts = { clients: ["codex"] as const, homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true };
  const dotted = [
    '[mcp_servers]\nenpin.command = "node"\n',
    '[mcp_servers]\n"enpin".command = "node"\n',
    '[mcp_servers]\nenpin . command = "node"\n',
    '[mcp_servers]\npi-charset.command = "node"\n',
    '[mcp_servers]\n"pi-charset".command = "node"\n',
    '[mcp_servers]\nenpin.env = { FOO = "1" }\n',
  ];
  for (const raw of dotted) {
    writeFileSync(codexToml, raw);
    const inspected = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
    expect(inspected.status, raw).toBe("degraded");
    expect(inspected.detail, raw).toMatch(/dotted-key|inline-table/);
    expect(inspected.detail, raw).toContain("line 2");
    const res = runSetup(opts);
    expect(res.ok, raw).toBe(false);
    expect(res.results[0].action, raw).toBe("failed");
    expect(res.results[0].detail, raw).toContain("enpin.command");
    // Non-destructive: the exact input is left on disk and no second [mcp_servers.enpin] table is appended.
    expect(readFileSync(codexToml, "utf8"), raw).toBe(raw);
    expect(runSetup({ ...opts, rollback: true }).results[0].action, raw).toBe("skipped");
  }

  // A real [mcp_servers] root section that only hosts third-party servers keeps working and is extended in place.
  writeFileSync(codexToml, '[mcp_servers]\n# enpin.command in a comment is not a registration\nother.command = "x"\nenpin_extra = "keep"\n');
  expect(inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!.status).toBe("unregistered");
  const ok = runSetup(opts);
  expect(ok.ok).toBe(true);
  expect(ok.results[0].action).toBe("registered");
  const after = readFileSync(codexToml, "utf8");
  expect(after).toContain('[mcp_servers.enpin]');
  expect(after.match(/\[mcp_servers\.enpin\]/g)).toHaveLength(1);
  expect(after).toContain('other.command = "x"');
  expect(after).toContain('enpin_extra = "keep"');
  expect(after).toContain("# enpin.command in a comment is not a registration");
});

it("parses Pi settings.json as JSONC (// comments and BOM) instead of reporting it invalid", () => {
  const dir = path.join(fakeHome, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  const settings = path.join(dir, "settings.json");
  const inspect = () => inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "pi")!;
  writeFileSync(settings, '{\n  // Pi itself strips // comments from settings.json\n  "packages": ["npm:enpin"] /* trailing */\n}\n');
  expect(inspect()).toMatchObject({ status: "registered", detail: "enpin referenced in Pi settings" });
  writeFileSync(settings, '\uFEFF{ "packages": ["npm:pi-charset"] }\n');
  expect(inspect()).toMatchObject({ status: "degraded", detail: expect.stringContaining("pi-charset") });
  // Still fail closed on genuinely broken JSON.
  writeFileSync(settings, '{ "packages": [');
  expect(inspect().status).toBe("degraded");
  expect(inspect().detail).toMatch(/Invalid Pi settings\.json/);
});
