// Exercise the real governed routes and sealed shop settings. Only the provider HTTP boundary is replaced.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { fraudAccounts, shops } from "../db/schema.ts";
import { adminRoutes } from "../admin/routes.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { FakeNoFraud } from "../fraud/fake-nofraud.ts";
import { FakeSignifyd } from "../fraud/fake-signifyd.ts";
import { FakeZonos } from "../landed-cost/fake-zonos.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { platformShopRoutes } from "./platform.ts";
import { checkPaymentConnection } from "./payment-probes.ts";
import { healthChecks } from "./settings-pages.ts";
import { registerMerchantAccount, registerPaymentAccount, retirePaymentAccount, unretirePaymentAccount } from "../payments/accounts.ts";
import { readPayments } from "./payments-admin.ts";
import { paymentsFromSettings } from "./payments.ts";
import { loadShopSettings, expandSettings } from "./settings.ts";

const path = "/settings-pages/payment-provider";
const check = path + "/test-connection";
const providers = ["stripe", "braintree", "adyen", "avalara", "anrok"] as const;
const tail = randomBytes(16).toString("hex");
const secrets = {
  "stripe.secretKey": "sk_test_" + tail,
  "braintree.privateKey": "private_" + tail,
  "adyen.apiKey": "api_" + tail,
  "adyen.hmacKey": tail,
  "nmi.securityKey": "security_" + tail,
  "nmi.webhookSigningKey": "signing_" + tail,
  "authorizenet.transactionKey": "transaction_" + tail,
  "authorizenet.signatureKey": tail.repeat(4),
  "avalara.licenseKey": "license_" + tail,
  "anrok.apiKey": "token_" + tail,
  "zonos.apiToken": "duty_" + tail,
  "signifyd.apiKey": "team_" + tail,
  "nofraud.apiKey": "fraud_" + tail,
  "nofraud.webhookSecret": "hook_" + tail,
};
const settings = {
  braintree: { environment: "sandbox", merchantId: "merchant", merchantAccountId: "account", publicKey: "public" },
  nmi: { environment: "sandbox", tokenizationKey: "tokenization-key" },
  authorizenet: { environment: "sandbox", apiLoginId: "api-login", clientKey: "client-key" },
  adyen: { environment: "test", merchantAccount: "merchant", clientKey: "test_abcdefgh" },
  avalara: { environment: "sandbox", accountId: "123", companyCode: "example" },
  anrok: { environment: "sandbox" },
};
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const originalKey = process.env.ARCHWAY_SECRETS_KEY;
const originalGate = process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
const originalExperimental = process.env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS;
let fixture: Awaited<ReturnType<typeof testDatabase>>;
let admin: ReturnType<typeof adminRoutes>;
const calls: Request[] = [];
let respond: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ authenticated: true, message: "upstream-" + tail });

before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
  process.env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS = "1";
  fixture = await testDatabase("providerconsole");
  const runtime = runtimeFor(fixture.db, standaloneGovernance(fixture.db), {
    probes: {
      paymentFetch: async (input, init) => {
        calls.push(new Request(input, init));
        return respond(String(input), init ?? {});
      },
    },
  });
  admin = adminRoutes(fixture.db, { runtime });
});
after(async () => {
  if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = originalKey;
  if (originalGate === undefined) delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS; else process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = originalGate;
  if (originalExperimental === undefined) delete process.env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS; else process.env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS = originalExperimental;
  await fixture?.drop();
});

