// Starting a checkout: the cart's `checkoutUrl` lands here. The database work happens in short transactions
// and the Stripe calls happen between them, never inside one.
//
//   1. lock the cart; if it still has an open checkout, end that one (Stripe expire, then release) and go again;
//   2. otherwise price the cart, snapshot it into cm__checkouts, count the discount uses, hold the stock;
//   3. create the Stripe Checkout Session (idempotency key = checkout id) and store its id.
// A Stripe failure releases everything step 2 took.
import { CheckoutRefused } from "./refusal.ts";
import { prepareLandedCost, previewLandedCost } from "../landed-cost/service.ts";
import { checkoutStockLocks } from "./stock-lock.ts";
import { accountDefaults, checkoutColumns, checkoutDefaults, type AccountSettings } from "../shop/preferences.ts";
import type { CheckoutSettings, ShippingPhone } from "../shop/preferences.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { giftCardRemovedMessage } from "../giftcards/cart.ts";
import { GiftCardCodeChanged, holdTender } from "../giftcards/tender.ts";
import { applySnapshotDiscountFunctions, priceSnapshot, shopTaxMode } from "../cart/cart.ts";
import { countCodeUse, loadCart, loadCheckoutItems, loadDiscounts } from "../cart/store.ts";
import { insertShape, prepared } from "../db/prepared.ts";
import { packRow, unpackRow } from "../db/packed-rows.ts";
import { withTx } from "../db/client.ts";
import { lockFailure, lockHolders } from "../customer/holders.ts";
import type { Db, Tx } from "../db/client.ts";
import { bundleParts } from "../bundles/stock.ts";
import { planReservation, rankLocations } from "../fulfillment/allocation.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { calculateTip, type TipSettings } from "./tip.ts";
import { cartFingerprint, ownShippingCovers, checkoutQuoteInputs } from "./live-quote.ts";
import type { LiveQuote } from "./live-quote.ts";
import { agentCheckouts, carts, checkouts, customerTokens, customers, inventoryLevels, inventoryReservations } from "../db/schema.ts";
import type { AgentSource, Attribute, DeliveryAddress, OrderLineComponent, ShippingOffer } from "../db/schema.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import type { DiscountRow } from "../pricing/load.ts";
import { applyCartMarket, countriesInMarket, countriesOfMarket, packedMarkets, packedRates, rateMemo, unpackMarkets, type PackedMarkets, type PackedRates } from "../markets/store.ts";
import type { Presentment } from "../markets/store.ts";
import { recordFunctionRuns } from "../functions/apply.ts";
import type { PendingFunctionRun } from "../functions/apply.ts";
import { loadPlans, offeredOn, planIdsOf } from "../subscriptions/plans.ts";
import { recurringParams, recurringShippingMetadata, recurringShippingPlan, signupCouponMinor, subscriptionPlanOf, trialCouponRefusal, trialDaysOf, trialShippingWaived } from "../subscriptions/checkout.ts";
import type { LinePlan } from "../subscriptions/checkout.ts";
import type { CheckoutDeps } from "./config.ts";
import { thanksLink } from "./origin.ts";
import { logger } from "../ops/log.ts";
import { CLOSE_BUDGET_MS, closeWithinBudget } from "./close.ts";
import { activeTaxRoute, type TaxRoute } from "../tax/operations.ts";
import { addressOf, quoteTax } from "../tax/quote.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import { CHECK_VIOLATION, pgError } from "./db-errors.ts";
import { tagMetadata } from "./environment.ts";
import { checkoutRoute, observeSession, type CheckoutCandidate, type CheckoutRule } from "./routing.ts";
import { selectRoute } from "../payments/accounts.ts";
import type { Route } from "../payments/port.ts";
import { isLivePaymentsAllowed } from "../payments/port.ts";
import { paymentsFor } from "../shop/payments.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { checkoutSession, releaseCheckout, type CheckoutRoute } from "./release.ts";
import { couponIdOf, dropCoupon } from "./coupon.ts";
import { giftShareFor, stripeMinimumMinor } from "./minimum.ts";
import { decimal } from "../format.ts";
import { supportsCheckoutCurrency } from "../money/currencies.ts";
import { minorAsNumber, multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { netOfQuotedTax } from "../money/tax-inclusive.ts";
import { placeFreeOrder, requireFreeOrderDetails } from "./free.ts";

/** Stripe allows a session to last 30 minutes to 24 hours; the extra minute covers the request's own latency. */
const SESSION_MINUTES = 31;
/** A hold outlives its Stripe session by this long, so a session that completes at its last second still finds its stock. */
const HOLD_MARGIN_MINUTES = 5;
/** An open checkout with no Stripe session is another request mid-flight; after this long it is treated as abandoned. */
export const IN_FLIGHT_SECONDS = 120;
/** Each pass ends one earlier checkout or makes the new one; a pass that finds another request's work (a session stored meanwhile) costs one more. */
const MAX_ATTEMPTS = 4;

export type SnapshotLine = {
  hsCode?: string | null;
  countryOfOrigin?: string | null;
  weightGrams?: number | null;
  lineId: string;
  variantId: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  quantity: number;
  unitMinor: string;
  /** Itemized merchandise tax from a gift-tender Tax Calculation. */
  taxMinor?: string;
  /** All discounts together, for this line. */
  discountMinor: string;
  requiresShipping: boolean;
  attributes: Attribute[];
  /** For a bundle: the parts one unit is made of (db/0023). Absent for any other line. */
  components?: OrderLineComponent[];
  /** The selling plan the line is bought on (db/0012_subscriptions.sql): what the recurring part of a subscription checkout is made of. */
  sellingPlan?: LinePlan;
  /**
   * The discounts (by id) whose rules cover this line, whether or not the cart's rounding gave it a share: a 0.01 code for every product covers every
   * line, though one line holds the cent. A trial's coupon reads it (src/subscriptions/checkout.ts). Absent on a checkout saved before it was kept.
   */
  discountsApplying?: string[];
  /** `code` is the code entered, or the title of an automatic or function discount. */
  allocations: { code: string; discountCodeId: string | null; functionId?: string; kind: "percentage" | "fixed_amount" | "buy_x_get_y"; percentOff: string | null; amountMinor: string }[];
};

/** What the link of a paid cart says, on the card it shows instead of a checkout. */
export const PAID_CART_MESSAGE = "This cart has already been paid for.";

export { CheckoutRefused, type RefusalReason } from "./refusal.ts";

export type StartResult =
  /** CHECKOUT_UI=hosted: send the shopper to Stripe's own page. */
  | { kind: "redirect"; url: string }
  /** Archway renders the checkout page; `clientSecret` goes to the page body only (never a URL, never a log). */
  | { kind: "page"; clientSecret: string; sessionId: string; checkout: Created }
  /** The cart's last Stripe session is already paid; its order comes from the webhook. */
  | { kind: "paid"; sessionId: string; /** No Stripe session: the cart totalled zero and the order was placed here (src/checkout/free.ts). */ free?: true; commitMs?: number };

type CaptureMethod = typeof checkouts.$inferSelect["captureMethod"];

export type Created = {
  captureMethod?: CaptureMethod;
  stripeRoute?: Route;
  hostedCardRoute?: Route;
  paypalRoute?: Route;
  landedCostMode?: "ddp" | "dap" | null;
  landedCostMinor?: bigint;
  dutyMinor?: bigint;
  importTaxMinor?: bigint;
  customsFeeMinor?: bigint;
  landedCostExpiresAt?: Date | null;
  landedCostEstimateMinor?: bigint;
  braintreeRoute?: import("../payments/port.ts").Route;
  kind: "created";
  fraudProvider?: "signifyd" | "nofraud";
  /** The immutable Adyen route this checkout was frozen on, when the shop's primary provider is Adyen (start: PrepareOptions.adyenLive). */
  adyenRoute?: Route;
  orgId: string;
  cartId: string;
  checkoutId: string;
  currency: string;
  buyerEmail: string | null;
  tipping?: TipSettings;
  tipMinor?: bigint;
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  totalMinor: bigint;
  discountCodes: string[];
  shipping: boolean;
  /** The rates offered, the selected one first. Empty when nothing ships. */
  offer: ShippingOffer | null;
  /** The countries Stripe's address form allows (prepare). Empty when nothing ships. */
  shipTo: string[];
  taxMode: "none" | "stripe_tax";
  /** The prices hold their tax (frozenTerms): Stripe and the tax providers are told so, and the order stores net and tax (orders.ts). */
  taxesIncluded?: boolean;
  taxRoute?: TaxRoute;
  /**
   * Settings > Checkout "Shipping address phone number", for a checkout that asks for a delivery address. DONT_INCLUDE: no phone field. OPTIONAL:
   * the page's own optional field, kept on the checkout (consent.ts setPagePhone) and taken by the order; the session collects nothing, since Stripe
   * cannot make its collection optional. REQUIRED: a required field, and the session collects it (phone_number_collection).
   */
  shippingPhone: ShippingPhone;
  formSettings?: Pick<CheckoutSettings, "emailMarketingLabel" | "emailMarketingPreselectCountries" | "fullNameRequirement" | "companyField" | "addressLine2Field">;
  /** `subscription` when any line is bought on a selling plan: the Stripe session is then in subscription mode. */
  mode: "payment" | "subscription";
  shopCountry: string;
  giftCards?: { id: string; applicationKey: string; balanceMinor: bigint }[];
  /** What the gift card lines cost, as the engine priced them: paid in money, since a gift card does not pay for a gift card (crates/pricing). */
  giftCardLinesMinor?: bigint;
  giftCardMinor?: bigint;
  taxMinor?: bigint;
  expressAddress?: DeliveryAddress;
  estimatedTotalMinor?: bigint;
  deliveryAddress?: DeliveryAddress | null;
  /** The cart's attributes as the checkout started with them (hidden ones included: readers filter with consent.ts withoutHidden). */
  attributes?: Attribute[];
  agentSource?: AgentSource | null;
  agentProfileUrl?: string | null;
  lines: SnapshotLine[];
  expiresAt: Date;
};
export type PrepareOptions = {
  tip?: unknown;
  express?: { tip?: unknown; tipping?: TipSettings; cartVersion: number; provider: Route["paymentProvider"]; captureMethod: CaptureMethod; rateId?: string };
  modes?: Partial<Record<Route["paymentProvider"], boolean>>;
  hostedCard?: { provider: "nmi" | "authorizenet"; live: boolean };
  braintreeLive?: boolean;
  paypalLive?: boolean;
  braintreeSCA?: boolean;
  /** Start on the shop's Adyen route in this mode (src/checkout/adyen.ts). Undefined: the Stripe checkout, exactly as before. */
  adyenLive?: boolean;
  /**
   * The shipping option a direct (agent) completion was quoted and approved. It is charged as quoted or not at all: one the checkout no longer
   * offers is refused (shipping_option_changed), never swapped for another price. Such a checkout prices the shop's own rates, never live ones.
   */
  selectedShippingOptionId?: string | null;
  /**
   * The rate the shopper picked on a subscription checkout's page, whose shipping is a line priced into the session. A one-time checkout ignores it:
   * its rates go to Stripe's form, where the shopper picks.
   */
  subscriptionShippingRateId?: string | null;
  agentSource?: AgentSource | null;
  agentProfileUrl?: string | null;
};
/** What prepare is given beside the caller's options: live rates quoted before its transaction opened, if any (src/checkout/live-quote.ts). */
type PrepareInputs = PrepareOptions & Pick<CheckoutDeps, "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode"> & { tipping?: TipSettings; preview?: boolean; liveQuote?: LiveQuote | null; canCapture?: (route: Route, currency: string) => boolean };
export type Superseded = { route: CheckoutRoute; kind: "superseded"; orgId: string; checkoutId: string; stripeSessionId: string | null; createdAt: Date };

/** What a checkout keeps of its market: enough to make the order's shop-currency amounts, whatever the rate does afterwards. */
function frozenTerms(marketId: string | null, p: Presentment | null, taxesIncluded: boolean) {
  return {
    marketId: p?.marketId ?? marketId,
    shopCurrency: p?.shopCurrency ?? null,
    exchangeRate: p?.rateText ?? "1",
    rateSource: p?.rateSource ?? null,
    rateFetchedAt: p?.rateFetchedAt ?? null,
    taxesIncluded,
  };
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function canCapturePayment(db: Db, deps: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripe">, route: Route, currency: string) {
  const { orgId, merchantAccountId, paymentProvider } = route;
  const gateway = deps.registry?.(orgId, { db, route, currency }).get(merchantAccountId)
    ?? (paymentProvider === "adyen" ? deps.adyenGateway?.(db, route) : undefined);
  if (!gateway) return paymentProvider === "stripe" && !!deps.stripe?.capturePaymentIntent;
  return gateway.capabilities.supportsManualCapture && gateway.route.live === route.live &&
    gateway.route.orgId === orgId && gateway.route.accountId === route.accountId &&
    gateway.route.paymentProvider === paymentProvider && gateway.route.merchantAccountId === merchantAccountId;
}

export async function previewCart<T>(db: Db, orgId: string, price: (tx: Tx) => Promise<T>): Promise<T> {
  const rollback = new Error("Preview complete");
  let value: T;
  try {
    return await withTx(db, async tx => {
      value = await price(tx);
      throw rollback;
    }, { orgId });
  } catch (error) {
    if (error !== rollback) throw error;
    return value!;
  }
}

type Preview = { kind: "preview"; finish: (db: Db) => Promise<Created> };

export async function previewCheckout(db: Db, deps: CheckoutDeps, orgId: string,
  read: (tx: Tx) => Promise<{ credentials: { token: string; key: string }; cart: { version: number } }>,
  selection: Omit<NonNullable<PrepareOptions["express"]>, "cartVersion">, liveQuote: LiveQuote | null) {
  const preview = await previewCart(db, orgId, async tx => {
    const { credentials, cart } = await read(tx);
    const express = { ...selection, cartVersion: cart.version };
    const result = await prepare(tx, credentials.token, sha256(credentials.key), new Date(), orgId, deps.settlementCurrency,
      { preview: true, express, liveQuote }, undefined, deps.shippingCountries, deps.tax).catch(mapRefusal);
    if (result.kind !== "preview") throw new CheckoutRefused("unavailable", "Review the cart before paying.");
    return result;
  });
  return withOrg(orgId, () => preview.finish(db));
}

export async function prepareCheckout(
  db: Db,
  deps: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode" | "stripe" | "tax" | "paymentsShop" | "settlementCurrency" | "shippingCountries" | "liveRates">,
  token: string,
  key: string,
  opts: PrepareOptions = {},
  now = () => new Date(),
): Promise<{ kind: "created"; checkout: Created } | { kind: "paid"; orgId: string; sessionId: string }> {
  // Discount function runs are logged after the pricing transaction, whether it committed or not.
  const pendingRuns: PendingFunctionRun[] = [];
  const keyHash = sha256(key);
  // Asked with no transaction open: no connection or lock waits on a carrier.
  const orgId = opts.agentSource || opts.selectedShippingOptionId ? undefined : deps.paymentsShop ?? orgInScope();
  const { liveQuote, tipping } = await checkoutQuoteInputs(db, orgId, deps.liveRates, token, keyHash, now());
  const inputs: PrepareInputs = { ...opts, liveQuote, tipping, canCapture: (route, currency) => canCapturePayment(db, deps, route, currency), stripeAccount: deps.stripeAccount, stripeLiveAllowed: deps.stripeLiveAllowed, stripeLivemode: deps.stripeLivemode };
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const step = await withTx(db, (tx) => prepare(tx, token, keyHash, now(), deps.paymentsShop, deps.settlementCurrency, inputs, pendingRuns, deps.shippingCountries, deps.tax)).catch(mapRefusal);
      if (step.kind === "preview") throw new Error("Unexpected checkout preview");
      if (step.kind === "gift_card_removed") throw new CheckoutRefused("unavailable", giftCardRemovedMessage);
      if (step.kind === "superseded") {
        if (inputs.express) inputs.express = { ...inputs.express, cartVersion: inputs.express.cartVersion + 1 };
        // An Adyen session cannot be ended remotely. A checkout still starting, or one whose authorisation is recorded (release.ts), keeps its hold.
        if (step.route.paymentProvider && step.route.paymentProvider !== "stripe") {
          if ((!step.stripeSessionId && now().getTime() - step.createdAt.getTime() < IN_FLIGHT_SECONDS * 1000) ||
              !await withTx(db, (tx) => releaseCheckout(tx, step.orgId, step.checkoutId, step))) {
            throw new CheckoutRefused("in_progress", "Your payment is being checked. Please wait.");
          }
          continue;
        }
        if (!deps.stripe && step.stripeSessionId) throw new CheckoutRefused("payment_provider", "The payment provider could not be reached. Please try again in a moment.");
        const paid = await endOpenCheckout(db, { stripe: deps.stripe }, step, now());
        if (paid) return { kind: "paid", orgId: step.orgId, sessionId: paid };
        continue;
      }
      return { kind: "created", checkout: step };
    }
    throw new CheckoutRefused("in_progress", "This cart is being checked out by another request.");
  } finally {
    await recordFunctionRuns(db, pendingRuns);
  }
}

