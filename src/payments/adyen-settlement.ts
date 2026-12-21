// What a verified, stored Adyen receipt does to the shop's records (ADR §6, P3B). The replay worker (src/ops/provider-replay-worker.ts) holds
// the receipt's fenced lease and row lock and calls applyAdyenReceipt inside the transaction that then marks it processed, so an effect and its
// receipt commit together or not at all. Nothing here calls Adyen: every fact comes from the signed tuple the webhook verified.
//
//   payment  paid (CAPTURE, or AUTHORISATION with authoritative capture evidence) places and settles the checkout's order, or a MIT cycle;
//            authorized records the PSP reference on the checkout, which then keeps its stock hold; a failed capture flags the order for review;
//            voided (CANCELLATION) releases the uncaptured checkout or cancels the uncaptured order
//   refund   one cm__refunds row per Adyen refund reference, succeeded or failed; a failure flags the order
//   dispute  src/checkout/disputes.ts applyProviderDispute: one row, at most one loss booking, review after a reversal of a booked loss
//
// A receipt whose parent (checkout, order, claim) does not exist yet throws, so the worker retries it later and dead-letters it after its last
// attempt, where ops health shows it.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNotNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { recordCheckoutDecline } from "../checkout/payment-attempts.ts";
import { applyProviderDispute } from "../checkout/disputes.ts";
import { ensureOrder, settlePayment } from "../checkout/orders.ts";
import { releaseCheckout } from "../checkout/release.ts";
import type { Tx } from "../db/client.ts";
import {
  carts, checkouts, orders, paymentTransactions, providerEvents, providerOperations, refunds,
  subscriptionCycleChargeAttempts as retries, subscriptionCycleCharges as claims,
} from "../db/schema.ts";
import { minorAsNumber, subtractMinor, sumMinor } from "../money/money.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { queueRefundCreated } from "../orders/refund-webhook.ts";
import { logger } from "../ops/log.ts";
import { settlePaidMitClaim } from "../subscriptions/mit-scheduler.ts";
import { taxColumns } from "../tax/operations.ts";
import { adyenReference } from "./adyen-adapter.ts";
import { adyenAuthorizationDeadline, normalizeAdyenEvent, type AdyenNormalizedEvent, type AdyenStoredEvent } from "./adyen-webhooks.ts";
import type { Payment, Route } from "./port.ts";

/** Thrown when the receipt's parent is not there yet: the worker retries it. */
export class AdyenParentMissing extends Error {
  constructor() { super("unknown_order"); }
}

type Owned = typeof checkouts | typeof orders | typeof refunds;
const onRoute = (table: Owned, route: Route) => and(eq(table.orgId, route.orgId), eq(table.paymentProvider, "adyen"),
  eq(table.providerAccountId, route.accountId), eq(table.merchantAccountId, route.merchantAccountId));

/**
 * Apply one stored receipt. `receivedAt` orders a receipt whose eventDate was implausible: an unsigned timestamp never orders effects then.
 * Returns the normalized kind it applied, for the caller's log.
 */
export async function applyAdyenReceipt(tx: Tx, route: Route, receipt: { eventId: string; payload: AdyenStoredEvent; receivedAt: Date }, now: Date) {
  const stored = receipt.payload;
  const mit = stored.eventCode === "AUTHORISATION" && stored.success ? await mitClaimOf(tx, route, stored.merchantReference) : undefined;
  const autoCaptured = stored.eventCode === "AUTHORISATION" && stored.success && (mit !== undefined || await confirmedSession(tx, route, stored.sessionId, "create_session"));
  const event = normalizeAdyenEvent(route, receipt.eventId, stored, { autoCaptured, receivedAt: receipt.receivedAt });
  // An implausible eventDate is outside the signature: order this fact by when it was received instead.
  if (stored.requiresReread) event.occurredAt = receipt.receivedAt.toISOString();
  switch (event.kind) {
    case "payment":
      await applyPayment(tx, event, stored, mit, now);
      break;
    case "refund":
      await applyRefund(tx, event, now);
      break;
    case "dispute":
      if (event.id !== event.providerDisputeId || event.paymentId !== event.providerPaymentId) throw new Error("Adyen dispute mismatch");
      if (await applyProviderDispute(tx, event, now) === "unknown_order") throw new AdyenParentMissing();
      break;
    case "ignored":
      break;
  }
  return event.kind;
}

