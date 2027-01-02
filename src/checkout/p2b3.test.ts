// P2B.3 (ADR docs/multi-provider-payments-adr.md §2, §7, §9) against PostgreSQL: the checkout page's provider client (data-payment-provider,
// data-provider-config, the hashed adapter), the same-origin client grant POST /checkouts/cn/:token/grant, and the multi-provider settings: write
// validation, sealed secrets that no read returns, the Adyen live prefix that cannot name another host, and Settings > Payments for each provider.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, paymentAccounts, paymentRoutingFallbacks, paymentRoutingRules, shopDomains, shops } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount, retirePaymentAccount } from "../payments/accounts.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import { readPayments } from "../shop/payments-admin.ts";
import { readSettingsPage } from "../shop/settings-pages.ts";
import { expandSettings, ignoredReason, invalidateShopSettings, SECRET_FIELDS, SETTING_FIELDS, settingsFromEnv } from "../shop/settings.ts";
import { settingsPatch } from "../shop/admin.ts";
import { assetUrl } from "./asset-names.ts";
import { checkoutCsp } from "./checkout-page.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
let shop: Shop;
const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t = await testDatabase("p2b3");
  shop = await seedShop(t.db, { stockB: 20 });
});
after(async () => {
  if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
  await t?.drop();
});

const attr = (html: string, name: string) => {
  const raw = new RegExp(`id="checkout-root"[^>]* ${name}="([^"]*)"`).exec(html)?.[1];
  return raw?.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&#39;", "'");
};

/** A cart with an open Elements checkout: its token, key, the page's session id, and the FakeStripe and app that served it. */
async function openCheckout() {
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe);
  const app = testApp(t.db, deps);
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
  const page = await withOrg(shop.orgId, () => app.request(`/checkouts/cn/${cart.token}?key=${cart.key}`));
  assert.equal(page.status, 200);
  const html = await page.text();
  const sessionId = attr(html, "data-session-id")!;
  assert.ok(sessionId);
  return { stripe, deps, app, cart, html, sessionId, csp: page.headers.get("content-security-policy") ?? "" };
}

describe("the checkout page's payment client", () => {
  test("a Stripe page names its provider, its public config only, and its adapter by hashed name; its policy is the Stripe one", async () => {
    const { html, cart, csp } = await openCheckout();
    assert.equal(attr(html, "data-payment-provider"), "stripe");
    const config = JSON.parse(attr(html, "data-provider-config")!);
    assert.deepEqual(config, { provider: "stripe", live: false, locale: "en", handle: null, grantPath: `/checkouts/cn/${cart.token}/grant` });
    assert.equal(attr(html, "data-provider-src"), assetUrl("providers/stripe.js"));
    // Public metadata only: no key, secret, merchant account or SDK URL in the config.
    assert.ok(!/pk_|sk_|secret|whsec|merchant|https?:/i.test(attr(html, "data-provider-config")!));
    assert.equal(csp.split(";").find((d) => d.trim().startsWith("script-src"))?.trim(), "script-src 'self' https://js.stripe.com https://*.js.stripe.com");
    assert.ok(!/braintree|paypal|venmo|adyen/.test(csp), csp);
    // Still one script on the page, the module, and no inline script.
    const head = /<head>([\s\S]*?)<\/head>/.exec(html)![1];
    assert.doesNotMatch(head, /rel="modulepreload"/);
    assert.ok(!head.includes(assetUrl("providers/stripe.js")));
    assert.equal([...head.matchAll(/<script\b/g)].length, 1);
  });

  test("the same page from the old /checkout/<token> address carries the same client", async () => {
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const html = await (await app.request(`/checkout/${cart.token}?key=${cart.key}`)).text();
    assert.equal(attr(html, "data-payment-provider"), "stripe");
    assert.equal(JSON.parse(attr(html, "data-provider-config")!).grantPath, `/checkouts/cn/${cart.token}/grant`);
  });
});

