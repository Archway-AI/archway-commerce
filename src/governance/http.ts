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

const SUMMARY_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "pending",
  "failed",
  "cancelled",
  "canceled",
  "declined",
  "refused",
  "processing",
  "reconciling",
  "needs_manual_resolution",
  "confirmed",
]);

const SUMMARY_RESOLUTION_STATUSES: ReadonlySet<string> = new Set([
  "resolved",
  "ownership_bound_pending",
  "provider_pending",
  "provider_failed",
  "local_settlement_pending",
  "checkout_release_pending",
]);

const SUMMARY_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

type OutcomeSummary = {
  httpStatus?: number;
  status?: string;
  resolutionStatus?: string;
  resolved?: boolean;
  nextDueAt?: string | null;
};

function outcomeSummaryOf(detail: unknown): OutcomeSummary | undefined {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return undefined;
  const d = detail as Record<string, unknown>;
  const summary: OutcomeSummary = {};

  if (typeof d.status === "number" && Number.isInteger(d.status) && d.status >= 100 && d.status <= 599) {
    summary.httpStatus = d.status;
  }

  const body = d.body && typeof d.body === "object" && !Array.isArray(d.body)
    ? d.body as Record<string, unknown>
    : undefined;
  if (body) {
    const refund = body.refund && typeof body.refund === "object" && !Array.isArray(body.refund)
      ? body.refund as Record<string, unknown>
      : undefined;
    const rawStatus = refund?.status ?? body.status ?? body.state;
    if (typeof rawStatus === "string" && SUMMARY_STATUSES.has(rawStatus)) {
      summary.status = rawStatus;
    }
    if (typeof body.resolutionStatus === "string" && SUMMARY_RESOLUTION_STATUSES.has(body.resolutionStatus)) {
      summary.resolutionStatus = body.resolutionStatus;
    }
    if (typeof body.resolved === "boolean") {
      summary.resolved = body.resolved;
    }
    if (typeof body.nextDueAt === "string" && SUMMARY_ISO_RE.test(body.nextDueAt)) {
      summary.nextDueAt = body.nextDueAt;
    } else if (body.nextDueAt === null && summary.resolutionStatus !== undefined) {
      summary.nextDueAt = null;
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
