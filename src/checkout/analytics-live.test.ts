// What checkout.js reports while the shopper changes the order. The figures of an event are the Stripe session's at the time (not the
// snapshot the page was drawn with), and one shipping choice is one checkout_shipping_info_submitted, however many change events Stripe sends
// while it applies it. checkout.js runs here against a small stand-in for the browser and for Stripe's Checkout Elements SDK; all data is made up.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

const ASSETS = new URL("./assets/", import.meta.url);

type Session = Record<string, unknown>;
/** A Stripe session in Checkout Elements' shape: amounts carry minorUnitsAmount, the divisor says how many minor units make one major. */
const session = (option: { id: string; minor: number } | null, taxMinor: number, totalMinor: number) => ({
  minorUnitsAmountDivisor: 100,
  canConfirm: true,
  shippingOptions: [{ id: "shr_standard", displayName: "Standard", amount: { amount: "$5.99", minorUnitsAmount: 599 } }, { id: "shr_expedited", displayName: "Expedited", amount: { amount: "$12.99", minorUnitsAmount: 1299 } }],
  shipping: option ? { shippingOption: { id: option.id, amount: { minorUnitsAmount: option.minor } } } : null,
  total: {
    shippingRate: { amount: option ? `$${(option.minor / 100).toFixed(2)}` : "$0.00", minorUnitsAmount: option?.minor ?? 0 },
    taxExclusive: { amount: "", minorUnitsAmount: taxMinor },
    total: { amount: "", minorUnitsAmount: totalMinor },
  },
});

/** document.cookie as a browser keeps it: writing one cookie adds or replaces that cookie and keeps the others; Max-Age=0 deletes it. */
function cookieJar(initial = "") {
  const jar = new Map<string, string>();
  for (const pair of initial.split("; ").filter(Boolean)) { const at = pair.indexOf("="); jar.set(pair.slice(0, at), pair.slice(at + 1)); }
  return {
    get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join("; "); },
    set cookie(line: string) {
      const [pair, ...attrs] = line.split(";"); const at = pair.indexOf("=");
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1));
    },
  };
}

type Options = { cookie?: string; consent?: { analytics: boolean; marketing: boolean }; dataset?: Record<string, string>; analytics?: Record<string, unknown>; first?: Session };

