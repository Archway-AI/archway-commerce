import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { availableStoreCreditMinor, holdStoreCreditTender } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customers, orders, providerEvents, shippingRates, shippingZones, storeCreditHolds } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { receiveEvent } from "../webhooks/stripe.ts";
import { placeFreeOrderInTx } from "./free.ts";
import { ensureOrder, settlePayment } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused, finishStripe, prepareCheckout, previewCheckout, startCheckout } from "./start.ts";
import { sessionLike, sessionObject, signedInCustomer, stripeEvent } from "./test-support.ts";

const OTTAWA = { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" };

async function waitUntilBlockedBy(w: OrderWorld, holderPid: number, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await w.t.pool.query(
      "select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [holderPid],
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for a transaction to block behind pid ${holderPid}`);
}

describe("store-credit lock-order deadlock elimination (40P01)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("sc_lock_order", { stockA: 100 });
    const zoneId = randomUUIDv7();
    await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
  });

  after(async () => {
    await w.done();
  });

  const deadlocks = async () => Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);

  async function createStoreCreditCart(email: string, accessToken: string, quantity = 1) {
    const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity }],
        buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      },
    });
    assert.ok(made.cart);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));
    return made.cart;
  }

  async function openStoreCreditCheckout(email: string, accessToken: string) {
    const cart = await createStoreCreditCart(email, accessToken);
    const started = await withOrg(w.shop.orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], cart.credentials.token, cart.credentials.key));
    assert.equal(started.kind, "page");
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, started.checkout.checkoutId)));
    assert.ok(checkout.storeCreditMinor > 0n);
    return { cart, checkout, sessionId: started.sessionId };
  }

  test("releaseCheckout locks customer FOR UPDATE before cart/checkout (no deadlock against customer -> cart -> checkout holder)", async () => {
    const email = "lock-release@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const { checkout } = await openStoreCreditCheckout(email, accessToken);
    const before = await deadlocks();

    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const releasePromise = withTx(w.db, (tx) => releaseCheckout(tx, w.shop.orgId, checkout.id), { orgId: w.shop.orgId });
      await waitUntilBlockedBy(w, holderPid);

      await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.cartId]);
      await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.id]);
      await holder.query("commit");

      const released = await releasePromise;
      assert.equal(released, true);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }

    assert.equal(await deadlocks(), before, "zero PG deadlocks");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 1500n);
    const [hold] = await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.checkoutId, checkout.id)));
    assert.equal(hold.status, "released");
  });

  test("concurrent startCheckout/prepareGiftTender for the same customer never deadlocks on customer FK upgrade or customer contention", async () => {
    const email = "lock-start@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "60.00", currencyCode: "CAD" } }, 200);
    const createdCarts = [];
    for (let i = 0; i < 6; i++) {
      createdCarts.push(await createStoreCreditCart(email, accessToken, 3));
    }

    const before = await deadlocks();
    const results = await Promise.allSettled([
      ...createdCarts.map((c) => withOrg(w.shop.orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], c.credentials.token, c.credentials.key))),
      withTx(w.db, async (tx) => {
        await tx.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, customerId))).for("update");
        await new Promise((r) => setTimeout(r, 40));
      }, { orgId: w.shop.orgId }),
    ]);

    for (const r of results) {
      if (r.status === "rejected") {
        assert.notEqual((r.reason as { code?: string; cause?: { code?: string } })?.code, "40P01", `unexpected deadlock: ${String(r.reason)}`);
        assert.notEqual((r.reason as { cause?: { code?: string } })?.cause?.code, "40P01", `unexpected deadlock: ${String(r.reason)}`);
      }
    }
    assert.equal(await deadlocks(), before, "zero PG deadlocks during concurrent prepareGiftTender");
    const succeeded = results.slice(0, 6).filter((r) => r.status === "fulfilled");
    assert.ok(succeeded.length >= 1, "at least one store-credit checkout started");
  });

  test("ensureOrder locks customer FOR UPDATE before cart/checkout (zero deadlocks against customer -> cart -> checkout holder and concurrent completions)", async () => {
    const email = "lock-ensure@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const { checkout, sessionId } = await openStoreCreditCheckout(email, accessToken);
    const stripeDue = Number(checkout.totalMinor! - checkout.storeCreditMinor);
    const session = sessionLike({
      checkoutId: checkout.id,
      orgId: w.shop.orgId,
      sessionId,
      amountTotal: stripeDue,
      currency: "cad",
      email,
      paymentIntent: `pi_lock_ensure_${checkout.id}`,
      address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
    });

    const before = await deadlocks();
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const orderPromise = withTx(w.db, (tx) => ensureOrder(tx, { orgId: w.shop.orgId, eventId: `evt_lock_ensure_${checkout.id}`, now: new Date() }, session, { livemode: false }), { orgId: w.shop.orgId });
      await waitUntilBlockedBy(w, holderPid);

      await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.cartId]);
      await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.id]);
      await holder.query("commit");

      const made = await orderPromise;
      assert.equal(made?.created, true);
      assert.equal(made?.order.financialStatus, "paid");
      assert.equal(made?.order.storeCreditMinor, 1500n);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }

    assert.equal(await deadlocks(), before, "zero PG deadlocks on ensureOrder vs customer holder");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);

    const opened = [];
    for (let i = 0; i < 4; i++) {
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "5.00", currencyCode: "CAD" } }, 200);
      const c = await openStoreCreditCheckout(email, accessToken);
      assert.equal(c.checkout.storeCreditMinor, 500n);
      opened.push(c);
    }

    const beforeRace = await deadlocks();
    const race = await Promise.allSettled(opened.map((c, idx) => {
      const s = sessionLike({
        checkoutId: c.checkout.id,
        orgId: w.shop.orgId,
        sessionId: c.sessionId,
        amountTotal: Number(c.checkout.totalMinor! - c.checkout.storeCreditMinor),
        currency: "cad",
        email,
        paymentIntent: `pi_lock_race_${idx}_${c.checkout.id}`,
        address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
      });
      return withTx(w.db, (tx) => ensureOrder(tx, { orgId: w.shop.orgId, eventId: `evt_lock_race_${idx}_${c.checkout.id}`, now: new Date() }, s, { livemode: false }), { orgId: w.shop.orgId });
    }));

    assert.deepEqual(race.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.equal(race.filter((r) => r.status === "fulfilled" && r.value?.created).length, 4);
    assert.equal(await deadlocks(), beforeRace, "zero PG deadlocks on concurrent store-credit ensureOrder");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);
  });

  test("settlePayment (succeeded and failed) locks customer FOR UPDATE before order (no deadlock against customer -> order holder)", async () => {
    for (const outcome of ["succeeded", "failed"] as const) {
      const email = `lock-settle-${outcome}@example.test`;
      const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
      const { checkout, sessionId } = await openStoreCreditCheckout(email, accessToken);
      const stripeDue = checkout.totalMinor! - checkout.storeCreditMinor;
      const pi = `pi_lock_settle_${outcome}_${checkout.id}`;
      const unpaid = sessionLike({
        checkoutId: checkout.id,
        orgId: w.shop.orgId,
        sessionId,
        amountTotal: Number(stripeDue),
        currency: "cad",
        paymentStatus: "unpaid",
        email,
        paymentIntent: pi,
        address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
      });

      const made = await withTx(w.db, (tx) => ensureOrder(tx, { orgId: w.shop.orgId, eventId: `evt_unpaid_${outcome}_${checkout.id}`, now: new Date() }, unpaid, { livemode: false }), { orgId: w.shop.orgId });
      assert.equal(made?.created, true);
      const orderId = made!.order.id;
      assert.equal(made!.order.financialStatus, "pending");

      const before = await deadlocks();
      const holder = await w.t.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
        const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
        await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

        const settlePromise = withTx(
          w.db,
          (tx) => settlePayment(tx, { orgId: w.shop.orgId, eventId: `evt_settle_${outcome}_${checkout.id}`, now: new Date() }, orderId, { sessionId, paymentIntent: pi }, stripeDue, outcome, "cad", true),
          { orgId: w.shop.orgId },
        );
        await waitUntilBlockedBy(w, holderPid);

        await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.cartId]);
        await holder.query("select id from base.cm__orders where org_id = $1 and id = $2 for update", [w.shop.orgId, orderId]);
        await holder.query("commit");

        await settlePromise;
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }

      assert.equal(await deadlocks(), before, `zero PG deadlocks on settlePayment(${outcome})`);
      const [afterOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId)));
      if (outcome === "succeeded") {
        assert.equal(afterOrder.financialStatus, "paid");
        assert.equal(afterOrder.capturedMinor, checkout.totalMinor);
        assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);
      } else {
        assert.equal(afterOrder.status, "cancelled");
        assert.equal(afterOrder.financialStatus, "voided");
        assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 1500n);
      }
    }
  });

  test("receiveEvent locks store-credit customer FOR UPDATE before provider_events across concurrent webhooks, mismatched buyer email, expiry, and payment_failed", async () => {
    const email = "lock-webhook-race@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    const opened = [];
    for (let i = 0; i < 4; i++) {
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "5.00", currencyCode: "CAD" } }, 200);
      opened.push(await openStoreCreditCheckout(email, accessToken));
    }

    const beforeRace = await deadlocks();
    const race = await Promise.allSettled(opened.map((c, idx) => {
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: c.checkout.id,
        orgId: w.shop.orgId,
        sessionId: c.sessionId,
        amountTotal: Number(c.checkout.totalMinor! - c.checkout.storeCreditMinor),
        currency: "cad",
        email,
        paymentIntent: `pi_wh_race_${idx}_${c.checkout.id}`,
        address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
      }), `evt_wh_race_${idx}_${c.checkout.id}`);
      return withOrg(w.shop.orgId, () => receiveEvent(w.db, w.shop.orgId, event));
    }));
    assert.deepEqual(race.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.deepEqual(race.map((r) => (r as PromiseFulfilledResult<string>).value), ["processed", "processed", "processed", "processed"]);
    assert.equal(await deadlocks(), beforeRace, "zero PG deadlocks on concurrent store-credit receiveEvent");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);

    const otherEmail = "lock-webhook-other@example.test";
    await signedInCustomer(w, otherEmail, "sc-lock");

    const cases = [
      {
        name: "mismatched buyer email completed",
        makeEvent: (checkout: typeof checkouts.$inferSelect, sessionId: string) => stripeEvent("checkout.session.completed", sessionObject({
          checkoutId: checkout.id,
          orgId: w.shop.orgId,
          sessionId,
          amountTotal: Number(checkout.totalMinor! - checkout.storeCreditMinor),
          currency: "cad",
          email: otherEmail,
          paymentIntent: `pi_wh_mismatch_${checkout.id}`,
          address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
        }), `evt_wh_mismatch_${checkout.id}`),
        verify: async (checkout: typeof checkouts.$inferSelect) => {
          const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
          assert.equal(order.financialStatus, "paid");
          assert.match(order.holdReason ?? "", /different customer than the checkout's store credit/);
        },
      },
      {
        name: "expired without buyer email",
        makeEvent: (checkout: typeof checkouts.$inferSelect, sessionId: string) => stripeEvent("checkout.session.expired", {
          id: sessionId,
          object: "checkout.session",
          client_reference_id: checkout.id,
          metadata: { org_id: w.shop.orgId, checkout_id: checkout.id },
          customer_email: null,
          customer_details: null,
        }, `evt_wh_expired_${checkout.id}`),
        verify: async (checkout: typeof checkouts.$inferSelect) => {
          const [updated] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, checkout.id)));
          assert.equal(updated.status, "expired");
          const [hold] = await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.checkoutId, checkout.id)));
          assert.equal(hold.status, "released");
        },
      },
      {
        name: "terminal payment_intent.payment_failed",
        makeEvent: (checkout: typeof checkouts.$inferSelect) => stripeEvent("payment_intent.payment_failed", {
          id: `pi_wh_failed_${checkout.id}`,
          object: "payment_intent",
          status: "canceled",
          amount: Number(checkout.totalMinor! - checkout.storeCreditMinor),
          currency: "cad",
          metadata: { org_id: w.shop.orgId, checkout_id: checkout.id },
          last_payment_error: { code: "card_declined", decline_code: "generic_decline", message: "Declined" },
        }, `evt_wh_failed_${checkout.id}`),
        verify: async (checkout: typeof checkouts.$inferSelect) => {
          const [updated] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, checkout.id)));
          assert.equal(updated.status, "expired");
          const [hold] = await w.db.select().from(storeCreditHolds).where(and(eq(storeCreditHolds.orgId, w.shop.orgId), eq(storeCreditHolds.checkoutId, checkout.id)));
          assert.equal(hold.status, "released");
        },
      },
    ];

    for (const [idx, scenario] of cases.entries()) {
      const holderEmail = `lock-wh-${idx}@example.test`;
      const creditOwner = await signedInCustomer(w, holderEmail, "sc-lock");
      await w.ok("POST", `/customers/${creditOwner.customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
      const { checkout, sessionId } = await openStoreCreditCheckout(holderEmail, creditOwner.accessToken);
      const event = scenario.makeEvent(checkout, sessionId);

      await w.db.insert(providerEvents).values({
        orgId: w.shop.orgId,
        provider: "stripe",
        eventId: event.id,
        type: event.type,
        payload: event,
      });

      const before = await deadlocks();
      const holder = await w.t.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
        const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
        await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, creditOwner.customerId]);

        const receiptPromise = withOrg(w.shop.orgId, () => receiveEvent(w.db, w.shop.orgId, event));
        await waitUntilBlockedBy(w, holderPid);

        await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.cartId]);
        await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.id]);
        await holder.query("select event_id from base.cm__provider_events where org_id = $1 and provider = 'stripe' and event_id = $2 for update", [w.shop.orgId, event.id]);
        await holder.query("commit");

        assert.equal(await receiptPromise, "processed", scenario.name);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      assert.equal(await deadlocks(), before, `zero PG deadlocks on ${scenario.name}`);
      await scenario.verify(checkout);
    }
  });

  test("100%-store-credit placeFreeOrderInTx locks customers -> carts -> checkouts (zero deadlocks against holder and concurrent starts)", async () => {
    const email = "lock-free-sc@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "25.00", currencyCode: "CAD" } }, 200);
    const singleCart = await createStoreCreditCart(email, accessToken);
    const prepared = await withOrg(w.shop.orgId, () => prepareCheckout(w.db, w.checkout, singleCart.credentials.token, singleCart.credentials.key));
    assert.equal(prepared.kind, "created");
    const created = { ...prepared.checkout, storeCreditMinor: 2500n };
    await withTx(w.db, async (tx) => {
      assert.equal(await holdStoreCreditTender(tx, w.shop.orgId, created.checkoutId, customerId, "CAD", 2500n), true);
      await tx.update(checkouts).set({ storeCreditMinor: 2500n, storeCreditCustomerId: customerId })
        .where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, created.checkoutId)));
    }, { orgId: w.shop.orgId });

    const beforeHolder = await deadlocks();
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const freePromise = withTx(w.db, (tx) => placeFreeOrderInTx(tx, created), { orgId: w.shop.orgId });
      await waitUntilBlockedBy(w, holderPid);

      await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, created.cartId]);
      await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, created.checkoutId]);
      await holder.query("commit");

      const made = await freePromise;
      assert.equal(made.created, true);
      assert.equal(made.order.financialStatus, "paid");
      assert.equal(made.order.storeCreditMinor, 2500n);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    assert.equal(await deadlocks(), beforeHolder, "zero PG deadlocks on placeFreeOrderInTx vs customer holder");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);

    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "100.00", currencyCode: "CAD" } }, 200);
    const fullCarts = [];
    for (let i = 0; i < 4; i++) {
      fullCarts.push(await createStoreCreditCart(email, accessToken));
    }

    const beforeRace = await deadlocks();
    const race = await Promise.allSettled(
      fullCarts.map((c) => withOrg(w.shop.orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], c.credentials.token, c.credentials.key))),
    );
    assert.deepEqual(race.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.equal(race.filter((r) => r.status === "fulfilled" && r.value.kind === "paid" && r.value.free === true).length, 4);
    assert.equal(await deadlocks(), beforeRace, "zero PG deadlocks on concurrent 100%-store-credit checkouts");
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 0n);
  });

  test("prepare() persists store_credit_customer_id before prepareGiftTender so releaseCheckout locks customer first even if cart changes", async () => {
    const email = "lock-prepare-persist@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const cart = await createStoreCreditCart(email, accessToken);

    const prepared = await withOrg(w.shop.orgId, () => prepareCheckout(w.db, w.checkout, cart.credentials.token, cart.credentials.key));
    assert.equal(prepared.kind, "created");
    const [row] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, prepared.checkout.checkoutId)));
    assert.equal(row.storeCreditCustomerId, customerId);
    assert.equal(row.storeCreditMinor, 0n);

    await w.db.update(carts).set({ useStoreCredit: false }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, cart.cart.id)));

    const before = await deadlocks();
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const releasePromise = withTx(w.db, (tx) => releaseCheckout(tx, w.shop.orgId, row.id), { orgId: w.shop.orgId });
      await waitUntilBlockedBy(w, holderPid);

      await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, row.cartId]);
      await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, row.id]);
      await holder.query("commit");

      assert.equal(await releasePromise, true);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    assert.equal(await deadlocks(), before, "zero PG deadlocks on pre-tender releaseCheckout");
  });

  test("previewCheckout on an open store-credit checkout locks customers -> carts -> checkouts without inverting checkouts first", async () => {
    const email = "lock-preview-sc@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const { cart, checkout } = await openStoreCreditCheckout(email, accessToken);
    const [currentCart] = await w.db.select({ version: carts.version }).from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, cart.cart.id)));

    const before = await deadlocks();
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const previewPromise = previewCheckout(
        w.db,
        w.checkout,
        w.shop.orgId,
        async () => ({ credentials: cart.credentials, cart: { version: currentCart.version } }),
        { provider: "stripe", captureMethod: "automatic" },
        null,
      );
      await waitUntilBlockedBy(w, holderPid);

      await holder.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.cartId]);
      await holder.query("select id from base.cm__checkouts where org_id = $1 and id = $2 for update", [w.shop.orgId, checkout.id]);
      await holder.query("commit");

      const previewed = await previewPromise;
      assert.equal(previewed.storeCreditCustomerId, customerId);
      assert.equal(previewed.useStoreCredit, true);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    assert.equal(await deadlocks(), before, "zero PG deadlocks on previewCheckout");
  });

  test("55P03 lock timeout in prepareGiftTender maps to CheckoutRefused('in_progress'), never 'payment_provider'", async () => {
    const email = "lock-timeout-tender@example.test";
    const { customerId, accessToken } = await signedInCustomer(w, email, "sc-lock");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const cart = await createStoreCreditCart(email, accessToken);
    const prepared = await withOrg(w.shop.orgId, () => prepareCheckout(w.db, w.checkout, cart.credentials.token, cart.credentials.key));
    assert.equal(prepared.kind, "created");

    const previousTimeout = process.env.DATABASE_LOCK_TIMEOUT_MS;
    const holder = await w.t.pool.connect();
    let caught: unknown;
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);
      process.env.DATABASE_LOCK_TIMEOUT_MS = "300";
      try {
        await withOrg(w.shop.orgId, () => finishStripe(w.db, w.checkout as Parameters<typeof finishStripe>[1], prepared.checkout));
      } catch (error) {
        caught = error;
      }
    } finally {
      if (previousTimeout === undefined) delete process.env.DATABASE_LOCK_TIMEOUT_MS;
      else process.env.DATABASE_LOCK_TIMEOUT_MS = previousTimeout;
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    await withTx(w.db, (tx) => releaseCheckout(tx, w.shop.orgId, prepared.checkout.checkoutId), { orgId: w.shop.orgId });

    assert.ok(caught instanceof CheckoutRefused, `expected CheckoutRefused, got ${String(caught)}`);
    assert.equal(caught.reason, "in_progress");
  });
});
