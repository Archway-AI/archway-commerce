// A bundle's parts, for the code that moves stock: which component variants (and how many of each) one unit of a bundle variant is made of.
import { sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import type { OrderLineComponent } from "../db/schema.ts";

export type BundlePart = OrderLineComponent;

const partsOf = prepared<[orgId: string, bundleVariantIds: string[]], BundlePart & { bundle: string }>("bundle_parts", sql`
  select c.bundle_variant_id as bundle, c.component_variant_id as "variantId", c.quantity, v.inventory_tracked as tracked,
    v.product_id as "productId", p.title as "productTitle", v.title as "variantTitle", v.sku
  from base.cm__bundle_components c
  join base.cm__variants v on v.org_id = c.org_id and v.id = c.component_variant_id
  join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
  where c.org_id = $1 and c.bundle_variant_id = any($2::uuid[])
  order by c.bundle_variant_id asc, c.position asc`);

/** For each of `variantIds` that is a bundle, its parts. A variant that is not a bundle is not in the map. */
export async function bundleParts(tx: Queryable, orgId: string, variantIds: string[]): Promise<Map<string, BundlePart[]>> {
  const out = new Map<string, BundlePart[]>();
  const ids = [...new Set(variantIds)];
  if (!ids.length) return out;
  const rows = await partsOf(tx, orgId, ids);
  for (const { bundle, ...part } of rows) out.set(bundle, [...(out.get(bundle) ?? []), part]);
  return out;
}
