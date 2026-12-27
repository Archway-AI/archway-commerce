import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { checkouts, paymentSnapshots, providerOperations, shops, variants } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { pollBraintreeTransactions } from "../payments/braintree-poller.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { routeRequest } from "../shop/resolve.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { assetUrl } from "./asset-names.ts";
import { challengeDocument, isolatedOrigin, requiresBraintreeThreeDSecure } from "./braintree-3ds.ts";
import { checkoutDepsFor, threeDSecureSecret, type CheckoutDeps } from "./config.ts";
import { cartGid, writeCart } from "../cart/cart.ts";
import { newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

const checkoutOrigin = "https://shop.example";
const challengeOrigin = "https://challenge.test";
const email = "buyer@example.org";
type Policy = "off" | "required" | "sca_only";

test("V-W4-3DS3 policy considers each geography, unknowns and SCA currencies", () => {
  const us = { shopCountry: "US", shippingCountry: "US", billingCountry: "US", currency: "USD" };
  assert.equal(requiresBraintreeThreeDSecure("sca_only", us), false);
  assert.equal(requiresBraintreeThreeDSecure("sca_only", { shopCountry: "US", buyerCountry: "US", shippingCountry: "US", currency: "USD" }), false);
  assert.equal(requiresBraintreeThreeDSecure("sca_only", { shopCountry: "US", buyerCountry: "US", currency: "USD" }), false);
  assert.equal(requiresBraintreeThreeDSecure("sca_only", { shopCountry: "US", currency: "USD" }), true);
  assert.equal(requiresBraintreeThreeDSecure("sca_only", { ...us, buyerCountry: "XX", shippingCountry: "XX" }), true);
  assert.equal(requiresBraintreeThreeDSecure("required", us), true);
  assert.equal(requiresBraintreeThreeDSecure("off", { ...us, shopCountry: "DE", currency: "EUR" }), false);
  for (const country of [..."AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB".split(" "), "", undefined]) {
    for (const field of ["shopCountry", "shippingCountry", "billingCountry", "buyerCountry"]) {
      assert.equal(requiresBraintreeThreeDSecure("sca_only", { ...us, [field]: country }), field !== "buyerCountry" || !!country, `${field}=${country}`);
    }
  }
  for (const currency of ["EUR", "GBP", "SEK", "DKK", "NOK", "PLN", "CZK", "HUF", "RON", "BGN", "ISK"]) {
    assert.equal(requiresBraintreeThreeDSecure("sca_only", { ...us, currency }), true, currency);
  }
});

test("V-W4-3DS2 HTTP loopback is limited to non-live development", () => {
  const deps: CheckoutDeps = { checkoutOrigin, publicUrl: checkoutOrigin, storefrontUrl: checkoutOrigin,
    checkoutUi: "elements", tag: { env: "local", host: "shop.example" } };
  for (const origin of ["http://localhost:8020", "http://127.0.0.1:8010"]) {
    const local = { ...deps, challengeOrigin: origin };
    assert.equal(isolatedOrigin(local, false), origin);
    assert.equal(isolatedOrigin(local, true), undefined);
    assert.equal(isolatedOrigin({ ...local, tag: { ...deps.tag, env: "production" } }, false), undefined);
  }
  const live = { ...deps, checkoutOrigin: "https://shop.example.com", challengeOrigin: "https://verify.example.org" };
  assert.equal(isolatedOrigin(live, true), live.challengeOrigin);
  assert.equal(isolatedOrigin(live, true, checkoutOrigin), undefined);
  assert.equal(isolatedOrigin({ ...live, challengeOrigin }, true), undefined);
  assert.equal(isolatedOrigin({ ...deps, checkoutOrigin: "https://pay.example.com", challengeOrigin: "https://verify.example.com" }, true), undefined);
});

async function fixture(t: TestContext, country = "US") {
  const { db, drop } = await testDatabase("bt3ds");
  t.after(drop);
  const seeded = await seedShop(db, { stockB: 40 });
  const { orgId } = seeded;
  const shop = { ...seeded, ctx: { ...seeded.ctx, country } };
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_usd", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "USD" });
  await db.update(shops).set({ currency: "USD", country, defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  await db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "USD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const secret = randomUUID();
  function appFor(threeDSecure: Policy = "required", origin = challengeOrigin, fastlane = false, checkout = checkoutOrigin, adapter = gateway) {
    const env = { PAYMENTS_PRIMARY_PROVIDER: "braintree", ARCHWAY_CUSTOMER_SECRET: secret, ARCHWAY_CHECKOUT_URL: checkout,
      ARCHWAY_3DS_CHALLENGE_ORIGIN: origin };
    const settings = settingsFromEnv(env);
    const configured = { ...settings, braintree: { ...settings.braintree, ...credentials, threeDSecure,
      fastlaneEnabled: fastlane, fastlaneDomains: ["shop.example"] } };
    return testApp(db, { ...checkoutDepsFor(env, configured, paymentsFromSettings(configured, env, [adapter])), paymentsShop: orgId });
  }
  async function open(app = appFor(), prefix = "/checkouts/cn", requestOrigin = checkoutOrigin, billingCountry?: string) {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], email,
      country === "DE" ? { country: "Germany", address1: "12 Linden", city: "Berlin", zip: "10115", lastName: "Buyer" } :
      { country: "United States", province: "Mississippi", address1: "12 Pine", city: "Jackson", zip: "39201", lastName: "Buyer" });
    if (billingCountry) {
      const result = await writeCart(shop.ctx, { kind: "billing", billingAddress: { address1: "7 Linden", country: billingCountry } }, cartGid(cart));
      assert.deepEqual(result.userErrors, []);
    }
    const path = `/checkouts/cn/${cart.token}`;
    const response = await app.request(`${requestOrigin}${prefix}/${cart.token}?key=${cart.key}`);
    assert.equal(response.status, 200);
    const page = await response.text();
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
    const config = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
    const body = { key: cart.key, sessionId: attr("session-id"), revision: attr("revision") };
    const post = (action: string, extra = {}, origin = checkoutOrigin, server = app) => server.request(`${checkoutOrigin}${path}/${action}`, {
      method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ ...body, ...extra }),
    });
    const confirm = (fields: object) => post("confirm", { email, ...fields });
    async function start(mode: "iframe" | "popup" = "iframe") {
      const originalNonce = fake.nonce("card");
      const response = await post("3ds-start", { nonce: originalNonce, ...(mode === "popup" ? { mode } : {}) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const result = await response.json() as Record<string, string>;
      assert.equal(result.checkoutOrigin, checkoutOrigin);
      assert.equal(result.mode, mode);
      assert.equal(result.amount, attr("amount"));
      assert.equal(result.bin, "411111");
      assert.ok(result.challengeUrl.startsWith(challengeOrigin + path + "/3ds?c="));
      assert.ok(!("lastTwo" in result));
      assert.equal(fake.nonceLookups.at(-1), originalNonce);
      const { challengeToken, challengeUrl } = result;
      const grant = JSON.parse(Buffer.from(challengeToken.split(".")[0], "base64url").toString());
      assert.equal(grant.v, 1);
      assert.ok(grant.jti);
      assert.equal(grant.orgId, orgId);
      assert.equal(grant.checkoutOrigin, checkoutOrigin);
      assert.equal(grant.sessionId, body.sessionId);
      assert.equal(grant.revision, body.revision);
      assert.equal(grant.nonceSha256, createHash("sha256").update(originalNonce).digest("hex"));
      assert.equal(grant.amountMinor, "1500");
      assert.equal(grant.currency, "USD");
      assert.ok(!("bin" in grant || "lastTwo" in grant));
      assert.equal(grant.cardDigest, createHmac("sha256", secret).update("braintree-3ds-card.v1.411111|11").digest("base64url"));
      const context = new URL(challengeUrl).searchParams.get("c")!;
      const doc = JSON.parse(Buffer.from(context.split(".")[0], "base64url").toString());
      assert.deepEqual(doc, { v: 1, checkoutOrigin, challengeOrigin, mode, live: false,
        channel: createHash("sha256").update(challengeToken).digest("hex"), exp: grant.exp });
      assert.ok(Math.abs(grant.exp - Date.now() / 1000 - 300) < 5);
      return { originalNonce, challengeToken, challengeUrl, grant };
    }
    return { app, post, confirm, start, config, body, path, csp: response.headers.get("content-security-policy")! };
  }
  return { db, appFor, open, fake, gateway, orgId };
}

test("V-W4-3DS2 both checkout URLs add just the challenge frame origin and keep the default policy strict", async t => {
  const { open, appFor } = await fixture(t);
  const normalize = (policy: string) => policy.replaceAll(/'nonce-[^']+'/g, "'nonce'");
  for (const prefix of ["/checkout", "/checkouts/cn"]) {
    const off = await open(appFor("off"), prefix);
    const enabled = await open(appFor(), prefix);
    for (const { csp } of [off, enabled]) {
      assert.doesNotMatch(csp, /cardinal|unsafe-inline|(?:frame-src|form-action)[^;]* https:(?:[ ;]|$)/i);
    }
    assert.ok(!off.csp.includes(challengeOrigin));
    assert.equal(off.config.threeDSecure, undefined);
    assert.deepEqual(enabled.config.threeDSecure, { required: true, challengeOrigin, startPath: enabled.path + "/3ds-start" });
    assert.ok(enabled.csp.split("; ").find(s => s.startsWith("frame-src "))?.split(" ").includes(challengeOrigin));
    assert.equal(normalize(enabled.csp.replace(" " + challengeOrigin, "")), normalize(off.csp));
  }
});

test("V-W4-3DS2 sca_only isolates German card checkout and cannot be waived by the browser", async t => {
  const { open, fake, appFor } = await fixture(t, "DE");
  const { csp, config, confirm } = await open(appFor("sca_only"));
  assert.ok(csp.split("; ").find(s => s.startsWith("frame-src "))?.split(" ").includes(challengeOrigin));
  assert.doesNotMatch(csp, /cardinal|unsafe-inline|(?:frame-src|form-action)[^;]* https:(?:[ ;]|$)/i);
  assert.equal(config.threeDSecure.required, true);
  assert.equal((await confirm({ nonce: fake.nonce(), threeDSecureRequired: false })).status, 409);
  assert.equal(fake.sales.length, 0);
});

test("V-W4-3DS2 challenge headers, exact ancestors, host isolation and no checkout credentials", async t => {
  const { open, appFor, db } = await fixture(t);
  const { app, start, body, post } = await open();
  const client = await (await post("grant")).json() as { clientToken: string };
  const nonces = new Set<string>();
  for (const mode of ["iframe", "popup"] as const) {
    const { challengeUrl, challengeToken, originalNonce } = await start(mode);
    assert.equal((await routeRequest(db, new Request(challengeUrl))).kind, "shopless");
    const response = await app.request(challengeUrl);
    assert.equal(response.status, 200);
    for (const [header, value] of Object.entries({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "set-cookie": null })) {
      assert.equal(response.headers.get(header), value, header);
    }
    const csp = response.headers.get("content-security-policy")!;
    const directives = csp.split(/;\s*/);
    for (const rule of ["default-src 'none'", "frame-src https:", "form-action https:", "object-src 'none'", "base-uri 'none'",
      "frame-ancestors " + (mode === "popup" ? "'none'" : checkoutOrigin)]) assert.ok(directives.includes(rule), rule);
    assert.doesNotMatch(csp, /unsafe-inline|https:\/\/(?:songbird\.|api\.braintreegateway)/);
    assert.match(csp, /script-src [^;]*https:\/\/songbirdstag\.cardinalcommerce\.com/);
    assert.match(csp, /connect-src [^;]*https:\/\/api\.sandbox\.braintreegateway\.com/);
    const nonce = /script-src [^;]*'nonce-([^']+)'/.exec(csp)![1];
    nonces.add(nonce);
    assert.ok(directives.includes(`style-src 'self' 'nonce-${nonce}'`));
    const html = await response.text();
    assert.ok(html.includes(`nonce="${nonce}"`));
    const asset = assetUrl("providers/braintree-3ds.js");
    assert.ok(html.includes(asset));
    assert.equal((await app.request(challengeOrigin + asset)).status, 200);
    for (const secret of [checkoutOrigin, client.clientToken, body.key, body.sessionId, originalNonce, challengeToken]) assert.ok(!html.includes(secret));
    const incidental = await app.request(challengeUrl, { headers: { cookie: "cdn=fake" } });
    assert.equal(incidental.status, 200);
    assert.equal(incidental.headers.get("set-cookie"), null);
    assert.equal(incidental.headers.get("cache-control"), "no-store");
    assert.match(csp, /connect-src [^;]*https:\/\/centinelapistag\.cardinalcommerce\.com/);
    assert.doesNotMatch(csp, /centinelapi\./);
    assert.equal((await app.request(challengeUrl + "x")).status, 404);
    assert.ok([403, 404].includes((await app.request(challengeUrl.replace(challengeOrigin, checkoutOrigin))).status));
    assert.ok([403, 404].includes((await appFor("required", checkoutOrigin).request(challengeUrl)).status));
  }
  assert.equal(nonces.size, 2);
});

