import { assertNoDoubleTaxation } from "../landed-cost/port.ts";
import { revokeDigitalGrants } from "../digital/store.ts";
import { prepareLandedCostCommit } from "../landed-cost/service.ts";
import { taxColumns } from "../tax/operations.ts";
// What a Stripe event does to the order tables. Every function takes the open transaction of the webhook that
// calls it, so one event is one all-or-nothing change, and every one is safe to run twice for the same session.
//
//   ensureOrder   a completed session -> one order (customer, lines, discounts, stock, checkout and cart state)
//   settlePayment the money side of that order: sale transactions, captured_minor, financial_status
//   cancelOrder   a failed async payment -> order cancelled, stock uncommitted
//   applyRefund   charge.refunded -> one cm__refunds row and refund transaction per refund, refunded_minor, a refunds/create outbox row each
//                 (a refund that arrives before its order is paid waits in cm__provider_events; applyEarlyRefunds applies it once money is captured)
import { checkoutStockLocks } from "./stock-lock.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, exists, inArray, isNull, ne, sql } from "drizzle-orm";
import { insertShape, prepared, projection } from "../db/prepared.ts";
import { allocateOrderCountersInTx, reserveLegacyIdsBeforeStockInTx } from "../db/shop-counters.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import type { Queryable, Tx } from "../db/client.ts";
import {
  agentPaymentAttempts, carts, checkouts, customers, discountCodes, inventoryAdjustments, inventoryLevels, inventoryReservations, orderDiscounts, orderLines,
  orders, paymentTransactions, postPurchaseOffers, products, providerEvents, refundLines, refunds, subscriptionContracts, subscriptionDiscounts, variants,
} from "../db/schema.ts";
import { loadPlans } from "../subscriptions/plans.ts";
import { copyCartMetafields, MAX_FIELDS as MAX_CART_METAFIELDS } from "../cart/metafields.ts";
import { countCodeUse, discountUseShard } from "../cart/store.ts";
import { disableRefundedProductCards } from "../giftcards/refunded-products.ts";
import { retireVoidedCards } from "../giftcards/products.ts";
import { LOCAL_DELIVERY_LEFT, routeLocalDelivery, shippingKindOf, zoneCoversAddress, zoneIdOfRate } from "../fulfillment/local-delivery.ts";
import { heldRanked, syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { insertShippingLines, shippingLinesOf } from "../orders/shipping-lines.ts";
import { AUTO_FULFIL, withSegment } from "../orders/attention.ts";
import { orderPayload, queueEvent, queueOrderCancelled } from "../orders/common.ts";
import { applyPendingRestockInTx } from "../orders/refund-restock.ts";
import { queueRefundCreated, queueRequestRefundCreated, requestOfRow } from "../orders/refund-webhook.ts";
import { lineStates, refreshFulfillmentState, releaseRemaining } from "../orders/state.ts";
import { recordConsentIn } from "../customer/consent.ts";
import { acceptsMarketing, pagePhoneOf, withoutHidden } from "./consent.ts";
import { finishTender, heldTender } from "../giftcards/tender.ts";
import { finishStoreCreditTender, heldStoreCreditTender } from "../customer/store-credit-tender.ts";
import { logger } from "../ops/log.ts";
import { CHECK_VIOLATION, pgError } from "./db-errors.ts";
import { AddressChangedHands, HoldersBusy, lockWaitFailed } from "../customer/holders.ts";
import type { CheckoutSession, StripeEvent } from "./stripe.ts";
import type { SnapshotLine } from "./start.ts";
import { attachContract } from "../subscriptions/contract-create.ts";
import { requestedRecurringShipping, trialSignup } from "../subscriptions/checkout.ts";
import { mailingAddress, mailingAddressFromStripe } from "../orders/address.ts";
import type { StripeAddressDetails } from "../orders/address.ts";
import { queueOrderCreated, queueOrderPaid, type PaymentTiming } from "../orders/common.ts";
import { openSchedules, placeDeferredBalance } from "../orders/deferred-balance.ts";
import { deferredBalance } from "../subscriptions/deferred.ts";
import type { OrderSnapshotLineInput } from "../events/archway-v1.ts";
import { attachStripeSaleIntent, orderOfPaymentIntent, recordStripeSale, routeMatches, stripeAccountFields, stripePaidMinor } from "../orders/payment-intents.ts";
import { flagRefundBeyondEdits } from "../orders/refund.ts";
import { assessOrder, lockChargeAssessment } from "../orders/risk.ts";
import { cancelOrderFraudEvaluations, openOrderFraudEvaluation } from "../fraud/service.ts";
import { bundleParts } from "../bundles/stock.ts";
import { exponentsOf, parseRate, shopMoneyOf } from "../markets/convert.ts";
import { countriesInMarket, packedMarkets, unpackMarkets, type PackedMarkets } from "../markets/store.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { placeTaxIncluded } from "../money/tax-inclusive.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import type { Route } from "../payments/port.ts";

export type OrderRow = typeof orders.$inferSelect;
export type EventCtx = { orgId: string; eventId: string; eventCreatedAt?: Date; now: Date; route?: Route | null };
/**
 * The market columns of an order: which market it was sold in, the rate the checkout froze, and the same order in the shop's currency.
 * An order placed in the shop's own currency keeps the shop columns empty (empty means "the same as the order's own amounts").
 * A renewal's order takes them from its bookkeeping checkout the same way (src/subscriptions/webhooks.ts).
 */
export function orderMarket(checkout: typeof checkouts.$inferSelect, parts: { subtotal: bigint; discount: bigint; shipping: bigint; tax: bigint }) {
  const shopCurrency = checkout.shopCurrency?.trim() ?? null;
  const converted = shopCurrency !== null && shopCurrency !== checkout.currency.trim();
  const shop = converted ? shopMoneyOf({ ...parts, tip: checkout.tipMinor }, parseRate(checkout.exchangeRate), exponentsOf(checkout.currency, shopCurrency)) : null;
  return {
    marketId: checkout.marketId, exchangeRate: checkout.exchangeRate, taxesIncluded: checkout.taxesIncluded,
    shopCurrency: shop ? shopCurrency : null,
    shopSubtotalMinor: shop?.subtotal ?? null, shopDiscountMinor: shop?.discount ?? null, shopShippingMinor: shop?.shipping ?? null,
    shopTaxMinor: shop?.tax ?? null, shopTotalMinor: shop?.total ?? null,
  };
}

/** How long a trial's signup event whose coupon receipt could not be read is left for Stripe to send again, before its order is made without it. */
const RECEIPT_RETRY_MS = 24 * 60 * 60 * 1000;

export type SessionLike = Pick<CheckoutSession, "id" | "payment_status" | "amount_total" | "currency" | "customer_details" | "customer_email" | "payment_intent" | "client_reference_id" | "metadata"> & {
  /** `subscription`: the session made a Stripe subscription, which becomes a contract (src/subscriptions). Absent or `payment`: a one-time purchase, as ever. */
  mode?: string | null;
  subscription?: string | { id: string } | null;
  customer?: string | { id: string } | null;
  invoice?: string | { id: string } | null;
  collected_information?: { shipping_details?: StripeAddressDetails | null } | null;
  shipping_details?: StripeAddressDetails | null;
  /** The shipping rate the shopper picked, and its cost before tax. Absent on a session with no shipping. */
  shipping_cost?: { amount_tax?: number | null; amount_subtotal?: number | null; amount_total?: number | null; shipping_rate?: unknown } | null;
  /** Each line's tax and, when Stripe gave it, its part of the session's coupon (`amount_discount`). The shipping line names no cart line. */
  line_items?: { has_more: boolean; data: { metadata?: Record<string, string> | null; amount_tax: number; amount_discount?: number }[] };
  /** Set by withLineItems (src/webhooks/stripe.ts) when a trial's line items, Stripe's receipt of its coupon, could not be read. */
  archway_line_items_lookup?: "failed";
  /** The rates the session offered, in the order Archway sent them. */
  shipping_options?: { shipping_amount?: number | null; shipping_rate?: unknown }[] | null;
  /** What Stripe worked out: `amount_tax` is the whole tax of the session (items and shipping). */
  total_details?: { amount_tax?: number | null; amount_shipping?: number | null; amount_discount?: number | null } | null;
  automatic_tax?: { enabled?: boolean | null; status?: string | null } | null;
  /** Optional charge id when settled synchronously from a direct PaymentIntent (agent checkout). */
  charge_id?: string | null;
  authorizationExpiresAt?: Date;
};

const reasonText = (reasons: string[]) => reasons.join("; ");
const addReason = (current: string | null, reason: string) => (current ? `${current}; ${reason}` : reason);

/** The address the buyer gave Stripe's page, lower-cased (null when the session carries none). A cart's own address reaches the session as `customer_email` (hosted) or through the page's updateEmail (elements). */
export const sessionBuyerEmail = (session: Pick<SessionLike, "customer_details" | "customer_email">): string | null =>
  (session.customer_details?.email ?? session.customer_email ?? "").trim().toLowerCase() || null;

/** Whether a session belongs to this org and names a checkout. Sessions made by anything else (a probe, another app) do not. */
export const checkoutIdOf = (orgId: string, session: Pick<SessionLike, "client_reference_id" | "metadata">): string | null =>
  session.metadata?.org_id === orgId ? (session.client_reference_id ?? session.metadata?.checkout_id ?? null) : null;

type CheckoutKey = [orgId: string, checkoutId: string];
// Materialize the checkout PK lookup first so PG18 always drives cm__carts_pkey on (chk.org_id, chk.cart_id)
// instead of mis-planning an O(N^2) Nested Loop or cm__carts_org_id_token_key scan when a new org has stale MCV stats.
const lockCheckoutCart = prepared<CheckoutKey, Pick<typeof carts.$inferSelect, "id" | "buyerEmail" | "billingAddress">>("lock_checkout_cart", sql`
  with chk as materialized (
    select co.org_id, co.cart_id, co.cart_version from base.cm__checkouts co
    where co.org_id = $1 and co.id = $2
  )
  select c.id, c.buyer_email as "buyerEmail",
    case when c.status = 'checking_out' and c.version = chk.cart_version + 1 then c.billing_address end as "billingAddress"
  from chk
  join base.cm__carts c on c.org_id = chk.org_id and c.id = chk.cart_id
  for update of c`);

const checkoutFields = allColumns(checkouts);
const orderFields = allColumns(orders);
const orderResult = projection(orderFields);
const newOrder = insertShape(orders, [
  "captureMethod", "authorizedMinor", "authorizationExpiresAt",
  "landedCostProvider", "landedCostAccountId", "landedCostMode", "landedCostQuoteId", "dutyMinor", "importTaxMinor", "customsFeeMinor",
  "paymentProvider", "providerAccountId", "merchantAccountId", "taxProvider", "taxAccountId", "stripeInvoiceId",
  "providerAmountTotalMinor", "providerSessionId", "providerPaymentId", "providerChargeId", "providerInvoiceId",
  "orgId", "id", "legacyId", "number", "checkoutId", "customerId", "email", "phone", "currency", "subtotalMinor", "discountMinor",
  "shippingMinor", "shippingTaxMinor", "taxMinor", "totalMinor", "tipMinor", "storeCreditMinor", "stripeAmountTotalMinor", "financialStatus", "attentionReason", "holdReason",
  "shippingAddress", "billingAddress", "shippingMethod", "note", "attributes", "stripeCheckoutSessionId", "checkoutExperiments",
  "stripePaymentIntentId", "stripeChargeId", "agentSource", "agentProfileUrl", "placedAt", "createdAt", "updatedAt",
  "marketId", "exchangeRate", "taxesIncluded", "shopCurrency", "shopSubtotalMinor", "shopDiscountMinor", "shopShippingMinor", "shopTaxMinor", "shopTotalMinor",
]);
const insertOrder = prepared<[unknown, ...unknown[]], OrderRow>("place_checkout_order", sql`${newOrder.statement} returning ${orderResult.columns}`, orderResult);
const insertLines = prepared<[orgId: string, orderId: string, lines: string], never>("place_checkout_lines", sql`
  insert into ${orderLines} (org_id, order_id, id, selling_plan_id, variant_id, product_id, product_title, variant_title, sku, quantity,
    unit_price_minor, discount_minor, tax_minor, tax_recovery_state, tax_reference, requires_shipping, attributes, components, shipment_group_key)
  select $1, $2, id, "sellingPlanId", "variantId", "productId", "productTitle", "variantTitle", sku, quantity,
    "unitMinor", "discountMinor", "taxMinor", "taxRecoveryState", "taxReference", coalesce("requiresShipping", true), coalesce(attributes, '[]'), components, "shipmentGroupKey"
  from jsonb_to_recordset($3::jsonb) as l(id uuid, "sellingPlanId" bigint, "variantId" uuid, "productId" uuid, "productTitle" text,
    "variantTitle" text, sku text, quantity integer, "unitMinor" bigint, "discountMinor" bigint, "taxMinor" bigint, "taxRecoveryState" text,
    "taxReference" text, "requiresShipping" boolean, attributes jsonb, components jsonb, "shipmentGroupKey" text)`);
const flagOrder = prepared<[orgId: string, id: string, attention: string | null, hold: string | null], OrderRow>("flag_checkout_order", sql`
  update ${orders} set attention_reason = $3, hold_reason = $4 where org_id = $1 and id = $2 returning ${orderResult.columns}`, orderResult);
const finalOrder = prepared<CheckoutKey, OrderRow>("settled_checkout_order", sql`
  select ${orderResult.columns} from ${orders} where org_id = $1 and id = $2`, orderResult);
const markSiblings = prepared<[orgId: string, cartId: string, paid: string, now: Date], { id: string; stripeSessionId: string | null }>("mark_checkout_siblings", sql`
  update ${checkouts} set close_requested_at = $4, version = version + 1
  where org_id = $1 and cart_id = $2 and status = 'open' and id <> $3 and close_requested_at is null
  returning id, stripe_session_id as "stripeSessionId"`);
type Packed = { fields: (string | null)[] };
const lockCheckout = prepared<CheckoutKey, Packed>("lock_checkout", sql`
  select ${packRow(checkoutFields)} as fields from base.cm__checkouts where org_id = $1 and id = $2 for update`);
const priorOrder = prepared<CheckoutKey, Packed>("order_for_checkout", sql`
  select ${packRow(orderFields)} as fields from base.cm__orders where org_id = $1 and checkout_id = $2`);

type Previous = { number: number; financialStatus: OrderRow["financialStatus"] };
const priorPayment = prepared<[orgId: string, cartId: string, checkoutId: string, email: string | null,
    payment: string | null, account: string | null, merchant: string | null],
  { priorCharge: string | null; previous: Previous | null; customerId: string | null; markets: PackedMarkets }>("prior_cart_payment", sql`
    select (select json_build_object('number', o.number, 'financialStatus', o.financial_status)
      from base.cm__checkouts c
      cross join lateral (
        select placed.number, placed.financial_status
        from base.cm__orders placed
        where placed.org_id = c.org_id and placed.checkout_id = c.id and placed.status <> 'cancelled'
        order by placed.number limit 1
      ) o
      where c.org_id = $1 and c.cart_id = $2 and c.id <> $3
      order by o.number limit 1) as previous,
      (select id from base.cm__customers where org_id = $1 and email = $4) as "customerId",
      (select provider_charge_id from base.cm__provider_events
       where org_id = $1 and provider = 'stripe' and type = 'charge.succeeded'
         and provider_payment_id = $5 and provider_account_id = $6 and merchant_account_id = $7
         and processed_at is not null and terminal_disposition is null and provider_charge_id is not null
       order by received_at desc limit 1) as "priorCharge",
      ${packedMarkets} as markets`);

// The order's buyer: made when the address has no customer yet, else (another writer made it first) found by the address.
const insertOrderCustomer = prepared<[orgId: string, id: string, legacyId: string, email: string, firstName: string | null, lastName: string | null, phone: string | null, now: Date],
  { id: string }>("insert_order_customer", sql`
  insert into base.cm__customers (org_id, id, legacy_id, email, first_name, last_name, phone, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $8) on conflict (org_id, email) do nothing returning id`);
const customerByEmail = prepared<[orgId: string, email: string], { id: string }>("order_customer_by_email", sql`
  select id from base.cm__customers where org_id = $1 and email = $2`);
const lockOrder = prepared<[orgId: string, orderId: string], Packed>("lock_order_for_settlement", sql`
  select ${packRow(orderFields)} as fields from base.cm__orders where org_id = $1 and id = $2 for update`);
const markOrderPaid = prepared<[orgId: string, orderId: string, capturedMinor: string, now: Date], OrderRow>("mark_order_paid", sql`
  update base.cm__orders set captured_minor = $3::bigint, financial_status = 'paid', updated_at = $4, version = version + 1
  where org_id = $1 and id = $2 returning ${orderResult.columns}`, orderResult);

// "Once per customer" codes among those an order used, locked in code order; then which of them the customer used before, on a live order or a
// committed subscription discount. Fixed statements: an id list is one array parameter, so each is parsed and planned once per connection.
const lockOncePerCustomerCodes = prepared<[orgId: string, ids: string[]], { id: string; code: string | null; title: string | null }>("lock_once_per_customer_codes", sql`
  select id, code, title from base.cm__discount_codes
  where org_id = $1 and id = any($2::uuid[]) and once_per_customer = true
  order by code, id for no key update`);
const codesUsedBefore = prepared<[orgId: string, customerId: string, orderId: string, ids: string[]], { id: string | null }>("once_per_customer_codes_used", sql`
  select distinct d.discount_code_id as id from base.cm__order_discounts d
    join base.cm__orders o on o.org_id = d.org_id and o.id = d.order_id
    where d.org_id = $1 and o.customer_id = $2 and o.id <> $3 and o.status <> 'cancelled' and d.discount_code_id = any($4::uuid[])
  union
  select distinct s.discount_code_id from base.cm__subscription_discounts s
    join base.cm__subscription_contracts c on c.org_id = s.org_id and c.id = s.contract_id
    where s.org_id = $1 and c.customer_id = $2 and s.committed_at is not null and s.discount_code_id = any($4::uuid[])`);

const checkoutCustomerTargets = prepared<[orgId: string, checkoutId: string, email: string | null], { id: string; exclusive: boolean }>("checkout_customer_targets", sql`
  select id, bool_or(exclusive) as exclusive from (
    select base.cm_email_holder_at($1::uuid, $3::text, clock_timestamp()) as id, false as exclusive
    where $3::text is not null
    union all
    select co.store_credit_customer_id as id, true as exclusive
    from base.cm__checkouts co
    where co.org_id = $1::uuid and co.id = $2::uuid and co.store_credit_minor > 0 and co.store_credit_customer_id is not null
    union all
    select h.customer_id as id, true as exclusive
    from base.cm__store_credit_holds h
    where h.org_id = $1::uuid and h.checkout_id = $2::uuid and h.status = 'pending'
  ) t
  where id is not null
  group by id
  order by id`);
const shareCheckoutCustomers = prepared<[orgId: string, ids: string[]], { id: string }>("checkout_customers_key_share", sql`
  select id from base.cm__customers where org_id = $1 and id = any($2::uuid[]) order by id for key share`);
const lockCheckoutCustomersExclusive = prepared<[orgId: string, ids: string[]], { id: string }>("checkout_customers_for_update", sql`
  select id from base.cm__customers where org_id = $1 and id = any($2::uuid[]) order by id for update`);
const lockCheckoutStoreCreditCustomers = prepared<CheckoutKey, { id: string }>("lock_checkout_store_credit_customers", sql`
  select cu.id
  from base.cm__customers cu
  where cu.org_id = $1
    and cu.id in (
      select co.store_credit_customer_id from base.cm__checkouts co
      where co.org_id = $1 and co.id = $2 and co.store_credit_customer_id is not null
      union
      select h.customer_id from base.cm__store_credit_holds h
      where h.org_id = $1 and h.checkout_id = $2 and h.status = 'pending'
    )
  order by cu.id
  for update of cu`);
const lockOrderStoreCreditCustomers = prepared<[orgId: string, orderId: string], { id: string }>("lock_order_store_credit_customers", sql`
  select cu.id
  from base.cm__customers cu
  where cu.org_id = $1
    and cu.id in (
      select co.store_credit_customer_id
      from base.cm__orders o
      join base.cm__checkouts co on co.org_id = o.org_id and co.id = o.checkout_id
      where o.org_id = $1 and o.id = $2 and o.store_credit_minor > 0 and co.store_credit_customer_id is not null
      union
      select h.customer_id
      from base.cm__orders o
      join base.cm__store_credit_holds h on h.org_id = o.org_id and h.checkout_id = o.checkout_id and h.status = 'pending'
      where o.org_id = $1 and o.id = $2 and o.store_credit_minor > 0
    )
  order by cu.id
  for update of cu`);

/**
 * Locks every customer row `ensureOrder` will reference, in id order before `carts`/`checkouts` (src/customer/holders.ts):
 * FOR UPDATE when the checkout holds store credit (so `finishStoreCreditTender` neither inverts locks nor upgrades FOR KEY SHARE),
 * otherwise FOR KEY SHARE matching `lockHolders`.
 */
async function lockCheckoutCustomers(tx: Tx, orgId: string, checkoutId: string, email: string | null): Promise<void> {
  const first = await checkoutCustomerTargets(tx, orgId, checkoutId, email);
  if (!first.length) return;
  const ids = first.map((r) => r.id);
  const exclusive = first.some((r) => r.exclusive);
  try {
    if (exclusive) await lockCheckoutCustomersExclusive(tx, orgId, ids);
    else await shareCheckoutCustomers(tx, orgId, ids);
  } catch (error) {
    if (lockWaitFailed(error)) throw new HoldersBusy();
    throw error;
  }
  const taken = new Set(ids);
  const second = await checkoutCustomerTargets(tx, orgId, checkoutId, email);
  if (second.some((r) => !taken.has(r.id) || (r.exclusive && !exclusive))) throw new AddressChangedHands();
}

/** Takes the cart row of a checkout (after any store-credit customer row, per src/customer/holders.ts), then returns whether the checkout exists. Every path that then locks or ends the checkout starts here. */
export async function lockCartOf(tx: Tx, orgId: string, checkoutId: string): Promise<boolean> {
  await lockCheckoutStoreCreditCustomers(tx, orgId, checkoutId);
  return (await lockCheckoutCart(tx, orgId, checkoutId)).length > 0;
}

/**
 * `settledBy` says the event is itself the payment's outcome (async_payment_succeeded or _failed): its session still reads `unpaid` for a
 * failure, and the caller records the outcome, so no `pending` row is written first to collide with it.
 *
 * The order's number and legacy ids come from the shop's counters (src/db/shop-counters.ts): from the block its event preallocated, when the
 * transaction runs in `withPreallocatedOrder`, else from the counter row, locked from there to the commit. Right after its number, before the
 * customer it may insert and before its stock, the order reserves every legacy id the rest of it can take (`reserveLegacyIdsBeforeStockInTx`):
 * a block too small for that is topped up from the counter row there, so an order never locks the counter row after a new customer's
 * (org_id, email) key (a sign-in or a draft takes the counter row first) or after an inventory level.
 *
 * Lock order, here and everywhere: the customer rows the order will name (src/customer/holders.ts, taken by `receiveEvent` before the event row, and again in `ensureOrder` before the cart), then the cart row, then the checkout rows (this one and the cart's other open ones), then the shop's
 * counter row (unless the preallocated block covers the order: `reserveLegacyIdsBeforeStockInTx`), then discount codes (in code order), then inventory levels (in variant, location order), then the rest. Checkout start locks cart then
 * checkout, so a shopper reloading the checkout page while this webhook runs cannot deadlock with it. The shop row itself is never locked: carts,
 * checkouts and customers of the shop insert beside a running order.
 */
export async function ensureOrder(tx: Tx, ctx: EventCtx, session: SessionLike, opts: {
  settledBy?: boolean;
  recovery?: boolean;
  livemode: boolean;
  beforeFinalStock?: () => Promise<void>;
}): Promise<{ order: OrderRow; created: boolean } | null> {
  const { orgId } = ctx;
  const checkoutId = checkoutIdOf(orgId, session);
  if (!checkoutId) return null;

  // The customer the order will name, before the cart (the lock order, src/customer/holders.ts): the order's insert takes this row's key share, store credit settlement takes FOR UPDATE, and an erasure of the buyer holds the row and then wants this
  // cart. Waiting for the row here, with no cart held, leaves the erasure nothing to wait for and avoids upgrading FOR KEY SHARE -> FOR UPDATE in finishStoreCreditTender. Stripe's page always asks for an email; a session with none makes an order with no customer.
  const email = sessionBuyerEmail(session);
  await lockCheckoutCustomers(tx, orgId, checkoutId, email);
  // The session says it is ours, so a missing checkout is a fault to see, not an event to skip.
  const [lockedCart] = await lockCheckoutCart(tx, orgId, checkoutId);
  if (!lockedCart) throw new Error(`Stripe session ${session.id} names checkout ${checkoutId}, which does not exist`);
  const checkout = unpackRow(checkoutFields, (await lockCheckout(tx, orgId, checkoutId))[0].fields);
  const adyen = ctx.route?.paymentProvider === "adyen";
  const stripe = !ctx.route || ctx.route.paymentProvider === "stripe";
  const direct = directProvider(ctx);
  if (direct) {
    assertDirectRoute(ctx, checkout);
    if (checkout.providerSessionId !== session.id || checkout.providerPaymentId !== session.payment_intent ||
        checkout.totalMinor !== BigInt(session.amount_total ?? -1) || checkout.currency !== session.currency ||
        checkout.mode !== "payment" || session.mode === "subscription") throw new Error("Payment does not match checkout");
  } else if (adyen) {
    assertAdyenRoute(ctx, checkout);
    if (checkout.providerSessionId !== session.id || (checkout.providerPaymentId && checkout.providerPaymentId !== session.payment_intent) ||
        checkout.mode !== "payment" || session.mode === "subscription") throw new Error("Adyen payment does not match checkout");
  } else {
    // Direct settlement has no webhook binding. Reuse the route verified against the locked checkout for the sale.
    const route = await assertStripeRoute(tx, orgId, checkout, ctx.route);
    if (route && ctx.route === undefined) ctx = { ...ctx, route };
  }
  const paymentIntent = paymentIntentOf(session.payment_intent);
  if (stripe) await lockChargeAssessment(tx, orgId, paymentIntent);
  const [previous] = await priorOrder(tx, orgId, checkoutId);
  if (previous) {
    const existing = unpackRow(orderFields, previous.fields);
    if (!routeMatches(checkout, existing)) throw new Error("Order and checkout payment routes disagree");
    const order = stripe && !opts.settledBy && session.payment_status === "paid"
      ? await attachPlacedPaymentIntent(tx, existing, sessionSettlement(session)) : existing;
    return { order, created: false };
  }

  const reasons: string[] = [];
  const holds: string[] = [];
  const flag = (reason: string, hold: boolean) => { reasons.push(reason); if (hold) holds.push(reason); };
  const expectedSession = checkout.paymentProvider ? checkout.providerSessionId ?? checkout.stripeSessionId : checkout.stripeSessionId;
  if (expectedSession && expectedSession !== session.id) {
    if (session.payment_status !== "paid") throw new Error("Checkout session mismatch");
    flag(`Stripe settled session ${session.id}, but this checkout expected session ${expectedSession}`, true);
  }
  if (checkout.providerPaymentId && paymentIntent && checkout.providerPaymentId !== paymentIntent) {
    if (session.payment_status !== "paid") throw new Error("Checkout payment mismatch");
    flag(`Stripe settled payment ${paymentIntent}, but this checkout expected payment ${checkout.providerPaymentId}`, true);
  }
  // A session with no email is rare (Stripe's page always asks for one, and a cart's own email is passed to the session up front or by the page).
  // Money was taken, so the order is made anyway, with no email and no customer, and says so for a person to see (db/0033).
  if (!email) flag("The Stripe session carried no email: the order has no email address and no customer, so nothing can be sent to the buyer", false);
  if (!email && session.mode === "subscription") throw new Error(`Stripe session ${session.id} is in subscription mode but has no customer email`);

  // Two sessions of one cart both paid (the second was started before this payment arrived): one of them has to be refunded.
  // A charge can arrive before completion. Read it after the assessment lock, on the checkout's own route.
  const [{ previous: paidBefore, customerId, priorCharge, markets: shopMarkets }] = await priorPayment(tx, orgId, checkout.cartId, checkoutId, email,
    stripe ? paymentIntent ?? null : null, checkout.providerAccountId, checkout.merchantAccountId);
  if (paidBefore) {
    flag(paidBefore.financialStatus === "pending"
      ? `This cart already has order #${paidBefore.number}, whose payment is still processing; this is a second payment for it. If #${paidBefore.number} is paid too, one of the two needs a refund; if it fails, release this hold`
      : `This cart is already paid by order #${paidBefore.number}; this is a second payment for it and one of the two needs a refund`, true);
  }
  const currency = checkout.currency;
  if (session.currency && session.currency.toUpperCase() !== currency) flag(`Stripe currency ${session.currency.toUpperCase()} differs from checkout currency ${currency}`, true);

  let subtotal = checkout.subtotalMinor;
  let discount = checkout.discountMinor;
  const offer = checkout.shippingOptions;
  const address = checkout.giftDeliveryAddress;
  const shippingDetails = address && offer ? mailingAddress(address) : mailingAddressFromStripe(session.collected_information?.shipping_details ?? session.shipping_details);

  // Shipping. The shopper may have picked another rate inside Stripe's page: take the one Stripe charged, when it is one Archway offered.
  let shipping = checkout.shippingMinor ?? 0n;
  // A gift card or store credit session and a subscription charge the first offered rate as a line (start.ts sessionParams): the order takes its title.
  const hasCheckoutTender = checkout.giftCardMinor > 0n || checkout.storeCreditMinor > 0n;
  let shippingTitle = (hasCheckoutTender || checkout.mode === "subscription") && offer ? offer.options[0]?.title ?? null : shipping > 0n ? "Standard shipping" : null;
  // The option the order took, so it knows whether it is shipped, delivered locally or picked up (src/fulfillment/local-delivery.ts).
  let shippingOption: { id: string; kind: string } | null = offer?.options[0] ?? null;
  if (offer && !hasCheckoutTender && session.shipping_cost) {
    const charged = BigInt(session.shipping_cost.amount_subtotal ?? session.shipping_cost.amount_total ?? 0);
    const rate = session.shipping_cost.shipping_rate;
    const rateId = typeof rate === "string" ? rate : (rate as { id?: string } | null)?.id;
    const index = session.shipping_options?.findIndex((o) => (typeof o.shipping_rate === "string" ? o.shipping_rate : (o.shipping_rate as { id?: string } | null)?.id) === rateId) ?? -1;
    const picked = (index >= 0 ? offer.options[index] : undefined) ?? offer.options.find((o) => BigInt(o.amountMinor) === charged);
    if (!picked || BigInt(picked.amountMinor) !== charged) {
      flag(`Stripe charged ${charged} for shipping, which is not one of the rates this checkout offered`, true);
    } else {
      shippingTitle = picked.title;
      shippingOption = picked;
    }
    shipping = charged;
  }
  if (offer && shippingDetails) {
    const country = shippingDetails.countryCode;
    const region = (shippingDetails.provinceCode ?? shippingDetails.province)?.toUpperCase();
    if (country && offer.countries.length && !offer.countries.includes(country)) flag(`The shipping address is in ${country}, outside the zone this checkout priced shipping for`, true);
    const prefix = `${country}-`;
    if (offer.regions.length && !offer.regions.some((r) => (r.toUpperCase().startsWith(prefix) ? r.toUpperCase().slice(prefix.length) : r.toUpperCase()) === region)) {
      flag(`The shipping address is in ${country}${region ? `-${region}` : ""}, outside the regions this checkout priced shipping for`, true);
    }
  }

  // The checkout priced in its market (currency and fixed prices); an address Stripe collected in a country another market serves was not priced for.
  if (shippingDetails?.countryCode && !(await countriesInMarket(tx, orgId, checkout.marketId, [shippingDetails.countryCode], unpackMarkets(shopMarkets))).length) {
    flag(`The shipping address is in ${shippingDetails.countryCode}, outside the market this checkout used: this checkout priced in its own market's currency and prices`, true);
  }
  // A local delivery order is paid for an address the zone must cover; the cart offered it for the postcode it priced, and Stripe collected the address again.
  const localZoneId = shippingOption && shippingKindOf(shippingOption) === "local_delivery" ? zoneIdOfRate(shippingOption.id) : null;
  if (localZoneId && !(await zoneCoversAddress(tx, orgId, localZoneId, shippingDetails ? { country: shippingDetails.countryCode, postal_code: shippingDetails.zip } : null))) {
    flag("The order chose local delivery, but its shipping address is outside the zone it was priced for", true);
  }

  // Tax. Zero unless the shop turned on Stripe Tax: then the session carries the amount Stripe computed, and it is taken as it is.
  let tax = checkout.taxMinor ?? 0n;
  let shippingTax = checkout.shippingTaxMinor;
  if (checkout.taxMode === "stripe_tax" && !checkout.taxCalculationId) {
    tax = BigInt(session.total_details?.amount_tax ?? 0);
    shippingTax = session.shipping_cost?.amount_tax == null ? null : BigInt(session.shipping_cost.amount_tax);
    if (session.automatic_tax?.status && session.automatic_tax.status !== "complete") flag(`Stripe Tax did not finish for this session (status ${session.automatic_tax.status})`, true);
  }
  // A tax-included gift card checkout quoted its tax before the session and stores its shipping net (start.ts prepareGiftTender); it was charged gross.
  if (checkout.taxesIncluded && checkout.taxCalculationId && shippingTax !== null) shipping = sumMinor([shipping, shippingTax]);
  let snapshot = checkout.lines as SnapshotLine[];
  let signupTax: { total: bigint; shipping: bigint } | undefined;
  // Only a complete provider list identifies the tax for every merchandise line.
  if (!checkout.taxCalculationId && session.line_items && !session.line_items.has_more) {
    const byId = new Map(session.line_items.data.map((item) => [item.metadata?.cart_line_id, item.amount_tax]));
    if (snapshot.every((line) => byId.has(line.lineId))) {
      snapshot = snapshot.map((line) => ({ ...line, taxMinor: String(byId.get(line.lineId)) }));
      if (checkout.mode === "subscription" && checkout.taxMode === "stripe_tax" && session.total_details?.amount_tax != null) {
        // In subscription mode shipping is a separate item without a cart line id.
        const shippingItems = session.line_items.data.filter(i => !i.metadata?.cart_line_id);
        signupTax = { total: tax, shipping: shippingTax ?? sumMinor(shippingItems.map(i => BigInt(i.amount_tax))) };
      }
    }
  }
  // A trial's signup charges nothing for its plan's lines, nor for the shipping that recurs with them (src/subscriptions/checkout.ts trialSignup).
  // Stripe's receipt of the coupon: what it took off each session line item. Only a complete list says it for every line.
  const items = session.line_items && !session.line_items.has_more && session.line_items.data.every((i) => typeof i.amount_discount === "number") ? session.line_items.data : null;
  const receipt = items ? {
    lines: new Map(items.flatMap((i) => (i.metadata?.cart_line_id ? [[i.metadata.cart_line_id, BigInt(i.amount_discount!)] as const] : []))),
    shipping: sumMinor(items.filter((i) => !i.metadata?.cart_line_id).map((i) => BigInt(i.amount_discount!))),
  } : null;
  const trial = checkout.mode === "subscription" ? trialSignup(snapshot, shipping, requestedRecurringShipping(session.metadata) > 0n, receipt, signupTax) : null;
  // Stripe's receipt could not be read: the lines would hold the documented split, which can differ from Stripe's by a cent. A fresh event is not
  // consumed (Stripe sends it again, for up to three days); one still failing after a day makes the order on that split, held for a person.
  if (trial && !receipt && session.archway_line_items_lookup) {
    if (Date.now() - ctx.now.getTime() < RECEIPT_RETRY_MS) throw new Error(`Stripe's receipt of the coupon of session ${session.id} could not be read: the event is kept for Stripe to send again`);
    flag("Stripe's receipt of the coupon could not be read: each line and the shipping hold the documented split of it, which can differ from Stripe's by a cent", true);
  }
  if (trial) {
    snapshot = trial.lines;
    shipping = trial.shippingMinor;
    discount = sumMinor([discount, trial.discountMinor]);
  }
  if (shippingTax === null && snapshot.every((line) => line.taxMinor !== undefined)) {
    shippingTax = tax - snapshot.reduce((sum, line) => sum + BigInt(line.taxMinor!), 0n);
  }
  // A tax-included checkout's prices and shipping hold the tax: the order stores them net beside it, so its total is the gross the shopper paid
  // (docs/payments-wave3-routing-tax-inclusive-adr.md §2.1). A split line's rows keep the cart line's tax reference.
  if (checkout.taxesIncluded && tax !== 0n && shipping !== 0n && shippingTax === null) {
    flag("Stripe did not say the tax on shipping: the lines and the shipping hold a documented split of the tax inside the prices", false);
  }
  const included = checkout.taxesIncluded ? placeTaxIncluded({ currency, lines: snapshot, shippingMinor: shipping, taxMinor: tax, shippingTaxMinor: shippingTax }) : null;
  if (included) ({ subtotalMinor: subtotal, shippingMinor: shipping, shippingTaxMinor: shippingTax } = included);
  const placed = included?.lines ?? snapshot;
  const { landedCostProvider, landedCostAccountId, landedCostMode, landedCostQuoteId, dutyMinor, importTaxMinor, customsFeeMinor } = checkout;
  assertNoDoubleTaxation({ landedCostMode, taxMode: checkout.taxMode, taxMinor: tax, dutyMinor, importTaxMinor, customsFeeMinor });
  const total = sumMinor([subtotal - discount + shipping + tax, checkout.tipMinor, dutyMinor, importTaxMinor, customsFeeMinor]);
  const stripeTotal = BigInt(session.amount_total ?? 0);
  const expectedGift = checkout.status === "expired" ? 0n : checkout.giftCardMinor;
  const expectedStoreCredit = checkout.status === "expired" ? 0n : checkout.storeCreditMinor;
  const expectedTender = sumMinor([expectedGift, expectedStoreCredit]);
  const heldAll = async () => sumMinor([
    expectedGift > 0n ? await heldTender(tx, orgId, checkoutId) : 0n,
    expectedStoreCredit > 0n ? await heldStoreCreditTender(tx, orgId, checkoutId) : 0n,
  ]);
  const coveredByGift = checkout.captureMethod !== "automatic" && session.amount_total === 0 && total === expectedTender &&
    (session.payment_status === "no_payment_required" || session.payment_status === "paid") &&
    expectedTender > 0n && checkout.status === "open" && await heldAll() === expectedTender;
  const authorized = checkout.captureMethod !== "automatic" && !coveredByGift;
  const authorizationExpiresAt = session.authorizationExpiresAt ?? null;
  if (authorized) {
    if (checkout.status !== "open" || checkout.mode !== "payment" || session.mode === "subscription" ||
        !checkout.paymentProvider || !checkout.providerAccountId || !checkout.merchantAccountId ||
        !paymentIntent || !expectedSession || session.payment_status !== "unpaid" ||
        !authorizationExpiresAt || !(authorizationExpiresAt > new Date()) ||
        session.currency?.toUpperCase() !== currency || stripeTotal <= 0n || sumMinor([stripeTotal, expectedTender]) !== total) {
      throw new Error("Authorization does not match the open checkout");
    }
    if (expectedTender && await heldAll() !== expectedTender) throw new Error("Tender does not cover this authorization");
  } else if (authorizationExpiresAt) throw new Error("Unexpected manual authorization");
  // A pre-order's checkout charged its deposit: the balance it leaves is collected later (src/orders/deferred-balance.ts), so it is part of what is paid.
  const deferredMinor = deferredBalance(snapshot)?.remainingMinor ?? 0n;
  if (sumMinor([stripeTotal, expectedTender, deferredMinor]) !== total) {
    const parts = [
      expectedGift ? `gift cards covered ${expectedGift}` : "",
      expectedStoreCredit ? `store credit covered ${expectedStoreCredit}` : "",
    ].filter(Boolean);
    if (deferredMinor > 0n) parts.push(`${deferredMinor} is left to pay later`);
    const tenderNote = parts.length ? ` and ${parts.join(" and ")}` : "";
    flag(`Stripe charged ${stripeTotal}${tenderNote} but the Archway total is ${total} (minor units)`, true);
  }

  let customer = customerId ? { id: customerId } : undefined;
  // The order's number and legacy ids (a new customer's, then the order's), before any stock or code row is taken.
  const legacyIds = !customer && email ? 2 : 1;
  const counters = await allocateOrderCountersInTx(tx, orgId, legacyIds);
  // Every legacy id the rest of this transaction may take, reserved before the customer insert and the first stock row (src/db/shop-counters.ts):
  // an order whose preallocated block runs short takes the rest from the counter row here, before the (org_id, email) key a sign-in or a draft
  // takes after the counter row, and before its stock. Nothing from here to commitStock takes a legacy id but the customer and the order, drawn above.
  await reserveLegacyIdsBeforeStockInTx(tx, orgId, legacyIdsAfterStock(snapshot, session.mode === "subscription"));
  const name = (session.customer_details?.name ?? "").trim();
  const [firstName, ...rest] = name ? name.split(/\s+/) : [null];
  const lastName = rest.length ? rest.join(" ") : null;
  // Stripe's when the session collected one (Settings > Checkout REQUIRED), else the page's optional field (OPTIONAL, consent.ts setPagePhone).
  const phone = session.customer_details?.phone ?? pagePhoneOf(checkout.attributes);
  if (!customer && email) {
    // Another writer (a sign-in, a concurrent order of another cart) may make this address's customer first: the order names that one.
    [customer] = await insertOrderCustomer(tx, orgId, randomUUIDv7(), String(counters.legacyIds[0]), email, firstName ?? null, lastName, phone ?? null, ctx.now);
    customer ??= (await customerByEmail(tx, orgId, email))[0];
    // Neither made nor found: the row that won the insert no longer holds the address (an erasure or an email change committed in between).
    // The order is made without a customer, so it carries no consent and no once-per-customer check: a person links it.
    if (!customer) flag(`A customer for ${email} was being created by another request and could not be found afterwards: the order is not linked to a customer, and its marketing consent and once-per-customer discounts were not checked`, true);
  }
  // An unchecked box leaves any existing subscription alone.
  if (customer && await acceptsMarketing(tx, checkout, shippingDetails?.countryCode)) {
    await recordConsentIn(tx, orgId, customer.id, "subscribed", "checkout", ctx.now);
  }
  if (checkout.taxExemptCustomerId && customer?.id !== checkout.taxExemptCustomerId) {
    flag("The paid order belongs to a different customer than the checkout's tax exemption.", true);
  }
  if (expectedStoreCredit > 0n && checkout.storeCreditCustomerId && customer?.id !== checkout.storeCreditCustomerId) {
    flag("The paid order belongs to a different customer than the checkout's store credit.", true);
  }
  // The order's id is the last of its legacy ids: the one after the customer's, or the only one.
  const orderLegacyId = counters.legacyIds[legacyIds - 1];

  // A checkout reserves one revision. A newer cart or another payer must never supply this order's billing address.
  const billing = session.customer_details?.address
    ? mailingAddressFromStripe({ name: session.customer_details.name, address: session.customer_details.address })
    : email && lockedCart.buyerEmail === email ? lockedCart.billingAddress : null;
  const orderId = randomUUIDv7();
  const payment = sessionSettlement(session);
  const invoiceId = paymentIntentOf(session.invoice) ?? null;
  const expanded = typeof session.payment_intent === "object" ? session.payment_intent : null;
  const chargeId = session.charge_id ?? paymentIntentOf(expanded?.latest_charge) ?? priorCharge;
  // Expired checkouts retake uses. Async failure can create and cancel an order in one
  // transaction, returning uses after placement. Lock all counted codes (or their uncapped
  // use shards, db/0878) in countCodeUse order before the once-per-customer subset, in the
  // order insert's round trip.
  const codes = checkout.status === "expired" || opts.settledBy ? [...checkout.discountCodes].sort() : [];
  const lockUses = codes.length ? sql`base.cm_lock_discount_code_uses(${orgId}::uuid, ${sql.param(codes)}::text[], ${discountUseShard(checkoutId)}::smallint)` : undefined;
  const values = {
    landedCostProvider, landedCostAccountId, landedCostMode, landedCostQuoteId, dutyMinor, importTaxMinor, customsFeeMinor,
    ...taxColumns(checkout), ...routeColumns(checkout), providerAmountTotalMinor: stripeTotal, providerSessionId: session.id,
    providerPaymentId: payment.paymentIntent, providerChargeId: chargeId, providerInvoiceId: invoiceId,
    orgId, id: orderId, legacyId: orderLegacyId, number: counters.orderNumber, checkoutId, customerId: customer?.id ?? null, email, phone, currency,
    subtotalMinor: subtotal, discountMinor: discount, shippingMinor: shipping, shippingTaxMinor: shippingTax, taxMinor: tax, tipMinor: checkout.tipMinor, storeCreditMinor: expectedStoreCredit, totalMinor: total,
    captureMethod: coveredByGift ? "automatic" : checkout.captureMethod, authorizedMinor: authorized ? stripeTotal : 0n, authorizationExpiresAt,
    stripeAmountTotalMinor: !stripe ? null : stripeTotal, financialStatus: authorized ? "authorized" : "pending", attentionReason: reasons.length ? reasonText(reasons) : null,
    // Written now, not after the payment: paying the order runs the shop's automatic fulfilment, which must see the hold.
    holdReason: holds.length ? reasonText(holds) : null,
    shippingAddress: shippingDetails, billingAddress: billing,
    shippingMethod: shippingTitle ? { title: shippingTitle, amountMinor: shipping.toString(), ...(shippingOption ? { kind: shippingKindOf(shippingOption), rateId: shippingOption.id } : {}) } : null,
    note: checkout.note, attributes: withoutHidden(checkout.attributes), stripeCheckoutSessionId: !stripe ? null : session.id,
    checkoutExperiments: checkout.checkoutExperiments,
    stripePaymentIntentId: !stripe ? null : payment.paymentIntent,
    stripeChargeId: !stripe ? null : chargeId, stripeInvoiceId: invoiceId,
    agentSource: checkout.agentSource ?? null, agentProfileUrl: checkout.agentProfileUrl ?? null,
    placedAt: ctx.now, createdAt: ctx.now, updatedAt: ctx.now,
    ...orderMarket(checkout, { subtotal, discount, shipping, tax }),
  } satisfies typeof orders.$inferInsert;
  const [order] = lockUses
    ? await tx.insert(orders).values(values).returning({ ...orderFields, lockedUses: lockUses })
    : await insertOrder(tx, ...newOrder.bind(values));

  // A lone line whose tax nobody itemized holds all the tax but the shipping's. Lines whose tax stays unknown are recovered later (src/tax/historical-line-tax.ts).
  const knownShippingTax = shipping === 0n ? 0n : shippingTax;
  const singleLineTax = snapshot.length === 1 && knownShippingTax != null && knownShippingTax >= 0n && knownShippingTax <= tax ? subtractMinor(tax, knownShippingTax) : null;
  // A checkout started before the snapshot carried `components` still held its bundle's parts; read them now.
  const unrecorded = await bundleParts(tx, orgId, snapshot.filter((l) => l.components === undefined).map((l) => l.variantId));
  // A checkout started before the snapshot kept the public plan ID needs one lookup for its remaining plans.
  const plans = await loadPlans(tx, orgId, snapshot.flatMap(({ sellingPlan: p }) => p && !p.legacyId ? [p.id] : []));
  if (!snapshot.length) throw new Error(`Checkout ${checkoutId} has no order lines`);
  // The order's shipments (db/0893): a split order's lines each ship in their own.
  const shippingLines = shippingLinesOf(offer, shippingOption, shippingTitle, shipping, shippingTax);
  const shipmentOf = new Map(shippingLines.length > 1 ? (offer?.shipments ?? []).flatMap((m) => m.lineIds.map((id) => [id, m.groupKey] as const)) : []);
  const insertedLines = placed.map((l) => ({
    sellingPlanId: l.sellingPlan?.legacyId ? BigInt(l.sellingPlan.legacyId).toString() : l.sellingPlan ? plans.get(l.sellingPlan.id)?.plan.legacyId.toString() : null,
    id: randomUUIDv7(), variantId: l.variantId, productId: l.productId, productTitle: l.productTitle, variantTitle: l.variantTitle,
    sku: l.sku, quantity: l.quantity, unitMinor: l.unitMinor, discountMinor: l.discountMinor, taxMinor: l.taxMinor ?? singleLineTax?.toString() ?? "0",
    taxRecoveryState: l.taxMinor != null || tax === 0n || singleLineTax !== null ? "known" as const : "pending" as const,
    taxReference: landedCostMode === "ddp" || (l.taxMinor != null && checkout.taxCalculationId) ? l.lineId : null,
    requiresShipping: l.requiresShipping, attributes: l.attributes, components: l.components ?? unrecorded.get(l.variantId) ?? [],
    shipmentGroupKey: shipmentOf.get(l.lineId) ?? null,
  }));
  await insertLines(tx, orgId, orderId, JSON.stringify(insertedLines));
  await insertShippingLines(tx, orgId, orderId, currency, shippingLines, ctx.now);
  const snapshotLines: OrderSnapshotLineInput[] = insertedLines.map((l) => ({
    id: l.id,
    productId: l.productId,
    variantId: l.variantId,
    sku: l.sku,
    quantity: l.quantity,
    editedQuantity: null,
    unitPriceMinor: BigInt(l.unitMinor),
    discountMinor: BigInt(l.discountMinor),
    editDiscountMinor: 0n,
    attributes: l.attributes,
  }));
  const byDiscount = new Map<string, { discountCodeId: string | null; code: string; kind: "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping"; percentOff: string | null; amount: bigint }>();
  for (const a of snapshot.flatMap((l) => l.allocations)) {
    const key = a.discountCodeId ?? `fn:${a.functionId ?? ""}:${a.code}:${a.kind}:${a.percentOff ?? ""}`;
    const row = byDiscount.get(key) ?? { discountCodeId: a.discountCodeId, code: a.code, kind: a.kind, percentOff: a.percentOff, amount: 0n };
    row.amount += BigInt(a.amountMinor);
    byDiscount.set(key, row);
  }
  // A shipping discount is a row of its own with nothing taken off the items (what it took off is the shipping rate). A delivery discount
  // function's has no code row: it is recorded by its message, with its own kind, as a line discount function's is.
  for (const d of offer?.discounts ?? []) {
    const key = d.discountCodeId ?? `fn:${d.functionId ?? ""}:shipping:${d.code}`;
    if (!byDiscount.has(key)) {
      byDiscount.set(key, d.discountCodeId
        ? { discountCodeId: d.discountCodeId, code: d.code, kind: "free_shipping", percentOff: null, amount: 0n }
        : { discountCodeId: null, code: d.code, kind: d.kind ?? "fixed_amount", percentOff: d.percentOff ?? null, amount: 0n });
    }
  }
  if (byDiscount.size) {
    await tx.insert(orderDiscounts).values([...byDiscount.values()].map((d) => ({
      orgId, id: randomUUIDv7(), orderId, discountCodeId: d.discountCodeId, code: d.code, kind: d.kind, percentOff: d.percentOff, amountMinor: d.amount,
    })));
  }

  // Keep stock notes ahead of discount notes in the merchant-facing reason.
  const stockNoteIndex = reasons.length;
  // "Once per customer": a customer who already has a live order that used the discount, or one of whose subscription contracts had it committed,
  // cannot use it again (as pricing/load.ts counts them). The cart priced it for them when the email was known; a shopper who gave the email only
  // at Stripe's page, or whose contract took the discount after the checkout opened, is caught here, and the order waits for a person.
  const usedIds = [...new Set([
    ...(checkout.lines as SnapshotLine[]).flatMap((l) => l.allocations.flatMap((a) => (a.discountCodeId ? [a.discountCodeId] : []))),
    ...(offer?.discounts ?? []).flatMap((d) => (d.discountCodeId ? [d.discountCodeId] : [])),
  ])];
  if (usedIds.length && customer) {
    // Lock codes before stock, in code order, before earlier uses are read: a subscription commit takes its use under the same lock
    // (subscriptions/discounts.ts takeCodeUse), so one of the two waits for the other and then sees its use, whichever came first.
    const limited = await lockOncePerCustomerCodes(tx, orgId, usedIds);
    if (limited.length) {
      const before = await codesUsedBefore(tx, orgId, customer.id, orderId, limited.map((d) => d.id));
      for (const used of before) {
        const row = limited.find((d) => d.id === used.id);
        flag(`Discount ${row?.code ?? row?.title} is once per customer and ${email} has used it before`, true);
      }
    }
  }
  // A checkout that expired before its payment arrived gave its discount uses back. The order uses them again.
  if (checkout.status === "expired") {
    for (const code of [...checkout.discountCodes].sort()) {
      try {
        await tx.transaction((sp) => countCodeUse(sp, orgId, code, 1, checkoutId));
      } catch (error) {
        if (pgError(error)?.code !== CHECK_VIOLATION) throw error; // only the usage limit is a note; a lock timeout or deadlock fails the event
        reasons.push(`Discount code ${code} was past its usage limit when the order arrived`);
      }
    }
  }

  const { commitStock, stockProblem } = await placeStock(tx, orgId, checkoutId, orderId, !!localZoneId);
  if (!authorized) await prepareLandedCostCommit(tx, order);
  await openOrderFraudEvaluation(tx, order, checkout, ctx.now);
  await syncFulfillmentOrders(tx, order, ctx.now);
  if (deferredMinor > 0n || snapshot.some((l) => l.deferredPlan)) await placeDeferredBalance(tx, order, snapshot, typeof session.customer === "string" ? session.customer : session.customer?.id ?? null, ctx.now);
  // Local delivery may move commitments to the zone's location.
  if (localZoneId) await commitStock();
  const routed = await routeLocalDelivery(tx, order, ctx.now);
  if (stockProblem) reasons.splice(stockNoteIndex, 0, stockProblem);
  if (routed.left) reasons.splice(stockNoteIndex, 0, LOCAL_DELIVERY_LEFT);

  // The checkout and its cart end together, in one statement; both rows are locked since the start (cart, then checkout).
  const { rows: [cart] } = await tx.execute<{ fields: (typeof carts.$inferSelect)["cartMetafields"] }>(sql`
    with completed as (
      update ${checkouts} set status = 'completed', provider_session_id = coalesce(${checkouts.providerSessionId}, ${session.id}),
        provider_payment_id = coalesce(${checkouts.providerPaymentId}, ${payment.paymentIntent}), version = ${checkouts.version} + 1 where ${checkouts.orgId} = ${orgId} and ${checkouts.id} = ${checkoutId})
    update ${carts} set status = 'completed', version = ${carts.version} + 1 where ${carts.orgId} = ${orgId} and ${carts.id} = ${checkout.cartId}
    returning ${carts.cartMetafields} as fields`);
  if (checkout.agentSource && payment.paymentIntent) {
    const key = and(eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.checkoutId, checkoutId));
    const [attempt] = await tx.select().from(agentPaymentAttempts).where(key).for("update");
    if (attempt) {
      if (!routeMatches(checkout, attempt) || attempt.providerPaymentId !== payment.paymentIntent) throw new Error("Agent payment mismatch");
      await tx.update(agentPaymentAttempts).set({ ...routeColumns(checkout), providerChargeId: chargeId }).where(key);
    }
  }
  await copyCartMetafields(tx, orgId, orderId, cart.fields);

  // `orders/create` carries the order as settled below, but it is queued first in the outbox order: `orders/paid` must not reach a subscriber before it.
  const createdEventId = randomUUIDv7();
  const status = session.payment_status;
  if (status !== "paid" && status !== "unpaid" && (stripeTotal !== 0n || total !== expectedTender)) {
    flag("Stripe reported no payment required for a non-zero total", true);
  }
  // The order was inserted by this transaction; skip a redundant UPDATE when neither attention nor hold changed.
  const nextAttention = reasonText(reasons) || null;
  const nextHold = holds.length ? reasonText(holds) : null;
  const flagged = nextAttention === order.attentionReason && nextHold === order.holdReason
    ? order
    : (await flagOrder(tx, orgId, orderId, nextAttention, nextHold))[0];

  let settlement: { riskAssessed: boolean; queueRiskEvent?: () => Promise<void> } = { riskAssessed: false };
  if (authorized) {
    await tx.insert(paymentTransactions).values({
      orgId, id: randomUUIDv7(), orderId, ...stripeAccountFields(order), provider: checkout.paymentProvider!,
      kind: "authorization", status: "succeeded", amountMinor: stripeTotal, currency, providerEventId: ctx.eventId,
      providerSessionId: session.id, providerPaymentId: paymentIntent, providerObjectId: paymentIntent, providerChargeId: chargeId,
      stripeSessionId: stripe ? session.id : null, stripeObjectId: stripe ? paymentIntent : null, createdAt: ctx.now,
    });
  } else if (status === "paid") {
    settlement = await settleLockedPayment(tx, ctx, flagged, payment, stripeTotal, "succeeded", session.currency ?? null, {
      commitStock, timing: stripe && opts.settledBy && !opts.recovery ? "async" : "placement", snapshotLines, deferRiskEvent: true,
    });
  } else if (status === "unpaid") {
    if (!opts.settledBy) await settleLockedPayment(tx, ctx, flagged, payment, stripeTotal, "pending", session.currency ?? null, { snapshotLines });
  } else if (stripeTotal === 0n && total === expectedTender) {
    settlement = await settleLockedPayment(tx, ctx, flagged, payment, 0n, "succeeded", session.currency, { commitStock, snapshotLines, deferRiskEvent: true });
  }

  let [final] = await finalOrder(tx, orgId, orderId);
  await queueOrderCreated(tx, final, {}, createdEventId);
  // Paid for real (money taken, or a free order): the cart is paid. A payment still processing displaces nothing; its success does (see handleEvent).
  if (authorized || final.financialStatus === "paid") await requestSiblingClosure(tx, ctx, orgId, checkout.cartId, checkoutId);
  if (stripe && final.capturedMinor > 0n && payment.paymentIntent) {
    const refundedEarly = await applyEarlyRefunds(tx, orgId, payment.paymentIntent, opts.livemode);
    if (refundedEarly) [final] = await finalOrder(tx, orgId, orderId);
  }
  // A subscription session is the order of the first invoice and the start of a contract.
  if (session.mode === "subscription") {
    const attached = await attachContract(tx, orgId, ctx.now, session, final, checkoutId, checkout.lines as SnapshotLine[]);
    final = { ...final, subscriptionContractId: attached.id, stripeInvoiceId: paymentIntentOf(session.invoice) ?? null };
  }
  let orderAfterRisk = final;
  if (settlement.queueRiskEvent) {
    await settlement.queueRiskEvent();
  } else if (!opts.settledBy && !settlement.riskAssessed) {
    orderAfterRisk = (await assessOrder(tx, orgId, orderId, ctx.now)).order;
  }
  // Finish any receipt work in the same transaction before taking the remaining shared stock locks.
  await opts.beforeFinalStock?.();
  await commitStock();
  return { order: orderAfterRisk, created: true };
}

