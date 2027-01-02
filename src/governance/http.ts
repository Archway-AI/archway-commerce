// What a governed route does with the port's answer, the same for every route: who is asking, the idempotency key, and the response.
import { randomUUIDv7 } from "node:crypto";
import type { Context, Handler } from "hono";
import type { PaymentProviderId } from "../payments/port.ts";
import { isValidIsoTimestamp, validateReconciliationResolveResponse } from "../payments/reconciliation-contract.ts";
import { isStripePublishableKey } from "../shop/settings.ts";
import type { ActionName } from "./actions.ts";
import { credentialOf } from "./auth.ts";
import type { Credential } from "./auth.ts";
import { isFixedSentence } from "./failure.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, GovRequest } from "./port.ts";
import { governed, shownBody } from "./run.ts";
import type { Governed, GovRuntime } from "./run.ts";

type GovernedInput = Parameters<typeof governed>[1];
const routeActions = new WeakMap<Handler, readonly ActionName[]>();

export function governedRouteActions(handler: Handler): readonly ActionName[] | undefined {
  return routeActions.get(handler);
}

/** Propagates a governed route's declared actions onto a thin wrapper that delegates live writes to `target`. */
export function delegateGovernedRoute(handler: Handler, target: Handler): Handler {
  const actions = routeActions.get(target);
  if (actions) routeActions.set(handler, actions);
  return handler;
}

export function governedRoute(rt: GovRuntime, actions: readonly ActionName[], handle: (c: Context, run: (input: GovernedInput) => Promise<Governed>) => Promise<Response>) {
  const handler = (c: Context) => handle(c, (input) => {
    if (!actions.includes(input.action)) throw new Error(`Route planner returned an undeclared action: ${input.action}`);
    return governed(rt, input);
  });
  routeActions.set(handler, actions);
  return handler;
}

/**
 * Who may ask. The shared admin token names no one: it is refused in base mode (Base cannot decide for it) and in standalone mode unless its
 * shop was configured to let it write, and then it is staff. `deciding` is for approving, rejecting and executing: the shared token never does.
 */
export function actorFor(rt: GovRuntime, c: Context, deciding = false): Actor {
  const credential: Credential = credentialOf(c);
  if (credential.sharedToken) {
    if (rt.gov.mode === "base" || rt.gov.mode === "action_ledger") throw new GovernanceError(403, "shared_token_refused", `this server takes its decisions from ${rt.gov.mode === "action_ledger" ? "Action Ledger" : "Base"}: use a person's or an agent's key, not the shared admin token`);
    if (deciding) throw new GovernanceError(403, "shared_token_refused", "the shared admin token never approves, rejects or executes: use a person's key");
    if (!credential.sharedWrites) throw new GovernanceError(403, "shared_token_refused", "the shared admin token only reads here: use a person's or an agent's key to write");
  }
  // A client may ask for more care than policy needs (the MCP server does for every tool that moves money); it can never ask for less.
  const asked = c.req.header("x-archway-approval");
  if (asked === undefined) return credential.actor;
  // Any other value is refused, not ignored: a caller that misspells the hold must not have its request run as if it had asked for none.
  if (asked.toLowerCase() !== "required") throw new GovernanceError(400, "bad_approval_header", "X-Archway-Approval takes one value: required");
  return { ...credential.actor, requireApproval: true };
}

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;

/** The caller's `Idempotency-Key` header, or a fresh key (every call then stands alone). A malformed key is a 400 so a typo cannot silently turn retries into repeats. */
export function idempotencyKeyOf(c: Context): string {
  const given = c.req.header("idempotency-key");
  if (given === undefined) return randomUUIDv7();
  return validateIdempotencyKey(given);
}

export function validateIdempotencyKey(given: string): string {
  if (!IDEMPOTENCY_KEY.test(given)) throw new GovernanceError(400, "bad_idempotency_key", "Idempotency-Key must be 1 to 200 printable characters");
  if (given.startsWith("module-event:")) throw new GovernanceError(400, "bad_idempotency_key", "Idempotency-Key begins with a reserved prefix");
  return given;
}

function visibleParams({ action, params }: GovRequest) {
  if (action === "cm.shop.secret_set") return { name: params.name, ...(params.destination === undefined ? {} : { destination: params.destination }) };
  // The Stripe customer and method references are tokenized, but no reader of the ledger needs them: only the priority is shown.
  if (action === "cm.shipping.managed_wallet_add") return { priority: params.priority };
  if (action === "cm.shop.settings_update") {
    const settings = params.settings as { stripe?: { publishableKey?: string | null } } | undefined;
    const stripe = settings?.stripe;
    if (stripe?.publishableKey != null && !isStripePublishableKey(stripe.publishableKey)) {
      return { ...params, settings: { ...settings, stripe: { ...stripe, publishableKey: "[redacted]" } } };
    }
  }
  return params;
}

const SUMMARY_FINANCIAL_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "partially_paid",
  "authorized",
  "voided",
  "refunded",
  "partially_refunded",
  "pending",
  "expired",
  "unpaid",
  "unknown",
]);

const SUMMARY_SCHEDULE_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "pending",
  "overdue",
  "due",
  "processing",
  "requires_action",
  "declined",
  "failed",
  "voided",
  "cancelled",
  "canceled",
]);

const SUMMARY_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "pending",
  "failed",
  "cancelled",
  "canceled",
  "declined",
  "refused",
  "processing",
  "requires_action",
  "reconciling",
  "needs_manual_resolution",
  "confirmed",
  "paid",
  "partially_paid",
  "captured",
  "settled",
  "authorized",
  "voided",
  "refunded",
  "partially_refunded",
  "expired",
  "submitted_for_settlement",
  "settling",
  "unknown",
]);

const SUMMARY_PROVIDERS: ReadonlySet<string> = new Set<PaymentProviderId | "unknown">([
  "stripe",
  "braintree",
  "adyen",
  "nmi",
  "authorizenet",
  "paypal",
  "unknown",
]);

const SUMMARY_RECONCILIATION_RESOLUTIONS: ReadonlySet<string> = new Set([
  "confirm",
  "refund_or_void",
  "bind_candidate",
  "mark_failed",
]);

const SUMMARY_RECONCILIATION_OPERATIONS: ReadonlySet<string> = new Set([
  "confirm",
  "payment",
  "authorize",
  "chargeMit",
  "capture",
  "order_capture",
  "void",
  "order_void",
  "refund",
  "refund_poll",
  "credit",
  "external_refund",
  "unknown",
]);

const SUMMARY_RECONCILIATION_STATES: ReadonlySet<string> = new Set([
  "confirmed",
  "refused",
  "reconciling",
  "needs_manual_resolution",
  "unknown",
  "sent",
  "pending",
]);

const SUMMARY_RESOLUTION_STATUSES: ReadonlySet<string> = new Set([
  "resolved",
  "ownership_bound_pending",
  "provider_pending",
  "provider_failed",
  "local_settlement_pending",
  "checkout_release_pending",
]);

const SUMMARY_PROVIDER_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "action",
  "processing",
  "authorized",
  "paid",
  "partially_paid",
  "declined",
  "expired",
  "voided",
  "pending",
  "succeeded",
  "failed",
  "completed",
  "refunded",
  "partially_refunded",
  "cancelled",
  "canceled",
  "captured",
  "denied",
  "created",
  "saved",
  "approved",
  "payer_action_required",
  "refused",
  "rejected",
  "error",
  "submitted_for_settlement",
  "settling",
  "settled",
  "processor_declined",
  "gateway_rejected",
  "settlement_declined",
  "settlement_pending",
  "authorizing",
  "authorization_expired",
  "payment_failed",
  "not_found",
  "absent",
  "requires_action",
  "requires_capture",
  "requires_payment_method",
  "requires_confirmation",
  "capturedpendingsettlement",
  "pendingsettlement",
  "settledsuccessfully",
  "pending_settlement",
  "pending_provider",
  "reconciling",
  "queued",
  "in_progress",
  "submitted",
  "unknown",
]);

