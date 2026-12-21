// A bundle on an order: the line keeps the parts it was sold with, and cancelling, shipping and returning it move the parts' stock, never the
// bundle's. Everything goes through the real Storefront cart, checkout, Stripe webhook and admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { inventoryAdjustments, orders } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("bundles on orders", () => {
  let w: World;
  let restoreLog: () => void;
  let mug: Awaited<ReturnType<World["product"]>>;
  let tee: Awaited<ReturnType<World["product"]>>;
  let bundle: any;
  let S: any;
  let M: any;
  const stock = async () => {
    const [m, s, t] = await Promise.all([w.level(mug.variants[0].id), w.level(tee.variants[0].id), w.level(tee.variants[1].id)]);
    return { mug: [m.onHand, m.committed], teeS: [s.onHand, s.committed], teeM: [t.onHand, t.committed] };
  };
  /** A bundle bought and paid for; returns the order. */
  const sold = async (variant: any, quantity: number) => {
    const b = await w.buy([{ gid: `gid://shopify/ProductVariant/${variant.legacyId}`, quantity }]);
    const pi = await w.pay(b);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    return order;
  };
  const detail = async (order: { number: number }) => (await w.api("GET", `/orders/${order.number}`)).body;
  const ledger = (reason: string, orderId?: string) => w.t.db.select().from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.orgId, w.shop.orgId), eq(inventoryAdjustments.reason, reason as never))).then((rows) => rows.filter((r) => !orderId || r.refId === orderId));

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("bndord");
    mug = await w.product("Mug", "mug", { priceMinor: 1000, stock: 50 });
    tee = await w.product("Tee", "tee-sized", { priceMinor: 2000, sizes: { S: 50, M: 30 } });
    const made = await w.api("POST", "/bundles", {
      title: "Starter kit", priceMinor: 4500,
      components: [{ productId: mug.productId, quantity: 1 }, { productId: tee.productId, quantity: 2, optionSelections: [{ componentOptionId: tee.optionId, name: "Size", values: ["S", "M"] }] }],
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    bundle = made.body;
    S = bundle.variants.find((v: any) => v.title === "S");
    M = bundle.variants.find((v: any) => v.title === "M");
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the order line records the parts it was sold with, and the admin order shows them", async () => {
    const order = await sold(S, 2);
    const { lines } = await detail(order);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0].components.map((c: any) => [c.variantId, c.productTitle, c.variantTitle, c.quantity, c.totalQuantity]),
      [[mug.variants[0].id, "Mug", "Default Title", 1, 2], [tee.variants[0].id, "Tee", "S", 2, 4]]);
    // An ordinary line has none.
    const plain = await w.buy([{ gid: mug.variants[0].gid, quantity: 1 }]);
    const [o] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripePaymentIntentId, await w.pay(plain))));
    assert.deepEqual((await detail(o)).lines[0].components, []);
  });

  test("cancelling with restock puts the parts back on sale and touches nothing of the bundle's own", async () => {
    const before = await stock();
    const order = await sold(S, 2);
    assert.deepEqual(await stock(), { mug: [before.mug[0], before.mug[1] + 2], teeS: [before.teeS[0], before.teeS[1] + 4], teeM: before.teeM });
    const res = await w.api("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(await stock(), before);
    const moved = await ledger("order_cancelled", order.id);
    assert.deepEqual(moved.map((r) => [r.variantId, r.committedDelta, r.onHandDelta]).sort(), [[mug.variants[0].id, -2, 0], [tee.variants[0].id, -4, 0]].sort());
    assert.ok(moved.every((r) => r.variantId !== S.id));
  });

  test("cancelling without restock writes the parts off", async () => {
    const before = await stock();
    const order = await sold(M, 1);
    await w.api("POST", `/orders/${order.number}/cancel`, { reason: "inventory", restock: false, by: "mike" });
    assert.deepEqual(await stock(), { mug: [before.mug[0] - 1, before.mug[1]], teeS: before.teeS, teeM: [before.teeM[0] - 2, before.teeM[1]] });
  });

  test("an order moves the parts it was sold with, however the bundle is edited afterwards", async () => {
    const before = await stock();
    const order = await sold(S, 1);
    const current = (await w.api("GET", `/bundles/${bundle.product.id}`)).body;
    const edited = await w.api("PATCH", `/bundles/${bundle.product.id}`, { expectedVersion: current.product.version, components: [{ productId: mug.productId, quantity: 3 }, { productId: tee.productId, quantity: 2, optionSelections: [{ componentOptionId: tee.optionId, name: "Size", values: ["S", "M"] }] }] });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    await w.api("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.deepEqual(await stock(), before, "one mug and two tees, as sold, not the three mugs the bundle now holds");
    // Put the bundle back as it was, for the tests after this one.
    const back = await w.api("PATCH", `/bundles/${bundle.product.id}`, { expectedVersion: edited.body.product.version, components: [{ productId: mug.productId, quantity: 1 }, { productId: tee.productId, quantity: 2, optionSelections: [{ componentOptionId: tee.optionId, name: "Size", values: ["S", "M"] }] }] });
    assert.equal(back.status, 200, JSON.stringify(back.body));
  });

  test("a return of a bundle restocks its parts, once per request, and not the bundle", async () => {
    const order = await sold(S, 2);
    assert.equal((await w.api("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
    const before = await stock();
    const lineId = (await detail(order)).lines[0].id;
    const asked = await w.api("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1, returnReason: "OTHER" }] });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const ret = asked.body.return;
    const item = ret.returnLineItems[0].id;
    assert.equal((await w.api("POST", `/returns/${ret.id}/approve`, {})).status, 200);
    const received = await w.api("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] });
    assert.equal(received.status, 200, JSON.stringify(received.body));
    const restocked = await w.api("POST", `/returns/${ret.id}/restock`, { expectedVersion: 3, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] });
    assert.equal(restocked.status, 200, JSON.stringify(restocked.body));
    assert.equal(restocked.body.return.returnLineItems[0].restockedQuantity, 1);
    // One bundle back is one mug and two tees on the shelf; the sale's commitment is left alone, as for any line.
    assert.deepEqual(await stock(), { mug: [before.mug[0] + 1, before.mug[1]], teeS: [before.teeS[0] + 2, before.teeS[1]], teeM: before.teeM });
    const entries = (await ledger("restock")).filter((r) => r.refType === "return_line");
    assert.deepEqual(entries.map((r) => [r.variantId, r.onHandDelta]).sort(), [[mug.variants[0].id, 1], [tee.variants[0].id, 2]].sort());
    assert.ok(entries.every((r) => r.variantId !== S.id));
    // Restocking more than was received is refused, and moves nothing.
    const again = await w.api("POST", `/returns/${ret.id}/restock`, { expectedVersion: restocked.body.return.version, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] });
    assert.equal(again.status, 409);
    assert.deepEqual(await stock(), { mug: [before.mug[0] + 1, before.mug[1]], teeS: [before.teeS[0] + 2, before.teeS[1]], teeM: before.teeM });
  });

  test("shipping a bundle takes its parts off the shelf and out of the commitment; cancelling the shipment puts them back", async () => {
    const order = await sold(S, 1);
    const before = await stock();
    const made = await w.api("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(await stock(), { mug: [before.mug[0] - 1, before.mug[1] - 1], teeS: [before.teeS[0] - 2, before.teeS[1] - 2], teeM: before.teeM });
    const undone = await w.api("POST", `/fulfillments/${made.body.fulfillment.id}/cancel`, { expectedVersion: made.body.fulfillment.version });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.deepEqual(await stock(), before);
  });

  test("an order edit that adds or changes a bundle line moves the parts", async () => {
    const order = await sold(M, 1);
    const before = await stock();
    const lineId = (await detail(order)).lines[0].id;
    const res = await w.api("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId, quantity: 3 }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(await stock(), { mug: [before.mug[0], before.mug[1] + 2], teeS: before.teeS, teeM: [before.teeM[0], before.teeM[1] + 4] });
    const added = await w.api("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "add", variantId: S.id, quantity: 1 }] });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const lines = (await detail(order)).lines;
    assert.deepEqual(lines.find((l: any) => l.variantId === S.id).components.map((c: any) => c.quantity), [1, 2]);
  });

  test("the money and stock invariants hold after all of it", async () => {
    const { checkInvariants, formatViolations } = await import("../checkout/invariants.ts");
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });
});
