// CAT-08 / CHK-06: a cart that totals zero is placed with no Stripe session. Stripe's docs do not define a payment-mode Checkout Session with a total of 0:
// `payment_method_collection=if_required` ("Checkout will not collect a payment method when the total due is 0") is documented for subscription mode only
// (https://docs.stripe.com/api/checkout/sessions/create), and the minimum charge is 0.50 USD with a zero exception for subscriptions only
// (https://docs.stripe.com/currencies). Shopify completes a free order with no payment step. So Archway makes the order itself.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, fakeDeps, levelOf, newCart, seedShop, testApp, testDatabase, usedCount } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { carts, checkouts, orders, outbox, paymentTransactions } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";

describe("zero-total checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("zt"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3, flatShippingMinor: 0n });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe, { statusLinkSecret: "zero-total-test-secret-0123456789abcdef" }));
  });
  const visit = (c: { token: string; key: string }, cookie?: string) => app.request(`/checkout/${c.token}?key=${c.key}`, cookie ? { headers: { cookie } } : {});
  const confirmReview = async (c: { token: string; key: string }) => {
    const review = await visit(c);
    assert.equal(review.status, 200);
    const html = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
    assert.ok(action && confirmToken, "expected review confirmation form");
    return await app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
  };
  const healthy = async () => { const v = await checkInvariants(t.pool); assert.equal(v.length, 0, formatViolations(v)); };
  const digital = () => t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [shop.orgId]);
  const address = (cartId: string) => t.pool.query(`update base.cm__carts set delivery_address = $2 where org_id = $1 and id = (select id from base.cm__carts where org_id = $1 order by created_at desc limit 1)`,
    [shop.orgId, JSON.stringify({ firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", countryCode: "CA", provinceCode: "ON", zip: "M5V 1A1" })]).then(() => cartId);

  test("a code that covers everything reviews on GET and places on POST: no Stripe session, paid, stock committed, code counted, thank-you page works", async () => {
    await digital();
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }], ["FREE"], "Free@Example.com");
    const res = await confirmReview(cart);
    assert.equal(res.status, 303);
    assert.equal(stripe.sessions.size, 0, "Stripe was not asked");
    assert.equal(stripe.coupons.length, 0);

    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.deepEqual([order.totalMinor, order.financialStatus, order.capturedMinor, order.stripePaymentIntentId, order.holdReason, order.attentionReason, order.email], [0n, "paid", 0n, null, null, null, "free@example.com"]);
    assert.equal((await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orgId, shop.orgId))).length, 0, "no money moved, so no transaction");
    const level = await levelOf(t.db, shop.orgId, shop.B.id);
    assert.deepEqual([level.reserved, level.committed], [0, 2], "the hold became a sale");
    assert.equal(await usedCount(t.db, shop.orgId, "FREE"), 1);
    const [cartRow] = await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId));
    assert.equal(cartRow.status, "completed");
    assert.ok((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "orders/paid")))).length === 1);

    const where = res.headers.get("location")!;
    assert.match(where, /\/orders\/thanks\?session_id=free_/);
    const thanks = await app.request(new URL(where).pathname + new URL(where).search);
    assert.equal(thanks.status, 200);
    assert.match(await thanks.text(), new RegExp(`#${order.number}`));
    // The cart is paid: a second visit makes no second order and sends nothing again. The browser that placed it holds the cookie its thank-you
    // page set and goes to the same receipt; anyone else holding the link gets the paid card.
    const cookie = thanks.headers.getSetCookie().find((c) => c.startsWith(`cm_checkout_done_${cart.id}=`))?.split(";")[0];
    assert.ok(cookie, "the thank-you page sets the cart's cookie");
    const outboxBefore = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).length;
    const again = await visit(cart, cookie);
    assert.equal(again.status, 303);
    assert.equal(again.headers.get("location"), where, "the same receipt");
    assert.equal((await visit(cart)).status, 409, "without the cookie: the paid card");
    assert.equal((await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId))).length, 1);
    assert.equal((await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).length, outboxBefore, "no new event");
    await healthy();
  });

  test("a free cart with goods to ship needs the buyer's email and a delivery address; without them it is refused before stock is held", async () => {
    const noEmail = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"]);
    const refused = await visit(noEmail);
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /email/i);
    const noAddress = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "a@example.com");
    const second = await visit(noAddress);
    assert.equal(second.status, 409);
    assert.match(await second.text(), /address/i);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 0, "nothing is held");
    assert.equal(await usedCount(t.db, shop.orgId, "FREE"), 0, "no use is counted");
    assert.equal(stripe.sessions.size, 0);

    const ok = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "a@example.com");
    await address(ok.id);
    assert.equal((await confirmReview(ok)).status, 303);
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.deepEqual([order.financialStatus, order.shippingAddress?.city], ["paid", "Toronto"]);
    await healthy();
  });

  test("a free product with no discount is the same path; a cart with something to pay still goes to Stripe", async () => {
    await digital();
    await t.pool.query("update base.cm__variants set price_minor = 0 where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
    assert.equal((await confirmReview(await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "free@example.com"))).status, 303);
    assert.equal(stripe.sessions.size, 0);
    const paying = await visit(await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "pay@example.com"));
    assert.equal(paying.status, 200);
    assert.equal(stripe.sessions.size, 1, "a total above zero is still a Stripe session");
    assert.equal((await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.status, "open")))).length, 1);
  });
});
