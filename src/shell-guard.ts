// Shell bypass guard (`tool_call` hook for bash/powershell):
// Prevents LLM agents from accidentally corrupting GBK/CJK/UTF-16/CRLF files by sneaking around
// enpin's read/edit/apply_patch/write gates via python -c, iconv, sed -i, Set-Content, or shell redirects.
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { findNearestConfig, inferAdaptiveRuleAsync, resolveFileRule, type ShellGuardMode } from "./config";
import { resolveEditPath } from "./edit/tool";
import { classifyFileCached } from "./encoding/classify";

export interface ShellGuardVerdict {
  readonly action: "allow" | "warn" | "block";
  readonly rule?: string;
  readonly reason?: string;
}

interface HazardMatch {
  readonly rule: string;
  readonly detail: string;
  /** Candidate file paths referenced by the command (if extractable). */
  readonly targets: string[];
}

interface ShellToken {
  readonly text: string;
  readonly quoted: boolean;
  readonly op?: ">" | ">>" | "<<" | "<<-";
}

interface ShellSegment {
  readonly tokens: ShellToken[];
  readonly heredocBody: string;
}

const SKIP_REDIRECT_TARGETS = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|con|prn|aux)$/i;
const BUILD_OR_LOG_EXT = /\.(?:log|tmp|temp|out|err|pid|lock|bin|o|obj|exe|dll|so|a|lib|zip|tar|gz|png|jpg|pdf|csv|diff|patch)$/i;
const SOURCE_OR_TEXT_EXT = /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|ino|s|asm|java|jsp|kt|kts|scala|cs|py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|rb|php|swift|dart|lua|sh|bash|zsh|ps1|bat|cmd|sql|xml|html|htm|css|scss|less|md|txt|json|jsonc|yaml|yml|toml|ini|cfg|conf|properties|cmake|mk|vue|svelte|proto|graphql)$/i;

const TRANSCODE_CMDS = new Set(["iconv", "dos2unix", "unix2dos", "nkf", "uconv", "recode", "enca", "convmv"]);
const PREFIX_WRAPPERS = new Set(["env", "sudo", "command", "builtin", "time", "nohup", "nice", "exec", "xargs"]);
const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd"]);
const SIMPLE_DUMP_CMDS = new Set(["cat", "echo", "printf", "type", "get-content", "gc"]);
const PS_WRITE_CMDS = new Set(["set-content", "add-content", "out-file"]);
const PYTHON_CMDS = new Set(["python", "python3", "py"]);
const NODE_CMDS = new Set(["node", "bun", "deno"]);

