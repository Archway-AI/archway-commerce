// The small subset of JSON Schema the event catalogue and the action manifest use, and a validator for it. Draft 2020-12 vocabulary: type (one or a
// list), properties, required, items, enum, nullable by listing "null" in type. No $ref, no combinators: a schema here is plain enough for an MCP tool
// generator or a webhook receiver to read without a library.
import type { Schema, SchemaType } from "../../packages/sdk/schema.ts";
export type { Schema, SchemaType } from "../../packages/sdk/schema.ts";

const typeOf = (v: unknown): SchemaType | "undefined" =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v === "string" ? "string" : typeof v === "boolean" ? "boolean"
    : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : "undefined";

/** The problems a value has against a schema, as `path: message` lines. Empty when it fits. */
export function problems(schema: Schema, value: unknown, path = "$"): string[] {
  const out: string[] = [];
  const actual = typeOf(value);
  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const fits = allowed.includes(actual as SchemaType) || (actual === "integer" && allowed.includes("number"));
    if (!fits) return [`${path}: expected ${allowed.join(" or ")}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value as never)) out.push(`${path}: not one of ${schema.enum.join(", ")}`);
  if (schema.minimum !== undefined && typeof value === "number" && value < schema.minimum) out.push(`${path}: below ${schema.minimum}`);
  if (schema.maximum !== undefined && typeof value === "number" && value > schema.maximum) out.push(`${path}: above ${schema.maximum}`);
  if (actual === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) out.push(`${path}.${key}: missing`);
    for (const [key, v] of Object.entries(obj)) {
      const sub = schema.properties?.[key];
      if (sub) out.push(...problems(sub, v, `${path}.${key}`));
      else if (schema.additionalProperties === false) out.push(`${path}.${key}: not allowed`);
      else if (typeof schema.additionalProperties === "object") out.push(...problems(schema.additionalProperties, v, `${path}.${key}`));
    }
  }
  if (actual === "array" && schema.items) (value as unknown[]).forEach((v, i) => out.push(...problems(schema.items!, v, `${path}[${i}]`)));
  return out;
}

// Builders, so the catalogue reads as data.
/** Marks a value as personal (see `Schema["x-personal"]`). */
export const personal = (schema: Schema): Schema => ({ ...schema, "x-personal": true });
export const str = (description?: string): Schema => ({ type: "string", ...(description ? { description } : {}) });
export const nullableStr = (description?: string): Schema => ({ type: ["string", "null"], ...(description ? { description } : {}) });
export const int = (description?: string): Schema => ({ type: "integer", ...(description ? { description } : {}) });
export const bool = (description?: string): Schema => ({ type: "boolean", ...(description ? { description } : {}) });
export const arr = (items: Schema): Schema => ({ type: "array", items });
export const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({ type: "object", properties, required });
