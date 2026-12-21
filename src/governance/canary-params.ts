// Test support: stored parameters for every governed action, with a canary string in every text field the action's schema lets a person fill. A schema that leaves an object
// open (`body`, `settings`, `patch`: "the route's JSON body") gets canaries under the names such bodies use for free text, at depth. The visible values (enums, ids, numbers)
// are what the redaction may keep. Used by the redaction tests over REST and MCP, so a new action in the registry is covered without being named.
import { randomUUID } from "node:crypto";
import { ACTION_ENTRIES } from "../events/manifest.ts";
import type { Schema } from "../events/schema.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { PERSONAL_IN_PARAMS } from "./pii.ts";

export type Canaries = { params: Record<string, unknown>; canaries: string[] };

const OPEN_BODY_KEYS = ["note", "staffNote", "message", "reason", "customerNote", "title", "name", "comment"];

export function canaryParams(action: ActionName): Canaries {
  const canaries: string[] = [];
  const listedSafe = ((ACTIONS[action] as { safe?: readonly string[] }).safe ?? []);
  const canary = (path: string) => {
    // A path the action lists as safe holds a reference, not words: it is meant to show, so it carries no canary.
    if (listedSafe.includes(path.replace(/^params\./, ""))) return "1001";
    const value = `CANARY<${action}|${path}|${randomUUID().slice(0, 8)}>`;
    canaries.push(value);
    return value;
  };
  const build = (schema: Schema | undefined, path: string): unknown => {
    if (!schema) return canary(path);
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (schema.enum) return schema.enum.find((v) => v !== null) ?? null;
    if (types.includes("object") || schema.properties) {
      if (schema.properties) return Object.fromEntries(Object.entries(schema.properties).map(([key, sub]) => [key, build(sub, `${path}.${key}`)]));
      // An open object: free text under the usual names, one level down and in a list.
      return {
        ...Object.fromEntries(OPEN_BODY_KEYS.map((key) => [key, canary(`${path}.${key}`)])),
        nested: { deep: { note: canary(`${path}.nested.deep.note`) }, list: [{ message: canary(`${path}.nested.list[0].message`) }, canary(`${path}.nested.list[1]`)] },
        quantity: 2,
      };
    }
    if (types.includes("array")) return [build(schema.items, `${path}[0]`)];
    if (types.includes("string")) return schema.format === "uuid" ? randomUUID() : canary(path);
    if (types.includes("integer") || types.includes("number")) return 1;
    if (types.includes("boolean")) return true;
    return canary(path);
  };
  const params = build(ACTION_ENTRIES[action].params, "params") as Record<string, unknown>;
  return { params, canaries };
}

/**
 * The numeric variant: a number is not text, but under a personal key it is still personal (a zip, a phone, a coordinate). Every open object in the action's params gets a unique
 * number under every personal key the redaction knows, and a list of objects with personal numbers one level down. `numbers` are the values to look for.
 */
export function numericCanaryParams(action: ActionName): { params: Record<string, unknown>; numbers: string[] } {
  const numbers: string[] = [];
  let next = 900_000_000;
  const unique = (decimal: boolean) => { const n = decimal ? 43 + (++next - 900_000_000) / 1_000_000 + 0.000001 : ++next; numbers.push(String(n)); return n; };
  const build = (schema: Schema | undefined): unknown => {
    if (!schema) return null;
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    if (schema.properties) return Object.fromEntries(Object.entries(schema.properties).map(([key, sub]) => [key, build(sub)]));
    if (types.includes("object")) {
      return {
        // Each personal name in its camelCase, snake_case and Pascal forms.
        ...Object.fromEntries([...new Set(PERSONAL_IN_PARAMS.flatMap((key) => [key, key.replace(/([A-Z])/g, "_$1").toLowerCase(), key[0].toUpperCase() + key.slice(1)]))]
          .map((k) => [k, unique(/^(?:latitude|longitude|lat|lng|lon)$/i.test(k))])),
        // An object with two address parts is an address: nothing inside shows, whatever the other keys are called.
        shipTo: { city: unique(false), country_code: unique(false), mystery: unique(false), deep: { anything: unique(false), list: [unique(false)] } },
        wrapper: { list: [{ zip: unique(false), phone: unique(false), latitude: unique(true), longitude: unique(true), address1: unique(false) }] },
        quantity: 2,
      };
    }
    if (types.includes("array")) return [build(schema.items)];
    if (schema.enum) return schema.enum.find((v) => v !== null) ?? null;
    if (types.includes("string")) return schema.format === "uuid" ? randomUUID() : "ref";
    if (types.includes("integer") || types.includes("number")) return 1;
    if (types.includes("boolean")) return true;
    return null;
  };
  const params = build(ACTION_ENTRIES[action].params) as Record<string, unknown>;
  return { params, numbers };
}
