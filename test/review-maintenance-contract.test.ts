// Maintenance contract tests:
// - typed CharsetFault errors on expected rejections (no plain Error / INTERNAL noise)
// - mid-batch cancellation and partial failure reporting (applied: true, outcome: "uncertain", completedCount)
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { autoFixMixedLineEndings, convertFileEncoding, normalizeFileLineEndings } from "../src/maintenance";
import { createReadScope } from "../src/operations";

describe("Maintenance fault contracts & partial-batch semantics", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "enpin-maint-"));
  });

  afterEach(() => {
    for (const f of ["a.c", "b.c", "bad.c", "bin.dat"]) {
      const p = path.join(dir, f);
      if (existsSync(p)) {
        try { chmodSync(p, 0o666); } catch { /* ignore */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns structured not_applied fault on unsupported encoding and throws typed CharsetFault on unmappable/binary/mixed inputs", async () => {
    const scope = createReadScope();
    const gbk = path.join(dir, "a.c");
    writeFileSync(gbk, iconv.encode("// 中文\r\nint a = 1;\r\n", "GBK"));

    const unsup = await convertFileEncoding(gbk, "TOTALLY_FAKE_ENC", scope);
    expect(unsup.ok).toBe(false);
    expect(unsup.fault?.code).toBe("INVALID_INPUT");
    expect(unsup.fault?.outcome).toBe("not_applied");

    // Binary file throws typed BINARY_FILE fault.
    const bin = path.join(dir, "bin.dat");
    writeFileSync(bin, Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
    await expect(normalizeFileLineEndings(bin, "LF", scope)).rejects.toMatchObject({
      fault: { code: "BINARY_FILE", outcome: "not_applied" },
    });

    // Unmappable conversion (UTF-8 emoji -> GBK) throws typed UNMAPPABLE fault.
    const emoji = path.join(dir, "bad.c");
    writeFileSync(emoji, "// rocket 🚀\n", "utf8");
    await expect(convertFileEncoding(emoji, "GBK", scope)).rejects.toMatchObject({
      fault: { code: "UNMAPPABLE", outcome: "not_applied" },
    });
  });

  it("aborts autoFixMixedLineEndings cleanly before execution when pre-aborted and reports structured uncertain partial state when failing mid-batch", async () => {
    const scope = createReadScope();
    const a = path.join(dir, "a.c");
    const b = path.join(dir, "b.c");
    const mixed = Buffer.from("line1\r\nline2\r\nline3\n", "utf8");
    writeFileSync(a, mixed);
    writeFileSync(b, mixed);

    // Pre-aborted signal rejects with CANCELLED and leaves both files untouched.
    const ac = new AbortController();
    ac.abort();
    await expect(autoFixMixedLineEndings(dir, null, scope, false, ac.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
    expect(readFileSync(a).equals(mixed)).toBe(true);
    expect(readFileSync(b).equals(mixed)).toBe(true);

    // Make the second file read-only so first file fixes and second fails mid-batch -> structured uncertain fault.
    chmodSync(b, 0o444);
    await expect(autoFixMixedLineEndings(dir, null, scope, false)).rejects.toMatchObject({
      fault: {
        applied: true,
        outcome: "uncertain",
        completedCount: 1,
      },
    });
    // First file was normalized to CRLF; second stayed untouched.
    expect(readFileSync(a, "utf8")).toBe("line1\r\nline2\r\nline3\r\n");
    expect(readFileSync(b).equals(mixed)).toBe(true);
  });
});
