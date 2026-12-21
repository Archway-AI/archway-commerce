// Phase P1: Stripe's wallets (Apple Pay, Google Pay, Link, PayPal, Amazon Pay) and local payment methods (Klarna, iDEAL, SEPA Direct Debit,
// Bancontact, Pix and the rest) through Archway's checkout. The session asks for Stripe's dynamic payment methods, optionally through the shop's
// payment method configuration; a delayed method (SEPA, Pix, a bank debit) makes a pending order that the async events settle or cancel; a redirect
// method that comes back before its webhook is recovered without being called paid early; and the thank-you page names what the shopper paid with.
// Real Postgres, the Stripe test double and signed webhook events, as the other checkout suites.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders, outbox, paymentTransactions, shops, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { expandSettings } from "../shop/settings.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { checkoutDepsFor } from "./config.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { describePaymentMethod } from "./payment-method.ts";
import { sessionParams } from "./start.ts";
import { fixture } from "./checkout-page-test-support.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const PMC = "pmc_1QaBcDeFgHiJkLmN";
const DEPS = { checkoutOrigin: "https://shop.example", storefrontUrl: "https://shop.example", cartUrl: "https://shop.example/cart", checkoutUi: "elements" as const, tag: { env: "test", host: "archway.test" } };

describe("the Checkout Session asks for Stripe's dynamic payment methods", () => {
  for (const mode of ["payment", "subscription"] as const) {
    test(`${mode} mode: no fixed list of method types, so Stripe offers every method the account turns on that fits the session; Adaptive Pricing stays off`, () => {
      const params = sessionParams(fixture(mode), DEPS, undefined);
      assert.equal(params.mode, mode);
      assert.equal(params.allowed_payment_method_types, undefined, "never a fixed list such as ['card']: Stripe leaves out a one-time method (Pix, Klarna) on a subscription");
      assert.equal(params.excluded_payment_method_types, undefined);
      assert.equal(params.payment_method_configuration, undefined, "the account's default configuration while the shop names none");
      assert.deepEqual(params.adaptive_pricing, { enabled: false }, "the charge currency is the cart's, which the order, tax and refunds are recorded in");
      assert.equal(params.line_items?.[0]?.price_data?.currency, "cad");
    });

    test(`${mode} mode: the shop's payment method configuration is the session's, and Stripe's double accepts its pmc_ id shape`, async () => {
      const params = sessionParams(fixture(mode), { ...DEPS, paymentMethodConfiguration: PMC }, undefined);
      assert.equal(params.payment_method_configuration, PMC);
      assert.equal(params.allowed_payment_method_types, undefined);
      const made = await new FakeStripe().createSession(params, `pmc-${mode}`);
      assert.ok(made.client_secret);
    });
  }

  // FakeStripe checks only the pmc_ id shape. It cannot know whether a configuration exists in a live (or test) Stripe account.
  test("Stripe's double refuses a payment method configuration id that is not pmc_-shaped", async () => {
    const stripe = new FakeStripe();
    const params = sessionParams(fixture("payment"), { ...DEPS, paymentMethodConfiguration: PMC }, undefined);
    await assert.rejects(stripe.createSession({ ...params, payment_method_configuration: "cfg_123" }, "shape"), /No such payment method configuration/);
  });

  test("a redirect method comes back to the thank-you page on the checkout origin: return_url in elements mode, success_url when hosted", () => {
    const elements = sessionParams(fixture("payment"), DEPS, undefined);
    assert.equal(elements.ui_mode, "elements");
    assert.equal(elements.return_url, "https://shop.example/orders/thanks?session_id={CHECKOUT_SESSION_ID}");
    assert.equal(elements.success_url, undefined);
    const hosted = sessionParams(fixture("payment"), { ...DEPS, checkoutUi: "hosted" }, undefined);
    assert.equal(hosted.success_url, "https://shop.example/orders/thanks?session_id={CHECKOUT_SESSION_ID}");
    assert.equal(hosted.return_url, undefined);
  });

  test("the setting reaches the checkout from the shop's settings; a value that is no pmc_ id is not used", () => {
    const depsOf = (values: Record<string, string>) => { const settings = expandSettings(values); return checkoutDepsFor({}, settings, paymentsFromSettings(settings, {})); };
    assert.equal(depsOf({ "stripe.paymentMethodConfiguration": PMC }).paymentMethodConfiguration, PMC);
    assert.equal(depsOf({}).paymentMethodConfiguration, undefined);
    for (const bad of ["pmc_", "pm_123", "pmc_12 34", " pmc_123", "pmc_123;drop"]) {
      assert.equal(depsOf({ "stripe.paymentMethodConfiguration": bad }).paymentMethodConfiguration, undefined, bad);
    }
  });
});

