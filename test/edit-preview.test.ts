import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope, makeReadOperations } from "../src/operations";
import { clearConfigCache } from "../src/config";

let root: string;
beforeEach(() => {
  clearConfigCache();
  root = mkdtempSync(join(tmpdir(), "preview-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const theme = {
  fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t,
} as never;
const contextFor = (id = "1") => ({
  state: {} as { preview?: { diff?: string; error?: string } },
  lastComponent: undefined, invalidate: vi.fn(), argsComplete: true, cwd: root, toolCallId: id,
  executionStarted: false, isPartial: false, expanded: false, showImages: false,
  args: undefined as never, keyText: () => "", keyHint: () => "", isError: false, durationMs: undefined, outputPad: 1,
});

describe("shared preview and execute", () => {
  it.each(["GBK", "UTF-8", "GB18030"])("shows and applies the same diff for %s", async (encoding) => {
    writeFileSync(join(root, ".enpin.json"), JSON.stringify({ sourceEncoding: encoding }));
    const file = join(root, "test.c");
    writeFileSync(file, iconv.encode("/* 旧文 */\r\nint value = 1;", encoding));
    const tool = createCharsetEditDefinition(root, createReadScope());
    const ctx = contextFor();
    const input = { path: file, edits: [{ oldText: "旧文", newText: "新文" }] };
    tool.renderCall(input, theme, ctx);
    await vi.waitFor(() => expect(ctx.state.preview?.diff).toContain("新文"));
    const result = await tool.execute(ctx.toolCallId, input, undefined, undefined, { cwd: root } as never);
    expect(result.details.diff).toBe(ctx.state.preview?.diff);
    expect(readFileSync(file)).toEqual(iconv.encode("/* 新文 */\r\nint value = 1;", encoding));
  });

  it("does not silently relocate a preview against newer bytes with identical size and mtime", async () => {
    const file = join(root, "stale.txt");
    writeFileSync(file, "value=1\n");
    const stamp = statSync(file).mtime;
    const tool = createCharsetEditDefinition(root, createReadScope());
    const ctx = contextFor();
    const input = { path: file, edits: [{ oldText: "value", newText: "count" }] };
    tool.renderCall(input, theme, ctx);
    await vi.waitFor(() => expect(ctx.state.preview?.diff).toContain("count"));
    writeFileSync(file, "value=2\n");
    utimesSync(file, stamp, stamp);
    await expect(tool.execute(ctx.toolCallId, input, undefined, undefined, undefined as never)).rejects.toThrow("STALE_PLAN");
    expect(readFileSync(file, "utf8")).toBe("value=2\n");
  });

  it("does not refresh the observed baseline and rejects the same plan in preview and execution", async () => {
    const scope = createReadScope();
    const tool = createCharsetEditDefinition(root, scope);
    const file = join(root, "text.txt");
    writeFileSync(file, "int x = 1;\r\n");
    await makeReadOperations((key, hash) => scope.baselines.set(key, hash)).readFile(file);
    writeFileSync(file, "int x = 2;\r\n");
    const ctx = contextFor();
    const input = { path: file, edits: [{ oldText: "int x", newText: "int y" }] };
    tool.renderCall(input, theme, ctx);
    await vi.waitFor(() => expect(ctx.state.preview?.error).toContain("STALE_READ"));
    await expect(tool.execute(ctx.toolCallId, input, undefined, undefined, undefined as never)).rejects.toThrow("STALE_READ");
    expect(readFileSync(file, "utf8")).toBe("int x = 2;\r\n");
  });

  it("only renders the latest arguments during stream updates", async () => {
    const file = join(root, "text.txt");
    writeFileSync(file, "target\n");
    const tool = createCharsetEditDefinition(root, createReadScope());
    const ctx = contextFor();
    const request = (newText: string) => ({ path: file, edits: [{ oldText: "target", newText }] });
    tool.renderCall(request("old-preview"), theme, ctx);
    tool.renderCall(request("new-preview"), theme, ctx);
    await vi.waitFor(() => expect(ctx.state.preview?.diff).toContain("new-preview"));
    expect(ctx.state.preview?.diff).not.toContain("old-preview");
  });
});
