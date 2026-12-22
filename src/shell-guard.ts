// Shell bypass guard (`tool_call` hook for bash/powershell):
// Prevents LLM agents from accidentally corrupting GBK/CJK/UTF-16/CRLF files by sneaking around
// enpin's read/edit/apply_patch/write gates via python -c, iconv, sed -i, Set-Content, or shell redirects.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import * as path from "node:path";
import { findNearestConfig, inferAdaptiveRuleAsync, resolveFileRule, type FoundConfig, type ShellGuardMode } from "./config";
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
  /** Directory that relative targets belong to after folding leading `cd` segments. */
  readonly baseDir?: string;
}

interface ShellToken {
  readonly text: string;
  readonly quoted: boolean;
  readonly op?: ">" | ">>" | "<<" | "<<-";
}

interface ShellSegment {
  readonly tokens: ShellToken[];
  /** Data lines following `<<DELIM` on the same logical line; never parsed as shell. */
  readonly heredocBody: string;
  /** Raw source slice of the segment (heredoc body excluded) used for target extraction. */
  readonly raw: string;
  /** Separator that ended the previous segment; empty for the first segment. */
  readonly prevSep: string;
  /** Separator that ended this segment (empty at end of input); `cd` carries only across `;`, `&&`, `||`, newline. */
  readonly endSep: string;
  /** Commands nested through `$(...)`, backticks, or `<(...)`. */
  readonly nested: string[];
}

interface SegmentBuilder {
  tokens: ShellToken[];
  heredocBody: string;
  raw: string;
  prevSep: string;
  endSep: string;
  nested: string[];
}

const SKIP_REDIRECT_TARGETS = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|con|prn|aux)$/i;
const BUILD_OR_LOG_EXT = /\.(?:log|tmp|temp|out|err|pid|lock|bin|o|obj|exe|dll|so|a|lib|zip|tar|gz|png|jpg|pdf|diff|patch)$/i;
const SOURCE_OR_TEXT_EXT = /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|ino|s|asm|java|jsp|kt|kts|scala|cs|py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|rb|php|swift|dart|lua|sh|bash|zsh|ps1|bat|cmd|sql|xml|html|htm|css|scss|less|md|txt|json|jsonc|yaml|yml|toml|ini|cfg|conf|properties|cmake|mk|vue|svelte|proto|graphql)$/i;

const TRANSCODE_CMDS = new Set(["iconv", "dos2unix", "unix2dos", "nkf", "uconv", "recode", "enca", "convmv"]);
/** Stdout-only consumers: piping `iconv` into one of these cannot land bytes in a file. */
const READONLY_PIPE_CONSUMERS = new Set([
  "cat", "grep", "egrep", "fgrep", "rg", "ag", "head", "tail", "less", "more", "most", "wc", "uniq", "cut", "tr", "rev", "tac", "nl",
  "column", "col", "expand", "unexpand", "fold", "fmt", "diff", "colordiff", "md5sum", "sha1sum", "sha256sum", "shasum", "cksum",
  "file", "hexdump", "xxd", "od", "strings", "jq", "yq",
]);
const PREFIX_WRAPPERS = new Set([
  "env", "sudo", "command", "builtin", "time", "nohup", "nice", "exec", "xargs", "parallel", "timeout", "watch", "stdbuf", "strace",
  "doas", "npx", "pnpm", "yarn", "bunx", "npm", "uv", "poetry", "pipenv", "conda",
]);
/** Subcommands skipped before the wrapped command (`uv run python ...`, `pnpm exec tsx ...`). */
const WRAPPER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  uv: ["run", "tool"],
  poetry: ["run"],
  pipenv: ["run"],
  conda: ["run"],
  pnpm: ["exec", "dlx"],
  yarn: ["node", "dlx", "exec"],
  npm: ["exec"],
};
/** Wrapper flags whose next token is a plain value (skipped) or a command string (inspected recursively). */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, { readonly skip: RegExp; readonly nested?: RegExp }>> = {
  sudo: { skip: /^-[ugChpDrtTU]$|^--(?:user|group|chroot|chdir|host|prompt|role|type|timeout|other-user)$/ },
  xargs: { skip: /^-[aEILnPds]$|^--(?:arg-file|eof|max-args|max-lines|max-procs|max-chars|delimiter)$/ },
  env: { skip: /^-[uSC]$|^--(?:unset|chdir)$/, nested: /^-S$|^--split-string$/ },
  nice: { skip: /^-n$|^--adjustment$/ },
  time: { skip: /^-[of]$|^--(?:output|format)$/ },
  exec: { skip: /^-a$|^--argv0$/ },
  parallel: { skip: /^-[jnlINSd]$|^--(?:jobs|max-args|max-lines|replace|results|tmpdir|sshlogin|sshdelay|delay|joblog|header|retries|timeout|workdir|tagstring|nice|memfree|colsep|delimiter)$/ },
  npx: { skip: /^-p$|^--package$/, nested: /^-c$|^--call$/ },
  bunx: { skip: /^-p$|^--package$/ },
  uv: { skip: /^-p$|^--(?:python|directory|project)$/ },
  poetry: { skip: /^-[CP]$|^--(?:directory|project)$/ },
  conda: { skip: /^-[np]$|^--(?:name|prefix)$/ },
  pnpm: { skip: /^-[CD]$|^--(?:dir|directory)$/ },
  yarn: { skip: /^--cwd$/ },
  timeout: { skip: /^-[ks]$|^--(?:signal|kill-after)$/ },
  watch: { skip: /^-n$|^--interval$/ },
  stdbuf: { skip: /^-[ioe]$/ },
  strace: { skip: /^-[oe]$|^--(?:output|expr)$/ },
  doas: { skip: /^-[uC]$/ },
};
const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd"]);
const SIMPLE_DUMP_CMDS = new Set(["cat", "echo", "printf", "type", "get-content", "gc"]);
const PS_WRITE_CMDS = new Set(["set-content", "add-content", "out-file", "export-csv"]);
/** PowerShell `Set-Content`/`Add-Content` aliases; only writers when a file path follows (`sc query` is Service Control). */
const PS_PATH_ALIASES = new Set(["sc", "ac"]);
const PS_NEW_ITEM_CMDS = new Set(["new-item", "ni", "set-item", "si"]);
const PS_START_PROCESS_CMDS = new Set(["start-process", "saps", "start"]);
/** Leading shell keywords that never name a command, so the real head follows them (`then sed -i ...`). */
const CONTROL_KEYWORDS = new Set([
  "then", "do", "else", "elif", "if", "while", "until", "fi", "done", "esac", "{", "}", "!",
  "try", "catch", "finally", "foreach", "switch", "begin", "process", "end", "filter",
]);
const DIRECTORY_CHANGE_CMDS = new Set(["cd", "chdir", "set-location", "sl", "pushd", "popd", "pop-location"]);
/** Nesting limit for recursively inspected payloads (`bash -c`, `eval`, `$(...)`, wrapper command strings). */
const MAX_NESTED_DEPTH = 5;
/** Separators after which a preceding `cd` still affects later segments (`|` and `&` run it in a subshell). */
const CWD_CARRYING_SEPARATORS = new Set([";", "&&", "||", "\n"]);

