// Starting, repeating, failing and expiring a checkout, against a real Postgres and a fake Stripe.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { cartGid, readCart, writeCart } from "../cart/cart.ts";
import type { CartChange } from "../cart/cart.ts";
import { createCatalogPort } from "../catalog/port.ts";
import { fractionDigits } from "../format.ts";
import { createApp } from "../server.ts";
import { createHash, randomUUIDv7 } from "node:crypto";
import { carts, checkouts, discountCodes, giftCards, inventoryLevels, inventoryReservations, locations, orders, paymentTransactions, products, shopPolicies, shops, shopSettingsRows, variants } from "../db/schema.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { noneTaxProvider } from "../tax/port.ts";
import { checkoutDepsFromEnv } from "./config.ts";
import { checkInvariants } from "./invariants.ts";
import { ensureOrder, type SessionLike } from "./orders.ts";
import { notConfiguredMessage } from "./routes.ts";
import { releaseCheckout } from "./release.ts";
import { IN_FLIGHT_SECONDS, startCheckout } from "./start.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { STRIPE_CLIENT_CALL, STRIPE_MAX_NETWORK_RETRIES, STRIPE_TIMEOUT_MS, stripePort } from "./stripe.ts";
import { withOrg } from "../db/org-scope.ts";
import { createDb, withTx } from "../db/client.ts";
import { createServer } from "node:http";
import { pgError } from "./db-errors.ts";
import { reconcile } from "./reconcile.ts";
import { sweepExpiredCheckouts } from "./sweep.ts";
import { setLogSink } from "../ops/log.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, levelOf, newCart, seedShop, stripeEvent, testApp, testDatabase, usedCount, waitForBarrier } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  const get = (cart: { token: string; key: string }) => app.request(`/checkout/${cart.token}?key=${cart.key}`);
  const checkoutsOf = (cartId: string) => t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cartId)));

  before(async () => { t = await testDatabase("ckt"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  test("an empty checkout snapshot rolls back the order instead of committing it without lines", async () => {
    const { orgId } = shop;
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    await t.db.update(checkouts).set({ lines: [] }).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.id)));
    const session: SessionLike = {
      id: sessionId, client_reference_id: checkout.id, metadata: { org_id: orgId, checkout_id: checkout.id },
      payment_status: "paid", amount_total: Number(checkout.totalMinor), currency: "cad", payment_intent: "pi_empty",
      customer_email: "shopper@example.com", customer_details: null,
    };
    await assert.rejects(withTx(t.db, tx => ensureOrder(tx, { orgId, eventId: "evt_empty", now: new Date() }, session, { livemode: false }), { orgId }),
      /has no order lines/);
    const placed = await t.pool.query("select id from base.cm__orders where org_id = $1 and checkout_id = $2", [orgId, checkout.id]);
    assert.equal(placed.rowCount, 0);
  });

  test("a cart becomes a checkout row, held stock, a counted discount and an Archway checkout page", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"], "buyer@example.com");
    const res = await get(cart);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    const { id, params, key } = stripe.last();

    const [checkout] = await checkoutsOf(cart.id);
    assert.equal(checkout.status, "open");
    assert.equal(checkout.stripeSessionId, id);
    // 20.00 + 2 x 10.00 = 40.00, 10% off = 4.00, flat shipping 5.00, tax 0 recorded as 0.
    assert.deepEqual([checkout.subtotalMinor, checkout.discountMinor, checkout.shippingMinor, checkout.taxMinor, checkout.totalMinor], [4000n, 400n, 500n, 0n, 4100n]);
    assert.deepEqual(checkout.discountCodes, ["SAVE10"]);

    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 2);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);
    const [row] = await t.db.select().from(carts).where(eq(carts.id, cart.id));
    assert.equal(row.status, "checking_out");

    assert.equal(key, checkout.id, "the idempotency key is the checkout id");
    assert.equal(params.mode, "payment");
    assert.equal(params.ui_mode, "elements");
    assert.equal(params.return_url, "http://store.test/orders/thanks?session_id={CHECKOUT_SESSION_ID}");
    assert.equal(params.success_url, undefined, "elements sessions take return_url, not success_url");
    assert.equal(params.cancel_url, undefined);
    assert.equal(params.client_reference_id, checkout.id);
    assert.deepEqual(params.metadata, { org_id: shop.orgId, checkout_id: checkout.id, archway_env: "test", archway_host: "archway.test" });
    assert.deepEqual(params.payment_intent_data?.metadata, params.metadata, "the payment intent (and so the charge) carries the same tag as the session");
    assert.equal(params.customer_email, undefined, "an elements session takes the cart's email from the page (updateEmail), not customer_email");
    assert.deepEqual(params.line_items?.map((l) => [l.quantity, l.price_data?.unit_amount, l.price_data?.currency]).sort(), [[1, 2000, "cad"], [2, 1000, "cad"]]);
    assert.deepEqual(stripe.coupons, [{ id: `ck-${checkout.id}`, amount_off: 400, currency: "cad", duration: "once", max_redemptions: 1, redeem_by: params.expires_at, name: "Discount" }]);
    assert.equal(params.shipping_options?.[0].shipping_rate_data?.fixed_amount?.amount, 500);
    assert.deepEqual(params.shipping_address_collection?.allowed_countries, ["CA"]);
    assert.ok(params.expires_at! >= Date.now() / 1000 + 30 * 60, "Stripe needs at least 30 minutes");
    assert.ok(checkout.expiresAt.getTime() > params.expires_at! * 1000, "the hold outlives the session");
  });

  describe("the checkout page", () => {
    const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

    test("shows the summary from the snapshot, carries the client secret in the body only, and sets security headers", async () => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"]);
      const res = await get(cart);
      const html = await res.text();
      const secret = stripe.last().client_secret;
      assert.ok(secret);
      assert.ok(html.includes(`data-client-secret="${secret}"`), "the client secret is in the page body");
      assert.ok(html.includes('data-publishable-key="pk_test_fake_publishable_key"'));
      assert.equal(res.headers.get("location"), null);
      assert.equal(html.split(secret!).length - 1, 1, "the secret appears exactly once, in the data attribute");
      assert.ok(!/(?:href|src|action)="[^"]*_secret_/.test(html), "the secret is in no link, script source or form action");
      assert.ok(![...res.headers.values()].some((v) => v.includes(secret!)), "the secret is in no header");
      assert.equal(res.headers.get("cache-control"), "no-store");

      const plain = text(html);
      for (const expected of ["Test shop", "Tee", "Small", "Large", "Subtotal", "CA$40.00", "Discount", "SAVE10", "CA$4.00", "Shipping", "CA$5.00", "Estimated taxes", "CA$0.00", "Total", "CA$41.00", "Pay now"]) {
        assert.ok(plain.includes(expected), `the page shows ${expected}`);
      }
      assert.match(html, /<span class="qty"><span class="sr-only">Quantity <\/span>2<\/span>/, "a quantity badge on the 2-unit line");
      assert.match(html, /\/checkout-assets\/checkout\.[0-9a-f]{12}\.js"/, "the page loads checkout.js, which inserts Stripe.js itself (page-assets.test.ts)");
      assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), "no inline script");
      assert.ok(!/\sstyle=/.test(html) && !/<style/.test(html), "no inline style");

      const csp = res.headers.get("content-security-policy")!;
      assert.match(csp, /script-src 'self' https:\/\/js\.stripe\.com https:\/\/\*\.js\.stripe\.com/);
      assert.match(csp, /frame-src [^;]*https:\/\/js\.stripe\.com/);
      assert.match(csp, /connect-src 'self' https:\/\/api\.stripe\.com/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.ok(!csp.includes("unsafe-inline") && !csp.includes("unsafe-eval"));
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    });

    test("names its sections and describes the checkout to analytics without the secret or the cart key", async () => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"]);
      const html = await (await get(cart)).text();
      for (const slot of ["express-pay", "contact", "delivery", "shipping-method", "payment", "order-summary"]) {
        assert.ok(html.includes(`data-archway-slot="${slot}"`), `slot ${slot}`);
      }
      const json = /data-analytics="([^"]*)"/.exec(html)![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      const data = JSON.parse(json);
      const [checkout] = await checkoutsOf(cart.id);
      assert.equal(data.token, checkout.id);
      assert.equal(data.currencyCode, "CAD");
      assert.deepEqual([data.subtotalPrice.amount, data.shippingLine.price.amount, data.totalTax.amount, data.totalPrice.amount], [40, 5, 0, 41]);
      assert.deepEqual(data.discountApplications.map((d: { title: string; value: unknown }) => [d.title, d.value]), [["SAVE10", { percentage: 10 }]]);
      assert.deepEqual(data.lineItems.map((l: { quantity: number; title: string }) => [l.quantity, l.title]).sort(), [[1, "Tee"], [2, "Tee"]]);
      assert.match(data.lineItems[0].variant.id, /^\d+$/, "Shopify-style numeric variant id");
      assert.ok(!json.includes(stripe.last().client_secret!) && !json.includes(cart.key) && !json.includes(cart.token));
    });

    test("escapes product text and links shop policies", async () => {
      await t.db.update(products).set({ title: `<img src=x onerror=alert(1)> & "Co"` }).where(eq(products.orgId, shop.orgId));
      await t.db.insert(shopPolicies).values({ orgId: shop.orgId, kind: "refund", legacyId: 1n, title: "Refund <policy>", handle: "refund-policy", bodyHtml: "<p>x</p>" });
      const html = await (await get(await newCart(shop, [{ variant: shop.B, quantity: 1 }]))).text();
      assert.ok(!html.includes("<img src=x"), "the product title is not markup");
      assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot;"));
      assert.ok(html.includes('href="http://store.test/policies/refund-policy"') && html.includes("Refund &lt;policy&gt;"));
    });

    test("a cart with nothing to ship has no delivery or shipping method step", async () => {
      await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.orgId, shop.orgId));
      const res = await get(await newCart(shop, [{ variant: shop.B, quantity: 1 }]));
      const html = await res.text();
      assert.ok(html.includes('data-shipping="0"') && !html.includes("address-element") && !html.includes("Shipping method"));
      assert.equal(stripe.last().params.shipping_address_collection, undefined);
    });

    test("the Checkout Session turns adaptive pricing off, so the charge is in the cart's currency", async () => {
      await get(await newCart(shop, [{ variant: shop.B, quantity: 1 }]));
      assert.deepEqual(stripe.last().params.adaptive_pricing, { enabled: false });
    });

    test("serves its script and stylesheet", async () => {
      const js = await app.request("/checkout-assets/checkout.js");
      assert.equal(js.status, 200);
      assert.match(js.headers.get("content-type") ?? "", /javascript/);
      assert.match(await js.text(), /const ADAPTERS/);
      const adapter = await app.request("/checkout-assets/providers/stripe.js");
      assert.equal(adapter.status, 200);
      assert.match(await adapter.text(), /initCheckoutElementsSdk/);
      const css = await app.request("/checkout-assets/checkout.css");
      assert.match(css.headers.get("content-type") ?? "", /text\/css/);
      for (const name of ["other.js", "analytics.css", "thanks.css"]) assert.equal((await app.request(`/checkout-assets/${name}`)).status, 404, name);
      assert.equal((await app.request("/checkout-assets/analytics.js")).status, 200);
      assert.equal((await app.request("/checkout-assets/thanks.js")).status, 200);
    });

    test("is not served without a publishable key", async () => {
      const bare = testApp(t.db, fakeDeps(stripe, { stripePublishableKey: undefined }));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      assert.equal((await bare.request(`/checkout/${cart.token}?key=${cart.key}`)).status, 503);
      assert.equal(stripe.sessions.size, 0);
    });

    test("not_configured shows local setup hint only when ARCHWAY_ENV=local and NODE_ENV!==production", async () => {
      assert.equal(
        notConfiguredMessage({ NODE_ENV: "production", ARCHWAY_ENV: "local" }),
        "Checkout is not configured on this server.",
      );
      assert.equal(
        notConfiguredMessage({ NODE_ENV: "production" }),
        "Checkout is not configured on this server.",
      );
      assert.equal(
        notConfiguredMessage({}),
        "Checkout is not configured on this server.",
      );
      const localHint = notConfiguredMessage({ ARCHWAY_ENV: "local" });
      assert.match(localHint, /Settings -> Payments/);
      assert.match(localHint, /DEMO-GIFT-CARD-2026/);
      assert.doesNotMatch(localHint, /&(?:amp|lt|gt|quot|#)/);

      const bare = testApp(t.db, fakeDeps(stripe, { stripe: undefined, stripePublishableKey: undefined }));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const prevEnv = process.env.ARCHWAY_ENV;
      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.ARCHWAY_ENV = "local";
        delete process.env.NODE_ENV;
        const localRes = await bare.request(`/checkout/${cart.token}?key=${cart.key}`);
        assert.equal(localRes.status, 503);
        const localHtml = await localRes.text();
        assert.match(localHtml, /Settings -&gt; Payments/);
        assert.match(localHtml, /DEMO-GIFT-CARD-2026/);

        process.env.NODE_ENV = "production";
        const prodRes = await bare.request(`/checkout/${cart.token}?key=${cart.key}`);
        assert.equal(prodRes.status, 503);
        const prodHtml = await prodRes.text();
        assert.match(prodHtml, /Checkout is not configured on this server\./);
        assert.doesNotMatch(prodHtml, /DEMO-GIFT-CARD-2026/);
        assert.doesNotMatch(prodHtml, /Merchant Admin/);
      } finally {
        if (prevEnv === undefined) delete process.env.ARCHWAY_ENV;
        else process.env.ARCHWAY_ENV = prevEnv;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }
    });

    test("without a payment provider, GET renders a zero-side-effect review screen, POST confirms idempotently, and tampering/drift are rejected with zero debit", async () => {
      const secret = "zero-due-checkout-test-secret-0123456789abcdef";
      const bare = testApp(t.db, fakeDeps(stripe, { stripe: undefined, stripePublishableKey: undefined, statusLinkSecret: secret }));
      const cardCode = "DEMO-GIFT-CARD-2026";
      const issued = await withTx(t.db, async (tx) => issueGiftCard(tx, shop.orgId, {
        initialMinor: 10000, currency: "CAD",
        codeSha256: createHash("sha256").update("DEMOGIFTCARD2026", "utf8").digest("hex"),
        lastCharacters: "2026", expiresAt: null, note: "demo",
      }, "seed", randomUUIDv7()), { orgId: shop.orgId });

      const unpaid = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
      assert.equal((await bare.request(`/checkouts/cn/${unpaid.token}?key=${unpaid.key}`)).status, 503);
      assert.deepEqual(await checkoutsOf(unpaid.id), []);
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);

      const missingEmail = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], discountCodes: ["SAVE10"], giftCardCodes: [cardCode] },
      });
      assert.ok(missingEmail.cart);
      const refusedRes = await bare.request(`/checkouts/cn/${missingEmail.cart.credentials.token}?key=${missingEmail.cart.credentials.key}`);
      assert.equal(refusedRes.status, 409);
      assert.match(await refusedRes.text(), /Add your email to the cart/i);
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);

      const zeroDue = await writeCart(shop.ctx, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: shop.A.gid, quantity: 1 }],
          discountCodes: ["SAVE10"],
          giftCardCodes: [cardCode],
          buyerIdentity: {
            email: "demo@example.com",
            countryCode: "CA",
            deliveryAddressPreferences: [{
              deliveryAddress: { firstName: "Demo", lastName: "Shopper", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" },
            }],
          },
        },
      });
      assert.ok(zeroDue.cart, JSON.stringify(zeroDue.userErrors));
      const reviewPath = `/checkouts/cn/${zeroDue.cart.credentials.token}?key=${zeroDue.cart.credentials.key}`;

      let actionPath = "";
      let confirmToken = "";
      for (let visit = 1; visit <= 3; visit++) {
        const res = await bare.request(reviewPath);
        assert.equal(res.status, 200, `GET #${visit} must render review screen`);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("referrer-policy"), "no-referrer");
        assert.match(res.headers.get("content-security-policy") ?? "", /form-action 'self'/);
        assert.deepEqual(res.headers.getSetCookie(), [], "GET review must never set checkout-done cookie");
        const html = await res.text();
        assert.match(html, /Review and place your order/);
        assert.match(html, /Place order/);
        assert.match(html, /demo@example\.com/);
        assert.match(html, /150 Elgin St/);
        assert.match(html, /SAVE10/);
        assert.match(html, /Gift card ending in 2026/);
        assert.match(html, /Due today/);
        assert.match(html, /\$0\.00/);
        actionPath = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
        confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
        assert.ok(actionPath.startsWith(`/checkouts/cn/${zeroDue.cart.credentials.token}/complete?key=`), actionPath);
        assert.ok(confirmToken.length > 20);

        const [cardRow] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
        assert.equal(cardRow.balanceMinor, 10000n, `gift card untouched after GET #${visit}`);
        const lvl = await levelOf(t.db, shop.orgId, shop.A.id);
        assert.deepEqual([lvl.reserved, lvl.committed], [0, 0], `inventory untouched after GET #${visit}`);
        assert.deepEqual(await checkoutsOf(zeroDue.cart.cart.id), [], `no checkout created on GET #${visit}`);
        assert.equal((await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId))).length, 0, `no order on GET #${visit}`);
      }

      const crossOrigin = await bare.request(actionPath, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      assert.equal(crossOrigin.status, 403);
      const noOrigin = await bare.request(actionPath, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      assert.equal(noOrigin.status, 403);

      const tampered = await bare.request(actionPath, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: `${confirmToken.slice(0, -2)}xx`, shipping_rate: "standard", shipping_rates: "g1:r1" }).toString(),
      });
      assert.equal(tampered.status, 403);
      const tamperedHtml = await tampered.text();
      assert.match(tamperedHtml, /shipping_rate=standard&amp;shipping_rates=g1%3Ar1/);
      assert.equal((await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId))).length, 0);

      const submit = () => bare.request(actionPath, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      const res = await submit();
      assert.equal(res.status, 303);
      const location = res.headers.get("location")!;
      assert.match(location, /\/orders\/thanks\?session_id=free_/);
      assert.ok(res.headers.getSetCookie().some((cookie) => cookie.startsWith(`cm_checkout_done_${zeroDue.cart!.cart.id}=`)));

      const repeat = await submit();
      assert.equal(repeat.status, 303);
      assert.equal(repeat.headers.get("location"), location);

      const thanksUrl = new URL(location);
      const thanksRes = await bare.request(thanksUrl.pathname + thanksUrl.search);
      assert.equal(thanksRes.status, 200);
      const thanksHtml = await thanksRes.text();
      assert.match(thanksHtml, /<strong id="order-number">#\d+<\/strong>/);
      assert.match(thanksHtml, /Gift card ending in 2026/);

      const statusRes = await bare.request(`/orders/status${thanksUrl.search}`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as { state: string; orderNumber: number };
      assert.equal(statusBody.state, "ready");
      assert.equal(typeof statusBody.orderNumber, "number");

      const allOrders = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      assert.equal(allOrders.length, 1);
      const [order] = allOrders;
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.totalMinor, 2300n);
      assert.equal(order.capturedMinor, 2300n);
      assert.equal(order.holdReason, null);
      const [cardRow] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
      assert.equal(cardRow.balanceMinor, 7700n);
      const lvlAfter = await levelOf(t.db, shop.orgId, shop.A.id);
      assert.deepEqual([lvlAfter.reserved, lvlAfter.committed], [0, 1]);
      const txns = await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.orderId, order.id)));
      assert.deepEqual(txns.map((row) => [row.provider, row.kind, row.amountMinor]), [["gift_card", "sale", 2300n]]);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("with Stripe configured, $0 and 100%-gift-card checkouts also review on GET without side effects, reject drift, and confirm via POST without Stripe", async () => {
      const secret = "stripe-zero-due-test-secret-0123456789abcdef";
      const withStripe = testApp(t.db, fakeDeps(stripe, { statusLinkSecret: secret }));
      const cardCode = "STRIPE-GIFT-CARD-2026";
      const issued = await withTx(t.db, async (tx) => issueGiftCard(tx, shop.orgId, {
        initialMinor: 10000, currency: "CAD",
        codeSha256: createHash("sha256").update("STRIPEGIFTCARD2026", "utf8").digest("hex"),
        lastCharacters: "2026", expiresAt: null, note: "stripe mode gift test",
      }, "seed", randomUUIDv7()), { orgId: shop.orgId });

      const buyer = {
        email: "stripe-zero@example.com",
        countryCode: "CA",
        deliveryAddressPreferences: [{
          deliveryAddress: { firstName: "Ada", lastName: "Lovelace", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" },
        }],
      };
      const made = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [cardCode], buyerIdentity: buyer },
      });
      assert.ok(made.cart);
      const { token, key } = made.cart.credentials;
      const review1 = await withStripe.request(`/checkouts/cn/${token}?key=${key}`);
      assert.equal(review1.status, 200);
      assert.equal(stripe.sessions.size, 0, "GET review must never create a Stripe session");
      const html1 = await review1.text();
      const action1 = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html1)?.[1]!;
      const token1 = /name="confirm_token" value="([^"]+)"/.exec(html1)?.[1]!;
      assert.ok(action1 && token1);

      const gid = `gid://shopify/Cart/${token}?key=${key}`;
      await writeCart(shop.ctx, { kind: "add", lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] }, gid);
      const stalePost = await withStripe.request(action1, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: token1, shipping_rate: "standard", shipping_rates: "g1:r1" }).toString(),
      });
      assert.equal(stalePost.status, 409);
      const staleHtml = await stalePost.text();
      assert.match(staleHtml, /details changed/i);
      assert.match(staleHtml, /shipping_rate=standard&amp;shipping_rates=g1%3Ar1/);
      const [cardStillFull] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
      assert.equal(cardStillFull.balanceMinor, 10000n, "drift refusal must not debit gift card");
      assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 0);

      const review2 = await withStripe.request(`/checkouts/cn/${token}?key=${key}`);
      assert.equal(review2.status, 200);
      const token2 = /name="confirm_token" value="([^"]+)"/.exec(await review2.text())?.[1]!;
      await t.pool.query("update base.cm__variants set price_minor = 1200 where org_id = $1 and id = $2", [shop.orgId, shop.B.id]);
      const priceDriftPost = await withStripe.request(action1, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: token2 }).toString(),
      });
      assert.equal(priceDriftPost.status, 409);
      const [cardStillFull2] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
      assert.equal(cardStillFull2.balanceMinor, 10000n);

      const review3 = await withStripe.request(`/checkouts/cn/${token}?key=${key}`);
      assert.equal(review3.status, 200);
      const token3 = /name="confirm_token" value="([^"]+)"/.exec(await review3.text())?.[1]!;
      const [p1, p2] = await Promise.all([
        withStripe.request(action1, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
          body: new URLSearchParams({ confirm_token: token3 }).toString(),
        }),
        withStripe.request(action1, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
          body: new URLSearchParams({ confirm_token: token3 }).toString(),
        }),
      ]);
      assert.equal(p1.status, 303);
      assert.equal(p2.status, 303);
      assert.equal(p1.headers.get("location"), p2.headers.get("location"));
      assert.equal(stripe.sessions.size, 0, "zero Stripe sessions created for 100% gift card order");
      const allOrders = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      assert.equal(allOrders.length, 1);
      assert.equal(allOrders[0].totalMinor, 2900n);
      const [cardAfter] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
      assert.equal(cardAfter.balanceMinor, 7100n);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("100% gift card checkout with nonzero preset and custom tips reviews cleanly, confirms exact tip, and rejects tampered tip or token", async () => {
      const secret = "gift-tip-zero-due-secret-0123456789abcdef";
      const withStripe = testApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId, statusLinkSecret: secret }));
      const bare = testApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId, stripe: undefined, stripePublishableKey: undefined, statusLinkSecret: secret }));
      await t.db.insert(shopSettingsRows).values({
        orgId: shop.orgId,
        settings: {
          "checkout.tippingEnabled": "true",
          "checkout.tippingPresets": "500,1000,1500",
          "checkout.tippingCustomEnabled": "false",
          "checkout.tippingMaxBps": "5000",
        },
      });
      const cardCode = "GIFT-TIP0-CARD-2026";
      const issued = await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
        initialMinor: 10000, currency: "CAD",
        codeSha256: createHash("sha256").update("GIFTTIP0CARD2026", "utf8").digest("hex"),
        lastCharacters: "2026", expiresAt: null, note: "tip gift test",
      }, "seed", randomUUIDv7()), { orgId: shop.orgId });

      const buyer = {
        email: "gift-tip@example.com",
        countryCode: "CA",
        deliveryAddressPreferences: [{
          deliveryAddress: { firstName: "Ada", lastName: "Lovelace", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" },
        }],
      };

      const presetCart = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], giftCardCodes: [cardCode], buyerIdentity: buyer },
      });
      assert.ok(presetCart.cart);
      const { token: pToken, key: pKey } = presetCart.cart.credentials;
      const presetReview = await withStripe.request(`/checkouts/cn/${pToken}/tip?key=${pKey}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ bps: "1000" }).toString(),
      });
      assert.equal(presetReview.status, 200);
      const presetHtml = await presetReview.text();
      assert.match(presetHtml, /Review and place your order/);
      assert.match(presetHtml, /<dt>Tip<\/dt>/);
      assert.equal(stripe.sessions.size, 0);
      assert.equal((await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 10000n);
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
      assert.deepEqual(await checkoutsOf(presetCart.cart.cart.id), []);

      const presetAction = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(presetHtml)?.[1]!;
      const presetConfirmToken = /name="confirm_token" value="([^"]+)"/.exec(presetHtml)?.[1]!;
      assert.ok(presetAction && presetConfirmToken);

      const badBodies: Record<string, string>[] = [
        { confirm_token: presetConfirmToken, bps: "500" },
        { confirm_token: presetConfirmToken, bps: "0" },
        { confirm_token: presetConfirmToken, minor: "300" },
        { confirm_token: `${presetConfirmToken.slice(0, -2)}xx` },
      ];
      for (const badBody of badBodies) {
        const res = await withStripe.request(presetAction, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
          body: new URLSearchParams(badBody).toString(),
        });
        assert.ok([400, 403, 409].includes(res.status), `expected rejection, got ${res.status}`);
        assert.equal((await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 10000n);
      }

      const confirmPreset = () => withStripe.request(presetAction, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: presetConfirmToken }).toString(),
      });
      const donePreset = await confirmPreset();
      assert.equal(donePreset.status, 303);
      const replayPreset = await confirmPreset();
      assert.equal(replayPreset.status, 303);
      assert.equal(replayPreset.headers.get("location"), donePreset.headers.get("location"));
      assert.equal(stripe.sessions.size, 0);

      const presetSessionId = new URL(donePreset.headers.get("location")!).searchParams.get("session_id")!;
      const [presetOrder] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, presetSessionId)));
      assert.equal(presetOrder.tipMinor, 200n);
      assert.equal(presetOrder.totalMinor, 2700n);
      assert.equal(presetOrder.capturedMinor, 2700n);
      assert.equal((await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 7300n);

      await t.db.update(shopSettingsRows).set({
        settings: {
          "checkout.tippingEnabled": "true",
          "checkout.tippingPresets": "500,1000,1500",
          "checkout.tippingCustomEnabled": "true",
          "checkout.tippingMaxBps": "5000",
        },
      }).where(eq(shopSettingsRows.orgId, shop.orgId));
      const customCart = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [cardCode], buyerIdentity: buyer },
      });
      assert.ok(customCart.cart);
      const customReview = await bare.request(`/checkouts/cn/${customCart.cart.credentials.token}/tip?key=${customCart.cart.credentials.key}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ bps: "custom", minor: "350" }).toString(),
      });
      assert.equal(customReview.status, 200);
      const customHtml = await customReview.text();
      assert.equal((await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 7300n);
      const customAction = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(customHtml)?.[1]!;
      const customConfirmToken = /name="confirm_token" value="([^"]+)"/.exec(customHtml)?.[1]!;
      const doneCustom = await bare.request(customAction, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: customConfirmToken }).toString(),
      });
      assert.equal(doneCustom.status, 303);
      const customSessionId = new URL(doneCustom.headers.get("location")!).searchParams.get("session_id")!;
      const [customOrder] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, customSessionId)));
      assert.equal(customOrder.tipMinor, 350n);
      assert.equal(customOrder.totalMinor, 1850n);
      assert.equal(customOrder.capturedMinor, 1850n);
      assert.equal((await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id))))[0].balanceMinor, 5450n);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });

    test("without a payment provider, a shop with external tax_provider=avalara and tax_mode=none returns 503 on both unpaid and gift-card carts", async () => {
      const taxAccount = await withOrg(shop.orgId, () => registerTaxAccount(t.db, shop.orgId, { taxProvider: "avalara", accountRef: "avatax_test" }));
      await t.db.update(shops)
        .set({ taxProvider: "avalara", taxAccountId: taxAccount.id, taxMode: "none" })
        .where(eq(shops.orgId, shop.orgId));

      const cardCode = "DEMO-GIFT-CARD-2026";
      const issued = await withTx(t.db, async (tx) => issueGiftCard(tx, shop.orgId, {
        initialMinor: 10000, currency: "CAD",
        codeSha256: createHash("sha256").update("DEMOGIFTCARD2026", "utf8").digest("hex"),
        lastCharacters: "2026", expiresAt: null, note: "demo",
      }, "seed", randomUUIDv7()), { orgId: shop.orgId });

      let externalTaxCalls = 0;
      const avalaraTax = {
        ...noneTaxProvider,
        id: "avalara" as const,
        accountRef: "avatax_test",
        calculateTax: async () => {
          externalTaxCalls++;
          throw new Error("external tax provider must not be called when payment provider is unconfigured");
        },
      };
      const bare = testApp(t.db, fakeDeps(stripe, { stripe: undefined, stripePublishableKey: undefined }));
      const bareWithTax = testApp(t.db, fakeDeps(stripe, { stripe: undefined, stripePublishableKey: undefined, tax: avalaraTax }));

      const unpaid = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
      assert.equal((await bare.request(`/checkouts/cn/${unpaid.token}?key=${unpaid.key}`)).status, 503);
      assert.equal((await bareWithTax.request(`/checkouts/cn/${unpaid.token}?key=${unpaid.key}`)).status, 503);
      assert.deepEqual(await checkoutsOf(unpaid.id), []);

      const giftCart = await writeCart(shop.ctx, {
        kind: "create",
        input: {
          lines: [{ merchandiseId: shop.A.gid, quantity: 1 }],
          discountCodes: ["SAVE10"],
          giftCardCodes: [cardCode],
          buyerIdentity: {
            email: "demo@example.com",
            countryCode: "CA",
            deliveryAddressPreferences: [{
              deliveryAddress: { firstName: "Demo", lastName: "Shopper", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" },
            }],
          },
        },
      });
      assert.ok(giftCart.cart, JSON.stringify(giftCart.userErrors));
      assert.equal((await bare.request(`/checkouts/cn/${giftCart.cart.credentials.token}?key=${giftCart.cart.credentials.key}`)).status, 503);
      assert.equal((await bareWithTax.request(`/checkouts/cn/${giftCart.cart.credentials.token}?key=${giftCart.cart.credentials.key}`)).status, 503);

      assert.equal(externalTaxCalls, 0);
      assert.deepEqual(await checkoutsOf(giftCart.cart.cart.id), []);
      assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
      const [cardRow] = await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, shop.orgId), eq(giftCards.id, issued.card.id)));
      assert.equal(cardRow.balanceMinor, 10000n);
    });
  });

  test("CHECKOUT_UI=hosted still creates a hosted session and redirects to Stripe", async () => {
    const hosted = testApp(t.db, fakeDeps(stripe, { checkoutUi: "hosted" }));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const res = await hosted.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 303);
    const { id, params } = stripe.last();
    assert.equal(res.headers.get("location"), `https://checkout.stripe.test/c/pay/${id}`);
    assert.equal(params.ui_mode, undefined);
    assert.equal(params.success_url, "http://store.test/orders/thanks?session_id={CHECKOUT_SESSION_ID}");
    assert.equal(params.cancel_url, "http://store.test/cart");
  });

  test("a signed-in buyer's email reaches an elements session through updateEmail, and a hosted session as customer_email", async () => {
    const signedIn = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.com");
    assert.equal((await get(signedIn)).status, 200);
    const elements = stripe.last();
    assert.equal(elements.params.ui_mode, "elements");
    assert.ok(!("customer_email" in elements.params), "an elements session is made without customer_email");
    stripe.updateEmail(elements.id, "buyer@example.com");
    stripe.updateEmail(elements.id, "edited@example.com");
    assert.equal(stripe.sessionEmails.get(elements.id), "edited@example.com");

    const hosted = testApp(t.db, fakeDeps(stripe, { checkoutUi: "hosted" }));
    const other = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.com");
    assert.equal((await hosted.request(`/checkout/${other.token}?key=${other.key}`)).status, 303);
    assert.equal(stripe.last().params.customer_email, "buyer@example.com", "a hosted session has no page script, so it takes the email up front");
  });

  test("CHECKOUT_UI selects the mode from the environment", () => {
    assert.equal(checkoutDepsFromEnv({}).checkoutUi, "elements");
    assert.equal(checkoutDepsFromEnv({ CHECKOUT_UI: "hosted" }).checkoutUi, "hosted");
    assert.equal(checkoutDepsFromEnv({ CHECKOUT_UI: "nonsense" }).checkoutUi, "elements");
  });

  test("two carts racing for the last unit: one checkout is refused and the stock is held once", async () => {
    const first = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const second = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const responses = await Promise.all([get(first), get(second)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const refused = responses.find((r) => r.status === 409)!;
    assert.match(await refused.text(), /out of stock/i);
    const level = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.equal(level.reserved, 1);
    const open = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.status, "open")));
    assert.equal(open.length, 1);
    const refusedCart = responses[0].status === 409 ? first : second;
    assert.deepEqual(await checkoutsOf(refusedCart.id), [], "the refused attempt left no checkout behind");
  });

  test("the database itself refuses to oversell, and to pass a discount limit", async () => {
    await assert.rejects(
      t.db.update(inventoryLevels).set({ reserved: 5 }).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, shop.A.id))),
      (error) => pgError(error)?.code === "23514",
    );
    await assert.rejects(
      t.db.update(discountCodes).set({ usedCount: 2 }).where(and(eq(discountCodes.orgId, shop.orgId), eq(discountCodes.code, "FIVEOFF"))),
      (error) => pgError(error)?.code === "23514",
    );
  });

  test("a discount at its usage limit stops applying at the next checkout", async () => {
    const first = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FIVEOFF"]);
    const second = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FIVEOFF"]);
    assert.equal((await get(first)).status, 200);
    assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1);
    assert.equal((await get(second)).status, 200);
    const [checkout] = await checkoutsOf(second.id);
    assert.equal(checkout.discountMinor, 0n);
    assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1);
  });

  test("the same variant on two cart lines is held once, as one reservation", async () => {
    const cart = await newCart(shop, [
      { variant: shop.B, quantity: 2, attributes: [{ key: "engraving", value: "A" }] },
      { variant: shop.B, quantity: 3, attributes: [{ key: "engraving", value: "B" }] },
    ]);
    assert.equal((await get(cart)).status, 200);
    const reservations = await t.db.select().from(inventoryReservations).where(eq(inventoryReservations.orgId, shop.orgId));
    assert.deepEqual(reservations.map((r) => r.quantity), [5]);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 5);
  });

  test("visiting the checkout URL again expires the first session and holds the stock once", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    assert.equal((await get(cart)).status, 200);
    const firstSession = stripe.last().id;
    assert.equal((await get(cart)).status, 200);
    assert.notEqual(stripe.last().id, firstSession);
    assert.equal(stripe.sessions.get(firstSession)!.status, "expired");

    const rows = await checkoutsOf(cart.id);
    assert.deepEqual(rows.map((r) => r.status).sort(), ["expired", "open"]);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 1);
  });

  test("a session that is already paid is never released by a new visit", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    assert.equal((await get(cart)).status, 200);
    const { id } = stripe.last();
    stripe.sessions.get(id)!.status = "complete";
    // A visit without the cookie of the browser that paid gets the paid card (receipt-cookie.test.ts has the one with it, which goes to the receipt).
    const res = await get(cart);
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.ok(!(await res.text()).includes(id), "no session id");
    const [checkout] = await checkoutsOf(cart.id);
    assert.equal(checkout.status, "open");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1);
  });

  test("a Stripe failure gives back the stock and the discount use", async () => {
    stripe.failCreate = true;
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    const res = await get(cart);
    assert.equal(res.status, 502);
    const [checkout] = await checkoutsOf(cart.id);
    assert.equal(checkout.status, "expired");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);
    const [row] = await t.db.select().from(carts).where(eq(carts.id, cart.id));
    assert.equal(row.status, "open");
    // And the shopper can try again.
    stripe.failCreate = false;
    assert.equal((await get(cart)).status, 200);
  });

  test("a wrong key, an empty cart and a missing key are refused", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    assert.equal((await app.request(`/checkout/${cart.token}?key=wrong`)).status, 404);
    assert.equal((await app.request(`/checkout/${cart.token}`)).status, 404);
    const empty = await newCart(shop, []);
    assert.equal((await get(empty)).status, 400);
    assert.equal(stripe.sessions.size, 0);
  });

  test("a cart in checkout can still be edited", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    assert.equal((await get(cart)).status, 200);
    const gid = `gid://shopify/Cart/${cart.token}?key=${cart.key}`;
    const { cart: edited, userErrors } = await writeCart(shop.ctx, { kind: "note", note: "gift" }, gid);
    assert.deepEqual(userErrors, []);
    assert.equal(edited?.cart.note, "gift");
  });

  test("the expired webhook releases stock and discount use and reopens the cart", async () => {
    const { cart, checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    const expired = stripeEvent("checkout.session.expired", { id: sessionId, client_reference_id: checkout.id, metadata: { org_id: shop.orgId, checkout_id: checkout.id } });
    assert.equal((await deliver(app, shop.orgId, expired)).status, 200);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);
    const [row] = await checkoutsOf(cart.id);
    assert.equal(row.status, "expired");
    const [cartRow] = await t.db.select().from(carts).where(eq(carts.id, cart.id));
    assert.equal(cartRow.status, "open");
    // A second, different event for the same checkout changes nothing more.
    await deliver(app, shop.orgId, stripeEvent("checkout.session.expired", { id: sessionId, client_reference_id: checkout.id, metadata: { org_id: shop.orgId, checkout_id: checkout.id } }));
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);
  });

  test("the sweeper releases holds past their expiry, and leaves a paid session for its webhook", async () => {
    const stale = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
    const paid = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const fresh = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
    stripe.sessions.get(paid.sessionId)!.status = "complete";
    await t.db.update(checkouts).set({ expiresAt: new Date(Date.now() - 60_000) }).where(sql`${checkouts.id} in (${stale.checkout.id}, ${paid.checkout.id})`);

    const result = await sweepExpiredCheckouts(t.db, { stripe });
    assert.deepEqual(result, { released: 1, paid: [paid.sessionId], unresolved: [], closed: 0 });
    assert.equal(stripe.sessions.get(stale.sessionId)!.status, "expired");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 3, "the paid and the fresh checkout keep their holds");
    assert.deepEqual(await sweepExpiredCheckouts(t.db, { stripe }), { released: 0, paid: [], unresolved: [], closed: 0 }, "a second run releases nothing more, and does not read the paid session again before its backoff ends (N6)");
    assert.deepEqual(await sweepExpiredCheckouts(t.db, { stripe, now: new Date(Date.now() + 10 * 60_000) }), { released: 0, paid: [paid.sessionId], unresolved: [], closed: 0 }, "it reports the paid session again once the backoff has ended");
    void fresh;
  });
});

