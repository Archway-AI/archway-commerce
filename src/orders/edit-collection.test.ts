import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { sweepStripeTax } from "../checkout/tax-sale.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

describe("tax on the amount an edit actually collected", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("collection");
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
  });
  after(async () => { await settleBackgroundEmails(); await w?.done(); });

  const begin = async (number: number) => {
    const { calculatedOrder } = await w.ok("POST", `/orders/${number}/edit-sessions`, {}, 201);
    return `/edit-sessions/${calculatedOrder.id}`;
  };
  async function increase(number: number, quantity: number, price = "20.00") {
    const path = await begin(number);
    const item = await w.ok("POST", path + "/custom-items", {
      title: "Engraving", price: { amount: price, currencyCode: "CAD" }, quantity, requiresShipping: false,
    }, 201);
    const { orderEdit } = await w.ok("POST", path + "/commit", {}, 201);
    return { edit: orderEdit, line: item.addedLineId };
  }
  const sweep = () => sweepEditTax(w.db, w.stripe, w.shop.orgId);
  const checkout = () => w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 150 });

  test("removing half of an unpaid 4400 increase leaves a tax sale for 2200 including 200 tax", async () => {
    const order = await checkout();
    const { edit, line } = await increase(order.number, 2);
    assert.equal(edit.priceDifferenceMinor, "4400");
    const path = await begin(order.number);
    await w.ok("PUT", `${path}/line-items/${line}/quantity`, { quantity: 1 });
    await w.ok("POST", path + "/commit", {}, 201);
    const receipt = await w.ok("POST", `/order-edits/${edit.id}/mark-paid`, { by: "ann" });
    assert.equal(receipt.paidMinor, "2200");
    await sweep();
    const calculation = w.stripe.taxSales.get(`tax-collect-${edit.id}`);
    assert.ok(calculation, "the collected tax has a Stripe sale");
    const request = JSON.parse(w.stripe.taxCalcKeys.get(calculation.replace(/^taxcalc_/, ""))!);
    assert.equal(request.line_items.reduce((n: number, l: { amount: number }) => n + l.amount, 0), 2000);
    assert.deepEqual(await sweep(), { recorded: 0, failed: 0 });
  });

  test("a superseded link and the remaining manual payment each record their share of the same edit", async () => {
    const order = await checkout();
    const first = await increase(order.number, 1, "10.00");
    await w.ok("POST", `/order-edits/${first.edit.id}/payment-link`, {}, 201);
    const [sessionId, { params }] = [...w.stripe.sessions].find(([, session]) => session.params.metadata?.order_edit_id === first.edit.id)!;
    const path = await begin(order.number);
    await w.ok("PUT", `${path}/line-items/${first.line}/quantity`, { quantity: 0 });
    await w.ok("POST", path + "/commit", {}, 201);
    const second = await increase(order.number, 1);
    const event = stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session",
      metadata: params.metadata, payment_status: "paid", status: "complete", amount_total: 1100, currency: "cad", payment_intent: "pi_test_old_link" });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const sales = () => [...w.stripe.taxSales].filter(([key]) => key.startsWith(`tax-collect-${second.edit.id}`));
    assert.equal(sales().length, 1);
    const receipt = await w.ok("POST", `/order-edits/${second.edit.id}/mark-paid`, { by: "ann" });
    assert.equal(receipt.paidMinor, "1100");
    assert.equal(sales().length, 2);
    for (const [, calculation] of sales()) {
      const request = JSON.parse(w.stripe.taxCalcKeys.get(calculation.replace(/^taxcalc_/, ""))!);
      assert.deepEqual(request.line_items.map((l: { amount: number }) => l.amount), [1000]);
    }
    assert.deepEqual(await sweep(), { recorded: 0, failed: 0 });
  });

  test("a manual draft payment of 3300 books both the draft's 100 tax and the edit's 200", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "buyer@example.test", lines: [{ variantId: w.shop.B.id, quantity: 1 }],
      shippingAddress: { countryCode: "CA", provinceCode: "ON", zip: "M5V 2T6", city: "Toronto", address1: "1 King St" },
    }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    const { edit } = await increase(order.number, 1);
    assert.equal(edit.taxDifferenceMinor, "200");
    const receipt = await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    assert.equal(receipt.transaction.amountMinor, "3300");
    await sweepStripeTax(w.db, w.stripe, w.shop.orgId);
    await sweep();
    assert.ok(w.stripe.taxSales.has(order.id), "the original 100 tax");
    assert.ok(w.stripe.taxSales.has(`tax-collect-${edit.id}`), "the additional 200 tax");
    assert.deepEqual(await sweep(), { recorded: 0, failed: 0 });
  });

  test("a manual payment on a reduced draft books the 100 tax remaining on the original item", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "smaller@example.test", lines: [{ variantId: w.shop.B.id, quantity: 2 }],
      shippingAddress: { countryCode: "CA", provinceCode: "ON", zip: "M5V 2T6", city: "Toronto", address1: "1 King St" },
    }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("PUT", `${path}/line-items/${calculatedOrder.lines[0].id}/quantity`, { quantity: 1 });
    await w.ok("POST", path + "/commit", {}, 201);
    w.stripe.taxRateBps = 2000;
    try {
      const stale = await w.admin("POST", `/orders/${order.number}/mark-as-paid`, {});
      assert.equal(stale.status, 409);
      assert.equal(stale.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
      assert.equal((await w.ok("GET", `/orders/${order.number}`, undefined)).paymentTransactions.length, 0);
    } finally {
      w.stripe.taxRateBps = 1000;
    }
    const receipt = await w.ok("POST", `/orders/${order.number}/mark-as-paid`, {});
    assert.equal(receipt.transaction.amountMinor, "1100");
    await sweepStripeTax(w.db, w.stripe, w.shop.orgId);
    const sale = w.stripe.taxSales.get(order.id)!;
    const calc = JSON.parse(w.stripe.taxCalcKeys.get(sale.replace(/^taxcalc_/, ""))!);
    assert.deepEqual(calc.line_items.map((l: { amount: number }) => l.amount), [1000]);
  });

  test("a paid legacy edit older than 90 days without a collection quote reaches the merchant", async () => {
    const order = await checkout();
    const legacyId = crypto.randomUUID();
    await w.t.pool.query(`insert into base.cm__order_edits
      (org_id,id,order_id,actor,changes,price_difference_minor,tax_difference_minor,paid_minor,created_at)
      values ($1,$2,$3,'staff','[]',2200,200,2200,now()-interval '91 days')`, [w.shop.orgId, legacyId, order.id]);
    await sweep();
    const { rows: [row] } = await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.match(row.attention_reason ?? "", new RegExp(legacyId), "the order names the sale that needs tax reconciliation");
    await sweep();
    const { rows: [again] } = await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.equal(again.attention_reason, row.attention_reason);
  });
});
