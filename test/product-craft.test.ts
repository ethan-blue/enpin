// Tests for P0/P1/P2 product craft & performance upgrades:
// - Nanosecond-stamped decoded-read cache & invalidation
// - Unified structured error codes, locale="en"|"zh-CN", Gate 1 @L<line>:<col> + typographic fix hints
// - /enpin-explain, /enpin-normalize-eol, /enpin-convert (with /enpin-undo & --dry-run)
// - Non-UTF-8 read metadata badge, outline exact [..endLine] ranges + pagination
// - apply_patch aggregated multi-file pre-flight diagnostics
// - Zero-config parent-directory fallback for empty subdirectories
// - Force-declared single-byte encoding grep (windows-1252)
// - schema/enpin.schema.json + tools/enpin-cli.mjs CI/pre-commit gate & project hints
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";
import register from "../src/index";
import { clearConfigCache, inferAdaptiveRuleAsync } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, undoWrite } from "../src/journal";
import {
  clearDecodedReadCache,
  clearReadBaselines,
  createReadScope,
  decodedReadCacheStats,
  makeReadOperations,
  makeWriteOperations,
} from "../src/operations";
import { buildFileOutline } from "../src/read-view";
import { executeApplyPatch } from "../src/edit/apply-patch";
import { lineHash } from "../src/edit/hashline";
import { searchFiles } from "../src/grep";
import {
  convertFileEncoding,
  detectProjectHints,
  explainFileEncoding,
  normalizeFileLineEndings,
} from "../src/maintenance";

const REPO_ROOT = process.cwd();
const CLI_PATH = resolve(REPO_ROOT, "tools", "enpin-cli.mjs");
const SCHEMA_PATH = resolve(REPO_ROOT, "schema", "enpin.schema.json");

let dir: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearDecodedReadCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  dir = mkdtempSync(join(tmpdir(), "charset-craft-"));
});

afterEach(() => {
  process.chdir(prevCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe("Performance engine: nanosecond-stamped decoded-read cache", () => {
  it("bounds metadata even when cached files contain zero payload bytes", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "UTF-8" }));
    const ops = makeReadOperations();
    for (let n = 0; n < 1040; n += 16) {
      await Promise.all(Array.from({ length: 16 }, async (_, k) => {
        const path = join(dir, `empty-${n + k}.ts`);
        writeFileSync(path, "");
        await ops.readFile(path);
      }));
    }
    expect(decodedReadCacheStats()).toEqual({ entries: 1024, bytes: 0 });
  });
  it("reuses decoded buffer on unchanged >=64KB GBK reads and invalidates cleanly on write", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const scope = createReadScope();
    const p = join(dir, "large.c");
    const body = "// 中文注释与控制循环\r\nint x = 1;\r\n".repeat(3000); // >90 KB
    writeFileSync(p, iconv.encode(body, "GBK"));

    const observed: string[] = [];
    const metas: string[] = [];
    const ops = makeReadOperations(
      (_k, h) => observed.push(h),
      undefined,
      (m) => metas.push(`${m.encoding}:${m.lineEnding}`),
    );
    const b1 = await ops.readFile(p);
    expect(decodedReadCacheStats().entries).toBe(1);
    const b2 = await ops.readFile(p);
    expect(b2).toBe(b1); // Zero-copy cache hit!
    expect(observed[0]).toBe(observed[1]);
    expect(metas).toEqual(["GBK:CRLF", "GBK:CRLF"]);

    // Writing through enpin invalidates the decoded-read cache immediately.
    const w = makeWriteOperations(undefined, scope);
    await w.writeFile(p, "// 已修改\r\nint x = 2;\r\n");
    expect(decodedReadCacheStats().entries).toBe(0);
    const b3 = await ops.readFile(p);
    expect(b3.toString("utf8")).toContain("已修改");
  });
});

