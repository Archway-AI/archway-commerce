// What is left to ship on an order, and the order's fulfilment status worked out from its fulfilments. Every writer of orders or fulfilments
// takes the order row's lock first (lockOrder), so these reads and the writes after them see one consistent order.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { checkouts, fulfillmentLines, fulfillmentOrders, fulfillments, locations, orderEdits, orderLines, orders as orders_, refundLines, refundPlans, refunds, returnDispositions, returnLines } from "../db/schema.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { archiveWhenDone } from "./archive.ts";
import { AUTO_FULFIL, autoFulfilPrefix, editFlag, withSegment } from "./attention.ts";
import { queueEvent, orderPayload } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { move, perVariant, takeFromOrder } from "./stock.ts";

export type OrderLineRow = typeof orderLines.$inferSelect;
/** A fulfilment that still counts: shipped or on its way. A cancelled or failed one gave its units back. */
export const ACTIVE_FULFILLMENT = ["pending", "open", "success"] as const;

export type LineState = {
  line: OrderLineRow;
  ordered: number;
  fulfilled: number;
  cancelledByRefund: number;
  confirmedCancelled: number;
  returnedByRefund: number;
  noRestockRefunded: number;
  refunded: number;
  currentQuantity: number;
  returnable: number;
  remaining: number;
  nonFulfillableQuantity: number;
  refundableQuantity: number;
};

/** The quantity an order line stands for now: what an edit left it at, else what was placed. */
export const orderedQuantity = (l: Pick<OrderLineRow, "quantity" | "editedQuantity">) => l.editedQuantity ?? l.quantity;

/** 0727's test for a line whose paid tax is not on the line (its first two steps; db/0727 runs the same SQL): a writer that predates the column
 *  (the old revision, still serving after 0727 ran) leaves the state NULL on such a line. The sweep marks it pending (src/tax/historical-line-tax.ts).
 *  A checkout's line qualifies when the order was charged tax and the checkout kept no breakdown: no calculation, or (TAXREV5 P1 2, the checkout
 *  writer before m1/v1 that saved only the calculation's id) no placed line of the order carries tax. The calculation's line items are not
 *  stored, only its id, so such a line is pending: refused like every pending line until the sweep reads it or a person clears it. This
 *  revision's checkout writes each line's tax, so an order it places never qualifies. Only the merchandise's tax counts: the order's tax less its
 *  stored shipping tax (TAXREV6 P2 2: when shipping carries all of it, each line's 0 is its tax). */
export const unsetLineTaxOwed = sql`(${orderLines.taxRecoveryState} is null and ${orderLines.taxMinor} = 0 and ${orderLines.editedTaxMinor} is null
  and ${orderLines.taxReference} is null and (
    exists (select 1 from ${orders_} where ${orders_.orgId} = ${orderLines.orgId} and ${orders_.id} = ${orderLines.orderId}
      and ${orders_.taxMinor} - coalesce(${orders_.shippingTaxMinor}, 0) > 0
      and ${orderLines.addedByEditId} is null and (${orders_.draftOrderId} is not null or exists (select 1 from ${checkouts}
        where ${checkouts.orgId} = ${orders_.orgId} and ${checkouts.id} = ${orders_.checkoutId} and (${checkouts.taxCalculationId} is null
          or not exists (select 1 from base.cm__order_lines placed where placed.org_id = ${orderLines.orgId} and placed.order_id = ${orderLines.orderId}
            and placed.added_by_edit_id is null and placed.tax_minor <> 0)))))
    or exists (select 1 from ${orderEdits} where ${orderEdits.orgId} = ${orderLines.orgId} and ${orderEdits.id} = ${orderLines.addedByEditId}
      and ${orderEdits.orderId} = ${orderLines.orderId} and (${orderEdits.taxDifferenceMinor} <> 0 or ${orderEdits.taxCalculationId} is not null))))`;
/** An order line as the money paths read it: until the sweep marks it, a line 0727 would mark pending reads as pending. */
export const orderLineColumns = {
  ...getTableColumns(orderLines),
  taxRecoveryState: sql<OrderLineRow["taxRecoveryState"]>`coalesce(${orderLines.taxRecoveryState}, case when ${unsetLineTaxOwed} then 'pending' end)`,
};

export async function lineStates(db: Queryable, orgId: string, orderId: string): Promise<LineState[]> {
  return (await lineStatesWithReturns(db, orgId, orderId)).states;
}

