import { EditError } from "./edit/diagnostics";
import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";

function loadInspector() {
  const ffi = createRequire(import.meta.url)("koffi");
  const kernel = ffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)");
  const query = kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, _Out_ void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const unnamed = Buffer.from("::$DATA", "utf16le");
  return (path: string) => {
    // FILE_READ_ATTRIBUTES, all share modes, OPEN_EXISTING, OPEN_REPARSE_POINT.
    const handle = open(toNamespacedPath(path), 0x80, 7, null, 3, 0x00200000, 0);
    if (handle === -1 || handle === -1n) throw new Error("Cannot open file for stream inspection.");
    try {
      const list = Buffer.alloc(8192);
      // FileStreamInfo. Only a single, complete unnamed data record permits mutation.
      if (!query(handle, 7, list, list.length)) throw new Error("Incomplete Windows stream list.");
      return list.readUInt32LE(0) === 0 && list.readUInt32LE(4) === unnamed.length &&
        list.subarray(24, 24 + unnamed.length).equals(unnamed);
    } finally {
      close(handle);
    }
  };
}

let inspect: ReturnType<typeof loadInspector> | undefined;

export function requirePlainStreams(path: string): void {
  if (process.platform !== "win32") return;
  let plain: boolean;
  try {
    inspect ??= loadInspector();
    plain = inspect(path);
  } catch (error) {
    throw new EditError("UNSUPPORTED_FILE", `[STREAM_CHECK_FAILED; not_applied] Cannot confirm Windows streams for ${path}: ${String(error)}`);
  }
  if (!plain) throw new EditError("UNSUPPORTED_FILE", `[NAMED_STREAMS_REFUSED; not_applied] Additional Windows streams on ${path}.`);
}
