import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { deliver, fakeDeps, FakeStripe, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { replayStripeEvents } from "../ops/replay.ts";
import { sweepStripeTax } from "../checkout/tax-sale.ts";
import { ADMIN_KEY, cartFixture } from "./cart-test-support.ts";

describe("gift cards on a cart", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let stripe: FakeStripe;
  const { setup, create, card, line } = cartFixture();
  beforeEach(async () => { ({ t, shop, app, stripe } = await setup()); });

  for (const [gift, due] of [[1200, 300], [2000, 0]]) {
    test(`checkout settles ${1500 - due} from the gift card and ${due} from Stripe`, async () => {
      const issued = await card(gift, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      const started = await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      assert.ok([200, 303].includes(started.status));
      const session = stripe.last();
      const items = session.params.line_items!.reduce((sum, l) => sum + l.quantity! * l.price_data!.unit_amount!, 0);
      const shipping = session.params.shipping_options?.[0].shipping_rate_data?.fixed_amount?.amount ?? 0;
      assert.equal(items + shipping - Number(stripe.coupons[0].amount_off), due);
      const balance = async () => Number((await t.pool.query("select balance_minor from base.cm__gift_cards where id=$1", [issued.id])).rows[0].balance_minor);
      assert.equal(await balance(), gift - 1500 + due);
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id,
        amountTotal: due, paymentIntent: due ? "pi_partial" : null, paymentStatus: due ? "paid" : "no_payment_required" }));
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      const [order] = (await t.pool.query("select * from base.cm__orders where org_id=$1", [shop.orgId])).rows;
      assert.deepEqual([order.captured_minor, order.total_minor, order.hold_reason, order.financial_status], ["1500", "1500", null, "paid"]);
      const sales = (await t.pool.query("select provider, amount_minor from base.cm__payment_transactions where order_id=$1 order by provider", [order.id])).rows;
      assert.deepEqual(sales, [{provider: "gift_card", amount_minor: String(1500 - due)}, ...(due ? [{provider: "stripe", amount_minor: String(due)}] : [])]);
      // The thank-you page names each tender with what it took, not the whole amount against the card.
      const thanks = await app.request(`/orders/thanks?session_id=${encodeURIComponent(session.id)}`);
      assert.equal(thanks.status, 200);
      const paid = /<dt>Payment method<\/dt><dd>(.*?)<\/dd>/.exec(await thanks.text())?.[1];
      assert.equal(paid, ["Gift card ending in 0013 &middot; CA$" + ((1500 - due) / 100).toFixed(2), ...(due ? ["CA$" + (due / 100).toFixed(2)] : [])].join("<br>"));
      const key = randomUUIDv7();
      const refund = (idempotencyKey: string) => app.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.id}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
        body: JSON.stringify({amountMinor: 1400, reason: "Return"}),
      });
      const credited = gift - 1500 + due + Math.min(1500 - due, 1400);
      if (due) {
        stripe.refundFault = "timeout_after";
        assert.equal((await refund(key)).status, 502);
        assert.equal(await balance(), credited, "the gift credit is committed before Stripe is asked, so a Stripe timeout does not undo it");
      }
      assert.equal((await refund(key)).status, 201);
      assert.equal((await refund(key)).status, 201);
      assert.equal(await balance(), credited);
      assert.deepEqual(stripe.refundCalls.map(r => r.params.amount), due ? [200] : []);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  }

  test("a card that would leave less than Stripe's minimum pays less, so the session is chargeable", async () => {
    const issued = await card(1475, "CHECKOUT-CARD-00020");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00020"] });
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    assert.ok([200, 303].includes((await app.request(`/checkout/${tokenPart}?key=${keyPart}`)).status));
    const session = stripe.last();
    const items = session.params.line_items!.reduce((sum, l) => sum + l.quantity! * l.price_data!.unit_amount!, 0);
    const shipping = session.params.shipping_options?.[0].shipping_rate_data?.fixed_amount?.amount ?? 0;
    assert.equal(stripe.coupons[0].amount_off, 1450);
    assert.equal(items + shipping - Number(stripe.coupons[0].amount_off), 50, "the amount due is the CAD minimum, not 25");
    const [checkout] = (await t.pool.query("select gift_card_minor from base.cm__checkouts where org_id=$1", [shop.orgId])).rows;
    assert.equal(checkout.gift_card_minor, "1450");
    const [balance] = (await t.pool.query("select balance_minor from base.cm__gift_cards where id=$1", [issued.id])).rows;
    assert.equal(balance.balance_minor, "25", "the card keeps what it did not pay");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("with two cards the later one gives back the difference", async () => {
    const a = await card(1000, "CHECKOUT-CARD-00021");
    const b = await card(490, "CHECKOUT-CARD-00022");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00021", "CHECKOUT-CARD-00022"] });
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    assert.equal(stripe.coupons[0].amount_off, 1450);
    const balances = (await t.pool.query("select id, balance_minor from base.cm__gift_cards where org_id=$1", [shop.orgId])).rows;
    assert.equal(balances.find(r => r.id === a.id).balance_minor, "0");
    assert.equal(balances.find(r => r.id === b.id).balance_minor, "40");
  });

  test("two cards cover discounted merchandise, delivery and the quoted tax", async () => {
    await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
    stripe.taxAmount = 155;
    await card(1200, "CHECKOUT-CARD-00013");
    await card(1000, "CHECKOUT-CARD-00014");
    const { cart } = await create({ lines: [line(shop.B)], discountCodes: ["SAVE10"], giftCardCodes: ["CHECKOUT-CARD-00013", "CHECKOUT-CARD-00014"],
      buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }] } });
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    const session = stripe.last();
    assert.deepEqual([stripe.taxCalls[0].line_items[0].amount, stripe.taxCalls[0].shipping_cost?.amount], [900, 500]);
    assert.deepEqual([session.params.automatic_tax, stripe.coupons[0].amount_off, stripe.coupons[0].currency], [undefined, 1655, "cad"]);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id,
      amountTotal: 0, paymentIntent: null, paymentStatus: "no_payment_required" }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [order] = (await t.pool.query("select * from base.cm__orders where org_id=$1", [shop.orgId])).rows;
    assert.equal(stripe.taxSales.get(order.id), "taxcalc_test");
    assert.deepEqual([order.tax_minor, order.shipping_minor, order.captured_minor, order.financial_status, order.hold_reason], ["155", "500", "1555", "paid", null]);
    const amounts = (await t.pool.query("select amount_minor from base.cm__payment_transactions where order_id=$1 order by amount_minor", [order.id])).rows;
    assert.deepEqual(amounts.map(r => r.amount_minor), ["355", "1200"]);
    const [paidLine] = (await t.pool.query("select tax_minor, tax_reference from base.cm__order_lines where org_id=$1 and order_id=$2", [shop.orgId, order.id])).rows;
    assert.deepEqual(paidLine, { tax_minor: "100", tax_reference: stripe.taxCalls[0].line_items[0].reference });
  });

  test("checkout.session.async_payment_failed returns the held gift card funds", async () => {
    await card(500, "CHECKOUT-CARD-00013");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    const session = stripe.last();
    const object = sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000, paymentStatus: "unpaid" });
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", object))).status, 200);
    const [balance] = (await t.pool.query("select balance_minor from base.cm__gift_cards where org_id=$1", [shop.orgId])).rows;
    assert.equal(balance.balance_minor, "500");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  describe("a card decline", () => {
    const declined = async () => {
      await card(500, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const object = sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000, paymentIntent: "pi_retry", paymentStatus: "unpaid" });
      for (const [i, code] of ["incorrect_cvc", "card_declined", "insufficient_funds"].entries()) {
        const failed = stripeEvent("payment_intent.payment_failed", { id: "pi_retry", metadata: object.metadata, last_payment_error: { code } });
        assert.equal((await deliver(app, shop.orgId, failed)).status, 200, `decline ${i}`);
      }
      return { session, object };
    };
    const state = async () => ({
      checkout: (await t.pool.query("select status, close_requested_at from base.cm__checkouts where org_id=$1", [shop.orgId])).rows[0],
      ledger: (await t.pool.query("select kind, amount_minor from base.cm__gift_card_ledger where org_id=$1 order by id", [shop.orgId])).rows.map(r => [r.kind, r.amount_minor]),
      reserved: (await t.pool.query("select status, sum(quantity)::int as n from base.cm__inventory_reservations where org_id=$1 group by status", [shop.orgId])).rows.map(r => [r.status, r.n]),
    });

    test("keeps the session, the gift card hold and the stock reservation; the shopper retries on the same session and one order results", async () => {
      const { session, object } = await declined();
      const held = await state();
      assert.deepEqual([held.checkout.status, held.checkout.close_requested_at], ["open", null]);
      assert.deepEqual(held.ledger, [["issue", "500"], ["pending", "-500"]]);
      assert.deepEqual(held.reserved, [["active", 1]]);
      assert.equal(stripe.sessions.get(session.id)!.status, "open", "the decline did not expire the session");

      const completed = stripeEvent("checkout.session.completed", { ...object, payment_status: "paid", amount_total: 500 });
      for (let i = 0; i < 2; i++) assert.equal((await deliver(app, shop.orgId, completed)).status, 200);
      const orders = (await t.pool.query("select id from base.cm__orders where org_id=$1", [shop.orgId])).rows;
      assert.equal(orders.length, 1);
      const after = await state();
      assert.deepEqual(after.ledger, [["issue", "500"], ["pending", "-500"], ["commit", "0"]]);
      const sales = (await t.pool.query("select amount_minor from base.cm__payment_transactions where order_id=$1 and provider='gift_card' and kind='sale'", [orders[0].id])).rows;
      assert.deepEqual(sales.map(r => r.amount_minor), ["500"]);
      assert.deepEqual(after.reserved, [["consumed", 1]]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("then the session expiring releases the hold and the stock exactly once", async () => {
      const { session } = await declined();
      const expired = stripeEvent("checkout.session.expired", sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000 }));
      for (let i = 0; i < 2; i++) assert.equal((await deliver(app, shop.orgId, expired)).status, 200);
      const done = await state();
      assert.equal(done.checkout.status, "expired");
      assert.deepEqual(done.ledger, [["issue", "500"], ["pending", "-500"], ["release", "500"]]);
      assert.deepEqual(done.reserved, [["released", 1]]);
      const [level] = (await t.pool.query("select reserved from base.cm__inventory_levels where org_id=$1 and variant_id=$2", [shop.orgId, shop.B.id])).rows;
      assert.equal(level.reserved, 0);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  });

  describe("the single-use coupon", () => {
    const started = async () => {
      await card(500, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      return stripe.last();
    };
    const expire = (session: Awaited<ReturnType<typeof started>>) =>
      deliver(app, shop.orgId, stripeEvent("checkout.session.expired", sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000 })));

    test("expires when the session does, and is deleted when the session expires", async () => {
      const session = await started();
      assert.equal(stripe.coupons[0].redeem_by, session.params.expires_at);
      assert.equal(stripe.coupons[0].max_redemptions, 1);
      assert.equal((await expire(session)).status, 200);
      assert.deepEqual(stripe.deletedCoupons, [`ck-${session.key}`]);
    });

    test("is not deleted by a decline, and a deletion that fails changes nothing", async () => {
      const session = await started();
      const failed = stripeEvent("payment_intent.payment_failed", { id: "pi_x", metadata: sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 1000 }).metadata });
      assert.equal((await deliver(app, shop.orgId, failed)).status, 200);
      assert.deepEqual(stripe.deletedCoupons, []);
      stripe.failDeleteCoupon = true;
      assert.equal((await expire(session)).status, 200, "the event is processed though Stripe could not delete the coupon");
      const rows = (await t.pool.query("select kind from base.cm__gift_card_ledger where org_id=$1 order by id", [shop.orgId])).rows;
      assert.deepEqual(rows.map(r => r.kind), ["issue", "pending", "release"]);
    });

    test("is deleted when Stripe cannot make the session", async () => {
      await card(500, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      stripe.failCreate = true;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      assert.equal(stripe.deletedCoupons.length, 1);
    });
  });

  describe("a mixed-tender refund when Stripe or the report step fails", () => {
    /** A CAD 15.00 order paid with CAD 12.00 from a gift card and CAD 3.00 through Stripe. */
    const place = async (gift = 1200) => {
      const due = 1500 - Math.min(gift, 1500);
      const issued = await card(gift, "CHECKOUT-CARD-00013");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["CHECKOUT-CARD-00013"] });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: due,
        paymentIntent: due ? "pi_mixed" : null, paymentStatus: due ? "paid" : "no_payment_required" }));
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const [order] = (await t.pool.query("select * from base.cm__orders where org_id=$1", [shop.orgId])).rows;
      return { order, issued };
    };
    const refund = (target: typeof app, orderId: string, key: string, amountMinor = 1400) => target.request(`/admin/v1/orgs/${shop.orgId}/orders/${orderId}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ amountMinor, reason: "Return" }),
    });
    const balance = async (id: string) => Number((await t.pool.query("select balance_minor from base.cm__gift_cards where id=$1", [id])).rows[0].balance_minor);
    const requestRow = async (key: string) => (await t.pool.query("select id, status, claimed_at from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [shop.orgId, key])).rows[0];

    for (const fault of ["timeout_after", "timeout_before"] as const) {
      test(`a Stripe timeout (${fault}) leaves the request open; the same key finishes it with one Stripe refund in all`, async () => {
        const { order, issued } = await place();
        const key = randomUUIDv7();
        stripe.refundFault = fault;
        const first = await refund(app, order.id, key);
        assert.equal(first.status, 502);
        assert.match(((await first.json()) as any).error, /Idempotency-Key/);
        const open = await requestRow(key);
        assert.deepEqual([open.status, open.claimed_at], ["outcome_unknown", null], "not failed: Stripe may have refunded");
        assert.equal(await balance(issued.id), 1200, "the gift credit is committed");
        const pending = (await t.pool.query("select status, stripe_refund_id, amount_minor from base.cm__refunds where org_id=$1 and gift_transaction_id is null", [shop.orgId])).rows;
        assert.deepEqual(pending, [{ status: "pending", stripe_refund_id: null, amount_minor: "200" }]);
        assert.deepEqual(await checkInvariants(t.pool), []);

        const second = await refund(app, order.id, key);
        assert.equal(second.status, 201);
        assert.equal(((await second.json()) as any).refund.status, "succeeded");
        assert.deepEqual(stripe.refundCalls.map(c => [c.params.amount, c.key]), [[200, open.id]], "one Stripe refund in all");
        const [row] = (await t.pool.query("select refunded_minor, financial_status from base.cm__orders where id=$1", [order.id])).rows;
        assert.deepEqual([row.refunded_minor, row.financial_status], ["1400", "partially_refunded"]);
        assert.equal((await requestRow(key)).status, "executed");
        assert.deepEqual(await checkInvariants(t.pool), []);
      });
    }

    test("a re-issue under a new key after an unknown outcome cannot refund the Stripe share twice", async () => {
      const { order } = await place();
      const key = randomUUIDv7();
      stripe.refundFault = "timeout_after";
      assert.equal((await refund(app, order.id, key)).status, 502);
      // 1500 captured, 1200 credited to the card, 200 pending at Stripe: only 100 is left to refund, whatever the key.
      const reissue = await refund(app, order.id, randomUUIDv7(), 1400);
      assert.equal(reissue.status, 409);
      assert.match(((await reissue.json()) as any).error, /100 \(minor units\) left to refund/);
      assert.equal(stripe.refundCalls.length, 1);
      assert.equal((await refund(app, order.id, key)).status, 201);
      assert.equal(stripe.refundCalls.length, 1);
      assert.equal((await refund(app, order.id, randomUUIDv7(), 100)).status, 201, "the rest can still be refunded");
      assert.deepEqual(stripe.refundCalls.map(c => c.params.amount), [200, 100]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("Stripe refusing its share outright fails the request, keeps the gift credit and frees the pending amount", async () => {
      const { order, issued } = await place();
      stripe.refundFault = "rejected";
      const key = randomUUIDv7();
      const res = await refund(app, order.id, key);
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as any).error, /gift card part was already returned/);
      assert.equal((await requestRow(key)).status, "failed");
      assert.equal(await balance(issued.id), 1200);
      assert.equal((await t.pool.query("select 1 from base.cm__refunds where org_id=$1 and gift_transaction_id is null", [shop.orgId])).rowCount, 0);
      assert.equal((await refund(app, order.id, randomUUIDv7(), 300)).status, 201, "the 300 that is still left can be refunded");
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("a report that died after the commit is re-run and returns the stored result, not a ledger error", async () => {
      const { order, issued } = await place();
      const gov = standaloneGovernance(t.db);
      let dropReport = true;
      const flaky = Object.assign(Object.create(gov) as typeof gov, { report: async (...a: Parameters<typeof gov.report>) => {
        if (dropReport) { dropReport = false; throw new Error("the process died before it reported"); }
        return gov.report(...a);
      } });
      const flakyApp = await createApp(t.db, fakeDeps(stripe), { ...opsDepsFromEnv({}, t.db), governance: flaky });
      const key = randomUUIDv7();
      const first = await refund(flakyApp, order.id, key);
      assert.equal(first.status, 201, "the caller still gets the answer the executor made");
      const firstBody = (await first.json()) as any;
      const stuck = await requestRow(key);
      assert.deepEqual([stuck.status, stuck.claimed_at !== null], ["approved", true], "the report never arrived");
      assert.equal((await refund(flakyApp, order.id, key)).status, 409, "a live claim is not run twice");
      await t.pool.query("update base.cm__gov_requests set claimed_at = now() - interval '10 minutes' where id=$1", [stuck.id]);

      const rerun = await refund(flakyApp, order.id, key);
      assert.equal(rerun.status, 201);
      const rerunBody = (await rerun.json()) as any;
      assert.deepEqual(rerunBody.allocation, firstBody.allocation);
      assert.deepEqual([rerunBody.refund.id, rerunBody.refund.status, rerunBody.refund.amountMinor], [firstBody.refund.id, firstBody.refund.status, 1400]);
      assert.equal((await requestRow(key)).status, "executed");
      assert.equal(await balance(issued.id), 1200, "credited once");
      assert.equal(stripe.refundCalls.length, 1);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  });

  describe("Stripe Tax on a gift card checkout", () => {
    /** A stripe_tax order of CAD 15.55 (9.00 goods after SAVE10, 5.00 shipping, 1.55 tax) paid by one card, with its tax transaction recorded. */
    const place = async (gift = 2000) => {
      await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
      stripe.taxAmount = 155;
      await card(gift, "CHECKOUT-CARD-00013");
      const due = 1555 - Math.min(gift, 1555);
      const { cart } = await create({ lines: [line(shop.B)], discountCodes: ["SAVE10"], giftCardCodes: ["CHECKOUT-CARD-00013"],
        buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }] } });
      const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
      await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
      const session = stripe.last();
      const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: due,
        paymentIntent: due ? "pi_taxed" : null, paymentStatus: due ? "paid" : "no_payment_required" }));
      return { done, session };
    };
    const refund = async (orderId: string, amountMinor: number) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/${orderId}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() }, body: JSON.stringify({ amountMinor, reason: "Return" }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const orderOf = async () => (await t.pool.query("select id from base.cm__orders where org_id=$1", [shop.orgId])).rows[0].id as string;
    const reversalIds = async () => (await t.pool.query("select tax_reversal_id from base.cm__refunds where org_id=$1 order by created_at, id", [shop.orgId])).rows.map(r => r.tax_reversal_id);

    test("a refund reverses its share of the recorded tax transaction, once", async () => {
      const { done } = await place();
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const orderId = await orderOf();
      const first = await refund(orderId, 700);
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.deepEqual(stripe.taxReversals.map(r => [r.transaction, r.amountMinor]), [[`tax_sale_${orderId}`, 700]]);
      assert.deepEqual(await reversalIds(), ["taxrev_1"]);
      const second = await refund(orderId, 300);
      assert.equal(second.status, 201);
      assert.deepEqual(stripe.taxReversals.map(r => r.amountMinor), [700, 300], "each refund reverses its own amount");
      assert.deepEqual(await reversalIds(), ["taxrev_1", "taxrev_2"]);
    });

    test("a Stripe Tax failure does not fail the refund; the next refund (or a redelivered refund event) reverses what was missed", async () => {
      const { done } = await place();
      await deliver(app, shop.orgId, done);
      const orderId = await orderOf();
      stripe.failReverseTax = true;
      const first = await refund(orderId, 700);
      assert.equal(first.status, 201, "the customer has been paid back; the tax record is caught up later");
      assert.deepEqual([stripe.taxReversals.length, await reversalIds()], [0, [null]]);
      stripe.failReverseTax = false;
      const second = await refund(orderId, 300);
      assert.equal(second.status, 201);
      assert.deepEqual(stripe.taxReversals.map(r => r.amountMinor), [700, 300]);
      assert.deepEqual(await reversalIds(), ["taxrev_1", "taxrev_2"]);
    });

    test("a refund made before the sale's tax was recorded is reversed when it is", async () => {
      const { done } = await place();
      stripe.failRecordTax = true;
      assert.equal((await deliver(app, shop.orgId, done)).status, 500, "Stripe is redelivered the event until the tax is recorded");
      const orderId = await orderOf();
      assert.equal((await refund(orderId, 700)).status, 201);
      assert.equal(stripe.taxReversals.length, 0, "no tax transaction yet, so nothing to reverse");
      stripe.failRecordTax = false;
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      assert.deepEqual(stripe.taxReversals.map(r => [r.transaction, r.amountMinor]), [[`tax_sale_${orderId}`, 700]]);
    });

    test("a refund split between the gift card and Stripe reverses both parts", async () => {
      const { done } = await place(1000);
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const orderId = await orderOf();
      const split = await refund(orderId, 1300);
      assert.equal(split.status, 201, JSON.stringify(split.body));
      assert.deepEqual(stripe.taxReversals.map(r => r.amountMinor).sort((a, b) => a - b), [300, 1000]);
      assert.deepEqual((await reversalIds()).every(Boolean), true);
    });

    test("a refund event from Stripe reverses a refund the engine booked but could not reverse", async () => {
      const { done } = await place(1000);
      await deliver(app, shop.orgId, done);
      const orderId = await orderOf();
      stripe.failReverseTax = true;
      assert.equal((await refund(orderId, 200)).status, 201);
      assert.equal(stripe.taxReversals.length, 0);
      stripe.failReverseTax = false;
      const event = stripeEvent("refund.updated", { id: "re_unrelated", object: "refund", amount: 0, currency: "cad", status: "succeeded", payment_intent: "pi_taxed", metadata: { org_id: shop.orgId } });
      await deliver(app, shop.orgId, event);
      assert.deepEqual(stripe.taxReversals.map(r => r.amountMinor), [200]);
    });

    test("the replay of a stored event records the sale's tax, as a delivery does", async () => {
      const { done } = await place();
      await t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, received_at) values ($1, 'stripe', $2, $3, $4, now())",
        [shop.orgId, done.id, done.type, JSON.stringify(done)]);
      const outcomes = await replayStripeEvents(t.db, { stripe }, { orgId: shop.orgId, cooldownMinutes: 0 });
      assert.deepEqual(outcomes.map(o => o.result), ["processed"]);
      const orderId = await orderOf();
      assert.equal(stripe.taxSales.get(orderId), "taxcalc_test");
      const [checkout] = (await t.pool.query("select tax_transaction_id from base.cm__checkouts where org_id=$1", [shop.orgId])).rows;
      assert.equal(checkout.tax_transaction_id, `tax_sale_${orderId}`);
    });

    test("the tax sweep records a sale whose replayed event could not, and reverses a gift card refund whose reversal failed, once", async () => {
      const { done } = await place();
      await t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, received_at) values ($1, 'stripe', $2, $3, $4, now())",
        [shop.orgId, done.id, done.type, JSON.stringify(done)]);
      stripe.failRecordTax = true;
      const outcomes = await replayStripeEvents(t.db, { stripe }, { orgId: shop.orgId, cooldownMinutes: 0 });
      assert.deepEqual(outcomes.map(o => o.result), ["failed"]);
      const orderId = await orderOf();
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 0, failed: 1 }, "Stripe is still down: left for the next run");
      stripe.failRecordTax = false;
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 1, refunds: 0, failed: 0 });
      assert.equal(stripe.taxSales.get(orderId), "taxcalc_test");

      stripe.failReverseTax = true;
      assert.equal((await refund(orderId, 700)).status, 201, "a refund paid to the gift card alone: no Stripe event will follow it");
      assert.equal(stripe.taxReversals.length, 0);
      stripe.failReverseTax = false;
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 1, failed: 0 });
      assert.deepEqual(stripe.taxReversals.map(r => [r.transaction, r.amountMinor]), [[`tax_sale_${orderId}`, 700]]);
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 0, failed: 0 }, "a second sweep owes nothing");
      assert.equal(stripe.taxReversals.length, 1);
    });

    test("a refund the bank returns puts its reversed tax back, once (REV-03)", async () => {
      const { done } = await place(100);
      assert.equal((await deliver(app, shop.orgId, done)).status, 200);
      const orderId = await orderOf();
      assert.equal((await refund(orderId, 200)).status, 201);
      const call = stripe.refundCalls.at(-1)!;
      assert.deepEqual(stripe.taxReversals.map(r => r.amountMinor).sort(), [100, 100], "100 went back to the gift card and 100 to the card");
      const failed = stripeEvent("refund.failed", { id: call.id, object: "refund", amount: 100, currency: "cad", status: "failed", payment_intent: "pi_taxed", metadata: { org_id: shop.orgId } });
      assert.equal((await deliver(app, shop.orgId, failed)).status, 200);
      const [order] = (await t.pool.query("select refunded_minor from base.cm__orders where id = $1", [orderId])).rows;
      assert.equal(order.refunded_minor, "100", "the card part of the balance is restored, the gift card part stands");
      assert.deepEqual(stripe.taxCorrections.map(r => [r.transaction, r.amountMinor]), [[`tax_sale_${orderId}`, 100]], "and so is the tax that the card refund's reversal took out");
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 0, failed: 0 }, "a sweep owes nothing more");
      assert.equal((await deliver(app, shop.orgId, failed)).status, 200);
      assert.equal(stripe.taxCorrections.length, 1, "a redelivery corrects nothing twice");
    });

    test("a correction Stripe could not take is left for the tax sweep (REV-03)", async () => {
      const { done } = await place(100);
      await deliver(app, shop.orgId, done);
      const orderId = await orderOf();
      assert.equal((await refund(orderId, 200)).status, 201);
      stripe.failCorrectTax = true;
      const failed = stripeEvent("refund.failed", { id: stripe.refundCalls.at(-1)!.id, object: "refund", amount: 100, currency: "cad", status: "failed", payment_intent: "pi_taxed", metadata: { org_id: shop.orgId } });
      assert.equal((await deliver(app, shop.orgId, failed)).status, 500, "Stripe redelivers the event until the correction is recorded");
      assert.equal(stripe.taxCorrections.length, 0);
      stripe.failCorrectTax = false;
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 1, failed: 0 });
      assert.deepEqual(stripe.taxCorrections.map(r => r.amountMinor), [100]);
      assert.deepEqual(await sweepStripeTax(t.db, stripe), { sales: 0, refunds: 0, failed: 0 });
    });

  });
});
