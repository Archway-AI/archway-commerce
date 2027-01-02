// An erasure that runs while the same shopper checks out never deadlocks either side, and every lock failure on these paths answers a retryable 409, never 500.
//
// The cycle: the erasure holds the customer's row (FOR UPDATE) and then wants the person's carts; the paid-checkout webhook held the cart and then, at the order insert, wanted the
// same customer row (the foreign key takes KEY SHARE). Each waited for the other and Postgres killed one. The fix is ONE lock order, customer rows before carts, written beside src/customer/holders.ts: every
// path that makes an order takes the customers it names first.
//
// Part 1 parks the cycle deterministically: the test's own session does what the erasure does first (holds the customer FOR UPDATE, then asks for the cart), and a paid webhook for that buyer runs.
// Part 2 is the lesson-39 rounds on an idle machine: the real routes (admin API, the storefront GraphQL, Stripe's webhook), the erasure and every writer of the same person at the same moment, round after round.
// Part 3 is the answers: a lock that cannot be had is a 409 the caller sends again.
//
// The three parts are split across erasure-checkout.test.ts (part 1), erasure-checkout-rounds.test.ts (part 2) and erasure-checkout-answers.test.ts (part 3).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { placeFreeOrder } from "../checkout/free.ts";
import { CheckoutRefused } from "../checkout/start.ts";
import type { Created } from "../checkout/start.ts";
import { beginCheckout, deliver, newCart, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orderImportInput } from "../importer/input.ts";
import { importOrder } from "../importer/writes.ts";
import { orderWorld } from "../orders/test-support.ts";
import { holdRow, untilWaiting } from "./erasure-test-support.ts";
import { buyer, withEnv, custId, deadlocks, paidEvent, line, ordersOfSession } from "./erasure-checkout-test-support.ts";

// ---- Part 1: the cycle, parked ------------------------------------------------------------------------------------------------------------------------------------------------------------------------

test("the paid-checkout webhook and the erasure of the buyer, parked at the cycle: neither is killed, the order is made once", async () => {
  const w = await orderWorld("b15cycle");
  try {
    const A = "cycle-a@zqr-b15.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
    const event = paidEvent(w, started, A, "pi_b15_cycle");
    const before = await deadlocks(w);
    // What an erasure does first: hold the customer's row (privacy.ts, lockCustomer), then take the carts that are the person's, in id order.
    const erasure = await w.t.pool.connect();
    let carts: unknown, killed: unknown;
    try {
      await erasure.query("begin");
      await erasure.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      const hook = deliver(w.app, w.shop.orgId, event);
      await untilWaiting(w, 1); // the webhook waits for the customer's row: with the fix holding nothing, before the fix holding the cart
      try { carts = (await erasure.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, started.cart.id])).rowCount; } catch (e) { killed = e; }
      await erasure.query(killed ? "rollback" : "commit");
      const res = await hook;
      assert.equal(killed, undefined, `the erasure was killed: ${(killed as Error | undefined)?.message}`);
      assert.equal(carts, 1, "the erasure got the buyer's cart");
      assert.equal(res.status, 200, "the webhook was not killed");
    } finally { erasure.release(); }
    assert.equal(await ordersOfSession(w, started.sessionId), 1, "one order");
    assert.equal((await deadlocks(w)) - before, 0, "no deadlock");
  } finally { await w.done(); }
});

