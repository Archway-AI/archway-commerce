import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { checkouts, fraudEvaluations, fraudOperations, orderLines, orders, shops } from "../db/schema.ts";
import { releaseGateHolds } from "../fulfillment/holds.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { logger } from "../ops/log.ts";
import type { MailingAddress } from "../orders/address.ts";
import { withSegment } from "../orders/attention.ts";
import { queueEvent, type OrderRow } from "../orders/common.ts";
import { appendAssessment, deriveRiskLevel, riskAssessmentBody } from "../orders/risk.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { fraudPolicyOf, preAuthPolicyOf, type FraudPolicy } from "./config.ts";
import {
  applyFraudFact, FRAUD_HOLD_PREFIX, isNewerRevision, overrideFraudEvaluation as overrideStep, runPreAuthCheck,
  type FraudEvaluation, type PreAuthOutcome,
} from "./gate.ts";
import {
  closedReasonCodes, decisionRiskLevel, type ActiveFraudProviderId, type FraudDecision, type FraudProviderPort, type FraudResult,
  type FraudSubject, type FraudWebhookFact,
} from "./port.ts";
import { asGateEvaluation, forgetOrderEvaluations, fraudGate, rememberOrderEvaluations, type FraudEvaluationRow } from "./store.ts";

export const FRAUD_RELEASER = "archway:fraud";
export const FRAUD_ATTENTION = "Fraud ";
const SEVERITY: Record<FraudDecision, number> = { approve: 0, review: 1, decline: 2 };
const OPEN_STATES = ["queued", "submitted", "failed"] as const;

const refuse = (status: 400 | 404 | 409, message: string, code: string) => new UserError(status, message, { field: "id", code });

async function shopPolicy(tx: Tx, orgId: string): Promise<FraudPolicy> {
  return fraudPolicyOf(await currentShopSettings(tx as unknown as Db, orgId) as Parameters<typeof fraudPolicyOf>[0]);
}

const lockOrderRow = async (tx: Tx, orgId: string, orderId: string): Promise<OrderRow> => {
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
  if (!order) throw refuse(404, "order not found", "NOT_FOUND");
  return order;
};

const lockEvaluation = async (tx: Tx, orgId: string, id: string): Promise<FraudEvaluationRow | undefined> =>
  (await tx.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, id))).for("update"))[0];

export async function openOrderFraudEvaluation(tx: Tx, order: Pick<OrderRow, "orgId" | "id">,
  checkout: { id: string; fraudProvider: ActiveFraudProviderId | null; fraudAccountId: string | null }, now: Date): Promise<FraudEvaluationRow | null> {
  if (!checkout.fraudProvider || !checkout.fraudAccountId) {
    rememberOrderEvaluations(tx, order.id, []);
    return null;
  }
  const [preAuth] = await tx.select().from(fraudEvaluations).where(and(
    eq(fraudEvaluations.orgId, order.orgId), eq(fraudEvaluations.checkoutId, checkout.id), eq(fraudEvaluations.mode, "pre_auth"),
    eq(fraudEvaluations.state, "decided"), isNull(fraudEvaluations.orderId),
  )).orderBy(asc(fraudEvaluations.createdAt)).limit(1).for("update");
  if (preAuth) {
    forgetOrderEvaluations(tx);
    const [linked] = await tx.update(fraudEvaluations).set({ orderId: order.id, updatedAt: now })
      .where(and(eq(fraudEvaluations.orgId, order.orgId), eq(fraudEvaluations.id, preAuth.id))).returning();
    rememberOrderEvaluations(tx, order.id, [linked]);
    return linked;
  }
  const policy = await shopPolicy(tx, order.orgId);
  forgetOrderEvaluations(tx);
  const [created] = await tx.insert(fraudEvaluations).values({
    orgId: order.orgId, id: randomUUIDv7(), fraudProvider: checkout.fraudProvider, fraudAccountId: checkout.fraudAccountId,
    checkoutId: checkout.id, orderId: order.id, mode: "post_auth", state: "queued", idempotencyKey: `post_auth:${order.id}`,
    holdUntilDecision: policy.holdUntilDecision, createdAt: now, updatedAt: now,
  }).onConflictDoNothing().returning();
  if (created) rememberOrderEvaluations(tx, order.id, [created]);
  return created ?? null;
}