async function lineInspectionsByOrderIds(db: Queryable, orgId: string, orderIds: readonly string[]) {
  if (!orderIds.length) return [];
  const nonRestocked = sql`sum(${returnDispositions.quantity}) filter (where ${returnDispositions.dispositionType} <> 'RESTOCKED')`;
  const resolved = sql`sum(${returnDispositions.quantity}) filter (where ${returnDispositions.resolvesDispositionId} is not null)`;
  return db.select({
    id: returnLines.id, orderId: returnLines.orderId, returnId: returnLines.returnId, orderLineId: returnLines.orderLineId,
    fulfillmentId: returnLines.fulfillmentId, received: returnLines.receivedQuantity, expected: returnLines.quantity,
    quantity: sql<number>`(${returnLines.restockedQuantity} + coalesce(${nonRestocked}, 0) - coalesce(${resolved}, 0))::int`,
  }).from(returnLines).leftJoin(returnDispositions, and(
    eq(returnDispositions.orgId, returnLines.orgId), eq(returnDispositions.returnLineItemId, returnLines.id),
  )).where(and(eq(returnLines.orgId, orgId), inArray(returnLines.orderId, [...orderIds])))
    .groupBy(returnLines.orgId, returnLines.id);
}

// A pending inspection occupies its unit immediately. A final decision replaces
// that pending quantity, including when warehouse staff add it to stock. The
// stock counter includes all restocks, even ones predating the disposition log.
export async function lineInspections(db: Queryable, orgId: string, orderId: string) {
  return (await lineInspectionsByOrderIds(db, orgId, [orderId])).map(({ orderId: _orderId, ...row }) => row);
}

