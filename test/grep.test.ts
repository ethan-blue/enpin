import { describe, it, expect, beforeEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import iconv from "iconv-lite";
import { searchFiles, buildEncodingPasses, findRg, resetRgCache } from "../src/grep";
import { clearConfigCache, type FoundConfig } from "../src/config";

let root: string;
beforeEach(() => {
  clearConfigCache();
  root = mkdtempSync(join(tmpdir(), "grep-"));
});

describe("findRg", () => {
  it("returns a usable rg path in this environment", () => {
    const rg = findRg();
    expect(rg).toBeTruthy();
  });
});

it.skipIf(process.platform !== "win32")("recovers from an unlaunchable preferred rg without changing search outcomes", async () => {
  const normal = findRg();
  const valid = normal && isAbsolute(normal) ? normal
    : (process.env.PATH ?? "").split(delimiter)
      .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
      .filter((dir) => isAbsolute(dir))
      .map((dir) => join(dir, "rg.exe"))
      .find((bin) => existsSync(bin));
  if (!valid) throw new Error("Windows rg regression requires a normal rg binary on PATH or in the Pi tool cache");

  const home = join(root, "home");
  const preferred = join(home, ".pi", "agent", "bin");
  // Chocolatey launchers rely on files next to the original executable.
  const fallback = dirname(valid);
  const src = join(root, "src");
  mkdirSync(preferred, { recursive: true });
  mkdirSync(src);
  writeFileSync(join(preferred, "rg.exe"), "ordinary non-executable text");
  writeFileSync(join(src, "motor.c"), "int NEEDLE = 7;\n");

  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", fallback + delimiter + (process.env.PATH ?? ""));
  resetRgCache();
  try {
    const search = (pattern: string, literal: boolean) => searchFiles(root, { path: "src", pattern, literal });
    expect(await search("NEEDLE", true)).toMatchObject({ status: "ok", text: "motor.c:1: int NEEDLE = 7;" });
    expect(await search("NO_SUCH_SYMBOL", true)).toMatchObject({ status: "ok", text: "No matches found" });
    expect(await search("(", false)).toMatchObject({ status: "failed", error: expect.stringContaining("regex parse error") });
  } finally {
    vi.unstubAllEnvs();
    resetRgCache();
  }
});

const cfg = (o: Record<string, unknown> = { sourceEncoding: "UTF-8" }) =>
  writeFileSync(join(root, ".enpin.json"), JSON.stringify(o));

describe("searchFiles 多编码搜索", () => {
  it.each([true, false])("finds BOM-marked UTF-16 in the automatic pass (literal=%s)", async (literal) => {
    for (const [name, encoding, bom] of [["be", "utf16be", "feff"], ["le", "utf16le", "fffe"]]) {
      writeFileSync(join(root, name + ".txt"), Buffer.concat([
        Buffer.from(bom, "hex"), iconv.encode("开头\r\n控制 NEEDLE\r\n结尾", encoding),
      ]));
    }
    const result = await searchFiles(root, { pattern: literal ? "NEEDLE" : "\\p{Han}+ NEEDLE", literal, context: 1 });
    expect(result?.text).toBe([
      "be.txt-1- 开头", "be.txt:2: 控制 NEEDLE", "be.txt-3- 结尾",
      "le.txt-1- 开头", "le.txt:2: 控制 NEEDLE", "le.txt-3- 结尾",
    ].join("\n"));
  });

  it("shows ASCII-only hit lines without classifying the file, including undecodable text", async () => {
    // One lead byte followed by an impossible trail byte: no candidate encoding round-trips, so the file is undecidable.
    writeFileSync(join(root, "damaged.c"), Buffer.concat([
      Buffer.from("#define NEEDLE 224\r\n/* "), Buffer.from([0x81, 0x20]), Buffer.from(" */\r\nint x = 0; // 中文 NEEDLE\r\n"),
    ]));
    const hit = await searchFiles(root, { pattern: "NEEDLE", literal: true });
    expect(hit?.text).toBe("damaged.c:1: #define NEEDLE 224");
    const withContext = await searchFiles(root, { pattern: "NEEDLE", literal: true, context: 2 });
    // Context needs the encoding; the exact ASCII match line is still reported on its own.
    expect(withContext?.text.split("\n")[0]).toBe("damaged.c:1: #define NEEDLE 224");
    expect(withContext?.text).not.toContain("damaged.c-2-");
    // The line with non-ASCII bytes cannot be verified against a known encoding and stays hidden.
    expect(withContext?.text).not.toMatch(/damaged\.c:3:/);
  });

  it("never surfaces binary files through the ASCII fast path", async () => {
    writeFileSync(join(root, "bin.c"), Buffer.concat([Buffer.from("int NEEDLE = 1;\r\nchar buf[2] = \""), Buffer.from([0, 0]), Buffer.from("\";\r\n")]));
    const result = await searchFiles(root, { pattern: "NEEDLE", literal: true });
    expect(result?.text).toBe("No matches found");
  });

  it("uses ripgrep's LF-delimited line numbers when a line contains bare CR", async () => {
    writeFileSync(join(root, "text.txt"), "prefix\rNEEDLE\r\nlast");
    const result = await searchFiles(root, { pattern: "NEEDLE", literal: true, context: 1 });
    expect(result?.text).toBe("text.txt:1: prefixNEEDLE\ntext.txt-2- last");
  });

  it("finds ASCII pattern in a UTF-8 file", async () => {
    cfg();
    writeFileSync(join(root, "a.txt"), "hello world\nfoo bar\n", "utf-8");
    const out = await searchFiles(root, { pattern: "foo" });
    expect(out).not.toBeNull();
    expect(out!.text).toContain("a.txt");
    expect(out!.text).toContain("foo bar");
  });

  it("GB18030 目录搜索中文命中", async () => {
    cfg({ sourceEncoding: "GB18030" });
    writeFileSync(join(root, "cn.txt"), iconv.encode("第一行\n这里有标记内容\n末行\n", "GB18030"));
    const out = await searchFiles(root, { pattern: "标记" });
    expect(out).not.toBeNull();
    expect(out!.text).toContain("cn.txt");
    expect(out!.text).toContain("这里有标记内容");
    expect(out!.searchedWith.length).toBeGreaterThan(1);
  });

  it("支持搜索配置树下的隐藏文件", async () => {
    cfg();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".env"), "SECRET_TOKEN=abc\n", "utf-8");
    writeFileSync(join(root, ".github", "w.yml"), "SECRET_TOKEN: xyz\n", "utf-8");
    const out = await searchFiles(root, { pattern: "SECRET_TOKEN" });
    expect(out!.text).toContain(".env");
    expect(out!.text).toContain(".github/w.yml");
  });

  it("同目录混有 UTF-8 与 GBK 文件时双侧命中且按 file:line 去重", async () => {
    cfg({ sourceEncoding: "GB18030" });
    writeFileSync(join(root, "gb.txt"), iconv.encode("根目录标记\n", "GB18030"));
    writeFileSync(join(root, "u8.txt"), "文档里的标记\n", "utf-8");
    const out = await searchFiles(root, { pattern: "标记" });
    expect(out!.text).toContain("根目录标记");
    expect(out!.text).toContain("文档里的标记");
    const hits = out!.text.split("\n").filter((l) => l.includes("标记"));
    expect(hits).toHaveLength(2);
  });

  it("过滤 UTF-8 文件在 GBK 搜索趟下的乱码伪命中", async () => {
    cfg({ sourceEncoding: "GB18030" });
    const real = "中文报警";
    const utf8Bytes = Buffer.from(real, "utf-8");
    const mojibake = iconv.decode(utf8Bytes, "GBK");
    writeFileSync(join(root, "u8.txt"), utf8Bytes);
    const out = await searchFiles(root, { pattern: mojibake });
    expect(out!.text).toBe("No matches found");
  });

  it("respects glob include filter", async () => {
    cfg();
    writeFileSync(join(root, "keep.py"), "needle\n", "utf-8");
    writeFileSync(join(root, "skip.txt"), "needle\n", "utf-8");
    const out = await searchFiles(root, { pattern: "needle", glob: "*.py" });
    expect(out!.text).toContain("keep.py");
    expect(out!.text).not.toContain("skip.txt");
  });

  it("excludes node_modules / .git / .svn by default", async () => {
    cfg();
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, ".svn"));
    writeFileSync(join(root, "node_modules", "x.txt"), "needle\n", "utf-8");
    writeFileSync(join(root, ".svn", "pristine.txt"), "needle\n", "utf-8");
    writeFileSync(join(root, "top.txt"), "needle\n", "utf-8");
    const out = await searchFiles(root, { pattern: "needle" });
    expect(out!.text).toContain("top.txt");
    expect(out!.text).not.toContain("x.txt");
    expect(out!.text).not.toContain("pristine");
  });

  it("literal mode treats pattern as fixed string", async () => {
    cfg();
    writeFileSync(join(root, "a.txt"), "a.b\naxb\n", "utf-8");
    const out = await searchFiles(root, { pattern: "a.b", literal: true });
    expect(out!.text).toContain("a.b");
    expect(out!.text).not.toContain("axb");
  });

  it("ignoreCase matches case-insensitively", async () => {
    cfg();
    writeFileSync(join(root, "a.txt"), "Hello NEEDLE\n", "utf-8");
    const out = await searchFiles(root, { pattern: "needle", ignoreCase: true });
    expect(out!.text).toContain("NEEDLE");
  });

  it("context lines are decoded with the file's own encoding", async () => {
    cfg({ sourceEncoding: "GB18030" });
    writeFileSync(
      join(root, "a.txt"),
      iconv.encode("第一行 中文\n第二行 needle\n第三行 中文\n", "GB18030"),
    );
    const out = await searchFiles(root, { pattern: "needle", context: 1 });
    expect(out!.text).toContain("第一行 中文");
    expect(out!.text).toContain("第二行 needle");
    expect(out!.text).toContain("第三行 中文");
    expect(out!.text).toContain("a.txt-1- 第一行 中文");
  });

  it("returns 'No matches found'", async () => {
    cfg();
    writeFileSync(join(root, "a.txt"), "hello\n", "utf-8");
    const out = await searchFiles(root, { pattern: "zzz_nope_xyz" });
    expect(out!.text).toBe("No matches found");
  });

  it("searches a single file when path points at a file", async () => {
    cfg();
    writeFileSync(join(root, "a.txt"), "needle here\n", "utf-8");
    writeFileSync(join(root, "b.txt"), "nothing\n", "utf-8");
    const out = await searchFiles(root, { pattern: "needle", path: "a.txt" });
    expect(out!.text).toContain("needle here");
    expect(out!.text).not.toContain("b.txt");
  });

  it("limit 截断提示与内置格式一致", async () => {
    cfg();
    for (let i = 0; i < 5; i++) writeFileSync(join(root, `f${i}.txt`), "needle\n", "utf-8");
    const mine = await searchFiles(root, { pattern: "needle", limit: 1 });
    expect(mine!.details.matchLimitReached).toBe(1);
    expect(mine!.text).toContain("1 matches limit reached. Use limit=2 for more, or refine pattern");
  });
});

