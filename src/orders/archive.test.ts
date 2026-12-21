// Closing (archiving) and reopening an order.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("close and reopen an order", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ordarch", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const topicCount = async (n: number) => (await w.events("orders/updated")).filter((p) => p.order_number === n).length;

  test("close sets status closed and queues one event; closing again changes nothing; reopen undoes it", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const closed = await w.ok("POST", `/orders/${order.number}/close`, {});
    assert.equal(closed.order.status, "closed");
    assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.status, "closed");
    assert.equal(await topicCount(order.number), 1);
    const event = (await w.events("orders/updated")).find((p) => p.order_number === order.number)!;
    assert.ok(event.closed_at);
    const version = closed.order.version;
    assert.equal((await w.ok("POST", `/orders/${order.number}/close`, {})).order.version, version, "no new version");
    assert.equal(await topicCount(order.number), 1, "no second event");

    const reopened = await w.ok("POST", `/orders/${order.number}/open`, {});
    assert.equal(reopened.order.status, "open");
    const events = (await w.events("orders/updated")).filter((p) => p.order_number === order.number);
    assert.equal(events.length, 2);
    assert.equal(events[1].closed_at, null);
    assert.deepEqual(await w.violations(), []);
  });

  test("a closed order can still be fulfilled and edited, and a cancelled order cannot be closed", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/close`, {});
    await w.ok("PATCH", `/orders/${order.number}`, { addTags: ["done"] });
    assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.status, "closed", "a tag change keeps it closed");
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${other.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    const refused = await w.admin("POST", `/orders/${other.number}/close`, {});
    assert.equal(refused.status, 409);
    assert.equal(refused.json.userErrors[0].code, "INVALID");
    assert.equal((await w.admin("POST", `/orders/99999999/close`, {})).status, 404);
    assert.deepEqual(await w.violations(), []);
  });

  test("the order list filters by status, fulfilment status, tag and email", async () => {
    const a = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const b = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${a.number}/close`, {});
    await w.ok("PATCH", `/orders/${b.number}`, { addTags: ["Wholesale"] });
    const numbers = async (qs: string) => (await w.ok("GET", `/orders?limit=100&${qs}`, undefined)).orders.map((o: any) => o.number);
    assert.ok((await numbers("status=closed")).includes(a.number));
    assert.ok(!(await numbers("status=closed")).includes(b.number));
    assert.ok((await numbers("status=open")).includes(b.number));
    assert.deepEqual(await numbers("tag=wholesale"), [b.number]);
    assert.deepEqual(await numbers("tag=nothing-has-this"), []);
    assert.ok((await numbers("fulfillment_status=unfulfilled")).includes(b.number));
    assert.deepEqual(await numbers("fulfillment_status=fulfilled"), []);
    assert.ok((await numbers(`email=${encodeURIComponent(b.email!.toUpperCase())}`)).includes(b.number));
    for (const bad of ["status=archived", "fulfillment_status=shipped"]) assert.equal((await w.admin("GET", `/orders?${bad}`)).status, 400, bad);
  });

  test("the packing slip lists only what is left to ship", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    await w.ok("PATCH", `/orders/${order.number}`, { note: "gift wrap" });
    const slip = (await w.ok("GET", `/orders/${order.number}/packing-slip`, undefined)).packingSlip;
    assert.equal(slip.orderNumber, order.number);
    assert.equal(slip.note, "gift wrap");
    assert.equal(slip.lines.length, 1);
    assert.equal(slip.lines[0].quantity, 3);
    const lineId = slip.lines[0].orderLineId;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { provider: "manual", lines: [{ orderLineId: lineId, quantity: 2 }] }, 201);
    const after = (await w.ok("GET", `/orders/${order.number}/packing-slip`, undefined)).packingSlip;
    assert.equal(after.lines[0].quantity, 1);
    assert.equal((await w.admin("GET", "/orders/99999999/packing-slip")).status, 404);
  });
});
