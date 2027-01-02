// The checkout core: what starting a checkout and closing an order decide, with no HTML, no cookies and no redirects. routes.ts is one front end of
// it (the cart's checkout URL and the Stripe return page); an agent checkout or a UCP or ACP front end calls the same two functions and renders its own answer.
//
//   createSession(db, deps, { token, key })   the cart's secret pair in, what the front end must do out: send the shopper to Stripe's own page, show
//                                             the payment form with this client secret, say the cart is already paid, or say why it cannot be bought
//   resolveSession(db, deps, sessionId)       a Stripe session id in, where its order stands, with nothing more read than that answer needs (the
//                                             thank-you page's status endpoint, which the page polls, asks this)
//   closingState(db, deps, sessionId)         the same answer with what a page shows: the shop's name, the checkout's lines while the order is on its
//                                             way, or the order with its lines, discounts and what the analytics report may say about it
//
// Behavior is the one checkout/routes.ts had before the split; the existing checkout tests run unchanged through it.
import { parseShipmentRates } from "../cart/delivery-groups.ts";
import { startPayPal, resumePayPal } from "./paypal.ts";
import { hostedGateway, startHostedCard } from "./hosted-card.ts";
import { checkoutGateway, resumeBraintree, settleBraintreeCheckout, startBraintree } from "./braintree.ts";
import { BRAINTREE_SDK_3DS_LINKAGE_PROVEN } from "../payments/braintree-sdk.ts";
import { settleGatewayCheckout } from "../payments/gateway-settlement.ts";
import { withOrg } from "../db/org-scope.ts";
import { settlementTax } from "../tax/operations.ts";
import { createHash, randomUUIDv7 } from "node:crypto";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared, projection } from "../db/prepared.ts";
import { and, desc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import { serverTimingEnabled } from "../ops/server-timing.ts";
import { recordOrderCommit } from "./order-timing.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { preallocateCheckoutOrderCounters, withPreallocatedOrder } from "../db/shop-counters.ts";
import { agentPaymentAttempts, carts, checkouts, customers, orderDiscounts, orderLines, orders, providerOperations, refunds } from "../db/schema.ts";
import { STATUS_LINK_TTL_MS } from "../customer/crypto.ts";
import type { AgentPaymentStatus, AgentSource } from "../db/schema.ts";
import { LIVE_ATTEMPT_STATUSES } from "./attempts.ts";
import { logger } from "../ops/log.ts";
import { paymentsFor } from "../shop/payments.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { analyticsCustomer, orderAnalytics } from "./analytics-data.ts";
import { readPageShop } from "./page-data.ts";
import type { PageShop } from "./page-data.ts";
import type { CheckoutDeps } from "./config.ts";
import { CLOSE_BUDGET_MS } from "./close.ts";
import { tagMetadata } from "./environment.ts";
import { isFreeSession, zeroDueTermsOf } from "./free.ts";
import type { ZeroDueConfirmClaims, ZeroDueTerms } from "./free.ts";
import { ensureOrder } from "./orders.ts";
import type { SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { PaymentIntentResult } from "./stripe.ts";
import { recordSaleTax } from "./tax-sale.ts";
import { addressOf, quoteTax } from "../tax/quote.ts";
import { taxLineFields } from "../tax/product-tax-code.ts";
import { quoteStripeTax } from "./tax-quote.ts";
import { paymentAnswer } from "./status-reconcile.ts";
import type { PaymentAnswer, ReconcileOutcome, StatusReconciler } from "./status-reconcile.ts";
import type { PendingKind } from "./thanks-page.ts";
import { checkoutProviderModes, isCheckoutPaymentConfigured } from "./payment-readiness.ts";
import { CheckoutNotConfigured, CheckoutRefused, PAID_CART_MESSAGE, completeZeroDueCheckout, prepareCheckout, prepareCheckoutOrReview, finishStripe } from "./start.ts";
import { isCheckoutHandle, resumeAdyen, startAdyen } from "./adyen.ts";
import { placeFreeOrder } from "./free.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import { shopBrand } from "./checkout-page.ts";
import type { Created, PrepareOptions, RefusalReason, SnapshotLine, StartResult } from "./start.ts";

/** The HTTP status each refusal has on a web front end. Another front end may map the reasons its own way. */
export const REFUSAL_STATUS: Record<RefusalReason, 400 | 403 | 404 | 409 | 502 | 503> = {
  not_found: 404, empty_cart: 400, cart_completed: 409, unavailable: 409, out_of_stock: 409,
  cart_validation_failed: 409, discount_unavailable: 409, in_progress: 409, payment_provider: 502, payments_unavailable: 503, wallet_unavailable: 409, login_required: 403, invalid_tip: 400, shipping_option_changed: 409, landed_cost_unavailable: 409,
};

export type SessionOutcome =
  /** Checkout is not configured on this server (no Stripe, or the page needs a publishable key it does not have). */
  | { kind: "not_configured" }
  /** `orgId`: the shop of the cart, when the link's secret key matched it; a page may name that shop. */
  | { kind: "refused"; reason: RefusalReason | "invalid_link"; message: string; orgId?: string; validationErrors?: CheckoutRefused["validationErrors"] }
  /** CHECKOUT_UI=hosted: the shopper goes to Stripe's page. */
  | { kind: "redirect"; url: string; checkout?: Created }
  /** Non-mutating final review for a zero-due / stored-value-covered checkout (GET). */
  | { kind: "review"; checkout: Created; cartVersion: number; terms: ZeroDueTerms }
  /** The payment form: `clientSecret` is for the form only (never a URL, never a log); `sessionId` lets the page confirm the order in place. */
  | { kind: "payment"; clientSecret: string; sessionData?: string; clientToken?: string; sessionId: string; checkout: Created; /** A non-Stripe page's client (src/checkout/adyen.ts). */ client?: CheckoutClient }
  /** The cart's last session is already paid; its order comes from the webhook or synchronous settlement. */
  | (Extract<StartResult, { kind: "paid" }> & { checkout?: Created; checkoutHandle?: string });

export type ConfirmZeroDueOutcome =
  | { kind: "not_configured" }
  | { kind: "refused"; reason: RefusalReason | "invalid_link"; message: string; orgId?: string; validationErrors?: CheckoutRefused["validationErrors"] }
  | { kind: "paid"; sessionId: string; orgId: string; cartId: string; free?: true; duplicate?: true; successUrl?: string | null; commitMs?: number };

function braintreeScaAllowed(deps: Pick<CheckoutDeps, "braintreeThreeDSecure" | "registry" | "paymentsShop">): boolean {
  if ((deps.braintreeThreeDSecure ?? "off") === "off") return false;
  if (BRAINTREE_SDK_3DS_LINKAGE_PROVEN) return true;
  if (!deps.registry || !deps.paymentsShop) return false;
  try {
    for (const gateway of deps.registry(deps.paymentsShop).values()) {
      if (
        gateway.route.paymentProvider === "braintree" &&
        "threeDSecureLinkageProven" in gateway &&
        gateway.threeDSecureLinkageProven === true
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * `browserCompleted`: whether the request comes from the browser that completed the cart's checkout (its cookie, done-cookie.ts). The link of a
 * paid cart opens the order's thank-you page only then; anyone else who holds the link, such as an agent it was handed, gets the paid card.
 */
/**
 * `adyenHandle`: the page's URL is Adyen's return address (src/checkout/adyen.ts adyenReturnUrl), which carries the checkout's handle and never
 * the cart's key: the same open Adyen checkout is shown again, proved by the token and that handle.
 */
export async function createSession(db: Db, deps: CheckoutDeps, input: { tip?: unknown; express?: PrepareOptions["express"]; token: string; key: string | undefined; shippingRate?: string; shippingRates?: string; adyenHandle?: string; walletReturn?: string; requestOrigin?: string; browserCompleted?: (cart: { orgId: string; cartId: string }) => boolean; allowZeroDueWithoutProvider?: boolean; reviewZeroDue?: boolean }): Promise<SessionOutcome> {
  const { stripe } = deps;
  const adyen = deps.adyen?.(deps.paymentsShop ?? "");
  const hostedCard = deps.hostedCard;
  try {
    if (adyen && input.adyenHandle) return await resumeAdyen(db, deps, adyen, input.token, input.adyenHandle);
    if (!input.key) return { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." };
    if (input.walletReturn) {
      const provider = await walletReturnProvider(db, deps, input.token, input.key, input.walletReturn);
      if (provider === "paypal") return await resumePayPal(db, deps, input.token, input.key, input.walletReturn);
      if (provider === "braintree") return await resumeBraintree(db, deps, input.token, input.key, input.walletReturn, input.requestOrigin);
      throw new CheckoutRefused("payments_unavailable", "Payment is unavailable. Please try again later.");
    }
    if (!isCheckoutPaymentConfigured(deps, adyen)) {
      if (!input.allowZeroDueWithoutProvider || !input.reviewZeroDue) return { kind: "not_configured" };
      const prepared = await prepareCheckoutOrReview(db, deps, input.token, input.key, {
        tip: input.tip,
        shipmentRates: parseShipmentRates(input.shippingRates),
        pickOnPage: deps.checkoutUi !== "hosted",
        zeroDueOnly: true,
        reviewZeroDue: true,
      });
      if (prepared.kind === "review") {
        const cartVersion = prepared.checkout.cartVersion ?? 0;
        return {
          kind: "review",
          checkout: prepared.checkout,
          cartVersion,
          terms: zeroDueTermsOf(prepared.checkout, input.token, cartVersion),
        };
      }
      return { kind: "not_configured" };
    }
    const prepared = await prepareCheckoutOrReview(db, deps, input.token, input.key, {
      tip: input.tip, express: input.express, shipmentRates: parseShipmentRates(input.shippingRates), pickOnPage: deps.checkoutUi !== "hosted",
      reviewZeroDue: input.reviewZeroDue === true,
      braintreeSCA: braintreeScaAllowed(deps),
      modes: checkoutProviderModes(deps, adyen), paypalWallets: deps.paypalWallets,
      ...(deps.paypalPrimary ? { paypalLive: deps.paypal?.live } : deps.adyenPrimary ? { adyenLive: adyen?.live } : deps.hostedCardPrimary ? { hostedCard }
        : deps.braintreePrimary ? { braintreeLive: deps.braintreeLive } : { subscriptionShippingRateId: input.shippingRate || null }),
    });
    if (prepared.kind === "review") {
      const cartVersion = prepared.checkout.cartVersion ?? 0;
      return {
        kind: "review",
        checkout: prepared.checkout,
        cartVersion,
        terms: zeroDueTermsOf(prepared.checkout, input.token, cartVersion),
      };
    }
    if (prepared.kind === "created") {
      const { checkout } = prepared;
      if (checkout.totalMinor === 0n && checkout.mode === "payment") {
        if (input.reviewZeroDue) {
          await withTx(db, (tx) => releaseCheckout(tx, checkout.orgId, checkout.checkoutId), { orgId: checkout.orgId });
          throw new CheckoutRefused("unavailable", "Review your order before placing it.");
        }
        const paid = await placeFreeOrder(db, checkout);
        return input.express ? { ...paid, checkout } : paid;
      }
      if (checkout.paypalRoute) return await startPayPal(db, deps, checkout, input.token);
      if (checkout.adyenRoute && adyen) return await startAdyen(db, deps, adyen, checkout, input.token);
      if (checkout.braintreeRoute) return await startBraintree(db, deps, checkout, input.token, input.requestOrigin);
      if (checkout.hostedCardRoute) return await startHostedCard(db, deps, checkout, input.token);
    } else if (deps.paypalPrimary || deps.adyenPrimary || deps.hostedCardPrimary || deps.braintreePrimary) {
      throw new CheckoutRefused("cart_completed", PAID_CART_MESSAGE);
    }
    if (!stripe) throw new CheckoutRefused("cart_completed", PAID_CART_MESSAGE);
    const result = prepared.kind === "paid" ? prepared : await finishStripe(db, { ...deps, stripe }, prepared.checkout, { reviewZeroDue: input.reviewZeroDue === true });
    if (result.kind === "redirect") return { kind: "redirect", url: result.url, ...(input.express && prepared.kind === "created" && { checkout: prepared.checkout }) };
    if (result.kind === "page") return { kind: "payment", clientSecret: result.clientSecret, sessionId: result.sessionId, checkout: result.checkout };
    if ("free" in result && result.free) return input.express && prepared.kind === "created" ? { ...result, checkout: prepared.checkout } : result;
    // Stripe says an earlier session of this cart is paid, before its webhook made the order. As once the cart is completed: the receipt only in
    // the browser that paid, the paid card for anyone else. Not `free`: no confirmation is sent.
    const cart = await cartOfLink(db, deps, input.token, input.key);
    if (!cart || !input.browserCompleted?.(cart)) return { kind: "refused", reason: "cart_completed", message: PAID_CART_MESSAGE, ...(cart && { orgId: cart.orgId }) };
    return { kind: "paid", sessionId: result.sessionId };
  } catch (error) {
    if (error instanceof CheckoutNotConfigured) return { kind: "not_configured" };
    if (!(error instanceof CheckoutRefused)) throw error;
    const cart = input.key ? await cartOfLink(db, deps, input.token, input.key) : undefined;
    // The link of a paid cart goes to its order's thank-you page in the browser that paid, as a link of the same cart did while it was being paid.
    // Never `free`: the confirmation of a free order was sent when it was placed.
    const paid = error.reason === "cart_completed" && cart && input.browserCompleted?.(cart) ? await paidSessionOf(db, deps, cart) : null;
    if (paid) return { kind: "paid", ...paid };
    return { kind: "refused", reason: error.reason, message: error.message, ...(error.validationErrors && { validationErrors: error.validationErrors }), ...(cart && { orgId: cart.orgId }) };
  }
}

async function confirmedZeroDueReceipt(
  db: Db,
  deps: CheckoutDeps,
  claims: ZeroDueConfirmClaims,
): Promise<{ sessionId: string; successUrl: string | null } | null> {
  const [row] = await db.select({
    sessionId: orders.stripeCheckoutSessionId,
    successUrl: carts.successUrl,
  }).from(orders)
    .innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
    .where(and(
      eq(checkouts.orgId, claims.orgId),
      eq(checkouts.cartId, claims.cartId),
      eq(checkouts.cartVersion, claims.cartVersion),
      eq(checkouts.checkoutHandle, claims.idemKey),
      eq(checkouts.status, "completed"),
      sql`starts_with(${orders.stripeCheckoutSessionId}, 'free_')`,
    ))
    .orderBy(desc(orders.placedAt), desc(orders.id))
    .limit(1);
  if (!row?.sessionId) return null;
  const state = await resolveSession(db, deps, row.sessionId);
  return state.kind === "order" ? { sessionId: row.sessionId, successUrl: row.successUrl } : null;
}

async function hasInFlightZeroDue(db: Db, claims: ZeroDueConfirmClaims): Promise<boolean> {
  const [row] = await db.select({ id: checkouts.id }).from(checkouts)
    .where(and(
      eq(checkouts.orgId, claims.orgId),
      eq(checkouts.cartId, claims.cartId),
      eq(checkouts.cartVersion, claims.cartVersion),
      eq(checkouts.checkoutHandle, claims.idemKey),
      eq(checkouts.status, "open"),
    ))
    .limit(1);
  return Boolean(row);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Idempotent POST confirmation for a zero-due / stored-value-covered checkout reviewed on GET. */
export async function confirmZeroDueSession(
  db: Db,
  deps: CheckoutDeps,
  input: {
    token: string;
    key: string;
    tip?: unknown;
    shippingRate?: string;
    shippingRates?: string;
    hostOrgId?: string;
    claims: ZeroDueConfirmClaims;
  },
): Promise<ConfirmZeroDueOutcome> {
  const { claims } = input;
  if (!input.key || claims.cartToken !== input.token) {
    return { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." };
  }
  if (input.hostOrgId && input.hostOrgId !== claims.orgId) {
    return { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." };
  }
  return await withOrg(claims.orgId, async () => {
    const cart = await cartOfLink(db, deps, input.token, input.key);
    if (!cart || cart.orgId !== claims.orgId || cart.cartId !== claims.cartId) {
      return { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." };
    }
    const existing = await confirmedZeroDueReceipt(db, deps, claims);
    if (existing) {
      return {
        kind: "paid",
        sessionId: existing.sessionId,
        orgId: claims.orgId,
        cartId: claims.cartId,
        successUrl: existing.successUrl,
        duplicate: true,
      };
    }
    const adyen = deps.adyen?.(deps.paymentsShop ?? "");
    const configured = isCheckoutPaymentConfigured(deps, adyen);
    try {
      const prepared = await prepareCheckout(db, deps, input.token, input.key, {
        tip: input.tip !== undefined ? input.tip : claims.tip,
        shipmentRates: parseShipmentRates(input.shippingRates),
        subscriptionShippingRateId: input.shippingRate || null,
        pickOnPage: deps.checkoutUi !== "hosted",
        zeroDueOnly: !configured,
        confirmZeroDue: {
          cartVersion: claims.cartVersion,
          expectedDigest: claims.digest,
          cartToken: input.token,
          checkoutHandle: claims.idemKey,
        },
      });
      if (prepared.kind === "paid") {
        const replay = await confirmedZeroDueReceipt(db, deps, claims);
        if (replay) {
          return {
            kind: "paid",
            sessionId: replay.sessionId,
            orgId: claims.orgId,
            cartId: claims.cartId,
            successUrl: replay.successUrl,
            duplicate: true,
          };
        }
        return { kind: "refused", reason: "cart_completed", message: PAID_CART_MESSAGE, orgId: claims.orgId };
      }
      const paid = await completeZeroDueCheckout(db, deps, prepared.checkout, {
        cartToken: input.token,
        cartVersion: claims.cartVersion,
        expectedDigest: claims.digest,
      });
      return {
        kind: "paid",
        sessionId: paid.sessionId,
        free: true,
        orgId: claims.orgId,
        cartId: claims.cartId,
        successUrl: paid.successUrl,
        commitMs: paid.commitMs,
      };
    } catch (error) {
      if (error instanceof CheckoutNotConfigured) return { kind: "not_configured" };
      if (!(error instanceof CheckoutRefused)) throw error;
      if (error.reason === "cart_completed" || error.reason === "in_progress") {
        const deadline = error.reason === "in_progress" ? Date.now() + 5_000 : Date.now();
        for (;;) {
          const replay = await confirmedZeroDueReceipt(db, deps, claims);
          if (replay) {
            return {
              kind: "paid",
              sessionId: replay.sessionId,
              orgId: claims.orgId,
              cartId: claims.cartId,
              successUrl: replay.successUrl,
              duplicate: true,
            };
          }
          if (Date.now() >= deadline) break;
          if (!(await hasInFlightZeroDue(db, claims))) {
            const finalReplay = await confirmedZeroDueReceipt(db, deps, claims);
            if (finalReplay) {
              return {
                kind: "paid",
                sessionId: finalReplay.sessionId,
                orgId: claims.orgId,
                cartId: claims.cartId,
                successUrl: finalReplay.successUrl,
                duplicate: true,
              };
            }
            break;
          }
          await pause(50);
        }
      }
      return {
        kind: "refused",
        reason: error.reason,
        message: error.message,
        orgId: claims.orgId,
        ...(error.validationErrors && { validationErrors: error.validationErrors }),
      };
    }
  });
}

const PAID_CART_CANDIDATES = 5;
const HANDLE_PROVIDERS = ["braintree", "adyen", "nmi", "authorizenet", "paypal"] as const;
/**
 * The receipt key of a paid cart's order: its session id (for Stripe/free) or checkout handle (for handle-keyed providers like PayPal and
 * Braintree), when the thank-you page shows that order by it (resolveSession: inside the status-link window, its customer not erased, a browser
 * checkout, this server's payments shop). Null otherwise, and then no receipt key is told.
 * The order is the one the cart's own checkout made (`cs_`, `free_`, or a handle-keyed provider checkout); a subscription's renewal orders hang on
 * later checkouts of the same cart under `invoice:` ids, which are no receipt key.
 * A cart whose payment failed is paid again from a new checkout, so it can have several orders: the newest one the page shows is the receipt (an
 * order cancelled by a failed payment is not_completed there). Each is looked up in the database only (resolveSession asks no provider for an
 * order it finds), and only the newest few.
 */
async function paidSessionOf(db: Db, deps: CheckoutDeps, cart: { orgId: string; cartId: string }): Promise<{ sessionId: string; checkoutHandle?: string } | null> {
  const candidates = await db.select({
    sessionId: orders.stripeCheckoutSessionId,
    checkoutHandle: checkouts.checkoutHandle,
    paymentProvider: checkouts.paymentProvider,
  }).from(orders)
    .innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, cart.orgId), eq(checkouts.cartId, cart.cartId),
      or(
        sql`starts_with(${orders.stripeCheckoutSessionId}, 'cs_')`,
        sql`starts_with(${orders.stripeCheckoutSessionId}, 'free_')`,
        and(inArray(checkouts.paymentProvider, HANDLE_PROVIDERS), sql`${checkouts.checkoutHandle} is not null`),
      )))
    .orderBy(desc(orders.placedAt), desc(orders.id)).limit(PAID_CART_CANDIDATES);
  for (const { sessionId, checkoutHandle, paymentProvider } of candidates) {
    if (sessionId && (sessionId.startsWith("cs_") || isFreeSession(sessionId))) {
      if ((await resolveSession(db, deps, sessionId)).kind === "order") return { sessionId };
    } else if (paymentProvider && HANDLE_PROVIDERS.includes(paymentProvider as (typeof HANDLE_PROVIDERS)[number]) && checkoutHandle) {
      if ((await resolveSession(db, deps, { checkoutHandle })).kind === "order") return { sessionId: checkoutHandle, checkoutHandle };
    }
  }
  return null;
}

/**
 * The cart a checkout link names, found as `prepare` (start.ts) finds it: by its token and the hash of its secret key, in this server's payments
 * shop when two shops share the token. Undefined for a wrong key, or a cart of a shop this server does not take payments for.
 */
async function cartOfLink(db: Db, deps: Pick<CheckoutDeps, "paymentsShop">, token: string, key: string): Promise<{ orgId: string; cartId: string } | undefined> {
  const rows = await db.select({ orgId: carts.orgId, id: carts.id }).from(carts)
    .where(and(eq(carts.token, token), eq(carts.keySha256, createHash("sha256").update(key).digest("hex")))).limit(2);
  const found = rows.length === 1 ? rows[0] : rows.find((row) => row.orgId === deps.paymentsShop);
  return found && servesShop(deps.paymentsShop, found.orgId) ? { orgId: found.orgId, cartId: found.id } : undefined;
}

async function walletReturnProvider(
  db: Db,
  deps: Pick<CheckoutDeps, "paymentsShop">,
  token: string,
  key: string,
  handle: string,
): Promise<"paypal" | "braintree" | null> {
  const keyHash = createHash("sha256").update(key).digest("hex");
  const rows = await db.select({ orgId: carts.orgId, provider: checkouts.paymentProvider }).from(checkouts)
    .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
    .where(and(
      eq(carts.token, token),
      eq(carts.keySha256, keyHash),
      eq(checkouts.checkoutHandle, handle),
      deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
      inArray(checkouts.paymentProvider, ["paypal", "braintree"]),
    ))
    .limit(2);
  const found = rows.length === 1 ? rows[0] : rows.find((row) => row.orgId === deps.paymentsShop);
  if (!found || !servesShop(deps.paymentsShop, found.orgId)) return null;
  return found.provider === "paypal" || found.provider === "braintree" ? found.provider : null;
}

async function paymentState(deps: CheckoutDeps, sessionId: string): Promise<PaymentAnswer> {
  if (!deps.stripe) return "unknown";
  try {
    const session = await deps.stripe.retrieveSession(sessionId, { timeoutMs: CLOSE_BUDGET_MS, retries: 0 });
    return paymentAnswer(session);
  } catch (error) {
    logger.warn("checkout.thanks.session_lookup_failed", { sessionId, reason: error instanceof Error ? error.message : String(error) });
    return "unknown";
  }
}

type OrderRow = typeof orders.$inferSelect;
/** What the thank-you page needs of a checkout line while its order is on its way: which product images to allow. */
export type PendingLine = { variantId: string | null; productId: string | null };

/**
 * Where a session's order stands, for the thank-you page and for its status endpoint, so the two never disagree. `pending`: no order yet, and
 * the session can still be paid, the webhook is on its way, the bank has not confirmed, or Stripe could not be asked.
 * `not_completed`: the session expired unpaid or the payment failed before it took money.
 */
export type SessionState =
  | { kind: "unknown_session" }
  | { kind: "not_completed"; orgId: string; cartId: string; shopName?: string; logoUrl?: string | null }
  | { kind: "pending"; orgId: string; cartId: string; pending: PendingKind; lines: PendingLine[]; shopName?: string; logoUrl?: string | null }
  | { kind: "order"; orgId: string; cartId: string; order: OrderRow; shopName?: string; logoUrl?: string | null };

/**
 * `reconcile`: the late-webhook fallback of the thank-you page (status-reconcile.ts). Without it, the answer is what it always was.
 * `{ checkoutHandle }`: an Adyen checkout's receipt key, its random 32-byte handle (the key its return address carries, src/checkout/adyen.ts).
 * It opens the order once the signed webhook has made it, under the same window and erasure rules as a session id; before that it opens nothing.
 */
type HandleCheckout = {
  orgId: string;
  id: string;
  paymentProvider: (typeof checkouts.$inferSelect)["paymentProvider"];
  providerAccountId: string | null;
  merchantAccountId: string | null;
  providerSessionId: string | null;
  providerPaymentId: string | null;
  currency: string;
  version: number;
  status: (typeof checkouts.$inferSelect)["status"];
  expiresAt: Date;
};

const inflightHandleStatus = new Map<string, Promise<PaymentAnswer | "order">>();

async function handlePaymentState(db: Db, deps: CheckoutDeps, checkout: HandleCheckout, reconcile: StatusReconciler | undefined): Promise<PaymentAnswer | "order"> {
  const provider = checkout.paymentProvider;
  if (provider !== "braintree" && provider !== "paypal") return "processing";
  const now = new Date();
  if (checkout.version <= 1 && !checkout.providerPaymentId) {
    return checkout.expiresAt <= now ? "not_completed" : "open";
  }
  if (!reconcile) return "processing";
  const key = `${checkout.orgId}:${checkout.id}`;
  const running = inflightHandleStatus.get(key);
  if (running) return running;
  const work = checkHandleProvider(db, deps, checkout, now).finally(() => { inflightHandleStatus.delete(key); });
  inflightHandleStatus.set(key, work);
  return work;
}

async function checkHandleProvider(db: Db, deps: CheckoutDeps, checkout: HandleCheckout, now: Date): Promise<PaymentAnswer | "order"> {
  const call = { timeoutMs: CLOSE_BUDGET_MS, retries: 0 as const };
  try {
    return await withOrg(checkout.orgId, async () => {
      const opKey = checkout.paymentProvider === "braintree" ? `bt_confirm_${checkout.id}` : `paypal_confirm_${checkout.id}`;
      const [op] = checkout.providerAccountId && checkout.merchantAccountId
        ? await db.select({ state: providerOperations.state, remoteId: providerOperations.remoteId })
            .from(providerOperations)
            .where(and(
              eq(providerOperations.orgId, checkout.orgId),
              eq(providerOperations.paymentProvider, checkout.paymentProvider!),
              eq(providerOperations.providerAccountId, checkout.providerAccountId),
              eq(providerOperations.merchantAccountId, checkout.merchantAccountId),
              eq(providerOperations.operationKey, opKey),
            )).limit(1)
        : [];
      if (op?.state === "refused" && !checkout.providerPaymentId) {
        await withTx(db, tx => releaseCheckout(tx, checkout.orgId, checkout.id, {
          stripeSessionId: checkout.providerSessionId,
          route: checkout,
          paypalRefused: checkout.paymentProvider === "paypal",
        }), { orgId: checkout.orgId }).catch(() => {});
        return "not_completed";
      }

      if (checkout.paymentProvider === "braintree") {
        const gateway = await checkoutGateway(db, deps, checkout);
        if (!gateway) return op ? "processing" : (checkout.expiresAt <= now ? "not_completed" : "unknown");
        const paymentId = checkout.providerPaymentId ?? op?.remoteId ?? null;
        const found = paymentId
          ? await gateway.inspect(paymentId, call).then(r => r.ok ? ({ ok: true as const, value: r.value.payment }) : r)
          : await gateway.findOperation(opKey, call);
        if (!found.ok) return "unknown";
        const payment = found.value && "state" in found.value ? found.value : null;
        if (!payment) {
          if (op?.state === "sent" || op?.state === "unknown") return "processing";
          return checkout.expiresAt <= now ? "not_completed" : "open";
        }
        if (payment.state === "paid" || payment.state === "authorized") {
          await settleBraintreeCheckout(db, gateway.route, payment, now);
          return "order";
        }
        if (payment.state === "declined" || payment.state === "voided" || payment.state === "expired") {
          const released = await withTx(db, tx => releaseCheckout(tx, checkout.orgId, checkout.id, {
            stripeSessionId: checkout.providerSessionId,
            route: checkout,
          }), { orgId: checkout.orgId }).catch(() => false);
          if (!released && payment.paymentId) await settleBraintreeCheckout(db, gateway.route, payment, now).catch(() => {});
          return "not_completed";
        }
        return payment.state === "processing" ? "processing" : "unknown";
      }

      const gateway = await hostedGateway(db, deps, checkout);
      if (!gateway) return op ? "processing" : (checkout.expiresAt <= now ? "not_completed" : "unknown");
      let payment = null;
      const found = await gateway.findOperation(opKey, call);
      if (found.ok && found.value && "state" in found.value) {
        payment = found.value;
      } else if (checkout.providerSessionId) {
        const status = await gateway.retrieveSessionStatus(checkout.providerSessionId, call);
        if (!status.ok) return "unknown";
        payment = status.value;
      } else if (!found.ok) {
        return "unknown";
      }
      if (!payment) {
        if (op?.state === "sent" || op?.state === "unknown") return "processing";
        return checkout.expiresAt <= now ? "not_completed" : "open";
      }
      if (payment.paymentId && (payment.state === "paid" || payment.state === "authorized")) {
        await settleGatewayCheckout(db, gateway.route, payment, now);
        return "order";
      }
      if (payment.state === "declined" || payment.state === "voided" || payment.state === "expired") {
        if (payment.paymentId) {
          await settleGatewayCheckout(db, gateway.route, payment, now).catch(() => {});
        } else {
          await withTx(db, tx => releaseCheckout(tx, checkout.orgId, checkout.id, {
            stripeSessionId: checkout.providerSessionId,
            route: checkout,
            paypalRefused: true,
          }), { orgId: checkout.orgId }).catch(() => {});
        }
        return "not_completed";
      }
      if (payment.state === "processing") return "processing";
      if (payment.state === "open" || payment.state === "action") {
        return checkout.expiresAt <= now ? "not_completed" : "open";
      }
      return "unknown";
    });
  } catch (error) {
    logger.warn("checkout.thanks.handle_reconcile_failed", {
      orgId: checkout.orgId, checkoutId: checkout.id, provider: checkout.paymentProvider,
      reason: error instanceof Error ? error.message : String(error),
    });
    return "unknown";
  }
}

export async function resolveSession(db: Db, deps: CheckoutDeps, key: string | { checkoutHandle: string }, reconcile?: StatusReconciler, forPage = false): Promise<SessionState> {
  const handle = typeof key === "string" ? null : key.checkoutHandle;
  const sessionId = typeof key === "string" ? key : "";
  // Only a Stripe Checkout Session id, or the id of an order with nothing to pay (`free_<checkout id>`, made here and held by no other system), is a receipt key.
  // A direct (agent) order's key is its payment reference, which Stripe and other systems hold: it opens nothing.
  if (handle !== null ? !isCheckoutHandle(handle) : !sessionId.startsWith("cs_") && !isFreeSession(sessionId)) return { kind: "unknown_session" };
  // cm__checkouts.stripe_session_id and checkout_handle are each unique across orgs, and unguessable, so either finds the order.
  const candidates = await db.select({
    orgId: checkouts.orgId, id: checkouts.id, paymentProvider: checkouts.paymentProvider,
    providerAccountId: checkouts.providerAccountId, merchantAccountId: checkouts.merchantAccountId,
    providerSessionId: checkouts.providerSessionId, providerPaymentId: checkouts.providerPaymentId,
    currency: checkouts.currency, version: checkouts.version,
    cartId: checkouts.cartId, status: checkouts.status, lines: checkouts.lines, agentSource: checkouts.agentSource, expiresAt: checkouts.expiresAt,
  }).from(checkouts)
    .where(and(handle !== null ? and(eq(checkouts.checkoutHandle, handle), inArray(checkouts.paymentProvider, HANDLE_PROVIDERS)) : eq(checkouts.stripeSessionId, sessionId),
      deps.paymentsShop ? eq(checkouts.orgId, deps.paymentsShop) : undefined)).limit(2);
  const checkout = candidates.length === 1 ? candidates[0] : undefined;
  // An agent's order is reached by its signed status link; the checkout's own id, which `free_` carries, is not a key the buyer or the agent was given.
  if (!checkout || (isFreeSession(sessionId) && checkout.agentSource)) return { kind: "unknown_session" };
  const brand = forPage ? await shopBrand(db, checkout.orgId) : {};
  const owner = { orgId: checkout.orgId, cartId: checkout.cartId, ...(brand.shopName && { shopName: brand.shopName }), ...(brand.logoUrl && { logoUrl: brand.logoUrl }) };
  // The order, and whether its customer was erased, in one read.
  let redacted = false;
  const orderOf = async () => {
    const [row] = await db.select({ order: orders, redactedAt: customers.redactedAt }).from(orders)
      .leftJoin(customers, and(eq(customers.orgId, orders.orgId), eq(customers.id, orders.customerId)))
      .where(and(eq(orders.orgId, checkout.orgId), eq(orders.checkoutId, checkout.id)));
    redacted = Boolean(row?.redactedAt);
    return row?.order;
  };
  let order = await orderOf();
  if (!order) {
    const fallback: ReconcileOutcome = checkout.status === "open" && sessionId.startsWith("cs_") && reconcile ? await reconcile.check(checkout, sessionId) : { kind: "skip" };
    const state = checkout.status === "expired" ? "not_completed"
      : fallback.kind === "answer" ? fallback.answer
      : fallback.kind === "order" ? "order"
      : handle ? await handlePaymentState(db, deps, checkout, reconcile)
      : await paymentState(deps, sessionId);
    const pending = (pending: PendingKind): SessionState => ({ kind: "pending", ...owner, pending, lines: checkout.lines as PendingLine[] });
    if (state !== "order" && state !== "open" && state !== "not_completed") return pending(state);

    // A busy cart can hide an uncommitted order. The key share ends before the final order lookup.
    const [cart] = state !== "order" && checkout.status !== "expired"
      ? await db.select({ id: carts.id }).from(carts).where(and(eq(carts.orgId, checkout.orgId), eq(carts.id, checkout.cartId))).for("key share", { skipLocked: true })
      : [];
    order = await orderOf();
    if (!order) {
      if (state !== "not_completed" || (checkout.status !== "expired" && !cart)) return pending("confirming");
      return { kind: "not_completed", ...owner };
    }
  }
  // The session id is a key that never changes and sits in the buyer's browser history: it opens the order for as long as a signed status link
  // does, and never once the customer is erased (as src/customer/status.ts refuses one).
  if (Date.now() - order.placedAt.getTime() > STATUS_LINK_TTL_MS) return { kind: "unknown_session" };
  if (redacted) return { kind: "unknown_session" };
  // A payment that failed after the order was made: nothing was bought and nothing was taken, so the page says so and reports no completed
  // checkout. A cancelled order that did take money (a held order marked refunded) is not that: its page says what happened to the money.
  if ((order.status === "cancelled" || order.financialStatus === "voided") && order.capturedMinor === 0n) return { kind: "not_completed", ...owner };
  return { kind: "order", ...owner, order };
}

export type ClosingState =
  | { kind: "unknown_session" }
  /** Nothing was bought and nothing was taken. */
  | { kind: "not_completed"; orgId: string; cartId: string; shopName?: string; logoUrl?: string | null }
  /** No order yet: the webhook is on its way (`paid`), the payment is processing, or Stripe could not be asked (`unknown`). */
  | { kind: "pending"; orgId: string; cartId: string; pending: PendingKind; lines: PendingLine[]; shopName?: string; logoUrl?: string | null }
  | {
    kind: "order"; orgId: string; cartId: string; shopName?: string; logoUrl?: string | null; order: OrderRow; lines: (typeof orderLines.$inferSelect)[]; discounts: (typeof orderDiscounts.$inferSelect)[];
    /** What the page shows of the shop and the order's gift cards, and each line's thumbnail (page-data.ts): the read that gives the analytics their catalog ids. */
    read: PageShop;
    /** A refund is in flight on a cancelled order: its money is on its way. */
    refundPending: boolean;
    /** What checkout_completed may report; absent while the order is unpaid, held or cancelled. */
    analytics: ReturnType<typeof orderAnalytics> | undefined;
  };

export async function closingState(db: Db, deps: CheckoutDeps, sessionId: string | { checkoutHandle: string }, reconcile?: StatusReconciler): Promise<ClosingState> {
  const state = await resolveSession(db, deps, sessionId, reconcile, true);
  if (state.kind !== "order") return state;
  const { order, shopName, logoUrl } = state;
  const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)));
  const discounts = await db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, order.orgId), eq(orderDiscounts.orderId, order.id)));
  const read = await readPageShop(db, order.orgId, { lines, orderId: order.id, urls: deps });
  const { legacy } = read.catalog;
  // checkout_completed is reported only for an order that has been paid. One still waiting for a delayed payment reports nothing
  // (and its page, with no script, does not mark the order as reported, so the page that shows it paid does).
  // The same holds while a person is still looking at the payment: nothing is confirmed, so nothing is reported.
  const analytics = order.financialStatus === "pending" || order.holdReason !== null || order.status === "cancelled" ? undefined : orderAnalytics({ ...order, lines, discounts }, legacy, await analyticsCustomer(db, order));
  // Only a cancelled order's page says where its money is, and it says so from the refunds' own statuses: one in flight is on its way (its success
  // sends the shopper a notice), none in flight and money still held means the refund failed and nothing is on its way.
  const [inFlight] = order.status === "cancelled"
    ? await db.select({ id: refunds.id }).from(refunds).where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), eq(refunds.status, "pending"))).limit(1)
    : [];
  return { kind: "order", orgId: order.orgId, cartId: state.cartId, shopName, logoUrl, order, lines, discounts, read, refundPending: Boolean(inFlight), analytics };
}

