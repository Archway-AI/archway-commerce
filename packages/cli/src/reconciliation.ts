import { randomUUID } from "node:crypto";

export const RESOLUTIONS = ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export const RECONCILIATION_PROVIDERS = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"] as const;
export type ReconciliationProvider = (typeof RECONCILIATION_PROVIDERS)[number];
export const RECONCILIATION_STATES = ["reconciling", "needs_manual_resolution", "unknown"] as const;
export type ReconciliationState = (typeof RECONCILIATION_STATES)[number];
export const RECONCILIATION_RESULT_STATES = ["confirmed", "refused", "reconciling", "needs_manual_resolution"] as const;
export type ReconciliationResultState = (typeof RECONCILIATION_RESULT_STATES)[number];
export const RECONCILIATION_RESOLUTION_STATUSES = [
  "resolved",
  "ownership_bound_pending",
  "provider_pending",
  "provider_failed",
  "local_settlement_pending",
  "checkout_release_pending",
] as const;
export type ReconciliationResolutionStatus = (typeof RECONCILIATION_RESOLUTION_STATUSES)[number];

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
const MAX_LIST_LIMIT = 200;
const RESOLVED_STATE_BY_RESOLUTION: Record<Resolution, "confirmed" | "refused"> = {
  confirm: "confirmed",
  bind_candidate: "confirmed",
  refund_or_void: "refused",
  mark_failed: "refused",
};
const RESOLVED_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "voided",
  "succeeded",
  "completed",
  "settled",
  "captured",
  "refunded",
]);
const RESOLVED_BIND_CANDIDATE_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);
const RESOLVED_REFUND_OR_VOID_STATUSES: ReadonlySet<string> = new Set([
  "refunded",
  "voided",
  "succeeded",
  "completed",
  "settled",
]);
const RESOLVED_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set([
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
const CHECKOUT_CONFIRM_WITH_AUTH_STATUSES: ReadonlySet<string> = new Set([
  ...CAPTURE_CONFIRM_STATUSES,
  "authorized",
]);
const VOID_CONFIRM_STATUSES: ReadonlySet<string> = new Set(["voided"]);
const VOID_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "voided",
  "canceled",
  "cancelled",
]);
const REFUND_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);
const CHECKOUT_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "succeeded",
  "completed",
  "settled",
  "captured",
  "refunded",
]);

const KNOWN_RECONCILIATION_PROVIDERS: ReadonlySet<string> = new Set(RECONCILIATION_PROVIDERS);

const BIND_CANDIDATE_PROVIDERS: ReadonlySet<string> = new Set([
  "paypal",
  "braintree",
]);

const EMPTY_RESOLUTIONS: readonly Resolution[] = Object.freeze([]);
const CONFIRM_AND_FAIL_RESOLUTIONS: readonly Resolution[] = Object.freeze(["confirm", "mark_failed"]);
const CHECKOUT_CONFIRM_RESOLUTIONS: readonly Resolution[] = Object.freeze(["confirm", "refund_or_void", "mark_failed"]);
const BINDABLE_REFUND_RESOLUTIONS: readonly Resolution[] = Object.freeze(["confirm", "bind_candidate", "mark_failed"]);
const MARK_FAILED_ONLY_RESOLUTIONS: readonly Resolution[] = Object.freeze(["mark_failed"]);

function allowedResolutionsForReconciliation(provider: string, operation: string): readonly Resolution[] {
  if (!KNOWN_RECONCILIATION_PROVIDERS.has(provider) || !operation) {
    return EMPTY_RESOLUTIONS;
  }
  if (operation === "external_refund") {
    return BIND_CANDIDATE_PROVIDERS.has(provider)
      ? CONFIRM_AND_FAIL_RESOLUTIONS
      : EMPTY_RESOLUTIONS;
  }
  switch (operation) {
    case "confirm":
      return CHECKOUT_CONFIRM_RESOLUTIONS;
    case "refund":
      return BIND_CANDIDATE_PROVIDERS.has(provider)
        ? BINDABLE_REFUND_RESOLUTIONS
        : MARK_FAILED_ONLY_RESOLUTIONS;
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
const CAPTURE_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !CAPTURE_CONFIRM_STATUSES.has(status)),
);
const VOID_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !VOID_MARK_FAILED_FORBIDDEN.has(status)),
);
const REFUND_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !REFUND_MARK_FAILED_FORBIDDEN.has(status)),
);
const CHECKOUT_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !CHECKOUT_MARK_FAILED_FORBIDDEN.has(status)),
);

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION: Readonly<
  Record<Resolution, ReadonlySet<string>>
