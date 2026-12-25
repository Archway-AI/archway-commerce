// The JSON the order and fulfilment writes answer with, and the read side of fulfilments: what the admin API shows.
import { fulfillmentOrdersOf as fulfillmentOrdersFor } from "../fulfillment/orders.ts";
import { and, asc, eq, inArray } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Queryable } from "../db/client.ts";
import { fulfillmentLines, fulfillmentOrders, fulfillments, orderEdits, orderLines } from "../db/schema.ts";
import type { OrderRow } from "./common.ts";
import { iso } from "./common.ts";
import { defaultLocationId, lineStates } from "./state.ts";

type FulfillmentRow = typeof fulfillments.$inferSelect;

/** What a write says about the order it changed: enough to see where it stands, the full order is the order read. */
export const orderBrief = (o: OrderRow) => ({
  id: o.id, number: o.number, status: o.status, financialStatus: o.financialStatus, fulfillmentStatus: o.fulfillmentStatus, tags: o.tags, note: o.note,
  cancelledAt: iso(o.cancelledAt), cancelReason: o.cancelReason, version: o.version,
});

export function fulfillmentView(f: FulfillmentRow, lines?: { orderLineId: string; quantity: number }[]) {
  return {
    id: f.id, legacyId: f.legacyId?.toString() ?? null, orderId: f.orderId, fulfillmentOrderId: f.fulfillmentOrderId, locationId: f.locationId, status: f.status, shipmentStatus: f.shipmentStatus,
    provider: f.provider, providerRef: f.providerRef, notifyCustomer: f.notifyCustomer,
    // The admin shows the URL as a link: one imported before the import checked its scheme (P2-20) is left out.
    tracking: { company: f.trackingCompany, number: f.trackingNumber, url: f.trackingUrl && /^https?:$/.test(URL.parse(f.trackingUrl)?.protocol ?? "") ? f.trackingUrl : null },
    created: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString(), cancelledAt: iso(f.cancelledAt), version: f.version,
    ...(lines ? { lines: lines.map((l) => ({ orderLineId: l.orderLineId, quantity: l.quantity })) } : {}),
  };
}

/** An order's fulfilments with their lines, oldest first. */
export async function fulfillmentsOf(db: Queryable, orgId: string, orderId: string) {
  const rows = await db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, orderId))).orderBy(asc(fulfillments.createdAt), asc(fulfillments.id));
  const lines = rows.length ? await db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, orderId), inArray(fulfillmentLines.fulfillmentId, rows.map((r) => r.id)))) : [];
  return rows.map((f) => fulfillmentView(f, lines.filter((l) => l.fulfillmentId === f.id)));
}

/** The order's fulfilment orders (Shopify's FulfillmentOrder): where each ships from, what is left to ship, holds, and the status that follows (src/fulfillment/orders.ts). */
export const fulfillmentOrdersOf = (db: Queryable, _orgId: string, order: OrderRow) => fulfillmentOrdersFor(db, order);

/** An order edit as the API shows it. `balanceMinor` is what it left to settle when it was committed (positive: owed; negative: refundable); null for an edit made before db/0287. */
export const editView = (e: typeof orderEdits.$inferSelect) => ({
  id: e.id, by: e.actor, note: e.note, changes: e.changes.map(({ grossMinor: _, taxChangeMinor: __, ...c }) => c),
  shippingChanges: e.shippingChanges ?? [],
  priceDifferenceMinor: e.priceDifferenceMinor.toString(), shippingDifferenceMinor: e.shippingDifferenceMinor.toString(), taxDifferenceMinor: e.taxDifferenceMinor.toString(), created: e.createdAt.toISOString(),
  notifyCustomer: e.notifyCustomer, balanceMinor: e.balanceMinor === null ? null : e.balanceMinor.toString(), paymentUrl: e.paymentUrl,
  paidMinor: (e.allocatedPaidMinor ?? e.paidMinor).toString(), paidAt: e.paidAt ? e.paidAt.toISOString() : null, paidBy: e.paidBy,
});

export async function editsOf(db: Queryable, orgId: string, orderId: string) {
  const rows = await db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId))).orderBy(asc(orderEdits.createdAt), asc(orderEdits.id));
  return rows.map(editView);
}

export async function lineCount(db: Queryable, orgId: string, orderId: string) {
  const rows = await db.select({ id: orderLines.id }).from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId)));
  return rows.length;
}

export const notFound = () => new WriteError(404, "not found");
