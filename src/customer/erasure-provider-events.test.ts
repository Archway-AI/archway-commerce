// Stored Stripe events about an erased person lose their personal parts, matched by what names them: their subscriptions, their Stripe customer,
// their orders' charges. Ids and amounts stay. An event still waiting to be processed keeps its body: the replay needs it to book the money.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { stripeEvent } from "../checkout/test-support.ts";
import { customers, subscriptionContracts } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import { paymentMethodStranger } from "../subscriptions/payment-methods.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { keepFailedEvent } from "../webhooks/stripe.ts";
import { erase } from "./erasure-test-support.ts";

test("erasure strips subscription, invoice and dispute events that carry no address, and every matched event's error", async () => {
  const w = await orderWorld("erasureevents");
  try {
    const email = "events@zqr-events.test";
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    await w.t.pool.query("update base.cm__orders set stripe_charge_id = 'ch_words' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    const [{ customer_id: customerId }] = (await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1", [w.shop.orgId])).rows;
    await w.db.insert(subscriptionContracts).values({
      ...await registerBillingRoute(w.db, w.shop.orgId),
      orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 9001n, customerId, status: "active", currency: "CAD", stripeSubscriptionId: "sub_words", stripeCustomerId: "cus_words",
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [],
    });
    const store = async (id: string, type: string, object: Record<string, unknown>, o: { processed?: boolean; lastError?: string } = {}) => {
      await w.t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, processed_at, last_error) values ($1, 'stripe', $2, $3, $4, $5, $6)",
        [w.shop.orgId, id, type, JSON.stringify({ id, type, data: { object } }), o.processed === false ? null : new Date(), o.lastError ?? null]);
    };
    const words = { customer_name: "PIIWORDS Name", customer_phone: "+15550199999" };
    await store("evt_invoice", "invoice.payment_failed", { id: "in_1", customer: "cus_words", amount_due: 1500, ...words });
    await store("evt_invoice_nested", "invoice.paid", { id: "in_2", parent: { subscription_details: { subscription: "sub_words" } }, amount_paid: 1500, ...words });
    await store("evt_subscription", "customer.subscription.updated", { id: "sub_words", customer: "cus_words", status: "active", metadata: { note: "PIIWORDS" } });
    await store("evt_dispute", "charge.dispute.created", { id: "dp_1", charge: "ch_words", amount: 1500, evidence: { customer_name: "PIIWORDS Name" } });
    await store("evt_matched", "checkout.session.completed", { id: "cs_1", payment_intent: order.stripePaymentIntentId, ...words }, { lastError: `PIIWORDS ${email}` });
    await store("evt_waiting", "invoice.paid", { id: "in_3", subscription: "sub_words", customer: "cus_words", ...words }, { processed: false, lastError: "PIIWORDS not found" });
    await store("evt_other", "invoice.paid", { id: "in_4", customer: "cus_other", subscription: "sub_other", ...words }, { lastError: "PIIWORDS of someone else" });
    const read = async () => Object.fromEntries((await w.t.pool.query("select event_id, payload, last_error from base.cm__provider_events where org_id = $1", [w.shop.orgId])).rows
      .map((r) => [r.event_id, { payload: r.payload, lastError: r.last_error }]));
    const before = await read();

    await erase(w, String(customerId));

    const after = await read();
    for (const id of ["evt_invoice", "evt_invoice_nested", "evt_subscription", "evt_dispute", "evt_matched"]) assert.doesNotMatch(JSON.stringify(after[id]), /PIIWORDS|5550199999/, id);
    assert.equal(after.evt_invoice.payload.data.object.customer, "cus_words");
    assert.equal(after.evt_invoice.payload.data.object.amount_due, 1500);
    assert.equal(after.evt_invoice_nested.payload.data.object.amount_paid, 1500);
    assert.equal(after.evt_dispute.payload.data.object.charge, "ch_words");
    assert.equal(after.evt_dispute.payload.data.object.amount, 1500);
    assert.equal(after.evt_matched.lastError, "[redacted]");
    assert.deepEqual(after.evt_waiting.payload, before.evt_waiting.payload, "a replay still needs the body");
    assert.equal(after.evt_waiting.lastError, "[redacted]");
    assert.deepEqual(after.evt_other, before.evt_other);
  } finally { await w.done(); }
});

