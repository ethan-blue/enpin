// Run npm run build and cargo build --release --manifest-path rust/Cargo.toml first.
// Usage: node test/perf/pi-mcp-roundtrip.mjs <new-report.json> [rust-binary]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createReadTool, createEditTool } from '@earendil-works/pi-coding-agent';

const root = resolve(import.meta.dirname, '../..');
const output = process.argv[2];
assert(output, 'Supply a new JSON report path');
assert.notEqual(process.env.PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC, '1');
assert.notEqual(process.env.ENPIN_EXPERIMENTAL_SKIP_TEMP_SYNC, '1');
const rust = resolve(process.argv[3] ?? resolve(root, 'rust/target/release/enpin-mcp' +
  (process.platform === 'win32' ? '.exe' : '')));
const digest = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
const metadata = { rust, sha256: digest(readFileSync(rust)), node: process.version, platform: process.platform };
const dir = mkdtempSync(resolve(tmpdir(), 'pi-mcp-'));
const children = [];
const results = [];

async function start(engine) {
  const node = engine === 'node';
  const child = spawn(node ? process.execPath : rust, node ? [resolve(root, 'tools/enpin-mcp.mjs')] : [], {
    cwd: dir, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ENPIN_DIAGNOSTICS: '0' },
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method, params) {
    const timeout = setTimeout(() => child.kill(), 30000);
    try {
      send({ id: ++id, method, params });
      const line = await lines.next();
      assert(!line.done, engine + ' exited or timed out');
      const message = JSON.parse(line.value);
      assert.equal(message.id, id);
      assert(!message.error, JSON.stringify(message.error));
      return message.result;
    } finally {
      clearTimeout(timeout);
    }
  }
  const init = await request('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'benchmark', version: '1' },
  });
  metadata[engine + 'Server'] = init.serverInfo;
  assert.equal(init.serverInfo.engine === 'rust-native', !node);
  send({ method: 'notifications/initialized' });
  return (name, args) => request('tools/call', { name, arguments: args });
}

try {
  const pool = { node: await start('node'), rust: await start('rust') };
  assert.equal(metadata.nodeServer.version, metadata.rustServer.version);
  const read = createReadTool(dir);
  const edit = createEditTool(dir);
  const arms = ['pi', 'node', 'rust'];
  for (const size of [862, 32768]) {
    const prefix = 'int motor = 17;\n// 电机';
    const padding = size - Buffer.byteLength(prefix) - 1;
    const text = prefix + ('a'.repeat(76) + '\n// ').repeat(Math.ceil(padding / 80)).slice(0, padding) + '\n';
    const raw = Buffer.from(text);
    assert.equal(raw.length, size);
    const changed = Buffer.from(text.replace('17', '29'));
    const edits = [{ oldText: 'int motor = 17;', newText: 'int motor = 29;' }];
    const expectedVersion = digest(raw, 'sha1');
    for (let i = -4; i < 60; i++) {
      const k = (i + 6) % 3;
      const order = arms.slice(k).concat(arms.slice(0, k));
      for (const arm of i % 2 ? order.reverse() : order) {
        const path = resolve(dir, arm + '.c');
        writeFileSync(path, raw);
        const call = pool[arm];
        const start = performance.now();
        const r = call ? await call('enpin_read', { path }) : await read.execute('r' + i, { path });
        const readMs = performance.now() - start;
        assert(!r.isError);
        const displayed = r.content[0].text.replace(/^\[UTF-8 LF\]\n/, '');
        assert(displayed === text || displayed === text.slice(0, -1), arm + ' returned incomplete text');
        const warmStart = performance.now();
        const warm = call ? await call('enpin_read', { path }) : await read.execute('warm' + i, { path });
        const warmReadMs = performance.now() - warmStart;
        assert(!warm.isError && warm.content[0].text === r.content[0].text, arm + ' repeat read mismatch');
        const before = performance.now();
        const e = call ? await call('enpin_edit', { path, expectedVersion, edits })
          : await edit.execute('e' + i, { path, edits });
        const editMs = performance.now() - before;
        const checkStart = performance.now();
        const disk = readFileSync(path);
        const externalReadMs = performance.now() - checkStart;
        assert(!e.isError && disk.equals(changed), arm + ' edit mismatch');
        let undoMs = null;
        if (call) {
          const undoStart = performance.now();
          const u = await call('enpin_fix', { action: 'undo', path });
          undoMs = performance.now() - undoStart;
          assert(!u.isError);
        } else writeFileSync(path, raw);
        assert(readFileSync(path).equals(raw), arm + ' reset mismatch');
        // Time the first read after reset separately from the read after an external rewrite.
        const resetStart = performance.now();
        const reset = call ? await call('enpin_read', { path }) : await read.execute('reset' + i, { path });
        const resetReadMs = performance.now() - resetStart;
        const restored = reset.content[0].text.replace(/^\[UTF-8 LF\]\n/, '');
        assert(!reset.isError && (restored === text || restored === text.slice(0, -1)));
        if (i >= 0) results.push({ size, arm, i, readMs, warmReadMs, editMs, externalReadMs, undoMs, resetReadMs });
      }
    }
  }
  const summary = [];
  for (const size of [862, 32768]) for (const arm of arms) {
    const row = { size, arm };
    for (const op of ['readMs', 'warmReadMs', 'editMs', 'externalReadMs', 'undoMs', 'resetReadMs']) {
      if (arm === 'pi' && op === 'undoMs') continue;
      const values = results.filter(x => x.size === size && x.arm === arm).map(x => x[op]).sort((a,b) => a-b);
      assert.equal(values.length, 60);
      row[op] = [values[29], values[56]].map(x => x.toFixed(3)).join('/');
    }
    summary.push(row);
  }
  writeFileSync(output, JSON.stringify({ metadata, summary, results }, null, 2), { flag: 'wx' });
  console.table(summary);
} finally {
  await Promise.all(children.map(child => new Promise(done => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    const timer = setTimeout(() => child.kill(), 2000);
    child.once('close', () => { clearTimeout(timer); done(); });
    child.stdin.end();
  })));
  rmSync(dir, { recursive: true, force: true });
}
