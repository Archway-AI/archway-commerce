// Cancelling an order (cm.order.cancel). It ends the order and decides what happens to the stock that was set aside for it: `restock: true` puts
// the units back on sale, `restock: false` writes them off (they leave on_hand as well as committed: damaged, lost, or never coming back).
// It moves no money: whatever was paid is refunded with the existing cm.payment.refund. An order that has shipped (any fulfilment still
// counting) is refused until the fulfilment is cancelled, which puts its units back into the order first.
//
// `cancelSubscription: true` also ends the subscription contract the order created or renewed (and the Stripe subscription behind it), in the same
// governed action. Stripe is asked first, outside any transaction, with the governance request's id as its idempotency key; the order and the contract
// then change in one transaction. The order is checked first, so a refusal (already cancelled, already shipped) leaves the subscription alone.
import { randomUUIDv7 } from "node:crypto";
import { installationGrant } from "../apps/installation-grant.ts";
import { expand, satisfies } from "../apps/scopes.ts";
import { ordersCutoff } from "../apps/guard.ts";
import type { Actor } from "../governance/port.ts";
import { voidAuthorizedOrder, type CaptureDeps } from "./capture.ts";
import { cancelOrderFraudEvaluations } from "../fraud/service.ts";
import { and, eq, sql } from "drizzle-orm";
import { assertKnownKeys, UserError, WriteError } from "../admin/input.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { orderComments, orders, refundLines, refunds, subscriptionContracts as subscriptionContractsTable } from "../db/schema.ts";
import { prepareLandedCostCancel } from "../landed-cost/operations.ts";
import { retireVoidedCards } from "../giftcards/products.ts";
import { cancelContractRow, cancelStripeSubscription, readContracts, summarize } from "../subscriptions/contracts.ts";
import { bool, cancelReservation, findOrder, lockOrder, obj, optStr, orderPayload, queueEvent, queueOrderCancelled } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { revokeDigitalGrants } from "../digital/store.ts";
import { closeOpenSchedules } from "./deferred-balance.ts";
import { lineStates, refreshFulfillmentState, releaseRemaining } from "./state.ts";

export const CANCEL_REASONS = ["customer", "inventory", "fraud", "declined", "staff", "other"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
export type CancelInput = {
  reason: CancelReason; note: string | null; restock: boolean; by: string | null; cancelSubscription: boolean;
  staffNote?: string | null; notifyCustomer?: boolean;
};
export type CancelApproval = { expectedVersion?: number; app?: Actor["app"] };

// Validate the approval under the order lock before stock changes or an authorization void is reserved.
export async function checkCancellation(tx: Tx, order: OrderRow, approval?: CancelApproval) {
  if (approval?.expectedVersion !== undefined && order.version !== approval.expectedVersion) {
    throw new WriteError(409, "The order changed. Reload the order before cancelling.");
  }
  if (approval?.app) {
    const grant = await installationGrant(tx, order.orgId, approval.app.appId, true);
    if (!grant || grant.id !== approval.app.installationId) throw new WriteError(403, "The requesting app is no longer installed.");
    const scopes = expand(grant.scopes);
    if (!satisfies(scopes, ["write_orders"])) throw new WriteError(403, "The app no longer has order write access.");
    const cutoff = ordersCutoff({ app: { scopes } });
    if (cutoff && order.createdAt < cutoff) throw new WriteError(403, "The order is outside the app's access window.");
  }
}

export function cancelInput(raw: unknown): CancelInput {
  const input = obj(raw, "body");
  assertKnownKeys(input, ["reason", "restock", "note", "by", "cancelSubscription", "staffNote", "notifyCustomer"]);
  if (!(CANCEL_REASONS as readonly unknown[]).includes(input.reason)) {
    throw new UserError(400, `reason must be one of ${CANCEL_REASONS.join(", ")}`, { field: "reason" });
  }
  const restock = bool(input.restock, "restock");
  if (restock === undefined) {
    throw new UserError(400, "restock is required: true puts the stock back on sale, false writes it off", { field: "restock" });
  }
  const staffNote = optStr(input.staffNote, "staffNote", 510);
  if (staffNote && Array.from(staffNote).length > 255) throw new UserError(400, "Enter at most 255 characters.", { field: "staffNote" });
  return {
    reason: input.reason as CancelReason, note: optStr(input.note, "note") ?? null, restock,
    by: optStr(input.by, "by", 200) ?? null, cancelSubscription: bool(input.cancelSubscription, "cancelSubscription") ?? false,
    staffNote, notifyCustomer: bool(input.notifyCustomer, "notifyCustomer"),
  };
}

/** The line states of an order that can be cancelled; 409 for one that cannot. */
async function refusal(db: Tx | Db, orgId: string, order: OrderRow) {
  if (order.status === "cancelled") throw new WriteError(409, `order #${order.number} is already cancelled`);
  const [pendingCancel] = await db.select({ id: refundLines.orderLineId }).from(refundLines)
    .innerJoin(refunds, and(eq(refunds.orgId, refundLines.orgId), eq(refunds.id, refundLines.refundId)))
    .where(and(
      eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id),
      eq(refundLines.restockType, "CANCEL"), eq(refunds.status, "pending"),
    )).limit(1);
  if (pendingCancel) {
    throw new WriteError(409, "a pending refund with CANCEL restock is still in progress; wait for it to finish before cancelling");
  }
  const states = await lineStates(db, orgId, order.id);
  if (states.some((s) => s.fulfilled > 0)) throw new WriteError(409, `order #${order.number} has shipped: cancel its fulfilments first`);
  return states;
}