/**
 * The most legacy ids an order's transaction can take once its stock is committed: its cart's metafields (at most MAX_CART_METAFIELDS), per
 * unit placed at a location (a bundle's parts each placed) one fulfillment order, its fulfillment (automatic fulfilment) and one more (a hold
 * or a fulfillment event), a gift card per unit, the subscription contract, and slack. A unit count bounds fulfillment orders: each holds one.
 */
export function legacyIdsAfterStock(lines: Pick<SnapshotLine, "quantity" | "components">[], subscription: boolean): number {
  let units = 0, placed = 0;
  for (const line of lines) {
    units += line.quantity;
    placed += line.quantity * Math.max(1, (line.components ?? []).reduce((n, c) => n + c.quantity, 0));
  }
  return MAX_CART_METAFIELDS + 3 * placed + units + (subscription ? 1 : 0) + 8;
}

/**
 * The cart is paid by `paidCheckoutId`: every other open checkout of the cart is marked for closure (see db/0004_money_r2.sql). The mark
 * changes nothing else: the checkout stays open and keeps its stock and discount hold until Stripe confirms its session is over (the
 * `checkout.session.expired` event, or `closeMarkedCheckouts` after a successful expire call). The cart row must be locked by the caller.
 * Returns how many checkouts were newly marked.
 */
