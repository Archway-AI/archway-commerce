import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { paymentAccounts, paymentMerchantAccounts, customerPaymentMethods, providerEvents, shopSecrets } from "../db/schema.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { sdkGateway } from "../payments/braintree-sdk.ts";
import { braintreeVerifier, type BraintreeEvent } from "../payments/braintree-webhooks.ts";
import { verifyNmiWebhook } from "../payments/nmi-webhook.ts";
import { verifyAuthorizeNetWebhook } from "../payments/authorizenet-webhook.ts";
import { paymentsFor, braintreeCredentials, type AdyenShopConfig } from "../shop/payments.ts";
import { shopSettings } from "../shop/settings.ts";
import { shopDeksFor, webhookKeyField } from "../shop/shop-keys.ts";
import { openSecret, proposalReferences } from "../shop/secrets.ts";
import { revokePaymentMethod } from "../subscriptions/payment-methods.ts";
import type { Context } from "hono";
import type { CheckoutDeps } from "../checkout/config.ts";
import { withOrg } from "../db/org-scope.ts";
import { logger } from "../ops/log.ts";
import { ADYEN_MAX_BODY_BYTES, adyenVerifier, storeAdyenBatch } from "../payments/adyen-webhooks.ts";
import { areExperimentalAdaptersEnabled, experimentalAdapterMessage } from "../payments/experimental.ts";
import type { Route } from "../payments/port.ts";
import { verifyEvent, type StripeEvent } from "../checkout/stripe.ts";
import type { PaymentWebhookVerifier, WebhookVerificationResult } from "../payments/events.ts";

export function stripeVerifier(secret: string): PaymentWebhookVerifier<StripeEvent> {
  return {
    provider: "stripe",
    async verify(body, headers): Promise<WebhookVerificationResult<StripeEvent>> {
      const signature = headers.get("stripe-signature");
      // Fetch combines repeated headers. Rotation can supply several v1 values but only one timestamp.
      const timestamps = signature?.split(",").filter(field => field.trim().startsWith("t="));
      if (!signature || timestamps?.length !== 1) return { ok: false, status: 400 };
      const timestamp = Number(timestamps[0].trim().slice(2));
      if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) {
        return { ok: false, status: 401 };
      }
      try {
        const event = verifyEvent(body, signature, secret);
        if (!event || typeof event.id !== "string" || !event.id || typeof event.type !== "string" || !event.type ||
            !Number.isSafeInteger(event.created) || !Number.isFinite(new Date(event.created * 1000).valueOf()) ||
            !event.data?.object || typeof event.data.object !== "object" || Array.isArray(event.data.object) ||
            typeof event.livemode !== "boolean") return { ok: false, status: 400 };
        return { ok: true, events: [event] };
      } catch (error) {
        return { ok: false, status: error instanceof SyntaxError ? 400 : 401 };
      }
    },
  };
}

// Match the same route-scoped, rotation-aware lookup prefix as saveVaultedPaymentMethod.
// Neither the receipt nor a SQL parameter contains the reusable payment token.
type Revocation = BraintreeEvent & { kind: "method" };
type StoredRevocation = Omit<Revocation, "methodId"> & { methodRefs: string[] };
export type StoredBraintreeEvent = Exclude<BraintreeEvent, Revocation> | StoredRevocation;

function methodOwner({ route, customerId }: StoredRevocation | Revocation) {
  const m = customerPaymentMethods;
  return and(eq(m.orgId, route.orgId), eq(m.paymentProvider, "braintree"), eq(m.providerAccountId, route.accountId),
    eq(m.merchantAccountId, route.merchantAccountId), eq(m.providerCustomerId, customerId));
}

async function redactMethod(tx: Tx, event: Revocation): Promise<StoredRevocation> {
  const { methodId, ...facts } = event;
  const { orgId, accountId, merchantAccountId } = event.route;
  const [candidate] = await tx.select({ id: customerPaymentMethods.id }).from(customerPaymentMethods).where(methodOwner(event)).limit(1);
  const methodRefs = candidate ? proposalReferences(orgId, `vault:${accountId}:${merchantAccountId}`, "method", methodId) : [];
  return { ...facts, methodRefs };
}

export async function revokeOwnedMethod(tx: Tx, event: StoredRevocation) {
  if (event.state !== "revoked" || !Array.isArray(event.methodRefs)) throw new Error("Invalid Braintree revocation");
  if (!event.methodRefs.length) return;
  const m = customerPaymentMethods;
  const [method] = await tx.select({ id: m.id }).from(m).where(and(methodOwner(event),
    inArray(sql`split_part(${m.providerPaymentMethodId}, ':', 1)`, event.methodRefs))).for("update");
  if (method) await revokePaymentMethod(tx, event.route.orgId, method.id, new Date());
}

