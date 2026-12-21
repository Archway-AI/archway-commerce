import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { testDatabase } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { domainInput } from "./executors.ts";
import { registerTlsAsk } from "./routes.ts";

const askToken = randomBytes(32).toString("base64url");
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");

test("test domains are reserved only in production", () => {
  const input = { host: "Shop.Test.", verified: true };
  assert.equal(domainInput(input, {}).host, "shop.test");
  assert.throws(() => domainInput(input, { NODE_ENV: "production" }), { status: 400, code: "RESERVED" });
});

test("TLS ask fails closed without configuration and limits requests before lookup", async () => {
  const path = "/internal/tls/ask?domain=example.com";
  const dark = new Hono();
  registerTlsAsk(dark, {} as Db, {});
  assert.equal((await dark.request(path)).status, 503);
  const app = new Hono();
  registerTlsAsk(app, {} as Db, { ARCHWAY_TLS_ASK_TOKEN: askToken });
  for (let i = 0; i < 120; i++) assert.equal((await app.request(path)).status, 401);
  const limited = await app.request(path);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
});

describe("platform domain lifecycle and TLS ask", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  before(async () => {
    t = await testDatabase("domainlifecycle");
    app = await createShopApp(t.db, { env: {
      ARCHWAY_PLATFORM_ADMIN_KEY: platformKey, ARCHWAY_TLS_ASK_TOKEN: askToken,
      ARCHWAY_RESERVED_DOMAIN_SUFFIXES: "reserved.example, protected.example",
      ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "shops.example",
    } });
  });
  after(() => t?.drop());

  const write = (path: string, body?: object, key = platformKey, id = randomUUID()) =>
    app.request("/admin/v1/platform/shops" + path, {
      method: body ? "POST" : "DELETE",
      headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": id },
      body: JSON.stringify(body),
    });
  const create = async () => {
    const response = await write("", { name: "Test store", handle: "shop-" + randomUUID() });
    assert.equal(response.status, 201);
    return await response.json() as { orgId: string; myshopifyDomain: string; staffKey: string };
  };
  const set = (orgId: string, host: string, verified = true) => write(`/${orgId}/domains`, { host, verified });
  const ask = async (host: string, status: number, method: "query" | "bearer" | "none" | "wrong" = "bearer") => {
    const params = new URLSearchParams({ domain: host });
    if (method === "query") params.set("token", askToken);
    const response = await app.request("/internal/tls/ask?" + params, {
      headers: method === "bearer" ? { authorization: "Bearer " + askToken } : method === "wrong" ? { authorization: "Bearer " + platformKey } : {},
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { allowed: status === 200 });
  };

  test("reserved suffixes match whole labels, with an exception only for the shop's own permanent domain", async () => {
    const shop = await create();
    const other = await create();
    for (const host of ["localhost", "shop.localhost", "shop.local", "shop.internal", "shop.invalid", "reserved.example", "a.b.PROTECTED.EXAMPLE.", "shops.example", "new.shops.example", other.myshopifyDomain]) {
      const result = await set(shop.orgId, host, false);
      assert.equal(result.status, 400, host);
      const { userErrors } = await result.json() as { userErrors: { field: string[]; code: string }[] };
      assert.equal(userErrors[0].code, "RESERVED");
      assert.deepEqual(userErrors[0].field, ["host"]);
    }
    assert.equal((await set(shop.orgId, "unreserved.example")).status, 200);
    assert.equal((await set(shop.orgId, shop.myshopifyDomain)).status, 200);
  });

  test("only the platform can remove a binding, retries and other shops cannot emit a second event", async () => {
    const a = await create();
    const b = await create();
    const host = "custom.example";
    const path = `/${a.orgId}/domains/${host.toUpperCase()}.`;
    assert.equal((await set(a.orgId, host)).status, 200);
    assert.equal((await write(path, undefined, a.staffKey)).status, 401);
    assert.equal((await write("/bad/domains/" + host)).status, 400);
    assert.equal((await write(`/${a.orgId}/domains/127.0.0.1`)).status, 400);
    const other = await write(`/${b.orgId}/domains/${host}`);
    assert.equal(other.status, 200);
    assert.deepEqual(await other.json(), { orgId: b.orgId, host, removed: false });
    await ask(host, 200);
    const id = randomUUID();
    for (const key of [id, id, randomUUID()]) {
      const result = await write(path, undefined, platformKey, key);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.ok(result.headers.get("x-governance-request"));
      assert.deepEqual(await result.json(), { orgId: a.orgId, host, removed: key === id });
    }
    const events = await t.db.select({ orgId: outbox.orgId, payload: outbox.payload }).from(outbox).where(eq(outbox.topic, "shop/domain_remove"));
    assert.deepEqual(events, [{ orgId: a.orgId, payload: { host } }]);
    await ask(host, 404);
    assert.equal((await set(b.orgId, host)).status, 200);
  });

  test("TLS ask authorizes only active permanent names and verified bindings", async () => {
    const { orgId, myshopifyDomain } = await create();
    await ask(myshopifyDomain, 401, "none");
    await ask(myshopifyDomain, 401, "wrong");
    await ask(myshopifyDomain, 200, "query");
    for (const bad of ["unknown.example", "", "127.0.0.1", "https://" + myshopifyDomain, myshopifyDomain + ":443"]) await ask(bad, 404);
    const host = "pending.example";
    assert.equal((await set(orgId, host, false)).status, 200);
    await ask(host, 404);
    assert.equal((await set(orgId, host)).status, 200);
    await ask(host.toUpperCase() + ".", 200);
    assert.equal((await write(`/${orgId}/disable`, {})).status, 200);
    await ask(myshopifyDomain, 404);
    await ask(host, 404);
  });
});
