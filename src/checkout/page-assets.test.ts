// The checkout page's loading behaviour: checkout.js inserts the Stripe.js script itself, after its 20 s deadline and its load and error
// listeners exist (so a failure or a stall is always heard), retries once with a fresh tag, and ends in a Try again button instead of a
// reload. Nothing blocks first paint, the cart key stays in the address, and the slots Stripe fills reserve their height so the page does not jump. checkout.js is run here against a small stand-in for the browser, so the
// test fails when the script's behaviour changes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, checkoutSettings, customerConsents, customers, orders, paymentTransactions, shops } from "../db/schema.ts";
import { FakeStripe, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";
import { fixture } from "./checkout-page-test-support.ts";
import { checkoutPage } from "./checkout-page.ts";
import { zonosCart } from "../landed-cost/test-support.ts";
import { withLandedCostPort } from "../landed-cost/provider.ts";
import { landedMinor } from "../landed-cost/service.ts";
import { sumMinor } from "../money/money.ts";
import { nmiGateway } from "../payments/nmi-adapter.ts";
import { authorizeNetGateway } from "../payments/authorizenet-adapter.ts";
import { FakeNmi } from "../payments/fake-nmi.ts";
import { FakeAuthorizeNet } from "../payments/fake-authorizenet.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { hashedName, providerAdapterUrl } from "./asset-names.ts";
import { checkoutDepsFor } from "./config.ts";
import { parseTheme, themeRender } from "./theme.ts";

const ASSETS = new URL("./assets/", import.meta.url);

describe("checkout page markup", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  before(async () => { t = await testDatabase("f3pg"); shop = await seedShop(t.db); });
  after(async () => { await t.drop(); });

  test("R10: the page carries one script, checkout.js, a module; Stripe.js is not a tag of the page, so no download can start before checkout.js's deadline and listeners exist", async () => {
    const app = testApp(t.db, fakeDeps(new FakeStripe()));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const res = await withOrg(shop.orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
    assert.equal(res.status, 200);
    const html = await res.text();
    const head = /<head>([\s\S]*?)<\/head>/.exec(html)![1];
    const scripts = [...head.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0][1], /type="module"/);
    assert.match(scripts[0][1], /src="[^"]*\/checkout\.[0-9a-f]{12}\.js"/, "checkout.js by its content-hashed name (asset-names.ts)");
    assert.equal(scripts[0][2], "", "no inline script");
    assert.equal(res.headers.get("link"), null, "the bundled page needs no module or SDK hints");
    assert.doesNotMatch(head, /rel="modulepreload"/);
    const url = /src="([^"]+)"/.exec(scripts[0][1])![1];
    const entry = await app.request(url);
    assert.equal(entry.status, 200);
    assert.equal(entry.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(entry.headers.get("x-content-type-options"), "nosniff");
    const source = await entry.text();
    assert.equal(url, "/checkout-assets/" + hashedName("checkout.js", [source]));
    assert.equal(source, readFileSync(new URL("checkout-stripe.js", ASSETS), "utf8"));
    assert.ok(!/stripe\.js|js\.stripe\.com/.test(html.replace(/<meta[^>]*>/g, "")), "the page names no Stripe.js URL; checkout.js does");
    // The policy stays strict: scripts from this server and Stripe's documented hosts only, nothing inline.
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self' https:\/\/js\.stripe\.com /);
    assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
  });

  test("the page has the loading note and a hidden Try again button, and Pay now starts disabled", async () => {
    const app = testApp(t.db, fakeDeps(new FakeStripe()));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const html = await (await app.request(`/checkout/${cart.token}?key=${cart.key}`)).text();
    assert.match(html, /<p id="stripe-loading"[^>]*>Loading secure payment form(…|&hellip;)<\/p>/);
    assert.match(html, /<button type="button" id="stripe-retry"[^>]*\bhidden\b[^>]*>Try again<\/button>/);
    assert.match(html, /<button type="submit" id="pay"[^>]*\bdisabled\b/);
  });
});

describe("checkout.css reserves the height of the slot Stripe fills", () => {
  const css = readFileSync(new URL("checkout.css", ASSETS), "utf8");
  const minHeight = (selector: string) => new RegExp(`${selector.replace(/[#.]/g, "\\$&")}\\s*\\{[^}]*min-height:\\s*([\\d.]+)rem`).exec(css)?.[1];
  for (const [selector, atLeast] of [["#payment-element", 10]] as const) {
    test(`${selector} has a min-height of at least ${atLeast}rem`, () => {
      assert.ok(Number(minHeight(selector)) >= atLeast, `${selector} min-height ${minHeight(selector)}`);
    });
  }
});