> = Object.freeze({
  confirm: RESOLVED_CONFIRM_STATUSES,
  bind_candidate: RESOLVED_BIND_CANDIDATE_STATUSES,
  refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
  mark_failed: RESOLVED_MARK_FAILED_STATUSES,
});

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION: Readonly<
  Record<string, Readonly<Partial<Record<Resolution, ReadonlySet<string>>>>>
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
    confirm: RESOLVED_BIND_CANDIDATE_STATUSES,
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
    confirm: RESOLVED_BIND_CANDIDATE_STATUSES,
    mark_failed: REFUND_MARK_FAILED_STATUSES,
  }),
  confirm: Object.freeze({
    confirm: CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
    mark_failed: CHECKOUT_MARK_FAILED_STATUSES,
  }),
  payment: Object.freeze({
    confirm: CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: CHECKOUT_MARK_FAILED_STATUSES,
  }),
  authorize: Object.freeze({
    confirm: CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: CHECKOUT_MARK_FAILED_STATUSES,
  }),
  chargeMit: Object.freeze({
    confirm: CAPTURE_CONFIRM_STATUSES,
    mark_failed: CHECKOUT_MARK_FAILED_STATUSES,
  }),
});

function isAllowedResolvedProviderStatus(
  resolution: Resolution,
  normalizedProviderStatus: string,
  operation?: string | null,
): boolean {
  if (!RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION[resolution].has(normalizedProviderStatus)) {
    return false;
  }
  if (operation !== undefined && operation !== null) {
    if (!Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, operation)) {
      return false;
    }
    const opAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation][resolution];
    return Boolean(opAllowlist && opAllowlist.has(normalizedProviderStatus));
  }
  return true;
}

export type ReconciliationCandidate = {
  id?: string;
  status?: string;
  amountMinor?: string | number | null;
  currency?: string | null;
  createdAt?: string | null;
  correlationTag?: string | null;
  providerReferenceId?: string;
  remoteId?: string;
  orderId?: string | null;
  reason?: string | null;
  note?: string | null;
  [key: string]: unknown;
};

export type ReconciliationOperation = {
  operationId?: string;
  id?: string;
  operationKey?: string;
  provider?: string;
  paymentProvider?: string;
  kind?: string;
  operation?: string;
  state?: string;
  status?: string;
  reason?: string | null;
  orderId?: string | null;
  orderNumber?: number | null;
  checkoutId?: string | null;
  refundId?: string | null;
  providerOperationId?: string | null;
  providerReferenceId?: string | null;
  remoteId?: string | null;
  amountMinor?: string | number | null;
  currency?: string | null;
  candidates?: ReconciliationCandidate[];
  lastErrorCode?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  [key: string]: unknown;
};

export type ReconciliationListCounts = {
  total: number;
  reconciling: number;
  needsManualResolution: number;
  unknown: number;
  unsettledConfirmed?: number;
};

export type ReconciliationWorkerHealth = {
  oldestUnresolvedAt?: string | null;
  backlogCount?: number;
};

export type ReconciliationListResponse = {
  items?: ReconciliationOperation[];
  counts?: ReconciliationListCounts;
  nextCursor?: string | null;
  workerHealth?: ReconciliationWorkerHealth;
  operations?: ReconciliationOperation[];
  [key: string]: unknown;
};

export type ReconciliationPendingApprovalResponse = {
  status: "pending_approval" | "approved";
  requestId?: string | null;
  approvalId?: string | null;
  operationId?: string;
  operationKey?: string;
  resolution?: string;
  providerReferenceId?: string | null;
  level?: number | null;
  reason?: string | null;
  approvals?: string | null;
  message?: string | null;
  [key: string]: unknown;
};

export type ReconciliationWireResolveResponse = {
  ok: true;
  operationId: string;
  resolution: Resolution;
  state: ReconciliationResultState;
  resolutionStatus: ReconciliationResolutionStatus;
  resolved: boolean;
  providerStatus: string | null;
  nextDueAt: string | null;
  operation?: string | null;
  operationKey?: string;
  provider?: string;
  checkoutReleased?: boolean;
  providerReferenceId?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  requestId?: string | null;
  auditId?: string | null;
  [key: string]: unknown;
};

export type ReconciliationResolveResponse =
  | ReconciliationWireResolveResponse
  | ReconciliationPendingApprovalResponse;

