import { reconcileManualCheckout } from "../payments/gateway-settlement.ts";
import type { ChallengeProof } from "../payments/braintree-sdk.ts";
import { cardPolicy, type CardPolicy } from "./braintree-3ds.ts";
import { observeSession } from "./routing.ts";
import { verifyPrePaymentLandedCost, landedMinor } from "../landed-cost/service.ts";
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { carts, checkouts, paymentAccounts, paymentMerchantAccounts, shops } from "../db/schema.ts";
import { fromMinor, minorAsNumber, subtractMinor } from "../money/money.ts";
import type { Payment, Route } from "../payments/port.ts";
import { providerAdapterUrl } from "./asset-names.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import { fastlaneDomainsFor, type CheckoutDeps } from "./config.ts";
import { ensureOrder, settlePayment } from "./orders.ts";
import { braintreeMethods, CHECKOUT_PAYMENT_METHODS } from "./payment-methods.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused, PAID_CART_MESSAGE, type Created } from "./start.ts";
import type { CommerceBraintree } from "../payments/braintree-adapter.ts";

const unavailable = () => new CheckoutRefused("payments_unavailable", "Payment is unavailable. Please try again later.");

export async function checkoutGateway(db: Db, deps: CheckoutDeps, checkout: Pick<typeof checkouts.$inferSelect,
  "orgId" | "paymentProvider" | "providerAccountId" | "merchantAccountId" | "currency">) {
  const { orgId, providerAccountId: accountId, merchantAccountId, paymentProvider } = checkout;
  if (!deps.registry || !accountId || !merchantAccountId || paymentProvider !== "braintree") return;
  const [binding] = await db.select({
    live: paymentAccounts.live, externalRef: paymentMerchantAccounts.externalRef, currency: paymentMerchantAccounts.currency,
  }).from(paymentAccounts).innerJoin(paymentMerchantAccounts, and(eq(paymentMerchantAccounts.orgId, orgId),
    eq(paymentMerchantAccounts.providerAccountId, accountId), eq(paymentMerchantAccounts.id, merchantAccountId),
    eq(paymentMerchantAccounts.active, true))).where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.paymentProvider, paymentProvider),
    eq(paymentAccounts.id, accountId), eq(paymentAccounts.accepting, true), isNull(paymentAccounts.retiredAt)));
  if (!binding || (binding.currency && binding.currency !== checkout.currency)) return;
  const route = { orgId, paymentProvider, accountId, merchantAccountId, live: binding.live };
  const gateway = deps.registry(orgId, { db, route }).get(merchantAccountId) as CommerceBraintree | undefined;
  if (gateway?.route.orgId === orgId && gateway.route.paymentProvider === paymentProvider && gateway.route.accountId === accountId &&
      gateway.route.merchantAccountId === merchantAccountId && gateway.route.live === route.live &&
      gateway.merchantAccountId === binding.externalRef && typeof gateway.clientToken === "function") return gateway;
}

/**
 * What the page's Venmo button needs (Braintree JS v3 venmo.create): multi_use only when the checkout vaults the account, because single_use
 * silently stops Braintree from vaulting it; the USD total as purchase context; and the merchant's public Venmo profile, when one is configured.
 */
export function venmoClientOptions(checkout: { currency: string; totalMinor: bigint | null; giftCardMinor?: bigint | null }, storeInVaultOnSuccess: boolean, profileId?: string) {
  const { currency, totalMinor, giftCardMinor } = checkout;
  const chargeMinor = totalMinor !== null ? subtractMinor(totalMinor, giftCardMinor ?? 0n) : null;
  return {
    usage: storeInVaultOnSuccess ? ("multi_use" as const) : ("single_use" as const),
    ...(currency === "USD" && chargeMinor !== null && chargeMinor > 0n ? { totalAmount: fromMinor(chargeMinor, currency) } : {}),
    ...(profileId ? { profileId } : {}),
  };
}

export const revisionOf = (row: { version: number; providerSessionId: string | null }) => `${row.providerSessionId}.${row.version}`;

