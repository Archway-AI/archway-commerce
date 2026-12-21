import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { tenantRateLimit } from "./tenant-rate-limit.ts";

test("the request budget is opt-in and rejects invalid settings at startup", () => {
  assert.equal(tenantRateLimit({}), undefined);
  assert.equal(tenantRateLimit({ ARCHWAY_TENANT_RATE_LIMIT_BURST: "1" }), undefined);
  for (const value of ["0", "-2", "1.5", "NaN", "1e9", "999999999999999999"]) {
    assert.throws(() => tenantRateLimit({ ARCHWAY_TENANT_RATE_LIMIT_RPM: value }), /RATE_LIMIT_RPM/);
    assert.throws(() => tenantRateLimit({ ARCHWAY_TENANT_RATE_LIMIT_RPM: "1", ARCHWAY_TENANT_RATE_LIMIT_BURST: value }), /RATE_LIMIT_BURST/);
  }
});

function server(rpm: string, burst?: string, maxOrgs?: number) {
  const app = new Hono();
  app.use("*", tenantRateLimit({ ARCHWAY_TENANT_RATE_LIMIT_RPM: rpm, ARCHWAY_TENANT_RATE_LIMIT_BURST: burst }, maxOrgs)!);
  app.get("*", c => c.text("ok"));
  return (orgId?: string, path = "/api/items") => orgId ? withOrg(orgId, () => app.request(path)) : app.request(path);
}

test("concurrent requests consume one budget per shop with a default burst of one minute", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const request = server("2");
  const a = randomUUID(), b = randomUUID();
  const responses = await Promise.all([request(a), request(a), request(a), request(b), request(b)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200, 429, 200, 200]);
});

test("fractional refills survive retries and idle credit is capped at the burst", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const request = server("2", "1");
  const org = randomUUID();
  assert.equal((await request(org)).status, 200);
  t.mock.timers.tick(20_100);
  const blocked = await request(org);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("Retry-After"), "10");
  assert.equal(blocked.headers.get("X-RateLimit-Reset"), "40");
  assert.equal(blocked.headers.get("X-RateLimit-Limit"), "2");
  assert.equal(blocked.headers.get("X-RateLimit-Remaining"), "0");
  t.mock.timers.tick(9899);
  assert.equal((await request(org)).status, 429);
  t.mock.timers.tick(1);
  assert.equal((await request(org)).status, 200);
  t.mock.timers.tick(120_000);
  assert.equal((await request(org)).status, 200);
  assert.equal((await request(org)).status, 429);
});

test("a full limiter evicts the least recently used shop and leaves jobs, callbacks and unbound requests alone", async () => {
  const request = server("1", undefined, 2);
  const a = randomUUID(), b = randomUUID();
  assert.equal((await request(a)).status, 200);
  assert.equal((await request(b)).status, 200);
  assert.equal((await request(a)).status, 429);
  assert.equal((await request(randomUUID())).status, 200);
  assert.equal((await request()).status, 200);
  assert.equal((await request(a, "/internal/outbox/deliver")).status, 200);
  assert.equal((await request(a, "/webhooks/stripe")).status, 200);
  assert.equal((await request(a)).status, 429);
  assert.equal((await request(b)).status, 200);
});

test("shop dispatch throttles A while B succeeds, including on the cached storefront path", async t => {
  const { db, pool, drop } = await testDatabase("tenant_limit");
  t.after(drop);
  t.after(setLogSink(() => {}));
  const [a, b] = await Promise.all([seedShop(db), seedShop(db)]);
  const rotate = (orgId: string, value: string) => pool.query(
    "update base.cm__shops set storefront_token_sha256 = $2 where org_id = $1",
    [orgId, createHash("sha256").update(value).digest("hex")]);
  const read = (app: Hono, value: string, hint?: string) => app.request(`/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": value, "X-Org-Id": hint ?? "" },
    body: JSON.stringify({ query: "{ shop { name } }" }),
  });
  await rotate(b.orgId, "second");
  for (const cache of ["0", "1"]) {
    const app = await createShopApp(db, { env: { ARCHWAY_TENANT_RATE_LIMIT_RPM: "1", ARCHWAY_STOREFRONT_CACHE: cache } });
    await rotate(a.orgId, "first");
    assert.equal((await read(app, "invalid", a.orgId)).status, 401);
    assert.equal((await read(app, "first")).status, 200);
    await rotate(a.orgId, "rotated");
    const [blocked, peer] = await Promise.all([read(app, "rotated", b.orgId), read(app, "second", a.orgId)]);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("Retry-After")) > 0);
    assert.match(blocked.headers.get("Access-Control-Expose-Headers") ?? "", /retry-after/i);
    assert.equal(peer.status, 200);
    assert.deepEqual(await peer.json(), { data: { shop: { name: "Test shop" } } });
    assert.equal((await app.request("/health")).status, 200);
  }
  const app = await createShopApp(db, { env: { ARCHWAY_TENANT_RATE_LIMIT_BURST: "1" } });
  for (let i = 0; i < 2; i++) {
    const response = await read(app, "rotated");
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("X-RateLimit-Limit"), false);
  }
});
