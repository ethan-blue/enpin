import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";

const cli = resolve("tools/enpin-cli.mjs");
const config = ".enpin.json";
const source = "电机 [速度].c";
const gbkLf = iconv.encode("// 电机\nint rpm = 4;\n", "GBK");
const crlfPolicy = '{"sourceEncoding":"GBK","newFileLineEnding":"CRLF"}';
const lfPolicy = '{"sourceEncoding":"GBK","newFileLineEnding":"LF"}';
let temp: string;
let dir: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, env, encoding: "utf8", windowsHide: true }).trim();
}
function put(path: string, contents: string | Buffer): void {
  writeFileSync(join(dir, path), contents);
}
function add(...paths: string[]): void {
  git("add", "--", ...paths);
}
function shaIndex(): string {
  return createHash("sha256").update(readFileSync(env.GIT_INDEX_FILE ?? join(dir, ".git", "index"))).digest("hex");
}
type Violation = { file: string; code: string; detail?: string };
function check(args = ["--staged"]) {
  const result = spawnSync(process.execPath, [cli, "check", ...args, "--strict-eol", "--json"], {
    cwd: dir, env, encoding: "utf8", windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return { status: result.status, ...JSON.parse(result.stdout) } as {
    status: number; ok: boolean; checked: number; violations: Violation[];
  };
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "pc-stage-policy-"));
  dir = join(temp, "repo");
  mkdirSync(dir);
  put("empty-attrs", "");
  env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty-attrs"), GIT_ATTR_NOSYSTEM: "1" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "core.attributesFile", join(dir, "empty-attrs"));
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

describe("enpin check --staged uses actual staged repository policy", () => {
  it("does not let unstaged .gitattributes mask GBK EOL failure, but honors staged policy", { timeout: 30_000 }, () => {
    put(".gitattributes", "*.c -text\n");
    add(".gitattributes");
    put(source, gbkLf);
    add(source);
    const args = ["--staged", "--encoding", "GBK", "--eol", "CRLF"];
    const initial = check(args);
    expect(initial.status).toBe(1);
    expect(initial.violations).toContainEqual({ file: source, code: "EOL_MISMATCH", detail: "Expected CRLF, found LF" });
    const index = shaIndex();
    const oid = git("rev-parse", `:${source}`);
    put(".gitattributes", "*.c text eol=crlf\n");
    expect(check(args)).toEqual(initial);
    expect(shaIndex()).toBe(index);
    add(".gitattributes");
    expect(check(args).violations.map((v) => v.file)).not.toContain(source);
    expect(git("rev-parse", `:${source}`)).toBe(oid);
    put(".gitattributes", "*.c -text\n");
    expect(check(args).violations.map((v) => v.file)).not.toContain(source);
  });

  it("honors Git's nested attribute cascade and local info/attributes precedence", { timeout: 30_000 }, () => {
    const nested = `驱动 module/${source}`;
    mkdirSync(join(dir, "驱动 module"));
    put(".gitattributes", "*.c text eol=lf\n");
    put("驱动 module/.gitattributes", "*.c -text !eol\n");
    put(nested, gbkLf);
    add(".gitattributes", "驱动 module/.gitattributes", nested);
    const args = ["--staged", "--encoding", "GBK", "--eol", "CRLF"];
    const original = check(args);
    expect(original.violations.map((v) => v.file)).toContain(nested);
    const index = shaIndex();
    put("驱动 module/.gitattributes", "*.c text eol=lf\n");
    expect(check(args)).toEqual(original);
    put(".git/info/attributes", "*.c text eol=lf\n");
    expect(check(args).violations.map((v) => v.file)).not.toContain(nested);
    expect(shaIndex()).toBe(index);
  });

  it("does not let unstaged JSONC changes flip the verdict, but actual staged changes do", { timeout: 30_000 }, () => {
    put(config, `// repository policy\n${crlfPolicy} /* preserved comment */\n`);
    put(source, gbkLf);
    add(config, source);
    const initial = check();
    expect(initial.status).toBe(1);
    const index = shaIndex();
    const oid = git("rev-parse", `:${source}`);
    put(config, lfPolicy);
    expect(check()).toEqual(initial);
    expect(shaIndex()).toBe(index);
    // The non-staged command intentionally keeps working-tree policy.
    expect(check([source]).status).toBe(0);
    add(config);
    expect(check()).toMatchObject({ status: 0, checked: 1, violations: [] });
    expect(git("rev-parse", `:${source}`)).toBe(oid);
    put(config, crlfPolicy);
    expect(check().status).toBe(0);
  });

  it("uses the nearest indexed directory and its file overrides even after worktree deletion", () => {
    const nested = `驱动 module/${source}`;
    const other = "驱动 module/other.c";
    const perDir = `驱动 module/${config}`;
    mkdirSync(join(dir, "驱动 module"));
    put(config, crlfPolicy);
    put(perDir, '{"sourceEncoding":"GBK","newFileLineEnding":"CRLF","overrides":[{"pattern":"电机 *.c","newFileLineEnding":"LF"}]}');
    for (const file of [source, nested, other]) put(file, gbkLf);
    add(config, perDir, source, nested, other);
    const initial = check();
    expect(initial.violations.map((v) => v.file).sort()).toEqual([other, source].sort());
    const index = shaIndex();
    rmSync(join(dir, perDir));
    expect(check()).toEqual(initial);
    expect(shaIndex()).toBe(index);
  });

  it("falls back to explicit CLI options, not untracked, deleted-in-index, or above-Git configurations", () => {
    writeFileSync(join(temp, config), lfPolicy);
    put(config, lfPolicy);
    put(source, gbkLf);
    add(source);
    const args = ["--staged", "--encoding", "GBK", "--eol", "CRLF"];
    const initial = check(args);
    expect(initial.status).toBe(1);
    add(config);
    expect(check(args).status).toBe(0);
    git("update-index", "--force-remove", "--", config); // Worktree config still exists.
    expect(check(args)).toEqual(initial);
  });

  it.each(["{", "[]", '{} /* unterminated', Buffer.from([0xff])])(
    "blocks invalid staged policy even with syntactically valid worktree policy: %s", (broken) => {
      put(config, crlfPolicy);
      mkdirSync(join(dir, "src"));
      put(`src/${config}`, broken);
      put("src/a.c", gbkLf);
      put("src/b.c", gbkLf);
      add(config, `src/${config}`, "src/a.c", "src/b.c");
      put(`src/${config}`, lfPolicy);
      const index = shaIndex();
      expect(check()).toMatchObject({
        status: 1, checked: 0, violations: [{ file: `src/${config}`, code: "INVALID_CONFIG", unchecked: true }],
      });
      expect(shaIndex()).toBe(index);
    },
  );

  it("blocks a malformed staged change when the policy is the only staged file", () => {
    put(config, "{ broken");
    add(config);
    expect(check()).toMatchObject({
      status: 1, checked: 0, violations: [{ file: config, code: "INVALID_CONFIG", unchecked: true }],
    });
  });

  it("uses the alternate index provided to the hook instead of the repository's default index", () => {
    put(config, crlfPolicy);
    put(source, gbkLf);
    add(config, source);
    expect(check().status).toBe(1);
    const privateIndex = join(temp, "alternate.index");
    writeFileSync(privateIndex, readFileSync(join(dir, ".git", "index")));
    env.GIT_INDEX_FILE = privateIndex;
    put(config, lfPolicy);
    add(config);
    put(config, crlfPolicy);
    const index = shaIndex();
    expect(check().status).toBe(0);
    expect(shaIndex()).toBe(index);
    delete env.GIT_INDEX_FILE;
    expect(check().status).toBe(1);
  });
});

describe("staged Git working-tree-encoding is not the index encoding", () => {
  function blob(file: string): Buffer {
    return execFileSync("git", ["cat-file", "blob", ":" + file], { cwd: dir, env, windowsHide: true });
  }

  function fixture(attrs = "*.c text eol=crlf working-tree-encoding=GBK\n", autocrlf = "false") {
    git("config", "core.autocrlf", autocrlf);
    put(".gitattributes", attrs);
    put(config, JSON.stringify({
      sourceEncoding: "GBK", newFileLineEnding: "CRLF",
      overrides: [{ pattern: ".gitattributes", encoding: "UTF-8", newFileLineEnding: "LF" }],
    }));
    add(config, ".gitattributes");
    return git("write-tree"); // Diff against a tree object; fixture does not create a Git commit.
  }

  const text = "// 电机\r\nint ticks = 4;\r\n";
  const worktree = iconv.encode(text, "GBK");
  const canonical = Buffer.from(text.replace(/\r\n/g, "\n"), "utf8");

  it("uses the exact Git UTF-8/LF index blob but checks worktree GBK/CRLF in live routes", () => {
    const ref = fixture();
    put(source, worktree);
    add(source);
    expect(blob(source)).toEqual(canonical);
    expect(readFileSync(join(dir, source))).toEqual(worktree);
    expect(check().status).toBe(0);
    expect(check([source]).status).toBe(0);
    expect(check(["--diff", ref]).status).toBe(0);

    put(source, iconv.encode(text.replace(/\r\n/g, "\n"), "GBK"));
    const index = shaIndex();
    expect(check().status).toBe(0);
    for (const args of [[source], ["--diff", ref]]) {
      expect(check(args).violations).toContainEqual({ file: source, code: "EOL_MISMATCH", detail: "Expected CRLF, found LF" });
    }
    expect(shaIndex()).toBe(index);
  });

  it("rejects a stale GBK/LF blob staged before the working-tree-encoding rule, without touching the index", () => {
    const legacy = iconv.encode(text.replace(/\r\n/g, "\n"), "GBK");
    put(source, legacy);
    add(source);
    // Staging a changed .gitattributes does not renormalize existing index entries.
    const ref = fixture();
    put(source, worktree);
    expect(blob(source)).toEqual(legacy);
    const index = shaIndex();
    expect(check().violations).toContainEqual({
      file: source, code: "ENCODING_MISMATCH",
      detail: "Expected valid UTF-8 in the Git index (working-tree-encoding), found invalid UTF-8 bytes",
    });
    expect(shaIndex()).toBe(index);
    expect(check([source]).status).toBe(0);
    expect(check(["--diff", ref]).status).toBe(0);
    add(source);
    expect(blob(source)).toEqual(canonical);
    expect(check().status).toBe(0);
  });

  it("keeps rejecting UTF-8/CRLF already staged before a normalizing policy", () => {
    const noncanonical = Buffer.from(text, "utf8");
    put(source, noncanonical);
    add(source);
    fixture();
    put(source, worktree);
    expect(blob(source)).toEqual(noncanonical);
    expect(check().violations).toContainEqual({
      file: source, code: "EOL_MISMATCH", detail: "Expected LF (Git index-normalized), found CRLF",
    });
  });

  it("honors explicit Git -text despite eol=crlf, while working-tree-encoding still transcodes", () => {
    fixture("*.c -text eol=crlf working-tree-encoding=GBK\n");
    put(source, worktree);
    add(source);
    expect(blob(source)).toEqual(Buffer.from(text, "utf8"));
    expect(check().status).toBe(0);
  });

  it.each(["true", "input"])("honors Git's core.autocrlf=%s on index input", (value) => {
    fixture("*.c working-tree-encoding=GBK\n", value);
    put(source, worktree);
    add(source);
    expect(blob(source)).toEqual(canonical);
    expect(check().status).toBe(0);
  });
});

describe("Git auto text only applies LF policy to Git-text index contents", () => {
  function blob(): Buffer {
    return execFileSync("git", ["cat-file", "blob", ":" + source], { cwd: dir, env, windowsHide: true });
  }

  function fixture(attrs: string, autocrlf = "false", projectEol = "CRLF", sourceEncoding = "UTF-8") {
    git("config", "core.autocrlf", autocrlf);
    put(".gitattributes", attrs ? ("*.c " + attrs + "\n") : "# local autocrlf applies\n");
    put(config, JSON.stringify({
      sourceEncoding, newFileLineEnding: projectEol,
      overrides: [{ pattern: ".gitattributes", encoding: "UTF-8", newFileLineEnding: "LF" }],
    }));
    add(config, ".gitattributes");
  }

  it.each([
    { enc: "UTF-8", attrs: "text=auto eol=crlf", auto: "false" },
    { enc: "GBK", attrs: "text=auto", auto: "false" },
    { enc: "GBK", attrs: "text=auto eol=lf working-tree-encoding=GBK", auto: "false" },
    { enc: "UTF-8", attrs: "", auto: "input" },
  ])("retains Git binary-like staged CRLF for $enc and $attrs autocrlf=$auto without trusting w/", ({ enc, attrs, auto }) => {
    fixture(attrs, auto, "CRLF", enc);
    const content = "\x01// 位置\r\nvalue=4;\r\n";
    put(source, iconv.encode(content, enc));
    add(source);
    expect(blob()).toEqual(iconv.encode(content, attrs.includes("working-tree-encoding") ? "UTF-8" : enc));
    expect(git("--literal-pathspecs", "ls-files", "--eol", "--", source)).toMatch(/^i\/-text\s+w\/-text/);
    const index = shaIndex();
    expect(check().status).toBe(0);

    // The same path in the worktree is now normal LF text. Only the index's i/-text still applies.
    put(source, iconv.encode("// 位置\nvalue=4;\n", enc));
    expect(git("--literal-pathspecs", "ls-files", "--eol", "--", source)).toMatch(/^i\/-text\s+w\/lf/);
    expect(check().status).toBe(0);
    expect(check([source]).status).toBe(1);
    expect(shaIndex()).toBe(index);
  });

  it.each(["text=auto eol=crlf", "text eol=crlf", "eol=crlf"])(
    "does not treat %s as a blanket exemption", (attrs) => {
      fixture(attrs);
      const plain = "// 位置\r\nvalue=4;\r\n";
      put(source, plain);
      add(source);
      expect(blob()).toEqual(Buffer.from(plain.replace(/\r\n/g, "\n"), "utf8"));
      expect(check().status).toBe(0);
    },
  );

  it("keeps conservative LF validation for current i/crlf text and still enforces an explicit LF policy", () => {
    put(source, "// already staged text\r\nvalue=4;\r\n");
    add(source);
    fixture("text=auto eol=crlf");
    put(source, "// changed in working tree\r\nvalue=5;\r\n");
    add(source); // Git preserves CRLF already present in the index before auto was enabled.
    expect(git("--literal-pathspecs", "ls-files", "--eol", "--", source)).toMatch(/^i\/crlf/);
    expect(check().violations).toContainEqual({
      file: source, code: "EOL_MISMATCH", detail: "Expected LF (Git index-normalized), found CRLF",
    });

    fixture("text=auto eol=crlf", "false", "LF");
    put(source, "\x01// 位置\r\nvalue=6;\r\n");
    add(source);
    expect(git("--literal-pathspecs", "ls-files", "--eol", "--", source)).toMatch(/^i\/-text/);
    expect(check().violations.map((v) => v.code)).toContain("EOL_MISMATCH");
  });

  it("reports unmerged (U) index conflict entries as unchecked READ_FAILED instead of skipping them", () => {
    const conflictFile = "conflict.c";
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    put(conflictFile, "int x = 0;\n");
    add(conflictFile);
    git("commit", "-q", "-m", "base");
    const baseBranch = git("branch", "--show-current") || "master";
    git("checkout", "-q", "-b", "side");
    put(conflictFile, "int x = 1;\n");
    add(conflictFile);
    git("commit", "-q", "-m", "side");
    git("checkout", "-q", baseBranch);
    put(conflictFile, "int x = 2;\n");
    add(conflictFile);
    git("commit", "-q", "-m", "main");
    const merge = spawnSync("git", ["merge", "--no-commit", "side"], { cwd: dir, env, encoding: "utf8", windowsHide: true });
    expect(merge.status).not.toBe(0);
    expect(git("ls-files", "-u")).toContain(conflictFile);

    const res = check(["--staged"]);
    expect(res.status).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.violations).toContainEqual(
      expect.objectContaining({ file: conflictFile, code: "READ_FAILED", unchecked: true }),
    );
  });

  it("falls back to git config --get core.autocrlf when --type=bool-or-str fails on older Git", () => {
    // Stage CRLF while autocrlf=false, then enable autocrlf=true so index-normalized LF is expected.
    put(source, "// plain\r\nint v = 1;\r\n");
    add(source);
    git("config", "core.autocrlf", "true");
    // Simulate Git < 2.18 rejecting --type=bool-or-str by shimming git in PATH (POSIX; on Windows CreateProcess skips .cmd).
    if (process.platform !== "win32") {
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0].trim();
      const shimDir = join(temp, "git-shim");
      mkdirSync(shimDir);
      const marker = join(shimDir, "fallback-used.txt");
      const shimScript = join(shimDir, "git-shim.mjs");
      writeFileSync(
        shimScript,
        [
          'import { spawnSync } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const args = process.argv.slice(2);',
          'if (args.includes("--type=bool-or-str")) {',
          `  writeFileSync(${JSON.stringify(marker)}, "1");`,
          '  process.stderr.write("error: unknown option `type=bool-or-str\'\\n");',
          '  process.exit(129);',
          '}',
          `const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });`,
          'process.exit(res.status ?? 1);',
        ].join("\n"),
      );
      writeFileSync(join(shimDir, "git"), `#!/bin/sh\nexec "${process.execPath}" "${shimScript}" "$@"\n`, { mode: 0o755 });
      const shimEnv = { ...env, PATH: `${shimDir}:${env.PATH ?? ""}` };
      const result = spawnSync(process.execPath, [cli, "check", "--staged", "--encoding", "UTF-8", "--eol", "CRLF", "--strict-eol", "--json"], {
        cwd: dir, env: shimEnv, encoding: "utf8",
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      const parsed = JSON.parse(result.stdout) as { ok: boolean; violations: Violation[] };
      expect(parsed.ok).toBe(false);
      expect(readFileSync(marker, "utf8")).toBe("1");
      expect(parsed.violations).toContainEqual({
        file: source,
        code: "EOL_MISMATCH",
        detail: "Expected LF (Git index-normalized), found CRLF",
      });
      return;
    }
    const res = check(["--staged", "--encoding", "UTF-8", "--eol", "CRLF"]);
    expect(res.ok).toBe(false);
    expect(res.violations).toContainEqual({
      file: source,
      code: "EOL_MISMATCH",
      detail: "Expected LF (Git index-normalized), found CRLF",
    });
  });

  it("walks up to 3 parent directories for enpin hints and stops at .git boundaries", () => {
    const hintsRoot = join(temp, "hints-root");
    const d1 = join(hintsRoot, "a");
    const d2 = join(d1, "b");
    const d3 = join(d2, "c");
    const d4 = join(d3, "d");
    mkdirSync(d4, { recursive: true });
    writeFileSync(join(hintsRoot, ".editorconfig"), "[*]\ncharset = utf-8\nend_of_line = lf\n");

    const runHints = (target: string) =>
      spawnSync(process.execPath, [cli, "hints", target], { cwd: dir, env, encoding: "utf8", windowsHide: true });

    // Depth 3 finds inherited hint with its full source path.
    const at3 = runHints(d3);
    expect(at3.status, at3.stderr).toBe(0);
    expect(at3.stdout).toContain(join(hintsRoot, ".editorconfig"));
    expect(at3.stdout).toContain("charset=utf-8");

    // Depth 4 exceeds MAX_PARENT_HINT_DEPTH (3) and reports none.
    const at4 = runHints(d4);
    expect(at4.status, at4.stderr).toBe(0);
    expect(at4.stdout).toContain("No .editorconfig");

    // A .git directory between child and parent stops the walk.
    mkdirSync(join(d1, ".git"));
    const blocked = runHints(d3);
    expect(blocked.status, blocked.stderr).toBe(0);
    expect(blocked.stdout).toContain("No .editorconfig");
  });
});