const FRACTION = /\.(\d+)/;
function instant(value: string): [number, number] | null {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return [ms, Number((FRACTION.exec(value)?.[1] ?? "").padEnd(9, "0").slice(3, 9))];
}

const order3 = (a: number, b: number): "newer" | "tie" | "older" => (b > a ? "newer" : b === a ? "tie" : "older");

export function compareRevision(current: string | null, incoming: string): "newer" | "tie" | "older" {
  if (current === null) return "newer";
  if (/^\d+$/.test(current) && /^\d+$/.test(incoming)) {
    const a = current.replace(/^0+(?=\d)/, ""), b = incoming.replace(/^0+(?=\d)/, "");
    return a.length !== b.length ? order3(a.length, b.length) : a === b ? "tie" : b > a ? "newer" : "older";
  }
  const a = instant(current), b = instant(incoming);
  if (a === null || b === null) return isNewerRevision(current, incoming) ? "newer" : "older";
  return a[0] !== b[0] ? order3(a[0], b[0]) : order3(a[1], b[1]);
}

export type FraudApplyOutcome = { applied: boolean; reason: string; evaluation: FraudEvaluationRow | null; order: OrderRow | null };

export async function applyFraudResult(tx: Tx, orgId: string, evaluationId: string, fact: FraudWebhookFact, now: Date, opts: { synchronous?: boolean } = {}): Promise<FraudApplyOutcome> {
  const [peek] = await tx.select({ orderId: fraudEvaluations.orderId }).from(fraudEvaluations)
    .where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, evaluationId)));
  if (!peek) return { applied: false, reason: "unknown_evaluation", evaluation: null, order: null };
  const order = peek.orderId ? await lockOrderRow(tx, orgId, peek.orderId) : null;
  const row = await lockEvaluation(tx, orgId, evaluationId);
  if (!row) return { applied: false, reason: "unknown_evaluation", evaluation: null, order };
  if (fact.provider !== row.fraudProvider || (row.providerCaseId !== null && fact.caseId !== row.providerCaseId)) {
    return { applied: false, reason: "stale", evaluation: row, order };
  }
  if (row.state === "cancelled") return { applied: false, reason: "cancelled_terminal", evaluation: row, order };
  const claimOnly = fact.decision === null && (fact.claimId !== null || fact.guarantee !== null);
  if (claimOnly) return applyClaimFact(tx, row, order, fact, now);

  const order_ = order ?? null;
  const holdHighRiskOrders = order_ ? await shopHoldsHighRisk(tx, orgId) : false;
  const gateBefore = order_ ? await fraudGate(tx, order_) : null;
  const ordering = opts.synchronous ? (row.providerRevision === null ? "newer" : "older") : compareRevision(row.providerRevision, fact.providerRevision);
  if (ordering === "older") return { applied: false, reason: "stale", evaluation: row, order };
  if (ordering === "tie" && !(fact.decision && (row.decision === null || SEVERITY[fact.decision] > SEVERITY[row.decision]))) {
    return { applied: false, reason: "stale", evaluation: row, order };
  }
  const current = asGateEvaluation(row);
  const step = applyFraudFact(ordering === "tie" || opts.synchronous ? { ...current, providerRevision: null } : current, fact,
    { holdResolution: order_?.holdResolution ?? null, holdHighRiskOrders });
  if (!step.applied) return { applied: false, reason: step.reason, evaluation: row, order };
  const next: FraudEvaluation = step.evaluation;

  let assessmentId = row.riskAssessmentId;
  let after = order_;
  if (order_ && step.appendAssessment) {
    const assessedAt = new Date(Math.max(now.getTime(), order_.updatedAt.getTime() + 1));
    const facts = [{ sentiment: fact.decision === "approve" ? "POSITIVE" : "NEGATIVE", description: `${providerTitle(row.fraudProvider)} ${fact.decision} (case ${fact.caseId})` }] as Parameters<typeof appendAssessment>[5];
    const assessment = await appendAssessment(tx, orgId, order_.id, row.fraudProvider, step.appendAssessment, facts, assessedAt);
    assessmentId = assessment.id;
    const level = (await deriveRiskLevel(tx, orgId, order_.id)) ?? step.appendAssessment;
    const lateDecline = step.orderLevelHold && order_.holdResolution === null && holdHighRiskOrders;
    const declined = `Fraud provider declined: ${row.fraudProvider} case ${fact.caseId}`;
    const attention = fact.decision === "decline" ? declined : fact.decision === "review" ? `Fraud review: ${row.fraudProvider} case ${fact.caseId}` : null;
    [after] = await tx.update(orders).set({
      riskLevel: level, updatedAt: assessedAt, version: sql`${orders.version} + 1`,
      attentionReason: withSegment(order_.attentionReason, FRAUD_ATTENTION, attention),
      ...(lateDecline ? { holdReason: order_.holdReason ? `${order_.holdReason}; ${declined}` : declined } : {}),
    }).where(and(eq(orders.orgId, orgId), eq(orders.id, order_.id))).returning();
    const previous = order_.riskLevel as "LOW" | "MEDIUM" | "HIGH" | null;
    await queueEvent(tx, orgId, "orders/risk_assessment_changed", riskAssessmentBody(order_, {
      level: step.appendAssessment, previous, facts, held: lateDecline, now: assessedAt, provider: row.fraudProvider, orderLevel: level,
    }));
  }
  forgetOrderEvaluations(tx);
  const [updated] = await tx.update(fraudEvaluations).set({
    state: next.state, decision: next.decision, guarantee: next.guarantee, revision: Math.max(next.revision, row.revision + 1),
    providerRevision: opts.synchronous ? row.providerRevision : fact.providerRevision, providerCaseId: next.providerCaseId, score: fact.score === null ? row.score : Math.round(fact.score),
    reasonCodes: closedReasonCodes(fact.reasonCodes), riskAssessmentId: assessmentId,
    decidedAt: next.state === "decided" && (row.decidedAt === null || next.decision !== row.decision) ? now : row.decidedAt, updatedAt: now,
  }).where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, row.id))).returning();

  if (after) after = await settleGate(tx, after, gateBefore?.status === "active", now);
  logger.info("fraud.result_applied", { orgId, evaluationId: row.id, provider: row.fraudProvider, decision: fact.decision, reason: step.reason });
  return { applied: true, reason: step.reason, evaluation: updated, order: after };
}