export type ListReconciliationOptions = {
  apiUrl: string;
  orgId: string;
  token: string;
  provider?: string;
  state?: string;
  limit?: string | number;
  cursor?: string;
  fetch: typeof fetch;
};

export type ResolveReconciliationOptions = {
  apiUrl: string;
  orgId: string;
  token: string;
  operationId: string;
  resolution: string;
  providerReferenceId?: string;
  reason: string;
  idempotencyKey?: string;
  fetch: typeof fetch;
};

const scrub = (text: string, token: string) => (token ? text.split(token).join("[token]") : text);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJsonBody(res: Response, url: string, token: string, retryHint?: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    const suffix = retryHint ? ` ${retryHint}` : "";
    throw new Error(scrub(`${url} closed the response after HTTP ${res.status} (${(e as Error).message}).${suffix}`, token));
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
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

function hasBasicEnvelopeError(body: Record<string, unknown>): boolean {
  const visited = new WeakSet<object>();
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 5 || value === null || typeof value !== "object") return false;
    if (visited.has(value)) return false;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (walk(item, depth + 1)) return true;
      }
      return false;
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
      return true;
    }
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object" && walk(child, depth + 1)) {
        return true;
      }
    }
    return false;
  };
  return walk(body, 0);
}

function inspectReconciliationEnvelope(body: Record<string, unknown>): "none" | "envelope_error" | "contradiction" {
  const visited = new WeakSet<object>();
  let sawEnvelopeError = false;
  let sawContradiction = false;
  const rootResolved = body.resolved === true;
  const rootUnresolved = body.resolved === false;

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
    if (isPlainObject(obj.approval)) {
      const appr = obj.approval;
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

  walk(body, 0);
  if (sawEnvelopeError) return "envelope_error";
  if (sawContradiction) return "contradiction";
  return "none";
}

function extractErrorMessage(value: unknown, depth = 0, visited = new WeakSet<object>()): string | null {
  if (depth > 5 || value === null || typeof value !== "object") return null;
  if (visited.has(value)) return null;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractErrorMessage(item, depth + 1, visited);
      if (found) return found;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const key of ["error", "errorMessage", "failureReason", "message"] as const) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (isPlainObject(candidate) && typeof candidate.message === "string" && candidate.message.trim()) {
      return candidate.message.trim();
    }
  }
  for (const listKey of ["userErrors", "errors"] as const) {
    const list = obj[listKey];
    if (Array.isArray(list) && list.length > 0) {
      const first = list[0];
      if (typeof first === "string" && first.trim()) return first.trim();
      if (isPlainObject(first) && typeof first.message === "string" && first.message.trim()) {
        return first.message.trim();
      }
    }
  }
  for (const child of Object.values(obj)) {
    if (child !== null && typeof child === "object") {
      const found = extractErrorMessage(child, depth + 1, visited);
      if (found) return found;
    }
  }
  return null;
}

function errorDetail(body: unknown): string {
  const msg = extractErrorMessage(body);
  return msg ? `: ${msg}` : "";
}

export async function listReconciliation(o: ListReconciliationOptions): Promise<ReconciliationListResponse> {
  const params = new URLSearchParams();
  if (o.provider !== undefined) {
    const provider = o.provider.trim();
    if (!(RECONCILIATION_PROVIDERS as readonly string[]).includes(provider)) {
      throw new Error(`--provider must be one of ${RECONCILIATION_PROVIDERS.join(", ")}`);
    }
    params.set("provider", provider);
  }
  if (o.state !== undefined) {
    const state = o.state.trim();
    if (!(RECONCILIATION_STATES as readonly string[]).includes(state)) {
      throw new Error(`--state must be one of ${RECONCILIATION_STATES.join(", ")}`);
    }
    params.set("state", state);
  }
  if (o.limit !== undefined) {
    const rawLimit = String(o.limit).trim();
    const parsed = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIST_LIMIT) {
      throw new Error(`--limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    }
    params.set("limit", String(parsed));
  }
  if (o.cursor !== undefined) {
    const cursor = o.cursor.trim();
    if (!cursor) throw new Error("--cursor must not be empty");
    params.set("cursor", cursor);
  }
  const query = params.toString();
  const url = `${o.apiUrl}/admin/v1/orgs/${o.orgId}/payments/reconciliation${query ? `?${query}` : ""}`;
  let res: Response;
  try {
    res = await o.fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${o.token}`, accept: "application/json" },
    });
  } catch (e) {
    throw new Error(scrub(`${url} did not answer (${(e as Error).message})`, o.token));
  }
  const body = await readJsonBody(res, url, o.token);
  if (!res.ok) throw new Error(scrub(`the engine answered ${res.status}${errorDetail(body)}`, o.token));
  if (Array.isArray(body)) return { items: body as ReconciliationOperation[] };
  if (!isPlainObject(body)) throw new Error(`the engine answered ${res.status} with non-JSON body`);
  if (body.ok === false) throw new Error(scrub(`the engine rejected the reconciliation list (ok=false)${errorDetail(body)}`, o.token));
  return body as ReconciliationListResponse;
}

