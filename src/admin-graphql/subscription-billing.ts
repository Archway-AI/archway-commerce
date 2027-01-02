// Billing a subscription contract in the Admin GraphQL API (CORE-SUB-1 phase 3, CORE-SUB-2): its upcoming billing cycles, skipping the next one or giving
// a skipped one back, and moving its next charge. The cycles are the ones the Customer Account API lists (src/subscriptions/customer-api.ts cyclesOf), and a skip runs the
// same governed action, so both APIs agree. Every write is a governed action; this file parses Shopify's input and shows the result.
//
// subscriptionBillingAttemptCreate claims a cycle once and pays its open Stripe invoice, or waits for Stripe's schedule (src/subscriptions/cycle-charges.ts).
//
// Not here: a cycle's edited contract and its own attempts, and cycles already billed (a cycle is listed from the next billing date on).
import { and, eq } from "drizzle-orm";
import { subscriptionContracts } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { addInterval } from "../subscriptions/contracts.ts";
import type { ContractRow } from "../subscriptions/contracts.ts";
import { planCycleForContract } from "../subscriptions/cycle-charges.ts";
import { findMitCycleTarget } from "../subscriptions/mit-scheduler.ts";
import type { MitCycleTarget } from "../subscriptions/mit-scheduler.ts";
import { cycleNode, cyclesOf, selectNextCycle, selectSkippedCycle } from "../subscriptions/customer-api.ts";
import type { Cycle } from "../subscriptions/customer-api.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { emptyConnection, paginate } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { attemptNode, contractNode, findContract, findReadableContract, findShownAttempt } from "./subscriptions.ts";

/** How far ahead cycles are listed: the next 100 unbilled ones (about two years of weekly billing). */
const CYCLE_HORIZON = 100;

type Selector = { index?: number | null; date?: string | null };
const error = (field: string[], message: string, code = "INVALID"): GenericUserError => ({ field, message, code });

/** The contract as it is now, read past the request's cache (a write in this request changed it). */
async function freshContract(ctx: AdminGraphqlCtx, id: string): Promise<ContractRow> {
  const t = subscriptionContracts;
  return (await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, id))))[0];
}

const billingCycleNode = (ctx: AdminGraphqlCtx, c: ContractRow, x: Cycle) => ({ ...cycleNode(c, x), sourceContract: () => contractNode(ctx, c) });
const endOf = (c: ContractRow, x: Cycle) => addInterval(x.at, c.billingInterval, c.billingIntervalCount).getTime();

/** The cycle a selector names among the upcoming ones: by its index, or the one a date falls in. */
function selected(c: ContractRow, selector: Selector): Cycle | undefined {
  const cycles = cyclesOf(c, CYCLE_HORIZON);
  if (selector.index != null) return cycles.find((x) => x.index === selector.index);
  if (selector.date == null) return undefined;
  const at = new Date(selector.date).getTime();
  return cycles.find((x) => x.at.getTime() <= at && at < endOf(c, x));
}

const INVALID_ONLY = new Set(["INVALID"]);
/** Shopify's BillingAttemptUserErrorCode values this mutation answers with. */
const BILLING_ATTEMPT_CODES = new Set([
  "INVALID", "BLANK", "CONTRACT_NOT_FOUND", "ORIGIN_TIME_BEFORE_CONTRACT_CREATION", "CYCLE_INDEX_OUT_OF_RANGE", "CYCLE_START_DATE_OUT_OF_RANGE",
  "BILLING_CYCLE_CHARGE_BEFORE_EXPECTED_DATE", "BILLING_CYCLE_SKIPPED", "CONTRACT_TERMINATED", "CONTRACT_PAUSED",
]);

type AttemptInput = {
  idempotencyKey: string; originTime?: string | null; billingCycleSelector?: Selector | null; paymentProcessingPolicy?: string | null; inventoryPolicy?: string | null;
};

