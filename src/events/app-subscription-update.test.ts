// CORRECT8: an app's own webhook subscription is visible only to that app, so the hidden-filter refusal (refuseDestinationChange) must not apply to it.
// An app that holds read_products and not read_customers can still change includeFields on its own filtered subscription, as it could before the personal-data rules.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = any;
const config = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
let t: Awaited<ReturnType<typeof testDatabase>>;
let app: Json; let orgId = ""; let owner: { id: string; key: string };
before(async () => {
  setLogSink(() => {});
  t = await testDatabase("appsub");
  orgId = (await seedShop(t.db, { stockA: 5 })).orgId;
  owner = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
  app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: config as Json });
});
after(async () => { await t.drop(); });

const admin = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Json };
};
const gql = async (token: string, query: string, variables: Json = {}) => {
  const res = await app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }) });
  return (await res.json()) as Json;
};
const CREATE = (uri: string) => `mutation { webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription: { uri: "${uri}", format: JSON, filter: "handle:keep-*", includeFields: ["id", "handle"] }) { webhookSubscription { id } userErrors { field message code } } }`;
const UPDATE = "mutation($id: ID!, $w: WebhookSubscriptionInput!) { webhookSubscriptionUpdate(id: $id, webhookSubscription: $w) { webhookSubscription { id includeFields filter } userErrors { field message code } } }";
const installed = async (title: string, scopes: string[]) => {
  const made = await admin("POST", "/apps", { title, kind: "custom", scopes });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return (await admin("POST", `/apps/${made.json.app.id}/install`, {})).json.accessToken as string;
};

test("CORRECT8: an app without read_customers changes includeFields on its own filtered subscription", async () => {
  const token = await installed("Products only", ["read_products"]);
  const created = (await gql(token, CREATE("https://app.example.com/p"))).data.webhookSubscriptionCreate;
  assert.deepEqual(created.userErrors, []);
  const updated = (await gql(token, UPDATE, { id: created.webhookSubscription.id, w: { includeFields: ["id", "handle", "title"] } })).data.webhookSubscriptionUpdate;
  assert.deepEqual(updated.userErrors, []);
  assert.deepEqual(updated.webhookSubscription.includeFields, ["id", "handle", "title"]);
  const stored = (await t.pool.query("select include_fields, filter from base.cm__webhook_subscriptions where org_id = $1 and installation_id is not null and callback_url = 'https://app.example.com/p'", [orgId])).rows;
  assert.deepEqual(stored.map((r) => [r.include_fields, r.filter]), [[["id", "handle", "title"], "handle:keep-*"]]);
});

test("CORRECT8: an app that holds read_customers does the same", async () => {
  const token = await installed("With customers", ["read_products", "read_customers"]);
  const created = (await gql(token, CREATE("https://rich.example.com/p"))).data.webhookSubscriptionCreate;
  const updated = (await gql(token, UPDATE, { id: created.webhookSubscription.id, w: { includeFields: ["id", "handle", "title"] } })).data.webhookSubscriptionUpdate;
  assert.deepEqual(updated.userErrors, []);
});
