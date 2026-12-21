// P0-2: a paid order that is held for a person owes its gift cards only once the hold is released. Until then no card exists and the thank-you
// page shows no code; releasing the hold issues each card once, and nothing after that (a replayed webhook, a second payment event) issues another.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { UserError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import { checkouts, discountCodes, giftCards, orderGiftCards, orderLines, orders, products, refundLines, refunds, shops, variants } from "../db/schema.ts";
import { writeCart } from "../cart/cart.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { issueGiftCard, redeemGiftCard, updateGiftCard } from "./store.ts";
import { decimal } from "../format.ts";
import { orderWorld } from "../orders/test-support.ts";
import { ADMIN_TOKEN } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("gift cards bought on a held order", () => {
  let w: OrderWorld;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/901", title: "$100" };
  const otherCard = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/902", title: "Another $100" };
  const productId = randomUUIDv7();
  before(async () => {
    w = await orderWorld("giftheld");
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 900n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: card.id, legacyId: 901n, productId, title: "$100", position: 1, priceMinor: 10000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: otherCard.id, legacyId: 902n, productId, title: "Another $100", position: 2, priceMinor: 10000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
  });
  after(async () => { await w.done(); });

  const issued = async (orderId: string) => w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, orderId)));
  const orderOf = async (sessionId: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId))))[0];
  const thanks = async (sessionId: string) => (await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`)).text();

  test("an underpaid order in another currency is held, issues no card and shows no code; releasing it issues the card once", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], "underpaid@example.com");
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 100, currency: "eur", email: "underpaid@example.com", paymentIntent: "pi_giftheld_under",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = await orderOf(started.sessionId);
    assert.match(order.holdReason ?? "", /differs from checkout currency/);
    assert.deepEqual(await issued(order.id), [], "no card while the order is held");
    assert.doesNotMatch(await thanks(started.sessionId), /Gift cards you bought/);

    await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Took the difference by bank transfer" });
    const cards = await issued(order.id);
    assert.equal(cards.length, 1, "released: the card is issued");
    assert.match(await thanks(started.sessionId), new RegExp(`<code>${cards[0].code}</code>`));

    // The same event again, and a second release attempt, issue nothing more.
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "again" })).status, 409);
    assert.deepEqual((await issued(order.id)).map((c) => c.id), cards.map((c) => c.id));
  });

  test("an order held because a once-per-customer code was used before issues no card", async () => {
    await w.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code: "ONCE10", kind: "percentage", percentOff: "10.00", oncePerCustomer: true });
    const repeat = "repeat@example.com";
    // The buyer's first order uses the code (an ordinary product, so it is not about gift card discounts).
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: repeat, codes: ["ONCE10"] });
    // The second cart has no email, so pricing could not know; the buyer gives the same email on Stripe's page.
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }, { variant: card, quantity: 2 }], ["ONCE10"]);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: repeat, paymentIntent: "pi_giftheld_once",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = await orderOf(started.sessionId);
    assert.match(order.holdReason ?? "", /once per customer/);
    assert.equal(order.financialStatus, "paid");
    assert.deepEqual(await issued(order.id), []);
    assert.doesNotMatch(await thanks(started.sessionId), /Gift cards you bought/);

    await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Allowed this once" });
    assert.deepEqual((await issued(order.id)).map((c) => c.unitIndex).sort(), [1, 2], "each unit once");
  });

  /** A paid order for one B and `units` gift cards, held because the buyer used a once-per-customer code before. */
  let held = 0;
  const heldOrder = async (units: number) => {
    const code = `ONCEH${++held}`;
    const email = `held${held}@example.com`;
    await w.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code, kind: "percentage", percentOff: "10.00", oncePerCustomer: true });
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email, codes: [code] });
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }, { variant: card, quantity: units }], [code]);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_giftheld_h${held}`,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = await orderOf(started.sessionId);
    assert.match(order.holdReason ?? "", /once per customer/);
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, card.id)));
    return { order, line, sessionId: started.sessionId };
  };
  const refundUnits = async (order: { number: number }, line: { id: string }, quantity: number) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
      body: JSON.stringify({ amountMinor: 10000 * quantity, reason: "Returned", refundLineItems: [{ lineItemId: line.id, quantity, restockType: "CANCEL" }] }),
    });
    assert.equal(res.status, 201, await res.text());
  };

  test("a held order whose only gift card was refunded issues no card when released", async () => {
    const { order, line } = await heldOrder(1);
    await refundUnits(order, line, 1);
    await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Ship the shirt" });
    assert.deepEqual(await issued(order.id), []);
  });

  test("a held order with one of two gift cards refunded issues exactly one card when released", async () => {
    const { order, line } = await heldOrder(2);
    await refundUnits(order, line, 1);
    await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Ship the rest" });
    const cards = await issued(order.id);
    assert.equal(cards.length, 1, "1 of 2 refunded: exactly 1 card");
  });

  test("a held order that is cancelled issues no card", async () => {
    const { order } = await heldOrder(1);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "After the cancel" });
    assert.deepEqual(await issued(order.id), []);
  });

  /** `charge.succeeded` with Radar's highest risk and failed card checks, sent before the session's own event (Stripe does not order them). */
  const riskyCharge = (paymentIntent: string) => stripeEvent("charge.succeeded", {
    id: `ch_${paymentIntent}`, object: "charge", payment_intent: paymentIntent, amount: 10000, currency: "cad", amount_refunded: 0, created: 1_800_000_000,
    metadata: { org_id: w.shop.orgId }, outcome: { risk_level: "highest", risk_score: 99 },
    payment_method_details: { card: { checks: { cvc_check: "fail", address_postal_code_check: "fail", address_line1_check: "fail" }, fingerprint: `fp_${paymentIntent}`, country: "CA" } },
    billing_details: { address: { country: "CA" } },
  });

  test("an order held for high risk when the session completes issues no card and shows no code", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], "fraud@example.com");
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge("pi_giftheld_risk"))).status, 200);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "fraud@example.com", paymentIntent: "pi_giftheld_risk",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = await orderOf(started.sessionId);
    assert.equal(order.riskLevel, "HIGH");
    assert.match(order.holdReason ?? "", /Order risk is high/);
    assert.deepEqual(await issued(order.id), []);
    assert.doesNotMatch(await thanks(started.sessionId), /Gift cards you bought/);
  });

  test("an order held for high risk when a delayed payment succeeds issues no card and shows no code", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], "fraud2@example.com");
    const session = (paymentStatus: "paid" | "unpaid") => sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "fraud2@example.com",
      paymentIntent: "pi_giftheld_risk2", paymentStatus,
    });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session("unpaid")))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge("pi_giftheld_risk2"))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", session("paid")))).status, 200);
    const order = await orderOf(started.sessionId);
    assert.equal(order.financialStatus, "paid");
    assert.match(order.holdReason ?? "", /Order risk is high/);
    assert.deepEqual(await issued(order.id), []);
    assert.doesNotMatch(await thanks(started.sessionId), /Gift cards you bought/);
  });

  test("an order that is not held still issues its cards when paid", async () => {
    const order = await w.place([{ variant: card, quantity: 1 }]);
    assert.equal(order.holdReason, null);
    assert.equal((await issued(order.id)).length, 1);
  });

  // Stripe does not order its events. The paid session issues the card; a high-risk charge that comes after it holds the
  // order, and the card it issued must stop working until a person releases the hold.
  const card0 = async (orderId: string) => {
    const [row] = await issued(orderId);
    const [state] = await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, row.giftCardId)));
    return { code: row.code, card: state };
  };
  /** Whether the card pays: a 1.00 redemption, rolled back so the balance stays as it was. */
  const pays = async (cardId: string) => {
    try {
      await withTx(w.db, async (tx) => { await redeemGiftCard(tx, w.shop.orgId, cardId, 100n, { type: "probe", id: randomUUIDv7() }); throw new Error("rollback"); });
    } catch (error) { return (error as Error).message === "rollback"; }
    return true;
  };
  /** The paid session, then Stripe's charge for it, with the confirmation emails the webhook sends in between. */
  const sessionThenCharge = async (email: string, paymentIntent: string, charge: (pi: string) => ReturnType<typeof stripeEvent>) => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    const session = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, session)).status, 200);
    await settleBackgroundEmails();
    assert.equal((await deliver(w.app, w.shop.orgId, charge(paymentIntent))).status, 200);
    await settleBackgroundEmails();
    // Stripe redelivers both: nothing more is issued or changed.
    assert.equal((await deliver(w.app, w.shop.orgId, session)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, charge(paymentIntent))).status, 200);
    return { sessionId: started.sessionId, order: await orderOf(started.sessionId) };
  };
  /** `charge.succeeded` with Radar's normal rating and passing card checks. */
  const safeCharge = (paymentIntent: string) => stripeEvent("charge.succeeded", {
    ...riskyCharge(paymentIntent).data.object, outcome: { risk_level: "normal", risk_score: 10 },
    payment_method_details: { card: { checks: { cvc_check: "pass", address_postal_code_check: "pass", address_line1_check: "pass" }, fingerprint: `fp_${paymentIntent}`, country: "CA" } },
  });

  test("a high-risk charge after the paid session holds the order and voids its card; releasing the hold makes the same card work again", async () => {
    const { sessionId, order } = await sessionThenCharge("late-risk@example.com", "pi_giftheld_late", riskyCharge);
    assert.match(order.holdReason ?? "", /Order risk is high/);
    assert.equal((await issued(order.id)).length, 1, "the card issued with the order, and no other");
    const voided = await card0(order.id);
    assert.equal(voided.card.status, "disabled");
    assert.equal(voided.card.balanceMinor, 10000n, "voiding takes no money off the card");
    assert.equal(await pays(voided.card.id), false, "a voided card pays nothing");
    assert.doesNotMatch(await thanks(sessionId), /Gift cards you bought/);

    await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked with the buyer" });
    assert.equal((await issued(order.id)).length, 1, "releasing issues no second card");
    const released = await card0(order.id);
    assert.equal(released.card.id, voided.card.id);
    assert.equal(released.card.status, "active");
    assert.equal(released.card.balanceMinor, 10000n);
    assert.equal(await pays(released.card.id), true);
    assert.match(await thanks(sessionId), new RegExp(released.code));
  });

  // The void is a fact about the card, not words in its note: a note staff replace, or an erasure that redacts it, does not keep the card void.
  for (const change of ["staff replace the note", "staff append to the note", "the buyer is erased"] as const) {
    test(`a voided card works again on release when ${change} during the hold`, async () => {
      const { order } = await sessionThenCharge(`void-${change.split(" ")[1]}@example.com`, `pi_giftheld_void_${change.split(" ")[1]}`, riskyCharge);
      const voided = await card0(order.id);
      assert.equal(voided.card.status, "disabled");
      if (change === "staff replace the note") {
        await withTx(w.db, (tx) => updateGiftCard(tx, w.shop.orgId, voided.card.id, voided.card.version, { note: "Checked with the buyer by phone" }));
      } else if (change === "staff append to the note") {
        await withTx(w.db, (tx) => updateGiftCard(tx, w.shop.orgId, voided.card.id, voided.card.version, { note: `${voided.card.note} Checked with the buyer` }));
      } else {
        assert.ok(order.customerId, "the order names its customer");
        await withTx(w.db, (tx) => redactCustomer(tx, w.shop.orgId, order.customerId!, { by: "test", reason: null }, true, new Date()));
        assert.equal((await card0(order.id)).card.note, "[redacted]");
      }
      assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked" })).status, 200, "the release answers 200");
      const released = await card0(order.id);
      assert.equal(released.card.id, voided.card.id);
      assert.equal(released.card.status, "active");
      assert.equal(released.card.balanceMinor, 10000n);
      assert.equal(await pays(released.card.id), true);
      assert.equal((await issued(order.id)).length, 1);
    });
  }

  test("a card staff disabled by hand before the hold stays disabled on release; the one the hold voided works again", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 2 }], [], "two-cards@example.com");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "two-cards@example.com", paymentIntent: "pi_giftheld_two",
    })))).status, 200);
    const order = await orderOf(started.sessionId);
    const ids = (await w.db.select({ id: orderGiftCards.giftCardId }).from(orderGiftCards)
      .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id))).orderBy(orderGiftCards.unitIndex)).map((r) => r.id);
    assert.equal(ids.length, 2);
    const [first] = await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, ids[0])));
    assert.equal((await w.admin("POST", `/gift-cards/${first.id}/disable`, { expectedVersion: first.version })).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge("pi_giftheld_two"))).status, 200);
    assert.match((await orderOf(started.sessionId)).holdReason ?? "", /Order risk is high/);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked" })).status, 200, "the release answers 200");
    const after = new Map((await w.db.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), inArray(giftCards.id, ids)))).map((c) => [c.id, c.status]));
    assert.equal(after.get(ids[0]), "disabled", "the card staff disabled stays disabled");
    assert.equal(after.get(ids[1]), "active", "the card the hold voided works again");
  });

  /** A paid order for `quantity` gift cards, then a high-risk charge that holds it and voids them all. */
  const voidedOrder = async (email: string, paymentIntent: string, quantity: number) => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity }], [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent,
    })))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(paymentIntent))).status, 200);
    const order = await orderOf(started.sessionId);
    assert.match(order.holdReason ?? "", /Order risk is high/);
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, card.id)));
    const units = await w.db.select({ unit: orderGiftCards.unitIndex, status: giftCards.status }).from(orderGiftCards)
      .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id))).orderBy(orderGiftCards.unitIndex);
    assert.deepEqual(units.map((u) => u.status), Array(quantity).fill("disabled"), "the hold voided every card");
    return { order, line };
  };
  const unitStatuses = async (orderId: string) => (await w.db.select({ unit: orderGiftCards.unitIndex, status: giftCards.status }).from(orderGiftCards)
    .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
    .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, orderId))).orderBy(orderGiftCards.unitIndex)).map((u) => `${u.unit}:${u.status}`);

  // A release restores the cards the hold voided only when the order has no refund that has not failed. With
  // one (pending or succeeded, with lines or without, any leg), every card the hold voided stays disabled for good: the release clears
  // voidedForOrder, so nothing after it (a refund failing, another release attempt) can enable it. Staff replace or refund what is still owed.
  test("a voided card whose unit is refunded during the hold, and the order's other card, stay disabled for good on release", async () => {
    const { order, line } = await voidedOrder("void-refund-one@example.com", "pi_giftheld_void_refund_one", 2);
    await refundUnits(order, line, 1);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Keep one" })).status, 200);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled", "2:disabled"], "the order had a refund while held: no card comes back");
    assert.deepEqual((await cardRows(order.id)).map((r) => r.card.voidedForOrder), [null, null], "retired for good");
    await assertKeptDisabledSignal(order.id);
  });

  test("a hold ended as refunded keeps its voided card void, and a repeat charge event does not restore it", async () => {
    const { order, line } = await voidedOrder("void-refund-all@example.com", "pi_giftheld_void_refund_all", 1);
    await refundUnits(order, line, 1);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "refunded", by: "owner", note: "Refunded the buyer" })).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge("pi_giftheld_void_refund_all"))).status, 200);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"]);
    assert.deepEqual((await cardRows(order.id)).map((r) => r.card.voidedForOrder), [null], "the hold ended as refunded: the card is retired for good");
  });

  test("a held order that staff cancel retires the card its hold voided, and a later release attempt does not restore it", async () => {
    const { order } = await voidedOrder("void-cancel@example.com", "pi_giftheld_void_cancel", 1);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    assert.deepEqual((await cardRows(order.id)).map((r) => [r.card.status, r.card.voidedForOrder]), [["disabled", null]], "cancelled: retired for good");
    await assertKeptDisabledSignal(order.id, /stays disabled for good: this order was cancelled while it was held, so it will not work again/);
    // Another event for the same charge after the cancel finds the card already disabled and names no order on it.
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.succeeded", riskyCharge("pi_giftheld_void_cancel").data.object, "evt_void_cancel_again"))).status, 200);
    assert.deepEqual((await cardRows(order.id)).map((r) => [r.card.status, r.card.voidedForOrder]), [["disabled", null]], "a later charge event does not mark it again");
    await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "After the cancel" });
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"]);
  });

  // A cancelled order is final for its cards. A charge event that arrives after the cancel neither voids nor marks the card (the
  // cancel leaves it as it was), so nothing a later release does can bring back a card staff disabled and replaced.
  /** A paid order for one gift card whose charge came while the shop held no high-risk order; a person's reassessment then holds it, card active. */
  const reassessedOrder = async (email: string, paymentIntent: string) => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent,
    })))).status, 200);
    assert.equal((await w.admin("PUT", "/order-risk-settings", { holdHighRiskOrders: false })).status, 200);
    try {
      assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(paymentIntent))).status, 200);
    } finally {
      assert.equal((await w.admin("PUT", "/order-risk-settings", { holdHighRiskOrders: true })).status, 200);
    }
    const order = await orderOf(started.sessionId);
    assert.equal(order.holdReason, null, "the shop held no high-risk order then");
    assert.equal((await w.admin("POST", `/orders/${order.number}/risk/assess`, {})).status, 200);
    const [held] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.match(held.holdReason ?? "", /Order risk is high/);
    assert.deepEqual(await unitStatuses(order.id), ["1:active"], "a reassessment holds the order and voids no card, as on base");
    return held;
  };
  /** What the cards can pay together, in one transaction that is rolled back. */
  const redeemableTogether = async (cardIds: string[]) => {
    let total = 0n;
    const rollback = new Error("rollback");
    await withTx(w.db, async (tx) => {
      for (const id of cardIds) {
        const [c] = await tx.select().from(giftCards).where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, id)));
        try { total += (await redeemGiftCard(tx, w.shop.orgId, id, c.balanceMinor, { type: "probe", id: randomUUIDv7() })).amountMinor; } catch (error) { if (!(error instanceof UserError)) throw error; }
      }
      throw rollback;
    }).catch((error) => { if (error !== rollback) throw error; });
    return total;
  };

  test("after a cancel, a later charge event neither voids nor marks the card, so a release cannot restore one staff replaced", async () => {
    const pi = "pi_giftheld_cancel_replace";
    const order = await reassessedOrder("cancel-replace@example.com", pi);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    const [{ hold }] = await w.db.select({ hold: orders.holdReason }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.ok(hold, "the cancelled order keeps its hold");
    // Another event for the same charge, delivered twice at once, then a third.
    const again = stripeEvent("charge.succeeded", riskyCharge(pi).data.object, "evt_cancel_replace_again");
    assert.deepEqual((await Promise.all([deliver(w.app, w.shop.orgId, again), deliver(w.app, w.shop.orgId, again)])).map((r) => r.status), [200, 200]);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.succeeded", riskyCharge(pi).data.object, "evt_cancel_replace_third"))).status, 200);
    const [original] = await cardRows(order.id);
    assert.deepEqual([original.card.status, original.card.voidedForOrder], ["active", null], "the cancelled order's hold leaves the card as base does");

    assert.equal((await w.admin("POST", `/gift-cards/${original.card.id}/disable`, { expectedVersion: original.card.version })).status, 200, "staff disable it");
    const replacement = await w.admin("POST", "/gift-cards", { initialValue: "100" });
    assert.equal(replacement.status, 201, JSON.stringify(replacement.json));
    const replacementId = (replacement.json as { giftCard: { id: string } }).giftCard.id.split("/").at(-1)!;
    await release(order);
    const [after] = await cardRows(order.id);
    assert.deepEqual([after.card.status, after.card.voidedForOrder], ["disabled", null], "the release does not bring back the card staff disabled");
    assert.equal(await redeemableTogether([after.card.id, replacementId]), 10000n, "10000 paid, 10000 redeemable");
  });

  test("a release never restores a card whose marker names a cancelled order: it retires it and says so", async () => {
    const order = await reassessedOrder("cancel-marker@example.com", "pi_giftheld_cancel_marker");
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    // Whatever wrote it (a row from before this rule, a path not foreseen): a marker on a cancelled order's card.
    const [bought] = await cardRows(order.id);
    await w.db.update(giftCards).set({ status: "disabled", disabledAt: new Date(), voidedForOrder: order.id })
      .where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, bought.card.id)));
    await release(order);
    const [after] = await cardRows(order.id);
    assert.deepEqual([after.card.status, after.card.voidedForOrder], ["disabled", null], "cancelled: retired, never restored");
    assert.equal(await pays(after.card.id), false);
    await assertKeptDisabledSignal(order.id, /stays disabled for good: this order was cancelled, so releasing the hold did not restore it/);
  });

  // A refund still pending when the hold is released counts as a refund, so the release keeps the voided card disabled for good.
  // If Stripe then fails that refund, nothing enables the card: staff replace or refund what is still owed.
  /** A refund of `quantity` units of `line` that Stripe answers pending; returns Stripe's refund id. */
  const pendingRefund = async (order: { number: number }, line: { id: string }, quantity: number) => {
    w.stripe.refundStatus = "pending";
    try { await refundUnits(order, line, quantity); } finally { w.stripe.refundStatus = "succeeded"; }
    return w.stripe.refundCalls.at(-1)!.id;
  };
  const refundEvent = (type: "refund.failed" | "refund.updated", refundId: string, status: "failed" | "succeeded", paymentIntent: string, amount: number) =>
    stripeEvent(type, { id: refundId, object: "refund", status, payment_intent: paymentIntent, amount, currency: "cad", metadata: {} }, `evt_${type}_${refundId}_${status}_${paymentIntent}`);
  const cardRows = async (orderId: string) => w.db.select({ unit: orderGiftCards.unitIndex, line: orderGiftCards.orderLineId, card: giftCards }).from(orderGiftCards)
    .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
    .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, orderId))).orderBy(orderGiftCards.orderLineId, orderGiftCards.unitIndex);
  const release = async (order: { number: number }) =>
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked" })).status, 200, "the release answers 200");

  test("a refund pending at release that then fails leaves the voided card disabled for good, however often the failure arrives", async () => {
    const pi = "pi_giftheld_refund_fails_after";
    const { order, line } = await voidedOrder("refund-fails-after@example.com", pi, 1);
    const refundId = await pendingRefund(order, line, 1);
    await release(order);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "a pending refund keeps the card disabled on release");
    const [retired] = await cardRows(order.id);
    assert.equal(retired.card.voidedForOrder, null, "retired at the release");

    const failed = refundEvent("refund.failed", refundId, "failed", pi, 10000);
    const results = await Promise.all([deliver(w.app, w.shop.orgId, failed), deliver(w.app, w.shop.orgId, failed)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    const [restored] = await cardRows(order.id);
    assert.equal(restored.card.status, "disabled", "no card comes back after the release");
    assert.equal(restored.card.balanceMinor, 10000n);
    assert.equal(restored.card.initialMinor, 10000n);
    assert.equal(restored.card.version, retired.card.version, "the failure does not touch the card");
    assert.equal(await pays(restored.card.id), false);
    const [after] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(after.financialStatus, "paid");
    assert.equal(after.refundedMinor, 0n);
    assert.equal(after.capturedMinor, 10000n);

    // The failure again, as another event: still nothing.
    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.updated", refundId, "failed", pi, 10000))).status, 200);
    const [again] = await cardRows(order.id);
    assert.equal(again.card.status, "disabled");
    assert.equal(again.card.version, restored.card.version, "a repeat failure changes nothing");
    await assertKeptDisabledSignal(order.id);
    assert.equal((await issued(order.id)).length, 1, "no second card");
  });

  test("a refund Stripe refuses after the hold was released meanwhile leaves the voided card disabled for good", async () => {
    const { order, line } = await voidedOrder("refund-refused-after@example.com", "pi_giftheld_refund_refused", 1);
    // The refund's plan is stored (its unit counts as on its way back), then a person releases the hold before Stripe answers, and Stripe refuses.
    const create = w.stripe.createRefund;
    w.stripe.createRefund = async (...args: Parameters<typeof create>) => {
      await release(order);
      assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "released while the refund waits: its unit's card stays void");
      w.stripe.refundFault = "rejected";
      return create.apply(w.stripe, args);
    };
    try {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
        body: JSON.stringify({ amountMinor: 10000, reason: "Returned", refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "CANCEL" }] }),
      });
      assert.equal(res.status, 409, await res.text());
    } finally { w.stripe.createRefund = create; }
    const [kept] = await cardRows(order.id);
    assert.equal(kept.card.status, "disabled", "the refund stood when the hold was released: nothing after the release enables the card");
    assert.equal(kept.card.voidedForOrder, null);
    assert.equal(kept.card.balanceMinor, 10000n);
    assert.equal(await pays(kept.card.id), false);
  });

  // A card already issued is the order's, whatever the catalogue says of its product later. Staff can stop selling a
  // product as a gift card while an order that bought one is held; releasing the hold of an order with no refund must still restore that card.
  /** Staff turn the gift card product into an ordinary product through the Admin API; `undo` turns it back for the tests after. */
  const stopSellingAsGiftCard = async () => {
    const version = (await w.db.select({ version: products.version }).from(products).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, productId))))[0].version;
    assert.equal((await w.admin("PATCH", `/products/${productId}`, { expectedVersion: version, isGiftCard: false })).status, 200);
    return async () => { await w.db.update(products).set({ isGiftCard: true }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, productId))); };
  };

  test("a voided card works again on release after staff stop selling its product as a gift card", async () => {
    const { order } = await voidedOrder("catalog-release@example.com", "pi_giftheld_catalog_release", 1);
    const undo = await stopSellingAsGiftCard();
    try {
      await release(order);
      const [restored] = await cardRows(order.id);
      assert.equal(restored.card.status, "active", "the card was bought and paid for; the catalogue's later word does not take it back");
      assert.equal(restored.card.balanceMinor, 10000n);
      assert.equal(await pays(restored.card.id), true);
      assert.equal((await issued(order.id)).length, 1);
    } finally { await undo(); }
  });

  test("a refund pending at release that fails after staff stop selling the product as a gift card leaves the card disabled", async () => {
    const pi = "pi_giftheld_catalog_failed";
    const { order, line } = await voidedOrder("catalog-failed@example.com", pi, 1);
    const refundId = await pendingRefund(order, line, 1);
    await release(order);
    const undo = await stopSellingAsGiftCard();
    try {
      assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.failed", refundId, "failed", pi, 10000))).status, 200);
      assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "nothing after the release enables it");
    } finally { await undo(); }
  });

  // A refund with no lines (staff's goodwill amount, or one made in Stripe's dashboard) is a refund like any
  // other: the cards the hold voided stay disabled for good, so a full-value card never works while part of the order's money is with the buyer.
  /** A refund of `amountMinor` with no line items, which Stripe answers `status`; returns Stripe's refund id. */
  const amountRefund = async (order: { number: number }, amountMinor: number, status: "pending" | "succeeded") => {
    w.stripe.refundStatus = status;
    try {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
        body: JSON.stringify({ amountMinor, reason: "Goodwill" }),
      });
      assert.equal(res.status, 201, await res.text());
    } finally { w.stripe.refundStatus = "succeeded"; }
    return w.stripe.refundCalls.at(-1)!.id;
  };
  const money = async (orderId: string) => {
    const [o] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId)));
    return { captured: o.capturedMinor, refunded: o.refundedMinor };
  };

  for (const failure of ["after", "before"] as const) {
    test(`two amount-only halves refund a held order in full; one fails ${failure} the release: the card stays void while half is with the buyer`, async () => {
      const pi = `pi_giftheld_halves_${failure}`;
      const { order } = await voidedOrder(`halves-${failure}@example.com`, pi, 1);
      await amountRefund(order, 5000, "succeeded");
      const second = await amountRefund(order, 5000, "pending");
      assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.updated", second, "succeeded", pi, 5000))).status, 200);
      assert.deepEqual(await money(order.id), { captured: 10000n, refunded: 10000n });
      const failed = refundEvent("refund.failed", second, "failed", pi, 5000);
      if (failure === "before") assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
      await release(order);
      if (failure === "after") {
        const results = await Promise.all([deliver(w.app, w.shop.orgId, failed), deliver(w.app, w.shop.orgId, failed)]);
        assert.deepEqual(results.map((r) => r.status), [200, 200]);
      }
      assert.deepEqual(await money(order.id), { captured: 10000n, refunded: 5000n });
      assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "half the price is with the buyer: a full-value card must not work");
      const [card] = await cardRows(order.id);
      assert.equal(card.card.balanceMinor, 10000n, "voiding takes no money off the card");
      assert.equal(await pays(card.card.id), false);
    });
  }

  test("a held order refunded in full by an amount-only refund keeps its voided card void on release", async () => {
    const { order } = await voidedOrder("amount-full@example.com", "pi_giftheld_amount_full", 1);
    await amountRefund(order, 10000, "succeeded");
    await release(order);
    assert.deepEqual(await money(order.id), { captured: 10000n, refunded: 10000n });
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"]);
    await assertKeptDisabledSignal(order.id);
  });

  test("one minor unit refunded without lines keeps the voided card void, through the release and another refund's failure", async () => {
    const pi = "pi_giftheld_amount_one";
    const { order } = await voidedOrder("amount-one@example.com", pi, 1);
    await amountRefund(order, 1, "succeeded");
    const pending = await amountRefund(order, 5000, "pending");
    await release(order);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "1 of 10000 is with the buyer");
    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.failed", pending, "failed", pi, 5000))).status, 200);
    assert.deepEqual(await money(order.id), { captured: 10000n, refunded: 1n });
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"]);
    await assertKeptDisabledSignal(order.id);
  });

  test("a refund pending at release that then succeeds keeps the voided card void", async () => {
    const pi = "pi_giftheld_refund_succeeds_after";
    const { order, line } = await voidedOrder("refund-succeeds-after@example.com", pi, 1);
    const refundId = await pendingRefund(order, line, 1);
    await release(order);
    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.updated", refundId, "succeeded", pi, 10000))).status, 200);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"]);
    const [after] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(after.refundedMinor, 10000n);
  });

  test("of two gift card lines with a pending refund each, both cards stay disabled for good, even after one refund fails", async () => {
    const pi = "pi_giftheld_two_lines";
    const email = "two-lines@example.com";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }, { variant: otherCard, quantity: 1 }], [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: pi,
    })))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(pi))).status, 200);
    const order = await orderOf(started.sessionId);
    assert.match(order.holdReason ?? "", /Order risk is high/);
    const lineOf = async (variantId: string) => (await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, variantId))))[0];
    const [first, second] = [await lineOf(card.id), await lineOf(otherCard.id)];
    const firstRefund = await pendingRefund(order, first, 1);
    await pendingRefund(order, second, 1);
    await release(order);
    const statusOf = async () => new Map((await cardRows(order.id)).map((r) => [r.line, r.card.status]));
    assert.deepEqual([...(await statusOf()).values()], ["disabled", "disabled"]);

    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.failed", firstRefund, "failed", pi, 10000))).status, 200);
    const after = await statusOf();
    assert.equal(after.get(first.id), "disabled", "its refund failed after the release: nothing enables the card");
    assert.equal(after.get(second.id), "disabled", "its refund is still pending");
  });

  test("a refund that fails while the order is still held keeps the card void until the release, which restores it", async () => {
    const pi = "pi_giftheld_refund_fails_before";
    const { order, line } = await voidedOrder("refund-fails-before@example.com", pi, 1);
    const refundId = await pendingRefund(order, line, 1);
    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.failed", refundId, "failed", pi, 10000))).status, 200);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "still held: the card stays void");
    await release(order);
    assert.deepEqual(await unitStatuses(order.id), ["1:active"]);
    assert.deepEqual(cardSegments(await flagOf(order.id)), [], "no refund stands: a clean release, no signal");
  });

  test("a card staff disabled by hand before the hold stays disabled when a refund pending at release fails", async () => {
    const pi = "pi_giftheld_refund_fails_staff";
    const email = "refund-fails-staff@example.com";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: pi,
    })))).status, 200);
    const order = await orderOf(started.sessionId);
    const [{ card: bought }] = await cardRows(order.id);
    assert.equal((await w.admin("POST", `/gift-cards/${bought.id}/disable`, { expectedVersion: bought.version })).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(pi))).status, 200);
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, card.id)));
    const refundId = await pendingRefund(order, line, 1);
    await release(order);
    assert.equal((await deliver(w.app, w.shop.orgId, refundEvent("refund.failed", refundId, "failed", pi, 10000))).status, 200);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "staff disabled it: neither the release nor the failed refund enables it");
  });

  // A card the release keeps disabled for good says so on the order's attention flag, one segment per card, naming it by its last
  // characters and its id (never its code), with its balance and issued value and what staff do if value is still owed. The hold's own reason stays.
  const flagOf = async (orderId: string) => (await w.db.select({ flag: orders.attentionReason }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId))))[0].flag;
  const cardSegments = (flag: string | null) => (flag ?? "").split("; ").filter((s) => s.startsWith("Gift card ending "));
  const assertKeptDisabledSignal = async (orderId: string, why = /stays disabled for good: this order had a refund while it was held/) => {
    const rows = await w.db.select({ card: giftCards, code: orderGiftCards.code }).from(orderGiftCards)
      .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, orderId)));
    const flag = await flagOf(orderId);
    const segments = cardSegments(flag);
    assert.equal(segments.length, rows.length, `one segment per card: ${flag}`);
    for (const { card: c, code } of rows) {
      const mine = segments.filter((seg) => seg.startsWith(`Gift card ending ${c.lastCharacters} (card ${c.id}) `));
      assert.equal(mine.length, 1, `the card ending ${c.lastCharacters} is named once, by its id: ${flag}`);
      assert.match(mine[0], why);
      assert.match(mine[0], /issue a replacement \(cm\.gift_card\.issue\) or refund it/);
      assert.ok(mine[0].includes(`balance ${decimal(c.balanceMinor, "CAD")} CAD of ${decimal(c.initialMinor, "CAD")} CAD issued`), `names its balance and issued value: ${mine[0]}`);
      assert.ok(!flag!.includes(code) && !flag!.includes(code.replaceAll("-", "")), "never the code");
    }
    assert.match(flag!, /Order risk is high/, "the hold's own reason stays");
  };

  // Whatever the refund (another line, a split-tender leg, shipping only), the release keeps the voided card disabled for good.
  /** A held order for one gift card and one B, of which an existing 450 card pays part: the hold voided the bought card. */
  let split = 0;
  const splitTenderOrder = async () => {
    const n = ++split, email = `split${n}@example.com`, paymentIntent = `pi_giftheld_split_${n}`;
    const { code } = await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, { initialMinor: 450, currency: "CAD", codeSha256: null, lastCharacters: null, expiresAt: null, note: null }, "test", randomUUIDv7()));
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: card.gid, quantity: 1 }, { merchandiseId: w.shop.B.gid, quantity: 1 }], buyerIdentity: { email }, giftCardCodes: [code!] } });
    assert.ok(cart);
    assert.ok([200, 303].includes((await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`)).status));
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(checkout.giftCardMinor, 450n, "the existing card pays 450");
    const stripeMinor = Number(checkout.totalMinor! - checkout.giftCardMinor);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: stripeMinor, email, paymentIntent,
    })))).status, 200);
    const charge = riskyCharge(paymentIntent);
    (charge.data.object as { amount: number }).amount = stripeMinor;
    assert.equal((await deliver(w.app, w.shop.orgId, charge)).status, 200);
    const order = await orderOf(checkout.stripeSessionId!);
    assert.match(order.holdReason ?? "", /Order risk is high/);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "the hold voided the bought card");
    const lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    return { order, paymentIntent, cardLine: lines.find((l) => l.variantId === card.id)!, shirt: lines.find((l) => l.variantId !== card.id)! };
  };
  /** A staff refund of `amountMinor`, naming `line` when given; Stripe answers `status`. Returns the order's refund rows: [gift card leg, Stripe leg]. */
  const splitRefund = async (order: { id: string; number: number }, amountMinor: number, line: { id: string } | null, status: "pending" | "succeeded" = "succeeded") => {
    w.stripe.refundStatus = status;
    try {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
        body: JSON.stringify({ amountMinor, reason: "Returned", ...(line ? { refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "CANCEL" }] } : {}) }),
      });
      assert.equal(res.status, 201, await res.text());
    } finally { w.stripe.refundStatus = "succeeded"; }
    const rows = await w.db.select({ id: refunds.id, amount: refunds.amountMinor, gift: refunds.giftTransactionId, status: refunds.status }).from(refunds)
      .where(and(eq(refunds.orgId, w.shop.orgId), eq(refunds.orderId, order.id)));
    const named = new Set((await w.db.select({ id: refundLines.refundId }).from(refundLines).where(and(eq(refundLines.orgId, w.shop.orgId), eq(refundLines.orderId, order.id)))).map((r) => r.id));
    return rows.map((r) => ({ ...r, lines: named.has(r.id) }));
  };
  const mixedVoidedOrder = async (email: string, paymentIntent: string) => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent,
    })))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(paymentIntent))).status, 200);
    const order = await orderOf(started.sessionId);
    assert.deepEqual(await unitStatuses(order.id), ["1:disabled"], "the hold voided the card");
    return { order };
  };
  const retiredOnly = async (orderId: string) => {
    assert.deepEqual(await unitStatuses(orderId), ["1:disabled"]);
    const [row] = await cardRows(orderId);
    assert.equal(row.card.voidedForOrder, null, "retired at the release: nothing can enable it");
    assert.equal(await pays(row.card.id), false);
    await assertKeptDisabledSignal(orderId);
  };

  test("a succeeded refund of only the other line keeps the voided card disabled for good on release", async () => {
    const { order } = await mixedVoidedOrder("other-line@example.com", "pi_giftheld_other_line");
    const [shirt] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.B.id)));
    await splitRefund(order, Number(shirt.unitPriceMinor), shirt);
    await release(order);
    await retiredOnly(order.id);
  });

  test("a split-tender refund of only the shirt keeps the voided card disabled for good on release", async () => {
    const { order, shirt } = await splitTenderOrder();
    const legs = await splitRefund(order, Number(shirt.unitPriceMinor), shirt);
    assert.deepEqual(legs.map((l) => [l.gift !== null, l.amount, l.lines]).sort(), [[false, 550n, true], [true, 450n, false]], "two legs; the lines are on the Stripe leg only");
    await release(order);
    await retiredOnly(order.id);
  });

  test("a refund of shipping only keeps the voided card disabled for good on release", async () => {
    const { order } = await mixedVoidedOrder("shipping-only@example.com", "pi_giftheld_shipping_only");
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
      body: JSON.stringify({ reason: "Late", shipping: { fullRefund: true } }),
    });
    assert.equal(res.status, 201, await res.text());
    await release(order);
    await retiredOnly(order.id);
  });

  test("after a release that kept the card disabled, staff's replacement is the only card that pays, whatever the refund does later", async () => {
    const pi = "pi_giftheld_replacement";
    const { order } = await voidedOrder("replacement@example.com", pi, 1);
    const goodwill = await amountRefund(order, 100, "pending");
    await release(order);
    await retiredOnly(order.id);
    const [original] = await cardRows(order.id);
    assert.equal((await w.admin("POST", `/gift-cards/${original.card.id}/disable`, { expectedVersion: original.card.version })).status, 409, "already disabled, as on base");
    const replacement = await w.admin("POST", "/gift-cards", { initialValue: "100" });
    assert.equal(replacement.status, 201, JSON.stringify(replacement.json));
    const replacementId = (replacement.json as { giftCard: { id: string } }).giftCard.id.split("/").at(-1)!;
    const failed = refundEvent("refund.failed", goodwill, "failed", pi, 100);
    assert.deepEqual((await Promise.all([deliver(w.app, w.shop.orgId, failed), deliver(w.app, w.shop.orgId, failed)])).map((r) => r.status), [200, 200]);
    const another = stripeEvent("refund.failed", { id: goodwill, object: "refund", status: "failed", payment_intent: pi, amount: 100, currency: "cad", metadata: {} }, `evt_replacement_again_${goodwill}`);
    assert.equal((await deliver(w.app, w.shop.orgId, another)).status, 200);
    await retiredOnly(order.id);
    assert.equal(await pays(replacementId), true, "one card of 10000 pays: the replacement");
  });

  // A card can be spent before the hold voids it. The segment states its balance at the release and the value it was issued with,
  // separately, and tells staff to reconcile first and issue only what is still owed: never the issued value as such.
  /**
   * A held order for one gift card per entry of `spends` (on one line unless `lines` says otherwise): each card, in line then unit order, first pays
   * that much (0n: nothing), then the high-risk charge voids them all. With `ending`, every card has those last characters from before the hold (a
   * card's last characters never change after it is issued).
   */
  const spentVoidedOrder = async (email: string, paymentIntent: string, spends: bigint[], lines = [{ variant: card, quantity: spends.length }], ending?: string) => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, lines, [], email);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent,
    })))).status, 200);
    const order = await orderOf(started.sessionId);
    const bought = await cardRows(order.id);
    for (const [i, spend] of spends.entries()) {
      if (spend > 0n) await withTx(w.db, (tx) => redeemGiftCard(tx, w.shop.orgId, bought[i].card.id, spend, { type: "probe", id: randomUUIDv7() }));
    }
    if (ending) await sameEndings(order.id, ending);
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(paymentIntent))).status, 200);
    assert.deepEqual((await cardRows(order.id)).map((r) => r.card.status), spends.map(() => "disabled"), "the hold voided every card");
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, card.id)));
    return { order, line };
  };

  // Two cards of one order can share their last characters (they are random). Each keeps its own segment, keyed by its id, with
  // its own balance; a second release changes nothing.
  /** Gives every card of the order the same last characters, as the code generator could; their codes stay apart. */
  const sameEndings = async (orderId: string, ending: string) => {
    const ids = (await cardRows(orderId)).map((r) => r.card.id);
    await w.db.update(giftCards).set({ lastCharacters: ending }).where(and(eq(giftCards.orgId, w.shop.orgId), inArray(giftCards.id, ids)));
    return ids;
  };
  const assertOneSegmentEach = async (orderId: string, ending: string, balances: string[]) => {
    const rows = await cardRows(orderId);
    assert.deepEqual(rows.map((r) => r.card.lastCharacters), rows.map(() => ending), "the cards share their last characters");
    assert.equal(new Set((await issued(orderId)).map((r) => r.code)).size, rows.length, "their codes differ");
    await assertKeptDisabledSignal(orderId);
    const segments = cardSegments(await flagOf(orderId));
    assert.equal(segments.length, rows.length, `one segment per card: ${segments.join(" | ")}`);
    for (const [i, { card: c }] of rows.entries()) {
      const [mine] = segments.filter((s) => s.startsWith(`Gift card ending ${ending} (card ${c.id}) `));
      assert.ok(mine?.includes(`balance ${balances[i]} CAD of 100.0 CAD issued`), `its own balance: ${mine}`);
    }
  };
  const releaseAgain = async (order: { id: string; number: number }) => {
    const before = await flagOf(order.id);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Again" })).status, 409, "a second release answers 409");
    assert.equal(await flagOf(order.id), before, "and leaves the flag byte for byte");
  };

  test("two cards on one line that share their last characters keep a segment each, with their own balance", async () => {
    const { order, line } = await spentVoidedOrder("same-ending-line@example.com", "pi_giftheld_same_ending_line", [2000n, 0n], undefined, "CCCC");
    await refundUnits(order, line, 1);
    await release(order);
    await assertOneSegmentEach(order.id, "CCCC", ["80.0", "100.0"]);
    await releaseAgain(order);
  });

  test("two cards on two lines (each its line's unit 1) that share their last characters keep a segment each", async () => {
    const { order, line } = await spentVoidedOrder("same-ending-lines@example.com", "pi_giftheld_same_ending_lines", [0n, 3000n],
      [{ variant: card, quantity: 1 }, { variant: otherCard, quantity: 1 }], "DDDD");
    assert.deepEqual((await cardRows(order.id)).map((r) => r.unit), [1, 1], "the unit alone does not tell them apart");
    await refundUnits(order, line, 1);
    await release(order);
    const balances = (await cardRows(order.id)).map((r) => decimal(r.card.balanceMinor, "CAD"));
    assert.deepEqual([...balances].sort(), ["100.0", "70.0"]);
    await assertOneSegmentEach(order.id, "DDDD", balances);
    await releaseAgain(order);
  });

  test("a card spent in part and a card spent in full say their balance and issued value apart, and what staff reconcile first", async () => {
    // The same last characters, as random ones can be: each segment is found by its card's id.
    const { order, line } = await spentVoidedOrder("spent-before-hold@example.com", "pi_giftheld_spent_before", [5500n, 10000n], undefined, "EEEE");
    await refundUnits(order, line, 1);
    await release(order);
    await assertKeptDisabledSignal(order.id);
    const [part, full] = await cardRows(order.id);
    assert.deepEqual([part.card.balanceMinor, full.card.balanceMinor], [4500n, 0n]);
    const segments = cardSegments(await flagOf(order.id));
    const partSegment = segments.find((s) => s.startsWith(`Gift card ending ${part.card.lastCharacters} (card ${part.card.id}) `))!;
    const fullSegment = segments.find((s) => s.startsWith(`Gift card ending ${full.card.lastCharacters} (card ${full.card.id}) `))!;
    assert.ok(partSegment.includes("balance 45.0 CAD of 100.0 CAD issued"), partSegment);
    assert.match(partSegment, /reconcile the card's redemptions and this order's refunds first/);
    assert.match(partSegment, /only the amount still owed, never the issued value as such/);
    assert.ok(fullSegment.includes("balance 0.0 CAD of 100.0 CAD issued: nothing is left on it"), fullSegment);
    assert.match(fullSegment, /the buyer is owed value only if staff decide so/);
    for (const s of [partSegment, fullSegment]) assert.doesNotMatch(s, /still owed its value \(100\.0 CAD\)/, "never the issued value as what is owed");
  });

  test("the segment's balance is the card's at the release, written exactly however large", async () => {
    const { order, line } = await voidedOrder("large-balance@example.com", "pi_giftheld_large_balance", 1);
    const [voided] = await cardRows(order.id);
    // Past 2^53, where a Number would round: the text must come from the bigints. Written during the hold, so only a read at release sees them.
    await w.db.update(giftCards).set({ initialMinor: 9007199254740993123n, balanceMinor: 9007199254740993001n })
      .where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, voided.card.id)));
    await refundUnits(order, line, 1);
    await release(order);
    const [segment] = cardSegments(await flagOf(order.id));
    assert.ok(segment.includes("balance 90071992547409930.01 CAD of 90071992547409931.23 CAD issued"), segment);
  });

  // A live hold only suspends its cards. Staff who mean to replace one disable it first, and that disable (the one staff path,
  // cm.gift_card.disable) retires it for good: it answers 200, the card stops naming the order, and the release cannot bring it back. A card that
  // is disabled and names no order still answers 409.
  const disableOf = (c: { id: string; version: number }) => w.admin("POST", `/gift-cards/${c.id}/disable`, { expectedVersion: c.version });
  const giftCardEventsOf = async (legacyId: bigint) => (await w.t.pool.query("select topic from base.cm__outbox where org_id = $1 and topic like 'gift_cards/%' and payload ->> 'id' = $2 order by id",
    [w.shop.orgId, String(legacyId)])).rows.map((r: { topic: string }) => r.topic);

  /** The suspension segment of one card on the order's flag, if any. */
  const suspensionOf = async (orderId: string, c: { id: string; lastCharacters: string | null }) =>
    cardSegments(await flagOf(orderId)).filter((s) => s.startsWith(`Gift card ending ${c.lastCharacters} (card ${c.id}) is only suspended`));
  const readCard = async (id: string) => ((await w.admin("GET", `/gift-cards/${id}`)).json as { giftCard: { enabled: boolean; heldForOrder: string | null } }).giftCard;

  test("a live hold says, on the order and on the card's read, that the card is only suspended; a clean release takes both away", async () => {
    const { order } = await voidedOrder("suspended-signal@example.com", "pi_giftheld_suspended_signal", 2);
    const flag = await flagOf(order.id);
    for (const { card: c, code } of await w.db.select({ card: giftCards, code: orderGiftCards.code }).from(orderGiftCards)
      .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)))) {
      const [segment] = await suspensionOf(order.id, c);
      assert.ok(segment, `a suspension segment for the card ending ${c.lastCharacters}: ${flag}`);
      assert.match(segment, /is only suspended while this order is held: releasing the hold with no refund on the order makes it work again/);
      assert.match(segment, /To replace it, first disable it in Admin \(cm\.gift_card\.disable\), which retires it for good/);
      assert.ok(!flag!.includes(code) && !flag!.includes(code.replaceAll("-", "")), "never the code");
      assert.deepEqual(await readCard(c.id).then((g) => [g.enabled, g.heldForOrder]), [false, order.id], "the card's read names the hold");
    }
    assert.match(flag!, /Order risk is high/, "the hold's own reason stays");
    await release(order);
    assert.deepEqual(cardSegments(await flagOf(order.id)), [], "a clean release takes the segments away");
    for (const r of await cardRows(order.id)) assert.deepEqual(await readCard(r.card.id).then((g) => [g.enabled, g.heldForOrder]), [true, null]);
  });

  test("staff disable a card a live hold suspended: it is retired for good, so after a replacement and the release 10000 pays", async () => {
    const { order } = await voidedOrder("suspended-replace@example.com", "pi_giftheld_suspended_replace", 1);
    const [suspended] = await cardRows(order.id);
    assert.equal(suspended.card.voidedForOrder, order.id);
    // A note still changes while the card is suspended, and the card stays suspended.
    const noted = await w.admin("PATCH", `/gift-cards/${suspended.card.id}`, { expectedVersion: suspended.card.version, note: "Replacement requested" });
    assert.equal(noted.status, 200, JSON.stringify(noted.json));
    const [renoted] = await cardRows(order.id);
    assert.deepEqual([renoted.card.status, renoted.card.voidedForOrder], ["disabled", order.id], "a note edit keeps the suspension");
    const before = await giftCardEventsOf(renoted.card.legacyId);
    assert.equal((await suspensionOf(order.id, renoted.card)).length, 1, "the order says the card is only suspended");

    const disabled = await disableOf(renoted.card);
    assert.equal(disabled.status, 200, JSON.stringify(disabled.json));
    assert.deepEqual(await suspensionOf(order.id, renoted.card), [], "retired: the suspension segment goes");
    assert.equal((disabled.json as { giftCard: { heldForOrder: string | null } }).giftCard.heldForOrder, null);
    const [retired] = await cardRows(order.id);
    assert.deepEqual([retired.card.status, retired.card.voidedForOrder, retired.card.version], ["disabled", null, renoted.card.version + 1], "retired once, for good");
    assert.deepEqual((await giftCardEventsOf(retired.card.legacyId)).slice(before.length), ["gift_cards/disable"], "recorded as a staff disable");
    assert.equal((await disableOf(retired.card)).status, 409, "a second disable: already disabled, as on base");

    const replacement = await w.admin("POST", "/gift-cards", { initialValue: "100" });
    assert.equal(replacement.status, 201, JSON.stringify(replacement.json));
    const replacementId = (replacement.json as { giftCard: { id: string } }).giftCard.id.split("/").at(-1)!;
    await release(order);
    const [after] = await cardRows(order.id);
    assert.deepEqual([after.card.status, after.card.voidedForOrder], ["disabled", null], "the release does not bring back the card staff disabled");
    assert.equal(await redeemableTogether([after.card.id, replacementId]), 10000n, "10000 paid, 10000 redeemable");
  });

  test("a release and a staff disable of a suspended card at once: never the original working after staff disabled it", async () => {
    for (const i of [1, 2, 3]) {
      const { order } = await voidedOrder(`suspended-race${i}@example.com`, `pi_giftheld_suspended_race_${i}`, 1);
      const [suspended] = await cardRows(order.id);
      const [released, disabled] = await Promise.all([
        w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked" }), disableOf(suspended.card),
      ]);
      assert.equal(released.status, 200);
      const [after] = await cardRows(order.id);
      assert.equal(after.card.voidedForOrder, null, "no marker is left either way");
      if (disabled.status === 200) assert.equal(after.card.status, "disabled", "staff disabled it first: the release leaves it disabled");
      else {
        // The release restored it first: the disable read an older version and is refused, so staff read the card again (it works) and issue nothing.
        assert.equal(disabled.status, 409, JSON.stringify(disabled.json));
        assert.equal(after.card.status, "active");
      }
    }
  });

  test("a disable of a card that is disabled and names no order still answers 409, as on base", async () => {
    const { order } = await voidedOrder("plain-disabled@example.com", "pi_giftheld_plain_disabled", 1);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    const [retired] = await cardRows(order.id);
    assert.deepEqual([retired.card.status, retired.card.voidedForOrder], ["disabled", null]);
    assert.equal((await disableOf(retired.card)).status, 409);
  });

  test("two releases at once restore the card once", async () => {
    const { order } = await voidedOrder("two-releases@example.com", "pi_giftheld_two_releases", 1);
    const [voided] = await cardRows(order.id);
    const answers = await Promise.all([1, 2].map(() => w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "owner", note: "Checked" })));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
    const [restored] = await cardRows(order.id);
    assert.equal(restored.card.status, "active");
    assert.equal(restored.card.version, voided.card.version + 1, "restored once");
    assert.equal(restored.card.voidedForOrder, null);
    assert.deepEqual(cardSegments(await flagOf(order.id)), [], "a clean release adds no signal");
  });

  // A card's note is free text about the buyer, and a gift card event names no customer, so erasure cannot find its copies. The events a
  // hold and its release queue carry no note: erasure leaves at most the copy a staff edit queued before.
  test("the events a hold and its release queue carry no copy of the card's note", async () => {
    const pi = "pi_giftheld_note";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], "note@example.com");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "note@example.com", paymentIntent: pi,
    })))).status, 200);
    const order = await orderOf(started.sessionId);
    const [{ card: bought }] = await cardRows(order.id);
    const note = "Review Person, call on Tuesday";
    await withTx(w.db, (tx) => updateGiftCard(tx, w.shop.orgId, bought.id, bought.version, { note }));
    const cardEvents = async () => (await w.t.pool.query("select id, topic, payload from base.cm__outbox where org_id = $1 and topic like 'gift_cards/%' and payload ->> 'id' = $2 order by id",
      [w.shop.orgId, String(bought.legacyId)])).rows as { id: string; topic: string; payload: Record<string, unknown> }[];
    const earlier = new Set((await cardEvents()).map((e) => e.id));
    assert.equal((await deliver(w.app, w.shop.orgId, riskyCharge(pi))).status, 200);
    await release(order);
    assert.ok(order.customerId, "the order names its customer");
    await withTx(w.db, (tx) => redactCustomer(tx, w.shop.orgId, order.customerId!, { by: "test", reason: null }, true, new Date()));

    const events = (await cardEvents()).filter((e) => !earlier.has(e.id));
    assert.deepEqual(events.map((e) => [e.topic, e.payload.disabled_at === null]), [["gift_cards/disable", false], ["gift_cards/update", true]], "the hold's void, then the release");
    for (const e of events) {
      assert.ok("note" in e.payload, `${e.topic} keeps the shape of a gift card event`);
      assert.equal(e.payload.note, null, `${e.topic} carries no note`);
    }
    const copies = (await w.t.pool.query("select count(*)::int n from base.cm__outbox where org_id = $1 and payload::text like $2", [w.shop.orgId, `%${note}%`])).rows[0].n;
    assert.ok(copies <= 1, `at most the staff edit's own event, from before the hold, still holds the note (found ${copies})`);
    assert.equal((await cardRows(order.id))[0].card.note, "[redacted]");
  });

  test("a normal charge after the paid session leaves its one card working, on the thank-you page and in the confirmation email", async () => {
    const sent = w.mailbox.sent.length;
    const { sessionId, order } = await sessionThenCharge("late-ok@example.com", "pi_giftheld_lateok", safeCharge);
    assert.equal(order.holdReason, null);
    assert.equal((await issued(order.id)).length, 1);
    const { code, card: state } = await card0(order.id);
    assert.equal(state.status, "active");
    assert.equal(await pays(state.id), true);
    assert.match(await thanks(sessionId), new RegExp(code));
    const mail = w.mailbox.sent.slice(sent).filter((m) => m.to === "late-ok@example.com");
    assert.ok(mail.some((m) => `${m.text ?? ""}${m.html ?? ""}`.includes(code)), "the confirmation email carries the code");
  });

  test("a shop that does not hold high-risk orders keeps the card working after a high-risk charge", async () => {
    await w.db.update(shops).set({ holdHighRiskOrders: false }).where(eq(shops.orgId, w.shop.orgId));
    try {
      const { order } = await sessionThenCharge("nohold@example.com", "pi_giftheld_nohold", riskyCharge);
      assert.equal(order.holdReason, null);
      assert.equal((await issued(order.id)).length, 1);
      assert.equal((await card0(order.id)).card.status, "active");
    } finally {
      await w.db.update(shops).set({ holdHighRiskOrders: true }).where(eq(shops.orgId, w.shop.orgId));
    }
  });
});
