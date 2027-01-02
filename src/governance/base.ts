// The Base decider: Base decides, Commerce asks. An HTTP client shaped to the lifecycle in base-v1-plan.md ("3a. Commerce asks"):
//
//   POST /v1/commerce/preview                 would this be allowed? (writes nothing)
//   POST /v1/commerce/requests                ask; Base answers approved, pending or refuses
//   GET  /v1/commerce/requests/:id            where is it? (a person may have decided in Base's own screen)
//   POST /v1/commerce/requests/:id/decide     a person approves or rejects
//   POST /v1/commerce/requests/:id/report     how the action ended (Base refuses this for a money action: it runs those itself)
//
// Commerce authenticates with one Base agent key, which Base ties to a person's delegation. Base refuses a service-account key
// (POLICY_DENIED). The wire shapes here are Commerce's reading of the plan: Base has not shipped this adapter yet, so this file and the fake
// in fake-base.ts are what the real one will be checked against.
//
// Fail closed. When Base cannot answer (refused connection, timeout, a 401, a 429, a 5xx, a reply that is not JSON or not what was asked for) nothing is
// allowed and nothing is stored: there is no fallback to the standalone rules unless explicitly enabled in a future policy change. When Base answers and says no
// (400, 403, 404, 409, 422) that is not an outage: see `classify` for how each status is read.
import { paramsDigest } from "./canonical.ts";
import { ACTIONS, isAction, isOwnerOnly } from "./actions.ts";
import { affectedActions } from "./policy.ts";
import { countRequests, expireDue, findByKey, insertRequest, isRunnable, listRequests, recordDecision, recordDenied, requireRequest } from "./ledger.ts";
import { deliverDue, reportOutcome } from "./outcome-outbox.ts";
import type { SendFailure } from "./outcome-outbox.ts";
import { orgBound } from "./org-bound.ts";
import { GovernanceError, isActionLedgerRef, principalIdOf } from "./port.ts";
import type { Actor, Decision, Governance, GovRequest, Level, Outcome, Params } from "./port.ts";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { baseRefundAskSeq, databaseTime } from "../orders/money-clock.ts";
import { logger } from "../ops/log.ts";

