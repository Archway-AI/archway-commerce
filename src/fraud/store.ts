import { and, asc, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Queryable } from "../db/client.ts";
import { fraudAccounts, fraudEvaluations } from "../db/schema.ts";
import { evaluateFraudGate, type FraudEvaluation, type FraudGate } from "./gate.ts";
import type { ActiveFraudProviderId } from "./port.ts";

export type FraudEvaluationRow = typeof fraudEvaluations.$inferSelect;

export const asGateEvaluation = (r: FraudEvaluationRow): FraudEvaluation => ({
  id: r.id, provider: r.fraudProvider, mode: r.mode, state: r.state, decision: r.decision, holdUntilDecision: r.holdUntilDecision,
  guarantee: r.guarantee, revision: r.revision, providerRevision: r.providerRevision, providerCaseId: r.providerCaseId,
  overrideActor: r.overrideActor, overrideReason: r.overrideReason, overriddenAt: r.overriddenAt?.toISOString() ?? null,
});

const known = new WeakMap<object, Map<string, FraudEvaluationRow[]>>();
export function rememberOrderEvaluations(db: Queryable, orderId: string, rows: FraudEvaluationRow[]): void {
  const m = known.get(db) ?? new Map<string, FraudEvaluationRow[]>();
  m.set(orderId, rows);
  known.set(db, m);
}
export const forgetOrderEvaluations = (db: Queryable): void => { known.delete(db); };

export async function orderEvaluations(db: Queryable, orgId: string, orderId: string): Promise<FraudEvaluationRow[]> {
  const memo = known.get(db)?.get(orderId);
  if (memo) return memo;
  return db.select().from(fraudEvaluations)
    .where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.orderId, orderId), isNotNull(fraudEvaluations.orderId)))
    .orderBy(asc(fraudEvaluations.createdAt), asc(fraudEvaluations.id));
}

export async function fraudGate(db: Queryable, order: { orgId: string; id: string }): Promise<FraudGate> {
  return evaluateFraudGate((await orderEvaluations(db, order.orgId, order.id)).map(asGateEvaluation));
}

export async function evaluationForCase(db: Queryable, orgId: string, provider: ActiveFraudProviderId, accountId: string, caseId: string): Promise<FraudEvaluationRow | null> {
  const verified = alias(fraudAccounts, "verified");
  const e = fraudEvaluations;
  const exact = eq(e.fraudAccountId, accountId);
  const [first, second] = await db.select({ evaluation: e }).from(e)
    .innerJoin(fraudAccounts, and(eq(fraudAccounts.orgId, e.orgId), eq(fraudAccounts.id, e.fraudAccountId)))
    .innerJoin(verified, and(eq(verified.orgId, e.orgId), eq(verified.fraudProvider, e.fraudProvider),
      eq(verified.id, accountId), eq(verified.live, fraudAccounts.live)))
    .where(and(eq(e.orgId, orgId), eq(e.fraudProvider, provider),
      or(exact, isNotNull(fraudAccounts.retiredAt)),
      or(eq(e.providerCaseId, caseId), and(isNull(e.providerCaseId), sql`${e.checkoutId}::text = ${caseId}`))))
    .orderBy(desc(exact), asc(e.createdAt)).limit(2);
  if (!first || (second && first.evaluation.fraudAccountId !== accountId)) return null;
  return first.evaluation;
}
