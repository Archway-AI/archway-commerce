// Contract test runner for the Shopify Admin GraphQL subset using real @shopify/admin-api-client code.
// Exercises Shopify's documented Admin GraphQL 2026-10 operations against a real HTTP server for every supported
// query and mutation, plus unsupported-field Shopify error shape, auth rejection, pending approval, and cost throttle.
//
// Usage:
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_agql pnpm conformance:admin-graphql
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../src/admin/routes.ts";
import { adminGid } from "../../src/admin-graphql/gids.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../../src/checkout/test-support.ts";
import { collectionProducts, collections, customerAddresses, customers, fulfillmentOrders, media, metafieldDefinitions, orders, outbox, products, shopCounters, variants } from "../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../src/email/config.ts";
import { createKey } from "../../src/governance/keys.ts";
import { API_VERSION } from "../../src/http/api-version.ts";
import { setLogSink } from "../../src/ops/log.ts";
import { createApp } from "../../src/server.ts";
import { outboxDepsFromEnv } from "../../src/webhooks/outbox.ts";
import { tierOneChecks } from "./tier-one.ts";

type Json = Record<string, any>;

function makeClient(baseUrl: string, accessToken: string) {
  return createAdminApiClient({
    storeDomain: "contract-store.myshopify.com",
    apiVersion: API_VERSION,
    accessToken,
    customFetchApi: async (url, init) => {
      const target = new URL(url.toString());
      return fetch(`${baseUrl}${target.pathname}${target.search}`, init);
    },
  });
}

const restoreLog = setLogSink(() => {});
const t = await testDatabase("agql_contract");
let server: ReturnType<typeof serve> | undefined;
let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`${name.padEnd(42)} PASS`);
  } catch (err) {
    failed++;
    console.log(`${name.padEnd(42)} FAIL  ${err instanceof Error ? err.message : String(err)}`);
  }
}