describe("reconcile", () => {
  const order = { number: 1001, stripeSessionId: "cs_1", paymentIntent: "pi_1", currency: "CAD", totalMinor: 4100n, stripeAmountTotalMinor: 4100n, capturedMinor: 4100n, refundedMinor: 0n, attentionReason: null };
  const session = { id: "cs_1", status: "complete", paymentStatus: "paid", amountTotal: 4100, currency: "cad", paymentIntent: "pi_1" };
  const charge = { id: "ch_1", paymentIntent: "pi_1", amount: 4100, amountCaptured: 4100, amountRefunded: 0, currency: "cad" };

  test("matching records have no differences", () => {
    assert.deepEqual(reconcile({ sessions: [session, { ...session, id: "cs_open", status: "open" }], charges: [charge], orders: [order] }), []);
  });

  test("it reports a paid session without an order, a charge without an order, wrong amounts and refund drift", () => {
    const kinds = (input: Parameters<typeof reconcile>[0]) => reconcile(input).map((d) => d.kind);
    assert.deepEqual(kinds({ sessions: [session], charges: [], orders: [] }), ["missing_order"]);
    assert.deepEqual(kinds({ sessions: [], charges: [charge], orders: [] }), ["missing_order"]);
    assert.deepEqual(kinds({ sessions: [{ ...session, amountTotal: 4000 }], charges: [], orders: [order] }), ["amount", "amount", "captured"]);
    assert.deepEqual(kinds({ sessions: [session], charges: [{ ...charge, amountRefunded: 500 }], orders: [order] }), ["refunded"]);
    assert.deepEqual(kinds({ sessions: [], charges: [], orders: [order] }), ["missing_stripe_session"]);
    assert.deepEqual(kinds({ sessions: [session], charges: [], orders: [{ ...order, capturedMinor: 0n }] }), ["captured"]);
    assert.deepEqual(kinds({ sessions: [session], charges: [], orders: [{ ...order, attentionReason: "check me" }] }), ["attention"]);
  });

  describe("refunds: pending and failed ones are told apart from succeeded ones", () => {
    const row = (id: string, amount: bigint, status: "pending" | "succeeded" | "failed") => ({ stripeRefundId: id, amountMinor: amount, status });
    const diffs = (o: Partial<typeof order> & { refunds?: ReturnType<typeof row>[] }, c: Partial<typeof charge> & { refunds?: { id: string; amount: number; status: string | null }[] }) =>
      reconcile({ sessions: [session], charges: [{ ...charge, ...c }], orders: [{ ...order, ...o }] }).map((d) => d.detail);

    test("a pending refund the order has not counted is consistent with Stripe's total whether or not Stripe counts it", () => {
      const o = { refundedMinor: 0n, refunds: [row("re_p", 500n, "pending")] };
      assert.deepEqual(diffs(o, { amountRefunded: 500 }), [], "Stripe counts the pending refund");
      assert.deepEqual(diffs(o, { amountRefunded: 0 }), [], "Stripe does not");
      assert.match(diffs(o, { amountRefunded: 300 })[0], /Stripe refunded 300, order records 0 succeeded and 500 pending/);
    });

    test("a failed refund is not held against the total: Stripe's total leaves it out", () => {
      assert.deepEqual(diffs({ refundedMinor: 200n, refunds: [row("re_ok", 200n, "succeeded"), row("re_bad", 300n, "failed")] }, { amountRefunded: 200 }), []);
      assert.equal(diffs({ refundedMinor: 500n, refunds: [row("re_ok", 200n, "succeeded"), row("re_bad", 300n, "succeeded")] }, { amountRefunded: 200 }).length, 1, "but a refund recorded as succeeded that is not in Stripe's total is a difference");
    });

    test("with the refund list each refund is compared by id and status", () => {
      const o = { refundedMinor: 200n, refunds: [row("re_a", 200n, "succeeded"), row("re_b", 300n, "pending")] };
      assert.deepEqual(diffs(o, { amountRefunded: 500, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }, { id: "re_b", amount: 300, status: "pending" }] }), []);
      assert.match(diffs(o, { amountRefunded: 500, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }, { id: "re_b", amount: 300, status: "succeeded" }] })[0], /re_b of 300 is succeeded, the order has it as pending/);
      assert.match(diffs(o, { amountRefunded: 200, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }, { id: "re_b", amount: 300, status: "failed" }] })[0], /re_b .* is failed, the order has it as pending/);
      assert.match(diffs(o, { amountRefunded: 700, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }, { id: "re_b", amount: 300, status: "pending" }, { id: "re_c", amount: 200, status: "succeeded" }] })[0], /re_c of 200 is succeeded but the order has no row/);
      assert.match(diffs(o, { amountRefunded: 200, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }] })[0], /re_b of 300 as pending, and Stripe does not list it/);
      assert.deepEqual(diffs({ refundedMinor: 0n, refunds: [] }, { amountRefunded: 0, refunds: [{ id: "re_f", amount: 100, status: "canceled" }] }), [], "a refund Stripe canceled and the order never recorded is nothing");
      assert.deepEqual(diffs({ refundedMinor: 0n, refunds: [row("re_p", 500n, "pending")] }, { amountRefunded: 0, refunds: [{ id: "re_p", amount: 500, status: "pending" }] }), [], "a charge with a pending refund only, whose total does not count it");
      assert.match(diffs({ refundedMinor: 300n, refunds: [row("re_a", 200n, "succeeded")] }, { amountRefunded: 200, refunds: [{ id: "re_a", amount: 200, status: "succeeded" }] })[0], /succeeded refunds add up to 200, order records 300/, "the order's total is checked too, not only its rows");
    });
  });
});

