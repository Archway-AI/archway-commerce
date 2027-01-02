import { subtractMinor } from "../money/money.ts";
import { observeSession } from "./routing.ts";
import { and, eq, isNull } from "drizzle-orm";
import { type Db, withTx } from "../db/client.ts";
import { checkouts, paymentAccounts, paymentMerchantAccounts } from "../db/schema.ts";
import type { PaymentGatewayPort } from "../payments/port.ts";
import { settleGatewayCheckout } from "../payments/gateway-settlement.ts";
import { providerAdapterUrl } from "./asset-names.ts";
import { claimCheckoutRevision, revisionOf } from "./braintree.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import type { CheckoutDeps } from "./config.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused, type Created } from "./start.ts";

type Checkout = typeof checkouts.$inferSelect;
const unavailable = () => new CheckoutRefused("payments_unavailable", "Payment is unavailable. Please try again later.");

export async function hostedGateway(db: Db, deps: CheckoutDeps, checkout: Pick<Checkout,
  "orgId" | "paymentProvider" | "providerAccountId" | "merchantAccountId" | "currency">) {
  const { orgId, paymentProvider, providerAccountId: accountId, merchantAccountId } = checkout;
  const config = paymentProvider === "paypal" && deps.paypal
    ? { provider: "paypal" as const, live: deps.paypal.live } : deps.hostedCard;
  if (paymentProvider === "paypal" && deps.paypal?.accountId !== accountId) return;
  if (!accountId || !merchantAccountId || !config || config.provider !== paymentProvider || !deps.registry) return;
  const [account] = await db.select({ currency: paymentMerchantAccounts.currency })
    .from(paymentAccounts).innerJoin(paymentMerchantAccounts, and(
      eq(paymentMerchantAccounts.orgId, orgId), eq(paymentMerchantAccounts.providerAccountId, accountId),
      eq(paymentMerchantAccounts.id, merchantAccountId), eq(paymentMerchantAccounts.active, true)))
    .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, accountId), eq(paymentAccounts.accepting, true),
      eq(paymentAccounts.paymentProvider, paymentProvider), eq(paymentAccounts.live, config.live), isNull(paymentAccounts.retiredAt)));
  if (!account || (account.currency && account.currency !== checkout.currency)) return;
  const route = { orgId, paymentProvider, accountId, merchantAccountId, live: config.live };
  const gateway = deps.registry(orgId, { db, route, currency: account.currency ?? undefined }).get(merchantAccountId);
  const bound = gateway?.route;
  if (bound?.orgId === orgId && bound.paymentProvider === paymentProvider && bound.accountId === accountId &&
      bound.merchantAccountId === merchantAccountId && bound.live === config.live) return gateway;
}

export async function startHostedCard(db: Db, deps: CheckoutDeps, checkout: Created, token: string) {
  const { orgId, checkoutId, currency, hostedCardRoute: route } = checkout;
  try {
    if (!route) throw unavailable();
    if ((!checkout.captureMethod || checkout.captureMethod === "automatic") && checkout.giftCardMinor) throw unavailable();
    const gateway = await hostedGateway(db, deps, { ...route, providerAccountId: route.accountId, currency });
    if (!gateway) throw unavailable();
    const result = await observeSession(route, checkoutId, () => gateway.createSession({
      key: `${route.paymentProvider}_session_${checkoutId}`, checkoutId, snapshotId: checkoutId, method: "embedded", capture: checkout.captureMethod && checkout.captureMethod !== "automatic" ? "manual" : "auto",
      amount: { minor: subtractMinor(checkout.totalMinor, checkout.giftCardMinor ?? 0n), currency }, returnUrl: deps.checkoutOrigin,
    }, { timeoutMs: 5000, retries: 0 }), response => response.ok ? undefined : response.error);
    if (!result.ok) throw unavailable();
    const [saved] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId),
      eq(checkouts.status, "open"), eq(checkouts.providerSessionId, result.value.id), isNull(checkouts.closeRequestedAt)));
    if (!saved?.checkoutHandle) throw unavailable();
    const client: CheckoutClient = {
      provider: route.paymentProvider, live: route.live, locale: "en", handle: saved.checkoutHandle,
      grantPath: `/checkouts/cn/${encodeURIComponent(token)}/grant`, adapterSrc: providerAdapterUrl(route.paymentProvider)!,
      revision: revisionOf(saved),
    };
    return { kind: "payment" as const, client, checkout, sessionId: result.value.id, clientSecret: "" };
  } catch {
    await withTx(db, tx => releaseCheckout(tx, orgId, checkoutId));
    throw unavailable();
  }
}

export function hostedCredential(provider: "nmi" | "authorizenet", body: { payment_token?: unknown; opaqueData?: unknown }) {
  const field = provider === "nmi" ? "payment_token" : "opaqueData";
  if (Object.keys(body).some(k => !["key", "sessionId", "revision", "email", field].includes(k))) return;
  if (provider === "nmi") {
    const token = body.payment_token;
    return typeof token === "string" && /^[!-~]{1,2048}$/.test(token) ? token : undefined;
  }
  const data = body.opaqueData;
  if (!data || typeof data !== "object" || !("dataDescriptor" in data) || !("dataValue" in data) || Object.keys(data).length !== 2) return;
  const { dataDescriptor, dataValue } = data;
  if (dataDescriptor === "COMMON.ACCEPT.INAPP.PAYMENT" && typeof dataValue === "string" && /^[!-~]{1,8192}$/.test(dataValue))
    return JSON.stringify({ dataDescriptor, dataValue });
}

export async function confirmHostedCard(db: Db, gateway: PaymentGatewayPort, checkout: Checkout, email: string, token: string) {
  const sessionId = checkout.providerSessionId;
  if (!sessionId || !await claimCheckoutRevision(db, checkout, email)) return "stale";
  const result = await gateway.confirm({ key: `${gateway.route.paymentProvider}_confirm_${checkout.id}`, sessionId, token },
    { timeoutMs: 9000, retries: 0 });
  if (!result.ok) {
    const { error } = result;
    if ((error.kind === "retryable" && error.outcome === "unknown")
      || (error.kind === "provider" && (error.unknown || error.reason === "shipping_address_mismatch_after_capture"))) {
      return "pending";
    }
    await withTx(db, tx => releaseCheckout(tx, checkout.orgId, checkout.id, { stripeSessionId: sessionId, route: checkout, paypalRefused: gateway.route.paymentProvider === "paypal" }));
    return "refused";
  }
  await settleGatewayCheckout(db, gateway.route, result.value, new Date());
  return ["paid", "authorized", "processing"].includes(result.value.state) ? "pending" : "refused";
}
