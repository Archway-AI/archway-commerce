import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("payments for multiple taxed order edits", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("editalloc");
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
  });
  after(async () => {
    await settleBackgroundEmails();
    await w?.done();
  });

  const place = () => w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 150 });
  async function add(orderNumber: number, amount: string) {
    const { calculatedOrder } = await w.ok("POST", `/orders/${orderNumber}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("POST", `${path}/custom-items`, { title: `Engraving ${amount}`, price: { amount, currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
    const { orderEdit } = await w.ok("POST", `${path}/commit`, {}, 201);
    return orderEdit;
  }
  const markPaid = (id: string) => w.ok("POST", `/order-edits/${id}/mark-paid`, { by: "ann" });
  const taxReference = (id: string) => `tax-collect-${id}`;
  const paidAmounts = async (orderNumber: number, ids: string[]) => {
    const { edits } = await w.ok("GET", `/orders/${orderNumber}`, undefined);
    return ids.map((id) => edits.find((edit: Json) => edit.id === id).paidMinor);
  };

  test("mark-paid via an older edit credits the unpaid edit and retries only its tax", async () => {
    const order = await place();
    const first = await add(order.number, "10.00");
    await markPaid(first.id);
    const second = await add(order.number, "20.00");
    assert.equal(second.taxDifferenceMinor, "200");
    assert.equal(second.balanceMinor, "2200");
    await w.ok("POST", `/order-edits/${second.id}/payment-link`, {}, 201);
    const link = [...w.stripe.sessions.values()].find((s) => s.params.metadata?.order_edit_id === second.id)!;

    w.stripe.failRecordTax = true;
    try {
      const payment = await markPaid(first.id);
      assert.equal(payment.paidMinor, "2200");
    } finally {
      w.stripe.failRecordTax = false;
    }
    assert.deepEqual(await paidAmounts(order.number, [first.id, second.id]), ["1100", "2200"]);
    assert.equal(link.status, "expired");
    assert.ok(w.stripe.taxSales.has(taxReference(first.id)));
    assert.equal(w.stripe.taxSales.has(taxReference(second.id)), false);
    assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 1, failed: 0 });
    assert.ok(w.stripe.taxSales.has(taxReference(second.id)));
    assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 0 });
    assert.deepEqual(await w.violations(), []);
  });

  test("one payment link covering two increases credits and records each edit once", async () => {
    const order = await place();
    const first = await add(order.number, "10.00");
    const second = await add(order.number, "20.00");
    const { owedMinor } = await w.ok("POST", `/order-edits/${first.id}/payment-link`, {}, 201);
    assert.equal(owedMinor, "3300");
    const link = [...w.stripe.sessions].find(([, s]) => s.params.metadata?.order_edit_id === first.id)!;
    const session = {
      id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 3300, currency: "cad", payment_intent: "pi_test_editalloc_link",
    };
    const event = stripeEvent("checkout.session.completed", session);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", session))).status, 200);
    assert.deepEqual(await paidAmounts(order.number, [first.id, second.id]), ["1100", "2200"]);
    assert.ok(w.stripe.taxSales.has(taxReference(first.id)));
    assert.ok(w.stripe.taxSales.has(taxReference(second.id)));
    const { paymentTransactions } = await w.ok("GET", `/orders/${order.number}`, undefined);
    const sales = paymentTransactions.filter((payment: Json) => payment.stripeObjectId === session.payment_intent);
    assert.deepEqual(sales.map((payment: Json) => payment.amountMinor), ["3300"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an unpaid increase that was removed does not take a later edit's payment", async () => {
    const order = await place();
    const removed = await add(order.number, "10.00");
    const added = await add(order.number, "20.00");
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const previous = calculatedOrder.lines.find((line: Json) => line.title === "Engraving 10.00");
    await w.ok("PUT", `/edit-sessions/${calculatedOrder.id}/line-items/${previous.id}/quantity`, { quantity: 0 });
    await w.ok("POST", `/edit-sessions/${calculatedOrder.id}/commit`, {}, 201);

    await markPaid(added.id);
    assert.deepEqual(await paidAmounts(order.number, [removed.id, added.id]), ["0", "2200"]);
    assert.equal(w.stripe.taxSales.has(taxReference(removed.id)), false);
    assert.ok(w.stripe.taxSales.has(taxReference(added.id)));
    assert.deepEqual(await w.violations(), []);
  });
});
