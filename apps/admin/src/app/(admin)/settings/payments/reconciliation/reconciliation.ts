import type { BadgeTone } from "../../../../../components/ui.tsx";
import { formatMoney } from "../../../../../lib/format.ts";
import { interpretResponse, unknownOutcomeMessage, type SettingsWriteResult, type UserError } from "../../../../../lib/settings-write.ts";

export type ReconciliationProvider = "paypal" | "braintree" | "stripe" | "adyen" | "nmi" | "authorizenet";
export type ReconciliationKind =
  | "confirm"
  | "capture"
  | "authorize"
  | "void"
  | "refund"
  | "refund_poll"
  | "external_refund"
  | "createSession";
export type ReconciliationState =
  | "reconciling"
  | "needs_manual_resolution"
  | "unknown"
  | "unsettled_confirmed"
  | "settled";
export type ReconciliationResolution = "confirm" | "refund_or_void" | "bind_candidate" | "mark_failed";

export type ResolveReconciliationState =
  | "confirmed"
  | "refused"
  | "reconciling"
  | "needs_manual_resolution";

export type ReconciliationResolutionStatus =
  | "resolved"
  | "ownership_bound_pending"
  | "provider_pending"
  | "provider_failed"
  | "local_settlement_pending"
  | "checkout_release_pending";

export type SettlementStage =
  | "unresolved_provider"
  | "provider_confirmed_awaiting_order"
  | "locally_settled";

export type ReconciliationCandidate = {
  id: string;
  status: string;
  amountMinor: string;
  currency: string;
  createdAt: string | null;
  correlationTag?: string | null | undefined;
};

export type ReconciliationItem = {
  operationId: string;
  provider: ReconciliationProvider;
  kind: ReconciliationKind | (string & {});
  state: ReconciliationState;
  reason: string;
  orderId: string | null;
  orderNumber: number | null;
  checkoutId: string | null;
  providerOperationId: string | null;
  amountMinor: string | null;
  currency: string | null;
  candidates: ReconciliationCandidate[];
  createdAt: string;
  updatedAt: string;
  allowedResolutions?: readonly ReconciliationResolution[];
  lastErrorCode?: string | null;
  settlementStatus?: SettlementStage | "awaiting_local_order" | "settled" | (string & {}) | null;
  providerConfirmed?: boolean | null;
  locallySettled?: boolean | null;
  resolutionStatus?: ReconciliationResolutionStatus | null;
  providerStatus?: string | null;
  nextDueAt?: string | null;
};

export type ReconciliationCounts = {
  total: number;
  reconciling: number;
  needsManualResolution: number;
  unknown: number;
  unsettledConfirmed?: number;
};

export type ReconciliationWorkerHealth = {
  oldestUnresolvedAt?: string | null;
  backlogCount?: number;
  lastSuccessAt?: string | null;
  status?: "healthy" | "degraded" | "stalled" | (string & {});
};

export type ReconciliationQueueResponse = {
  items: ReconciliationItem[];
  counts: ReconciliationCounts;
  workerHealth?: ReconciliationWorkerHealth | null;
  nextCursor?: string | null;
};

export type ResolveReconciliationRequest = {
  resolution: ReconciliationResolution;
  providerReferenceId?: string;
  reason: string;
};

export type ResolveReconciliationResponse = {
  ok: true;
  operationId: string;
  operation?: string;
  provider?: ReconciliationProvider;
  resolution: ReconciliationResolution | (string & {});
  state: ResolveReconciliationState;
  resolutionStatus: ReconciliationResolutionStatus;
  resolved: boolean;
  providerStatus: string | null;
  nextDueAt: string | null;
  providerReferenceId?: string | null;
  resolvedBy?: string;
  resolvedAt?: string;
  checkoutReleased?: boolean;
};

export type ReconciliationFilters = {
  provider: "all" | ReconciliationProvider;
  state: "all" | ReconciliationState;
  kind: "all" | ReconciliationKind;
  query: string;
};

const KNOWN_RECONCILIATION_PROVIDERS: ReadonlySet<string> = new Set([
  "stripe",
  "braintree",
  "adyen",
  "nmi",
  "authorizenet",
  "paypal",
]);

const BIND_CANDIDATE_PROVIDERS: ReadonlySet<string> = new Set([
  "paypal",
  "braintree",
]);

const VALID_RESOLUTIONS = new Set<ReconciliationResolution>([
  "confirm",
  "bind_candidate",
  "refund_or_void",
  "mark_failed",
]);

const RESOLVED_STATE_BY_RESOLUTION: Readonly<Record<ReconciliationResolution, "confirmed" | "refused">> = {
  confirm: "confirmed",
  bind_candidate: "confirmed",
  refund_or_void: "refused",
  mark_failed: "refused",
};

const VALID_RESOLVE_STATES = new Set<ResolveReconciliationState>([
  "confirmed",
  "refused",
  "reconciling",
  "needs_manual_resolution",
]);

const TERMINAL_RESOLVE_STATES = new Set<ResolveReconciliationState>([
  "confirmed",
  "refused",
]);

function withoutStatuses(base: ReadonlySet<string>, forbidden: readonly string[]): ReadonlySet<string> {
  const forbiddenSet = new Set(forbidden);
  return new Set([...base].filter((status) => !forbiddenSet.has(status)));
}

/** Canonical positive allowlists matching Server/CLI/MCP for resolved reconciliation outcomes. */
export const RESOLVED_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "voided",
  "succeeded",
  "completed",
  "settled",
  "captured",
  "refunded",
]);

export const RESOLVED_BIND_CANDIDATE_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);

export const RESOLVED_REFUND_OR_VOID_STATUSES: ReadonlySet<string> = new Set([
  "refunded",
  "voided",
  "succeeded",
  "completed",
  "settled",
]);

export const RESOLVED_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "denied",
  "voided",
  "expired",
  "canceled",
  "cancelled",
  "refused",
  "rejected",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
  "payment_failed",
  "not_found",
  "absent",
  "authorized",
  "paid",
]);

const CAPTURE_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "settled",
  "captured",
  "completed",
  "succeeded",
]);

const CAPTURE_MARK_FAILED_STATUSES: ReadonlySet<string> = withoutStatuses(
  RESOLVED_MARK_FAILED_STATUSES,
  ["paid", "settled", "captured", "completed", "succeeded"],
);

const VOID_CONFIRM_STATUSES: ReadonlySet<string> = new Set(["voided"]);

const VOID_MARK_FAILED_STATUSES: ReadonlySet<string> = withoutStatuses(
  RESOLVED_MARK_FAILED_STATUSES,
  ["voided", "canceled", "cancelled"],
);

const REFUND_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);

const REFUND_MARK_FAILED_STATUSES: ReadonlySet<string> = withoutStatuses(
  RESOLVED_MARK_FAILED_STATUSES,
  ["paid", "authorized", "succeeded", "completed", "refunded", "settled"],
);

const PAYMENT_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "settled",
  "captured",
  "completed",
  "succeeded",
  "authorized",
]);

const PAYMENT_MARK_FAILED_STATUSES: ReadonlySet<string> = withoutStatuses(
  RESOLVED_MARK_FAILED_STATUSES,
  ["paid", "authorized", "succeeded", "completed", "settled", "captured", "refunded"],
);

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION: Readonly<
  Record<ReconciliationResolution, ReadonlySet<string>>
