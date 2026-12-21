import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWorld } from "./test-support.ts";

test("order timeline records system events and private comments by the authenticated staff member", async () => {
  const w = await orderWorld("timeline");
  try {
    const a = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const b = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const path = `/orders/${a.number}`;
    await w.ok("PATCH", path, { tags: ["priority"] });
    const changed = await w.admin("GET", path + "/timeline");
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.json.timeline.map((e: { topic: string }) => e.topic), ["orders/create", "orders/paid", "orders/updated"]);

    const bad = await w.admin("POST", path + "/comments", { message: " " });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.userErrors.length);
    const message = "Phone before sending";
    const { comment } = await w.ok("POST", path + "/comments", { message, author: "someone else" }, 201);
    assert.equal(comment.message, message);
    assert.ok(comment.author);
    assert.notEqual(comment.author, "someone else");
    const seen = (await w.admin("GET", `/orders/${a.id}/timeline`)).json.timeline;
    assert.deepEqual(seen.at(-1), comment);
    assert.equal((await w.events("orders/comment_added")).length, 1);
    assert.ok(!JSON.stringify(await w.events("orders/comment_added")).includes(message));
    const other = (await w.admin("GET", `/orders/${b.number}/timeline`)).json.timeline;
    assert.deepEqual(other.map((e: { topic: string }) => e.topic), ["orders/create", "orders/paid"]);
  } finally {
    await w.done();
  }
});
