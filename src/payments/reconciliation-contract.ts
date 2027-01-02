import type { PaymentProviderId, PaymentState } from "./port.ts";

export type ReconciliationResolution = "confirm" | "refund_or_void" | "bind_candidate" | "mark_failed";
export type ReconciliationResolveState = "confirmed" | "refused" | "reconciling" | "needs_manual_resolution";
export type ReconciliationResolutionStatus =
  | "resolved"
  | "ownership_bound_pending"
  | "provider_pending"
  | "provider_failed"
  | "local_settlement_pending"
  | "checkout_release_pending";

export type ReconciliationResolveResponse = {
  ok: true;
  operationId: string;
  operation?: string;
  provider: PaymentProviderId;
  resolution: ReconciliationResolution;
  state: ReconciliationResolveState;
  resolutionStatus: ReconciliationResolutionStatus;
  resolved: boolean;
  providerStatus: string | null;
  nextDueAt: string | null;
  providerReferenceId: string | null;
  resolvedBy: string;
  resolvedAt: string;
  checkoutReleased?: boolean;
};

export type ReconciliationOperationFamily =
  | "checkout_confirm"
  | "manual_capture"
  | "manual_void"
  | "refund";

export type ReconciliationOperationSpec = Readonly<{
  family: ReconciliationOperationFamily;
  confirmPaymentStates: readonly PaymentState[];
  markFailedPaymentStates: readonly PaymentState[];
  allowedResolutions: readonly ReconciliationResolution[];
  settledOrderFinancialStates?: readonly string[];
  settledTransactionKind?: "capture" | "void";
}>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CHECKOUT_CONFIRM_AUTOMATIC_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["paid"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "refund_or_void", "mark_failed"] as const),
});

const CHECKOUT_CONFIRM_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["paid", "authorized"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "refund_or_void", "mark_failed"] as const),
});

const PAYMENT_AUTOMATIC_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["paid"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
});

const PAYMENT_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["paid", "authorized"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
});

const AUTHORIZE_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["authorized", "paid"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
});

const CHARGE_MIT_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "checkout_confirm",
  confirmPaymentStates: Object.freeze(["paid"] as const),
  markFailedPaymentStates: Object.freeze(["declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
});

const MANUAL_CAPTURE_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "manual_capture",
  confirmPaymentStates: Object.freeze(["paid"] as const),
  markFailedPaymentStates: Object.freeze(["authorized", "declined", "voided", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
  settledOrderFinancialStates: Object.freeze(["paid", "partially_refunded", "refunded"] as const),
  settledTransactionKind: "capture",
});

const MANUAL_VOID_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "manual_void",
  confirmPaymentStates: Object.freeze(["voided"] as const),
  markFailedPaymentStates: Object.freeze(["authorized", "paid", "declined", "expired"] as const),
  allowedResolutions: Object.freeze(["confirm", "mark_failed"] as const),
  settledOrderFinancialStates: Object.freeze(["voided"] as const),
  settledTransactionKind: "void",
});

const REFUND_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "refund",
  confirmPaymentStates: Object.freeze([] as const),
  markFailedPaymentStates: Object.freeze([] as const),
  allowedResolutions: Object.freeze(["confirm", "bind_candidate", "mark_failed"] as const),
});

const REFUND_MARK_FAILED_ONLY_SPEC: ReconciliationOperationSpec = Object.freeze({
  family: "refund",
  confirmPaymentStates: Object.freeze([] as const),
  markFailedPaymentStates: Object.freeze([] as const),
  allowedResolutions: Object.freeze(["mark_failed"] as const),
});

export const RECONCILIATION_OPERATION_SPECS: Readonly<Record<string, ReconciliationOperationSpec>> = Object.freeze({
  confirm: CHECKOUT_CONFIRM_SPEC,
  payment: PAYMENT_SPEC,
  authorize: AUTHORIZE_SPEC,
  chargeMit: CHARGE_MIT_SPEC,
  capture: MANUAL_CAPTURE_SPEC,
  order_capture: MANUAL_CAPTURE_SPEC,
  void: MANUAL_VOID_SPEC,
  order_void: MANUAL_VOID_SPEC,
  refund: REFUND_SPEC,
  refund_poll: REFUND_MARK_FAILED_ONLY_SPEC,
  credit: REFUND_MARK_FAILED_ONLY_SPEC,
});