/** `subscriptionShippingRateId`: PrepareOptions; prepare also ignores one the checkout does not offer. */
export async function startCheckout(db: Db, deps: CheckoutDeps & { stripe: NonNullable<CheckoutDeps["stripe"]> }, token: string, key: string, now = () => new Date(), opts: { subscriptionShippingRateId?: string | null } = {}): Promise<StartResult> {
  const prepared = await prepareCheckout(db, deps, token, key, { subscriptionShippingRateId: opts.subscriptionShippingRateId }, now);
  if (prepared.kind === "paid") return { kind: "paid", sessionId: prepared.sessionId };
  if (prepared.checkout.totalMinor === 0n && prepared.checkout.mode === "payment") return placeFreeOrder(db, prepared.checkout);
  return finishStripe(db, deps, prepared.checkout);
}

/**
 * Ends an earlier open checkout of the cart. Returns the session id when that session turns out to be paid.
 * When Stripe cannot be asked, the checkout keeps its hold and the shopper gets the same refusal as when Stripe fails to start a session.
 */
export async function endOpenCheckout(db: Db, { stripe }: { stripe?: CheckoutDeps["stripe"] }, open: Superseded, now: Date): Promise<string | null> {
  await assertStripeRoute(db, open.orgId, open.route).catch(() => {
    throw new CheckoutRefused("payment_provider", "The payment provider could not be reached. Please try again in a moment.");
  });
  if (!open.stripeSessionId) {
    if (now.getTime() - open.createdAt.getTime() < IN_FLIGHT_SECONDS * 1000) {
      throw new CheckoutRefused("in_progress", "This cart is being checked out by another request.");
    }
  } else {
    if (!stripe) throw new CheckoutRefused("payment_provider", "The payment provider could not be reached. Please try again in a moment.");
    try {
      try {
        const ending = { timeoutMs: CLOSE_BUDGET_MS, retries: 0 as const };
        await stripe.expireSession(open.stripeSessionId, ending);
      } catch (error) {
        // Expire refuses a session that is not open. Ask Stripe which state it is in before giving the stock back.
        const session = await stripe.retrieveSession(open.stripeSessionId, { timeoutMs: CLOSE_BUDGET_MS, retries: 0 }).catch(() => { throw error; });
        if (session.id !== open.stripeSessionId) throw error;
        if (session.status === "complete") return session.id;
        if (session.status !== "expired") throw error;
      }
    } catch (error) {
      logger.error("checkout.stripe_session_end_failed", error, { orgId: open.orgId, checkoutId: open.checkoutId, sessionId: open.stripeSessionId });
      throw new CheckoutRefused("payment_provider", "The payment provider could not be reached. Please try again in a moment.");
    }
  }
  // Release only while the checkout is as it was read. Another request may have stored its session since, and then that session
  // is live and must be expired first: the caller reads again and does exactly that.
  if (await withTx(db, (tx) => releaseCheckout(tx, open.orgId, open.checkoutId, open)) && stripe) await dropCoupon(stripe, open.checkoutId, CLOSE_BUDGET_MS);
  return null;
}

const mapRefusal = (error: unknown): never => {
  // A row this checkout needs is held by another request (an erasure of the buyer) and the wait ran out, or the two deadlocked: nothing was held or sent to Stripe. The shopper tries again.
  if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
  const pg = pgError(error);
  if (pg?.code === CHECK_VIOLATION && pg.table === "cm__inventory_levels") throw new CheckoutRefused("out_of_stock", "An item in your cart is out of stock.");
  if (pg?.code === CHECK_VIOLATION && (pg.table === "cm__discount_codes" || pg.table === "cm__discount_redeem_codes")) throw new CheckoutRefused("discount_unavailable", "A discount code in your cart has reached its usage limit.");
  throw error;
};

/** A cart is signed in when its customer still exists (not redacted) and the sign-in session behind it is not logged out or expired: the same test pricing makes (pricing/load.ts). */
async function signedIn(tx: Tx, orgId: string, cart: { verifiedCustomerId: string | null; verifiedSessionId: string | null }, now: Date): Promise<boolean> {
  if (!cart.verifiedCustomerId || !cart.verifiedSessionId) return false;
  const [token] = await tx.select({ id: customerTokens.id }).from(customerTokens)
    .innerJoin(customers, and(eq(customers.orgId, customerTokens.orgId), eq(customers.id, customerTokens.customerId), isNull(customers.redactedAt)))
    .where(and(eq(customerTokens.orgId, orgId), eq(customerTokens.sessionId, cart.verifiedSessionId), eq(customerTokens.customerId, cart.verifiedCustomerId), isNull(customerTokens.revokedAt), gt(customerTokens.refreshExpiresAt, now))).limit(1);
  return Boolean(token);
}

