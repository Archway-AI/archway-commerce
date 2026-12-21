// Track C safety rules (payments Wave 2 ADR §3.3, §3.7) as pure functions: which fraud evaluations hold fulfilment, the audited override,
// the late-decline order-hold rule, risk-level precedence across sources, reserved gate hold handles, provider-result application with
// revision fencing, and the pre-auth deadline. ensureGateHolds, processPaidOrder guard 2, riskReady, the release refusal and the fraud
// invariants read these and decide nothing on their own. Nothing here touches the database.
import type { CallOptions } from "../checkout/stripe.ts";
import type { Failure } from "../payments/port.ts";
import { LANDED_COST_HOLD_PREFIX } from "../landed-cost/gate.ts";
import {
  decisionRiskLevel, type ActiveFraudProviderId, type FraudDecision, type FraudEvaluationMode, type FraudEvaluationState, type FraudPreAuthRequest,
  type FraudProviderPort, type FraudResult, type FraudWebhookFact, type GuaranteeDisposition, type RiskLevel,
} from "./port.ts";

export const FRAUD_HOLD_PREFIX = "fraud:";
export const fraudHoldHandle = (provider: ActiveFraudProviderId): string => FRAUD_HOLD_PREFIX + provider;
/** Handle prefixes only gate actions may place or release (§3.7). */
export const MANAGED_GATE_HOLD_PREFIXES = [FRAUD_HOLD_PREFIX, LANDED_COST_HOLD_PREFIX] as const;
/** Merchant and app holds per fulfilment order: `HOLD_LIMIT` in src/fulfillment/holds.ts. Gate holds sit outside it. */
export const USER_HOLD_LIMIT = 10;

/** One `cm__fraud_evaluations` row as the gate reads it. */
export type FraudEvaluation = {
  id: string;
  provider: ActiveFraudProviderId;
  mode: FraudEvaluationMode;
  state: FraudEvaluationState;
  decision: FraudDecision | null;
  /** Snapshotted at creation from `fraud.holdUntilDecision`; never changes. */
  holdUntilDecision: boolean;
  guarantee: GuaranteeDisposition | null;
  revision: number;
  providerRevision: string | null;
  providerCaseId: string | null;
  overrideActor: string | null;
  overrideReason: string | null;
  overriddenAt: string | null;
};

/**
 * The §3.3 gate-holding table, with the R3 review's failed rule:
 * queued/submitted and decided `review` hold iff `holdUntilDecision`; `failed` holds iff `holdUntilDecision` (fail closed: a failed evaluation
 * under hold-until-decision never ships without a decision or an audited override); decided `decline` always holds; decided `approve`,
 * `overridden` and `cancelled` never hold. A `decided` row with no decision is malformed and holds.
 */
export function isGateHolding(e: Pick<FraudEvaluation, "state" | "decision" | "holdUntilDecision">): boolean {
  switch (e.state) {
    case "queued": case "submitted": case "failed": return e.holdUntilDecision;
    case "decided":
      if (e.decision === "decline" || e.decision === null) return true;
      return e.decision === "review" ? e.holdUntilDecision : false;
    case "overridden": case "cancelled": return false;
  }
}

export type FraudGate = {
  status: "none" | "active" | "satisfied";
  /** The gate-holding evaluations' ids. */
  holding: string[];
  /** The live `fraud:<provider>` handles ensureGateHolds must keep on every open fulfilment order. */
  handles: string[];
};

/** `fraudGate`: `none` with no evaluation, `active` when any evaluation is gate-holding, `satisfied` otherwise. */
export function evaluateFraudGate(evaluations: readonly FraudEvaluation[]): FraudGate {
  if (!evaluations.length) return { status: "none", holding: [], handles: [] };
  const holding = evaluations.filter(isGateHolding);
  return {
    status: holding.length ? "active" : "satisfied",
    holding: holding.map(e => e.id),
    handles: [...new Set(holding.map(e => fraudHoldHandle(e.provider)))].sort(),
  };
}

/** riskReady (§3.3): a stored Stripe charge, or a satisfied fraud gate. */
export const riskReady = (stripeRiskReady: boolean, evaluations: readonly FraudEvaluation[]): boolean =>
  stripeRiskReady || evaluateFraudGate(evaluations).status === "satisfied";

const present = (value: string | null): value is string => value !== null && value.trim() !== "";
export const OVERRIDE_AUDIT_FIELDS = ["overrideActor", "overrideReason", "overriddenAt"] as const;
export type OverrideAuditField = (typeof OVERRIDE_AUDIT_FIELDS)[number];
export type OverrideCheck = { ok: true } | { ok: false; code: "audit_incomplete" | "audit_on_non_overridden_row" | "bad_timestamp"; field: OverrideAuditField };

