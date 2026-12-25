// One-click post-purchase offers: a shopper on the thank-you page takes an `upsell_offer` block in `one_click_order_amend` mode, and the offer
// is added to the order they just paid for and charged to the card that paid it, with no second checkout.
//
// The accept is an order edit that adds one line (src/orders/edit.ts) and a payment that settles what the edit leaves owed
// (src/orders/edit-balance.ts), so the order's totals, stock, fulfilment orders, tax and events follow the rules every other edit follows.
// What is new here is the order they happen in, because the money is taken off-session:
//
//   1. plan      read the order, price the line as an edit prices it, read the saved card, quote the tax. No write.
//   2. reserve   one short transaction under the order's lock: eligibility, the idempotency key, stock committed for the accept, and a
//                `pending` row (db/0882) that says what will be charged.
//   3. charge    Stripe, outside any transaction, under the key `ppu:<org>:<accept>`.
//   4. settle    one short transaction under the order's lock: the reserved stock is let go, and on a charge that succeeded the edit is
//                applied (it commits the stock itself) and the sale recorded. Anything else leaves the order as it was.
//
// A charge whose answer was lost leaves the row `pending`: the same request sent again asks Stripe under the same key and settles the same
// row. A row nobody came back for is closed by the sweep from what Stripe holds for it. A charge that succeeded on an order that can no
// longer take the line is refunded.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, isNotNull, lt } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { inventoryAdjustments, orders, postPurchaseOffers, type Attribute, type PostPurchaseOfferStatus } from "../db/schema.ts";
import { heldRanked } from "../fulfillment/orders.ts";
import { multiplyMinor, minorAsNumber, positiveMinor, sumMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import type { OrderRow } from "../orders/common.ts";
import { outstanding, recordPayment } from "../orders/edit-balance.ts";
import { quoteEditChanges } from "../orders/edit-tax-quote.ts";
import { applyEdit, prepareEdit, type EditInput } from "../orders/edit.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { assessOrder } from "../orders/risk.ts";
import { move, perVariant, stockLocation } from "../orders/stock.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { TaxError } from "../tax/quote.ts";
import { tagMetadata, type EnvironmentTag } from "./environment.ts";
import { refusedByStripe, STRIPE_CLIENT_CALL, type CallOptions, type StripePort } from "./stripe.ts";

/** How long after it was placed an order takes a one-click offer. The signed offer never outlives it. */
export const POST_PURCHASE_WINDOW_MS = 30 * 60_000;
/** A `pending` accept older than this is the sweep's: Stripe's search then holds its payment if there is one. */
const STALE_PENDING_MS = 5 * 60_000;
/** The thank-you page waits on this read of the saved card: one short try. */
const PAGE_READ: CallOptions = { timeoutMs: 1_500, retries: 0 };
const ACTOR = "post_purchase_offer";
const HOLD_REF = "post_purchase_offer";

export type IneligibleReason =
  | "order_not_found" | "order_imported" | "order_cancelled" | "order_closed" | "order_not_paid" | "order_refunded" | "order_fulfilled"
  | "order_on_hold" | "order_locked" | "order_balance_open" | "order_changed" | "window_closed" | "unsupported_provider"
  | "no_saved_payment_method" | "variant_unavailable" | "price_changed" | "tax_unavailable" | "out_of_stock" | "in_progress" | "unavailable";

export type AmendOffer = {
  orgId: string; checkoutId: string; blockId: string; orderId: string; variantId: string; quantity: number;
  unitMinor: string; currency: string; attributes?: Attribute[];
};
export type PostPurchaseOffer = typeof postPurchaseOffers.$inferSelect;
export type AcceptResult =
  | { status: PostPurchaseOfferStatus; offer: PostPurchaseOffer }
  | { status: "ineligible"; reason: IneligibleReason };

type SavedCard = { customer: string; paymentMethod: string };
type Plan = Awaited<ReturnType<typeof prepareEdit>>;
type Quote = Awaited<ReturnType<typeof quoteEditChanges>>;
type Prepared = { plan: Plan; quote: Quote; card: SavedCard; stripe: StripePort };
type Outcome =
  | { kind: "succeeded"; paymentId: string }
  | { kind: "requires_action" | "failed" | "expired"; code: string; paymentId?: string }
  | { kind: "unknown" };

const ineligible = (reason: IneligibleReason): { status: "ineligible"; reason: IneligibleReason } => ({ status: "ineligible", reason });

/**
 * Why a one-click offer cannot amend this order now, from the order alone: it must be a paid, open, unshipped, unrefunded order this shop
 * placed through Stripe, inside the window. Null when it can.
 */
export function amendIneligibility(order: OrderRow, now: Date): IneligibleReason | null {
  if (order.source !== null) return "order_imported";
  if (order.status === "cancelled") return "order_cancelled";
  if (order.status === "closed") return "order_closed";
  if (order.refundedMinor > 0n || order.financialStatus === "refunded" || order.financialStatus === "partially_refunded") return "order_refunded";
  if (order.financialStatus !== "paid") return "order_not_paid";
  if (order.fulfillmentStatus !== "unfulfilled") return "order_fulfilled";
  if (order.holdReason !== null && order.holdResolution === null) return "order_on_hold";
  if (now.getTime() >= order.placedAt.getTime() + POST_PURCHASE_WINDOW_MS) return "window_closed";
  if ((order.paymentProvider && order.paymentProvider !== "stripe") || !orderIntent(order)) return "unsupported_provider";
  return null;
}

const orderIntent = (order: OrderRow): string | null => {
  const id = order.providerPaymentId ?? order.stripePaymentIntentId;
  return id?.startsWith("pi_") ? id : null;
};

/** The Stripe client of the order's own account. */
async function stripeOf(db: Db, stripe: StripePort, order: OrderRow): Promise<StripePort> {
  const route = await assertStripeRoute(db, order.orgId, order);
  return route ? stripe.forRoute?.(route) ?? stripe : stripe;
}

/**
 * The card that paid the order, when Stripe kept it for later charges: the customer and payment method on the order's payment intent. A
 * payment with no customer was not saved and cannot be charged again. Null also when Stripe cannot be read: the offer then goes the long way.
 */
async function savedCard(stripe: StripePort, order: OrderRow, options: CallOptions): Promise<SavedCard | null> {
  const paymentId = orderIntent(order);
  if (!paymentId) return null;
  try {
    const intent = await stripe.retrievePaymentIntent(paymentId, options);
    return intent.customer && intent.payment_method ? { customer: intent.customer, paymentMethod: intent.payment_method } : null;
  } catch (error) {
    logger.warn("post_purchase.saved_card_unreadable", { orgId: order.orgId, orderId: order.id, reason: (error as Error).message });
    return null;
  }
}

const orderOf = async (db: Db | Tx, at: Pick<AmendOffer, "orgId" | "orderId" | "checkoutId">, lock = false) => {
  const query = db.select().from(orders).where(and(eq(orders.orgId, at.orgId), eq(orders.id, at.orderId), eq(orders.checkoutId, at.checkoutId)));
  return (await (lock ? query.for("update") : query))[0];
};

const offersOf = (db: Db | Tx, orgId: string, orderId: string) =>
  db.select().from(postPurchaseOffers).where(and(eq(postPurchaseOffers.orgId, orgId), eq(postPurchaseOffers.orderId, orderId)));

/**
 * What the thank-you page needs to show one-click offers on an order: the order, how long a signed offer may live, and the offers already
 * taken (`<blockId>:<variantId>`), or why the order takes none. It never throws: a page that cannot tell shows the offer as a new checkout.
 */
export async function oneClickContext(db: Db, stripe: StripePort | undefined, at: Pick<AmendOffer, "orgId" | "orderId" | "checkoutId">, now = new Date()):
  Promise<{ order: OrderRow; expiresAt: number; taken: Set<string> } | { ineligibleReason: IneligibleReason }> {
  try {
    if (!stripe) return { ineligibleReason: "unsupported_provider" };
    const order = await orderOf(db, at);
    if (!order) return { ineligibleReason: "order_not_found" };
    const reason = amendIneligibility(order, now);
    if (reason) return { ineligibleReason: reason };
    if (await fenceRefusal(db, order, "edit")) return { ineligibleReason: "order_locked" };
    const offers = await offersOf(db, order.orgId, order.id);
    if (offers.some(o => o.status === "pending")) return { ineligibleReason: "in_progress" };
    if (await outstanding(db, order) !== 0n) return { ineligibleReason: "order_balance_open" };
    if (!await savedCard(await stripeOf(db, stripe, order), order, PAGE_READ)) return { ineligibleReason: "no_saved_payment_method" };
    return {
      order, expiresAt: order.placedAt.getTime() + POST_PURCHASE_WINDOW_MS,
      taken: new Set(offers.filter(o => o.status === "charged").map(o => o.blockId + ":" + o.variantId)),
    };
  } catch (error) {
    logger.warn("post_purchase.eligibility_unreadable", { orgId: at.orgId, orderId: at.orderId, reason: (error as Error).message });
    return { ineligibleReason: "unavailable" };
  }
}

const editInput = (offer: AmendOffer): EditInput => ({
  by: ACTOR, note: `One-click post-purchase offer (block ${offer.blockId})`,
  ops: [{ op: "add", variantId: offer.variantId, quantity: offer.quantity }],
});

/**
 * Step 1. The edit that adds the offer's line, the tax on it and the card to charge. `strict` is the first try: the order must be eligible and
 * the price must be the one the offer was signed with. A resumed accept was already reserved, so it only has to be an edit the order still takes.
 */
async function prepare(db: Db, stripe: StripePort, offer: AmendOffer, acceptId: string, now: Date, strict: boolean): Promise<Prepared | { status: "ineligible"; reason: IneligibleReason }> {
  let plan: Plan;
  try {
    const planned = await withTx(db, async (tx) => {
      const order = await orderOf(tx, offer);
      if (!order) return ineligible("order_not_found");
      const reason = strict ? amendIneligibility(order, now) : null;
      return reason ? ineligible(reason) : prepareEdit(tx, offer.orgId, order.id, editInput(offer));
    }, { orgId: offer.orgId });
    if ("status" in planned) return planned;
    plan = planned;
  } catch (error) {
    // The edit's own refusals: a cancelled, held or fenced order (409), a variant that is gone (404) or priced in another currency (409).
    if (error instanceof WriteError) return ineligible(error.status === 404 ? "variant_unavailable" : "order_locked");
    throw error;
  }
  const [line] = plan.additions;
  if (strict && (line.unitPriceMinor !== BigInt(offer.unitMinor) || plan.order.currency !== offer.currency)) return ineligible("price_changed");
  if (offer.attributes?.length) line.attributes = offer.attributes;
  let client: StripePort;
  try { client = await stripeOf(db, stripe, plan.order); } catch { return ineligible("unsupported_provider"); }
  const card = await savedCard(client, plan.order, STRIPE_CLIENT_CALL);
  if (!card) return ineligible("no_saved_payment_method");
  try {
    return { plan, card, stripe: client, quote: await quoteEditChanges(db, client, plan.order, plan.lines, `ppu-${acceptId}`) };
  } catch (error) {
    if (error instanceof TaxError) return ineligible("tax_unavailable");
    throw error;
  }
}

/** What the accept charges: the units, and the tax on them when the order's prices do not hold it. The settled edit must come to the same. */
const chargeOf = (offer: AmendOffer, { plan, quote }: Prepared) => {
  const units = multiplyMinor(BigInt(offer.unitMinor), BigInt(offer.quantity));
  return { taxMinor: quote.taxDifferenceMinor, totalMinor: plan.order.taxesIncluded ? units : sumMinor([units, quote.taxDifferenceMinor]) };
};

/** Commits the accept's units where an edit would commit them, under the accept's own ledger reference. No stock to commit is a 409. */
async function holdStock(tx: Tx, order: OrderRow, acceptId: string, plan: Plan): Promise<void> {
  const held = await heldRanked(tx, order.orgId, order.id);
  for (const [variantId, quantity] of [...perVariant(plan.stock)].sort(([a], [b]) => a.localeCompare(b))) {
    const locationId = held.get(variantId)?.[0]?.locationId ?? await stockLocation(tx, order.orgId, order.id, variantId, true);
    if (locationId) await move(tx, order.orgId, { variantId, locationId, committed: quantity, reason: "order_placed", refType: HOLD_REF, refId: acceptId });
  }
}

/** Lets go of what holdStock committed. The caller holds the accept's row `pending` under a lock, so it runs once. */
async function releaseStock(tx: Tx, orgId: string, acceptId: string): Promise<void> {
  const t = inventoryAdjustments;
  const rows = await tx.select({ variantId: t.variantId, locationId: t.locationId, committed: t.committedDelta }).from(t)
    .where(and(eq(t.orgId, orgId), eq(t.refType, HOLD_REF), eq(t.refId, acceptId), eq(t.reason, "order_placed"))).orderBy(asc(t.variantId), asc(t.locationId));
  for (const row of rows) {
    await move(tx, orgId, { variantId: row.variantId, locationId: row.locationId, committed: -row.committed, reason: "order_cancelled", refType: HOLD_REF, refId: acceptId });
  }
}

/**
 * Step 2, under the order's lock. Returns the row this request made, or the row that already answers it (the same key, or the same offer
 * already charged on this order), or why the order takes no accept now.
 */
async function reserve(tx: Tx, offer: AmendOffer, prepared: Prepared, idempotencyKey: string, acceptId: string, now: Date): Promise<AcceptResult> {
  const order = await orderOf(tx, offer, true);
  if (!order) return ineligible("order_not_found");
  const offers = await offersOf(tx, order.orgId, order.id);
  const same = offers.find(o => o.idempotencyKey === idempotencyKey)
    ?? offers.find(o => o.status === "charged" && o.blockId === offer.blockId && o.variantId === offer.variantId);
  if (same) return { status: same.status, offer: same };
  if (offers.some(o => o.status === "pending")) return ineligible("in_progress");
  const reason = amendIneligibility(order, now);
  if (reason) return ineligible(reason);
  if (order.version !== prepared.plan.order.version) return ineligible("order_changed");
  if (await fenceRefusal(tx, order, "edit")) return ineligible("order_locked");
  if (await outstanding(tx, order) !== 0n) return ineligible("order_balance_open");
  await holdStock(tx, order, acceptId, prepared.plan);
  const [row] = await tx.insert(postPurchaseOffers).values({
    orgId: order.orgId, id: acceptId, orderId: order.id, checkoutId: offer.checkoutId, blockId: offer.blockId, variantId: offer.variantId,
    quantity: offer.quantity, unitMinor: BigInt(offer.unitMinor), ...chargeOf(offer, prepared), currency: order.currency,
    idempotencyKey, status: "pending", provider: "stripe", createdAt: now,
  }).returning();
  return { status: "pending", offer: row };
}

const cardRefused = (error: unknown) => (error as { type?: string } | null)?.type === "StripeCardError";

/** Step 3. The same row always asks under the same key with the same parameters, so a second ask returns the first one's payment. */
async function charge(row: PostPurchaseOffer, { card, stripe }: Prepared, tag: EnvironmentTag): Promise<Outcome> {
  try {
    const intent = await stripe.createPaymentIntent({
      amount: minorAsNumber(row.totalMinor), currency: row.currency.toLowerCase(), customer: card.customer, payment_method: card.paymentMethod,
      confirm: true, off_session: true, description: "Post-purchase offer",
      metadata: { org_id: row.orgId, order_id: row.orderId, post_purchase_offer_id: row.id, attempt_id: row.id, ...tagMetadata(tag) },
    }, `ppu:${row.orgId}:${row.id}`, STRIPE_CLIENT_CALL);
    if (intent.status === "succeeded") return { kind: "succeeded", paymentId: intent.id };
    if (intent.status === "processing") return { kind: "unknown" };
    // The payment wants the buyer (3DS). Nobody here can take them through it, so it is ended and the offer goes to a checkout.
    await stripe.cancelPaymentIntent(intent.id, `ppu-cancel:${row.id}`, STRIPE_CLIENT_CALL)
      .catch(error => logger.warn("post_purchase.cancel_failed", { orgId: row.orgId, offerId: row.id, reason: (error as Error).message }));
    return { kind: "requires_action", code: intent.status, paymentId: intent.id };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? "card_declined";
    if (cardRefused(error)) return code === "authentication_required" ? { kind: "requires_action", code } : { kind: "failed", code };
    if (refusedByStripe(error)) return { kind: "failed", code: "provider_refused" };
    logger.warn("post_purchase.charge_unknown", { orgId: row.orgId, offerId: row.id, reason: (error as Error).message });
    return { kind: "unknown" };
  }
}

/**
 * Step 4, under the order's lock. Only a `pending` row is settled; a row another request settled is returned as it stands. `refund`: the charge
 * succeeded and the order could not take the line, so the money goes back (refundCharge).
 */
async function settle(tx: Tx, at: PostPurchaseOffer, outcome: Exclude<Outcome, { kind: "unknown" }>, prepared: Prepared | null, now: Date): Promise<{ offer: PostPurchaseOffer; refund?: true }> {
  const t = postPurchaseOffers;
  const mine = and(eq(t.orgId, at.orgId), eq(t.id, at.id));
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, at.orgId), eq(orders.id, at.orderId))).for("update");
  const [row] = await tx.select().from(t).where(mine).for("update");
  if (row.status !== "pending") return settleClosed(tx, row, outcome);
  const close = async (patch: Partial<typeof t.$inferInsert>) => (await tx.update(t).set({ ...patch, completedAt: now }).where(mine).returning())[0];
  await releaseStock(tx, row.orgId, row.id);
  if (outcome.kind !== "succeeded") return { offer: await close({ status: outcome.kind, errorCode: outcome.code, providerPaymentId: outcome.paymentId ?? null }) };
  try {
    const made = await tx.transaction(async (sp) => {
      if (!prepared) throw new WriteError(409, "the order no longer takes this offer");
      if (order.status === "cancelled" || (order.holdReason !== null && order.holdResolution === null) || await fenceRefusal(sp, order, "edit")) {
        throw new WriteError(409, "the order no longer takes an edit");
      }
      const { order: after, edit } = await applyEdit(sp, row.orgId, editInput({ ...row, unitMinor: row.unitMinor.toString() }), now, { ...prepared.plan, order }, prepared.quote);
      if (edit.priceDifferenceMinor !== row.totalMinor) throw new WriteError(409, "the edit no longer costs what was charged");
      await recordPayment(sp, { eventId: `ppu:${row.id}`, now }, after, edit.id, row.totalMinor, { stripeObjectId: outcome.paymentId }, ACTOR, positiveMinor(await outstanding(sp, after)));
      await assessOrder(sp, row.orgId, order.id, now);
      return { editId: edit.id, orderLineId: prepared.plan.additions[0].id };
    });
    return { offer: await close({ status: "charged", providerPaymentId: outcome.paymentId, ...made }) };
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    logger.warn("post_purchase.charged_but_not_applied", { orgId: row.orgId, offerId: row.id, reason: error.message });
    return { offer: await close({ status: "failed", errorCode: "refund_due", providerPaymentId: outcome.paymentId }), refund: true };
  }
}