test("V-W4-3DS1 start refuses untrusted origins, stale ownership, wallet nonces and invalid configurations", async t => {
  const { open, fake, appFor, db } = await fixture(t);
  const { post, path, body } = await open();
  const card = { nonce: fake.nonce() };
  const start = new Request(checkoutOrigin + path + "/3ds-start", {
    method: "POST", headers: { "content-type": "application/json", origin: checkoutOrigin }, body: JSON.stringify({ ...body, ...card }),
  });
  assert.equal((await routeRequest(db, start)).kind, "shop");
  assert.equal((await post("3ds-start", card, "https://other.example")).status, 403);
  const spoof = await post("3ds-start", { ...card, bin: "555555", lastTwo: "99" });
  assert.equal(spoof.status, 200);
  assert.equal((await spoof.json() as { bin: string }).bin, "411111");
  for (const invalid of [{ key: "wrong" }, { sessionId: "wrong" }, { revision: "wrong" }, { nonce: " " }, { nonce: fake.nonce("paypal") }]) {
    const response = await post("3ds-start", { ...card, ...invalid });
    assert.ok([400, 403, 404, 409].includes(response.status), JSON.stringify(invalid));
  }
  for (const origin of ["", checkoutOrigin, "http://challenge.test", "https://challenge.test/path", "https://user@challenge.test"]) {
    const result = await post("3ds-start", card, checkoutOrigin, appFor("required", origin));
    assert.equal(result.status, 503, origin);
  }
  assert.equal(fake.sales.length, 0);
});

