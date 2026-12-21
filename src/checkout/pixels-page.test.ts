// The custom pixel sandbox page and the checkout and thank-you pages that frame it. A shop with no connected pixel gets exactly the page it
// had (no data-pixels, no pixels.js, no frame-src 'self'). With one, the page names it, loads pixels.js before its own script and lets only its own
// origin be framed; the sandbox page is served with its own policy, only for a connected pixel whose stored values still pass, and holds no secret.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { PIXEL_RUNTIME } from "./asset-names.ts";
import { readFileSync } from "node:fs";
import { beginCheckout, newCart } from "./test-support.ts";
import { pixelFrame } from "../pixels/custom.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const attr = (html: string, name: string) => {
  const m = new RegExp(`${name}="([^"]*)"`).exec(html);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&amp;/g, "&") : null;
};

describe("custom pixels on the checkout and thank-you pages", () => {
  let w: OrderWorld;
  let pixelId: string;
  before(async () => { w = await orderWorld("pxp"); });
  after(async () => { await w.done(); });

  const checkoutPage = async () => {
    const cart = await newCart(w.shop, [{ variant: w.shop.A, quantity: 1 }]);
    const res = await w.app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`);
    return { res, html: await res.text(), cart };
  };

  test("a shop with no connected pixel: the checkout page is as it was", async () => {
    const created = await w.ok("POST", "/custom-pixels", { name: "Meta", code: "analytics.subscribe('all_events', function () {});", allowedDomains: ["connect.facebook.net"] }, 201);
    pixelId = created.id;
    const { res, html } = await checkoutPage();
    assert.equal(res.status, 200);
    assert.equal(attr(html, "data-pixels"), null, "a disconnected pixel is not on the page");
    assert.ok(!html.includes("pixels.js"));
    assert.ok(!/frame-src[^;]*'self'/.test(res.headers.get("content-security-policy") ?? ""));
  });

  test("a connected pixel: the page names its sandbox page, loads pixels.js first and frames only its own origin beside Stripe's", async () => {
    await w.ok("POST", `/custom-pixels/${pixelId}/connect`, {});
    const { res, html, cart } = await checkoutPage();
    assert.equal(res.status, 200);
    const config = JSON.parse(attr(html, "data-pixels")!);
    assert.deepEqual(config.pixels, [{ id: pixelId, src: `/checkouts/pixels/${w.shop.orgId}/${pixelId}`, privacy: { analytics: true, marketing: true, preferences: false, saleOfData: false }, cookieNames: [] }]);
    assert.equal(typeof config.shop.name, "string");
    assert.ok(html.indexOf("/checkout-assets/pixels.js") < html.search(/\/checkout-assets\/checkout\.[0-9a-f]{12}\.js/), "pixels.js runs before checkout.js");
    assert.ok(!attr(html, "data-pixels")!.includes(cart.key), "the cart's key is not in the pixel config");
    const csp = res.headers.get("content-security-policy")!;
    assert.match(csp, /frame-src 'self' https:\/\/js\.stripe\.com/);
    assert.match(csp, /script-src 'self' https:\/\/js\.stripe\.com https:\/\/\*\.js\.stripe\.com;/, "no pixel host is added to the checkout page's own policy");
    assert.ok(!csp.includes("facebook"), "a pixel's hosts are its sandbox's, never the page's");
  });

  test("pixels.js is served as a script, with nosniff", async () => {
    const res = await w.app.request("/checkout-assets/pixels.js");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  test("the sandbox page: its own policy, no cache, no referrer, and the pixel's code wrapped", async () => {
    const res = await w.app.request(`/checkouts/pixels/${w.shop.orgId}/${pixelId}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const expected = pixelFrame({ kind: "custom", code: "analytics.subscribe('all_events', function () {});", gtm: null, allowedDomains: ["connect.facebook.net"] }, PIXEL_RUNTIME);
    assert.equal(html, expected.html);
    assert.equal(res.headers.get("content-security-policy"), expected.csp);
    assert.match(expected.csp, /^sandbox allow-scripts; default-src 'none'; script-src 'sha256-[^']+' 'sha256-[^']+' https:\/\/connect\.facebook\.net; connect-src https:\/\/connect\.facebook\.net;/);
    assert.ok(!/unsafe-inline|unsafe-eval|allow-same-origin/.test(expected.csp));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  test("the sandbox page is a 404 for a disconnected pixel, another shop, a bad id, or stored code that no longer passes", async () => {
    const other = "0191f5f5-0000-7000-8000-00000000ffff";
    assert.equal((await w.app.request(`/checkouts/pixels/${other}/${pixelId}`)).status, 404, "another shop");
    assert.equal((await w.app.request(`/checkouts/pixels/${w.shop.orgId}/not-a-uuid`)).status, 404, "a bad id");
    assert.equal((await w.app.request(`/checkouts/pixels/${w.shop.orgId.toUpperCase()}/${pixelId}`)).status, 404, "not the address the page names");
    await w.t.pool.query("update base.cm__custom_pixels set code = $3 where org_id = $1 and id = $2", [w.shop.orgId, pixelId, "1;</script><script>alert(1)//"]);
    const broken = await w.app.request(`/checkouts/pixels/${w.shop.orgId}/${pixelId}`);
    assert.equal(broken.status, 404, "stored code that no longer passes");
    assert.ok(!(await broken.text()).includes("alert"));
    assert.equal(attr((await checkoutPage()).html, "data-pixels"), null, "nor is it framed: the page is as it was");
    await w.t.pool.query("update base.cm__custom_pixels set code = $3 where org_id = $1 and id = $2", [w.shop.orgId, pixelId, "analytics.subscribe('all_events', function () {});"]);
    await w.ok("POST", `/custom-pixels/${pixelId}/disconnect`, {});
    assert.equal((await w.app.request(`/checkouts/pixels/${w.shop.orgId}/${pixelId}`)).status, 404);
    await w.ok("POST", `/custom-pixels/${pixelId}/connect`, {});
  });

  test("the confirming page lets the thank-you page it swaps in frame the pixel, and starts pixels.js before thanks.js", async () => {
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }]);
    w.stripe.complete(started.sessionId, "paid");
    const res = await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(started.sessionId)}`);
    assert.match(await res.text(), /id="pending-root"/);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-src 'self'/);
    const source = readFileSync(new URL("./assets/pending.js", import.meta.url), "utf8");
    assert.match(source, /for \(const name of \["pixels\.js", "thanks\.js"\]\)/, "the swap starts the pixel host before the analytics hook");
  });

  test("the thank-you page names the pixel beside its analytics hook, pixels.js before thanks.js", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const res = await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(order.stripeCheckoutSessionId!)}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const config = JSON.parse(attr(html, "data-pixels")!);
    assert.equal(config.pixels[0].id, pixelId);
    assert.ok(html.indexOf("/checkout-assets/pixels.js") < html.indexOf("/checkout-assets/thanks.js"));
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-src 'self'/);
    assert.ok(!attr(html, "data-pixels")!.includes(order.stripeCheckoutSessionId!), "the session id is not in the pixel config");
  });
});
