// One reading of how a person names an order: by number, by Shopify-era id, or by UUID. `orderRefMatch` (holds.ts) finds the order; these give two
// spellings of the same order one key, so rows that stored the reference as typed ("01001", "001001", an upper-case UUID) can be matched to the order.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** The key of a reference as typed: a number or legacy id without its leading zeros, a UUID in lower case. Keeps the number and legacy namespaces apart, as orderRefMatch does. */
export function orderRefKey(ref: string): string {
  if (/^[0-9]{1,9}$/.test(ref)) return `n:${ref.replace(/^0+/, "")}`;
  if (/^[0-9]{10,18}$/.test(ref)) return `l:${ref.replace(/^0+/, "")}`;
  return `u:${ref.toLowerCase()}`;
}

/** The same key, computed in SQL for a text expression. */
export const orderRefKeySql = (ref: SQL): SQL => sql`case
  when (${ref}) ~ '^[0-9]{1,9}$' then 'n:' || ltrim(${ref}, '0')
  when (${ref}) ~ '^[0-9]{10,18}$' then 'l:' || ltrim(${ref}, '0')
  else 'u:' || lower(${ref}) end`;

/** Every key a reference to this order can have. */
export const orderRefKeys = (order: { id: string; number: number; legacyId: bigint | number | string }): string[] =>
  [`u:${order.id.toLowerCase()}`, `n:${order.number}`, `l:${order.legacyId}`];