async function applyClaimFact(tx: Tx, row: FraudEvaluationRow, order: OrderRow | null, fact: FraudWebhookFact, now: Date): Promise<FraudApplyOutcome> {
  if (compareRevision(row.claimRevision, fact.providerRevision) !== "newer") return { applied: false, reason: "stale", evaluation: row, order };
  const terminal = row.guarantee === "won" || row.guarantee === "lost";
  forgetOrderEvaluations(tx);
  const [updated] = await tx.update(fraudEvaluations).set({
    guarantee: terminal ? row.guarantee : fact.guarantee ?? row.guarantee, claimId: row.claimId ?? fact.claimId,
    claimRevision: fact.providerRevision, providerCaseId: row.providerCaseId ?? fact.caseId, revision: row.revision + 1, updatedAt: now,
  }).where(and(eq(fraudEvaluations.orgId, row.orgId), eq(fraudEvaluations.id, row.id))).returning();
  return { applied: true, reason: "claim_applied", evaluation: updated, order };
}

async function settleGate(tx: Tx, order: OrderRow, wasActive: boolean, now: Date): Promise<OrderRow> {
  const gate = await fraudGate(tx, order);
  if (gate.status !== "active" && (wasActive || gate.status === "satisfied")) {
    await releaseGateHolds(tx, order, FRAUD_HOLD_PREFIX, FRAUD_RELEASER, now);
  } else {
    await syncFulfillmentOrders(tx, order, now);
  }
  const [current] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
  return current;
}