> = Object.freeze({
  confirm: RESOLVED_CONFIRM_STATUSES,
  bind_candidate: RESOLVED_BIND_CANDIDATE_STATUSES,
  refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
  mark_failed: RESOLVED_MARK_FAILED_STATUSES,
});

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION: Readonly<
  Record<string, Readonly<Partial<Record<ReconciliationResolution, ReadonlySet<string>>>>>
> = Object.freeze({
  capture: Object.freeze({
    confirm: CAPTURE_CONFIRM_STATUSES,
    mark_failed: CAPTURE_MARK_FAILED_STATUSES,
  }),
  order_capture: Object.freeze({
    confirm: CAPTURE_CONFIRM_STATUSES,
    mark_failed: CAPTURE_MARK_FAILED_STATUSES,
  }),
  void: Object.freeze({
    confirm: VOID_CONFIRM_STATUSES,
    mark_failed: VOID_MARK_FAILED_STATUSES,
  }),
  order_void: Object.freeze({
    confirm: VOID_CONFIRM_STATUSES,
    mark_failed: VOID_MARK_FAILED_STATUSES,
  }),
  refund: Object.freeze({
    confirm: REFUND_CONFIRM_STATUSES,
    bind_candidate: RESOLVED_BIND_CANDIDATE_STATUSES,
    mark_failed: REFUND_MARK_FAILED_STATUSES,
  }),
  refund_poll: Object.freeze({
    mark_failed: REFUND_MARK_FAILED_STATUSES,
  }),
  credit: Object.freeze({
    mark_failed: REFUND_MARK_FAILED_STATUSES,
  }),
  external_refund: Object.freeze({
    confirm: REFUND_CONFIRM_STATUSES,
    mark_failed: REFUND_MARK_FAILED_STATUSES,
  }),
  confirm: Object.freeze({
    confirm: PAYMENT_CONFIRM_STATUSES,
    refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
    mark_failed: PAYMENT_MARK_FAILED_STATUSES,
  }),
  payment: Object.freeze({
    confirm: PAYMENT_CONFIRM_STATUSES,
    mark_failed: PAYMENT_MARK_FAILED_STATUSES,
  }),
  authorize: Object.freeze({
    confirm: PAYMENT_CONFIRM_STATUSES,
    mark_failed: PAYMENT_MARK_FAILED_STATUSES,
  }),
  chargeMit: Object.freeze({
    confirm: CAPTURE_CONFIRM_STATUSES,
    mark_failed: PAYMENT_MARK_FAILED_STATUSES,
  }),
});

const VALID_RESOLUTION_STATUSES = new Set<ReconciliationResolutionStatus>([
  "resolved",
  "ownership_bound_pending",
  "provider_pending",
  "provider_failed",
  "local_settlement_pending",
  "checkout_release_pending",
]);

export const PROVIDER_LABELS: Record<ReconciliationProvider, string> = {
  paypal: "PayPal",
  braintree: "Braintree",
  stripe: "Stripe",
  adyen: "Adyen",
  nmi: "NMI",
  authorizenet: "Authorize.Net",
};

export const KIND_LABELS: Record<ReconciliationKind, string> = {
  confirm: "Payment confirmation",
  capture: "Capture",
  authorize: "Authorization",
  void: "Void",
  refund: "Refund",
  refund_poll: "Refund poll",
  external_refund: "External refund",
  createSession: "Session creation",
};

export function providerLabel(provider: string): string {
  return (PROVIDER_LABELS as Record<string, string | undefined>)[provider] ?? provider;
}

export function kindLabel(kind: string): string {
  return (KIND_LABELS as Record<string, string | undefined>)[kind] ?? kind;
}

export function formatReconciliationAmount(amountMinor: string | null, currency: string | null): string {
  if (amountMinor === null || amountMinor === "") return "—";
  if (!currency || currency.trim().length !== 3) return `${amountMinor} minor units`;
  return formatMoney(amountMinor, currency);
}

export const STATE_META: Record<ReconciliationState, { label: string; tone: BadgeTone }> = {
  needs_manual_resolution: { label: "Needs manual resolution", tone: "danger" },
  unknown: { label: "Outcome unknown", tone: "warning" },
  reconciling: { label: "Reconciling", tone: "info" },
  unsettled_confirmed: { label: "Provider confirmed · awaiting order", tone: "warning" },
  settled: { label: "Locally settled", tone: "success" },
};

export const RESOLUTION_STATUS_META: Record<
  ReconciliationResolutionStatus,
  { label: string; tone: BadgeTone; message: string }
> = {
  resolved: {
    label: "Resolved",
    tone: "success",
    message: "The operation is fully resolved and settled.",
  },
  ownership_bound_pending: {
    label: "Ownership bound · settlement pending",
    tone: "warning",
    message: "Provider ownership was bound, but settlement has not completed yet. This operation remains in the queue until settled.",
  },
  provider_pending: {
    label: "Provider settlement pending",
    tone: "warning",
    message: "The provider accepted the action, but settlement is still pending. This operation remains in the queue until confirmed.",
  },
  provider_failed: {
    label: "Provider reported failure",
    tone: "danger",
    message: "The provider reported that the operation failed. This operation remains in the queue for manual review.",
  },
  local_settlement_pending: {
    label: "Provider confirmed · local settlement pending",
    tone: "warning",
    message: "The provider confirmed funds, but local settlement is still pending. This operation remains in the queue until local settlement completes.",
  },
  checkout_release_pending: {
    label: "Checkout release pending",
    tone: "warning",
    message: "The provider reversal succeeded, but checkout release is still pending. This operation remains in the queue until release completes.",
  },
};

export const SETTLEMENT_STAGE_META: Record<
  SettlementStage,
  { label: string; shortLabel: string; tone: BadgeTone; description: string }
> = {
  unresolved_provider: {
    label: "Unresolved at provider",
    shortLabel: "Unresolved provider operation",
    tone: "warning",
    description: "Provider outcome is not yet confirmed.",
  },
  provider_confirmed_awaiting_order: {
    label: "Provider confirmed · awaiting order",
    shortLabel: "Awaiting local order settlement",
    tone: "warning",
    description: "The provider confirmed funds, but no local order has settled yet.",
  },
  locally_settled: {
    label: "Locally settled order",
    shortLabel: "Locally settled order",
    tone: "success",
    description: "The local order is committed and settled.",
  },
};

/**
 * Classifies a queue item into one of three merchant-facing settlement stages:
 * `locally_settled` (the operation or order settled locally),
 * `provider_confirmed_awaiting_order` (the provider confirmed funds, awaiting local order settlement),
 * or `unresolved_provider` (the provider outcome is still unknown, reconciling, or needs manual resolution).
 */