const NON_TERMINAL_STATES: ReadonlySet<string> = new Set([
  "reconciling",
  "needs_manual_resolution",
  "unknown",
  "sent",
  "pending",
]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isPendingApprovalResponse(value: ReconciliationResolveResponse): value is ReconciliationPendingApprovalResponse {
  return !("resolutionStatus" in value) && (value.status === "pending_approval" || value.status === "approved");
}

export type ExpectedReconciliationIdentity = {
  operationId?: string | null;
  resolution?: string | null;
};

export function parseReconciliationResolveResponse(
  body: unknown,
  httpStatus = 200,
  retryHint?: string,
  expected?: ExpectedReconciliationIdentity,
): ReconciliationResolveResponse {
  const suffix = retryHint ? ` ${retryHint}` : "";
  if (!isPlainObject(body)) {
    throw new Error(`the engine answered ${httpStatus} with non-JSON body.${suffix}`);
  }
  if (body.ok === false) {
    throw new Error(`the engine rejected the reconciliation resolution (ok=false)${errorDetail(body)}.${suffix}`);
  }
  const hasReconWireFields = "resolutionStatus" in body || "resolved" in body;
  if (
    !hasReconWireFields
    && (httpStatus === 202 || body.status === "pending_approval" || body.status === "approved")
  ) {
    if (hasBasicEnvelopeError(body)) {
      throw new Error(`the engine rejected the reconciliation resolution (response contains error)${errorDetail(body)}.${suffix}`);
    }
    if (body.status !== "pending_approval" && body.status !== "approved") {
      throw new Error(`the engine answered HTTP ${httpStatus} without a valid approval status.${suffix}`);
    }
    const approvalId = nonEmptyString(body.approvalId) ?? nonEmptyString(body.requestId);
    if (!approvalId) {
      throw new Error(`the engine answered HTTP ${httpStatus} (${body.status}) without requestId or approvalId.${suffix}`);
    }
    return body as ReconciliationPendingApprovalResponse;
  }

  const envelope = inspectReconciliationEnvelope(body);
  if (envelope === "envelope_error") {
    throw new Error(`the engine rejected the reconciliation resolution (response contains error)${errorDetail(body)}.${suffix}`);
  }
  if (envelope === "contradiction") {
    throw new Error(
      `the engine answered HTTP ${httpStatus} with a contradictory reconciliation response (contradictory execution flag, approval metadata, or status/outcome).${suffix}`,
    );
  }

  const rawState = typeof body.state === "string" ? body.state : null;
  const nonTerminalResolvedState = body.resolved === true && rawState !== null && NON_TERMINAL_STATES.has(rawState);
  const missingOrInvalid: string[] = [];
  if (body.ok !== true) missingOrInvalid.push("ok=true");
  const operationId = isCanonicalNonEmptyString(body.operationId) ? body.operationId : null;
  if (!operationId) missingOrInvalid.push("operationId (non-empty canonical string)");
  if (typeof body.resolution !== "string" || !(RESOLUTIONS as readonly string[]).includes(body.resolution)) {
    missingOrInvalid.push(`resolution (${RESOLUTIONS.join("|")})`);
  }
  if (
    !nonTerminalResolvedState
    && (typeof body.state !== "string" || !(RECONCILIATION_RESULT_STATES as readonly string[]).includes(body.state))
  ) {
    missingOrInvalid.push(`state (${RECONCILIATION_RESULT_STATES.join("|")})`);
  }
  if (
    typeof body.resolutionStatus !== "string"
    || !(RECONCILIATION_RESOLUTION_STATUSES as readonly string[]).includes(body.resolutionStatus)
  ) {
    missingOrInvalid.push(`resolutionStatus (${RECONCILIATION_RESOLUTION_STATUSES.join("|")})`);
  }
  if (typeof body.resolved !== "boolean") missingOrInvalid.push("resolved (boolean)");
  if (
    !("providerStatus" in body)
    || (body.providerStatus !== null && !isCanonicalNonEmptyString(body.providerStatus))
  ) {
    missingOrInvalid.push("providerStatus (non-empty canonical string|null)");
  }
  if (
    !("nextDueAt" in body)
    || (body.nextDueAt !== null && !isValidIsoTimestamp(body.nextDueAt))
  ) {
    missingOrInvalid.push("nextDueAt (ISO-8601 timestamp|null)");
  }
  if ("checkoutReleased" in body && body.checkoutReleased !== undefined && typeof body.checkoutReleased !== "boolean") {
    missingOrInvalid.push("checkoutReleased (boolean)");
  }
  if ("operation" in body && body.operation !== undefined && (typeof body.operation !== "string" || !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, body.operation))) {
    missingOrInvalid.push("operation (canonical reconciliation operation)");
  }
  if ("provider" in body && body.provider !== undefined && (typeof body.provider !== "string" || !KNOWN_RECONCILIATION_PROVIDERS.has(body.provider))) {
    missingOrInvalid.push("provider (canonical lowercase provider)");
  }
  if (missingOrInvalid.length > 0) {
    throw new Error(
      `the engine answered HTTP ${httpStatus} with an invalid reconciliation response (expected ${missingOrInvalid.join(", ")}).${suffix}`,
    );
  }

  const resolution = body.resolution as Resolution;
  const state = body.state as ReconciliationResultState;
  const resolutionStatus = body.resolutionStatus as ReconciliationResolutionStatus;
  const resolved = body.resolved as boolean;
  const providerStatus = body.providerStatus as string | null;
  const nextDueAt = body.nextDueAt as string | null;
  const checkoutReleased = body.checkoutReleased as boolean | undefined;
  const operation = typeof body.operation === "string" ? body.operation : null;
  const provider = typeof body.provider === "string" ? body.provider : null;

  const normalizedProviderStatus = providerStatus === null ? null : providerStatus.toLowerCase();
  const hasNextDueAt = isValidIsoTimestamp(nextDueAt);
  const contradictions: string[] = [];
  const expectedOperationId = nonEmptyString(expected?.operationId);
  const expectedResolution = nonEmptyString(expected?.resolution);
  if (expectedOperationId && operationId !== expectedOperationId) {
    contradictions.push(`operationId=${operationId} does not match requested operationId=${expectedOperationId}`);
  }
  if (expectedResolution && resolution !== expectedResolution) {
    contradictions.push(`resolution=${resolution} does not match requested resolution=${expectedResolution}`);
  }
  if (provider !== null && !KNOWN_RECONCILIATION_PROVIDERS.has(provider)) {
    contradictions.push(`unknown provider=${provider}`);
  }
  if (resolution === "bind_candidate" && (provider === null || !BIND_CANDIDATE_PROVIDERS.has(provider))) {
    contradictions.push(`bind_candidate is only allowed for paypal/braintree (got provider=${provider ?? "missing"})`);
  }
  if (operation !== null) {
    if (!Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, operation)) {
      contradictions.push(`unknown operation=${operation}`);
    } else if (!RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation][resolution]) {
      contradictions.push(`resolution=${resolution} is not allowed for operation=${operation}`);
    } else if (
      provider !== null
      && KNOWN_RECONCILIATION_PROVIDERS.has(provider)
      && !allowedResolutionsForReconciliation(provider, operation).includes(resolution)
    ) {
      contradictions.push(`resolution=${resolution} is not allowed for provider=${provider} operation=${operation}`);
    }
  }
  if (resolved) {
    if (resolutionStatus !== "resolved") contradictions.push(`resolved=true with resolutionStatus=${resolutionStatus}`);
    if (nextDueAt !== null) contradictions.push(`resolved=true with nextDueAt=${nextDueAt}`);
    if (checkoutReleased === false) contradictions.push("resolved=true with checkoutReleased=false");
    const expectedState = RESOLVED_STATE_BY_RESOLUTION[resolution];
    if (state !== expectedState) {
      contradictions.push(`resolved=true with state=${state} (expected ${expectedState} for resolution=${resolution})`);
    }
    if (normalizedProviderStatus === null || normalizedProviderStatus.length === 0) {
      contradictions.push("resolved=true with missing providerStatus");
    } else if (!isAllowedResolvedProviderStatus(resolution, normalizedProviderStatus, operation)) {
      contradictions.push(
        `resolved=true with disallowed providerStatus=${providerStatus} for resolution=${resolution}${operation ? ` (operation=${operation})` : ""}`,
      );
    }
  } else {
    if (resolutionStatus === "resolved") {
      contradictions.push("resolved=false with resolutionStatus=resolved");
    }
    if (state === "confirmed" || state === "refused") {
      contradictions.push(`resolved=false with terminal state=${state}`);
    }
    switch (resolutionStatus) {
      case "ownership_bound_pending":
      case "provider_pending":
        if (state !== "reconciling") {
          contradictions.push(`resolutionStatus=${resolutionStatus} requires state=reconciling (got ${state})`);
        }
        if (!hasNextDueAt) {
          contradictions.push(`resolutionStatus=${resolutionStatus} requires non-null nextDueAt`);
        }
        break;
      case "checkout_release_pending":
        if (state !== "reconciling") {
          contradictions.push(`resolutionStatus=checkout_release_pending requires state=reconciling (got ${state})`);
        }
        if (!hasNextDueAt) {
          contradictions.push("resolutionStatus=checkout_release_pending requires non-null nextDueAt");
        }
        if (checkoutReleased !== false) {
          contradictions.push("resolutionStatus=checkout_release_pending requires checkoutReleased=false");
        }
        break;
      case "provider_failed":
        if (state !== "needs_manual_resolution") {
          contradictions.push(`resolutionStatus=provider_failed requires state=needs_manual_resolution (got ${state})`);
        }
        if (nextDueAt !== null) {
          contradictions.push(`resolutionStatus=provider_failed requires nextDueAt=null (got ${nextDueAt})`);
        }
        break;
      case "local_settlement_pending":
        if (state !== "reconciling" && state !== "needs_manual_resolution") {
          contradictions.push(`resolutionStatus=local_settlement_pending requires state=reconciling|needs_manual_resolution (got ${state})`);
        } else if (state === "reconciling" && !hasNextDueAt) {
          contradictions.push("resolutionStatus=local_settlement_pending with state=reconciling requires non-null nextDueAt");
        } else if (state === "needs_manual_resolution" && nextDueAt !== null) {
          contradictions.push(`resolutionStatus=local_settlement_pending with state=needs_manual_resolution requires nextDueAt=null (got ${nextDueAt})`);
        }
        break;
    }
  }
  if (contradictions.length > 0) {
    throw new Error(
      `the engine answered HTTP ${httpStatus} with a contradictory reconciliation response (${contradictions.join("; ")}).${suffix}`,
    );
  }
  return body as ReconciliationWireResolveResponse;
}