const shopHoldsHighRisk = async (db: Queryable, orgId: string): Promise<boolean> => {
  const [shop] = await db.select({ hold: shops.holdHighRiskOrders }).from(shops).where(eq(shops.orgId, orgId));
  return shop?.hold ?? true;
};

const providerTitle = (p: ActiveFraudProviderId) => (p === "signifyd" ? "Signifyd" : "NoFraud");

export async function overrideFraudEvaluation(tx: Tx, orgId: string, evaluationId: string, input: { actor: string; reason: string }, now: Date): Promise<FraudEvaluationRow> {
  if (!input.actor?.trim() || !input.reason?.trim()) throw refuse(400, "an override needs the person who made it and the reason", "INVALID");
  const [peek] = await tx.select({ orderId: fraudEvaluations.orderId }).from(fraudEvaluations)
    .where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, evaluationId)));
  if (!peek) throw refuse(404, "fraud evaluation not found", "NOT_FOUND");
  const order = peek.orderId ? await lockOrderRow(tx, orgId, peek.orderId) : null;
  const row = await lockEvaluation(tx, orgId, evaluationId);
  if (!row) throw refuse(404, "fraud evaluation not found", "NOT_FOUND");
  if (row.state === "overridden") throw refuse(409, "this fraud evaluation cannot be overridden twice", "INVALID_STATE");
  const wasActive = order ? (await fraudGate(tx, order)).status === "active" : false;
  const step = overrideStep(asGateEvaluation(row), { actor: input.actor, reason: input.reason, at: now.toISOString() });
  if (!step.ok) throw refuse(409, `this fraud evaluation cannot be overridden (${step.code})`, "INVALID_STATE");
  forgetOrderEvaluations(tx);
  const [updated] = await tx.update(fraudEvaluations).set({
    state: "overridden", revision: step.evaluation.revision, overrideActor: input.actor.trim(), overrideReason: input.reason.trim(), overriddenAt: now, updatedAt: now,
  }).where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, row.id))).returning();
  if (order) await settleGate(tx, order, wasActive, now);
  logger.warn("fraud.override", { orgId, evaluationId: row.id, provider: row.fraudProvider });
  return updated;
}

export async function cancelOrderFraudEvaluations(tx: Tx, order: Pick<OrderRow, "orgId" | "id">, now: Date): Promise<number> {
  const open = await tx.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, order.orgId), eq(fraudEvaluations.orderId, order.id),
    inArray(fraudEvaluations.state, [...OPEN_STATES]))).for("update");
  for (const e of open) {
    forgetOrderEvaluations(tx);
    await tx.update(fraudEvaluations).set({ state: "cancelled", revision: e.revision + 1, updatedAt: now })
      .where(and(eq(fraudEvaluations.orgId, e.orgId), eq(fraudEvaluations.id, e.id)));
    if (e.providerCaseId) await prepareOperation(tx, e, "cancellation", `cancellation:${e.id}`, { caseId: e.providerCaseId }, now);
  }
  return open.length;
}

type OperationKind = typeof fraudOperations.$inferSelect["operation"];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).digest("hex");

async function prepareOperation(tx: Tx, e: Pick<FraudEvaluationRow, "orgId" | "fraudProvider" | "fraudAccountId" | "id">, operation: OperationKind,
  key: string, request: Record<string, string>, now: Date, due: Date | null = now): Promise<void> {
  await tx.insert(fraudOperations).values({
    orgId: e.orgId, fraudProvider: e.fraudProvider, fraudAccountId: e.fraudAccountId, operationKey: key, operation, requestDigest: digest(request),
    state: "prepared", evaluationId: e.id, nextDueAt: due, createdAt: now, updatedAt: now,
  }).onConflictDoNothing();
}

