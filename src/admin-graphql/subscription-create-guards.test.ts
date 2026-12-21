// A new contract's Stripe subscription never outlives a failed commit (gate finding A-P2-1 on PR #139), through the real Admin GraphQL route and
// signed Stripe events (FakeStripe). The contract: the Tee in Large at 9.00, two of them, weekly, 3.00 delivery, on Ada's saved card (pm_card_ada).
//   the commit's connection dies right after createSubscription answered   -> that subscription is cancelled; a retry makes the contract on a new one
//   createSubscription made one but its answer was lost                    -> Stripe's event for it cancels it; a retry makes the contract on a new one
//   the same for subscriptionContractAtomicCreate, retried at once           -> one contract, the failed call's subscription cancelled
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { stripeEvent } from "../checkout/test-support.ts";
import { customerPaymentMethods, customers, orders, sellingPlans, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const DAY = 86_400_000;

describe("Admin GraphQL: a new contract's subscription is cancelled when its commit fails", () => {
  let w: World;
  let restoreLog: () => void;
  let ada: string;
  let card: string;
  let planGid: string;
  const NEXT = new Date(Math.floor((Date.now() + 10 * DAY) / 1000) * 1000);
  /** What createSubscription does after FakeStripe made the subscription, once: the commit's connection dies, the answer is lost, or Stripe's events
   * for it start to arrive while the commit is still running. */
  let afterCreate: "kill" | "lose" | "events" | "die" | "fail-writes" | "lose-ack" | "double" | null = null;
  let inFlight: Promise<number[]> | null = null;
  /** "die": the commit's process stops for good after Stripe answered; resolving this lets the stuck call go on (late), as a process never does. */
  let releaseDead: (() => void) | null = null;
  /** "double": the second commit of the same draft, started while the first holds the draft. */
  let second: Promise<{ data?: any; errors?: any[] }> | null = null;
  let secondDraft = "";
  /** "lose-ack": the next COMMIT reaches Postgres and commits, but its answer never reaches the app (a dropped connection). */
  let loseNextCommitAck = false;

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const ERRORS = "userErrors { field message code }";
  const contractInput = { paymentMethodId: "", billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: "3.00",
    deliveryMethod: { shipping: { address: { firstName: "Ada", lastName: "Lovelace", address1: "12 King St W", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5H 1A1" }, shippingOption: { title: "Standard" } } } };
  const createInput = () => ({ customerId: ada, nextBillingDate: NEXT.toISOString(), currencyCode: "CAD", contract: { ...contractInput, paymentMethodId: card } });
  const line = () => ({ productVariantId: w.shop.B.gid, quantity: 2, currentPrice: "9.00", sellingPlanId: planGid });
  const newDraft = async () => {
    const made = (await gql(`mutation($input: SubscriptionContractCreateInput!) { subscriptionContractCreate(input: $input) { draft { id } ${ERRORS} } }`, { input: createInput() })).data.subscriptionContractCreate;
    assert.deepEqual(made.userErrors, []);
    const added = (await gql(`mutation($d: ID!, $input: SubscriptionLineInput!) { subscriptionDraftLineAdd(draftId: $d, input: $input) { ${ERRORS} } }`, { d: made.draft.id, input: line() })).data.subscriptionDraftLineAdd;
    assert.deepEqual(added.userErrors, []);
    return made.draft.id as string;
  };
  const commit = (draft: string) => gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`, { d: draft });
  const atomic = () => gql(`mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { id } ${ERRORS} } }`,
    { input: { ...createInput(), lines: [{ line: line() }] } });
  const contractsOn = async (subscriptionId: string) => w.t.db.select().from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, subscriptionId)));
  const orderCount = async () => (await w.t.db.select({ id: orders.id }).from(orders).where(eq(orders.orgId, w.shop.orgId))).length;
  const cancels = () => w.stripe.subscriptionCalls.filter((c) => c.kind === "cancel").map((c) => c.id);
  /** Stripe's own events for a subscription it made: customer.subscription.created, then its trial's invoice of nothing. */
  const stripeEventsFor = async (subscriptionId: string, metadata: Record<string, string>) => {
    const sub = { id: subscriptionId, object: "subscription", status: "trialing", customer: IDS.customer, current_period_end: NEXT.getTime() / 1000, metadata };
    const created = await deliver(w.app, w.shop.orgId, stripeEvent("customer.subscription.created", sub, `evt_created_${subscriptionId}`));
    const inv = { ...invoiceObject(w, null, { id: `in_trial_${subscriptionId}`, reason: "subscription_create", total: 0, subscription: subscriptionId }) };
    inv.parent.subscription_details.metadata = metadata as never;
    const paid = await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv, `evt_paid_${subscriptionId}`));
    return [created.status, paid.status];
  };
  /** Ends the one connection that is inside a transaction now (the commit's), as a crash or a network cut would. */
  const killOpenTransaction = async () => {
    const { rows } = await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`);
    assert.equal(rows.length, 1, "one transaction is open: the commit's");
    await w.t.db.execute(sql`select pg_terminate_backend(${(rows[0] as { pid: number }).pid})`);
  };

  /** Waits until a statement waits on a lock (the second commit, on the first one's hold of the draft). */
  const waitForLockWaiter = async () => {
    for (let i = 0; i < 500; i++) {
      const { rows } = await w.t.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if (rows.length) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail("the second commit never waited for the first");
  };
  /** The contract a draft's commit made, and Stripe's status of its subscription. */
  const contractOfDraft = async (draftId: string) => {
    const [draft] = await w.t.db.select().from(subscriptionDrafts).where(and(eq(subscriptionDrafts.orgId, w.shop.orgId), eq(subscriptionDrafts.id, draftId)));
    const [row] = draft?.contractId ? await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, draft.contractId)) : [];
    return row ? { status: row.status, subscription: row.stripeSubscriptionId, atStripe: w.stripe.subscriptionObjects.get(row.stripeSubscriptionId!)?.status } : null;
  };
  const query = pg.Client.prototype.query;

  before(async () => {
    restoreLog = setLogSink(() => {});
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text;
      const out = (query as (...a: unknown[]) => unknown).apply(this, args);
      if (!loseNextCommitAck || text?.trim().toLowerCase() !== "commit") return out;
      loseNextCommitAck = false;
      return (out as Promise<unknown>).then(() => { throw new Error("Connection terminated unexpectedly"); });
    } as typeof query;
    w = await world("subcreateguard", { flatShippingMinor: 0n });
    const create = w.stripe.createSubscription.bind(w.stripe);
    w.stripe.createSubscription = async (params, key) => {
      const out = await create(params, key);
      w.stripe.subscriptionObjects.set(out.id, { id: out.id, object: "subscription", status: "trialing", metadata: params.metadata });
      const fault = afterCreate;
      afterCreate = null;
      if (fault === "kill") await killOpenTransaction();
      if (fault === "lose") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      if (fault === "events") inFlight = stripeEventsFor(out.id, params.metadata as Record<string, string>);
      if (fault === "die") {
        await killOpenTransaction();
        await new Promise<void>((resolve) => { releaseDead = resolve; });
      }
      if (fault === "fail-writes") {
        // The database refuses the failure handling's writes to the draft from here on; then the commit's connection dies.
        await w.t.db.execute(sql`insert into public.test_fail_draft_writes values (true)`);
        await killOpenTransaction();
      }
      if (fault === "lose-ack") loseNextCommitAck = true;
      if (fault === "double") {
        // A second commit of the same draft, which waits for this one; this one's connection dies once the second waits, and its failure handling
        // runs after the second has finished.
        second = commit(secondDraft);
        await waitForLockWaiter();
        await killOpenTransaction();
        await second;
      }
      return out;
    };
    const cancel = w.stripe.cancelSubscription.bind(w.stripe);
    w.stripe.cancelSubscription = async (id, key) => {
      const out = await cancel(id, key);
      const sub = w.stripe.subscriptionObjects.get(id);
      if (sub) sub.status = "canceled";
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    planGid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: planGid }], "ada@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [row] = await w.t.db.select().from(customers).where(eq(customers.orgId, w.shop.orgId));
    ada = `gid://shopify/Customer/${row.legacyId}`;
    const pm = { id: "pm_card_ada", object: "payment_method", type: "card", created: 1_900_000_000, customer: IDS.customer, billing_details: { name: "Ada" }, card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2031 } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_method.attached", pm, "evt_pm_ada"))).status, 200);
    const [method] = await w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId));
    card = `gid://shopify/CustomerPaymentMethod/${method.id}`;
  });
  after(async () => {
    pg.Client.prototype.query = query;
    restoreLog();
    await w.t.drop();
  });

  test("subscriptionDraftCommit: the connection dies right after Stripe made the subscription; it is cancelled, its events make nothing, and a retry makes the contract on a new one", async () => {
    const draftGid = await newDraft();
    const draftId = draftGid.split("/").at(-1)!;
    const orders0 = await orderCount();
    afterCreate = "kill";
    const failed = await commit(draftGid);
    assert.equal(failed.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed));
    const orphan = w.stripe.createdSubscriptions.at(-1)!;
    assert.deepEqual(orphan.params.metadata, { org_id: w.shop.orgId, subscription_draft_id: draftId, archway_env: "test", archway_host: "archway.test" });
    assert.deepEqual(await contractsOn(orphan.id), []);
    assert.deepEqual(cancels(), [orphan.id], "the subscription the failed commit made is cancelled");
    // Stripe's events for it change nothing and are answered 200: no contract, no order.
    assert.deepEqual(await stripeEventsFor(orphan.id, orphan.params.metadata as Record<string, string>), [200, 200]);
    assert.deepEqual([await contractsOn(orphan.id), await orderCount()], [[], orders0]);

    const retried = await commit(draftGid);
    assert.deepEqual(retried.data.subscriptionDraftCommit.userErrors, []);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    assert.notEqual(made.id, orphan.id, "the retry asks Stripe for a new subscription, not the cancelled one");
    assert.equal(made.key, `sub-create-${draftId}-1`);
    assert.equal((await contractsOn(made.id)).length, 1);
    assert.deepEqual(cancels(), [orphan.id]);
  });

  test("subscriptionDraftCommit: Stripe made the subscription but its answer was lost; Stripe's event for it cancels it, and a retry makes the contract on a new one", async () => {
    const draftGid = await newDraft();
    const draftId = draftGid.split("/").at(-1)!;
    afterCreate = "lose";
    const failed = await commit(draftGid);
    assert.equal(failed.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed));
    const orphan = w.stripe.createdSubscriptions.at(-1)!;
    assert.equal((orphan.params.metadata as Record<string, string>).subscription_draft_id, draftId);
    const before = cancels().length;
    assert.deepEqual(await stripeEventsFor(orphan.id, orphan.params.metadata as Record<string, string>), [200, 200]);
    assert.deepEqual(cancels().slice(before), [orphan.id], "the event's subscription has no contract and its draft's commit failed: it is cancelled");
    assert.equal(w.stripe.subscriptionCalls.at(-1)!.key, `sub-orphan-${orphan.id}-cancel`);
    assert.deepEqual(await contractsOn(orphan.id), []);

    const retried = await commit(draftGid);
    assert.deepEqual(retried.data.subscriptionDraftCommit.userErrors, []);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    assert.notEqual(made.id, orphan.id);
    assert.equal((await contractsOn(made.id)).length, 1);
    // The made contract's own events go through as ever.
    assert.deepEqual(await stripeEventsFor(made.id, made.params.metadata as Record<string, string>), [200, 200]);
    assert.equal(cancels().length, before + 1);
  });

  test("Stripe's events for the subscription arrive while its commit is still running: they wait for it and go the usual way; nothing is cancelled", async () => {
    const draftGid = await newDraft();
    const before = cancels().length;
    afterCreate = "events";
    const done = await commit(draftGid);
    assert.deepEqual(done.data.subscriptionDraftCommit.userErrors, []);
    assert.deepEqual(await inFlight, [200, 200]);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    assert.equal((await contractsOn(made.id)).length, 1);
    assert.equal(cancels().length, before, "a subscription whose commit was still running is not taken for an orphan");
  });

  test("subscriptionContractAtomicCreate: the connection dies right after Stripe made the subscription; it is cancelled, and an immediate retry makes one contract", async () => {
    const drafts0 = (await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.orgId, w.shop.orgId))).length;
    afterCreate = "kill";
    const failed = await atomic();
    assert.equal(failed.data?.subscriptionContractAtomicCreate?.contract ?? null, null, JSON.stringify(failed));
    const orphan = w.stripe.createdSubscriptions.at(-1)!;
    assert.equal(cancels().at(-1), orphan.id);
    assert.equal((await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.orgId, w.shop.orgId))).length, drafts0, "a failed atomic create leaves no draft");
    const retried = await atomic();
    assert.deepEqual(retried.data.subscriptionContractAtomicCreate.userErrors, []);
    const made = w.stripe.createdSubscriptions.at(-1)!;
    assert.notEqual(made.id, orphan.id);
    assert.equal((await contractsOn(made.id)).length, 1);
    assert.deepEqual(await stripeEventsFor(orphan.id, orphan.params.metadata as Record<string, string>), [200, 200]);
    assert.deepEqual(await contractsOn(orphan.id), []);
  });

  // CORESUB5 items 3 and 5: the process dies after Stripe made the subscription, before any failure handling. Stripe's events for it cancel it as an
  // orphan; a retry of the draft must make a new subscription, never bind the contract to the cancelled one.
  test("subscriptionDraftCommit: the process dies after Stripe made the subscription; Stripe's event cancels it; a retry binds a new, live subscription", async () => {
    const draftGid = await newDraft();
    const draftId = draftGid.split("/").at(-1)!;
    afterCreate = "die";
    const dead = commit(draftGid);
    while (!releaseDead) await new Promise((r) => setTimeout(r, 10));
    const release = async () => { releaseDead?.(); releaseDead = null; await dead.catch(() => {}); };
    try {
      const orphan = w.stripe.createdSubscriptions.at(-1)!;
      assert.deepEqual(await stripeEventsFor(orphan.id, orphan.params.metadata as Record<string, string>), [200, 200]);
      assert.equal(w.stripe.subscriptionObjects.get(orphan.id)?.status, "canceled", "the backstop cancelled the orphan");

      const retried = await commit(draftGid);
      assert.deepEqual(retried.data.subscriptionDraftCommit.userErrors, []);
      const made = await contractOfDraft(draftId);
      assert.notEqual(made?.subscription, orphan.id, "the retry asked Stripe for a new subscription");
      assert.deepEqual([made?.status, made?.atStripe], ["active", "trialing"]);
      // The stuck call goes on late (a process that came back): it cancels nothing the contract holds.
      await release();
      assert.deepEqual(await contractOfDraft(draftId), made);
    } finally {
      await release();
    }
  });

  test("subscriptionDraftCommit: the database refuses the failure handling's write after Stripe made the subscription; a retry binds a new, live subscription", async () => {
    await w.t.db.execute(sql`create table if not exists public.test_fail_draft_writes (on_ boolean)`);
    await w.t.db.execute(sql`create or replace function public.test_fail_draft_writes() returns trigger language plpgsql as $$
      begin if exists (select 1 from public.test_fail_draft_writes) then raise exception 'the database refuses this write'; end if; return new; end $$`);
    await w.t.db.execute(sql`create or replace trigger test_fail_draft_writes before update on base.cm__subscription_drafts for each row execute function public.test_fail_draft_writes()`);
    try {
      const draftGid = await newDraft();
      const draftId = draftGid.split("/").at(-1)!;
      afterCreate = "fail-writes";
      const failed = await commit(draftGid);
      assert.equal(failed.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed));
      const orphan = w.stripe.createdSubscriptions.at(-1)!;
      await w.t.db.execute(sql`delete from public.test_fail_draft_writes`);
      // Whatever the failure handling did, Stripe's events settle the orphan.
      assert.deepEqual(await stripeEventsFor(orphan.id, orphan.params.metadata as Record<string, string>), [200, 200]);
      assert.equal(w.stripe.subscriptionObjects.get(orphan.id)?.status, "canceled");

      const retried = await commit(draftGid);
      assert.deepEqual(retried.data.subscriptionDraftCommit.userErrors, []);
      const made = await contractOfDraft(draftId);
      assert.notEqual(made?.subscription, orphan.id, "the retry asked Stripe for a new subscription");
      assert.deepEqual([made?.status, made?.atStripe], ["active", "trialing"]);
    } finally {
      await w.t.db.execute(sql`delete from public.test_fail_draft_writes`);
      await w.t.db.execute(sql`drop trigger if exists test_fail_draft_writes on base.cm__subscription_drafts`);
    }
  });

  // CORESUB5 items 10 and 11: the commit committed, but its answer was lost. The failure handling must not cancel the subscription the contract holds.
  test("subscriptionDraftCommit: the COMMIT's answer is lost; the contract it made keeps a live subscription", async () => {
    const draftGid = await newDraft();
    const draftId = draftGid.split("/").at(-1)!;
    afterCreate = "lose-ack";
    await commit(draftGid);
    const made = await contractOfDraft(draftId);
    assert.deepEqual([made?.status, made?.atStripe], ["active", "trialing"], "the contract's subscription is not cancelled");
  });

  // CORESUB5 item 11 (C1): two commits of one draft; the first one's connection dies right after Stripe made the subscription while the second waits.
  test("subscriptionDraftCommit twice at once: the first dies after Stripe answered; the second makes the contract, and its subscription stays live", async () => {
    const draftGid = await newDraft();
    const draftId = draftGid.split("/").at(-1)!;
    secondDraft = draftGid;
    afterCreate = "double";
    const first = await commit(draftGid);
    assert.equal(first.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(first));
    const done = await second!;
    assert.deepEqual(done.data.subscriptionDraftCommit.userErrors, []);
    const made = await contractOfDraft(draftId);
    assert.deepEqual([made?.status, made?.atStripe], ["active", "trialing"], "the contract's subscription is not cancelled");
    const live = w.stripe.createdSubscriptions.filter((c) => (c.params.metadata as Record<string, string>).subscription_draft_id === draftId)
      .map((c) => w.stripe.subscriptionObjects.get(c.id)?.status).filter((st) => st !== "canceled");
    assert.equal(new Set(live).size <= 1 && live.length, 1, "one live subscription for the draft");
  });

  test("subscriptionContractAtomicCreate caps a line's quantity, price and custom attributes, and the delivery price, with user errors, before Stripe", async () => {
    const calls = w.stripe.subscriptionCalls.length;
    const attempt = async (input: Json) => {
      const body = await gql(`mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { id } ${ERRORS} } }`,
      { input });
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      return body.data.subscriptionContractAtomicCreate;
    };
    const many = Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: "v" }));
    const base = createInput() as Json & { contract: Json };
    const delivery = await attempt({ ...base, contract: { ...base.contract, deliveryPrice: "999999999999999999.99" }, lines: [{ line: line() }] });
    assert.deepEqual(delivery, { contract: null, userErrors: [
      { field: ["input", "contract", "deliveryPrice"], message: "Delivery price must be at most 999999.99 CAD (Stripe takes amounts of up to eight digits)", code: "NOT_IN_RANGE" },
    ] });
    const out = await attempt({ ...base, lines: [
      { line: { ...line(), quantity: 2_147_483_647 } },
      { line: { ...line(), currentPrice: "99999999999999999.99" } },
      { line: { ...line(), customAttributes: many } },
      { line: { ...line(), customAttributes: [{ key: "x".repeat(201), value: "v" }, { key: "ok", value: "y".repeat(1001) }] } },
      { line: { ...line(), quantity: 100_000, currentPrice: "1000.00" } },
    ] });
    assert.equal(out.contract, null);
    assert.deepEqual(out.userErrors, [
      { field: ["input", "lines", "0", "line", "quantity"], message: "Quantity must be from 1 to 100000", code: "NOT_IN_RANGE" },
      { field: ["input", "lines", "1", "line", "currentPrice"], message: "Price must be at most 999999.99 CAD (Stripe takes amounts of up to eight digits)", code: "NOT_IN_RANGE" },
      { field: ["input", "lines", "2", "line", "customAttributes"], message: "A line takes at most 50 custom attributes", code: "INVALID" },
      { field: ["input", "lines", "3", "line", "customAttributes"], message: "A custom attribute's key takes at most 200 characters and its value at most 1000", code: "INVALID" },
      { field: ["input", "lines", "4", "line"], message: "A line's price times its quantity must be at most 999999.99 CAD (Stripe takes amounts of up to eight digits)", code: "NOT_IN_RANGE" },
    ]);
    assert.equal(w.stripe.subscriptionCalls.length, calls, "Stripe is asked nothing");
  });
});
