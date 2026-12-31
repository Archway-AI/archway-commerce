// Minimal Shopify REST Admin shop probe: GET /admin/api/:version/shop.json
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { createApp as createOAuthApp, installApp } from "../apps/store.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp } from "../server.ts";
import { shopIdOf } from "../shop/domain.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;
const SHARED_TOKEN = "shop-rest-shared-admin-token";

describe("REST GET /admin/api/:version/shop.json", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shopA: Shop;
  let shopB: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let multi: Awaited<ReturnType<typeof createShopApp>>;
  let ownerKeyA: string;
  let ownerKeyB: string;
  let agentKeyA: string;
  let scopedStaffKeyA: string;
  let appTokenA: string;
  let appTokenB: string;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("shoprest");
    shopA = await seedShop(t.db);
    shopB = await seedShop(t.db);

    await t.db.update(shops).set({
      name: "Northwind Outfitters",
      email: "owner@northwind.example",
      contactEmail: "help@northwind.example",
      myshopifyDomain: "northwind.myshopify.com",
      currency: "CAD",
      country: "CA",
      ianaTimezone: "America/Toronto",
      weightUnit: "KILOGRAMS",
      pricesIncludeTax: true,
      moneyFormat: "${{amount}}",
      moneyWithCurrencyFormat: "${{amount}} CAD",
    }).where(eq(shops.orgId, shopA.orgId));

    await t.db.update(shops).set({
      name: "Southbay Goods",
      email: "owner@southbay.example",
      myshopifyDomain: "southbay.myshopify.com",
      currency: "USD",
      country: "US",
      ianaTimezone: "America/Los_Angeles",
      weightUnit: "POUNDS",
      pricesIncludeTax: false,
      moneyFormat: "${{amount}}",
    }).where(eq(shops.orgId, shopB.orgId));

    const ownerA = await createKey(t.db, { orgId: shopA.orgId, kind: "person", role: "owner", display: "Owner A" });
    const ownerB = await createKey(t.db, { orgId: shopB.orgId, kind: "person", role: "owner", display: "Owner B" });
    ownerKeyA = ownerA.key;
    ownerKeyB = ownerB.key;
    agentKeyA = (await createKey(t.db, { orgId: shopA.orgId, kind: "agent", display: "Connector", onBehalfOf: ownerA.id })).key;
    scopedStaffKeyA = (await createKey(t.db, { orgId: shopA.orgId, kind: "person", role: "staff", display: "Limited Staff", access: { permissionMode: "scoped", scopes: ["read_products"] } })).key;

    appTokenA = await withTx(t.db, async (tx) => {
      const oauthApp = await createOAuthApp(tx, shopA.orgId, { kind: "custom", title: "Klaviyo Connector", scopes: ["read_orders"] }, "Owner A");
      const { token } = await installApp(tx, shopA.orgId, oauthApp.id, ["read_orders"], { display: "Owner A", keyId: ownerA.id }, { merge: false });
      return token!.token;
    }, { orgId: shopA.orgId });

    appTokenB = await withTx(t.db, async (tx) => {
      const oauthApp = await createOAuthApp(tx, shopB.orgId, { kind: "custom", title: "ShipStation Connector", scopes: ["read_orders"] }, "Owner B");
      const { token } = await installApp(tx, shopB.orgId, oauthApp.id, ["read_orders"], { display: "Owner B", keyId: ownerB.id }, { merge: false });
      return token!.token;
    }, { orgId: shopB.orgId });

    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: SHARED_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shopA.orgId }),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
    multi = await createShopApp(t.db, {
      env: { ARCHWAY_ADMIN_TOKEN: SHARED_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shopA.orgId },
    });
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  const expectedShopA = () => ({
    id: shopIdOf(shopA.orgId),
    name: "Northwind Outfitters",
    email: "owner@northwind.example",
    domain: "northwind.myshopify.com",
    myshopify_domain: "northwind.myshopify.com",
    currency: "CAD",
    country_code: "CA",
    country_name: "Canada",
    iana_timezone: "America/Toronto",
    weight_unit: "kg",
    taxes_included: true,
    money_format: "${{amount}}",
    money_with_currency_format: "${{amount}} CAD",
  });

  test("authenticates OAuth app tokens, staff/owner keys, agent keys, and shop-bound shared admin token", async () => {
    for (const [label, server] of [["createApp", app], ["createShopApp", multi]] as const) {
      for (const [kind, token, expectRedacted] of [
        ["oauth app token", appTokenA, true],
        ["owner key", ownerKeyA, false],
        ["agent key", agentKeyA, true],
        ["shared admin token", SHARED_TOKEN, false],
      ] as const) {
        const res = await server.request(`/admin/api/${API_VERSION}/shop.json`, {
          headers: { "x-shopify-access-token": token },
        });
        assert.equal(res.status, 200, `${label} ${kind}`);
        assert.equal(res.headers.get("X-Shopify-API-Version"), "2026-10", `${label} ${kind}`);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("x-archway-pii"), expectRedacted ? "redacted" : null, `${label} ${kind}`);

        const body = await res.json() as { shop: Json };
        assert.deepEqual(Object.keys(body), ["shop"]);
        const { created_at, updated_at, ...rest } = body.shop;
        assert.deepEqual(rest, expectedShopA(), `${label} ${kind}`);
        assert.match(created_at, /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(updated_at, created_at);
      }
    }
  });

  test("rejects missing or invalid X-Shopify-Access-Token with Shopify 401 JSON and scoped staff keys with 403", async () => {
    for (const [label, server] of [["createApp", app], ["createShopApp", multi]] as const) {
      const missing = await server.request(`/admin/api/${API_VERSION}/shop.json`);
      assert.equal(missing.status, 401, `${label} missing`);
      assert.match((await missing.json() as Json).errors, /Invalid API key or access token/);

      const bad = await server.request(`/admin/api/${API_VERSION}/shop.json`, {
        headers: { "x-shopify-access-token": "cmat_" + "0".repeat(32) },
      });
      assert.equal(bad.status, 401, `${label} bad app token`);
      assert.match((await bad.json() as Json).errors, /Invalid API key or access token/);

      const badKey = await server.request(`/admin/api/${API_VERSION}/shop.json`, {
        headers: { "x-shopify-access-token": "cmk_invalid" },
      });
      assert.equal(badKey.status, 401, `${label} bad staff key`);
      assert.match((await badKey.json() as Json).errors, /Invalid API key or access token/);

      const scoped = await server.request(`/admin/api/${API_VERSION}/shop.json`, {
        headers: { "x-shopify-access-token": scopedStaffKeyA },
      });
      assert.equal(scoped.status, 403, `${label} scoped staff key`);
    }
  });

  test("accepts rolling 2026-01..2026-10 versions and rejects unsupported versions with 404 UNSUPPORTED_API_VERSION", async () => {
    for (const version of ["2026-01", "2026-04", "2026-07", "2026-10"]) {
      const ok = await multi.request(`/admin/api/${version}/shop.json`, {
        headers: { "x-shopify-access-token": appTokenA },
      });
      assert.equal(ok.status, 200, version);
      assert.equal(ok.headers.get("X-Shopify-API-Version"), "2026-10", version);
    }

    for (const version of ["2024-10", "2025-10", "unstable", "invalid"]) {
      const res = await multi.request(`/admin/api/${version}/shop.json`, {
        headers: { "x-shopify-access-token": appTokenA },
      });
      assert.equal(res.status, 404, version);
      const body = await res.json() as Json;
      assert.equal(body.errors[0].extensions.code, "UNSUPPORTED_API_VERSION");
    }
  });

  test("strictly isolates shops across credentials and custom domains", async () => {
    const resA = await multi.request(`/admin/api/${API_VERSION}/shop.json`, {
      headers: { "x-shopify-access-token": appTokenA },
    });
    const resB = await multi.request(`/admin/api/${API_VERSION}/shop.json`, {
      headers: { "x-shopify-access-token": appTokenB },
    });
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);

    const bodyA = (await resA.json() as { shop: Json }).shop;
    const bodyB = (await resB.json() as { shop: Json }).shop;
    assert.equal(bodyA.id, shopIdOf(shopA.orgId));
    assert.equal(bodyA.name, "Northwind Outfitters");
    assert.equal(bodyA.currency, "CAD");

    assert.equal(bodyB.id, shopIdOf(shopB.orgId));
    assert.equal(bodyB.name, "Southbay Goods");
    assert.equal(bodyB.currency, "USD");
    assert.equal(bodyB.country_code, "US");
    assert.equal(bodyB.country_name, "United States");
    assert.equal(bodyB.weight_unit, "lb");
    assert.equal(bodyB.taxes_included, false);
    assert.equal(bodyB.money_with_currency_format, "${{amount}} USD");

    // Staff key for shop B sees only shop B
    const staffB = await multi.request(`/admin/api/${API_VERSION}/shop.json`, {
      headers: { "x-shopify-access-token": ownerKeyB },
    });
    assert.equal(staffB.status, 200);
    assert.equal((await staffB.json() as { shop: Json }).shop.id, shopIdOf(shopB.orgId));

    // Verified custom domain belonging to shop A refuses credentials for shop B
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'northwind-rest.example.test', true) on conflict do nothing", [shopA.orgId]);
    const crossDomain = await multi.request(`https://northwind-rest.example.test/admin/api/${API_VERSION}/shop.json`, {
      headers: { "x-shopify-access-token": appTokenB },
    });
    assert.equal(crossDomain.status, 404);
  });
});
