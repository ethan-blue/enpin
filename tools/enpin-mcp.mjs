#!/usr/bin/env node
// Standalone stdio MCP launcher (`enpin-mcp`) for Codex, Antigravity, Claude Code, and Cursor.
// Runs directly on compiled standard ESM in `dist/` (works cleanly when installed under `node_modules/`
// with no runtime TypeScript stripping or external MCP SDK dependency).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadRuntime } from "./runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const envBool = (name) => {
  const v = (process.env[name] ?? process.env[name.replace(/^ENPIN_/, "PI_CHARSET_")] ?? "").trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
};

function failArg(msg) {
  process.stderr.write(`[enpin-mcp] ${msg}\nRun "enpin-mcp --help" for usage.\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let cwd = process.cwd();
let clientName;
const rawEnvEol = ((process.env.ENPIN_EOL ?? process.env.PI_CHARSET_EOL) ?? "").trim();
if (rawEnvEol && !/^(CRLF|LF)$/i.test(rawEnvEol)) {
  failArg(`Invalid ENPIN_EOL="${rawEnvEol}". Expected CRLF or LF.`);
}
const defaults = {
  sourceEncoding: (process.env.ENPIN_ENCODING ?? process.env.PI_CHARSET_ENCODING)?.trim() || undefined,
  writeEncoding: (process.env.ENPIN_WRITE_ENCODING ?? process.env.PI_CHARSET_WRITE_ENCODING)?.trim() || undefined,
  newFileLineEnding: rawEnvEol ? rawEnvEol.toUpperCase() : undefined,
  preferSourceOverUtf8: envBool("ENPIN_PREFER_LEGACY"),
  hashlines: envBool("ENPIN_HASHLINES"),
  autoCommit: envBool("ENPIN_AUTO_COMMIT"),
  unmappable: (process.env.ENPIN_UNMAPPABLE ?? process.env.PI_CHARSET_UNMAPPABLE)?.trim() || undefined,
  locale: (process.env.ENPIN_LOCALE ?? process.env.PI_CHARSET_LOCALE)?.trim() || undefined,
};

function requireValue(flag, i) {
  if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
    failArg(`Missing value for ${flag}.`);
  }
  return argv[i + 1];
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--help" || a === "-h") {
    process.stdout.write(
      [
        "enpin-mcp — zero-config encoding-safe stdio MCP server (no .enpin.json required)",
        "Usage: enpin-mcp [options]",
        "Options:",
        "  --cwd <dir>              Default workspace root (default: current directory)",
        "  --encoding <enc>         Default encoding when no .enpin.json exists (e.g. GBK, GB18030)",
        "  --write-encoding <enc>   Default write encoding override",
        "  --eol <CRLF|LF>          Default line-ending style for new files",
        "  --prefer-legacy          Prefer --encoding over BOM-less UTF-8 when bytes satisfy both (use with care on mixed repos)",
        "  --hashlines              Enable <line>:<2-hex>| Hashline anchors on read/grep by default",
        "  --auto-commit            Opt-in path-limited git commit after verified writes",
        "  --unmappable <mode>      Gate 1 strategy: error | escape | drop-to-gb18030",
        "  --locale <auto|en|zh-CN> Diagnostic language",
        "  -v, --version            Print version and exit",
        "  -h, --help               Show this help message",
        "Tools: enpin_read, enpin_write, enpin_edit, enpin_apply_patch, enpin_grep, enpin_check, enpin_fix",
      ].join("\n") + "\n",
    );
    process.exit(0);
  }
  if (a === "--version" || a === "-v") {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    process.stdout.write(`${pkg.version}\n`);
    process.exit(0);
  }
  if (a === "--cwd") { cwd = path.resolve(requireValue(a, i)); i++; }
  else if (a === "--client") { clientName = requireValue(a, i); i++; }
  else if (a === "--encoding") { defaults.sourceEncoding = requireValue(a, i); i++; }
  else if (a === "--write-encoding") { defaults.writeEncoding = requireValue(a, i); i++; }
  else if (a === "--eol") {
    const eol = requireValue(a, i).toUpperCase();
    i++;
    if (eol !== "CRLF" && eol !== "LF") failArg(`Invalid --eol "${eol}". Expected CRLF or LF.`);
    defaults.newFileLineEnding = eol;
  }
  else if (a === "--prefer-legacy") defaults.preferSourceOverUtf8 = true;
  else if (a === "--hashlines") defaults.hashlines = true;
  else if (a === "--auto-commit") defaults.autoCommit = true;
  else if (a === "--unmappable") {
    const u = requireValue(a, i);
    i++;
    if (!["error", "escape", "drop-to-gb18030"].includes(u)) failArg(`Invalid --unmappable "${u}".`);
    defaults.unmappable = u;
  }
  else if (a === "--locale") {
    const l = requireValue(a, i);
    i++;
    if (!["auto", "en", "zh-CN"].includes(l)) failArg(`Invalid --locale "${l}".`);
    defaults.locale = l;
  }
  else failArg(`Unknown option: ${a}`);
}

const { setRuntimeDefaults } = await loadRuntime("config");
const { startMcpStdioServer } = await loadRuntime("mcp/server");
setRuntimeDefaults(defaults);
startMcpStdioServer(cwd, clientName ? { client: clientName } : undefined);
