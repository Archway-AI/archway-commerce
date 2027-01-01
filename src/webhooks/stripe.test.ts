// Stripe webhooks against a real Postgres, with events signed locally. Each test builds its own shop, so they do not interact.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUIDv7 } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { pgError } from "../checkout/db-errors.ts";
import { REFUND_EVENT_TYPES } from "../checkout/orders.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { resolveHold } from "../orders/holds.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import "../events/shopify/orders.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { shippingRefusal } from "../fulfillment/service.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, levelOf, newCart, refundHistory, seedShop, sessionObject, stripeEvent, testApp, testDatabase, usedCount, waitForBarrier } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { CLOSE_BUDGET_MS, keepFailedEvent } from "./stripe.ts";
import {
  carts, checkouts, customers, inventoryAdjustments, inventoryReservations, orderDiscounts, orderLines, orders, outbox, paymentTransactions, providerEvents, refundLines, refunds, shops,
} from "../db/schema.ts";

describe("stripe webhooks", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;

  // The bare test router has no shop dispatch middleware.
  const shopRequest = (path: string) => withOrg(shop.orgId, () => app.request(path));
  const invariants = () => withOrg(shop.orgId, () => checkInvariants(t.pool));
  const ordersOf = () => t.db.select().from(orders).where(eq(orders.orgId, shop.orgId)).orderBy(asc(orders.number));
  const transactionsOf = (orderId: string) => t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, orderId)).orderBy(asc(paymentTransactions.id));
  const adjustmentsOf = (orderId: string) => t.db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.refId, orderId)).orderBy(asc(inventoryAdjustments.reason));
  const completed = (c: Awaited<ReturnType<typeof beginCheckout>>, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over }));

  /** A refund booked the way earlier code booked one when it could not list the charge's refunds: from the cumulative total, under `total:<charge>:<amount>`, with its notice. No code makes these now. */
  const seedStandIn = async (order: typeof orders.$inferSelect, amount: bigint, chargeId = "ch_test_1") => {
    const id = `total:${chargeId}:${amount}`;
    await t.db.insert(refunds).values({ orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, amountMinor: amount, stripeRefundId: id, status: "succeeded" });
    await t.db.insert(paymentTransactions).values({ orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "refund", status: "succeeded", amountMinor: amount, currency: order.currency, stripeObjectId: id, providerEventId: "evt_legacy_stand_in" });
    await t.db.update(orders).set({ refundedMinor: amount, financialStatus: "partially_refunded", stripeChargeId: chargeId }).where(eq(orders.id, order.id));
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "refunds/create", payload: { id: order.legacyId.toString(), number: order.number, currency: order.currency, amountMinor: amount.toString(), refundedMinor: amount.toString() } });
  };

  before(async () => { t = await testDatabase("ckw"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  test("a bad or missing signature is refused and nothing is stored", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const event = completed(c);
    const body = JSON.stringify(event);
    const wrong = await app.request(`/webhooks/stripe/${shop.orgId}`, { method: "POST", body, headers: { "stripe-signature": "t=1,v1=deadbeef" } });
    const unsigned = new Request(`http://localhost/webhooks/stripe/${shop.orgId}`, { method: "POST", body });
    const none = await app.request(unsigned);
    assert.equal(unsigned.bodyUsed, false);
    const other = await deliver(app, shop.orgId, event, "whsec_someone_else");
    assert.deepEqual([wrong.status, none.status, other.status], [400, 400, 400]);
    assert.deepEqual(await ordersOf(), []);
    assert.deepEqual(await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId)), []);
    assert.equal((await app.request(`/webhooks/stripe/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, { method: "POST", body })).status, 404);
  });

  test("an upper-case org id in the webhook URL makes the same order as a lower-case one", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const res = await deliver(app, shop.orgId.toUpperCase(), completed(c));
    assert.deepEqual(await res.json(), { received: true, receipt: "processed" });
    const [order] = await ordersOf();
    assert.deepEqual([order.financialStatus, order.capturedMinor === order.totalMinor], ["paid", true]);
    const [stored] = await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    assert.ok(stored.processedAt, "stored under the same org, not a second one");
    const refund = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 300, orgId: shop.orgId, refunds: [{ id: "re_upper", amount: 300 }] }));
    await deliver(app, shop.orgId.toUpperCase(), refund);
    assert.equal((await ordersOf())[0].refundedMinor, 300n);
  });

  test("a completed session creates exactly one fully recorded order", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"]);
    const res = await deliver(app, shop.orgId, completed(c));
    assert.equal(res.status, 200);

    const [order] = await ordersOf();
    assert.equal(order.number, 1001);
    assert.equal(order.legacyId, 1000000000000001n, "the new customer takes the first legacy id, the order the next");
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.taxMinor, order.totalMinor], [4000n, 400n, 500n, 0n, 4100n]);
    assert.equal(order.stripeAmountTotalMinor, order.totalMinor);
    assert.equal(order.capturedMinor, 4100n);
    assert.equal(order.refundedMinor, 0n);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.attentionReason, null);
    assert.equal(order.email, "shopper@example.com");
    assert.equal(order.stripePaymentIntentId, "pi_test_1");
    assert.equal(order.stripeCheckoutSessionId, c.sessionId);
    assert.equal(order.shippingAddress?.city, "Toronto");

    const lines = await t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    assert.deepEqual(lines.map((l) => [l.productTitle, l.variantTitle, l.quantity, l.unitPriceMinor, l.discountMinor]).sort(),
      [["Tee", "Large", 2, 1000n, 200n], ["Tee", "Small", 1, 2000n, 200n]]);
    const [discount] = await t.db.select().from(orderDiscounts).where(eq(orderDiscounts.orderId, order.id));
    assert.deepEqual([discount.code, discount.kind, discount.percentOff, discount.amountMinor], ["SAVE10", "percentage", "10.00", 400n]);

    const [customer] = await t.db.select().from(customers).where(eq(customers.orgId, shop.orgId));
    assert.deepEqual([customer.email, customer.firstName, customer.lastName, customer.id === order.customerId], ["shopper@example.com", "Ada", "Lovelace", true]);

    const txs = await transactionsOf(order.id);
    assert.deepEqual(txs.map((x) => [x.kind, x.status, x.amountMinor, x.stripeObjectId]), [["sale", "succeeded", 4100n, "pi_test_1"]]);

    // Stock moved from reserved to committed, with one ledger entry per variant.
    const a = await levelOf(t.db, shop.orgId, shop.A.id);
    const b = await levelOf(t.db, shop.orgId, shop.B.id);
    assert.deepEqual([a.reserved, a.committed, a.onHand, b.reserved, b.committed], [0, 1, 3, 0, 2]);
    const adjustments = await adjustmentsOf(order.id);
    assert.deepEqual(adjustments.map((x) => [x.reason, x.committedDelta, x.onHandDelta, x.refType]).sort(), [["order_placed", 1, 0, "order"], ["order_placed", 2, 0, "order"]]);
    const reservations = await t.db.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, c.checkout.id));
    assert.deepEqual(reservations.map((r) => r.status), ["consumed", "consumed"]);

    const [checkout] = await t.db.select().from(checkouts).where(eq(checkouts.id, c.checkout.id));
    assert.equal(checkout.status, "completed");
    const [cart] = await t.db.select().from(carts).where(eq(carts.id, c.cart.id));
    assert.equal(cart.status, "completed");
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1, "a paid order keeps its discount use");
    const out = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId));
    assert.deepEqual(out.map((o) => o.topic).sort(), ["fulfillment_orders/order_routing_complete", "orders/create", "orders/paid", "orders/risk_assessment_changed"]);
  });

  test("the same event delivered twice, one after the other and at the same time, gives one order", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const event = completed(c);
    assert.equal(((await (await deliver(app, shop.orgId, event)).json()) as { receipt: string }).receipt, "processed");
    assert.equal(((await (await deliver(app, shop.orgId, event)).json()) as { receipt: string }).receipt, "duplicate");
    const c2 = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const racing2 = completed(c2, { paymentIntent: "pi_test_2" });
    const results = await Promise.all([deliver(app, shop.orgId, racing2), deliver(app, shop.orgId, racing2)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    const all = await ordersOf();
    assert.equal(all.length, 2);
    for (const o of all) {
      assert.equal((await transactionsOf(o.id)).length, 1);
      assert.equal((await adjustmentsOf(o.id)).length, 1);
    }
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, 1);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).committed, 1);
    assert.equal(all[0].number, 1001);
    // Both simultaneous duplicates preallocate a number outside the order transaction, so the winner may commit 1002 or 1003;
    // numbers stay unique and monotonic, and sequential contiguity is covered by "order numbers count up per shop" below.
    assert.ok(all[1].number === 1002 || all[1].number === 1003, `expected second order number 1002 or 1003, got ${all[1].number}`);
  });

  for (const [first, second] of [
    ["checkout.session.completed", "checkout.session.async_payment_succeeded"],
    ["checkout.session.async_payment_succeeded", "checkout.session.completed"],
  ]) {
    test(`a checkout payment is captured and announced once when ${first} arrives first`, async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const session = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: 1500 });
      const event = stripeEvent(first, { ...session, payment_intent: null });
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      assert.equal((await deliver(app, shop.orgId, stripeEvent(second, session))).status, 200);
      assert.equal((await deliver(app, shop.orgId, stripeEvent(first, session))).status, 200);
      const all = await ordersOf();
      assert.equal(all.length, 1);
      assert.equal(all[0].capturedMinor, 1500n);
      assert.equal(all[0].stripePaymentIntentId, session.payment_intent);
      assert.deepEqual((await transactionsOf(all[0].id)).map((t) => [t.kind, t.status, t.amountMinor, t.providerEventId, t.stripeObjectId, t.providerPaymentId]),
        [["sale", "succeeded", 1500n, event.id, c.sessionId, session.payment_intent]]);
      const paid = await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/paid")));
      assert.equal(paid.length, 1);
    });
  }

  test("an event that failed halfway is processed when Stripe retries it", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const event = completed(c);
    await t.pool.query(`create function base.cm_test_refuse_orders() returns trigger language plpgsql as $$ begin raise exception 'database is unavailable'; end $$`);
    await t.pool.query(`create trigger cm_test_refuse_orders before insert on base.cm__orders for each row execute function base.cm_test_refuse_orders()`);
    try {
      assert.equal((await deliver(app, shop.orgId, event)).status, 500);
    } finally {
      await t.pool.query(`drop trigger cm_test_refuse_orders on base.cm__orders`);
    }
    const [stored] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
    assert.match(stored.lastError ?? "", /unavailable/);
    assert.equal(stored.processedAt, null);
    assert.deepEqual(await ordersOf(), []);

    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    assert.equal((await ordersOf()).length, 1);
    const [after] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
    assert.ok(after.processedAt);
    assert.equal(after.lastError, null);
  });

  test("completed (unpaid) then async_payment_succeeded gives one order that ends paid", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const total = Number(c.checkout.totalMinor);
    await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
    let [order] = await ordersOf();
    assert.deepEqual([order.financialStatus, order.capturedMinor], ["pending", 0n]);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, 1, "stock is committed when the order is placed");

    const settled = stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: total }));
    await deliver(app, shop.orgId, settled);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", settled.data.object)); // a second, distinct event
    [order] = await ordersOf();
    assert.equal((await ordersOf()).length, 1);
    assert.deepEqual([order.financialStatus, order.capturedMinor], ["paid", BigInt(total)]);
    const txs = await transactionsOf(order.id);
    assert.deepEqual(txs.map((x) => x.status).sort(), ["pending", "succeeded"]);
    assert.equal((await adjustmentsOf(order.id)).length, 1);
  });

  describe("H2: a delayed settlement is checked against the pending order under the order lock", () => {
    const pendingOrder = async (paymentIntent = "pi_test_1") => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid", paymentIntent }));
      const [order] = await ordersOf();
      assert.equal(order.financialStatus, "pending");
      return { c, order };
    };
    const settle = (c: Awaited<ReturnType<typeof beginCheckout>>, over: Partial<Parameters<typeof sessionObject>[0]>) =>
      deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over })));

    test("an underpaid settlement puts the order on hold and cannot be fulfilled", async () => {
      const { c, order } = await pendingOrder();
      assert.equal((await settle(c, { amountTotal: 100 })).status, 200);
      const [after] = await ordersOf();
      assert.match(after.holdReason ?? "", /settled 100 .* total/);
      assert.match(after.attentionReason ?? "", /settled 100/);
      assert.notEqual(shippingRefusal(after), null);
      assert.equal(after.id, order.id);
    });

    test("a settlement in another currency puts the order on hold", async () => {
      const { c } = await pendingOrder();
      await settle(c, { currency: "usd" });
      const [after] = await ordersOf();
      assert.match(after.holdReason ?? "", /currency USD/);
    });

    test("a settlement for another payment intent does not capture anything and holds the order", async () => {
      const { c } = await pendingOrder("pi_test_1");
      await settle(c, { paymentIntent: "pi_other" });
      const [after] = await ordersOf();
      assert.match(after.holdReason ?? "", /pi_other/);
      assert.equal(after.capturedMinor, 0n);
      assert.equal(after.financialStatus, "pending");
    });

    test("a settlement from another session does not capture anything and holds the order", async () => {
      const { c } = await pendingOrder();
      await settle(c, { sessionId: "cs_test_someone_else" });
      const [after] = await ordersOf();
      assert.equal(after.capturedMinor, 0n);
      assert.equal(after.financialStatus, "pending");
    });

    test("a matching settlement still pays the order, with no hold", async () => {
      const { c } = await pendingOrder();
      await settle(c, {});
      const [after] = await ordersOf();
      assert.deepEqual([after.financialStatus, after.holdReason], ["paid", null]);
    });
  });

  test("async_payment_succeeded arriving before completed still gives one order", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const total = Number(c.checkout.totalMinor);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: total })));
    await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
    const [order] = await ordersOf();
    assert.equal((await ordersOf()).length, 1);
    assert.deepEqual([order.financialStatus, order.capturedMinor], ["paid", BigInt(total)]);
    assert.equal((await transactionsOf(order.id)).length, 1, "the late completed event adds no pending row");
  });

  test("a failed async payment cancels the order and puts the stock back", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }]);
    await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
    const [order] = await ordersOf();
    assert.deepEqual([order.financialStatus, order.status, order.capturedMinor], ["voided", "cancelled", 0n]);
    const level = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.deepEqual([level.committed, level.reserved, level.onHand], [0, 0, 3]);
    assert.deepEqual((await adjustmentsOf(order.id)).map((a) => [a.reason, a.committedDelta]), [["order_cancelled", -2], ["order_placed", 2]]);
  });

  test("a failed async payment also closes the order's fulfilment orders, and the stock is let go once", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }]);
    await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
    const failed = stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" }));
    await deliver(app, shop.orgId, failed);
    const [order] = await ordersOf();
    const rows = (await t.pool.query("select status from base.cm__fulfillment_orders where org_id = $1 and order_id = $2", [shop.orgId, order.id])).rows;
    assert.ok(rows.length > 0, "the order had fulfilment orders");
    assert.ok(rows.every((r) => r.status === "cancelled"), `fulfilment orders after the cancel: ${rows.map((r) => r.status)}`);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
    assert.deepEqual((await adjustmentsOf(order.id)).filter((a) => a.reason === "order_cancelled").map((a) => a.committedDelta), [-2], "released once");
  });

  test("a Stripe amount that differs from Archway's total is recorded and flagged, not lost", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const archwayTotal = Number(c.checkout.totalMinor);
    await deliver(app, shop.orgId, completed(c, { amountTotal: archwayTotal + 113 }));
    const [order] = await ordersOf();
    assert.equal(order.totalMinor, BigInt(archwayTotal));
    assert.equal(order.stripeAmountTotalMinor, BigInt(archwayTotal + 113));
    assert.equal(order.capturedMinor, BigInt(archwayTotal + 113), "captured is what Stripe took");
    assert.match(order.attentionReason ?? "", new RegExp(`Stripe charged ${archwayTotal + 113}.*Archway total is ${archwayTotal}`));
    assert.match(order.holdReason ?? "", /Stripe charged/, "and held: no confirmation goes out until a person clears it");
  });

  test("a Stripe currency that differs from the checkout's is kept with the real capture and held", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(c, { currency: "usd" }));
    const [order] = await ordersOf();
    assert.deepEqual([order.capturedMinor, order.currency], [order.totalMinor, "CAD"]);
    assert.match(order.attentionReason ?? "", /currency USD differs from checkout currency CAD/);
    assert.match(order.holdReason ?? "", /currency USD/);
  });

  test("the currency Stripe reported is kept on the payment and refund transactions, beside the order's own", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(c, { currency: "usd" }));
    const [order] = await ordersOf();
    const sale = (await transactionsOf(order.id)).find((x) => x.kind === "sale")!;
    assert.deepEqual([sale.currency, sale.providerCurrency], ["CAD", "USD"], "the order is CAD; Stripe said USD");
    stripe.refundsByCharge.set("ch_test_1", [{ id: "re_cur", amount: 100, created: 1_800_000_100 }]);
    await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 100, orgId: shop.orgId, currency: "usd" })));
    const refundTx = (await transactionsOf(order.id)).find((x) => x.kind === "refund")!;
    assert.deepEqual([refundTx.currency, refundTx.providerCurrency], ["CAD", "USD"]);
    await assert.rejects(t.pool.query("update base.cm__payment_transactions set provider_currency = 'EUR' where id = $1", [sale.id]), /immutable|cannot|refuse/i);
  });

  test("0004 holds the orders that were written as mismatched but not held, and leaves the rest alone", async () => {
    const mismatched = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(mismatched, { amountTotal: Number(mismatched.checkout.totalMinor) + 113 }));
    const clean = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(clean, { paymentIntent: "pi_test_clean" }));
    const wrongCurrency = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(wrongCurrency, { currency: "usd", paymentIntent: "pi_test_usd" }));
    await t.pool.query("update base.cm__orders set hold_reason = null where org_id = $1", [shop.orgId]); // the state before the hold covered these
    const before = await ordersOf();
    assert.deepEqual(before.map((o) => o.holdReason), [null, null, null]);
    const statement = /UPDATE base\.cm__orders\nSET hold_reason[\s\S]*?;/.exec(readFileSync(new URL("../../db/0004_money_r2.sql", import.meta.url), "utf8"))![0];
    await t.pool.query(statement);
    const after = await ordersOf();
    assert.match(after[0].holdReason ?? "", /Stripe charged/);
    assert.equal(after[1].holdReason, null, "a payment that matches is not held");
    assert.match(after[2].holdReason ?? "", /currency USD/);
    await t.pool.query(statement);
    assert.deepEqual((await ordersOf()).map((o) => o.holdReason), after.map((o) => o.holdReason), "running it again changes nothing");
  });

  test("a matching payment is not held, and a stock problem alone does not hold the confirmation", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(c));
    assert.equal((await ordersOf())[0].holdReason, null);
  });

  test("Stripe reporting no payment for a non-zero total does not make the order paid: it stays pending and held", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(c, { paymentStatus: "no_payment_required", amountTotal: 0 }));
    const [order] = await ordersOf();
    assert.deepEqual([order.financialStatus, order.capturedMinor], ["pending", 0n]);
    assert.match(order.holdReason ?? "", /no payment required for a non-zero total/);
    // A zero-amount success event for the same order does not make it paid either.
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: 0 })));
    assert.deepEqual([(await ordersOf())[0].financialStatus, (await ordersOf())[0].capturedMinor], ["pending", 0n]);
    assert.deepEqual(await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/paid"))), [], "an order that is not paid does not say it is");
  });

  test("refunds follow the charge's cumulative amount; a refund above captured is refused", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 10.00 + 5.00 shipping
    await deliver(app, shop.orgId, completed(c));
    const listFor = refundHistory();
    const refund = (amountRefunded: number) => stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded, orgId: shop.orgId, refunds: listFor("a", amountRefunded) }));

    await deliver(app, shop.orgId, refund(400));
    let [order] = await ordersOf();
    assert.deepEqual([order.refundedMinor, order.financialStatus, order.stripeChargeId], [400n, "partially_refunded", "ch_test_1"]);

    await deliver(app, shop.orgId, refund(400)); // a repeated charge.refunded adds nothing
    await deliver(app, shop.orgId, refund(1500));
    [order] = await ordersOf();
    assert.deepEqual([order.refundedMinor, order.financialStatus], [1500n, "refunded"]);
    const refunds = (await transactionsOf(order.id)).filter((x) => x.kind === "refund");
    assert.deepEqual(refunds.map((x) => x.amountMinor).sort(), [1100n, 400n]);

    // 1501 would pass what was captured. The order is untouched apart from the flag.
    const res = await deliver(app, shop.orgId, refund(1501));
    assert.equal(res.status, 200);
    [order] = await ordersOf();
    assert.equal(order.refundedMinor, 1500n);
    assert.match(order.attentionReason ?? "", /refunded 1501 but only 1500 was captured/);
    assert.equal((await transactionsOf(order.id)).filter((x) => x.kind === "refund").length, 2);
  });

  test("a refund that arrives before its order is kept, and applied by the order when it appears", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 10.00 + 5.00 shipping
    const early = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId, refunds: [{ id: "re_early_one", amount: 400, created: 1_800_000_100 }] }));
    const console_error = console.error;
    console.error = () => {};
    const first = await deliver(app, shop.orgId, early).finally(() => { console.error = console_error; });
    assert.equal(first.status, 500, "no order yet, so Stripe is told to retry");
    const [kept] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.refunded")));
    assert.equal(kept.processedAt, null);
    assert.match(kept.lastError ?? "", /has no order/);

    await deliver(app, shop.orgId, completed(c)); // Stripe has stopped retrying `early`; the order finds it itself
    const [order] = await ordersOf();
    assert.deepEqual([order.refundedMinor, order.financialStatus, order.attentionReason], [400n, "partially_refunded", null]);
    assert.deepEqual((await transactionsOf(order.id)).filter((x) => x.kind === "refund").map((x) => x.amountMinor), [400n]);
    const [applied] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.refunded")));
    assert.ok(applied.processedAt && applied.lastError === null);

    const retry = await deliver(app, shop.orgId, early); // a late retry from Stripe adds nothing
    assert.deepEqual([retry.status, (await retry.json() as { receipt: string }).receipt], [200, "duplicate"]);
    assert.equal((await ordersOf())[0].refundedMinor, 400n);
  });

  describe("refund records", () => {
    const refundsOf = (orderId: string) => t.db.select().from(refunds).where(eq(refunds.orderId, orderId)).orderBy(asc(refunds.createdAt), asc(refunds.amountMinor));
    const refundNotices = () => t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "refunds/create")));
    const charged = (amountRefunded: number, list?: { id: string; amount: number; created?: number; status?: string; reason?: string }[]) =>
      stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded, orgId: shop.orgId, refunds: list }));
    /** Every refund row has one succeeded refund transaction with the same Stripe id and amount, and the rows add up to the order. */
    const assertLinked = async (orderId: string) => {
      const rows = await refundsOf(orderId);
      const txns = (await transactionsOf(orderId)).filter((x) => x.kind === "refund");
      assert.deepEqual(rows.map((r) => [r.stripeRefundId, r.amountMinor, r.status]).sort(), txns.map((x) => [x.stripeObjectId, x.amountMinor, x.status]).sort());
      const [order] = await ordersOf();
      assert.equal(rows.reduce((sum, r) => sum + r.amountMinor, 0n), order.refundedMinor);
    };
    const paidOrder = async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 10.00 + 5.00 shipping = 1500 captured
      await deliver(app, shop.orgId, completed(c));
      return (await ordersOf())[0];
    };

    test("a full refund makes one refund row, linked to its transaction, and one notice", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(1500, [{ id: "re_full", amount: 1500, created: 1_800_000_100, reason: "requested_by_customer" }]));
      const [row] = await refundsOf(order.id);
      assert.deepEqual([row.stripeRefundId, row.amountMinor, row.status, row.reason, row.shippingMinor, row.taxMinor], ["re_full", 1500n, "succeeded", "requested_by_customer", 0n, 0n]);
      await assertLinked(order.id);
      assert.equal((await refundNotices()).length, 1);
      assert.equal((await ordersOf())[0].financialStatus, "refunded");
      // The charge's refunds carry an amount, not order lines, so no refund line is invented.
      assert.deepEqual(await t.db.select().from(refundLines).where(eq(refundLines.orderId, order.id)), []);
    });

    test("two partial refunds make two rows; the same refund again, in a new event or an old one, makes none", async () => {
      const order = await paidOrder();
      const first = { id: "re_one", amount: 400, created: 1_800_000_100 };
      const second = { id: "re_two", amount: 1100, created: 1_800_000_200 };
      const oldEvent = charged(400, [first]);
      await deliver(app, shop.orgId, oldEvent);
      await deliver(app, shop.orgId, charged(1500, [first, second]));
      await deliver(app, shop.orgId, charged(1500, [second, first])); // a new event with the same refunds
      await deliver(app, shop.orgId, oldEvent); // the same event again
      await deliver(app, shop.orgId, charged(400, [first])); // an older total, in a new event
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor]), [["re_one", 400n], ["re_two", 1100n]]);
      await assertLinked(order.id);
      const notices = (await refundNotices()).map((n) => n.payload as Record<string, string>).sort((a, b) => Number(a.amountMinor) - Number(b.amountMinor));
      assert.deepEqual(notices.map((n) => [n.amountMinor, n.refundedMinor]), [["400", "400"], ["1100", "1500"]]);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [1500n, "refunded", null]);
    });

    test("one event that lists two refunds records both, once each", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(1000, [{ id: "re_b", amount: 600, created: 1_800_000_200 }, { id: "re_a", amount: 400, created: 1_800_000_100 }]));
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.stripeRefundId).sort(), ["re_a", "re_b"]);
      assert.equal((await refundNotices()).length, 2);
      await assertLinked(order.id);
    });

    test("events without the refund list (what Stripe usually sends) still record each refund, from the list the API returns", async () => {
      const order = await paidOrder();
      const apiList = (...amounts: number[]) => stripe.refundsByCharge.set("ch_test_1", amounts.map((amount, i) => ({ id: `re_api_${i + 1}`, amount, created: 1_800_000_100 + i })));
      apiList(400);
      await deliver(app, shop.orgId, charged(400));
      await deliver(app, shop.orgId, charged(400)); // a new event with the same total
      apiList(400, 1100);
      await deliver(app, shop.orgId, charged(1500));
      await deliver(app, shop.orgId, charged(400)); // an older total arriving late (the API lists what exists now)
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor]).sort(), [["re_api_1", 400n], ["re_api_2", 1100n]]);
      await assertLinked(order.id);
      assert.equal((await refundNotices()).length, 2);
    });

    test("an amount no refund accounts for is not booked: the event fails, is kept unprocessed, and is recorded when the list can be read", async () => {
      const order = await paidOrder();
      stripe.failListRefunds = true;
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, charged(400))).status, 500); } finally { console.error = quiet; }
      assert.deepEqual(await refundsOf(order.id), [], "no refund is guessed from a total");
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await ordersOf())[0].financialStatus], [0n, "paid"]);
      const [kept] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.refunded")));
      assert.equal(kept.processedAt, null);
      assert.match(kept.lastError ?? "", /refund list is not complete yet/);

      stripe.failListRefunds = false;
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_back", amount: 400, created: 1_800_000_100 }]);
      assert.equal((await deliver(app, shop.orgId, charged(400))).status, 200, "Stripe's retry");
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_back", "succeeded"]]);
      assert.equal((await refundNotices()).length, 1);
    });

    test("a list that does not account for the charge's total is not booked either", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_part", amount: 100, created: 1_800_000_100 }]);
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, charged(400))).status, 500); } finally { console.error = quiet; }
      assert.deepEqual(await refundsOf(order.id), []);
    });

    test("a later total delivered first records every refund in the list, and the earlier total adds nothing", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_x", amount: 400, created: 1_800_000_100 }, { id: "re_y", amount: 1100, created: 1_800_000_200 }]);
      await deliver(app, shop.orgId, charged(1500));
      await deliver(app, shop.orgId, charged(400));
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.amountMinor), [400n, 1100n]);
      assert.equal((await refundNotices()).length, 2);
      await assertLinked(order.id);
    });

    test("a refund above what was captured is refused: no row, no transaction, no notice, and the order is flagged", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(1501, [{ id: "re_big", amount: 1501 }]));
      assert.deepEqual(await refundsOf(order.id), []);
      assert.deepEqual((await transactionsOf(order.id)).filter((x) => x.kind === "refund"), []);
      assert.deepEqual(await refundNotices(), []);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [0n, "paid"]);
      assert.match(after.attentionReason ?? "", /refunded 1501 but only 1500 was captured/);
    });

    test("a stand-in row is replaced by the same money listed under its Stripe id: counted once, one notice, nothing flagged", async () => {
      const order = await paidOrder();
      await seedStandIn(order, 400n); // recorded from the total by earlier code, no list
      await deliver(app, shop.orgId, charged(400, [{ id: "re_late", amount: 400 }])); // the same money, now with an id
      const rows = await refundsOf(order.id);
      assert.deepEqual(rows.map((r) => [r.stripeRefundId, r.amountMinor, r.status]).sort(), [["re_late", 400n, "succeeded"], ["total:ch_test_1:400", 400n, "failed"]]);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [400n, "partially_refunded", null]);
      assert.equal((await refundNotices()).length, 1, "the shopper was told of this money once");
      // The ledger nets to the same: the latest transaction of each object is its state.
      const latest = new Map<string, { status: string; amount: bigint }>();
      for (const x of (await transactionsOf(order.id)).filter((x) => x.kind === "refund").sort((p, q) => Number(p.createdAt) - Number(q.createdAt))) latest.set(x.stripeObjectId!, { status: x.status, amount: x.amountMinor });
      assert.deepEqual([...latest].map(([id, v]) => [id, v.status]).sort(), [["re_late", "succeeded"], ["total:ch_test_1:400", "failed"]]);
      await deliver(app, shop.orgId, charged(400, [{ id: "re_late", amount: 400 }])); // and again
      assert.equal((await ordersOf())[0].refundedMinor, 400n);
      assert.equal((await refundNotices()).length, 1);
    });

    test("after one stand-in, the next refund's list is recorded: only the difference is new money and sends a notice", async () => {
      const order = await paidOrder();
      await seedStandIn(order, 300n); // refund A, booked under a stand-in by earlier code
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_a", amount: 300, created: 1_800_000_100 }, { id: "re_b", amount: 200, created: 1_800_000_200 }]);
      const res = await deliver(app, shop.orgId, charged(500)); // refund B
      assert.equal(res.status, 200);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [500n, "partially_refunded", null], "Stripe says 500 and so do the books");
      assert.deepEqual((await refundsOf(order.id)).filter((r) => r.status === "succeeded").map((r) => [r.stripeRefundId, r.amountMinor]).sort(), [["re_a", 300n], ["re_b", 200n]]);
      assert.deepEqual((await refundNotices()).map((n) => (n.payload as Record<string, string>).amountMinor).sort(), ["200", "300"]);
    });

    test("a refund that failed after the event was written is not a gap in the total, so it does not become a stand-in", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_ok", amount: 200, created: 1_800_000_100 }, { id: "re_bad", amount: 300, created: 1_800_000_150, status: "failed" }]);
      await deliver(app, shop.orgId, charged(500));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_bad", "failed"], ["re_ok", "succeeded"]], "the failed one is kept as failed, and counts for nothing");
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await ordersOf())[0].attentionReason], [200n, null]);
    });

    test("a refund Stripe reports as failed or canceled is kept as failed and moves no money", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(0, [{ id: "re_failed", amount: 400, status: "failed" }, { id: "re_canceled", amount: 400, status: "canceled" }]));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_canceled", "failed"], ["re_failed", "failed"]]);
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await ordersOf())[0].financialStatus], [0n, "paid"]);
      assert.deepEqual(await refundNotices(), []);
    });

    test("a complete list of failed refunds only retires the stand-in: the money it booked is not refunded after all", async () => {
      const order = await paidOrder();
      await seedStandIn(order, 400n);
      await deliver(app, shop.orgId, charged(0, [{ id: "re_failed_only", amount: 400, status: "failed", created: 1_800_000_100 }]));
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [0n, "paid", null]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_failed_only", "failed"], ["total:ch_test_1:400", "failed"]]);
      assert.deepEqual((await transactionsOf(order.id)).filter((x) => x.kind === "refund" && x.stripeObjectId?.startsWith("total:")).map((x) => x.status).sort(), ["failed", "succeeded"], "the ledger keeps both rows; the later one is the state");
    });

    test("a refund that arrives before its order is kept and answered with an error; once the order is paid it makes exactly one row", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const early = charged(400, [{ id: "re_early", amount: 400, created: 1_800_000_100 }]);
      const quiet = console.error;
      console.error = () => {}; // the test app logs the 500 it is about to return
      try { assert.equal((await deliver(app, shop.orgId, early)).status, 500); } finally { console.error = quiet; }
      assert.equal((await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId))).length, 0);

      await deliver(app, shop.orgId, completed(c)); // the order is created paid and applies the kept refund
      const [order] = await ordersOf();
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor]), [["re_early", 400n]]);
      assert.equal((await refundNotices()).length, 1);
      assert.equal(order.refundedMinor, 400n);
      await assertLinked(order.id);

      await deliver(app, shop.orgId, early); // Stripe's retry of the kept event
      assert.equal((await refundsOf(order.id)).length, 1);
      assert.equal((await refundNotices()).length, 1);
    });
  });

  describe("the thank-you page tells the truth about the payment", () => {
    const thanks = async (sessionId: string) => {
      const res = await shopRequest(`/orders/thanks?session_id=${sessionId}`);
      return { status: res.status, html: await res.text() };
    };
    const claimsPayment = (html: string) => /went through|Thank you for your order|confirmed|received/.test(html);

    test("a held order's page says it is under review, not confirmed, and reports no completed checkout", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: Number(c.checkout.totalMinor) + 113 }));
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(html, /under review/);
      assert.doesNotMatch(html, /is confirmed|is received/);
      assert.doesNotMatch(html, /thanks\.js|data-analytics/, "no script, so no checkout_completed");
    });

    test("a paid order that is not held is still confirmed, with its analytics", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c));
      const { html } = await thanks(c.sessionId);
      assert.match(html, /is confirmed/);
      assert.match(html, /thanks\.js/);
    });

    /**
     * The storefront's paid CI test reads the text of #thanks-root and wants one sentence with a non-negated "charged" or "paid" once the order
     * has captured money, and none while it is processing, held or has captured nothing.
     */
    const rootText = (html: string) => (html.match(/<[^>]*id="thanks-root"[\s\S]*?<\/main>/)?.[0] ?? "").replace(/<[^>]*>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
    const claimsCharge = (html: string) => rootText(html).split(/(?<=[.!?])\s+/).some((sentence) => /\b(charged|paid)\b/i.test(sentence) && !/\b(not|never)\b|n't/i.test(sentence));
    const refundAll = async (amount: number) => {
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_page", amount, created: 1_800_000_100 }]);
      await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: amount, orgId: shop.orgId })));
    };

    test("each state of the page says what the money records say: charged only once money was captured, never while processing, held or empty", async () => {
      const paid = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(paid));
      const page = rootText((await thanks(paid.sessionId)).html);
      assert.match(page, /Order #\d+ is confirmed\. Your payment of CA\$15\.00 was charged\./);
      assert.ok(claimsCharge((await thanks(paid.sessionId)).html));

      const processing = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(processing, { paymentStatus: "unpaid", paymentIntent: "pi_test_slow" }));
      let html = (await thanks(processing.sessionId)).html;
      assert.match(rootText(html), /Order #\d+ is received\. .*processing/);
      assert.ok(!claimsCharge(html), "processing: no charge is claimed");

      const held = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(held, { amountTotal: Number(held.checkout.totalMinor) + 113, paymentIntent: "pi_test_held" }));
      html = (await thanks(held.sessionId)).html;
      assert.match(rootText(html), /Order #\d+ is under review/);
      assert.ok(!claimsCharge(html), "held with money captured: still no claim until a person confirms it");

      const empty = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(empty, { amountTotal: 0, paymentIntent: "pi_test_zero" }));
      html = (await thanks(empty.sessionId)).html;
      assert.match(rootText(html), /Order #\d+ is under review/);
      assert.doesNotMatch(rootText(html), /received your payment|payment was received/i);
      assert.ok(!claimsCharge(html), "held with nothing captured: no payment is claimed");
    });

    test("a refunded order says so, and a cancelled order that took money is not told it was never charged", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: Number(c.checkout.totalMinor) + 113 })); // held, 1613 captured
      await refundAll(1613);
      await withOrg(shop.orgId, () => resolveHold(t.db, shop.orgId, "1001", { resolution: "refunded", by: "mike", note: "refunded in Stripe" }));
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(rootText(html), /Order #1001 was refunded\. Your payment of CA\$16\.13 was returned\./);
      assert.ok(!claimsCharge(html));
      assert.doesNotMatch(html, /Payment was not completed|not been charged|thanks\.js|data-analytics/);
    });

    /** A held order (1613 captured) that was refunded in Stripe and marked refunded by a person: cancelled, money back. */
    const cancelledRefundedHold = async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: Number(c.checkout.totalMinor) + 113 }));
      await refundAll(1613);
      await withOrg(shop.orgId, () => resolveHold(t.db, shop.orgId, "1001", { resolution: "refunded", by: "mike", note: "refunded in Stripe" }));
      return c;
    };
    const refundEvent = (type: string, id: string, amount: number, status: string) =>
      stripeEvent(type, { id, object: "refund", amount, status, currency: "cad", payment_intent: "pi_test_1", charge: "ch_test_1", created: 1_800_000_100, reason: null, metadata: {} });

    test("a refund that fails after a held order was cancelled flags the order for a person and the page promises neither a return nor an email", async () => {
      const c = await cancelledRefundedHold();
      await deliver(app, shop.orgId, refundEvent("refund.failed", "re_page", 1613, "failed")); // the bank sent it back
      const [order] = await ordersOf();
      assert.deepEqual([order.status, order.capturedMinor, order.refundedMinor], ["cancelled", 1613n, 0n]);
      assert.notEqual(order.financialStatus, "refunded", "the money records do not claim a refund that did not happen");
      assert.match(order.attentionReason ?? "", /re_page.*failed.*1613|refund.*failed/i, "a person is told");
      const text = rootText((await thanks(c.sessionId)).html);
      assert.match(text, /Order #1001 was cancelled/);
      assert.doesNotMatch(text, /is being returned|email you|we will email/i, "nothing returns the money by itself and nothing sends an email");
      assert.match(text, /did not go through|contact/i, "the shopper is told what to do");
      assert.ok(!claimsCharge((await thanks(c.sessionId)).html));
    });

    test("the cancelled order's page follows the refund's status: a new refund in flight is on its way, and the email for it is real", async () => {
      const c = await cancelledRefundedHold();
      await deliver(app, shop.orgId, refundEvent("refund.failed", "re_page", 1613, "failed"));
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_page", amount: 1613, status: "failed", created: 1_800_000_100 }, { id: "re_again", amount: 1613, status: "pending", created: 1_800_000_300 }]);
      await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 1613, orgId: shop.orgId })));
      assert.match(rootText((await thanks(c.sessionId)).html), /is being returned.*email you/);
      await deliver(app, shop.orgId, refundEvent("refund.updated", "re_again", 1613, "succeeded"));
      assert.match(rootText((await thanks(c.sessionId)).html), /was refunded\. Your payment of CA\$16\.13 was returned\./);
    });

    test("a part-refunded order still says it was charged, and how much came back", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c));
      await refundAll(400);
      const html = (await thanks(c.sessionId)).html;
      assert.match(rootText(html), /Order #1001 is confirmed\. Your payment of CA\$15\.00 was charged, and CA\$4\.00 of it was refunded\./);
      assert.ok(claimsCharge(html));
    });

    test("a shopper who returns to an open session can go back to the cart while the page checks payment", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.doesNotMatch(html, /Payment was not completed|not been charged/);
      assert.match(html, /waiting for confirmation of your payment/);
      assert.match(html, /pending\.js/);
      assert.match(html, /href="http:\/\/store\.test\/cart"/, "a link back to the cart, where checkout starts again");
      assert.ok(!claimsPayment(html), "no word of a payment or an order");
    });

    test("an expired session is not a payment either", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await stripe.expireSession(c.sessionId);
      assert.match((await thanks(c.sessionId)).html, /Payment was not completed/);
    });

    test("a complete and paid session without an order yet says the payment went through, and loads the order in place (no meta refresh)", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.complete(c.sessionId, "paid");
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(html, /Confirming your payment/);
      assert.match(html, /Your payment went through/);
      assert.ok(!html.includes("http-equiv"), "no page reload loop");
      assert.match(html, /src="\/checkout-assets\/pending\.js"/);
    });

    test("a complete session whose payment is still unpaid (a delayed payment method) says it is processing, not that it went through", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.complete(c.sessionId, "unpaid");
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(html, /Your payment is processing/);
      assert.ok(!/went through/.test(html));
      assert.ok(!html.includes("http-equiv"));
      assert.match(html, /src="\/checkout-assets\/pending\.js"/);
    });

    test("when Stripe cannot be asked, the page claims nothing and tries again", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.failRetrieve = true;
      const quiet = (await import("../ops/log.ts")).setLogSink(() => {});
      try {
        const { status, html } = await thanks(c.sessionId);
        assert.equal(status, 503);
        assert.match(html, /Checking your payment/);
        assert.ok(!/went through[^.]*\.\s*This page/.test(html) && !/Thank you/.test(html));
        assert.ok(!html.includes("http-equiv"));
        assert.match(html, /src="\/checkout-assets\/pending\.js"/);
      } finally { quiet(); }
    });

    test("once the order exists the page shows it, without asking Stripe", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c));
      stripe.failRetrieve = true;
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(html, /Thank you, Ada!/);
      assert.match(html, /#1001/);
    });

    const tracks = (html: string) => /thanks\.js|data-analytics/.test(html);
    const retrievals = () => { const ids: string[] = []; const real = stripe.retrieveSession.bind(stripe); stripe.retrieveSession = async (id) => { ids.push(id); return real(id); }; return ids; };

    test("a paid order reports checkout_completed; an order still waiting for its payment does not, and says it is received", async () => {
      const paid = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(paid));
      assert.ok(tracks((await thanks(paid.sessionId)).html), "paid: the script is there");

      const waiting = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(waiting, { paymentStatus: "unpaid", paymentIntent: "pi_test_2" }));
      const { status, html } = await thanks(waiting.sessionId);
      assert.equal(status, 200);
      assert.ok(!tracks(html), "unpaid: no completion event");
      assert.match(html, /received/);
    });

    test("an order whose payment failed says the payment was not completed and reports nothing", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
      const { status, html } = await thanks(c.sessionId);
      assert.equal(status, 200);
      assert.match(html, /Payment was not completed/);
      assert.ok(!tracks(html) && !claimsPayment(html));
    });

    test("an expired checkout is not looked up at Stripe, and no thank-you response can leak the session id as a referrer", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, c.checkout.id));
      const calls = retrievals();
      const expired = await shopRequest(`/orders/thanks?session_id=${c.sessionId}`);
      assert.match(await expired.text(), /Payment was not completed/);
      assert.deepEqual(calls, [], "no Stripe call for a checkout that can never be paid");
      assert.equal(expired.headers.get("referrer-policy"), "no-referrer");

      const open = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const pendingRes = await shopRequest(`/orders/thanks?session_id=${open.sessionId}`);
      assert.deepEqual(calls, [open.sessionId], "an open checkout still asks Stripe");
      await deliver(app, shop.orgId, completed(open, { paymentIntent: "pi_test_3" }));
      const orderRes = await shopRequest(`/orders/thanks?session_id=${open.sessionId}`);
      const missing = await shopRequest(`/orders/thanks?session_id=cs_nope`);
      assert.deepEqual([pendingRes, orderRes, missing].map((r) => r.headers.get("referrer-policy")), ["no-referrer", "no-referrer", "no-referrer"]);
    });
  });

  describe("a refund that arrives while the order's payment is still pending", () => {
    const refundsOf = (orderId: string) => t.db.select().from(refunds).where(eq(refunds.orderId, orderId));
    const quietly = async <T>(run: () => Promise<T>) => { const keep = console.error; console.error = () => {}; try { return await run(); } finally { console.error = keep; } };

    test("it stays unprocessed and retryable, and is applied once the payment settles", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 1500 with shipping
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      const early = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: "re_early_async", amount: 500, created: 1_800_000_100 }] }));
      assert.equal((await quietly(() => deliver(app, shop.orgId, early))).status, 500, "Stripe is told to retry");
      const [kept] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, early.id)));
      assert.equal(kept.processedAt, null);
      assert.match(kept.lastError ?? "", /payment is still pending/);
      let [order] = await ordersOf();
      assert.deepEqual([order.capturedMinor, order.refundedMinor, order.attentionReason], [0n, 0n, null], "nothing is refused or flagged");

      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
      [order] = await ordersOf();
      assert.deepEqual([order.financialStatus, order.capturedMinor, order.refundedMinor, order.attentionReason], ["partially_refunded", 1500n, 500n, null]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor, r.status]), [["re_early_async", 500n, "succeeded"]]);
      const [applied] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, early.id)));
      assert.ok(applied.processedAt && applied.lastError === null);
      assert.equal((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "refunds/create")))).length, 1);

      assert.equal((await deliver(app, shop.orgId, early)).status, 200, "Stripe's own retry of the kept event is a duplicate");
      assert.equal((await refundsOf(order.id)).length, 1);
    });

    test("a refund whose payment failed for good is refused and flagged, not kept forever", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
      const res = await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: "re_void", amount: 500 }] })));
      assert.equal(res.status, 200);
      const [order] = await ordersOf();
      assert.match(order.attentionReason ?? "", /refunded 500 but only 0 was captured/);
    });
  });

  describe("provider event rows", () => {
    test("the lookup of kept refund events by payment intent uses an index, not a scan of every stored event", async () => {
      const query = t.db.select().from(providerEvents).where(and(
        eq(providerEvents.orgId, shop.orgId), eq(providerEvents.provider, "stripe"), inArray(providerEvents.type, [...REFUND_EVENT_TYPES]), isNull(providerEvents.processedAt),
        sql`${providerEvents.payload} #>> '{data,object,payment_intent}' = ${"pi_test_1"}`)).toSQL();
      // A backlog of unprocessed non-refund events for this org: without it both partial indexes on unprocessed rows (early_refund_ix and
      // db/0832's org_unprocessed_ix) cost the same on a near-empty table and the planner may pick either.
      await t.pool.query(
        `insert into base.cm__provider_events (org_id, provider, event_id, type, payload)
         select $1, 'stripe', 'evt_backlog_' || g, 'checkout.session.completed', '{}'::jsonb from generate_series(1, 200) g`, [shop.orgId]);
      await t.pool.query("analyze base.cm__provider_events");
      const client = await t.pool.connect();
      try {
        await client.query("set enable_seqscan = off"); // the table is tiny here; this asks only whether an index can serve the predicate
        const { rows } = await client.query<{ "QUERY PLAN": string }>(`explain ${query.sql}`, query.params as unknown[]);
        assert.match(rows.map((r) => r["QUERY PLAN"]).join("\n"), /cm__provider_events_early_refund_ix/);
      } finally {
        await client.query("reset enable_seqscan");
        client.release();
      }
    });

    test("a failed delivery cannot overwrite an event another delivery already processed", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const event = completed(c);
      await deliver(app, shop.orgId, event);
      const [before] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
      assert.ok(before.processedAt);
      // The slower delivery rolled back and now records why, after the faster one committed.
      await withOrg(shop.orgId, () => keepFailedEvent(t.db, shop.orgId, { ...event, data: { object: { tampered: true } } } as unknown as typeof event, "database is unavailable"));
      const [after] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
      assert.deepEqual([after.lastError, after.processedAt?.getTime(), after.payload], [null, before.processedAt?.getTime(), before.payload]);
    });

    test("an order does not wait for an early refund another delivery holds: it skips it, and the refund is applied by its own retry", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      const early = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: "re_held", amount: 500, created: 1_800_000_100 }] }));
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, early)).status, 500); } finally { console.error = quiet; }

      const holder = await t.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from base.cm__provider_events where org_id = $1 and event_id = $2 for update", [shop.orgId, early.id]);
        const settled = deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
        const result = await Promise.race([settled.then((r) => r.status), new Promise<string>((r) => setTimeout(() => r("blocked"), 3000))]);
        assert.equal(result, 200, "settlement did not wait for the row the other delivery holds");
      } finally {
        await holder.query("rollback");
        holder.release();
      }
      assert.deepEqual([(await ordersOf())[0].financialStatus, (await ordersOf())[0].refundedMinor], ["paid", 0n]);
      assert.equal((await deliver(app, shop.orgId, early)).status, 200);
      assert.deepEqual([(await ordersOf())[0].financialStatus, (await ordersOf())[0].refundedMinor], ["partially_refunded", 500n]);
    });
  });

  describe("one Stripe account, several environments", () => {
    const here = { archway_env: "test", archway_host: "archway.test" };
    const eventCount = () => t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    const ignored = async (res: Response) => { assert.equal(res.status, 200); assert.deepEqual(await res.json(), { received: true, receipt: "ignored" }); };
    // A deliberate cutover (ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1): an event whose checkout is in this database is processed whatever its tag says.
    const migrating = () => testApp(t.db, { ...fakeDeps(stripe), allowEnvironmentMigration: true });
    const cutover = "; set ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1 for a deliberate cutover";
    const withTag = <T extends { metadata?: Record<string, string> }>(object: T, tag: Record<string, string>): T => ({ ...object, metadata: { ...object.metadata, ...tag } });
    let lines: { event?: string; reason?: string }[] = [];
    let restore = () => {};
    beforeEach(async () => {
      const { setLogSink } = await import("../ops/log.ts");
      lines = [];
      restore = setLogSink((line) => lines.push(JSON.parse(line)));
    });
    afterEach(() => restore());

    test("a session made by another environment is stored as ignored, with the reason, answered 200 and logged at warn, even when its checkout does not exist here", async () => {
      const local = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: "00000000-0000-4000-8000-0000000000aa", orgId: shop.orgId, sessionId: "cs_local", amountTotal: 100 }), { archway_env: "local", archway_host: "127.0.0.1:4318" }));
      await ignored(await deliver(app, shop.orgId, local));
      const [stored, ...more] = await eventCount();
      assert.equal(more.length, 0);
      assert.deepEqual([stored.eventId, stored.type, stored.lastError], [local.id, "checkout.session.completed", "ignored: event of environment local (this is test)" + cutover]);
      assert.ok(stored.processedAt, "marked processed, so nothing retries it");
      assert.deepEqual(await ordersOf(), []);
      assert.deepEqual(lines.filter((l) => l.event === "webhook.stripe.ignored").map((l) => [(l as { level?: string }).level, l.reason]), [["warn", "event of environment local (this is test)" + cutover]]);
    });

    test("a draft order's session, a subscription and an invoice made by another environment are stored as ignored when nothing here owns them", async () => {
      const preview = { archway_env: "preview", archway_host: "preview.archway.test" };
      const invoiceFor = (id: string, metadata: Record<string, string>) => ({ id, object: "invoice", billing_reason: "subscription_cycle", amount_paid: 500, currency: "usd", parent: { subscription_details: { subscription: "sub_preview", metadata } } });
      const events = [
        stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: "00000000-0000-4000-8000-0000000000ac", orgId: shop.orgId, sessionId: "cs_draft_preview", amountTotal: 500 }), { ...preview, draft_order_id: "00000000-0000-4000-8000-0000000000ad" })),
        stripeEvent("customer.subscription.updated", { id: "sub_preview", object: "subscription", status: "active", metadata: { org_id: shop.orgId, checkout_id: "00000000-0000-4000-8000-0000000000ae", ...preview } }),
        stripeEvent("invoice.paid", invoiceFor("in_preview", { org_id: shop.orgId, checkout_id: "00000000-0000-4000-8000-0000000000ae", ...preview })),
      ];
      for (const event of events) await ignored(await deliver(app, shop.orgId, event));
      assert.deepEqual((await eventCount()).map((e) => [e.type, e.lastError]).sort(), events.map((e) => [e.type, "ignored: event of environment preview (this is test)" + cutover]).sort());

      // The invoice's tag and checkout are on its subscription: one whose checkout is here is not ignored, it waits for its contract.
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const mine = stripeEvent("invoice.paid", invoiceFor("in_mine", { org_id: shop.orgId, checkout_id: c.checkout.id, ...preview }));
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(migrating(), shop.orgId, mine)).status, 500, "no contract yet, so Stripe retries it"); } finally { console.error = quiet; }
      const [kept] = (await eventCount()).filter((e) => e.eventId === mine.id);
      assert.equal(kept.processedAt, null);
      assert.match(kept.lastError ?? "", /no contract yet/);
    });

    test("the same environment on another host is stored as ignored when its checkout is not here", async () => {
      const other = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: "00000000-0000-4000-8000-0000000000ab", orgId: shop.orgId, sessionId: "cs_other_host", amountTotal: 100 }), { archway_env: "test", archway_host: "127.0.0.1:4618" }));
      await ignored(await deliver(app, shop.orgId, other));
      assert.deepEqual((await eventCount()).map((e) => [e.eventId, e.lastError?.startsWith("ignored: ")]), [[other.id, true]]);
    });

    test("M15: by default an event tagged for another environment is refused even when its checkout is in this database, and only a stub is kept; the migration flag lets it through", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const copy = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "copy@example.com" }), { archway_env: "preview", archway_host: "preview.archway.test" }));
      await ignored(await deliver(app, shop.orgId, copy));
      assert.deepEqual(await ordersOf(), [], "no order, no mail: the other deployment owns this payment");
      const [stored] = await eventCount();
      assert.match(stored.lastError ?? "", /ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1/);
      assert.equal(JSON.stringify(stored.payload).includes("copy@example.com"), false, "M5: the signed object is not kept");
      assert.deepEqual(Object.keys(stored.payload as object).sort(), ["body_not_stored", "created", "id", "livemode", "type"]);
      // the same event, with the flag: processed
      const other = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const moved = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: other.checkout.id, orgId: shop.orgId, sessionId: other.sessionId, amountTotal: Number(other.checkout.totalMinor), paymentIntent: "pi_test_mig" }), { archway_env: "preview", archway_host: "preview.archway.test" }));
      assert.equal(((await (await deliver(migrating(), shop.orgId, moved)).json()) as { receipt: string }).receipt, "processed");
      assert.equal((await ordersOf()).length, 1);
    });

    test("a paid session is never dropped for its host or environment tag: when its checkout is in this database it makes the order", async () => {
      // The public URL changed (a custom domain was added) while sessions were open: their tag names the old host.
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const moved = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) }), { archway_env: "test", archway_host: "old.archway.test" }));
      assert.deepEqual(await (await deliver(migrating(), shop.orgId, moved)).json(), { received: true, receipt: "processed" });
      const [order] = await ordersOf();
      assert.deepEqual([order.financialStatus, order.capturedMinor, order.attentionReason], ["paid", order.totalMinor, null]);
      assert.deepEqual(lines.filter((l) => l.event === "webhook.stripe.foreign_tag_processed").map((l) => l.reason), ["event of host old.archway.test (this is archway.test)"]);

      const c2 = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const renamed = stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: c2.checkout.id, orgId: shop.orgId, sessionId: c2.sessionId, amountTotal: Number(c2.checkout.totalMinor), paymentIntent: "pi_test_2" }), { archway_env: "preview", archway_host: "preview.archway.test" }));
      assert.equal(((await (await deliver(migrating(), shop.orgId, renamed)).json()) as { receipt: string }).receipt, "processed", "another environment's tag does not matter either");
      assert.equal((await ordersOf()).length, 2);
    });

    test("an event whose payment intent has an order here is processed whatever its tag says; one without is stored as ignored", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c));
      const foreign = { archway_env: "preview", archway_host: "preview.archway.test" };
      const mine = stripeEvent("charge.refunded", withTag(chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId, refunds: [{ id: "re_tagged", amount: 400 }] }), foreign));
      assert.equal(((await (await deliver(migrating(), shop.orgId, mine)).json()) as { receipt: string }).receipt, "processed");
      assert.equal((await ordersOf())[0].refundedMinor, 400n);
      const theirs = stripeEvent("charge.refunded", withTag(chargeObject({ paymentIntent: "pi_elsewhere", amountRefunded: 400, orgId: shop.orgId }), foreign));
      await ignored(await deliver(app, shop.orgId, theirs));
    });

    test("a refund tagged for another host that arrives before its order is kept for retry, not stored as ignored, when its checkout is here", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const stale = { archway_env: "test", archway_host: "old.archway.test", checkout_id: c.checkout.id };
      const early = stripeEvent("charge.refunded", withTag(chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId, refunds: [{ id: "re_stale", amount: 400 }] }), stale));
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(migrating(), shop.orgId, early)).status, 500, "no order yet, so Stripe retries it"); } finally { console.error = quiet; }
      const [kept] = await eventCount();
      assert.equal(kept.processedAt, null);
      await deliver(app, shop.orgId, completed(c));
      assert.equal((await ordersOf())[0].refundedMinor, 400n, "the order applied the kept refund");
    });

    test("charge and payment intent events of another environment are stored as ignored, so a refund of someone else's payment is not an error here", async () => {
      const foreign = { archway_env: "preview", archway_host: "preview.archway.test" };
      const charge = stripeEvent("charge.refunded", withTag(chargeObject({ paymentIntent: "pi_elsewhere", amountRefunded: 400, orgId: shop.orgId }), foreign));
      const intent = stripeEvent("payment_intent.succeeded", withTag({ id: "pi_elsewhere", metadata: { org_id: shop.orgId } }, foreign));
      await ignored(await deliver(app, shop.orgId, charge));
      await ignored(await deliver(app, shop.orgId, intent));
      assert.deepEqual((await eventCount()).map((e) => [e.type, e.processedAt !== null, e.lastError?.startsWith("ignored: ")]).sort(), [["charge.refunded", true, true], ["payment_intent.succeeded", true, true]]);
      assert.deepEqual(stripe.refundListCalls, [], "no Stripe call is spent on an event that is not ours");
    });

    test("an expired session of another environment whose checkout is here still gives its stock back; one whose checkout is not here releases nothing", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      const stray = { archway_env: "local", archway_host: "127.0.0.1:4318" };
      const elsewhere = stripeEvent("checkout.session.expired", withTag({ id: "cs_elsewhere", client_reference_id: "00000000-0000-4000-8000-0000000000ac", metadata: { org_id: shop.orgId, checkout_id: "00000000-0000-4000-8000-0000000000ac" } }, stray));
      await ignored(await deliver(app, shop.orgId, elsewhere));
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1);
      const here_ = stripeEvent("checkout.session.expired", withTag({ id: c.sessionId, client_reference_id: c.checkout.id, metadata: { org_id: shop.orgId, checkout_id: c.checkout.id } }, stray));
      assert.equal(((await (await deliver(migrating(), shop.orgId, here_)).json()) as { receipt: string }).receipt, "processed");
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    });

    test("events tagged for this environment and host are processed", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", withTag(sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) }), here)));
      assert.deepEqual(await res.json(), { received: true, receipt: "processed" });
      assert.equal((await ordersOf()).length, 1);
    });

    test("events with no archway tag keep today's behaviour (they are processed, or stored and ignored when they are not ours)", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const res = await deliver(app, shop.orgId, completed(c)); // sessionObject carries org and checkout metadata only
      assert.equal(((await res.json()) as { receipt: string }).receipt, "processed");
      assert.equal((await ordersOf()).length, 1);
    });

    test("the session this server asks Stripe for carries the tag the webhook then accepts", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(c.session.params.metadata, { org_id: shop.orgId, checkout_id: c.checkout.id, ...here });
      assert.deepEqual(c.session.params.payment_intent_data?.metadata, c.session.params.metadata);
      const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", { ...sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) }), metadata: c.session.params.metadata }));
      assert.equal(((await res.json()) as { receipt: string }).receipt, "processed");
    });
  });

  describe("refunds recorded under their Stripe ids", () => {
    const refundsOf = (orderId: string) => t.db.select().from(refunds).where(eq(refunds.orderId, orderId)).orderBy(asc(refunds.createdAt), asc(refunds.amountMinor));
    const charged = (amountRefunded: number, list?: { id: string; amount: number; created?: number; status?: string }[]) =>
      stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded, orgId: shop.orgId, refunds: list }));
    const paidOrder = async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 1500 captured
      await deliver(app, shop.orgId, completed(c));
      return (await ordersOf())[0];
    };
    let lines: { event?: string }[] = [];
    let restore = () => {};
    beforeEach(async () => {
      const { setLogSink } = await import("../ops/log.ts");
      lines = [];
      restore = setLogSink((line) => lines.push(JSON.parse(line)));
    });
    afterEach(() => restore());
    const logged = (event: string) => lines.filter((l) => l.event === event).length;

    test("an event without the refund list is completed from the Stripe API: each refund is recorded under its re_ id", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_two", amount: 1100, created: 1_800_000_200 }, { id: "re_one", amount: 400, created: 1_800_000_100, reason: "requested_by_customer" }]);
      await deliver(app, shop.orgId, charged(1500));
      assert.deepEqual(stripe.refundListCalls, ["ch_test_1"]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor, r.reason]), [["re_one", 400n, "requested_by_customer"], ["re_two", 1100n, null]]);
      const txns = (await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id))).filter((x) => x.kind === "refund");
      assert.deepEqual(txns.map((x) => x.stripeObjectId).sort(), ["re_one", "re_two"]);
      assert.equal(logged("refund.stand_in_id"), 0);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [1500n, "refunded", null]);
    });

    test("each refund's own event adds only its own refund, and the same event again adds nothing", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_one", amount: 400, created: 1_800_000_100 }]);
      const first = charged(400);
      await deliver(app, shop.orgId, first);
      stripe.refundsByCharge.get("ch_test_1")!.push({ id: "re_two", amount: 1100, created: 1_800_000_200 });
      await deliver(app, shop.orgId, charged(1500));
      await deliver(app, shop.orgId, first);
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.stripeRefundId), ["re_one", "re_two"]);
      assert.equal((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "refunds/create")))).length, 2);
    });

    test("a refund made after the event but before the list was fetched is recorded once, without a false alarm", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_one", amount: 400, created: 1_800_000_100 }, { id: "re_two", amount: 600, created: 1_800_000_150 }]);
      await deliver(app, shop.orgId, charged(400)); // the event knows only the first
      await deliver(app, shop.orgId, charged(1000)); // the second refund's own event
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor]), [["re_one", 400n], ["re_two", 600n]]);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.attentionReason], [1000n, null]);
    });

    test("failed and canceled refunds in the API list are kept as failed and do not count", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_ok", amount: 400, created: 1_800_000_100 }, { id: "re_failed", amount: 300, status: "failed" }, { id: "re_canceled", amount: 200, status: "canceled" }]);
      await deliver(app, shop.orgId, charged(400));
      assert.deepEqual((await refundsOf(order.id)).filter((r) => r.status === "succeeded").map((r) => r.stripeRefundId), ["re_ok"]);
      assert.deepEqual((await refundsOf(order.id)).filter((r) => r.status === "failed").map((r) => r.stripeRefundId).sort(), ["re_canceled", "re_failed"], "kept as failed");
      assert.equal((await ordersOf())[0].attentionReason, null);
    });

    test("when the API call fails the failure is logged and the event fails with it, so Stripe retries it; nothing is booked from the total", async () => {
      const order = await paidOrder();
      stripe.failListRefunds = true;
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, charged(400))).status, 500); } finally { console.error = quiet; }
      assert.deepEqual(await refundsOf(order.id), []);
      assert.equal(logged("webhook.stripe.refund_list_failed"), 1);
    });

    test("an event that already lists its refunds does not call the API", async () => {
      await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_inline", amount: 400 }]));
      assert.deepEqual(stripe.refundListCalls, []);
    });

    test("a charge of another org or app is not looked up", async () => {
      await paidOrder();
      await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_x", amountRefunded: 5, orgId: "11111111-1111-4111-8111-111111111111" })));
      assert.deepEqual(stripe.refundListCalls, []);
    });

    test("a refund that arrives before its order is stored with its refund list, and the order records it under the re_ id", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_early", amount: 400, created: 1_800_000_100 }]);
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, charged(400))).status, 500); } finally { console.error = quiet; }
      await deliver(app, shop.orgId, completed(c));
      const [order] = await ordersOf();
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor]), [["re_early", 400n]]);
    });

    test("money first recorded under the stand-in id is never counted again when the list arrives, and nothing is flagged", async () => {
      const order = await paidOrder();
      await seedStandIn(order, 400n);
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_late", amount: 400, created: 1_800_000_100 }]);
      await deliver(app, shop.orgId, charged(400));
      assert.deepEqual((await refundsOf(order.id)).filter((r) => r.status === "succeeded").map((r) => [r.stripeRefundId, r.amountMinor]), [["re_late", 400n]]);
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.attentionReason], [400n, null]);
    });
  });

  describe("refund statuses", () => {
    const refundsOf = (orderId: string) => t.db.select().from(refunds).where(eq(refunds.orderId, orderId)).orderBy(asc(refunds.createdAt), asc(refunds.amountMinor));
    const refundNotices = () => t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "refunds/create")));
    const charged = (amountRefunded: number, list: { id: string; amount: number; created?: number; status?: string }[]) =>
      stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded, orgId: shop.orgId, refunds: list }));
    const refundObject = (id: string, amount: number, status: string, paymentIntent: string | null = "pi_test_1") =>
      ({ id, object: "refund", amount, status, currency: "cad", payment_intent: paymentIntent, charge: "ch_test_1", created: 1_800_000_100, reason: null, metadata: {} });
    const paidOrder = async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]); // 1500 captured
      await deliver(app, shop.orgId, completed(c));
      return (await ordersOf())[0];
    };

    test("a pending refund is recorded as pending: it is not refunded money yet, and it is one refund created (Shopify's refunds/create, VFREF M3)", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_wait", amount: 400, status: "pending", created: 1_800_000_100 }]));
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [0n, "paid"]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_wait", "pending"]]);
      const bodies = await Promise.all((await refundNotices()).map((n) => withOrg(shop.orgId, () => renderPayload({ db: t.db, orgId: shop.orgId, topic: "refunds/create", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: n.createdAt }, n.payload as Record<string, unknown>))));
      assert.deepEqual(bodies.map((b) => (b as { transactions: { status: string }[] }).transactions.map((x) => x.status)), [["pending"]]);
      await deliver(app, shop.orgId, charged(400, [{ id: "re_wait", amount: 400, status: "requires_action", created: 1_800_000_100 }]));
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.status), ["pending"], "requires_action is still not money moved");
    });

    test("refund.updated moves a pending refund to succeeded once: the order counts it and one notice goes out, however often it is delivered", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_wait", amount: 400, status: "pending", created: 1_800_000_100 }]));
      for (const type of ["refund.updated", "charge.refund.updated", "refund.updated"]) {
        assert.equal((await deliver(app, shop.orgId, stripeEvent(type, refundObject("re_wait", 400, "succeeded")))).status, 200);
      }
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus, after.attentionReason], [400n, "partially_refunded", null]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_wait", "succeeded"]]);
      assert.deepEqual((await refundNotices()).map((n) => [(n.payload as Record<string, string>).amountMinor, (n.payload as Record<string, string>).refundedMinor]), [["400", "400"]]);
      const txns = (await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id))).filter((x) => x.kind === "refund");
      assert.deepEqual(txns.map((x) => x.status).sort(), ["pending", "succeeded"], "a new row for the change, none rewritten");
    });

    test("refund.failed on a pending refund never counts it and is not a second refund created", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_wait", amount: 400, status: "pending", created: 1_800_000_100 }]));
      await deliver(app, shop.orgId, stripeEvent("refund.failed", refundObject("re_wait", 400, "failed")));
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [0n, "paid"]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.status), ["failed"]);
      assert.equal((await refundNotices()).length, 1, "the refund was created while pending; its failure is not news to refunds/create");
    });

    test("a succeeded refund that the bank sends back is taken out of the refunded total; a stale snapshot before it changes nothing", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(1500, [{ id: "re_all", amount: 1500, created: 1_800_000_100 }]));
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await ordersOf())[0].financialStatus], [1500n, "refunded"]);
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_all", 1500, "requires_action"))); // an older state, delivered late
      let [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [1500n, "refunded"], "a refund does not go back to pending");
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_all", 1500, "failed")));
      [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [0n, "paid"]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.status), ["failed"]);
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_all", 1500, "succeeded"))); // failed is final: a stale success does not bring it back
      [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, (await refundsOf(order.id)).map((r) => r.status)], [0n, ["failed"]]);
      assert.equal((await refundNotices()).length, 1, "one notice, sent when it first succeeded");
    });

    test("a stale pending snapshot of a succeeded refund lowers nothing and sends no second notice, however the snapshots interleave", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_s", amount: 400, status: "pending", created: 1_800_000_100 }]));
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_s", 400, "succeeded")));
      await deliver(app, shop.orgId, charged(400, [{ id: "re_s", amount: 400, status: "pending", created: 1_800_000_100 }])); // a delayed snapshot from before the success
      await deliver(app, shop.orgId, stripeEvent("charge.refund.updated", refundObject("re_s", 400, "pending")));
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_s", 400, "succeeded"))); // and the success once more
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [400n, "partially_refunded"]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.status), ["succeeded"]);
      assert.equal((await refundNotices()).length, 1);
      const txns = (await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id))).filter((x) => x.kind === "refund");
      assert.deepEqual(txns.map((x) => x.status).sort(), ["pending", "succeeded"], "no pending row after the success");
    });

    test("a failed refund does not hide a new refund of the same amount when the refund list cannot be read: the event is kept, then recorded", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_a", amount: 400, status: "pending", created: 1_800_000_100 }]));
      await deliver(app, shop.orgId, stripeEvent("refund.failed", refundObject("re_a", 400, "failed")));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_a", "failed"]]);

      // Refund B succeeded for the same amount. Its charge.refunded carries only the total, and the list call fails.
      stripe.failListRefunds = true;
      const quiet = console.error;
      console.error = () => {};
      try { assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId })))).status, 500, "not acknowledged"); } finally { console.error = quiet; }
      const kept = (await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.refunded")))).filter((e) => e.processedAt === null);
      assert.equal(kept.length, 1, "the event stays retryable");
      assert.equal((await ordersOf())[0].refundedMinor, 0n);

      stripe.failListRefunds = false;
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_a", amount: 400, status: "failed", created: 1_800_000_100 }, { id: "re_b", amount: 400, created: 1_800_000_200 }]);
      assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId })))).status, 200, "Stripe's retry");
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_a", "failed"], ["re_b", "succeeded"]]);
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await refundNotices()).length], [400n, 2], "re_a was created (pending) and re_b");
    });

    test("a charge event with no refund list is never acknowledged, even when the books already show that total: the refund behind it may have failed since", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_a", amount: 400, created: 1_800_000_100 }])); // A succeeded (its failure event is still on the way)
      stripe.failListRefunds = true;
      const quiet = console.error;
      console.error = () => {};
      // Refund B, made after A failed in Stripe, has the same total as A. Its event arrives first and the list call fails.
      try { assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId })))).status, 500); } finally { console.error = quiet; }
      await deliver(app, shop.orgId, stripeEvent("refund.failed", refundObject("re_a", 400, "failed")));
      assert.equal((await ordersOf())[0].refundedMinor, 0n);

      stripe.failListRefunds = false;
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_a", amount: 400, status: "failed", created: 1_800_000_100 }, { id: "re_b", amount: 400, created: 1_800_000_200 }]);
      assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId })))).status, 200, "Stripe's retry");
      assert.deepEqual([(await ordersOf())[0].refundedMinor, (await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort()], [400n, [["re_a", "failed"], ["re_b", "succeeded"]]]);
    });

    const quietly = async <T>(run: () => Promise<T>) => { const keep = console.error; console.error = () => {}; try { return await run(); } finally { console.error = keep; } };
    /** A `charge.refunded` whose embedded list is only the first page: `has_more` says Stripe holds more. */
    const firstPage = (amountRefunded: number, data: { id: string; amount: number; status?: string; created?: number }[]) =>
      stripeEvent("charge.refunded", { ...chargeObject({ paymentIntent: "pi_test_1", amountRefunded, orgId: shop.orgId }), refunds: { object: "list", has_more: true, data } });

    test("an embedded refund list that says has_more is not complete: the rest is fetched from Stripe and every refund is recorded", async () => {
      const order = await paidOrder();
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_1", amount: 400, created: 1_800_000_100 }, { id: "re_2", amount: 600, created: 1_800_000_200 }]);
      assert.equal((await deliver(app, shop.orgId, firstPage(1000, [{ id: "re_2", amount: 600, created: 1_800_000_200 }]))).status, 200);
      assert.deepEqual(stripe.refundListCalls, ["ch_test_1"], "the embedded page was not trusted");
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_1", "succeeded"], ["re_2", "succeeded"]]);
      assert.equal((await ordersOf())[0].refundedMinor, 1000n);
    });

    test("a partial embedded list is never acknowledged when the full list cannot be fetched, even if its refunds add up to the charge's total", async () => {
      const order = await paidOrder();
      // The refund on the next page failed, so the total matches the first page: only the missing list could tell that apart from a complete one.
      stripe.failListRefunds = true;
      const res = await quietly(() => deliver(app, shop.orgId, firstPage(400, [{ id: "re_1", amount: 400, created: 1_800_000_100 }])));
      assert.equal(res.status, 500, "not acknowledged");
      const kept = (await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.refunded")))).filter((e) => e.processedAt === null);
      assert.equal(kept.length, 1, "kept for Stripe's retry");
      assert.deepEqual(await refundsOf(order.id), []);

      stripe.failListRefunds = false;
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_1", amount: 400, created: 1_800_000_100 }, { id: "re_0", amount: 300, status: "failed", created: 1_800_000_050 }]);
      assert.equal((await deliver(app, shop.orgId, firstPage(400, [{ id: "re_1", amount: 400, created: 1_800_000_100 }]))).status, 200, "Stripe's retry");
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_0", "failed"], ["re_1", "succeeded"]]);
    });

    test("the invariants name a live total: stand-in refund row, and not a retired one", async () => {
      const order = await paidOrder();
      await seedStandIn(order, 400n);
      const names = async () => formatViolations(await invariants()).split("\n").filter((line) => line.includes("standin") || line.includes("stand_in"));
      assert.equal((await names()).length, 1, "the stand-in is live money nobody can name");
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_real", amount: 400, created: 1_800_000_100 }]);
      await deliver(app, shop.orgId, charged(400, [{ id: "re_real", amount: 400, created: 1_800_000_100 }]));
      assert.deepEqual(await names(), [], "a complete list retired it");
    });

    test("a refund first seen as failed or canceled is kept as failed, so a delayed success snapshot cannot recreate it", async () => {
      // Only what this test adds: other tests in this file leave orders on hold on purpose (an underpaid settlement), and their lines say "refunded".
      const before = new Set(formatViolations(await invariants()).split("\n"));
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(0, [{ id: "re_dead", amount: 400, status: "failed", created: 1_800_000_100 }, { id: "re_gone", amount: 200, status: "canceled", created: 1_800_000_110 }]));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]).sort(), [["re_dead", "failed"], ["re_gone", "failed"]]);
      assert.deepEqual((await refundNotices()).length, 0);
      assert.equal((await ordersOf())[0].refundedMinor, 0n);

      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_dead", 400, "succeeded"))); // a snapshot from before it failed
      await deliver(app, shop.orgId, charged(200, [{ id: "re_gone", amount: 200, status: "succeeded", created: 1_800_000_110 }]));
      const [after] = await ordersOf();
      assert.deepEqual([after.refundedMinor, after.financialStatus], [0n, "paid"], "nothing is refunded");
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.status), ["failed", "failed"]);
      assert.deepEqual((await refundNotices()).length, 0, "and the shopper is told nothing");
      const added = formatViolations(await invariants()).split("\n").filter((line) => line.includes("refund") && !before.has(line));
      assert.deepEqual(added, []);
    });

    test("a refund is told to the shopper once per Stripe refund id: the database refuses a second notice with the same id", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(400, [{ id: "re_once", amount: 400, created: 1_800_000_100 }]));
      const [notice] = await refundNotices();
      assert.equal((notice.payload as Record<string, string>).stripeRefundId, "re_once");
      await assert.rejects(t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "refunds/create", payload: { ...(notice.payload as object), refundedMinor: "999" } }), (e) => pgError(e)?.code === "23505");
      assert.equal((await refundNotices()).length, 1);
      assert.equal(order.id, (await ordersOf())[0].id);
    });

    test("every state a refund passes through leaves the money invariants holding", async () => {
      const before = new Set(formatViolations(await invariants()).split("\n"));
      const order = await paidOrder();
      await seedStandIn(order, 300n);
      await deliver(app, shop.orgId, charged(500, [{ id: "re_a", amount: 300, created: 1_800_000_100 }, { id: "re_b", amount: 200, status: "pending", created: 1_800_000_200 }]));
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_b", 200, "succeeded")));
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_a", 300, "failed")));
      const [after] = await ordersOf();
      assert.equal(after.refundedMinor, 200n);
      assert.equal((await refundsOf(order.id)).length, 3);
      const added = formatViolations(await invariants()).split("\n").filter((line) => line && !before.has(line));
      assert.deepEqual(added, []);
    });

    test("refunds not yet succeeded still count against what was captured", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, charged(1500, [{ id: "re_big", amount: 1500, status: "pending", created: 1_800_000_100 }]));
      await deliver(app, shop.orgId, charged(1600, [{ id: "re_big", amount: 1500, status: "pending", created: 1_800_000_100 }, { id: "re_more", amount: 100, created: 1_800_000_200 }]));
      assert.deepEqual((await refundsOf(order.id)).map((r) => r.stripeRefundId), ["re_big"]);
      assert.match((await ordersOf())[0].attentionReason ?? "", /refunded 1600 but only 1500 was captured/);
    });

    test("refund.updated for a refund the order has not seen records it; the charge's own event then adds nothing", async () => {
      const order = await paidOrder();
      await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_first", 400, "succeeded")));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.amountMinor, r.status]), [["re_first", 400n, "succeeded"]]);
      await deliver(app, shop.orgId, charged(400, [{ id: "re_first", amount: 400, created: 1_800_000_100 }]));
      assert.equal((await refundsOf(order.id)).length, 1);
      assert.equal((await refundNotices()).length, 1);
      assert.equal((await ordersOf())[0].refundedMinor, 400n);
    });

    test("a refund of a payment intent with no order here is skipped, not failed; a failed refund nobody recorded is kept as failed", async () => {
      const order = await paidOrder();
      stripe.listCharges = (async function* () { yield { id: "ch_elsewhere", metadata: { org_id: "11111111-1111-4111-8111-111111111111", checkout_id: "11111111-1111-4111-8111-222222222222" } } as never; }) as never;
      const res = await deliver(app, shop.orgId, stripeEvent("refund.updated", refundObject("re_elsewhere", 400, "succeeded", "pi_elsewhere")));
      assert.deepEqual(await res.json(), { received: true, receipt: "ignored" });
      await deliver(app, shop.orgId, stripeEvent("refund.failed", refundObject("re_never_seen", 400, "failed")));
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_never_seen", "failed"]], "kept, so a late success cannot recreate it");
    });

    test("a refund event for an order that does not exist yet waits while its charge.refunded is kept, and is applied on retry", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const quiet = console.error;
      console.error = () => {};
      try {
        assert.equal((await deliver(app, shop.orgId, charged(400, [{ id: "re_wait", amount: 400, status: "pending", created: 1_800_000_100 }]))).status, 500);
        const update = stripeEvent("refund.updated", refundObject("re_wait", 400, "succeeded"));
        assert.equal((await deliver(app, shop.orgId, update)).status, 500, "this one waits too");
        await deliver(app, shop.orgId, completed(c));
        assert.equal((await deliver(app, shop.orgId, update)).status, 200);
      } finally { console.error = quiet; }
      const [order] = await ordersOf();
      assert.deepEqual([order.refundedMinor, order.attentionReason], [400n, null]);
      assert.deepEqual((await refundsOf(order.id)).map((r) => [r.stripeRefundId, r.status]), [["re_wait", "succeeded"]]);
    });
  });

  describe("refund events ahead of their order", () => {
    const refundObject = (id: string, amount: number, status: string, paymentIntent = "pi_test_1") =>
      ({ id, object: "refund", amount, status, currency: "cad", payment_intent: paymentIntent, charge: "ch_test_1", created: 1_800_000_100, reason: null, metadata: {} });
    const quietly = async <T>(run: () => Promise<T>) => { const keep = console.error; console.error = () => {}; try { return await run(); } finally { console.error = keep; } };
    const chargeOf = (orgId: string, checkoutId?: string) => async function* () { yield { id: "ch_test_1", metadata: { org_id: orgId, ...(checkoutId ? { checkout_id: checkoutId } : {}) } } as never; };
    const eventRow = async (id: string) => (await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, id))))[0];

    test("a refund's own event for a payment of ours is kept unprocessed until its order exists, and the order then applies it", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.listCharges = chargeOf(shop.orgId, c.checkout.id) as never;
      const update = stripeEvent("refund.updated", refundObject("re_ahead", 400, "succeeded"));
      assert.equal((await quietly(() => deliver(app, shop.orgId, update))).status, 500, "Stripe is told to retry");
      const kept = await eventRow(update.id);
      assert.equal(kept.processedAt, null);
      assert.match(kept.lastError ?? "", /no order yet/);

      await deliver(app, shop.orgId, completed(c)); // Stripe has stopped retrying; the order finds the event itself
      const [order] = await ordersOf();
      assert.deepEqual([order.refundedMinor, order.financialStatus, order.attentionReason], [400n, "partially_refunded", null]);
      assert.ok((await eventRow(update.id)).processedAt);
      assert.deepEqual((await t.db.select().from(refunds).where(eq(refunds.orderId, order.id))).map((r) => [r.stripeRefundId, r.status]), [["re_ahead", "succeeded"]]);
      assert.equal((await deliver(app, shop.orgId, update)).status, 200, "and Stripe's own retry is a duplicate");
    });

    test("when whose payment it is cannot be told, the event waits like one of ours; a payment of another app is skipped and done", async () => {
      stripe.listCharges = async function* () { throw new Error("stripe is down"); } as never;
      const unknown = stripeEvent("refund.failed", refundObject("re_unknown", 400, "failed", "pi_nobody_knows"));
      assert.equal((await quietly(() => deliver(app, shop.orgId, unknown))).status, 500);
      assert.equal((await eventRow(unknown.id)).processedAt, null);

      stripe.listCharges = chargeOf("11111111-1111-4111-8111-111111111111", "11111111-1111-4111-8111-222222222222") as never; // another org's charge
      assert.equal((await deliver(app, shop.orgId, unknown)).status, 200);
      const resolved = await eventRow(unknown.id);
      assert.ok(resolved.processedAt);
      assert.equal((resolved.payload as { body_not_stored?: boolean }).body_not_stored, true);

      const theirs = stripeEvent("refund.updated", refundObject("re_theirs", 400, "succeeded", "pi_theirs"));
      assert.deepEqual(await (await deliver(app, shop.orgId, theirs)).json(), { received: true, receipt: "ignored" });
      const foreign = await eventRow(theirs.id);
      assert.ok(foreign.processedAt);
      assert.equal((foreign.payload as { body_not_stored?: boolean }).body_not_stored, true);

      // Another environment of this app that uses the same org id: the charge names this org, but its checkout is not in this database.
      stripe.listCharges = chargeOf(shop.orgId, "11111111-1111-4111-8111-333333333333") as never;
      const otherEnv = stripeEvent("refund.updated", refundObject("re_other_env", 400, "succeeded", "pi_other_env"));
      assert.deepEqual(await (await deliver(app, shop.orgId, otherEnv)).json(), { received: true, receipt: "ignored" });
      assert.ok((await eventRow(otherEnv.id)).processedAt, "skipped, not kept for ever");
    });

    test("a kept refund event that cannot be applied yet does not stop the order from being made, and is applied by its own retry", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      stripe.failListRefunds = true;
      const early = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_test_1", amountRefunded: 400, orgId: shop.orgId })); // no list, and none can be fetched
      assert.equal((await quietly(() => deliver(app, shop.orgId, early))).status, 500);
      assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200, "the order is made");
      let [order] = await ordersOf();
      assert.deepEqual([order.financialStatus, order.capturedMinor, order.refundedMinor], ["paid", order.totalMinor, 0n]);
      assert.equal((await eventRow(early.id)).processedAt, null, "the refund waits for its own delivery");

      stripe.failListRefunds = false;
      stripe.refundsByCharge.set("ch_test_1", [{ id: "re_after", amount: 400, created: 1_800_000_100 }]);
      assert.equal((await deliver(app, shop.orgId, early)).status, 200);
      [order] = await ordersOf();
      assert.equal(order.refundedMinor, 400n);
    });
  });

  test("the database refuses a refund above captured and a total that does not add up", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(c));
    const [order] = await ordersOf();
    await assert.rejects(t.db.update(orders).set({ refundedMinor: order.capturedMinor + 1n }).where(eq(orders.id, order.id)), (e) => pgError(e)?.code === "23514");
    await assert.rejects(t.db.update(orders).set({ totalMinor: order.totalMinor + 1n }).where(eq(orders.id, order.id)), (e) => pgError(e)?.code === "23514");
    await assert.rejects(t.db.update(paymentTransactions).set({ amountMinor: 1n }).where(eq(paymentTransactions.orderId, order.id)), (e) => pgError(e)?.code === "23514");
  });

  test("a 100%-off order is paid and writes no transaction", async () => {
    // A cart that totals zero is placed by Archway itself, with no Stripe session (src/checkout/free.ts), through the same order code a paid session runs.
    await t.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, shop.orgId));
    await t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [shop.orgId]);
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "free@example.com");
    const review = await shopRequest(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const placed = await withOrg(shop.orgId, () => app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    }));
    assert.equal(placed.status, 303);
    const [order] = await ordersOf();
    assert.deepEqual([order.totalMinor, order.discountMinor, order.capturedMinor, order.financialStatus, order.attentionReason, order.stripePaymentIntentId], [0n, 1000n, 0n, "paid", null, null]);
    assert.deepEqual(await transactionsOf(order.id), []);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).committed, 1);
    const paidRows = (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/paid")))).filter((r) => (r.payload as { id: number }).id === Number(order.legacyId));
    assert.equal(paidRows.length, 1, "an order with nothing to pay is paid when it is made, and says so once");
  });

  test("an order whose holds were already swept is still recorded, with the problem flagged", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    await t.db.update(checkouts).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(checkouts.id, c.checkout.id));
    await sweepExpiredCheckouts(t.db, { stripe, paymentsShop: shop.orgId }); // a checkout with a session is only swept once Stripe says its session is over
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    await deliver(app, shop.orgId, completed(c));
    const [order] = await ordersOf();
    assert.equal(order.financialStatus, "paid");
    const level = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.deepEqual([level.reserved, level.committed], [0, 1], "the stock was still free, so it is committed straight from on-hand");
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);
  });

  describe("an order made from a session that arrives after the cart moved on", () => {
    const waitingOnALock = async () => {
      for (let i = 0; i < 60; i++) {
        const { rows } = await t.pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
        if (rows[0].n > 0) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("nothing waited for a lock");
    };

    test("an order takes the cart row before the checkout row, so a shopper reloading checkout cannot deadlock it", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const shopper = await t.pool.connect();
      try {
        await shopper.query("begin");
        // What startCheckout does on a reload: the cart first, then its checkout.
        await shopper.query("select 1 from base.cm__carts where org_id = $1 and id = $2 for update", [shop.orgId, c.cart.id]);
        const webhook = deliver(app, shop.orgId, completed(c));
        await waitingOnALock();
        await shopper.query("select 1 from base.cm__checkouts where org_id = $1 and id = $2 for update", [shop.orgId, c.checkout.id]); // a deadlock error here is the bug
        await shopper.query("commit");
        assert.equal((await webhook).status, 200);
      } finally {
        await shopper.query("rollback").catch(() => {});
        shopper.release();
      }
      assert.equal((await ordersOf()).length, 1);
    });

    test("a late order and a normal order of two carts that share stock take no shop row, so they cannot deadlock: the late one goes through while the other is parked", async () => {
      // Cart A: its first checkout expired, the shopper started again (a second open checkout holds one unit), and then the first session was paid.
      const a = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, a.checkout.id));
      await shopRequest(`/checkout/${a.cart.token}?key=${a.cart.key}`);
      // Cart B: an ordinary open checkout that holds a unit of the same variant.
      const b = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      const known = "known.shopper@example.com";
      const waiting = async (n: number) => {
        for (let i = 0; i < 100; i++) {
          const { rows } = await t.pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
          if (rows[0].n >= n) return;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`fewer than ${n} sessions waited for a lock`);
      };
      const holder = await t.pool.connect();
      try {
        await holder.query("begin");
        // The buyer's row is taken before anything an order shares (src/customer/holders.ts), so an existing customer's row cannot park B. A new customer's insert can: another session
        // has inserted the same address and not committed (the unique index makes B wait), and B has not reached the stock.
        await holder.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, gen_random_uuid(), 9000000001, $2)", [shop.orgId, known]);
        // B stops at its order's customer. Before db/0808 it held the shop row there, and A (late) took the shared stock row and waited for the shop row: a
        // deadlock once B went on. Now each took its numbers before its transaction (src/db/shop-counters.ts): A goes through while B waits.
        const normal = deliver(app, shop.orgId, completed(b, { email: known }));
        await waiting(1);
        const late = await deliver(app, shop.orgId, completed(a, { email: "late.shopper@example.com", paymentIntent: "pi_test_late" }));
        assert.equal(late.status, 200);
        await holder.query("rollback"); // B goes on to the shared stock row.
        const quiet = console.error;
        console.error = () => {};
        try { assert.equal((await normal).status, 200); } finally { console.error = quiet; }
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      const failures = await t.db.select({ reason: providerEvents.lastError }).from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), sql`${providerEvents.lastError} is not null`));
      assert.deepEqual(failures.map((f) => f.reason), [], "neither webhook failed (a deadlock aborts one of them)");
      assert.equal((await ordersOf()).length, 2);
    });

    test("an expired session also takes the cart row first", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const shopper = await t.pool.connect();
      try {
        await shopper.query("begin");
        await shopper.query("select 1 from base.cm__carts where org_id = $1 and id = $2 for update", [shop.orgId, c.cart.id]);
        const webhook = deliver(app, shop.orgId, stripeEvent("checkout.session.expired", { id: c.sessionId, client_reference_id: c.checkout.id, metadata: { org_id: shop.orgId, checkout_id: c.checkout.id } }));
        await waitingOnALock();
        await shopper.query("select 1 from base.cm__checkouts where org_id = $1 and id = $2 for update", [shop.orgId, c.checkout.id]);
        await shopper.query("commit");
        assert.equal((await webhook).status, 200);
      } finally {
        await shopper.query("rollback").catch(() => {});
        shopper.release();
      }
    });

    /** A cart whose first checkout expired (the order is late) and whose second checkout is open with a session and holds stock and a discount use. */
    const lateAndNewer = async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, c.checkout.id)); // expired before the payment arrived
      const res = await shopRequest(`/checkout/${c.cart.token}?key=${c.cart.key}`);
      assert.ok([200, 303].includes(res.status));
      const [newer] = await t.db.select().from(checkouts).where(and(eq(checkouts.cartId, c.cart.id), eq(checkouts.status, "open")));
      assert.ok(newer?.stripeSessionId, "the shopper started again, so the cart has a second open checkout and session");
      return { c, newer };
    };
    const checkoutOf = async (id: string) => (await t.db.select().from(checkouts).where(eq(checkouts.id, id)))[0];

    test("a late payment marks the newer open checkout for closure and ends its Stripe session at once; the hold goes when Stripe confirms", async () => {
      const { c, newer } = await lateAndNewer();
      const down = stripe.expireSession.bind(stripe);
      stripe.expireSession = async () => { throw new Error("stripe is down"); };
      await deliver(app, shop.orgId, completed(c));

      // Stripe could not be reached: the checkout is marked and still holds everything, so nothing was given away that a payment could still need.
      const marked = await checkoutOf(newer.id);
      assert.deepEqual([marked.status, marked.closeRequestedAt !== null], ["open", true]);
      let level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.reserved, level.committed], [1, 1], "the newer checkout still holds its unit; the order took its own");
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 2, "the use of the order and the use the newer checkout still holds");
      assert.equal(stripe.sessions.get(newer.stripeSessionId!)!.status, "open");
      assert.equal((await ordersOf()).length, 1);

      // Stripe confirms the session is over (its expired event): only now is the hold given back.
      stripe.expireSession = down;
      await stripe.expireSession(newer.stripeSessionId!);
      await deliver(app, shop.orgId, stripeEvent("checkout.session.expired", { id: newer.stripeSessionId, client_reference_id: newer.id, metadata: { org_id: shop.orgId, checkout_id: newer.id } }));
      assert.equal((await checkoutOf(newer.id)).status, "expired");
      level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.reserved, level.committed], [0, 1]);
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1, "one use for the order, none for the closed checkout");
    });

    test("when Stripe can be reached the newer session is expired right after the order commits, and the hold is given back with it", async () => {
      const { c, newer } = await lateAndNewer();
      await deliver(app, shop.orgId, completed(c));
      assert.equal(stripe.sessions.get(newer.stripeSessionId!)!.status, "expired", "the second tab can no longer pay");
      const rows = await t.db.select().from(checkouts).where(eq(checkouts.cartId, c.cart.id));
      assert.deepEqual(rows.map((r) => r.status).sort(), ["completed", "expired"], "no open checkout is left on a paid cart");
      const level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.reserved, level.committed], [0, 1], "the newer checkout's hold is given back; the order took its own");
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);
    });

    /**
     * The cart's first checkout expired before its payment arrived, and the shopper started again: checkout B has its row, its hold and no Stripe
     * session yet, because `createSession` is still running. Returns B's request (still pending), a way to let Stripe answer, and the first checkout.
     */
    const inFlightSibling = async (ctx: TestContext) => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, c.checkout.id));
      let answer!: () => void;
      const gate = new Promise<void>((resolve) => { answer = resolve; });
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => { entered = resolve; });
      const create = stripe.createSession.bind(stripe);
      stripe.createSession = async (params, key) => { entered(); await gate; return create(params, key); };
      const request = shopRequest(`/checkout/${c.cart.token}?key=${c.cart.key}`);
      ctx.after(() => { answer(); });
      await waitForBarrier(inside, request, "sibling checkout createSession");
      const [b] = await t.db.select().from(checkouts).where(and(eq(checkouts.cartId, c.cart.id), eq(checkouts.status, "open")));
      assert.equal(b.stripeSessionId, null, "B is mid-flight: its row exists and holds stock, and it has no session id yet");
      return { c, b, request, answer };
    };
    const SECRET = /_secret_/;

    test("a checkout whose Stripe session is still being made when the cart is paid never gets a payable session", async (ctx) => {
      const { c, b, request, answer } = await inFlightSibling(ctx);
      await deliver(app, shop.orgId, completed(c)); // the cart is paid; B has no session id, so the closer cannot reach it
      answer();
      const res = await request;
      const body = await res.text();
      assert.equal(res.status, 409);
      assert.match(body, /already been paid/);
      assert.doesNotMatch(body, SECRET, "no client secret");
      assert.equal(res.headers.get("location"), null);
      const session = [...stripe.sessions.values()].at(-1)!;
      assert.equal(session.status, "expired", "the session Stripe made is ended at once");
      assert.equal((await checkoutOf(b.id)).status, "expired", "and B's hold is given back once Stripe confirms");
      const level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.reserved, level.committed], [0, 1]);
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);
    });

    test("the same, when Stripe cannot end the session: nothing payable is returned, B stays marked with its id stored and keeps its hold for the sweeper", async (ctx) => {
      const { c, b, request, answer } = await inFlightSibling(ctx);
      await deliver(app, shop.orgId, completed(c));
      stripe.expireSession = async () => { throw new Error("stripe is down"); };
      stripe.failRetrieve = true;
      answer();
      const res = await request;
      assert.doesNotMatch(await res.text(), SECRET);
      assert.equal(res.status, 409);
      const row = await checkoutOf(b.id);
      assert.deepEqual([row.status, row.closeRequestedAt !== null, row.stripeSessionId !== null], ["open", true, true], "the id is stored, so the sweeper and the expired event can finish the job");
      assert.deepEqual([(await levelOf(t.db, shop.orgId, shop.A.id)).reserved], [1]);
    });

    test("the already-paid answer waits at most the short closing budget for Stripe, however slow Stripe is, and leaves the mark for the sweeper", async (ctx) => {
      const { c, b, request, answer } = await inFlightSibling(ctx);
      await deliver(app, shop.orgId, completed(c));
      // A Stripe that never answers: like stripe-node, a call with a timeout gives up after it, and one without waits (here: 8 s).
      const calls: (number | undefined)[] = [];
      const hang = (o?: { timeoutMs?: number }) => { calls.push(o?.timeoutMs); return new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), o?.timeoutMs ?? 8_000)); };
      stripe.expireSession = (_id: string, o?: { timeoutMs?: number }) => hang(o);
      stripe.retrieveSession = (_id: string, o?: { timeoutMs?: number }) => hang(o);
      answer();
      const started = Date.now();
      const res = await request;
      const waited = Date.now() - started;
      assert.equal(res.status, 409);
      assert.match(await res.text(), /already been paid/);
      assert.ok(waited < 4_500, `the shopper waited ${waited} ms for Stripe`);
      assert.ok(calls.length > 0 && calls.every((ms) => ms !== undefined && ms <= CLOSE_BUDGET_MS), `every Stripe call is bounded by the budget: ${JSON.stringify(calls)}`);
      const row = await checkoutOf(b.id);
      assert.deepEqual([row.status, row.closeRequestedAt !== null, row.stripeSessionId !== null], ["open", true, true], "the mark and id stay, so the sweeper retries");
    });

    test("a checkout whose session is made before the cart is paid is still closed by the payment, as before", async (ctx) => {
      const { c, b, request, answer } = await inFlightSibling(ctx);
      answer();
      assert.match(await (await request).text(), SECRET, "nothing was paid yet: B's page is payable");
      await deliver(app, shop.orgId, completed(c));
      assert.equal((await checkoutOf(b.id)).status, "expired");
    });

    test("a payment that is still processing does not displace a newer checkout; its success does", async () => {
      const { c, newer } = await lateAndNewer();
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      let row = await checkoutOf(newer.id);
      assert.deepEqual([row.status, row.closeRequestedAt, stripe.sessions.get(newer.stripeSessionId!)!.status], ["open", null, "open"], "nothing was paid yet, so the other session stays payable");
      assert.deepEqual([(await levelOf(t.db, shop.orgId, shop.A.id)).reserved], [1]);

      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
      row = await checkoutOf(newer.id);
      assert.equal(row.status, "expired", "the payment went through, so the cart is paid and the other session is ended");
      assert.equal(stripe.sessions.get(newer.stripeSessionId!)!.status, "expired");
      assert.deepEqual([(await levelOf(t.db, shop.orgId, shop.A.id)).reserved], [0]);
    });

    test("a processing payment that then fails leaves the cart checking out with the newer checkout, and the stock and money invariants hold", async () => {
      const before = new Set(formatViolations(await invariants()).split("\n"));
      const { c, newer } = await lateAndNewer();
      const added = async () => formatViolations(await invariants()).split("\n").filter((line) => line && !before.has(line));
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      assert.deepEqual(await added(), [], "a completed cart whose order is still processing may keep an open checkout");
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
      const [cart] = await t.db.select().from(carts).where(eq(carts.id, c.cart.id));
      assert.deepEqual([cart.status, (await checkoutOf(newer.id)).status], ["checking_out", "open"]);
      assert.deepEqual(await added(), []);
    });

    test("both sessions complete before either is closed: the second order is held and flagged for a refund, never silently paid", async () => {
      const { c, newer } = await lateAndNewer();
      stripe.complete(newer.stripeSessionId!); // the shopper paid the second tab before the expire call
      await deliver(app, shop.orgId, completed(c));
      let row = await checkoutOf(newer.id);
      assert.deepEqual([row.status, row.closeRequestedAt !== null], ["open", true], "Stripe refused to expire a paid session, so the hold stays for the payment that is coming");
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: newer.id, orgId: shop.orgId, sessionId: newer.stripeSessionId!, amountTotal: Number(newer.totalMinor), paymentIntent: "pi_test_2" })));
      const all = await ordersOf();
      assert.equal(all.length, 2);
      assert.equal(all[0].holdReason, null);
      assert.match(all[1].holdReason ?? "", /already paid by order #1001.*one of the two needs a refund/);
      assert.match(all[1].attentionReason ?? "", /order #1001/);
      assert.equal(all[1].capturedMinor, all[1].totalMinor, "the money is recorded as it was taken");
      row = await checkoutOf(newer.id);
      assert.equal(row.status, "completed");
      const level = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([level.reserved, level.committed], [0, 2], "both orders hold their own unit");
    });

    test("a second payment that arrives while the first order is still processing is held, and says the first may yet fail", async () => {
      const { c, newer } = await lateAndNewer();
      stripe.complete(newer.stripeSessionId!);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: newer.id, orgId: shop.orgId, sessionId: newer.stripeSessionId!, amountTotal: Number(newer.totalMinor), paymentIntent: "pi_test_2" })));
      const [first, second] = await ordersOf();
      assert.equal(first.financialStatus, "pending");
      assert.match(second.holdReason ?? "", /order #1001, whose payment is still processing/);
    });

    test("a second payment for a cart that is already paid is held and flagged for a refund", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, c.checkout.id));
      await shopRequest(`/checkout/${c.cart.token}?key=${c.cart.key}`);
      const [newer] = await t.db.select().from(checkouts).where(and(eq(checkouts.cartId, c.cart.id), eq(checkouts.status, "open")));
      await deliver(app, shop.orgId, completed(c));
      // The shopper had paid the second session too; its checkout was released with the cart, but the payment is real.
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: newer.id, orgId: shop.orgId, sessionId: newer.stripeSessionId!, amountTotal: Number(newer.totalMinor), paymentIntent: "pi_test_2" })));
      const all = await ordersOf();
      assert.equal(all.length, 2);
      assert.equal(all[0].holdReason, null);
      assert.match(all[1].holdReason ?? "", /cart is already paid by order #1001/);
      assert.equal(all[1].capturedMinor, all[1].totalMinor, "the money is recorded as it was taken");
    });
  });

  describe("a payment that fails after the order exists", () => {
    const failed = (c: Awaited<ReturnType<typeof beginCheckout>>) =>
      stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" }));

    test("it gives the discount use back once and reopens the cart, so the shopper can pay again", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["FIVEOFF"]); // a code with a limit of one use
      assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1);
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid" }));
      assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1, "kept while the payment is pending");
      const event = failed(c);
      await deliver(app, shop.orgId, event);
      await deliver(app, shop.orgId, event); // a retry
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", event.data.object)); // a second, distinct event
      assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 0, "given back exactly once");
      const [cart] = await t.db.select().from(carts).where(eq(carts.id, c.cart.id));
      assert.equal(cart.status, "open");
      const again = await shopRequest(`/checkout/${c.cart.token}?key=${c.cart.key}`);
      assert.ok([200, 303].includes(again.status), "the same cart starts a new checkout");
      assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1);
    });

    test("when it is the first event the order hears of, the failed transaction is recorded, not lost behind a pending row", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, failed(c));
      const [order] = await ordersOf();
      assert.deepEqual([order.financialStatus, order.status], ["voided", "cancelled"]);
      assert.deepEqual((await transactionsOf(order.id)).map((x) => x.status), ["failed"]);
    });
  });

  describe("database errors during an order are not swallowed", () => {
    const failOn = async (table: string, event: string, run: () => Promise<void>) => {
      await t.pool.query(`create function base.cm_test_boom() returns trigger language plpgsql as $$ begin raise exception 'lock timeout' using errcode = '55P03'; end $$`);
      await t.pool.query(`create trigger cm_test_boom before ${event} on base.${table} for each row execute function base.cm_test_boom()`);
      try { await run(); } finally {
        await t.pool.query(`drop trigger cm_test_boom on base.${table}`);
        await t.pool.query("drop function base.cm_test_boom()");
      }
    };
    const quietly = async <T>(run: () => Promise<T>) => { const keep = console.error; console.error = () => {}; try { return await run(); } finally { console.error = keep; } };

    test("a failure while committing held stock fails the event, so the reservation is not left active under a completed checkout", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      await failOn("cm__inventory_adjustments", "insert", async () => {
        assert.equal((await quietly(() => deliver(app, shop.orgId, completed(c)))).status, 409, "a lock that could not be had fails the event with a retryable 409, not a 2xx and not a 500");
      });
      assert.deepEqual(await ordersOf(), []);
      assert.deepEqual((await t.db.select().from(checkouts).where(eq(checkouts.id, c.checkout.id))).map((r) => r.status), ["open"]);
      assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200, "and Stripe's retry makes the order");
      assert.deepEqual((await t.db.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, c.checkout.id))).map((r) => r.status), ["consumed"]);
    });

    test("a failed final inventory write leaves the same receipt retryable and commits stock only once", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      const event = completed(c);
      const receipt = async () => (await t.db.select().from(providerEvents).where(and(
        eq(providerEvents.orgId, shop.orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, event.id))))[0];
      await failOn("cm__inventory_levels", "update", async () => {
        assert.equal((await quietly(() => deliver(app, shop.orgId, event))).status, 409);
      });
      assert.equal((await receipt()).processedAt, null);
      assert.deepEqual(await ordersOf(), []);
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      assert.ok((await receipt()).processedAt);
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      const placed = await ordersOf();
      assert.equal(placed.length, 1);
      assert.equal((await adjustmentsOf(placed[0].id)).filter((row) => row.reason === "order_placed").length, 1);
    });

    test("a failure while taking a discount use again fails the event; only a use past its limit is a note on the order", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, c.checkout.id));
      await failOn("cm__discount_code_use_shards", "update", async () => {
        assert.equal((await quietly(() => deliver(app, shop.orgId, completed(c)))).status, 409, "a lock that could not be had fails the event with a retryable 409, not a 2xx and not a 500");
      });
      assert.deepEqual(await ordersOf(), []);
      assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
      assert.equal((await ordersOf())[0].attentionReason, null);
    });

    test("a discount use past its limit when the late order arrives is a note on the order, and cancelling it does not give back a use it never took", async () => {
      const first = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["FIVEOFF"]);
      await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, first.checkout.id));
      const second = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["FIVEOFF"]); // takes the only use
      await deliver(app, shop.orgId, completed(first, { paymentStatus: "unpaid" }));
      assert.match((await ordersOf())[0].attentionReason ?? "", /Discount code FIVEOFF was past its usage limit/);
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: first.checkout.id, orgId: shop.orgId, sessionId: first.sessionId, amountTotal: Number(first.checkout.totalMinor), paymentStatus: "unpaid" })));
      assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1, "the second checkout still holds its use");
      assert.ok(second.checkout);
    });
  });

  test("a session or charge of another org or app is stored and ignored", async () => {
    const probe = stripeEvent("checkout.session.completed", { id: "cs_probe", payment_status: "paid", amount_total: 100, metadata: {}, customer_details: { email: "x@example.com" } });
    const other = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: "00000000-0000-4000-8000-000000000009", orgId: "11111111-1111-4111-8111-111111111111", sessionId: "cs_other", amountTotal: 5 }));
    const foreignCharge = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_unknown", amountRefunded: 5, orgId: "11111111-1111-4111-8111-111111111111" }));
    const unknownType = stripeEvent("customer.created", { id: "cus_1" });
    for (const e of [probe, other, foreignCharge, unknownType]) assert.equal((await deliver(app, shop.orgId, e)).status, 200);
    assert.deepEqual(await ordersOf(), []);
    const stored = await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    assert.equal(stored.length, 4);
    assert.ok(stored.every((e) => e.processedAt));
  });

  test("foreign subscriptions, invoices and unhandled events keep no signed object", async () => {
    const stranger = stripeEvent("checkout.session.completed", { id: "cs_stranger", payment_status: "paid", amount_total: 100, metadata: { org_id: "11111111-1111-4111-8111-111111111111", checkout_id: "00000000-0000-4000-8000-00000000000a" }, customer_details: { email: "stranger@example.com", name: "Sam Stranger" } });
    const charge = stripeEvent("charge.succeeded", { ...chargeObject({ paymentIntent: "pi_stranger", amountRefunded: 0, orgId: "11111111-1111-4111-8111-111111111111" }), billing_details: { email: "stranger@example.com" } });
    const intent = stripeEvent("payment_intent.succeeded", { id: "pi_x", receipt_email: "stranger@example.com", metadata: { org_id: shop.orgId } });
    const customer = stripeEvent("customer.created", { id: "cus_x", email: "stranger@example.com" });
    const metadata = { org_id: "11111111-1111-4111-8111-111111111111" };
    const subscription = stripeEvent("customer.subscription.updated", { id: "sub_other", metadata, customer: "cus_other" });
    const invoice = stripeEvent("invoice.paid", { id: "in_other", customer_email: "stranger@example.com", parent: { subscription_details: { metadata } } });
    for (const e of [stranger, charge, intent, customer, subscription, invoice]) assert.equal(((await (await deliver(app, shop.orgId, e)).json()) as { receipt: string }).receipt, "ignored", e.type);
    const stored = await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    assert.equal(stored.length, 6);
    for (const row of stored) {
      assert.equal(JSON.stringify(row.payload).includes("stranger@example.com"), false, row.type);
      assert.ok(row.processedAt && row.lastError?.startsWith("ignored: "), row.type);
    }
  });

  test("the thank-you page shows the order, and says so while the webhook is still on its way", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
    stripe.complete(c.sessionId); // Stripe says the payment went through; the webhook has not arrived
    const pending = await shopRequest(`/orders/thanks?session_id=${c.sessionId}`);
    assert.equal(pending.status, 200);
    const waiting = await pending.text();
    assert.match(waiting, /Confirming your payment/);
    assert.ok(!waiting.includes("http-equiv"));
    assert.match(waiting, /src="\/checkout-assets\/pending\.js"/);

    await deliver(app, shop.orgId, completed(c, { email: "ada@example.com" }));
    const page = await (await shopRequest(`/orders/thanks?session_id=${c.sessionId}`)).text();
    assert.match(page, /#1001/);
    assert.match(page, /Tee/);
    assert.match(page, /ada@example\.com/);
    assert.match(page, /\$25\.00|CA\$25\.00/);
    assert.match(page, /src="\/checkout-assets\/thanks\.js"/, "the page reports checkout_completed");
    const analytics = JSON.parse(/data-analytics="([^"]*)"/.exec(page)![1].replace(/&quot;/g, '"'));
    assert.match(analytics.order.id, /^\d+$/);
    assert.equal(analytics.totalPrice.amount, 25);
    assert.equal(analytics.lineItems[0].quantity, 2);
    assert.equal((await shopRequest(`/orders/thanks?session_id=cs_nope`)).status, 404);
    assert.equal((await shopRequest(`/orders/thanks`)).status, 404);
  });

  test("order numbers count up per shop and customers are reused by email", async () => {
    const first = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const second = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, completed(first, { email: "Same@Example.com" }));
    await deliver(app, shop.orgId, completed(second, { email: "same@example.com", paymentIntent: "pi_test_2" }));
    const all = await ordersOf();
    assert.deepEqual(all.map((o) => o.number), [1001, 1002]);
    assert.equal(all[0].customerId, all[1].customerId);
    assert.equal((await t.db.select().from(customers).where(eq(customers.orgId, shop.orgId))).length, 1);
  });
});
