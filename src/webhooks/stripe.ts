// POST /webhooks/stripe/:orgId. The URL names the org, and that org's signing secret proves the request came
// from Stripe. Each event is stored once in cm__provider_events and processed once: `processed_at` is the gate,
// not the row's existence, so a delivery that failed halfway is processed again when Stripe retries it.
import { isFraudProvider, receiveFraudWebhook } from "./fraud.ts";
import { settlementTax } from "../tax/operations.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { CheckoutDeps } from "../checkout/config.ts";
import { applyDispute, disputedOrder } from "../checkout/disputes.ts";
import type { DisputeObject } from "../checkout/disputes.ts";
import { applyEarlyRefunds, applyRefund, applyRefundUpdate, chargeIsOurs, checkoutIdOf, ensureOrder, lockCartOf, lockCheckoutCustomers, noteCharge, paymentIntentCheckoutIdOf, paymentIntentOf, requestSiblingClosureIfPaid, sessionBuyerEmail, sessionSettlement, settlePayment } from "../checkout/orders.ts";
import { CLOSE_BUDGET_MS, closeWithinBudget } from "../checkout/close.ts";
import { dropCoupon } from "../checkout/coupon.ts";
import { afterEvent } from "../checkout/tax-sale.ts";
import type { ChargeLike, EventCtx, RefundLike, RefundObject, SessionLike } from "../checkout/orders.ts";
import { foreignTag } from "../checkout/environment.ts";
import { applyPaymentFailed } from "../checkout/payment-attempts.ts";
import type { PaymentIntentLike } from "../checkout/payment-attempts.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { receiveAdyenWebhook, receiveBraintreeWebhook, receiveNmiWebhook, receiveAuthorizeNetWebhook, stripeVerifier } from "./payments.ts";
import { assertStripeRoute, normalizeStripeEvent, stripeConnection, stripeReferences } from "../payments/events.ts";
import { authorizationDeadline, type Route } from "../payments/port.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type Stripe from "stripe";
import type { StripeEvent, StripePort } from "../checkout/stripe.ts";
import { lockFailure, lockHolders } from "../customer/holders.ts";
import { recordOrderCommit } from "../checkout/order-timing.ts";
import { appendServerTiming, serverTimingEnabled } from "../ops/server-timing.ts";
import { withReadOnlyOrgTx, withTx } from "../db/client.ts";
import { preallocateCheckoutOrderCounters, preallocateRenewalOrderCounters, withPreallocatedOrder, type OrderCounters } from "../db/shop-counters.ts";
import { applyPayoutEvent } from "../finance/sync.ts";
import type { Db, Tx } from "../db/client.ts";
import { checkouts, orderEdits, orderLines, orderPaymentSchedules, orders, products, providerEvents, returnSettlements, shops } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { deliverWebhooksInBackground, type EventsConfig } from "../events/webhooks.ts";
import { readBoundedBytes } from "../http/body.ts";
import { log, logger, setOrgId } from "../ops/log.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, servesShop } from "../ops/payments-shop.ts";
import { scheduleIdOf, settleBalanceIntent, settleBalanceWebhook } from "../orders/deferred-balance.ts";
import { draftOrderIdOf, settleDraftPayment } from "../orders/draft-payment.ts";
import { editIdOf, settleEditPayment } from "../orders/edit-balance.ts";
import { fromStripeAmount, money } from "../money/money.ts";
import { settleManualOperation } from "../orders/capture.ts";
import { orderOfPaymentIntent } from "../orders/payment-intents.ts";
import { voidCardsForHold } from "../giftcards/products.ts";
import { processPaidOrder } from "../orders/processing.ts";
import { assessOrder, hasStripeRiskResult, lockChargeAssessment } from "../orders/risk.ts";
import { returnSettlementIdOf, returnSettlementIdOfIntent, settleExchangeIntent, settleExchangeWebhook } from "../returns/exchange.ts";
import { byokPaymentsFor, connectStripePort, paymentsFor } from "../shop/payments.ts";
import { registerPayPalWebhooks } from "./paypal.ts";
import { registerConnectWebhooks } from "./stripe-connect.ts";
import { readCheckoutSettings } from "../shop/preferences.ts";
import { resolveStripeWebhookShop, routedShopOf } from "../shop/resolve.ts";
import { drainStripeEvents } from "../ops/stripe-replay-worker.ts";
import { trackBackgroundDelivery } from "./outbox.ts";
import { detachSpentDiscounts } from "../subscriptions/discounts.ts";
import { settleOrphanSubscription } from "../subscriptions/drafts.ts";
import { applyInvoiceChallenged, applyInvoiceFailed, applyInvoicePaid, applySubscriptionEvent, invoiceCandidateIntent, invoiceMetadata, invoicePaymentIntent, invoiceSubscription, lockContractCustomer, prepareSubscriptionEvent } from "../subscriptions/webhooks.ts";
import type { InvoiceLike } from "../subscriptions/webhooks.ts";
import type { SubscriptionLike } from "../subscriptions/contracts.ts";
import { syncCheckoutContract } from "../subscriptions/contract-create.ts";
import { PAYMENT_METHOD_EVENTS, applyPaymentMethodEvent, paymentMethodStranger, readSavedCard } from "../subscriptions/payment-methods.ts";
import type { SubscriptionSession } from "../subscriptions/contract-create.ts";

/** `ignored`: the event names another environment or host (see checkout/environment.ts) and nothing here owns it; it is stored, marked processed, with the reason in last_error. */
export type Receipt = "processed" | "duplicate" | "ignored";

export type EventHints = { route?: Route | null; leaseToken?: string | (() => Promise<string>); refundOwned?: boolean | null; recovery?: boolean; replay?: boolean; stripe?: StripePort };
/**
 * Stripe's subscription as it is now, with the time Stripe answered by its own clock (the clock that dates its events):
 * the Date header of the answer. The Node client's raw response has plain headers; the fetch client's has a Headers.
 */
export const subscriptionReader = (stripe: StripePort, options = STRIPE_CLIENT_CALL) => (async (id: string): Promise<SubscriptionLike> => {
  const sub = (await stripe.retrieveSubscription(id, options)) as Partial<Stripe.Response<Stripe.Subscription>>;
  const headers = sub.lastResponse?.headers as Record<string, string> | Headers | undefined;
  const date = Date.parse((headers instanceof Headers ? headers.get("date") : headers?.date) ?? "");
  return { ...(sub as unknown as SubscriptionLike), archway_read_at: Number.isNaN(date) ? undefined : date / 1000 };
});

/** The fetched card stays out of the event stored for replay. A missing optional read must not prevent an order. */
async function prepareSession(stripe: StripePort, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  const session = event.data.object as unknown as SubscriptionSession;
  const id = paymentIntentOf(session.subscription);
  if (session.mode !== "subscription" || !id || !stripe.retrievePaymentMethod) return event;
  try {
    const expanded = typeof session.subscription === "object" && session.subscription && "default_payment_method" in session.subscription
      ? session.subscription as SubscriptionLike : undefined;
    const sub = session.archway_subscription ?? expanded ?? await subscriptionReader(stripe, { timeoutMs: 2_000, retries: 0 })(id);
    if (sub.id !== id || (sub.metadata?.org_id && sub.metadata.org_id !== orgId)
      || (session.customer && sub.customer && paymentIntentOf(sub.customer) !== paymentIntentOf(session.customer))) return event;
    const pm = await readSavedCard(stripe, orgId, sub.default_payment_method);
    const object = { ...session, archway_subscription: sub, archway_payment_method: pm };
    return { ...event, data: { ...event.data, object } } as unknown as StripeEvent;
  } catch {
    logger.warn("stripe.subscription.read_failed", { orgId, eventId: event.id });
    return event;
  }
}

async function prepareAuthorization(db: Db, stripe: StripePort, route: Route, event: StripeEvent): Promise<StripeEvent> {
  const intentEvent = event.type === "payment_intent.amount_capturable_updated";
  if (!intentEvent && (event.type !== "checkout.session.completed" || event.data.object.payment_status !== "unpaid")) return event;
  const { orgId } = route;
  const checkoutId = checkoutIdOf(orgId, event.data.object as unknown as SessionLike);
  if (!checkoutId) return event;
  const [checkout] = await db.select({
    paymentProvider: checkouts.paymentProvider, providerAccountId: checkouts.providerAccountId, merchantAccountId: checkouts.merchantAccountId,
    sessionId: checkouts.providerSessionId, createdAt: checkouts.createdAt, status: checkouts.status,
  }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), ne(checkouts.captureMethod, "automatic")));
  if (!checkout || checkout.status === "completed") return event;
  await assertStripeRoute(db, orgId, checkout, route);
  if (!checkout.sessionId || route.live !== event.livemode) throw new Error("Missing matching Stripe checkout session");
  const client = stripe.forRoute?.(route) ?? stripe;
  const session = intentEvent ? await client.retrieveSession(checkout.sessionId, STRIPE_CLIENT_CALL) : event.data.object as Stripe.Checkout.Session;
  const id = paymentIntentOf(session.payment_intent);
  if (!id || session.id !== checkout.sessionId || session.status !== "complete" || session.payment_status !== "unpaid" ||
      (intentEvent && (event.data.object.id !== id || session.livemode !== route.live)) ||
      checkoutIdOf(orgId, session as SessionLike) !== checkoutId || !session.amount_total || !session.currency) {
    throw new Error("Stripe session does not match this authorization");
  }
  const pi = await client.retrievePaymentIntent(id, STRIPE_CLIENT_CALL);
  if (pi.id !== id || pi.livemode !== route.live || pi.metadata.org_id !== orgId || pi.metadata.checkout_id !== checkoutId ||
      pi.status !== "requires_capture" || pi.amount !== session.amount_total || pi.amount_capturable !== session.amount_total ||
      pi.currency !== session.currency || (pi.amount_received ?? 0) !== 0) {
    throw new Error("Stripe authorization does not match this session");
  }
  const created = pi.created === undefined ? checkout.createdAt : new Date(pi.created * 1000);
  const authorizationExpiresAt = pi.capture_before === undefined ? authorizationDeadline(created) : new Date(pi.capture_before * 1000);
  const candidate = { ...event, type: "checkout.session.completed", data: {
    object: { ...session, authorizationExpiresAt, charge_id: pi.latest_charge },
  } } as unknown as StripeEvent;
  return intentEvent ? withLineItems(client, orgId, candidate) : candidate;
}

