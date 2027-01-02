// Starting a checkout: the cart's `checkoutUrl` lands here. The database work happens in short transactions
// and the Stripe calls happen between them, never inside one.
//
//   1. lock the cart; if it still has an open checkout, end that one (Stripe expire, then release) and go again;
//   2. otherwise price the cart, snapshot it into cm__checkouts, count the discount uses, hold the stock;
//   3. create the Stripe Checkout Session (idempotency key = checkout id) and store its id.
// A Stripe failure releases everything step 2 took.
import type { Ctx } from "../context.ts";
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
import { availableStoreCreditMinor, holdStoreCreditTender } from "../customer/store-credit-tender.ts";
import { priceCart } from "../cart/pricing.ts";
import { functionInputs, transformSnapshot } from "../cart/transforms.ts";
import { presentInputs } from "../markets/apply.ts";
import { acceptsFreePayment, applySnapshotDiscountFunctions, priceSnapshot, shopTaxMode } from "../cart/cart.ts";
import { countCodeUse, discountUseShard, loadCart, loadCheckoutItems, loadDiscounts } from "../cart/store.ts";
import { insertShape, prepared } from "../db/prepared.ts";
import { packRow, unpackRow } from "../db/packed-rows.ts";
import { withTx } from "../db/client.ts";
import { lockFailure, lockHolders } from "../customer/holders.ts";
import type { Db, Tx } from "../db/client.ts";
import { bundleParts } from "../bundles/stock.ts";
import { planReservation, rankLocations } from "../fulfillment/allocation.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { calculateTip, normalizeTipSelection, type TipSelection, type TipSettings } from "./tip.ts";
import { quoteFingerprint, ownShippingCovers, checkoutQuoteInputs } from "./live-quote.ts";
import type { LiveQuote } from "./live-quote.ts";
import { agentCheckouts, carts, checkouts, customerTokens, customers, inventoryLevels, inventoryReservations } from "../db/schema.ts";
import type { AgentSource, Attribute, DeliveryAddress, DeliverySelection, OrderLineComponent, Shipment, ShippingOffer } from "../db/schema.ts";
import { ONE_GROUP, withShippingOption } from "../cart/delivery-groups.ts";
import type { CartPricing } from "../cart/pricing.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import type { DiscountRow } from "../pricing/load.ts";
import { shippingDestinations } from "./shipping-countries.ts";
import { applyCartMarket, unmatchedCountry, packedMarkets, packedRates, rateMemo, unpackMarkets, type PackedMarkets, type PackedRates } from "../markets/store.ts";
import type { Presentment } from "../markets/store.ts";
import { applyCartValidations, applyPaymentCustomizations, recordFunctionRuns } from "../functions/apply.ts";
import { providerMethods, type CheckoutPaymentMethod, type CheckoutPaymentSelection } from "./payment-methods.ts";
import type { PendingFunctionRun } from "../functions/apply.ts";
import { deferredBalance, lineChargedNow, presentTerms, scheduleKey, termsOf } from "../subscriptions/deferred.ts";
import type { LineDeferredPlan } from "../subscriptions/deferred.ts";
import { loadPlans, offeredOn, planIdsOf } from "../subscriptions/plans.ts";
import type { PlanInfo } from "../subscriptions/plans.ts";
import { hasDifferingTaxTreatment, hasNonProportionalLineDiscounts, hasTargetedDiscountRules, planSubscriptionDiscounts, recurringParams, recurringShippingMetadata, recurringShippingPlan, SUBSCRIPTION_NET_ONETIME_KEY, subscriptionPlanOf, trialDaysOf, trialShippingWaived } from "../subscriptions/checkout.ts";
import type { LinePlan } from "../subscriptions/checkout.ts";
import type { CheckoutDeps } from "./config.ts";
import { thanksLink } from "./origin.ts";
import { logger } from "../ops/log.ts";
import { CLOSE_BUDGET_MS, closeWithinBudget } from "./close.ts";
import { activeTaxRoute, type TaxRoute } from "../tax/operations.ts";
import { addressOf, quoteTax } from "../tax/quote.ts";
import { effectiveStripeTaxCode, NON_TAXABLE_STRIPE_TAX_CODE, taxCodeOf, taxLineFields } from "../tax/product-tax-code.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import { CHECK_VIOLATION, pgError } from "./db-errors.ts";
import { tagMetadata } from "./environment.ts";
import { checkoutRoute, observeSession, type CheckoutCandidate, type CheckoutRule } from "./routing.ts";
import { activeCheckoutRuleWhereSql, isPrimaryProviderAllowed, paymentRoutesSql, selectCandidateRoute, stripeRouteBindingValid } from "./payment-readiness.ts";
import type { Route } from "../payments/port.ts";
import { isLivePaymentsAllowed } from "../payments/port.ts";
import type { CommerceBraintree } from "../payments/braintree-adapter.ts";
import { isBraintreeUnproven3dsMarket } from "./braintree-3ds.ts";
import { paymentsFor } from "../shop/payments.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { checkoutSession, releaseCheckout, type CheckoutRoute } from "./release.ts";
import { couponIdOf, dropCoupon } from "./coupon.ts";
import { giftShareFor, stripeMinimumMinor } from "./minimum.ts";
import { decimal } from "../format.ts";
import { supportsCheckoutCurrency } from "../money/currencies.ts";
import { multiplyMinor, subtractMinor, sumMinor, toStripeAmount } from "../money/money.ts";
import { netOfQuotedTax } from "../money/tax-inclusive.ts";
import { lockOrderNumberInTx } from "../db/shop-counters.ts";
import { safeEqual } from "../customer/crypto.ts";
import {
  hasFreeOrderDetails,
  placeFreeOrder,
  planZeroDueTenders,
  requireFreeOrderDetails,
  zeroDueTermsDigest,
  zeroDueTermsOf,
  type ZeroDueGiftCardTender,
  type ZeroDueTenderPlan,
} from "./free.ts";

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
  /** Whether built-in order/line discounts were eligible for this line (`false` when non-discountable). */
  discountable?: boolean;
  /** Whether the variant is taxable (`cm__variants.taxable`). Absent on older snapshots (treated as true). */
  taxable?: boolean;
  /** The product's provider tax code (db/0883), or `txcd_00000000` when `taxable` is false. Absent when taxable with no product code. */
  taxCode?: string;
  /** For a bundle: the parts one unit is made of (db/0023). Absent for any other line. */
  components?: OrderLineComponent[];
  /** The selling plan the line is bought on (db/0012_subscriptions.sql): what the recurring part of a subscription checkout is made of. */
  sellingPlan?: LinePlan;
  /**
   * The pre-order or try-before-you-buy plan the line is bought on (db/0895): checkout charges its deposit and the order collects the rest later
   * (src/orders/deferred-balance.ts). Never beside `sellingPlan`: such a line is bought once, in a payment-mode session.
   */
  deferredPlan?: LineDeferredPlan;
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

/** Raised by prepare/completeZeroDueCheckout when zeroDueOnly is set and the cart requires a payment provider. */
export class CheckoutNotConfigured extends Error {
  constructor() {
    super("Checkout is not configured on this server.");
    this.name = "CheckoutNotConfigured";
  }
}

export type StartResult =
  /** CHECKOUT_UI=hosted: send the shopper to Stripe's own page. */
  | { kind: "redirect"; url: string }
  /** Archway renders the checkout page; `clientSecret` goes to the page body only (never a URL, never a log). */
  | { kind: "page"; clientSecret: string; sessionId: string; checkout: Created }
  /** The cart's last Stripe session is already paid; its order comes from the webhook. */
  | { kind: "paid"; sessionId: string; /** No Stripe session: the cart totalled zero and the order was placed here (src/checkout/free.ts). */ free?: true; orgId?: string; successUrl?: string | null; commitMs?: number };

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
  tipSelection?: TipSelection;
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  totalMinor: bigint;
  discountCodes: string[];
  shipping: boolean;
  /** The rates offered, the selected one first. Empty when nothing ships. */
  offer: ShippingOffer | null;
  /** Wallets can show the merchant's order while the payment offer keeps the charged option first. */
  deliveryOptionOrder?: string[];
  /**
   * The payment methods as the shop's payment customization functions left them (hidden ones dropped, renamed, in their order), or
   * absent when the shop has none. Each provider's page offers its own methods in this order (src/checkout/payment-methods.ts).
   */
  paymentMethods?: CheckoutPaymentMethod[];
  paymentCatalog?: CheckoutPaymentSelection["paymentCatalog"];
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
  cartVersion?: number;
  giftCards?: { id: string; applicationKey: string; lastCharacters?: string; balanceMinor: bigint }[];
  giftCardTenders?: ZeroDueGiftCardTender[];
  /** What the gift card lines cost, as the engine priced them: paid in money, since a gift card does not pay for a gift card (crates/pricing). */
  giftCardLinesMinor?: bigint;
  giftCardMinor?: bigint;
  storeCreditCustomerId?: string | null;
  storeCreditAvailableMinor?: bigint;
  useStoreCredit?: boolean;
  storeCreditMinor?: bigint;
  taxMinor?: bigint;
  expressAddress?: DeliveryAddress;
  estimatedTotalMinor?: bigint;
  deliveryAddress?: DeliveryAddress | null;
  /** The cart's attributes as the checkout started with them (hidden ones included: readers filter with consent.ts withoutHidden). */
  attributes?: Attribute[];
  agentSource?: AgentSource | null;
  agentProfileUrl?: string | null;
  successUrl?: string | null;
  cancelUrl?: string | null;
  lines: SnapshotLine[];
  expiresAt: Date;
};
export type PrepareOptions = {
  tip?: unknown;
  express?: { wallet?: string; wallets?: readonly string[]; tip?: unknown; tipping?: TipSettings; cartVersion: number; provider: Route["paymentProvider"]; captureMethod: CaptureMethod; rateId?: string };
  modes?: Partial<Record<Route["paymentProvider"], boolean>>;
  hostedCard?: { provider: "nmi" | "authorizenet"; live: boolean };
  braintreeLive?: boolean;
  paypalLive?: boolean;
  paypalWallets?: CheckoutDeps["paypalWallets"];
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
  /**
   * The rate the shopper picked per shipment on the checkout's own page (`shipping_rates`), over the cart's stored picks. Read when the checkout's
   * shipments are picked on the page: a cart in two or more shipping profiles, or one with more rates than Stripe's form shows (SHIP-14).
   */
  shipmentRates?: DeliverySelection | null;
  /** The checkout has its own page to list rates on (not Stripe's hosted page): more rates than Stripe's form shows are picked there (SHIP-14). */
  pickOnPage?: boolean;
  agentSource?: AgentSource | null;
  agentProfileUrl?: string | null;
  /** True when no payment provider is configured: succeed only for $0 orders (fully discounted or 100% covered by gift cards / store credit). */
  zeroDueOnly?: boolean;
  /** True on GET requests: return a non-mutating review snapshot for zero-due checkouts instead of creating holds or placing orders. */
  reviewZeroDue?: boolean;
  /** Present on explicit POST confirmation of a zero-due checkout: verifies revision and bound commercial terms before writing any hold. */
  confirmZeroDue?: { cartVersion: number; expectedDigest: string; cartToken: string; checkoutHandle: string };
};
/** What prepare is given beside the caller's options: live rates quoted before its transaction opened, if any (src/checkout/live-quote.ts). */
type StorefrontStep = "CHECKOUT_INTERACTION" | "CHECKOUT_COMPLETION";
type PrepareInputs = PrepareOptions & Pick<CheckoutDeps, "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode"> & {
  tipping?: TipSettings;
  preview?: boolean;
  storefrontFree?: Pick<Ctx, "language" | "country"> & { currency: string; step: StorefrontStep };
  liveQuote?: LiveQuote | null;
  canCapture?: (route: Route, currency: string) => boolean;
  hasProvenBraintree3ds?: (route: Route, currency: string) => boolean;
};
export type Superseded = { route: CheckoutRoute; kind: "superseded"; orgId: string; checkoutId: string; stripeSessionId: string | null; createdAt: Date };

