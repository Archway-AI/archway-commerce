// Approving an exchange commits the new item's stock (returns/store.ts reserveExchangeLinesOnApproval). A tracked variant with no
// stock row at any location was passed with no commitment at all, so the exchange could ship stock the shop never had. Approval now refuses it,
// as checkout refuses a tracked item with no stock (start.ts reserveStock), and leaves the return as it was.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("an exchange of a tracked item with no stock row is refused at approval", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f3exstock"); });
  after(async () => { await w.done(); });

  test("approval is a 409, nothing is committed, no line is added, and the return is still requested", async () => {
    const product = await w.ok("POST", "/products", { title: "Ghost", handle: "ghost-tee", status: "active", variants: [{ priceMinor: 1000, inventoryTracked: true }] }, 201);
    const variant = { id: product.variants[0] as string };
    assert.ok(variant.id, JSON.stringify(product));
    const levels = (await w.t.pool.query("select count(*)::int n from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.orgId, variant.id])).rows[0].n;
    assert.equal(levels, 0, "the tracked variant has no stock row anywhere");

    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const line = (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].id;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: line, quantity: 1 }] }, 201);
    const asked = await w.admin("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line, quantity: 1, returnReason: "SIZE_TOO_SMALL" }], exchangeLineItems: [{ variantId: variant.id, quantity: 1 }],
    });
    // Refused at the request is as good as refused at approval: either way nothing ships without stock.
    if (asked.status !== 201) { assert.equal(asked.status, 409, JSON.stringify(asked.json)); return; }
    const ret = asked.json.return;
    const linesBefore = (await w.t.pool.query("select count(*)::int n from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].n;

    const approved = await w.admin("POST", `/returns/${ret.id}/approve`, {});
    assert.equal(approved.status, 409, JSON.stringify(approved.json));
    assert.match(JSON.stringify(approved.json), /stock/i);
    const after = await w.ok("GET", `/returns/${ret.id}`, undefined);
    assert.equal((after.return ?? after).status, "REQUESTED");
    assert.equal((after.return ?? after).exchangeLineItems[0].stockReservedAt, null);
    const linesAfter = (await w.t.pool.query("select count(*)::int n from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].n;
    assert.equal(linesAfter, linesBefore, "no exchange line was added to the order");
    assert.deepEqual(await w.violations(), []);
  });
});