export function settlementStageOf(item: ReconciliationItem): SettlementStage {
  if (
    item.state === "settled" ||
    item.settlementStatus === "locally_settled" ||
    item.settlementStatus === "settled" ||
    item.locallySettled === true
  ) {
    return "locally_settled";
  }

  if (
    item.resolutionStatus === "local_settlement_pending" ||
    item.state === "unsettled_confirmed" ||
    item.reason === "confirmed_checkout_unsettled" ||
    item.settlementStatus === "provider_confirmed_awaiting_order" ||
    item.settlementStatus === "awaiting_local_order" ||
    (item.providerConfirmed === true && !item.orderId) ||
    (item.orderId === null &&
      item.providerOperationId !== null &&
      (item.kind === "confirm" || item.kind === "capture") &&
      /after_capture|confirmed|unsettled/i.test(item.reason))
  ) {
    return "provider_confirmed_awaiting_order";
  }

  return "unresolved_provider";
}

export function isUnsettledConfirmedItem(item: ReconciliationItem): boolean {
  return (
    item.reason === "confirmed_checkout_unsettled" ||
    item.resolutionStatus === "local_settlement_pending" ||
    settlementStageOf(item) === "provider_confirmed_awaiting_order"
  );
}

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isCanonicalNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

const RECON_FAILURE_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "refused",
  "declined",
  "rejected",
  "denied",
  "cancelled",
  "canceled",
  "expired",
  "provider_failed",
  "payment_failed",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
]);

const RECON_CONTRADICTORY_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "pending",
  "processing",
  "unknown",
  "uncertain",
  "requires_action",
  "requires_confirmation",
  "requires_capture",
  "requires_payment_method",
  "requires_review",
  "pending_approval",
  "needs_approval",
  "approved",
  "reconciling",
  "needs_manual_resolution",
  "queued",
  "in_progress",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "settlement_pending",
  "pending_settlement",
  "pending_provider",
  "ownership_bound_pending",
  "provider_pending",
  "local_settlement_pending",
  "checkout_release_pending",
  "action",
  "authorizing",
  "open",
  "due",
  "unpaid",
  "overdue",
]);

const RECON_POSITIVE_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "resolved",
  "confirmed",
  "applied",
  "succeeded",
  "paid",
  "completed",
  "settled",
  "captured",
]);

const RECON_APPROVAL_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "pending_approval",
  "needs_approval",
  "required",
]);

function isNonEmptyEnvelopeErrorValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function hasEnvelopeErrorList(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isNonEmptyEnvelopeErrorValue(value);
}

function inspectReconciliationEnvelope(rec: Record<string, unknown>): "none" | "envelope_error" | "contradiction" {
  const visited = new WeakSet<object>();
  let sawEnvelopeError = false;
  let sawContradiction = false;
  const rootResolved = rec.resolved === true;
  const rootUnresolved = rec.resolved === false;

  const walk = (value: unknown, depth: number): void => {
    if (sawEnvelopeError || depth > 5 || value === null || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
        if (sawEnvelopeError) return;
      }
      return;
    }
    const obj = value as Record<string, unknown>;
    if (
      obj.ok === false
      || obj.success === false
      || obj.applied === false
      || obj.failed === true
      || obj.refused === true
      || obj.declined === true
      || obj.rejected === true
      || isNonEmptyEnvelopeErrorValue(obj.error)
      || hasEnvelopeErrorList(obj.errors)
      || hasEnvelopeErrorList(obj.userErrors)
      || isNonEmptyEnvelopeErrorValue(obj.errorMessage)
      || isNonEmptyEnvelopeErrorValue(obj.failureReason)
    ) {
      sawEnvelopeError = true;
      return;
    }
    if (
      obj.unknown === true
      || obj.uncertain === true
      || obj.requiresApproval === true
      || obj.approvalRequired === true
      || (typeof obj.approvalId === "string" && obj.approvalId.trim().length > 0)
      || ((rootResolved || obj.resolved === true) && obj.pending === true)
      || (rootResolved && obj.resolved === false)
      || (rootUnresolved && obj.resolved === true)
    ) {
      sawContradiction = true;
    }
    if (obj.approval !== null && typeof obj.approval === "object" && !Array.isArray(obj.approval)) {
      const appr = obj.approval as Record<string, unknown>;
      const apprStatus = typeof appr.status === "string" ? appr.status.trim().toLowerCase() : null;
      if (
        (typeof appr.id === "string" && appr.id.trim().length > 0)
        || (typeof appr.approvalId === "string" && appr.approvalId.trim().length > 0)
        || appr.required === true
        || appr.approvalRequired === true
        || appr.requiresApproval === true
        || (apprStatus !== null && RECON_APPROVAL_PENDING_STATUSES.has(apprStatus))
      ) {
        sawContradiction = true;
      }
    }
    for (const key of ["status", "outcome"] as const) {
      if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
      const raw = obj[key];
      if (typeof raw === "string") {
        const norm = raw.trim().toLowerCase();
        if (RECON_FAILURE_STATUS_OR_OUTCOME.has(norm)) {
          sawEnvelopeError = true;
          return;
        }
        if (
          RECON_CONTRADICTORY_STATUS_OR_OUTCOME.has(norm)
          || (rootUnresolved && RECON_POSITIVE_STATUS_OR_OUTCOME.has(norm))
        ) {
          sawContradiction = true;
        }
      } else if (key === "status" && typeof raw === "number") {
        if (raw >= 400 && raw < 500 && raw !== 408) {
          sawEnvelopeError = true;
          return;
        }
        if (raw >= 500 || raw === 408 || raw === 202 || raw < 200 || raw >= 300) {
          sawContradiction = true;
        }
      }
    }
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object") {
        walk(child, depth + 1);
        if (sawEnvelopeError) return;
      }
    }
  };

  walk(rec, 0);
  if (sawEnvelopeError) return "envelope_error";
  if (sawContradiction) return "contradiction";
  return "none";
}

function hasReconciliationEnvelopeError(rec: Record<string, unknown>): boolean {
  return inspectReconciliationEnvelope(rec) === "envelope_error";
}

function extractNestedEnvelopeError(
  value: unknown,
  depth = 0,
  visited = new WeakSet<object>(),
): { message: string | null; userErrors: UserError[] } {
  if (depth > 5 || value === null || typeof value !== "object") {
    return { message: null, userErrors: [] };
  }
  if (visited.has(value)) return { message: null, userErrors: [] };
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractNestedEnvelopeError(item, depth + 1, visited);
      if (found.message || found.userErrors.length > 0) return found;
    }
    return { message: null, userErrors: [] };
  }
  const obj = value as Record<string, unknown>;
  const userErrors = Array.isArray(obj.userErrors) ? (obj.userErrors as UserError[]) : [];
  if (userErrors.length > 0) {
    const firstMsg = typeof userErrors[0]?.message === "string" && userErrors[0].message.trim()
      ? userErrors[0].message.trim()
      : null;
    return { message: firstMsg, userErrors };
  }
  for (const key of ["error", "errorMessage", "failureReason"] as const) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return { message: candidate.trim(), userErrors: [] };
    }
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      typeof (candidate as Record<string, unknown>).message === "string" &&
      String((candidate as Record<string, unknown>).message).trim()
    ) {
      return { message: String((candidate as Record<string, unknown>).message).trim(), userErrors: [] };
    }
  }
  if (Array.isArray(obj.errors) && obj.errors.length > 0) {
    const first = obj.errors[0];
    if (typeof first === "string" && first.trim()) return { message: first.trim(), userErrors: [] };
    if (
      first &&
      typeof first === "object" &&
      typeof (first as Record<string, unknown>).message === "string" &&
      String((first as Record<string, unknown>).message).trim()
    ) {
      return { message: String((first as Record<string, unknown>).message).trim(), userErrors: [] };
    }
  }
  for (const child of Object.values(obj)) {
    if (child !== null && typeof child === "object") {
      const found = extractNestedEnvelopeError(child, depth + 1, visited);
      if (found.message || found.userErrors.length > 0) return found;
    }
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return { message: obj.message.trim(), userErrors: [] };
  }
  return { message: null, userErrors: [] };
}