export async function resolveReconciliation(
  o: ResolveReconciliationOptions,
): Promise<{ idempotencyKey: string; httpStatus: number; response: ReconciliationResolveResponse }> {
  const operationId = o.operationId.trim();
  if (!operationId) throw new Error("--operation-id is required");
  if (!(RESOLUTIONS as readonly string[]).includes(o.resolution)) {
    throw new Error(`--resolution must be one of ${RESOLUTIONS.join(", ")}`);
  }
  const resolution = o.resolution as Resolution;
  const providerReferenceId = o.providerReferenceId?.trim() || undefined;
  if (resolution === "bind_candidate" && !providerReferenceId) {
    throw new Error("--provider-reference-id is required when --resolution is bind_candidate");
  }
  const reason = o.reason.trim();
  if (!reason) throw new Error("--reason is required");
  const idempotencyKey = o.idempotencyKey === undefined ? `reconcile-${randomUUID()}` : o.idempotencyKey.trim();
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new Error("--idempotency-key must be 1 to 200 printable ASCII characters without spaces");
  }

  const url = `${o.apiUrl}/admin/v1/orgs/${o.orgId}/payments/reconciliation/${encodeURIComponent(operationId)}/resolve`;
  const retryHint = `Retry with --idempotency-key ${idempotencyKey} to avoid repeating the resolution.`;
  const payload: Record<string, string> = { resolution, reason };
  if (providerReferenceId) payload.providerReferenceId = providerReferenceId;

  let res: Response;
  try {
    res = await o.fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${o.token}`,
        "content-type": "application/json",
        accept: "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new Error(scrub(`${url} did not answer (${(e as Error).message}). ${retryHint}`, o.token));
  }

  const body = await readJsonBody(res, url, o.token, retryHint);
  if (!res.ok) {
    const suffix = res.status >= 500 ? ` ${retryHint}` : "";
    throw new Error(scrub(`the engine answered ${res.status}${errorDetail(body)}${suffix}`, o.token));
  }
  try {
    const parsed = parseReconciliationResolveResponse(body, res.status, retryHint, { operationId, resolution });
    return { idempotencyKey, httpStatus: res.status, response: parsed };
  } catch (e) {
    throw new Error(scrub((e as Error).message, o.token));
  }
}

const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]);
const FOUR_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["CLF", "UYW"]);

function currencyDecimals(code: string): number {
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  if (FOUR_DECIMAL_CURRENCIES.has(code)) return 4;
  return 2;
}

function formatMinorUnits(rawMinor: string, decimals: number): string {
  const negative = rawMinor.startsWith("-");
  const digits = (negative ? rawMinor.slice(1) : rawMinor).replace(/^0+(?=\d)/, "");
  const sign = negative && digits !== "0" ? "-" : "";
  if (decimals === 0) return `${sign}${digits}`;
  const padded = digits.padStart(decimals + 1, "0");
  return `${sign}${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
}

export function formatReconciliationAmount(
  amountMinor: number | string | null | undefined,
  currency: string | null | undefined,
): string | null {
  if (amountMinor === undefined || amountMinor === null) return null;
  const minor = typeof amountMinor === "string" ? amountMinor.trim() : String(amountMinor);
  if (!minor) return null;
  const code = currency?.trim().toUpperCase();
  if (!/^-?\d+$/.test(minor)) return code ? `${minor} ${code}` : minor;
  if (!code) return `${minor} minor`;
  const major = formatMinorUnits(minor, currencyDecimals(code));
  return `${major} ${code} (${minor} minor)`;
}

export function formatReconciliationList(payload: ReconciliationListResponse): string {
  const operations = payload.items ?? payload.operations ?? [];
  const lines: string[] = [
    operations.length
      ? `Unresolved payment operations (${operations.length}):`
      : "No unresolved payment reconciliation operations.",
  ];
  if (payload.counts && payload.counts.unsettledConfirmed !== undefined) {
    const c = payload.counts;
    lines.push(
      `Counts: total=${c.total} reconciling=${c.reconciling} needs_manual_resolution=${c.needsManualResolution} unknown=${c.unknown} unsettled_confirmed=${c.unsettledConfirmed}`,
    );
  }
  if (payload.workerHealth) {
    const parts = [
      payload.workerHealth.backlogCount !== undefined ? `backlogCount=${payload.workerHealth.backlogCount}` : null,
      payload.workerHealth.oldestUnresolvedAt !== undefined
        ? `oldestUnresolvedAt=${payload.workerHealth.oldestUnresolvedAt ?? "none"}`
        : null,
    ].filter(Boolean);
    if (parts.length) lines.push(`Worker health: ${parts.join(" ")}`);
  }
  for (const op of operations) {
    const id = op.operationId ?? op.id ?? op.operationKey ?? "(unknown)";
    const provider = op.provider ?? op.paymentProvider ?? "unknown";
    const kind = op.kind ?? op.operation ?? "operation";
    const state = op.state ?? op.status ?? "unresolved";
    const head = [`- ${id}`, `[${provider}/${kind}]`, `state=${state}`];
    const amount = formatReconciliationAmount(op.amountMinor, op.currency);
    if (amount) head.push(`amount=${amount}`);
    lines.push(head.join(" "));
    const providerRef = op.providerOperationId ?? op.providerReferenceId ?? op.remoteId;
    const refs = [
      op.operationKey && op.operationKey !== id ? `key=${op.operationKey}` : null,
      op.orderNumber !== undefined && op.orderNumber !== null ? `order=#${op.orderNumber}` : null,
      op.orderId ? (op.orderNumber !== undefined && op.orderNumber !== null ? `orderId=${op.orderId}` : `order=${op.orderId}`) : null,
      op.checkoutId ? `checkout=${op.checkoutId}` : null,
      op.refundId ? `refund=${op.refundId}` : null,
      providerRef ? `ref=${providerRef}` : null,
    ].filter(Boolean);
    if (refs.length) lines.push(`  ${refs.join(" ")}`);
    const detail = op.reason ?? op.lastErrorCode;
    if (detail) lines.push(`  reason: ${detail}`);
    const candidates = op.candidates ?? [];
    if (candidates.length) {
      lines.push(`  candidates (${candidates.length}):`);
      for (const c of candidates) {
        const ref = c.id ?? c.providerReferenceId ?? c.remoteId ?? "(unknown)";
        const candidateAmount = formatReconciliationAmount(c.amountMinor, c.currency);
        const parts = [
          `    * ${ref}`,
          c.status ? `status=${c.status}` : null,
          candidateAmount ? `amount=${candidateAmount}` : null,
          c.createdAt ? `at=${c.createdAt}` : null,
          c.correlationTag ? `tag=${c.correlationTag}` : null,
          c.reason ?? c.note ?? null,
        ].filter(Boolean);
        lines.push(parts.join(" "));
      }
    }
  }
  if (typeof payload.nextCursor === "string" && payload.nextCursor.trim()) {
    lines.push(`Next cursor: ${payload.nextCursor.trim()}`);
  }
  return lines.join("\n");
}

const RESOLUTION_STATUS_HEADINGS: Record<ReconciliationResolutionStatus, (id: string) => string> = {
  resolved: (id) => `Resolved payment operation ${id}`,
  ownership_bound_pending: (id) => `Ownership bound for payment operation ${id}: provider settlement pending`,
  provider_pending: (id) => `Reconciling payment operation ${id}: provider settlement pending`,
  provider_failed: (id) => `Provider failed for payment operation ${id}: manual follow-up required`,
  local_settlement_pending: (id) => `Reconciling payment operation ${id}: local settlement pending`,
  checkout_release_pending: (id) => `Reconciling payment operation ${id}: checkout release pending`,
};

export function formatReconciliationResolution(
  result: { idempotencyKey: string; httpStatus?: number; response: ReconciliationResolveResponse },
  fallback: { operationId: string; resolution: string; providerReferenceId?: string },
): string {
  const parsed = parseReconciliationResolveResponse(result.response, result.httpStatus ?? 200, undefined, {
    operationId: fallback.operationId,
    resolution: fallback.resolution,
  });

  if (isPendingApprovalResponse(parsed)) {
    const id = parsed.operationId ?? parsed.operationKey ?? fallback.operationId;
    const resolution = parsed.resolution ?? fallback.resolution;
    const approvalId = parsed.approvalId ?? parsed.requestId;
    return [
      `Approval required for payment operation ${id}`,
      ...(approvalId ? [`Approval ID: ${approvalId}`] : []),
      `Resolution: ${resolution}`,
      `Status: ${parsed.status}`,
      ...(parsed.level !== undefined && parsed.level !== null ? [`Level: ${parsed.level}`] : []),
      ...(parsed.reason ? [`Reason: ${parsed.reason}`] : []),
      ...(parsed.message ? [`Message: ${parsed.message}`] : []),
      ...(parsed.approvals ? [`Approvals: ${parsed.approvals}`] : []),
      `Idempotency key: ${result.idempotencyKey}`,
    ].join("\n");
  }

  const id = parsed.operationId || parsed.operationKey || fallback.operationId;
  const resolution = parsed.resolution || fallback.resolution;
  const ref = parsed.providerReferenceId ?? fallback.providerReferenceId;
  const isFullyResolved =
    parsed.resolved === true && parsed.resolutionStatus === "resolved" && parsed.nextDueAt === null;
  const heading = RESOLUTION_STATUS_HEADINGS[parsed.resolutionStatus](id);

  const actorLabel = isFullyResolved ? "Resolved" : "Updated";
  const lines = [
    heading,
    `Resolution: ${resolution}`,
    `Resolution status: ${parsed.resolutionStatus}`,
    `Resolved: ${parsed.resolved ? "yes" : "no"}`,
    `State: ${parsed.state}`,
    `Provider status: ${parsed.providerStatus ?? "none"}`,
    `Next due at: ${parsed.nextDueAt ?? "none"}`,
    ...(parsed.checkoutReleased === false || parsed.resolutionStatus === "checkout_release_pending"
      ? ["Checkout release: pending (manual or worker release still required)"]
      : []),
    ...(ref ? [`Provider reference: ${ref}`] : []),
    ...(parsed.resolvedBy ? [`${actorLabel} by: ${parsed.resolvedBy}`] : []),
    ...(parsed.resolvedAt ? [`${actorLabel} at: ${parsed.resolvedAt}`] : []),
    `Idempotency key: ${result.idempotencyKey}`,
    ...(parsed.auditId ? [`Audit ID: ${parsed.auditId}`] : []),
    ...(parsed.requestId ? [`Request ID: ${parsed.requestId}`] : []),
  ];
  return lines.join("\n");
}
