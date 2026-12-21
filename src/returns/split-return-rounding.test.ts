// Returns of one unit at a time of a line whose net and tax do not split evenly. Each return's credit is reserved when it is made (stored on its
// lines); its refund offers that credit and pays it, and the returns together give back what was paid for the line, to the unit.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import type { OrderLineRow } from "./store.ts";
import { lineValue, reserveUnits } from "./store.ts";
import { share } from "../orders/refund-calc.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

for (const currency of ["CAD", "JPY"] as const) {
  describe(`returns of one unit at a time (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`splitret${currency.toLowerCase()}`, { stockA: 20 });
      await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
      w.stripe.taxRateBps = 1300;
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    /** A paid draft order of `units` of B (1000 each) less `discountMinor`, taxed at 13%. The test shop sells in CAD: a JPY order is put in JPY once paid. */
    const paidOrder = async (units: number, discountMinor: number) => {
      const draft = (await w.ok("POST", "/draft-orders", { email: "returns@example.com", lines: [{ variantId: w.shop.B.id, quantity: units }], discountMinor, shippingAddress: ADDRESS }, 201)).draftOrder as Json;
      const done = await w.ok("POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version }, 201);
      const [sessionId, session] = [...w.stripe.sessions.entries()].at(-1)!;
      const paid = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", metadata: session.params.metadata,
        payment_status: "paid", status: "complete", amount_total: Number(draft.totals.totalMinor), currency: "cad", payment_intent: `pi_split_${draft.id}` }));
      assert.equal(paid.status, 200);
      const order = done.order as Json;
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
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
      return { order, lineId: line.id as string, total: BigInt(draft.totals.totalMinor as string) };
    };

    const returnOne = async (number: number, lineId: string) => {
      const ret = (await w.ok("POST", `/orders/${number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201)).return as Json;
      const approved = (await w.ok("POST", `/returns/${ret.id}/approve`, {})).return as Json;
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      const offered = BigInt(((await w.ok("GET", `/returns/${ret.id}`, undefined)).refund as Json).refundableMinor as string);
      const { rows: [stored] } = await w.t.pool.query("select credit_minor from base.cm__return_lines where return_id = $1", [ret.id]);
      const paid = await w.admin("POST", `/returns/${ret.id}/refund`, {});
      return { offered, stored: BigInt(stored.credit_minor), status: paid.status, amount: paid.status === 201 ? BigInt(w.stripe.refundCalls.at(-1)!.params.amount as number) : null };
    };

    test("two units, a 5-cent discount and 2.59 of tax: each return offers and pays what it reserved, and the two pay the line in full", async () => {
      const { order, lineId, total } = await paidOrder(2, 5);
      assert.equal(total, 2254n);
      const first = await returnOne(order.number as number, lineId);
      const second = await returnOne(order.number as number, lineId);
      for (const r of [first, second]) {
        assert.equal(r.offered, r.stored);
        assert.deepEqual([r.status, r.amount], [201, r.stored]);
      }
      assert.equal(first.stored + second.stored, total);
    });

    test("three units, a 7-cent discount: each return offers and pays what it reserved, and the three pay the line in full", async () => {
      const { order, lineId, total } = await paidOrder(3, 7);
      const results = [];
      for (let i = 0; i < 3; i++) results.push(await returnOne(order.number as number, lineId));
      for (const r of results) {
        assert.equal(r.offered, r.stored);
        assert.deepEqual([r.status, r.amount], [201, r.stored]);
      }
      assert.equal(results.reduce((sum, r) => sum + r.stored, 0n), total);
    });
  });
}

// The rule on its own, over many lines: what a return reserves for its units, what its refund offers (lineValue), and what a refund by line of the
// same units gives (refund-calc.ts share: each unit by its position, the net and the tax apart) are one amount; the units together give back what was paid.
describe("a line's units are valued by position, the net and the tax apart", () => {
  const PRICES = { CAD: [1000n, 1999n, 333n], JPY: [999n, 1000n, 7n] };
  const RATES_BPS = [0n, 500n, 825n, 2000n];
  const lineOf = (unit: bigint, units: number, discount: bigint, tax: bigint) =>
    ({ unitPriceMinor: unit, quantity: units, editedQuantity: null, discountMinor: discount, editDiscountMinor: 0n, taxMinor: tax, editedTaxMinor: null }) as unknown as OrderLineRow;
  /** Returns of `chunks` units in turn: each one's reserved credit, as reservedCredits keeps what is left. */
  const reserveAll = (line: OrderLineRow, net: bigint, tax: bigint, chunks: number[]) => {
    const left = { units: line.quantity, net, tax };
    return chunks.map((units) => {
      const credit = reserveUnits(line, left, units);
      left.units -= units;
      left.net -= credit.gross - credit.tax;
      left.tax -= credit.tax;
      return credit;
    });
  };

  for (const [currency, prices] of Object.entries(PRICES)) {
    test(`${currency}: 1 to 12 units, discounts, tax at 0, 5, 8.25 and 20%`, () => {
      for (const unit of prices) for (let units = 1; units <= 12; units++) for (const discount of [0n, 1n, 5n, 7n, BigInt(units) * unit / 3n]) for (const bps of RATES_BPS) {
        const net = unit * BigInt(units) - discount;
        if (net <= 0n) continue;
        const tax = (net * bps + 5000n) / 10000n;
        const line = lineOf(unit, units, discount, tax);
        const what = `${currency} ${units} x ${unit} less ${discount} at ${bps} bps`;
        const one = reserveAll(line, net, tax, Array.from({ length: units }, () => 1));
        one.forEach((credit, p) => {
          const position = share(net, BigInt(p + 1), BigInt(units)) - share(net, BigInt(p), BigInt(units)) + share(tax, BigInt(p + 1), BigInt(units)) - share(tax, BigInt(p), BigInt(units));
          assert.equal(credit.gross, position, `${what}: unit ${p + 1} reserved`);
          assert.equal(lineValue(line, p + 1) - lineValue(line, p), position, `${what}: unit ${p + 1} offered`);
        });
        assert.equal(one.reduce((sum, c) => sum + c.gross, 0n), net + tax, `${what}: one at a time`);
        const chunks: number[] = [];
        for (let done = 0, k = 1; done < units; k = (k % 3) + 1) { chunks.push(Math.min(k, units - done)); done += chunks.at(-1)!; }
        const mixed = reserveAll(line, net, tax, chunks);
        let at = 0;
        mixed.forEach((credit, i) => {
          assert.equal(credit.gross, lineValue(line, at + chunks[i]) - lineValue(line, at), `${what}: chunk ${i} of ${chunks}`);
          at += chunks[i];
        });
        assert.equal(mixed.reduce((sum, c) => sum + c.gross, 0n), net + tax, `${what}: in chunks ${chunks}`);
      }
    });
  }
});
