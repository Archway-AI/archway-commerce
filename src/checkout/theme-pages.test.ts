// One theme across the hosted checkout, the thank-you page and the order status page. Each themed page carries one style element
// and a Content-Security-Policy that allows exactly that element (its sha256) and the logo's origin. A shop with no theme serves the page and the
// policy it had. A logo whose domain is no longer verified is dropped, and the rest of the theme stays.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { orders, shopDomains, shopPolicies } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const SECRET = "customer-secret-for-tests-0123456789abcdef";
const LOGO = "https://shop.brand.example/files/logo.png";
const THEME = { accentColor: "#7C3AED", backgroundColor: "#FFFDF8", headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF", fontFamily: "serif", borderRadiusPx: 2, logoUrl: LOGO, logoMaxHeightPx: 36 };

const directive = (csp: string | null, name: string) => (csp ?? "").split(";").map((d) => d.trim().split(/\s+/)).find(([n]) => n === name)?.slice(1) ?? [];
const styleOf = (html: string) => /<style>([^<]*)<\/style>/.exec(html)?.[1] ?? null;
const sha = (css: string) => `'sha256-${createHash("sha256").update(css, "utf8").digest("base64")}'`;

describe("the checkout theme on the served pages", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;
  let orderSession = "";
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("themepages");
    shop = await seedShop(t.db, { stockA: 5, stockB: 15 });
    await t.db.insert(shopDomains).values({ orgId: shop.orgId, host: "shop.brand.example", verified: true });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }));
    const started = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "theme@example.com");
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_theme_1" }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    orderSession = started.sessionId;
  });
  after(async () => { restoreLog(); await t.drop(); });

  const setTheme = (theme: unknown) => t.pool.query(
    "insert into base.cm__checkout_settings (org_id, theme, theme_version) values ($1, $2, 1) on conflict (org_id) do update set theme = excluded.theme, theme_version = base.cm__checkout_settings.theme_version + 1",
    [shop.orgId, theme === null ? null : JSON.stringify(theme)],
  );
  const checkoutPage = async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    return { html: await res.text(), csp: res.headers.get("content-security-policy") };
  };
  const thanksPage = async () => {
    const res = await app.request(`/orders/thanks?session_id=${orderSession}`);
    assert.equal(res.status, 200);
    return { html: await res.text(), csp: res.headers.get("content-security-policy") };
  };
  const statusPage = async () => {
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, orderSession)));
    const now = new Date();
    const status = orderStatusRoutes(t.db, { now: () => now, secret: SECRET, storefrontUrl: "http://store.test", publicUrl: "http://archway.test" } as never);
    const res = await status.fetch(new Request(orderStatusLink("http://status.test", SECRET, order, now)));
    assert.equal(res.status, 200);
    return { html: await res.text(), csp: res.headers.get("content-security-policy") };
  };

  test("with no theme, no page has a style element or a hash in its policy", async () => {
    for (const { html, csp } of [await checkoutPage(), await thanksPage(), await statusPage()]) {
      assert.equal(styleOf(html), null);
      assert.ok(!(csp ?? "").includes("sha256-"), csp ?? "");
      assert.ok(!directive(csp, "img-src").includes("https://shop.brand.example"));
    }
  });

  test("the checkout and thank-you pages carry the theme as one style element their policy allows by hash, and the logo's origin only", async () => {
    await setTheme(THEME);
    for (const { html, csp } of [await checkoutPage(), await thanksPage()]) {
      const css = styleOf(html);
      assert.ok(css, "a style element");
      assert.ok(html.indexOf("<style>") < html.indexOf("</head>"), "in the head");
      assert.equal(html.split("<style>").length, 2, "exactly one");
      assert.match(css, /--accent:#7C3AED/);
      assert.match(css, /url\("https:\/\/shop\.brand\.example\/files\/logo\.png"\)/);
      assert.deepEqual(directive(csp, "style-src"), ["'self'", sha(css)]);
      assert.ok(directive(csp, "img-src").includes("https://shop.brand.example"), csp ?? "");
      assert.ok(!directive(csp, "img-src").includes(LOGO), "the origin, not the whole address");
    }
  });

  test("the order status page carries the same style element; its policy already allows inline style, so it gains only the logo's origin", async () => {
    const { html, csp } = await statusPage();
    const css = styleOf(html);
    assert.ok(css);
    assert.equal(css, styleOf((await checkoutPage()).html), "the same theme on every page");
    assert.ok(directive(csp, "style-src").includes("'unsafe-inline'"));
    assert.ok(!(csp ?? "").includes("sha256-"), "a hash would switch 'unsafe-inline' off");
    assert.ok(directive(csp, "img-src").includes("https://shop.brand.example"), csp ?? "");
  });

  test("a logo whose domain is no longer verified is dropped from the page and its policy; the colours stay", async () => {
    await t.db.update(shopDomains).set({ verified: false }).where(and(eq(shopDomains.orgId, shop.orgId), eq(shopDomains.host, "shop.brand.example")));
    for (const { html, csp } of [await checkoutPage(), await thanksPage(), await statusPage()]) {
      const css = styleOf(html) ?? "";
      assert.match(css, /--accent:#7C3AED/);
      assert.ok(!css.includes("shop.brand.example"), css);
      assert.ok(!directive(csp, "img-src").includes("https://shop.brand.example"), csp ?? "");
    }
    await t.db.update(shopDomains).set({ verified: true }).where(and(eq(shopDomains.orgId, shop.orgId), eq(shopDomains.host, "shop.brand.example")));
  });

  test("an inline header is inside the layout with the centered brand, optional bag, and compact checkout controls", async () => {
    const inline = { ...THEME, colorScheme: "dark", backgroundColor: "#17191C", headerLayout: "inline", logoAlignment: "center", logoWidthPx: 125, compactPolicyLinks: true };
    await t.db.insert(shopPolicies).values({ orgId: shop.orgId, kind: "shipping", title: "Shipping & returns", legacyId: 55n, handle: "shipping-policy", bodyHtml: "<p>Store copy</p>" });
    await setTheme({ ...inline, cartLinkStyle: "icon" });
    const { html } = await checkoutPage();
    assert.match(html, /id="checkout-root"[\s\S]+<header class="site-header inline center">[\s\S]+<main id="main"/);
    assert.match(html, /class="back bag"[^>]*aria-label="Return to cart"/);
    assert.match(html, /<h2 id="express-h">Express checkout<\/h2>/);
    assert.match(html, /<p class="or"><span>OR<\/span>/);
    assert.match(html, /id="discount-apply" disabled/);
    assert.match(html, /id="show-policies"[^>]*>Terms and policies<\/button>/);
    assert.match(html, /<dialog id="policy-dialog" aria-labelledby="show-policies">/);
    assert.match(html, /href="http:\/\/store.test\/policies\/shipping-policy"[^>]*>Shipping &amp; returns<\/a>/);
    assert.doesNotMatch(html, /Store copy/);
    assert.match(html, /id="f-firstName"[^>]*required/);
    assert.doesNotMatch(html, /id="f-company"/);
    await setTheme({ ...inline, cartLinkStyle: "hidden" });
    assert.doesNotMatch((await checkoutPage()).html, /class="back|Return to cart/);
  });

  test("a stored theme that does not parse is the default look: no style element", async () => {
    await setTheme({ accentColor: "#000000;}</style><script>alert(1)</script>" });
    for (const { html, csp } of [await checkoutPage(), await thanksPage(), await statusPage()]) {
      assert.equal(styleOf(html), null);
      assert.ok(!html.includes("<script>alert(1)"));
      assert.ok(!(csp ?? "").includes("sha256-"));
    }
  });

  test("a stored logo whose host is not a DNS name renders the default theme and an unchanged policy", async () => {
    await setTheme(null);
    const plain = await checkoutPage();
    for (const logoUrl of ["https://shop.brand.example&sol;;sandbox/x.png", "https://shop.brand.example&sol;.evil.example/x.png"]) {
      await setTheme({ ...THEME, logoUrl });
      const { html, csp } = await checkoutPage();
      assert.equal(styleOf(html), null, logoUrl);
      assert.equal(csp, plain.csp, logoUrl);
      assert.ok(!(csp ?? "").includes("sandbox") && !(csp ?? "").includes("evil.example"));
      assert.equal(directive(csp, "sandbox").length, 0);
    }
    await setTheme(THEME);
    assert.deepEqual(directive((await checkoutPage()).csp, "img-src").filter((v) => v.includes("brand")), ["https://shop.brand.example"], "a normal logo still works");
  });
});
