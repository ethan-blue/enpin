// Adversarial native-Pi parity & cross-feature interaction regression suite.
// Verifies every capability of native Pi's read/write/edit/grep is preserved at 100% parity while
// testing edge-case interactions across hashlines, outline/ranges, apply_patch, grep, shellGuard, and undo.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import register from "../src/index";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, undoWrite } from "../src/journal";
import { clearReadBaselines, createReadScope } from "../src/operations";
import { disposeAllNativeClients } from "../src/native-client";
import { formatUpdatedHashlines, lineHash, planHashlineEdits } from "../src/edit/hashline";
import { executeApplyPatch } from "../src/edit/apply-patch";
import { resolveReadPathCompat } from "../src/edit/tool";
import { detectShellEncodingHazard } from "../src/shell-guard";

interface CapturedTool {
  name: string;
  constrainedSampling?: { type?: string; strict?: string };
  renderShell?: string;
  prepareArguments?: (args: unknown) => unknown;
  execute: (
    id: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string },
  ) => Promise<{
    content: { type: string; text?: string }[];
    structuredContent?: string | { type: "image"; data: string; mimeType: string; note: string };
    details?: Record<string, unknown>;
  }>;
}

function makeFakePi() {
  const tools = new Map<string, CapturedTool>();
  const handlers = new Map<string, (ev: unknown, ctx?: unknown) => Promise<unknown>>();
  const piStub = {
    registerTool: (t: CapturedTool) => tools.set(t.name, t),
    registerCommand: () => {},
    on: (name: string, fn: (ev: unknown, ctx?: unknown) => Promise<unknown>) => handlers.set(name, fn),
  };
  return { piStub, tools, handlers };
}

let root: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  root = mkdtempSync(join(tmpdir(), "charset-parity-"));
  process.chdir(root);
});

