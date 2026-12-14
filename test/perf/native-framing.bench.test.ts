import { expect, it } from "vitest";
import { NativeCharsetClient } from "../../src/native-client";

it.runIf(process.env.ENPIN_BENCH_FRAMES === "1")("measures fragmented native replies", async () => {
  const client = new NativeCharsetClient(process.cwd(), { binaryPath: null });
  const feed = (client as unknown as { onStdout(data: string): void }).onStdout.bind(client);
  try {
    for (const length of [1024, 65536, 1048576]) {
      const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "x".repeat(length) } }) + "\n";
      const pieces = frame.match(/[\s\S]{1,16384}/g)!;
      const times: number[] = [];
      for (let i = -5; i < 50; i++) {
        const t = performance.now();
        for (const piece of pieces) feed(piece);
        if (i >= 0) times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      expect(times).toHaveLength(50);
      process.stdout.write(JSON.stringify({ length, p50: times[24], p95: times[47] }) + "\n");
    }
  } finally {
    await client.close();
  }
}, 30000);