const checkoutInsert = insertShape(checkouts, [
  "captureMethod",
  "paymentProvider", "providerAccountId", "merchantAccountId", "taxProvider", "taxAccountId", "giftDeliveryAddress", "checkoutHandle",
  "fraudProvider", "fraudAccountId",
  "orgId", "id", "cartId", "cartVersion", "status", "currency", "subtotalMinor", "discountMinor", "shippingMinor", "taxMinor", "totalMinor", "tipMinor",
  "discountCodes", "note", "attributes", "lines", "expiresAt", "shippingOptions", "taxExemptCustomerId", "taxMode", "mode",
  "agentSource", "agentProfileUrl", "createdAt", "marketId", "shopCurrency", "exchangeRate", "rateSource", "rateFetchedAt", "taxesIncluded",
]);
const insertCheckout = prepared<[unknown, ...unknown[]], never>("start_checkout", checkoutInsert.statement);
const checkoutCandidates = prepared<[token: string, hash: string], { orgId: string; verifiedCustomerId: string | null }>(
  "checkout_candidates", sql`
    select org_id as "orgId", verified_customer_id as "verifiedCustomerId"
    from base.cm__carts where token = $1 and key_sha256 = $2 limit 2`);

export function checkoutTaxProvider(provider: TaxRoute["taxProvider"], mode: Created["taxMode"], tax: CheckoutDeps["tax"]) {
  return provider ?? (mode === "stripe_tax" ? tax?.id ?? "stripe_tax" : "none");
}

// Only after acquiring the cart lock: a concurrent market or account change made
// while we waited must be reflected in the checkout. The same statement reads Settings > Checkout (what the page asks for) and the cart's newest
// live agent session (whose link the buyer follows; an expired or canceled one gives the browser neither its rate nor its provenance): reads
// that need nothing the cart's lines decide, so they cost no round trip of their own.
const AGENT_FIELDS = { protocol: agentCheckouts.protocol, agentProfileUrl: agentCheckouts.agentProfileUrl, selectedShippingOptionId: agentCheckouts.selectedShippingOptionId };
export const checkoutPolicy = prepared<[orgId: string, cartId: string | null, now: Date], {
  country: string; captureMethod: CaptureMethod; taxMode: Created["taxMode"];
  routes: CheckoutCandidate[];
  rules: CheckoutRule[];
  landedCostAccountId: string | null;
  hasAccounts: boolean; primaryProvider: string | null; taxProvider: TaxRoute["taxProvider"]; taxAccountId: string | null;
  fraudRoute: { provider: "signifyd" | "nofraud"; accountId: string } | null;
  currency: string; accounts: AccountSettings["customerAccounts"] | null; markets: PackedMarkets; rates: PackedRates; settings: (string | null)[] | null; agent: (string | null)[] | null;
}>("checkout_policy", sql`
  select trim(s.country) as country, s.capture_method as "captureMethod", trim(s.currency) as currency, a.accounts, ${packedMarkets} as markets, ${packedRates(sql`s.currency`)} as rates,
    s.landed_cost_account_id as "landedCostAccountId", s.default_payment_provider as "primaryProvider", s.tax_mode as "taxMode", s.tax_provider as "taxProvider", s.tax_account_id as "taxAccountId",
    (select json_build_object('provider', f.fraud_provider, 'accountId', f.id) from base.cm__fraud_accounts f
      where f.org_id = $1 and f.fraud_provider = s.fraud_provider and f.id = s.fraud_account_id and f.active and f.retired_at is null) as "fraudRoute",
    exists (select 1 from base.cm__payment_accounts where org_id = $1) as "hasAccounts",
    coalesce((select json_agg(json_build_object(
      'stripeAccount', case when p.auth_mode = 'connect_standard' then p.merchant_ref end,
      'retired', p.retired_at is not null, 'accepting', p.accepting and (p.auth_mode <> 'oauth_partner' or p.charges_enabled is true), 'active', m.active,
      'provider', p.payment_provider, 'accountId', p.id, 'merchantAccountId', m.id, 'live', p.live,
      'currency', m.currency, 'region', m.region, 'isDefault', m.is_default,
      'primary', s.default_payment_account_id, 'primaryProvider', s.default_payment_provider,
      'wallet', s.wallet_payment_account_id, 'walletProvider', s.wallet_payment_provider,
      'connected', m.external_ref = p.merchant_ref and p.merchant_ref not like 'pending:%'
        and (case when p.auth_mode = 'connect_standard' then p.charges_enabled is true and s.stripe_account_id = p.merchant_ref
          else s.stripe_account_id is null or s.stripe_account_id = p.merchant_ref end)))
      from base.cm__payment_accounts p join base.cm__payment_merchant_accounts m
        on m.org_id = p.org_id and m.provider_account_id = p.id
      where p.org_id = $1), '[]') as routes,
    coalesce((select json_agg(json_build_object(
      'id', r.id, 'priority', r.priority, 'currency', r.currency, 'country', r.shipping_country,
      'min', r.min_total_minor::text, 'max', r.max_total_minor::text,
      'primary', r.merchant_account_id, 'refuse', r.on_inactive_target = 'refuse',
      'fallbacks', array(select f.merchant_account_id from base.cm__payment_routing_fallbacks f
        where f.org_id = r.org_id and f.rule_id = r.id order by f.position)))
      from base.cm__payment_routing_rules r
      where r.org_id = $1 and r.retired_at is null and (r.channel is null or r.channel = 'checkout')
        and r.billing_country is null and r.payment_method_family is null and r.risk_tag is null
        and (r.product_tag is null or exists (select from base.cm__cart_lines l
          join base.cm__variants v on v.org_id = l.org_id and v.id = l.variant_id
          join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
          where l.org_id = r.org_id and l.cart_id = $2 and r.product_tag = any(p.tags)))), '[]') as rules,
    (select ${packRow(checkoutColumns)} from base.cm__checkout_settings where org_id = $1) as settings,
    (select ${packRow(AGENT_FIELDS)} from base.cm__agent_checkouts
      where org_id = $1 and cart_id = $2 and status = 'active' and expires_at > $3
      order by created_at desc, id desc limit 1) as agent
  from base.cm__shops s left join base.cm__customer_account_settings a on a.org_id = s.org_id
  where s.org_id = $1`);

const lockOpenCheckout = prepared<[orgId: string, cartId: string], CheckoutRoute & { id: string; stripeSessionId: string | null; createdAt: string }>(
  "checkout_open", sql`
    select id, payment_provider as "paymentProvider", provider_account_id as "providerAccountId", merchant_account_id as "merchantAccountId",
      ${checkoutSession.stripeSessionId} as "stripeSessionId",
      created_at as "createdAt"
    from base.cm__checkouts where org_id = $1 and cart_id = $2 and status = 'open' for update`);

