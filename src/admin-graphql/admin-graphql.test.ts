// End-to-end integration and real @shopify/admin-api-client contract tests for POST /admin/api/2026-10/graphql.json.
// Exercises every supported query, search filter, cursor connection, governed mutation, pending approval flow,
// money-moving threshold, auth & PII redaction, cost throttle, unsupported-field Shopify error shape, and multi-shop isolation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { and, desc, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { collectionProducts, collections, customerAddresses, customers, govPolicy, govRequests, media, orders, outbox, products, refunds, shops, variants } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { CostThrottle } from "./cost.ts";
import { adminGid } from "./gids.ts";
import { shopIdOf } from "../shop/domain.ts";

type Json = Record<string, any>;

/** Creates a real @shopify/admin-api-client pointed at a local HTTP server via customFetchApi. */
function shopifyClient(baseUrl: string, accessToken: string, extraHeaders?: Record<string, string>) {
  return createAdminApiClient({
    storeDomain: "archway-test.myshopify.com",
    apiVersion: API_VERSION,
    accessToken,
    customFetchApi: async (url, init) => {
      const target = new URL(url.toString());
      const rewritten = `${baseUrl}${target.pathname}${target.search}`;
      const headers = new Headers(init?.headers);
      if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
      return fetch(rewritten, { ...init, headers });
    },
  });
}

