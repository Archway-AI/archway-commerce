// The thank-you page's "Payment method" line names the card ("Visa ending in 4242 · CA$15.00") for a one-time order
// and for a subscription's first order. The card comes from the stored charge.succeeded of the order's payment intent, which may carry no shop
// metadata, or from one short read of Stripe when no charge is stored (a subscription's first order has no payment intent of its own: its
// invoice's payment has it). A charge that names another shop is never this order's, and Stripe being slow or down leaves the amount alone. The
// answer of a read is kept for a while, so a page reloaded or left open cannot spend the shop's Stripe rate limit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { inventoryLevels, orders } from "../db/schema.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { orderPaymentMethod } from "./payment-method.ts";
import type { StripePort } from "./stripe.ts";

const OTHER_ORG = "00000000-0000-4000-8000-0000000000ff";

describe("the thank-you page's payment method line", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  before(async () => {
    t = await testDatabase("paymethod");
    shop = await seedShop(t.db);
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id));
  });
  after(async () => { await t.drop(); });

  let n = 0;
  /** A paid one-time order of CA$15.00 by payment intent `pi`, and no charge event yet. */
  const placed = async (pi: string) => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    return c;
  };
  /** A charge of `pi` as Stripe lists it or sends it, paid with `card`; `orgId` null leaves the shop metadata off, as a charge can arrive. */
  const chargeOf = (pi: string, card: { brand: string; last4: string }, orgId: string | null = shop.orgId) => {
    const base = chargeObject({ id: `ch_paymethod_${++n}`, paymentIntent: pi, amountRefunded: 0, orgId: orgId ?? shop.orgId });
    return { ...base, status: "succeeded", paid: true, metadata: orgId ? base.metadata : {}, payment_method_details: { type: "card", card: card } };
  };
  const line = async (sessionId: string, label = "Payment method") => {
    const html = await (await app.request(`/orders/thanks?session_id=${sessionId}`)).text();
    const row = /<dt>(Payment method|Amount charged)<\/dt><dd>([^<]*)<\/dd>/.exec(html);
    assert.equal(row?.[1], label);
    return row?.[2];
  };

  test("names the card of a stored charge that carries no shop metadata", async () => {
    const c = await placed("pi_paymethod_plain");
    assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.succeeded", chargeOf("pi_paymethod_plain", { brand: "visa", last4: "4242" }, null)))).status, 200);
    assert.equal(await line(c.sessionId), "Visa ending in 4242 &middot; CA$15.00");
  });

  test("reads the card from Stripe once when no charge is stored", async () => {
    const c = await placed("pi_paymethod_read");
    stripe.listedCharges.push(chargeOf("pi_paymethod_read", { brand: "mastercard", last4: "4444" }));
    assert.equal(await line(c.sessionId), "Mastercard ending in 4444 &middot; CA$15.00");
  });

  test("a subscription's first order, with no payment intent of its own, names the card of its invoice's payment", async () => {
    const c = await placed("pi_paymethod_sub");
    await t.db.update(orders).set({ stripePaymentIntentId: null, stripeInvoiceId: "in_paymethod_sub" })
      .where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    stripe.paidInvoice("in_paymethod_sub", "pi_paymethod_sub_invoice", 1500);
    stripe.listedCharges.push(chargeOf("pi_paymethod_sub_invoice", { brand: "amex", last4: "0005" }));
    assert.equal(await line(c.sessionId), "American Express ending in 0005 &middot; CA$15.00");
    assert.ok(stripe.invoicePaymentCalls.includes("in_paymethod_sub"));
  });

  test("a reloaded page does not ask Stripe again: the answer is kept for a while, a card or none", async () => {
    const c = await placed("pi_paymethod_twice");
    stripe.listedCharges.push(chargeOf("pi_paymethod_twice", { brand: "visa", last4: "1111" }));
    const reads = stripe.listCalls.charges;
    assert.equal(await line(c.sessionId), "Visa ending in 1111 &middot; CA$15.00");
    assert.equal(await line(c.sessionId), "Visa ending in 1111 &middot; CA$15.00");
    assert.equal(stripe.listCalls.charges, reads + 1, "one read for two views");
    const none = await placed("pi_paymethod_none");
    const before = stripe.listCalls.charges;
    assert.equal(await line(none.sessionId, "Amount charged"), "CA$15.00");
    assert.equal(await line(none.sessionId, "Amount charged"), "CA$15.00");
    assert.equal(stripe.listCalls.charges, before + 1, "no card found is kept too");
  });

  test("a listed charge that names another shop is not this order's", async () => {
    const c = await placed("pi_paymethod_foreign");
    stripe.listedCharges.push(chargeOf("pi_paymethod_foreign", { brand: "visa", last4: "1881" }, OTHER_ORG));
    assert.equal(await line(c.sessionId, "Amount charged"), "CA$15.00");
  });

  // The read of Stripe has one bound for the whole lookup, the invoice's payments and the charges together: a deadline and a few records. Stripe's
  // list iterator asks for the next page when a page is used up, so a slow Stripe with many failed charges must not hold the page or spend reads.
  // Two views of the same order at once make one read.
  describe("the read of Stripe is bounded", () => {
    const FAILED = Array.from({ length: 7 }, (_, i) => ({ id: `ch_bound_${i}`, status: "failed", metadata: {} }));
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Stripe's paging, slowed: each page takes `pageMs` and holds `perPage` records (or the asked limit, if smaller), and the next page is asked for only when the last is used up. */
    const slowStripe = (o: { pageMs: number; perPage: number; invoiceMs?: number }) => {
      const seen = { lists: 0, pages: 0, records: 0, invoicePages: 0 };
      const port = {
        async *listCharges(params: { limit?: number }) {
          seen.lists++;
          const size = Math.min(o.perPage, params.limit ?? o.perPage);
          for (let at = 0; at < FAILED.length; at += size) {
            await sleep(o.pageMs);
            seen.pages++;
            for (const charge of FAILED.slice(at, at + size)) { seen.records++; yield charge; }
          }
        },
        async *listInvoicePayments() {
          await sleep(o.invoiceMs ?? 0);
          seen.invoicePages++;
          seen.records++;
          yield { payment: { type: "payment_intent", payment_intent: "pi_bound_invoice" } };
        },
      };
      return { port: port as unknown as StripePort, seen };
    };
    const order = (over: Partial<{ stripePaymentIntentId: string | null; stripeInvoiceId: string | null }> = {}) =>
      ({ id: randomUUID(), orgId: shop.orgId, stripePaymentIntentId: "pi_bound_charges", stripeInvoiceId: null, ...over });

    test("seven failed charges over several slow pages: one list read for two views at once, a few records, and the cache after", async () => {
      const { port, seen } = slowStripe({ pageMs: 300, perPage: 3 });
      const o = order();
      const started = Date.now();
      assert.deepEqual(await Promise.all([orderPaymentMethod(t.db, port, o), orderPaymentMethod(t.db, port, o)]), [null, null]);
      assert.equal(seen.lists, 1, "two views at once share one read");
      assert.ok(seen.records <= 5, `records read: ${seen.records}`);
      assert.ok(seen.pages <= 2, `pages read: ${seen.pages}`);
      assert.ok(Date.now() - started < 2_400, "within the read's deadline");
      assert.equal(await orderPaymentMethod(t.db, port, o), null);
      assert.equal(seen.lists, 1, "the next view uses the kept answer");
    });

    test("a Stripe that never finishes paging: the read stops at its deadline", async () => {
      const { port, seen } = slowStripe({ pageMs: 600, perPage: 1 });
      const started = Date.now();
      assert.equal(await orderPaymentMethod(t.db, port, order()), null);
      const took = Date.now() - started;
      assert.ok(took < 2_400, `took ${took} ms`);
      assert.ok(seen.pages <= 3, `pages read: ${seen.pages}`);
    });

    test("the invoice's payments and the charges share one deadline", async () => {
      const { port, seen } = slowStripe({ pageMs: 1_300, perPage: 3, invoiceMs: 1_300 });
      const started = Date.now();
      assert.equal(await orderPaymentMethod(t.db, port, order({ stripePaymentIntentId: null, stripeInvoiceId: "in_bound" })), null);
      const took = Date.now() - started;
      assert.equal(seen.invoicePages, 1);
      // One deadline ends at 1.5 s; a budget each would run to 1.3 s plus 1.5 s.
      assert.ok(took < 2_400, `took ${took} ms: one deadline for both reads, not one each`);
    });
  });

  // A failed read is logged by a fixed category and the order's id, never by the provider's message, which can carry the cardholder's name,
  // address and card digits.
  describe("a failed read's log line", () => {
    const failing = (error: unknown) => ({ async *listCharges() { throw error; }, async *listInvoicePayments() { throw error; } }) as unknown as StripePort;
    const logged = async (error: unknown) => {
      const lines: string[] = [];
      const restore = setLogSink((line) => { lines.push(line); });
      const orderId = randomUUID();
      try {
        assert.equal(await orderPaymentMethod(t.db, failing(error), { id: orderId, orgId: shop.orgId, stripePaymentIntentId: "pi_logged", stripeInvoiceId: null }), null);
      } finally {
        restore();
      }
      const own = lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === "thanks.payment_method_read_failed");
      assert.equal(own.length, 1, lines.join("\n"));
      return { entry: own[0], text: lines.join("\n").replaceAll(shop.orgId, "").replaceAll(orderId, ""), orderId };
    };
    const PERSONAL = "Your card was declined: Ada Lovelace, 1 King St W, Toronto, card ending in 4242";

    test("a provider error with a name, a street address and a card's last digits leaves none of them in the log", async () => {
      const error = Object.assign(new Error(PERSONAL), { type: "StripeCardError", statusCode: 402 });
      const { entry, text, orderId } = await logged(error);
      for (const secret of ["Ada", "Lovelace", "1 King St W", "Toronto", "4242", "declined"]) assert.ok(!text.includes(secret), `the log carries ${secret}: ${text}`);
      assert.equal(entry.category, "provider_error");
      assert.equal(entry.orderId, orderId, "the order's id correlates the line");
      assert.equal(entry.reason, undefined);
    });

    test("each failure is named by one of a few categories", async () => {
      const cases: [unknown, string][] = [
        [Object.assign(new Error(PERSONAL), { type: "StripeRateLimitError", statusCode: 429 }), "rate_limited"],
        [Object.assign(new Error(PERSONAL), { type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" }), "not_found"],
        [Object.assign(new Error(PERSONAL), { type: "StripeConnectionError" }), "provider_error"],
        [Object.assign(new Error(PERSONAL), { name: "TimeoutError" }), "timeout"],
        [new Error(PERSONAL), "other"],
        [PERSONAL, "other"],
      ];
      for (const [error, category] of cases) {
        const { entry, text } = await logged(error);
        assert.equal(entry.category, category, String((error as Error).message ?? error));
        assert.ok(!text.includes("Lovelace") && !text.includes("4242"), text);
      }
    });
  });

  test("Stripe down: the amount alone, and the page still answers", async () => {
    const c = await placed("pi_paymethod_down");
    await t.db.update(orders).set({ stripePaymentIntentId: null, stripeInvoiceId: "in_paymethod_down" })
      .where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    stripe.failInvoicePayments = true;
    try {
      assert.equal(await line(c.sessionId, "Amount charged"), "CA$15.00");
    } finally {
      stripe.failInvoicePayments = false;
    }
  });
});
