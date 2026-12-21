// What Settings > Custom data reads: definitions as stored, plus what the screen needs beside each one (its Shopify gid, the access and capabilities in
// Shopify's names, how many values or entries use it). Pinned definitions come first, in pin order. Every field the table has stays in the answer.
import { and, asc, eq, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { gid } from "../format.ts";
import { OWNER_TYPES } from "./data.ts";
import type { MetafieldDefinition, MetaobjectDefinition } from "./data.ts";

export async function readMetafieldDefinitionViews(db: Queryable, orgId: string, filter: { ownerType?: string; id?: string } = {}) {
  const d = cm.metafieldDefinitions, m = cm.metafields;
  const where = and(eq(d.orgId, orgId), filter.ownerType ? eq(d.ownerType, filter.ownerType as (typeof OWNER_TYPES)[number]) : undefined, filter.id ? eq(d.id, filter.id) : undefined);
  const rows = await db.select().from(d).where(where).orderBy(sql`${d.pinnedPosition} asc nulls last`, asc(d.legacyId));
  const counts = await db.select({ ownerType: m.ownerType, namespace: m.namespace, key: m.key, n: sql<number>`count(*)::int` }).from(m)
    .where(and(eq(m.orgId, orgId), filter.ownerType ? eq(m.ownerType, filter.ownerType as (typeof OWNER_TYPES)[number]) : undefined)).groupBy(m.ownerType, m.namespace, m.key);
  const byKey = new Map(counts.map((c) => [`${c.ownerType}:${c.namespace}.${c.key}`, c.n]));
  return rows.map((r) => metafieldDefinitionView(r, byKey.get(`${r.ownerType}:${r.namespace}.${r.key}`) ?? 0));
}

export const metafieldDefinitionView = (r: MetafieldDefinition, metafieldsCount: number) => ({
  ...r,
  gid: gid("MetafieldDefinition", r.legacyId),
  metafieldsCount,
  access: { admin: "MERCHANT_READ_WRITE", storefront: r.storefrontAccess ? "PUBLIC_READ" : "NONE" },
  capabilities: {
    uniqueValues: { enabled: r.uniqueValues },
    ...(r.ownerType === "ORDER" ? { cartToOrderCopyable: { enabled: r.cartToOrderCopyable } } : {}),
  },
});

export async function readMetaobjectDefinitionViews(db: Queryable, orgId: string) {
  const d = cm.metaobjectDefinitions, o = cm.metaobjects;
  const rows: MetaobjectDefinition[] = await db.select().from(d).where(eq(d.orgId, orgId)).orderBy(asc(d.legacyId));
  const counts = await db.select({ id: o.definitionId, n: sql<number>`count(*)::int`, drafts: sql<number>`(count(*) filter (where ${o.status} = 'draft'))::int` }).from(o).where(eq(o.orgId, orgId)).groupBy(o.definitionId);
  const byId = new Map(counts.map((c) => [c.id, c.n]));
  const draftsById = new Map(counts.map((c) => [c.id, c.drafts]));
  return rows.map((r) => ({
    ...r,
    gid: gid("MetaobjectDefinition", r.legacyId),
    entriesCount: byId.get(r.id) ?? 0,
    draftEntriesCount: draftsById.get(r.id) ?? 0,
    access: { admin: "MERCHANT_READ_WRITE", storefront: r.storefrontAccess ? "PUBLIC_READ" : "NONE" },
    capabilities: { publishable: { enabled: r.publishable } },
  }));
}
