// Scanner field names and the empty-file category are part of its CSV and init contracts.
import fs from "node:fs";
import path from "node:path";
import { loadRuntime } from "./runtime.mjs";

const { classifyBuffer, DEFAULT_AUTO_CANDIDATES, familyOf, isValidUtf16Body } = await loadRuntime("encoding/classify");
const { NARROW_CJK_ORDER, stripJsonComments } = await loadRuntime("config");
const { detectLineEndingKind } = await loadRuntime("encoding/line-endings");
export { DEFAULT_AUTO_CANDIDATES as CANDIDATES, NARROW_CJK_ORDER as FAMILY_ORDER, isValidUtf16Body, stripJsonComments };

export function classifyBufferCore(bytes, candidates = DEFAULT_AUTO_CANDIDATES, opts = {}) {
  if (!bytes.length) return { kind: "empty", enc: "UTF-8", pass: [], familyWinner: null };
  const verdict = classifyBuffer(bytes, { ...opts, autoCandidates: candidates }, {
    exhaustive: "all", candidateOrder: NARROW_CJK_ORDER,
  });
  const winner = verdict.family === familyOf(verdict.encoding) && !verdict.crossFamilyAmbiguous;
  return { kind: verdict.kind, enc: verdict.encoding, pass: verdict.candidates, familyWinner: winner ? verdict.encoding : null };
}

export function detectEolCore(buf, kind = "") {
  const encoding = kind === "utf16le" ? "UTF-16LE" : kind === "utf16be" ? "UTF-16BE" : undefined;
  return detectLineEndingKind(buf, encoding);
}

export function normEnc(raw) {
  const s = String(raw || "UTF-8").trim().toUpperCase().replace(/_/g, "-");
  const map = {
    UTF8: "UTF-8",
    CP936: "GBK",
    MS936: "GBK",
    CP950: "Big5",
    BIG5: "Big5",
    SJIS: "Shift_JIS",
    CP932: "Shift_JIS",
    "SHIFT-JIS": "Shift_JIS",
    CP949: "EUC-KR",
    LATIN1: "ISO-8859-1",
  };
  return map[s] ?? String(raw).trim();
}

export function detectProjectHintsCore(dir) {
  const found = [];
  const check = (name, fn) => {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) return;
    try {
      const res = fn(fs.readFileSync(p, "utf8"));
      if (res) found.push(`${name}: ${res}`);
    } catch { /* ignore */ }
  };
  check(".editorconfig", (s) => [(/^\s*charset\s*=\s*([^\s#;]+)/im.exec(s)?.[0] ?? "").trim(), (/^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(s)?.[0] ?? "").trim()].filter(Boolean).join(", "));
  check(".gitattributes", (s) => [/working-tree-encoding=[^\s#]+/i.exec(s)?.[0], /\beol=(?:crlf|lf)\b/i.exec(s)?.[0]].filter(Boolean).join(", "));
  check("pom.xml", (s) => /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(s)?.[1] ?? "");
  check("CMakeLists.txt", (s) => /(?:\/source-charset:|-finput-charset=)[A-Za-z0-9._-]+/i.exec(s)?.[0] ?? "");
  return found;
}