/** What a checkout keeps of its market: enough to make the order's shop-currency amounts, whatever the rate does afterwards. */
/** A line's deferred plan as the snapshot keeps it, or null for a subscription plan. */
function deferredPlanOf({ plan, group }: PlanInfo, p: Presentment | null): { deferredPlan: LineDeferredPlan } | null {
  const terms = termsOf(plan);
  return terms ? { deferredPlan: { id: plan.id, legacyId: String(plan.legacyId), name: plan.name, groupName: group.name, terms: presentTerms(terms, p) } } : null;
}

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

export function braintreeRouteHasProven3ds(db: Db, deps: Pick<CheckoutDeps, "registry">, route: Route, currency: string): boolean {
  if (route.paymentProvider !== "braintree" || !deps.registry) return false;
  let gateway: CommerceBraintree | undefined;
  try {
    gateway = deps.registry(route.orgId, { db, route, currency }).get(route.merchantAccountId) as CommerceBraintree | undefined;
  } catch {
    return false;
  }
  return Boolean(
    gateway?.threeDSecureLinkageProven === true &&
      gateway.route.live === route.live &&
      gateway.route.orgId === route.orgId &&
      gateway.route.accountId === route.accountId &&
      gateway.route.paymentProvider === "braintree" &&
      gateway.route.merchantAccountId === route.merchantAccountId,
  );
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
  const pendingRuns: PendingFunctionRun[] = [];
  try {
    const preview = await previewCart(db, orgId, async tx => {
      const { credentials, cart } = await read(tx);
      const express = { ...selection, cartVersion: cart.version };
      const result = await prepare(tx, credentials.token, sha256(credentials.key), new Date(), orgId, deps.settlementCurrency,
        { preview: true, express, liveQuote, paypalWallets: deps.paypalWallets }, pendingRuns, deps.shippingCountries, deps.tax).catch(mapRefusal);
      if (result.kind !== "preview") throw new CheckoutRefused("unavailable", "Review the cart before paying.");
      return result;
    });
    return await withOrg(orgId, () => preview.finish(db));
  } finally {
    await recordFunctionRuns(db, pendingRuns, { metadataOnly: true });
  }
}

/** No gateway, carrier or supersession. The caller owns the transaction and has locked the buyer and cart. */
export async function prepareStorefrontFree(
  tx: Tx, ctx: Pick<Ctx, "orgId" | "language" | "country">, token: string, key: string, currency: string,
  pendingRuns: PendingFunctionRun[], step: StorefrontStep,
) {
  const storefrontFree = { currency, step, language: ctx.language, country: ctx.country };
  const result = await prepare(tx, token, sha256(key), new Date(), ctx.orgId, undefined, { storefrontFree }, pendingRuns).catch(mapRefusal);
  if (result.kind !== "created") throw new CheckoutRefused("in_progress", "Review the cart before submitting it again.");
  return result;
}

const ZERO_DUE_DRIFT_MESSAGE = "Your order details changed. Please review your checkout again before placing your order.";

type PreparedStep =
  | { kind: "created"; checkout: Created }
  | { kind: "paid"; orgId: string; sessionId: string }
  | { kind: "review"; checkout: Created };

type ZeroDueReviewInput = {
  priced: Created;
  taxProvider: string;
  taxMode: Created["taxMode"];
  totalMinor: bigint;
  tenderPlan: ZeroDueTenderPlan | null;
  zeroDueOnly: boolean;
  buyerEmail: string | null;
  shipping: boolean;
  deliveryAddress: DeliveryAddress | null;
};

type ZeroDueReviewDecision =
  | { kind: "review"; checkout: Created }
  | { kind: "review_needs_tax"; checkout: Created }
  | { kind: "proceed" };

function classifyZeroDueReview(args: ZeroDueReviewInput): ZeroDueReviewDecision {
  const { priced, taxProvider, taxMode, totalMinor, tenderPlan, zeroDueOnly, buyerEmail, shipping, deliveryAddress } = args;
  if (zeroDueOnly) {
    if (!tenderPlan || taxProvider !== "none" || taxMode !== "none" || tenderPlan.remainingMinor > 0n) {
      throw new CheckoutNotConfigured();
    }
    requireFreeOrderDetails({ buyerEmail, shipping, deliveryAddress });
    return {
      kind: "review",
      checkout: {
        ...priced,
        taxMinor: 0n,
        giftCardMinor: tenderPlan.giftCardMinor,
        storeCreditMinor: tenderPlan.storeCreditMinor,
        giftCardTenders: tenderPlan.giftCardTenders,
      },
    };
  }
  if (!tenderPlan || tenderPlan.remainingMinor > 0n) return { kind: "proceed" };
  if (totalMinor === 0n) {
    requireFreeOrderDetails({ buyerEmail, shipping, deliveryAddress });
    return {
      kind: "review",
      checkout: { ...priced, taxMinor: 0n, giftCardMinor: 0n, storeCreditMinor: 0n, giftCardTenders: [] },
    };
  }
  if (taxProvider === "none" && taxMode === "none") {
    if (tenderPlan.storeCreditMinor > 0n) {
      requireFreeOrderDetails({ buyerEmail, shipping, deliveryAddress });
      return {
        kind: "review",
        checkout: {
          ...priced,
          taxMinor: 0n,
          giftCardMinor: tenderPlan.giftCardMinor,
          storeCreditMinor: tenderPlan.storeCreditMinor,
          giftCardTenders: tenderPlan.giftCardTenders,
        },
      };
    }
    if (hasFreeOrderDetails({ buyerEmail, shipping, deliveryAddress })) {
      return {
        kind: "review",
        checkout: {
          ...priced,
          taxMinor: 0n,
          giftCardMinor: tenderPlan.giftCardMinor,
          storeCreditMinor: 0n,
          giftCardTenders: tenderPlan.giftCardTenders,
        },
      };
    }
    return { kind: "proceed" };
  }
  if (tenderPlan.storeCreditMinor > 0n) {
    requireFreeOrderDetails({ buyerEmail, shipping, deliveryAddress });
    return { kind: "review_needs_tax", checkout: priced };
  }
  if (hasFreeOrderDetails({ buyerEmail, shipping, deliveryAddress })) {
    return { kind: "review_needs_tax", checkout: priced };
  }
  return { kind: "proceed" };
}

async function quoteZeroDueReviewWithTax(
  deps: Pick<CheckoutDeps, "stripe" | "settlementCurrency" | "tax">,
  checkout: Created,
): Promise<{ kind: "review"; checkout: Created } | null> {
  const estimate: Created = { ...checkout, lines: checkout.lines.map((line) => ({ ...line })) };
  const quoted = await quoteTender(null, deps.stripe, estimate, deps.settlementCurrency, deps.tax);
  const byKey = new Map((estimate.giftCards ?? []).map((card) => [card.applicationKey, card]));
  estimate.giftCardTenders = quoted.amounts.map((a) => ({
    id: a.id,
    applicationKey: a.applicationKey,
    ...(byKey.get(a.applicationKey)?.lastCharacters ? { lastCharacters: byKey.get(a.applicationKey)!.lastCharacters } : {}),
    amountMinor: a.amount,
  }));
  const covered = sumMinor([estimate.giftCardMinor ?? 0n, estimate.storeCreditMinor ?? 0n]);
  return covered === estimate.totalMinor ? { kind: "review", checkout: estimate } : null;
}

async function runPrepareCheckout(
  db: Db,
  deps: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode" | "stripe" | "tax" | "paymentsShop" | "settlementCurrency" | "shippingCountries" | "liveRates">,
  token: string,
  key: string,
  opts: PrepareOptions = {},
  now = () => new Date(),
): Promise<PreparedStep> {
  // Discount function runs are logged after the pricing transaction, whether it committed or not.
  const pendingRuns: PendingFunctionRun[] = [];
  const keyHash = sha256(key);
  // Asked with no transaction open: no connection or lock waits on a carrier.
  const orgId = opts.agentSource || opts.selectedShippingOptionId ? undefined : deps.paymentsShop ?? orgInScope();
  const { liveQuote, tipping } = await checkoutQuoteInputs(db, orgId, deps.liveRates, token, keyHash, now());
  const inputs: PrepareInputs = {
    ...opts,
    liveQuote,
    tipping,
    canCapture: (route, currency) => canCapturePayment(db, deps, route, currency),
    hasProvenBraintree3ds: (route, currency) => braintreeRouteHasProven3ds(db, deps, route, currency),
    stripeAccount: deps.stripeAccount,
    stripeLiveAllowed: deps.stripeLiveAllowed,
    stripeLivemode: deps.stripeLivemode,
  };
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const runStart = pendingRuns.length;
      const step = await withTx(db, (tx) => prepare(tx, token, keyHash, now(), deps.paymentsShop, deps.settlementCurrency, inputs, pendingRuns, deps.shippingCountries, deps.tax)).catch(mapRefusal);
      if (step.kind === "preview") throw new Error("Unexpected checkout preview");
      if (step.kind === "review") return step;
      if (step.kind === "review_landed") {
        const landedReview = await withOrg(step.orgId, () => step.finish(db));
        const decision = classifyZeroDueReview(landedReview);
        if (decision.kind === "review") return decision;
        if (decision.kind === "review_needs_tax") {
          const reviewed = await quoteZeroDueReviewWithTax(deps, decision.checkout);
          if (reviewed) return reviewed;
        }
        inputs.reviewZeroDue = false;
        continue;
      }
      if (step.kind === "review_needs_tax") {
        const reviewed = await quoteZeroDueReviewWithTax(deps, step.checkout);
        if (reviewed) return reviewed;
        inputs.reviewZeroDue = false;
        continue;
      }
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
      // Reserving the cart advanced its revision once. Only runs from this
      // committed attempt may follow that change. A subsequent clear still wins.
      for (const run of pendingRuns.slice(runStart)) {
        if (run.cartBuyer?.version !== undefined) {
          run.cartBuyer = { ...run.cartBuyer, version: run.cartBuyer.version + 1 };
        }
      }
      return { kind: "created", checkout: step };
    }
    throw new CheckoutRefused("in_progress", "This cart is being checked out by another request.");
  } finally {
    await recordFunctionRuns(db, pendingRuns);
  }
}

export async function prepareCheckout(
  db: Db,
  deps: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode" | "stripe" | "tax" | "paymentsShop" | "settlementCurrency" | "shippingCountries" | "liveRates">,
  token: string,
  key: string,
  opts: PrepareOptions = {},
  now = () => new Date(),
): Promise<{ kind: "created"; checkout: Created } | { kind: "paid"; orgId: string; sessionId: string }> {
  const result = await runPrepareCheckout(db, deps, token, key, { ...opts, reviewZeroDue: false }, now);
  if (result.kind === "review") throw new Error("Unexpected checkout review");
  return result;
}