const SUMMARY_PENDING_LEG_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "processing",
  "queued",
  "in_progress",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "settlement_pending",
  "requires_action",
  "accepted",
  "pending_provider",
]);

const SUMMARY_FAILED_LEG_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "canceled",
  "declined",
  "refused",
  "rejected",
  "denied",
  "error",
  "expired",
]);

const SUMMARY_RESOURCE_KINDS: ReadonlySet<string> = new Set([
  "order",
  "refund",
  "payment",
  "payment_schedule",
  "reconciliation",
]);

const PAYMENT_BODY_KEYS = ["payment", "payments", "capture", "captures", "void", "voids", "transaction", "transactions"] as const;
const REFUND_ID_KEYS = ["id", "refundId", "providerRefundId"] as const;
const PAYMENT_ID_KEYS = ["id", "paymentId", "transactionId", "captureId", "voidId"] as const;

export type OutcomeSummaryResourceKind = "order" | "refund" | "payment" | "payment_schedule" | "reconciliation";

export type OutcomeSummary = {
  httpStatus?: number;
  resourceKind?: OutcomeSummaryResourceKind;
  hasResourceId?: boolean;
  hasScheduleId?: boolean;
  scheduleStatus?: string;
  requestedScheduleMatched?: boolean;
  requestedOrderMatched?: boolean;
  hasApprovalId?: boolean;
  approvalRequired?: boolean;
  financialStatus?: string;
  status?: string;
  refundLegCount?: number;
  pendingLegCount?: number;
  failedLegCount?: number;
  operation?: string;
  provider?: PaymentProviderId | "unknown";
  resolution?: string;
  state?: string;
  resolutionStatus?: string;
  resolved?: boolean;
  providerStatus?: string | null;
  nextDueAt?: string | null;
  checkoutReleased?: boolean;
  contractValid?: boolean;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isCanonicalNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim();

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const hasAnyId = (obj: Record<string, unknown>, keys: readonly string[]): boolean =>
  keys.some((key) => isNonEmptyString(obj[key]));

function normalizedAllowlisted(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== "string") return undefined;
  const norm = value.trim().toLowerCase();
  return allowed.has(norm) ? norm : undefined;
}