describe("checkout.js", () => {
  type Listener = () => void;
  /** A Stripe checkout object whose elements mount and whose actions never arrive: start() runs and then waits, which is the quiet case. */
  const readyHandlers: (() => void)[] = [];
  /** The payment form reports it is ready (Stripe's `ready` event). */
  const paymentReady = () => { for (const fn of readyHandlers.splice(0)) fn(); };
  const checkoutStub = (loadActions: () => Promise<unknown> = () => new Promise(() => {})) => ({
    createExpressCheckoutElement: () => ({ mount() {}, on() {} }),
    createPaymentElement: () => ({ mount() {}, on(name: string, fn: () => void) { if (name === "ready") readyHandlers.push(fn); } }),
    loadActions,
    on() {},
  });
  /** Just enough of a browser for checkout.js to reach its Stripe step. Returns what it did. */
  async function runScript(opts: { bundled?: boolean; stripeAtStart: boolean; stripe?: (key: string) => unknown; consent?: boolean; email?: string; fields?: Record<string, string>; root?: Record<string, string>; countries?: string[] }) {
    const log = { replaced: [] as unknown[][], errors: [] as string[], stripeKeys: [] as string[], steps: [] as string[], inserted: [] as any[], removed: [] as any[], events: [] as any[] };
    // Each script element checkout.js creates for Stripe.js: it records the listeners it gets, and `steps` records the order of events.
    const scripts: any[] = [];
    const newScript = (): any => {
      const script: any = {
        listeners: {} as Record<string, Listener[]>, src: "", text: "", textContent: "",
        addEventListener(name: string, fn: Listener) { log.steps.push(`listen:${name}`); (this.listeners[name] ??= []).push(fn); },
        remove() { log.steps.push("remove"); log.removed.push(this); },
      };
      scripts.push(script);
      return script;
    };
    const element = (extra: object = {}): any => new Proxy({
      dataset: {}, classList: { toggle() {}, contains: () => false }, style: {}, hidden: false, textContent: "", disabled: false,
      addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => "false", querySelector: () => element(), focus() {},
      ...extra,
    }, { get: (target: any, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
    const root = element({ dataset: { publishableKey: "pk_test_x", clientSecret: "cs_test_x_secret_y", sessionId: "cs_test_x", shipping: "0", ...opts.root, analytics: JSON.stringify({ token: "t", currencyCode: "CAD", subtotalPrice: { amount: "1" }, shippingLine: { price: { amount: "0" } }, totalTax: { amount: "0" }, totalPrice: { amount: "1" }, lineItems: [] }) } });
    const errorBox = element();
    const clicks: Listener[] = [];
    const retry = element({ hidden: true, addEventListener: (name: string, fn: Listener) => { if (name === "click") clicks.push(fn); } });
    const loading = element({ hidden: false });
    const pay = element({ disabled: true });
    const byId: Record<string, unknown> = { "checkout-root": root };
    // The page's own Delivery fields: a form that hands its listeners to the test, a country list and the box the layout is drawn into.
    const formListeners: Record<string, Listener[]> = {};
    // `defaultValue` is what the server rendered in the field (its value attribute), as in a browser.
    const fields = Object.fromEntries(Object.entries(opts.fields ?? {}).map(([name, value]) => [name, element({ value, defaultValue: value, name })]));
    const form = element({ elements: fields, addEventListener: (name: string, fn: Listener) => { (formListeners[name] ??= []).push(fn); } });
    const marketingBox = element({ checked: false });
    // With `countries`, the country list is the form's own `country` field, as in the page, and lists those options.
    const countrySelect = opts.countries && fields.country
      ? Object.assign(fields.country, {
        defaultValue: undefined,
        options: opts.countries.map((value) => ({ value, defaultSelected: value === fields.country.value })),
        selectedOptions: [{ dataset: { format: "US" } }],
      })
      : element({ selectedOptions: [{ dataset: { format: "US" } }] });
    const deliveryBox = element({
      dataset: { format: "CA", required: "lastName" },
      replaceChildren(...nodes: unknown[]) {
        log.replaced.push(["layout", ...nodes]);
        for (const name of Object.keys(fields)) {
          if (name !== "country" && name !== "email") fields[name] = element({ name, value: "", defaultValue: "" });
        }
      },
    });
    byId["format-US"] = { content: { cloneNode: () => "US layout" }, dataset: { required: "lastName address1" } };
    // The order summary's discount code box: its listeners go to the test, as the form's do.
    const discountListeners: Record<string, ((event: unknown) => void)[]> = {};
    const discountForm = element({ addEventListener: (name: string, fn: (event: unknown) => void) => { (discountListeners[name] ??= []).push(fn); } });
    const discountApply = element({ disabled: false });
    const discountInput = element({ value: "", focused: false, focus() { discountInput.focused = true; } });
    const discountError = element({ textContent: "" });
    const bySelector: Record<string, unknown> = { "#discount-form": discountForm, "#discount-apply": discountApply, "#f-discount": discountInput, "#e-discount": discountError, "#checkout-error": errorBox, "#stripe-retry": retry, "#stripe-loading": loading, "#pay": pay, "#checkout-form": form, "#f-country": countrySelect, "#f-marketing": marketingBox, "#delivery-fields": deliveryBox, ...(opts.email ? { "#f-email": element({ value: opts.email }) } : {}), ...(opts.fields?.email !== undefined ? { "#f-email": fields.email } : {}) };
    const addressSlot = element();
    bySelector["#address-element"] = addressSlot;
    const expressBox = element({ hidden: true });
    bySelector["#express"] = expressBox;
    const doc = {
      cookie: "", getElementById: (id: string) => byId[id] ?? null, querySelector: (s: string) => bySelector[s] ?? element(), querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {},
      createElement: (tag: string) => (tag === "script" ? newScript() : element()),
      head: { appendChild: (node: unknown) => { log.steps.push("append"); log.inserted.push(node); } },
    };
    const win: any = {
      location: { origin: "https://api.example", pathname: "/checkout/tok", search: "?key=SECRET", protocol: "https:", reloads: 0, reload() { this.reloads++; } },
      crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" }, addEventListener() {},
      dispatchEvent: (event: { type: string; detail: unknown }) => { if (event.type === "archway:analytics") log.events.push(event.detail); },
      CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; } },
      archwayConsent: { analytics: opts.consent !== false },
    };
    const stripe = (key: string) => {
      log.stripeKeys.push(key);
      return opts.stripe ? opts.stripe(key) : { initCheckoutElementsSdk: () => checkoutStub() };
    };
    if (opts.stripeAtStart) win.Stripe = stripe;
    const history = { replaceState: (...args: unknown[]) => { log.replaced.push(args); win.location.search = ""; } };
    Object.assign(globalThis, { window: win, document: doc, history, location: win.location });
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => { log.steps.push(`timer:${ms}`); return realSetTimeout(fn, ms, ...args); }) as typeof setTimeout;
    let shown = "";
    Object.defineProperty(errorBox, "textContent", { get: () => shown, set: (v: string) => { shown = v; if (v) log.errors.push(v); }, configurable: true });
    const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }; // not setTimeout: a test may have replaced it
    // checkout.js loads its provider adapter (providers/stripe.js) lazily, from its closed registry, so the adapter's own timers start a few ticks
    // after the module itself has run: the recording lasts until the first flush is over.
    try { await import(`${new URL(opts.bundled ? "checkout-stripe.js" : "checkout.js", ASSETS).href}?run=${Math.random()}`); await flush(); } finally { globalThis.setTimeout = realSetTimeout; }
    /** The script finishes downloading; Stripe.js defines `Stripe` unless `defines` is false. */
    const finish = (script: any, defines = true) => { if (defines) win.Stripe = stripe; for (const fn of script.listeners.load ?? []) fn(); };
    const fail = (script: any) => { for (const fn of script.listeners.error ?? []) fn(); };
    const clickRetry = async () => { for (const fn of clicks) fn(); await flush(); };
    const typeInto = () => { for (const fn of formListeners.input ?? []) (fn as (event: unknown) => void)({ target: fields.email ?? marketingBox }); };
    const changeMarketing = (checked: boolean) => { marketingBox.checked = checked; for (const fn of formListeners.change ?? []) (fn as (event: unknown) => void)({ target: marketingBox }); };
    const changeCountry = () => { for (const fn of formListeners.change ?? []) (fn as (event: unknown) => void)({ target: countrySelect }); };
    /** The shopper picks a shipping rate the page listed itself (a subscription's). */
    const pickRate = (value: string) => { for (const fn of formListeners.change ?? []) (fn as (event: unknown) => void)({ target: element({ name: "shipping-method", type: "radio", value, checked: true }) }); };
    /** Picks `picks[0]`'s rate on a page that lists shipments; every pick in `picks` is checked. */
    const pickShipment = (picks: [group: string, rate: string][]) => {
      const inputs = picks.map(([group, value]) => element({ name: `shipment-${group}`, type: "radio", value, checked: true, dataset: { group } }));
      form.querySelectorAll = (selector: string) => (selector === "input[data-group]:checked" ? inputs : []);
      for (const fn of formListeners.change ?? []) (fn as (event: unknown) => void)({ target: inputs[0] });
    };
    const typeDiscount = (code: string) => { discountInput.value = code; for (const fn of discountListeners.input ?? []) fn({ target: discountInput }); };
    const submitDiscount = (code: string) => { discountInput.value = code; for (const fn of discountListeners.submit ?? []) fn({ preventDefault() {} }); };
    const clickRemove = (code: string) => { for (const fn of discountListeners.click ?? []) fn({ target: { dataset: { removeCode: code } } }); };
    /** The shopper presses Pay. */
    const submit = async () => { for (const fn of formListeners.submit ?? []) await (fn as (event: unknown) => unknown)({ preventDefault() {} }); };
    const editPhone = (value: string, event: "input" | "focusout") => {
      const target = Object.assign(fields.phone, { value, closest: () => true });
      for (const fn of formListeners[event] ?? []) (fn as (event: unknown) => void)({ target });
    };
    return { editPhone, log, win, stripe, root, addressSlot, expressBox, marketingBox, submit, pickRate, pickShipment, discountApply, typeDiscount, discountInput, submitDiscount, clickRemove, discountError, changeCountry, changeMarketing, typeInto, fields, stripeScript: scripts[0], scripts, retry, loading, pay, finish, fail, clickRetry, flush, shown: () => shown, reloads: () => win.location.reloads };
  }
  // The deadlines the script starts are real timers in most tests. Clear them when the suite ends, so a 20 s deadline cannot fire after the
  // fake browser is gone.
  const realSetTimeout = globalThis.setTimeout;
  const pending = new Set<number | NodeJS.Timeout>();
  // The adapter module is evaluated once per process (its state is per adapter, never per module); load it before the first page runs.
  before(async () => { await import(new URL("providers/stripe.js", ASSETS).href); });
  before(() => { globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => { const t = realSetTimeout(fn, ms, ...args); pending.add(t); return t; }) as typeof setTimeout; });
  after(() => {
    globalThis.setTimeout = realSetTimeout;
    for (const t of pending) clearTimeout(t as NodeJS.Timeout);
    for (const k of ["window", "document", "history", "location"]) delete (globalThis as any)[k];
  });
  const LOAD_MESSAGE = /secure payment form could not be loaded/;
  const TIMEOUT = 20_000;
  const WATCHDOG = 10_000;
  const SLOW_MESSAGE = /payment form is taking too long to load/;

  describe("the express checkout row", () => {
    test("applies the wallet order and hides disabled wallets in both Stripe elements", async () => {
      for (const bundled of [false, true]) {
        let express: any, payment: any;
        await runScript({ bundled, stripeAtStart: true, root: { expressWallets: "link,google_pay" },
          stripe: () => ({ initCheckoutElementsSdk: () => ({
            ...checkoutStub(),
            createExpressCheckoutElement(options: unknown) {
              express = options;
              return { mount() {}, on() {} };
            },
            createPaymentElement(options: unknown) {
              payment = options;
              return { mount() {}, on() {} };
            },
          }) }),
        });
        assert.deepEqual(express.paymentMethods, { applePay: "never" });
        assert.deepEqual(express.paymentMethodOrder, ["link", "google_pay"]);
        assert.deepEqual(payment.wallets, { applePay: "never", link: "never" });
      }
    });

    /** The page with a Stripe whose Express Checkout Element reports `event` as its available wallets. */
    async function expressPage(event: unknown) {
      let announce!: (event: unknown) => void;
      const page = await runScript({ stripeAtStart: true, stripe: () => ({ initCheckoutElementsSdk: () => ({
        ...checkoutStub(),
        createExpressCheckoutElement: () => ({ mount() {}, on(name: string, fn: (event: unknown) => void) { if (name === "availablepaymentmethodschange") announce = fn; } }),
      }) }) });
      announce(event);
      return page;
    }
    test("stays hidden when Stripe names every wallet unavailable, so no empty box and no 'or pay another way' divider show", async () => {
      const page = await expressPage({ availablePaymentMethods: { applePay: false, googlePay: false, link: false, paypal: false, amazonPay: false, klarna: false } });
      assert.equal(page.expressBox.hidden, true);
    });
    test("stays hidden when Stripe sends no wallets at all", async () => {
      for (const event of [{}, { availablePaymentMethods: undefined }, { availablePaymentMethods: {} }]) assert.equal((await expressPage(event)).expressBox.hidden, true, JSON.stringify(event));
    });
    test("shows when one wallet (Apple Pay, Google Pay or Link) is available", async () => {
      for (const wallet of ["applePay", "googlePay", "link", "paypal"]) {
        const page = await expressPage({ availablePaymentMethods: { applePay: false, googlePay: false, link: false, paypal: false, [wallet]: true } });
        assert.equal(page.expressBox.hidden, false, wallet);
      }
    });
    test("Stripe's documented shape, paymentMethods: { wallet: { available } }, shows the row only when one wallet is available", async () => {
      const none = { amazonPay: { available: false }, applePay: { available: false }, googlePay: { available: false }, klarna: { available: false }, link: { available: false }, paypal: { available: false } };
      assert.equal((await expressPage({ elementType: "expressCheckout", paymentMethods: none })).expressBox.hidden, true, "every wallet unavailable");
      assert.equal((await expressPage({ elementType: "expressCheckout", paymentMethods: undefined })).expressBox.hidden, true, "no button renders");
      for (const wallet of Object.keys(none)) {
        const page = await expressPage({ elementType: "expressCheckout", paymentMethods: { ...none, [wallet]: { available: true } } });
        assert.equal(page.expressBox.hidden, false, wallet);
      }
    });
    test("an empty availablePaymentMethods does not hide a wallet that paymentMethods names", async () => {
      const page = await expressPage({ availablePaymentMethods: {}, paymentMethods: { applePay: { available: true } } });
      assert.equal(page.expressBox.hidden, false);
    });
    test("a plain boolean in paymentMethods is read the same way", async () => {
      assert.equal((await expressPage({ paymentMethods: { applePay: true } })).expressBox.hidden, false);
      assert.equal((await expressPage({ paymentMethods: { applePay: false } })).expressBox.hidden, true);
    });
  });

  test("keeps ?key= in the address, so a reload or Back reopens the checkout", async () => {
    const { log } = await runScript({ stripeAtStart: true });
    assert.deepEqual(log.replaced, []);
  });

  test("the load test checkout loads its own shim, shows a decline and then goes through Commerce order status", async (t) => {
    const publishableKey = "pk_fakestripe_1234567890abcdef";
    const sessionId = "cs_fakestripe_fixture";
    const clientSecret = sessionId + "_secret_fakestripe";
    const html = checkoutPage({
      checkout: fixture("payment"), clientSecret, sessionId, publishableKey, fakeStripe: true,
      context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, storefrontUrl: "https://shop.example",
    });
    const stripeSrc = /data-stripe-src="([^"]+)"/.exec(html)?.[1];
    assert.equal(stripeSrc, "/checkout-assets/fake-stripe.js");
    const page = await runScript({
      stripeAtStart: false, consent: false, email: "buyer@example.com",
      root: { stripeSrc, publishableKey, sessionId, clientSecret },
    });
    assert.equal(page.stripeScript.src, stripeSrc);
    const fields = new Map<string, { value: string }>();
    const create = document.createElement.bind(document);
    t.mock.method(document, "createElement", (tag: string) => tag === "label"
      ? { append(label: string, field: { value: string }) { fields.set(label, field); } } : create(tag));
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      calls.push(path);
      if (path === "/orders/status?session_id=" + sessionId) return Response.json({ state: "ready" });
      const body = JSON.parse(String(init.body));
      assert.equal(body.sessionId, sessionId);
      if (body.cardNumber === "4000000000000002") return Response.json({ error: { message: "Your card was declined." } }, { status: 402 });
      return Response.json({ email: body.email });
    });
    let redirected = "";
    page.win.location.assign = (path: string) => { redirected = path; };
    await import(new URL("fake-stripe.js", ASSETS).href);
    page.finish(page.stripeScript, false);
    await page.flush();
    assert.equal(page.pay.disabled, false);
    assert.deepEqual([...fields.keys()], ["Card number", "Expiration", "CVC"]);
    fields.get("Card number")!.value = "4000 0000 0000 0002";
    fields.get("Expiration")!.value = "12/30";
    fields.get("CVC")!.value = "123";
    await page.submit();
    await page.flush();
    assert.equal(page.shown(), "Your card was declined.");
    assert.equal(redirected, "");
    fields.get("Card number")!.value = "4242424242424242";
    await page.submit();
    await page.flush();
    assert.equal(redirected, "/orders/thanks?session_id=" + sessionId);
    assert.deepEqual(calls, ["/checkout-assets/fake-stripe-update", "/checkout-assets/fake-stripe-update",
      "/checkout-assets/fake-stripe-confirm", "/checkout-assets/fake-stripe-confirm", "/orders/status?session_id=" + sessionId]);

    const sdk = page.win.Stripe(publishableKey).initCheckoutElementsSdk({ clientSecret });
    const { actions } = await sdk.loadActions();
    const address = sdk.createShippingAddressElement();
    address.mount("#address-element");
    await actions.updateShippingAddress({ name: "Buyer", address: { country: "CA" } });
    await assert.rejects(actions.confirm(), /Address Element.*updateShippingAddress/);
    address.unmount();
    assert.equal((await actions.confirm()).error.message, "Complete the test card details.");
  });

  test("the rendered checkout gives Elements the parsed appearance without leaking other theme fields", async () => {
    const theme = themeRender(parseTheme({ colorScheme: "dark", inputTransparent: true, fontFamily: "serif", emailFooterNote: "Synthetic note" }));
    const html = checkoutPage({
      checkout: fixture("payment"), clientSecret: "cs_test_x_secret_y", sessionId: "cs_test_x", publishableKey: "pk_test_x",
      context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, storefrontUrl: "https://shop.example", theme,
    });
    const data = /data-stripe-appearance="([^"]+)"/.exec(html)?.[1];
    assert.ok(data);
    assert.ok(!html.includes("Synthetic note"));
    let mounted: unknown;
    await runScript({
      root: { stripeAppearance: data.replaceAll("&quot;", '"') }, stripeAtStart: true,
      stripe: () => ({ initCheckoutElementsSdk: (options: unknown) => { mounted = options; return checkoutStub(); } }),
    });
    assert.deepEqual(mounted, { clientSecret: "cs_test_x_secret_y", elementsOptions: { appearance: theme.stripeAppearance } });
  });

  test("starts Stripe at once when Stripe.js is already there, and inserts no second script", async () => {
    const { log } = await runScript({ stripeAtStart: true });
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    assert.deepEqual(log.inserted, []);
  });

  test("R10: the 20 s deadline and the load and error listeners exist before the Stripe.js download starts (the script goes into the page last)", async () => {
    const { log, stripeScript } = await runScript({ stripeAtStart: false });
    const timer = log.steps.indexOf(`timer:${TIMEOUT}`);
    const append = log.steps.indexOf("append");
    assert.ok(timer >= 0 && append >= 0, `steps: ${log.steps.join(", ")}`);
    assert.ok(timer < append, `the timer starts before the script is inserted: ${log.steps.join(", ")}`);
    assert.ok(log.steps.indexOf("listen:load") < append && log.steps.indexOf("listen:error") < append, `both listeners come first: ${log.steps.join(", ")}`);
    assert.deepEqual(log.steps.filter((x) => x === "append"), ["append"], "inserted once");
    assert.deepEqual(log.inserted, [stripeScript]);
    // The one place Stripe.js comes from: Stripe's own host, as a script with a src (nothing inline, nothing bundled or self-hosted).
    assert.equal(stripeScript.src, "https://js.stripe.com/endive/stripe.js");
    assert.equal(stripeScript.text + stripeScript.textContent, "");
  });

  test("the Stripe bundle arms the SDK deadline and listeners before download, then recovers once", async () => {
    const page = await runScript({ bundled: true, stripeAtStart: false, root: { paymentProvider: "stripe" } });
    const { log, scripts } = page;
    const append = log.steps.indexOf("append");
    for (const step of [`timer:${TIMEOUT}`, "listen:load", "listen:error"]) {
      assert.ok(log.steps.indexOf(step) >= 0 && log.steps.indexOf(step) < append, step);
    }
    assert.equal(scripts[0].src, "https://js.stripe.com/endive/stripe.js");
    page.fail(scripts[0]);
    await page.flush();
    assert.equal(page.pay.disabled, true);
    assert.equal(scripts.length, 2);
    page.finish(scripts[1]);
    await page.flush();
    paymentReady();
    await page.flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    assert.equal(page.retry.hidden, true);
    assert.equal(page.shown(), "");
  });

  test("the Stripe bundle refuses a page for another provider", async () => {
    const page = await runScript({ bundled: true, stripeAtStart: false, root: { paymentProvider: "adyen" } });
    assert.deepEqual(page.log.inserted, []);
    assert.match(page.shown(), LOAD_MESSAGE);
    assert.equal(page.pay.disabled, true);
  });

  test("while Stripe.js loads, a small note says so, Pay now stays disabled and no error is shown", async () => {
    const { log, loading, retry, pay } = await runScript({ stripeAtStart: false });
    assert.equal(loading.hidden, false);
    assert.equal(retry.hidden, true);
    assert.equal(pay.disabled, true);
    assert.deepEqual(log.errors, []);
  });

  test("when Stripe.js is still loading it waits for the script's load event, and starts then, once", async () => {
    const { log, loading, stripeScript, finish, flush } = await runScript({ stripeAtStart: false });
    assert.deepEqual(log.stripeKeys, [], "not started before Stripe exists");
    assert.deepEqual(log.errors, [], "and no error shown while it is still loading");
    finish(stripeScript);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    assert.equal(loading.hidden, true, "the note goes once Stripe is there");
  });

  test("a slow download: nothing at 9.999 s; at 10 s the shopper is told and checkout_error is recorded once; the download is not abandoned, and its retry still starts at 20 s", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const { log, scripts, retry, loading, flush } = await runScript({ stripeAtStart: false });
    ctx.mock.timers.tick(WATCHDOG - 1);
    await flush();
    assert.deepEqual(log.errors, []);
    ctx.mock.timers.tick(1);
    await flush();
    assert.match(log.errors.at(-1) ?? "", SLOW_MESSAGE);
    assert.equal(retry.hidden, false);
    assert.equal(loading.hidden, true);
    assert.deepEqual(log.events.filter((e) => e.name === "checkout_error").map((e) => e.data.reason), ["payment script did not load in 10 s"]);
    assert.equal(scripts.length, 1);
    ctx.mock.timers.tick(TIMEOUT - WATCHDOG);
    await flush();
    assert.equal(scripts.length, 2, "a fresh script tag, as before");
    assert.deepEqual(log.removed, [scripts[0]], "the stalled tag is removed first");
    assert.equal(scripts[1].src, "https://js.stripe.com/endive/stripe.js");
    assert.equal(log.errors.length, 1, "no second message");
  });
  test("a timeout then a retry that succeeds starts Stripe once, and the message goes when the payment form is ready", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const { log, scripts, retry, finish, flush, shown } = await runScript({ stripeAtStart: false });
    ctx.mock.timers.tick(TIMEOUT);
    await flush();
    assert.match(shown(), SLOW_MESSAGE);
    finish(scripts[1]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    paymentReady();
    await flush();
    assert.equal(shown(), "");
    assert.equal(retry.hidden, true);
    assert.equal(log.errors.length, 1, "only the one message, shown at 10 s");
    ctx.mock.timers.tick(TIMEOUT * 2);
    await flush();
    assert.equal(shown(), "", "the deadline is cleared once the form is ready");
  });
  test("a failed download is retried at once with a fresh tag, and that one can succeed", async () => {
    const { log, scripts, fail, finish, flush } = await runScript({ stripeAtStart: false });
    fail(scripts[0]);
    await flush();
    assert.equal(scripts.length, 2);
    assert.deepEqual(log.removed, [scripts[0]]);
    assert.deepEqual(log.errors, []);
    finish(scripts[1]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
  });

  test("if the first script finishes late, after the retry began, its Stripe is used, and start() runs once even when the retry finishes too", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const { log, scripts, finish, flush } = await runScript({ stripeAtStart: false });
    ctx.mock.timers.tick(TIMEOUT);
    await flush();
    finish(scripts[0]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    finish(scripts[1]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"], "never twice");
    assert.equal(log.errors.length, 1, "only the 10 s message");
  });
  test("a late first script that leaves no Stripe behind does not end the retry", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const { log, scripts, finish, flush } = await runScript({ stripeAtStart: false });
    ctx.mock.timers.tick(TIMEOUT);
    await flush();
    finish(scripts[0], false);
    await flush();
    assert.equal(scripts.length, 2, "no third script");
    assert.equal(log.errors.length, 1, "only the 10 s message");
    finish(scripts[1]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
  });
  test("R10: with no load or error event at all, the 10 s message comes first, and two 20 s waits end with the load message, a Try again button, and Pay now still disabled", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const { log, scripts, loading, retry, pay, flush } = await runScript({ stripeAtStart: false });
    ctx.mock.timers.tick(TIMEOUT);
    await flush();
    ctx.mock.timers.tick(TIMEOUT - 1);
    await flush();
    assert.ok(!log.errors.some((m) => LOAD_MESSAGE.test(m)), "not yet");
    ctx.mock.timers.tick(1);
    await flush();
    assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE);
    assert.ok(!/reload/i.test(log.errors.at(-1) ?? ""), "the way out is the button, not a reload");
    assert.deepEqual(log.stripeKeys, []);
    assert.equal(scripts.length, 2);
    assert.deepEqual(log.removed, [scripts[0], scripts[1]], "both failed tags are gone");
    assert.equal(retry.hidden, false);
    assert.equal(loading.hidden, true);
    assert.equal(pay.disabled, true);
    assert.equal(log.events.filter((e) => e.name === "checkout_error").length, 1, "one record for the whole stall, not one per message");
  });
  test("shows the load-failure message when the Stripe.js script fails twice", async () => {
    const failed = await runScript({ stripeAtStart: false });
    failed.fail(failed.scripts[0]);
    await failed.flush();
    failed.fail(failed.scripts[1]);
    await failed.flush();
    assert.match(failed.log.errors.at(-1) ?? "", LOAD_MESSAGE);
    assert.equal(failed.retry.hidden, false);
    assert.deepEqual(failed.log.stripeKeys, []);
  });

  test("shows the load-failure message when the Stripe.js script loads twice but leaves no Stripe behind", async () => {
    const { log, scripts, retry, finish, flush } = await runScript({ stripeAtStart: false });
    finish(scripts[0], false);
    await flush();
    finish(scripts[1], false);
    await flush();
    assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE);
    assert.equal(retry.hidden, false);
    assert.deepEqual(log.stripeKeys, []);
  });

  test("Try again loads again in place: no reload, the button goes, the note returns, and a success starts Stripe once", async () => {
    const { log, scripts, loading, retry, pay, fail, finish, clickRetry, flush } = await runScript({ stripeAtStart: false });
    fail(scripts[0]);
    await flush();
    fail(scripts[1]);
    await flush();
    assert.equal(scripts.length, 2);
    await clickRetry();
    assert.equal(scripts.length, 3, "a fresh tag");
    assert.equal(retry.hidden, true);
    assert.equal(loading.hidden, false);
    assert.equal(pay.disabled, true);
    assert.equal((globalThis as any).window.location.search, "?key=SECRET", "the address is untouched");
    finish(scripts[2]);
    await flush();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
    assert.equal(loading.hidden, true);
    await clickRetry();
    assert.deepEqual(log.stripeKeys, ["pk_test_x"], "a stray click after the start does nothing");
    assert.equal(scripts.length, 3);
  });

  test("Try again, when it fails again, brings the message and the button back (and each Try again gets its own retry)", async () => {
    const { log, scripts, retry, loading, fail, clickRetry, flush } = await runScript({ stripeAtStart: false });
    fail(scripts[0]);
    await flush();
    fail(scripts[1]);
    await flush();
    await clickRetry();
    fail(scripts[2]);
    await flush();
    assert.equal(scripts.length, 4, "the retry inside Try again");
    fail(scripts[3]);
    await flush();
    assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE);
    assert.equal(retry.hidden, false);
    assert.equal(loading.hidden, true);
  });

  test("a double click on Try again loads once", async () => {
    const { scripts, retry, fail, clickRetry, flush } = await runScript({ stripeAtStart: false });
    fail(scripts[0]);
    await flush();
    fail(scripts[1]);
    await flush();
    await clickRetry();
    await clickRetry();
    assert.equal(scripts.length, 3);
    assert.equal(retry.hidden, true);
  });

  describe("the watchdog: the payment form has 10 s to mount", () => {
    const mounted = (extra: object = {}) => ({ initCheckoutElementsSdk: () => ({ ...checkoutStub(async () => ({ type: "ok", actions: { getSession: () => ({}), updateEmail: async () => ({ type: "success" }), ...extra } })) }) });

    test("a frame that never mounts: at 10 s the shopper reads the message, Try again appears and checkout_error is recorded; Try again reloads, so the elements are never mounted twice", async (ctx) => {
      ctx.mock.timers.enable({ apis: ["setTimeout"] });
      const { log, retry, flush, clickRetry, reloads } = await runScript({ stripeAtStart: true, stripe: () => mounted() });
      ctx.mock.timers.tick(WATCHDOG - 1);
      await flush();
      assert.deepEqual(log.errors, []);
      assert.equal(retry.hidden, true);
      ctx.mock.timers.tick(1);
      await flush();
      assert.match(log.errors.at(-1) ?? "", SLOW_MESSAGE);
      assert.equal(retry.hidden, false);
      assert.deepEqual(log.events.filter((e) => e.name === "checkout_error").map((e) => e.data.reason), ["payment form did not mount in 10 s"]);
      await clickRetry();
      assert.equal(reloads(), 1);
      assert.deepEqual(log.stripeKeys, ["pk_test_x"], "nothing started a second time");
    });

    test("a payment form that is ready in time shows no message and records nothing, however long the page then stays open", async (ctx) => {
      ctx.mock.timers.enable({ apis: ["setTimeout"] });
      const { log, retry, flush } = await runScript({ stripeAtStart: true, stripe: () => mounted() });
      paymentReady();
      ctx.mock.timers.tick(WATCHDOG * 3);
      await flush();
      assert.deepEqual(log.errors, []);
      assert.equal(retry.hidden, true);
      assert.deepEqual(log.events.filter((e) => e.name === "checkout_error"), []);
    });

    test("a form that turns up late clears the message and the button by itself", async (ctx) => {
      ctx.mock.timers.enable({ apis: ["setTimeout"] });
      const { retry, flush, shown } = await runScript({ stripeAtStart: true, stripe: () => mounted() });
      ctx.mock.timers.tick(WATCHDOG);
      await flush();
      assert.match(shown(), SLOW_MESSAGE);
      paymentReady();
      assert.equal(shown(), "");
      assert.equal(retry.hidden, true);
    });

    test("a blocked Stripe.js (both downloads fail at once) shows the load message and records one checkout_error, and the 10 s deadline adds no second", async (ctx) => {
      ctx.mock.timers.enable({ apis: ["setTimeout"] });
      const { log, scripts, retry, fail, flush } = await runScript({ stripeAtStart: false });
      fail(scripts[0]);
      await flush();
      fail(scripts[1]);
      await flush();
      assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE);
      assert.equal(retry.hidden, false);
      ctx.mock.timers.tick(WATCHDOG * 3);
      await flush();
      assert.equal(log.errors.length, 1);
      assert.equal(log.events.filter((e) => e.name === "checkout_error").length, 1);
    });
  });

  describe("Contact and Delivery are the page's own fields", () => {
    describe("what the shopper typed survives the reload that Try again can need", () => {
      const store = new Map<string, string>();
      before(() => { Object.assign(globalThis, { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } }); });
      after(() => { delete (globalThis as any).sessionStorage; });

      test("typing saves the fields under this checkout's token, and a reload puts them back into fields the cart left empty", async () => {
        store.clear();
        const typed = await runScript({ stripeAtStart: false, fields: { email: "", lastName: "", address1: "" } });
        typed.fields.email.value = "ada@example.com"; typed.fields.lastName.value = "Lovelace";
        typed.typeInto();
        await typed.flush();
        assert.deepEqual(JSON.parse(store.get("archway-checkout:tok")!), { email: "ada@example.com", lastName: "Lovelace" });
        // The page is loaded again, the cart knows nothing: the fields come back.
        const again = await runScript({ stripeAtStart: false, fields: { email: "", lastName: "", address1: "" } });
        assert.equal(again.fields.email.value, "ada@example.com");
        assert.equal(again.fields.lastName.value, "Lovelace");
      });

      test("a value the server put there (the cart's own) that the shopper did not change is not saved, and stays the server's", async () => {
        store.clear();
        const page = await runScript({ stripeAtStart: false, fields: { email: "cart@example.com", lastName: "", address1: "" } });
        page.fields.lastName.value = "Lovelace";
        page.typeInto();
        assert.deepEqual(JSON.parse(store.get("archway-checkout:tok")!), { lastName: "Lovelace" });
        const again = await runScript({ stripeAtStart: false, fields: { email: "cart@example.com", lastName: "", address1: "" } });
        assert.deepEqual([again.fields.email.value, again.fields.lastName.value], ["cart@example.com", "Lovelace"]);
      });

      test("an untouched country follows the cart on reload", async () => {
        store.clear();
        const countries = ["CA", "US"];
        const page = await runScript({ stripeAtStart: false, countries, fields: { email: "", country: "CA" } });
        page.fields.email.value = "typed@example.com";
        page.typeInto();
        const again = await runScript({ stripeAtStart: false, countries, fields: { email: "", country: "US" } });
        assert.equal(again.fields.country.value, "US");
        assert.equal(again.fields.email.value, "typed@example.com");
      });

      test("changing country discards the previous country's edited state even on an immediate reload", async () => {
        store.clear();
        const options = { stripeAtStart: false, countries: ["CA", "US"], fields: { country: "CA", province: "ON" } };
        const page = await runScript(options);
        page.fields.province.value = "QC";
        page.typeInto();
        page.fields.country.value = "US";
        page.changeCountry();
        const again = await runScript(options);
        assert.deepEqual([again.fields.country.value, again.fields.province.value], ["US", ""]);
      });

      for (const [from, to, selected] of [["US", "AU", "WA"], ["AU", "US", "WA"], ["US", "CA", ""]] as const) {
        test(`after Apply from ${from} to ${to}, keep only the state selected for the new country`, async (ctx) => {
          store.clear();
          const options = { stripeAtStart: false, countries: [from, to], fields: { country: from, province: "WA" } };
          const page = await runScript(options);
          page.fields.country.value = to;
          page.changeCountry();
          assert.equal(page.fields.province.value, "");
          if (selected) {
            page.fields.province.value = selected;
            page.typeInto();
          }
          ctx.mock.method(globalThis, "fetch", async () => Response.json({ discountCodes: ["SAVE10"] }));
          page.submitDiscount("SAVE10");
          await page.flush();
          assert.equal(page.reloads(), 1);
          const again = await runScript(options);
          assert.deepEqual([again.fields.country.value, again.fields.province.value], [to, selected]);
        });
      }

      test("after Apply on a prefilled cart, a cleared company and a change of country survive the reload", async () => {
        store.clear();
        const server = { email: "cart@example.com", lastName: "Cart", address1: "1 Cart St", city: "Cartville", company: "Old Company", country: "CA", province: "ON" };
        const options = { stripeAtStart: false, countries: ["CA", "US"], fields: server };
        const page = await runScript(options);
        page.fields.company.value = "";
        page.fields.country.value = "US";
        page.changeCountry();
        page.fields.email.value = "typed@example.com";
        page.fields.address1.value = "2 Typed Ave";
        page.fields.city.value = "Typedtown";
        page.fields.province.value = "WA";
        page.typeInto();
        const real = globalThis.fetch;
        globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ discountCodes: ["SAVE10"] }) })) as unknown as typeof fetch;
        try {
          page.submitDiscount("SAVE10");
          await page.flush();
        } finally { globalThis.fetch = real; }
        assert.equal(page.reloads(), 1);
        const again = await runScript(options);
        assert.deepEqual([again.fields.company.value, again.fields.country.value, again.fields.province.value], ["", "US", "WA"]);
        assert.deepEqual(
          [again.fields.email.value, again.fields.address1.value, again.fields.city.value, again.fields.lastName.value],
          ["typed@example.com", "2 Typed Ave", "Typedtown", "Cart"],
        );
      });
    });

    test("express delivery cannot turn an untouched, unchecked box into a subscription", async (t) => {
      const database = await testDatabase("walletconsent");
      t.after(() => database.drop());
      const { db } = database;
      const app = testApp(db, fakeDeps(new FakeStripe(), { shippingCountries: ["US", "CA"] }));
      t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
        path.startsWith("/orders/status?") ? Response.json({ state: "ready" }) : app.request(path, init));

      for (const [shown, delivered, subscribed] of [["CA", "US", false], ["US", "US", true], ["US", "CA", false]] as const) {
        await t.test(`page ${shown}, wallet ${delivered}`, async () => {
          const shop = await seedShop(db);
          const { orgId } = shop;
          await db.update(shops).set({ country: shown }).where(eq(shops.orgId, orgId));
          await db.insert(checkoutSettings).values({ orgId, emailMarketingPreselectCountries: ["US"] });
          const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
          const path = `/checkouts/cn/${cart.token}`;
          const html = await (await app.request(`${path}?key=${cart.key}`)).text();
          const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
          const sessionId = checkout.stripeSessionId!;
          const checked = /id="f-marketing"[^>]*checked/.test(html);
          assert.match(html, /data-marketing-countries="US"/);
          assert.match(html, new RegExp(`value="${shown}"[^>]*selected`));
          assert.equal(checked, shown === "US");

          let expressConfirm!: (event: object) => Promise<void>;
          const actions = {
            getSession: () => ({}),
            confirm: async () => {
              const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor),
                address: { country: delivered }, paymentIntent: `pi_wallet_${shown}_${delivered}` });
              const response = await deliver(app, orgId, stripeEvent("checkout.session.completed", session));
              assert.equal(response.status, 200);
            },
          };
          const page = await runScript({
            stripeAtStart: true, consent: false, fields: { country: shown }, countries: ["US", "CA"],
            root: { sessionId, shipping: "1", marketingCountries: "US" },
            stripe: () => ({ initCheckoutElementsSdk: () => ({
              ...checkoutStub(async () => ({ type: "ok", actions })),
              createExpressCheckoutElement: () => ({ mount() {}, on(name: string, fn: typeof expressConfirm) {
                if (name === "confirm") expressConfirm = fn;
              } }),
            }) }),
          });
          page.win.location.pathname = path;
          page.win.location.assign = () => {};
          page.marketingBox.checked = checked;
          await expressConfirm({ shippingAddress: { address: { country: delivered } } });
          assert.deepEqual(page.log.errors, []);
          const [customer] = await db.select().from(customers).where(eq(customers.orgId, orgId));
          assert.equal(customer.acceptsMarketing, subscribed);
          const rows = await db.select().from(customerConsents).where(eq(customerConsents.orgId, orgId));
          assert.deepEqual(rows.map((row) => row.state), subscribed ? ["subscribed"] : []);
        });
      }
    });

    test("marketing preselection follows country changes until the first explicit choice, with saves kept in order", async () => {
      const choices: boolean[] = [];
      const realFetch = globalThis.fetch;
      let release!: () => void;
      globalThis.fetch = (async (_url: string, init: { body: string }) => {
        choices.push(JSON.parse(init.body).acceptsMarketing);
        if (choices.length === 1) await new Promise<void>((resolve) => { release = resolve; });
      }) as unknown as typeof fetch;
      try {
        const page = await runScript({ stripeAtStart: false, root: { marketingCountries: "US GB" }, countries: ["CA", "US", "GB"], fields: { country: "CA" } });
        assert.equal(page.marketingBox.checked, false);
        page.fields.country.value = "US";
        page.changeCountry();
        assert.equal(page.marketingBox.checked, true);
        page.fields.country.value = "CA";
        page.changeCountry();
        assert.equal(page.marketingBox.checked, false);
        assert.deepEqual(choices, []);
        page.changeMarketing(true);
        page.changeMarketing(false);
        page.fields.country.value = "GB";
        page.changeCountry();
        assert.equal(page.marketingBox.checked, false);
        await page.flush();
        assert.deepEqual(choices, [true]);
        release();
        await page.flush();
        assert.deepEqual(choices, [true, false]);
      } finally { globalThis.fetch = realFetch; }
    });

    test("the marketing box is saved as it changes, on this checkout's own path, with the session id; a failed save never reaches the shopper; Pay waits for the last save", async () => {
      const posts: { url: string; body: any }[] = [];
      const realFetch = globalThis.fetch;
      let release!: () => void;
      globalThis.fetch = (async (url: string, init: { body: string }) => { posts.push({ url, body: JSON.parse(init.body) }); await new Promise<void>((r) => { release = r; }); throw new Error("offline"); }) as unknown as typeof fetch;
      try {
        const { changeMarketing, flush, log, win } = await runScript({ stripeAtStart: false });
        win.location.pathname = "/checkout/tok";
        changeMarketing(true);
        await flush();
        assert.deepEqual(posts, [{ url: "/checkouts/cn/tok", body: { sessionId: "cs_test_x", acceptsMarketing: true } }]);
        release();
        await flush();
        assert.deepEqual(log.errors, [], "a failed save is silent");
      } finally { globalThis.fetch = realFetch; }
    });

    test("with Stripe.js blocked the country list still swaps the address layout, so the fields work whatever happens to the payment form", async () => {
      const { log, scripts, fail, flush, changeCountry } = await runScript({ stripeAtStart: false });
      fail(scripts[0]);
      await flush();
      changeCountry();
      await flush();
      assert.deepEqual(log.replaced.filter((r) => r[0] === "layout"), [["layout", "US layout"]]);
    });

    test("Stripe is not asked to draw them: no contact or address element is created, and a filled email is handed to the session at once", async () => {
      const updates: string[] = [];
      const { log, flush } = await runScript({
        stripeAtStart: true, email: "ada@example.com",
        stripe: () => ({ initCheckoutElementsSdk: () => checkoutStub(async () => ({ type: "ok", actions: { getSession: () => ({}), updateEmail: async (v: string) => { updates.push(v); return { type: "success" }; } } })) }),
      });
      await flush();
      assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
      assert.deepEqual(updates, ["ada@example.com"]);
      assert.deepEqual(log.errors, []);
    });
  });

  test("a shipment's rate, picked on the page, loads it again with every shipment's pick and the same key (split shipping, SHIP-14)", async () => {
    const page = await runScript({ stripeAtStart: false, root: { shipping: "1" }, fields: { email: "" } });
    page.pickShipment([["0190f000-0000-7000-8000-00000000f001", "rate-overnight"], ["general", "rate:a,b"]]);
    await page.flush();
    assert.equal(page.win.location.search, `?key=SECRET&shipping_rates=${encodeURIComponent("0190f000-0000-7000-8000-00000000f001:rate-overnight,general:rate%3Aa%2Cb")}`);
  });

  test("a subscription's rate, picked on the page, loads it again with that rate and the same key; a one-time page leaves it to Stripe", async () => {
    const sub = await runScript({ stripeAtStart: false, root: { shipping: "1", subscription: "1" }, fields: { email: "" } });
    sub.pickRate("rate-express");
    await sub.flush();
    assert.equal(sub.win.location.search, "?key=SECRET&shipping_rate=rate-express");
    const once = await runScript({ stripeAtStart: false, root: { shipping: "1" }, fields: { email: "" } });
    once.pickRate("shr_1");
    await once.flush();
    assert.equal(once.win.location.search, "?key=SECRET");
  });

  describe("the opt-in address element (checkout.addressAutocomplete)", () => {
    const ADDRESS_FIELDS = { country: "CA", firstName: "", lastName: "", company: "", address1: "", address2: "", city: "", province: "", postalCode: "", phone: "" };
    type Created = { mounted: string; handlers: Record<string, (event: unknown) => void> };
    function fakeCheckout(options: { rejectAddress?: string; sdk?: object } = {}) {
      const created: Created[] = [];
      const updates: unknown[] = [];
      const phones: string[] = [];
      const confirmations: unknown[] = [];
      let wallet: (event: unknown) => void;
      const stripe = () => ({ initCheckoutElementsSdk: () => ({
        ...checkoutStub(async () => ({ type: "ok", actions: {
          getSession: () => ({ canConfirm: true, shippingOption: { id: "standard" } }),
          updateEmail: async () => ({ type: "success" }),
          updatePhoneNumber: async (phone: string) => { phones.push(phone); return { type: "success" }; },
          updateShippingAddress: async (address: unknown) => {
            updates.push(address);
            return options.rejectAddress ? { type: "error", error: { message: options.rejectAddress } } : { type: "success" };
          },
          confirm: (params: unknown) => {
            if (updates.length && created.some((element) => element.mounted)) {
              throw new Error("You called confirm() while the Address Element is mounted, but you previously also called updateShippingAddress(). If you intend to use the value from the Address Element, you should not call updateShippingAddress(). If you intend to use a different value, ensure the Address Element is not mounted by the time you call confirm().");
            }
            confirmations.push(params);
            return new Promise(() => {});
          },
        } })),
        createExpressCheckoutElement: () => ({
          mount() {},
          on(name: string, fn: (event: unknown) => void) { if (name === "confirm") wallet = fn; },
        }),
        createShippingAddressElement: () => {
          const made = {
            mounted: "", handlers: {} as Created["handlers"],
            mount(selector: string) { this.mounted = selector; },
            unmount() { this.mounted = ""; },
            on(name: string, fn: (event: unknown) => void) { this.handlers[name] = fn; },
          };
          created.push(made);
          return made;
        },
        ...options.sdk,
      }) });
      return { stripe, created, updates, phones, confirmations, express: (event: unknown) => wallet(event) };
    }
    async function addressPage(fields: Record<string, string> = {}, options?: Parameters<typeof fakeCheckout>[0]) {
      const sdk = fakeCheckout(options);
      const page = await runScript({ stripeAtStart: true, root: { shipping: "1", addressAutocomplete: "1", phone: "REQUIRED" },
        fields: { ...ADDRESS_FIELDS, email: "ada@example.com", ...fields }, countries: ["CA", "US"], stripe: sdk.stripe });
      return { ...page, ...sdk };
    }
    const picked = { complete: true, value: { name: "Ada Lovelace", address: { line1: "1 King St W", line2: null, city: "Toronto", state: "ON", postal_code: "M5H 1A1", country: "CA" } } };

    const ready = (made: Created) => made.handlers.ready({ elementType: "address" });

    test("a phone error locks Pay until the phone is corrected", async () => {
      const page = await addressPage();
      paymentReady();
      assert.equal(page.pay.disabled, false);
      page.editPhone("555", "focusout");
      assert.equal(page.pay.disabled, true);
      page.editPhone("+14165550100", "input");
      assert.equal(page.pay.disabled, false);
    });

    test("off: no address element is created, whatever Stripe.js offers", async () => {
      const sdk = fakeCheckout();
      await runScript({ stripeAtStart: true, root: { shipping: "1" }, fields: { ...ADDRESS_FIELDS }, countries: ["CA"], stripe: sdk.stripe });
      assert.equal(sdk.created.length, 0);
    });

    test("the Address Element owns shipping through Pay while phone, address and shipping events still sync", async () => {
      const page = await addressPage({ phone: "+14165550100" });
      const { fields, log, created, root } = page;
      assert.equal(created.length, 1);
      assert.equal(created[0].mounted, "#address-element");
      assert.equal(root.dataset.addressElement, undefined, "native fields stay visible until Stripe is ready");
      ready(created[0]);
      assert.equal(root.dataset.addressElement, "ready");
      created[0].handlers.change({ complete: false, value: { address: { line1: "1 Ki" } } });
      assert.equal(fields.address1.value, "", "an address still being typed changes nothing");
      created[0].handlers.change(picked);
      await page.flush();
      assert.deepEqual([fields.firstName.value, fields.lastName.value, fields.address1.value, fields.city.value, fields.province.value, fields.postalCode.value],
        ["Ada", "Lovelace", "1 King St W", "Toronto", "ON", "M5H 1A1"]);
      await page.submit();
      await page.flush();
      assert.deepEqual(log.errors, []);
      assert.equal(page.confirmations.length, 1);
      assert.deepEqual(page.updates, []);
      assert.equal(created[0].mounted, "#address-element");
      assert.deepEqual(page.phones, ["+14165550100"]);
      for (const name of ["checkout_address_info_submitted", "checkout_shipping_info_submitted", "payment_info_submitted"]) {
        assert.equal(log.events.filter((event) => event.name === name).length, 1, name);
      }
    });

    test("an express wallet confirms while the Address Element is mounted", async () => {
      const page = await addressPage();
      ready(page.created[0]);
      page.created[0].handlers.change(picked);
      await page.flush();
      const event = { shippingAddress: { address: { country: "US" } } };
      page.express(event);
      await page.flush();
      assert.deepEqual(page.log.errors, []);
      assert.deepEqual(page.confirmations, [{ expressCheckoutConfirmEvent: event, redirect: "if_required" }]);
      assert.deepEqual(page.updates, []);
      assert.equal(page.created[0].mounted, "#address-element");
    });

    test("a prefilled cart keeps the native address through Pay without mounting Stripe's address form", async () => {
      const page = await addressPage({ lastName: "Cart", address1: "1 Cart St", city: "Cartville" });
      assert.equal(page.created.length, 0);
      assert.equal(page.addressSlot.hidden, true);
      assert.equal(page.root.dataset.addressElement, undefined);
      await page.submit();
      await page.flush();
      assert.equal(page.updates.length, 1);
      assert.equal(page.confirmations.length, 1);
    });

    for (const reason of ["loaderror", "unsupported country", "missing last name", "empty on Pay", "typing before ready"]) {
      test(reason + " leaves one native address form that can pay", async () => {
        const page = await addressPage();
        const [element] = page.created;
        if (reason === "typing before ready") page.fields.address1.value = "1";
        ready(element);
        switch (reason) {
          case "loaderror": element.handlers.loaderror({}); break;
          case "unsupported country":
            element.handlers.change({ ...picked, value: { ...picked.value, address: { ...picked.value.address, country: "FR" } } });
            assert.equal(page.fields.address1.value, "");
            break;
          case "missing last name":
            element.handlers.change({ ...picked, value: { ...picked.value, name: "Ada" } });
            assert.equal(page.fields.lastName.value, "");
            assert.equal(page.fields.address1.value, "1 King St W");
            break;
          case "empty on Pay": await page.submit(); break;
        }
        assert.equal(element.mounted, "");
        assert.equal(page.addressSlot.hidden, true);
        assert.equal(page.root.dataset.addressElement, undefined);
        assert.deepEqual(page.updates, []);
        assert.equal(page.confirmations.length, 0);
        page.fields.address1.value = "2 Front St";
        page.fields.lastName.value = "Byron";
        ready(element);
        element.handlers.change(picked);
        await page.submit();
        await page.flush();
        assert.equal(page.root.dataset.addressElement, undefined);
        assert.equal(page.fields.address1.value, "2 Front St", "late events cannot replace a native edit");
        assert.equal(page.updates.length, 1);
        assert.equal(page.confirmations.length, 1);
      });
    }

    test("Pay retries a failed decline and cannot confirm against a stale marketing default", async () => {
      const { stripe, confirmations } = fakeCheckout();
      const requests: boolean[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)).acceptsMarketing);
        return new Response(null, { status: requests.length <= 2 ? 503 : 204 });
      };
      try {
        const page = await runScript({ stripeAtStart: true, root: { marketingCountries: "CA" },
          fields: { email: "ada@example.com" }, stripe });
        await page.flush();
        page.changeMarketing(false);
        await page.submit();
        await page.flush();
        assert.deepEqual(requests, [false, false]);
        assert.equal(confirmations.length, 0);
        assert.match(page.shown(), /email preference/);
        await page.submit();
        await page.flush();
        assert.deepEqual(requests, [false, false, false]);
        assert.equal(confirmations.length, 1);
      } finally { globalThis.fetch = realFetch; }
    });

    test("on: Pay while a new address is half-typed in the element does not pay with the old one; the fields come back with a message", async () => {
      const page = await addressPage();
      const { created, confirmations } = page;
      ready(created[0]);
      created[0].handlers.change(picked);
      await page.flush();
      assert.equal(page.fields.address1.value, "1 King St W");
      assert.equal(page.root.dataset.addressElement, "ready");
      created[0].handlers.change({ complete: false, value: { name: "Ada Lovelace", address: { line1: "99 Que", country: "CA" } } });
      await page.flush();
      await page.submit();
      await page.flush();
      assert.equal(confirmations.length, 0, "the hidden old address is not paid with");
      assert.equal(page.root.dataset.addressElement, undefined, "the fields, with the address they hold, are in view");
      assert.equal(page.log.errors.length, 1, page.log.errors.join(" | "));
      assert.match(page.log.errors[0], /address/i);
      assert.equal(created[0].mounted, "");
      assert.equal(page.addressSlot.hidden, true);
      assert.deepEqual(page.updates, []);
      await page.flush();
      await page.submit();
      await page.flush();
      assert.equal(page.updates.length, 1, "reconfirming the previous address now requires a native update");
      assert.equal(confirmations.length, 1, "a finished address pays");
    });

    test("on: an address the session refuses brings the fields back, with its message once", async () => {
      const page = await addressPage({}, { rejectAddress: "Address rejected" });
      const { created, confirmations } = page;
      ready(created[0]);
      created[0].handlers.loaderror({});
      page.fields.address1.value = "1 King St W";
      page.fields.lastName.value = "Lovelace";
      await page.submit();
      assert.equal(page.root.dataset.addressElement, undefined, "the fields are in view");
      assert.deepEqual(page.log.errors, ["Address rejected"]);
      await page.submit();
      await page.flush();
      assert.equal(confirmations.length, 0);
      assert.equal(page.root.dataset.addressElement, undefined);
      assert.deepEqual(page.log.errors, ["Address rejected"], "Pay with the same refused address does not ask again or show the message again");
      page.fields.address1.value = "2 King St W";
      await page.submit();
      await page.flush();
      assert.deepEqual(page.log.errors, ["Address rejected", "Address rejected"], "a changed address is sent again, and its refusal shown");
      assert.equal(confirmations.length, 0);
    });

    test("checkout.css hides the page's address fields under the mark, but never the phone or the company", () => {
      const css = readFileSync(new URL("checkout.css", ASSETS), "utf8");
      assert.match(css, /#checkout-root\[data-address-element="ready"\] \.field-country,\s*#checkout-root\[data-address-element="ready"\] #delivery-fields \.field:not\(\.field-phone\):not\(\.field-company\) \{ display: none; \}/);
    });

    test("on, but the element cannot be made (an older Stripe.js, or a mount that throws): the fields stay, the payment form still mounts, nothing is shown", async () => {
      for (const extra of [{ createShippingAddressElement: undefined }, { createShippingAddressElement: () => ({ mount() { throw new Error("no slot"); }, on() {} }) }]) {
        const { flush, log } = await runScript({ stripeAtStart: true, root: { shipping: "1", addressAutocomplete: "1" }, fields: { ...ADDRESS_FIELDS }, countries: ["CA"], stripe: fakeCheckout({ sdk: extra }).stripe });
        await flush();
        paymentReady();
        assert.deepEqual(log.errors, []);
      }
    });
  });

  describe("the order summary's discount code box", () => {
    test("a refused discount blocks payment until cleared, even when payment becomes ready later", async () => {
      await withFetch({ status: 422, body: { error: "Expired" } }, async () => {
        const page = await runScript({ stripeAtStart: true });
        page.submitDiscount("EXPIRED");
        await page.flush();
        paymentReady();
        assert.equal(page.pay.disabled, true);
        page.typeDiscount("");
        assert.equal(page.pay.disabled, false);
        assert.equal(page.discountError.textContent, "");
      });
    });

    test("Apply is disabled when blank and while busy, then active again after a refusal", async () => {
      await withFetch({ status: 422, body: { error: "Expired" } }, async (posts) => {
        const page = await runScript({ stripeAtStart: false });
        assert.equal(page.discountApply.disabled, true);
        page.typeDiscount("   ");
        page.submitDiscount("   ");
        assert.equal(posts.length, 0);
        assert.equal(page.discountApply.disabled, true);
        page.typeDiscount("EXPIRED");
        assert.equal(page.discountApply.disabled, false);
        page.submitDiscount("EXPIRED");
        assert.equal(page.discountApply.disabled, true);
        await page.flush();
        assert.equal(page.discountApply.disabled, false);
      });
    });
    const withFetch = async (answer: { status: number; body: unknown }, run: (posts: { url: string; body: any }[]) => Promise<void>) => {
      const posts: { url: string; body: any }[] = [];
      const real = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: { body: string; headers: Record<string, string> }) => {
        posts.push({ url, body: JSON.parse(init.body) });
        assert.equal(init.headers["Content-Type"], "application/json");
        return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
      }) as unknown as typeof fetch;
      try { await run(posts); } finally { globalThis.fetch = real; }
    };

    test("Apply posts the code with the cart's key and this page's session, then loads the page again; Remove posts remove", async () => {
      await withFetch({ status: 200, body: { discountCodes: ["SAVE10"] } }, async (posts) => {
        const { submitDiscount, clickRemove, flush, reloads } = await runScript({ stripeAtStart: false });
        submitDiscount(" SAVE10 ");
        await flush();
        assert.deepEqual(posts, [{ url: "/checkouts/cn/tok/discount", body: { key: "SECRET", sessionId: "cs_test_x", code: " SAVE10 ", remove: false } }]);
        assert.equal(reloads(), 1, "the reload starts the session priced from the cart");
        clickRemove("SAVE10");
        await flush();
        assert.equal(posts.length, 1, "nothing more while the page is reloading");
      });
      await withFetch({ status: 200, body: { discountCodes: [] } }, async (posts) => {
        const { clickRemove, flush } = await runScript({ stripeAtStart: false });
        clickRemove("SAVE10");
        await flush();
        assert.deepEqual(posts.map((p) => p.body.remove), [true]);
      });
    });

    test("a refused code is said in the box and the page stays; any other failure gets a plain message", async () => {
      await withFetch({ status: 422, body: { error: "Enter a valid discount code" } }, async () => {
        const { submitDiscount, flush, reloads, discountError, discountInput } = await runScript({ stripeAtStart: false });
        submitDiscount("NOPE");
        await flush();
        assert.equal(discountError.textContent, "Enter a valid discount code");
        assert.equal(discountInput.focused, true);
        assert.equal(reloads(), 0);
      });
      await withFetch({ status: 404, body: { error: "Not found" } }, async () => {
        const { submitDiscount, flush, discountError } = await runScript({ stripeAtStart: false });
        submitDiscount("SAVE10");
        await flush();
        assert.equal(discountError.textContent, "Your discount could not be changed. Please try again.");
      });
    });
  });

  describe("when Stripe.js loaded but starting fails", () => {
    const cases: [string, (message: string) => unknown][] = [
      ["initCheckoutElementsSdk throws", (message) => ({ initCheckoutElementsSdk: () => { throw new Error(message); } })],
      ["a mount throws", (message) => ({ initCheckoutElementsSdk: () => ({ ...checkoutStub(async () => ({ type: "ok" })), createPaymentElement: () => ({ mount() { throw new Error(message); } }) }) })],
      ["loadActions answers with an error", (message) => ({ initCheckoutElementsSdk: () => checkoutStub(async () => ({ type: "error", error: { message } })) })],
    ];
    for (const [name, make] of cases) {
      test(`${name}: shows Stripe's own message, not the load message, records checkout_error with the reason, and offers no Try again`, async () => {
        const message = "Invalid value for initCheckoutElementsSdk(): the session cs_test_x_secret_y has expired, buyer@example.com";
        const { log, retry, loading, pay } = await runScript({ stripeAtStart: true, stripe: () => make(message) });
        assert.equal(log.errors.at(-1), message);
        assert.ok(!LOAD_MESSAGE.test(log.errors.at(-1) ?? ""));
        const errors = log.events.filter((e) => e.name === "checkout_error");
        assert.equal(errors.length, 1);
        assert.equal(errors[0].data.reason, "Invalid value for initCheckoutElementsSdk(): the session [removed] has expired, [removed]");
        assert.ok(!JSON.stringify(errors[0]).includes("cs_test_x_secret_y") && !JSON.stringify(errors[0]).includes("buyer@"));
        assert.equal(retry.hidden, true, "a retry would mount Stripe's elements a second time");
        assert.equal(loading.hidden, true);
        assert.equal(pay.disabled, true);
      });
    }

    test("the start error is also reported when Stripe.js arrived late, and a load failure records its own checkout_error", async () => {
      const late = await runScript({ stripeAtStart: false, stripe: () => ({ initCheckoutElementsSdk: () => { throw new Error("boom"); } }) });
      late.finish(late.scripts[0]);
      await late.flush();
      assert.equal(late.log.errors.at(-1), "boom");
      assert.deepEqual(late.log.events.filter((e) => e.name === "checkout_error").map((e) => e.data.reason), ["boom"]);
      const blocked = await runScript({ stripeAtStart: false });
      blocked.fail(blocked.scripts[0]);
      await blocked.flush();
      blocked.fail(blocked.scripts[1]);
      await blocked.flush();
      assert.deepEqual(blocked.log.events.filter((e) => e.name === "checkout_error").map((e) => e.data.reason), ["payment script did not load"], "a blocked Stripe.js is recorded now (the watchdog)");
    });

    test("without analytics consent the start error is still shown and nothing is recorded", async () => {
      const { log } = await runScript({ stripeAtStart: true, consent: false, stripe: () => ({ initCheckoutElementsSdk: () => { throw new Error("boom"); } }) });
      assert.equal(log.errors.at(-1), "boom");
      assert.deepEqual(log.events, []);
    });
  });

  // P2B.3 (ADR §7): checkout.js is the provider-agnostic shell; the provider's adapter comes from a closed registry, lazily.
  describe("the provider adapter", () => {
    const stub = (overrides: Record<string, unknown> = {}) => () => ({ initCheckoutElementsSdk: () => ({ ...checkoutStub(), ...overrides }) });

    test("a page names no provider: the Stripe adapter is loaded lazily from the registry and starts Stripe", async () => {
      const { log } = await runScript({ stripeAtStart: true, root: {} });
      assert.deepEqual(log.stripeKeys, ["pk_test_x"]);
      assert.deepEqual(log.errors, []);
    });

    test("a provider with no shipped adapter is refused, never looked up: the load message, Try again, Pay now disabled and no SDK script", async () => {
      for (const provider of ["braintree", "adyen", "constructor", "__proto__", "../stripe"]) {
        const { log, retry, pay, scripts } = await runScript({ stripeAtStart: false, root: { paymentProvider: provider } });
        assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE, provider);
        assert.equal(retry.hidden, false, provider);
        assert.equal(pay.disabled, true, `${provider}: the submit lock stays closed without a mounted form`);
        assert.equal(scripts.length, 0, `${provider}: no SDK script is inserted`);
        assert.deepEqual(log.stripeKeys, [], provider);
        assert.deepEqual(log.events.filter((e) => e.name === "checkout_error").map((e) => e.data.reason), ["payment script did not load"], provider);
      }
    });

    test("data-provider-src is used only when it is exactly the provider's own hashed path on this server", async () => {
      // Anything else is ignored, and the registry's own module loads (Stripe starts).
      for (const src of ["https://evil.example/stripe.js", "//evil.example/checkout-assets/providers/stripe.0123456789ab.js", "/checkout-assets/providers/stripe.js?x=1",
        "/checkout-assets/providers/braintree.0123456789ab.js", "data:text/javascript,export function createAdapter(){}", "/checkout-assets/providers/stripe.0123456789ab.js#x"]) {
        const { log } = await runScript({ stripeAtStart: true, root: { providerSrc: src } });
        assert.deepEqual(log.stripeKeys, ["pk_test_x"], src);
        assert.deepEqual(log.errors, [], src);
      }
      // The exact hashed path is imported: in this harness it is no file, so the import fails and the page shows the load message instead.
      const { log, pay } = await runScript({ stripeAtStart: true, root: { providerSrc: "/checkout-assets/providers/stripe.0123456789ab.js" } });
      assert.deepEqual(log.stripeKeys, []);
      assert.match(log.errors.at(-1) ?? "", LOAD_MESSAGE);
      assert.equal(pay.disabled, true);
    });

    test("an adapter whose SDK fails keeps Pay now locked: submit does nothing without the session's actions", async () => {
      const page = await runScript({ stripeAtStart: false });
      page.fail(page.scripts[0]);
      await page.flush();
      page.fail(page.scripts[1]);
      await page.flush();
      await page.submit();
      assert.equal(page.pay.disabled, true);
      assert.match(page.log.errors.at(-1) ?? "", LOAD_MESSAGE);
    });

    test("Express Checkout shows the express row when either payload name lists a wallet (anyWallet), and hides it when neither does", async () => {
      const express = { hidden: true };
      let changed: (event: object) => void = () => {};
      const page = await runScript({
        stripeAtStart: true,
        stripe: stub({ createExpressCheckoutElement: () => ({ mount() {}, on(name: string, fn: (event: object) => void) { if (name === "availablepaymentmethodschange") changed = fn; } }) }),
      });
      // The harness's querySelector hands back a fresh stand-in per call, so read the row through the adapter's hook instead: it sets #express.hidden.
      const doc = (globalThis as any).document;
      const original = doc.querySelector;
      doc.querySelector = (selector: string) => (selector === "#express" ? express : original(selector));
      try {
        changed({ availablePaymentMethods: { applePay: true } });
        assert.equal(express.hidden, false);
        changed({});
        assert.equal(express.hidden, true);
        changed({ paymentMethods: { link: true } });
        assert.equal(express.hidden, false, "the older payload name still counts");
      } finally {
        doc.querySelector = original;
      }
      assert.deepEqual(page.log.errors, []);
    });

    test("the adapter itself refuses updateShippingAddress while its Address Element is mounted, and allows it once the page's fields take over", async () => {
      const { createAdapter } = await import(new URL("providers/stripe.js", ASSETS).href);
      const calls: string[] = [];
      const element = { mount() { calls.push("mount"); }, unmount() { calls.push("unmount"); }, on() {} };
      const slot = { hidden: false };
      const root = { dataset: { addressAutocomplete: "1" } as Record<string, string> };
      const saved = { window: (globalThis as any).window, document: (globalThis as any).document };
      Object.assign(globalThis, {
        window: { Stripe: () => ({ initCheckoutElementsSdk: () => ({
          createExpressCheckoutElement: () => ({ mount() {}, on() {} }), createPaymentElement: () => ({ mount() {}, on() {} }),
          createShippingAddressElement: () => element, on() {},
          loadActions: async () => ({ type: "success", actions: { updateShippingAddress: async () => { calls.push("update"); return { type: "success" }; }, confirm: async (p: unknown) => { calls.push(`confirm:${JSON.stringify(p)}`); return {}; } } }),
        }) }) },
        document: { querySelector: (s: string) => (s === "#address-element" ? slot : null) },
      });
      try {
        const adapter = createAdapter({ root, publishableKey: "pk_test_x", clientSecret: "cs_x_secret_y", loadError: "x", addressAutocomplete: true });
        await adapter.mount();
        assert.equal(adapter.addressElementMounted(), true);
        await assert.rejects(adapter.updateShippingAddress({ country: "CA" }), /owns the delivery address/);
        assert.deepEqual(calls, ["mount"], "Stripe was never asked");
        adapter.releaseAddressElement();
        assert.equal(slot.hidden, true);
        await adapter.updateShippingAddress({ country: "CA" });
        await adapter.confirm({}, { inPlace: true });
        assert.deepEqual(calls, ["mount", "unmount", "update", 'confirm:{"redirect":"if_required"}']);
        adapter.destroy();
        assert.equal(adapter.hasActions(), false, "a destroyed adapter holds no session");
      } finally {
        Object.assign(globalThis, saved);
      }
    });
  });
});


