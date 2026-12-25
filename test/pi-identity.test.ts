// Verifies Pi native extension self-identification (GitHub Issue #2):
// 1. All five overridden built-in file tools identify `enpin` in label, description, and promptSnippet.
// 2. Always-on Pi identity note fires in zero-config mode while preserving `systemNoteFor` config-only semantics.
// 3. Combined schema + identity + config note stays compact and strictly below Native Pi's 4-tool baseline.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as piHost from "@earendil-works/pi-coding-agent";
import register from "../src/index";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearReadBaselines } from "../src/operations";
import { disposeAllNativeClients } from "../src/native-client";
import {
  ENCODING_NOTE,
  PI_IDENTITY_NOTE,
  configAppliesTo,
  piIdentityNote,
  piSystemNoteFor,
  systemNoteFor,
} from "../src/sysnote";

interface CapturedTool {
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters?: unknown;
}

type EventHandler = (event: any, ctx?: any) => Promise<any> | any;

function makeFakePi() {
  const tools = new Map<string, CapturedTool>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const handlers = new Map<string, EventHandler>();
  const piStub = {
    registerTool: (t: CapturedTool) => tools.set(t.name, t),
    registerCommand: (name: string, opts: { handler: (args: string, ctx: any) => Promise<void> }) =>
      commands.set(name, opts),
    on: (name: string, fn: EventHandler) => {
      handlers.set(name, fn);
      return () => undefined;
    },
  };
  return { piStub, tools, commands, handlers };
}

let root: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearEncodingNotes();
  clearReadBaselines();
  root = mkdtempSync(join(tmpdir(), "pi-identity-"));
  process.chdir(root);
});

afterEach(async () => {
  await disposeAllNativeClients();
  process.chdir(prevCwd);
  rmSync(root, { recursive: true, force: true });
});