async function prepare(tx: Tx, token: string, keyHash: string, now: Date, paymentsShop?: string, settlement?: string, opts: PrepareInputs = {}, pendingRuns?: PendingFunctionRun[], shippingCountries?: string[], tax?: CheckoutDeps["tax"]): Promise<Created | Preview | Superseded | { kind: "gift_card_removed" }> {
  const candidates = await checkoutCandidates(tx, token, keyHash);
  const found = candidates.length === 1 ? candidates[0] : candidates.find(cart => cart.orgId === paymentsShop);
  if (!found) throw new CheckoutRefused("not_found", "This checkout link is not valid.");
  const { orgId } = found;
  // The adapter and the cart must refer to the same shop before taking any stock or payment.
  if (!servesShop(paymentsShop, orgId)) throw new CheckoutRefused("payments_unavailable", "Payments are not available for this shop yet.");
  // The customer the checkout may name (the signed-in buyer, for a tax exemption: a foreign key) comes before the cart's row (the lock order, src/customer/holders.ts): an erasure of them holds their row and then
  // wants this cart. A cart that was bound to another customer since the read is sent again, not taken out of order.
  if (!opts.preview) await lockHolders(tx, orgId, { ids: [found.verifiedCustomerId] });
  const cart = await loadCart(tx, orgId, token, keyHash, !opts.preview);
  if (!cart) throw new CheckoutRefused("not_found", "This checkout link is not valid.");
  if (cart.verifiedCustomerId !== found.verifiedCustomerId) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
  if (cart.status === "completed") throw new CheckoutRefused("cart_completed", PAID_CART_MESSAGE);
  // The cart prices in the market that serves its country now. One that was made in a market since disabled is moved to the market that serves
  // it today, and saved, before anything below reads its currency.
  const [policy] = await checkoutPolicy(tx, orgId, cart.id, now);
  // The shop's markets and each rate, read once for this checkout: the cart's market, its prices and Stripe's countries all come from them.
  const markets = unpackMarkets(policy.markets);
  const rates = rateMemo(policy.currency, policy.rates);
  if (await applyCartMarket(tx, orgId, cart, policy.currency, markets, rates)) await tx.update(carts).set({ currency: cart.currency, marketId: cart.marketId, updatedAt: now }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
  // Settings > Customer accounts, "required": only a signed-in customer checks out. The cart says so (verifiedCustomerId) once the customer's access token was given.
  if ((policy.accounts ?? accountDefaults.customerAccounts) === "REQUIRED" && !(await signedIn(tx, orgId, cart, now))) {
    throw new CheckoutRefused("login_required", "Sign in to your account to check out.");
  }
  // Refuse before any write: nothing is held, counted or sent to Stripe for a currency this checkout cannot price exactly.
  if (!supportsCheckoutCurrency(cart.currency)) throw new CheckoutRefused("unavailable", `Checkout does not support ${cart.currency} yet.`);

  if (opts.express && cart.version !== opts.express.cartVersion) throw new CheckoutRefused("in_progress", "The cart changed.");
  const [open] = await lockOpenCheckout(tx, orgId, cart.id);
  if (open && opts.preview && !await releaseCheckout(tx, orgId, open.id, open))
    throw new CheckoutRefused("in_progress", "Payment is being checked.");
  if (open && !opts.preview) return { kind: "superseded", route: open, orgId, checkoutId: open.id, stripeSessionId: open.stripeSessionId, createdAt: new Date(open.createdAt) };

  const { lines, variants: variantRows } = await loadCheckoutItems(tx, orgId, cart.id);
  if (!lines.length) throw new CheckoutRefused("empty_cart", "Your cart is empty.");
  const byId = new Map(variantRows.map((v) => [v.id, v]));
  // The stored row of every discount the engine is given (the cart's codes and the shop's automatic ones), as read for pricing it.
  const discountRows = new Map<string, DiscountRow>();
  const discounts = await loadDiscounts(tx, orgId, cart.discountCodes, discountRows);
  const inputs = await loadPricingInputs(tx, orgId, cart, now, variantRows.map((v) => v.id), now, { markets, rates, discountRows });
  if (inputs.revokedGiftCardKeys.size) {
    await tx.update(carts).set({ giftCardKeys: cart.giftCardKeys.filter(key => !inputs.revokedGiftCardKeys.has(key)),
      version: cart.version + 1, updatedAt: now }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
    return { kind: "gift_card_removed" };
  }
  // The shop's prices are in the shop currency; the cart's currency is its market's. The market's rate and fixed prices are read here, at the
  // moment the checkout starts, and copied into the checkout below: what the shopper pays and what the order records come from this one read.
  if (variantRows.some((v) => lines.some((l) => l.variantId === v.id) && (v.status !== "active" || v.currency !== inputs.shopCurrency))) {
    throw new CheckoutRefused("unavailable", "An item in your cart is no longer available.");
  }
  // The cart's currency must be the one its market prices in. A cart whose market has gone or lost its rate cannot be priced exactly.
  if (cart.currency !== (inputs.presentment?.currency ?? inputs.shopCurrency)) throw new CheckoutRefused("unavailable", "Prices for your country have changed. Open your cart again to continue.");
  const plans = await loadPlans(tx, orgId, planIdsOf(lines));
  // A plan must still be offered on the line's variant, and one Stripe subscription has one billing interval.
  const offered = await offeredOn(tx, orgId, [...plans.values()].map((p) => p.group.id), lines.map((l) => l.variantId));
  if (lines.some((l) => l.sellingPlanId && !offered.has(`${plans.get(l.sellingPlanId)?.group.id}:${l.variantId}`))) {
    throw new CheckoutRefused("unavailable", "An item in your cart is no longer offered with its subscription plan.");
  }
  const intervals = new Set([...plans.values()].map(({ plan }) => `${plan.billingInterval}/${plan.billingIntervalCount}/${plan.trialDays}`));
  if (intervals.size > 1) throw new CheckoutRefused("unavailable", "Subscriptions that bill on different schedules have to be bought separately.");
  // A subscription in a market is sold, billed and renewed in the market's currency: its lines are priced here as the cart and the Storefront API's
  // sellingPlanAllocations price them (cart.ts priceSnapshot, markets/apply.ts presentPlan), the session and the contract take those amounts, and each
  // renewal's order records its shop-currency amounts at the rate of its invoice's date (subscriptions/webhooks.ts renewalTerms).
  let baseSnapshot = priceSnapshot(cart, lines, byId, discounts, inputs, now, plans);
  // Live carrier rates (shipping.rateProvider), quoted before this transaction (src/checkout/live-quote.ts): they replace the shop's zones only for
  // the cart they were quoted for, and only where the shop's own shipping (every profile in the cart) ships it. A cart changed since, or one its
  // profiles do not ship to the address, keeps the shop's own rates; pickup and local delivery stay offered beside the carrier's.
  if (opts.liveQuote) {
    const reason = opts.liveQuote.fingerprint !== cartFingerprint(cart, lines) ? "cart_changed" : !ownShippingCovers(baseSnapshot.pricing.engine.shipping) ? "not_covered" : null;
    if (reason) logger.info("shipping.live_rates_unused", { orgId, reason });
    else {
      inputs.shipping = { zones: [opts.liveQuote.zone], pickup: inputs.shipping.pickup, fallbackFlatMinor: inputs.shipping.fallbackFlatMinor };
      baseSnapshot = priceSnapshot(cart, lines, byId, discounts, inputs, now, plans);
    }
  }
  const { entries } = baseSnapshot;
  let pricing = baseSnapshot.pricing;
  if (inputs.functions.length > 0) {
    const appliedFunctions = await applySnapshotDiscountFunctions(orgId, baseSnapshot);
    pendingRuns?.push(...appliedFunctions.runs);
    pricing = appliedFunctions.pricing;
  }
  // A subscription is paid by its invoices, and a gift card pays one payment: the two do not mix (Shopify refuses gift cards for subscriptions too).
  // Refuse before anything is held, counted or sent to Stripe.
  if (pricing.giftCardMinor > 0n && plans.size) throw new CheckoutRefused("unavailable", "Gift cards cannot pay for a subscription. Remove the gift card from your cart to continue.");
  // Every discount that took something off: a code or an automatic one. Only codes are counted against a usage limit.
  // Each one's stored row is the one read to price it (a function's discount has none), in the order of the shop's rows (org_id, id).
  const applied = pricing.applications.filter((a) => a.applicable && a.id);
  const appliedIds = new Set(applied.map((a) => a.id!));
  const appliedRows = [...discountRows.values()].filter((r) => appliedIds.has(r.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rowById = new Map(appliedRows.map((r) => [r.id, r]));
  // A code's row carries the stored code of the definition the engine matched (same discount, same lower case): the discount's first code or one
  // added in bulk (db/0738). The use is counted on it and the order records it, never the text the shopper typed.
  const matched = discounts.flatMap((d) => ("definition" in d ? [d.definition] : []));
  const storedCode = (a: (typeof applied)[number]) => matched.find((d) => d.id === a.id && d.code?.toLowerCase() === a.code!.toLowerCase())!.code!;
  const rowOfKey = new Map(applied.map((a) => [a.key, a.method === "code" ? { ...rowById.get(a.id!)!, code: storedCode(a) } : rowById.get(a.id!)!]));
  const appByKey = new Map(pricing.applications.map((a) => [a.key, a]));
  const codeRows = applied.flatMap((a) => (a.method === "code" ? [{ ...rowOfKey.get(a.key)!, code: storedCode(a) }] : []));

  // The shop's own tax mode, not the cart's effective one: a tax-exempt buyer's subscription is refused the same way.
  const incompatibleTax = inputs.taxInclusive && plans.size > 0 && shopTaxMode(inputs) === "stripe_tax";

  // An ordinary cart needs no component read. For a bundle, load the parts once for both the stock hold and the order.
  const bundled = entries.some((e) => e.variant.hasComponents)
    ? await bundleParts(tx, orgId, entries.map((e) => e.variant.id))
    : new Map<string, OrderLineComponent[]>();
  const snapshot: SnapshotLine[] = entries.map(({ line, variant, plan }) => {
    const cost = pricing.lines.find((l) => l.id === line.id)!;
    return {
      lineId: line.id,
      variantId: variant.id,
      productId: variant.productId,
      productTitle: variant.product.title,
      variantTitle: variant.title,
      sku: variant.sku,
      quantity: line.quantity,
      // What the shopper pays per unit before discounts: the scheduled sale price while one is open.
      unitMinor: cost.unitMinor.toString(),
      discountMinor: (cost.subtotalMinor - cost.totalMinor).toString(),
      requiresShipping: variant.requiresShipping,
      attributes: line.attributes,
      ...(bundled.has(variant.id) ? { components: bundled.get(variant.id) } : {}),
      ...(plan ? { sellingPlan: subscriptionPlanOf(plan) } : {}),
      discountsApplying: appliedRows.filter((r) => r.kind !== "buy_x_get_y" && (r.appliesTo === "all" || (r.appliesTo === "products" && r.productIds.includes(variant.productId))
        || (r.appliesTo === "collections" && r.collectionIds.some((c) => variant.collectionIds.includes(c))))).map((r) => r.id),
      allocations: [...cost.allocations].map(([key, amount]) => {
        const row = rowOfKey.get(key);
        if (row) {
          return { code: row.code ?? row.title ?? "Discount", discountCodeId: row.id, kind: row.kind as "percentage" | "fixed_amount" | "buy_x_get_y", percentOff: row.percentOff, amountMinor: amount.toString() };
        }
        const app = appByKey.get(key);
        if (!app) throw new Error(`Missing discount application for allocation key ${key}`);
        return {
          code: app.title || "Discount",
          discountCodeId: null,
          ...(app.functionId ? { functionId: app.functionId } : {}),
          kind: app.kind === "percentage" ? "percentage" : "fixed_amount",
          percentOff: app.value?.kind === "percentage" ? (app.value.basisPoints / 100).toFixed(2) : null,
          amountMinor: amount.toString(),
        };
      }),
    };
  });

  // The cart's newest live agent session (checkoutPolicy), unless the caller is that agent.
  const agentRow = !opts.agentSource && policy.agent ? unpackRow(AGENT_FIELDS, policy.agent) : undefined;
  const agentSource = opts.agentSource ?? agentRow?.protocol ?? null;
  const agentProfileUrl = opts.agentProfileUrl ?? agentRow?.agentProfileUrl ?? null;
  const chosenShippingId = opts.express?.rateId ?? (plans.size ? opts.subscriptionShippingRateId : null) ?? opts.selectedShippingOptionId ?? agentRow?.selectedShippingOptionId ?? null;

  const ship = pricing.engine.shipping;
  const shipping = ship.required;
  let offer: ShippingOffer | null = null;
  let shipTo: string[] = [];
  let shippingMinor = 0n;
  if (opts.express && ((shipping && (!ship.covered || !ship.options.length)) ||
      (opts.express.rateId && !ship.options.some(o => o.id === opts.express?.rateId)))) {
    throw new CheckoutRefused("shipping_option_changed", "Shipping is unavailable.");
  }
  if (shipping) {
    if (!ship.covered) throw new CheckoutRefused("unavailable", `We do not ship to ${inputs.destination.country}.`);
    // A direct completion charges the option it was quoted, or nothing: never another option's price in its place.
    if (opts.selectedShippingOptionId && !ship.options.some((o) => o.id === opts.selectedShippingOptionId)) {
      throw new CheckoutRefused("shipping_option_changed", "The shipping option you chose is no longer offered. Choose a shipping option again to continue.");
    }
    // Stripe shows at most five options and selects the first; honor the agent's selected option when valid.
    const preferredId = chosenShippingId && ship.options.some((o) => o.id === chosenShippingId) ? chosenShippingId : ship.selectedId;
    const options = [...ship.options].sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId)).slice(0, 5);
    const zone = (pricing.resolvedShipping ?? inputs.shipping)?.zones?.find((z) => z.rates.some((r) => options.some((o) => o.id === r.id)));
    // Stripe's form offers only countries that buy in the market this checkout priced in: an address in another market's country was not priced
    // for, and the order would be held (orders.ts). The list is the zone's countries; for the rest of the world and a shop with no zones, the
    // configured list, else the shop's own country. A shop's country in another market gives way to the checkout's market's own countries, so the
    // sale still goes through and ships where its market is. Nothing left: refused here, before any payment.
    const zoneCountries = zone && !zone.countries.includes("*") ? zone.countries : null;
    const listed = zoneCountries ?? (shippingCountries?.length ? shippingCountries : null);
    const marketId = frozenTerms(cart.marketId, inputs.presentment, inputs.taxInclusive).marketId;
    shipTo = await countriesInMarket(tx, orgId, marketId, listed ?? [inputs.shopCountry], markets);
    if (!listed && !shipTo.length && marketId) shipTo = await countriesOfMarket(tx, orgId, marketId, markets);
    if (opts.express && !shipTo.includes(inputs.destination.country)) throw new CheckoutRefused("shipping_option_changed", "Shipping is unavailable.");
    if (!shipTo.length) throw new CheckoutRefused("unavailable", `We do not ship to ${inputs.destination.country}.`);
    offer = {
      destination: { country: inputs.destination.country, region: inputs.destination.region ?? null },
      countries: zoneCountries ? shipTo : [],
      regions: zone?.regions ?? [],
      options: options.map((o) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.discountedMinor.toString(), listMinor: o.amountMinor.toString() })),
      discounts: applied.filter((a) => a.shippingAmountMinor > 0n)
        .map((a) => ({ discountCodeId: a.id!, code: a.code ?? a.title, title: a.title, amountMinor: a.shippingAmountMinor.toString() })),
    };
    shippingMinor = options[0]?.discountedMinor ?? 0n;
  }
  const tipping = plans.size ? undefined : opts.preview ? opts.express?.tipping : opts.tipping;
  const tipMinor = calculateTip(tipping, subtractMinor(pricing.subtotalMinor, pricing.discountMinor), opts.express ? opts.express.tip : opts.tip);
  const baseTotal = pricing.subtotalMinor - pricing.discountMinor + shippingMinor;
  const sessionExpiresAt = new Date(now.getTime() + SESSION_MINUTES * 60_000);
  const expiresAt = new Date(sessionExpiresAt.getTime() + HOLD_MARGIN_MINUTES * 60_000);

  const candidate = shipping && policy.landedCostAccountId;
  const checkoutId = randomUUIDv7();
  const sessionHandle = randomBytes(32).toString("hex");
  const giftBalance = sumMinor(inputs.giftCards.map(card => card.balanceMinor));
  let captureMethod = policy.hasAccounts && !plans.size && !opts.agentSource && baseTotal > giftBalance
    ? policy.captureMethod : "automatic";
  if (candidate && captureMethod !== "automatic") {
    const routes = policy.routes.filter(r => r.active && r.accepting && !r.retired);
    if (!routes.length || !routes.every(r => opts.canCapture?.({ orgId, accountId: r.accountId,
      merchantAccountId: r.merchantAccountId, live: r.live, paymentProvider: r.provider }, cart.currency))) captureMethod = "automatic";
  }
  const initial = {
    captureMethod,
    fraudProvider: policy.fraudRoute?.provider ?? null, fraudAccountId: policy.fraudRoute?.accountId ?? null,
    orgId, id: checkoutId, cartId: cart.id, cartVersion: cart.version, status: "open" as const, currency: cart.currency, checkoutHandle: sessionHandle,
    subtotalMinor: pricing.subtotalMinor, discountMinor: pricing.discountMinor, shippingMinor, taxMinor: 0n, tipMinor: 0n, totalMinor: baseTotal,
    discountCodes: codeRows.map((r) => r.code), note: cart.note, attributes: cart.attributes, lines: snapshot, expiresAt,
    shippingOptions: offer, taxExemptCustomerId: inputs.taxExemptCustomerId, taxMode: "none" as const, mode: plans.size ? "subscription" as const : "payment" as const,
    agentSource, agentProfileUrl, createdAt: now, ...frozenTerms(cart.marketId, inputs.presentment, inputs.taxInclusive),
  };
  async function reserve() {
    for (const code of codeRows.map((r) => r.code).sort()) {
      if (!(await countCodeUse(tx, orgId, code, 1))) throw new CheckoutRefused("discount_unavailable", "A discount code in your cart has reached its usage limit.");
    }
    await tx.update(carts).set({ status: "checking_out", version: sql`${carts.version} + 1` })
      .where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
    await reserveStock(tx, orgId, checkoutId, expiresAt, snapshot, byId);
  }
  async function price(db: Db, landed: Awaited<ReturnType<typeof prepareLandedCost>>) {
    const ddp = landed.landedCostMode === "ddp";
    if (ddp && plans.size) throw new CheckoutRefused("landed_cost_unavailable", "Duties cannot be calculated for recurring shipments.");
    if (!ddp && incompatibleTax) throw new CheckoutRefused("unavailable", "Subscriptions with tax-inclusive prices are not available with Stripe Tax yet.");
    const taxProvider = ddp ? "none" : checkoutTaxProvider(policy.taxProvider, inputs.taxMode, tax);
    const taxMode = inputs.taxExemptCustomerId || taxProvider === "none" ? "none" : taxProvider === "stripe_tax" ? "stripe_tax" : inputs.taxMode;
    // An agent is shown tax added on top (agent.ts) and its direct completion quotes it so (core.ts): neither holds tax inside the prices yet.
    if (inputs.taxInclusive && opts.agentSource && taxProvider !== "none" && !inputs.taxExemptCustomerId) throw new CheckoutRefused("unavailable", "Agent checkouts with tax-inclusive prices are not available with calculated tax yet.");
    const totalMinor = sumMinor([landed.landedCostMode === "ddp" ? landed.totalMinor : baseTotal, tipMinor]);
    let taxRoute: TaxRoute | undefined;
    if (taxProvider !== "none" && !inputs.taxExemptCustomerId) {
      if (taxProvider !== (tax?.id ?? "stripe_tax") || (taxProvider !== "stripe_tax" && !opts.agentSource && (opts.preview || !inputs.giftCards.length || plans.size))) {
        throw new CheckoutRefused("unavailable", "Tax calculation is unavailable for this checkout.");
      }
      taxRoute = await activeTaxRoute(db, orgId, taxProvider, policy.taxAccountId).catch(() => {
        throw new CheckoutRefused("unavailable", "Tax account is unavailable.");
      });
    }
    const { shippingPhone, emailMarketingLabel, emailMarketingPreselectCountries, fullNameRequirement, companyField, addressLine2Field } = policy.settings ? unpackRow(checkoutColumns, policy.settings) : checkoutDefaults;
    const priced: Created = {
      captureMethod, ...landed, ...(tipping?.tippingEnabled && { tipping, tipMinor }), ...(policy.fraudRoute && { fraudProvider: policy.fraudRoute.provider }), kind: "created", taxRoute, orgId, cartId: cart.id, checkoutId, currency: cart.currency, buyerEmail: cart.buyerEmail,
      shippingPhone, formSettings: { emailMarketingLabel, emailMarketingPreselectCountries, fullNameRequirement, companyField, addressLine2Field },
      subtotalMinor: pricing.subtotalMinor, discountMinor: pricing.discountMinor, shippingMinor, totalMinor, discountCodes: codeRows.map((r) => r.code),
      shipping, offer, shipTo, giftCards: inputs.giftCards, attributes: cart.attributes,
      giftCardLinesMinor: sumMinor(entries.flatMap(({ line, variant }) => (variant.isGiftCard ? [pricing.lines.find((l) => l.id === line.id)!.totalMinor] : []))),
      deliveryAddress: cart.deliveryAddress?.address1 && cart.deliveryAddress.city ? cart.deliveryAddress : null, taxMode, taxesIncluded: inputs.taxInclusive, mode: plans.size ? "subscription" : "payment", shopCountry: inputs.shopCountry, agentSource, agentProfileUrl, lines: landed.landedCostMode === "ddp" ? landed.lines : snapshot, expiresAt: sessionExpiresAt,
    };
    return { priced, taxProvider, taxMode, totalMinor, taxRoute, ddp };
  }
  if (opts.preview) {
    const quote = candidate ? await previewLandedCost(tx, { ...initial, giftDeliveryAddress: cart.deliveryAddress, landedCostMode: null },
      candidate, inputs.shopCountry, await previewLocations(tx, orgId, stockDemand(snapshot, byId))) : null;
    return { kind: "preview", finish: async db => {
      const { priced } = await price(db, quote ? await quote(db) : { landedCostMode: null });
      return { ...priced, deliveryAddress: cart.deliveryAddress };
    } };
  }
  if (candidate) {
    await insertCheckout(tx, ...checkoutInsert.bind(initial));
    await reserve();
  }
  const landed = candidate ? await prepareLandedCost(tx, orgId, checkoutId, candidate, inputs.shopCountry, cart.deliveryAddress) : { landedCostMode: null };
  const { priced, taxProvider, taxMode, totalMinor, taxRoute, ddp } = await price(tx, landed);
  const primary = opts.hostedCard?.provider ?? (opts.paypalLive !== undefined ? "paypal" : opts.braintreeLive !== undefined ? "braintree" : opts.adyenLive !== undefined ? "adyen" : "stripe");
  const live = opts.hostedCard?.live ?? opts.paypalLive ?? opts.braintreeLive ?? opts.adyenLive ?? (policy.hasAccounts || plans.size ? opts.stripeLivemode ?? paymentsFor(orgId).livemode : false);
  const fixedPrice = !plans.size && !inputs.giftCards.length && taxProvider === "none" && !opts.agentSource;
  const embeddedMarket = ["US", "CA"].includes(inputs.shopCountry) && ["US", "CA"].includes(inputs.destination.country);
  const hasAddress = !shipping || Boolean(cart.deliveryAddress?.address1 && cart.deliveryAddress.city && cart.deliveryAddress.countryCode);
  const modes = { ...opts.modes, [primary]: live };
  if (!fixedPrice || !hasAddress || !embeddedMarket) {
    if (!fixedPrice || !hasAddress || !opts.braintreeSCA) delete modes.braintree;
    delete modes.nmi;
    delete modes.authorizenet;
  }
  if (!fixedPrice || !hasAddress) delete modes.paypal;
  if (!fixedPrice || !hasAddress || !cart.buyerEmail) delete modes.adyen;
  const smart = totalMinor > 0n && policy.rules.length && !opts.agentSource
    ? checkoutRoute(orgId, policy.routes, policy.rules, modes, live, checkoutId,
      { currency: cart.currency, amountMinor: totalMinor, country: cart.deliveryAddress?.countryCode })
    : undefined;
  const provider = smart?.paymentProvider ?? primary;
  if (opts.express && provider !== opts.express.provider) throw new CheckoutRefused("payments_unavailable", "The payment route changed.");
  if (provider === "stripe" && (smart?.live ?? live) && !(opts.stripeLiveAllowed?.() ?? isLivePaymentsAllowed("stripe", process.env))) {
    throw new CheckoutRefused("payments_unavailable", "Live payments are disabled.");
  }
  // Stripe refuses a charge under its minimum after the stock is held. Gift cards and Stripe Tax change what is charged, and prepareGiftTender checks those.
  const minimum = provider === "stripe" ? stripeMinimumMinor(cart.currency, settlement) : null;
  // Cards that pay something are checked against the minimum by the gift tender (prepareGiftTender); cards that can pay nothing are not applied.
  if (minimum !== null && totalMinor > 0n && totalMinor < minimum && pricing.giftCardMinor === 0n && taxMode === "none" && !plans.size) {
    throw new CheckoutRefused("unavailable", `This order is below the smallest payment the card processor takes (${decimal(minimum, cart.currency)} ${cart.currency}). Add to your cart to continue.`);
  }
  // Nothing to pay: the order is placed without Stripe (free.ts), which needs what Stripe's page would have asked for.
  if (totalMinor === 0n && !plans.size) requireFreeOrderDetails({ buyerEmail: cart.buyerEmail, shipping, deliveryAddress: cart.deliveryAddress });
  // Only shops predating account registration may use the unscoped Stripe path.
  function paymentRoute(unavailable: CheckoutRefused) {
    if (smart) return smart;
    const candidates = policy.routes.filter(r => r.provider === provider && r.live === live && !r.retired && r.accepting && r.active);
    try {
      const selected = selectRoute(candidates, orgId, provider, cart.currency);
      if (provider === "stripe") {
        const connected = candidates.filter(r => r.connected);
        if (connected.length !== 1 || connected[0].merchantAccountId !== selected.merchantAccountId) throw unavailable;
      }
      return selected;
    } catch { throw unavailable; }
  }
  let route: CheckoutRoute | undefined;
  let adyenRoute: Route | undefined;
  let stripeRoute: Route | undefined;
  let braintreeRoute: Created["braintreeRoute"];
  let hostedCardRoute: Route | undefined;
  let paypalRoute: Route | undefined;
  if ((provider === "paypal" || provider === "braintree" || provider === "nmi" || provider === "authorizenet") && totalMinor !== 0n) {
    const unavailable = new CheckoutRefused("payments_unavailable", "This payment method is unavailable for this checkout.");
    if ((!smart && (opts.hostedCard || policy.primaryProvider) && policy.primaryProvider !== provider) ||
        !fixedPrice || (!embeddedMarket && provider !== "paypal" && !(provider === "braintree" && opts.braintreeSCA))) throw unavailable;
    if (!hasAddress) {
      throw new CheckoutRefused("unavailable", "Add your delivery address to the cart before paying.");
    }
    const selected = paymentRoute(unavailable);
    if (provider === "braintree") braintreeRoute = selected;
    else if (provider === "paypal") paypalRoute = selected;
    else hostedCardRoute = selected;
    route = { paymentProvider: provider, providerAccountId: selected.accountId, merchantAccountId: selected.merchantAccountId };
  } else if (provider === "adyen" && totalMinor !== 0n) {
    const unavailable = new CheckoutRefused("payments_unavailable", "This payment method is unavailable for this checkout.");
    // The Drop-in charges one fixed amount: no subscription, gift card tender, provider tax or agent checkout on this route yet.
    if ((!smart && policy.primaryProvider !== "adyen") || !fixedPrice) throw unavailable;
    // The Drop-in collects neither the address nor the email: the cart carries both before payment.
    if (!hasAddress) {
      throw new CheckoutRefused("unavailable", "Add your delivery address to the cart before paying.");
    }
    if (!cart.buyerEmail) throw new CheckoutRefused("unavailable", "Add your email address to the cart before paying.");
    adyenRoute = paymentRoute(unavailable);
    route = { paymentProvider: "adyen", providerAccountId: adyenRoute.accountId, merchantAccountId: adyenRoute.merchantAccountId };
  } else if (provider === "stripe" && (policy.hasAccounts || plans.size)) {
    const unavailable = new CheckoutRefused("payments_unavailable", "Payments are not available for this shop yet.");
    if (!smart && policy.primaryProvider && policy.primaryProvider !== "stripe") throw unavailable;
    stripeRoute = paymentRoute(unavailable);
    const binding = policy.routes.find(r => r.merchantAccountId === stripeRoute?.merchantAccountId);
    if (!binding?.connected || (binding.stripeAccount ?? undefined) !== opts.stripeAccount) throw unavailable;
    route = { paymentProvider: "stripe", providerAccountId: stripeRoute.accountId, merchantAccountId: stripeRoute.merchantAccountId };
  }
  const frozen = { tipMinor, totalMinor, ...route, ...taxRoute, taxMode, giftDeliveryAddress: (ddp || braintreeRoute || adyenRoute || paypalRoute || hostedCardRoute) && shipping ? cart.deliveryAddress : undefined };
  if (candidate) {
    await tx.update(checkouts).set(frozen).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    if (ddp && offer) offer.options = offer.options.slice(0, 1);
    const country = cart.deliveryAddress?.countryCode ?? offer?.destination.country;
    if (!country || !shipTo.includes(country)) throw new CheckoutRefused("unavailable", "Choose a delivery address in this checkout’s shipping zone.");
    shipTo = [country];
  } else {
    const selected = stripeRoute ?? braintreeRoute ?? adyenRoute ?? paypalRoute ?? hostedCardRoute;
    if (captureMethod !== "automatic" && (!selected || !opts.canCapture?.(selected, cart.currency))) captureMethod = "automatic";
    await insertCheckout(tx, ...checkoutInsert.bind({ ...initial, ...frozen, captureMethod }));
    await reserve();
  }
  if (opts.express && captureMethod !== opts.express.captureMethod && totalMinor > giftBalance)
    throw new CheckoutRefused("payments_unavailable", "The capture method changed.");
  return { ...priced, captureMethod, ...(opts.express && cart.deliveryAddress && { expressAddress: cart.deliveryAddress }), ...(stripeRoute && { stripeRoute }), ...(hostedCardRoute && { hostedCardRoute }),
    ...(paypalRoute && { paypalRoute }), ...(braintreeRoute && { braintreeRoute }), ...(adyenRoute && { adyenRoute }) };
}