export async function lineStatesByOrderIds(db: Queryable, orgId: string, orderIds: readonly string[]) {
  const uniqueIds = [...new Set(orderIds)];
  const out = new Map<string, { states: LineState[]; disposed: Awaited<ReturnType<typeof lineInspections>> }>();
  if (!uniqueIds.length) return out;
  const lines = await db.select(orderLineColumns).from(orderLines)
    .where(and(eq(orderLines.orgId, orgId), inArray(orderLines.orderId, uniqueIds)))
    .orderBy(asc(orderLines.shopifyLinePosition), asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id));
  if (!lines.length) return out;
  const done = await db.select({ orderLineId: fulfillmentLines.orderLineId, quantity: sql<number>`sum(${fulfillmentLines.quantity})::int` })
    .from(fulfillmentLines)
    .innerJoin(fulfillments, and(eq(fulfillments.orgId, fulfillmentLines.orgId), eq(fulfillments.id, fulfillmentLines.fulfillmentId)))
    .where(and(eq(fulfillmentLines.orgId, orgId), inArray(fulfillmentLines.orderId, uniqueIds), inArray(fulfillments.status, [...ACTIVE_FULFILLMENT])))
    .groupBy(fulfillmentLines.orderLineId);
  const orderIdList = sql.join(uniqueIds.map((id) => sql`${id}`), sql`, `);
  // A bank reversal releases money, but stock that was already moved stays moved.
  // A split refund whose first Stripe leg failed after a gift/store-credit share or later Stripe leg paid keeps its refunded units (failedSplitRefundLines).
  const claimsResult = await db.execute<{
    order_line_id: string;
    cancelled: number;
    confirmed_cancelled: number;
    returned: number;
    no_restock: number;
    refunded: number;
  }>(sql`
    select
      order_line_id,
      coalesce(sum(cancelled), 0)::int as cancelled,
      coalesce(sum(confirmed_cancelled), 0)::int as confirmed_cancelled,
      coalesce(sum(returned), 0)::int as returned,
      coalesce(sum(no_restock), 0)::int as no_restock,
      coalesce(sum(refunded), 0)::int as refunded
    from (
      select
        rl.order_line_id::text as order_line_id,
        coalesce(sum(rl.quantity) filter (where rl.restock_type = 'CANCEL'), 0)::int as cancelled,
        coalesce(sum(rl.quantity) filter (where rl.restock_type = 'CANCEL' and r.status <> 'pending'), 0)::int as confirmed_cancelled,
        coalesce(sum(rl.quantity) filter (where rl.restock_type = 'RETURN'), 0)::int as returned,
        coalesce(sum(rl.quantity) filter (where rl.restock_type = 'NO_RESTOCK' and r.status <> 'failed'), 0)::int as no_restock,
        coalesce(sum(rl.quantity) filter (where r.status <> 'failed'), 0)::int as refunded
      from ${refundLines} rl
      inner join ${refunds} r
        on r.org_id = rl.org_id and r.id = rl.refund_id
      where rl.org_id = ${orgId}
        and rl.order_id in (${orderIdList})
        and rl.restock_type in ('CANCEL', 'RETURN', 'NO_RESTOCK')
        and (
          r.status <> 'failed'
          or (
            rl.restock_type <> 'NO_RESTOCK'
            and exists (
              select 1 from ${refundPlans} rp
              where rp.org_id = rl.org_id
                and rp.request_id = rl.refund_id
                and rp.restocked
            )
          )
        )
      group by rl.order_line_id

      union all

      select
        item ->> 'lineItemId' as order_line_id,
        0::int as cancelled,
        0::int as confirmed_cancelled,
        0::int as returned,
        coalesce(sum((item ->> 'quantity')::int) filter (where item ->> 'restockType' = 'NO_RESTOCK'), 0)::int as no_restock,
        coalesce(sum((item ->> 'quantity')::int), 0)::int as refunded
      from ${refundPlans} p
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(p.result -> 'refundLineItems') = 'array' then p.result -> 'refundLineItems' else '[]'::jsonb end
      ) item
      where p.org_id = ${orgId}
        and p.order_id in (${orderIdList})
        and p.stripe_minor > 0
        and p.result ? 'refundLineItems'
        and not exists (
          select 1 from ${refunds} f
          where f.org_id = p.org_id
            and f.id = p.request_id
            and f.status <> 'failed'
        )
        and (
          p.committed_minor > 0
          or exists (
            select 1
            from ${refunds} f
            where f.org_id = p.org_id
              and f.order_id = p.order_id
              and f.status <> 'failed'
              and f.gift_transaction_id is null
              and f.amount_minor > 0
              and f.id::text in (
                select a ->> 'refundId'
                from jsonb_array_elements(
                  case when jsonb_typeof(p.result -> 'allocation') = 'array' then p.result -> 'allocation' else '[]'::jsonb end
                ) a
                where a ->> 'tender' = 'stripe' and a ? 'refundId'
              )
          )
        )
      group by item ->> 'lineItemId'
    ) combined
    group by order_line_id
  `);
  const disposedRows = await lineInspectionsByOrderIds(db, orgId, uniqueIds);
  const byLine = new Map(done.map((d) => [d.orderLineId, d.quantity]));
  const claimsByLine = new Map(claimsResult.rows.map((c) => [c.order_line_id, c]));
  const disposedByLine = new Map<string, number>();
  const disposedByOrder = new Map<string, Awaited<ReturnType<typeof lineInspections>>>();
  for (const { orderId, ...row } of disposedRows) {
    disposedByLine.set(row.orderLineId, (disposedByLine.get(row.orderLineId) ?? 0) + row.quantity);
    let list = disposedByOrder.get(orderId);
    if (!list) disposedByOrder.set(orderId, (list = []));
    list.push(row);
  }
  for (const line of lines) {
    const ordered = orderedQuantity(line);
    const fulfilled = byLine.get(line.id) ?? 0;
    const claim = claimsByLine.get(line.id);
    const cancelledByRefund = Number(claim?.cancelled ?? 0);
    const confirmedCancelled = Number(claim?.confirmed_cancelled ?? 0);
    const returnedByRefund = Number(claim?.returned ?? 0);
    const noRestockRefunded = Number(claim?.no_restock ?? 0);
    const refunded = Number(claim?.refunded ?? 0);
    const currentQuantity = Math.max(0, ordered - refunded);
    const returnable = Math.max(0, fulfilled - returnedByRefund - (disposedByLine.get(line.id) ?? 0));
    const remaining = Math.max(0, ordered - fulfilled - cancelledByRefund);
    const nonFulfillableQuantity = Math.min(Math.max(0, ordered - fulfilled), cancelledByRefund);
    const refundableQuantity = Math.max(0, ordered - refunded);
    const orderId = line.orderId ?? (uniqueIds.length === 1 ? uniqueIds[0] : line.orderId);
    let entry = out.get(orderId);
    if (!entry) out.set(orderId, (entry = { states: [], disposed: disposedByOrder.get(orderId) ?? [] }));
    entry.states.push({
      line, ordered, fulfilled, cancelledByRefund, confirmedCancelled,
      returnedByRefund, noRestockRefunded, refunded, currentQuantity,
      returnable, remaining, nonFulfillableQuantity, refundableQuantity,
    });
  }
  return out;
}