export type DirectAddress = {
  name?: string | null;
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

export type DirectPaymentCharge =
  | { kind: "payment_method"; paymentMethod: string }
  | { kind: "card_token"; cardToken: string }
  | { kind: "shared_payment_token"; token: string };

export type DirectCharge = (ctx: {
  checkout: Created; amountMinor: bigint; currency: string;
  /** The attempt's fixed provider key. It is the same on every try of this payment. */
  idempotencyKey: string;
  attemptId: string;
}) => Promise<PaymentIntentResult>;

export type DirectCompleteInput = {
  token: string;
  key: string;
  source: AgentSource;
  agentProfileUrl?: string | null;
  selectedShippingOptionId?: string | null;
  buyer: { email: string; name?: string | null; phone?: string | null };
  shippingAddress?: DirectAddress | null;
  billingAddress?: DirectAddress | null;
  payment: DirectPaymentCharge | null;
  /** The agent's own request key. It does not reach the provider: the payment attempt has a fixed key of its own. */
  idempotencyKey: string;
  /** What the agent was shown. The checkout is charged only when its total, after tax, is exactly this amount in this currency. */
  expected?: { totalMinor: bigint; currency: string };
  /** Optional custom charge executor (e.g. contract-tested delegated payment stub adapter). */
  charge?: DirectCharge;
  now?: () => Date;
};

export type DirectCompleteOutcome =
  | { kind: "not_configured" }
  | { kind: "refused"; reason: RefusalReason; message: string }
  /** The total after tax is not the one the agent was shown. Nothing was charged and the hold is given back. */
  | { kind: "total_changed"; totalMinor: bigint; currency: string }
  /** The payment may have been taken (the provider did not answer, or is still processing it). The stock stays held; the same request, sent again, finishes it. */
  | { kind: "payment_pending"; message: string }
  | { kind: "payment_failed"; code: string; message: string; requiresAction?: boolean }
  | { kind: "paid"; sessionId: string; order: OrderRow | null }
  | { kind: "completed"; order: OrderRow; checkoutId: string; paymentIntentId: string | null; lines: (typeof orderLines.$inferSelect)[]; discounts: (typeof orderDiscounts.$inferSelect)[] };

/** What settling a direct order needs of the buyer, kept with the payment attempt so the order can follow a charge even when the agent never comes back. */
export type DirectContext = {
  buyer: DirectCompleteInput["buyer"];
  shippingAddress: DirectAddress | null;
  billingAddress: DirectAddress | null;
};

type Settleable = { orgId: string; checkoutId: string; currency: string; totalMinor: bigint; shippingMinor: bigint; taxMinor?: bigint; offer: Created["offer"] };

/** An attempt in one of these states ended without an order. */
const ENDED_STATUSES: AgentPaymentStatus[] = ["declined", "canceled", "abandoned"];

const PAYMENT_PENDING = "The payment is still being confirmed. Your stock is held. Send the same request again to finish it.";

/** The attempt moves only forward, and only from a state that allows it, so two requests on one attempt cannot undo each other. */
const FROM: Record<AgentPaymentStatus, AgentPaymentStatus[]> = {
  pending: [], unknown: ["pending", "unknown"], succeeded: ["pending", "unknown", "succeeded"], settled: ["succeeded"],
  declined: [], canceled: [], abandoned: [],
};
export async function moveAttempt(db: Db, orgId: string, attemptId: string, to: AgentPaymentStatus, fields: Partial<typeof agentPaymentAttempts.$inferInsert> = {}) {
  const moved = await db.update(agentPaymentAttempts).set({ ...fields, status: to, updatedAt: new Date() })
    .where(and(eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.id, attemptId), inArray(agentPaymentAttempts.status, FROM[to])))
    .returning({ id: agentPaymentAttempts.id });
  return moved.length > 0;
}