describe("what the thank-you page says the shopper paid with", () => {
  test("a card paid through a wallet names the wallet and the card; a card alone reads as before", () => {
    assert.equal(describePaymentMethod({ type: "card", brand: "visa", last4: "4242" }), "Visa ending in 4242");
    assert.equal(describePaymentMethod({ type: "card", brand: "visa", last4: "4242", wallet: "apple_pay" }), "Apple Pay (Visa ending in 4242)");
    assert.equal(describePaymentMethod({ type: "card", brand: "mastercard", last4: "4444", wallet: "google_pay" }), "Google Pay (Mastercard ending in 4444)");
    assert.equal(describePaymentMethod({ type: "card", brand: "visa", last4: "4242", wallet: "link" }), "Link (Visa ending in 4242)");
    assert.equal(describePaymentMethod({ type: "card", brand: "amex", last4: "0005", wallet: "samsung_pay" }), "Samsung Pay (American Express ending in 0005)");
    assert.equal(describePaymentMethod({ type: "card", brand: "visa", last4: "4242", wallet: "some_new_wallet" }), "Some new wallet (Visa ending in 4242)");
  });

  test("each local method by the name its brand writes; a bank debit with the account's last four", () => {
    const names: [string, string][] = [
      ["pix", "Pix"], ["ideal", "iDEAL"], ["sepa_debit", "SEPA Direct Debit"], ["bancontact", "Bancontact"], ["klarna", "Klarna"], ["paypal", "PayPal"],
      ["link", "Link"], ["afterpay_clearpay", "Afterpay"], ["affirm", "Affirm"], ["cashapp", "Cash App Pay"], ["us_bank_account", "US bank account"],
      ["acss_debit", "Pre-authorized debit"], ["bacs_debit", "Bacs Direct Debit"], ["au_becs_debit", "BECS Direct Debit"], ["eps", "EPS"], ["p24", "Przelewy24"],
      ["blik", "BLIK"], ["multibanco", "Multibanco"], ["alipay", "Alipay"], ["wechat_pay", "WeChat Pay"], ["amazon_pay", "Amazon Pay"], ["mobilepay", "MobilePay"],
      ["twint", "TWINT"], ["revolut_pay", "Revolut Pay"], ["swish", "Swish"], ["promptpay", "PromptPay"], ["grabpay", "GrabPay"], ["paynow", "PayNow"],
      ["fpx", "FPX"], ["konbini", "Konbini"], ["boleto", "Boleto"], ["oxxo", "OXXO"], ["zip", "Zip"],
    ];
    for (const [type, name] of names) assert.equal(describePaymentMethod({ type }), name, type);
    assert.equal(describePaymentMethod({ type: "sepa_debit", last4: "3000" }), "SEPA Direct Debit ending in 3000");
    assert.equal(describePaymentMethod({ type: "us_bank_account", last4: "6789" }), "US bank account ending in 6789");
    assert.equal(describePaymentMethod({ type: "some_new_method" }), "Some new method");
  });
});

