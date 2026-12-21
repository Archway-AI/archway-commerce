import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test, type TestContext } from "node:test";
import { eq, isNull, sql } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import type { StripePaymentMethodCard, StripePort } from "../checkout/stripe.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { customerPaymentMethods, orders, outbox, providerEvents, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { recoverCheckout, recoverReadSession, type Retrieved } from "../ops/recover.ts";
import { setLogSink } from "../ops/log.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { applyPaymentMethodEvent } from "./payment-methods.ts";
import { GROUP_BODY, IDS, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionObject, subscriptionSessionEvent, world } from "./test-support.ts";

async function signup(t: TestContext, owned = false) {
  const w = await world("subrecovery");
  const restoreLog = setLogSink(() => {});
  t.after(async () => {
    await settleBackgroundDeliveries();
    await settleBackgroundEmails();
    await settleWebhookDeliveries();
    restoreLog();
    await w.t.drop();
  });
  const { db } = w.t;
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const group = GROUP_BODY(w.product.id);
  if (owned) {
    const { orgId } = w.shop;
    const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const scopes = ["read_own_subscription_contracts", "read_customer_payment_methods"];
    const appId = await withTx(db, async tx => {
      const app = await createApp(tx, orgId, { title: "Subscriptions", kind: "custom", scopes }, "test");
      await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return app.id;
    });
    assert.equal((await w.admin("/selling-plan-groups", { ...group, appId })).status, 201);
  } else {
    assert.equal((await w.admin("/selling-plan-groups", group)).status, 201);
  }
  const [weekly] = await db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
  const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${weekly.legacyId}` }]));
  const completed = subscriptionSessionEvent(w, started);
  const pm: StripePaymentMethodCard = { id: "pm_signup", type: "card", customer: IDS.customer, card: { brand: "visa", last4: "4242", exp_month: 8, exp_year: 2031 }, billing_details: { name: null } };
  const sub = subscriptionObject(w, started.checkout.id, { default_payment_method: pm.id });
  w.stripe.subscriptionObjects.set(IDS.subscription, { ...w.stripe.subscriptionObjects.get(IDS.subscription), ...sub });
  const stripe: StripePort = w.stripe;
  stripe.retrievePaymentMethod = async id => id === pm.id ? pm : null;
  return { w, db, post, stripe, completed, pm, sub, checkoutId: started.checkout.id };
}

test("checkout arriving last saves the card and automatically reconciles the first invoice and subscription", async (t) => {
  const { w, db, post, stripe, completed, pm, sub, checkoutId } = await signup(t);
  // Trace the caller's transaction only. A concurrent mail delivery can have a transaction of its own.
  const inTransaction = new AsyncLocalStorage<boolean>();
  const transaction = db.transaction.bind(db);
  db.transaction = (run, options) => transaction(tx => inTransaction.run(true, () => run(tx)), options);
  const reads: string[] = [];
  const retrieveSubscription = stripe.retrieveSubscription.bind(stripe);
  stripe.retrieveSubscription = (id, options) => {
    reads.push(inTransaction.getStore() ? "in transaction" : id);
    return retrieveSubscription(id, options);
  };
  const retrievePaymentMethod = stripe.retrievePaymentMethod!;
  stripe.retrievePaymentMethod = (id, options) => {
    reads.push(inTransaction.getStore() ? "in transaction" : id);
    return retrievePaymentMethod(id, options);
  };
  const attached = stripeEvent("payment_method.attached", { ...pm, object: "payment_method", card: { ...pm.card, fingerprint: "discard_me" } });
  assert.equal((await post(attached)).status, 200);
  const [stub] = await db.select().from(providerEvents);
  assert.ok(stub.processedAt);
  assert.match(stub.lastError ?? "", /no subscription contract/);
  assert.deepEqual(stub.payload, { id: attached.id, type: attached.type, created: attached.created, livemode: false, body_not_stored: true });
  assert.deepEqual(await db.select().from(customerPaymentMethods), []);

  w.stripe.paidInvoice(IDS.firstInvoice, "pi_signup", 1400, "ch_signup");
  const created = stripeEvent("customer.subscription.created", sub);
  const paid = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: IDS.firstInvoice, reason: "subscription_create", total: 1400, intent: null }));
  for (const event of [created, paid]) assert.equal((await post(event)).status, 500);
  const waiting = () => db.select().from(providerEvents).where(isNull(providerEvents.processedAt));
  const failures = await waiting();
  assert.deepEqual(failures.map(r => r.eventId).sort(), [created.id, paid.id].sort());
  for (const failure of failures) assert.equal(failure.lastError, "settlement_failed");
  assert.deepEqual(await db.select().from(subscriptionContracts), []);

  assert.equal((await post(completed)).status, 200);
  await settleBackgroundDeliveries();
  assert.deepEqual((await waiting()).map(r => [r.type, r.lastError]), []);
  assert.ok(reads.includes(IDS.subscription) && reads.includes(pm.id));
  assert.ok(!reads.includes("in transaction"), "Stripe reads must happen before a transaction starts");
  const receipts = await db.select().from(providerEvents);
  assert.equal(receipts.length, 4);
  assert.ok(receipts.filter(r => r.type !== attached.type).every(r => r.lastError === null));
  assert.doesNotMatch(JSON.stringify(receipts), /discard_me|billing_details|archway_payment_method/);
  const contracts = await db.select().from(subscriptionContracts);
  assert.equal(contracts.length, 1);
  const [contract] = contracts;
  assert.deepEqual([contract.nextBillingAt?.getTime(), contract.stripePaymentMethodId, contract.lastPaymentStatus], [NEXT_PERIOD_END * 1000, pm.id, "succeeded"]);
  const placed = await db.select().from(orders);
  assert.deepEqual(placed.map(o => [o.subscriptionContractId, o.stripeInvoiceId, o.stripePaymentIntentId, o.stripeChargeId]), [[contract.id, IDS.firstInvoice, "pi_signup", "ch_signup"]]);
  const attempts = await db.select().from(subscriptionBillingAttempts);
  assert.deepEqual(attempts.map(a => [a.orderId, a.stripeInvoiceId, a.status]), [[placed[0].id, IDS.firstInvoice, "success"]]);
  const cards = await db.select().from(customerPaymentMethods);
  assert.deepEqual(cards.map(c => [c.customerId, c.stripeCustomerId, c.stripePaymentMethodId, c.brand, c.last4]), [[contract.customerId, IDS.customer, pm.id, "Visa", "4242"]]);
  assert.equal((await db.select().from(outbox).where(eq(outbox.topic, "customer_payment_methods/create"))).length, 1);
});

test("checkout saves the card without any other webhook and a later attachment emits no second create", async (t) => {
  const { db, post, completed, pm, sub, stripe } = await signup(t, true);
  stripe.retrievePaymentMethod = async () => ({ ...pm, billing_details: { name: "Discard this name" } });
  assert.equal((await post(completed)).status, 200);
  const [contract] = await db.select().from(subscriptionContracts);
  assert.equal(contract.stripePaymentMethodId, pm.id);
  assert.ok(contract.appId);
  const updates = await db.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"));
  assert.equal(updates.length, contract.version - 1, "the initial save needs no card refresh");
  const [saved] = await db.select().from(customerPaymentMethods);
  assert.equal(saved.stripePaymentMethodId, pm.id);
  assert.equal(saved.cardholderName, null);
  assert.equal((await post(stripeEvent("payment_method.attached", { ...pm, object: "payment_method" }))).status, 200);
  assert.deepEqual(await db.select().from(customerPaymentMethods), [saved]);
  // A delayed subscription snapshot must leave a later card update in place.
  const delayed = stripeEvent("customer.subscription.created", sub);
  const updated = { ...pm, object: "payment_method", card: { ...pm.card, exp_year: 2033 } };
  assert.equal((await post(stripeEvent("payment_method.updated", updated))).status, 200);
  assert.equal((await post(delayed)).status, 200);
  assert.deepEqual((await db.select().from(customerPaymentMethods)).map(c => c.expYear), [2033]);
  assert.equal((await db.select().from(outbox).where(eq(outbox.topic, "customer_payment_methods/create"))).length, 1);
});

test("a failed card read leaves the paid order intact and subscription creation backfills the card", async (t) => {
  const { db, post, stripe, completed, pm, sub } = await signup(t);
  const retrieve = stripe.retrievePaymentMethod;
  let failedId: string | undefined;
  stripe.retrievePaymentMethod = async id => { failedId = id; throw new Error("card lookup unavailable"); };
  assert.equal((await post(completed)).status, 200);
  assert.equal(failedId, pm.id);
  assert.deepEqual((await db.select().from(orders)).map(o => o.financialStatus), ["paid"]);
  assert.deepEqual(await db.select().from(customerPaymentMethods), []);
  stripe.retrievePaymentMethod = retrieve;
  assert.equal((await post(stripeEvent("customer.subscription.created", sub))).status, 200);
  assert.deepEqual((await db.select().from(customerPaymentMethods)).map(c => c.stripePaymentMethodId), [pm.id]);
});

for (const via of ["customer.subscription.created", "payment_method.attached", "recovery"] as const) {
  test(`a late card from ${via} refreshes the app's contract once without a lifecycle change`, async t => {
    const { w, db, post, stripe, completed, pm, sub, checkoutId } = await signup(t, true);
    const retrieve = stripe.retrievePaymentMethod;
    stripe.retrievePaymentMethod = async () => null;
    assert.equal((await post(completed)).status, 200);
    const [before] = await db.select().from(subscriptionContracts);
    assert.ok(before.appId);
    assert.equal(before.stripePaymentMethodId, pm.id);
    const updates = () => db.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"));
    const first = await updates();
    stripe.retrievePaymentMethod = retrieve;
    const repair = async () => {
      if (via === "recovery") {
        assert.equal((await recoverCheckout(db, { stripe }, w.shop.orgId, checkoutId)).outcome, "already_ordered");
      } else {
        const object = via === "payment_method.attached" ? { ...pm, object: "payment_method" } : sub;
        assert.equal((await post(stripeEvent(via, object))).status, 200);
      }
    };
    await repair();
    await repair();
    assert.equal((await db.select().from(customerPaymentMethods)).length, 1);
    const [after] = await db.select().from(subscriptionContracts);
    assert.equal(after.version, before.version);
    assert.deepEqual(after.updatedAt, before.updatedAt);
    assert.deepEqual(after.nextBillingAt, before.nextBillingAt);
    const added = (await updates()).filter(row => !first.some(old => old.id === row.id));
    assert.equal(added.length, 1);
    assert.partialDeepStrictEqual(added[0].payload, { id: Number(before.legacyId) });
    assert.doesNotMatch(JSON.stringify(added[0].payload), /pm_signup|4242|billing_details/);
  });
}

