// Check which paths the storefront proxies and how the engine handles proxied requests.
// The storefront lives in another repository, so this file stands in for it: PROXIED_PATHS generates its rewrite rules (nextRewrites), and a
// small in-process proxy applies the same rule to real requests, sending the shop's host as X-Forwarded-Host and the engine's own as Host.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Hono as HonoApp } from "hono";
import { shops, shopSettingsRows } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { createShopApp } from "../server.ts";
import { checkoutRoutes } from "./routes.ts";
import { ENGINE_HOST_ONLY, nextRewrites, PROXIED_PATHS, proxyTarget } from "./shop-domain.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ENGINE = "https://api.test";

describe("the paths a shop's domain proxies to the API", () => {
  test("nextRewrites names each path once and points it at the same path on the API", () => {
    const rules = nextRewrites(`${ENGINE}/`);
    assert.equal(new Set(rules.map((r) => r.source)).size, rules.length);
    for (const rule of rules) assert.equal(rule.destination, `${ENGINE}${rule.source}`);
    assert.ok(rules.some((r) => r.source === "/checkouts/:path*"));
    assert.ok(rules.some((r) => r.source === "/checkout-assets/:file"));
    assert.ok(rules.some((r) => r.source === "/.well-known/apple-developer-merchantid-domain-association"));
  });

  test("proxyTarget sends checkout paths to the API and leaves every storefront path alone", () => {
    for (const path of ["/checkouts/cn/c1-abc", "/checkouts/pixels/0191f5f5-0000-7000-8000-0000000000aa/0191f5f5-0000-7000-8000-000000000001", "/checkout-assets/pixels.js", "/checkout-assets/checkout.js", "/orders/thanks", "/orders/status", "/.well-known/apple-developer-merchantid-domain-association"]) {
      assert.equal(proxyTarget(path, ENGINE), `${ENGINE}${path}`, path);
    }
    for (const path of ["/", "/cart", "/products/tee", "/collections/all", "/account", "/checkouts-are-fun", "/orders", "/orders/thanks/extra", "/checkout-assets", "/api/cart"]) {
      assert.equal(proxyTarget(path, ENGINE), null, path);
    }
  });

  test("docs/checkout-shop-domain.md names every proxied path", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = readFileSync(new URL("../../docs/checkout-shop-domain.md", import.meta.url), "utf8");
    for (const { source } of PROXIED_PATHS) assert.ok(doc.includes(`\`${source}\``), source);
    for (const { source, destination } of nextRewrites("${api}")) assert.ok(doc.includes(`{ source: "${source}", destination: \`${destination}\` }`), source);
  });

  test("every shopper-facing route of the checkout module is proxied, or listed as engine-host only", () => {
    const routes = checkoutRoutes({} as never, fakeDeps(new FakeStripe())).routes.filter((r) => r.method === "GET" && !r.path.endsWith("/*"));
    assert.ok(routes.length >= 5);
    const sample = (path: string) => path.replace(/\{[^}]*\}/g, "").replace(/:file/, ":file").replace(/:\w+/g, "x1");
    for (const { path } of routes) {
      const covered = proxyTarget(sample(path).replace(/\/:file$/, "/checkout.js"), ENGINE) !== null;
      assert.ok(covered || path in ENGINE_HOST_ONLY, `${path} is neither proxied nor listed in ENGINE_HOST_ONLY: a new checkout route must say which`);
    }
    assert.ok(PROXIED_PATHS.every((p) => p.why.length > 10));
  });
});

describe("checkout behind the shop's domain", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let engine: HonoApp;
  let storefront: HonoApp;
  const APPLE = "APPLE-FILE-OF-THE-SHOP";
  const stripe = new FakeStripe();

  before(async () => {
    t = await testDatabase("chkproxy");
    shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: sha("token-s") }).where(eq(shops.orgId, shop.orgId));
    await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: {
      "urls.publicUrl": ENGINE, "urls.storefrontUrl": "https://shop.test", "stripe.publishableKey": "pk_test_fixture", "checkout.applePayDomainAssociation": APPLE,
    } });
    await t.pool.query("insert into base.cm__domains (host, org_id, verified) values ('shop.test', $1, true)", [shop.orgId]);
    engine = await createShopApp(t.db, { env: {}, forShop(_orgId, checkout) { checkout.stripe = stripe; } }) as HonoApp;
    // The storefront: its own pages, and the rewrite the table prescribes. The engine sees its own Host and the shop's host in X-Forwarded-Host.
    storefront = new Hono();
    storefront.all("*", (c) => {
      const url = new URL(c.req.url);
      const target = proxyTarget(url.pathname, ENGINE);
      if (!target) return c.text("storefront page", 200);
      const headers = new Headers(c.req.raw.headers);
      headers.set("x-forwarded-host", url.host);
      headers.delete("host");
      return engine.request(`${target}${url.search}`, { method: c.req.method, headers, body: c.req.method === "GET" ? undefined : c.req.raw.body, redirect: "manual" });
    });
  });
  after(async () => { await t?.drop(); });

  const shopRequest = (path: string, init?: RequestInit) => storefront.request(`https://shop.test${path}`, { redirect: "manual", ...init });
  const checkoutLink = async () => {
    const res = await engine.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": "token-s" },
      body: JSON.stringify({ query: `mutation($i: CartInput!) { cartCreate(input: $i) { cart { checkoutUrl } } }`, variables: { i: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } } }),
    });
    return new URL(((await res.json()) as any).data.cartCreate.cart.checkoutUrl);
  };

  test("the cart's link opens the checkout page on the shop's host, whose scripts and styles come from the same host", async () => {
    const link = await checkoutLink();
    assert.equal(link.origin, "https://shop.test");
    const page = await shopRequest(`${link.pathname}${link.search}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(!html.includes(ENGINE), "the page names no address on the engine's host");
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.ok(!csp.includes("api.test"), "the policy names no engine host");
    assert.match(csp, /script-src 'self' /);
    assert.match(csp, /connect-src 'self' /);
    for (const asset of [/src="(\/checkout-assets\/checkout\.[0-9a-f]{12}\.js)"/, /href="(\/checkout-assets\/checkout\.[0-9a-f]{12}\.css)"/]) {
      const path = asset.exec(html)?.[1];
      assert.ok(path, String(asset));
      const res = await shopRequest(path);
      assert.equal(res.status, 200, path);
    }
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  });

  test("the status the thank-you page polls and Apple's domain file answer on the shop's host", async () => {
    const link = await checkoutLink();
    await shopRequest(`${link.pathname}${link.search}`);
    const sessionId = [...stripe.sessions.keys()].at(-1)!;
    const status = await shopRequest(`/orders/status?session_id=${sessionId}`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { state: "unknown" });
    const apple = await shopRequest("/.well-known/apple-developer-merchantid-domain-association");
    assert.equal(apple.status, 200);
    assert.equal(await apple.text(), APPLE);
  });

  test("a storefront page is not proxied", async () => {
    assert.equal(await (await shopRequest("/products/tee")).text(), "storefront page");
  });
});
