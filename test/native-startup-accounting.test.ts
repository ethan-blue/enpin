import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeCharsetClient, disposeAllNativeClients } from "../src/native-client";
import { PLUGIN_VERSION } from "../src/version";

const hooks = vi.hoisted(() => ({ spawn: vi.fn(), incident: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: hooks.spawn,
}));
vi.mock("../src/diagnostics/incidents", () => ({
  IncidentRecorder: class { record = hooks.incident; },
}));

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  requests: Array<{ id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }> = [];
  ref() {}
  unref() {}
  constructor() {
    super();
    this.stdin.setEncoding("utf8").on("data", (s: string) => this.requests.push(JSON.parse(s)));
    this.stdin.on("finish", () => this.exit(0));
  }
  exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit("exit", code, null);
  }
  kill() {
    this.exit(143);
    return true;
  }
  reply(result: object) {
    const id = this.requests.at(-1)?.id;
    expect(id).toBeTypeOf("number");
    this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }
  handshake(version = PLUGIN_VERSION, engine = "rust-native") {
    this.reply({ serverInfo: { engine, version } });
  }
}

const startup = () => hooks.incident.mock.calls
  .filter(([event]) => event.code === "CLIENT_STARTUP_FAILED").length;
const transport = () => hooks.incident.mock.calls
  .filter(([event]) => event.code === "MCP_PROTOCOL_ERROR").length;

