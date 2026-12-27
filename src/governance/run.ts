// The one path every governed write takes, in either mode: ask the port, then run what it approved, then tell it how that ended.
//
//   governed()  a caller asks to do something. Denied: GovernanceError (403). Needs a person: `pending`. Approved: run it once and report.
//               A money action in base mode is handed to Base, which runs it; Commerce does not.
//   decideAndRun()  a person approves or rejects a pending request; an approved one runs at once.
//   runApproved()   runs a request that was approved somewhere else (in base mode, in Base's own screen) and has not run.
//
// "Once" is `claimRequest`: the first caller to claim an approved request runs it, whatever else is calling.
import type { Db } from "../db/client.ts";
import { RELEASE_REFUND_RESERVATION, requireRefundReservationOwner } from "../orders/refund-reservation-release.ts";
import { CLEAR_LINE_TAX_REVIEW, requireLineTaxReviewPerson } from "../orders/line-tax-review.ts";
import { RefundError, refundErrorBody } from "../orders/refund.ts";
import { logger } from "../ops/log.ts";
import type { ActionName } from "./actions.ts";
import { actorReadsPersonalData } from "./actor-pii.ts";
import { EVIDENCE_ACTION, isAuthorizationWrite, isRoutingWrite, requireContractAppAssigner, requirePerson, requireSubscriptionPerson, requireSubscriptionRunner } from "./person-only.ts";
import { claimRequest, clearExecutionResult, executionResult, isRunnable, releaseClaim, STALE_CLAIM_MS } from "./ledger.ts";
import { actionDef, isOwnerOnly } from "./actions.ts";
import { OWNER_ONLY_REASON } from "./policy.ts";
import { GovernanceError } from "./port.ts";
import { isOwnerPerson, principalIdOf } from "./port.ts";
import { isOwnerKeyNow } from "./keys.ts";
import { requireStaffScopes } from "./staff-scopes.ts";
import type { Actor, Governance, GovRequest, Outcome, Params } from "./port.ts";
import { assertCloseMode } from "./close-request.ts";
import { failureOf, messageWithoutParams, UNKNOWN_OUTCOME } from "./failure.ts";
import { assertShopNotHeldByBase, CLOSE_ACTION, heldByBase, heldByBaseError } from "./standalone.ts";
import { withOrg } from "../db/org-scope.ts";

/**
 * What an executor answers with: the HTTP status and body the caller of the route sees. Plain JSON, because it is stored with the outcome.
 * `once` is more of the body for the one caller who ran the action, and is never stored: a client secret, or the personal data a privacy request
 * returns, must not stay in the ledger. A replay of a stored request answers with the stored body alone.
 */
export type ExecResult = { status: 200 | 201; body: unknown; once?: Record<string, unknown> };

/** The body the caller sees: the stored body with what was shown once. */
export const shownBody = (r: ExecResult): unknown => (r.once ? { ...(r.body as Record<string, unknown>), ...r.once } : r.body);
/**
 * What an executor is given. `resumed`: an earlier try of this request began and did not end (its outcome was not known, or its claim went stale), so the
 * executor must look for that try's work before it acts. `startedAt` is when the request first ran (not when it was made: a request approved a day late must still get a full link), so every try computes the same
 * expiry from it, and a lookup need not look further back.
 */
export type ExecCtx = { db: Db; orgId: string; requestId: string; requester: Actor; resumed?: boolean; startedAt?: Date };
export type Executor = (ctx: ExecCtx, params: Params) => Promise<ExecResult>;
/** An action with no executor (Stripe is not configured, for one) cannot run here: the request is refused before anything is stored. */
export type Executors = Partial<Record<ActionName, Executor>>;
export type GovRuntime = { db: Db; gov: Governance; executors: Executors };

export type Governed =
  | { kind: "executed"; request: GovRequest; result: ExecResult }
  | { kind: "pending"; request: GovRequest }
  | { kind: "waiting"; request: GovRequest; message: string }
  | { kind: "handed_to_base"; request: GovRequest }
  | { kind: "running"; request: GovRequest }
  | { kind: "ended"; request: GovRequest; result?: { status: number; body: Record<string, unknown> } };

