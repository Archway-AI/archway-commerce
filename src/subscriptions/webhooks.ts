// What Stripe's subscription events do to contracts and orders. Each function takes the open transaction of the webhook that calls it (so one event
// is one all-or-nothing change), and is safe to run twice for the same event or the same invoice.
//
//   customer.subscription.created | updated | deleted   bring the contract in line with the subscription (status, next billing date)
//   invoice.paid                                        one order per invoice: the first invoice's order is the checkout's own (the invoice is
//                                                       recorded on it); a renewal makes a recurring order and a billing attempt that succeeded
//   invoice.payment_failed                              a billing attempt that failed, and the contract's last payment status
//   invoice.payment_action_required                     a challenged billing attempt (3-D Secure); the contract is unchanged
//
// An event for a subscription this deployment has no contract for yet (it arrived before its checkout.session.completed) is not guessed at: it fails,
// is kept unprocessed with the reason, and Stripe sends it again. An event for a subscription that is not this org's is ignored.
import { RENEWAL_TAX_UNMATCHED } from "../orders/line-tax-review.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { allocateOrderCountersInTx, reserveLegacyIdsBeforeStockInTx } from "../db/shop-counters.ts";
import { bundleParts } from "../bundles/stock.ts";
import { perVariant } from "../orders/stock.ts";
import type { OrderLineComponent } from "../db/schema.ts";
import {
  carts, checkouts, customers, inventoryAdjustments, inventoryLevels, locations, orderDiscounts, orderLines, orders, outbox, paymentTransactions, shops, subscriptionBillingAttempts, subscriptionContracts, variants,
} from "../db/schema.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { queueOrderCreated } from "../orders/common.ts";
import { loadPlans } from "./plans.ts";
import { contractAttributes, recurringLineAttributesOf } from "./custom-attributes.ts";
import { currentShopSettings, parseNonRecurringLineAttributeKeys } from "../shop/settings.ts";
import { assessOrder, lockChargeAssessment } from "../orders/risk.ts";
import { routeColumns } from "../payments/events.ts";
import { attachStripeSaleIntent } from "../orders/payment-intents.ts";
import { voidCardsForHold } from "../giftcards/products.ts";
import { processPaidOrder } from "../orders/processing.ts";
import { legacyIdsAfterStock, orderMarket, settlePayment } from "../checkout/orders.ts";
import type { OrderRow } from "../checkout/orders.ts";
import { formatRate, parseRate } from "../markets/convert.ts";
import { currentRate } from "../markets/store.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { LOCAL_DELIVERY_LEFT, routeLocalDelivery } from "../fulfillment/local-delivery.ts";
import { logger } from "../ops/log.ts";
import { lockHolders } from "../customer/holders.ts";
import type { EventCtx } from "../checkout/orders.ts";
import { readSavedCard, saveContractCard } from "./payment-methods.ts";
import type { PaymentError, StripePaymentMethodCard, StripePort } from "../checkout/stripe.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { trialDaysOf } from "./checkout.ts";
import { linkCycleCharge } from "./cycle-charges.ts";
import { addInterval, contractShipping, queueContractEvent, queueContractTransition, statusOf, syncCard, syncContract } from "./contracts.ts";
import { contractLineIds } from "./drafts.ts";
import { destinationProblems } from "./destination.ts";
import { countDiscountedCycle, discountValue, renewalDiscount } from "./discounts.ts";
import type { ContractRow, SubscriptionLike } from "./contracts.ts";
import { invoiceTax, renewalLineTaxes, renewalShippingTax, type InvoiceTaxDetails } from "./invoice-tax.ts";

type Ref = string | { id: string } | null | undefined;
const idOf = (value: Ref) => (typeof value === "string" ? value : value?.id ?? null);

export type InvoiceLike = InvoiceTaxDetails & {
  id: string; billing_reason?: string | null; currency?: string | null; amount_due?: number | null;
  created?: number | null;
  subscription?: Ref; payment_intent?: Ref; payments?: { data?: { payment?: { payment_intent?: Ref } | null }[] } | null;
  parent?: { subscription_details?: { subscription?: Ref; metadata?: Record<string, string> | null } | null } | null;
  subscription_details?: { metadata?: Record<string, string> | null } | null; metadata?: Record<string, string> | null;
  status_transitions?: { paid_at?: number | null } | null; attempt_count?: number | null;
  last_finalization_error?: { code?: string | null; message?: string | null } | null;
  /**
   * Set by the webhook (withInvoicePayment) from a fresh read of Stripe, never by Stripe itself, and stripped from a stored event before it is read
   * again. `archway_payment`: the invoice's only paid payment, a payment intent for its whole amount paid in its currency, with the intent's charge.
   * `archway_payment_lookup`: the payments list, or its one payment intent, could not be read, or the list held no paid payment.
   */
  archway_payment?: ListedPayment;
  archway_payment_lookup?: "failed" | "empty";
  /** Set by the webhook (withInvoiceLines): the invoice's lines came in pages and the rest could not be read from Stripe. */
  archway_lines_lookup?: "failed";
  /**
   * Set by the webhook (withInvoicePaymentError) on a failed invoice: the code, decline code and message of its payment intent's last payment error.
   * `archway_payment_error_lookup`: the intent, or the payments list that names it, could not be read.
   */
  archway_payment_error?: PaymentError;
  archway_payment_error_lookup?: "failed";
};