const INT4_MAX = 2_147_483_647;

function stockDemand(lines: SnapshotLine[], byId: Map<string, { inventoryTracked: boolean }>) {
  const wanted = new Map<string, number>();
  // A bundle holds no stock of its own: its line reserves its components, quantity times each component's quantity in the bundle. The rest of
  // the flow (committing at payment, releasing on expiry or cancellation) follows the reservations, so it moves the components too.
  for (const line of lines) {
    const parts = line.components;
    if (parts) {
      for (const part of parts) if (part.tracked) wanted.set(part.variantId, (wanted.get(part.variantId) ?? 0) + line.quantity * part.quantity);
      continue;
    }
    if (byId.get(line.variantId)?.inventoryTracked === false) continue;
    wanted.set(line.variantId, (wanted.get(line.variantId) ?? 0) + line.quantity);
  }
  // A stock level counts in a Postgres integer: no location can hold or owe more than that, so more is out of stock, not a database error.
  if ([...wanted.values()].some((quantity) => quantity > INT4_MAX)) throw new CheckoutRefused("out_of_stock", "An item in your cart is out of stock.");
  return wanted;
}

type StockLevel = { variantId: string; id: string; fulfillmentPriority: number; isDefault: boolean; free: number };

function allocateStock(wanted: Map<string, number>, levelsByVariant: StockLevel[]) {
  const holds: { variantId: string; locationId: string; quantity: number }[] = [];
  for (const variantId of [...wanted.keys()].sort()) {
    const levels = rankLocations(levelsByVariant.filter((level) => level.variantId === variantId));
    const plan = planReservation(levels.map(({ id, free }) => ({ locationId: id, free })), wanted.get(variantId)!);
    if (plan.short > 0) throw new CheckoutRefused("out_of_stock", "An item in your cart is out of stock.");
    for (const take of plan.takes) holds.push({ variantId, locationId: take.locationId, quantity: take.quantity });
  }
  return holds;
}

