// Product create as Shopify's Add product page saves it: the product, its variants (price, compare-at, cost, SKU, barcode, weight, tracking, options) and the
// stock at each location, in the caller's one transaction. The product's events and smart collections are settled once, after the variants exist.
import { eq, and } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { variants } from "../db/schema.ts";
import { insertProduct, summary } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import type { productCreateInput } from "./input.ts";
import { applyStock, insertVariant } from "./variants.ts";

export async function createProductWithVariants(tx: Tx, orgId: string, input: ReturnType<typeof productCreateInput>) {
  const row = await insertProduct(tx, orgId, input.product);
  for (const { variant, quantities } of input.variants) {
    const made = await insertVariant(tx, orgId, row.id, variant);
    // Shopify stocks only what it tracks. A level written for an untracked variant would show quantities the shop does not manage.
    if (made.inventoryTracked) {
      for (const { locationId, availableQuantity } of quantities) {
        // The variant is new, so nothing is committed there: available and on hand are the same number.
        await applyStock(tx, orgId, made, { onHand: availableQuantity, reason: "correction", locationId });
      }
    }
  }
  await queueProduct(tx, "products/create", row);
  await syncProducts(tx, orgId, [row.id]);
  return { ...summary(row), variants: await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, row.id))).orderBy(variants.position).then((rs) => rs.map((r) => r.id)) };
}