describe("POST /checkouts/cn/:token/grant", () => {
  const post = (app: ReturnType<typeof testApp>, token: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`/checkouts/cn/${token}/grant`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  /** Everything the process writes while `run` runs: the grant must log nothing that a secret could be read from. */
  async function captured<T>(run: () => Promise<T>): Promise<{ value: T; output: string }> {
    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout), writeErr = process.stderr.write.bind(process.stderr);
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const saved = methods.map((m) => console[m]);
    process.stdout.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as typeof process.stderr.write;
    for (const m of methods) console[m] = (...args: unknown[]) => { chunks.push(args.map(String).join(" ")); };
    try {
      return { value: await run(), output: chunks.join("\n") };
    } finally {
      process.stdout.write = write; process.stderr.write = writeErr;
      methods.forEach((m, i) => { console[m] = saved[i]!; });
    }
  }

  test("the page's own cart key and session get the session's client secret, uncached, unlogged, never echoing the key", async () => {
    const { app, stripe, cart, sessionId } = await openCheckout();
    const secret = stripe.sessions.get(sessionId)!.client_secret!;
    // Stripe answers a retrieved ui_mode custom session with its client secret (FakeStripe's listed sessions are what Stripe answers).
    (stripe.listedSessions as unknown[]).push({ id: sessionId, status: "open", payment_status: "unpaid", client_secret: secret });
    const { value: res, output } = await captured(async () => post(app, cart.token, { key: cart.key, sessionId }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { provider: "stripe", clientSecret: secret });
    assert.ok(!text.includes(cart.key));
    assert.ok(!output.includes(secret) && !output.includes(cart.key) && !output.includes(sessionId), "nothing about the grant is logged");
  });

  test("the shop's checkout domain (the storefront proxy) is an allowed origin too", async () => {
    const { app, deps, stripe, cart, sessionId } = await openCheckout();
    (stripe.listedSessions as unknown[]).push({ id: sessionId, status: "open", payment_status: "unpaid", client_secret: "cs_x_secret_proxy" });
    const res = await post(app, cart.token, { key: cart.key, sessionId }, { origin: new URL(deps.checkoutOrigin).origin });
    assert.equal(res.status, 200);
  });

  test("no Origin, a cross-site Origin, the null origin or a downgraded one is refused before anything is read", async () => {
    const { app, stripe, cart, sessionId } = await openCheckout();
    let reads = 0;
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = (async (...args: Parameters<typeof retrieve>) => { reads++; return retrieve(...args); }) as typeof stripe.retrieveSession;
    for (const origin of ["", "null", "https://evil.example", "http://localhost.evil.example"]) {
      const res = await app.request(`/checkouts/cn/${cart.token}/grant`, {
        method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify({ key: cart.key, sessionId }),
      });
      assert.equal(res.status, 403, origin || "(none)");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    const downgraded = await app.request(`/checkouts/cn/${cart.token}/grant`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", "x-forwarded-proto": "https" }, body: JSON.stringify({ key: cart.key, sessionId }),
    });
    assert.equal(downgraded.status, 403);
    assert.equal(reads, 0, "Stripe is never asked for a refused origin");
  });

  test("JSON only, bounded, and the right shape", async () => {
    const { app, cart, sessionId } = await openCheckout();
    assert.equal((await post(app, cart.token, { key: cart.key, sessionId }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post(app, cart.token, { key: cart.key, sessionId, pad: "x".repeat(5000) })).status, 413);
    for (const body of ["not json", { key: cart.key }, { sessionId }, { key: 1, sessionId }, { key: cart.key, sessionId: "" }]) {
      assert.equal((await post(app, cart.token, body)).status, 400, JSON.stringify(body));
    }
  });

  test("a valid key and open session cannot get a grant on another shop's verified domain", async () => {
    const { app, cart, sessionId } = await openCheckout();
    const other = await seedShop(t.db);
    await t.db.insert(shopDomains).values({ orgId: other.orgId, host: "other.shop.test", verified: true });
    const res = await app.request(`https://other.shop.test/checkouts/cn/${cart.token}/grant`, {
      method: "POST", headers: { "content-type": "application/json", origin: "https://other.shop.test" },
      body: JSON.stringify({ key: cart.key, sessionId }),
    });
    assert.equal(res.status, 404);
  });

  test("a wrong key, another cart's token, a session that is not this checkout's, or no open checkout is a 404", async () => {
    const { app, cart, sessionId } = await openCheckout();
    const other = await openCheckout();
    assert.equal((await post(app, cart.token, { key: "wrong-key", sessionId })).status, 404);
    assert.equal((await post(app, other.cart.token, { key: cart.key, sessionId })).status, 404);
    assert.equal((await post(app, cart.token, { key: cart.key, sessionId: other.sessionId })).status, 404);
    assert.equal((await post(app, cart.token, { key: other.cart.key, sessionId: other.sessionId })).status, 404);
    await t.db.update(checkouts).set({ status: "expired" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.stripeSessionId, sessionId)));
    assert.equal((await post(app, cart.token, { key: cart.key, sessionId })).status, 404);
  });

  test("a session Stripe has ended grants nothing (409), and an unreachable Stripe is a 502 with nothing granted", async () => {
    const { app, stripe, cart, sessionId } = await openCheckout();
    stripe.sessions.get(sessionId)!.status = "expired";
    const stale = await post(app, cart.token, { key: cart.key, sessionId });
    assert.equal(stale.status, 409);
    assert.ok(!(await stale.text()).includes("secret"));
    stripe.sessions.get(sessionId)!.status = "open";
    stripe.failRetrieve = true;
    assert.equal((await post(app, cart.token, { key: cart.key, sessionId })).status, 502);
  });

  test("a checkout frozen on a provider whose client has not shipped is refused (501), never served Stripe's grant", async () => {
    const { app, cart, sessionId } = await openCheckout();
    // A checkout frozen on a Braintree route (db/0839: the provider, its account and its merchant child together).
    const account = await registerPaymentAccount(t.db, shop.orgId, { paymentProvider: "braintree", merchantRef: `bt-${randomUUID()}`, live: false, accepting: true });
    const child = await registerMerchantAccount(t.db, shop.orgId, { providerAccountId: account.id, externalRef: "CAD", currency: "CAD" });
    await t.db.update(checkouts).set({ paymentProvider: "braintree", providerAccountId: account.id, merchantAccountId: child.id })
      .where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.stripeSessionId, sessionId)));
    const res = await post(app, cart.token, { key: cart.key, sessionId });
    assert.equal(res.status, 501);
    assert.ok(!/secret/i.test(JSON.stringify(await res.json())));
  });
});