export type ListedPayment = { payment_intent: string; charge: string | null; amount: number; currency: string };

/** The subscription an invoice is for, in the shape of any API version (`subscription` on older ones, `parent.subscription_details` on newer). */
export const invoiceSubscription = (inv: InvoiceLike) => idOf(inv.subscription) ?? idOf(inv.parent?.subscription_details?.subscription);
export const invoiceMetadata = (inv: InvoiceLike): Record<string, string> => inv.parent?.subscription_details?.metadata ?? inv.subscription_details?.metadata ?? inv.metadata ?? {};
export const invoicePaymentIntent = (inv: InvoiceLike) => idOf(inv.payment_intent) ?? idOf(inv.payments?.data?.[0]?.payment?.payment_intent);
/** The intent an invoice names, or else the one its payments list names: the intent to lock on. Whether it is linked is decided in the transaction. */
export const invoiceCandidateIntent = (inv: InvoiceLike) => invoicePaymentIntent(inv) ?? inv.archway_payment?.payment_intent ?? null;

/**
 * The listed intent, when it may be linked to an order whose Stripe sale on it will be `saleMinor`. Read in the transaction, under the intent's lock
 * (handleEvent), so two invoices of one intent are decided one after the other. The one rule for every sale an invoice books on an intent: the sale
 * is exactly what that intent paid toward this invoice, so a refund on it can never take another invoice's or another order's share. The intent is
 * also in the contract's currency, no other order has it as its own intent, and no succeeded Stripe sale is on it yet, of any order, this one included
 * (an order edit's payment): the database allows one per intent (cm__stripe_sale_payment_once). The one sale that may become the intent's is this
 * order's Checkout sale, which is still on its session id until attachStripeSaleIntent re-points it.
 */
async function linkableIntent(tx: Tx, orgId: string, contract: ContractRow, inv: InvoiceLike, saleMinor: bigint | null, ownOrderId: string | null): Promise<ListedPayment | null> {
  const listed = inv.archway_payment;
  if (!listed || saleMinor === null || BigInt(listed.amount) !== saleMinor || listed.currency.toUpperCase() !== contract.currency.toUpperCase()) return null;
  const [order] = await tx.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.stripePaymentIntentId, listed.payment_intent), ownOrderId ? ne(orders.id, ownOrderId) : undefined)).limit(1);
  if (order) return null;
  const t = paymentTransactions;
  const [sale] = await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), eq(t.provider, "stripe"), eq(t.kind, "sale"), eq(t.status, "succeeded"),
    eq(t.providerPaymentId, listed.payment_intent))).limit(1);
  return sale ? null : listed;
}

async function contractOf(tx: Tx, orgId: string, subscriptionId: string, what: string): Promise<ContractRow> {
  const t = subscriptionContracts;
  const [contract] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.billingEngine, "stripe_billing"), eq(t.stripeSubscriptionId, subscriptionId))).for("update");
  if (!contract) throw new Error(`${what} is for subscription ${subscriptionId}, which has no contract yet (its checkout.session.completed has not been processed)`);
  return contract;
}

/**
 * Whether the event was made before the contract last changed. The contract's `updated_at` is the time of the last event applied (or of the
 * last local change), and Stripe's `created` has second resolution, so an event of the same second still applies. A stale event must not
 * restore what a newer event, or a local cancel, has since changed.
 */
const staleFor = (contract: Pick<ContractRow, "updatedAt">, ctx: EventCtx) => Math.floor(ctx.now.getTime() / 1000) < Math.floor(contract.updatedAt.getTime() / 1000);

type ContractRevision = Pick<ContractRow, "id" | "version" | "status" | "updatedAt" | "stripePaymentMethodId" | "stripePaymentMethodSyncedAt">;

/** Whether the event names another card than the contract's in the second its card was last set: Stripe dates events to the second, so it cannot be ordered. */
const cardUnordered = (contract: ContractRevision, sub: SubscriptionLike, ctx: EventCtx) => sub.default_payment_method !== undefined && !!contract.stripePaymentMethodSyncedAt
  && Math.floor(ctx.now.getTime() / 1000) === Math.floor(contract.stripePaymentMethodSyncedAt.getTime() / 1000) && idOf(sub.default_payment_method) !== contract.stripePaymentMethodId;

/** Stripe's timestamps cannot order conflicting changes within one second, or distinguish a late skip from a resume. */
function subscriptionOrder(contract: ContractRevision, ctx: EventCtx, sub: SubscriptionLike) {
  // Stripe never reopens a cancelled subscription, so its cancellation is final whenever it arrives: an older one still ends a contract that a newer
  // snapshot (a recovery's read, made before Stripe's cancellation reached it) left active.
  const finalCancel = sub.status === "canceled" && contract.status !== "cancelled";
  const stale = staleFor(contract, ctx) && !finalCancel;
  const unordered = !stale && !finalCancel && statusOf(sub).status !== contract.status
    && (Math.floor(ctx.now.getTime() / 1000) === Math.floor(contract.updatedAt.getTime() / 1000)
      || (contract.status === "paused" && !!sub.pause_collection?.resumes_at));
  return { stale, unordered, needsRead: unordered || cardUnordered(contract, sub, ctx) };
}