function exactAllowlisted(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function isNonEmptyErrorValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function hasErrorListValue(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isNonEmptyErrorValue(value);
}

function hasBodyError(body: Record<string, unknown>, includeDetailedMessages = false): boolean {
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
    if (obj.ok === false || obj.success === false || obj.applied === false) return true;
    if (isNonEmptyErrorValue(obj.error)) return true;
    if (hasErrorListValue(obj.errors)) return true;
    if (hasErrorListValue(obj.userErrors)) return true;
    if (includeDetailedMessages) {
      if (isNonEmptyErrorValue(obj.errorMessage)) return true;
      if (isNonEmptyErrorValue(obj.failureReason)) return true;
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

/**
 * Strictly allowlists safe, non-PII execution summary fields (closed enums, booleans, bounded integers, and ISO-8601 UTC timestamps).
 * Strips every other property so raw strings, emails, notes, addresses, or once-only secrets can never pass through.
 */
export function sanitizeOutcomeSummary(value: unknown): OutcomeSummary | undefined {
  if (!isPlainObject(value)) return undefined;
  const summary: OutcomeSummary = {};

  if (typeof value.httpStatus === "number" && Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) {
    summary.httpStatus = value.httpStatus;
  }
  const resourceKind = normalizedAllowlisted(value.resourceKind, SUMMARY_RESOURCE_KINDS);
  if (resourceKind !== undefined) {
    summary.resourceKind = resourceKind as OutcomeSummaryResourceKind;
  }
  if (typeof value.hasResourceId === "boolean") {
    summary.hasResourceId = value.hasResourceId;
  }
  if (typeof value.hasScheduleId === "boolean") {
    summary.hasScheduleId = value.hasScheduleId;
  }
  const scheduleStatus = normalizedAllowlisted(value.scheduleStatus, SUMMARY_SCHEDULE_STATUSES);
  if (scheduleStatus !== undefined) {
    summary.scheduleStatus = scheduleStatus;
  }
  if (typeof value.requestedScheduleMatched === "boolean") {
    summary.requestedScheduleMatched = value.requestedScheduleMatched;
  }
  if (typeof value.requestedOrderMatched === "boolean") {
    summary.requestedOrderMatched = value.requestedOrderMatched;
  }
  if (typeof value.hasApprovalId === "boolean") {
    summary.hasApprovalId = value.hasApprovalId;
  }
  if (typeof value.approvalRequired === "boolean") {
    summary.approvalRequired = value.approvalRequired;
  }
  const financialStatus = normalizedAllowlisted(value.financialStatus, SUMMARY_FINANCIAL_STATUSES);
  if (financialStatus !== undefined) {
    summary.financialStatus = financialStatus;
  }
  const status = normalizedAllowlisted(value.status, SUMMARY_STATUSES);
  if (status !== undefined) {
    summary.status = status;
  }
  if (isNonNegativeInt(value.refundLegCount)) {
    summary.refundLegCount = value.refundLegCount;
  }
  if (isNonNegativeInt(value.pendingLegCount)) {
    summary.pendingLegCount = value.pendingLegCount;
  }
  if (isNonNegativeInt(value.failedLegCount)) {
    summary.failedLegCount = value.failedLegCount;
  }
  const operation = exactAllowlisted(value.operation, SUMMARY_RECONCILIATION_OPERATIONS);
  if (operation !== undefined) {
    summary.operation = operation;
  }
  const provider = exactAllowlisted(value.provider, SUMMARY_PROVIDERS);
  if (provider !== undefined) {
    summary.provider = provider as PaymentProviderId | "unknown";
  }
  const resolution = exactAllowlisted(value.resolution, SUMMARY_RECONCILIATION_RESOLUTIONS);
  if (resolution !== undefined) {
    summary.resolution = resolution;
  }
  const state = exactAllowlisted(value.state, SUMMARY_RECONCILIATION_STATES);
  if (state !== undefined) {
    summary.state = state;
  }
  const resolutionStatus = exactAllowlisted(value.resolutionStatus, SUMMARY_RESOLUTION_STATUSES);
  if (resolutionStatus !== undefined) {
    summary.resolutionStatus = resolutionStatus;
  }
  if (typeof value.resolved === "boolean") {
    summary.resolved = value.resolved;
  }
  if (value.providerStatus === null) {
    summary.providerStatus = null;
  } else if (isCanonicalNonEmptyString(value.providerStatus)) {
    const providerStatus = normalizedAllowlisted(value.providerStatus, SUMMARY_PROVIDER_STATUSES);
    if (providerStatus !== undefined) {
      summary.providerStatus = providerStatus;
    }
  }
  if (value.nextDueAt === null) {
    summary.nextDueAt = null;
  } else if (isValidIsoTimestamp(value.nextDueAt)) {
    summary.nextDueAt = value.nextDueAt;
  }
  if (typeof value.checkoutReleased === "boolean") {
    summary.checkoutReleased = value.checkoutReleased;
  }
  if (typeof value.contractValid === "boolean") {
    summary.contractValid = value.contractValid;
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

function hasPaymentResourceIds(body: Record<string, unknown>): boolean {
  let sawEntity = false;
  for (const key of PAYMENT_BODY_KEYS) {
    if (!(key in body)) continue;
    const val = body[key];
    if (Array.isArray(val)) {
      if (val.length === 0) return false;
      for (const item of val) {
        if (!isPlainObject(item) || !hasAnyId(item, PAYMENT_ID_KEYS)) return false;
        sawEntity = true;
      }
    } else if (isPlainObject(val)) {
      if (!hasAnyId(val, PAYMENT_ID_KEYS)) return false;
      sawEntity = true;
    } else {
      return false;
    }
  }
  return sawEntity;
}

function firstPaymentEntity(body: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ["payment", "capture", "void", "transaction"] as const) {
    const val = body[key];
    if (isPlainObject(val)) return val;
  }
  return undefined;
}

function refundEntityIdOf(obj: Record<string, unknown>): string | null {
  if ("refundId" in obj) {
    return isNonEmptyString(obj.refundId) ? obj.refundId.trim() : null;
  }
  for (const key of REFUND_ID_KEYS) {
    if (isNonEmptyString(obj[key])) return obj[key].trim();
  }
  return null;
}

type RefundLegAnalysis = {
  present: boolean;
  legsHaveIds: boolean;
  refundLegCount: number;
  pendingLegCount: number;
  failedLegCount: number;
  otherLegCount: number;
  missingDeclaredCount: number;
  hasDuplicateLegId: boolean;
  hasContradictoryLegStatus: boolean;
  hasMalformedLegs: boolean;
};

function analyzeRefundLegs(body: Record<string, unknown>, refund: Record<string, unknown> | undefined): RefundLegAnalysis {
  const declaredSources: unknown[] = [];
  if ("refundIds" in body) declaredSources.push(body.refundIds);
  if (refund && "refundIds" in refund) declaredSources.push(refund.refundIds);

  const legSources: unknown[] = [];
  if ("legs" in body) legSources.push(body.legs);
  if (refund && "legs" in refund) legSources.push(refund.legs);
  if ("refunds" in body) legSources.push(body.refunds);

  if (declaredSources.length === 0 && legSources.length === 0) {
    return {
      present: false,
      legsHaveIds: true,
      refundLegCount: 0,
      pendingLegCount: 0,
      failedLegCount: 0,
      otherLegCount: 0,
      missingDeclaredCount: 0,
      hasDuplicateLegId: false,
      hasContradictoryLegStatus: false,
      hasMalformedLegs: false,
    };
  }

  let hasMalformedLegs = false;
  let legsHaveIds = true;
  const declaredIds = new Set<string>();
  const declaredSets: Set<string>[] = [];

  for (const rawIds of declaredSources) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      hasMalformedLegs = true;
      continue;
    }
    const perSource = new Set<string>();
    for (const item of rawIds) {
      if (!isNonEmptyString(item)) {
        hasMalformedLegs = true;
        continue;
      }
      const trimmed = item.trim();
      if (perSource.has(trimmed)) {
        hasMalformedLegs = true;
      }
      perSource.add(trimmed);
      declaredIds.add(trimmed);
    }
    declaredSets.push(perSource);
  }
  if (declaredSets.length > 1) {
    const first = declaredSets[0];
    for (let i = 1; i < declaredSets.length; i++) {
      if (declaredSets[i].size !== first.size || [...first].some((id) => !declaredSets[i].has(id))) {
        hasMalformedLegs = true;
      }
    }
  }

  const legLists: unknown[][] = [];
  for (const rawList of legSources) {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      hasMalformedLegs = true;
      legsHaveIds = false;
      continue;
    }
    legLists.push(rawList);
  }

  let hasDuplicateLegId = false;
  let hasContradictoryLegStatus = false;
  const statusesById = new Map<string, Set<string | null>>();
  const perListIds: Set<string>[] = [];
  const anonymousLegStatuses: (string | null)[] = [];

  for (const list of legLists) {
    const seenInList = new Set<string>();
    for (const leg of list) {
      if (!isPlainObject(leg)) {
        hasMalformedLegs = true;
        legsHaveIds = false;
        anonymousLegStatuses.push(null);
        continue;
      }
      const id = refundEntityIdOf(leg);
      const legStatus = typeof leg.status === "string" && leg.status.trim() ? leg.status.trim().toLowerCase() : null;
      if (!id) {
        hasMalformedLegs = true;
        legsHaveIds = false;
        anonymousLegStatuses.push(legStatus);
        continue;
      }
      if (seenInList.has(id)) {
        hasDuplicateLegId = true;
      }
      seenInList.add(id);
      let seenStatuses = statusesById.get(id);
      if (!seenStatuses) {
        seenStatuses = new Set<string | null>();
        statusesById.set(id, seenStatuses);
      }
      seenStatuses.add(legStatus);
    }
    perListIds.push(seenInList);
  }

  if (perListIds.length > 1) {
    const first = perListIds[0];
    for (let i = 1; i < perListIds.length; i++) {
      if (perListIds[i].size !== first.size || [...first].some((id) => !perListIds[i].has(id))) {
        hasMalformedLegs = true;
      }
    }
  }

  let pendingLegCount = 0;
  let failedLegCount = 0;
  let otherLegCount = 0;

  for (const seenStatuses of statusesById.values()) {
    if (seenStatuses.size > 1) hasContradictoryLegStatus = true;
    const values = [...seenStatuses];
    if (values.some((st) => st !== null && SUMMARY_FAILED_LEG_STATUSES.has(st))) {
      failedLegCount++;
    } else if (values.some((st) => st !== null && SUMMARY_PENDING_LEG_STATUSES.has(st))) {
      pendingLegCount++;
    } else if (values.length === 1 && values[0] === "succeeded") {
      continue;
    } else {
      otherLegCount++;
    }
  }

  for (const legStatus of anonymousLegStatuses) {
    if (legStatus !== null && SUMMARY_FAILED_LEG_STATUSES.has(legStatus)) failedLegCount++;
    else if (legStatus !== null && SUMMARY_PENDING_LEG_STATUSES.has(legStatus)) pendingLegCount++;
    else otherLegCount++;
  }

  let missingDeclaredCount = 0;
  if (declaredIds.size > 0) {
    if (legLists.length > 0) {
      for (const id of declaredIds) {
        if (!perListIds.every((ids) => ids.has(id))) {
          missingDeclaredCount++;
        }
      }
      for (const ids of perListIds) {
        for (const id of ids) {
          if (!declaredIds.has(id)) {
            hasMalformedLegs = true;
          }
        }
      }
    } else {
      const topRefundId = refund ? refundEntityIdOf(refund) : null;
      for (const id of declaredIds) {
        if (id !== topRefundId) missingDeclaredCount++;
      }
    }
  }

  const allDistinctIds = new Set<string>([...declaredIds, ...statusesById.keys()]);
  const refundLegCount = allDistinctIds.size + anonymousLegStatuses.length;

  return {
    present: true,
    legsHaveIds,
    refundLegCount,
    pendingLegCount,
    failedLegCount,
    otherLegCount,
    missingDeclaredCount,
    hasDuplicateLegId,
    hasContradictoryLegStatus,
    hasMalformedLegs,
  };
}

const BALANCE_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  "data",
  "result",
  "payload",
  "response",
  "body",
  "detail",
  "outcome",
  "collection",
  "balanceCollection",
  "paymentCollection",
  "payment",
]);

const BALANCE_RECURSIVE_ENVELOPE_KEYS = [
  "data",
  "result",
  "payload",
  "response",
  "body",
  "detail",
] as const;

const BALANCE_NON_WRAPPER_CHILD_KEYS: ReadonlySet<string> = new Set([
  "order",
  "orders",
  "schedule",
  "paymentSchedule",
  "schedules",
  "paymentSchedules",
  "error",
  "errors",
  "userErrors",
]);

const BALANCE_COLLECTION_STATUS_KEYS = [
  "outcome",
  "status",
  "state",
  "collectionStatus",
  "paymentStatus",
] as const;

const BALANCE_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "error",
  "refused",
  "rejected",
  "denied",
  "canceled",
  "cancelled",
  "expired",
  "provider_failed",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
  "payment_failed",
]);

const BALANCE_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "processing",
  "pending",
  "requires_action",
  "requires_confirmation",
  "requires_capture",
  "requires_payment_method",
  "authorized",
  "open",
  "scheduled",
  "due",
  "unpaid",
  "queued",
  "reconciling",
  "accepted",
  "in_progress",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "settlement_pending",
  "authorizing",
  "pending_provider",
  "pending_settlement",
  "pendingsettlement",
  "capturedpendingsettlement",
  "pending_approval",
  "needs_manual_resolution",
  "ownership_bound_pending",
  "provider_pending",
  "local_settlement_pending",
  "checkout_release_pending",
  "action",
]);