async function newShop() {
  const platform = platformShopRoutes(fixture.db, platformKey);
  const made = await platform.request("/admin/v1/platform/shops", {
    method: "POST", headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" },
    body: JSON.stringify({ name: "Console", handle: "console-" + randomUUID() }),
  });
  assert.equal(made.status, 201);
  const { orgId, staffKey } = await made.json() as { orgId: string; staffKey: string };
  const call = async (route: string, body?: unknown, key = staffKey) => {
    const res = await admin.request(`/admin/v1/orgs/${orgId}${route}`, {
      method: body === undefined ? "GET" : route === "/settings" ? "PATCH" : "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify(body),
    });
    const text = await res.clone().text();
    assert.ok(!text.includes(tail) && !text.includes("upstream-"), "the response must omit credentials and provider details");
    return res;
  };
  const patch = async (values: unknown) => assert.equal((await call("/settings", values)).status, 200);
  const seal = async (name: string, value: string) => assert.equal((await call("/settings/secrets", { name, value })).status, 200);
  return {
    orgId, call, patch, seal,
    configure: async (live = false) => {
      const environment = live ? "production" : "sandbox";
      await patch({
        braintree: { ...settings.braintree, environment },
        nmi: { ...settings.nmi, environment },
        authorizenet: { ...settings.authorizenet, environment },
        adyen: live ? { ...settings.adyen, environment: "live", clientKey: "live_abcdefgh", livePrefix: "example" } : settings.adyen,
        avalara: { ...settings.avalara, environment }, anrok: { environment },
        zonos: { environment, accountNumber: "account" }, signifyd: { environment }, nofraud: { environment },
      });
      for (const [name, value] of Object.entries(secrets)) await seal(name, live && name === "stripe.secretKey" ? "rk_live_" + tail : value);
    },
    status: async () => {
      const res = await call(path);
      assert.equal(res.status, 200);
      return (await res.json()).status;
    },
  };
}

test("the capture setting updates the shop and payments view together and can be cleared", async () => {
  const shop = await newShop();
  for (const captureMethod of ["manual", "manual_on_fulfill", "automatic", "manual", null]) {
    await shop.patch({ payments: { captureMethod } });
    const [row] = await fixture.db.select({ method: shops.captureMethod }).from(shops).where(eq(shops.orgId, shop.orgId));
    assert.equal(row.method, captureMethod ?? "automatic");
    const { capture } = await (await shop.call("/payments")).json();
    assert.equal(capture.method, row.method);
    assert.deepEqual(capture.options, ["automatic", "manual", "manual_on_fulfill"]);
    assert.ok(capture.detail);
  }
});

test("health follows the primary account even with a different Stripe configuration", () => {
  for (const primary of ["stripe", "braintree", "adyen", "nmi", "authorizenet"] as const) {
    const label = primary === "authorizenet" ? "Authorize.Net" : primary;
    const fields = primary === "stripe" ? {} : settings[primary];
    const values = Object.fromEntries(Object.entries(fields).map(([key, value]) => [primary + "." + key, value]));
    const health = (config: Record<string, string>) => healthChecks(expandSettings({ "payments.primary": primary, ...config }), { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }).find(c => c.id === "payments")!;
    const missing = health(primary === "stripe" ? {} : { "stripe.secretKey": secrets["stripe.secretKey"] });
    assert.equal(missing.ok, false);
    assert.match(missing.detail, new RegExp(label, "i"));
    const ready = health({ ...values, ...secrets, "stripe.secretKey": primary === "stripe" ? secrets["stripe.secretKey"] : "" });
    assert.equal(ready.ok, true);
    assert.match(ready.detail, new RegExp(label + ".*test", "i"));
    assert.ok(!ready.detail.includes(tail));
  }
});

test("media health fails when selected provider credentials are missing or unusable", () => {
  const mediaCheck = (config: Record<string, string>, env: NodeJS.ProcessEnv = { VERCEL_ENV: "production" }) =>
    healthChecks(expandSettings(config), env).find(c => c.id === "media")!;

  const missingBlob = mediaCheck({ "media.storage": "vercel_blob" });
  assert.equal(missingBlob.ok, false);
  assert.match(missingBlob.detail, /media\.blobToken is not set/);

  const missingS3 = mediaCheck({ "media.storage": "s3", "media.s3Region": "auto" });
  assert.equal(missingS3.ok, false);
  assert.match(missingS3.detail, /media\.s3Bucket/);

  const missingCloudinary = mediaCheck({ "media.storage": "cloudinary" });
  assert.equal(missingCloudinary.ok, false);
  assert.match(missingCloudinary.detail, /media\.cloudinaryCloudName/);

  const localProd = mediaCheck({}, { VERCEL_ENV: "production" });
  assert.equal(localProd.ok, false);
  assert.match(localProd.detail, /local disk/);

  const readyBlob = mediaCheck({ "media.storage": "vercel_blob", "media.blobToken": "vercel_blob_rw_stub" });
  assert.equal(readyBlob.ok, true);
  assert.equal(readyBlob.detail, "Uploads go to vercel_blob.");
  assert.ok(!readyBlob.detail.includes("vercel_blob_rw_stub"));
});