export async function requestSiblingClosure(tx: Tx, ctx: EventCtx, orgId: string, cartId: string, paidCheckoutId: string): Promise<number> {
  const marked = await markSiblings(tx, orgId, cartId, paidCheckoutId, ctx.now);
  for (const other of marked) logger.warn("order.newer_checkout_marked_for_closure", { checkoutId: other.id, stripeSessionId: other.stripeSessionId, paidCheckoutId });
  return marked.length;
}

/** An order that has just been paid (its delayed payment succeeded) pays its cart: see requestSiblingClosure. The cart row must be locked by the caller. */
export async function requestSiblingClosureIfPaid(tx: Tx, ctx: EventCtx, orderId: string): Promise<void> {
  const [row] = await tx.select({ status: orders.financialStatus, checkoutId: orders.checkoutId, cartId: checkouts.cartId }).from(orders)
    .innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, orderId)));
  if (row?.status === "paid") await requestSiblingClosure(tx, ctx, ctx.orgId, row.cartId, row.checkoutId!); // the join above means it has one
}

/** The events that carry a refund and can arrive before the order has captured the money they refund. */
export const REFUND_EVENT_TYPES = ["charge.refunded", "refund.updated", "refund.failed", "charge.refund.updated"] as const;

const eventResult = projection(allColumns(providerEvents));
const earlyRefunds = prepared<[orgId: string, types: readonly string[], paymentIntent: string, live: boolean], typeof providerEvents.$inferSelect>("pending_order_refunds", sql`
  select ${eventResult.columns} from ${providerEvents}
  where org_id = $1 and provider = 'stripe' and type = any($2::text[]) and processed_at is null
    and terminal_disposition is null and (lease_until is null or lease_until <= now())
    and payload #>> '{data,object,payment_intent}' = $3 and payload -> 'livemode' = to_jsonb($4::boolean)
  order by received_at for update skip locked`, eventResult);

