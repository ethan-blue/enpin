// Property-based invariant suite implementing all 6 verification properties from
// `enpin-v0.2.1-review.zh-CN.md` §10 Phase 1 across both Node and Rust backends.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MCP_BIN = process.env.ENPIN_NODE_MCP_BIN || path.join(REPO_ROOT, "tools", "enpin-mcp.mjs");
const RUST_MCP_BIN =
  process.env.ENPIN_RUST_MCP_BIN ||
  path.join(REPO_ROOT, "rust", "target", "release", process.platform === "win32" ? "enpin-mcp.exe" : "enpin-mcp");

const REQUIRE_RUST = process.env.ENPIN_REQUIRE_RUST === "1";
const HAS_RUST = existsSync(RUST_MCP_BIN);
if (REQUIRE_RUST && !HAS_RUST) {
  throw new Error(`ENPIN_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);
}

interface BackendSpec {
  name: "node" | "rust";
  cmd: string;
  args: string[];
}

const BACKENDS: BackendSpec[] = [
  { name: "node", cmd: process.execPath, args: [NODE_MCP_BIN] },
  ...(HAS_RUST ? [{ name: "rust" as const, cmd: RUST_MCP_BIN, args: [] }] : []),
];

class RpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string) {
    this.proc = spawn(cmd, [...args, "--cwd", cwd], {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) {
          this.waiters.delete(msg.id);
          w(msg);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>, explicitId?: number): Promise<any> {
    const id = explicitId ?? this.nextId++;
    if (explicitId !== undefined && explicitId >= this.nextId) this.nextId = explicitId + 1;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      setTimeout(() => { this.proc.kill(); resolve(); }, 3000);
    });
  }
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function parseHits(text: string): string[] {
  if (!text || text.includes("No matches found")) return [];
  return text
    .split(/\r?\n/)
    .filter((l) => l.includes(":") && !l.startsWith("["))
    .map((l) => l.replace(/\\/g, "/"))
    .sort();
}

describe("Review §10 Phase 1: Six Core Property Invariants (Node + Rust)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-props-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const backend of BACKENDS) {
    describe(`[${backend.name}]`, () => {
      it("Property 1: invalid arguments NEVER mutate file bytes, timestamps, or undo journal", async () => {
        const target = path.join(dir, "guard.c");
        const initialBytes = iconv.encode("// 伺服控制保护测试\r\nint val = 10;\r\n", "GBK");
        writeFileSync(target, initialBytes);
        const beforeStat = statSync(target);

        const client = new RpcClient(backend.cmd, backend.args, dir);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          const invalidCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
            { name: "enpin_fix", arguments: { action: "normalize_eol", path: "guard.c", to: "LF", dryRun: "true" } },
            { name: "enpin_fix", arguments: { action: "normalize_eol", path: "guard.c", to: "banana" } },
            { name: "enpin_fix", arguments: { action: "convert", path: "guard.c", to: 123 } },
            { name: "enpin_fix", arguments: { action: "bogus_action", path: "guard.c" } },
            { name: "enpin_write", arguments: { path: "guard.c", content: 42 } },
            { name: "enpin_write", arguments: { path: "guard.c", content: "ok", unknownField: true } },
            { name: "enpin_edit", arguments: { path: "guard.c", edits: "not-json-array" } },
            { name: "enpin_edit", arguments: { path: "guard.c", edits: [{ oldText: 1, newText: 2 }] } },
            { name: "enpin_edit", arguments: { path: "guard.c", edits: [{ oldText: "val = 10;", newText: "val = 20;", bogus: 1 }] } },
            { name: "enpin_apply_patch", arguments: { patch: 999 } },
            {
              name: "enpin_apply_patch",
              arguments: {
                patch: "*** Begin Patch\n*** Update File: guard.c\n@@\n-int val = 10;\n+int val = 20;\n*** End Patch",
                expectedVersions: { "guard.c": 123 },
              },
            },
            { name: "enpin_read", arguments: { path: "guard.c", hashlines: "yes" } },
          ];

          for (const call of invalidCalls) {
            const res = await client.request("tools/call", call);
            expect(res.result?.isError, `expected rejection for ${JSON.stringify(call)}`).toBe(true);
            expect(readFileSync(target).equals(initialBytes)).toBe(true);
            const st = statSync(target);
            expect(st.size).toBe(beforeStat.size);
            expect(st.mtimeMs).toBe(beforeStat.mtimeMs);
          }

          // Undo journal must still be empty because no mutation was ever applied.
          const undoRes = await client.request("tools/call", {
            name: "enpin_fix",
            arguments: { action: "undo" },
          });
          expect(undoRes.result?.isError).toBe(true);
        } finally {
          await client.close();
        }
      });

      it("Property 2: written bytes obey encoding policy and unauthorized migrations are always refused", async () => {
        const cases: Array<{
          name: string;
          config: Record<string, unknown>;
          fileName?: string;
          initEnc: string;
          initText: string;
          nextText: string;
          expectReject: boolean;
          expectEnc?: string;
          expectDiskText?: string;
        }> = [
          {
            name: "unforced GBK->UTF-8 migration refused",
            config: { sourceEncoding: "GBK", writeEncoding: "UTF-8" },
            initEnc: "GBK",
            initText: "// 电机控制初始注释\r\nint x = 1;\r\n",
            nextText: "// 电机控制修改注释\r\nint x = 2;\r\n",
            expectReject: true,
          },
          {
            name: "forced override GBK->UTF-8 migration succeeds with exact UTF-8 bytes",
            config: {
              sourceEncoding: "GBK",
              writeEncoding: "UTF-8",
              overrides: [{ pattern: "*.c", encoding: "GBK", force: true }],
            },
            initEnc: "GBK",
            initText: "// 电机控制初始注释\r\nint x = 1;\r\n",
            nextText: "// 电机控制迁移完成\r\nint x = 2;\r\n",
            expectReject: false,
            expectEnc: "UTF-8",
          },
          {
            name: "forced override UTF-8->GBK preserves GBK round-trip",
            config: {
              sourceEncoding: "UTF-8",
              writeEncoding: "GBK",
              overrides: [{ pattern: "*.c", encoding: "UTF-8", force: true }],
            },
            initEnc: "UTF-8",
            initText: "// 伺服系统参数配置\nint y = 3;\n",
            nextText: "// 伺服系统参数更新\nint y = 4;\n",
            expectReject: false,
            expectEnc: "GBK",
          },
          {
            name: "protected UTF-8 file stays UTF-8 under GBK sourceEncoding without force",
            config: { sourceEncoding: "GBK" },
            initEnc: "UTF-8",
            initText: "// 保留原有UTF8编码文件\nint z = 5;\n",
            nextText: "// 保留原有UTF8编码更新\nint z = 6;\n",
            expectReject: false,
            expectEnc: "UTF-8",
          },
          {
            name: "BOM into GBK CJK file without force is rejected",
            config: { sourceEncoding: "GBK" },
            initEnc: "GBK",
            initText: "// 电机控制初始注释\r\nint b = 1;\r\n",
            nextText: "\ufeff// 电机控制带BOM写入\r\nint b = 2;\r\n",
            expectReject: true,
          },
          {
            name: "BOM into GBK with force strips BOM and writes valid GBK",
            config: { sourceEncoding: "GBK", overrides: [{ pattern: "*.c", encoding: "GBK", force: true }] },
            initEnc: "GBK",
            initText: "// 电机控制初始注释\r\nint b = 1;\r\n",
            nextText: "\ufeff// 电机控制强制剥离BOM\r\nint b = 2;\r\n",
            expectReject: false,
            expectEnc: "GBK",
            expectDiskText: "// 电机控制强制剥离BOM\r\nint b = 2;\r\n",
          },
          {
            name: "per-file Shift_JIS override governs read and write",
            config: { sourceEncoding: "GBK", overrides: [{ pattern: "*.sjis", encoding: "Shift_JIS" }] },
            fileName: "jp.sjis",
            initEnc: "Shift_JIS",
            initText: "// これはテストコメントです\r\nint jp = 1;\r\n",
            nextText: "// これは更新コメントです\r\nint jp = 2;\r\n",
            expectReject: false,
            expectEnc: "Shift_JIS",
          },
        ];

        const client = new RpcClient(backend.cmd, backend.args, dir);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          for (let i = 0; i < cases.length; i++) {
            const c = cases[i];
            const sub = path.join(dir, `pol_${i}`);
            mkdirSync(sub, { recursive: true });
            writeFileSync(path.join(sub, ".enpin.json"), JSON.stringify(c.config));
            const fname = c.fileName ?? "mod.c";
            const file = path.join(sub, fname);
            const initBytes = iconv.encode(c.initText, c.initEnc);
            writeFileSync(file, initBytes);

            const res = await client.request("tools/call", {
              name: "enpin_write",
              arguments: { cwd: sub, path: fname, content: c.nextText },
            });
            if (c.expectReject) {
              expect(res.result?.isError, c.name).toBe(true);
              expect(readFileSync(file).equals(initBytes), c.name).toBe(true);
            } else {
              expect(res.result?.isError, `${c.name}: ${JSON.stringify(res)}`).toBeUndefined();
              const disk = readFileSync(file);
              const wantText = c.expectDiskText ?? c.nextText;
              expect(iconv.decode(disk, c.expectEnc!), c.name).toBe(wantText);
              expect(disk.equals(iconv.encode(wantText, c.expectEnc!)), c.name).toBe(true);
            }
          }
        } finally {
          await client.close();
        }
      });

      it("Property 3: conservative prefilter never loses true hits across encodings, Unicode folds, and random needles", async () => {
        const rng = makeRng(20261208);
        const corpus: Array<{ name: string; enc: string; bom?: Buffer; lines: string[] }> = [
          {
            name: "a_gbk.c",
            enc: "GBK",
            lines: ["// 电机位置控制环参数", "int motor_speed = 100;", "// 伺服编码器校准", "int kelvin_val = 1;"],
          },
          {
            name: "b_utf8.c",
            enc: "UTF-8",
            lines: ["// Kelvin temperature", "// ſcope boundary", "// 电机位置控制环参数", "int AlphaBeta = 2;"],
          },
          {
            name: "c_utf16le.h",
            enc: "utf16le",
            bom: Buffer.from([0xff, 0xfe]),
            lines: ["// UTF16 伺服编码器校准", "int motor_speed = 200;"],
          },
          {
            name: "d_big5.c",
            enc: "Big5",
            lines: ["// 這是繁體中文測試註解", "int AlphaBeta = 9;"],
          },
          {
            name: "e_sjis.c",
            enc: "Shift_JIS",
            lines: ["// status: 日本語テスト ok", "int sjis_val = 7;"],
          },
        ];

        for (let i = 0; i < 12; i++) {
          const enc = i % 2 === 0 ? "GBK" : "UTF-8";
          const tag = rng() > 0.5 ? "伺服编码器校准" : "regular_comment";
          corpus.push({
            name: `rand_${String(i).padStart(2, "0")}.c`,
            enc,
            lines: [`// 随机数测试文件 ${i} ${tag}`, `int val_${i} = ${i};`],
          });
        }

        for (const f of corpus) {
          const raw = iconv.encode(f.lines.join("\r\n") + "\r\n", f.enc);
          writeFileSync(path.join(dir, f.name), f.bom ? Buffer.concat([f.bom, raw]) : raw);
        }

        const queries: Array<{ pattern: string; literal: boolean; ignoreCase: boolean }> = [
          { pattern: "电机位置控制环", literal: true, ignoreCase: false },
          { pattern: "伺服编码器校准", literal: true, ignoreCase: false },
          { pattern: "kelvin", literal: true, ignoreCase: true },
          { pattern: "scope", literal: true, ignoreCase: true },
          { pattern: "alphabeta", literal: true, ignoreCase: true },
          { pattern: "motor_speed|AlphaBeta", literal: false, ignoreCase: false },
          { pattern: "status.*ok", literal: false, ignoreCase: true },
        ];

        const client = new RpcClient(backend.cmd, backend.args, dir);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          for (const q of queries) {
            // Ground-truth full in-memory match over decoded lines
            const re = new RegExp(
              q.literal ? q.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : q.pattern,
              q.ignoreCase ? "iu" : "u",
            );
            const expected: string[] = [];
            for (const f of corpus) {
              f.lines.forEach((line, idx) => {
                // JS regex `/iu` folds K->k and ſ->s identically to Rust regex Unicode case folding
                if (re.test(line)) {
                  expected.push(`${f.name}:${idx + 1}: ${line}`);
                }
              });
            }
            expected.sort();

            const hot = await client.request("tools/call", { name: "enpin_grep", arguments: q });
            const cold = await client.request("tools/call", {
              name: "enpin_grep",
              arguments: { ...q, bypassIndex: true },
            });
            expect(hot.result?.isError).toBeUndefined();
            expect(cold.result?.isError).toBeUndefined();
            const hotHits = parseHits(hot.result.content[0].text);
            const coldHits = parseHits(cold.result.content[0].text);

            // Conservative prefilter invariant: NEVER lose any true hit!
            for (const hit of expected) {
              expect(hotHits, `hot missing ${hit} for ${JSON.stringify(q)}`).toContain(hit);
              expect(coldHits, `cold missing ${hit} for ${JSON.stringify(q)}`).toContain(hit);
            }
            expect(hotHits).toEqual(coldHits);
          }
        } finally {
          await client.close();
        }
      });

      it("Property 4: after consistency barrier, incremental index matches full cold enumeration across external mutations", async () => {
        const sub = path.join(dir, "tree");
        mkdirSync(sub, { recursive: true });
        writeFileSync(path.join(sub, "f1.c"), iconv.encode("// 初始电机标识 ALPHA_TOK\r\n", "GBK"));
        writeFileSync(path.join(sub, ".ignore"), "ignored.c\nignored_dir/\n");
        writeFileSync(path.join(sub, "ignored.c"), "// ALPHA_TOK should stay excluded\n");
        mkdirSync(path.join(sub, "ignored_dir"), { recursive: true });
        writeFileSync(path.join(sub, "ignored_dir", "secret.c"), "// ALPHA_TOK in ignored dir\n");
        mkdirSync(path.join(sub, ".github"), { recursive: true });
        writeFileSync(path.join(sub, ".github", "ci.yml"), "# ALPHA_TOK dotfile\n");
        mkdirSync(path.join(sub, "nested_sub"), { recursive: true });
        // Bytes 0xD6 0xD0 decode as "中" in GBK and "ﾖﾐ" in Shift_JIS.
        writeFileSync(path.join(sub, "nested_sub", "dual.txt"), Buffer.from([0xd6, 0xd0, 0x0a]));

        const outside = mkdtempSync(path.join(tmpdir(), "enpin-ext-move-"));
        const client = new RpcClient(backend.cmd, backend.args, sub);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          // Warm index
          const g0 = await client.request("tools/call", {
            name: "enpin_grep",
            arguments: { pattern: "ALPHA_TOK", literal: true },
          });
          expect(parseHits(g0.result.content[0].text)).toEqual([
            ".github/ci.yml:1: # ALPHA_TOK dotfile",
            "f1.c:1: // 初始电机标识 ALPHA_TOK",
          ]);

          // External mutations: modify f1, modify ignored file & ignored_dir/secret.c, modify dotfile,
          // create f2, add a NEW nested .enpin.json (Shift_JIS) after index build, move external dir into tree
          writeFileSync(path.join(sub, "f1.c"), iconv.encode("// 改后电机标识 BETA_TOK\r\n", "GBK"));
          writeFileSync(path.join(sub, "ignored.c"), "// BETA_TOK still excluded\n");
          writeFileSync(path.join(sub, "ignored_dir", "secret.c"), "// BETA_TOK still excluded in ignored_dir\n");
          writeFileSync(path.join(sub, ".github", "ci.yml"), "# BETA_TOK dotfile updated\n");
          writeFileSync(path.join(sub, "f2.c"), "// 新建文件 BETA_TOK\n");
          writeFileSync(path.join(sub, "nested_sub", ".enpin.json"), JSON.stringify({ sourceEncoding: "Shift_JIS" }));
          const movedSrc = path.join(outside, "moved_pkg");
          mkdirSync(movedSrc, { recursive: true });
          writeFileSync(path.join(movedSrc, "m.c"), iconv.encode("// 移入目录模块 BETA_TOK\r\n", "GBK"));
          renameSync(movedSrc, path.join(sub, "moved_pkg"));

          // Consistency barrier for OS watcher delivery
          await new Promise((r) => setTimeout(r, 450));

          for (const tok of ["ALPHA_TOK", "BETA_TOK", "ﾖﾐ"]) {
            const hot = await client.request("tools/call", {
              name: "enpin_grep",
              arguments: { pattern: tok, literal: true },
            });
            const cold = await client.request("tools/call", {
              name: "enpin_grep",
              arguments: { pattern: tok, literal: true, bypassIndex: true },
            });
            expect(parseHits(hot.result.content[0].text), `tok=${tok}`).toEqual(parseHits(cold.result.content[0].text));
          }

          // Move moved_pkg back OUT of sub -> regex search must NOT emit ghost hits!
          renameSync(path.join(sub, "moved_pkg"), path.join(outside, "moved_out"));
          await new Promise((r) => setTimeout(r, 350));
          const regexHot = await client.request("tools/call", {
            name: "enpin_grep",
            arguments: { pattern: "BETA_.*TOK", literal: false },
          });
          const regexCold = await client.request("tools/call", {
            name: "enpin_grep",
            arguments: { pattern: "BETA_.*TOK", literal: false, bypassIndex: true },
          });
          expect(parseHits(regexHot.result.content[0].text)).toEqual(parseHits(regexCold.result.content[0].text));
          expect(regexHot.result.content[0].text).not.toContain("moved_pkg");
        } finally {
          await client.close();
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("Property 5: stale read/version and undo conflict refusals preserve external edits (including same-length restored-mtime)", async () => {
        const file = path.join(dir, "ext.c");
        writeFileSync(file, iconv.encode("// 外部竞争保护测试\r\nint pos = 100;\r\n", "GBK"));

        const client = new RpcClient(backend.cmd, backend.args, dir);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          const r1 = await client.request("tools/call", {
            name: "enpin_read",
            arguments: { path: "ext.c", callerId: "agent-a" },
          });
          const oldVer = r1.result.structuredContent.version;
          const oldStat = statSync(file);

          // Same-length external edit + restored mtime
          const externalBytes = iconv.encode("// 外部竞争保护测试\r\nint pos = 200;\r\n", "GBK");
          writeFileSync(file, externalBytes);
          utimesSync(file, oldStat.atime, oldStat.mtime);

          // 1. Plain read must see live disk text & new version
          const r2 = await client.request("tools/call", {
            name: "enpin_read",
            arguments: { path: "ext.c", callerId: "agent-b" },
          });
          expect(r2.result.content[0].text).toContain("int pos = 200;");
          expect(r2.result.structuredContent.version).not.toBe(oldVer);

          // 2. Stale write using oldVer must be refused and leave externalBytes intact
          const wStale = await client.request("tools/call", {
            name: "enpin_write",
            arguments: {
              path: "ext.c",
              expectedVersion: oldVer,
              callerId: "agent-a",
              content: "// 外部竞争保护测试\r\nint pos = 999;\r\n",
            },
          });
          expect(wStale.result?.isError).toBe(true);
          expect(readFileSync(file).equals(externalBytes)).toBe(true);

          // 3. Valid edit followed by external edit -> undo MUST refuse with conflict and keep external bytes
          const okEdit = await client.request("tools/call", {
            name: "enpin_edit",
            arguments: {
              path: "ext.c",
              expectedVersion: r2.result.structuredContent.version,
              callerId: "agent-b",
              edits: [{ oldText: "int pos = 200;", newText: "int pos = 300;" }],
            },
          });
          expect(okEdit.result?.isError).toBeUndefined();

          const externalAfterEdit = iconv.encode("// 外部竞争保护测试\r\nint pos = 777;\r\n", "GBK");
          writeFileSync(file, externalAfterEdit);

          const undoRes = await client.request("tools/call", {
            name: "enpin_fix",
            arguments: { action: "undo" },
          });
          expect(undoRes.result?.isError).toBe(true);
          expect(readFileSync(file).equals(externalAfterEdit)).toBe(true);
        } finally {
          await client.close();
        }
      });

      it("Property 6: failed preflight and cancelled requests are distinguishable and never masquerade as full success", async () => {
        const f1 = path.join(dir, "p1.c");
        const f2 = path.join(dir, "p2.c");
        const init1 = iconv.encode("// 补丁原子性验证一\r\nint a = 1;\r\n", "GBK");
        const init2 = iconv.encode("// 补丁原子性验证二\r\nint b = 1;\r\n", "GBK");
        writeFileSync(f1, init1);
        writeFileSync(f2, init2);

        const client = new RpcClient(backend.cmd, backend.args, dir);
        try {
          await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

          // 1. Multi-file patch where file #2 fails Gate 1 (emoji in GBK) -> structured not_applied, 0 files changed
          const badPatch = [
            "*** Begin Patch",
            "*** Update File: p1.c",
            "@@",
            "-int a = 1;",
            "+int a = 2;",
            "*** Update File: p2.c",
            "@@",
            "-int b = 1;",
            "+int b = 2; // 🚀",
            "*** End Patch",
          ].join("\n");
          const patchRes = await client.request("tools/call", {
            name: "enpin_apply_patch",
            arguments: { patch: badPatch },
          });
          expect(patchRes.result?.isError).toBe(true);
          expect(patchRes.result?.structuredContent?.applied).toBe(false);
          expect(patchRes.result?.structuredContent?.outcome).toBe("not_applied");
          expect(readFileSync(f1).equals(init1)).toBe(true);
          expect(readFileSync(f2).equals(init2)).toBe(true);

          // 2. Queued write cancelled before start reports explicit CANCELLED + not_applied (or if raced, disk reflects it)
          const w1 = client.request(
            "tools/call",
            { name: "enpin_write", arguments: { path: "cancel_prop.c", content: "// 写入一\nint x = 1;\n" } },
            501,
          );
          const w2 = client.request(
            "tools/call",
            { name: "enpin_write", arguments: { path: "cancel_prop.c", content: "// 写入二\nint x = 2;\n" } },
            502,
          );
          client.notify("notifications/cancelled", { requestId: 502 });

          const [r1, r2] = await Promise.all([w1, w2]);
          expect(r1.result?.isError).toBeUndefined();
          const cancelDiskText = iconv.decode(readFileSync(path.join(dir, "cancel_prop.c")), "GBK");
          if (r2.result?.isError) {
            expect(r2.result.structuredContent?.outcome).toBe("not_applied");
            expect(r2.result.structuredContent?.applied).toBe(false);
            expect(cancelDiskText).toContain("写入一");
          } else {
            expect(cancelDiskText).toContain("写入二");
          }
        } finally {
          await client.close();
        }
      });
    });
  }
});