type SubscriptionRead = {
  current?: SubscriptionLike;
  before?: ContractRevision;
  pm: StripePaymentMethodCard | null;
};

/** Resolve ties before entering the transaction. Recheck the basis for this read under the contract lock below. */
export async function prepareSubscriptionEvent(db: Db, ctx: EventCtx, sub: SubscriptionLike, stripe: StripePort, read: (id: string) => Promise<SubscriptionLike>): Promise<SubscriptionRead> {
  const t = subscriptionContracts;
  const [before] = await db.select({
    id: t.id, version: t.version, status: t.status, updatedAt: t.updatedAt,
    stripePaymentMethodId: t.stripePaymentMethodId, stripePaymentMethodSyncedAt: t.stripePaymentMethodSyncedAt,
  }).from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.billingEngine, "stripe_billing"), eq(t.stripeSubscriptionId, sub.id)));
  const current = before && subscriptionOrder(before, ctx, sub).needsRead ? await read(sub.id) : undefined;
  const pm = await readSavedCard(stripe, ctx.orgId, (current ?? sub).default_payment_method);
  return { before, current, pm };
}

export async function applySubscriptionEvent(tx: Tx, ctx: EventCtx, sub: SubscriptionLike, prepared?: SubscriptionRead): Promise<void> {
  if (sub.metadata?.org_id !== ctx.orgId) return;
  const contract = await contractOf(tx, ctx.orgId, sub.id, "Subscription event");
  const { stale, unordered, needsRead } = subscriptionOrder(contract, ctx, sub);
  const current = needsRead ? prepared?.current : undefined;
  if (prepared && needsRead) {
    const { before } = prepared;
    if (!current || !before || before.id !== contract.id || before.version !== contract.version || before.updatedAt.getTime() !== contract.updatedAt.getTime() ||
      before.stripePaymentMethodId !== contract.stripePaymentMethodId || before.stripePaymentMethodSyncedAt?.getTime() !== contract.stripePaymentMethodSyncedAt?.getTime()) {
      throw new Error("Subscription changed while resolving concurrent Stripe events, retry with a fresh read");
    }
  }
  const card = { default_payment_method: (current ?? sub).default_payment_method, archway_read_at: current?.archway_read_at };
  if (stale) {
    const synced = await syncCard(tx, contract, card, ctx.now);
    await saveContractCard(tx, contract, synced, ctx.now, prepared?.pm);
    logger.warn("subscription.stale_event_ignored", { eventId: ctx.eventId, contractId: contract.id, eventAt: ctx.now.toISOString(), contractUpdatedAt: contract.updatedAt.toISOString() });
    return;
  }
  const synced = await syncContract(tx, ctx.orgId, contract, { ...(unordered && current ? current : sub), ...card }, ctx.now, { unchecked: !prepared });
  await saveContractCard(tx, contract, synced ?? contract, ctx.now, prepared?.pm);
}

type AttemptStatus = (typeof subscriptionBillingAttempts.$inferInsert)["status"];
/**
 * One attempt per invoice event, and its webhook. `cycle`: the cycle a cycle invoice bills (the contract's `cyclesBilled` before it is paid), so a
 * billing attempt that claimed that cycle and waited for Stripe's schedule takes this invoice (cycle-charges.ts).
 */
const attempt = async (tx: Tx, ctx: EventCtx, c: ContractRow, inv: InvoiceLike, v: { status: AttemptStatus; orderId?: string; amount: bigint; code?: string | null; declineCode?: string | null; message?: string | null; cycle?: number }) => {
  if (v.cycle !== undefined && inv.billing_reason === "subscription_cycle") await linkCycleCharge(tx, ctx.orgId, c.id, inv.id, v.cycle);
  // An invoice is paid once: the same invoice announced under another event id is not another success.
  if (v.status === "success") {
    const a = subscriptionBillingAttempts;
    const [done] = await tx.select({ id: a.id }).from(a).where(and(eq(a.orgId, ctx.orgId), eq(a.contractId, c.id), eq(a.stripeInvoiceId, inv.id), eq(a.status, "success")));
    if (done) return;
  }
  // The attempt's amount is the invoice's, so it carries the invoice's currency: a first invoice in another currency than the contract's (whose order
  // links none of its money) is never shown as that amount in the contract's currency.
  const currency = inv.currency?.toUpperCase() ?? c.currency;
  const [row] = await tx.insert(subscriptionBillingAttempts).values({
    ...routeColumns(c), providerInvoiceId: inv.id,
    orgId: ctx.orgId, id: randomUUIDv7(), contractId: c.id, eventId: ctx.eventId, stripeInvoiceId: inv.id, status: v.status, orderId: v.orderId ?? null, amountMinor: v.amount,
    currency, errorCode: v.code ?? null, declineCode: v.declineCode ?? null, errorMessage: v.message ?? null, attemptedAt: ctx.now,
  }).onConflictDoNothing().returning();
  if (row) await tx.insert(outbox).values({
    orgId: ctx.orgId, id: randomUUIDv7(), topic: `subscription_billing_attempts/${v.status}`,
    payload: {
      id: row.id, subscription_contract_id: Number(c.legacyId), invoice_id: inv.id, order_id: v.orderId ?? null, amount_minor: v.amount.toString(), currency,
      error_code: v.code ?? null, error_message: v.message ?? null, ready: true, completed_at: ctx.now.toISOString(),
    },
  });
};