test("an import that holds the shop row, a checkout of the same buyer and the erasure of the buyer: no cycle through the shop row", async () => {
  const w = await orderWorld("b15shop");
  try {
    const A = "shop-a@zqr-b15.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
    const event = paidEvent(w, started, A, "pi_b15_shop");
    const before = await deadlocks(w);
    const erasure = await w.t.pool.connect();
    let killed: unknown;
    try {
      await erasure.query("begin");
      await erasure.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      // The import is the transaction under test (the route first records a governed request; the order is written by this).
      const importing = withTx(w.db, (tx) => importOrder(tx, w.shop.orgId, orderImportInput({ sourceIdentifier: "b15-1", email: A, currency: "CAD", processedAt: "2026-01-01", financialStatus: "PAID", totalMinor: 1000, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 1000 }] })));
      await untilWaiting(w, 1);
      const hook = deliver(w.app, w.shop.orgId, event);
      await untilWaiting(w, 2);
      try { await erasure.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, started.cart.id]); } catch (e) { killed = e; }
      await erasure.query(killed ? "rollback" : "commit");
      const [imported, res] = await Promise.all([importing.then(() => "ok", (e) => String(e?.message ?? e)), hook]);
      assert.equal(killed, undefined, `the erasure was killed: ${(killed as Error | undefined)?.message}`);
      assert.equal(res.status, 200, "the webhook was not killed");
      assert.equal(imported, "ok", "the import was not killed");
    } finally { erasure.release(); }
    assert.equal(await ordersOfSession(w, started.sessionId), 1, "one order");
    assert.equal((await deadlocks(w)) - before, 0, "no deadlock");
  } finally { await w.done(); }
});

test("a redelivered event whose row is stored, an erasure that updates the stored events of the buyer, and the buyer's row: parked, neither is killed", async () => {
  const w = await orderWorld("b15event");
  try {
    const A = "event-a@zqr-b15.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
    const event = paidEvent(w, started, A, "pi_b15_event");
    // First delivery: the buyer's row is held past the lock timeout. The event is answered 409 and kept as failed, committed, with its payload (which names the buyer).
    let held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let first: Response;
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "500" }, async () => { first = await deliver(w.app, w.shop.orgId, event); }); } finally { await held.release(); }
    assert.equal(first!.status, 409, "a lock that cannot be had is a retryable 409, not a server error");
    assert.equal(await ordersOfSession(w, started.sessionId), 0, "no order");
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__provider_events where org_id = $1 and event_id = $2 and processed_at is null", [w.shop.orgId, event.id])).rows[0].n, 1, "the event is kept as failed");
    // Stripe sends it again while an erasure of the buyer is running: the erasure holds the customer, then updates the stored events that name the buyer.
    const before = await deadlocks(w);
    const erasure = await w.t.pool.connect();
    let killed: unknown, res: Response;
    try {
      await erasure.query("begin");
      await erasure.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      const hook = deliver(w.app, w.shop.orgId, event);
      await untilWaiting(w, 1);
      try { await erasure.query("update base.cm__provider_events set payload = payload where org_id = $1 and event_id = $2", [w.shop.orgId, event.id]); } catch (e) { killed = e; }
      await erasure.query(killed ? "rollback" : "commit");
      res = await hook;
    } finally { erasure.release(); }
    assert.equal(killed, undefined, `the erasure was killed: ${(killed as Error | undefined)?.message}`);
    assert.equal(res!.status, 200, "the redelivery was not killed");
    assert.equal(await ordersOfSession(w, started.sessionId), 1, "one order");
    assert.equal((await deadlocks(w)) - before, 0, "no deadlock");
  } finally { await w.done(); }
});