test("V-W4-3DS1 frictionless and challenged cards authorize once before submission, including concurrent replay", async t => {
  const { open, fake, db } = await fixture(t);
  for (const auth of [{ threeDSecureAuthenticationId: randomUUID() }, { acsTransactionId: randomUUID() }]) {
    const { start, confirm } = await open();
    const { originalNonce, challengeToken, grant } = await start();
    const nonce = fake.authenticate(originalNonce, grant, { threeDSecureInfo: { status: "authenticate_successful", liabilityShifted: true, ...auth } });
    const fields = { nonce, originalNonce, challengeToken };
    const before = fake.sales.length;
    const responses = await Promise.all([confirm(fields), confirm(fields)]);
    assert.equal(responses.filter(r => r.status === 200).length, 1);
    assert.ok((await confirm(fields)).status >= 400);
    assert.equal(fake.sales.length, before + 1);
    assert.equal(fake.nonceLookups.at(-1), nonce);
    const sale = fake.sales.at(-1)!;
    assert.equal(sale.paymentMethodNonce, nonce);
    assert.equal(sale.options.submitForSettlement, false);
    assert.deepEqual(sale.options.threeDSecure, { required: true });
    assert.equal([...fake.transactions.values()].at(-1)?.status, "submitted_for_settlement");
    const operations = JSON.stringify([await db.select().from(providerOperations), await db.select().from(paymentSnapshots)]);
    for (const secret of [originalNonce, nonce, challengeToken]) assert.ok(!operations.includes(secret));
  }
});

