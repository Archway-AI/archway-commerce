import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { testDatabase, seedShop, newCart } from "../checkout/test-support.ts";
import { requestShop, resolveDeploymentShop } from "./resolve.ts";

describe("selecting a shop before opening its settings", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let a: Awaited<ReturnType<typeof seedShop>>;
  let b: typeof a;
  const token = randomBytes(32).toString("hex");
  before(async () => {
    t = await testDatabase("resolution");
    a = await seedShop(t.db);
    assert.equal(await resolveDeploymentShop(t.db), null, "even a sole shop needs a binding");
    b = await seedShop(t.db);
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'a.shop.test', true), ($2, 'b.shop.test', false)", [a.orgId, b.orgId]);
    await t.pool.query("update base.cm__shops set private_storefront_token_sha256=$2, handle='shop-b' where org_id=$1", [b.orgId, createHash("sha256").update(token).digest("hex")]);
    await t.pool.query("insert into base.cm__shop_settings(org_id,settings) values ($1, $2)", [b.orgId,
      { "urls.publicUrl": "https://api.b.test", "urls.storefrontOrigin": "https://b.test", "urls.shopDomain": "private-admin-domain.test" }]);
    await t.pool.query("update base.cm__shops set legacy_stripe_webhook=true where org_id=$1", [a.orgId]);
  });
  after(async () => { await t?.drop(); });
  const select = (host: string, path: string, headers?: Record<string, string>) => requestShop(t.db, new Request(`https://${host}${path}`, { headers }));
  test("the marketing box's POST on a checkout path needs no shop: its handler finds the checkout by token and session id", async () => {
    const res = await requestShop(t.db, new Request("https://engine.test/checkouts/cn/sometoken", { method: "POST", body: "{}" }));
    assert.deepEqual(res, { kind: "shopless" });
    assert.notDeepEqual(await requestShop(t.db, new Request("https://engine.test/checkouts/cn/sometoken")), { kind: "shopless" }, "the page itself still names its shop by the key");
    // The discount code box (route-classes.ts: shopless): its handler finds the cart by token and key, as the marketing box does.
    assert.deepEqual(await requestShop(t.db, new Request("https://engine.test/checkouts/cn/sometoken/discount", { method: "POST", body: "{}" })), { kind: "shopless" });
    assert.notDeepEqual(await requestShop(t.db, new Request("https://engine.test/checkouts/cn/sometoken/other", { method: "POST", body: "{}" })), { kind: "shopless" }, "only the box's own path");
  });
  test("the page's grant and Adyen return name their shop by the body's cart key or checkout handle; unknown suffixes stay refused", async () => {
    const cart = await newCart(a, [{ variant: a.B, quantity: 1 }]);
    const handle = randomBytes(32).toString("hex");
    const checkoutId = crypto.randomUUID();
    // The router reads only which shop holds the handle (the handler then requires an open Adyen checkout on the cart's token).
    await t.pool.query(`insert into base.cm__checkouts (org_id, id, cart_id, cart_version, currency, subtotal_minor, total_minor, lines, expires_at, checkout_handle)
      values ($1, $2, $3, 1, 'USD', 100, 100, '[]', now() + interval '1 hour', $4)`, [a.orgId, checkoutId, cart.id, handle]);
    const post = (host: string, suffix: string, body: unknown) => requestShop(t.db, new Request(`https://${host}/checkouts/cn/${cart.token}/${suffix}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));
    for (const suffix of ["grant", "adyen-confirm"]) {
      assert.deepEqual(await post("engine.test", suffix, { key: cart.key, sessionId: "s" }), { kind: "shop", orgId: a.orgId }, `${suffix} by key`);
      assert.deepEqual(await post("engine.test", suffix, { h: handle, sessionId: "s" }), { kind: "shop", orgId: a.orgId }, `${suffix} by handle`);
      assert.deepEqual(await post("a.shop.test", suffix, { h: handle, sessionId: "s" }), { kind: "shop", orgId: a.orgId }, `${suffix} on its own domain`);
      assert.deepEqual(await post("engine.test", suffix, { key: "wrong", sessionId: "s" }), { kind: "refused", status: 404 }, "an unknown key names no shop");
      assert.deepEqual(await post("engine.test", suffix, { h: "0".repeat(64), sessionId: "s" }), { kind: "refused", status: 404 }, "an unknown handle names no shop");
      // No proof, two proofs, a malformed handle, a body too large or not JSON: the handler answers 400/413/415 itself, unbound, reading nothing.
      for (const body of ["{}", "not json", JSON.stringify({ key: cart.key, h: handle }), JSON.stringify({ h: "short" }), JSON.stringify({ key: cart.key, pad: "x".repeat(17 * 1024) })]) {
        assert.deepEqual(await post("engine.test", suffix, body), { kind: "shopless" }, `${suffix} ${body.slice(0, 20)}`);
      }
    }
    // Another shop's verified domain: the cart's proof is refused there (b.shop.test is unverified; add a verified one for b).
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'b2.shop.test', true)", [b.orgId]);
    assert.deepEqual(await post("b2.shop.test", "grant", { key: cart.key, sessionId: "s" }), { kind: "refused", status: 404 });
    assert.deepEqual(await post("b2.shop.test", "adyen-confirm", { h: handle, sessionId: "s" }), { kind: "refused", status: 404 });
    assert.notDeepEqual(await post("engine.test", "other", { key: cart.key }), { kind: "shopless" }, "an unknown suffix is not a page route");
    assert.equal((await post("engine.test", "other", { key: cart.key })).kind, "refused");
    assert.equal((await post("engine.test", "grant/extra", { key: cart.key })).kind, "refused");
    // The page with both proofs: the handler refuses it (400), so the router names no shop.
    assert.deepEqual(await requestShop(t.db, new Request(`https://engine.test/checkouts/cn/${cart.token}?key=${cart.key}&h=${handle}`)), { kind: "shopless" });
  });
  test("only a verified domain names a shop, and a credential cannot cross it", async () => {
    assert.deepEqual(await select("a.shop.test", "/cart/1:1"), { kind: "shop", orgId: a.orgId });
    assert.deepEqual(await select("b.shop.test", "/cart/1:1"), { kind: "refused", status: 404 });
    const path = "/api/2026-10/graphql.json";
    const headers = { "Shopify-Storefront-Private-Token": token };
    const authenticated = await select("engine.test", path, headers);
    assert.equal(authenticated.kind, "shop");
    assert.equal(authenticated.orgId, b.orgId);
    assert.deepEqual(authenticated.publicSettings?.urls, { publicUrl: "https://api.b.test", storefrontOrigin: "https://b.test" });
    assert.deepEqual(await select("a.shop.test", path, headers), { kind: "refused", status: 404 });
    assert.deepEqual(await select("engine.test", "/cart/1:1", { "X-Forwarded-Host": "a.shop.test" }), { kind: "refused", status: 404 });
  });
  test("an IP address is never a verified domain, so it is answered without a lookup; a hostname still is looked up", async () => {
    // cm.shop.domain_set refuses an IP literal (executors.ts domainInput): a row that claims one can only come from outside the engine, and names no shop.
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, '127.0.0.1', true), ($1, '[::1]', true), ($1, '::1', true)", [a.orgId]);
    try {
      for (const host of ["127.0.0.1", "[::1]", "127.0.0.1."]) assert.deepEqual(await select(host, "/cart/1:1"), { kind: "refused", status: 404 }, host);
      const apple = "/.well-known/apple-developer-merchantid-domain-association";
      assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "[::1]:443" }), { kind: "refused", status: 404 });
      assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "127.0.0.1" }), { kind: "refused", status: 404 });
      assert.equal(await resolveDeploymentShop(t.db, { hostname: "127.0.0.1", orgId: b.orgId }), b.orgId, "an IP host does not stand in the way of the shop asked for");
      assert.equal(await resolveDeploymentShop(t.db, { hostname: "a.shop.test", orgId: b.orgId }), null, "a verified hostname still does");
      assert.deepEqual(await select("A.SHOP.TEST.", "/cart/1:1"), { kind: "shop", orgId: a.orgId });
    } finally {
      await t.pool.query("delete from base.cm__domains where host in ('127.0.0.1', '[::1]', '::1')");
    }
  });
  test("Apple Pay's domain file takes the shop from the host the shopper used when a proxy forwards it, and only for that file", async () => {
    const apple = "/.well-known/apple-developer-merchantid-domain-association";
    assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "a.shop.test" }), { kind: "shop", orgId: a.orgId });
    assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "A.shop.test:443" }), { kind: "shop", orgId: a.orgId }, "case and port do not matter");
    assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "b.shop.test" }), { kind: "refused", status: 404 }, "an unverified domain names no shop");
    assert.deepEqual(await select("engine.test", apple, { "X-Forwarded-Host": "evil.test, a.shop.test" }), { kind: "refused", status: 404 }, "the first forwarded host is the shopper's");
    assert.deepEqual(await select("engine.test", "/cart/1:1", { "X-Forwarded-Host": "a.shop.test" }), { kind: "refused", status: 404 }, "any other route ignores it");
  });
  test("checkout capabilities and Stripe webhook paths choose their own active shop", async () => {
    const cart = await newCart(b, [{ variant: b.A, quantity: 1 }]);
    const path = `/checkout/${cart.token}?key=${cart.key}`;
    assert.deepEqual(await select("engine.test", path), { kind: "shop", orgId: b.orgId });
    assert.deepEqual(await select("engine.test", `/checkout?token=${cart.token}&key=${cart.key}`), { kind: "shop", orgId: b.orgId });
    for (const completePath of [`/checkouts/cn/${cart.token}/complete`, `/checkout/${cart.token}/complete`]) {
      assert.deepEqual(await requestShop(t.db, new Request(`https://engine.test${completePath}?key=${cart.key}`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "confirm_token=test",
      })), { kind: "shop", orgId: b.orgId }, `${completePath} with query key`);
      assert.deepEqual(await requestShop(t.db, new Request(`https://engine.test${completePath}`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ key: cart.key, confirm_token: "test" }).toString(),
      })), { kind: "shop", orgId: b.orgId }, `${completePath} with form key`);
      assert.deepEqual(await requestShop(t.db, new Request(`https://a.shop.test${completePath}?key=${cart.key}`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "confirm_token=test",
      })), { kind: "refused", status: 404 }, `${completePath} refused on another shop's domain`);
    }
    assert.deepEqual(await select("a.shop.test", path), { kind: "refused", status: 404 });
    assert.deepEqual(await select("engine.test", "/webhooks/stripe"), { kind: "shop", orgId: a.orgId });
    assert.deepEqual(await select("engine.test", "/webhooks/stripe/shop-b"), { kind: "shop", orgId: b.orgId });
    await t.pool.query("update base.cm__shops set disabled_at=now() where org_id=$1", [b.orgId]);
    assert.deepEqual(await select("engine.test", path), { kind: "refused", status: 404 });
    assert.deepEqual(await requestShop(t.db, new Request(`https://engine.test/checkouts/cn/${cart.token}/complete?key=${cart.key}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "confirm_token=test",
    })), { kind: "refused", status: 404 }, "disabled shop refuses zero-due complete");
    assert.deepEqual(await select("engine.test", "/webhooks/stripe/shop-b"), { kind: "refused", status: 404 });
  });
});