async function runCheckout(opts: Options = {}) {
  const events: any[] = [];
  const beacons: { url: string; body: any }[] = [];
  let stripeStarts = 0;
  let importError: unknown = null;
  let changeHandler: (s: Session) => void = () => {};
  let current: Session = opts.first ?? session({ id: "shr_standard", minor: 599 }, 349, 4648);
  const inputs: any[] = [];
  const element = (extra: object = {}): any => new Proxy({
    dataset: {}, classList: { toggle() {}, contains: () => false }, style: {}, hidden: false, textContent: "", disabled: false,
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => "false", querySelector: () => element(), focus() {}, append() {},
    ...extra,
  }, { get: (target: any, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
  const field = (name: string, value: string) => element({ name, value, defaultValue: value });
  const fields: Record<string, any> = {
    country: field("country", "US"), firstName: field("firstName", "Test"), lastName: field("lastName", "Shopper"), address1: field("address1", "1 Example St"),
    city: field("city", "Springfield"), province: field("province", "IL"), postalCode: field("postalCode", "62701"), phone: field("phone", ""), company: field("company", ""), address2: field("address2", ""),
  };
  const formListeners: Record<string, ((e: unknown) => void)[]> = {};
  const form = element({ elements: fields, addEventListener: (name: string, fn: (e: unknown) => void) => { (formListeners[name] ??= []).push(fn); } });
  const analytics = opts.analytics ?? { token: "t-1", currencyCode: "USD", subtotalPrice: { amount: 37 }, shippingLine: { price: { amount: 5.99 } }, totalTax: { amount: 0 }, totalPrice: { amount: 42.99 }, discountApplications: [], lineItems: [] };
  const root = element({ dataset: { publishableKey: "pk_test_x", clientSecret: "cs_test_x_secret_y", sessionId: "cs_test_x", shipping: "1", phone: "OPTIONAL", analytics: JSON.stringify(analytics), ...opts.dataset } });
  const prices: string[] = [];
  const methods = element({ replaceChildren: (...labels: any[]) => { prices.splice(0, prices.length, ...labels.map(l => l.price)); inputs.splice(0, inputs.length, ...labels.map((l) => l.input)); } });
  const bySelector: Record<string, unknown> = {
    "#checkout-form": form, "#delivery-fields": element({ dataset: { format: "US", required: "lastName address1 city province postalCode" } }),
    "#f-discount": field("discount", ""),
    "#shipping-options": methods, "#f-country": fields.country, "#f-email": element({ value: "shopper@example.test" }),
  };
  const jar = cookieJar(opts.cookie);
  const doc = {
    get cookie() { return jar.cookie; },
    set cookie(line: string) { jar.cookie = line; },
    getElementById: (id: string) => (id === "checkout-root" ? root : null),
    querySelector: (s: string) => (s === 'input[name="shipping-method"]:checked' ? inputs.find((i) => i.checked) ?? null : bySelector[s] ?? element()),
    querySelectorAll: () => [],
    createElement: (tag: string) => {
      if (tag === "label") { const label: any = element({ input: null, append(input: any, _name: unknown, price: { textContent: string }) { label.input ??= input; label.price = price.textContent; } }); return label; }
      if (tag === "input") { const listeners: Record<string, () => unknown> = {}; return element({ listeners, addEventListener: (n: string, fn: () => unknown) => { listeners[n] = fn; } }); }
      return element();
    },
    head: { appendChild() {} },
  };
  let resolveUpdate: (() => void) | undefined;
  const actions = {
    getSession: () => current,
    updateEmail: async () => ({ type: "success" }),
    updatePhoneNumber: async () => ({ type: "success" }),
    updateShippingAddress: async () => ({ type: "success" }),
    // Stripe applies a new rate in the background and tells the page through change events; the promise settles when it is done.
    updateShippingOption: () => new Promise((resolve) => { resolveUpdate = () => resolve({ type: "success", session: current }); }),
    confirm: () => new Promise(() => {}),
  };
  const sdk = {
    createExpressCheckoutElement: () => ({ mount() {}, on() {} }),
    // The payment form is ready at once, so the page's 10 s mount watchdog stops and Pay can run.
    createPaymentElement: () => ({ mount() {}, on(name: string, fn: () => void) { if (name === "ready") fn(); } }),
    loadActions: async () => ({ type: "success", actions }),
    on: (name: string, fn: (s: Session) => void) => { if (name === "change") changeHandler = fn; },
  };
  const win: any = {
    location: { origin: "https://shop.example", pathname: "/checkouts/cn/tok", search: "?key=SECRET", protocol: "https:", reload() {} },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" }, addEventListener() {},
    dispatchEvent: (event: { type: string; detail: unknown }) => { if (event.type === "archway:analytics") events.push(event.detail); },
    CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; } },
    archwayConsent: opts.consent ?? { analytics: true, marketing: false },
    navigator: { sendBeacon: (url: string, body: string) => { beacons.push({ url, body: JSON.parse(body) }); return true; } },
    Stripe: () => ({ initCheckoutElementsSdk: () => { stripeStarts++; return sdk; } }),
  };
  Object.assign(globalThis, { window: win, document: doc, location: win.location, history: { replaceState() {} } });
  try { await import(`${new URL("checkout.js", ASSETS).href}?run=${Math.random()}`); } catch (error) { importError = error; }
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  await flush();
  return {
    prices, events, flush, beacons, importError, stripeStarts: () => stripeStarts,
    /** Stripe reports a new state of the session. */
    change: async (next: Session) => { current = next; changeHandler(next); await flush(); },
    /** The shopper clicks a shipping method's radio. */
    pick: async (id: string) => { const input = inputs.find((i) => i.value === id); for (const i of inputs) i.checked = i === input; void input.listeners.change(); await flush(); },
    settleUpdate: async () => { resolveUpdate?.(); await flush(); },
    submit: async () => { for (const fn of formListeners.submit ?? []) fn({ preventDefault() {} }); await flush(); },
  };
}

describe("checkout.js reports the session's live figures", () => {
  after(() => { for (const k of ["window", "document", "history", "location"]) delete (globalThis as any)[k]; });

  test("a live zero rate reads Free without changing the other option", async () => {
    const first = session({ id: "shr_standard", minor: 0 }, 0, 3700);
    first.shippingOptions[0]!.amount = { amount: "$0.00", minorUnitsAmount: 0 };
    const page = await runCheckout({ first });
    assert.deepEqual(page.prices, ["Free", "$12.99"]);
  });

  test("one click on another rate is one checkout_shipping_info_submitted, even when Stripe passes through a state with no rate selected", async () => {
    const page = await runCheckout();
    const shippingEvents = () => page.events.filter((e) => e.name === "checkout_shipping_info_submitted");
    assert.equal(shippingEvents().length, 1, "the cart's address and the default rate make the first one");
    await page.pick("shr_expedited");
    // While Stripe applies the new rate it reports it, then briefly no rate while it prices the session (the page then draws the first rate as
    // checked), then the new rate again. One click, one event.
    await page.change(session({ id: "shr_expedited", minor: 1299 }, 349, 5348));
    await page.change(session(null, 349, 4049));
    await page.change(session({ id: "shr_expedited", minor: 1299 }, 349, 5348));
    await page.settleUpdate();
    assert.equal(shippingEvents().length, 2, `rates reported: ${shippingEvents().map((e) => e.data.checkout.shippingLine.price.amount).join(", ")}`);
    // Picking Standard again is a new choice, and is reported.
    await page.pick("shr_standard");
    await page.change(session({ id: "shr_standard", minor: 599 }, 349, 4648));
    await page.settleUpdate();
    assert.equal(shippingEvents().length, 3);
  });

  test("the shipping and payment events carry the rate, tax and total the session has now, not the figures the page was drawn with", async () => {
    const page = await runCheckout();
    await page.pick("shr_expedited");
    await page.change(session({ id: "shr_expedited", minor: 1299 }, 349, 5348));
    await page.settleUpdate();
    const shipped = page.events.filter((e) => e.name === "checkout_shipping_info_submitted").at(-1).data.checkout;
    assert.deepEqual([shipped.shippingLine.price.amount, shipped.totalTax.amount, shipped.totalPrice.amount], [12.99, 3.49, 53.48]);
    await page.submit();
    const paid = page.events.find((e) => e.name === "payment_info_submitted").data.checkout;
    assert.deepEqual([paid.shippingLine.price.amount, paid.totalTax.amount, paid.totalPrice.amount], [12.99, 3.49, 53.48]);
  });
});

describe("analytics can never stop the shopper paying", () => {
  after(() => { for (const k of ["window", "document", "history", "location", "sessionStorage"]) delete (globalThis as any)[k]; });
  const marketing = { analytics: true, marketing: true };

  test("control: a well-formed _fbp goes with checkout_started, and Stripe starts once", async () => {
    const page = await runCheckout({ consent: marketing, cookie: "_fbp=fb.1.1700000000000.1234567890" });
    assert.equal(page.importError, null);
    assert.equal(page.stripeStarts(), 1);
    const started = page.beacons.find((b) => b.body.events[0].name === "checkout_started");
    assert.deepEqual(started?.body.match, { fbp: "fb.1.1700000000000.1234567890" });
  });

  for (const cookie of ["_fbp=%ZZ", "_fbc=%ZZ", "_gcl_aw=GCL.1700000000.%E0%A4%A", "_fbp=fb.1.1700000000000.1234567890; _fbc=%"]) {
    test(`a cookie that is not valid URL encoding (${cookie}) is treated as absent: Stripe still starts once and checkout_started is still sent`, async () => {
      const page = await runCheckout({ consent: marketing, cookie });
      assert.equal(page.importError, null, String(page.importError));
      assert.equal(page.stripeStarts(), 1, "the payment form starts");
      assert.ok(page.events.some((e) => e.name === "checkout_started"));
      const started = page.beacons.find((b) => b.body.events[0].name === "checkout_started");
      assert.ok(started, "the beacon is still sent");
      assert.ok(!JSON.stringify(started.body.match ?? {}).includes("%"), "the bad value is not sent");
    });
  }

  test("blocked session storage cannot prevent receipt offer and SMS listeners from binding", async () => {
    const listeners: string[] = [];
    Object.assign(globalThis, {
      document: {
        getElementById: () => ({ dataset: { analytics: JSON.stringify({ order: { id: "42" } }) } }),
        querySelectorAll: (selector: string) => [{
          addEventListener(name: string) { listeners.push(selector + " " + name); },
          querySelector(field: string) {
            assert.equal(selector, "form[data-sms]");
            assert.equal(field, '[type="tel"]');
            return { addEventListener(name: string) { listeners.push("phone " + name); } };
          },
        }],
      },
      sessionStorage: { getItem() { throw new DOMException("Storage disabled", "SecurityError"); } },
    });
    await import(`${new URL("thanks.js", ASSETS).href}?run=${Math.random()}`);
    assert.deepEqual(listeners, ["[data-offer] click", "phone input", "form[data-sms] submit"]);
  });

  test("thank-you page: a bad cookie cannot lose checkout_completed; it is sent once and marked as sent only after", async () => {
    const store = new Map<string, string>();
    const sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    const beacons: any[] = [];
    const heard: any[] = [];
    const jar = cookieJar("_fbp=%ZZ; _fbc=fb.1.1700000000000.AbCdEf123");
    const checkout = { token: "t-1", currencyCode: "USD", subtotalPrice: { amount: 37 }, shippingLine: { price: { amount: 5.99 } }, totalTax: { amount: 0 }, totalPrice: { amount: 42.99 }, discountApplications: [], lineItems: [], order: { id: "1000000000042" } };
    const root = { dataset: { analytics: JSON.stringify(checkout), email: "shopper@example.test" } };
    const win: any = {
      location: { origin: "https://shop.example", pathname: "/orders/thanks", search: "?session_id=cs_test_thanks", protocol: "https:" },
      crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" }, addEventListener() {},
      dispatchEvent: (event: { type: string; detail: unknown }) => { if (event.type === "archway:analytics") heard.push(event.detail); },
      CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; } },
      archwayConsent: marketing,
      navigator: { sendBeacon: (url: string, body: string) => { beacons.push(JSON.parse(body)); return true; } },
    };
    const doc = {
      get cookie() { return jar.cookie; },
      set cookie(line: string) { jar.cookie = line; },
      getElementById: (id: string) => (id === "thanks-root" ? root : null),
      querySelectorAll: () => [],
    };
    Object.assign(globalThis, { window: win, document: doc, location: win.location, sessionStorage });
    await import(`${new URL("thanks.js", ASSETS).href}?run=${Math.random()}`);
    assert.equal(heard.filter((e) => e.name === "checkout_completed").length, 1);
    assert.equal(beacons.length, 1, "checkout_completed reaches the collector");
    assert.equal(beacons[0].events[0].event_id, "purchase_1000000000042");
    assert.deepEqual(beacons[0].match, { fbc: "fb.1.1700000000000.AbCdEf123" });
    assert.equal(store.get("archway:completed:1000000000042"), "1");
  });
});