export const subscriptionBillingQueryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  subscriptionBillingCycles: async (_p, args: PageArgs & {
    contractId: string; billingCyclesIndexRangeSelector?: { startIndex: number; endIndex: number } | null;
    billingCyclesDateRangeSelector?: { startDate: string; endDate: string } | null;
  }, ctx) => {
    const c = await findReadableContract(ctx, args.contractId);
    if (!c) return emptyConnection();
    const byIndex = args.billingCyclesIndexRangeSelector;
    const byDate = args.billingCyclesDateRangeSelector;
    const [from, to] = byDate ? [new Date(byDate.startDate).getTime(), new Date(byDate.endDate).getTime()] : [0, 0];
    const cycles = cyclesOf(c, CYCLE_HORIZON).filter((x) => byIndex
      ? x.index >= byIndex.startIndex && x.index <= byIndex.endIndex
      : byDate ? x.at.getTime() >= from && x.at.getTime() <= to : true);
    // Both sort keys order the cycles the same way: a cycle's id is its index.
    return paginate("SubscriptionBillingCycle", cycles, (x) => String(x.index), args, (x) => billingCycleNode(ctx, c, x));
  },
  subscriptionBillingCycle: async (_p, { billingCycleInput }: { billingCycleInput: { contractId: string; selector: Selector } }, ctx) => {
    const c = await findReadableContract(ctx, billingCycleInput.contractId);
    const x = c ? selected(c, billingCycleInput.selector) : undefined;
    return c && x ? billingCycleNode(ctx, c, x) : null;
  },
};

type ScheduleEdit = {
  billingCycleInput: { contractId: string; selector: Selector };
  input: { reason: string; skip?: boolean | null; billingDate?: string | null };
};

// Only a single upcoming skip or restoration is representable. Moving the contract's
// next charge would also move later cycles, so it cannot implement a per-cycle date edit.
async function scheduleEdit(_parent: unknown, args: ScheduleEdit, ctx: AdminGraphqlCtx) {
  const { billingCycleInput, input } = args;
  const { contractId, selector } = billingCycleInput;
  const refused = (field: string[], message: string, code = "INVALID") =>
    ({ billingCycle: null, userErrors: [error(field, message, code)] });
  const field = ["billingCycleInput", "selector"];
  if ((selector.date == null) === (selector.index == null)) return refused(field, "Choose a billing cycle by index or date");
  if (input.billingDate != null) {
    return input.skip ? refused(["input", "billingDate"], "A skipped cycle cannot have a billing date", "BILLING_DATE_SET_ON_SKIPPED")
      : refused(["input", "billingDate"], "Editing one cycle's billing date is unsupported");
  }
  if (input.skip == null) return refused(["input"], "Give a schedule change", "EMPTY_BILLING_CYCLE_EDIT_SCHEDULE_INPUT");
  const c = await findReadableContract(ctx, contractId);
  if (!c) return refused(["billingCycleInput", "contractId"], "Subscription contract does not exist");
  const action = input.skip ? "cm.subscription.skip" : "cm.subscription.unskip";
  const digest = paramsDigest(args);
  const prior = await findPriorGovRequest(ctx, action);
  let target: Cycle;
  let params: Params;
  if (prior?.scheduleDigest === digest && prior.contractId === c.id) {
    params = prior;
    target = { index: Number(prior.cycleIndex), at: new Date(String(prior.expectedCycleAt ?? prior.skippedAt)), skipped: input.skip };
  } else {
    const chosen = input.skip ? selectNextCycle(c, selector) : selectSkippedCycle(c, selector);
    if ("error" in chosen) return refused(field, chosen.error);
    target = { ...chosen.next, skipped: input.skip };
    const at = target.at.toISOString();
    params = {
      contractId: c.id, cycleIndex: target.index, reason: input.reason, scheduleDigest: digest,
      ...(input.skip ? { customerId: null, by: "staff", expectedCycleAt: at } : { skippedAt: at }),
    };
  }
  const ran = await runGoverned(ctx, action, params, { field, allowedCodes: INVALID_ONLY });
  if (!ran.ok) return { billingCycle: null, userErrors: ran.userErrors };
  ctx.memo.clear();
  return { billingCycle: billingCycleNode(ctx, await freshContract(ctx, c.id), target), userErrors: [] };
}