test("webhooks use the shop URL and id, and tax readiness covers active and inactive engines", async () => {
  const shop = await newShop();
  const empty = await shop.status();
  assert.deepEqual(empty.webhooks, { paypal: null, stripe: null, braintree: null, adyen: null, nmi: null, authorizenet: null, signifyd: null, nofraud: null });
  assert.equal(empty.tax.provider, "none");
  assert.equal((await shop.call("/settings", { urls: { publicUrl: "https://user:" + tail + "@shop.example" } })).status, 400);
  for (const suffix of ["?token=" + tail, "?", "#"]) {
    await shop.patch({ urls: { publicUrl: "https://shop.example/" + suffix } });
    assert.deepEqual((await shop.status()).webhooks, empty.webhooks);
  }
  await shop.patch({ urls: { publicUrl: "https://shop.example/" }, tax: { provider: "avalara" }, payments: { primary: "adyen", walletProvider: "braintree" } });
  const partial = await shop.status();
  assert.equal(partial.tax.configured, false);
  assert.ok(partial.tax.problems.length);
  await shop.configure();
  const status = await shop.status();
  assert.deepEqual(status.routing, { primary: "adyen", wallet: "braintree" });
  assert.deepEqual(status.webhooks, {
    paypal: "https://shop.example/webhooks/paypal/" + shop.orgId,
    stripe: "https://shop.example/webhooks/stripe/" + shop.orgId,
    signifyd: "https://shop.example/webhooks/fraud/signifyd/" + shop.orgId,
    nofraud: "https://shop.example/webhooks/fraud/nofraud/" + shop.orgId,
    braintree: "https://shop.example/webhooks/payments/braintree/" + shop.orgId,
    nmi: "https://shop.example/webhooks/payments/nmi/" + shop.orgId,
    authorizenet: "https://shop.example/webhooks/payments/authorizenet/" + shop.orgId,
    adyen: "https://shop.example/webhooks/payments/adyen/" + shop.orgId,
  });
  assert.equal(status.taxProviders.anrok.usable, true);
  for (const provider of ["avalara", "anrok", "stripe_tax"]) {
    await shop.patch({ tax: { provider } });
    const { tax } = await shop.status();
    assert.equal(tax.provider, provider);
    assert.equal(tax.mode, "test");
    assert.equal(tax.liveAllowed, false);
    if (provider === "avalara" || provider === "anrok") {
      const parity = await shop.call("/tax");
      assert.equal(parity.status, 200);
      assert.equal((await parity.json()).activeTaxProvider, provider);
    }
    assert.equal(tax.configured, true);
    assert.equal(tax.usable, true);
    assert.deepEqual(tax.problems, []);
  }
  const unimplementedTax = await shop.call("/settings", { tax: { provider: "built_in_rates" } });
  assert.equal(unimplementedTax.status, 422);
});

test("staff and owners share five checks per shop per ten minutes, with no allowance consumed by agents", async () => {
  const shop = await newShop();
  await shop.configure();
  const staff = await createKey(fixture.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Console staff" });
  const agent = await createKey(fixture.db, { orgId: shop.orgId, kind: "agent", onBehalfOf: staff.id, display: "Console agent" });
  const before = calls.length;
  assert.equal((await shop.call(check, { provider: "stripe" }, agent.key)).status, 403);
  const basic = (text: string) => "Basic " + Buffer.from(text).toString("base64");
  const expected = {
    stripe: ["/v1/balance", "Bearer " + secrets["stripe.secretKey"]],
    braintree: ["/merchants/merchant/merchant_accounts/account", basic("public:" + secrets["braintree.privateKey"])],
    adyen: ["/v71/paymentMethods", secrets["adyen.apiKey"]],
    avalara: ["/api/v2/utilities/ping", basic("123:" + secrets["avalara.licenseKey"])],
    anrok: ["/v1/seller/jurisdictions", "Bearer " + secrets["anrok.apiKey"]],
  };
  for (const provider of providers) {
    const res = await shop.call(check, { provider }, provider === "stripe" ? staff.key : undefined);
    assert.equal(res.status, 200, provider);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider, provider);
    assert.equal(body.mode, "test");
    assert.ok(Number.isFinite(body.latencyMs) && body.latencyMs >= 0);
    assert.ok(typeof body.summary === "string" && body.summary.length > 0);
    const request = calls.at(-1)!;
    const [pathname, auth] = expected[provider];
    assert.equal(new URL(request.url).pathname, pathname);
    assert.equal(request.method, provider === "adyen" ? "POST" : "GET");
    assert.equal(request.redirect, "error");
    assert.ok(request.headers.get(provider === "adyen" ? "x-api-key" : "authorization") === auth, provider);
    if (provider === "adyen") assert.equal((await request.json()).merchantAccount, "merchant");
  }
  const denied = await shop.call(check, { provider: "stripe" });
  assert.equal(denied.status, 429);
  const wait = Number(denied.headers.get("Retry-After"));
  assert.ok(wait > 0 && wait <= 600);
  assert.equal(calls.length - before, 5);
  const other = await newShop();
  assert.equal((await other.call(check, { provider: "stripe" })).status, 400);
  assert.equal(calls.length - before, 5, "another shop cannot use the first shop's settings");
});

