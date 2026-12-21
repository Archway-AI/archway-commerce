// GET /products/:productId/activity: the governance receipts about one product and its variants, newest first, one row per request.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;

describe("product activity", () => {
  let w: OrderWorld;
  let agent: string;

  before(async () => {
    w = await orderWorld("adminparity3_activity");
    const s = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: s.id })).key;
  });

  after(async () => {
    await w.done();
  });

  test("lists the product's and its variants' governed edits with actor, resource and changes, and nothing about another product", async () => {
    const board = await w.ok("POST", "/products", { title: "Activity Board", handle: "activity-board", variants: [{ priceMinor: 2500, options: [{ name: "Size", value: "S" }] }] }, 201);
    const other = await w.ok("POST", "/products", { title: "Other Board", handle: "other-activity-board" }, 201);
    const detail = await w.ok("GET", `/products/${board.id}`, undefined);
    const variant = detail.variants[0] as { id: string; version: number };

    await w.ok("PATCH", `/products/${board.id}`, { expectedVersion: detail.version, title: "Activity Board v2", tags: ["new"] });
    await w.ok("PATCH", `/variants/${variant.id}`, { expectedVersion: variant.version, priceMinor: 2700 });
    const otherDetail = await w.ok("GET", `/products/${other.id}`, undefined);
    await w.ok("PATCH", `/products/${other.id}`, { expectedVersion: otherDetail.version, title: "Other Board v2" });
    // A stale edit is asked and fails when it runs: it is activity, with its error. An edit discarded in the editor never reaches the engine.
    assert.equal((await w.admin("PATCH", `/products/${board.id}`, { expectedVersion: detail.version, title: "Stale" })).status, 409);

    const res = await w.admin("GET", `/products/${board.id}/activity`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const events = res.json.events as Json[];
    assert.deepEqual(events.map((e) => [e.action, e.event]), [
      ["cm.product.update", "failed"], ["cm.price.set", "executed"], ["cm.product.update", "executed"], ["cm.product.create", "executed"],
    ]);
    const [stale, ...done] = events;
    assert.deepEqual(stale.fields, ["title"]);
    assert.equal(typeof stale.note, "string");
    assert.ok(stale.note.length > 0);
    for (const e of done) assert.equal(e.note, null);
    for (const e of events) {
      assert.equal(e.actor.kind, "person");
      assert.equal(e.actor.display, "test owner");
      assert.ok(!Number.isNaN(Date.parse(e.at)));
    }
    const [price, update, create] = done;
    assert.deepEqual(price.resource, { type: "variant", id: variant.id, title: "S" });
    assert.deepEqual(price.price, { fromMinor: 2500, toMinor: 2700 });
    assert.deepEqual(price.fields, ["priceMinor"]);
    assert.deepEqual(update.resource, { type: "product", id: board.id, title: "Activity Board v2" });
    assert.deepEqual(update.fields, ["tags", "title"]);
    assert.equal(create.resource.type, "product");
    assert.ok(Date.parse(events[0].at) >= Date.parse(events[3].at));
  });

  test("names an agent's edit as an agent's", async () => {
    const p = await w.ok("POST", "/products", { title: "Agent Board", handle: "agent-activity-board" }, 201);
    const d = await w.ok("GET", `/products/${p.id}`, undefined);
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/products/${p.id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: d.version, status: "draft" }),
    });
    assert.ok([200, 202].includes(res.status), String(res.status));
    const events = (await w.ok("GET", `/products/${p.id}/activity`, undefined)).events as Json[];
    const byAgent = events.find((e) => e.actor.display === "Ops Agent");
    assert.ok(byAgent, JSON.stringify(events));
    assert.equal(byAgent.actor.kind, "agent");
    assert.deepEqual(byAgent.fields, ["status"]);
  });

  test("refuses an agent key, answers 404 for an unknown product and 400 for a bad id", async () => {
    const p = await w.ok("POST", "/products", { title: "Private Board", handle: "private-activity-board" }, 201);
    const asAgent = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/products/${p.id}/activity`, { headers: { authorization: `Bearer ${agent}` } });
    assert.equal(asAgent.status, 403);
    assert.equal((await w.admin("GET", "/products/00000000-0000-7000-8000-000000000000/activity")).status, 404);
    assert.equal((await w.admin("GET", "/products/not-a-uuid/activity")).status, 400);
  });
});
