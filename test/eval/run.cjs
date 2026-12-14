// Run the paired model-task evaluation:
//   node run.cjs <variant> <baseline|charset> [--tasks T01,T02] [--reps 3] [--workers 3] [--out results.jsonl]
// One run = fresh copy of the variant corpus + one headless Pi session with one task prompt.
// The only difference between arms is whether enpin's extension is loaded with -e.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const { createHash } = require("crypto");
const { isUtf8 } = require("buffer");
const iconv = require("../../node_modules/iconv-lite");
const WORK = process.env.EVAL_WORK ? path.resolve(process.env.EVAL_WORK) : path.join(os.tmpdir(), "charset-eval");

const PI_CLI = path.join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const EXT = path.resolve(__dirname, "../../src/index.ts");
const MODEL = process.env.EVAL_MODEL || "cc-switch-zhipu-glm/glm-5.3-flash";
const THINKING = process.env.EVAL_THINKING || "low";
const TIMEOUT_MS = Number(process.env.EVAL_TIMEOUT_MS || 300000);

const argv = process.argv.slice(2);
const variant = argv[0], tool = argv[1];
const opt = Object.fromEntries(argv.slice(2).map((a, i, arr) => a.startsWith("--") ? [a.slice(2), arr[i + 1]?.startsWith("--") ? true : arr[i + 1]] : null).filter(Boolean));
const tasks = JSON.parse(fs.readFileSync(path.join(WORK, `tasks.${variant}.json`), "utf8"))
  .filter(t => !opt.tasks || opt.tasks.split(",").includes(t.id));
const reps = Number(opt.reps || 3), workers = Number(opt.workers || 3);
const out = path.resolve(WORK, opt.out || `results/${variant}-${tool}.jsonl`);
const variantDir = path.join(WORK, "variants", variant);
fs.mkdirSync(path.dirname(out), { recursive: true });

const enc = (str, e) => e === "GBK" ? iconv.encode(str, "GBK") : Buffer.from(str, "utf8");
const sha = b => createHash("sha1").update(b).digest("hex");
const decodeBest = b => isUtf8(b) ? b.toString("utf8") : iconv.decode(b, "GBK");
const norm = s => s.replace(/\r\n/g, "\n");

