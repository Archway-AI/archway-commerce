import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { registerClient, shopNumber } from "../customer/clients.ts";
import { FakeStripe, seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { customerApp, REDIRECT } from "../customer/test-support.ts";
import { createShopApp } from "../server.ts";
import { setLogSink } from "../ops/log.ts";

describe("public route quotas", () => {
  let s: MockShop;
  let sends = 0;
  const restore = setLogSink(() => {});
  const trust = process.env.TRUST_PROXY;
  before(async () => {
    process.env.TRUST_PROXY = "true";
    s = await mockShop("public_rate", { events: {
      key: "test-webhook-key", allowInsecure: true, inline: false,
      fetch: async () => { sends++; return new Response("ok"); },
    } });
  });
  after(async () => {
    restore();
    if (trust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = trust;
    await s?.dropAll();
  });

  const token = "prototype-not-a-secret";
  const post = { method: "POST" };
  const cases = [
    { path: "/api/collect", limit: 600, status: 202, body: { token, consent: { analytics: true }, events: [
      { event_id: "quota-collect", name: "page_viewed", timestamp: new Date().toISOString(), clientId: "client", sessionId: "session" },
    ] } },
    { path: "/.well-known/shopify/fec/produce", limit: 600, status: 202, body: { events: [
      { payload: { event_name: "page_rendered", event_id: "quota-fec", unique_token: "client", visit_token: "session", event_time: Date.now(), analytics_allowed: true } },
    ] } },
    { path: "/cart/99999999:1", limit: 60, status: 302 },
    { path: `/feeds/google/products.csv?token=${token}`, limit: 30, status: 200 },
    { path: "/admin/oauth/access_token", limit: 60, status: 400, body: {} },
    { path: "/authentication/1/oauth/token", limit: 60, status: 401, body: {} },
  ];
  for (const { path, limit, status, body } of cases) {
    test(`${path.split("?")[0]} admits ${limit} requests per minute per client`, async () => {
      const app = path.startsWith("/authentication/") ? customerApp(s.db, new FakeStripe()).app : s.app;
      const request = (headers: Record<string, string>) => app.request(path, {
        headers, ...(body && { ...post, body: JSON.stringify(body) }),
      });
      const client = { "x-real-ip": "192.0.2.1" };
      for (let i = 0; i < limit; i++) assert.equal((await request(client)).status, status);
      const refused = await request({ "x-forwarded-for": "192.0.2.3, 192.0.2.1" });
      assert.equal(refused.status, 429);
      const spoofedRealIp = await request({ "x-real-ip": "198.51.100.99", "x-forwarded-for": "192.0.2.3, 192.0.2.1" });
      assert.equal(spoofedRealIp.status, 429);
      const wait = Number(refused.headers.get("Retry-After"));
      assert.ok(wait > 0 && wait <= 60);
      assert.equal((await request({ "x-real-ip": "192.0.2.2" })).status, status);
      assert.equal((await request({})).status, status);
    });
  }

  for (const path of ["/authentication/1/oauth/token", "/admin/oauth/access_token"]) {
    test(`${path} counts unknown clients refused by the production dispatcher`, async () => {
      const app = await createShopApp(s.db, { env: {} });
      const request = () => app.request(path, {
        method: "POST", headers: { "x-real-ip": "192.0.2.1", "content-type": "application/x-www-form-urlencoded" },
        body: "client_id=unknown",
      });
      for (let i = 0; i < 60; i++) assert.ok([401, 404].includes((await request()).status));
      const refused = await request();
      assert.equal(refused.status, 429);
      assert.ok(Number(refused.headers.get("Retry-After")) > 0);
    });
  }

  for (const isPublic of [false, true]) {
    test(`customer OAuth isolates ${isPublic ? "public" : "confidential"} clients sharing an IP across shops`, async () => {
      const { app } = customerApp(s.db, new FakeStripe());
      async function client(orgId: string) {
        const { clientId, clientSecret } = await registerClient(s.db, orgId, { redirectUris: [REDIRECT], public: isPublic });
        return (secret = clientSecret) => app.request(`/authentication/${shopNumber(orgId)}/oauth/token`, {
          method: "POST", headers: { "x-real-ip": "192.0.2.11" },
          body: new URLSearchParams({ client_id: clientId, ...(secret && { client_secret: secret }), grant_type: "unsupported" }),
        });
      }
      const a = await client(s.orgId);
      const b = await client((await seedShop(s.db)).orgId);
      if (!isPublic) {
        for (let i = 0; i < 60; i++) assert.equal((await a("wrong")).status, 401);
        const denied = await b("wrong");
        assert.equal(denied.status, 429);
        assert.ok(Number(denied.headers.get("Retry-After")) > 0);
      }
      // Reach grant validation without minting hundreds of tokens.
      const limit = isPublic ? 120 : 600;
      for (let i = 0; i < limit; i++) assert.equal((await a()).status, 400);
      const refused = await a();
      assert.equal(refused.status, 429);
      assert.ok(Number(refused.headers.get("Retry-After")) > 0);
      const other = await b();
      assert.equal((await other.json() as { error: string }).error, "unsupported_grant_type");
    });
  }

  test("only five webhook tests per shop in ten minutes across subscriptions", async () => {
    const subscribe = async (suffix: string) => (await s.ok("POST", "/webhooks", {
      topic: "ORDERS_CREATE", webhookSubscription: { callbackUrl: `http://127.0.0.1/${suffix}` },
    }, 201)).webhookSubscription.uuid;
    const a = await subscribe("a");
    const b = await subscribe("b");
    const send = (id: string) => s.app.request(`/admin/v1/orgs/${s.orgId}/webhooks/${id}/test`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: "{}",
    });
    for (let i = 0; i < 5; i++) assert.equal((await send(a)).status, 200);
    const refused = await send(b);
    assert.equal(refused.status, 429);
    const wait = Number(refused.headers.get("Retry-After"));
    assert.ok(wait > 540 && wait <= 600);
    assert.equal(sends, 5);
  });
});
