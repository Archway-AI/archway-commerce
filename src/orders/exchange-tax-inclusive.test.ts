import assert from "node:assert/strict";
import { test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { checkInvariants } from "../checkout/invariants.ts";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { orderEdits, orderLines, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld } from "./test-support.ts";

test("an inclusive exchange sale stores both net rows and removing them refunds their gross once", async (t) => {
  const w = await orderWorld("incswap", { stockA: 10 });
  t.after(async () => { await settleBackgroundEmails(); await w.done(); });
  const { orgId, A, B } = w.shop;
  await w.db.update(shops).set({ pricesIncludeTax: true, taxMode: "stripe_tax", flatShippingMinor: 0n }).where(eq(shops.orgId, orgId));
  w.stripe.taxRateBps = 2000;
  const order = await w.place([{ variant: A, quantity: 2 }], { tax: 666, shippingTax: 0 });
  assert.deepEqual([order.source, order.taxesIncluded, order.totalMinor], [null, true, 4000n]);
  const lines = (variantId: string) => w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId),
    eq(orderLines.orderId, order.id), eq(orderLines.variantId, variantId))).orderBy(asc(orderLines.unitPriceMinor));
  const start = async () => {
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    return `/edit-sessions/${calculatedOrder.id}`;
  };
  const swap = await start();
  const [original] = await lines(A.id);
  await w.ok("PUT", `${swap}/line-items/${original.id}/quantity`, { quantity: 1 });
  await w.ok("POST", `${swap}/variants`, { variantId: B.id, quantity: 2 }, 201);
  const { orderEdit } = await w.ok("POST", `${swap}/commit`, {}, 201);
  await sweepEditTax(w.db, w.stripe, orgId);
  const [sale] = await w.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, orderEdit.id)));
  assert.deepEqual([sale.exchangeSaleMinor, sale.exchangeFundedMinor, sale.priceDifferenceMinor], [2000n, 2000n, 0n]);
  const added = await lines(B.id);
  assert.deepEqual(added.map(l => [l.quantity, l.unitPriceMinor, l.taxMinor, l.addedByEditId]),
    [[1, 833n, 167n, sale.id], [1, 834n, 166n, sale.id]]);
  assert.deepEqual(await checkInvariants(w.t.pool), []);

  const removal = await start();
  for (const line of added) await w.ok("PUT", `${removal}/line-items/${line.id}/quantity`, { quantity: 0 });
  const { refundOffer } = await w.ok("POST", `${removal}/commit`, {}, 201);
  assert.equal(refundOffer.amountMinor, "2000");
  const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: Number(refundOffer.amountMinor), reason: "Order edit" }, 201);
  assert.deepEqual(w.stripe.refundCalls.map(c => c.params.amount), [2000]);
  const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId, amountRefunded: 2000,
    refunds: [{ id: refund.id, amount: 2000, reason: "requested_by_customer", created: 1_800_000_500,
      metadata: w.stripe.refundCalls[0].params.metadata as Record<string, string> }] }));
  for (let i = 0; i < 2; i++) assert.equal((await deliver(w.app, orgId, event)).status, 200);
  const { rows } = await w.t.pool.query("select refunded_minor from base.cm__orders where org_id=$1 and id=$2", [orgId, order.id]);
  assert.equal(rows[0].refunded_minor, "2000");
  assert.deepEqual(await checkInvariants(w.t.pool), []);
});
