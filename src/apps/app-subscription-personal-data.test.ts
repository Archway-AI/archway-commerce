// CORRECT5: whether an app's webhook subscription is sent customers' personal data follows the scope the app holds, read at subscribe and again when the grant narrows.
// It was a constant `true`, so an app holding only read_products and subscribing to products/update was sent whatever the payload carried.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import type { EventsConfig } from "../events/webhooks.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };

describe("an app's subscription and the customer data scope", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("c5apps", { events: config }); });
  after(async () => { await s.dropAll(); });
  const rest = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await s.app.request(`/admin/api/2026-10${path}`, { method, headers: { "x-shopify-access-token": token, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const flags = async () => Object.fromEntries((await s.t_pool_rows("select callback_url, personal_data from base.cm__webhook_subscriptions where org_id = $1 and installation_id is not null and topic = 'products/update'", [s.orgId])).map((r) => [r.callback_url, r.personal_data]));

  test("an app without read_customers is sent bodies with the personal fields empty; an app with it is not", async () => {
    const plain = await s.ok("POST", "/apps", { title: "Plain", kind: "custom", scopes: ["read_products"] }, 201);
    const plainToken = (await s.ok("POST", `/apps/${plain.app.id}/install`, {})).accessToken;
    const rich = await s.ok("POST", "/apps", { title: "Rich", kind: "custom", scopes: ["read_products", "read_customers"] }, 201);
    const richToken = (await s.ok("POST", `/apps/${rich.app.id}/install`, {})).accessToken;
    for (const [token, address] of [[plainToken, "https://plain.example/p"], [richToken, "https://rich.example/p"]] as const) {
      assert.equal((await rest(token, "POST", "/webhooks.json", { webhook: { topic: "products/update", address, format: "json" } })).status, 201);
    }
    assert.deepEqual(await flags(), { "https://plain.example/p": false, "https://rich.example/p": true });
  });

  test("narrowing the grant makes the subscriptions that stay personal-data free, and drops the bodies already stored for them", async () => {
    const rich = (await s.t_pool_rows("select a.id from base.cm__apps a where a.org_id = $1 and a.title = 'Rich'", [s.orgId]))[0];
    const [sub] = await s.t_pool_rows("select id from base.cm__webhook_subscriptions where org_id = $1 and callback_url = 'https://rich.example/p'", [s.orgId]);
    // A stored body that a retry would send again.
    const outboxId = (await s.t_pool_rows(`insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'products/update', '{}') returning id`, [s.orgId]))[0].id;
    await s.t_pool_rows("insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, next_attempt_at, body) values ($1, $2, $3, now() + interval '1 hour', '{\"email\":\"a@b.c\"}')", [s.orgId, sub.id, outboxId]);
    await s.ok("POST", `/apps/${rich.id}/install`, { scopes: ["read_products"] });
    assert.deepEqual(await flags(), { "https://plain.example/p": false, "https://rich.example/p": false });
    const [kept] = await s.t_pool_rows("select body from base.cm__webhook_deliveries where org_id = $1 and subscription_id = $2", [s.orgId, sub.id]);
    assert.equal(kept.body, null, "a stored body written while the flag was true is not sent again");
  });

  test("an app's compliance notices stay personal whatever its scopes (they tell it whose data to hand over or erase)", async () => {
    const made = await s.ok("POST", "/apps", { title: "Privacy", kind: "custom", scopes: ["read_products", "read_customers"], complianceUrls: { "customers/redact": "https://privacy.example/redact", "customers/data_request": "https://privacy.example/data" } }, 201);
    await s.ok("POST", `/apps/${made.app.id}/install`, {});
    await s.ok("POST", `/apps/${made.app.id}/install`, { scopes: ["read_products"] });
    const rows = await s.t_pool_rows("select topic, personal_data from base.cm__webhook_subscriptions where org_id = $1 and callback_url like 'https://privacy.example/%' order by topic", [s.orgId]);
    assert.deepEqual(rows, [{ topic: "customers/data_request", personal_data: true }, { topic: "customers/redact", personal_data: true }]);
  });
});
