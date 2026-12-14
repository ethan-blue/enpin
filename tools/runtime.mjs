import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = path.join(root, "src");
let useSource;

/** Installed tools use compiled ESM. Unbuilt checkouts use the same module names in src. */
export function loadRuntime(name) {
  if (useSource === undefined) {
    useSource = !existsSync(path.join(root, "dist", "encoding", "classify.js"));
    if (useSource) {
      if (root.split(path.sep).includes("node_modules") || !existsSync(path.join(src, "config.ts"))) {
        throw new Error("Compiled enpin runtime missing. Run npm run build or reinstall enpin.");
      }
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
            const file = fileURLToPath(new URL(specifier, context.parentURL));
            if (file.startsWith(src + path.sep) && !path.extname(file)) {
              for (const candidate of [file + ".ts", path.join(file, "index.ts")]) {
                if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
              }
            }
          }
          return nextResolve(specifier, context);
        },
      });
    }
  }
  const file = useSource ? path.join(src, name + ".ts") : path.join(root, "dist", name + ".js");
  return import(pathToFileURL(file).href);
}

export const runtimeMode = () => useSource ? "src-dev" : "dist";
