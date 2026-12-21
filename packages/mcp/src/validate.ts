// Input is checked against the tool's own JSON Schema before anything is sent, so a malformed call costs no round trip and creates no request in the ledger.
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const cache = new Map<object, ValidateFunction>();

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Problems with the arguments, as short sentences; empty when they fit. */
export function problems(schema: object, args: unknown): string[] {
  let check = cache.get(schema);
  if (!check) { check = ajv.compile(schema); cache.set(schema, check); }
  if (check(args)) return [];
  return (check.errors ?? []).map((e) => `${e.instancePath || "arguments"} ${e.message}${e.params && "allowedValues" in e.params ? `: ${(e.params.allowedValues as unknown[]).join(", ")}` : ""}`.trim());
}

/** A string argument that the schema calls a uuid must look like one; ajv's format check is off because the manifest's formats are hints. */
export function uuidProblems(schema: { properties?: Record<string, { format?: string }> }, args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, p] of Object.entries(schema.properties ?? {})) if (p.format === "uuid" && typeof args[k] === "string" && !uuid.test(args[k])) out.push(`/${k} must be a uuid`);
  return out;
}
