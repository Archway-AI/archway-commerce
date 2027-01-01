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

  test("DELETE replays 200 {} with the same Idempotency-Key after deletion, returns 404 without replay, and 422 on key mismatch", async () => {
    const restWithHeaders = async (method: string, path: string, headers: Record<string, string>, body?: unknown, token: string = ADMIN_TOKEN) => {
      const res = await s.app.request(`/admin/api/2026-10${path}`, {
        method,
        headers: { "x-shopify-access-token": token, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };

    const first = await rest("POST", "/webhooks.json", { webhook: { topic: "orders/updated", address: "https://app.example.com/replay-1", format: "json" } });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const firstId = first.json.webhook.id as number;

    const second = await rest("POST", "/webhooks.json", { webhook: { topic: "orders/cancelled", address: "https://app.example.com/replay-2", format: "json" } });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    const secondId = second.json.webhook.id as number;

    const key = "rest-webhook-delete-replay-key-1";
    const del1 = await restWithHeaders("DELETE", `/webhooks/${firstId}.json`, { "idempotency-key": key });
    assert.equal(del1.status, 200, JSON.stringify(del1.json));
    assert.deepEqual(del1.json, {});

    const delReplay = await restWithHeaders("DELETE", `/webhooks/${firstId}.json`, { "idempotency-key": key });
    assert.equal(delReplay.status, 200, JSON.stringify(delReplay.json));
    assert.deepEqual(delReplay.json, {});

    const delFreshKey = await restWithHeaders("DELETE", `/webhooks/${firstId}.json`, { "idempotency-key": "rest-webhook-delete-fresh-key" });
    assert.equal(delFreshKey.status, 404, JSON.stringify(delFreshKey.json));

    const delConflict = await restWithHeaders("DELETE", `/webhooks/${secondId}.json`, { "idempotency-key": key });
    assert.equal(delConflict.status, 422, JSON.stringify(delConflict.json));

    const app = await s.ok("POST", "/apps", { title: "Replay App", kind: "custom", scopes: ["read_products"] }, 201);
    const appToken = (await s.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken as string;
    const appHook = await restWithHeaders("POST", "/webhooks.json", {}, { webhook: { topic: "products/create", address: "https://app.example.com/app-replay", format: "json" } }, appToken);
    assert.equal(appHook.status, 201, JSON.stringify(appHook.json));
    const appHookId = appHook.json.webhook.id as number;
    const appKey = "rest-app-webhook-delete-replay-key-1";

    const appDel1 = await restWithHeaders("DELETE", `/webhooks/${appHookId}.json`, { "idempotency-key": appKey }, undefined, appToken);
    assert.equal(appDel1.status, 200, JSON.stringify(appDel1.json));
    assert.deepEqual(appDel1.json, {});

    const appDelReplay = await restWithHeaders("DELETE", `/webhooks/${appHookId}.json`, { "idempotency-key": appKey }, undefined, appToken);
    assert.equal(appDelReplay.status, 200, JSON.stringify(appDelReplay.json));
    assert.deepEqual(appDelReplay.json, {});

    const appDelAfter = await restWithHeaders("DELETE", `/webhooks/${appHookId}.json`, {}, undefined, appToken);
    assert.equal(appDelAfter.status, 404, JSON.stringify(appDelAfter.json));
  });

  test("DELETE returns 404 for non-Shopify-enum shop subscriptions while preserving normal DELETE and idempotent replay", async () => {
    const restWithHeaders = async (method: string, path: string, headers: Record<string, string>) => {
      const res = await s.app.request(`/admin/api/2026-10${path}`, {
        method,
        headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json", ...headers },
      });
      return { status: res.status, json: (await res.json()) as Json };
    };

    const nonEnum = await s.ok("POST", "/webhooks", {
      topic: "BLOGS_CREATE",
      webhookSubscription: { callbackUrl: "https://app.example.com/non-shopify-enum" },
    }, 201);
    const nonEnumLegacyId = String(nonEnum.webhookSubscription.id).split("/").pop()!;

    assert.equal((await rest("GET", `/webhooks/${nonEnumLegacyId}.json`)).status, 404);
    assert.equal((await rest("DELETE", `/webhooks/${nonEnumLegacyId}.json`)).status, 404);
    assert.equal((await restWithHeaders("DELETE", `/webhooks/${nonEnumLegacyId}.json`, { "idempotency-key": "non-enum-del-key" })).status, 404);
    assert.equal((await s.admin("GET", `/webhooks/${nonEnumLegacyId}`)).status, 200);

    const normal = await rest("POST", "/webhooks.json", { webhook: { topic: "orders/paid", address: "https://app.example.com/normal-del", format: "json" } });
    assert.equal(normal.status, 201, JSON.stringify(normal.json));
    const normalId = normal.json.webhook.id as number;
    const key = "rest-normal-delete-replay-key";
    const deleted = await restWithHeaders("DELETE", `/webhooks/${normalId}.json`, { "idempotency-key": key });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.deepEqual(deleted.json, {});

    const replayed = await restWithHeaders("DELETE", `/webhooks/${normalId}.json`, { "idempotency-key": key });
    assert.equal(replayed.status, 200, JSON.stringify(replayed.json));
    assert.deepEqual(replayed.json, {});

    assert.equal((await restWithHeaders("DELETE", `/webhooks/${nonEnumLegacyId}.json`, { "idempotency-key": key })).status, 404);
    assert.equal((await s.admin("GET", `/webhooks/${nonEnumLegacyId}`)).status, 200);
  });
});