export async function handoffDisputeToFraud(tx: Tx, order: Pick<OrderRow, "orgId" | "id">, dispute: { id: string; reason: string }, now: Date): Promise<boolean> {
  const [e] = await tx.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, order.orgId), eq(fraudEvaluations.orderId, order.id),
    eq(fraudEvaluations.fraudProvider, "signifyd"), eq(fraudEvaluations.guarantee, "approved"), isNotNull(fraudEvaluations.providerCaseId))).orderBy(asc(fraudEvaluations.createdAt)).limit(1).for("update");
  if (!e) return false;
  await prepareOperation(tx, e, "claim", `claim:${dispute.id}`, { caseId: e.providerCaseId!, disputeId: dispute.id, reason: dispute.reason }, now);
  forgetOrderEvaluations(tx);
  await tx.update(fraudEvaluations).set({ guarantee: "submitted", revision: e.revision + 1, updatedAt: now })
    .where(and(eq(fraudEvaluations.orgId, e.orgId), eq(fraudEvaluations.id, e.id)));
  return true;
}

/**
 * Erasure (§3.6): Commerce keeps no fraud PII (evaluations hold ids, decisions and closed reason codes; receipts are minimized and scrubbed with
 * the other provider events). What the provider holds is its own erasure: one `erasure` obligation per fraud account that saw the person's
 * orders, recorded for an operator (neither provider exposes an erasure call to Commerce), and listed in the erasure report.
 */
export async function recordFraudErasure(tx: Tx, orgId: string, customerId: string, orderIds: readonly string[], now: Date): Promise<{ provider: ActiveFraudProviderId; accountId: string; cases: number }[]> {
  if (!orderIds.length) return [];
  const rows = await tx.select({ provider: fraudEvaluations.fraudProvider, accountId: fraudEvaluations.fraudAccountId, id: fraudEvaluations.id,
    caseId: fraudEvaluations.providerCaseId })
    .from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, orgId), inArray(fraudEvaluations.orderId, [...orderIds]), isNotNull(fraudEvaluations.providerCaseId)));
  const byAccount = new Map<string, { provider: ActiveFraudProviderId; accountId: string; first: string; cases: number }>();
  for (const r of rows) {
    const at = byAccount.get(r.accountId) ?? { provider: r.provider, accountId: r.accountId, first: r.id, cases: 0 };
    at.cases += 1;
    byAccount.set(r.accountId, at);
  }
  for (const a of byAccount.values()) {
    await tx.insert(fraudOperations).values({
      orgId, fraudProvider: a.provider, fraudAccountId: a.accountId, operationKey: `erasure:${customerId}`, operation: "erasure",
      requestDigest: digest({ customerId, cases: a.cases }), state: "prepared", evaluationId: a.first, nextDueAt: null,
      lastErrorCode: "operator_action_required", createdAt: now, updatedAt: now,
    }).onConflictDoNothing();
  }
  return [...byAccount.values()].map(({ provider, accountId, cases }) => ({ provider, accountId, cases }));
}

export async function orderSubject(db: Queryable, order: OrderRow, evaluation: Pick<FraudEvaluationRow, "id" | "checkoutId">, deviceSessionId: string | null): Promise<FraudSubject> {
  const lines = await db.select({ sku: orderLines.sku, title: orderLines.productTitle, quantity: orderLines.quantity, unitMinor: orderLines.unitPriceMinor })
    .from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)));
  return {
    key: `sale:${evaluation.id}`, orderId: order.id, checkoutId: evaluation.checkoutId ?? order.checkoutId ?? order.id,
    amount: { minor: order.totalMinor, currency: order.currency }, createdAt: order.placedAt?.toISOString?.() ?? order.createdAt.toISOString(),
    paymentSignals: { avs: null, cvv: null, bin: null, last4: null, gateway: (order.paymentProvider ?? "stripe") as PaymentProviderId,
      providerPaymentId: order.providerPaymentId ?? order.stripePaymentIntentId ?? null },
    deviceSessionId, buyerIp: null, buyer: { email: order.email ?? null, phone: order.phone ?? null },
    billing: (order.billingAddress ?? null) as MailingAddress | null, shipping: (order.shippingAddress ?? null) as MailingAddress | null,
    lines: lines.map((l) => ({ sku: l.sku, title: l.title, quantity: l.quantity, unitMinor: l.unitMinor })),
  };
}