async function previewLocations(tx: Tx, orgId: string, wanted: Map<string, number>) {
  if (!wanted.size) return [];
  const { rows } = await tx.execute<StockLevel>(sql`
    select l.variant_id as "variantId", l.location_id as id, loc.fulfillment_priority as "fulfillmentPriority", loc.is_default as "isDefault",
      case when l.allow_oversell then ${INT4_MAX} - l.reserved else l.on_hand - l.committed - l.reserved end as free
    from base.cm__inventory_levels l
    join base.cm__locations loc on loc.org_id = l.org_id and loc.id = l.location_id and loc.active and loc.fulfills_online_orders
    where l.org_id = ${orgId} and l.variant_id = any(${sql.param([...wanted.keys()])}::uuid[])`);
  return allocateStock(wanted, rows).map(({ locationId }) => ({ id: locationId }));
}

/**
 * Holds the stock: one reservation per (variant, location) and `reserved += q` on the level. Untracked variants
 * hold nothing. A cart can carry one variant on two lines (different attributes), so quantities are summed per
 * variant first. Lock in (variant, location) order, independent of allocation rank. When every variant has just
 * one eligible location and fits there, write all holds in the same round trip. Otherwise write none and plan
 * against the same locked rows with the usual whole-location-first rule.
 */
async function reserveStock(tx: Tx, orgId: string, checkoutId: string, expiresAt: Date, lines: SnapshotLine[], byId: Map<string, { inventoryTracked: boolean }>) {
  const wanted = stockDemand(lines, byId);
  if (!wanted.size) return;
  const variantIds = [...wanted.keys()];
  const quantities = [...wanted.values()];
  const reservationIds = variantIds.map(() => randomUUIDv7());
  const { rows: locked } = await tx.execute<StockLevel & { held: number }>(sql`
    with locked as materialized (
      select l.variant_id, l.location_id, loc.fulfillment_priority, loc.is_default, w.quantity, w.reservation,
        case when l.allow_oversell then ${INT4_MAX} - l.reserved else l.on_hand - l.committed - l.reserved end as free
      from base.cm__inventory_levels l
      join unnest(${sql.param(variantIds)}::uuid[], ${sql.param(quantities)}::int[], ${sql.param(reservationIds)}::uuid[])
        as w(variant, quantity, reservation) on w.variant = l.variant_id
      join base.cm__locations loc on loc.org_id = l.org_id and loc.id = l.location_id and loc.active and loc.fulfills_online_orders
      where l.org_id = ${orgId} and ${checkoutStockLocks(orgId, variantIds)}
      order by l.variant_id, l.location_id
      for no key update of l
    ), updated as (
      update ${inventoryLevels} l set reserved = l.reserved + h.quantity, version = l.version + 1
      from locked h
      where l.org_id = ${orgId} and l.variant_id = h.variant_id and l.location_id = h.location_id
        and (select count(*) = ${wanted.size} and count(distinct variant_id) = ${wanted.size} and bool_and(free >= quantity) from locked)
      returning h.reservation, h.variant_id, h.location_id, h.quantity
    ), inserted as (
      insert into ${inventoryReservations} (org_id, id, checkout_id, variant_id, location_id, quantity, expires_at)
      select ${orgId}, reservation, ${checkoutId}, variant_id, location_id, quantity, ${expiresAt.toISOString()} from updated
      returning id
    )
    select variant_id as "variantId", location_id as id, fulfillment_priority as "fulfillmentPriority", is_default as "isDefault",
      free, (select count(*)::int from inserted) as held from locked`);
  if (locked[0]?.held === wanted.size) return;
  const holds = allocateStock(wanted, locked);
  if (!holds.length) return;
  await tx.insert(inventoryReservations).values(holds.map((hold) => ({ orgId, id: randomUUIDv7(), checkoutId, ...hold, expiresAt })));
  // Each (variant, location) appears once: a variant's plan takes from a location at most once.
  const holdVariants = holds.map(h => h.variantId);
  const holdLocations = holds.map(h => h.locationId);
  const holdQuantities = holds.map(h => h.quantity);
  await tx.execute(sql`update ${inventoryLevels} set reserved = ${inventoryLevels.reserved} + h.quantity, version = ${inventoryLevels.version} + 1
    from unnest(${sql.param(holdVariants)}::uuid[], ${sql.param(holdLocations)}::uuid[], ${sql.param(holdQuantities)}::int[])
      as h(variant_id, location_id, quantity)
    where ${inventoryLevels.orgId} = ${orgId} and ${inventoryLevels.variantId} = h.variant_id and ${inventoryLevels.locationId} = h.location_id`);
}

/** The countries Stripe's address form allows, as prepare chose them for the checkout's market. */
export function allowedCountries(c: Created): Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[] {
  return c.shipTo as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[];
}

/** Stripe Tax's preset tax code for shipping. */
export const SHIPPING_TAX_CODE = "txcd_92010001";