test("invalid bodies, absent credentials and blocked live modes never contact a provider", async () => {
  const before = calls.length;
  const invalid = await newShop();
  for (const body of [{}, { provider: "unknown" }, { provider: ["stripe"] }, { provider: "stripe", extra: tail }]) {
    assert.equal((await invalid.call(check, body)).status, 400);
  }
  const empty = await newShop();
  const live = await newShop();
  await live.configure(true);
  await live.patch({ tax: { provider: "anrok" } });
  const status = await live.status();
  assert.equal(status.tax.mode, "live");
  assert.equal(status.tax.usable, false);
  assert.ok(status.tax.problems.length);
  for (const provider of providers) {
    const missing = await empty.call(check, { provider });
    assert.equal(missing.status, 400);
    assert.match(await missing.text(), new RegExp("Save your " + provider + " credentials first", "i"));
    const denied = await live.call(check, { provider });
    assert.equal(denied.status, 403, provider);
    assert.match(await denied.text(), /live/i);
  }
  assert.equal(calls.length, before);
});

test("anonymous or malformed AvaTax pings, HTTP failures and transport exceptions return sanitized errors", async () => {
  const shop = await newShop();
  await shop.configure();
  const success = respond;
  try {
    for (const fail of [
      () => Response.json({ authenticated: false, message: "upstream-" + tail }),
      () => Response.json({ authenticated: true, message: "x".repeat(4 * 1024 * 1024) }),
      () => new Response(Buffer.concat([Buffer.from('{"authenticated":true,"message":"'), Buffer.from([0xff]), Buffer.from('"}')])),
      () => new Response("upstream-" + tail, { status: 401 }),
      () => { throw new Error("upstream-" + tail); },
    ]) {
      respond = fail;
      const before = calls.length;
      const res = await shop.call(check, { provider: "avalara" });
      assert.equal(calls.length - before, 1);
      assert.equal(res.status, 502);
      assert.ok((await res.text()).length > 2);
    }
  } finally { respond = success; }
});

test("a padded live Stripe key is gated before transport, and an allowed live probe uses the same offline seam", async () => {
  const saved = expandSettings({ "stripe.secretKey": "  sk_live_" + tail });
  let attempts = 0;
  const transport: typeof fetch = async () => {
    attempts++;
    return Response.json({ message: "upstream-" + tail });
  };
  await assert.rejects(checkPaymentConnection("stripe", saved, {}, transport), /Live payments are off/);
  assert.equal(attempts, 0);
  const result = await checkPaymentConnection("stripe", saved, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, transport);
  assert.equal(attempts, 1);
  assert.equal(result.mode, "live");
  assert.ok(!JSON.stringify(result).includes(tail));
});

