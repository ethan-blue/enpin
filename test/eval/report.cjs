const fs = require("fs"), path = require("path");
const files = fs.readdirSync(process.argv[2] || "results").filter(f => f.endsWith(".jsonl")).map(f => path.join(process.argv[2] || "results", f));
const rows = files.flatMap(f => fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)));
const arms = {}; for (const r of rows) (arms[`${r.variant}/${r.tool}`] ??= []).push(r);
const mean = (rs, f) => rs.length ? rs.reduce((a, r) => a + f(r), 0) / rs.length : 0;
const med = (rs, f) => { const v = rs.map(f).sort((a, b) => a - b); return v.length ? v[Math.ceil(v.length / 2) - 1] : 0; };
console.log("== per arm ==");
console.log("variant/tool      n   PASS  intact  mojibake  timeout  unchanged  turns  editErr  tok/in  tok/cacheR  tok/out  tok/reason  tok/total  wall p50  wall mean");
for (const [k, rs] of Object.entries(arms)) {
  const c = o => rs.filter(r => o(r)).length;
  console.log(`${k.padEnd(16)} ${String(rs.length).padStart(2)}  ${String(c(r => r.outcome === "PASS")).padStart(4)}  ${String(c(r => r.intact)).padStart(6)}  ${String(c(r => /MOJIBAKE/.test(r.outcome))).padStart(8)}  ${String(c(r => r.outcome === "TIMEOUT")).padStart(7)}  ${String(c(r => r.outcome === "UNCHANGED")).padStart(9)}  ${mean(rs, r => r.turns).toFixed(2)}  ${String(rs.reduce((a, r) => a + r.editErrors, 0)).padStart(7)}  ${mean(rs, r => r.usage.input ?? 0) | 0}  ${mean(rs, r => r.usage.cacheRead ?? 0) | 0}  ${mean(rs, r => r.usage.output ?? 0) | 0}  ${mean(rs, r => r.usage.reasoning ?? 0) | 0}  ${mean(rs, r => r.usage.totalTokens ?? 0) | 0}  ${(med(rs, r => r.wallMs) / 1000).toFixed(1)}s  ${(mean(rs, r => r.wallMs) / 1000).toFixed(1)}s`);
}
console.log("\n== per task x variant (outcome counts: P=pass M=mojibake T=timeout U=unchanged D=drift/other; mean totalTokens) ==");
console.log("task  tag                 enc   | natural/base      natural/enpin | utf8/base        utf8/enpin    | gbk/base         gbk/enpin");
const tasks = JSON.parse(fs.readFileSync(path.join(process.env.EVAL_WORK || require("os").tmpdir() + "/charset-eval", "tasks.natural.json"), "utf8"));
for (const t of tasks) {
  const cell = (v, tool) => { const rs = arms[`${v}/${tool}`]?.filter(r => r.task === t.id) ?? []; const o = rs.map(r => r.outcome === "PASS" ? "P" : /MOJIBAKE/.test(r.outcome) ? "M" : r.outcome === "TIMEOUT" ? "T" : r.outcome === "UNCHANGED" ? "U" : "D").join("").padEnd(3); return `${o} ${(mean(rs, r => r.usage.totalTokens ?? 0) / 1000).toFixed(1).padStart(5)}k`; };
  console.log(`${t.id}  ${t.tag.padEnd(18)}  ${t.fileEnc.slice(0, 3)}   | ${cell("natural", "baseline")}      ${cell("natural", "charset")}   | ${cell("utf8", "baseline")}      ${cell("utf8", "charset")}     | ${cell("gbk", "baseline")}     ${cell("gbk", "charset")}`);
}
// paired per-run token comparison on UTF-8 files only (where both arms pass): overhead of enpin
const utf8Tasks = tasks.filter(t => t.fileEnc === "UTF-8" && t.tag !== "damaged-utf8").map(t => t.id);
const ov = ["natural", "utf8", "gbk"].flatMap(v => { const b = arms[`${v}/baseline`].filter(r => utf8Tasks.includes(r.task) && r.outcome === "PASS"); const c = arms[`${v}/enpin`].filter(r => utf8Tasks.includes(r.task) && r.outcome === "PASS"); return b.length && c.length ? [`${v}: UTF-8-file PASS runs, baseline tok=${(mean(b, r => r.usage.totalTokens) | 0)} (n=${b.length}) vs charset tok=${(mean(c, r => r.usage.totalTokens) | 0)} (n=${c.length}); turns ${mean(b, r => r.turns).toFixed(2)} vs ${mean(c, r => r.turns).toFixed(2)}`] : []; });
console.log("\n== overhead on UTF-8 files where both arms PASS ==\n" + ov.join("\n"));
console.log("\n== charset arm edit errors (diagnostics that led to recovery) ==");
for (const r of rows.filter(r => r.tool === "charset" && r.editErrors)) console.log(`  ${r.variant} ${r.task} rep${r.rep} -> ${r.outcome}: ${r.editErrorSamples.map(s => s.replace(/\\n/g, " ").slice(0, 90)).join(" || ")}`);
console.log("\n== collateral files touched (any arm) ==", rows.filter(r => r.collateral.length).map(r => `${r.variant}/${r.tool}/${r.task}:${r.collateral.join(",")}`).join(" | ") || "none");
