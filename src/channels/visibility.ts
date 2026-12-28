// Channel publication visibility as SQL. With no cm__channels row, or no publication row that says otherwise, a product or collection is published on every
// channel (zero regression: nothing needs a backfill). It is off a channel when
//   * a publication row says published = false, or
//   * the channel has auto_publish = false and the product has no published = true row.
// A disabled channel (enabled = false) additionally lists nothing when `honorEnabled` is set (the feeds); the Online Store stays up either way,
// so a mistaken toggle cannot take the storefront down.
import { sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";

export type ProductKey = { orgId: AnyColumn; id: AnyColumn };

/** True when the resource is NOT published on the channel with this handle. */
export const excludedFromChannel = (handle: string, p: ProductKey, honorEnabled = false, type: "product" | "collection" = "product"): SQL => {
  // Inlined, not bound: callers splice this into prepared statements that number their own $n parameters.
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(handle)) throw new Error(`Invalid channel handle: ${handle}`);
  const resource = type === "product" ? sql`'product'` : sql`'collection'`;
  const literal = sql.raw(`'${handle}'`);
  return sql`exists (
  select 1 from base.cm__channels ch where ch.org_id = ${p.orgId} and ch.handle = ${literal} and (
    ${honorEnabled ? sql`not ch.enabled or` : sql``}
    exists (select 1 from base.cm__channel_publications cp where cp.org_id = ch.org_id and cp.channel_id = ch.id
      and cp.resource_type = ${resource} and cp.resource_id = ${p.id} and not cp.published)
    or (not ch.auto_publish and not exists (select 1 from base.cm__channel_publications cp where cp.org_id = ch.org_id and cp.channel_id = ch.id
      and cp.resource_type = ${resource} and cp.resource_id = ${p.id} and cp.published))))`;
};

export const visibleOnlineProduct = (t: { status: AnyColumn; publishedAt: AnyColumn; orgId?: AnyColumn; id?: AnyColumn }, direct = false) =>
  sql`${direct ? sql`${t.status} in ('active', 'unlisted')` : sql`${t.status} = 'active'`} and (${t.publishedAt} is null or ${t.publishedAt} <= now())${
    t.orgId && t.id ? sql` and not ${excludedFromChannel("online_store", { orgId: t.orgId, id: t.id })}` : sql``}`;