const RE_PYTHON_WRITE_OR_TRANSCODE =
  /\b(?:open\s*\([^)]*(?:mode\s*=\s*)?['"](?:[wax+]|r\+)|codecs\.open\s*\(|write_text\s*\(|write_bytes\s*\(|chardet\b|charset_normalizer\b|iconv\b)|\.write\s*\(/i;
const RE_NODE_WRITE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|Bun\.write|Deno\.writeTextFile|Deno\.writeFile)\s*\(/;
const RE_DOTNET_WRITE = /\[(?:System\.)?IO\.File\]::WriteAll(?:Text|Lines|Bytes)\b/i;

function normalizeCmdName(raw: string): string {
  const base = path.posix.basename(raw.replace(/\\/g, "/")).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/**
 * Quote- and heredoc-aware linear shell segmenter.
 * Splits only on unquoted command separators (`;`, `|`, `||`, `&&`, `&`, `\n`, `(`) so keywords inside
 * commit messages or search arguments (e.g. `git commit -m "fix iconv"`) never trigger false positives.
 */
function parseShellSegments(command: string): { segments: ShellSegment[]; nested: string[] } {
  const segments: ShellSegment[] = [];
  const nested: string[] = [];
  const len = command.length;
  let i = 0;

  while (i < len) {
    const tokens: ShellToken[] = [];
    const heredocDelims: { delim: string; stripTabs: boolean }[] = [];

    // Parse one line/segment until an unquoted command separator or newline.
    while (i < len) {
      const loopStart = i;
      const c = command[i];
      if (c === " " || c === "\t" || c === "\r") {
        i++;
        continue;
      }
      if (c === "\n") {
        i++;
        break;
      }
      if (c === ";") {
        i++;
        break;
      }
      if (c === "|" || c === "&") {
        i += command[i + 1] === c ? 2 : 1;
        break;
      }
      if (c === "(" || c === ")") {
        i++;
        break;
      }
      // Line comment only starts at token boundary.
      if (c === "#") {
        while (i < len && command[i] !== "\n") i++;
        continue;
      }
      // Process substitution `<(...)` or `>(...)`: inspect nested command and advance past closing `)`.
      if ((c === "<" || c === ">") && command[i + 1] === "(") {
        const inner = readBalancedSubshell(command, i + 2);
        if (inner) {
          nested.push(inner.body);
          tokens.push({ text: command.slice(i, inner.end), quoted: false });
          i = inner.end;
        } else {
          tokens.push({ text: command.slice(i, i + 2), quoted: false });
          i += 2;
        }
        continue;
      }
      // Here-string (`<<<`).
      if (c === "<" && command[i + 1] === "<" && command[i + 2] === "<") {
        tokens.push({ text: "<<<", quoted: false });
        i += 3;
        continue;
      }
      // Unquoted heredoc operators (`<<` / `<<-`).
      if (c === "<" && command[i + 1] === "<") {
        const stripTabs = command[i + 2] === "-";
        const op: "<<" | "<<-" = stripTabs ? "<<-" : "<<";
        tokens.push({ text: op, quoted: false, op });
        i += op.length;
        // Skip spaces before delimiter token and capture it on next iteration.
        while (i < len && (command[i] === " " || command[i] === "\t")) i++;
        let delim = "";
        let dQuoted = false;
        while (i < len && !/[\s|;&<>()]/.test(command[i])) {
          if (command[i] === "'" || command[i] === '"') {
            dQuoted = true;
            const q = command[i++];
            while (i < len && command[i] !== q) delim += command[i++];
            if (i < len) i++;
          } else if (command[i] === "\\" && i + 1 < len) {
            dQuoted = true;
            delim += command[++i];
            i++;
          } else {
            delim += command[i++];
          }
        }
        if (delim) {
          tokens.push({ text: delim, quoted: dQuoted });
          heredocDelims.push({ delim, stripTabs });
        }
        continue;
      }
      // Unquoted input / read-write redirection (`<`, `<>`, `<&`, `0<`, `3<&0`, etc.).
      if (c === "<" || (/[0-9]/.test(c) && command[i + 1] === "<")) {
        let p = c === "<" ? i + 1 : i + 2;
        if (command[p] === "&" || command[p] === ">") {
          p++;
          if (command[p - 1] === "&") {
            while (p < len && /[0-9-]/.test(command[p])) p++;
          }
        }
        tokens.push({ text: command.slice(i, p), quoted: false });
        i = p;
        continue;
      }
      // Unquoted output redirection (`>`, `>>`, `1>`, `1>>`, ignore `2>`, `&>`, `>&`).
      if (c === ">" || ((c === "1" || c === "2" || c === "&") && command[i + 1] === ">")) {
        const fd = c === ">" ? "1" : c;
        let p = c === ">" ? i : i + 1;
        const isAppend = command[p + 1] === ">";
        p += isAppend ? 2 : 1;
        if (command[p] === "&") {
          // Descriptor duplication such as `2>&1` or `1>&2` — consume and ignore.
          p++;
          while (p < len && /[0-9-]/.test(command[p])) p++;
          i = p;
          continue;
        }
        if (fd === "1") {
          tokens.push({ text: isAppend ? ">>" : ">", quoted: false, op: isAppend ? ">>" : ">" });
        } else {
          // Consume stderr/all redirect target as a plain token so it isn't misread as a command arg.
          tokens.push({ text: `${fd}${isAppend ? ">>" : ">"}`, quoted: false });
        }
        i = p;
        continue;
      }

      // Regular word token (may mix quoted and unquoted parts).
      let buf = "";
      let quoted = false;
      let startedQuoted = false;
      const startPos = i;
      while (i < len) {
        const ch = command[i];
        if (ch === "'" ) {
          quoted = true;
          if (i === startPos) startedQuoted = true;
          i++;
          while (i < len && command[i] !== "'") buf += command[i++];
          if (i < len) i++;
          continue;
        }
        if (ch === '"') {
          quoted = true;
          if (i === startPos) startedQuoted = true;
          i++;
          while (i < len && command[i] !== '"') {
            if (command[i] === "\\" && i + 1 < len && (command[i + 1] === '"' || command[i + 1] === "\\" || command[i + 1] === "$" || command[i + 1] === "`")) {
              buf += command[i + 1];
              i += 2;
              continue;
            }
            if (command[i] === "$" && command[i + 1] === "(") {
              const inner = readBalancedSubshell(command, i + 2);
              if (inner) {
                nested.push(inner.body);
                buf += command.slice(i, inner.end);
                i = inner.end;
                continue;
              }
            }
            buf += command[i++];
          }
          if (i < len) i++;
          continue;
        }
        if (ch === "`") {
          i++;
          const start = i;
          while (i < len && command[i] !== "`") {
            if (command[i] === "\\" && i + 1 < len) i += 2;
            else i++;
          }
          nested.push(command.slice(start, i));
          buf += command.slice(start - 1, Math.min(i + 1, len));
          if (i < len) i++;
          continue;
        }
        if (ch === "$" && command[i + 1] === "(") {
          const inner = readBalancedSubshell(command, i + 2);
          if (inner) {
            nested.push(inner.body);
            buf += command.slice(i, inner.end);
            i = inner.end;
            continue;
          }
        }
        if (/[\s|;&<>()]/.test(ch)) break;
        // Only treat backslash as escape before shell metacharacters/quotes so Windows paths like `src\motor.c` stay intact.
        if (ch === "\\" && i + 1 < len && /[\s"'|;&<>()\\]/.test(command[i + 1])) {
          buf += command[i + 1];
          i += 2;
          continue;
        }
        buf += ch;
        i++;
      }
      if (buf.length > 0 || startedQuoted) {
        tokens.push({ text: buf, quoted });
      }
      // Unbreakable progress guard: no malformed syntax or unrecognized metacharacter can ever hang the parser.
      if (i === loopStart) i++;
    }

    // Consume heredoc body lines so data inside `<<EOF ... EOF` is never misparsed as shell commands.
    let heredocBody = "";
    if (heredocDelims.length > 0 && i < len) {
      for (const hd of heredocDelims) {
        const bodyLines: string[] = [];
        while (i < len) {
          const nl = command.indexOf("\n", i);
          const lineEnd = nl === -1 ? len : nl;
          const line = command.slice(i, lineEnd).replace(/\r$/, "");
          i = nl === -1 ? len : nl + 1;
          const cmp = hd.stripTabs ? line.replace(/^\t+/, "") : line;
          if (cmp === hd.delim) break;
          bodyLines.push(line);
        }
        if (bodyLines.length) heredocBody += (heredocBody ? "\n" : "") + bodyLines.join("\n");
      }
    }

    if (tokens.length > 0) {
      segments.push({ tokens, heredocBody });
    }
  }

  return { segments, nested };
}

function readBalancedSubshell(src: string, start: number): { body: string; end: number } | null {
  let depth = 1;
  let i = start;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (c === "'") {
      i++;
      while (i < src.length && src[i] !== "'") i++;
      if (i < src.length) i++;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) i += 2;
        else i++;
      }
      if (i < src.length) i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { body: src.slice(start, i - 1), end: i };
}

function extractQuotedOrBarePaths(cmd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /(?:"([^"\n]+)"|'([^'\n]+)'|([^\s|;&<>()'"=]+))/g;
  const nestedPathRe = /[\p{L}\p{N}_./\\:@-]+\.[A-Za-z0-9]{1,10}/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw.startsWith("-") || raw.includes("://")) continue;
    if (SOURCE_OR_TEXT_EXT.test(raw) && !raw.includes("\n") && !/[;()=]/.test(raw)) {
      if (!seen.has(raw)) { seen.add(raw); out.push(raw); }
    } else if (m[1] || m[2]) {
      // Extract paths nested inside inline scripts such as `python -c "open('src/motor.c', 'w').write(...)"`.
      for (const nm of raw.matchAll(nestedPathRe)) {
        const sub = nm[0];
        if (SOURCE_OR_TEXT_EXT.test(sub) && !seen.has(sub)) {
          seen.add(sub);
          out.push(sub);
        }
      }
    }
  }
  return out.slice(0, 12);
}