describe("P0: Structured error codes, locale, Gate 1 line:col + typographic suggestions, and recovery commands", () => {
  it("reports [GATE1_UNMAPPABLE; not_applied] with @L<line>:<col> and safe ASCII replacement hints in zh-CN and en", async () => {
    const cfgPath = join(dir, ".enpin.json");
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    const p = join(dir, "a.c");
    writeFileSync(p, iconv.encode("int a = 1;\r\n", "GBK"));

    // zh-CN (default)
    await expect(w.writeFile(p, "int a = 1;\n// status: ✓ done\n")).rejects.toThrow(
      /\[GATE1_UNMAPPABLE; not_applied\].*U\+2713 @L2:12 \(try "\[OK\]"\)/,
    );

    // en locale
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", locale: "en" }));
    clearConfigCache();
    await expect(w.writeFile(p, "int a = 1;\n// status: ✓ done\n")).rejects.toThrow(
      /\[GATE1_UNMAPPABLE; not_applied\] Refused to write.*U\+2713 @L2:12 \(try "\[OK\]"\)/,
    );
  });

  it("explains file rules with project hints, normalizes mixed EOLs, and converts encoding with Gate 1 & /enpin-undo", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    writeFileSync(join(dir, ".editorconfig"), "root = true\n[*]\ncharset = gbk\nend_of_line = crlf\n");
    writeFileSync(join(dir, ".gitattributes"), "*.c working-tree-encoding=GBK eol=crlf\n");
    writeFileSync(join(dir, "pom.xml"), "<project><properties><project.build.sourceEncoding>GBK</project.build.sourceEncoding></properties></project>");
    writeFileSync(join(dir, "CMakeLists.txt"), "add_compile_options(/source-charset:gbk)\n");

    const hints = detectProjectHints(dir);
    expect(hints.map((h) => h.source)).toEqual([".editorconfig", ".gitattributes", "pom.xml", "CMakeLists.txt"]);

    const scope = createReadScope();
    const mixedPath = join(dir, "mixed.c");
    const origMixed = iconv.encode("// 中文第一行\r\nint x = 1;\n// 中文第三行\r\n", "GBK");
    writeFileSync(mixedPath, origMixed);

    // 1. /enpin-explain surfaces MIXED EOL + config + project hints
    const exp = await explainFileEncoding(mixedPath, dir);
    expect(exp.ok).toBe(true);
    expect(exp.text).toContain("MIXED");
    expect(exp.text).toContain(".editorconfig");

    // 2. Write fails with [MIXED_EOL; not_applied] pointing to /enpin-normalize-eol
    const w = makeWriteOperations(undefined, scope);
    await expect(w.writeFile(mixedPath, "x\n")).rejects.toThrow(/\[MIXED_EOL; not_applied\].*enpin-normalize-eol/);

    // 3. Dry-run does not mutate disk; real normalize fixes EOL while preserving exact GBK bytes
    const dryNorm = await normalizeFileLineEndings(mixedPath, "CRLF", scope, true);
    expect(dryNorm.ok).toBe(true);
    expect(readFileSync(mixedPath).equals(origMixed)).toBe(true);

    const norm = await normalizeFileLineEndings(mixedPath, "CRLF", scope, false);
    expect(norm.ok && norm.changed).toBe(true);
    const expectedCrlf = iconv.encode("// 中文第一行\r\nint x = 1;\r\n// 中文第三行\r\n", "GBK");
    expect(readFileSync(mixedPath).equals(expectedCrlf)).toBe(true);

    // 4. Controlled /enpin-convert GBK -> UTF-8 with BOM (and undo restores exact GBK CRLF!)
    const conv = await convertFileEncoding(mixedPath, "UTF-8", scope, { bom: true });
    expect(conv.ok && conv.changed).toBe(true);
    expect(readFileSync(mixedPath).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("// 中文第一行\r\nint x = 1;\r\n// 中文第三行\r\n", "utf8")]))).toBe(true);

    // Gate 1 rejects lossy UTF-8 -> GBK conversion with @L<line>:<col>
    const emojiPath = join(dir, "emoji.txt");
    writeFileSync(emojiPath, "ok\nstatus: ✓\n", "utf8");
    await expect(convertFileEncoding(emojiPath, "GBK", scope)).rejects.toThrow(/\[GATE1_UNMAPPABLE; not_applied\].*@L2:9/);

    // /enpin-undo unwinds convert -> GBK CRLF, then unwinds normalize -> original mixed bytes
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(mixedPath).equals(expectedCrlf)).toBe(true);
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(mixedPath).equals(origMixed)).toBe(true);
  });
});

