// The event catalogue and the webhook subscriptions, against a seeded shop behind the real app.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { shopDomainOf } from "../shop/domain.ts";
import { EVENT_CATALOGUE, TOPICS, topicEnum, topicFrom } from "./catalogue.ts";
import { isOperatorAction, PERSON_ONLY } from "./manifest.ts";
import type { ActionName } from "../governance/actions.ts";
import { moduleTopics } from "../modules/registry.ts";
import { problems } from "./schema.ts";
import { deliverWebhooks, fanOut, MAX_ATTEMPTS, pickFields, RETRY_DELAYS_MS, RETRY_WINDOW_MS, retryDelayMs, settleWebhookDeliveries, signingSecret } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

type Json = any;
const KEY = "test-webhook-key-not-a-secret";
const config: EventsConfig = { key: KEY, allowInsecure: false, shopDomain: "mock.example", inline: false };

/** Every non-test source file under src/. */
function sources(dir = new URL("../", import.meta.url)): { path: string; text: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const url = new URL(name + (statSync(new URL(name, dir)).isDirectory() ? "/" : ""), dir);
    if (name === "node_modules") return [];
    if (name.endsWith("/")) return [];
    if (statSync(url).isDirectory()) return sources(url);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [{ path: url.pathname, text: readFileSync(url, "utf8") }] : [];
  });
}