for (const provider of ["nmi", "authorizenet"] as const) {
  test(`${provider} mounts only gateway fields and posts only the single-use credential to its checkout`, async t => {
    const { createAdapter } = await import(new URL(`providers/${provider}.js`, ASSETS).href);
    const grantPath = "/checkouts/cn/cart/grant";
    const sessionId = "session", revision = "session.1", handle = "a".repeat(64);
    const payment = { replaceChildren() {}, append() {} };
    const root = {
      dataset: { revision, sessionId, providerConfig: JSON.stringify({ provider, grantPath, handle, live: false }) },
      querySelector: (s: string) => s === "#payment-element" ? payment : {},
    };
    let response!: (r: object) => void;
    const attributes = new Map<string, string>();
    const win: Record<string, (r: object) => void> = {};
    Object.assign(win, { CollectJS: {
      configure(opts: { variant: string; fields: object; callback: typeof response; fieldsAvailableCallback(): void }) {
        assert.equal(opts.variant, "inline");
        assert.deepEqual(Object.keys(opts.fields), ["ccnumber", "ccexp", "cvv"]);
        response = opts.callback;
        opts.fieldsAvailableCallback();
      },
      startPaymentRequest() { response({ token: "token", card: { ignored: true } }); },
    } });
    const doc = {
      createElement(name: string) {
        assert.ok(["script", "div", "button"].includes(name));
        return { setAttribute(k: string, v: string) { attributes.set(k, v); }, remove() {} };
      },
      head: { appendChild(script: { src: string; onload(): void }) {
        assert.equal(script.src, provider === "nmi" ? "https://secure.networkmerchants.com/token/Collect.js" :
          "https://jstest.authorize.net/v3/AcceptUI.js");
        script.onload();
      } },
    };
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    t.after(() => {
      for (const key of ["window", "document", "location"]) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    });
    Object.assign(globalThis, { document: doc, window: win, location: { search: "?key=cartkey" } });
    const posts: object[] = [];
    const request = async (path: string, init: RequestInit) => {
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.equal(init.credentials, "omit");
      posts.push({ path, ...JSON.parse(String(init.body)) });
      return Response.json(path === grantPath
        ? { provider, revision, live: false, tokenizationKey: "public", clientKey: "public", apiLoginId: "login" }
        : { state: "pending" });
    };
    const adapter = createAdapter({ root, request, loadError: "failed" });
    await adapter.ready();
    const controls = await adapter.mount();
    controls.onExpressConfirm(() => assert.fail());
    await adapter.update(revision);
    const opaqueData = { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "token" };
    const handler = attributes.get("data-responseHandler");
    if (provider === "nmi") {
      assert.equal(attributes.get("data-tokenization-key"), "public");
      assert.equal(attributes.get("data-variant"), "inline");
    } else {
      assert.ok(handler);
      await assert.rejects(adapter.confirm());
      win[handler]({ messages: { resultCode: "Ok" }, opaqueData: { ...opaqueData, ignored: true }, ignored: true });
    }
    const email = "buyer@example.org";
    await adapter.updateEmail(email);
    assert.equal(await adapter.confirm(), "pending");
    const proof = { sessionId, revision, key: "cartkey" };
    assert.deepEqual(posts, [{ path: grantPath, ...proof },
      { path: "/checkouts/cn/cart/confirm", ...proof, email, ...(provider === "nmi" ? { payment_token: "token" } : { opaqueData }) }]);
    await assert.rejects(adapter.update("stale"));
    if (handler) assert.equal(win[handler], undefined);
    await assert.rejects(adapter.confirm());
    assert.equal(posts.length, 2);
  });
}

