import { createHash } from "node:crypto";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, unlinkSync, existsSync, chmodSync, statSync, symlinkSync, linkSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import iconv from "iconv-lite";
import { makeWriteOperations, makeReadOperations, prepareEdit, createReadScope, clearReadBaselines, writeFileDetailed, atomicReplace } from "../src/operations";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { canEncodeAll, escapeUnmappable, unmappableChars } from "../src/encoding/converter";
import { normalizePathKey } from "../src/path-key";
import { createOutputTranscoder } from "../src/encoding/stream-transcode";
import { findRg, searchFiles } from "../src/grep";
import { putConfig } from "./helpers/tree";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), ".charset-regression-"));
  clearConfigCache(); clearClassifyCache(); clearReadBaselines();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const content = "int a = b ? c : d; // 中文 😀\n";

describe("encoding safety regressions", () => {
  it("force cannot bypass write rejection for a corrupted BOM file", async () => {
    putConfig(root, { sourceEncoding: "UTF-8", overrides: [{ pattern: "*.txt", encoding: "UTF-8", force: true }] });
    const p = join(root, "bad-bom.txt");
    const original = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x62]);
    writeFileSync(p, original);
    await expect(makeWriteOperations().writeFile(p, "a\ufffdb")).rejects.toThrow(/BOM/);
    expect(readFileSync(p)).toEqual(original);
  });

  it("force conversion between UTF-16 endiannesses writes the target BOM", async () => {
    putConfig(root, { sourceEncoding: "UTF-16BE", overrides: [{ pattern: "wide.txt", encoding: "UTF-16BE", force: true }] });
    const p = join(root, "wide.txt");
    writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode("中文\r\n", "UTF-16LE")]));
    await makeWriteOperations().writeFile(p, "中文\n");
    const out = readFileSync(p);
    expect(out.subarray(0, 2)).toEqual(Buffer.from([0xfe, 0xff]));
    expect(iconv.decode(out.subarray(2), "UTF-16BE")).toBe("中文\r\n");
  });

  it.each([false, true])("rejects invalid UTF-8 BOM writes and preserves bytes (config=%s)", async (configured) => {
    if (configured) putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "invalid-bom.txt");
    const original = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x62]);
    writeFileSync(p, original);
    await expect(makeWriteOperations().writeFile(p, "a\ufffdb")).rejects.toThrow(/UNKNOWN/);
    expect(readFileSync(p)).toEqual(original);
  });
  it("escapes only unsupported characters in an actual GBK write", async () => {
    putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "escape" });
    const p = join(root, "a.c");
    writeFileSync(p, iconv.encode("// 原文\r\n", "GBK"));
    await makeWriteOperations().writeFile(p, content);
    expect(iconv.decode(readFileSync(p), "GBK")).toBe("int a = b ? c : d; // 中文 \\ud83d\\ude00\r\n");
  });
  it("rejects unsupported GBK characters without changing disk bytes", async () => {
    putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK" });
    const p = join(root, "a.c"), original = iconv.encode("// 原文\r\n", "GBK");
    writeFileSync(p, original);
    await expect(makeWriteOperations().writeFile(p, content)).rejects.toThrow();
    expect(readFileSync(p)).toEqual(original);
  });
  it("does not confuse question-mark bytes with encoding loss", () => {
    expect(escapeUnmappable("? 中文 😀", "GBK")).toBe("? 中文 \\ud83d\\ude00");
    expect(canEncodeAll("丿?\ufeff", "UTF-16LE")).toBe(true);
    expect(unmappableChars("丿?", "UTF-16LE")).toEqual([]);
    expect(canEncodeAll("\ufeff中文", "UTF-8")).toBe(true);
    expect(canEncodeAll("\ud800", "UTF-8")).toBe(false);
  });
  it.each([false, true])("preserves existing UTF-8 CRLF (BOM=%s)", async (bom) => {
    putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "a.txt");
    writeFileSync(p, `${bom ? "\ufeff" : ""}中文\r\n第二行\r\n`);
    await makeWriteOperations().writeFile(p, "修改\n第二行\n");
    expect(readFileSync(p).toString("utf8")).toBe(`${bom ? "\ufeff" : ""}修改\r\n第二行\r\n`);
  });
  it("honors CRLF for a newly created UTF-8 file", async () => {
    putConfig(root, { sourceEncoding: "UTF-8", newFileLineEnding: "CRLF" });
    const p = join(root, "new.txt");
    await makeWriteOperations().writeFile(p, "中文\n下一行\n");
    expect(readFileSync(p).toString("utf8")).toBe("中文\r\n下一行\r\n");
  });
  it("rejects mixed UTF-8 line endings in edit and write", async () => {
    putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "mixed.txt"), original = Buffer.from("中文\r\n第二行\n");
    writeFileSync(p, original);
    await expect(prepareEdit(p, [{ oldText: "第二行", newText: "新行" }], createReadScope())).rejects.toThrow(/混合换行/);
    await expect(makeWriteOperations().writeFile(p, "修改\n")).rejects.toThrow(/混合换行/);
    expect(readFileSync(p)).toEqual(original);
  });
  it.each(["UTF-16LE", "UTF-16BE"])("preserves %s BOM and CRLF without false newline detection", async (enc) => {
    putConfig(root, { sourceEncoding: "GBK" });
    const p = join(root, "wide.txt"), bom = Buffer.from(enc === "UTF-16LE" ? [255, 254] : [254, 255]);
    const text = "中文 Ċč਍\r\n第二行\r\n";
    writeFileSync(p, Buffer.concat([bom, iconv.encode(text, enc)]));
    await makeReadOperations().readFile(p);
    await makeWriteOperations().writeFile(p, text.replace("中文", "修改").replace(/\r\n/g, "\n"));
    expect(readFileSync(p)).toEqual(Buffer.concat([bom, iconv.encode(text.replace("中文", "修改"), enc)]));
  });
  it("does not resurrect a file externally deleted after read", async () => {
    putConfig(root, { sourceEncoding: "GBK" });
    const p = join(root, "gone.c");
    writeFileSync(p, iconv.encode("// 原文\r\n", "GBK"));
    await makeReadOperations().readFile(p); unlinkSync(p);
    await expect(makeWriteOperations().writeFile(p, "// 修改\n")).rejects.toThrow(/删除/);
    expect(existsSync(p)).toBe(false);
  });
  it("cleans temporary files and preserves external edits on pre-rename conflict", async () => {
    const p = join(root, "conflict.txt");
    writeFileSync(p, "external change");
    await expect(atomicReplace(p, Buffer.from("replacement"), Buffer.from("old content"))).rejects.toThrow(/外部进程/);
    expect(readFileSync(p, "utf8")).toBe("external change");
    expect(readdirSync(root).filter(name => name.endsWith(".enpin.tmp"))).toEqual([]);
  });
  it("uses platform-specific path identity", () => {
    expect(normalizePathKey(join(root, "Foo.c"), "win32")).toBe(normalizePathKey(join(root, "foo.c"), "win32"));
    expect(normalizePathKey(join(root, "Foo.c"), "linux")).not.toBe(normalizePathKey(join(root, "foo.c"), "linux"));
  });
  it("passes bytes through when the requested shell encoding is unsupported", () => {
    const t = createOutputTranscoder({ candidates: [], fallbackEncoding: "not-a-real-charset", preferredEncoding: "not-a-real-charset" });
    const bytes = Buffer.from([0x80, 0xff, 0x81]);
    const out = Buffer.concat([t.push(bytes), t.finish()]);
    expect(out).toEqual(bytes);
    expect(t.stats().basis).toContain("不受支持");
  });
  it.skipIf(process.platform === "win32")("retains executable mode", async () => {
    putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "run.sh"); writeFileSync(p, "#!/bin/sh\necho old\n"); chmodSync(p, 0o751);
    await makeWriteOperations().writeFile(p, "#!/bin/sh\necho new\n");
    expect(statSync(p).mode & 0o777).toBe(0o751);
  });
  it.skipIf(process.platform === "win32")("rejects symlinks without replacing them or their targets", async () => {
    putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "target.txt"), link = join(root, "link.txt"); writeFileSync(p, "中文\n"); symlinkSync(p, link);
    await expect(makeWriteOperations().writeFile(link, "修改\n")).rejects.toThrow(/symlink/);
    expect(lstatSync(link).isSymbolicLink()).toBe(true); expect(readFileSync(p, "utf8")).toBe("中文\n");
  });
  it("rejects writing a hard-linked file on every platform and leaves both names intact", async () => {
    putConfig(root, { sourceEncoding: "UTF-8" });
    const p = join(root, "origin.c"), alias = join(root, "alias.c");
    writeFileSync(p, "int a = 1; // 中文\n");
    linkSync(p, alias);
    // A temp-file rename would give the written path a fresh inode and strand the other name.
    await expect(makeWriteOperations().writeFile(p, "int a = 2; // 修改\n")).rejects.toThrow(/硬链接/);
    expect(readFileSync(p, "utf8")).toBe("int a = 1; // 中文\n");
    expect(readFileSync(alias, "utf8")).toBe("int a = 1; // 中文\n");
    expect(statSync(p).nlink).toBe(2);
    expect(readdirSync(root).filter((n) => n.includes(".tmp"))).toEqual([]);
  });
  it.skipIf(!findRg())("supports Rust inline flags and Unicode regex across GBK and UTF-8", async () => {
    putConfig(root, { sourceEncoding: "GBK" });
    writeFileSync(join(root, "gb.c"), iconv.encode("// NEEDLE 中文\n", "GBK"));
    writeFileSync(join(root, "utf.c"), "// NEEDLE 中文\n");
    for (const pattern of ["(?i)needle", "\\p{Han}+"]) {
      const result = await searchFiles(root, { pattern, path: "." });
      expect(result?.text).toContain("gb.c"); expect(result?.text).toContain("utf.c");
      expect(result?.text).not.toContain("�");
    }
  });
});