/**
 * The customer of a subscription's contract, taken before the contract's row and before the counter row a renewal's order may take (the lock order, src/customer/holders.ts): an erasure of them holds their row and the
 * order's insert waits for it; a transaction that waits there holding the event's row, the contract or the counter row holds up everything that needs one of those. Nothing to take when there is no contract yet.
 */
export async function lockContractCustomer(tx: Tx, orgId: string, subscriptionId: string): Promise<void> {
  const t = subscriptionContracts;
  const [peek] = await tx.select({ customerId: t.customerId }).from(t).where(and(eq(t.orgId, orgId), eq(t.billingEngine, "stripe_billing"), eq(t.stripeSubscriptionId, subscriptionId)));
  if (peek) await lockHolders(tx, orgId, { ids: [peek.customerId] });
}

export async function applyInvoicePaid(tx: Tx, ctx: EventCtx, inv: InvoiceLike): Promise<void> {
  const { orgId } = ctx;
  const subscriptionId = invoiceSubscription(inv);
  if (!subscriptionId || invoiceMetadata(inv).org_id !== orgId) return; // not a subscription invoice, or not this org's
  await lockContractCustomer(tx, orgId, subscriptionId);
  const contract = await contractOf(tx, orgId, subscriptionId, `Invoice ${inv.id}`);
  const paid = BigInt(inv.amount_paid ?? 0);
  // An intent the invoice itself names is taken as it always was. One read from its payments list (withInvoicePayment) is linked only by linkableIntent.
  const named = invoicePaymentIntent(inv);
  // When that list, or its one payment intent, could not be read, or the list was empty, an event that would make or update an order fails and Stripe sends it again; a list of
  // payments none of which can be linked goes on as before F3.
  const lookupFailed = () => {
    if (paid > 0n && !named && inv.archway_payment_lookup) throw new Error(`Invoice ${inv.id} is paid but names no payment intent, and its payments list (or the listed payment intent) could not be read, or the list was empty`);
  };
  await lockChargeAssessment(tx, orgId, invoiceCandidateIntent(inv));

  const [known] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeInvoiceId, inv.id)));
  // The invoice of the checkout itself: its order is made by the session (checkout.session.completed), which may not have named the invoice. A contract
  // made through the Admin API has no such order: its first invoice is the trial's, for nothing, until its next billing date (drafts.ts createContract),
  // which is not a cycle and makes nothing below.
  const first = known ?? (inv.billing_reason === "subscription_create" && contract.originOrderId
    ? (await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, contract.originOrderId))))[0] : undefined);
  if (first) {
    if (!first.stripeCheckoutSessionId) throw new Error("Stripe invoice has no matching Stripe order");
    lookupFailed();
    // The sale that becomes refundable on the intent is the order's own Checkout sale, re-pointed to it (attachStripeSaleIntent).
    const t = paymentTransactions;
    const [sessionSale] = await tx.select({ amountMinor: t.amountMinor }).from(t).where(and(eq(t.orgId, orgId), eq(t.orderId, first.id), eq(t.provider, "stripe"),
      eq(t.kind, "sale"), eq(t.status, "succeeded"), eq(t.stripeSessionId, first.stripeCheckoutSessionId), eq(t.providerPaymentId, first.stripeCheckoutSessionId)));
    const listed = named ? null : await linkableIntent(tx, orgId, contract, inv, sessionSale?.amountMinor ?? null, first.id);
    const intent = named ?? listed?.payment_intent ?? null;
    const linkedIntent = !first.stripePaymentIntentId && intent;
    const charge = listed?.charge ?? null;
    if (first.stripeInvoiceId !== inv.id || linkedIntent || (charge && !first.stripeChargeId)) {
      const [linked] = await tx.update(orders).set({
        providerInvoiceId: first.providerInvoiceId ?? inv.id, providerPaymentId: first.providerPaymentId ?? intent, providerChargeId: first.providerChargeId ?? charge,
        stripeInvoiceId: first.stripeInvoiceId ?? inv.id, stripePaymentIntentId: first.stripePaymentIntentId ?? intent ?? null,
        stripeChargeId: first.stripeChargeId ?? charge })
        .where(and(eq(orders.orgId, orgId), eq(orders.id, first.id))).returning();
      // The first invoice's charge is now this order's: assess it, then let the paid order go on (it still waits for Stripe's charge to fulfil).
      if (linkedIntent) {
        await attachStripeSaleIntent(tx, orgId, first.stripeCheckoutSessionId, intent, linked.id);
        const assessed = (await assessOrder(tx, orgId, linked.id, ctx.now)).order;
        await voidCardsForHold(tx, assessed); // a hold after the session issued its gift cards voids them (src/giftcards/products.ts)
        await processPaidOrder(tx, assessed, true);
      }
    }
    // A trial's signup invoice, for nothing, is no billing attempt, whenever it arrives: the first is the trial's end, a cycle's invoice. Decided by the
    // invoice (the subscription's first, for 0) and the checkout's trial, never by the cycles billed so far.
    if (paid === 0n && inv.billing_reason === "subscription_create" && await signedUpOnTrial(tx, orgId, contract)) return;
    await attempt(tx, ctx, contract, inv, { status: "success", orderId: first.id, amount: paid });
    return;
  }
  // Only an invoice for a billing cycle is a delivery to ship. Stripe also invoices plan changes (`subscription_update`), thresholds,
  // manual invoices and the like: they are money, not a cycle, so they make no order, commit no stock and advance nothing.
  if (inv.billing_reason !== "subscription_cycle") {
    logger.warn("subscription.invoice_not_a_cycle", { invoiceId: inv.id, contractId: contract.id, billingReason: inv.billing_reason ?? null });
    return;
  }
  lookupFailed();
  // A renewal's tax is matched line by line: an order is never made from a partial page of them. The event fails and Stripe sends it again.
  if (inv.archway_lines_lookup) throw new Error(`Invoice ${inv.id} has more lines than its event carries, and the rest could not be read from Stripe`);
  // A renewal's sale is what the invoice says was paid.
  const listed = named ? null : await linkableIntent(tx, orgId, contract, inv, paid, null);
  await createRecurringOrder(tx, ctx, contract, inv, paid, named ?? listed?.payment_intent ?? null, listed?.charge ?? null);
}