export function getReconciliationOperationSpec(
  operation: string,
  opts?: { captureMethod?: string | null },
): ReconciliationOperationSpec | null {
  if (!Object.hasOwn(RECONCILIATION_OPERATION_SPECS, operation)) return null;
  if (operation === "confirm" && opts?.captureMethod === "automatic") {
    return CHECKOUT_CONFIRM_AUTOMATIC_SPEC;
  }
  if (operation === "payment" && opts?.captureMethod === "automatic") {
    return PAYMENT_AUTOMATIC_SPEC;
  }
  return RECONCILIATION_OPERATION_SPECS[operation];
}

export type ParsedOrderAuthorizationOpKey = {
  orderId: string;
  requestId: string;
  amountMinor: bigint;
};

export function parseOrderAuthorizationOpKey(operationKey: string): ParsedOrderAuthorizationOpKey | null {
  if (!operationKey.startsWith("order:")) return null;
  const parts = operationKey.split(":");
  if (parts.length !== 4) return null;
  const [, orderId, requestId, minorRaw] = parts;
  if (!UUID_RE.test(orderId) || !requestId.trim() || !/^\d+$/.test(minorRaw)) return null;
  const amountMinor = BigInt(minorRaw);
  if (amountMinor <= 0n) return null;
  return { orderId, requestId, amountMinor };
}

export function hasPositiveManualSettlementEvidence(
  family: "manual_capture" | "manual_void",
  order: { financialStatus: string; capturedMinor: bigint },
  hasSettledTransaction: boolean,
): boolean {
  if (!hasSettledTransaction) return false;
  if (family === "manual_capture") {
    return MANUAL_CAPTURE_SPEC.settledOrderFinancialStates!.includes(order.financialStatus) && order.capturedMinor > 0n;
  }
  return MANUAL_VOID_SPEC.settledOrderFinancialStates!.includes(order.financialStatus);
}

export function verifyDirectRefundAttribution(params: {
  provider: PaymentProviderId;
  refundId: string;
  alreadyBound: boolean;
  correlationTag: string | null | undefined;
  matchesRefundKey: (tag: string, refundId: string) => boolean;
}): { ok: true } | { ok: false; message: string } {
  const tag = typeof params.correlationTag === "string" && params.correlationTag.trim()
    ? params.correlationTag.trim()
    : null;
  if (tag !== null) {
    if (params.matchesRefundKey(tag, params.refundId)) return { ok: true };
    return {
      ok: false,
      message: `${params.provider} refund correlation tag does not match pending refund ${params.refundId}`,
    };
  }
  if (params.alreadyBound) return { ok: true };
  return {
    ok: false,
    message: `${params.provider} refund lacks correlation metadata proving it belongs to unbound pending refund ${params.refundId}`,
  };
}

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

const VALID_RESOLUTIONS: ReadonlySet<string> = new Set([
  "confirm",
  "refund_or_void",
  "bind_candidate",
  "mark_failed",
]);

const VALID_RESOLVE_STATES: ReadonlySet<string> = new Set([
  "confirmed",
  "refused",
  "reconciling",
  "needs_manual_resolution",
]);

const EMPTY_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze([]);
const CONFIRM_AND_FAIL_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "mark_failed"]);
const CHECKOUT_CONFIRM_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "refund_or_void", "mark_failed"]);
const BINDABLE_REFUND_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "bind_candidate", "mark_failed"]);
const BRAINTREE_ORDINARY_REFUND_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["bind_candidate", "mark_failed"]);
const MARK_FAILED_ONLY_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["mark_failed"]);
const LATE_CREDIT_AFTER_FAILED_REFUND_ERROR = "late_credit_after_failed_refund";

