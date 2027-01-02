// A product's optional provider tax code (db/0883): Stripe Tax `txcd_*`, an Avalara code like `P0000000`, or an Anrok product ID.
// A taxable line with no code carries no `taxCode` key at all, so its request, digest and idempotency key stay unchanged.
// A non-taxable variant (`cm__variants.taxable = false`) always resolves to Stripe Tax's nontaxable code (`txcd_00000000`),
// overriding any product tax code or Stripe account preset default.
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { products, variants } from "../db/schema.ts";

export const TAX_CODE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const NON_TAXABLE_STRIPE_TAX_CODE = "txcd_00000000";
export const NON_TAXABLE_AVALARA_TAX_CODE = "NT";

export function effectiveStripeTaxCode(line: { taxable?: boolean; taxCode?: string | null }): string | undefined {
  if (line.taxable === false) return NON_TAXABLE_STRIPE_TAX_CODE;
  return line.taxCode || undefined;
}

export const isNonTaxableLine = (line: { taxable?: boolean; taxCode?: string | null }): boolean =>
  line.taxable === false || line.taxCode === NON_TAXABLE_STRIPE_TAX_CODE;

/** `{ taxCode }` when the code is set, `{}` when it is not. */
export const taxCodeOf = (code: string | null | undefined): { taxCode?: string } => (code ? { taxCode: code } : {});

/** Carries `taxable: false` and the effective tax code onto a `TaxLine` without adding keys for taxable lines with no code. */
export function taxLineFields(line: { taxable?: boolean; taxCode?: string | null }): { taxable?: false; taxCode?: string } {
  const code = effectiveStripeTaxCode(line);
  return { ...(line.taxable === false ? { taxable: false as const } : {}), ...taxCodeOf(code) };
}

/** The tax codes of the given products that have one. */
export async function productTaxCodes(db: Queryable, orgId: string, productIds: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
  const ids = [...new Set(productIds.filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const rows = await db.select({ id: products.id, taxCode: products.taxCode }).from(products)
    .where(and(eq(products.orgId, orgId), inArray(products.id, ids), isNotNull(products.taxCode)));
  return new Map(rows.map((r) => [r.id, r.taxCode!]));
}

/** Variant ids from the given list whose `taxable` flag is `false`. */
export async function nonTaxableVariantIds(db: Queryable, orgId: string, variantIds: readonly (string | null | undefined)[]): Promise<Set<string>> {
  const ids = [...new Set(variantIds.filter((id): id is string => !!id))];
  if (!ids.length) return new Set();
  const rows = await db.select({ id: variants.id }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, ids), eq(variants.taxable, false)));
  return new Set(rows.map((r) => r.id));
}