/** The request an executor's error belongs to, so a route can tell the caller which request failed. */
const failedRequests = new WeakMap<object, string>();
export const failedRequestOf = (error: unknown): string | undefined => (error && typeof error === "object" ? failedRequests.get(error) : undefined);

/**
 * An executor throws an error with this set when it cannot tell whether the money moved (a provider timed out). The request is not failed, because
 * failed is final and the work may be done: it becomes `outcome_unknown`, the claim is given back, the decider is told the end is not known, and the same
 * request (same idempotency key) can be run again. The executor then looks for its earlier try's work before it acts.
 */
export const outcomeUnknown = (error: unknown): boolean => Boolean(error && typeof error === "object" && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true);

/**
 * An executor throws an error with this set when it gave up before it changed anything (it could not get a lock it needs: another erasure of the shop is still running). The request is neither failed
 * (that is final) nor unknown (nothing may have run): its claim is given back, it stays approved, and the caller is told to send the same request again, which runs it.
 */
export const notRun = (error: unknown): boolean => Boolean(error && typeof error === "object" && (error as { notRun?: unknown }).notRun === true);

const isResult = (v: unknown): v is ExecResult => !!v && typeof v === "object" && typeof (v as ExecResult).status === "number" && "body" in (v as object);

/** Runs a request that is approved and Commerce's to run. Returns null when another caller has it. A failing executor is reported, then thrown. */
async function runClaimed(rt: GovRuntime, request: GovRequest): Promise<{ request: GovRequest; result: ExecResult } | null> {
  // A server that no longer takes Base's decisions does not run what Base is still holding: nobody would tell Base how it ended.
  if (rt.gov.mode === "standalone" && heldByBase(request)) throw heldByBaseError(request.id);
  const closing = request.action === CLOSE_ACTION;
  if (closing) assertCloseMode(rt.gov.mode);
  const requireUnheldShop = request.baseRequestId === null && !closing;
  const claimed = await claimRequest(rt.db, request.orgId, request.id, actionDef(request.action).resumable ? STALE_CLAIM_MS : undefined, requireUnheldShop);
  if (!claimed) {
    if (requireUnheldShop) await assertShopNotHeldByBase(rt.db, request.orgId);
    return null;
  }
  const run = rt.executors[claimed.action];
  const ctx: ExecCtx = { db: rt.db, orgId: claimed.orgId, requestId: claimed.id, requester: claimed.requester, resumed: request.status === "outcome_unknown" || request.claimedAt !== null, startedAt: claimed.firstRunAt ?? claimed.createdAt };
  let result: ExecResult;
  try {
    if (!run) throw new GovernanceError(503, "no_executor", `${claimed.action} cannot run on this server`);
    await requireOwnerApproval(rt.db, claimed);
    result = await run(ctx, claimed.params);
  } catch (error) {
    if (notRun(error)) {
      await releaseClaim(rt.db, claimed.orgId, claimed.id).catch((e) => logger.error("governance.release_claim_failed", e, { orgId: claimed.orgId, requestId: claimed.id }));
      throw error;
    }
    // The ledger keeps a code and a fixed sentence; the raw message (without the query's parameters) goes to the log only.
    const failure = failureOf(error);
    logger.error("governance.action_failed", Object.assign(new Error(messageWithoutParams(error)), { name: error instanceof Error ? error.name : "Error" }), {
      orgId: claimed.orgId, requestId: claimed.id, action: claimed.action, code: failure.code, ...(typeof (error as { code?: unknown })?.code === "string" ? { driverCode: (error as { code: string }).code } : {}),
    });
    await tell(rt, claimed, outcomeUnknown(error) ? { unknown: true, reason: UNKNOWN_OUTCOME.error, code: UNKNOWN_OUTCOME.code } : { ok: false, error: failure.error, code: failure.code });
    if (error && typeof error === "object") failedRequests.set(error, claimed.id);
    throw error;
  }
  const { once: _shownOnce, ...stored } = result;
  return { request: await deliverResult(rt, claimed, stored), result };
}

