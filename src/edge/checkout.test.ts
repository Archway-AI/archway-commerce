// Checkout edge cases a real store meets, on the real checkout and Stripe webhook routes with a fake Stripe: prices and stock that move under a
// shopper, totals Stripe cannot take, a card that fails and is tried again, a shopper who comes back, and the events Stripe sends that this
// shop does not act on (disputes). Compare with Shopify's checkout and its Payments disputes.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, levelOf, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { signPayload } from "../checkout/stripe.ts";
import { WEBHOOK_SECRET } from "../checkout/test-support.ts";
import { carts, checkouts, inventoryAdjustments, orderLines, orders, outbox, providerEvents } from "../db/schema.ts";
import { randomUUIDv7 } from "node:crypto";
import { setLogSink } from "../ops/log.ts";

describe("checkout edge cases", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;

  const ordersOf = () => t.db.select().from(orders).where(eq(orders.orgId, shop.orgId)).orderBy(asc(orders.number));
  const checkoutsOf = () => t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId)).orderBy(asc(checkouts.createdAt));
  const visit = (cart: { token: string; key: string }) => app.request(`/checkout/${cart.token}?key=${cart.key}`);
  const completed = (c: Awaited<ReturnType<typeof beginCheckout>>, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over }));
  const healthy = async () => { const violations = await checkInvariants(t.pool); assert.equal(violations.length, 0, formatViolations(violations)); };

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("eck"); });
  after(async () => { await t.drop(); restoreLog(); });
  const newShop = (opts: Parameters<typeof seedShop>[1] = {}) => seedShop(t.db, { stockA: 3, ...opts });
  beforeEach(async () => {
    shop = await newShop();
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  test("a price changed after checkout started does not change what that session charges; the next visit is priced again", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    assert.equal(c.checkout.totalMinor, 1500n);
    await t.pool.query("update base.cm__variants set price_minor = 3000 where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    const items = (c.session.params.line_items ?? []) as { price_data: { unit_amount: number } }[];
    assert.equal(items[0].price_data.unit_amount, 1000, "the session Stripe holds still says 10.00");

    assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
    const [order] = await ordersOf();
    assert.deepEqual([order.totalMinor, order.financialStatus, order.attentionReason, order.holdReason], [1500n, "paid", null, null], "the shopper pays what they were shown");
    const [line] = await t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    assert.equal(line.unitPriceMinor, 1000n);

    const second = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    assert.equal(second.checkout.totalMinor, 3500n, "a new checkout starts from today's price");
    const again = await visit(second.cart);
    assert.equal(again.status, 200);
    const open = (await checkoutsOf()).filter((x) => x.status === "open");
    assert.equal(open.length, 1);
    assert.equal(stripe.sessions.get(second.sessionId)!.status, "expired", "coming back ended the earlier session and made one at the same price");
    await healthy();
  });

  test("stock taken away between the cart and the payment page: the checkout is refused, nothing is held, nothing goes to Stripe", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    await t.pool.query("update base.cm__inventory_levels set on_hand = 0 where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id]);
    await t.db.insert(inventoryAdjustments).values({ orgId: shop.orgId, id: randomUUIDv7(), variantId: shop.A.id, locationId: shop.locationId, onHandDelta: -3, reason: "correction" });
    const res = await visit(cart);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /out of stock/);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    assert.equal(stripe.sessions.size, 0);
    assert.deepEqual(await checkoutsOf(), []);
    const [row] = await t.db.select().from(carts).where(eq(carts.id, cart.id));
    assert.notEqual(row.status, "completed", "the cart stays, so the shopper can change it");
  });

  test("a 100 percent code with shipping still due is charged the shipping; a code that covers everything is placed with no session", async () => {
    const paid = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["FREE"]);
    assert.deepEqual([paid.checkout.discountMinor, paid.checkout.shippingMinor, paid.checkout.totalMinor], [1000n, 500n, 500n]);
    assert.equal(stripe.coupons.at(-1)!.amount_off, 1000, "Stripe is given a coupon for the goods only");
    assert.equal(paid.session.params.shipping_options?.[0].shipping_rate_data?.fixed_amount?.amount, 500);

    assert.equal(stripe.sessions.size, 1, "the first cart paid shipping, so Stripe has its session; a cart that totals zero gets none (src/edge/zero-total.test.ts)");
    await healthy();
  });

  test("a cart whose total is under the smallest charge Stripe takes is refused before stock is held, in the shopper's words", async () => {
    await t.pool.query("update base.cm__variants set price_minor = 20 where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    await t.pool.query("update base.cm__shops set flat_shipping_minor = 0 where org_id = $1", [shop.orgId]);
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const res = await visit(cart);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /smallest payment/);
    assert.equal(stripe.sessions.size, 0);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 0);

    await t.pool.query("update base.cm__variants set price_minor = 50 where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    assert.equal((await visit(cart)).status, 200, "exactly the minimum is allowed");
    await healthy();
  });

  test("a currency outside the verified list is refused for zero-decimal, three-decimal and odd currencies alike, before anything is held", async () => {
    for (const currency of ["JPY", "KRW", "VND", "BHD", "KWD", "ISK", "CLP", "HUF", "TWD"]) {
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      await t.pool.query("update base.cm__carts set currency = $2 where id = $1", [cart.id, currency]);
      const res = await visit(cart);
      assert.equal(res.status, 409, currency);
      assert.match(await res.text(), new RegExp(currency));
    }
    assert.equal(stripe.sessions.size, 0);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 0);
  });

  test("an item whose price is in another currency than the cart, or that was archived after it went in the cart, makes the checkout unavailable", async () => {
    const wrongCurrency = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    await t.pool.query("update base.cm__variants set currency = 'USD' where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    assert.equal((await visit(wrongCurrency)).status, 409);
    await t.pool.query("update base.cm__variants set currency = 'CAD' where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    const archived = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    await t.pool.query("update base.cm__products set status = 'archived' where org_id = $1", [shop.orgId]);
    const res = await visit(archived);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /no longer available/);
    assert.equal(stripe.sessions.size, 0);
  });

  test("a card that is declined leaves the checkout open and held; the shopper tries again on a fresh session and one order results", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    const declined = stripeEvent("payment_intent.payment_failed", { id: "pi_declined", object: "payment_intent", metadata: { org_id: shop.orgId, checkout_id: c.checkout.id }, last_payment_error: { code: "card_declined" } });
    const res = await deliver(app, shop.orgId, declined);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { receipt: string }).receipt, "processed", "a declined card is recorded (cm__payment_attempts) and announced, and nothing is released");
    assert.equal((await checkoutsOf())[0].status, "open");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1, "the unit stays held");

    const retry = await visit(c.cart);
    assert.equal(retry.status, 200);
    const all = await checkoutsOf();
    assert.deepEqual(all.map((x) => x.status), ["expired", "open"], "the old session is closed and a new one made");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1, "still one unit held, not two");
    const fresh = stripe.last();
    assert.notEqual(fresh.id, c.sessionId);

    const second = { ...c, checkout: all[1], sessionId: fresh.id };
    assert.equal((await deliver(app, shop.orgId, completed(second, { paymentIntent: "pi_second_try" }))).status, 200);
    const orderRows = await ordersOf();
    assert.equal(orderRows.length, 1);
    assert.deepEqual([orderRows[0].financialStatus, orderRows[0].stripePaymentIntentId], ["paid", "pi_second_try"]);
    await healthy();
  });

  test("a shopper who comes back to the link of a paid cart goes to its order's thank-you page and cannot start a second payment", async () => {
    // The browser that paid holds the cookie its thank-you page set; without it the link shows the paid card. Neither pays again.
    const browser = testApp(t.db, fakeDeps(stripe, { statusLinkSecret: "edge-checkout-test-secret-0123456789abcdef" }));
    const c = await beginCheckout(browser, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(browser, shop.orgId, completed(c));
    const cookie = (await browser.request(`/orders/thanks?session_id=${c.sessionId}`)).headers.getSetCookie()[0]?.split(";")[0];
    assert.ok(cookie, "the thank-you page sets the cart's cookie");
    const sessionsBefore = stripe.sessions.size;
    const again = await browser.request(`/checkout/${c.cart.token}?key=${c.cart.key}`, { headers: { cookie } });
    assert.equal(again.status, 303);
    assert.equal(again.headers.get("location"), `http://store.test/orders/thanks?session_id=${c.sessionId}`);
    assert.equal((await browser.request(`/checkout/${c.cart.token}?key=${c.cart.key}`)).status, 409, "without the cookie: the paid card");
    assert.equal(stripe.sessions.size, sessionsBefore, "no new session");
    assert.equal((await ordersOf()).length, 1);
    await healthy();
  });

  test("an event type this shop does not act on is acknowledged with 200 and kept as a stub, so Stripe stops retrying it", async () => {
    for (const type of ["customer.created", "setup_intent.created", "price.updated", "invoice.finalized", "payout.reconciliation_completed", "charge.captured"]) {
      const event = stripeEvent(type, { id: "obj_1", object: type.split(".")[0], metadata: { org_id: shop.orgId } });
      const res = await deliver(app, shop.orgId, event);
      assert.equal(res.status, 200, type);
      assert.equal(((await res.json()) as { receipt: string }).receipt, "ignored", type);
      const [row] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
      assert.notEqual(row.processedAt, null, type);
      assert.match(row.lastError ?? "", /not an event this shop acts on/, type);
    }
  });

  test("CHK-26 a paid session with no email at all still makes the order (email null, flagged for a person), and nothing is mailed to nobody", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const object = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: 1500 }) as Record<string, any>;
    object.customer_details = { ...object.customer_details, email: null };
    const event = stripeEvent("checkout.session.completed", object);
    const res = await deliver(app, shop.orgId, event);
    assert.equal(res.status, 200);
    const [order] = await ordersOf();
    assert.deepEqual([order.email, order.customerId, order.financialStatus, order.capturedMinor], [null, null, "paid", 1500n]);
    assert.match(order.attentionReason ?? "", /no email/i);
    const [row] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.eventId, event.id)));
    assert.notEqual(row.processedAt, null);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).committed, 1);
    assert.equal((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/create")))).length, 1);
    const page = await app.request(`/orders/thanks?session_id=${c.sessionId}`);
    assert.equal(page.status, 200, "the thank-you page renders without an email");
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  });

  test("a checkout started without an email takes it from Stripe's page: the order carries the address the shopper typed, in lower case", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    assert.equal(c.session.params.customer_email, undefined, "no address to prefill");
    await deliver(app, shop.orgId, completed(c, { email: "Typed.At.Stripe@Example.COM" }));
    const [order] = await ordersOf();
    assert.equal(order.email, "typed.at.stripe@example.com");
  });

  test("an event for an org that does not exist is a 404, a malformed org id too, and nothing is stored", async () => {
    const event = stripeEvent("checkout.session.completed", { id: "cs_x", object: "checkout.session" });
    for (const orgId of ["00000000-0000-4000-8000-00000000dead", "not-a-uuid", "../../etc/passwd"]) {
      const body = JSON.stringify(event);
      const res = await app.request(`/webhooks/stripe/${encodeURIComponent(orgId)}`, { method: "POST", body, headers: { "stripe-signature": signPayload(body, WEBHOOK_SECRET) } });
      assert.equal(res.status, 404, orgId);
    }
    const { rows } = await t.pool.query("select count(*)::int as n from base.cm__provider_events where event_id = $1", [event.id]);
    assert.equal(rows[0].n, 0);
  });
});