for (const provider of ["nmi", "authorizenet"] as const) {
  for (const ddp of [false, true]) test(`${provider}${ddp ? " DDP" : ""} checkout serves a hashed adapter, grants public keys and confirms one revision`, async t => {
    const { db, drop } = await testDatabase("hostedcard");
    t.after(drop);
    const landed = ddp ? await zonosCart(db) : undefined;
    const shop = landed?.shop ?? await seedShop(db);
    const { orgId } = shop;
    const account = await registerPaymentAccount(db, orgId, { paymentProvider: provider, live: false, accepting: true, merchantRef: "test-login" });
    const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "test-cad", currency: "CAD" });
    await db.update(shops).set({ defaultPaymentProvider: provider, defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
    const route = { orgId, paymentProvider: provider, accountId: account.id, merchantAccountId: child.id, live: false };
    const common = { environment: "sandbox" as const, currency: "CAD" };
    const nmi = { ...common, tokenizationKey: "public-token", securityKey: "private-key", webhookSigningKey: "signing" };
    const authorizenet = { ...common, clientKey: "public-client", transactionKey: "private-key", signatureKey: "ab".repeat(64), apiLoginId: "test-login" };
    const fake = new FakeAuthorizeNet(authorizenet);
    fake.holdNext = !ddp;
    const gateway = provider === "nmi"
      ? nmiGateway(db, route, nmi, { fetch: new FakeNmi(nmi.securityKey, nmi.webhookSigningKey).fetch })
      : authorizeNetGateway(db, route, authorizenet, { fetch: fake.fetch });
    const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: provider, CHECKOUT_SHIPPING_COUNTRIES: "CA" }), nmi, authorizenet };
    const app = testApp(db, { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId });
    const email = "buyer@example.org";
    const cart = landed?.cart ?? await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], email,
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const open = () => app.request(`${path}?key=${cart.key}`);
    const response = await (landed ? withLandedCostPort(landed.port, open) : open());
    const page = await response.text();
    assert.equal(response.status, 200);
    assert.ok(page.includes(providerAdapterUrl(provider)!));
    assert.doesNotMatch(page, /private-key|public-client|public-token/);
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
    const { handle } = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
    const proof = { key: cart.key, sessionId: attr("session-id"), revision: attr("revision") };
    const post = (action: string, extra = {}, origin = "http://localhost") => app.request(path + "/" + action, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ ...proof, ...extra }),
    });
    assert.equal((await post("grant", {}, "https://other.example")).status, 403);
    assert.equal((await post("grant", { key: "wrong" })).status, 404);
    assert.equal((await post("grant", { revision: "wrong" })).status, 409);
    const grant = await post("grant");
    assert.equal(grant.headers.get("cache-control"), "no-store");
    assert.deepEqual(await grant.json(), { provider, revision: proof.revision, live: false,
      ...(provider === "nmi" ? { tokenizationKey: nmi.tokenizationKey } : { clientKey: authorizenet.clientKey, apiLoginId: authorizenet.apiLoginId }) });
    const payload = provider === "nmi" ? { email, payment_token: "token" }
      : { email, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "token" } };
    assert.equal((await post("confirm", { ...payload, cardNumber: "ignored" })).status, 400);
    assert.deepEqual(await (await post("confirm", payload)).json(), { state: "pending" });
    assert.ok((await post("confirm", payload)).status >= 400);
    const count = provider === "nmi" || ddp ? 1 : 0;
    if (ddp) {
      assert.match(page, /Duties and import taxes included/);
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
      const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
      assert.equal(checkout.landedCostMode, "ddp");
      assert.ok(landedMinor(checkout) > 0n);
      assert.equal(checkout.totalMinor, sumMinor([2500n, landedMinor(checkout)]));
      assert.equal(order.providerAmountTotalMinor, checkout.totalMinor);
      assert.equal(order.totalMinor, checkout.totalMinor);
    }
    assert.equal((await db.select().from(orders)).length, count);
    assert.equal((await db.select().from(paymentTransactions)).length, count);
    const thanks = await app.request(`/orders/thanks?checkout_handle=${handle}`);
    assert.equal(thanks.status, 200);
    if (provider === "authorizenet" && !ddp) {
      assert.match(thanks.headers.get("content-security-policy")!, /connect-src 'self'/);
      assert.match(await thanks.text(), /pending\.js/);
    }
  });
}

