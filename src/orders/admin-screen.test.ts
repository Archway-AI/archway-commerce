// What the Commerce Admin sends to the order writes, against the real routes: POST /orders/:id/fulfillments with a tracking number, and POST
// /orders/:id/cancel with `cancelSubscription`. Both are governed actions (the request is recorded), and neither reaches another shop's order.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { govRequests, orders } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("the admin's order writes", () => {
  let w: OrderWorld;
  let other: Awaited<ReturnType<typeof seedShop>>;
  before(async () => {
    w = await orderWorld("admscr");
    other = await seedShop(w.t.db);
  });
  after(async () => { await w.done(); });

  // The other shop's own owner, on its own path (a key, or the shared token, counts only in its own shop).
  let otherOwner = "";
  const asOther = async (method: string, path: string, body: unknown) => {
    otherOwner ||= (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop owner" })).key;
    const res = await w.app.request(`/admin/v1/orgs/${other.orgId}${path}`, { method, headers: { authorization: `Bearer ${otherOwner}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const requests = (action: string) => w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, action)));
  const status = async (id: string) => (await w.t.db.select().from(orders).where(eq(orders.id, id)))[0].status;

  test("a fulfilment ships the order and leaves a governance record; the admin's `carrier` is not read, the engine's name for it is trackingCompany", async () => {
    const sent = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const asAdminSendsIt = await w.ok("POST", `/orders/${sent.id}/fulfillments`, { trackingNumber: "1Z999", carrier: "UPS" }, 201);
    assert.deepEqual(asAdminSendsIt.fulfillment.tracking, { company: null, number: "1Z999", url: null });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.id}/fulfillments`, { trackingNumber: "1Z999", trackingCompany: "UPS" }, 201);
    assert.deepEqual(made.fulfillment.tracking, { company: "UPS", number: "1Z999", url: "https://www.ups.com/track?loc=en_US&tracknum=1Z999" });
    assert.equal(made.order.fulfillmentStatus, "fulfilled");
    assert.ok((await requests("cm.fulfillment.create")).filter((r) => r.status === "executed").length >= 2, "recorded as executed governed actions");
  });

  test("another shop cannot ship or cancel this shop's order, by id or by number, and nothing changes", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    for (const ref of [order.id, String(order.number)]) {
      assert.equal((await asOther("POST", `/orders/${ref}/fulfillments`, {})).status, 404, `ship ${ref}`);
      assert.equal((await asOther("POST", `/orders/${ref}/cancel`, { reason: "customer", restock: true, by: "mallory" })).status, 404, `cancel ${ref}`);
    }
    assert.equal(await status(order.id), "open");
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__fulfillments where order_id = $1", [order.id])).rows[0].n, 0);
  });

  test("cancel with cancelSubscription on an order that has no subscription cancels the order; the body must say whether the stock goes back and by is optional", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const missing = await w.admin("POST", `/orders/${order.id}/cancel`, { reason: "customer", cancelSubscription: true });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /restock is required/);
    const emptyBy = await w.admin("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: true, by: "", cancelSubscription: true });
    assert.equal(emptyBy.status, 400);
    assert.match(emptyBy.json.error, /^by must be text/);
    assert.equal(await status(order.id), "open");
    const done = await w.ok("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: true, cancelSubscription: true });
    assert.equal(done.order.status, "cancelled");
    assert.equal("subscriptionContract" in done && done.subscriptionContract !== null, false, "nothing to cancel on a one-time order");
    assert.ok((await requests("cm.order.cancel")).some((r) => r.status === "executed"));
  });

  test("an agent's cancel waits for a person and leaves the order open", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const person = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", display: "Olive", role: "owner" });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Agent", onBehalfOf: person.id });
    const res = await w.admin("POST", `/orders/${order.id}/cancel`, { reason: "customer", restock: true, by: "agent" }, agent.key);
    assert.equal(res.status, 202);
    assert.equal(res.json.status, "pending_approval");
    assert.equal(await status(order.id), "open");
  });
});