/** The order that follows a payment the provider took. Idempotent: the order is keyed by the payment, so settling twice makes one order. */
export async function settleDirectOrder(
  db: Db, deps: Pick<CheckoutDeps, "stripe">, c: Settleable, ctx: DirectContext,
  paid: { id: string; amountReceived: number; currency: string; chargeId: string | null } | null,
  taxCalculationId: string | null, attemptId: string | null, now: Date,
): Promise<{ order: OrderRow; lines: (typeof orderLines.$inferSelect)[]; discounts: (typeof orderDiscounts.$inferSelect)[] }> {
  const sessionId = paid?.id || `free_${c.checkoutId}`;
  const billingAddr = ctx.billingAddress ?? ctx.shippingAddress;
  const ship = ctx.shippingAddress;
  const sessionLike: SessionLike = {
    id: sessionId,
    payment_status: c.totalMinor === 0n ? "no_payment_required" : "paid",
    amount_total: paid ? paid.amountReceived : 0,
    currency: (paid?.currency ?? c.currency).toLowerCase(),
    payment_intent: paid?.id ?? null,
    charge_id: paid?.chargeId ?? null,
    client_reference_id: c.checkoutId,
    metadata: { org_id: c.orgId, checkout_id: c.checkoutId },
    customer_details: {
      email: ctx.buyer.email,
      name: ctx.buyer.name ?? null,
      phone: ctx.buyer.phone ?? null,
      business_name: null,
      individual_name: null,
      address: billingAddr?.country ? {
        line1: billingAddr.line1 ?? null, line2: billingAddr.line2 ?? null, city: billingAddr.city ?? null,
        state: billingAddr.state ?? null, postal_code: billingAddr.postalCode ?? null, country: billingAddr.country,
      } : null,
      tax_exempt: "none",
      tax_ids: [],
    },
    customer_email: ctx.buyer.email,
    collected_information: ship?.country ? {
      shipping_details: {
        name: ship.name ?? ctx.buyer.name ?? null,
        address: {
          line1: ship.line1 ?? null, line2: ship.line2 ?? null, city: ship.city ?? null,
          state: ship.state ?? null, postal_code: ship.postalCode ?? null, country: ship.country,
        },
      },
    } : null,
    ...(c.offer ? {
      shipping_options: c.offer.options.map((o) => ({ shipping_amount: Number(o.amountMinor), shipping_rate: o.id })),
      shipping_cost: { amount_subtotal: Number(c.shippingMinor), amount_total: Number(c.shippingMinor), shipping_rate: c.offer.options[0]?.id },
    } : {}),
    total_details: { amount_tax: Number(c.taxMinor ?? 0n), amount_shipping: Number(c.shippingMinor) },
  };

  let createdOrderId: string | undefined;
  const { livemode } = paymentsFor(c.orgId);
  const txStart = !livemode && serverTimingEnabled() ? performance.now() : undefined;
  // Its numbers before the transaction opens (src/db/shop-counters.ts): the order's transaction then holds no counter lock.
  const counters = await preallocateCheckoutOrderCounters(db, c.orgId, c.checkoutId);
  const settled = await withPreallocatedOrder(counters, () => withTx(db, async (tx) => {
    const stored = await tx.update(checkouts).set({ stripeSessionId: sessionId, version: sql`${checkouts.version} + 1` })
      .where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open"))).returning({ id: checkouts.id });
    // Money was taken, so the order is made whatever state the checkout is in. A closed checkout under a taken payment is a bug elsewhere: say so.
    if (!stored.length) logger.error("checkout.agent_payment_settled_on_closed_checkout", new Error("checkout was not open"), { orgId: c.orgId, checkoutId: c.checkoutId });
    const made = await ensureOrder(tx, { orgId: c.orgId, eventId: `direct:${sessionId}`, now }, sessionLike, { livemode });
    if (!made) throw new Error(`ensureOrder returned null for checkout ${c.checkoutId}`);
    // Settle the attempt and read the two independent collections in one round trip while stock is locked.
    const settle = attemptId ? sql`with settled as (
      update ${agentPaymentAttempts} set status = 'settled', settlement_context = null, updated_at = ${new Date().toISOString()}
      where org_id = ${c.orgId} and id = ${attemptId} and status = 'succeeded'
    )` : sql``;
    const lineFields = allColumns(orderLines);
    const discountFields = allColumns(orderDiscounts);
    type Rows = (string | null)[][];
    const { rows: [detail] } = await tx.execute<{ lines: Rows; discounts: Rows }>(sql`${settle}
      select coalesce((select json_agg(${packRow(lineFields)}) from ${orderLines}
                where org_id = ${c.orgId} and order_id = ${made.order.id}), '[]') as lines,
             coalesce((select json_agg(${packRow(discountFields)}) from ${orderDiscounts}
                where org_id = ${c.orgId} and order_id = ${made.order.id}), '[]') as discounts`);
    const lines = detail.lines.map(row => unpackRow(lineFields, row));
    const discounts = detail.discounts.map(row => unpackRow(discountFields, row));
    if (made.created) createdOrderId = made.order.id;
    return { order: made.order, lines, discounts };
  }));
  if (txStart !== undefined && createdOrderId) {
    await recordOrderCommit(db, c.orgId, createdOrderId, performance.now() - txStart);
  }
  return settled;
}

