// A subscription draft's `status` and `nextBillingDate` (subscriptionDraftUpdate), applied by subscriptionDraftCommit through the same Stripe changes and
// events as the pause, resume and cancel actions (src/subscriptions/contracts.ts): the Admin GraphQL route against a contract made by the real checkout,
// and FakeStripe. Archway Subscriptions pushes a portal or admin pause, resume or cancel this way.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test, type TestContext } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, govRequests, outbox, sellingPlans, subscriptionContracts, subscriptionDiscounts, subscriptionDrafts, subscriptionSkips } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { planStagedChange } from "../subscriptions/contracts.ts";
import { commitDraft, editDraft } from "../subscriptions/drafts.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, gqlTime, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: a subscription draft's status and next billing date", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  // UUIDv7 values within one millisecond need not sort in insertion order. Compare each commit's event pair together.
  const topics = async () => (await w.t.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)))
    .map((r) => r.topic).filter((t) => t.startsWith("subscription_contracts/"));
  const ERRORS = "userErrors { field message code }";
  const OPEN = `mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`;
  const UPDATE = `mutation($d: ID!, $i: SubscriptionDraftInput!) { subscriptionDraftUpdate(draftId: $d, input: $i) { draft { id status nextBillingDate note } ${ERRORS} } }`;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id status nextBillingDate updatedAt revisionId } ${ERRORS} } }`;
  const open = async () => (await gql(OPEN, { id: contractGid })).data.subscriptionContractUpdate.draft.id as string;
  /** A draft of the contract with this input, and its commit. */
  const run = async (input: Json) => {
    const d = await open();
    const edited = (await gql(UPDATE, { d, i: input })).data.subscriptionDraftUpdate;
    assert.deepEqual(edited.userErrors, []);
    return { d, edited, committed: await gql(COMMIT, { d }) };
  };
  /** What a refused edit must not change: the contract, the outbox and every Stripe subscription call. */
  const snapshot = async () => JSON.stringify({ c: await contractRow(), topics: await topics(), calls: w.stripe.subscriptionCalls }, (_k, v) => typeof v === "bigint" ? v.toString() : v);
  const days = (n: number) => new Date(Date.now() + n * 86_400_000);
  const seconds = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqldraftstatus", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const items = (started.session.params.line_items ?? []).map((item, i) => ({
      id: `si_test_${i}`, object: "subscription_item", quantity: item.quantity,
      price: { id: `price_test_${i}`, product: `prod_session_${i}`, unit_amount: item.price_data!.unit_amount, currency: "cad", recurring: item.price_data!.recurring, tax_behavior: "unspecified" },
    }));
    w.stripe.subscriptionObjects.set(IDS.subscription, { id: IDS.subscription, object: "subscription", status: "active", items: { object: "list", data: items, has_more: false } });
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("a status or a date on a draft is kept by the draft and changes nothing until the commit", async () => {
    const before = await snapshot();
    const d = await open();
    const out = (await gql(UPDATE, { d, i: { status: "PAUSED", note: "Away for a month" } })).data.subscriptionDraftUpdate;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual({ ...out.draft, id: undefined }, { id: undefined, status: "PAUSED", nextBillingDate: out.draft.nextBillingDate, note: "Away for a month" });
    assert.equal(await snapshot(), before, "the contract, the outbox and Stripe are as they were");
    assert.equal((await gql(`query($d: ID!) { subscriptionDraft(id: $d) { status } }`, { d })).data.subscriptionDraft.status, "PAUSED");
  });

  test("a draft's pause: the contract is paused once through Stripe's pause, with one update event and the pause event", async () => {
    const was = await contractRow();
    assert.equal(was.status, "active");
    const calls = w.stripe.subscriptionCalls.length;
    const { d, committed } = await run({ status: "PAUSED" });
    const out = committed.data.subscriptionDraftCommit;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual([out.contract.id, out.contract.status], [contractGid, "PAUSED"]);
    const now = await contractRow();
    assert.deepEqual([now.status, now.version, now.pausedAt instanceof Date, now.nextBillingAt?.getTime()], ["paused", was.version + 1, true, was.nextBillingAt?.getTime()]);
    assert.equal(out.contract.updatedAt, gqlTime(seconds(now.updatedAt)));
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.equal(sent.length, 1);
    assert.match(sent[0].key, new RegExp(`^sub-draft-pause-${d.split("/").at(-1)}-[0-9a-f]{16}$`), "the key names the draft and the change, not the request or a time");
    assert.deepEqual(sent[0].params, { pause_collection: { behavior: "void" } });
    assert.deepEqual(w.stripe.subscriptionObjects.get(IDS.subscription)!.pause_collection, { behavior: "void" });
    assert.deepEqual((await topics()).slice(-2).sort(), ["subscription_contracts/pause", "subscription_contracts/update"]);
  });

  test("a draft whose status is the contract's changes nothing at Stripe and queues no transition", async () => {
    const calls = w.stripe.subscriptionCalls.length;
    const before = (await topics()).length;
    const { committed } = await run({ status: "PAUSED" });
    assert.deepEqual(committed.data.subscriptionDraftCommit.userErrors, []);
    assert.equal(committed.data.subscriptionDraftCommit.contract.status, "PAUSED");
    assert.equal(w.stripe.subscriptionCalls.length, calls);
    assert.deepEqual((await topics()).slice(before), ["subscription_contracts/update"]);
  });

  test("a draft's resume with a next billing date: one Stripe update resumes and moves the date, in one commit with one update and the activate event", async () => {
    const was = await contractRow();
    assert.equal(was.status, "paused");
    const date = seconds(days(9));
    const calls = w.stripe.subscriptionCalls.length;
    const before = (await topics()).length;
    const { d, edited, committed } = await run({ status: "ACTIVE", nextBillingDate: gqlTime(date) });
    assert.equal(edited.draft.nextBillingDate, gqlTime(date));
    const out = committed.data.subscriptionDraftCommit;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual([out.contract.status, out.contract.nextBillingDate], ["ACTIVE", gqlTime(date)]);
    const now = await contractRow();
    assert.deepEqual([now.status, now.version, now.pausedAt, now.nextBillingAt?.getTime()], ["active", was.version + 1, null, date.getTime()]);
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.deepEqual(sent.map((c) => c.params), [{ pause_collection: "", trial_end: date.getTime() / 1000, proration_behavior: "none" }]);
    assert.match(sent[0].key, new RegExp(`^sub-draft-resume-${d.split("/").at(-1)}-[0-9a-f]{16}$`));
    assert.deepEqual((await topics()).slice(before).sort(), ["subscription_contracts/activate", "subscription_contracts/update"]);
  });

  test("a status with a line change is one commit: Stripe's items, then its pause, and one update event", async () => {
    const was = await contractRow();
    const calls = w.stripe.subscriptionCalls.length;
    const before = (await topics()).length;
    const d = await open();
    const line = (await gql(`query($id: ID!) { subscriptionContract(id: $id) { lines(first: 5) { nodes { id } } } }`, { id: contractGid })).data.subscriptionContract.lines.nodes[0].id;
    assert.deepEqual((await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 5 }) { ${ERRORS} } }`, { d, l: line })).data.subscriptionDraftLineUpdate.userErrors, []);
    assert.deepEqual((await gql(UPDATE, { d, i: { status: "PAUSED" } })).data.subscriptionDraftUpdate.userErrors, []);
    const out = (await gql(COMMIT, { d })).data.subscriptionDraftCommit;
    assert.deepEqual(out.userErrors, []);
    const now = await contractRow();
    assert.deepEqual([now.status, now.version, now.lines[0].quantity], ["paused", was.version + 1, 5]);
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.deepEqual(sent.map((c) => Object.keys(c.params ?? {}).sort()), [["items", "proration_behavior"], ["pause_collection"]]);
    assert.deepEqual((await topics()).slice(before).sort(), ["subscription_contracts/pause", "subscription_contracts/update"]);
    // Back to active for the tests after this one.
    assert.deepEqual((await run({ status: "ACTIVE" })).committed.data.subscriptionDraftCommit.userErrors, []);
    assert.equal((await contractRow()).status, "active");
  });

  test("userErrors: a status Archway cannot set, a date without an active contract, a date in the past or too far away", async () => {
    const d = await open();
    const before = await snapshot();
    const refuse = async (input: Json) => (await gql(UPDATE, { d, i: input })).data.subscriptionDraftUpdate;
    const INPUT_STATUS = ["input", "status"];
    const INPUT_DATE = ["input", "nextBillingDate"];
    assert.deepEqual(await refuse({ status: "EXPIRED" }), { draft: null, userErrors: [{ field: INPUT_STATUS, message: "A draft can set a contract's status to ACTIVE, PAUSED or CANCELLED", code: "INVALID" }] });
    assert.deepEqual((await refuse({ status: "FAILED" })).userErrors.map((e: { field: string[] }) => e.field), [INPUT_STATUS]);
    assert.deepEqual(await refuse({ status: "PAUSED", nextBillingDate: gqlTime(days(5)) }), { draft: null, userErrors: [{ field: INPUT_DATE, message: "A next billing date can be set only on a contract that is active", code: "INVALID" }] });
    assert.deepEqual(await refuse({ status: "CANCELLED", nextBillingDate: gqlTime(days(5)) }), { draft: null, userErrors: [{ field: INPUT_DATE, message: "A next billing date can be set only on a contract that is active", code: "INVALID" }] });
    assert.deepEqual(await refuse({ nextBillingDate: gqlTime(days(-1)) }), { draft: null, userErrors: [{ field: INPUT_DATE, message: "The next billing date must be in the future", code: "INVALID" }] });
    assert.deepEqual(await refuse({ nextBillingDate: gqlTime(days(731)) }), { draft: null, userErrors: [{ field: INPUT_DATE, message: "The next billing date must be within 730 days", code: "INVALID" }] });
    // Still refused for what a draft keeps no place for.
    assert.deepEqual((await refuse({ paymentMethodId: "gid://shopify/CustomerPaymentMethod/1" })).userErrors.map((e: { field: string[] }) => e.field), [["input", "paymentMethodId"]]);
    assert.equal(await snapshot(), before);
  });

  test("a draft's cancel: Stripe's subscription ends, the contract is cancelled with the cancel event, and a cancelled contract takes no draft", async () => {
    const was = await contractRow();
    const calls = w.stripe.subscriptionCalls.length;
    const before = (await topics()).length;
    const { d, committed } = await run({ status: "CANCELLED" });
    const out = committed.data.subscriptionDraftCommit;
    assert.deepEqual(out.userErrors, []);
    assert.deepEqual([out.contract.status, out.contract.nextBillingDate], ["CANCELLED", null]);
    const now = await contractRow();
    assert.deepEqual([now.status, now.version, now.nextBillingAt, now.cancelledAt instanceof Date, now.pausedAt], ["cancelled", was.version + 1, null, true, null]);
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.deepEqual(sent.map((c) => c.kind), ["cancel"]);
    assert.match(sent[0].key, new RegExp(`^sub-draft-cancel-${d.split("/").at(-1)}-[0-9a-f]{16}$`));
    assert.equal(w.stripe.subscriptionObjects.get(IDS.subscription)!.status, "canceled");
    assert.deepEqual((await topics()).slice(before).sort(), ["subscription_contracts/cancel", "subscription_contracts/update"]);
    const again = (await gql(OPEN, { id: contractGid })).data.subscriptionContractUpdate;
    assert.equal(again.draft, null);
    assert.match(again.userErrors[0].message, /cancelled/);
  });
});

