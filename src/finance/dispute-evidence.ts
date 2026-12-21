import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { withTx, type Db } from "../db/client.ts";
import { disputes, orders, paymentAccounts, paymentMerchantAccounts as merchants, providerOperations as ops } from "../db/schema.ts";
import { decimal } from "../format.ts";
import { credentialOf, type Credential } from "../governance/auth.ts";
import { EVIDENCE_ACTION, personOnly } from "../governance/person-only.ts";
import { isOwnerPerson } from "../governance/port.ts";
import { queueEvent } from "../orders/common.ts";
import { evidenceFields, textFields, type Attachment, type Evidence } from "../payments/evidence.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import { awaitsEvidence, disputePredicate, disputeRefOf } from "./read.ts";

type Dispute = typeof disputes.$inferSelect;
export type EvidenceDeps = { evidenceCheckout?: Pick<CheckoutDeps, "registry" | "adyenGateway" | "stripe" | "stripeLivemode" | "stripeAccount" | "stripeLiveAllowed"> };
const context = new AsyncLocalStorage<{ actorId: string; deps: EvidenceDeps; evidence?: Evidence; digest?: string }>();
const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const conflict = () => new WriteError(409, "Dispute evidence is already reserved or no longer eligible");
const draftLocations: Partial<Record<PaymentProviderId, string>> = {
  stripe: "Stripe Dashboard",
  braintree: "Braintree Control Panel",
  adyen: "Adyen Customer Area",
  paypal: "PayPal Resolution Center",
};

export function parseEvidence(body: Record<string, unknown>) {
  try {
    const keys = [...Object.keys(textFields), "attachments", "shippingDateConfirmed"];
    if (Object.keys(body).some(k => !keys.includes(k))) throw new TypeError();
    const raw = body.attachments === undefined ? [] : body.attachments;
    if (!Array.isArray(raw) || raw.length > 5) throw new TypeError();
    const attachments: Attachment[] = raw.map(file => {
      if (typeof file.bytes !== "string" || file.bytes.length > 5592408) throw new TypeError();
      const bytes = Buffer.from(file.bytes, "base64");
      if (bytes.toString("base64") !== file.bytes) throw new TypeError();
      return { field: file.field, filename: file.filename, mimeType: file.mimeType, bytes };
    });
    const evidence: Evidence = { attachments };
    for (const key of Object.keys(textFields) as (keyof typeof textFields)[]) {
      const value = body[key];
      if (value === undefined) continue;
      if (typeof value !== "string") throw new TypeError();
      if (value.trim()) evidence[key] = value.trim();
    }
    if (evidence.shippingDate && body.shippingDateConfirmed !== true) throw new TypeError();
    const fields = evidenceFields(evidence);
    const files = attachments.map(({ bytes, ...file }) => ({ ...file, digest: hash(bytes) }));
    return { evidence, digest: hash(JSON.stringify({ fields, files })), fileCount: files.length };
  } catch {
    throw new WriteError(400, "Invalid dispute evidence. Confirm shipment dates and check attachment types and sizes.");
  }
}

async function gatewayFor(db: Db, d: Dispute, deps: EvidenceDeps) {
  const { orgId, paymentProvider, providerAccountId: accountId, merchantAccountId } = d;
  const checkout = deps.evidenceCheckout;
  if (!checkout || !accountId || !merchantAccountId || !paymentProvider) return;
  const [account] = await db.select({ live: paymentAccounts.live, mode: paymentAccounts.authMode }).from(paymentAccounts)
    .innerJoin(merchants, and(eq(merchants.orgId, orgId), eq(merchants.providerAccountId, accountId),
      eq(merchants.paymentProvider, paymentProvider), paymentProvider === "stripe" ? eq(merchants.externalRef, paymentAccounts.merchantRef) : undefined, eq(merchants.id, merchantAccountId)))
    .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, accountId), eq(paymentAccounts.paymentProvider, paymentProvider)));
  if (!account || (paymentProvider === "stripe" && account.live && checkout.stripeLiveAllowed?.() === false)) return;
  const route = { orgId, accountId, merchantAccountId, live: account.live, paymentProvider };
  try {
    const byok = paymentProvider === "stripe" && account.mode === "byok" && checkout.stripe?.updateDispute && checkout.stripe.retrieveDispute &&
      checkout.stripe.uploadEvidence && (checkout.stripe.forRoute || (!checkout.stripeAccount && account.live === (checkout.stripeLivemode ?? false)));
    const gateway = checkout.registry?.(orgId, { db, route, currency: d.currency }).get(merchantAccountId)
      ?? (paymentProvider === "adyen" ? checkout.adyenGateway?.(db, route) : undefined)
      ?? (byok && checkout.stripe
        ? new StripeGatewayAdapter(route, checkout.stripe.forRoute?.(route) ?? checkout.stripe) : undefined);
    if (gateway?.capabilities.supportsDisputeEvidence && gateway.route.accountId === accountId && gateway.route.orgId === orgId &&
      gateway.route.live === account.live && gateway.route.merchantAccountId === merchantAccountId && gateway.route.paymentProvider === paymentProvider) return gateway;
  } catch {
    return;
  }
}