// An event matched by the person's address, their orders' Stripe ids or their saved card, and not yet processed, keeps its body, or the
// replay of a waiting invoice.paid books no renewal and a waiting dispute loses its reason. Its error goes. A repeat erasure after it is processed clears it.
test("erasure keeps the body of every event still waiting to be processed, and a repeat erasure clears it once processed", async () => {
  const w = await orderWorld("erasurewaiting");
  try {
    const email = "waiting@zqr-events.test";
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    // The checkout's follow-up replay drain (webhooks/stripe.ts) must finish first, or it replays the events below before they are erased.
    await settleBackgroundDeliveries();
    await w.t.pool.query("update base.cm__orders set stripe_charge_id = 'ch_wait' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    const [{ customer_id: customerId }] = (await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1", [w.shop.orgId])).rows;
    await w.t.pool.query(`insert into base.cm__customer_payment_methods (org_id, id, customer_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, created_at, updated_at)
      values ($1, $2, $3, 'pm_wait', 'cus_wait', 'visa', '4242', 12, 2040, now(), now())`, [w.shop.orgId, randomUUIDv7(), customerId]);
    const store = async (id: string, type: string, object: Record<string, unknown>) => {
      await w.t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, processed_at, last_error) values ($1, 'stripe', $2, $3, $4, null, 'PIIWORDS failed')",
        [w.shop.orgId, id, type, JSON.stringify({ id, type, data: { object } })]);
    };
    const words = { customer_name: "PIIWORDS Name" };
    await store("evt_by_email", "invoice.paid", { id: "in_w", customer_email: email, amount_paid: 1500, ...words });
    await store("evt_by_charge", "charge.dispute.created", { id: "ch_wait", reason: "fraudulent", amount: 1500, ...words });
    await store("evt_by_intent", "charge.refunded", { id: "ch_x", payment_intent: order.stripePaymentIntentId, amount: 1500, ...words });
    await store("evt_by_card", "payment_method.attached", { id: "pm_wait", customer: "cus_wait", billing_details: { name: "PIIWORDS Name" } });
    const ids = ["evt_by_email", "evt_by_charge", "evt_by_intent", "evt_by_card"];
    const read = async () => Object.fromEntries((await w.t.pool.query("select event_id, payload, last_error from base.cm__provider_events where org_id = $1", [w.shop.orgId])).rows
      .map((r) => [r.event_id, { payload: r.payload, lastError: r.last_error }]));
    const before = await read();

    await erase(w, String(customerId));

    const waited = await read();
    for (const id of ids.filter((i) => i !== "evt_by_card")) {
      assert.deepEqual(waited[id].payload, before[id].payload, `${id}: a replay still needs the body`);
      assert.equal(waited[id].lastError, "[redacted]", id);
    }
    // A waiting card event is the exception: its replay needs only Stripe's ids, and its body holds the card's billing details.
    assert.doesNotMatch(JSON.stringify(waited.evt_by_card), /PIIWORDS/);
    assert.equal(waited.evt_by_card.lastError, "[redacted]");

    await w.t.pool.query("update base.cm__provider_events set processed_at = now() where org_id = $1", [w.shop.orgId]);
    await erase(w, String(customerId));

    const processed = await read();
    for (const id of ids) assert.doesNotMatch(JSON.stringify(processed[id]), /PIIWORDS/, id);
  } finally { await w.done(); }
});

// Stripe names a card's customer as an id or as the expanded customer, and a detached card names it among the previous attributes.
// Every shape the shop accepts as its own (paymentMethodStranger) is stubbed by erasure while it waits, even when two erasures run at once.
test("erasure stubs a waiting card event whatever shape names its Stripe customer, under concurrent erasures", async () => {
  const w = await orderWorld("erasurecardshapes");
  try {
    const customerId = randomUUIDv7();
    const email = "holder@zqr-events.test";
    await w.db.insert(customers).values({ orgId: w.shop.orgId, id: customerId, legacyId: 745n, email });
    await w.db.insert(subscriptionContracts).values({
      ...await registerBillingRoute(w.db, w.shop.orgId),
      orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 9021n, customerId, status: "active", currency: "CAD", stripeSubscriptionId: "sub_shape", stripeCustomerId: "cus_shape",
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [],
    });
    const expanded = { id: "cus_shape", object: "customer", email, name: "PIIWORDS Holder" };
    const card = { brand: "visa", last4: "0000", exp_month: 1, exp_year: 2040 };
    const billing = { name: "PIIWORDS Holder", email, address: { line1: "1 PIIWORDS Street", city: "Toronto", country: "CA" } };
    const shapes = {
      string: { type: "payment_method.attached", object: { customer: "cus_shape" } },
      expanded: { type: "payment_method.updated", object: { customer: expanded } },
      detached_string: { type: "payment_method.detached", object: { customer: null }, previous: { customer: "cus_shape" } },
      detached_expanded: { type: "payment_method.detached", object: { customer: null }, previous: { customer: expanded } },
    };
    for (const [shape, s] of Object.entries(shapes)) {
      const event = stripeEvent(s.type, { id: `pm_${shape}`, object: "payment_method", type: "card", card, billing_details: billing, ...s.object }, `evt_${shape}`);
      if ("previous" in s) (event.data as { previous_attributes?: unknown }).previous_attributes = s.previous;
      assert.equal(await paymentMethodStranger(w.db, w.shop.orgId, event), null, `${shape}: the shop takes it as its own`);
      await keepFailedEvent(w.db, w.shop.orgId, event, `PIIWORDS ${email} failed`);
    }
    const before = (await w.t.pool.query("select count(*)::int n from base.cm__provider_events where org_id = $1 and processed_at is null", [w.shop.orgId])).rows[0].n;
    assert.equal(before, 4, "every event waits to be processed");

    await Promise.all([erase(w, customerId), erase(w, customerId)]);

    const rows = (await w.t.pool.query("select event_id, type, payload, last_error from base.cm__provider_events where org_id = $1 order by event_id", [w.shop.orgId])).rows;
    assert.equal(rows.length, 4);
    for (const row of rows) {
      const shape = row.event_id.slice("evt_".length);
      assert.deepEqual(row.payload, {
        id: row.event_id, type: row.type, livemode: false, created: row.payload.created, redacted: true, data: { object: { id: `pm_${shape}`, object: "payment_method" } },
      }, `${shape}: only Stripe's ids are left`);
      assert.equal(typeof row.payload.created, "number");
      assert.equal(row.last_error, "[redacted]", shape);
    }
  } finally { await w.done(); }
});