/**
 * A refund event (`charge.refunded`, or a refund's own `refund.updated`, `refund.failed`, `charge.refund.updated`) that arrives before
 * its order has captured money cannot be applied: the webhook answers 500 and keeps the event, unprocessed, and Stripe retries it.
 * Stripe stops retrying after a few days, so the order applies the kept events itself the moment it has captured the money (when it is
 * created paid, or when its async payment succeeds). Each one is then marked processed, so a retry that still arrives is a duplicate.
 * Call it after the order's own flags are written, so a refusal it records is not overwritten. An event another delivery holds locked
 * is skipped, not waited for: that delivery takes the event row first and then the order, this one the order first, so waiting could
 * deadlock. An event that cannot be applied yet (its refund list is not complete, say) is skipped too, in a savepoint, so it never
 * keeps the order itself from being made. Skipped events stay unprocessed, and their own delivery (or Stripe's next retry) applies them.
 */
export async function applyEarlyRefunds(tx: Tx, orgId: string, paymentIntent: string, livemode: boolean): Promise<boolean> {
  const early = await earlyRefunds(tx, orgId, REFUND_EVENT_TYPES, paymentIntent, livemode);
  let applied = false;
  for (const row of early) {
    const event = row.payload as StripeEvent;
    const route: Route | undefined = row.providerAccountId && row.merchantAccountId
      ? { orgId, paymentProvider: "stripe", accountId: row.providerAccountId, merchantAccountId: row.merchantAccountId, live: livemode } : undefined;
    const ctx = { orgId, eventId: row.eventId, now: new Date(event.created * 1000), route };
    try {
      await tx.transaction(async (sp) => {
        if (row.type === "charge.refunded") await applyRefund(sp, ctx, event.data.object as unknown as ChargeLike);
        else await applyRefundUpdate(sp, ctx, event.data.object as unknown as RefundObject, true);
        await sp.update(providerEvents).set({ processedAt: new Date(), lastError: null, nextAttemptAt: null, leaseUntil: null })
          .where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, row.eventId)));
      });
      applied = true;
    } catch {
      logger.warn("refund.early_event_kept", { eventId: row.eventId, type: row.type });
    }
  }
  return applied;
}