function expectedBytes(task) {
  let out = fs.readFileSync(path.join(variantDir, task.file));
  const ranges = [];
  for (const e of task.edits) {
    const oldB = enc(e.oldText.replace(/\n/g, "\r\n"), task.fileEnc), newB = enc(e.newText.replace(/\n/g, "\r\n"), task.fileEnc);
    for (let k = 0; k < (e.all ?? 1); k++) {
      const at = out.indexOf(oldB);
      ranges.push([at, at + oldB.length]);
      out = Buffer.concat([out.subarray(0, at), newB, out.subarray(at + oldB.length)]);
    }
  }
  return out;
}
function treeHashes(dir, root = dir, acc = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) treeHashes(p, root, acc); else if (/\.(c|h)$/i.test(e.name)) acc[path.relative(root, p)] = sha(fs.readFileSync(p));
  }
  return acc;
}
function classify(task, result, expected, original) {
  if (!result) return { outcome: "MISSING", achieved: false, intact: false };
  if (result.equals(expected)) return { outcome: "PASS", achieved: true, intact: true };
  if (result.equals(original)) return { outcome: "UNCHANGED", achieved: false, intact: true };
  const rText = norm(decodeBest(result)), eText = norm(decodeBest(expected)), oText = norm(decodeBest(original));
  const eolChanged = (/\r\n/.test(rText) !== /\r\n/.test(eText));
  if (rText.replace(/\r?\n/g, "\n") === eText.replace(/\r?\n/g, "\n")) {
    const encChanged = isUtf8(result) !== isUtf8(original);
    return { outcome: "DRIFT", sub: [encChanged ? "encoding" : null, eolChanged ? "eol" : null, (!encChanged && !eolChanged) ? "bytes" : null].filter(Boolean).join("+"), achieved: true, intact: false };
  }
  const achieved = task.edits.every(e => rText.includes(norm(e.newText).split("\n")[0]));
  const fffd = (rText.includes("\uFFFD") || result.includes(Buffer.from([0xef, 0xbf, 0xbd]))) && !oText.includes("\uFFFD") && !original.includes(Buffer.from([0xef, 0xbf, 0xbd]));
  if (fffd) return { outcome: achieved ? "MOJIBAKE_ACHIEVED" : "MOJIBAKE_FAILED", achieved, intact: false };
  return { outcome: achieved ? "DIVERGED" : "FAILED", achieved, intact: false };
}
function parseRun(jsonl) {
  const ev = jsonl.split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const msgs = ev.filter(e => e.type === "message_end" && e.message.role === "assistant").map(e => e.message);
  const usage = msgs.reduce((a, m) => { const u = m.usage || {}; for (const k of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"]) a[k] = (a[k] || 0) + (u[k] || 0); return a; }, {});
  const tools = ev.filter(e => e.type === "tool_execution_end");
  const byName = {}; for (const t of tools) byName[t.toolName] = (byName[t.toolName] || 0) + 1;
  const editErrs = tools.filter(t => t.toolName === "edit" && t.isError).map(t => JSON.stringify(t.result?.content?.[0]?.text ?? t.result).slice(0, 140));
  const firstRead = tools.find(t => t.toolName === "read");
  const last = msgs.at(-1);
  return { turns: msgs.length, tools: byName, editCalls: byName.edit || 0, editErrors: editErrs.length, editErrorSamples: editErrs.slice(0, 3), usage, modelMs: msgs.reduce((a, m) => a + (m.durationMs || 0), 0), stopReason: last?.stopReason, finalText: (last?.content || []).filter(c => c.type === "text").map(c => c.text).join(" ").slice(0, 160), readHead: (firstRead?.result?.content?.[0]?.text ?? "").slice(0, 90) };
}

async function oneRun(task, rep) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "charset-eval-run-"));
  const corpus = path.join(work, "corpus");
  fs.cpSync(variantDir, corpus, { recursive: true });
  const before = treeHashes(corpus);
  const original = fs.readFileSync(path.join(variantDir, task.file));
  const expected = expectedBytes(task);
  const args = [PI_CLI, "-p", "--mode", "json", "--no-session", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-extensions", "--thinking", THINKING, "--model", MODEL, "--tools", "read,edit,grep,find"];
  if (tool === "charset") args.push("-e", EXT);
  args.push(task.prompt);
  const t0 = Date.now();
  const res = await new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd: corpus, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_"))), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, TIMEOUT_MS);
    child.stdout.on("data", d => stdout += d); child.stderr.on("data", d => stderr += d);
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
  const wallMs = Date.now() - t0;
  const target = path.join(corpus, task.file);
  const result = fs.existsSync(target) ? fs.readFileSync(target) : null;
  const cls = res.timedOut ? { outcome: "TIMEOUT", achieved: false, intact: result?.equals(original) ?? true } : classify(task, result, expected, original);
  const after = treeHashes(corpus);
  const collateral = Object.keys(before).filter(k => before[k] !== after[k] && k !== path.normalize(task.file));
  const rec = { variant, tool, task: task.id, tag: task.tag, fileEnc: task.fileEnc, rep, ...cls, collateral, exit: res.code, wallMs, ...parseRun(res.stdout), stderr: res.stderr.slice(0, 200), resultBytes: result?.length ?? null, expectedBytes: expected.length, resultSha: result ? sha(result).slice(0, 12) : null, expectedSha: sha(expected).slice(0, 12), model: MODEL, thinking: THINKING };
  fs.rmSync(work, { recursive: true, force: true });
  return rec;
}

(async () => {
  const jobs = []; for (let r = 1; r <= reps; r++) for (const t of tasks) jobs.push([t, r]);
  // Interleave arms/tasks so rate limits or drift affect both arms evenly; keep reps grouped.
  console.log(`[${variant}/${tool}] ${jobs.length} runs, ${workers} workers -> ${path.relative(WORK, out)}`);
  let i = 0, done = 0; const t0 = Date.now();
  const worker = async () => { while (i < jobs.length) { const [t, r] = jobs[i++]; const rec = await oneRun(t, r); fs.appendFileSync(out, JSON.stringify(rec) + "\n"); done++; if (done % 10 === 0 || done === jobs.length) console.log(`  ${done}/${jobs.length} ${(Date.now() - t0) / 1000 | 0}s`); } };
  await Promise.all(Array.from({ length: workers }, worker));
  console.log("done");
})();