/** The action has run (or failed). A decider that cannot be told is logged: the action's own result still goes back to the caller. */
async function tell(rt: GovRuntime, request: GovRequest, outcome: Outcome): Promise<GovRequest | null> {
  try {
    return await rt.gov.report(request.orgId, request.id, outcome);
  } catch (error) {
    logger.error("governance.report_failed", error, { orgId: request.orgId, requestId: request.id, action: request.action });
    return null;
  }
}

async function deliverResult(rt: GovRuntime, request: GovRequest, result: ExecResult): Promise<GovRequest> {
  const reported = await tell(rt, request, { ok: true, detail: result });
  if (!reported) return request;
  await clearExecutionResult(rt.db, request.orgId, request.id).catch((error) =>
    logger.error("governance.clear_execution_result_failed", error, { orgId: request.orgId, requestId: request.id }));
  return reported;
}

async function replayResult(rt: GovRuntime, request: GovRequest): Promise<Governed | null> {
  const result = await executionResult(rt.db, request.orgId, request.id);
  if (!isResult(result)) return null;
  return { kind: "executed", request: await deliverResult(rt, request, result), result };
}

const OWNER_ONCE_MESSAGE = "Only an owner can run this action and receive its one-time value.";

/** An owner-only action (actions.ts `ownerOnly`): an owner asks, or an agent key whose request an owner approves; nobody else asks, approves or runs it. */
function requireOwnerOnly(action: string, actor: Actor, asks: boolean): void {
  if (!isOwnerOnly(action) || isOwnerPerson(actor) || (asks && actor.kind === "agent" && !actor.app)) return;
  throw new GovernanceError(403, "owner_only", OWNER_ONLY_REASON);
}

/**
 * Checked as an owner-only request runs, on every path (governed, decideAndRun, runApproved), in either governance mode: an owner asked for it, or an
 * agent key asked and its recorded approver is a person who is an owner of the shop now. Approval by policy, by a staff person, by an app, or by an
 * approver Base names that is not an owner's key here (Base's own "base", for one) is not enough. The request fails; nothing runs.
 */
async function requireOwnerApproval(db: Db, request: GovRequest): Promise<void> {
  if (!isOwnerOnly(request.action) || isOwnerPerson(request.requester)) return;
  if (request.requester.kind === "agent" && !request.requester.app && request.approval === "person" && await isOwnerKeyNow(db, request.orgId, request.approverId)) return;
  throw new GovernanceError(403, "owner_approval_required", "An owner of the shop must approve this request before it runs");
}

function needsOwner(action: ActionName, actor?: Actor): boolean {
  return actionDef(action).showsOnce === "owner" && (!actor || !isOwnerPerson(actor));
}

async function progress(rt: GovRuntime, request: GovRequest, runner?: Actor): Promise<Governed> {
  if (request.status === "pending") return { kind: "pending", request };
  if (needsOwner(request.action, runner)) throw new GovernanceError(403, "owner_only", OWNER_ONCE_MESSAGE);
  if (request.executor === "commerce" && request.claimedAt) {
    const replay = await replayResult(rt, request);
    if (replay) return replay;
  }
  const stored = request.outcome && "ok" in request.outcome && request.outcome.ok ? request.outcome.detail : null;
  if (request.status === "executed" && isResult(stored)) {
    return { kind: "executed", request, result: stored };
  }
  if (request.executor === "base" && request.status === "executed") return { kind: "handed_to_base", request };
  if (!isRunnable(request.status)) return { kind: "ended", request };
  if (request.executor === "base") return { kind: "handed_to_base", request };
  if (runner && mayShowOnce(request)) {
    if (isRequesterOnly(request) && !isRequester(request, runner)) {
      throw new GovernanceError(403, "requester_only", "this action's result is shown once, to the person who asked for it: they run it");
    }
    if (runner.id !== request.requester.id && !(await actorReadsPersonalData(rt.db, runner))) {
      throw new GovernanceError(403, "personal_data_required", "this unfinished request may return a value shown once; only the requester or someone allowed to read personal data may finish it");
    }
  }
  const ran = await runClaimed(rt, request);
  if (ran) return { kind: "executed", request: ran.request, result: ran.result };
  const latest = await rt.gov.get(request.orgId, request.id);
  if (!isRunnable(latest.status)) return progress(rt, latest, runner);
  return await replayResult(rt, latest) ?? { kind: "running", request: latest };
}

