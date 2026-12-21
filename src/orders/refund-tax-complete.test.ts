// TAXREV2 P1 #3 and TR4-R1 C: a refund by line before the recovery sweep shares the order's tax by value; after it, each line gives back its own.
// When the sweep runs between two refunds, the method changes, and the difference must not be lost: after every unit of every line and all of the
// shipping are refunded, the refunds add up to what was captured, tax included, whenever the sweep ran. CAD (exponent 2) and JPY (exponent 0), a
// 10% discount code, shipping with its own tax.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

for (const currency of ["CAD", "JPY"] as const) {
  describe(`refunds by line add up to the capture whenever the tax sweep runs (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`taxdone${currency.toLowerCase()}`, { stockA: 50 });
      await w.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 500n }).where(eq(shops.orgId, w.shop.orgId));
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    const place = async (lines: { variant: typeof w.shop.A; quantity: number }[], tax: number, shippingTax: number) => {
      const order = await w.place(lines, { tax, shippingTax, codes: ["SAVE10"] });
      if (currency !== "CAD") {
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
      const { rows } = await w.t.pool.query("select id, variant_id from base.cm__order_lines where order_id = $1", [order.id]);
      return { order, line: (variantId: string) => rows.find((r) => r.variant_id === variantId).id as string };
    };
    const refund = async (number: number, body: object) => {
      const r = await w.admin("POST", `/orders/${number}/refunds`, body);
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return w.stripe.refundCalls.at(-1)!.params.amount as number;
    };
    const unit = (lineItemId: string, quantity = 1) => ({ refundLineItems: [{ lineItemId, quantity, restockType: "NO_RESTOCK" }] });
    const money = async (orderId: string) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded, shipping_minor::int as shipping, shipping_tax_minor::int as shipping_tax from base.cm__orders where id = $1", [orderId])).rows[0];

    for (const timing of ["before", "between", "after"] as const) {
      test(`A (taxable) and B (zero-rated), the sweep ${timing} the two line refunds, then the shipping`, async () => {
        const { order, line } = await place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], 304, 65);
        w.stripe.historicalTaxLines = async () => [
          { reference: w.shop.A.id, quantity: 1, amount: 1800, tax: 239, behavior: "exclusive" },
          { reference: w.shop.B.id, quantity: 1, amount: 900, tax: 0, behavior: "exclusive" },
        ];
        const sweep = async () => assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 2);
        if (timing === "before") await sweep();
        await refund(order.number, unit(line(w.shop.A.id)));
        if (timing === "between") await sweep();
        await refund(order.number, unit(line(w.shop.B.id)));
        if (timing === "after") await sweep();
        const lines = await money(order.id);
        assert.equal(lines.refunded, lines.captured - lines.shipping - lines.shipping_tax, "every unit refunded: the merchandise and its tax are all back");
        await refund(order.number, { shipping: { fullRefund: true } });
        const all = await money(order.id);
        assert.equal(all.refunded, all.captured);
      });
    }

    // TR4-R1 C: two A (tax 520 between them) and one B (tax 0); one A refunded while the tax is pending, the sweep, the other A, then B.
    test("two A and one B, one A refunded before the sweep: the last refund gives back the tax the first did not", async () => {
      const { order, line } = await place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], 520, 0);
      w.stripe.historicalTaxLines = async () => [
        { reference: w.shop.A.id, quantity: 2, amount: 3600, tax: 520, behavior: "exclusive" },
        { reference: w.shop.B.id, quantity: 1, amount: 900, tax: 0, behavior: "exclusive" },
      ];
      await refund(order.number, unit(line(w.shop.A.id)));
      assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 2);
      await refund(order.number, unit(line(w.shop.A.id)));
      await refund(order.number, unit(line(w.shop.B.id)));
      const lines = await money(order.id);
      assert.equal(lines.refunded, lines.captured - lines.shipping - lines.shipping_tax);
    });
  });
}
