// Minimal, zero-dependency JSON-RPC 2.0 stdio client for real Enpin MCP servers.
// Speaks standard MCP initialize -> notifications/initialized -> tools/list -> tools/call
// over stdin/stdout (supports both newline-delimited JSON and Content-Length framed replies)
// and records exact handshake, tools/list, and per-call RPC latency and byte sizes.
import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2025-03-26";
const MAX_STDERR_CHARS = 8192;

/** Normalize an MCP tool inputSchema to a provider-compatible object schema. */
export function normalizeMcpSchema(schema) {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  return {
    ...schema,
    type: schema.type ?? "object",
    ...(schema.properties === undefined ? { properties: {} } : {}),
  };
}

/**
 * Start a real Enpin MCP stdio server process and complete initialize + tools/list.
 */
export async function startEnpinMcpClient({
  command,
  args = [],
  cwd,
  env = {},
  clientName = "enpin-comparison-bench",
  clientVersion = "1.0.0",
  timeoutMs = 30000,
}) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      ...env,
    },
  });

  let nextId = 0;
  let closed = false;
  let exitInfo = null;
  let stderrBuf = "";
  const pending = new Map();

  // Streaming frame decoder supporting both Content-Length headers and newline-delimited JSON.
  let rawBuf = Buffer.alloc(0);
  let expectedBodyBytes = null;

  function failAllPending(error) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  }

  function handleJsonMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      const durationMs = performance.now() - entry.startedAt;
      const responseBytes = Buffer.byteLength(rawText, "utf8");
      if (msg.error) {
        const err = new Error(
          `MCP RPC error (${entry.method}): ${msg.error.message ?? JSON.stringify(msg.error)}`,
        );
        err.code = msg.error.code;
        err.rpcDurationMs = durationMs;
        err.responseBytes = responseBytes;
        entry.reject(err);
      } else {
        entry.resolve({
          result: msg.result,
          durationMs,
          requestBytes: entry.requestBytes,
          responseBytes,
        });
      }
    }
  }

  function drainBuffer() {
    while (rawBuf.length > 0) {
      if (expectedBodyBytes !== null) {
        if (rawBuf.length < expectedBodyBytes) return;
        const body = rawBuf.subarray(0, expectedBodyBytes).toString("utf8");
        rawBuf = rawBuf.subarray(expectedBodyBytes);
        expectedBodyBytes = null;
        handleJsonMessage(body);
        continue;
      }

      // Skip leading whitespace/CR/LF between frames.
      let start = 0;
      while (start < rawBuf.length && (rawBuf[start] === 0x0a || rawBuf[start] === 0x0d)) {
        start++;
      }
      if (start > 0) {
        rawBuf = rawBuf.subarray(start);
        if (rawBuf.length === 0) return;
      }

      const prefix = rawBuf.subarray(0, Math.min(rawBuf.length, 20)).toString("latin1");
      if (/^content-(?:length|type):/i.test(prefix)) {
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        const lfSepIdx = rawBuf.indexOf("\n\n");
        let headerEnd = -1;
        let sepLen = 0;
        if (sepIdx !== -1 && (lfSepIdx === -1 || sepIdx < lfSepIdx)) {
          headerEnd = sepIdx;
          sepLen = 4;
        } else if (lfSepIdx !== -1) {
          headerEnd = lfSepIdx;
          sepLen = 2;
        }
        if (headerEnd === -1) return;
        const headers = rawBuf.subarray(0, headerEnd).toString("latin1");
        const m = /^content-length:\s*(\d+)\s*$/im.exec(headers);
        if (!m) {
          failAllPending(new Error(`Malformed MCP Content-Length header: ${headers}`));
          return;
        }
        expectedBodyBytes = Number(m[1]);
        rawBuf = rawBuf.subarray(headerEnd + sepLen);
        continue;
      }

      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (line) handleJsonMessage(line);
    }
  }

  child.stdout.on("data", (chunk) => {
    rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
    drainBuffer();
  });

  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > MAX_STDERR_CHARS) {
      stderrBuf = stderrBuf.slice(-MAX_STDERR_CHARS);
    }
  });

  child.on("error", (err) => {
    closed = true;
    failAllPending(new Error(`MCP process spawn/runtime error: ${err.message}${stderrBuf ? ` | stderr: ${stderrBuf.trim()}` : ""}`));
  });

  child.on("close", (code, signal) => {
    closed = true;
    exitInfo = { code, signal };
    failAllPending(
      new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})${stderrBuf ? ` | stderr: ${stderrBuf.trim()}` : ""}`),
    );
  });

  function sendRaw(payload) {
    const line = JSON.stringify(payload) + "\n";
    const bytes = Buffer.byteLength(line, "utf8");
    child.stdin.write(line);
    return bytes;
  }

  function request(method, params, reqTimeoutMs = timeoutMs) {
    if (closed) {
      return Promise.reject(new Error(`MCP server already closed before ${method}`));
    }
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${reqTimeoutMs}ms`));
      }, reqTimeoutMs);
      let requestBytes = 0;
      try {
        requestBytes = sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }
      pending.set(id, { method, startedAt, requestBytes, timer, resolve, reject });
    });
  }

  function notify(method, params) {
    if (closed) return;
    sendRaw({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  async function close() {
    if (closed) return;
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
        resolve();
      }, 2500);
      child.once("close", done);
      try {
        child.stdin.end();
      } catch {
        try {
          child.kill();
        } catch {
          done();
        }
      }
    });
  }

  try {
    const initReply = await request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    });
    notify("notifications/initialized");
    const listReply = await request("tools/list", {});
    const tools = Array.isArray(listReply.result?.tools) ? listReply.result.tools : [];
    const toolsSchemaBytes = Buffer.byteLength(JSON.stringify(tools), "utf8");

    return {
      serverInfo: initReply.result?.serverInfo ?? null,
      protocolVersion: initReply.result?.protocolVersion ?? null,
      instructions: typeof initReply.result?.instructions === "string" ? initReply.result.instructions : "",
      tools,
      toolsSchemaBytes,
      handshakeMs: initReply.durationMs,
      toolsListMs: listReply.durationMs,
      async callTool(name, toolArgs = {}, callTimeoutMs = timeoutMs) {
        const reply = await request("tools/call", { name, arguments: toolArgs }, callTimeoutMs);
        return {
          result: reply.result,
          rpcMs: reply.durationMs,
          requestBytes: reply.requestBytes,
          responseBytes: reply.responseBytes,
        };
      },
      getStderr: () => stderrBuf,
      getExitInfo: () => exitInfo,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
