// TAXREV4 P1 4: returns written before credits were kept (credit_minor null), on lines whose tax the recovery sweep has not read yet (pending). A
// return's credit is valued and stored only when the tax of every line it covers is known: refunding one return can store a sibling's credit
// whose line tax is already known (TAXREV5 P3: 21 of 40 matrix cases did, every payout correct), but never values a sibling while its own tax is
// pending (that stored zero tax and paid it short), and the refund of a return with a pending line is refused until the sweep recovers it.
// CAD 10.00 and CAD 20.00 at 13%, no shipping: every order ends with CAD 33.90 refunded, whatever order the sweep and the refunds run in. CAD and JPY.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

const permutations = <T>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]));

for (const currency of ["CAD", "JPY"] as const) {
  describe(`returns written before credits, on lines whose tax is recovered later (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`retpending${currency.toLowerCase()}`, { stockA: 500 });
      await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
      w.stripe.historicalTaxLines = async () => [
        { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 130, behavior: "exclusive" },
        { reference: w.shop.A.id, quantity: 1, amount: 2000, tax: 260, behavior: "exclusive" },
      ];
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    type Ret = { id: string; lineId: string; gross: number };
    /** A write past the column guards, as the rows the previous revision left are rebuilt here. */
    const raw = async (text: string, params: unknown[]) => {
      const c = await w.t.pool.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query(text, params);
      } finally {
        await c.query("reset session_replication_role");
        c.release();
      }
    };
    /** The m1/v1 shape after the upgrade: a paid order of B and A, one open return per line, received, the return lines with no credit and the
     *  order lines with no tax of their own, pending recovery (as db/0727 marks them). */
    const legacyOrder = async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }], { tax: 390, shippingTax: 0 });
      if (currency !== "CAD") {
        await raw("update base.cm__orders set currency = $2 where id = $1", [order.id, currency]);
        await raw("update base.cm__payment_transactions set currency = $2 where order_id = $1", [order.id, currency]);
      }
      const { rows } = await w.t.pool.query("select id, variant_id from base.cm__order_lines where order_id = $1", [order.id]);
      const lineOf = (variantId: string) => rows.find(r => r.variant_id === variantId).id as string;
      // The returns were opened by the old application while each line's tax was its own (the reservation then read 130 and 260).
      await raw("update base.cm__order_lines set tax_minor = case when variant_id = $2 then 130 else 260 end, tax_recovery_state = 'known' where order_id = $1", [order.id, w.shop.B.id]);
      const returns: Record<"B" | "A", Ret> = {} as never;
      for (const [key, gross] of [["B", 1130], ["A", 2260]] as const) {
        const lineId = lineOf(w.shop[key].id);
        const r = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201)).return;
        const approved = (await w.ok("POST", `/returns/${r.id}/approve`, {})).return;
        await w.ok("POST", `/returns/${r.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: r.returnLineItems[0].id, quantity: 1 }] });
        returns[key] = { id: r.id, lineId, gross };
      }
      await raw("update base.cm__return_lines set credit_minor = null, credit_tax_minor = null where order_id = $1", [order.id]);
      await raw("update base.cm__order_lines set tax_minor = 0, edited_tax_minor = null, tax_reference = null, tax_recovery_state = 'pending' where order_id = $1", [order.id]);
      return { order, returns };
    };
    /** The ordinary sweep, recovering only `lineId` (the others are held out of this batch, as a sweep of 50 lines in random order leaves them). */
    const recoverOnly = async (orderId: string, lineId: string) => {
      await w.t.pool.query("update base.cm__order_lines set tax_recovery_state = 'review' where order_id = $1 and id <> $2 and tax_recovery_state = 'pending'", [orderId, lineId]);
      try {
        assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 1);
      } finally {
        await w.t.pool.query("update base.cm__order_lines set tax_recovery_state = 'pending' where order_id = $1 and tax_recovery_state = 'review'", [orderId]);
      }
    };
    /** Refunds what the return offers: 201 and what Stripe was asked for, or the refusal. */
    const refund = async (ret: Ret) => {
      const calls = w.stripe.refundCalls.length;
      const r = await w.admin("POST", `/returns/${ret.id}/refund`, {});
      return { status: r.status, body: JSON.stringify(r.json), paid: w.stripe.refundCalls.length > calls ? Number(w.stripe.refundCalls.at(-1)!.params.amount) : 0 };
    };
    const storedCredit = async (ret: Ret) =>
      (await w.t.pool.query("select credit_minor::int as gross, credit_tax_minor::int as tax from base.cm__return_lines where return_id = $1", [ret.id])).rows[0];

    test("every order of the two recoveries and the two refunds pays CAD 33.90 in full, refused until its line is recovered, never short; a pending sibling is never valued", async () => {
      for (const steps of permutations(["recover B", "recover A", "refund B", "refund A"])) {
        const { order, returns } = await legacyOrder();
        const recovered = new Set<string>();
        const paid = new Map<string, number>();
        for (const step of steps) {
          const [verb, key] = step.split(" ") as ["recover" | "refund", "B" | "A"];
          const ret = returns[key];
          if (verb === "recover") {
            await recoverOnly(order.id, ret.lineId);
            recovered.add(key);
            continue;
          }
          const sibling = returns[key === "B" ? "A" : "B"];
          const r = await refund(ret);
          if (recovered.has(key)) {
            assert.deepEqual([r.status, r.paid], [201, ret.gross], `${steps}: ${step}`);
            paid.set(key, r.paid);
          } else {
            assert.equal(r.status, 409, `${steps}: ${step} refused while its line's tax is pending`);
            assert.match(r.body, /TAX_RECONCILIATION_REQUIRED/);
          }
          // A sibling is never valued as a side effect while its own line's tax is pending (a known sibling's credit may be stored: TAXREV5 P3).
          if (!recovered.has(key === "B" ? "A" : "B")) assert.deepEqual(await storedCredit(sibling), { gross: null, tax: null }, `${steps}: ${step} left the sibling unvalued`);
        }
        for (const key of ["B", "A"] as const) {
          if (paid.has(key)) continue;
          const r = await refund(returns[key]);
          assert.deepEqual([r.status, r.paid], [201, returns[key].gross], `${steps}: retry of ${key} after recovery`);
          paid.set(key, r.paid);
        }
        assert.equal(paid.get("B")! + paid.get("A")!, 3390, `${steps}: the order is refunded in full`);
        assert.deepEqual(await storedCredit(returns.B), { gross: 1130, tax: 130 });
        assert.deepEqual(await storedCredit(returns.A), { gross: 2260, tax: 260 });
      }
    });

    if (currency === "CAD") test("40 orders and the ordinary sweep in batches of 50 lines: refunds after the first batch and after the second pay every order in full", async () => {
      const made = [];
      for (let i = 0; i < 40; i++) made.push(await legacyOrder());
      const first = await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
      assert.equal(first.recovered, 50);
      const paid = new Map<string, number>();
      for (const { returns } of made) for (const ret of [returns.B, returns.A]) {
        const r = await refund(ret);
        if (r.status === 201) {
          assert.equal(r.paid, ret.gross, "a refund pays the return's full credit or is refused");
          paid.set(ret.id, r.paid);
        } else assert.match(r.body, /TAX_RECONCILIATION_REQUIRED/);
      }
      assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 30);
      for (const { returns } of made) for (const ret of [returns.B, returns.A]) {
        if (paid.has(ret.id)) continue;
        const r = await refund(ret);
        assert.deepEqual([r.status, r.paid], [201, ret.gross]);
        paid.set(ret.id, r.paid);
      }
      for (const { returns } of made) assert.equal(paid.get(returns.B.id)! + paid.get(returns.A.id)!, 3390);
    });
  });
}