const BALANCE_ORDER_FAILED_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "refused",
  "rejected",
  "denied",
  "expired",
  "provider_failed",
]);

const BALANCE_ORDER_PAID_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "partially_paid",
]);

const SUMMARY_REFUSED_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "refused",
  "cancelled",
  "canceled",
  "expired",
]);

const SUMMARY_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "processing",
  "requires_action",
  "reconciling",
  "needs_manual_resolution",
  "submitted_for_settlement",
  "settling",
]);

function balanceContainersOf(root: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const visited = new WeakSet<object>();
  const walk = (obj: Record<string, unknown>, depth: number) => {
    if (depth > 4 || visited.has(obj)) return;
    visited.add(obj);
    containers.push(obj);
    for (const key of BALANCE_WRAPPER_KEYS) {
      const child = obj[key];
      if (isPlainObject(child)) walk(child, depth + 1);
    }
    for (const listKey of ["payments", "transactions"] as const) {
      const list = obj[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (isPlainObject(item)) walk(item, depth + 1);
      }
    }
    for (const key of BALANCE_RECURSIVE_ENVELOPE_KEYS) {
      const wrapped = obj[key];
      if (!isPlainObject(wrapped)) continue;
      for (const [subKey, subVal] of Object.entries(wrapped)) {
        if (!BALANCE_NON_WRAPPER_CHILD_KEYS.has(subKey) && isPlainObject(subVal)) {
          walk(subVal, depth + 1);
        }
      }
    }
  };
  walk(root, 0);
  return containers;
}

function hasUnknownFlag(root: Record<string, unknown>): boolean {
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
    if (obj.unknown === true) return true;
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object" && walk(child, depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

const BALANCE_APPROVAL_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "pending_approval",
  "needs_approval",
  "required",
]);

const ORDER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_GID_UUID_RE = /^gid:\/\/(?:shopify|archway)\/Order\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?.*)?$/i;
const ORDER_GID_NUM_RE = /^gid:\/\/(?:shopify|archway)\/Order\/(\d+)(?:\?.*)?$/i;
const ORDER_NUMBER_RE = /^#?(\d+)$/;
const ORDER_NAME_NUMBER_RE = /^(?:order\s*)?#?(\d+)$/i;

type ApprovalMetadata = {
  needsApproval: boolean;
  hasApprovalId: boolean;
  approvalRequired: boolean;
  approvalId: string | null;
};

function extractBalanceApprovalMetadata(root: Record<string, unknown>): ApprovalMetadata {
  let hasApprovalId = false;
  let approvalRequired = false;
  let approvalId: string | null = null;
  for (const c of balanceContainersOf(root)) {
    if (isNonEmptyString(c.approvalId)) {
      hasApprovalId = true;
      if (!approvalId) approvalId = c.approvalId.trim();
    }
    if (c.approvalRequired === true || c.requiresApproval === true) {
      approvalRequired = true;
    }
    for (const key of BALANCE_COLLECTION_STATUS_KEYS) {
      const raw = c[key];
      if (typeof raw === "string" && raw.trim().toLowerCase() === "needs_approval") {
        approvalRequired = true;
      }
    }
    if (isPlainObject(c.approval)) {
      const aid = isNonEmptyString(c.approval.id)
        ? c.approval.id.trim()
        : isNonEmptyString(c.approval.approvalId)
          ? c.approval.approvalId.trim()
          : null;
      if (aid) {
        hasApprovalId = true;
        if (!approvalId) approvalId = aid;
      }
      if (
        c.approval.required === true
        || c.approval.approvalRequired === true
        || c.approval.requiresApproval === true
      ) {
        approvalRequired = true;
      }
      const aStatus = typeof c.approval.status === "string" ? c.approval.status.trim().toLowerCase() : null;
      if (aStatus && BALANCE_APPROVAL_PENDING_STATUSES.has(aStatus)) {
        approvalRequired = true;
      }
    }
  }
  const needsApproval = hasApprovalId || approvalRequired;
  return { needsApproval, hasApprovalId, approvalRequired: needsApproval, approvalId };
}

type ParsedOrderIdentityRef =
  | { kind: "uuid"; value: string }
  | { kind: "number"; value: string }
  | { kind: "opaque"; value: string };

function normalizeDigits(raw: string): string {
  return raw.replace(/^0+(?=\d)/, "");
}

function parseOrderIdentityRef(raw: unknown): ParsedOrderIdentityRef | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return { kind: "number", value: String(raw) };
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ORDER_UUID_RE.test(trimmed)) return { kind: "uuid", value: trimmed.toLowerCase() };
  const gidUuid = ORDER_GID_UUID_RE.exec(trimmed);
  if (gidUuid) return { kind: "uuid", value: gidUuid[1]!.toLowerCase() };
  const gidNum = ORDER_GID_NUM_RE.exec(trimmed);
  if (gidNum) return { kind: "number", value: normalizeDigits(gidNum[1]!) };
  const num = ORDER_NUMBER_RE.exec(trimmed);
  if (num) return { kind: "number", value: normalizeDigits(num[1]!) };
  return { kind: "opaque", value: trimmed };
}

function parseOrderNumberValue(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const gidNum = ORDER_GID_NUM_RE.exec(trimmed);
  if (gidNum) return normalizeDigits(gidNum[1]!);
  const num = ORDER_NUMBER_RE.exec(trimmed);
  if (num) return normalizeDigits(num[1]!);
  return null;
}

function analyzeBalanceOrderIdentity(
  containers: readonly Record<string, unknown>[],
  orders: readonly Record<string, unknown>[],
  scheduleObjects: readonly Record<string, unknown>[],
  requestedOrderIdOrNumber: string | null,
): { ok: boolean; reason?: string } {
  const returnedUuids = new Set<string>();
  const returnedOpaqueIds = new Set<string>();
  const returnedNumbers = new Set<string>();
  let hasInvalidField = false;

  const recordIdValue = (val: unknown) => {
    const parsed = parseOrderIdentityRef(val);
    if (!parsed) {
      hasInvalidField = true;
      return;
    }
    if (parsed.kind === "uuid") returnedUuids.add(parsed.value);
    else if (parsed.kind === "number") returnedNumbers.add(parsed.value);
    else returnedOpaqueIds.add(parsed.value);
  };

  const recordNumberValue = (val: unknown) => {
    const num = parseOrderNumberValue(val);
    if (num === null) {
      hasInvalidField = true;
      return;
    }
    returnedNumbers.add(num);
  };

  for (const c of containers) {
    if ("orderId" in c && c.orderId !== undefined && c.orderId !== null) recordIdValue(c.orderId);
    if ("orderGid" in c && c.orderGid !== undefined && c.orderGid !== null) recordIdValue(c.orderGid);
    if ("orderNumber" in c && c.orderNumber !== undefined && c.orderNumber !== null) recordNumberValue(c.orderNumber);
  }

  for (const order of orders) {
    if ("id" in order && order.id !== undefined && order.id !== null) recordIdValue(order.id);
    if ("orderId" in order && order.orderId !== undefined && order.orderId !== null) recordIdValue(order.orderId);
    if ("gid" in order && order.gid !== undefined && order.gid !== null) recordIdValue(order.gid);
    if ("orderNumber" in order && order.orderNumber !== undefined && order.orderNumber !== null) recordNumberValue(order.orderNumber);
    if ("number" in order && order.number !== undefined && order.number !== null) recordNumberValue(order.number);
    if ("name" in order && order.name !== undefined && order.name !== null) {
      if (typeof order.name !== "string" || !order.name.trim()) {
        hasInvalidField = true;
      } else {
        const m = ORDER_NAME_NUMBER_RE.exec(order.name.trim());
        if (m) returnedNumbers.add(normalizeDigits(m[1]!));
      }
    }
  }

  for (const sched of scheduleObjects) {
    if ("orderId" in sched && sched.orderId !== undefined && sched.orderId !== null) recordIdValue(sched.orderId);
    if ("orderGid" in sched && sched.orderGid !== undefined && sched.orderGid !== null) recordIdValue(sched.orderGid);
    if ("orderNumber" in sched && sched.orderNumber !== undefined && sched.orderNumber !== null) recordNumberValue(sched.orderNumber);
  }

  if (hasInvalidField) return { ok: false, reason: "invalid order identifier in response" };
  if (returnedUuids.size > 1) return { ok: false, reason: "contradictory order UUIDs in response" };
  if (returnedOpaqueIds.size > 1) return { ok: false, reason: "contradictory order IDs in response" };
  if (returnedUuids.size > 0 && returnedOpaqueIds.size > 0) {
    return { ok: false, reason: "contradictory order identifier formats in response" };
  }
  if (returnedNumbers.size > 1) return { ok: false, reason: "contradictory order numbers in response" };

  if (requestedOrderIdOrNumber !== null) {
    const req = parseOrderIdentityRef(requestedOrderIdOrNumber);
    if (!req) return { ok: false, reason: "invalid requested order identifier" };
    if (req.kind === "uuid") {
      if (returnedOpaqueIds.size > 0) {
        return { ok: false, reason: "returned order id is not a UUID matching requested idOrNumber" };
      }
      if (returnedUuids.size !== 1 || !returnedUuids.has(req.value)) {
        return { ok: false, reason: "returned order UUID does not match requested idOrNumber" };
      }
    } else if (req.kind === "number") {
      if (returnedNumbers.size !== 1 || !returnedNumbers.has(req.value)) {
        return { ok: false, reason: "returned order number does not match requested idOrNumber" };
      }
    } else {
      if (returnedOpaqueIds.size !== 1 || !returnedOpaqueIds.has(req.value)) {
        return { ok: false, reason: "returned order id does not match requested idOrNumber" };
      }
    }
  }

  return { ok: true };
}

