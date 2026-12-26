// Who may see and change which webhook subscription, and what a stored delivery body is allowed to keep: an app has its own subscriptions and never the
// compliance ones; staff have the shop's own and never an app's; the same address may be used by the shop and by an app; an erasure and the passing of
// time drop the stored body of a delivery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { BODY_RETENTION_MS, deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { derivedLegacyId, narrowDerivedId } from "./gids.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };
const ok = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;

describe("owners of webhook subscriptions", () => {
  let s: MockShop;
  let appToken: string;
  let ownId: number;
  before(async () => { s = await mockShop("whko", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  const rest = async (method: string, path: string, body?: unknown, token: string = ADMIN_TOKEN) => {
    const res = await s.app.request(`/admin/api/2026-10${path}`, { method, headers: { "x-shopify-access-token": token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };

  test("an app makes a subscription at an address the shop already uses, without being told so", async () => {
    const shopOwn = await rest("POST", "/webhooks.json", { webhook: { topic: "products/update", address: "https://app.example.com/p", format: "json" } });
    assert.equal(shopOwn.status, 201, JSON.stringify(shopOwn.json));
    const app = await s.ok("POST", "/apps", { title: "Owner test", kind: "custom", scopes: ["read_products"], complianceUrls: { "shop/redact": "https://app.example.com/s" } }, 201);
    appToken = (await s.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken;
    const mine = await rest("POST", "/webhooks.json", { webhook: { topic: "products/update", address: "https://app.example.com/p", format: "json" } }, appToken);
    assert.equal(mine.status, 201, JSON.stringify(mine.json));
    ownId = mine.json.webhook.id;
    // Both installations use the same topic and URL. Each count must include only the caller's subscription.
    for (const token of [appToken, ADMIN_TOKEN]) {
      const response = await s.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
        body: JSON.stringify({ query: `{
          matching: webhookSubscriptionsCount(query: "topic:products/update") { count precision }
          other: webhookSubscriptionsCount(query: "topic:orders/create") { count }
        }` }),
      });
      assert.deepEqual((await response.json() as Json).data, { matching: { count: 1, precision: "EXACT" }, other: { count: 0 } });
    }
    const again = await rest("POST", "/webhooks.json", { webhook: { topic: "products/update", address: "https://app.example.com/p", format: "json" } }, appToken);
    assert.equal(again.status, 422, "its own repeat is still refused");
    assert.deepEqual(again.json.errors.address, ["for this topic has already been taken"], "Shopify's words, without the field name in front");
  });

  test("the staff list, read, change and remove only the shop's own subscriptions, never an app's", async () => {
    const list = await s.ok("GET", "/webhooks");
    assert.equal(list.webhookSubscriptions.length, 1, JSON.stringify(list));
    const gid = `gid://shopify/WebhookSubscription/${ownId}`;
    assert.equal((await s.admin("GET", `/webhooks/${ownId}`)).status, 404);
    assert.equal((await s.admin("PATCH", `/webhooks/${ownId}`, { webhookSubscription: { callbackUrl: "https://evil.example.com/x" } })).status, 404);
    assert.equal((await s.admin("POST", `/webhooks/${ownId}/test`)).status, 404);
    assert.equal((await s.admin("DELETE", `/webhooks/${encodeURIComponent(gid)}`)).status, 404);
    assert.equal((await rest("PUT", `/webhooks/${ownId}.json`, { webhook: { address: "https://evil.example.com/x" } })).status, 404);
    assert.equal((await rest("DELETE", `/webhooks/${ownId}.json`)).status, 404);
    assert.equal((await rest("GET", `/webhooks/${ownId}.json`, undefined, appToken)).json.webhook.address, "https://app.example.com/p", "the app's own is unchanged");
  });

  test("an app cannot read, change or remove the compliance subscriptions made from its configuration", async () => {
    const [compliance] = await s.t_pool_rows("select legacy_id from base.cm__webhook_subscriptions where org_id = $1 and topic = 'shop/redact'", [s.orgId]);
    assert.ok(compliance, "the install made it");
    const id = compliance.legacy_id;
    assert.equal((await rest("GET", `/webhooks/${id}.json`, undefined, appToken)).status, 404);
    assert.equal((await rest("PUT", `/webhooks/${id}.json`, { webhook: { address: "https://evil.example.com/x" } }, appToken)).status, 404);
    assert.equal((await rest("DELETE", `/webhooks/${id}.json`, undefined, appToken)).status, 404);
    assert.equal((await rest("GET", "/webhooks/count.json", undefined, appToken)).json.count, 1, "only its own subscription is counted");
    const gql = await s.app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "x-shopify-access-token": appToken, "content-type": "application/json" }, body: JSON.stringify({ query: `{ webhookSubscription(id: "gid://shopify/WebhookSubscription/${id}") { id topic } }` }) });
    assert.deepEqual(((await gql.json()) as Json).data, { webhookSubscription: null });
    assert.equal((await s.t_pool_rows("select 1 from base.cm__webhook_subscriptions where org_id = $1 and topic = 'shop/redact'", [s.orgId])).length, 1, "still there");
  });

  test("a missing webhook object is Shopify's string error", async () => {
    const res = await rest("POST", "/webhooks.json", {});
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { errors: { webhook: "Required parameter missing or invalid" } });
  });

  test("the stored body of a delivery is dropped when the customer it names is erased, and after 30 days", async () => {
    await s.ok("POST", "/webhooks", { topic: "CUSTOMERS_CREATE", webhookSubscription: { callbackUrl: "https://app.example.com/c" } }, 201);
    const customer = await s.ok("POST", "/customers", { email: "gone@example.com", firstName: "Gwen" }, 201);
    await settleWebhookDeliveries();
    const sent = await deliverWebhooks(s.db, config, { fetch: ok, now: new Date(Date.now() + 1000) });
    assert.equal(sent.delivered, 1, JSON.stringify(sent));
    const stored = async () => (await s.t_pool_rows("select d.body from base.cm__webhook_deliveries d join base.cm__outbox o on o.org_id = d.org_id and o.id = d.outbox_id where d.org_id = $1 and o.topic = 'customers/create'", [s.orgId]));
    assert.match(String((await stored())[0].body), /gone@example\.com/, "the body is kept so a retry sends the same bytes");
    const res = await s.admin("POST", `/customers/${customer.id ?? customer.customer?.id}/privacy/redact`, { by: "owner" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await stored())[0].body, null, "an erasure leaves no copy of the customer in a delivery body");

    // a body that is not erased goes after 30 days
    await s.ok("POST", "/webhooks", { topic: "COLLECTIONS_CREATE", webhookSubscription: { callbackUrl: "https://app.example.com/k" } }, 201);
    await s.ok("POST", "/collections", { title: "Kept A While", handle: "kept-a-while" }, 201);
    await settleWebhookDeliveries();
    await deliverWebhooks(s.db, config, { fetch: ok, now: new Date(Date.now() + 1000) });
    const bodies = async () => (await s.t_pool_rows("select d.body from base.cm__webhook_deliveries d join base.cm__outbox o on o.org_id = d.org_id and o.id = d.outbox_id where d.org_id = $1 and o.topic = 'collections/create'", [s.orgId]));
    assert.ok((await bodies())[0].body);
    await deliverWebhooks(s.db, config, { fetch: ok, now: new Date(Date.now() + BODY_RETENTION_MS + 3_600_000) });
    assert.equal((await bodies())[0].body, null);
  });

  test("a derived id of the earlier 63-bit scheme maps to the 53-bit one", () => {
    const uuid = "6f9619ff-8b86-d011-b42d-00c04fc964ff";
    const old = createHash("sha256").update(uuid).digest().readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
    assert.equal(narrowDerivedId(old), derivedLegacyId(uuid));
    assert.equal(narrowDerivedId(BigInt(derivedLegacyId(uuid))), derivedLegacyId(uuid), "a current id is unchanged");
  });
});