export const subscriptionBillingMutationResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  subscriptionBillingCycleScheduleEdit: scheduleEdit,
  subscriptionContractSetNextBillingDate: async (_p, { contractId, date }: { contractId: string; date: string }, ctx) => {
    const c = await findContract(ctx, contractId);
    if (!c) return { contract: null, userErrors: [error(["contractId"], "Subscription contract does not exist")] };
    const ran = await runGoverned(ctx, "cm.subscription.set_next_billing_date", { contractId: c.id, date }, { field: ["contractId"], allowedCodes: INVALID_ONLY });
    if (!ran.ok) return { contract: null, userErrors: ran.userErrors };
    return { contract: contractNode(ctx, await freshContract(ctx, c.id)), userErrors: [] };
  },

  /** Only the next cycle can be skipped, as in the Customer Account API: the same choice of cycle and the same governed skip. */
  subscriptionBillingCycleSkip: async (_p, { billingCycleInput }: { billingCycleInput: { contractId: string; selector: Selector } }, ctx) => {
    const c = await findContract(ctx, billingCycleInput.contractId);
    if (!c) return { billingCycle: null, userErrors: [error(["billingCycleInput", "contractId"], "Subscription contract does not exist")] };
    const chosen = selectNextCycle(c, billingCycleInput.selector);
    if ("error" in chosen) return { billingCycle: null, userErrors: [error(["billingCycleInput", "selector"], chosen.error)] };
    const ran = await runGoverned(ctx, "cm.subscription.skip", { contractId: c.id, customerId: null, by: "staff", expectedCycleAt: chosen.next.at.toISOString() },
      { field: ["billingCycleInput", "contractId"], allowedCodes: INVALID_ONLY });
    if (!ran.ok) return { billingCycle: null, userErrors: ran.userErrors };
    return { billingCycle: billingCycleNode(ctx, await freshContract(ctx, c.id), { ...chosen.next, skipped: true }), userErrors: [] };
  },

  /**
   * Bills a cycle at most once, whatever the idempotency key: the first call claims it, and every later call for that cycle is answered with that
   * claim. The attempt is not ready until Stripe says how the cycle's invoice went; the order is made then, by the renewal path. originTime and
   * inventoryPolicy are kept or ignored: the renewal path's stock rules apply.
   */
  subscriptionBillingAttemptCreate: async (_p, { subscriptionContractId, subscriptionBillingAttemptInput: input }: { subscriptionContractId: string; subscriptionBillingAttemptInput: AttemptInput }, ctx) => {
    const refused = (userErrors: GenericUserError[]) => ({ subscriptionBillingAttempt: null, userErrors });
    const field = ["subscriptionBillingAttemptInput"];
    if (input.idempotencyKey.trim() === "") return refused([error([...field, "idempotencyKey"], "Idempotency key can't be blank", "BLANK")]);
    if (input.paymentProcessingPolicy === "SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER") {
      return refused([error([...field, "paymentProcessingPolicy"], "A renewal is billed through Stripe: an order without its payment cannot be made")]);
    }
    const c = await findContract(ctx, subscriptionContractId);
    if (!c) return refused([error(["subscriptionContractId"], "Subscription contract does not exist", "CONTRACT_NOT_FOUND")]);
    const pick = input.billingCycleSelector;
    const selector = pick ? { index: pick.index ?? null, date: pick.date ?? null } : null;
    const requestDigest = paramsDigest({
      contractId: c.id,
      idempotencyKey: input.idempotencyKey,
      originTime: input.originTime ?? null,
      selector,
    });
    const prior = await findPriorGovRequest(ctx, "cm.subscription.billing_attempt_create");
    const matchesLegacyPrior =
      prior !== null &&
      prior.requestDigest === undefined &&
      prior.expectedInvoiceId === undefined &&
      prior.mitTarget === undefined &&
      (prior.originTime ?? null) === (input.originTime ?? null) &&
      (prior.cycleDate ?? null) === (pick?.date ?? null) &&
      (pick?.index != null
        ? prior.cycleIndex === pick.index
        : c.billingEngine === "archway_mit"
          ? typeof prior.cycleIndex === "number"
          : (prior.cycleIndex ?? null) === null);
    let params: Params;
    if (
      prior !== null &&
      prior.contractId === c.id &&
      prior.idempotencyKey === input.idempotencyKey &&
      (prior.requestDigest === requestDigest || matchesLegacyPrior)
    ) {
      params = prior;
    } else {
      let cycleIndex: number | null = pick?.index ?? (c.billingEngine === "archway_mit" ? c.cyclesBilled : null);
      let expectedInvoiceId: string | undefined;
      let mitTarget: MitCycleTarget | undefined;
      if (c.billingEngine === "stripe_billing") {
        const planned = await planCycleForContract(ctx.db, ctx.orgId, c, selector, new Date());
        if (planned.kind === "pay") {
          cycleIndex = planned.index;
          expectedInvoiceId = planned.invoiceId;
        } else if (planned.kind === "claimed" && planned.claim.stripeInvoiceId) {
          cycleIndex = planned.claim.cycleIndex;
          expectedInvoiceId = planned.claim.stripeInvoiceId;
        }
      } else if (c.billingEngine === "archway_mit" && cycleIndex !== null && ctx.runtime.gov.mode === "action_ledger") {
        const foundTarget = await findMitCycleTarget(ctx.db, ctx.orgId, c, cycleIndex);
        if (foundTarget) mitTarget = foundTarget;
      }
      params = {
        contractId: c.id,
        idempotencyKey: input.idempotencyKey,
        originTime: input.originTime ?? null,
        cycleIndex,
        cycleDate: pick?.date ?? null,
        requestDigest,
        ...(expectedInvoiceId !== undefined ? { expectedInvoiceId } : {}),
        ...(mitTarget !== undefined ? { mitTarget } : {}),
      };
    }
    const ran = await runGoverned(ctx, "cm.subscription.billing_attempt_create", params, { field: ["subscriptionContractId"], allowedCodes: BILLING_ATTEMPT_CODES });
    if (!ran.ok) return refused(ran.userErrors);
    const made = shownBody(ran.result) as { claimId: string } | { attemptId: string };
    const shown = await findShownAttempt(ctx, "claimId" in made ? made.claimId : made.attemptId);
    return { subscriptionBillingAttempt: shown ? attemptNode(ctx, shown) : null, userErrors: [] };
  },

  /** A skipped cycle still ahead, by its index or a date in it. The governed unskip checks the rest (the last skip first) under the contract's lock. */
  subscriptionBillingCycleUnskip: async (_p, { billingCycleInput }: { billingCycleInput: { contractId: string; selector: Selector } }, ctx) => {
    const refused = (message: string) => ({ billingCycle: null, userErrors: [error(["billingCycleInput", "selector"], message)] });
    const c = await findContract(ctx, billingCycleInput.contractId);
    if (!c) return { billingCycle: null, userErrors: [error(["billingCycleInput", "contractId"], "Subscription contract does not exist")] };
    const { index, date } = billingCycleInput.selector;
    if (index != null && index < c.cyclesBilled) return refused("This billing cycle is already billed");
    if (index == null && date != null && new Date(date).getTime() < Date.now()) return refused("This billing cycle is in the past");
    const x = selected(c, billingCycleInput.selector);
    if (!x) return refused("Billing cycle not found");
    if (!x.skipped) return refused("This billing cycle is not skipped");
    const ran = await runGoverned(ctx, "cm.subscription.unskip", { contractId: c.id, skippedAt: x.at.toISOString() },
      { field: ["billingCycleInput", "selector"], allowedCodes: INVALID_ONLY });
    if (!ran.ok) return { billingCycle: null, userErrors: ran.userErrors };
    return { billingCycle: billingCycleNode(ctx, await freshContract(ctx, c.id), { ...x, skipped: false }), userErrors: [] };
  },
};