type ScheduleAnalysis = {
  present: boolean;
  hasScheduleId: boolean;
  scheduleStatus?: string;
  requestedScheduleMatched: boolean;
  hasContradiction: boolean;
  targetScheduleHasFailure: boolean;
  scheduleObjects: Record<string, unknown>[];
};

function scheduleEntryIdOf(obj: Record<string, unknown>): { id: string | null; conflicting: boolean } {
  const hasIdKey = "id" in obj;
  const hasScheduleIdKey = "scheduleId" in obj;
  const idVal = hasIdKey && isNonEmptyString(obj.id) ? obj.id.trim() : null;
  const schedVal = hasScheduleIdKey && isNonEmptyString(obj.scheduleId) ? obj.scheduleId.trim() : null;
  if (hasIdKey && idVal === null) return { id: null, conflicting: true };
  if (hasScheduleIdKey && schedVal === null) return { id: null, conflicting: true };
  if (idVal !== null && schedVal !== null && idVal !== schedVal) return { id: null, conflicting: true };
  return { id: idVal ?? schedVal, conflicting: false };
}

function analyzePaymentSchedulesFromHolders(
  containers: readonly Record<string, unknown>[],
  orders: readonly Record<string, unknown>[],
  requestedScheduleId: string | null,
  forcedFailed: boolean,
): ScheduleAnalysis {
  const holders: Record<string, unknown>[] = [];
  const seenHolders = new WeakSet<object>();
  for (const h of [...containers, ...orders]) {
    if (seenHolders.has(h)) continue;
    seenHolders.add(h);
    holders.push(h);
  }

  let present = false;
  let hasContradiction = false;
  const explicitTopScheduleIds = new Set<string>();
  const singularEntries: { id: string; status: string | null }[] = [];
  const arrayLists: { ids: Set<string> }[] = [];
  const statusesById = new Map<string, Set<string | null>>();
  const visitedArrays = new WeakSet<object>();
  const scheduleObjects: Record<string, unknown>[] = [];
  const visitedScheduleObjects = new WeakSet<object>();

  const recordScheduleObj = (obj: Record<string, unknown>) => {
    if (visitedScheduleObjects.has(obj)) return;
    visitedScheduleObjects.add(obj);
    scheduleObjects.push(obj);
  };

  const recordStatus = (id: string, status: string | null) => {
    let seen = statusesById.get(id);
    if (!seen) {
      seen = new Set<string | null>();
      statusesById.set(id, seen);
    }
    seen.add(status);
  };

  for (const c of containers) {
    if ("scheduleId" in c && c.scheduleId !== undefined && c.scheduleId !== null) {
      if (!isNonEmptyString(c.scheduleId)) {
        hasContradiction = true;
      } else {
        explicitTopScheduleIds.add(c.scheduleId.trim());
      }
    }
  }

  for (const holder of holders) {
    for (const key of ["schedule", "paymentSchedule"] as const) {
      if (!(key in holder)) continue;
      present = true;
      const raw = holder[key];
      if (!isPlainObject(raw)) {
        hasContradiction = true;
        continue;
      }
      recordScheduleObj(raw);
      const { id, conflicting } = scheduleEntryIdOf(raw);
      const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim().toLowerCase() : null;
      if (conflicting || !id) {
        hasContradiction = true;
        continue;
      }
      singularEntries.push({ id, status });
      recordStatus(id, status);
    }

    for (const key of ["schedules", "paymentSchedules"] as const) {
      if (!(key in holder)) continue;
      present = true;
      const raw = holder[key];
      if (!Array.isArray(raw) || raw.length === 0) {
        hasContradiction = true;
        continue;
      }
      if (visitedArrays.has(raw)) continue;
      visitedArrays.add(raw);
      const seenInList = new Set<string>();
      for (const item of raw) {
        if (!isPlainObject(item)) {
          hasContradiction = true;
          continue;
        }
        recordScheduleObj(item);
        const { id, conflicting } = scheduleEntryIdOf(item);
        const status = typeof item.status === "string" && item.status.trim() ? item.status.trim().toLowerCase() : null;
        if (conflicting || !id) {
          hasContradiction = true;
          continue;
        }
        if (seenInList.has(id)) {
          hasContradiction = true;
        }
        seenInList.add(id);
        recordStatus(id, status);
      }
      arrayLists.push({ ids: seenInList });
    }
  }

  if (!present) {
    return {
      present: false,
      hasScheduleId: false,
      requestedScheduleMatched: false,
      hasContradiction: false,
      targetScheduleHasFailure: false,
      scheduleObjects,
    };
  }

  if (explicitTopScheduleIds.size > 1) hasContradiction = true;
  const explicitTopScheduleId = explicitTopScheduleIds.size === 1 ? [...explicitTopScheduleIds][0]! : null;

  for (const statuses of statusesById.values()) {
    if (statuses.size > 1) hasContradiction = true;
  }
  let singularId: string | null = null;
  if (singularEntries.length > 0) {
    singularId = singularEntries[0].id;
    for (let i = 1; i < singularEntries.length; i++) {
      if (singularEntries[i].id !== singularId || singularEntries[i].status !== singularEntries[0].status) {
        hasContradiction = true;
      }
    }
  }
  if (explicitTopScheduleId !== null && singularId !== null && explicitTopScheduleId !== singularId) {
    hasContradiction = true;
  }
  if (singularId !== null && arrayLists.length > 0) {
    for (const list of arrayLists) {
      if (!list.ids.has(singularId)) {
        hasContradiction = true;
      }
    }
  }
  if (requestedScheduleId !== null && arrayLists.length > 0) {
    for (const list of arrayLists) {
      if (!list.ids.has(requestedScheduleId)) {
        hasContradiction = true;
      }
    }
  }

  const singleStatusOf = (id: string): string | null => {
    const set = statusesById.get(id);
    if (!set || set.size !== 1) return null;
    return [...set][0] ?? null;
  };

  let targetId: string | null = null;
  if (requestedScheduleId !== null) {
    targetId = statusesById.has(requestedScheduleId) ? requestedScheduleId : singularId;
  } else if (singularId !== null) {
    targetId = singularId;
  } else if (statusesById.size === 1) {
    targetId = [...statusesById.keys()][0] ?? null;
  }

  const targetStatuses = targetId !== null ? statusesById.get(targetId) : undefined;
  const targetScheduleHasFailure = Boolean(
    targetStatuses && [...targetStatuses].some((st) => st !== null && BALANCE_FAILURE_STATUSES.has(st)),
  );

  const targetStatus = targetId !== null ? singleStatusOf(targetId) : null;
  const scheduleStatus = !hasContradiction && targetStatus !== null
    ? normalizedAllowlisted(targetStatus, SUMMARY_SCHEDULE_STATUSES)
    : undefined;
  const hasScheduleId = !hasContradiction && targetId !== null;

  let requestedScheduleMatched = false;
  if (!forcedFailed && !hasContradiction && statusesById.size > 0) {
    if (requestedScheduleId !== null) {
      const singularMatches = singularId === null || singularId === requestedScheduleId;
      const topMatches = explicitTopScheduleId === null || explicitTopScheduleId === requestedScheduleId;
      const reqStatus = singleStatusOf(requestedScheduleId);
      requestedScheduleMatched = singularMatches && topMatches && reqStatus === "paid";
    } else if (singularId !== null) {
      requestedScheduleMatched = singleStatusOf(singularId) === "paid";
    } else if (statusesById.size === 1) {
      const onlyId = [...statusesById.keys()][0]!;
      const topMatches = explicitTopScheduleId === null || explicitTopScheduleId === onlyId;
      requestedScheduleMatched = topMatches && singleStatusOf(onlyId) === "paid";
    }
  }

  return {
    present: true,
    hasScheduleId,
    ...(scheduleStatus !== undefined ? { scheduleStatus } : {}),
    requestedScheduleMatched,
    hasContradiction,
    targetScheduleHasFailure,
    scheduleObjects,
  };
}