/** Our own confirmed auto-capture session request (src/payments/adyen-adapter.ts sends captureDelayHours 0): Adyen captures at authorisation. */
async function confirmedSession(tx: Tx, route: Route, sessionId: string | null, operation: "create_session" | "create_session_manual", reference?: string | null) {
  if (!sessionId) return false;
  const [op] = await tx.select({ key: providerOperations.operationKey }).from(providerOperations).where(and(
    eq(providerOperations.orgId, route.orgId), eq(providerOperations.paymentProvider, "adyen"),
    eq(providerOperations.providerAccountId, route.accountId), eq(providerOperations.merchantAccountId, route.merchantAccountId),
    eq(providerOperations.operation, operation), eq(providerOperations.state, "confirmed"), eq(providerOperations.remoteId, sessionId))).limit(1);
  return Boolean(op && (operation === "create_session" || adyenReference(op.key) === reference));
}

/**
 * The MIT cycle whose current attempt sent this reference (ContAuth `reference`, src/subscriptions/mit-scheduler.ts attemptKey): the key itself,
 * or `cm-` and its SHA-256 hex for a key Adyen could not carry unescaped (adyen-adapter.ts adyenReference).
 */
async function mitClaimOf(tx: Tx, route: Route, reference: string | null) {
  if (!reference) return undefined;
  const sent = (key: SQL | AnyColumn) => sql`(${key} = ${reference} or 'cm-' || encode(sha256(convert_to(${key}, 'UTF8')), 'hex') = ${reference})`;
  const found = await tx.select({ id: claims.id, fence: claims.claimFence, snapshotId: claims.snapshotId }).from(claims).where(and(
    eq(claims.orgId, route.orgId), eq(claims.paymentProvider, "adyen"), eq(claims.providerAccountId, route.accountId),
    eq(claims.merchantAccountId, route.merchantAccountId),
    or(and(eq(claims.attemptNumber, 0), sent(claims.idempotencyKey)), sql`exists (select from ${retries} r where r.org_id = ${claims.orgId}
      and r.claim_id = ${claims.id} and r.attempt_number = ${claims.attemptNumber} and ${sent(sql`r.idempotency_key`)})`))).limit(2);
  if (found.length > 1) throw new Error("Ambiguous Adyen MIT claim");
  return found[0];
}

type PaymentEvent = Extract<AdyenNormalizedEvent, { kind: "payment" }>;

async function applyPayment(tx: Tx, event: PaymentEvent, stored: AdyenStoredEvent, mit: Awaited<ReturnType<typeof mitClaimOf>>, now: Date) {
  const { route, payment } = event;
  const psp = payment.paymentId;
  if (!psp || psp !== event.providerPaymentId) throw new Error("Invalid Adyen payment");
  const ctx = { orgId: route.orgId, route, eventId: `adyen:${event.eventId}`, now };
  const [order] = await tx.select().from(orders).where(and(onRoute(orders, route), eq(orders.providerPaymentId, psp))).for("update");
  const sessionId = payment.sessionId ?? await authorisedSessionOf(tx, route, psp);
  const checkout = order ? undefined : await checkoutOf(tx, route, sessionId, psp);

  if (order && order.captureMethod !== "automatic" && order.financialStatus === "authorized" &&
      (payment.state === "paid" || payment.state === "voided" || event.review === "capture_failed")) {
    const { settleManualOperation } = await import("../orders/capture.ts");
    await settleManualOperation(tx, order, psp, payment.state === "paid" || payment.state === "voided" ? payment.state : "declined", payment.amount, now, payment.chargeId);
    return;
  }
  if (event.review === "capture_failed") {
    if (order) {
      const prefix = `Adyen capture of payment ${psp} `;
      await editFlag(tx, order, (current) => withSegment(current, prefix, `${prefix}failed: review, then capture again or void`), now);
    } else if (!checkout) throw new AdyenParentMissing();
    // The authorisation still holds the checkout's stock (release.ts): nothing settles until a capture succeeds or a person voids it.
    logger.warn("payments.adyen.capture_failed", { orgId: route.orgId, provider: "adyen", ordered: Boolean(order) });
    return;
  }

  switch (payment.state) {
    case "paid": {
      if (order) {
        if (order.capturedMinor > 0n) return;
        if (order.captureMethod !== "automatic") throw new Error("Adyen capture contradicts authorization state");
        await settlePayment(tx, ctx, order.id, { sessionId: order.providerSessionId!, paymentIntent: psp }, payment.amount.minor, "succeeded", payment.amount.currency);
        return;
      }
      if (checkout) return settleAdyenCheckout(tx, route, checkout, { ...payment, sessionId: checkout.providerSessionId }, ctx.eventId, now);
      if (mit) {
        await settlePaidMitClaim(tx, route.orgId, mit.id, mit.fence, route, { ...payment, checkoutId: mit.snapshotId ?? "" }, now);
        return;
      }
      throw new AdyenParentMissing();
    }
    case "authorized": {
      if (order) return;
      if (!checkout) throw new AdyenParentMissing();
      if (checkout.captureMethod !== "automatic") {
        if (stored.eventCode !== "AUTHORISATION" || !stored.success ||
            !await confirmedSession(tx, route, sessionId, "create_session_manual", stored.merchantReference)) throw new Error("Unverified manual session");
        const authorizationExpiresAt = adyenAuthorizationDeadline(stored.eventDate, now);
        if (!authorizationExpiresAt) throw new Error("Missing or invalid Adyen authorization date");
        return settleAdyenCheckout(tx, route, checkout, { ...payment, sessionId, authorizationExpiresAt }, ctx.eventId, now);
      }
      if (checkout.providerPaymentId === psp) return;
      // The session's one authorisation: record it, and the checkout keeps its stock hold until CAPTURE or CANCELLATION.
      const [held] = await tx.update(checkouts).set({ providerPaymentId: psp, version: sql`${checkouts.version} + 1` }).where(and(
        onRoute(checkouts, route), eq(checkouts.id, checkout.id), eq(checkouts.status, "open"), sql`${checkouts.providerPaymentId} is null`)).returning({ id: checkouts.id });
      if (!held) throw new Error("Adyen authorisation does not match checkout");
      return;
    }
    case "declined": {
      // A refused authorisation takes no money. The Drop-in session stays usable for another attempt; an order already placed is reviewed.
      if (order) {
        const prefix = `Adyen refused payment ${psp} `;
        await editFlag(tx, order, (current) => withSegment(current, prefix, `${prefix}after the order was placed: review`), now);
      }
      const checkoutId = checkout?.id ?? order?.checkoutId;
      if (checkoutId) await recordCheckoutDecline(tx, route, {
        checkoutId, orderId: order?.id, paymentId: psp, code: stored.refusalReasonCode ?? "other", amount: payment.amount, now,
      });
      logger.info("payments.adyen.declined", { orgId: route.orgId, provider: "adyen", refusalReasonCode: stored.refusalReasonCode });
      return;
    }
    case "voided": {
      if (order) {
        if (order.financialStatus === "voided") return;
        if (order.capturedMinor > 0n) {
          const prefix = `Adyen cancelled payment ${psp} `;
          await editFlag(tx, order, (current) => withSegment(current, prefix, `${prefix}after capture: reconcile manually`), now);
          return;
        }
        await settlePayment(tx, ctx, order.id, { sessionId: order.providerSessionId!, paymentIntent: psp }, payment.amount.minor, "failed", payment.amount.currency);
        return;
      }
      if (!checkout || checkout.providerPaymentId !== psp) throw new AdyenParentMissing();
      await releaseCheckout(tx, route.orgId, checkout.id, undefined, undefined, psp);
      return;
    }
    default:
      throw new Error("Unsupported Adyen payment state");
  }
}