/** The Stripe product of a line: its title, its variant's title, and the variant it is. A subscription draft's commit makes the same (src/subscriptions/drafts.ts). */
export const lineProductData = (l: { productTitle: string; variantTitle: string; variantId: string }) => ({
  name: l.productTitle,
  ...(l.variantTitle && l.variantTitle !== "Default Title" ? { description: l.variantTitle } : {}),
  metadata: { variant_id: l.variantId },
});

export function sessionParams(c: Created, deps: Pick<CheckoutDeps, "checkoutOrigin" | "storefrontUrl" | "cartUrl" | "checkoutUi" | "tag" | "paymentMethodConfiguration">, couponId: string | undefined): Stripe.Checkout.SessionCreateParams {
  const currency = c.currency.toLowerCase();
  const thanksUrl = thanksLink(deps.checkoutOrigin, "{CHECKOUT_SESSION_ID}");
  const gift = (c.giftCardMinor ?? 0n) > 0n;
  const stripeTax = !gift && c.taxMode === "stripe_tax";
  const taxBehavior = c.taxesIncluded ? "inclusive" as const : "exclusive" as const;
  const subscription = c.mode === "subscription";
  const manual = c.captureMethod && c.captureMethod !== "automatic" && !subscription && c.totalMinor > (c.giftCardMinor ?? 0n);
  // An order-wide Stripe coupon would spread the merchandise discount onto the untaxed tip.
  // Keep discounted lines at their exact net extended price, including indivisible discounts.
  const netLines = c.tipping && c.discountMinor > 0n;
  const items: Stripe.Checkout.SessionCreateParams.LineItem[] = c.lines.map((l) => ({
      quantity: netLines ? 1 : l.quantity,
      metadata: { cart_line_id: l.lineId },
      price_data: {
        currency,
        unit_amount: netLines
          ? minorAsNumber(subtractMinor(multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)), BigInt(l.discountMinor)))
          : Number(l.unitMinor),
        // Stripe Tax adds its amount on top of exclusive prices, or finds it inside inclusive ones; the order takes that amount from the session.
        ...(stripeTax ? { tax_behavior: taxBehavior } : {}),
        // A line on a selling plan recurs on the plan's schedule; any other line of a subscription session is charged once, on its first invoice.
        ...(subscription && l.sellingPlan ? { recurring: recurringParams(l.sellingPlan) } : {}),
        product_data: lineProductData(l),
      },
    }));
  if (c.tipMinor) items.push({ quantity: 1, price_data: { currency, unit_amount: minorAsNumber(c.tipMinor),
    ...(stripeTax && { tax_behavior: taxBehavior }),
    product_data: { name: "Tip", ...(stripeTax && { tax_code: "txcd_00000000" }) } } });
  if (c.landedCostMinor) items.push({ quantity: 1, price_data: { currency, unit_amount: minorAsNumber(c.landedCostMinor),
    product_data: { name: "Duties and import taxes" } } });
  // Stripe takes shipping_options in payment mode only. A gift card session, and a subscription, charge the quoted shipping as a line of its own; a
  // subscription's recurs with its plan when a line on the plan is shipped (recurringShippingPlan), else it is charged once. A gift card session adds its tax the same way,
  // unless the prices already hold it.
  const once = gift ? [[c.offer?.options[0]?.title ?? "Shipping", c.shippingMinor], ["Tax", c.taxesIncluded ? 0n : c.taxMinor ?? 0n]] as const
    : subscription ? [[c.offer?.options[0]?.title ?? "Shipping", c.shippingMinor]] as const : [];
  const shippingPlan = subscription ? recurringShippingPlan(c.lines) : null;
  // A trial with only plan lines and shipping that cannot recur charges no shipping (trialShippingWaived): Stripe would take it during the trial.
  const waived = subscription && trialShippingWaived(c.lines);
  // With Stripe Tax, the shipping line takes Stripe's preset shipping tax code (docs.stripe.com/tax/products-prices-tax-codes-tax-behavior).
  for (const [name, amount] of once) {
    if (amount > 0n && !waived) items.push({ quantity: 1, price_data: { currency, unit_amount: Number(amount), ...(stripeTax ? { tax_behavior: taxBehavior } : {}),
      ...(shippingPlan ? { recurring: recurringParams(shippingPlan) } : {}),
      product_data: { name, ...(stripeTax ? { tax_code: SHIPPING_TAX_CODE } : {}) } } });
  }
  return {
    mode: subscription ? "subscription" : "payment",
    ...(c.landedCostMode === "dap" ? { custom_text: { submit: { message: "Duties and taxes will be collected on delivery." } } } : {}),
    // Stripe's Adaptive Pricing shows the shopper another currency and charges in it when the account setting is on (the default follows the dashboard).
    // Archway's order, tax and refund records are in the cart's currency, so every session says no to it and the charge currency equals the cart currency.
    adaptive_pricing: { enabled: false },
    ...(manual ? { allowed_payment_method_types: ["card"] as "card"[] }
      : deps.paymentMethodConfiguration ? { payment_method_configuration: deps.paymentMethodConfiguration } : {}),
    line_items: items,
    ...(couponId ? { discounts: [{ coupon: couponId }] } : {}),
    ...(stripeTax ? { automatic_tax: { enabled: true } } : {}),
    ...(c.shipping && c.landedCostMode !== "ddp" && (!gift || !c.deliveryAddress) ? {
      shipping_address_collection: { allowed_countries: allowedCountries(c) },
      // REQUIRED only: the page's required phone field is passed to the session (actions.updatePhoneNumber), which Stripe takes only when the
      // session collects one. Stripe cannot make it optional, so OPTIONAL keeps the phone on the checkout instead (consent.ts) and the order takes it there.
      ...(c.shippingPhone === "REQUIRED" ? { phone_number_collection: { enabled: true } } : {}),
    } : {}),
    ...(!gift && !subscription && c.shipping && c.offer ? {
      shipping_options: c.offer.options.map((option) => ({
        shipping_rate_data: {
          type: "fixed_amount" as const, display_name: option.title,
          fixed_amount: { amount: Number(option.amountMinor), currency },
          ...(stripeTax ? { tax_behavior: taxBehavior } : {}),
        },
      })),
    } : stripeTax ? { billing_address_collection: "auto" as const } : {}),
    // Stripe refuses actions.updateEmail on a session made with customer_email, and the elements page sends the cart's email that way
    // (checkout.js commitEmail). Only a hosted session, which has no page script, takes the email up front.
    ...(deps.checkoutUi === "hosted" && c.buyerEmail ? { customer_email: c.buyerEmail } : {}),
    client_reference_id: c.checkoutId,
    // The environment tag rides on the session and on the payment intent (Stripe copies the latter to the charge), so session,
    // payment intent and charge events all say which deployment made them.
    // A subscription session also records the shipping it asks Stripe to bill on every cycle: the contract takes that, not the cart (src/subscriptions/checkout.ts).
    metadata: { org_id: c.orgId, checkout_id: c.checkoutId, ...tagMetadata(deps.tag), ...(shippingPlan ? recurringShippingMetadata(c.shippingMinor) : {}) },
    // A subscription's payments are its invoices' (Stripe takes no payment_intent_data there): the metadata rides on the subscription instead.
    ...(subscription
      ? { subscription_data: { metadata: { org_id: c.orgId, checkout_id: c.checkoutId, ...tagMetadata(deps.tag) }, ...(trialDaysOf(c.lines) ? { trial_period_days: trialDaysOf(c.lines) } : {}) } }
      : { payment_intent_data: { ...(manual && { capture_method: "manual" as const }), metadata: { org_id: c.orgId, checkout_id: c.checkoutId, ...tagMetadata(deps.tag) } } }),
    expires_at: Math.floor(c.expiresAt.getTime() / 1000),
    // Elements mode has no cancel_url: the page links back to the cart itself.
    ...(deps.checkoutUi === "hosted"
      ? { success_url: thanksUrl, cancel_url: deps.cartUrl ?? `${deps.storefrontUrl}/cart` }
      : { ui_mode: "elements" as const, return_url: thanksUrl }),
  };
}