export async function prepareCheckoutOrReview(
  db: Db,
  deps: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripeAccount" | "stripeLiveAllowed" | "stripeLivemode" | "stripe" | "tax" | "paymentsShop" | "settlementCurrency" | "shippingCountries" | "liveRates">,
  token: string,
  key: string,
  opts: PrepareOptions = {},
  now = () => new Date(),
): Promise<PreparedStep> {
  return await runPrepareCheckout(db, deps, token, key, opts, now);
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
  "paymentProvider", "providerAccountId", "merchantAccountId", "taxProvider", "taxAccountId", "giftDeliveryAddress", "checkoutHandle", "paymentSelection",
  "fraudProvider", "fraudAccountId",
  "orgId", "id", "cartId", "cartVersion", "status", "currency", "subtotalMinor", "discountMinor", "shippingMinor", "taxMinor", "totalMinor", "tipMinor",
  "discountCodes", "note", "attributes", "lines", "expiresAt", "shippingOptions", "taxExemptCustomerId", "storeCreditCustomerId", "taxMode", "mode",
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
    ${paymentRoutesSql(sql`$1`)} as routes,
    coalesce((select json_agg(json_build_object(
      'id', r.id, 'priority', r.priority, 'currency', r.currency, 'country', r.shipping_country,
      'min', r.min_total_minor::text, 'max', r.max_total_minor::text,
      'primary', r.merchant_account_id, 'refuse', r.on_inactive_target = 'refuse',
      'fallbacks', array(select f.merchant_account_id from base.cm__payment_routing_fallbacks f
        where f.org_id = r.org_id and f.rule_id = r.id order by f.position)))
      from base.cm__payment_routing_rules r
      where ${activeCheckoutRuleWhereSql(sql`$1`)}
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

const openCheckoutColumns = sql`id, payment_provider as "paymentProvider", provider_account_id as "providerAccountId", merchant_account_id as "merchantAccountId",
      ${checkoutSession.stripeSessionId} as "stripeSessionId",
      created_at as "createdAt"`;
const lockOpenCheckout = prepared<[orgId: string, cartId: string], CheckoutRoute & { id: string; stripeSessionId: string | null; createdAt: string }>(
  "checkout_open", sql`
    select ${openCheckoutColumns}
    from base.cm__checkouts where org_id = $1 and cart_id = $2 and status = 'open' for update`);
const readOpenCheckout = prepared<[orgId: string, cartId: string], CheckoutRoute & { id: string; stripeSessionId: string | null; createdAt: string }>(
  "checkout_open_read", sql`
    select ${openCheckoutColumns}
    from base.cm__checkouts where org_id = $1 and cart_id = $2 and status = 'open'`);

async function prepare(tx: Tx, token: string, keyHash: string, now: Date, paymentsShop?: string, settlement?: string, opts: PrepareInputs = {}, pendingRuns?: PendingFunctionRun[], shippingCountries?: string[], tax?: CheckoutDeps["tax"]): Promise<Created | Preview | Superseded | { kind: "gift_card_removed" } | { kind: "review"; checkout: Created } | { kind: "review_needs_tax"; checkout: Created } | { kind: "review_landed"; orgId: string; finish: (db: Db) => Promise<ZeroDueReviewInput> }> {
  const candidates = await checkoutCandidates(tx, token, keyHash);
  const found = candidates.length === 1 ? candidates[0] : candidates.find(cart => cart.orgId === paymentsShop);
  if (!found) {
    if (opts.zeroDueOnly) throw new CheckoutNotConfigured();
    throw new CheckoutRefused("not_found", "This checkout link is not valid.");
  }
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
  if (cart.expiresAt && cart.expiresAt <= now) throw new CheckoutRefused("unavailable", "This checkout session has expired.");
  // The cart prices in the market that serves its country now. One that was made in a market since disabled is moved to the market that serves
  // it today, and saved, before anything below reads its currency.
  const [policy] = await checkoutPolicy(tx, orgId, cart.id, now);
  // The shop's markets and each rate, read once for this checkout: the cart's market, its prices and Stripe's countries all come from them.
  const markets = unpackMarkets(policy.markets);
  const rates = rateMemo(policy.currency, policy.rates);
  // Buy links and reorders have no country hint. Resolve their checkout locally without persisting a buyer choice.
  if (!cart.deliveryAddress?.countryCode && !cart.buyerCountry) cart.buyerCountry = policy.country;
  if (unmatchedCountry(markets, cart.deliveryAddress?.countryCode || cart.buyerCountry)) {
    throw new CheckoutRefused("unavailable", "Choose a country served by this shop to check out.");
  }
  if (await applyCartMarket(tx, orgId, cart, policy.currency, markets, rates)) await tx.update(carts).set({ currency: cart.currency, marketId: cart.marketId, updatedAt: now }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
  // Settings > Customer accounts, "required": only a signed-in customer checks out. The cart says so (verifiedCustomerId) once the customer's access token was given.
  if ((policy.accounts ?? accountDefaults.customerAccounts) === "REQUIRED" && !(await signedIn(tx, orgId, cart, now))) {
    throw new CheckoutRefused("login_required", "Sign in to your account to check out.");
  }
  // Refuse before any write: nothing is held, counted or sent to Stripe for a currency this checkout cannot price exactly.
  if (!supportsCheckoutCurrency(cart.currency)) throw new CheckoutRefused("unavailable", `Checkout does not support ${cart.currency} yet.`);

  if (opts.express && cart.version !== opts.express.cartVersion) throw new CheckoutRefused("in_progress", "The cart changed.");
  const [open] = opts.preview ? await readOpenCheckout(tx, orgId, cart.id) : await lockOpenCheckout(tx, orgId, cart.id);
  if (open && opts.preview && !await releaseCheckout(tx, orgId, open.id, open))
    throw new CheckoutRefused("in_progress", "Payment is being checked.");
  if (open && !opts.preview) return { kind: "superseded", route: open, orgId, checkoutId: open.id, stripeSessionId: open.stripeSessionId, createdAt: new Date(open.createdAt) };

  const { lines, variants: variantRows } = await loadCheckoutItems(tx, orgId, cart.id);
  if (!lines.length) {
    if (opts.zeroDueOnly) throw new CheckoutNotConfigured();
    throw new CheckoutRefused("empty_cart", "Your cart is empty.");
  }
  const byId = new Map(variantRows.map((v) => [v.id, v]));
  // The stored row of every discount the engine is given (the cart's codes and the shop's automatic ones), as read for pricing it.
  const discountRows = new Map<string, DiscountRow>();
  const discounts = await loadDiscounts(tx, orgId, cart.discountCodes, discountRows);
  const inputs = await loadPricingInputs(tx, orgId, cart, now, variantRows.map((v) => v.id), now, { markets, rates, discountRows, paymentCustomizations: true });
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
  const loaded = await loadPlans(tx, orgId, planIdsOf(lines));
  // A plan must still be offered on the line's variant, and one Stripe subscription has one billing interval.
  const offered = await offeredOn(tx, orgId, [...loaded.values()].map((p) => p.group.id), lines.map((l) => l.variantId));
  if (lines.some((l) => l.sellingPlanId && !offered.has(`${loaded.get(l.sellingPlanId)?.group.id}:${l.variantId}`))) {
    throw new CheckoutRefused("unavailable", "An item in your cart is no longer offered with its subscription plan.");
  }
  // `plans` are the subscription plans (a Stripe subscription); a pre-order or try-before-you-buy plan (db/0895) is bought once, its deposit charged
  // now and its balance later, so its checkout is a payment. The two do not mix in one checkout, and one checkout collects one balance.
  const plans = new Map([...loaded].filter(([, p]) => !termsOf(p.plan)));
  const deferredTerms = [...loaded.values()].flatMap((p) => termsOf(p.plan) ?? []);
  const deferred = deferredTerms.length > 0;
  if (deferred && plans.size) throw new CheckoutRefused("unavailable", "Subscriptions and pre-orders have to be bought separately.");
  if (new Set(deferredTerms.map(scheduleKey)).size > 1) throw new CheckoutRefused("unavailable", "Pre-orders with different release terms have to be bought separately.");
  const intervals = new Set([...plans.values()].map(({ plan }) => `${plan.billingInterval}/${plan.billingIntervalCount}/${plan.trialDays}`));
  if (intervals.size > 1) throw new CheckoutRefused("unavailable", "Subscriptions that bill on different schedules have to be bought separately.");
  // A subscription in a market is sold, billed and renewed in the market's currency: its lines are priced here as the cart and the Storefront API's
  // sellingPlanAllocations price them (cart.ts priceSnapshot, markets/apply.ts presentPlan), the session and the contract take those amounts, and each
  // renewal's order records its shop-currency amounts at the rate of its invoice's date (subscriptions/webhooks.ts renewalTerms).
  // The page's picks of a rate per shipment price this checkout; the cart keeps its own.
  const picks: DeliverySelection | null = opts.shipmentRates ? { ...cart.selectedDeliveryOptions, ...opts.shipmentRates } : cart.selectedDeliveryOptions;
  // The cart's newest live agent session (checkoutPolicy), unless the caller is that agent.
  const agentRow = !opts.agentSource && policy.agent ? unpackRow(AGENT_FIELDS, policy.agent) : undefined;
  const agentSource = opts.agentSource ?? agentRow?.protocol ?? null;
  const agentProfileUrl = opts.agentProfileUrl ?? agentRow?.agentProfileUrl ?? null;
  const chosenShippingId = opts.express?.rateId ?? (plans.size ? opts.subscriptionShippingRateId : null) ?? opts.selectedShippingOptionId ?? agentRow?.selectedShippingOptionId
    ?? picks?.[ONE_GROUP] ?? null;
  // Price the rate the buyer requested, including rate-specific discounts and gift card tender.
  const selections = withShippingOption(picks, chosenShippingId);
  const pricedCart = selections === cart.selectedDeliveryOptions ? cart : { ...cart, selectedDeliveryOptions: selections };
  const baseSnapshot = await transformSnapshot(tx, orgId, priceSnapshot(pricedCart, lines, byId, discounts, inputs, now, loaded));
  pendingRuns?.push(...baseSnapshot.transformRuns);
  if (baseSnapshot.transformBlocked) throw new CheckoutRefused("unavailable", "A cart transformation failed. Review your cart and try again.");
  // Live carrier rates (shipping.rateProvider), quoted before this transaction (src/checkout/live-quote.ts): they replace the shop's zones only for
  // the cart they were quoted for, and only where the shop's own shipping (every profile in the cart) ships it. A cart changed since, or one its
  // profiles do not ship to the address, keeps the shop's own rates; pickup and local delivery stay offered beside the carrier's.
  if (opts.liveQuote) {
    const reason = opts.liveQuote.fingerprint !== quoteFingerprint(baseSnapshot) ? "cart_changed" : !ownShippingCovers(baseSnapshot.pricing.engine.shipping) ? "not_covered" : null;
    if (reason) logger.info("shipping.live_rates_unused", { orgId, reason });
    else {
      inputs.shipping = { zones: [opts.liveQuote.zone], pickup: inputs.shipping.pickup, fallbackFlatMinor: inputs.shipping.fallbackFlatMinor };
      baseSnapshot.priceContext.shipping = presentInputs(inputs, inputs.presentment).shipping;
      baseSnapshot.pricing = priceCart(baseSnapshot.priceLines, baseSnapshot.discounts, cart.currency, baseSnapshot.priceContext);
    }
  }
  const { entries } = baseSnapshot;
  let pricing = baseSnapshot.pricing;
  if (inputs.functions.length > 0) {
    const appliedFunctions = await applySnapshotDiscountFunctions(orgId, baseSnapshot, opts.storefrontFree);
    pendingRuns?.push(...appliedFunctions.runs);
    pricing = appliedFunctions.pricing;
  }
  // Re-check the locked checkout's own pricing inputs. A saved free method never authorizes
  // a charge, a future balance, a gift card, store credit, a shipment or a provider quote.
  if (opts.storefrontFree && (cart.currency !== opts.storefrontFree.currency || policy.agent ||
      cart.freePaymentVersion !== cart.version || !acceptsFreePayment(baseSnapshot, pricing.totalMinor))) {
    throw new CheckoutRefused("payments_unavailable", "Review the total and continue in checkout.");
  }
  // A subscription is paid by its invoices, and a gift card pays one payment: the two do not mix (Shopify refuses gift cards for subscriptions too).
  // Refuse before anything is held, counted or sent to Stripe.
  if (pricing.giftCardMinor > 0n && plans.size) throw new CheckoutRefused("unavailable", "Gift cards cannot pay for a subscription. Remove the gift card from your cart to continue.");
  // A deposit's balance is charged later to the card the checkout saves: a gift card would pay part of one payment and none of the other.
  if (pricing.giftCardMinor > 0n && deferred) throw new CheckoutRefused("unavailable", "Gift cards cannot pay for a pre-order. Remove the gift card from your cart to continue.");
  // Every discount that took something off: a code or an automatic one. Only codes are counted against a usage limit.
  // Each one's stored row is the one read to price it (a function's discount has none), in the order of the shop's rows (org_id, id).
  const applied = pricing.applications.filter((a) => a.applicable && a.id && (a.class !== "shipping" || a.shippingAmountMinor > 0n));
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
  const snapshot: SnapshotLine[] = entries.map(({ line, variant, plan }, index) => {
    const cost = pricing.lines[index];
    if (cost?.id !== line.id) throw new Error("Checkout prices do not match the cart lines");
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
      ...(variant.discountable && (line.discountable ?? true) ? {} : { discountable: false }),
      taxable: variant.taxable,
      ...taxCodeOf(effectiveStripeTaxCode({ taxable: variant.taxable, taxCode: variant.taxCode })),
      ...(line.transform?.components ? { components: line.transform.components } : bundled.has(variant.id) ? { components: bundled.get(variant.id) } : {}),
      ...(plan ? deferredPlanOf(plan, inputs.presentment) ?? { sellingPlan: subscriptionPlanOf(plan) } : {}),
      discountsApplying: (variant.isGiftCard || !variant.discountable || !(line.discountable ?? true)) ? []
        : appliedRows.filter((r) => r.kind !== "buy_x_get_y" && (r.appliesTo === "all" || (r.appliesTo === "products" && r.productIds.includes(variant.productId))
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
    // Stripe shows at most five options and selects the first; honor the agent's selected option when valid. A cart that ships in two or more
    // shipments, or has more rates than Stripe shows (SHIP-14), is picked on Archway's page instead. A split cart's options are the one rate its
    // shipments' picks add up to and the pickup and local delivery beside it, so Stripe keeps all of them; a cart of more rates than Stripe shows
    // is given the one rate picked on the page.
    const preferredId = chosenShippingId && ship.options.some((o) => o.id === chosenShippingId) ? chosenShippingId : ship.selectedId;
    const shipments = shipmentsOf(pricing, preferredId, snapshot.flatMap((l) => (l.requiresShipping ? [l.lineId] : [])), Boolean(opts.pickOnPage));
    const sorted = [...ship.options].sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId));
    const options = sorted.slice(0, shipments && !pricing.deliveryGroups ? 1 : STRIPE_SHIPPING_OPTIONS);
    const zone = (pricing.resolvedShipping ?? inputs.shipping)?.zones?.find((z) => z.rates.some((r) => options.some((o) => o.id === r.id)));
    const marketId = frozenTerms(cart.marketId, inputs.presentment, inputs.taxInclusive).marketId;
    const destinations = await shippingDestinations(tx, orgId, { zone, shippingCountries, shopCountry: inputs.shopCountry, marketId }, markets);
    shipTo = destinations.shipTo;
    if (opts.express && !shipTo.includes(inputs.destination.country)) throw new CheckoutRefused("shipping_option_changed", "Shipping is unavailable.");
    if (!shipTo.length) throw new CheckoutRefused("unavailable", `We do not ship to ${inputs.destination.country}.`);
    offer = {
      destination: { country: inputs.destination.country, region: inputs.destination.region ?? null },
      countries: destinations.zoneCountries,
      regions: zone?.regions ?? [],
      options: options.map((o) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.discountedMinor.toString(), listMinor: o.amountMinor.toString() })),
      ...(shipments ? { shipments, selectedShipmentRates: Object.fromEntries(shipments.map((m) => [m.groupKey, m.selectedRateId])) } : {}),
      discounts: [
        ...applied.filter((a) => a.shippingAmountMinor > 0n)
          .map((a) => ({ discountCodeId: a.id!, code: a.code ?? a.title, title: a.title, amountMinor: a.shippingAmountMinor.toString() })),
        // A delivery discount function's discount has no stored row: the order records it by its message (orders.ts).
        ...pricing.applications.filter((a) => a.applicable && a.functionId && a.class === "shipping" && a.shippingAmountMinor > 0n)
          .map((a) => ({
            discountCodeId: null, functionId: a.functionId!, code: a.title || "Discount", title: a.title, amountMinor: a.shippingAmountMinor.toString(),
            kind: a.kind === "percentage" ? "percentage" as const : "fixed_amount" as const,
            percentOff: a.value?.kind === "percentage" ? (a.value.basisPoints / 100).toFixed(2) : null,
          })),
      ],
    };
    shippingMinor = options[0]?.discountedMinor ?? 0n;
  }
  const tipping = plans.size || deferred ? undefined : opts.preview ? opts.express?.tipping : opts.tipping;
  const tipSelection = normalizeTipSelection(opts.express ? opts.express.tip : opts.tip);
  const tipMinor = calculateTip(tipping, subtractMinor(pricing.subtotalMinor, pricing.discountMinor), tipSelection);
  const baseTotal = pricing.subtotalMinor - pricing.discountMinor + shippingMinor;
  const sessionExpiresAt = new Date(now.getTime() + SESSION_MINUTES * 60_000);
  const expiresAt = new Date(sessionExpiresAt.getTime() + HOLD_MARGIN_MINUTES * 60_000);

  const candidate = shipping && policy.landedCostAccountId;
  const checkoutId = randomUUIDv7();
  const sessionHandle = opts.confirmZeroDue?.checkoutHandle ?? randomBytes(32).toString("hex");
  const giftBalance = sumMinor(inputs.giftCards.map(card => card.balanceMinor));
  // Store credit is only ever loaded for a verified signed-in customer on a non-subscription cart (zero queries on guest checkouts).
  const storeCreditCustomerId = inputs.verifiedCustomer && cart.verifiedSessionId && !plans.size && !deferred ? inputs.verifiedCustomer.id : null;
  const storeCreditAvailableMinor = storeCreditCustomerId ? await availableStoreCreditMinor(tx, orgId, storeCreditCustomerId, cart.currency, now) : 0n;
  const useStoreCredit = Boolean(cart.useStoreCredit && storeCreditAvailableMinor > 0n);
  const tenderBalance = sumMinor([giftBalance, useStoreCredit ? storeCreditAvailableMinor : 0n]);
  let captureMethod = policy.hasAccounts && !plans.size && !deferred && !opts.agentSource && baseTotal > tenderBalance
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
    shippingOptions: offer, taxExemptCustomerId: inputs.taxExemptCustomerId, storeCreditCustomerId: useStoreCredit ? storeCreditCustomerId : null,
    taxMode: "none" as const, mode: plans.size ? "subscription" as const : "payment" as const,
    agentSource, agentProfileUrl, createdAt: now, ...frozenTerms(cart.marketId, inputs.presentment, inputs.taxInclusive),
  };
  async function reserve() {
    const sortedCodes = codeRows.map((r) => r.code).sort();
    const wanted = stockDemand(snapshot, byId);
    if (!wanted.size) {
      // The cart row is already locked FOR UPDATE; mark it before touching shared discount-code rows to shorten their lock hold.
      await tx.update(carts).set({ status: "checking_out", version: sql`${carts.version} + 1` })
        .where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
      for (const code of sortedCodes) {
        if (!(await countCodeUse(tx, orgId, code, 1, checkoutId))) throw new CheckoutRefused("discount_unavailable", "A discount code in your cart has reached its usage limit.");
      }
      return;
    }
    await reserveStock(tx, orgId, cart.id, checkoutId, expiresAt, wanted, sortedCodes);
  }
  const giftCardLinesMinor = sumMinor(entries.flatMap(({ variant }, index) => variant.isGiftCard ? [pricing.lines[index].totalMinor] : []));
  async function price(db: Db, landed: Awaited<ReturnType<typeof prepareLandedCost>>) {
    const ddp = landed.landedCostMode === "ddp";
    if (ddp && plans.size) throw new CheckoutRefused("landed_cost_unavailable", "Duties cannot be calculated for recurring shipments.");
    if (ddp && deferred) throw new CheckoutRefused("landed_cost_unavailable", "Duties cannot be collected on a pre-order yet.");
    if (!ddp && incompatibleTax) throw new CheckoutRefused("unavailable", "Subscriptions with tax-inclusive prices are not available with Stripe Tax yet.");
    const taxProvider = ddp ? "none" : checkoutTaxProvider(policy.taxProvider, inputs.taxMode, tax);
    const taxMode = inputs.taxExemptCustomerId || taxProvider === "none" ? "none" : taxProvider === "stripe_tax" ? "stripe_tax" : inputs.taxMode;
    if (opts.zeroDueOnly && (taxProvider !== "none" || taxMode !== "none")) throw new CheckoutNotConfigured();
    // A deposit is part of a line: the tax of a line charged in two payments is not split yet, so calculated tax and pre-orders do not mix.
    if (deferred && taxMode !== "none") throw new CheckoutRefused("unavailable", "Pre-orders are not available with calculated tax yet.");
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
      captureMethod, ...landed, ...(tipping?.tippingEnabled && { tipping, tipMinor, ...(tipSelection ? { tipSelection } : {}) }), ...(policy.fraudRoute && { fraudProvider: policy.fraudRoute.provider }), kind: "created", taxRoute, orgId, cartId: cart.id, checkoutId, currency: cart.currency, buyerEmail: cart.buyerEmail,
      shippingPhone, formSettings: { emailMarketingLabel, emailMarketingPreselectCountries, fullNameRequirement, companyField, addressLine2Field },
      subtotalMinor: pricing.subtotalMinor, discountMinor: pricing.discountMinor, shippingMinor, totalMinor, discountCodes: codeRows.map((r) => r.code),
      ...(opts.express && inputs.functions.some((fn) => fn.deliveryCustomization) && { deliveryOptionOrder: ship.options.map((o) => o.id) }),
      shipping, offer, shipTo, giftCards: inputs.giftCards, attributes: cart.attributes,
      ...(storeCreditCustomerId && storeCreditAvailableMinor > 0n ? { storeCreditCustomerId, storeCreditAvailableMinor, useStoreCredit } : {}),
      giftCardLinesMinor,
      deliveryAddress: cart.deliveryAddress?.address1 && cart.deliveryAddress.city ? cart.deliveryAddress : null, taxMode, taxesIncluded: inputs.taxInclusive, mode: plans.size ? "subscription" : "payment", shopCountry: inputs.shopCountry, cartVersion: cart.version, agentSource, agentProfileUrl, successUrl: cart.successUrl, cancelUrl: cart.cancelUrl, lines: landed.landedCostMode === "ddp" ? landed.lines : snapshot, expiresAt: sessionExpiresAt,
    };
    if (plans.size > 0) {
      const subPlan = planSubscriptionDiscounts({
        lines: priced.lines,
        discountMinor: priced.discountMinor,
        discountCodes: priced.discountCodes,
        shippingMinor: priced.shippingMinor,
        stripeTax: taxMode === "stripe_tax",
      });
      if (subPlan.kind === "refused") throw new CheckoutRefused("discount_unavailable", subPlan.message);
    }
    return { priced, taxProvider, taxMode, totalMinor, taxRoute, ddp };
  }
  // Only the final route can tell an app which instruments and placements it can customize.
  // A preview uses the requested provider but does not persist the checkout or run logs.
  async function validateCheckout(checkoutTotalMinor: bigint) {
    if (!inputs.functions.some(fn => fn.validation)) return;
    // Previews can be retried. Recheck the locked, repriced cart at the final handoff
    // before starting a payment, even when the buyer skipped the interactive flow.
    const { errors, runs } = await applyCartValidations({
      ...functionInputs(orgId, baseSnapshot), pricing, checkoutTotalMinor,
      step: opts.storefrontFree?.step ?? (opts.preview ? "CHECKOUT_INTERACTION" : "CHECKOUT_COMPLETION"),
      language: opts.storefrontFree?.language, country: opts.storefrontFree?.country,
    });
    pendingRuns?.push(...runs);
    if (errors.length) throw new CheckoutRefused("cart_validation_failed", errors[0].message, errors);
  }
  async function customizePayments(priced: Created, provider: Route["paymentProvider"]) {
    if (!inputs.functions.length) return;
    const registered = inputs.functions.some(fn => fn.paymentCustomization);
    const customized = await applyPaymentCustomizations({
      orgId, cart, entries, pricing, priceContext: baseSnapshot.priceContext, functions: inputs.functions, verifiedCustomer: inputs.verifiedCustomer,
      presentmentCurrencyRate: inputs.presentment?.rateText ?? "1.0", shopTimeZone: inputs.shopTimeZone,
      checkoutTotalMinor: priced.totalMinor,
      appMethods: registered ? providerMethods(provider, priced.currency, priced.shopCountry, captureMethod, opts.paypalWallets, opts.express?.wallets) : undefined,
    });
    pendingRuns?.push(...customized.runs);
    if (!customized.methods) return;
    const wallet = opts.express?.wallet;
    if (wallet && registered && !customized.methods.some(method => wallet === "fastlane"
      ? method.key === "card" : method.key === wallet && method.placements?.includes("ACCELERATED_CHECKOUT"))) {
      throw new CheckoutRefused("wallet_unavailable", "This wallet is unavailable for this checkout.");
    }
    priced.paymentCatalog = registered ? "provider" : "merchant";
    priced.paymentMethods = customized.methods;
  }
  if (opts.preview) {
    const quote = candidate ? await previewLandedCost(tx, { ...initial, giftDeliveryAddress: cart.deliveryAddress, landedCostMode: null },
      candidate, inputs.shopCountry, await previewLocations(tx, orgId, stockDemand(snapshot, byId))) : null;
    return { kind: "preview", finish: async db => {
      const { priced } = await price(db, quote ? await quote(db) : { landedCostMode: null });
      await validateCheckout(priced.totalMinor);
      if (opts.express) await customizePayments(priced, opts.express.provider);
      return { ...priced, deliveryAddress: cart.deliveryAddress };
    } };
  }
  const zeroDueOnly = opts.zeroDueOnly === true;
  const confirmZeroDue = opts.confirmZeroDue;
  const baseTenderPlan = candidate && !plans.size && !deferred
    ? planZeroDueTenders({
      totalMinor: sumMinor([baseTotal, tipMinor]),
      giftCardLinesMinor,
      giftCards: inputs.giftCards,
      useStoreCredit,
      storeCreditCustomerId,
      storeCreditAvailableMinor,
    })
    : null;
  if (opts.reviewZeroDue && candidate && baseTenderPlan && baseTenderPlan.remainingMinor === 0n) {
    const planned = await previewLocations(tx, orgId, stockDemand(snapshot, byId));
    const quote = await previewLandedCost(tx, { ...initial, giftDeliveryAddress: cart.deliveryAddress, landedCostMode: null },
      candidate, inputs.shopCountry, planned);
    return {
      kind: "review_landed",
      orgId,
      finish: async (db: Db) => {
        const { priced, taxProvider, taxMode, totalMinor, ddp } = await price(db, await quote(db));
        await validateCheckout(totalMinor);
        const tenderPlan = !plans.size && !deferred && !ddp ? planZeroDueTenders(priced) : null;
        return { priced, taxProvider, taxMode, totalMinor, tenderPlan, zeroDueOnly, buyerEmail: cart.buyerEmail, shipping, deliveryAddress: cart.deliveryAddress };
      },
    };
  }
  if (confirmZeroDue && cart.version !== confirmZeroDue.cartVersion) {
    throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
  }
  if (candidate) {
    if (zeroDueOnly && (!baseTenderPlan || baseTenderPlan.remainingMinor > 0n)) throw new CheckoutNotConfigured();
    await insertCheckout(tx, ...checkoutInsert.bind(initial));
    await reserve();
  }
  const landed = candidate ? await prepareLandedCost(tx, orgId, checkoutId, candidate, inputs.shopCountry, cart.deliveryAddress) : { landedCostMode: null };
  const { priced, taxProvider, taxMode, totalMinor, taxRoute, ddp } = await price(tx, landed);
  await validateCheckout(totalMinor);
  // Validate the final price before consulting any live gateway or merchant route.
  const storefrontFree = opts.storefrontFree !== undefined;
  if (storefrontFree && (totalMinor !== 0n || shipping || taxMode !== "none")) {
    throw new CheckoutRefused("payments_unavailable", "Continue in checkout.");
  }
  const tenderPlan = !plans.size && !deferred && !ddp ? planZeroDueTenders(priced) : null;
  if (opts.reviewZeroDue) {
    const decision = classifyZeroDueReview({
      priced,
      taxProvider,
      taxMode,
      totalMinor,
      tenderPlan,
      zeroDueOnly,
      buyerEmail: cart.buyerEmail,
      shipping,
      deliveryAddress: cart.deliveryAddress,
    });
    if (decision.kind !== "proceed") {
      await previewLocations(tx, orgId, stockDemand(snapshot, byId));
      return decision;
    }
  }
  if (confirmZeroDue) {
    if (cart.version !== confirmZeroDue.cartVersion) {
      throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
    }
    if (zeroDueOnly && (ddp || taxProvider !== "none" || taxMode !== "none")) {
      throw new CheckoutNotConfigured();
    }
    if (!tenderPlan) {
      throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
    }
    requireFreeOrderDetails({ buyerEmail: cart.buyerEmail, shipping, deliveryAddress: cart.deliveryAddress });
    if (taxProvider === "none" && taxMode === "none") {
      if (tenderPlan.remainingMinor > 0n) {
        throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
      }
      const previewed: Created = {
        ...priced,
        taxMinor: 0n,
        giftCardMinor: tenderPlan.giftCardMinor,
        storeCreditMinor: tenderPlan.storeCreditMinor,
        giftCardTenders: tenderPlan.giftCardTenders,
      };
      const digest = zeroDueTermsDigest(zeroDueTermsOf(previewed, confirmZeroDue.cartToken, cart.version));
      if (!safeEqual(digest, confirmZeroDue.expectedDigest)) {
        throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
      }
    }
  } else if (zeroDueOnly) {
    if (!tenderPlan || tenderPlan.remainingMinor > 0n) throw new CheckoutNotConfigured();
    requireFreeOrderDetails({ buyerEmail: cart.buyerEmail, shipping, deliveryAddress: cart.deliveryAddress });
  }
  const skipProviderRouting = zeroDueOnly || Boolean(confirmZeroDue);
  const primary = opts.hostedCard?.provider ?? (opts.paypalLive !== undefined ? "paypal" : opts.braintreeLive !== undefined ? "braintree" : opts.adyenLive !== undefined ? "adyen" : "stripe");
  const live = storefrontFree || skipProviderRouting ? false : opts.hostedCard?.live ?? opts.paypalLive ?? opts.braintreeLive ?? opts.adyenLive ?? (policy.hasAccounts || plans.size || deferred ? opts.stripeLivemode ?? paymentsFor(orgId).livemode : false);
  const fixedPrice = !plans.size && !deferred && !inputs.giftCards.length && !useStoreCredit && taxProvider === "none" && !opts.agentSource;
  const embeddedMarket = isBraintreeUnproven3dsMarket({ shopCountry: inputs.shopCountry, shippingCountry: inputs.destination.country });
  const hasAddress = !shipping || Boolean(cart.deliveryAddress?.address1 && cart.deliveryAddress.city && cart.deliveryAddress.countryCode);
  const modes = { ...opts.modes, [primary]: live };
  const braintreeRouteProven = (candidateRoute: Route) =>
    Boolean(opts.braintreeSCA && opts.hasProvenBraintree3ds?.(candidateRoute, cart.currency));
  let ineligibleBraintreeIds: Set<string> | undefined;
  if (!fixedPrice || !hasAddress || !embeddedMarket) {
    if (!fixedPrice || !hasAddress || !opts.braintreeSCA) {
      delete modes.braintree;
    } else {
      let anyProvenBraintree = false;
      for (const candidateRoute of policy.routes) {
        if (candidateRoute.provider !== "braintree" || candidateRoute.live !== live || candidateRoute.retired || !candidateRoute.accepting || !candidateRoute.active) continue;
        const resolvedRoute: Route = {
          orgId,
          paymentProvider: "braintree",
          accountId: candidateRoute.accountId,
          merchantAccountId: candidateRoute.merchantAccountId,
          live: candidateRoute.live,
        };
        if (braintreeRouteProven(resolvedRoute)) anyProvenBraintree = true;
        else (ineligibleBraintreeIds ??= new Set()).add(candidateRoute.merchantAccountId);
      }
      if (!anyProvenBraintree) delete modes.braintree;
    }
    delete modes.nmi;
    delete modes.authorizenet;
  }
  if (!fixedPrice || !hasAddress) delete modes.paypal;
  if (!fixedPrice || !hasAddress || !cart.buyerEmail) delete modes.adyen;
  const smart = !skipProviderRouting && totalMinor > 0n && policy.rules.length && !opts.agentSource
    ? checkoutRoute(orgId, policy.routes, policy.rules, modes, live, checkoutId,
      { currency: cart.currency, amountMinor: totalMinor, country: cart.deliveryAddress?.countryCode }, ineligibleBraintreeIds)
    : undefined;
  const provider = smart?.paymentProvider ?? primary;
  if (opts.express && provider !== opts.express.provider) throw new CheckoutRefused("payments_unavailable", "The payment route changed.");
  // The balance is charged off session to the card Stripe saves at checkout (src/orders/deferred-balance.ts).
  if (deferred && provider !== "stripe") throw new CheckoutRefused("payments_unavailable", "Pre-orders are paid by card.");
  if (provider === "stripe" && (smart?.live ?? live) && !(opts.stripeLiveAllowed?.() ?? isLivePaymentsAllowed("stripe", process.env))) {
    throw new CheckoutRefused("payments_unavailable", "Live payments are disabled.");
  }
  // Stripe refuses a charge under its minimum after the stock is held. Gift cards and Stripe Tax change what is charged, and prepareGiftTender checks those.
  const minimum = provider === "stripe" ? stripeMinimumMinor(cart.currency, settlement) : null;
  // Cards and store credit that pay something are checked against the minimum by the tender step; cards that can pay nothing are not applied.
  // A pre-order charges its deposit now: that payment must be one Stripe takes, and one there is, since it is what saves the card for the balance.
  const dueNowMinor = deferred ? subtractMinor(totalMinor, deferredBalance(snapshot)!.remainingMinor) : totalMinor;
  if (deferred && (dueNowMinor === 0n || (minimum !== null && dueNowMinor < minimum))) {
    throw new CheckoutRefused("unavailable", `A pre-order needs a payment today of at least ${decimal(minimum ?? 1n, cart.currency)} ${cart.currency}, which saves your card for the balance. Add to your cart to continue.`);
  }
  if (!skipProviderRouting && minimum !== null && totalMinor > 0n && totalMinor < minimum && pricing.giftCardMinor === 0n && !useStoreCredit && taxMode === "none" && !plans.size) {
    throw new CheckoutRefused("unavailable", `This order is below the smallest payment the card processor takes (${decimal(minimum, cart.currency)} ${cart.currency}). Add to your cart to continue.`);
  }
  // Nothing to pay: the order is placed without Stripe (free.ts), which needs what Stripe's page would have asked for.
  if (totalMinor === 0n && !plans.size) requireFreeOrderDetails({ buyerEmail: cart.buyerEmail, shipping, deliveryAddress: cart.deliveryAddress });
  // Only shops predating account registration may use the unscoped Stripe path.
  function paymentRoute(unavailable: CheckoutRefused) {
    if (smart) return smart;
    const selected = selectCandidateRoute(policy.routes, orgId, provider, live, cart.currency);
    if (!selected) throw unavailable;
    return selected;
  }
  let route: CheckoutRoute | undefined;
  let adyenRoute: Route | undefined;
  let stripeRoute: Route | undefined;
  let braintreeRoute: Created["braintreeRoute"];
  let hostedCardRoute: Route | undefined;
  let paypalRoute: Route | undefined;
  if (!skipProviderRouting && (provider === "paypal" || provider === "braintree" || provider === "nmi" || provider === "authorizenet") && totalMinor !== 0n) {
    const unavailable = new CheckoutRefused("payments_unavailable", "This payment method is unavailable for this checkout.");
    if ((!smart && !isPrimaryProviderAllowed(provider, policy.primaryProvider, Boolean(opts.hostedCard))) ||
        !fixedPrice || (!embeddedMarket && provider !== "paypal" && !(provider === "braintree" && opts.braintreeSCA))) throw unavailable;
    if (!hasAddress) {
      throw new CheckoutRefused("unavailable", "Add your delivery address to the cart before paying.");
    }
    const selected = paymentRoute(unavailable);
    if (provider === "braintree" && !embeddedMarket && !braintreeRouteProven(selected)) throw unavailable;
    if (provider === "braintree") braintreeRoute = selected;
    else if (provider === "paypal") paypalRoute = selected;
    else hostedCardRoute = selected;
    route = { paymentProvider: provider, providerAccountId: selected.accountId, merchantAccountId: selected.merchantAccountId };
  } else if (!skipProviderRouting && provider === "adyen" && totalMinor !== 0n) {
    const unavailable = new CheckoutRefused("payments_unavailable", "This payment method is unavailable for this checkout.");
    // The Drop-in charges one fixed amount: no subscription, gift card tender, provider tax or agent checkout on this route yet.
    if ((!smart && !isPrimaryProviderAllowed("adyen", policy.primaryProvider, false)) || !fixedPrice) throw unavailable;
    // The Drop-in collects neither the address nor the email: the cart carries both before payment.
    if (!hasAddress) {
      throw new CheckoutRefused("unavailable", "Add your delivery address to the cart before paying.");
    }
    if (!cart.buyerEmail) throw new CheckoutRefused("unavailable", "Add your email address to the cart before paying.");
    adyenRoute = paymentRoute(unavailable);
    route = { paymentProvider: "adyen", providerAccountId: adyenRoute.accountId, merchantAccountId: adyenRoute.merchantAccountId };
  } else if (!storefrontFree && !skipProviderRouting && provider === "stripe" && (policy.hasAccounts || plans.size || deferred)) {
    const unavailable = new CheckoutRefused("payments_unavailable", "Payments are not available for this shop yet.");
    if (!smart && !isPrimaryProviderAllowed("stripe", policy.primaryProvider, false)) throw unavailable;
    stripeRoute = paymentRoute(unavailable);
    if (!stripeRouteBindingValid(policy.routes, stripeRoute, opts.stripeAccount)) throw unavailable;
    route = { paymentProvider: "stripe", providerAccountId: stripeRoute.accountId, merchantAccountId: stripeRoute.merchantAccountId };
  }
  if (!candidate) {
    const selected = stripeRoute ?? braintreeRoute ?? adyenRoute ?? paypalRoute ?? hostedCardRoute;
    if (captureMethod !== "automatic" && (!selected || !opts.canCapture?.(selected, cart.currency))) captureMethod = "automatic";
  }
  if (!skipProviderRouting) await customizePayments(priced, provider);
  const paymentSelection = priced.paymentMethods && priced.paymentCatalog
    ? { paymentMethods: priced.paymentMethods, paymentCatalog: priced.paymentCatalog } : null;
  const frozen = { paymentSelection, tipMinor, totalMinor, ...route, ...taxRoute, taxMode, giftDeliveryAddress: (ddp || braintreeRoute || adyenRoute || paypalRoute || hostedCardRoute) && shipping ? cart.deliveryAddress : undefined };
  if (candidate) {
    await tx.update(checkouts).set(frozen).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    if (ddp && offer) offer.options = offer.options.slice(0, 1);
    const country = cart.deliveryAddress?.countryCode ?? offer?.destination.country;
    if (!country || !shipTo.includes(country)) throw new CheckoutRefused("unavailable", "Choose a delivery address in this checkout’s shipping zone.");
    shipTo = [country];
  } else {
    if (opts.storefrontFree) {
      // ensureOrder runs in this transaction. Take its counter lock before reserve takes discount and inventory locks.
      await lockOrderNumberInTx(tx, orgId);
    }
    await insertCheckout(tx, ...checkoutInsert.bind({ ...initial, ...frozen, captureMethod }));
    await reserve();
  }
  if (opts.express && captureMethod !== opts.express.captureMethod && totalMinor > tenderBalance)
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
 * Marks the cart as checking out, counts discount code uses in sorted order, and holds stock in one round trip:
 * one reservation per (variant, location) and `reserved += q` on the level. Lock order stays cart (already held
 * FOR UPDATE) -> discount codes (sorted) -> stock advisory locks -> inventory levels in (variant, location) order,
 * avoiding extra network round trips while holding shared code/stock locks. When every variant has one eligible
 * location and fits there, writes all holds in the same statement; otherwise plans against the locked rows.
 */
async function reserveStock(tx: Tx, orgId: string, cartId: string, checkoutId: string, expiresAt: Date, wanted: Map<string, number>, sortedCodes: string[]) {
  const variantIds = [...wanted.keys()];
  const quantities = [...wanted.values()];
  const reservationIds = variantIds.map(() => randomUUIDv7());
  const shard = discountUseShard(checkoutId);
  const stockLocks = checkoutStockLocks(orgId, variantIds, sql`(select ok from code_uses)`);
  const { rows } = await tx.execute<{
    variantId: string | null;
    id: string | null;
    fulfillmentPriority: number | null;
    isDefault: boolean | null;
    free: number | null;
    held: number;
    codesOk: boolean;
  }>(sql`
    with cart_marked as (
      update ${carts} set status = 'checking_out', version = ${carts.version} + 1
      where ${carts.orgId} = ${orgId} and ${carts.id} = ${cartId}
      returning ${carts.id}
    ), code_uses as materialized (
      select coalesce(bool_and(base.cm_count_discount_code_use(${orgId}::uuid, c.code, 1, ${shard}::smallint) order by c.ord), true) as ok
      from unnest(${sql.param(sortedCodes)}::text[]) with ordinality as c(code, ord)
      where exists (select 1 from cart_marked)
    ), ${stockLocks.cte}, locked as materialized (
      select l.variant_id, l.location_id, loc.fulfillment_priority, loc.is_default, w.quantity, w.reservation,
        case when l.allow_oversell then ${INT4_MAX} - l.reserved else l.on_hand - l.committed - l.reserved end as free
      from base.cm__inventory_levels l
      join unnest(${sql.param(variantIds)}::uuid[], ${sql.param(quantities)}::int[], ${sql.param(reservationIds)}::uuid[])
        as w(variant, quantity, reservation) on w.variant = l.variant_id
      join base.cm__locations loc on loc.org_id = l.org_id and loc.id = l.location_id and loc.active and loc.fulfills_online_orders
      where l.org_id = ${orgId} and (select ok from code_uses) and ${stockLocks.predicate}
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
    select l.variant_id as "variantId", l.location_id as id, l.fulfillment_priority as "fulfillmentPriority", l.is_default as "isDefault",
      l.free, (select count(*)::int from inserted) as held, cu.ok as "codesOk"
    from code_uses cu
    left join locked l on true`);
  if (!rows[0]?.codesOk) throw new CheckoutRefused("discount_unavailable", "A discount code in your cart has reached its usage limit.");
  if (rows[0]?.held === wanted.size) return;
  const locked: StockLevel[] = rows.flatMap((r) => (r.variantId && r.id ? [{
    variantId: r.variantId,
    id: r.id,
    fulfillmentPriority: r.fulfillmentPriority!,
    isDefault: r.isDefault!,
    free: r.free!,
  }] : []));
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

export const usesNetLinePricing = (
  c: Pick<Created, "mode" | "tipping" | "discountMinor" | "lines" | "taxMode" | "giftCardMinor" | "storeCreditMinor">,
): boolean => {
  if (c.mode === "subscription") return false;
  if (c.lines.some((l) => l.deferredPlan)) return true;
  if (c.discountMinor <= 0n) return false;
  const automaticTax = sumMinor([c.giftCardMinor ?? 0n, c.storeCreditMinor ?? 0n]) === 0n && c.taxMode === "stripe_tax";
  return (
    automaticTax ||
    Boolean(c.tipping) ||
    c.lines.some((l) => l.discountable === false) ||
    hasDifferingTaxTreatment(c.lines) ||
    hasTargetedDiscountRules(c.lines) ||
    hasNonProportionalLineDiscounts(c.lines)
  );
};

/** Stripe's documented 8-digit minor-unit ceiling for two-decimal checkout currencies (999,999.99). */
export const STRIPE_MAX_MINOR_AMOUNT = 99_999_999n;

/** Validates non-negative minor units against checkout currency support, safe-integer bounds, and Stripe's minor-unit limit before wire serialization. */
export function toStripeMinorAmount(minor: bigint, currency: string): number {
  if (typeof minor !== "bigint" || minor < 0n) {
    throw new CheckoutRefused("unavailable", `Invalid payment amount for ${currency}.`);
  }
  const code = currency.trim().toUpperCase();
  if (!supportsCheckoutCurrency(code)) {
    throw new CheckoutRefused("unavailable", `Checkout does not support ${currency} yet.`);
  }
  if (minor > STRIPE_MAX_MINOR_AMOUNT || minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CheckoutRefused(
      "unavailable",
      `Amount ${decimal(minor, code)} ${code} exceeds the maximum amount Stripe accepts (${decimal(STRIPE_MAX_MINOR_AMOUNT, code)} ${code}).`,
    );
  }
  const amount = toStripeAmount(minor, code);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new CheckoutRefused("unavailable", `Amount for ${code} cannot be represented safely for Stripe.`);
  }
  return amount;
}

const STRIPE_SHIPPING_NAME_MAX = 100;

/** Caps Stripe's `shipping_rate_data.display_name` at 100 UTF-16 code units without splitting surrogate pairs (long multi-profile combined titles). */
function stripeShippingDisplayName(raw: string): string {
  const title = raw.trim();
  if (!title) return "Shipping";
  if (title.length <= STRIPE_SHIPPING_NAME_MAX) return title;
  let out = "";
  for (const ch of title) {
    if (out.length + ch.length > STRIPE_SHIPPING_NAME_MAX - 1) break;
    out += ch;
  }
  const clipped = out.trimEnd();
  return clipped ? `${clipped}…` : "Shipping";
}

export function sessionParams(c: Created, deps: Pick<CheckoutDeps, "checkoutOrigin" | "storefrontUrl" | "cartUrl" | "checkoutUi" | "tag" | "paymentMethodConfiguration">, couponId: string | undefined): Stripe.Checkout.SessionCreateParams {
  const currency = c.currency.toLowerCase();
  const thanksUrl = thanksLink(deps.checkoutOrigin, "{CHECKOUT_SESSION_ID}");
  const tenderMinor = sumMinor([c.giftCardMinor ?? 0n, c.storeCreditMinor ?? 0n]);
  const gift = tenderMinor > 0n;
  const stripeTax = !gift && c.taxMode === "stripe_tax";
  const taxBehavior = c.taxesIncluded ? "inclusive" as const : "exclusive" as const;
  const subscription = c.mode === "subscription";
  const manual = c.captureMethod && c.captureMethod !== "automatic" && !subscription && c.totalMinor > tenderMinor;
  // An order-wide Stripe coupon would spread the merchandise discount onto untaxed tips or non-discountable items.
  // Keep discounted lines at their exact net extended price, including indivisible discounts.
  const netLines = usesNetLinePricing(c);
  const subPlan = subscription
    ? planSubscriptionDiscounts({
      lines: c.lines,
      discountMinor: c.discountMinor,
      discountCodes: c.discountCodes,
      shippingMinor: c.shippingMinor,
      stripeTax,
    })
    : null;
  if (subPlan?.kind === "refused") throw new CheckoutRefused("discount_unavailable", subPlan.message);
  const netOneTimeLines = subPlan?.netOneTimeLines ?? false;
  if (netOneTimeLines && couponId) {
    throw new CheckoutRefused("discount_unavailable", "Cannot apply a session coupon when one-time subscription lines are net-priced.");
  }
  const deferredSession = !subscription && c.lines.some((l) => l.deferredPlan);
  const items: Stripe.Checkout.SessionCreateParams.LineItem[] = c.lines.map((l) => {
    const taxCode = stripeTax ? effectiveStripeTaxCode(l) : undefined;
    const netThisLine = netLines || (netOneTimeLines && !l.sellingPlan);
    const unitMinor = netThisLine ? lineChargedNow(l) : BigInt(l.unitMinor);
    const quantity = netThisLine ? 1 : l.quantity;
    const unitAmount = toStripeMinorAmount(unitMinor, c.currency);
    if (quantity > 1) toStripeMinorAmount(multiplyMinor(unitMinor, BigInt(quantity)), c.currency);
    return {
      quantity,
      metadata: { cart_line_id: l.lineId },
      price_data: {
        currency,
        unit_amount: unitAmount,
        // Stripe Tax adds its amount on top of exclusive prices, or finds it inside inclusive ones; the order takes that amount from the session.
        ...(stripeTax ? { tax_behavior: taxBehavior } : {}),
        // A line on a selling plan recurs on the plan's schedule; any other line of a subscription session is charged once, on its first invoice.
        ...(subscription && l.sellingPlan ? { recurring: recurringParams(l.sellingPlan) } : {}),
        product_data: { ...lineProductData(l), ...(taxCode ? { tax_code: taxCode } : {}) },
      },
    };
  });
  if (c.tipMinor) items.push({ quantity: 1, price_data: { currency, unit_amount: toStripeMinorAmount(c.tipMinor, c.currency),
    ...(stripeTax && { tax_behavior: taxBehavior }),
    product_data: { name: "Tip", ...(stripeTax && { tax_code: NON_TAXABLE_STRIPE_TAX_CODE }) } } });
  if (c.landedCostMinor) items.push({ quantity: 1, price_data: { currency, unit_amount: toStripeMinorAmount(c.landedCostMinor, c.currency),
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
    if (amount > 0n && !waived) items.push({ quantity: 1, price_data: { currency, unit_amount: toStripeMinorAmount(amount, c.currency), ...(stripeTax ? { tax_behavior: taxBehavior } : {}),
      ...(shippingPlan ? { recurring: recurringParams(shippingPlan) } : {}),
      product_data: { name, ...(stripeTax ? { tax_code: SHIPPING_TAX_CODE } : {}) } } });
  }
  const hasTrial = subscription && trialDaysOf(c.lines) > 0;
  const billedNowTotal = sumMinor(
    items
      .filter((item) => !(hasTrial && item.price_data?.recurring))
      .map((item) => multiplyMinor(BigInt(item.price_data!.unit_amount!), BigInt(item.quantity ?? 1))),
  );
  toStripeMinorAmount(billedNowTotal, c.currency);
  if (hasTrial) {
    const recurringTotal = sumMinor(
      items
        .filter((item) => Boolean(item.price_data?.recurring))
        .map((item) => multiplyMinor(BigInt(item.price_data!.unit_amount!), BigInt(item.quantity ?? 1))),
    );
    toStripeMinorAmount(recurringTotal, c.currency);
  }
  return {
    mode: subscription ? "subscription" : "payment",
    ...(c.landedCostMode === "dap" ? { custom_text: { submit: { message: "Duties and taxes will be collected on delivery." } } } : {}),
    // Stripe's Adaptive Pricing shows the shopper another currency and charges in it when the account setting is on (the default follows the dashboard).
    // Archway's order, tax and refund records are in the cart's currency, so every session says no to it and the charge currency equals the cart currency.
    adaptive_pricing: { enabled: false },
    ...(manual || deferredSession ? { allowed_payment_method_types: ["card"] as "card"[] }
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
          type: "fixed_amount" as const, display_name: stripeShippingDisplayName(option.title),
          fixed_amount: { amount: toStripeMinorAmount(BigInt(option.amountMinor), c.currency), currency },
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
    metadata: {
      org_id: c.orgId,
      checkout_id: c.checkoutId,
      ...tagMetadata(deps.tag),
      ...(shippingPlan ? recurringShippingMetadata(c.shippingMinor) : {}),
      ...(netOneTimeLines ? { [SUBSCRIPTION_NET_ONETIME_KEY]: "1" } : {}),
    },
    // A subscription's payments are its invoices' (Stripe takes no payment_intent_data there): the metadata rides on the subscription instead.
    ...(subscription
      ? { subscription_data: { metadata: { org_id: c.orgId, checkout_id: c.checkoutId, ...tagMetadata(deps.tag) }, ...(trialDaysOf(c.lines) ? { trial_period_days: trialDaysOf(c.lines) } : {}) } }
      : { payment_intent_data: { ...(manual && { capture_method: "manual" as const }), ...(deferredSession && { setup_future_usage: "off_session" as const }),
        metadata: { org_id: c.orgId, checkout_id: c.checkoutId, ...tagMetadata(deps.tag) } } }),
    // A pre-order saves the card on a customer of its own, for its remaining balance (src/orders/deferred-balance.ts).
    ...(deferredSession ? { customer_creation: "always" as const } : {}),
    expires_at: Math.floor(c.expiresAt.getTime() / 1000),
    // Elements mode has no cancel_url: the page links back to the cart itself.
    ...(deps.checkoutUi === "hosted"
      ? { success_url: c.successUrl ?? thanksUrl, cancel_url: c.cancelUrl ?? deps.cartUrl ?? `${deps.storefrontUrl}/cart` }
      : { ui_mode: "elements" as const, return_url: c.successUrl ?? thanksUrl }),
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
        amountMinor: subtractMinor(multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)), BigInt(l.discountMinor)), ...taxLineFields(l) })),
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
      line_items: c.lines.map(l => {
        const taxCode = effectiveStripeTaxCode(l);
        return { reference: l.lineId, quantity: l.quantity,
          amount: toStripeMinorAmount(subtractMinor(multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)), BigInt(l.discountMinor)), c.currency),
          tax_behavior: c.taxesIncluded ? "inclusive" : "exclusive",
          ...(taxCode ? { tax_code: taxCode } : {}) };
      }),
      shipping_cost: { amount: toStripeMinorAmount(c.shippingMinor, c.currency), tax_behavior: c.taxesIncluded ? "inclusive" : "exclusive" },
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
  // The engine's answer (pricing.giftCardMinor) is from before Stripe's tax; gift cards and store credit are shared out again over the total with tax,
  // and still pay nothing of the gift card lines.
  const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n);
  let remaining = cardsMayPay;
  let amounts = (c.giftCards ?? []).flatMap(card => {
    const amount = card.balanceMinor < remaining ? card.balanceMinor : remaining;
    remaining = subtractMinor(remaining, amount);
    return amount > 0n ? [{ id: card.id, applicationKey: card.applicationKey, amount }] : [];
  });
  const giftWanted = subtractMinor(cardsMayPay, remaining);
  const creditCap = c.useStoreCredit && c.storeCreditCustomerId ? (c.storeCreditAvailableMinor ?? 0n) : 0n;
  const creditWanted = creditCap < remaining ? creditCap : remaining;
  const totalWanted = sumMinor([giftWanted, creditWanted]);
  // Stripe cannot charge less than its minimum. When tenders would leave less than that, they pay less: store credit gives back first, then the last gift cards.
  const totalShare = giftShareFor(c.totalMinor, totalWanted, c.currency, settlement);
  if (totalShare === null) {
    throw new CheckoutRefused("unavailable", `The amount left after your gift cards would be below the smallest payment the card processor takes (${decimal(stripeMinimumMinor(c.currency, settlement)!, c.currency)} ${c.currency}), and this order is too small to leave that much. Remove a gift card or add to your cart.`);
  }
  let giveBack = subtractMinor(totalWanted, totalShare);
  const creditKeep = giveBack >= creditWanted ? 0n : subtractMinor(creditWanted, giveBack);
  giveBack = subtractMinor(giveBack, subtractMinor(creditWanted, creditKeep));
  amounts = amounts.toReversed().flatMap(a => {
    const keep = giveBack >= a.amount ? 0n : subtractMinor(a.amount, giveBack);
    giveBack = subtractMinor(giveBack, subtractMinor(a.amount, keep));
    return keep > 0n ? [{ ...a, amount: keep }] : [];
  }).toReversed();
  c.giftCardMinor = subtractMinor(totalShare, creditKeep);
  c.storeCreditMinor = creditKeep;
  // A tax-included checkout row stores its subtotal and shipping net beside the tax, as the order does; its lines keep their prices with the tax inside.
  const net = c.taxesIncluded ? netOfQuotedTax({ subtotalMinor: c.subtotalMinor, shippingMinor: c.shippingMinor, taxMinor: tax, shippingTaxMinor: shippingTaxMinor ?? 0n }) : {};
  return { net, calculationId, shippingTaxMinor, tax, address, amounts };
}

