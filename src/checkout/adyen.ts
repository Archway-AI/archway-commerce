// The Adyen checkout (P3B) handles session creation, the page client, the redirect return and its confirmation.
// The checkout is frozen on its Adyen route when prepared (start.ts). Its session uses the checkout's own Idempotency-Key.
// Only the session id is persisted (provider_session_id). Session data reaches the page through the grant only, never HTML
// or logs. The signed webhook settles the payment (adyen-settlement.ts).
import { observeSession } from "./routing.ts";
import { landedMinor } from "../landed-cost/service.ts";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { carts, checkouts, orders, shops } from "../db/schema.ts";
import { adyenCheckoutPurchase, adyenSessionStatusRef } from "../payments/adyen-adapter.ts";
import type { PaymentGatewayPort, Route } from "../payments/port.ts";
import { currentShopSettings, type ExpressWallet, type ShopSettings } from "../shop/settings.ts";
import type { AdyenShopConfig } from "../shop/payments.ts";
import { providerAdapterUrl } from "./asset-names.ts";
import { customizedMethods } from "./payment-methods.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import type { CheckoutDeps } from "./config.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused, type Created } from "./start.ts";

const START_CALL = { timeoutMs: 5_000, retries: 0 as const };
const CONFIRM_CALL = { timeoutMs: 9_000, retries: 0 as const };
const STATUS_CALL = { timeoutMs: 5_000, retries: 1 as const };
const unavailable = () => new CheckoutRefused("payment_provider", "The payment provider could not be reached. Please try again in a moment.");

/**
 * Where Adyen returns the shopper after a redirect (3DS, a redirect method): this checkout's own page, proved by the checkout's random 32-byte
 * handle (ADR §2), never by the cart's long-lived secret key, which therefore never reaches Adyen's session records or logs. The start and every
 * grant send this same URL, so Adyen's idempotency answers each with the same session.
 */
export const adyenReturnUrl = (checkoutOrigin: string, token: string, handle: string) =>
  `${checkoutOrigin}/checkouts/cn/${encodeURIComponent(token)}?h=${encodeURIComponent(handle)}`;

/** The order confirmation of an Adyen checkout, keyed by its handle (src/checkout/core.ts resolveSession), never by the cart's key. */
export const adyenThanksUrl = (checkoutOrigin: string, handle: string) => `${checkoutOrigin}/orders/thanks?checkout_handle=${encodeURIComponent(handle)}`;

/** A checkout handle as start.ts makes it: 32 random bytes, hex. */
export const isCheckoutHandle = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** The checkout's frozen route in the configured account's mode. */
export const adyenRouteOf = (row: Pick<typeof checkouts.$inferSelect, "orgId" | "providerAccountId" | "merchantAccountId">, config: Pick<AdyenShopConfig, "live">): Route | undefined =>
  row.providerAccountId && row.merchantAccountId
    ? Object.freeze({ orgId: row.orgId, paymentProvider: "adyen", accountId: row.providerAccountId, merchantAccountId: row.merchantAccountId, live: config.live })
    : undefined;

/** The gateway bound to exactly this route: a pre-bound one from the registry, else one built for it. Undefined for anything else. */
export function adyenGatewayFor(db: Db, deps: Pick<CheckoutDeps, "registry" | "adyenGateway">, route: Route): PaymentGatewayPort | undefined {
  let gateway: PaymentGatewayPort | undefined;
  try { gateway = deps.registry?.(route.orgId).get(route.merchantAccountId) ?? deps.adyenGateway?.(db, route); } catch { return undefined; }
  const bound = gateway?.route;
  if (!bound || bound.orgId !== route.orgId || bound.paymentProvider !== "adyen" || bound.accountId !== route.accountId ||
    bound.merchantAccountId !== route.merchantAccountId || bound.live !== route.live) return undefined;
  return gateway;
}

export const adyenWallets: readonly ExpressWallet[] = ["apple_pay", "google_pay", "paypal"];
export const adyenExpressEnabled = (captureMethod: Created["captureMethod"]) => captureMethod === "automatic";