export type ReconciliationResolveExpectedIdentity = {
  operationId?: string | null;
  resolution?: string | null;
};

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function isValidIsoTimestamp(value: unknown): value is string {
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

export type ReconciliationEnvelopeInspection = "none" | "envelope_error" | "contradiction";

export function inspectReconciliationEnvelope(rec: Record<string, unknown>): ReconciliationEnvelopeInspection {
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

export function hasReconciliationEnvelopeError(rec: Record<string, unknown>): boolean {
  return inspectReconciliationEnvelope(rec) === "envelope_error";
}

export function allowedResolutionsForReconciliationItem(
  provider: string,
  operation: string,
  options?: { lastErrorCode?: string | null },
): readonly ReconciliationResolution[] {
  const normalizedProvider = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const normalizedOperation = typeof operation === "string" ? operation.trim() : "";
  if (!KNOWN_RECONCILIATION_PROVIDERS.has(normalizedProvider) || !normalizedOperation) {
    return EMPTY_RESOLUTIONS;
  }
  if (normalizedOperation === "external_refund") {
    return BIND_CANDIDATE_PROVIDERS.has(normalizedProvider)
      ? CONFIRM_AND_FAIL_RESOLUTIONS
      : EMPTY_RESOLUTIONS;
  }
  const spec = getReconciliationOperationSpec(normalizedOperation);
  if (!spec) return EMPTY_RESOLUTIONS;
  if (normalizedOperation === "confirm") return CHECKOUT_CONFIRM_RESOLUTIONS;
  if (normalizedOperation === "refund") {
    if (normalizedProvider === "paypal") return BINDABLE_REFUND_RESOLUTIONS;
    if (normalizedProvider === "braintree") {
      return options?.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR
        ? BINDABLE_REFUND_RESOLUTIONS
        : BRAINTREE_ORDINARY_REFUND_RESOLUTIONS;
    }
    return MARK_FAILED_ONLY_RESOLUTIONS;
  }
  if (spec.family === "refund") return MARK_FAILED_ONLY_RESOLUTIONS;
  return CONFIRM_AND_FAIL_RESOLUTIONS;
}

const PAYMENT_CONFIRM_PAID_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "settled",
  "captured",
  "completed",
  "succeeded",
]);

const PAYMENT_CONFIRM_WITH_AUTH_STATUSES: ReadonlySet<string> = new Set([
  ...PAYMENT_CONFIRM_PAID_STATUSES,
  "authorized",
]);

const VOID_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "voided",
]);

const REFUND_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);

const REVERSAL_STATUSES: ReadonlySet<string> = new Set([
  "refunded",
  "voided",
  "succeeded",
  "completed",
  "settled",
]);

const BASE_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "denied",
  "expired",
  "refused",
  "rejected",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
  "payment_failed",
  "not_found",
  "absent",
]);

const FAILURE_WITH_VOID_CANCEL_STATUSES: ReadonlySet<string> = new Set([
  ...BASE_FAILURE_STATUSES,
  "voided",
  "canceled",
  "cancelled",
]);

const CAPTURE_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set([
  ...FAILURE_WITH_VOID_CANCEL_STATUSES,
  "authorized",
]);

const VOID_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set([
  ...BASE_FAILURE_STATUSES,
  "authorized",
  "paid",
]);

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION: Readonly<
  Record<ReconciliationResolution, ReadonlySet<string>>
> = Object.freeze({
  confirm: new Set([
    "paid",
    "authorized",
    "voided",
    "succeeded",
    "completed",
    "settled",
    "captured",
    "refunded",
  ]),
  bind_candidate: REFUND_CONFIRM_STATUSES,
  refund_or_void: REVERSAL_STATUSES,
  mark_failed: new Set([
    ...FAILURE_WITH_VOID_CANCEL_STATUSES,
    "authorized",
    "paid",
  ]),
});

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION: Readonly<
  Record<string, Readonly<Partial<Record<ReconciliationResolution, ReadonlySet<string>>>>>
