// The REST Admin webhook routes and webhookSubscriptionUpdate: the same subscriptions as the GraphQL ones, in Shopify's REST shape and error shape.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import type { EventsConfig } from "../events/webhooks.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };

describe("REST /admin/api/2026-10/webhooks", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("whkr", { events: config }); });
  after(async () => { await s.dropAll(); });

  const rest = async (method: string, path: string, body?: unknown, token: string | null = ADMIN_TOKEN) => {
    const res = await s.app.request(`/admin/api/2026-10${path}`, {
      method, headers: { ...(token ? { "x-shopify-access-token": token } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const graphql = async (query: string) => {
    const res = await s.app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ query }) });
    return (await res.json()) as Json;
  };
  let id: number;

  test("without a token the answer is Shopify's 401", async () => {
    const res = await rest("GET", "/webhooks.json", undefined, null);
    assert.equal(res.status, 401);
    assert.match(res.json.errors, /Invalid API key or access token/);
  });

  test("create answers 201 with Shopify's webhook shape, numeric id and the topic's docs name", async () => {
    const res = await rest("POST", "/webhooks.json", { webhook: { topic: "orders/create", address: "https://app.example.com/o", format: "json", fields: ["id", "name"], metafield_namespaces: ["custom"] } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const w = res.json.webhook;
    id = w.id;
    assert.equal(typeof id, "number");
    assert.deepEqual(Object.keys(w).sort(), ["address", "admin_graphql_api_id", "api_version", "created_at", "fields", "format", "id", "metafield_namespaces", "personal_data", "topic", "updated_at"], "Shopify's keys, and Archway's personal_data, which a reader who may read personal data sees");
    assert.equal(w.topic, "orders/create");
    assert.equal(w.format, "json");
    assert.equal(w.api_version, "2026-10");
    assert.deepEqual(w.fields, ["id", "name"]);
    assert.equal(w.admin_graphql_api_id, `gid://shopify/WebhookSubscription/${id}`);
  });

  test("the same subscription shows in GraphQL, and one made in GraphQL shows in REST", async () => {
    const seen = await graphql("{ webhookSubscriptions(first: 10) { nodes { legacyResourceId topic uri } } }");
    assert.ok(seen.data.webhookSubscriptions.nodes.some((n: Json) => n.legacyResourceId === String(id) && n.topic === "ORDERS_CREATE"), JSON.stringify(seen));
    const made = await graphql('mutation { webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription: { uri: "https://app.example.com/p", format: JSON }) { webhookSubscription { legacyResourceId } userErrors { message } } }');
    const other = Number(made.data.webhookSubscriptionCreate.webhookSubscription.legacyResourceId);
    const list = await rest("GET", "/webhooks.json");
    assert.deepEqual(list.json.webhooks.map((w: Json) => w.id).sort(), [id, other].sort());
    assert.equal((await rest("GET", "/webhooks/count.json")).json.count, 2);
    assert.equal((await rest("GET", "/webhooks/count.json?topic=products/update")).json.count, 1);
    assert.deepEqual((await rest("GET", "/webhooks.json?address=https://app.example.com/p")).json.webhooks.map((w: Json) => w.id), [other]);
  });

  test("read, update and delete by id", async () => {
    assert.equal((await rest("GET", `/webhooks/${id}.json`)).json.webhook.address, "https://app.example.com/o");
    const up = await rest("PUT", `/webhooks/${id}.json`, { webhook: { address: "https://app.example.com/o2", fields: ["id"] } });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    assert.equal(up.json.webhook.address, "https://app.example.com/o2");
    assert.deepEqual(up.json.webhook.fields, ["id"]);
    assert.equal(up.json.webhook.topic, "orders/create", "the topic does not change");
    const gql = await graphql(`mutation { webhookSubscriptionUpdate(id: "gid://shopify/WebhookSubscription/${id}", webhookSubscription: { uri: "https://app.example.com/o3", filter: "id:*", includeFields: ["id"] }) { webhookSubscription { uri filter } userErrors { field message } } }`);
    assert.deepEqual(gql.data.webhookSubscriptionUpdate.userErrors, [], JSON.stringify(gql));
    assert.equal(gql.data.webhookSubscriptionUpdate.webhookSubscription.filter, "id:*");
    assert.equal((await rest("DELETE", `/webhooks/${id}.json`)).status, 200);
    assert.equal((await rest("GET", `/webhooks/${id}.json`)).status, 404);
    assert.equal((await rest("DELETE", `/webhooks/${id}.json`)).status, 404);
  });

  test("a bad request is Shopify's 422 with the messages by field name", async () => {
    const res = await rest("POST", "/webhooks.json", { webhook: { topic: "orders/create", address: "http://insecure.example.com/o", format: "json" } });
    assert.equal(res.status, 422, JSON.stringify(res.json));
    assert.ok(Array.isArray(res.json.errors.address), JSON.stringify(res.json));
    const unknownTopic = await rest("POST", "/webhooks.json", { webhook: { topic: "nope/nope", address: "https://app.example.com/x", format: "json" } });
    assert.equal(unknownTopic.status, 422);
    assert.ok(unknownTopic.json.errors.topic, JSON.stringify(unknownTopic.json));
    assert.equal((await rest("POST", "/webhooks.json", {})).status, 400);
  });
});
