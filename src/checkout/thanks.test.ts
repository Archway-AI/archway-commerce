// The step after "Pay now": the thank-you page (images, details, the honest state wording), its status endpoint, the "confirming your payment"
// page that replaces itself in place, and the scripts that do it. The pages are rendered by the real routes against a real Postgres, with a
// fake Stripe and signed webhook events; the scripts are run against a small stand-in for the browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { postEntryIn } from "../customer/store-credit.ts";
import { issueTokens } from "../customer/store.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customerAccountClients, customers, inventoryLevels, media, orders, products, shopPolicies, storeCreditHolds } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { shopContactAddress, wouldSendTo } from "../email/config.ts";
import { setLogSink } from "../ops/log.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";
import { describePaymentMethod } from "./payment-method.ts";
import { GAVE_UP, PENDING, thanksLead, thanksPage } from "./thanks-page.ts";
import type { ThanksOrder } from "./thanks-page.ts";
import { mailingAddress } from "../orders/address.ts";

const ASSETS = new URL("./assets/", import.meta.url);
const IMAGE = "https://cdn.shop.example/tee.jpg";

describe("the thank-you page, its status endpoint and the confirming page", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;

  before(async () => {
    t = await testDatabase("thanks");
    shop = await seedShop(t.db);
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id)); // these tests place many orders
    const [product] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, shop.orgId));
    await t.db.insert(media).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 900n, productId: product.id, position: 0, kind: "image", url: IMAGE, alt: "A tee on a hanger" });
  });
  after(async () => { await t.drop(); });

  const start = () => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  type Started = Awaited<ReturnType<typeof start>>;
  const completed = (c: Started, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over }));
  /** `charge.succeeded` as Stripe sends it, with the card (or other method) the charge was made with. */
  const charge = (details: object, over: { paymentIntent?: string; orgId?: string } = {}) =>
    stripeEvent("charge.succeeded", { ...chargeObject({ paymentIntent: over.paymentIntent ?? "pi_test_1", amountRefunded: 0, orgId: over.orgId ?? shop.orgId }), payment_method_details: details });
  const card = { type: "card", card: { brand: "visa", last4: "4242" } };
  const status = async (sessionId: string) => { const res = await app.request(`/orders/status?session_id=${sessionId}`); return { res, body: await res.json() as { state: string; orderNumber?: number } }; };
  const thanks = async (sessionId: string, appToUse = app) => { const res = await appToUse.request(`/orders/thanks?session_id=${sessionId}`); return { res, html: await res.text() }; };
  /** A paid order whose card is known. Each call needs its own payment intent: the charge is found by it. */
  let n = 0;
  const paidOrder = async (appToUse = app, opts: { pi?: string; chargeDetails?: object } = {}) => {
    const c = await start();
    const pi = opts.pi ?? `pi_thanks_${++n}`;
    await deliver(appToUse, shop.orgId, completed(c, { paymentIntent: pi }));
    await deliver(appToUse, shop.orgId, charge(opts.chargeDetails ?? card, { paymentIntent: pi }));
    return c;
  };

  describe("GET /orders/status", () => {
    test("answers with the order's state, from the same records the page reads", async () => {
      const c = await start();
      assert.deepEqual((await status(c.sessionId)).body, { state: "unknown" }, "the session can still be paid");
      stripe.complete(c.sessionId, "unpaid");
      assert.deepEqual((await status(c.sessionId)).body, { state: "processing" }, "the bank has not confirmed");
      stripe.complete(c.sessionId, "paid");
      assert.deepEqual((await status(c.sessionId)).body, { state: "paid" }, "paid; the webhook is on its way");
      stripe.failRetrieve = true;
      const quiet = setLogSink(() => {});
      try { assert.deepEqual((await status(c.sessionId)).body, { state: "unknown" }, "Stripe could not be asked: no guess either way"); } finally { quiet(); stripe.failRetrieve = false; }
      await deliver(app, shop.orgId, completed(c, { paymentIntent: "pi_status_1" }));
      const ready = await status(c.sessionId);
      assert.equal(ready.res.status, 200);
      assert.equal(ready.body.state, "ready");
      assert.ok(Number.isInteger(ready.body.orderNumber), "it names the order, as its page does");
    });

    test("has the access rules of the page: the session id is the only key, and nothing may cache it, pass it on, or read it cross-site", async () => {
      const c = await start();
      for (const url of ["/orders/status", "/orders/status?session_id=cs_nope", "/orders/status?session_id="]) {
        const res = await app.request(url);
        assert.equal(res.status, 404, url);
        assert.deepEqual(await res.json(), { state: "not_found" });
      }
      const res = await app.request(`/orders/status?session_id=${c.sessionId}`);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
      assert.equal(res.headers.get("access-control-allow-origin"), null, "no CORS: another site's script cannot read it");
      const preflight = await app.request(`/orders/status?session_id=${c.sessionId}`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
      assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    });

    test("an expired checkout is not looked up at Stripe, and an order that exists needs no look at Stripe either", async () => {
      const calls: string[] = [];
      const real = stripe.retrieveSession.bind(stripe);
      stripe.retrieveSession = async (id) => { calls.push(id); return real(id); };
      try {
        const expired = await start();
        await stripe.expireSession(expired.sessionId);
        await app.request(`/orders/thanks?session_id=${expired.sessionId}`); // first look finds the open checkout and asks Stripe
        calls.length = 0;
        const { releaseCheckout } = await import("./release.ts");
        const { withTx } = await import("../db/client.ts");
        await withTx(t.db, (tx) => releaseCheckout(tx, shop.orgId, expired.checkout.id));
        assert.deepEqual((await status(expired.sessionId)).body, { state: "not_completed" });
        const ordered = await start();
        await deliver(app, shop.orgId, completed(ordered, { paymentIntent: "pi_status_2" }));
        assert.equal((await status(ordered.sessionId)).body.state, "ready");
        assert.deepEqual(calls, []);
      } finally { stripe.retrieveSession = real; }
    });

    test("an order whose payment failed before it took money is not completed, as its page says", async () => {
      const c = await start();
      await deliver(app, shop.orgId, completed(c, { paymentStatus: "unpaid", paymentIntent: "pi_status_3" }));
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "unpaid" })));
      assert.deepEqual((await status(c.sessionId)).body, { state: "not_completed" });
      assert.match((await thanks(c.sessionId)).html, /Payment was not completed/);
    });
  });

  describe("the confirming page", () => {
    test("an open session links to the shop's cart while it waits for payment", async () => {
      const c = await start();
      const shopApp = testApp(t.db, fakeDeps(stripe, { storefrontUrl: "https://store.test", cartUrl: "https://store.test/bag?from=checkout&lang=en" }));
      const { res, html } = await thanks(c.sessionId, shopApp);
      assert.equal(res.status, 200);
      assert.match(html, /<p id="pending-cart"><a href="https:\/\/store\.test\/bag\?from=checkout&amp;lang=en">Return to cart<\/a>/);
      assert.match(html, /If you have just paid, this page will update in a moment/);
    });

    test("loads the order in place: no meta refresh, a module script, a link that reloads for browsers without scripts, and a policy that lets it ask this server", async () => {
      const c = await start();
      stripe.complete(c.sessionId, "paid");
      const { res, html } = await thanks(c.sessionId);
      assert.equal(res.status, 200);
      assert.ok(!/http-equiv/i.test(html));
      assert.match(html, /<script type="module" src="\/checkout-assets\/pending\.js"><\/script>/);
      assert.match(html, /<noscript>[^]*href="\?session_id=cs_test[^"]*"[^]*<\/noscript>/);
      assert.match(html, /id="pending-root" data-session-id="cs_test/);
      assert.match(html, /<p id="pending-text" role="status">/, "the text is a live region");
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /script-src 'self'(;|$)/);
      assert.match(csp, /connect-src 'self'(;|$)/);
      assert.match(csp, new RegExp(`img-src 'self' ${IMAGE.replace(/\/tee\.jpg$/, "")}`), "the thank-you page that replaces it may show the order's images");
      assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
    });

    test("its wording is the table the script carries: the two copies are identical", () => {
      const source = readFileSync(new URL("pending.js", ASSETS), "utf8");
      for (const [table, name] of [[PENDING, "waiting"], [GAVE_UP, "gaveUp"]] as const) {
        for (const [kind, { title, text }] of Object.entries(table)) {
          assert.ok(source.includes(`${kind}: { title: ${JSON.stringify(title)}, text: ${JSON.stringify(text)} }`), `pending.js ${name}.${kind} differs from thanks-page.ts`);
        }
      }
    });

    test("no state of it says more than its last answer allows", () => {
      const all = (table: Record<string, { title: string; text: string }>) => Object.entries(table).map(([kind, v]) => [kind, `${v.title} ${v.text}`] as const);
      for (const [kind, words] of [...all(PENDING), ...all(GAVE_UP)]) {
        if (kind !== "paid") assert.ok(!/went through[^.]*\./.test(words.replace(/cannot say that it went through|cannot yet say that it went through/, "")), `${kind}: ${words}`);
      }
    });
  });

  describe("the thank-you page", () => {
    test("shows the order's image, not a grey box, and its policy lets the browser load it", async () => {
      const c = await paidOrder();
      const { res, html } = await thanks(c.sessionId);
      assert.match(html, new RegExp(`<img src="${IMAGE}" alt="A tee on a hanger" width="64" height="64"`));
      assert.ok(!html.includes('class="noimg"'));
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /img-src 'self' https:\/\/cdn\.shop\.example(;|$)/);
      assert.match(csp, /script-src 'self'/, "a paid order's page keeps its analytics script");
    });

    test("shows each line's visible properties under the variant and hides underscore keys", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1, attributes: [
        { key: "Character", value: "Conrad <3" }, { key: "_avatarId", value: "av_secret_1" }, { key: "Blank", value: " " },
      ] }]);
      await deliver(app, shop.orgId, completed(c, { paymentIntent: "pi_thanks_props" }));
      const { html } = await thanks(c.sessionId);
      assert.match(html, /<span class="prop">Character: Conrad &lt;3<\/span><\/span>/);
      assert.ok(!html.includes("_avatarId") && !html.includes("av_secret_1"));
      assert.ok(!html.includes("Blank:"));
    });

    test("keeps the grey box for a line whose product has no image", async () => {
      const bare = await seedShop(t.db);
      const cart = testApp(t.db, fakeDeps(stripe));
      const c = await beginCheckout(cart, bare, stripe, [{ variant: bare.B, quantity: 1 }]);
      await deliver(cart, bare.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: bare.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_bare" })));
      const html = (await thanks(c.sessionId, cart)).html;
      assert.match(html, /class="noimg"/);
      assert.ok(!html.includes("<img "));
    });

    test("is laid out like checkout, with the sections of Shopify's order page in our own words", async () => {
      const c = await paidOrder();
      const html = (await thanks(c.sessionId)).html;
      assert.match(html, /<div class="layout thanks" id="thanks-root"/);
      assert.match(html, /<main id="main" class="form-col">/);
      assert.match(html, /<aside class="summary"[^>]*aria-label="Order summary"/);
      const text = html.replace(/<script[^]*?<\/script>/g, "").replace(/<br>/g, ", ").replace(/<[^>]*>/g, " ").replace(/&middot;/g, "·").replace(/\s+/g, " ");
      for (const expected of [
        "Confirmation #", "Thank you, Ada!", "Your order is confirmed", "Order #", "was charged",
        "Order details", "Contact information shopper@example.com", "Shipping address Ada Lovelace, 1 Main St, Toronto, ON M5V 1A1, Canada",
        "Shipping method Standard shipping · CA$5.00", "Payment method Visa ending in 4242 · CA$15.00", "Billing address Same as shipping address",
        "Need help? Contact the shop and quote order #", "Continue shopping", "Show order summary", "Subtotal",
      ]) assert.ok(text.includes(expected), `missing "${expected}" in: ${text}`);
      assert.match(html, /id="order-total">CA\$15\.00</, "the storefront's checks read the total from here");
      assert.equal(html.match(/id="order-number"/g)?.length, 1, "one element has the id");
    });

    test("shows a billing address that differs from the shipping address", async () => {
      const c = await start();
      const event = completed(c, { paymentIntent: "pi_billing" });
      (event.data.object as any).customer_details.address = { line1: "9 Other Rd", city: "Ottawa", state: "ON", country: "CA", postal_code: "K1A 0B1" };
      await deliver(app, shop.orgId, event);
      const html = (await thanks(c.sessionId)).html;
      assert.match(html, /<dt>Billing address<\/dt><dd>Ada Lovelace<br>9 Other Rd<br>Ottawa, ON K1A 0B1<br>Canada<\/dd>/);
    });

    test("names the payment method from the stored charge, whether it arrived before or after the order, and only for this org's charge", async () => {
      const after = await paidOrder(app, { pi: "pi_after" });
      assert.match((await thanks(after.sessionId)).html, /Visa ending in 4242 &middot; CA\$15\.00/);

      const c = await start(); // the charge first, as Stripe often sends it, then the order
      await deliver(app, shop.orgId, charge({ type: "card", card: { brand: "mastercard", last4: "4444" } }, { paymentIntent: "pi_before" }));
      await deliver(app, shop.orgId, completed(c, { paymentIntent: "pi_before" }));
      assert.match((await thanks(c.sessionId)).html, /Mastercard ending in 4444/);

      const other = await start();
      await deliver(app, shop.orgId, charge(card, { paymentIntent: "pi_foreign", orgId: "00000000-0000-4000-8000-0000000000ff" }));
      await deliver(app, shop.orgId, completed(other, { paymentIntent: "pi_foreign" }));
      const html = (await thanks(other.sessionId)).html;
      assert.ok(!html.includes("ending in"), "a charge of another app or org on the same Stripe account is not this order's");
      assert.match(html, /<dt>Payment method<\/dt><dd>CA\$15\.00<\/dd>/, "the amount alone when the method is not known");

      const bank = await paidOrder(app, { pi: "pi_bank", chargeDetails: { type: "us_bank_account" } });
      assert.match((await thanks(bank.sessionId)).html, /<dd>US bank account &middot; CA\$15\.00<\/dd>/);
    });

    test("describes a method the way a shopper reads it", () => {
      assert.equal(describePaymentMethod({ type: "card", brand: "amex", last4: "0005" }), "American Express ending in 0005");
      assert.equal(describePaymentMethod({ type: "card", brand: "unknown", last4: "1111" }), "Card ending in 1111");
      assert.equal(describePaymentMethod({ type: "card", brand: "newbrand", last4: "1111" }), "Newbrand ending in 1111");
      assert.equal(describePaymentMethod({ type: "paypal" }), "PayPal");
      assert.equal(describePaymentMethod({ type: "some_new_method" }), "Some new method");
    });

    test("says a confirmation email is on its way only when one really will be, and only for a confirmed order", async () => {
      const mail = (over: Partial<EmailDeps> = {}): EmailDeps => ({ from: "Test shop <orders@shop.example>", transport: { name: "smtp", send: async () => {} }, allowedRecipients: null, publicUrl: "http://archway.test", ...over });
      const sentTo = async (email: EmailDeps | undefined, c: Started) => /A confirmation email is on its way to <strong>shopper@example\.com<\/strong>/.test((await thanks(c.sessionId, testApp(t.db, fakeDeps(stripe), email))).html);
      const c = await paidOrder();
      assert.equal(await sentTo(mail(), c), true);
      assert.equal(await sentTo(undefined, c), false, "no email settings: only the address is shown");
      assert.equal(await sentTo(mail({ transport: { name: "log", send: async () => {} } }), c), false, "the log transport sends nothing");
      assert.equal(await sentTo(mail({ problem: "EMAIL_PROVIDER=resend needs RESEND_API_KEY" }), c), false);
      assert.equal(await sentTo(mail({ from: undefined }), c), false);
      assert.equal(await sentTo(mail({ allowedRecipients: ["*@elsewhere.example"] }), c), false, "outside production the allowlist drops the mail");
      assert.equal(await sentTo(mail({ allowedRecipients: ["*@example.com"] }), c), true);
      assert.match((await thanks(c.sessionId)).html, /Order email: shopper@example\.com/);

      const held = await start();
      await deliver(app, shop.orgId, completed(held, { amountTotal: Number(held.checkout.totalMinor) + 113, paymentIntent: "pi_held_mail" }));
      const heldHtml = (await thanks(held.sessionId, testApp(t.db, fakeDeps(stripe), mail()))).html;
      assert.ok(!/confirmation email|is confirmed/.test(heldHtml), "a held order is not confirmed and is mailed nothing");
      assert.match(heldHtml, /<h2 id="status-h">Your order is under review<\/h2>/);
    });

    test("contacts the shop at the address of EMAIL_FROM, else its contact page, else tells the shopper to quote the order", async () => {
      assert.equal(shopContactAddress({ from: "Test shop <orders@shop.example>" } as EmailDeps), "orders@shop.example");
      assert.equal(shopContactAddress({ from: "help@shop.example" } as EmailDeps), "help@shop.example");
      assert.equal(shopContactAddress({ from: "Shop <no-reply@shop.example>" } as EmailDeps), undefined, "nobody can write to a no-reply address");
      assert.equal(shopContactAddress({ from: "not an address" } as EmailDeps), undefined);
      assert.equal(shopContactAddress(undefined), undefined);
      assert.equal(wouldSendTo(undefined, "a@b.co"), false);

      const mail: EmailDeps = { from: "Test shop <orders@shop.example>", transport: { name: "smtp", send: async () => {} }, allowedRecipients: null, publicUrl: "http://archway.test" };
      const c = await paidOrder();
      assert.match((await thanks(c.sessionId, testApp(t.db, fakeDeps(stripe), mail))).html, /Need help\? <a href="mailto:orders@shop\.example">Contact us<\/a>/);
      assert.match((await thanks(c.sessionId)).html, /Need help\? Contact the shop and quote order #\d+\./);
      await t.db.insert(shopPolicies).values({ orgId: shop.orgId, kind: "contact", legacyId: 77n, title: "Contact", handle: "contact", bodyHtml: "<p>hi</p>" });
      assert.match((await thanks(c.sessionId)).html, /Need help\? <a href="http:\/\/store\.test\/policies\/contact">Contact us<\/a>/);
    });

    test("keeps every state's wording and its analytics rule", async () => {
      const processing = await start();
      await deliver(app, shop.orgId, completed(processing, { paymentStatus: "unpaid", paymentIntent: "pi_slow" }));
      const { res, html } = await thanks(processing.sessionId);
      assert.match(html, /<h2 id="status-h">Your payment is processing<\/h2>/);
      assert.match(html, /Order <strong id="order-number">#\d+<\/strong> is received\. Your payment is processing/);
      assert.ok(!/thanks\.js|data-analytics/.test(html), "no completion event for an order still waiting for its payment");
      assert.ok(!/script-src/.test(res.headers.get("content-security-policy") ?? ""));
    });

    test("derives store credit from succeeded payment transactions so a released hold shows the real card charge", async () => {
      let scLegacy = 900_000n;
      const openWithStoreCredit = async (email: string) => {
        const customerId = randomUUIDv7();
        const clientId = `thanks-sc-${randomUUID()}`;
        await withTx(t.db, async (tx) => {
          await tx.insert(customers).values({ orgId: shop.orgId, id: customerId, legacyId: ++scLegacy, email, firstName: "Ada", lastName: "Lovelace" });
          await postEntryIn(tx, shop.orgId, customerId, "credit", { creditAmount: { amount: "15.00", currencyCode: "CAD" } }, randomUUID(), "CAD");
          await tx.insert(customerAccountClients).values({ orgId: shop.orgId, id: randomUUIDv7(), clientId, redirectUris: ["https://store.example.test/callback"] });
        }, { orgId: shop.orgId });
        const tokens = await withTx(t.db, (tx) => issueTokens(tx, shop.orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()), { orgId: shop.orgId });
        const made = await writeCart(shop.ctx, {
          kind: "create",
          input: {
            lines: [{ merchandiseId: shop.B.gid, quantity: 2 }],
            buyerIdentity: { email, countryCode: "CA", customerAccessToken: tokens.accessToken, deliveryAddressPreferences: [{ deliveryAddress: { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }] },
          },
        });
        assert.ok(made.cart);
        await t.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, shop.orgId), eq(carts.id, made.cart.cart.id)));
        const res = await withOrg(shop.orgId, () => app.request(`/checkout/${made.cart!.credentials.token}?key=${made.cart!.credentials.key}`));
        assert.equal(res.status, 200);
        const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, made.cart.cart.id), eq(checkouts.status, "open")));
        assert.equal(checkout.storeCreditMinor, 1500n);
        assert.equal(checkout.totalMinor, 2500n);
        return { checkout, sessionId: checkout.stripeSessionId! };
      };

      const released = await openWithStoreCredit("thanks-sc-released@example.test");
      await t.db.update(storeCreditHolds).set({ status: "released", closedAt: new Date() })
        .where(and(eq(storeCreditHolds.orgId, shop.orgId), eq(storeCreditHolds.checkoutId, released.checkout.id)));
      const piReleased = "pi_thanks_sc_released";
      assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: released.checkout.id, orgId: shop.orgId, sessionId: released.sessionId, amountTotal: 1000, paymentIntent: piReleased, email: "thanks-sc-released@example.test",
      })))).status, 200);
      assert.equal((await deliver(app, shop.orgId, charge(card, { paymentIntent: piReleased }))).status, 200);
      const [releasedOrder] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, released.checkout.id)));
      assert.equal(releasedOrder.storeCreditMinor, 1500n);
      assert.equal(releasedOrder.capturedMinor, 1000n);
      const releasedHtml = (await thanks(released.sessionId)).html;
      assert.match(releasedHtml, /Visa ending in 4242 &middot; CA\$10\.00/);
      assert.doesNotMatch(releasedHtml, /Store credit &middot;/);
      assert.doesNotMatch(releasedHtml, /-CA\$|&minus;CA\$5\.00/);

      const committed = await openWithStoreCredit("thanks-sc-committed@example.test");
      const piCommitted = "pi_thanks_sc_committed";
      assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: committed.checkout.id, orgId: shop.orgId, sessionId: committed.sessionId, amountTotal: 1000, paymentIntent: piCommitted, email: "thanks-sc-committed@example.test",
      })))).status, 200);
      assert.equal((await deliver(app, shop.orgId, charge(card, { paymentIntent: piCommitted }))).status, 200);
      const committedHtml = (await thanks(committed.sessionId)).html;
      assert.match(committedHtml, /Store credit &middot; CA\$15\.00<br>Visa ending in 4242 &middot; CA\$10\.00/);
    });
  });

  describe("thanksPage", () => {
    const order = (over: Partial<ThanksOrder> = {}): ThanksOrder => ({
      number: 1008, email: "a@b.co", currency: "CAD", subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 1000n,
      financialStatus: "paid", status: "open", capturedMinor: 1000n, refundedMinor: 0n,
      lines: [{ title: "Tee", variantTitle: "Default Title", quantity: 1, unitPriceMinor: 1000n, discountMinor: 0n }], ...over,
    });
    const render = (o: ThanksOrder) => thanksPage(o, { storefrontUrl: "http://store.test" });

    test("greets by the first name given for delivery, else for billing, else not by name", () => {
      assert.match(render(order({ shippingAddress: mailingAddress({ name: "Grace Brewster Hopper" }) })), /<h1>Thank you, Grace!<\/h1>/);
      assert.match(render(order({ billingAddress: mailingAddress({ name: "  Ada  " }) })), /<h1>Thank you, Ada!<\/h1>/);
      assert.match(render(order()), /<h1>Thank you!<\/h1>/);
      assert.match(render(order({ shippingAddress: mailingAddress({ name: "<img src=x onerror=alert(1)>" }) })), /<h1>Thank you, &lt;img!<\/h1>/);
    });

    test("leaves out the rows it has nothing for, and escapes what it shows", () => {
      const html = render(order({ shippingAddress: null, shippingMethod: null, billingAddress: mailingAddress({ name: "Eve", address1: "<b>1</b> St", countryCode: "ZZ" }) }));
      assert.ok(!html.includes("<dt>Shipping address</dt>") && !html.includes("<dt>Shipping method</dt>"));
      assert.match(html, /&lt;b&gt;1&lt;\/b&gt; St/);
    });

    test("free shipping says Free; a discount shows its codes", () => {
      const html = render(order({ shippingMethod: { title: "Pickup", amountMinor: "0" }, discountMinor: 100n, discountCodes: ["SAVE10"] }));
      assert.match(html, /Pickup &middot; Free/);
      assert.match(html, /<span class="code">SAVE10<\/span>/);
    });

    test("names the stage in the box under the heading from the money records", () => {
      const title = (o: ThanksOrder) => /<h2 id="status-h">([^<]*)</.exec(render(o))![1];
      assert.equal(title(order()), "Your order is confirmed");
      assert.equal(title(order({ capturedMinor: 0n, financialStatus: "pending" })), "Your payment is processing");
      assert.equal(title(order({ holdReason: "check" })), "Your order is under review");
      assert.equal(title(order({ status: "cancelled" })), "Your order was cancelled");
      assert.equal(title(order({ refundedMinor: 1000n, financialStatus: "refunded" })), "Your order was refunded");
      assert.equal(title(order({ capturedMinor: 0n, financialStatus: "authorized" })), "Your order is received");
    });

    test("zero-capture cancelled order tells the shopper they were not charged, not that a $0.00 refund failed", () => {
      const zeroCancelled = order({ status: "cancelled", financialStatus: "voided", capturedMinor: 0n, refundedMinor: 0n });
      const lead = thanksLead(zeroCancelled);
      assert.equal(lead, 'Order <strong id="order-number">#1008</strong> was cancelled. You have not been charged.');
      assert.doesNotMatch(lead, /refund did not go through|\$0\.00/);
      assert.ok(render(zeroCancelled).includes(`<p class="lead">${lead}</p>`));

      const capturedCancelled = order({ status: "cancelled", capturedMinor: 1000n, refundedMinor: 0n });
      assert.match(thanksLead(capturedCancelled), /Your payment of CA\$10\.00 has not been returned: the refund did not go through/);
    });

    test("store credit payment tender is shown only when money was actually captured", () => {
      const uncaptured = render(order({ status: "cancelled", financialStatus: "voided", capturedMinor: 0n, storeCreditMinor: 500n }));
      assert.doesNotMatch(uncaptured, /<dt>Payment method<\/dt>/);
      assert.doesNotMatch(uncaptured, /Store credit &middot;/);

      const pending = render(order({ status: "open", financialStatus: "pending", capturedMinor: 0n, storeCreditMinor: 500n }));
      assert.doesNotMatch(pending, /Store credit &middot;/);

      const captured = render(order({ status: "open", financialStatus: "paid", capturedMinor: 1000n, storeCreditMinor: 500n }));
      assert.match(captured, /<dt>Payment method<\/dt><dd>Store credit &middot; CA\$5\.00<br>CA\$5\.00<\/dd>/);
    });
  });
});

