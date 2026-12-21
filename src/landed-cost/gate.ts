// The landed-cost fulfilment gate (payments Wave 2 ADR §2.7). One pure function decides whether a DDP order may ship: its landed-cost commit
// is confirmed, or an audited, immutable `waive` row exists whose linked refund on the same order succeeded and covered the collected landed
// cost, with the DAP disclosure recorded first. ensureGateHolds, the hold-release refusal, processPaidOrder and the §2.3 invariants read this
// function and nothing else. It never reads the database: callers load the order's operation rows and refunds under the order lock.
import type { ActiveLandedCostProviderId, LandedCostComponents, LandedCostMode } from "./port.ts";
import { sumMinor } from "../money/money.ts";

/** Reserved fulfilment-hold handle prefix (§3.7). Only gate actions place or release `landed_cost:<provider>` handles. */
export const LANDED_COST_HOLD_PREFIX = "landed_cost:";
export const landedCostHoldHandle = (provider: ActiveLandedCostProviderId): string => LANDED_COST_HOLD_PREFIX + provider;

export type LandedCostOperationKind = "quote" | "commit" | "cancel" | "drawback" | "waive";
export type LandedCostOperationState = "prepared" | "sent" | "confirmed" | "refused" | "unknown";

/** One `cm__landed_cost_operations` row as the gate reads it. The five waive audit fields are set exactly on `waive` rows. */
export type LandedCostOperationRow = {
  operation: LandedCostOperationKind;
  state: LandedCostOperationState;
  orderId: string | null;
  remoteId: string | null;
  /** When the row reached `confirmed` (the commit worker's write). Null until then. */
  confirmedAt: string | null;
  createdAt: string;
  waivedBy: string | null;
  waiveReason: string | null;
  waiveRefundId: string | null;
  dapDisclosedAt: string | null;
  /** The notification record that sent the DAP disclosure: the source of truth behind `dapDisclosedAt`. */
  dapDisclosureNotificationId: string | null;
};
export type WaiveRecord = LandedCostOperationRow & { operation: "waive" };

export type GateRefund = LandedCostComponents & { id: string; orderId: string; status: "pending" | "succeeded" | "failed" };

export type LandedCostGateState = {
  orderId: string;
  landedCostMode: LandedCostMode | null;
  /** The landed cost the order collected from the buyer. */
  collected: LandedCostComponents;
  operations: readonly LandedCostOperationRow[];
  refunds: readonly GateRefund[];
  /** `created_at` of each non-cancelled fulfilment of the order. */
  fulfillmentCreatedAts: readonly string[];
};

export type LandedCostGateReason =
  | "not_ddp" | "commit_confirmed" | "waived"
  | "awaiting_commit" | "commit_refused" | "commit_confirmation_unrecorded"
  | "waive_audit_invalid" | "waive_wrong_order" | "waive_refund_missing" | "waive_refund_not_succeeded" | "waive_refund_incomplete"
  | "waive_disclosure_after_waive";
export type LandedCostGateViolation = "fulfilled_before_gate_satisfied";
export type LandedCostGate = {
  status: "none" | "active" | "satisfied";
  reason: LandedCostGateReason;
  /** The instant the gate became satisfied (the commit's `confirmedAt`, or the waive's `createdAt`). */
  satisfiedAt: string | null;
  /** The live handle `ensureGateHolds` must keep on every open fulfilment order, or null when the gate is not active. */
  holdHandle: string | null;
  violations: LandedCostGateViolation[];
};

export const WAIVE_AUDIT_FIELDS = ["waivedBy", "waiveReason", "waiveRefundId", "dapDisclosedAt", "dapDisclosureNotificationId"] as const;
export type WaiveAuditField = (typeof WAIVE_AUDIT_FIELDS)[number];

export type AuditCheck<F extends string> =
  | { ok: true }
  | { ok: false; code: "audit_incomplete" | "audit_on_non_terminal_row" | "not_local" | "bad_timestamp"; field: F | "state" | "orderId" | "remoteId" };

const present = (value: string | null): value is string => value !== null && value.trim() !== "";
const instant = (value: string | null) => (value === null ? NaN : Date.parse(value));

/**
 * The `cm_landed_cost_op_waive_audit` and `cm_landed_cost_op_waive_local` CHECKs as a pure function. All-or-nothing: `num_nonnulls` of the
 * five audit fields (blank counts as null) is 5 on a `waive` row and 0 on every other row. A waive is local and terminal: born `confirmed`,
 * about one order, with no remote id. The disclosure timestamp must parse.
 */
export function validateWaiveAudit(row: LandedCostOperationRow): AuditCheck<WaiveAuditField> {
  const set = WAIVE_AUDIT_FIELDS.filter(field => present(row[field]));
  if (row.operation !== "waive") {
    return set.length === 0 ? { ok: true } : { ok: false, code: "audit_on_non_terminal_row", field: set[0] };
  }
  const missing = WAIVE_AUDIT_FIELDS.find(field => !present(row[field]));
  if (missing) return { ok: false, code: "audit_incomplete", field: missing };
  if (row.state !== "confirmed") return { ok: false, code: "not_local", field: "state" };
  if (!present(row.orderId)) return { ok: false, code: "not_local", field: "orderId" };
  if (row.remoteId !== null) return { ok: false, code: "not_local", field: "remoteId" };
  if (!Number.isFinite(instant(row.dapDisclosedAt))) return { ok: false, code: "bad_timestamp", field: "dapDisclosedAt" };
  return { ok: true };
}

export type TransitionCheck = { ok: true } | { ok: false; code: "waive_immutable" | "waive_insert_only" | "operation_changed" };