test("Collect.js and AcceptUI use saved credentials for read-only tests, with sanitized provider failures", async () => {
  const shop = await newShop();
  const name = "authorizenet.signatureKey";
  for (const value of [tail, "g".repeat(128), tail.repeat(4) + " "]) {
    assert.equal((await shop.call("/settings/secrets", { name, value })).status, 400);
  }
  await shop.configure();
  const saved = await (await shop.call(path)).json();
  for (const key of Object.keys(secrets)) {
    assert.equal(saved.secrets[key], true);
    assert.ok(!(key in saved.settings));
  }
  const original = respond;
  try {
    for (const provider of ["nmi", "authorizenet"] as const) {
      await shop.patch({ payments: { primary: provider } });
      const payment = await (await shop.call("/payments")).json();
      assert.equal(payment.provider.id, provider);
      assert.equal(payment.methods[0].id, provider);
      assert.equal(payment.provider.usable, false);
      assert.equal(payment.methods[0].enabled, false);
      assert.equal(saved.status.providers[provider].usable, true);
      respond = () => provider === "nmi" ? new Response("<nm_response/>") : Response.json({ messages: { resultCode: "Ok" } });
      const response = await shop.call(check, { provider });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, provider);
      const request = calls.at(-1)!;
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      assert.ok(!request.url.includes(tail));
      if (provider === "nmi") {
        assert.equal(new URL(request.url).pathname, "/api/query.php");
        const form = new URLSearchParams(await request.text());
        assert.ok(form.get("security_key") === secrets["nmi.securityKey"]);
        assert.equal(form.get("test_mode"), "enabled");
      } else {
        assert.equal(request.url, "https://apitest.authorize.net/xml/v1/request.api");
        const { merchantAuthentication } = (await request.json()).getSettledBatchListRequest;
        assert.ok(merchantAuthentication.transactionKey === secrets["authorizenet.transactionKey"]);
        assert.equal(merchantAuthentication.name, settings.authorizenet.apiLoginId);
      }
      respond = () => Response.json({ messages: { resultCode: "Error" }, reason: "upstream-" + tail });
      assert.equal((await shop.call(check, { provider })).status, 502);
    }
  } finally { respond = original; }
});

test("live NMI and Authorize.Net probes require explicit permission before making a request", async () => {
  const shop = await newShop();
  await shop.configure(true);
  const before = calls.length;
  for (const provider of ["nmi", "authorizenet"]) {
    assert.equal((await shop.call(check, { provider })).status, 403);
  }
  assert.equal(calls.length, before);
});

test("saved card gateways bind one mode and continue servicing retired routes", async () => {
  const shop = await newShop();
  const { db } = fixture;
  const { orgId } = shop;
  await shop.configure();
  const payments = paymentsFromSettings(await loadShopSettings(db, orgId), { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" });
  for (const paymentProvider of ["nmi", "authorizenet"] as const) {
    const account = await registerPaymentAccount(db, orgId, { paymentProvider, merchantRef: "principal", live: false, accepting: true });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "merchant", currency: "USD" });
    const route = { orgId, paymentProvider, accountId: account.id, merchantAccountId: merchant.id, live: false };
    assert.deepEqual(payments.registry(orgId, { db, route }).get(merchant.id)?.route, route);
    assert.equal(payments.registry(orgId, { db, route: { ...route, live: true } }).size, 0);
    assert.throws(() => payments.registry(randomUUID(), { db, route }), /different shop/);
    await retirePaymentAccount(db, orgId, account.id);
    const scheduled = await payments.scheduledRegistry!(db, orgId);
    assert.deepEqual(scheduled.get(merchant.id)?.route, route);
    assert.equal((await unretirePaymentAccount(db, orgId, account.id)).accepting, true);
  }
});

test("Zonos DDP and fraud probes read saved credentials without creating orders or cases", async () => {
  const shop = await newShop();
  await shop.configure();
  await shop.patch({ landedCost: { provider: "zonos", ddpCountries: "CA" }, fraud: { provider: "signifyd" } });
  const status = await shop.status();
  assert.equal(status.landedCostProvider, "zonos");
  assert.equal(status.fraudProvider, "signifyd");
  const zonos = new FakeZonos(secrets["zonos.apiToken"]);
  const signifyd = new FakeSignifyd(secrets["signifyd.apiKey"]);
  const nofraud = new FakeNoFraud(secrets["nofraud.apiKey"]);
  const original = respond;
  try {
    for (const [provider, fake] of Object.entries({ zonos, signifyd, nofraud })) {
      assert.equal(status.providers[provider].usable, true);
      respond = fake.transport;
      const response = await shop.call(check, { provider });
      assert.equal(response.status, 200, provider);
      const result = await response.json();
      assert.equal(result.provider, provider);
      assert.equal(result.mode, "test");
      assert.match(result.summary, provider === "zonos" ? /Connected to Zonos/ : /Credentials remain unverified/);
      assert.equal(fake.calls, 1);
    }
    assert.deepEqual(zonos.requests.map(r => r.operationName), ["Status"]);
    assert.equal(signifyd.requests[0].method, "GET");
    assert.match(signifyd.requests[0].path, /^\/orders\/[0-9a-f-]{36}\/decision$/);
    assert.equal(nofraud.requests[0].method, "GET");
    assert.ok(nofraud.requests[0].path.startsWith("/api/v1/status_by_url/"));
    assert.equal(zonos.orders.size + signifyd.cases.size + nofraud.transactions.size, 0);
  } finally { respond = original; }
});