const contextOf = (input: DirectCompleteInput): DirectContext => ({ buyer: input.buyer, shippingAddress: input.shippingAddress ?? null, billingAddress: input.billingAddress ?? null });

const resumeCheckout = projection(getTableColumns(checkouts), "checkout");
const resumeAttempt = projection(getTableColumns(agentPaymentAttempts), "attempt");
const resumeResult = {
  columns: sql`${resumeCheckout.columns}, ${resumeAttempt.columns}`,
  selection: [...resumeCheckout.selection, ...resumeAttempt.selection],
};
const liveCheckout = prepared<[token: string, hash: string, statuses: readonly string[]],
  { checkout: typeof checkouts.$inferSelect; attempt: typeof agentPaymentAttempts.$inferSelect }>("resumable_checkout", sql`
  select ${resumeResult.columns} from ${carts}
  join ${checkouts} on ${checkouts.orgId} = ${carts.orgId} and ${checkouts.cartId} = ${carts.id} and ${checkouts.status} = 'open'
  join ${agentPaymentAttempts} on ${agentPaymentAttempts.orgId} = ${checkouts.orgId} and ${agentPaymentAttempts.checkoutId} = ${checkouts.id}
    and ${agentPaymentAttempts.status} = any($3::text[])
  where ${carts.token} = $1 and ${carts.keySha256} = $2`, resumeResult);