export async function receiveBraintreeWebhook(db: Db, orgId: string, request: Request): Promise<Response> {
  const credentials = braintreeCredentials(shopSettings(orgId));
  if (!credentials) return new Response(null, { status: 503 });
  const { environment, merchantId, merchantAccountId } = credentials;
  const live = environment === "production";
  const body = await readBoundedBytes(request, MAX_WEBHOOK_BODY_BYTES);
  if (body === null) return new Response(null, { status: 413 });
  // A retired principal can still receive notifications for its own obligations.
  const a = paymentAccounts, m = paymentMerchantAccounts;
  const routes = await db.select({ accountId: a.id, merchantAccountId: m.id }).from(a)
    .innerJoin(m, and(eq(a.orgId, m.orgId), eq(a.id, m.providerAccountId)))
    .where(and(eq(a.orgId, orgId), eq(a.paymentProvider, "braintree"), eq(a.live, live),
      eq(a.merchantRef, merchantId), eq(m.externalRef, merchantAccountId)));
  if (routes.length !== 1) return new Response(null, { status: 503 });
  const route = Object.freeze({ ...routes[0], orgId, paymentProvider: "braintree" as const, live });
  const { webhookNotification } = sdkGateway(credentials, 5000);
  const verified = await braintreeVerifier({ webhookNotification, merchantId, merchantAccountId, route }).verify(body, request.headers);
  if (!verified.ok) return new Response(null, { status: verified.status });
  const [event] = verified.events;
  await withTx(db, async tx => {
    const facts = event.kind === "method" ? await redactMethod(tx, event) : event;
    const payload = JSON.parse(JSON.stringify(facts, (_, value) => typeof value === "bigint" ? value.toString() : value));
    const [inserted] = await tx.insert(providerEvents).values({
      orgId, provider: "braintree", eventId: event.eventId, type: event.notificationKind, envelopeVersion: event.version,
      providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId, payload,
      providerPaymentId: event.providerPaymentId, providerChargeId: event.providerChargeId,
      providerDisputeId: event.providerDisputeId, providerRefundId: event.providerRefundId,
      terminalDisposition: event.quarantined ? "quarantined" : event.kind === "ignored" ? "ignored" : null,
      lastError: event.quarantined ? "authenticated_reread_required" : null,
      processedAt: !event.quarantined && (event.kind === "method" || event.kind === "ignored") ? new Date() : null,
    }).onConflictDoNothing().returning({ id: providerEvents.eventId });
    if (inserted && !facts.quarantined && facts.kind === "method") await revokeOwnedMethod(tx, facts);
  }, { orgId });
  return new Response(null, { status: 200 });
}

/** The org's unique current Adyen connection whose child is the configured merchant account, in the configured mode. Null when not exactly one. */
export async function adyenWebhookRoute(db: Db, orgId: string, config: Pick<AdyenShopConfig, "merchantAccount" | "live">): Promise<Route | null> {
  const rows = await withOrg(orgId, () => db.select({ accountId: paymentAccounts.id, merchantAccountId: paymentMerchantAccounts.id }).from(paymentAccounts)
    .innerJoin(paymentMerchantAccounts, and(eq(paymentMerchantAccounts.orgId, paymentAccounts.orgId), eq(paymentMerchantAccounts.providerAccountId, paymentAccounts.id)))
    .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.paymentProvider, "adyen"), eq(paymentAccounts.live, config.live),
      isNull(paymentAccounts.retiredAt), eq(paymentMerchantAccounts.externalRef, config.merchantAccount))).limit(2));
  if (rows.length !== 1) return null;
  return Object.freeze({ orgId, paymentProvider: "adyen", accountId: rows[0].accountId, merchantAccountId: rows[0].merchantAccountId, live: config.live });
}

/**
 * POST /webhooks/payments/adyen/:orgId once the org is resolved. The whole batch is verified before any write: malformed 400, any bad signature,
 * merchant account or mode 401, oversize 413, no account or storage 503. Only a committed batch answers 200 text/plain `[accepted]`.
 */
