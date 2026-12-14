import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { VERSION } from "@earendil-works/pi-coding-agent";
import iconv from "iconv-lite";
import { loadSnapshot, createReadScope, prepareEditOutput, commitPlanLocked, withPathLock } from "../../src/operations";
import { planEdits } from "../../src/edit/plan";
import { buildEditDiff } from "../../src/edit/tool";

describe.skipIf(!process.env.CHARSET_PHASES_OUT)("candidate stage timings", () => {
  // CHARSET_PHASES_SIZES (KiB, comma-separated) overrides the default grid for stress diagnostics.
  const sizesKiB = (process.env.CHARSET_PHASES_SIZES ?? "10,100,1024").split(",").map(Number);
  it("reports five phases with verification enabled", { timeout: Number(process.env.CHARSET_PHASES_TIMEOUT_MS || 60_000) }, async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-edit-phases-"));
    const rows = [];
    try {
      for (const encoding of ["UTF-8", "GBK", "GB18030", "UTF-16LE"]) {
        const prefix = Buffer.from(encoding === "UTF-16LE" ? "fffe" : "", "hex");
        const label = encoding === "GB18030" ? "中文𠀀" : "中文";
        const encode = (text: string) => Buffer.concat([prefix, iconv.encode(text, encoding)]);
        for (const targetKiB of sizesKiB) {
          const unitBytes = iconv.encode(`int value_000000 = 142; // ${label}\r\n`, encoding).length;
          const length = Math.ceil(targetKiB * 1024 / unitBytes);
          const lines = Array.from({ length }, (_, i) => `int value_${String(i).padStart(6, "0")} = 142; // ${label}\r\n`);
          const indexes = new Set(Array.from({ length: 5 }, (_, i) => Math.floor((i + 1) * length / 6)));
          const edits = [...indexes].map((i) => ({ oldText: lines[i], newText: lines[i].replace("142", "875") }));
          const original = encode(lines.join(""));
          const expected = encode(lines.map((line, i) => indexes.has(i) ? line.replace("142", "875") : line).join(""));
          const samples = [];
          writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding }));
          const file = join(root, "phases.c");
          for (let i = 0; i < 12; i++) {
            writeFileSync(file, original);
            const scope = createReadScope();
            const sample = await withPathLock(file, async () => {
              const t0 = performance.now();
              const snapshot = await loadSnapshot(file, scope);
              const t1 = performance.now();
              const plan = planEdits(snapshot.text, edits);
              const t2 = performance.now();
              const prepared = prepareEditOutput(snapshot, plan);
              const t3 = performance.now();
              const diff = buildEditDiff(file, plan);
              const t4 = performance.now();
              await commitPlanLocked(prepared, scope, scope.epoch);
              const t5 = performance.now();
              expect(diff.diff).toContain("875");
              expect(readFileSync(file).equals(expected)).toBe(true);
              return { decodeMs: t1 - t0, planMs: t2 - t1, encodeMs: t3 - t2, diffMs: t4 - t3, commitMs: t5 - t4 };
            });
            samples.push(sample);
          }
          rows.push({ encoding, targetKiB, bytes: original.length, edits: edits.length, samples });
        }
      }
      writeFileSync(process.env.CHARSET_PHASES_OUT!, JSON.stringify({ platform: process.platform, node: process.version, pi: VERSION, rows }, null, 2));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