test("duty and fraud tests block missing and live credentials and sanitize provider failures", async () => {
  const empty = await newShop();
  const live = await newShop();
  const sandbox = await newShop();
  await live.configure(true);
  await sandbox.configure();
  const before = calls.length;
  const providers = ["zonos", "signifyd", "nofraud"];
  for (const provider of providers) {
    assert.equal((await empty.call(check, { provider })).status, 400);
    assert.equal((await live.call(check, { provider })).status, 403);
    assert.equal((await live.status()).providers[provider].usable, false);
  }
  assert.equal(calls.length, before);
  const original = respond;
  try {
    for (const provider of providers) {
      respond = () => new Response("upstream-" + tail, { status: 401 });
      assert.equal((await sandbox.call(check, { provider })).status, 502);
    }
    respond = () => Response.json({ errors: [{ message: "upstream-" + tail }] });
    assert.equal((await sandbox.call(check, { provider: "zonos" })).status, 502);
    respond = () => { throw new Error("upstream-" + tail); };
    assert.equal((await sandbox.call(check, { provider: "nofraud" })).status, 502);
  } finally { respond = original; }
});

test("fraud selection binds saved keys, rotates accounts and disables new routing without losing history", async () => {
  const shop = await newShop();
  const accounts = () => fixture.db.select().from(fraudAccounts).where(eq(fraudAccounts.orgId, shop.orgId));
  await shop.patch({ fraud: { provider: "signifyd" }, signifyd: { environment: "sandbox" } });
  assert.equal((await shop.status()).fraudProvider, "none");
  await shop.seal("signifyd.apiKey", secrets["signifyd.apiKey"]);
  assert.equal((await shop.status()).fraudProvider, "signifyd");
  const [first] = await accounts();
  assert.equal(first.live, false);
  assert.equal((await shop.call("/settings", { signifyd: { environment: "production" } })).status, 409);
  assert.equal((await shop.call("/settings", { fraud: { provider: "nofraud" } })).status, 409);
  await shop.seal("signifyd.apiKey", "replacement_" + tail);
  const rotated = await accounts();
  assert.equal(rotated.length, 2);
  assert.ok(rotated.find(a => a.id === first.id)?.retiredAt);
  assert.ok(rotated.some(a => a.id !== first.id && a.active && !a.retiredAt));
  await shop.seal("nofraud.apiKey", secrets["nofraud.apiKey"]);
  await shop.patch({ nofraud: { environment: "sandbox" } });
  assert.equal((await shop.status()).fraudProvider, "signifyd");
  await shop.patch({ fraud: { provider: "nofraud" } });
  assert.equal((await shop.status()).fraudProvider, "nofraud");
  await shop.patch({ fraud: { provider: "none" } });
  assert.equal((await shop.status()).fraudProvider, "none");
  assert.equal((await accounts()).length, 3);
});

test("Braintree 3DS policy defaults off and the card detail follows the shop and deployment", async () => {
  const shop = await newShop();
  const env = { ARCHWAY_3DS_CHALLENGE_ORIGIN: "https://verify.test" };
  await shop.patch({ payments: { primary: "braintree" } });
  assert.equal((await loadShopSettings(fixture.db, shop.orgId)).braintree.threeDSecure, "off");
  const detail = async (deployment: NodeJS.ProcessEnv) => (await readPayments(fixture.db, shop.orgId, deployment)).methods[0].detail;
  assert.match(await detail(env), /policy is off/);
  for (const threeDSecure of ["required", "sca_only"]) {
    await shop.patch({ braintree: { threeDSecure } });
    assert.equal((await loadShopSettings(fixture.db, shop.orgId)).braintree.threeDSecure, threeDSecure);
    assert.match(await detail({}), /missing or invalid/);
    assert.match(await detail({ ARCHWAY_3DS_CHALLENGE_ORIGIN: "https://verify.test/path" }), /missing or invalid/);
    assert.match(await detail(env), /ARCHWAY_3DS_CHALLENGE_ORIGIN is valid.*unavailable in this release/);
  }
  assert.equal((await shop.call("/settings", { braintree: { threeDSecure: "optional" } })).status, 400);
});

