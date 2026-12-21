import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkoutBlocks, shopDomains } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

const block = {
  id: "reviews", slot: "before_pay_button", order: 1, enabled: true,
  type: "quote_card", quote: "Fast delivery", attribution: "Verified customer",
};
const path = "/checkout-blocks";

describe("governed checkout block configuration", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("shopblocks"); });
  after(async () => { await w.done(); });

  test("the initial empty configuration requires version zero and rejects unsupported fields", async () => {
    assert.deepEqual((await w.admin("GET", path)).json, { blocks: [], version: 0 });
    for (const body of [{ blocks: [block] }, { expectedVersion: 0 }, { blocks: [block], expectedVersion: -1 },
      { blocks: [block], expectedVersion: 0, script: "extra" }, { blocks: [{ ...block, slot: "invalid" }], expectedVersion: 0 }]) {
      assert.equal((await w.admin("PUT", path, body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await w.admin("GET", path)).json, { blocks: [], version: 0 });
  });

  test("only one concurrent writer succeeds, and repeating the saved content queues no second event", async () => {
    const results = await Promise.all([block, { ...block, order: 2 }].map((item) => w.admin("PUT", path, { blocks: [item], expectedVersion: 0 })));
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    const saved = (await w.admin("GET", path)).json;
    assert.equal(saved.version, 1);
    assert.equal(saved.blocks.length, 1);
    assert.equal(saved.blocks[0].quote, block.quote);
    const again = await w.admin("PUT", path, { blocks: saved.blocks, expectedVersion: saved.version });
    assert.deepEqual(again.json, { ...saved, unchanged: true });
    const events = (await w.events("shop/update")).filter((e) => Array.isArray(e.changed) && e.changed.includes("checkoutBlocks"));
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events).includes(block.quote));
    assert.equal((await w.admin("GET", "/checkout-theme")).json.version, 0);
  });

  test("a held change rechecks icon ownership before it runs", async () => {
    const host = "icons.store.example";
    const proposal = {
      expectedVersion: 1,
      blocks: [{
        id: "benefits", slot: "after_order_summary", order: 1, enabled: true, type: "trust_grid", columns: 2,
        items: [{ icon: "book", title: "Guide", subtitle: "Read today" },
          { icon: { url: `https://${host}/delivery.svg`, alt: "Truck" }, title: "Delivery", subtitle: "Three days" }],
      }],
    };
    assert.equal((await w.admin("PUT", path, proposal)).status, 400);
    await w.db.insert(shopDomains).values({ orgId: w.shop.orgId, host, verified: true });
    const person = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", onBehalfOf: person.id, display: "Assistant" });
    const asked = await w.admin("PUT", path, proposal, agent.key);
    assert.equal(asked.status, 202);
    await w.db.update(shopDomains).set({ verified: false }).where(eq(shopDomains.host, host));
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, person.key);
    assert.equal(approved.json.approval?.status, "failed");
    assert.equal((await w.admin("GET", path)).json.version, 1);
  });

  test("unreadable stored blocks fall back to an empty list without losing their revision", async () => {
    await w.db.update(checkoutBlocks).set({ blocks: [{ ...block, type: "retired" }] }).where(eq(checkoutBlocks.orgId, w.shop.orgId));
    assert.deepEqual((await w.admin("GET", path)).json, { blocks: [], version: 1 });
    assert.equal((await w.admin("PUT", path, { blocks: [block], expectedVersion: 0 })).status, 409);
    assert.equal((await w.admin("PUT", path, { blocks: [block], expectedVersion: 1 })).status, 200);
    assert.equal((await w.admin("GET", path)).json.version, 2);
  });
});
