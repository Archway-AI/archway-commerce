// The pages around a checkout name the shop and send the shopper back to the shop's own cart page (urls.cartUrl).
// A shop is named only from what the request proved: a cart whose secret key matched, the shop whose verified domain served the request, or the
// one shop this deployment takes payments for. A token with a wrong key names nobody.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { setLogSink } from "../ops/log.ts";
import { releaseCheckout } from "./release.ts";
import { FakeStripe, beginCheckout, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const CART_URL = "http://store.test/en-ca/cart";
const header = (html: string) => /<header class="site-header">[\s\S]*?<\/header>/.exec(html)?.[0] ?? "";

describe("the pages around a checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("polish");
    shop = await seedShop(t.db, { stockA: 1 });
  });
  after(async () => { restoreLog(); await t.drop(); });

  test("a refused checkout names the shop of the cart and links to the shop's cart page", async () => {
    const app = testApp(t.db, fakeDeps(new FakeStripe(), { cartUrl: CART_URL }));
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    await t.pool.query("update base.cm__inventory_levels set on_hand = 0 where org_id = $1", [shop.orgId]);
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    const html = await res.text();
    await t.pool.query("update base.cm__inventory_levels set on_hand = case variant_id when $2 then 1 else 10 end where org_id = $1", [shop.orgId, shop.A.id]);
    assert.equal(res.status, 409);
    assert.match(html, /out of stock/);
    assert.match(header(html), />Test shop</, "the shop is named");
    assert.ok(html.includes(`<a class="button" href="${CART_URL}">Back to your cart</a>`), "the button goes to urls.cartUrl");
    assert.ok(!html.includes("http://store.test/cart"), "never the storefront's own /cart");
  });

  test("a wrong key names no shop", async () => {
    const app = testApp(t.db, fakeDeps(new FakeStripe(), { cartUrl: CART_URL }));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const res = await app.request(`/checkout/${cart.token}?key=not-the-key`);
    const html = await res.text();
    assert.equal(res.status, 404);
    assert.ok(!html.includes("Test shop"), "an unproved token says nothing about its shop");
    assert.match(header(html), />Checkout</);
  });

  test("a session that was not paid names the shop and links to the shop's cart page", async () => {
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe, { cartUrl: CART_URL }));
    const started = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, started.checkout.id));
    const res = await app.request(`/orders/thanks?session_id=${started.sessionId}`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Payment was not completed/);
    assert.match(header(html), />Test shop</);
    assert.ok(html.includes(`<a class="button" href="${CART_URL}">Back to your cart to try again</a>`));
    assert.ok(header(html).includes(`href="${CART_URL}"`), "Return to cart in the header too");
    assert.ok(!html.includes("http://store.test/cart"));
  });

  test("an unknown session names the deployment's one payments shop, and no shop when there is none", async () => {
    const one = testApp(t.db, fakeDeps(new FakeStripe(), { paymentsShop: shop.orgId }));
    const res = await one.request("/orders/thanks?session_id=cs_test_unknown");
    assert.equal(res.status, 404);
    assert.match(header(await res.text()), />Test shop</);
    const none = await one.request("/orders/thanks");
    assert.match(header(await none.text()), />Test shop</);
    const shared = testApp(t.db, fakeDeps(new FakeStripe()));
    const other = await shared.request("/orders/thanks?session_id=cs_test_unknown");
    assert.ok(!(await other.text()).includes("Test shop"));
  });

  test("an unknown session on a shop's verified domain names that shop", async () => {
    await t.pool.query("insert into base.cm__domains (host, org_id, verified) values ('pay.polish.test', $1, true)", [shop.orgId]);
    const app = testApp(t.db, fakeDeps(new FakeStripe()));
    const res = await app.request("http://pay.polish.test/orders/thanks?session_id=cs_test_unknown");
    assert.equal(res.status, 404);
    assert.match(header(await res.text()), />Test shop</);
  });

  test("a hosted session's cancel_url is the shop's cart page", async () => {
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe, { checkoutUi: "hosted", cartUrl: CART_URL }));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    assert.equal((await app.request(`/checkout/${cart.token}?key=${cart.key}`)).status, 303);
    assert.equal(stripe.last().params.cancel_url, CART_URL);
  });
});