export async function startBraintree(db: Db, deps: CheckoutDeps, checkout: Created, token: string, origin?: string) {
  const { orgId, checkoutId, currency, braintreeRoute: route } = checkout;
  if (!route) throw unavailable();
  try {
    if ((!checkout.captureMethod || checkout.captureMethod === "automatic") && checkout.giftCardMinor) throw unavailable();
    const gateway = await checkoutGateway(db, deps, { ...route, providerAccountId: route.accountId, currency });
    if (!gateway) throw unavailable();
    const [row] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    const cards = await cardPolicy(db, deps, row, gateway, origin);
    const domains = cards.required || cards.blocked ? undefined : await fastlaneDomainsFor(db, orgId, deps);
    const result = await observeSession(route, checkoutId, () => gateway.createSession({
      key: `bt_session_${checkoutId}`, checkoutId, snapshotId: checkoutId, method: "embedded", capture: checkout.captureMethod && checkout.captureMethod !== "automatic" ? "manual" : "auto",
      amount: { minor: subtractMinor(checkout.totalMinor, checkout.giftCardMinor ?? 0n), currency }, returnUrl: deps.checkoutOrigin,
    }, { timeoutMs: 5000, retries: 0, domains }), response => response.ok ? undefined : response.error);
    if (!result.ok) throw unavailable();
    const [saved] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId),
      eq(checkouts.status, "open"), eq(checkouts.providerSessionId, result.value.id), isNull(checkouts.closeRequestedAt)));
    if (!saved?.checkoutHandle) throw unavailable();
    return { ...paymentPage(token, checkout, route.live, saved, cards, !!domains), clientToken: result.value.clientRef };
  } catch {
    await withTx(db, tx => releaseCheckout(tx, orgId, checkoutId));
    throw unavailable();
  }
}

function paymentPage(token: string, checkout: Created, live: boolean, saved: typeof checkouts.$inferSelect, cards: CardPolicy, fastlane: boolean) {
  const methods = braintreeMethods(checkout.currency, cards.shopCountry, cards.blocked, checkout.paymentMethods);
  const chargeMinor = subtractMinor(checkout.totalMinor, checkout.giftCardMinor ?? 0n);
  const client: CheckoutClient = {
    provider: "braintree", live, locale: "en", handle: saved.checkoutHandle!,
    grantPath: `/checkouts/cn/${encodeURIComponent(token)}/grant`, adapterSrc: providerAdapterUrl("braintree")!,
    methods,
    cspNonce: randomBytes(24).toString("base64"), amount: fromMinor(chargeMinor, checkout.currency), revision: revisionOf(saved),
  };
  for (const key of methods) {
    const name = checkout.paymentMethods?.find(method => method.key === key)?.name;
    if (name && name !== CHECKOUT_PAYMENT_METHODS.find(method => method.key === key)?.name) {
      (client.methodLabels ??= {})[key] = name;
    }
  }
  if (cards.challengeOrigin && methods.includes("card")) client.threeDSecure = {
    required: true, challengeOrigin: cards.challengeOrigin, startPath: `/checkouts/cn/${encodeURIComponent(token)}/3ds-start`,
  };
  if (fastlane && !cards.required && !cards.blocked && methods.includes("card")) client.methods!.push("fastlane");
  if (client.threeDSecure || client.methods?.includes("fastlane")) {
    const address = cards.billingAddress ?? checkout.deliveryAddress;
    if (address) client.billingAddress = {
      cardholderName: [address.firstName, address.lastName].filter(Boolean).join(" "),
      streetAddress: address.address1 ?? "", extendedAddress: address.address2 ?? "", locality: address.city ?? "",
      region: address.provinceCode ?? cards.billingAddress?.province ?? "", postalCode: address.zip ?? "", countryCodeAlpha2: address.countryCode ?? "",
    };
  }
  return { kind: "payment" as const, client, checkout, sessionId: saved.providerSessionId!, clientSecret: "" };
}

// A Venmo app switch can open the return URL in a new tab. Reuse the same frozen checkout
// only with its original cart credentials and handle. Never apply a wallet result to a new cart.
export async function resumeBraintree(db: Db, deps: CheckoutDeps, token: string, key: string, handle: string, origin?: string) {
  const { row, checkout } = await walletCheckout(db, deps, token, key, handle, "braintree");
  const gateway = await checkoutGateway(db, deps, row);
  if (!gateway) throw unavailable();
  return paymentPage(token, checkout, gateway.route.live, row, await cardPolicy(db, deps, row, gateway, origin), !!(await fastlaneDomainsFor(db, row.orgId, deps)));
}

