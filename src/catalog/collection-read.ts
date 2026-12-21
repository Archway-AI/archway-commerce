// GET /collections/:id, the collection edit page's read: the collection's own fields, whether it is manual or smart, its rule set and its products in order.
import { and, eq, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { collections } from "../db/schema.ts";
import { PRODUCT_STILL_URL } from "./media-view.ts";

/** The most products one read returns; `productsCount` is the real number. A manual collection of more is reordered through the search and the position moves. */
const MAX_PRODUCTS = 500;

export async function readCollection(db: Db, orgId: string, id: string) {
  const [c] = await db.select().from(collections).where(and(eq(collections.orgId, orgId), eq(collections.id, id)));
  if (!c) throw userError(404, ["id"], "Collection not found.", "NOT_FOUND");
  const [{ rows: products }, { rows: [count] }] = await Promise.all([
    db.execute<{ id: string; title: string; handle: string; status: string; imageUrl: string | null; position: number }>(sql`
      select p.id, p.title, p.handle, p.status, cp.position, ${PRODUCT_STILL_URL} as "imageUrl"
      from base.cm__collection_products cp join base.cm__products p on p.org_id = cp.org_id and p.id = cp.product_id
      where cp.org_id = ${orgId} and cp.collection_id = ${id} order by cp.position, p.id limit ${MAX_PRODUCTS}`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from base.cm__collection_products where org_id = ${orgId} and collection_id = ${id}`),
  ]);
  return {
    id: c.id, handle: c.handle, title: c.title, descriptionHtml: c.descriptionHtml, kind: c.ruleSet ? "smart" : "manual", sortOrder: c.sortOrder, ruleSet: c.ruleSet,
    image: c.imageUrl ? { url: c.imageUrl, altText: c.imageAlt, width: c.imageWidth, height: c.imageHeight } : null,
    seo: { title: c.seoTitle, description: c.seoDescription }, publishedAt: c.publishedAt?.toISOString() ?? null,
    products, productsCount: count.n, version: c.version,
  };
}
