// Privacy, bounded retention, tamper rejection, CLI feedback, and multi-OS-process deduplication tests
// for the integrated local incident recorder (`src/diagnostics/incidents.ts`).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { buildIssueUrl, IncidentRecorder, issueDraft, normalizeIncident } from "../src/diagnostics/incidents";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(process.cwd(), "tools", "enpin-cli.mjs");
const DIST_INCIDENTS = path.resolve(process.cwd(), "dist", "diagnostics", "incidents.js");

const runtime = { client: "agy", packageVersion: "0.1.8" };
const fault = {
  code: "WRITE_VERIFY_FAILED",
  operation: "edit",
  phase: "verify",
  outcome: "rolled_back",
  encoding: "GBK",
  eol: "CRLF",
  fileBytes: 1000,
};

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "charset-diag-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Local privacy-first incident recorder", () => {
  it("records only allowlisted metadata with zero source, paths, messages, secrets, or raw args", () => {
    const v = normalizeIncident(
      { ...fault, content: "PRIVATE_C_CODE", path: "C:/secret.c", message: "TOKEN_SECRET", args: { key: "SECRET" }, stack: "SECRET" },
      runtime,
    );
    expect(v).not.toBeNull();
    const json = JSON.stringify(v);
    expect(json).not.toMatch(/PRIVATE|SECRET|secret\.c|content|message|args|stack/);
    expect(v!.client).toBe("agy");
    expect(v!.encoding).toBe("GBK");
    expect(v!.sizeBucket).toBe("lt4KiB");
    const draft = issueDraft(v!);
    expect(draft.body).toMatch(/not proof of root cause/);
    expect(draft.body).not.toMatch(/PRIVATE_C_CODE|TOKEN_SECRET/);
    const url = buildIssueUrl(v!);
    expect(url).toContain("https://github.com/ethan-blue/enpin/issues/new");
  });

  it("ignores expected safety rejections and replaces unknown dimensions instead of echoing them", () => {
    for (const code of ["INVALID_INPUT", "UNMAPPABLE", "UNKNOWN_ENCODING", "AMBIGUOUS_ENCODING", "MIXED_EOL", "STALE_VERSION", "CANCELLED", "PERMISSION_DENIED", "not_a_real_code"]) {
      expect(normalizeIncident({ code }, runtime)).toBeNull();
    }
    const v = normalizeIncident(
      { ...fault, encoding: "secret=123", phase: "secret=123" },
      { client: "secret=123", packageVersion: "secret=123" },
    );
    expect(v!.encoding).toBe("unknown");
    expect(v!.client).toBe("unknown");
    expect(v!.packageVersion).toBe("unknown");
    expect(JSON.stringify(v)).not.toMatch(/secret/);
  });

  it("deduplicates across same recorder, separate instances, and enforces daily slot cap", async () => {
    const a = new IncidentRecorder({ root, runtime });
    const b = new IncidentRecorder({ root, runtime });
    expect(a.record(fault).status).toBe("queued");
    expect(a.record(fault).status).toBe("duplicate");
    b.record(fault);
    await Promise.all([a.flush(), b.flush()]);
    expect((await a.list()).length).toBe(1);

    const cappedRoot = path.join(root, "capped");
    const recorders = Array.from({ length: 8 }, () => new IncidentRecorder({ root: cappedRoot, runtime, slotsPerDay: 2 }));
    const ops = ["read", "write", "edit", "grep", "fix", "undo", "check", "hook"];
    recorders.forEach((r, i) => r.record({ ...fault, operation: ops[i] }));
    await Promise.all(recorders.map((r) => r.flush()));
    expect((await recorders[0].list()).length).toBe(2);
  });

  it("handles disabled mode, disk errors, retention pruning, tampered records, and clear() safely", async () => {
    // 1. Disabled mode creates nothing.
    const disabledParent = path.join(root, "dis-parent");
    await writeFile(path.join(root, "marker"), "ok");
    const disabledRoot = path.join(disabledParent, "disabled");
    const dis = new IncidentRecorder({ root: disabledRoot, runtime, enabled: false });
    expect(dis.record(fault).status).toBe("disabled");
    await dis.flush();
    expect(await readdir(root)).not.toContain("dis-parent");

    // 2. Disk error (root is a file) never throws or blocks.
    const badRoot = path.join(root, "not-a-dir");
    await writeFile(badRoot, "x");
    const badRec = new IncidentRecorder({ root: badRoot, runtime });
    expect(badRec.record(fault).status).toBe("queued");
    await badRec.flush();
    expect(await badRec.list()).toEqual([]);

    // 3. Retention prunes expired records while preserving unrelated files.
    const retRoot = path.join(root, "ret");
    let now = new Date("2026-11-01T12:00:00Z");
    const ret = new IncidentRecorder({ root: retRoot, runtime, retentionDays: 2, clock: () => now });
    ret.record(fault);
    await ret.flush();
    const dayDir = path.join(retRoot, "2026-11-01");
    await writeFile(path.join(dayDir, "other.txt"), "keep");
    now = new Date("2026-11-04T12:00:00Z");
    ret.record({ ...fault, code: "INTERNAL" });
    await ret.flush();
    expect((await ret.list()).length).toBe(1);
    expect(await readFile(path.join(dayDir, "other.txt"), "utf8")).toBe("keep");

    // 4. Tampered persisted records reject fingerprint mismatch and strip unknown keys.
    const tRoot = path.join(root, "tamper");
    const tr = new IncidentRecorder({ root: tRoot, runtime });
    tr.record(fault);
    await tr.flush();
    const dName = (await readdir(tRoot))[0];
    const slotFile = path.join(tRoot, dName, (await readdir(path.join(tRoot, dName))).find((f) => f.endsWith(".json"))!);
    const stored = JSON.parse(await readFile(slotFile, "utf8"));
    await writeFile(slotFile, JSON.stringify({ ...stored, password: "sensitive" }));
    const listed = await tr.list();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toMatch(/sensitive|password/);
    await writeFile(slotFile, JSON.stringify({ ...stored, operation: "grep" }));
    expect(await tr.list()).toHaveLength(0);
  });

  it("deduplicates across independent OS processes and exposes local-only CLI feedback commands", async () => {
    const procRoot = path.join(root, "multi-proc");
    const helper = path.join(root, "child.mjs");
    const modUrl = new URL(`file:///${DIST_INCIDENTS.replace(/\\/g, "/")}`).href;
    await writeFile(
      helper,
      [
        `import { IncidentRecorder } from ${JSON.stringify(modUrl)};`,
        `const [r, op] = process.argv.slice(2);`,
        `const rec = new IncidentRecorder({ root: r, slotsPerDay: 2, runtime: { client: 'agy', packageVersion: '0.1.8' } });`,
        `rec.record({ code: 'WRITE_VERIFY_FAILED', operation: op, phase: 'verify', outcome: 'rolled_back', encoding: 'GBK', eol: 'CRLF', fileBytes: 1000 });`,
        `await rec.flush();`,
      ].join("\n"),
    );
    // 6 concurrent independent OS processes recording the SAME incident -> 1 record.
    await Promise.all(Array.from({ length: 6 }, () => execFileAsync(process.execPath, [helper, procRoot, "edit"])));
    const check = new IncidentRecorder({ root: procRoot, runtime, slotsPerDay: 2 });
    const afterSame = await check.list();
    expect(afterSame).toHaveLength(1);

    // 4 distinct operations across independent OS processes -> capped strictly at slotsPerDay = 2.
    await Promise.all(["write", "read", "grep", "fix"].map((op) => execFileAsync(process.execPath, [helper, procRoot, op])));
    const afterMany = await check.list();
    expect(afterMany).toHaveLength(2);

    // Verify `enpin feedback list | preview | issue-url | clear` over real CLI with ENPIN_DIAGNOSTICS_DIR.
    const env = { ...process.env, ENPIN_DIAGNOSTICS_DIR: procRoot };
    const listOut = spawnSync(process.execPath, [CLI_BIN, "feedback", "list"], { env, encoding: "utf8", windowsHide: true });
    expect(listOut.status).toBe(0);
    const items = JSON.parse(listOut.stdout);
    expect(items).toHaveLength(2);
    const fp = items[0].report.fingerprint;

    const preview = spawnSync(process.execPath, [CLI_BIN, "feedback", "preview", fp], { env, encoding: "utf8", windowsHide: true });
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain(fp);

    const urlOut = spawnSync(process.execPath, [CLI_BIN, "feedback", "issue-url", fp], { env, encoding: "utf8", windowsHide: true });
    expect(urlOut.status).toBe(0);
    expect(urlOut.stdout.trim()).toMatch(/^https:\/\/github\.com\/ethan-blue\/enpin\/issues\/new\?/);

    const cleared = spawnSync(process.execPath, [CLI_BIN, "feedback", "clear"], { env, encoding: "utf8", windowsHide: true });
    expect(cleared.status).toBe(0);
    expect(await check.list()).toHaveLength(0);
  });
});