describe("native Pi startup failure accounting", () => {
  let client: NativeCharsetClient;
  let children: FakeChild[];
  const current = () => children.at(-1)!;

  beforeEach(() => {
    hooks.spawn.mockReset();
    hooks.incident.mockReset();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(0);
    children = [];
    hooks.spawn.mockImplementation(() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    });
    client = new NativeCharsetClient(process.cwd(), { binaryPath: "synthetic-native" });
  });

  afterEach(async () => {
    await disposeAllNativeClients();
    vi.useRealTimers();
  });

  it("handles split UTF-8, multiple frames and a trailing partial frame", async () => {
    const ready = client.ensureReady();
    current().handshake();
    expect(await ready).toBe(true);
    const results = [1, 2, 3].map(() => client.callTool("enpin_read", {}));
    await vi.advanceTimersByTimeAsync(0);
    const ids = current().requests.filter(r => r.method === "tools/call").map(r => r.id);
    expect(ids).toHaveLength(3);
    const frame = (i: number) => JSON.stringify({ id: ids[i], result: {
      content: [{ type: "text", text: "电机" + i }],
    } }) + "\r\n";
    const first = Buffer.from(frame(1));
    const split = first.indexOf("电") + 1;
    current().stdout.write(first.subarray(0, split));
    current().stdout.write(Buffer.concat([first.subarray(split), Buffer.from(frame(0) + "\n" + frame(2).slice(0, 5))]));
    current().stdout.write(frame(2).slice(5));
    expect((await Promise.all(results)).map(r => r?.text)).toEqual(["电机0", "电机1", "电机2"]);
    expect(transport()).toBe(0);
  });

  it("reports configured/lazy without spawning and can recover on attempt three after two failed launches", async () => {
    expect(client.status()).toMatchObject({
      engine: "rust-native", running: false, version: null, reason: expect.stringContaining("not yet verified"),
    });
    expect(hooks.spawn).not.toHaveBeenCalled();
    const first = client.ensureReady();
    expect(client.status().running).toBe(false);
    current().emit("error", new Error("EACCES private fixture path"));
    current().stdin.emit("error", new Error("same failed pipe"));
    current().emit("exit", 9, null);
    await expect(first).resolves.toBe(false);
    expect(startup()).toBe(1);
    expect(client.status()).toMatchObject({
      engine: "node", running: false, version: null, reason: expect.stringContaining("may retry"),
    });
    expect(client.status().reason).not.toMatch(/EACCES|private fixture path/);

    const second = client.ensureReady();
    current().exit(0);
    await expect(second).resolves.toBe(false);
    expect(startup()).toBe(2);

    const third = client.ensureReady();
    current().handshake();
    await expect(third).resolves.toBe(true);
    expect(client.status()).toMatchObject({ engine: "rust-native", running: true, version: PLUGIN_VERSION });
    expect(hooks.spawn).toHaveBeenCalledTimes(3);
    expect(transport()).toBe(0);
  });

  it("shares one timeout across callers, then counts a real separate attempt only once", async () => {
    const first = client.ensureReady();
    const same = client.ensureReady();
    current().stdout.write("non-protocol startup output\n");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(startup()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all([first, same])).toEqual([false, false]);
    expect(hooks.spawn).toHaveBeenCalledTimes(1);
    expect(startup()).toBe(1);
    expect(transport()).toBe(0);

    const second = client.ensureReady();
    current().exit(9);
    await expect(second).resolves.toBe(false);
    expect(startup()).toBe(2);
    const third = client.ensureReady();
    current().handshake();
    await expect(third).resolves.toBe(true);
  });

  it("opens the existing breaker only after three distinct incidents within the window", async () => {
    hooks.spawn.mockImplementationOnce(() => { throw new Error("synchronous launch failure"); });
    await expect(client.ensureReady()).resolves.toBe(false);
    for (const code of [9, 0]) {
      const pending = client.ensureReady();
      current().exit(code);
      await expect(pending).resolves.toBe(false);
    }
    expect(startup()).toBe(3);
    await expect(client.ensureReady()).resolves.toBe(false);
    expect(hooks.spawn).toHaveBeenCalledTimes(3);
    expect(client.status().reason).toMatch(/disabled after repeated child exits/);
  });

  it("keeps the existing thirty-second incident window", async () => {
    for (const code of [9, 9, 9]) {
      const pending = client.ensureReady();
      current().exit(code);
      await expect(pending).resolves.toBe(false);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    const next = client.ensureReady();
    current().handshake();
    await expect(next).resolves.toBe(true);
    expect(hooks.spawn).toHaveBeenCalledTimes(4);
    expect(startup()).toBe(3);
  });

  it("does not let a stale handshake, data or callbacks retire a post-reset child", async () => {
    const previous = client.ensureReady();
    const old = current();
    old.handshake();
    const resetting = client.reset();
    const next = client.ensureReady();
    const newChild = current();
    expect(newChild).not.toBe(old);
    old.stdout.emit("data", "old dangling partial line");
    old.emit("error", new Error("old process error"));
    await resetting;
    await expect(previous).resolves.toBe(false);
    const coalesced = client.ensureReady();
    expect(hooks.spawn).toHaveBeenCalledTimes(2);
    newChild.handshake();
    expect(await Promise.all([next, coalesced])).toEqual([true, true]);
    expect(startup()).toBe(0);
    expect(transport()).toBe(0);
  });

  it("counts one verified-child exit with two pending calls and preserves subsequent failures", async () => {
    const first = client.ensureReady();
    const child = current();
    child.handshake();
    await expect(first).resolves.toBe(true);
    const calls = ["enpin_read", "enpin_grep"].map((name) => client.callTool(name, {}));
    await Promise.resolve();
    expect(child.requests.filter(({ method }) => method === "tools/call")).toHaveLength(2);
    child.exit(9);
    child.emit("error", new Error("same failure late"));
    expect(await Promise.all(calls)).toEqual([null, null]);
    expect(startup()).toBe(0);
    expect(transport()).toBe(1);

    for (const code of [9, 0]) {
      const next = client.ensureReady();
      current().exit(code);
      await expect(next).resolves.toBe(false);
    }
    await expect(client.ensureReady()).resolves.toBe(false);
    expect(hooks.spawn).toHaveBeenCalledTimes(3);
    expect(startup()).toBe(2);
    expect(transport()).toBe(1);
  });

  it("counts a pipe that closed between handshake and tool dispatch only once", async () => {
    const init = client.ensureReady();
    const child = current();
    child.handshake();
    await expect(init).resolves.toBe(true);
    child.stdin.destroy();
    await expect(client.callTool("enpin_read", {})).resolves.toBeNull();
    child.emit("exit", 9, null);
    expect(startup()).toBe(0);
    expect(transport()).toBe(1);
    expect(client.status().engine).toBe("node");
  });

  it.each([["wrong version", "rust-native"], [PLUGIN_VERSION, "wrong engine"]])(
    "rejects mismatched handshake immediately without leaking its fields (%s / %s)",
    async (version, engine) => {
      const first = client.ensureReady();
      current().handshake(version, engine);
      await expect(first).resolves.toBe(false);
      await expect(client.ensureReady()).resolves.toBe(false);
      expect(hooks.spawn).toHaveBeenCalledTimes(1);
      expect(startup()).toBe(1);
      expect(client.status()).toMatchObject({
        engine: "node", version: null, running: false, reason: "native binary version/engine mismatch",
      });
    },
  );

  it("normalizes short, enpin_*, and charset_* tool names on the wire and preserves apply_patch incident operation", async () => {
    const ready = client.ensureReady();
    const child = current();
    child.handshake();
    await expect(ready).resolves.toBe(true);

    const pairs: Array<[string, string, string]> = [
      ["read", "read", "read"],
      ["enpin_read", "read", "read"],
      ["charset_read", "read", "read"],
      ["write", "write", "write"],
      ["enpin_write", "write", "write"],
      ["charset_write", "write", "write"],
      ["edit", "edit", "edit"],
      ["enpin_edit", "edit", "edit"],
      ["charset_edit", "edit", "edit"],
      ["patch", "patch", "apply_patch"],
      ["enpin_apply_patch", "patch", "apply_patch"],
      ["charset_apply_patch", "patch", "apply_patch"],
      ["grep", "grep", "grep"],
      ["enpin_grep", "grep", "grep"],
      ["charset_grep", "grep", "grep"],
      ["check", "check", "check"],
      ["enpin_check", "check", "check"],
      ["charset_check", "check", "check"],
      ["fix", "fix", "fix"],
      ["enpin_fix", "fix", "fix"],
      ["charset_fix", "fix", "fix"],
    ];

    for (const [inputName, expectedWireName, expectedOp] of pairs) {
      const pending = client.callTool(inputName, {});
      await vi.advanceTimersByTimeAsync(0);
      const req = child.requests.at(-1)!;
      expect(req.method).toBe("tools/call");
      expect(req.params?.name).toBe(expectedWireName);
      child.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32603, message: "synthetic error" },
      }) + "\n");
      const res = await pending;
      expect(res).toEqual({ isError: true, text: "synthetic error" });
      expect(hooks.incident.mock.calls.at(-1)?.[0]).toMatchObject({
        code: "MCP_PROTOCOL_ERROR",
        operation: expectedOp,
        phase: "transport",
      });
    }
  });
});