// A waiting card event is stubbed when erasure finds it by the person's address, even when it is another customer's
// card, and a detached card is found by its previous Stripe customer even when Stripe names a different current one, as the shop's check does.
test("erasure stubs a waiting card event found by the person's address, and a detached one whose previous customer is theirs", async () => {
  const w = await orderWorld("erasurecardmatch");
  try {
    const erased = randomUUIDv7(), other = randomUUIDv7();
    const email = "case@zqr-events.test";
    await w.db.insert(customers).values([{ orgId: w.shop.orgId, id: erased, legacyId: 801n, email }, { orgId: w.shop.orgId, id: other, legacyId: 802n, email: "subscriber@zqr-events.test" }]);
    const route = await registerBillingRoute(w.db, w.shop.orgId);
    const contract = (customerId: string, legacyId: bigint, stripeCustomerId: string) => ({
      ...route, orgId: w.shop.orgId, id: randomUUIDv7(), legacyId, customerId, status: "active" as const, currency: "CAD", stripeSubscriptionId: `sub_${stripeCustomerId}`, stripeCustomerId,
      billingInterval: "MONTH" as const, billingIntervalCount: 1, deliveryInterval: "MONTH" as const, deliveryIntervalCount: 1, lines: [],
    });
    await w.db.insert(subscriptionContracts).values([contract(erased, 9101n, "cus_case"), contract(other, 9102n, "cus_second")]);
    const card = { brand: "visa", last4: "0000", exp_month: 1, exp_year: 2040 };
    const events = [
      // Another customer's card, paid for in the erased person's name and address.
      { id: "evt_by_address", type: "payment_method.attached", object: { id: "pm_second", customer: "cus_second", billing_details: { name: "PIIWORDS Case", email } } },
      // Detached: Stripe names another current customer, and the erased person's as the previous one. No address of theirs in it.
      { id: "evt_detached_previous", type: "payment_method.detached", object: { id: "pm_moved", customer: "cus_other", billing_details: { name: "PIIWORDS Case", phone: "+15550100000" } },
        previous: { customer: { id: "cus_case" } } },
    ];
    for (const e of events) {
      const event = stripeEvent(e.type, { object: "payment_method", type: "card", card, ...e.object }, e.id);
      if (e.previous) (event.data as { previous_attributes?: unknown }).previous_attributes = e.previous;
      assert.equal(await paymentMethodStranger(w.db, w.shop.orgId, event), null, `${e.id}: the shop takes it as its own`);
      await keepFailedEvent(w.db, w.shop.orgId, event, "PIIWORDS failed");
    }

    await erase(w, erased);
    await erase(w, erased);

    const rows = (await w.t.pool.query("select event_id, type, payload, last_error from base.cm__provider_events where org_id = $1 order by event_id", [w.shop.orgId])).rows;
    assert.deepEqual(rows.map((r) => r.event_id), ["evt_by_address", "evt_detached_previous"]);
    for (const row of rows) {
      const pm = events.find((e) => e.id === row.event_id)!.object.id;
      assert.deepEqual(row.payload, {
        id: row.event_id, type: row.type, livemode: false, created: row.payload.created, redacted: true, data: { object: { id: pm, object: "payment_method" } },
      }, `${row.event_id}: only Stripe's ids are left`);
      assert.equal(row.last_error, "[redacted]", row.event_id);
    }
  } finally { await w.done(); }
});
