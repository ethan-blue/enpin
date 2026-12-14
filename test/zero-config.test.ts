// Tests for zero-config self-adaptive read, write, edit, and same-directory sibling inference.
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import iconv from "iconv-lite";
import { makeReadOperations, makeWriteOperations, createReadScope } from "../src/operations";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { clearEncodingNotes } from "../src/notify";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";

const dirs: string[] = [];
function tmp(prefix = "adaptive-"): string {
  const d = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
function put(dir: string, rel: string, data: string | Buffer): string {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  return abs;
}
const edit = (dir: string, file: string, oldText: string, newText: string) =>
  createCharsetEditDefinition(dir, createReadScope()).execute("edit", { path: file, edits: [{ oldText, newText }] },
    undefined, undefined, undefined as never);
const gbk = (t: string) => iconv.encode(t, "GBK");

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("零配置自适应模式：已有文件读写", () => {
  it("无 .enpin.json 时读取 GBK 文件自动解码为 UTF-8，写入时自动保持 GBK 与原行尾", async () => {
    const d = tmp();
    const p = put(d, "A.c", gbk("/* 订单服务 */\r\nint a = 1;\r\n"));
    const r = makeReadOperations();
    const w = makeWriteOperations();

    const got = await r.readFile(p);
    expect(got.toString("utf-8")).toBe("/* 订单服务 */\r\nint a = 1;\r\n");

    await w.writeFile(p, "/* 订单服务（已改） */\nint a = 2;\n");
    const after = readFileSync(p);
    expect(after.equals(gbk("/* 订单服务（已改） */\r\nint a = 2;\r\n"))).toBe(true);
  });

  it("无 .enpin.json 时同一目录下 GBK 与 UTF-8 文件各自保持原编码与行尾", async () => {
    const d = tmp();
    const gbkFile = put(d, "motor.c", gbk("/* 电机控制 */\r\nint m = 1;\r\n"));
    const utf8File = put(d, "readme.md", "# 说明文档\n正文\n");
    await edit(d, gbkFile, "电机控制", "电机位置控制");
    expect(readFileSync(gbkFile).equals(gbk("/* 电机位置控制 */\r\nint m = 1;\r\n"))).toBe(true);
    await edit(d, utf8File, "正文", "更新正文");
    expect(readFileSync(utf8File).toString("utf-8")).toBe("# 说明文档\n更新正文\n");
  });

  it("无 .enpin.json 时同样启用三道写入门禁与混合换行保护", async () => {
    const d = tmp();
    const gbkFile = put(d, "rare.c", gbk("/* 普通注释 */\r\nint r = 1;\r\n"));
    const mixedFile = put(d, "mixed.c", gbk("/* 混合换行 */\r\nint m = 1;\n"));
    const w = makeWriteOperations();

    await expect(w.writeFile(gbkFile, "/* 生僻字 䶇 */\r\nint r = 1;\r\n")).rejects.toThrow(/闸门 1/);
    await expect(edit(d, mixedFile, "int m", "int n")).rejects.toThrow(/混合换行/);
  });
});

describe("零配置自适应模式：同目录邻居推断（新建文件与纯 ASCII 文件加中文）", () => {
  it("同目录存在 GBK+CRLF 的 .c/.h 文件时，新建 .c/.h 或给纯 ASCII .c 加中文自动采用 GBK+CRLF", async () => {
    const d = tmp();
    put(d, "existing1.c", gbk("/* 已有模块一 */\r\nint x = 1;\r\n"));
    put(d, "existing2.h", gbk("/* 已有头文件 */\r\n#define K 1\r\n"));
    const asciiFile = put(d, "ascii.c", "/* english only */\r\nint y = 2;\r\n");
    const newFile = path.join(d, "fresh.c");

    const w = makeWriteOperations();
    await w.writeFile(asciiFile, "/* 新增中文注释 */\nint y = 2;\n");
    expect(readFileSync(asciiFile).equals(gbk("/* 新增中文注释 */\r\nint y = 2;\r\n"))).toBe(true);

    await w.writeFile(newFile, "/* 新建源码文件 */\nint z = 3;\n");
    expect(readFileSync(newFile).equals(gbk("/* 新建源码文件 */\r\nint z = 3;\r\n"))).toBe(true);
  });

  it("空目录或纯 UTF-8 目录下新建文件与纯 ASCII 文件加中文默认采用 UTF-8", async () => {
    const d = tmp();
    const asciiFile = put(d, "ascii.c", "/* ascii */\nint a = 1;\n");
    const newFile = path.join(d, "new.c");

    const w = makeWriteOperations();
    await w.writeFile(asciiFile, "/* 中文 UTF-8 */\nint a = 1;\n");
    expect(readFileSync(asciiFile).equals(Buffer.from("/* 中文 UTF-8 */\nint a = 1;\n", "utf-8"))).toBe(true);

    await w.writeFile(newFile, "/* 新文件 UTF-8 */\n");
    expect(readFileSync(newFile).equals(Buffer.from("/* 新文件 UTF-8 */\n", "utf-8"))).toBe(true);
  });
});

describe("零配置自适应模式：判定复用与目录推断缓存", () => {
  it("读取无法判定的字节时给出 UNKNOWN 提示，且 edit 与 write 均被拒绝", async () => {
    const d = tmp("adaptive-unknown-");
    const bad = put(d, "bad.c", Buffer.concat([Buffer.from("int a = 1;\r\n/* "), Buffer.from([0x81, 0x20]), Buffer.from(" */\r\n")]));
    const notes: string[] = [];
    const r = makeReadOperations(() => {}, (n) => notes.push(n));
    await r.readFile(bad);
    // The adaptive verdict is reused by the read plan, so the bytes stay "unknown" instead of "config/undecidable".
    expect(notes.some((n) => /UNKNOWN/.test(n))).toBe(true);
    await expect(edit(d, bad, "int a = 1;", "int a = 2;")).rejects.toThrow("UNSUPPORTED_FILE");
    await expect(makeWriteOperations().writeFile(bad, "int a = 2;\r\n")).rejects.toThrow(/UNKNOWN|判定/);
    expect(readFileSync(bad).subarray(0, 2)).toEqual(Buffer.from("in"));
  });

  it("同目录推断按目录缓存，并在兄弟文件变化后重新计算", async () => {
    const d = tmp("adaptive-sibling-cache-");
    const sibling = put(d, "legacy.c", gbk("int a = 1; // 中文\r\n"));
    const ascii = put(d, "ascii.c", "int b = 2;\r\n");
    const w = makeWriteOperations();
    await w.writeFile(ascii, "int b = 2; // 中文\r\n");
    expect(readFileSync(ascii)).toEqual(gbk("int b = 2; // 中文\r\n"));
    // Same directory, same siblings: the new file inherits GBK + CRLF from the cached inference.
    const fresh = path.join(d, "ascii2.c");
    await w.writeFile(fresh, "int c = 3; // 中文\n");
    expect(readFileSync(fresh)).toEqual(gbk("int c = 3; // 中文\r\n"));
    // Leave only the sibling, now UTF-8 with a different size: the signature changes and so does the rule.
    rmSync(ascii); rmSync(fresh);
    writeFileSync(sibling, Buffer.from("int a = 1; // 中文 UTF-8 content\r\n", "utf8"));
    const after = path.join(d, "ascii3.c");
    await w.writeFile(after, "int d = 4; // 中文\n");
    // UTF-8 trees inherit no line ending, so a new file keeps the content's own endings.
    expect(readFileSync(after)).toEqual(Buffer.from("int d = 4; // 中文\n", "utf8"));
  });
});
