import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMcpSmoke } from "../src/setup/adapters";

describe("package probe does not imply live host verification", () => {
  let scratch: string;
  beforeEach(() => { scratch = mkdtempSync(path.join(tmpdir(), "pc-doctor-probe-")); });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("leaves an independently registered Codex row registered after package smoke", () => {
    const fakeHome = path.join(scratch, "home");
    const codexDir = path.join(fakeHome, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, "config.toml");
    const existing = path.join(fakeHome, "enpin-mcp-other.exe");
    writeFileSync(existing, "synthetic existing entry; must not be executed");
    const text = `[mcp_servers.enpin]\ncommand = ${JSON.stringify(existing)}\nargs = ["--client", "codex"]\n`;
    writeFileSync(codexToml, text);
    const cli = path.resolve("tools/enpin-cli.mjs");
    const result = spawnSync(process.execPath, [cli, "doctor", scratch, "--json"], {
      encoding: "utf8", windowsHide: true, timeout: 25_000, env: {
        ...process.env,
        ENPIN_HOME: fakeHome, CODEX_HOME: codexDir, HOME: fakeHome, USERPROFILE: fakeHome,
        APPDATA: fakeHome, LOCALAPPDATA: fakeHome, ENPIN_ENGINE: "node", ENPIN_DIAGNOSTICS: "0",
        ENPIN_LOCK_DIR: path.join(scratch, "locks"),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const j = JSON.parse(result.stdout);
    expect(j.clients.find((client: { id: string }) => client.id === "codex")).toMatchObject({
      status: "registered", entrypoint: { command: existing },
    });
    expect(j.protectionLayers).toMatchObject({
      mcpRegistered: true, mcpHandshakeVerified: true, mcpPackageSmokePassed: true, liveHostVerification: "not_checked",
    });
    expect(readFileSync(codexToml, "utf8")).toBe(text);
  });

  it.each(["rpc_error", "no_op"] as const)("rejects fake successful smoke (%s)", (mode) => {
    const stub = path.join(scratch, "stub.mjs");
    writeFileSync(stub, `
      import { readFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      import path from "node:path";
      const args = process.argv;
      const dir = args[args.indexOf("--cwd") + 1];
      const version = createHash("sha1").update(readFileSync(path.join(dir, "smoke.c"))).digest("hex");
      for (const line of readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {
        const req = JSON.parse(line);
        let result;
        const name = req.params?.name;
        if (req.method === "initialize") result = { protocolVersion: "2025-03-26", serverInfo: { name: "enpin-mcp", version: "test" } };
        else if (req.method === "tools/list") result = { tools: ["read", "write", "edit", "grep", "patch", "check", "fix"].map(name => ({ name })) };
        else if (name === "read") result = {
          content: [{ type: "text", text: "// 电机编码自检\\nint speed = 100;" }],
          structuredContent: { version, encoding: "GBK", eol: "CRLF" },
        };
        else if (name === "edit" && ${mode === "rpc_error"}) {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "synthetic error" } }));
          continue;
        }
        else result = { content: [] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
      }
    `, "utf8");
    const res = verifyMcpSmoke(process.execPath, stub);
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(mode === "rpc_error" ? /JSON-RPC/ : /edit readback/);
  });

  it("enforces the 0.3.1 short public tool contract in verifyMcpSmoke", () => {
    const okStub = path.join(scratch, "ok-031.mjs");
    writeFileSync(okStub, `
      import { readFileSync, writeFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      import path from "node:path";
      const dir = process.argv[process.argv.indexOf("--cwd") + 1];
      const sample = path.join(dir, "smoke.c");
      const orig = readFileSync(sample);
      const edited = Buffer.from(orig);
      const idx = edited.indexOf(Buffer.from("100"));
      if (idx !== -1) Buffer.from("200").copy(edited, idx);
      for (const line of readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {
        const req = JSON.parse(line);
        const name = req.params?.name;
        let result;
        if (req.method === "initialize") result = { protocolVersion: "2025-03-26", serverInfo: { name: "enpin-mcp", version: "0.3.1" } };
        else if (req.method === "tools/list") result = { tools: ["read", "write", "edit", "grep", "patch", "check", "fix"].map(n => ({ name: n })) };
        else if (name === "read") {
          const cur = readFileSync(sample);
          const speed = cur.includes(Buffer.from("200")) ? 200 : 100;
          result = {
            content: [{ type: "text", text: "// 电机编码自检\\nint speed = " + speed + ";" }],
            structuredContent: { version: createHash("sha1").update(cur).digest("hex"), encoding: "GBK", eol: "CRLF" },
          };
        } else if (name === "edit") {
          writeFileSync(sample, edited);
          result = { content: [{ type: "text", text: "applied" }] };
        } else if (name === "fix") {
          writeFileSync(sample, orig);
          result = { content: [{ type: "text", text: "restored" }] };
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
      }
    `, "utf8");
    const okRes = verifyMcpSmoke(process.execPath, okStub);
    expect(okRes.ok, okRes.detail).toBe(true);
    expect(okRes.toolCount).toBe(7);

    const legacyStub = path.join(scratch, "legacy-list.mjs");
    writeFileSync(legacyStub, `
      import { readFileSync } from "node:fs";
      for (const line of readFileSync(0, "utf8").trim().split(/\\r?\\n/)) {
        const req = JSON.parse(line);
        let result = { content: [] };
        if (req.method === "initialize") result = { protocolVersion: "2025-03-26", serverInfo: { name: "enpin-mcp", version: "0.3.1" } };
        else if (req.method === "tools/list") result = { tools: ["read", "write", "edit", "grep", "enpin_apply_patch", "check", "fix"].map(n => ({ name: n })) };
        console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
      }
    `, "utf8");
    const legacyRes = verifyMcpSmoke(process.execPath, legacyStub);
    expect(legacyRes.ok).toBe(false);
    expect(legacyRes.failureStage).toBe("handshake");
  });
});