/**
 * The cart and checkout locks protect these holds. Publish their assignments for fulfillment planning now.
 * The ledger FK takes KEY SHARE, compatible with NO KEY UPDATE on levels. Moving reserved to committed
 * leaves sellable stock unchanged, so defer that write until the first consumer or the end of ensureOrder.
 */
async function placeStock(tx: Tx, orgId: string, checkoutId: string, orderId: string, localDelivery: boolean) {
  type Hold = { variant_id: string; location_id: string; quantity: number; active: boolean };
  const { rows } = await tx.execute<Hold>(sql`
    with consumed as (
      update ${inventoryReservations} set status = 'consumed'
      where org_id = ${orgId} and checkout_id = ${checkoutId} and status = 'active'
      returning variant_id, location_id, quantity
    ), ledger as (
      insert into ${inventoryAdjustments} (org_id, id, variant_id, location_id, committed_delta, reason, ref_type, ref_id)
      select ${orgId}, uuidv7(), variant_id, location_id, quantity, 'order_placed', 'order', ${orderId} from consumed
      returning variant_id, location_id, committed_delta
    )
    select variant_id, location_id, committed_delta as quantity, true as active from ledger
    union all
    select variant_id, location_id, quantity, false from ${inventoryReservations}
    where org_id = ${orgId} and checkout_id = ${checkoutId} and status = 'released'
    order by variant_id, location_id`);
  const active = rows.filter(r => r.active);
  const released = rows.filter(r => !r.active);
  // A local move may also need a destination earlier in lock order. Mixed holds need one order
  // across both sets before the first savepoint. Ordinary checkouts skip this read.
  const prelocked = released.length > 0 && (localDelivery || active.length > 0);
  if (prelocked) {
    await tx.execute(sql`
      select variant_id from ${inventoryLevels}
      where org_id = ${orgId} and variant_id = any(${sql.param(rows.map(r => r.variant_id))}::uuid[])
      order by variant_id, location_id for no key update`);
  }
  let pending = active.length > 0;
  async function commitStock() {
    if (!pending) return;
    const variantIds = active.map(r => r.variant_id);
    const locationIds = active.map(r => r.location_id);
    const quantities = active.map(r => r.quantity);
    // For a local move lock possible destinations in the same pass, updating only held pairs.
    const local = localDelivery && !prelocked;
    const stockLocks = prelocked ? null : checkoutStockLocks(orgId, variantIds);
    const result = await tx.execute(sql`
      with ${stockLocks ? sql`${stockLocks.cte}, ` : sql``}ordered as materialized (
        select l.variant_id, l.location_id, h.quantity from ${inventoryLevels} l
        ${local ? sql`left` : sql``} join unnest(${sql.param(variantIds)}::uuid[], ${sql.param(locationIds)}::uuid[], ${sql.param(quantities)}::int[])
          as h(variant_id, location_id, quantity)
          using (variant_id, location_id)
        where l.org_id = ${orgId} and ${stockLocks ? stockLocks.predicate : sql`true`}
          ${local ? sql`and l.variant_id = any(${sql.param(variantIds)}::uuid[])` : sql``}
        order by l.variant_id, l.location_id for no key update of l
      )
      update ${inventoryLevels} l set reserved = l.reserved - h.quantity,
        committed = l.committed + h.quantity, version = l.version + 1
      from ordered h where h.quantity is not null and l.org_id = ${orgId} and l.variant_id = h.variant_id and l.location_id = h.location_id`);
    if (result.rowCount !== active.length) throw new Error("Missing reserved inventory level");
    pending = false;
  }
  const problems: string[] = [];
  for (const { variant_id: variantId, location_id: locationId, quantity } of released) {
    try {
      await tx.transaction(async (sp) => {
        await sp.update(inventoryLevels).set({
          committed: sql`${inventoryLevels.committed} + ${quantity}`, version: sql`${inventoryLevels.version} + 1`,
        }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId)));
        await sp.insert(inventoryAdjustments).values({
          orgId, id: randomUUIDv7(), variantId, locationId, committedDelta: quantity,
          reason: "order_placed", refType: "order", refId: orderId,
        });
      });
    } catch (error) {
      // Only stock that is no longer there, for a hold that was already given back, is a note. Anything else (a deadlock, a lock
      // timeout) fails the event.
      if (pgError(error)?.code !== CHECK_VIOLATION) throw error;
      const [named] = await tx.select({ product: products.title, variant: variants.title }).from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
      problems.push(`${quantity} of ${named ? (named.variant && named.variant !== "Default Title" ? `${named.product} (${named.variant})` : named.product) : "a variant that no longer exists"}`);
    }
  }
  const stockProblem = problems.length ? `Stock not reserved after the checkout expired. Insufficient stock to commit ${problems.join(", ")}.` : null;
  return { commitStock, stockProblem };
}

/** What a settlement event says it settles: the session and payment intent it names. */
export type SettlementIdentity = { sessionId: string; paymentIntent: string | null };
export const sessionSettlement = (session: Pick<SessionLike, "id" | "payment_intent">): SettlementIdentity => ({
  sessionId: session.id, paymentIntent: paymentIntentOf(session.payment_intent) ?? null,
});

async function attachPlacedPaymentIntent(tx: Tx, order: OrderRow, { sessionId, paymentIntent }: SettlementIdentity): Promise<OrderRow> {
  if (!paymentIntent || order.providerPaymentId || order.stripePaymentIntentId || (order.providerSessionId ?? order.stripeCheckoutSessionId) !== sessionId ||
      order.capturedMinor === 0n || order.status === "cancelled") return order;
  const sale = tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, order.orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.provider, "stripe"),
    eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded"), sql`coalesce(${paymentTransactions.providerSessionId}, ${paymentTransactions.stripeSessionId}) = ${sessionId}`,
    inArray(paymentTransactions.providerPaymentId, [sessionId, paymentIntent]),
  ));
  const [attributed] = await tx.update(orders).set({ stripePaymentIntentId: paymentIntent, providerPaymentId: paymentIntent }).where(and(
    eq(orders.orgId, order.orgId), eq(orders.id, order.id), isNull(orders.stripePaymentIntentId), isNull(orders.providerPaymentId), ne(orders.status, "cancelled"), exists(sale),
  )).returning();
  if (attributed) {
    await attachStripeSaleIntent(tx, order.orgId, sessionId, paymentIntent, order.id);
    if (order.checkoutId) await tx.update(checkouts).set({ providerPaymentId: paymentIntent })
      .where(and(eq(checkouts.orgId, order.orgId), eq(checkouts.id, order.checkoutId), isNull(checkouts.providerPaymentId)));
  }
  return attributed ?? order;
}

