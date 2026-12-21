import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { providerEvents, providerOperations, orders, shops, shopDomains } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { providerAdapterUrl } from "./asset-names.ts";
import { checkoutPage, checkoutCsp, CheckoutCspError, type CheckoutClient } from "./checkout-page.ts";
import { fixture } from "./checkout-page-test-support.ts";
import { checkoutDepsFor } from "./config.ts";
import { newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

test("Fastlane is opt-in and explicit domains must be registrable roots", () => {
  for (const value of [undefined, "0", "false", "TRUE", "yes", " true", "1", "true"]) {
    assert.equal(settingsFromEnv({ BRAINTREE_FASTLANE_ENABLED: value }).braintree.fastlaneEnabled, value === "1" || value === "true");
  }
  for (const host of ["*.example.com", "https://example.com", "example.com:443", "example.com/", "127.0.0.1", "[::1]", "localhost",
    "Example.com", "exämple.com", ".example.com", "example.com.", "example.com,", "a..com", "-bad.com", "co.uk", "shop.example.co.uk", "github.io"]) {
    assert.throws(() => settingsFromEnv({ BRAINTREE_FASTLANE_DOMAINS: host }), /BRAINTREE_FASTLANE_DOMAINS/);
  }
  assert.deepEqual(settingsFromEnv({ BRAINTREE_FASTLANE_DOMAINS: "example.com,example.co.uk" }).braintree.fastlaneDomains, ["example.com", "example.co.uk"]);
});

test("Fastlane checkout renders only its route's SDK and nonce in sandbox and live mode", () => {
  for (const live of [false, true]) {
    const client: CheckoutClient = {
      provider: "braintree", live, locale: "en", handle: "handle", grantPath: "/checkouts/cn/cart/grant",
      adapterSrc: providerAdapterUrl("braintree")!, methods: ["card", "paypal", "venmo", "fastlane"],
      cspNonce: "offline_nonce_for_testing_1234", revision: "bt_test.1",
    };
    const page = checkoutPage({
      checkout: fixture("payment"), client, clientSecret: "", sessionId: "bt_test", publishableKey: "",
      storefrontUrl: "https://shop.example", countries: ["CA"],
      context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() },
    });
    assert.ok(page.includes(client.adapterSrc));
    assert.ok(page.includes(`data-csp-nonce="${client.cspNonce}"`));
    assert.match(page, /&quot;fastlane&quot;/);
    const options = { provider: client.provider, fastlane: true, live };
    assert.throws(() => checkoutCsp(new Map(), options), CheckoutCspError);
    const policy = checkoutCsp(new Map(), { ...options, cspNonce: client.cspNonce });
    assert.equal(policy.includes("sandbox"), !live);
    assert.ok(policy.includes(`'nonce-${client.cspNonce}'`));
    assert.match(policy, /font-src 'self' https:\/\/\*\.paypalobjects\.com;/);
    assert.doesNotMatch(policy, /stripe|adyen|unsafe-inline/);
  }
});

