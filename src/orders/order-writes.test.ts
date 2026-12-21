// Order edits, cancellation, tags and notes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { signIn, query, newClient } from "../customer/test-support.ts";
import type { Client } from "../customer/test-support.ts";
import { netOf } from "./edit.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("order edits, cancellation, tags and notes", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ordw", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [orderId, variantId])).rows[0].id as string;
  const detail = async (n: number) => (await w.admin("GET", `/orders/${n}`)).json;
  const row = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  describe("editing", () => {
    test("fewer units: the difference is recorded, stock is given back, and no money moves", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
      const start = await w.level(w.shop.B.id);
      const refundCalls = w.stripe.refundCalls.length;
      const made = await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", note: "customer asked", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 1 }] }, 201);
      assert.equal(made.edit.priceDifferenceMinor, "-2000");
      assert.equal(made.edit.changes[0].fromQuantity, 3);
      assert.equal(made.edit.changes[0].toQuantity, 1);
      assert.equal((await w.level(w.shop.B.id)).committed, start.committed - 2);

      const d = await detail(order.number);
      assert.equal(d.order.totals.totalMinor, order.totalMinor.toString(), "the placed total is untouched");
      assert.equal(d.order.currentTotalMinor, (order.totalMinor - 2000n).toString());
      assert.equal(d.order.amountOwedMinor, "0", "the customer paid more than the new total; the refund is a person's call");
      assert.equal(d.order.totals.capturedMinor, order.totalMinor.toString());
      assert.equal(d.lines[0].quantity, 1);
      assert.equal(d.lines[0].placedQuantity, 3);
      assert.equal(d.edits.length, 1);
      assert.equal(w.stripe.refundCalls.length, refundCalls, "no refund was asked of Stripe");
      const ev = (await w.events("orders/edited")).find((p) => p.order.order_number === order.number)!;
      assert.equal(ev.order_edit.edited_by, "mike");
      assert.equal(ev.order_edit.line_items.removals[0].delta, -2);
      assert.equal(ev.order_edit.price_difference_minor, "-2000");
      assert.deepEqual(await w.violations(), []);
    });

    test("more units and a new line: the customer owes the difference, and the added line can be shipped", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const startA = await w.level(w.shop.A.id);
      const startB = await w.level(w.shop.B.id);
      const made = await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [
        { op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 2 }, { op: "add", variantId: w.shop.A.id, quantity: 2 },
      ] }, 201);
      assert.equal(made.edit.priceDifferenceMinor, "5000"); // 1 more B at 10.00 and 2 A at 20.00
      assert.equal((await w.level(w.shop.A.id)).committed, startA.committed + 2);
      assert.equal((await w.level(w.shop.B.id)).committed, startB.committed + 1);
      const d = await detail(order.number);
      assert.equal(d.order.currentTotalMinor, (order.totalMinor + 5000n).toString());
      assert.equal(d.order.amountOwedMinor, "5000");
      const added = d.lines.find((l: any) => l.variantId === w.shop.A.id);
      assert.deepEqual([added.quantity, added.placedQuantity, typeof added.addedByEdit], [2, 0, "string"]);

      const shipped = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      assert.equal(shipped.fulfillment.lines.length, 2);
      assert.equal(shipped.order.fulfillmentStatus, "fulfilled");
      assert.deepEqual(await w.violations(), []);
    });

    test("removing a line, a second edit, and what the customer's own view shows", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }], { email: "edited@example.com" });
      await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: await lineOf(order.id, w.shop.A.id) }] }, 201);
      await w.ok("POST", `/orders/${order.number}/edits`, { by: "ann", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 4 }] }, 201);
      const d = await detail(order.number);
      assert.equal(d.edits.length, 2);
      assert.equal(d.order.currentTotalMinor, (order.totalMinor - 2000n + 3000n).toString());
      assert.deepEqual(d.lines.map((l: any) => [l.variantId === w.shop.A.id ? "A" : "B", l.quantity]).sort(), [["A", 0], ["B", 4]]);
      assert.equal((await w.admin("GET", `/orders/${order.number}/edits`)).json.edits.length, 2);

      const client: Client = await newClient(w.t.db, w.shop.orgId);
      const { tokens } = await signIn(w.c, client, "edited@example.com");
      const id = (await query(w.c, tokens.access_token, `query { customer { orders(first: 5) { nodes { id } } } }`)).json.data.customer.orders.nodes[0].id;
      const o = (await query(w.c, tokens.access_token, `query($id: ID!) { order(id: $id) { edited totalPrice { amount } lineItems(first: 10) { nodes { title quantity } } } }`, { id })).json.data.order;
      assert.equal(o.edited, true);
      assert.deepEqual(o.lineItems.nodes.map((n: any) => n.quantity), [4], "the removed line is gone and the other is at its new quantity");
      assert.equal(o.totalPrice.amount, (Number(order.totalMinor + 1000n) / 100).toFixed(1));
      assert.deepEqual(await w.violations(), []);
    });

    // PBT1 finding 4: a line an earlier edit cut to 0 has no ordered units, and the direct route scaled the line's edit discount by them (a BigInt division by zero, HTTP 500).
    for (const cutBy of ["a staged edit", "a direct edit"] as const) {
      test(`a line ${cutBy} cut to 0 can be raised again by a direct edit: the raise is priced, and no error escapes`, async () => {
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }]);
        const line = await lineOf(order.id, w.shop.A.id);
        if (cutBy === "a staged edit") {
          const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder;
          await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${line}/quantity`, { quantity: 0 });
          await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
        } else {
          await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: line }] }, 201);
        }
        const before = await detail(order.number);
        assert.deepEqual(before.lines.map((l: any) => [l.id, l.quantity]).filter(([id]: [string]) => id === line), [[line, 0]]);
        const raised = await w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 1 }] });
        assert.equal(raised.status, 201, JSON.stringify(raised.json));
        assert.equal(raised.json.edit.priceDifferenceMinor, "2000");
        assert.deepEqual((await detail(order.number)).lines.map((l: any) => [l.id, l.quantity]).filter(([id]: [string]) => id === line), [[line, 1]]);
        assert.deepEqual(await w.violations(), []);
      });
    }

    test("an edit is all or nothing, and refuses what cannot be", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const line = await lineOf(order.id, w.shop.B.id);
      const start = await w.level(w.shop.A.id);
      // Not enough stock for the second change: the first one is not kept either.
      const tooMuch = await w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 3 }, { op: "add", variantId: w.shop.A.id, quantity: 500 }] });
      assert.equal(tooMuch.status, 409);
      assert.deepEqual(await w.level(w.shop.A.id), start);
      assert.equal((await detail(order.number)).edits.length, 0);
      const bad = (changes: unknown[]) => w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes });
      assert.equal((await bad([])).status, 400);
      assert.equal((await bad([{ op: "set_quantity", lineId: line, quantity: 2 }])).status, 400, "the same quantity is not a change");
      assert.equal((await bad([{ op: "set_quantity", lineId: line, quantity: 1 }, { op: "remove", lineId: line }])).status, 400, "one line twice");
      assert.equal((await bad([{ op: "set_quantity", lineId: crypto.randomUUID(), quantity: 1 }])).status, 400);
      assert.equal((await bad([{ op: "add", variantId: crypto.randomUUID(), quantity: 1 }])).status, 404);
      assert.equal((await bad([{ op: "fly" }])).status, 400);
      assert.equal((await w.admin("POST", `/orders/${order.number}/edits`, { changes: [{ op: "remove", lineId: line }] })).status, 400, "who is required");
      // A line cannot go below what has shipped.
      await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: line, quantity: 2 }] }, 201);
      const below = await bad([{ op: "set_quantity", lineId: line, quantity: 1 }]);
      assert.equal(below.status, 409);
      assert.match(below.json.error, /has shipped/);
      assert.deepEqual(await w.violations(), []);
    });

    test("the edit history is append-only", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: await lineOf(order.id, w.shop.B.id) }] }, 201);
      await assert.rejects(w.t.pool.query("update base.cm__order_edits set price_difference_minor = 0"), /immutable_column/);
      await assert.rejects(w.t.pool.query("delete from base.cm__order_edits"), /append_only/);
    });

    test("a discounted line gives back the same share of its discount", () => {
      const line = { quantity: 4, unitPriceMinor: 1000n, discountMinor: 400n };
      assert.equal(netOf(line, 4), 3600n);
      assert.equal(netOf(line, 2), 1800n);
      assert.equal(netOf(line, 1), 900n);
      assert.equal(netOf(line, 0), 0n);
    });
  });

  describe("cancelling", () => {
    test("with restock the stock goes back on sale; the order is cancelled, nothing is refunded, and it cannot be shipped", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const start = await w.level(w.shop.B.id);
      const refundCalls = w.stripe.refundCalls.length;
      const res = await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", note: "changed their mind" });
      assert.equal(res.order.status, "cancelled");
      assert.equal(res.order.cancelReason, "customer");
      const after = await w.level(w.shop.B.id);
      assert.deepEqual([after.on_hand, after.committed], [start.on_hand, start.committed - 2]);
      assert.equal(w.stripe.refundCalls.length, refundCalls, "refunds stay their own action");
      const d = await detail(order.number);
      assert.equal(d.order.status, "cancelled");
      assert.equal(d.order.cancelRestock, true);
      assert.equal(d.order.financialStatus, "paid", "the money is still there until someone refunds it");
      assert.deepEqual(d.fulfillmentOrders.map((f: { status: string }) => f.status), ["cancelled"], "the order's fulfilment order is cancelled with it");
      const ev = (await w.events("orders/cancelled")).find((p) => p.order_number === order.number)!;
      assert.equal(ev.cancel_reason, "customer");
      assert.equal(ev.restock, true);
      assert.equal(ev.cancelled_by, "test owner", "actor comes from the authenticated key, not free-text by");
      // Shopify sends orders/updated with orders/cancelled: a storefront subscribed to orders/updated alone hears of the cancel too.
      const updated = (await w.events("orders/updated")).filter((p) => p.order_number === order.number);
      assert.equal(updated.length, 1, "one orders/updated for the cancel");
      assert.equal(updated[0].cancelled_at, ev.cancelled_at);
      assert.equal(updated[0].cancel_reason, "customer");
      assert.equal(d.order.note, "changed their mind (by: mike)");
      assert.match((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).json.error, /cancelled/);
      assert.equal((await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "other", restock: true, by: "mike" })).status, 409);
      assert.equal((await w.admin("POST", `/orders/${order.number}/edits`, { by: "m", changes: [{ op: "remove", lineId: await lineOf(order.id, w.shop.B.id) }] })).status, 409);
      assert.deepEqual(await w.violations(), []);
    });

    test("without restock the units leave the shelf as well: they are written off", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const start = await w.level(w.shop.B.id);
      await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "inventory", restock: false, by: "mike" });
      const after = await w.level(w.shop.B.id);
      assert.deepEqual([after.on_hand, after.committed], [start.on_hand - 2, start.committed - 2]);
      assert.equal((await detail(order.number)).order.cancelRestock, false);
      assert.deepEqual(await w.violations(), []);
    });

    test("an order that has shipped must have its fulfilments cancelled first", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      const refused = await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
      assert.equal(refused.status, 409);
      assert.match(refused.json.error, /cancel its fulfilments first/);
      await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version });
      await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
      assert.deepEqual(await w.violations(), []);
    });

    test("an edited order is cancelled with the stock it actually holds", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const start = await w.level(w.shop.B.id);
      await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 5 }, { op: "add", variantId: w.shop.A.id, quantity: 1 }] }, 201);
      await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "fraud", restock: true, by: "mike" });
      assert.equal((await w.level(w.shop.B.id)).committed, start.committed - 2);
      assert.deepEqual(await w.violations(), []);
    });

    test("the request is checked: a reason from the list, restock said either way, unknown keys rejected, and by is optional", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      assert.equal((await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "boredom", restock: true })).status, 400);
      assert.equal((await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "other" })).status, 400);
      assert.equal((await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "other", restock: true, by: "" })).status, 400);
      const unknown = await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "other", restock: true, bogus: true });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.json.userErrors[0].code, "UNKNOWN_FIELD");
      assert.deepEqual(unknown.json.userErrors[0].field, ["bogus"]);
      assert.equal((await w.admin("POST", `/orders/424242/cancel`, { reason: "other", restock: true })).status, 404);
      assert.equal((await row(order.id)).status, "open");
      const withoutBy = await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "other", restock: true });
      assert.equal(withoutBy.order.status, "cancelled");
      const ev = (await w.events("orders/cancelled")).find((p) => p.order_number === order.number)!;
      assert.equal(ev.cancelled_by, "test owner");
    });
  });

  describe("tags and notes", () => {
    test("set, add and remove tags; a note; an order list shows tags; an unchanged write makes no event", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const set = await w.ok("PATCH", `/orders/${order.number}`, { tags: ["wholesale", " vip ", "wholesale"], note: "ring the bell" });
      assert.deepEqual(set.order.tags, ["wholesale", "vip"]);
      assert.equal(set.order.note, "ring the bell");
      const added = await w.ok("PATCH", `/orders/${order.number}`, { addTags: ["gift", "VIP"], removeTags: ["wholesale"] });
      assert.deepEqual(added.order.tags, ["vip", "gift"]);
      const events = (await w.events("orders/updated")).filter((p) => p.order_number === order.number);
      assert.equal(events.length, 2);
      assert.equal(events[1].tags, "vip, gift");
      const before = events.length;
      await w.ok("PATCH", `/orders/${order.number}`, { addTags: ["gift"] });
      assert.equal((await w.events("orders/updated")).filter((p) => p.order_number === order.number).length, before);
      const cleared = await w.ok("PATCH", `/orders/${order.number}`, { note: null, tags: [] });
      assert.deepEqual([cleared.order.tags, cleared.order.note], [[], null]);
      await w.ok("PATCH", `/orders/${order.number}`, { tags: "a, b" });
      assert.deepEqual((await detail(order.number)).order.tags, ["a", "b"]);
      assert.deepEqual((await w.admin("GET", `/orders?limit=1`)).json.orders[0].tags.length >= 0, true);
    });

    test("a bad request is refused: nothing to change, a long tag, both ways of naming tags, a stale version", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, {})).status, 400);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: ["x".repeat(256)] })).status, 400);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: ["a"], addTags: ["b"] })).status, 400);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: [7] })).status, 400);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { note: "x", expectedVersion: 99 })).status, 409);
      await w.ok("PATCH", `/orders/${order.number}`, { note: "x", expectedVersion: (await row(order.id)).version });
    });

    test("a stored tag with a control character (allowed before tags were 255 characters) does not block adding tags; a new one is still refused", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await w.t.pool.query("update base.cm__orders set tags = array['legacy\ttag'] where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
      const added = await w.ok("PATCH", `/orders/${order.number}`, { addTags: ["vip"] });
      assert.deepEqual(added.order.tags, ["legacy\ttag", "vip"]);
      await w.ok("POST", "/tags/bulk", { resource: "order", ids: [order.id], addTags: ["priority"] });
      assert.deepEqual((await row(order.id)).tags, ["legacy\ttag", "vip", "priority"]);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { addTags: ["new\ttag"] })).status, 400);
      assert.equal((await w.admin("POST", "/tags/bulk", { resource: "order", ids: [order.id], addTags: ["new\ttag"] })).status, 400);
    });

    test("a stored tag with a control character can be kept in a full tag list (as the Admin tag card sends) or removed; a new one in a full list is refused", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const store = () => w.t.pool.query("update base.cm__orders set tags = array['legacy\ttag', 'vip'] where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
      await store();
      const kept = await w.ok("PATCH", `/orders/${order.number}`, { tags: ["legacy\ttag", "vip", "gift"] });
      assert.deepEqual(kept.order.tags, ["legacy\ttag", "vip", "gift"]);
      assert.equal((await w.admin("PATCH", `/orders/${order.number}`, { tags: ["legacy\ttag", "new\ttag"] })).status, 400);
      const removed = await w.ok("PATCH", `/orders/${order.number}`, { removeTags: ["legacy\ttag"] });
      assert.deepEqual(removed.order.tags, ["vip", "gift"]);
      await store();
      await w.ok("POST", "/tags/bulk", { resource: "order", ids: [order.id], removeTags: ["legacy\ttag"] });
      assert.deepEqual((await row(order.id)).tags, ["vip"]);
    });
  });
});
