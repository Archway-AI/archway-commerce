// A digest of an action's parameters that does not depend on key order, so two callers that send the same thing in another order agree.
import { createHash } from "node:crypto";
import type { Params } from "./port.ts";

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sortKeys(v)]));
  return value;
};

export const canonicalJson = (params: Params): string => JSON.stringify(sortKeys(params));
export const paramsDigest = (params: Params): string => createHash("sha256").update(canonicalJson(params), "utf8").digest("hex");