export async function walletCheckout(db: Db, deps: CheckoutDeps, token: string, key: string, handle: string, provider: "paypal" | "braintree") {
  const keyHash = createHash("sha256").update(key).digest("hex");
  const [found] = await db.select({ saved: checkouts, buyerEmail: carts.buyerEmail, shopCountry: shops.country })
    .from(checkouts).innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
    .innerJoin(shops, eq(shops.orgId, checkouts.orgId))
    .where(and(eq(carts.token, token), eq(carts.keySha256, keyHash),
      eq(carts.status, "checking_out"), sql`${carts.version} = ${checkouts.cartVersion} + 1`,
      deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
      eq(checkouts.checkoutHandle, handle), eq(checkouts.paymentProvider, provider),
      eq(checkouts.version, 1), eq(checkouts.status, "open"), gt(checkouts.expiresAt, new Date()),
      isNull(checkouts.closeRequestedAt), isNull(checkouts.providerPaymentId)));
  const row = found?.saved;
  if (!row) {
    const [completed] = await db.select({ id: checkouts.id }).from(checkouts)
      .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .where(and(eq(carts.token, token), eq(carts.keySha256, keyHash), eq(carts.status, "completed"),
        deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
        eq(checkouts.checkoutHandle, handle), eq(checkouts.paymentProvider, provider)))
      .limit(1);
    if (completed) throw new CheckoutRefused("cart_completed", PAID_CART_MESSAGE);
    throw unavailable();
  }
  // PayPal and Braintree wallet checkouts settle a fixed pre-calculated total without Stripe Tax calculation;
  // refusing taxMode !== "none" preserves Stripe Tax accounting invariants (start.ts fixedPrice / orders.ts).
  if (row.taxMode !== "none") {
    throw new CheckoutRefused("unavailable", "This wallet checkout is unavailable when automatic tax calculation is enabled.");
  }
  if (!row.providerSessionId || !row.totalMinor || row.mode !== "payment" || (row.captureMethod === "automatic" && row.giftCardMinor !== 0n)) throw unavailable();
  const checkout: Created = {
    landedCostMode: row.landedCostMode, landedCostMinor: landedMinor(row),
    kind: "created", ...row.paymentSelection, giftCardMinor: row.giftCardMinor, captureMethod: row.captureMethod, orgId: row.orgId, cartId: row.cartId, checkoutId: row.id, currency: row.currency, buyerEmail: found.buyerEmail,
    tipMinor: row.tipMinor, subtotalMinor: row.subtotalMinor, discountMinor: row.discountMinor, shippingMinor: row.shippingMinor ?? 0n, totalMinor: row.totalMinor,
    discountCodes: row.discountCodes, shipping: Boolean(row.shippingOptions), offer: row.shippingOptions, shipTo: [],
    taxMode: row.taxMode, taxesIncluded: row.taxesIncluded, mode: row.mode, shopCountry: found.shopCountry, shippingPhone: "DONT_INCLUDE",
    deliveryAddress: row.giftDeliveryAddress, attributes: row.attributes, lines: row.lines as Created["lines"], expiresAt: row.expiresAt,
  };
  return { row, checkout };
}

/** Save contact and claim exactly one revision before sending the nonce. A stale page cannot replace a sale in flight. */
export async function claimCheckoutRevision(db: Db, checkout: typeof checkouts.$inferSelect, email: string) {
  const { orgId, cartId, id, providerSessionId } = checkout;
  if (!providerSessionId) return false;
  return withTx(db, async tx => {
    const [cart] = await tx.select({ id: carts.id, buyerEmail: carts.buyerEmail }).from(carts)
      .where(and(eq(carts.orgId, orgId), eq(carts.id, cartId), eq(carts.status, "checking_out"), eq(carts.version, checkout.cartVersion + 1))).for("update");
    if (!cart) return false;
    const [row] = await tx.update(checkouts).set({ version: sql`${checkouts.version} + 1` })
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, id), eq(checkouts.status, "open"),
        eq(checkouts.providerSessionId, providerSessionId), eq(checkouts.version, checkout.version),
        eq(checkouts.currency, checkout.currency), eq(checkouts.totalMinor, checkout.totalMinor!),
        isNull(checkouts.providerPaymentId), isNull(checkouts.closeRequestedAt), gt(checkouts.expiresAt, new Date())))
      .returning({ id: checkouts.id });
    if (!row) return false;
    if (checkout.landedCostMode === "ddp") await verifyPrePaymentLandedCost(tx, orgId, id);
    await tx.update(carts).set({ buyerEmail: email, ...(cart.buyerEmail !== email && { billingAddress: null }) })
      .where(and(eq(carts.orgId, orgId), eq(carts.id, cartId)));
    return true;
  });
}

