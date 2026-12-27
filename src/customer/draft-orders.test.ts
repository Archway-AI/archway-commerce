import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { customers, draftOrders } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { world } from "../subscriptions/test-support.ts";
import { newClient, query, signIn } from "./test-support.ts";

test("draft orders require an explicit assignment within the authenticated shop and preserve the draft's amounts", async (t) => {
  t.after(setLogSink(() => {}));
  const w = await world("acct_drafts");
  t.after(() => w.t.drop());
  const { db } = w.t;
  const email = "buyer@example.com";
  const me = (await w.signIn(email)).tokens.access_token;
  const other = (await w.signIn("other@example.com")).tokens.access_token;
  const second = await seedShop(db);
  const otherShop = (await signIn(w.c, await newClient(db, second.orgId), email)).tokens.access_token;
  const [buyer] = await db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.email, email)));
  const create = async (fields: Record<string, unknown>) => {
    const res = await w.admin("/draft-orders", {
      ...fields, lines: [{ variantId: w.shop.B.id, quantity: 2 }, { title: "Wrapping", priceMinor: 500, quantity: 1 }],
      discountMinor: 501, shipping: { title: "Ground", priceMinor: 200 }, taxMinor: 250, note: "internal",
    });
    assert.equal(res.status, 201);
    const { draftOrder } = await res.json() as { draftOrder: { legacyId: string; name: string; id: string; version: number } };
    return { ...draftOrder, gid: `gid://shopify/DraftOrder/${draftOrder.legacyId}` };
  };
  const mine = await create({ customerId: buyer.id });
  const mixed = await create({ customerId: buyer.id, email: "other@example.com" });
  const unassigned = await create({ email });
  const read = async (token: string, id: string, after?: string) => {
    const res = await query(w.c, token, `query($id: ID!, $after: String) {
      draftOrder(id: $id) {
        id name status email customer { id } totalPrice { amount } totalTax { amount }
        subtotalPrice { amount } totalShippingPrice { amount } discountInformation { totalDiscounts { amount } }
        lineItems(first: 4) { nodes { title quantity discountedTotal { amount } discountAllocations { allocatedAmount { amount } } } }
        shippingAddress { address1 } billingAddress { address1 }
        order { name shippingAddress { address1 } billingAddress { address1 } note }
      }
      customer { draftOrders(first: 1, after: $after, sortKey: TOTAL_PRICE) { nodes { id email } pageInfo { endCursor hasNextPage } } }
    }`, { id, after });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.errors, undefined);
    return res.json.data;
  };
  const result = await read(me, encodeURIComponent(mine.gid));
  const d = result.draftOrder;
  assert.deepEqual([d.id, d.name, d.status, d.email, d.customer.id], [mine.gid, mine.name, "OPEN", email, `gid://shopify/Customer/${buyer.legacyId}`]);
  assert.deepEqual([d.subtotalPrice.amount, d.totalShippingPrice.amount, d.totalTax.amount, d.totalPrice.amount], ["19.99", "2.0", "2.5", "24.49"]);
  assert.equal(d.discountInformation.totalDiscounts.amount, "5.01");
  assert.deepEqual(d.lineItems.nodes.map((l: any) => [l.title, l.quantity, l.discountedTotal.amount, l.discountAllocations[0].allocatedAmount.amount]),
    [["Tee", 2, "15.99", "4.01"], ["Wrapping", 1, "4.0", "1.0"]]);
  const first = result.customer.draftOrders;
  assert.deepEqual(first.nodes, [{ id: mine.gid, email }]);
  assert.equal(first.pageInfo.hasNextPage, true);
  const next = await read(me, unassigned.gid, first.pageInfo.endCursor);
  assert.equal(next.draftOrder, null);
  assert.deepEqual(next.customer.draftOrders.nodes, [{ id: mixed.gid, email: null }]);
  assert.equal(next.customer.draftOrders.pageInfo.hasNextPage, false);
  for (const token of [other, otherShop]) {
    const denied = await read(token, mixed.gid);
    assert.equal(denied.draftOrder, null);
    assert.deepEqual(denied.customer.draftOrders.nodes, []);
  }
  assert.equal((await read(me, "gid://shopify/DraftOrder/9999999999999999999")).draftOrder, null);
  const completed = await w.admin(`/draft-orders/${mine.id}/complete`, { expectedVersion: mine.version, paymentPending: true });
  assert.equal(completed.status, 201);
  const done = (await read(me, mine.gid)).draftOrder;
  assert.equal(done.status, "COMPLETED");
  assert.ok(done.order.name);

  const [nextBuyer] = await db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.email, "other@example.com")));
  const reassigned = await create({
    customerId: buyer.id,
    note: "First buyer only",
    shippingAddress: { address1: "1 First Buyer Way", city: "London", countryCode: "GB" },
    billingAddress: { address1: "2 First Buyer Way", city: "London", countryCode: "GB" },
  });
  const moved = await w.admin(`/draft-orders/${reassigned.id}`, { expectedVersion: reassigned.version, customerId: nextBuyer.id }, "PATCH");
  assert.equal(moved.status, 200);
  const [stored] = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, w.shop.orgId), eq(draftOrders.id, reassigned.id)));
  assert.deepEqual([stored.shippingAddress, stored.billingAddress, stored.note], [null, null, null]);
  assert.equal((await read(me, reassigned.gid)).draftOrder, null);
  const visible = (await read(other, reassigned.gid)).draftOrder;
  assert.equal(visible.email, nextBuyer.email);
  assert.equal(visible.shippingAddress, null);
  assert.equal(visible.billingAddress, null);
  const { draftOrder } = await moved.json() as { draftOrder: { version: number } };
  const placed = await w.admin(`/draft-orders/${reassigned.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true });
  assert.equal(placed.status, 201);
  const linked = (await read(other, reassigned.gid)).draftOrder.order;
  assert.ok(linked.name);
  assert.equal(linked.shippingAddress, null);
  assert.equal(linked.billingAddress, null);
  assert.equal(linked.note, null);
});