/**
 * Returns a contradiction description when a reconciliation resolution response combines mutually
 * incompatible fields (for example `resolved: true` with a non-terminal state, pending providerStatus,
 * scheduled `nextDueAt`, or `checkoutReleased: false`), or null when coherent.
 */
export function reconciliationResponseContradiction(
  res: ResolveReconciliationResponse,
  expectedOperation?: string | null,
  expectedResolution?: string | null,
  expectedOperationId?: string | null,
): string | null {
  if (!res || typeof res !== "object" || Array.isArray(res)) {
    return "response must be an object";
  }
  const rec = res as unknown as Record<string, unknown>;
  const envelope = inspectReconciliationEnvelope(rec);
  if (envelope === "envelope_error") {
    return "response contains error, errors, or userErrors";
  }
  if (envelope === "contradiction") {
    return "response contains contradictory execution flag, approval metadata, or status/outcome";
  }
  if (res.ok !== true) {
    return "ok must be true";
  }
  if (!isCanonicalNonEmptyString(res.operationId)) {
    return "operationId must be a non-empty canonical string";
  }
  const opId = res.operationId;
  const targetOpId = typeof expectedOperationId === "string" && expectedOperationId.trim() ? expectedOperationId.trim() : null;
  if (targetOpId && opId !== targetOpId) {
    return `response operationId=${opId} does not match expected operationId=${targetOpId}`;
  }
  if (typeof res.resolution !== "string" || !VALID_RESOLUTIONS.has(res.resolution as ReconciliationResolution)) {
    return `unknown resolution=${res.resolution}`;
  }
  const resolution = res.resolution as ReconciliationResolution;
  const targetResolution = typeof expectedResolution === "string" && expectedResolution.trim() ? expectedResolution.trim() : null;
  if (targetResolution && resolution !== targetResolution) {
    return `response resolution=${resolution} does not match expected resolution=${targetResolution}`;
  }

  if (typeof res.state !== "string" || !VALID_RESOLVE_STATES.has(res.state)) {
    return `unknown state=${res.state}`;
  }
  if (typeof res.resolutionStatus !== "string" || !VALID_RESOLUTION_STATUSES.has(res.resolutionStatus)) {
    return `unknown resolutionStatus=${res.resolutionStatus}`;
  }
  if (typeof res.resolved !== "boolean") {
    return `resolved must be boolean, got ${String(res.resolved)}`;
  }
  if (!("providerStatus" in rec) || (res.providerStatus !== null && !isCanonicalNonEmptyString(res.providerStatus))) {
    return `invalid providerStatus=${String(res.providerStatus)}`;
  }
  if (!("nextDueAt" in rec) || (res.nextDueAt !== null && !isValidIsoTimestamp(res.nextDueAt))) {
    return `invalid nextDueAt=${String(res.nextDueAt)}`;
  }
  if ("checkoutReleased" in rec && res.checkoutReleased !== undefined && typeof res.checkoutReleased !== "boolean") {
    return `invalid checkoutReleased=${String(res.checkoutReleased)}`;
  }

  const hasProvider = "provider" in rec && rec.provider !== undefined;
  const exactProvider = typeof rec.provider === "string" ? rec.provider : "";
  if (hasProvider && !KNOWN_RECONCILIATION_PROVIDERS.has(exactProvider)) {
    return `unknown provider=${String(res.provider)}`;
  }
  if (
    resolution === "bind_candidate" &&
    (!hasProvider || !BIND_CANDIDATE_PROVIDERS.has(exactProvider))
  ) {
    return `bind_candidate is only allowed for paypal/braintree, got provider=${res.provider ?? "missing"}`;
  }

  const hasOperation = "operation" in rec && rec.operation !== undefined;
  if (hasOperation && (typeof rec.operation !== "string" || !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, rec.operation))) {
    return `unknown operation=${String(res.operation)}`;
  }
  const responseOp = typeof rec.operation === "string" ? rec.operation : null;
  const targetOp = typeof expectedOperation === "string" && expectedOperation.trim() ? expectedOperation.trim() : null;
  if (responseOp && targetOp && responseOp !== targetOp) {
    return `response operation=${responseOp} does not match expected operation=${targetOp}`;
  }
  const operation = responseOp ?? targetOp;
  if (operation !== null) {
    if (!Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, operation)) {
      return `unknown operation=${operation}`;
    }
    if (!RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation]?.[resolution]) {
      return `resolution=${resolution} is not allowed for operation=${operation}`;
    }
    if (
      hasProvider &&
      !allowedResolutionsFor({
        provider: exactProvider as ReconciliationProvider,
        kind: operation,
        lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
      }).includes(resolution)
    ) {
      return `resolution=${resolution} is not allowed for provider=${exactProvider} operation=${operation}`;
    }
  }

  const normalizedProviderStatus = res.providerStatus === null ? null : res.providerStatus.toLowerCase();

  if (res.resolved) {
    if (res.resolutionStatus !== "resolved") {
      return `resolved=true contradicts resolutionStatus=${res.resolutionStatus}`;
    }
    if (!TERMINAL_RESOLVE_STATES.has(res.state)) {
      return `resolved=true contradicts non-terminal state=${res.state}`;
    }
    const expectedState = RESOLVED_STATE_BY_RESOLUTION[resolution];
    if (res.state !== expectedState) {
      return `resolved=true contradicts resolution=${resolution} with state=${res.state} (expected ${expectedState})`;
    }
    if (res.nextDueAt !== null) {
      return `resolved=true contradicts scheduled nextDueAt=${res.nextDueAt}`;
    }
    if (res.checkoutReleased === false) {
      return "resolved=true contradicts checkoutReleased=false";
    }
    if (normalizedProviderStatus === null) {
      return "resolved=true requires non-empty providerStatus";
    }
    const baseAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION[resolution];
    if (!baseAllowlist.has(normalizedProviderStatus)) {
      return `resolved=true with resolution=${resolution} forbids providerStatus=${res.providerStatus}`;
    }
    if (operation !== null) {
      const opAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation]?.[resolution];
      if (!opAllowlist || !opAllowlist.has(normalizedProviderStatus)) {
        return `resolved=true with resolution=${resolution} and operation=${operation} forbids providerStatus=${res.providerStatus}`;
      }
    }
    return null;
  }

  if (res.resolutionStatus === "resolved") {
    return "resolved=false contradicts resolutionStatus=resolved";
  }
  if (TERMINAL_RESOLVE_STATES.has(res.state)) {
    return `resolved=false contradicts terminal state=${res.state}`;
  }
  switch (res.resolutionStatus) {
    case "ownership_bound_pending":
    case "provider_pending":
      if (res.state !== "reconciling") {
        return `resolutionStatus=${res.resolutionStatus} requires state=reconciling, got ${res.state}`;
      }
      if (res.nextDueAt === null) {
        return `resolutionStatus=${res.resolutionStatus} requires non-null nextDueAt`;
      }
      break;
    case "checkout_release_pending":
      if (res.state !== "reconciling") {
        return `resolutionStatus=checkout_release_pending requires state=reconciling, got ${res.state}`;
      }
      if (res.nextDueAt === null) {
        return "resolutionStatus=checkout_release_pending requires non-null nextDueAt";
      }
      if (res.checkoutReleased !== false) {
        return `resolutionStatus=checkout_release_pending requires checkoutReleased=false`;
      }
      break;
    case "provider_failed":
      if (res.state !== "needs_manual_resolution") {
        return `resolutionStatus=provider_failed requires state=needs_manual_resolution, got ${res.state}`;
      }
      if (res.nextDueAt !== null) {
        return `resolutionStatus=provider_failed requires nextDueAt=null, got ${res.nextDueAt}`;
      }
      break;
    case "local_settlement_pending":
      if (res.state !== "reconciling" && res.state !== "needs_manual_resolution") {
        return `resolutionStatus=local_settlement_pending requires state=reconciling or needs_manual_resolution, got ${res.state}`;
      }
      if (res.state === "reconciling" && res.nextDueAt === null) {
        return "resolutionStatus=local_settlement_pending with state=reconciling requires non-null nextDueAt";
      }
      if (res.state === "needs_manual_resolution" && res.nextDueAt !== null) {
        return `resolutionStatus=local_settlement_pending with state=needs_manual_resolution requires nextDueAt=null, got ${res.nextDueAt}`;
      }
      break;
  }
  return null;
}

