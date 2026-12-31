// The order summary's discount code box (src/checkout/discount.ts) and the summary's copy. Real Postgres, the Stripe test double, and the real
// routes: the code goes through the storefront's cart write, the page loads again, and that load starts the fresh Stripe session.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { cartGid, lineGid, writeCart } from "../cart/cart.ts";
import { cartLines, carts, checkouts, discountCodes, inventoryLevels, shopSettingsRows } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { assetUrl } from "./asset-names.ts";
import { formatMoney } from "./pages.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("the checkout page's discount code box", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  const unmute = setLogSink(() => {});

  before(async () => {
    t = await testDatabase("checkout_discount");
    shop = await seedShop(t.db, { flatShippingMinor: 500n });
    for (const variant of [shop.A, shop.B]) await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, variant.id));
    const code = (c: string, values: Partial<typeof discountCodes.$inferInsert>) => t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: c, kind: "percentage", percentOff: "10.00", ...values });
    await code("OTHERITEM", { appliesTo: "products", productIds: [randomUUIDv7()] });
    await code("BIGSPEND", { minSubtotalMinor: 1_000_000n, currency: "CAD" });
    await code("VIPONLY", { customerIds: [randomUUIDv7()] });
    await code("VIPCAPPED", { customerIds: [randomUUIDv7()], usageLimit: 1, usedCount: 1 });
    await code("CAPPED", { usageLimit: 1, usedCount: 1 });
  });
  after(async () => { await t.drop(); unmute(); });
  beforeEach(() => { stripe = new FakeStripe(); app = testApp(t.db, fakeDeps(stripe)); });

  type Cart = Awaited<ReturnType<typeof newCart>>;
  const cartOf = (codes: string[] = []) => newCart(shop, [{ variant: shop.B, quantity: 2 }, { variant: shop.A, quantity: 1 }], codes);
  /** Opens (or reloads) the checkout page, as the browser does after a change. */
  const open = async (cart: Cart) => {
    const res = await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const sessionId = /data-session-id="([^"]+)"/.exec(html)![1];
    return { html, sessionId, total: /data-total>([^<]*)</.exec(html)![1] };
  };
  const post = (cart: Cart, body: Record<string, unknown>, contentType = "application/json") =>
    app.request(`/checkouts/cn/${cart.token}/discount`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": contentType } });
  const codesOf = async (cart: Cart) => (await t.db.select({ codes: carts.discountCodes }).from(carts).where(eq(carts.token, cart.token)))[0].codes;
  /** What the Stripe session charges: its lines, less its coupon, plus its first shipping rate. */
  const stripeAmount = (sessionId: string) => {
    const { params } = stripe.sessions.get(sessionId)!;
    const lines = (params.line_items ?? []).reduce((sum, item) => sum + (item.price_data?.unit_amount ?? 0) * (item.quantity ?? 0), 0);
    const couponId = (params.discounts ?? [])[0]?.coupon;
    const coupon = couponId ? stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === couponId)?.amount_off ?? 0 : 0;
    const shipping = (params.shipping_options ?? [])[0]?.shipping_rate_data?.fixed_amount?.amount ?? 0;
    return lines - coupon + shipping;
  };
  const checkoutTotal = async (sessionId: string) => (await t.db.select({ total: checkouts.totalMinor }).from(checkouts).where(eq(checkouts.stripeSessionId, sessionId)))[0].total!;

  test("discount attempts share a five-minute client quota across carts", async () => {
    const first = await cartOf();
    const second = await cartOf();
    const session = await open(first);
    const next = await open(second);
    const attempt = (cart: Cart, sessionId: string, ip: string) => app.request(`/checkouts/cn/${cart.token}/discount`, {
      method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ key: cart.key, sessionId, code: "INVALID" }),
    }, { incoming: { socket: { remoteAddress: ip } } });
    for (let i = 0; i < 30; i++) assert.equal((await attempt(first, session.sessionId, "192.0.2.1")).status, 422);
    const refused = await attempt(second, next.sessionId, "192.0.2.1");
    assert.equal(refused.status, 429);
    const wait = Number(refused.headers.get("Retry-After"));
    assert.ok(wait > 240 && wait <= 300);
    assert.equal((await attempt(second, next.sessionId, "192.0.2.2")).status, 422);
  });

  test("apply: the cart takes the code, the page loads with it, the old session ends, and the new Stripe amount is the page's total", async () => {
    const cart = await cartOf();
    const first = await open(cart);
    assert.equal(stripeAmount(first.sessionId), Number(await checkoutTotal(first.sessionId)));
    const res = await post(cart, { key: cart.key, sessionId: first.sessionId, code: " save10 " });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { discountCodes: ["save10"] });
    assert.deepEqual(await codesOf(cart), ["save10"]);
    const second = await open(cart);
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(stripe.sessions.get(first.sessionId)!.status, "expired", "the old session cannot be paid any more");
    const applied = /<ul class="codes"[^>]*>([\s\S]*?)<\/ul>/.exec(second.html)?.[1];
    assert.ok(applied, "the applied codes are listed");
    assert.match(applied, /^<li><span class="code">(save10|SAVE10)<\/span> <button type="button" class="link" data-remove-code="\1" aria-label="Remove discount code \1">Remove<\/button><\/li>$/);
    const total = await checkoutTotal(second.sessionId);
    assert.ok(total < await checkoutTotal(first.sessionId), "the discount is in the price");
    assert.equal(stripeAmount(second.sessionId), Number(total), "Stripe charges the checkout's total");
    assert.equal(second.total, formatMoney(total, "CAD"), "and the page shows that same total");
  });

  test("remove: the code goes, and the new Stripe amount is the page's total again", async () => {
    const cart = await cartOf(["SAVE10"]);
    const first = await open(cart);
    assert.match(first.html, /data-remove-code="SAVE10"/);
    const res = await post(cart, { key: cart.key, sessionId: first.sessionId, code: "save10", remove: true });
    assert.equal(res.status, 200);
    assert.deepEqual(await codesOf(cart), []);
    const second = await open(cart);
    assert.ok(!/data-remove-code|class="discount"/.test(second.html));
    const total = await checkoutTotal(second.sessionId);
    assert.equal(stripeAmount(second.sessionId), Number(total));
    assert.equal(second.total, formatMoney(total, "CAD"));
  });

  test("an unknown code is refused in the page, and nothing changes: the cart, the session", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    const res = await post(cart, { key: cart.key, sessionId, code: "NOPE" });
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: "Enter a valid discount code" });
    assert.deepEqual(await codesOf(cart), []);
    assert.equal(stripe.sessions.get(sessionId)!.status, "open");
    assert.equal((await post(cart, { key: cart.key, sessionId, code: "   " })).status, 422, "an empty code too");
  });

  test("a refused code writes nothing to the cart, and an applied one writes it once", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    const version = async () => (await t.db.select({ version: carts.version }).from(carts).where(eq(carts.token, cart.token)))[0].version;
    const start = await version();
    for (const code of ["NOPE", "OTHERITEM", "BIGSPEND", "VIPONLY"]) assert.equal((await post(cart, { key: cart.key, sessionId, code })).status, 422, code);
    assert.equal(await version(), start, "no write for a code that is not kept, so no concurrent cart edit can be lost to a write-back");
    assert.equal((await post(cart, { key: cart.key, sessionId, code: "SAVE10" })).status, 200);
    assert.equal(await version(), start + 1);
  });

  test("a code that does not apply to this cart says why and is not kept", async () => {
    const cart = await cartOf(["SAVE10"]);
    const { sessionId } = await open(cart);
    for (const [code, message] of [["OTHERITEM", /does not apply to the items/], ["BIGSPEND", /minimum subtotal/]] as const) {
      const res = await post(cart, { key: cart.key, sessionId, code });
      assert.equal(res.status, 422, code);
      assert.match((await res.json() as { error: string }).error, message);
      assert.deepEqual(await codesOf(cart), ["SAVE10"], "the cart keeps what it had");
    }
  });

  test("a code for other customers reads exactly as an unknown code: the page never says it exists", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    const res = await post(cart, { key: cart.key, sessionId, code: "VIPONLY" });
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: "Enter a valid discount code" });
  });

  test("a code for other customers that has reached its usage limit still reads exactly as an unknown code; a public one says it is used up", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    const unknown = await post(cart, { key: cart.key, sessionId, code: "NOPE" });
    const restricted = await post(cart, { key: cart.key, sessionId, code: "VIPCAPPED" });
    assert.deepEqual([restricted.status, await restricted.json()], [unknown.status, await unknown.json()]);
    const capped = await post(cart, { key: cart.key, sessionId, code: "CAPPED" });
    assert.deepEqual([capped.status, await capped.json()], [422, { error: "This discount code has reached its usage limit." }]);
    assert.deepEqual(await codesOf(cart), []);
  });

  test("applying the same code twice keeps one", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    assert.equal((await post(cart, { key: cart.key, sessionId, code: "SAVE10" })).status, 200);
    const again = await post(cart, { key: cart.key, sessionId, code: "Save10" });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { discountCodes: ["SAVE10"] });
    assert.deepEqual(await codesOf(cart), ["SAVE10"]);
  });

  test("another shopper's cart is untouched: its key, its session, or a superseded session of this cart open nothing", async () => {
    const mine = await cartOf();
    const theirs = await cartOf(["FIVEOFF"]);
    const me = await open(mine);
    const them = await open(theirs);
    for (const [cart, body] of [
      [mine, { key: theirs.key, sessionId: me.sessionId, code: "SAVE10" }],
      [mine, { key: mine.key, sessionId: them.sessionId, code: "SAVE10" }],
      [theirs, { key: mine.key, sessionId: me.sessionId, code: "SAVE10" }],
      [theirs, { key: theirs.key, sessionId: me.sessionId, code: "FIVEOFF", remove: true }],
    ] as const) {
      const res = await post(cart, body);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "Not found" });
    }
    await open(mine); // a reload: the first session is superseded
    assert.equal((await post(mine, { key: mine.key, sessionId: me.sessionId, code: "SAVE10" })).status, 404, "the old tab's session no longer opens it");
    assert.deepEqual(await codesOf(mine), []);
    assert.deepEqual(await codesOf(theirs), ["FIVEOFF"]);
  });

  test("a forged post is refused as the other checkout writes are: not JSON, or without the page's secrets", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    assert.equal((await post(cart, { key: cart.key, sessionId, code: "SAVE10" }, "text/plain")).status, 415, "a cross-site form cannot send JSON");
    assert.equal((await post(cart, { key: cart.key, sessionId, code: "SAVE10" }, "application/x-www-form-urlencoded")).status, 415);
    assert.equal((await post(cart, { sessionId, code: "SAVE10" })).status, 400);
    assert.equal((await post(cart, { key: cart.key, code: "SAVE10" })).status, 400);
    assert.equal((await post(cart, { key: cart.key, sessionId, code: 7 })).status, 400);
    assert.deepEqual(await codesOf(cart), []);
  });

  test("only JSON's own media type is taken (a charset is fine), and a body no larger than the box needs", async () => {
    const cart = await cartOf();
    const { sessionId } = await open(cart);
    const body = { key: cart.key, sessionId, code: "NOPE" };
    for (const type of ["application/jsonx", "application/json-patch+json", "application/jsonp; charset=utf-8"]) {
      assert.equal((await post(cart, body, type)).status, 415, type);
    }
    for (const type of ["application/json; charset=utf-8", "Application/JSON"]) assert.equal((await post(cart, body, type)).status, 422, type);
    const padded = await post(cart, { ...body, code: "SAVE10", padding: "x".repeat(1024 * 1024) });
    assert.equal(padded.status, 413);
    assert.deepEqual(await codesOf(cart), []);
  });

  describe("the summary's copy", () => {
    test("Subtotal counts the items (the sum of quantities), and taxes are estimated until an address is known", async () => {
      const { html } = await open(await cartOf());
      assert.match(html, /<dt>Subtotal &middot; 3 items<\/dt>/);
      assert.match(html, /<dt data-label="tax">Estimated taxes<\/dt><dd data-row="tax">/);
      const one = await open(await newCart(shop, [{ variant: shop.B, quantity: 1 }]));
      assert.match(one.html, /<dt>Subtotal &middot; 1 item<\/dt>/);
    });

    test("the discount box: a field, an Apply button and an error slot, in the order summary", async () => {
      const { html } = await open(await cartOf());
      const summary = /<aside class="summary"[\s\S]*?<\/aside>/.exec(html)![0];
      assert.match(summary, /<form class="discount-form" id="discount-form" novalidate aria-label="Discount code">/);
      assert.match(summary, /<label for="f-discount">Discount code<\/label><input type="text" id="f-discount" aria-describedby="e-discount" name="discountCode"/);
      assert.match(summary, /<button type="submit" class="button secondary" id="discount-apply">Apply<\/button>/);
      assert.match(summary, /<p class="field-error" id="e-discount" role="alert"><\/p>/);
    });
  });
});