/**
 * `cm_fraud_eval_override_audit` as a pure function, all-or-nothing: `num_nonnulls` of the three override fields (blank counts as null) is 3
 * exactly when `state = 'overridden'` and 0 otherwise. `overriddenAt` must parse.
 */
export function validateFraudOverride(e: Pick<FraudEvaluation, "state" | OverrideAuditField>): OverrideCheck {
  const set = OVERRIDE_AUDIT_FIELDS.filter(field => present(e[field]));
  if (e.state !== "overridden") return set.length ? { ok: false, code: "audit_on_non_overridden_row", field: set[0] } : { ok: true };
  const missing = OVERRIDE_AUDIT_FIELDS.find(field => !present(e[field]));
  if (missing) return { ok: false, code: "audit_incomplete", field: missing };
  if (!Number.isFinite(Date.parse(e.overriddenAt!))) return { ok: false, code: "bad_timestamp", field: "overriddenAt" };
  return { ok: true };
}

export type FraudTransitionCheck =
  | { ok: true }
  | { ok: false; code: "overridden_terminal" | "override_not_gate_holding" | "override_audit_changed" | "hold_until_decision_changed" | "revision_regressed" | "audit_invalid" };

/**
 * The override immutability trigger as a pure function, for an UPDATE `before` → `after`: no state leaves `overridden`; the override columns
 * and `hold_until_decision` never change once set; an override is allowed only on a gate-holding evaluation; `revision` never decreases and
 * moves forward with every state change; and the result satisfies the override audit.
 */
export function validateFraudTransition(before: FraudEvaluation, after: FraudEvaluation): FraudTransitionCheck {
  if (before.state === "overridden" && after.state !== "overridden") return { ok: false, code: "overridden_terminal" };
  if (before.holdUntilDecision !== after.holdUntilDecision) return { ok: false, code: "hold_until_decision_changed" };
  if (before.state === "overridden" && OVERRIDE_AUDIT_FIELDS.some(field => before[field] !== after[field])) return { ok: false, code: "override_audit_changed" };
  if (after.state === "overridden" && before.state !== "overridden" && !isGateHolding(before)) return { ok: false, code: "override_not_gate_holding" };
  if (after.revision < before.revision || (after.state !== before.state && after.revision <= before.revision)) return { ok: false, code: "revision_regressed" };
  if (!validateFraudOverride(after).ok) return { ok: false, code: "audit_invalid" };
  return { ok: true };
}

/** `overrideFraudEvaluation` as a pure step: the next row, or why the override is refused. The row itself is the audit record. */
export function overrideFraudEvaluation(e: FraudEvaluation, input: { actor: string; reason: string; at: string }):
  { ok: true; evaluation: FraudEvaluation } | { ok: false; code: Exclude<FraudTransitionCheck, { ok: true }>["code"] } {
  const next: FraudEvaluation = {
    ...e, state: "overridden", revision: e.revision + 1,
    overrideActor: input.actor.trim() || null, overrideReason: input.reason.trim() || null, overriddenAt: input.at,
  };
  const check = validateFraudTransition(e, next);
  return check.ok ? { ok: true, evaluation: next } : check;
}

export type OrderHoldState = { holdResolution: string | null; holdHighRiskOrders: boolean };

/**
 * Late declines (§3.3): an order-level `holdReason` is added for a decline only while no person has resolved the order hold
 * (`holdResolution IS NULL`), the shop holds high-risk orders, and the evaluation was not overridden. An overridden evaluation is terminal and
 * never re-gates; a resolved hold is never rewritten into one nobody can resolve. Either way the decline still keeps its fulfilment holds.
 */
export function shouldApplyOrderLevelDeclineHold(order: OrderHoldState, evaluation: Pick<FraudEvaluation, "state" | "decision">): boolean {
  if (order.holdResolution !== null || !order.holdHighRiskOrders) return false;
  if (evaluation.state === "overridden") return false;
  return evaluation.state === "decided" && evaluation.decision === "decline";
}

const SEVERITY: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };
export type RiskAssessmentRow = { id: string; provider: string; riskLevel: RiskLevel; createdAt: string };

/**
 * `deriveRiskLevel` (§3.3 precedence): the maximum severity (HIGH > MEDIUM > LOW) across the latest row of each source (`archway` and each
 * fraud provider), latest by `created_at desc, id desc`. Commerce's own LOW never lowers a provider HIGH, and a provider LOW never lowers an
 * archway HIGH. Null when no source has written. Reject invalid timestamps because the latest assessment cannot be determined.
 */