test("Direct PayPal BYOK probes saved credentials and binds the original seller in sandbox only", async () => {
  const shop = await newShop();
  const { db } = fixture;
  const { orgId } = shop;
  const provider = "paypal";
  const merchantRef = "SELLER";
  const fake = new FakePayPal();
  const original = respond;
  try {
    respond = fake.fetch;
    assert.equal((await shop.call(check, { provider })).status, 400);
    await shop.patch({ payments: { primary: provider }, paypal: {
      environment: "sandbox", clientId: "platform", merchantId: merchantRef, webhookId: "webhook",
    } });
    await shop.seal("paypal.clientSecret", "test-only");
    const account = await registerPaymentAccount(db, orgId, { paymentProvider: provider, merchantRef, live: false, accepting: true });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: merchantRef, isDefault: true });
    const route = { orgId, paymentProvider: provider, accountId: account.id, merchantAccountId: merchant.id, live: false } as const;
    const payments = paymentsFromSettings(await loadShopSettings(db, orgId), {});
    assert.deepEqual(payments.registry(orgId, { db, route }).get(merchant.id)?.route, route);
    assert.equal(payments.registry(orgId, { db, route: { ...route, live: true } }).size, 0);
    const result = await shop.call(check, { provider });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).provider, provider);
    assert.deepEqual(fake.requests.map(req => new URL(req.url).pathname), ["/v1/oauth2/token"]);
    assert.equal(fake.requests[0].headers.has("PayPal-Auth-Assertion"), false);
    await shop.seal("paypal.clientSecret", "wrong");
    assert.equal((await shop.call(check, { provider })).status, 502);
    assert.equal(new URL(fake.requests[1].url).pathname, "/v1/oauth2/token");
    assert.equal(fake.requests[1].headers.has("PayPal-Auth-Assertion"), false);
    assert.equal((await readPayments(db, orgId)).provider.name, "Direct PayPal");
    await retirePaymentAccount(db, orgId, account.id);
    const retired = paymentsFromSettings(await loadShopSettings(db, orgId), {});
    assert.equal(retired.paypal, undefined);
    assert.deepEqual((await retired.scheduledRegistry!(db, orgId)).get(merchant.id)?.route, route);
    await shop.patch({ paypal: { environment: "production" } });
    assert.equal((await shop.call(check, { provider })).status, 403);
    assert.equal(fake.requests.length, 2);
  } finally { respond = original; }
});

test("selecting experimental preview adapters via PATCH /settings returns 422 when ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS is unset", async () => {
  const lockedAdmin = adminRoutes(fixture.db, { connect: { env: {} } });
  const platform = platformShopRoutes(fixture.db, platformKey);
  const made = await platform.request("/admin/v1/platform/shops", {
    method: "POST", headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" },
    body: JSON.stringify({ name: "Gated", handle: "gated-" + randomUUID() }),
  });
  assert.equal(made.status, 201);
  const { orgId, staffKey } = await made.json() as { orgId: string; staffKey: string };
  const patch = (body: unknown) => lockedAdmin.request(`/admin/v1/orgs/${orgId}/settings`, {
    method: "PATCH",
    headers: { authorization: "Bearer " + staffKey, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify(body),
  });
  const res = await patch({ payments: { primary: "adyen" } });
  assert.equal(res.status, 422);
  assert.match(await res.text(), /ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1/);
  assert.equal((await patch({ tax: { provider: "avalara" } })).status, 422);
  assert.equal((await patch({ landedCost: { provider: "zonos" } })).status, 422);
  assert.equal((await patch({ fraud: { provider: "signifyd" } })).status, 422);
  assert.equal((await patch({ payments: { primary: "braintree" }, tax: { provider: "stripe_tax" } })).status, 200);
});
