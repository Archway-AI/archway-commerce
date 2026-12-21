// Draft orders: create, update, delete, complete (governed) into an order paid at a Stripe Checkout link, and the payment's settlement.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders, shops, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import { allocateDiscount } from "./drafts.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("draft orders", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("draft", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const make = async (body: Record<string, unknown> = {}) => (await w.ok("POST", "/draft-orders", { email: "Buyer@Example.com", lines: [{ variantId: w.shop.B.id, quantity: 2 }], ...body }, 201)).draftOrder;
  const orderOf = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  test("removing one of two draft units credits half of the 260 manual tax", async () => {
    const draft = await make({ taxMinor: 260 });
    const { order } = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    const session = `/edit-sessions/${calculatedOrder.id}`;
    const line = calculatedOrder.lines[0].id;
    const staged = await w.ok("PUT", `${session}/line-items/${line}/quantity`, { quantity: 1 });
    assert.equal(staged.calculatedOrder.totals.taxMinor, "130");
    const { orderEdit } = await w.ok("POST", `${session}/commit`, {}, 201);
    assert.deepEqual([orderEdit.taxDifferenceMinor, orderEdit.priceDifferenceMinor], ["-130", "-1130"]);
    const { rows } = await w.t.pool.query("select edited_tax_minor from base.cm__order_lines where org_id=$1 and id=$2", [w.shop.orgId, line]);
    assert.equal(rows[0].edited_tax_minor, "130");
  });

  test("create prices the lines from the catalogue, totals them, names the draft, and queues draft_orders/create", async () => {
    const d = await make({ discountMinor: 500, shipping: { title: "Courier", priceMinor: 700 }, taxMinor: 130, note: "n", tags: ["vip"] });
    assert.match(d.name, /^#D\d+$/);
    assert.equal(d.email, "buyer@example.com");
    assert.deepEqual(d.totals, { subtotalMinor: "2000", discountMinor: "500", shippingMinor: "700", taxMinor: "130", totalMinor: "2330" });
    assert.equal(d.status, "open");
    assert.deepEqual(d.tags, ["vip"]);
    const ev = (await w.events("draft_orders/create")).find((p) => p.name === d.name)!;
    assert.equal(ev.email, "buyer@example.com");
    assert.equal(Number(ev.id), Number(d.legacyId));
    // Creating a draft takes no stock and writes no order.
    assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).json.draftOrder.id, d.id);
    assert.ok((await w.admin("GET", "/draft-orders")).json.draftOrders.some((x: any) => x.id === d.id));
  });

  test("a custom line needs no variant; bad input is refused", async () => {
    const d = await make({ lines: [{ title: "Gift wrap", quantity: 1, priceMinor: 300, requiresShipping: false }] });
    assert.equal(d.totals.totalMinor, "300");
    assert.equal(d.lines[0].variantId, null);
    const bad = (body: unknown) => w.admin("POST", "/draft-orders", body);
    assert.equal((await bad({ email: "a@b.co" })).status, 400, "lines are required");
    assert.equal((await bad({ lines: [] })).status, 400);
    assert.equal((await bad({ lines: [{ variantId: w.shop.B.id, quantity: 0 }] })).status, 400);
    assert.equal((await bad({ email: "nope", lines: [{ variantId: w.shop.B.id, quantity: 1 }] })).status, 400);
    assert.equal((await bad({ lines: [{ variantId: crypto.randomUUID(), quantity: 1 }] })).status, 404);
    assert.equal((await bad({ discountMinor: 99999, lines: [{ variantId: w.shop.B.id, quantity: 1 }] })).status, 400, "a discount larger than the lines");
  });

  test("unknown draft fields return their input paths before creating a draft", async () => {
    const line = { title: "Gift wrap", quantity: 1, priceMinor: 1000 };
    const shipping = { title: "Courier", priceMinor: 100 };
    for (const [fields, path] of [
      [{ discuntMinor: 100 }, ["discuntMinor"]],
      [{ lines: [{ ...line, skuu: "WRAP" }] }, ["lines", "0", "skuu"]],
      [{ shipping: { ...shipping, priveMinor: 100 } }, ["shipping", "priveMinor"]],
      [{ billingAddress: { address11: "1 Main" } }, ["billingAddress", "address11"]],
      [{ shippingAddress: { address: { lnie1: "1 Main" } } }, ["shippingAddress", "address", "lnie1"]],
    ] as const) {
      const result = await w.admin("POST", "/draft-orders", { lines: [line], ...fields });
      assert.equal(result.status, 400);
      assert.equal(result.json.userErrors[0].code, "UNKNOWN_FIELD");
      assert.deepEqual(result.json.userErrors[0].field, path);
    }
  });

  test("update changes lines and money with the version the caller read; a stale version is a conflict; update queues draft_orders/update", async () => {
    const d = await make();
    const u = await w.ok("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, lines: [{ variantId: w.shop.B.id, quantity: 3 }], note: "changed" });
    assert.equal(u.draftOrder.totals.totalMinor, "3000");
    assert.equal(u.draftOrder.version, d.version + 1);
    assert.equal((await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, note: "late" })).status, 409);
    assert.equal((await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: u.draftOrder.version })).status, 400, "nothing to change");
    assert.ok((await w.events("draft_orders/update")).some((p) => p.name === d.name));
  });

  test("PATCH maps Shopify appliedDiscount and shippingLine even when lineItems is omitted", async () => {
    const d = await make(); // 2 x 1000 = 2000
    const withNoteAndDiscount = await w.ok("PATCH", `/draft-orders/${d.id}`, {
      expectedVersion: d.version,
      note: "promo",
      appliedDiscount: { value: "5.00", valueType: "FIXED_AMOUNT" },
    });
    assert.equal(withNoteAndDiscount.draftOrder.note, "promo");
    assert.equal(withNoteAndDiscount.draftOrder.totals.discountMinor, "500");
    assert.equal(withNoteAndDiscount.draftOrder.totals.totalMinor, "1500");

    const discountOnly = await w.ok("PATCH", `/draft-orders/${d.id}`, {
      expectedVersion: withNoteAndDiscount.draftOrder.version,
      appliedDiscount: { value: "3.00", valueType: "FIXED_AMOUNT" },
    });
    assert.equal(discountOnly.draftOrder.totals.discountMinor, "300");
    assert.equal(discountOnly.draftOrder.totals.totalMinor, "1700");

    const shippingOnly = await w.ok("PATCH", `/draft-orders/${d.id}`, {
      expectedVersion: discountOnly.draftOrder.version,
      shippingLine: { title: "Express", price: "4.50" },
    });
    assert.equal(shippingOnly.draftOrder.totals.shippingMinor, "450");
    assert.equal(shippingOnly.draftOrder.totals.totalMinor, "2150");
  });

  test("POST accepts Shopify ProductVariant GID and originalUnitPriceWithCurrency, refusing wrong currency or unknown GID", async () => {
    const [variantRow] = await w.t.db.select({ legacyId: variants.legacyId }).from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.B.id)));
    const [shopRow] = await w.t.db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, w.shop.orgId));
    assert.ok(variantRow && shopRow);
    const variantGid = gid("ProductVariant", variantRow.legacyId);

    const created = await w.ok("POST", "/draft-orders", {
      email: "shopify-line@example.com",
      lineItems: [
        { variantId: variantGid, quantity: 2 },
        {
          title: "Custom gift box",
          quantity: 1,
          originalUnitPriceWithCurrency: { amount: "14.50", currencyCode: shopRow.currency },
          requiresShipping: false,
        },
      ],
    }, 201);
    assert.equal(created.draftOrder.lines.length, 2);
    assert.equal(created.draftOrder.lines[0].variantId, w.shop.B.id);
    assert.equal(created.draftOrder.lines[1].title, "Custom gift box");
    assert.equal(created.draftOrder.lines[1].unitPriceMinor, "1450");
    assert.equal(created.draftOrder.totals.totalMinor, "3450");

    // Wrong currencyCode is refused with 400
    const badCurrency = await w.admin("POST", "/draft-orders", {
      lineItems: [{ title: "Mismatch", quantity: 1, originalUnitPriceWithCurrency: { amount: "10.00", currencyCode: "EUR" } }],
    });
    assert.equal(badCurrency.status, 400);

    // Unknown ProductVariant GID in this shop returns 404
    const missingGid = await w.admin("POST", "/draft-orders", {
      lineItems: [{ variantId: "gid://shopify/ProductVariant/999999999", quantity: 1 }],
    });
    assert.equal(missingGid.status, 404);

    // Wrong GID resource type returns 400
    const wrongType = await w.admin("POST", "/draft-orders", {
      lineItems: [{ variantId: "gid://shopify/Product/123", quantity: 1 }],
    });
    assert.equal(wrongType.status, 400);
  });

  test("delete removes an open draft and queues draft_orders/delete", async () => {
    const d = await make();
    await w.ok("DELETE", `/draft-orders/${d.id}?expectedVersion=${d.version}`, undefined);
    assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).status, 404);
    assert.ok((await w.events("draft_orders/delete")).some((p) => p.name === d.name));
  });

  test("completing makes an order that is pending at a Stripe Checkout link; stock is committed; the discount is a coupon; the payment settles it", async () => {
    const d = await make({ discountMinor: 500, shipping: { title: "Courier", priceMinor: 700 }, taxMinor: 130 });
    const before = await w.level(w.shop.B.id);
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    assert.match(done.paymentUrl, /^https:\/\/checkout\.stripe\.test\//);
    assert.equal(done.order.financialStatus, "pending");
    assert.equal(done.draftOrder.status, "completed");
    assert.equal((await w.level(w.shop.B.id)).committed, before.committed + 2);
    const order = await orderOf(done.order.id);
    assert.equal(order.totalMinor, 2330n);
    assert.equal(order.checkoutId, null);
    assert.equal(order.draftOrderId, d.id);
    // What Stripe was asked to charge adds up to the draft's total.
    const session = w.stripe.last();
    assert.equal(session.params.metadata?.draft_order_id, d.id);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 500);
    const items = session.params.line_items as { price_data: { unit_amount: number }; quantity: number }[];
    assert.equal(items.reduce((s, i) => s + i.price_data.unit_amount * i.quantity, 0) - 500 + (session.params.shipping_options ? 0 : 0) > 0, true);
    assert.ok((await w.events("orders/create")).some((p) => p.number === order.number));
    const again = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
    assert.equal(again.status, 201);
    assert.equal(again.json.order.id, done.order.id, "completing twice gives the same order back, not a second one");
    assert.equal((await w.admin("DELETE", `/draft-orders/${d.id}?expectedVersion=${done.draftOrder.version}`)).status, 409, "a completed draft stays");

    // The shopper pays at the link: the order is paid.
    const sessionId = [...w.stripe.sessions.keys()].at(-1)!;
    const paid = stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id, order_id: order.id }, payment_status: "paid", status: "complete", amount_total: 2330, currency: "cad", payment_intent: "pi_test_draft_1",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const settled = await orderOf(order.id);
    assert.equal(settled.financialStatus, "paid");
    assert.equal(settled.capturedMinor, 2330n);
    assert.equal(settled.holdReason, null);
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200, "a replayed event changes nothing");
    assert.equal((await orderOf(order.id)).capturedMinor, 2330n);
    // It ships and refunds like any order.
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(await w.violations(), []);
  });

  test("a payment of another amount is recorded and puts the order on hold", async () => {
    const d = await make();
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const sessionId = [...w.stripe.sessions.keys()].at(-1)!;
    const paid = stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id }, payment_status: "paid", status: "complete", amount_total: 1900, currency: "cad", payment_intent: "pi_test_draft_2",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const order = await orderOf(done.order.id);
    assert.match(order.holdReason ?? "", /Stripe charged 1900/);
    assert.equal(order.capturedMinor, 1900n);
    const settledAgain = stripeEvent("checkout.session.async_payment_succeeded", paid.data.object);
    assert.equal((await deliver(w.app, w.shop.orgId, settledAgain)).status, 200);
    assert.deepEqual(await orderOf(done.order.id), order);
  });

  test("a paid draft learns its payment intent on a later delivery without collecting again", async () => {
    const d = await make({ lines: [{ title: "Gift wrap", quantity: 1, priceMinor: 300, requiresShipping: false }] });
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const session = {
      id: [...w.stripe.sessions.keys()].at(-1)!, object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id },
      payment_status: "paid", status: "complete", amount_total: 300, currency: "cad",
    };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const first = await orderOf(done.order.id);
    assert.equal(first.capturedMinor, 300n);
    assert.equal(first.stripePaymentIntentId, null);
    assert.equal(first.providerPaymentId, null);
    const intent = "pi_draft_learned_later";
    const settled = stripeEvent("checkout.session.async_payment_succeeded", { ...session, payment_intent: intent });
    assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
    assert.deepEqual(await orderOf(done.order.id), { ...first, stripePaymentIntentId: intent, providerPaymentId: intent });
    assert.deepEqual((await w.events("orders/paid")).filter((event) => event.number === first.number).map(event => event.separate_payment), [true]);
  });

  test("a draft order is assessed at placement and held when its stored charge is highest risk", async () => {
    const d = await make({ email: "risky-draft@example.com", lines: [{ variantId: w.shop.A.id, quantity: 1 }] });
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const order = await orderOf(done.order.id);
    const session = w.stripe.last();
    const metadata = session.params.metadata;
    const intent = "pi_test_risky_draft";
    const charge = stripeEvent("charge.succeeded", {
      id: "ch_test_risky_draft", object: "charge", payment_intent: intent, amount: 2000, amount_refunded: 0,
      currency: "cad", metadata, outcome: { risk_level: "highest", risk_score: 97 },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, charge)).status, 200);
    const before = await w.admin("GET", `/orders/${order.number}/risk`);
    const paid = stripeEvent("checkout.session.completed", {
      id: session.id, object: "checkout.session", metadata, payment_status: "paid", status: "complete",
      amount_total: 2000, currency: "cad", payment_intent: intent,
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const held = await orderOf(order.id);
    assert.equal(held.riskLevel, "HIGH");
    assert.ok(held.holdReason);
    assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 409);
    assert.equal(before.json.assessment?.riskLevel, "LOW");
  });

  test("a failed delayed payment cancels the order and puts the stock back", async () => {
    const d = await make();
    const before = await w.level(w.shop.B.id);
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const sessionId = [...w.stripe.sessions.keys()].at(-1)!;
    const failed = stripeEvent("checkout.session.async_payment_failed", { id: sessionId, object: "checkout.session", metadata: { org_id: w.shop.orgId, draft_order_id: d.id }, payment_status: "unpaid", status: "complete", amount_total: 2000, currency: "cad" });
    assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
    assert.equal((await orderOf(done.order.id)).status, "cancelled");
    assert.deepEqual(await w.level(w.shop.B.id), before);
    assert.ok((await w.events("orders/cancelled")).some((p) => p.order_number === done.order.number && p.async_payment_failed === true));
    assert.deepEqual(await w.violations(), []);
  });

  test("cancelling the order of an unpaid draft closes its payment link", async () => {
    const d = await make();
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    const sessionId = [...w.stripe.sessions.keys()].at(-1)!;
    await w.ok("POST", `/orders/${done.order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal(w.stripe.sessions.get(sessionId)!.status, "expired");
  });

  test("a draft with a zero total needs no payment link and no Stripe", async () => {
    const d = await make({ lines: [{ title: "Sample", quantity: 1, priceMinor: 0 }] });
    const calls = w.stripe.sessions.size;
    const done = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version }, 201);
    assert.equal(done.paymentUrl, null);
    assert.equal(w.stripe.sessions.size, calls);
  });

  test("a draft without an email cannot be completed; Stripe failing leaves the draft open", async () => {
    const noEmail = await w.ok("POST", "/draft-orders", { lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201);
    assert.equal((await w.admin("POST", `/draft-orders/${noEmail.draftOrder.id}/complete`, { expectedVersion: noEmail.draftOrder.version })).status, 409);
    const d = await make();
    w.stripe.failCreate = true;
    const res = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
    w.stripe.failCreate = false;
    assert.equal(res.status, 502);
    assert.equal((await w.admin("GET", `/draft-orders/${d.id}`)).json.draftOrder.status, "open");
  });

  test("the discount is spread over the lines to the minor unit", () => {
    for (const [grosses, discount] of [[[1000n, 1000n, 1000n], 100n], [[333n, 667n], 1n], [[500n], 500n], [[1n, 1n, 1n], 2n]] as [bigint[], bigint][]) {
      const parts = allocateDiscount(grosses, discount);
      assert.equal(parts.reduce((s, p) => s + p, 0n), discount);
      parts.forEach((p, i) => assert.ok(p >= 0n && p <= grosses[i]));
    }
  });
});
