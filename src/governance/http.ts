// What a governed route does with the port's answer, the same for every route: who is asking, the idempotency key, and the response.
import { randomUUIDv7 } from "node:crypto";
import type { Context, Handler } from "hono";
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

const SUMMARY_RECONCILIATION_RESOLUTIONS: ReadonlySet<string> = new Set([
  "confirm",
  "refund_or_void",
  "bind_candidate",
  "mark_failed",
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
  "reconciliation",
]);

const SUMMARY_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const PAYMENT_BODY_KEYS = ["payment", "payments", "capture", "captures", "void", "voids", "transaction", "transactions"] as const;
const REFUND_ID_KEYS = ["id", "refundId", "providerRefundId"] as const;
const PAYMENT_ID_KEYS = ["id", "paymentId", "transactionId", "captureId", "voidId"] as const;

export type OutcomeSummaryResourceKind = "order" | "refund" | "payment" | "reconciliation";

export type OutcomeSummary = {
  httpStatus?: number;
  resourceKind?: OutcomeSummaryResourceKind;
  hasResourceId?: boolean;
  financialStatus?: string;
  status?: string;
  refundLegCount?: number;
  pendingLegCount?: number;
  failedLegCount?: number;
  resolution?: string;
  state?: string;
  resolutionStatus?: string;
  resolved?: boolean;
  providerStatus?: string | null;
  nextDueAt?: string | null;
  checkoutReleased?: boolean;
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
  const resolution = normalizedAllowlisted(value.resolution, SUMMARY_RECONCILIATION_RESOLUTIONS);
  if (resolution !== undefined) {
    summary.resolution = resolution;
  }
  const state = normalizedAllowlisted(value.state, SUMMARY_RECONCILIATION_STATES);
  if (state !== undefined) {
    summary.state = state;
  }
  const resolutionStatus = normalizedAllowlisted(value.resolutionStatus, SUMMARY_RESOLUTION_STATUSES);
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

function outcomeSummaryOf(detail: unknown): OutcomeSummary | undefined {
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
    const rawLegs = Array.isArray(body.legs)
      ? body.legs
      : refund && Array.isArray(refund.legs)
        ? refund.legs
        : Array.isArray(body.refunds)
          ? body.refunds
          : undefined;

    const isReconciliation =
      "resolutionStatus" in body || "resolved" in body || "operationId" in body || "resolution" in body;
    const isRefund = "refund" in body || "refunds" in body || "legs" in body;
    const isPayment = PAYMENT_BODY_KEYS.some((key) => key in body);
    const isOrder = "order" in body;

    if (isReconciliation) {
      summary.resourceKind = "reconciliation";
      summary.hasResourceId = isNonEmptyString(body.operationId);
    } else if (isRefund) {
      summary.resourceKind = "refund";
      const legsHaveIds = rawLegs === undefined
        || (rawLegs.length > 0 && rawLegs.every((leg) => isPlainObject(leg) && hasAnyId(leg, REFUND_ID_KEYS)));
      const refundHasId = "refund" in body
        ? (refund !== undefined && hasAnyId(refund, REFUND_ID_KEYS))
        : rawLegs !== undefined;
      summary.hasResourceId = refundHasId && legsHaveIds;
    } else if (isPayment) {
      summary.resourceKind = "payment";
      summary.hasResourceId = hasPaymentResourceIds(body);
    } else if (isOrder) {
      summary.resourceKind = "order";
      summary.hasResourceId = order !== undefined && hasAnyId(order, ["id"]);
    }

    const financialStatus = normalizedAllowlisted(order?.financialStatus ?? body.financialStatus, SUMMARY_FINANCIAL_STATUSES);
    if (financialStatus !== undefined) {
      summary.financialStatus = financialStatus;
    }

    if (body.ok === false || body.success === false || body.applied === false || hasBodyError(body)) {
      summary.status = "failed";
    } else {
      const status = normalizedAllowlisted(
        refund?.status ?? payment?.status ?? body.status ?? body.state ?? body.outcome,
        SUMMARY_STATUSES,
      );
      if (status !== undefined) {
        summary.status = status;
      }
    }

    if (rawLegs !== undefined) {
      let pendingLegCount = 0;
      let failedLegCount = 0;
      let otherLegCount = 0;
      for (const leg of rawLegs) {
        if (!isPlainObject(leg)) {
          otherLegCount++;
          continue;
        }
        const legStatus = typeof leg.status === "string" ? leg.status.trim().toLowerCase() : null;
        if (legStatus === "succeeded") continue;
        if (legStatus !== null && SUMMARY_FAILED_LEG_STATUSES.has(legStatus)) failedLegCount++;
        else if (legStatus !== null && SUMMARY_PENDING_LEG_STATUSES.has(legStatus)) pendingLegCount++;
        else otherLegCount++;
      }
      summary.refundLegCount = rawLegs.length;
      summary.pendingLegCount = pendingLegCount;
      summary.failedLegCount = failedLegCount;
      if (summary.status === "succeeded") {
        if (rawLegs.length === 0) summary.status = "unknown";
        else if (failedLegCount > 0) summary.status = "failed";
        else if (pendingLegCount > 0) summary.status = "pending";
        else if (otherLegCount > 0) summary.status = "unknown";
      }
    }

    if (isReconciliation) {
      const resolution = normalizedAllowlisted(body.resolution, SUMMARY_RECONCILIATION_RESOLUTIONS);
      if (resolution !== undefined) summary.resolution = resolution;
      const state = normalizedAllowlisted(body.state, SUMMARY_RECONCILIATION_STATES);
      if (state !== undefined) summary.state = state;
      const resolutionStatus = normalizedAllowlisted(body.resolutionStatus, SUMMARY_RESOLUTION_STATUSES);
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
        const summary = outcomeSummaryOf(r.outcome.detail);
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
