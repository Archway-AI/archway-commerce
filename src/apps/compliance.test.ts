// The mandatory compliance webhooks: an app names an address for each in its configuration; customers/data_request and customers/redact reach it at once,
// shop/redact 48 hours after the uninstall, unless the app is installed again first.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { createHmac } from "node:crypto";
import { deliverWebhooks, retryDelivery, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { assertMatchesSample } from "../events/shopify/contract-support.ts";
import { shopDomainOf, shopIdOf } from "../shop/domain.ts";
import { SHOP_REDACT_DELAY_MS } from "./compliance.ts";
import { topicNeeds } from "./scopes.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };

describe("compliance webhooks", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("whkc", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  const calls: { url: string; topic: string; body: Json; raw: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, topic: (init.headers as Record<string, string>)["x-shopify-topic"], body: JSON.parse(String(init.body)), raw: String(init.body), headers: init.headers as Record<string, string> });
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  const run = async (at: Date) => { await settleWebhookDeliveries(); calls.length = 0; await deliverWebhooks(s.db, config, { fetch: fetcher, now: at }); return [...calls]; };
  const urls = { "customers/data_request": "https://app.example.com/c/data", "customers/redact": "https://app.example.com/c/redact", "shop/redact": "https://app.example.com/s/redact" };
  let appId: string;
  let clientSecret: string;
  const complianceTopics = async () => (await s.t_pool_rows("select topic from base.cm__webhook_subscriptions where org_id = $1 and topic in ('customers/data_request', 'customers/redact', 'shop/redact') order by topic", [s.orgId])).map((r) => r.topic);

  test("an app cannot subscribe to a compliance topic; it names addresses in its configuration, https only", async () => {
    const made = await s.ok("POST", "/apps", { title: "Privacy aware", kind: "custom", scopes: ["read_customers"], complianceUrls: urls }, 201);
    appId = made.app.id;
    clientSecret = made.clientSecret;
    assert.deepEqual(made.app.complianceUrls, urls);
    for (const t of Object.keys(urls)) assert.equal(topicNeeds(t), null, `${t} is closed to a subscribing app`);
    const bad = await s.admin("POST", "/apps", { title: "Bad", kind: "custom", complianceUrls: { "shop/redact": "http://insecure.example.com/x" } });
    assert.equal(bad.status, 400);
    const unknown = await s.admin("POST", "/apps", { title: "Bad", kind: "custom", complianceUrls: { "shop/update": "https://app.example.com/x" } });
    assert.equal(unknown.status, 400);
  });

  test("installing makes the three subscriptions, and a data request and a redaction reach the app, signed with its client secret", async () => {
    await s.ok("POST", `/apps/${appId}/install`, {});
    assert.deepEqual(await complianceTopics(), ["customers/data_request", "customers/redact", "shop/redact"]);
    assert.deepEqual((await s.ok("GET", "/webhooks")).webhookSubscriptions, [], "staff do not see an app's subscriptions, compliance ones included");
    const customer = await s.ok("POST", "/customers", { email: "privacy@example.com", firstName: "Pia" }, 201);
    const requested = await s.admin("POST", `/customers/${customer.id ?? customer.customer?.id}/privacy/data-request`, { by: "owner" });
    assert.ok(requested.status === 200 || requested.status === 201, JSON.stringify(requested.json));
    const got = await run(new Date(Date.now() + 1000));
    const data = got.find((c) => c.topic === "customers/data_request");
    assert.ok(data, JSON.stringify(got.map((c) => c.topic)));
    assert.equal(data.url, urls["customers/data_request"]);
    assert.equal(data.headers["x-shopify-hmac-sha256"], createHmac("sha256", clientSecret).update(data.raw, "utf8").digest("base64"), "signed with the app's client secret");
    assert.ok(!got.some((c) => c.topic === "shop/redact"));
    // and a redaction reaches its own address, with the id and no personal data
    const redacted = await s.admin("POST", `/customers/${customer.id ?? customer.customer?.id}/privacy/redact`, { by: "owner" });
    assert.equal(redacted.status, 200, JSON.stringify(redacted.json));
    const after = await run(new Date(Date.now() + 2000));
    const redact = after.find((c) => c.topic === "customers/redact");
    assert.ok(redact, JSON.stringify(after.map((c) => c.topic)));
    assert.equal(redact.url, urls["customers/redact"]);
    assert.equal(redact.headers["x-shopify-hmac-sha256"], createHmac("sha256", clientSecret).update(redact.raw, "utf8").digest("base64"));
    assert.ok(redact.body.customer.id, "the app finds the customer by id");
    assert.equal(redact.body.customer.email, null, "the erasure is done before the body is made, so no email is sent");
  });

  test("an uninstall queues shop/redact for 48 hours later, and not before", async () => {
    await s.ok("POST", `/apps/${appId}/uninstall`, {});
    const early = await run(new Date(Date.now() + 47 * 3_600_000));
    assert.ok(!early.some((c) => c.topic === "shop/redact"), "not yet");
    // a manual retry does not bring the 48 hours forward
    const [queued] = await s.t_pool_rows("select d.subscription_id, d.outbox_id from base.cm__webhook_deliveries d join base.cm__outbox o on o.org_id = d.org_id and o.id = d.outbox_id where d.org_id = $1 and o.topic = 'shop/redact' and d.delivered_at is null", [s.orgId]);
    assert.ok(queued, "the shop/redact delivery is queued");
    await s.db.transaction((tx) => retryDelivery(tx, s.orgId, queued.subscription_id, queued.outbox_id));
    const stillEarly = await run(new Date(Date.now() + 47 * 3_600_000));
    assert.ok(!stillEarly.some((c) => c.topic === "shop/redact"), "a retry does not send the erase notice early");
    const later = await run(new Date(Date.now() + SHOP_REDACT_DELAY_MS + 60_000));
    const redact = later.filter((c) => c.topic === "shop/redact");
    assert.equal(redact.length, 1, JSON.stringify(later.map((c) => c.topic)));
    assert.equal(redact[0].url, urls["shop/redact"]);
    assertMatchesSample("shop/redact", redact[0].body);
    assert.equal(redact[0].body.shop_id, shopIdOf(s.orgId));
    assert.equal(redact[0].body.shop_domain, await shopDomainOf(s.db, s.orgId));
    assert.ok(!(await complianceTopics()).includes("shop/redact"), "the subscription ends once the app has been told");
  });

  test("installing the app again before the 48 hours are over takes the shop/redact back", async () => {
    const second = await s.ok("POST", "/apps", { title: "Comes back", kind: "custom", scopes: [], complianceUrls: { "shop/redact": "https://back.example.com/s" } }, 201);
    await s.ok("POST", `/apps/${second.app.id}/install`, {});
    await s.ok("POST", `/apps/${second.app.id}/uninstall`, {});
    await s.ok("POST", `/apps/${second.app.id}/install`, {});
    const much = await run(new Date(Date.now() + 3 * SHOP_REDACT_DELAY_MS));
    assert.ok(!much.some((c) => c.topic === "shop/redact" && c.url.includes("back.example.com")), "cancelled by the reinstall");
  });
});