export type BaseConfig = {
  /** Base's origin, such as `https://base.example.com`. */
  url: string;
  /** Commerce's Base agent key. Never logged. */
  key: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
type Json = Record<string, unknown>;

const unavailable = (why: string) => new GovernanceError(503, "decider_unavailable", `Base could not be asked (${why}); nothing was allowed and nothing was done`);

/** Base answered and said no to this request: its refusal, not an outage. Only a refusal is recorded as a denial, and a report that meets one is never settled here. */
export class BaseRefusal extends GovernanceError {}

/**
 * How a Base reply is read. The HTTP status decides, because Base's error bodies are promised but not frozen (`{kind, code}`, no `message`: ADR 0008, "a consumer
 * that gets a code it does not know acts on the HTTP status"). The body only adds a code and, when Base sends one, a message.
 *
 *   2xx                     an answer: read by the caller
 *   400, 413                invalid: Commerce asked wrongly (413: sent too much). Not a refusal, nothing is recorded.
 *   403, 422                refused (a policy denial arrives as either): a BaseRefusal, recorded as a denial by submit
 *   404                     not found
 *   409                     conflict (idempotency_conflict, digest_mismatch, already_settled, ...)
 *   401, 429, 5xx           unavailable: the credential is wrong or Base is busy or down, so it said nothing about this request
 *   timeout, no connection  unavailable
 *   not JSON, or JSON that is not an object, on any status: unavailable (a proxy or a stale page said it, not Base)
 *   any other status        unavailable (a status nobody mapped is never read as a decision)
 *
 * Fail closed: unavailable allows nothing and stores nothing. There is no fallback to the standalone rules.
 */
function classify(status: number, json: Json): GovernanceError {
  const body = json as { kind?: unknown; code?: unknown; message?: unknown };
  const raw = typeof body.code === "string" && body.code ? body.code : typeof body.kind === "string" && body.kind !== "error" ? body.kind : "";
  const said = typeof body.message === "string" && body.message ? body.message : null;
  const make = (status: 400 | 403 | 404 | 409, fallback: string, Kind: typeof GovernanceError = GovernanceError) => {
    const code = (raw || fallback).toLowerCase();
    return new Kind(status, code, said ?? `Base answered HTTP ${status} (${code})`);
  };
  if (status === 400 || status === 413) return make(400, status === 413 ? "payload_too_large" : "invalid_request");
  if (status === 403 || status === 422) return make(403, status === 422 ? "rejected" : "forbidden", BaseRefusal);
  if (status === 404) return make(404, "not_found");
  if (status === 409) return make(409, "conflict");
  return unavailable(`HTTP ${status}`);
}

async function call(cfg: BaseConfig, method: "GET" | "POST", path: string, body?: Json): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(new URL(`/v1/commerce${path}`, cfg.url), {
      method,
      headers: { authorization: `Bearer ${cfg.key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    throw unavailable(error instanceof Error && error.name === "TimeoutError" ? "no answer in time" : "the connection failed");
  }
  if (res.status >= 500 || res.status === 401 || res.status === 429) throw unavailable(`HTTP ${res.status}`);
  let json: unknown;
  try { json = await res.json(); } catch { throw unavailable("the reply was not JSON"); }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw unavailable("the reply was not an object");
  if (!res.ok) throw classify(res.status, json as Json);
  return json as Json;
}

const LEVELS = [0, 1, 2, 3];
const level = (v: unknown): Level => { if (!LEVELS.includes(v as number)) throw unavailable("the reply had no level"); return v as Level; };
const text = (v: unknown, what: string): string => { if (typeof v !== "string") throw unavailable(`the reply had no ${what}`); return v; };

/**
 * Who runs the action, read from a closed set. Money is Base's to run, so a reply that says anything else for it, an executor this adapter does
 * not know, or "Commerce" for an action Base reports as already run, is not understood: nothing is stored and nothing is run.
 */
function executorOf(r: Json, status: string, movesMoney: boolean): "base" | "commerce" {
  const executedBy = r.executedBy;
  if (executedBy !== "base" && executedBy !== "commerce") throw unavailable("the reply did not name who runs the action");
  if (executedBy !== "base" && (movesMoney || status === "executed")) throw unavailable(`the reply left ${movesMoney ? "a money action" : "an action Base already ran"} to Commerce`);
  return executedBy;
}

/** The key and the person behind it: Base applies its four-eyes rules to `principalId`, so two keys of one person (or an agent and the person it acts for) are one reviewer. */
const actorWire = (a: Actor) => ({ kind: a.kind, id: a.id, principalId: principalIdOf(a), display: a.display, role: a.role, onBehalfOf: a.onBehalfOf ?? null });
/** What Base needs to decide. The parameters themselves stay in Commerce; Base gets their digest and, for money, the amount. */
const subject = (action: string, params: Params, actor: Actor) => ({
  orgId: actor.orgId, action, movesMoney: isAction(action) ? ACTIONS[action].movesMoney : false, paramsSha256: paramsDigest(params), actor: actorWire(actor),
  ...(typeof params.amountMinor === "number" ? { amountMinor: params.amountMinor } : {}),
  ...(typeof params.currency === "string" ? { currency: params.currency } : {}),
});

export function baseGovernance(db: Db, cfg: BaseConfig, opts: { now?: () => Date } = {}): Governance {
  const now = opts.now ?? (() => new Date());

  /**
   * Base authorizes one action per request, and the parameters stay here, so it cannot see that a request also does another governed action
   * (policy.ts affectedActions): a credential move also edits the destination, and a subscription draft's commit may also cancel, pause or resume the
   * contract or move its next billing date. Asking Base about each one first is no guarantee: its rule can tighten between that look and the request.
   * Such a request is refused, with why, and its parts are asked for as their own actions. Null: the request does nothing else.
   */
  function separately(action: string, params: Params): string | null {
    const others = affectedActions(action, params);
    if (!others.length) return null;
    if (action === "cm.product.bulk_edit") return "Base approves price changes separately. Edit prices on the product page and omit them from the bulk edit.";
    if (action === "cm.shop.secret_set") return "Base approves these changes separately. Save the destination first, then set its credential.";
    return `Base approves each action on its own, and this ${action} also does ${others.join(" and ")}: make that change with its own action, then commit the draft without it.`;
  }

  async function preview(action: string, params: Params, actor: Actor): Promise<Decision> {
    const movesMoney = isAction(action) ? ACTIONS[action].movesMoney : false;
    const apart = separately(action, params);
    if (apart) return { decision: "deny", reason: apart, level: 0, movesMoney, code: "separate_approvals" };
    try {
      const r = await call(cfg, "POST", "/preview", subject(action, params, actor));
      const decision = text(r.decision, "decision");
      if (decision !== "allow" && decision !== "needs_approval" && decision !== "deny") throw unavailable("the reply had an unknown decision");
      return { decision, reason: text(r.reason, "reason"), level: level(r.level), movesMoney, ...(decision === "allow" ? { approval: "policy" as const } : {}) };
    } catch (error) {
      if (!(error instanceof GovernanceError)) throw error;
      return { decision: "deny", reason: error.message, level: 0, movesMoney, code: error.code };
    }
  }

  function assertNotActionLedgerRequest(request: Pick<GovRequest, "id" | "baseRequestId">): void {
    if (isActionLedgerRef(request.baseRequestId)) {
      throw new GovernanceError(
        409,
        "not_authorized_by_base",
        `request ${request.id} was authorized by Action Ledger and cannot be acted on in base mode`,
      );
    }
  }

  async function submit(input: { action: string; params: Params; actor: Actor; idempotencyKey: string }): Promise<GovRequest> {
    const { action, params, actor, idempotencyKey } = input;
    const digest = paramsDigest(params);
    const replay = await findByKey(db, actor.orgId, idempotencyKey, action, digest);
    if (replay) {
      if (isRunnable(replay.status)) assertNotActionLedgerRequest(replay);
      return replay;
    }
    const apart = separately(action, params);
    if (apart) throw new GovernanceError(409, "separate_approvals", apart);
    // A request that asked for a person is never run without one. The preview is a first look, not the guarantee: the hold travels with the request itself
    // (`requireApproval`), and an answer that is not "pending" is refused below, whatever the policy said a moment ago. A preview that could not be
    // answered is a refusal, not a permission to go on. An owner-only action an agent asks for is always held, whatever level Base sets: an owner
    // approves it (run.ts requireOwnerApproval checks who did before it runs).
    const hold = actor.requireApproval === true || (isOwnerOnly(action) && actor.kind === "agent");
    if (hold) {
      const looked = await preview(action, params, actor);
      if (looked.decision === "deny") throw new GovernanceError(looked.code === "decider_unavailable" ? 503 : 403, looked.code ?? "denied", looked.reason);
      if (looked.decision === "allow") {
        throw new GovernanceError(409, "approval_hold_unavailable", `Base would run ${action} without a person, and it cannot be held for one: make Base's policy require approval for it`);
      }
    }
    let r: Json;
    // The database's clock, as an order edit's place in the order's timeline is (orders/edit-session.ts commitSession): a clock per process could order them wrongly.
    const askedAt = opts.now ? now() : await databaseTime(db);
    // Where Base is asked among the order's money writes: the order's lock gives it a number from the sequence edits, refunds and payments take theirs
    // from, so the late-Base rule (orders/edit-balance.ts) compares numbers, never a time on one clock with a time on another.
    const askedSeq = action === "cm.payment.refund" ? await baseRefundAskSeq(db, actor.orgId, params) : null;
    try {
      r = await call(cfg, "POST", "/requests", { ...subject(action, params, actor), idempotencyKey, ...(hold ? { requireApproval: true } : {}) });
    } catch (error) {
      if (error instanceof BaseRefusal) await recordDenied(db, "base", actor.orgId, action, actor, digest, error.message, error.code);
      throw error;
    }
    const status = text(r.status, "status");
    if (status !== "approved" && status !== "pending" && status !== "executed") throw unavailable("the reply had an unknown status");
    if (!isAction(action)) throw new GovernanceError(403, "unknown_action", `${action} is not a governed action`);
    if (hold && status !== "pending") {
      throw new GovernanceError(409, "approval_hold_unavailable", `Base did not hold ${action} for a person, as it was asked to: Commerce did not run it`);
    }
    const executor = executorOf(r, status, ACTIONS[action].movesMoney);
    const inserted = await insertRequest(db, "base", {
      orgId: actor.orgId, action, params, paramsSha256: digest, movesMoney: ACTIONS[action].movesMoney, level: level(r.level), requester: actor, idempotencyKey,
      status, executor, approval: status === "pending" ? null : "policy",
      reason: text(r.reason, "reason"), baseRequestId: text(r.id, "id"), now: now(), askedAt, askedSeq,
    });
    if (isRunnable(inserted.status)) assertNotActionLedgerRequest(inserted);
    return inserted;
  }

  async function decide(orgId: string, requestId: string, approver: Actor, verdict: "approve" | "reject", note?: string): Promise<GovRequest> {
    if (approver.orgId !== orgId) throw new GovernanceError(403, "approver_wrong_org", "the approver belongs to another org");
    await expireDue(db, orgId, "base", now());
    const current = await requireRequest(db, orgId, requestId);
    assertNotActionLedgerRequest(current);
    if (current.status !== "pending") throw new GovernanceError(409, current.status === "expired" ? "expired" : "already_decided", `the request is ${current.status}, not pending`);
    const r = await call(cfg, "POST", `/requests/${encodeURIComponent(current.baseRequestId ?? "")}/decide`, { approver: actorWire(approver), verdict, note: note ?? null });
    const status = text(r.status, "status");
    if (status !== "approved" && status !== "rejected" && status !== "executed") throw unavailable("the reply had an unknown status");
    const executor = status === "rejected" ? current.executor : executorOf(r, status, current.movesMoney);
    return withTx(db, async (tx) => {
      const locked = await requireRequest(tx, orgId, requestId, true);
      if (locked.status !== "pending") return locked;
      return recordDecision(tx, "base", locked, { verdict: status === "rejected" ? "reject" : "approve", approver, note, executor, executed: status === "executed", now: now() });
    }, { orgId });
  }

  const sendReport = (baseRequestId: string, outcome: Outcome) => call(cfg, "POST", `/requests/${encodeURIComponent(baseRequestId)}/report`, { outcome });
  /** What a failed send means for a queued report: Base could not be asked (try again), it already has the end (done), or it said no (stop). */
  const failureOf = (error: unknown): SendFailure => {
    if (error instanceof GovernanceError && error.code === "decider_unavailable") return { kind: "unavailable", code: error.code, message: error.message, error };
    // 400: Base calls the report invalid. That is not an answer about the request: a corrected report may be taken, so it is tried again later, not refused for good.
    if (error instanceof GovernanceError && error.status === 400) return { kind: "invalid", code: error.code, message: error.message, error };
    if (error instanceof GovernanceError) return { kind: error.code === "already_settled" ? "already_settled" : "refused", code: error.code, message: error.message, error };
    return { kind: "unavailable", code: "send_failed", message: error instanceof Error ? error.message : String(error) };
  };

  const send = (baseRequestId: string, outcome: Outcome) => sendReport(baseRequestId, outcome).then(() => null, failureOf);
  const sendTimeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const report = (orgId: string, requestId: string, outcome: Outcome) => reportOutcome(db, { orgId, requestId }, outcome, send, now, sendTimeoutMs);
  const deliverOutcomes = (opts: { orgId?: string; limit?: number } = {}) => deliverDue(db, send, now, { ...opts, sendTimeoutMs });

  /** A pending request may have been decided in Base's own screen: ask, and take the answer. A Base that cannot be asked leaves the request as it is. */
  async function get(orgId: string, requestId: string): Promise<GovRequest> {
    await expireDue(db, orgId, "base", now());
    const current = await requireRequest(db, orgId, requestId);
    if (isRunnable(current.status)) {
      assertNotActionLedgerRequest(current);
      return current;
    }
    if (current.status !== "pending" || !current.baseRequestId || isActionLedgerRef(current.baseRequestId)) return current;
    try {
      const r = await call(cfg, "GET", `/requests/${encodeURIComponent(current.baseRequestId)}`);
      const status = r.status;
      if (status !== "approved" && status !== "rejected" && status !== "executed") return current;
      const executor = status === "rejected" ? current.executor : executorOf(r, status, current.movesMoney);
      return await withTx(db, async (tx) => {
        const locked = await requireRequest(tx, orgId, requestId, true);
        if (locked.status !== "pending") return locked;
        return recordDecision(tx, "base", locked, {
          verdict: status === "rejected" ? "reject" : "approve", approver: { id: typeof r.approverId === "string" ? r.approverId : "base" }, executor, executed: status === "executed", now: now(),
        });
      }, { orgId });
    } catch (error) {
      logger.warn("governance.base_refresh_failed", { orgId, requestId, reason: error instanceof Error ? error.message : String(error) });
      return current;
    }
  }

  return orgBound({
    mode: "base", preview, submit, decide, report, deliverOutcomes, get,
    list: async (orgId, status) => { await expireDue(db, orgId, "base", now()); return listRequests(db, orgId, status); },
    count: (orgId, status) => countRequests(db, orgId, status, now()),
  });
}
