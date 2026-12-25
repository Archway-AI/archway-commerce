// The light half of the back-in-stock waitlist (db/0892): what a stock change (src/inventory/ledger.ts) and an erasure (src/customer/privacy.ts) call.
// It imports only the schema and lightweight shop setting helpers, so neither pulls the routes of waitlist.ts into a cycle.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { backInStockSubscriptions, outbox } from "../db/schema.ts";
import { gid } from "../format.ts";
import { backInStockDeliveryMode } from "../shop/settings.ts";

export const BACK_IN_STOCK_TOPIC = "back_in_stock/notify";
export const VARIANTS_IN_STOCK_TOPIC = "variants/in_stock";
/** Most rows one claim takes, and most claims one stock change makes: a restock that frees more than this leaves the rest waiting for the next stock change. */
export const NOTIFY_BATCH = 500;
export const MAX_NOTIFY_BATCHES = 20;

export type RestockChange = { variantId: string; locationId: string; delta: number };

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
/** The digest cm__redacted_emails keeps for an erased address (src/customer/privacy.ts emailHash). */
export const emailHash = (email: string) => createHash("sha256").update(normalizeEmail(email)).digest("hex");

/** The sellable quantity of each variant: on hand less committed and reserved, at the locations that fulfil online orders (db/0093's cm__variant_sellable, spelled for a set). */
export async function sellableByVariant(db: Queryable, orgId: string, variantIds: string[]): Promise<Map<string, number>> {
  if (!variantIds.length) return new Map();
  const { rows } = await db.execute<{ variant_id: string; sellable: string }>(sql`
    select i.variant_id, sum(i.on_hand::bigint - i.committed - i.reserved)::text as sellable
    from base.cm__inventory_levels i
    join base.cm__locations l on l.org_id = i.org_id and l.id = i.location_id and l.active and l.fulfills_online_orders
    where i.org_id = ${orgId} and i.variant_id = any(${sql.param(variantIds)}::uuid[])
    group by i.variant_id`);
  return new Map(rows.map((r) => [r.variant_id, Number(r.sellable)]));
}

/**
 * Called by a stock change in its own transaction, with the per-location sellable deltas (or plain variant IDs for legacy callers):
 * 1. Emits Shopify's `variants/in_stock` outbox event whenever a variant's aggregate online sellable quantity crosses from `<= 0` to `> 0`,
 *    regardless of whether anyone is on the built-in waitlist or `email.backInStockDelivery` is `"external"`.
 * 2. When `email.backInStockDelivery` is `"commerce"` (the default), marks waiting waitlist rows `notified` (oldest first, up to NOTIFY_BATCH
 *    at a time) and queues `back_in_stock/notify` outbox rows. When `"external"`, leaves waitlist rows untouched so an external app handles sends.
 */
