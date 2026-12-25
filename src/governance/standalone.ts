// The standalone decider: Commerce decides by itself, with the rules in policy.ts. Used when Commerce is not connected to Base, and the
// default. The checks are the same ones Base makes (who may approve, who may not); only the decider is Commerce.
import { eq } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, shops } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { actionDef, ACTIONS, currencyOfParams, isAction, isOwnerOnly } from "./actions.ts";
import { paramsDigest } from "./canonical.ts";
import { countRequests, expireDue, findByKey, heldRequests, insertRequest, isRunnable, listRequests, openInBase, recordDecision, recordDenied, requireRequest, settleRequest } from "./ledger.ts";
import { withOrg } from "../db/org-scope.ts";
import { orgBound } from "./org-bound.ts";
import { GovernanceError, isOwnerPerson, principalIdOf } from "./port.ts";
import type { Actor, Decision, Governance, GovRequest, Outcome, Params } from "./port.ts";
import { delegatorMayApprove, evaluate, OWNER_ONLY_REASON, parseOverrides, PolicyError, ruleFor, rulesWith } from "./policy.ts";
import type { Rules } from "./policy.ts";

/** The org's rules: the defaults, with the org's own row laid over them. Throws PolicyError when the row does not parse. */
export async function rulesOf(db: Db, orgId: string): Promise<Rules> {
  const [row] = await db.select({ rules: govPolicy.rules }).from(govPolicy).where(eq(govPolicy.orgId, orgId));
  return rulesWith(row ? parseOverrides(row.rules) : {});
}

const policyDenied = (e: PolicyError, action: string): Decision =>
  ({ decision: "deny", reason: `this org's policy row is not valid (${e.message}); nothing is allowed until it is fixed`, level: 0, movesMoney: isAction(action) ? ACTIONS[action].movesMoney : false, code: "policy_invalid" });

/** The one governed action that works while Base holds requests for a shop: it is how an owner ends them. */
export const CLOSE_ACTION = "cm.approval.close";

/**
 * Standalone does not take Base's decisions, so it must not decide, run or settle what Base still holds: Base would wait for a person who has already been
 * asked here, or for an outcome nobody will send. A request Commerce made itself (no Base request id) is not held.
 */
export const heldByBase = (r: Pick<GovRequest, "baseRequestId" | "status">): boolean => r.baseRequestId !== null && (r.status === "pending" || isRunnable(r.status));
export const heldByBaseError = (id: string) => new GovernanceError(409, "pending_in_base",
  `request ${id} is still open in Base, and this server no longer takes Base's decisions, so it cannot decide, run or settle it. An owner can end it here: POST /approvals/${id}/close with a reason (Base is told nothing). Or return this server to ARCHWAY_GOVERNANCE=base, so that Base decides it`);

/**
 * The per-shop guard. While Base holds requests for a shop (see `heldByBase`, and an ended request whose outcome is queued for Base counts too) the shop's governed
 * writes are refused with 409 `pending_in_base`, which names how many and which, and how to end them. Other shops are not touched, and the server starts either
 * way: it asks the database nothing at start. A check that cannot be made refuses the write (503 `guard_unavailable`): not knowing is not permission.
 * Mode is one environment variable read at start-up; there is no per-shop switch yet.
 */
export function assertShopNotHeldByBase(db: Queryable, orgId: string): Promise<void> {
  // Bound to the shop: under the production role an unbound count would read no rows and let the write through.
  return withOrg(orgId, () => assertShopNotHeldByBaseOnce(db, orgId));
}

async function assertShopNotHeldByBaseOnce(db: Queryable, orgId: string): Promise<void> {
  let open: { orgId: string; count: number }[];
  let held: Awaited<ReturnType<typeof heldRequests>> = [];
  try { open = await openInBase(db, orgId); } catch (error) {
    logger.error("governance.held_check_failed", error, { orgId });
    throw new GovernanceError(503, "guard_unavailable", "this server could not check whether Base still holds requests for this shop, so nothing was allowed and nothing was done");
  }
  if (!open.length) return;
  const total = open.reduce((n, o) => n + o.count, 0);
  try { held = await heldRequests(db, orgId); } catch { /* the count is enough to refuse */ }
  const named = held.map((r) => `${r.id} (${r.action}, ${r.status})`).join(", ");
  throw new GovernanceError(409, "pending_in_base",
    `Base still holds ${total} request${total === 1 ? "" : "s"} for this shop${named ? `: ${named}${total > held.length ? ", ..." : ""}` : ""}. `
    + "This shop's local writes are paused until these requests end. Decide and settle them in Base with ARCHWAY_GOVERNANCE=base. In standalone mode an owner can end each one here: POST /approvals/{id}/close with a reason "
    + "(cm.approval.close; Base is told nothing). Nothing was changed.");
}

