// What a governed route does with the port's answer, the same for every route: who is asking, the idempotency key, and the response.
import { randomUUIDv7 } from "node:crypto";
import type { Context, Handler } from "hono";
import type { PaymentProviderId } from "../payments/port.ts";
import { validateReconciliationResolveResponse } from "../payments/reconciliation-contract.ts";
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
    if (rt.gov.mode === "base") throw new GovernanceError(403, "shared_token_refused", "this server takes its decisions from Base: use a person's or an agent's key, not the shared admin token");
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

const SUMMARY_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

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

function hasBodyError(body: Record<string, unknown>): boolean {
  const err = body.error;
  if (err !== undefined && err !== null && err !== false) {
    if (typeof err !== "string" || err.trim().length > 0) return true;
  }
  if (Array.isArray(body.errors) && body.errors.length > 0) return true;
  if (Array.isArray(body.userErrors) && body.userErrors.length > 0) return true;
  return false;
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
  const provider = normalizedAllowlisted(value.provider, SUMMARY_PROVIDERS);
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
  } else {
    const providerStatus = normalizedAllowlisted(value.providerStatus, SUMMARY_PROVIDER_STATUSES);
    if (providerStatus !== undefined) {
      summary.providerStatus = providerStatus;
    }
  }
  if (value.nextDueAt === null) {
    summary.nextDueAt = null;
  } else if (typeof value.nextDueAt === "string" && SUMMARY_ISO_RE.test(value.nextDueAt) && Number.isFinite(Date.parse(value.nextDueAt))) {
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

type ScheduleAnalysis = {
  present: boolean;
  hasScheduleId: boolean;
  scheduleStatus?: string;
  requestedScheduleMatched: boolean;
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

function analyzePaymentSchedules(
  body: Record<string, unknown>,
  order: Record<string, unknown> | undefined,
  requestedScheduleId: string | null,
  forcedFailed: boolean,
): ScheduleAnalysis {
  const hasSingularKey = "schedule" in body || "paymentSchedule" in body;
  const hasArrayKey = "schedules" in body || "paymentSchedules" in body
    || Boolean(order && ("schedules" in order || "paymentSchedules" in order));
  const hasTopScheduleIdKey = "scheduleId" in body;
  const present = hasSingularKey || hasArrayKey;

  if (!present) {
    return {
      present: false,
      hasScheduleId: false,
      requestedScheduleMatched: false,
    };
  }

  let hasContradiction = false;
  let explicitTopScheduleId: string | null = null;
  if (hasTopScheduleIdKey && body.scheduleId !== undefined && body.scheduleId !== null) {
    if (!isNonEmptyString(body.scheduleId)) {
      hasContradiction = true;
    } else {
      explicitTopScheduleId = body.scheduleId.trim();
    }
  }

  const singularEntries: { id: string; status: string | null }[] = [];
  const arrayLists: { ids: Set<string> }[] = [];
  const statusesById = new Map<string, Set<string | null>>();

  const recordStatus = (id: string, status: string | null) => {
    let seen = statusesById.get(id);
    if (!seen) {
      seen = new Set<string | null>();
      statusesById.set(id, seen);
    }
    seen.add(status);
  };

  for (const key of ["schedule", "paymentSchedule"] as const) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (!isPlainObject(raw)) {
      hasContradiction = true;
      continue;
    }
    const { id, conflicting } = scheduleEntryIdOf(raw);
    const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim().toLowerCase() : null;
    if (conflicting || !id) {
      hasContradiction = true;
      continue;
    }
    singularEntries.push({ id, status });
    recordStatus(id, status);
  }

  const arrayContainers: Record<string, unknown>[] = order ? [body, order] : [body];
  for (const container of arrayContainers) {
    for (const key of ["schedules", "paymentSchedules"] as const) {
      if (!(key in container)) continue;
      const raw = container[key];
      if (!Array.isArray(raw) || raw.length === 0) {
        hasContradiction = true;
        continue;
      }
      const seenInList = new Set<string>();
      for (const item of raw) {
        if (!isPlainObject(item)) {
          hasContradiction = true;
          continue;
        }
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

  // Contradiction checks across representations.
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
  };
}

function requestedParamString(params: unknown, key: string): string | null {
  if (!isPlainObject(params)) return null;
  if (isNonEmptyString(params[key])) return params[key].trim();
  if (isPlainObject(params.body) && isNonEmptyString(params.body[key])) return params.body[key].trim();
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
    const order = isPlainObject(body.order) ? body.order : undefined;
    const refund = isPlainObject(body.refund) ? body.refund : undefined;
    const payment = firstPaymentEntity(body);
    const legAnalysis = analyzeRefundLegs(body, refund);
    const forcedFailed = body.ok === false || body.success === false || body.applied === false || hasBodyError(body);
    const requestedScheduleId = request?.action === "cm.order.collect_balance"
      ? requestedParamString(request.params, "scheduleId")
      : null;
    const scheduleAnalysis = analyzePaymentSchedules(body, order, requestedScheduleId, forcedFailed);

    const isReconStatus2xx = summary.httpStatus === undefined || (summary.httpStatus >= 200 && summary.httpStatus < 300 && summary.httpStatus !== 202);
    const isReconciliation =
      "resolutionStatus" in body || "resolved" in body || "operationId" in body || "resolution" in body
      || (request?.action === "cm.payment.reconciliation_resolve" && isReconStatus2xx);
    const isRefund = "refund" in body || "refunds" in body || "legs" in body || "refundIds" in body;
    const isPayment = PAYMENT_BODY_KEYS.some((key) => key in body);
    const isSchedule = scheduleAnalysis.present;
    const isOrder = "order" in body;

    if (isReconciliation) {
      summary.resourceKind = "reconciliation";
      summary.hasResourceId = isNonEmptyString(body.operationId);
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
      if (request?.action === "cm.order.collect_balance") {
        summary.requestedScheduleMatched = false;
      }
    } else if (request?.action === "cm.order.collect_balance") {
      summary.requestedScheduleMatched = false;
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

      if (isNonEmptyString(body.operation)) {
        summary.operation = exactAllowlisted(body.operation, SUMMARY_RECONCILIATION_OPERATIONS) ?? "unknown";
      }
      if (isNonEmptyString(body.provider)) {
        summary.provider = (normalizedAllowlisted(body.provider, SUMMARY_PROVIDERS) ?? "unknown") as PaymentProviderId | "unknown";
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
      } else if (isNonEmptyString(body.providerStatus)) {
        summary.providerStatus = normalizedAllowlisted(body.providerStatus, SUMMARY_PROVIDER_STATUSES) ?? "unknown";
      }
      if (typeof body.nextDueAt === "string" && SUMMARY_ISO_RE.test(body.nextDueAt) && Number.isFinite(Date.parse(body.nextDueAt))) {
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