export function combinedRiskLevel(rows: readonly RiskAssessmentRow[]): RiskLevel | null {
  const latest = new Map<string, RiskAssessmentRow>();
  for (const row of rows) {
    const current = latest.get(row.provider);
    const t = Date.parse(row.createdAt), c = current ? Date.parse(current.createdAt) : NaN;
    if (!Number.isFinite(t)) throw new RangeError("Invalid risk assessment timestamp");
    if (!current || t > c || (t === c && row.id > current.id)) latest.set(row.provider, row);
  }
  let level: RiskLevel | null = null;
  for (const row of latest.values()) if (level === null || SEVERITY[row.riskLevel] > SEVERITY[level]) level = row.riskLevel;
  return level;
}

const normalizeHandle = (handle: string) => handle.trim().toLowerCase();

/** Whether `handle` is a reserved gate handle (`fraud:` or `landed_cost:`), compared after trimming and case-insensitively. */
export const isManagedGateHoldHandle = (handle: string): boolean =>
  MANAGED_GATE_HOLD_PREFIXES.some(prefix => normalizeHandle(handle).startsWith(prefix));

/** Whether a hold is a merchant or app hold: counted toward `HOLD_LIMIT` and eligible for an unnamed release. */
export const isUserFacingHold = (hold: { handle: string }): boolean => !isManagedGateHoldHandle(hold.handle);

export type HandleCheck = { ok: true } | { ok: false; status: 400; field: "handle"; code: "RESERVED" };

/** `holdInput`'s reserved-prefix refusal (§3.7): no app or person can place, or pre-place a look-alike of, a gate handle. */
export function validateExternalHoldHandle(handle: string): HandleCheck {
  return isManagedGateHoldHandle(handle) ? { ok: false, status: 400, field: "handle", code: "RESERVED" } : { ok: true };
}

type LiveHold = { handle: string; releasedAt?: string | Date | null };
const live = <H extends LiveHold>(holds: readonly H[]) => holds.filter(h => h.releasedAt === undefined || h.releasedAt === null);

/** `holdFulfillmentOrder`'s limit check: only live user-facing holds count, so ten merchant holds and the gate holds coexist. */
export const canPlaceUserHold = <H extends LiveHold>(holds: readonly H[]): boolean => live(holds).filter(isUserFacingHold).length < USER_HOLD_LIMIT;

/** The holds an unnamed release ("the one hold there is") may pick from: user-facing live holds only. */
export const unnamedReleaseCandidates = <H extends LiveHold>(holds: readonly H[]): H[] => live(holds).filter(isUserFacingHold);

/** The public release refusal: a request whose matching holds include a gate handle releases nothing (409 GATE_HOLD_MANAGED). */
export function validatePublicRelease<H extends LiveHold>(matching: readonly H[]): { ok: true } | { ok: false; status: 409; code: "GATE_HOLD_MANAGED" } {
  return matching.some(h => isManagedGateHoldHandle(h.handle)) ? { ok: false, status: 409, code: "GATE_HOLD_MANAGED" } : { ok: true };
}

/** Revision order: integers as text compare numerically, ISO timestamps by instant. Null (never decided) is older than anything. */
export function isNewerRevision(current: string | null, incoming: string): boolean {
  if (current === null) return true;
  if (/^\d+$/.test(current) && /^\d+$/.test(incoming)) return BigInt(incoming) > BigInt(current);
  const a = Date.parse(current), b = Date.parse(incoming);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return b > a;
}

const TERMINAL_GUARANTEE = new Set<GuaranteeDisposition>(["won", "lost"]);

export type FraudFactApplication = {
  applied: boolean;
  reason: "stale" | "duplicate" | "applied" | "overridden_terminal";
  evaluation: FraudEvaluation;
  /** Append one `cm__order_risk_assessments` row for the provider (and emit orders/risk_assessment_changed). */
  appendAssessment: RiskLevel | null;
  /** Add `Fraud provider declined: <provider> case <id>` through addReason. */
  orderLevelHold: boolean;
  /** Raise the order's attention flag (segment `fraud`). */
  attention: boolean;
};

/**
 * Applies a verified webhook or poll result under the order lock (§3.3 steps 3–4). An older provider revision is stored and ignored. Terminal
 * guarantee dispositions (`won`, `lost`) never regress. An `overridden` evaluation keeps its state: the result is appended as a risk assessment
 * (risk_level stays truthful) and a decline raises attention, but nothing re-gates and no order-level hold is added.
 */
