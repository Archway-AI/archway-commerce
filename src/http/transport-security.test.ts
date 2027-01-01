// Strict-Transport-Security on what the production router answers: a page, a refusal from the router itself, and a webhook's answer.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Hono } from "hono";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { STRICT_TRANSPORT_SECURITY } from "./transport-security.ts";

describe("Strict-Transport-Security", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  const unmute = setLogSink(() => {});

  before(async () => {
    t = await testDatabase("transport_security");
    shop = await seedShop(t.db);
    app = await createShopApp(t.db, { env: {} }) as Hono;
  });
  after(async () => { await t.drop(); unmute(); });

  test("is two years, without includeSubDomains or preload", () => {
    assert.equal(STRICT_TRANSPORT_SECURITY, "max-age=63072000");
  });

  test("is on a checkout page, the router's own refusals, a webhook's answer and the health check", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const answers = {
      "checkout page": await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`),
      "checkout page, wrong key": await app.request(`/checkouts/cn/${cart.token}?key=wrong`),
      "admin API without a token": await app.request("/admin/api/2026-10/graphql.json", { method: "POST", body: "{}" }),
      "unknown internal path": await app.request("/internal/nothing"),
      "webhook without a signature": await app.request(`/webhooks/stripe/${shop.orgId}`, { method: "POST", body: "{}" }),
      "health": await app.request("/health"),
    };
    for (const [name, res] of Object.entries(answers)) {
      assert.equal(res.headers.get("Strict-Transport-Security"), STRICT_TRANSPORT_SECURITY, name);
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", `${name} nosniff`);
    }
    const preview = await app.request(`/content/preview/${shop.orgId}?token=invalid`);
    assert.equal(preview.headers.get("X-Content-Type-Options"), "nosniff");
  });
});
