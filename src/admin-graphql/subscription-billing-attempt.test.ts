// CORE-SUB-2 item 4: subscriptionBillingAttemptCreate through the real Admin GraphQL route, against a contract made by the real checkout and Stripe
// events (FakeStripe). A billing attempt pays a cycle's open Stripe invoice at most once, or waits for Stripe's own schedule; it never charges a paid
// cycle, never charges early and never moves the next billing date. Expected values are written out by hand from the setup: the Tee in Large at 10.00
// CAD on the weekly plan at 10 percent off (9.00), two of them (18.00), a shop that ships free. The checkout's own invoice (in_test_1) is cycle 0;
// Stripe's period ends on NEXT_PERIOD_END (test-support.ts), so cycle 1 is due then. Today (the test clock is the real one) is weeks before that.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { fakeDeps } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { baseGovernance } from "../governance/base.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, cycleDay, cycleSeconds, deliver, gqlTime, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: subscriptionBillingAttemptCreate bills a cycle at most once, never early", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  let contractId: string;
  const rawUpdates: { key: string; params: Json }[] = [];
  const retrieves: string[] = [];
  let base: FakeBase;
  let together: { want: number; seen: number; open: () => void; opened: Promise<void> } | null = null;

  const post = (document: string, variables: Json = {}, token = ADMIN_TOKEN, app = () => w.app) => app().request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query: document, variables }),
  });
  const gql = async (document: string, variables: Json = {}, token = ADMIN_TOKEN, app = () => w.app) => {
    const res = await post(document, variables, token, app);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ATTEMPT = "id idempotencyKey ready errorCode errorMessage originTime order { id } subscriptionContract { id }";
  const CREATE = `mutation($id: ID!, $input: SubscriptionBillingAttemptInput!) { subscriptionBillingAttemptCreate(subscriptionContractId: $id, subscriptionBillingAttemptInput: $input) {
    subscriptionBillingAttempt { ${ATTEMPT} } userErrors { field message code } } }`;
  const bill = async (input: Json, token = ADMIN_TOKEN, id = contractGid, app = () => w.app) =>
    (await gql(CREATE, { id, input }, token, app)).subscriptionBillingAttemptCreate as { subscriptionBillingAttempt: any; userErrors: { field: string[]; message: string; code: string }[] };
  const refusal = (field: string[], message: string, code: string) => ({ subscriptionBillingAttempt: null, userErrors: [{ field, message, code }] });

  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const outboxRows = () => w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id));
  const claims = () => w.t.db.select().from(subscriptionCycleCharges).where(eq(subscriptionCycleCharges.orgId, w.shop.orgId));
  const attemptOf = async (invoice: string, status: "success" | "failure") => (await w.t.db.select().from(subscriptionBillingAttempts)
    .where(and(eq(subscriptionBillingAttempts.orgId, w.shop.orgId), eq(subscriptionBillingAttempts.stripeInvoiceId, invoice), eq(subscriptionBillingAttempts.status, status))))[0];
  /** What a refused or answered-from-a-claim call must not change: the contract, the orders, the attempts, the claims, the outbox, and any Stripe write. */
  const snapshot = async () => JSON.stringify({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)),
    orders: await ordersOf(),
    attempts: await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId)),
    claims: await claims(),
    outbox: (await outboxRows()).map((r) => [r.id, r.topic]),
    pays: w.stripe.payCalls.length, updates: rawUpdates.length,
  }, (_k, v) => typeof v === "bigint" ? v.toString() : v);
  const render = async (row: { topic: string; payload: unknown }) => renderPayload({ db: w.t.db, orgId: w.shop.orgId, topic: row.topic, shopDomain: "billing.example", metafieldNamespaces: [], at: new Date() }, row.payload as Json) as Promise<Json>;
  const attemptGid = (id: string) => `gid://shopify/SubscriptionBillingAttempt/${id}`;
  const orderGid = async (invoice: string) => `gid://shopify/Order/${(await ordersOf()).find((o) => o.stripeInvoiceId === invoice)!.legacyId}`;

  /** A renewal invoice of the subscription, as Stripe sends it in its events and answers GET /v1/invoices/:id. */
  const renewal = (id: string, periodEnd: number) => invoiceObject(w, checkoutId, { id, reason: "subscription_cycle", total: 1800, periodEnd });
  const paid = (id: string, periodEnd: number) => deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewal(id, periodEnd)));
  /** Stripe could not charge a renewal: the invoice stays open, and Stripe keeps the card's error on its payment intent. */
  const failed = (id: string, periodEnd: number, error = { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." }) => {
    w.stripe.paymentErrors.set(`pi_${id}`, error);
    w.stripe.invoiceObjects.set(id, { id, object: "invoice", status: "open", billing_reason: "subscription_cycle", currency: "cad", parent: { subscription_details: { subscription: IDS.subscription } } });
    return deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", renewal(id, periodEnd)));
  };
  const cycleKey = (index: number) => `bill-cycle-${contractId}-${index}`;

  const CYCLE_2 = cycleSeconds(7);
  let appToken: string;
  let agentKey: string;
  let baseApp: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlbillattempt", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      rawUpdates.push({ key, params: params as Json });
      return update(id, params, key);
    };
    // Two calls at once both read Stripe before either claims (test 7): each read waits until `together` reads are in flight (2 s at most).
    const retrieve = w.stripe.retrieveInvoice.bind(w.stripe);
    w.stripe.retrieveInvoice = async (id: string) => {
      retrieves.push(id);
      if (together) {
        together.seen++;
        if (together.seen >= together.want) together.open();
        await Promise.race([together.opened, new Promise((r) => setTimeout(r, 2000))]);
      }
      return retrieve(id);
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "bea@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "bea@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    // The checkout's own invoice is paid: cycle 0 has its success attempt.
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: IDS.firstInvoice, reason: "subscription_create", total: 1800 })))).status, 200);
    const c = await contractRow();
    contractId = c.id;
    contractGid = `gid://shopify/SubscriptionContract/${c.legacyId}`;
    assert.deepEqual([c.cyclesBilled, c.nextBillingAt?.toISOString(), c.status], [1, cycleDay(0).toISOString(), "active"]);

    const scopes = ["read_own_subscription_contracts", "write_own_subscription_contracts"];
    appToken = await withTx(w.t.db, async (tx) => {
      const app = await createShopApp(tx, w.shop.orgId, { title: "Subscriptions app", kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const owner = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner" });
    agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Billing agent", onBehalfOf: owner.id })).key;
    // The same shop and database, with Base deciding: a money action is Base's to run.
    base = await new FakeBase().start();
    base.setRule(w.shop.orgId, "cm.subscription.billing_attempt_create", { level: 2 });
    baseApp = await createApp(w.t.db, fakeDeps(w.stripe), {
      admin: {}, outbox: outboxDepsFromEnv({}), email: w.c.deps.email, customer: w.c.deps,
      governance: baseGovernance(w.t.db, { url: base.url, key: base.agentKey, timeoutMs: 2000 }),
    });
  });
  after(async () => {
    restoreLog();
    await base?.stop();
    await w.t.drop();
  });

  test("1. a cycle more than 24 hours ahead is refused with BILLING_CYCLE_CHARGE_BEFORE_EXPECTED_DATE; unknown cycles and inputs are refused; nothing changes", async () => {
    const before = await snapshot();
    const early = refusal(["subscriptionBillingAttemptInput", "billingCycleSelector"], "A billing cycle cannot be billed more than 24 hours before its expected date", "BILLING_CYCLE_CHARGE_BEFORE_EXPECTED_DATE");
    assert.deepEqual(await bill({ idempotencyKey: "early-1" }), early, "the current cycle, 1, is due on NEXT_PERIOD_END");
    assert.deepEqual(await bill({ idempotencyKey: "early-2", billingCycleSelector: { index: 1 } }), early);
    assert.deepEqual(await bill({ idempotencyKey: "early-3", billingCycleSelector: { date: gqlTime(cycleDay(2)) } }), early);
    assert.deepEqual(await bill({ idempotencyKey: "early-4", billingCycleSelector: { index: 2 } }), early);
    assert.deepEqual(await bill({ idempotencyKey: "far", billingCycleSelector: { index: 400 } }),
      refusal(["subscriptionBillingAttemptInput", "billingCycleSelector"], "No upcoming billing cycle has this index", "CYCLE_INDEX_OUT_OF_RANGE"));
    assert.deepEqual(await bill({ idempotencyKey: "past", billingCycleSelector: { date: "2026-01-01T00:00:00Z" } }),
      refusal(["subscriptionBillingAttemptInput", "billingCycleSelector"], "No upcoming billing cycle holds this date", "CYCLE_START_DATE_OUT_OF_RANGE"));
    assert.deepEqual(await bill({ idempotencyKey: " " }), refusal(["subscriptionBillingAttemptInput", "idempotencyKey"], "Idempotency key can't be blank", "BLANK"));
    assert.deepEqual(await bill({ idempotencyKey: "x" }, ADMIN_TOKEN, "gid://shopify/SubscriptionContract/999999"),
      refusal(["subscriptionContractId"], "Subscription contract does not exist", "CONTRACT_NOT_FOUND"));
    assert.deepEqual(await bill({ idempotencyKey: "origin", originTime: "2020-01-01T00:00:00Z" }),
      refusal(["subscriptionBillingAttemptInput", "originTime"], "Origin time is before the contract was created", "ORIGIN_TIME_BEFORE_CONTRACT_CREATION"));
    assert.equal(await snapshot(), before, "a refused attempt changes nothing");
    assert.deepEqual([w.stripe.payCalls, retrieves, rawUpdates], [[], [], []], "and asks nothing of Stripe");
  });

  test("3a. the checkout's own cycle, paid already, is never charged: the answer is its success attempt", async () => {
    const before = await snapshot();
    const out = await bill({ idempotencyKey: "cycle-0", billingCycleSelector: { index: 0 } });
    const own = await attemptOf(IDS.firstInvoice, "success");
    assert.deepEqual(out, {
      subscriptionBillingAttempt: { id: attemptGid(own.id), idempotencyKey: IDS.firstInvoice, ready: true, errorCode: null, errorMessage: null, originTime: null,
        order: { id: await orderGid(IDS.firstInvoice) }, subscriptionContract: { id: contractGid } },
      userErrors: [],
    });
    assert.equal(await snapshot(), before, "nothing is claimed or asked of Stripe");
  });

  test("6a. paused, skipped and the refusals of a person-only money action: nothing is claimed and Stripe is not asked", async () => {
    const before = await snapshot();
    assert.equal((await w.admin(`/subscription-contracts/${contractId}/pause`, { by: "staff" })).status, 200);
    const paused = await snapshot();
    assert.deepEqual(await bill({ idempotencyKey: "paused" }), refusal(["subscriptionContractId"], "This subscription is paused", "CONTRACT_PAUSED"));
    assert.equal(await snapshot(), paused);
    assert.equal((await w.admin(`/subscription-contracts/${contractId}/resume`, { by: "staff" })).status, 200);

    const SKIP = `mutation($id: ID!) { subscriptionBillingCycleSkip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } userErrors { code } } }`;
    assert.deepEqual((await gql(SKIP, { id: contractGid })).subscriptionBillingCycleSkip, { billingCycle: { skipped: true }, userErrors: [] });
    const skipped = await snapshot();
    assert.deepEqual(await bill({ idempotencyKey: "skipped", billingCycleSelector: { index: 1 } }),
      refusal(["subscriptionBillingAttemptInput", "billingCycleSelector"], "This billing cycle is skipped", "BILLING_CYCLE_SKIPPED"));
    assert.equal(await snapshot(), skipped);
    const UNSKIP = `mutation($id: ID!) { subscriptionBillingCycleUnskip(billingCycleInput: { contractId: $id, selector: { index: 1 } }) { billingCycle { skipped } userErrors { code } } }`;
    assert.deepEqual((await gql(UNSKIP, { id: contractGid })).subscriptionBillingCycleUnskip, { billingCycle: { skipped: false }, userErrors: [] });
    const back = await contractRow();
    assert.deepEqual([back.nextBillingAt?.toISOString(), back.skippedDates, back.status], [cycleDay(0).toISOString(), [], "active"]);
    assert.equal(JSON.parse(await snapshot()).pays, JSON.parse(before).pays, "no billing attempt asked Stripe for a charge");
  });

  test("2. a failed renewal: the attempt pays that open invoice once; another key gets the same attempt and no call; invoice.paid makes one order and one success webhook; the next billing date never moves", async () => {
    // Stripe made cycle 1's invoice on its date, moved the subscription's period on a week, and could not charge it.
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", checkoutId, { status: "past_due", current_period_end: CYCLE_2 }))).status, 200);
    assert.equal((await failed("in_renew_1", CYCLE_2)).status, 200);
    // How a past-due cycle is held: the contract stays active with the next period's date, cyclesBilled does not move, and the failure attempt holds the invoice.
    const due = await contractRow();
    assert.deepEqual([due.status, due.nextBillingAt?.toISOString(), due.cyclesBilled, due.lastPaymentStatus], ["active", cycleDay(7).toISOString(), 1, "failed"]);
    assert.ok(await attemptOf("in_renew_1", "failure"));
    const outboxBefore = (await outboxRows()).map((r) => r.id);

    // 6b. Before any person bills it: an app and an agent key (level 2) are refused before a claim or a Stripe call, and in base mode Base gets it.
    const held = await snapshot();
    const byApp = await bill({ idempotencyKey: "app" }, appToken);
    assert.deepEqual([byApp.subscriptionBillingAttempt, byApp.userErrors.map((e) => e.code)], [null, ["INVALID"]]);
    assert.match(byApp.userErrors[0].message, /^The app does not own this subscription contract$/, "the checkout's contract is the shop's: no app owns it");
    const byAgent = await bill({ idempotencyKey: "agent" }, agentKey);
    assert.deepEqual([byAgent.subscriptionBillingAttempt, byAgent.userErrors], [null, [{ field: ["subscriptionContractId"], message: "Only a person can run this subscription action", code: "INVALID" }]]);
    // CORESUB5 item 2: in base mode too, the agent key is refused here, before Base is asked anything or runs anything.
    const baseSeen = base.requests.size;
    const agentInBase = await bill({ idempotencyKey: "agent-base" }, agentKey, contractGid, () => baseApp);
    assert.deepEqual([agentInBase.subscriptionBillingAttempt, agentInBase.userErrors], [null, [{ field: ["subscriptionContractId"], message: "Only a person can run this subscription action", code: "INVALID" }]]);
    assert.deepEqual([base.requests.size, base.ranByBase], [baseSeen, []], "Base got no request from the agent");
    const byBase = await bill({ idempotencyKey: "base" }, ADMIN_TOKEN, contractGid, () => baseApp);
    assert.deepEqual([byBase.subscriptionBillingAttempt, byBase.userErrors.map((e) => e.code)], [null, ["INVALID"]]);
    assert.match(byBase.userErrors[0].message, /^PENDING_APPROVAL: this action moves money, which Base runs/);
    assert.equal(await snapshot(), held, "no claim, no Stripe call");
    assert.deepEqual(retrieves, [], "not even a read of Stripe");

    // Stripe is read first: an invoice it holds as paid (its event not here yet), or that is another subscription's, is refused and never paid.
    const open = w.stripe.invoiceObjects.get("in_renew_1")!;
    for (const [over, why] of [[{ status: "paid" }, "is paid, not open"], [{ parent: { subscription_details: { subscription: "sub_other" } } }, "is not this subscription's"],
      [{ billing_reason: "subscription_update" }, "is not a billing cycle's invoice"]] as const) {
      w.stripe.invoiceObjects.set("in_renew_1", { ...open, ...over });
      assert.deepEqual(await bill({ idempotencyKey: "read-first" }),
        refusal(["subscriptionContractId"], `Stripe's invoice in_renew_1 for this billing cycle ${why}: it is not paid from here`, "INVALID"));
    }
    w.stripe.invoiceObjects.set("in_renew_1", open);
    assert.equal(await snapshot(), held, "no claim, no pay call");
    retrieves.length = 0;

    // A person bills the current cycle: the claim pays the open invoice, once, keyed by the cycle.
    const first = await bill({ idempotencyKey: "bill-a" });
    assert.deepEqual(first.userErrors, []);
    const [claim] = await claims();
    assert.deepEqual([claim.cycleIndex, claim.stripeInvoiceId, claim.idempotencyKey], [1, "in_renew_1", "bill-a"]);
    const gid = attemptGid(claim.id);
    assert.deepEqual(first.subscriptionBillingAttempt, { id: gid, idempotencyKey: "bill-a", ready: false, errorCode: null, errorMessage: null, originTime: null, order: null, subscriptionContract: { id: contractGid } });
    assert.deepEqual(w.stripe.payCalls, [{ id: "in_renew_1", key: cycleKey(1) }]);
    assert.deepEqual(retrieves, ["in_renew_1"], "Stripe said it is open, of this subscription, in CAD, before it was paid");
    assert.deepEqual(rawUpdates.filter((u) => !u.key.startsWith("sub-skip-") && !u.key.startsWith("sub-unskip-") && !u.key.startsWith("sub-pause-") && !u.key.startsWith("sub-resume-")), [], "no cycle reset, no trial_end");
    assert.equal((await contractRow()).nextBillingAt?.toISOString(), cycleDay(7).toISOString());

    // Another key, and the same cycle by index: the same attempt, and no Stripe call.
    const settled = await snapshot();
    assert.deepEqual((await bill({ idempotencyKey: "bill-b" })).subscriptionBillingAttempt, first.subscriptionBillingAttempt);
    assert.deepEqual((await bill({ idempotencyKey: "bill-c", billingCycleSelector: { index: 1 } })).subscriptionBillingAttempt, first.subscriptionBillingAttempt);
    assert.equal(await snapshot(), settled);
    assert.deepEqual(retrieves, ["in_renew_1"]);
    assert.deepEqual(outboxBefore, (await outboxRows()).map((r) => r.id), "the call queues no webhook");

    // Stripe's invoice.paid for it, twice: one renewal order of 18.00, and one success webhook naming the attempt.
    w.stripe.invoiceObjects.set("in_renew_1", { ...w.stripe.invoiceObjects.get("in_renew_1"), status: "paid" });
    const ordersBefore = (await ordersOf()).length;
    assert.equal((await paid("in_renew_1", CYCLE_2)).status, 200);
    assert.equal((await paid("in_renew_1", CYCLE_2)).status, 200);
    const made = (await ordersOf()).slice(ordersBefore);
    assert.deepEqual(made.map((o) => [o.totalMinor, o.stripeInvoiceId]), [[1800n, "in_renew_1"]]);
    const renewalGid = await orderGid("in_renew_1");
    const queued = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id));
    const success = queued.filter((r) => r.topic === "subscription_billing_attempts/success");
    assert.equal(success.length, 1);
    const body = await render(success[0]);
    assert.deepEqual([body.admin_graphql_api_id, body.idempotency_key, body.admin_graphql_api_order_id, body.ready, body.error_code], [gid, "bill-a", renewalGid, true, null]);
    const after = await contractRow();
    assert.deepEqual([after.nextBillingAt?.toISOString(), after.cyclesBilled, after.lastPaymentStatus], [cycleDay(7).toISOString(), 2, "succeeded"]);

    // The attempt is ready with its order, read by id and in the contract's list. Its invoice's success is shown only through it; the scheduled
    // renewal's failure, from before the claim, stays an attempt of its own.
    const READ = `query($id: ID!, $c: ID!) { subscriptionBillingAttempt(id: $id) { ${ATTEMPT} } subscriptionContract(id: $c) { billingAttempts(first: 10) { nodes { id idempotencyKey ready errorCode } } } }`;
    const ready = { id: gid, idempotencyKey: "bill-a", ready: true, errorCode: null, errorMessage: null, originTime: null, order: { id: renewalGid }, subscriptionContract: { id: contractGid } };
    const read = await gql(READ, { id: gid, c: contractGid });
    assert.deepEqual(read.subscriptionBillingAttempt, ready);
    assert.deepEqual(read.subscriptionContract.billingAttempts.nodes, [
      { id: attemptGid((await attemptOf(IDS.firstInvoice, "success")).id), idempotencyKey: IDS.firstInvoice, ready: true, errorCode: null },
      { id: attemptGid((await attemptOf("in_renew_1", "failure")).id), idempotencyKey: "in_renew_1", ready: true, errorCode: "CARD_DECLINED" },
      { id: gid, idempotencyKey: "bill-a", ready: true, errorCode: null },
    ]);
    assert.deepEqual((await gql(READ, { id: attemptGid((await attemptOf("in_renew_1", "success")).id), c: contractGid })).subscriptionBillingAttempt, ready, "the event's attempt id shows the claim");

    // 3b. A third call for that cycle, now paid: the success attempt, no call. The cycle after it is weeks away: refused as early.
    const paidAlready = await snapshot();
    assert.deepEqual(await bill({ idempotencyKey: "bill-d", billingCycleSelector: { index: 1 } }), { subscriptionBillingAttempt: ready, userErrors: [] });
    assert.equal((await bill({ idempotencyKey: "bill-e" })).userErrors[0].code, "BILLING_CYCLE_CHARGE_BEFORE_EXPECTED_DATE");
    assert.equal(await snapshot(), paidAlready);
    assert.equal(w.stripe.payCalls.length, 1);
  });

  test("4. a cycle due within 24 hours with no invoice yet: claimed, no Stripe call, not ready; Stripe's scheduled invoice.paid links it; another call does nothing", async () => {
    // Stripe's period now ends in 12 hours: cycle 2 is due then.
    const soon = Math.floor(Date.now() / 1000) + 12 * 3600;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", checkoutId, { current_period_end: soon }))).status, 200);
    const dueAt = new Date(soon * 1000).toISOString();
    assert.equal((await contractRow()).nextBillingAt?.toISOString(), dueAt);
    const pays = w.stripe.payCalls.length;
    const reads = retrieves.length;
    const updates = rawUpdates.length;

    const first = await bill({ idempotencyKey: "soon-1" });
    const claim = (await claims()).find((c) => c.cycleIndex === 2)!;
    assert.equal(claim.stripeInvoiceId, null);
    const gid = attemptGid(claim.id);
    assert.deepEqual(first, { subscriptionBillingAttempt: { id: gid, idempotencyKey: "soon-1", ready: false, errorCode: null, errorMessage: null, originTime: null, order: null, subscriptionContract: { id: contractGid } }, userErrors: [] });
    assert.deepEqual([w.stripe.payCalls.length, retrieves.length, rawUpdates.length], [pays, reads, updates], "Stripe charges it on its own schedule");
    assert.equal((await contractRow()).nextBillingAt?.toISOString(), dueAt);
    const waiting = await snapshot();
    assert.deepEqual((await bill({ idempotencyKey: "soon-2" })).subscriptionBillingAttempt, first.subscriptionBillingAttempt);
    assert.equal(await snapshot(), waiting);

    // Stripe charges cycle 2 on its date: one order, and the claim takes the invoice.
    const outboxBefore = (await outboxRows()).map((r) => r.id);
    assert.equal((await paid("in_renew_2", soon + 7 * 86400)).status, 200);
    const renewalGid = await orderGid("in_renew_2");
    const ready = { id: gid, idempotencyKey: "soon-1", ready: true, errorCode: null, errorMessage: null, originTime: null, order: { id: renewalGid }, subscriptionContract: { id: contractGid } };
    assert.deepEqual(await bill({ idempotencyKey: "soon-3", billingCycleSelector: { index: 2 } }), { subscriptionBillingAttempt: ready, userErrors: [] });
    const success = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id) && r.topic === "subscription_billing_attempts/success");
    assert.equal(success.length, 1);
    assert.deepEqual([(await render(success[0])).admin_graphql_api_id, (await render(success[0])).idempotency_key], [gid, "soon-1"]);
    assert.deepEqual([w.stripe.payCalls.length, retrieves.length, rawUpdates.length], [pays, reads, updates]);

    // 3c. Cycle 3, renewed by Stripe with no claim: asked for, it is never charged; the answer is its success attempt.
    assert.equal((await paid("in_renew_3", soon + 14 * 86400)).status, 200);
    const renewed = await snapshot();
    const out = await bill({ idempotencyKey: "cycle-3", billingCycleSelector: { index: 3 } });
    assert.deepEqual(out.subscriptionBillingAttempt, {
      id: attemptGid((await attemptOf("in_renew_3", "success")).id), idempotencyKey: "in_renew_3", ready: true, errorCode: null, errorMessage: null, originTime: null,
      order: { id: await orderGid("in_renew_3") }, subscriptionContract: { id: contractGid },
    });
    assert.equal(await snapshot(), renewed);
  });

  test("7. two calls at once for the same cycle with different keys: one claim, one pay call", async () => {
    const soon = Math.floor(Date.now() / 1000) + 12 * 3600;
    assert.equal((await failed("in_renew_4", soon + 21 * 86400)).status, 200);
    const pays = w.stripe.payCalls.length;
    let open!: () => void;
    together = { want: 2, seen: 0, open: () => open(), opened: new Promise<void>((r) => { open = r; }) };
    const [a, b] = await Promise.all([bill({ idempotencyKey: "race-1" }), bill({ idempotencyKey: "race-2" })]);
    together = null;
    assert.deepEqual([a.userErrors, b.userErrors], [[], []]);
    assert.equal(a.subscriptionBillingAttempt.id, b.subscriptionBillingAttempt.id);
    assert.equal(retrieves.filter((r) => r === "in_renew_4").length, 2, "both read Stripe before either claimed");
    assert.deepEqual(w.stripe.payCalls.slice(pays), [{ id: "in_renew_4", key: cycleKey(4) }]);
    assert.equal((await claims()).filter((c) => c.cycleIndex === 4).length, 1);
    w.stripe.invoiceObjects.set("in_renew_4", { ...w.stripe.invoiceObjects.get("in_renew_4"), status: "paid" });
    assert.equal((await paid("in_renew_4", soon + 21 * 86400)).status, 200);
    assert.equal((await contractRow()).cyclesBilled, 5);
  });

  test("5. Stripe declines the pay call: the attempt shows the decline at once and queues nothing; Stripe's invoice.payment_failed makes the failure attempt and one failure webhook", async () => {
    const soon = Math.floor(Date.now() / 1000) + 12 * 3600;
    assert.equal((await failed("in_renew_5", soon + 28 * 86400)).status, 200);
    const pays = w.stripe.payCalls.length;
    const outboxBefore = (await outboxRows()).map((r) => r.id);
    const attemptsBefore = (await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId))).length;
    const insufficient = { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." };
    w.stripe.payDecline = insufficient;
    const out = await bill({ idempotencyKey: "dec-1" });
    const claim = (await claims()).find((c) => c.cycleIndex === 5)!;
    const gid = attemptGid(claim.id);
    const declined = { id: gid, idempotencyKey: "dec-1", ready: true, errorCode: "INSUFFICIENT_FUNDS", errorMessage: "Your card has insufficient funds.", originTime: null, order: null, subscriptionContract: { id: contractGid } };
    assert.deepEqual(out, { subscriptionBillingAttempt: declined, userErrors: [] });
    assert.deepEqual(w.stripe.payCalls.slice(pays), [{ id: "in_renew_5", key: cycleKey(5) }]);
    assert.deepEqual((await outboxRows()).map((r) => r.id), outboxBefore, "the decline queues no webhook");
    assert.equal((await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId))).length, attemptsBefore);

    // Stripe's event for the declined pay: one failure attempt, one failure webhook under the claim, with Shopify's code.
    w.stripe.paymentErrors.set("pi_in_renew_5", insufficient);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", renewal("in_renew_5", soon + 28 * 86400)))).status, 200);
    const failures = (await outboxRows()).filter((r) => !outboxBefore.includes(r.id) && r.topic.startsWith("subscription_billing_attempts/"));
    assert.deepEqual(failures.map((r) => r.topic), ["subscription_billing_attempts/failure"]);
    const body = await render(failures[0]);
    assert.deepEqual([body.admin_graphql_api_id, body.idempotency_key, body.error_code, body.order_id], [gid, "dec-1", "insufficient_funds", null]);
    // The same key again: the declined attempt, and Stripe is not asked again.
    assert.deepEqual((await bill({ idempotencyKey: "dec-1" })).subscriptionBillingAttempt, declined);
    assert.equal(w.stripe.payCalls.length, pays + 1);
    // After a failed billing attempt, a new attempt with a new idempotency key retries.
    const retry = (await bill({ idempotencyKey: "dec-2" })).subscriptionBillingAttempt;
    assert.deepEqual([retry.idempotencyKey, retry.ready, retry.errorCode], ["dec-2", false, null]);
    assert.notEqual(retry.id, gid);
    assert.deepEqual(w.stripe.payCalls.slice(pays), [{ id: "in_renew_5", key: cycleKey(5) }, { id: "in_renew_5", key: `bill-cycle-${claim.id}-1` }]);
    assert.equal((await contractRow()).cyclesBilled, 5);
  });

  test("8. legacy pre-upgrade billing attempt request without requestDigest replays cleanly with its original HTTP Idempotency-Key", async () => {
    const httpKey = "legacy-upgrade-http-key-1";
    const legacyParams = {
      contractId,
      idempotencyKey: "legacy-attempt-key-1",
      originTime: null,
      cycleIndex: 0,
      cycleDate: null,
    };
    const [paidCycle0] = await w.t.db
      .select()
      .from(subscriptionBillingAttempts)
      .where(and(eq(subscriptionBillingAttempts.orgId, w.shop.orgId), eq(subscriptionBillingAttempts.status, "success")));
    assert.ok(paidCycle0);
    const [existingReq] = await w.t.db
      .select({ requester: govRequests.requester, requesterId: govRequests.requesterId })
      .from(govRequests)
      .where(eq(govRequests.orgId, w.shop.orgId))
      .limit(1);
    assert.ok(existingReq);
    await w.t.db.insert(govRequests).values({
      orgId: w.shop.orgId,
      id: randomUUID(),
      action: "cm.subscription.billing_attempt_create",
      params: legacyParams,
      paramsSha256: paramsDigest(legacyParams),
      movesMoney: true,
      level: 2,
      requester: existingReq.requester,
      requesterId: existingReq.requesterId,
      idempotencyKey: httpKey,
      status: "executed",
      executor: "commerce",
      approval: "policy",
      reason: "legacy pre-upgrade request",
      outcome: { ok: true, detail: { status: 200, body: { attemptId: paidCycle0.id } } },
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const postWithKey = (variables: Json) =>
      w.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-shopify-access-token": ADMIN_TOKEN,
          "idempotency-key": httpKey,
        },
        body: JSON.stringify({ query: CREATE, variables }),
      });

    // Exact legacy caller replay succeeds without idempotency_conflict
    const okRes = await postWithKey({
      id: contractGid,
      input: { idempotencyKey: "legacy-attempt-key-1", billingCycleSelector: { index: 0 } },
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { data?: { subscriptionBillingAttemptCreate: { subscriptionBillingAttempt: any; userErrors: any[] } } };
    assert.deepEqual(okBody.data?.subscriptionBillingAttemptCreate.userErrors, []);
    assert.equal(okBody.data?.subscriptionBillingAttemptCreate.subscriptionBillingAttempt?.ready, true);

    // Different cycleIndex with the same HTTP Idempotency-Key still conflicts
    const conflictRes = await postWithKey({
      id: contractGid,
      input: { idempotencyKey: "legacy-attempt-key-1", billingCycleSelector: { index: 1 } },
    });
    assert.equal(conflictRes.status, 200);
    const conflictBody = (await conflictRes.json()) as { data?: { subscriptionBillingAttemptCreate: { subscriptionBillingAttempt: any; userErrors: { code: string }[] } } };
    assert.equal(conflictBody.data?.subscriptionBillingAttemptCreate.subscriptionBillingAttempt, null);
    assert.equal(conflictBody.data?.subscriptionBillingAttemptCreate.userErrors.length, 1);
  });

  test("6c. a cancelled contract is terminated: refused, nothing changed", async () => {
    assert.equal((await w.admin(`/subscription-contracts/${contractId}/cancel`, { by: "staff" })).status, 200);
    const cancelled = await snapshot();
    assert.deepEqual(await bill({ idempotencyKey: "after-cancel" }), refusal(["subscriptionContractId"], "This subscription is cancelled", "CONTRACT_TERMINATED"));
    assert.equal(await snapshot(), cancelled);
  });
});