/**
 * Strict wire-contract boundary parser for POST /payments/reconciliation/:operationId/resolve.
 * Returns null on missing/malformed contract fields, `ok !== true`, or contradictory combinations so callers fail closed.
 */
export function parseResolveReconciliationResponse(
  raw: unknown,
  expectedOperationId?: string,
  expectedOperation?: string | null,
  expectedResolution?: string | null,
): ResolveReconciliationResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  if (inspectReconciliationEnvelope(rec) !== "none") return null;
  if (rec.ok !== true) return null;
  if (!isCanonicalNonEmptyString(rec.operationId)) return null;
  const operationId = rec.operationId;
  if (expectedOperationId && operationId !== expectedOperationId.trim()) return null;

  if (
    typeof rec.resolution !== "string" ||
    !VALID_RESOLUTIONS.has(rec.resolution as ReconciliationResolution)
  ) {
    return null;
  }
  const resolution = rec.resolution as ReconciliationResolution;
  if (expectedResolution && resolution !== expectedResolution.trim()) return null;

  if (typeof rec.state !== "string" || !VALID_RESOLVE_STATES.has(rec.state as ResolveReconciliationState)) {
    return null;
  }
  const state = rec.state as ResolveReconciliationState;

  if (
    typeof rec.resolutionStatus !== "string" ||
    !VALID_RESOLUTION_STATUSES.has(rec.resolutionStatus as ReconciliationResolutionStatus)
  ) {
    return null;
  }
  const resolutionStatus = rec.resolutionStatus as ReconciliationResolutionStatus;

  if (typeof rec.resolved !== "boolean") return null;

  if (!("providerStatus" in rec) || (rec.providerStatus !== null && !isCanonicalNonEmptyString(rec.providerStatus))) {
    return null;
  }
  const providerStatus = rec.providerStatus === null ? null : rec.providerStatus;

  if (!("nextDueAt" in rec) || (rec.nextDueAt !== null && !isValidIsoTimestamp(rec.nextDueAt))) {
    return null;
  }
  const nextDueAt = rec.nextDueAt === null ? null : rec.nextDueAt;

  if ("checkoutReleased" in rec && rec.checkoutReleased !== undefined && typeof rec.checkoutReleased !== "boolean") {
    return null;
  }

  if ("operation" in rec && rec.operation !== undefined && (typeof rec.operation !== "string" || !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, rec.operation))) {
    return null;
  }
  const operation = typeof rec.operation === "string" ? rec.operation : undefined;
  if ("provider" in rec && rec.provider !== undefined) {
    if (typeof rec.provider !== "string" || !KNOWN_RECONCILIATION_PROVIDERS.has(rec.provider)) {
      return null;
    }
  }
  const provider =
    typeof rec.provider === "string"
      ? (rec.provider as ReconciliationProvider)
      : undefined;
  const providerReferenceId =
    rec.providerReferenceId === null
      ? null
      : typeof rec.providerReferenceId === "string" && rec.providerReferenceId.trim()
        ? rec.providerReferenceId.trim()
        : undefined;
  const resolvedBy =
    typeof rec.resolvedBy === "string" && rec.resolvedBy.trim() ? rec.resolvedBy.trim() : undefined;
  const resolvedAt =
    typeof rec.resolvedAt === "string" && rec.resolvedAt.trim() ? rec.resolvedAt.trim() : undefined;
  const checkoutReleased = typeof rec.checkoutReleased === "boolean" ? rec.checkoutReleased : undefined;

  const parsed: ResolveReconciliationResponse = {
    ok: true,
    operationId,
    ...(operation !== undefined ? { operation } : {}),
    ...(provider !== undefined ? { provider } : {}),
    resolution,
    state,
    resolutionStatus,
    resolved: rec.resolved,
    providerStatus,
    nextDueAt,
    ...(providerReferenceId !== undefined ? { providerReferenceId } : {}),
    ...(resolvedBy !== undefined ? { resolvedBy } : {}),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(checkoutReleased !== undefined ? { checkoutReleased } : {}),
  };

  if (reconciliationResponseContradiction(parsed, expectedOperation, expectedResolution, expectedOperationId) !== null) return null;
  return parsed;
}

/** True ONLY when the shared wire contract proves the operation is completely resolved with no scheduled follow-up or contradictory fields. */
export function isResolutionFullyResolved(
  res: ResolveReconciliationResponse,
  expectedOperation?: string | null,
): boolean {
  return (
    res.resolved === true &&
    res.resolutionStatus === "resolved" &&
    reconciliationResponseContradiction(res, expectedOperation) === null
  );
}

export function isResolutionStillPending(res: ResolveReconciliationResponse): boolean {
  return !isResolutionFullyResolved(res);
}