/** An open checkout of this cart whose payment attempt is not final: the one a new completion must finish, not replace. */
async function resumableCheckout(db: Db, token: string, key: string) {
  const [row] = await liveCheckout(db, token, createHash("sha256").update(key).digest("hex"), LIVE_ATTEMPT_STATUSES);
  return row ?? null;
}

/**
 * Completes a checkout directly on the same cart, reservation, pricing, and order core as the browser checkout page.
 * Holds stock and discount uses via `prepareCheckout`, computes Stripe Tax if enabled, then charges outside any transaction through ONE durable
 * payment attempt per checkout (`cm__agent_payment_attempts`): its provider key is fixed when the row is written, so a lost response, a retry or
 * a restart replays the same charge instead of making another. A payment whose outcome is unknown keeps the stock held and is finished by the
 * next request on the cart or by `reconcileAgentPayments`. A decline or a cancelled buyer step gives the stock back; success makes the order.
 */
export async function completeDirectSession(db: Db, deps: CheckoutDeps, input: DirectCompleteInput): Promise<DirectCompleteOutcome> {
  const now = input.now ?? (() => new Date());
  if (!deps.stripe && !input.charge) return { kind: "not_configured" };

  // A payment already started for this cart is finished, not replaced: same checkout, same attempt, same provider key.
  const resumed = await resumableCheckout(db, input.token, input.key);
  if (resumed) return payAttempt(db, deps, input, rowCheckout(resumed.checkout), resumed.attempt, resumed.checkout.taxCalculationId, now, true);

  let prepared: Awaited<ReturnType<typeof prepareCheckout>>;
  try {
    prepared = await prepareCheckout(db, deps, input.token, input.key, {
      selectedShippingOptionId: input.selectedShippingOptionId,
      agentSource: input.source,
      agentProfileUrl: input.agentProfileUrl ?? null,
    }, now);
  } catch (error) {
    if (!(error instanceof CheckoutRefused)) throw error;
    return { kind: "refused", reason: error.reason, message: error.message };
  }
  if (prepared.kind === "paid") {
    const [existing] = await db.select().from(orders)
      .where(and(eq(orders.orgId, prepared.orgId), eq(orders.stripeCheckoutSessionId, prepared.sessionId)))
      .limit(1);
    return { kind: "paid", sessionId: prepared.sessionId, order: existing ?? null };
  }

  const c = prepared.checkout;
  const release = async () => { await withTx(db, (tx) => releaseCheckout(tx, c.orgId, c.checkoutId)); };

  // Subscriptions and gift-card split tender need the browser checkout flow (Stripe Checkout / Elements).
  if (c.mode === "subscription") {
    await release();
    return { kind: "refused", reason: "unavailable", message: "Subscription checkouts must be completed on the hosted checkout page." };
  }
  if (c.giftCards?.length) {
    await release();
    return { kind: "refused", reason: "unavailable", message: "Gift-card checkouts must be completed on the hosted checkout page." };
  }

  if (c.landedCostMode === "ddp") {
    const address = input.shippingAddress;
    if (!input.expected || !address || !c.deliveryAddress || address.country !== c.deliveryAddress.countryCode ||
        (address.state ?? null) !== (c.deliveryAddress.provinceCode ?? null) || (address.postalCode ?? null) !== (c.deliveryAddress.zip ?? null)) {
      await release();
      return { kind: "refused", reason: "landed_cost_unavailable", message: "Review the shipping address and duties before paying." };
    }
  }

  // Explicit calculation before charging, bound to the account chosen during preparation.
  let taxMinor = 0n;
  let taxCalculationId: string | null = null;
  if (c.taxRoute?.taxProvider || c.taxMode === "stripe_tax") {
    const addr = input.shippingAddress ?? input.billingAddress;
    if ((!deps.stripe && !deps.tax) || !addr?.country) {
      await release();
      return { kind: "refused", reason: "unavailable", message: "A shipping or billing address is required to calculate tax." };
    }
    try {
      const input = {
        currency: c.currency,
        address: { country: addr.country, state: addr.state, postalCode: addr.postalCode, line1: addr.line1, line2: addr.line2, city: addr.city },
        addressSource: c.shipping ? "shipping" as const : "billing" as const,
        lines: c.lines.map((l) => ({ reference: l.lineId, quantity: l.quantity, amountMinor: BigInt(l.unitMinor) * BigInt(l.quantity) - BigInt(l.discountMinor), ...taxLineFields(l) })),
        shippingMinor: c.shippingMinor,
      };
      const quote = deps.tax && c.taxRoute?.taxAccountId
        ? await quoteTax(deps.tax.id, deps.tax, { ...input, address: addressOf(input.address), scope: c.checkoutId, exempt: false },
            STRIPE_CLIENT_CALL, `tax-${c.checkoutId}`, { db, orgId: c.orgId, ...c.taxRoute })
        : await quoteStripeTax(deps.stripe!, input, `tax-${c.checkoutId}`);
      if ("lineTaxes" in quote && quote.lineTaxes) {
        for (const line of c.lines) line.taxMinor = quote.lineTaxes[line.lineId]?.toString();
      }
      taxCalculationId = quote.calculationId ?? c.checkoutId;
      taxMinor = quote.taxMinor;
      c.taxMinor = taxMinor;
      c.totalMinor += taxMinor;
      await withTx(db, (tx) => tx.update(checkouts).set({ lines: c.lines, taxCalculationId, taxMinor, totalMinor: c.totalMinor })
        .where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open"))));
    } catch (error) {
      await release();
      logger.error("checkout.agent_tax_failed", error, { orgId: c.orgId, checkoutId: c.checkoutId });
      return { kind: "refused", reason: "payment_provider", message: "Tax could not be calculated right now." };
    }
  }

  if (input.expected && (c.totalMinor !== input.expected.totalMinor || c.currency !== input.expected.currency)) {
    await release();
    return { kind: "total_changed", totalMinor: c.totalMinor, currency: c.currency };
  }

  if (c.totalMinor === 0n) {
    const done = await settleDirectOrder(db, deps, c, contextOf(input), null, taxCalculationId, null, now());
    return { kind: "completed", order: done.order, checkoutId: c.checkoutId, paymentIntentId: null, lines: done.lines, discounts: done.discounts };
  }
  if (!input.payment && !input.charge) {
    await release();
    return { kind: "payment_failed", code: "payment_required", message: "A payment instrument is required to complete this checkout." };
  }

  // The attempt is written, with its provider key, before the provider hears of the payment.
  const attemptId = randomUUIDv7();
  const [attempt] = await db.insert(agentPaymentAttempts).values({
    orgId: c.orgId, id: attemptId, checkoutId: c.checkoutId, providerKey: `agentpay_${attemptId}`,
    amountMinor: c.totalMinor, currency: c.currency, status: "pending", settlementContext: contextOf(input),
  }).returning();
  return payAttempt(db, deps, input, c, attempt, taxCalculationId, now, false);
}

/** A checkout row as the pieces payment and settlement need of `Created`. */
export function rowCheckout(row: typeof checkouts.$inferSelect): Created {
  return {
    kind: "created", orgId: row.orgId, cartId: row.cartId, checkoutId: row.id, currency: row.currency, buyerEmail: null,
    tipMinor: row.tipMinor, subtotalMinor: row.subtotalMinor, discountMinor: row.discountMinor, shippingMinor: row.shippingMinor ?? 0n, totalMinor: row.totalMinor ?? 0n,
    discountCodes: row.discountCodes, shipping: row.shippingOptions !== null, offer: row.shippingOptions, shipTo: [], taxMode: row.taxMode, taxesIncluded: row.taxesIncluded, mode: row.mode === "subscription" ? "subscription" : "payment",
    shopCountry: "", taxMinor: row.taxMinor ?? 0n, agentSource: row.agentSource, agentProfileUrl: row.agentProfileUrl, lines: row.lines as SnapshotLine[], expiresAt: row.expiresAt,
    // Only the checkout page and its Stripe session read this; a stored agent checkout is paid through a payment intent and takes the phone the agent sent.
    shippingPhone: "DONT_INCLUDE",
    attributes: row.attributes,
  };
}

/**
 * `resumed`: this attempt was started by an earlier request, so the provider may already hold its payment. Only the provider's own answer may end
 * such an attempt. A refusal made here (`local`: a token this server cannot read, one that expired or was spent) never reached the provider and says
 * nothing about the earlier try, so the provider is asked what it holds and the attempt stays open unless it holds a payment that was taken.
 */
async function payAttempt(
  db: Db, deps: CheckoutDeps, input: DirectCompleteInput, c: Created, attempt: typeof agentPaymentAttempts.$inferSelect,
  taxCalculationId: string | null, now: () => Date, resumed: boolean,
): Promise<DirectCompleteOutcome> {
  const fail = (code: string, message: string): DirectCompleteOutcome => ({ kind: "payment_failed", code, message });
  /** Ends the attempt and gives the stock back. False when the attempt did not end (a payment was recorded as taken while this request was deciding): the caller must not say it failed. */
  const finish = async (to: "declined" | "canceled"): Promise<boolean> => {
    await withTx(db, (tx) => releaseCheckout(tx, c.orgId, c.checkoutId, undefined, to));
    const [ended] = await db.select({ status: agentPaymentAttempts.status }).from(agentPaymentAttempts).where(and(eq(agentPaymentAttempts.orgId, c.orgId), eq(agentPaymentAttempts.id, attempt.id)));
    return !!ended && ENDED_STATUSES.includes(ended.status);
  };
  const pending = async (providerId?: string): Promise<DirectCompleteOutcome> => {
    await moveAttempt(db, c.orgId, attempt.id, "unknown", providerId ? { providerPaymentId: providerId } : {});
    return { kind: "payment_pending", message: PAYMENT_PENDING };
  };

  let pi: PaymentIntentResult;
  if (attempt.status === "succeeded" && attempt.providerPaymentId) {
    // The provider already took this payment; only the order is missing.
    pi = { id: attempt.providerPaymentId, status: "succeeded", amount: Number(attempt.amountMinor), amountReceived: Number(attempt.amountMinor), currency: attempt.currency.toLowerCase(), chargeId: attempt.chargeId, clientSecret: null };
  } else {
    if (!input.payment && !input.charge) return pending();
    try {
      if (input.charge) {
        pi = await input.charge({ checkout: c, amountMinor: attempt.amountMinor, currency: attempt.currency, idempotencyKey: attempt.providerKey, attemptId: attempt.id });
      } else {
        const pay = input.payment!;
        const ship = input.shippingAddress;
        const shipping = ship?.line1 && ship.country
          ? {
            name: ship.name ?? input.buyer.name ?? input.buyer.email,
            address: {
              line1: ship.line1,
              ...(ship.line2 ? { line2: ship.line2 } : {}),
              ...(ship.city ? { city: ship.city } : {}),
              ...(ship.state ? { state: ship.state } : {}),
              ...(ship.postalCode ? { postal_code: ship.postalCode } : {}),
              country: ship.country,
            },
          }
          : undefined;
        pi = await deps.stripe!.confirmPaymentIntent({
          amount: Number(attempt.amountMinor),
          currency: attempt.currency.toLowerCase(),
          ...(pay.kind === "shared_payment_token" ? { sharedPaymentGrantedToken: pay.token } : pay.kind === "card_token" ? { cardToken: pay.cardToken } : { paymentMethod: pay.paymentMethod }),
          receiptEmail: input.buyer.email,
          metadata: { org_id: c.orgId, checkout_id: c.checkoutId, attempt_id: attempt.id, agent_source: input.source, ...tagMetadata(deps.tag) },
          shipping,
        }, attempt.providerKey, STRIPE_CLIENT_CALL);
      }
    } catch (error) {
      // The provider may have taken the money and lost the answer. Nothing is released and nothing is charged again: the key is fixed.
      logger.error("checkout.agent_payment_error", error, { orgId: c.orgId, checkoutId: c.checkoutId, attemptId: attempt.id });
      return pending();
    }
    if (resumed && pi.local) {
      // Refused here, so the provider was not asked this time. Its answer to the earlier try is the only one that counts: a payment it took gets its order,
      // anything else stays open for the reconciler, which ends it only on what the provider says (src/checkout/agent-payments.ts).
      const found = await deps.stripe?.findPaymentIntent(attempt.id, STRIPE_CLIENT_CALL).catch((error) => {
        logger.error("checkout.agent_payment_find_failed", error, { orgId: c.orgId, checkoutId: c.checkoutId, attemptId: attempt.id });
        return null;
      });
      if (found?.status !== "succeeded") return pending(found?.status === "processing" ? found.id : undefined);
      pi = found;
    }
  }

  if (pi.status === "succeeded") {
    // Money was taken, so the order follows whatever the row says. An attempt that had already ended without an order is a bug elsewhere, and is said so;
    // one that another request already settled is the ordinary race.
    if (!await moveAttempt(db, c.orgId, attempt.id, "succeeded", { providerPaymentId: pi.id, chargeId: pi.chargeId })) {
      const [row] = await db.select({ status: agentPaymentAttempts.status }).from(agentPaymentAttempts).where(and(eq(agentPaymentAttempts.orgId, c.orgId), eq(agentPaymentAttempts.id, attempt.id)));
      if (row && ENDED_STATUSES.includes(row.status)) {
        logger.error("checkout.agent_payment_taken_after_attempt_ended", new Error("payment taken on an attempt that had ended"), { orgId: c.orgId, checkoutId: c.checkoutId, attemptId: attempt.id, paymentId: pi.id });
      }
    }
  } else if (pi.status === "requires_action") {
    // Archway cannot run the buyer's step, and the payment must not stay open: end it at the provider, and give the stock back only once that is confirmed.
    try {
      await deps.stripe!.cancelPaymentIntent(pi.id, `${attempt.providerKey}_cancel`, STRIPE_CLIENT_CALL);
    } catch (error) {
      logger.error("checkout.agent_payment_cancel_failed", error, { orgId: c.orgId, checkoutId: c.checkoutId, attemptId: attempt.id });
      return pending(pi.id);
    }
    if (!await finish("canceled")) return pending(pi.id);
    return { kind: "payment_failed", code: "requires_3ds", requiresAction: true, message: "This payment needs a buyer authentication step that this checkout cannot run. Complete it on the store's checkout page." };
  } else if (pi.status === "processing") {
    return pending(pi.id);
  } else {
    if (!await finish("declined")) return pending();
    return fail(pi.declineCode ?? "payment_declined", pi.errorMessage ?? "The payment was declined.");
  }

  const done = await settleDirectOrder(db, deps, c, contextOf(input), pi, taxCalculationId, attempt.id, now());
  const tax = settlementTax(deps.stripe, deps.tax);
  if (taxCalculationId && tax) {
    await recordSaleTax(db, tax, c.orgId, c.checkoutId).catch((error) => {
      logger.error("checkout.agent_tax_record_failed", error, { orgId: c.orgId, checkoutId: c.checkoutId });
    });
  }
  return { kind: "completed", order: done.order, checkoutId: c.checkoutId, paymentIntentId: pi.id, lines: done.lines, discounts: done.discounts };
}
