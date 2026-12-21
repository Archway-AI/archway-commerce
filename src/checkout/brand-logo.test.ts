// The shop's logo (cm__shops.brand_logo_url, else brand_square_logo_url) heads the checkout, thank-you, refusal and order
// status pages, with the shop's name as its text. Only an https address with no credentials is shown, and each page's policy allows that one
// image host. A shop with no usable logo gets the page it had: its name as text, and no new image host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { orders, shops } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { checkoutCsp } from "./checkout-page.ts";
import { render, fixture } from "./checkout-page-test-support.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const LOGO = "https://cdn.brand.test/logo.png";
const header = (html: string) => /<header class="site-header">[\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
const imgSrc = (csp: string | null) => (csp ?? "").split(";").map((d) => d.trim().split(/\s+/)).find(([name]) => name === "img-src")?.slice(1) ?? [];
const GOLDEN = readFileSync(new URL("./checkout-page.payment.golden.html", import.meta.url), "utf8");
const unhashed = (html: string) => html.replace(/(\/checkout-assets\/checkout)\.[0-9a-f]{12}\.(js|css)"/g, '$1.$2"');
const SECRET = "customer-secret-for-tests-0123456789abcdef";

describe("the shop's logo in the page header", () => {
  test("the checkout page shows the logo with the shop's name as its text, and the page without one is byte-identical", () => {
    const withLogo = render("payment", fixture("payment"), { logoUrl: LOGO });
    assert.ok(header(withLogo).includes(`<a class="brand" href="https://shop.example"><img class="logo" src="${LOGO}" alt="Test shop"></a>`), header(withLogo));
    assert.equal(unhashed(render("payment")), GOLDEN);
    assert.equal(unhashed(render("payment", fixture("payment"), { logoUrl: null })), GOLDEN);
  });

  test("an address that is not https, or carries credentials, is not shown", () => {
    for (const unsafe of ["http://cdn.brand.test/logo.png", "javascript:alert(1)", "https://user:pw@cdn.brand.test/logo.png", "data:image/png;base64,AAAA", "not a url"]) {
      assert.equal(unhashed(render("payment", fixture("payment"), { logoUrl: unsafe })), GOLDEN, unsafe);
    }
  });

  test("the checkout policy allows the logo's host only when there is a logo", () => {
    assert.ok(imgSrc(checkoutCsp(new Map(), { logoUrl: LOGO })).includes("https://cdn.brand.test"));
    assert.deepEqual(imgSrc(checkoutCsp(new Map(), { logoUrl: "http://cdn.brand.test/x.png" })), imgSrc(checkoutCsp(new Map())));
  });

  describe("on the served pages", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let shop: Shop;
    let stripe: FakeStripe;
    let app: ReturnType<typeof testApp>;
    let restoreLog: () => void;
    before(async () => {
      restoreLog = setLogSink(() => {});
      t = await testDatabase("brandlogo");
      shop = await seedShop(t.db, { stockA: 5 });
      await t.db.update(shops).set({ brandSquareLogoUrl: "https://cdn.brand.test/square.png", brandLogoUrl: LOGO }).where(eq(shops.orgId, shop.orgId));
      stripe = new FakeStripe();
      app = testApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }));
    });
    after(async () => { restoreLog(); await t.drop(); });

    const shows = (html: string, csp: string | null, logo = LOGO) => {
      assert.ok(header(html).includes(`<img class="logo" src="${logo}" alt="Test shop">`), header(html));
      assert.ok(imgSrc(csp).includes(new URL(logo).origin), `img-src allows the logo: ${csp}`);
    };

    test("the checkout page", async () => {
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 200);
      shows(await res.text(), res.headers.get("content-security-policy"));
    });

    test("a refusal page and the order-not-found page", async () => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
      await t.pool.query("update base.cm__inventory_levels set on_hand = 0 where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id]);
      const refused = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      await t.pool.query("update base.cm__inventory_levels set on_hand = 5 where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id]);
      assert.equal(refused.status, 409);
      shows(await refused.text(), refused.headers.get("content-security-policy"));
      const unknown = await app.request("/orders/thanks?session_id=cs_test_nothing");
      assert.equal(unknown.status, 404);
      shows(await unknown.text(), unknown.headers.get("content-security-policy"));
    });

    test("the thank-you page and the order status page", async () => {
      const started = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "logo@example.com");
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_logo_1" }));
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      const thanks = await app.request(`/orders/thanks?session_id=${started.sessionId}`);
      assert.equal(thanks.status, 200);
      shows(await thanks.text(), thanks.headers.get("content-security-policy"));

      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
      const now = new Date();
      const status = orderStatusRoutes(t.db, { now: () => now, secret: SECRET, storefrontUrl: "http://store.test" } as never);
      const res = await status.fetch(new Request(orderStatusLink("http://status.test", SECRET, order, now)));
      assert.equal(res.status, 200);
      shows(await res.text(), res.headers.get("content-security-policy"));
    });

    test("the square logo stands in when there is no wide one, and an unusable logo leaves the name as text", async () => {
      await t.db.update(shops).set({ brandLogoUrl: null }).where(eq(shops.orgId, shop.orgId));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      shows(await res.text(), res.headers.get("content-security-policy"), "https://cdn.brand.test/square.png");

      await t.db.update(shops).set({ brandSquareLogoUrl: "http://cdn.brand.test/square.png" }).where(eq(shops.orgId, shop.orgId));
      const plain = await app.request("/orders/thanks?session_id=cs_test_nothing");
      const html = await plain.text();
      assert.ok(header(html).includes(`<a class="brand" href="http://store.test">Test shop</a>`), header(html));
      assert.ok(!imgSrc(plain.headers.get("content-security-policy")).some((h) => h.includes("brand.test")));
    });
  });
});
