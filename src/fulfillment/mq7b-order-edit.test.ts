// Committing an edit updates quantities and stock reservations at the current fulfilment location.
// Imported orders cannot ship or move stock.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

let w: OrderWorld;
let first: string;
let second: string;
before(async () => {
  w = await orderWorld("mq7bedit");
  first = (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows[0].id;
  second = crypto.randomUUID();
  await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Warehouse 2', false, 100)", [w.shop.orgId, second]);
  for (const v of [w.shop.A, w.shop.B]) {
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, v.id, second]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, v.id, second]);
  }
});
after(async () => { await w.done(); });

const level = async (variantId: string, locationId: string) => (await w.t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, variantId, locationId])).rows[0] as { on_hand: number; committed: number; reserved: number };
const fos = async (number: number) => (await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as any[];
const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [orderId, variantId])).rows[0].id as string;
const assigned = (list: any[]) => list.reduce((n, f) => n + f.lineItems.reduce((m: number, l: any) => m + l.totalQuantity, 0), 0);

describe("a committed edit session updates fulfilment orders and inventory reservations", () => {
  test("after a move, an edit that lowers a quantity lets the units go at the new location and the fulfilment order follows", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const [firstBefore, secondBefore] = [await level(w.shop.B.id, first), await level(w.shop.B.id, second)];

    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as { id: string };
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 1, restock: true });
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { by: "ann", collectBalance: "later" }, 201);

    assert.deepEqual(await level(w.shop.B.id, second), { ...secondBefore, committed: secondBefore.committed - 2 });
    assert.deepEqual(await level(w.shop.B.id, first), firstBefore, "the location the order moved away from is not touched");
    const live = (await fos(order.number)).filter((f) => f.status !== "cancelled" && f.status !== "closed");
    assert.deepEqual(live.map((f) => [f.locationId, assigned([f])]), [[second, 1]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit that adds a variant and one that raises a quantity commit the units where the order holds the variant (or is placed) and add them to fulfilment orders", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const [bBefore, aBefore, bFirst] = [await level(w.shop.B.id, second), await level(w.shop.A.id, first), await level(w.shop.B.id, first)];

    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as { id: string };
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 3 });
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.gid, quantity: 2 }, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { by: "ann", collectBalance: "later" }, 201);

    assert.equal((await level(w.shop.B.id, second)).committed, bBefore.committed + 2, "B goes on at the fulfilment order's location");
    assert.equal((await level(w.shop.A.id, first)).committed, aBefore.committed + 2, "a variant the order held none of goes where it is placed, the default location");
    assert.deepEqual(await level(w.shop.B.id, first), bFirst);
    const live = (await fos(order.number)).filter((f) => f.status === "open");
    assert.deepEqual(live.map((f) => [f.locationId, assigned([f])]).sort(), [[first, 2], [second, 3]].sort());
    assert.deepEqual(await w.violations(), []);
  });

  test("an imported order has no fulfilment order, cannot be shipped, and no stock moves", async () => {
    const imported = await w.ok("POST", "/orders/import", {
      email: "old.buyer@example.com", sourceIdentifier: "hist-ful-1", currency: "CAD", processedAt: "2026-01-01",
      financialStatus: "PAID", totalMinor: 2000, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 2000 }],
    }, 201) as { id: string; number: number };
    const before = await level(w.shop.B.id, first);
    assert.deepEqual(await fos(imported.number), []);
    const res = await w.admin("POST", `/orders/${imported.number}/fulfillments`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.deepEqual(await level(w.shop.B.id, first), before);
    const rows = (await w.t.pool.query("select count(*)::int as n from base.cm__fulfillments where order_id = $1", [imported.id])).rows[0].n;
    assert.equal(rows, 0);
  });

  for (const path of ["session", "one-step"]) {
    test(`a replacement line ships from the moved warehouse after a ${path} edit`, async () => {
      const variant = w.shop.B;
      const order = await w.place([{ variant, quantity: 1 }]);
      const [fo] = await fos(order.number);
      const lineId = await lineOf(order.id, variant.id);
      await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
      const firstBefore = await level(variant.id, first);
      const secondBefore = await level(variant.id, second);

      if (path === "session") {
        const { calculatedOrder: { id } } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201);
        await w.ok("PUT", `/edit-sessions/${id}/line-items/${lineId}/quantity`, { quantity: 0, restock: true });
        await w.ok("POST", `/edit-sessions/${id}/variants`, { variantId: variant.gid, quantity: 1 }, 201);
        await w.ok("POST", `/edit-sessions/${id}/commit`, { by: "ann", collectBalance: "later" }, 201);
      } else {
        await w.ok("POST", `/orders/${order.number}/edits`, {
          by: "ann", changes: [{ op: "remove", lineId }, { op: "add", variantId: variant.id, quantity: 1 }],
        }, 201);
      }

      const live = (await fos(order.number)).filter((f) => f.status === "open");
      assert.deepEqual(live.map((f) => [f.locationId, assigned([f])]), [[second, 1]]);
      assert.notEqual(live[0].lineItems[0].orderLineId, lineId);
      const { fulfillment } = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      assert.equal(fulfillment.locationId, second);
      assert.deepEqual(await level(variant.id, first), firstBefore);
      assert.deepEqual(await level(variant.id, second), { ...secondBefore, on_hand: secondBefore.on_hand - 1, committed: secondBefore.committed - 1 });
      assert.deepEqual(await w.violations(), []);
    });
  }

  test("mixed restock choices release each line at its own warehouse", async () => {
    const variant = w.shop.B;
    const order = await w.place([{ variant, quantity: 1 }]);
    const firstLine = await lineOf(order.id, variant.id);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "ann", changes: [{ op: "add", variantId: variant.id, quantity: 1 }] }, 201);
    const [fo] = await fos(order.number);
    const secondLine = fo.lineItems.find((l: any) => l.orderLineId !== firstLine).orderLineId;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: secondLine, quantity: 1 }] });
    const firstBefore = await level(variant.id, first);
    const secondBefore = await level(variant.id, second);

    const { calculatedOrder: { id } } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201);
    await w.ok("PUT", `/edit-sessions/${id}/line-items/${firstLine}/quantity`, { quantity: 0, restock: false });
    await w.ok("PUT", `/edit-sessions/${id}/line-items/${secondLine}/quantity`, { quantity: 0, restock: true });
    await w.ok("POST", `/edit-sessions/${id}/commit`, { by: "ann", collectBalance: "later" }, 201);

    assert.deepEqual(await level(variant.id, first), { ...firstBefore, on_hand: firstBefore.on_hand - 1, committed: firstBefore.committed - 1 });
    assert.deepEqual(await level(variant.id, second), { ...secondBefore, committed: secondBefore.committed - 1 });
    assert.deepEqual(await w.violations(), []);
  });
});
