import { and, eq, isNull, sql } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { fraudAccounts, orders, providerEvents } from "../db/schema.ts";
import { applyFraudResult } from "../fraud/service.ts";
import { evaluationForCase } from "../fraud/store.ts";
import { verifyNoFraudWebhook } from "../fraud/nofraud-adapter.ts";
import type { ActiveFraudProviderId, FraudWebhookFact } from "../fraud/port.ts";
import { verifySignifydWebhook } from "../fraud/signifyd-adapter.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { logger } from "../ops/log.ts";
import { areExperimentalAdaptersEnabled, experimentalAdapterMessage } from "../payments/experimental.ts";
import { shopSettings, type ShopSettings } from "../shop/settings.ts";

export const FRAUD_PROVIDERS: readonly ActiveFraudProviderId[] = ["signifyd", "nofraud"];
export const isFraudProvider = (value: string | undefined): value is ActiveFraudProviderId => FRAUD_PROVIDERS.includes(value as ActiveFraudProviderId);

export type FraudReceipt = { version: 1; fraudAccountId?: string; fact: FraudWebhookFact };
export type FraudReceiptOutcome = "processed" | "duplicate" | "unknown_case";

type FraudCredentials = Pick<ShopSettings, never> & { signifyd?: { apiKey?: string }; nofraud?: { webhookSecret?: string } };

export function verifyFraudWebhook(provider: ActiveFraudProviderId, settings: FraudCredentials, body: Uint8Array, headers: Headers):
  { ok: true; fact: FraudWebhookFact } | { ok: false; status: 400 | 401 | 503 } {
  if (provider === "signifyd") {
    const key = settings.signifyd?.apiKey;
    if (!key) return { ok: false, status: 503 };
    const v = verifySignifydWebhook(key, body, headers);
    return v.ok ? v : { ok: false, status: v.reason === "malformed" ? 400 : 401 };
  }
  const v = verifyNoFraudWebhook(settings.nofraud?.webhookSecret, body, headers);
  if (v.ok) return v;
  return { ok: false, status: v.reason === "not_configured" ? 503 : v.reason === "malformed" ? 400 : 401 };
}

const receiptType = (fact: FraudWebhookFact) => (fact.decision ? `fraud.decision.${fact.decision}` : fact.claimId ? "fraud.claim" : "fraud.guarantee");

export async function storeFraudReceipt(tx: Tx, orgId: string, fraudAccountId: string, fact: FraudWebhookFact, now: Date): Promise<boolean> {
  const evaluation = await evaluationForCase(tx, orgId, fact.provider, fraudAccountId, fact.caseId);
  const [order] = evaluation?.orderId
    ? await tx.select({ customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, evaluation.orderId)))
    : [];
  const payload: FraudReceipt = { version: 1, fraudAccountId: evaluation?.fraudAccountId ?? fraudAccountId, fact };
  const [inserted] = await tx.insert(providerEvents).values({
    orgId, provider: fact.provider, eventId: fact.eventId, type: receiptType(fact), envelopeVersion: 1, payload,
    providerAccountId: null, merchantAccountId: null, receivedAt: now,
    erasedFor: order?.customerId ? [order.customerId] : null,
  }).onConflictDoNothing().returning({ id: providerEvents.eventId });
  return !!inserted;
}

export async function applyFraudReceipt(tx: Tx, orgId: string, provider: ActiveFraudProviderId, eventId: string, now: Date): Promise<FraudReceiptOutcome> {
  const [row] = await tx.select({ payload: providerEvents.payload, processedAt: providerEvents.processedAt }).from(providerEvents)
    .where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId))).for("update");
  if (!row || row.processedAt) return "duplicate";
  const receipt = row.payload as FraudReceipt;
  if (receipt?.version !== 1 || receipt.fact?.provider !== provider || receipt.fact.eventId !== eventId) throw new Error("Invalid fraud receipt");
  let accountId = receipt.fraudAccountId;
  if (!accountId) {
    const accounts = await tx.select({ id: fraudAccounts.id }).from(fraudAccounts)
      .where(and(eq(fraudAccounts.orgId, orgId), eq(fraudAccounts.fraudProvider, provider))).limit(2);
    if (accounts.length !== 1) return "unknown_case";
    accountId = accounts[0].id;
  }
  const evaluation = await evaluationForCase(tx, orgId, provider, accountId, receipt.fact.caseId);
  if (!evaluation) return "unknown_case";
  const outcome = await applyFraudResult(tx, orgId, evaluation.id, receipt.fact, now);
  const customer = outcome.order?.customerId ?? null;
  await tx.update(providerEvents).set({
    processedAt: now, lastError: null, leaseUntil: null, nextAttemptAt: null,
    ...(customer ? { erasedFor: sql`array(select distinct unnest(coalesce(${providerEvents.erasedFor}, '{}') || array[${customer}]::uuid[]))` } : {}),
  }).where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId), isNull(providerEvents.processedAt)));
  return "processed";
}

export async function receiveFraudWebhook(db: Db, orgId: string, provider: ActiveFraudProviderId, request: Request, now = () => new Date(), env?: NodeJS.ProcessEnv): Promise<Response> {
  if (!areExperimentalAdaptersEnabled(env)) return Response.json({ error: experimentalAdapterMessage(provider) }, { status: 503 });
  const body = await readBoundedBytes(request, MAX_WEBHOOK_BODY_BYTES);
  if (body === null) return Response.json({ error: "the request body is too large" }, { status: 413 });
  const settings = shopSettings(orgId);
  const verified = verifyFraudWebhook(provider, settings, body, request.headers);
  if (!verified.ok) {
    logger.warn("webhook.fraud.rejected", { provider, status: verified.status });
    return Response.json({ error: verified.status === 503 ? "fraud webhooks are not configured for this org" : verified.status === 400 ? "malformed webhook" : "invalid signature" },
      { status: verified.status });
  }
  const { fact } = verified;
  const environment = settings[provider].environment;
  const stored = await withTx(db, async (tx) => {
    if (!environment) return null;
    const [account] = await tx.select({ id: fraudAccounts.id }).from(fraudAccounts).where(and(
      eq(fraudAccounts.orgId, orgId), eq(fraudAccounts.fraudProvider, provider), eq(fraudAccounts.live, environment === "production"),
      eq(fraudAccounts.active, true), isNull(fraudAccounts.retiredAt),
    ));
    return account ? storeFraudReceipt(tx, orgId, account.id, fact, now()) : null;
  }, { orgId });
  if (stored === null) return Response.json({ error: "fraud account is not configured" }, { status: 503 });
  if (stored) {
    let outcome: FraudReceiptOutcome | "apply_failed";
    try {
      outcome = await withTx(db, (tx) => applyFraudReceipt(tx, orgId, provider, fact.eventId, now()), { orgId });
    } catch {
      outcome = "apply_failed";
    }
    if (outcome === "unknown_case" || outcome === "apply_failed") logger.warn("webhook.fraud.deferred", { orgId, provider, eventId: fact.eventId, reasonCode: outcome });
  }
  logger.info("webhook.fraud", { provider, stored, decision: fact.decision });
  return Response.json({ received: true }, { status: 200 });
}