export function applyPendingResolutionToItem(
  item: ReconciliationItem,
  res: ResolveReconciliationResponse,
): ReconciliationItem {
  const nextState: ReconciliationState =
    res.resolutionStatus === "provider_failed" || res.state === "needs_manual_resolution"
      ? "needs_manual_resolution"
      : "reconciling";

  const nextReason = (() => {
    switch (res.resolutionStatus) {
      case "checkout_release_pending":
        return "checkout_release_pending";
      case "local_settlement_pending":
        return "confirmed_checkout_unsettled";
      case "ownership_bound_pending":
        return "ownership_bound_pending";
      case "provider_failed":
        return "reconciled_provider_failed";
      case "provider_pending":
        return "reconciled_provider_pending";
      default:
        return res.checkoutReleased === false ? "checkout_release_pending" : item.reason;
    }
  })();

  return {
    ...item,
    state: nextState,
    reason: nextReason,
    resolutionStatus: res.resolutionStatus,
    providerStatus: res.providerStatus,
    nextDueAt: res.nextDueAt,
    providerOperationId: res.providerReferenceId ?? item.providerOperationId,
    updatedAt: res.resolvedAt || item.updatedAt,
    ...(res.resolutionStatus === "local_settlement_pending"
      ? {
          providerConfirmed: true,
          locallySettled: false,
          settlementStatus: "provider_confirmed_awaiting_order" as const,
        }
      : {}),
  };
}

export function workerHealthTone(status?: string | null): BadgeTone {
  const normalized = (status ?? "").trim().toLowerCase();
  if (normalized === "healthy" || normalized === "ok") return "success";
  if (normalized === "degraded" || normalized === "lagging" || normalized === "warning") return "warning";
  if (normalized === "stalled" || normalized === "error" || normalized === "unhealthy") return "danger";
  return "neutral";
}

export type ResolutionOption = {
  value: ReconciliationResolution;
  label: string;
  description: string;
};

export const RESOLUTION_OPTIONS: readonly ResolutionOption[] = [
  {
    value: "confirm",
    label: "Confirm operation",
    description: "Mark the operation confirmed after verifying settlement in the provider dashboard.",
  },
  {
    value: "bind_candidate",
    label: "Bind to provider refund candidate",
    description: "Link this pending PayPal or Braintree refund to a verified provider refund ID.",
  },
  {
    value: "refund_or_void",
    label: "Refund or void payment",
    description: "Reverse an ambiguous capture or authorization (for example, after a shipping address mismatch).",
  },
  {
    value: "mark_failed",
    label: "Mark as failed",
    description: "Close the operation as failed after verifying no funds moved at the provider.",
  },
];

const RESOLUTION_OPTION_BY_VALUE: Readonly<Record<ReconciliationResolution, ResolutionOption>> = {
  confirm: RESOLUTION_OPTIONS[0]!,
  bind_candidate: RESOLUTION_OPTIONS[1]!,
  refund_or_void: RESOLUTION_OPTIONS[2]!,
  mark_failed: RESOLUTION_OPTIONS[3]!,
};

const EMPTY_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze([]);
const CONFIRM_AND_FAIL_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "mark_failed"]);
const CHECKOUT_CONFIRM_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "refund_or_void", "mark_failed"]);
const BINDABLE_REFUND_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "bind_candidate", "mark_failed"]);
const BRAINTREE_ORDINARY_REFUND_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["bind_candidate", "mark_failed"]);
const MARK_FAILED_ONLY_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["mark_failed"]);
export const LATE_CREDIT_AFTER_FAILED_REFUND_ERROR = "late_credit_after_failed_refund";

function filterKnownResolutions(raw: readonly unknown[]): readonly ReconciliationResolution[] {
  const seen = new Set<ReconciliationResolution>();
  const out: ReconciliationResolution[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && VALID_RESOLUTIONS.has(entry as ReconciliationResolution)) {
      const value = entry as ReconciliationResolution;
      if (!seen.has(value)) {
        seen.add(value);
        out.push(value);
      }
    }
  }
  return out;
}

export function normalizeReconciliationItem(item: ReconciliationItem): ReconciliationItem {
  const raw = item as ReconciliationItem & { allowedResolutions?: unknown; lastErrorCode?: unknown };
  const hasAllowed = "allowedResolutions" in raw && raw.allowedResolutions !== undefined;
  const normalizedAllowed = Array.isArray(raw.allowedResolutions)
    ? filterKnownResolutions(raw.allowedResolutions)
    : undefined;
  const hasLastErrorCode = "lastErrorCode" in raw && raw.lastErrorCode !== undefined;
  const normalizedLastErrorCode =
    raw.lastErrorCode === null
      ? null
      : typeof raw.lastErrorCode === "string" && raw.lastErrorCode.trim()
        ? raw.lastErrorCode.trim()
        : undefined;

  if (!hasAllowed && !hasLastErrorCode) return item;
  const next: ReconciliationItem = { ...item };
  if (normalizedAllowed !== undefined) {
    next.allowedResolutions = normalizedAllowed;
  } else {
    delete next.allowedResolutions;
  }
  if (normalizedLastErrorCode !== undefined) {
    next.lastErrorCode = normalizedLastErrorCode;
  } else {
    delete next.lastErrorCode;
  }
  return next;
}

/**
 * Returns the server-supported resolution actions for a reconciliation item.
 * When the server emits `item.allowedResolutions`, filters to known resolutions and uses that exact list.
 * Otherwise mirrors `allowedResolutionsForReconciliationItem` in `src/payments/reconciliation-contract.ts`
 * (including hiding unsupported generic `confirm` on ordinary Braintree refunds while preserving it for
 * `late_credit_after_failed_refund` exceptions) and fails closed on unknown providers or operations.
 */
export function allowedResolutionsFor(
  item: Pick<ReconciliationItem, "provider" | "kind"> &
    Partial<Pick<ReconciliationItem, "allowedResolutions" | "lastErrorCode">>,
): readonly ReconciliationResolution[] {
  if (Array.isArray(item.allowedResolutions)) {
    return filterKnownResolutions(item.allowedResolutions);
  }
  const provider = typeof item.provider === "string" ? item.provider.trim().toLowerCase() : "";
  const kind = typeof item.kind === "string" ? item.kind.trim() : "";
  if (!KNOWN_RECONCILIATION_PROVIDERS.has(provider) || !kind) {
    return EMPTY_RESOLUTIONS;
  }
  if (kind === "external_refund") {
    return BIND_CANDIDATE_PROVIDERS.has(provider)
      ? CONFIRM_AND_FAIL_RESOLUTIONS
      : EMPTY_RESOLUTIONS;
  }
  switch (kind) {
    case "confirm":
      return CHECKOUT_CONFIRM_RESOLUTIONS;
    case "refund":
      if (provider === "paypal") return BINDABLE_REFUND_RESOLUTIONS;
      if (provider === "braintree") {
        return item.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR
          ? BINDABLE_REFUND_RESOLUTIONS
          : BRAINTREE_ORDINARY_REFUND_RESOLUTIONS;
      }
      return MARK_FAILED_ONLY_RESOLUTIONS;
    case "refund_poll":
    case "credit":
      return MARK_FAILED_ONLY_RESOLUTIONS;
    case "capture":
    case "order_capture":
    case "void":
    case "order_void":
    case "authorize":
    case "chargeMit":
    case "payment":
      return CONFIRM_AND_FAIL_RESOLUTIONS;
    default:
      return EMPTY_RESOLUTIONS;
  }
}

export function resolutionOptionsFor(
  item: Pick<ReconciliationItem, "provider" | "kind"> &
    Partial<Pick<ReconciliationItem, "allowedResolutions" | "lastErrorCode">>,
): ResolutionOption[] {
  return allowedResolutionsFor(item).map((value) => RESOLUTION_OPTION_BY_VALUE[value]);
}

