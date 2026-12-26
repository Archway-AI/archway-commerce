import { and, asc, eq, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import {
  backInStockSubscriptions, bundleComponents, cartLines, checkoutLinks, digitalAssets, draftOrders,
  fulfillments, inventoryAdjustments, inventoryLevels, inventoryReservations, marketPrices, metafields,
  orderEditSessions, orderLines, postPurchaseOffers, scheduledPrices, sellingPlanGroupVariants,
  subscriptionContracts, subscriptionDrafts, translations, variants,
} from "../db/schema.ts";
import { object, readers, uuid, WriteError } from "./input.ts";

export type Member = { id: string; version: number; position: number };

export function variantMembers(db: Queryable, orgId: string, productId: string) {
  return db.select({
    id: variants.id, mediaId: variants.mediaId, version: variants.version, position: variants.position, legacyId: variants.legacyId, title: variants.title,
  }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)))
    .orderBy(asc(variants.position), asc(variants.id));
}

export function memberVersions(rows: Member[]) {
  return rows.map(({ id, version }) => ({ id, version }));
}

export function assertVariantVersions(rows: Member[], snapshot: unknown) {
  const { list, fields, int32 } = readers;
  const expected = list((item, field) => fields(object(item, field), { id: uuid, version: int32 }))(snapshot, "variantVersions");
  if (expected.length !== rows.length || rows.some((row, i) => row.id !== expected[i].id || row.version !== expected[i].version)) {
    throw new WriteError(409, "Product variants have changed. Read the product again before editing.");
  }
}

// Restrictive foreign keys also protect transfer, purchase and return lines. Check
// cascading and non-FK references explicitly so a variant never takes other records with it.
export async function removeUnreferenced(tx: Tx, orgId: string, productId: string, ids: string[]) {
  if (!ids.length) return;
  const targets = sql`any(${sql.param(ids)}::uuid[])`;
  const attached = [
    inventoryLevels, inventoryAdjustments, inventoryReservations, orderLines, cartLines, backInStockSubscriptions,
    digitalAssets, marketPrices, scheduledPrices, sellingPlanGroupVariants, postPurchaseOffers,
  ].map((table) => sql`exists(select 1 from ${table} where ${table.orgId} = ${orgId} and ${table.variantId} = ${targets})`);
  // A subscription created in Admin may never have had an order or stock movement.
  for (const table of [subscriptionContracts, subscriptionDrafts, draftOrders, orderEditSessions]) {
    attached.push(sql`exists(select 1 from ${table} where ${table.orgId} = ${orgId}
      and jsonb_path_query_array(${table.lines}, '$[*].variantId') ?| ${sql.param(ids)}::text[])`);
  }
  attached.push(
    sql`exists(select 1 from ${checkoutLinks} where ${checkoutLinks.orgId} = ${orgId}
      and jsonb_path_query_array(${checkoutLinks.lines}, '$[*].variantLegacyId') ?| array(
        select ${variants.legacyId}::text from ${variants} where ${variants.orgId} = ${orgId} and ${variants.id} = ${targets}))`,
    sql`exists(select 1 from ${orderLines} where ${orderLines.orgId} = ${orgId}
      and jsonb_path_query_array(${orderLines.components}, '$[*].variantId') ?| ${sql.param(ids)}::text[])`,
    sql`exists(select 1 from ${fulfillments} where ${fulfillments.orgId} = ${orgId}
      and ${fulfillments.stockVariantIds} && ${sql.param(ids)}::uuid[])`,
    sql`exists(select 1 from ${bundleComponents} where ${bundleComponents.orgId} = ${orgId}
      and (${bundleComponents.bundleVariantId} = ${targets} or ${bundleComponents.componentVariantId} = ${targets}))`,
    sql`exists(select 1 from ${translations} where ${translations.orgId} = ${orgId}
      and ${translations.resourceType} = 'product_variant' and ${translations.resourceId} = ${targets})`,
    sql`exists(select 1 from ${metafields} where ${metafields.orgId} = ${orgId}
      and ${metafields.ownerType} = 'PRODUCTVARIANT' and ${metafields.ownerId} = ${targets})`,
  );
  const result = await tx.execute<{ attached: boolean }>(sql`select (${sql.join(attached, sql` or `)}) as attached`);
  if (result.rows[0].attached) throw new WriteError(409, "Cannot remove variants with stock, history or other references");
  await tx.delete(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId), sql`${variants.id} = ${targets}`));
}