describe("P1: Outline ranges/pagination, aggregated apply_patch diagnostics, parent fallback, single-byte grep, CLI gate", () => {
  it("emits exact [..endLine] ranges for multi-line C/Python symbols and paginates >250 symbols via offset/limit", () => {
    const cSrc = [
      "int alpha(int x) {",
      "  return x + 1;",
      "}",
      "",
      "void beta(void) {",
      "  int y = 2;",
      "  (void)y;",
      "}",
    ].join("\n");
    const cOut = buildFileOutline(cSrc, "mod.c");
    expect(cOut.text).toContain("int alpha(int x) {  [..3]");
    expect(cOut.text).toContain("void beta(void) {  [..8]");

    const pySrc = ["class App:", "    def run(self):", "        return 1", "", "def main():", "    return 0"].join("\n");
    const pyOut = buildFileOutline(pySrc, "app.py");
    expect(pyOut.text).toContain("class App:  [..3]");
    expect(pyOut.text).toContain("    def run(self):  [..3]");
    expect(pyOut.text).toContain("def main():  [..6]");

    // Pagination on a 300-function C file
    const many: string[] = [];
    for (let i = 0; i < 300; i++) {
      many.push(`int fn_${i}(void) {`, `  return ${i};`, `}`);
    }
    const page1 = buildFileOutline(many.join("\n"), "huge.c", { limit: 10 });
    expect(page1.symbols).toBe(300);
    expect(page1.text).toContain("fn_0");
    expect(page1.text).toContain("fn_9");
    expect(page1.text).not.toContain("fn_10");
    expect(page1.text).toContain("pass offset=");

    const page2 = buildFileOutline(many.join("\n"), "huge.c", { offset: 895, limit: 10 });
    expect(page2.text).toContain("fn_298");
    expect(page2.text).toContain("fn_299");
  });

  it("surfaces details.charset & outline encoding badge for non-UTF-8 files while staying silent on plain UTF-8/LF", async () => {
    process.chdir(dir);
    const tools = new Map<string, any>();
    register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);

    const gbk = join(dir, "driver.c");
    writeFileSync(gbk, iconv.encode("int init_motor(void) { // 电机初始化\r\n  return 0;\r\n}\r\n", "GBK"));
    const u8 = join(dir, "clean.ts");
    writeFileSync(u8, "export function ok() {\n  return 1;\n}\n", "utf8");

    const rGbk = await tools.get("read").execute("r1", { path: gbk, outline: true });
    expect(rGbk.content[0].text).toContain("GBK · CRLF");
    expect(rGbk.details?.charset?.encoding).toBe("GBK");
    expect(rGbk.details?.charset?.lineEnding).toBe("CRLF");

    const rU8 = await tools.get("read").execute("r2", { path: u8, outline: true });
    expect(rU8.content[0].text).not.toContain("GBK");
    expect(rU8.details).toBeUndefined();
  });

  it("aggregates pre-flight failures across multiple files in apply_patch with zero disk mutations", async () => {
    const scope = createReadScope();
    const f1 = join(dir, "a.c");
    const f2 = join(dir, "b.c");
    const orig1 = Buffer.from("int a = 1;\n", "utf8");
    const orig2 = Buffer.from("int b = 2;\n", "utf8");
    writeFileSync(f1, orig1);
    writeFileSync(f2, orig2);

    const badPatch = [
      "*** Begin Patch",
      "*** Hashline File: a.c",
      "@replace 1:00",
      "int a = 10;",
      "*** Update File: b.c",
      "@@",
      "-int b = 999;",
      "+int b = 20;",
      "*** End Patch",
    ].join("\n");

    let msg = "";
    try {
      await executeApplyPatch(dir, badPatch, scope);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("Pre-flight failed for 2 file(s)");
    expect(msg).toContain("- a.c:");
    expect(msg).toContain("- b.c:");
    expect(readFileSync(f1).equals(orig1)).toBe(true);
    expect(readFileSync(f2).equals(orig2)).toBe(true);
  });

  it("inherits parent directory GBK/CRLF encoding in zero-config mode when creating files in a brand-new empty subdirectory", async () => {
    writeFileSync(join(dir, "main.c"), iconv.encode("// 主控固件入口\r\nint main() { return 0; }\r\n", "GBK"));
    const newSubFile = join(dir, "Drivers", "IMU", "imu.c");
    const rule = await inferAdaptiveRuleAsync(newSubFile, null);
    expect(rule.sourceEncoding).toBe("GBK");
    expect(rule.newFileLineEnding).toBe("CRLF");
  });

  it("searches force-declared windows-1252 files for European non-ASCII literals via grep", async () => {
    writeFileSync(
      join(dir, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "UTF-8",
        overrides: [{ pattern: "*.properties", encoding: "windows-1252", force: true }],
      }),
    );
    writeFileSync(join(dir, "messages_de.properties"), iconv.encode("greeting=Grüße aus München\r\n", "windows-1252"));
    const res = await searchFiles(dir, { pattern: "Grüße", literal: true });
    expect(res?.text).toContain("messages_de.properties:1: greeting=Grüße aus München");
  });

  it("validates schema/enpin.schema.json and runs enpin CLI check gate on compliant & violating repos", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    expect(schema.properties.sourceEncoding).toBeDefined();
    expect(schema.properties.shellGuard.enum).toEqual(["block", "warn", "off"]);
    expect(schema.properties.locale.enum).toEqual(["auto", "en", "zh-CN"]);

    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", newFileLineEnding: "CRLF" }));
    writeFileSync(join(dir, "ok.c"), iconv.encode("// 合法 GBK\r\nint x = 1;\r\n", "GBK"));

    const okOut = execFileSync(process.execPath, [CLI_PATH, "check", dir, "--strict-eol", "--json"], { encoding: "utf8" });
    expect(JSON.parse(okOut).ok).toBe(true);

    // Introduce mixed EOL violation -> CLI must exit non-zero and report MIXED_EOL
    writeFileSync(join(dir, "bad.c"), iconv.encode("// 混合换行\r\nint y = 2;\n", "GBK"));
    let failJson = "";
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI_PATH, "check", dir, "--json"], { encoding: "utf8" });
    } catch (e: any) {
      exitCode = e.status ?? 1;
      failJson = String(e.stdout ?? "");
    }
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(failJson);
    expect(parsed.ok).toBe(false);
    expect(parsed.violations.some((v: { code: string; file: string }) => v.code === "MIXED_EOL" && v.file === "bad.c")).toBe(true);
  });
});