function populateCollectBalanceSummary(
  summary: OutcomeSummary,
  body: Record<string, unknown>,
  requestedScheduleId: string | null,
  requestedOrderIdOrNumber: string | null,
): void {
  const httpStatus = summary.httpStatus;
  if (httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300)) {
    const approvalMeta = extractBalanceApprovalMetadata(body);
    if (approvalMeta.needsApproval) {
      if (approvalMeta.hasApprovalId) summary.hasApprovalId = true;
      summary.approvalRequired = true;
      summary.requestedScheduleMatched = false;
      summary.requestedOrderMatched = false;
      return;
    }
  }

  const envelopeFailed = hasBodyError(body, true);
  const unknownFlag = hasUnknownFlag(body);
  const containers = balanceContainersOf(body);

  let embeddedHttpRefused = false;
  let embeddedHttpPending = false;
  let embeddedHttpUncertain = false;
  let hasInvalidCollectionStatus = false;

  const observedOutcomes = new Set<string>();
  const failureStatuses = new Set<string>();
  const pendingStatuses = new Set<string>();
  const otherStatuses = new Set<string>();
  let sawPaidStatus = false;
  let sawSucceededStatus = false;

  for (const c of containers) {
    if (typeof c.status === "number") {
      if (c.status >= 500 || c.status === 408) embeddedHttpUncertain = true;
      else if (c.status >= 400) embeddedHttpRefused = true;
      else if (c.status === 202) embeddedHttpPending = true;
      else if (c === body && !("body" in c)) hasInvalidCollectionStatus = true;
      else if (c.status < 200 || c.status >= 300) embeddedHttpRefused = true;
    }
    for (const key of BALANCE_COLLECTION_STATUS_KEYS) {
      if (!(key in c) || c[key] === undefined) continue;
      if (key === "outcome" && isPlainObject(c[key])) continue;
      if (key === "status" && typeof c[key] === "number") continue;
      if (typeof c[key] !== "string" || !c[key].trim()) {
        hasInvalidCollectionStatus = true;
        continue;
      }
      const val = c[key].trim().toLowerCase();
      if (key === "outcome") observedOutcomes.add(val);
      if (BALANCE_FAILURE_STATUSES.has(val)) {
        failureStatuses.add(val);
      } else if (BALANCE_PENDING_STATUSES.has(val)) {
        pendingStatuses.add(val);
      } else if (val === "paid") {
        sawPaidStatus = true;
      } else if (val === "succeeded") {
        sawSucceededStatus = true;
      } else {
        otherStatuses.add(val);
      }
    }
  }

  const orders: Record<string, unknown>[] = [];
  const visitedOrders = new WeakSet<object>();
  let hasOrderKey = false;
  let hasInvalidOrder = false;
  let hasFailedOrderStatus = false;
  let hasUnknownOrderStatus = false;
  let hasInvalidFinancialStatus = false;
  const financialStatuses = new Set<string>();

  for (const c of containers) {
    if ("order" in c) {
      hasOrderKey = true;
      if (!isPlainObject(c.order)) {
        hasInvalidOrder = true;
      } else if (!visitedOrders.has(c.order)) {
        visitedOrders.add(c.order);
        orders.push(c.order);
      }
    }
    if ("orders" in c && c.orders !== undefined) {
      hasOrderKey = true;
      if (!Array.isArray(c.orders) || c.orders.length === 0) {
        hasInvalidOrder = true;
      } else {
        for (const item of c.orders) {
          if (!isPlainObject(item)) {
            hasInvalidOrder = true;
          } else if (!visitedOrders.has(item)) {
            visitedOrders.add(item);
            orders.push(item);
          }
        }
      }
    }
    if ("financialStatus" in c && c.financialStatus !== undefined) {
      if (!isNonEmptyString(c.financialStatus)) {
        hasInvalidFinancialStatus = true;
      } else {
        financialStatuses.add(c.financialStatus.trim().toLowerCase());
      }
    }
  }

  for (const order of orders) {
    if (isNonEmptyString(order.status)) {
      const st = order.status.trim().toLowerCase();
      if (BALANCE_ORDER_FAILED_STATUSES.has(st)) hasFailedOrderStatus = true;
      if (st === "unknown") hasUnknownOrderStatus = true;
    }
    if (order.financialStatus !== undefined) {
      if (!isNonEmptyString(order.financialStatus)) {
        hasInvalidFinancialStatus = true;
      } else {
        financialStatuses.add(order.financialStatus.trim().toLowerCase());
      }
    }
  }

  const ordersFinancialOk =
    !hasInvalidOrder
    && !hasInvalidFinancialStatus
    && financialStatuses.size <= 1
    && [...financialStatuses].every((f) => BALANCE_ORDER_PAID_STATUSES.has(f));

  if (hasInvalidFinancialStatus || financialStatuses.size > 1) {
    summary.financialStatus = "unknown";
  } else if (financialStatuses.size === 1) {
    const onlyFin = [...financialStatuses][0]!;
    summary.financialStatus = normalizedAllowlisted(onlyFin, SUMMARY_FINANCIAL_STATUSES) ?? "unknown";
  }

  const scheduleAnalysis = analyzePaymentSchedulesFromHolders(containers, orders, requestedScheduleId, envelopeFailed);
  const orderIdentity = analyzeBalanceOrderIdentity(
    containers,
    orders,
    scheduleAnalysis.scheduleObjects,
    requestedOrderIdOrNumber,
  );

  const http2xxNot202 = httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300 && httpStatus !== 202);
  let verdict: "applied" | "pending" | "refused" | "uncertain";
  if (httpStatus !== undefined && (httpStatus >= 500 || httpStatus === 408)) {
    verdict = "uncertain";
  } else if (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 400)) {
    verdict = "refused";
  } else if (
    envelopeFailed
    || embeddedHttpRefused
    || failureStatuses.size > 0
    || hasFailedOrderStatus
    || scheduleAnalysis.targetScheduleHasFailure
  ) {
    verdict = "refused";
  } else if (httpStatus === 202 || embeddedHttpPending || pendingStatuses.size > 0) {
    verdict = "pending";
  } else if (
    http2xxNot202
    && !embeddedHttpUncertain
    && !unknownFlag
    && !hasUnknownOrderStatus
    && observedOutcomes.size === 1
    && observedOutcomes.has("paid")
    && otherStatuses.size === 0
    && !hasInvalidCollectionStatus
    && scheduleAnalysis.present
    && scheduleAnalysis.requestedScheduleMatched
    && orderIdentity.ok
    && ordersFinancialOk
  ) {
    verdict = "applied";
  } else {
    verdict = "uncertain";
  }

  if (scheduleAnalysis.present) {
    summary.resourceKind = "payment_schedule";
    summary.hasResourceId = scheduleAnalysis.hasScheduleId;
    summary.hasScheduleId = scheduleAnalysis.hasScheduleId;
    if (scheduleAnalysis.scheduleStatus !== undefined) {
      summary.scheduleStatus = scheduleAnalysis.scheduleStatus;
    }
    summary.requestedScheduleMatched = verdict === "applied";
  } else if (hasOrderKey) {
    summary.resourceKind = "order";
    summary.hasResourceId = !hasInvalidOrder && orders.length > 0 && hasAnyId(orders[0]!, ["id"]);
    summary.requestedScheduleMatched = false;
  } else {
    summary.requestedScheduleMatched = false;
  }

  summary.requestedOrderMatched = verdict === "applied" && orderIdentity.ok;

  if (verdict === "refused") {
    const cleanSingleFailure =
      !envelopeFailed
      && !embeddedHttpRefused
      && !hasFailedOrderStatus
      && !scheduleAnalysis.targetScheduleHasFailure
      && failureStatuses.size === 1
      && pendingStatuses.size === 0
      && !sawPaidStatus
      && !sawSucceededStatus
      && otherStatuses.size === 0
      && !hasInvalidCollectionStatus;
    summary.status = cleanSingleFailure
      ? (normalizedAllowlisted([...failureStatuses][0]!, SUMMARY_REFUSED_STATUSES) ?? "failed")
      : "failed";
  } else if (verdict === "pending") {
    const cleanSinglePending =
      !embeddedHttpPending
      && httpStatus !== 202
      && pendingStatuses.size === 1
      && !sawPaidStatus
      && !sawSucceededStatus
      && otherStatuses.size === 0
      && !hasInvalidCollectionStatus;
    summary.status = cleanSinglePending
      ? (normalizedAllowlisted([...pendingStatuses][0]!, SUMMARY_PENDING_STATUSES) ?? "pending")
      : "pending";
  } else if (verdict === "applied") {
    summary.status = "paid";
  } else {
    const cleanSingleNonConflict =
      !embeddedHttpUncertain
      && !unknownFlag
      && !hasInvalidCollectionStatus
      && !scheduleAnalysis.hasContradiction
      && orderIdentity.ok
      && observedOutcomes.size <= 1
      && (
        (sawPaidStatus && !sawSucceededStatus && otherStatuses.size === 0)
        || (!sawPaidStatus && !sawSucceededStatus && otherStatuses.size === 1)
      );
    if (cleanSingleNonConflict) {
      const candidate = sawPaidStatus ? "paid" : [...otherStatuses][0]!;
      summary.status = normalizedAllowlisted(candidate, SUMMARY_STATUSES) ?? "unknown";
    } else if (
      sawPaidStatus
      || sawSucceededStatus
      || otherStatuses.size > 0
      || hasInvalidCollectionStatus
      || scheduleAnalysis.hasContradiction
      || !orderIdentity.ok
      || embeddedHttpUncertain
      || unknownFlag
      || hasUnknownOrderStatus
    ) {
      summary.status = "unknown";
    }
  }
}