describe("multi-provider settings", () => {
  test("every new setting is a known setting, and the three new secrets are sealed secrets, never plain settings", () => {
    for (const name of ["payments.primary", "payments.walletProvider", "tax.provider", "braintree.merchantId", "braintree.merchantAccountId", "braintree.publicKey",
      "braintree.environment", "adyen.merchantAccount", "adyen.clientKey", "adyen.environment", "adyen.livePrefix"]) assert.ok(SETTING_FIELDS.has(name), name);
    for (const name of ["braintree.privateKey", "adyen.apiKey", "adyen.hmacKey"]) {
      assert.ok(SECRET_FIELDS.has(name) && !SETTING_FIELDS.has(name), name);
      const [group, field] = name.split(".");
      assert.throws(() => settingsPatch({ [group!]: { [field!]: "abc123" } }), /Unknown public setting/, name);
    }
  });

  test("enums are validated on write and a stored value outside them reads as unset", () => {
    const cases: [string, string, string][] = [
      ["payments", "primary", "unknown"], ["payments", "walletProvider", "stripe"], ["tax", "provider", "vertex"],
      ["braintree", "environment", "live"], ["adyen", "environment", "production"],
    ];
    for (const [group, field, bad] of cases) {
      assert.throws(() => settingsPatch({ [group]: { [field]: bad } }), /Expected/, `${group}.${field}=${bad}`);
      assert.equal(ignoredReason(`${group}.${field}`, bad), "invalid");
    }
    assert.deepEqual(settingsPatch({ payments: { primary: "adyen", walletProvider: "braintree" }, tax: { provider: "anrok" } }),
      { "payments.primary": "adyen", "payments.walletProvider": "braintree", "tax.provider": "anrok" });
    const read = expandSettings({ "payments.primary": "paypal", "tax.provider": "avalara", "adyen.livePrefix": "evil.example/" });
    assert.equal(read.payments.primary, "paypal");
    assert.equal(read.tax.provider, "avalara");
    assert.equal(read.adyen.livePrefix, undefined);
  });

  test("the Adyen live prefix is one hostname label: no host, port, path, scheme, dot or credentials can ride in it", () => {
    for (const bad of ["evil.example", "evil.example/", "https://x", "x:443", "x/y", "a@b", "-lead", "a b", "a_b", "x".repeat(64), "x\ny", "%2e", "ünicode"]) {
      assert.throws(() => settingsPatch({ adyen: { livePrefix: bad } }), /live endpoint prefix|nonempty/, JSON.stringify(bad));
      assert.equal(ignoredReason("adyen.livePrefix", bad.toLowerCase()), "invalid", bad);
    }
    assert.deepEqual(settingsPatch({ adyen: { livePrefix: " x\n" } }), { "adyen.livePrefix": "x" }, "surrounding whitespace is trimmed");
    assert.deepEqual(settingsPatch({ adyen: { livePrefix: "1797a841fbb37ca7-AdyenDemo" } }), { "adyen.livePrefix": "1797a841fbb37ca7-adyendemo" }, "kept in lowercase");
    assert.equal(ignoredReason("adyen.livePrefix", "1797a841fbb37ca7-adyendemo"), null);
  });

  test("provider identifiers and keys keep their shape", () => {
    assert.throws(() => settingsPatch({ braintree: { merchantAccountId: "acct/../x" } }), /identifier/);
    assert.throws(() => settingsPatch({ adyen: { merchantAccount: "Acct With Space" } }), /identifier/);
    assert.throws(() => settingsPatch({ adyen: { clientKey: "pk_test_123456789" } }), /client key/);
    assert.deepEqual(settingsPatch({ adyen: { clientKey: "test_ABCDEF1234567890" }, braintree: { merchantId: "abc_123-X" } }),
      { "adyen.clientKey": "test_ABCDEF1234567890", "braintree.merchantId": "abc_123-X" });
  });

  test("settingsFromEnv reads each provider variable into its one field", () => {
    const s = settingsFromEnv({
      ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1",
      PAYMENTS_PRIMARY_PROVIDER: "braintree",
      BRAINTREE_PRIVATE_KEY: "pk-from-env",
      ADYEN_LIVE_PREFIX: "prefix",
    });
    assert.equal(s.payments.primary, "braintree");
    assert.equal(s.braintree.privateKey, "pk-from-env");
    assert.equal(s.adyen.livePrefix, "prefix");
  });
});