const maySubmitEvidence = ({ actor, sharedToken }: Credential) => !sharedToken && isOwnerPerson(actor);

export function evidenceAccess(db: Db, deps: EvidenceDeps, credential: Credential) {
  if (!maySubmitEvidence(credential)) return;
  const routes = new Map<string, Promise<boolean>>();
  return (d: Dispute) => {
    const key = JSON.stringify([d.orgId, d.paymentProvider, d.providerAccountId, d.merchantAccountId, d.currency]);
    const accessible = routes.get(key) ?? gatewayFor(db, d, deps).then(Boolean);
    routes.set(key, accessible);
    return accessible;
  };
}

export function registerEvidence(app: Hono, kit: AdminKit, deps: EvidenceDeps) {
  const path = `${kit.org}/finance/disputes/:disputeId/evidence`;
  app.post(path, async (c, next) => {
    const credential = credentialOf(c);
    if (!maySubmitEvidence(credential)) return c.json({ error: "Submitting dispute evidence requires a shop owner key" }, 403);
    if (!c.req.header("Idempotency-Key")?.trim()) return c.json({ error: "Idempotency-Key required" }, 400);
    return context.run({ actorId: credential.actor.id, deps }, next);
  }, kit.write(EVIDENCE_ACTION, async (orgId, body, c) => {
    const ref = disputeRefOf(c.req.param("disputeId") ?? "");
    if (!ref) throw new WriteError(404, "Dispute not found");
    const [d, collision] = await kit.db.select().from(disputes).where(disputePredicate(orgId, ref)).limit(2);
    if (collision) throw new WriteError(409, "Ambiguous dispute identifier. Use the dispute GID.");
    if (!d) throw new WriteError(404, "Dispute not found");
    const { evidence, digest, fileCount } = parseEvidence(body);
    Object.assign(context.getStore()!, { evidence, digest });
    return { disputeId: d.id, digest, fileCount };
  }, { action: EVIDENCE_ACTION, matches: () => false }));
}

