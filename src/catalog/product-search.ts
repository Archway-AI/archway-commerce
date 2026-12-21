// GET /catalog/product-search?q&limit: the product picker of the collection page. A plain text match (case-insensitive, wildcards are just text) on title, handle
// and vendor, drafts and archived products included, in title order.
import { sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { PRODUCT_STILL_URL } from "./media-view.ts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export async function searchProducts(db: Db, orgId: string, query: { q?: string; limit?: string }) {
  const limit = query.limit === undefined ? DEFAULT_LIMIT : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new WriteError(400, "limit must be a whole number of at least 1");
  const q = query.q?.trim() ? `%${query.q.trim().replace(/[\\%_]/g, "\\$&")}%` : undefined;
  const { rows } = await db.execute<{ id: string; title: string; handle: string; status: string; imageUrl: string | null; vendor: string; productType: string }>(sql`
    select p.id, p.title, p.handle, p.status, p.vendor, p.product_type as "productType",
      ${PRODUCT_STILL_URL} as "imageUrl"
    from base.cm__products p where p.org_id = ${orgId}
      ${q ? sql`and (p.title ilike ${q} or p.handle ilike ${q} or p.vendor ilike ${q})` : sql``}
    order by lower(p.title), p.id limit ${Math.min(limit, MAX_LIMIT)}`);
  return { products: rows };
}