// ---- the scripts --------------------------------------------------------------------------------

describe("order-status.js", () => {
  const load = () => import(`${new URL("order-status.js", ASSETS).href}?run=${Math.random()}`) as Promise<typeof import("./assets/order-status.js")>;
  const answers = (states: (string | Error)[]) => {
    const asked: string[] = [];
    let i = 0;
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      const next = states[Math.min(i++, states.length - 1)];
      if (next instanceof Error) throw next;
      if (next === "404") return new Response("{}", { status: 404 });
      if (next === "500") return new Response("oops", { status: 500 });
      return Response.json({ state: next, ...(next === "ready" ? { orderNumber: 1008 } : {}) });
    }) as typeof fetch;
    return asked;
  };
  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; });

  test("backs off from half a second to two seconds", async () => {
    const { delayAfter } = await load();
    assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(delayAfter), [500, 750, 1125, 1688, 2000, 2000, 2000]);
  });

  test("asks until the order is there, then stops and says which order", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { pollOrderStatus } = await load();
    const asked = answers(["paid", "paid", "ready"]);
    const heard: string[] = [];
    const run = pollOrderStatus("cs_test_a b", { onState: ({ state }) => heard.push(state) });
    for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); ctx.mock.timers.tick(2000); }
    const result = await run;
    assert.deepEqual(result, { state: "ready", orderNumber: 1008, timedOut: false });
    assert.deepEqual(heard, ["paid", "paid", "ready"]);
    assert.equal(asked.length, 3);
    assert.ok(asked.every((u) => u === "/orders/status?session_id=cs_test_a%20b"), "the id is encoded");
  });

  test("gives up after about a minute with the last answer, and a failed request is 'unknown', never a guess", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { pollOrderStatus } = await load();
    const asked = answers([new Error("offline"), "500", "paid"]);
    const run = pollOrderStatus("cs_test_x", {});
    let done = false;
    run.then(() => { done = true; });
    for (let i = 0; i < 200 && !done; i++) { await new Promise((r) => setImmediate(r)); ctx.mock.timers.tick(500); }
    const result = await run;
    assert.equal(result.timedOut, true);
    assert.equal(result.state, "paid");
    assert.ok(asked.length >= 25 && asked.length <= 40, `${asked.length} looks in a minute`);
  });

  test("a session the server does not know is settled at once", async () => {
    const { pollOrderStatus, settled } = await load();
    answers(["404"]);
    const result = await pollOrderStatus("cs_nope");
    assert.equal(result.state, "not_found");
    assert.equal(result.timedOut, false);
    assert.deepEqual(["ready", "not_completed", "not_found", "paid", "processing", "unknown"].map(settled), [true, true, true, false, false, false]);
  });
});