describe("Shopify Admin GraphQL API (2026-10)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let server: ReturnType<typeof serve>;
  let baseUrl: string;
  let ownerKey: { id: string; key: string };
  let staffKey: { id: string; key: string };
  let agentKey: { id: string; key: string };
  let agentPiiKey: { id: string; key: string };
  let restoreLog: () => void;

  let productGid: string;
  let variantAGid: string;
  let variantBGid: string;
  let inventoryItemAGid: string;
  let collectionGid: string;
  let orderId: string;
  let orderGid: string;
  let customerGid: string;
  let locationGid: string;
  const SHARED_TOKEN = "agql-shared-readonly-token";

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("agql");
    shop = await seedShop(t.db, { stockA: 25 });
    stripe = new FakeStripe();

    ownerKey = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    staffKey = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agentKey = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "OpsAgent", onBehalfOf: ownerKey.id });
    agentPiiKey = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "SupportAgent", onBehalfOf: ownerKey.id });
    await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where id = $1", [agentPiiKey.id]);

    // Seed richer fixture data: product metadata, media, a collection, a second product, and a paid order with customer & address.
    const [prod] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
    await t.db.update(products).set({
      vendor: "Archway Goods",
      productType: "Apparel",
      tags: ["cotton", "summer"],
      seoTitle: "Tee SEO",
      seoDescription: "Soft cotton tee",
    }).where(and(eq(products.orgId, shop.orgId), eq(products.id, prod.id)));
    await t.db.update(variants).set({ sku: "TEE-A", barcode: "1234567890" }).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.A.id)));
    await t.db.update(variants).set({ sku: "TEE-B" }).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.B.id)));

    await t.db.insert(media).values({
      orgId: shop.orgId, id: randomUUID(), legacyId: 5001n, imageLegacyId: 6001n, productId: prod.id,
      position: 0, kind: "image", url: "https://cdn.example.test/tee.jpg", alt: "Tee front", width: 800, height: 1000, mimeType: "image/jpeg",
    });

    const colId = randomUUID();
    await t.db.insert(collections).values({
      orgId: shop.orgId, id: colId, legacyId: 7001n, handle: "featured", title: "Featured", description: "Featured gear",
    });
    await t.db.insert(collectionProducts).values({ orgId: shop.orgId, collectionId: colId, productId: prod.id, position: 0 });

    const draftProdId = randomUUID();
    await t.db.insert(products).values({
      orgId: shop.orgId, id: draftProdId, legacyId: 101n, handle: "winter-hoodie", title: "Winter Hoodie",
      vendor: "North Co", productType: "Outerwear", tags: ["winter"], status: "draft",
    });

    const admin = adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: SHARED_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId });
    app = await createApp(t.db, fakeDeps(stripe), {
      admin,
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });

    // Place a real paid order via checkout + Stripe webhook so transactions, lines, customer, and refund path are real.
    // 3x A (20.00) + 1x B (10.00) + 5.00 shipping = 75.00 CAD, leaving plenty for both >=50.00 (L1) and <50.00 (L2) refunds.
    const co = await beginCheckout(app as never, shop, stripe, [{ variant: shop.A, quantity: 3 }, { variant: shop.B, quantity: 1 }], [], "ada@example.com");
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId,
      amountTotal: Number(co.checkout.totalMinor), email: "ada@example.com",
    }));
    assert.equal((await deliver(app as never, shop.orgId, ev)).status, 200);

    const [ord] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    orderId = ord.id;
    orderGid = adminGid("Order", ord.legacyId);

    const [cust] = await t.db.select().from(customers).where(eq(customers.orgId, shop.orgId));
    await t.db.update(customers).set({ firstName: "Ada", lastName: "Lovelace", phone: "+15550001111", tags: ["vip"] })
      .where(and(eq(customers.orgId, shop.orgId), eq(customers.id, cust.id)));
    await t.db.insert(customerAddresses).values({
      orgId: shop.orgId, id: randomUUID(), legacyId: 8001n, customerId: cust.id,
      firstName: "Ada", lastName: "Lovelace", address1: "10 Downing St", city: "London", countryCode: "GB", zip: "SW1A", isDefault: true,
    });
    customerGid = adminGid("Customer", cust.legacyId);

    productGid = adminGid("Product", prod.legacyId);
    variantAGid = shop.A.gid;
    variantBGid = shop.B.gid;
    inventoryItemAGid = adminGid("InventoryItem", 11n);
    collectionGid = adminGid("Collection", 7001n);
    locationGid = adminGid("Location", shop.locationId);

    // Start a real HTTP server so @shopify/admin-api-client runs over genuine TCP HTTP.
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    restoreLog();
    server?.close();
    await t.drop();
  });

  describe("real @shopify/admin-api-client contract queries", () => {
    test("variants, barcodes, counts, and search work through the 2026-10 client", async () => {
      const client = shopifyClient(baseUrl, ownerKey.key);
      const first = await client.request(`query {
        publicApiVersions { handle supported }
        productVariants(first: 1, query: "sku:TEE-*", sortKey: SKU) {
          nodes { id sku barcodes(first: 1) { nodes { value } } product { id } }
          pageInfo { hasNextPage endCursor }
        }
        productVariantsCount(query: "sku:TEE-*", limit: 1) { count precision }
        ranged: productVariantsCount(query: "sku:TEE-* AND id:>11") { count precision }
        higher: productVariants(query: "sku:TEE-* AND id:>11", first: 2) { nodes { sku } }
        exact: productVariantsCount(query: "barcode:1234567890", limit: 1) { count precision }
        productsCount(query: "sku:TEE-A", limit: null) { count precision }
        collectionsCount(query: "handle:featured") { count }
        ordersCount { count }
        customersCount { count }
        locationsCount { count }
      }`);
      assert.equal(first.errors, undefined, JSON.stringify(first.errors));
      const data = first.data;
      assert.deepEqual(data.publicApiVersions, [
        { handle: "2026-01", supported: true },
        { handle: "2026-04", supported: true },
        { handle: "2026-07", supported: true },
        { handle: "2026-10", supported: true },
      ]);
      const [a] = data.productVariants.nodes;
      assert.equal(a.sku, "TEE-A");
      assert.deepEqual(a.barcodes.nodes, [{ value: "1234567890" }]);
      assert.equal(data.productVariants.pageInfo.hasNextPage, true);
      assert.deepEqual(data.productVariantsCount, { count: 1, precision: "AT_LEAST" });
      assert.deepEqual(data.exact, { count: 1, precision: "EXACT" });
      assert.deepEqual(data.productsCount, data.exact);
      assert.deepEqual(data.ranged, data.exact);
      assert.deepEqual(data.higher.nodes, [{ sku: "TEE-B" }]);
      assert.equal(data.collectionsCount.count, 1);
      assert.ok(data.ordersCount.count && data.customersCount.count && data.locationsCount.count);
      const second = await client.request(`query ($id: ID!, $wrong: ID!, $after: String!) {
        productVariant(id: $id) { id sku sellingPlanGroups(first: 2) { nodes { id } } sellingPlanGroupsCount { count } }
        wrong: productVariant(id: $wrong) { id }
        productVariants(first: 1, after: $after, query: "sku:TEE-*", sortKey: SKU) { nodes { sku } pageInfo { hasNextPage } }
      }`, { variables: { id: a.id, wrong: a.product.id, after: data.productVariants.pageInfo.endCursor } });
      assert.equal(second.errors, undefined, JSON.stringify(second.errors));
      assert.equal(second.data.productVariant.sku, "TEE-A");
      assert.equal(second.data.productVariant.sellingPlanGroupsCount.count, second.data.productVariant.sellingPlanGroups.nodes.length);
      assert.equal(second.data.wrong, null);
      assert.deepEqual(second.data.productVariants.nodes, [{ sku: "TEE-B" }]);
      assert.equal(second.data.productVariants.pageInfo.hasNextPage, false);
    });

    test("shop, products, product, collections, orders, order, customers, customer, inventoryItems, inventoryLevels, locations, node", async () => {
      const client = shopifyClient(baseUrl, ownerKey.key);

      // 1. shop
      const shopRes = await client.request(`query {
        shop {
          id name email contactEmail myshopifyDomain url currencyCode ianaTimezone
          primaryDomain { id host url sslEnabled }
          currencyFormats { moneyFormat moneyWithCurrencyFormat }
          billingAddress { countryCodeV2 formatted(withCompany: false) }
        }
      }`);
      assert.equal(shopRes.errors, undefined, JSON.stringify(shopRes.errors));
      // The shop's own stable id, the one its webhooks carry (shopIdOf). Shop/1 still resolves.
      const shopGid = `gid://shopify/Shop/${shopIdOf(shop.orgId)}`;
      assert.equal(shopRes.data.shop.id, shopGid);
      const shopNodes = await client.request(`query($ids: [ID!]!) { nodes(ids: $ids) { id } }`, { variables: { ids: [shopGid, "gid://shopify/Shop/1", "gid://shopify/Shop/2"] } });
      assert.equal(shopNodes.errors, undefined, JSON.stringify(shopNodes.errors));
      assert.deepEqual(shopNodes.data.nodes, [{ id: shopGid }, { id: shopGid }, null]);
      assert.equal(shopRes.data.shop.currencyCode, "CAD");
      assert.ok(Array.isArray(shopRes.data.shop.billingAddress.formatted));
      assert.ok((shopRes.extensions?.cost?.requestedQueryCost ?? 0) >= 1);
      assert.ok((shopRes.extensions?.cost?.actualQueryCost ?? 0) >= 1);
      assert.equal(shopRes.extensions?.cost?.throttleStatus?.maximumAvailable, 2000);

      // 2. products with search query:, cursor pagination, variants, media, collections
      const prodList = await client.request(`query($first: Int, $query: String) {
        products(first: $first, query: $query) {
          edges {
            cursor
            node {
              id legacyResourceId handle title vendor productType status tags totalInventory
              seo { title description }
              variants(first: 10) {
                nodes { id sku barcode price inventoryPolicy inventoryQuantity selectedOptions { name value optionValue { id name hasVariants } } inventoryItem { id sku tracked } }
              }
              media(first: 5) {
                nodes { id alt mediaContentType status ... on MediaImage { image { url altText width height } } }
              }
              featuredMedia { id }
              collections(first: 5) { nodes { id handle title } }
              priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
            }
          }
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        }
      }`, { variables: { first: 10, query: "status:active tag:cotton vendor:\"Archway Goods\"" } });
      assert.equal(prodList.errors, undefined, JSON.stringify(prodList.errors));
      assert.equal(prodList.data.products.edges.length, 1);
      const pNode = prodList.data.products.edges[0].node;
      assert.equal(pNode.id, productGid);
      assert.equal(pNode.status, "ACTIVE");
      assert.equal(pNode.variants.nodes.length, 2);
      assert.equal(pNode.variants.nodes[0].sku, "TEE-A");
      assert.equal(pNode.media.nodes.length, 1);
      assert.equal(pNode.media.nodes[0].image.url, "https://cdn.example.test/tee.jpg");
      assert.equal(pNode.collections.nodes[0].handle, "featured");

      // Cursor pagination across the two products (page size 1)
      const page1 = await client.request(`query { products(first: 1, sortKey: ID) { edges { cursor node { id handle } } pageInfo { hasNextPage endCursor } } }`);
      assert.equal(page1.data.products.edges.length, 1);
      assert.equal(page1.data.products.pageInfo.hasNextPage, true);
      const page2 = await client.request(`query($after: String) { products(first: 1, after: $after, sortKey: ID) { edges { node { id handle } } pageInfo { hasNextPage hasPreviousPage } } }`, {
        variables: { after: page1.data.products.pageInfo.endCursor },
      });
      assert.equal(page2.data.products.edges.length, 1);
      assert.equal(page2.data.products.edges[0].node.handle, "winter-hoodie");
      assert.equal(page2.data.products.pageInfo.hasPreviousPage, true);

      const inventoryPage = (after?: string) => client.request(`query($after: String) {
        products(first: 1, after: $after, sortKey: INVENTORY_TOTAL, query: "inventory_total:>=0") {
          nodes { handle }
          pageInfo { endCursor }
        }
      }`, { variables: { after } });
      const emptyStock = await inventoryPage();
      assert.equal(emptyStock.errors, undefined, JSON.stringify(emptyStock.errors));
      assert.equal(emptyStock.data.products.nodes[0].handle, "winter-hoodie");
      const inStock = await inventoryPage(emptyStock.data.products.pageInfo.endCursor);
      assert.equal(inStock.errors, undefined, JSON.stringify(inStock.errors));
      assert.equal(inStock.data.products.nodes[0].handle, "tee");

      // Single product + productByHandle
      const oneProd = await client.request(`query($id: ID!) { product(id: $id) { id title } }`, { variables: { id: productGid } });
      assert.equal(oneProd.data.product.id, productGid);
      const byHandle = await client.request(`query { productByHandle(handle: "winter-hoodie") { id status } }`);
      assert.equal(byHandle.data.productByHandle.status, "DRAFT");

      // 3. collections + collection
      const colsRes = await client.request(`query {
        collections(first: 10, query: "handle:featured") {
          nodes { id handle title sortOrder productsCount { count precision } products(first: 5) { nodes { id } } }
        }
      }`);
      assert.equal(colsRes.errors, undefined, JSON.stringify(colsRes.errors));
      assert.equal(colsRes.data.collections.nodes.length, 1);
      assert.equal(colsRes.data.collections.nodes[0].id, collectionGid);
      assert.equal(colsRes.data.collections.nodes[0].products.nodes[0].id, productGid);

      // 4. orders + order (with lines, transactions, fulfillments, fulfillmentOrders, refunds)
      const ordersRes = await client.request(`query($id: ID!) {
        orders(first: 10, query: "financial_status:paid fulfillment_status:unshipped") {
          nodes { id name displayFinancialStatus displayFulfillmentStatus fullyPaid }
        }
        order(id: $id) {
          id legacyResourceId name email currencyCode displayFinancialStatus displayFulfillmentStatus tags note
          totalPriceSet { shopMoney { amount currencyCode } }
          subtotalPriceSet { shopMoney { amount currencyCode } }
          totalRefundedSet { shopMoney { amount currencyCode } }
          customer { id displayName defaultEmailAddress { emailAddress marketingState } }
          lineItems(first: 10) { nodes { id title sku quantity currentQuantity unfulfilledQuantity originalUnitPriceSet { shopMoney { amount } } } }
          transactions(first: 10) { id kind status gateway amountSet { shopMoney { amount currencyCode } } }
          fulfillments(first: 10) { id status }
          fulfillmentOrders(first: 5) { nodes { id status assignedLocation { name } lineItems(first: 10) { nodes { id totalQuantity remainingQuantity lineItem { id } } } } }
          refunds(first: 10) { id note totalRefundedSet { shopMoney { amount } } }
        }
      }`, { variables: { id: orderGid } });
      assert.equal(ordersRes.errors, undefined, JSON.stringify(ordersRes.errors));
      assert.equal(ordersRes.data.orders.nodes.length, 1);
      assert.equal(ordersRes.data.order.id, orderGid);
      assert.equal(ordersRes.data.order.email, "ada@example.com");
      assert.equal(ordersRes.data.order.displayFinancialStatus, "PAID");
      assert.equal(ordersRes.data.order.displayFulfillmentStatus, "UNFULFILLED");
      assert.equal(ordersRes.data.order.lineItems.nodes.length, 2);
      assert.ok(ordersRes.data.order.transactions.length >= 1);
      assert.equal(ordersRes.data.order.fulfillmentOrders.nodes.length, 1);
      assert.equal(ordersRes.data.order.fulfillmentOrders.nodes[0].lineItems.nodes.length, 2);

      // 5. customers + customer
      const custRes = await client.request(`query($id: ID!) {
        customers(first: 10, query: "tag:vip email:ada@example.com") {
          nodes { id displayName email firstName lastName tags numberOfOrders amountSpent { amount currencyCode } }
        }
        customer(id: $id) {
          id firstName lastName phone
          defaultEmailAddress { emailAddress marketingState }
          defaultPhoneNumber { phoneNumber }
          defaultAddress { id address1 city countryCodeV2 zip formatted }
          addressesV2(first: 5) { nodes { id address1 } }
          orders(first: 5) { nodes { id name } }
        }
      }`, { variables: { id: customerGid } });
      assert.equal(custRes.errors, undefined, JSON.stringify(custRes.errors));
      assert.equal(custRes.data.customers.nodes.length, 1);
      assert.equal(custRes.data.customer.defaultEmailAddress.emailAddress, "ada@example.com");
      assert.equal(custRes.data.customer.defaultAddress.city, "London");
      assert.equal(custRes.data.customer.orders.nodes[0].id, orderGid);

      // 6. inventoryItems + inventoryLevels + inventoryItem + inventoryLevel + locations + location + node + nodes
      const invRes = await client.request(`query($locId: ID!, $itemId: ID!, $colId: ID!) {
        locations(first: 5) {
          nodes { id name isActive fulfillsOnlineOrders inventoryLevels(first: 10) { nodes { id quantities(names: ["available", "on_hand", "committed"]) { name quantity } } } }
        }
        location(id: $locId) { id name }
        collection(id: $colId) { id handle }
        inventoryItem(id: $itemId) { id sku tracked }
        inventoryItems(first: 10, query: "sku:TEE-A") {
          nodes {
            id sku tracked requiresShipping
            variants(first: 1) { nodes { id sku } }
            inventoryLevel(locationId: $locId) {
              id canDeactivate
              location { id name }
              quantities(names: ["available", "on_hand", "committed", "reserved", "incoming"]) { name quantity }
            }
            inventoryLevels(first: 5) { nodes { id quantities(names: ["available"]) { name quantity } } }
          }
        }
        node(id: $itemId) { __typename id ... on InventoryItem { sku } }
        nodes(ids: [$itemId, $locId]) { __typename id }
      }`, { variables: { locId: locationGid, itemId: inventoryItemAGid, colId: collectionGid } });
      assert.equal(invRes.errors, undefined, JSON.stringify(invRes.errors));
      assert.equal(invRes.data.locations.nodes[0].id, locationGid);
      assert.equal(invRes.data.location.id, locationGid);
      assert.equal(invRes.data.collection.handle, "featured");
      assert.equal(invRes.data.inventoryItem.sku, "TEE-A");
      assert.equal(invRes.data.inventoryItems.nodes.length, 1);
      assert.equal(invRes.data.inventoryItems.nodes[0].variants.nodes[0].sku, "TEE-A");
      const level = invRes.data.inventoryItems.nodes[0].inventoryLevel;
      assert.ok(level.id.startsWith("gid://shopify/InventoryLevel/"));
      const qMap = Object.fromEntries(level.quantities.map((q: Json) => [q.name, q.quantity]));
      assert.equal(qMap.on_hand, 25);
      assert.equal(qMap.committed, 3);
      assert.equal(qMap.available, 22);
      assert.equal(invRes.data.node.__typename, "InventoryItem");
      assert.equal(invRes.data.node.sku, "TEE-A");
      assert.deepEqual(invRes.data.nodes.map((n: Json) => n.__typename), ["InventoryItem", "Location"]);

      // Direct inventoryLevel(id:) lookup using the GID returned above.
      const singleLevel = await client.request(`query($id: ID!) {
        inventoryLevel(id: $id) { id item { id } location { id } quantities(names: ["available"]) { name quantity } }
      }`, { variables: { id: level.id } });
      assert.equal(singleLevel.errors, undefined, JSON.stringify(singleLevel.errors));
      assert.equal(singleLevel.data.inventoryLevel.id, level.id);
      assert.equal(singleLevel.data.inventoryLevel.quantities[0].quantity, 22);
    });
  });

  describe("governed mutations through existing write paths", () => {
    test("refundCreate reports OUTCOME_UNKNOWN and resumes the same refund by key", async () => {
      const co = await beginCheckout(app as never, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const paymentIntent = "pi_test_agql_unknown";
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId,
        amountTotal: Number(co.checkout.totalMinor), paymentIntent,
      }));
      assert.equal((await deliver(app as never, shop.orgId, event)).status, 200);
      const [order] = await t.db.select().from(orders)
        .where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, paymentIntent)));
      const id = adminGid("Order", order.legacyId);
      const key = randomUUID();
      const refund = (idempotencyKey = key, amount = "10.00") =>
        shopifyClient(baseUrl, ownerKey.key, { "Idempotency-Key": idempotencyKey }).request(`mutation($input: RefundInput!, $key: String!) {
          refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message code } }
        }`, { variables: { key: idempotencyKey, input: {
          orderId: id, transactions: [{ orderId: id, gateway: "stripe", kind: "REFUND", amount }],
        } } });
      stripe.refundFault = "timeout_after";

      const unknown = await refund();
      assert.equal(unknown.errors, undefined, JSON.stringify(unknown.errors));
      assert.equal(unknown.data.refundCreate.refund, null);
      assert.equal(unknown.data.refundCreate.userErrors[0].code, "OUTCOME_UNKNOWN");
      assert.match(unknown.data.refundCreate.userErrors[0].message, /same Idempotency-Key/);
      const [request] = await t.db.select().from(govRequests)
        .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.idempotencyKey, key)));
      assert.equal(request.status, "outcome_unknown");

      const newRequest = await refund(randomUUID(), "5.01");
      assert.equal(newRequest.errors, undefined, JSON.stringify(newRequest.errors));
      assert.equal(newRequest.data.refundCreate.userErrors[0].code, "CONFLICT");
      assert.match(newRequest.data.refundCreate.userErrors[0].message, /500 \(minor units\) left to refund/);

      const resolved = await refund();
      assert.equal(resolved.errors, undefined, JSON.stringify(resolved.errors));
      assert.deepEqual(resolved.data.refundCreate.userErrors, []);
      const refundId = resolved.data.refundCreate.refund.id;
      assert.ok(refundId);
      const read = await shopifyClient(baseUrl, ownerKey.key).request(`query($id: ID!) {
        refund(id: $id) { id order { id } }
        fulfillment(id: $id) { id }
      }`, { variables: { id: refundId } });
      assert.equal(read.errors, undefined, JSON.stringify(read.errors));
      assert.deepEqual(read.data, { refund: { id: refundId, order: { id } }, fulfillment: null });
      assert.equal(stripe.refundCalls.filter((call) => call.params.payment_intent === paymentIntent).length, 1);
    });

    test("productCreate, productUpdate, productVariantsBulkUpdate, inventorySetQuantities, tagsAdd/tagsRemove, orderUpdate, fulfillmentCreate, refundCreate", async () => {
      const ownerClient = shopifyClient(baseUrl, ownerKey.key);
      const staffClient = shopifyClient(baseUrl, staffKey.key);

      // 1. productCreate (auto-handle, media, collectionsToJoin) -> cm.product.create + cm.product_media.set + cm.collection.update
      const created = await ownerClient.request(`mutation($product: ProductCreateInput, $media: [CreateMediaInput!]) {
        productCreate(product: $product, media: $media) {
          product { id handle title vendor status tags media(first: 5) { nodes { id alt } } collections(first: 5) { nodes { id } } }
          shop { id }
          userErrors { field message code }
        }
      }`, {
        variables: {
          product: {
            title: "Canvas Tote Bag",
            vendor: "Archway Goods",
            status: "ACTIVE",
            tags: ["bag"],
            collectionsToJoin: [collectionGid],
          },
          media: [{ originalSource: "https://cdn.example.test/tote.jpg", alt: "Tote", mediaContentType: "IMAGE" }],
        },
      });
      assert.equal(created.errors, undefined, JSON.stringify(created.errors));
      assert.deepEqual(created.data.productCreate.userErrors, []);
      const newProd = created.data.productCreate.product;
      assert.equal(newProd.handle, "canvas-tote-bag");
      assert.equal(newProd.media.nodes[0].alt, "Tote");
      assert.equal(newProd.collections.nodes[0].id, collectionGid);

      // 2. productUpdate -> cm.product.update
      const updated = await ownerClient.request(`mutation($product: ProductUpdateInput) {
        productUpdate(product: $product) {
          product { id title status }
          userErrors { field message code }
        }
      }`, { variables: { product: { id: newProd.id, title: "Heavy Canvas Tote", status: "ARCHIVED" } } });
      assert.equal(updated.errors, undefined, JSON.stringify(updated.errors));
      assert.deepEqual(updated.data.productUpdate.userErrors, []);
      assert.equal(updated.data.productUpdate.product.title, "Heavy Canvas Tote");
      assert.equal(updated.data.productUpdate.product.status, "ARCHIVED");

      // 3. productVariantsBulkUpdate: small <=10% price change succeeds for staff (level 2), >10% price change pauses for approval (level 1)!
      const smallPrice = await staffClient.request(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          productVariants { id price sku }
          userErrors { field message code }
        }
      }`, {
        variables: {
          productId: productGid,
          variants: [{ id: variantBGid, price: "10.50", inventoryItem: { sku: "TEE-B-NEW" } }], // 10.00 -> 10.50 = +5%
        },
      });
      assert.equal(smallPrice.errors, undefined, JSON.stringify(smallPrice.errors));
      assert.deepEqual(smallPrice.data.productVariantsBulkUpdate.userErrors, []);
      assert.equal(smallPrice.data.productVariantsBulkUpdate.productVariants[0].price, "10.5");
      assert.equal(smallPrice.data.productVariantsBulkUpdate.productVariants[0].sku, "TEE-B-NEW");

      // >10% price jump by staff: 10.50 -> 20.00 = +90.5% -> level 1 PENDING_APPROVAL!
      const bigPrice = await staffClient.request(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          productVariants { id price }
          userErrors { field message code }
        }
      }`, {
        variables: { productId: productGid, variants: [{ id: variantBGid, price: "20.00" }] },
      });
      assert.equal(bigPrice.errors, undefined, JSON.stringify(bigPrice.errors));
      assert.equal(bigPrice.data.productVariantsBulkUpdate.userErrors.length, 1);
      assert.equal(bigPrice.data.productVariantsBulkUpdate.userErrors[0].code, "PENDING_APPROVAL");
      assert.equal(bigPrice.extensions?.governance?.[0]?.action, "cm.price.set");
      assert.equal(bigPrice.extensions?.governance?.[0]?.level, 1);
      const priceReqId = bigPrice.extensions.governance[0].requestId;

      // Approving that governance request via existing /admin/v1 approvals route executes the price change!
      const approveRes = await app.request(`/admin/v1/orgs/${shop.orgId}/approvals/${priceReqId}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerKey.key}`, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(approveRes.status, 200);
      const checkPrice = await ownerClient.request(`query($id: ID!) { node(id: $id) { ... on ProductVariant { price } } }`, { variables: { id: variantBGid } });
      assert.equal(checkPrice.data.node.price, "20.0");

      // 4. inventorySetQuantities -> cm.inventory.adjust (including changeFromQuantity stale guard)
      const staleInv = await ownerClient.request(`mutation($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) @idempotent(key: "${randomUUID()}") {
          inventoryAdjustmentGroup { id }
          userErrors { field message code }
        }
      }`, {
        variables: {
          input: {
            reason: "correction",
            name: "on_hand",
            quantities: [{ inventoryItemId: inventoryItemAGid, locationId: locationGid, quantity: 30, changeFromQuantity: 999 }],
          },
        },
      });
      assert.equal(staleInv.data.inventorySetQuantities.userErrors[0].code, "CHANGE_FROM_QUANTITY_STALE");

      const setInv = await ownerClient.request(`mutation($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) @idempotent(key: "${randomUUID()}") {
          inventoryAdjustmentGroup {
            id reason referenceDocumentUri
            changes { delta name quantityAfterChange item { id } location { id } }
          }
          userErrors { field message code }
        }
      }`, {
        variables: {
          input: {
            reason: "correction",
            name: "on_hand",
            referenceDocumentUri: "gid://archway/Count/1",
            quantities: [{ inventoryItemId: inventoryItemAGid, locationId: locationGid, quantity: 30, changeFromQuantity: 25 }],
          },
        },
      });
      assert.equal(setInv.errors, undefined, JSON.stringify(setInv.errors));
      assert.deepEqual(setInv.data.inventorySetQuantities.userErrors, []);
      assert.equal(setInv.data.inventorySetQuantities.inventoryAdjustmentGroup.changes[0].delta, 5);
      assert.equal(setInv.data.inventorySetQuantities.inventoryAdjustmentGroup.changes[0].quantityAfterChange, 30);

      const adjustment = `mutation($key: String!, $input: InventoryAdjustQuantitiesInput!) {
        inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
          inventoryAdjustmentGroup { id createdAt changes { delta name quantityAfterChange } }
          userErrors { code field message }
        }
      }`;
      const noKey = await ownerClient.request(`mutation($input: InventoryAdjustQuantitiesInput!) {
        inventoryAdjustQuantities(input: $input) { userErrors { message } }
      }`, { variables: { input: { name: "on_hand", reason: "correction",
        changes: [{ inventoryItemId: inventoryItemAGid, locationId: locationGid, delta: 2, changeFromQuantity: 30 }] } } });
      assert.match(JSON.stringify(noKey.errors), /requires @idempotent/);
      const adjust = (key: string, delta: number, changeFromQuantity?: number) => ownerClient.request(adjustment, {
        variables: { key, input: { name: "on_hand", reason: "correction",
          changes: [{ inventoryItemId: inventoryItemAGid, locationId: locationGid, delta, changeFromQuantity }] } },
      });
      const key = randomUUID();
      const missingBalance = await adjust(key, 2);
      assert.deepEqual(missingBalance.data.inventoryAdjustQuantities.userErrors[0].field, ["input", "changes", "0", "changeFromQuantity"]);
      const increased = await adjust(key, 2, 30);
      assert.equal(increased.errors, undefined, JSON.stringify(increased.errors));
      const result = increased.data.inventoryAdjustQuantities;
      assert.deepEqual(result.userErrors, []);
      assert.equal(result.inventoryAdjustmentGroup.changes[0].quantityAfterChange, 32);
      assert.deepEqual((await adjust(key, 2, 30)).data.inventoryAdjustQuantities, result);
      assert.equal((await adjust(key, 3, 30)).data.inventoryAdjustQuantities.userErrors[0].code, "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
      assert.equal((await adjust(randomUUID(), -2, 30)).data.inventoryAdjustQuantities.userErrors[0].code, "CHANGE_FROM_QUANTITY_STALE");

      const move = (key: string, expectedDamaged: number) => ownerClient.request(`mutation($input: InventoryMoveQuantitiesInput!, $key: String!) {
        inventoryMoveQuantities(input: $input) @idempotent(key: $key) {
          inventoryAdjustmentGroup { id changes { name delta quantityAfterChange } }
          userErrors { code field message }
        }
      }`, { variables: { key, input: {
        reason: "damaged", referenceDocumentUri: "gid://archway/Count/2", changes: [{
          inventoryItemId: inventoryItemAGid, quantity: 2,
          from: { name: "available", locationId: locationGid, changeFromQuantity: null },
          to: { name: "damaged", locationId: locationGid, changeFromQuantity: expectedDamaged, ledgerDocumentUri: "gid://archway/Count/3" },
        }],
      } } });
      const stale = (await move(randomUUID(), 1)).data.inventoryMoveQuantities;
      assert.equal(stale.userErrors[0].code, "CHANGE_FROM_QUANTITY_STALE");
      const moveKey = randomUUID();
      const moved = (await move(moveKey, 0)).data.inventoryMoveQuantities;
      assert.deepEqual(moved.userErrors, []);
      assert.deepEqual(moved.inventoryAdjustmentGroup.changes.map((c: Json) => [c.name, c.delta]), [["available", -2], ["damaged", 2]]);
      assert.deepEqual((await move(moveKey, 0)).data.inventoryMoveQuantities, moved);

      // 5. tagsAdd & tagsRemove on Product, Order, and Customer -> cm.product.update, cm.order.update, cm.customer.update
      for (const targetId of [productGid, orderGid, customerGid]) {
        const added = await ownerClient.request(`mutation($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            node {
              id
              ... on Product { tags }
              ... on Order { tags }
              ... on Customer { tags }
            }
            userErrors { field message code }
          }
        }`, { variables: { id: targetId, tags: ["priority", "agql-tag"] } });
        assert.equal(added.errors, undefined, JSON.stringify(added.errors));
        assert.deepEqual(added.data.tagsAdd.userErrors, []);
        assert.ok(added.data.tagsAdd.node.tags.includes("agql-tag"));

        const removed = await ownerClient.request(`mutation($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) {
            node {
              id
              ... on Product { tags }
              ... on Order { tags }
              ... on Customer { tags }
            }
            userErrors { field message code }
          }
        }`, { variables: { id: targetId, tags: ["agql-tag"] } });
        assert.equal(removed.errors, undefined, JSON.stringify(removed.errors));
        assert.deepEqual(removed.data.tagsRemove.userErrors, []);
        assert.equal(removed.data.tagsRemove.node.tags.includes("agql-tag"), false);
      }

      // 6. orderUpdate -> cm.order.update
      const ordUpd = await ownerClient.request(`mutation($input: OrderInput!) {
        orderUpdate(input: $input) {
          order { id note tags }
          userErrors { field message code }
        }
      }`, { variables: { input: { id: orderGid, note: "Pack with care", tags: ["priority", "gift"] } } });
      assert.equal(ordUpd.errors, undefined, JSON.stringify(ordUpd.errors));
      assert.deepEqual(ordUpd.data.orderUpdate.userErrors, []);
      assert.equal(ordUpd.data.orderUpdate.order.note, "Pack with care");
      assert.deepEqual(ordUpd.data.orderUpdate.order.tags, ["priority", "gift"]);

      const mixed = await ownerClient.request(`mutation($input: OrderInput!) {
        orderUpdate(input: $input) { order { id } userErrors { field code } }
      }`, { variables: { input: { id: orderGid, note: "Partial update", poNumber: "PO-01" } } });
      assert.deepEqual(mixed.data.orderUpdate.userErrors, [{ field: ["input", "poNumber"], code: "INVALID" }]);
      const unchanged = await ownerClient.request(`query($id: ID!) { order(id: $id) { note } }`, { variables: { id: orderGid } });
      assert.equal(unchanged.data.order.note, "Pack with care");

      const statuses = await ownerClient.request(`mutation($id: ID!) {
        orderClose(input: {id: $id}) { order { closed } userErrors { code } }
        orderOpen(input: {id: $id}) { order { closed } userErrors { code } }
      }`, { variables: { id: orderGid } });
      assert.equal(statuses.errors, undefined, JSON.stringify(statuses.errors));
      assert.deepEqual(statuses.data.orderClose, { order: { closed: true }, userErrors: [] });
      assert.deepEqual(statuses.data.orderOpen, { order: { closed: false }, userErrors: [] });

      // 7. fulfillmentCreate (two-step Shopify FulfillmentOrder flow) -> cm.fulfillment.create
      const foRes = await ownerClient.request(`query($id: ID!) {
        order(id: $id) {
          fulfillmentOrders(first: 5) {
            nodes { id lineItems(first: 10) { nodes { id remainingQuantity } } }
          }
        }
      }`, { variables: { id: orderGid } });
      const fo = foRes.data.order.fulfillmentOrders.nodes[0];
      const fulRes = await ownerClient.request(`mutation($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment {
            id status displayStatus totalQuantity
            trackingInfo(first: 5) { company number url }
            fulfillmentLineItems(first: 10) { nodes { quantity lineItem { id } } }
          }
          userErrors { field message code }
        }
      }`, {
        variables: {
          fulfillment: {
            notifyCustomer: true,
            trackingInfo: { company: "UPS", number: "1Z999AA10123456784", url: "https://ups.example.test/1Z999" },
            lineItemsByFulfillmentOrder: [{
              fulfillmentOrderId: fo.id,
              fulfillmentOrderLineItems: fo.lineItems.nodes.map((l: Json) => ({ id: l.id, quantity: l.remainingQuantity })),
            }],
          },
        },
      });
      assert.equal(fulRes.errors, undefined, JSON.stringify(fulRes.errors));
      assert.deepEqual(fulRes.data.fulfillmentCreate.userErrors, []);
      assert.equal(fulRes.data.fulfillmentCreate.fulfillment.status, "SUCCESS");
      assert.equal(fulRes.data.fulfillmentCreate.fulfillment.totalQuantity, 4);
      assert.equal(fulRes.data.fulfillmentCreate.fulfillment.trackingInfo[0].company, "UPS");
      const fulfillmentId = fulRes.data.fulfillmentCreate.fulfillment.id;
      const read = await ownerClient.request(`query($id: ID!, $order: ID!) {
        fulfillment(id: $id) { id status }
        fulfillmentOrder(id: $order) { id }
        refund(id: $id) { id }
      }`, { variables: { id: fulfillmentId, order: fo.id } });
      assert.equal(read.errors, undefined, JSON.stringify(read.errors));
      assert.deepEqual(read.data, {
        fulfillment: { id: fulfillmentId, status: "SUCCESS" }, fulfillmentOrder: { id: fo.id }, refund: null,
      });

      // 8. refundCreate -> cm.payment.refund (money-moving: keeps level 2 under 50.00 and level 1 at >= 50.00!)
      // Order total is 2 * 10.00 + 1 * 25.00 + flat shipping (5.00? let's check order total). Wait: seedShop has A=2500, B=4000 -> 2*2500 + 4000 = 9000 ($90.00)!
      // First: staff refund >= $50.00 ($55.00) -> PENDING_APPROVAL (movesMoney = true, level = 1)!
      const bigRefund = await staffClient.request(`mutation($input: RefundInput!) {
        refundCreate(input: $input) @idempotent(key: "${randomUUID()}") {
          refund { id }
          order { id }
          userErrors { field message code }
        }
      }`, {
        variables: {
          input: {
            orderId: orderGid,
            note: "Large partial refund",
            transactions: [{ orderId: orderGid, gateway: "stripe", kind: "REFUND", amount: "55.00" }],
          },
        },
      });
      assert.equal(bigRefund.errors, undefined, JSON.stringify(bigRefund.errors));
      assert.equal(bigRefund.data.refundCreate.refund, null);
      assert.equal(bigRefund.data.refundCreate.userErrors[0].code, "PENDING_APPROVAL");
      assert.equal(bigRefund.extensions?.governance?.[0]?.action, "cm.payment.refund");
      assert.equal(bigRefund.extensions?.governance?.[0]?.level, 1);

      // Verify governance request recorded with movesMoney = true and status = pending.
      const [govRef] = await t.db.select().from(govRequests)
        .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, bigRefund.extensions.governance[0].requestId)));
      assert.equal(govRef.movesMoney, true);
      assert.equal(govRef.status, "pending");

      // Second: staff refund < $50.00 ($10.00) -> auto-executes at level 2 through Stripe!
      const smallRefund = await staffClient.request(`mutation($input: RefundInput!) {
        refundCreate(input: $input) @idempotent(key: "${randomUUID()}") {
          refund { id note totalRefundedSet { shopMoney { amount currencyCode } } }
          order { id displayFinancialStatus totalRefundedSet { shopMoney { amount } } }
          userErrors { field message code }
        }
      }`, {
        variables: {
          input: {
            orderId: orderGid,
            note: "Small goodwill refund",
            transactions: [{ orderId: orderGid, gateway: "stripe", kind: "REFUND", amount: "10.00" }],
          },
        },
      });
      assert.equal(smallRefund.errors, undefined, JSON.stringify(smallRefund.errors));
      assert.deepEqual(smallRefund.data.refundCreate.userErrors, []);
      assert.equal(smallRefund.data.refundCreate.refund.totalRefundedSet.shopMoney.amount, "10.0");
      assert.equal(smallRefund.data.refundCreate.order.displayFinancialStatus, "PARTIALLY_REFUNDED");

      // Approving the pending >= $50.00 refund executes it through Stripe and updates the order.
      const approveRefund = await app.request(`/admin/v1/orgs/${shop.orgId}/approvals/${govRef.id}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerKey.key}`, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(approveRefund.status, 200);

      // Read back the order's fulfillments, refunds, and transactions to confirm every nested edge resolves cleanly.
      const readBack = await ownerClient.request(`query($id: ID!) {
        order(id: $id) {
          displayFinancialStatus displayFulfillmentStatus
          totalRefundedSet { shopMoney { amount } }
          fulfillments(first: 5) { id status totalQuantity trackingInfo(first: 1) { company number } }
          refunds(first: 5) { id note totalRefundedSet { shopMoney { amount } } }
          transactions(first: 10) { id kind status }
        }
      }`, { variables: { id: orderGid } });
      assert.equal(readBack.errors, undefined, JSON.stringify(readBack.errors));
      assert.equal(readBack.data.order.displayFulfillmentStatus, "FULFILLED");
      assert.equal(readBack.data.order.totalRefundedSet.shopMoney.amount, "65.0");
      assert.equal(readBack.data.order.fulfillments.length, 1);
      assert.equal(readBack.data.order.refunds.length, 2);
      assert.ok(readBack.data.order.transactions.some((tx: Json) => tx.kind === "REFUND"));

      // Regression checks: duplicate handle maps to userErrors (not 500), empty fulfillmentOrderLineItems is rejected,
      // duplicate variant IDs in bulk update are rejected, and Idempotency-Key retries replay cleanly.
      const dupHandle = await ownerClient.request(`mutation($product: ProductCreateInput) {
        productCreate(product: $product) { product { id } shop { id } userErrors { field message code } }
      }`, { variables: { product: { title: "Dup Handle", handle: "tee" } } });
      assert.equal(dupHandle.errors, undefined);
      assert.equal(dupHandle.data.productCreate.product, null);
      assert.equal(dupHandle.data.productCreate.userErrors[0].code, "CONFLICT");

      const emptyFul = await ownerClient.request(`mutation($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field message code } }
      }`, {
        variables: {
          fulfillment: { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: [] }] },
        },
      });
      assert.equal(emptyFul.errors, undefined);
      assert.equal(emptyFul.data.fulfillmentCreate.userErrors[0].code, "INVALID");

      const dupBulk = await ownerClient.request(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) { productVariants { id } userErrors { field message code } }
      }`, { variables: { productId: productGid, variants: [{ id: variantBGid, taxable: true }, { id: variantBGid, taxable: false }] } });
      assert.equal(dupBulk.errors, undefined);
      assert.equal(dupBulk.data.productVariantsBulkUpdate.userErrors[0].code, "INVALID_INPUT");

      const idemClient = shopifyClient(baseUrl, ownerKey.key, { "idempotency-key": "agql-retry-test-1" });
      const firstCreate = await idemClient.request(`mutation($product: ProductCreateInput) {
        productCreate(product: $product) { product { id handle } shop { id } userErrors { field message code } }
      }`, { variables: { product: { title: "Idempotent Mug" } } });
      const retryCreate = await idemClient.request(`mutation($product: ProductCreateInput) {
        productCreate(product: $product) { product { id handle } shop { id } userErrors { field message code } }
      }`, { variables: { product: { title: "Idempotent Mug" } } });
      assert.deepEqual(firstCreate.data.productCreate.userErrors, []);
      assert.deepEqual(retryCreate.data.productCreate.userErrors, []);
      assert.equal(retryCreate.data.productCreate.product.id, firstCreate.data.productCreate.product.id);
      assert.equal(retryCreate.data.productCreate.product.handle, firstCreate.data.productCreate.product.handle);

      const idemOrdClient = shopifyClient(baseUrl, ownerKey.key, { "idempotency-key": "agql-retry-order-1" });
      const ord1 = await idemOrdClient.request(`mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id note } userErrors { message code } } }`, {
        variables: { input: { id: orderGid, note: "Idempotent note" } },
      });
      const ord2 = await idemOrdClient.request(`mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id note } userErrors { message code } } }`, {
        variables: { input: { id: orderGid, note: "Idempotent note" } },
      });
      assert.deepEqual(ord1.data.orderUpdate.userErrors, []);
      assert.deepEqual(ord2.data.orderUpdate.userErrors, []);
      assert.equal(ord2.data.orderUpdate.order.note, "Idempotent note");

      // Confirm EVERY mutation produced governed requests in cm__gov_requests (no second write path!).
      const allGov = await t.db.select({ action: govRequests.action }).from(govRequests).where(eq(govRequests.orgId, shop.orgId));
      const actions = new Set(allGov.map((r) => r.action));
      for (const expected of [
        "cm.product.create", "cm.product_media.set", "cm.collection.update", "cm.product.update",
        "cm.price.set", "cm.inventory.adjust", "cm.order.update", "cm.customer.update",
        "cm.fulfillment.create", "cm.payment.refund",
      ]) {
        assert.ok(actions.has(expected), `expected governed action ${expected} in ledger, saw ${[...actions].join(", ")}`);
      }

      // Confirm outbox events were queued by the existing executors.
      const events = await t.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, shop.orgId));
      const topics = new Set(events.map((e) => e.topic));
      for (const topic of ["products/create", "products/update", "inventory_levels/update", "orders/updated", "fulfillments/create", "refunds/create"]) {
        assert.ok(topics.has(topic), `expected outbox topic ${topic}`);
      }
    });
  });

  describe("auth, PII guard, unsupported fields, API version, governance deny, cost throttle, multi-shop", () => {
    test("rejects missing/bad X-Shopify-Access-Token with Shopify 401 shape and wrong API version with 404", async () => {
      const noAuth = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(noAuth.status, 401);
      assert.match((await noAuth.json() as Json).errors, /Invalid API key or access token/);

      const badAuth = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": "cmk_bad" },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(badAuth.status, 401);

      const oldVer = await app.request("/admin/api/2025-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(oldVer.status, 404);
      assert.equal((await oldVer.json() as Json).errors[0].extensions.code, "UNSUPPORTED_API_VERSION");
    });

    test("shared read-only token reads queries but is refused on mutations", async () => {
      const client = shopifyClient(baseUrl, SHARED_TOKEN);
      const read = await client.request("{ shop { name } }");
      assert.equal(read.errors, undefined);
      assert.ok(read.data.shop.name);

      const write = await client.request(`mutation($input: OrderInput!) {
        orderUpdate(input: $input) { order { id } userErrors { field message code } }
      }`, { variables: { input: { id: orderGid, note: "denied" } } });
      assert.equal(write.data.orderUpdate.order, null);
      assert.equal(write.data.orderUpdate.userErrors[0].code, "GOVERNANCE_DENIED");
    });

    test("credentials without customer PII access redact personal data and block email search", async () => {
      const orderNote = "Sample packing note";
      const customerNote = "Sample account note";
      const refundNote = "Sample refund note";
      await t.db.update(orders).set({ note: orderNote }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, orderId)));
      await t.db.update(customers).set({ note: customerNote }).where(eq(customers.orgId, shop.orgId));
      await t.db.insert(refunds).values({ orgId: shop.orgId, id: randomUUID(), orderId, status: "pending", reason: refundNote, amountMinor: 100n });
      await t.db.update(shops).set({ email: "shop@example.test", address: { address1: "1 Sample St" } }).where(eq(shops.orgId, shop.orgId));

      const graphql = (key: string, query: string, variables: Json) => app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": key },
        body: JSON.stringify({ query, variables }),
      });
      const orderFields = `id note instructions: note email phone shippingAddress { address1 } billingAddress { address1 } refunds { memo: note }`;
      const res = await graphql(agentKey.key, `query($cid: ID!, $oid: ID!) {
        customer(id: $cid) {
          id note email firstName lastName phone displayName defaultEmailAddress { emailAddress }
          addresses(first: 5) { address1 }
          addressesV2(first: 5) { nodes { address1 } pageInfo { hasNextPage } }
        }
        order(id: $oid) { ${orderFields} }
        byEmail: customers(first: 5, query: "email:ada@example.com") { nodes { id } }
      }`, { cid: customerGid, oid: orderGid });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-archway-pii"), "redacted");
      const body = await res.json() as Json;
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      assert.equal(body.data.customer.email, null);
      assert.equal(body.data.customer.firstName, null);
      assert.equal(body.data.customer.displayName, "");
      assert.equal(body.data.customer.defaultEmailAddress, null);
      assert.deepEqual(body.data.customer.addresses, []);
      assert.deepEqual(body.data.customer.addressesV2, { nodes: [], pageInfo: { hasNextPage: false } });
      assert.equal(body.data.order.email, null);
      assert.equal(body.data.order.shippingAddress, null);
      assert.deepEqual(body.data.byEmail.nodes, [], "agent without customer_pii cannot use email filter as an oracle");

      const appAdmin = (path: string, input: Json) => app.request(`/admin/v1/orgs/${shop.orgId}/apps${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey.key}` },
        body: JSON.stringify(input),
      });
      const created = await appAdmin("", { title: "Read orders", kind: "custom", scopes: ["read_orders"] });
      assert.equal(created.status, 201);
      const { app: createdApp } = await created.json() as Json;
      const installed = await appAdmin(`/${createdApp.id}/install`, {});
      assert.equal(installed.status, 200);
      const { accessToken } = await installed.json() as Json;
      const byApp = await graphql(accessToken, `query($oid: ID!, $cid: ID!) {
        order(id: $oid) { ${orderFields} }
        customer(id: $cid) { note }
        shop { id email contactEmail billingAddress { address1 formatted } }
      }`, { oid: orderGid, cid: customerGid });
      assert.equal(byApp.status, 200);
      assert.equal(byApp.headers.get("x-archway-pii"), "redacted");
      const appBody = await byApp.json() as Json;
      assert.deepEqual(appBody.errors.map(({ path, extensions }: Json) => [path, extensions.code]), [[["customer"], "ACCESS_DENIED"]]);
      assert.equal(appBody.data.customer, null);
      assert.equal(appBody.data.order.id, orderGid);
      assert.ok(appBody.data.shop.id);
      const byCredential = [body.data.order, appBody.data.order];
      assert.deepEqual(byCredential.map((order) => order.note), [null, null]);
      for (const order of byCredential) {
        assert.equal(order.instructions, null);
        assert.ok(order.refunds.length);
        assert.ok(order.refunds.every(({ memo }: Json) => memo === null));
      }
      assert.equal(body.data.customer.note, null);
      // The shop's own email and address are not a customer's: an app without customer scope reads them as an owner does.
      assert.deepEqual([appBody.data.shop.email, appBody.data.shop.contactEmail, appBody.data.shop.billingAddress.address1], ["shop@example.test", "shop@example.test", "1 Sample St"]);
      assert.deepEqual(appBody.data.shop.billingAddress.formatted, ["Test shop", "1 Sample St", "CA"]);

      // Agent WITH customer_pii scope sees personal data cleanly.
      const allowed = await (await graphql(agentPiiKey.key, `query($cid: ID!, $oid: ID!) {
        customer(id: $cid) { email firstName note defaultEmailAddress { emailAddress } }
        order(id: $oid) { note refunds { note } }
      }`, { cid: customerGid, oid: orderGid })).json() as Json;
      assert.equal(allowed.data.customer.email, "ada@example.com");
      assert.equal(allowed.data.customer.firstName, "Ada");
      assert.equal(allowed.data.customer.note, customerNote);
      assert.equal(allowed.data.order.note, orderNote);
      assert.ok(allowed.data.order.refunds.some(({ note }: Json) => note === refundNote));
    });

    test("unsupported fields return Shopify's undefinedField error shape", async () => {
      const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
        body: JSON.stringify({ query: "{ shop { noSuchField } }" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json() as Json;
      assert.equal(body.errors.length, 1);
      assert.equal(body.errors[0].message, "Field 'noSuchField' doesn't exist on type 'Shop'");
      assert.deepEqual(body.errors[0].path, ["query", "shop", "noSuchField"]);
      assert.deepEqual(body.errors[0].extensions, { code: "undefinedField", typeName: "Shop", fieldName: "noSuchField" });

      // Pruned root query (themes) also returns Shopify's undefinedField shape.
      const pruned = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
        body: JSON.stringify({ query: "{ themes(first: 1) { nodes { id } } }" }),
      });
      const prunedBody = await pruned.json() as Json;
      assert.equal(prunedBody.errors[0].extensions.code, "undefinedField");
      assert.equal(prunedBody.errors[0].extensions.typeName, "QueryRoot");
      assert.equal(prunedBody.errors[0].extensions.fieldName, "themes");
    });

    test("level 0 policy denies writes with GOVERNANCE_DENIED and X-Archway-Approval forces approval", async () => {
      await t.db.insert(govPolicy).values({ orgId: shop.orgId, rules: { "cm.order.update": { level: 0 } } }).onConflictDoUpdate({
        target: govPolicy.orgId, set: { rules: { "cm.order.update": { level: 0 } } },
      });
      try {
        const denied = await shopifyClient(baseUrl, ownerKey.key).request(`mutation($input: OrderInput!) {
          orderUpdate(input: $input) { order { id } userErrors { field message code } }
        }`, { variables: { input: { id: orderGid, note: "blocked" } } });
        assert.equal(denied.data.orderUpdate.userErrors[0].code, "GOVERNANCE_DENIED");
      } finally {
        await t.db.delete(govPolicy).where(eq(govPolicy.orgId, shop.orgId));
      }

      // X-Archway-Approval: required forces pending approval even for owner on level 2 productCreate.
      const forced = await shopifyClient(baseUrl, ownerKey.key, { "x-archway-approval": "required" }).request(`mutation {
        productCreate(product: { title: "Held Product" }) { product { id } shop { id } userErrors { field message code } }
      }`);
      assert.equal(forced.data.productCreate.product, null);
      assert.equal(forced.data.productCreate.userErrors[0].code, "PENDING_APPROVAL");
    });

    test("cost-based rate limiter returns extensions.cost and throttles with Shopify THROTTLED shape", async () => {
      let now = 10_000;
      const smallThrottle = new CostThrottle({ maximumAvailable: 25, restoreRate: 10, maxSingleQueryCost: 20, now: () => now });
      const throttledApp = await createApp(t.db, fakeDeps(stripe), {
        admin: adminDepsFromEnv({}),
        outbox: outboxDepsFromEnv({}),
        email: emailDepsFromEnv({}),
        adminGraphql: { throttle: smallThrottle },
      });
      const call = async (query: string) => {
        const res = await throttledApp.request(`/admin/api/${API_VERSION}/graphql.json`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
          body: JSON.stringify({ query }),
        });
        return (await res.json()) as Json;
      };

      // Exceeding single-query max (20): products(first: 20) costs 2 + 20 = 22 > 20 -> MAX_COST_EXCEEDED
      const tooExpensive = await call("{ products(first: 20) { nodes { id } } }");
      assert.equal(tooExpensive.errors[0].extensions.code, "MAX_COST_EXCEEDED");
      assert.equal(tooExpensive.extensions.cost.actualQueryCost, null);

      // Consume 15 (10 + 5? products(first: 10) requests 12, actual 4 -> bucket 25 - 4 = 21).
      const ok1 = await call("{ products(first: 10) { nodes { id } } }");
      assert.equal(ok1.errors, undefined);
      assert.equal(ok1.extensions.cost.requestedQueryCost, 12);
      assert.ok(ok1.extensions.cost.actualQueryCost < ok1.extensions.cost.requestedQueryCost, "unused cost is refunded");

      // Drain bucket with two mutations (actual cost >= 11 each).
      const m1 = await call(`mutation { orderUpdate(input: { id: "${orderGid}", note: "a" }) { order { id } userErrors { message } } }`);
      assert.equal(m1.errors, undefined);
      const throttled = await call(`mutation { orderUpdate(input: { id: "${orderGid}", note: "b" }) { order { id } userErrors { message } } }`);
      assert.equal(throttled.errors[0].extensions.code, "THROTTLED");
      assert.equal(throttled.errors[0].message, "Throttled");
      assert.equal(throttled.extensions.cost.actualQueryCost, null);

      // Advance 2 seconds (+20 restored) -> succeeds again.
      now += 2000;
      const recovered = await call(`mutation { orderUpdate(input: { id: "${orderGid}", note: "c" }) { order { id } userErrors { message } } }`);
      assert.equal(recovered.errors, undefined);
    });

    test("multi-shop createShopApp isolates shops by X-Shopify-Access-Token", async () => {
      const other = await seedShop(t.db, { stockA: 5 });
      await t.db.update(shops).set({ name: "Other Secret Shop" }).where(eq(shops.orgId, other.orgId));
      const otherKey = await createKey(t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other Owner" });
      const multi = await createShopApp(t.db);

      const resA = await multi.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
        body: JSON.stringify({ query: `query($oid: ID!) { shop { name } order(id: $oid) { id } }`, variables: { oid: orderGid } }),
      });
      assert.equal(resA.status, 200);
      const bodyA = await resA.json() as Json;
      assert.notEqual(bodyA.data.shop.name, "Other Secret Shop");
      assert.equal(bodyA.data.order.id, orderGid);

      const resB = await multi.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": otherKey.key },
        body: JSON.stringify({ query: `query($oid: ID!) { shop { name } order(id: $oid) { id } }`, variables: { oid: orderGid } }),
      });
      assert.equal(resB.status, 200);
      const bodyB = await resB.json() as Json;
      assert.equal(bodyB.data.shop.name, "Other Secret Shop");
      assert.equal(bodyB.data.order, null, "Shop B cannot see Shop A's order GID");

      const unauth = await multi.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      assert.equal(unauth.status, 401);
      assert.match((await unauth.json() as Json).errors, /Invalid API key or access token/);
    });
  });

  test("inventorySetQuantities compares against the committed count after waiting for the stock lock", async () => {
    const writer = await t.pool.connect();
    const where = [shop.orgId, shop.A.id];
    let request: Promise<Response> | undefined;
    try {
      await writer.query("begin");
      const { rows: [stock] } = await writer.query(`update base.cm__inventory_levels
        set on_hand = on_hand + 1 where org_id = $1 and variant_id = $2 returning on_hand`, where);
      const { rows: [{ pid }] } = await writer.query("select pg_backend_pid() as pid");
      request = Promise.resolve(app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": ownerKey.key },
        body: JSON.stringify({
          query: `mutation($input: InventorySetQuantitiesInput!) {
            inventorySetQuantities(input: $input) @idempotent(key: "${randomUUID()}") { inventoryAdjustmentGroup { id } userErrors { field code } }
          }`,
          variables: { input: { reason: "correction", name: "on_hand", quantities: [{
            inventoryItemId: inventoryItemAGid, locationId: locationGid, quantity: stock.on_hand + 4, changeFromQuantity: stock.on_hand - 1,
          }] } },
        }),
      }));
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i++) {
        const { rows } = await t.pool.query(`select 1 from pg_stat_activity
          where datname = current_database() and $1 = any(pg_blocking_pids(pid))`, [pid]);
        blocked = rows.length > 0;
        if (!blocked) await delay(25);
      }
      assert.ok(blocked, "the request reached the locked inventory row");
      await writer.query("commit");
      const response = await request;
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json() as Json).data.inventorySetQuantities, {
        inventoryAdjustmentGroup: null,
        userErrors: [{ field: ["input", "quantities", "0", "changeFromQuantity"], code: "CHANGE_FROM_QUANTITY_STALE" }],
      });
      const { rows: [after] } = await t.pool.query("select on_hand from base.cm__inventory_levels where org_id = $1 and variant_id = $2", where);
      assert.equal(after.on_hand, stock.on_hand);
    } finally {
      await writer.query("rollback");
      writer.release();
      await request;
    }
  });

  test("search pages stay ordered across 70,000 orders", async (testContext) => {
    await t.pool.query(`
      insert into base.cm__orders (
        org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor,
        financial_status, placed_at, stripe_checkout_session_id, display_name, tags
      )
      select $1, gen_random_uuid(), n, n, 'CAD', 0, 0, 0, 'paid',
        '2026-01-01T00:00:00Z'::timestamptz + (case when n % 3 = 0 then 100 else 900 end) * interval '1 microsecond',
        'bulk-session-' || n, 'Bulk order ' || n,
        case when n % 2 = 0 then array['blocked'] else '{}' end
      from generate_series(100000, 169999) n`, [shop.orgId]);

    const client = shopifyClient(baseUrl, ownerKey.key);
    const page = async (variables: Record<string, unknown>) => {
      const result = await client.request(`query($first: Int, $last: Int, $after: String, $before: String, $reverse: Boolean, $filter: String) {
        orders(first: $first, last: $last, after: $after, before: $before, reverse: $reverse, sortKey: PROCESSED_AT, query: $filter) {
          nodes { legacyResourceId }
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        }
      }`, { variables });
      assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      const { nodes, pageInfo } = result.data.orders;
      return { ids: nodes.map((node: { legacyResourceId: string }) => Number(node.legacyResourceId)), ...pageInfo };
    };

    const start = performance.now();
    const unfiltered = await page({ first: 3 });
    const filter = 'name:"Bulk order"* AND (status:open OR status:closed) AND -tag:blocked';
    const first = await page({ first: 3, filter });
    const elapsed = performance.now() - start;
    assert.deepEqual(unfiltered.ids, [100000, 100001, 100002]);
    assert.deepEqual(first.ids, [100001, 100003, 100005]);
    assert.ok(elapsed < 2_000, `first pages took ${Math.round(elapsed)} ms`);
    testContext.diagnostic(`unfiltered and filtered first pages took ${Math.round(elapsed)} ms total`);
    assert.equal(first.hasNextPage, true);
    assert.equal(first.hasPreviousPage, false);

    const second = await page({ first: 3, after: first.endCursor, filter });
    assert.deepEqual(second.ids, [100007, 100009, 100011]);
    assert.equal(second.hasPreviousPage, true);
    const backward = await page({ last: 2, before: second.startCursor, filter });
    assert.deepEqual(backward.ids, [100003, 100005]);
    assert.equal(backward.hasPreviousPage, true);
    assert.equal(backward.hasNextPage, true);
    assert.deepEqual((await page({ first: 2, reverse: true, filter })).ids, [169999, 169997]);
  });
});
