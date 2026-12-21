// A refund by line of an order whose line tax was recovered after it was placed (db/0727, src/tax/historical-line-tax.ts). The order was placed
// with the session's tax only (cm__order_lines.tax_minor is 0 on every line); the recovery sweep read the paid breakdown and stored each line's
// tax (edited_tax_minor, state known). The refund of a line gives back that line's own tax, not a share of the order's.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

for (const currency of ["CAD", "JPY"] as const) {
  describe(`a refund by line of an order with recovered line tax (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`rectax${currency.toLowerCase()}`);
      await w.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n }).where(eq(shops.orgId, w.shop.orgId));
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    /** One taxable A (2000, tax 260) and one zero-rated B (1000, tax 0): the session's tax is 260, and no line has its own. The test shop sells in
     *  CAD only, so a JPY order is placed in CAD and then put in JPY, its amounts (minor units) unchanged. */
    const placeOrder = async () => {
      const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 260, shippingTax: 0 });
      if (currency !== "CAD") {
        // The order and its payment rows change currency together (a foreign key ties them); the fixture turns the key's trigger off for the two writes.
        const c = await w.t.pool.connect();
        try {
          await c.query("set session_replication_role = replica");
          await c.query("update base.cm__orders set currency = $2 where id = $1", [order.id, currency]);
          await c.query("update base.cm__payment_transactions set currency = $2 where order_id = $1", [order.id, currency]);
        } finally {
          await c.query("reset session_replication_role");
          c.release();
        }
      }
      const { rows } = await w.t.pool.query("select id, variant_id, tax_minor, tax_recovery_state from base.cm__order_lines where order_id = $1", [order.id]);
      const lineOf = (variantId: string) => rows.find((r) => r.variant_id === variantId);
      return { order, a: lineOf(w.shop.A.id), b: lineOf(w.shop.B.id) };
    };
    const recover = async () => {
      w.stripe.historicalTaxLines = async () => [
        { reference: w.shop.A.id, quantity: 1, amount: 2000, tax: 260, behavior: "exclusive" },
        { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 0, behavior: "exclusive" },
      ];
      await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
    };
    const body = (lineItemId: string) => ({ refundLineItems: [{ lineItemId, quantity: 1, restockType: "NO_RESTOCK" }] });
    const suggest = (number: number, lineItemId: string) => w.admin("POST", `/orders/${number}/refunds/suggest`, body(lineItemId));
    const refund = (number: number, lineItemId: string) => w.admin("POST", `/orders/${number}/refunds`, body(lineItemId));

    test("the taxable line's refund suggests and pays its price and its recovered tax", async () => {
      const { order, a } = await placeOrder();
      await recover();
      const { rows: [line] } = await w.t.pool.query("select edited_tax_minor, tax_recovery_state from base.cm__order_lines where id = $1", [a.id]);
      assert.deepEqual([line.edited_tax_minor, line.tax_recovery_state], ["260", "known"]);
      const suggested = await suggest(order.number, a.id);
      assert.equal(suggested.status, 200, JSON.stringify(suggested.json));
      assert.equal(suggested.json.suggestedRefund.amountMinor, "2260");
      const paid = await refund(order.number, a.id);
      assert.equal(paid.status, 201, JSON.stringify(paid.json));
      assert.equal(w.stripe.refundCalls.at(-1)?.params.amount, 2260);
    });

    test("the zero-rated line's refund gives back no tax", async () => {
      const { order, b } = await placeOrder();
      await recover();
      const suggested = await suggest(order.number, b.id);
      assert.equal(suggested.json.suggestedRefund.amountMinor, "1000");
      const paid = await refund(order.number, b.id);
      assert.equal(paid.status, 201, JSON.stringify(paid.json));
      assert.equal(w.stripe.refundCalls.at(-1)?.params.amount, 1000);
    });

    test("a line whose tax is not recovered yet still takes its share of the order's tax, as before", async () => {
      const { order, a } = await placeOrder();
      assert.equal(a.tax_recovery_state, "pending");
      assert.equal((await suggest(order.number, a.id)).json.suggestedRefund.amountMinor, "2173");
      const paid = await refund(order.number, a.id);
      assert.equal(paid.status, 201, JSON.stringify(paid.json));
      assert.equal(w.stripe.refundCalls.at(-1)?.params.amount, 2173);
    });
  });
}
