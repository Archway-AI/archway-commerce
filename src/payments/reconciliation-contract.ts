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
const MARK_FAILED_ONLY_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["mark_failed"]);

export function allowedResolutionsForReconciliationItem(
  provider: string,
  operation: string,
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
    return BIND_CANDIDATE_PROVIDERS.has(normalizedProvider)
      ? BINDABLE_REFUND_RESOLUTIONS
      : MARK_FAILED_ONLY_RESOLUTIONS;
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

export function assertCoherentResolveResponse(response: ReconciliationResolveResponse): ReconciliationResolveResponse {
  const fail = (detail: string): never => {
    throw new Error(`Incoherent reconciliation resolve response: ${detail}`);
  };
  if (response.ok !== true) fail("ok must be true");
  if (!VALID_RESOLUTIONS.has(response.resolution)) {
    fail(`unknown resolution=${JSON.stringify(response.resolution)}`);
  }
  if (!VALID_RESOLVE_STATES.has(response.state)) {
    fail(`unknown state=${JSON.stringify(response.state)}`);
  }
  const hasProvider = response.provider !== undefined;
  const normalizedProvider = typeof response.provider === "string" ? response.provider.trim().toLowerCase() : "";
  if (hasProvider && !KNOWN_RECONCILIATION_PROVIDERS.has(normalizedProvider)) {
    fail(`unknown provider=${JSON.stringify(response.provider)}`);
  }
  if (response.resolution === "bind_candidate" && !BIND_CANDIDATE_PROVIDERS.has(normalizedProvider)) {
    fail(`bind_candidate is only allowed for paypal/braintree, got provider=${JSON.stringify(response.provider)}`);
  }
  const normalizedOp = response.operation === undefined
    ? undefined
    : typeof response.operation === "string"
      ? response.operation.trim()
      : "";
  if (normalizedOp !== undefined && !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, normalizedOp)) {
    fail(`unknown operation=${JSON.stringify(response.operation)}`);
  }
  if (normalizedOp !== undefined) {
    const opAllowlists = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[normalizedOp];
    if (!opAllowlists[response.resolution]) {
      fail(`resolution=${response.resolution} is not allowed for operation=${normalizedOp}`);
    }
    if (hasProvider && !allowedResolutionsForReconciliationItem(normalizedProvider, normalizedOp).includes(response.resolution)) {
      fail(`resolution=${response.resolution} is not allowed for provider=${normalizedProvider} operation=${normalizedOp}`);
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
    const status = typeof response.providerStatus === "string" ? response.providerStatus.trim().toLowerCase() : "";
    const baseAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION[response.resolution];
    if (!status || !baseAllowlist.has(status)) {
      fail(
        `resolutionStatus=resolved with resolution=${response.resolution} forbids providerStatus=${JSON.stringify(response.providerStatus)}`,
      );
    }
    if (normalizedOp !== undefined) {
      const opAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[normalizedOp][response.resolution];
      if (!opAllowlist || !opAllowlist.has(status)) {
        fail(
          `resolutionStatus=resolved with operation=${normalizedOp} resolution=${response.resolution} forbids providerStatus=${JSON.stringify(response.providerStatus)}`,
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