/** Whether the contract's checkout had a plan with a trial (its snapshot keeps each line's plan, with its trial days). */
async function signedUpOnTrial(tx: Tx, orgId: string, contract: ContractRow) {
  if (!contract.checkoutId) return false;
  const [row] = await tx.select({ lines: checkouts.lines }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, contract.checkoutId)));
  return trialDaysOf((row?.lines ?? []) as SnapshotLine[]) > 0;
}

/**
 * One order for a renewal's invoice: the contract's lines at their contract price, less the discount code Stripe bills the cycle with (discounts.ts:
 * what the pricing engine took off each line at the commit, the amount of the Stripe coupon), what Stripe took, and the stock to ship it from.
 */
async function createRecurringOrder(tx: Tx, ctx: EventCtx, contract: ContractRow, inv: InvoiceLike, paid: bigint, intent: string | null, charge: string | null) {
  const { orgId, now } = ctx;
  // A contract made through the Admin API has no origin order or checkout: it ships to its own delivery method, and its renewals hang on a cart of their own.
  const [origin] = contract.originOrderId ? await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, contract.originOrderId))) : [];
  const [originCheckout] = contract.checkoutId
    ? await tx.select({ cartId: checkouts.cartId }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, contract.checkoutId))) : [];
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
  // Read, not locked: the order's number comes from the shop's counters (src/db/shop-counters.ts), and nothing here writes the shop row.
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new Error(`Shop ${orgId} does not exist`);

  const currency = contract.currency;
  // A renewal is booked in the contract's currency: an invoice in another is never booked as if it were (the event fails, and is kept with the reason).
  if (inv.currency && inv.currency.toUpperCase() !== currency) throw new Error(`Invoice ${inv.id} is in ${inv.currency.toUpperCase()}, contract ${contract.id} in ${currency}`);
  const terms = await renewalTerms(tx, orgId, inv, currency, shop.currency.trim(), origin, now);
  const subtotal = contract.lines.reduce((sum, l) => sum + BigInt(l.unitMinor) * BigInt(l.quantity), 0n);
  const shipping = contract.deliveryPriceMinor;
  const tax = invoiceTax(inv);
  // Keep the checkout's routing metadata and match the shipping invoice line by its effective title.
  const { address: shippingAddress, title: shippingName, originMethod } = contractShipping(contract, origin);
  // The contract's discount code, while it has cycles left: each line's share, by the line's id, as the commit stored it. Stripe took it off the total.
  const applied = await renewalDiscount(tx, orgId, contract.id);
  const lineIds = contractLineIds(contract);
  const lineDiscounts = lineIds.map((id) => BigInt(applied?.allocations.find((a) => a.lineId === id)?.amountMinor ?? "0"));
  const discount = applied?.amountMinor ?? 0n;
  const receipts = renewalLineTaxes(contract.lines, shipping, inv, shippingName ?? "Shipping", discount);
  const shippingTax = renewalShippingTax(contract.lines, shipping, inv, shippingName ?? "Shipping", discount);
  const total = subtractMinor(subtotal + shipping + tax, discount);
  const stripeTotal = BigInt(inv.total ?? inv.amount_paid ?? 0);
  const reasons: string[] = [];
  const holds: string[] = [];
  if (tax > 0n && receipts.some(r => r === null)) reasons.push(RENEWAL_TAX_UNMATCHED);
  if (stripeTotal !== total) {
    const reason = `Stripe invoiced ${stripeTotal} but the subscription's lines come to ${total} (minor units)`;
    reasons.push(reason);
    holds.push(reason);
  }
  if (applied && sumMinor(lineDiscounts) !== discount) {
    const reason = `The discount code ${applied.code} was worked out for lines this subscription no longer has`;
    reasons.push(reason);
    holds.push(reason);
  }
  // Only checkout contracts get their own address exclusively through a draft. Admin contracts can start with a merchant-supplied address.
  if (origin && contract.deliveryMethod?.address && contract.lines.some((l) => l.requiresShipping)) {
    for (const reason of await destinationProblems(tx, orgId, contract, contract.deliveryMethod.address)) {
      reasons.push(reason);
      holds.push(reason);
    }
  }
  const value = applied ? discountValue(applied) : null;
  const allocationOf = (i: number) => applied && value && lineDiscounts[i] > 0n
    ? [{ code: applied.code, discountCodeId: applied.discountCodeId, kind: value.kind, percentOff: value.kind === "percentage" ? value.percentOff : null, amountMinor: lineDiscounts[i].toString() }] : [];

  const orderId = randomUUIDv7();
  const checkoutId = randomUUIDv7();
  // From the block the event preallocated (src/db/shop-counters.ts), else from the counter row.
  const { orderNumber: number, legacyIds: [orderLegacyId] } = await allocateOrderCountersInTx(tx, orgId, 1);

  // The bookkeeping checkout every order hangs on (orders.checkout_id is not null): completed, never open, holding no stock and no discount use. Its cart
  // is the origin checkout's, or for a contract no checkout started a completed bookkeeping cart that no key opens (as the importer makes one).
  const cartId = originCheckout?.cartId ?? randomUUIDv7();
  if (!originCheckout) {
    await tx.insert(carts).values({ orgId, id: cartId, token: `subscription-renewal-${orderId}`, keySha256: "subscription-renewal", currency, status: "completed", createdAt: now, updatedAt: now });
  }
  const extraExcluded = contract.lines.some((l) => l.attributes?.length)
    ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
    : [];
  const renewalLineAttrs = (attributes: readonly { key: string; value: string }[]) => recurringLineAttributesOf(attributes, extraExcluded);
  const snapshot: SnapshotLine[] = contract.lines.map((l, i) => ({
    lineId: receipts[i]?.reference ?? `${orderId}:${i}`, ...(receipts[i] ? { taxMinor: receipts[i].taxMinor.toString() } : {}), variantId: l.variantId, productId: l.productId, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku,
    quantity: l.quantity, unitMinor: l.unitMinor, discountMinor: lineDiscounts[i].toString(), requiresShipping: l.requiresShipping, attributes: renewalLineAttrs(l.attributes), allocations: allocationOf(i),
  }));
  const [bookkeeping] = await tx.insert(checkouts).values({
    ...routeColumns(contract), providerPaymentId: intent,
    orgId, id: checkoutId, cartId, cartVersion: 0, status: "completed", currency, subtotalMinor: subtotal, discountMinor: discount, shippingMinor: shipping,
    taxMinor: tax, totalMinor: total, lines: snapshot, expiresAt: now, mode: "recurring", createdAt: now, ...terms,
  }).returning();
  const [order] = await tx.insert(orders).values({
    ...routeColumns(contract), providerPaymentId: intent, providerChargeId: charge, providerInvoiceId: inv.id, providerAmountTotalMinor: stripeTotal,
    orgId, id: orderId, legacyId: orderLegacyId, number, checkoutId, customerId: contract.customerId, email: customer.email, phone: customer.phone, currency,
    // The same renewal in the shop's currency, at the rate its bookkeeping checkout froze, as a checkout's order is (checkout/orders.ts orderMarket).
    ...orderMarket(bookkeeping, { subtotal, discount, shipping, tax }),
    subtotalMinor: subtotal, discountMinor: discount, shippingMinor: shipping, shippingTaxMinor: shippingTax, taxMinor: tax, totalMinor: total, stripeAmountTotalMinor: stripeTotal, financialStatus: "pending",
    attentionReason: reasons.length ? reasons.join("; ") : null, holdReason: holds.length ? holds.join("; ") : null, shippingAddress, billingAddress: origin?.billingAddress ?? null,
    // Preserve routing even when shipping is waived, so local delivery still uses the zone's location.
    shippingMethod: shipping > 0n || ((originMethod || contract.deliveryMethod) && contract.lines.some((l) => l.requiresShipping))
      ? { ...originMethod, title: shippingName ?? "Subscription delivery", amountMinor: shipping.toString() } : null, note: contract.note,
    // The contract's attributes, as Shopify's renewal order carries them (its note_attributes); a contract made before 0789 has its origin order's.
    attributes: await contractAttributes(tx, contract, origin ?? null),
    // The order of an invoice has no Checkout Session; the invoice's id stands in the column that is not null and unique.
    stripeCheckoutSessionId: `invoice:${inv.id}`, stripePaymentIntentId: intent, stripeChargeId: charge, placedAt: now, createdAt: now, updatedAt: now,
    subscriptionContractId: contract.id, stripeInvoiceId: inv.id,
  }).returning();
  // A bundle on a renewal goes the way it does at checkout: its parts, as they are now, are what the order commits and later moves.
  const bundled = await bundleParts(tx, orgId, contract.lines.map((l) => l.variantId));
  const plans = await loadPlans(tx, orgId, contract.lines.filter((l) => !l.sellingPlanLegacyId).map((l) => l.sellingPlanId));
  await tx.insert(orderLines).values(contract.lines.map((l, i) => ({
    sellingPlanId: l.sellingPlanLegacyId ? BigInt(l.sellingPlanLegacyId) : plans.get(l.sellingPlanId)?.plan.legacyId,
    orgId, id: randomUUIDv7(), orderId, variantId: l.variantId, productId: l.productId, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku,
    quantity: l.quantity, unitPriceMinor: BigInt(l.unitMinor), discountMinor: lineDiscounts[i], taxMinor: receipts[i]?.taxMinor ?? 0n,
    taxReference: receipts[i]?.reference, taxRecoveryState: receipts[i] ? "known" as const : "review" as const, requiresShipping: l.requiresShipping, attributes: renewalLineAttrs(l.attributes),
    components: bundled.get(l.variantId) ?? [],
  })));
  // The code's row, as a checkout's order has one per discount. A cycle Stripe billed as the contract expects counts one of the code's cycles.
  if (applied && value && discount > 0n) {
    await tx.insert(orderDiscounts).values({
      orgId, id: randomUUIDv7(), orderId, discountCodeId: applied.discountCodeId, code: applied.code, kind: value.kind, percentOff: value.kind === "percentage" ? value.percentOff : null, amountMinor: discount,
    });
    if (!holds.length) await countDiscountedCycle(tx, orgId, applied, now);
  }
  // Every legacy id the rest of this transaction may take, before its first stock row (src/db/shop-counters.ts): a short block is topped up here.
  await reserveLegacyIdsBeforeStockInTx(tx, orgId, legacyIdsAfterStock(contract.lines.map((l) => ({ quantity: l.quantity, components: bundled.get(l.variantId) })), false));
  const stockProblem = await commitStock(tx, orgId, orderId, contract.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, components: bundled.get(l.variantId) })));
  if (stockProblem) {
    reasons.push(stockProblem);
    await tx.update(orders).set({ attentionReason: reasons.join("; ") }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  }
  // Its fulfilment orders, one per location the stock was committed at, then moved to a local delivery zone's location, as a checkout's order is when
  // it is placed (checkout/orders.ts): before the payment settles, because settling can fulfil the order automatically.
  const [placed] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  await syncFulfillmentOrders(tx, placed, now);
  if ((await routeLocalDelivery(tx, placed, now)).left) {
    reasons.push(LOCAL_DELIVERY_LEFT);
    await tx.update(orders).set({ attentionReason: reasons.join("; ") }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  }
  const riskAssessed = await settlePayment(tx, ctx, orderId, intent ?? inv.id, paid, "succeeded", inv.currency ?? null);
  const [final] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  await queueOrderCreated(tx, final, { subscriptionContractId: Number(contract.legacyId) });
  if (!riskAssessed) await assessOrder(tx, orgId, orderId, now);
  await attempt(tx, ctx, contract, inv, { status: "success", orderId: order.id, amount: paid, cycle: contract.cyclesBilled });

  const periodEnd = inv.lines?.data?.[0]?.period?.end;
  const next = periodEnd ? new Date(periodEnd * 1000) : null;
  const current = !staleFor(contract, ctx) && (!next || !contract.nextBillingAt || next >= contract.nextBillingAt);
  const [row] = await tx.update(subscriptionContracts).set({
    cyclesBilled: contract.cyclesBilled + 1, version: contract.version + 1,
    ...(current ? {
      lastPaymentStatus: "succeeded" as const, lastBillingError: null, updatedAt: now,
      status: contract.status === "failed" ? "active" as const : contract.status,
      nextBillingAt: contract.status === "cancelled" ? null
        : next ?? addInterval(contract.nextBillingAt ?? now, contract.billingInterval, contract.billingIntervalCount),
    } : {}),
  }).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contract.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  await queueContractTransition(tx, orgId, contract.status, row);
}

/**
 * The market terms a renewal's order is booked at: the market of the order that started the contract, whether its prices included tax, and for a
 * contract in another currency than the shop's the rate to the shop currency. That rate is the one stored for the pair when the invoice was made (what the
 * shop's market prices at then), else the one the origin order froze. A renewal with neither is not booked: without its shop-currency amounts, reports
 * would count it as shop money. The event fails with the reason and Stripe sends it again, by when a rate may be stored.
 */
export async function renewalTerms(tx: Tx, orgId: string, inv: InvoiceLike, currency: string, shopCurrency: string, origin: OrderRow | undefined, now: Date) {
  const kept = { marketId: origin?.marketId ?? null, taxesIncluded: origin?.taxesIncluded ?? false };
  if (currency === shopCurrency) return { ...kept, shopCurrency: null, exchangeRate: "1", rateSource: null, rateFetchedAt: null };
  const at = inv.created ? new Date(inv.created * 1000) : now;
  const stored = await currentRate(tx, orgId, shopCurrency, currency, at);
  if (stored) return { ...kept, shopCurrency, exchangeRate: formatRate(parseRate(stored.rate)), rateSource: stored.source, rateFetchedAt: stored.fetchedAt };
  if (origin?.shopCurrency?.trim() === shopCurrency) return { ...kept, shopCurrency, exchangeRate: origin.exchangeRate, rateSource: "origin_order", rateFetchedAt: null };
  throw new Error(`Invoice ${inv.id} bills ${currency} and no ${shopCurrency}/${currency} exchange rate is stored, so its renewal's amounts in ${shopCurrency} cannot be known`);
}

/** The contract of an unpaid invoice of this org, or null when the invoice is not this org's or has been paid already (a late event: the invoice's outcome is the success). */
async function unpaidInvoiceContract(tx: Tx, ctx: EventCtx, inv: InvoiceLike): Promise<ContractRow | null> {
  const subscriptionId = invoiceSubscription(inv);
  if (!subscriptionId || invoiceMetadata(inv).org_id !== ctx.orgId) return null;
  const contract = await contractOf(tx, ctx.orgId, subscriptionId, `Invoice ${inv.id}`);
  const a = subscriptionBillingAttempts;
  const [paidAlready] = await tx.select({ id: a.id }).from(a).where(and(eq(a.orgId, ctx.orgId), eq(a.contractId, contract.id), eq(a.stripeInvoiceId, inv.id), eq(a.status, "success")));
  if (paidAlready) {
    logger.warn("subscription.late_failure_ignored", { eventId: ctx.eventId, contractId: contract.id, invoiceId: inv.id });
    return null;
  }
  return contract;
}

export async function applyInvoiceFailed(tx: Tx, ctx: EventCtx, inv: InvoiceLike): Promise<void> {
  const { orgId, now } = ctx;
  if (inv.archway_payment_error_lookup) throw new Error(`Invoice ${inv.id} failed, and its payment intent's error could not be read from Stripe`);
  const contract = await unpaidInvoiceContract(tx, ctx, inv);
  if (!contract) return;
  // The card's error is on the payment intent; an invoice that has none (it could not be finalized) has its own.
  const error = inv.archway_payment_error;
  const code = error?.code ?? inv.last_finalization_error?.code ?? "payment_failed";
  const message = error?.message ?? inv.last_finalization_error?.message ?? "The payment for this invoice failed";
  await attempt(tx, ctx, contract, inv, { status: "failure", amount: BigInt(inv.amount_due ?? inv.total ?? 0), code, declineCode: error?.decline_code, message, cycle: contract.cyclesBilled });
  // The attempt is history and is kept; the contract's last payment status follows only an event newer than its last change.
  if (staleFor(contract, ctx)) {
    logger.warn("subscription.stale_event_ignored", { eventId: ctx.eventId, contractId: contract.id, eventAt: ctx.now.toISOString(), contractUpdatedAt: contract.updatedAt.toISOString() });
    return;
  }
  const [row] = await tx.update(subscriptionContracts).set({ lastPaymentStatus: "failed", lastBillingError: code, updatedAt: now, version: contract.version + 1 })
    .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contract.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
}

/**
 * A renewal whose payment needs the customer to authenticate it (3-D Secure): a challenged attempt. The payment is neither taken nor refused yet, so
 * the contract's payment status does not change; Stripe's invoice.paid or invoice.payment_failed follows.
 */
export async function applyInvoiceChallenged(tx: Tx, ctx: EventCtx, inv: InvoiceLike): Promise<void> {
  const contract = await unpaidInvoiceContract(tx, ctx, inv);
  if (!contract) return;
  await attempt(tx, ctx, contract, inv, {
    status: "challenged", amount: BigInt(inv.amount_due ?? inv.total ?? 0), code: "authentication_required", message: "The customer must authenticate this payment (3-D Secure).",
    cycle: contract.cyclesBilled,
  });
}

/**
 * Takes the stock a renewal ships out of the same places a checkout would (the default location first). A renewal has no hold to turn into a sale,
 * so it commits straight away; what is not there is noted on the order for a person, never refused (Stripe has already taken the money).
 */
export async function commitStock(tx: Tx, orgId: string, orderId: string, lines: { variantId: string; quantity: number; components?: OrderLineComponent[] }[]): Promise<string | null> {
  const wanted = perVariant(lines);
  if (!wanted.size) return null;
  const tracked = await tx.select({ id: variants.id }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, [...wanted.keys()]), eq(variants.inventoryTracked, true)));
  const problems: string[] = [];
  const places = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true), eq(locations.fulfillsOnlineOrders, true))).orderBy(sql`${locations.isDefault} desc`, asc(locations.id));
  const rank = new Map(places.map((p, i) => [p.id, i]));
  for (const { id: variantId } of [...tracked].sort((a, b) => a.id.localeCompare(b.id))) {
    let remaining = wanted.get(variantId)!;
    const levels = places.length ? (await tx.select().from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), inArray(inventoryLevels.locationId, places.map((p) => p.id))))
      .orderBy(inventoryLevels.locationId).for("no key update")).sort((a, b) => rank.get(a.locationId)! - rank.get(b.locationId)!) : [];
    for (const level of levels) {
      if (remaining === 0) break;
      const free = level.allowOversell ? remaining : Math.max(0, level.onHand - level.committed - level.reserved);
      const take = Math.min(remaining, free);
      if (take === 0) continue;
      await tx.update(inventoryLevels).set({ committed: sql`${inventoryLevels.committed} + ${take}`, version: sql`${inventoryLevels.version} + 1` })
        .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, level.locationId)));
      await tx.insert(inventoryAdjustments).values({
        orgId, id: randomUUIDv7(), variantId, locationId: level.locationId, committedDelta: take, reason: "order_placed", refType: "order", refId: orderId,
      });
      remaining -= take;
    }
    if (remaining > 0) problems.push(`no stock left to commit ${remaining} of variant ${variantId}`);
  }
  return problems.length ? `Stock ran short when this renewal was billed: ${problems.join(", ")}` : null;
}
