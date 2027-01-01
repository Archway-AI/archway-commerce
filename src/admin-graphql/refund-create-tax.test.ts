// TAXREV2 6(a): Admin GraphQL refundCreate with no transactions pays what the REST refund planner offers for the same lines and shipping, tax
// included (one calculation, orders/refund.ts suggestRefund), not the lines' and shipping's untaxed prices.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("gqlrefundtax", { stockA: 30 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
});
after(async () => { await settleBackgroundEmails(); await w.done(); });

test("refundCreate of an item and all the shipping, with no transactions, pays the item's and the shipping's tax as REST does", async () => {
  const o = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 304, shippingTax: 65 });
  w.stripe.historicalTaxLines = async () => [
    { reference: w.shop.A.id, quantity: 1, amount: 2000, tax: 239, behavior: "exclusive" },
    { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 0, behavior: "exclusive" },
  ];
  assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).recovered, 2);
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id=$1 and variant_id=$2", [o.id, w.shop.A.id]);
  const rest = await w.ok("POST", `/orders/${o.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: line.id, quantity: 1 }], shipping: { fullRefund: true } });
  assert.equal(rest.suggestedRefund.amountMinor, "2804");
  const input = { orderId: `gid://shopify/Order/${o.legacyId}`, refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${line.id}`, quantity: 1 }], shipping: { fullRefund: true } };
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } } }", variables: { input, key: crypto.randomUUID() } }) });
  const data = await r.json() as { data: { refundCreate: { refund: { id: string } | null; userErrors: unknown[] } } };
  assert.deepEqual(data.data.refundCreate.userErrors, []);
  assert.equal(w.stripe.refundCalls.at(-1)!.params.amount, 2804);
  const { rows: [stored] } = await w.t.pool.query("select refunded_minor from base.cm__orders where id = $1", [o.id]);
  assert.equal(stored.refunded_minor, "2804");
});