export function applyFraudFact(e: FraudEvaluation, fact: FraudWebhookFact, order: OrderHoldState, seenEventIds: ReadonlySet<string> = new Set()): FraudFactApplication {
  const none = { appendAssessment: null, orderLevelHold: false, attention: false };
  if (seenEventIds.has(fact.eventId)) return { applied: false, reason: "duplicate", evaluation: e, ...none };
  if (fact.provider !== e.provider || (e.providerCaseId !== null && fact.caseId !== e.providerCaseId)) return { applied: false, reason: "stale", evaluation: e, ...none };
  if (!isNewerRevision(e.providerRevision, fact.providerRevision)) return { applied: false, reason: "stale", evaluation: e, ...none };
  const guarantee = e.guarantee && TERMINAL_GUARANTEE.has(e.guarantee) ? e.guarantee : fact.guarantee ?? e.guarantee;
  const base = { ...e, guarantee, providerRevision: fact.providerRevision, providerCaseId: e.providerCaseId ?? fact.caseId, revision: e.revision + 1 };
  const level = fact.decision ? decisionRiskLevel(fact.decision) : null;
  if (e.state === "overridden") {
    return { applied: true, reason: "overridden_terminal", evaluation: base, appendAssessment: level, orderLevelHold: false, attention: fact.decision === "decline" };
  }
  const next: FraudEvaluation = fact.decision ? { ...base, state: "decided", decision: fact.decision } : base;
  const orderLevelHold = shouldApplyOrderLevelDeclineHold(order, next);
  return {
    applied: true, reason: "applied", evaluation: next, appendAssessment: level, orderLevelHold,
    attention: fact.decision === "decline" && !orderLevelHold,
  };
}

export type PreAuthPolicy = {
  /** `fraud.preAuthTimeoutMs`: default 1,500, clamped to 300–3,000. */
  timeoutMs?: number;
  failMode: "fail_open_queue_post_auth" | "fail_closed";
  /** `fraud.preAuthReview`. */
  reviewAction: "allow_and_hold" | "decline";
  /** The shop's `fraud.holdUntilDecision`, snapshotted into the evaluation this check creates. */
  holdUntilDecision: boolean;
};
export type PreAuthOutcome =
  | { action: "confirm"; result: FraudResult | null; holdUntilDecision: boolean; queuePostAuth: boolean; failure: Failure | null }
  /** A generic payment refusal: no fraud detail reaches the buyer. */
  | { action: "refuse"; reason: "payment_refused"; result: FraudResult | null; failure: Failure | null };

export const PRE_AUTH_DEFAULT_TIMEOUT_MS = 1500;
export const preAuthDeadline = (timeoutMs: number | undefined): number =>
  timeoutMs === undefined || !Number.isFinite(timeoutMs) ? PRE_AUTH_DEFAULT_TIMEOUT_MS : Math.min(3000, Math.max(300, Math.trunc(timeoutMs)));

/**
 * The pre-auth check (§3.3) between createSession and confirm, under a hard deadline enforced here as well as passed to the port. `decline`
 * refuses. `review` refuses under `decline`, and under `allow_and_hold` confirms with `holdUntilDecision = true` whatever the shop setting says.
 * A timeout or error refuses under `fail_closed`, and under `fail_open_queue_post_auth` confirms and queues a post-auth evaluation.
 */
export async function runPreAuthCheck(port: FraudProviderPort, req: FraudPreAuthRequest, policy: PreAuthPolicy): Promise<PreAuthOutcome> {
  const deadline = preAuthDeadline(policy.timeoutMs);
  const failed = (failure: Failure): PreAuthOutcome => policy.failMode === "fail_closed"
    ? { action: "refuse", reason: "payment_refused", result: null, failure }
    : { action: "confirm", result: null, holdUntilDecision: policy.holdUntilDecision, queuePostAuth: true, failure };
  if (!port.evaluatePreAuth) return { action: "confirm", result: null, holdUntilDecision: policy.holdUntilDecision, queuePostAuth: true, failure: null };
  const options: CallOptions = { timeoutMs: deadline, retries: 0 };
  const timer = AbortSignal.timeout(deadline);
  const expired = new Promise<"timeout">(resolve => timer.addEventListener("abort", () => resolve("timeout"), { once: true }));
  let outcome: Awaited<ReturnType<NonNullable<FraudProviderPort["evaluatePreAuth"]>>> | "timeout";
  try {
    outcome = await Promise.race([port.evaluatePreAuth(req, options), expired]);
  } catch {
    return failed({ kind: "retryable", code: "unavailable", outcome: "unknown" });
  }
  if (outcome === "timeout") return failed({ kind: "retryable", code: "timeout", outcome: "unknown" });
  if (!outcome.ok) return failed(outcome.error);
  const result = outcome.value;
  if (result.decision === "decline") return { action: "refuse", reason: "payment_refused", result, failure: null };
  if (result.decision === "review") {
    return policy.reviewAction === "decline"
      ? { action: "refuse", reason: "payment_refused", result, failure: null }
      : { action: "confirm", result, holdUntilDecision: true, queuePostAuth: false, failure: null };
  }
  return { action: "confirm", result, holdUntilDecision: policy.holdUntilDecision, queuePostAuth: false, failure: null };
}