function requestedParamString(params: unknown, key: string): string | null {
  if (!isPlainObject(params)) return null;
  if (isNonEmptyString(params[key])) return params[key].trim();
  if (isPlainObject(params.body) && isNonEmptyString(params.body[key])) return params.body[key].trim();
  return null;
}

function nonEmptyOrderRefParam(value: unknown): string | null {
  if (isNonEmptyString(value)) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function requestedOrderRef(params: unknown): string | null {
  if (!isPlainObject(params)) return null;
  const direct = nonEmptyOrderRefParam(params.idOrNumber) ?? nonEmptyOrderRefParam(params.orderId);
  if (direct !== null) return direct;
  if (isPlainObject(params.body)) {
    return nonEmptyOrderRefParam(params.body.idOrNumber) ?? nonEmptyOrderRefParam(params.body.orderId);
  }
  return null;
}

function outcomeSummaryOf(detail: unknown, request?: Pick<GovRequest, "action" | "params">): OutcomeSummary | undefined {
  if (!isPlainObject(detail)) return undefined;
  const summary: OutcomeSummary = {};

  if (typeof detail.status === "number" && Number.isInteger(detail.status) && detail.status >= 100 && detail.status <= 599) {
    summary.httpStatus = detail.status;
  }

  const body = isPlainObject(detail.body) ? detail.body : undefined;
  if (body) {
    if (request?.action === "cm.order.collect_balance") {
      const requestedScheduleId = requestedParamString(request.params, "scheduleId");
      const requestedOrderIdOrNumber = requestedOrderRef(request.params);
      populateCollectBalanceSummary(summary, body, requestedScheduleId, requestedOrderIdOrNumber);
      return Object.keys(summary).length > 0 ? summary : undefined;
    }

    const order = isPlainObject(body.order) ? body.order : undefined;
    const refund = isPlainObject(body.refund) ? body.refund : undefined;
    const payment = firstPaymentEntity(body);
    const legAnalysis = analyzeRefundLegs(body, refund);
    const forcedFailed = hasBodyError(body);
    const scheduleAnalysis = analyzePaymentSchedulesFromHolders(
      balanceContainersOf(body),
      order ? [order] : [],
      null,
      forcedFailed,
    );

    const isReconStatus2xx = summary.httpStatus === undefined || (summary.httpStatus >= 200 && summary.httpStatus < 300 && summary.httpStatus !== 202);
    const isReconciliation =
      "resolutionStatus" in body || "resolved" in body || "operationId" in body || "resolution" in body
      || (request?.action === "cm.payment.reconciliation_resolve" && isReconStatus2xx);

    if (!isReconciliation && (summary.httpStatus === undefined || (summary.httpStatus >= 200 && summary.httpStatus < 300))) {
      const approvalMeta = extractBalanceApprovalMetadata(body);
      if (approvalMeta.needsApproval) {
        if (approvalMeta.hasApprovalId) summary.hasApprovalId = true;
        summary.approvalRequired = true;
        return Object.keys(summary).length > 0 ? summary : undefined;
      }
    }

    const isRefund = "refund" in body || "refunds" in body || "legs" in body || "refundIds" in body;
    const isPayment = PAYMENT_BODY_KEYS.some((key) => key in body);
    const isSchedule = scheduleAnalysis.present;
    const isOrder = "order" in body;

    if (isReconciliation) {
      summary.resourceKind = "reconciliation";
      summary.hasResourceId = isCanonicalNonEmptyString(body.operationId);
    } else if (isRefund) {
      summary.resourceKind = "refund";
      const refundHasId = "refund" in body
        ? (refund !== undefined && hasAnyId(refund, REFUND_ID_KEYS))
        : legAnalysis.present;
      summary.hasResourceId = refundHasId && legAnalysis.legsHaveIds;
    } else if (isPayment) {
      summary.resourceKind = "payment";
      summary.hasResourceId = hasPaymentResourceIds(body);
    } else if (isSchedule) {
      summary.resourceKind = "payment_schedule";
      summary.hasResourceId = scheduleAnalysis.hasScheduleId;
      summary.hasScheduleId = scheduleAnalysis.hasScheduleId;
      if (scheduleAnalysis.scheduleStatus !== undefined) {
        summary.scheduleStatus = scheduleAnalysis.scheduleStatus;
      }
      summary.requestedScheduleMatched = scheduleAnalysis.requestedScheduleMatched;
    } else if (isOrder) {
      summary.resourceKind = "order";
      summary.hasResourceId = order !== undefined && hasAnyId(order, ["id"]);
    }

    const rawFinancialStatus = order?.financialStatus ?? body.financialStatus;
    if (isNonEmptyString(rawFinancialStatus)) {
      summary.financialStatus = normalizedAllowlisted(rawFinancialStatus, SUMMARY_FINANCIAL_STATUSES) ?? "unknown";
    }

    if (forcedFailed) {
      summary.status = "failed";
    } else if (isReconciliation) {
      const reconState = exactAllowlisted(body.state, SUMMARY_RECONCILIATION_STATES);
      if (reconState !== undefined) {
        summary.status = reconState;
      }
    } else {
      const refundStatusRaw = isNonEmptyString(refund?.status) ? refund.status.trim().toLowerCase() : undefined;
      const bodyStatusRaw = isNonEmptyString(body.status) ? body.status.trim().toLowerCase() : undefined;
      if (refundStatusRaw !== undefined && bodyStatusRaw !== undefined && refundStatusRaw !== bodyStatusRaw) {
        summary.status =
          SUMMARY_FAILED_LEG_STATUSES.has(refundStatusRaw) || SUMMARY_FAILED_LEG_STATUSES.has(bodyStatusRaw)
            ? "failed"
            : "unknown";
      } else {
        const status = normalizedAllowlisted(
          refund?.status ?? payment?.status ?? body.status ?? body.state ?? body.outcome,
          SUMMARY_STATUSES,
        );
        if (status !== undefined) {
          summary.status = status;
        }
      }
    }

    if (legAnalysis.present) {
      const structuralFault = legAnalysis.hasDuplicateLegId || legAnalysis.hasMalformedLegs;
      summary.refundLegCount = legAnalysis.refundLegCount;
      summary.pendingLegCount = structuralFault
        ? legAnalysis.pendingLegCount
        : legAnalysis.pendingLegCount + legAnalysis.missingDeclaredCount;
      summary.failedLegCount = legAnalysis.failedLegCount;

      if (!forcedFailed) {
        if (legAnalysis.failedLegCount > 0 || legAnalysis.hasContradictoryLegStatus) {
          summary.status = "failed";
        } else if (structuralFault) {
          summary.status = "unknown";
        } else if (summary.status === "succeeded" || summary.status === undefined) {
          if (legAnalysis.refundLegCount === 0 || legAnalysis.otherLegCount > 0) {
            summary.status = "unknown";
          } else if (legAnalysis.pendingLegCount > 0 || legAnalysis.missingDeclaredCount > 0) {
            summary.status = "pending";
          }
        }
      }
    }

    if (isReconciliation) {
      const expectedOperationId = requestedParamString(request?.params, "operationId");
      const expectedResolution = requestedParamString(request?.params, "resolution");
      const reconValidation = validateReconciliationResolveResponse(body, {
        ...(expectedOperationId !== null ? { operationId: expectedOperationId } : {}),
        ...(expectedResolution !== null ? { resolution: expectedResolution } : {}),
      });
      summary.contractValid = reconValidation.ok;
      if (!reconValidation.ok && reconValidation.hasEnvelopeError) {
        summary.status = "failed";
      }

      if (isNonEmptyString(body.operation)) {
        summary.operation = exactAllowlisted(body.operation, SUMMARY_RECONCILIATION_OPERATIONS) ?? "unknown";
      }
      if (isNonEmptyString(body.provider)) {
        summary.provider = (exactAllowlisted(body.provider, SUMMARY_PROVIDERS) ?? "unknown") as PaymentProviderId | "unknown";
      }
      const resolution = exactAllowlisted(body.resolution, SUMMARY_RECONCILIATION_RESOLUTIONS);
      if (resolution !== undefined) summary.resolution = resolution;
      const state = exactAllowlisted(body.state, SUMMARY_RECONCILIATION_STATES);
      if (state !== undefined) summary.state = state;
      const resolutionStatus = exactAllowlisted(body.resolutionStatus, SUMMARY_RESOLUTION_STATUSES);
      if (resolutionStatus !== undefined) summary.resolutionStatus = resolutionStatus;
      if (typeof body.resolved === "boolean") summary.resolved = body.resolved;
      if (body.providerStatus === null) {
        summary.providerStatus = null;
      } else if (isCanonicalNonEmptyString(body.providerStatus)) {
        summary.providerStatus = normalizedAllowlisted(body.providerStatus, SUMMARY_PROVIDER_STATUSES) ?? "unknown";
      } else if (isNonEmptyString(body.providerStatus)) {
        summary.providerStatus = "unknown";
      }
      if (isValidIsoTimestamp(body.nextDueAt)) {
        summary.nextDueAt = body.nextDueAt;
      } else if (body.nextDueAt === null) {
        summary.nextDueAt = null;
      }
      if (typeof body.checkoutReleased === "boolean") {
        summary.checkoutReleased = body.checkoutReleased;
      }
    }
  }

  return Object.keys(summary).length > 0 ? summary : undefined;
}

/** The part of a request a caller may see. */
export const viewOf = (r: GovRequest) => ({
  id: r.id, action: r.action, status: r.status, level: r.level, reason: r.reason, movesMoney: r.movesMoney, executor: r.executor, approval: r.approval,
  requester: { id: r.requester.id, kind: r.requester.kind, display: r.requester.display, ...(r.requester.onBehalfOf ? { onBehalfOf: r.requester.onBehalfOf } : {}) },
  approverId: r.approverId, decisionNote: r.decisionNote, decidedAt: r.decidedAt?.toISOString() ?? null, params: visibleParams(r),
  // A stored failure is a code and a fixed sentence (a row from before that holds the raw message, which the personal-data guard hides).
  outcome: r.outcome === null
    ? null
    : "ok" in r.outcome && r.outcome.ok
      ? (() => {
        const summary = outcomeSummaryOf(r.outcome.detail, r);
        return summary ? { ok: true, summary } : { ok: true };
      })()
      : r.outcome,
  createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
});

/** The response for a governed write. An executed action answers exactly as it did before governance: its own status and body. */
export function respond(c: Context, out: Governed): Response {
  c.header("x-governance-request", out.request.id);
  switch (out.kind) {
    case "executed": return c.json(shownBody(out.result), out.result.status);
    case "waiting": return c.json({ status: "approved", requestId: out.request.id, message: out.message }, 202);
    case "pending": return c.json({ status: "pending_approval", requestId: out.request.id, level: out.request.level, reason: out.request.reason, approvals: `/admin/v1/orgs/${out.request.orgId}/approvals/${out.request.id}` }, 202);
    case "handed_to_base": {
      const message = "this action moves money, which Base runs: the request is with Base and Commerce did not run it";
      return c.json({ error: "executed_by_base", requestId: out.request.id, message, userErrors: [{ field: null, message, code: "EXECUTED_BY_BASE" }] }, 409);
    }
    case "running": {
      const message = "this request is being run by another call";
      return c.json({ error: "in_progress", requestId: out.request.id, message, userErrors: [{ field: null, message, code: "IN_PROGRESS" }] }, 409);
    }
    case "ended": {
      const code = `request_${out.request.status}`;
      const message = out.request.outcome && "ok" in out.request.outcome && !out.request.outcome.ok && isFixedSentence(out.request.outcome.error) ? out.request.outcome.error : `the request is ${out.request.status}`;
      return c.json({ error: code, requestId: out.request.id, message, userErrors: [{ field: null, message, code: code.toUpperCase() }] }, 409);
    }
  }
}

export { governed } from "./run.ts";