export function defaultResolutionFor(item: ReconciliationItem): ReconciliationResolution {
  const allowed = allowedResolutionsFor(item);
  if (item.candidates.length > 0 && allowed.includes("bind_candidate")) return "bind_candidate";
  if (/address.*mismatch/i.test(item.reason) && allowed.includes("refund_or_void")) {
    return "refund_or_void";
  }
  return allowed[0] ?? "confirm";
}

export function filterReconciliationItems(
  items: readonly ReconciliationItem[],
  filters: ReconciliationFilters,
): ReconciliationItem[] {
  const needle = filters.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.provider !== "all" && item.provider !== filters.provider) return false;
    if (filters.state !== "all") {
      if (filters.state === "unsettled_confirmed") {
        if (!isUnsettledConfirmedItem(item)) {
          return false;
        }
      } else if (item.state !== filters.state) {
        return false;
      }
    }
    if (filters.kind !== "all" && item.kind !== filters.kind) return false;
    if (!needle) return true;
    const haystacks = [
      item.operationId,
      item.reason,
      item.orderId ?? "",
      item.orderNumber !== null ? `#${item.orderNumber}` : "",
      item.orderNumber !== null ? String(item.orderNumber) : "",
      item.checkoutId ?? "",
      item.providerOperationId ?? "",
      item.providerStatus ?? "",
      ...item.candidates.flatMap((c) => [c.id, c.correlationTag ?? ""]),
    ];
    return haystacks.some((value) => value.toLowerCase().includes(needle));
  });
}

export function recomputeReconciliationCounts(items: readonly ReconciliationItem[]): ReconciliationCounts {
  let reconciling = 0;
  let needsManualResolution = 0;
  let unknown = 0;
  let unsettledConfirmed = 0;
  for (const item of items) {
    if (item.state === "reconciling") reconciling += 1;
    else if (item.state === "needs_manual_resolution") needsManualResolution += 1;
    else if (item.state === "unknown") unknown += 1;
    if (isUnsettledConfirmedItem(item)) unsettledConfirmed += 1;
  }
  return {
    total: items.length,
    reconciling,
    needsManualResolution,
    unknown,
    ...(unsettledConfirmed > 0 ? { unsettledConfirmed } : {}),
  };
}

/**
 * Ensures reported counts never under-count visible unresolved items (for example, when a freshly
 * preserved pending settlement item is present in `items` or when server counts omit a category).
 */
export function normalizeReconciliationCounts(
  items: readonly ReconciliationItem[],
  rawCounts?: Partial<ReconciliationCounts> | null,
): ReconciliationCounts {
  const computed = recomputeReconciliationCounts(items);
  if (!rawCounts || typeof rawCounts.total !== "number" || !Number.isFinite(rawCounts.total)) {
    return computed;
  }
  const reconciling = Math.max(
    typeof rawCounts.reconciling === "number" && Number.isFinite(rawCounts.reconciling) ? rawCounts.reconciling : 0,
    computed.reconciling,
  );
  const needsManualResolution = Math.max(
    typeof rawCounts.needsManualResolution === "number" && Number.isFinite(rawCounts.needsManualResolution)
      ? rawCounts.needsManualResolution
      : 0,
    computed.needsManualResolution,
  );
  const unknown = Math.max(
    typeof rawCounts.unknown === "number" && Number.isFinite(rawCounts.unknown) ? rawCounts.unknown : 0,
    computed.unknown,
  );
  const total = Math.max(rawCounts.total, items.length, reconciling + needsManualResolution + unknown);
  const unsettledConfirmed =
    rawCounts.unsettledConfirmed !== undefined || computed.unsettledConfirmed !== undefined
      ? Math.max(
          typeof rawCounts.unsettledConfirmed === "number" && Number.isFinite(rawCounts.unsettledConfirmed)
            ? rawCounts.unsettledConfirmed
            : 0,
          computed.unsettledConfirmed ?? 0,
        )
      : undefined;
  return {
    total,
    reconciling,
    needsManualResolution,
    unknown,
    ...(unsettledConfirmed !== undefined ? { unsettledConfirmed } : {}),
  };
}

/**
 * Merges a fresh server queue snapshot with any just-submitted pending settlement operation so reload/refresh
 * preserves pending settlement items, retains resolution metadata, and keeps unresolved counts accurate.
 */
export function reconcileRefreshedQueue(
  refreshed: ReconciliationQueueResponse,
  pendingOp?: {
    operationId: string;
    resolution: ResolveReconciliationResponse;
    fallbackItem: ReconciliationItem;
  } | null,
  knownPendingReceipts: readonly ResolveReconciliationResponse[] = [],
): ReconciliationQueueResponse {
  const receiptByOpId = new Map<string, ResolveReconciliationResponse>();
  for (const r of knownPendingReceipts) {
    if (!receiptByOpId.has(r.operationId)) receiptByOpId.set(r.operationId, r);
  }
  if (pendingOp) {
    receiptByOpId.set(pendingOp.operationId, pendingOp.resolution);
  }

  const serverItems = refreshed.items.map((item) => {
    const receipt = receiptByOpId.get(item.operationId);
    if (!receipt) return item;
    const receiptQueueState: ReconciliationState | null =
      receipt.state === "reconciling" || receipt.state === "needs_manual_resolution"
        ? receipt.state
        : null;
    if (!receiptQueueState || item.state !== receiptQueueState) return item;
    return {
      ...item,
      resolutionStatus: item.resolutionStatus ?? receipt.resolutionStatus,
      providerStatus: item.providerStatus ?? receipt.providerStatus,
      nextDueAt: item.nextDueAt ?? receipt.nextDueAt,
    };
  });

  const nextItems =
    pendingOp && !serverItems.some((item) => item.operationId === pendingOp.operationId)
      ? mergeReconciliationPages(serverItems, [pendingOp.fallbackItem])
      : serverItems;

  return {
    ...refreshed,
    items: nextItems,
    counts: normalizeReconciliationCounts(nextItems, refreshed.counts),
  };
}

export function decrementReconciliationCounts(
  counts: ReconciliationCounts,
  removed: ReconciliationItem | ReconciliationState,
): ReconciliationCounts {
  const removedState = typeof removed === "string" ? removed : removed.state;
  const wasUnsettledConfirmed =
    typeof removed === "string" ? removed === "unsettled_confirmed" : isUnsettledConfirmedItem(removed);
  const next: ReconciliationCounts = {
    total: Math.max(0, counts.total - 1),
    reconciling: removedState === "reconciling" ? Math.max(0, counts.reconciling - 1) : counts.reconciling,
    needsManualResolution:
      removedState === "needs_manual_resolution"
        ? Math.max(0, counts.needsManualResolution - 1)
        : counts.needsManualResolution,
    unknown: removedState === "unknown" ? Math.max(0, counts.unknown - 1) : counts.unknown,
    ...(counts.unsettledConfirmed !== undefined
      ? {
          unsettledConfirmed: wasUnsettledConfirmed
            ? Math.max(0, counts.unsettledConfirmed - 1)
            : counts.unsettledConfirmed,
        }
      : {}),
  };
  return next;
}