type Operation = typeof fraudOperations.$inferSelect;

function operationKey(op: Operation) {
  return and(eq(fraudOperations.orgId, op.orgId), eq(fraudOperations.fraudProvider, op.fraudProvider),
    eq(fraudOperations.fraudAccountId, op.fraudAccountId), eq(fraudOperations.operationKey, op.operationKey));
}

export function activeAttempt(op: Operation) {
  return and(operationKey(op), eq(fraudOperations.state, "sent"), eq(fraudOperations.attemptFence, op.attemptFence));
}

function operationLease(now: Date) {
  const leaseUntil = new Date(now.getTime() + 120_000);
  return { state: "sent" as const, leaseUntil, nextDueAt: leaseUntil, updatedAt: now };
}

export async function claimQueuedEvaluation(tx: Tx, orgId: string, now: Date): Promise<Operation | null> {
  const [e] = await tx.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.state, "queued"),
    eq(fraudEvaluations.mode, "post_auth"))).orderBy(asc(fraudEvaluations.updatedAt), asc(fraudEvaluations.id)).limit(1).for("update", { skipLocked: true });
  if (!e) return null;
  forgetOrderEvaluations(tx);
  await tx.update(fraudEvaluations).set({ state: "submitted", revision: e.revision + 1, updatedAt: now })
    .where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, e.id)));
  const [op] = await tx.insert(fraudOperations).values({
    orgId, fraudProvider: e.fraudProvider, fraudAccountId: e.fraudAccountId, operationKey: `sale:${e.id}`, operation: "sale",
    requestDigest: digest({ evaluationId: e.id, orderId: e.orderId ?? "" }), evaluationId: e.id, createdAt: now, ...operationLease(now),
  }).returning();
  return op;
}

export const resultFact = (provider: ActiveFraudProviderId, result: FraudResult, eventId: string, at: Date): FraudWebhookFact => ({
  provider, eventId, caseId: result.caseId, decision: result.decision, guarantee: result.guarantee, claimId: null,
  providerRevision: at.toISOString(), score: result.score, reasonCodes: result.reasonCodes,
});

export async function recordSaleOutcome(tx: Tx, op: Operation, e: FraudEvaluationRow, outcome: Awaited<ReturnType<FraudProviderPort["submitSale"]>>, now: Date, retryAt: Date): Promise<FraudApplyOutcome | null> {
  const opWhere = activeAttempt(op);
  if (outcome.ok) {
    const [confirmed] = await tx.update(fraudOperations).set({ state: "confirmed", remoteId: outcome.value.caseId, leaseUntil: null,
      nextDueAt: null, lastErrorCode: null, updatedAt: now }).where(opWhere).returning({ key: fraudOperations.operationKey });
    if (!confirmed) return null;
    return applyFraudResult(tx, e.orgId, e.id, resultFact(e.fraudProvider, outcome.value, op.operationKey, now), now, { synchronous: true });
  }
  const unknown = outcome.error.kind === "retryable" || (outcome.error.kind === "provider" && outcome.error.unknown);
  const [updated] = await tx.update(fraudOperations).set({ state: unknown ? "unknown" : "refused", nextDueAt: unknown ? retryAt : null,
    leaseUntil: null, lastErrorCode: outcome.error.code, updatedAt: now }).where(opWhere).returning({ key: fraudOperations.operationKey });
  if (updated && !unknown) {
    const order = e.orderId ? await lockOrderRow(tx, e.orgId, e.orderId) : null;
    const row = await lockEvaluation(tx, e.orgId, e.id);
    if (row && row.state === "submitted") {
      forgetOrderEvaluations(tx);
      await tx.update(fraudEvaluations).set({ state: "failed", revision: row.revision + 1, updatedAt: now })
        .where(and(eq(fraudEvaluations.orgId, e.orgId), eq(fraudEvaluations.id, e.id)));
      if (order) await syncFulfillmentOrders(tx, order, now);
    }
  }
  return null;
}

