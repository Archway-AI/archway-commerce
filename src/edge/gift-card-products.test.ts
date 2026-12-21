// GIFT-11: a paid order line for a gift card product issues a gift card per unit. Shopify: buying a gift card product creates the card when the order is
// paid and sends its code to the buyer; refunding the purchased card deactivates it (https://help.shopify.com/en/manual/products/gift-card-products/manage-purchased-gift-cards).
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { giftCards, orderGiftCards, orderLines, orders, outbox } from "../db/schema.ts";
import { withTx } from "../db/client.ts";
import { deliverEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import type { EmailDeps } from "../email/config.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { findByCode, redeemGiftCard } from "../giftcards/store.ts";
import { getOrder } from "../orders/queries.ts";
import { refundOrder } from "../orders/refund.ts";
import { setLogSink } from "../ops/log.ts";

class Recording implements EmailTransport {
  readonly name = "recording";
  sent: EmailMessage[] = [];
  async send(message: EmailMessage) { this.sent.push(message); }
}

describe("GIFT-11 gift card products", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("gcp"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    await t.db.delete(outbox);
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe), { from: "Shop <orders@shop.example>", transport: new Recording(), allowedRecipients: null, publicUrl: "http://archway.test" });
  });

  /** Variant B (10.00) is a gift card product; the order is two of it plus one of A, which is not. */
  async function placeOrder(pi: string, opts: { gift?: boolean } = {}) {
    // A and B share one product in seedShop; A moves to a product of its own, and B's is the gift card.
    const hat = randomUUIDv7();
    await t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, $2, 101, 'hat', 'Hat')", [shop.orgId, hat]);
    await t.pool.query("update base.cm__variants set product_id = $3 where org_id = $1 and id = $2", [shop.orgId, shop.A.id, hat]);
    if (opts.gift !== false) await t.pool.query("update base.cm__products set is_gift_card = true where org_id = $1 and id = (select product_id from base.cm__variants where org_id = $1 and id = $2)", [shop.orgId, shop.B.id]);
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }, { variant: shop.A, quantity: 1 }]);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    return { order, event, sessionId: c.sessionId };
  }
  const issued = (orderId: string) => t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, shop.orgId), eq(orderGiftCards.orderId, orderId))).orderBy(orderGiftCards.unitIndex);
  const healthy = async () => { const v = await checkInvariants(t.pool); assert.equal(v.length, 0, formatViolations(v)); };

  test("a paid order issues one card per unit of a gift card line, worth the line's unit price, and none for other lines", async () => {
    const { order } = await placeOrder("pi_g1");
    const rows = await issued(order.id);
    assert.equal(rows.length, 2, "two units of the gift card product, none for variant A");
    const cards = await t.db.select().from(giftCards).where(eq(giftCards.orgId, shop.orgId));
    assert.equal(cards.length, 2);
    for (const c of cards) assert.deepEqual([c.initialMinor, c.balanceMinor, c.currency, c.status], [1000n, 1000n, "CAD", "active"]);
    assert.notEqual(rows[0].code, rows[1].code);
    const found = await findByCode(t.db, shop.orgId, rows[0].code);
    assert.equal(found?.id, rows[0].giftCardId, "the code shown redeems the card");
    await healthy();
  });

  test("an order with no gift card product issues nothing", async () => {
    const { order } = await placeOrder("pi_g0", { gift: false });
    assert.equal((await issued(order.id)).length, 0);
    assert.equal((await t.db.select().from(giftCards).where(eq(giftCards.orgId, shop.orgId))).length, 0);
  });

  test("the same payment event again, or a second event for the order, issues no more cards", async () => {
    const { order, event } = await placeOrder("pi_g2");
    assert.equal(((await (await deliver(app, shop.orgId, event)).json()) as { receipt: string }).receipt, "duplicate");
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", (event.data.object as object)));
    assert.equal((await issued(order.id)).length, 2);
    assert.equal((await t.db.select().from(giftCards).where(eq(giftCards.orgId, shop.orgId))).length, 2);
  });

  test("the code is on the thank-you page and in the order read, and is emailed to the buyer", async () => {
    const { order, sessionId } = await placeOrder("pi_g3");
    const rows = await issued(order.id);
    const page = await (await app.request(`/orders/thanks?session_id=${sessionId}`)).text();
    for (const r of rows) assert.ok(page.includes(r.code), "the thank-you page shows each code");
    const detail = await getOrder(t.db, shop.orgId, String(order.number));
    // The admin read shows the last four characters only; the whole code is the buyer's (the page above and the email below). src/governance/agent-read-leaks.test.ts reads it as each kind of caller.
    assert.deepEqual(detail.purchasedGiftCards.map((g) => g.lastCharacters).sort(), rows.map((r) => r.code.slice(-4)).sort());
    assert.ok(!JSON.stringify(detail).includes(rows[0].code), "and no part of the read carries the whole code");
    assert.equal(detail.purchasedGiftCards[0].amountMinor, "1000");

    const transport = new Recording();
    const deps: EmailDeps = { from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test" };
    await deliverEmails(t.db, deps);
    const mail = transport.sent.find((m) => m.to === "shopper@example.com");
    assert.ok(mail, "the confirmation went to the buyer");
    for (const r of rows) assert.ok(mail!.text.includes(r.code), "and carries each code");
  });

  test("refunding a gift card line disables its card when it is unused, and leaves a card that was spent", async () => {
    const { order } = await placeOrder("pi_g4");
    const [first, second] = await issued(order.id);
    const [line] = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, shop.B.id)));
    await withTx(t.db, (tx) => redeemGiftCard(tx, shop.orgId, second.giftCardId, 300n, { type: "test", id: "spend-1" }));

    const done = await refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), { idOrNumber: String(order.number), amountMinor: 2000, reason: "returned", refundLineItems: [{ lineItemId: line.id, quantity: 2, restockType: "NO_RESTOCK", locationId: null }] }, true);
    assert.equal(done.status, 201);
    const status = async (id: string) => (await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, id))))[0].status;
    assert.equal(await status(first.giftCardId), "disabled", "unused: disabled");
    assert.equal(await status(second.giftCardId), "active", "part spent: left for a person");
    assert.ok((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "gift_cards/disable")))).length === 1);
    // A refund is one of the topic's emitters, and the catalogue says so (VFREF L2).
    assert.ok(EVENT_CATALOGUE["gift_cards/disable"].emittedBy.includes("cm.payment.refund"), EVENT_CATALOGUE["gift_cards/disable"].emittedBy.join(", "));
    await healthy();
  });

  test("a refund of another line leaves the gift cards alone; a refund of the whole order disables every unused one", async () => {
    const { order } = await placeOrder("pi_g5");
    const [lineA] = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, shop.A.id)));
    await refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), { idOrNumber: String(order.number), amountMinor: 500, reason: "other", refundLineItems: [{ lineItemId: lineA.id, quantity: 1, restockType: "NO_RESTOCK", locationId: null }] }, true);
    const cards = () => t.db.select().from(giftCards).where(eq(giftCards.orgId, shop.orgId));
    assert.deepEqual((await cards()).map((c) => c.status), ["active", "active"]);
    const [now] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    // The Stripe refund is booked by the same code its webhook runs, so the order is refunded in full once the rest goes back.
    await refundOrder(t.db, stripe, shop.orgId, randomUUIDv7(), { idOrNumber: String(order.number), amountMinor: Number(now.capturedMinor - now.refundedMinor), reason: "all" }, true);
    assert.deepEqual((await cards()).map((c) => c.status), ["disabled", "disabled"]);
  });
});