afterEach(async () => {
  await disposeAllNativeClients();
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

describe("read native-Pi parity & edge interactions", () => {
  it("keeps structuredContent in sync across hashlines, outline, JSON-stringified ranges, and file_path alias", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const read = tools.get("read")!;

    const p = join(root, "mod.c");
    writeFileSync(p, iconv.encode("int alpha() {\r\n  return 1; // 中文\r\n}\r\n", "GBK"));

    // 1. Standard read with hashlines=true -> structuredContent matches Pi's readOutputSchema (plain string)
    const rHash = await read.execute("r1", { file_path: p, hashlines: true });
    expect(rHash.content[0].text).toContain(`1:${lineHash("int alpha() {")}|int alpha() {`);
    expect(rHash.structuredContent).toBe(rHash.content.map((c) => c.text).join("\n"));

    // 2. outline=true -> returns structuredContent string matching content
    const rOut = await read.execute("r2", { file_path: p, outline: true });
    expect(rOut.content[0].text).toContain("int alpha() {");
    expect(rOut.structuredContent).toBe(rOut.content[0].text);

    // 3. JSON-stringified ranges + hashlines=true -> coerced cleanly and structuredContent populated
    const rRng = await read.execute("r3", { file_path: p, ranges: "[[2,2]]", hashlines: true });
    expect(rRng.content[0].text).toContain(`2:${lineHash("  return 1; // 中文")}|  return 1; // 中文`);
    expect(rRng.structuredContent).toBe(rRng.content[0].text);
  });

  it("never hash-tags Pi's firstLineExceedsLimit truncation error when hashlines=true", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const read = tools.get("read")!;

    const p = join(root, "minified.js");
    writeFileSync(p, "a".repeat(65 * 1024), "utf8");

    const res = await read.execute("r_big", { path: p, hashlines: true });
    const text = res.content[0].text ?? "";
    expect(text.startsWith("[Line 1 is ")).toBe(true);
    expect(text).not.toMatch(/^1:[0-9a-f]{2}\|\[Line 1 is /);
    expect((res.details as { truncation?: { firstLineExceedsLimit?: boolean } })?.truncation?.firstLineExceedsLimit).toBe(true);
    expect(res.structuredContent).toBe(text);
  });

  it("resolves macOS curly-apostrophe and narrow-space AM/PM filename variants in resolveReadPathCompat", async () => {
    const curlyName = "Ethan\u2019s Notes.txt";
    writeFileSync(join(root, curlyName), "hello\n", "utf8");
    expect(await resolveReadPathCompat("Ethan's Notes.txt", root)).toBe(join(root, curlyName));

    const amPmName = "Screenshot 10.00.00\u202FAM.txt";
    writeFileSync(join(root, amPmName), "shot\n", "utf8");
    expect(await resolveReadPathCompat("Screenshot 10.00.00 AM.txt", root)).toBe(join(root, amPmName));
  });
});

describe("write & edit native-Pi parity & edge interactions", () => {
  it("accepts file_path alias on write while preserving GBK/CRLF", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const write = tools.get("write")!;
    const p = join(root, "legacy.c");
    writeFileSync(p, iconv.encode("// 旧注释\r\nint x = 1;\r\n", "GBK"));

    await write.execute("w1", { file_path: p, content: "// 新注释\nint x = 2;\n" });
    expect(readFileSync(p).equals(iconv.encode("// 新注释\r\nint x = 2;\r\n", "GBK"))).toBe(true);
  });

  it("coerces JSON-stringified and single-object hashlines and delegates explicit-undefined edits to host prepareArguments", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);
    const edit = tools.get("edit")!;
    const p = join(root, "coerce.c");
    writeFileSync(p, iconv.encode("int a = 1;\r\nint b = 2;\r\n", "GBK"));

    // 1. JSON-stringified hashlines array
    const h1 = lineHash("int a = 1;");
    await edit.execute("e1", {
      file_path: p,
      hashlines: JSON.stringify([{ op: "replace", start: `1:${h1}`, content: "int a = 10;" }]),
    });
    expect(iconv.decode(readFileSync(p), "GBK")).toBe("int a = 10;\r\nint b = 2;\r\n");

    // 2. Single-object hashlines (not wrapped in array)
    const h2 = lineHash("int b = 2;");
    await edit.execute("e2", {
      path: p,
      hashlines: { op: "replace", start: `2:${h2}`, content: "int b = 20;" },
    });
    expect(iconv.decode(readFileSync(p), "GBK")).toBe("int a = 10;\r\nint b = 20;\r\n");

    // 3. Explicit undefined `hashlines: undefined` alongside JSON-stringified `edits`
    await edit.execute("e3", {
      path: p,
      edits: JSON.stringify([{ oldText: "int a = 10;", newText: "int a = 99;" }]),
      hashlines: undefined,
    });
    expect(iconv.decode(readFileSync(p), "GBK")).toBe("int a = 99;\r\nint b = 20;\r\n");
  });

  it("resets NOOP_LOOP state across session_start epoch reloads", async () => {
    const { piStub, tools, handlers } = makeFakePi();
    register(piStub as never);
    const edit = tools.get("edit")!;
    const p = join(root, "noop.txt");
    writeFileSync(p, "alpha\nbeta\n", "utf8");

    const r1 = await edit.execute("n1", { path: p, edits: [{ oldText: "alpha", newText: "alpha" }] });
    expect(r1.details?.noopLoop).toBe(false);

    const r2 = await edit.execute("n2", { path: p, edits: [{ oldText: "alpha", newText: "alpha" }] });
    expect(r2.details?.noopLoop).toBe(true);
    expect(r2.content[0].text).toContain("[NOOP_LOOP]");

    // New session increments scope.epoch -> first identical no-op in the new session is NOT a loop!
    await handlers.get("session_start")!({});
    const r3 = await edit.execute("n3", { path: p, edits: [{ oldText: "alpha", newText: "alpha" }] });
    expect(r3.details?.noopLoop).toBe(false);
  });

  it("emits updated empty-line anchor when replacing a line with empty string, while skipping pure deletions", () => {
    const before = "line1\nline2\nline3\n";
    const repPlan = planHashlineEdits(before, [{ op: "replace", start: `2:${lineHash("line2")}`, content: "" }]);
    const repUpd = formatUpdatedHashlines(repPlan);
    expect(repUpd.lineDelta).toBe(0);
    expect(repUpd.lines).toEqual([`2:${lineHash("")}|`]);

    const delPlan = planHashlineEdits(before, [{ op: "delete", start: `2:${lineHash("line2")}` }]);
    const delUpd = formatUpdatedHashlines(delPlan);
    expect(delUpd.lineDelta).toBe(-1);
    expect(delUpd.lines).toEqual([]);
  });
});

