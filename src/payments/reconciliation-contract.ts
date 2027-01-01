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

export const RECONCILIATION_OPERATION_SPECS: Readonly<Record<string, ReconciliationOperationSpec>> = Object.freeze({
  confirm: CHECKOUT_CONFIRM_SPEC,
  payment: CHECKOUT_CONFIRM_SPEC,
  authorize: AUTHORIZE_SPEC,
  chargeMit: CHARGE_MIT_SPEC,
  capture: MANUAL_CAPTURE_SPEC,
  order_capture: MANUAL_CAPTURE_SPEC,
  void: MANUAL_VOID_SPEC,
  order_void: MANUAL_VOID_SPEC,
  refund: REFUND_SPEC,
  refund_poll: REFUND_SPEC,
  credit: REFUND_SPEC,
});

export function getReconciliationOperationSpec(
  operation: string,
  opts?: { captureMethod?: string | null },
): ReconciliationOperationSpec | null {
  if (!Object.hasOwn(RECONCILIATION_OPERATION_SPECS, operation)) return null;
  if ((operation === "confirm" || operation === "payment") && opts?.captureMethod === "automatic") {
    return CHECKOUT_CONFIRM_AUTOMATIC_SPEC;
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

const NON_TERMINAL_PROVIDER_STATUSES = new Set([
  "pending",
  "processing",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "pendingsettlement",
  "capturedpendingsettlement",
  "pending_settlement",
  "settlement_pending",
  "pending_provider",
  "open",
  "created",
  "saved",
  "approved",
  "payer_action_required",
  "authorizing",
  "action",
  "requires_action",
  "requires_capture",
  "requires_confirmation",
  "requires_payment_method",
  "reconciling",
  "queued",
  "in_progress",
  "unknown",
]);

const CONFIRMED_FAILED_PROVIDER_STATUSES = new Set([
  "failed",
  "declined",
  "denied",
  "error",
  "refused",
  "rejected",
  "expired",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
]);

export function assertCoherentResolveResponse(response: ReconciliationResolveResponse): ReconciliationResolveResponse {
  const fail = (detail: string): never => {
    throw new Error(`Incoherent reconciliation resolve response: ${detail}`);
  };
  if (response.ok !== true) fail("ok must be true");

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
    if (!status || NON_TERMINAL_PROVIDER_STATUSES.has(status)) {
      fail(`resolutionStatus=resolved requires non-pending providerStatus, got ${JSON.stringify(response.providerStatus)}`);
    }
    if (response.state === "confirmed" && CONFIRMED_FAILED_PROVIDER_STATUSES.has(status)) {
      fail(`resolutionStatus=resolved with state=confirmed forbids failed providerStatus=${JSON.stringify(response.providerStatus)}`);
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
  }
  return response;
}