async function holdOrder(tx: Tx, ctx: EventCtx, order: OrderRow, reason: string) {
  await tx.update(orders).set({
    attentionReason: addReason(order.attentionReason, reason), holdReason: addReason(order.holdReason, reason), updatedAt: ctx.now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, order.id)));
  logger.warn("order.settlement_held", { orderId: order.id, reason });
}

/** Net tender the event settled (card money plus gift cards) against the order's total, and the currency it settled in. Null when they agree. */
function netTenderMismatch(order: OrderRow, amount: bigint, gift: bigint, providerCurrency: string | null): string | null {
  const problems: string[] = [];
  if (providerCurrency && providerCurrency.toUpperCase() !== order.currency) problems.push(`in currency ${providerCurrency.toUpperCase()}, not the order's ${order.currency}`);
  if (amount + gift !== order.totalMinor) problems.push(`${amount} by card${gift ? ` and ${gift} by gift card` : ""} against an order total of ${order.totalMinor}`);
  return problems.length ? `Stripe settled ${problems.join(" and ")}; check the payment before shipping` : null;
}

/**
 * The identity half of the check, before anything is recorded: a settlement that names another session or payment intent than the one
 * the order was placed with is not this order's money, so nothing is captured and the order goes on hold. An order that has no payment
 * intent yet (its `completed` event carried none) can accept the settlement's. Returns whether the order was held.
 */
async function holdForForeignSettlement(tx: Tx, ctx: EventCtx, order: OrderRow, expect: SettlementIdentity): Promise<boolean> {
  const sessionId = order.providerSessionId ?? order.stripeCheckoutSessionId;
  const paymentId = order.providerPaymentId ?? order.stripePaymentIntentId;
  if (sessionId && sessionId !== expect.sessionId) {
    await holdOrder(tx, ctx, order, `Stripe settled session ${expect.sessionId}, but this order was placed with session ${sessionId}`);
    return true;
  }
  if (paymentId && expect.paymentIntent && paymentId !== expect.paymentIntent) {
    await holdOrder(tx, ctx, order, `Stripe settled payment ${expect.paymentIntent}, but this order was placed with payment ${paymentId}`);
    return true;
  }
  return false;
}

/** An Adyen settlement's route must be the row's frozen one, in full. Adyen has no legacy unrouted rows. */
function assertAdyenRoute(ctx: EventCtx, row: Pick<OrderRow, "paymentProvider" | "providerAccountId" | "merchantAccountId">) {
  const route = ctx.route;
  if (!route || route.orgId !== ctx.orgId || route.paymentProvider !== "adyen" || row.paymentProvider !== "adyen" ||
      route.accountId !== row.providerAccountId || route.merchantAccountId !== row.merchantAccountId) throw new Error("Adyen settlement route mismatch");
}

function directProvider(ctx: EventCtx) {
  const id = ctx.route?.paymentProvider;
  return id === "braintree" || id === "nmi" || id === "authorizenet" || id === "paypal" ? id : null;
}

function assertDirectRoute(ctx: EventCtx, row: Pick<OrderRow, "paymentProvider" | "providerAccountId" | "merchantAccountId">) {
  const route = ctx.route;
  if (!route || route.orgId !== ctx.orgId || !directProvider(ctx) || row.paymentProvider !== route.paymentProvider ||
      route.accountId !== row.providerAccountId || route.merchantAccountId !== row.merchantAccountId) {
    throw new Error("Direct settlement route mismatch");
  }
}

/**
 * Records a payment outcome for an order and updates captured_minor and financial_status with it.
 * `succeeded` is idempotent: once the order has captured its amount, a second call changes nothing.
 * A zero amount writes no transaction (a 100%-off order moves no money).
 */
export async function settlePayment(tx: Tx, ctx: EventCtx, orderId: string, payment: string | SettlementIdentity, amount: bigint, outcome: "succeeded" | "pending" | "failed", providerCurrency: string | null = null, asyncPayment = false): Promise<boolean> {
  // Global lock order (src/customer/holders.ts): lock any store-credit customer FOR UPDATE before locking the order
  // so finishStoreCreditTender never acquires customers FOR UPDATE while holding cm__orders.
  await lockOrderStoreCreditCustomers(tx, ctx.orgId, orderId);
  const [locked] = await lockOrder(tx, ctx.orgId, orderId);
  if (!locked) throw new Error(`Order ${orderId} does not exist`);
  const order = unpackRow(orderFields, locked.fields);
  if (directProvider(ctx)) assertDirectRoute(ctx, order);
  else if (ctx.route?.paymentProvider === "adyen") assertAdyenRoute(ctx, order);
  else await assertStripeRoute(tx, ctx.orgId, order, ctx.route);
  const separate = order.draftOrderId || directProvider(ctx) || ctx.route?.paymentProvider === "adyen";
  const settled = await settleLockedPayment(tx, ctx, order, payment, amount, outcome, providerCurrency, {
    timing: asyncPayment ? "async" : separate ? "separate" : "placement",
    delayed: asyncPayment && !order.draftOrderId,
    deferRiskEvent: true,
  });
  await settled.queueRiskEvent?.();
  return settled.riskAssessed;
}

