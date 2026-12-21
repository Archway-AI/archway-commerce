// A fulfilment takes the stock of every line the order's commitments do not cover. Late payment: oversell is off, one unit is
// on hand, a checkout expires, another customer buys the unit, then the first payment arrives. That order is paid, has no stock committed and stays
// unfulfilled with "Stock not reserved". Staff can still press Fulfil: the action itself must then take the stock (or refuse), whichever route they use.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { deliver, beginCheckout, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { inventoryLevels, orders, variants } from "../db/schema.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";
import { processPaidOrder } from "./processing.ts";

describe("a fulfilment takes the stock of the lines no commitment covers", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("fstock"); });
  after(async () => { await w.done(); });
  let seq = 0;

  const available = async (variantId: string) => { const l = await w.level(variantId); return l.on_hand - l.committed - l.reserved; };
  const setAvailable = async (variantId: string, wanted: number) => {
    const delta = wanted - await available(variantId);
    if (delta !== 0) await w.ok("POST", "/inventory/adjustments", { name: "available", reason: "correction", changes: [{ inventoryItemId: variantId, locationId: w.shop.locationId, delta }] });
  };
  const reload = async (id: string) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];
  const ledger = async (fulfillmentId: string) => (await w.t.pool.query(
    "select variant_id, location_id, on_hand_delta, committed_delta from base.cm__inventory_adjustments where org_id = $1 and reason = 'order_fulfilled' and ref_id = $2 order by variant_id",
    [w.shop.orgId, fulfillmentId])).rows as { variant_id: string; location_id: string; on_hand_delta: number; committed_delta: number }[];
  const fulfilmentsOf = async (orderId: string) => Number((await w.t.pool.query("select count(*) from base.cm__fulfillments where org_id = $1 and order_id = $2", [w.shop.orgId, orderId])).rows[0].count);

  /** Late payment: returns the first customer's order, paid after its checkout expired, holding no stock. One unit is available before it, none after. */
  async function placeUnreserved(alsoBuys: { variant: { id: string; gid: string; title: string }; quantity: number }[] = []) {
    const { orgId, A } = w.shop;
    await setAvailable(A.id, 1);
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: A, quantity: 1 }, ...alsoBuys]);
    const session = sessionObject({
      checkoutId: started.checkout.id, orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: `pi_fstock_${++seq}`,
    });
    assert.equal((await deliver(w.app, orgId, stripeEvent("checkout.session.expired", { ...session, status: "expired", payment_status: "unpaid", payment_intent: null }))).status, 200);
    await w.place([{ variant: A, quantity: 1 }]); // another customer buys the unit
    assert.equal(await available(A.id), 0);
    assert.equal((await deliver(w.app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const [row] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.equal(row.financialStatus, "paid");
    assert.equal(row.fulfillmentStatus, "unfulfilled");
    assert.match(row.attentionReason ?? "", /Stock not reserved/);
    assert.match(row.attentionReason ?? "", /1 of Tee \(Small\)/, "the banner names the product and variant");
    assert.doesNotMatch(row.attentionReason ?? "", /[0-9a-f]{8}-[0-9a-f]{4}-/, "and shows no raw id");
    return row;
  }

  test("REST: with no stock to take, the fulfilment is refused in words that name the line, and nothing moves", async () => {
    const order = await placeUnreserved();
    const before = await w.level(w.shop.A.id);
    const eventsBefore = (await w.events("fulfillments/create")).length;
    const res = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.match(res.json.error, /Tee/);
    assert.match(res.json.error, /Small/);
    assert.match(res.json.error, /not enough stock|only 0 available/i);
    assert.deepEqual(await w.level(w.shop.A.id), before);
    assert.equal(await fulfilmentsOf(order.id), 0);
    assert.equal((await w.events("fulfillments/create")).length, eventsBefore);
    const now = await reload(order.id);
    assert.deepEqual([now.fulfillmentStatus, now.status], ["unfulfilled", "open"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("REST: after staff restock, the fulfilment takes the unit from on hand, and cancelling it puts the unit back", async () => {
    const order = await placeUnreserved();
    await setAvailable(w.shop.A.id, 1); // staff restock one unit
    const before = await w.level(w.shop.A.id);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal(made.order.fulfillmentStatus, "fulfilled");
    const after = await w.level(w.shop.A.id);
    assert.deepEqual([after.on_hand, after.committed, after.reserved], [before.on_hand - 1, before.committed, before.reserved]);
    assert.deepEqual((await ledger(made.fulfillment.id)).map((r) => [r.on_hand_delta, r.committed_delta]), [[-1, 0]]);
    assert.deepEqual(await w.violations(), []);

    const cancelled = await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version });
    assert.equal(cancelled.order.fulfillmentStatus, "unfulfilled");
    assert.deepEqual(await w.level(w.shop.A.id), before, "the unit the fulfilment took is back");
    assert.deepEqual(await w.violations(), []);
  });

  test("REST: a location that allows overselling ships it and on hand goes negative", async () => {
    const order = await placeUnreserved();
    await w.db.update(inventoryLevels).set({ allowOversell: true }).where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, w.shop.A.id)));
    const before = await w.level(w.shop.A.id);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal(made.order.fulfillmentStatus, "fulfilled");
    const after = await w.level(w.shop.A.id);
    assert.deepEqual([after.on_hand, after.committed], [before.on_hand - 1, before.committed]);
    assert.ok(after.on_hand - after.committed - after.reserved < 0, "available is below zero");
    assert.deepEqual(await w.violations(), []);
    await setAvailable(w.shop.A.id, 1); // back above zero, then the location stops overselling again
    await w.db.update(inventoryLevels).set({ allowOversell: false }).where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, w.shop.A.id)));
  });

  test("a two-line order: the line with no stock refuses the whole fulfilment by name, and the line that is covered keeps its stock", async () => {
    const { A, B } = w.shop;
    const order = await placeUnreserved([{ variant: B, quantity: 1 }]);
    const before = { A: await w.level(A.id), B: await w.level(B.id) };
    const res = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.match(res.json.error, /Tee \(Small\)/, "names the line that is short");
    assert.doesNotMatch(res.json.error, /Large/);
    assert.deepEqual({ A: await w.level(A.id), B: await w.level(B.id) }, before);
    assert.equal(await fulfilmentsOf(order.id), 0);
    // Staff restock the short line and ship: the covered line leaves committed and on hand, the other leaves on hand only.
    await setAvailable(A.id, 1);
    const restocked = { A: await w.level(A.id), B: await w.level(B.id) };
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(await w.level(A.id), { ...restocked.A, on_hand: restocked.A.on_hand - 1 });
    assert.deepEqual(await w.level(B.id), { ...restocked.B, on_hand: restocked.B.on_hand - 1, committed: restocked.B.committed - 1 });
    assert.deepEqual((await ledger(made.fulfillment.id)).map((r) => [r.on_hand_delta, r.committed_delta]).sort(), [[-1, -1], [-1, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("cancelling the unreserved order releases nothing of the other customer's stock", async () => {
    const order = await placeUnreserved();
    const before = await w.level(w.shop.A.id);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "other", restock: true, by: "test" });
    assert.deepEqual(await w.level(w.shop.A.id), before);
    assert.deepEqual(await w.violations(), []);
  });

  test("a line the commitments only partly cover: one ledger entry per place takes the covered part from committed and the rest from on hand", async () => {
    const { B } = w.shop;
    const order = await w.place([{ variant: B, quantity: 2 }]);
    // One of the two units loses its commitment (as a short late payment would leave it).
    await w.t.pool.query("update base.cm__inventory_levels set committed = committed - 1 where org_id = $1 and variant_id = $2", [w.shop.orgId, B.id]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, committed_delta, reason, ref_type, ref_id) values ($1, gen_random_uuid(), $2, $3, -1, 'order_cancelled', 'order', $4)", [w.shop.orgId, B.id, w.shop.locationId, order.id]);
    const before = await w.level(B.id);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const after = await w.level(B.id);
    assert.deepEqual([after.on_hand, after.committed], [before.on_hand - 2, before.committed - 1]);
    assert.deepEqual((await ledger(made.fulfillment.id)).map((r) => [r.on_hand_delta, r.committed_delta]), [[-2, -1]]);
    assert.deepEqual(await w.violations(), []);
    await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version });
    assert.deepEqual(await w.level(B.id), before);
    assert.deepEqual(await w.violations(), []);
  });

  test("a variant whose stock is not tracked never needs stock to ship", async () => {
    const { orgId, A } = w.shop;
    const [{ productId }] = await w.db.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, A.id)));
    const id = randomUUIDv7();
    await w.db.insert(variants).values({ orgId, id, legacyId: 13n, productId, title: "Download", position: 13, priceMinor: 500n, currency: "CAD", inventoryTracked: false });
    const order = await w.place([{ variant: { id, gid: "gid://shopify/ProductVariant/13", title: "Download" }, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal(made.order.fulfillmentStatus, "fulfilled");
    assert.deepEqual(await ledger(made.fulfillment.id), []);
    assert.deepEqual(await w.violations(), []);
  });

  const bad = async () => (await w.violations()).filter((v: { invariant: string }) => v.invariant === "fulfilled_line_has_stock_movement");

  test("the stock invariant judges only fulfilments the new code made: one made by older code (it recorded nothing about stock) is left alone, and still-new ones are caught", async () => {
    const { orgId, B } = w.shop;
    const order = await w.place([{ variant: B, quantity: 1 }]);
    // What older code left on a tracked variant: a shipped fulfilment whose ledger entries never took the unit out of on hand. The migration (db/0514) gave every fulfilment that
    // existed the empty record, which is what this one carries.
    const old = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__fulfillments (org_id, id, order_id, location_id, status, provider, stock_variant_ids) values ($1, $2, $3, $4, 'success', 'manual', '{}')", [orgId, old, order.id, w.shop.locationId]);
    await w.t.pool.query("insert into base.cm__fulfillment_lines (org_id, fulfillment_id, order_id, order_line_id, quantity) select $1, $2, $3, id, quantity from base.cm__order_lines where org_id = $1 and order_id = $3", [orgId, old, order.id]);
    assert.deepEqual(await bad(), [], "a fulfilment the migration gave the empty record is not judged");
    await w.t.pool.query("delete from base.cm__fulfillment_lines where org_id = $1 and fulfillment_id = $2", [orgId, old]);
    await w.t.pool.query("delete from base.cm__fulfillments where org_id = $1 and id = $2", [orgId, old]);
  });

  test("tracking switched on after a shipment is not a violation; a new fulfilment whose stock went missing from the ledger still is", async () => {
    const { orgId, A } = w.shop;
    const [{ productId }] = await w.db.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, A.id)));
    const id = randomUUIDv7();
    await w.db.insert(variants).values({ orgId, id, legacyId: 14n, productId, title: "Later", position: 14, priceMinor: 500n, currency: "CAD", inventoryTracked: false });
    const order = await w.place([{ variant: { id, gid: "gid://shopify/ProductVariant/14", title: "Later" }, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.t.pool.query("update base.cm__variants set inventory_tracked = true where org_id = $1 and id = $2", [orgId, id]);
    assert.deepEqual(await bad(), [], "shipped while the variant was not tracked: nothing was owed");
    // A tracked variant shipped by the new code takes its unit out of on hand, and is clean. The ledger is append-only, so the fault is made as the pressure checker makes it:
    // a fulfilment that recorded the variant as tracked and has no ledger entries.
    const tracked = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const shipped = await w.ok("POST", `/orders/${tracked.number}/fulfillments`, {}, 201);
    assert.deepEqual(await bad(), []);
    const lost = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const faulty = randomUUIDv7();
    await w.t.pool.query("insert into base.cm__fulfillments (org_id, id, order_id, location_id, status, provider, stock_variant_ids) values ($1, $2, $3, $4, 'success', 'manual', $5)", [orgId, faulty, lost.id, w.shop.locationId, [w.shop.B.id]]);
    await w.t.pool.query("insert into base.cm__fulfillment_lines (org_id, fulfillment_id, order_id, order_line_id, quantity) select $1, $2, $3, id, quantity from base.cm__order_lines where org_id = $1 and order_id = $3", [orgId, faulty, lost.id]);
    const caught = await bad();
    assert.equal(caught.length, 1, JSON.stringify(caught));
    assert.ok(caught[0].ref.includes(faulty) && !caught[0].ref.includes(shipped.fulfillment.id) && !caught[0].ref.includes(made.fulfillment.id));
    await w.t.pool.query("delete from base.cm__fulfillment_lines where org_id = $1 and fulfillment_id = $2", [orgId, faulty]);
    await w.t.pool.query("delete from base.cm__fulfillments where org_id = $1 and id = $2", [orgId, faulty]);
    assert.deepEqual(await bad(), []);
  });

  test("a fulfilment made after the migration with no stock record is judged by the variant's flag: the unrecorded path is caught, not skipped", async () => {
    const { orgId } = w.shop;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const unrecorded = randomUUIDv7();
    // The pressure checker's fixture: a shipped fulfilment of a tracked variant, no ledger entries, nothing recorded.
    await w.t.pool.query("insert into base.cm__fulfillments (org_id, id, order_id, location_id, status, provider) values ($1, $2, $3, $4, 'success', 'manual')", [orgId, unrecorded, order.id, w.shop.locationId]);
    await w.t.pool.query("insert into base.cm__fulfillment_lines (org_id, fulfillment_id, order_id, order_line_id, quantity) select $1, $2, $3, id, quantity from base.cm__order_lines where org_id = $1 and order_id = $3", [orgId, unrecorded, order.id]);
    const caught = await bad();
    assert.equal(caught.length, 1, JSON.stringify(caught));
    assert.ok(caught[0].ref.includes(unrecorded));
    await w.t.pool.query("delete from base.cm__fulfillment_lines where org_id = $1 and fulfillment_id = $2", [orgId, unrecorded]);
    await w.t.pool.query("delete from base.cm__fulfillments where org_id = $1 and id = $2", [orgId, unrecorded]);
    assert.deepEqual(await bad(), []);
  });

  test("the automatic path takes the same stock: an order whose shortfall the auto-fulfil guard cannot see is left alone, then shipped after a restock", async () => {
    const order = await placeUnreserved();
    // A renewal's bookkeeping checkout holds no reservations, so hasUncommittedCheckoutStock cannot see the shortfall; take the same blind spot here.
    await w.t.pool.query("delete from base.cm__inventory_reservations where org_id = $1 and checkout_id = $2", [w.shop.orgId, order.checkoutId]);
    await w.ok("PATCH", "/checkout-settings", { autoFulfill: "ALL" });
    try {
      const before = await w.level(w.shop.A.id);
      await withTx(w.db, async (tx) => processPaidOrder(tx, await reload(order.id)));
      assert.equal((await reload(order.id)).fulfillmentStatus, "unfulfilled");
      assert.deepEqual(await w.level(w.shop.A.id), before);
      await setAvailable(w.shop.A.id, 1);
      const restocked = await w.level(w.shop.A.id);
      await withTx(w.db, async (tx) => processPaidOrder(tx, await reload(order.id)));
      assert.equal((await reload(order.id)).fulfillmentStatus, "fulfilled");
      const after = await w.level(w.shop.A.id);
      assert.deepEqual([after.on_hand, after.committed], [restocked.on_hand - 1, restocked.committed]);
      assert.deepEqual(await w.violations(), []);
    } finally {
      await w.ok("PATCH", "/checkout-settings", { autoFulfill: "NONE" });
    }
  });
});