export function transitionReconciliationCounts(
  counts: ReconciliationCounts,
  before: ReconciliationItem,
  after: ReconciliationItem,
): ReconciliationCounts {
  const delta = (state: ReconciliationState) =>
    (after.state === state ? 1 : 0) - (before.state === state ? 1 : 0);
  const unsettledDelta =
    (isUnsettledConfirmedItem(after) ? 1 : 0) - (isUnsettledConfirmedItem(before) ? 1 : 0);
  return {
    total: counts.total,
    reconciling: Math.max(0, counts.reconciling + delta("reconciling")),
    needsManualResolution: Math.max(0, counts.needsManualResolution + delta("needs_manual_resolution")),
    unknown: Math.max(0, counts.unknown + delta("unknown")),
    ...(counts.unsettledConfirmed !== undefined
      ? { unsettledConfirmed: Math.max(0, counts.unsettledConfirmed + unsettledDelta) }
      : {}),
  };
}

const BACKEND_RECONCILIATION_STATES = new Set<string>([
  "reconciling",
  "needs_manual_resolution",
  "unknown",
]);

export function mergeReconciliationPages(
  existing: readonly ReconciliationItem[],
  incoming: readonly ReconciliationItem[],
): ReconciliationItem[] {
  const byId = new Map<string, number>();
  const merged: ReconciliationItem[] = [];
  for (const item of existing) {
    byId.set(item.operationId, merged.length);
    merged.push(item);
  }
  for (const item of incoming) {
    const idx = byId.get(item.operationId);
    if (idx !== undefined) {
      merged[idx] = item;
    } else {
      byId.set(item.operationId, merged.length);
      merged.push(item);
    }
  }
  return merged;
}

export async function fetchReconciliationQueue(args: {
  cursor?: string;
  provider?: "all" | ReconciliationProvider;
  state?: "all" | ReconciliationState;
} = {}): Promise<{ ok: true; data: ReconciliationQueueResponse } | { ok: false; error: string }> {
  const params = new URLSearchParams();
  if (args.cursor) params.set("cursor", args.cursor);
  if (args.provider && args.provider !== "all") params.set("provider", args.provider);
  if (args.state && BACKEND_RECONCILIATION_STATES.has(args.state)) params.set("state", args.state);
  const qs = params.toString();
  const url = qs ? `/api/admin/payments/reconciliation?${qs}` : "/api/admin/payments/reconciliation";

  let res: Response;
  try {
    res = await fetch(url, { method: "GET" });
  } catch {
    return { ok: false, error: "Could not load payment operations. Check your connection and try again." };
  }

  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = typeof json?.error === "string" && json.error.trim()
      ? json.error.trim()
      : `Could not load payment operations (${res.status}).`;
    return { ok: false, error: msg };
  }
  if (!json || !Array.isArray(json.items)) {
    return { ok: false, error: "The server returned an unexpected reconciliation page response." };
  }

  const items = (json.items as ReconciliationItem[]).map(normalizeReconciliationItem);
  const rawCounts = json.counts as ReconciliationCounts | undefined;
  const counts = normalizeReconciliationCounts(items, rawCounts);
  const nextCursor = typeof json.nextCursor === "string" && json.nextCursor.trim() ? json.nextCursor.trim() : null;
  const workerHealth =
    json.workerHealth && typeof json.workerHealth === "object" && !Array.isArray(json.workerHealth)
      ? (json.workerHealth as ReconciliationWorkerHealth)
      : undefined;

  return {
    ok: true,
    data: {
      items,
      counts,
      nextCursor,
      ...(workerHealth !== undefined ? { workerHealth } : {}),
    },
  };
}

export async function fetchReconciliationPage(args: {
  cursor: string;
  provider?: "all" | ReconciliationProvider;
  state?: "all" | ReconciliationState;
}): Promise<{ ok: true; data: ReconciliationQueueResponse } | { ok: false; error: string }> {
  return fetchReconciliationQueue(args);
}

function stableDigest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(13, "0");
}

export function reconciliationIdempotencyKey(
  operationId: string,
  body: ResolveReconciliationRequest,
): string {
  const safeOp = operationId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const digest = stableDigest(JSON.stringify([operationId, body.resolution, body.providerReferenceId ?? "", body.reason]));
  return `recon-${safeOp}-${body.resolution}-${digest}`;
}

export type BuildResolutionResult =
  | { ok: true; body: ResolveReconciliationRequest; idempotencyKey: string }
  | { ok: false; error: string };

export function buildResolutionPayload(
  item: ReconciliationItem,
  draft: {
    resolution: ReconciliationResolution;
    providerReferenceId?: string | null | undefined;
    reason: string;
  },
): BuildResolutionResult {
  const allowed = allowedResolutionsFor(item);
  if (!allowed.includes(draft.resolution)) {
    return {
      ok: false,
      error: `Resolution "${draft.resolution}" is not valid for ${providerLabel(item.provider)} ${kindLabel(item.kind).toLowerCase()} operations.`,
    };
  }

  const reason = (draft.reason ?? "").trim();
  if (!reason) {
    return { ok: false, error: "Enter an audit reason explaining how this operation was verified." };
  }

  const providerReferenceId = (draft.providerReferenceId ?? "").trim();
  if (draft.resolution === "bind_candidate") {
    if (!providerReferenceId) {
      return {
        ok: false,
        error: item.candidates.length > 0
          ? "Select a matching provider candidate before binding."
          : "Enter the provider reference ID to bind to this operation.",
      };
    }
  }

  const body: ResolveReconciliationRequest = {
    resolution: draft.resolution,
    ...(providerReferenceId ? { providerReferenceId } : {}),
    reason,
  };
  return {
    ok: true,
    body,
    idempotencyKey: reconciliationIdempotencyKey(item.operationId, body),
  };
}

export async function resolveReconciliationOperation(
  operationId: string,
  body: ResolveReconciliationRequest,
  idempotencyKey: string,
  expectedOperation?: string | null,
): Promise<SettingsWriteResult<ResolveReconciliationResponse>> {
  let res: Response;
  try {
    res = await fetch(`/api/admin/payments/reconciliation/${encodeURIComponent(operationId)}/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: "error", message: unknownOutcomeMessage(true), userErrors: [] };
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !json ||
    res.status >= 500 ||
    res.status === 408 ||
    (res.status === 409 && json.error === "in_progress") ||
    (res.status === 202 && json.status !== "pending_approval")
  ) {
    return { kind: "error", message: unknownOutcomeMessage(true), userErrors: [] };
  }

  const interpreted = interpretResponse<Record<string, unknown>>(res.status, json);
  if (interpreted.kind !== "ok") return interpreted;

  if (json.ok === false || hasReconciliationEnvelopeError(json)) {
    const extracted = extractNestedEnvelopeError(json);
    const msg =
      extracted.message ??
      "The reconciliation resolution was not accepted. The operation remains open.";
    return { kind: "error", message: msg, userErrors: extracted.userErrors };
  }

  const parsed = parseResolveReconciliationResponse(json, operationId, expectedOperation, body.resolution);
  if (!parsed) {
    return {
      kind: "error",
      message: "The server returned an incomplete or contradictory reconciliation response. Refresh the queue to verify the operation state before retrying.",
      userErrors: [],
    };
  }

  return { kind: "ok", data: parsed };
}
