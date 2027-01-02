// NATIVEMONEY1 item 1: Admin GraphQL refundCreate on a native order whose tax Stripe Tax gave for the whole order (its lines hold no tax of their
// own). The lines named are worth their net and the share of the merchandise tax the refund planner gives them, so a refund of exactly what the
// planner offers is accepted and books those figures. A refund of more than the lines, their tax, the shipping and its tax is refused as before.
// Every expected figure below is worked by hand from the order (CAD; A 20.00, B 10.00, shipping 5.00).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("nm1refundcreate", { stockA: 30 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
});
after(async () => { await settleBackgroundEmails(); await w.done(); });

type Money = { shopMoney: { amount: string } };
type Made = { refund: { totalRefundedSet: Money } | null;
  userErrors: { field: string[]; message: string }[] };

const MUTATION = `mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) {
  refund { totalRefundedSet { shopMoney { amount } } }
  userErrors { field message } } }`;

async function refundCreate(input: Record<string, unknown>): Promise<Made> {
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: MUTATION, variables: { input, key: crypto.randomUUID() } }) });
  return ((await r.json()) as { data: { refundCreate: Made } }).data.refundCreate;
}

async function placed(opts: { tax: number; shippingTax: number; codes?: string[] }) {
  const o = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], opts);
  const { rows } = await w.t.pool.query("select id, variant_id, tax_minor from base.cm__order_lines where order_id=$1", [o.id]);
  assert.deepEqual(rows.map((r) => r.tax_minor), ["0", "0"], "Stripe Tax gave the order's tax, not each line's");
  const line = (variant: { id: string }) => `gid://shopify/LineItem/${rows.find((r) => r.variant_id === variant.id)!.id}`;
  return { o, gid: `gid://shopify/Order/${o.legacyId}`, A: line(w.shop.A), B: line(w.shop.B) };
}
const tx = (orderId: string, amount: string) => [{ amount, gateway: "stripe", kind: "REFUND", orderId }];
const refundedMinor = async (id: string) => (await w.t.pool.query("select refunded_minor from base.cm__orders where id=$1", [id])).rows[0].refunded_minor as string;
/** What the refund booked for each line: [subtotal, tax] in minor units, by line gid. */
const booked = async (id: string) => Object.fromEntries((await w.t.pool.query("select order_line_id, subtotal_minor, tax_minor from base.cm__refund_lines where order_id=$1", [id])).rows
  .map((r) => [`gid://shopify/LineItem/${r.order_line_id}`, [r.subtotal_minor, r.tax_minor]]));

test("all lines and all the shipping, paid back in full: the order's total is accepted and booked", async () => {
  // 20.00 + 10.00 + 5.00 shipping + 1.00 tax (none of it on the shipping) = 36.00. The tax is shared by net: 20/30 of 1.00 = 0.67, then 0.33.
  const { o, gid, A, B } = await placed({ tax: 100, shippingTax: 0 });
  const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: A, quantity: 1 }, { lineItemId: B, quantity: 1 }],
    shipping: { fullRefund: true }, transactions: tx(gid, "36.00") });
  assert.deepEqual(made.userErrors, []);
  assert.equal(made.refund!.totalRefundedSet.shopMoney.amount, "36.0");
  assert.deepEqual(await booked(o.id), { [A]: ["2000", "67"], [B]: ["1000", "33"] });
  assert.equal(await refundedMinor(o.id), "3600");
});

test("one discounted line with its share of the tax: accepted at that figure", async () => {
  // SAVE10 takes 10%: A nets 18.00, B 9.00 (27.00). Tax 4.00, of which 0.65 is the shipping's: 3.35 on the merchandise. A's share: 3.35 x 18/27
  // = 2.2333 -> 2.23. Refund of A alone: 18.00 + 2.23 = 20.23.
  const { o, gid, A } = await placed({ tax: 400, shippingTax: 65, codes: ["SAVE10"] });
  const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: A, quantity: 1 }], transactions: tx(gid, "20.23") });
  assert.deepEqual(made.userErrors, []);
  assert.deepEqual(await booked(o.id), { [A]: ["1800", "223"] });
  assert.equal(await refundedMinor(o.id), "2023");
});