// The same box as the shopper's browser reaches it: through the production router (src/server.ts), which picks the shop before any route runs.
describe("the discount code box through the production router", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  const stripe = new FakeStripe();
  const unmute = setLogSink(() => {});

  before(async () => {
    t = await testDatabase("checkout_discount_router");
    shop = await seedShop(t.db, { flatShippingMinor: 500n });
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id));
    await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "urls.publicUrl": "http://archway.test", "urls.storefrontUrl": "http://store.test", "stripe.publishableKey": "pk_test_fixture" } });
    app = await createShopApp(t.db, { env: {}, forShop(_orgId, checkout) { checkout.stripe = stripe; } }) as Hono;
  });
  after(async () => { await t.drop(); unmute(); });

  const open = async (cart: Awaited<ReturnType<typeof newCart>>) => {
    const res = await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    return { html, sessionId: /data-session-id="([^"]+)"/.exec(html)![1], total: /data-total>([^<]*)</.exec(html)![1] };
  };
  const post = (cart: Awaited<ReturnType<typeof newCart>>, body: Record<string, unknown>) =>
    app.request(`/checkouts/cn/${cart.token}/discount`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  const totalOf = async (sessionId: string) => (await t.db.select({ total: checkouts.totalMinor }).from(checkouts).where(eq(checkouts.stripeSessionId, sessionId)))[0].total;

  test("apply, then remove: each answers 200, and each reload's session is priced from the cart (CAD 25.00, 23.00, 25.00)", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }]);
    const first = await open(cart);
    assert.equal(await totalOf(first.sessionId), 2500n);
    const applied = await post(cart, { key: cart.key, sessionId: first.sessionId, code: "SAVE10", remove: false });
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.deepEqual(await applied.json(), { discountCodes: ["SAVE10"] });
    const second = await open(cart);
    assert.equal(await totalOf(second.sessionId), 2300n);
    assert.equal(second.total, formatMoney(2300n, "CAD"));
    const removed = await post(cart, { key: cart.key, sessionId: second.sessionId, code: "SAVE10", remove: true });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(await removed.json(), { discountCodes: [] });
    const third = await open(cart);
    assert.equal(await totalOf(third.sessionId), 2500n);
    assert.equal(third.total, formatMoney(2500n, "CAD"));
  });

  test("a refusal preserves the code and version committed while the checkout waited for the cart", async () => {
    await t.db.update(discountCodes).set({ minSubtotalMinor: 1500n, currency: "CAD" })
      .where(and(eq(discountCodes.orgId, shop.orgId), eq(discountCodes.code, "SAVE10")));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }]);
    const { sessionId } = await open(cart);
    const [line] = await t.db.select({ id: cartLines.id }).from(cartLines).where(eq(cartLines.cartId, cart.id));
    const { pending, version } = await t.db.transaction(async tx => {
      const ctx = { ...shop.ctx, db: tx };
      const gid = cartGid(cart);
      const edit = await writeCart(ctx, { kind: "update", lines: [{ id: lineGid(cart.token, line.id), quantity: 1 }] }, gid);
      assert.deepEqual(edit.userErrors, []);
      const applied = await writeCart(ctx, { kind: "discount", discountCodes: ["FIVEOFF"] }, gid);
      assert.ok(applied.cart);
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const pending = post(cart, { key: cart.key, sessionId, code: "SAVE10" });
      const deadline = Date.now() + 4000;
      while (!(await t.pool.query(
        "select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))", [pid],
      )).rowCount) {
        assert.ok(Date.now() < deadline, "the checkout did not wait for the cart lock");
        await delay(10);
      }
      return { pending, version: applied.cart.cart.version };
    });
    const res = await pending;
    assert.equal(res.status, 422);
    assert.match((await res.json() as { error: string }).error, /minimum subtotal/);
    const [saved] = await t.db.select({ codes: carts.discountCodes, version: carts.version }).from(carts).where(eq(carts.id, cart.id));
    assert.deepEqual(saved, { codes: ["FIVEOFF"], version });
  });

  test("a refusal and a forged post answer from the handler, not from the router", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const { sessionId } = await open(cart);
    const unknown = await post(cart, { key: cart.key, sessionId, code: "NOPE" });
    assert.deepEqual([unknown.status, (await unknown.json() as { error: string }).error], [422, "Enter a valid discount code"]);
    const wrongKey = await post(cart, { key: "not-the-key", sessionId, code: "SAVE10" });
    assert.deepEqual([wrongKey.status, (await wrongKey.json() as { error: string }).error], [404, "Not found"], "the handler's own 404, not the router's");
  });

  test("the hashed script and stylesheet the page names are served", async () => {
    for (const file of ["checkout.js", "checkout.css"] as const) {
      const res = await app.request(assetUrl(file));
      assert.equal(res.status, 200, assetUrl(file));
      assert.equal(res.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
    }
  });
});

describe("the thank-you page keeps its own summary copy", () => {
  test("no item count, no estimate, no discount box", async () => {
    const { summaryHtml } = await import("./pages.ts");
    const html = summaryHtml({ currency: "CAD", lines: [{ title: "Tee", variantTitle: "", quantity: 2, lineMinor: 2000n }], subtotalMinor: 2000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 2000n });
    assert.match(html, /<dt>Subtotal<\/dt>/);
    assert.match(html, /<dt>Taxes<\/dt>/);
    assert.ok(!html.includes("discount-form"));
  });
});