test("Fastlane grants bind to the shop, and confirmation keeps fraud data and payment tokens out of records and receipts", async t => {
  const { db, drop } = await testDatabase("btfastlane");
  t.after(drop);
  const shop = await seedShop(db), other = await seedShop(db);
  const { orgId } = shop;
  await db.insert(shopDomains).values({ orgId: other.orgId, host: "another.com", verified: true });
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const makeApp = (domains?: string) => {
    const settings = settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree", BRAINTREE_FASTLANE_ENABLED: "1", BRAINTREE_FASTLANE_DOMAINS: domains });
    const configured = { ...settings, braintree: { ...settings.braintree, ...credentials } };
    return testApp(db, { ...checkoutDepsFor({}, configured, paymentsFromSettings(configured, {}, [gateway])), paymentsShop: orgId });
  };
  await db.insert(shopDomains).values({ orgId, host: "untrusted.com", verified: false });
  const email = "buyer@example.org";
  const app = makeApp();
  const open = async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], email,
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const response = await app.request(path + "?key=" + cart.key);
    assert.equal(response.status, 200);
    const page = await response.text();
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
    const config = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
    const request = (action: string, extra = {}) => new Request("https://untrusted.com" + path + "/" + action, {
      method: "POST", headers: { "content-type": "application/json", origin: "https://untrusted.com", host: "untrusted.com" },
      body: JSON.stringify({ key: cart.key, sessionId: attr("session-id"), revision: attr("revision"), ...extra }),
    });
    return { request, config, nonce: attr("csp-nonce"), csp: response.headers.get("content-security-policy")! };
  };
  const fallback = await open();
  assert.deepEqual(fallback.config.methods, ["card", "paypal"]);
  assert.match(fallback.csp, /font-src 'self';/);
  assert.equal((await app.request(fallback.request("grant"))).status, 200);
  assert.equal(fake.clientTokenRequests.at(-1)?.domains, undefined);
  await db.insert(shopDomains).values({ orgId, host: "store.example.co.uk", verified: true });
  const { request, config, nonce: cspNonce, csp } = await open();
  assert.deepEqual(config.methods, ["card", "paypal", "fastlane"]);
  assert.equal(config.billingAddress.streetAddress, "1 Main St");
  assert.ok(csp.includes(`'nonce-${cspNonce}'`));
  assert.match(csp, /font-src 'self' https:\/\/\*\.paypalobjects\.com;/);
  assert.doesNotMatch(csp, /unsafe-inline|stripe|adyen/);
  assert.deepEqual(fake.clientTokenRequests.at(-1)?.domains, ["example.co.uk"]);
  assert.equal((await makeApp("example.com").request(request("grant"))).status, 200);
  assert.deepEqual(fake.clientTokenRequests.at(-1)?.domains, ["example.com"]);
  await db.update(shopDomains).set({ verified: false }).where(eq(shopDomains.orgId, orgId));
  const revoked = await app.request(request("grant", { fastlane: true }));
  assert.equal((await revoked.json() as { fastlane: boolean }).fastlane, false);
  assert.equal(fake.clientTokenRequests.at(-1)?.domains, undefined);
  await db.update(shopDomains).set({ verified: true }).where(eq(shopDomains.host, "store.example.co.uk"));
  const grant = await app.request(request("grant"));
  assert.equal(grant.status, 200);
  const { clientToken, fastlane } = await grant.json() as { clientToken: string; fastlane: boolean };
  assert.equal(fastlane, true);
  assert.deepEqual(fake.clientTokenRequests.at(-1), { merchantAccountId: credentials.merchantAccountId, domains: ["example.co.uk"] });
  const nonce = fake.nonce("card");
  const submit = (deviceData: unknown) => app.request(request("confirm", { nonce, email, deviceData }));
  const marker = "collector-private";
  const payload = JSON.stringify({ correlation_id: marker });
  const deviceData = payload.padEnd(8192);
  for (const bad of [null, 42, {}, "not json", "[]", deviceData.slice(0, -2) + "éé"]) {
    const rejected = await submit(bad);
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: "Invalid payment submission" });
  }
  assert.equal(fake.sales.length, 0);
  assert.equal((await submit(deviceData)).status, 200);
  assert.equal(fake.sales[0].deviceData, deviceData);
  assert.equal(fake.sales[0].paymentMethodNonce, nonce);
  const receipt = await app.request("/orders/thanks?checkout_handle=" + config.handle);
  assert.equal(receipt.status, 200);
  const operations = await db.select().from(providerOperations);
  assert.ok(operations.some(row => row.operation === "confirm"));
  const records = JSON.stringify([operations, await db.select().from(providerEvents), await db.select().from(orders), await receipt.text()],
    (_, value) => typeof value === "bigint" ? String(value) : value);
  for (const secret of [marker, nonce, clientToken]) assert.ok(!records.includes(secret));
});

class ElementStub {
  hidden = false;
  textContent = "";
  value = "";
  children: ElementStub[] = [];
  click?: () => Promise<void>;
  addEventListener(event: string, handler: () => Promise<void>) { if (event === "click") this.click = handler; }
  append(...children: ElementStub[]) { this.children.push(...children); }
  setAttribute() {}
  replaceChildren() { this.children = []; }
}

const address = { cardholderName: "Pat Buyer", streetAddress: "12 Pine", extendedAddress: "", locality: "Jackson", region: "MS", postalCode: "39201", countryCodeAlpha2: "US" };
const deviceData = JSON.stringify({ correlation_id: "test-only" });

