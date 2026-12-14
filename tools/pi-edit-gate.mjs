// Run with node tools/pi-edit-gate.mjs <new-report.json> [previous-package-root].
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEditTool, createReadTool, discoverAndLoadExtensions } from '@earendil-works/pi-coding-agent';
import iconv from 'iconv-lite';

const [, , output, previous] = process.argv;
assert.notEqual(process.env.PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC, '1');
assert.notEqual(process.env.ENPIN_EXPERIMENTAL_SKIP_TEMP_SYNC, '1', 'Performance gate requires temporary file sync');
assert(output, 'Specify a new JSON report path');
const roots = { native: null, candidate: resolve(import.meta.dirname, '..') };
if (previous) roots.previous = resolve(previous);
const arms = Object.keys(roots);
const samples = [];
const excluded = [];
const workspace = mkdtempSync(join(tmpdir(), 'pi-edit-gate-'));

const hosts = new Map();
async function loadHost(arm) {
  const cwd = mkdtempSync(join(workspace, 'case-'));
  const ctx = { cwd, hasUI: false, ui: { notify() {} } };
  const root = roots[arm];
  const extension = root && (await discoverAndLoadExtensions([join(root, 'src/index.ts')], cwd, cwd))
    .extensions.find(item => item.tools.has('edit'));
  if (root) assert(extension?.tools.has('read') && (extension.commands.has('enpin-undo') || (arm === 'previous' && extension.commands.has('charset-undo'))));
  const read = root ? extension.tools.get('read').definition : createReadTool(cwd);
  const edit = root ? extension.tools.get('edit').definition : createEditTool(cwd);
  return { cwd, ctx, root, extension, read, edit };
}

const cases = ['UTF-8', 'GBK', 'UTF-8-CRLF', 'UTF-8-32KiB', 'UTF-8-1MiB', 'UTF-8-no-read'];
async function measure(arm, round, leg, scenario) {
  const encoding = scenario === 'GBK' ? 'GBK' : 'UTF-8';
  if (!hosts.has(arm)) hosts.set(arm, await loadHost(arm));
  const { cwd, ctx, root, read, edit } = hosts.get(arm);
  const eol = encoding === 'GBK' || scenario.endsWith('CRLF') ? '\r\n' : '\n';
  const marker = '\u9a71\u52a8\u6d4b\u8bd5';
  const prefix = ['// ' + marker, 'int motor_speed = 17;', '// '].join(eol);
  const target = scenario.endsWith('1MiB') ? 1048576 : scenario.endsWith('32KiB') ? 32768 : 0;
  const padding = target ? target - Buffer.byteLength(prefix + eol) : 820;
  const body = prefix + 'a'.repeat(padding) + eol;
  const original = iconv.encode(body, encoding);
  const expected = iconv.encode(body.replace('17', '29'), encoding);
  for (let i = -4; i < 32; i++) {
    // A fresh path prevents either arm from reusing a snapshot populated by undo.
    const path = join(cwd, [round, leg, scenario, i].join('-') + '.c');
    writeFileSync(path, original);
    const start = performance.now();
    const result = scenario.endsWith('no-read') ? null : await read.execute('r' + i, { path }, undefined, undefined, ctx);
    const readMs = result ? performance.now() - start : null;
    if (result && !JSON.stringify(result.content).includes(marker)) {
      assert(!root && encoding === 'GBK' && i === -4, 'Incorrect decoded text');
      excluded.push({ arm, encoding, round, leg, reason: 'incorrect decoding' });
      return;
    }
    const args = { path, edits: [{ oldText: 'motor_speed = 17', newText: 'motor_speed = 29' }] };
    const before = performance.now();
    const reply = await edit.execute('e' + i, args, undefined, undefined, ctx);
    const editMs = performance.now() - before;
    assert(!reply.isError);
    if (arm === 'candidate') assert.equal(reply.details?.engine, 'rust-napi', 'Candidate fell back from N-API');
    assert(readFileSync(path).equals(expected), 'Written bytes mismatch');
    if (i >= 0) samples.push({ arm, scenario, encoding, round, leg, bytes: original.length,
      readMs, editMs, totalMs: (readMs ?? 0) + editMs });
  }
}

try {
  for (let round = 0; round < 3; round++) {
    const order = arms.slice(round).concat(arms.slice(0, round));
    for (const [leg, arm] of [...order, ...order.reverse()].entries()) {
      for (const scenario of cases) await measure(arm, round, leg, scenario);
    }
  }
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

const summary = [];
let passed = true;
for (const scenario of cases) {
  for (const metric of scenario.endsWith('no-read') ? ['editMs'] : ['editMs', 'totalMs']) {
    for (const arm of arms) {
      const times = samples.filter(s => s.arm === arm && s.scenario === scenario)
        .map(s => s[metric]).sort((a, b) => a - b);
      if (!times.length && arm === 'native' && scenario === 'GBK') continue;
      assert.equal(times.length, 192);
      summary.push({ scenario, metric, arm, count: times.length,
        p50: times[Math.ceil(times.length * 0.5) - 1], p95: times[Math.ceil(times.length * 0.95) - 1] });
    }
    const find = arm => summary.find(s => s.scenario === scenario && s.metric === metric && s.arm === arm);
    const native = find('native');
    const candidate = find('candidate');
    if (native && !(candidate.p50 < native.p50 && candidate.p95 < native.p95)) passed = false;
  }
}
writeFileSync(output, JSON.stringify({ roots, node: process.version, platform: process.platform,
  engine: 'rust-napi', protocol: 'fresh-path-v2', durability: (process.env.ENPIN_DURABILITY ?? process.env.PI_CHARSET_DURABILITY) || 'strict',
  passed, summary, excluded, samples }, null, 2), { flag: 'wx' });
console.table(summary);
if (!passed) process.exitCode = 1;