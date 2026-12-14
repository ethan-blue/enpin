import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const PRIVATE_STDERR_MARKER = "synthetic private child output must not enter report";
let root: string;
let pkg: string;
let cli: string;
let launcher: string;
let work: string;
let home: string;
let config: string;
let diagnosticDir: string;
let configBefore: Buffer;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "pc-package-probe-feedback-"));
  const source = process.env.ENPIN_TEST_PACKED_ROOT ?? process.cwd();
  pkg = path.join(root, "package");
  cli = path.join(pkg, "tools", "enpin-cli.mjs");
  launcher = path.join(pkg, "tools", "enpin-mcp.mjs");
  work = path.join(root, "work");
  home = path.join(root, "home");
  diagnosticDir = path.join(root, "diagnostics");
  const codexHome = path.join(home, ".codex");
  const fakeHostTarget = path.join(home, "enpin-mcp-independent");
  config = path.join(codexHome, "config.toml");
  mkdirSync(path.join(pkg, "tools"), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(work);
  // The test runs the real CLI and built runtime; only its *selected probe entrypoint* is replaced in failure cases.
  for (const name of ["enpin-cli.mjs", "enpin-mcp.mjs", "enpin-core.mjs", "runtime.mjs", "scan-encoding.mjs"]) {
    copyFileSync(path.join(source, "tools", name), path.join(pkg, "tools", name));
  }
  copyFileSync(path.join(source, "package.json"), path.join(pkg, "package.json"));
  cpSync(path.join(source, "dist"), path.join(pkg, "dist"), { recursive: true });
  symlinkSync(path.resolve("node_modules"), path.join(pkg, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(fakeHostTarget, "synthetic registered program; must not be started");
  writeFileSync(config, '[mcp_servers.enpin]\ncommand = ' + JSON.stringify(fakeHostTarget) + '\nargs = ["--client", "codex"]\n');
  configBefore = readFileSync(config);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(args: string[], enabled = true) {
  const out = spawnSync(process.execPath, [cli, ...args], {
    cwd: pkg, encoding: "utf8", timeout: 20_000, windowsHide: true, env: {
      ...process.env,
      ENPIN_HOME: home, CODEX_HOME: path.dirname(config), HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, ENPIN_ENGINE: "node", ENPIN_DIAGNOSTICS: enabled ? "1" : "0",
      ENPIN_DIAGNOSTICS_DIR: diagnosticDir, ENPIN_LOCK_DIR: path.join(root, "locks"),
    },
  });
  expect(out.error).toBeUndefined();
  return out;
}

function doctor(expected: boolean, enabled = true) {
  const result = run(["doctor", work, "--json"], enabled);
  expect(result.status, result.stdout + result.stderr).toBe(expected ? 0 : 1);
  const payload = JSON.parse(result.stdout);
  expect(payload).toMatchObject({
    liveHostVerification: "not_checked",
    mcpPackageSmokePassed: expected,
    mcpSmoke: { ok: expected },
    protectionLayers: { mcpRegistered: true, mcpHandshakeVerified: expected, mcpPackageSmokePassed: expected },
    diagnostics: { enabled, networkUpload: false },
  });
  expect(payload.clients.find((row: { id: string }) => row.id === "codex")).toMatchObject({ status: "registered" });
  expect(readFileSync(config)).toEqual(configBefore);
  return payload;
}

function feedback() {
  const result = run(["feedback", "list"]);
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as { report: { code: string; packageProbeStage: string; fingerprint: string; client: string; backend?: string } }[];
}

it("does not record healthy package checks or write diagnostics with opt-out", { timeout: 20_000 }, () => {
  doctor(true);
  expect(feedback()).toEqual([]);
  expect(existsSync(diagnosticDir)).toBe(false);

  rmSync(launcher);
  const failure = doctor(false, false);
  expect(failure.mcpSmoke.failureStage).toBe("launch");
  expect(failure.diagnostics.incidentCount).toBe(0);
  expect(feedback()).toEqual([]);
  expect(existsSync(diagnosticDir)).toBe(false);
});

it("deduplicates failed package stages and provides only sanitized local previews", { timeout: 30_000 }, () => {
  rmSync(launcher);
  for (let i = 0; i < 2; i++) expect(doctor(false).mcpSmoke.failureStage).toBe("launch");

  writeFileSync(launcher, "process.stderr.write(" + JSON.stringify(PRIVATE_STDERR_MARKER) + ");");
  for (let i = 0; i < 2; i++) {
    const failure = doctor(false);
    expect(failure.mcpSmoke.failureStage).toBe("handshake");
    expect(failure.mcpSmoke.detail).not.toContain(PRIVATE_STDERR_MARKER);
  }

  writeFileSync(launcher, [
    'import { readFileSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    'import path from "node:path";',
    'const cwd = process.argv[process.argv.indexOf("--cwd") + 1];',
    'const version = createHash("sha1").update(readFileSync(path.join(cwd, "smoke.c"))).digest("hex");',
    'for (const line of readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {',
    '  const call = JSON.parse(line);',
    '  let result = {};',
    '  if (call.id === 1) result = { protocolVersion: "2025-03-26", serverInfo: { name: "enpin-mcp", version: "test" } };',
    '  if (call.id === 2) result = { tools: ["read", "write", "edit", "grep", "patch", "check", "fix"].map(name => ({ name })) };',
    '  if (call.id === 3 || call.id === 5) result = { content: [{ type: "text", text: "电机编码自检\\nint speed = 100;" }], structuredContent: { encoding: "GBK", eol: "CRLF", version } };',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));',
    '}',
  ].join("\n"));
  for (let i = 0; i < 2; i++) expect(doctor(false).mcpSmoke.failureStage).toBe("byte_oracle");

  const events = feedback().map(({ report }) => report);
  expect(events).toHaveLength(3);
  expect(events.map((report) => report.packageProbeStage).sort()).toEqual(["byte_oracle", "handshake", "launch"]);
  expect(new Set(events.map((report) => report.fingerprint)).size).toBe(3);
  for (const event of events) {
    expect(event).toMatchObject({ code: "PACKAGE_PROBE_FAILED", client: "generic" });
    expect(event).not.toHaveProperty("backend");
    const preview = run(["feedback", "preview", event.fingerprint]);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain(event.packageProbeStage);
    expect(preview.stdout).not.toContain(PRIVATE_STDERR_MARKER);
    expect(preview.stdout).not.toContain(path.basename(root));
    expect(JSON.stringify(event)).not.toContain(path.basename(root));
  }

  writeFileSync(launcher, [
    'import { readFileSync } from "node:fs";',
    'for (const line of readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {',
    '  const call = JSON.parse(line);',
    '  let result = {};',
    '  if (call.id === 1) result = { protocolVersion: "2025-03-26", serverInfo: { name: "enpin-mcp", version: "test" } };',
    '  if (call.id === 2) result = { tools: ["enpin_read", "enpin_edit", "enpin_fix"].map(name => ({ name })) };',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));',
    '}',
  ].join("\n"));
  expect(doctor(false).mcpSmoke.failureStage).toBe("handshake");
});