describe("checkout.js keeps the order's figures where Stripe charges something else", () => {
  after(() => { for (const k of ["window", "document", "history", "location"]) delete (globalThis as any)[k]; });
  const order = { token: "t-1", currencyCode: "USD", subtotalPrice: { amount: 40 }, shippingLine: { price: { amount: 10 } }, totalTax: { amount: 0 }, totalPrice: { amount: 50 }, discountApplications: [], lineItems: [] };
  // What Stripe's session says: 30 to charge, and a 12.99 shipping rate the page does not use.
  const charged = { ...session({ id: "shr_expedited", minor: 1299 }, 0, 3000) };

  test("gift card: payment_info_submitted carries the order total, not the card's share", async () => {
    const page = await runCheckout({ analytics: order, dataset: { giftCard: "1", shipping: "0" }, first: charged });
    await page.change(charged);
    await page.submit();
    const paid = page.events.find((e) => e.name === "payment_info_submitted")?.data.checkout;
    assert.ok(paid, "payment_info_submitted was sent");
    assert.equal(paid.totalPrice.amount, 50);
  });

  test("subscription: shipping is a line, so the session's shipping rate never replaces it", async () => {
    const page = await runCheckout({ analytics: order, dataset: { subscription: "1" }, first: charged });
    await page.change(charged);
    await page.submit();
    const paid = page.events.find((e) => e.name === "payment_info_submitted")?.data.checkout;
    assert.ok(paid, "payment_info_submitted was sent");
    assert.equal(paid.shippingLine.price.amount, 10);
    assert.equal(paid.totalPrice.amount, 50);
  });
});