/**
 * A charge that comes back for a row another request already closed: the sweep expired it while this request was still asking Stripe, say.
 * The row's stock is gone and the order did not take the line, so a payment that succeeded and is not the row's own sale is marked
 * `refund_due` on the row (its status stays) and refunded. Anything else leaves the row as it stands.
 */
async function settleClosed(tx: Tx, row: PostPurchaseOffer, outcome: Exclude<Outcome, { kind: "unknown" }>): Promise<{ offer: PostPurchaseOffer; refund?: true }> {
  if (outcome.kind !== "succeeded") return { offer: row };
  if (row.status === "charged") {
    // One accept asks Stripe under one key, so its sale is this payment. Another one would be a second charge: a person has to look.
    if (row.providerPaymentId !== outcome.paymentId) logger.error("post_purchase.second_payment", new Error("a charged accept saw another payment"), { orgId: row.orgId, offerId: row.id, paymentId: outcome.paymentId });
    return { offer: row };
  }
  if (row.providerPaymentId === outcome.paymentId && row.errorCode === "refunded") return { offer: row };
  if (row.providerPaymentId === outcome.paymentId && row.errorCode === "refund_due") return { offer: row, refund: true };
  logger.warn("post_purchase.charged_after_close", { orgId: row.orgId, offerId: row.id, status: row.status, paymentId: outcome.paymentId });
  const [marked] = await tx.update(postPurchaseOffers).set({ providerPaymentId: outcome.paymentId, errorCode: "refund_due" })
    .where(and(eq(postPurchaseOffers.orgId, row.orgId), eq(postPurchaseOffers.id, row.id))).returning();
  return { offer: marked, refund: true };
}

