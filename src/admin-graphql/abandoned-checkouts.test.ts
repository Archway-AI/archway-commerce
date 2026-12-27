import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { queueAbandonedReminders } from "../abandoned/queue.ts";
import { createApp, installApp } from "../apps/store.ts";
import { beginCheckout, deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { checkouts, media, variants } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";

test("Abandoned checkouts use recovery history, contact, cursors, price snapshots and shop visibility", async (t) => {
  const w = await orderWorld("agqlabandoned");
  t.after(() => w.done());
  const { db, shop, app, stripe } = w;
  const { orgId } = shop;
  const owner = await createKey(db, { kind: "person", role: "owner", display: "Owner", orgId });
  async function request(query: string, variables: Record<string, unknown>, key = owner.key) {
    const response = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key },
      body: JSON.stringify({ query, variables }),
    });
    return await response.json() as { data: Record<string, any>; errors?: { extensions: { code: string } }[] };
  }
  async function gql(...args: Parameters<typeof request>) {
    const result = await request(...args);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  }

  const first = await beginCheckout(app, shop, stripe, [
    { variant: shop.B, quantity: 2, attributes: [{ key: "Gift", value: "For Sam" }] },
  ], ["SAVE10"], "reminder@example.test");
  const checkout = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "recover@example.test");
  await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const past = new Date(Date.now() - 6 * 3_600_000);
  await db.execute(sql`update base.cm__checkouts set created_at = ${past} where id = ${checkout.checkout.id}`);
  await db.execute(sql`update base.cm__carts set updated_at = ${past} where id = ${checkout.cart.id}`);
  assert.equal((await queueAbandonedReminders(db, { afterHours: 4, orgId })).queued, 1);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.checkout.id, orgId, sessionId: checkout.sessionId, amountTotal: Number(checkout.checkout.totalMinor),
    paymentIntent: "pi_cart_recovered", email: "recover@example.test",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const [firstLine] = first.checkout.lines as SnapshotLine[];
  const mediaId = randomUUID();
  const url = "https://cdn.example.test/tee.jpg";
  await db.insert(media).values({
    orgId, id: mediaId, legacyId: 5001n, imageLegacyId: 6001n, productId: firstLine.productId,
    position: 0, kind: "image", url, width: 800, height: 1000, mimeType: "image/jpeg",
  });
  await db.update(variants).set({ mediaId }).where(eq(variants.id, firstLine.variantId));
  // The app and the manual code have the same display label but only the code
  // should be excluded from the total before code discounts.
  const [manual] = firstLine.allocations;
  const allocations = [
    { ...manual, amountMinor: "125" },
    { ...manual, amountMinor: "75", discountCodeId: null, functionId: randomUUID() },
  ];
  await db.update(checkouts).set({
    lines: [{ ...firstLine, allocations }],
    note: "Use side door", attributes: [{ key: "Gift", value: "Private" }],
    giftDeliveryAddress: { address1: "1 Test St", city: "Paris", countryCode: "FR" },
  }).where(eq(checkouts.id, first.checkout.id));

  const read = `query($q:String, $after:String, $before:String, $first:Int, $last:Int) {
    abandonedCheckouts(first:$first,last:$last,sortKey:CREATED_AT,query:$q,after:$after,before:$before) {
      nodes { id defaultCursor name note completedAt discountCodes customAttributes { value } shippingAddress { city }
        subtotalPriceSet { shopMoney { amount } } totalLineItemsPriceSet { shopMoney { amount } }
        lineItems(first:3) { nodes { id sku title quantity customAttributes { value } product { title } variant { id }
          image { url } discountedTotalPriceSet { shopMoney { amount } }
          originalTotalPriceSet { shopMoney { amount } } discountedTotalPriceWithCodeDiscount { shopMoney { amount } } } }
      }
      pageInfo { hasNextPage hasPreviousPage endCursor }
    }
    abandonedCheckoutsCount(query:$q, limit:1) { count precision }
  }`;
  const page = await gql(read, { first: 1 });
  assert.deepEqual(page.abandonedCheckoutsCount, { count: 1, precision: "AT_LEAST" });
  const [recovered] = page.abandonedCheckouts.nodes;
  assert.ok(recovered.completedAt);
  assert.ok(page.abandonedCheckouts.pageInfo.hasNextPage);
  const next = (await gql(read, { first: 1, after: recovered.defaultCursor })).abandonedCheckouts;
  assert.ok(!next.pageInfo.hasNextPage && next.pageInfo.hasPreviousPage);
  const [unpaid] = next.nodes;
  assert.equal(unpaid.id, "gid://shopify/AbandonedCheckout/" + first.checkout.id);
  assert.equal(unpaid.note, "Use side door");
  assert.equal(unpaid.shippingAddress.city, "Paris");
  assert.deepEqual(unpaid.discountCodes, ["SAVE10"]);
  assert.equal(unpaid.completedAt, null);
  assert.equal(Number(unpaid.subtotalPriceSet.shopMoney.amount), 18);
  assert.equal(Number(unpaid.totalLineItemsPriceSet.shopMoney.amount), 20);
  const [line] = unpaid.lineItems.nodes;
  assert.equal(line.variant.id, shop.B.gid);
  assert.equal(line.product.title, "Tee");
  assert.equal(line.quantity, 2);
  assert.equal(line.image.url, url);
  assert.equal(Number(line.discountedTotalPriceSet.shopMoney.amount), 19.25);
  assert.equal(line.customAttributes[0].value, "For Sam");
  assert.equal(Number(line.discountedTotalPriceWithCodeDiscount.shopMoney.amount), 18);
  assert.equal(Number(line.originalTotalPriceSet.shopMoney.amount), 20);
  assert.deepEqual((await gql(read, { last: 1, before: unpaid.defaultCursor })).abandonedCheckouts.nodes, [recovered]);
  const filtered = await gql(read, { first: 3, q: "status:open recovery_state:not_recovered email_state:not_sent" });
  assert.deepEqual(filtered.abandonedCheckouts.nodes, [unpaid]);
  assert.deepEqual(filtered.abandonedCheckoutsCount, { count: 1, precision: "EXACT" });
  assert.deepEqual((await gql(read, { first: 3, q: `id:'${unpaid.id}'` })).abandonedCheckouts.nodes, [unpaid]);
  assert.deepEqual((await gql(read, { first: 3, q: "created_at:>2099-01-01" })).abandonedCheckouts.nodes, []);
  assert.equal((await request(read, { first: 3, after: "broken" })).errors?.[0].extensions.code, "BAD_USER_INPUT");
  assert.equal((await request(read, { first: 100 })).errors?.[0].extensions.code, "MAX_COST_EXCEEDED");
  const nodes = `query($ids:[ID!]!) { nodes(ids:$ids) { id } }`;
  const ids = [unpaid.id, line.id];
  assert.deepEqual((await gql(nodes, { ids })).nodes, ids.map((id) => ({ id })));

  const other = await seedShop(db);
  const outside = await createKey(db, { kind: "person", role: "owner", display: "Other", orgId: other.orgId });
  assert.deepEqual((await gql(nodes, { ids }, outside.key)).nodes, [null, null]);
  assert.deepEqual((await gql(read, { first: 3 }, outside.key)).abandonedCheckouts.nodes, []);
  const agent = await createKey(db, { kind: "agent", display: "No personal data", orgId, onBehalfOf: owner.id });
  const masked = (await gql(read, { first: 3, q: "recovery_state:not_recovered" }, agent.key)).abandonedCheckouts.nodes[0];
  assert.equal(masked.note, "");
  assert.deepEqual(masked.customAttributes, []);
  assert.equal(masked.shippingAddress, null);
  assert.deepEqual(masked.lineItems.nodes[0].customAttributes, []);
  assert.equal((await gql(read, { first: 3, q: "reminder@example.test" }, agent.key)).abandonedCheckoutsCount.count, 0);

  const install = (title: string, scopes: string[]) => withTx(db, async (tx) => {
    const entry = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
    const result = await installApp(tx, orgId, entry.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
    return result.token!.token;
  });
  const denied = await install("Catalog only", ["read_products"]);
  const recent = await install("Recent", ["read_orders"]);
  const count = "{ abandonedCheckoutsCount(limit:null) { count precision } }";
  assert.equal((await request(count, {}, denied)).errors?.[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await request(nodes, { ids }, denied)).errors?.[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await gql(count, {}, recent)).abandonedCheckoutsCount.count, 2);
  const scopedLine = `query($id:ID!){node(id:$id){... on AbandonedCheckoutLineItem { image { url } customAttributes { key } }}}`;
  assert.deepEqual((await gql(scopedLine, { id: line.id }, recent)).node, { image: null, customAttributes: [] });
  const byTotal = "{ abandonedCheckouts(first:3, sortKey:TOTAL_PRICE, reverse:true){nodes{id}} }";
  assert.deepEqual((await gql(byTotal, {})).abandonedCheckouts.nodes, [{ id: recovered.id }, { id: unpaid.id }]);
  await db.update(checkouts).set({ createdAt: new Date("2019-01-01") }).where(eq(checkouts.id, first.checkout.id));
  assert.equal((await gql(count, {}, recent)).abandonedCheckoutsCount.count, 1);
  assert.deepEqual((await gql(nodes, { ids }, recent)).nodes, [null, null]);
  assert.equal((await gql(count, {})).abandonedCheckoutsCount.count, 2);
});
