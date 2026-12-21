import { randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { checkouts } from "../db/schema.ts";
import { providerAdapterUrl } from "./asset-names.ts";
import { revisionOf, walletCheckout } from "./braintree.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import type { CheckoutDeps } from "./config.ts";
import { hostedGateway } from "./hosted-card.ts";
import { releaseCheckout } from "./release.ts";
import { observeSession } from "./routing.ts";
import { CheckoutRefused, type Created } from "./start.ts";

const unavailable = () => new CheckoutRefused("payments_unavailable", "PayPal is unavailable for this checkout.");
type Checkout = typeof checkouts.$inferSelect;

function page(token: string, checkout: Created, saved: Checkout, live: boolean) {
  if (!saved.providerSessionId || !saved.checkoutHandle) throw unavailable();
  const client: CheckoutClient = {
    provider: "paypal", live, locale: "en", handle: saved.checkoutHandle, revision: revisionOf(saved),
    cspNonce: randomBytes(24).toString("base64"), adapterSrc: providerAdapterUrl("paypal")!,
    grantPath: `/checkouts/cn/${encodeURIComponent(token)}/grant`,
  };
  return { kind: "payment" as const, client, checkout, sessionId: saved.providerSessionId, clientSecret: "" };
}

export async function resumePayPal(db: Db, deps: CheckoutDeps, token: string, key: string, handle: string) {
  const { row, checkout } = await walletCheckout(db, deps, token, key, handle, "paypal");
  const gateway = await hostedGateway(db, deps, row);
  if (!gateway) throw unavailable();
  return page(token, checkout, row, gateway.route.live);
}

export async function startPayPal(db: Db, deps: CheckoutDeps, checkout: Created, token: string) {
  const { orgId, checkoutId, currency, paypalRoute: route } = checkout;
  try {
    if (!route || checkout.giftCardMinor || checkout.mode !== "payment") throw unavailable();
    const gateway = await hostedGateway(db, deps, { ...route, providerAccountId: route.accountId, currency });
    if (!gateway || gateway.route.live !== route.live) throw unavailable();
    const result = await observeSession(route, checkoutId, () => gateway.createSession({
      key: checkoutId, checkoutId, snapshotId: checkoutId, method: "paypal",
      capture: checkout.captureMethod === "automatic" ? "auto" : "manual",
      amount: { minor: checkout.totalMinor, currency }, returnUrl: deps.checkoutOrigin,
    }, { timeoutMs: 5000, retries: 0 }), response => response.ok ? undefined : response.error);
    if (!result.ok) throw unavailable();
    const [saved] = await db.update(checkouts).set({ providerSessionId: result.value.id }).where(and(
      eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.status, "open"),
      eq(checkouts.paymentProvider, "paypal"), eq(checkouts.providerAccountId, route.accountId),
      eq(checkouts.merchantAccountId, route.merchantAccountId), isNull(checkouts.providerSessionId),
      isNull(checkouts.closeRequestedAt), gt(checkouts.expiresAt, new Date()))).returning();
    if (!saved) throw unavailable();
    return page(token, checkout, saved, route.live);
  } catch {
    await withTx(db, tx => releaseCheckout(tx, orgId, checkoutId));
    throw unavailable();
  }
}