describe("Pi native extension identity (Issue #2)", () => {
  it("marks all five overridden built-in tools with explicit enpin identity in label, description, and promptSnippet", () => {
    const { piStub, tools } = makeFakePi();
    register(piStub as never);

    const expectedTools = ["read", "write", "edit", "apply_patch", "grep"];
    expect([...tools.keys()].sort()).toEqual([...expectedTools].sort());

    for (const name of expectedTools) {
      const tool = tools.get(name)!;
      expect(tool.label, `${name}.label`).toBe(`${name} (enpin)`);
      expect(tool.description?.startsWith("[enpin] "), `${name}.description prefix`).toBe(true);
      expect(tool.promptSnippet, `${name}.promptSnippet`).toMatch(/\benpin\b/i);
    }

    // A model scanning tool descriptions for "enpin" matches all five overridden tools.
    const matches = [...tools.values()].filter((t) => /enpin/i.test(`${t.name} ${t.description ?? ""} ${t.promptSnippet ?? ""}`));
    expect(matches.map((t) => t.name).sort()).toEqual([...expectedTools].sort());
  });

  it("injects the always-on Pi identity note in zero-config directories without breaking systemNoteFor(cwd) === null", async () => {
    writeFileSync(join(root, "plain.ts"), "export const ok = true;\n");
    expect(await configAppliesTo(root)).toBe(false);
    expect(await systemNoteFor(root)).toBeNull();
    expect(piIdentityNote()).toBe(PI_IDENTITY_NOTE);
    expect(await piSystemNoteFor(root)).toBe(PI_IDENTITY_NOTE);

    const { piStub, handlers } = makeFakePi();
    register(piStub as never);
    const beforeStart = handlers.get("before_agent_start")!;
    expect(beforeStart).toBeDefined();

    const res = await beforeStart({ type: "before_agent_start", systemPrompt: "Base prompt." });
    expect(res?.systemPrompt).toBe(`Base prompt.\n\n${PI_IDENTITY_NOTE}`);
    expect(res?.systemPrompt).not.toContain(ENCODING_NOTE);

    // Verify the identity note explicitly maps all five built-in tools and suppresses MCP search.
    for (const name of ["read", "write", "edit", "apply_patch", "grep"]) {
      expect(PI_IDENTITY_NOTE).toContain(`\`${name}\``);
    }
    expect(PI_IDENTITY_NOTE).toMatch(/enpin MCP/i);
    expect(PI_IDENTITY_NOTE).toMatch(/mcp__enpin__\*/);
    expect(PI_IDENTITY_NOTE).toMatch(/do not search for MCP tools/i);
  });

  it("appends both PI_IDENTITY_NOTE and ENCODING_NOTE when .enpin.json applies and refreshes after /enpin-init", async () => {
    const { piStub, commands, handlers } = makeFakePi();
    register(piStub as never);
    const beforeStart = handlers.get("before_agent_start")!;

    // Zero-config before init -> identity note only.
    const initial = await beforeStart({ type: "before_agent_start", systemPrompt: "Base" });
    expect(initial?.systemPrompt).toBe(`Base\n\n${PI_IDENTITY_NOTE}`);

    // Creating .enpin.json via /enpin-init resets notePromise so the next turn includes ENCODING_NOTE too.
    await commands.get("enpin-init")!.handler("embedded-c", { cwd: root, ui: { notify: () => {} } });
    expect(await systemNoteFor(root)).toBe(ENCODING_NOTE);
    expect(await piSystemNoteFor(root)).toBe(`${PI_IDENTITY_NOTE}\n${ENCODING_NOTE}`);

    const afterInit = await beforeStart({ type: "before_agent_start", systemPrompt: "Base" });
    expect(afterInit?.systemPrompt).toBe(`Base\n\n${PI_IDENTITY_NOTE}\n${ENCODING_NOTE}`);
  });

  it("handles empty systemPrompt, idempotent replay, and alternate ctx.cwd cleanly", async () => {
    const { piStub, handlers } = makeFakePi();
    register(piStub as never);
    const beforeStart = handlers.get("before_agent_start")!;

    // Empty systemPrompt produces no leading blank lines.
    const emptyRes = await beforeStart({ type: "before_agent_start", systemPrompt: "" });
    expect(emptyRes?.systemPrompt).toBe(PI_IDENTITY_NOTE);

    // Replaying with a prompt that already contains the note is a no-op.
    const replayRes = await beforeStart({ type: "before_agent_start", systemPrompt: `Base\n\n${PI_IDENTITY_NOTE}` });
    expect(replayRes).toBeUndefined();

    // Passing a separate configured ctx.cwd resolves the note for that directory.
    const configuredSub = join(root, "configured-sub");
    mkdirSync(configuredSub, { recursive: true });
    writeFileSync(join(configuredSub, ".enpin.json"), JSON.stringify({ sourceEncoding: "GBK" }));
    const subRes = await beforeStart({ type: "before_agent_start", systemPrompt: "Base" }, { cwd: configuredSub });
    expect(subRes?.systemPrompt).toBe(`Base\n\n${PI_IDENTITY_NOTE}\n${ENCODING_NOTE}`);

    // If PI_IDENTITY_NOTE is already present, only the missing ENCODING_NOTE line is appended.
    const partialRes = await beforeStart(
      { type: "before_agent_start", systemPrompt: `Base\n\n${PI_IDENTITY_NOTE}` },
      { cwd: configuredSub },
    );
    expect(partialRes?.systemPrompt).toBe(`Base\n\n${PI_IDENTITY_NOTE}\n\n${ENCODING_NOTE}`);
  });

  it("keeps token overhead minimal: all 5 enpin tools + PI_IDENTITY_NOTE + ENCODING_NOTE remain smaller than Native Pi's 4 tools", () => {
    const nativeTools = [
      piHost.createReadToolDefinition(root),
      piHost.createWriteToolDefinition(root),
      piHost.createEditToolDefinition(root),
      piHost.createGrepToolDefinition(root),
    ];
    const { piStub, tools } = makeFakePi();
    register(piStub as never);

    const sizeOf = (
      list: readonly {
        name: string;
        description?: string;
        promptSnippet?: string;
        promptGuidelines?: string[];
        parameters?: unknown;
      }[],
    ) =>
      list.reduce(
        (sum, t) =>
          sum +
          JSON.stringify({
            name: t.name,
            description: t.description,
            promptSnippet: t.promptSnippet,
            promptGuidelines: t.promptGuidelines,
            parameters: t.parameters,
          }).length,
        0,
      );

    const nativeChars = sizeOf(nativeTools);
    const enpinChars = sizeOf([...tools.values()]);
    expect(PI_IDENTITY_NOTE.length).toBeLessThan(260);
    expect(enpinChars + PI_IDENTITY_NOTE.length + ENCODING_NOTE.length).toBeLessThan(nativeChars);
  });
});