describe("Architecture & product polish: CLI/core classifier parity, full en locale, unified cache, fence unwrap, smart shellGuard", () => {
  it("keeps tools/enpin-core.mjs 100% parity with src/encoding/classify.ts across BOM, UTF-16 surrogates, UTF-32, and CJK families", async () => {
    const { classifyBuffer } = await import("../src/encoding/classify");
    const core = (await import("../tools/enpin-core.mjs" as string)) as {
      classifyBufferCore: (b: Buffer) => { kind: string; enc: string };
    };
    const samples: [string, Buffer][] = [
      ["utf8-bom", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好\n", "utf8")])],
      ["damaged-utf8-bom", Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0xfe, 0x80])],
      ["utf16le-valid", Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode("中文\r\n", "utf16le")])],
      ["utf16le-lone-surrogate", Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00])],
      ["utf32le-binary", Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00])],
      ["binary-nul", Buffer.from([0x41, 0x00, 0x42])],
      ["gbk", iconv.encode("嵌入式电机控制参数与状态监测\r\n", "GBK")],
      ["shift-jis", iconv.encode("システム起動処理とテストプログラム\r\n", "Shift_JIS")],
      ["big5", iconv.encode("繁體中文系統設定與測試檔案\r\n", "Big5")],
      ["euc-kr", iconv.encode("한국어 테스트 시스템 설정 파일\r\n", "EUC-KR")],
      ["unknown-bad", Buffer.from([0x81, 0x20, 0xff, 0xfe])],
    ];
    const narrowOrder = ["GBK", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "GB18030"];
    for (const [label, buf] of samples) {
      const a = classifyBuffer(buf, null, { candidateOrder: narrowOrder });
      const b = core.classifyBufferCore(buf);
      expect(b.kind, label).toBe(a.kind);
      expect(b.enc.toUpperCase(), label).toBe(a.encoding.toUpperCase());
    }
  });

  it("emits 100% English (zero Han characters) across Gate 3, /enpin-status, and /enpin-undo when locale='en'", async () => {
    process.chdir(dir);
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", locale: "en" }));
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    register({ registerTool: () => {}, registerCommand: (n: string, c: any) => commands.set(n, c), on: () => {} } as never);

    const hasHan = (s: string) => /[\u4e00-\u9fff]/.test(s);
    const notices: string[] = [];
    const ctx = { cwd: dir, ui: { notify: (t: string) => notices.push(t) } };

    await commands.get("enpin-status")!.handler("", ctx);
    await commands.get("enpin-undo")!.handler("list", ctx);
    expect(notices.length).toBe(2);
    for (const n of notices) expect(hasHan(n), n).toBe(false);

    // Gate 3 binary refusal in en locale
    const binPath = join(dir, "raw.bin");
    writeFileSync(binPath, Buffer.from([0x41, 0x00, 0x42]));
    const w = makeWriteOperations(undefined, createReadScope());
    let errMsg = "";
    try { await w.writeFile(binPath, "hello"); } catch (e) { errMsg = (e as Error).message; }
    expect(errMsg).toContain("[GATE3_REJECTED; not_applied]");
    expect(hasHan(errMsg), errMsg).toBe(false);
  });

  it("proactively warns on read when a file has MIXED line endings and reuses unified cache across read -> edit", async () => {
    process.chdir(dir);
    const tools = new Map<string, any>();
    register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);

    const mixed = join(dir, "mixed_read.c");
    writeFileSync(mixed, iconv.encode("// 中文\r\nint x = 1;\n", "GBK"));
    const res = await tools.get("read").execute("rm1", { path: mixed });
    const allText = res.content.map((c: any) => c.text).join("\n");
    expect(allText).toContain("[EOL: MIXED");
    expect(allText).toContain("/enpin-normalize-eol");

    // Unified read -> edit cache reuse on >=64KB GBK file (verify TS decodedReadCache explicitly when N-API is disabled,
    // and verify end-to-end read -> hashlines edit in default mode as well).
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    clearConfigCache();
    const big = join(dir, "big_edit.c");
    const bigContent = "int target_val = 1; // 首个标记\r\n" + "// 填充中文行\r\nint pad = 0;\r\n".repeat(3500);
    writeFileSync(big, iconv.encode(bigContent, "GBK"));
    const prevEngine = process.env.ENPIN_ENGINE;
    try {
      process.env.ENPIN_ENGINE = "node";
      const tsTools = new Map<string, any>();
      register({ registerTool: (t: any) => tsTools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);
      await tsTools.get("read").execute("rb1_ts", { path: big, ranges: [[1, 3]], hashlines: true });
      expect(decodedReadCacheStats().entries).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevEngine === undefined) delete process.env.ENPIN_ENGINE;
      else process.env.ENPIN_ENGINE = prevEngine;
    }
    await tools.get("read").execute("rb1", { path: big, ranges: [[1, 3]], hashlines: true });
    const editRes = await tools.get("edit").execute("eb1", {
      path: big,
      hashlines: [{ op: "replace", start: `1:${lineHash("int target_val = 1; // 首个标记")}`, content: "int target_val = 99; // 已更新" }],
    });
    expect(editRes.details?.status).toBe("applied");
    expect(iconv.decode(readFileSync(big), "GBK").startsWith("int target_val = 99; // 已更新\r\n")).toBe(true);
  });

  it("streams formatLineRanges over 100,000 lines rapidly, unwraps Markdown patch fences, and allows UTF-8 redirects in mixed repos", async () => {
    const { formatLineRanges } = await import("../src/read-view");
    const { parseMultiFilePatch, planPatchEdits } = await import("../src/edit/patch");
    const { evaluateShellGuard } = await import("../src/shell-guard");

    // 1. Streaming 100,000-line slice (stops at line 502 without indexing 100,000 spans!)
    const huge = Array.from({ length: 100_000 }, (_, i) => `line_${i + 1}_payload`).join("\n") + "\n";
    const t0 = performance.now();
    const sliced = formatLineRanges(huge, [[10, 12], [500, 502]], true);
    const dt = performance.now() - t0;
    expect(sliced.totalLines).toBe(100_000);
    expect(sliced.emittedLines).toBe(6);
    expect(sliced.text).toContain(`10:${lineHash("line_10_payload")}|line_10_payload`);
    expect(sliced.text).toContain(`502:${lineHash("line_502_payload")}|line_502_payload`);
    expect(dt).toBeLessThan(100);

    // 2. Markdown-fenced Codex patch & unified diff
    const fencedCodex = "```patch\n*** Begin Patch\n*** Update File: a.c\n@@\n-int a = 1;\n+int a = 2;\n*** End Patch\n```";
    expect(parseMultiFilePatch(fencedCodex)).toHaveLength(1);
    expect(planPatchEdits("int a = 1;\n", fencedCodex).after).toBe("int a = 2;\n");

    // 3. Smart mixed-repo shellGuard: plain UTF-8 subdir redirect allowed, legacy GBK subdir blocked!
    writeFileSync(
      join(dir, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "UTF-8",
        overrides: [{ pattern: "legacy/**", encoding: "GBK", writeEncoding: "GBK", newFileLineEnding: "CRLF" }],
      }),
    );
    clearConfigCache();
    expect((await evaluateShellGuard(`echo "export const x = 1;" > web/app.ts`, dir)).action).toBe("allow");
    expect((await evaluateShellGuard(`echo "int x = 1;" > legacy/motor.c`, dir)).action).toBe("block");
  });
});

