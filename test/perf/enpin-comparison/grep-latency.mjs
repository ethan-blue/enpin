// Measure query latency after MCP initialization. Each sample uses a fresh process and tree.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startEnpinMcpClient } from "./mcp-client.mjs";
import { encodeGbk } from "./encoding-utils.mjs";

if (!process.argv[2]) throw new Error("Pass the native enpin-mcp executable path");
const command = path.resolve(process.argv[2]);
const profile = process.argv[4] ?? "mixed";
assert.ok(["mixed", "typescript", "dense"].includes(profile), "Expected mixed, typescript or dense");
const dense = profile === "dense";
const ts = dense || profile === "typescript";
const limit = Number(process.argv[5] ?? 100);
assert.ok(Number.isSafeInteger(limit) && limit >= 2, "Expected a result limit of at least two");
const target = ts ? "targetThrottleCompute" : "电机转速";
const files = [];
if (ts) {
  for (let i = 0; i < 1000; i++) {
    const text = Array.from({ length: 60 }, (_, j) =>
      "export const " + ((dense || i === 17 || i === 917) && j === 42 ? target : "threshold" + j) + " = " + i + ";"
    ).join("\n") + "\n";
    files.push(["unit" + i + ".ts", Buffer.from(text)]);
  }
} else for (const encoding of ["utf8", "gbk"]) {
  for (let i = 0; i < 100; i++) {
    const text = Array.from({ length: 100 }, (_, j) =>
      "int value_" + j + " = " + i + "; // " + (i === 17 && j === 42 ? target : "传感器温度")
    ).join("\r\n") + "\r\n";
    files.push([encoding + i + ".c", encoding === "gbk" ? encodeGbk(text) : Buffer.from(text)]);
  }
}

const samples = { indexed: [], bypass: [] };
const rounds = Number(process.argv[3] ?? 6);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0, "Expected a positive integer round count");
for (let round = 0; round < rounds; round++) {
  for (const mode of round % 2 ? ["bypass", "indexed"] : ["indexed", "bypass"]) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enpin-grep-latency-"));
    let client;
    try {
      for (const [name, data] of files) fs.writeFileSync(path.join(cwd, name), data);
      client = await startEnpinMcpClient({ command, args: ["--cwd", cwd], cwd, env: { ENPIN_DIAGNOSTICS: "0" } });
      const times = [];
      for (let i = 0; i < 6; i++) {
        const { result, rpcMs } = await client.callTool("grep", {
          pattern: target, literal: true, path: ".", limit, ...(mode === "bypass" ? { bypassIndex: true } : {}),
        });
        const text = result.content.map(b => b.text).join("\n");
        assert.ok(!result.isError, text);
        const hits = text.split("\n").filter(line => line.includes(target));
        if (dense) {
          const ids = hits.map(line => /\bunit(\d+)\.ts:43:/.exec(line)?.[1]);
          assert.equal(ids.length, Math.min(limit, files.length), text);
          assert.equal(new Set(ids).size, ids.length, text);
          assert.ok(ids.every(id => id !== undefined && Number(id) < files.length), text);
        } else {
          assert.equal(hits.length, 2, text);
          for (const name of ts ? ["unit17.ts", "unit917.ts"] : ["gbk17.c", "utf817.c"]) {
            assert.ok(hits.some(line => line.includes(name + ":43:")), text);
          }
        }
        times.push(rpcMs);
      }
      samples[mode].push(times);
    } finally {
      await client?.close();
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
}
function median(values) {
  const sorted = values.sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}
for (const [mode, rows] of Object.entries(samples)) {
  console.log(JSON.stringify({ profile, limit, mode, rounds, queries: rows.length * 6, coldMedianMs: median(rows.map(r => r[0])),
    warmMedianMs: median(rows.flatMap(r => r.slice(1))), samplesMs: rows }));
}