async function prepareGiftTender(db: Db, stripe: CheckoutDeps["stripe"], c: Created, settlement?: string, engine?: CheckoutDeps["tax"]) {
  const { net, calculationId, shippingTaxMinor, tax, address, amounts } = await quoteTender(db, stripe, c, settlement, engine);
  const byKey = new Map((c.giftCards ?? []).map((card) => [card.applicationKey, card]));
  c.giftCardTenders = amounts.map((a) => ({
    id: a.id,
    applicationKey: a.applicationKey,
    ...(byKey.get(a.applicationKey)?.lastCharacters ? { lastCharacters: byKey.get(a.applicationKey)!.lastCharacters } : {}),
    amountMinor: a.amount,
  }));
  const storeCreditMinor = c.storeCreditMinor ?? 0n;
  const storeCreditCustomerId = storeCreditMinor > 0n ? c.storeCreditCustomerId ?? null : null;
  if (storeCreditMinor > 0n && !storeCreditCustomerId) {
    throw new CheckoutRefused("unavailable", "Your store credit balance changed. Review your cart and try again.");
  }
  try {
    await withTx(db, async tx => {
      // Global lock order (src/customer/holders.ts): lock the customer FOR UPDATE before touching checkouts
      // so holdStoreCreditTender neither inverts checkout -> customer nor upgrades an FK FOR KEY SHARE lock.
      if (storeCreditCustomerId) {
        const [customer] = await tx
          .select({ id: customers.id, redactedAt: customers.redactedAt })
          .from(customers)
          .where(and(eq(customers.orgId, c.orgId), eq(customers.id, storeCreditCustomerId)))
          .for("update");
        if (!customer || customer.redactedAt) {
          throw new CheckoutRefused("unavailable", "Your store credit balance changed. Review your cart and try again.");
        }
      }
      const saved = await tx.update(checkouts).set({
        ...net, lines: c.lines, taxCalculationId: calculationId, shippingTaxMinor, taxMinor: tax, totalMinor: c.totalMinor,
        giftCardMinor: c.giftCardMinor ?? 0n,
        storeCreditMinor,
        storeCreditCustomerId,
        giftDeliveryAddress: address,
      }).where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open"))).returning({ id: checkouts.id });
      if (!saved.length) throw new CheckoutRefused("in_progress", "This checkout has already ended.");
      if (amounts.length && !await holdTender(tx, c.orgId, c.checkoutId, amounts)) {
        throw new CheckoutRefused("unavailable", "A gift card balance changed. Review your cart and try again.");
      }
      if (storeCreditCustomerId && !await holdStoreCreditTender(tx, c.orgId, c.checkoutId, storeCreditCustomerId, c.currency, storeCreditMinor)) {
        throw new CheckoutRefused("unavailable", "Your store credit balance changed. Review your cart and try again.");
      }
    });
  } catch (error) {
    if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
    throw error;
  }
}