/** The page's Adyen client: public metadata only (the client key is Adyen's browser key). Never the API key, the HMAC key or session data. */
export function adyenClient(token: string, route: Route, handle: string | null, config: Pick<AdyenShopConfig, "clientKey">, captureMethod: Created["captureMethod"], settings: ShopSettings["checkout"], paymentMethods?: Created["paymentMethods"]): CheckoutClient {
  const allowed = settings.expressWallets;
  // The wallets the shop allows, as its payment customization functions left them (hidden ones dropped, in their order). The card form stays whatever they hide.
  const expressWallets = adyenExpressEnabled(captureMethod) && settings.expressButtonsEnabled !== false
    ? customizedMethods(adyenWallets.filter(wallet => !allowed?.length || allowed.includes(wallet)), paymentMethods, false, "ACCELERATED_CHECKOUT") : [];
  return {
    provider: "adyen", live: route.live, locale: "en", handle, clientKey: config.clientKey,
    ...(expressWallets.length > 0 && { expressWallets, cspNonce: randomBytes(24).toString("base64") }),
    grantPath: `/checkouts/cn/${encodeURIComponent(token)}/grant`, adapterSrc: providerAdapterUrl("adyen")!,
  };
}

/** Make the prepared checkout's Adyen session and its page. Any failure gives the hold back and refuses: no page without a session. */
export async function startAdyen(db: Db, deps: CheckoutDeps, config: AdyenShopConfig, checkout: Created, token: string) {
  const { orgId, checkoutId, adyenRoute: route } = checkout;
  const release = () => withTx(db, (tx) => releaseCheckout(tx, orgId, checkoutId), { orgId });
  if (!route || route.live !== config.live) {
    await release();
    throw new CheckoutRefused("payments_unavailable", "This payment method is unavailable for this checkout.");
  }
  try {
    const gateway = adyenGatewayFor(db, deps, route);
    const [row] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.status, "open")));
    if (!gateway || !row || row.totalMinor === null || !isCheckoutHandle(row.checkoutHandle)) throw unavailable();
    const settings = await currentShopSettings(db, orgId);
    const purchase = adyenCheckoutPurchase({ ...row, totalMinor: row.totalMinor }, adyenReturnUrl(deps.checkoutOrigin, token, row.checkoutHandle));
    const session = await observeSession(route, checkoutId, () => gateway.createSession(purchase, START_CALL), response => response.ok ? undefined : response.error);
    if (!session.ok) throw unavailable();
    // The session id only, on the same revision (the grant asks again under this revision's key); never the session data.
    const [saved] = await db.update(checkouts).set({ providerSessionId: session.value.id }).where(and(
      eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.status, "open"), eq(checkouts.version, row.version),
      eq(checkouts.paymentProvider, "adyen"), isNull(checkouts.stripeSessionId), isNull(checkouts.closeRequestedAt),
      or(isNull(checkouts.providerSessionId), eq(checkouts.providerSessionId, session.value.id)))).returning({ handle: checkouts.checkoutHandle });
    if (!saved) throw unavailable();
    return { kind: "payment" as const, client: adyenClient(token, route, saved.handle, config, row.captureMethod, settings.checkout, checkout.paymentMethods), sessionData: session.value.clientRef, clientSecret: "", sessionId: session.value.id, checkout };
  } catch (error) {
    await release();
    throw error instanceof CheckoutRefused ? error : unavailable();
  }
}

/**
 * The shopper is back from a redirect (Adyen's return URL: the cart token and the checkout's handle, with redirectResult or sessionResult), or
 * reloads that page: the same open checkout and session again, proved by the token and the handle, never by the cart's key and never a new
 * session. Exactly one open Adyen checkout must match; anything else is refused. The page then confirms the return (confirmAdyen).
 */
