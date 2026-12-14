// Build corpus variants from the natural checkout and per-variant task files.
//   natural : bytes exactly as cloned (mixed GBK / UTF-8, CRLF, one damaged file)
//   utf8    : every GBK file transcoded to UTF-8 (damaged usart.c left untouched)
//   gbk     : every UTF-8 file transcoded to GBK (damaged usart.c left untouched)
//   natural-config : natural plus a .enpin.json declaring GBK with a narrowed candidate list
// Line endings are not changed. Unmappable characters abort the build.
const fs = require("fs");
const path = require("path");
const os = require("os");
const iconv = require("../../node_modules/iconv-lite");
const { isUtf8 } = require("buffer");

// Shared locations. EVAL_CORPUS points at a checkout of github.com/Semi77/2026TI_gimbal
// (commit eb11583 is not the corpus; see docs/MODEL-EVAL.md for the recorded SHA). EVAL_WORK holds
// generated corpora and results so third-party source never lands in this repository.
const WORK = process.env.EVAL_WORK ? path.resolve(process.env.EVAL_WORK) : path.join(os.tmpdir(), "charset-eval");
const src = process.env.EVAL_CORPUS ? path.resolve(process.env.EVAL_CORPUS) : path.join(WORK, "cand/Semi77_2026TI_gimbal");
const outRoot = path.join(WORK, "variants");
fs.mkdirSync(WORK, { recursive: true });
const walk = (d, acc = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== ".git") walk(p, acc); } else acc.push(p); } return acc; };
const skip = /STM32F10x_FWLib|CMSIS|Drivers|\.git\b/;
const stats = {};
for (const variant of ["natural", "utf8", "gbk"]) {
  const out = path.join(outRoot, variant);
  fs.rmSync(out, { recursive: true, force: true });
  const st = stats[variant] = { converted: 0, kept: 0, skipped: 0 };
  for (const abs of walk(src)) {
    const rel = path.relative(src, abs);
    const dst = path.join(out, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (skip.test(rel) || !/\.(c|h|cpp|hpp|s|txt|md)$/i.test(rel)) { fs.copyFileSync(abs, dst); continue; }
    let b = fs.readFileSync(abs);
    if (variant === "utf8" && !isUtf8(b)) {
      // Distinguish real GBK from damaged UTF-8: share of non-ASCII bytes that begin a valid UTF-8 sequence.
      let valid = 0, invalid = 0;
      for (let i = 0; i < b.length; ) { const c = b[i]; if (c < 0x80) { i++; continue; } const len = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 0; let ok = len > 0; for (let k = 1; ok && k < len; k++) ok = (b[i + k] & 0xc0) === 0x80; if (ok) { valid++; i += len; } else { invalid++; i++; } }
      if (valid / (valid + invalid || 1) > 0.5) { st.kept++; }   // damaged UTF-8 → keep bytes
      else {
        const t = iconv.decode(b, "GBK");
        if (iconv.encode(t, "GBK").equals(b)) { b = Buffer.from(t, "utf8"); st.converted++; } else st.kept++;
      }
    } else if (variant === "gbk" && isUtf8(b) && b.some(x => x > 127)) {
      const t = b.toString("utf8");
      const g = iconv.encode(t, "GBK");                      // iconv-lite writes '?' for unmappable code points
      if (iconv.decode(g, "GBK") === t) { b = g; st.converted++; } else st.skipped++;
    } else st.kept++;
    fs.writeFileSync(dst, b);
  }
  console.log(variant, JSON.stringify(st), "files:", walk(out).length);
}

// Configured deployment: a legacy project that declares GBK at the root while still mixing in UTF-8 files.
fs.cpSync(path.join(outRoot, "natural"), path.join(outRoot, "natural-config"), { recursive: true });
fs.writeFileSync(path.join(outRoot, "natural-config", ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", autoCandidates: ["GBK", "GB18030", "Big5"], newFileLineEnding: "CRLF" }, null, 2) + "\n");

// ---- per-variant task files: same edits, reference recomputed against variant bytes ----
const enc = (str, e) => e === "GBK" ? iconv.encode(str, "GBK") : Buffer.from(str, "utf8");
const count = (hay, needle) => { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += 1; } return n; };
const base = JSON.parse(fs.readFileSync(path.join(WORK, "tasks.json"), "utf8"));
for (const variant of ["natural", "utf8", "gbk", "natural-config"]) {
  const dir = path.join(outRoot, variant);
  const tasks = base.map(t => {
    const raw = fs.readFileSync(path.join(dir, t.file));
    const fileEnc = isUtf8(raw) ? "UTF-8" : "GBK";
    let expected = raw; const ranges = []; let ok = true;
    for (const e of t.edits) {
      const oldB = enc(e.oldText.replace(/\n/g, "\r\n"), fileEnc), newB = enc(e.newText.replace(/\n/g, "\r\n"), fileEnc);
      if (count(raw, oldB) !== (e.all ?? 1)) ok = false;
      for (let k = 0; k < (e.all ?? 1); k++) {
        const at = expected.indexOf(oldB);
        if (at < 0 || ranges.some(([a, b]) => at < b && at + oldB.length > a)) { ok = false; break; }
        ranges.push([at, at + oldB.length]);
        expected = Buffer.concat([expected.subarray(0, at), newB, expected.subarray(at + oldB.length)]);
      }
    }
    const { createHash } = require("crypto"); const sha = b => createHash("sha1").update(b).digest("hex");
    return { ...t, fileEnc, strictUtf8: isUtf8(raw), originalSha1: sha(raw), expectedSha1: sha(expected), originalBytes: raw.length, expectedBytes: expected.length, referenceOk: ok };
  });
  const bad = tasks.filter(t => !t.referenceOk).map(t => t.id);
  fs.writeFileSync(path.join(WORK, `tasks.${variant}.json`), JSON.stringify(tasks, null, 1));
  console.log(variant, "tasks:", tasks.length, "fileEnc:", tasks.map(t => t.id + ":" + t.fileEnc.slice(0, 3)).join(" "), bad.length ? "BAD " + bad : "all references ok");
}