export async function receiveAdyenWebhook(db: Db, c: Context, deps: Pick<CheckoutDeps, "adyen">, orgId: string, env?: NodeJS.ProcessEnv): Promise<Response> {
  if (!areExperimentalAdaptersEnabled(env)) return c.json({ error: experimentalAdapterMessage("adyen") }, 503);
  const config = deps.adyen?.(orgId);
  if (!config) return c.json({ error: "Adyen webhooks are not configured for this org" }, 503);
  let verifier: ReturnType<typeof adyenVerifier>;
  try { verifier = adyenVerifier(config.hmacKey, config.merchantAccount, config.live); } catch { return c.json({ error: "Adyen webhooks are not configured for this org" }, 503); }
  const route = await adyenWebhookRoute(db, orgId, config);
  if (!route) return c.json({ error: "account unavailable" }, 503);
  const body = await readBoundedBytes(c.req.raw, ADYEN_MAX_BODY_BYTES);
  if (body === null) return c.json({ error: "the request body is too large" }, 413);
  const verified = await verifier.verify(body, c.req.raw.headers);
  if (!verified.ok) {
    logger.warn("webhook.adyen.rejected", { provider: "adyen", status: verified.status });
    return c.json({ error: verified.status === 400 ? "malformed notification batch" : "invalid notification batch" }, verified.status);
  }
  const { inserted } = await storeAdyenBatch(db, route, verified.events);
  logger.info("webhook.adyen", { provider: "adyen", items: verified.events.length, inserted, reread: verified.events.filter((e) => e.requiresReread).length });
  return c.body("[accepted]", 200, { "Content-Type": "text/plain; charset=utf-8" });
}

export function receiveNmiWebhook(db: Db, orgId: string, request: Request, env?: NodeJS.ProcessEnv) {
  return receiveGatewayWebhook(db, orgId, request, "nmi", env);
}

export function receiveAuthorizeNetWebhook(db: Db, orgId: string, request: Request, env?: NodeJS.ProcessEnv) {
  return receiveGatewayWebhook(db, orgId, request, "authorizenet", env);
}

async function receiveGatewayWebhook(db: Db, orgId: string, request: Request, provider: "nmi" | "authorizenet", env?: NodeJS.ProcessEnv) {
  const reply = (status: number) => new Response(null, { status });
  if (!areExperimentalAdaptersEnabled(env)) return reply(503);
  try {
    const bytes = await readBoundedBytes(request, MAX_WEBHOOK_BODY_BYTES);
    if (!bytes) return reply(413);
    const payments = paymentsFor(orgId, env);
    const config = payments[provider];
    if (!config) return reply(503);
    const currentKey = "webhookSigningKey" in config ? config.webhookSigningKey : config.signatureKey;
    return await withTx(db, async tx => {
      const a = paymentAccounts, m = paymentMerchantAccounts;
      const routes = await tx.select({ providerAccountId: a.id, merchantAccountId: m.id, secret: shopSecrets }).from(a)
        .leftJoin(m, and(eq(a.orgId, m.orgId), eq(a.id, m.providerAccountId)))
        .leftJoin(shopSecrets, and(isNotNull(a.retiredAt), eq(a.orgId, shopSecrets.orgId),
          eq(shopSecrets.name, sql`${webhookKeyField[provider] + ":"} || ${a.id}::text`)))
        .where(and(eq(a.orgId, orgId), eq(a.paymentProvider, provider), eq(a.live, config.live)))
        .orderBy(isNotNull(a.retiredAt));
      const deks = await shopDeksFor(tx, orgId, routes.flatMap(r => r.secret ? [r.secret] : []));
      // A delivery has no trusted child selector. Shared keys and multiple children both make the route ambiguous.
      const matches = routes.flatMap(({ providerAccountId, merchantAccountId, secret }) => {
        const key = secret ? openSecret(orgId, secret, deks) : currentKey;
        const verified = provider === "nmi"
          ? verifyNmiWebhook(bytes, request.headers.get("webhook-signature"), key, config.currency)
          : verifyAuthorizeNetWebhook(bytes, request.headers.get("x-anet-signature"), key, config.currency);
        if (!verified.ok && verified.status === 401) return [];
        return [{ providerAccountId, merchantAccountId, verified }];
      });
      if (!matches.length) return reply(401);
      const [{ providerAccountId, merchantAccountId, verified }] = matches;
      if (matches.length !== 1 || !merchantAccountId) return reply(503);
      if (!verified.ok) return reply(verified.status);
      const [event] = verified.events;
      const ignored = event.kind === "ignored" || event.kind === "billing";
      const payload = JSON.parse(JSON.stringify({ ...event, live: config.live }, (_, value) =>
        typeof value === "bigint" ? value.toString() : value));
      await tx.insert(providerEvents).values({
        orgId, provider, providerAccountId, merchantAccountId, eventId: event.eventId, type: event.kind, envelopeVersion: 1, payload,
        providerPaymentId: "providerPaymentId" in event ? event.providerPaymentId : null,
        providerRefundId: event.kind === "refund" ? event.providerRefundId : null,
        providerDisputeId: event.kind === "dispute" ? event.providerDisputeId : null,
        processedAt: ignored ? new Date() : null, terminalDisposition: ignored ? "ignored" : null,
      }).onConflictDoNothing();
      return reply(200);
    }, { orgId });
  } catch {
    return reply(503);
  }
}
