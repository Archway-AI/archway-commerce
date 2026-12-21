// NATIVEMONEY1: a native order's money as Admin GraphQL and the order webhook show it, against figures worked by hand from Shopify's rules
// (Admin GraphQL 2026-10 Order and LineItem reference; REST Order). The shop sells in CAD: A 20.00, B 10.00, shipping 5.00.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("nm1ordermoney", { stockA: 50 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
});
after(async () => { await settleBackgroundEmails(); await w.done(); });

type Bag = { shopMoney: { amount: string }; presentmentMoney: { amount: string } };

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ query, variables }) });
  const body = await r.json() as { data: T; errors?: unknown };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}
const amount = (bag: Bag) => { assert.equal(bag.shopMoney.amount, bag.presentmentMoney.amount); return bag.shopMoney.amount; };

/** The order's body as its latest orders/* webhook would carry it now. */
async function hook(legacyId: bigint) {
  const bodies = (await Promise.all(["orders/create", "orders/updated", "orders/edited"].map((t) => w.rendered(t)))).flat().map((h) => h.body);
  const body = bodies.find((b) => b.id === Number(legacyId));
  assert.ok(body, "an orders/* webhook names the order");
  return body;
}

test("subtotalPriceSet is the line items after discounts, before tax and shipping, and the webhook's subtotal_price agrees", async () => {
  const cases = [
    // [codes, the subtotal by hand]: no discount 20.00 + 10.00; SAVE10 takes 10% off each line, 18.00 + 9.00; FIVEOFF takes 5.00 off the order.
    { codes: [] as string[], subtotal: "30.0" },
    { codes: ["SAVE10"], subtotal: "27.0" },
    { codes: ["FIVEOFF"], subtotal: "25.0" },
  ];
  for (const { codes, subtotal } of cases) {
    const o = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 300, shippingTax: 50, codes });
    const { order } = await gql<{ order: { subtotalPriceSet: Bag; totalPriceSet: Bag } }>(
      "query($id: ID!) { order(id: $id) { subtotalPriceSet { shopMoney { amount } presentmentMoney { amount } } totalPriceSet { shopMoney { amount } presentmentMoney { amount } } } }",
      { id: `gid://shopify/Order/${o.legacyId}` });
    assert.equal(amount(order.subtotalPriceSet), subtotal, `subtotalPriceSet with ${codes.join(",") || "no code"}`);
    const body = await hook(o.legacyId);
    assert.equal(Number(body.subtotal_price), Number(subtotal), "webhook subtotal_price");
    assert.equal(Number(body.subtotal_price_set.shop_money.amount), Number(subtotal), "webhook subtotal_price_set");
  }
});