it("preserves the preimage on rejection across EOL, literal filenames and filesystem states", async () => {
  putConfig(root, { sourceEncoding: "GBK", writeEncoding: "GBK" });
  for (const name of ["motor.c", "电机 [1].c", "..notes.c"]) {
    const file = join(root, name);
    for (const eol of ["\n", "\r\n"]) {
      for (const state of ["stale", "mixed", "unmappable", "read-only", "linked"]) {
        const raw = iconv.encode("// 中文" + eol + "int value;" +
          (state === "mixed" ? (eol === "\n" ? "\r\n" : "\n") : eol), "GBK");
        writeFileSync(file, raw);
        const alias = join(root, "alias.c");
        if (state === "linked") linkSync(file, alias);
        if (state === "read-only") chmodSync(file, 0o444);
        const version = createHash("sha1").update(state === "stale" ? Buffer.from("earlier") : raw).digest("hex");
        const names = readdirSync(root).sort();
        try {
          const text = state === "unmappable" ? "// 中文🚀" : "// 修改";
          await expect(writeFileDetailed(file, text, createReadScope(), version)).rejects.toThrow();
          expect(readFileSync(file)).toEqual(raw);
          expect(readdirSync(root).sort()).toEqual(names);
          if (state === "linked") expect(readFileSync(alias)).toEqual(raw);
        } finally {
          if (state === "read-only") chmodSync(file, 0o644);
          if (state === "linked") unlinkSync(alias);
        }
      }
    }
  }
});