export function standaloneGovernance(db: Db, opts: { now?: () => Date } = {}): Governance {
  const now = opts.now ?? (() => new Date());

  async function preview(action: string, params: Params, actor: Actor): Promise<Decision> {
    try {
      const rules = await rulesOf(db, actor.orgId);
      let currency = currencyOfParams(params);
      if (!currency && isAction(action) && actionDef(action).measureUnit === "minor") {
        const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, actor.orgId));
        currency = shop?.currency ?? null;
      }
      return evaluate(rules, action, params, actor, currency);
    } catch (e) {
      if (e instanceof PolicyError) return policyDenied(e, action);
      throw e;
    }
  }

  async function submit(input: { action: string; params: Params; actor: Actor; idempotencyKey: string }): Promise<GovRequest> {
    const { action, params, actor, idempotencyKey } = input;
    // Base still holds requests for this shop: nothing new is asked here until they are ended (except how to end them).
    if (action !== CLOSE_ACTION) await assertShopNotHeldByBase(db, actor.orgId);
    const digest = paramsDigest(params);
    const replay = await findByKey(db, actor.orgId, idempotencyKey, action, digest);
    if (replay) return replay;
    const d = await preview(action, params, actor);
    if (d.decision === "deny" || !isAction(action)) {
      await recordDenied(db, "standalone", actor.orgId, action, actor, digest, d.reason, d.code);
      throw new GovernanceError(403, d.code ?? "denied", d.reason);
    }
    const self = d.approval === "self_owner";
    return insertRequest(db, "standalone", {
      orgId: actor.orgId, action, params, paramsSha256: digest, movesMoney: d.movesMoney, level: d.level, requester: actor, idempotencyKey,
      status: d.decision === "allow" ? "approved" : "pending", executor: "commerce", approval: d.decision === "allow" ? (self ? "self_owner" : "policy") : null,
      approverId: self ? actor.id : null, reason: d.reason, note: self ? "self-approved by owner" : null, now: now(),
    });
  }

  async function decide(orgId: string, requestId: string, approver: Actor, verdict: "approve" | "reject", note?: string): Promise<GovRequest> {
    if (approver.orgId !== orgId) throw new GovernanceError(403, "approver_wrong_org", "the approver belongs to another org");
    await expireDue(db, orgId, "standalone", now());
    let rules: Rules;
    try { rules = await rulesOf(db, orgId); } catch (e) {
      if (e instanceof PolicyError) throw new GovernanceError(403, "policy_invalid", `this org's policy row is not valid (${e.message})`);
      throw e;
    }
    return withTx(db, async (tx) => {
      const current = await requireRequest(tx, orgId, requestId, true);
      if (heldByBase(current)) throw heldByBaseError(current.id);
      if (current.action !== CLOSE_ACTION) await assertShopNotHeldByBase(tx, orgId);
      if (current.status !== "pending") throw new GovernanceError(409, current.status === "expired" ? "expired" : "already_decided", `the request is ${current.status}, not pending`);
      if (approver.kind !== "person" || (approver.role !== "owner" && approver.role !== "staff")) throw new GovernanceError(403, "approver_not_person", "only a person who is an owner or staff may approve or reject");
      if (verdict === "approve" && isOwnerOnly(current.action) && !isOwnerPerson(approver)) throw new GovernanceError(403, "owner_only", OWNER_ONLY_REASON);
      // People, not keys (H4): two keys of one person are one person, whether she made the request herself or her agent did.
      if (principalIdOf(approver) === principalIdOf(current.requester)) {
        if (current.requester.kind !== "agent") throw new GovernanceError(403, "self_approval", "a request cannot be decided by the one who made it");
        if (!delegatorMayApprove(ruleFor(rules, current.action, current.params))) throw new GovernanceError(403, "delegator_cannot_approve", "this action needs a second person: the person the agent acts for may not decide it");
      }
      return recordDecision(tx, "standalone", current, { verdict, approver, note, now: now() });
    }, { orgId });
  }

  return orgBound({
    mode: "standalone",
    preview,
    submit,
    decide,
    async report(orgId: string, requestId: string, outcome: Outcome) {
      const current = await requireRequest(db, orgId, requestId);
      if (heldByBase(current)) throw heldByBaseError(current.id);
      return settleRequest(db, "standalone", orgId, requestId, outcome);
    },
    async get(orgId, requestId) {
      await expireDue(db, orgId, "standalone", now());
      return requireRequest(db, orgId, requestId);
    },
    async list(orgId, status) {
      await expireDue(db, orgId, "standalone", now());
      return listRequests(db, orgId, status);
    },
    async count(orgId, status) {
      return countRequests(db, orgId, status, now());
    },
  });
}

