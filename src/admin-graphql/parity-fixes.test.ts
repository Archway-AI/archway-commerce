import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { collections, draftOrders, fulfillmentOrders, locations } from "../db/schema.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { API_VERSION } from "../http/api-version.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

const WEBHOOK_CONFIG: EventsConfig = {
  key: "test-webhook-key-not-a-secret",
  allowInsecure: false,
  inline: false,
};

describe("Admin GraphQL Shopify 2026-10 parity regressions", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("agql_parity_fixes", { events: WEBHOOK_CONFIG });
  });
  after(async () => {
    await settleWebhookDeliveries();
    await w.done();
  });

  async function post(query: string, variables: Json = {}, opts: { key?: string; token?: string } = {}): Promise<Json> {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": opts.token ?? ADMIN_TOKEN,
        ...(opts.key ? { "idempotency-key": opts.key } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  }

  async function gql(query: string, variables: Json = {}, opts: { key?: string; token?: string } = {}): Promise<Json> {
    const body = await post(query, variables, opts);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  test("productCreate and productUpdate replay collectionsToJoin/collectionsToLeave idempotently and deduplicate IDs", async () => {
    const makeCollection = async (title: string, handle: string) => {
      const created = (await gql(`mutation($c: CollectionCreateInput!) {
        collectionCreate(collection: $c) { collection { id handle title } userErrors { field message } }
      }`, { c: { title, handle } })).collectionCreate;
      assert.deepEqual(created.userErrors, []);
      return created.collection.id as string;
    };

    const colA = await makeCollection("Alpha Set", "alpha-set");
    const colB = await makeCollection("Beta Set", "beta-set");

    const createDoc = `mutation($product: ProductCreateInput!) {
      productCreate(product: $product) {
        product { id collections(first: 10) { nodes { id } } }
        userErrors { field message code }
      }
    }`;
    const createKey = `prod-create-cols-${randomUUID()}`;
    const createVars = { product: { title: "Mug", collectionsToJoin: [colA, colA, colB] } };
    const created1 = (await gql(createDoc, createVars, { key: createKey })).productCreate;
    assert.deepEqual(created1.userErrors, []);
    assert.deepEqual(created1.product.collections.nodes.map((n: Json) => n.id).sort(), [colA, colB].sort());

    // Exact replay with the same Idempotency-Key must not hit stale col.version conflicts.
    const created2 = (await gql(createDoc, createVars, { key: createKey })).productCreate;
    assert.deepEqual(created2.userErrors, []);
    assert.equal(created2.product.id, created1.product.id);
    assert.deepEqual(created2.product.collections.nodes.map((n: Json) => n.id).sort(), [colA, colB].sort());

    const colC = await makeCollection("Gamma Set", "gamma-set");
    const updateDoc = `mutation($product: ProductUpdateInput!) {
      productUpdate(product: $product) {
        product { id title collections(first: 10) { nodes { id } } }
        userErrors { field message code }
      }
    }`;
    const updateKey = `prod-update-cols-${randomUUID()}`;
    const updateVars = {
      product: {
        id: created1.product.id,
        title: "Mug Updated",
        collectionsToJoin: [colC, colC],
        collectionsToLeave: [colA, colA],
      },
    };
    const updated1 = (await gql(updateDoc, updateVars, { key: updateKey })).productUpdate;
    assert.deepEqual(updated1.userErrors, []);
    assert.deepEqual(updated1.product.collections.nodes.map((n: Json) => n.id).sort(), [colB, colC].sort());

    const updated2 = (await gql(updateDoc, updateVars, { key: updateKey })).productUpdate;
    assert.deepEqual(updated2.userErrors, []);
    assert.equal(updated2.product.title, "Mug Updated");
    assert.deepEqual(updated2.product.collections.nodes.map((n: Json) => n.id).sort(), [colB, colC].sort());
  });

  test("productCreate without productOptions seeds a Default Title variant that updates cleanly and replaces with new options", async () => {
    const created = (await gql(`mutation($product: ProductCreateInput!) {
      productCreate(product: $product) {
        product {
          id hasOnlyDefaultVariant
          options { name values }
          variants(first: 10) { nodes { id title price selectedOptions { name value } } }
        }
        userErrors { field message code }
      }
    }`, { product: { title: "Coffee Mug" } })).productCreate;
    assert.deepEqual(created.userErrors, []);
    assert.equal(created.product.hasOnlyDefaultVariant, true);
    assert.equal(created.product.variants.nodes.length, 1);
    const defaultVariant = created.product.variants.nodes[0];
    assert.equal(defaultVariant.title, "Default Title");
    assert.equal(defaultVariant.price, "0.0");

    // Standard Shopify flow: price the default variant via productVariantsBulkUpdate.
    const priced = (await gql(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price }
        userErrors { field message code }
      }
    }`, {
      productId: created.product.id,
      variants: [{ id: defaultVariant.id, price: "14.50" }],
    })).productVariantsBulkUpdate;
    assert.deepEqual(priced.userErrors, []);
    assert.equal(priced.productVariants[0].price, "14.5");

    // Replacing the synthetic standalone variant with real option names removes the synthetic Title option.
    const replaced = (await gql(`mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: REMOVE_STANDALONE_VARIANT) {
        product {
          hasOnlyDefaultVariant
          options { name values }
        }
        productVariants { id title price selectedOptions { name value } }
        userErrors { field message code }
      }
    }`, {
      productId: created.product.id,
      variants: [
        { price: "16.00", optionValues: [{ optionName: "Size", name: "Small" }, { optionName: "Color", name: "Cream" }] },
        { price: "18.00", optionValues: [{ optionName: "Size", name: "Large" }, { optionName: "Color", name: "Slate" }] },
      ],
    })).productVariantsBulkCreate;
    assert.deepEqual(replaced.userErrors, []);
    assert.equal(replaced.product.hasOnlyDefaultVariant, false);
    assert.deepEqual(replaced.product.options.map((o: Json) => o.name), ["Size", "Color"]);
    assert.equal(replaced.productVariants.length, 2);
    assert.deepEqual(replaced.productVariants[0].selectedOptions, [
      { name: "Size", value: "Small" },
      { name: "Color", value: "Cream" },
    ]);
  });

  test("draftOrderComplete supports paymentPending true and false, idempotency replay, conflict rejection, and app scopes", async () => {
    const createDraft = async (email: string) => {
      const res = (await gql(`mutation($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder { id legacyResourceId status }
          userErrors { field message }
        }
      }`, {
        input: {
          email,
          lineItems: [{ variantId: w.shop.B.gid, quantity: 1 }],
        },
      })).draftOrderCreate;
      assert.deepEqual(res.userErrors, []);
      return res.draftOrder as { id: string; legacyResourceId: string; status: string };
    };

    const completeDoc = `mutation($id: ID!, $paymentPending: Boolean) {
      draftOrderComplete(id: $id, paymentPending: $paymentPending) {
        draftOrder {
          id status completedAt
          order { id displayFinancialStatus }
        }
        userErrors { field message }
      }
    }`;

    // 1. paymentPending: true + exact Idempotency-Key replay.
    const draftPending = await createDraft("pending-draft@example.com");
    const pendingKey = `draft-complete-pending-${randomUUID()}`;
    const completed1 = (await gql(completeDoc, { id: draftPending.id, paymentPending: true }, { key: pendingKey })).draftOrderComplete;
    assert.deepEqual(completed1.userErrors, []);
    assert.equal(completed1.draftOrder.status, "COMPLETED");
    assert.ok(completed1.draftOrder.completedAt);
    assert.ok(completed1.draftOrder.order?.id);
    assert.equal(completed1.draftOrder.order.displayFinancialStatus, "PENDING");

    const completedReplay = (await gql(completeDoc, { id: draftPending.id, paymentPending: true }, { key: pendingKey })).draftOrderComplete;
    assert.deepEqual(completedReplay, completed1);

    // Same Idempotency-Key with conflicting paymentPending is rejected instead of silently replaying.
    const conflict = (await gql(completeDoc, { id: draftPending.id, paymentPending: false }, { key: pendingKey })).draftOrderComplete;
    assert.equal(conflict.draftOrder, null);
    assert.ok(conflict.userErrors.length >= 1);

    // 2. paymentPending: false (default) completes through Stripe checkout session creation.
    const draftStripe = await createDraft("stripe-draft@example.com");
    const completedStripe = (await gql(completeDoc, { id: draftStripe.id })).draftOrderComplete;
    assert.deepEqual(completedStripe.userErrors, []);
    assert.equal(completedStripe.draftOrder.status, "COMPLETED");
    assert.ok(completedStripe.draftOrder.order?.id);
    const [storedDraft] = await w.db.select().from(draftOrders).where(and(
      eq(draftOrders.orgId, w.shop.orgId),
      eq(draftOrders.legacyId, BigInt(draftStripe.legacyResourceId)),
    ));
    assert.ok(storedDraft?.paymentUrl, "paymentPending: false records a Stripe payment URL");

    // 3. Missing draft returns userErrors.
    const missing = (await gql(completeDoc, { id: "gid://shopify/DraftOrder/999999999" })).draftOrderComplete;
    assert.equal(missing.draftOrder, null);
    assert.deepEqual(missing.userErrors[0].field, ["id"]);

    // 4. App scope enforcement: read_draft_orders denied, write_draft_orders allowed.
    const readOnlyApp = await w.ok("POST", "/apps", {
      title: "Draft Reader", kind: "custom", scopes: ["read_draft_orders"],
    }, 201);
    const readOnlyToken = (await w.ok("POST", `/apps/${readOnlyApp.app.id}/install`, {})).accessToken as string;
    const draftForApp = await createDraft("app-draft@example.com");
    const denied = await post(completeDoc, { id: draftForApp.id, paymentPending: true }, { token: readOnlyToken });
    assert.ok(denied.errors?.some((e: Json) => e.extensions?.code === "ACCESS_DENIED"), JSON.stringify(denied));

    // App with write_draft_orders passes the scope check and hits level-1 governance approval (not ACCESS_DENIED).
    const writeApp = await w.ok("POST", "/apps", {
      title: "Draft Writer", kind: "custom", scopes: ["read_draft_orders", "write_draft_orders", "read_orders"],
    }, 201);
    const writeToken = (await w.ok("POST", `/apps/${writeApp.app.id}/install`, {})).accessToken as string;
    const allowed = (await gql(completeDoc, { id: draftForApp.id, paymentPending: true }, { token: writeToken })).draftOrderComplete;
    assert.equal(allowed.draftOrder, null);
    assert.match(allowed.userErrors[0]?.message ?? "", /PENDING_APPROVAL/);
  });

  test("webhookSubscriptionDelete replays idempotently after deletion for both shop and app owners", async () => {
    const createSub = `mutation($topic: WebhookSubscriptionTopic!, $url: String!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $url }) {
        webhookSubscription { id }
        userErrors { field message }
      }
    }`;
    const deleteSub = `mutation($id: ID!) {
      webhookSubscriptionDelete(id: $id) {
        deletedWebhookSubscriptionId
        userErrors { field message }
      }
    }`;

    // Staff/shop webhook delete + Idempotency-Key replay.
    const staffCreated = (await gql(createSub, { topic: "PRODUCTS_UPDATE", url: "https://hooks.example.test/staff-del" })).webhookSubscriptionCreate;
    assert.deepEqual(staffCreated.userErrors, []);
    const staffSubId = staffCreated.webhookSubscription.id as string;
    const staffKey = `wh-del-staff-${randomUUID()}`;
    const staffDel1 = (await gql(deleteSub, { id: staffSubId }, { key: staffKey })).webhookSubscriptionDelete;
    assert.deepEqual(staffDel1, { deletedWebhookSubscriptionId: staffSubId, userErrors: [] });
    const staffDel2 = (await gql(deleteSub, { id: staffSubId }, { key: staffKey })).webhookSubscriptionDelete;
    assert.deepEqual(staffDel2, { deletedWebhookSubscriptionId: staffSubId, userErrors: [] });

    // App-owned webhook delete + Idempotency-Key replay (must not leak to staff or return NOT_FOUND on retry).
    const app = await w.ok("POST", "/apps", {
      title: "Webhook App", kind: "custom", scopes: ["read_products"],
    }, 201);
    const appToken = (await w.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken as string;
    const appCreated = (await gql(createSub, { topic: "PRODUCTS_UPDATE", url: "https://hooks.example.test/app-del" }, { token: appToken })).webhookSubscriptionCreate;
    assert.deepEqual(appCreated.userErrors, []);
    const appSubId = appCreated.webhookSubscription.id as string;
    const appKey = `wh-del-app-${randomUUID()}`;
    const appDel1 = (await gql(deleteSub, { id: appSubId }, { token: appToken, key: appKey })).webhookSubscriptionDelete;
    assert.deepEqual(appDel1, { deletedWebhookSubscriptionId: appSubId, userErrors: [] });
    const appDel2 = (await gql(deleteSub, { id: appSubId }, { token: appToken, key: appKey })).webhookSubscriptionDelete;
    assert.deepEqual(appDel2, { deletedWebhookSubscriptionId: appSubId, userErrors: [] });
  });

  test("fulfillmentCreate rejects fulfillment orders spanning distinct locations instead of dropping secondary locations", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const secondLocId = randomUUIDv7();
    await w.db.insert(locations).values({
      orgId: w.shop.orgId,
      id: secondLocId,
      name: "East Warehouse",
    });

    const [existingFo] = await w.db.select().from(fulfillmentOrders).where(and(
      eq(fulfillmentOrders.orgId, w.shop.orgId),
      eq(fulfillmentOrders.orderId, order.id),
    ));
    assert.ok(existingFo, "placed order creates a default location fulfillment order");

    const fo2Id = randomUUIDv7();
    const fo2Legacy = 880002n;
    await w.db.insert(fulfillmentOrders).values({
      orgId: w.shop.orgId, id: fo2Id, legacyId: fo2Legacy, orderId: order.id, locationId: secondLocId, status: "open",
    });

    const res = (await gql(`mutation($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { id }
        userErrors { field message code }
      }
    }`, {
      fulfillment: {
        lineItemsByFulfillmentOrder: [
          { fulfillmentOrderId: adminGid("FulfillmentOrder", existingFo.legacyId) },
          { fulfillmentOrderId: adminGid("FulfillmentOrder", fo2Legacy) },
        ],
      },
    })).fulfillmentCreate;

    assert.equal(res.fulfillment, null);
    assert.equal(res.userErrors.length, 1);
    assert.equal(res.userErrors[0].code, "INVALID");
    assert.deepEqual(res.userErrors[0].field, ["fulfillment", "lineItemsByFulfillmentOrder", "1"]);

    const countRows = await w.t.pool.query(
      "select count(*)::int as n from base.cm__fulfillments where org_id = $1 and order_id = $2",
      [w.shop.orgId, order.id],
    );
    assert.equal(countRows.rows[0].n, 0);
  });

  test("explicit null on unsupported optional fields succeeds in orderUpdate, customer, and collection mutations while non-null values still fail", async () => {
    // 1. orderUpdate
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const orderGid = adminGid("Order", order.legacyId);
    const updatedOrder = (await gql(`mutation($input: OrderInput!) {
      orderUpdate(input: $input) {
        order { id note }
        userErrors { field message }
      }
    }`, {
      input: {
        id: orderGid,
        note: "Null optional fields accepted",
        poNumber: null,
        email: null,
        customAttributes: null,
        metafields: null,
      },
    })).orderUpdate;
    assert.deepEqual(updatedOrder.userErrors, []);
    assert.equal(updatedOrder.order.note, "Null optional fields accepted");

    const rejectedOrder = (await gql(`mutation($input: OrderInput!) {
      orderUpdate(input: $input) {
        order { id }
        userErrors { field message }
      }
    }`, {
      input: { id: orderGid, poNumber: "PO-123" },
    })).orderUpdate;
    assert.equal(rejectedOrder.order, null);
    assert.deepEqual(rejectedOrder.userErrors[0].field, ["input", "poNumber"]);

    // 2. customerCreate and customerUpdate
    const createdCustomer = (await gql(`mutation($input: CustomerInput!) {
      customerCreate(input: $input) {
        customer { id email firstName }
        userErrors { field message }
      }
    }`, {
      input: {
        email: "nullable-client@example.com",
        firstName: "Nora",
        metafields: null,
        emailMarketingConsent: null,
        multipassIdentifier: null,
      },
    })).customerCreate;
    assert.deepEqual(createdCustomer.userErrors, []);
    assert.equal(createdCustomer.customer.firstName, "Nora");

    const updatedCustomer = (await gql(`mutation($input: CustomerInput!) {
      customerUpdate(input: $input) {
        customer { id lastName }
        userErrors { field message }
      }
    }`, {
      input: {
        id: createdCustomer.customer.id,
        lastName: "Nullsafe",
        metafields: null,
        multipassIdentifier: null,
      },
    })).customerUpdate;
    assert.deepEqual(updatedCustomer.userErrors, []);
    assert.equal(updatedCustomer.customer.lastName, "Nullsafe");

    const rejectedCustomer = (await gql(`mutation($input: CustomerInput!) {
      customerUpdate(input: $input) {
        customer { id }
        userErrors { field message }
      }
    }`, {
      input: {
        id: createdCustomer.customer.id,
        multipassIdentifier: "mp-123",
      },
    })).customerUpdate;
    assert.equal(rejectedCustomer.customer, null);
    assert.deepEqual(rejectedCustomer.userErrors[0].field, ["input", "multipassIdentifier"]);

    // 3. collectionCreate and collectionUpdate
    const createdCollection = (await gql(`mutation($collection: CollectionCreateInput!) {
      collectionCreate(collection: $collection) {
        collection { id title handle }
        userErrors { field message }
      }
    }`, {
      collection: {
        title: "Nullable Collection",
        handle: null,
        sortOrder: null,
        templateSuffix: null,
        metafields: null,
      },
    })).collectionCreate;
    assert.deepEqual(createdCollection.userErrors, []);
    assert.equal(createdCollection.collection.handle, "nullable-collection");

    const updatedCollection = (await gql(`mutation($collection: CollectionUpdateInput!) {
      collectionUpdate(collection: $collection) {
        collection { id title }
        userErrors { field message }
      }
    }`, {
      collection: {
        id: createdCollection.collection.id,
        title: "Nullable Collection Updated",
        redirectNewHandle: null,
        sortOrder: null,
        templateSuffix: null,
        metafields: null,
      },
    })).collectionUpdate;
    assert.deepEqual(updatedCollection.userErrors, []);
    assert.equal(updatedCollection.collection.title, "Nullable Collection Updated");

    const rejectedCollection = (await gql(`mutation($collection: CollectionUpdateInput!) {
      collectionUpdate(collection: $collection) {
        collection { id }
        userErrors { field message }
      }
    }`, {
      collection: {
        id: createdCollection.collection.id,
        redirectNewHandle: true,
      },
    })).collectionUpdate;
    assert.equal(rejectedCollection.collection, null);
    assert.deepEqual(rejectedCollection.userErrors[0].field, ["collection", "redirectNewHandle"]);
  });

  test("collectionCreate auto-suffixes omitted handles, pins handles on replay, and still rejects explicit duplicate handles", async () => {
    const createCol = `mutation($collection: CollectionCreateInput!) {
      collectionCreate(collection: $collection) {
        collection { id handle title }
        userErrors { field message }
      }
    }`;

    const c1 = (await gql(createCol, { collection: { title: "Summer" } })).collectionCreate;
    assert.deepEqual(c1.userErrors, []);
    assert.equal(c1.collection.handle, "summer");

    const key2 = `col-summer-2-${randomUUID()}`;
    const c2First = (await gql(createCol, { collection: { title: "Summer" } }, { key: key2 })).collectionCreate;
    assert.deepEqual(c2First.userErrors, []);
    assert.equal(c2First.collection.handle, "summer-1");

    // Replaying with the same Idempotency-Key must return summer-1, not allocate summer-2.
    const c2Replay = (await gql(createCol, { collection: { title: "Summer" } }, { key: key2 })).collectionCreate;
    assert.deepEqual(c2Replay, c2First);

    const c3 = (await gql(createCol, { collection: { title: "Summer" } })).collectionCreate;
    assert.deepEqual(c3.userErrors, []);
    assert.equal(c3.collection.handle, "summer-2");

    // Explicit duplicate handle still fails with conflict.
    const dup = (await gql(createCol, { collection: { title: "Summer Copy", handle: "summer" } })).collectionCreate;
    assert.equal(dup.collection, null);
    assert.ok(dup.userErrors.length >= 1);

    const matching = await w.db.select({ handle: collections.handle }).from(collections)
      .where(and(eq(collections.orgId, w.shop.orgId), eq(collections.title, "Summer")));
    assert.deepEqual(matching.map((r) => r.handle).sort(), ["summer", "summer-1", "summer-2"]);
  });
});