export async function completeZeroDueCheckout(
  db: Db,
  deps: Pick<CheckoutDeps, "settlementCurrency" | "stripe" | "tax">,
  c: Created,
  verifyDigest?: { cartToken: string; cartVersion: number; expectedDigest: string },
): Promise<Extract<StartResult, { kind: "paid" }>> {
  try {
    if (c.totalMinor === 0n) {
      if (verifyDigest) {
        const digest = zeroDueTermsDigest(zeroDueTermsOf(c, verifyDigest.cartToken, verifyDigest.cartVersion));
        if (!safeEqual(digest, verifyDigest.expectedDigest)) {
          throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
        }
      }
    } else {
      const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n) > 0n;
      const hasStoreCredit = Boolean(c.useStoreCredit && c.storeCreditCustomerId && (c.storeCreditAvailableMinor ?? 0n) > 0n);
      if ((c.giftCards?.length || hasStoreCredit) && cardsMayPay) {
        await prepareGiftTender(db, deps.stripe, c, deps.settlementCurrency, deps.tax);
      }
      const tenderApplied = sumMinor([c.giftCardMinor ?? 0n, c.storeCreditMinor ?? 0n]);
      if (tenderApplied !== c.totalMinor) {
        throw verifyDigest ? new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE) : new CheckoutNotConfigured();
      }
      if (verifyDigest) {
        const digest = zeroDueTermsDigest(zeroDueTermsOf(c, verifyDigest.cartToken, verifyDigest.cartVersion));
        if (!safeEqual(digest, verifyDigest.expectedDigest)) {
          throw new CheckoutRefused("unavailable", ZERO_DUE_DRIFT_MESSAGE);
        }
      }
    }
  } catch (error) {
    await withTx(db, async (tx) => {
      await releaseCheckout(tx, c.orgId, c.checkoutId);
      if (error instanceof GiftCardCodeChanged) {
        await tx.update(carts).set({
          giftCardKeys: sql`array_remove(${carts.giftCardKeys}, ${error.applicationKey}::uuid)`,
          version: sql`${carts.version} + 1`,
          updatedAt: sql`now()`,
        }).where(and(
          eq(carts.orgId, c.orgId),
          eq(carts.id, c.cartId),
          sql`${error.applicationKey}::uuid = any(${carts.giftCardKeys})`,
        ));
      }
    }).catch((releaseError) => {
      if (lockFailure(releaseError)) logger.warn("checkout.release_deferred", { checkoutId: c.checkoutId });
      else throw releaseError;
    });
    if (error instanceof GiftCardCodeChanged) throw new CheckoutRefused("unavailable", giftCardRemovedMessage);
    if (error instanceof CheckoutRefused || error instanceof CheckoutNotConfigured) throw error;
    if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
    throw error;
  }
  return await placeFreeOrder(db, c);
}

