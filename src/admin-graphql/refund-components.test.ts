// TAXREV3 P2: Admin GraphQL refundCreate stores the same refund row as REST for the same refund: its shipping and its tax with the shipping's, so the
// next shipping offer is zero on both.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";

for (const currency of ["CAD", "JPY"] as const) {
  describe(`a refund of an item and all the shipping, GraphQL beside REST (${currency})`, () => {
    let w: OrderWorld;
    before(async () => {
      w = await orderWorld(`gqlrefundrow${currency.toLowerCase()}`, { stockA: 30 });
      await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
    });
    after(async () => { await settleBackgroundEmails(); await w.done(); });

    /** A (2000, tax 239) and B (1000, tax 0), shipping 500 with tax 65. The test shop sells in CAD only, so a JPY order is placed in CAD and then put
     *  in JPY, its amounts (minor units) unchanged. Returns the order and A's line. */
    const placeOrder = async () => {
      const o = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 304, shippingTax: 65 });
      if (currency !== "CAD") {
        const c = await w.t.pool.connect();
        try {
          await c.query("set session_replication_role = replica");
          await c.query("update base.cm__orders set currency = $2 where id = $1", [o.id, currency]);
          await c.query("update base.cm__payment_transactions set currency = $2 where order_id = $1", [o.id, currency]);
        } finally {
          await c.query("reset session_replication_role");
          c.release();
        }
      }
      w.stripe.historicalTaxLines = async () => [
        { reference: w.shop.A.id, quantity: 1, amount: 2000, tax: 239, behavior: "exclusive" },
        { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 0, behavior: "exclusive" },
      ];
      assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 2);
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id=$1 and variant_id=$2", [o.id, w.shop.A.id]);
      return { o, lineId: line.id as string };
    };

    /** What the refund leaves: the amount sent to Stripe, the stored refund rows' components, and the next REST offer for all the shipping. */
    const outcome = async (orderId: string, number: number) => {
      const { rows } = await w.t.pool.query("select amount_minor, shipping_minor, tax_minor from base.cm__refunds where order_id=$1 order by created_at, id", [orderId]);
      const next = (await w.ok("POST", `/orders/${number}/refunds/suggest`, { shipping: { fullRefund: true } })).suggestedRefund;
      return { wire: w.stripe.refundCalls.at(-1)!.params.amount, rows, nextShipping: next.shipping.amountMinor, nextAmount: next.amountMinor };
    };

    test("stores shipping 500 and tax 304 on both surfaces, and the next shipping offer is 0", async () => {
      const rest = await placeOrder();
      const r = await w.admin("POST", `/orders/${rest.o.number}/refunds`, { refundLineItems: [{ lineItemId: rest.lineId, quantity: 1 }], shipping: { fullRefund: true } });
      assert.equal(r.status, 201);
      const restOutcome = await outcome(rest.o.id, rest.o.number);

      const gql = await placeOrder();
      const input = { orderId: `gid://shopify/Order/${gql.o.legacyId}`, refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${gql.lineId}`, quantity: 1 }], shipping: { fullRefund: true } };
      const g = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
        body: JSON.stringify({ query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } } }", variables: { input, key: crypto.randomUUID() } }) });
      const data = await g.json() as { data: { refundCreate: { refund: { id: string } | null; userErrors: unknown[] } } };
      assert.deepEqual(data.data.refundCreate.userErrors, []);
      const gqlOutcome = await outcome(gql.o.id, gql.o.number);

      const expected = { wire: 2804, rows: [{ amount_minor: "2804", shipping_minor: "500", tax_minor: "304" }], nextShipping: "0", nextAmount: "0" };
      assert.deepEqual(restOutcome, expected);
      assert.deepEqual(gqlOutcome, expected);
    });
  });
}
