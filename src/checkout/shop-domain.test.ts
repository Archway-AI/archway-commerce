// The checkout link is on the shop's own domain, not on the engine's host.
// Shopify serves checkout on the shop's domain (/checkouts/cn/<token>). A shop sets urls.checkoutUrl; without it the link is on the storefront URL,
// and only a shop with neither falls back to the engine's own URL. Every builder of a checkout link and every return address Stripe is given
// reads the same function (checkoutOrigin), so a shopper is never sent back to the engine host after 3-D Secure, a wallet or a free order.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { shops, shopSettingsRows } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { createShopApp } from "../server.ts";
import { blockCheckoutOrigin, checkoutOrigin } from "./origin.ts";
import { FakeStripe, seedShop, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("checkoutOrigin: which host a shop's checkout lives on", () => {
  test("urls.checkoutUrl wins, then the storefront URL, then the engine's own URL; a trailing slash is dropped", () => {
    assert.equal(checkoutOrigin({ checkoutUrl: "https://pay.shop.test/", storefrontUrl: "https://shop.test", publicUrl: "https://api.test" }), "https://pay.shop.test");
    assert.equal(checkoutOrigin({ storefrontUrl: "https://shop.test/", publicUrl: "https://api.test" }), "https://shop.test");
    assert.equal(checkoutOrigin({ checkoutUrl: "", storefrontUrl: "", publicUrl: "https://api.test/" }), "https://api.test");
    assert.equal(checkoutOrigin({}), "http://127.0.0.1:4318", "the local development address, as the engine's own URL has always defaulted");
  });
});

test("block actions never derive a trusted checkout host from forwarding headers or local defaults", () => {
  const from = (target: string, origin: string, urls = {}, forwarded = "") => blockCheckoutOrigin(new Request(target, {
    headers: { origin, "x-forwarded-host": "other.test", "x-forwarded-proto": forwarded },
  }), urls);
  const secure = "https://shop.test";
  const plain = "http://shop.test";
  const proxy = "http://127.0.0.1:4300";
  assert.equal(from(plain, plain), plain);
  assert.equal(from(plain, secure), secure);
  assert.equal(from(plain, secure, {}, "https"), secure);
  assert.equal(from(plain, plain, {}, "https"), undefined);
  assert.equal(from(plain, plain, {}, "HTTPS, http"), undefined);
  assert.equal(from(plain + ":443", secure), secure);
  assert.equal(from(plain + ":8443", secure), undefined);
  assert.equal(from(plain + ":8443", secure + ":8443"), secure + ":8443");
  assert.equal(from(proxy, secure, { storefrontUrl: secure + "/" }), secure);
  assert.equal(from(secure, secure, { checkoutUrl: "https://pay.test", storefrontUrl: secure }), "https://pay.test");
  assert.equal(from(plain, secure, { publicUrl: proxy }), secure);
  assert.equal(from(secure, plain, { publicUrl: plain }), undefined);
  assert.equal(from(plain, plain, { checkoutUrl: secure }), undefined);
  assert.equal(from(proxy, "http://127.0.0.1:4318"), undefined);
  assert.equal(from(proxy, "https://other.test", { storefrontUrl: secure }, "https"), undefined);
  assert.equal(from(proxy, secure, { checkoutUrl: "https://pay.test", storefrontUrl: secure }), undefined);
});

describe("two shops, two checkout hosts", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let A: Shop;
  let B: Shop;
  let app: Hono;
  const stripes = new Map<string, FakeStripe>();

  before(async () => {
    t = await testDatabase("chkhost");
    A = await seedShop(t.db);
    B = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: sha("token-a") }).where(eq(shops.orgId, A.orgId));
    await t.db.update(shops).set({ storefrontTokenSha256: sha("token-b") }).where(eq(shops.orgId, B.orgId));
    // A has a storefront and nothing else: its checkout is on the storefront. B names a checkout host of its own.
    await t.db.insert(shopSettingsRows).values({ orgId: A.orgId, settings: { "urls.publicUrl": "https://api.test", "urls.storefrontUrl": "https://a.shop.test", "stripe.publishableKey": "pk_test_fixture" } });
    await t.db.insert(shopSettingsRows).values({ orgId: B.orgId, settings: { "urls.publicUrl": "https://api.test", "urls.storefrontUrl": "https://b.shop.test", "urls.checkoutUrl": "https://pay.b.shop.test/", "stripe.publishableKey": "pk_test_fixture" } });
    stripes.set(A.orgId, new FakeStripe());
    stripes.set(B.orgId, new FakeStripe());
    app = await createShopApp(t.db, { env: {}, forShop(orgId, checkout) { checkout.stripe = stripes.get(orgId)!; } }) as Hono;
  });
  after(async () => { await t?.drop(); });

  const cartCreate = async (token: string, shop: Shop) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query: `mutation($i: CartInput!) { cartCreate(input: $i) { cart { id checkoutUrl } userErrors { message } } }`, variables: { i: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } } }),
    });
    const json: any = await res.json();
    assert.deepEqual(json.data.cartCreate.userErrors, []);
    return json.data.cartCreate.cart.checkoutUrl as string;
  };

  test("the Storefront API's cart.checkoutUrl is /checkouts/cn/<token> on each shop's own checkout host", async () => {
    const a = new URL(await cartCreate("token-a", A));
    const b = new URL(await cartCreate("token-b", B));
    assert.equal(a.origin, "https://a.shop.test", "no checkoutUrl: the storefront URL");
    assert.equal(b.origin, "https://pay.b.shop.test", "its own checkoutUrl");
    for (const url of [a, b]) {
      assert.match(url.pathname, /^\/checkouts\/cn\/[\w-]+$/);
      assert.match(url.search, /^\?key=[\w-]+$/);
    }
  });

  test("the engine answers that path (a storefront proxies it here), and Stripe's return address is on the same host", async () => {
    for (const [shop, token, origin] of [[A, "token-a", "https://a.shop.test"], [B, "token-b", "https://pay.b.shop.test"]] as const) {
      const link = new URL(await cartCreate(token, shop));
      const res = await app.request(`${link.pathname}${link.search}`);
      assert.equal(res.status, 200, `${origin} checkout page`);
      const sessions = [...stripes.get(shop.orgId)!.sessions.values()];
      const params = sessions.at(-1)!.params as { return_url?: string };
      assert.equal(params.return_url, `${origin}/orders/thanks?session_id={CHECKOUT_SESSION_ID}`);
    }
  });

  test("the old /checkout/<token> path still opens a checkout, so links already sent keep working", async () => {
    const link = new URL(await cartCreate("token-a", A));
    const token = link.pathname.split("/").pop();
    const res = await app.request(`/checkout/${token}${link.search}`);
    assert.equal(res.status, 200);
  });

  test("a verified domain of another shop cannot open this shop's checkout", async () => {
    await t.pool.query("insert into base.cm__domains (host, org_id, verified) values ('pay.b.shop.test', $1, true)", [B.orgId]);
    const link = new URL(await cartCreate("token-a", A));
    const res = await app.request(`https://pay.b.shop.test${link.pathname}${link.search}`);
    assert.equal(res.status, 404);
  });
});