test("V-W4-3DS1 the signed grant must match the original nonce, checkout, revision, amount, time and provider challenge", async t => {
  const { open, fake, db, appFor } = await fixture(t);
  const { start, confirm, body, app, path } = await open();
  const { originalNonce, challengeToken, grant } = await start();
  const nonce = fake.authenticate(originalNonce, grant);
  const valid = { nonce, originalNonce, challengeToken };
  const otherOrigin = "https://other.example";
  const other = appFor("required", challengeOrigin, false, otherOrigin);
  const crossOrigin = await other.request(otherOrigin + path + "/confirm", {
    method: "POST", headers: { "content-type": "application/json", origin: otherOrigin }, body: JSON.stringify({ ...body, ...valid, email }),
  });
  assert.equal(crossOrigin.status, 409);
  const [payload, signature] = challengeToken.split(".");
  for (const changed of [
    { challengeToken: undefined }, { challengeToken: payload + "." + (signature.startsWith("A") ? "B" : "A") + signature.slice(1) },
    { originalNonce: fake.nonce() }, { revision: "stale" }, { originalNonce: undefined },
  ]) assert.ok([400, 409].includes((await confirm({ ...valid, ...changed })).status));
  assert.ok([400, 409].includes((await (await open()).confirm(valid)).status));
  const another = await start();
  const different = fake.authenticate(another.originalNonce, { ...another.grant, jti: randomUUID() });
  assert.equal((await confirm({ nonce: different, originalNonce: another.originalNonce, challengeToken: another.challengeToken })).status, 409);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 301_000 });
  assert.equal((await confirm(valid)).status, 409);
  assert.equal((await app.request(another.challengeUrl)).status, 404);
  t.mock.timers.reset();
  await db.update(checkouts).set({ shippingMinor: 600n, totalMinor: 1600n }).where(eq(checkouts.providerSessionId, body.sessionId));
  assert.equal((await confirm(valid)).status, 409);
  assert.equal(fake.sales.length, 0);
});

