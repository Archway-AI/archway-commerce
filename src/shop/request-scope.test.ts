import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { orgs, shopDomains, shops, shopSettingsRows } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { loadShopSettings, shopSettings } from "./settings.ts";

setLogSink(() => {});

const apple = "/.well-known/apple-developer-merchantid-domain-association";

test("shop dispatch sees committed settings, domain and disable changes on the next request", async (t) => {
  const { db, drop } = await testDatabase("scope_updates");
  t.after(drop);
  const { orgId } = await seedShop(db);
  await db.insert(shopDomains).values({ orgId, host: "original.shop.test", verified: true });
  const value = (text: string) => ({ "checkout.applePayDomainAssociation": text });
  await db.insert(shopSettingsRows).values({ orgId, settings: value("original") });
  const app = await createShopApp(db, { env: {} });
  const appleFile = (host: string) => app.request(`https://${host}.shop.test${apple}`);

  const first = await appleFile("original");
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "original");
  await db.update(shopSettingsRows).set({ settings: value("edited") }).where(eq(shopSettingsRows.orgId, orgId));
  const edited = await appleFile("original");
  assert.equal(edited.status, 200);
  assert.equal(await edited.text(), "edited");

  await db.update(shopDomains).set({ host: "renamed.shop.test" }).where(eq(shopDomains.orgId, orgId));
  assert.equal((await appleFile("original")).status, 404);
  assert.equal(await (await appleFile("renamed")).text(), "edited");
  await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, orgId));
  assert.equal((await appleFile("renamed")).status, 404);
});

test("50 interleaved shop requests use one route table and retain their settings through the response stream", async (t) => {
  const { db, drop } = await testDatabase("scope_stream");
  t.after(drop);
  const shops = await Promise.all([seedShop(db), seedShop(db)]);
  for (const { orgId } of shops) {
    await db.insert(shopDomains).values({ orgId, host: `${orgId}.shop.test`, verified: true });
    await db.insert(shopSettingsRows).values({ orgId, settings: { "checkout.applePayDomainAssociation": orgId } });
  }
  const originalMount = Hono.prototype.route;
  const mount = t.mock.method(Hono.prototype, "route", function (this: Hono, path: string, child: Hono) {
    const route = child.routes.find(route => route.method === "GET" && route.path === apple);
    if (route) {
      const handler = route.handler;
      route.handler = async (c, next) => {
        const orgId = new URL(c.req.url).hostname.split(".")[0];
        await setTimeout(1);
        const response = await handler(c, next);
        if (!(response instanceof Response) || !response.ok) return response;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await setTimeout(1);
            const text = shopSettings(orgId).checkout.applePayDomainAssociation;
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        }, { highWaterMark: 0 });
        return new Response(stream, response);
      };
    }
    return Reflect.apply(originalMount, this, [path, child]);
  });
  const app = await createShopApp(db, { env: {} });
  mount.mock.resetCalls();
  const requests = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
    const { orgId } = shops[i % shops.length];
    const response = await app.request(`https://${orgId}.shop.test${apple}`);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await setTimeout(i % 3);
    const chunk = await reader.read();
    return [orgId, new TextDecoder().decode(chunk.value)];
  }));
  for (const [orgId, body] of requests) assert.equal(body, orgId);
  assert.equal(mount.mock.callCount(), 0);
});

test("settings cache reuses decoded inputs, evicts old shops, and recovers after a load failure", async (t) => {
  const { db, pool, drop } = await testDatabase("scope_cache");
  t.after(drop);
  const ids = Array.from({ length: 300 }, () => randomUUID());
  await db.insert(orgs).values(ids.map(id => ({ id, name: "Cache fixture" })));
  await db.insert(shops).values(ids.map(orgId => ({ orgId, name: "Cache fixture", currency: "CAD", country: "CA", storefrontTokenSha256: orgId })));
  await db.insert(shopDomains).values(ids.map(orgId => ({ orgId, host: `${orgId}.shop.test`, verified: true })));
  const app = await createShopApp(db, { env: {} });
  const request = (id: string) => app.request(`https://${id}.shop.test/.well-known/ucp`);
  t.mock.timers.enable({ apis: ["Date"], now: new Date() });

  const oldest = await loadShopSettings(db, ids[0]);
  assert.equal((await request(ids[0])).status, 200);
  assert.equal(await loadShopSettings(db, ids[0]), oldest);
  for (const id of ids.slice(1)) assert.equal((await request(id)).status, 200);
  assert.notEqual(await loadShopSettings(db, ids[0]), oldest);
  assert.ok(Object.isFrozen(await loadShopSettings(db, ids.at(-1)!)));

  const query = pool.query.bind(pool);
  let fail = true;
  const mocked = t.mock.method(pool, "query", (config: string | { text: string }, ...args: unknown[]) => {
    const sql = typeof config === "string" ? config : config.text;
    if (fail && sql.includes("cm__shop_settings")) {
      fail = false;
      throw new Error("fixture settings load failed");
    }
    return Reflect.apply(query, pool, [config, ...args]);
  });
  const current = ids.at(-1)!;
  assert.equal((await request(current)).status, 500);
  assert.equal((await request(current)).status, 200);
  mocked.mock.restore();
});
