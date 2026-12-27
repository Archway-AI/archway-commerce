import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { FakeStripe, fakeDeps, seedShop, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import {
  govPolicy, govRequests, sellingPlans, subscriptionContracts as contracts,
  subscriptionCycleBatches as batches, subscriptionCycleCharges as claims,
} from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { createApp as createServer } from "../server.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { fixture as mitFixture } from "../subscriptions/p2c-support.ts";
import { setLogSink } from "../ops/log.ts";
import {
  ADMIN_TOKEN, GROUP_BODY, IDS, cycleSeconds, deliver, invoiceObject, planCart, startCheckout,
  subscriptionEvent, subscriptionSessionEvent, world, type World, type Json,
} from "../subscriptions/test-support.ts";

const charge = `mutation ChargeBillingCycles(
  $startDate: DateTime!
  $endDate: DateTime!
  $contractStatus: [SubscriptionContractSubscriptionStatus!]
  $billingCycleStatus: [SubscriptionBillingCycleBillingCycleStatus!]
  $billingAttemptStatus: SubscriptionBillingCycleBillingAttemptStatus
) {
  result: subscriptionBillingCycleBulkCharge(
    billingAttemptExpectedDateRange: {startDate:$startDate endDate:$endDate}
    filters: {contractStatus:$contractStatus billingCycleStatus:$billingCycleStatus billingAttemptStatus:$billingAttemptStatus}
  ) { job { id done } userErrors { code field message } }
}`;
const poll = `query Poll($id:ID!) { job(id:$id) { id done } }`;

describe("Admin GraphQL bulk cycle charge", () => {
  let w: World;
  let restore: () => void;
  let original: typeof contracts.$inferSelect;
  const now = Date.now();
  const due = new Date(now - 60_000);
  const range = { startDate: new Date(now - 120_000).toISOString(), endDate: new Date(now).toISOString() };
  const submitted = () => w.t.db.select().from(govRequests).where(and(
    eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.subscription.billing_attempt_create"),
  ));
  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }
  async function submit(variables: Json = {}, key?: string, token = ADMIN_TOKEN) {
    const body = await call(charge, { ...range, ...variables }, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result as Json;
  }
  function contractInput(n: number, extra: Partial<typeof original> = {}) {
    const subscription = `sub_bulk_${n}`;
    return {
      ...original, id: crypto.randomUUID(), legacyId: original.legacyId + BigInt(n), checkoutId: null,
      stripeSubscriptionId: subscription, providerSubscriptionId: subscription, nextBillingAt: due, ...extra,
    };
  }
  async function addContract(n: number, extra: Partial<typeof original> = {}) {
    const [row] = await w.t.db.insert(contracts).values(contractInput(n, extra)).returning();
    return row;
  }
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlbulkcycles", { flatShippingMinor: 0n, adminBucketSize: 10000 });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "bea@example.com"));
    const checkoutId = started.checkout.id;
    const send = async (event: ReturnType<typeof stripeEvent>) => assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    await send(subscriptionSessionEvent(w, started, { email: "bea@example.com" }));
    await send(subscriptionEvent(w, "created", checkoutId));
    await send(stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: IDS.firstInvoice, reason: "subscription_create", total: 1800 })));
    [original] = await w.t.db.update(contracts).set({ nextBillingAt: due }).where(eq(contracts.orgId, w.shop.orgId)).returning();
  });
  after(async () => { restore(); await w.t.drop(); });

  test("invalid requests and agents never select or claim a cycle", async () => {
    for (const [input, code] of [
      [{ endDate: "not a time" }, "INVALID_DATE_RANGE"],
      [{ startDate: "2026-02-30T00:00:00Z" }, "INVALID_DATE_RANGE"],
      [{ endDate: range.startDate }, "START_DATE_BEFORE_END_DATE"],
      [{ endDate: new Date(now + 86400000).toISOString() }, "END_DATE_IN_THE_FUTURE"],
      [{ contractStatus: [] }, "BLANK"],
    ] as const) {
      const result = await submit(input);
      assert.equal(result.job, null);
      assert.equal(result.userErrors[0].code, code);
    }
    for (const policy of ["actor: CUSTOMER", "inventoryPolicy: ALLOW_OVERSELLING", "paymentProcessingPolicy: SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER"]) {
      const body = await call(charge.replace("filters:", policy + " filters:"), range);
      assert.equal(body.data.result.job, null);
      assert.deepEqual(body.data.result.userErrors[0].field, [policy.split(":")[0]]);
    }
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(w.t.db, { orgId, kind: "agent", display: "Agent", onBehalfOf: owner.id });
    assert.equal((await submit({}, undefined, agent.key)).userErrors[0].code, "GOVERNANCE_DENIED");
    assert.deepEqual(await w.t.db.select().from(batches), []);
    assert.deepEqual(await submitted(), []);
  });

  test("a denied selection writes neither a batch nor any charge", async () => {
    const orgId = w.shop.orgId;
    await w.t.db.insert(govPolicy).values({ orgId, rules: { "cm.subscription.billing_cycle_batch": { level: 0 } } });
    try {
      const result = await submit({}, "blocked");
      assert.equal(result.job, null);
      assert.equal(result.userErrors[0].code, "GOVERNANCE_DENIED");
      assert.deepEqual(await w.t.db.select().from(batches), []);
      assert.deepEqual(await submitted(), []);
    } finally {
      await w.t.db.update(govPolicy).set({ rules: {} }).where(eq(govPolicy.orgId, orgId));
    }
  });

  test("one batch snapshots only matching contracts and polling is requester and tenant scoped", async () => {
    const second = await addContract(1);
    await addContract(2, { skippedDates: [due] });
    await addContract(3, { nextBillingAt: new Date(now + 3600_000) });
    for (const filter of [{ contractStatus: ["PAUSED"] }, { billingCycleStatus: ["BILLED"] }, { billingAttemptStatus: "HAS_ATTEMPT" }]) {
      assert.equal((await submit(filter)).job.done, true);
    }
    assert.deepEqual(await submitted(), []);
    const input = { contractStatus: ["ACTIVE"], billingCycleStatus: ["UNBILLED"], billingAttemptStatus: "NO_ATTEMPT" };
    const first = await submit(input, "due");
    assert.deepEqual(first.userErrors, []);
    assert.equal(first.job.done, true);
    const claimed = await w.t.db.select().from(claims);
    assert.deepEqual(claimed.map(c => c.contractId).sort(), [original.id, second.id].sort());
    assert.equal((await submitted()).length, 2);
    assert.deepEqual(w.stripe.payCalls, []);
    await addContract(4);
    assert.deepEqual(await submit(input, "due"), first);
    assert.equal((await submitted()).length, 2);
    assert.equal((await submit({}, "due")).job, null);
    const variables = { id: first.job.id };
    assert.deepEqual((await call(poll, variables)).data.job, first.job);
    const other = await seedShop(w.t.db);
    const foreign = testKey("billing-foreign");
    await seedKey(w.t.db, other.orgId, foreign);
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    for (const token of [staff.key, foreign]) assert.equal((await call(poll, variables, token)).data.job, null);
  });

  async function failRenewal(row: typeof original, invoice: string) {
    const event = stripeEvent("invoice.payment_failed", invoiceObject(w, null, {
      id: invoice, subscription: row.stripeSubscriptionId!, reason: "subscription_cycle", total: 1800, periodEnd: cycleSeconds(7),
    }));
    w.stripe.paymentErrors.set(`pi_${invoice}`, { code: "card_declined", decline_code: "generic_decline", message: "Declined" });
    w.stripe.invoiceObjects.set(invoice, { id: invoice, object: "invoice", status: "open", billing_reason: "subscription_cycle",
      currency: "cad", parent: { subscription_details: { subscription: row.stripeSubscriptionId! } } });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    await w.t.db.update(contracts).set({ nextBillingAt: due }).where(eq(contracts.id, row.id));
  }

  test("a lost invoice response stays on one claim across replay and a second submission", async () => {
    const row = await addContract(5);
    const invoice = "in_bulk_timeout";
    await failRenewal(row, invoice);
    const pay = w.stripe.payInvoice.bind(w.stripe);
    w.stripe.payInvoice = async (id, key) => { await pay(id, key); throw new Error("Response lost"); };
    try {
      const input = { billingAttemptStatus: "HAS_ATTEMPT" };
      const first = await submit(input, "timeout");
      assert.deepEqual(first.userErrors, []);
      assert.equal(first.job.done, true);
      const [claim] = await w.t.db.select().from(claims).where(eq(claims.contractId, row.id));
      assert.ok(claim.payUnansweredAt);
      assert.deepEqual(await submit(input, "timeout"), first);
      assert.deepEqual((await submit(input, "second")).userErrors, []);
      assert.deepEqual(w.stripe.payCalls, [{ id: invoice, key: `bill-cycle-${row.id}-1` }]);
    } finally {
      w.stripe.payInvoice = pay;
    }
  });

  test("a date change during invoice lookup fails that contract and replay cannot charge its replacement", async () => {
    const stale = await addContract(8);
    const invoice = "in_bulk_stale";
    await failRenewal(stale, invoice);
    const retrieve = w.stripe.retrieveInvoice.bind(w.stripe);
    w.stripe.retrieveInvoice = async id => {
      const result = await retrieve(id);
      await w.t.db.update(contracts).set({ nextBillingAt: new Date(now + 3600_000) }).where(eq(contracts.id, stale.id));
      return result;
    };
    try {
      const before = new Set((await submitted()).map(r => r.id));
      const partial = await submit({}, "partial");
      assert.equal(partial.job.done, true);
      assert.equal(partial.userErrors.length, 1);
      assert.match(partial.userErrors[0].message, /cycle changed/);
      assert.equal((await submit({}, "partial")).job.id, partial.job.id);
      const newRequests = (await submitted()).filter(r => !before.has(r.id));
      assert.deepEqual(newRequests.map(r => r.status).sort(), ["executed", "failed"]);
      assert.deepEqual(await w.t.db.select().from(claims).where(eq(claims.contractId, stale.id)), []);
      assert.equal(w.stripe.payCalls.some(call => call.id === invoice), false);
    } finally {
      w.stripe.retrieveInvoice = retrieve;
    }
  });

  test("concurrent submissions without a header share a snapshot and one governed request", async () => {
    const row = await addContract(9);
    const input = { billingAttemptStatus: "ANY" };
    const [a, b] = await Promise.all([submit(input), submit(input)]);
    assert.equal(a.job.id, b.job.id);
    assert.equal((await call(poll, { id: a.job.id })).data.job.done, true);
    assert.equal((await submitted()).filter(r => (r.params as Json).contractId === row.id).length, 1);
    assert.equal((await w.t.db.select().from(claims).where(eq(claims.contractId, row.id))).length, 1);
  });

  test("scoped apps can submit only their own contracts and pending requests stay pending on replay", async () => {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const { token } = await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false });
      return { id: app.id, token: token!.token };
    });
    const writer = await install("Writer", ["read_own_subscription_contracts", "write_own_subscription_contracts"]);
    const reader = await install("Reader", ["read_own_subscription_contracts"]);
    const mine = await addContract(6, { appId: writer.id });
    await addContract(7, { appId: reader.id });
    const before = (await submitted()).length;
    assert.equal((await call(charge, range, reader.token)).errors[0].extensions.code, "ACCESS_DENIED");
    await w.t.db.update(govPolicy).set({ rules: { "cm.subscription.billing_attempt_create": { level: 1, twoPeople: true } } }).where(eq(govPolicy.orgId, orgId));
    const first = await submit({}, undefined, writer.token);
    assert.equal(first.job.done, false);
    assert.equal(first.userErrors[0].code, "PENDING_APPROVAL");
    assert.deepEqual(await submit({}, undefined, writer.token), first);
    const requests = await submitted();
    assert.equal(requests.length, before + 1);
    const pending = requests.find(r => r.status === "pending")!;
    assert.equal((pending.params as Json).contractId, mine.id);
    assert.deepEqual((await call(poll, { id: first.job.id }, writer.token)).data.job, first.job);
    assert.equal((await call(poll, { id: first.job.id }, reader.token)).data.job, null);
    assert.deepEqual(await w.t.db.select().from(claims).where(eq(claims.contractId, mine.id)), []);
    await w.t.db.update(govRequests).set({ expiresAt: new Date(now - 1000) }).where(eq(govRequests.id, pending.id));
    assert.equal((await call(poll, { id: first.job.id }, writer.token)).data.job.done, true);

    // Transfer a second contract after selection, while the first request is being saved.
    const moved = await addContract(10, { appId: writer.id, nextBillingAt: new Date(due.getTime() + 1000) });
    await w.t.pool.query(`
      create function transfer_second() returns trigger language plpgsql as $$
      begin
        if new.params->>'contractId' = '${mine.id}' then
          update base.cm__subscription_contracts set app_id='${reader.id}' where id='${moved.id}' and org_id='${orgId}';
        end if;
        return new;
      end $$;
      create trigger transfer_contract after insert on base.cm__gov_requests for each row execute function transfer_second();
    `);
    const mixed = await submit({}, "mixed-app", writer.token);
    assert.equal(mixed.job.done, false);
    assert.deepEqual(mixed.userErrors.map((e: Json) => e.code), ["PENDING_APPROVAL", "INVALID"]);
    const second = (await submitted()).find(r => r.status === "pending")!;
    await w.t.db.update(contracts).set({ appId: writer.id }).where(eq(contracts.id, moved.id));
    await w.t.db.update(govRequests).set({ expiresAt: new Date(now - 1000) }).where(eq(govRequests.id, second.id));
    assert.equal((await call(poll, { id: mixed.job.id }, writer.token)).data.job.done, true);
    assert.equal((await submit({}, "mixed-app", writer.token)).job.done, true);
    assert.equal((await submitted()).length, before + 2);
    assert.deepEqual(await w.t.db.select().from(claims).where(eq(claims.contractId, moved.id)), []);

    await submit({}, "before-scope-change", writer.token);
    const queued = (await submitted()).find(r => r.status === "pending")!;
    await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_own_subscription_contracts'] where org_id=$1 and app_id=$2", [orgId, writer.id]);
    const decision = await (await w.admin(`/approvals/${queued.id}/approve`)).json() as Json;
    assert.equal(decision.approval?.status, "failed", JSON.stringify(decision));
    assert.deepEqual(await w.t.db.select().from(claims).where(eq(claims.contractId, mine.id)), []);
  });

  test("an oversized selection fails as a whole before creating any requests", async () => {
    const before = (await submitted()).length;
    await w.t.db.insert(contracts).values(Array.from({ length: 101 }, (_, i) => contractInput(i + 100)));
    const result = await submit({}, "too-many");
    assert.equal(result.job, null);
    assert.equal(result.userErrors[0].code, "INVALID_DATE_RANGE");
    assert.equal((await submitted()).length, before);
  });
});

test("an MIT batch reaches the synthetic gateway once and never retries an unknown payment", async t => {
  t.after(setLogSink(() => {}));
  const { admin, db, orgId, now, gateway, route, requests } = await mitFixture(t);
  const token = testKey("bulk-mit");
  await seedKey(admin, orgId, token);
  const send = gateway.chargeMit;
  gateway.chargeMit = async (input, options) => {
    await send(input, options);
    throw new Error("Gateway response lost");
  };
  const app = await createServer(db, fakeDeps(new FakeStripe(), { registry: () => new Map([[route.merchantAccountId, gateway]]) }),
    { admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() + 60_000 });
  const variables = { startDate: new Date(now.getTime() - 60_000).toISOString(), endDate: now.toISOString() };
  const submit = async (key: string) => {
    const response = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query: charge, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.deepEqual(body.data.result.userErrors, []);
    return body.data.result.job;
  };
  const first = await submit("first");
  assert.equal(first.done, true);
  assert.deepEqual(await submit("first"), first);
  await submit("again");
  assert.equal(requests.length, 1);
  const [claim] = await admin.select().from(claims).where(eq(claims.orgId, orgId));
  assert.equal(claim.claimState, "unknown");
});
