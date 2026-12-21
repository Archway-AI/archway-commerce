// TAXREV5 P1 2: an order the checkout writer before m1/v1 (70f1aecd) placed: it saved the Stripe Tax calculation's id and the ORDER's tax, and 0 on
// every line (Codex: two CAD 10.00 at 13%, CAD 2.60 order tax, one gift card paid CAD 22.60). The calculation's lines are not stored, only its id,
// so nothing proves each line's tax: the line is pending (src/orders/state.ts unsetLineTaxOwed, db/0727 the same SQL), and an edit or a return is
// refused as for every pending line until the sweep reads the breakdown or a person clears the line's review; a refund by line shares the order's
// tax out by value, as for every pending line. Once cleared, the line is valued with its tax: removing one unit releases CAD 11.30, not 10.00.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { runMigrationFile } from "../db/migration-sql.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { lineStates } from "./state.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

for (const currency of ["CAD", "JPY"] as const) {
  describe(`an order the pre-m1/v1 checkout taxed with no line tax (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`histgift${currency.toLowerCase()}`, { stockA: 500 });
      await w.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n }).where(eq(shops.orgId, w.shop.orgId));
      w.stripe.historicalTaxLines = async () => [];
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    /** Writes past the column guards, as the rows the previous writers left are rebuilt here. */
    const raw = async (statements: [string, unknown[]][]) => {
      const c = await w.t.pool.connect();
      try {
        await c.query("set session_replication_role = replica");
        for (const [text, values] of statements) await c.query(text, values);
      } finally {
        await c.query("reset session_replication_role");
        c.release();
      }
    };
    /** Two B (CAD 10.00 each) taxed `tax`. `shape` historic: the old writer's rows (the calculation's id kept, 0 on the line, no state); head: as
     *  this revision's checkout leaves it. A JPY order is placed in CAD and put in JPY, its minor units unchanged. */
    const placeOrder = async (shape: "historic" | "head", tax = 260, withA = false) => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }, ...withA ? [{ variant: w.shop.A, quantity: 1 }] : []], tax ? { tax, shippingTax: 0 } : {});
      if (currency !== "CAD") {
        await raw([["update base.cm__orders set currency = $2 where id = $1", [order.id, currency]],
          ["update base.cm__payment_transactions set currency = $2 where order_id = $1", [order.id, currency]]]);
      }
      if (shape === "historic") {
        await raw([["update base.cm__order_lines set tax_minor = 0, edited_tax_minor = null, tax_reference = null, tax_recovery_state = null where order_id = $1", [order.id]],
          [`update base.cm__checkouts c set tax_calculation_id = 'taxcalc_historic_' || c.id from base.cm__orders o
            where o.org_id = c.org_id and o.checkout_id = c.id and o.id = $1`, [order.id]]]);
      }
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [order.id, w.shop.B.id]);
      return { order, lineId: line.id as string };
    };
    const stateOf = async (orderId: string) => (await lineStates(w.db, w.shop.orgId, orderId))[0].line.taxRecoveryState;
    const stored = async (lineId: string) => (await w.t.pool.query("select tax_recovery_state from base.cm__order_lines where id = $1", [lineId])).rows[0].tax_recovery_state;
    const cutOne = async (orderId: string, lineId: string) => {
      const begun = await w.admin("POST", `/orders/${orderId}/edit-sessions`, {});
      if (begun.status !== 201) return { status: begun.status, credit: null };
      const s = begun.json.calculatedOrder;
      const set = await w.admin("PUT", `/edit-sessions/${s.id}/line-items/${lineId}/quantity`, { quantity: 1 });
      if (set.status !== 200) {
        await w.admin("POST", `/edit-sessions/${s.id}/discard`, {});
        return { status: set.status, credit: null };
      }
      const done = await w.admin("POST", `/edit-sessions/${s.id}/commit`, {});
      if (done.status !== 201) await w.admin("POST", `/edit-sessions/${s.id}/discard`, {});
      return { status: done.status, credit: done.status === 201 ? Number(done.json.orderEdit.priceDifferenceMinor) : null };
    };
    const refusals = async (order: { id: string; number: number }, lineId: string) => ({
      edit: (await cutOne(order.id, lineId)).status,
      ret: (await w.admin("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] })).status,
      // A refund by line is not refused while a line's tax is unknown: it shares the order's tax out by value (orders/refund.ts lineTaxKnown), as
      // for every pending line, so one unit's refund is 10.00 + its 1.30 share, never 10.00 alone.
      refundOffer: (await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }] })).json.suggestedRefund?.amountMinor,
    });

    test("Codex's shape is pending before any sweep: the edit, the return and the refund by line are refused as for a pending line", async () => {
      const { order, lineId } = await placeOrder("historic");
      assert.equal(await stateOf(order.id), "pending");
      assert.deepEqual(await refusals(order, lineId), { edit: 409, ret: 409, refundOffer: "1130" });
    });

    test("the sweep marks it pending, finds no breakdown and puts it in review; a second sweep changes nothing; the owner's clearance values it", async () => {
      const { order, lineId } = await placeOrder("historic");
      const first = await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
      assert.equal(first.recovered, 0);
      assert.ok(first.review >= 1);
      assert.equal(await stored(lineId), "review");
      assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 0, review: 0, failed: 0 });
      assert.deepEqual(await refusals(order, lineId), { edit: 409, ret: 409, refundOffer: "1130" });
      const cleared = await w.admin("POST", `/orders/${order.id}/lines/${lineId}/clear-tax-review`, { taxMinor: 260, reason: "Stripe calculation shows 130 per unit" });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
      assert.equal(await stored(lineId), "known");
      assert.deepEqual(await cutOne(order.id, lineId), { status: 201, credit: -1130 });
    });

    test("a refund by line after the sweep read the checkout's breakdown pays 11.30 for one unit, not 10.00", async () => {
      const { order, lineId } = await placeOrder("historic");
      w.stripe.historicalTaxLines = async () => [{ reference: w.shop.B.id, quantity: 2, amount: 2000, tax: 260, behavior: "exclusive" }];
      try {
        await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
      } finally {
        w.stripe.historicalTaxLines = async () => [];
      }
      assert.equal(await stored(lineId), "known");
      const suggested = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }] });
      assert.equal(suggested.status, 200, JSON.stringify(suggested.json));
      assert.equal(suggested.json.suggestedRefund.amountMinor, "1130");
    });

    test("controls are untouched: the complete line tax this revision writes, an untaxed order; removing one unit releases what it holds", async () => {
      const head = await placeOrder("head");
      assert.notEqual(await stateOf(head.order.id), "pending");
      const untaxed = await placeOrder("historic", 0);
      assert.equal(await stateOf(untaxed.order.id), null);
      await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
      assert.notEqual(await stored(head.lineId), "pending");
      assert.notEqual(await stored(head.lineId), "review");
      assert.equal(await stored(untaxed.lineId), null);
      assert.deepEqual(await cutOne(head.order.id, head.lineId), { status: 201, credit: -1130 });
      assert.deepEqual(await cutOne(untaxed.order.id, untaxed.lineId), { status: 201, credit: -1000 });
    });

    /** The order's only tax is on shipping (CAD 5.00 shipping taxed 0.65; the merchandise's tax is 0). The old
     *  writer kept the order's tax and its shipping tax, 0 on each line and no state. `merchandiseTax` adds tax on the lines too, with
     *  shipping taxed beside it: their share is not on the lines, so they stay pending. */
    const placeShippingTaxed = async (merchandiseTax: number, withA = false) => {
      await w.db.update(shops).set({ flatShippingMinor: 500n }).where(eq(shops.orgId, w.shop.orgId));
      try {
        const placed = await placeOrder("historic", merchandiseTax + 65, withA);
        await raw([["update base.cm__orders set shipping_tax_minor = 65 where id = $1", [placed.order.id]]]);
        return placed;
      } finally {
        await w.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, w.shop.orgId));
      }
    };

    test("an order whose only tax is shipping's is not pending: the lines' zero is known, the edit and the return go on, the sweep reads nothing", async () => {
      const { order, lineId } = await placeShippingTaxed(0);
      assert.equal((await w.t.pool.query("select tax_minor, shipping_tax_minor from base.cm__orders where id = $1", [order.id])).rows[0].shipping_tax_minor, "65");
      assert.equal(await stateOf(order.id), null);
      let reads = 0;
      w.stripe.historicalTaxLines = async () => { reads++; return []; };
      try {
        assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 0, review: 0, failed: 0 });
        assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 0, review: 0, failed: 0 });
      } finally {
        w.stripe.historicalTaxLines = async () => [];
      }
      assert.equal(reads, 0);
      assert.equal(await stored(lineId), null);
      const ret = await w.admin("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] });
      assert.equal(ret.status, 201, JSON.stringify(ret.json));
      // The edit on a second such order (an edited order takes no return: FENCE1).
      const other = await placeShippingTaxed(0);
      assert.deepEqual(await cutOne(other.order.id, other.lineId), { status: 201, credit: -1000 });
    });

    test("an order taxed on its merchandise as well as its shipping, no line carrying tax, is still pending and refused", async () => {
      const { order, lineId } = await placeShippingTaxed(260);
      assert.equal(await stateOf(order.id), "pending");
      assert.deepEqual(await refusals(order, lineId), { edit: 409, ret: 409, refundOffer: "1130" });
    });

    test("db/0727 marks the same lines as the engine's test: the historic shape pending, the controls untouched", async () => {
      // Two lines: the paid session's tax cannot be put on one line (a lone line is read from the stored session event: 0727's third step).
      const historic = await placeOrder("historic", 390, true);
      const head = await placeOrder("head");
      const untaxed = await placeOrder("historic", 0);
      const shippingOnly = await placeShippingTaxed(0, true);
      const mixed = await placeShippingTaxed(390, true);
      const before = await stored(head.lineId);
      const client = new pg.Client({ connectionString: w.t.url });
      await client.connect();
      try {
        await runMigrationFile(client, readFileSync(new URL("../../db/0727_tax_snapshot_recovery.sql", import.meta.url), "utf8"));
      } finally {
        await client.end();
      }
      assert.deepEqual([await stored(historic.lineId), await stored(head.lineId), await stored(untaxed.lineId), await stored(shippingOnly.lineId), await stored(mixed.lineId)],
        ["pending", before, null, null, "pending"]);
    });
  });
}