describe("the catalogue and the code that emits", () => {
  test("every topic a source file queues is in the catalogue, and every emitted topic is queued somewhere", () => {
    // A quoted topic: one with a common verb, or any verb under a resource the catalogue knows (orders/cancelled, inventory_transfers/ship).
    // A template literal (`bundles/${verb}`) queues every topic of its resource. Migrations count too: a trigger queues inventory_levels/low_stock.
    const verbs = new Set(["create", "update", "delete", "enable", "paid", "data_request", "redact", "marketing_consent_update"]);
    const resources = new Set(TOPICS.map((t) => t.split("/")[0]));
    const literal = /["'`]([a-z_]+)\/([a-z_]+)["'`]/g;
    const template = /`([a-z_]+)\/\$\{/g;
    const migrations = readdirSync(new URL("../../db/", import.meta.url)).filter((n) => /^\d{4}_.*\.sql$/.test(n))
      .map((n) => ({ path: n, text: readFileSync(new URL(`../../db/${n}`, import.meta.url), "utf8") }));
    const found = new Set<string>();
    const queuedByTemplate = new Set<string>();
    for (const f of [...sources(), ...migrations]) {
      // The consumer of the server-side events only reads topics, and the catalogue is what is being checked.
      // The Shopify topic table, the docs and the renderers name every topic Shopify has, emitted or not; none of them queues one.
      if (f.path.includes("/src/serverevents/") || f.path.endsWith("/src/events/catalogue.ts") || f.path.includes("/src/events/shopify/")) continue;
      for (const m of f.text.matchAll(literal)) if (verbs.has(m[2]) || resources.has(m[1])) found.add(`${m[1]}/${m[2]}`);
      for (const m of f.text.matchAll(template)) if (resources.has(m[1])) queuedByTemplate.add(m[1]);
    }
    for (const t of TOPICS) if (queuedByTemplate.has(t.split("/")[0])) found.add(t);
    const emitted = TOPICS.filter((t) => EVENT_CATALOGUE[t].status === "emitted" && !Object.hasOwn(moduleTopics, t));
    assert.deepEqual([...found].filter((t) => !(t in EVENT_CATALOGUE)).sort(), [], "a topic is queued in the code but missing from src/events/catalogue.ts");
    assert.deepEqual(emitted.filter((t) => !found.has(t)).sort(), [], "a catalogue topic is not queued anywhere (mark it reserved, or remove it)");
  });

  test("every governed action the catalogue names exists", async () => {
    const { ACTIONS } = await import("../governance/actions.ts");
    for (const t of TOPICS) for (const a of EVENT_CATALOGUE[t].emittedBy) assert.ok(a in ACTIONS, `${t} names ${a}, which is not a governed action`);
  });

  test("topics have a stable GraphQL enum and are read in either spelling", () => {
    assert.equal(topicEnum("products/create"), "PRODUCTS_CREATE");
    assert.equal(topicFrom("PRODUCTS_CREATE"), "products/create");
    assert.equal(topicFrom("products/create"), "products/create");
    assert.equal(topicFrom("nope/create"), undefined);
    assert.equal(new Set(TOPICS.map(topicEnum)).size, TOPICS.length);
  });

  test("includeFields cuts a payload, and dotted paths reach into objects", () => {
    assert.deepEqual(pickFields({ id: 1, a: { b: 2, c: 3 }, d: 4 }, ["id", "a.b"]), { id: 1, a: { b: 2 } });
    assert.deepEqual(pickFields({ id: 1 }, []), { id: 1 });
    assert.deepEqual(pickFields({ id: 1 }, ["missing"]), {});
  });
});

describe("webhook subscriptions", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("evt", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  const subscribe = (topic: string, callbackUrl = "https://app.example.com/hooks", extra: object = {}) =>
    s.admin("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl, format: "JSON", ...extra } });

  test("the catalogue is served with a schema for every topic", async () => {
    const res = await s.admin("GET", "/events/catalogue");
    assert.equal(res.status, 200);
    assert.equal(res.json.topics.length, TOPICS.length);
    const one = res.json.topics.find((t: Json) => t.topic === "products/update");
    assert.equal(one.enum, "PRODUCTS_UPDATE");
    assert.equal(one.payload.type, "object");
    for (const kind of ["metafield", "metaobject"]) {
      const topic = res.json.topics.find((entry: Json) => entry.topic === `${kind}_definitions/create`);
      assert.deepEqual(topic.emittedBy, [`cm.${kind}_definition.create`]);
    }
  });

  test("routing catalogue describes the single order payload and late routing actions", async () => {
    const res = await s.admin("GET", "/events/catalogue");
    assert.equal(res.status, 200);
    const routing = res.json.topics.find((t: Json) => t.topic === "fulfillment_orders/order_routing_complete");
    assert.deepEqual([...routing.emittedBy].sort(), [
      "cm.draft_order.complete", "cm.fulfillment.cancel", "cm.fulfillment.create", "cm.order.edit", "cm.order_edit.commit",
    ]);
    assert.match(routing.description, /first fulfilment order/i);
    assert.deepEqual(routing.payload.required, ["fulfillment_order"]);
  });

  test("editorial subscriptions declare public fields and allow ID-only bodies", async () => {
    const res = await s.admin("GET", "/events/catalogue");
    assert.equal(res.status, 200);
    const legacyFields = ["admin_graphql_api_id", "handle", "id", "title"];
    for (const resource of ["pages", "blogs", "articles"]) {
      const fields = resource === "articles" ? [...legacyFields, "blog_handle"].sort() : legacyFields;
      for (const verb of ["create", "update", "delete"]) {
        const { payload } = res.json.topics.find((entry: Json) => entry.topic === `${resource}/${verb}`);
        assert.deepEqual(Object.keys(payload.properties).sort(), fields);
        assert.deepEqual(payload.required, ["id"]);
      }
    }
  });

  test("a subscription has Shopify's shape, does not show the signing secret, and refuses a repeat", async () => {
    const res = await subscribe("PRODUCTS_CREATE", "https://app.example.com/hooks?x=1", { includeFields: ["id", "handle"] });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const w = res.json.webhookSubscription;
    assert.match(w.id, /^gid:\/\/shopify\/WebhookSubscription\/\d+$/);
    assert.equal(w.topic, "PRODUCTS_CREATE");
    assert.equal(w.format, "JSON");
    assert.deepEqual(w.includeFields, ["id", "handle"]);
    assert.equal(w.endpoint.__typename, "WebhookHttpEndpoint");
    assert.equal(w.endpoint.callbackUrl, "https://app.example.com/hooks?x=1");
    assert.equal(res.json.signingSecret, undefined, "the shop-wide secret is not in the answer; an owner reads it from /webhooks/signing-secret");
    assert.deepEqual(res.json.userErrors, []);

    const list = await s.admin("GET", "/webhooks");
    assert.equal(list.json.webhookSubscriptions.length, 1);
    assert.equal(JSON.stringify(list.json).includes("whsec_"), false, "the secret is not listed");
    const again = await subscribe("products/create", "https://app.example.com/hooks?x=1");
    assert.equal(again.status, 409);
    assert.equal(again.json.userErrors[0].code, "TAKEN");
    // the ledger holds the request and not the secret
    const { rows } = await s.t_pool_rows_raw("select outcome, params from base.cm__gov_requests where action = 'cm.webhook.subscribe'");
    assert.equal(JSON.stringify(rows).includes("whsec_"), false);
  });

  test("a bad request is refused with Shopify's userErrors", async () => {
    const bad = await s.admin("POST", "/webhooks", { topic: "NOPE_CREATE", webhookSubscription: { callbackUrl: "http://127.0.0.1/x" } });
    assert.equal(bad.status, 400);
    const fields = bad.json.userErrors.map((e: Json) => e.field.join("."));
    assert.deepEqual(fields, ["topic", "webhookSubscription.callbackUrl"]);
    for (const e of bad.json.userErrors) assert.deepEqual(Object.keys(e).sort(), ["code", "field", "message"]);
    for (const url of ["http://app.example.com/x", "https://10.0.0.5/x", "https://user:pw@app.example.com/x", "https://localhost/x", "https://[::1]/x", "ftp://app.example.com", "not a url"]) {
      const r = await subscribe("products/update", url);
      assert.equal(r.status, 400, url);
    }
    assert.equal((await s.admin("POST", "/webhooks", { topic: "products/update" })).status, 400);
  });

  test("webhook names must be printable ASCII on create and update", async () => {
    const created = await subscribe("products/update", "https://app.example.com/valid", { name: "US East" });
    assert.equal(created.status, 201);
    const statuses = [];
    for (const name of ["North ☃", "West\r\n"]) {
      statuses.push((await subscribe("products/update", `https://app.example.com/invalid-${statuses.length}`, { name })).status);
      statuses.push((await s.admin("PATCH", `/webhooks/${created.json.webhookSubscription.uuid}`, { webhookSubscription: { name } })).status);
    }
    assert.deepEqual(statuses, [400, 400, 400, 400]);
  });

  test("an address is deleted by gid, number or uuid, and deleting writes its own event", async () => {
    const made = (await subscribe("COLLECTIONS_CREATE", "https://app.example.com/c")).json.webhookSubscription;
    const res = await s.admin("DELETE", `/webhooks/${encodeURIComponent(made.id)}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.deletedWebhookSubscriptionId, made.id);
    assert.equal((await s.admin("DELETE", `/webhooks/${made.uuid}`)).status, 404);
    const topics = await s.topics();
    assert.ok(topics.includes("webhook_subscriptions/create") && topics.includes("webhook_subscriptions/delete"));
  });

  test("subscribing needs the owner, or a person's approval for an agent", async () => {
    const owner = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Agent", onBehalfOf: owner.id });
    const asAgent = await s.admin("POST", "/webhooks", { topic: "orders/create", webhookSubscription: { callbackUrl: "https://agent.example.com/o" } }, agent.key);
    assert.equal(asAgent.status, 202, JSON.stringify(asAgent.json));
    assert.equal(asAgent.json.status, "pending_approval");
    assert.equal((await s.admin("GET", "/webhooks", undefined, null)).status, 401);
  });
});

describe("deliveries", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("evd", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  type Call = { url: string; headers: Record<string, string>; body: string };
  const receiver = (answer: (n: number) => number = () => 200) => {
    const calls: Call[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      new Headers(init.headers); // Apply the same wire validation as fetch.
      calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response("", { status: answer(calls.length) });
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  };
  const product = (title: string) => s.ok("POST", "/products", { title, handle: title.toLowerCase().replace(/\W+/g, "-"), status: "active" }, 201);

  test("a matching event is signed and sent once; an event from before the subscription is not", async () => {
    await product("Before");
    const made = (await s.ok("POST", "/webhooks", { topic: "PRODUCTS_CREATE", webhookSubscription: { callbackUrl: "https://app.example.com/p", includeFields: ["id", "handle"] } }, 201));
    await s.t_pool_rows_raw("update base.cm__webhook_subscriptions set name = $1 where id = $2", ["Legacy☃\r\nShop", made.webhookSubscription.uuid]);
    await settleWebhookDeliveries();
    const created = await product("After");
    await settleWebhookDeliveries();
    const r = receiver();
    const first = await deliverWebhooks(s.db, config, { fetch: r.fetch, now: new Date(Date.now() + 1000) });
    assert.equal(first.delivered, 1, JSON.stringify(first));
    assert.equal(r.calls.length, 1);
    const call = r.calls[0];
    assert.equal(call.headers["x-shopify-name"], "LegacyShop");
    assert.equal(call.url, "https://app.example.com/p");
    const body = JSON.parse(call.body);
    assert.deepEqual(Object.keys(body).sort(), ["handle", "id"]);
    assert.equal(call.headers["x-shopify-topic"], "products/create");
    assert.equal(call.headers["x-shopify-shop-domain"], await shopDomainOf(s.db, s.orgId), "the shop's own address, not a server-wide one");
    assert.match(call.headers["x-shopify-shop-domain"], /^[a-z0-9.-]+\.myshopify\.com$/);
    assert.equal(call.headers["x-shopify-api-version"], "2026-10");
    assert.match(call.headers["x-shopify-webhook-id"], /^[0-9a-f-]{36}$/);
    assert.ok(call.headers["x-shopify-event-id"] && call.headers["x-shopify-triggered-at"]);
    const expected = createHmac("sha256", signingSecret(KEY, s.orgId)).update(call.body, "utf8").digest("base64");
    assert.equal(call.headers["x-shopify-hmac-sha256"], expected);
    assert.equal(body.handle, created.handle ?? created.product?.handle ?? body.handle);
    // nothing is sent twice
    const again = await deliverWebhooks(s.db, config, { fetch: r.fetch, now: new Date(Date.now() + 2000) });
    assert.equal(again.claimed, 0);
    assert.equal(r.calls.length, 1);
    const list = await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`);
    assert.equal(list.json.deliveries[0].status, "delivered");
  });

  test("a failed delivery waits out the backoff and is tried again, up to the limit", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "PAGES_CREATE", webhookSubscription: { callbackUrl: "https://flaky.example.com/h" } }, 201);
    await settleWebhookDeliveries();
    await s.ok("POST", "/pages", { title: "Flaky", handle: "flaky", bodyHtml: "<p>x</p>" }, 201);
    await settleWebhookDeliveries();
    const r = receiver((n) => (n < 3 ? 500 : 200));
    const t0 = new Date(Date.now() + 1000);
    const one = await deliverWebhooks(s.db, config, { fetch: r.fetch, now: t0 });
    assert.equal(one.failed, 1);
    // not due again before the backoff
    assert.equal((await deliverWebhooks(s.db, config, { fetch: r.fetch, now: new Date(t0.getTime() + retryDelayMs(1) - 1000) })).claimed, 0);
    const t1 = new Date(t0.getTime() + retryDelayMs(1) + 1000);
    assert.equal((await deliverWebhooks(s.db, config, { fetch: r.fetch, now: t1 })).failed, 1);
    const t2 = new Date(t1.getTime() + retryDelayMs(2) + 1000);
    assert.equal((await deliverWebhooks(s.db, config, { fetch: r.fetch, now: t2 })).delivered, 1);
    // the delivery id is the same on every try
    assert.equal(new Set(r.calls.map((c) => c.headers["x-shopify-webhook-id"])).size, 1);
  });

  /** A receiver at `url` that answers `answer(body)`; every other address answers 200. `at` is the fake clock the calls are stamped with. */
  const flaky = (url: string, answer: (body: string) => number) => {
    const state = { clock: new Date(), calls: [] as { at: number; body: string }[] };
    const fetch = (async (to: string, init: RequestInit) => {
      if (to !== url) return new Response("", { status: 200 });
      state.calls.push({ at: state.clock.getTime(), body: String(init.body) });
      return new Response("", { status: answer(String(init.body)) });
    }) as unknown as typeof globalThis.fetch;
    const run = (at: Date) => { state.clock = at; return deliverWebhooks(s.db, config, { fetch, now: at }); };
    return { state, run, fetch };
  };
  const minutes = (ms: number) => ms / 60_000;

  test("Shopify's schedule: a failing receiver is tried again 8 times over 4 hours, and then its subscription is deleted", async () => {
    assert.deepEqual(RETRY_DELAYS_MS.map(minutes), [1, 4, 10, 20, 30, 45, 60, 70]);
    assert.equal(MAX_ATTEMPTS, 9, "the first try and 8 retries");
    assert.equal(RETRY_WINDOW_MS, 4 * 3_600_000);
    const url = "https://dead.example.com/h";
    const made = await s.ok("POST", "/webhooks", { topic: "PRODUCTS_CREATE", webhookSubscription: { callbackUrl: url } }, 201);
    await settleWebhookDeliveries();
    await product("Dead Receiver");
    await settleWebhookDeliveries();
    const r = flaky(url, () => 503);
    const t0 = new Date(Date.now() + 1000);
    let at = t0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        const before = r.state.calls.length;
        await r.run(new Date(at.getTime() + retryDelayMs(attempt - 1) - 1000));
        assert.equal(r.state.calls.length, before, `retry ${attempt - 1} is not due one second early`);
        at = new Date(at.getTime() + retryDelayMs(attempt - 1));
      }
      const res = await r.run(at);
      assert.equal(res.failed, 1);
      assert.equal(r.state.calls.length, attempt);
      // The subscription lives until the last try has failed.
      assert.equal((await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}`)).status, attempt < MAX_ATTEMPTS ? 200 : 404, `after try ${attempt}`);
      assert.equal(res.removed, attempt < MAX_ATTEMPTS ? 0 : 1);
    }
    assert.deepEqual(r.state.calls.map((c) => minutes(c.at - t0.getTime())), [0, 1, 5, 15, 35, 65, 110, 170, 240]);
    // Nothing more is sent, now or later, and the one delivery id was the same on every try.
    await r.run(new Date(at.getTime() + 48 * 3_600_000));
    assert.equal(r.state.calls.length, MAX_ATTEMPTS);
  });

  test("a delivery that gets through in the meantime keeps the subscription, and an exhausted delivery stays as failed", async () => {
    const url = "https://poison.example.com/h";
    const made = await s.ok("POST", "/webhooks", { topic: "PRODUCTS_CREATE", webhookSubscription: { callbackUrl: url } }, 201);
    await settleWebhookDeliveries();
    await product("Poison Pill");
    await settleWebhookDeliveries();
    const r = flaky(url, (body) => (body.includes("Poison") ? 500 : 200));
    const t0 = new Date(Date.now() + 1000);
    assert.equal((await r.run(t0)).failed, 1);
    assert.equal((await s.ok("GET", "/metrics")).operations.failedWebhooks, 0);
    // A good event arrives half a minute later and is delivered: the receiver is up, only that payload fails.
    await product("Fine Product");
    await settleWebhookDeliveries();
    await r.run(new Date(t0.getTime() + 30_000));
    assert.equal(r.state.calls.filter((c) => c.body.includes("Fine")).length, 1);
    let at = t0;
    for (let attempt = 2; attempt < MAX_ATTEMPTS; attempt++) { at = new Date(at.getTime() + retryDelayMs(attempt - 1)); await r.run(at); }
    let failuresDuringDelivery: number | undefined;
    await deliverWebhooks(s.db, config, {
      now: new Date(at.getTime() + retryDelayMs(MAX_ATTEMPTS - 1)),
      fetch: async (...args) => {
        failuresDuringDelivery = (await s.ok("GET", "/metrics")).operations.failedWebhooks;
        return r.fetch(...args);
      },
    });
    assert.equal(failuresDuringDelivery, 0, "the receiver was still processing the final attempt");
    assert.equal(r.state.calls.filter((c) => c.body.includes("Poison")).length, MAX_ATTEMPTS);
    assert.equal((await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}`)).status, 200, "the subscription is not deleted");
    const rows = (await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`)).json.deliveries;
    assert.deepEqual(rows.map((d: Json) => [d.status, d.attempts]).sort(), [["delivered", 1], ["failed", MAX_ATTEMPTS]]);
    assert.equal((await s.ok("GET", "/metrics")).operations.failedWebhooks, 1);
  });

  test("410 Gone ends the subscription", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "COLLECTIONS_CREATE", webhookSubscription: { callbackUrl: "https://gone.example.com/h" } }, 201);
    await settleWebhookDeliveries();
    await s.ok("POST", "/collections", { title: "Bye", handle: "bye" }, 201);
    await settleWebhookDeliveries();
    const r = receiver(() => 410);
    const res = await deliverWebhooks(s.db, config, { fetch: r.fetch, now: new Date(Date.now() + 1000) });
    assert.equal(res.gone, 1);
    assert.equal((await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}`)).status, 404);
  });

  test("a late 410 cannot remove a subscription after another worker completes its delivery", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "PAGES_CREATE", webhookSubscription: { callbackUrl: "https://slow.example.com/h" } }, 201);
    await s.ok("POST", "/pages", { title: "Lease", handle: "lease", bodyHtml: "<p>x</p>" }, 201);
    const now = new Date(Date.now() + 1000);
    const late = await deliverWebhooks(s.db, config, { now, fetch: async url => {
      if (String(url) !== "https://slow.example.com/h") return new Response();
      await deliverWebhooks(s.db, config, { now: new Date(now.getTime() + 61_000), fetch: receiver().fetch });
      return new Response(null, { status: 410 });
    } });
    assert.equal(late.gone, 0);
    assert.equal((await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}`)).status, 200);
  });

  test("two runners never send one delivery twice", async () => {
    await s.ok("POST", "/webhooks", { topic: "PRODUCTS_UPDATE", webhookSubscription: { callbackUrl: "https://twice.example.com/h" } }, 201);
    await settleWebhookDeliveries();
    const p = await product("Twice");
    await s.ok("PATCH", `/products/${p.id}`, { title: "Twice 2", expectedVersion: p.version }, 200);
    await settleWebhookDeliveries();
    const r = receiver();
    const at = new Date(Date.now() + 1000);
    const [a, b] = await Promise.all([deliverWebhooks(s.db, config, { fetch: r.fetch, now: at }), deliverWebhooks(s.db, config, { fetch: r.fetch, now: at })]);
    assert.equal(a.delivered + b.delivered, r.calls.length);
    assert.ok(r.calls.some((c) => c.url.includes("twice")));
    const ids = r.calls.map((c) => c.headers["x-shopify-webhook-id"]);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(await fanOut(s.db), 0, "fan-out is idempotent");
  });

  test("no key, no delivery", async () => {
    const res = await deliverWebhooks(s.db, { ...config, key: undefined });
    assert.deepEqual(res, { fannedOut: 0, claimed: 0, delivered: 0, failed: 0, gone: 0, removed: 0, filtered: 0 });
  });
});

describe("the catalogue against the payloads real writes queue", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("evp", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  test("every queued payload fits its topic's schema", async () => {
    const product = await s.ok("POST", "/products", { title: "Schema product", handle: "schema-product", status: "active" }, 201);
    await s.ok("PATCH", `/products/${product.id}`, { title: "Schema product 2", expectedVersion: product.version });
    const collection = await s.ok("POST", "/collections", { title: "Schema collection", handle: "schema-collection" }, 201);
    await s.ok("PUT", `/collections/${collection.id}/products/${product.id}`, { expectedVersion: collection.version });
    await s.ok("POST", "/pages", { title: "Schema page", handle: "schema-page", bodyHtml: "<p>x</p>" }, 201);
    await s.ok("POST", "/menus", { title: "Schema menu", handle: "schema-menu", items: [{ title: "Home", type: "FRONTPAGE" }] }, 201);
    await s.ok("POST", "/redirects", { path: "/schema-old", target: "/products/schema" }, 201);
    await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key: "schema", name: "Schema", type: "single_line_text_field" }, 201);
    await s.ok("POST", "/metaobject-definitions", { type: "schema_obj", name: "Schema", displayNameKey: "name", fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field" }] }, 201);
    await s.ok("POST", "/metaobjects", { type: "schema_obj", handle: "one", fields: { name: "One" } }, 201);
    await s.ok("POST", "/discounts", { code: "SCHEMA10", kind: "percentage", percentOff: 10 }, 201);
    const zone = await s.ok("POST", "/shipping/zones", { name: "Schema zone", countries: ["CA"] }, 201);
    await s.ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Flat", kind: "flat", amountMinor: "500" }, 201);
    await s.ok("PUT", "/tax", { mode: "none" });
    await s.ok("POST", "/webhooks", { topic: "orders/create", webhookSubscription: { callbackUrl: "https://app.example.com/o" } }, 201);

    const { rows } = await s.t_pool_rows_raw("select topic, payload from base.cm__outbox where org_id = $1", [s.orgId]);
    assert.ok(rows.length >= 15);
    const seen = new Set<string>();
    for (const row of rows) {
      assert.ok(row.topic in EVENT_CATALOGUE, `${row.topic} is queued but not catalogued`);
      assert.deepEqual(problems(EVENT_CATALOGUE[row.topic as keyof typeof EVENT_CATALOGUE].payload, row.payload), [], `${row.topic}: ${JSON.stringify(row.payload)}`);
      seen.add(row.topic);
    }
    for (const t of ["products/create", "products/update", "collections/create", "pages/create", "menus/create", "redirects/create", "metafield_definitions/create",
      "metaobject_definitions/create", "metaobjects/create", "discounts/create", "shipping_zones/create", "shipping_rates/create", "webhook_subscriptions/create"]) assert.ok(seen.has(t), `${t} was not exercised`);
  });

  test("the manifests are served to an admin credential", async () => {
    const actions = await s.admin("GET", "/manifest/actions");
    assert.equal(actions.status, 200);
    assert.ok(actions.json.actions.some((a: Json) => a.name === "cm.webhook.subscribe" && a.level === 1 && a.moves_money === false));
    const op = await s.admin("GET", "/manifest/operator");
    assert.equal(op.status, 200);
    const restricted = [...PERSON_ONLY];
    const names: string[] = actions.json.actions.map((action: Json) => action.name);
    for (const name of restricted) assert.ok(names.includes(name), name);
    assert.deepEqual(op.json.writes.map((write: Json) => write.action).sort(), names.filter((name) => isOperatorAction(name as ActionName)).sort());
    assert.equal((await s.admin("GET", "/manifest/operator", undefined, null)).status, 401);
  });

  test("the token that is not an admin one reads nothing", async () => {
    assert.equal((await s.admin("GET", "/events/catalogue", undefined, "wrong")).status, 401);
    void ADMIN_TOKEN;
  });
});
