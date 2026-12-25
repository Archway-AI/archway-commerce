// Settings > Checkout, "Order processing": what happens to an order with no one's action once it is paid.
//   autoFulfill GIFT_CARDS  the lines of gift card products are fulfilled (the cards themselves are issued by issueCardsForOrder, in the same transaction).
//   autoFulfill ALL         every line that is left to ship is fulfilled.
//   autoArchive             the order is closed once it is both paid and fulfilled (archive.ts: archiveWhenDone, also called when a fulfilment completes the order).
// The fulfilment is `manual` with no tracking and no customer email: Archway sends no shipping notice for a fulfilment nobody made. It runs in the
// paid order's own transaction, behind a savepoint, so an order that cannot be fulfilled (on hold, no location, no stock to take) is still paid and
// still open for a person; the refusal is logged and written on the order's attention flag. An order that ships from several places gets one fulfilment per fulfilment order. Defaults are off, which is what the engine did before.
import { hasLandedCostWaive, landedCostGate } from "../landed-cost/gate-actions.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { locations, orders, orderLines, products } from "../db/schema.ts";
import { WriteError } from "../admin/input.ts";
import { foLineStates, readSnapshot, syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { announceCreated, createFulfillment, unpaidExchangeReturnIds } from "../fulfillment/service.ts";
import { logger } from "../ops/log.ts";
import { readCheckoutSettings } from "../shop/preferences.ts";
import { archiveWhenDone } from "./archive.ts";
import { autoFulfilPrefix, editFlag, NO_LOCATION, segmentText, withSegment } from "./attention.ts";
import type { OrderRow } from "./common.ts";
import { fraudGate } from "../fraud/store.ts";
import { assessOrder } from "./risk.ts";
import { lineStates } from "./state.ts";
import { hasUncommittedCheckoutStock } from "./stock.ts";

async function autoFulfill(tx: Tx, order: OrderRow, mode: "GIFT_CARDS" | "ALL", now: Date): Promise<void> {
  // An exchange item whose balance is not paid stays for later: the rest ships (src/fulfillment/service.ts refuses it anyway).
  const unpaid = await unpaidExchangeReturnIds(tx, order.orgId, order.id);
  let left = (await lineStates(tx, order.orgId, order.id)).filter((s) => s.remaining > 0 && !(s.line.addedByReturnId && unpaid.has(s.line.addedByReturnId)));
  if (mode === "GIFT_CARDS") {
    const cards = new Set((await tx.select({ id: orderLines.id }).from(orderLines)
      .innerJoin(products, and(eq(products.orgId, orderLines.orgId), eq(products.id, orderLines.productId)))
      .where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id), eq(products.isGiftCard, true)))).map((r) => r.id));
    left = left.filter((s) => cards.has(s.line.id));
  }
  if (!left.length) return;
  const [location] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, order.orgId), eq(locations.active, true))).limit(1);
  if (!location) return void await refused(tx, order, NO_LOCATION, "the shop has no active location", now);
  await editFlag(tx, order, (flag) => withSegment(flag, NO_LOCATION, null), now); // a location now exists: that refusal is over
  // One fulfilment per fulfilment order that has something left to ship (an order that ships from two places is two fulfilments), each behind a savepoint of its own: a fulfilment order that
  // cannot be fulfilled (on hold, scheduled, no stock to take) leaves its lines for a person and does not stop the others.
  await syncFulfillmentOrders(tx, order, now);
  const snapshot = await readSnapshot(tx, order);
  const wanted = new Set(left.map((s) => s.line.id));
  for (const fo of snapshot.fos) {
    const lines = foLineStates(snapshot, fo.id).filter((s) => s.remaining > 0 && wanted.has(s.line.id));
    if (!lines.length) continue;
    try {
      await tx.transaction(async (savepoint) => {
        const made = await createFulfillment(savepoint, order.orgId, order.id, { provider: "manual", notifyCustomer: false, fulfillmentOrderId: fo.id, lines: lines.map((s) => ({ orderLineId: s.line.id, quantity: s.remaining })) }, now, randomUUIDv7());
        await announceCreated(savepoint, made.order, made.fulfillment);
      });
    } catch (error) {
      // Only the engine's own refusals (on hold, nothing left to ship, no stock to take) leave the order for a person. Anything else (a deadlock, a lock timeout, a bug) fails
      // the event so it is retried, as the stock commit does.
      if (!(error instanceof WriteError)) throw error;
      await refused(tx, order, autoFulfilPrefix(fo), error.message, now);
    }
  }
}

/**
 * The order stays open for a person, and says why on the order itself (its attention flag, shown in the admin and in reconciliation), not only in a log line nobody reads. One segment per
 * fulfilment order, found by its prefix: a rerun replaces it, never adds a second, and refreshFulfillmentState removes it when that fulfilment order is shipped or the order is cancelled.
 */
async function refused(tx: Tx, order: OrderRow, prefix: string, reason: string, now: Date): Promise<void> {
  logger.warn("order.auto_fulfill_skipped", { orgId: order.orgId, orderId: order.id, reason });
  await editFlag(tx, order, (flag) => withSegment(flag, prefix, segmentText(prefix, reason)), now);
}

/** Runs under the order lock after payment, when Stripe reports a charge, or when staff release a hold. */
export async function processPaidOrder(
  tx: Tx,
  order: OrderRow,
  awaitsStripeRisk = false,
  commitStock?: () => Promise<void>,
  precomputedRisk?: { order: OrderRow; riskReady: boolean; holdHighRiskOrders: boolean },
): Promise<void> {
  const refundedDdp = order.financialStatus === "partially_refunded" && order.landedCostMode === "ddp" && await hasLandedCostWaive(tx, order);
  if ((order.financialStatus !== "paid" && !refundedDdp) || order.status === "cancelled" || order.holdReason !== null) return;
  const settings = await readCheckoutSettings(tx, order.orgId);
  if (settings.autoFulfill === "NONE" && !settings.autoArchive) return;
  if (order.checkoutId && await hasUncommittedCheckoutStock(tx, order.orgId, order.id, order.checkoutId)) return;
  const now = new Date();
  if (settings.autoFulfill !== "NONE" && order.captureMethod !== "manual_on_fulfill") {
    if (await landedCostGate(tx, order) === "active") return;
    if ((await fraudGate(tx, order)).status === "active") return;
    if (awaitsStripeRisk && order.holdResolution !== "released") {
      const risk = precomputedRisk ?? await assessOrder(tx, order.orgId, order.id, now);
      if (risk.order.holdReason !== null || (risk.holdHighRiskOrders && !risk.riskReady)) return;
    }
    // Checkout may still have its stock reserved. Fulfillment debits committed units.
    await commitStock?.();
    await autoFulfill(tx, order, settings.autoFulfill, now);
  }
  if (settings.autoArchive) {
    const [fresh] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
    if (fresh) await archiveWhenDone(tx, fresh, now);
  }
}
