// The order webhook's current_total_tax is the order's tax less the tax its refunds gave back (Shopify's
// currentTotalTaxSet: "the sum of the prices of all tax lines applied to line items on the order, after returns and refunds"). It is read the way
// the current total reads a refund's tax (orders/edit.ts displayCurrentTotal): a refund's row tax or its lines' tax, the larger. Native orders
// refunded in part, in full and by shipping only; imported orders (read-only, the refund-line shape written by hand) in both tax modes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { placeOrder } from "../checkout/invariants-cross-row-test-support.ts";
import type { Db } from "../db/client.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("A2: the order webhook's current_total_tax takes off the tax refunds gave back", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("a2tax", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const minorOf = (amount: string) => {
    const [whole, cents = ""] = amount.split(".");
    return Number(BigInt(whole) * 100n + BigInt((cents + "00").slice(0, 2)));
  };
  /** current_total_tax and its set in the orders/updated webhook, the placed tax and the current total, in minor units. */
  const hook = async (orderId: string) => {
    const { rows: [o] } = await w.t.pool.query("select legacy_id::text as id from base.cm__orders where id = $1", [orderId]);
    const body = await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.id }) as Json;
    return { currentTax: minorOf(body.current_total_tax), currentTaxSet: minorOf(body.current_total_tax_set.shop_money.amount), totalTax: minorOf(body.total_tax),
      currentTotal: minorOf(body.current_total_price) };
  };
  /** The tax the order's refunds gave back, from the rows (the Admin order read's refunds). */
  const refundedTax = async (orderId: string) =>
    Number((await w.t.pool.query("select coalesce(sum(tax_minor), 0)::int as tax from base.cm__refunds where order_id = $1 and status <> 'failed'", [orderId])).rows[0].tax);
  const refund = (number: number, body: Json) => w.ok("POST", `/orders/${number}/refunds`, { reason: "a2", ...body }, 201);
  /** One A (20.00), one B (10.00), shipping 5.00; tax 4.55: A 2.60, B 1.30, shipping 0.65. */
  const taxed = () => placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }],
    { tax: 455, shippingTax: 65, lineTax: { [w.shop.A.id]: 260, [w.shop.B.id]: 130 } });
  const lines = (o: Awaited<ReturnType<typeof taxed>>) => ({ a: o.lines.find((l) => l.variantId === w.shop.A.id)!.id, b: o.lines.find((l) => l.variantId === w.shop.B.id)!.id });

  test("a partial refund with tax: one B and its 1.30 refunded leaves 3.25", async () => {
    const o = await taxed();
    assert.deepEqual(await hook(o.id), { currentTax: 455, currentTaxSet: 455, totalTax: 455, currentTotal: 3955 });
    await refund(o.number, { refundLineItems: [{ lineItemId: lines(o).b, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(await refundedTax(o.id), 130);
    assert.deepEqual(await hook(o.id), { currentTax: 325, currentTaxSet: 325, totalTax: 455, currentTotal: 2825 });
  });

  test("a full refund: every line and the shipping refunded leaves no tax", async () => {
    const o = await taxed();
    const { a, b } = lines(o);
    await refund(o.number, { refundLineItems: [a, b].map((lineItemId) => ({ lineItemId, quantity: 1, restockType: "NO_RESTOCK" })), shipping: { fullRefund: true } });
    assert.equal(await refundedTax(o.id), 455);
    assert.deepEqual(await hook(o.id), { currentTax: 0, currentTaxSet: 0, totalTax: 455, currentTotal: 0 });
  });

  test("a shipping-only refund takes off the shipping's 0.65", async () => {
    const o = await taxed();
    await refund(o.number, { shipping: { fullRefund: true } });
    assert.equal(await refundedTax(o.id), 65);
    assert.deepEqual(await hook(o.id), { currentTax: 390, currentTaxSet: 390, totalTax: 455, currentTotal: 3390 });
  });

  test("a goodwill refund (money alone) takes no tax off", async () => {
    const o = await taxed();
    await refund(o.number, { amountMinor: 300 });
    assert.deepEqual(await hook(o.id), { currentTax: 455, currentTaxSet: 455, totalTax: 455, currentTotal: 3955 });
  });

  for (const taxesIncluded of [false, true]) {
    test(`an imported order (${taxesIncluded ? "tax included" : "tax on top"}), one item and its tax refunded: the item's tax comes off; the order stays read-only`, async () => {
      const made = await w.ok("POST", "/orders/import", {
        sourceIdentifier: `a2-${taxesIncluded}`, currency: "CAD", processedAt: "2026-01-01T00:00:00Z", financialStatus: "PARTIALLY_REFUNDED",
        taxesIncluded, totalMinor: taxesIncluded ? 5779 : 6529, taxMinor: 750,
        lineItems: [{ title: "Mug", quantity: 1, priceMinor: 1926, taxMinor: 250 }, { title: "Pot", quantity: 1, priceMinor: 3853, taxMinor: 500 }],
        refunds: [{ sourceId: `a2-${taxesIncluded}-r0`, amountMinor: taxesIncluded ? 1926 : 2176, createdAt: "2026-01-02T00:00:00Z" }],
      }, 201) as { id: string };
      const { rows: [refundRow] } = await w.t.pool.query("select id from base.cm__refunds where order_id = $1", [made.id]);
      const { rows: [mug] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 order by shopify_line_position limit 1", [made.id]);
      await w.t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, subtotal_minor, tax_minor) values ($1, $2, $3, $4, 1, 1926, 1926, 250)",
        [w.shop.orgId, refundRow.id, made.id, mug.id]);
      const before = (await w.t.pool.query("select version, refunded_minor::text from base.cm__orders where id = $1", [made.id])).rows[0];
      const shown = await hook(made.id);
      assert.deepEqual([shown.currentTax, shown.currentTaxSet, shown.totalTax], [500, 500, 750]);
      assert.deepEqual((await w.t.pool.query("select version, refunded_minor::text from base.cm__orders where id = $1", [made.id])).rows[0], before);
    });
  }
});