test("V-W4-3DS1 and V-W4-3DS3 reject swapped card details and missing, downgraded or failed authentication before sale", async t => {
  const { open, fake } = await fixture(t);
  const { start, confirm } = await open();
  const shifted = { status: "authenticate_successful", liabilityShifted: true, threeDSecureAuthenticationId: randomUUID() };
  for (const override of [
    { bin: "555555" }, { lastTwo: "99" }, { threeDSecureInfo: null },
    { threeDSecureInfo: { ...shifted, threeDSecureAuthenticationId: " " } },
    { threeDSecureInfo: { ...shifted, liabilityShifted: false } },
    ...["authenticate_failed", "authenticate_rejected", "authenticate_unable_to_authenticate", "lookup_bypassed", "unknown"].map(status =>
      ({ threeDSecureInfo: { ...shifted, status } })),
  ]) {
    const { originalNonce, challengeToken, grant } = await start();
    const nonce = fake.authenticate(originalNonce, grant, override);
    assert.equal((await confirm({ nonce, originalNonce, challengeToken })).status, 409, JSON.stringify(override));
    assert.equal(fake.nonceLookups.at(-1), nonce);
  }
  assert.equal(fake.sales.length, 0);
});

test("V-W4-3DS3 authorized transactions missing proof are voided before settlement, including recovery", async t => {
  const { open, fake, gateway, db, orgId } = await fixture(t);
  for (const lost of [false, true]) {
    const { start, confirm } = await open();
    const { originalNonce, challengeToken, grant } = await start();
    const nonce = fake.authenticate(originalNonce, grant);
    fake.nextSaleThreeDSecureInfo = lost
      ? { status: "authenticate_successful", liabilityShifted: true, threeDSecureAuthenticationId: randomUUID() }
      : null;
    fake.loseNextResponse = lost;
    assert.equal((await confirm({ nonce, originalNonce, challengeToken })).status, lost ? 200 : 409);
    if (lost) await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 1000));
    assert.equal([...fake.transactions.values()].at(-1)?.status, "voided");
  }
  assert.equal(fake.sales.length, 2);
});

test("V-W4-3DS3 required checkout disables Fastlane and trusts only provider-verified wallet types", async t => {
  const { open, fake, appFor } = await fixture(t);
  for (const wallet of ["venmo", "paypal"] as const) {
    const { config, post, confirm } = await open(appFor("required", challengeOrigin, true));
    assert.deepEqual(config.methods, ["card", "paypal", "venmo"]);
    const grant = await (await post("grant", { fastlane: true })).json() as { fastlane?: boolean };
    assert.equal(grant.fastlane, false);
    assert.ok(fake.clientTokenRequests.every(request => !request.domains));
    const method = wallet === "venmo" ? "venmo" : undefined;
    const before = fake.sales.length;
    const card = fake.nonce();
    assert.equal((await confirm({ nonce: card, method, threeDSecureRequired: false })).status, 409);
    assert.equal(fake.sales.length, before);
    const nonce = fake.nonce(wallet);
    assert.equal((await confirm({ nonce, method })).status, 200);
    assert.equal(fake.nonceLookups.at(-1), nonce);
    assert.equal(fake.sales.length, before + 1);
    assert.equal(fake.sales.at(-1)?.options.threeDSecure, undefined);
  }
});