async function governedOnce(rt: GovRuntime, input: { action: ActionName; params: Params; actor: Actor; idempotencyKey: string }): Promise<Governed> {
  if (input.action === RELEASE_REFUND_RESERVATION) requireRefundReservationOwner(input.actor);
  if (input.action === CLEAR_LINE_TAX_REVIEW) requireLineTaxReviewPerson(input.actor);
  if (input.action === "cm.landed_cost.waive_gate" || input.action === "cm.landed_cost.recommit") requirePerson(input.actor, "change a landed cost gate");
  if (input.action === EVIDENCE_ACTION) requirePerson(input.actor, "submit evidence");
  if (isAuthorizationWrite(input.action)) requirePerson(input.actor, "capture or void an authorization");
  if (isRoutingWrite(input.action)) requirePerson(input.actor, "change payment routing");
  if (input.action === "cm.fraud.override_evaluation") requirePerson(input.actor, "override a fraud evaluation");
  requireSubscriptionPerson(input.action, input.actor);
  requireContractAppAssigner(input.action, input.actor);
  requireOwnerOnly(input.action, input.actor, true);
  requireStaffScopes(input.actor, input.action, input.params);
  if (needsOwner(input.action, input.actor)) throw new GovernanceError(403, "owner_only", OWNER_ONCE_MESSAGE);
  if (!rt.executors[input.action]) throw new GovernanceError(503, "no_executor", `${input.action} cannot run on this server`);
  const request = await rt.gov.submit(input);
  // A shop-wide key collision must never let an app run or replay a different caller's request.
  if ((input.actor.app || request.requester.app) && request.requester.id !== input.actor.id) {
    throw new GovernanceError(409, "idempotency_conflict", "that idempotency key was already used by another requester");
  }
  return progress(rt, request, input.actor);
}

/** governed, bound to the org it acts for (db/org-scope.ts). */
export function governed(rt: GovRuntime, input: { action: ActionName; params: Params; actor: Actor; idempotencyKey: string }): Promise<Governed> {
  return withOrg(input.actor.orgId, () => governedOnce(rt, input));
}

const onceOf = (error: unknown): Record<string, unknown> | undefined => {
  const once = error && typeof error === "object" ? (error as { once?: unknown }).once : undefined;
  return once && typeof once === "object" && !Array.isArray(once) && Object.keys(once).length > 0 ? once as Record<string, unknown> : undefined;
};

/** Ends a governed run after an executor error, keeping any one-time value (such as a replacement gift card code) in `result` so the route returns it once. */
function endedWith(request: GovRequest, error: unknown): Governed {
  const once = onceOf(error);
  if (!once) return { kind: "ended", request };
  if (error instanceof RefundError) return { kind: "ended", request, result: { status: error.status, body: refundErrorBody(error) } };
  const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 409;
  const message = error instanceof Error ? error.message : String(error);
  return { kind: "ended", request, result: { status, body: { error: message, ...once } } };
}

/** A person decides. An approved request that is Commerce's to run runs now; a failure is on the returned request, not thrown. */
async function decideAndRunOnce(rt: GovRuntime, orgId: string, requestId: string, approver: Actor, verdict: "approve" | "reject", note?: string): Promise<Governed> {
  // Anyone who may decide may reject; only an owner approves an owner-only action, in either governance mode.
  if (verdict === "approve" && !isOwnerPerson(approver)) {
    const asked = await rt.gov.get(orgId, requestId);
    requireOwnerOnly(asked.action, approver, false);
    // A scoped staff key approves only what it could have asked for itself.
    requireStaffScopes(approver, asked.action, asked.params);
  }
  const decided = await rt.gov.decide(orgId, requestId, approver, verdict, note);
  if (decided.status === "rejected") return { kind: "ended", request: decided };
  if (decided.status !== "approved") return progress(rt, decided, approver);
  if (decided.executor === "commerce") {
    if (needsOwner(decided.action, approver)) return { kind: "waiting", request: decided, message: `Request approved. ${OWNER_ONCE_MESSAGE}` };
    if (isRequesterOnly(decided) && !isRequester(decided, approver)) return { kind: "waiting", request: decided, message: "Request approved. Only the requester can run it and receive its one-time result." };
  }
  try {
    return await progress(rt, decided, approver);
  } catch (error) {
    if (!failedRequestOf(error)) throw error;
    return endedWith(await rt.gov.get(orgId, requestId), error);
  }
}

