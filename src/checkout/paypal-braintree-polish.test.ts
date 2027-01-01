import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { describe, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkouts, orders, paymentAccounts, providerEvents, shops, variants } from "../db/schema.ts";
import { withOrg } from "../db/org-scope.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { paymentGatewayRegistry, paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { walletCheckout } from "./braintree.ts";
import { checkoutDepsFor } from "./config.ts";
import { describePaymentMethod, orderPaymentMethod } from "./payment-method.ts";
import { CheckoutRefused } from "./start.ts";
import { fakeDeps, FakeStripe, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

const ASSETS = new URL("./assets/", import.meta.url);
const SECRET = "e5-polish-status-link-secret-0123456789abcdef";

function extractAttr(html: string, name: string): string {
  const m = new RegExp(`data-${name}="([^"]+)"`).exec(html);
  assert.ok(m, `missing data-${name}`);
  return m[1];
}

function cookieFor(res: Response, cartId: string): string {
  const found = res.headers.getSetCookie().find(c => c.startsWith(`cm_checkout_done_${cartId}=`));
  assert.ok(found, `expected cm_checkout_done_${cartId} cookie`);
  return found.split(";")[0];
}

describe("Braintree adapter UX: declines, manual capture PayPal intent, Hosted Fields a11y", () => {
  class StubEl {
    tag: string;
    id = "";
    className = "";
    textContent = "";
    disabled = false;
    hidden = false;
    attrs: Record<string, string> = {};
    children: unknown[] = [];
    constructor(tag = "div") { this.tag = tag; }
    setAttribute(k: string, v: string) { this.attrs[k] = v; }
    addEventListener() {}
    append(...nodes: unknown[]) { this.children.push(...nodes); }
    prepend(...nodes: unknown[]) { this.children.unshift(...nodes); }
    replaceChildren() { this.children = []; }
  }

  async function mountBraintree(t: TestContext, opts: {
    grantIntent?: "capture" | "authorize";
    confirmResponse?: () => Response;
  } = {}) {
    const { createAdapter } = await import(new URL("providers/braintree.js", ASSETS).href);
    const payment = new StubEl("div");
    const express = new StubEl("div");
    const pay = new StubEl("button");
    const form = { requestSubmit() {} };
    const elements: Record<string, unknown> = {
      "#pay": pay, "#checkout-form": form, "#payment-element": payment, "#express-element": express,
    };
    const cspNonce = "nonce_value_for_testing_123456";
    const root = {
      querySelector: (s: string) => elements[s],
      dataset: {
        amount: "25.00", currency: "USD", revision: "bt_sess_1.1", cspNonce, sessionId: "bt_sess_1",
        providerConfig: JSON.stringify({
          provider: "braintree", methods: ["card", "paypal"], handle: "a".repeat(64),
          grantPath: "/checkouts/cn/cart/grant",
        }),
      },
    };
    const sdkCalls: { loadPayPalSDK?: object; createPayment?: object } = {};
    let createOrderFn!: () => void;
    const sdk = {
      client: { create: () => ({ teardown() {} }) },
      hostedFields: { create: () => ({ tokenize: async () => ({ nonce: "card-nonce" }) }) },
      paypalCheckout: {
        create: () => ({
          loadPayPalSDK(args: object) { sdkCalls.loadPayPalSDK = args; },
          createPayment(args: object) { sdkCalls.createPayment = args; },
          async tokenizePayment() { return { nonce: "pp-nonce" }; },
        }),
      },
    };
    const paypal = {
      FUNDING: { PAYPAL: "paypal" },
      Buttons(args: { createOrder: () => void }) {
        createOrderFn = args.createOrder;
        return { isEligible: () => true, render() {} };
      },
    };
    const saved = Object.getOwnPropertyDescriptors(globalThis);
    t.after(() => {
      for (const key of ["location", "window", "document"]) {
        if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    });
    Object.assign(globalThis, {
      location: { search: "?key=cartKey" },
      window: { braintree: sdk, paypal },
      document: { createElement: (tag: string) => new StubEl(tag) },
    });
    const request = async (path: string) => {
      if (path.endsWith("/grant")) {
        return Response.json({
          provider: "braintree", revision: "bt_sess_1.1", clientToken: "tok", merchantAccountId: "mid",
          ...(opts.grantIntent ? { intent: opts.grantIntent } : {}),
        });
      }
      return opts.confirmResponse ? opts.confirmResponse() : Response.json({ state: "pending" });
    };
    const adapter = createAdapter({ root, request, loader: async () => {}, loadError: "load-failed" });
    await adapter.ready();
    await adapter.mount();
    await adapter.updateEmail("buyer@example.com");
    return { adapter, payment, sdkCalls, createOrderFn };
  }

  test("card decline (402 or code=payment_declined) surfaces decline error without STALE_SESSION; 409 stale still surfaces STALE_SESSION", async t => {
    const declined402 = await mountBraintree(t, {
      confirmResponse: () => Response.json({ code: "payment_declined", error: "Your payment was declined. Try another payment method." }, { status: 402 }),
    });
    await assert.rejects(declined402.adapter.confirm(), (err: Error) => {
      assert.equal(err.message, "Your payment was declined. Try another payment method.");
      assert.doesNotMatch(err.message, /checkout session is no longer active/i);
      return true;
    });

    const declinedStructured = await mountBraintree(t, {
      confirmResponse: () => Response.json({ code: "payment_declined", error: "Card declined by bank." }, { status: 409 }),
    });
    await assert.rejects(declinedStructured.adapter.confirm(), (err: Error) => {
      assert.equal(err.message, "Card declined by bank.");
      assert.doesNotMatch(err.message, /checkout session is no longer active/i);
      return true;
    });

    const stale409 = await mountBraintree(t, {
      confirmResponse: () => Response.json({ error: "Checkout no longer active" }, { status: 409 }),
    });
    await assert.rejects(stale409.adapter.confirm(), /checkout session is no longer active/i);
  });

  test("manual capture grant passes intent='authorize' to Braintree PayPal SDK and createPayment", async t => {
    const { sdkCalls, createOrderFn } = await mountBraintree(t, { grantIntent: "authorize" });
    createOrderFn();
    assert.deepEqual(sdkCalls.loadPayPalSDK, {
      intent: "authorize", currency: "USD", dataAttributes: { "csp-nonce": "nonce_value_for_testing_123456" },
    });
    assert.deepEqual(sdkCalls.createPayment, {
      flow: "checkout", amount: "25.00", currency: "USD", intent: "authorize",
    });
  });

  test("Hosted Fields wrap each input slot in .field with an accessible <label>", async t => {
    const { payment } = await mountBraintree(t);
    assert.equal(payment.children.length, 3);
    for (const [index, [name, text]] of ([["number", "Card number"], ["expirationDate", "Expiration date"], ["cvv", "Security code"]] as const).entries()) {
      const wrapper = payment.children[index] as StubEl;
      assert.equal(wrapper.tag, "div");
      assert.equal(wrapper.className, "field");
      assert.equal(wrapper.children.length, 2);
      const label = wrapper.children[0] as StubEl;
      const slot = wrapper.children[1] as StubEl;
      assert.equal(label.tag, "label");
      assert.equal(label.textContent, text);
      assert.equal(label.attrs.for, `bt-field-${name}`);
      assert.equal(slot.tag, "div");
      assert.equal(slot.id, `bt-field-${name}`);
      assert.equal(slot.className, "hosted-field");
      assert.equal(slot.attrs["aria-labelledby"], `bt-label-${name}`);
    }
  });
});

describe("PayPal adapter UX: validation reset, confirm failure reset, and onCancel", () => {
  test("onApprove resets when validation blocks submit or confirm fails, and onCancel resets cleanly", async t => {
    const { createAdapter } = await import(new URL("providers/paypal.js", ASSETS).href);
    const grantPath = "/checkouts/cn/cart/grant", sessionId = "ORDER_PP_1", revision = sessionId + ".1";
    const cspNonce = "n".repeat(32), provider = "paypal", handle = "b".repeat(64);
    let emailValid = false;
    let ariaBusy = "false";
    let submits = 0;
    const errors: string[] = [];
    const listeners = new Map<string, Set<() => void>>();
    const form = {
      dataset: {} as Record<string, string>,
      requestSubmit() { submits++; },
      checkValidity() { return emailValid; },
      querySelector(selector: string) { return selector === '[aria-invalid="true"]' && !emailValid ? {} : null; },
      getAttribute(name: string) { return name === "aria-busy" ? ariaBusy : null; },
      addEventListener(name: string, fn: () => void) {
        let set = listeners.get(name);
        if (!set) listeners.set(name, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(name: string, fn: () => void) { listeners.get(name)?.delete(fn); },
      dispatchEvent(ev: { type: string }) { for (const fn of listeners.get(ev.type) ?? []) fn(); },
    };
    const pay = { hidden: false, disabled: false, form };
    const payment = { replaceChildren() {}, appendChild() {} };
    const root = {
      dataset: { revision, sessionId, cspNonce, providerConfig: JSON.stringify({ provider, grantPath, handle, live: false }) },
      querySelector: (selector: string) => selector === "#pay" ? pay : payment,
    };
    type ButtonConfig = {
      fundingSource: string;
      createOrder(): string;
      onApprove(data: { orderID: string }): void;
      onCancel?(): void;
      onError?(): void;
    };
    const rendered: ButtonConfig[] = [];
    const paypal = {
      Buttons(options: ButtonConfig) {
        return { isEligible: () => true, render() { rendered.push(options); }, close() {} };
      },
    };
    const doc = {
      createElement() { return { setAttribute() {} }; },
      head: { appendChild(script: { onload(): void }) { script.onload(); } },
    };
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    t.after(() => {
      for (const key of ["window", "document", "location"]) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    });
    Object.assign(globalThis, { document: doc, window: { paypal }, location: { search: "?key=cartkey" } });

    let confirmCount = 0;
    const request = async (path: string) => {
      if (path === grantPath) {
        return Response.json({
          provider, revision, live: false, currency: "USD", clientId: "platform",
          funding: ["paypal"], intent: "capture",
        });
      }
      confirmCount++;
      if (confirmCount === 1) {
        return Response.json({ code: "payment_declined", error: "Your payment was declined. Try another payment method." }, { status: 402 });
      }
      if (confirmCount === 2) {
        return Response.json({ error: "Checkout no longer active" }, { status: 409 });
      }
      return Response.json({ state: "pending" });
    };

    const adapter = createAdapter({ root, request, loadError: "failed", hooks: { showError: (msg: string) => errors.push(msg) } });
    await adapter.ready();
    await adapter.mount();
    assert.equal(pay.hidden, true);
    const button = rendered[0];
    assert.equal(typeof button.onCancel, "function", "PayPal Buttons config must register onCancel");

    // 1. Form/email validation blocks submit -> approved resets immediately so buyer is not trapped.
    emailValid = false;
    button.onApprove({ orderID: sessionId });
    assert.equal(submits, 1);
    assert.equal(pay.hidden, true, "pay button stays hidden when validation blocks submit");

    // 2. Async/non-busy blocked submit -> approved resets on next turn.
    emailValid = true;
    ariaBusy = "false";
    button.onApprove({ orderID: sessionId });
    assert.equal(submits, 2);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(pay.hidden, true, "unconfirmed submit resets approval cleanly");

    // 2b. While checkout.js async submit work (e.g. phone save) is in flight, approval stays live until abort or confirm.
    form.dataset.submitting = "1";
    button.onApprove({ orderID: sessionId });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(pay.hidden, false, "async in-flight submit must not prematurely reset PayPal approval");
    delete form.dataset.submitting;
    form.dispatchEvent({ type: "checkout-submit-aborted" });
    assert.equal(pay.hidden, true, "aborted async submit resets PayPal approval cleanly");

    // 3. onCancel resets cleanly and clears errors without throwing.
    ariaBusy = "true";
    button.onApprove({ orderID: sessionId });
    assert.equal(pay.hidden, false);
    button.onCancel!();
    assert.equal(pay.hidden, true);
    assert.equal(errors.at(-1), "");

    // 4. Confirm declines (402) -> surfaces decline error and resets approved so buyer can retry cleanly.
    await adapter.updateEmail("buyer@example.com");
    button.onApprove({ orderID: sessionId });
    await assert.rejects(adapter.confirm(), (err: Error & { declined?: boolean }) => {
      assert.equal(err.message, "Your payment was declined. Try another payment method.");
      assert.equal(err.declined, true);
      assert.doesNotMatch(err.message, /checkout session is no longer active/i);
      return true;
    });
    assert.equal(pay.hidden, true, "failed confirm resets approval state");

    // 4b. Stale 409 confirm rethrows stale session error (not swallowed as generic confirm failure).
    button.onApprove({ orderID: sessionId });
    await assert.rejects(adapter.confirm(), /checkout session is no longer active/i);
    assert.equal(pay.hidden, true, "stale confirm resets approval state");

    // 5. Retry after reset succeeds cleanly without throwing "Invalid PayPal approval".
    button.onApprove({ orderID: sessionId });
    assert.equal(await adapter.confirm(), "pending");
    adapter.destroy();
  });
});

describe("Braintree & PayPal PG18 parity: CSP, manual capture grant, revisit redirect, thank-you method, pending reconciliation, taxMode guard", () => {
  async function braintreeWorld(t: TestContext, opts: { captureMethod?: "automatic" | "manual" } = {}) {
    const { db, drop } = await testDatabase("e5bt");
    t.after(drop);
    const shop = await seedShop(db);
    const { orgId } = shop;
    const credentials = {
      merchantId: "e5_bt_merchant", merchantAccountId: "e5_bt_cad",
      privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const,
    };
    const account = await registerPaymentAccount(db, orgId, {
      paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true,
    });
    const child = await registerMerchantAccount(db, orgId, {
      providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD",
    });
    await db.update(shops).set({
      defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id,
      captureMethod: opts.captureMethod ?? "automatic",
    }).where(eq(shops.orgId, orgId));
    const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
    const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
    const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
    const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
    const deps = {
      ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])),
      paymentsShop: orgId, statusLinkSecret: SECRET,
    };
    const app = testApp(db, deps);
    return { db, shop, orgId, route, fake, gateway, deps, app };
  }

  async function paypalWorld(t: TestContext, opts: {
    currency?: "USD" | "CAD";
    captureMethod?: "automatic" | "manual";
    paypalWallets?: ("paypal" | "venmo")[];
  } = {}) {
    const { db, drop } = await testDatabase("e5pp");
    t.after(drop);
    const currency = opts.currency ?? "USD";
    const shop = await seedShop(db);
    const { orgId } = shop;
    if (currency === "USD") {
      await db.update(shops).set({ country: "US", currency: "USD" }).where(eq(shops.orgId, orgId));
      await db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
    }
    const merchantId = "E5MERCHANT" + currency;
    const [account] = await db.insert(paymentAccounts).values({
      orgId, id: randomUUIDv7(), paymentProvider: "paypal",
      merchantRef: merchantId, authMode: "oauth_partner", live: false, accepting: true, chargesEnabled: true,
    }).returning();
    const child = await withOrg(orgId, () => registerMerchantAccount(db, orgId, {
      providerAccountId: account.id, externalRef: merchantId, currency,
    }));
    await db.update(shops).set({
      defaultPaymentProvider: "paypal", defaultPaymentAccountId: account.id,
      captureMethod: opts.captureMethod ?? "automatic",
    }).where(eq(shops.orgId, orgId));
    const route = { paymentProvider: "paypal" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
    const fake = new FakePayPal();
    const clientId = "platform";
    const gateway = createPayPalGateway(route, new PayPalClient({
      clientId, merchantId, bnCode: "BN", clientSecret: "test-only", fetch: fake.fetch,
    }), { db });
    const deps = fakeDeps(new FakeStripe(), {
      paymentsShop: orgId, statusLinkSecret: SECRET, paypalPrimary: true,
      paypal: { accountId: account.id, clientId, live: false },
      ...(opts.paypalWallets ? { paypalWallets: opts.paypalWallets } : {}),
      registry: id => paymentGatewayRegistry(id, [gateway]),
    });
    const app = testApp(db, deps);
    const ctxShop = currency === "USD" ? { ...shop, ctx: { ...shop.ctx, country: "US" } } : shop;
    return { db, shop: ctxShop, orgId, route, fake, gateway, deps, app };
  }

  test("Braintree manual-capture grant emits intent='authorize', revisit redirects to checkout_handle thanks, and thank-you renders payment method label", async t => {
    const { db, shop, orgId, route, fake, deps, app } = await braintreeWorld(t, { captureMethod: "manual" });
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const pageRes = await app.request(`${path}?key=${cart.key}`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    const sessionId = extractAttr(html, "session-id");
    const revision = extractAttr(html, "revision");
    const { handle } = JSON.parse(extractAttr(html, "provider-config").replaceAll("&quot;", '"')) as { handle: string };

    // Unsubmitted open Braintree checkout must report "unknown" (not falsely "processing") and not mint done cookie.
    const unsubmitted = await app.request(`/orders/status?checkout_handle=${handle}`);
    assert.equal(unsubmitted.status, 200);
    assert.deepEqual(await unsubmitted.json(), { state: "unknown" });
    const preThanks = await app.request(`/orders/thanks?checkout_handle=${handle}`);
    assert.equal(preThanks.headers.getSetCookie().find(c => c.startsWith(`cm_checkout_done_${cart.id}=`)), undefined);

    // Manual-capture grant emits intent: "authorize".
    const grantRes = await app.request(`${path}/grant`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId, revision }),
    });
    assert.equal(grantRes.status, 200);
    assert.equal((await grantRes.json() as { intent?: string }).intent, "authorize");

    // Confirm and verify Thank-You shows "Braintree" for manual-capture authorized order.
    const confirmRes = await app.request(`${path}/confirm`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId, revision, email: "buyer@example.org", nonce: fake.nonce("card") }),
    });
    assert.equal(confirmRes.status, 200);
    const thanksRes = await app.request(`/orders/thanks?checkout_handle=${handle}`);
    assert.equal(thanksRes.status, 200);
    const thanksHtml = await thanksRes.text();
    assert.match(thanksHtml, /<dt>Payment method<\/dt><dd>Braintree<\/dd>/);

    // Revisit checkout link (with and without wallet_return) with done cookie redirects cleanly to /orders/thanks?checkout_handle=...
    const cookie = cookieFor(thanksRes, cart.id);
    for (const url of [`${path}?key=${cart.key}`, `${path}?key=${cart.key}&wallet_return=${handle}`]) {
      const revisit = await app.request(url, { headers: { cookie } });
      assert.equal(revisit.status, 303, url);
      assert.equal(revisit.headers.get("location"), `${deps.checkoutOrigin}/orders/thanks?checkout_handle=${handle}`);
    }
    // Without done cookie, revisit refuses 409 without leaking handle.
    const noCookie = await app.request(`${path}?key=${cart.key}`);
    assert.equal(noCookie.status, 409);
    assert.doesNotMatch(await noCookie.text(), new RegExp(handle));

    // orderPaymentMethod resolves Braintree for orders with a providerPaymentId.
    const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.equal(describePaymentMethod((await orderPaymentMethod(db, undefined, order))!), "Braintree");
  });

  test("Braintree pending status reconciles lost-response sales and delayed settlement_pending transitions via /orders/status", async t => {
    const { db, shop, fake, app } = await braintreeWorld(t);
    // Scenario 1: lost response on confirm -> /orders/status reconciles via findOperation and transitions to ready.
    const cart1 = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "lost@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const p1 = `/checkouts/cn/${cart1.token}`;
    const h1Html = await (await app.request(`${p1}?key=${cart1.key}`)).text();
    const h1 = (JSON.parse(extractAttr(h1Html, "provider-config").replaceAll("&quot;", '"')) as { handle: string }).handle;
    fake.loseNextResponse = true;
    const lostConfirm = await app.request(`${p1}/confirm`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart1.key, sessionId: extractAttr(h1Html, "session-id"), revision: extractAttr(h1Html, "revision"), email: "lost@example.org", nonce: fake.nonce("card") }),
    });
    assert.equal(lostConfirm.status, 200);
    // Order not yet created because response was lost.
    assert.equal((await db.select().from(orders)).length, 0);
    const reconciled = await app.request(`/orders/status?checkout_handle=${h1}`);
    assert.equal(reconciled.status, 200);
    const reconciledBody = await reconciled.json() as { state: string; orderNumber?: number };
    assert.equal(reconciledBody.state, "ready");
    assert.ok(Number.isInteger(reconciledBody.orderNumber));

    // Scenario 2: settlement_pending -> reports processing while pending, then ready once settled.
    const origSale = fake.transaction.sale;
    fake.transaction.sale = async params => {
      const res = await origSale(params);
      fake.transactions.get(res.transaction!.id)!.status = res.transaction!.status = "settlement_pending";
      return res;
    };
    const cart2 = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "delay@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const p2 = `/checkouts/cn/${cart2.token}`;
    const h2Html = await (await app.request(`${p2}?key=${cart2.key}`)).text();
    const h2 = (JSON.parse(extractAttr(h2Html, "provider-config").replaceAll("&quot;", '"')) as { handle: string }).handle;
    assert.equal((await app.request(`${p2}/confirm`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart2.key, sessionId: extractAttr(h2Html, "session-id"), revision: extractAttr(h2Html, "revision"), email: "delay@example.org", nonce: fake.nonce("card") }),
    })).status, 200);
    assert.deepEqual(await (await app.request(`/orders/status?checkout_handle=${h2}`)).json(), { state: "processing" });
    const pendingTx = [...fake.transactions.values()].at(-1)!;
    fake.settle(pendingTx.id);
    const settledBody = await (await app.request(`/orders/status?checkout_handle=${h2}`)).json() as { state: string; orderNumber?: number };
    assert.equal(settledBody.state, "ready");
    assert.ok(Number.isInteger(settledBody.orderNumber));
  });

  test("PayPal USD checkout includes Venmo CSP domains, redirects on revisit, shows PayPal on Thank-You, and reconciles lost-response confirm", async t => {
    const { db, shop, fake, deps, app } = await paypalWorld(t, { currency: "USD" });
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "pp@example.org",
      { country: "United States", province: "New York", address1: "1 Main St", city: "New York", zip: "10001", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const pageRes = await app.request(`${path}?key=${cart.key}`);
    const html = await pageRes.text();
    assert.equal(pageRes.status, 200, html.slice(0, 400));
    const csp = pageRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /https:\/\/\*\.venmo\.com/);
    assert.match(csp, /https:\/\/\*\.paypal\.com/);
    assert.match(csp, /https:\/\/\*\.paypalobjects\.com/);

    const sessionId = extractAttr(html, "session-id");
    const revision = extractAttr(html, "revision");
    const { handle } = JSON.parse(extractAttr(html, "provider-config").replaceAll("&quot;", '"')) as { handle: string };

    // Simulate a lost response after PayPal already captured the order.
    fake.approve(sessionId);
    fake.fault("timeout", /\/capture$/);
    const confirmRes = await app.request(`${path}/confirm`, {
      method: "POST", headers: { "content-type": "application/json", origin: deps.checkoutOrigin },
      body: JSON.stringify({ key: cart.key, sessionId, revision, orderID: sessionId, email: "pp@example.org" }),
    });
    assert.equal(confirmRes.status, 200, await confirmRes.text());
    assert.equal((await db.select().from(orders)).length, 0, "order not placed before reconciliation");

    // Polling /orders/status reconciles the captured PayPal order cleanly instead of staying stuck in processing.
    const statusRes = await app.request(`/orders/status?checkout_handle=${handle}`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json() as { state: string; orderNumber?: number };
    assert.equal(statusBody.state, "ready");
    assert.ok(Number.isInteger(statusBody.orderNumber));

    // Thank-You page shows "PayPal · $..." and mints cm_checkout_done cookie.
    const thanksRes = await app.request(`/orders/thanks?checkout_handle=${handle}`);
    assert.equal(thanksRes.status, 200);
    const thanksHtml = await thanksRes.text();
    assert.match(thanksHtml, /<dt>Payment method<\/dt><dd>PayPal &middot; \$/);
    const cookie = cookieFor(thanksRes, cart.id);

    // Revisit redirects cleanly to /orders/thanks?checkout_handle=...
    for (const url of [`${path}?key=${cart.key}`, `${path}?key=${cart.key}&wallet_return=${handle}`]) {
      const revisit = await app.request(url, { headers: { cookie } });
      assert.equal(revisit.status, 303, url);
      assert.equal(revisit.headers.get("location"), `${deps.checkoutOrigin}/orders/thanks?checkout_handle=${handle}`);
    }
  });

  test("PayPal checkout without Venmo funding (CAD or paypal-only wallets) omits Venmo from CSP", async t => {
    const cad = await paypalWorld(t, { currency: "CAD" });
    const cadCart = await newCart(cad.shop, [{ variant: cad.shop.B, quantity: 1 }], [], "cad@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const cadRes = await cad.app.request(`/checkouts/cn/${cadCart.token}?key=${cadCart.key}`);
    assert.equal(cadRes.status, 200);
    assert.doesNotMatch(cadRes.headers.get("content-security-policy") ?? "", /venmo/);

    const usdNoVenmo = await paypalWorld(t, { currency: "USD", paypalWallets: ["paypal"] });
    const usdCart = await newCart(usdNoVenmo.shop, [{ variant: usdNoVenmo.shop.B, quantity: 1 }], [], "usd@example.org",
      { country: "United States", province: "New York", address1: "1 Main St", city: "New York", zip: "10001", lastName: "Buyer" });
    const usdRes = await usdNoVenmo.app.request(`/checkouts/cn/${usdCart.token}?key=${usdCart.key}`);
    assert.equal(usdRes.status, 200);
    assert.doesNotMatch(usdRes.headers.get("content-security-policy") ?? "", /venmo/);
  });

  test("walletCheckout refuses taxMode !== 'none' with a clear, honest unavailable error to preserve Stripe Tax invariants", async t => {
    const { db, shop, orgId, deps, app } = await braintreeWorld(t);
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "tax@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const res = await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const sessionId = extractAttr(html, "session-id");
    const { handle } = JSON.parse(extractAttr(html, "provider-config").replaceAll("&quot;", '"')) as { handle: string };

    // Simulate a checkout row carrying stripe_tax and verify walletCheckout refuses it cleanly with 409/unavailable.
    await db.update(checkouts).set({ taxMode: "stripe_tax" })
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.providerSessionId, sessionId)));
    await assert.rejects(
      walletCheckout(db, deps, cart.token, cart.key, handle, "braintree"),
      (err: unknown) => err instanceof CheckoutRefused
        && err.reason === "unavailable"
        && /automatic tax calculation/i.test(err.message),
    );
    const resumed = await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}&wallet_return=${handle}`);
    assert.equal(resumed.status, 409);
    assert.match(await resumed.text(), /automatic tax calculation/i);
  });

  test("expired unsubmitted PayPal/Braintree checkout reports not_completed on /orders/status", async t => {
    const { db, shop, orgId, app } = await braintreeWorld(t);
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "exp@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const html = await (await app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessionId = extractAttr(html, "session-id");
    const { handle } = JSON.parse(extractAttr(html, "provider-config").replaceAll("&quot;", '"')) as { handle: string };

    await db.update(checkouts).set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.providerSessionId, sessionId)));
    assert.deepEqual(await (await app.request(`/orders/status?checkout_handle=${handle}`)).json(), { state: "not_completed" });
  });
});