describe("Admin GraphQL: a draft's status and date when Stripe, a skip, a policy or another edit is in the way", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  let approver: string;

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const ERRORS = "userErrors { field message code }";
  const days = (n: number) => new Date((Math.floor(Date.now() / 1000) + n * 86_400) * 1000);

  before(async () => {
    restoreLog = setLogSink(() => {});
    // The suite shares one token. Budget for every mutation even when the bucket has no time to refill.
    w = await world("agqldraftguards", { flatShippingMinor: 0n, adminBucketSize: 10_000 });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    approver = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" })).key;
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  let n = 0;
  /** A contract of its own on a Stripe subscription FakeStripe holds, and what a test asks of it. */
  const subscribe = async (status: "active" | "paused" = "active") => {
    const subscription = `sub_guard_${++n}`;
    const email = `${subscription}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const t = subscriptionContracts;
    const row = async () => (await w.t.db.select().from(t).where(eq(t.stripeSubscriptionId, subscription)))[0];
    const { id, legacyId } = await row();
    const gid = `gid://shopify/SubscriptionContract/${legacyId}`;
    const data = (started.session.params.line_items ?? []).map((item, i) => ({
      id: `si_${subscription}_${i}`, object: "subscription_item", quantity: item.quantity,
      price: { id: `price_${i}`, product: `prod_session_${i}`, unit_amount: item.price_data!.unit_amount, currency: "cad", recurring: item.price_data!.recurring, tax_behavior: "unspecified" },
    }));
    w.stripe.subscriptionObjects.set(subscription, { id: subscription, object: "subscription", status: "active", pause_collection: null, items: { object: "list", data, has_more: false } });
    const s = {
      id, gid, subscription, row, checkoutId: started.checkout.id,
      stripe: () => w.stripe.subscriptionObjects.get(subscription) as any,
      calls: () => w.stripe.subscriptionCalls.filter((c) => c.id === subscription),
      topics: async () => (await w.t.db.select({ topic: outbox.topic, payload: outbox.payload }).from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)))
        .filter((r) => r.topic.startsWith("subscription_contracts/") && JSON.stringify(r.payload).includes(gid)).map((r) => r.topic.split("/")[1]),
      open: async (input: Json = {}) => {
        const d = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: gid })).data.subscriptionContractUpdate.draft.id as string;
        if (Object.keys(input).length) await s.edit(d, input);
        return d;
      },
      edit: async (d: string, input: Json) =>
        assert.deepEqual((await gql(`mutation($d: ID!, $i: SubscriptionDraftInput!) { subscriptionDraftUpdate(draftId: $d, input: $i) { ${ERRORS} } }`, { d, i: input })).data.subscriptionDraftUpdate.userErrors, []),
      editLine: async (d: string, input: Json) => {
        const line = (await gql(`query($d: ID!) { subscriptionDraft(id: $d) { lines(first: 1) { nodes { id } } } }`, { d })).data.subscriptionDraft.lines.nodes[0].id;
        assert.deepEqual((await gql(`mutation($d: ID!, $l: ID!, $i: SubscriptionLineUpdateInput!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: $i) { ${ERRORS} } }`, { d, l: line, i: input })).data.subscriptionDraftLineUpdate.userErrors, []);
      },
      commit: async (d: string, headers: Record<string, string> = {}) => {
        const out = await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id status nextBillingDate } ${ERRORS} } }`, { d }, headers);
        return { ...out.data.subscriptionDraftCommit, request: out.request } as { contract: any; userErrors: { field: string[]; message: string; code: string }[]; request: string };
      },
      draft: async (d: string) => (await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.id, d.split("/").at(-1)!)))[0],
      /** What a refused commit must leave as it was. */
      snapshot: async () => JSON.stringify([await row(), await s.topics(), s.stripe(), s.calls().length], (_k, v) => typeof v === "bigint" ? v.toString() : v),
    };
    if (status === "paused") assert.deepEqual((await s.commit(await s.open({ status: "PAUSED" }))).userErrors, []);
    return s;
  };
  type Sub = Awaited<ReturnType<typeof subscribe>>;
  const requestStatus = async (idempotencyKey: string) => (await w.t.db.select().from(govRequests).where(eq(govRequests.idempotencyKey, idempotencyKey))).map((r) => r.status);
  /** Nothing of the commit is left on the draft: it is open, and owes Stripe no restore. */
  const untouched = async (s: Sub, d: string) => { const row = await s.draft(d); assert.deepEqual([row.status, row.stripeRestoreDueAt], ["open", null]); };
  /** Stripe can be read until the change was sent, and not after it: the commit cannot find out how it ended. */
  const blindAfterChange = (run: () => Promise<void>) => async () => {
    const { updateSubscription, cancelSubscription } = w.stripe;
    w.stripe.updateSubscription = async (...a) => { try { return await updateSubscription.apply(w.stripe, a); } finally { w.stripe.failRetrieveSubscription = true; } };
    w.stripe.cancelSubscription = async (...a) => { try { return await cancelSubscription.apply(w.stripe, a); } finally { w.stripe.failRetrieveSubscription = true; } };
    try { await run(); } finally { Object.assign(w.stripe, { updateSubscription, cancelSubscription, failRetrieveSubscription: false, subscriptionFault: null }); }
  };
  const UNKNOWN = /outcome is unknown\. Retry/;

  const countStripeWrites = (t: TestContext) => {
    const update = t.mock.method(w.stripe, "updateSubscription");
    const cancel = t.mock.method(w.stripe, "cancelSubscription");
    return () => update.mock.callCount() + cancel.mock.callCount();
  };

  async function makeDiscount(code: string) {
    const created = await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input: {
      title: code, code, startsAt: "2026-01-01T00:00:00Z", customerGets: { value: { percentage: 0.1 }, items: { all: true } }, context: { all: "ALL" }, recurringCycleLimit: 1,
    } });
    assert.deepEqual(created.data.discountCodeBasicCreate.userErrors, []);
    return async (d: string) => {
      const out = await gql(`mutation($d: ID!, $code: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $code) { appliedDiscount { id } ${ERRORS} } }`, { d, code });
      assert.deepEqual(out.data.subscriptionDraftDiscountCodeApply.userErrors, []);
    };
  }

  // ---- a resume and its date are one change ----

  test("a resume whose date has passed since it was staged is refused before Stripe is asked to change anything: Stripe stays paused", async () => {
    const s = await subscribe("paused");
    const d = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(days(9)) });
    await s.editLine(d, { quantity: 5 });
    await w.t.db.update(subscriptionDrafts).set({ nextBillingAt: days(-1) }).where(eq(subscriptionDrafts.id, d.split("/").at(-1)!));
    const was = await s.snapshot();
    assert.deepEqual((await s.commit(d)).userErrors, [{ field: ["draftId"], message: "The next billing date must be in the future", code: "INVALID" }]);
    assert.equal(await s.snapshot(), was, "neither the lines nor the status reached Stripe");
    assert.deepEqual(s.stripe().pause_collection, { behavior: "void" });
    await untouched(s, d);
    assert.equal((await s.draft(d)).createAttempt, 0, "no change was asked for, so no attempt was used");
  });

  test("a resume whose date Stripe refuses leaves Stripe paused, and gives the lines back", async () => {
    const s = await subscribe("paused");
    const d = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(days(9)) });
    await s.editLine(d, { quantity: 5 });
    w.stripe.clock = days(10).getTime() / 1000; // the date is still ahead of Archway's clock, and behind Stripe's
    try {
      const [error] = (await s.commit(d)).userErrors;
      assert.deepEqual(error.field, ["draftId"]);
      assert.match(error.message, /^Stripe refused/);
    } finally { w.stripe.clock = null; }
    assert.deepEqual(s.stripe().pause_collection, { behavior: "void" });
    assert.equal(s.stripe().trial_end, undefined);
    assert.equal(s.stripe().items.data[0].quantity, 2, "the items are the contract's again");
    assert.equal((await s.row()).status, "paused");
    await untouched(s, d);
    assert.equal((await s.draft(d)).statusChangeSentAttempt, null, "Stripe refused the staged change outright");
    // The same draft commits once Stripe takes the date.
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.deepEqual([(await s.row()).status, s.stripe().pause_collection, s.stripe().items.data[0].quantity], ["active", null, 5]);
  });

  // ---- an outcome nobody heard ----

  test("a cancel whose answer is lost: the same request run again reads Stripe and cancels once", blindAfterChange(async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED", note: "moved away" });
    const key = { "idempotency-key": randomUUID() };
    w.stripe.subscriptionFault = "timeout_after";
    const lost = await s.commit(d, key);
    assert.match(lost.userErrors[0].message, UNKNOWN);
    assert.deepEqual(await requestStatus(key["idempotency-key"]), ["outcome_unknown"]);
    assert.deepEqual([(await s.row()).status, s.stripe().status], ["active", "canceled"]);
    await untouched(s, d);
    assert.equal((await s.draft(d)).createAttempt, 1, "the commit that asked Stripe is on record before and after it");
    assert.equal((await s.draft(d)).statusChangeSentAttempt, 0, "the lost reply was for the first attempt");
    w.stripe.failRetrieveSubscription = false;
    const again = await s.commit(d, key);
    assert.deepEqual([again.userErrors, again.contract.status, await requestStatus(key["idempotency-key"])], [[], "CANCELLED", ["executed"]]);
    assert.equal((await s.draft(d)).statusChangeSentAttempt, null);
    assert.deepEqual(s.calls().map((c) => c.kind), ["cancel"], "Stripe ignores a DELETE's key: the second run did not send one");
    assert.deepEqual([(await s.row()).note, (await s.topics()).slice(-2).sort()], ["moved away", ["cancel", "update"]]);
    assert.deepEqual((await s.commit(d, key)).userErrors, [], "and a replay answers the same");
    assert.equal(s.calls().length, 1);
  }));

  test("a cancel that ended the subscription at Stripe but was answered 404, with Stripe unreadable after: the outcome is unknown, never a refusal", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED", note: "moved away" });
    const key = { "idempotency-key": randomUUID() };
    // Someone ends it at Stripe between the commit's read and its DELETE, and Stripe cannot be read again: the DELETE's 404 does not say it failed.
    const { retrieveSubscription } = w.stripe;
    w.stripe.retrieveSubscription = async (...a) => {
      const sub = await retrieveSubscription.apply(w.stripe, a);
      Object.assign(s.stripe(), { status: "canceled" });
      w.stripe.failRetrieveSubscription = true;
      return sub;
    };
    try {
      const lost = await s.commit(d, key);
      assert.match(lost.userErrors[0]?.message ?? "", UNKNOWN, JSON.stringify(lost.userErrors));
    } finally { Object.assign(w.stripe, { retrieveSubscription, failRetrieveSubscription: false }); }
    assert.deepEqual(await requestStatus(key["idempotency-key"]), ["outcome_unknown"]);
    const again = await s.commit(d, key);
    assert.deepEqual([again.userErrors, again.contract?.status], [[], "CANCELLED"]);
    assert.deepEqual([(await s.row()).note, s.calls().length], ["moved away", 0]);
  });

  test("a cancel's DELETE is not retried by the Stripe client: a lost answer stays unknown, not a 404 taken for a refusal", blindAfterChange(async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED" });
    w.stripe.subscriptionFault = "timeout_after";
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    assert.deepEqual(s.calls().map((c) => c.kind), ["cancel"]);
  }));

  test("Stripe's cancellation webhook that lands before the retry: the retry commits the draft's note onto the cancelled contract", blindAfterChange(async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED", note: "moved away" });
    const key = { "idempotency-key": randomUUID() };
    w.stripe.subscriptionFault = "timeout_after";
    assert.match((await s.commit(d, key)).userErrors[0].message, UNKNOWN);
    w.stripe.failRetrieveSubscription = false;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", s.checkoutId, { id: s.subscription, status: "canceled" }))).status, 200);
    const synced = await s.row();
    assert.equal(synced.status, "cancelled", "the webhook brought Stripe's cancel to the contract");
    const again = await s.commit(d, key);
    assert.deepEqual([again.userErrors, again.contract?.status, await requestStatus(key["idempotency-key"])], [[], "CANCELLED", ["executed"]]);
    const now = await s.row();
    assert.deepEqual([now.status, now.note, now.version], ["cancelled", "moved away", synced.version + 1]);
    assert.equal((await s.draft(d)).status, "committed");
    assert.deepEqual(s.calls().map((c) => c.kind), ["cancel"], "Stripe was asked once");
    assert.equal((await s.topics()).filter((t) => t === "cancel").length, 1, "the cancel event is queued once");
  }));

  test("a contract cancelled by someone else is still stale to a draft that never asked Stripe for its cancel", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED", note: "moved away" });
    s.stripe().status = "canceled";
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", s.checkoutId, { id: s.subscription, status: "canceled" }))).status, 200);
    assert.equal((await s.commit(d)).userErrors[0]?.code, "STALE_CONTRACT");
    assert.equal((await s.row()).note, null);
  });

  test("a failed item replacement cannot claim the pause committed by another draft", async () => {
    const s = await subscribe();
    const a = await s.open({ status: "PAUSED" });
    const b = await s.open({ status: "PAUSED" });
    await s.editLine(a, { quantity: 3 });
    await s.editLine(b, { quantity: 5 });
    const draft = await s.draft(b);
    assert.equal((await s.draft(a)).baseVersion, draft.baseVersion);

    w.stripe.subscriptionFault = "timeout_after";
    await assert.rejects(commitDraft(w.t.db, w.stripe, w.shop.orgId, draft.id, randomUUID(), undefined), /Request timed out/);
    const failed = await s.draft(b);
    assert.deepEqual([failed.createAttempt, failed.statusChangeSentAttempt, failed.stripeRestoreDueAt], [1, null, null]);
    assert.deepEqual(s.calls().map((c) => c.params?.items?.[0].quantity), [5, 2], "only the item update and its restore reached Stripe");
    assert.deepEqual([s.stripe().items.data[0].quantity, s.stripe().pause_collection], [2, null]);

    assert.deepEqual((await s.commit(a)).userErrors, []);
    const committed = await s.row();
    assert.deepEqual([committed.version, committed.status, committed.lines[0].quantity, s.stripe().items.data[0].quantity],
      [draft.baseVersion + 1, "paused", 3, 3]);
    const beforeRetry = await s.snapshot();
    assert.equal((await s.commit(b)).userErrors[0]?.code, "STALE_CONTRACT");
    assert.equal(await s.snapshot(), beforeRetry);
  });

  test("a lost pause reply cannot claim another draft's line, note or discount change", async () => {
    const apply = await makeDiscount("WEEKLY");
    const changes: Record<string, (s: Sub, d: string) => Promise<void>> = {
      line: (s, d) => s.editLine(d, { quantity: 3 }),
      note: (s, d) => s.edit(d, { note: "Leave at reception" }),
      discount: (_s, d) => apply(d),
    };
    for (const [field, edit] of Object.entries(changes)) {
      const s = await subscribe();
      const a = await s.open({ status: "PAUSED" });
      const b = await s.open({ status: "PAUSED" });
      await edit(s, a);
      await s.editLine(b, { quantity: 5 });
      const base = await s.draft(b);
      assert.equal((await s.draft(a)).baseVersion, base.baseVersion);

      w.stripe.beforeSubscriptionUpdate = async (_key, params) => {
        if (params.pause_collection) {
          w.stripe.subscriptionFault = "timeout_after";
          w.stripe.failRetrieveSubscription = true;
        }
      };
      const key = { "idempotency-key": randomUUID() };
      try {
        assert.match((await s.commit(b, key)).userErrors[0].message, UNKNOWN);
      } finally {
        w.stripe.beforeSubscriptionUpdate = null;
        w.stripe.failRetrieveSubscription = false;
        w.stripe.subscriptionFault = null;
      }
      const failed = await s.draft(b);
      assert.deepEqual([failed.statusChangeSentAttempt, failed.stripeRestoreDueAt, s.stripe().items.data[0].quantity], [0, null, 2]);
      assert.deepEqual(s.stripe().pause_collection, { behavior: "void" });
      assert.deepEqual((await s.commit(a)).userErrors, []);
      const committed = await s.row();
      assert.deepEqual([committed.version, committed.status], [base.baseVersion + 1, "paused"]);
      const beforeRetry = await s.snapshot();
      assert.equal((await s.commit(b, key)).userErrors[0]?.code, "STALE_CONTRACT", field);
      assert.equal(await s.snapshot(), beforeRetry, field);
    }
  });

  test("a resume draft cannot overwrite the billing date committed by another resume draft", async (t) => {
    const s = await subscribe("paused");
    const { version } = await s.row();
    const dateA = days(7);
    const a = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(dateA) });
    const b = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(days(9)) });
    assert.deepEqual([(await s.draft(a)).baseVersion, (await s.draft(b)).baseVersion], [version, version]);

    w.stripe.subscriptionFault = "timeout_before";
    assert.match((await s.commit(b)).userErrors[0].message, UNKNOWN);
    assert.equal((await s.draft(b)).statusChangeSentAttempt, 0);
    assert.deepEqual([s.stripe().pause_collection, s.stripe().trial_end], [{ behavior: "void" }, undefined]);

    const writes = countStripeWrites(t);
    assert.deepEqual((await s.commit(a)).userErrors, []);
    const committed = await s.row();
    assert.deepEqual([committed.status, committed.version, committed.nextBillingAt], ["active", version + 1, dateA]);
    assert.deepEqual([s.stripe().pause_collection, s.stripe().trial_end], [null, dateA.getTime() / 1000]);

    const calls = writes();
    assert.equal(calls, 1);
    const beforeRetry = await s.snapshot();
    assert.equal((await s.commit(b)).userErrors[0]?.code, "STALE_CONTRACT");
    assert.equal(writes(), calls);
    assert.equal(await s.snapshot(), beforeRetry);
  });

  test("a lost resume reply followed by a webhook with the staged date lets the retry commit the note", async (t) => {
    const s = await subscribe("paused");
    const { version } = await s.row();
    const date = days(9);
    const d = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(date), note: "resumed with date" });
    const writes = countStripeWrites(t);
    await blindAfterChange(async () => {
      w.stripe.subscriptionFault = "timeout_after";
      assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    })();
    assert.equal((await s.draft(d)).statusChangeSentAttempt, 0);
    assert.deepEqual([s.stripe().pause_collection, s.stripe().trial_end], [null, date.getTime() / 1000]);
    assert.equal((await s.row()).status, "paused");

    const event = subscriptionEvent(w, "updated", s.checkoutId, s.stripe());
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const synced = await s.row();
    assert.deepEqual([synced.status, synced.version, synced.nextBillingAt, synced.note], ["active", version + 1, date, null]);

    assert.equal(writes(), 1);
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.equal(writes(), 1);
    const committed = await s.row();
    assert.deepEqual([committed.status, committed.nextBillingAt, committed.note], ["active", date, "resumed with date"]);
    assert.equal((await s.draft(d)).statusChangeSentAttempt, null);
  });

  test("editing only the staged billing date invalidates a prior unanswered resume", async () => {
    const s = await subscribe("paused");
    const d = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(days(7)) });
    w.stripe.subscriptionFault = "timeout_before";
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    assert.equal((await s.draft(d)).statusChangeSentAttempt, 0);
    await s.edit(d, { nextBillingDate: gqlTime(days(9)) });
    assert.equal((await s.draft(d)).statusChangeSentAttempt, null);
  });

  test("editing the staged status invalidates a prior unanswered change", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "PAUSED" });
    w.stripe.subscriptionFault = "timeout_before";
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    assert.equal((await s.draft(d)).statusChangeSentAttempt, 0);
    await s.edit(d, { status: "CANCELLED" });
    assert.equal((await s.draft(d)).statusChangeSentAttempt, null);
  });

  test("a shop cannot commit another shop's draft", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "PAUSED" });
    const draft = await s.draft(d);
    const before = await s.snapshot();
    const other = await seedShop(w.t.db);
    const owner = await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Owner" });
    const result = await s.commit(d, { "x-shopify-access-token": owner.key });
    assert.equal(result.contract, null);
    assert.deepEqual(result.userErrors, [{ field: ["draftId"], message: "Subscription draft does not exist", code: "INVALID" }]);
    await assert.rejects(commitDraft(w.t.db, w.stripe, other.orgId, draft.id, randomUUID(), undefined),
      (e: unknown) => e instanceof WriteError && e.message === "Subscription draft does not exist");
    assert.deepEqual(await s.draft(d), draft);
    assert.equal(await s.snapshot(), before);
  });

  test("unrecognized draft statuses are refused on edit and when planning a change", async () => {
    const s = await subscribe("paused");
    const d = await s.open();
    const draft = await s.draft(d);
    const contract = await s.row();
    const before = await s.snapshot();
    const { orgId } = w.shop;
    const invalid = (e: unknown) => e instanceof WriteError && e.status === 422;
    for (const value of ["unexpected", ""]) {
      const status = value as "active"; // Runtime input can fall outside the TypeScript union.
      await assert.rejects(withTx(w.t.db, (tx) => editDraft(tx, orgId, draft.id, { op: "update", contractStatus: status }, new Date()), { orgId }), invalid);
      await assert.rejects(withTx(w.t.db, (tx) => planStagedChange(tx, w.stripe, contract, { status, nextBillingAt: null },
        { draftId: draft.id, attempt: 0 }, new Date()), { orgId }), invalid);
    }
    assert.deepEqual(await s.draft(d), draft);
    assert.equal(await s.snapshot(), before);
  });

  test("a subscription Stripe paused itself (status paused, no pause_collection) is not taken as resumed: the resume is refused and changes nothing", async () => {
    const s = await subscribe("paused");
    Object.assign(s.stripe(), { status: "paused", pause_collection: null });
    const d = await s.open({ status: "ACTIVE" });
    const was = await s.snapshot();
    const [error] = (await s.commit(d)).userErrors;
    assert.deepEqual(error?.field, ["draftId"]);
    assert.match(error.message, /paused by Stripe/);
    assert.equal(await s.snapshot(), was);
    assert.equal((await s.row()).status, "paused");
    await untouched(s, d);
  });

  test("a resume with a date whose answer is lost: a new request for the same draft finds both at Stripe and sends nothing", blindAfterChange(async () => {
    const s = await subscribe("paused");
    w.stripe.failRetrieveSubscription = false;
    const date = days(9);
    const d = await s.open({ status: "ACTIVE", nextBillingDate: gqlTime(date) });
    w.stripe.subscriptionFault = "timeout_after";
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    assert.equal((await s.row()).status, "paused");
    w.stripe.failRetrieveSubscription = false;
    const calls = s.calls().length;
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.equal(s.calls().length, calls);
    const now = await s.row();
    assert.deepEqual([now.status, now.nextBillingAt?.getTime(), s.stripe().trial_end], ["active", date.getTime(), date.getTime() / 1000]);
  }));

  test("a change whose answer is lost but which Stripe shows is done: the commit finishes at once", async () => {
    for (const input of [{ status: "PAUSED" }, { status: "CANCELLED" }, { nextBillingDate: gqlTime(days(9)) }]) {
      const s = await subscribe();
      const d = await s.open(input);
      w.stripe.subscriptionFault = "timeout_after";
      assert.deepEqual((await s.commit(d)).userErrors, [], JSON.stringify(input));
      assert.equal(s.calls().length, 1);
    }
  });

  test("a change that never reached Stripe: unknown, then sent by the next run under the draft's next key", async () => {
    const s = await subscribe("paused");
    const d = await s.open({ status: "ACTIVE" });
    w.stripe.subscriptionFault = "timeout_before";
    const lost = await s.commit(d);
    assert.match(lost.userErrors[0].message, UNKNOWN);
    assert.deepEqual(s.stripe().pause_collection, { behavior: "void" });
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.equal(s.stripe().pause_collection, null);
    assert.match(s.calls().at(-1)!.key, new RegExp(`^sub-draft-resume-${d.split("/").at(-1)}-[0-9a-f]{16}-1$`));
  });

  test("a resume that landed and was undone at Stripe before the retry is sent again, not answered from the first key", blindAfterChange(async () => {
    const s = await subscribe("paused");
    w.stripe.failRetrieveSubscription = false;
    const d = await s.open({ status: "ACTIVE" });
    w.stripe.subscriptionFault = "timeout_after";
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    s.stripe().pause_collection = { behavior: "void" }; // a person, in Stripe's dashboard
    w.stripe.failRetrieveSubscription = false;
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.equal(s.stripe().pause_collection, null);
  }));

  test("a cancel that Stripe took and the database did not: the outcome is unknown, and the retry finishes it with no second cancel", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "CANCELLED" });
    w.stripe.duringSubscriptionCancel = async () => {
      w.stripe.duringSubscriptionCancel = null;
      const pids = (await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`)).rows as { pid: number }[];
      assert.equal(pids.length, 1);
      await w.t.db.execute(sql`select pg_terminate_backend(${pids[0].pid})`);
    };
    assert.match((await s.commit(d)).userErrors[0].message, UNKNOWN);
    assert.deepEqual([(await s.row()).status, s.stripe().status], ["active", "canceled"]);
    assert.deepEqual((await s.commit(d)).userErrors, []);
    assert.deepEqual([(await s.row()).status, s.calls().length], ["cancelled", 1]);
  });

  test("Stripe cannot be read before the change: nothing is asked of it, and the same request runs later", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "PAUSED" });
    await s.editLine(d, { quantity: 3 });
    const key = { "idempotency-key": randomUUID() };
    const was = await s.snapshot();
    w.stripe.failRetrieveSubscription = true;
    try { assert.match((await s.commit(d, key)).userErrors[0].message, /Stripe could not be reached/); } finally { w.stripe.failRetrieveSubscription = false; }
    assert.equal(await s.snapshot(), was);
    await untouched(s, d);
    assert.deepEqual((await s.commit(d, key)).userErrors, []);
    assert.equal((await s.row()).status, "paused");
  });

  test("a subscription that has ended at Stripe is not resumed, paused or moved, and its lines are not sent", async () => {
    const s = await subscribe();
    const d = await s.open({ status: "PAUSED" });
    await s.editLine(d, { quantity: 3 });
    s.stripe().status = "canceled";
    const was = await s.snapshot();
    assert.match((await s.commit(d)).userErrors[0].message, /has ended at Stripe/);
    assert.equal(await s.snapshot(), was);
  });

  // ---- a skip or an unskip in flight ----

  const pendingSkip = async (s: Sub) => {
    const skippedAt = (await s.row()).nextBillingAt!;
    const requestId = randomUUID();
    await w.t.db.insert(subscriptionSkips).values({ orgId: w.shop.orgId, contractId: s.id, requestId, skippedAt, resumesAt: new Date(skippedAt.getTime() + 12 * 3_600_000), nextBillingAt: days(60) });
    return requestId;
  };

  test("a next billing date is refused while a skip of the contract is in flight, by a draft and by the direct action", async () => {
    const s = await subscribe();
    const d = await s.open({ nextBillingDate: gqlTime(days(9)) });
    const requestId = await pendingSkip(s);
    const was = await s.snapshot();
    const BUSY = /Another change to this subscription's billing cycles is in progress/;
    const key = { "idempotency-key": randomUUID() };
    assert.match((await s.commit(d, key)).userErrors[0].message, BUSY);
    const direct = await gql(`mutation($id: ID!, $at: DateTime!) { subscriptionContractSetNextBillingDate(contractId: $id, date: $at) { contract { id } ${ERRORS} } }`, { id: s.gid, at: gqlTime(days(9)) });
    assert.match(direct.data.subscriptionContractSetNextBillingDate.userErrors[0].message, BUSY);
    assert.equal(await s.snapshot(), was);
    await untouched(s, d);
    // The skip's run gave up: the same request, which nothing ran, runs.
    await w.t.db.delete(subscriptionSkips).where(eq(subscriptionSkips.requestId, requestId));
    assert.deepEqual((await s.commit(d, key)).userErrors, []);
  });

  test("a next billing date is refused while an unskip is in flight", async () => {
    const s = await subscribe();
    const d = await s.open({ nextBillingDate: gqlTime(days(9)) });
    const requestId = await pendingSkip(s);
    await w.t.db.update(subscriptionSkips).set({ completedAt: new Date(), unskipRequestId: randomUUID(), unskipStartedAt: new Date() }).where(eq(subscriptionSkips.requestId, requestId));
    const was = await s.snapshot();
    assert.match((await s.commit(d)).userErrors[0].message, /billing cycles is in progress/);
    assert.equal(await s.snapshot(), was);
  });

  test("a skip left by a dead run that Stripe took is settled first, so the date is refused: its cycle is skipped", async () => {
    const s = await subscribe();
    const d = await s.open({ nextBillingDate: gqlTime(days(9)) });
    const requestId = await pendingSkip(s);
    const [skip] = await w.t.db.select().from(subscriptionSkips).where(eq(subscriptionSkips.requestId, requestId));
    const asked = await s.commit(await s.open({ note: "x" })); // a governance request that has ended, for the dead run's
    await w.t.db.update(subscriptionSkips).set({ requestId: asked.request }).where(eq(subscriptionSkips.requestId, requestId));
    const d2 = await s.open({ nextBillingDate: gqlTime(days(9)) });
    s.stripe().pause_collection = { behavior: "void", resumes_at: skip.resumesAt.getTime() / 1000 };
    const calls = s.calls().length;
    assert.match((await s.commit(d2)).userErrors[0].message, /has a skipped billing cycle ahead/);
    assert.equal(s.calls().length, calls);
    assert.notEqual(d, d2);
  });

  // ---- governance ----

  const withRules = async (rules: Json, run: () => Promise<void>) => {
    await w.t.db.insert(govPolicy).values({ orgId: w.shop.orgId, rules });
    try { await run(); } finally { await w.t.db.delete(govPolicy).where(eq(govPolicy.orgId, w.shop.orgId)); }
  };

  test("a policy that denies cancel, pause, resume or the next billing date denies a draft that would do it", async () => {
    const cases: [string, "active" | "paused", Json][] = [
      ["cm.subscription.cancel", "active", { status: "CANCELLED" }], ["cm.subscription.pause", "active", { status: "PAUSED" }],
      ["cm.subscription.resume", "paused", { status: "ACTIVE" }], ["cm.subscription.set_next_billing_date", "active", { nextBillingDate: gqlTime(days(9)) }],
      ["cm.subscription.set_next_billing_date", "paused", { status: "ACTIVE", nextBillingDate: gqlTime(days(9)) }],
    ];
    for (const [action, status, input] of cases) {
      const s = await subscribe(status);
      const d = await s.open(input);
      const note = await s.open({ note: "fine" });
      const was = await s.snapshot();
      await withRules({ [action]: { level: 0 } }, async () => {
        const [error] = (await s.commit(d)).userErrors;
        assert.equal(error?.code, "GOVERNANCE_DENIED", action);
        assert.ok(error.message.includes(action), error.message);
        assert.equal(await s.snapshot(), was);
        assert.deepEqual((await s.commit(note)).userErrors, [], "a draft that does not do it commits");
      });
    }
  });

  const approve = async (request: string) => {
    const res = await w.admin(`/approvals/${request}/approve`, {}, "POST", approver);
    return { status: res.status, text: await res.text() };
  };

  test("an approval is of the draft as it was asked for: an edit after it is not committed", async () => {
    await withRules({ "cm.subscription.cancel": { level: 1, twoPeople: true } }, async () => {
      for (const change of ["note", "line", "status", "address"] as const) {
        const s = await subscribe();
        const d = await s.open({ status: "CANCELLED", note: "as asked" });
        const asked = await s.commit(d);
        assert.equal(asked.userErrors[0].code, "PENDING_APPROVAL");
        const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, asked.request));
        assert.deepEqual([request.status, (request.params as Json).contractStatus], ["pending", "cancelled"], "the approver sees what the commit does");
        if (change === "note") await s.edit(d, { note: "another" });
        else if (change === "address") await s.edit(d, { deliveryMethod: { shipping: { address: { address1: "10 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA" } } } });
        else if (change === "line") await s.editLine(d, { quantity: 9 });
        else await s.edit(d, { status: "ACTIVE" });
        const was = await s.snapshot();
        await approve(asked.request);
        assert.deepEqual(await requestStatus(request.idempotencyKey), ["failed"], change);
        assert.equal(await s.snapshot(), was);
        await untouched(s, d);
      }
    });
  });

  test("an approved commit of an unchanged draft runs once", async () => {
    const s = await subscribe();
    await withRules({ "cm.subscription.cancel": { level: 1, twoPeople: true } }, async () => {
      const d = await s.open({ status: "CANCELLED" });
      const asked = await s.commit(d);
      const done = await approve(asked.request);
      assert.equal(done.status, 200, done.text);
    });
    assert.deepEqual([(await s.row()).status, s.calls().length], ["cancelled", 1]);
  });

  // ---- a cancel changes nothing else that is billed ----

  test("a draft that cancels is refused with any line, delivery price or discount edit, and takes a note", async () => {
    const apply = await makeDiscount("TEN");
    const edits: Record<string, (s: Sub, d: string) => Promise<unknown>> = {
      "a line's attributes": (s, d) => s.editLine(d, { customAttributes: [{ key: "Engraving", value: "Ada" }] }),
      "a line's selling plan name": (s, d) => s.editLine(d, { sellingPlanName: "Weekly, renamed" }),
      "a quantity": (s, d) => s.editLine(d, { quantity: 3 }),
      "the delivery price": (s, d) => s.edit(d, { deliveryPrice: "4.00" }),
      "a discount applied": (_s, d) => apply(d),
    };
    const refused = async (s: Sub, d: string, what: string) => {
      const was = await s.snapshot();
      assert.deepEqual((await s.commit(d)).userErrors, [{ field: ["draftId"], message: "A draft that cancels the contract cannot also change its lines, delivery price or discount", code: "INVALID" }], what);
      assert.equal(await s.snapshot(), was);
    };
    for (const [what, edit] of Object.entries(edits)) {
      const s = await subscribe();
      const d = await s.open({ status: "CANCELLED" });
      await edit(s, d);
      await refused(s, d, what);
    }
    // A discount with no cycles left, which Stripe holds no more: taking it off the contract is still a discount change.
    const s = await subscribe();
    const first = await s.open();
    await apply(first);
    assert.deepEqual((await s.commit(first)).userErrors, []);
    const t = subscriptionDiscounts;
    await w.t.db.update(t).set({ spentAt: new Date(), stripeDetachedAt: new Date() }).where(and(eq(t.orgId, w.shop.orgId), eq(t.contractId, s.id)));
    const d = await s.open({ status: "CANCELLED" });
    const discount = (await gql(`query($d: ID!) { subscriptionDraft(id: $d) { discounts(first: 1) { nodes { ... on SubscriptionManualDiscount { id } ... on SubscriptionAppliedCodeDiscount { id } } } } }`, { d })).data.subscriptionDraft.discounts.nodes[0].id;
    assert.deepEqual((await gql(`mutation($d: ID!, $x: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $x) { ${ERRORS} } }`, { d, x: discount })).data.subscriptionDraftDiscountRemove.userErrors, []);
    await refused(s, d, "a discount removed");
    // A contract with that discount is cancelled by a draft that leaves it alone, and the draft's note goes with it.
    const plain = await s.open({ status: "CANCELLED", note: "goodbye" });
    assert.deepEqual((await s.commit(plain)).userErrors, []);
    assert.deepEqual([(await s.row()).status, (await s.row()).note], ["cancelled", "goodbye"]);
  });
});
