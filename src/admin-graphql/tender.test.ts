import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { deliver, seedShop, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { paymentTransactions, shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { importShopify, shopifyOrder } from "../importer/shopify-order-test-support.ts";
import { ADMIN_TOKEN, orderWorld, type Json } from "../orders/test-support.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { adminGid } from "./gids.ts";

const fields = "id amount { amount currencyCode } paymentMethod createdAt processedAt remoteReference test order { id }";
const list = `query($first:Int,$after:String,$last:Int,$before:String,$reverse:Boolean,$query:String) {
  tenderTransactions(first:$first,after:$after,last:$last,before:$before,reverse:$reverse,query:$query) {
    nodes { ${fields} } edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;
const byId = `query($id:ID!) { node(id:$id) { ... on TenderTransaction { ${fields} } } }`;

async function setup(t: TestContext) {
  const w = await orderWorld("tenders");
  t.after(() => w.done());
  async function request(query: string, variables: Json, token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    return await response.json() as { data: Json; errors?: { extensions: { code: string } }[] };
  }
  async function read(...args: Parameters<typeof request>) {
    const body = await request(...args);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }
  const page = async (variables: Json, token?: string) => (await read(list, variables, token)).tenderTransactions;
  return { ...w, request, read, page };
}

test("a settled sale and refund have signed tender amounts and matching node reads", async t => {
  const w = await setup(t);
  const { orgId } = w.shop;
  const account = await withOrg(orgId, () => registerPaymentAccount(w.db, orgId, {
    paymentProvider: "stripe", merchantRef: "acct_TestTenders", live: false, accepting: true,
  }));
  await withOrg(orgId, () => registerMerchantAccount(w.db, orgId, {
    providerAccountId: account.id, externalRef: account.merchantRef, isDefault: true,
  }));
  await w.db.update(shops).set({ defaultPaymentProvider: "stripe", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));
  const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
  const [sale] = (await w.page({ first: 1 })).nodes;
  assert.match(sale.id, /^gid:\/\/shopify\/TenderTransaction\//);
  assert.deepEqual(sale.order, { id: adminGid("Order", order.legacyId) });
  assert.deepEqual(sale.amount, { amount: "25.0", currencyCode: "CAD" });
  assert.equal(sale.paymentMethod, "stripe");
  assert.equal(sale.remoteReference, order.providerPaymentId);
  assert.equal(sale.test, true);
  await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 123, reason: "Goodwill" }, 201);
  const { nodes } = await w.page({ first: 3, query: "test:true" });
  assert.equal(nodes.length, 2);
  const refund = nodes.find((node: Json) => node.id !== sale.id);
  assert.deepEqual(refund.amount, { amount: "-1.23", currencyCode: "CAD" });
  assert.equal(refund.test, true);
  assert.deepEqual((await w.page({ first: 3, query: `id:${refund.id} processed_at:'${refund.processedAt}'` })).nodes, [refund]);
  assert.match(refund.remoteReference, /^re_/);
  assert.deepEqual((await w.read(byId, { id: refund.id })).node, refund);
  assert.deepEqual((await w.page({ first: 3, query: "test:false OR point_of_sale_device_id:42" })).nodes, []);
  assert.deepEqual((await w.page({ first: 3, query: `id:>${sale.id}` })).nodes, [refund]);
  assert.deepEqual((await w.page({ first: 3, query: `id:${sale.id} processed_at:>=${sale.processedAt.slice(0, 10)}` })).nodes, [sale]);
  assert.deepEqual((await w.page({ first: 3, query: `id:${sale.id} processed_at:<${sale.processedAt.slice(0, 10)}` })).nodes, []);
  assert.equal((await w.request(list, { first: -1 })).errors?.[0].extensions.code, "BAD_USER_INPUT");
  assert.equal((await w.request(list, { first: 1, after: "bad" })).errors?.[0].extensions.code, "BAD_USER_INPUT");

  const call = w.stripe.refundCalls.at(-1)!;
  const failed = stripeEvent("refund.failed", {
    id: call.id, object: "refund", amount: 123, currency: "cad", status: "failed",
    payment_intent: call.params.payment_intent, metadata: call.params.metadata ?? {},
  });
  assert.equal((await deliver(w.app, orgId, failed)).status, 200);
  assert.equal((await deliver(w.app, orgId, failed)).status, 200);
  assert.deepEqual((await w.page({ first: 3 })).nodes, [sale]);
  assert.equal((await w.read(byId, { id: refund.id })).node, null);
});

test("backfilled tenders page by processing time with a stable ID tie-breaker in either direction", async t => {
  const w = await setup(t);
  // Each import writes the sale and then the refund. Both sales predate either refund.
  for (const id of [9042, 9043]) await importShopify(w, shopifyOrder(id, {
    taxesIncluded: false, lines: [{ unit: "20.00", quantity: 1, tax: "0" }], shippingLine: { price: "5.00", tax: "0" },
    totalShipping: "5.00", totalDiscounts: "0", totalTax: "0", total: "25.00", refunds: [{ amount: "3.20" }],
  }));
  const { nodes } = await w.page({ first: 5 });
  const [sale, secondSale, refund, secondRefund] = nodes;
  assert.equal(nodes.length, 4);
  assert.deepEqual(nodes.map((node: Json) => node.amount.amount), ["25.0", "25.0", "-3.2", "-3.2"]);
  assert.equal(sale.processedAt, secondSale.processedAt);
  assert.equal(refund.processedAt, secondRefund.processedAt);
  assert.ok(sale.processedAt < refund.processedAt);
  assert.ok(sale.id < secondSale.id && refund.id < secondRefund.id);
  assert.equal(sale.order.id, refund.order.id);
  assert.equal(secondSale.order.id, secondRefund.order.id);
  for (const node of nodes) {
    assert.equal(node.amount.currencyCode, "USD");
    assert.equal(node.paymentMethod, null);
    assert.equal(node.remoteReference, null);
  }
  assert.deepEqual((await w.page({ first: 3, query: "processed_at:2025-10-10" })).nodes, [refund, secondRefund]);
  for (const reverse of [false, true]) {
    const expected = reverse ? nodes.toReversed() : nodes;
    const first = await w.page({ first: 1, reverse });
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.equal(first.pageInfo.hasPreviousPage, false);
    assert.deepEqual(first.edges, [{ cursor: first.pageInfo.endCursor, node: { id: expected[0].id } }]);
    const middle = await w.page({ first: 2, after: first.pageInfo.endCursor, reverse });
    const end = await w.page({ first: 2, after: middle.pageInfo.endCursor, reverse });
    assert.equal(end.pageInfo.hasNextPage, false);
    assert.equal(end.pageInfo.hasPreviousPage, true);
    assert.deepEqual([...first.nodes, ...middle.nodes, ...end.nodes], expected);
    const back = await w.page({ last: 2, before: end.pageInfo.startCursor, reverse });
    assert.deepEqual(back.nodes, middle.nodes);
  }
});

test("tender lists and nodes enforce the same movement, tenant, scope and order window rules", async t => {
  const w = await setup(t);
  const { orgId } = w.shop;
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  for (const [kind, status] of [["authorization", "succeeded"], ["void", "succeeded"], ["dispute", "succeeded"],
    ["refund", "pending"], ["sale", "failed"]] as const) {
    const id = randomUUID();
    await w.db.insert(paymentTransactions).values({
      orgId, id, orderId: order.id, kind, status, amountMinor: 100n, currency: "CAD",
      stripeObjectId: "pi_" + id, providerEventId: randomUUID(),
    });
    assert.equal((await w.read(byId, { id: adminGid("TenderTransaction", id) })).node, null);
  }
  const { nodes } = await w.page({ first: 10, query: "test:false" });
  assert.equal(nodes.length, 1);
  const { id } = nodes[0];
  const other = await seedShop(w.db);
  const peer = await createKey(w.db, { kind: "person", role: "owner", display: "Other", orgId: other.orgId });
  assert.deepEqual((await w.page({ first: 2 }, peer.key)).nodes, []);
  assert.equal((await w.read(byId, { id }, peer.key)).node, null);
  const install = (title: string, scopes: string[]) => withTx(w.db, async tx => {
    const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
    return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: null }, { merge: false })).token!.token;
  });
  const denied = await install("Product reader", ["read_products"]);
  assert.equal((await w.request(list, { first: 1 }, denied)).errors?.[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await w.request(byId, { id }, denied)).errors?.[0].extensions.code, "ACCESS_DENIED");
  const recent = await install("Order reader", ["read_orders"]);
  assert.deepEqual((await w.page({ first: 2 }, recent)).nodes, nodes);
  await w.t.pool.query("update base.cm__orders set created_at=now()-interval '90 days' where id=$1", [order.id]);
  assert.deepEqual((await w.page({ first: 2 }, recent)).nodes, []);
  assert.equal((await w.read(byId, { id }, recent)).node, null);
  const all = await install("Full reader", ["read_orders", "read_all_orders"]);
  assert.deepEqual((await w.page({ first: 2 }, all)).nodes, nodes);
  assert.deepEqual((await w.read(byId, { id }, all)).node, nodes[0]);
});
