import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWorld } from "./test-support.ts";

test("staff find an order by number, email, customer name, line SKU or tag", async () => {
  const w = await orderWorld("search");
  try {
    await w.t.pool.query("update base.cm__variants set sku = 'SLEEVE_42' where org_id = $1 and id = $2", [w.shop.orgId, w.shop.A.id]);
    const buyer = await w.place([{ variant: w.shop.A, quantity: 1 }], { email: "lee@example.test" });
    await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("update base.cm__customers set first_name = 'Nora', last_name = 'Lee' where org_id = $1 and id = $2", [w.shop.orgId, buyer.customerId]);
    await w.ok("PATCH", `/orders/${buyer.number}`, { tags: ["VIP%20"] });
    for (const text of [`#${buyer.number}`, "LEE@", "nora lee", "sleeve_4", "ip%2"]) {
      const res = await w.admin("GET", "/orders?query=" + encodeURIComponent(text));
      assert.deepEqual(res.json.orders.map((o: { number: number }) => o.number), [buyer.number], text);
    }
    assert.deepEqual((await w.admin("GET", "/orders?query=sleeveX42")).json.orders, []);
    assert.deepEqual((await w.admin("GET", "/orders?query=nora&financial_status=pending")).json.orders, []);
  } finally { await w.done(); }
});