describe("Settings > Payments and the payment-provider page per provider", () => {
  const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
  const send = (app: ReturnType<typeof adminRoutes>, path: string, method: string, token: string, input?: unknown) =>
    app.request(path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: input === undefined ? undefined : JSON.stringify(input) });
  async function makeShop(connectEnv?: NodeJS.ProcessEnv) {
    const platform = platformShopRoutes(t.db, platformKey);
    const admin = adminRoutes(t.db, connectEnv ? { connect: { env: connectEnv } } : {});
    const res = await send(platform, "/admin/v1/platform/shops", "POST", platformKey, { name: "P2B3", handle: "p2b3-" + randomUUID() });
    assert.equal(res.status, 201);
    const { orgId, staffKey } = (await res.json()) as { orgId: string; staffKey: string };
    const base = `/admin/v1/orgs/${orgId}`;
    return {
      orgId,
      patch: async (body: unknown) => { const r = await send(admin, base + "/settings", "PATCH", staffKey, body); assert.equal(r.status, 200, await r.text()); },
      patchStatus: async (body: unknown) => (await send(admin, base + "/settings", "PATCH", staffKey, body)).status,
      secret: async (name: string, value: string) => { const r = await send(admin, base + "/settings/secrets", "POST", staffKey, { name, value }); assert.equal(r.status, 200, await r.text()); },
      raw: async (path: string) => { const r = await send(admin, base + path, "GET", staffKey); assert.equal(r.status, 200); return r.text(); },
    };
  }
  const BT = { merchantId: "btmerchantzq1", merchantAccountId: "btacctzq2", publicKey: "btpubliczq3" };
  const BT_PRIVATE = "btprivatezq4" + randomBytes(4).toString("hex");
  const AD = { merchantAccount: "AdyenAcctZq5", clientKey: "live_CLIENTKEYZQ6abc", livePrefix: "prefixzq7" };
  const AD_API = "AQEadyenapizq8" + randomBytes(4).toString("hex");
  const AD_HMAC = randomBytes(32).toString("hex");
  const noLeak = (text: string) => {
    for (const value of [...Object.values(BT), BT_PRIVATE, ...Object.values(AD), AD_API, AD_HMAC]) assert.ok(!text.toLowerCase().includes(value.toLowerCase()), `leaks ${value}`);
  };

  test("unset or Stripe primary: the same Stripe wallet and local method readiness", async () => {
    const s = await makeShop();
    const stripeResponse = (connected: boolean) => ({
      experimentalAdaptersEnabled: false,
      shopCountry: "US",
      provider: { name: "Stripe", connected, mode: connected ? "test" : null, livePaymentsAllowed: false, usable: connected, problems: [] },
      methods: [
        { id: "stripe", name: "Cards and wallets through Stripe", enabled: connected, detail: "Stripe shows the methods your Stripe account turns on." },
        { id: "apple_pay", name: "Apple Pay", enabled: false, detail: "Needs Apple Pay's domain file in the payment provider settings." },
        { id: "google_pay", name: "Google Pay", enabled: connected, detail: "Shown in Chrome and on Android when your Stripe account turns it on and the checkout domain is registered with Stripe." },
        { id: "link", name: "Link", enabled: connected, detail: "Stripe's saved payment details, shown above the payment form when your Stripe account turns it on." },
        {
          id: "local_methods",
          name: "Local payment methods",
          enabled: connected,
          detail: "Klarna, iDEAL, SEPA Direct Debit, Bancontact, Pix, PayPal and others, where the currency and the shopper's country allow them. Stripe shows the ones your Stripe account turns on.",
        },
        { id: "gift_cards", name: "Gift cards", enabled: true, detail: "Always available at checkout." },
        { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." },
      ],
      capture: { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture payment at checkout." },
    });
    assert.deepEqual(await readPayments(t.db, s.orgId, {}), stripeResponse(false));
    await s.secret("stripe.secretKey", "sk_test_p2b3" + randomBytes(4).toString("hex"));
    const withoutPk = await readPayments(t.db, s.orgId, {});
    assert.equal(withoutPk.provider.connected, true);
    assert.equal(withoutPk.provider.usable, false);
    assert.deepEqual(withoutPk.provider.problems, ["Save your Stripe publishable key for embedded checkout."]);
    await s.patch({ stripe: { publishableKey: "pk_test_" + randomBytes(12).toString("hex") } });
    assert.deepEqual(await readPayments(t.db, s.orgId, {}), stripeResponse(true));
    await s.patch({ payments: { primary: "stripe" } });
    assert.deepEqual(await readPayments(t.db, s.orgId, {}), stripeResponse(true));
    // Braintree's wallet beside Stripe's cards adds PayPal and Venmo, ready once Braintree is.
    await s.patch({ payments: { walletProvider: "braintree" }, braintree: { ...BT, environment: "sandbox" } });
    await s.secret("braintree.privateKey", BT_PRIVATE);
    const withWallet = await readPayments(t.db, s.orgId, {});
    assert.equal(withWallet.provider.name, "Stripe");
    assert.deepEqual(withWallet.methods.filter((m) => m.id === "paypal" || m.id === "venmo").map((m) => [m.id, m.enabled]), [["paypal", true], ["venmo", true]]);
    noLeak(JSON.stringify(withWallet));
  });

  test("Braintree primary: cards, PayPal and Venmo; production needs ARCHWAY_ALLOW_LIVE_PAYMENTS (the Stripe-only switch is not enough)", async () => {
    const s = await makeShop();
    await s.patch({ payments: { primary: "braintree" }, braintree: { ...BT, environment: "sandbox" } });
    const partial = await readPayments(t.db, s.orgId, {});
    assert.deepEqual([partial.provider.name, partial.provider.connected, partial.provider.usable], ["Braintree", false, false], "no private key yet");
    await s.secret("braintree.privateKey", BT_PRIVATE);
    const withoutRoute = await readPayments(t.db, s.orgId, {});
    assert.equal(withoutRoute.provider.usable, false);
    assert.deepEqual(withoutRoute.provider.problems, ["No active Braintree payment account is registered for checkout."]);
    const btSandboxAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "braintree", merchantRef: BT.merchantId, live: false, accepting: true });
    await registerMerchantAccount(t.db, s.orgId, { providerAccountId: btSandboxAcct.id, externalRef: BT.merchantAccountId, isDefault: true });
    const sandbox = await readPayments(t.db, s.orgId, {});
    assert.deepEqual(sandbox.provider, { id: "braintree", name: "Braintree", connected: true, mode: "test", livePaymentsAllowed: false, usable: true, problems: [] });
    assert.deepEqual(sandbox.methods.map((m) => [m.id, m.enabled]), [["braintree", true], ["paypal", true], ["venmo", true], ["gift_cards", false], ["manual", true]]);
    await s.patch({ braintree: { environment: "production" } });
    const btLiveAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "braintree", merchantRef: BT.merchantId, live: true });
    await t.db.update(paymentAccounts).set({ accepting: true }).where(eq(paymentAccounts.id, btLiveAcct.id));
    await registerMerchantAccount(t.db, s.orgId, { providerAccountId: btLiveAcct.id, externalRef: BT.merchantAccountId, isDefault: true });
    const off = await readPayments(t.db, s.orgId, { ARCHWAY_ALLOW_LIVE_STRIPE: "1" });
    assert.deepEqual([off.provider.mode, off.provider.usable, off.provider.problems], ["live", false, ["Live payments are off for this deployment."]]);
    const on = await readPayments(t.db, s.orgId, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" });
    assert.deepEqual([on.provider.mode, on.provider.usable], ["live", true]);
    assert.equal((await readPayments(t.db, s.orgId, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0", ARCHWAY_ALLOW_LIVE_STRIPE: "1" })).provider.usable, false, "explicit denial wins");
    noLeak(JSON.stringify(on));
    noLeak(await s.raw("/payments"));
  });

  test("Adyen primary: global methods; a test client key on a live account or a live account without its prefix is a problem, never a mixed route", async () => {
    const locked = await makeShop({});
    assert.equal(await locked.patchStatus({ payments: { primary: "adyen" } }), 422, "experimental preview adapter refused without opt-in flag");
    const s = await makeShop({ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    await s.patch({ payments: { primary: "adyen" }, adyen: { merchantAccount: AD.merchantAccount, clientKey: "test_CLIENTKEYZQ6abc", environment: "live" } });
    await s.secret("adyen.apiKey", AD_API);
    await s.secret("adyen.hmacKey", AD_HMAC);
    const mixed = await readPayments(t.db, s.orgId, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    assert.equal(mixed.provider.usable, false);
    assert.deepEqual(mixed.provider.problems, ["The client key is for the other environment.", "A live account needs its live endpoint prefix."]);
    await s.patch({ adyen: { clientKey: AD.clientKey, livePrefix: AD.livePrefix } });
    const adyenAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "adyen", merchantRef: AD.merchantAccount, live: true });
    await t.db.update(paymentAccounts).set({ accepting: true }).where(eq(paymentAccounts.id, adyenAcct.id));
    await registerMerchantAccount(t.db, s.orgId, { providerAccountId: adyenAcct.id, externalRef: AD.merchantAccount, isDefault: true });
    await t.db.update(shops).set({ defaultPaymentProvider: "adyen", defaultPaymentAccountId: adyenAcct.id }).where(eq(shops.orgId, s.orgId));
    invalidateShopSettings(t.db, s.orgId);
    const live = await readPayments(t.db, s.orgId, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    assert.deepEqual(live.provider, { id: "adyen", name: "Adyen", connected: true, mode: "live", livePaymentsAllowed: true, usable: true, problems: [] });
    assert.deepEqual(live.methods.map((m) => m.id), ["adyen", "gift_cards", "manual"]);
    noLeak(JSON.stringify(live));
    noLeak(await s.raw("/payments"));
    assert.equal(await s.patchStatus({ adyen: { livePrefix: "evil.example" } }), 400, "the SSRF-shaped prefix never reaches the row");
  });

  test("routing rules: a store without a default account is usable only while an active checkout rule targets a usable account in the same mode", async () => {
    const s = await makeShop({ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    await s.secret("stripe.secretKey", "sk_test_rule" + randomBytes(4).toString("hex"));
    await s.patch({
      stripe: { publishableKey: "pk_test_ruleabcdefgh" },
      adyen: { merchantAccount: AD.merchantAccount, clientKey: "test_CLIENTKEYZQ6abc", environment: "test" },
      braintree: { ...BT, environment: "sandbox" },
    });
    await s.secret("adyen.apiKey", AD_API);
    await s.secret("adyen.hmacKey", AD_HMAC);
    await s.secret("braintree.privateKey", BT_PRIVATE);

    const adyenTestAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "adyen", merchantRef: "adyen-test-rule", live: false, accepting: true });
    const adyenTestMid = await registerMerchantAccount(t.db, s.orgId, { providerAccountId: adyenTestAcct.id, externalRef: "adyen-test-rule", isDefault: true });
    const adyenLiveAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "adyen", merchantRef: "adyen-live-rule", live: true });
    await t.db.update(paymentAccounts).set({ accepting: true }).where(eq(paymentAccounts.id, adyenLiveAcct.id));
    const adyenLiveMid = await registerMerchantAccount(t.db, s.orgId, { providerAccountId: adyenLiveAcct.id, externalRef: "adyen-live-rule", isDefault: true });
    const btFallbackAcct = await registerPaymentAccount(t.db, s.orgId, { paymentProvider: "braintree", merchantRef: "bt-fallback-rule", live: false, accepting: true });
    const btFallbackMid = await registerMerchantAccount(t.db, s.orgId, { providerAccountId: btFallbackAcct.id, externalRef: "bt-fallback-rule", isDefault: true });

    // No rule and no default Stripe account -> unusable.
    assert.equal((await readPayments(t.db, s.orgId, {})).provider.usable, false);

    // Non-checkout rules (mit_renewal channel / billingCountry) are ignored -> still unusable.
    await t.db.insert(paymentRoutingRules).values({
      id: randomUUID(), orgId: s.orgId, priority: 1, name: "Renewals only", channel: "mit_renewal",
      paymentProvider: "adyen", providerAccountId: adyenTestAcct.id, merchantAccountId: adyenTestMid.id, createdBy: "test",
    });
    await t.db.insert(paymentRoutingRules).values({
      id: randomUUID(), orgId: s.orgId, priority: 2, name: "Billing country", billingCountry: "US",
      paymentProvider: "adyen", providerAccountId: adyenTestAcct.id, merchantAccountId: adyenTestMid.id, createdBy: "test",
    });
    assert.equal((await readPayments(t.db, s.orgId, {})).provider.usable, false);

    // Active rule in the other mode (live Adyen target on test Stripe store) -> still unusable.
    const wrongModeRuleId = randomUUID();
    await t.db.insert(paymentRoutingRules).values({
      id: wrongModeRuleId, orgId: s.orgId, priority: 3, name: "Wrong mode", channel: "checkout",
      paymentProvider: "adyen", providerAccountId: adyenLiveAcct.id, merchantAccountId: adyenLiveMid.id, createdBy: "test",
    });
    assert.equal((await readPayments(t.db, s.orgId, {})).provider.usable, false);

    // Active checkout rule with a usable same-mode target (even with a cart productTag) -> usable, problems empty.
    const usableRuleId = randomUUID();
    await t.db.insert(paymentRoutingRules).values({
      id: usableRuleId, orgId: s.orgId, priority: 4, name: "Adyen test", channel: "checkout", productTag: "vip",
      paymentProvider: "adyen", providerAccountId: adyenTestAcct.id, merchantAccountId: adyenTestMid.id, createdBy: "test",
    });
    await t.db.insert(paymentRoutingFallbacks).values({
      orgId: s.orgId, ruleId: usableRuleId, position: 1,
      paymentProvider: "braintree", providerAccountId: btFallbackAcct.id, merchantAccountId: btFallbackMid.id,
    });
    const viaRule = await readPayments(t.db, s.orgId, {});
    assert.equal(viaRule.provider.usable, true);
    assert.deepEqual(viaRule.provider.problems, []);
    noLeak(JSON.stringify(viaRule));

    // Retiring the rule's target account makes the store unusable again (even with an active fallback, matching checkoutRoute).
    await retirePaymentAccount(t.db, s.orgId, adyenTestAcct.id);
    assert.equal((await readPayments(t.db, s.orgId, {})).provider.usable, false);
  });

  test("the payment-provider page reports presence, mode and routing; no read returns a new secret, and the raw API marks each secret only as set", async () => {
    const s = await makeShop({ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    await s.patch({ payments: { primary: "adyen", walletProvider: "braintree" }, braintree: { ...BT, environment: "sandbox" }, adyen: { ...AD, environment: "live" } });
    await s.secret("braintree.privateKey", BT_PRIVATE);
    await s.secret("adyen.apiKey", AD_API);
    await s.secret("adyen.hmacKey", AD_HMAC);
    const page = await readSettingsPage(t.db, s.orgId, "payment-provider", { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
    const status = page.status as { routing: unknown; providers: Record<string, { configured: boolean; mode: string | null }> };
    assert.deepEqual(status.routing, { primary: "adyen", wallet: "braintree" });
    assert.deepEqual([status.providers.braintree!.configured, status.providers.braintree!.mode], [true, "test"]);
    assert.deepEqual([status.providers.adyen!.configured, status.providers.adyen!.mode], [true, "live"]);
    assert.deepEqual([status.providers.stripe!.configured, status.providers.stripe!.mode], [false, null]);
    assert.deepEqual(page.secrets, { "stripe.secretKey": false, "stripe.webhookSecret": false, "braintree.privateKey": true, "adyen.apiKey": true, "adyen.hmacKey": true,
      "nmi.securityKey": false, "nmi.webhookSigningKey": false, "authorizenet.transactionKey": false, "authorizenet.signatureKey": false, "paypal.clientSecret": false,
      "avalara.licenseKey": false, "anrok.apiKey": false, "zonos.apiToken": false, "signifyd.apiKey": false, "nofraud.apiKey": false, "nofraud.webhookSecret": false });
    const statusText = JSON.stringify(page.status);
    noLeak(statusText);
    for (const read of ["/settings", "/settings-pages/payment-provider", "/payments", "/settings-pages/taxes", "/tax"]) {
      const body = await s.raw(read);
      for (const secret of [BT_PRIVATE, AD_API, AD_HMAC]) assert.ok(!body.includes(secret), `${read} returns a secret`);
    }
    const sections = (page.sections as readonly { title: string; when?: readonly { name: string; is: readonly string[] }[] }[]).map((x) => [x.title, x.when ?? null]);
    assert.deepEqual(sections.find(([title]) => title === "Braintree")?.[1], [{ name: "payments.primary", is: ["braintree"] }, { name: "payments.walletProvider", is: ["braintree"] }]);
    assert.deepEqual(sections.find(([title]) => title === "Adyen")?.[1], [{ name: "payments.primary", is: ["adyen"] }]);
    assert.deepEqual(sections.find(([title]) => title === "NMI")?.[1], [{ name: "payments.primary", is: ["nmi"] }]);
    assert.deepEqual(sections.find(([title]) => title === "Authorize.Net")?.[1], [{ name: "payments.primary", is: ["authorizenet"] }]);
    assert.equal(sections.find(([title]) => title === "Active payment routing")?.[1], null);
    assert.equal(sections.find(([title]) => title === "Taxes and duties")?.[1], null);
  });
});

describe("the provider policy a frozen route would get", () => {
  test("a Braintree or Adyen route's page policy names none of Stripe's hosts and keeps the strict base", () => {
    for (const opts of [{ provider: "braintree" as const }, { provider: "adyen" as const, live: true }]) {
      const csp = checkoutCsp(new Map(), opts);
      assert.ok(!/stripe|link\.com|maps\.googleapis/.test(csp), csp);
      assert.match(csp, /default-src 'none'.*base-uri 'none'.*frame-ancestors 'none'; object-src 'none'$/);
    }
  });
});
