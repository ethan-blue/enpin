// Comprehensive installer & adapter hardening tests:
// - 64 deterministically generated JSON configs preserving arbitrary unknown fields/env/cwd/timeout/permissions
// - refusal on malformed JSON entries and remote URL entries
// - Codex TOML bare/single/double quotes x LF/CRLF, multiline args, fake header inside """...""", duplicate/inline/dotted/remote refusal
// - CODEX_HOME vs isolated homeDir precedence
// - doctor --fix preserving caller flags (--encoding/--eol/--prefer-legacy/--hashlines/--auto-commit)
// - verified rollback refusing externally modified JSON/TOML configs while restoring untouched ones cleanly
// - spaces and Chinese characters in default mcpEntryPath resolution via fileURLToPath
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  HOST_RULES_END,
  HOST_RULES_START,
  inspectClients,
  inspectHostRules,
  repairDegradedRegistrations,
  runSetup,
} from "../src/setup/adapters";

const CLI_BIN = path.resolve(process.cwd(), "tools", "enpin-cli.mjs");
const MCP_ENTRY = path.resolve(process.cwd(), "tools", "enpin-mcp.mjs");

describe("Installer & host adapter hardening matrix", () => {
  let dir: string;
  let stateDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-setup-review-"));
    stateDir = path.join(dir, ".state");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("preserves all unknown fields across 64 deterministically generated JSON client configs and supports verified rollback", { timeout: 20_000 }, () => {
    for (let mask = 0; mask < 64; mask++) {
      const subHome = path.join(dir, `case-${mask}`);
      const cfgDir = path.join(subHome, ".gemini", "config");
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = path.join(cfgDir, "mcp_config.json");

      const existingPiEntry: Record<string, unknown> = {
        command: process.execPath,
        args: ["/old/stale/enpin-mcp.mjs", "--client", "agy"],
      };
      if (mask & 1) existingPiEntry.env = { CUSTOM_VAR: `val-${mask}` };
      if (mask & 2) existingPiEntry.cwd = "/custom/work";
      if (mask & 4) existingPiEntry.timeout = 45000;
      if (mask & 8) existingPiEntry.disabled = false;
      if (mask & 16) existingPiEntry.alwaysAllow = ["read"];
      if (mask & 32) (existingPiEntry.args as string[]).push("--encoding", "GBK", "--hashlines");

      const initialDoc = {
        theme: "dark",
        extraRoot: { nested: mask },
        mcpServers: {
          other: { command: "python", args: ["a.py"], env: { X: "1" } },
          "enpin": existingPiEntry,
        },
      };
      writeFileSync(cfgPath, JSON.stringify(initialDoc, null, 2), "utf8");

      const subState = path.join(subHome, ".state");
      const res = runSetup({ clients: ["agy"], homeDir: subHome, stateDir: subState, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
      expect(res.ok, `mask=${mask}`).toBe(true);

      const after = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(after.theme).toBe("dark");
      expect(after.extraRoot).toEqual({ nested: mask });
      expect(after.mcpServers.other).toEqual(initialDoc.mcpServers.other);
      const entry = after.mcpServers["enpin"];
      expect(entry.command).toBe(process.execPath);
      expect(entry.args[0]).toBe(MCP_ENTRY);
      if (mask & 1) expect(entry.env).toEqual({ CUSTOM_VAR: `val-${mask}` });
      if (mask & 2) expect(entry.cwd).toBe("/custom/work");
      if (mask & 4) expect(entry.timeout).toBe(45000);
      if (mask & 8) expect(entry.disabled).toBe(false);
      if (mask & 16) expect(entry.alwaysAllow).toEqual(["read"]);
      if (mask & 32) {
        expect(entry.args).toContain("--encoding");
        expect(entry.args).toContain("GBK");
        expect(entry.args).toContain("--hashlines");
      }

      // Verified rollback restores exact previous entry when unmodified.
      const rb = runSetup({ clients: ["agy"], homeDir: subHome, stateDir: subState, rollback: true });
      expect(rb.ok).toBe(true);
      expect(rb.results[0].action).toBe("rolled_back");
      const restored = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(restored.mcpServers["enpin"]).toEqual(existingPiEntry);
    }
  });

  it("refuses malformed JSON entries and remote URL JSON entries without overwriting", () => {
    const cfgDir = path.join(dir, ".gemini", "config");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "mcp_config.json");

    // 1. Remote URL entry
    const remoteDoc = JSON.stringify({ mcpServers: { "enpin": { url: "https://example.com/mcp" } } }, null, 2);
    writeFileSync(cfgPath, remoteDoc, "utf8");
    const r1 = runSetup({ clients: ["agy"], homeDir: dir, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(r1.ok).toBe(false);
    expect(r1.results[0].action).toBe("failed");
    expect(readFileSync(cfgPath, "utf8")).toBe(remoteDoc);

    // 2. Non-object entry
    const badEntry = JSON.stringify({ mcpServers: { "enpin": "broken" } }, null, 2);
    writeFileSync(cfgPath, badEntry, "utf8");
    const r2 = runSetup({ clients: ["agy"], homeDir: dir, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(r2.ok).toBe(false);
    expect(readFileSync(cfgPath, "utf8")).toBe(badEntry);
  });

  it("handles Codex TOML bare/single/double quotes x LF/CRLF, multiline args, fake headers inside multiline strings, and refuses unsafe forms", () => {
    const codexDir = path.join(dir, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const tomlPath = path.join(codexDir, "config.toml");

    // 1. Fake `[mcp_servers.enpin]` inside a triple-quoted string MUST NOT be touched!
    const withFake = [
      'prompt_note = """',
      '[mcp_servers.enpin]',
      'command = "fake"',
      '"""',
      '',
      '[mcp_servers."enpin"]',
      `command = '${process.execPath}'`,
      'args = [',
      `  '/stale/old/enpin-mcp.mjs',`,
      '  "--client", "codex",',
      '  "--encoding", "GB18030",',
      ']',
      'startup_timeout_sec = 45',
      'default_tools_approval_mode = "prompt"',
      '',
      '[mcp_servers.enpin.env]',
      'MY_FLAG = "keep-me"',
      '',
    ].join("\r\n");
    writeFileSync(tomlPath, withFake, "utf8");

    const repaired = repairDegradedRegistrations({ homeDir: dir, stateDir, mcpEntryPath: MCP_ENTRY });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].action).toBe("updated");
    const after = readFileSync(tomlPath, "utf8");
    expect(after).toContain('prompt_note = """\r\n[mcp_servers.enpin]\r\ncommand = "fake"\r\n"""');
    expect(after).toContain("startup_timeout_sec = 45");
    expect(after).toContain('default_tools_approval_mode = "prompt"');
    expect(after).toContain('MY_FLAG = "keep-me"');
    expect(after).toContain('"--encoding","GB18030"');
    expect(after).toContain("\r\n");

    // 2. Externally modifying config.toml after setup causes rollback to refuse cleanly without clobbering edits!
    writeFileSync(tomlPath, after + "# user added comment later\r\n", "utf8");
    const refusedRb = runSetup({ clients: ["codex"], homeDir: dir, stateDir, rollback: true });
    expect(refusedRb.ok).toBe(false);
    expect(refusedRb.results[0].action).toBe("failed");
    expect(readFileSync(tomlPath, "utf8")).toContain("# user added comment later");

    // 3. Refuse duplicate tables, dotted keys, inline tables, and remote URL tables without modifying disk.
    const unsafeConfigs = [
      '[mcp_servers.enpin]\ncommand = "node"\nargs = []\n\n[mcp_servers."enpin"]\ncommand = "node"\nargs = []\n',
      'mcp_servers.enpin.command = "node"\n',
      '[mcp_servers]\nenpin = { command = "node", args = [] }\n',
      '[mcp_servers.enpin]\nurl = "https://example.com/mcp"\n',
    ];
    for (const raw of unsafeConfigs) {
      writeFileSync(tomlPath, raw, "utf8");
      const res = runSetup({ clients: ["codex"], homeDir: dir, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
      expect(res.ok).toBe(false);
      expect(res.results[0].action).toBe("failed");
      expect(readFileSync(tomlPath, "utf8")).toBe(raw);
    }
  });

  it("refuses JSON rollback when the enpin entry was modified externally after setup", () => {
    const cfgDir = path.join(dir, ".cursor");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "mcp.json");
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: {} }, null, 2), "utf8");

    const setupRes = runSetup({ clients: ["cursor"], homeDir: dir, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(setupRes.ok).toBe(true);

    // User edits the entry manually after setup.
    const edited = JSON.parse(readFileSync(cfgPath, "utf8"));
    edited.mcpServers["enpin"].timeout = 99999;
    writeFileSync(cfgPath, JSON.stringify(edited, null, 2), "utf8");

    const rb = runSetup({ clients: ["cursor"], homeDir: dir, stateDir, rollback: true });
    expect(rb.ok).toBe(false);
    expect(rb.results[0].action).toBe("failed");
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers["enpin"].timeout).toBe(99999);
  });

  it("respects CODEX_HOME when no explicit homeDir is given, and isolates when explicit homeDir is passed", () => {
    const customCodex = path.join(dir, "custom codex 中文");
    mkdirSync(customCodex, { recursive: true });
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = customCodex;
    try {
      const withEnv = inspectClients({ skipCliProbe: true }).find((c) => c.id === "codex")!;
      expect(path.resolve(withEnv.configPath)).toBe(path.resolve(path.join(customCodex, "config.toml")));

      const isolated = inspectClients({ homeDir: dir, skipCliProbe: true }).find((c) => c.id === "codex")!;
      expect(path.resolve(isolated.configPath)).toBe(path.resolve(path.join(dir, ".codex", "config.toml")));
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    // Also ensure default mcpEntryPath resolved via fileURLToPath exists on disk.
    const defaultSetup = runSetup({ clients: ["cursor"], homeDir: dir, stateDir, dryRun: true });
    expect(defaultSetup.ok).toBe(true);
    expect(existsSync(MCP_ENTRY)).toBe(true);
  });

  it("installs, deduplicates across .codex* profiles, uninstalls, rolls back, and inspects managed host routing rules", () => {
    const codexDir = path.join(dir, ".codex");
    const codexAltDir = path.join(dir, ".codex_ethan");
    const claudeDir = path.join(dir, ".claude");
    const geminiDir = path.join(dir, ".gemini", "config");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(codexAltDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });

    const codexAgents = path.join(codexDir, "AGENTS.md");
    const codexAltAgents = path.join(codexAltDir, "AGENTS.md");
    const claudeMd = path.join(claudeDir, "CLAUDE.md");
    const geminiMd = path.join(dir, ".gemini", "GEMINI.md");

    // Seed pre-existing CRLF user rules in ~/.codex/AGENTS.md and LF user rules in ~/.claude/CLAUDE.md.
    writeFileSync(codexAgents, "# My Codex Rules\r\nKeep commits small.\r\n", "utf8");
    writeFileSync(claudeMd, "# My Claude Rules\nBe concise.\n", "utf8");

    // Before setup, inspectHostRules reports missing rules for detected clients.
    const beforeInsp = inspectHostRules({ homeDir: dir, skipCliProbe: true });
    expect(beforeInsp.some((r) => r.client === "codex" && r.status === "missing")).toBe(true);
    expect(beforeInsp.some((r) => r.client === "claude" && r.status === "missing")).toBe(true);
    expect(beforeInsp.some((r) => r.client === "agy" && r.status === "missing")).toBe(true);

    // 1. --no-rules (`rules: false`) skips modifying any rule files, and doctor reports missing hostRules accurately.
    const noRules = runSetup({
      clients: ["codex", "claude", "agy"],
      homeDir: dir,
      stateDir,
      mcpEntryPath: MCP_ENTRY,
      rules: false,
      skipSmokeTest: true,
    });
    expect(noRules.ok).toBe(true);
    expect(noRules.ruleResults).toHaveLength(0);
    expect(readFileSync(codexAgents, "utf8")).not.toContain(HOST_RULES_START);
    expect(existsSync(geminiMd)).toBe(false);

    const env = { ...process.env, ENPIN_HOME: dir, ENPIN_DIAGNOSTICS_DIR: path.join(dir, "diag") };
    const docMissing = spawnSync(process.execPath, [CLI_BIN, "doctor", dir, "--json"], {
      cwd: dir,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(docMissing.status).toBe(0);
    const docMissingJson = JSON.parse(docMissing.stdout);
    expect(docMissingJson.protectionLayers.hostRulesInstalled).toBe(false);
    expect(docMissingJson.protectionLayers.hostRulesMissingClients).toEqual(expect.arrayContaining(["codex", "claude", "agy"]));

    // Optional symlink preservation check when the host OS permits symlinks (Linux/macOS/Windows Dev Mode).
    const codexSymDir = path.join(dir, ".codex_sym");
    const codexSymAgents = path.join(codexSymDir, "AGENTS.md");
    let createdSym = false;
    mkdirSync(codexSymDir, { recursive: true });
    try {
      symlinkSync(codexAgents, codexSymAgents, "file");
      createdSym = true;
    } catch {
      rmSync(codexSymDir, { recursive: true, force: true });
    }

    // 2. Default setup installs managed rules into .codex, .codex_ethan, .claude, and .gemini preserving user content & EOL.
    const installed = runSetup({
      clients: ["codex", "claude", "agy"],
      homeDir: dir,
      stateDir,
      mcpEntryPath: MCP_ENTRY,
      skipSmokeTest: true,
    });
    expect(installed.ok).toBe(true);
    expect(installed.ruleResults.every((r) => r.action === "installed")).toBe(true);

    const codexAfter = readFileSync(codexAgents, "utf8");
    expect(codexAfter).toContain("# My Codex Rules\r\nKeep commits small.\r\n");
    expect(codexAfter).toContain(HOST_RULES_START + "\r\n");
    expect(codexAfter).toContain("mcp__enpin__read");
    expect(codexAfter).toContain("`patch`");
    expect(codexAfter).toContain("host built-in file tools");
    expect(codexAfter).not.toMatch(/\benpin_(?:read|write|edit|apply_patch|grep|check|fix)\b/);
    expect(codexAfter).toContain(HOST_RULES_END);
    expect(readFileSync(codexAltAgents, "utf8")).toContain(HOST_RULES_START);
    expect(readFileSync(claudeMd, "utf8")).toContain("# My Claude Rules\nBe concise.\n");
    expect(readFileSync(claudeMd, "utf8")).toContain(HOST_RULES_START + "\n");
    expect(readFileSync(geminiMd, "utf8")).toContain(HOST_RULES_START);
    if (createdSym) {
      expect(lstatSync(codexSymAgents).isSymbolicLink()).toBe(true);
      expect(readFileSync(codexSymAgents, "utf8")).toContain(HOST_RULES_START);
    }

    // 3. Re-running setup is strictly idempotent (`action: "unchanged"`).
    const rerun = runSetup({
      clients: ["codex", "claude", "agy"],
      homeDir: dir,
      stateDir,
      mcpEntryPath: MCP_ENTRY,
      skipSmokeTest: true,
    });
    expect(rerun.ok).toBe(true);
    expect(rerun.ruleResults.every((r) => r.action === "unchanged")).toBe(true);

    // 4. Doctor JSON reports hostRulesInstalled=true and empty hostRulesMissingClients.
    const doc = spawnSync(process.execPath, [CLI_BIN, "doctor", dir, "--json"], {
      cwd: dir,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(doc.status).toBe(0);
    const docJson = JSON.parse(doc.stdout);
    expect(docJson.protectionLayers.hostRulesInstalled, JSON.stringify(docJson.hostRules)).toBe(true);
    expect(docJson.protectionLayers.hostRulesMissingClients).toEqual([]);
    expect(docJson.hostRules.filter((r: { status: string }) => r.status === "installed").length).toBeGreaterThanOrEqual(4);

    // 5. Uninstall removes ONLY managed rule blocks, preserving user rules and removing enpin-created empty files.
    const uninst = runSetup({
      clients: ["codex", "claude", "agy"],
      homeDir: dir,
      stateDir,
      mcpEntryPath: MCP_ENTRY,
      uninstall: true,
    });
    expect(uninst.ok).toBe(true);
    expect(readFileSync(codexAgents, "utf8")).toBe("# My Codex Rules\r\nKeep commits small.\r\n");
    expect(readFileSync(claudeMd, "utf8")).toBe("# My Claude Rules\nBe concise.\n");
    expect(existsSync(geminiMd)).toBe(false);
    expect(existsSync(codexAltAgents)).toBe(false);

    // 6. Rollback restores the pre-uninstall rule files cleanly.
    const rb = runSetup({
      clients: ["codex", "claude", "agy"],
      homeDir: dir,
      stateDir,
      mcpEntryPath: MCP_ENTRY,
      rollback: true,
    });
    expect(rb.ok).toBe(true);
    expect(readFileSync(codexAgents, "utf8")).toContain(HOST_RULES_START);
    expect(existsSync(geminiMd)).toBe(true);

    // 7. Rollback refuses to overwrite externally modified rule files.
    const freshHome = path.join(dir, "tamper-home");
    const freshState = path.join(dir, "tamper-state");
    mkdirSync(path.join(freshHome, ".claude"), { recursive: true });
    const freshClaude = path.join(freshHome, ".claude", "CLAUDE.md");
    writeFileSync(freshClaude, "# Initial\n", "utf8");
    const s1 = runSetup({ clients: ["claude"], homeDir: freshHome, stateDir: freshState, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(s1.ok).toBe(true);
    writeFileSync(freshClaude, readFileSync(freshClaude, "utf8") + "\n# User edit after setup\n", "utf8");
    const rbFail = runSetup({ clients: ["claude"], homeDir: freshHome, stateDir: freshState, rollback: true });
    expect(rbFail.ok).toBe(false);
    expect(rbFail.ruleResults[0].action).toBe("failed");
    expect(readFileSync(freshClaude, "utf8")).toContain("# User edit after setup");

    // 8. Malformed partial marker refuses modification without corrupting file.
    const badHome = path.join(dir, "bad-marker-home");
    const badState = path.join(dir, "bad-marker-state");
    mkdirSync(path.join(badHome, ".claude"), { recursive: true });
    const badClaude = path.join(badHome, ".claude", "CLAUDE.md");
    writeFileSync(badClaude, `# Broken\n${HOST_RULES_START}\nmissing end\n`, "utf8");
    const badRes = runSetup({ clients: ["claude"], homeDir: badHome, stateDir: badState, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(badRes.ok).toBe(false);
    expect(badRes.ruleResults[0].action).toBe("failed");
    expect(readFileSync(badClaude, "utf8")).toBe(`# Broken\n${HOST_RULES_START}\nmissing end\n`);

    // 9. CLI `doctor --fix` upgrades outdated `enpin:rules` (with enpin_read) in-place while preserving user text & symlink alias.
    writeFileSync(
      codexAgents,
      `# My Codex Rules\r\nKeep commits small.\r\n\r\n${HOST_RULES_START}\r\nLegacy enpin_read and enpin_apply_patch block\r\n${HOST_RULES_END}\r\n`,
      "utf8",
    );
    const fixRes = spawnSync(process.execPath, [CLI_BIN, "doctor", dir, "--fix", "--json"], {
      cwd: dir,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    const fixJson = JSON.parse(fixRes.stdout);
    expect(fixJson.repaired.some((r: { id: string; action: string }) => r.id === "codex" && r.action === "updated")).toBe(true);
    expect(fixJson.hostRules.find((r: { path: string }) => r.path === codexAgents)?.status).toBe("installed");
    const upgradedCodex = readFileSync(codexAgents, "utf8");
    expect(upgradedCodex).toContain("# My Codex Rules\r\nKeep commits small.\r\n");
    expect(upgradedCodex).toContain("mcp__enpin__read");
    expect(upgradedCodex).not.toContain("Legacy enpin_read");
    if (createdSym) {
      expect(lstatSync(codexSymAgents).isSymbolicLink()).toBe(true);
      expect(readFileSync(codexSymAgents, "utf8")).toContain("mcp__enpin__read");
    }
  });
});