test("V-W4-3DS3 missing provider linkage leaves only independently verified wallets available", async t => {
  const { gateway, open, fake, appFor } = await fixture(t);
  const withoutProof = { ...gateway, threeDSecureLinkageProven: false };
  const { config, post, confirm, csp } = await open(appFor("required", challengeOrigin, true, checkoutOrigin, withoutProof));
  assert.deepEqual(config.methods, ["paypal", "venmo"]);
  assert.equal(config.threeDSecure, undefined);
  assert.ok(!csp.includes(challengeOrigin));
  const nonce = fake.nonce();
  assert.equal((await post("3ds-start", { nonce })).status, 503);
  assert.equal((await confirm({ nonce, method: "paypal" })).status, 409);
  assert.equal((await confirm({ nonce: fake.nonce("paypal"), method: "paypal" })).status, 200);
  assert.equal(fake.sales.length, 1);
});

test("a separate billing country participates in the checkout's 3DS decision", async t => {
  const { open, appFor } = await fixture(t);
  const { config } = await open(appFor("sca_only"), undefined, undefined, "Germany");
  assert.equal(config.threeDSecure?.required, true);
  assert.equal(config.billingAddress.streetAddress, "7 Linden");
  assert.equal(config.billingAddress.countryCodeAlpha2, "DE");
});

test("US sca_only checkout checks the issuer before selling a card", async t => {
  const { open, appFor, fake } = await fixture(t);
  const { config, confirm } = await open(appFor("sca_only"));
  assert.equal(config.threeDSecure, undefined);
  for (const nonce of [fake.nonce("card", { countryOfIssuance: "DEU" }), fake.nonce("card", undefined, { countryOfIssuance: "GB" })]) {
    assert.equal((await confirm({ nonce })).status, 409);
    assert.equal(fake.nonceLookups.at(-1), nonce);
    assert.equal(fake.sales.length, 0);
  }
  assert.equal((await confirm({ nonce: fake.nonce("card", { countryOfIssuance: "USA" }) })).status, 200);
  assert.equal(fake.sales.length, 1);
});

test("concurrent document grants retain their own channels and frame policies across app instances", async t => {
  const { open, appFor } = await fixture(t);
  const { start } = await open();
  const frame = await start();
  const popup = await start("popup");
  for (const [grant, ancestor] of [[frame, checkoutOrigin], [popup, "'none'"]] as const) {
    const response = await appFor().request(grant.challengeUrl);
    assert.ok(response.headers.get("content-security-policy")?.includes("frame-ancestors " + ancestor));
    assert.ok((await response.text()).includes(createHash("sha256").update(grant.challengeToken).digest("hex")));
  }
});

test("live documents use production Centinel and reject the wrong key or origin", () => {
  const secret = randomUUID();
  const payload = Buffer.from(JSON.stringify({ v: 1, checkoutOrigin, challengeOrigin, mode: "iframe", live: true,
    channel: "a".repeat(64), exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url");
  const token = payload + "." + createHmac("sha256", secret).update("braintree-3ds-doc.v1." + payload).digest("base64url");
  const doc = challengeDocument(challengeOrigin, token, secret)!;
  assert.match(doc.csp, /connect-src [^;]*https:\/\/centinelapi\.cardinalcommerce\.com/);
  assert.doesNotMatch(doc.csp, /centinelapistag/);
  assert.equal(challengeDocument(challengeOrigin, token, randomUUID()), undefined);
  assert.equal(challengeDocument(checkoutOrigin, token, secret), undefined);
});

test("custom checkout hosts sharing the challenge site omit card verification on start and resume", async t => {
  const { open, appFor } = await fixture(t);
  const origin = "https://pay.example.com";
  const challenge = "https://verify.example.com";
  const { app, config, body, path, csp } = await open(appFor("required", challenge), "/checkouts/cn", origin);
  assert.ok(!config.methods.includes("card"));
  assert.ok(!csp.includes(challenge));
  const resume = await app.request(`${origin}${path}?key=${body.key}&wallet_return=${config.handle}`);
  assert.equal(resume.status, 200);
  assert.ok(!resume.headers.get("content-security-policy")?.includes(challenge));
  assert.ok(!(await resume.text()).includes(challenge));
});

test("a dedicated signing secret takes precedence over the status link key at 32 characters", () => {
  const fallback = randomUUID();
  const dedicated = randomUUID().replaceAll("-", "");
  assert.equal(threeDSecureSecret({}, fallback), fallback);
  assert.equal(threeDSecureSecret({ ARCHWAY_3DS_GRANT_SECRET: dedicated }, fallback), dedicated);
  assert.equal(threeDSecureSecret({ ARCHWAY_3DS_GRANT_SECRET: dedicated.slice(1) }, fallback), fallback);
  assert.equal(threeDSecureSecret({}, "short"), undefined);
});
