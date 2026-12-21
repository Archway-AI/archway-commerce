// The Shopify-shaped webhook rows a catalog write queues in its own transaction. src/webhooks/outbox.ts sends them.
// The storefront's route reads `handle` and `admin_graphql_api_id` (or `id`) to pick the cache tags to invalidate,
// so a rename queues the old handle too: pages cached under it go stale otherwise.
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { outbox, products } from "../db/schema.ts";
import { gid } from "../format.ts";
import type { StorefrontTopic } from "../webhooks/outbox.ts";

type Resource = { legacyId: bigint; handle: string; title: string };
export type Product = typeof products.$inferSelect;

export async function queueEvent(
  tx: Tx, orgId: string, topic: StorefrontTopic, type: "Product" | "Collection" | "Page", row: Resource, previousHandle?: string,
) {
  const handles = previousHandle !== undefined && previousHandle !== row.handle ? [previousHandle, row.handle] : [row.handle];
  await tx.insert(outbox).values(handles.map((handle) => ({
    orgId, id: randomUUIDv7(), topic,
    payload: { id: Number(row.legacyId), handle, title: row.title, admin_graphql_api_id: gid(type, row.legacyId) },
  })));
}

/** A product event. A combined-listing child also queues its parent, whose page lists the child's variants. */
export async function queueProduct(tx: Tx, topic: StorefrontTopic, product: Product, previousHandle?: string) {
  await queueEvent(tx, product.orgId, topic, "Product", product, previousHandle);
  if (!product.combinedListingParentId) return;
  const [parent] = await tx.select().from(products)
    .where(and(eq(products.orgId, product.orgId), eq(products.id, product.combinedListingParentId)));
  if (parent) await queueEvent(tx, product.orgId, "products/update", "Product", parent);
}