export async function resumeAdyen(db: Db, deps: Pick<CheckoutDeps, "paymentsShop" | "checkoutOrigin">, config: AdyenShopConfig, token: string, handle: string) {
  const gone = () => new CheckoutRefused("unavailable", "This checkout is no longer active. Return to your cart to start again.");
  if (!isCheckoutHandle(handle)) throw gone();
  const rows = await db.select({ row: checkouts, buyerEmail: carts.buyerEmail, shopCountry: shops.country }).from(checkouts)
    .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
    .innerJoin(shops, eq(shops.orgId, checkouts.orgId))
    .where(and(eq(carts.token, token), eq(checkouts.checkoutHandle, handle),
      deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined, eq(checkouts.paymentProvider, "adyen"), eq(checkouts.status, "open"),
      isNotNull(checkouts.providerSessionId), isNull(checkouts.stripeSessionId), isNull(checkouts.closeRequestedAt), gt(checkouts.expiresAt, sql`now()`)))
    .limit(2);
  if (rows.length === 0) {
    // Back after the signed webhook already completed it: the shopper goes on to the order's confirmation, keyed by the same handle.
    const done = await db.select({ id: checkouts.id }).from(checkouts)
      .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .innerJoin(orders, and(eq(orders.orgId, checkouts.orgId), eq(orders.checkoutId, checkouts.id)))
      .where(and(eq(carts.token, token), eq(checkouts.checkoutHandle, handle), deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
        eq(checkouts.paymentProvider, "adyen"), eq(checkouts.status, "completed"), eq(orders.providerSessionId, checkouts.providerSessionId))).limit(2);
    if (done.length === 1) return { kind: "redirect" as const, url: adyenThanksUrl(deps.checkoutOrigin, handle) };
  }
  if (rows.length !== 1) throw gone();
  const found = rows[0];
  const row = found.row;
  const route = adyenRouteOf(row, config);
  if (!route || !row.totalMinor || row.mode !== "payment") throw gone();
  const checkout: Created = {
    landedCostMode: row.landedCostMode, landedCostMinor: landedMinor(row),
    kind: "created", ...(row.paymentMethods && { paymentMethods: row.paymentMethods }), adyenRoute: route, orgId: row.orgId, cartId: row.cartId, checkoutId: row.id, currency: row.currency, buyerEmail: found.buyerEmail,
    tipMinor: row.tipMinor, subtotalMinor: row.subtotalMinor, discountMinor: row.discountMinor, shippingMinor: row.shippingMinor ?? 0n, totalMinor: row.totalMinor,
    discountCodes: row.discountCodes, shipping: Boolean(row.shippingOptions), offer: row.shippingOptions, shipTo: [], taxMode: row.taxMode,
    mode: row.mode, shopCountry: found.shopCountry, shippingPhone: "DONT_INCLUDE", giftCardMinor: row.giftCardMinor,
    deliveryAddress: row.giftDeliveryAddress, attributes: row.attributes, lines: row.lines as Created["lines"], expiresAt: row.expiresAt,
  };
  const settings = await currentShopSettings(db, row.orgId);
  return { kind: "payment" as const, client: adyenClient(token, route, row.checkoutHandle, config, row.captureMethod, settings.checkout, row.paymentMethods ?? undefined), clientSecret: "", sessionId: row.providerSessionId!, checkout };
}

export type AdyenReturn = { redirectResult: string } | { sessionResult: string };
export type AdyenConfirmState = "pending" | "action" | "open" | "refused";

/**
 * Hand a redirect return to Adyen for this checkout's own session: a redirectResult to /payments/details (under a key of this checkout and that
 * result, so a reload resends the identical request), or a sessionResult to GET /sessions/{id}. The answer only tells the page what to show;
 * the signed webhook alone settles. Unknown outcomes are "pending": the webhook decides.
 */
export async function confirmAdyen(db: Db, deps: Pick<CheckoutDeps, "registry" | "adyenGateway">, config: AdyenShopConfig,
  checkout: Pick<typeof checkouts.$inferSelect, "orgId" | "id" | "providerAccountId" | "merchantAccountId" | "providerSessionId">, given: AdyenReturn): Promise<AdyenConfirmState | "unavailable"> {
  const route = adyenRouteOf(checkout, config);
  const gateway = route && adyenGatewayFor(db, deps, route);
  const sessionId = checkout.providerSessionId;
  if (!gateway || !sessionId) return "unavailable";
  if ("redirectResult" in given) {
    const key = `adyen-confirm-${checkout.id.replaceAll("-", "")}-${createHash("sha256").update(given.redirectResult).digest("hex").slice(0, 16)}`;
    const result = await gateway.confirm({ key, sessionId, token: given.redirectResult }, CONFIRM_CALL);
    if (!result.ok) return (result.error.kind === "retryable" && result.error.outcome === "unknown") || (result.error.kind === "provider" && result.error.unknown) ? "pending" : "refused";
    const state = result.value.state;
    return state === "action" ? "action" : state === "declined" || state === "voided" || state === "expired" ? "refused" : "pending";
  }
  let ref: string;
  try { ref = adyenSessionStatusRef(sessionId, given.sessionResult); } catch { return "refused"; }
  const status = await gateway.retrieveSessionStatus(ref, STATUS_CALL);
  if (!status.ok) return status.error.kind === "retryable" ? "pending" : "refused";
  const state = status.value.state;
  return state === "open" ? "open" : state === "declined" || state === "voided" || state === "expired" ? "refused" : "pending";
}