try {
  const shop = await seedShop(t.db, { stockA: 20 });
  const stripe = new FakeStripe();
  const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Contract Owner" });
  const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Contract Staff" });

  const [prod] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
  await t.db.update(products).set({ vendor: "Archway", productType: "Shirts", tags: ["featured"] })
    .where(and(eq(products.orgId, shop.orgId), eq(products.id, prod.id)));
  await t.db.update(variants).set({ sku: "CONTRACT-A" }).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.A.id)));
  await t.db.insert(media).values({
    orgId: shop.orgId, id: randomUUID(), legacyId: 9001n, imageLegacyId: 9101n, productId: prod.id,
    position: 0, kind: "image", url: "https://cdn.example.test/contract.jpg", alt: "Contract Tee", width: 640, height: 640, mimeType: "image/jpeg",
  });
  const colId = randomUUID();
  await t.db.insert(collections).values({ orgId: shop.orgId, id: colId, legacyId: 9201n, handle: "contract-col", title: "Contract Collection" });
  await t.db.insert(collectionProducts).values({ orgId: shop.orgId, collectionId: colId, productId: prod.id, position: 0 });

  // Hold only the cost clock still during a request. A slow database must not refill its bucket between reserve and finish.
  let costClock = 0;
  const app = await createApp(t.db, fakeDeps(stripe), {
    adminGraphql: { cost: { now: () => costClock } },
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "contract-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "contract-store.myshopify.com", inline: false },
  });

  const co = await beginCheckout(app as never, shop, stripe, [{ variant: shop.A, quantity: 3 }], [], "buyer@example.com");
  const ev = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId,
    amountTotal: Number(co.checkout.totalMinor), email: "buyer@example.com",
  }));
  assert.equal((await deliver(app as never, shop.orgId, ev)).status, 200);

  const [ord] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
  const [cust] = await t.db.select().from(customers).where(eq(customers.orgId, shop.orgId));
  await t.db.update(customers).set({ firstName: "Grace", lastName: "Hopper", tags: ["pioneer"] })
    .where(and(eq(customers.orgId, shop.orgId), eq(customers.id, cust.id)));
  await t.db.insert(customerAddresses).values({
    orgId: shop.orgId, id: randomUUID(), legacyId: 9301n, customerId: cust.id,
    address1: "1 Main St", city: "New York", countryCode: "US", zip: "10001", isDefault: true,
  });

  const productGid = adminGid("Product", prod.legacyId);
  const variantAGid = shop.A.gid;
  const variantBGid = shop.B.gid;
  const itemAGid = adminGid("InventoryItem", 11n);
  const collectionGid = adminGid("Collection", 9201n);
  const orderGid = adminGid("Order", ord.legacyId);
  const customerGid = adminGid("Customer", cust.legacyId);
  const locationGid = adminGid("Location", shop.locationId);

  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = makeClient(baseUrl, owner.key);
  const staffClient = makeClient(baseUrl, staff.key);

  // Apps: a custom app's access token, scopes and Shopify's ACCESS_DENIED answer (docs/apps.md lists where Archway departs from Shopify).
  const appToken = async (scopes: string[]) => {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${baseUrl}/admin/v1/orgs/${shop.orgId}${path}`, { method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.ok(res.status < 300, `${path} ${res.status}`);
      return (await res.json()) as Json;
    };
    const made = await post("/apps", { title: "Contract app", kind: "custom", scopes });
    return (await post(`/apps/${made.app.id}/install`, {})).accessToken as string;
  };

  let createdProductGid = "";
  let fulfillmentOrderGid = "";
  let fulfillmentOrderLineId = "";
  let inventoryLevelGidValue = "";

  await check("query shop", async () => {
    const r = await client.request("{ shop { id name currencyCode primaryDomain { host } } }");
    assert.equal(r.errors, undefined);
    assert.match(r.data.shop.id, /^gid:\/\/shopify\/Shop\/[1-9]\d*$/, "the shop's own stable id (shopIdOf), the one its webhooks carry");
    assert.ok(r.extensions?.cost?.throttleStatus?.maximumAvailable === 2000);
  });

  await check("query products + search + nested", async () => {
    const r = await client.request(`query {
      products(first: 5, query: "status:active tag:featured") {
        edges { cursor node { id title variants(first: 5) { nodes { id sku price } } media(first: 5) { nodes { id ... on MediaImage { image { url } } } } collections(first: 5) { nodes { id } } } }
        pageInfo { hasNextPage endCursor }
      }
    }`);
    assert.equal(r.errors, undefined);
    assert.equal(r.data.products.edges[0].node.id, productGid);
    assert.equal(r.data.products.edges[0].node.media.nodes[0].image.url, "https://cdn.example.test/contract.jpg");
  });

  await check("query product + productByHandle", async () => {
    const r = await client.request(`query($id: ID!) { product(id: $id) { id handle } productByHandle(handle: "tee") { id } }`, { variables: { id: productGid } });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.product.id, productGid);
    assert.equal(r.data.productByHandle.id, productGid);
  });

  await check("query collections + collection", async () => {
    const r = await client.request(`query($id: ID!) { collections(first: 5, query: "handle:contract-col") { nodes { id title } } collection(id: $id) { id products(first: 5) { nodes { id } } } }`, { variables: { id: collectionGid } });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.collections.nodes[0].id, collectionGid);
    assert.equal(r.data.collection.products.nodes[0].id, productGid);
  });

  await check("query orders + order (lines/tx/fo)", async () => {
    const r = await client.request(`query($id: ID!) {
      orders(first: 5, query: "financial_status:paid") { nodes { id name displayFinancialStatus } }
      order(id: $id) {
        id name totalPriceSet { shopMoney { amount currencyCode } }
        lineItems(first: 5) { nodes { id title quantity } }
        transactions(first: 5) { id kind status }
        fulfillments(first: 5) { id }
        fulfillmentOrders(first: 5) { nodes { id lineItems(first: 5) { nodes { id remainingQuantity } } } }
        refunds(first: 5) { id }
      }
    }`, { variables: { id: orderGid } });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.orders.nodes[0].id, orderGid);
    assert.equal(r.data.order.lineItems.nodes.length, 1);
    assert.ok(r.data.order.transactions.length >= 1);
    fulfillmentOrderGid = r.data.order.fulfillmentOrders.nodes[0].id;
    fulfillmentOrderLineId = r.data.order.fulfillmentOrders.nodes[0].lineItems.nodes[0].id;
  });

  await check("query customers + customer", async () => {
    const r = await client.request(`query($id: ID!) {
      customers(first: 5, query: "tag:pioneer") { nodes { id displayName } }
      customer(id: $id) { id firstName lastName defaultEmailAddress { emailAddress } defaultAddress { city } }
    }`, { variables: { id: customerGid } });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.customers.nodes[0].id, customerGid);
    assert.equal(r.data.customer.defaultEmailAddress.emailAddress, "buyer@example.com");
  });

  await check("query inventoryItems/Item/Levels + locations/Location + node/nodes", async () => {
    const r = await client.request(`query($locId: ID!, $itemId: ID!) {
      locations(first: 5) { nodes { id name } }
      location(id: $locId) { id name isActive }
      inventoryItem(id: $itemId) { id sku tracked }
      inventoryItems(first: 5, query: "sku:CONTRACT-A") {
        nodes { id sku inventoryLevel(locationId: $locId) { id quantities(names: ["available", "on_hand"]) { name quantity } } inventoryLevels(first: 5) { nodes { id } } }
      }
      node(id: $itemId) { __typename id ... on InventoryItem { sku } }
      nodes(ids: [$itemId, $locId]) { __typename id }
    }`, { variables: { locId: locationGid, itemId: itemAGid } });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.location.id, locationGid);
    assert.equal(r.data.inventoryItem.sku, "CONTRACT-A");
    assert.equal(r.data.node.__typename, "InventoryItem");
    assert.deepEqual(r.data.nodes.map((n: Json) => n.__typename), ["InventoryItem", "Location"]);
    inventoryLevelGidValue = r.data.inventoryItems.nodes[0].inventoryLevel.id;
    const lv = await client.request(`query($id: ID!) { inventoryLevel(id: $id) { id } }`, { variables: { id: inventoryLevelGidValue } });
    assert.equal(lv.data.inventoryLevel.id, inventoryLevelGidValue);
  });

  await check("mutation productCreate", async () => {
    const r = await client.request(`mutation($product: ProductCreateInput) {
      productCreate(product: $product) { product { id handle title } shop { id } userErrors { field message code } }
    }`, { variables: { product: { title: "Contract Jacket", status: "ACTIVE" } } });
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.productCreate.userErrors, []);
    createdProductGid = r.data.productCreate.product.id;
  });

  await check("mutation productUpdate", async () => {
    const r = await client.request(`mutation($product: ProductUpdateInput) {
      productUpdate(product: $product) { product { id title } userErrors { field message code } }
    }`, { variables: { product: { id: createdProductGid, title: "Contract Rain Jacket" } } });
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.productUpdate.userErrors, []);
    assert.equal(r.data.productUpdate.product.title, "Contract Rain Jacket");
  });

  await check("mutation productVariantsBulkUpdate", async () => {
    const r = await client.request(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price sku }
        userErrors { field message code }
      }
    }`, { variables: { productId: productGid, variants: [{ id: variantBGid, price: "10.50", inventoryItem: { sku: "CONTRACT-B" } }] } });
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.productVariantsBulkUpdate.userErrors, []);
    assert.equal(r.data.productVariantsBulkUpdate.productVariants[0].price, "10.5");
  });

  await check("mutation inventorySetQuantities", async () => {
    const r = await client.request(`mutation($input: InventorySetQuantitiesInput!) {
      inventorySetQuantities(input: $input) @idempotent(key: "${randomUUID()}") {
        inventoryAdjustmentGroup { reason changes { delta quantityAfterChange } }
        userErrors { field message code }
      }
    }`, {
      variables: {
        input: {
          reason: "correction",
          name: "on_hand",
          quantities: [{ inventoryItemId: itemAGid, locationId: locationGid, quantity: 25, changeFromQuantity: null }],
        },
      },
    });
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.inventorySetQuantities.userErrors, []);
    assert.equal(r.data.inventorySetQuantities.inventoryAdjustmentGroup.changes[0].quantityAfterChange, 25);
  });

  await check("mutations tagsAdd + tagsRemove", async () => {
    const add = await client.request(`mutation($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) { node { id ... on Product { tags } } userErrors { field message code } }
    }`, { variables: { id: productGid, tags: ["contract-tag"] } });
    assert.deepEqual(add.data.tagsAdd.userErrors, []);
    assert.ok(add.data.tagsAdd.node.tags.includes("contract-tag"));

    const rem = await client.request(`mutation($id: ID!, $tags: [String!]!) {
      tagsRemove(id: $id, tags: $tags) { node { id ... on Product { tags } } userErrors { field message code } }
    }`, { variables: { id: productGid, tags: ["contract-tag"] } });
    assert.deepEqual(rem.data.tagsRemove.userErrors, []);
    assert.equal(rem.data.tagsRemove.node.tags.includes("contract-tag"), false);
  });

  await check("mutation orderUpdate", async () => {
    const r = await client.request(`mutation($input: OrderInput!) {
      orderUpdate(input: $input) { order { id note tags } userErrors { field message code } }
    }`, { variables: { input: { id: orderGid, note: "Contract note", tags: ["rush"] } } });
    assert.deepEqual(r.data.orderUpdate.userErrors, []);
    assert.equal(r.data.orderUpdate.order.note, "Contract note");
  });

  const foreign = await seedShop(t.db, { stockA: 3 });
  await t.db.update(shopCounters).set({ nextLegacyId: 900000n }).where(eq(shopCounters.orgId, foreign.orgId));
  const foreignOwner = await createKey(t.db, {
    orgId: foreign.orgId, kind: "person", role: "owner", display: "Other Contract Owner",
  });
  const otherCheckout = await beginCheckout(app as never, foreign, stripe, [{ variant: foreign.A, quantity: 1 }], [], "other-buyer@example.com");
  assert.equal((await deliver(app as never, foreign.orgId, stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: otherCheckout.checkout.id, orgId: foreign.orgId, sessionId: otherCheckout.sessionId,
    amountTotal: Number(otherCheckout.checkout.totalMinor), email: "other-buyer@example.com",
  })))).status, 200);
  const [foreignCustomer] = await t.db.select().from(customers).where(eq(customers.orgId, foreign.orgId));
  const [foreignProduct] = await t.db.select().from(products).where(eq(products.orgId, foreign.orgId));
  const [foreignFulfillment] = await t.db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orgId, foreign.orgId));
  const foreignCollectionId = randomUUID();
  await t.db.insert(collections).values({
    orgId: foreign.orgId, id: foreignCollectionId, legacyId: 9202n, handle: "other-collection", title: "Other Collection",
  });

  const writer = makeClient(baseUrl, await appToken(["write_customers", "write_products", "write_discounts", "write_merchant_managed_fulfillment_orders", "read_orders"]));
  const reader = makeClient(baseUrl, await appToken(["read_customers", "read_products", "read_discounts", "read_merchant_managed_fulfillment_orders", "read_orders"]));
  await t.db.insert(metafieldDefinitions).values({
    orgId: shop.orgId, id: randomUUID(), legacyId: 9401n,
    ownerType: "PRODUCT", namespace: "custom", key: "units", name: "Units", type: "number_integer",
  });
  await tierOneChecks(check, {
    owner: client, writer, reader, foreignOwner: makeClient(baseUrl, foreignOwner.key),
    ids: {
      customer: customerGid, collection: collectionGid, product: productGid, order: orderGid,
      fulfillmentOrder: fulfillmentOrderGid, fulfillmentOrderLine: fulfillmentOrderLineId,
    },
    foreign: {
      customer: adminGid("Customer", foreignCustomer.id),
      collection: adminGid("Collection", foreignCollectionId),
      product: adminGid("Product", foreignProduct.id),
      fulfillmentOrder: adminGid("FulfillmentOrder", foreignFulfillment.id),
    },
    countTopic: async (topic) => (await t.db.select({ id: outbox.id }).from(outbox)
      .where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, topic)))).length,
  });

  await check("mutation fulfillmentCreate", async () => {
    const r = await client.request(`mutation($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { id status totalQuantity trackingInfo(first: 1) { company number } }
        userErrors { field message code }
      }
    }`, {
      variables: {
        fulfillment: {
          trackingInfo: { company: "FedEx", number: "794644790138" },
          lineItemsByFulfillmentOrder: [{
            fulfillmentOrderId: fulfillmentOrderGid,
            fulfillmentOrderLineItems: [{ id: fulfillmentOrderLineId, quantity: 3 }],
          }],
        },
      },
    });
    assert.deepEqual(r.data.fulfillmentCreate.userErrors, []);
    assert.equal(r.data.fulfillmentCreate.fulfillment.status, "SUCCESS");
    assert.equal(r.data.fulfillmentCreate.fulfillment.totalQuantity, 3);
  });

  await check("mutation refundCreate (L2 exec + L1 pending)", async () => {
    const pending = await staffClient.request(`mutation($input: RefundInput!) {
      refundCreate(input: $input) @idempotent(key: "${randomUUID()}") { refund { id } userErrors { field message code } }
    }`, {
      variables: {
        input: {
          orderId: orderGid,
          note: "Over threshold",
          transactions: [{ orderId: orderGid, gateway: "stripe", kind: "REFUND", amount: "55.00" }],
        },
      },
    });
    assert.equal(pending.data.refundCreate.refund, null);
    assert.equal(pending.data.refundCreate.userErrors[0].code, "PENDING_APPROVAL");

    const ok = await staffClient.request(`mutation($input: RefundInput!) {
      refundCreate(input: $input) @idempotent(key: "${randomUUID()}") {
        refund { id totalRefundedSet { shopMoney { amount } } }
        order { id displayFinancialStatus }
        userErrors { field message code }
      }
    }`, {
      variables: {
        input: {
          orderId: orderGid,
          note: "Under threshold",
          transactions: [{ orderId: orderGid, gateway: "stripe", kind: "REFUND", amount: "10.00" }],
        },
      },
    });
    assert.deepEqual(ok.data.refundCreate.userErrors, []);
    assert.equal(ok.data.refundCreate.refund.totalRefundedSet.shopMoney.amount, "10.0");
  });

  await check("unsupported field Shopify error shape", async () => {
    const res = await fetch(`${baseUrl}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": owner.key },
      body: JSON.stringify({ query: "{ shop { unsupportedField } }" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Json;
    assert.equal(body.errors[0].message, "Field 'unsupportedField' doesn't exist on type 'Shop'");
    assert.deepEqual(body.errors[0].path, ["query", "shop", "unsupportedField"]);
    assert.deepEqual(body.errors[0].extensions, { code: "undefinedField", typeName: "Shop", fieldName: "unsupportedField" });
  });

  await check("cost extension tracks requested/actual/bucket", async () => {
    costClock += 20_000; // 100 points per second restores a full 2,000-point bucket.
    const r = await client.request("{ products(first: 20) { nodes { id title } } }");
    assert.equal(r.errors, undefined);
    const cost = r.extensions?.cost;
    assert.ok(cost && cost.requestedQueryCost === 22, `expected requestedQueryCost 22, got ${JSON.stringify(cost)}`);
    assert.ok(cost.actualQueryCost != null && cost.actualQueryCost < cost.requestedQueryCost, `expected actual < requested, got ${JSON.stringify(cost)}`);
    assert.equal(cost.throttleStatus?.maximumAvailable, 2000);
    assert.equal(cost.throttleStatus?.restoreRate, 100);
    assert.ok(cost.actualQueryCost > 0);
    assert.equal(cost.throttleStatus?.currentlyAvailable, 2000 - cost.actualQueryCost);
  });

  await check("invalid token rejected with 401", async () => {
    const res = await fetch(`${baseUrl}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": "cmk_invalid" },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    });
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as Json).errors, /Invalid API key or access token/);
  });

  await check("app token: currentAppInstallation lists the granted scopes", async () => {
    const r = await makeClient(baseUrl, await appToken(["read_products"])).request("{ currentAppInstallation { accessScopes { handle } app { title } } products(first: 1) { nodes { id } } }");
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.currentAppInstallation.accessScopes, [{ handle: "read_products" }]);
    assert.ok(r.data.products.nodes.length > 0);
  });

  await check("app token: a missing scope is Shopify's ACCESS_DENIED error", async () => {
    const res = await fetch(`${baseUrl}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": await appToken(["read_products"]) },
      body: JSON.stringify({ query: "{ orders(first: 1) { nodes { id } } }" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Json;
    assert.equal(body.errors[0].message, "Access denied for orders field. Required access: `read_orders` access scope.");
    assert.deepEqual(body.errors[0].extensions, { code: "ACCESS_DENIED", documentation: "https://shopify.dev/api/usage/access-scopes", requiredAccess: "`read_orders` access scope." });
    assert.deepEqual(body.errors[0].path, ["orders"]);
  });

  await check("app token: a write needs its write scope", async () => {
    const r = await fetch(`${baseUrl}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": await appToken(["read_products"]) },
      body: JSON.stringify({ query: `mutation { productUpdate(product: { id: "${productGid}", title: "x" }) { product { id } userErrors { message } } }` }),
    });
    const body = (await r.json()) as Json;
    assert.equal(body.errors[0].extensions.code, "ACCESS_DENIED");
    assert.match(body.errors[0].message, /write_products/);
  });

  await check("app token: refused outside the Admin API (/admin/v1)", async () => {
    const res = await fetch(`${baseUrl}/admin/v1/me`, { headers: { authorization: `Bearer ${await appToken(["read_products"])}` } });
    assert.equal(res.status, 401);
  });

  await check("webhook subscriptions: create, update (uri, filter, name), list, read and delete", async () => {
    const made = await client.request(`mutation { webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription: { uri: "https://app.example.com/hook", format: JSON, includeFields: ["id"] }) { webhookSubscription { id topic uri filter name } userErrors { field message } } }`);
    assert.deepEqual(made.data.webhookSubscriptionCreate.userErrors, []);
    const id = made.data.webhookSubscriptionCreate.webhookSubscription.id;
    const updated = await client.request(`mutation($id: ID!) { webhookSubscriptionUpdate(id: $id, webhookSubscription: { uri: "https://app.example.com/hook2", filter: "title:A*", includeFields: ["id", "title"], name: "sync" }) { webhookSubscription { id topic uri filter name includeFields } userErrors { field message } } }`, { variables: { id } });
    assert.deepEqual(updated.data.webhookSubscriptionUpdate.userErrors, []);
    assert.deepEqual(updated.data.webhookSubscriptionUpdate.webhookSubscription, { id, topic: "PRODUCTS_UPDATE", uri: "https://app.example.com/hook2", filter: "title:A*", name: "sync", includeFields: ["id", "title"] });
    const bad = await client.request(`mutation($id: ID!) { webhookSubscriptionUpdate(id: $id, webhookSubscription: { filter: "(title:A" }) { userErrors { field message } } }`, { variables: { id } });
    assert.equal(bad.data.webhookSubscriptionUpdate.userErrors[0].field.join("."), "webhookSubscription.filter");
    const list = await client.request(`{ webhookSubscriptions(first: 5, topics: [PRODUCTS_UPDATE]) { nodes { id uri } } webhookSubscription(id: "${id}") { id } }`);
    assert.deepEqual(list.data.webhookSubscriptions.nodes, [{ id, uri: "https://app.example.com/hook2" }]);
    assert.equal(list.data.webhookSubscription.id, id);
    const gone = await client.request(`mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } } }`, { variables: { id } });
    assert.equal(gone.data.webhookSubscriptionDelete.deletedWebhookSubscriptionId, id);
  });

  void variantAGid;
} finally {
  restoreLog();
  server?.close();
  await t.drop();
}

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} Admin GraphQL contract checks (@shopify/admin-api-client, ${API_VERSION})`);
process.exit(failed ? 1 : 0);