async function browser(t: TestContext, failure?: "script" | "init" | "revoked" | "render") {
  const { createAdapter } = await import(new URL("./assets/providers/braintree.js", import.meta.url).href);
  const payment = new ElementStub();
  const form = { elements: { address1: new ElementStub() }, requestSubmit() {} };
  const elements = { "#checkout-form": form, "#payment-element": payment, "#express-element": new ElementStub(), "#pay": new ElementStub() };
  const root = {
    querySelector: (key: keyof typeof elements) => elements[key],
    dataset: { sessionId: "bt_test", revision: "v1", cspNonce: "test-nonce", providerConfig: JSON.stringify({
      provider: "braintree", handle: "handle", grantPath: "/checkouts/cn/cart/grant", methods: ["card", "fastlane", "paypal"], billingAddress: address,
    }) },
  };
  const teardown: string[] = [], loaded: string[] = [], errors: string[] = [], auth: string[] = [];
  const posts: Record<string, string>[] = [];
  const resource = (name: string) => ({ teardown() { teardown.push(name); } });
  const client = resource("client");
  const lookup = Promise.withResolvers<{ customerContextId: string }>();
  const otp = Promise.withResolvers<object>();
  const lookupStarted = Promise.withResolvers<void>();
  const otpStarted = Promise.withResolvers<void>();
  const identity = {
    lookupCustomerByEmail(email: string) {
      if (email.startsWith("throw")) throw new Error("account not found");
      if (email.startsWith("late")) { lookupStarted.resolve(); return lookup.promise; }
      return email.startsWith("guest") ? {} : { customerContextId: email };
    },
    triggerAuthenticationFlow(id: string) {
      auth.push(id);
      if (id.startsWith("slow")) { otpStarted.resolve(); return otp.promise; }
      if (id.startsWith("cancel")) return { authenticationState: "canceled" };
      if (id.startsWith("fail")) throw new Error("account exists");
      return { authenticationState: "succeeded", profileData: { card: { id: "saved" }, shippingAddress: address } };
    },
  };
  const profile = {
    showCardSelector: () => ({ selectionChanged: true, selectedCard: { id: "changed" } }),
    showShippingAddressSelector: () => ({ selectionChanged: true, selectedAddress: { ...address, streetAddress: "<img onerror=alert()>" } }),
  };
  const billing: object[] = [];
  let approve!: () => Promise<void>;
  const sdk = {
    client: { create: () => client },
    hostedFields: { create: () => ({ tokenize: () => ({ nonce: "hosted" }) }) },
    dataCollector: { create(options: object) {
      assert.deepEqual(options, { client, paypal: true });
      return { ...resource("collector"), deviceData };
    } },
    fastlane: { create(options: object) {
      assert.deepEqual(options, { authorization: "grant", client, deviceData });
      if (failure === "init") throw new Error("init");
      return { ...resource("fastlane"), identity, profile, FastlaneCardComponent: async () => ({
        ...resource("card"),
        render(selector: string) {
          assert.equal(selector, "#fastlane-card");
          if (failure === "render") throw new Error("render");
        },
        getPaymentToken(params: object) { billing.push(params); return { id: "guest" }; },
      }) };
    } },
    paypalCheckout: { create: () => ({ loadPayPalSDK() {}, tokenizePayment: async () => ({ nonce: "wallet" }) }) },
  };
  const paypal = { FUNDING: {}, Buttons(params: { onApprove: typeof approve }) {
    approve = params.onApprove;
    return { isEligible: () => true, render() {} };
  } };
  Object.assign(globalThis, { location: { search: "?key=test" }, window: { braintree: sdk, paypal }, document: { createElement: () => new ElementStub() } });
  t.after(() => { for (const key of ["location", "window", "document"]) Reflect.deleteProperty(globalThis, key); });
  const request = async (path: string, init: RequestInit) => {
    if (path.endsWith("/grant")) return Response.json({ provider: "braintree", revision: "v1", merchantAccountId: "account", clientToken: "grant", fastlane: failure !== "revoked" });
    assert.equal(path, "/checkouts/cn/cart/confirm");
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ state: "pending" });
  };
  const loader = async (name: string, nonce: string) => {
    assert.equal(nonce, root.dataset.cspNonce);
    loaded.push(name);
    if (failure === "script" && name === "fastlane") throw new Error("blocked");
  };
  const adapter = createAdapter({ root, loader, request, hooks: { showError: (s: string) => errors.push(s) } });
  await adapter.ready();
  await adapter.mount();
  return { adapter, loaded, errors, auth, lookup, otp, lookupStarted, otpStarted, posts, billing, payment, form, root, approve, teardown };
}