test("all lines and all the shipping with no transactions: the planner's figure is paid", async () => {
  // 30.00 + 5.00 + 4.00 tax (0.65 of it the shipping's) = 39.00. Merchandise tax 3.35: A 20/30 = 2.2333 -> 2.23, B the rest 1.12.
  const { o, gid, A, B } = await placed({ tax: 400, shippingTax: 65 });
  const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: A, quantity: 1 }, { lineItemId: B, quantity: 1 }], shipping: { fullRefund: true } });
  assert.deepEqual(made.userErrors, []);
  assert.equal(made.refund!.totalRefundedSet.shopMoney.amount, "39.0");
  assert.deepEqual(await booked(o.id), { [A]: ["2000", "223"], [B]: ["1000", "112"] });
  assert.equal(await refundedMinor(o.id), "3900");
});

test("more than the lines, their tax, the shipping and its tax: refused, nothing booked", async () => {
  // A alone is worth 20.00 + 2.23 = 22.23 (no discount; 3.35 x 20/30 = 2.2333 -> 2.23); 22.24 is one cent more.
  const { o, gid, A } = await placed({ tax: 400, shippingTax: 65 });
  const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: A, quantity: 1 }], transactions: tx(gid, "22.24") });
  assert.equal(made.refund, null);
  assert.match(made.userErrors[0]!.message, /cannot refund those lines/);
  assert.equal(await refundedMinor(o.id), "0");
});

test("Admin GraphQL shows each refunded line's subtotal and tax as booked, as the refunds/create webhook does", async () => {
  // As the first test: 36.00 back, A 20.00 with 0.67 tax, B 10.00 with 0.33, the shipping 5.00 with no tax.
  const { gid, A, B } = await placed({ tax: 100, shippingTax: 0 });
  const made = await refundCreate({ orderId: gid, refundLineItems: [{ lineItemId: A, quantity: 1 }, { lineItemId: B, quantity: 1 }],
    shipping: { fullRefund: true }, transactions: tx(gid, "36.00") });
  assert.deepEqual(made.userErrors, []);
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: `query($id: ID!) { order(id: $id) { refunds(first: 5) { totalRefundedSet { shopMoney { amount } }
      refundLineItems(first: 5) { nodes { lineItem { id } subtotalSet { shopMoney { amount } } totalTaxSet { shopMoney { amount } } } }
      refundShippingLines(first: 1) { nodes { subtotalAmountSet { shopMoney { amount } } taxAmountSet { shopMoney { amount } } } }
      orderAdjustments(first: 1) { nodes { amountSet { shopMoney { amount } } } } } } }`, variables: { id: gid } }) });
  const [refund] = ((await r.json()) as { data: { order: { refunds: any[] } } }).data.order.refunds;
  const lines = Object.fromEntries(refund.refundLineItems.nodes.map((n: any) => [n.lineItem.id, [n.subtotalSet.shopMoney.amount, n.totalTaxSet.shopMoney.amount]]));
  assert.deepEqual(lines, { [A]: ["20.0", "0.67"], [B]: ["10.0", "0.33"] });
  assert.deepEqual(refund.refundShippingLines.nodes.map((n: any) => [n.subtotalAmountSet.shopMoney.amount, n.taxAmountSet.shopMoney.amount]), [["5.0", "0.0"]]);
  assert.deepEqual(refund.orderAdjustments.nodes, [], "the lines, their tax and the shipping explain all 36.00");
  const hooks = (await w.rendered("refunds/create")).map((h) => h.body).filter((b) => b.order_id === Number(gid.split("/").at(-1)));
  const hookLines = Object.fromEntries(hooks.at(-1)!.refund_line_items.map((l: any) => [`gid://shopify/LineItem/${l.line_item.admin_graphql_api_id.split("/").at(-1)}`, [l.subtotal_set.shop_money.amount, l.total_tax_set.shop_money.amount]]));
  assert.deepEqual(hookLines, { [A]: ["20.00", "0.67"], [B]: ["10.00", "0.33"] });
});