/** Ends the order and settles its stock. Used by the admin action and, with restock, when a draft order's payment fails. */
export async function cancelOrderNow(tx: Tx, orgId: string, ref: string, input: CancelInput, actor: string, now: Date, opts: { asyncPaymentFailed?: boolean; approval?: CancelApproval } = {}): Promise<OrderRow> {
  const order = await lockOrder(tx, orgId, ref);
  await checkCancellation(tx, order, opts.approval);
  if (order.financialStatus === "authorized") throw new WriteError(409, "Void authorization before cancellation");
  const states = await refusal(tx, orgId, order);
  // Everything the order still holds is let go, wherever it is held now (a move of a fulfilment order may have taken it from where it was placed: stock.ts openCommitments reads the moves).
  await releaseRemaining(tx, orgId, order.id, states, !input.restock);
  // A pre-order's balance still owed is owed no more (src/orders/deferred-balance.ts): what was captured stays paid until it is refunded.
  const closedBalance = (await closeOpenSchedules(tx, orgId, order.id, now)).length > 0;
  const noteEntry = input.note && input.by ? `${input.note} (by: ${input.by})` : input.note ? input.note : input.by ? `cancelled (by: ${input.by})` : null;
  const [cancelled] = await tx.update(orders).set({
    status: "cancelled", cancelledAt: now, cancelReason: input.reason, cancelRestock: input.restock, updatedAt: now, version: sql`${orders.version} + 1`,
    ...(closedBalance && order.financialStatus === "partially_paid" ? { financialStatus: "paid" as const } : {}),
    note: noteEntry ? [order.note, noteEntry].filter(Boolean).join("\n") : order.note,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  if (cancelled.landedCostMode === "ddp" && cancelled.financialStatus !== "voided") await prepareLandedCostCancel(tx, cancelled);
  await revokeDigitalGrants(tx, orgId, order.id); // the buyer's download links end with the order
  await cancelOrderFraudEvaluations(tx, cancelled, now);
  const after = await refreshFulfillmentState(tx, cancelled, now);
  await retireVoidedCards(tx, after); // a card its hold voided stays disabled for good (src/giftcards/products.ts)
  if (input.staffNote) {
    await tx.insert(orderComments).values({ orgId, id: randomUUIDv7(), orderId: order.id, author: actor, message: input.staffNote, createdAt: now });
  }
  await queueOrderCancelled(tx, after, {
    cancelled_by: actor, restock: input.restock,
    ...(input.notifyCustomer !== undefined && { notify_customer: input.notifyCustomer }),
    ...(opts.asyncPaymentFailed && { async_payment_failed: true }),
  });
  // Shopify sends orders/updated beside orders/cancelled, so a subscriber of orders/updated alone hears of the cancel.
  await queueEvent(tx, orgId, "orders/updated", orderPayload(after));
  return after;
}

/**
 * Reserves the order for this request's cancel (REV-07): under the order's lock, after the same eligibility check the cancel makes, so a fulfilment cannot
 * commit between that check and the local cancel (it honours the reservation, see shippingRefusal). Another request's live reservation refuses; this
 * request's own (a retry, which carries the same id) is taken over.
 */
async function reserveForCancel(db: Db, orgId: string, requestId: string, ref: string, now: Date): Promise<void> {
  await withTx(db, async (tx) => {
    const order = await lockOrder(tx, orgId, ref);
    await refusal(tx, orgId, order);
    const holder = cancelReservation(order, now);
    if (holder && holder !== requestId) throw new WriteError(409, `order #${order.number} is being cancelled by another request`);
    await tx.update(orders).set({ cancelReservedBy: requestId, cancelReservedAt: now }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  });
}

/** Gives the reservation up after Stripe refused, so nothing is left held. Best effort: the lease lapses on its own. */
async function releaseCancelReservation(db: Db, orgId: string, requestId: string, orderId: string): Promise<void> {
  await db.update(orders).set({ cancelReservedBy: null, cancelReservedAt: null }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), eq(orders.cancelReservedBy, requestId))).catch(() => {});
}

/**
 * `cm.order.cancel` with its optional second half. Returns the cancelled order and, when the order's subscription contract was cancelled too, that
 * contract's summary (null when it was not asked for, the order has no contract, or the contract had already ended).
 *
 * With a live contract the order is reserved first (reserveForCancel), then Stripe is asked, then the order and the contract change in one transaction. A
 * refused Stripe call releases the reservation and changes nothing. When the local step fails after Stripe has answered, the reservation stays and the
 * same request, run again, asks Stripe again (the same idempotency key) and finishes the local steps.
 */
export async function cancelOrder(db: Db, stripe: StripePort | undefined, orgId: string, requestId: string, ref: string, input: CancelInput, actor: string, now: Date, deps: CaptureDeps = {}, approval?: CancelApproval) {
  const seen = await findOrder(db, orgId, ref);
  // A webhook can complete this exact void while the original response is lost.
  // voidAuthorizedOrder checks the persisted request ID before returning a settled order.
  if (seen.financialStatus === "authorized" || (seen.financialStatus === "voided" && seen.status === "cancelled" && seen.captureMethod !== "automatic")) {
    if (seen.financialStatus === "authorized") await refusal(db, orgId, seen);
    const order = await voidAuthorizedOrder(db, orgId, seen.id, { ...deps, stripe, requestId, actor, cancel: input, approval, now });
    return { order, contract: null };
  }
  const [contract] = input.cancelSubscription && seen.subscriptionContractId ? await readContracts(db, orgId, { id: seen.subscriptionContractId }) : [];
  const live = contract && contract.status !== "cancelled" && contract.status !== "expired" ? contract : undefined;
  if (live) {
    if (!stripe) throw new WriteError(409, "this server holds no Stripe key, so the subscription cannot be cancelled");
    await reserveForCancel(db, orgId, requestId, ref, now);
    try { await cancelStripeSubscription(stripe, live, requestId); }
    catch (error) { await releaseCancelReservation(db, orgId, requestId, seen.id); throw error; }
  }
  return withTx(db, async (tx) => {
    const order = await cancelOrderNow(tx, orgId, ref, input, actor, now, { approval });
    if (!live) return { order, contract: null };
    const [locked] = await tx.select().from(subscriptionContractsTable).where(and(eq(subscriptionContractsTable.orgId, orgId), eq(subscriptionContractsTable.id, live.id))).for("update");
    // Stripe's own event may have ended the contract between the check and now: nothing more to do then.
    return { order, contract: locked.status === "cancelled" || locked.status === "expired" ? summarize(locked) : summarize(await cancelContractRow(tx, orgId, locked, now)) };
  });
}