export async function notifyBackInStock(tx: Tx, orgId: string, input: Iterable<string | RestockChange>): Promise<number> {
  const plainIds = new Set<string>();
  const deltaByPlace = new Map<string, RestockChange>();
  for (const item of input) {
    if (typeof item === "string") {
      plainIds.add(item);
      continue;
    }
    if (!item.delta) continue;
    const key = `${item.variantId}|${item.locationId}`;
    const prev = deltaByPlace.get(key);
    if (prev) prev.delta += item.delta;
    else deltaByPlace.set(key, { ...item });
  }

  const byVariant = new Map<string, RestockChange[]>();
  const locationSet = new Set<string>();
  for (const change of deltaByPlace.values()) {
    if (change.delta === 0) continue;
    let list = byVariant.get(change.variantId);
    if (!list) byVariant.set(change.variantId, list = []);
    list.push(change);
    locationSet.add(change.locationId);
  }
  // Only variants with at least one positive location delta can cross from <= 0 to > 0.
  const changedVariantIds = [...byVariant.entries()].filter(([, list]) => list.some((c) => c.delta > 0)).map(([id]) => id).sort();
  const positiveIds = new Set<string>();

  if (changedVariantIds.length) {
    const touchedLocations = [...locationSet].sort();
    const { rows } = await tx.execute<{
      variant_id: string;
      variant_legacy_id: string;
      product_legacy_id: string;
      sellable: string;
      online_loc_ids: string[] | null;
    }>(sql`
      with online_locs as (
        select id from base.cm__locations
        where org_id = ${orgId} and active and fulfills_online_orders
      ),
      stock as (
        select i.variant_id, sum(i.on_hand::bigint - i.committed - i.reserved) as sellable
        from base.cm__inventory_levels i
        join online_locs l on l.id = i.location_id
        where i.org_id = ${orgId} and i.variant_id = any(${sql.param(changedVariantIds)}::uuid[])
        group by i.variant_id
      )
      select
        v.id as variant_id,
        v.legacy_id::text as variant_legacy_id,
        p.legacy_id::text as product_legacy_id,
        coalesce(s.sellable, 0)::text as sellable,
        array(select id::text from online_locs where id = any(${sql.param(touchedLocations)}::uuid[])) as online_loc_ids
      from base.cm__variants v
      join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
      left join stock s on s.variant_id = v.id
      where v.org_id = ${orgId} and v.id = any(${sql.param(changedVariantIds)}::uuid[])
      order by v.id`);

    const onlineLocs = new Set(rows[0]?.online_loc_ids ?? []);
    const inStockEvents: { orgId: string; id: string; topic: string; payload: Record<string, unknown> }[] = [];
    for (const row of rows) {
      const after = Number(row.sellable);
      if (after > 0) positiveIds.add(row.variant_id);
      const onlineDelta = (byVariant.get(row.variant_id) ?? []).reduce((sum, c) => sum + (onlineLocs.has(c.locationId) ? c.delta : 0), 0);
      const before = after - onlineDelta;
      if (after > 0 && onlineDelta > 0 && before <= 0) {
        inStockEvents.push({
          orgId,
          id: randomUUIDv7(),
          topic: VARIANTS_IN_STOCK_TOPIC,
          payload: {
            id: Number(row.variant_legacy_id),
            product_id: Number(row.product_legacy_id),
            admin_graphql_api_id: gid("ProductVariant", row.variant_legacy_id),
            variant_id: row.variant_id,
            inventory_quantity: after,
            old_inventory_quantity: before,
          },
        });
      }
    }
    if (inStockEvents.length) await tx.insert(outbox).values(inStockEvents);
  }

  const remainingPlain = [...plainIds].filter((id) => !byVariant.has(id)).sort();
  if (remainingPlain.length) {
    const stock = await sellableByVariant(tx, orgId, remainingPlain);
    for (const id of remainingPlain) {
      if ((stock.get(id) ?? 0) > 0) positiveIds.add(id);
    }
  }

  const notifyIds = [...positiveIds].sort();
  if (!notifyIds.length) return 0;
  if (await backInStockDeliveryMode(tx, orgId) === "external") return 0;

  const s = backInStockSubscriptions;
  const waiting = await tx.selectDistinct({ variantId: s.variantId }).from(s).where(and(eq(s.orgId, orgId), inArray(s.variantId, notifyIds), eq(s.status, "waiting")));
  const candidates = waiting.map((w) => w.variantId).sort();
  if (!candidates.length) return 0;

  let queued = 0;
  for (const variantId of candidates) {
    for (let batch = 0; batch < MAX_NOTIFY_BATCHES; batch++) {
      const { rows } = await tx.execute<{ id: string }>(sql`
        with picked as (
          select id from base.cm__back_in_stock_subscriptions
          where org_id = ${orgId} and variant_id = ${variantId} and status = 'waiting'
          order by created_at, id limit ${NOTIFY_BATCH} for update skip locked
        )
        update base.cm__back_in_stock_subscriptions s set status = 'notified', notified_at = now(), updated_at = now()
        from picked where s.org_id = ${orgId} and s.id = picked.id returning s.id`);
      if (!rows.length) break;
      await tx.insert(outbox).values(rows.map((r) => ({ orgId, id: randomUUIDv7(), topic: BACK_IN_STOCK_TOPIC, payload: { subscription_id: r.id, variant_id: variantId } })));
      queued += rows.length;
      if (rows.length < NOTIFY_BATCH) break;
    }
  }
  return queued;
}

/** Erasure: every subscription held under one of these addresses goes, whatever its state. */
export async function eraseWaitlistEmails(tx: Tx, orgId: string, emails: string[]): Promise<number> {
  const normalized = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
  if (!normalized.length) return 0;
  const s = backInStockSubscriptions;
  const gone = await tx.delete(s).where(and(eq(s.orgId, orgId), inArray(s.emailNormalized, normalized))).returning({ id: s.id });
  return gone.length;
}

