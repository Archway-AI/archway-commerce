import { applyProviderDispute } from "../checkout/disputes.ts";
import { settleDirectRefund } from "../payments/braintree-settlement.ts";
import { applyGatewayCheckout, reconcileManualCheckout } from "../payments/gateway-settlement.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { queueEvent } from "../orders/common.ts";
import { and, eq, isNull, or } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { preorgPayPalMerchant } from "../db/preorg.ts";
import { checkouts, orders, paymentAccounts as accounts, providerEvents } from "../db/schema.ts";
import { decimal } from "../format.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { setOrgId } from "../ops/log.ts";
import { onRoute } from "../payments/card-operations.ts";
import { invalidatePaymentRoutes } from "../payments/events.ts";
import { parseWireJson, paypalByokOptions } from "../payments/gateway-wire.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { paypalPartnerConfig } from "../payments/paypal-connect-config.ts";
import { normalizePayPalEvent, type PayPalEvent, verifyPayPalWebhook } from "../payments/paypal-webhooks.ts";
import type { Route } from "../payments/port.ts";
import { resolveStripeWebhookShop, routedShopOf } from "../shop/resolve.ts";
import { loadShopSettings } from "../shop/settings.ts";

type Fact = NonNullable<ReturnType<typeof normalizePayPalEvent>>;

async function apply(tx: Tx, route: Route, event: PayPalEvent, fact: Fact) {
  const { orgId, accountId, merchantAccountId } = route;
  const { state, kind, amount, captureId, authorizationId, orderId, eventId, id } = fact;
  const now = new Date();
  const [receipt] = await tx.insert(providerEvents).values({
    orgId, provider: "paypal", eventId, type: event.event_type, envelopeVersion: 1,
    providerAccountId: accountId, merchantAccountId, providerPaymentId: authorizationId ?? captureId,
    providerChargeId: captureId, providerRefundId: kind === "refund" ? id : null,
    providerDisputeId: kind === "dispute" ? id : null, processedAt: now,
    payload: { ...fact, amount: amount && { ...amount, minor: amount.minor.toString() } },
  }).onConflictDoNothing().returning({ id: providerEvents.eventId });
  if (!receipt) return "duplicate";
  if (kind === "merchant") {
    if (state === "revoked") {
      const [retired] = await tx.update(accounts).set({ accepting: false, chargesEnabled: false, retiredAt: now,
        lastDisconnectedAt: now, capabilitiesSyncedAt: now, updatedAt: now })
        .where(and(eq(accounts.orgId, orgId), eq(accounts.id, accountId), eq(accounts.authMode, "oauth_partner"),
          eq(accounts.merchantRef, id), eq(accounts.live, route.live), isNull(accounts.retiredAt)))
        .returning({ id: accounts.id });
      if (retired) await queueEvent(tx, orgId, "payments/account_disconnected", { accountId, merchantRef: id, live: route.live });
    }
    return "received";
  }
  if (kind === "order") return "received";
  if (!amount || amount.minor <= 0n) throw new Error("Missing amount");
  if (kind === "refund" || kind === "dispute") {
    if (!captureId) throw new Error("Missing capture");
    const rows = await tx.select({ paymentId: orders.providerPaymentId, currency: orders.currency }).from(orders)
      .where(and(eq(orders.orgId, orgId), eq(orders.paymentProvider, "paypal"), eq(orders.providerAccountId, accountId),
        eq(orders.merchantAccountId, merchantAccountId), eq(orders.providerChargeId, captureId))).limit(2);
    const paymentId = rows[0]?.paymentId;
    if (rows.length !== 1 || !paymentId || rows[0].currency !== amount.currency) throw new Error("Unknown capture");
    const base = { route, eventId, occurredAt: fact.occurredAt ?? now.toISOString(), version: 1 as const,
      providerPaymentId: paymentId, providerChargeId: captureId };
    if (kind === "refund") {
      await settleDirectRefund(tx, { ...base, kind, providerRefundId: id,
        refund: { id, paymentId, amount, status: "succeeded" } }, now);
    } else {
      const outcome = event.resource.dispute_outcome?.outcome_code;
      const result = await applyProviderDispute(tx, { ...base, kind, id, paymentId, amount,
        dueAt: event.resource.seller_response_due_date ?? null, providerDisputeId: id,
        state: state !== "resolved" ? "open" : outcome === "RESOLVED_SELLER_FAVOUR" ? "won" :
          outcome === "RESOLVED_BUYER_FAVOUR" ? "lost" : "closed" }, now);
      if (result === "unknown_order") throw new Error("Unknown dispute");
    }
    return "received";
  }
  if (state === "reversed") {
    if (!captureId) throw new Error("Missing capture");
    const matches = await tx.select().from(orders).where(and(
      eq(orders.orgId, orgId), eq(orders.paymentProvider, "paypal"),
      eq(orders.providerAccountId, accountId), eq(orders.merchantAccountId, merchantAccountId),
      or(
        eq(orders.providerChargeId, captureId),
        eq(orders.providerPaymentId, authorizationId ?? captureId),
        ...(orderId ? [eq(orders.providerSessionId, orderId)] : []),
      ),
    )).limit(2).for("update");
    if (matches.length !== 1) throw new Error("Unknown capture");
    const order = matches[0];
    const prefix = `PayPal capture ${captureId} reversed`;
    const detail = `${prefix} (${decimal(amount.minor, amount.currency)} ${amount.currency}). Reconcile manually.`;
    await editFlag(tx, order, current => withSegment(current, prefix, detail), now);
    return "received";
  }
  const paymentId = authorizationId ?? captureId;
  if (!paymentId) throw new Error("Payment needs reconciliation");
  const rows = await tx.select({ checkoutId: checkouts.id, sessionId: checkouts.providerSessionId }).from(checkouts)
    .where(and(onRoute(route, checkouts), orderId ? eq(checkouts.providerSessionId, orderId) : eq(checkouts.providerPaymentId, paymentId)))
    .limit(2);
  if (state !== "authorized" && state !== "paid" && state !== "voided" && state !== "expired" && state !== "declined")
    throw new Error("Unexpected PayPal state");
  if (rows.length === 0 && kind === "capture" && state === "paid" && captureId) {
    const validUuid = fact.checkoutId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fact.checkoutId)
      ? fact.checkoutId : null;
    const matchedOrders = await tx.select().from(orders).where(and(
      eq(orders.orgId, orgId), eq(orders.paymentProvider, "paypal"),
      eq(orders.providerAccountId, accountId), eq(orders.merchantAccountId, merchantAccountId),
      or(
        eq(orders.providerChargeId, captureId),
        ...(validUuid ? [eq(orders.checkoutId, validUuid)] : []),
      ),
    )).limit(2);
    const manual = matchedOrders.length === 1 && matchedOrders[0].captureMethod !== "automatic" &&
      (!matchedOrders[0].providerChargeId || matchedOrders[0].providerChargeId === captureId) &&
      (!fact.checkoutId || matchedOrders[0].checkoutId === fact.checkoutId) &&
      matchedOrders[0].checkoutId && matchedOrders[0].providerPaymentId && matchedOrders[0].providerSessionId
      ? matchedOrders[0] : null;
    if (manual) {
      await reconcileManualCheckout(tx, route, {
        checkoutId: manual.checkoutId!,
        sessionId: manual.providerSessionId,
        paymentId: manual.providerPaymentId!,
        chargeId: captureId,
        state,
        amount,
      }, now);
      return "received";
    }
  }
  if (rows.length !== 1 || (fact.checkoutId && fact.checkoutId !== rows[0].checkoutId)) throw new Error("Unknown checkout");
  await applyGatewayCheckout(tx, route, { ...rows[0], paymentId, chargeId: captureId, state, amount,
    authorizationExpiresAt: event.resource.expiration_time ? new Date(event.resource.expiration_time) : undefined }, now);
  return "received";
}

