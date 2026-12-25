// One-click post-purchase offers through the real app: a paid order's thank-you page signs the offer, POST /checkouts/blocks takes it, and the
// order, its stock, its payment and its events are read back. Stripe is FakeStripe; the database is real, and scripts/check-invariants.sql runs on it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { withOrg } from "../db/org-scope.ts";
import { checkoutBlocks, orderEdits, orderLines, orders, paymentTransactions, postPurchaseOffers, providerEvents, refunds, shops } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { submitBlock } from "./block-submit.ts";
import { sweepPostPurchaseOffers } from "./post-purchase.ts";
import { chargeObject, deliver, seedShop, setTestOnHand, stripeEvent } from "./test-support.ts";

const key = "checkout-blocks-local-only-signature-key";
const origin = "https://checkout.example";
const storefront = "https://shop.example";
const settings = settingsFromEnv({ ARCHWAY_CHECKOUT_URL: origin, ARCHWAY_STOREFRONT_URL: storefront });
const block = { id: "offer", enabled: true, order: 0, slot: "thank_you_after_details", type: "upsell_offer", heading: "Add another size?", variantIds: ["11", "12"], ctaLabel: "Add" };
const MINUTE = 60_000;

type Json = Record<string, any>;

describe("one-click post-purchase offers", () => {
  let w: Awaited<ReturnType<typeof orderWorld>>;
  let orgId: string;
  before(async () => {
    w = await orderWorld("ppu", { stockA: 50 });
    orgId = w.shop.orgId;
    Object.assign(w.checkout, { statusLinkSecret: key, paymentsShop: orgId });
    await w.db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [{ ...block, mode: "one_click_order_amend" }] });
  });
  after(() => w.done());

  let seq = 0;
  /** A paid order of one B (10.00 + 5.00 shipping), its card saved at Stripe unless `saved` is false. */
  async function paidOrder(o: { saved?: boolean; tax?: boolean } = {}) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], o.tax ? { tax: 195, shippingTax: 65 } : {});
    if (o.saved !== false) w.stripe.savedPaymentMethods.set(order.stripePaymentIntentId!, { customer: `cus_ppu_${++seq}`, payment_method: `pm_ppu_${seq}` });
    return order;
  }
  const thanksPage = async (order: { stripeCheckoutSessionId: string | null }) =>
    (await withOrg(orgId, () => w.app.request(`${storefront}/orders/thanks?session_id=${order.stripeCheckoutSessionId}`))).text();
  /** The offer button the thank-you page shows: its signed proof, and whether it is a one-click offer. */
  async function offerOf(order: { stripeCheckoutSessionId: string | null }) {
    const button = (await thanksPage(order)).match(/<button type="button" data-offer="([^"]+)"( data-one-click)?>/);
    assert.ok(button, "the thank-you page shows the offer");
    return { proof: button[1], oneClick: Boolean(button[2]) };
  }
  async function accept(order: { stripeCheckoutSessionId: string | null }, body: Json, app: Pick<Hono, "request"> = w.app) {
    const res = await withShopSettings(orgId, settings, () => app.request(new Request(origin + "/checkouts/blocks", {
      method: "POST", headers: { "content-type": "application/json", origin, "x-forwarded-host": "other.example" },
      body: JSON.stringify({ sessionId: order.stripeCheckoutSessionId, ...body }),
    })));
    return { status: res.status, json: await res.json() as Json };
  }
  const reread = async (id: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, id))))[0];
  const linesOf = (orderId: string) => w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId)));
  const offersOf = (orderId: string) => w.db.select().from(postPurchaseOffers).where(and(eq(postPurchaseOffers.orgId, orgId), eq(postPurchaseOffers.orderId, orderId)));
  const chargesOf = (orderId: string) => w.stripe.exchangePaymentIntentCalls.filter(c => (c.params.metadata as Json).order_id === orderId);
  /** The order's money, lines and the stock of A: what a refused accept must leave exactly as it was. */
  async function snapshot(orderId: string) {
    const o = await reread(orderId);
    return {
      money: [o.totalMinor, o.subtotalMinor, o.taxMinor, o.capturedMinor, o.financialStatus, o.fulfillmentStatus],
      lines: (await linesOf(orderId)).map(l => [l.id, l.quantity, l.editedQuantity]),
      edits: (await w.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId)))).length,
      stock: await w.level(w.shop.A.id),
    };
  }

  test("a taxed paid order takes the offer in one click: one off-session charge, the line, its tax, the payment, the stock and the events", async () => {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = 1300;
    const order = await paidOrder({ tax: true });
    const before = await snapshot(order.id);
    const offer = await offerOf(order);
    assert.equal(offer.oneClick, true);

    const first = await accept(order, { proof: offer.proof, idempotencyKey: "click-key-0001" });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json, { status: "charged", message: "Added to your order. CA$22.60 was charged to your card." });

    // One charge: A at 20.00 plus 13% tax, off-session on the card that paid the order.
    const charges = chargesOf(order.id);
    assert.equal(charges.length, 1);
    const [row] = await offersOf(order.id);
    const saved = w.stripe.savedPaymentMethods.get(order.stripePaymentIntentId!)!;
    assert.deepEqual(
      [charges[0].params.amount, charges[0].params.currency, charges[0].params.customer, charges[0].params.payment_method, charges[0].params.off_session, charges[0].params.confirm, charges[0].key],
      [2260, "cad", saved.customer, saved.payment_method, true, true, `ppu:${orgId}:${row.id}`]);
    assert.deepEqual([row.status, row.unitMinor, row.taxMinor, row.totalMinor, row.currency, row.providerPaymentId], ["charged", 2000n, 260n, 2260n, "CAD", charges[0].id]);

    // The order: the new line with its tax, the edit that added it, and a sale of exactly the amount charged.
    const lines = await linesOf(order.id);
    const added = lines.find(l => l.id === row.orderLineId)!;
    assert.equal(lines.length, 2);
    assert.deepEqual([added.variantId, added.quantity, added.unitPriceMinor, added.taxMinor, added.requiresShipping, added.addedByEditId], [w.shop.A.id, 1, 2000n, 260n, true, row.editId]);
    const [edit] = await w.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, order.id)));
    assert.deepEqual([edit.id, edit.priceDifferenceMinor, edit.taxDifferenceMinor, edit.paidMinor], [row.editId, 2260n, 260n, 2260n]);
    const sales = await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.providerPaymentId, charges[0].id)));
    assert.deepEqual(sales.map(s => [s.kind, s.status, s.amountMinor, s.currency]), [["sale", "succeeded", 2260n, "CAD"]]);
    const paid = await reread(order.id);
    assert.equal(paid.capturedMinor, order.capturedMinor + 2260n);
    assert.equal(paid.financialStatus, "paid");
    const detail = await w.admin("GET", `/orders/${order.id}`);
    assert.equal(detail.json.order.currentTotalMinor ?? detail.json.currentTotalMinor, (order.totalMinor + 2260n).toString());

    // The line ships with the rest of the order, and its unit is committed.
    const fos = await w.admin("GET", `/orders/${order.id}/fulfillment-orders`);
    assert.ok(JSON.stringify(fos.json).includes(added.id), "the open fulfilment order holds the new line");
    const stock = await w.level(w.shop.A.id);
    assert.deepEqual([stock.committed, stock.on_hand], [before.stock.committed + 1, before.stock.on_hand]);

    // The events an edit and its payment send.
    const edited = (await w.events("orders/edited")).filter(e => e.order_edit.id === row.editId);
    assert.equal(edited.length, 1);
    assert.deepEqual(edited[0].order_edit.line_items.additions.map((l: Json) => [l.id, l.quantity]), [[added.id, 1]]);
    assert.equal((await w.events("orders/updated")).filter(e => e.order_edit_id === row.editId && e.payment_collected_minor === "2260").length, 1);
    assert.deepEqual(await w.violations(), []);

    // The same click again, and the same offer under another key: the first answer, no second charge, no second line.
    assert.deepEqual(await accept(order, { proof: offer.proof, idempotencyKey: "click-key-0001" }), first);
    assert.deepEqual(await accept(order, { proof: offer.proof, idempotencyKey: "click-key-0002" }), first);
    assert.deepEqual(await accept(order, { proof: offer.proof }), first);
    assert.equal(chargesOf(order.id).length, 1);
    assert.equal((await linesOf(order.id)).length, 2);
    assert.equal((await offersOf(order.id)).length, 1);
    assert.equal((await w.level(w.shop.A.id)).committed, before.stock.committed + 1);

    // The admin's audit view, and a reloaded page that no longer offers what was taken.
    const audit = await w.admin("GET", `/orders/${order.number}/post-purchase-offers`);
    assert.equal(audit.status, 200);
    assert.deepEqual(audit.json.postPurchaseOffers.map((o: Json) => [o.id, o.idempotencyKey, o.status, o.totalMinor, o.orderLineId, o.editId, o.providerPaymentId]),
      [[row.id, "click-key-0001", "charged", "2260", added.id, row.editId, charges[0].id]]);
    assert.doesNotMatch(await thanksPage(order), /data-offer=/);
    assert.deepEqual(await w.violations(), []);
    await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = null;
  });

  test("an order whose prices hold the tax is charged the shown price, with the tax inside it", async (t) => {
    await w.db.update(shops).set({ pricesIncludeTax: true, taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = 1300;
    t.after(async () => {
      await w.db.update(shops).set({ pricesIncludeTax: false, taxMode: "none" }).where(eq(shops.orgId, orgId));
      w.stripe.taxRateBps = null;
    });
    const placed = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 173, shippingTax: 58 });
    assert.equal(placed.taxesIncluded, true);
    w.stripe.savedPaymentMethods.set(placed.stripePaymentIntentId!, { customer: "cus_ppu_incl", payment_method: "pm_ppu_incl" });
    const order = placed;
    const done = await accept(order, { proof: (await offerOf(order)).proof, idempotencyKey: "tax-inside-key-1" });
    assert.deepEqual([done.status, done.json.status], [200, "charged"], JSON.stringify(done.json));
    // 20.00 with 13% inside it: 2.30 of tax, and the card is charged the 20.00 the page showed.
    const [row] = await offersOf(order.id);
    assert.deepEqual([row.status, row.totalMinor, row.taxMinor], ["charged", 2000n, 230n]);
    assert.equal(chargesOf(order.id)[0].params.amount, 2000);
    assert.equal(w.stripe.refundCalls.length, 0);
    assert.equal((await reread(order.id)).capturedMinor, order.capturedMinor + 2000n);
    const [edit] = await w.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, order.id)));
    assert.deepEqual([edit.priceDifferenceMinor, edit.taxDifferenceMinor, edit.paidMinor], [2000n, 230n, 2000n]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a double click and a click with no key are one accept", async () => {
    const order = await paidOrder();
    const { proof } = await offerOf(order);
    const [a, b] = await Promise.all([accept(order, { proof, idempotencyKey: "double-click-1" }), accept(order, { proof, idempotencyKey: "double-click-1" })]);
    // The slower request either sees the finished accept or is told to ask again; it never charges.
    assert.ok([a, b].some(r => r.status === 200 && r.json.status === "charged"), JSON.stringify([a, b]));
    assert.ok([a, b].every(r => r.status === 200 || r.status === 503 || r.status === 409), JSON.stringify([a, b]));
    const again = await accept(order, { proof, idempotencyKey: "double-click-1" });
    assert.deepEqual([again.status, again.json.status], [200, "charged"]);
    assert.equal(chargesOf(order.id).length, 1);
    assert.deepEqual((await offersOf(order.id)).map(o => o.status), ["charged"]);
    assert.equal((await linesOf(order.id)).length, 2);

    const other = await paidOrder();
    const unkeyed = await offerOf(other);
    const [c, d] = [await accept(other, { proof: unkeyed.proof }), await accept(other, { proof: unkeyed.proof })];
    assert.deepEqual([c.status, c.json.status], [200, "charged"]);
    assert.deepEqual(d, c);
    assert.equal(chargesOf(other.id).length, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("no stock left refuses before Stripe is asked, and two orders racing for the last unit charge one of them", async () => {
    const [one, two] = [await paidOrder(), await paidOrder()];
    const [first, second] = [await offerOf(one), await offerOf(two)];
    const level = await w.level(w.shop.A.id);
    const calls = w.stripe.exchangePaymentIntentCalls.length;
    await setTestOnHand(w.db, orgId, w.shop.A.id, w.shop.locationId, level.committed);
    const before = await snapshot(one.id);
    const none = await accept(one, { proof: first.proof, idempotencyKey: "sold-out-key-1" });
    assert.deepEqual([none.status, none.json.status, none.json.ineligible_reason], [409, "ineligible", "out_of_stock"]);
    assert.equal(w.stripe.exchangePaymentIntentCalls.length, calls, "Stripe is not asked for an item that is gone");
    assert.deepEqual(await snapshot(one.id), before);
    assert.deepEqual(await offersOf(one.id), []);

    await setTestOnHand(w.db, orgId, w.shop.A.id, w.shop.locationId, level.committed + 1);
    const raced = await Promise.all([accept(one, { proof: first.proof, idempotencyKey: "last-unit-key-1" }), accept(two, { proof: second.proof, idempotencyKey: "last-unit-key-2" })]);
    assert.deepEqual(raced.map(r => r.json.status).sort(), ["charged", "ineligible"], JSON.stringify(raced));
    assert.equal(raced.find(r => r.json.status === "ineligible")!.json.ineligible_reason, "out_of_stock");
    assert.equal(w.stripe.exchangePaymentIntentCalls.length, calls + 1, "only the accept that got the unit was charged");
    assert.equal((await w.level(w.shop.A.id)).committed, level.committed + 1);
    assert.deepEqual(await w.violations(), []);
    await setTestOnHand(w.db, orgId, w.shop.A.id, w.shop.locationId, level.on_hand);
  });

  test("a declined card gives the stock back and leaves the order as it was", async (t) => {
    const order = await paidOrder();
    const { proof } = await offerOf(order);
    const before = await snapshot(order.id);
    w.stripe.declinePaymentIntent = "insufficient_funds";
    t.after(() => { w.stripe.declinePaymentIntent = null; });
    const declined = await accept(order, { proof, idempotencyKey: "declined-key-1" });
    assert.deepEqual([declined.status, declined.json.status, declined.json.error], [402, "failed", "Your card was declined. Your order is unchanged and you were not charged."]);
    assert.deepEqual(await snapshot(order.id), before);
    assert.deepEqual((await offersOf(order.id)).map(o => [o.status, o.errorCode, o.providerPaymentId, o.orderLineId]), [["failed", "card_declined", null, null]]);
    // The same key answers the same refusal, even once the card would work.
    w.stripe.declinePaymentIntent = null;
    const replayed = await accept(order, { proof, idempotencyKey: "declined-key-1" });
    assert.deepEqual([replayed.status, replayed.json.status, replayed.json.error], [declined.status, declined.json.status, declined.json.error]);
    assert.equal(chargesOf(order.id).length, 0);
    assert.equal((await w.events("orders/edited")).filter(e => e.order.id === Number(order.legacyId)).length, 0);
    assert.deepEqual(await w.violations(), []);
  });

  test("a card that wants its buyer falls back to a new checkout with nothing charged and nothing held", async (t) => {
    t.after(() => { w.stripe.failPaymentIntent = false; w.stripe.paymentIntentStatus = "succeeded"; });
    // Stripe refuses the off-session charge outright (authentication_required).
    const refused = await paidOrder();
    const before = await snapshot(refused.id);
    w.stripe.failPaymentIntent = true;
    const sca = await accept(refused, { proof: (await offerOf(refused)).proof, idempotencyKey: "needs-3ds-key-1" });
    w.stripe.failPaymentIntent = false;
    assert.deepEqual([sca.status, sca.json.status], [200, "requires_action"]);
    assert.match(sca.json.checkoutUrl, /^https:\/\/checkout\.example\/checkouts\/cn\//);
    assert.deepEqual(await snapshot(refused.id), before);
    assert.deepEqual((await offersOf(refused.id)).map(o => [o.status, o.errorCode]), [["requires_action", "authentication_required"]]);

    // Stripe makes the payment and leaves it waiting on 3DS: it is cancelled, never left open against the card.
    const waiting = await paidOrder();
    const snap = await snapshot(waiting.id);
    w.stripe.paymentIntentStatus = "requires_action";
    const held = await accept(waiting, { proof: (await offerOf(waiting)).proof, idempotencyKey: "needs-3ds-key-2" });
    w.stripe.paymentIntentStatus = "succeeded";
    assert.deepEqual([held.status, held.json.status], [200, "requires_action"]);
    const [intent] = chargesOf(waiting.id);
    assert.ok(w.stripe.canceledIntents.includes(intent.id));
    assert.deepEqual(await snapshot(waiting.id), snap);
    assert.deepEqual((await offersOf(waiting.id)).map(o => [o.status, o.providerPaymentId, o.orderLineId]), [["requires_action", intent.id, null]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an order with no saved card shows the offer as a new checkout, and a proof whose card is gone degrades to one", async () => {
    const plain = await paidOrder({ saved: false });
    const shown = await offerOf(plain);
    assert.equal(shown.oneClick, false);
    const legacy = await accept(plain, { proof: shown.proof });
    assert.equal(legacy.status, 200);
    assert.deepEqual(Object.keys(legacy.json), ["checkoutUrl"]);

    const order = await paidOrder();
    const { proof, oneClick } = await offerOf(order);
    assert.equal(oneClick, true);
    const before = await snapshot(order.id);
    w.stripe.savedPaymentMethods.delete(order.stripePaymentIntentId!);
    const degraded = await accept(order, { proof, idempotencyKey: "card-gone-key-1" });
    assert.deepEqual([degraded.status, degraded.json.status, degraded.json.ineligible_reason], [200, "new_checkout", "no_saved_payment_method"]);
    assert.match(degraded.json.checkoutUrl, /^https:\/\/checkout\.example\/checkouts\/cn\//);
    assert.deepEqual(await snapshot(order.id), before);
    assert.equal(chargesOf(order.id).length, 0);
    assert.deepEqual(await offersOf(order.id), []);
  });

  test("a shipped, cancelled, refunded or late order is refused, at the page and at the accept", async () => {
    const changes: [string, Partial<typeof orders.$inferInsert>][] = [
      ["order_fulfilled", { fulfillmentStatus: "fulfilled" }],
      ["order_fulfilled", { fulfillmentStatus: "partial" }],
      ["order_cancelled", { status: "cancelled" }],
      ["order_closed", { status: "closed" }],
      ["order_refunded", { financialStatus: "partially_refunded" }],
      ["order_on_hold", { holdReason: "fraud_review" }],
      ["window_closed", { placedAt: new Date(Date.now() - 31 * MINUTE) }],
    ];
    for (const [reason, change] of changes) {
      const order = await paidOrder();
      const { proof, oneClick } = await offerOf(order);
      assert.equal(oneClick, true);
      await w.db.update(orders).set(change).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      const before = await snapshot(order.id);
      const refused = await accept(order, { proof, idempotencyKey: "refused-key-" + reason });
      assert.deepEqual([refused.status, refused.json.status, refused.json.ineligible_reason], [409, "ineligible", reason], JSON.stringify(change));
      assert.deepEqual(await snapshot(order.id), before);
      assert.equal(chargesOf(order.id).length, 0);
      assert.deepEqual(await offersOf(order.id), []);
      // The page stops signing one-click offers for it: what it shows, if anything, is the new-checkout offer.
      assert.doesNotMatch(await thanksPage(order), /data-one-click/);
      // Put the row back as the order's own writers left it, so the invariants keep describing real orders.
      const restore = Object.fromEntries(Object.keys(change).map(k => [k, order[k as keyof typeof order]]));
      await w.db.update(orders).set(restore).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    }
  });

  test("a forged, expired, replayed-elsewhere or cross-shop proof is refused", async (t) => {
    const order = await paidOrder();
    const { proof } = await offerOf(order);
    const before = await snapshot(order.id);
    const [data, signature] = proof.split(".");
    const tampered = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    assert.deepEqual([tampered.type, tampered.mode, tampered.orderId, tampered.unitMinor, tampered.quantity, tampered.currency], ["amend", "one_click_order_amend", order.id, "2000", 1, "CAD"]);
    assert.ok(tampered.expiresAt <= order.placedAt.getTime() + 30 * MINUTE, "a signed offer never outlives the order's window");
    const other = await paidOrder();
    for (const forged of [
      Buffer.from(JSON.stringify({ ...tampered, unitMinor: "1" })).toString("base64url") + "." + signature,
      Buffer.from(JSON.stringify({ ...tampered, orderId: other.id })).toString("base64url") + "." + signature,
      Buffer.from(JSON.stringify({ ...tampered, quantity: 5 })).toString("base64url") + "." + signature,
      data + "." + signature.slice(0, -2) + "AA",
    ]) {
      assert.equal((await accept(order, { proof: forged, idempotencyKey: "forged-key-0001" })).status, 403);
    }
    // A price or an order named beside the proof is ignored, not trusted: nothing in the body but the proof and the key is read.
    assert.equal((await accept(order, { proof, idempotencyKey: "bad key!" })).status, 403);
    // Another order's session cannot spend this order's proof.
    assert.equal((await accept(other, { proof, idempotencyKey: "wrong-session-1" })).status, 403);

    // Another shop's checkout host is handed this shop's proof and session: the proof names its shop, and the host serves only its own.
    const foreign = await seedShop(w.db);
    const foreignHost = new Hono();
    foreignHost.post("/checkouts/blocks", c => submitBlock(c, w.db, w.checkout, foreign.orgId));
    assert.equal((await accept(order, { proof, idempotencyKey: "cross-shop-key-1" }, foreignHost)).status, 403);

    // The proof expires with the window even if the order row still looked eligible.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * MINUTE });
    const late = await accept(order, { proof, idempotencyKey: "expired-key-0001" });
    t.mock.timers.reset();
    assert.equal(late.status, 403);

    assert.deepEqual(await snapshot(order.id), before);
    assert.equal(chargesOf(order.id).length + chargesOf(other.id).length, 0);
    assert.deepEqual(await offersOf(order.id), []);
  });

  test("row-level security keeps one shop's accepts from another", async () => {
    const order = await paidOrder();
    const done = await accept(order, { proof: (await offerOf(order)).proof, idempotencyKey: "rls-check-key-1" });
    assert.equal(done.json.status, "charged");
    const foreign = await seedShop(w.db);
    const role = `ppu_reader_${process.pid}`;
    const client = await w.t.pool.connect();
    try {
      await client.query(`create role ${role} nologin nosuperuser nobypassrls`);
      await client.query(`grant usage on schema base to ${role}`);
      await client.query(`grant select, insert on base.cm__post_purchase_offers to ${role}`);
      const count = async (org: string) => {
        await client.query("begin");
        try {
          await client.query(`set local role ${role}`);
          await client.query("select set_config('app.org_id', $1, true)", [org]);
          return Number((await client.query("select count(*) from base.cm__post_purchase_offers where order_id = $1", [order.id])).rows[0].count);
        } finally { await client.query("rollback"); }
      };
      assert.equal(await count(orgId), 1);
      assert.equal(await count(foreign.orgId), 0);
      assert.equal(await count(""), 0, "no shop bound: no rows");
      // Nor can another shop write a row into this one.
      await client.query("begin");
      await client.query(`set local role ${role}`);
      await client.query("select set_config('app.org_id', $1, true)", [foreign.orgId]);
      await assert.rejects(client.query(
        `insert into base.cm__post_purchase_offers (org_id, id, order_id, checkout_id, block_id, variant_id, quantity, unit_minor, tax_minor, total_minor, currency, idempotency_key, provider)
         values ($1, gen_random_uuid(), $2, $3, 'offer', $4, 1, 1, 0, 1, 'CAD', 'cross-shop-insert', 'stripe')`, [orgId, order.id, order.checkoutId, w.shop.A.id]), /row-level security/);
      await client.query("rollback");
    } finally {
      await client.query("rollback").catch(() => {});
      await client.query(`drop owned by ${role}`).catch(() => {});
      await client.query(`drop role if exists ${role}`).catch(() => {});
      client.release();
    }
  });

  test("a lost answer from Stripe leaves the accept pending: the same click finishes it, and the sweep closes what nobody came back for", async () => {
    // Stripe took the money and the answer was lost.
    const order = await paidOrder();
    const { proof } = await offerOf(order);
    const stock = (await w.level(w.shop.A.id)).committed;
    w.stripe.paymentIntentFault = "timeout_after";
    const lost = await accept(order, { proof, idempotencyKey: "lost-answer-key-1" });
    assert.deepEqual([lost.status, lost.json.status], [503, "pending"]);
    assert.deepEqual((await offersOf(order.id)).map(o => o.status), ["pending"]);
    assert.equal((await w.level(w.shop.A.id)).committed, stock + 1, "the unit stays held while the outcome is unknown");
    assert.equal((await linesOf(order.id)).length, 1);
    // Another offer on the order waits for the first.
    assert.equal((await accept(order, { proof, idempotencyKey: "lost-answer-key-2" })).json.ineligible_reason, "in_progress");
    assert.doesNotMatch(await thanksPage(order), /data-one-click/);
    const finished = await accept(order, { proof, idempotencyKey: "lost-answer-key-1" });
    assert.deepEqual([finished.status, finished.json.status], [200, "charged"]);
    assert.equal(chargesOf(order.id).length, 1, "the retry asked under the same key: one payment");
    assert.equal((await w.level(w.shop.A.id)).committed, stock + 1);
    assert.equal((await linesOf(order.id)).length, 2);

    // The request never reached Stripe, and the shopper left: the sweep finds no payment, gives the unit back and expires the accept.
    const left = await paidOrder();
    const snap = await snapshot(left.id);
    w.stripe.paymentIntentFault = "timeout_before";
    assert.equal((await accept(left, { proof: (await offerOf(left)).proof, idempotencyKey: "never-sent-key-1" })).status, 503);
    assert.equal((await w.level(w.shop.A.id)).committed, snap.stock.committed + 1);
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout), { charged: 0, expired: 0, failed: 0, refunded: 0 }, "a fresh accept is not the sweep's yet");
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, new Date(Date.now() + 6 * MINUTE)), { charged: 0, expired: 1, failed: 0, refunded: 0 });
    assert.deepEqual(await snapshot(left.id), snap);
    assert.deepEqual((await offersOf(left.id)).map(o => [o.status, o.errorCode]), [["expired", "abandoned"]]);
    assert.equal(chargesOf(left.id).length, 0);

    // Stripe took the money, the answer was lost and the shopper left: the sweep applies what was paid for.
    const gone = await paidOrder();
    w.stripe.paymentIntentFault = "timeout_after";
    assert.equal((await accept(gone, { proof: (await offerOf(gone)).proof, idempotencyKey: "paid-and-left-1" })).status, 503);
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, new Date(Date.now() + 6 * MINUTE)), { charged: 1, expired: 0, failed: 0, refunded: 0 });
    assert.deepEqual((await offersOf(gone.id)).map(o => o.status), ["charged"]);
    assert.equal((await linesOf(gone.id)).length, 2);
    assert.equal((await reread(gone.id)).capturedMinor, gone.capturedMinor + 2000n);

    // Stripe took the money, and the order was cancelled before anyone came back: the charge is refunded, the order untouched.
    const cancelled = await paidOrder();
    w.stripe.paymentIntentFault = "timeout_after";
    assert.equal((await accept(cancelled, { proof: (await offerOf(cancelled)).proof, idempotencyKey: "paid-then-cancelled" })).status, 503);
    const held = (await w.level(w.shop.A.id)).committed;
    await w.ok("POST", `/orders/${cancelled.id}/cancel`, { reason: "customer", restock: true, by: "test" });
    const refunds = w.stripe.refundCalls?.length ?? 0;
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, new Date(Date.now() + 6 * MINUTE)), { charged: 0, expired: 0, failed: 1, refunded: 0 });
    const [row] = await offersOf(cancelled.id);
    assert.deepEqual([row.status, row.errorCode, row.orderLineId], ["failed", "refunded", null]);
    assert.equal(row.providerPaymentId, chargesOf(cancelled.id)[0].id);
    assert.equal((w.stripe.refundCalls?.length ?? 0), refunds + 1);
    assert.equal((await linesOf(cancelled.id)).length, 1);
    assert.ok((await w.level(w.shop.A.id)).committed < held, "the held unit went back");
    assert.deepEqual(await w.violations(), []);
  });

  test("a refund Stripe could not take is asked again by the next sweep, once, and its charge.refunded webhook is acknowledged", async () => {
    // Stripe took the money, the answer was lost, and the order was cancelled: the sweep refunds the charge, and Stripe is down for it.
    const order = await paidOrder();
    w.stripe.paymentIntentFault = "timeout_after";
    assert.equal((await accept(order, { proof: (await offerOf(order)).proof, idempotencyKey: "refund-retry-key-1" })).status, 503);
    await w.ok("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: true, by: "test" });
    const later = () => new Date(Date.now() + 6 * MINUTE);
    const refunds0 = w.stripe.refundCalls.length;
    w.stripe.refundFault = "timeout_before";
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, later()), { charged: 0, expired: 0, failed: 1, refunded: 0 });
    const [due] = await offersOf(order.id);
    const [intent] = chargesOf(order.id);
    assert.deepEqual([due.status, due.errorCode, due.providerPaymentId], ["failed", "refund_due", intent.id]);
    assert.equal(w.stripe.refundCalls.length, refunds0, "the refund did not reach Stripe");

    // The next sweep asks again under the same key, and the row is done.
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, later()), { charged: 0, expired: 0, failed: 0, refunded: 1 });
    assert.deepEqual(w.stripe.refundCalls.slice(refunds0).map(c => [c.params.payment_intent, c.key]), [[intent.id, `ppu-refund:${due.id}`]]);
    assert.deepEqual((await offersOf(order.id)).map(o => [o.status, o.errorCode]), [["failed", "refunded"]]);
    // And no sweep after it refunds it again.
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, later()), { charged: 0, expired: 0, failed: 0, refunded: 0 });
    assert.equal(w.stripe.refundCalls.length, refunds0 + 1);

    // Stripe's charge.refunded for that payment names this shop and the accept, but no order booked it: acknowledged, nothing recorded, no retry.
    const event = stripeEvent("charge.refunded", {
      ...chargeObject({ id: `ch_ppu_${due.id.slice(0, 8)}`, paymentIntent: intent.id, amountRefunded: 2000, orgId, refunds: [{ id: w.stripe.refundCalls[refunds0].id, amount: 2000 }] }),
      metadata: { org_id: orgId, order_id: order.id, post_purchase_offer_id: due.id, attempt_id: due.id },
    });
    const res = await deliver(w.app, orgId, event);
    assert.equal(res.status, 200, await res.text());
    const [stored] = await w.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.eventId, event.id)));
    assert.ok(stored?.processedAt, "the event is processed, not kept for Stripe to retry");
    assert.deepEqual(await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id))), []);
    assert.equal((await reread(order.id)).refundedMinor, order.refundedMinor);
    assert.deepEqual(await w.violations(), []);
  });

  test("a charge that succeeds after the sweep closed its accept is refunded, not dropped", async (t) => {
    const order = await paidOrder();
    const { proof } = await offerOf(order);
    const before = await snapshot(order.id);
    const refunds0 = w.stripe.refundCalls.length;
    // The live request is still asking Stripe when the sweep, finding no payment yet, expires the accept and gives the unit back.
    const create = w.stripe.createPaymentIntent;
    const swept: unknown[] = [];
    w.stripe.createPaymentIntent = async function (this: typeof w.stripe, ...args: Parameters<typeof create>) {
      w.stripe.createPaymentIntent = create;
      swept.push(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, new Date(Date.now() + 6 * MINUTE)));
      return create.apply(this, args);
    } as typeof create;
    t.after(() => { w.stripe.createPaymentIntent = create; });
    const raced = await accept(order, { proof, idempotencyKey: "late-charge-key-1" });
    assert.deepEqual(swept, [{ charged: 0, expired: 1, failed: 0, refunded: 0 }]);

    // Then Stripe says the charge succeeded: the closed row names it, it is refunded at once, and the order is as it was.
    const [intent] = chargesOf(order.id);
    assert.deepEqual([raced.status, raced.json.status], [409, "expired"]);
    assert.match(raced.json.error, /refunded/);
    const [row] = await offersOf(order.id);
    assert.deepEqual([row.status, row.errorCode, row.providerPaymentId, row.orderLineId], ["expired", "refunded", intent.id, null]);
    assert.deepEqual(w.stripe.refundCalls.slice(refunds0).map(c => [c.params.payment_intent, c.key]), [[intent.id, `ppu-refund:${row.id}`]]);
    assert.deepEqual(await snapshot(order.id), before);
    assert.deepEqual(await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.providerPaymentId, intent.id))), []);
    // The same click again answers the same, and the sweep has nothing left to give back.
    const again = await accept(order, { proof, idempotencyKey: "late-charge-key-1" });
    assert.deepEqual([again.status, again.json.status, again.json.error], [raced.status, raced.json.status, raced.json.error]);
    assert.deepEqual(await sweepPostPurchaseOffers(w.db, orgId, w.checkout, new Date(Date.now() + 6 * MINUTE)), { charged: 0, expired: 0, failed: 0, refunded: 0 });
    assert.equal(w.stripe.refundCalls.length, refunds0 + 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("the block setting defaults to a new checkout and keeps one-click offers on the thank-you page", async () => {
    const { parseCheckoutBlocks } = await import("./blocks.ts");
    const [plain] = parseCheckoutBlocks([block]) as Json[];
    assert.equal(plain.mode, undefined);
    assert.equal((parseCheckoutBlocks([{ ...block, mode: "one_click_order_amend" }]) as Json[])[0].mode, "one_click_order_amend");
    assert.equal((parseCheckoutBlocks([{ ...block, slot: "after_order_summary", mode: "new_checkout" }]) as Json[])[0].mode, "new_checkout");
    for (const bad of [{ ...block, slot: "after_order_summary", mode: "one_click_order_amend" }, { ...block, mode: "always" }]) {
      assert.throws(() => parseCheckoutBlocks([bad]), { status: 400 });
    }
  });
});
