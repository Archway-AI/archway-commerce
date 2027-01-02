// FENCE1 item 3: a partial refund by item on a sale whose tax Stripe calculated is allowed; mixed rates or tax no line carries set the open flag
// "Tax split not verified at Stripe" (attention_reason). Equal rates set none. Orders are made by the checkout path (lesson 28), with Stripe's per-line tax.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders, shops } from "../db/schema.ts";
import { TAX_SPLIT_FLAG } from "../money/tax-split.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("the tax split flag", () => {
  let w: OrderWorld;
  let placed = 0;
  before(async () => { w = await orderWorld("fencetax", { stockA: 100 }); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** A x1 (20.00) and B x1 (10.00); Stripe taxed each line as given (`perLine` by variant), per-line amounts as Stripe lists them. `itemized` false: Stripe gave only the total. */
  async function taxedOrder(perLine: { A: number; B: number; shipping?: number }, itemized = true) {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    const shippingTax = perLine.shipping ?? 0;
    const total = perLine.A + perLine.B + shippingTax;
    w.stripe.taxAmount = total;
    const c = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], [], `taxbuyer${++placed}@example.com`);
    const session = sessionObject({
      checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId,
      amountTotal: Number(c.checkout.totalMinor) + total, paymentIntent: `pi_fencetax_${placed}`,
      tax: { amount: total },
      ...(perLine.shipping !== undefined ? { shipping: { amount: Number(c.checkout.shippingMinor ?? 0n), tax: shippingTax } } : {}),
    });
    const cartLines = c.checkout.lines as { lineId: string; unitMinor: string | number }[];
    // The checkout lists its lines in its own order: the dearer one is A.
    const amountOf = (l: { unitMinor: string | number }) => (Number(l.unitMinor) === 2000 ? perLine.A : perLine.B);
    const done = stripeEvent("checkout.session.completed", { ...session, ...(itemized ? { line_items: { has_more: false, data: cartLines.map((l) => ({ metadata: { cart_line_id: l.lineId }, amount_tax: amountOf(l) })) } } : {}) });
    assert.equal((await deliver(w.app, w.shop.orgId, done)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 0;
    return order;
  }
  const flagOf = async (order: Json) => (await w.t.pool.query("select attention_reason from base.cm__orders where id = $1", [order.id])).rows[0].attention_reason as string | null;
  const refundOne = async (order: Json, variantId: string) => {
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [order.id, variantId]);
    return w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "NO_RESTOCK" }] });
  };

  test("mixed rates: the partial refund by item is made and the order carries the open flag", async () => {
    const order = await taxedOrder({ A: 260, B: 50 });
    assert.equal(await flagOf(order), null);
    const r = await refundOne(order, w.shop.A.id);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.ok((await flagOf(order))?.split("; ").includes(TAX_SPLIT_FLAG), String(await flagOf(order)));
  });

  test("tax that no line carries (Stripe gave only the total): flagged", async () => {
    const order = await taxedOrder({ A: 260, B: 130 }, false);
    assert.equal((await refundOne(order, w.shop.B.id)).status, 201);
    assert.ok((await flagOf(order))?.includes(TAX_SPLIT_FLAG));
  });

  test("one rate on every line and shipping: no flag, however the refund is split", async () => {
    const order = await taxedOrder({ A: 260, B: 130, shipping: 65 });

    assert.equal((await refundOne(order, w.shop.A.id)).status, 201);
    assert.equal(await flagOf(order), null);
  });

  test("exempt line or untaxed shipping beside taxed lines on Stripe-kept sale: flagged", async () => {
    const exemptLine = await taxedOrder({ A: 260, B: 0, shipping: 65 });
    assert.equal((await refundOne(exemptLine, w.shop.B.id)).status, 201);
    assert.ok((await flagOf(exemptLine))?.split("; ").includes(TAX_SPLIT_FLAG), String(await flagOf(exemptLine)));

    const untaxedShipping = await taxedOrder({ A: 260, B: 130, shipping: 0 });
    assert.equal((await refundOne(untaxedShipping, w.shop.A.id)).status, 201);
    assert.ok((await flagOf(untaxedShipping))?.split("; ").includes(TAX_SPLIT_FLAG), String(await flagOf(untaxedShipping)));
  });

  test("a refund by amount sets no flag; the flag is set once", async () => {
    const order = await taxedOrder({ A: 260, B: 50 });
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 300, reason: "goodwill" })).status, 201);
    assert.equal(await flagOf(order), null);
    assert.equal((await refundOne(order, w.shop.A.id)).status, 201);
    assert.equal((await refundOne(order, w.shop.B.id)).status, 201);
    assert.equal((await flagOf(order))!.split("; ").filter((s) => s === TAX_SPLIT_FLAG).length, 1);
  });
});