test("an attachment before the default is selected refreshes only once, when the card is readable", async t => {
  const { w, db, post, stripe, completed, pm, sub } = await signup(t, true);
  const held = w.stripe.subscriptionObjects.get(IDS.subscription)!;
  held.default_payment_method = null;
  assert.equal((await post(completed)).status, 200);
  const [before] = await db.select().from(subscriptionContracts);
  assert.equal(before.stripePaymentMethodId, null);
  const updates = async () => (await db.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"))).length;
  const count = await updates();
  assert.equal((await post(stripeEvent("payment_method.attached", { ...pm, object: "payment_method" }))).status, 200);
  assert.equal(await updates(), count);
  held.default_payment_method = pm.id;
  stripe.retrievePaymentMethod = async () => null;
  assert.equal((await post(stripeEvent("customer.subscription.updated", sub))).status, 200);
  assert.equal((await post(stripeEvent("customer.subscription.updated", sub))).status, 200);
  const [after] = await db.select().from(subscriptionContracts);
  assert.equal(after.stripePaymentMethodId, pm.id);
  assert.equal(after.version, before.version);
  assert.equal(await updates(), count + 1);
});

test("a lifecycle update publishing the first default waits for an in-flight attachment", async t => {
  const { w, db, post, stripe, completed, pm, sub } = await signup(t, true);
  const held = w.stripe.subscriptionObjects.get(IDS.subscription)!;
  held.default_payment_method = null;
  assert.equal((await post(completed)).status, 200);
  const [before] = await db.select().from(subscriptionContracts);
  assert.equal(before.stripePaymentMethodId, null);
  const updates = async () => (await db.select().from(outbox).where(eq(outbox.topic, "subscription_contracts/update"))).length;
  const count = await updates();
  const attachment = stripeEvent("payment_method.attached", { ...pm, object: "payment_method" });
  const changed = { ...sub, default_payment_method: pm.id, current_period_end: NEXT_PERIOD_END + 86400 };
  Object.assign(held, changed);
  stripe.retrievePaymentMethod = async () => null;

  // Park the attachment after it checked for contracts. A concurrent update must not become
  // visible while its card is uncommitted. Neither writer will send another notification.
  const { publishing, visibleWithoutCard } = await withTx(db, async tx => {
    const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    await applyPaymentMethodEvent(tx, { orgId: w.shop.orgId, eventId: attachment.id, now: new Date(attachment.created * 1000) }, attachment);
    assert.equal((await tx.select().from(customerPaymentMethods)).length, 1);
    const publishing = post(stripeEvent("customer.subscription.updated", changed));
    const deadline = Date.now() + 4000;
    while (!(await w.t.pool.query(
      "select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))", [pid],
    )).rowCount) {
      if ((await updates()) > count) return { publishing, visibleWithoutCard: (await db.select().from(customerPaymentMethods)).length === 0 };
      assert.ok(Date.now() < deadline, "the contract neither published nor waited for the attachment");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { publishing, visibleWithoutCard: false };
  }, { orgId: w.shop.orgId });
  assert.equal((await publishing).status, 200);
  const [after] = await db.select().from(subscriptionContracts);
  assert.equal(after.stripePaymentMethodId, pm.id);
  assert.equal(after.version, before.version + 1);
  assert.equal((await db.select().from(customerPaymentMethods)).length, 1);
  assert.equal(await updates(), count + 1);
  assert.equal(visibleWithoutCard, false, "the only contract update reached readers before the card committed");
});

test("a default card belonging to a different Stripe customer is never saved", async (t) => {
  const { db, post, stripe, completed, pm, sub } = await signup(t);
  stripe.retrievePaymentMethod = async () => ({ ...pm, customer: "cus_unrelated" });
  assert.equal((await post(completed)).status, 200);
  assert.equal((await post(stripeEvent("customer.subscription.created", sub))).status, 200);
  assert.deepEqual(await db.select().from(customerPaymentMethods), []);
  assert.deepEqual(await db.select().from(outbox).where(eq(outbox.topic, "customer_payment_methods/create")), []);
});

test("recovery saves the default card and reconciles an existing order exactly once under concurrent reads", async t => {
  const { w, db, stripe, completed, pm, checkoutId } = await signup(t);
  const { orgId } = w.shop;
  const session = { ...completed.data.object, status: "complete", livemode: false } as unknown as Retrieved;
  const result = await recoverReadSession(db, stripe, orgId, { id: checkoutId, sessionId: session.id }, session, undefined);
  assert.equal(result.outcome, "created");
  const cards = async () => (await db.select().from(customerPaymentMethods)).map(row => row.stripePaymentMethodId).sort();
  assert.deepEqual(await cards(), [pm.id]);
  const otherId = "pm_replaced";
  const sub = w.stripe.subscriptionObjects.get(IDS.subscription)!;
  sub.default_payment_method = otherId;
  stripe.retrievePaymentMethod = async id => id === otherId ? { ...pm, id } : null;
  const recovered = await Promise.all([1, 2].map(() => recoverCheckout(db, { stripe }, orgId, checkoutId)));
  assert.deepEqual(recovered.map(r => r.outcome), ["already_ordered", "already_ordered"]);
  assert.deepEqual(await cards(), [pm.id, otherId].sort());
  assert.equal((await db.select().from(subscriptionContracts))[0].stripePaymentMethodId, otherId);
  assert.equal((await db.select().from(outbox).where(eq(outbox.topic, "customer_payment_methods/create"))).length, 2);
  assert.doesNotMatch(JSON.stringify(await db.select().from(providerEvents)), /archway_payment_method|billing_details/);
});

test("expanded subscriptions need no second subscription GET and keep expanded card details out of receipts", async t => {
  const { db, post, stripe, completed, pm, sub } = await signup(t);
  let reads = 0;
  stripe.retrieveSubscription = async () => { reads++; throw new Error("unexpected subscription GET"); };
  const expanded = { ...sub, default_payment_method: { ...pm, card: { ...pm.card, fingerprint: "discard_me" } } };
  const session = stripeEvent("checkout.session.completed", { ...completed.data.object, subscription: expanded });
  assert.equal((await post(session)).status, 200);
  assert.equal(reads, 0);
  assert.deepEqual((await db.select().from(customerPaymentMethods)).map(c => c.stripePaymentMethodId), [pm.id]);
  assert.equal((await post(stripeEvent("customer.subscription.created", expanded))).status, 200);
  assert.doesNotMatch(JSON.stringify(await db.select().from(providerEvents)), /discard_me|billing_details|archway_payment_method/);
});

test("async payment returns 200 while its background replay is still reading Stripe", async t => {
  const { db, post, stripe, completed, pm, sub } = await signup(t);
  assert.equal((await post(stripeEvent("customer.subscription.created", sub))).status, 500);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  stripe.retrievePaymentMethod = async () => {
    if (++reads === 1) return pm;
    started.resolve();
    await release.promise;
    throw new Error("optional replay read unavailable");
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("checkout did not acknowledge independently of replay")), 5000);
    });
    const response = post(stripeEvent("checkout.session.async_payment_succeeded", completed.data.object));
    const [ack] = await Promise.race([Promise.all([response, started.promise]), timeout]);
    assert.equal(ack.status, 200);
    assert.equal((await db.select().from(providerEvents).where(isNull(providerEvents.processedAt))).length, 1);
  } finally {
    clearTimeout(timer);
    release.resolve();
    await settleBackgroundDeliveries();
  }
  assert.deepEqual(await db.select().from(providerEvents).where(isNull(providerEvents.processedAt)), []);
});