/** decideAndRun, bound to the org it acts for (db/org-scope.ts). */
export function decideAndRun(rt: GovRuntime, orgId: string, requestId: string, approver: Actor, verdict: "approve" | "reject", note?: string): Promise<Governed> {
  return withOrg(orgId, () => decideAndRunOnce(rt, orgId, requestId, approver, verdict, note));
}

const isRequesterOnly = (request: GovRequest) => actionDef(request.action).oneTime === true;
const mayShowOnce = (request: GovRequest) => {
  const def = actionDef(request.action);
  return def.showsOnce === true || def.oneTime === true;
};
const isRequester = (request: GovRequest, by: Actor) => principalIdOf(by) === principalIdOf(request.requester);

/** Runs a request that is approved and not yet run. In base mode the request is asked of Base first. `by` is who asks to run it: a one-time result is theirs alone. */
async function runApprovedOnce(rt: GovRuntime, orgId: string, requestId: string, by?: Actor): Promise<Governed> {
  const request = await rt.gov.get(orgId, requestId);
  if (request.action === RELEASE_REFUND_RESERVATION) requireRefundReservationOwner(by ?? request.requester);
  if (request.action === CLEAR_LINE_TAX_REVIEW) requireLineTaxReviewPerson(by ?? request.requester);
  if (request.action === "cm.landed_cost.waive_gate" || request.action === "cm.landed_cost.recommit") requirePerson(by ?? request.requester, "change a landed cost gate");
  if (request.action === EVIDENCE_ACTION) requirePerson(by ?? request.requester, "submit evidence");
  if (isAuthorizationWrite(request.action)) {
    requirePerson(request.requester, "capture or void an authorization");
    if (by) requirePerson(by, "capture or void an authorization");
  }
  if (isRoutingWrite(request.action)) requirePerson(by ?? request.requester, "change payment routing");
  if (request.action === "cm.fraud.override_evaluation") requirePerson(by ?? request.requester, "override a fraud evaluation");
  requireSubscriptionPerson(request.action, request.requester);
  if (by) requireSubscriptionRunner(request.action, by, request.requester);
  requireContractAppAssigner(request.action, request.requester);
  if (by) requireContractAppAssigner(request.action, by);
  // The agent that asked may run its own approved request; another agent, a staff person or an app may not.
  if (by) requireOwnerOnly(request.action, by, isRequester(request, by));
  if (by) requireStaffScopes(by, request.action, request.params);
  const onlyRequester = () => { if (by && isRequesterOnly(request) && !isRequester(request, by)) throw new GovernanceError(403, "requester_only", "this action's result is shown once, to the person who asked for it: they run it"); };
  if (!isRunnable(request.status)) {
    // A stored one-time result is replayed to the requester only (REV-06), never to someone else who asks (REV-16 replay).
    if (request.status === "executed" && request.executor === "commerce") {
      if (needsOwner(request.action, by)) throw new GovernanceError(403, "owner_only", OWNER_ONCE_MESSAGE);
      onlyRequester();
      const replay = await replayResult(rt, request);
      if (replay) return replay;
    }
    throw new GovernanceError(409, "not_approved", `the request is ${request.status}, not approved`);
  }
  onlyRequester();
  try {
    return await progress(rt, request, by);
  } catch (error) {
    if (!failedRequestOf(error)) throw error;
    return endedWith(await rt.gov.get(orgId, requestId), error);
  }
}

/** runApproved, bound to the org it acts for (db/org-scope.ts). */
export function runApproved(rt: GovRuntime, orgId: string, requestId: string, by?: Actor): Promise<Governed> {
  return withOrg(orgId, () => runApprovedOnce(rt, orgId, requestId, by));
}
