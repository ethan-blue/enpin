// Tests for shellGuard (tool_call bypass shield), stream-transcode ASCII-prefix + UTF-16 BOM fixes,
// PowerShell dumpCommandPath, and scan-encoding.mjs cross-family + BOM parity.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";
import register from "../src/index";
import { clearConfigCache, stripJsonComments } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { createOutputTranscoder } from "../src/encoding/stream-transcode";
import { dumpCommandPath } from "../src/shell";
import { detectShellEncodingHazard, evaluateShellGuard } from "../src/shell-guard";

const SCANNER = resolve(process.cwd(), "tools", "scan-encoding.mjs");
let dir: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  dir = mkdtempSync(join(tmpdir(), "charset-guard-"));
});

afterEach(() => {
  process.chdir(prevCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe("shellGuard hazard detection", () => {
  it("detects python -c writes/chardet, iconv, sed -i, perl -pi, node -e write, PowerShell writes, and source redirects", () => {
    const blocked = [
      `python -c "open('src/motor.c', 'w').write('hello')"`,
      `python3 -c "import pathlib; pathlib.Path('a.c').write_text('x', encoding='utf-8')"`,
      `python -c "import chardet; print(chardet.detect(open('a.c','rb').read()))"`,
      `iconv -f gbk -t utf-8 a.c > a.utf8.c`,
      `dos2unix src/motor.c`,
      `sed -i 's/old/new/g' src/motor.c`,
      `perl -pi -e 's/foo/bar/g' a.c`,
      `awk -i inplace '{print}' a.c`,
      `node -e "require('fs').writeFileSync('a.c', 'hello')"`,
      `Set-Content -Path src\\motor.c -Value "int x = 1;"`,
      `[System.IO.File]::WriteAllText("a.c", "hello")`,
      `cat <<'EOF' > src/motor.c\nint x = 1;\nEOF`,
      `echo "int x = 1;" > src/motor.c`,
      `bash -c "sed -i 's/1/2/' a.c"`,
    ];
    for (const cmd of blocked) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
  });

  it("allows legitimate read-only scripts, builds, tests, git, and log/null redirects", () => {
    const allowed = [
      "npm run verify",
      "npm test > test.log 2>&1",
      "git status && git diff > changes.patch",
      "python train.py --epochs 10",
      "pytest -q",
      `python -c "print(1 + 2)"`,
      `node -e "console.log(process.version)"`,
      "make -j8 > build.log",
      "echo ok > /dev/null",
      "echo ok > NUL",
      "sed 's/foo/bar/' a.c",
      "Get-Content -Path src\\motor.c -Encoding Default",
    ];
    for (const cmd of allowed) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});

describe("shellGuard evaluation & Pi tool_call hook", () => {
  it("blocks python -c file write by default when .enpin.json applies, honors warn/off, and auto-protects zero-config GBK trees", async () => {
    const gbkFile = join(dir, "motor.c");
    writeFileSync(gbkFile, iconv.encode("/* 电机控制 */\r\nint speed = 10;\r\n", "GBK"));

    // 1. Zero-config GBK directory: blocks automatically without .enpin.json!
    const zc = await evaluateShellGuard(`python -c "open('motor.c', 'w').write('x')"`, dir);
    expect(zc.action).toBe("block");
    expect(zc.rule).toBe("python-inline-write");

    // 2. Explicit .enpin.json modes: block (default) / warn / off
    const cfg = join(dir, ".enpin.json");
    writeFileSync(cfg, JSON.stringify({ sourceEncoding: "GBK" }));
    clearConfigCache();
    expect((await evaluateShellGuard("sed -i 's/10/20/' motor.c", dir)).action).toBe("block");

    writeFileSync(cfg, JSON.stringify({ sourceEncoding: "GBK", shellGuard: "warn" }));
    clearConfigCache();
    expect((await evaluateShellGuard("sed -i 's/10/20/' motor.c", dir)).action).toBe("warn");

    writeFileSync(cfg, JSON.stringify({ sourceEncoding: "GBK", shellGuard: "off" }));
    clearConfigCache();
    expect((await evaluateShellGuard("sed -i 's/10/20/' motor.c", dir)).action).toBe("allow");

    // 3. Pure UTF-8 zero-config workspace stays frictionless.
    const utf8Dir = mkdtempSync(join(tmpdir(), "charset-guard-u8-"));
    try {
      writeFileSync(join(utf8Dir, "app.ts"), "export const x = '你好';\n", "utf8");
      expect((await evaluateShellGuard(`echo "x" > app.ts`, utf8Dir)).action).toBe("allow");
    } finally {
      rmSync(utf8Dir, { recursive: true, force: true });
    }
  });

  it("wires Pi's tool_call event to return { block: true, reason } before bash/powershell executes", async () => {
    writeFileSync(join(dir, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    process.chdir(dir);
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
    register({
      registerTool: () => {},
      registerCommand: () => {},
      on: (name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
    } as never);

    const toolCall = handlers.get("tool_call");
    expect(toolCall).toBeDefined();

    const notices: string[] = [];
    const blocked = (await toolCall!(
      { toolName: "bash", input: { command: `python -c "open('a.c','w').write('hi')"` } },
      { cwd: dir, ui: { notify: (m: string) => notices.push(m) } },
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("shellGuard");
    expect(notices.length).toBe(1);

    const allowed = await toolCall!(
      { toolName: "bash", input: { command: "npm test" } },
      { cwd: dir, ui: { notify: () => {} } },
    );
    expect(allowed).toBeUndefined();
  });
});

describe("stream-transcode & PowerShell dumpCommandPath fixes", () => {
  it("does not lock passthrough on >sampleBytes of pure ASCII so late GBK compiler errors still transcode cleanly", () => {
    const t = createOutputTranscoder({
      candidates: ["GB18030", "GBK"],
      priorityEncoding: "GBK",
      fallbackEncoding: "GBK",
      sampleBytes: 64,
    });
    const asciiPrefix = Buffer.from("Compiling module_001.c ... OK\n".repeat(4), "ascii"); // 120B > 64B
    const gbkError = iconv.encode("src/motor.c(42): 错误：未声明的标识符\r\n", "GBK");
    const out1 = t.push(asciiPrefix);
    const out2 = t.push(gbkError);
    const out3 = t.finish();
    const combined = Buffer.concat([out1, out2, out3]).toString("utf8");
    expect(combined).toContain("Compiling module_001.c ... OK");
    expect(combined).toContain("错误：未声明的标识符");
    expect(combined).not.toContain("\ufffd");
    expect(t.stats().mode).toBe("transcoded");
  });

  it("transcodes UTF-16LE BOM shell output as UTF-16LE instead of falling back to GB18030", () => {
    const t = createOutputTranscoder({
      candidates: ["GB18030", "GBK"],
      priorityEncoding: "GBK",
      fallbackEncoding: "GB18030",
      sampleBytes: 64,
    });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode("中文状态：正常\r\n", "utf16le")]);
    const out = Buffer.concat([t.push(utf16), t.finish()]).toString("utf8");
    expect(out).toContain("中文状态：正常");
    expect(t.stats().mode).toBe("transcoded");
    expect(t.stats().encoding).toBe("UTF-16LE");
  });

  it("parses PowerShell Get-Content flags with values and rejects output redirects", () => {
    expect(dumpCommandPath("Get-Content -Path src\\motor.c -Encoding Default")).toBe("src\\motor.c");
    expect(dumpCommandPath("gc -LiteralPath 'src/a b.c' -TotalCount 20")).toBe("src/a b.c");
    expect(dumpCommandPath("cat src/motor.c > out.txt")).toBeNull();
  });
});

describe("tools/scan-encoding.mjs v0.1.5 parity", () => {
  it("scaffolds Shift_JIS and Big5 repos accurately instead of misclassifying as GBK, and catches damaged BOM + UTF-32LE", () => {
    // 1. Shift_JIS repository: must infer Shift_JIS, NOT GBK!
    const jpDir = mkdtempSync(join(tmpdir(), "scan-sjis-"));
    try {
      writeFileSync(
        join(jpDir, "app.c"),
        iconv.encode("// システム起動処理とテストプログラムの初期化\r\nint main() { return 0; }\r\n", "Shift_JIS"),
      );
      execFileSync(process.execPath, [SCANNER, jpDir, "--init"], { encoding: "utf8" });
      const cfg = JSON.parse(stripJsonComments(readFileSync(join(jpDir, ".enpin.json"), "utf8")));
      expect(cfg.sourceEncoding).toBe("Shift_JIS");
    } finally {
      rmSync(jpDir, { recursive: true, force: true });
    }

    // 2. Damaged UTF-8 BOM + UTF-32LE binary guard
    const bomDir = mkdtempSync(join(tmpdir(), "scan-bom-"));
    try {
      writeFileSync(join(bomDir, "bad_bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0xfe, 0x80]));
      writeFileSync(join(bomDir, "utf32.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]));
      const out = execFileSync(process.execPath, [SCANNER, bomDir, "--list-unknown"], { encoding: "utf8" });
      expect(out).toContain("bad_bom.txt");
      expect(out).not.toContain("utf32.bin");
    } finally {
      rmSync(bomDir, { recursive: true, force: true });
    }
  });
});