test("Braintree verifies a card directly in a cross-origin iframe", { timeout: 5000 }, t => verifyChallengeFlow(t, "iframe"));
test("Braintree verifies a card with a fresh popup grant after a blocked iframe", { timeout: 5000 }, t => verifyChallengeFlow(t, "popup"));

async function verifyChallengeFlow(t: TestContext, expected: "iframe" | "popup") {
  const { createHash } = await import("node:crypto");
  const { runInNewContext } = await import("node:vm");
  const { createAdapter } = await import(new URL("providers/braintree.js", ASSETS).href);
  const checkoutOrigin = "https://pay.example", challengeOrigin = "https://verify.test";
  const path = "/checkouts/cn/cart";
  const challengeUrl = (mode: string) => challengeOrigin + path + "/3ds?c=" + mode + ".signed";
  const fallback = expected === "popup";
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const calls: string[] = [];
  const receive = (target: EventTarget, source: object, origin: string, data: object) =>
    target.dispatchEvent(Object.assign(new Event("message"), { source, origin, data }));
  const parent = Object.assign(new EventTarget(), {
    braintree: {
      client: { create: () => ({}) },
      hostedFields: { create: () => ({ tokenize: () => ({ nonce: "original" }) }) },
    },
    open(url: string) {
      assert.ok(fallback);
      assert.equal(url, "about:blank");
      return peer;
    },
    postMessage(data: Record<string, unknown>, target: string) {
      assert.equal(target, checkoutOrigin);
      if (data.type === "archway:3ds:result") {
        receive(parent, {}, challengeOrigin, { ...data, verifiedNonce: "wrong-window" });
        receive(parent, peer, checkoutOrigin, { ...data, verifiedNonce: "wrong-origin" });
        receive(parent, peer, challengeOrigin, { ...data, challengeToken: fallback ? "iframe" : "stale", verifiedNonce: "stale" });
      }
      receive(parent, peer, challengeOrigin, data);
    },
  });
  const peer = Object.assign(new EventTarget(), {
    opener: fallback ? parent : null, closed: false, close() { this.closed = true; },
    document: { createElement: () => ({
      href: "", referrerPolicy: "",
      click() {
        assert.equal(this.href, challengeUrl("popup"));
        assert.equal(this.referrerPolicy, "no-referrer");
        loadChallenge();
      },
    }) },
    braintree: {
      client: { create(options: { authorization: string }) {
        assert.equal(options.authorization, "client-token");
        calls.push("client");
        return {};
      } },
      threeDSecure: { create(options: { version: number }) {
        assert.equal(options.version, 2);
        return { verifyCard(input: { nonce: string; amount: string; bin: string; challengeRequested: boolean;
          onLookupComplete(data: object, next: () => void): void }) {
          assert.equal(input.nonce, "original");
          assert.equal(input.bin, "123456");
          assert.equal(input.amount, "12.34");
          assert.equal(input.challengeRequested, true);
          input.onLookupComplete({}, () => calls.push("lookup"));
          return { nonce: "verified" };
        } };
      } },
    },
    postMessage(data: Record<string, unknown>, target: string) {
      assert.equal(target, challengeOrigin);
      if (data.type === "archway:3ds:hello") {
        receive(peer, {}, checkoutOrigin, data);
        receive(peer, parent, "https://wrong.test", data);
        receive(peer, parent, checkoutOrigin, data);
        return;
      }
      assert.equal(data.challengeToken, expected);
      assert.ok(!("key" in data));
      receive(peer, {}, checkoutOrigin, { ...data, nonce: "wrong-window" });
      receive(peer, parent, challengeOrigin, { ...data, nonce: "wrong-origin" });
      receive(peer, parent, checkoutOrigin, { ...data, challengeToken: fallback ? "iframe" : "stale", nonce: "stale" });
      receive(peer, parent, checkoutOrigin, data);
    },
  });
  Object.assign(peer, { parent: fallback ? peer : parent });
  function loadChallenge() {
    runInNewContext(readFileSync(new URL("providers/braintree-3ds.js", ASSETS), "utf8"),
      { window: peer, document: challengeDoc, location: { origin: challengeOrigin }, crypto, URL, TextEncoder });
  }
  const challengeDoc = {
    currentScript: { nonce: "fresh", dataset: { originHash: hash(checkoutOrigin), channel: hash(expected) } },
    createElement: () => ({ setAttribute() {} }),
    head: { appendChild(tag: { nonce: string; src: string; onload(): void }) {
      assert.equal(tag.nonce, "fresh");
      calls.push(tag.src);
      tag.onload();
    } },
  };
  const frameWindow = fallback ? { postMessage() { assert.fail("blocked frame received credentials"); } } : peer;
  class Element extends EventTarget {
    tag: string;
    contentWindow = frameWindow;
    textContent = "";
    src = "";
    referrerPolicy = "";
    sandbox = "";
    children: Element[] = [];
    constructor(tag: string) { super(); this.tag = tag; }
    setAttribute(key: string, value: string) { if (key === "sandbox") this.sandbox = value; }
    append(...nodes: Element[]) { this.children.push(...nodes); }
    remove() { calls.push("removed"); }
    replaceChildren() {}
    showModal() {
      const first = this.children[0];
      if (first.tag === "iframe") {
        assert.equal(first.src, challengeUrl("iframe"));
        assert.equal(first.referrerPolicy, "no-referrer");
        assert.equal(first.sandbox, "allow-scripts allow-forms allow-same-origin allow-popups");
        receive(parent, frameWindow, "null", { type: "archway:3ds:ready", channel: hash("iframe") });
        if (fallback) first.dispatchEvent(new Event("error"));
        else loadChallenge();
      } else first.dispatchEvent(new Event("click"));
    }
  }
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  t.after(() => {
    for (const key of ["window", "document", "location"]) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, { window: parent, location: { search: "?key=secret", origin: checkoutOrigin },
    document: { createElement: (tag: string) => new Element(tag), body: new Element("body") } });
  const proof = { sessionId: "session", revision: "v1", key: "secret" };
  const root = { querySelector: () => new Element("div"),
    dataset: { sessionId: proof.sessionId, revision: proof.revision, providerConfig: JSON.stringify({
      provider: "braintree", methods: ["card", "fastlane"], grantPath: path + "/grant", handle: "handle",
      threeDSecure: { required: true, challengeOrigin, startPath: path + "/3ds-start" },
    }) } };
  const request = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.credentials, "omit");
    if (url === path + "/grant") {
      assert.deepEqual(body, proof);
      return Response.json({ provider: "braintree", revision: "v1", merchantAccountId: "account", clientToken: "client-token" });
    }
    if (url === path + "/3ds-start") {
      assert.equal(body.nonce, "original");
      const mode = body.mode ?? "iframe";
      calls.push(mode);
      return Response.json({ mode, challengeToken: mode, challengeUrl: challengeUrl(mode), checkoutOrigin, amount: "12.34", bin: "123456" });
    }
    assert.equal(url, path + "/confirm");
    assert.deepEqual(body, { ...proof, nonce: "verified", originalNonce: "original", challengeToken: expected, email: "buyer@example.org" });
    calls.push("confirm");
    return Response.json({ state: "pending" });
  };
  const adapter = createAdapter({ root, request, loader: (name: string) => calls.push(name) });
  await adapter.ready();
  await adapter.mount();
  await adapter.updateEmail("buyer@example.org");
  assert.equal(await adapter.confirm(), "pending");
  const sdk = "https://js.braintreegateway.com/web/3.147.0/js/";
  assert.deepEqual(calls, ["client", "card", "iframe", ...(fallback ? ["removed", "popup"] : []),
    sdk + "client.min.js", sdk + "three-d-secure.min.js",
    "client", "lookup", "removed", "confirm"]);
  assert.equal(peer.closed, fallback);
}