/** A Stripe whose createSession waits for `gate`, as when Stripe is slow. */
class GatedStripe extends FakeStripe {
  readonly entered = Promise.withResolvers<void>();
  readonly gate = Promise.withResolvers<void>();
  override async createSession(params: Parameters<FakeStripe["createSession"]>[0], key: string) {
    this.entered.resolve();
    await this.gate.promise;
    return super.createSession(params, key);
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("checkout start, release and sweep under races (review fixes)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  // The sweeper looks at every org of its database, so each test gets a database of its own.
  let n = 0;
  // Expected failures (a Stripe that is down, a session that is gone) are logged as errors; keep them out of the test output.
  const unmute = setLogSink(() => {});
  after(async () => { await t?.drop(); unmute(); });
  beforeEach(async () => {
    await t?.drop();
    t = await testDatabase(`ckf2_${++n}`);
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
  });

  const cartCheckouts = (cartId: string) => t.pool.query("select id, status, stripe_session_id from base.cm__checkouts where cart_id = $1 order by created_at, id", [cartId]).then((r) => r.rows);
  const openSessions = (s: FakeStripe) => [...s.sessions].filter(([, v]) => v.status === "open").map(([id]) => id);

  test("C13: releasing a checkout locks the cart row before the checkout row", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const app = testApp(t.db, fakeDeps(stripe));
    await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    const [checkout] = await cartCheckouts(cart.id);

    const holder = await t.pool.connect();
    const probe = await t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__carts where id = $1 for update", [cart.id]);
      const release = withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, checkout.id));
      await sleep(250); // the release is now waiting for the cart
      await probe.query("begin");
      // Had the release locked the checkout first (before the cart), this would fail: a deadlock with `prepare` waiting to happen.
      await probe.query("select 1 from base.cm__checkouts where id = $1 for update nowait", [checkout.id]);
      await probe.query("rollback");
      await holder.query("commit");
      assert.equal(await release, true);
    } finally {
      holder.release(true);
      probe.release(true);
    }
  });

  test("O1: a request holding a stale read cannot release a checkout whose session was just stored; the cart never has two live sessions", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const slow = new GatedStripe();
    const t0 = Date.now();
    // Request 1: its prepare commits, then Stripe is slow.
    const start = (db: typeof t.db, time: number) => withOrg(shop.orgId, () =>
      startCheckout(db, { ...fakeDeps(slow), stripe: slow }, cart.token, cart.key, () => new Date(time)));
    const first = start(t.db, t0);
    const releaseReached = Promise.withResolvers<void>();
    const releaseMayRun = Promise.withResolvers<void>();
    try {
      await waitForBarrier(slow.entered.promise, first, "first checkout creating its Stripe session");
      // Request 2 arrives past the in-flight window. Hold its release transaction after prepare commits.
      let calls = 0;
      const held = Object.create(t.db) as typeof t.db;
      held.transaction = (async (run: never, config: never) => {
        if (++calls === 2) { releaseReached.resolve(); await releaseMayRun.promise; }
        return t.db.transaction(run, config);
      }) as typeof t.db.transaction;
      const second = start(held, t0 + 121_000);
      await waitForBarrier(releaseReached.promise, second, "second checkout releasing the stale read");

      // Store the session before request 2 can act on its stale read.
      slow.gate.resolve();
      assert.equal((await first).kind, "page");
      releaseMayRun.resolve();
      assert.equal((await second).kind, "page");
    } finally {
      slow.gate.resolve();
      releaseMayRun.resolve();
    }

    const rows = await cartCheckouts(cart.id);
    assert.deepEqual(rows.map((r) => r.status), ["expired", "open"], "the first checkout is ended, the second is the one open checkout");
    assert.equal(openSessions(slow).length, 1, "exactly one live Stripe session for the cart");
    assert.equal(slow.sessions.get(rows[0].stripe_session_id)!.status, "expired", "the session request 1 handed out was expired, not left payable");
    assert.equal(openSessions(slow)[0], rows[1].stripe_session_id);
    assert.equal((await t.pool.query("select reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [shop.orgId, shop.B.id])).rows[0].reserved, 1, "stock is held once");
  });
  /** Starts a checkout through the real route and returns its ids. `due` makes its hold run out already. */
  const begin = async (variant: { id: string; gid: string }, quantity = 1, due = true) => {
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant, quantity }]);
    await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    const [row] = await cartCheckouts(cart.id);
    if (due) await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 minute' where id = $1", [row.id]);
    return { cart, id: row.id as string, sessionId: row.stripe_session_id as string };
  };
  const statusOf = async (id: string) => (await t.pool.query("select status from base.cm__checkouts where id = $1", [id])).rows[0].status as string;
  const reserved = async (variantId: string) => (await t.pool.query("select reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [shop.orgId, variantId])).rows[0].reserved as number;

  test("C2/O7: one session Stripe cannot retrieve does not stop the sweep, and its hold stays", async () => {
    const bad = await begin(shop.B, 1);
    const good = await begin(shop.B, 2);
    stripe.sessions.delete(bad.sessionId);
    const result = await sweepExpiredCheckouts(t.db, { stripe });
    assert.equal(result.released, 1);
    assert.deepEqual(result.unresolved, [bad.sessionId]);
    assert.equal(await statusOf(good.id), "expired");
    assert.equal(await statusOf(bad.id), "open", "no authoritative Stripe state, so the hold is kept");
    assert.equal(await reserved(shop.B.id), 1);
  });

  test("C2: without a Stripe client a checkout that has a session is never released; one without a session is", async () => {
    const withSession = await begin(shop.B, 1);
    // A checkout whose request died before it stored a session.
    const bare = await begin(shop.B, 2);
    await t.pool.query("update base.cm__checkouts set stripe_session_id = null where id = $1", [bare.id]);
    const result = await sweepExpiredCheckouts(t.db);
    assert.equal(result.released, 1);
    assert.equal(result.unresolved.length, 1);
    assert.equal(await statusOf(withSession.id), "open");
    assert.equal(await statusOf(bare.id), "expired");
  });

  test("C2/O13: a paid session without an order is logged at error and keeps its hold", async () => {
    const paid = await begin(shop.B, 1);
    stripe.complete(paid.sessionId);
    const lines: { line: string; level: string }[] = [];
    const restore = setLogSink((line, level) => lines.push({ line, level }));
    try { await sweepExpiredCheckouts(t.db, { stripe }); } finally { restore(); }
    const logged = lines.filter((l) => l.level === "error" && l.line.includes("checkout.sweep_paid_without_order"));
    assert.equal(logged.length, 1);
    assert.ok(logged[0].line.includes(paid.id), "the line correlates by the internal checkout id");
    assert.equal(logged[0].line.includes(paid.sessionId), false, "and never carries the session id, which is the key to the receipt (M7)");
    assert.equal(await statusOf(paid.id), "open");
    assert.equal(await reserved(shop.B.id), 1);
  });

  test("O7: the batch limit counts releases, so rows the sweeper must skip cannot fill it", async () => {
    const skipped = [await begin(shop.B, 1), await begin(shop.B, 1)];
    for (const c of skipped) stripe.complete(c.sessionId);
    const ok = [await begin(shop.B, 1), await begin(shop.B, 1), await begin(shop.B, 1)];
    // The skipped ones expired first, so they come first in line.
    await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 hour' where id = any($1)", [skipped.map((c) => c.id)]);
    const result = await sweepExpiredCheckouts(t.db, { stripe, limit: 2 });
    assert.equal(result.released, 2, "the limit is reached although two skipped rows come first");
    assert.equal(result.paid.length, 2);
    assert.equal((await Promise.all(ok.map((c) => statusOf(c.id)))).filter((s) => s === "open").length, 1, "one is left for the next run");
  });

  test("a session that completes while the sweeper expires it is left alone", async () => {
    const racy = await begin(shop.B, 1);
    const real = stripe.expireSession.bind(stripe);
    stripe.expireSession = async (id: string) => { stripe.complete(id); return real(id); }; // the shopper paid just before the expire call
    const result = await sweepExpiredCheckouts(t.db, { stripe });
    assert.equal(result.released, 0);
    assert.deepEqual(result.unresolved, [racy.sessionId]);
    assert.equal(await statusOf(racy.id), "open");
  });

  // G7 pair (closing the session of a checkout whose cart is paid) is tested in sweep.test.ts, with the closure mark that H1 defined.
  test("O10: Stripe calls time out well inside the window after which another request treats a checkout as abandoned", () => {
    // finish() makes two calls in a row (coupon, session); each may try (retries + 1) times, with up to 5 s of backoff between tries.
    const worst = 2 * ((STRIPE_MAX_NETWORK_RETRIES + 1) * STRIPE_TIMEOUT_MS + STRIPE_MAX_NETWORK_RETRIES * 5_000);
    assert.ok(worst <= (IN_FLIGHT_SECONDS * 1000) / 2, `worst case ${worst} ms`);
  });

  test("O10, G21: a Stripe that never answers fails the checkout fast, releases it, and shows the shopper a refusal page", async () => {
    const hang = createServer(() => {}); // accepts the request and never answers
    await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
    const { port } = hang.address() as { port: number };
    try {
      const hung = stripePort("sk_test_hang", { host: "127.0.0.1", port, protocol: "http", timeout: 300, maxNetworkRetries: 0 });
      const app = testApp(t.db, fakeDeps(hung));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const started = Date.now();
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 502);
      assert.ok(Date.now() - started < 5_000, "answered after the timeout, not after minutes");
      assert.equal((await cartCheckouts(cart.id))[0].status, "expired");
      assert.equal(await reserved(shop.B.id), 0);
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  });

  test("G21: when Stripe is down while an earlier checkout is being ended, the shopper gets the refusal page, not a 500, and nothing is released", async () => {
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    stripe.expireSession = async () => { throw new Error("stripe is down"); };
    stripe.failRetrieve = true;
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 502);
    assert.equal((await cartCheckouts(cart.id))[0].status, "open", "the live session keeps its hold");
  });

  test("G27: a failed Stripe session is logged with the checkout id and the real reason", async () => {
    stripe.failCreate = true;
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try { await app.request(`/checkout/${cart.token}?key=${cart.key}`); } finally { restore(); }
    const [row] = await cartCheckouts(cart.id);
    const logged = lines.map((l) => JSON.parse(l)).find((l) => l.event === "checkout.stripe_session_failed");
    assert.equal(logged.checkoutId, row.id);
    assert.equal(logged.error.message, "stripe is down");
  });

  test("O10: every transaction carries a statement timeout and an idle-in-transaction timeout, and both are enforced", async () => {
    const setting = async (name: string) => withTx(t.db, async (tx) => (await tx.execute<{ v: string }>(sql`select current_setting(${name}) as v`)).rows[0].v);
    assert.equal(await setting("statement_timeout"), "15s");
    assert.equal(await setting("idle_in_transaction_session_timeout"), "30s");
    // A bare connection of this pool is untouched: the settings are per transaction, which works through a pooled (PgBouncer) endpoint too.
    assert.equal((await t.pool.query("show statement_timeout")).rows[0].statement_timeout, "0");

    process.env.DATABASE_STATEMENT_TIMEOUT_MS = "300";
    process.env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS = "300";
    try {
      await assert.rejects(withTx(t.db, (tx) => tx.execute(sql`select pg_sleep(3)`)), (error) => pgError(error)?.code === "57014");
      const restore = setLogSink(() => {}); // the dropped connection is logged as an error; this test expects it
      try {
        await assert.rejects(withTx(t.db, async (tx) => { await tx.execute(sql`select 1`); await sleep(1_000); await tx.execute(sql`select 2`); }));
      } finally { restore(); }
    } finally {
      delete process.env.DATABASE_STATEMENT_TIMEOUT_MS;
      delete process.env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS;
    }
    assert.equal(await setting("statement_timeout"), "15s", "the pool still works after a connection was ended by the server");
  });

  test("O10: a pool that is out of connections fails instead of waiting for ever", async () => {
    const { pool } = createDb(t.url, 1, { connectionTimeoutMillis: 200 });
    const held = await pool.connect();
    try {
      await assert.rejects(pool.connect(), /timeout/i);
    } finally {
      held.release();
      await pool.end();
    }
  });
  test("C3: a cart in a currency outside the verified list is refused before anything is held or sent to Stripe", async () => {
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    await t.pool.query("update base.cm__carts set currency = 'ISK' where id = $1", [cart.id]);
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /ISK/);
    assert.deepEqual(await cartCheckouts(cart.id), []);
    assert.equal(await reserved(shop.B.id), 0);
    assert.equal(stripe.sessions.size, 0);
  });

  test("C3: every verified currency has two decimals, in the formatter and in the ISO tables, so no conversion is needed", () => {
    assert.deepEqual([...CHECKOUT_CURRENCIES].sort(), ["AUD", "BRL", "CAD", "CHF", "DKK", "EUR", "GBP", "MXN", "NOK", "PLN", "SEK", "USD"]);
    for (const code of CHECKOUT_CURRENCIES) {
      assert.equal(fractionDigits(code), 2, code);
      assert.equal(new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits, 2, code);
    }
  });

  test("O9: cart(id:) is null once the cart is paid, and adding to that cart starts a fresh one", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const gid = cartGid(cart);
    assert.ok(await readCart(shop.ctx, gid));
    await t.pool.query("update base.cm__carts set status = 'completed' where id = $1", [cart.id]);
    assert.equal(await readCart(shop.ctx, gid), null);

    // Hydrogen sends `add` with the cart id in the shopper's cookie and switches cookies when the answer names another cart.
    const added = await writeCart(shop.ctx, { kind: "add", lines: [{ merchandiseId: shop.A.gid, quantity: 2 }] }, gid);
    assert.deepEqual(added.userErrors, []);
    assert.ok(added.cart && added.cart.credentials.token !== cart.token, "a new cart, not the paid one");
    assert.deepEqual(added.cart.entries.map((e) => [e.variant.id, e.line.quantity]), [[shop.A.id, 2]]);
    assert.equal((await t.pool.query("select status from base.cm__carts where id = $1", [cart.id])).rows[0].status, "completed");
    // Editing what was bought is still refused.
    const edited = await writeCart(shop.ctx, { kind: "note", note: "late" }, gid);
    assert.equal(edited.cart, null);
  });

  test("O9: a cart in checkout still shows its lines as editable", async () => {
    const token = "sf-token-for-test";
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    const app = await createApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    await testApp(t.db, fakeDeps(stripe)).request(`/checkout/${cart.token}?key=${cart.key}`);
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query: "query($id: ID!) { cart(id: $id) { lines(first: 5) { nodes { ... on CartLine { instructions { canRemove canUpdateQuantity } } } } } }", variables: { id: cartGid(cart) } }),
    });
    const body = await res.json() as { data: { cart: { lines: { nodes: { instructions: object }[] } } } };
    assert.ok(body.data?.cart, JSON.stringify(body));
    assert.deepEqual(body.data.cart.lines.nodes.map((n) => n.instructions), [{ canRemove: true, canUpdateQuantity: true }]);
  });

  test("G9: editing the cart while its own checkout holds the stock does not delete or clamp the held lines", async () => {
    await t.pool.query("update base.cm__inventory_levels set on_hand = 1 where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id]);
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(await reserved(shop.A.id), 1);
    const gid = cartGid(cart);
    const changes: CartChange[] = [{ kind: "discount", discountCodes: ["SAVE10"] }, { kind: "note", note: "gift" }];
    for (const change of changes) {
      const result = await writeCart(shop.ctx, change, gid);
      assert.deepEqual(result.warnings, [], change.kind);
      assert.deepEqual(result.cart?.entries.map((e) => e.line.quantity), [1], change.kind);
    }
    // A second cart still cannot take the held unit.
    const other = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] } });
    assert.equal(other.warnings[0]?.code, "MERCHANDISE_OUT_OF_STOCK");
  });

  test("G26: stock at an inactive location is not for sale, in the cart and in the catalog", async () => {
    await t.pool.query("update base.cm__inventory_levels set on_hand = 0 where org_id = $1 and variant_id = $2", [shop.orgId, shop.B.id]);
    const closed = randomUUIDv7();
    await t.db.insert(locations).values({ orgId: shop.orgId, id: closed, name: "Closed warehouse" });
    await t.db.insert(inventoryLevels).values({ orgId: shop.orgId, variantId: shop.B.id, locationId: closed, onHand: 5 });
    // A legacy inactive location can still have stock put there before it closed.
    await t.db.update(locations).set({ active: false }).where(and(eq(locations.orgId, shop.orgId), eq(locations.id, closed)));
    const added = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } });
    assert.equal(added.warnings[0]?.code, "MERCHANDISE_OUT_OF_STOCK");
    const [product] = await createCatalogPort(t.db, shop.orgId).products({ handles: ["tee"] });
    assert.equal(product!.variants.find((v) => v.id === shop.B.id)!.available, false);
  });
  test("G21: a statement that waits for a row lock gives up after the lock timeout, well before the statement timeout", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const setting = (name: string) => withTx(t.db, async (tx) => (await tx.execute<{ v: string }>(sql`select current_setting(${name}) as v`)).rows[0].v);
    assert.equal(await setting("lock_timeout"), "5s");
    const holder = await t.pool.connect();
    process.env.DATABASE_LOCK_TIMEOUT_MS = "200";
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__carts where id = $1 for update", [cart.id]);
      const started = Date.now();
      await assert.rejects(withTx(t.db, (tx) => tx.execute(sql`select 1 from base.cm__carts where id = ${cart.id} for update`)), (error) => pgError(error)?.code === "55P03");
      assert.ok(Date.now() - started < 3_000);
    } finally {
      delete process.env.DATABASE_LOCK_TIMEOUT_MS;
      await holder.query("rollback");
      holder.release();
    }
  });

  test("O7: the sweeper pages past rows it skips (a page of one row, three due rows, the first two paid)", async () => {
    const rows = [await begin(shop.B, 1), await begin(shop.B, 1), await begin(shop.B, 1)];
    stripe.complete(rows[0].sessionId);
    stripe.complete(rows[1].sessionId);
    // Distinct expiry times, written as JS dates like the sweeper's cursor, so no row is read twice or missed at a page edge.
    for (const [i, r] of rows.entries()) await t.db.update(checkouts).set({ expiresAt: new Date(Date.now() - 600_000 + i * 1000) }).where(eq(checkouts.id, r.id));
    const result = await sweepExpiredCheckouts(t.db, { stripe, limit: 1, pageSize: 1 });
    assert.deepEqual([result.released, result.paid.length], [1, 2]);
    assert.equal(await statusOf(rows[2].id), "expired");
  });

});

