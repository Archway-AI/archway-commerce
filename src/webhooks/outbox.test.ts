// Outbox delivery against a real Postgres and a local HTTP receiver that verifies each request the way the storefront's
// webhook route does (app/api/webhooks/shopify/route.ts, copied below).
import assert from "node:assert/strict";
import crypto, { randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { outbox } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
const ADMIN = testKey("outbox-admin");
import { OutboxNotConfigured, backoffMs, deliverOutbox, outboxConfigFromEnv, outboxRoutes, settleBackgroundDeliveries, signBody } from "./outbox.ts";

const SECRET = "whsec-shopify-fixture";

// Verbatim from the storefront route's verifyWebhook.
function verifyWebhook(body: string, hmacHeader: string | null, secret: string): boolean {
  if (!hmacHeader) return false;
  const expected = crypto.createHmac("sha256", secret).update(body, "utf8").digest();
  const received = Buffer.from(hmacHeader, "base64");
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

type Received = { topic: string | undefined; webhookId: string | undefined; shopDomain: string | undefined; contentType: string | undefined; bypass: string | undefined; body: string; verified: boolean };

/** Stands in for the storefront: verifies the signature, records the request, answers with the next scripted status. */
async function receiver() {
  const received: Received[] = [];
  const script = { status: 200, delayMs: 0 };
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const hmac = req.headers["x-shopify-hmac-sha256"];
    const verified = verifyWebhook(body, typeof hmac === "string" ? hmac : null, SECRET);
    received.push({
      topic: req.headers["x-shopify-topic"] as string | undefined, webhookId: req.headers["x-shopify-webhook-id"] as string | undefined,
      shopDomain: req.headers["x-shopify-shop-domain"] as string | undefined, contentType: req.headers["content-type"], bypass: req.headers["x-vercel-protection-bypass"] as string | undefined, body, verified,
    });
    if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs));
    const status = verified ? script.status : 401;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status >= 400 ? { error: "nope" } : { success: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/api/webhooks/shopify`, received, script,
    close: () => new Promise<void>((r) => {
      if (!server.listening) return r();
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}

describe("storefront webhook delivery", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let store: Awaited<ReturnType<typeof receiver>>;
  const config = () => ({ fetch, url: store.url, secret: SECRET, shopDomain: "archway.test" });
  const rowsOf = () => t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId));
  /** Queues a row. With `at`, the row is made on that (test) clock, so a test that pins deliverOutbox's `now` never compares it with the database's clock. */
  const queue = async (topic: string, payload: object = { id: 1, handle: "tee" }, at?: Date) => {
    const id = randomUUIDv7();
    await t.db.insert(outbox).values({ orgId: shop.orgId, id, topic, payload, ...(at ? { createdAt: at, nextAttemptAt: at } : {}) });
    return id;
  };

  before(async () => { t = await testDatabase("obx"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    await t.db.delete(outbox); // the deliverer serves every org, so each test starts with an empty outbox
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, ADMIN);
    store = await receiver();
  });
  afterEach(async () => { await settleBackgroundDeliveries(); await store.close(); });

  test("the signature is base64 HMAC-SHA256 of the exact body, matching a vector computed with openssl", () => {
    const body = '{"id":1000000000000001,"handle":"tee-2","admin_graphql_api_id":"gid://shopify/Product/1000000000000001"}';
    assert.equal(signBody(body, SECRET), "SO9qjR6bYtZWfVqBn6EYAHlNivnRVt+PSxHU8T7+Ko4=");
    assert.ok(verifyWebhook(body, signBody(body, SECRET), SECRET));
    assert.ok(!verifyWebhook(body + " ", signBody(body, SECRET), SECRET));
  });

  test("legacy storefront header values are reduced to printable ASCII before delivery", async () => {
    await queue("products/update");
    const result = await deliverOutbox(t.db, { ...config(), shopDomain: "arch☃way.test", protectionBypass: "a\r\nb" });
    assert.equal(result.delivered, 1);
    assert.equal(store.received[0].shopDomain, "archway.test");
    assert.equal(store.received[0].bypass, "ab");
  });

  test("a pending row is sent once, signed, with Shopify's headers, and marked delivered", async () => {
    const id = await queue("products/update", { id: 1000000000000001, handle: "tee-2", admin_graphql_api_id: "gid://shopify/Product/1000000000000001" });
    const result = await deliverOutbox(t.db, config());
    assert.deepEqual(result, { claimed: 1, delivered: 1, failed: 0 });

    const [hit] = store.received;
    assert.equal(hit.verified, true);
    assert.equal(hit.topic, "products/update");
    assert.equal(hit.webhookId, id);
    assert.equal(hit.shopDomain, "archway.test");
    assert.equal(hit.contentType, "application/json");
    assert.deepEqual(JSON.parse(hit.body), { id: 1000000000000001, handle: "tee-2", admin_graphql_api_id: "gid://shopify/Product/1000000000000001" });
    const [row] = await rowsOf();
    assert.ok(row.deliveredAt);
    assert.equal(row.attempts, 1);
    assert.equal(row.lastError, null);

    assert.deepEqual(await deliverOutbox(t.db, config()), { claimed: 0, delivered: 0, failed: 0 }, "a delivered row is not sent again");
    assert.equal(store.received.length, 1);
  });

  test("rows of other topics stay in the outbox untouched", async () => {
    await queue("orders/create", { id: "9", email: "shopper@example.com" });
    await queue("products/create");
    const result = await deliverOutbox(t.db, config());
    assert.equal(result.claimed, 1);
    assert.deepEqual(store.received.map((r) => r.topic), ["products/create"]);
    const order = (await rowsOf()).find((r) => r.topic === "orders/create")!;
    assert.deepEqual([order.deliveredAt, order.attempts], [null, 0]);
  });

  test("delivers content changes with the storefront topic names and only sends policy shop updates", async () => {
    const expected = [];
    for (const resource of ["pages", "blogs", "articles", "menus", "metaobjects"]) {
      for (const verb of ["create", "update", "delete"]) {
        const topic = `${resource}/${verb}`;
        await queue(topic);
        const legacy = ["pages/create", "pages/update", "articles/update"].includes(topic);
        expected.push(resource === "metaobjects" || legacy ? topic : `archway/${topic}`);
      }
    }
    await queue("shop/update", { policy: "privacy", deleted: true });
    expected.push("shop/update");
    const other = await queue("shop/update", { email: "owner@example.com" });

    assert.deepEqual(await deliverOutbox(t.db, config()), { claimed: expected.length, delivered: expected.length, failed: 0 });
    assert.deepEqual(store.received.map((r) => r.topic).sort(), expected.sort());
    assert.ok(store.received.every((r) => r.verified));
    assert.equal((await rowsOf()).find((r) => r.id === other)?.attempts, 0);
  });

  test("content invalidations send only the resource id, including previously queued rows", async () => {
    const privateFields = { title: "Unpublished title", handle: "hidden", blog_handle: "parent", seo_title: "Preview", body_html: "Draft" };
    const resources = ["pages", "blogs", "articles", "menus", "metaobjects"];
    const bodies = new Map<string, object>();
    for (const resource of resources) {
      for (const verb of ["create", "update", "delete"]) {
        const id = resource === "metaobjects" ? "gid://shopify/Metaobject/27" : 27;
        bodies.set(await queue(`${resource}/${verb}`, { id, ...privateFields }), { id });
      }
    }
    bodies.set(await queue("shop/update", { policy: "privacy", ...privateFields }), {});
    assert.equal((await deliverOutbox(t.db, config())).delivered, bodies.size);
    for (const hit of store.received) {
      assert.ok(hit.verified);
      assert.deepEqual(JSON.parse(hit.body), bodies.get(hit.webhookId!), hit.topic);
    }
  });

  test("on a pinned clock a row is due exactly from its next attempt time, to the millisecond", async () => {
    const at = new Date();
    await queue("products/update", undefined, new Date(at.getTime() + 1));
    assert.equal((await deliverOutbox(t.db, config(), { now: at })).claimed, 0, "one millisecond early");
    assert.equal((await deliverOutbox(t.db, config(), { now: new Date(at.getTime() + 1) })).claimed, 1, "on the millisecond");
  });

  test("a 500 is retried after 30 s, then 60 s, and the row is delivered when the receiver recovers", async () => {
    // One clock: the row is due at `start` and every delivery below is judged at a time derived from `start`. The row used to be given the
    // database's now() and judged against this process's clock, which differs by under a millisecond and skipped the row now and then.
    const start = new Date();
    await queue("products/update", undefined, start);
    store.script.status = 500;
    assert.deepEqual(await deliverOutbox(t.db, config(), { now: start }), { claimed: 1, delivered: 0, failed: 1 });
    let [row] = await rowsOf();
    assert.equal(row.attempts, 1);
    assert.equal(row.deliveredAt, null);
    assert.match(row.lastError!, /^HTTP 500/);
    assert.equal(row.nextAttemptAt.getTime(), start.getTime() + 30_000);

    assert.equal((await deliverOutbox(t.db, config(), { now: new Date(start.getTime() + 29_000) })).claimed, 0, "not due yet");
    assert.equal(store.received.length, 1);

    const second = new Date(start.getTime() + 31_000);
    assert.equal((await deliverOutbox(t.db, config(), { now: second })).failed, 1);
    [row] = await rowsOf();
    assert.equal(row.attempts, 2);
    assert.equal(row.nextAttemptAt.getTime(), second.getTime() + 60_000);

    store.script.status = 200;
    const third = new Date(second.getTime() + 61_000);
    assert.equal((await deliverOutbox(t.db, config(), { now: third })).delivered, 1);
    [row] = await rowsOf();
    assert.deepEqual([row.attempts, row.lastError], [3, null]);
    assert.equal(row.deliveredAt?.getTime(), third.getTime());
    assert.equal(new Set(store.received.map((r) => r.webhookId)).size, 1, "every retry carries the same webhook id");
  });

  test("the wait doubles up to one hour", () => {
    assert.deepEqual([1, 2, 3, 4, 8, 20].map(backoffMs), [30_000, 60_000, 120_000, 240_000, 3_600_000, 3_600_000]);
  });

  test("an unreachable receiver is a failure with a reason, not a crash", async () => {
    await queue("products/update");
    await store.close();
    const result = await deliverOutbox(t.db, config());
    assert.equal(result.failed, 1);
    const [row] = await rowsOf();
    assert.equal(row.attempts, 1);
    assert.ok(row.lastError && row.lastError.length > 0);
  });

  test("a receiver that rejects the signature gets the row back for retry", async () => {
    await queue("products/update");
    const result = await deliverOutbox(t.db, { ...config(), secret: "a-different-secret" });
    assert.equal(result.failed, 1);
    assert.match((await rowsOf())[0].lastError!, /^HTTP 401/);
  });

  test("two deliverers at once never send one row twice", async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => queue("products/update")));
    store.script.delayMs = 150;
    const [a, b, c] = await Promise.all([
      deliverOutbox(t.db, config(), { limit: 3 }), deliverOutbox(t.db, config(), { limit: 3 }), deliverOutbox(t.db, config(), { limit: 3 }),
    ]);
    assert.equal(a.claimed + b.claimed + c.claimed, 8);
    assert.equal(a.delivered + b.delivered + c.delivered, 8);
    const sent = store.received.map((r) => r.webhookId!);
    assert.equal(sent.length, 8, "eight sends for eight rows");
    assert.deepEqual([...sent].sort(), [...ids].sort());
    assert.ok((await rowsOf()).every((r) => r.attempts === 1 && r.deliveredAt));
  });

  test("without a URL or secret nothing is claimed and no attempt is counted", async () => {
    await queue("products/update");
    await assert.rejects(deliverOutbox(t.db, { shopDomain: "archway.test", secret: SECRET }), OutboxNotConfigured);
    await assert.rejects(deliverOutbox(t.db, { shopDomain: "archway.test", url: store.url }), OutboxNotConfigured);
    assert.deepEqual([(await rowsOf())[0].attempts, store.received.length], [0, 0]);
  });

  test("POST and GET /internal/outbox/deliver need the cron secret", async () => {
    await queue("products/update");
    const app = new Hono().route("/", outboxRoutes(t.db, { cronSecret: "cron-secret-value", config: config() }));
    const call = (method: string, authorization?: string) => app.request("/internal/outbox/deliver", { method, headers: authorization ? { authorization } : {} });
    assert.equal((await call("POST")).status, 401);
    assert.equal((await call("POST", "Bearer wrong")).status, 401);
    assert.equal((await call("POST", "cron-secret-value")).status, 401);
    assert.equal(store.received.length, 0);

    const res = await call("POST", "Bearer cron-secret-value");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { claimed: 1, delivered: 1, failed: 0 });
    await queue("products/update");
    assert.deepEqual(await (await call("GET", "Bearer cron-secret-value")).json(), { claimed: 1, delivered: 1, failed: 0 }, "Vercel cron calls with GET");

    const unset = new Hono().route("/", outboxRoutes(t.db, { config: config() }));
    assert.equal((await unset.request("/internal/outbox/deliver", { method: "POST", headers: { authorization: "Bearer " } })).status, 401);
    const unconfigured = new Hono().route("/", outboxRoutes(t.db, { cronSecret: "cron-secret-value", config: { shopDomain: "x" } }));
    assert.equal((await unconfigured.request("/internal/outbox/deliver", { method: "POST", headers: { authorization: "Bearer cron-secret-value" } })).status, 503);
  });

  test("end to end: an admin update is delivered and the receiver accepts it", async () => {
    const admin = new Hono().route("/", adminRoutes(t.db, {}));
    const res = await admin.request(`/admin/v1/orgs/${shop.orgId}/products`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Cap", handle: "cap", vendor: "Archway" }),
    });
    const created = await res.json() as { id: string; legacyId: number; version: number };
    const update = await admin.request(`/admin/v1/orgs/${shop.orgId}/products/${created.id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: created.version, title: "Cap (blue)", handle: "cap-blue" }),
    });
    assert.equal(update.status, 200);

    const result = await deliverOutbox(t.db, config());
    assert.deepEqual(result, { claimed: 3, delivered: 3, failed: 0 }); // create, then update under the new handle and the old one
    assert.ok(store.received.every((r) => r.verified));
    const sent = store.received.map((r) => [r.topic, JSON.parse(r.body).handle, JSON.parse(r.body).admin_graphql_api_id]).sort();
    const gid = `gid://shopify/Product/${created.legacyId}`;
    assert.deepEqual(sent, [["products/create", "cap", gid], ["products/update", "cap", gid], ["products/update", "cap-blue", gid]]);
  });

  describe("inline delivery after an admin write", () => {
    const TOKEN = ADMIN;
    const inline = () => new Hono().route("/", adminRoutes(t.db, { outbox: config() }));
    const create = (admin: Hono) => admin.request(`/admin/v1/orgs/${shop.orgId}/products`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Cap", handle: "cap", vendor: "Archway" }),
    });
    /** Waits for a background send, which no test can await directly. */
    const until = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail("timed out waiting for the background delivery");
    };

    test("a write is delivered right after it commits, without the cron route, and the response does not wait for the send", async () => {
      store.script.delayMs = 400;
      const res = await create(inline());
      assert.equal(res.status, 201);
      assert.ok((await rowsOf()).every((r) => r.deliveredAt === null), "the response came back while the send was still in flight");

      await until(async () => (await rowsOf()).every((r) => r.deliveredAt !== null));
      const [row] = await rowsOf();
      assert.equal(row.attempts, 1);
      assert.equal(store.received.length, 1);
      assert.equal(store.received[0].verified, true);
      assert.equal(store.received[0].topic, "products/create");

      assert.deepEqual(await deliverOutbox(t.db, config()), { claimed: 0, delivered: 0, failed: 0 }, "the backstop finds nothing left, so nothing is sent twice");
      assert.equal(store.received.length, 1);
    });

    test("a failed inline send leaves the row pending, and the backstop sends it once it is due", async () => {
      store.script.status = 500;
      const res = await create(inline());
      assert.equal(res.status, 201, "the write stands even though the send failed");
      await until(async () => (await rowsOf()).every((r) => r.lastError !== null));
      const [failed] = await rowsOf();
      assert.equal(failed.deliveredAt, null);
      assert.equal(failed.attempts, 1);
      assert.match(failed.lastError ?? "", /HTTP 500/);

      store.script.status = 200;
      const retry = await deliverOutbox(t.db, config(), { now: new Date(Date.now() + backoffMs(1) + 1000) });
      assert.deepEqual(retry, { claimed: 1, delivered: 1, failed: 0 });
      assert.ok((await rowsOf())[0].deliveredAt);
    });

    test("a refused write sends nothing, and without a storefront URL the rows wait for the cron route", async () => {
      const refused = await inline().request(`/admin/v1/orgs/${shop.orgId}/products`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ handle: "no-title" }),
      });
      assert.equal(refused.status, 400);
      const unconfigured = new Hono().route("/", adminRoutes(t.db, { outbox: { shopDomain: "archway.test" } }));
      assert.equal((await create(unconfigured)).status, 201);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(store.received.length, 0);
      const rows = await rowsOf();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].attempts, 0);
    });
  });

  test("the protection-bypass header is sent only when the secret is set, and the env var feeds it", async () => {
    await queue("products/update");
    await deliverOutbox(t.db, config());
    assert.equal(store.received[0].bypass, undefined);

    await queue("products/update");
    await deliverOutbox(t.db, { ...config(), protectionBypass: "bypass-secret-fixture" });
    assert.equal(store.received[1].bypass, "bypass-secret-fixture");
    assert.equal(store.received[1].verified, true);

    assert.equal(outboxConfigFromEnv({ ARCHWAY_STOREFRONT_PROTECTION_BYPASS: "from-env" }).protectionBypass, "from-env");
    assert.equal(outboxConfigFromEnv({}).protectionBypass, undefined);
  });
});
