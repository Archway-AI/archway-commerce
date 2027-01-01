// Actions only a person may ask for (events/manifest.ts PERSON_ONLY lists them for the operator manifest). The route's planner refuses an agent
// key before anything is stored or counted (lesson 9), and the executor refuses again, so a request that reached the ledger by any other way
// (an approval, a replay) does not run for an agent either (lesson 19).
import { UserError } from "../admin/input.ts";
import type { Actor } from "./port.ts";
import { GovernanceError, isOwnerPerson } from "./port.ts";
import type { Executor } from "./run.ts";

/** In a route's planner: a 403 for anyone but a person. */
export function requirePerson(actor: Pick<Actor, "kind">, what: string): void {
  if (actor.kind !== "person") throw new UserError(403, `Only a person can ${what}`, { code: "ACCESS_DENIED" });
}

export const EVIDENCE_ACTION = "cm.finance.dispute_evidence.submit";
export const RECONCILIATION_RESOLVE_ACTION = "cm.payment.reconciliation_resolve";

export const isAuthorizationWrite = (action: string) => action === "cm.orders.capture" || action === "cm.orders.void";

export const isRoutingWrite = (action: string) =>
  action.startsWith("cm.payments.paypal_connect.") || action.startsWith("cm.payments.stripe_connect.") || action === "cm.payments.create_routing_rule" || action === "cm.payments.retire_routing_rule";

/** Around an executor: the requester must be a person. */
export const personOnly = (what: string, run: Executor): Executor => async (ctx, params) => {
  if (ctx.requester.kind !== "person") throw new GovernanceError(403, "person_only", `only a person can ${what}`);
  return run(ctx, params);
};

/**
 * Subscription actions closed to operator agents (Admin drafts, a new contract, the next billing date, unskip, a billing
 * attempt). An agent key that is not an app is refused before the decider is asked anything, in either governance mode and at any policy level: a
 * billing attempt moves money, so in base mode it would otherwise go to Base, which runs it. An app passes here only because its request is checked
 * twice more: for write_own_subscription_contracts (src/apps/scopes.ts) and for owning the contract or draft (src/subscriptions/ownership.ts), before
 * it is submitted and again as it runs. Skip is not one: an agent may skip, as on m1/v1.
 */
export const SUBSCRIPTION_PERSON_ONLY: ReadonlySet<string> = new Set([
  "cm.subscription.draft_open", "cm.subscription.draft_edit", "cm.subscription.draft_commit", "cm.subscription.set_next_billing_date", "cm.subscription.unskip",
  "cm.subscription.fail", "cm.subscription.create", "cm.subscription.atomic_create", "cm.subscription.billing_cycle_batch", "cm.subscription.billing_attempt_create",
]);
export const SUBSCRIPTION_PERSON_ONLY_REASON = "Only a person can run this subscription action";

/** The Customer Account API identifies the signed-in shopper by the same id in both fields. Operator keys have UUID ids. */
export function subscriptionCustomerId(actor: Actor): string | undefined {
  if (actor.kind !== "agent" || actor.app || actor.role !== "agent" || actor.onBehalfOf !== actor.id) return undefined;
  return /^customer:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(actor.id)?.[1];
}

export const subscriptionRefusalReason = (action: string) => action === "cm.subscription.select_delivery"
  ? "Only the signed-in customer can select a delivery method"
  : SUBSCRIPTION_PERSON_ONLY_REASON;

export function refusesSubscriptionActor(action: string, actor: Actor): boolean {
  if (action === "cm.subscription.select_delivery") return !subscriptionCustomerId(actor);
  return SUBSCRIPTION_PERSON_ONLY.has(action) && actor.kind !== "person" && !actor.app &&
    !(action === "cm.subscription.unskip" && subscriptionCustomerId(actor));
}

export function requireSubscriptionPerson(action: string, actor: Actor): void {
  if (refusesSubscriptionActor(action, actor)) throw new GovernanceError(403, "person_only", subscriptionRefusalReason(action));
}

/** Which app owns a subscription contract (contracts.ts assignContractApp) is the shop owner's to say: no staff person, agent key or app. */
export const ASSIGN_CONTRACT_APP = "cm.subscription.assign_app";
export const ASSIGN_CONTRACT_APP_REASON = "Only an owner can choose which app owns a subscription contract";
export const refusesContractAppAssigner = (action: string, actor: Actor): boolean => action === ASSIGN_CONTRACT_APP && !isOwnerPerson(actor);

/** Before the contract's app is changed: on submit, and for the requester and any runner of an approved request. */
export function requireContractAppAssigner(action: string, actor: Actor): void {
  if (refusesContractAppAssigner(action, actor)) throw new GovernanceError(403, "owner_only", ASSIGN_CONTRACT_APP_REASON);
}

/**
 * Who may run an approved subscription request (runApproved's `by`): anyone the action allows, except an app running a request it did not ask for. An
 * app's ownership is checked against the requester, so an app running a person's request would act on contracts it does not own.
 */
export function requireSubscriptionRunner(action: string, by: Actor, requester: Actor): void {
  requireSubscriptionPerson(action, by);
  if (subscriptionCustomerId(by) && (action === "cm.subscription.unskip" || action === "cm.subscription.select_delivery") && by.id !== requester.id) {
    throw new GovernanceError(403, "person_only", subscriptionRefusalReason(action));
  }
  if (by.app && action.startsWith("cm.subscription.") && by.app.appId !== requester.app?.appId) {
    throw new GovernanceError(403, "person_only", subscriptionRefusalReason(action));
  }
}