type PreparedHints = Omit<EventHints, "stripe"> & {
  subscription?: Awaited<ReturnType<typeof prepareSubscriptionEvent>>;
  markProcessed: () => Promise<void>;
};

/**
 * The number and legacy ids of the order an event may make, taken before its transaction opens (src/db/shop-counters.ts), so the transaction
 * holds no counter lock: a cart's paid session (not an order edit's, a draft's or an exchange's payment link) and a renewal's invoice. Null
 * for any other event, and when the order exists already (a redelivery); the transaction then takes what it needs from the counter row.
 */
async function preallocateOrder(db: Db, orgId: string, event: StripeEvent): Promise<OrderCounters | null> {
  if (canCreateCheckoutOrder(event)) {
    const session = event.data.object as unknown as SessionLike;
    const checkoutId = checkoutIdOf(orgId, session);
    if (!checkoutId || editIdOf(orgId, session) || draftOrderIdOf(orgId, session) || returnSettlementIdOf(orgId, session) || scheduleIdOf(orgId, session)) return null;
    return preallocateCheckoutOrderCounters(db, orgId, checkoutId);
  }
  if (event.type === "invoice.paid") {
    const invoice = event.data.object as unknown as InvoiceLike;
    if (invoice.billing_reason !== "subscription_cycle" || !invoiceSubscription(invoice) || invoiceMetadata(invoice).org_id !== orgId) return null;
    return preallocateRenewalOrderCounters(db, orgId, invoice.id);
  }
  return null;
}