/**
 * Gives back a charge the order could not take. `refund_due` stays on the row until Stripe has the refund, so a failed try is visible and
 * the sweep tries again under the same key; `refunded` is the end.
 */
async function refundCharge(db: Db, stripe: StripePort, row: PostPurchaseOffer): Promise<PostPurchaseOffer> {
  try {
    await stripe.createRefund({ payment_intent: row.providerPaymentId!, metadata: { org_id: row.orgId, post_purchase_offer_id: row.id } }, `ppu-refund:${row.id}`, STRIPE_CLIENT_CALL);
    const [after] = await db.update(postPurchaseOffers).set({ errorCode: "refunded" })
      .where(and(eq(postPurchaseOffers.orgId, row.orgId), eq(postPurchaseOffers.id, row.id), eq(postPurchaseOffers.errorCode, "refund_due"))).returning();
    return after ?? row;
  } catch (error) {
    logger.error("post_purchase.refund_failed", error, { orgId: row.orgId, offerId: row.id, paymentId: row.providerPaymentId });
    return row;
  }
}

async function finish(db: Db, row: PostPurchaseOffer, outcome: Outcome, prepared: Prepared | null, stripe: StripePort, now: Date): Promise<AcceptResult> {
  if (outcome.kind === "unknown") return { status: "pending", offer: row };
  const settled = await withTx(db, tx => settle(tx, row, outcome, prepared, now), { orgId: row.orgId });
  const offer = settled.refund ? await refundCharge(db, stripe, settled.offer) : settled.offer;
  return { status: offer.status, offer };
}

