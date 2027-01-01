// Regression tests for store-credit lock-order discipline (src/customer/holders.ts):
// customers FOR UPDATE (step 2) MUST be acquired before carts/checkouts (step 3) and orders/inventory (step 4)
// across releaseCheckout, prepareGiftTender/startCheckout, ensureOrder, and settlePayment so concurrent
// customer lock contention (erasure, store-credit debit, or sibling checkouts) never causes 40P01 deadlocks.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { issueTokens } from "../customer/store.ts";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customerAccountClients, orders, shippingRates, shippingZones, storeCreditHolds } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { ensureOrder, settlePayment, type SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { startCheckout } from "./start.ts";
import { sessionObject } from "./test-support.ts";

const OTTAWA = { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" };

async function signedInCustomer(w: OrderWorld, email: string) {
  const created = await w.ok("POST", "/customers", { email, firstName: "Ada", lastName: "Lovelace" }, 201);
  const customerId = created.id as string;
  const clientId = `sc-lock-${randomUUID()}`;
  await w.db.insert(customerAccountClients).values({
    orgId: w.shop.orgId,
    id: randomUUIDv7(),
    clientId,
    redirectUris: ["https://store.example.test/callback"],
  });
  const tokens = await withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()));
  return { customerId, accessToken: tokens.accessToken };
}

/** Polls pg_stat_activity until a backend is blocked behind `holderPid` (which holds only cm__customers FOR UPDATE). */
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

  async function createStoreCreditCart(email: string, accessToken: string) {
    const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }],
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
    const { customerId, accessToken } = await signedInCustomer(w, email);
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

      // If releaseCheckout had locked cm__carts or cm__checkouts first, locking them here would deadlock (40P01).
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
    const { customerId, accessToken } = await signedInCustomer(w, email);
    // Enough for 4 partial store-credit checkouts (CAD 10 each toward CAD 25 orders); 6 carts race concurrently.
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "100.00", currencyCode: "CAD" } }, 200);
    // Wait: make item total 25.00 CAD and give 10.00 per cart? Total is 25.00, so cap credit at 40.00?
    // With 100.00 credit each 25.00 cart would take 25.00 (100% free path). Let's keep partial Stripe checkouts by creating 2-qty carts (45.00 CAD) with 15.00 CAD credit?
    // Even better: test BOTH concurrent partial-credit starts (credit = 60.00, each cart = 45.00) AND concurrent customer FOR UPDATE contention!
    await w.ok("POST", `/customers/${customerId}/store-credit/debit`, { debitAmount: { amount: "85.00", currencyCode: "CAD" } }, 200);
    assert.equal(await availableStoreCreditMinor(w.db, w.shop.orgId, customerId, "CAD"), 1500n);

    // Give each cart 2x shop.A (40.00 + 5.00 shipping = 45.00 CAD) and top credit up to 60.00 so 4 carts get partial credit and 2 get unavailable cleanly.
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "45.00", currencyCode: "CAD" } }, 200);
    const createdCarts = [];
    for (let i = 0; i < 6; i++) {
      const made = await writeCart({ ...w.shop.ctx, country: "CA" }, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: w.shop.A.gid, quantity: 3 }],
          buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
        },
      });
      assert.ok(made.cart);
      await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, made.cart.cart.id)));
      createdCarts.push(made.cart);
    }

    const before = await deadlocks();
    const results = await Promise.allSettled([
      ...createdCarts.map((c) => withOrg(w.shop.orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], c.credentials.token, c.credentials.key))),
      // Concurrent customer FOR UPDATE contention (e.g., store-credit ledger check / erasure / customer update).
      withTx(w.db, async (tx) => {
        await tx.execute("select id from base.cm__customers where org_id = '" + w.shop.orgId + "' and id = '" + customerId + "' for update");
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
    const { customerId, accessToken } = await signedInCustomer(w, email);
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
    const { checkout, sessionId } = await openStoreCreditCheckout(email, accessToken);
    const stripeDue = Number(checkout.totalMinor! - checkout.storeCreditMinor);
    const session = sessionObject({
      checkoutId: checkout.id,
      orgId: w.shop.orgId,
      sessionId,
      amountTotal: stripeDue,
      currency: "cad",
      email,
      paymentIntent: `pi_lock_ensure_${checkout.id}`,
      address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
    }) as unknown as SessionLike;

    const before = await deadlocks();
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select set_config('app.org_id', $1, true)", [w.shop.orgId]);
      const { rows: [{ pid: holderPid }] } = await holder.query("select pg_backend_pid() as pid");
      await holder.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, customerId]);

      const orderPromise = withTx(w.db, (tx) => ensureOrder(tx, { orgId: w.shop.orgId, eventId: `evt_lock_ensure_${checkout.id}`, now: new Date() }, session, { livemode: false }), { orgId: w.shop.orgId });
      await waitUntilBlockedBy(w, holderPid);

      // Holder now locks cart and checkout while holding customer FOR UPDATE: no deadlock because ensureOrder has not touched cart/checkout yet.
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

    // Concurrent ensureOrder calls for 4 separate store-credit checkouts of the SAME customer:
    // previously deadlocked on FOR KEY SHARE -> FOR UPDATE upgrade in finishStoreCreditTender.
    const opened = [];
    for (let i = 0; i < 4; i++) {
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "5.00", currencyCode: "CAD" } }, 200);
      const c = await openStoreCreditCheckout(email, accessToken);
      assert.equal(c.checkout.storeCreditMinor, 500n);
      opened.push(c);
    }

    const beforeRace = await deadlocks();
    const race = await Promise.allSettled(opened.map((c, idx) => {
      const s = sessionObject({
        checkoutId: c.checkout.id,
        orgId: w.shop.orgId,
        sessionId: c.sessionId,
        amountTotal: Number(c.checkout.totalMinor! - c.checkout.storeCreditMinor),
        currency: "cad",
        email,
        paymentIntent: `pi_lock_race_${idx}_${c.checkout.id}`,
        address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
      }) as unknown as SessionLike;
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
      const { customerId, accessToken } = await signedInCustomer(w, email);
      await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, 200);
      const { checkout, sessionId } = await openStoreCreditCheckout(email, accessToken);
      const stripeDue = checkout.totalMinor! - checkout.storeCreditMinor;
      const pi = `pi_lock_settle_${outcome}_${checkout.id}`;
      const unpaid = sessionObject({
        checkoutId: checkout.id,
        orgId: w.shop.orgId,
        sessionId,
        amountTotal: Number(stripeDue),
        currency: "cad",
        paymentStatus: "unpaid",
        email,
        paymentIntent: pi,
        address: { country: "CA", state: "ON", postalCode: "K1A 0B1" },
      }) as unknown as SessionLike;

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

        // Holder now locks cm__orders (and cm__carts) while holding cm__customers FOR UPDATE.
        // Previously settlePayment locked cm__orders first and waited on cm__customers -> instant 40P01 deadlock.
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
});