/** A CAPTURE or CANCELLATION names the payment only: its session is the one its own verified, successful AUTHORISATION receipt named. */
async function authorisedSessionOf(tx: Tx, route: Route, psp: string): Promise<string | null> {
  const found = await tx.select({ sessionId: sql<string | null>`${providerEvents.payload}->>'sessionId'` }).from(providerEvents).where(and(
    eq(providerEvents.orgId, route.orgId), eq(providerEvents.provider, "adyen"), eq(providerEvents.type, "AUTHORISATION"),
    eq(providerEvents.providerAccountId, route.accountId), eq(providerEvents.merchantAccountId, route.merchantAccountId),
    eq(providerEvents.providerPaymentId, psp), sql`(${providerEvents.payload}->>'success')::boolean`,
    isNotNull(sql`${providerEvents.payload}->>'sessionId'`))).limit(2);
  const sessions = new Set(found.map((r) => r.sessionId));
  if (sessions.size > 1) throw new Error("Ambiguous Adyen authorisation");
  return found[0]?.sessionId ?? null;
}

/** The checkout on this route whose session or recorded PSP reference this is. Two different answers are a fault, never a guess. */
async function checkoutOf(tx: Tx, route: Route, sessionId: string | null, psp: string) {
  const found = await tx.select().from(checkouts).where(and(onRoute(checkouts, route), eq(checkouts.mode, "payment"),
    or(sessionId ? eq(checkouts.providerSessionId, sessionId) : undefined, eq(checkouts.providerPaymentId, psp)))).limit(2);
  if (found.length > 1) throw new Error("Ambiguous Adyen checkout");
  const [row] = found;
  if (row && ((sessionId && row.providerSessionId !== sessionId) || (row.providerPaymentId && row.providerPaymentId !== psp))) {
    throw new Error("Adyen payment does not match checkout");
  }
  return row;
}

/**
 * Place and settle the order of a paid Adyen checkout, in this transaction: payment_provider adyen with its route, provider session, PSP reference
 * and amount, and no Stripe identity (stripe_checkout_session_id and stripe_amount_total_minor stay null). Idempotent: a second call settles nothing.
 */