describe("checkout.js after Pay", () => {
  type Handler = (event?: any) => void;
  /** Runs checkout.js to the point where it listens for a payment, with a Stripe whose confirm does what the test says. */
  async function run(confirm: (options: any) => Promise<unknown>, session: Record<string, string> = { sessionId: "cs_test_1" }, canConfirm = true,
    total: Record<string, unknown> = { total: { amount: "CA$1.00" } }) {
    const log = { confirms: [] as any[], assigned: [] as string[], statusAsked: 0, events: [] as any[] };
    const listeners: Record<string, Handler[]> = {};
    const attrs = new Map<string, Record<string, string>>();
    const el = (id: string, extra: object = {}): any => {
      const state: Record<string, string> = {};
      attrs.set(id, state);
      return new Proxy({
        id, dataset: {}, hidden: false, textContent: "", disabled: false, inert: false, focused: 0,
        classList: { classes: new Set<string>(), toggle(c: string, on: boolean) { on ? this.classes.add(c) : this.classes.delete(c); }, contains(c: string) { return this.classes.has(c); } },
        addEventListener(name: string, fn: Handler) { (listeners[`${id}:${name}`] ??= []).push(fn); },
        setAttribute(k: string, v: string) { state[k] = v; }, removeAttribute() {}, getAttribute: (k: string) => state[k] ?? "false",
        querySelector: () => labelFor(id), focus() { this.focused++; }, ...extra,
      }, { get: (target: any, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
    };
    const label = { textContent: "Pay now" };
    const labelFor = (id: string) => (id === "pay" ? label : el(`${id}:child`));
    const steps = [el("step1"), el("step2")];
    const nodes: Record<string, any> = {
      "#checkout-error": el("error", { appended: [] as any[], append(this: { appended: any[] }, ...nodes: any[]) { this.appended.push(...nodes); } }), "#pay": el("pay"), "#pay-status": el("status"), "#shipping-options": el("methods"), "#checkout-form": el("form"),
      "#pay-overlay": el("overlay", { hidden: true }), "#pay-overlay-text": el("overlay-text"), "#summary-toggle": el("toggle"), "#summary-body": el("summary", { dataset: {} }),
      "#f-discount": el("discount", { value: "" }),
      "#express": el("express"), "#express-element": el("expressEl"), "#f-email": el("email", { value: "ada@example.com" }),
      // The Shipping row as the server rendered it.
      '[data-row="shipping"]': el("shippingRow", { textContent: "CA$5.00" }),
      // The header's Return to cart link, as the server rendered it from urls.cartUrl.
      ".site-header .back": el("back", { getAttribute: (k: string) => (k === "href" ? "https://shop.example/bag" : null) }),
    };
    const root = el("root", { dataset: { publishableKey: "pk_test_x", clientSecret: "cs_test_1_secret_y", shipping: "0", ...session, analytics: JSON.stringify({ token: "t", currencyCode: "CAD", subtotalPrice: { amount: "1" }, shippingLine: { price: { amount: "0" } }, totalTax: { amount: "0" }, totalPrice: { amount: "1" }, lineItems: [] }) } });
    const doc = {
      cookie: "", getElementById: (id: string) => (id === "checkout-root" ? root : null), querySelector: (s: string) => nodes[s] ?? el(s), querySelectorAll: () => steps,
      addEventListener() {}, dispatchEvent() {}, createElement: (tag: string) => el(`created:${tag}`, { tagName: tag.toUpperCase() }), head: { appendChild() {} },
    };
    // The payment form reports it is ready at once, which also stands the page's 10 s watchdog down.
    const element = () => ({ mount() {}, on(name: string, fn: () => void) { if (name === "ready") fn(); } });
    const actions = {
      getSession: () => ({ canConfirm, total }),
      updateEmail: async () => ({ type: "success" }),
      confirm: async (options: any) => { log.confirms.push(options); return confirm(options); },
    };
    const checkout = { createExpressCheckoutElement: element, createPaymentElement: element, on() {}, loadActions: async () => ({ type: "success", actions }) };
    const win: any = {
      location: { origin: "https://api.example", pathname: "/checkout/tok", search: "?key=SECRET", protocol: "https:", assign: (url: string) => log.assigned.push(url) },
      crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" }, dispatchEvent: (event: any) => { if (event.type === "archway:analytics") log.events.push(event.detail); }, addEventListener() {}, archwayConsent: { analytics: true }, Stripe: () => ({ initCheckoutElementsSdk: () => checkout }),
      CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; } },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { log.statusAsked++; return Response.json({ state: "ready", orderNumber: 1008 }); }) as typeof fetch;
    Object.assign(globalThis, { window: win, document: doc, history: { replaceState() {} }, location: win.location });
    await import(`${new URL("checkout.js", ASSETS).href}?run=${Math.random()}`);
    const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
    await flush();
    const submit = async () => { for (const fn of listeners["form:submit"] ?? []) fn({ preventDefault() {} }); await flush(); };
    return { log, nodes, steps, label, submit, restore: () => { globalThis.fetch = realFetch; } };
  }
  after(() => { for (const k of ["window", "document", "history", "location"]) delete (globalThis as any)[k]; });

  test("Stripe's shipping rate replaces the Shipping row of a payment-mode page, as before", async () => {
    const page = await run(async () => ({ type: "success" }), { sessionId: "cs_test_1" }, true, { total: { amount: "CA$32.00" }, shippingRate: { amount: "CA$12.00" } });
    page.restore();
    assert.equal(page.nodes['[data-row="shipping"]'].textContent, "CA$12.00");
  });

  test("a subscription page keeps the server's Shipping row: its shipping is a line, so Stripe's shipping rate is 0", async () => {
    const page = await run(async () => ({ type: "success" }), { sessionId: "cs_test_1", subscription: "1" }, true, { total: { amount: "CA$25.00" }, shippingRate: { amount: "CA$0.00" } });
    page.restore();
    assert.equal(page.nodes['[data-row="shipping"]'].textContent, "CA$5.00");
  });

  test("a card payment that needs no bank page stays on the page: confirm is told not to redirect, the form stays locked, and the thank-you page opens when the order is there", async () => {
    const page = await run(async () => ({ type: "success" }));
    await page.submit();
    page.restore();
    assert.deepEqual(page.log.confirms.map((o) => o.redirect), ["if_required"]);
    assert.equal(page.nodes["#pay"].getAttribute("aria-busy"), "true", "still busy: nothing unlocks a payment that succeeded");
    assert.equal(page.nodes["#pay"].getAttribute("aria-disabled"), "true");
    assert.equal(page.nodes["#pay"].disabled, false, "the button keeps focus");
    assert.equal(page.label.textContent, "Payment received. Preparing your order…");
    assert.equal(page.nodes["#pay-overlay"].hidden, false);
    assert.equal(page.nodes["#pay-status"].textContent, "Payment received. Preparing your order…", "the live region says it");
    assert.ok(page.steps.every((s) => s.inert === true), "every step of the form is inert");
    assert.equal(page.nodes["#checkout-form"].getAttribute("aria-busy"), "true");
    assert.deepEqual(page.log.assigned, ["/orders/thanks?session_id=cs_test_1"]);
    assert.ok(page.log.statusAsked >= 1);
  });

  test("while the payment is being confirmed the button says so", async () => {
    let release!: (v: unknown) => void;
    const page = await run(() => new Promise((resolve) => { release = resolve; }));
    await page.submit();
    assert.equal(page.label.textContent, "Processing payment…");
    assert.equal(page.nodes["#pay-status"].textContent, "Processing payment…");
    assert.equal(page.nodes["#pay"].focused > 0, true, "focus stays on the button");
    await page.submit(); // a second press does nothing
    assert.equal(page.log.confirms.length, 1);
    release({ type: "error", error: { message: "Your card was declined." } });
    await new Promise((r) => setImmediate(r));
    page.restore();
  });

  test("a refused payment unlocks the form, shows why, and puts focus on the message", async () => {
    const page = await run(async () => ({ type: "error", error: { message: "Your card was declined." } }));
    await page.submit();
    page.restore();
    assert.equal(page.nodes["#checkout-error"].textContent, "Your card was declined.");
    assert.equal(page.nodes["#checkout-error"].focused, 1);
    assert.equal(page.nodes["#pay"].getAttribute("aria-busy"), "false");
    assert.equal(page.label.textContent, "Pay now");
    assert.ok(page.steps.every((s) => s.inert === false));
    assert.equal(page.nodes["#pay-overlay"].hidden, true);
    assert.deepEqual(page.log.assigned, []);
  });

  test("a session Stripe no longer has: the banner says so and offers Return to cart (urls.cartUrl) and Start a fresh checkout (this page again)", async () => {
    const stale = "The checkout session is no longer active, please try again.";
    const page = await run(async () => ({ type: "error", error: { message: stale } }));
    await page.submit();
    page.restore();
    const banner = page.nodes["#checkout-error"];
    assert.equal(banner.textContent, stale);
    const links = banner.appended.filter((n: any) => n?.tagName === "A").map((a: any) => ({ href: a.href, text: a.textContent, className: a.className }));
    assert.deepEqual(links, [
      { href: "https://shop.example/bag", text: "Return to cart", className: "recover" },
      { href: "/checkout/tok?key=SECRET", text: "Start a fresh checkout", className: "recover" },
    ]);
    assert.equal(banner.focused, 1);
  });

  test("any other refusal shows no recovery links", async () => {
    const page = await run(async () => ({ type: "error", error: { message: "Your card was declined." } }));
    await page.submit();
    page.restore();
    assert.deepEqual(page.nodes["#checkout-error"].appended, []);
  });

  test("Pay with a payment form Stripe calls incomplete still asks Stripe, which marks its own fields; the message shows, the form unlocks, and no payment_info_submitted is counted", async () => {
    const page = await run(async () => ({ type: "error", error: { message: "Your postal code is incomplete." } }), { sessionId: "cs_test_1" }, false);
    await page.submit();
    page.restore();
    assert.equal(page.log.confirms.length, 1, "Pay is not a silent no-op");
    assert.equal(page.nodes["#checkout-error"].textContent, "Your postal code is incomplete.");
    assert.equal(page.nodes["#pay"].getAttribute("aria-busy"), "false");
    assert.ok(!page.log.events.some((e) => e.name === "payment_info_submitted"));
  });

  test("a throw from Stripe unlocks the form the same way", async () => {
    const page = await run(async () => { throw new Error("network down"); });
    await page.submit();
    page.restore();
    assert.equal(page.nodes["#checkout-error"].textContent, "network down");
    assert.ok(page.steps.every((s) => s.inert === false));
  });

  test("a confirmation error without a reason leaves the payment outcome open", async () => {
    const page = await run(async () => { throw new Error(); });
    await page.submit();
    page.restore();
    assert.equal(page.nodes["#checkout-error"].textContent, "We could not confirm your payment. Check your payment status before trying again.");
  });

  test("without a session id on the page it keeps Stripe's own redirect", async () => {
    const page = await run(async () => ({ type: "success" }), {});
    await page.submit();
    page.restore();
    assert.deepEqual(page.log.confirms.map((o) => o.redirect), [undefined]);
    assert.deepEqual(page.log.assigned, []);
  });
});