export async function confirmBraintree(db: Db, gateway: CommerceBraintree, checkout: typeof checkouts.$inferSelect, email: string, token: string, deviceData?: string, proof: {
  method?: "venmo"; threeDSecureRequired?: boolean; threeDSecureAuthenticationId?: ChallengeProof["authenticationId"];
} = {}) {
  const { id, providerSessionId } = checkout;
  if (!providerSessionId) return "stale";
  const claimed = await claimCheckoutRevision(db, checkout, email);
  if (!claimed) return "stale";
  const result = await gateway.confirm({ key: `bt_confirm_${id}`, sessionId: providerSessionId, token, ...(deviceData && { deviceData }), ...proof },
    { timeoutMs: 9000, retries: 0 });
  if (!result.ok) {
    if ((result.error.kind === "retryable" && result.error.outcome === "unknown") ||
      (result.error.kind === "provider" && result.error.unknown)) return "pending";
    await withTx(db, tx => releaseCheckout(tx, checkout.orgId, id, { stripeSessionId: providerSessionId, route: checkout }));
    return "refused";
  }
  if (result.value.state === "paid" || result.value.state === "authorized") await settleBraintreeCheckout(db, gateway.route, result.value, new Date());
  if (["paid", "authorized", "processing"].includes(result.value.state)) return "pending";
  await withTx(db, tx => releaseCheckout(tx, checkout.orgId, id, { stripeSessionId: providerSessionId, route: checkout }));
  return "refused";
}

/** Synchronous confirmation and the poller share this idempotent order transaction. */
export async function settleBraintreeCheckout(db: Db, route: Route, payment: Payment, now: Date): Promise<void> {
  const { orgId } = route;
  const { paymentId, sessionId, checkoutId, amount, state } = payment;
  if (!sessionId || !paymentId || route.paymentProvider !== "braintree") throw new Error("Missing Braintree identity");
  if (state !== "authorized" && state !== "paid" && state !== "declined" && state !== "voided" && state !== "expired") return;
  await withTx(db, async tx => {
    if (await reconcileManualCheckout(tx, route, payment, now)) return;
    const [row] = await tx.select({ email: carts.buyerEmail, capture: checkouts.captureMethod, total: checkouts.totalMinor, gift: checkouts.giftCardMinor }).from(checkouts)
      .innerJoin(carts, and(eq(carts.orgId, orgId), eq(carts.id, checkouts.cartId)))
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.paymentProvider, "braintree"),
        eq(checkouts.providerAccountId, route.accountId), eq(checkouts.merchantAccountId, route.merchantAccountId),
        eq(checkouts.providerSessionId, sessionId), eq(checkouts.providerPaymentId, paymentId),
        eq(checkouts.currency, amount.currency)));
    if (row?.total == null || (row.capture === "automatic" && row.gift !== 0n) || subtractMinor(row.total, row.gift) !== amount.minor || !Number.isSafeInteger(minorAsNumber(amount.minor))) throw new Error("Braintree payment identity mismatch");
    if (state === "authorized" && row.capture === "automatic") return;
    const ctx = { orgId, route, eventId: `braintree:${paymentId}:${state}`, now };
    const placed = await ensureOrder(tx, ctx, {
      id: sessionId, client_reference_id: checkoutId, metadata: { org_id: orgId }, payment_intent: paymentId,
      authorizationExpiresAt: payment.authorizationExpiresAt, payment_status: state === "paid" ? "paid" : "unpaid", customer_email: row.email, customer_details: null,
      amount_total: minorAsNumber(amount.minor), currency: amount.currency, charge_id: payment.chargeId,
    }, { livemode: route.live, settledBy: true });
    if (!placed) throw new Error("Missing checkout");
    if (state !== "authorized" && (!placed.created || state !== "paid")) await settlePayment(tx, ctx, placed.order.id, { sessionId, paymentIntent: paymentId },
      amount.minor, state === "paid" ? "succeeded" : "failed", amount.currency);
  }, { orgId });
}