/** Advance past leading env assignments (`FOO=1`) and prefix wrappers (`env`, `sudo`, `time`, `xargs`, etc.). */
function unwrapCommandHead(tokens: readonly ShellToken[]): { cmdIdx: number; cmd: string } | null {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t.op) return null;
    if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
      idx++;
      continue;
    }
    const name = normalizeCmdName(t.text);
    if (PREFIX_WRAPPERS.has(name)) {
      idx++;
      while (idx < tokens.length && !tokens[idx].op && (tokens[idx].text.startsWith("-") || (!tokens[idx].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx].text)))) {
        const flag = tokens[idx].text;
        idx++;
        // Skip option values for common wrapper flags (`-u USER`, `-I {}`, `-n 1`, `-P 4`, `-d '\n'`).
        if ((name === "sudo" && /^-[ugChp]$/.test(flag)) || (name === "xargs" && /^-[ILnPdsE]$/.test(flag)) || (name === "env" && /^-[uSC]$/.test(flag))) {
          if (idx < tokens.length) idx++;
        }
      }
      continue;
    }
    return { cmdIdx: idx, cmd: name };
  }
  return null;
}

function inspectSegment(seg: ShellSegment, rawCmd: string, depth: number): HazardMatch | null {
  const { tokens, heredocBody } = seg;

  // Unquoted PowerShell .NET static write API (`[System.IO.File]::WriteAllText(...)`) anywhere in command position.
  for (const t of tokens) {
    if (!t.quoted && !t.op && RE_DOTNET_WRITE.test(t.text)) {
      return {
        rule: "powershell-file-write",
        detail: "PowerShell Set-Content/Out-File/Add-Content/[IO.File]::WriteAll* rewrites files without encoding preservation",
        targets: extractQuotedOrBarePaths(rawCmd),
      };
    }
  }

  const head = unwrapCommandHead(tokens);
  if (!head) return null;
  const { cmdIdx, cmd } = head;
  const args = tokens.slice(cmdIdx + 1);

  // Recursively inspect subshell invocations (`bash -c "..."`, `sh -c '...'`, `pwsh -Command "..."`, `cmd /c ...`).
  if (depth < 3 && SHELL_WRAPPERS.has(cmd)) {
    for (let j = 0; j < args.length; j++) {
      const a = args[j].text.toLowerCase();
      const isExecFlag =
        a === "-c" || a === "-lc" || a === "-ic" || a === "-command" || a === "-encodedcommand" || (cmd === "cmd" && a === "/c");
      if (isExecFlag && j + 1 < args.length) {
        const payload = cmd === "cmd" ? args.slice(j + 1).map((t) => t.text).join(" ") : args[j + 1].text;
        const inner = detectHazardInternal(payload, depth + 1);
        if (inner) return inner;
      }
    }
  }

  if (TRANSCODE_CMDS.has(cmd)) {
    return {
      rule: "transcode-cli",
      detail: "Direct encoding/EOL conversion CLI (iconv/dos2unix/unix2dos/nkf/uconv/recode)",
      targets: extractQuotedOrBarePaths(rawCmd),
    };
  }

  if (cmd === "sed" || cmd === "gsed") {
    for (const a of args) {
      if (a.op || a.text === "--") break;
      if (/^-[a-zA-Z]*i/.test(a.text) || /^--in-place(?:=|$)/.test(a.text)) {
        return {
          rule: "inplace-stream-edit",
          detail: "In-place stream editor (sed -i / perl -i / awk -i inplace / ruby -i) rewrites bytes in shell locale",
          targets: extractQuotedOrBarePaths(rawCmd),
        };
      }
    }
  }

  if (cmd === "perl" || cmd === "ruby") {
    for (const a of args) {
      if (a.op || a.text === "--") break;
      if (/^-[a-zA-Z]*i/.test(a.text)) {
        return {
          rule: "inplace-stream-edit",
          detail: "In-place stream editor (sed -i / perl -i / awk -i inplace / ruby -i) rewrites bytes in shell locale",
          targets: extractQuotedOrBarePaths(rawCmd),
        };
      }
    }
  }

  if (cmd === "awk" || cmd === "gawk") {
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.op || a.text === "--") break;
      if (a.text === "-iinplace" || (a.text === "-i" && args[j + 1]?.text === "inplace")) {
        return {
          rule: "inplace-stream-edit",
          detail: "In-place stream editor (sed -i / perl -i / awk -i inplace / ruby -i) rewrites bytes in shell locale",
          targets: extractQuotedOrBarePaths(rawCmd),
        };
      }
    }
  }

  if (PYTHON_CMDS.has(cmd)) {
    let inlineCode = "";
    let hasInline = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.op === "<<" || a.op === "<<-") {
        hasInline = true;
        inlineCode += "\n" + heredocBody;
        continue;
      }
      if (!a.op && a.text === "-c" && j + 1 < args.length) {
        hasInline = true;
        inlineCode += "\n" + args[++j].text;
      } else if (!a.op && a.text.startsWith("-c") && a.text.length > 2) {
        hasInline = true;
        inlineCode += "\n" + a.text.slice(2);
      }
    }
    if (hasInline && RE_PYTHON_WRITE_OR_TRANSCODE.test(inlineCode)) {
      return {
        rule: "python-inline-write",
        detail: "Inline Python file write or encoding conversion (-c open/write/codecs/chardet) bypasses enpin gates",
        targets: extractQuotedOrBarePaths(inlineCode),
      };
    }
  }

  if (NODE_CMDS.has(cmd)) {
    let inlineCode = "";
    let hasInline = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.op === "<<" || a.op === "<<-") {
        hasInline = true;
        inlineCode += "\n" + heredocBody;
        continue;
      }
      if (!a.op && (a.text === "-e" || a.text === "--eval" || a.text === "-p" || a.text === "--print") && j + 1 < args.length) {
        hasInline = true;
        inlineCode += "\n" + args[++j].text;
      } else if (!a.op && /^(?:-e|-p|--eval=|--print=)/.test(a.text) && a.text.length > 2) {
        hasInline = true;
        inlineCode += "\n" + a.text.replace(/^(?:-e|-p|--eval=|--print=)/, "");
      }
    }
    if (hasInline && RE_NODE_WRITE.test(inlineCode)) {
      return {
        rule: "node-inline-write",
        detail: "Inline Node/Bun/Deno file write (-e writeFile*) bypasses enpin gates",
        targets: extractQuotedOrBarePaths(inlineCode),
      };
    }
  }

  if (PS_WRITE_CMDS.has(cmd)) {
    return {
      rule: "powershell-file-write",
      detail: "PowerShell Set-Content/Out-File/Add-Content/[IO.File]::WriteAll* rewrites files without encoding preservation",
      targets: extractQuotedOrBarePaths(rawCmd),
    };
  }

  // Unquoted stdout redirects (`>` / `>>`) & heredocs & `tee`.
  const hasHeredoc = tokens.some((t) => t.op === "<<" || t.op === "<<-");
  const redirectTargets: string[] = [];
  for (let j = 0; j < tokens.length; j++) {
    if ((tokens[j].op === ">" || tokens[j].op === ">>") && j + 1 < tokens.length && !tokens[j + 1].op) {
      redirectTargets.push(tokens[j + 1].text.trim());
    }
  }

  if (hasHeredoc) {
    for (const dest of redirectTargets) {
      if (dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest)) {
        return {
          rule: "shell-redirect-write",
          detail: `Shell heredoc redirection writes "${dest}" directly without encoding/BOM/EOL preservation`,
          targets: [dest],
        };
      }
    }
  }

  if (SIMPLE_DUMP_CMDS.has(cmd)) {
    for (const dest of redirectTargets) {
      if (dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest) && SOURCE_OR_TEXT_EXT.test(dest)) {
        return {
          rule: "shell-redirect-write",
          detail: `Shell redirection/tee writes source/text file "${dest}" directly without encoding/BOM/EOL preservation`,
          targets: [dest],
        };
      }
    }
  }

  if (cmd === "tee") {
    for (const a of args) {
      if (a.op) break;
      if (a.text.startsWith("-")) continue;
      const dest = a.text.trim();
      if (dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest) && SOURCE_OR_TEXT_EXT.test(dest)) {
        return {
          rule: "shell-redirect-write",
          detail: `Shell redirection/tee writes source/text file "${dest}" directly without encoding/BOM/EOL preservation`,
          targets: [dest],
        };
      }
    }
  }

  return null;
}

