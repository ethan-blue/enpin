// Tests for shellGuard (tool_call bypass shield), stream-transcode ASCII-prefix + UTF-16 BOM fixes,
// PowerShell dumpCommandPath, and scan-encoding.mjs cross-family + BOM parity.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("shellGuard compound-command & wrapper bypasses", () => {
  it("inspects commands after control keywords, brace groups, negation, eval, and heredoc scripts", () => {
    const blocked = [
      `if [ -f x.c ]; then sed -i 's/a/b/' x.c; fi`,
      `if true; then echo ok; else python3 -c "open('a.c','w').write('x')"; fi`,
      `for f in *.c; do sed -i 's/a/b/' "$f"; done`,
      `while read f; do perl -pi -e 's/a/b/' "$f"; done`,
      `elif [ -d src ]; then iconv -f gbk -t utf-8 src/a.c; else echo skip; fi`,
      `{ sed -i 's/a/b/' x.c; }`,
      `! sed -i 's/a/b/' x.c`,
      `eval "sed -i 's/a/b/' x.c"`,
      `eval 'iconv -f gbk -t utf-8 a.c'`,
      `function fix { sed -i 's/a/b/' x.c; }`,
      `bash <<'EOF'\nsed -i 's/a/b/' x.c\nEOF`,
    ];
    for (const cmd of blocked) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
    const hit = detectShellEncodingHazard(`if [ -f x.c ]; then sed -i 's/a/b/' x.c; fi`);
    expect(hit?.rule).toBe("inplace-stream-edit");
    expect(hit?.targets).toContain("x.c");
    expect(detectShellEncodingHazard(`eval "sed -i 's/a/b/' x.c"`)?.rule).toBe("inplace-stream-edit");
  });

  it("unwraps parallel, find -exec, and option arguments of nice/time/xargs/env", () => {
    const blocked: [string, string][] = [
      [`parallel sed -i 's/a/b/' ::: *.c`, "inplace-stream-edit"],
      [`parallel -j4 "sed -i s/a/b/" ::: *.c`, "inplace-stream-edit"],
      [`find . -name '*.c' -exec sed -i 's/a/b/' {} \\;`, "inplace-stream-edit"],
      [`find . -name '*.c' -execdir python3 -c "open('a.c','w').write('x')" {} +`, "python-inline-write"],
      [`find . -name '*.c' -ok perl -pi -e 's/a/b/' {} ;`, "inplace-stream-edit"],
      [`find . -exec sh -c 'sed -i "s/a/b/" "$1"' _ {} \\;`, "inplace-stream-edit"],
      [`nice -n 19 sed -i 's/a/b/' x.c`, "inplace-stream-edit"],
      [`nice --adjustment=5 iconv -f gbk -t utf-8 a.c`, "transcode-cli"],
      [`time -o timing.txt sed -i 's/a/b/' x.c`, "inplace-stream-edit"],
      [`xargs -a files.txt sed -i 's/a/b/'`, "inplace-stream-edit"],
      [`xargs -n 1 -P 4 sed -i 's/a/b/'`, "inplace-stream-edit"],
      [`env -S "sed -i 's/a/b/' x.c"`, "inplace-stream-edit"],
      [`env -S 'iconv -f gbk -t utf-8 a.c'`, "transcode-cli"],
      [`timeout 30 sed -i 's/a/b/' x.c`, "inplace-stream-edit"],
      [`watch -n 5 sed -i 's/a/b/' x.c`, "inplace-stream-edit"],
      [`sudo -u builder python3 -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`npx -c "sed -i 's/a/b/' a.c"`, "inplace-stream-edit"],
    ];
    for (const [cmd, rule] of blocked) {
      const hit = detectShellEncodingHazard(cmd);
      expect(hit, cmd).not.toBeNull();
      expect(hit?.rule, cmd).toBe(rule);
    }
    // Option values are never mistaken for the command, and read-only wrapped commands stay clean.
    for (const cmd of [
      `nice -n 19 echo ok`,
      `time -o t.txt echo ok`,
      `xargs -a files.txt echo`,
      `env -S "echo hi"`,
      `timeout 10 npm test > test.log`,
      `parallel echo {} ::: a.c b.c`,
      `find . -name '*.c' -exec grep foo {} \\;`,
      `watch -n 2 git status`,
      `! grep -q foo a.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});

describe("shellGuard heredoc pipelines & redirect operators", () => {
  it("parses pipelines after a heredoc instead of swallowing them into the heredoc body", () => {
    const tee = detectShellEncodingHazard(`cat <<EOF | tee a.c\nint x = 1;\nEOF`);
    expect(tee?.rule).toBe("shell-redirect-write");
    expect(tee?.targets).toEqual(["a.c"]);
    const piped = detectShellEncodingHazard(`cat <<EOF | sed 's/a/b/' > g.c\nint x = 1;\nEOF`);
    expect(piped?.rule).toBe("shell-redirect-write");
    expect(piped?.targets).toEqual(["g.c"]);
    for (const cmd of [
      `cat <<'EOF' | awk '{print}' > out.c\nx\nEOF`,
      "cat <<EOF|tr -d '\\r' > b.c\r\nline\r\nEOF",
      `printf 'int x = 1;' | dd of=a.c`,
      `echo 'int x = 1;' | sponge a.c`,
      `cat a.c | tr -d '\\r' > b.c`,
      `cat <<EOF > data.csv\na,b\nEOF`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
    // A transcoder feeding a file through a filter is still a conversion, not a read.
    expect(detectShellEncodingHazard(`iconv -f gbk -t utf-8 a.c | grep foo > b.c`)?.rule).toBe("transcode-cli");
  });

  it("recognizes >|, >>|, &>, and &>> as file redirects while leaving stderr-only and sink redirects alone", () => {
    for (const cmd of [`echo x >| a.c`, `echo x >>| a.c`, `echo x &> notes.txt`, `echo x &>> notes.txt`, `cat a.c &> b.c`]) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
    expect(detectShellEncodingHazard(`echo x >| a.c`)?.targets).toEqual(["a.c"]);
    expect(detectShellEncodingHazard(`echo x &> notes.txt`)?.rule).toBe("shell-redirect-write");
    for (const cmd of [`npm test &> test.log`, `echo hi >| /dev/null`, `cmd /c echo hi &> run.log`, `cat a.c | grep foo | head -n 3`, `git log | head > notes.txt`]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});

describe("shellGuard PowerShell bypasses", () => {
  it("inspects scriptblock heads, block comments, Tee-Object, New-Item -Value, sc/ac aliases, .NET writers, and Start-Process redirects", () => {
    const encoded = Buffer.from("Set-Content a.c 'x'", "utf16le").toString("base64");
    const blocked: [string, string][] = [
      [`pwsh -Command "& { Set-Content a.c 'x' }"`, "powershell-file-write"],
      [`pwsh -Command "if (1) { Set-Content a.c 'x' }"`, "powershell-file-write"],
      [`pwsh -Command "try { Set-Content a.c 'x' } catch {}"`, "powershell-file-write"],
      [`pwsh -Command "foreach ($f in *.c) { Set-Content $f 'x' }"`, "powershell-file-write"],
      [`pwsh -Command { Set-Content a.c 'x' }`, "powershell-file-write"],
      [`pwsh -Command "<# rewrite #> Set-Content a.c 'x'"`, "powershell-file-write"],
      [`Get-Content a.c | Tee-Object -FilePath b.c`, "shell-redirect-write"],
      [`gc a.c | tee-object b.c`, "shell-redirect-write"],
      [`New-Item -Path a.c -Value "int x = 1;"`, "powershell-file-write"],
      [`ni a.c -Value 'x'`, "powershell-file-write"],
      [`New-Item a.c -ItemType File -Val "int x = 1;" -Force`, "powershell-file-write"],
      [`Set-Item -Path a.c -Value "int x = 1;"`, "powershell-file-write"],
      [`sc a.c "int x = 1;"`, "powershell-file-write"],
      [`ac notes.txt "line"`, "powershell-file-write"],
      [`[IO.File]::AppendAllText("a.c", "x")`, "powershell-file-write"],
      [`[System.IO.File]::CreateText("a.c")`, "powershell-file-write"],
      [`[IO.File]::OpenWrite("a.c")`, "powershell-file-write"],
      [`[IO.StreamWriter]::new("a.c")`, "powershell-file-write"],
      [`New-Object System.IO.StreamWriter a.c`, "powershell-file-write"],
      [`Start-Process python -ArgumentList gen.py -RedirectStandardOutput a.c`, "powershell-file-write"],
      [`saps py -RedirectStandardError err.txt`, "powershell-file-write"],
      [`Get-Process | Export-Csv -Path procs.csv -Encoding Default`, "powershell-file-write"],
      [`pwsh -EncodedCommand ${encoded}`, "powershell-file-write"],
    ];
    for (const [cmd, rule] of blocked) {
      const hit = detectShellEncodingHazard(cmd);
      expect(hit, cmd).not.toBeNull();
      expect(hit?.rule, cmd).toBe(rule);
    }
    for (const cmd of [
      `sc query type= service`,
      `sc \\\\localhost query`,
      `Start-Process notepad`,
      `Start-Process python -ArgumentList gen.py -Wait`,
      `New-Item -ItemType Directory -Path out`,
      `Get-Content a.c | Tee-Object -Variable copy`,
      `[IO.File]::ReadAllText("a.c")`,
      `New-Object System.IO.StreamReader a.c`,
      `[IO.File]::OpenText("a.c")`,
      `Write-Output "never run Set-Content on a.c"`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});

describe("shellGuard versioned interpreters & additional writers", () => {
  it("catches versioned interpreters, runner wrappers, deno eval, bun -e, fs.writeSync, fileinput inplace, and clang-format -i", () => {
    const blocked: [string, string][] = [
      [`python3.12 -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`pypy3 -c "import pathlib; pathlib.Path('a.c').write_text('x')"`, "python-inline-write"],
      [`py -3 -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`node22 -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`node -e "require('fs').writeSync(1, 'x')"`, "node-inline-write"],
      [`node -e "const fs = require('fs'); const fd = fs.openSync('a.c', 'w'); fs.writeSync(fd, 'x')"`, "node-inline-write"],
      [`bun -e "await Bun.file('a.c').write('x')"`, "node-inline-write"],
      [`deno eval "Deno.writeTextFileSync('a.c','x')"`, "node-inline-write"],
      [`deno eval "Deno.writeTextFile('a.c', 'x')"`, "node-inline-write"],
      [`tsx -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`ts-node -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`npx tsx -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`npx ts-node -T -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`uv run python -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`uv run --python 3.12 sed -i 's/a/b/' a.c`, "inplace-stream-edit"],
      [`poetry run sed -i 's/a/b/' a.c`, "inplace-stream-edit"],
      [`pipenv run python -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`conda run -n env python -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`pnpm exec tsx -e "require('fs').writeFileSync('a.c','x')"`, "node-inline-write"],
      [`python -c "import fileinput; [print(l) for l in fileinput.input('a.c', inplace=True)]"`, "python-inline-write"],
      [`clang-format -i src/motor.c`, "inplace-stream-edit"],
      [`clang-format-18 -i a.c`, "inplace-stream-edit"],
      [`ruby -e "File.write('a.c', 'x')"`, "ruby-inline-write"],
      [`ruby -e "File.open('a.c', 'w') { |f| f.write('x') }"`, "ruby-inline-write"],
    ];
    for (const [cmd, rule] of blocked) {
      const hit = detectShellEncodingHazard(cmd);
      expect(hit, cmd).not.toBeNull();
      expect(hit?.rule, cmd).toBe(rule);
    }
    for (const cmd of [
      `deno run --allow-write gen.ts`,
      `clang-format a.c`,
      `clang-format --dry-run a.c`,
      `tsx scripts/build.ts`,
      `uv run pytest -q`,
      `poetry run python train.py`,
      `npx vitest run`,
      `npm run verify`,
      `python -c "import fileinput; print(list(fileinput.input('a.c')))"`,
      `node -e "console.log(process.version)"`,
      `ruby -e "puts File.read('a.c')"`,
      `ruby -e "File.open('a.c').each_line { |l| puts l }"`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});

describe("shellGuard false-positive fixes", () => {
  it("does not treat perl/ruby/sed module or script flags as in-place editing", () => {
    for (const cmd of [
      `perl -MFile::Copy -e 'copy("a.c", "b.c")'`,
      `perl -MList::Util=shuffle -e 'print 1'`,
      `perl -Mstrict -w -e 'print 1'`,
      `perl -CSD -pe 's/a/b/' a.c`,
      `perl -e 'print 1' a.c`,
      `perl -Ilib -e 'print 1'`,
      `ruby -rminitest/autorun -e 'puts 1'`,
      `ruby -rfileutils -e 'puts 1'`,
      `ruby -Ku -e 'puts 1'`,
      `ruby -e 'puts File.read("a.c")'`,
      `ruby -e 'puts 1' a.c`,
      `sed -finc.sed a.c`,
      `sed -ne 's/a/b/p' a.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
    // Real in-place switches stay blocked in every bundling.
    for (const cmd of [
      `perl -pi -e 's/a/b/' a.c`,
      `perl -i.bak -p code.pl a.c`,
      `perl -nip -e 's/a/b/' a.c`,
      `perl -i -p -e 's/a/b/' a.c`,
      `ruby -i -pe 'gsub(/a/, "b")' a.c`,
      `ruby -pi.bak -e 'gsub(/a/, "b")' a.c`,
      `ruby -i.bak script.rb a.c`,
      `ruby -w -i -e 'gsub(/a/, "b")' a.c`,
      `sed -i"" 's/a/b/' src/motor.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
  });

  it("ignores stdout/stderr/in-memory writes and read-only opens but still catches inline Python file writes", () => {
    for (const cmd of [
      `python -c "import sys; sys.stdout.write('ok')"`,
      `python -c "sys.stderr.write('warn')"`,
      `python -c "import sys; sys.stdout.buffer.write(b'x')"`,
      `python -c "import io; b = io.BytesIO(); b.write(b'x'); print(b.getvalue())"`,
      `python -c "from io import BytesIO; BytesIO().write(b'x')"`,
      `python -c "import io; s = io.StringIO(); s.write('x')"`,
      `python -c "print(open('warm.txt').read())"`,
      `python -c "print(open('windows.c', 'rb').read())"`,
      `python -c "print(open('a.c', encoding='gbk').read())"`,
      `python -c "import codecs; print(codecs.open('a.c', encoding='gbk').read())"`,
      `python -c "import codecs; print(codecs.open('a.c', 'r', 'gbk').read())"`,
      `python -c "import pathlib; print(pathlib.Path('a.c').read_text())"`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
    for (const cmd of [
      `python -c "open('a.c', 'w').write('x')"`,
      `python -c "open('a.c','wb').write(b'x')"`,
      `python -c "open('a.c', mode='a').write('x')"`,
      `python -c "open('a.c', 'r+').write('x')"`,
      `python -c "import codecs; codecs.open('a.c', 'w', 'gbk').write('x')"`,
      `python -c "import sys; sys.stdout.write('x'); open('a.c','w').write('y')"`,
      `python -c "f = open('a.c', 'w'); f.write('x')"`,
      `python -c "import io; b = io.BytesIO(); b.write(b'x'); open('a.c', 'w').write(b.getvalue())"`,
      `python -c "import pathlib; pathlib.Path('a.c').open('w').write('x')"`,
    ]) {
      expect(detectShellEncodingHazard(cmd)?.rule, cmd).toBe("python-inline-write");
    }
  });

  it("allows clearly read-only iconv listings and pipelines into stdout-only consumers", () => {
    for (const cmd of [
      `iconv -l`,
      `iconv --list | grep -i gbk`,
      `iconv -l > encodings.txt`,
      `iconv -f gbk -t utf-8 x.c | grep foo`,
      `iconv -f gbk -t utf-8 x.c | head -n 5`,
      `env LC_ALL=C iconv -f gbk -t utf-8 x.c | wc -l`,
      `bash -c "iconv -f gbk -t utf-8 src/a.c | grep foo"`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
    for (const cmd of [
      `iconv -f gbk -t utf-8 x.c`,
      `iconv -f gbk -t utf-8 -o y.c x.c`,
      `iconv -f gbk -t utf-8 x.c > y.c`,
      `iconv -f gbk -t utf-8 x.c | tee y.c`,
      `iconv -f gbk -t utf-8 x.c | sponge y.c`,
      `iconv -f gbk -t utf-8 x.c | grep foo > y.c`,
      `iconv -f gbk -t utf-8 x.c | sh`,
      `iconv -f gbk -t utf-8 x.c | awk '{print > "y.c"}'`,
      `dos2unix < x.c | grep foo`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
  });
});

describe("shellGuard cd folding & allPlainUtf8 exemption", () => {
  it("resolves relative targets inside a folded `cd` directory in zero-config mode", async () => {
    mkdirSync(join(dir, "legacy"));
    writeFileSync(join(dir, "legacy", "motor.c"), iconv.encode("/* 电机控制 */\r\nint speed = 10;\r\n", "GBK"));
    writeFileSync(join(dir, "x.c"), "int x = 1;\n", "utf8");

    const folded = detectShellEncodingHazard(`cd legacy && sed -i 's/a/b/' x.c`, dir);
    expect(folded?.targets).toEqual(["x.c"]);
    expect(folded?.baseDir).toBe(join(dir, "legacy"));

    expect((await evaluateShellGuard(`sed -i 's/a/b/' x.c`, dir)).action).toBe("allow");
    for (const cmd of [
      `cd legacy && sed -i 's/a/b/' x.c`,
      `cd legacy; echo "int x = 1;" > new.c`,
      `cd legacy || exit; sed -i 's/a/b/' x.c`,
      `(cd legacy && sed -i 's/a/b/' x.c)`,
      `cd legacy && cat <<EOF > x.c\nint x = 1;\nEOF`,
      `cd legacy && bash -c "sed -i 's/a/b/' x.c"`,
      `bash -c "cd legacy && sed -i 's/a/b/' x.c"`,
      `cd legacy && eval "sed -i 's/a/b/' x.c"`,
      `pushd legacy > /dev/null; sed -i 's/a/b/' x.c`,
      `cd legacy && cd - && cd - && sed -i 's/a/b/' x.c`,
      `cd /d legacy && sed -i 's/a/b/' x.c`,
      `cd -L legacy && sed -i 's/a/b/' x.c`,
    ]) {
      expect((await evaluateShellGuard(cmd, dir)).action, cmd).toBe("block");
    }
    // Directory changes that cannot affect later segments leave the target in the UTF-8 root.
    for (const cmd of [
      `cd legacy && cd .. && sed -i 's/a/b/' x.c`,
      `cd legacy && cd - && sed -i 's/a/b/' x.c`,
      `cd legacy & sed -i 's/a/b/' x.c`,
      `cd legacy | cat; sed -i 's/a/b/' x.c`,
      `(cd legacy); sed -i 's/a/b/' x.c`,
    ]) {
      expect((await evaluateShellGuard(cmd, dir)).action, cmd).toBe("allow");
    }
  });

  it("keeps the allPlainUtf8 redirect exemption to literal UTF-8/LF targets and honors nested configs", async () => {
    mkdirSync(join(dir, "legacy"));
    mkdirSync(join(dir, "sub"));
    mkdirSync(join(dir, "web"));
    writeFileSync(
      join(dir, ".enpin.json"),
      JSON.stringify({
        sourceEncoding: "UTF-8",
        overrides: [{ pattern: "legacy/**", encoding: "GBK", writeEncoding: "GBK", newFileLineEnding: "CRLF" }],
      }),
    );
    writeFileSync(join(dir, "sub", ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    writeFileSync(join(dir, "lf.txt"), "line\n");
    writeFileSync(join(dir, "crlf.txt"), "line\r\n");
    clearConfigCache();

    for (const [cmd, action] of [
      [`echo "export const x = 1;" > web/app.ts`, "allow"],
      [`echo "x" > lf.txt`, "allow"],
      [`echo "x" > notes.txt`, "allow"],
      [`echo "int x = 1;" > legacy/motor.c`, "block"],
      [`cd legacy && echo "int x = 1;" > motor.c`, "block"],
      [`cd sub && echo "x" > a.c`, "block"],
      [`cd web && echo "x" > app.ts`, "allow"],
      // An existing CRLF file or a shell-expanded target cannot be proven plain UTF-8/LF.
      [`echo "x" >> crlf.txt`, "block"],
      [`echo "x" > "$OUT.c"`, "block"],
      [`echo "x" > *.c`, "block"],
      // Non-redirect rules never take the exemption, even for UTF-8 targets.
      [`sed -i 's/a/b/' web/app.ts`, "block"],
      [`python -c "open('web/app.ts','w').write('x')"`, "block"],
      [`cd legacy && iconv -f utf-8 -t gbk a.c > b.c`, "block"],
    ] as const) {
      expect((await evaluateShellGuard(cmd, dir)).action, cmd).toBe(action);
    }
  });
});

describe("shellGuard Wave-3 review fixes", () => {
  it("keeps bundled value-taking sed switches and line continuations from hiding a later -i", () => {
    for (const cmd of [
      `sed -sf x.sed -i x.c`,
      `sed -nf x.sed -i x.c`,
      `sed -sf x.sed --in-place x.c`,
      `sed -f x.sed --in-place x.c`,
      `sed -ne 's/a/b/' -i x.c`,
      `sed --expression 's/a/b/' -i x.c`,
      `sed --file x.sed -i x.c`,
      `sed --separate -i 's/a/b/' x.c`,
      "sed \\\n-i 's/a/b/' x.c",
      "sed -i 's/a/b/' \\\n x.c",
      "sudo -u root \\\nsed -i 's/a/b/' x.c",
      `perl -I lib -pi -e 's/a/b/' a.c`,
      `perl -M File::Copy -pi -e 's/a/b/' a.c`,
      `perl -CSD -pi -e 's/a/b/' a.c`,
      `ruby -r fileutils -i -e 'gsub(/a/, "b")' a.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd)?.rule, cmd).toBe("inplace-stream-edit");
    }
  });

  it("allows read-only Bun.file, perl -F autosplit patterns, and |& pipes into stdout-only consumers", () => {
    for (const cmd of [
      `bun -e "await Bun.file('x.c').text()"`,
      `bun -e "console.log(await Bun.file('x.c').json())"`,
      `perl -F'i' -ane 'print 1' a.c`,
      `perl -F: -ane 'print $F[0]' a.c`,
      `perl -F'\\t' -ne 'print' a.c`,
      `iconv -f gbk -t utf-8 x.c |& cat`,
      `iconv -f gbk -t utf-8 x.c |& grep foo`,
      `cat a.c |& head -n 3`,
      `env LC_ALL=C iconv -f gbk -t utf-8 x.c |& wc -l`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
    // Writes through the same syntaxes stay blocked.
    for (const cmd of [
      `bun -e "await Bun.file('a.c').write('x')"`,
      `bun -e "Bun.file('a.c').writer().write('x')"`,
      `perl -F'i' -pi -e 's/a/b/' a.c`,
      `iconv -f gbk -t utf-8 x.c |& tee y.c`,
      `iconv -f gbk -t utf-8 x.c |& sponge y.c`,
      `iconv -f gbk -t utf-8 x.c |& grep foo > y.c`,
      `cat a.c |& tr -d '\\r' > b.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
  });

  it("handles parallel option values, env --split-string=, versioned pypy, extra write modes, fs.promises.open, Deno.createSync, and deeper nesting", () => {
    // Four levels of command substitution only reach `sed` when nested inspection goes at least five deep.
    const deepSubstitution = `echo $(echo $(echo $(echo $(sed -i 's/a/b/' x.c))))`;
    const blocked: [string, string][] = [
      [`parallel --joblog l.txt "sed -i s/a/b/ x.c" ::: 1`, "inplace-stream-edit"],
      [`parallel --header : --retries 2 --timeout 9 "sed -i s/a/b/ x.c" ::: 1`, "inplace-stream-edit"],
      [`parallel --workdir out "iconv -f gbk -t utf-8 a.c" ::: 1`, "transcode-cli"],
      [`parallel python3 -c "open('a.c','w').write('x')" ::: *.c`, "python-inline-write"],
      [`parallel sed -i 's/a/b/' ::: *.c`, "inplace-stream-edit"],
      [`parallel sudo sed -i 's/a/b/' ::: *.c`, "inplace-stream-edit"],
      [`parallel -j4 "sed -i s/a/b/" ::: *.c`, "inplace-stream-edit"],
      [`env --split-string="sed -i 's/a/b/' x.c"`, "inplace-stream-edit"],
      [`env --split-string='iconv -f gbk -t utf-8 a.c'`, "transcode-cli"],
      [`pypy3.10 -c "open('a.c','w').write('x')"`, "python-inline-write"],
      [`python -c "open('a.c', 'rb+').write(b'x')"`, "python-inline-write"],
      [`python -c "open('a.c', 'wt').write('x')"`, "python-inline-write"],
      [`python -c "open('a.c', 'r+b').write(b'x')"`, "python-inline-write"],
      [`node -e "require('fs').promises.open('a.c', 'w')"`, "node-inline-write"],
      [`node -e "require('fs').openSync('a.c', 'wx')"`, "node-inline-write"],
      [`node -e "require('fs').open('a.c', 'r+')"`, "node-inline-write"],
      [`deno eval "Deno.createSync('a.c')"`, "node-inline-write"],
      [`eval eval eval eval "sed -i s/a/b/ x.c"`, "inplace-stream-edit"],
      [deepSubstitution, "inplace-stream-edit"],
    ];
    for (const [cmd, rule] of blocked) {
      const hit = detectShellEncodingHazard(cmd);
      expect(hit, cmd).not.toBeNull();
      expect(hit?.rule, cmd).toBe(rule);
    }
    for (const cmd of [
      `parallel echo {} ::: a.c b.c`,
      `parallel grep "sed -i 's/a/b/' x.c" a.c`,
      `parallel --joblog l.txt echo done ::: 1`,
      `python -c "print(open('a').read())"`,
      `python -c "print(open('a.c', 'rb').read())"`,
      `python -c "print(open('a.c', 'rt').read())"`,
      `python -c "import pathlib; print(pathlib.Path('a.c').open('rb').read())"`,
      `node -e "require('fs').promises.open('a.c', 'r')"`,
      `node -e "require('fs').openSync('a.c', 'r')"`,
      `deno eval "console.log(Deno.readTextFileSync('a.c'))"`,
      `eval eval echo "never run sed -i on a.c"`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });

  it("folds `cd` across a line continuation", async () => {
    mkdirSync(join(dir, "legacy"));
    writeFileSync(join(dir, "legacy", "motor.c"), iconv.encode("/* 电机控制 */\r\nint speed = 10;\r\n", "GBK"));
    writeFileSync(join(dir, "x.c"), "int x = 1;\n", "utf8");
    expect((await evaluateShellGuard("cd legacy && \\\nsed -i 's/a/b/' x.c", dir)).action).toBe("block");
    expect((await evaluateShellGuard("cd legacy && \\\ncd .. && sed -i 's/a/b/' x.c", dir)).action).toBe("allow");
    expect((await evaluateShellGuard("sed \\\n-i 's/a/b/' x.c", dir)).action).toBe("allow");
  });

  it("blocks inline-value switches followed by -i and bash >& file redirects", () => {
    for (const cmd of [
      `perl -MEncode -i -e 's/a/b/' a.c`,
      `perl -MFile::Basename -i -e 's/a/b/' a.c`,
      `ruby -rdate -i -e 'gsub(/a/,"b")' a.c`,
      `ruby -C /tmp -i -e 'gsub(/a/,"b")' a.c`,
      `sed -es/a/b/e -i x.c`,
      `sed -ef -i x.c`,
      `parallel --colsep , "sed -i s/a/b/ x.c" ::: 1`,
    ]) {
      expect(detectShellEncodingHazard(cmd)?.rule, cmd).toBe("inplace-stream-edit");
    }
    for (const cmd of [
      `echo hi >& b.c`,
      `echo hi >&b.c`,
      `echo hi >&123.c`,
      `cat a.c | cat >& b.c`,
      `iconv -f gbk -t utf-8 a.c | cat >& b.c`,
      `iconv -f gbk -t utf-8 a.c |& cat >& b.c`,
    ]) {
      expect(detectShellEncodingHazard(cmd)?.rule, cmd).toBe("shell-redirect-write");
    }
    for (const cmd of [
      `echo hi >&2`,
      `echo hi 2>&1`,
      `echo hi >&-`,
      `iconv -f gbk -t utf-8 a.c 2>&1 | grep foo`,
    ]) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });
});
