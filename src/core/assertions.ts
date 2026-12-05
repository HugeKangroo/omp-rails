import type { AssertionOp, CheckAssertionSpec } from "./graph-types.ts";

export const ASSERTION_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "regex"] as const satisfies readonly AssertionOp[];
const fields = new Set(["id", "op", "value", "label", "command", "filePath", "field", "required"]);

// Both wire formats fail closed. Dropping a malformed constraint could turn a failed delivery into a pass.
export function parseCheckAssertionsInput(raw: unknown, path = "checkAssertions", yaml = false): CheckAssertionSpec[] | undefined {
  if (raw === undefined || (!yaml && raw === null)) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${path} must be an array.`);
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const prefix = `${path}[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${prefix} must be an object.`);
    // Optional TypeBox fields can arrive as null. YAML keeps strict scalar validation.
    const r: Record<string, unknown> = yaml ? item as Record<string, unknown> : Object.fromEntries(Object.entries(item).filter(([, v]) => v !== null));
    for (const k of Object.keys(r)) {
      if (!(yaml && k === "file_path") && (!fields.has(k) || (yaml && k === "filePath"))) {
        throw new Error(`Unknown ${prefix} field "${k}".`);
      }
    }
    const str = (key: string): string => {
      const v = r[key];
      if (typeof v !== "string" || !v.trim()) throw new Error(`${prefix}.${key} must be a non-empty string.`);
      return v.trim();
    };
    const id = str("id"), op = ASSERTION_OPS.find(o => o === r.op), value = r.value;
    if (seen.has(id)) throw new Error(`Duplicate assertion "${id}" at ${prefix}.`);
    seen.add(id);
    if (!op) throw new Error(`${prefix}.op must be one of ${ASSERTION_OPS.join(", ")}.`);
    if (typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
      throw new Error(`${prefix}.value must be a string, boolean or finite number.`);
    }
    if (r.required !== undefined && typeof r.required !== "boolean") throw new Error(`${prefix}.required must be boolean.`);
    const fileKey = yaml ? "file_path" : "filePath";
    return {
      id, op, value,
      ...(r.label !== undefined ? { label: str("label") } : {}),
      ...(r.command !== undefined ? { command: str("command") } : {}),
      ...(r[fileKey] !== undefined ? { filePath: str(fileKey) } : {}),
      ...(r.field !== undefined ? { field: str("field") } : {}),
      ...(r.required !== undefined ? { required: r.required } : {}),
    };
  });
}
