// Schema-driven argument validation shared by every tools/call before any work is scheduled.
// A wrong-typed or unknown argument must fail here, with no side effect: the published inputSchema
// promises these types (`additionalProperties: false`), and the native core enforces the same rules.
export interface JsonSchemaLike {
  type?: string;
  /** Array arguments may also arrive as one object, which is wrapped into a one-element array. */
  "x-single-object"?: boolean;
  required?: readonly string[];
  enum?: readonly unknown[];
  properties?: Record<string, JsonSchemaLike>;
  items?: JsonSchemaLike;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean | JsonSchemaLike;
}

export class InputValidationError extends Error {
  constructor(message: string) {
    super(`[INVALID_INPUT; not_applied] ${message}`);
    this.name = "InputValidationError";
  }
}

const describe = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

function typeMatches(v: unknown, type: string): boolean {
  switch (type) {
    case "object": return !!v && typeof v === "object" && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    default: return true;
  }
}

function typeName(v: unknown): string {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
}

type PathNode = { parent: PathNode | null; key: string | number };

function formatPath(node: PathNode): string {
  const parts: (string | number)[] = [];
  for (let cur: PathNode | null = node; cur !== null; cur = cur.parent) parts.push(cur.key);
  let out = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (typeof part === "number") out += `[${part}]`;
    else out = out ? `${out}.${part}` : part;
  }
  return out;
}

function validateNode(value: unknown, schema: JsonSchemaLike, node: PathNode): void {
  if (schema.type && !typeMatches(value, schema.type)) {
    throw new InputValidationError(`"${formatPath(node)}" must be a ${schema.type} (received ${describe(value)}).`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new InputValidationError(`"${formatPath(node)}" must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")} (received ${describe(value)}).`);
  }
  if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = schema.required;
    if (required) {
      for (let i = 0; i < required.length; i++) {
        const key = required[i];
        if (obj[key] === undefined) throw new InputValidationError(`"${key}" is required.`);
      }
    }
    const props = schema.properties;
    const addl = schema.additionalProperties;
    if (props || addl !== undefined) {
      for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        const child = obj[key];
        const childSchema = props?.[key];
        if (childSchema) {
          validateNode(child, childSchema, { parent: node, key });
        } else if (addl === false) {
          throw new InputValidationError(`Unknown argument "${key}".`);
        } else if (addl && typeof addl === "object") {
          validateNode(child, addl, { parent: node, key });
        }
      }
    }
  }
  if (schema.type === "array" && Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw new InputValidationError(`"${formatPath(node)}" must contain at least ${schema.minItems} item(s) (received ${value.length}).`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new InputValidationError(`"${formatPath(node)}" must contain at most ${schema.maxItems} item(s) (received ${value.length}).`);
    }
    const items = schema.items;
    if (items) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], items, { parent: node, key: i });
      }
    }
  }
}

/** Validate `value` against the subset of JSON Schema the tool schemas use. Throws on the first violation. */
export function validateAgainstSchema(value: unknown, schema: JsonSchemaLike, path: string): void {
  validateNode(value, schema, { parent: null, key: path });
}

function normalizeNode(schema: JsonSchemaLike, args: unknown, node: PathNode): unknown {
  if (schema.type === "array") {
    let arr: unknown = args;
    let changed = false;
    if (typeof arr === "string") {
      let parsed: unknown;
      try { parsed = JSON.parse(arr); } catch { parsed = undefined; }
      if (Array.isArray(parsed)) { arr = parsed; changed = true; }
      else if (schema["x-single-object"] && parsed && typeof parsed === "object") { arr = [parsed]; changed = true; }
      else throw new InputValidationError(`"${formatPath(node)}" must be an array (received a string that is not a JSON array).`);
    } else if (schema["x-single-object"] && arr && typeof arr === "object" && !Array.isArray(arr)) {
      arr = [arr];
      changed = true;
    }
    if (Array.isArray(arr) && schema.items) {
      const items = schema.items;
      let out: unknown[] | null = null;
      for (let i = 0; i < arr.length; i++) {
        const prev = arr[i];
        const next = normalizeNode(items, prev, { parent: node, key: i });
        if (out) {
          out[i] = next;
        } else if (next !== prev) {
          out = arr.slice(0, i);
          out.push(next);
        }
      }
      if (out) return out;
      return changed ? arr : args;
    }
    return arr;
  }
  if (schema.type === "object" && args && typeof args === "object" && !Array.isArray(args) && schema.properties) {
    const obj = args as Record<string, unknown>;
    const props = schema.properties;
    let out: Record<string, unknown> | null = null;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      const childSchema = props[key];
      if (!childSchema) continue;
      const prev = obj[key];
      const next = normalizeNode(childSchema, prev, { parent: node, key });
      if (next !== prev) {
        if (!out) out = { ...obj };
        out[key] = next;
      }
    }
    return out ?? args;
  }
  return args;
}

/**
 * Normalize the documented LLM-argument coercions before validation: an array argument may arrive as a
 * JSON-encoded array string, and an array flagged x-single-object may arrive as one object. The original
 * arguments are never mutated (copy-on-write when coercion occurs). Throws on a string that is not a JSON array.
 */
export function normalizeToolArguments(schema: JsonSchemaLike, args: unknown, path: string): unknown {
  return normalizeNode(schema, args, { parent: null, key: path });
}

type ToolEntry = { name: string; inputSchema?: JsonSchemaLike };
const toolIndexCache = new WeakMap<readonly ToolEntry[], Map<string, ToolEntry>>();

function findTool(tools: readonly ToolEntry[], toolName: string): ToolEntry | undefined {
  let byName = toolIndexCache.get(tools);
  if (!byName) {
    byName = new Map();
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!byName.has(t.name)) byName.set(t.name, t);
    }
    toolIndexCache.set(tools, byName);
  }
  return byName.get(toolName);
}

/** Validate the arguments of one tool by name against `tools`; returns the normalized arguments. Throws InputValidationError. */
export function validateToolArguments(tools: readonly { name: string; inputSchema?: JsonSchemaLike }[], toolName: string, args: unknown): Record<string, unknown> {
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    throw new InputValidationError(`"arguments" must be an object (received ${typeName(args)}).`);
  }
  const tool = findTool(tools, toolName);
  if (!tool || !tool.inputSchema) return (args ?? {}) as Record<string, unknown>;
  const normalized = normalizeToolArguments(tool.inputSchema, args ?? {}, "arguments");
  validateAgainstSchema(normalized, tool.inputSchema, "arguments");
  return normalized as Record<string, unknown>;
}