describe("wallets and local methods end to end", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  const quiet = setLogSink(() => {});
  before(async () => {
    t = await testDatabase("stripe_apms");
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe, { paymentMethodConfiguration: PMC }));
  });
  after(async () => { quiet(); await t?.drop(); });

  /** A shop that sells in `currency`, with plenty of stock: a market-currency shop is one whose catalogue and carts are priced in it. */
  const shopIn = async (currency: string) => {
    const shop = await seedShop(t.db, { stockB: 100 });
    await t.db.update(shops).set({ currency }).where(eq(shops.orgId, shop.orgId));
    await t.db.update(variants).set({ currency }).where(eq(variants.orgId, shop.orgId));
    return shop;
  };
  type Started = Awaited<ReturnType<typeof beginCheckout>>;
  let n = 0;
  const start = (shop: Shop) => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
  const session = (shop: Shop, c: Started, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), currency: c.checkout.currency.toLowerCase(), ...over });
  const event = (type: string, shop: Shop, c: Started, over: Partial<Parameters<typeof sessionObject>[0]> = {}) => stripeEvent(type, session(shop, c, over));
  /** `charge.succeeded` for the order's payment intent, paid with `details` (Stripe's payment_method_details). */
  const charge = (shop: Shop, pi: string, details: object, currency: string) =>
    stripeEvent("charge.succeeded", { ...chargeObject({ id: `ch_${pi}`, paymentIntent: pi, amountRefunded: 0, orgId: shop.orgId, currency: currency.toLowerCase() }), status: "succeeded", payment_method_details: details });
  const orderOf = async (shop: Shop, c: Started) => (await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id))))[0];
  const topics = async (shop: Shop) => (await t.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, shop.orgId))).map((r) => r.topic);
  const paymentEvent = async (shop: Shop, topic: string) => {
    const rows = await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, topic)));
    assert.equal(rows.length, 1);
    return rows[0].payload as Record<string, unknown>;
  };
  const status = async (sessionId: string) => (await (await app.request(`/orders/status?session_id=${sessionId}`)).json() as { state: string }).state;
  const thanks = async (sessionId: string) => (await app.request(`/orders/thanks?session_id=${sessionId}`)).text();
  const invariantsHold = async () => { const violations = await checkInvariants(t.pool); return formatViolations(violations); };

  test("the real checkout route sends the shop's payment method configuration to Stripe", async () => {
    const shop = await shopIn("CAD");
    const c = await start(shop);
    assert.equal(c.session.params.payment_method_configuration, PMC);
    assert.equal(c.session.params.allowed_payment_method_types, undefined);
  });

  // EUR for iDEAL, SEPA and Bancontact; BRL for Pix; USD for the wallets and Klarna. Each is paid in the cart's currency, minor unit for minor unit.
  const PAID: { currency: string; label: string; details: object }[] = [
    { currency: "USD", label: "Apple Pay (Visa ending in 4242)", details: { type: "card", card: { brand: "visa", last4: "4242", wallet: { type: "apple_pay", apple_pay: {} } } } },
    { currency: "USD", label: "Google Pay (Mastercard ending in 4444)", details: { type: "card", card: { brand: "mastercard", last4: "4444", wallet: { type: "google_pay", google_pay: {} } } } },
    { currency: "USD", label: "Link (Visa ending in 4242)", details: { type: "card", card: { brand: "visa", last4: "4242", wallet: { type: "link", link: {} } } } },
    { currency: "USD", label: "Link", details: { type: "link", link: {} } },
    { currency: "USD", label: "Klarna", details: { type: "klarna", klarna: { payment_method_category: "pay_later" } } },
    { currency: "USD", label: "PayPal", details: { type: "paypal", paypal: { payer_email: "ada@example.com" } } },
    { currency: "EUR", label: "iDEAL", details: { type: "ideal", ideal: { bank: "ing" } } },
    { currency: "EUR", label: "Bancontact", details: { type: "bancontact", bancontact: { bank_name: "KBC" } } },
  ];
  for (const paid of PAID) {
    test(`a ${paid.currency} order paid with "${paid.label}" is paid in ${paid.currency} and the thank-you page names the method`, async () => {
      const shop = await shopIn(paid.currency);
      const c = await start(shop);
      assert.equal(c.session.params.line_items?.[0]?.price_data?.currency, paid.currency.toLowerCase());
      const pi = `pi_apms_${++n}`;
      await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentIntent: pi }));
      await deliver(app, shop.orgId, charge(shop, pi, paid.details, paid.currency));
      const order = await orderOf(shop, c);
      assert.deepEqual([order.currency, order.financialStatus, order.capturedMinor, order.attentionReason], [paid.currency, "paid", c.checkout.totalMinor, null]);
      const html = await thanks(c.sessionId);
      const paidEvent = await paymentEvent(shop, "orders/paid");
      assert.equal(paidEvent.async_payment, undefined);
      assert.equal(paidEvent.separate_payment, undefined);
      assert.ok(html.includes(`${paid.label} &middot; `), `${paid.label} on the page`);
      assert.match(html, /Your order is confirmed/);
    });
  }

  test("an asynchronous success arriving before completion still identifies the delayed payment", async () => {
    const shop = await shopIn("EUR");
    const c = await start(shop);
    const paymentIntent = `pi_async_first_${++n}`;
    await deliver(app, shop.orgId, event("checkout.session.async_payment_succeeded", shop, c, { paymentIntent }));
    await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentIntent, paymentStatus: "unpaid" }));
    assert.equal((await paymentEvent(shop, "orders/paid")).async_payment, true);
  });

  // SEPA Direct Debit in euros and Pix in reais: the session completes unpaid and the money comes days (SEPA) or minutes (Pix) later.
  const DELAYED: { currency: string; type: string; label: string; details: object }[] = [
    { currency: "EUR", type: "sepa_debit", label: "SEPA Direct Debit ending in 3000", details: { type: "sepa_debit", sepa_debit: { last4: "3000", bank_code: "37040044", country: "DE" } } },
    { currency: "BRL", type: "pix", label: "Pix", details: { type: "pix", pix: { bank_transaction_id: "E00000000202612181200abcdef" } } },
  ];
  for (const delayed of DELAYED) {
    describe(`${delayed.type} in ${delayed.currency}: a delayed payment`, () => {
      test("completed unpaid: a pending order holds the stock, the pages say processing and never charged, and nothing paid is announced", async () => {
        const shop = await shopIn(delayed.currency);
        const c = await start(shop);
        stripe.complete(c.sessionId, "unpaid");
        assert.equal(await status(c.sessionId), "processing", "before the webhook: checkout.js stops waiting and the thank-you page takes over");
        await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentStatus: "unpaid", paymentIntent: `pi_${delayed.type}_pending` }));
        const order = await orderOf(shop, c);
        assert.deepEqual([order.currency, order.financialStatus, order.capturedMinor], [delayed.currency, "pending", 0n]);
        assert.deepEqual([(await levelOf(t.db, shop.orgId, shop.B.id)).committed, (await levelOf(t.db, shop.orgId, shop.B.id)).reserved], [2, 0], "the stock is the order's");
        assert.equal(await status(c.sessionId), "ready");
        const html = await thanks(c.sessionId);
        assert.match(html, /Your payment is processing/);
        assert.match(html, /your bank has not confirmed it yet/);
        assert.ok(!/was charged/.test(html), "nothing is said to be charged");
        assert.ok(!(await topics(shop)).includes("orders/paid"), "no orders/paid while the bank has not confirmed");
        const sales = await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.status, "succeeded")));
        assert.deepEqual(sales, [], "no money is recorded as taken");
      });

      test("async_payment_succeeded: the order is paid in its currency once, orders/paid is queued once, and the page names the method", async () => {
        const shop = await shopIn(delayed.currency);
        const c = await start(shop);
        const pi = `pi_${delayed.type}_${++n}`;
        await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentStatus: "unpaid", paymentIntent: pi }));
        const settled = event("checkout.session.async_payment_succeeded", shop, c, { paymentIntent: pi });
        await deliver(app, shop.orgId, settled);
        await deliver(app, shop.orgId, settled); // Stripe's retry
        await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", settled.data.object)); // a second, distinct event
        await deliver(app, shop.orgId, charge(shop, pi, delayed.details, delayed.currency));
        const order = await orderOf(shop, c);
        assert.deepEqual([order.currency, order.financialStatus, order.capturedMinor, order.holdReason], [delayed.currency, "paid", c.checkout.totalMinor, null]);
        const txs = await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
        assert.deepEqual(txs.map((x) => [x.status, x.currency]).sort(), [["pending", delayed.currency], ["succeeded", delayed.currency]]);
        assert.deepEqual(txs.filter((x) => x.status === "succeeded").map((x) => x.amountMinor), [c.checkout.totalMinor]);
        assert.equal((await paymentEvent(shop, "orders/paid")).async_payment, true);
        const html = await thanks(c.sessionId);
        assert.match(html, /Your order is confirmed/);
        assert.ok(html.includes(`${delayed.label} &middot; `), `${delayed.label} on the page`);
      });

      test("async_payment_failed: the order is cancelled, the stock goes back, nothing paid is announced, and a redelivery changes nothing", async () => {
        const shop = await shopIn(delayed.currency);
        const c = await start(shop);
        await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentStatus: "unpaid", paymentIntent: `pi_${delayed.type}_failed_${++n}` }));
        const failed = event("checkout.session.async_payment_failed", shop, c, { paymentStatus: "unpaid", paymentIntent: `pi_${delayed.type}_failed_${n}` });
        await deliver(app, shop.orgId, failed);
        await deliver(app, shop.orgId, failed);
        await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", failed.data.object));
        const order = await orderOf(shop, c);
        assert.deepEqual([order.financialStatus, order.status, order.capturedMinor], ["voided", "cancelled", 0n]);
        const level = await levelOf(t.db, shop.orgId, shop.B.id);
        assert.deepEqual([level.committed, level.reserved, level.onHand], [0, 0, 100]);
        assert.ok(!(await topics(shop)).includes("orders/paid"));
        const html = await thanks(c.sessionId);
        assert.equal((await paymentEvent(shop, "orders/cancelled")).async_payment_failed, true);
        assert.match(html, /Payment was not completed/);
        assert.match(html, /you have not been charged/);
      });
    });
  }

  test("acceptance counts a failed Stripe sale once and keeps separate declines on the same intent", async () => {
    const shop = await shopIn("EUR");
    const c = await start(shop);
    const paymentIntent = `pi_acceptance_${++n}`;
    const pending = { paymentStatus: "unpaid" as const, paymentIntent };
    const failures = async () => (await t.pool.query(
      "select sum(failed_attempts) from base.cm__payment_acceptance_v where org_id = $1", [shop.orgId],
    )).rows[0].sum;
    await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, pending));
    await deliver(app, shop.orgId, event("checkout.session.async_payment_failed", shop, c, pending));
    assert.equal(await failures(), "1");
    for (const count of ["1", "2"]) {
      const failed = stripeEvent("payment_intent.payment_failed", {
        id: paymentIntent, object: "payment_intent", status: "requires_payment_method",
        metadata: session(shop, c, pending).metadata, amount: Number(c.checkout.totalMinor), currency: "eur",
        last_payment_error: { code: "card_declined" },
      });
      assert.equal((await deliver(app, shop.orgId, failed)).status, 200);
      assert.equal(await failures(), count);
    }
  });

  test("a redirect method back before its webhook: complete and unpaid is processing, never paid early; complete and paid is recovered once", async () => {
    const shop = await shopIn("EUR");
    const c = await start(shop);
    stripe.complete(c.sessionId, "unpaid");
    assert.equal(await status(c.sessionId), "processing");
    assert.equal(await orderOf(shop, c), undefined, "no order is made from an unpaid session");
    stripe.complete(c.sessionId, "paid");
    assert.equal(await status(c.sessionId), "paid", "the webhook is on its way");
    await deliver(app, shop.orgId, event("checkout.session.completed", shop, c, { paymentIntent: `pi_redirect_${++n}` }));
    assert.equal(await status(c.sessionId), "ready");
    assert.equal((await orderOf(shop, c)).financialStatus, "paid");
  });

  test("every order this suite made, in every currency, leaves the stock and money invariants as they were", async () => {
    assert.equal(await invariantsHold(), "");
  });
});