/**
 * Takes a one-click offer. `offer` is what the signed proof bound; nothing in it came from the browser. The same `idempotencyKey` on the same
 * order always answers with the same row: a second click never charges twice. `pending` means Stripe's answer is not known yet: send it again.
 */
export async function acceptPostPurchaseOffer(db: Db, deps: { stripe?: StripePort; tag: EnvironmentTag }, offer: AmendOffer, idempotencyKey: string, now = new Date()): Promise<AcceptResult> {
  if (!deps.stripe) return ineligible("unsupported_provider");
  const [known] = await db.select().from(postPurchaseOffers).where(and(
    eq(postPurchaseOffers.orgId, offer.orgId), eq(postPurchaseOffers.orderId, offer.orderId), eq(postPurchaseOffers.idempotencyKey, idempotencyKey)));
  if (known && known.status !== "pending") return { status: known.status, offer: known };
  const acceptId = known?.id ?? randomUUIDv7();
  const prepared = await prepare(db, deps.stripe, offer, acceptId, now, !known);
  if ("status" in prepared) {
    // A reserved accept whose order moved on: only Stripe knows whether it was charged, and its search is not current yet. The sweep closes it.
    return known ? { status: "pending", offer: known } : prepared;
  }
  let row = known;
  if (!row) {
    let reserved: AcceptResult;
    try {
      reserved = await withTx(db, tx => reserve(tx, offer, prepared, idempotencyKey, acceptId, now), { orgId: offer.orgId });
    } catch (error) {
      if (error instanceof WriteError && error.status === 409) return ineligible("out_of_stock");
      throw error;
    }
    if (reserved.status === "ineligible" || reserved.offer.id !== acceptId) return reserved;
    row = reserved.offer;
  }
  return finish(db, row, await charge(row, prepared, deps.tag), prepared, prepared.stripe, now);
}

