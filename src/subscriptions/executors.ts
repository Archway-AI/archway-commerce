// What each subscription action does when governance lets it run (src/governance/executors.ts spreads this into buildExecutors).
// Contract actions select the stored billing engine before requiring a provider client.
import { installationGrant } from "../apps/installation-grant.ts";
import { recordBillingBatch } from "./billing-batch.ts";
import { selectDelivery } from "./customer-delivery.ts";
import { object, WriteError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import type { EnvironmentTag } from "../checkout/environment.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import type { Actor } from "../governance/port.ts";
import { subscriptionCustomerId } from "../governance/person-only.ts";
import { isOwnerPerson } from "../governance/port.ts";
import { assignContractApp, changeContract, setNextBillingDate, unskipContract } from "./contracts.ts";
import { billCycle, type ExpectedInvoiceTarget } from "./cycle-charges.ts";
import type { MitCycleTarget } from "./mit-scheduler.ts";
import type { BulkCycleTarget } from "../db/schema.ts";
import type { ContractAction } from "./contracts.ts";
import { abandonSubscription, commitDraft, createContract, editDraft, openDraft, openNewDraft } from "./drafts.ts";
import type { MadeSubscription } from "./drafts.ts";
import type { DraftCommit, DraftEdit, LineInput, NewContract } from "./drafts.ts";
import { changeMembership, createGroup, deleteGroup, groupInput, updateGroup } from "./plans.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
/** The requesting app's id, which every contract and draft action checks against the row it changes under that row's lock (ownership.ts). */
const appOf = (requester: Actor) => requester.app?.appId;
const groupWriter = (requester: Actor) => ({ app: appOf(requester), owner: isOwnerPerson(requester) });

// The actions only the Admin GraphQL API reaches (drafts, a new contract, the next billing date, a billing attempt) are a person's or an app's:
// they have no route the operator agent's tools could call (events/manifest.ts PERSON_ONLY), so an agent key that is not an app is refused here too.
const personOrApp = (requester: Actor) => {
  if (requester.kind !== "person" && !requester.app) throw new WriteError(403, "Only a person can run this subscription action");
};

/** A refusal of an atomic create's line, at that line of the input (`["input", "lines", i, "line", ...]`), as Shopify names it. */
async function atLine<T>(i: number, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof WriteError) || !error.userErrors) throw error;
    throw new WriteError(error.status, error.message,
      error.userErrors.map((e) => ({ ...e, field: ["input", "lines", String(i), "line", ...(e.field ?? []).filter((f) => f !== "input")] })));
  }
}

