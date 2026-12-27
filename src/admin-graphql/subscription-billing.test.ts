// CORE-SUB-1 phase 3: billing a subscription contract through the real Admin GraphQL route, against a contract made by the real checkout and Stripe
// events (FakeStripe). Expected values are written out by hand from the setup: the Tee in Large at 10.00 CAD on the weekly plan at 10 percent off
// (9.00), two of them (18.00), a shop that ships free. Stripe's subscription period ends on NEXT_PERIOD_END (test-support.ts), so the next billing date is that day; the
// checkout's own invoice is cycle 1 (billed), so the upcoming cycles start at index 1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { query } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, cycleDay, cycleSeconds, deliver, gqlTime, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: subscription billing", () => {
  let w: World;
  let restoreLog: () => void;
  let token: string;
  let checkoutId: string;
  let contractGid: string;
  /** Every updateSubscription call that reached FakeStripe, before its idempotency key is looked at. */
  const rawUpdates: { key: string; params: Json }[] = [];
  /** The last update as an unskip sent it, its key without the run's token (unskipContract keys each run by the request and the token). */
  const unskipSent = () => { const u = rawUpdates.at(-1)!; return { key: u.key.replace(/-\d{13}$/, ""), params: u.params }; };

  const post = (document: string, variables: Json = {}, headers: Record<string, string> = {}) => w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
  });
  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await post(document, variables, headers);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const outboxRows = () => w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id));
  /** What a refused or read-only call must not change: the contract, the orders, the attempts, the outbox, and Stripe. */
  const snapshot = async () => JSON.stringify({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)),
    orders: await ordersOf(),
    attempts: await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId)),
    outbox: (await outboxRows()).map((r) => [r.id, r.topic]),
    stripe: rawUpdates.length,
  }, (_k, v) => typeof v === "bigint" ? v.toString() : v);

  const ERRORS = "userErrors { field message code }";
  const CYCLE = "cycleIndex cycleStartAt cycleEndAt billingAttemptExpectedDate skipped edited status";
  const cycle = (index: number, start: string, end: string, skipped = false) =>
    ({ cycleIndex: index, cycleStartAt: start, cycleEndAt: end, billingAttemptExpectedDate: start, skipped, edited: false, status: "UNBILLED" });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlbilling", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      rawUpdates.push({ key, params: params as Json });
      return update(id, params, key);
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "bea@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "bea@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    token = (await w.signIn("bea@example.com")).tokens.access_token;
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("subscriptionBillingCycles and subscriptionBillingCycle show the upcoming cycles the Customer Account API shows, and change nothing", async () => {
    const before = await snapshot();
    const byIndex = await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 10, billingCyclesIndexRangeSelector: { startIndex: 1, endIndex: 3 }) {
      nodes { ${CYCLE} sourceContract { id } } } }`, { id: contractGid });
    const weekly = [
      cycle(1, gqlTime(cycleDay(0)), gqlTime(cycleDay(7))), cycle(2, gqlTime(cycleDay(7)), gqlTime(cycleDay(14))), cycle(3, gqlTime(cycleDay(14)), gqlTime(cycleDay(21))),
    ];
    assert.deepEqual(byIndex.data.subscriptionBillingCycles.nodes, weekly.map((c) => ({ ...c, sourceContract: { id: contractGid } })));

    // A date range holds the cycles that start in it.
    const byDate = await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 10, billingCyclesDateRangeSelector: { startDate: "${gqlTime(cycleDay(4))}", endDate: "${gqlTime(cycleDay(15))}" }) {
      nodes { cycleIndex } } }`, { id: contractGid });
    assert.deepEqual(byDate.data.subscriptionBillingCycles.nodes, [{ cycleIndex: 2 }, { cycleIndex: 3 }]);
    const reversed = await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 2, reverse: true, billingCyclesIndexRangeSelector: { startIndex: 1, endIndex: 3 }) {
      nodes { cycleIndex } pageInfo { hasNextPage } } }`, { id: contractGid });
    assert.deepEqual(reversed.data.subscriptionBillingCycles, { nodes: [{ cycleIndex: 3 }, { cycleIndex: 2 }], pageInfo: { hasNextPage: true } });

    const ONE = `query($input: SubscriptionBillingCycleInput!) { subscriptionBillingCycle(billingCycleInput: $input) { ${CYCLE} } }`;
    assert.deepEqual((await gql(ONE, { input: { contractId: contractGid, selector: { index: 2 } } })).data.subscriptionBillingCycle, weekly[1]);
    assert.deepEqual((await gql(ONE, { input: { contractId: contractGid, selector: { date: gqlTime(cycleDay(2, "12:00")) } } })).data.subscriptionBillingCycle, weekly[0]);
    assert.equal((await gql(ONE, { input: { contractId: contractGid, selector: { index: 0 } } })).data.subscriptionBillingCycle, null, "cycle 0 is billed: not upcoming");
    assert.equal((await gql(ONE, { input: { contractId: "gid://shopify/SubscriptionContract/999999", selector: { index: 1 } } })).data.subscriptionBillingCycle, null);

    const customer = await query(w.c, token, `{ customer { subscriptionContracts(first: 1) { nodes { upcomingBillingCycles(first: 3) { nodes { ${CYCLE} } } } } } }`);
    assert.equal(customer.json.errors, undefined, JSON.stringify(customer.json.errors));
    assert.deepEqual(customer.json.data.customer.subscriptionContracts.nodes[0].upcomingBillingCycles.nodes, weekly);
    assert.equal(await snapshot(), before, "reading cycles changes nothing");
  });

  test("subscriptionContractSetNextBillingDate moves the next charge at Stripe and on the contract, queues one update, and Stripe's later event keeps it", async () => {
    const SET = `mutation($id: ID!, $date: DateTime!) { subscriptionContractSetNextBillingDate(contractId: $id, date: $date) { contract { id nextBillingDate revisionId status } ${ERRORS} } }`;
    const before = await snapshot();
    const past = await gql(SET, { id: contractGid, date: "2026-01-01T00:00:00Z" });
    assert.deepEqual(past.data.subscriptionContractSetNextBillingDate, { contract: null, userErrors: [{ field: ["date"], message: "The next billing date must be in the future", code: "INVALID" }] });
    const unknown = await gql(SET, { id: "gid://shopify/SubscriptionContract/999999", date: gqlTime(cycleDay(4)) });
    assert.deepEqual(unknown.data.subscriptionContractSetNextBillingDate, { contract: null, userErrors: [{ field: ["contractId"], message: "Subscription contract does not exist", code: "INVALID" }] });
    assert.equal(await snapshot(), before, "a refused date changes nothing");

    const was = await contractRow();
    const outboxBefore = (await outboxRows()).map((r) => r.id);
    const done = await gql(SET, { id: contractGid, date: cycleDay(4, "15:30:00.250").toISOString() });
    assert.deepEqual(done.data.subscriptionContractSetNextBillingDate, {
      contract: { id: contractGid, nextBillingDate: gqlTime(cycleDay(4, "15:30")), revisionId: String(was.version + 1), status: "ACTIVE" }, userErrors: [],
    });
    // Stripe: the subscription's next invoice is at that second (a trial until then, no proration), keyed by the governance request.
    assert.deepEqual(rawUpdates.at(-1), { key: `sub-next-billing-${done.request}`, params: { trial_end: cycleSeconds(4, "15:30"), proration_behavior: "none" } });
    const now = await contractRow();
    assert.deepEqual([now.nextBillingAt?.toISOString(), now.version, now.status], [cycleDay(4, "15:30").toISOString(), was.version + 1, "active"]);

    const queued = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id));
    assert.deepEqual(queued.map((r) => r.topic), ["subscription_contracts/update"]);
    assert.equal((queued[0].payload as Json).next_billing_date, cycleDay(4, "15:30").toISOString());
    const [customer] = await w.t.db.select().from(customers).where(eq(customers.id, now.customerId));
    const [origin] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, now.originOrderId!)));
    const body = await renderPayload({ db: w.t.db, orgId: w.shop.orgId, topic: "subscription_contracts/update", shopDomain: "billing.example", metafieldNamespaces: [], at: new Date() }, queued[0].payload as Json);
    assert.deepEqual(body, {
      admin_graphql_api_id: contractGid, id: Number(now.legacyId),
      billing_policy: { interval: "week", interval_count: 1, min_cycles: null, max_cycles: null }, currency_code: "CAD",
      customer_id: Number(customer.legacyId), admin_graphql_api_customer_id: `gid://shopify/Customer/${customer.legacyId}`,
      delivery_policy: { interval: "week", interval_count: 1 }, status: "active",
      admin_graphql_api_origin_order_id: `gid://shopify/Order/${origin.legacyId}`, origin_order_id: Number(origin.legacyId), revision_id: String(was.version + 1),
    });

    // Stripe then says the subscription is trialing until that second: the contract stays active with that date, and nothing is queued.
    const settled = await snapshot();
    const trialing = subscriptionEvent(w, "updated", checkoutId, { status: "trialing", trial_end: cycleSeconds(4, "15:30"), current_period_end: cycleSeconds(4, "15:30") });
    assert.equal((await deliver(w.app, w.shop.orgId, trialing)).status, 200);
    assert.equal(await snapshot(), settled, "Stripe's trialing event changes nothing");

    // The Customer Account API's cycles start there.
    const customerCycles = await query(w.c, token, `{ customer { subscriptionContracts(first: 1) { nodes { nextBillingDate upcomingBillingCycles(first: 2) { nodes { cycleIndex cycleStartAt } } } } } }`);
    assert.deepEqual(customerCycles.json.data.customer.subscriptionContracts.nodes[0], {
      nextBillingDate: gqlTime(cycleDay(4, "15:30")), upcomingBillingCycles: { nodes: [{ cycleIndex: 1, cycleStartAt: gqlTime(cycleDay(4, "15:30")) }, { cycleIndex: 2, cycleStartAt: gqlTime(cycleDay(11, "15:30")) }] },
    });

    // A paused contract has no next charge to move.
    assert.equal((await w.admin(`/subscription-contracts/${now.id}/pause`, { by: "staff" })).status, 200);
    const paused = await snapshot();
    const refused = await gql(SET, { id: contractGid, date: gqlTime(cycleDay(26)) });
    assert.deepEqual(refused.data.subscriptionContractSetNextBillingDate, { contract: null, userErrors: [{ field: ["contractId"], message: "This subscription is paused: only an active contract has a next billing date to set", code: "INVALID" }] });
    assert.equal(await snapshot(), paused);
    assert.equal((await w.admin(`/subscription-contracts/${now.id}/resume`, { by: "staff" })).status, 200);
  });

  test("subscriptionBillingCycleSkip skips only the next cycle, through the skip the Customer Account API uses", async () => {
    // The next cycle is 1, on the date set above (cycle 1's day + 4, 15:30Z).
    const SKIP = `mutation($input: SubscriptionBillingCycleInput!) { subscriptionBillingCycleSkip(billingCycleInput: $input) { billingCycle { ${CYCLE} sourceContract { id } } ${ERRORS} } }`;
    const before = await snapshot();
    const later = await gql(SKIP, { input: { contractId: contractGid, selector: { index: 2 } } });
    assert.deepEqual(later.data.subscriptionBillingCycleSkip, { billingCycle: null, userErrors: [{ field: ["billingCycleInput", "selector"], message: "Only the next billing cycle can be skipped", code: "INVALID" }] });
    assert.equal(await snapshot(), before);

    const outboxBefore = (await outboxRows()).map((r) => r.id);
    const done = await gql(SKIP, { input: { contractId: contractGid, selector: { index: 1 } } });
    const queued = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id));
    assert.deepEqual(queued.map(r => r.topic).sort(), ["subscription_billing_cycles/skip", "subscription_contracts/update"]);
    assert.deepEqual(done.data.subscriptionBillingCycleSkip, {
      billingCycle: { ...cycle(1, gqlTime(cycleDay(4, "15:30")), gqlTime(cycleDay(11, "15:30")), true), sourceContract: { id: contractGid } }, userErrors: [],
    });
    // Stripe pauses collection until 12 hours after the skipped date, so that cycle's invoice is voided.
    assert.deepEqual(rawUpdates.at(-1), { key: `sub-skip-${done.request}`, params: { pause_collection: { behavior: "void", resumes_at: cycleSeconds(5, "03:30") } } });
    const row = await contractRow();
    assert.deepEqual([row.nextBillingAt?.toISOString(), row.skippedDates.map((d) => d.toISOString())], [cycleDay(11, "15:30").toISOString(), [cycleDay(4, "15:30").toISOString()]]);
    const cycles = await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 3, billingCyclesIndexRangeSelector: { startIndex: 1, endIndex: 3 }) { nodes { cycleIndex skipped cycleStartAt } } }`, { id: contractGid });
    assert.deepEqual(cycles.data.subscriptionBillingCycles.nodes, [
      { cycleIndex: 1, skipped: true, cycleStartAt: gqlTime(cycleDay(4, "15:30")) }, { cycleIndex: 2, skipped: false, cycleStartAt: gqlTime(cycleDay(11, "15:30")) },
      { cycleIndex: 3, skipped: false, cycleStartAt: gqlTime(cycleDay(18, "15:30")) },
    ]);

    // While Stripe holds the skip, a new next billing date is refused: Stripe would move a paused cycle.
    const held = await snapshot();
    const set = await gql(`mutation($id: ID!) { subscriptionContractSetNextBillingDate(contractId: $id, date: "${gqlTime(cycleDay(54))}") { contract { id } ${ERRORS} } }`, { id: contractGid });
    assert.deepEqual(set.data.subscriptionContractSetNextBillingDate.userErrors, [{ field: ["contractId"], message: "This subscription has a skipped billing cycle ahead", code: "INVALID" }]);
    assert.equal(await snapshot(), held);
  });

  test("subscriptionBillingCycleUnskip gives a skipped cycle back at Stripe and on the contract, the last skip first, and refuses a billed, past or unskipped cycle", async () => {
    // From the skip above: cycle 1 (day 4, 15:30Z) is skipped, the next charge is cycle 2 (day 11, 15:30Z), Stripe pauses collection until
    // day 5, 03:30Z. Days count from NEXT_PERIOD_END.
    const UNSKIP = `mutation($input: SubscriptionBillingCycleInput!) { subscriptionBillingCycleUnskip(billingCycleInput: $input) { billingCycle { ${CYCLE} sourceContract { id } } ${ERRORS} } }`;
    const SKIP = `mutation($input: SubscriptionBillingCycleInput!) { subscriptionBillingCycleSkip(billingCycleInput: $input) { billingCycle { cycleIndex skipped } ${ERRORS} } }`;
    const unskip = async (selector: Json, contractId = contractGid) => (await gql(UNSKIP, { input: { contractId, selector } }));
    const refusal = (field: string[], message: string) => ({ billingCycle: null, userErrors: [{ field, message, code: "INVALID" }] });

    const before = await snapshot();
    assert.deepEqual((await unskip({ index: 1 }, "gid://shopify/SubscriptionContract/999999")).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "contractId"], "Subscription contract does not exist"));
    assert.deepEqual((await unskip({ index: 0 })).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "selector"], "This billing cycle is already billed"));
    assert.deepEqual((await unskip({ date: "2026-12-01T00:00:00Z" })).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "selector"], "This billing cycle is in the past"));
    assert.deepEqual((await unskip({ index: 2 })).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "selector"], "This billing cycle is not skipped"));
    assert.deepEqual((await unskip({ index: 400 })).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "selector"], "Billing cycle not found"));
    assert.equal(await snapshot(), before, "a refused unskip changes nothing");

    const was = await contractRow();
    const outboxBefore = (await outboxRows()).map((r) => r.id);
    const done = await unskip({ index: 1 });
    assert.deepEqual(done.data.subscriptionBillingCycleUnskip, {
      billingCycle: { ...cycle(1, gqlTime(cycleDay(4, "15:30")), gqlTime(cycleDay(11, "15:30"))), sourceContract: { id: contractGid } }, userErrors: [],
    });
    // Stripe: collection is no longer paused, so the cycle's invoice is charged on its date. Keyed by the governance request.
    assert.deepEqual(unskipSent(), { key: `sub-unskip-${done.request}`, params: { pause_collection: "" } });
    const row = await contractRow();
    assert.deepEqual([row.nextBillingAt?.toISOString(), row.skippedDates, row.version], [cycleDay(4, "15:30").toISOString(), [], was.version + 1]);
    const queued = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id));
    assert.deepEqual(queued.map(r => r.topic).sort(), ["subscription_billing_cycles/unskip", "subscription_contracts/update"]);
    const update = queued.find(r => r.topic === "subscription_contracts/update")!;
    assert.equal((update.payload as Json).next_billing_date, cycleDay(4, "15:30").toISOString());
    const cycleEvent = queued.find(r => r.topic === "subscription_billing_cycles/unskip")!;
    assert.equal((cycleEvent.payload as Json).cycle_start_at, cycleDay(4, "15:30").toISOString());
    const cycles = await gql(`query($id: ID!) { subscriptionBillingCycles(contractId: $id, first: 2) { nodes { cycleIndex skipped cycleStartAt } } }`, { id: contractGid });
    assert.deepEqual(cycles.data.subscriptionBillingCycles.nodes, [
      { cycleIndex: 1, skipped: false, cycleStartAt: gqlTime(cycleDay(4, "15:30")) }, { cycleIndex: 2, skipped: false, cycleStartAt: gqlTime(cycleDay(11, "15:30")) },
    ]);
    // The same request again changes nothing more.
    const settled = await snapshot();
    assert.deepEqual((await unskip({ index: 1 })).data.subscriptionBillingCycleUnskip, refusal(["billingCycleInput", "selector"], "This billing cycle is not skipped"));
    assert.equal(await snapshot(), settled);

    // Stripe's event after the unskip (no pause, the period still ends on the cycle's date) changes nothing; nor does a late one that still shows the pause.
    const unpaused = subscriptionEvent(w, "updated", checkoutId, { current_period_end: cycleSeconds(4, "15:30"), pause_collection: null });
    assert.equal((await deliver(w.app, w.shop.orgId, unpaused)).status, 200);
    const stale = subscriptionEvent(w, "updated", checkoutId, { current_period_end: cycleSeconds(4, "15:30"), pause_collection: { behavior: "void", resumes_at: cycleSeconds(5, "03:30") } });
    assert.equal((await deliver(w.app, w.shop.orgId, stale)).status, 200);
    assert.equal(await snapshot(), settled, "Stripe's events after an unskip change nothing");

    // Two skips: Stripe pauses through both. Only the later one can be unskipped first, and Stripe's pause goes back to the earlier one's end.
    assert.deepEqual((await gql(SKIP, { input: { contractId: contractGid, selector: { index: 1 } } })).data.subscriptionBillingCycleSkip, { billingCycle: { cycleIndex: 1, skipped: true }, userErrors: [] });
    assert.deepEqual((await gql(SKIP, { input: { contractId: contractGid, selector: { index: 2 } } })).data.subscriptionBillingCycleSkip, { billingCycle: { cycleIndex: 2, skipped: true }, userErrors: [] });
    assert.deepEqual(rawUpdates.at(-1)?.params, { pause_collection: { behavior: "void", resumes_at: cycleSeconds(12, "03:30") } }, "until day 12, 03:30Z");
    const twice = await snapshot();
    assert.deepEqual((await unskip({ index: 1 })).data.subscriptionBillingCycleUnskip,
      refusal(["billingCycleInput", "selector"], "A later billing cycle is skipped: unskip it first"));
    assert.equal(await snapshot(), twice);

    const second = await unskip({ index: 2 });
    assert.deepEqual(second.data.subscriptionBillingCycleUnskip.billingCycle, { ...cycle(2, gqlTime(cycleDay(11, "15:30")), gqlTime(cycleDay(18, "15:30"))), sourceContract: { id: contractGid } });
    assert.deepEqual(unskipSent(), { key: `sub-unskip-${second.request}`, params: { pause_collection: { behavior: "void", resumes_at: cycleSeconds(5, "03:30") } } });
    const one = await contractRow();
    assert.deepEqual([one.nextBillingAt?.toISOString(), one.skippedDates.map((d) => d.toISOString())], [cycleDay(11, "15:30").toISOString(), [cycleDay(4, "15:30").toISOString()]]);

    const first = await unskip({ date: gqlTime(cycleDay(6)) });
    assert.deepEqual(first.data.subscriptionBillingCycleUnskip.billingCycle.cycleIndex, 1);
    assert.deepEqual(unskipSent(), { key: `sub-unskip-${first.request}`, params: { pause_collection: "" } });
    const none = await contractRow();
    assert.deepEqual([none.nextBillingAt?.toISOString(), none.skippedDates], [cycleDay(4, "15:30").toISOString(), []]);

    // A paused contract has no cycle to unskip.
    assert.equal((await w.admin(`/subscription-contracts/${none.id}/pause`, { by: "staff" })).status, 200);
    assert.deepEqual((await unskip({ index: 1 })).data.subscriptionBillingCycleUnskip, refusal(["billingCycleInput", "selector"], "Billing cycle not found"));
    assert.equal((await w.admin(`/subscription-contracts/${none.id}/resume`, { by: "staff" })).status, 200);
  });

  test("schedule edits skip and restore the selected cycle once, keeping the contract schedule anchored", async () => {
    const edit = `mutation SubscriptionBillingCycleScheduleEdit($billingCycleInput:SubscriptionBillingCycleInput!, $input:SubscriptionBillingCycleScheduleEditInput!) {
      subscriptionBillingCycleScheduleEdit(billingCycleInput:$billingCycleInput, input:$input) {
        billingCycle { cycleIndex skipped } userErrors { field message code }
      }
    }`;
    const call = async (input: Json, selector: Json, key: string) => (await gql(edit, {
      billingCycleInput: { contractId: contractGid, selector }, input: { reason: "MERCHANT_INITIATED", ...input },
    }, { "idempotency-key": key })).data.subscriptionBillingCycleScheduleEdit;
    const before = await snapshot();
    const start = (await contractRow()).nextBillingAt!.toISOString();
    for (const [input, selector, code] of [
      [{}, { index: 1 }, "EMPTY_BILLING_CYCLE_EDIT_SCHEDULE_INPUT"],
      [{ skip: true, billingDate: start }, { index: 1 }, "BILLING_DATE_SET_ON_SKIPPED"],
      [{ billingDate: start }, { index: 1 }, "INVALID"],
      [{ skip: true }, { index: 2 }, "INVALID"],
      [{ skip: true }, { date: start, index: 1 }, "INVALID"],
    ] as const) {
      const refused = await call(input, selector, crypto.randomUUID());
      assert.equal(refused.billingCycle, null);
      assert.equal(refused.userErrors[0].code, code);
    }
    assert.equal(await snapshot(), before);
    const updates = rawUpdates.length;
    for (const skip of [true, false]) {
      const key = crypto.randomUUID();
      const selector = skip ? { index: 1 } : { date: start };
      const result = await call({ skip }, selector, key);
      assert.deepEqual(result, { billingCycle: { cycleIndex: 1, skipped: skip }, userErrors: [] });
      assert.deepEqual(await call({ skip }, selector, key), result);
      assert.equal((await contractRow()).skippedDates.length, skip ? 1 : 0);
      assert.equal(rawUpdates.length, updates + (skip ? 1 : 2));
    }
    assert.equal((await contractRow()).nextBillingAt!.toISOString(), start);
  });

  test("an app with write_own_subscription_contracts is refused the billing mutations on a contract it does not own with INVALID, a code their error enum has", async () => {
    // Made with the store the /apps routes use (this test server has no webhook key, which those routes need).
    const scopes = ["read_own_subscription_contracts", "write_own_subscription_contracts"];
    const appToken = await withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: "Subscriptions app", kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const before = await snapshot();
    const set = await gql(`mutation($id: ID!) { subscriptionContractSetNextBillingDate(contractId: $id, date: "${gqlTime(cycleDay(54))}") { contract { id } ${ERRORS} } }`,
      { id: contractGid }, { "x-shopify-access-token": appToken });
    assert.deepEqual(set.data.subscriptionContractSetNextBillingDate.contract, null);
    assert.deepEqual(set.data.subscriptionContractSetNextBillingDate.userErrors.map((e: { code: string }) => e.code), ["INVALID"]);
    assert.match(set.data.subscriptionContractSetNextBillingDate.userErrors[0].message, /^The app does not own this subscription contract$/);
    assert.equal(await snapshot(), before, "a refused app changes nothing");

    // Unskip: a cycle the shop's staff skipped, which the app may not give back.
    const skipped = await gql(`mutation($id: ID!) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } ${ERRORS} } }`, { id: contractGid });
    assert.deepEqual(skipped.data.subscriptionBillingCycleSkip, { billingCycle: { skipped: true }, userErrors: [] });
    const held = await snapshot();
    const unskip = await gql(`mutation($id: ID!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } ${ERRORS} } }`,
      { id: contractGid }, { "x-shopify-access-token": appToken });
    assert.equal(unskip.data.subscriptionBillingCycleUnskip.billingCycle, null);
    assert.deepEqual(unskip.data.subscriptionBillingCycleUnskip.userErrors.map((e: { code: string }) => e.code), ["INVALID"]);
    assert.match(unskip.data.subscriptionBillingCycleUnskip.userErrors[0].message, /^The app does not own this subscription contract$/);
    assert.equal(await snapshot(), held, "a refused app changes nothing");
  });
});