// A Checkout coupon only discounts merchandise. Put the chosen shipping rate and the
// tax on the undiscounted-by-tender order into the session subtotal before applying it.
export async function quoteTender(db: Db | null, stripe: CheckoutDeps["stripe"], c: Created, settlement?: string, engine?: CheckoutDeps["tax"]) {
  const address = c.deliveryAddress;
  let calculationId: string | null = null;
  let shippingTaxMinor: bigint | null = null;
  let tax = 0n;
  const shippingShare = () => subtractMinor(tax, sumMinor(c.lines.map(l => BigInt(l.taxMinor!))));
  if (engine && c.taxRoute?.taxAccountId) {
    const quote = await quoteTax(engine.id, engine, {
      scope: c.checkoutId, currency: c.currency, shippingMinor: c.shippingMinor, address: addressOf(address), exempt: false, inclusive: c.taxesIncluded ?? false,
      lines: c.lines.map(l => ({ reference: l.lineId, quantity: l.quantity,
        amountMinor: subtractMinor(multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)), BigInt(l.discountMinor)) })),
    }, engine.id === "stripe_tax" ? { ...STRIPE_CLIENT_CALL, retries: 0 } : STRIPE_CLIENT_CALL,
    `tax-lines-${c.checkoutId}`, db ? { db, orgId: c.orgId, ...c.taxRoute } : undefined);
    calculationId = quote.calculationId ?? c.checkoutId;
    tax = quote.taxMinor;
    for (const line of c.lines) {
      const lineTax = quote.lineTaxes?.[line.lineId];
      if (lineTax == null) throw new Error("Tax provider did not return line tax");
      line.taxMinor = String(lineTax);
    }
    shippingTaxMinor = shippingShare();
    if (shippingTaxMinor < 0n) throw new Error("Line taxes exceed quoted tax");
  } else if (c.taxMode === "stripe_tax") {
    if (!address) throw new CheckoutRefused("unavailable", "Enter your address on the cart so tax can be calculated before applying gift cards.");
    if (!stripe) throw new CheckoutRefused("unavailable", "Tax is unavailable.");
    const quote = await stripe.calculateTax({
      expand: ["line_items"], currency: c.currency.toLowerCase(),
      customer_details: { address_source: c.shipping ? "shipping" : "billing", address: {
        country: address.countryCode, state: address.provinceCode ?? undefined, postal_code: address.zip ?? undefined,
        line1: address.address1 ?? undefined, line2: address.address2 ?? undefined, city: address.city ?? undefined,
      } },
      line_items: c.lines.map(l => ({ reference: l.lineId, quantity: l.quantity,
        amount: Number(BigInt(l.unitMinor) * BigInt(l.quantity) - BigInt(l.discountMinor)), tax_behavior: c.taxesIncluded ? "inclusive" : "exclusive" })),
      shipping_cost: { amount: Number(c.shippingMinor), tax_behavior: c.taxesIncluded ? "inclusive" : "exclusive" },
    }, `tax-lines-${c.checkoutId}`, STRIPE_CLIENT_CALL);
    if (!quote.id) throw new Error("Stripe returned an unsaved tax calculation");
    calculationId = quote.id;
    if (quote.shipping_cost) shippingTaxMinor = BigInt(quote.shipping_cost.amount_tax);
    // A complete list of the calculation's lines names each line's tax; otherwise `lineTaxes` does (read across every page). A line with neither is an error.
    const listed = quote.line_items && !quote.line_items.has_more ? new Map(quote.line_items.data.map((item) => [item.reference, item.amount_tax])) : undefined;
    for (const line of c.lines) {
      const lineTax = listed?.get(line.lineId) ?? quote.lineTaxes?.[line.lineId];
      if (lineTax == null) throw new Error(`Stripe returned no tax for ${line.lineId}`);
      line.taxMinor = lineTax.toString();
    }
    // Stripe's order-level inclusive figure, never the total less the net (docs/payments-wave3-routing-tax-inclusive-adr.md §2.2).
    const taxable = subtractMinor(c.totalMinor, c.tipMinor ?? 0n);
    if (c.taxesIncluded && (quote.tax_amount_inclusive == null || BigInt(quote.amount_total) !== taxable)) throw new Error("Stripe Tax did not keep the inclusive total");
    tax = c.taxesIncluded ? BigInt(quote.tax_amount_inclusive!) : subtractMinor(BigInt(quote.amount_total), taxable);
    if (tax < 0n) throw new Error("Tax quote is below the taxable order total");
    if (c.taxesIncluded && shippingTaxMinor === null) shippingTaxMinor = shippingShare();
  }
  c.taxMinor = tax;
  if (!c.taxesIncluded) c.totalMinor += tax;
  // The engine's answer (pricing.giftCardMinor) is from before Stripe's tax; the cards are shared out again over the total with tax, and still pay
  // nothing of the gift card lines.
  const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n);
  let remaining = cardsMayPay;
  let amounts = c.giftCards!.flatMap(card => {
    const amount = card.balanceMinor < remaining ? card.balanceMinor : remaining;
    remaining -= amount;
    return amount > 0n ? [{ id: card.id, applicationKey: card.applicationKey, amount }] : [];
  });
  // Stripe cannot charge less than its minimum. When the cards would leave less than that, they pay less: the last cards give back the difference.
  const wanted = subtractMinor(cardsMayPay, remaining);
  const share = giftShareFor(c.totalMinor, wanted, c.currency, settlement);
  if (share === null) {
    throw new CheckoutRefused("unavailable", `The amount left after your gift cards would be below the smallest payment the card processor takes (${decimal(stripeMinimumMinor(c.currency, settlement)!, c.currency)} ${c.currency}), and this order is too small to leave that much. Remove a gift card or add to your cart.`);
  }
  let giveBack = wanted - share;
  amounts = amounts.toReversed().flatMap(a => {
    const keep = giveBack >= a.amount ? 0n : a.amount - giveBack;
    giveBack -= a.amount - keep;
    return keep > 0n ? [{ ...a, amount: keep }] : [];
  }).toReversed();
  c.giftCardMinor = share;
  // A tax-included checkout row stores its subtotal and shipping net beside the tax, as the order does; its lines keep their prices with the tax inside.
  const net = c.taxesIncluded ? netOfQuotedTax({ subtotalMinor: c.subtotalMinor, shippingMinor: c.shippingMinor, taxMinor: tax, shippingTaxMinor: shippingTaxMinor ?? 0n }) : {};
  return { net, calculationId, shippingTaxMinor, tax, address, amounts };
}

async function prepareGiftTender(db: Db, stripe: NonNullable<CheckoutDeps["stripe"]>, c: Created, settlement?: string, engine?: CheckoutDeps["tax"]) {
  const { net, calculationId, shippingTaxMinor, tax, address, amounts } = await quoteTender(db, stripe, c, settlement, engine);
  await withTx(db, async tx => {
    const saved = await tx.update(checkouts).set({ ...net, lines: c.lines, taxCalculationId: calculationId, shippingTaxMinor, taxMinor: tax, totalMinor: c.totalMinor,
      giftCardMinor: c.giftCardMinor, giftDeliveryAddress: address }).where(and(eq(checkouts.orgId, c.orgId),
        eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open"))).returning({ id: checkouts.id });
    if (!saved.length) throw new CheckoutRefused("in_progress", "This checkout has already ended.");
    if (!await holdTender(tx, c.orgId, c.checkoutId, amounts)) {
      throw new CheckoutRefused("unavailable", "A gift card balance changed. Review your cart and try again.");
    }
  });
}

export async function finishStripe(db: Db, deps: CheckoutDeps & { stripe: NonNullable<CheckoutDeps["stripe"]> }, c: Created): Promise<StartResult> {
  const { stripe } = deps;
  let session: { id: string; url: string | null; client_secret: string | null };
  try {
    // Hosted Stripe has no pre-confirm callback. Its entire payment window must fit inside the quote.
    if (deps.checkoutUi === "hosted" && c.landedCostMode === "ddp" && (!c.landedCostExpiresAt || c.landedCostExpiresAt <= c.expiresAt)) {
      throw new CheckoutRefused("landed_cost_unavailable", "The duties quote does not cover the payment window.");
    }
    // A gift card pays nothing of the gift card lines (crates/pricing). A cart with nothing else to pay before tax checks out as with no card
    // applied, in every tax mode: Stripe collects the shipping address and the order is judged on it (a tender would store the cart's address in its
    // place), and under Stripe Tax the session takes the tax, so the cards cannot pay the tax quoted on the cards.
    const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n) > 0n;
    if (c.giftCards?.length && cardsMayPay) await prepareGiftTender(db, stripe, c, deps.settlementCurrency, deps.tax);
    else if (c.expressAddress && c.taxRoute) {
      const estimate = { ...c, deliveryAddress: c.expressAddress, lines: c.lines.map(line => ({ ...line })) };
      await quoteTender(db, stripe, estimate, deps.settlementCurrency, deps.tax);
      c.taxMinor = estimate.taxMinor;
      c.estimatedTotalMinor = estimate.totalMinor;
    }
    if (c.taxRoute?.taxProvider && c.taxRoute.taxProvider !== "stripe_tax" && !c.giftCardMinor) {
      throw new CheckoutRefused("unavailable", "This checkout needs an explicit tax quote.");
    }
    // A trial's one coupon is spread by Stripe over every payable line: a code that applies to some of them only is refused (trialCouponRefusal).
    const partial = c.mode === "subscription" ? trialCouponRefusal(c.lines, c.discountCodes) : null;
    if (partial) throw new CheckoutRefused("discount_unavailable", partial);
    // A trial session's coupon is what its first invoice can take: the lines off a plan (signupCouponMinor); the order records the same (orders.ts).
    const couponAmount = sumMinor([c.mode === "subscription" ? signupCouponMinor(c.lines, c.discountMinor) : c.tipping ? 0n : c.discountMinor, c.giftCardMinor ?? 0n]);
    const name = [!c.tipping && c.discountMinor > 0n && "Discount", c.giftCardMinor && "Gift cards"].filter(Boolean).join(" + ");
    const coupon = couponAmount > 0n
      ? await stripe.createCoupon({ id: couponIdOf(c.checkoutId), amount_off: Number(couponAmount), currency: c.currency.toLowerCase(), duration: "once", max_redemptions: 1,
        // It cannot outlive the session it is for.
        redeem_by: Math.floor(c.expiresAt.getTime() / 1000), name }, `coupon-${c.checkoutId}`, STRIPE_CLIENT_CALL)
      : undefined;
    const params = sessionParams(c, deps, coupon?.id);
    session = await observeSession(c.stripeRoute, c.checkoutId, async () => {
      const created = await stripe.createSession(params, c.checkoutId, STRIPE_CLIENT_CALL);
      if (deps.checkoutUi === "hosted" ? !created.url : !created.client_secret) throw new Error("Stripe returned a session without a URL or client secret");
      return created;
    });
  } catch (error) {
    await withTx(db, async tx => {
      await releaseCheckout(tx, c.orgId, c.checkoutId);
      if (error instanceof GiftCardCodeChanged) {
        await tx.update(carts).set({ giftCardKeys: sql`array_remove(${carts.giftCardKeys}, ${error.applicationKey}::uuid)`,
          version: sql`${carts.version} + 1`, updatedAt: sql`now()` }).where(and(eq(carts.orgId, c.orgId), eq(carts.id, c.cartId),
          sql`${error.applicationKey}::uuid = any(${carts.giftCardKeys})`));
      }
    });
    await dropCoupon(stripe, c.checkoutId, CLOSE_BUDGET_MS);
    if (error instanceof GiftCardCodeChanged) throw new CheckoutRefused("unavailable", giftCardRemovedMessage);
    if (error instanceof CheckoutRefused) throw error;
    logger.error("checkout.stripe_session_failed", error, { checkoutId: c.checkoutId });
    throw new CheckoutRefused("payment_provider", "The payment provider could not start this checkout.");
  }

  // Keep the defaults this page actually offered, never a shopper choice or a default for a hosted redirect.
  const preselect = deps.checkoutUi === "elements" && c.shipping && !(c.giftCardMinor && c.deliveryAddress)
    ? c.formSettings?.emailMarketingPreselectCountries.filter((country) => c.shipTo.includes(country)) ?? []
    : [];
  // One statement stores the id and reads the closure mark (db/0004_money_r2.sql), so a payment that commits while Stripe was working is seen
  // either here (the mark is set) or by the closer (the id is stored by then): a payment that waits on this row's lock finds the id, and this
  // statement waits on the payment's lock and then reads its mark.
  const stored = await withTx(db, (tx) => tx.update(checkouts)
    .set({
      stripeSessionId: session.id, providerSessionId: session.id, version: sql`${checkouts.version} + 1`,
      ...(c.offer && preselect.length ? { shippingOptions: { ...c.offer, emailMarketingPreselectCountries: preselect } } : {}),
    })
    .where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open")))
    .returning({ id: checkouts.id, closeRequestedAt: checkouts.closeRequestedAt }));
  if (!stored.length) {
    // Another request released this checkout while Stripe was working. Close the session nobody will use.
    await stripe.expireSession(session.id, { timeoutMs: CLOSE_BUDGET_MS, retries: 0 }).catch((error) => logger.error("checkout.orphan_session_not_expired", error, { checkoutId: c.checkoutId, sessionId: session.id }));
    throw new CheckoutRefused("in_progress", "This cart was checked out by another request. Please try again.");
  }
  if (stored[0].closeRequestedAt) {
    // The cart was paid while this session was being made: it must never be payable. The id is stored, so closing is now the same work as for
    // any marked checkout (expire, then give the hold back once Stripe confirms). If Stripe cannot be reached the mark and id stay for the sweeper.
    // The shopper is waiting for this answer, so it gets the short budget the webhook gets, not Stripe's retries.
    await closeWithinBudget(db, stripe, c.orgId, c.checkoutId);
    throw new CheckoutRefused("cart_completed", PAID_CART_MESSAGE);
  }
  return deps.checkoutUi === "hosted"
    ? { kind: "redirect", url: session.url! }
    : { kind: "page", clientSecret: session.client_secret!, sessionId: session.id, checkout: c };
}