test("PayPal Smart Buttons load the partner SDK, filter eligibility and submit only the frozen order", async t => {
  const { createAdapter } = await import(new URL("providers/paypal.js", ASSETS).href);
  const grantPath = "/checkouts/cn/cart/grant", sessionId = "ORDER123", revision = sessionId + ".1";
  const cspNonce = "n".repeat(32), provider = "paypal", handle = "a".repeat(64);
  let submits = 0;
  const pay = { form: { requestSubmit() { submits++; } } };
  const payment = { replaceChildren() {}, appendChild() {} };
  const root = {
    dataset: { revision, sessionId, cspNonce, providerConfig: JSON.stringify({ provider, grantPath, handle, live: false }) },
    querySelector: (selector: string) => selector === "#pay" ? pay : payment,
  };
  type Button = { fundingSource: string; createOrder(): string; onApprove(data: { orderID: string }): void };
  const rendered: Button[] = [];
  const paypal = { Buttons(options: Button) {
    let checked = false;
    return {
      isEligible() { checked = true; return options.fundingSource !== "venmo"; },
      render() {
        assert.ok(checked);
        assert.notEqual(options.fundingSource, "venmo");
        rendered.push(options);
      },
      close() {},
    };
  } };
  const doc = {
    createElement() { return { setAttribute(k: string, value: string) { assert.equal(k, "data-csp-nonce"); assert.equal(value, cspNonce); } }; },
    head: { appendChild(script: { src: string; nonce: string; onload(): void }) {
      const url = new URL(script.src);
      assert.equal(url.origin + url.pathname, "https://www.paypal.com/sdk/js");
      assert.equal(url.searchParams.get("merchant-id"), "SELLER");
      assert.equal(url.searchParams.get("client-id"), "platform");
      assert.equal(url.searchParams.get("intent"), "authorize");
      assert.equal(url.searchParams.get("enable-funding"), "paylater,venmo");
      assert.equal(script.nonce, cspNonce);
      script.onload();
    } },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  t.after(() => {
    for (const key of ["window", "document", "location"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.assign(globalThis, { document: doc, window: { paypal }, location: { search: "?key=cartkey" } });
  const posts: object[] = [];
  const request = async (path: string, init: RequestInit) => {
    posts.push({ path, ...JSON.parse(String(init.body)) });
    return Response.json(path === grantPath ? { provider, revision, live: false, currency: "USD", clientId: "platform",
      merchantId: "SELLER", funding: ["paypal", "paylater", "venmo"], intent: "authorize" } : { state: "pending" });
  };
  const adapter = createAdapter({ root, request, loadError: "failed" });
  await adapter.ready();
  await adapter.mount();
  await adapter.updateEmail("buyer@example.com");
  assert.deepEqual(rendered.map(button => button.fundingSource), ["paypal", "paylater"]);
  const button = rendered[0];
  assert.equal(button.createOrder(), sessionId);
  assert.throws(() => button.onApprove({ orderID: "WRONG" }));
  assert.equal(submits, 0);
  button.onApprove({ orderID: sessionId });
  assert.equal(submits, 1);
  assert.equal(await adapter.confirm(), "pending");
  assert.deepEqual(posts, [
    { path: grantPath, key: "cartkey", sessionId, revision },
    { path: "/checkouts/cn/cart/confirm", key: "cartkey", sessionId, revision, orderID: sessionId, email: "buyer@example.com" },
  ]);
  adapter.destroy();
});