export const submitDisputeEvidence = personOnly("submit evidence", async ({ db, orgId, requester }, params) => {
  const input = context.getStore();
  if (!input?.evidence || requester.orgId !== orgId || input.actorId !== requester.id || !isOwnerPerson(requester) || input.digest !== params.digest ||
    typeof params.disputeId !== "string" || typeof params.digest !== "string") throw new WriteError(403, "Personal finance access required");
  const { disputeId, digest } = params;
  const filter = and(eq(disputes.orgId, orgId), eq(disputes.id, disputeId));
  const [initial] = await db.select().from(disputes).where(filter);
  if (!initial) throw new WriteError(404, "Dispute not found");
  const gateway = await gatewayFor(db, initial, input.deps);
  if (!gateway) throw new WriteError(409, "Dispute evidence unsupported or original provider route unavailable");
  const { paymentProvider, accountId: providerAccountId, merchantAccountId } = gateway.route;
  const remoteId = initial.providerDisputeId ?? initial.stripeDisputeId;
  if (!remoteId) throw conflict();
  const route = { orgId, providerAccountId, merchantAccountId, paymentProvider };
  const key = `evidence:${disputeId}`;
  const requestDigest = hash(JSON.stringify({ ...route, remoteId, digest }));
  const where = (id: string) => and(eq(ops.orgId, orgId), eq(ops.paymentProvider, paymentProvider),
    eq(ops.providerAccountId, providerAccountId), eq(ops.merchantAccountId, merchantAccountId), eq(ops.operationKey, id));
  const claim = await withTx(db, async tx => {
    const [d] = await tx.select().from(disputes).where(filter).for("update");
    if (!d || d.providerAccountId !== providerAccountId || d.merchantAccountId !== merchantAccountId ||
      (d.providerDisputeId ?? d.stripeDisputeId) !== remoteId || d.evidenceSentOn || d.paymentProvider !== paymentProvider) throw conflict();
    const [prior] = await tx.select().from(ops).where(where(key)).for("update");
    const eligible = awaitsEvidence(d);
    const reconcile = prior !== undefined && prior.state !== "refused";
    const now = new Date();
    if (reconcile) {
      if (prior.requestDigest !== requestDigest || prior.state === "confirmed" || (prior.leaseUntil && prior.leaseUntil > now)) throw conflict();
    } else if (!eligible) throw conflict();
    const attemptFence = reconcile ? prior.attemptFence : (prior?.attemptFence ?? 0) + 1;
    const leaseUntil = new Date(now.getTime() + 120000);
    const lease = { requestDigest, attemptFence, state: "sent", leaseUntil, lastErrorCode: null, updatedAt: now };
    if (prior) await tx.update(ops).set(lease).where(where(key));
    else await tx.insert(ops).values({ ...route, operation: "evidence", operationKey: key, ...lease });
    return { attemptFence, leaseUntil, reconcile, reconcileOnly: !eligible, dueBy: d.evidenceDueBy };
  });
  const owned = and(where(key), eq(ops.attemptFence, claim.attemptFence), eq(ops.leaseUntil, claim.leaseUntil), eq(ops.state, "sent"));
  const submissionKey = `${key}:a${claim.attemptFence}`;
  const result = await gateway.submitEvidence({
    ...input.evidence, disputeId: remoteId, key: submissionKey, reconcile: claim.reconcile, reconcileOnly: claim.reconcileOnly, dueBy: claim.dueBy,
    persistFile: async (operationKey, fileDigest, upload) => {
      await db.insert(ops).values({ ...route, operationKey, requestDigest: fileDigest, operation: "evidence_file", state: "sent" }).onConflictDoNothing();
      const [file] = await db.select().from(ops).where(where(operationKey));
      if (!file || file.requestDigest !== fileDigest) throw conflict();
      if (file.remoteId) return file.remoteId;
      const id = await upload();
      await db.update(ops).set({ remoteId: id, state: "confirmed", updatedAt: new Date() }).where(where(operationKey));
      return id;
    },
  }, { timeoutMs: 60000, retries: 0 });
  if (!result.ok) {
    const refused = result.error.kind === "provider" && !result.error.unknown;
    await db.update(ops).set({ state: refused ? "refused" : "unknown", leaseUntil: null, updatedAt: new Date() }).where(owned);
    if (refused && result.error.code === "saved_draft") {
      const location = draftLocations[paymentProvider] ?? paymentProvider;
      throw new WriteError(409, `Finish submitting your saved draft in ${location}.`);
    }
    if (refused && paymentProvider === "paypal") throw new WriteError(409, "PayPal declined the evidence. Review the case in the PayPal Resolution Center.");
    if (refused) throw new WriteError(409, "Provider refused the evidence submission");
    throw Object.assign(new WriteError(503, "Provider evidence unconfirmed. Retry the same submission."), { outcomeUnknown: true });
  }
  return withTx(db, async tx => {
    const [d] = await tx.select().from(disputes).where(filter).for("update");
    const [confirmed] = await tx.update(ops).set({ state: "confirmed", remoteId, leaseUntil: null, updatedAt: new Date() })
      .where(owned).returning({ id: ops.operationKey });
    if (!confirmed || !d || d.evidenceSentOn) throw conflict();
    const [row] = await tx.update(disputes).set({ evidenceSentOn: sql`now()`, updatedAt: sql`now()`,
      evidenceSubmissionCount: sql`${disputes.evidenceSubmissionCount} + 1` }).where(filter).returning();
    const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, d.orderId)));
    const evidenceSentOn = row.evidenceSentOn!.toISOString();
    await queueEvent(tx, orgId, "disputes/update", {
      id: remoteId, order_id: Number(order.legacyId), order_number: order.number, type: d.kind, currency: d.currency,
      amount: decimal(d.amountMinor, d.currency), reason: d.reason, network_reason_code: null, status: d.status,
      evidence_due_by: d.evidenceDueBy?.toISOString() ?? null, evidence_sent_on: evidenceSentOn,
      finalized_on: d.closedAt?.toISOString() ?? null, initiated_at: d.openedAt.toISOString(),
    });
    return { status: 200 as const, body: { evidenceSentOn, evidenceSubmissionCount: row.evidenceSubmissionCount } };
  });
});