describe("filesOnly limit and deterministic ordering", () => {
  it("does not report the files limit when matching files exactly fill it", async () => {
    cfg();
    for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(root, name), "needle\n", "utf-8");
    const exact = await searchFiles(root, { pattern: "needle", literal: true, filesOnly: true, limit: 3 });
    expect(exact!.text).toBe("a.txt (1)\nb.txt (1)\nc.txt (1)");
    expect(exact!.details.matchLimitReached).toBeUndefined();
    const beyond = await searchFiles(root, { pattern: "needle", literal: true, filesOnly: true, limit: 2 });
    // ripgrep streams matches in walk order, so only the count, membership and order are fixed.
    const rows = beyond!.text.split("\n\n")[0].split("\n");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.split(" ")[0]).every((f) => ["a.txt", "b.txt", "c.txt"].includes(f))).toBe(true);
    expect(rows).toEqual([...rows].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(beyond!.details.matchLimitReached).toBe(2);
    expect(beyond!.text).toContain("2 files limit reached. Use limit=4 for more, or refine pattern");
  });

  it("keeps the exact-limit rule across concurrent encoding passes", async () => {
    cfg({ sourceEncoding: "GB18030" });
    writeFileSync(join(root, "gb1.c"), iconv.encode("// 标记一\r\n", "GB18030"));
    writeFileSync(join(root, "gb2.c"), iconv.encode("// 标记二\r\n", "GB18030"));
    writeFileSync(join(root, "u8.md"), "# 标记三\n", "utf-8");
    const exact = await searchFiles(root, { pattern: "标记", literal: true, filesOnly: true, limit: 3 });
    expect(exact!.searchedWith).toEqual(["UTF-8", "GB18030"]);
    expect(exact!.text).toBe("gb1.c (1)\ngb2.c (1)\nu8.md (1)");
    expect(exact!.details.matchLimitReached).toBeUndefined();
    const beyond = await searchFiles(root, { pattern: "标记", literal: true, filesOnly: true, limit: 2 });
    // Concurrent passes race to fill the limit, so only the count, membership and order are fixed.
    const rows = beyond!.text.split("\n\n")[0].split("\n");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.split(" ")[0]).every((f) => ["gb1.c", "gb2.c", "u8.md"].includes(f))).toBe(true);
    expect(rows).toEqual([...rows].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(beyond!.details.matchLimitReached).toBe(2);
    expect(beyond!.text).toContain("2 files limit reached");
  });

  it("orders non-paged, paged and filesOnly rows by byte-order path comparison", async () => {
    cfg();
    // Locale collation sorts alpha < Beta < Zeta; byte order sorts Beta < Zeta < alpha.
    writeFileSync(join(root, "alpha.txt"), "needle 1\nneedle 2\n", "utf-8");
    writeFileSync(join(root, "Beta.md"), "needle\n", "utf-8");
    writeFileSync(join(root, "Zeta.txt"), "needle\n", "utf-8");
    const lines = await searchFiles(root, { pattern: "needle", literal: true });
    expect(lines!.text.split("\n")).toEqual([
      "Beta.md:1: needle",
      "Zeta.txt:1: needle",
      "alpha.txt:1: needle 1",
      "alpha.txt:2: needle 2",
    ]);
    const files = await searchFiles(root, { pattern: "needle", literal: true, filesOnly: true });
    expect(files!.text.split("\n")).toEqual(["Beta.md (1)", "Zeta.txt (1)", "alpha.txt (2)"]);
    const paged = await searchFiles(root, { pattern: "needle", literal: true, page: {} });
    expect(paged!.text).toBe(lines!.text);
  });
});

