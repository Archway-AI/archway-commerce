import { randomUUIDv7 } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { WriteError } from "../admin/input.ts";
import { regexBudget, validationProblem } from "../content/validations.ts";
import { isReferenceType, normalizeValue, parseType } from "../content/values.ts";
import type { Tx } from "../db/client.ts";
import { type CartMetafield, metafieldDefinitions, metafields } from "../db/schema.ts";

export type CartMetafieldInput = { key: string; type: string; value: string };

// Match the Admin batch limit. Bound shopper-supplied text both per field and for the whole cart.
/** The most metafields a cart holds; an order copies at most this many (`copyCartMetafields`). */
export const MAX_FIELDS = 25;
const MAX_VALUE_BYTES = 4096;
const MAX_CART_BYTES = 16_384;

export function cartMetafieldName(input: string) {
  const match = /^(?:([A-Za-z0-9_-]{2,64})\.)?([A-Za-z0-9_-]{2,64})$/.exec(input);
  return match ? { namespace: match[1] ?? "custom", key: match[2] } : null;
}

type FieldError = {
  code: "BLANK" | "INVALID_VALUE" | "INVALID_TYPE" | "TOO_LONG" | "LESS_THAN_OR_EQUAL_TO";
  elementIndex?: number;
  field?: "key" | "type" | "value";
};

export function validateCartMetafields(inputs: CartMetafieldInput[]): CartMetafield[] | FieldError {
  if (!Array.isArray(inputs) || inputs.length > MAX_FIELDS) return { code: "LESS_THAN_OR_EQUAL_TO" };
  const result: CartMetafield[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const [elementIndex, input] of inputs.entries()) {
    if (input?.key === "") return { code: "BLANK", elementIndex, field: "key" };
    const name = typeof input?.key === "string" && cartMetafieldName(input.key);
    if (!name || seen.has(`${name.namespace}.${name.key}`)) return { code: "INVALID_VALUE", elementIndex, field: "key" };
    seen.add(`${name.namespace}.${name.key}`);
    if (typeof input.type !== "string" || input.type.length > 64 || !parseType(input.type) || isReferenceType(input.type)) {
      return { code: "INVALID_TYPE", elementIndex, field: "type" };
    }
    const invalid = { code: "INVALID_VALUE", elementIndex, field: "value" } as const;
    if (typeof input.value !== "string" || !input.value.isWellFormed() || input.value.includes("\0")) return invalid;
    if (Buffer.byteLength(input.value) > MAX_VALUE_BYTES) return { code: "TOO_LONG", elementIndex, field: "value" };
    try {
      const value = normalizeValue(input.type, input.value);
      const size = Buffer.byteLength(value);
      bytes += size;
      if (size > MAX_VALUE_BYTES || bytes > MAX_CART_BYTES) return { code: "TOO_LONG", elementIndex, field: "value" };
      result.push({ ...name, type: input.type, value });
    } catch (error) {
      if (error instanceof WriteError && error.status === 400) return invalid;
      throw error;
    }
  }
  return result;
}

export function parseCartMetafields(inputs: CartMetafieldInput[]): CartMetafield[] | null {
  const fields = validateCartMetafields(inputs);
  return Array.isArray(fields) ? fields : null;
}

export function mergeCartMetafields(existing: CartMetafield[], incoming: CartMetafield[]) {
  // Map replacement preserves position. Validate the final cart after all replacements.
  const merged = new Map<string, CartMetafieldInput>();
  for (const field of [...existing, ...incoming]) {
    const key = `${field.namespace}.${field.key}`;
    merged.set(key, { key, type: field.type, value: field.value });
  }
  return parseCartMetafields([...merged.values()]);
}

/** The order transaction decides which of the cart's values still match an enabled merchant definition. */
export async function copyCartMetafields(tx: Tx, orgId: string, orderId: string, fields: CartMetafield[]) {
  if (!fields.length) return;
  const d = metafieldDefinitions;
  const definitions = await tx.select({ namespace: d.namespace, key: d.key, type: d.type, validations: d.validations }).from(d).where(and(
    eq(d.orgId, orgId), eq(d.ownerType, "ORDER"), eq(d.cartToOrderCopyable, true),
    or(...fields.map((f) => and(eq(d.namespace, f.namespace), eq(d.key, f.key)))),
  )).for("share");
  const byName = new Map(definitions.map((d) => [`${d.namespace}.${d.key}`, d]));
  const budget = regexBudget();
  const keep = fields.filter(({ namespace, key, type, value }) => {
    const def = byName.get(`${namespace}.${key}`);
    return def && def.type === type && !validationProblem(type, def.validations, value, budget);
  });
  if (!keep.length) return;
  const ids = await allocateLegacyIds(tx, orgId, keep.length);
  await tx.insert(metafields).values(keep.map((field, i) => ({
    orgId, id: randomUUIDv7(), legacyId: ids[i], ownerType: "ORDER" as const, ownerId: orderId, ...field,
  })));
}