export function subscriptionExecutors(write: Write, stripe: StripePort | undefined, tag?: EnvironmentTag, checkout?: Pick<CheckoutDeps, "registry" | "tax">): Executors {
  const executors: Executors = {
    "cm.subscription.select_delivery": write(200, selectDelivery),
    "cm.selling_plan_group.create": write(201, (tx, org, p, _requestId, requester) => createGroup(tx, org, groupInput(body(p), true), groupWriter(requester))),
    "cm.selling_plan_group.set_membership": write(200, (tx, org, p, _requestId, requester) => changeMembership(tx, org, body(p), appOf(requester))),
    "cm.selling_plan_group.update": write(200, (tx, org, p, _requestId, requester) => updateGroup(tx, org, text(p, "id"), version(p), groupInput(body(p)), groupWriter(requester))),
    "cm.selling_plan_group.delete": write(200, (tx, org, p, _requestId, requester) => deleteGroup(tx, org, text(p, "id"), version(p), appOf(requester))),
    // A draft is a row of its own: opening and editing one change nothing else (drafts.ts).
    "cm.subscription.draft_open": write(200, async (tx, org, p, _requestId, requester) => {
      personOrApp(requester);
      return { draftId: (await openDraft(tx, org, text(p, "contractId"), new Date(), appOf(requester))).id };
    }),
    "cm.subscription.draft_edit": write(200, async (tx, org, p, _requestId, requester) => {
      personOrApp(requester);
      const { draft, lineId, discountId } = await editDraft(tx, org, text(p, "draftId"), { op: p.op, ...body(p) } as DraftEdit, new Date(), appOf(requester));
      return { draftId: draft.id, lineId, ...(discountId ? { discountId } : {}) };
    }),
    // A draft of a new contract: nothing else is made until its commit (drafts.ts openNewDraft). An app's draft, and the contract it makes, are the app's.
    "cm.subscription.create": write(200, async (tx, org, p, _requestId, requester) => {
      personOrApp(requester);
      return { draftId: (await openNewDraft(tx, org, body(p).contract as NewContract, new Date(), appOf(requester))).id };
    }),
    // Which app owns a contract: the shop owner's to say (policy.ts refuses anyone else, scopes.ts every app). Null gives it back to the shop.
    "cm.subscription.assign_app": write(200, async (tx, org, p, _requestId, requester) => {
      if (!isOwnerPerson(requester)) throw new WriteError(403, "Only an owner can choose which app owns a subscription contract");
      return assignContractApp(tx, org, text(p, "contractId"), (p.appId ?? null) as string | null, new Date());
    }),
  };
  const contractAction = (action: ContractAction): Executors[keyof Executors] => async ({ db, orgId, requestId, requester }, p) => {
    if (action === "fail") personOrApp(requester);
    return {
      status: 200,
      body: await changeContract(db, stripe, orgId, action, {
        contractId: text(p, "contractId"), customerId: (p.customerId ?? null) as string | null, by: text(p, "by"), requestId,
        statusUpdate: p.statusUpdate === true,
        expectedVersion: typeof p.expectedVersion === "number" ? p.expectedVersion : undefined,
        expectedBillingRevision: typeof p.expectedBillingRevision === "number" ? p.expectedBillingRevision : undefined,
        expectedCycleAt: typeof p.expectedCycleAt === "string" ? p.expectedCycleAt : undefined, app: appOf(requester),
      }),
    };
  };
  executors["cm.subscription.cancel"] = contractAction("cancel");
  executors["cm.subscription.fail"] = contractAction("fail");
  executors["cm.subscription.pause"] = contractAction("pause");
  executors["cm.subscription.resume"] = contractAction("resume");
  executors["cm.subscription.skip"] = contractAction("skip");
  executors["cm.subscription.set_next_billing_date"] = async ({ db, orgId, requestId, requester }, p) => {
    personOrApp(requester);
    return { status: 200, body: await setNextBillingDate(db, stripe, orgId, { contractId: text(p, "contractId"), date: text(p, "date"), requestId, app: appOf(requester) }) };
  };
  executors["cm.subscription.unskip"] = async ({ db, orgId, requestId, requester }, p) => {
    const customerId = subscriptionCustomerId(requester);
    if (!customerId || requester.orgId !== orgId) personOrApp(requester);
    return { status: 200, body: await unskipContract(db, stripe, orgId, {
      contractId: text(p, "contractId"), skippedAt: text(p, "skippedAt"), requestId, app: appOf(requester), customerId,
    }) };
  };
  // Refused for an agent key, or an app that does not own the contract, before anything is claimed or asked of Stripe.
  executors["cm.subscription.billing_cycle_batch"] = write(200, recordBillingBatch);
  executors["cm.subscription.billing_attempt_create"] = async ({ db, orgId, requester }, p) => {
    personOrApp(requester);
    if (requester.app) {
      const grant = await installationGrant(db, orgId, requester.app.appId);
      if (!grant || grant.id !== requester.app.installationId || !grant.scopes.includes("write_own_subscription_contracts")) {
        throw new WriteError(403, "The app no longer has permission to bill this contract.");
      }
    }
    const nullable = <T>(v: unknown, type: string) => (typeof v === type ? v as T : null);
    const index = nullable<number>(p.cycleIndex, "number");
    const date = nullable<string>(p.cycleDate, "string");
    return {
      status: 200,
      body: await billCycle(db, stripe, orgId, {
        contractId: text(p, "contractId"), idempotencyKey: text(p, "idempotencyKey"), originTime: nullable<string>(p.originTime, "string"),
        bulkTarget: p.bulkTarget as BulkCycleTarget | undefined,
        expectedInvoiceTarget: (p.expectedInvoiceTarget ?? null) as ExpectedInvoiceTarget | null,
        mitTarget: (p.mitTarget ?? null) as MitCycleTarget | null,
        selector: index === null && date === null ? null : { index, date }, app: appOf(requester),
      }, new Date(), checkout?.registry, checkout?.tax),
    };
  };
  executors["cm.subscription.draft_commit"] = async ({ db, orgId, requestId, requester }, p) => {
    personOrApp(requester);
    // A request that does not say what it commits (asked for before drafts had a snapshot) is not known to be this draft as it was decided.
    if (typeof p.snapshot !== "string") throw new WriteError(409, "This commit does not say what it commits: commit the draft again");
    const row = await commitDraft(db, stripe, orgId, text(p, "draftId"), requestId, tag, new Date(), p as DraftCommit, appOf(requester));
    return { status: 200, body: { contractId: row.id, version: row.version } };
  };
  // subscriptionContractAtomicCreate: the draft, its lines and its commit in one transaction, so a refusal anywhere leaves nothing, not even the draft.
  executors["cm.subscription.atomic_create"] = async ({ db, orgId, requester }, p) => {
    personOrApp(requester);
    const app = appOf(requester);
    const now = new Date();
    const { contract, lines } = body(p) as { contract: NewContract; lines: LineInput[] };
    const made: MadeSubscription = {};
    let draftId: string | null = null;
    try {
      const row = await withTx(db, async (tx) => {
        const draft = await openNewDraft(tx, orgId, contract, now, app);
        draftId = draft.id;
        for (const [i, line] of lines.entries()) await atLine(i, () => editDraft(tx, orgId, draft.id, { op: "line_add", line } as DraftEdit, now, app));
        // The draft is new to this call and rolls back with any failure: its first attempt is this call's alone.
        return createContract(tx, stripe, orgId, draft.id, tag, now, ["input", "contract", "deliveryMethod"], made, 0, undefined, app);
      }, { orgId });
      return { status: 200, body: { contractId: row.id } };
    } catch (error) {
      // The draft rolled back with the failure: a retry is a new draft and asks Stripe for a new subscription; the one this call made is cancelled.
      if (made.asked && draftId && stripe) await abandonSubscription(db, stripe, orgId, draftId, made);
      throw error;
    }
  };
  return executors;
}
