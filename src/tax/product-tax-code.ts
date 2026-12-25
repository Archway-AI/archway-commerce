// A product's optional provider tax code (db/0883): Stripe Tax `txcd_*`, an Avalara code like `P0000000`, or an Anrok product ID.
// A line with no code carries no `taxCode` key at all, so its request, digest and idempotency key are what they were before codes existed.
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { products } from "../db/schema.ts";

export const TAX_CODE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** `{ taxCode }` when the code is set, `{}` when it is not. */
export const taxCodeOf = (code: string | null | undefined): { taxCode?: string } => (code ? { taxCode: code } : {});

/** The tax codes of the given products that have one. */
export async function productTaxCodes(db: Queryable, orgId: string, productIds: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
  const ids = [...new Set(productIds.filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const rows = await db.select({ id: products.id, taxCode: products.taxCode }).from(products)
    .where(and(eq(products.orgId, orgId), inArray(products.id, ids), isNotNull(products.taxCode)));
  return new Map(rows.map((r) => [r.id, r.taxCode!]));
}