export function registerPayPalWebhooks(app: Hono, db: Db, env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  const receive = (partner: boolean, expected?: boolean) => async (c: Context) => {
    const name = c.req.param("orgId");
    const routed = routedShopOf(c.env);
    const org = partner ? undefined : routed?.answer?.via === "stripeWebhook" && routed.answer.name === name
      ? routed.orgId : await resolveStripeWebhookShop(db, name);
    if (!partner && (!org || org !== name)) return c.body(null, 404);
    const headers = c.req.raw.headers;
    const origin = URL.parse(headers.get("paypal-cert-url") ?? "")?.origin;
    const live = origin === "https://api.paypal.com";
    if ((!live && origin !== "https://api.sandbox.paypal.com") || (expected !== undefined && expected !== live))
      return c.body(null, 401);
    const bytes = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (!bytes) return c.body(null, 413);
    try {
      const config = org ? paypalByokOptions((await loadShopSettings(db, org)).paypal, live)
        : paypalPartnerConfig(live, env);
      if (!config) return c.body(null, 401);
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const client = new PayPalClient({ ...config, env, fetch: transport });
      const verified = await verifyPayPalWebhook(client, headers, config.webhookId, raw, { timeoutMs: 8000, retries: 0 });
      if (!verified.ok) return c.body(null, 503);
      if (!verified.value) return c.body(null, 401);
      const event = parseWireJson(raw) as PayPalEvent;
      const fact = normalizePayPalEvent(event);
      if (!fact) return c.json({ receipt: "ignored" });
      if (typeof fact.eventId !== "string" || typeof fact.id !== "string" ||
          (fact.occurredAt && !Number.isFinite(Date.parse(fact.occurredAt)))) return c.body(null, 400);
      const r = event.resource;
      const sellers = new Set([r.payee?.merchant_id, fact.kind === "refund" ? r.payer?.merchant_id : undefined,
        r.merchant_id, r.seller?.merchant_id,
        ...(r.purchase_units ?? []).map(unit => unit.payee?.merchant_id),
        ...(r.disputed_transactions ?? []).map(item => item.seller?.merchant_id),
        fact.kind === "merchant" ? fact.id : undefined, "seller" in config ? config.seller : undefined].filter(Boolean));
      const [seller] = sellers;
      if (sellers.size !== 1 || typeof seller !== "string" || !seller || (event.livemode !== undefined && event.livemode !== live))
        return c.body(null, 401);
      const binding = await preorgPayPalMerchant(db, seller, live);
      if (!binding || (partner ? binding.authMode !== "oauth_partner" : binding.orgId !== org || binding.authMode !== "byok"))
        return c.body(null, 401);
      const { orgId, accountId, merchantAccountId } = binding;
      setOrgId(orgId);
      const route: Route = { orgId, accountId, merchantAccountId, paymentProvider: "paypal", live };
      const receipt = await withOrg(orgId, () => withTx(db, tx => apply(tx, route, event, fact)));
      if (fact.state === "revoked") invalidatePaymentRoutes(orgId);
      return c.json({ receipt });
    } catch (error) {
      return c.body(null, error instanceof SyntaxError ? 400 : 503);
    }
  };
  app.post("/webhooks/paypal/partner", receive(true));
  app.post("/webhooks/paypal/partner/test", receive(true, false));
  app.post("/webhooks/paypal/partner/live", receive(true, true));
  app.post("/webhooks/paypal/:orgId", receive(false));
}
