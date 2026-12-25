// A placed order's shipments (db/0893 cm__order_shipping_lines). An order that ships in one shipment has one row, with the order's shipping; a
// split order (src/fulfillment/multi-profile.ts) has one per shipment, each with its picked rate. The order's shipping and its tax are shared
// among the rows in proportion to each shipment's picked rate, so the rows always add up to orders.shipping_minor and orders.shipping_tax_minor.
import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import { ONE_GROUP } from "../cart/delivery-groups.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { orderShippingLines } from "../db/schema.ts";
import type { ShippingOffer } from "../db/schema.ts";
import { shippingKindOf } from "../fulfillment/local-delivery.ts";
import { GENERAL_GROUP, PROFILES_ZONE_ID } from "../fulfillment/multi-profile.ts";
import { allocateByWeight } from "../money/allocate.ts";
import { positiveMinor } from "../money/money.ts";

export type ShippingLineInput = {
  groupKey: string; title: string; rateId: string | null; kind: "shipping" | "local_delivery" | "pickup"; priceMinor: bigint; taxMinor: bigint; profileId: string | null;
};
export type ShippingLineRow = typeof orderShippingLines.$inferSelect;

/**
 * The rows an order takes. `option` is the rate the order was charged, `title` the order's shipping title (none: the order has no shipping, and
 * no row), `shippingMinor` and `shippingTaxMinor` what the order stores. The shipments of the offer are rows only when the combined rate was charged.
 */
export function shippingLinesOf(offer: ShippingOffer | null, option: { id: string; kind: string } | null, title: string | null, shippingMinor: bigint, shippingTaxMinor: bigint | null): ShippingLineInput[] {
  if (!title) return [];
  const tax = positiveMinor(shippingTaxMinor ?? 0n);
  const shipments = offer?.shipments ?? [];
  if (shipments.length < 2 || !option?.id.startsWith(`${PROFILES_ZONE_ID}:`)) {
    return [{ groupKey: ONE_GROUP, title, rateId: option?.id ?? null, kind: option ? shippingKindOf(option) : "shipping", priceMinor: shippingMinor, taxMinor: tax, profileId: null }];
  }
  const picks = shipments.map((m) => m.options.find((o) => o.id === m.selectedRateId) ?? m.options[0]);
  const listed = picks.map((o) => BigInt(o.amountMinor));
  const weights = listed.some((w) => w > 0n) ? listed : listed.map(() => 1n);
  const prices = allocateByWeight(shippingMinor, weights);
  const taxes = allocateByWeight(tax, weights);
  return shipments.map((m, i) => ({
    groupKey: m.groupKey, title: picks[i].title, rateId: picks[i].id, kind: shippingKindOf(picks[i]), priceMinor: prices[i], taxMinor: taxes[i], profileId: m.profileId ?? null,
  }));
}

/** Writes an order's shipments once: a row already there for the group stays as it is. */
export async function insertShippingLines(tx: Tx, orgId: string, orderId: string, currency: string, lines: ShippingLineInput[], now: Date): Promise<void> {
  if (!lines.length) return;
  await tx.insert(orderShippingLines).values(lines.map((l) => ({ orgId, id: randomUUIDv7(), orderId, currency, createdAt: now, ...l })))
    .onConflictDoNothing({ target: [orderShippingLines.orgId, orderShippingLines.orderId, orderShippingLines.groupKey] });
}

/** An order's shipments in the order the offer listed them: the general profile's first. */
export async function shippingLinesOfOrder(db: Queryable, orgId: string, orderId: string): Promise<ShippingLineRow[]> {
  return db.select().from(orderShippingLines).where(and(eq(orderShippingLines.orgId, orgId), eq(orderShippingLines.orderId, orderId))).orderBy(sql`${orderShippingLines.groupKey} <> ${GENERAL_GROUP}`, asc(orderShippingLines.groupKey));
}

/** A shipment as the admin API shows it. */
export const shippingLineView = (l: ShippingLineRow) => ({
  id: l.id, groupKey: l.groupKey, title: l.title, rateId: l.rateId, kind: l.kind, priceMinor: l.priceMinor.toString(), taxMinor: l.taxMinor.toString(),
  currency: l.currency, locationId: l.locationId, profileId: l.profileId,
});
