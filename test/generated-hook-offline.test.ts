import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import iconv from "iconv-lite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "tools", "enpin-cli.mjs");

describe("owned offline pre-commit hook", () => {
  let fixture: string;
  let gitRoot: string;
  let hook: string;
  let env: NodeJS.ProcessEnv;
  function run(binary: string, ...args: string[]) {
    return spawnSync(binary, args, { cwd: gitRoot, env, encoding: "utf8", windowsHide: true });
  }
  function git(...args: string[]) {
    const result = run("git", ...args);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }
  function install(cli = CLI, ...flags: string[]) { return run(process.execPath, cli, "install-hook", ...flags); }

  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), "pc-offline-hook-"));
    gitRoot = path.join(fixture, "work tree");
    mkdirSync(gitRoot);
    const blank = path.join(fixture, "empty/settings");
    const fakeHome = path.join(fixture, "fake-home");
    mkdirSync(path.dirname(blank));
    mkdirSync(fakeHome);
    writeFileSync(blank, "");
    env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: blank, npm_config_offline: "true",
      npm_config_cache: path.join(fixture, "empty-cache"),
      HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: path.join(fakeHome, ".codex"),
      APPDATA: fakeHome, LOCALAPPDATA: fakeHome, ENPIN_HOME: fakeHome,
      ENPIN_LOCK_DIR: path.join(fixture, "locks"), ENPIN_ENGINE: "node",
      ENPIN_DIAGNOSTICS: "0" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT"]) delete env[key];
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("config", "core.attributesFile", blank);
    git("config", "core.hooksPath", "hook directory");
    hook = path.join(gitRoot, "hook directory", "pre-commit");
  });

  afterEach(() => { rmSync(fixture, { recursive: true, force: true }); });

  it("executes only the recorded path (including literal shell characters), then fails locally if it is missing", () => {
    const pkg = path.join(fixture, "包 'quoted' $UNSET");
    const tools = path.join(pkg, "tools");
    mkdirSync(tools, { recursive: true });
    const localCli = path.join(tools, "enpin-cli.mjs");
    copyFileSync(CLI, localCli);
    copyFileSync(path.join(ROOT, "tools", "runtime.mjs"), path.join(tools, "runtime.mjs"));
    writeFileSync(path.join(pkg, "package.json"), '{"version":"9.8.7"}');
    const row = install(localCli, "--encoding", "GBK", "--eol", "CRLF", "--strict-eol", "--prefer-legacy");
    expect(row.status, row.stderr).toBe(0);
    const template = readFileSync(hook, "utf8");
    expect(template).not.toMatch(/\bnpx\b|\bnpm exec\b/);
    // A harmless stand-in exposes the exact flags selected by the generated script.
    writeFileSync(localCli, "console.log(JSON.stringify(process.argv.slice(2)))\n");
    const good = run("git", "hook", "run", "pre-commit");
    expect(good.status, good.stderr).toBe(0);
    expect(JSON.parse((good.stdout + good.stderr).trim())).toEqual([
      "check", "--staged", "--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--strict-eol",
    ]);
    renameSync(localCli, localCli + ".unlinked");
    const missing = run("git", "hook", "run", "pre-commit");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Local enpin v9.8.7 CLI is missing");
    expect(missing.stderr).toContain("enpin install-hook");
    expect(missing.stderr).toContain("--encoding GBK --eol CRLF --prefer-legacy --strict-eol");
    expect(existsSync(env.npm_config_cache!)).toBe(false);
  });

  it("does not overwrite incomplete or custom hooks that contain the managed marker", () => {
    mkdirSync(path.dirname(hook));
    const prior = "#!/bin/sh\r\n# enpin-managed-hook\r\nset -e\r\nexit 0\r\n";
    writeFileSync(hook, prior, { mode: 0o755 });
    const blockedHeaderOnly = install(CLI, "--strict-eol");
    expect(blockedHeaderOnly.status, blockedHeaderOnly.stderr).toBe(1);
    expect(blockedHeaderOnly.stderr).toContain("custom or unrecognized hook");
    expect(readFileSync(hook, "utf8")).toBe(prior);

    const custom = "#!/bin/sh\n# user owns this hook\n# documentation: # enpin-managed-hook\nexit 27\n";
    writeFileSync(hook, custom);
    const blocked = install(CLI, "--strict-eol");
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("Add the local check manually: node ");
    expect(blocked.stderr).not.toMatch(/\bnpx\b/);
    expect(readFileSync(hook, "utf8")).toBe(custom);
    const forced = install(CLI, "--force");
    expect(forced.status, forced.stderr).toBe(0);
    expect(readFileSync(hook, "utf8")).toContain('exec node "$enpin_cli" check --staged');
  });

  it("installs into the directory Git expands core.hooksPath=~ to, even when HOME and USERPROFILE differ", { timeout: 30_000 }, () => {
    // Git expands `~` from HOME (on Windows too) while os.homedir() prefers USERPROFILE, and a literal `~`
    // directory is never run; only Git's own expansion (git config --type=path) yields the directory `git hook run` uses.
    const gitHome = path.join(fixture, "git-home");
    const otherHome = path.join(fixture, "other-home");
    mkdirSync(gitHome);
    mkdirSync(otherHome);
    env = { ...env, HOME: gitHome, USERPROFILE: otherHome };
    git("config", "core.hooksPath", "~/hooks");

    expect(install().status).toBe(0);
    const effective = path.join(gitHome, "hooks", "pre-commit");
    expect(existsSync(effective)).toBe(true);
    expect(existsSync(path.join(otherHome, "hooks", "pre-commit"))).toBe(false);
    expect(existsSync(path.join(gitRoot, "~", "hooks", "pre-commit"))).toBe(false);

    // doctor reports the effective directory together with the configured value.
    const diag = run(process.execPath, CLI, "doctor", "--json");
    expect(diag.status, diag.stderr).toBe(0);
    expect(JSON.parse(diag.stdout).gitHook).toMatchObject({
      hooksDir: path.join(gitHome, "hooks"), customHooksPath: "~/hooks", preCommitState: "enforced_managed",
    });

    // Prove Git executes from that same directory: a stand-in hook placed there runs on `git hook run`.
    const marker = path.join(fixture, "hook-ran");
    writeFileSync(effective, "#!/bin/sh\ntouch '" + marker.replace(/'/g, "'\\''") + "'\n");
    const executed = run("git", "hook", "run", "pre-commit");
    expect(executed.status, executed.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);

    // A bare `~` expands to the home directory itself.
    git("config", "core.hooksPath", "~");
    const bare = install(CLI, "--force");
    expect(bare.status, bare.stderr + bare.stdout).toBe(0);
    expect(existsSync(path.join(gitHome, "pre-commit"))).toBe(true);
    expect(bare.stdout).toContain("Installed pre-commit encoding gate at " + gitHome);
  });

  it("protects incomplete, tampered, or mixed-brand legacy pi-charset hooks in both install-hook and doctor", { timeout: 20_000 }, () => {
    mkdirSync(path.dirname(hook));
    const opts = " " + strictFlags.join(" ");
    const cases = [
      "#!/bin/sh\r\n# pi-charset-managed-hook\r\nset -e\r\nexit 0\r\n",
      "#!/bin/sh\n# user owns this hook\n# pi-charset-managed-hook\nexit 27\n",
      [
        "#!/bin/sh", "# pi-charset-managed-hook", "set -e",
        'if [ -f "/opt/tools/enpin-cli.mjs" ]; then', '  node "/opt/tools/enpin-cli.mjs" check --staged' + opts,
        "else", "  npx --no-install pi-charset check --staged" + opts, "fi", "",
      ].join("\n"),
      [
        "#!/bin/sh", "# pi-charset-managed-hook", "set -e",
        'if [ -f "/opt/$USER/pi-charset-cli.mjs" ]; then', '  node "/opt/$USER/pi-charset-cli.mjs" check --staged' + opts,
        "else", "  npx --no-install pi-charset check --staged" + opts, "fi", "",
      ].join("\n"),
    ];
    for (const content of cases) {
      writeFileSync(hook, content, { mode: 0o755 });
      const refused = install(CLI, ...strictFlags);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("custom or unrecognized hook");
      expect(readFileSync(hook, "utf8")).toBe(content);
    }
    const diag = run(process.execPath, CLI, "doctor", "--json");
    expect(diag.status, diag.stderr).toBe(0);
    const report = JSON.parse(diag.stdout);
    expect(report.gitHook.preCommitState).toBe("custom_hook");
    expect(report.gitHook.refreshCommand).toBeUndefined();
    expect(report.protectionLayers.gitPreCommitEnforced).toBe(false);
  });

  const strictFlags = ["--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--strict-eol"];

  it("keeps the exact staged LF refusal across omitted and changed refresh flags", { timeout: 30_000 }, () => {
    const staged = "motor.c";
    const original = "// ASCII staged on purpose so only the configured EOL gate decides\nint speed = 40;\n";
    writeFileSync(path.join(gitRoot, ".gitattributes"), "*.c -text\n");
    writeFileSync(path.join(gitRoot, staged), original);
    git("add", "--", ".gitattributes", staged);
    const index = path.join(gitRoot, ".git", "index");
    const beforeIndex = readFileSync(index);
    const oid = git("rev-parse", ":" + staged);
    const initial = install(CLI, ...strictFlags);
    expect(initial.status, initial.stderr).toBe(0);
    const beforeHook = readFileSync(hook);
    for (const args of [[], ["--encoding", "UTF-8"], strictFlags.slice(0, -1)]) {
      const refused = install(CLI, ...args);
      expect(refused.status, refused.stderr).toBe(1);
      expect(refused.stderr).toContain("enpin install-hook " + strictFlags.join(" "));
      expect(refused.stderr).toContain("--force");
      expect(readFileSync(hook)).toEqual(beforeHook);
      const checked = run("git", "hook", "run", "pre-commit");
      expect(checked.status, checked.stderr).toBe(1);
      expect(checked.stderr).toContain("EOL_MISMATCH");
      expect(readFileSync(index)).toEqual(beforeIndex);
      expect(git("rev-parse", ":" + staged)).toBe(oid);
      expect(readFileSync(path.join(gitRoot, staged), "utf8")).toBe(original);
    }
    expect(install(CLI, ...[...strictFlags.slice(0, 4), "--strict-eol", "--prefer-legacy"]).status).toBe(0);
    expect(readFileSync(hook)).toEqual(beforeHook);
    const weakened = install(CLI, "--force");
    expect(weakened.status, weakened.stderr).toBe(0);
    const reviewedChange = run("git", "hook", "run", "pre-commit");
    expect(reviewedChange.status, reviewedChange.stderr).toBe(0);
    expect(readFileSync(index)).toEqual(beforeIndex);
  });

  it.each(["enpin", "pi-charset"])("recognizes only a complete %s legacy hook and preserves flags on upgrade", (brand) => {
    mkdirSync(path.dirname(hook));
    const oldCli = "C:/Program Files/原来的安装/tooling/" + brand + "-cli.mjs";
    const opts = " " + strictFlags.join(" ");
    const old = [
      "#!/bin/sh", "# " + brand + "-managed-hook", "set -e",
      'if [ -f "' + oldCli + '" ]; then', '  node "' + oldCli + '" check --staged' + opts,
      "else", "  npx --no-install " + brand + " check --staged" + opts, "fi", "",
    ].join("\r\n");
    writeFileSync(hook, old, { mode: 0o755 });
    const omitted = install(CLI);
    expect(omitted.status).toBe(1);
    expect(omitted.stderr).toContain("enpin install-hook" + opts);
    expect(readFileSync(hook, "utf8")).toBe(old);
    const altered = old.replace("check --staged" + opts, "check --staged --strict-eol");
    writeFileSync(hook, altered);
    const mismatchedBranches = install(CLI, ...strictFlags);
    expect(mismatchedBranches.status).toBe(1);
    expect(mismatchedBranches.stderr).toContain("custom or unrecognized hook");
    expect(readFileSync(hook, "utf8")).toBe(altered);
    writeFileSync(hook, old);
    const upgraded = install(CLI, ...strictFlags);
    expect(upgraded.status, upgraded.stderr).toBe(0);
    expect(readFileSync(hook, "utf8")).toContain('exec node "$enpin_cli" check --staged' + opts);
    expect(readFileSync(hook, "utf8")).not.toContain("npx");
  });

  it("diagnoses a legacy offline hook and both project registrations before migration", { timeout: 15_000 }, () => {
    expect(install(CLI, ...strictFlags).status).toBe(0);
    const legacy = readFileSync(hook, "utf8").replaceAll("enpin_cli", "pi_charset_cli").replaceAll("enpin", "pi-charset");
    writeFileSync(hook, legacy);
    mkdirSync(path.join(gitRoot, ".agents"));
    writeFileSync(path.join(gitRoot, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { enpin: {}, "pi-charset": {} } }));
    const result = run(process.execPath, CLI, "doctor", "--json");
    const report = JSON.parse(result.stdout);
    expect(report.gitHook.preCommitState).toBe("legacy_managed");
    expect(report.gitHook.refreshCommand).toBe("enpin install-hook " + strictFlags.join(" "));
    expect(report.protectionLayers.gitPreCommitEnforced).toBe(false);
    expect(report.projectShadowing[0].detail).toContain('mcpServers["pi-charset"]');
    expect(report.projectShadowing[0].detail).toContain('mcpServers["enpin"]');
    expect(install(CLI, ...strictFlags).status).toBe(0);
    expect(readFileSync(hook, "utf8")).toContain('exec node "$enpin_cli" check --staged ' + strictFlags.join(" "));
  });

  it("diagnoses legacy npx pi-charset hook, legacy-only .agents shadowing, and missing managed CLI", { timeout: 30_000 }, () => {
    mkdirSync(path.dirname(hook));
    const oldCli = "C:/Program Files/legacy/tools/pi-charset-cli.mjs";
    const opts = " " + strictFlags.join(" ");
    const legacyNpx = [
      "#!/bin/sh", "# pi-charset-managed-hook", "set -e",
      'if [ -f "' + oldCli + '" ]; then', '  node "' + oldCli + '" check --staged' + opts,
      "else", "  npx --no-install pi-charset check --staged" + opts, "fi", "",
    ].join("\n");
    writeFileSync(hook, legacyNpx, { mode: 0o755 });
    mkdirSync(path.join(gitRoot, ".agents", "config"), { recursive: true });
    writeFileSync(
      path.join(gitRoot, ".agents", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { "pi-charset": { command: "npx", args: ["-p", "pi-charset", "pi-charset-mcp"] } } }),
    );
    const beforeRes = run(process.execPath, CLI, "doctor", "--json");
    expect(beforeRes.status, beforeRes.stderr).toBe(0);
    const before = JSON.parse(beforeRes.stdout);
    expect(before.gitHook.preCommitState).toBe("legacy_managed");
    expect(before.gitHook.refreshCommand).toBe("enpin install-hook" + opts);
    expect(before.protectionLayers.gitPreCommitEnforced).toBe(false);
    expect(before.projectShadowing).toHaveLength(1);
    expect(before.projectShadowing[0].shadowsGlobal).toBe(true);
    expect(before.projectShadowing[0].detail).toContain('mcpServers["pi-charset"]');
    expect(before.projectShadowing[0].detail).not.toContain('mcpServers["enpin"]');

    expect(install(CLI, ...strictFlags).status).toBe(0);
    const afterRes = run(process.execPath, CLI, "doctor", "--json");
    expect(afterRes.status, afterRes.stderr).toBe(0);
    const after = JSON.parse(afterRes.stdout);
    expect(after.gitHook.preCommitState).toBe("enforced_managed");
    expect(after.gitHook.refreshCommand).toBeUndefined();
    expect(after.protectionLayers.gitPreCommitEnforced).toBe(true);

    // Removing the recorded enpin CLI path transitions doctor to missing_managed_cli.
    const movedPkg = path.join(fixture, "temp-enpin");
    mkdirSync(path.join(movedPkg, "tools"), { recursive: true });
    const tempCli = path.join(movedPkg, "tools", "enpin-cli.mjs");
    copyFileSync(CLI, tempCli);
    copyFileSync(path.join(ROOT, "tools", "runtime.mjs"), path.join(movedPkg, "tools", "runtime.mjs"));
    writeFileSync(path.join(movedPkg, "package.json"), '{"version":"0.3.0"}');
    expect(install(tempCli, ...strictFlags).status).toBe(0);
    rmSync(tempCli);
    const missingRes = run(process.execPath, CLI, "doctor", "--json");
    expect(missingRes.status, missingRes.stderr).toBe(0);
    const missing = JSON.parse(missingRes.stdout);
    expect(missing.gitHook.preCommitState).toBe("missing_managed_cli");
    expect(missing.gitHook.refreshCommand).toBe("enpin install-hook" + opts);
    expect(missing.protectionLayers.gitPreCommitEnforced).toBe(false);
  });

  it("recognizes a complete prior local path with shell-escaped apostrophes and dollar signs", () => {
    const pkg = path.join(fixture, "other repo's $package");
    const tools = path.join(pkg, "tools");
    mkdirSync(tools, { recursive: true });
    const earlierCli = path.join(tools, "enpin-cli.mjs");
    copyFileSync(CLI, earlierCli);
    copyFileSync(path.join(ROOT, "tools", "runtime.mjs"), path.join(tools, "runtime.mjs"));
    writeFileSync(path.join(pkg, "package.json"), '{"version":"9.8.7-rc.2+local"}');
    expect(install(earlierCli, ...strictFlags).status).toBe(0);
    const authentic = readFileSync(hook, "utf8");
    const standIn = path.join(gitRoot, "unexpected-execution");
    writeFileSync(hook, authentic.replace("set -e\n", "set -e\ntouch unexpected-execution\n"));
    const edited = readFileSync(hook);
    const refused = install(CLI, ...strictFlags);
    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stderr).toContain("custom or unrecognized hook");
    expect(existsSync(standIn)).toBe(false);
    expect(readFileSync(hook)).toEqual(edited);
    writeFileSync(hook, authentic);
    const moved = install(CLI, ...strictFlags);
    expect(moved.status, moved.stderr).toBe(0);
    expect(readFileSync(hook, "utf8")).not.toContain("9.8.7-rc.2+local");
    expect(run("git", "hook", "run", "pre-commit").status).toBe(0);
  });

  it.skipIf(process.platform === "win32")("does not follow an unmanaged hook symlink that points to an owned-looking file", () => {
    mkdirSync(path.dirname(hook));
    const target = path.join(fixture, "unmanaged");
    const content = "#!/bin/sh\n# enpin-managed-hook\nexit 27\n";
    writeFileSync(target, content);
    symlinkSync(target, hook);
    const blocked = install();
    expect(blocked.status).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(content);
  });

  it("keeps the staged GBK and UTF-8 pass/fail checks independent of unstaged config and source", () => {
    const config = path.join(gitRoot, ".enpin.json");
    const legacy = path.join(gitRoot, "电机 [1].c");
    const modern = path.join(gitRoot, "modern.txt");
    writeFileSync(path.join(gitRoot, ".gitattributes"), "*.c -text\n");
    const policy = (eol: string) => JSON.stringify({
      sourceEncoding: "UTF-8",
      overrides: [{ pattern: "*.c", encoding: "GBK", newFileLineEnding: eol }],
    });
    writeFileSync(config, policy("CRLF"));
    writeFileSync(legacy, iconv.encode("// 电机\r\nint rpm = 4;\r\n", "gbk"));
    writeFileSync(modern, "// UTF-8 中文\n");
    git("add", "--", ".gitattributes", ".enpin.json", path.basename(legacy), path.basename(modern));
    expect(install(CLI, "--strict-eol").status).toBe(0);
    writeFileSync(config, policy("LF"));
    const indexPath = path.join(gitRoot, ".git", "index");
    const before = readFileSync(indexPath);
    const accept = run("git", "hook", "run", "pre-commit");
    expect(accept.status, accept.stderr).toBe(0);
    expect(accept.stdout + accept.stderr).toContain("0 violations");
    expect(readFileSync(indexPath)).toEqual(before);

    writeFileSync(legacy, iconv.encode("// 电机\r\nint rpm = 4;\n", "gbk"));
    git("add", "--", path.basename(legacy));
    writeFileSync(legacy, iconv.encode("// 电机\r\nint rpm = 4;\r\n", "gbk"));
    const changedIndex = readFileSync(indexPath);
    const block = run("git", "hook", "run", "pre-commit");
    expect(block.status).toBe(1);
    expect(block.stderr).toMatch(/MIXED_EOL|EOL/i);
    expect(readFileSync(indexPath)).toEqual(changedIndex);

    git("add", "--", path.basename(legacy));
    writeFileSync(modern, Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x0a]));
    git("add", "--", path.basename(modern));
    writeFileSync(modern, "// UTF-8 中文\n");
    const damagedIndex = readFileSync(indexPath);
    const badEncoding = run("git", "hook", "run", "pre-commit");
    expect(badEncoding.status).toBe(1);
    expect(badEncoding.stderr).toContain("UNKNOWN_ENCODING");
    expect(readFileSync(indexPath)).toEqual(damagedIndex);
  });
});
