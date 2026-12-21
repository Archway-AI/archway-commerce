// The production router (createShopApp) chooses a request's shop before the route runs. A route that would ask the same question again (the UCP
// endpoint of its storefront token, the Stripe webhook of its path's shop) takes the router's answer: one lookup per request, and the same shop. The
// checkout page takes the shop's name from the router's check that the shop is active.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { FakeStripe, newCart, seedShop, testDatabase, WEBHOOK_SECRET } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { signPayload } from "../checkout/stripe.ts";
import { createShopApp } from "../server.ts";

describe("the router's answer is the route's", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createShopApp>>;
  let orgId: string;
  let shop: Shop;
  const token = randomBytes(16).toString("hex");
  const statements: string[] = [];
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  before(async () => {
    t = await testDatabase("routed");
    shop = await seedShop(t.db);
    ({ orgId } = shop);
    await t.pool.query("update base.cm__shops set storefront_token_sha256 = $2, handle = 'routed-shop', name = 'Routed Shop Name', brand_logo_url = 'https://example.com/header.png' where org_id = $1", [orgId, createHash("sha256").update(token).digest("hex")]);
    await t.pool.query("insert into base.cm__shop_settings (org_id, settings) values ($1, $2)",
      [orgId, { "urls.publicUrl": "http://127.0.0.1", "urls.storefrontUrl": "http://store.test", "stripe.publishableKey": "pk_test_routed" }]);
    const stripe = new FakeStripe();
    app = await createShopApp(t.db, { env: {}, forShop(_org, checkout) { checkout.stripe = stripe; checkout.webhookSecret = () => WEBHOOK_SECRET; } });
    (pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
      statements.push(typeof a[0] === "string" ? a[0] : (a[0] as { text?: string })?.text ?? "?");
      return original.apply(this, a);
    };
  });
  after(async () => {
    (pg.Client.prototype as unknown as { query: unknown }).query = original;
    await t.drop();
  });
  const count = (pattern: RegExp) => statements.filter((s) => pattern.test(s)).length;

  test("a UCP request looks its storefront token up once", async () => {
    statements.length = 0;
    const res = await app.request("/api/ucp/mcp", {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(Array.isArray(((await res.json()) as { result?: { tools?: unknown } }).result?.tools), "the shop's tools are listed");
    assert.equal(count(/cm_preorg_storefront_token/), 1);
  });

  test("a UCP request with a token of no shop is still refused", async () => {
    const res = await app.request("/api/ucp/mcp", {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "not-a-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 401);
  });

  for (const by of ["id", "handle"] as const) {
    test(`a Stripe webhook named by the shop's ${by} looks the shop up once, and is received for that shop`, async () => {
      statements.length = 0;
      const name = by === "id" ? orgId : "routed-shop";
      const event = { id: `evt_routed_${by}`, object: "event", type: "customer.created", created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { id: "cus_routed", object: "customer" } } };
      const body = JSON.stringify(event);
      const res = await app.request(`/webhooks/stripe/${name}`, { method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": signPayload(body, WEBHOOK_SECRET) } });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(count(/"cm__shops"\."handle" = /), 1, "one lookup of the shop the path names");
      const { rows } = await t.pool.query("select org_id from base.cm__provider_events where event_id = $1", [event.id]);
      assert.deepEqual(rows.map((r) => r.org_id), [orgId]);
    });
  }

  test("the checkout page shows the shop's name the router read, and does not read it again", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    statements.length = 0;
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(0, 300));
    assert.match(html, /Routed Shop Name/);
    assert.ok(html.includes("https://example.com/header.png"));
    assert.equal(count(/^select "name", "brand_logo_url", "brand_square_logo_url" from "base"\."cm__shops"/), 1, "one read for routing and the checkout header");
    assert.equal(count(/select .*org_id.*name.*from (?:"base"\."cm__shops"|base\.cm__shops)/i), 0);
    assert.equal(count(/^select "name" from "base"\."cm__shops"/), 0);
  });
});