export async function finishStripe(
  db: Db,
  deps: CheckoutDeps & { stripe: NonNullable<CheckoutDeps["stripe"]> },
  c: Created,
  opts: { reviewZeroDue?: boolean } = {},
): Promise<StartResult> {
  const { stripe } = deps;
  let session: { id: string; url: string | null; client_secret: string | null };
  try {
    // Hosted Stripe has no pre-confirm callback. Its entire payment window must fit inside the quote.
    if (deps.checkoutUi === "hosted" && c.landedCostMode === "ddp" && (!c.landedCostExpiresAt || c.landedCostExpiresAt <= c.expiresAt)) {
      throw new CheckoutRefused("landed_cost_unavailable", "The duties quote does not cover the payment window.");
    }
    // A gift card or store credit pays nothing of the gift card lines (crates/pricing).
    const cardsMayPay = subtractMinor(c.totalMinor, c.giftCardLinesMinor ?? 0n) > 0n;
    const hasStoreCredit = Boolean(c.useStoreCredit && c.storeCreditCustomerId && (c.storeCreditAvailableMinor ?? 0n) > 0n);
    if ((c.giftCards?.length || hasStoreCredit) && cardsMayPay) await prepareGiftTender(db, stripe, c, deps.settlementCurrency, deps.tax);
    else if (c.expressAddress && c.taxRoute) {
      const estimate = { ...c, deliveryAddress: c.expressAddress, lines: c.lines.map(line => ({ ...line })) };
      await quoteTender(db, stripe, estimate, deps.settlementCurrency, deps.tax);
      c.taxMinor = estimate.taxMinor;
      c.estimatedTotalMinor = estimate.totalMinor;
    }
    const tenderApplied = sumMinor([c.giftCardMinor ?? 0n, c.storeCreditMinor ?? 0n]);
    // Total fully covered by store credit (alone or with gift cards): place directly without making a Stripe session.
    if (c.mode === "payment" && (c.storeCreditMinor ?? 0n) > 0n && tenderApplied === c.totalMinor) {
      if (opts.reviewZeroDue) {
        throw new CheckoutRefused("unavailable", "Review your order before placing it.");
      }
      requireFreeOrderDetails({ buyerEmail: c.buyerEmail, shipping: c.shipping, deliveryAddress: c.deliveryAddress });
      return await placeFreeOrder(db, c);
    }
    if (c.taxRoute?.taxProvider && c.taxRoute.taxProvider !== "stripe_tax" && !tenderApplied) {
      throw new CheckoutRefused("unavailable", "This checkout needs an explicit tax quote.");
    }
    const netLines = usesNetLinePricing(c);
    const subPlan = c.mode === "subscription"
      ? planSubscriptionDiscounts({
        lines: c.lines,
        discountMinor: c.discountMinor,
        discountCodes: c.discountCodes,
        shippingMinor: c.shippingMinor,
        stripeTax: tenderApplied === 0n && c.taxMode === "stripe_tax",
      })
      : null;
    if (subPlan?.kind === "refused") throw new CheckoutRefused("discount_unavailable", subPlan.message);
    const subscriptionCoupon = subPlan?.couponMinor ?? 0n;
    const couponAmount = sumMinor([c.mode === "subscription" ? subscriptionCoupon : netLines ? 0n : c.discountMinor, tenderApplied]);
    const hasDiscountCoupon = c.mode === "subscription" ? subscriptionCoupon > 0n : !netLines && c.discountMinor > 0n;
    const name = [hasDiscountCoupon && "Discount", c.giftCardMinor && "Gift cards", c.storeCreditMinor && "Store credit"].filter(Boolean).join(" + ");
    const coupon = couponAmount > 0n
      ? await stripe.createCoupon({ id: couponIdOf(c.checkoutId), amount_off: toStripeMinorAmount(couponAmount, c.currency), currency: c.currency.toLowerCase(), duration: "once", max_redemptions: 1,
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
    }).catch((releaseError) => {
      if (lockFailure(releaseError)) logger.warn("checkout.release_deferred", { checkoutId: c.checkoutId });
      else throw releaseError;
    });
    await dropCoupon(stripe, c.checkoutId, CLOSE_BUDGET_MS);
    if (error instanceof GiftCardCodeChanged) throw new CheckoutRefused("unavailable", giftCardRemovedMessage);
    if (error instanceof CheckoutRefused) throw error;
    if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
    logger.error("checkout.stripe_session_failed", error, { checkoutId: c.checkoutId });
    throw new CheckoutRefused("payment_provider", "The payment provider could not start this checkout.");
  }

  // Keep the defaults this page actually offered, never a shopper choice or a default for a hosted redirect.
  const preselect = deps.checkoutUi === "elements" && c.shipping && !((c.giftCardMinor || c.storeCreditMinor) && c.deliveryAddress)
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

/** Stripe's form shows at most this many shipping options. */
const STRIPE_SHIPPING_OPTIONS = 5;

/**
 * The shipments the shopper picks a rate for on the checkout's page: one per delivery group of a cart in two or more shipping profiles, or the one
 * shipment of a cart with more rates than Stripe's form shows, when the checkout has a page to list them on (`preferredId` is its pick).
 * Undefined when Stripe's form offers the rates.
 */
function shipmentsOf(pricing: CartPricing, preferredId: string | null, shippedLineIds: string[], pickOnPage: boolean): Shipment[] | undefined {
  const asOption = (o: { id: string; title: string; kind: Shipment["options"][number]["kind"]; amountMinor: bigint }) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.amountMinor.toString() });
  if (pricing.deliveryGroups) {
    return pricing.deliveryGroups.map((g, i) => ({
      groupKey: g.key, title: `Shipment ${i + 1} of ${pricing.deliveryGroups!.length}`, profileId: g.profileId, lineIds: g.lineIds,
      options: g.options.map(asOption), selectedRateId: g.selectedId,
    }));
  }
  const options = pricing.engine.shipping.options;
  if (!pickOnPage || options.length <= STRIPE_SHIPPING_OPTIONS || !preferredId) return undefined;
  return [{ groupKey: ONE_GROUP, title: "Shipping", lineIds: shippedLineIds, options: options.map((o) => asOption({ ...o, amountMinor: o.discountedMinor })), selectedRateId: preferredId }];
}