function detectHazardInternal(command: string, depth: number): HazardMatch | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const { segments, nested } = parseShellSegments(trimmed);
  for (const seg of segments) {
    const hit = inspectSegment(seg, trimmed, depth);
    if (hit) return hit;
  }
  if (depth < 3) {
    for (const sub of nested) {
      const hit = detectHazardInternal(sub, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Detect shell commands that mutate or transcode text files outside enpin's safety gates. */
export function detectShellEncodingHazard(command: string): HazardMatch | null {
  return detectHazardInternal(command, 0);
}

function isLegacyEncodedFile(absPath: string): boolean {
  try {
    if (!existsSync(absPath)) return false;
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 4 * 1024 * 1024) return false;
    const v = classifyFileCached(absPath, null, { exhaustive: false });
    return v.kind === "cjk" || v.kind === "utf16le" || v.kind === "utf16be" || v.kind === "utf8-bom" || v.kind === "unknown";
  } catch {
    return false;
  }
}

/**
 * Evaluate whether a bash/powershell tool call should be blocked, warned, or allowed:
 * - Explicit `.enpin.json` present: honors `shellGuard` (default `"block"`).
 * - Zero-config mode (no `.enpin.json`): blocks automatically whenever any target file or
 *   the working directory's sibling inference detects non-UTF-8 files (GBK/Big5/Shift_JIS/EUC-KR/UTF-16),
 *   while staying transparent in pure UTF-8 workspaces.
 */
export async function evaluateShellGuard(command: string, cwd: string): Promise<ShellGuardVerdict> {
  const found = await findNearestConfig(cwd);
  if (found && found.config.shellGuard === "off") return { action: "allow" };

  const hazard = detectShellEncodingHazard(command);
  if (!hazard) return { action: "allow" };

  let mode: ShellGuardMode | null = null;
  const resolvedTargets = hazard.targets.map((t) => {
    try { return resolveEditPath(t, cwd); } catch { return path.resolve(cwd, t); }
  });
  if (found) {
    mode = found.config.shellGuard ?? "block";
    // In mixed-encoding repos (UTF-8 root + legacy subdir overrides), allow simple shell redirects
    // when every target resolves strictly to plain UTF-8 (no CRLF/force mandate, not a legacy disk file).
    if (mode !== "off" && hazard.rule === "shell-redirect-write" && resolvedTargets.length > 0) {
      const allPlainUtf8 = resolvedTargets.every((abs) => {
        if (isLegacyEncodedFile(abs)) return false;
        const rule = resolveFileRule(abs, found);
        return (
          rule.sourceEncoding.toUpperCase() === "UTF-8" &&
          rule.writeEncoding.toUpperCase() === "UTF-8" &&
          !rule.force &&
          rule.newFileLineEnding !== "CRLF"
        );
      });
      if (allPlainUtf8) return { action: "allow" };
    }
  } else {
    // Zero-config mode: guard activates automatically when any target file or directory sibling is non-UTF-8.
    const hitsLegacyTarget = resolvedTargets.some(isLegacyEncodedFile);
    let legacyDir = hitsLegacyTarget;
    if (!legacyDir) {
      const probePath = resolvedTargets[0] ?? path.join(cwd, "__probe__.c");
      const inferred = await inferAdaptiveRuleAsync(probePath, null);
      legacyDir = inferred.sourceEncoding.toUpperCase() !== "UTF-8";
    }
    mode = legacyDir ? "block" : ("allow" as unknown as ShellGuardMode);
    if (!legacyDir) return { action: "allow" };
  }

  if (mode === "off") return { action: "allow" };

  const reason =
    `[enpin shellGuard: ${hazard.rule}] ${hazard.detail}. ` +
    `Use Pi's read / edit (edits, hashlines, patch, wholeFile) / apply_patch / write tools instead so on-disk encoding (GBK/GB18030/UTF-16/UTF-8), BOM, CRLF/LF, Gate 1/2/3, and /enpin-undo stay intact. ` +
    `If an intentional shell conversion is required, ask the user or set "shellGuard": "off" in .enpin.json.`;

  return { action: mode === "warn" ? "warn" : "block", rule: hazard.rule, reason };
}