/**
 * Closes the accepts nobody came back for (the request died between the reserve and the settle): from what Stripe holds under the accept's id.
 * A payment that succeeded is applied when the order still takes it and refunded when not; anything else ends the payment, gives the stock
 * back and marks the row `expired`. A row Stripe cannot be asked about stays `pending` for the next run. Then it asks again for the refunds
 * that failed (`refund_due`), under the same refund key, so a refund Stripe already made is not made twice.
 */
export async function sweepPostPurchaseOffers(db: Db, orgId: string, deps: { stripe?: StripePort; tag: EnvironmentTag }, now = new Date()): Promise<{ charged: number; expired: number; failed: number; refunded: number }> {
  const result = { charged: 0, expired: 0, failed: 0, refunded: 0 };
  if (!deps.stripe) return result;
  const t = postPurchaseOffers;
  // SKIP LOCKED: a row a request is settling now (settle holds it) is that request's, and two sweeps never take the same row.
  const stale = await withTx(db, tx => tx.select().from(t)
    .where(and(eq(t.orgId, orgId), eq(t.status, "pending"), lt(t.createdAt, new Date(now.getTime() - STALE_PENDING_MS))))
    .orderBy(asc(t.createdAt)).limit(50).for("update", { skipLocked: true }), { orgId });
  for (const row of stale) {
    try {
      const offer: AmendOffer = { ...row, unitMinor: row.unitMinor.toString() };
      const prepared = await prepare(db, deps.stripe, offer, row.id, now, false);
      const ready = "status" in prepared ? null : prepared;
      const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, row.orderId)));
      const stripe = ready?.stripe ?? await stripeOf(db, deps.stripe, order);
      const intent = await stripe.findPaymentIntent(row.id, STRIPE_CLIENT_CALL);
      let outcome: Outcome = { kind: "expired", code: "abandoned" };
      if (intent?.status === "succeeded") outcome = { kind: "succeeded", paymentId: intent.id };
      else if (intent?.status === "processing") outcome = { kind: "unknown" };
      else if (intent && intent.status !== "canceled") {
        await stripe.cancelPaymentIntent(intent.id, `ppu-cancel:${row.id}`, STRIPE_CLIENT_CALL);
        outcome = { kind: "expired", code: "abandoned", paymentId: intent.id };
      }
      const closed = await finish(db, row, outcome, ready, stripe, now);
      if (closed.status === "charged") result.charged++;
      else if (closed.status === "expired") result.expired++;
      else if (closed.status === "failed") result.failed++;
    } catch (error) {
      result.failed++;
      logger.error("post_purchase.sweep_failed", error, { orgId, offerId: row.id });
    }
  }
  // Whatever its status: a `failed` row the order could not take, or an `expired` one whose charge landed after it was closed. A refund
  // first tried in this run waits for the next one.
  const tried = new Set(stale.map(r => r.id));
  const owed = await withTx(db, tx => tx.select().from(t)
    .where(and(eq(t.orgId, orgId), eq(t.errorCode, "refund_due"), isNotNull(t.providerPaymentId)))
    .orderBy(asc(t.completedAt)).limit(50).for("update", { skipLocked: true }), { orgId });
  for (const row of owed.filter(r => !tried.has(r.id))) {
    try {
      const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, row.orderId)));
      const after = await refundCharge(db, await stripeOf(db, deps.stripe, order), row);
      if (after.errorCode === "refunded") result.refunded++;
      else result.failed++;
    } catch (error) {
      result.failed++;
      logger.error("post_purchase.sweep_refund_failed", error, { orgId, offerId: row.id });
    }
  }
  return result;
}

/** The accepts on an order, oldest first: the admin's read-only audit view. */
export async function listPostPurchaseOffers(db: Db | Tx, orgId: string, orderId: string) {
  const rows = await offersOf(db, orgId, orderId).orderBy(asc(postPurchaseOffers.id));
  return rows.map(r => ({
    id: r.id, orderId: r.orderId, checkoutId: r.checkoutId, blockId: r.blockId, variantId: r.variantId, quantity: r.quantity,
    idempotencyKey: r.idempotencyKey,
    unitMinor: r.unitMinor.toString(), taxMinor: r.taxMinor.toString(), totalMinor: r.totalMinor.toString(), currency: r.currency,
    status: r.status, provider: r.provider, providerPaymentId: r.providerPaymentId, orderLineId: r.orderLineId, editId: r.editId,
    errorCode: r.errorCode, createdAt: r.createdAt, completedAt: r.completedAt,
  }));
}