describe("与内置 grep 的行为对齐", () => {
  it("无配置目录同样支持混合编码中文搜索", async () => {
    writeFileSync(join(root, "gb.c"), iconv.encode("/* 零配置中文标记 */\r\nint x = 1;\r\n", "GBK"));
    writeFileSync(join(root, "u8.md"), "# 零配置中文标记\n", "utf-8");
    const out = await searchFiles(root, { pattern: "零配置中文标记" });
    expect(out).not.toBeNull();
    expect(out!.text).toContain("gb.c");
    expect(out!.text).toContain("u8.md");
  });

  it("无配置目录命中结果集合与内置 grep 一致", async () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, ".hidden.txt"), "needle hidden\n", "utf-8");
    writeFileSync(join(root, "sub", "b.txt"), "中文 needle\n", "utf-8");
    const { createGrepToolDefinition } = await import("@earendil-works/pi-coding-agent");
    const { createEncodingGrepDefinition } = await import("../src/grep");
    type Def = { execute: (...a: unknown[]) => Promise<{ content: [{ text?: string }] }> };
    const call = async (def: Def) => {
      const r = await def.execute("tc", { pattern: "needle" }, undefined, () => {}, {} as never);
      return (r.content[0] as { text: string }).text;
    };
    const asDef = (d: unknown) => d as Def;
    const builtin = asDef(createGrepToolDefinition(root));
    const mine = asDef(createEncodingGrepDefinition(root));
    const a = (await call(mine)).split("\n").sort();
    const b = (await call(builtin)).split("\n").sort();
    expect(a).toEqual(b);
    expect(a.join("\n")).toContain(".hidden.txt:1: needle hidden");
    expect(a.join("\n")).toContain("sub/b.txt:1: 中文 needle");
  });

  it("findRg 优先命中 ~/.pi/agent/bin/rg", async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const fs = await import("node:fs");
    const p = path.join(os.homedir(), ".pi", "agent", "bin", process.platform === "win32" ? "rg.exe" : "rg");
    if (!fs.existsSync(p)) return;
    const { resetRgCache } = await import("../src/grep");
    resetRgCache();
    expect(findRg()).toBe(p);
  });
});

