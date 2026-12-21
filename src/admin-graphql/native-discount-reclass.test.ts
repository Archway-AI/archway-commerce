// NATIVEMONEY2 (review round 2, P2-B): a completed order's money does not change when an admin later changes the discount it used.
// The shop sells in CAD: A 20.00, B 10.00. A 25% automatic product discount takes 5.00 and 2.50 off: the lines' discounted totals are 15.00 and 7.50.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("nm2reclass"); });
after(async () => { await settleBackgroundEmails(); await w.done(); });

type Bag = { shopMoney: { amount: string }; presentmentMoney: { amount: string } };
const bag = "{ shopMoney { amount } presentmentMoney { amount } }";

/** Each line's discountedTotalSet, as [default, withCodeDiscounts: false, withCodeDiscounts: true], over Admin GraphQL HTTP; the larger line first. */
async function discountedTotals(legacyId: bigint): Promise<string[][]> {
  const query = `query($id: ID!) { order(id: $id) { lineItems(first: 10) { nodes { a: discountedTotalSet ${bag}
    b: discountedTotalSet(withCodeDiscounts: false) ${bag} c: discountedTotalSet(withCodeDiscounts: true) ${bag} } } } }`;
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ query, variables: { id: `gid://shopify/Order/${legacyId}` } }) });
  const body = await r.json() as { data: { order: { lineItems: { nodes: Record<"a" | "b" | "c", Bag>[] } } }; errors?: unknown };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data.order.lineItems.nodes.map((n) => [n.a, n.b, n.c].map((x) => x.shopMoney.amount))
    .sort((x, y) => Number(y[0]) - Number(x[0]));
}

test("an admin change to the discount class or method leaves a completed order's discountedTotalSet as sold", async () => {
  const created = await w.ok("POST", "/discounts", { method: "automatic", title: "Quarter off", kind: "percentage", class: "product", percentOff: "25.00" }, 201);
  const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
  assert.equal(order.discountMinor, 750n, "25% of 30.00");
  const sold = [["15.0", "15.0", "15.0"], ["7.5", "7.5", "7.5"]];
  assert.deepEqual(await discountedTotals(order.legacyId), sold, "as sold");

  let version = created.version as number;
  const patch = async (body: Record<string, unknown>) => w.admin("PATCH", `/discounts/${created.id}`, { ...body, expectedVersion: version });

  const toOrder = await patch({ class: "order" });
  assert.equal(toOrder.status, 200, JSON.stringify(toOrder.json));
  version = toOrder.json.version;
  assert.deepEqual(await discountedTotals(order.legacyId), sold, "after the class becomes order");

  const toCode = await patch({ method: "code" });
  assert.equal(toCode.status, 400, "a discount's method cannot change");
  assert.deepEqual(await discountedTotals(order.legacyId), sold, "after a refused change of method to code");

  const back = await patch({ class: "product" });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.deepEqual(await discountedTotals(order.legacyId), sold, "after the class goes back to product");
});
