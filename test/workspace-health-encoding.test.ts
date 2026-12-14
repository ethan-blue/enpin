import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { explainFileEncoding, runQuickCharsetCheck } from "../src/maintenance";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each([
  ["zero-config GBK", "2f2f20b5e7bbfa0d0a", null, "GBK"],
  ["root-declared GBK", "2f2f20b5e7bbfa0d0a", { sourceEncoding: "GBK" }, "GBK"],
  ["nested dual-valid legacy-first", "2f2f20c2a90d0a", { sourceEncoding: "GBK", preferSourceOverUtf8: true }, "GBK"],
  ["unambiguous UTF-8 with a GBK rule", "2f2f20e78cab0d0a", { sourceEncoding: "GBK", preferSourceOverUtf8: true }, "UTF-8"],
] as const)("workspace health matches the per-file byte decision: %s", async (label, hex, config, expected) => {
  const root = mkdtempSync(path.join(tmpdir(), "enpin-health-encoding-"));
  roots.push(root);
  const sub = path.join(root, "src");
  mkdirSync(sub);
  const sample = path.join(sub, "motor.c");
  const original = Buffer.from(hex, "hex");
  writeFileSync(sample, original);
  if (config) {
    const configDir = label.startsWith("nested") ? sub : root;
    writeFileSync(path.join(configDir, ".enpin.json"), JSON.stringify(config));
  }

  const pathReport = await explainFileEncoding(sample, root);
  const workspace = await runQuickCharsetCheck(root);
  expect(pathReport.text.split("\n")).toContain(`  Read encoding: ${expected}`);
  expect(workspace.ok).toBe(true);
  expect(workspace.text.split("\n")[1]).toContain(`${expected} 1`);
  expect(readFileSync(sample)).toEqual(original);
});

it("does not call a lossy forced decode healthy", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "enpin-health-forced-"));
  roots.push(root);
  const sample = path.join(root, "motor.c");
  const original = Buffer.from("2f2f20b5e7bbfa0d0a", "hex");
  writeFileSync(sample, original);
  writeFileSync(path.join(root, ".enpin.json"), JSON.stringify({
    overrides: [{ pattern: "motor.c", encoding: "UTF-8", force: true }],
  }));

  const pathReport = await explainFileEncoding(sample, root);
  expect(pathReport.text).toContain("U+FFFD");
  const workspace = await runQuickCharsetCheck(root);
  expect(workspace.ok).toBe(false);
  expect(workspace.text.split("\n")[1]).toMatch(/(?:damaged\/unknown:\s*1|受损\/未知：1)/);
  expect(readFileSync(sample)).toEqual(original);
});