> = Object.freeze({
  capture: Object.freeze({
    confirm: PAYMENT_CONFIRM_PAID_STATUSES,
    mark_failed: CAPTURE_MARK_FAILED_STATUSES,
  }),
  order_capture: Object.freeze({
    confirm: PAYMENT_CONFIRM_PAID_STATUSES,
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
    bind_candidate: REFUND_CONFIRM_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  refund_poll: Object.freeze({
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  credit: Object.freeze({
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  external_refund: Object.freeze({
    confirm: REFUND_CONFIRM_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  confirm: Object.freeze({
    confirm: PAYMENT_CONFIRM_WITH_AUTH_STATUSES,
    refund_or_void: REVERSAL_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  payment: Object.freeze({
    confirm: PAYMENT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  authorize: Object.freeze({
    confirm: PAYMENT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
  chargeMit: Object.freeze({
    confirm: PAYMENT_CONFIRM_PAID_STATUSES,
    mark_failed: FAILURE_WITH_VOID_CANCEL_STATUSES,
  }),
});

export function assertCoherentResolveResponse(
  response: ReconciliationResolveResponse,
  expected?: ReconciliationResolveExpectedIdentity,
): ReconciliationResolveResponse {
  const fail = (detail: string): never => {
    throw new Error(`Incoherent reconciliation resolve response: ${detail}`);
  };
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    fail("response must be an object");
  }
  const rec = response as unknown as Record<string, unknown>;
  const envelope = inspectReconciliationEnvelope(rec);
  if (envelope === "envelope_error") {
    fail("response contains error, errors, or userErrors");
  }
  if (envelope === "contradiction") {
    fail("response contains contradictory execution flag, approval metadata, or status/outcome");
  }
  if (response.ok !== true) fail("ok must be true");
  if (!isCanonicalNonEmptyString(response.operationId)) {
    fail("operationId must be a non-empty canonical string without leading/trailing whitespace");
  }
  const expectedOpId = typeof expected?.operationId === "string" && expected.operationId.trim()
    ? expected.operationId.trim()
    : null;
  if (expectedOpId !== null && response.operationId !== expectedOpId) {
    fail(`operationId=${JSON.stringify(response.operationId)} does not match requested operationId=${JSON.stringify(expectedOpId)}`);
  }
  if (typeof response.resolution !== "string" || !VALID_RESOLUTIONS.has(response.resolution)) {
    fail(`unknown resolution=${JSON.stringify(response.resolution)}`);
  }
  const expectedRes = typeof expected?.resolution === "string" && expected.resolution.trim()
    ? expected.resolution.trim()
    : null;
  if (expectedRes !== null && response.resolution !== expectedRes) {
    fail(`resolution=${JSON.stringify(response.resolution)} does not match requested resolution=${JSON.stringify(expectedRes)}`);
  }
  if (typeof response.state !== "string" || !VALID_RESOLVE_STATES.has(response.state)) {
    fail(`unknown state=${JSON.stringify(response.state)}`);
  }
  if (typeof response.resolved !== "boolean") {
    fail(`resolved must be boolean, got ${JSON.stringify(response.resolved)}`);
  }
  if (
    !("providerStatus" in rec)
    || (response.providerStatus !== null && !isCanonicalNonEmptyString(response.providerStatus))
  ) {
    fail(`forbids providerStatus=${JSON.stringify(response.providerStatus)}`);
  }
  if (
    !("nextDueAt" in rec)
    || (response.nextDueAt !== null && !isValidIsoTimestamp(response.nextDueAt))
  ) {
    fail(`invalid nextDueAt=${JSON.stringify(response.nextDueAt)}`);
  }
  if ("checkoutReleased" in rec && response.checkoutReleased !== undefined && typeof response.checkoutReleased !== "boolean") {
    fail(`invalid checkoutReleased=${JSON.stringify(response.checkoutReleased)}`);
  }
  const hasProvider = "provider" in rec && rec.provider !== undefined;
  const exactProvider = typeof rec.provider === "string" ? rec.provider : "";
  if (hasProvider && !KNOWN_RECONCILIATION_PROVIDERS.has(exactProvider)) {
    fail(`unknown provider=${JSON.stringify(response.provider)}`);
  }
  if (response.resolution === "bind_candidate" && !BIND_CANDIDATE_PROVIDERS.has(exactProvider)) {
    fail(`bind_candidate is only allowed for paypal/braintree, got provider=${JSON.stringify(response.provider)}`);
  }
  const hasOperation = "operation" in rec && rec.operation !== undefined;
  const exactOp = !hasOperation
    ? undefined
    : typeof rec.operation === "string"
      ? rec.operation
      : "";
  if (exactOp !== undefined && !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, exactOp)) {
    fail(`unknown operation=${JSON.stringify(response.operation)}`);
  }
  if (exactOp !== undefined) {
    const opAllowlists = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[exactOp];
    if (!opAllowlists[response.resolution]) {
      fail(`resolution=${response.resolution} is not allowed for operation=${exactOp}`);
    }
    if (
      hasProvider
      && !allowedResolutionsForReconciliationItem(exactProvider, exactOp, {
        lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
      }).includes(response.resolution)
    ) {
      fail(`resolution=${response.resolution} is not allowed for provider=${exactProvider} operation=${exactOp}`);
    }
  }

  if (response.resolutionStatus === "resolved") {
    if (response.resolved !== true) fail("resolutionStatus=resolved requires resolved=true");
    if (response.nextDueAt !== null) fail("resolutionStatus=resolved requires nextDueAt=null");
    if (response.checkoutReleased === false) fail("resolutionStatus=resolved forbids checkoutReleased=false");
    const expectedState: ReconciliationResolveState =
      response.resolution === "confirm" || response.resolution === "bind_candidate" ? "confirmed" : "refused";
    if (response.state !== expectedState) {
      fail(`resolution=${response.resolution} with resolutionStatus=resolved requires state=${expectedState}, got ${response.state}`);
    }
    const status = isCanonicalNonEmptyString(response.providerStatus) ? response.providerStatus.toLowerCase() : "";
    const baseAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION[response.resolution];
    if (!status || !baseAllowlist.has(status)) {
      fail(
        `resolutionStatus=resolved with resolution=${response.resolution} forbids providerStatus=${JSON.stringify(response.providerStatus)}`,
      );
    }
    if (exactOp !== undefined) {
      const opAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[exactOp][response.resolution];
      if (!opAllowlist || !opAllowlist.has(status)) {
        fail(
          `resolutionStatus=resolved with operation=${exactOp} resolution=${response.resolution} forbids providerStatus=${JSON.stringify(response.providerStatus)}`,
        );
      }
    }
    return response;
  }

  if (response.resolved !== false) fail(`resolutionStatus=${response.resolutionStatus} requires resolved=false`);
  if (response.state === "confirmed" || response.state === "refused") {
    fail(`resolutionStatus=${response.resolutionStatus} forbids terminal state=${response.state}`);
  }
  switch (response.resolutionStatus) {
    case "checkout_release_pending":
      if (response.checkoutReleased !== false) fail("checkout_release_pending requires checkoutReleased=false");
      if (response.state !== "reconciling") fail("checkout_release_pending requires state=reconciling");
      if (response.nextDueAt === null) fail("checkout_release_pending requires non-null nextDueAt");
      break;
    case "ownership_bound_pending":
    case "provider_pending":
      if (response.state !== "reconciling") fail(`${response.resolutionStatus} requires state=reconciling`);
      if (response.nextDueAt === null) fail(`${response.resolutionStatus} requires non-null nextDueAt`);
      break;
    case "provider_failed":
      if (response.state !== "needs_manual_resolution") fail("provider_failed requires state=needs_manual_resolution");
      if (response.nextDueAt !== null) fail("provider_failed requires nextDueAt=null");
      break;
    case "local_settlement_pending":
      if (response.state === "reconciling" && response.nextDueAt === null) {
        fail("local_settlement_pending with state=reconciling requires non-null nextDueAt");
      }
      if (response.state === "needs_manual_resolution" && response.nextDueAt !== null) {
        fail("local_settlement_pending with state=needs_manual_resolution requires nextDueAt=null");
      }
      break;
    default:
      fail(`unknown resolutionStatus=${JSON.stringify(response.resolutionStatus)}`);
  }
  return response;
}

export type ValidateReconciliationResolveResult =
  | { ok: true; response: ReconciliationResolveResponse }
  | { ok: false; error: string; hasEnvelopeError: boolean };

export function validateReconciliationResolveResponse(
  raw: unknown,
  expected?: ReconciliationResolveExpectedIdentity,
): ValidateReconciliationResolveResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Incoherent reconciliation resolve response: response must be an object", hasEnvelopeError: false };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.ok === false) {
    return {
      ok: false,
      error: "Incoherent reconciliation resolve response: ok must be true",
      hasEnvelopeError: true,
    };
  }
  const envelope = inspectReconciliationEnvelope(rec);
  if (envelope === "envelope_error") {
    return {
      ok: false,
      error: "Incoherent reconciliation resolve response: response contains error, errors, or userErrors",
      hasEnvelopeError: true,
    };
  }
  if (envelope === "contradiction") {
    return {
      ok: false,
      error: "Incoherent reconciliation resolve response: response contains contradictory execution flag, approval metadata, or status/outcome",
      hasEnvelopeError: false,
    };
  }
  try {
    const validated = assertCoherentResolveResponse(raw as ReconciliationResolveResponse, expected);
    return { ok: true, response: validated };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      hasEnvelopeError: false,
    };
  }
}