export async function lineStatesWithReturns(db: Queryable, orgId: string, orderId: string) {
  return (await lineStatesByOrderIds(db, orgId, [orderId])).get(orderId) ?? { states: [], disposed: [] };
}

export async function defaultLocationId(db: Queryable, orgId: string): Promise<string> {
  const [location] = await db.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true))).orderBy(sql`${locations.isDefault} desc`, asc(locations.id)).limit(1);
  if (!location) throw new Error("the shop has no location to ship from");
  return location.id;
}

/** The order's fulfilment order at a location, made on first need. The caller holds the order's lock. */
export async function ensureFulfillmentOrder(tx: Tx, orgId: string, orderId: string, locationId: string, returnId: string | null = null) {
  const [existing] = await tx.select().from(fulfillmentOrders).where(and(
    eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.orderId, orderId), eq(fulfillmentOrders.locationId, locationId),
    returnId === null ? isNull(fulfillmentOrders.returnId) : eq(fulfillmentOrders.returnId, returnId),
  ));
  if (existing) return existing;
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(fulfillmentOrders).values({ orgId, id: randomUUIDv7(), legacyId, orderId, locationId, returnId }).returning();
  return row;
}

export type FulfillmentStatus = OrderRow["fulfillmentStatus"];

/**
 * Brings the order's fulfilment status, and its fulfilment orders', in line with its lines and fulfilments, and queues `orders/fulfilled` or
 * `orders/partially_fulfilled` when the order has just become that. Returns the order as it is now.
 */
export async function refreshFulfillmentState(tx: Tx, order: OrderRow, now: Date): Promise<OrderRow> {
  const states = await lineStates(tx, order.orgId, order.id);
  const ordered = states.reduce((n, s) => n + Math.max(0, s.ordered - s.confirmedCancelled), 0);
  const fulfilled = states.reduce((n, s) => n + s.fulfilled, 0);
  const status: FulfillmentStatus = fulfilled === 0 ? "unfulfilled" : fulfilled >= ordered ? "fulfilled" : "partial";
  const { fulfillmentOrders: fos } = await syncFulfillmentOrders(tx, order, now);
  // "Automatic fulfilment did not run" is true only while its fulfilment order is open: it goes with the shipment, the cancellation, or the edit that left nothing to ship (attention.ts).
  const current = !order.attentionReason?.includes(AUTO_FULFIL) ? order : await editFlag(tx, order, (flag) =>
    order.status === "cancelled" || status === "fulfilled" ? withSegment(flag, AUTO_FULFIL, null)
      : fos.filter((fo) => fo.status === "closed" || fo.status === "cancelled").reduce((kept, fo) => withSegment(kept, autoFulfilPrefix(fo), null), flag), now);
  if (status === current.fulfillmentStatus) return current;
  const [after] = await tx.update(orders_).set({ fulfillmentStatus: status, updatedAt: now, version: sql`${orders_.version} + 1` }).where(and(eq(orders_.orgId, order.orgId), eq(orders_.id, order.id))).returning();
  if (status === "fulfilled") await queueEvent(tx, order.orgId, "orders/fulfilled", orderPayload(after));
  else if (status === "partial") await queueEvent(tx, order.orgId, "orders/partially_fulfilled", orderPayload(after));
  // Settings > Checkout, "automatically archive": the order that is now paid and fulfilled is closed.
  return status === "fulfilled" ? archiveWhenDone(tx, after, now) : after;
}

/**
 * Takes an order's open units out of committed stock: what is neither shipped nor already cancelled by a refund (a CANCEL refund released its
 * units itself). `writeOff` also takes them off on_hand. Admin cancellation and the end of a hold share it, so neither releases a unit twice.
 */
export async function releaseRemaining(tx: Tx, orgId: string, orderId: string, states: LineState[], writeOff = false): Promise<void> {
  const open = perVariant(states.map((s) => ({ variantId: s.line.variantId, quantity: s.remaining, components: s.line.components })));
  for (const [variantId, quantity] of [...open].sort(([a], [b]) => a.localeCompare(b))) {
    const takes = await takeFromOrder(tx, orgId, orderId, variantId, quantity);
    for (const at of takes.sort((a, b) => a.locationId.localeCompare(b.locationId))) {
      await move(tx, orgId, { variantId, locationId: at.locationId, committed: -at.quantity, onHand: writeOff ? -at.quantity : 0, reason: "order_cancelled", refType: "order", refId: orderId });
    }
  }
}