describe("Foolproof zero-config magic: full-CJK grep, .editorconfig/pom inheritance, write-through hot cache, /enpin & /enpin fix", () => {
  it("auto-searches Shift_JIS, EUC-KR, and Big5 in zero-config mode without any .enpin.json", async () => {
    writeFileSync(join(dir, "jp.txt"), iconv.encode("システム起動処理\r\n", "Shift_JIS"));
    writeFileSync(join(dir, "kr.txt"), iconv.encode("시스템 설정 파일\r\n", "EUC-KR"));
    writeFileSync(join(dir, "tw.txt"), iconv.encode("繁體標記內容\r\n", "Big5"));

    expect((await searchFiles(dir, { pattern: "システム", literal: true }))?.text).toContain("jp.txt:1: システム起動処理");
    expect((await searchFiles(dir, { pattern: "설정", literal: true }))?.text).toContain("kr.txt:1: 시스템 설정 파일");
    expect((await searchFiles(dir, { pattern: "繁體標記", literal: true }))?.text).toContain("tw.txt:1: 繁體標記內容");
  });

  it("auto-inherits GBK + CRLF from .editorconfig / pom.xml in zero-config mode even before any legacy siblings exist", async () => {
    writeFileSync(join(dir, ".editorconfig"), "root = true\n[*]\ncharset = gbk\nend_of_line = crlf\n");
    writeFileSync(join(dir, "existing_ascii.c"), "int ok = 1;\n", "ascii");
    const rule = await inferAdaptiveRuleAsync(join(dir, "fresh.c"), null);
    expect(rule.sourceEncoding).toBe("GBK");
    expect(rule.newFileLineEnding).toBe("CRLF");
  });

  it("pre-warms unified cache on write-through after editing >=64KB GBK files so chained edit #2 hits warm", async () => {
    process.chdir(dir);
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const tools = new Map<string, any>();
    register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);

    const p = join(dir, "chain_big.c");
    const body = "int v1 = 1; // 首行标记\r\n" + "// 电机循环数据填充行\r\nint pad = 0;\r\n".repeat(3500);
    writeFileSync(p, iconv.encode(body, "GBK"));

    await tools.get("edit").execute("wt1", {
      path: p,
      hashlines: [{ op: "replace", start: `1:${lineHash("int v1 = 1; // 首行标记")}`, content: "int v1 = 2; // 首行二改" }],
    });
    // Write-through hot cache is already populated immediately after edit #1!
    expect(decodedReadCacheStats().entries).toBeGreaterThanOrEqual(1);

    const e2 = await tools.get("edit").execute("wt2", {
      path: p,
      hashlines: [{ op: "replace", start: `1:${lineHash("int v1 = 2; // 首行二改")}`, content: "int v1 = 3; // 首行三改" }],
    });
    expect(e2.details?.status).toBe("applied");
    expect(iconv.decode(readFileSync(p), "GBK").startsWith("int v1 = 3; // 首行三改\r\n")).toBe(true);
  });

  it("provides one-command /enpin health check, /enpin fix atomic batch EOL repair + undo, and once-per-session bash mojibake hint", async () => {
    process.chdir(dir);
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const handlers = new Map<string, (ev: any, ctx: any) => Promise<any>>();
    register({
      registerTool: () => {},
      registerCommand: (n: string, c: any) => commands.set(n, c),
      on: (n: string, fn: any) => handlers.set(n, fn),
    } as never);

    // 2 mixed-EOL files: f1 majority CRLF (3 CRLF + 1 LF), f2 majority LF (3 LF + 1 CRLF)
    const f1 = join(dir, "m1.c");
    const f2 = join(dir, "m2.ts");
    const raw1 = iconv.encode("// 中文1\r\n// 中文2\r\n// 中文3\r\nint a = 1;\n", "GBK");
    const raw2 = Buffer.from("const a = 1;\nconst b = 2;\nconst c = 3;\r\nconst d = 4;\n", "utf8");
    writeFileSync(f1, raw1);
    writeFileSync(f2, raw2);

    const notices: string[] = [];
    const ctx = { cwd: dir, ui: { notify: (t: string) => notices.push(t) } };

    // 1. `/enpin` health check surfaces the 2 mixed files and tells user to run `/enpin fix`
    expect(commands.get("charset")).toBeUndefined();
    await commands.get("enpin")!.handler("", ctx);
    expect(notices[0]).toContain("混合换行：2");
    expect(notices[0]).toContain("/enpin fix");

    // 2. `/enpin fix` normalizes f1 -> CRLF (preserving GBK!) and f2 -> LF in ONE undo batch!
    await commands.get("enpin")!.handler("fix", ctx);
    expect(readFileSync(f1).equals(iconv.encode("// 中文1\r\n// 中文2\r\n// 中文3\r\nint a = 1;\r\n", "GBK"))).toBe(true);
    expect(readFileSync(f2).equals(Buffer.from("const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n", "utf8"))).toBe(true);

    // 3. Single `/enpin-undo` reverts BOTH fixed files atomically!
    await commands.get("enpin-undo")!.handler("", ctx);
    expect(readFileSync(f1).equals(raw1)).toBe(true);
    expect(readFileSync(f2).equals(raw2)).toBe(true);

    // 4. Bash mojibake auto-hint fires ONCE per session on U+FFFD output (never spams)
    const toolResult = handlers.get("tool_result")!;
    const beforeCount = notices.length;
    await toolResult({ toolName: "bash", content: [{ type: "text", text: "error: \ufffd\ufffd\ufffd" }], isError: true }, ctx);
    await toolResult({ toolName: "bash", content: [{ type: "text", text: "error: \ufffd\ufffd\ufffd" }], isError: true }, ctx);
    expect(notices.length - beforeCount).toBe(1);
    expect(notices[notices.length - 1]).toContain("transcodeBash");
  });
});