// Quoted Python file-mode literals that create, truncate, or append (`'w'`, `'wt'`, `'ab+'`, `'rb+'`);
// plain `'r'`/`'rb'` stay read-only. Builtin `open()` takes the mode as a later argument, `Path.open()` first.
const WRITE_MODE_LITERAL = "['\"](?:[wxa][bt+]*|r[bt]*\\+[bt]*)['\"]";
const RE_PYTHON_OPEN_WRITE = new RegExp(
  `\\bopen\\s*\\([^)]*(?:,\\s*|mode\\s*=\\s*)${WRITE_MODE_LITERAL}|\\.open\\s*\\(\\s*(?:mode\\s*=\\s*)?${WRITE_MODE_LITERAL}`,
  "i",
);
const RE_PYTHON_WRITE_OR_TRANSCODE = new RegExp(
  RE_PYTHON_OPEN_WRITE.source +
    `|\\bcodecs\\.open\\s*\\([^)]*(?:,\\s*|mode\\s*=\\s*)${WRITE_MODE_LITERAL}` +
    "|\\bwrite_text\\s*\\(|\\bwrite_bytes\\s*\\(|\\bfileinput\\.input\\s*\\([^)]*inplace\\s*=\\s*True" +
    "|\\bchardet\\b|\\bcharset_normalizer\\b|\\biconv\\b|\\.write\\s*\\(",
  "i",
);
// `Bun.file(...).write()`/`.writer()` write; `Bun.file('x.c').text()` only reads.
const RE_NODE_WRITE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|writeSync|Bun\.write|Deno\.writeTextFile|Deno\.writeTextFileSync|Deno\.create(?:Sync)?)\s*\(|\bBun\.file\s*\([^)]*\)\.(?:write|writer)\s*\(/;
const RE_NODE_OPEN_WRITE =
  /\bfs(?:\/promises)?['"]?\)?(?:\.promises)?\.open(?:Sync)?\s*\([^)]*['"](?:[wax][+x]?|r\+)['"]|\b(?:openSync|fsPromises\.open)\s*\([^)]*['"](?:[wax][+x]?|r\+)['"]/
const RE_RUBY_WRITE = /\bFile\.(?:write|binwrite)\s*\(|\bIO\.(?:write|binwrite|syswrite)\s*\(|\bFile\.open\s*\([^)]*['"][wax]['"]/;
const RE_DOTNET_WRITE =
  /\[(?:System\.)?IO\.File\]::(?:(?:Write|Append)All(?:Text|Lines|Bytes)|CreateText|AppendText|Create|OpenWrite)\b|\[?(?:System\.)?IO\.StreamWriter\b/i;

function normalizeCmdName(raw: string): string {
  const base = path.posix.basename(raw.replace(/\\/g, "/")).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** `python`, `python3`, `python3.12`, `pypy3`, `pypy3.10`, `py`. */
function isPythonInterpreter(cmd: string): boolean {
  return /^(?:python[\d.]*|pypy[\d.]*|py)$/.test(cmd);
}

/** `node`, `node22`, `bun`, `deno`, `tsx`, `ts-node` (optionally versioned). */
function isNodeRuntime(cmd: string): boolean {
  return /^(?:node|bun|deno|tsx|ts-node)[\d.]*$/.test(cmd);
}

/**
 * Quote- and heredoc-aware linear shell segmenter.
 * Splits only on unquoted command separators (`;`, `|`, `||`, `&&`, `&`, `\n`, `(`, `)`) so keywords inside
 * commit messages or search arguments (e.g. `git commit -m "fix iconv"`) never trigger false positives.
 * Each segment records the separator that preceded it; heredoc bodies are consumed only after the
 * logical line ends so `cat <<EOF | tee f.c` keeps `tee f.c` as a command.
 */
function parseShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  const len = command.length;
  let i = 0;
  let prevSep = "";
  // Heredoc bodies start after the newline ending the logical line, so every `<<DELIM` on a
  // `|`/`;`/`&&`-joined line stays pending until that line ends; bodies are read in declaration order.
  const pendingHeredocs: { delim: string; stripTabs: boolean; seg: SegmentBuilder }[] = [];

  while (i < len) {
    const start = i;
    const seg: SegmentBuilder = { tokens: [], heredocBody: "", raw: "", prevSep, endSep: "", nested: [] };
    const tokens = seg.tokens;
    let sep = "";

    // Parse one segment until an unquoted command separator or newline.
    while (i < len) {
      const loopStart = i;
      const c = command[i];
      if (c === " " || c === "\t" || c === "\r") {
        i++;
        continue;
      }
      if (c === "\n") {
        i++;
        sep = "\n";
        break;
      }
      if (c === ";") {
        i++;
        sep = ";";
        break;
      }
      // PowerShell block comment `<# ... #>`; an unterminated comment runs to the end of input.
      if (c === "<" && command[i + 1] === "#") {
        const end = command.indexOf("#>", i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      // `&>`/`&>>` redirect both streams to a file, so `&` is only a separator when not followed by `>`;
      // bash `|&` pipes both streams and counts as a plain pipe so the next stage is still a pipe consumer.
      if ((c === "|" || c === "&") && !(c === "&" && command[i + 1] === ">")) {
        const pipeBoth = c === "|" && command[i + 1] === "&";
        const doubled = !pipeBoth && command[i + 1] === c;
        i += pipeBoth || doubled ? 2 : 1;
        sep = pipeBoth ? "|" : doubled ? c + c : c;
        break;
      }
      if (c === "(" || c === ")") {
        i++;
        sep = c;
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
          seg.nested.push(inner.body);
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
          pendingHeredocs.push({ delim, stripTabs, seg });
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
      // Output redirection (`>`, `>>`, `>|`, `>>|`, `1>`, `&>`, `&>>`): stdout forms become redirect
      // operators; stderr-only forms (`2>`) stay plain tokens so their target is not misread as an argument.
      if (c === ">" || ((c === "1" || c === "2" || c === "&") && command[i + 1] === ">")) {
        const fd = c === ">" ? "1" : c;
        let p = c === ">" ? i : i + 1;
        const isAppend = command[p + 1] === ">";
        p += isAppend ? 2 : 1;
        const clobber = command[p] === "|";
        if (clobber) p++;
        if (command[p] === "&") {
          // Descriptor duplication (`2>&1`, `>&2`, `>&-`) only when immediately followed by `[0-9-]+`
          // and a word/operator boundary; bash `>& word` redirects stdout+stderr to file `word`.
          let q = p + 1;
          while (q < len && /[0-9-]/.test(command[q])) q++;
          const isDup = q > p + 1 && (q >= len || /[\s;|&<>()\r\n]/.test(command[q]));
          if (isDup) {
            i = q;
            continue;
          }
          p++;
          if (fd === "1") {
            tokens.push({ text: isAppend ? ">>" : ">", quoted: false, op: isAppend ? ">>" : ">" });
          } else {
            tokens.push({ text: `${fd}${isAppend ? ">>" : ">"}&`, quoted: false });
          }
          i = p;
          continue;
        }
        if (fd === "1" || fd === "&") {
          tokens.push({ text: isAppend ? ">>" : ">", quoted: false, op: isAppend ? ">>" : ">" });
        } else {
          tokens.push({ text: `${fd}${isAppend ? ">>" : ">"}${clobber ? "|" : ""}`, quoted: false });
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
        // Line continuation `\<newline>` is removed entirely instead of becoming a whitespace-only token.
        if (ch === "\\" && (command[i + 1] === "\n" || (command[i + 1] === "\r" && command[i + 2] === "\n"))) {
          i += command[i + 1] === "\r" ? 3 : 2;
          continue;
        }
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
                seg.nested.push(inner.body);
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
          seg.nested.push(command.slice(start, i));
          buf += command.slice(start - 1, Math.min(i + 1, len));
          if (i < len) i++;
          continue;
        }
        if (ch === "$" && command[i + 1] === "(") {
          const inner = readBalancedSubshell(command, i + 2);
          if (inner) {
            seg.nested.push(inner.body);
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

    const rawEnd = i;
    // End of the logical line: consume the pending heredoc bodies, attaching each to its declaring segment.
    if (sep === "\n" || sep === "") {
      for (const hd of pendingHeredocs) {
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
        if (bodyLines.length) hd.seg.heredocBody += (hd.seg.heredocBody ? "\n" : "") + bodyLines.join("\n");
      }
      pendingHeredocs.length = 0;
    }

    seg.raw = command.slice(start, rawEnd);
    // Empty segments are kept so `(`/`)` and `;` bookkeeping stays balanced in the caller.
    seg.endSep = sep;
    segments.push(seg);
    prevSep = sep;
  }

  return segments;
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

/**
 * Advance past leading env assignments (`FOO=1`), shell keywords (`then`, `{`, `!`), and prefix
 * wrappers (`env`, `sudo`, `xargs`, `parallel`, ...) to the real command head.
 */
function unwrapCommandHead(tokens: readonly ShellToken[], nestedSink?: (payload: string) => void): { cmdIdx: number; cmd: string } | null {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    // Whitespace-only tokens (e.g. a stray line continuation) never name a command.
    if (!t.op && !t.text.trim()) {
      idx++;
      continue;
    }
    if (t.op) return null;
    if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
      idx++;
      continue;
    }
    if (!t.quoted && CONTROL_KEYWORDS.has(t.text.toLowerCase())) {
      idx++;
      continue;
    }
    if (!t.quoted && t.text.toLowerCase() === "function") {
      idx += 2;
      continue;
    }
    const name = normalizeCmdName(t.text);
    if (!PREFIX_WRAPPERS.has(name)) return { cmdIdx: idx, cmd: name };
    idx++;
    const subcommands = WRAPPER_SUBCOMMANDS[name];
    // GNU parallel runs everything before `:::`/`::::` as the command, so unknown option values
    // (`--joblog l.txt`) must not hide a quoted command string; the first unquoted positional is the head.
    let parallelHeadIdx: number | null = null;
    let parallelHeadIsValue = false;
    while (idx < tokens.length && !tokens[idx].op) {
      const next = tokens[idx];
      const flag = next.text;
      if (!flag.trim()) {
        idx++;
        continue;
      }
      // Quoted command strings (`parallel "sed -i s/a/b/"`) are inspected as nested payloads.
      if (name === "parallel" && next.quoted && (parallelHeadIdx === null || parallelHeadIsValue)) {
        nestedSink?.(flag);
        idx++;
        continue;
      }
      if (!flag.startsWith("-")) {
        const isEnv = !next.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(flag);
        const isSubcommand = !next.quoted && !!subcommands?.includes(flag.toLowerCase());
        if (name === "parallel" && !next.quoted && !isEnv && !isSubcommand && flag !== ":::" && flag !== "::::") {
          if (parallelHeadIdx === null) {
            parallelHeadIdx = idx;
            parallelHeadIsValue = /\.[A-Za-z0-9]{1,8}$/.test(flag) || /^[./~]/.test(flag);
          }
          idx++;
          continue;
        }
        if (!isEnv && !isSubcommand) break;
        idx++;
        continue;
      }
      idx++;
      const valueFlags = WRAPPER_VALUE_FLAGS[name];
      if (!valueFlags) continue;
      // `--split-string="sed -i ..."` carries its value inline.
      const eq = flag.indexOf("=");
      if (eq !== -1) {
        if (valueFlags.nested && valueFlags.nested.test(flag.slice(0, eq))) nestedSink?.(flag.slice(eq + 1));
        continue;
      }
      const isNested = !!valueFlags.nested?.test(flag);
      if ((isNested || valueFlags.skip.test(flag)) && idx < tokens.length && !tokens[idx].op) {
        if (isNested) nestedSink?.(tokens[idx].text);
        idx++;
      }
    }
    if (name === "parallel" && parallelHeadIdx !== null) {
      // Re-examine the command from its first positional token so nested wrappers (`parallel sudo sed`) unwrap too.
      idx = parallelHeadIdx;
      continue;
    }
    // `timeout DURATION cmd ...`: the first positional token after its flags is the duration, not the command.
    if (name === "timeout" && idx < tokens.length && !tokens[idx].op && !tokens[idx].quoted) idx++;
  }
  return null;
}

function headCommand(tokens: readonly ShellToken[]): string | null {
  return unwrapCommandHead(tokens)?.cmd ?? null;
}

/**
 * Bundled short-switch scan for sed/perl/ruby: `i` is in-place editing, while letters in `consuming`
 * (`-e`, `-M`, `-r`, `-f`, ...) take the rest of the token as their argument, so `-MFile::Copy`
 * or `-rminitest/autorun` never register as in-place. Returns `takesNext` only when the first
 * consuming letter ends the token and belongs to `separateValue`, preventing inline values like
 * `-MEncode` or `-rdate` from skipping the following `-i` flag.
 */
function scanInPlaceSwitch(arg: string, consuming: string, separateValue: string): { inPlace: boolean; takesNext: boolean } {
  if (!arg.startsWith("-") || arg === "--") return { inPlace: false, takesNext: false };
  if (arg.startsWith("--")) return { inPlace: /^--in-place(?:=|$)/.test(arg), takesNext: false };
  for (let k = 1; k < arg.length; k++) {
    const ch = arg[k];
    if (ch === "i") return { inPlace: true, takesNext: false };
    if (consuming.includes(ch)) {
      return { inPlace: false, takesNext: k === arg.length - 1 && separateValue.includes(ch) };
    }
  }
  return { inPlace: false, takesNext: false };
}

/**
 * Scan interpreter/sed arguments up to the script name. A short switch whose consuming letter ends the
 * token and belongs to `separateValue` (`-sf x.sed`, `-ne 's/a/b/'`, `-M File::Copy`) and the long
 * options in `longValueFlags` (`--expression`) take the next token as their value, so that value is
 * never mistaken for the script name.
 */
function hasInPlaceFlag(args: readonly ShellToken[], consuming: string, separateValue: string, longValueFlags?: RegExp): boolean {
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a.op || a.text === "--") break;
    if (!a.text.trim()) continue;
    if (!a.text.startsWith("-")) break;
    const sw = scanInPlaceSwitch(a.text, consuming, separateValue);
    if (sw.inPlace) return true;
    if (sw.takesNext || longValueFlags?.test(a.text)) j++;
  }
  return false;
}

/** PowerShell accepts unambiguous parameter prefixes (`-Val` for `-Value`); `minChars` avoids bare `-v`. */
function isPsParamPrefix(arg: string, name: string, minChars: number): boolean {
  if (!arg.startsWith("-")) return false;
  const prefix = arg.slice(1).toLowerCase();
  return prefix.length >= minChars && name.startsWith(prefix);
}

/** Decoded `-EncodedCommand` payload (base64 UTF-16LE). */
function decodeEncodedCommand(payload: string): string {
  try {
    return Buffer.from(payload, "base64").toString("utf16le");
  } catch {
    return "";
  }
}

function inplaceHazard(raw: string, detail: string): HazardMatch {
  return { rule: "inplace-stream-edit", detail, targets: extractQuotedOrBarePaths(raw) };
}

function redirectHazard(dest: string, detail: string): HazardMatch {
  return { rule: "shell-redirect-write", detail, targets: [dest] };
}

function isWritableRedirectTarget(dest: string): boolean {
  return !!dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest);
}

/** First stdout redirect (`>`/`>>`) target that is neither a sink nor a build/log artifact, if any. */
function firstWritableRedirectTarget(tokens: readonly ShellToken[]): string | null {
  for (let j = 0; j < tokens.length; j++) {
    if ((tokens[j].op === ">" || tokens[j].op === ">>") && j + 1 < tokens.length && !tokens[j + 1].op) {
      const dest = tokens[j + 1].text.trim();
      return isWritableRedirectTarget(dest) ? dest : null;
    }
  }
  return null;
}

/**
 * `iconv` without `-o`/`--output`, without a file redirect, and either listing encodings (`-l`)
 * or piping into a stdout-only consumer never writes a file.
 */
function isReadOnlyTranscode(cmd: string, args: readonly ShellToken[], tokens: readonly ShellToken[], pipeConsumer: string | null): boolean {
  if (cmd !== "iconv") return false;
  // `-l` lists encodings and never converts a file.
  if (args.some((a) => !a.op && (a.text === "-l" || a.text === "--list"))) return true;
  if (args.some((a) => !a.op && /^--?(?:o|output)(?:=|$)/.test(a.text))) return false;
  if (tokens.some((t) => t.op === ">" || t.op === ">>")) return false;
  return !!pipeConsumer && READONLY_PIPE_CONSUMERS.has(pipeConsumer);
}

/** Remove stdout/stderr and in-memory (`BytesIO`/`StringIO`) writes before looking for file writes in inline Python. */
function stripInMemoryWrites(code: string): string {
  let out = code
    .replace(/\b(?:sys\.)?(?:stdout|stderr)(?:\.\w+)*\.write\s*\(/g, "(")
    .replace(/\b(?:BytesIO|StringIO)\s*\([^)]*\)\.write\s*\(/g, "(");
  for (const m of code.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(?:io\.)?(?:BytesIO|StringIO)\s*\(/g)) {
    out = out.replace(new RegExp(`\\b${m[1]}(?:\\.\\w+)*\\.write\\s*\\(`, "g"), "(");
  }
  return out;
}

/** `find ... -exec|-execdir|-ok|-okdir cmd ... \;` runs `cmd` per match, so that sub-command is inspected on its own. */
function inspectFindExec(args: readonly ShellToken[], depth: number, cwd: string | null): HazardMatch | null {
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a.op || a.quoted || !/^-(?:exec|execdir|ok|okdir)$/i.test(a.text)) continue;
    let end = j + 1;
    while (end < args.length && !args[end].op && args[end].text !== ";" && args[end].text !== "+") end++;
    if (end > j + 1) {
      const sub = args.slice(j + 1, end);
      const raw = sub.map((t) => t.text).join(" ");
      const hit = inspectSegment({ tokens: sub, heredocBody: "", raw, prevSep: "", endSep: "", nested: [] }, raw, depth, cwd, null);
      if (hit) return hit;
    }
    j = end;
  }
  return null;
}

/**
 * A later pipeline stage that redirects to a file writes the output of its producers: heredocs and
 * dump commands (`cat <<EOF | sed 's/a/b/' > g.c`) count as text writes, upstream transcoders as conversions.
 */
function inspectPipelineRedirect(segments: readonly ShellSegment[], index: number): HazardMatch | null {
  const dest = firstWritableRedirectTarget(segments[index].tokens);
  if (!dest) return null;
  let start = index;
  while (start > 0 && segments[start].prevSep === "|") start--;
  let transcode = false;
  for (let p = start; p < index; p++) {
    const seg = segments[p];
    const head = unwrapCommandHead(seg.tokens);
    const name = head?.cmd ?? "";
    if (seg.tokens.some((t) => t.op === "<<" || t.op === "<<-") || SIMPLE_DUMP_CMDS.has(name)) {
      return redirectHazard(dest, `Shell pipeline writes source/text file "${dest}" directly without encoding/BOM/EOL preservation`);
    }
    if (TRANSCODE_CMDS.has(name) && head && !isReadOnlyTranscode(name, seg.tokens.slice(head.cmdIdx + 1), seg.tokens, null)) {
      transcode = true;
    }
  }
  return transcode
    ? { rule: "transcode-cli", detail: "Piped encoding/EOL conversion CLI (iconv/dos2unix/unix2dos/nkf/uconv/recode) output lands in a file", targets: [dest] }
    : null;
}

/**
 * Working-directory change a segment performs (`cd`, `pushd`, `popd`, PowerShell `Set-Location`).
 * `dir` is `~` for a bare `cd`, `-` for `cd -`, and null when the argument cannot be resolved statically.
 */
function directoryChange(seg: ShellSegment): { kind: "cd" | "pushd" | "popd"; dir: string | null } | null {
  const head = unwrapCommandHead(seg.tokens);
  if (!head || !DIRECTORY_CHANGE_CMDS.has(head.cmd)) return null;
  const args = seg.tokens.slice(head.cmdIdx + 1);
  const positional: ShellToken[] = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a.op) break;
    if (!a.text.trim()) continue;
    if (!a.quoted && (a.text === "-path" || a.text === "-literalpath") && j + 1 < args.length) {
      positional.push(args[++j]);
      continue;
    }
    // Options are skipped except `-` (previous directory); `cd /d D:\x` takes the token after the cmd.exe drive switch as the target.
    if (!a.quoted && /^[-/]/.test(a.text)) {
      if (a.text === "/d" && j + 1 < args.length) {
        positional.push(args[++j]);
        continue;
      }
      if (a.text !== "-") continue;
    }
    positional.push(a);
  }
  if (head.cmd === "popd" || head.cmd === "pop-location") return { kind: "popd", dir: null };
  if (positional.length === 0) return head.cmd === "pushd" ? null : { kind: "cd", dir: "~" };
  return { kind: head.cmd === "pushd" ? "pushd" : "cd", dir: positional[0].text };
}

/** Static `cd` target resolution; shell expansions (`$x`, globs) yield null because the directory is unknowable. */
function resolveDirectory(dir: string, cwd: string | null): string | null {
  if (!cwd || /[$`*?{]/.test(dir)) return null;
  try {
    return resolveEditPath(dir, cwd);
  } catch {
    return null;
  }
}

/** Tag a hit with the directory it was found in; a nested hit keeps the directory already folded for it. */
function attachBaseDir(hit: HazardMatch, cwd: string | null): HazardMatch {
  return cwd && !hit.baseDir ? { ...hit, baseDir: cwd } : hit;
}

/** Command strings handed to wrappers (`env -S "sed -i ..."`, `parallel "sed -i ..."`, `npx -c "..."`). */
function firstNestedPayloadHazard(payloads: readonly string[], depth: number, cwd: string | null): HazardMatch | null {
  if (depth >= MAX_NESTED_DEPTH) return null;
  for (const payload of payloads) {
    const inner = detectHazardInternal(payload, depth + 1, cwd);
    if (inner) return inner;
  }
  return null;
}

function inspectSegment(seg: ShellSegment, fullRaw: string, depth: number, cwd: string | null, pipeConsumer: string | null): HazardMatch | null {
  const { tokens, heredocBody, raw } = seg;
  const psWriteHazard: HazardMatch = {
    rule: "powershell-file-write",
    detail: "PowerShell Set-Content/Add-Content/Out-File/Tee-Object/New-Item -Value/sc/ac/[IO.File]::Write*|Append*|CreateText/[IO.StreamWriter] rewrites files without encoding preservation",
    targets: extractQuotedOrBarePaths(raw),
  };

  // Unquoted PowerShell .NET static write API (`[System.IO.File]::WriteAllText(...)`) anywhere in command position.
  for (const t of tokens) {
    if (!t.quoted && !t.op && RE_DOTNET_WRITE.test(t.text)) {
      return { ...psWriteHazard, targets: extractQuotedOrBarePaths(fullRaw) };
    }
  }

  const nestedPayloads: string[] = [];
  const head = unwrapCommandHead(tokens, (payload) => nestedPayloads.push(payload));
  if (!head) return firstNestedPayloadHazard(nestedPayloads, depth, cwd);
  const { cmdIdx, cmd } = head;
  const args = tokens.slice(cmdIdx + 1);

  const findHit = cmd === "find" ? inspectFindExec(args, depth, cwd) : null;
  if (findHit) return findHit;

  // Recursively inspect nested shell payloads (`bash -c "..."`, `sh -c '...'`, `pwsh -Command "..."`,
  // `cmd /c ...`, `eval "..."`, `pwsh -EncodedCommand <b64>`, and scripts fed through heredocs).
  if (depth < MAX_NESTED_DEPTH && (SHELL_WRAPPERS.has(cmd) || cmd === "eval")) {
    if (cmd === "eval") {
      const inner = detectHazardInternal(args.filter((a) => !a.op).map((a) => a.text).join(" "), depth + 1, cwd);
      if (inner) return inner;
    } else {
      if (heredocBody) {
        const inner = detectHazardInternal(heredocBody, depth + 1, cwd);
        if (inner) return inner;
      }
      const isPs = cmd === "pwsh" || cmd === "powershell";
      for (let j = 0; j < args.length; j++) {
        const a = args[j].text.toLowerCase();
        let payload: string | null = null;
        if (cmd === "cmd") {
          if (a === "/c" || a === "/k") payload = args.slice(j + 1).map((t) => t.text).join(" ");
        } else if (isPs) {
          // `-Command` consumes every remaining argument as one script; `-EncodedCommand` is base64 UTF-16LE.
          if (a === "-command" || a === "-c" || a === "-cwa" || a === "-commandwithargs") {
            payload = args.slice(j + 1).filter((t) => !t.op).map((t) => t.text).join(" ");
          } else if (a === "-encodedcommand" || a === "-enc" || a === "-ec" || a === "-e") {
            payload = decodeEncodedCommand(args[j + 1]?.text ?? "");
          }
        } else if (a === "-c" || a === "-lc" || a === "-ic") {
          payload = args[j + 1]?.text ?? null;
        }
        if (payload !== null && j + 1 < args.length) {
          const inner = detectHazardInternal(payload, depth + 1, cwd);
          if (inner) return inner;
          break;
        }
      }
    }
  }

  if (TRANSCODE_CMDS.has(cmd) && !isReadOnlyTranscode(cmd, args, tokens, pipeConsumer)) {
    return {
      rule: "transcode-cli",
      detail: "Direct encoding/EOL conversion CLI (iconv/dos2unix/unix2dos/nkf/uconv/recode)",
      targets: extractQuotedOrBarePaths(raw),
    };
  }

  const inplaceDetail = "In-place stream editor (sed -i / perl -i / awk -i inplace / ruby -i / clang-format -i) rewrites bytes in shell locale";
  if (cmd === "sed" || cmd === "gsed") {
    if (hasInPlaceFlag(args, "efl", "efl", /^--(?:expression|file|line-length)$/)) return inplaceHazard(raw, inplaceDetail);
  }

  if (cmd === "perl" || cmd === "ruby") {
    if (hasInPlaceFlag(args, cmd === "perl" ? "eEMIdxCDF" : "reEIKFxXC", cmd === "perl" ? "eEMI" : "reEIKFC")) return inplaceHazard(raw, inplaceDetail);
  }

  if (cmd === "awk" || cmd === "gawk") {
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.op || a.text === "--") break;
      if (a.text === "-iinplace" || a.text === "-i=inplace" || a.text === "--inplace" || (a.text === "-i" && args[j + 1]?.text === "inplace")) {
        return inplaceHazard(raw, inplaceDetail);
      }
    }
  }

  if (/^clang-format(?:-[\d.]+)?$/.test(cmd) && args.some((a) => !a.op && (a.text === "-i" || a.text === "--in-place"))) {
    return inplaceHazard(raw, inplaceDetail);
  }

  if (isPythonInterpreter(cmd)) {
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
    if (hasInline && RE_PYTHON_WRITE_OR_TRANSCODE.test(stripInMemoryWrites(inlineCode))) {
      return {
        rule: "python-inline-write",
        detail: "Inline Python file write or encoding conversion (-c open/write/codecs/chardet/fileinput) bypasses enpin gates",
        targets: extractQuotedOrBarePaths(inlineCode),
      };
    }
  }

  if (isNodeRuntime(cmd)) {
    let inlineCode = "";
    let hasInline = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.op === "<<" || a.op === "<<-") {
        hasInline = true;
        inlineCode += "\n" + heredocBody;
        continue;
      }
      // `deno eval "code"` takes the script as a subcommand argument rather than a flag.
      if (cmd.startsWith("deno") && !a.op && a.text === "eval" && j + 1 < args.length) {
        hasInline = true;
        inlineCode += "\n" + args[++j].text;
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
    if (hasInline && (RE_NODE_WRITE.test(inlineCode) || RE_NODE_OPEN_WRITE.test(inlineCode))) {
      return {
        rule: "node-inline-write",
        detail: "Inline Node/Bun/Deno file write (-e writeFile*/Bun.file/Deno.writeTextFile/fs.open 'w') bypasses enpin gates",
        targets: extractQuotedOrBarePaths(inlineCode),
      };
    }
  }

  if (cmd === "ruby") {
    let inlineCode = "";
    let hasInline = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (!a.op && (a.text === "-e" || a.text === "--eval") && j + 1 < args.length) {
        hasInline = true;
        inlineCode += "\n" + args[++j].text;
      } else if (!a.op && /^--eval=/.test(a.text)) {
        hasInline = true;
        inlineCode += "\n" + a.text.slice("--eval=".length);
      }
    }
    if (hasInline && RE_RUBY_WRITE.test(inlineCode)) {
      return {
        rule: "ruby-inline-write",
        detail: "Inline Ruby file write (-e File.write/IO.write) bypasses enpin gates",
        targets: extractQuotedOrBarePaths(inlineCode),
      };
    }
  }

  if (PS_WRITE_CMDS.has(cmd)) return psWriteHazard;
  if (PS_NEW_ITEM_CMDS.has(cmd) && args.some((a) => !a.quoted && isPsParamPrefix(a.text, "value", 2))) return psWriteHazard;
  if (PS_START_PROCESS_CMDS.has(cmd)) {
    if (args.some((a) => !a.quoted && (isPsParamPrefix(a.text, "redirectstandardoutput", 9) || isPsParamPrefix(a.text, "redirectstandarderror", 9)))) {
      return psWriteHazard;
    }
  }
  if (PS_PATH_ALIASES.has(cmd)) {
    const first = args.find((a) => !a.op && !!a.text.trim() && !a.text.startsWith("-"));
    if (first && SOURCE_OR_TEXT_EXT.test(first.text)) return psWriteHazard;
  }

  // Unquoted stdout redirects (`>` / `>>`) & heredocs & `tee`.
  const hasHeredoc = tokens.some((t) => t.op === "<<" || t.op === "<<-");
  const redirectTargets: string[] = [];
  for (let j = 0; j < tokens.length; j++) {
    if ((tokens[j].op === ">" || tokens[j].op === ">>") && j + 1 < tokens.length && !tokens[j + 1].op) {
      redirectTargets.push(tokens[j + 1].text.trim());
    }
  }

  const redirectDetail = (dest: string) => `Shell redirection/tee writes source/text file "${dest}" directly without encoding/BOM/EOL preservation`;
  if (hasHeredoc) {
    for (const dest of redirectTargets) {
      if (isWritableRedirectTarget(dest)) {
        return redirectHazard(dest, `Shell heredoc redirection writes "${dest}" directly without encoding/BOM/EOL preservation`);
      }
    }
  }

  if (SIMPLE_DUMP_CMDS.has(cmd)) {
    for (const dest of redirectTargets) {
      if (isWritableRedirectTarget(dest) && SOURCE_OR_TEXT_EXT.test(dest)) return redirectHazard(dest, redirectDetail(dest));
    }
  }

  if (cmd === "tee" || cmd === "tee-object" || cmd === "sponge") {
    for (const a of args) {
      if (a.op) break;
      if (a.text.startsWith("-")) continue;
      const dest = a.text.trim();
      if (isWritableRedirectTarget(dest) && SOURCE_OR_TEXT_EXT.test(dest)) return redirectHazard(dest, redirectDetail(dest));
    }
  }

  if (cmd === "dd") {
    for (const a of args) {
      if (a.op) break;
      if (!a.text.startsWith("of=")) continue;
      const dest = a.text.slice(3).trim();
      if (isWritableRedirectTarget(dest) && SOURCE_OR_TEXT_EXT.test(dest)) return redirectHazard(dest, redirectDetail(dest));
    }
  }

  // Command strings handed to wrappers (`env -S "sed -i ..."`, `parallel "sed -i ..."`, `npx -c "..."`).
  return firstNestedPayloadHazard(nestedPayloads, depth, cwd);
}

function detectHazardInternal(command: string, depth: number, baseCwd: string | null): HazardMatch | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const segments = parseShellSegments(trimmed);
  // Effective working directory: folded across `cd`/`pushd`/`popd` segments (and restored on `)`)
  // so `cd legacy && sed -i ... x.c` resolves `x.c` inside `legacy` exactly like `legacy/x.c`.
  let cwd = baseCwd;
  let prevDir: string | null = null;
  const dirStack: string[] = [];
  const subshellDirs: (string | null)[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.prevSep === "(") subshellDirs.push(cwd);
    else if (seg.prevSep === ")") cwd = subshellDirs.pop() ?? cwd;
    if (seg.tokens.length === 0) continue;

    const pipeConsumer = i + 1 < segments.length && segments[i + 1].prevSep === "|" ? headCommand(segments[i + 1].tokens) : null;
    const hit = inspectSegment(seg, trimmed, depth, cwd, pipeConsumer);
    if (hit) return attachBaseDir(hit, cwd);

    if (seg.prevSep === "|") {
      const pipeHit = inspectPipelineRedirect(segments, i);
      if (pipeHit) return attachBaseDir(pipeHit, cwd);
    }

    if (depth < MAX_NESTED_DEPTH) {
      for (const sub of seg.nested) {
        const nestedHit = detectHazardInternal(sub, depth + 1, cwd);
        if (nestedHit) return nestedHit;
      }
    }

    const nextSep = seg.endSep;
    if (!CWD_CARRYING_SEPARATORS.has(nextSep)) continue;
    const change = directoryChange(seg);
    if (!change) continue;
    if (change.kind === "popd") {
      cwd = dirStack.pop() ?? null;
      continue;
    }
    if (change.kind === "pushd" && cwd) dirStack.push(cwd);
    if (change.dir === "-") {
      const target = prevDir;
      prevDir = cwd;
      cwd = target;
      continue;
    }
    if (change.kind === "cd") prevDir = cwd;
    cwd = change.dir === null ? null : resolveDirectory(change.dir, cwd);
  }

  return null;
}

/** Detect shell commands that mutate or transcode text files outside enpin's safety gates; `cwd` seeds `cd` folding. */
export function detectShellEncodingHazard(command: string, cwd: string | null = null): HazardMatch | null {
  return detectHazardInternal(command, 0, cwd);
}

function isLegacyEncodedFile(absPath: string): boolean {
  try {
    const st = statSync(absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size === 0 || st.size > 4 * 1024 * 1024) return false;
    const v = classifyFileCached(absPath, null, { exhaustive: false });
    return v.kind === "cjk" || v.kind === "utf16le" || v.kind === "utf16be" || v.kind === "utf8-bom" || v.kind === "unknown";
  } catch {
    return false;
  }
}

/** Existing file whose leading chunk contains CRLF; a shell redirect cannot preserve its line endings. */
function hasCrlfLineEndings(absPath: string): boolean {
  let fd: number | null = null;
  try {
    const st = statSync(absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size < 2) return false;
    fd = openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(Math.min(st.size, 64 * 1024));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes("\r\n");
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // File descriptor already closed.
      }
    }
  }
}

/** Shell expansions (`$f`, `` `cmd` ``, globs) make a redirect target unknowable, so it cannot be proven plain UTF-8. */
function hasShellExpansion(target: string): boolean {
  return /[$`*?{]/.test(target);
}

/**
 * Explicit-config exemption for simple redirects: every target must be a literal path that is neither a
 * legacy-encoded nor a CRLF file on disk, and whose nearest config mandates plain UTF-8/LF with no force.
 */
async function everyTargetPlainUtf8(resolvedTargets: readonly string[], literals: readonly string[], found: FoundConfig): Promise<boolean> {
  for (let i = 0; i < resolvedTargets.length; i++) {
    const abs = resolvedTargets[i];
    if (literals[i] !== undefined && hasShellExpansion(literals[i])) return false;
    if (isLegacyEncodedFile(abs) || hasCrlfLineEndings(abs)) return false;
    // A nested `.enpin.json` (e.g. `cd sub && echo x > a.c`) is authoritative for its own directory.
    const targetFound = (await findNearestConfig(path.dirname(abs))) ?? found;
    if (targetFound.config.shellGuard === "off") continue;
    const rule = resolveFileRule(abs, targetFound);
    if (
      rule.sourceEncoding.toUpperCase() !== "UTF-8" ||
      rule.writeEncoding.toUpperCase() !== "UTF-8" ||
      rule.force ||
      rule.newFileLineEnding === "CRLF"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate whether a bash/powershell tool call should be blocked, warned, or allowed:
 * - Explicit `.enpin.json` present: honors `shellGuard` (default `"block"`).
 * - Zero-config mode (no `.enpin.json`): blocks automatically whenever any target file or
 *   the working directory's sibling inference detects non-UTF-8 files (GBK/Big5/Shift_JIS/EUC-KR/UTF-16),
 *   while staying transparent in pure UTF-8 workspaces.
 */
export async function evaluateShellGuard(command: string, cwd: string): Promise<ShellGuardVerdict> {
  // Fast path: safe commands short-circuit in memory without walking the filesystem for `.enpin.json`.
  const hazard = detectShellEncodingHazard(command, cwd);
  if (!hazard) return { action: "allow" };

  const found = await findNearestConfig(cwd);
  if (found && found.config.shellGuard === "off") return { action: "allow" };

  let mode: ShellGuardMode | null = null;
  // Targets of a `cd legacy && ...` command resolve inside the folded directory, not the tool's cwd.
  const baseDir = hazard.baseDir ?? cwd;
  const resolvedTargets = hazard.targets.map((t) => {
    try { return resolveEditPath(t, baseDir); } catch { return path.resolve(baseDir, t); }
  });
  if (found) {
    mode = found.config.shellGuard ?? "block";
    // In mixed-encoding repos (UTF-8 root + legacy subdir overrides), allow simple shell redirects
    // when every target resolves strictly to plain UTF-8 (no CRLF/force mandate, not a legacy disk file).
    if (mode !== "off" && hazard.rule === "shell-redirect-write" && resolvedTargets.length > 0) {
      if (await everyTargetPlainUtf8(resolvedTargets, hazard.targets, found)) return { action: "allow" };
    }
  } else {
    // Zero-config mode: guard activates automatically when any target file or directory sibling is non-UTF-8.
    const legacyDir = resolvedTargets.some(isLegacyEncodedFile) || (await anyInferredLegacyDir(resolvedTargets, baseDir));
    if (!legacyDir) return { action: "allow" };
    mode = "block";
  }

  if (mode === "off") return { action: "allow" };

  const reason =
    `[enpin shellGuard: ${hazard.rule}] ${hazard.detail}. ` +
    `Use Pi's read / edit (edits, hashlines, patch, wholeFile) / apply_patch / write tools instead so on-disk encoding (GBK/GB18030/UTF-16/UTF-8), BOM, CRLF/LF, Gate 1/2/3, and /enpin-undo stay intact. ` +
    `If an intentional shell conversion is required, ask the user or set "shellGuard": "off" in .enpin.json.`;

  return { action: mode === "warn" ? "warn" : "block", rule: hazard.rule, reason };
}

/** Sibling inference for every target directory (not just the first) so junk-looking extracted paths cannot mask a legacy one. */
async function anyInferredLegacyDir(resolvedTargets: readonly string[], baseDir: string): Promise<boolean> {
  const probes = resolvedTargets.length > 0 ? resolvedTargets : [path.join(baseDir, "__probe__.c")];
  for (const probe of probes) {
    const inferred = await inferAdaptiveRuleAsync(probe, null);
    if (inferred.sourceEncoding.toUpperCase() !== "UTF-8") return true;
  }
  return false;
}
