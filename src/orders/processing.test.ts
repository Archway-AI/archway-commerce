// Settings > Checkout, the parts that act: the shipping phone number asked of Stripe, order processing (automatic fulfilment and
// archiving of a paid order), and "customer accounts required" at the start of a checkout. Each is tested through the real checkout, webhook and admin API.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { beginCheckout, deliver, newCart, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, customerTokens, customers, inventoryLevels, orders, products, variants } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("Settings > Checkout and Customer accounts take effect", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("set1processing"); });
  after(async () => { await w.done(); });
  // Each test starts from the defaults, so none depends on what another left.
  beforeEach(async () => {
    await w.ok("PATCH", "/checkout-settings", { shippingPhone: "DONT_INCLUDE", autoFulfill: "NONE", autoArchive: false });
    await w.ok("PATCH", "/customer-account/settings", { customerAccounts: "OPTIONAL" });
    await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: false });
  });
  const settings = (body: Record<string, unknown>) => w.ok("PATCH", "/checkout-settings", body);
  const reload = async (id: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  test("by default a paid order stays unfulfilled and open, and the Stripe session asks for no phone number", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    assert.equal(started.session.params.phone_number_collection, undefined);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const now = await reload(order.id);
    assert.deepEqual([now.financialStatus, now.fulfillmentStatus, now.status], ["paid", "unfulfilled", "open"]);
  });

  test("shippingPhone REQUIRED makes the Stripe session collect the phone number, and DONT_INCLUDE stops it", async () => {
    await settings({ shippingPhone: "REQUIRED" });
    const asked = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    assert.deepEqual(asked.session.params.phone_number_collection, { enabled: true });
    await settings({ shippingPhone: "DONT_INCLUDE" });
    const notAsked = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    assert.equal(notAsked.session.params.phone_number_collection, undefined);
  });

  test("shippingPhone OPTIONAL shows an optional phone field, asks Stripe for none, and the order takes the phone the page kept", async () => {
    const open = async (email: string) => {
      const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }], [], email);
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
      const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
      return { cart, checkout, status: res.status, html: await res.text(), session: w.stripe.sessions.get(checkout.stripeSessionId!)! };
    };
    const keep = (o: Awaited<ReturnType<typeof open>>, phone: unknown) => w.app.request(`/checkouts/cn/${o.cart.token}`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ sessionId: o.checkout.stripeSessionId, phone }),
    });

    // DONT_INCLUDE: no phone field, and the page cannot keep one.
    const none = await open("phone-none@example.com");
    assert.equal(none.status, 200);
    assert.ok(!none.html.includes('id="f-phone"'), "no phone field");
    assert.equal((await keep(none, "+1 416 555 0123")).status, 409);

    await settings({ shippingPhone: "OPTIONAL" });
    const o = await open("phone-optional@example.com");
    assert.equal(o.session.params.phone_number_collection, undefined, "Stripe cannot make it optional, so the session collects none");
    assert.match(o.html, /<label for="f-phone">Phone \(optional\)<\/label><input type="tel" id="f-phone" name="phone" autocomplete="tel" inputmode="tel" value=""/);
    assert.ok(o.html.includes('data-phone="OPTIONAL"'));
    assert.ok(!/data-required="[^"]*\bphone\b/.test(o.html), "phone is not among the required fields");
    assert.equal((await keep(o, "not a phone")).status, 400);
    assert.equal((await keep(o, "+1 416 555 0123")).status, 204);

    // Stripe's session carries no phone (it collected none); the order takes the page's.
    const session = sessionObject({ checkoutId: o.checkout.id, orgId: w.shop.orgId, sessionId: o.checkout.stripeSessionId!, amountTotal: Number(o.checkout.totalMinor), email: "phone-optional@example.com", paymentIntent: "pi_test_phone_optional" });
    session.customer_details.phone = null as unknown as string;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, o.checkout.stripeSessionId!)));
    assert.equal(order.phone, "+1 416 555 0123");
    assert.ok(!(order.attributes ?? []).some((a) => a.key.startsWith("_")), "the hidden attribute stays off the order");

    // REQUIRED: the field is required again, the session collects it, and the page cannot keep one of its own.
    await settings({ shippingPhone: "REQUIRED" });
    const r = await open("phone-required@example.com");
    assert.deepEqual(r.session.params.phone_number_collection, { enabled: true });
    assert.match(r.html, /id="f-phone" name="phone" autocomplete="tel" inputmode="tel" required aria-required="true"/);
    assert.equal((await keep(r, "+1 416 555 0123")).status, 409);
  });

  test("autoArchive closes an order when it is both paid and fulfilled, and not before", async () => {
    await settings({ autoArchive: true });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await reload(order.id)).status, "open", "paid but not shipped: still open");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const closed = await reload(order.id);
    assert.deepEqual([closed.fulfillmentStatus, closed.status], ["fulfilled", "closed"]);
    assert.ok((await w.events("orders/updated")).some((e) => e.id === Number(order.legacyId) && e.closed_at), "orders/updated says it was closed");
    await settings({ autoArchive: false });
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${other.number}/fulfillments`, {}, 201);
    assert.equal((await reload(other.id)).status, "open", "off again: shipping does not close it");
  });

  test("autoFulfill ALL fulfils a paid order at once: stock leaves, the fulfilment is announced, and the money and stock invariants hold", async () => {
    await settings({ autoFulfill: "ALL" });
    const before = await w.level(w.shop.B.id);
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const now = await reload(order.id);
    assert.deepEqual([now.financialStatus, now.fulfillmentStatus], ["paid", "fulfilled"]);
    const after = await w.level(w.shop.B.id);
    assert.deepEqual([after.on_hand, after.committed], [before.on_hand - 2, before.committed]);
    const made = (await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId));
    assert.equal(made.length, 1);
    assert.equal(made[0].service, "manual");
    assert.equal(made[0].notify_customer, false);
    assert.ok((await w.events("orders/fulfilled")).some((e) => e.id === Number(order.legacyId)));
    assert.deepEqual(await w.violations(), []);
  });

  test("autoFulfill ALL with autoArchive fulfils and then closes the order in one go", async () => {
    await settings({ autoFulfill: "ALL", autoArchive: true });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.deepEqual([(await reload(order.id)).fulfillmentStatus, (await reload(order.id)).status], ["fulfilled", "closed"]);
    await settings({ autoArchive: false });
  });

  const settle = async (order: Awaited<ReturnType<typeof w.place>>) => {
    const succeeded = stripeEvent("checkout.session.async_payment_succeeded", sessionObject({
      checkoutId: order.checkoutId!, orgId: w.shop.orgId, sessionId: order.stripeCheckoutSessionId!, amountTotal: Number(order.totalMinor), paymentIntent: order.stripePaymentIntentId,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, succeeded)).status, 200);
  };

  test("a delayed payment that succeeds later is fulfilled the same way, when it is paid", async () => {
    await settings({ autoFulfill: "ALL" });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
    assert.deepEqual([(await reload(order.id)).financialStatus, (await reload(order.id)).fulfillmentStatus], ["pending", "unfulfilled"]);
    await settle(order);
    assert.deepEqual([(await reload(order.id)).financialStatus, (await reload(order.id)).fulfillmentStatus], ["paid", "fulfilled"]);
    await settings({ autoFulfill: "NONE" });
  });

  const charge = (paymentIntent: string, riskLevel?: string) => stripeEvent("charge.succeeded", {
    id: `ch_${paymentIntent}`, object: "charge", payment_intent: paymentIntent, metadata: { org_id: w.shop.orgId },
    ...(riskLevel ? { outcome: { risk_level: riskLevel, type: "authorized", ...(riskLevel === "unknown" ? { reason: "unknown_risk_level" } : {}) } } : {}),
  });

  for (const allowOversell of [false, true]) {
    test(`late payment after the stock sells out respects a location with overselling ${allowOversell ? "allowed" : "denied"}`, async () => {
      const { orgId, A, locationId } = w.shop;
      // Start with one unit, then let a different customer buy and ship it after expiry.
      const { on_hand } = await w.level(A.id);
      await w.ok("POST", "/inventory/adjustments", { name: "available", reason: "correction", changes: [{ inventoryItemId: A.id, locationId, delta: 1 - on_hand }] });
      const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: A, quantity: 1 }]);
      const paymentIntent = `pi_late_stock_${allowOversell}`;
      const session = sessionObject({ checkoutId: started.checkout.id, orgId, sessionId: started.sessionId,
        amountTotal: Number(started.checkout.totalMinor), paymentIntent });
      const expired = stripeEvent("checkout.session.expired", { ...session, status: "expired", payment_status: "unpaid", payment_intent: null });
      assert.equal((await deliver(w.app, orgId, expired)).status, 200);
      await settings({ autoFulfill: "ALL", autoArchive: true });
      await w.place([{ variant: A, quantity: 1 }]);
      assert.deepEqual(await w.level(A.id), { on_hand: 0, committed: 0, reserved: 0 });

      await w.db.update(inventoryLevels).set({ allowOversell }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, A.id), eq(inventoryLevels.locationId, locationId)));
      const completed = stripeEvent("checkout.session.completed", session);
      assert.equal((await deliver(w.app, orgId, completed)).status, 200);
      assert.equal((await deliver(w.app, orgId, charge(paymentIntent, "normal"))).status, 200);
      assert.equal((await deliver(w.app, orgId, completed)).status, 200);
      const [row] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
      const { order } = await w.ok("GET", `/orders/${row.number}`, undefined);
      assert.equal(order.financialStatus, "paid");
      if (allowOversell) {
        assert.deepEqual([order.fulfillmentStatus, order.status, order.attentionReason], ["fulfilled", "closed", null]);
      } else {
        assert.deepEqual([order.fulfillmentStatus, order.status], ["unfulfilled", "open"]);
        assert.match(order.attentionReason, /Stock not reserved/);
      }
      assert.deepEqual(await w.level(A.id), { on_hand: allowOversell ? -1 : 0, committed: 0, reserved: 0 });
      assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(row.legacyId)).length, allowOversell ? 1 : 0);
      assert.deepEqual(await w.violations(), []);
    });
  }

  test("a gift-card-only order is assessed before it can be fulfilled", async () => {
    await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
    await settings({ autoFulfill: "ALL", autoArchive: true });
    const { orgId, B } = w.shop;
    const email = "gift-card-review@example.com";
    for (let i = 0; i < 3; i++) await w.place([{ variant: B, quantity: 1 }], { email, paid: false });
    const code = "TESTCARDRISK0001";
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 60_000, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: {
      buyerIdentity: { email }, lines: [{ merchandiseId: B.gid, quantity: 51 }], giftCardCodes: [code],
    } });
    assert.deepEqual(userErrors, []);
    assert.ok(cart);
    const stock = await w.level(B.id);
    const started = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok([200, 303].includes(started.status), String(started.status));
    const session = w.stripe.last();
    const zero = sessionObject({ checkoutId: session.key, orgId, sessionId: session.id,
      amountTotal: 0, paymentIntent: null, paymentStatus: "no_payment_required", email });
    const completed = stripeEvent("checkout.session.completed", {
      ...zero, customer_details: { ...zero.customer_details, address: { ...zero.customer_details.address, country: "US" } },
    });
    assert.equal((await deliver(w.app, orgId, completed)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, session.id)));
    assert.deepEqual([order.financialStatus, order.riskLevel, order.fulfillmentStatus, order.status], ["paid", "HIGH", "unfulfilled", "open"]);
    assert.match(order.holdReason ?? "", /^Order risk is high/);
    assert.equal((await w.level(B.id)).on_hand, stock.on_hand);
    assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 0);
    assert.deepEqual(await w.violations(), []);
  });

  for (const chargeFirst of [false, true]) {
    test(`Radar holds a highest-risk order when its charge arrives ${chargeFirst ? "before" : "after"} checkout completion`, async () => {
      await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
      await settings({ autoFulfill: "ALL", autoArchive: true });
      const stockBefore = await w.level(w.shop.B.id);
      const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
      const paymentIntent = `pi_high_risk_${chargeFirst}`;
      const riskEvent = charge(paymentIntent, "highest");
      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
        amountTotal: Number(started.checkout.totalMinor), paymentIntent,
      }));
      if (chargeFirst) assert.equal((await deliver(w.app, w.shop.orgId, riskEvent)).status, 200);
      assert.equal((await deliver(w.app, w.shop.orgId, completed)).status, 200);
      const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
      assert.deepEqual([order.financialStatus, order.fulfillmentStatus, order.status], ["paid", "unfulfilled", "open"]);
      if (!chargeFirst) {
        assert.equal(order.holdReason, null);
        assert.equal((await deliver(w.app, w.shop.orgId, riskEvent)).status, 200);
      }
      const held = await reload(order.id);
      assert.match(held.holdReason ?? "", /^Order risk is high/);
      assert.equal(held.fulfillmentStatus, "unfulfilled");
      assert.equal((await w.level(w.shop.B.id)).on_hand, stockBefore.on_hand);
      const events = async () => (await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId));
      assert.equal((await events()).length, 0);

      const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
      const release = await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "staff", note: "Verified with the customer" }, staff.key);
      assert.equal(release.status, 202, JSON.stringify(release.json));
      await w.ok("POST", `/approvals/${release.json.requestId}/approve`, { note: "Release the hold" });
      const released = await reload(order.id);
      assert.deepEqual([released.holdReason, released.fulfillmentStatus, released.status], [null, "fulfilled", "closed"]);
      assert.equal((await w.level(w.shop.B.id)).on_hand, stockBefore.on_hand - 1);
      assert.equal((await events()).length, 1);

      assert.equal((await deliver(w.app, w.shop.orgId, riskEvent)).status, 200);
      assert.equal((await events()).length, 1);
      assert.equal((await w.level(w.shop.B.id)).on_hand, stockBefore.on_hand - 1);
      assert.deepEqual(await w.violations(), []);
    });
  }

  for (const riskLevel of ["unknown", "not_assessed", undefined] as const) {
    test(`a succeeded charge with ${riskLevel ?? "no outcome"} resumes a paid order waiting for Radar`, async () => {
      await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
      await settings({ autoFulfill: "ALL" });
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: `${riskLevel ?? "no-outcome"}@example.com` });
      const waiting = await reload(order.id);
      assert.deepEqual([waiting.financialStatus, waiting.holdReason, waiting.fulfillmentStatus], ["paid", null, "unfulfilled"]);

      assert.equal((await deliver(w.app, w.shop.orgId, charge(order.stripePaymentIntentId!, riskLevel))).status, 200);
      const fulfilled = await reload(order.id);
      assert.deepEqual([fulfilled.holdReason, fulfilled.fulfillmentStatus], [null, "fulfilled"]);
      assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 1);
    });
  }

  test("a not_assessed charge that arrives before checkout completion fulfils the order once (not_assessed is final)", async () => {
    await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
    await settings({ autoFulfill: "ALL" });
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    const paymentIntent = "pi_not_assessed_first";
    assert.equal((await deliver(w.app, w.shop.orgId, charge(paymentIntent, "not_assessed"))).status, 200);
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), paymentIntent,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, completed)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, completed)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.deepEqual([order.financialStatus, order.holdReason, order.fulfillmentStatus], ["paid", null, "fulfilled"]);
    assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 1);
  });

  test("concurrent checkout completion and a normal Radar outcome fulfil the order once", async () => {
    await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
    await settings({ autoFulfill: "ALL" });
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    const paymentIntent = "pi_simultaneous_radar";
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), paymentIntent,
    }));
    const receipts = await Promise.all([
      deliver(w.app, w.shop.orgId, completed),
      deliver(w.app, w.shop.orgId, charge(paymentIntent, "normal")),
    ]);
    assert.deepEqual(receipts.map((response) => response.status), [200, 200]);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.deepEqual([order.financialStatus, order.holdReason, order.fulfillmentStatus], ["paid", null, "fulfilled"]);
    assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 1);
  });

  for (const riskLevel of ["highest", "not_assessed"] as const) {
    test(`a delayed payment observes a ${riskLevel} Radar outcome`, async () => {
      await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
      await settings({ autoFulfill: "ALL" });
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
      const intent = order.stripePaymentIntentId!;
      assert.equal((await deliver(w.app, w.shop.orgId, charge(intent, riskLevel))).status, 200);
      assert.deepEqual([(await reload(order.id)).financialStatus, (await reload(order.id)).fulfillmentStatus], ["pending", "unfulfilled"]);
      await settle(order);
      const paid = await reload(order.id);
      if (riskLevel === "highest") {
        assert.deepEqual([paid.financialStatus, paid.fulfillmentStatus], ["paid", "unfulfilled"]);
        assert.match(paid.holdReason ?? "", /^Order risk is high/);
      } else {
        assert.deepEqual([paid.financialStatus, paid.holdReason, paid.fulfillmentStatus], ["paid", null, "fulfilled"]);
        assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 1);
      }
    });
  }

  test("an order that cannot be fulfilled (no active location) is still paid and left for a person: the refusal does not break the payment", async () => {
    await settings({ autoFulfill: "ALL" });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
    await w.t.pool.query("update base.cm__locations set active = false where org_id = $1", [w.shop.orgId]);
    try {
      await settle(order);
      const now = await reload(order.id);
      assert.deepEqual([now.financialStatus, now.fulfillmentStatus, now.status], ["paid", "unfulfilled", "open"]);
      assert.equal((await w.events("orders/paid")).filter((e) => e.id === Number(order.legacyId)).length, 1);
    } finally {
      await w.t.pool.query("update base.cm__locations set active = true where org_id = $1", [w.shop.orgId]);
      await settings({ autoFulfill: "NONE" });
    }
  });

  test("an order the engine holds for a person is never fulfilled or archived automatically, whatever the hold is", async () => {
    await settings({ autoFulfill: "ALL", autoArchive: true });
    try {
      for (const [label, extra] of [["Stripe charged more than the total", { cents: 100 }], ["Stripe reported another currency", { currency: "usd" }]] as const) {
        const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], `held-${label.length}@example.com`);
        const event = stripeEvent("checkout.session.completed", sessionObject({
          checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor) + ("cents" in extra ? extra.cents : 0),
          email: `held-${label.length}@example.com`, paymentIntent: `pi_held_${label.length}`, ...("currency" in extra ? { currency: extra.currency } : {}),
        }));
        assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
        const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
        assert.ok(order.holdReason, `${label}: the order is held`);
        assert.deepEqual([order.fulfillmentStatus, order.status], ["unfulfilled", "open"], label);
        assert.equal((await w.events("fulfillments/create")).filter((e) => e.order_id === Number(order.legacyId)).length, 0, label);
      }
      assert.deepEqual(await w.violations(), []);
    } finally { await settings({ autoFulfill: "NONE", autoArchive: false }); }
  });

  test("autoFulfill GIFT_CARDS fulfils only the gift card lines of a mixed order", async () => {
    await settings({ autoFulfill: "GIFT_CARDS" });
    const productId = randomUUIDv7();
    const variantId = randomUUIDv7();
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 700n, handle: "card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: variantId, legacyId: 701n, productId, title: "$25", position: 1, priceMinor: 2500n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    const card = { id: variantId, gid: "gid://shopify/ProductVariant/701", title: "$25" };
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: card, quantity: 1 }]);
    const now = await reload(order.id);
    assert.equal(now.fulfillmentStatus, "partial", "the tee is still to ship");
    const shipped = (await w.t.pool.query("select ol.product_title as t, fl.quantity from base.cm__fulfillment_lines fl join base.cm__order_lines ol on ol.id = fl.order_line_id where fl.order_id = $1", [order.id])).rows;
    assert.deepEqual(shipped.map((r) => r.t), ["Gift card"]);
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__order_gift_cards where order_id = $1", [order.id])).rows[0].n, 1, "and the card itself was issued");
    await settings({ autoFulfill: "NONE" });
  });

  test("customer accounts REQUIRED refuses a checkout that has no signed-in customer, and lets one through that has", async () => {
    await w.ok("PATCH", "/customer-account/settings", { customerAccounts: "REQUIRED" });
    const guest = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }]);
    const refused = await w.app.request(`/checkout/${guest.token}?key=${guest.key}`);
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /Sign in to your account to check out/);
    const [{ id: customerId }] = await w.db.insert(customers).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 9100n, email: "member@example.com" }).returning({ id: customers.id });
    const member = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }]);
    const sessionId = randomUUIDv7();
    const [token] = await w.db.insert(customerTokens).values({
      orgId: w.shop.orgId, id: randomUUIDv7(), sessionId, customerId, clientId: "test-client", accessSha256: randomUUIDv7(), refreshSha256: randomUUIDv7(),
      accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 86_400_000),
    }).returning();
    await w.db.update(carts).set({ verifiedCustomerId: customerId, verifiedSessionId: sessionId }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, member.id)));
    const allowed = await w.app.request(`/checkout/${member.token}?key=${member.key}`);
    assert.ok([200, 303].includes(allowed.status), String(allowed.status));
    // A sign-in that was logged out no longer counts, though the cart still names its customer.
    const stale = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }]);
    await w.db.update(carts).set({ verifiedCustomerId: customerId, verifiedSessionId: sessionId }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, stale.id)));
    await w.db.update(customerTokens).set({ revokedAt: new Date() }).where(and(eq(customerTokens.orgId, w.shop.orgId), eq(customerTokens.id, token.id)));
    assert.equal((await w.app.request(`/checkout/${stale.token}?key=${stale.key}`)).status, 403, "logged out");
    await w.ok("PATCH", "/customer-account/settings", { customerAccounts: "OPTIONAL" });
    const guestAgain = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }]);
    assert.ok([200, 303].includes((await w.app.request(`/checkout/${guestAgain.token}?key=${guestAgain.key}`)).status));
  });
});