async function handleEvent(tx: Tx, ctx: EventCtx, event: StripeEvent, hints: PreparedHints): Promise<string | undefined> {
  const { orgId } = ctx;
  // Give settlement and Radar for the same payment a commit order. Without this lock each could miss the other's uncommitted row.
  const intent = event.type === "invoice.paid" ? invoiceCandidateIntent(event.data.object as unknown as InvoiceLike)
    : event.type === "charge.succeeded" || event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded"
      ? paymentIntentOf((event.data.object as unknown as ChargeLike).payment_intent) : null;
  if (intent) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`stripe-risk:${orgId}:${intent}`}, 0))`);
  switch (event.type) {
    case "checkout.session.completed": {
      if (await settleEditPayment(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // an order edit's payment link
      if (await settleDraftPayment(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // a draft order's payment link, not a cart's checkout
      if (await settleExchangeWebhook(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // an exchange return's payment link
      if (await settleBalanceWebhook(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // a pre-order balance's payment link
      const result = await ensureOrder(tx, ctx, event.data.object as unknown as SessionLike, {
        livemode: event.livemode, beforeFinalStock: hints.markProcessed,
      });
      return result?.created ? result.order.id : undefined;
    }
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const session = event.data.object as unknown as SessionLike;
      if (await settleEditPayment(tx, ctx, event.type, session)) return;
      if (await settleDraftPayment(tx, ctx, event.type, session)) return;
      if (await settleExchangeWebhook(tx, ctx, event.type, session)) return;
      if (await settleBalanceWebhook(tx, ctx, event.type, session)) return;
      // Events can arrive in any order: the settlement may be the first this server hears of the session.
      const result = await ensureOrder(tx, ctx, session, { settledBy: true, livemode: event.livemode, recovery: hints.recovery });
      if (!result) return;
      // ensureOrder holds the cart lock. A failed payment may have voided the order while recovery was reading Stripe.
      if (hints.recovery && !result.created && (result.order.status === "cancelled" || result.order.financialStatus !== "pending")) return;
      const outcome = event.type === "checkout.session.async_payment_succeeded" ? "succeeded" : "failed";
      const payment = sessionSettlement(session);
      const riskAssessed = await settlePayment(tx, ctx, result.order.id, payment, BigInt(session.amount_total ?? 0), outcome, session.currency ?? null, !(hints.recovery && result.created));
      // A recovery that settles an order the webhook made: its contract takes the subscription's state with the payment (a new order's contract
      // took it when it was made, in attachContract).
      const sub = (session as SubscriptionSession).archway_subscription;
      if (sub && !result.created && result.order.checkoutId) await syncCheckoutContract(tx, orgId, result.order.checkoutId, sub, ctx.now, (session as SubscriptionSession).archway_payment_method);
      if (outcome === "succeeded") await requestSiblingClosureIfPaid(tx, ctx, result.order.id);
      if ((result.created || outcome === "succeeded") && !riskAssessed) await assessOrder(tx, orgId, result.order.id, new Date());
      if (outcome === "succeeded" && payment.paymentIntent) await applyEarlyRefunds(tx, orgId, payment.paymentIntent, event.livemode);
      return result.created ? result.order.id : undefined;
    }
    case "payment_intent.canceled":
    case "payment_intent.succeeded": {
      const intent = event.data.object;
      const order = await orderOfPaymentIntent(tx, orgId, intent.id, true);
      if (order?.financialStatus === "authorized" && order.providerPaymentId === intent.id) {
        if (!ctx.route || ctx.route.live !== event.livemode || intent.metadata.org_id !== orgId ||
            intent.metadata.checkout_id !== order.checkoutId || intent.currency.toUpperCase() !== order.currency ||
            (event.type !== "payment_intent.canceled" && fromStripeAmount(intent.amount, intent.currency) !== order.authorizedMinor)) throw new Error("Stripe authorization mismatch");
        await assertStripeRoute(tx, orgId, order, ctx.route);
        if (event.type === "payment_intent.canceled" && intent.status === "canceled" && intent.amount_received === 0) {
          const amount = money(fromStripeAmount(intent.amount, intent.currency), intent.currency);
          await settleManualOperation(tx, order, intent.id, "voided", amount, new Date());
        } else if (event.type === "payment_intent.succeeded" && intent.status === "succeeded" && intent.amount_capturable === 0) {
          const amount = money(fromStripeAmount(intent.amount_received, intent.currency), intent.currency);
          await settleManualOperation(tx, order, intent.id, "paid", amount, ctx.now, paymentIntentOf(intent.latest_charge));
        } else throw new Error("Stripe authorization outcome mismatch");
        return;
      }
      if (await settleBalanceIntent(tx, ctx, event.type, event.data.object as unknown as PaymentIntentLike)) return; // a pre-order balance's charge
      await settleExchangeIntent(tx, ctx, event.type, event.data.object as unknown as PaymentIntentLike);
      return;
    }
    case "payment_intent.payment_failed":
      if (await settleBalanceIntent(tx, ctx, event.type, event.data.object as unknown as PaymentIntentLike)) return; // a pre-order balance's charge
      if (await settleExchangeIntent(tx, ctx, event.type, event.data.object as unknown as PaymentIntentLike)) return; // an exchange charge
      // A declined card does not end the checkout (the shopper retries on the same session), so this records the attempt and releases nothing
      // unless Stripe has cancelled the payment intent (src/checkout/payment-attempts.ts).
      await applyPaymentFailed(tx, ctx, event.data.object as unknown as PaymentIntentLike);
      return;
    case "checkout.session.expired": {
      if (await settleExchangeWebhook(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // an exchange return's payment link
      if (await settleBalanceWebhook(tx, ctx, event.type, event.data.object as unknown as SessionLike)) return; // a pre-order balance's payment link
      const checkoutId = checkoutIdOf(orgId, event.data.object as unknown as SessionLike);
      // Cart row first, as everywhere, so this cannot deadlock with the order the same session's `completed` makes.
      if (checkoutId && (await lockCartOf(tx, orgId, checkoutId))) await releaseCheckout(tx, orgId, checkoutId, {
        stripeSessionId: event.data.object.id,
        route: ctx.route ? { paymentProvider: "stripe", providerAccountId: ctx.route.accountId, merchantAccountId: ctx.route.merchantAccountId } : undefined,
      });
      return;
    }
    case "charge.succeeded":
    case "charge.refunded": {
      const charge = event.data.object as unknown as ChargeLike;
      if (event.type === "charge.succeeded") {
        const paymentIntent = paymentIntentOf(charge.payment_intent);
        await lockChargeAssessment(tx, orgId, paymentIntent);
        if (!(await chargeIsOurs(tx, orgId, charge))) return;
        await noteCharge(tx, orgId, charge, ctx.route);
        // The charge brings Radar's outcome and the card checks: assess the order again with them.
        const placed = paymentIntent ? await orderOfPaymentIntent(tx, orgId, paymentIntent) : undefined;
        if (placed) {
          const risk = await assessOrder(tx, orgId, placed.id, new Date());
          // A hold that came after the paid order issued its gift cards voids them until a person releases it (src/giftcards/products.ts).
          if (placed.stripePaymentIntentId === paymentIntent) await voidCardsForHold(tx, risk.order);
          if (placed.stripePaymentIntentId === paymentIntent && risk.stripeRiskReady) await processPaidOrder(tx, risk.order);
        }
      }
      else if (await chargeIsOurs(tx, orgId, charge)) await applyRefund(tx, ctx, charge);
      return;
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
      if (await applyDispute(tx, ctx, event.type, event.data.object as unknown as DisputeObject) === "unknown_order" && ctx.route) {
        throw new Error("Dispute has no order yet");
      }
      return;
    // Payouts of the shop's Stripe balance (src/finance/sync.ts): the Finance pages' cache, and payouts/create or payouts/update.
    case "payout.created":
    case "payout.updated":
    case "payout.paid":
    case "payout.failed":
    case "payout.canceled":
      await applyPayoutEvent(tx, orgId, event.data.object, ctx.now);
      return;
    case "refund.updated":
    case "refund.failed":
    case "charge.refund.updated": // the same refund object, sent for card refunds only; refund.updated covers every method
      await applyRefundUpdate(tx, ctx, event.data.object as unknown as RefundObject, hints.refundOwned ?? null);
      return;
    // Subscriptions (src/subscriptions/webhooks.ts): the contract follows the Stripe subscription, and each paid invoice is one order.
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      await applySubscriptionEvent(tx, ctx, event.data.object as unknown as SubscriptionLike, hints.subscription);
      return;
    case "invoice.paid":
      await applyInvoicePaid(tx, ctx, event.data.object as unknown as InvoiceLike);
      return;
    case "invoice.payment_failed":
      await applyInvoiceFailed(tx, ctx, event.data.object as unknown as InvoiceLike);
      return;
    case "invoice.payment_action_required":
      await applyInvoiceChallenged(tx, ctx, event.data.object as unknown as InvoiceLike);
      return;
    // A subscriber's saved card (src/subscriptions/payment-methods.ts).
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.detached":
      await applyPaymentMethodEvent(tx, ctx, event);
      return;
    default:
      return; // stored, then ignored
  }
}

/**
 * What a charge this shop fetched itself keeps when it is stored as a recovery event: only what the risk assessment reads back from the
 * stored row (src/orders/risk.ts chargeSignalsOf, storedChargesQuery: Radar's outcome, the card checks, the card's and the billing country) and what
 * finds its order (id, payment intent, amounts, the shop's org id). Never the buyer's name, email, phone or address lines, nor the card's
 * fingerprint, last four, brand or expiry: Stripe still holds the charge, and a recovery after the buyer was erased must bring none of it back.
 * Without the fingerprint such a charge counts toward no card velocity.
 */
function riskOnlyCharge(charge: Stripe.Charge, intent: string) {
  const outcome = charge.outcome;
  const rule = outcome?.rule;
  const card = charge.payment_method_details?.card;
  return {
    id: charge.id, object: "charge", payment_intent: intent, status: charge.status, paid: charge.paid, livemode: charge.livemode, created: charge.created,
    amount: charge.amount, amount_refunded: charge.amount_refunded, currency: charge.currency,
    metadata: charge.metadata?.org_id ? { org_id: charge.metadata.org_id } : {},
    outcome: outcome ? {
      type: outcome.type, network_status: outcome.network_status, reason: outcome.reason, risk_level: outcome.risk_level, risk_score: outcome.risk_score ?? null,
      rule: typeof rule === "string" ? rule : rule ? { id: rule.id, predicate: rule.predicate } : null,
    } : null,
    payment_method_details: charge.payment_method_details ? {
      type: charge.payment_method_details.type,
      ...(card ? { card: { country: card.country ?? null, checks: card.checks ? { cvc_check: card.checks.cvc_check, address_postal_code_check: card.checks.address_postal_code_check, address_line1_check: card.checks.address_line1_check } : null } } : {}),
    } : null,
    billing_details: { address: { country: charge.billing_details?.address?.country ?? null } },
  };
}

/** A subscription charge can arrive without shop metadata. An owned paid invoice provides the payment intent to recover its assessment. */
async function recoverInvoiceRisk(db: Db, stripe: StripePort, orgId: string, invoice: InvoiceLike, livemode: boolean): Promise<void> {
  // Only an intent the transaction linked is on an order, and the query below looks for that order.
  const intent = invoiceCandidateIntent(invoice);
  if (!intent || !invoice.amount_paid) return;
  const [pending] = await db.select({ id: orders.id }).from(orders)
    .innerJoin(shops, eq(shops.orgId, orders.orgId))
    .where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, invoice.id), eq(orders.stripePaymentIntentId, intent),
      eq(shops.holdHighRiskOrders, true), eq(orders.financialStatus, "paid"), eq(orders.status, "open"),
      isNull(orders.holdReason), isNull(orders.holdResolution), ne(orders.fulfillmentStatus, "fulfilled")));
  if (!pending || await hasStripeRiskResult(db, orgId, intent)) return;
  // The answer is needed when the shop fulfils by itself, or when the order bought a gift card: a high-risk answer voids it (src/giftcards/products.ts).
  if ((await readCheckoutSettings(db, orgId)).autoFulfill === "NONE" && !(await db.select({ id: orderLines.id }).from(orderLines)
    .innerJoin(products, and(eq(products.orgId, orderLines.orgId), eq(products.id, orderLines.productId)))
    .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, pending.id), eq(products.isGiftCard, true))).limit(1)).length) return;

  for await (const charge of stripe.listCharges({ payment_intent: intent, limit: 1 }, STRIPE_CLIENT_CALL)) {
    if (charge.status === "succeeded" && charge.livemode === livemode && paymentIntentOf(charge.payment_intent) === intent &&
      await chargeIsOurs(db, orgId, charge)) {
      await receiveEvent(db, orgId, {
        id: `archway_risk:${charge.id}`, object: "event", type: "charge.succeeded", api_version: null,
        created: charge.created, livemode, pending_webhooks: 0, request: null, data: { object: riskOnlyCharge(charge, intent) },
      } as unknown as StripeEvent);
    }
    break;
  }
}

/**
 * `charge.refunded` events carry only the charge's running `amount_refunded`: Stripe leaves the refund list out unless it is
 * expanded, and an event cannot be expanded. So the list is fetched here, before the database transaction, and put into a copy of
 * the event, which is what gets stored and applied. `amount_refunded` is raised to the listed total when the list is fresher than
 * the event (a second refund made between the event and this call), so the two never disagree about money that exists.
 * An embedded list that says `has_more` is only the first page, so it is fetched whole like a missing one.
 * When the call fails the event is returned as it came; applyRefund then fails it (a total with no complete list is never booked), the event is
 * kept unprocessed and Stripe retries it.
 */
export async function withRefundList(stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  if (!stripe || event.type !== "charge.refunded") return event;
  const charge = event.data.object as unknown as ChargeLike;
  // notOurs has already settled whose the charge is, and an invoice's charge carries no org to compare: only a charge that names another org is passed over.
  if ((charge.metadata?.org_id && charge.metadata.org_id !== orgId) || (charge.refunds?.data && !charge.refunds.has_more)) return event;
  try {
    const data: RefundLike[] = [];
    for await (const r of stripe.listRefunds({ charge: charge.id, limit: 100 }, STRIPE_CLIENT_CALL)) {
      data.push({ id: r.id, amount: r.amount, status: r.status, reason: r.reason, created: r.created, metadata: r.metadata });
    }
    const listed = data.filter((r) => r.status !== "failed" && r.status !== "canceled").reduce((sum, r) => sum + r.amount, 0);
    const object = { ...charge, amount_refunded: Math.max(charge.amount_refunded, listed), refunds: { object: "list", data } };
    return { ...event, data: { ...event.data, object } } as unknown as StripeEvent;
  } catch (error) {
    logger.warn("webhook.stripe.refund_list_failed", { eventId: event.id, chargeId: charge.id, reason: "provider_unavailable" });
    return event;
  }
}

/**
 * A session's events carry no line items: Stripe sends `line_items` only when it is expanded, and an event cannot be expanded
 * (https://docs.stripe.com/expand#expansion-with-webhooks). With Stripe Tax on the session, each line's tax is only in that list, and without
 * it the order cannot say which line was taxed (VFREF M4). So the whole list is fetched here, page by page, before the database transaction,
 * and put into a copy of the event, as withRefundList does. A list that says `has_more` is only the first page and is fetched whole. When the
 * call fails the event goes on as it came: the order is made with the session's tax total, and its lines without their own tax, as before.
 */
export async function withLineItems(stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") return event;
  // Every call starts again from the raw session: the note of an earlier call is dropped first.
  const { archway_line_items_lookup: _lookup, ...session } = event.data.object as unknown as SessionLike;
  const copy = (object: object) => ({ ...event, data: { ...event.data, object } }) as unknown as StripeEvent;
  // A subscription session with a coupon is read too: each line item says what the coupon took off it, which the trial's signup order records.
  const couponed = session.mode === "subscription" && (session.total_details?.amount_discount ?? 0) > 0;
  if ((!session.automatic_tax?.enabled && !couponed) || (session.line_items && !session.line_items.has_more) || (session.metadata?.org_id && session.metadata.org_id !== orgId)) return copy(session);
  // No client to read with (the shop's key is absent): the same as a read that failed.
  if (!stripe) return copy(couponed ? { ...session, archway_line_items_lookup: "failed" } : session);
  try {
    const data: { metadata?: Record<string, string> | null; amount_tax: number; amount_discount?: number }[] = [];
    for await (const item of stripe.listSessionLineItems(session.id, STRIPE_CLIENT_CALL)) data.push({ metadata: item.metadata, amount_tax: item.amount_tax, amount_discount: item.amount_discount });
    return copy({ ...session, line_items: { object: "list", data, has_more: false } });
  } catch (error) {
    logger.warn("webhook.stripe.line_items_failed", { eventId: event.id, sessionId: session.id, reason: (error as Error).message });
    // A coupon's receipt is noted as missing: a trial's signup order waits for it (src/checkout/orders.ts). Tax alone is recovered later, as before.
    return copy(couponed ? { ...session, archway_line_items_lookup: "failed" } : session);
  }
}

/**
 * Stripe embeds an invoice's first lines in its event, and says `lines.has_more` when there are more (a renewal of 10 plan lines and its shipping
 * line has 11). A paid subscription invoice of this org with more lines gets all of them here (GET /v1/invoices/:id/lines), before the database
 * transaction, so its tax is matched line by line. A list call that fails is noted (`archway_lines_lookup`), and applyInvoicePaid makes no order
 * from a partial page. A shop with no Stripe client is noted the same way. Every call starts again from the raw event: the note of an earlier call
 * is dropped first.
 */
export async function withInvoiceLines(stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  if (event.type !== "invoice.paid") return event;
  const { archway_lines_lookup: _lookup, ...invoice } = event.data.object as unknown as InvoiceLike;
  const copy = (fields: Partial<InvoiceLike>) => ({ ...event, data: { ...event.data, object: { ...invoice, ...fields } } }) as unknown as StripeEvent;
  if (!invoice.lines?.has_more || !invoiceSubscription(invoice) || invoiceMetadata(invoice).org_id !== orgId) return copy({});
  // No client to read the rest with (the shop's key is absent): the same as a read that failed, so the event is kept and Stripe sends it again.
  if (!stripe) return copy({ archway_lines_lookup: "failed" });
  try {
    const data: NonNullable<NonNullable<InvoiceLike["lines"]>["data"]> = [];
    for await (const line of stripe.listInvoiceLineItems(invoice.id, STRIPE_CLIENT_CALL)) data.push(line as unknown as (typeof data)[number]);
    return copy({ lines: { data, has_more: false } });
  } catch (error) {
    logger.warn("webhook.stripe.invoice_lines_failed", { eventId: event.id, invoiceId: invoice.id, reason: (error as Error).message });
    return copy({ archway_lines_lookup: "failed" });
  }
}

/**
 * An `invoice.paid` on API versions from 2025-03-31.basil names no payment intent (L4 F3): the invoice's payments do, and an event cannot expand them.
 * So a paid invoice of this org that names none lists its paid payments (GET /v1/invoice_payments) here, before the database transaction, and puts
 * what Stripe said into a copy of the event. It only reads Stripe and decides nothing about orders: when the list holds exactly one paid payment, a
 * `pi_` payment intent for the invoice's whole amount paid in its currency, the copy carries it with the intent's charge (`archway_payment`), and
 * applyInvoicePaid decides in its transaction whether it may be linked. A list call that failed or found no paid payment is noted instead
 * (`archway_payment_lookup`). Every call starts again from the raw Stripe event, so a stored event that a delivery or a replay enriched before is
 * read again, never trusted.
 */
export async function withInvoicePayment(db: Db, stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  if (event.type !== "invoice.paid") return event;
  const { archway_payment: _payment, archway_payment_lookup: _lookup, payments: _payments, ...invoice } = event.data.object as unknown as InvoiceLike;
  const copy = (fields: Partial<InvoiceLike>) => ({ ...event, data: { ...event.data, object: { ...invoice, ...fields } } }) as unknown as StripeEvent;
  const raw = copy({});
  const subscription = invoiceSubscription(invoice);
  if (invoicePaymentIntent(invoice) || !((invoice.amount_paid ?? 0) > 0) || !subscription || invoiceMetadata(invoice).org_id !== orgId) return raw;
  // A settled invoice (a new event for it): its order has its intent, and nothing is asked of Stripe.
  const [settled] = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, invoice.id), isNotNull(orders.stripePaymentIntentId)));
  if (settled) return raw;
  // No client to list the payments with (the shop's key is absent): the same as a list that failed, so the event is kept and Stripe sends it again.
  if (!stripe) return copy({ archway_payment_lookup: "failed" });
  const paid: Stripe.InvoicePayment[] = [];
  try {
    for await (const payment of stripe.listInvoicePayments({ invoice: invoice.id, status: "paid", limit: 10 }, STRIPE_CLIENT_CALL)) paid.push(payment);
  } catch (error) {
    logger.warn("webhook.stripe.invoice_payments_failed", { eventId: event.id, invoiceId: invoice.id, reason: (error as Error).message });
    return copy({ archway_payment_lookup: "failed" });
  }
  if (!paid.length) return copy({ archway_payment_lookup: "empty" });
  const [only] = paid;
  const intent = paid.length === 1 && only.payment.type === "payment_intent" && typeof only.payment.payment_intent === "string" ? only.payment.payment_intent : null;
  if (!intent?.startsWith("pi_") || only.amount_paid !== invoice.amount_paid || !invoice.currency || only.currency.toUpperCase() !== invoice.currency.toUpperCase()) {
    logger.warn("webhook.stripe.invoice_payment_not_linked", { eventId: event.id, invoiceId: invoice.id, payments: paid.length });
    return raw;
  }
  const read = await readIntent(stripe, event, intent);
  // While the intent cannot be read, whose it is is unknown: the event is kept and retried, as when the list cannot be read.
  if (!read) return copy({ archway_payment_lookup: "failed" });
  // An intent that one of this engine's one-time payments made (it tags the intent) is that payment's, even before its own event arrives.
  const flow = ONE_TIME_PAYMENT_TAGS.find((key) => read.metadata[key]);
  if (flow) {
    logger.warn("webhook.stripe.invoice_payment_not_linked", { eventId: event.id, invoiceId: invoice.id, payments: paid.length, intentTaggedBy: flow });
    return raw;
  }
  return copy({ archway_payment: { payment_intent: intent, charge: read.charge, amount: Number(only.amount_paid), currency: only.currency } });
}

/**
 * Stripe keeps a declined renewal's card error on the invoice's payment intent (`last_payment_error`: card_declined, insufficient_funds, the message),
 * not on the invoice. So a failed subscription invoice of this org reads its intent here, before the database transaction: the one the invoice names,
 * or else the default payment of its payments list (API versions from 2025-03-31.basil name none). The copy of the event carries only the error's code,
 * decline code and message (`archway_payment_error`). An intent that cannot be read, or a list that cannot be, is noted (`archway_payment_error_lookup`)
 * and applyInvoiceFailed records nothing: the event is kept and Stripe sends it again. An invoice with no payment intent at all goes on with the
 * invoice's own error. Every call starts again from the raw event.
 */
export async function withInvoicePaymentError(stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<StripeEvent> {
  if (event.type !== "invoice.payment_failed") return event;
  const { archway_payment_error: _error, archway_payment_error_lookup: _lookup, ...invoice } = event.data.object as unknown as InvoiceLike;
  const copy = (fields: Partial<InvoiceLike>) => ({ ...event, data: { ...event.data, object: { ...invoice, ...fields } } }) as unknown as StripeEvent;
  if (!invoiceSubscription(invoice) || invoiceMetadata(invoice).org_id !== orgId) return copy({});
  if (!stripe) return copy({ archway_payment_error_lookup: "failed" });
  try {
    let intent = invoicePaymentIntent(invoice);
    if (!intent) {
      const payments: Stripe.InvoicePayment[] = [];
      for await (const payment of stripe.listInvoicePayments({ invoice: invoice.id, limit: 10 }, STRIPE_CLIENT_CALL)) payments.push(payment);
      const chosen = payments.find((p) => p.is_default) ?? payments[0];
      intent = chosen?.payment.type === "payment_intent" && typeof chosen.payment.payment_intent === "string" ? chosen.payment.payment_intent : null;
    }
    if (!intent) return copy({});
    const pi = await stripe.retrievePaymentIntent(intent, STRIPE_CLIENT_CALL);
    return copy(pi.last_payment_error ? { archway_payment_error: pi.last_payment_error } : {});
  } catch (error) {
    logger.warn("webhook.stripe.invoice_payment_error_failed", { eventId: event.id, invoiceId: invoice.id, reason: (error as Error).message });
    return copy({ archway_payment_error_lookup: "failed" });
  }
}

/**
 * The metadata keys this engine's one-time payments put on their intents: a cart's Checkout session and an agent payment (checkout_id), an order
 * edit's payment link (order_edit_id), a draft order's link (draft_order_id), an exchange's settlement (return_settlement_id). A subscription
 * invoice's intent carries none of them.
 */
const ONE_TIME_PAYMENT_TAGS = ["checkout_id", "order_edit_id", "draft_order_id", "return_settlement_id"] as const;

/**
 * An invoice's payment intent: its charge and its metadata. Stripe sends the first invoice's charge.succeeded before its order exists and with no
 * shop metadata, so that event cannot give the order its charge id; the intent's `latest_charge` does. Null when the intent could not be read.
 */
async function readIntent(stripe: StripePort, event: StripeEvent, intent: string): Promise<{ charge: string | null; metadata: Record<string, string> } | null> {
  try {
    const pi = await stripe.retrievePaymentIntent(intent, STRIPE_CLIENT_CALL);
    return { charge: pi.latest_charge, metadata: pi.metadata };
  } catch (error) {
    logger.warn("webhook.stripe.invoice_intent_failed", { eventId: event.id, paymentIntent: intent, reason: (error as Error).message });
    return null;
  }
}

/**
 * Whose a refund event is, for one whose payment intent has no order here yet. A refund carries no org, and Stripe sends the events of
 * every app on the account (and every environment of this one, which can share an org id) to this endpoint, so "no order" alone cannot tell
 * another's refund (skip it) from ours that is ahead of its order (keep it for the order). The payment intent's charge carries the checkout id
 * the session put on the payment intent; the refund is ours when that checkout is in this database, the same test ownedHere applies to payment
 * events. `null`: could not be told (Stripe unreachable or no charge listed yet, or no client); the event is then kept like an owned one.
 * `undefined`: not asked (the order is here, or it is no refund). A kept event whose order never arrives has no expiry: it stays unprocessed
 * and is answered 500 on every retry until Stripe gives up, and it stays visible in cm__provider_events (processed_at null, last_error set).
 */
export async function refundOwnership(db: Db, stripe: StripePort | undefined, orgId: string, event: StripeEvent): Promise<boolean | null | undefined> {
  if (event.type !== "refund.updated" && event.type !== "refund.failed" && event.type !== "charge.refund.updated") return undefined;
  const paymentIntent = paymentIntentOf((event.data.object as unknown as RefundObject).payment_intent);
  if (!paymentIntent) return undefined;
  if (await orderOfPaymentIntent(db, orgId, paymentIntent)) return undefined;
  if (!stripe) return null;
  try {
    for await (const charge of stripe.listCharges({ payment_intent: paymentIntent, limit: 1 }, STRIPE_CLIENT_CALL)) {
      const checkoutId = charge.metadata?.org_id === orgId ? charge.metadata.checkout_id : undefined;
      if (!checkoutId) return false;
      const [row] = await db.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
      return Boolean(row);
    }
    return null;
  } catch (error) {
    logger.warn("webhook.stripe.refund_owner_lookup_failed", { paymentIntent, reason: (error as Error).message });
    return null;
  }
}

/** The metadata that names an event's org, checkout and environment. An invoice carries none of its own: its subscription's is on `parent.subscription_details`. */
const metadataOf = (event: StripeEvent): Record<string, string> | null | undefined => event.type.startsWith("invoice.")
  ? invoiceMetadata(event.data.object as unknown as InvoiceLike)
  : (event.data.object as { metadata?: Record<string, string> | null } | null)?.metadata;

/** Resolve ownership independently of the shop's current Stripe account. */
async function eventOwner(db: Db, orgId: string, event: StripeEvent) {
  const orderRoute = { providerAccountId: orders.providerAccountId, merchantAccountId: orders.merchantAccountId };
  const checkoutRoute = { providerAccountId: checkouts.providerAccountId, merchantAccountId: checkouts.merchantAccountId };
  const settlementRoute = { providerAccountId: returnSettlements.providerAccountId, merchantAccountId: returnSettlements.merchantAccountId };
  if (event.type.startsWith("charge.dispute.")) return disputedOrder(db, orgId, event.data.object as unknown as DisputeObject);
  const object = event.data.object as unknown as Record<string, unknown> & { metadata?: Record<string, string> | null };
  if (event.type.startsWith("checkout.session.")) {
    const editId = editIdOf(orgId, object as unknown as SessionLike);
    if (editId) {
      const [edit] = await db.select(orderRoute).from(orderEdits)
        .innerJoin(orders, and(eq(orders.orgId, orderEdits.orgId), eq(orders.id, orderEdits.orderId)))
        .where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId)));
      return edit;
    }
    const draftId = draftOrderIdOf(orgId, object as unknown as SessionLike);
    if (draftId) {
      const [draft] = await db.select(orderRoute).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.draftOrderId, draftId)));
      return draft;
    }
    const settlementId = returnSettlementIdOf(orgId, object as unknown as SessionLike);
    if (settlementId) {
      const [settlement] = await db.select(settlementRoute).from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, settlementId)));
      return settlement;
    }
    const scheduleId = scheduleIdOf(orgId, object as unknown as SessionLike);
    if (scheduleId) {
      const [schedule] = await db.select(orderRoute).from(orderPaymentSchedules)
        .innerJoin(orders, and(eq(orders.orgId, orderPaymentSchedules.orgId), eq(orders.id, orderPaymentSchedules.orderId)))
        .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, scheduleId)));
      return schedule;
    }
    const checkoutId = checkoutIdOf(orgId, object as unknown as SessionLike);
    if (!checkoutId) return null;
    const [row] = await db.select(checkoutRoute).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    return row;
  }
  // A payment event can arrive before its order exists; the checkout id the session put on the payment intent still says whose it is.
  const metadata = metadataOf(event);
  const exchangeSettlementId = event.type.startsWith("payment_intent.") ? returnSettlementIdOfIntent(orgId, object) : null;
  if (exchangeSettlementId) {
    const [settlement] = await db.select(settlementRoute).from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, exchangeSettlementId)));
    return settlement;
  }
  // A pre-order balance's off-session charge names its schedule: the order's route, before the sale books the payment intent on it.
  const balanceScheduleId = event.type.startsWith("payment_intent.") ? scheduleIdOf(orgId, object) : null;
  if (balanceScheduleId) {
    const [schedule] = await db.select(orderRoute).from(orderPaymentSchedules)
      .innerJoin(orders, and(eq(orders.orgId, orderPaymentSchedules.orgId), eq(orders.id, orderPaymentSchedules.orderId)))
      .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, balanceScheduleId)));
    if (schedule) return schedule;
  }
  const named = metadata?.org_id === orgId ? metadata.checkout_id : undefined;
  if (named) {
    const [row] = await db.select(checkoutRoute).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, named)));
    if (row) return row;
  }
  const intent = event.type.startsWith("payment_intent.") ? object.id : object.payment_intent;
  const paymentIntent = typeof intent === "string" ? intent : (intent as { id?: string } | null | undefined)?.id;
  if (!paymentIntent) return null;
  return orderOfPaymentIntent(db, orgId, paymentIntent);
}

async function eventBinding(db: Db, orgId: string, event: StripeEvent) {
  return withReadOnlyOrgTx(db, orgId, async () => {
    const [[receipt], owner] = await Promise.all([
      db.select({ providerAccountId: providerEvents.providerAccountId, merchantAccountId: providerEvents.merchantAccountId })
        .from(providerEvents).where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, event.id))),
      HANDLED.has(event.type) ? eventOwner(db, orgId, event) : null,
    ]);
    const saved = receipt ?? owner;
    const providerAccountId = saved?.providerAccountId;
    const merchantAccountId = saved?.merchantAccountId;
    if (!!providerAccountId !== !!merchantAccountId) throw new Error("Incomplete Stripe route");
    const route = await stripeConnection(db, orgId, event.livemode,
      providerAccountId && merchantAccountId ? { providerAccountId, merchantAccountId } : undefined);
    return { route, owner };
  });
}

async function eventConnection(db: Db, orgId: string, event: StripeEvent) {
  return (await eventBinding(db, orgId, event)).route;
}

/**
 * Records that an event this deployment does not act on arrived, with the reason. Nothing retries it: it is marked processed. Only the id, type,
 * mode and time are kept, never the signed object, which holds another shop's (or another environment's) customer data (finding M5): an event is
 * stored whole only after its shop has been resolved to this one. The reason names what to change to have such an event processed.
 */
async function storeIgnored(db: Db, orgId: string, event: StripeEvent, reason: string, route: Route | null): Promise<void> {
  const ignored = { terminalDisposition: "ignored", leaseUntil: null, nextAttemptAt: null, payload: stubOf(event), processedAt: new Date(), lastError: `ignored: ${reason}` };
  await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, ...receiptFields(route, event), ...ignored })
    .onConflictDoUpdate({ target: [providerEvents.orgId, providerEvents.provider, providerEvents.eventId],
      set: ignored, setWhere: and(isNull(providerEvents.processedAt), isNull(providerEvents.leaseUntil), isNull(providerEvents.terminalDisposition)) });
}

/** What is kept of an event whose body is not stored: its id, type, mode and time. */
const stubOf = (event: StripeEvent) => ({ id: event.id, type: event.type, livemode: event.livemode, created: event.created, body_not_stored: true });

/**
 * A saved card's event is kept as a stub once it is processed: the card row (src/subscriptions/payment-methods.ts), written in the same transaction,
 * is the one place its summary lives, and the cardholder's name, phone, address and Stripe's fingerprint are kept nowhere. Until then the body is kept
 * for a replay; an erasure of the card's owner strips it (src/customer/privacy.ts).
 */
const bodyDroppedWhenProcessed = (event: StripeEvent) => event.type.startsWith("payment_method.");

/** The event types handleEvent acts on. Any other type is acknowledged and kept as a stub only. */
const HANDLED = new Set([
  "checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired",
  "payment_intent.amount_capturable_updated", "payment_intent.payment_failed", "payment_intent.succeeded", "payment_intent.canceled", "charge.succeeded", "charge.refunded", "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed", "refund.updated", "refund.failed", "charge.refund.updated",
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "invoice.paid", "invoice.payment_failed", "invoice.payment_action_required",
  ...PAYMENT_METHOD_EVENTS,
  "payout.created", "payout.updated", "payout.paid", "payout.failed", "payout.canceled",
]);

/** Why an event is not this shop's, when its own content says so before anything is stored; null when it may be. */
async function notOurs(db: Db, orgId: string, event: StripeEvent, route: Route | null, owner: Awaited<ReturnType<typeof eventOwner>>): Promise<string | null> {
  if (!HANDLED.has(event.type)) return `${event.type} is not an event this shop acts on`;
  if (event.account && !route) return `it is an event of the connected Stripe account ${event.account}`;
  if ((event.type.startsWith("customer.subscription.") || event.type.startsWith("invoice.")) && metadataOf(event)?.org_id !== orgId) return "its subscription belongs to another shop or app";
  if (event.type.startsWith("checkout.session.") && !owner) return "its checkout is not in this shop";
  // A card carries no metadata of ours: it is ours when its Stripe customer pays for one of this shop's contracts.
  if (event.type.startsWith("payment_method.")) return paymentMethodStranger(db, orgId, event);
  if (event.type.startsWith("charge.dispute.")) {
    const dispute = event.data.object as unknown as DisputeObject;
    const metadata = metadataOf(event);
    if (metadata?.org_id && metadata.org_id !== orgId) return "its payment is not in this shop";
    if (owner) return null;
    const charge = typeof dispute.charge === "object" && dispute.charge ? dispute.charge as Partial<ChargeLike> : undefined;
    if (route && await chargeIsOurs(db, orgId, {
      payment_intent: dispute.payment_intent ?? charge?.payment_intent ?? null, metadata: charge?.metadata ?? metadata,
    })) return null;
    return "its payment is not in this shop";
  }
  if (event.type.startsWith("payment_intent.") && !owner) return "its payment intent is not this shop's";
  if (event.type === "charge.succeeded" || event.type === "charge.refunded") {
    const charge = event.data.object as unknown as ChargeLike;
    // A charge without org metadata is ours only if this shop has its order. Let an in-flight placement finish before checking.
    const ours = event.type === "charge.succeeded" && !charge.metadata?.org_id
      ? await withTx(db, async (tx) => {
        await lockChargeAssessment(tx, orgId, paymentIntentOf(charge.payment_intent));
        return chargeIsOurs(tx, orgId, charge);
      })
      : await chargeIsOurs(db, orgId, charge);
    if (!ours) return "its charge belongs to another shop or app";
  }
  return null;
}

/**
 * What is stored of an event. A charge whose payment intent came expanded (an object, which Stripe's webhooks do not send) is kept with the intent's id in its place:
 * the charge lookups read `payment_intent` as a string through cm__provider_events_charge_pi_ix (db/0287), and an object there would never be found.
 */
function stored(event: StripeEvent): StripeEvent {
  // A recovery or an expanded checkout may name an entire card. Only its id is needed for replay.
  const compact = (sub: SubscriptionLike) => sub.default_payment_method && typeof sub.default_payment_method === "object"
    ? { ...sub, default_payment_method: sub.default_payment_method.id } : sub;
  if (event.type.startsWith("customer.subscription.")) {
    const sub = event.data.object as unknown as SubscriptionLike;
    return { ...event, data: { ...event.data, object: compact(sub) } } as unknown as StripeEvent;
  }
  if (event.type.startsWith("checkout.session.")) {
    const session = event.data.object as unknown as SubscriptionSession;
    if (session.mode === "subscription") {
      const { archway_payment_method, ...summary } = session;
      if (summary.archway_subscription) summary.archway_subscription = compact(summary.archway_subscription);
      if (typeof summary.subscription === "object" && summary.subscription) summary.subscription = summary.subscription.id;
      return { ...event, data: { ...event.data, object: summary } } as unknown as StripeEvent;
    }
  }
  const object = event.data?.object as { payment_intent?: unknown } | undefined;
  const intent = event.type === "charge.succeeded" ? object?.payment_intent : undefined;
  if (!intent || typeof intent !== "object" || typeof (intent as { id?: unknown }).id !== "string") return event;
  return { ...event, data: { ...event.data, object: { ...event.data.object, payment_intent: (intent as { id: string }).id } } } as StripeEvent;
}

/**
 * Keeps an event whose transaction rolled back, with the reason. A row another delivery has already processed is left alone: a
 * slower delivery that failed must not put an error on, or swap the payload of, an event that went through.
 */
export async function keepFailedEvent(db: Db, orgId: string, event: StripeEvent, reason: string, recovery = false, verified?: Route | null): Promise<void> {
  const route = verified === undefined ? await eventConnection(db, orgId, event) : verified;
  if (route) reason = "settlement_failed";
  await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, ...receiptFields(route, event), payload: stored(event), lastError: reason })
    .onConflictDoUpdate({ target: [providerEvents.orgId, providerEvents.provider, providerEvents.eventId], set: {
      lastError: reason, ...(recovery ? {} : { payload: stored(event), terminalDisposition: null,
        attemptCount: sql`case when ${providerEvents.terminalDisposition} = 'dead_letter' then 0 else ${providerEvents.attemptCount} end`,
        nextAttemptAt: sql`case when ${providerEvents.terminalDisposition} = 'dead_letter' then null else ${providerEvents.nextAttemptAt} end` }),
    }, setWhere: and(isNull(providerEvents.processedAt), isNull(providerEvents.leaseUntil),
      recovery ? isNull(providerEvents.terminalDisposition) : sql`(${providerEvents.terminalDisposition} is null or ${providerEvents.terminalDisposition} = 'dead_letter')`) });
}

function canCreateCheckoutOrder(event: StripeEvent): boolean {
  return event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded" || event.type === "checkout.session.async_payment_failed";
}

const CHECKOUT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The events that take a cart or make an order, and the customer each one names: a session's buyer and store-credit holder, a payment intent's store-credit holder, or a renewal invoice's contract owner. */
async function lockBuyerOf(tx: Tx, orgId: string, event: StripeEvent): Promise<void> {
  if (canCreateCheckoutOrder(event) || event.type === "checkout.session.expired") {
    const session = event.data.object as unknown as SessionLike;
    const checkoutId = checkoutIdOf(orgId, session);
    const buyerEmail = sessionBuyerEmail(session);
    if (checkoutId && CHECKOUT_UUID.test(checkoutId)) await lockCheckoutCustomers(tx, orgId, checkoutId, buyerEmail);
    else await lockHolders(tx, orgId, { emails: [buyerEmail] });
  } else if (event.type === "payment_intent.payment_failed" || event.type === "payment_intent.canceled" || event.type === "payment_intent.succeeded") {
    const checkoutId = paymentIntentCheckoutIdOf(orgId, event.data.object as unknown as PaymentIntentLike);
    if (checkoutId) await lockCheckoutCustomers(tx, orgId, checkoutId, null);
  } else if (event.type === "invoice.paid") {
    const invoice = event.data.object as unknown as InvoiceLike;
    const subscriptionId = invoiceSubscription(invoice);
    if (subscriptionId && invoiceMetadata(invoice).org_id === orgId) await lockContractCustomer(tx, orgId, subscriptionId);
  }
}

function receiptFields(route: Route | null, event: StripeEvent) {
  const normalized = route ? normalizeStripeEvent(route, event) : null;
  const { providerPaymentId, providerChargeId, providerRefundId, providerDisputeId } = normalized ?? stripeReferences(event);
  return { providerAccountId: route?.accountId, merchantAccountId: route?.merchantAccountId,
    providerPaymentId, providerChargeId, providerRefundId, providerDisputeId, envelopeVersion: normalized?.version ?? 1 };
}

type OrderTiming = { commitMs?: number };

export async function receiveEvent(db: Db, orgId: string, event: StripeEvent, hints: EventHints = {}, timing?: OrderTiming): Promise<Receipt> {
  const key = and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, event.id));
  let createdOrderId: string | undefined;
  let txStart: number | undefined;
  const route = hints.route === undefined ? await eventConnection(db, orgId, event) : hints.route;
  const fields = receiptFields(route, event);
  let receipt: Receipt;
  try {
    const { stripe, ...flags } = hints;
    const eventCreatedAt = typeof event.created === "number" ? new Date(event.created * 1000) : undefined;
    const ctx = { orgId, route, eventId: event.id, eventCreatedAt, now: eventCreatedAt ?? new Date() };
    const prepared = stripe && (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")
      ? await prepareSession(stripe, orgId, event) : event;
    const candidate = stripe && route ? await prepareAuthorization(db, stripe, route, prepared) : prepared;
    const subscription = stripe && event.type.startsWith("customer.subscription.") && metadataOf(event)?.org_id === orgId
      ? await prepareSubscriptionEvent(db, ctx, event.data.object as unknown as SubscriptionLike, stripe, subscriptionReader(stripe)) : undefined;
    txStart = !event.livemode && canCreateCheckoutOrder(event) && serverTimingEnabled() ? performance.now() : undefined;
    const counters = await preallocateOrder(db, orgId, candidate);
    const leaseToken = typeof hints.leaseToken === "function" ? await hints.leaseToken() : hints.leaseToken;
    receipt = await withPreallocatedOrder(counters, () => withTx<Receipt>(db, async (tx) => {
      // The customer an order made by this event will name comes before the event's own row (the lock order, src/customer/holders.ts). An erasure of the buyer holds their row and then updates the stored events
      // that name them: a redelivery that holds its event's row and waits for the customer would wait for the erasure while the erasure waits for it.
      await lockBuyerOf(tx, orgId, candidate);
      if (!leaseToken) await tx.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, ...fields, payload: stored(event) }).onConflictDoNothing();
      // A concurrent delivery of the same event waits here until the first one commits, then sees processed_at.
      const [row] = await tx.select({ processedAt: providerEvents.processedAt, type: providerEvents.type,
        provider: providerEvents.provider, providerAccountId: providerEvents.providerAccountId, merchantAccountId: providerEvents.merchantAccountId,
        terminal: providerEvents.terminalDisposition,
      }).from(providerEvents).where(and(key, leaseToken
        ? sql`lease_until = ${leaseToken}::timestamptz and lease_until > clock_timestamp() and processed_at is null`
        : undefined)).for("update");
      if (!row) throw new Error("Receipt lease lost");
      if (!row.processedAt && row.terminal === "dead_letter" && !hints.replay) {
        await tx.update(providerEvents).set({ terminalDisposition: null, leaseUntil: null, nextAttemptAt: null,
          attemptCount: 0, payload: stored(event) }).where(key);
      }
      await assertStripeRoute(tx, orgId, row, route);
      // Old recoveries emitted completed, which could acknowledge an existing pending order without settling it.
      // Only a freshly retrieved recovery can upgrade that receipt. The cart-locked check in handleEvent still applies.
      if (row.processedAt && !(hints.recovery && row.type === "checkout.session.completed")) return "duplicate";
      if (!HANDLED.has(event.type)) {
        await tx.update(providerEvents).set({ ...fields, processedAt: new Date(), payload: stubOf(event), terminalDisposition: "ignored",
          leaseUntil: null, nextAttemptAt: null, lastError: null }).where(key);
        return "ignored";
      }
      // A new checkout can write its receipt just before taking the final stock locks.
      // A stock failure rolls it back with the order. Other paths finish here as usual.
      let marked = false;
      const markProcessed = async () => {
        if (marked) return;
        await tx.update(providerEvents).set({
          ...fields, leaseUntil: null, nextAttemptAt: null, terminalDisposition: null, processedAt: new Date(), lastError: null, ...(hints.recovery ? { type: event.type, payload: stored(event) } : {}), ...(bodyDroppedWhenProcessed(event) ? { payload: stubOf(event) } : {}),
        }).where(key);
        marked = true;
      };
      createdOrderId = await handleEvent(tx, ctx, candidate, { ...flags, subscription, markProcessed });
      await markProcessed();
      return "processed";
    }));
  } catch (error) {
    // The transaction rolled back, event row included. Keep the event and why it failed, so it can be seen and replayed.
    // Drizzle's own message repeats the SQL and its parameters (customer data); the driver's message is the reason.
    // Stored replays already have a receipt and record their own failure atomically with the attempt count.
    if (!hints.replay) await keepFailedEvent(db, orgId, event, String(((error as { cause?: Error }).cause ?? (error as Error)).message).slice(0, 2000), hints.recovery, route).catch(() => {});
    throw error;
  }
  // withTx has committed. Keep telemetry outside the delivery failure path.
  if (txStart !== undefined && createdOrderId) {
    const commitMs = await recordOrderCommit(db, orgId, createdOrderId, performance.now() - txStart);
    if (timing) timing.commitMs = commitMs;
  }
  return receipt;
}

export { CLOSE_BUDGET_MS };

/**
 * `email`, when given, sends the confirmation or refund notice a processed event queued, right after it commits and before anything else is
 * awaited; the cron route retries what is left. `closeBudgetMs` is for tests.
 */
export function webhookRoutes(db: Db, deps: CheckoutDeps, email?: EmailDeps, opts: {
  closeBudgetMs?: number; livemode?: boolean; env?: NodeJS.ProcessEnv;
  events?: EventsConfig;
  withShop?: (orgId: string, run: () => Promise<Response>) => Promise<Response>;
} = {}): Hono {
  const env = opts.env ?? process.env;
  const closeBudgetMs = opts.closeBudgetMs ?? CLOSE_BUDGET_MS;
  const app = new Hono();
  registerPayPalWebhooks(app, db, env);
  const receive = async (c: Context) => {
    const provider = c.req.param("provider");
    if (provider !== undefined && !["stripe", "braintree", "adyen", "nmi", "authorizenet"].includes(provider)) return c.json({ error: "unknown provider" }, 404);
    const name = c.req.param("orgId");
    const routed = routedShopOf(c.env);
    const orgId = routed?.answer?.via === "stripeWebhook" && routed.answer.name === name ? routed.orgId : await resolveStripeWebhookShop(db, name);
    if (!orgId) return c.json({ error: "unknown org" }, 404);
    setOrgId(orgId);
    // A webhook can only use the credentials bound to its selected shop.
    if (!servesShop(deps.paymentsShop, orgId)) {
      logger.warn("webhook.stripe.payments_shop_mismatch", { provider: "stripe", requestedOrg: orgId });
      return c.json({ error: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }, 503);
    }
    if (provider === "nmi") return receiveNmiWebhook(db, orgId, c.req.raw, opts.env);
    if (provider === "authorizenet") return receiveAuthorizeNetWebhook(db, orgId, c.req.raw, opts.env);
    if (provider === "braintree") return receiveBraintreeWebhook(db, orgId, c.req.raw);
    // Adyen Standard notifications: their own verifier and receipt store (src/webhooks/payments.ts), never Stripe's signature path.
    if (provider === "adyen") return receiveAdyenWebhook(db, c, deps, orgId, opts.env);
    // The event's bare reads share read-only transactions of the shop (withReadOnlyOrgTx): reads sent together or straight after one another bind
    // the org once instead of each sending its own begin, bind and commit. The event's transaction (receiveEvent's withTx, whose commit is timed),
    // every write and every Stripe call run as before, and no read transaction stays open across one.
    return withReadOnlyOrgTx(db, orgId, () => receiveFor(c, orgId));
  };
  const receiveFor = async (c: Context, orgId: string) => {
    const provider = c.req.param("provider");
    const byok = byokPaymentsFor(orgId, env);
    const livemode = opts.livemode ?? byok.livemode;
    const configured = deps.webhookSecret?.(orgId);
    const secret = configured ?? byok.webhookSecret;
    if (!secret) return c.json({ error: "webhooks are not configured for this org" }, 503);

    const signature = c.req.header("stripe-signature");
    // An unsigned request is refused before the body is read (REV-19). Signing covers the exact bytes Stripe sent, so they are read as bytes and nothing is parsed before verifying.
    if (!signature) {
      logger.warn("webhook.stripe.rejected", { reason: "missing signature" });
      return c.json({ error: "invalid signature" }, 400);
    }
    const body = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (body === null) return c.json({ error: "the request body is too large" }, 413);
    const verified = await stripeVerifier(secret).verify(body, c.req.raw.headers);
    if (!verified.ok) return c.json({ error: "invalid signature" }, provider ? verified.status : 400);
    const [event] = verified.events;
    // An event of the other mode (a live endpoint wired to a test-mode server, or the reverse) is refused whatever its signature says: it is
    // not stored, so it cannot be replayed into this database, and Stripe's retries stop when the endpoint is fixed. An event with no
    // `livemode` is refused too; Stripe always sends one.
    if (event.livemode !== livemode) {
      logger.warn("webhook.stripe.livemode_mismatch", { provider: "stripe", eventId: event.id, type: event.type, eventLivemode: event.livemode ?? null, serverLivemode: livemode });
      return c.json({ error: "event mode does not match this server's Stripe key" }, provider ? 401 : 400);
    }
    const binding = await eventBinding(db, orgId, event).catch(() => undefined);
    if (!binding) return c.json({ error: "account unavailable" }, 503);
    const { route, owner } = binding;
    if (provider && !route) return c.json({ error: "account unavailable" }, 503);
    if (route?.authMode === "connect_standard") return c.json({ error: "account mismatch" }, 401);
    if ((route || provider) && event.account && event.account !== route?.principal) return c.json({ error: "account mismatch" }, 401);
    const objectMode = (event.data.object as { livemode?: unknown }).livemode;
    if (objectMode !== undefined && objectMode !== livemode) return c.json({ error: "object mode mismatch" }, provider ? 401 : 400);
    return ingest(c, orgId, event, route, owner, configured ? deps : { ...deps, stripe: byok.stripe });
  };
  const ingest = async (c: Context, orgId: string, event: StripeEvent, route: Route | null,
    owner: Awaited<ReturnType<typeof eventOwner>>, deps: CheckoutDeps) => {
    const livemode = event.livemode;
    // Stripe sends every event of the account to every endpoint, so an event can belong to a session another deployment made
    // (local dev and a preview share one sandbox, and a database copy can hold the same checkout). An event tagged for another environment or
    // host is refused (finding M15): two deployments holding the same checkout would otherwise each create the order and mail the customer.
    // A deliberate cutover sets ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1, and then an event whose checkout or order is in this database is processed
    // whatever its tag says. Either way a foreign event that is not ours is kept as a stub, marked processed and logged at warn.
    const foreign = foreignTag(metadataOf(event), deps.tag);
    if (foreign) {
      const reason = `event of ${foreign}`;
      if (deps.allowEnvironmentMigration && owner) {
        logger.warn("webhook.stripe.foreign_tag_processed", { provider: "stripe", eventId: event.id, type: event.type, reason });
      } else {
        const why = deps.allowEnvironmentMigration ? reason : `${reason}; set ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1 for a deliberate cutover`;
        await storeIgnored(db, orgId, event, why, route);
        logger.warn("webhook.stripe.ignored", { provider: "stripe", eventId: event.id, type: event.type, reason: why });
        return c.json({ received: true, receipt: "ignored" satisfies Receipt });
      }
    }
    // Resolve whose the event is before its body is stored for replay (finding M5).
    const refundOwned = await refundOwnership(db, deps.stripe, orgId, event);
    const stranger = refundOwned === false ? "its refund belongs to another shop or app" : await withReadOnlyOrgTx(db, orgId, () => notOurs(db, orgId, event, route, owner));
    if (stranger) {
      await storeIgnored(db, orgId, event, stranger, route);
      logger.warn("webhook.stripe.ignored", { provider: "stripe", eventId: event.id, type: event.type, reason: stranger });
      return c.json({ received: true, receipt: "ignored" satisfies Receipt });
    }
    // A subscription made for a new contract's draft whose commit failed has no contract and never will: it is cancelled, and its event changes nothing.
    if (deps.stripe && await orphanSubscription(deps.stripe, orgId, event)) {
      const why = "its subscription was made for a subscription contract draft whose commit failed: the subscription is cancelled";
      await storeIgnored(db, orgId, event, why, route);
      logger.warn("webhook.stripe.ignored", { provider: "stripe", eventId: event.id, type: event.type, reason: why });
      return c.json({ received: true, receipt: "ignored" satisfies Receipt });
    }
    // One line per event. A failed event also reaches the error handler, which logs the stack; this line says which event it was.
    const started = performance.now();
    const fields = () => ({ provider: "stripe", eventId: event.id, type: event.type, durationMs: Math.round((performance.now() - started) * 10) / 10 });
    try {
      const read = await readStripeEvent(db, deps.stripe, orgId, event);
      const timing: OrderTiming | undefined = !event.livemode && serverTimingEnabled() ? {} : undefined;
      const receipt = await receiveEvent(db, orgId, read, { route, refundOwned, stripe: deps.stripe }, timing);
      if (timing?.commitMs !== undefined) appendServerTiming(c, "order-commit", timing.commitMs);
      logger.info("webhook.stripe", { ...fields(), outcome: receipt });
      // Mail first, and also for a receipt that was already processed: a redelivery means the first response may never have reached Stripe,
      // and this process may be the first that can send what that commit queued. Delivery claims only what is due, so it costs nothing when there is none.
      // Declines wait for the scheduled worker so a successful retry can suppress the notice.
      if (email && event.type !== "payment_intent.payment_failed") void deliverEmailsInBackground(db, email);
      if (opts.events && receipt !== "ignored") deliverWebhooksInBackground(db, opts.events, orgId);
      // A payment that was marked for closure siblings is now committed: end their Stripe sessions at once (best effort, and bounded: a slow
      // Stripe must not use up this invocation. The mark stays, and the sweeper is the backstop). A redelivery repeats it; it is idempotent.
      if (event.type === "checkout.session.expired") await dropCoupon(deps.stripe, checkoutIdOf(orgId, event.data.object as unknown as SessionLike), closeBudgetMs);
      if (deps.stripe && (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")) {
        const checkoutId = checkoutIdOf(orgId, event.data.object as unknown as SessionLike);
        await closeWithinBudget(db, deps.stripe, orgId, checkoutId, closeBudgetMs);
      }
      // A gift card checkout's standalone tax becomes reportable once the order is paid, and each refund reverses its share of it. Both repeat on a
      // redelivery if Stripe or the write failed, and a replay runs the same step (checkout/tax-sale.ts).
      await afterEvent(db, deps.stripe, orgId, event, settlementTax(deps.stripe, deps.tax));
      // A discount code that has discounted its last cycle leaves the Stripe subscription before the next one; a failure answers 500 and Stripe's
      // redelivery runs it again (src/subscriptions/discounts.ts).
      if (deps.stripe && event.type === "invoice.paid") await detachSpentDiscounts(db, deps.stripe, orgId, invoiceSubscription(read.data.object as unknown as InvoiceLike));
      if (deps.stripe && event.type === "invoice.paid") {
        await recoverInvoiceRisk(db, deps.stripe, orgId, read.data.object as unknown as InvoiceLike, livemode);
      }
      if (receipt !== "ignored" && (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")) {
        trackBackgroundDelivery(drainStripeEvents(db, deps, orgId, Date.now() + 3000, 10)
          .catch(error => logger.error("stripe.replay.follow_up_failed", error, { orgId })));
      }
      return c.json({ received: true, receipt });
    } catch (error) {
      // A row the event needs is held by another request (an erasure of the buyer) and the wait ran out, or the two deadlocked: the event's transaction rolled back whole and is kept as failed. Stripe sends it
      // again on any answer but 2xx; the answer says so, and it is not a server error.
      if (lockFailure(error)) {
        log("warn", "webhook.stripe", { ...fields(), outcome: "busy", reason: (error as Error).message });
        return c.json({ error: "in_progress", message: "a row this event needs is in use by another request; nothing was changed. Send the event again" }, 409);
      }
      log("error", "webhook.stripe", { ...fields(), outcome: "failed", reason: "settlement_failed" });
      throw error;
    }
  };
  /** settleOrphanSubscription for a subscription's or an invoice's event. */
  const orphanSubscription = (stripe: StripePort, orgId: string, event: Stripe.Event) => {
    if (event.type.startsWith("customer.subscription.")) {
      const sub = event.data.object as unknown as { id: string; metadata?: Record<string, string> | null };
      return settleOrphanSubscription(db, stripe, orgId, sub.id, sub.metadata);
    }
    if (!event.type.startsWith("invoice.")) return Promise.resolve(false);
    const inv = event.data.object as unknown as InvoiceLike;
    return settleOrphanSubscription(db, stripe, orgId, invoiceSubscription(inv), invoiceMetadata(inv));
  };
  app.post("/webhooks/fraud/:provider/:orgId", async c => {
    const provider = c.req.param("provider");
    if (!isFraudProvider(provider)) return c.json({ error: "unknown provider" }, 404);
    const name = c.req.param("orgId");
    const routed = routedShopOf(c.env);
    const orgId = routed?.answer?.via === "stripeWebhook" && routed.answer.name === name ? routed.orgId : await resolveStripeWebhookShop(db, name);
    if (!orgId) return c.json({ error: "unknown org" }, 404);
    setOrgId(orgId);
    if (!servesShop(deps.paymentsShop, orgId)) return c.json({ error: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }, 503);
    try { return await receiveFraudWebhook(db, orgId, provider, c.req.raw, undefined, opts.env); }
    catch { return c.json({ error: "fraud event unavailable" }, 503); }
  });
  app.post("/webhooks/payments/:provider/:orgId", async c => {
    try { return await receive(c); }
    catch { return c.json({ error: "payment event unavailable" }, 503); }
  });
  registerConnectWebhooks(app, db, env, async (c, event, route, retired) => {
    const { orgId, live } = route;
    const ignored = () => c.json({ received: true, receipt: "ignored" });
    if (!HANDLED.has(event.type)) return ignored();
    const run = async () => {
      if (!servesShop(deps.paymentsShop, orgId)) return ignored();
      const owner = await eventOwner(db, orgId, event);
      if (owner && (owner.providerAccountId !== route.accountId || owner.merchantAccountId !== route.merchantAccountId)) return ignored();
      if (retired && !owner) return ignored();
      if (!owner && event.type.startsWith("payout.")) {
        const active = await stripeConnection(db, orgId, live);
        if (active?.accountId !== route.accountId) return ignored();
      }
      return ingest(c, orgId, event, route, owner, { ...deps, stripe: connectStripePort(live, event.account!, env) });
    };
    return opts.withShop ? opts.withShop(orgId, run) : run();
  });
  app.post("/webhooks/stripe/:orgId", receive);
  app.post("/webhooks/stripe", receive);
  return app;
}

/** Rehydrate outside the settlement lock. receiveEvent checks the lease again under the receipt lock. */
export async function replayStripeReceipt(db: Db, stripe: StripePort | undefined, orgId: string,
  row: { event_id: string; type: string; payload: unknown; provider_account_id: string | null; merchant_account_id: string | null }, leaseToken: NonNullable<EventHints["leaseToken"]>): Promise<"processed" | "duplicate" | "skipped"> {
  const event = row.payload as StripeEvent;
  if (event.id !== row.event_id || event.type !== row.type || typeof event.livemode !== "boolean") throw new Error("Invalid Stripe receipt");
  const route = row.provider_account_id && row.merchant_account_id
    ? await stripeConnection(db, orgId, event.livemode, { providerAccountId: row.provider_account_id, merchantAccountId: row.merchant_account_id })
    : await eventConnection(db, orgId, event);
  if (event.account && event.account !== route?.principal) throw new Error("Stripe account mismatch");
  if (route?.authMode === "connect_standard") {
    stripe = connectStripePort(event.livemode, route.principal, process.env);
  } else {
    const byok = byokPaymentsFor(orgId);
    if (event.livemode !== byok.livemode) throw new Error("Invalid Stripe receipt mode");
    if (paymentsFor(orgId).stripe !== byok.stripe) stripe = byok.stripe;
  }
  const candidate = await readStripeEvent(db, stripe, orgId, event);
  const receipt = await receiveEvent(db, orgId, candidate, {
    stripe, route, leaseToken, replay: true, refundOwned: await refundOwnership(db, stripe, orgId, event),
  });
  if (receipt === "ignored") return "skipped";
  if (stripe && (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")) {
    await closeWithinBudget(db, stripe, orgId, checkoutIdOf(orgId, event.data.object as unknown as SessionLike));
  }
  await afterEvent(db, stripe, orgId, event);
  if (stripe && event.type === "invoice.paid") await detachSpentDiscounts(db, stripe, orgId, invoiceSubscription(event.data.object as unknown as InvoiceLike));
  return receipt;
}

async function readStripeEvent(db: Db, stripe: StripePort | undefined, orgId: string, event: StripeEvent) {
  const refunds = await withRefundList(stripe, orgId, event);
  const lines = await withLineItems(stripe, orgId, refunds);
  const invoice = await withInvoiceLines(stripe, orgId, lines);
  return withInvoicePaymentError(stripe, orgId, await withInvoicePayment(db, stripe, orgId, invoice));
}