/**
 * The append-only waive trigger as a pure function, for an UPDATE of an operation row (`before` → `after`). A `waive` row never changes, and no
 * row becomes a `waive` through an update: a waive is only ever inserted, already complete. No row changes its operation kind.
 */
export function validateLandedCostOperationUpdate(before: LandedCostOperationRow, after: LandedCostOperationRow): TransitionCheck {
  if (before.operation === "waive") return { ok: false, code: "waive_immutable" };
  if (after.operation === "waive") return { ok: false, code: "waive_insert_only" };
  if (before.operation !== after.operation) return { ok: false, code: "operation_changed" };
  return { ok: true };
}

function refundedLandedCost(refunds: readonly GateRefund[], orderId: string): LandedCostComponents {
  const succeeded = refunds.filter(r => r.orderId === orderId && r.status === "succeeded");
  return {
    dutyMinor: sumMinor(succeeded.map(r => r.dutyMinor)),
    importTaxMinor: sumMinor(succeeded.map(r => r.importTaxMinor)),
    customsFeeMinor: sumMinor(succeeded.map(r => r.customsFeeMinor)),
  };
}

type WaiveVerdict = { ok: true; at: string } | { ok: false; reason: LandedCostGateReason };

function judgeWaive(state: LandedCostGateState, waive: LandedCostOperationRow): WaiveVerdict {
  const createdAt = instant(waive.createdAt);
  if (!Number.isFinite(createdAt) || !validateWaiveAudit(waive).ok) return { ok: false, reason: "waive_audit_invalid" };
  if (waive.orderId !== state.orderId) return { ok: false, reason: "waive_wrong_order" };
  const refund = state.refunds.find(r => r.id === waive.waiveRefundId);
  if (!refund || refund.orderId !== state.orderId) return { ok: false, reason: "waive_refund_missing" };
  if (refund.status !== "succeeded") return { ok: false, reason: "waive_refund_not_succeeded" };
  // landed_cost_waive_refunded: the order's succeeded refunds cover every collected component in full.
  const refunded = refundedLandedCost(state.refunds, state.orderId);
  if (refunded.dutyMinor < state.collected.dutyMinor || refunded.importTaxMinor < state.collected.importTaxMinor ||
      refunded.customsFeeMinor < state.collected.customsFeeMinor) return { ok: false, reason: "waive_refund_incomplete" };
  // The buyer was told duties are collected on delivery before the gate lifted, not after.
  if (instant(waive.dapDisclosedAt) > createdAt) return { ok: false, reason: "waive_disclosure_after_waive" };
  return { ok: true, at: waive.createdAt };
}

/** Every fulfilment created before `satisfiedAt` (or any fulfilment at all while the gate is active) escaped the gate. */
function timingViolations(fulfillments: readonly string[], satisfiedAt: string | null): LandedCostGateViolation[] {
  if (!fulfillments.length) return [];
  if (satisfiedAt === null) return ["fulfilled_before_gate_satisfied"];
  const satisfied = instant(satisfiedAt);
  return fulfillments.some(at => !(instant(at) >= satisfied)) ? ["fulfilled_before_gate_satisfied"] : [];
}

/**
 * The single landed-cost gate (§2.7). `none` for domestic and DAP orders. `satisfied` when a `commit` for the order is `confirmed` with its
 * `confirmedAt` recorded, or when the order's one `waive` row passes every audit check (complete audit, linked refund on this order
 * `succeeded`, collected landed cost refunded in full, disclosure no later than the waive). Otherwise `active`, holding `landed_cost:<provider>`.
 * `violations` reports a fulfilment created before the gate was satisfied, so a later waive or late confirmation cannot launder an escape.
 */
export function evaluateLandedCostGate(state: LandedCostGateState, provider: ActiveLandedCostProviderId = "zonos"): LandedCostGate {
  if (state.landedCostMode !== "ddp") return { status: "none", reason: "not_ddp", satisfiedAt: null, holdHandle: null, violations: [] };
  const commits = state.operations.filter(op => op.operation === "commit" && op.orderId === state.orderId);
  const confirmed = commits
    .filter(op => op.state === "confirmed" && Number.isFinite(instant(op.confirmedAt)))
    .sort((a, b) => instant(a.confirmedAt) - instant(b.confirmedAt))[0];
  // Every waive row the caller loaded for this order is judged, so a row naming another order is reported, never ignored.
  const waives = state.operations.filter(op => op.operation === "waive");
  const waive = waives.length === 1 ? judgeWaive(state, waives[0]) : waives.length ? { ok: false as const, reason: "waive_audit_invalid" as const } : null;

  const candidates: { at: string; reason: "commit_confirmed" | "waived" }[] = [];
  if (confirmed?.confirmedAt) candidates.push({ at: confirmed.confirmedAt, reason: "commit_confirmed" });
  if (waive?.ok) candidates.push({ at: waive.at, reason: "waived" });
  candidates.sort((a, b) => instant(a.at) - instant(b.at));
  const first = candidates[0];
  if (first) {
    return { status: "satisfied", reason: first.reason, satisfiedAt: first.at, holdHandle: null,
      violations: timingViolations(state.fulfillmentCreatedAts, first.at) };
  }

  let reason: LandedCostGateReason = "awaiting_commit";
  if (waive && !waive.ok) reason = waive.reason;
  else if (commits.some(op => op.state === "confirmed")) reason = "commit_confirmation_unrecorded";
  else if (commits.length && commits.every(op => op.state === "refused")) reason = "commit_refused";
  return { status: "active", reason, satisfiedAt: null, holdHandle: landedCostHoldHandle(provider),
    violations: timingViolations(state.fulfillmentCreatedAts, null) };
}