test("the Stripe adapter quotes the order before tender and registers the settled calculation", async () => {
  const calls: { path: string; key: string | undefined; form: URLSearchParams }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url!, key: req.headers["idempotency-key"] as string, form: new URLSearchParams(body) });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
      req.url === "/v1/tax/calculations" ? { id: "taxcalc_local", amount_total: 1555 } : { id: "tax_local" },
    ));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const stripe = stripePort("sk_test_local", { host: "127.0.0.1", port: address.port, protocol: "http", maxNetworkRetries: 0 });
    const quote = await stripe.calculateTax({ currency: "cad", line_items: [{ reference: "line", amount: 900 }],
      shipping_cost: { amount: 500 }, customer_details: { address_source: "shipping", address: { country: "CA", postal_code: "K1A 0B1" } } }, "tax-checkout", STRIPE_CLIENT_CALL);
    assert.equal(quote.amount_total, 1555);
    assert.equal((await stripe.recordTax(quote.id!, "order", STRIPE_CLIENT_CALL)).id, "tax_local");
    assert.deepEqual(calls.map(c => [c.path, c.key]), [
      ["/v1/tax/calculations", "tax-checkout"], ["/v1/tax/transactions/create_from_calculation", "tax-sale-order"],
    ]);
    assert.deepEqual([calls[0].form.get("line_items[0][amount]"), calls[0].form.get("shipping_cost[amount]"),
      calls[1].form.get("calculation"), calls[1].form.get("reference")], ["900", "500", quote.id, "order"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("the Stripe adapter sends Shared Payment Token preview headers and maps card declines cleanly on confirmPaymentIntent", async () => {
  const calls: { path: string; version: string | undefined; key: string | undefined; form: URLSearchParams }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    calls.push({
      path: req.url!,
      version: req.headers["stripe-version"] as string | undefined,
      key: req.headers["idempotency-key"] as string | undefined,
      form,
    });
    if (form.get("payment_method") === "pm_card_declined_wire") {
      res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({
        error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "pi_local_1", object: "payment_intent", status: "succeeded", amount: 2500, amount_received: 2500, currency: "cad", latest_charge: "ch_local_1", client_secret: "pi_local_1_secret",
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const stripe = stripePort("sk_test_local", { host: "127.0.0.1", port: address.port, protocol: "http", maxNetworkRetries: 0 });

    const spt = await stripe.confirmPaymentIntent({
      amount: 2500, currency: "CAD", sharedPaymentGrantedToken: "spt_test_wire_1",
      receiptEmail: "ada@example.com", metadata: { org_id: "org1", checkout_id: "chk1" },
    }, "idem-spt-1", STRIPE_CLIENT_CALL);
    assert.equal(spt.status, "succeeded");
    assert.equal(spt.id, "pi_local_1");
    assert.equal(spt.chargeId, "ch_local_1");

    const pm = await stripe.confirmPaymentIntent({
      amount: 2500, currency: "cad", paymentMethod: "pm_card_visa",
      metadata: { org_id: "org1", checkout_id: "chk2" },
    }, "idem-pm-1", STRIPE_CLIENT_CALL);
    assert.equal(pm.status, "succeeded");

    const declined = await stripe.confirmPaymentIntent({
      amount: 2500, currency: "cad", paymentMethod: "pm_card_declined_wire",
      metadata: { org_id: "org1", checkout_id: "chk3" },
    }, "idem-dec-1", STRIPE_CLIENT_CALL);
    assert.equal(declined.status, "failed");
    assert.equal(declined.declineCode, "insufficient_funds");

    assert.equal(calls[0].path, "/v1/payment_intents");
    assert.equal(calls[0].version, "2026-09-30.preview");
    assert.equal(calls[0].key, "idem-spt-1");
    assert.equal(calls[0].form.get("payment_method_data[shared_payment_granted_token]"), "spt_test_wire_1");
    assert.equal(calls[0].form.get("confirm"), "true");
    assert.equal(calls[0].form.get("amount"), "2500");
    assert.equal(calls[0].form.get("currency"), "cad");
    assert.equal(calls[1].form.get("payment_method"), "pm_card_visa");
    assert.notEqual(calls[1].version, "2026-09-30.preview");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