/** settlePayment of an order row this transaction already holds locked, as it stands now. */
async function settleLockedPayment(tx: Tx, ctx: EventCtx, order: OrderRow, payment: string | SettlementIdentity, amount: bigint, outcome: "succeeded" | "pending" | "failed", providerCurrency: string | null = null, {
  commitStock, timing = "placement", delayed = false, snapshotLines, deferRiskEvent = false,
}: { commitStock?: () => Promise<void>; timing?: PaymentTiming; delayed?: boolean; snapshotLines?: readonly OrderSnapshotLineInput[]; deferRiskEvent?: boolean } = {}): Promise<{ riskAssessed: boolean; queueRiskEvent?: () => Promise<void> }> {
  const { orgId } = ctx;
  const orderId = order.id;
  if (order.captureMethod !== "automatic") return { riskAssessed: false };
  const direct = directProvider(ctx);
  if (direct && (typeof payment === "string" || !payment.paymentIntent || payment.sessionId !== order.providerSessionId ||
      payment.paymentIntent !== order.providerPaymentId || amount !== order.providerAmountTotalMinor || providerCurrency !== order.currency)) {
    throw new Error("Direct settlement does not match order");
  }
  const adyen = ctx.route?.paymentProvider === "adyen";
  // An Adyen outcome settles exactly the session, PSP reference, amount and currency the order was placed with; anything else is not its money.
  if (adyen && (typeof payment === "string" || !payment.paymentIntent || payment.sessionId !== order.providerSessionId ||
      (order.providerPaymentId !== null && payment.paymentIntent !== order.providerPaymentId) || amount !== order.providerAmountTotalMinor ||
      providerCurrency?.toUpperCase() !== order.currency)) throw new Error("Adyen settlement does not match order");
  if (order.capturedMinor > 0n) {
    if (!adyen && !direct && outcome === "succeeded" && typeof payment !== "string") await attachPlacedPaymentIntent(tx, order, payment);
    return { riskAssessed: false };
  }
  if (order.financialStatus === "voided") return { riskAssessed: false };
  // A delayed settlement meets an order that was priced earlier: what it settles must be that order's money, or a person decides.
  const session = typeof payment === "string" ? null : payment;
  if (delayed && session && (order.paymentProvider || outcome === "succeeded") && (await holdForForeignSettlement(tx, ctx, order, session))) return { riskAssessed: false };

  if (amount !== 0n) {
    const sale = {
      orgId, orderId, amountMinor: amount, currency: order.currency, providerCurrency: providerCurrency?.toUpperCase() ?? null,
      stripeObjectId: typeof payment === "string" ? payment : payment.paymentIntent ?? payment.sessionId,
      stripeSessionId: session?.sessionId, providerChargeId: order.providerChargeId ?? order.stripeChargeId, providerEventId: ctx.eventId, createdAt: ctx.now,
    };
    if (direct) {
      await tx.insert(paymentTransactions).values({
        ...sale, ...stripeAccountFields(order), stripeObjectId: null, stripeSessionId: null,
        provider: direct, providerObjectId: order.providerPaymentId, providerPaymentId: order.providerPaymentId,
        providerSessionId: order.providerSessionId, id: randomUUIDv7(), kind: "sale", status: outcome,
      });
    } else if (adyen && typeof payment !== "string") {
      // Neutral identity only: an Adyen sale has no Stripe object. A replayed success is stopped above by captured_minor.
      const insert = tx.insert(paymentTransactions).values({
        ...sale, ...stripeAccountFields(order), stripeObjectId: null, stripeSessionId: null, provider: "adyen",
        providerObjectId: payment.paymentIntent, providerPaymentId: payment.paymentIntent, providerSessionId: payment.sessionId,
        id: randomUUIDv7(), kind: "sale", status: outcome,
      });
      if (outcome === "succeeded") await insert;
      else await insert.onConflictDoNothing();
    } else if (outcome === "succeeded") {
      const { inserted } = await recordStripeSale(tx, sale, ctx.route, order);
      if (!inserted) return { riskAssessed: false };
    } else {
      await tx.insert(paymentTransactions).values({
        ...sale, ...stripeAccountFields(order), providerObjectId: sale.stripeObjectId, providerSessionId: sale.stripeSessionId,
        providerPaymentId: session?.paymentIntent, id: randomUUIDv7(), kind: "sale", status: outcome,
      }).onConflictDoNothing();
    }
  }
  if (!adyen && !direct && outcome === "succeeded" && session?.paymentIntent && !order.providerPaymentId && !order.stripePaymentIntentId) {
    await tx.update(orders).set({ stripePaymentIntentId: session.paymentIntent, providerPaymentId: session.paymentIntent }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    if (order.checkoutId) await tx.update(checkouts).set({ providerPaymentId: session.paymentIntent })
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, order.checkoutId), isNull(checkouts.providerPaymentId)));
  }
  const draftMismatch = order.draftOrderId && outcome === "succeeded" && (amount !== order.totalMinor || (providerCurrency && providerCurrency.toUpperCase() !== order.currency));
  if (draftMismatch) {
    const reason = `Stripe charged ${amount} ${providerCurrency?.toUpperCase() ?? ""} but the draft order's total is ${order.totalMinor} ${order.currency} (minor units)`.replace("  ", " ");
    logger.warn("draft_order.payment_mismatch", { orgId, orderId, amount: amount.toString() });
    await tx.update(orders).set({ stripeAmountTotalMinor: amount, providerAmountTotalMinor: amount, attentionReason: reason, holdReason: reason, updatedAt: ctx.now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  }
  // An imported order (lane I) has no checkout, so no gift card or store credit hold.
  const gift = outcome === "succeeded" && order.checkoutId ? await finishTender(tx, orgId, order.checkoutId, orderId) : 0n;
  const storeCredit = outcome === "succeeded" && order.checkoutId && order.storeCreditMinor > 0n ? await finishStoreCreditTender(tx, orgId, order.checkoutId, orderId, ctx.now) : 0n;
  const tender = sumMinor([gift, storeCredit]);
  if (amount === 0n) {
    if (outcome !== "succeeded") return { riskAssessed: false };
    if (order.totalMinor === tender) {
      const [paid] = await tx.update(orders).set({ capturedMinor: tender, financialStatus: "paid", updatedAt: ctx.now }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).returning();
      if (order.financialStatus !== "paid") {
        const assessed = paid.source === null ? await assessOrder(tx, orgId, orderId, paid.updatedAt, { deferEvent: deferRiskEvent }) : undefined;
        await queueOrderPaid(tx, assessed?.order ?? paid, { timing, commitStock, lines: snapshotLines, riskAssessment: assessed });
        return { riskAssessed: assessed !== undefined, queueRiskEvent: assessed?.queueRiskEvent };
      }
    } else if (order.holdReason === null && !draftMismatch) {
      // A payment of nothing for an order that has a price is not a payment.
      const reason = `Stripe settled a payment of 0 for an order of ${order.totalMinor}`;
      await tx.update(orders).set({ attentionReason: addReason(order.attentionReason, reason), holdReason: reason, updatedAt: ctx.now }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    }
    return { riskAssessed: false };
  }
  if (outcome === "succeeded" && delayed) {
    const reason = netTenderMismatch(order, amount, tender, providerCurrency);
    if (reason) await holdOrder(tx, ctx, order, reason);
  }
  if (outcome === "succeeded") {
    // A pre-order's deposit pays part of the order and its schedules the rest (src/orders/deferred-balance.ts): it is partially paid until they are.
    // Only a payment short of the total reads them, so every other order settles with no extra statement.
    const captured = sumMinor([amount, tender]);
    if (captured < order.totalMinor && sumMinor([captured, ...(await openSchedules(tx, orgId, orderId)).map((s) => s.amountMinor)]) === order.totalMinor) {
      await tx.update(orders).set({ capturedMinor: captured, financialStatus: "partially_paid", updatedAt: ctx.now, version: sql`${orders.version} + 1` })
        .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
      return { riskAssessed: false };
    }
    const [paid] = await markOrderPaid(tx, orgId, orderId, String(captured), ctx.now);
    // A payment that arrives for an order already cancelled (a link paid after the cancel) is money to give back, not a sale to report.
    if (order.financialStatus !== "paid" && order.status !== "cancelled") {
      const assessed = paid.source === null ? await assessOrder(tx, orgId, orderId, ctx.now, { deferEvent: deferRiskEvent }) : undefined;
      await queueOrderPaid(tx, assessed?.order ?? paid, {
        timing,
        awaitsStripeRisk: true,
        commitStock,
        lines: snapshotLines,
        riskAssessment: assessed,
      });
      return { riskAssessed: assessed !== undefined, queueRiskEvent: assessed?.queueRiskEvent };
    }
  } else if (outcome === "failed") {
    await cancelOrder(tx, ctx, order, { asyncPaymentFailed: timing === "async" });
    if (order.checkoutId) {
      await finishTender(tx, orgId, order.checkoutId);
      if (order.storeCreditMinor > 0n) await finishStoreCreditTender(tx, orgId, order.checkoutId, undefined, ctx.now);
    }
  }
  return { riskAssessed: false };
}

/**
 * A payment that failed after the order existed: the order is cancelled, its stock goes back on sale, its discount uses are given
 * back, and its cart is open again so the shopper can pay once more. Runs once: the order's status is the guard.
 */
export async function cancelOrder(tx: Tx, ctx: EventCtx, order: OrderRow, opts: { voidMoney?: boolean; asyncPaymentFailed?: boolean } = {}) {
  const { orgId } = ctx;
  if (order.status === "cancelled") return;
  // An order made from a draft has no checkout, so no cart to reopen and no discount uses to give back.
  const [checkout] = order.checkoutId === null ? [] : await tx.select({ cartId: checkouts.cartId, discountCodes: checkouts.discountCodes }).from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, order.checkoutId)));
  if (checkout) {
    for (const code of [...checkout.discountCodes].sort()) {
      // A use the order never took (it was past its limit when the order arrived) is not given back.
      if (order.attentionReason?.includes(`Discount code ${code} was past its usage limit`)) continue;
      await countCodeUse(tx, orgId, code, -1, order.checkoutId);
    }
    // The cart is reopened only when no other live order holds it.
    const [otherOrder] = await tx.select({ id: orders.id }).from(orders).innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
      .where(and(eq(orders.orgId, orgId), eq(checkouts.cartId, checkout.cartId), ne(orders.id, order.id), ne(orders.status, "cancelled"))).limit(1);
    const [openCheckout] = await tx.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, checkout.cartId), eq(checkouts.status, "open"))).limit(1);
    if (!otherOrder) {
      // A newer checkout that was left open while this payment processed makes the cart `checking_out`, not `open`.
      await tx.update(carts).set({ status: openCheckout ? "checking_out" : "open", version: sql`${carts.version} + 1` })
        .where(and(eq(carts.orgId, orgId), eq(carts.id, checkout.cartId), eq(carts.status, "completed")));
    }
  }
  // What the order still holds, wherever it is held now (a fulfilment order may have been moved since it was placed): a CANCEL refund already released its units.
  await releaseRemaining(tx, orgId, order.id, await lineStates(tx, orgId, order.id));
  // A failed payment voids the order. A held order that a person sends back for a refund keeps its money state: the refund events say what was returned.
  const [cancelled] = await tx.update(orders).set({
    ...(opts.voidMoney === false ? {} : { financialStatus: "voided" as const }), status: "cancelled", attentionReason: withSegment(order.attentionReason, AUTO_FULFIL, null), // an automatic fulfilment will not run for it now
    cancelReason: opts.voidMoney === false ? "other" : "declined", cancelledAt: ctx.now, updatedAt: ctx.now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  await revokeDigitalGrants(tx, orgId, order.id); // a cancelled order owes no downloads; the download route also checks the order live
  await cancelOrderFraudEvaluations(tx, cancelled, ctx.now);
  await syncFulfillmentOrders(tx, cancelled, ctx.now); // the order's fulfilment orders close with it, so nothing is printed or fulfilled for a voided order
  await retireVoidedCards(tx, cancelled); // a card its hold voided stays disabled for good (src/giftcards/products.ts)
  await queueOrderCancelled(tx, cancelled, { restock: true, cancelled_by: "system", ...(opts.asyncPaymentFailed ? { async_payment_failed: true } : {}) });
}

/** The part of a Stripe refund object that is kept. */
export type RefundLike = { id: string; amount: number; status?: string | null; reason?: string | null; created?: number; currency?: string | null; metadata?: Record<string, string> | null };
export type ChargeLike = {
  id: string; amount_refunded: number; currency: string; payment_intent: string | { id: string } | null; metadata?: Record<string, string> | null;
  /** The charge's refunds. Stripe leaves this out of events unless it is expanded, so it is often missing (see applyRefund). `has_more` means `data` is only the first page. */
  refunds?: { data?: RefundLike[] | null; has_more?: boolean | null } | null;
};
/** A Stripe refund object, as `refund.updated`, `refund.failed` and `charge.refund.updated` carry it. It has no org metadata: the order is found by its payment intent. */
export type RefundObject = RefundLike & { payment_intent?: string | { id: string } | null; charge?: string | { id: string } | null };

type RefundStatus = "pending" | "succeeded" | "failed";
/** Stripe's five refund statuses in the three the table keeps. `requires_action` is not money moved yet. A refund with no status counts as succeeded. */
export const refundStatus = (status: string | null | undefined): RefundStatus =>
  status === "failed" || status === "canceled" ? "failed" : status === "pending" || status === "requires_action" ? "pending" : "succeeded";

/**
 * A refund's status only moves forward: pending -> succeeded -> failed. Stripe's refund can fail after it succeeded (a bank sends it
 * back: `refund.failed`), and a failed or canceled refund is final. Events and snapshots arrive in any order, so a status that is not
 * further along than the one recorded is a stale snapshot and changes nothing (it cannot lower refunded_minor or send a second notice).
 */
const RANK: Record<RefundStatus, number> = { pending: 0, succeeded: 1, failed: 2 };
const movesForward = (from: RefundStatus, to: RefundStatus) => RANK[to] > RANK[from];

/** Ids that start so are stand-ins: refunds booked from a charge's cumulative total when its refund list could not be fetched. No new ones are made (an unknown amount is retried, not guessed); rows made earlier are retired when a complete list arrives. */
const STAND_IN = "total:";
const RETIRED = "replaced by the Stripe refund ids";
export const paymentIntentOf = (value: string | { id: string } | null | undefined): string | undefined => (typeof value === "string" ? value : value?.id);

type RefundRow = { id: string; stripeRefundId: string | null; giftTransactionId: string | null; amountMinor: bigint; shippingMinor: bigint; taxMinor: bigint; status: RefundStatus };
type RefundOps = {
  retire: RefundRow[];
  /** `adopt`: the Stripe id of a refund that a governed refund created (see `intentOf`): the row is the intent made before the call and gets that id. */
  move: { row: RefundRow; to: RefundStatus; adopt?: string; notify?: boolean }[];
  /** `tag`: the governance request the refund's metadata names, when it was asked for through one (its own checks apply, not a dashboard refund's). */
  add: { stripeId: string; amount: bigint; reason: string | null; at: Date; status: RefundStatus; absorbed: bigint; tag: string | null; notify?: boolean }[];
};

/**
 * Records the refunds a `charge.refunded` event reports, one `cm__refunds` row each, linked to its `refund` payment transaction
 * (the transaction's stripe_object_id is the row's stripe_refund_id), with one `refunds/create` outbox row and one running-total
 * update on the order. A repeated or reordered event adds nothing twice.
 *
 * Where the refunds come from. When the charge in the event lists its refunds (`charge.refunds.data`, without `has_more`), that list is the whole truth:
 * Stripe leaves it out of events unless it is expanded, so the webhook route fetches it from the Stripe API first (withRefundList).
 * When that call fails, or the list does not account for the charge's cumulative `amount_refunded`, the amount is unknown: the event
 * fails and is kept, unprocessed, and Stripe retries it (nothing is booked from a total, because a total has no status). Without a
 * complete list, refunds that failed earlier do not stand in for the missing money: a new refund of the same amount would be lost.
 *
 * Statuses. A refund's Stripe status is kept (pending, succeeded, failed; `requires_action` is pending, `canceled` is failed) and only
 * moves forward (see RANK). Only succeeded refunds count in the order's refunded_minor and send a notice, once per Stripe refund id;
 * pending ones count only against what was captured. A refund first seen already failed is recorded as failed (it moves no money and sends
 * no notice), so a later, staler snapshot of it cannot be booked as a new refund. Each change of status is a new transaction row.
 *
 * Stand-ins made by earlier code (`total:<charge>:<amount>`): a complete list retires all of them, even a list of failed refunds
 * only, and the listed refunds are recorded under their own ids, so money is counted once and only the part the stand-ins did not
 * cover sends a notice.
 *
 * Refused, not recorded: refunds, pending ones included, that add up to more than the order captured (the orders CHECK would refuse
 * it anyway). The order is flagged for a person.
 */
export async function applyRefund(tx: Tx, ctx: EventCtx, charge: ChargeLike): Promise<"applied" | "unchanged" | "refused"> {
  const paymentIntent = paymentIntentOf(charge.payment_intent);
  if (!paymentIntent) throw new Error(`Charge ${charge.id} has no payment intent`);
  const order = await refundableOrder(tx, ctx.orgId, paymentIntent, `Charge ${charge.id}`);
  if (!order && await unbookedOfferPayment(tx, ctx.orgId, paymentIntent, charge.metadata?.post_purchase_offer_id)) {
    logger.info("refund.offer_refund_skipped", { chargeId: charge.id, paymentIntent, reason: "a post-purchase offer's charge that no order took" });
    return "unchanged";
  }
  if (!order) throw new Error(`Charge ${charge.id} refunds payment intent ${paymentIntent}, which has no order`);
  const list = charge.refunds?.data;
  // A page that says `has_more` is not the whole list: refunds beyond it (a failed one, say) would be missing from the books.
  return recordRefunds(tx, ctx, order, { chargeId: charge.id, paymentIntent, listed: list ?? [], complete: Boolean(list) && !charge.refunds?.has_more, chargeTotal: BigInt(charge.amount_refunded), currency: charge.currency });
}

/**
 * One refund's own event (`refund.updated`, `refund.failed`, `charge.refund.updated`): moves a recorded refund to its new status, or
 * records the refund when this is the first the order hears of it. Stripe sends these to every endpoint of the account, and the refund
 * carries no org. When the payment intent has no order here, the route asks Stripe whose charge it is and passes `owned`: `false` is
 * another app's refund and is skipped; `true` (ours) or `null` (could not be told) wait for the order: the event fails and is kept,
 * unprocessed, and the order applies it itself when it is created (applyEarlyRefunds). The same wait holds while a `charge.refunded`
 * for that payment intent is being kept.
 */
export async function applyRefundUpdate(tx: Tx, ctx: EventCtx, refund: RefundObject, owned: boolean | null = null): Promise<"applied" | "unchanged" | "refused" | "skipped"> {
  const paymentIntent = paymentIntentOf(refund.payment_intent);
  if (!paymentIntent) return "skipped";
  const order = await refundableOrder(tx, ctx.orgId, paymentIntent, `Refund ${refund.id}`);
  if (!order && await unbookedOfferPayment(tx, ctx.orgId, paymentIntent, refund.metadata?.post_purchase_offer_id)) {
    logger.info("refund.update_skipped", { refundId: refund.id, paymentIntent, reason: "a post-purchase offer's charge that no order took" });
    return "skipped";
  }
  if (!order) {
    const [kept] = await tx.select({ id: providerEvents.eventId }).from(providerEvents).where(and(
      eq(providerEvents.orgId, ctx.orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.type, "charge.refunded"), isNull(providerEvents.processedAt),
      sql`${providerEvents.payload} #>> '{data,object,payment_intent}' = ${paymentIntent}`)).limit(1);
    if (kept || owned !== false) throw new Error(`Refund ${refund.id} refunds payment intent ${paymentIntent}, which has no order yet${owned === null ? " (whose it is could not be established)" : ""}`);
    logger.info("refund.update_skipped", { refundId: refund.id, paymentIntent, reason: "not a payment of this org" });
    return "skipped";
  }
  return recordRefunds(tx, ctx, order, {
    chargeId: paymentIntentOf(refund.charge as string | { id: string } | null | undefined) ?? null, paymentIntent, listed: [refund], complete: false, chargeTotal: null, currency: refund.currency ?? null,
  });
}

/**
 * Whether a payment intent is a one-click post-purchase offer's charge that no order booked (src/checkout/post-purchase.ts): the accept
 * was refused or closed and its money given back, so its refund events have no sale to land on. A `charged` accept's payment is the
 * order's and is refunded the normal way. `offerId` is the charge's or refund's `post_purchase_offer_id` metadata, when it has it.
 */
async function unbookedOfferPayment(tx: Tx, orgId: string, paymentIntent: string, offerId?: string | null): Promise<boolean> {
  const t = postPurchaseOffers;
  const named = offerId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(offerId) ? [eq(t.id, offerId)] : [];
  const [row] = await tx.select({ id: t.id }).from(t).where(and(
    eq(t.orgId, orgId), eq(t.providerPaymentId, paymentIntent), ne(t.status, "charged"), ...named)).limit(1);
  return row !== undefined;
}

/** The order of a payment intent, locked. Null when there is none. Throws while its payment is pending: nothing is captured to refund against yet. */
async function refundableOrder(tx: Tx, orgId: string, paymentIntent: string, what: string): Promise<OrderRow | null> {
  // The order's own payment intent, or one an order edit's payment link was paid with: either can be refunded.
  const order = await orderOfPaymentIntent(tx, orgId, paymentIntent, true);
  if (!order) return null;
  // A delayed payment that Stripe has already captured and refunded can be reported in either order. Until our own success
  // event settles the order there is nothing to refund against, so the event is kept and retried, as when the order is missing.
  if (order.financialStatus === "pending" && order.capturedMinor === 0n) {
    throw new Error(`${what} refunds payment intent ${paymentIntent}, whose order #${order.number} payment is still pending`);
  }
  return order;
}

async function recordRefunds(
  tx: Tx, ctx: EventCtx, order: OrderRow,
  input: { chargeId: string | null; paymentIntent: string; listed: RefundLike[]; complete: boolean; chargeTotal: bigint | null; currency: string | null },
): Promise<"applied" | "unchanged" | "refused"> {
  const { orgId } = ctx;
  await assertStripeRoute(tx, orgId, order, ctx.route);
  const ownPayment = order.providerPaymentId ?? order.stripePaymentIntentId;
  const [gift] = await tx.select({ refunded: sql<string>`coalesce(sum(${refunds.amountMinor}),0)` }).from(refunds)
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), sql`${refunds.giftTransactionId} is not null`));
  const giftRefunded = BigInt(gift.refunded);
  const rows = await tx.select({
    id: refunds.id, stripeRefundId: sql<string | null>`coalesce(${refunds.providerRefundId}, ${refunds.stripeRefundId})`,
    paymentId: sql<string | null>`coalesce(${refunds.providerPaymentId}, ${refunds.paymentIntent})`,
    paymentProvider: refunds.paymentProvider, providerAccountId: refunds.providerAccountId, merchantAccountId: refunds.merchantAccountId,
    giftTransactionId: refunds.giftTransactionId, amountMinor: refunds.amountMinor, shippingMinor: refunds.shippingMinor,
    taxMinor: refunds.taxMinor, status: refunds.status,
  }).from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id)));
  for (const row of rows) {
    if (!routeMatches(order, row)) throw new Error("Refund route mismatch");
    if (row.paymentId && row.paymentId !== input.paymentIntent && input.listed.some(r =>
      row.stripeRefundId === r.id || row.id === r.metadata?.governance_request_id?.toLowerCase())) {
      throw new Error("Refund payment mismatch");
    }
  }
  const byStripeId = new Map(rows.flatMap((r) => (r.stripeRefundId ? [[r.stripeRefundId, r] as const] : [])));
  // A governed refund (orders/refund.ts) writes a pending row with no Stripe id (id = its governance request id) before it calls Stripe, and the
  // refund carries that id in metadata. The first refund seen for such a row is that row, not a new one: otherwise the money would count twice.
  const intentOf = (r: RefundLike) => {
    const requestId = r.metadata?.governance_request_id?.toLowerCase();
    return requestId ? rows.find((row) => row.id === requestId && row.stripeRefundId === null && row.giftTransactionId === null) : undefined;
  };
  const listed = [...input.listed].sort((a, b) => (a.created ?? 0) - (b.created ?? 0) || a.id.localeCompare(b.id));

  // Plan first, write after: a refusal must leave every row as it was. `settled` is what the order will show as refunded,
  // `known` adds the pending refunds and is what is held against the captured amount.
  const ops: RefundOps = { retire: [], move: [], add: [] };
  let settled = order.refundedMinor;
  let known = order.refundedMinor + rows.filter((r) => r.status === "pending").reduce((sum, r) => sum + r.amountMinor, 0n);
  const count = (status: RefundStatus, amount: bigint, sign: 1n | -1n) => {
    if (status !== "failed") known += sign * amount;
    if (status === "succeeded") settled += sign * amount;
  };

  // A refund first seen already failed or canceled is recorded as failed, with no effect on the money: the row is what stops a later,
  // staler snapshot of it (still pending or succeeded) from being booked as a new refund.
  const adopted = new Set<string>();
  const notifyOf = (r: RefundLike): boolean | undefined => (r.metadata?.notify === "false" ? false : undefined);
  const fresh = listed.filter((r) => {
    if (byStripeId.has(r.id) || r.amount <= 0) return false;
    const intent = intentOf(r);
    if (!intent || adopted.has(intent.id)) return true;
    adopted.add(intent.id);
    ops.move.push({ row: intent, to: refundStatus(r.status), adopt: r.id, notify: notifyOf(r) });
    count(intent.status, intent.amountMinor, -1n);
    count(refundStatus(r.status), intent.amountMinor, 1n);
    return false;
  });
  const freshLive = fresh.filter((r) => refundStatus(r.status) !== "failed");
  const standIns = rows.filter((r) => r.stripeRefundId?.startsWith(STAND_IN) && r.status !== "failed");
  let credit = 0n;
  if (standIns.length && input.complete) {
    // The complete list is the whole truth: whatever it holds replaces the stand-ins, and an empty or failed-only list retires them for nothing.
    for (const row of standIns) { ops.retire.push(row); count(row.status, row.amountMinor, -1n); credit += row.status === "succeeded" ? row.amountMinor : 0n; }
  } else if (standIns.length && freshLive.length) {
    // One refund's event cannot say which part of a stand-in it is; the charge's next event, with the whole list, can. Keep this one for then.
    throw new Error(`Refund ${freshLive[0].id} waits for the charge's refund list: order #${order.number} still holds an unlisted stand-in refund`);
  }
  for (const r of listed) {
    const row = byStripeId.get(r.id);
    const to = refundStatus(r.status);
    if (!row || row.status === to) continue;
    if (!movesForward(row.status, to)) {
      logger.info("refund.stale_status_ignored", { refundId: r.id, orderId: order.id, recorded: row.status, snapshot: to });
      continue;
    }
    ops.move.push({ row, to, notify: notifyOf(r) });
    count(row.status, row.amountMinor, -1n);
    count(to, row.amountMinor, 1n);
  }
  for (const r of fresh) {
    const status = refundStatus(r.status);
    const amount = BigInt(r.amount);
    const absorbed = status === "succeeded" ? (credit < amount ? credit : amount) : 0n;
    credit -= absorbed;
    ops.add.push({ stripeId: r.id, amount, reason: r.reason ?? null, at: r.created ? new Date(r.created * 1000) : ctx.now, status, absorbed,
      tag: r.metadata?.governance_request_id ?? null, notify: notifyOf(r) });
    count(status, amount, 1n);
  }
  // The charge's total can name money that no refund accounts for (the list was not fetched, or is older than the event). Money nobody
  // accounts for has no status, so the event is retried, not booked. A failed or canceled refund accounts for part of a total that was
  // written before it failed, but only the complete list can say so: with no list, a failed refund of the same amount could be standing
  // in for a new, successful one, and acknowledging the event would lose that refund.
  const failedIds = new Map<string, bigint>(rows.filter((r) => r.status === "failed" && !r.stripeRefundId?.startsWith(STAND_IN)).map((r) => [r.stripeRefundId ?? r.id, r.amountMinor]));
  for (const r of listed) if (refundStatus(r.status) === "failed") failedIds.set(r.id, BigInt(r.amount));
  const failed = input.complete ? [...failedIds.values()].reduce((sum, amount) => sum + amount, 0n) : 0n;
  if (input.chargeTotal !== null && input.chargeTotal > known - giftRefunded + failed) {
    throw new Error(`Charge ${input.chargeId}: Stripe says ${input.chargeTotal} is refunded but the listed refunds account for ${known + failed}; the refund list is not complete yet`);
  }
  // A total alone cannot be acknowledged even when the books already show that much: the refund behind the books may have failed since,
  // and the same amount may now be a different, successful refund whose own event only the list can name.
  if (input.chargeTotal !== null && input.chargeTotal > 0n && !input.complete) {
    throw new Error(`Charge ${input.chargeId}: the event carries only the refunded total ${input.chargeTotal}, not the refund list; it is kept until the list can be read`);
  }
  if (!ops.retire.length && !ops.move.length && !ops.add.length) {
    let current = order;
    for (const refund of listed) {
      const row = byStripeId.get(refund.id);
      if (row?.status === "succeeded" && refundStatus(refund.status) === "succeeded") {
        current = await applyPendingRestockInTx(tx, orgId, current, row.id, ctx.now);
      }
    }
    return "unchanged";
  }

  if (known > order.capturedMinor || known - giftRefunded > await stripePaidMinor(tx, order)) {
    await tx.update(orders).set({ attentionReason: addReason(order.attentionReason, `Stripe refunded ${known} but only ${order.capturedMinor} was captured; the refund was not recorded`), updatedAt: ctx.now })
      .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    return "refused";
  }

  const transaction = (stripeObjectId: string, amount: bigint, status: RefundStatus, at: Date) => tx.insert(paymentTransactions).values({
    orgId, id: randomUUIDv7(), orderId: order.id, kind: "refund", status, amountMinor: amount, currency: order.currency, providerCurrency: input.currency?.toUpperCase() ?? null,
    ...stripeAccountFields(order), providerObjectId: stripeObjectId,
    providerChargeId: input.chargeId ?? (ownPayment === input.paymentIntent ? order.providerChargeId ?? order.stripeChargeId : null),
    stripeObjectId, providerEventId: ctx.eventId, createdAt: at,
  });
  // refunds/create is Shopify's "a refund was created", not "money moved" (src/orders/refund-webhook.ts). A refund first seen here (made in Stripe's
  // dashboard) is queued as it is added, unless it is already failed. A leg of a refund made here was queued by its request (refundOrder), but a
  // webhook may be first to see it (the request's answer was lost), so it is queued again; the unique index keeps the first. Never on a refusal.
  const created = async (row: RefundRow, to: RefundStatus, notify?: boolean) => {
    if (to === "failed") return;
    const requestId = await requestOfRow(tx, orgId, row.id);
    if (requestId && ctx.eventId === row.id) return; // refundOrder's own booking of its leg: the request queues it once every leg is answered.
    const [fresh] = await tx.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, row.id)));
    if (requestId) await queueRequestRefundCreated(tx, order, requestId, notify);
    else await queueRefundCreated(tx, order, { id: row.id, rows: [fresh], notify });
  };
  for (const row of ops.retire) {
    await tx.update(refunds).set({ status: "failed", reason: RETIRED, version: sql`${refunds.version} + 1` }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, row.id)));
    await transaction(row.stripeRefundId!, row.amountMinor, "failed", ctx.now);
  }
  for (const { row, to, adopt, notify } of ops.move) {
    const stripeId = adopt ?? row.stripeRefundId!;
    await tx.update(refunds).set({ status: to, ...taxColumns(order), ...routeColumns(order), providerRefundId: stripeId, providerPaymentId: input.paymentIntent, ...(adopt ? { stripeRefundId: adopt } : {}), version: sql`${refunds.version} + 1` }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, row.id)));
    await transaction(stripeId, row.amountMinor, to, ctx.now);
    await created(row, to, notify);
  }
  // A refund made outside Commerce (Stripe's dashboard) is booked as it is, and flagged as a person's refund is when it takes credit that edits
  // spent (orders/refund.ts flagRefundBeyondEdits). One asked for through a governed request is that request's.
  for (const piece of ops.add) {
    if (piece.status === "failed" || piece.tag || piece.amount <= piece.absorbed) continue;
    await flagRefundBeyondEdits(tx, order, subtractMinor(piece.amount, piece.absorbed), `Stripe refund ${piece.stripeId}, made outside Commerce,`);
  }
  for (const piece of ops.add) {
    const id = randomUUIDv7();
    await tx.insert(refunds).values({
      // Its id is minted here, under the order's lock: the money timeline places it by that, not by Stripe's time (orders/edit-balance.ts).
      orgId, id, orderId: order.id, amountMinor: piece.amount, reason: piece.reason, stripeRefundId: piece.stripeId, status: piece.status, createdAt: piece.at,
      ...taxColumns(order), ...routeColumns(order), providerRefundId: piece.stripeId, providerPaymentId: input.paymentIntent,
      paymentIntent: input.paymentIntent === ownPayment ? null : input.paymentIntent,
    });
    await transaction(piece.stripeId, piece.amount, piece.status, piece.at);
    // A part that replaces a stand-in the books already counted (`absorbed`) is not news; the rest is a refund made in Stripe.
    if (piece.status !== "failed" && piece.amount > piece.absorbed) {
      const [row] = await tx.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, id)));
      await queueRefundCreated(tx, order, { id, rows: [row], notify: piece.notify, amountMinor: subtractMinor(piece.amount, piece.absorbed) });
    }
  }
  const status = settled === 0n ? "paid" : settled === order.capturedMinor ? "refunded" : "partially_refunded";
  // A cancelled order that took money (a held order a person marked refunded, once the money was back) tells its shopper the money is back. If a
  // refund then fails (the bank sends it back) nothing is on its way and no email will come: a person must return the rest by hand.
  const failedNow = [...ops.move.filter((m) => m.to === "failed").map((m) => m.row.stripeRefundId), ...ops.add.filter((a) => a.status === "failed").map((a) => a.stripeId)];
  const strandedRefund = order.status === "cancelled" && order.capturedMinor > 0n && settled < order.capturedMinor && failedNow.length > 0;
  const [updatedOrder] = await tx.update(orders).set({
    refundedMinor: settled, ...(["paid", "partially_refunded", "refunded"].includes(order.financialStatus) ? { financialStatus: status } : {}),
    ...(strandedRefund ? { attentionReason: addReason(order.attentionReason, `Refund ${failedNow.join(", ")} failed on cancelled order #${order.number}: ${order.capturedMinor - settled} of the captured ${order.capturedMinor} (minor units) is still with us and has to be returned by hand`) } : {}),
    ...(ownPayment === input.paymentIntent && !order.providerChargeId && !order.stripeChargeId ? { stripeChargeId: input.chargeId, providerChargeId: input.chargeId } : {}), updatedAt: ctx.now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  if (ops.move.some(m => m.to === "succeeded") || ops.add.some(a => a.status === "succeeded")) {
    await disableRefundedProductCards(tx, orgId, order.id, status === "refunded");
  }
  let currentOrder = updatedOrder;
  const succeededRowIds = ops.move.filter((m) => m.to === "succeeded").map((m) => m.row.id);
  if (succeededRowIds.length && currentOrder) {
    for (const reqId of succeededRowIds) {
      currentOrder = await applyPendingRestockInTx(tx, orgId, currentOrder, reqId, ctx.now);
    }
  }
  const failedRowIds = ops.move.filter((m) => m.to === "failed").map((m) => m.row.id);
  if (failedRowIds.length && currentOrder) {
    const [hadCancel] = await tx.select({ id: refundLines.orderLineId }).from(refundLines).where(and(
      eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id), eq(refundLines.restockType, "CANCEL"), inArray(refundLines.refundId, failedRowIds),
    )).limit(1);
    if (hadCancel) await refreshFulfillmentState(tx, currentOrder, ctx.now);
  }
  return "applied";
}

