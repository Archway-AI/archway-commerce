// What a Shopify app sees of a delivery: validated by @shopify/shopify-api over real HTTP, with the shop's signing secret (admin-made subscriptions);
// the app-secret path is checked by the library in src/apps/oauth.test.ts. Then filter, includeFields, byte-identical retries, the removal notice,
// the update and the test notification.
import "@shopify/shopify-api/adapters/node";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { ApiVersion, shopifyApi } from "@shopify/shopify-api";
import { sql } from "drizzle-orm";
import { mockShop } from "../../content/test-support.ts";
import type { MockShop } from "../../content/test-support.ts";
import { shopDomainOf } from "../../shop/domain.ts";
import { deliverWebhooks, MAX_ATTEMPTS, retryDelayMs, settleWebhookDeliveries, signingSecret } from "../webhooks.ts";
import type { EventsConfig } from "../webhooks.ts";

type Json = any;
const KEY = "test-webhook-key-not-a-secret";
const config: EventsConfig = { key: KEY, allowInsecure: true, inline: false };

describe("deliveries as a Shopify app receives them", () => {
  let s: MockShop;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let shopify: ReturnType<typeof shopifyApi>;
  const seen: { valid: boolean; result: Json; raw: string; headers: Record<string, string | string[] | undefined> }[] = [];
  let answer = 200;

  before(async () => {
    s = await mockShop("whkd", { events: config });
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const result = await shopify.webhooks.validate({ rawBody: raw, rawRequest: req, rawResponse: res });
        seen.push({ valid: (result as Json).valid, result, raw, headers: req.headers });
        res.statusCode = answer;
        res.end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    shopify = shopifyApi({
      apiKey: "unused", apiSecretKey: signingSecret(KEY, s.orgId), scopes: [], hostName: "127.0.0.1", hostScheme: "http",
      apiVersion: ApiVersion.October26, isEmbeddedApp: false, logger: { level: 0 as never, httpRequests: false },
    });
  });
  after(async () => {
    await settleWebhookDeliveries();
    await new Promise((ok) => server.close(ok));
    await s.dropAll();
  });

  const product = (title: string) => s.ok("POST", "/products", { title, handle: title.toLowerCase().replace(/\W+/g, "-"), status: "active" }, 201);
  const run = async (plus = 1000) => { await settleWebhookDeliveries(); return deliverWebhooks(s.db, config, { now: new Date(Date.now() + plus) }); };

  test("the library accepts a delivery signed with the shop's secret, and reads topic, domain and ids from the headers", async () => {
    await s.ok("POST", "/webhooks", { topic: "PRODUCTS_CREATE", webhookSubscription: { callbackUrl: `${base}/h`, name: "catalogue sync" } }, 201);
    seen.length = 0;
    const p = await product("Library Check");
    const res = await run();
    assert.equal(res.delivered, 1, JSON.stringify(res));
    assert.equal(seen.length, 1);
    const got = seen[0];
    assert.equal(got.valid, true, JSON.stringify(got.result));
    assert.equal(got.result.topic, "PRODUCTS_CREATE");
    assert.equal(got.result.domain, await shopDomainOf(s.db, s.orgId));
    assert.equal(got.result.apiVersion, "2026-10");
    assert.equal(got.result.webhookId, got.headers["x-shopify-webhook-id"]);
    assert.equal(got.headers["x-shopify-name"], "catalogue sync");
    assert.match(String(got.headers["x-shopify-triggered-at"]), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    assert.ok(got.headers["x-shopify-event-id"]);
    assert.equal(typeof JSON.parse(got.raw).id, "number");
    assert.equal(JSON.parse(got.raw).handle, "library-check");
    void p;
  });

  test("a delivery signed with another secret is refused by the library", async () => {
    const other = shopifyApi({ apiKey: "unused", apiSecretKey: "wrong", scopes: [], hostName: "127.0.0.1", hostScheme: "http", apiVersion: ApiVersion.October26, isEmbeddedApp: false, logger: { level: 0 as never, httpRequests: false } });
    const saved = shopify;
    shopify = other;
    seen.length = 0;
    await product("Wrong Secret");
    await run();
    shopify = saved;
    assert.equal(seen[0].valid, false);
  });

  test("a retry sends the same body, the same webhook id and the same triggered-at as the first try", async () => {
    await s.ok("POST", "/webhooks", { topic: "COLLECTIONS_CREATE", webhookSubscription: { callbackUrl: `${base}/retry` } }, 201);
    seen.length = 0;
    answer = 500;
    await s.ok("POST", "/collections", { title: "Twice Sent", handle: "twice-sent" }, 201);
    const first = await run();
    assert.equal(first.failed, 1, JSON.stringify(first));
    answer = 200;
    const second = await run(retryDelayMs(1) + 5000);
    assert.equal(second.delivered, 1, JSON.stringify(second));
    const [a, b] = seen.filter((x) => x.headers["x-shopify-topic"] === "collections/create");
    assert.equal(a.raw, b.raw);
    assert.equal(a.headers["x-shopify-webhook-id"], b.headers["x-shopify-webhook-id"]);
    assert.equal(a.headers["x-shopify-event-id"], b.headers["x-shopify-event-id"]);
    assert.equal(a.headers["x-shopify-triggered-at"], b.headers["x-shopify-triggered-at"]);
    assert.equal(b.valid, true);
  });

  test("a filter keeps back what does not match, and the delivery log says so; includeFields cuts what is sent", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "PRODUCTS_UPDATE", webhookSubscription: { callbackUrl: `${base}/filtered`, filter: "handle:keep-*", includeFields: ["id", "handle"] } }, 201);
    assert.equal(made.webhookSubscription.filter, "handle:keep-*");
    seen.length = 0;
    const keep = await product("Keep Me");
    const drop = await product("Drop Me");
    await s.ok("PATCH", `/products/${keep.id}`, { title: "Keep Me 2", expectedVersion: keep.version }, 200);
    await s.ok("PATCH", `/products/${drop.id}`, { title: "Drop Me 2", expectedVersion: drop.version }, 200);
    const res = await run();
    assert.equal(res.filtered, 1, JSON.stringify(res));
    const mine = seen.filter((x) => x.headers["x-shopify-topic"] === "products/update" && JSON.parse(x.raw).handle?.startsWith("keep-"));
    assert.equal(mine.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(mine[0].raw)).sort(), ["handle", "id"]);
    const log = (await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`)).json.deliveries;
    assert.deepEqual(log.map((d: Json) => d.status).sort(), ["delivered", "filtered"]);
    assert.equal(log.find((d: Json) => d.status === "delivered").responseCode, 200);
  });

  test("a filter that is not in Shopify's syntax, or needs a field includeFields leaves out, is refused", async () => {
    const bad = await s.admin("POST", "/webhooks", { topic: "PRODUCTS_UPDATE", webhookSubscription: { callbackUrl: `${base}/x`, filter: "(handle:a" } });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    const narrow = await s.admin("POST", "/webhooks", { topic: "PRODUCTS_UPDATE", webhookSubscription: { callbackUrl: `${base}/x`, filter: "title:a", includeFields: ["id"] } });
    assert.equal(narrow.status, 400, JSON.stringify(narrow.json));
  });

  test("Pub/Sub and EventBridge addresses are refused with a reason that names them", async () => {
    for (const callbackUrl of ["pubsub://project:topic", "arn:aws:events:us-east-1::event-source/aws.partner/shopify.com/1/x"]) {
      const res = await s.admin("POST", "/webhooks", { topic: "PRODUCTS_CREATE", webhookSubscription: { callbackUrl } });
      assert.equal(res.status, 400);
      assert.match(JSON.stringify(res.json), /Pub\/Sub|EventBridge/);
    }
  });

  test("an update changes the address, the name and the filter, keeps the topic, and clears a failing streak", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "PAGES_CREATE", webhookSubscription: { callbackUrl: `${base}/one` } }, 201);
    const id = made.webhookSubscription.uuid;
    await s.t_pool_rows("update base.cm__webhook_subscriptions set failing_since = now() - interval '3 hours' where org_id = $1 and id = $2", [s.orgId, id]);
    const up = await s.admin("PATCH", `/webhooks/${id}`, { webhookSubscription: { callbackUrl: `${base}/two`, name: "pages", filter: "title:A*" } });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    const got = (await s.admin("GET", `/webhooks/${id}`)).json.webhookSubscription ?? (await s.admin("GET", `/webhooks/${id}`)).json;
    assert.equal(got.endpoint.callbackUrl, `${base}/two`);
    assert.equal(got.name, "pages");
    assert.equal(got.filter, "title:A*");
    assert.equal(got.topic, "PAGES_CREATE");
    assert.equal((await s.t_pool_rows("select failing_since from base.cm__webhook_subscriptions where org_id = $1 and id = $2", [s.orgId, id]))[0].failing_since, null, "a streak of failures at the old address says nothing about the new one");
  });

  test("Send test notification posts Shopify's sample for the topic, signed, and tells what the address answered", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "ORDERS_CREATE", webhookSubscription: { callbackUrl: `${base}/test` } }, 201);
    seen.length = 0;
    answer = 200;
    const res = await s.admin("POST", `/webhooks/${made.webhookSubscription.uuid}/test`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.sent, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].valid, true, JSON.stringify(seen[0].result));
    assert.equal(seen[0].headers["x-shopify-topic"], "orders/create");
    assert.ok("line_items" in JSON.parse(seen[0].raw), "the order sample");
    answer = 503;
    const bad = await s.admin("POST", `/webhooks/${made.webhookSubscription.uuid}/test`, {});
    assert.equal(bad.json.sent, false);
    assert.equal(bad.json.status, 503);
    answer = 200;
  });

  test("a manual retry queues the delivery again with the same body", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "BLOGS_CREATE", webhookSubscription: { callbackUrl: `${base}/manual` } }, 201);
    seen.length = 0;
    await s.ok("POST", "/blogs", { title: "Retry Blog", handle: "retry-blog" }, 201);
    await run();
    const log = (await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`)).json.deliveries;
    assert.equal(log.length, 1);
    const again = await s.admin("POST", `/webhooks/${made.webhookSubscription.uuid}/deliveries/${log[0].eventId}/retry`, {});
    assert.equal(again.status, 200, JSON.stringify(again.json));
    await run(60_000);
    const sent = seen.filter((x) => x.headers["x-shopify-topic"] === "blogs/create");
    assert.equal(sent.length, 2);
    assert.equal(sent[0].raw, sent[1].raw);
  });

  test("an event whose resource was deleted before the first try is dropped, not retried, and the delete event still goes out", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "COLLECTIONS_UPDATE", webhookSubscription: { callbackUrl: `${base}/gone` } }, 201);
    await s.ok("POST", "/webhooks", { topic: "COLLECTIONS_DELETE", webhookSubscription: { callbackUrl: `${base}/gone-delete` } }, 201);
    const c = await s.ok("POST", "/collections", { title: "Short Lived", handle: "short-lived" }, 201);
    const up = await s.ok("PATCH", `/collections/${c.id}`, { title: "Short Lived 2", expectedVersion: c.version }, 200);
    await s.ok("DELETE", `/collections/${c.id}?expectedVersion=${up.version}`, undefined, 200).catch(async () => s.ok("DELETE", `/collections/${c.id}`, { expectedVersion: up.version }, 200));
    seen.length = 0;
    const res = await run();
    assert.equal(res.failed, 0, JSON.stringify(res));
    assert.ok(res.filtered >= 1);
    const log = (await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`)).json.deliveries;
    assert.deepEqual(log.map((d: Json) => d.status), ["filtered"]);
    assert.ok(seen.some((x) => x.headers["x-shopify-topic"] === "collections/delete"));
  });

  test("a subscription that keeps failing is removed, and the shop's staff are mailed the notice", async () => {
    await s.db.execute(sql`update base.cm__shops set staff_notification_addresses = array['owner@shop.example']::text[] where org_id = ${s.orgId}`);
    const made = await s.ok("POST", "/webhooks", { topic: "MENUS_CREATE", webhookSubscription: { callbackUrl: `${base}/dead` } }, 201);
    answer = 500;
    await s.ok("POST", "/menus", { title: "Dead Menu", handle: "dead-menu", items: [] }, 201);
    await settleWebhookDeliveries();
    let at = Date.now() + 1000;
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      if (n > 1) at += retryDelayMs(n - 1);
      await deliverWebhooks(s.db, config, { now: new Date(at) });
    }
    answer = 200;
    assert.equal((await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}`)).status, 404);
    const notices = await s.db.execute<{ recipient: string; payload: Json }>(sql`select email_recipient recipient, payload from base.cm__outbox where org_id = ${s.orgId} and topic = 'staff_notifications/webhook_removed'`);
    assert.deepEqual(notices.rows.map((r) => r.recipient), ["owner@shop.example"]);
    assert.equal(notices.rows[0].payload.topic, "menus/create");
    assert.match(notices.rows[0].payload.reason, /four hours/);
  });
});