describe("grep & apply_patch native-Pi parity", () => {
  it("expands @path and honors ctx.cwd in multi-encoding grep, and exposes constrainedSampling + renderShell", async () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);

    const grep = tools.get("grep")!;
    const applyPatch = tools.get("apply_patch")!;
    expect(grep.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
    expect(applyPatch.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
    expect(applyPatch.renderShell).toBe("self");

    const otherDir = mkdtempSync(join(tmpdir(), "charset-other-cwd-"));
    try {
      mkdirSync(join(otherDir, "sub"));
      writeFileSync(join(otherDir, "sub", "motor.c"), iconv.encode("// 电机保护阈值\r\nint limit = 50;\r\n", "GBK"));

      // Honors ctx.cwd + expands @path prefix without falling back to UTF-8-only builtin!
      const res = await grep.execute("g1", { pattern: "保护阈值", path: "@sub/motor.c", literal: true, hashlines: true }, undefined, undefined, { cwd: otherDir });
      expect(res.content[0].text).toContain(`motor.c:1:${lineHash("// 电机保护阈值")}| // 电机保护阈值`);

      // Honors ctx.cwd with filesOnly=true
      const filesRes = await grep.execute("g2", { pattern: "保护阈值", literal: true, filesOnly: true }, undefined, undefined, { cwd: otherDir });
      expect(filesRes.content[0].text).toBe("sub/motor.c (1)");
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("runs Gate 2 verification, emits updated hashlines on Hashline File Move, and supports atomic batch undo", async () => {
    const scope = createReadScope();
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const origPath = join(root, "old_name.c");
    const origBytes = iconv.encode("int x = 1; // 电机原始参数\r\n", "GBK");
    writeFileSync(origPath, origBytes);

    const patch = [
      "*** Begin Patch",
      "*** Hashline File: old_name.c",
      "*** Move to: nested/new_name.c",
      `@replace 1:${lineHash("int x = 1; // 电机原始参数")}`,
      "int x = 2; // 电机移动参数",
      "*** End Patch",
    ].join("\n");

    const res = await executeApplyPatch(root, patch, scope);
    expect(res.text).toContain("R old_name.c -> nested/new_name.c");
    expect(res.text).toContain(`1:${lineHash("int x = 2; // 电机移动参数")}|int x = 2; // 电机移动参数`);
    expect(readFileSync(join(root, "nested", "new_name.c")).equals(iconv.encode("int x = 2; // 电机移动参数\r\n", "GBK"))).toBe(true);

    // One /enpin-undo reverts the entire Move atomically
    const undone = await undoWrite(undefined, root, scope);
    expect(undone.ok).toBe(true);
    expect(readFileSync(origPath).equals(origBytes)).toBe(true);
  });
});

describe("shellGuard zero-false-positive & subshell-evasion matrix", () => {
  it("never false-positives on git messages, ripgrep queries, echo quotes, or heredoc commit messages mentioning blocked tools", () => {
    const safeCommands = [
      `git commit -m "fix iconv regression in GBK decoder"`,
      `git commit -m "prevent Set-Content and WriteAllText corruption"`,
      `git log --grep=dos2unix --oneline`,
      `rg "iconv" src/`,
      `rg "Set-Content" src/`,
      `rg "WriteAllText" src/`,
      `echo "never use sed -i on GBK files"`,
      `echo "a > src/motor.c"`,
      `npm test -- iconv`,
      `git commit -F - <<'EOF'\nFix iconv and sed -i handling\nEOF`,
    ];
    for (const cmd of safeCommands) {
      expect(detectShellEncodingHazard(cmd), cmd).toBeNull();
    }
  });

  it("catches nested subshells, prefix wrappers, node -p, quoted-semicolon sed -i, and no-space flags", () => {
    const hazards = [
      `bash -c "iconv -f gbk -t utf-8 src/a.c"`,
      `pwsh -Command "Set-Content -Path src\\a.c -Value hi"`,
      `env LC_ALL=C iconv -f gbk -t utf-8 src/a.c`,
      `sed -e 's/a;b/c/' -i src/motor.c`,
      `sed -i"" 's/a/b/' src/motor.c`,
      `node -p "require('fs').writeFileSync('src/a.c','x')"`,
      `python3 -c"open('src/a.c','w').write('x')"`,
      `echo $(iconv -f gbk -t utf-8 src/a.c)`,
    ];
    for (const cmd of hazards) {
      expect(detectShellEncodingHazard(cmd), cmd).not.toBeNull();
    }
  });
});
