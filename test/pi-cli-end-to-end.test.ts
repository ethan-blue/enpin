import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { expect, it } from "vitest";

const nativeBin = process.env.ENPIN_RUST_MCP_BIN ?? resolve("rust", "target", "release",
  process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp");
if (process.env.ENPIN_REQUIRE_RUST === "1" && !existsSync(nativeBin)) {
  throw new Error("The real Pi CLI probe requires the native MCP binary.");
}
const extension = process.env.ENPIN_NODE_MCP_BIN
  ? resolve(dirname(process.env.ENPIN_NODE_MCP_BIN), "..", "src", "index.ts")
  : resolve("src", "index.ts");
const piCli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));

it.skipIf(!existsSync(nativeBin))("runs real headless Pi through native grep and a byte-verified GBK edit", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "enpin-cli-"));
  const work = join(dir, "work");
  const agent = join(dir, "agent");
  const source = "// 电机控制\r\nint motor_speed = 17;\r\n";
  const steps: Array<[string, Record<string, unknown>]> = [
    ["grep", { pattern: "电机控制", literal: true, path: "motor.c" }],
    ["read", { path: "motor.c" }],
    ["edit", { path: "motor.c", edits: [{ oldText: "motor_speed = 17", newText: "motor_speed = 29" }] }],
    ["read", { path: "motor.c" }],
  ];
  if (process.platform === "win32") {
    steps.push(["read", { path: "protected.c" }], ["edit", {
      path: "protected.c", edits: [{ oldText: "motor_speed = 17", newText: "motor_speed = 29" }],
    }]);
  }
  const seen: string[] = [];
  const failures: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        tools?: { function: { name: string } }[];
        messages: { role: string; content: unknown }[];
      };
      const results = request.messages.filter((m) => m.role === "tool");
      if (results.length > 0) seen[results.length - 1] = JSON.stringify(results.at(-1)?.content);
      const step = steps[results.length];
      if (step && !request.tools?.some((t) => t.function.name === step[0])) {
        throw new Error(`Pi did not offer tool ${step[0]}`);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta: object, finish_reason: string | null) => res.write("data: " + JSON.stringify({
        id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
      if (step) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: "call_fixture_" + results.length, type: "function",
          function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }, null);
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: "Fixture completed." }, null);
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (err) {
      failures.push(err);
      res.writeHead(400).end(JSON.stringify({ error: { message: String(err) } }));
    }
  });
  try {
    await Promise.all([mkdir(work), mkdir(agent)]);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    await Promise.all([
      writeFile(join(work, "motor.c"), iconv.encode(source, "GBK")),
      writeFile(join(work, ".enpin.json"), '{"sourceEncoding":"GBK"}\n'),
      writeFile(join(agent, "models.json"), JSON.stringify({ providers: { "charset-fixture": {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "local-fixture",
        models: [{ id: "fixture", contextWindow: 16000, maxTokens: 1024 }],
      } } })),
    ]);
    const protectedFile = join(work, "protected.c");
    if (process.platform === "win32") {
      await writeFile(protectedFile, iconv.encode(source, "GBK"));
      await writeFile(protectedFile + ":note", "keep");
      await writeFile(protectedFile + ":blank", "");
    }
    const child = spawn(process.execPath, [
      piCli, "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "-e", extension, "--tools", "read,grep,edit", "--model", "charset-fixture/fixture",
      "--thinking", "off", "--mode", "json", "-p", "Run the fixture calls.",
    ], {
      cwd: work, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent,
        ENPIN_ENGINE: "rust", ENPIN_RUST_MCP_BIN: nativeBin },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 20_000);
    try {
      const [code] = await once(child, "close");
      expect(code, stderr).toBe(0);
    } finally {
      clearTimeout(timer);
    }
    const events = stdout.split("\n").flatMap((line) => {
      try {
        const event = JSON.parse(line);
        return event.type === "tool_execution_end" ? [event] : [];
      } catch { return []; }
    });
    expect(failures).toEqual([]);
    expect(events.map((e) => [e.toolName, e.isError === true])).toEqual(steps.map(([name, args]) => [name, name === "edit" && args.path === "protected.c"]));
    expect(events[0].result.details.searchedWith).toEqual(["rust-native"]);
    expect(seen[0]).toContain("motor.c:1: // 电机控制");
    expect(seen[1]).toContain("motor_speed = 17");
    expect(seen[3]).toContain("motor_speed = 29");
    if (process.platform === "win32") {
      expect(seen[5]).toContain("NAMED_STREAMS_REFUSED");
      expect(await readFile(protectedFile)).toEqual(iconv.encode(source, "GBK"));
      expect(await readFile(protectedFile + ":note", "utf8")).toBe("keep");
      expect(await readFile(protectedFile + ":blank", "utf8")).toBe("");
    }
    expect(await readFile(join(work, "motor.c"))).toEqual(iconv.encode(source.replace("17", "29"), "GBK"));
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});
