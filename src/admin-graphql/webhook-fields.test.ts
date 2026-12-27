import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { webhookProbe } from "../events/shopify/contract-support.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";

const config = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false, shopDomain: "mock.example" };
const fields = "id apiVersion { handle displayName supported } metafields { namespace key } metafieldNamespaces name";

describe("WebhookSubscription nested fields", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("whfields", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await shop.dropAll(); });

  async function request(query: string, variables: Record<string, unknown>, token = ADMIN_TOKEN) {
    const res = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const result = await res.json() as { data: Record<string, any>; errors?: unknown };
    assert.equal(result.errors, undefined, JSON.stringify(result));
    return result.data;
  }
  const create = `mutation($input:WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic:PRODUCTS_CREATE, webhookSubscription:$input) {
      webhookSubscription { ${fields} } userErrors { field message }
    }
  }`;
  const update = `mutation($id:ID!, $input:WebhookSubscriptionInput!) {
    webhookSubscriptionUpdate(id:$id, webhookSubscription:$input) {
      webhookSubscription { ${fields} } userErrors { field message }
    }
  }`;

  test("exact pairs survive edits, combine with whole namespaces and narrow the delivered product", async () => {
    const probe = webhookProbe(shop, config);
    const pairs = [{ namespace: "custom", key: "color" }, { namespace: "public", key: "size" }];
    const input = { uri: "https://fields.example.com/products", metafields: [...pairs, pairs[0]], metafieldNamespaces: ["extra"] };
    const created = (await request(create, { input })).webhookSubscriptionCreate;
    assert.deepEqual(created.userErrors, []);
    const { id, apiVersion, metafields } = created.webhookSubscription;
    assert.deepEqual(apiVersion, { handle: "2026-10", displayName: "2026-10", supported: true });
    assert.deepEqual(metafields, pairs);
    const rename = (await request(update, { id, input: { name: "narrow" } })).webhookSubscriptionUpdate;
    assert.deepEqual(rename.webhookSubscription.metafields, pairs);
    const invalid = (await request(update, { id, input: { metafields: [...pairs, { namespace: "custom", key: "" }] } })).webhookSubscriptionUpdate;
    assert.ok(invalid.userErrors.length);
    const read = await request(`query($id:ID!) {
      webhookSubscription(id:$id) { ${fields} }
      webhookSubscriptions(first:10) { nodes { ${fields} } }
    }`, { id });
    assert.deepEqual(read.webhookSubscription, rename.webhookSubscription);
    assert.deepEqual(read.webhookSubscriptions.nodes, [read.webhookSubscription]);
    const filters = await request(`{
      missing: webhookSubscriptions(first:1, query:"topic:orders/create") { nodes { id } }
      count: webhookSubscriptionsCount(query:"topic:orders/create") { count }
      wrongFormat: webhookSubscriptions(first:1, format:XML) { nodes { id } }
      matching: webhookSubscriptions(first:1, format:JSON, query:"topic:products/create", sortKey:ID) { nodes { id } }
    }`, {});
    assert.deepEqual(filters.missing.nodes, []);
    assert.equal(filters.count.count, 0);
    assert.deepEqual(filters.wrongFormat.nodes, []);
    assert.deepEqual(filters.matching.nodes, [{ id }]);
    const made = await shop.ok("POST", "/products", { title: "Selected", handle: "selected-wh" }, 201);
    await shop.ok("PUT", "/metafields", { metafields: [
      ...pairs, { namespace: "custom", key: "size" }, { namespace: "public", key: "color" }, { namespace: "extra", key: "material" },
    ].map(({ namespace, key }) => ({ ownerType: "PRODUCT", ownerId: made.id, namespace, key, type: "single_line_text_field", value: namespace + "." + key })) });
    const [delivery] = (await probe.collect()).filter(x => x.url === input.uri);
    assert.equal(delivery.headers["x-shopify-api-version"], apiVersion.handle);
    assert.deepEqual(delivery.body.metafields.map((m: { value: string }) => m.value), ["custom.color", "extra.material", "public.size"]);
    const cleared = (await request(update, { id, input: { metafields: null } })).webhookSubscriptionUpdate;
    assert.deepEqual(cleared.webhookSubscription.metafields, []);
    assert.deepEqual(cleared.webhookSubscription.metafieldNamespaces, ["extra"]);
  });

  test("the installed app owns its default namespace, staff cannot select it", async () => {
    const app = await shop.ok("POST", "/apps", { title: "Selector app", kind: "custom", scopes: ["read_products"] }, 201);
    const token = (await shop.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken;
    const input = { uri: "https://app.example.com/custom", metafields: [{ key: "size" }, { namespace: "$app:stock", key: "quantity" }] };
    const created = (await request(create, { input }, token)).webhookSubscriptionCreate;
    assert.deepEqual(created.userErrors, []);
    const { id, metafields } = created.webhookSubscription;
    const root = "app--" + app.app.appId.split("/").at(-1);
    assert.deepEqual(metafields, [{ namespace: root, key: "size" }, { namespace: root + "--stock", key: "quantity" }]);
    const denied = (await request(update, { id, input: { metafields: [{ namespace: root + "0", key: "size" }] } }, token)).webhookSubscriptionUpdate;
    assert.ok(denied.userErrors.length);
    assert.equal((await request(`query($id:ID!) { webhookSubscription(id:$id) { ${fields} } }`, { id })).webhookSubscription, null);
    const shopWrite = (await request(create, { input: { ...input, metafields } })).webhookSubscriptionCreate;
    assert.ok(shopWrite.userErrors.length);
  });
});