/**
 * Whether a charge is this org's. A charge made by a checkout names its org in its metadata. A charge of a subscription's invoice does not:
 * the shop identity is on the subscription, so the charge is this org's when its payment intent is the payment intent of one of this org's orders.
 * A charge that names another org is never ours, whatever its payment intent (REV-01).
 */
export async function chargeIsOurs(q: Queryable, orgId: string, charge: Pick<ChargeLike, "payment_intent" | "metadata">): Promise<boolean> {
  const named = charge.metadata?.org_id;
  if (named) return named === orgId;
  const paymentIntent = paymentIntentOf(charge.payment_intent);
  if (!paymentIntent) return false;
  // The order's own payment intent, or one an order edit's payment link collected with.
  return (await orderOfPaymentIntent(q, orgId, paymentIntent)) !== undefined;
}

/** Remembers the charge id on the order when `charge.succeeded` arrives after the order exists. */
export async function noteCharge(tx: Tx, orgId: string, charge: ChargeLike, route?: Route | null) {
  const paymentIntent = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentIntent) return;
  const order = await orderOfPaymentIntent(tx, orgId, paymentIntent, true);
  if (!order) return;
  await assertStripeRoute(tx, orgId, order, route);
  if ((order.providerPaymentId ?? order.stripePaymentIntentId) !== paymentIntent) return;
  await tx.update(orders).set({ stripeChargeId: charge.id, providerChargeId: charge.id })
    .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id), isNull(orders.stripeChargeId), isNull(orders.providerChargeId)));
}