export async function claimDueOperation(tx: Tx, orgId: string, now: Date): Promise<Operation | null> {
  const expired = lte(fraudOperations.leaseUntil, now);
  const due = and(inArray(fraudOperations.state, ["prepared", "unknown"]), lte(fraudOperations.nextDueAt, now),
    or(isNull(fraudOperations.leaseUntil), expired));
  const legacySale = and(eq(fraudOperations.operation, "sale"), isNull(fraudOperations.leaseUntil), isNull(fraudOperations.nextDueAt));
  const abandoned = and(eq(fraudOperations.state, "sent"), or(expired, legacySale));
  const [op] = await tx.select().from(fraudOperations).where(and(eq(fraudOperations.orgId, orgId), or(due, abandoned)))
    .orderBy(asc(fraudOperations.nextDueAt)).limit(1).for("update", { skipLocked: true });
  if (!op) return null;
  const [claimed] = await tx.update(fraudOperations).set({
    ...operationLease(now), attemptFence: op.state === "prepared" ? op.attemptFence : op.attemptFence + 1,
  }).where(operationKey(op)).returning();
  return claimed;
}

export type PreAuthDecision = PreAuthOutcome | { action: "skip"; reason: "disabled" | "hosted_checkout" | "no_route" };

export async function evaluateCheckoutPreAuth(db: Db, port: FraudProviderPort,
  checkout: { orgId: string; id: string; fraudProvider: ActiveFraudProviderId | null; fraudAccountId: string | null; hostedCheckout: boolean },
  subject: FraudSubject, policy: FraudPolicy, now: () => Date): Promise<PreAuthDecision> {
  if (!policy.preAuthEnabled) return { action: "skip", reason: "disabled" };
  if (checkout.hostedCheckout) return { action: "skip", reason: "hosted_checkout" };
  if (!checkout.fraudProvider || !checkout.fraudAccountId) return { action: "skip", reason: "no_route" };
  const outcome = await runPreAuthCheck(port, subject, preAuthPolicyOf(policy));
  const result = outcome.result;
  if (result) {
    const at = now();
    const holdUntilDecision = outcome.action === "confirm" ? outcome.holdUntilDecision : policy.holdUntilDecision;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${checkout.orgId}, true)`);
      forgetOrderEvaluations(tx);
      await tx.insert(fraudEvaluations).values({
        orgId: checkout.orgId, id: randomUUIDv7(), fraudProvider: checkout.fraudProvider!, fraudAccountId: checkout.fraudAccountId!,
        checkoutId: checkout.id, mode: "pre_auth", state: "decided", decision: result.decision, guarantee: result.guarantee,
        score: result.score === null ? null : Math.round(result.score), reasonCodes: closedReasonCodes(result.reasonCodes),
        idempotencyKey: `pre_auth:${checkout.id}`, providerCaseId: result.caseId, providerRevision: null, revision: 1,
        holdUntilDecision, decidedAt: at, createdAt: at, updatedAt: at,
      }).onConflictDoNothing();
    });
  }
  return outcome;
}

export const decisionLevel = decisionRiskLevel;

export async function checkoutFraudRoute(db: Queryable, orgId: string, checkoutId: string): Promise<{ provider: ActiveFraudProviderId; accountId: string } | null> {
  const [c] = await db.select({ provider: checkouts.fraudProvider, accountId: checkouts.fraudAccountId }).from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  return c?.provider && c.accountId ? { provider: c.provider, accountId: c.accountId } : null;
}