test("Fastlane OTP, card and address selectors, explicit wallet priority and teardown", async t => {
  const { adapter, loaded, auth, posts, payment, form, approve, teardown } = await browser(t);
  assert.deepEqual(loaded, ["client", "card", "paypal", "dataCollector", "fastlane"]);
  const [guest, controls] = payment.children;
  await adapter.updateEmail("buyer@example.com");
  await adapter.updateEmail("buyer@example.com");
  assert.deepEqual(auth, ["buyer@example.com"]);
  assert.equal(form.elements.address1.value, address.streetAddress);
  assert.equal(guest.hidden, true);
  await adapter.confirm();
  await controls.children.find(c => c.textContent === "Change card")!.click!();
  await controls.children.find(c => c.textContent === "Choose Fastlane address")!.click!();
  assert.equal(form.elements.address1.value, "<img onerror=alert()>");
  await adapter.confirm();
  await approve();
  await adapter.confirm();
  assert.deepEqual(posts.map(p => p.nonce), ["saved", "changed", "wallet"]);
  assert.ok(posts.every(p => p.email === "buyer@example.com" && p.deviceData === deviceData));
  adapter.destroy();
  await Promise.resolve();
  assert.deepEqual(teardown, ["card", "fastlane", "collector", "client"]);
  assert.equal(payment.children.length, 0);
  assert.equal(form.elements.address1.value, "");
  await assert.rejects(adapter.confirm(), /no longer active/);
});

test("Fastlane guests, canceled OTP and lookup or authentication errors share the editable guest form", async t => {
  const { adapter, errors, billing, posts, payment } = await browser(t);
  await adapter.updateEmail("member@example.com");
  const [guest, controls] = payment.children;
  guest.children[3].children[0].value = "25 Main";
  for (const buyer of ["guest", "cancel", "throw", "fail"]) {
    await adapter.updateEmail(buyer + "@example.com");
    assert.equal(guest.hidden, false);
    assert.deepEqual(controls.children, []);
    await adapter.confirm();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(billing, Array(4).fill({ billingAddress: { ...address, streetAddress: "25 Main" } }));
  assert.equal(posts.length, 4);
  assert.ok(posts.every(p => p.nonce === "guest" && p.deviceData === deviceData));
});

test("Fastlane ignores stale lookup and OTP results and locks concurrent or stale confirmation", async t => {
  const { adapter, auth, lookup, otp, lookupStarted, otpStarted, posts, root, payment } = await browser(t);
  const canceled = adapter.updateEmail("skip@example.com");
  const late = adapter.updateEmail("late@example.com");
  await canceled;
  await lookupStarted.promise;
  const slow = adapter.updateEmail("slow@example.com");
  await otpStarted.promise;
  await adapter.updateEmail("guest@example.com");
  lookup.resolve({ customerContextId: "stale" });
  otp.resolve({ profileData: { card: { id: "stale" } } });
  await Promise.all([late, slow]);
  assert.deepEqual(auth, ["slow@example.com"]);
  const first = adapter.confirm();
  await assert.rejects(adapter.confirm());
  await first;
  assert.deepEqual(posts.map(p => p.nonce), ["guest"]);
  const pending = adapter.updateEmail("buyer@example.com");
  root.dataset.revision = "v2";
  await pending;
  assert.equal(payment.children[0].hidden, false);
  await assert.rejects(adapter.confirm(), /no longer active/);
  assert.equal(posts.length, 1);
});

for (const failure of ["script", "init", "revoked", "render"] as const) {
  test(`Fastlane falls back to Hosted Fields on ${failure}`, async t => {
    const { adapter, posts, errors } = await browser(t, failure);
    await adapter.updateEmail("guest@example.com");
    await adapter.confirm();
    assert.equal(posts[0].nonce, "hosted");
    assert.ok(!("deviceData" in posts[0]));
    assert.deepEqual(errors, []);
  });
}