describe("buildEncodingPasses", () => {
  const found = (config: unknown): FoundConfig => ({ config: config as never, configDir: root, warnings: [] });

  it("纯 ASCII pattern 只跑 UTF-8 一趟", () => {
    expect(buildEncodingPasses(found({ sourceEncoding: "GB18030", autoCandidates: ["GB18030"] }), "needle")).toEqual([
      "UTF-8",
    ]);
  });
  it("中文 pattern 将 GB 族合并为 GB18030 一趟", () => {
    const p = buildEncodingPasses(
      found({ sourceEncoding: "GBK", autoCandidates: ["GB18030", "GBK", "GB2312", "Big5"] }),
      "标记",
    );
    expect(p).toEqual(["UTF-8", "BIG5", "GB18030"]);
  });
  it("单字节编码不进入非 ASCII 搜索趟", () => {
    expect(
      buildEncodingPasses(
        found({ sourceEncoding: "UTF-8", overrides: [{ pattern: "*.properties", encoding: "ISO-8859-1" }] }),
        "标记",
      ),
    ).toEqual(["UTF-8"]);
  });
  it("override 声明的 Big5 进入搜索趟集合", () => {
    const p = buildEncodingPasses(
      found({ sourceEncoding: "UTF-8", overrides: [{ pattern: "tw/**", encoding: "Big5" }] }),
      "標記",
    );
    expect(p).toContain("BIG5");
  });
  it("无配置时：纯 ASCII pattern 仅跑 UTF-8，非 ASCII pattern 自动跑 UTF-8 + GB18030", () => {
    expect(buildEncodingPasses(null, "needle")).toEqual(["UTF-8"]);
    expect(buildEncodingPasses(null, "标记")).toEqual(["UTF-8", "GB18030"]);
  });
});