test("a redelivered expired-session event whose row is stored, an erasure that holds the cart and then updates the stored events of the buyer: parked, neither is killed", async () => {
  const w = await orderWorld("b15expired");
  try {
    const A = "expired-a@zqr-b15.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
    const event = stripeEvent("checkout.session.expired", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentStatus: "unpaid", email: A }));
    const cartRow = (await w.t.pool.query("select cart_id from base.cm__checkouts where org_id = $1 and id = $2", [w.shop.orgId, started.checkout.id])).rows[0].cart_id as string;
    // First delivery: the cart is held past the lock timeout, so the event is answered 409 and kept as failed (its payload names the buyer).
    const held = await holdRow(w, "select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, cartRow]);
    let first: Response;
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "500" }, async () => { first = await deliver(w.app, w.shop.orgId, event); }); } finally { await held.release(); }
    assert.equal(first!.status, 409);
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__provider_events where org_id = $1 and event_id = $2 and processed_at is null", [w.shop.orgId, event.id])).rows[0].n, 1, "the event is kept as failed");
    // Stripe sends it again while an erasure of the buyer runs: the customer, then the cart, then the stored events that name the buyer.
    const before = await deadlocks(w);
    const erasure = await w.t.pool.connect();
    let killed: unknown, res: Response;
    try {
      await erasure.query("begin");
      await erasure.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      await erasure.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, cartRow]);
      const hook = deliver(w.app, w.shop.orgId, event);
      await untilWaiting(w, 1);
      try { await erasure.query("update base.cm__provider_events set payload = payload where org_id = $1 and event_id = $2", [w.shop.orgId, event.id]); } catch (e) { killed = e; }
      await erasure.query(killed ? "rollback" : "commit");
      res = await hook;
    } finally { erasure.release(); }
    assert.equal(killed, undefined, `the erasure was killed: ${(killed as Error | undefined)?.message}`);
    assert.equal(res!.status, 200, "the redelivery was not killed");
    assert.equal((await deadlocks(w)) - before, 0, "no deadlock");
  } finally { await w.done(); }
});

test("a free order's checkout and the erasure of the buyer, parked: neither is killed, the order is made once", async () => {
  const w = await orderWorld("b15free");
  try {
    await w.t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [w.shop.orgId]);
    const A = "free-a@zqr-b15.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    const cart = await newCart(w.shop, line(w), ["FREE"], A);
    const review = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const before = await deadlocks(w);
    const erasure = await w.t.pool.connect();
    let killed: unknown, res: Response;
    try {
      await erasure.query("begin");
      await erasure.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      const visiting = w.app.request(action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      await untilWaiting(w, 1);
      // What an erasure does next: the person's carts, then the checkouts of those carts.
      try {
        await erasure.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, cart.id]);
        await erasure.query("update base.cm__checkouts set gift_delivery_address = null where org_id = $1 and cart_id = $2", [w.shop.orgId, cart.id]);
      } catch (e) { killed = e; }
      await erasure.query(killed ? "rollback" : "commit");
      res = await visiting;
    } finally { erasure.release(); }
    assert.equal(killed, undefined, `the erasure was killed: ${(killed as Error | undefined)?.message}`);
    assert.equal(res!.status, 303, "the free order was placed");
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__orders o join base.cm__checkouts c on c.org_id = o.org_id and c.id = o.checkout_id where o.org_id = $1 and c.cart_id = $2", [w.shop.orgId, cart.id])).rows[0].n, 1, "one order");
    assert.equal((await deadlocks(w)) - before, 0, "no deadlock");
  } finally { await w.done(); }
});

test("placing a free order while the buyer's row is held past the lock timeout is a retryable in_progress refusal, never a 500", async () => {
  const w = await orderWorld("b16free");
  try {
    await w.t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [w.shop.orgId]);
    const A = "free-busy@zqr-b16.test";
    await w.place(line(w), { email: A });
    const a = await custId(w, A);
    // A free checkout of A's cart: the order is placed here (src/checkout/free.ts) after the buyer's row is taken, which an erasure of A holds.
    const created = { kind: "created", orgId: w.shop.orgId, checkoutId: randomUUID(), currency: "CAD", buyerEmail: A, subtotalMinor: 0n, discountMinor: 0n, shippingMinor: 0n, totalMinor: 0n, discountCodes: [], shipping: false } as unknown as Created;
    const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let refused: unknown;
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => { await placeFreeOrder(w.t.db, created).catch((e) => { refused = e; }); }); } finally { await held.release(); }
    assert.ok(refused instanceof CheckoutRefused, `a refusal the route answers 409 for, not ${String((refused as Error | undefined)?.message ?? refused)}`);
    assert.equal((refused as CheckoutRefused).reason, "in_progress");
    assert.match((refused as CheckoutRefused).message, /try again/i);
  } finally { await w.done(); }
});
