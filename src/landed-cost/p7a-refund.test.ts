import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants } from "../checkout/invariants.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { landedCostOperations as ops, orderLines, refunds } from "../db/schema.ts";
import { createFulfillment, createInput } from "../fulfillment/service.ts";
import { sumMinor } from "../money/money.ts";
import { cancelInput, cancelOrderNow } from "../orders/cancel.ts";
import { editOrder } from "../orders/edit.ts";
import { balanceAtTotal } from "../orders/edit-balance.ts";
import { beginSession } from "../orders/edit-session.ts";
import { buildRefundParams, checkRefund, parseRefundBody, parseStoredRefundParams, refundOrder, suggestRefund } from "../orders/refund.ts";
import { splitRefundRows } from "../orders/refund-calc.ts";
import { updateOrder } from "../orders/update.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { withLandedCostPort } from "./provider.ts";
import { paidDdp } from "./test-support.ts";
import { sweepLandedCost } from "./worker.ts";

describe("DDP refund components and the edit fence", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("p7a_refunds"); });
  after(() => t.drop());

  async function fixture() {
    const { db } = t;
    const { order, fake, port, stripe } = await paidDdp(db, 2);
    const { orgId, id } = order;
    const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, id));
    const sweep = () => withLandedCostPort(port, () => sweepLandedCost(db, orgId));
    const ship = async () => {
      await sweep();
      await withTx(db, tx => createFulfillment(tx, orgId, id, createInput({}), new Date(), randomUUIDv7()));
    };
    const one = { idOrNumber: id, refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "RETURN" as const, locationId: null }] };
    return { db, order, orgId, id, line, fake, stripe, sweep, ship, one };
  }

  test("DDP refuses direct and staged line changes, repricing shipping and destination region changes", async () => {
    const { db, stripe, order, orgId, id, line } = await fixture();
    await assert.rejects(editOrder(db, stripe, orgId, id, { by: "staff", note: null, ops: [{ op: "remove", lineId: line.id }] }, new Date()), /DDP/);
    await assert.rejects(withTx(db, tx => beginSession(tx, orgId, id, "staff", new Date())), /DDP/);
    await assert.rejects(balanceAtTotal(db, order, sumMinor([order.totalMinor, 200n])), /shipping/);
    const move = (changes: Partial<NonNullable<typeof order.shippingAddress>>) => withTx(db, tx => updateOrder(tx, orgId, id, null, {
      shippingAddress: { ...order.shippingAddress!, address1: "2 King St", ...changes },
    }, new Date(), "staff"));
    await assert.rejects(move({ countryCode: "GB" }), /destination country/);
    await assert.rejects(move({ provinceCode: "BC" }), /province/);
    await assert.rejects(move({ province: "Quebec" }), /province/);
    await assert.rejects(move({ zip: "M4B 1B3" }), /postal code/);
    assert.equal((await move({})).shippingAddress?.address1, "2 King St");
  });

  test("a committed pre-shipment cancellation waits for Zonos then refunds all components inside the original cash total", async () => {
    const { db, orgId, id, stripe, order, fake, sweep } = await fixture();
    await sweep();
    await withTx(db, tx => cancelOrderNow(tx, orgId, id, cancelInput({ reason: "customer", restock: true }), "staff", new Date()));
    const full = { idOrNumber: id, amountMinor: Number(order.totalMinor), reason: "cancelled" };
    await assert.rejects(checkRefund(db, orgId, full), { status: 409 });
    await sweep();
    assert.equal([...fake.orders.values()][0].status, "CANCELED");
    await refundOrder(db, stripe, orgId, randomUUIDv7(), full, true);
    const [row] = await db.select().from(refunds).where(eq(refunds.orderId, id));
    assert.deepEqual([row.status, row.amountMinor, row.dutyMinor, row.importTaxMinor, row.customsFeeMinor],
      ["succeeded", order.totalMinor, order.dutyMinor, order.importTaxMinor, order.customsFeeMinor]);
    assert.equal(stripe.refundCalls.length, 1);
  });

  test("partial returns quote and book only the line share, never the brokerage fee", async () => {
    const { db, orgId, id, stripe, order, ship, one } = await fixture();
    await ship();
    const { suggestedRefund } = await suggestRefund(db, orgId, id, one);
    assert.deepEqual([suggestedRefund.amountMinor, suggestedRefund.dutyMinor, suggestedRefund.importTaxMinor, suggestedRefund.customsFeeMinor],
      ["2478", "360", "118", "0"]);
    await assert.rejects(checkRefund(db, orgId, { ...one, dutyMinor: 361 }), { status: 409 });
    await assert.rejects(checkRefund(db, orgId, { idOrNumber: id, amountMinor: 1, customsFeeMinor: 1 }), { status: 409 });
    for (let i = 0; i < 2; i++) await refundOrder(db, stripe, orgId, randomUUIDv7(), one, true);
    const rows = await db.select().from(refunds).where(eq(refunds.orderId, id));
    assert.equal(sumMinor(rows.map(r => r.dutyMinor)), order.dutyMinor);
    assert.equal(sumMinor(rows.map(r => r.importTaxMinor)), order.importTaxMinor);
    assert.equal(sumMinor(rows.map(r => r.customsFeeMinor)), 0n);
    await assert.rejects(checkRefund(db, orgId, { idOrNumber: id, amountMinor: Number(sumMinor([order.shippingMinor, 1n])) }), { status: 409 });
  });

  test("refund_after_drawback pays merchandise first and consumes only the confirmed credit once", async () => {
    const { db, orgId, id, stripe, fake, ship, one, sweep } = await fixture();
    await ship();
    const settings = settingsFromEnv({});
    await withShopSettings(orgId, { ...settings, landedCost: { ...settings.landedCost, refundPolicy: "refund_after_drawback" } }, async () => {
      await refundOrder(db, stripe, orgId, randomUUIDv7(), one, true);
      assert.equal(stripe.refundCalls[0].params.amount, 2000);
      await sweep();
      const [drawback] = [...fake.drawbacks.values()];
      assert.equal(drawback.status, "REQUESTED");
      const credit = { idOrNumber: id, amountMinor: 478, dutyMinor: 360, importTaxMinor: 118, reason: "drawback" };
      await assert.rejects(checkRefund(db, orgId, credit), { status: 409 });
      fake.confirmDrawback(drawback.id);
      await db.update(ops).set({ nextDueAt: null }).where(and(eq(ops.orderId, id), eq(ops.operation, "drawback")));
      await sweep();
      await refundOrder(db, stripe, orgId, randomUUIDv7(), credit, true);
      await assert.rejects(checkRefund(db, orgId, credit), { status: 409 });
      assert.equal(fake.drawbacks.size, 1);
    });
  });

  test("pending and succeeded refunds use independent caps, preserved through governance and split tenders", async () => {
    const { db, orgId, id, stripe, order } = await fixture();
    const amount = Number(sumMinor([order.dutyMinor, order.importTaxMinor, order.customsFeeMinor]));
    const parsed = parseRefundBody({ reason: "waive", amountMinor: amount, dutyMinor: Number(order.dutyMinor),
      importTaxMinor: Number(order.importTaxMinor), customsFeeMinor: Number(order.customsFeeMinor) });
    const input = parseStoredRefundParams(buildRefundParams(id, parsed, amount, order.currency));
    await assert.rejects(checkRefund(db, orgId, { ...input, amountMinor: 1 }), /components exceed/);
    stripe.refundStatus = "pending";
    await refundOrder(db, stripe, orgId, randomUUIDv7(), input, true);
    for (const field of ["dutyMinor", "importTaxMinor", "customsFeeMinor"]) {
      await assert.rejects(checkRefund(db, orgId, { idOrNumber: id, amountMinor: 1, [field]: 1 }), /component/);
    }
    const parts = splitRefundRows([5n, 9n], 2n, 0n, { dutyMinor: 7n, importTaxMinor: 4n, customsFeeMinor: 1n });
    assert.deepEqual(parts.map(p => [p.dutyMinor, p.importTaxMinor, p.customsFeeMinor]), [[3n, 0n, 0n], [4n, 4n, 1n]]);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});
