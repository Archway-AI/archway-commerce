import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chargeObject, FakeStripe, seedShop, stripeEvent } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orders, providerEvents } from "../db/schema.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";

test("one replay batch processes Braintree and Adyen while Stripe reads overlap, renewing only distinct payments", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "p4_replay", { max: 10 });
  const { orgId } = await seedShop(admin.db);
  const paymentId = "pi_0";
  for (const provider of ["braintree", "adyen"] as const) {
    const merchantRef = "shop_" + provider;
    const account = await registerPaymentAccount(admin.db, orgId, { paymentProvider: provider, merchantRef, live: false });
    const merchant = await registerMerchantAccount(admin.db, orgId, { providerAccountId: account.id, externalRef: merchantRef });
    const route = { orgId, providerAccountId: account.id, merchantAccountId: merchant.id, providerPaymentId: paymentId };
    const number = provider === "braintree" ? 1 : 2;
    await admin.db.insert(orders).values({
      ...route, id: randomUUIDv7(), number, legacyId: BigInt(number), placedAt: new Date(), paymentProvider: provider,
      financialStatus: "paid", currency: "CAD", subtotalMinor: 1000n, totalMinor: 1000n, providerAmountTotalMinor: 1000n, capturedMinor: 1000n,
    });
    const eventId = "settled";
    const type = provider === "braintree" ? "transaction_settled" : "CAPTURE";
    const payload = provider === "braintree" ? {
      version: 1, kind: "payment", notificationKind: type, eventId, providerPaymentId: paymentId,
      route: { orgId, paymentProvider: provider, accountId: account.id, merchantAccountId: merchant.id, live: false },
      payment: { paymentId, chargeId: paymentId, amount: { minor: "1000", currency: "CAD" }, state: "paid" },
    } : {
      version: 1, eventCode: type, success: true, live: false, merchantAccountCode: merchantRef,
      originalReference: paymentId, pspReference: "capture", amount: { value: "1000", currency: "CAD" }, sessionId: "session",
    };
    await admin.db.insert(providerEvents).values({
      ...route, provider, type, eventId, envelopeVersion: 1, payload, providerChargeId: provider === "adyen" ? "capture" : paymentId,
    });
  }
  const stripe = new FakeStripe();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  stripe.listRefunds = async function* ({ charge }) {
    calls.push(charge!);
    await release.promise;
  };
  // Six independent payments and one later event for the first payment. Missing orders exercise fenced retries.
  await admin.db.insert(providerEvents).values([0, 1, 2, 3, 4, 5, 0].map((i, n) => {
    const providerPaymentId = "pi_" + i;
    const payload = stripeEvent("charge.refunded", chargeObject({ orgId, id: "ch_" + n, paymentIntent: providerPaymentId, amountRefunded: 100 }));
    return { orgId, provider: "stripe", eventId: payload.id, type: payload.type, payload, providerPaymentId, receivedAt: new Date(Date.now() + n) };
  }));
  const read = () => admin.db.select().from(providerEvents);
  const renewals = t.mock.method(app.pool, "query");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const running = drainProviderEvents(app.db, { stripe }, orgId, undefined, 25, undefined, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
  try {
    await t.waitFor(async () => {
      assert.equal(calls.length, 6);
      assert.equal((await read()).filter(e => e.processedAt).length, 2);
    }, { timeout: 5000 });
    assert.deepEqual(calls.toSorted(), ["ch_0", "ch_1", "ch_2", "ch_3", "ch_4", "ch_5"]);
    const leases = new Map((await read()).filter(e => e.leaseUntil).map(e => [e.eventId, e.leaseUntil!]));
    assert.equal(leases.size, 6);
    await delay(5);
    t.mock.timers.tick(30_000);
    await t.waitFor(async () => {
      const rows = await read();
      for (const [id, lease] of leases) assert.ok(rows.find(e => e.eventId === id)!.leaseUntil! > lease);
    }, { timeout: 5000 });
    const writes = renewals.mock.calls.filter(call => {
      const query = call.arguments[0] as unknown as string | { text: string };
      return /update base\.cm__provider_events set lease_until = clock_timestamp/i.test(typeof query === "string" ? query : query.text);
    });
    assert.equal(writes.length, 1);
  } finally {
    release.resolve();
    await running;
  }
  assert.deepEqual(await running, { processed: 2, failed: 7, duplicate: 0, skipped: 0, deadLettered: 0 });
  assert.equal(calls.at(-1), "ch_6");
  assert.ok((await read()).every(e => !e.leaseUntil && (e.processedAt || e.attemptCount === 1)));
});

test("versioned invoices without correlation keys replay serially in receipt order", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "p4_replay_keyless");
  const { orgId } = await seedShop(admin.db);
  const stripe = new FakeStripe();
  const calls: [string, number | undefined][] = [];
  stripe.listInvoicePayments = async function* ({ invoice }) {
    // Missing contract forces retry. The older receipt must finish recording it before the next read.
    const rows = await admin.db.select().from(providerEvents);
    calls.push([invoice!, rows.find(row => row.eventId === "evt_z")?.attemptCount]);
  };
  // Reverse insertion and event ID order so only received_at puts the older invoice first.
  for (const [id, eventId, time] of [["in_second", "evt_a", 2], ["in_first", "evt_z", 1]] as const) {
    const payload = stripeEvent("invoice.payment_failed", {
      id, object: "invoice", subscription: "sub_shared", subscription_details: { metadata: { org_id: orgId } },
    }, eventId);
    await admin.db.insert(providerEvents).values({
      orgId, provider: "stripe", eventId, type: payload.type, payload, envelopeVersion: 1, receivedAt: new Date(time),
    });
  }
  const result = await drainProviderEvents(app.db, { stripe }, orgId);
  assert.deepEqual(calls, [["in_first", 0], ["in_second", 1]]);
  assert.equal(result.failed, 2);
});

test("abort during legacy replay releases the rest of the claimed batch without counting attempts", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "p4_replay_stop");
  const { orgId } = await seedShop(admin.db);
  const controller = new AbortController();
  const stripe = new FakeStripe();
  stripe.listRefunds = async function* () { controller.abort(); };
  for (const paymentIntent of ["pi_a", "pi_b"]) {
    const payload = stripeEvent("charge.refunded", chargeObject({ orgId, paymentIntent, amountRefunded: 100 }));
    await admin.db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: payload.id, type: payload.type, payload });
  }
  const result = await drainProviderEvents(app.db, { stripe }, orgId, undefined, 2, controller.signal);
  assert.equal(result.failed, 1);
  const rows = await admin.db.select().from(providerEvents);
  assert.deepEqual(rows.map(e => e.attemptCount).sort(), [0, 1]);
  assert.ok(rows.every(e => !e.leaseUntil));
});