export async function settleAdyenCheckout(tx: Tx, route: Route, checkout: typeof checkouts.$inferSelect, payment: Payment, eventId: string, now: Date) {
  const { orgId } = route;
  const { paymentId, sessionId, amount } = payment;
  if (route.paymentProvider !== "adyen" || (payment.state !== "paid" && payment.state !== "authorized") || !sessionId || !paymentId) throw new Error("Missing Adyen identity");
  if (checkout.totalMinor === null || amount.currency !== checkout.currency || !Number.isSafeInteger(minorAsNumber(amount.minor))) {
    throw new Error("Adyen payment does not match checkout");
  }
  const [cart] = await tx.select({ email: carts.buyerEmail }).from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, checkout.cartId)));
  const ctx = { orgId, route, eventId, now };
  const placed = await ensureOrder(tx, ctx, {
    id: sessionId, client_reference_id: checkout.id, metadata: { org_id: orgId }, payment_intent: paymentId,
    payment_status: payment.state === "authorized" ? "unpaid" : "paid", authorizationExpiresAt: payment.authorizationExpiresAt,
    customer_email: cart?.email ?? null, customer_details: null,
    amount_total: minorAsNumber(amount.minor), currency: amount.currency, charge_id: payment.chargeId,
  }, { livemode: route.live, settledBy: true });
  if (!placed) throw new Error("Missing Adyen checkout");
  if (!placed.created && payment.state === "paid") await settlePayment(tx, ctx, placed.order.id, { sessionId, paymentIntent: paymentId }, amount.minor, "succeeded", amount.currency);
}

type RefundEvent = Extract<AdyenNormalizedEvent, { kind: "refund" }>;

async function applyRefund(tx: Tx, event: RefundEvent, now: Date) {
  const { route, refund, eventId } = event;
  const { orgId, accountId: providerAccountId, merchantAccountId } = route;
  const { id, paymentId, amount, status } = refund;
  if (id !== event.providerRefundId || paymentId !== event.providerPaymentId || (status !== "succeeded" && status !== "failed")) throw new Error("Adyen refund mismatch");
  const [order] = await tx.select().from(orders).where(and(onRoute(orders, route), eq(orders.providerPaymentId, paymentId))).for("update");
  // The refund of a payment whose order is not placed yet waits for it.
  if (!order) throw new AdyenParentMissing();
  const [prior] = await tx.select().from(refunds).where(and(onRoute(refunds, route), eq(refunds.providerRefundId, id))).for("update");
  if (order.currency !== amount.currency || (prior && (prior.orderId !== order.id || prior.amountMinor !== amount.minor || prior.providerPaymentId !== paymentId))) {
    throw new Error("Adyen refund mismatch");
  }
  // A failure after a success returns the credit; a late success never revives a failed refund.
  if (prior?.status === "failed" || prior?.status === status) return;
  const refundedMinor = status === "succeeded" ? sumMinor([order.refundedMinor, amount.minor])
    : prior?.status === "succeeded" ? subtractMinor(order.refundedMinor, amount.minor) : order.refundedMinor;
  if (refundedMinor < 0n || refundedMinor > order.capturedMinor) throw new Error("Adyen refund outside the captured amount");

  const identity = { orgId, orderId: order.id, providerAccountId, merchantAccountId, providerPaymentId: paymentId };
  const [row] = prior
    ? await tx.update(refunds).set({ status, version: sql`${refunds.version} + 1` }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, prior.id))).returning()
    : await tx.insert(refunds).values({ ...identity, ...taxColumns(order), id: randomUUIDv7(), paymentProvider: "adyen",
      providerRefundId: id, status, amountMinor: amount.minor, createdAt: now }).returning();
  await tx.insert(paymentTransactions).values({
    ...identity, id: randomUUIDv7(), provider: "adyen", providerObjectId: id, providerEventId: `adyen:${eventId}`, stripeObjectId: null,
    kind: "refund", status, amountMinor: amount.minor, currency: order.currency, providerCurrency: amount.currency, createdAt: now,
  });
  const prefix = `Adyen refund ${id} `;
  const financialStatus = refundedMinor === 0n ? "paid" : refundedMinor === order.capturedMinor ? "refunded" : "partially_refunded";
  await tx.update(orders).set({
    refundedMinor, updatedAt: now, version: sql`${orders.version} + 1`,
    ...(["paid", "partially_refunded", "refunded"].includes(order.financialStatus) ? { financialStatus } : {}),
    ...(status === "failed" ? { attentionReason: withSegment(order.attentionReason, prefix, `${prefix}failed: the shopper was not credited. Reconcile manually.`) } : {}),
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  if (!prior && status === "succeeded") await queueRefundCreated(tx, order, { id: row.id, rows: [row] });
}
