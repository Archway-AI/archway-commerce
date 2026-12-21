import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfiguredSandboxes, inspectSandboxEnv } from "./verify-vendor-sandboxes.ts";

const script = fileURLToPath(new URL("./verify-vendor-sandboxes.ts", import.meta.url));
const stripe = { STRIPE_SECRET_KEY: "sk_test_fixture" };
const braintree = {
  BRAINTREE_ENVIRONMENT: "sandbox", BRAINTREE_MERCHANT_ID: "merchant",
  BRAINTREE_PUBLIC_KEY: "public", BRAINTREE_PRIVATE_KEY: "private",
};
const authorize = {
  AUTHORIZENET_ENVIRONMENT: "sandbox", AUTHORIZENET_API_LOGIN_ID: "login", AUTHORIZENET_TRANSACTION_KEY: "fixture",
};

function run(env: NodeJS.ProcessEnv, exit: number) {
  const result = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(result.status, exit);
  return result.stdout + result.stderr;
}

test("an empty environment lists every adapter and needs no network", async () => {
  let calls = 0;
  const report = await checkConfiguredSandboxes({}, async () => { calls++; return new Response(); });
  assert.equal(calls, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(report.adapters.map(a => a.id).sort(), [
    "stripe", "stripe_tax", "stripe_connect", "paypal", "braintree", "braintree_3ds", "adyen", "nmi", "authorizenet", "avalara", "anrok",
    "signifyd", "nofraud", "zonos", "shipengine", "easypost", "shipbob", "shipstation",
  ].sort());
  assert.ok(report.adapters.every(a => a.status === "unconfigured" && !a.check));
  assert.equal(run({}, 0).match(/unconfigured/g)?.length, 18);
});

test("partial configuration reports missing names without echoing the supplied key", () => {
  const env = { BRAINTREE_PUBLIC_KEY: "fixture", BRAINTREE_PRIVATE_KEY: " " };
  const report = inspectSandboxEnv(env);
  assert.equal(report.ok, false);
  const adapter = report.adapters.find(a => a.id === "braintree");
  assert.equal(adapter?.status, "misconfigured");
  assert.deepEqual(adapter?.missing.slice().sort(), ["BRAINTREE_ENVIRONMENT", "BRAINTREE_MERCHANT_ID", "BRAINTREE_PRIVATE_KEY"]);
  const output = run(env, 1);
  assert.match(output, /BRAINTREE_PRIVATE_KEY/);
  assert.doesNotMatch(output, /fixture|BRAINTREE_PUBLIC_KEY/);
});

test("Stripe and Stripe Tax share the test key and keep it out of the report", () => {
  const report = inspectSandboxEnv(stripe);
  assert.equal(report.ok, true);
  assert.deepEqual(report.adapters.filter(a => a.status === "configured-sandbox").map(a => a.id).sort(), ["stripe", "stripe_tax"]);
  const output = run(stripe, 0);
  assert.match(output, /configured-sandbox/);
  assert.doesNotMatch(output + JSON.stringify(report), /sk_test|fixture/);
});

test("any live setting blocks all checks before the first request", async () => {
  for (const [name, value] of Object.entries({
    PAYPAL_ENVIRONMENT: "production", PAYPAL_CLIENT_SECRET: "live_fixture", PAYPAL_CLIENT_ID: "production_fixture",
    STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_live_fixture", STRIPE_CONNECT_TEST_CLIENT_ID: "ca_live_fixture",
    OTHER_KEY: "sk_live_fixture", STRIPE_SECRET_KEY: "rk_live_fixture", STRIPE_PUBLISHABLE_KEY: "pk_live_fixture",
    BRAINTREE_ENVIRONMENT: "production", OTHER_ENVIRONMENT: " production ", ADYEN_ENVIRONMENT: "live",
    ADYEN_CLIENT_KEY: "live_fixture", EASYPOST_API_KEY: "EZAKfixture",
    SHIPENGINE_API_KEY: "unknown", SHIPSTATION_API_KEY: "unknown",
    ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ALLOW_LIVE_STRIPE: "1",
  })) {
    const env = { ...stripe, [name]: value };
    let calls = 0;
    const report = await checkConfiguredSandboxes(env, async () => { calls++; return new Response(); });
    assert.equal(calls, 0, name);
    assert.equal(report.ok, false, name);
    assert.deepEqual(report.adapters, []);
    assert.deepEqual(report.refusals.map(r => r.name), [name]);
    const output = run(env, 1).trim();
    assert.ok(output.includes(name) && output.includes(report.refusals[0].rule));
    assert.equal(output.split("\n").length, 1);
    assert.doesNotMatch(output + JSON.stringify(report), /fixture|[srp]k_(live|test)_|configured/);
  }
});

test("checks use only sandbox reads and authentication calls", async () => {
  const calls: Request[] = [];
  const report = await checkConfiguredSandboxes({ ...stripe, ...braintree, ...authorize }, async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    if (request.url === "https://payments.sandbox.braintree-api.com/graphql") return Response.json({ data: { ping: "pong" } });
    if (request.url === "https://apitest.authorize.net/xml/v1/request.api") return Response.json({ messages: { resultCode: "Ok" } });
    return Response.json({ livemode: false });
  });
  assert.equal(report.ok, true);
  assert.equal(report.adapters.filter(a => a.check === "passed").length, 4);
  assert.equal(calls.length, 4);
  for (const request of calls) assert.equal(request.redirect, "error");
  for (const path of ["balance", "tax/settings"]) {
    const request = calls.find(r => r.url === "https://api.stripe.com/v1/" + path);
    assert.ok(request);
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("authorization"), "Bearer " + stripe.STRIPE_SECRET_KEY);
  }
  const ping = calls.find(r => r.url === "https://payments.sandbox.braintree-api.com/graphql");
  assert.ok(ping);
  assert.equal(ping.method, "POST");
  assert.equal(ping.headers.get("authorization"), "Basic " + Buffer.from("public:private").toString("base64"));
  assert.ok(ping.headers.has("braintree-version"));
  assert.deepEqual(await ping.json(), { query: "query { ping }" });
  const auth = calls.find(r => r.url === "https://apitest.authorize.net/xml/v1/request.api");
  assert.ok(auth);
  assert.equal(auth.method, "POST");
  assert.deepEqual(await auth.json(), { authenticateTestRequest: { merchantAuthentication: { name: "login", transactionKey: "fixture" } } });
});

test("check failures discard provider messages and transport errors", async () => {
  const report = await checkConfiguredSandboxes(stripe, async input => {
    if (String(input).endsWith("/balance")) throw new Error(stripe.STRIPE_SECRET_KEY);
    return new Response(stripe.STRIPE_SECRET_KEY, { status: 401 });
  });
  assert.equal(report.ok, false);
  assert.equal(report.adapters.filter(a => a.check === "failed").length, 2);
  assert.doesNotMatch(JSON.stringify(report), /sk_test|fixture/);
});

test("vendor probes use fixed sandbox routes and read-only bodies", async () => {
  const env = {
    ADYEN_ENVIRONMENT: "test", ADYEN_API_KEY: "fixture", ADYEN_MERCHANT_ACCOUNT: "merchant",
    NMI_ENVIRONMENT: "sandbox", NMI_SECURITY_KEY: "fixture",
    AVALARA_ENVIRONMENT: "sandbox", AVALARA_ACCOUNT_ID: "account", AVALARA_LICENSE_KEY: "fixture", AVALARA_COMPANY_CODE: "company",
    ANROK_ENVIRONMENT: "sandbox", ANROK_API_KEY: "fixture",
    SIGNIFYD_ENVIRONMENT: "sandbox", SIGNIFYD_API_KEY: "fixture",
    NOFRAUD_ENVIRONMENT: "sandbox", NOFRAUD_API_KEY: "fixture",
    ZONOS_ENVIRONMENT: "sandbox", ZONOS_ACCOUNT_NUMBER: "account", ZONOS_API_TOKEN: "fixture",
    SHIPENGINE_API_KEY: "TEST_fixture", EASYPOST_API_KEY: "EZTKfixture",
    SHIPBOB_ENVIRONMENT: "sandbox", SHIPBOB_ACCESS_TOKEN: "fixture", SHIPSTATION_API_KEY: "TEST_fixture",
  };
  const calls = new Map<string, Request>();
  const report = await checkConfiguredSandboxes(env, async (input, init) => {
    const request = new Request(input, init);
    calls.set(request.url, request);
    if (request.method === "HEAD") return new Response(null, { status: 405 });
    if (request.url.endsWith("query.php")) return new Response("<nm_response/>");
    if (request.url.endsWith("/ping")) return Response.json({ authenticated: true });
    if (request.url.endsWith("/graphql")) return Response.json({ data: { __typename: "Query" } });
    return Response.json({});
  });
  assert.equal(report.ok, true);
  assert.equal(calls.size, 11);
  assert.deepEqual(report.adapters.filter(a => a.check === "reachable").map(a => a.id), ["anrok", "signifyd", "nofraud"]);
  assert.doesNotMatch(JSON.stringify(report), /fixture/);
  function request(url: string, method: string, header?: string) {
    const req = calls.get("https://" + url);
    assert.ok(req, url);
    assert.equal(req.method, method);
    assert.equal(req.redirect, "error");
    if (header) assert.ok(req.headers.has(header));
    else assert.equal([...req.headers].length, 0);
    return req;
  }
  request("api.signifyd.com/v3/orders/events/checkouts", "HEAD");
  request("apitest.nofraud.com/api/v1/transactions", "HEAD");
  request("sandbox-rest.avatax.com/api/v2/utilities/ping", "GET", "authorization");
  request("api.shipengine.com/v1/carriers", "GET", "api-key");
  request("api.shipstation.com/v2/carriers", "GET", "api-key");
  request("api.easypost.com/v2/shipments?page_size=1", "GET", "authorization");
  request("sandbox-api.shipbob.com/2026-07/channel", "GET", "authorization");
  assert.deepEqual(await request("checkout-test.adyen.com/v71/paymentMethods", "POST", "x-api-key").json(), { merchantAccount: "merchant" });
  request("api.sandbox.anrok.com/v1/seller/productTaxCategories/list", "HEAD");
  assert.deepEqual(await request("api.zonos.com/graphql", "POST", "credentialToken").json(), { query: "query { __typename }" });
  const nmi = request("secure.nmi.com/api/query.php", "POST", "content-type");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await nmi.text())), {
    security_key: "fixture", test_mode: "enabled", order_id: "sandbox-preflight",
  });
});

test("invalid modes and non-test keys stay offline", async () => {
  let calls = 0;
  const report = await checkConfiguredSandboxes({
    ...braintree, BRAINTREE_ENVIRONMENT: "staging", STRIPE_SECRET_KEY: "unknown",
    EASYPOST_API_KEY: "unknown",
  }, async () => { calls++; return new Response(); });
  assert.equal(report.ok, false);
  assert.equal(calls, 0);
  assert.equal(report.adapters.filter(a => a.status === "misconfigured").length, 4);
});

test("HTTP success cannot mask a rejected authentication query", async () => {
  const report = await checkConfiguredSandboxes({ ...braintree, ...authorize }, async () =>
    Response.json({ errors: [{}], messages: { resultCode: "Error" } }));
  assert.equal(report.ok, false);
  assert.equal(report.adapters.filter(a => a.check === "failed").length, 2);
});

test("secondary credentials alone flag incomplete adapters", () => {
  const report = inspectSandboxEnv({
    BRAINTREE_MERCHANT_ACCOUNT_ID: "fixture", ADYEN_CLIENT_KEY: "test_fixture", NMI_TOKENIZATION_KEY: "fixture",
    AUTHORIZENET_CLIENT_KEY: "fixture", NOFRAUD_WEBHOOK_SECRET: "fixture", STRIPE_PUBLISHABLE_KEY: "pk_test_fixture",
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.adapters.filter(a => a.status === "misconfigured").map(a => a.id),
    ["stripe", "braintree", "adyen", "nmi", "authorizenet", "nofraud"]);
  assert.doesNotMatch(JSON.stringify(report), /fixture/);
});

const paypal = { PAYPAL_ENVIRONMENT: "sandbox", PAYPAL_CLIENT_ID: "client", PAYPAL_CLIENT_SECRET: "fixture" };
const connect = { STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_test_fixture", STRIPE_CONNECT_TEST_CLIENT_ID: "ca_test_fixture" };
const threeDS = { ARCHWAY_3DS_CHALLENGE_ORIGIN: "https://challenge.test", ARCHWAY_3DS_GRANT_SECRET: "é".repeat(16) };

test("PayPal and Stripe Connect check sandbox credentials without disclosing response bodies", async () => {
  const calls: Request[] = [];
  const report = await checkConfiguredSandboxes({ ...paypal, ...connect }, async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    return request.method === "POST" ? Response.json({ access_token: "private-token" }) : Response.json({ id: "acct_fixture" });
  });
  assert.deepEqual(report.adapters.filter(a => a.check === "passed").map(a => a.id).sort(), ["paypal", "stripe_connect"]);
  assert.doesNotMatch(JSON.stringify(report), /fixture|private-token/);
  assert.equal(calls.length, 2);
  for (const request of calls) assert.equal(request.redirect, "error");
  const oauth = calls.find(r => r.url === "https://api-m.sandbox.paypal.com/v1/oauth2/token");
  assert.ok(oauth);
  assert.equal(oauth.method, "POST");
  assert.equal(oauth.headers.get("authorization"), "Basic " + Buffer.from("client:fixture").toString("base64"));
  assert.match(oauth.headers.get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
  assert.equal(await oauth.text(), "grant_type=client_credentials");
  const account = calls.find(r => r.url === "https://api.stripe.com/v1/account");
  assert.ok(account);
  assert.equal(account.method, "GET");
  assert.equal(account.headers.get("authorization"), "Bearer " + connect.STRIPE_PLATFORM_TEST_SECRET_KEY);
  const rejected = await checkConfiguredSandboxes({ ...paypal, ...connect }, async () =>
    Response.json({ id: "acct_fixture", livemode: true }));
  assert.equal(rejected.adapters.filter(a => a.check === "failed").length, 2);
});

test("opaque or incomplete configurations cannot substitute for test mode", async () => {
  for (const env of [
    { ...paypal, PAYPAL_ENVIRONMENT: "test" }, { ...paypal, PAYPAL_ENVIRONMENT: "" },
    { ...connect, STRIPE_PLATFORM_TEST_SECRET_KEY: "unknown" }, { ...connect, STRIPE_CONNECT_TEST_CLIENT_ID: "" },
    { ...connect, STRIPE_CONNECT_LIVE_CLIENT_ID: connect.STRIPE_CONNECT_TEST_CLIENT_ID },
    threeDS, { ...threeDS, ...braintree, BRAINTREE_ENVIRONMENT: "production" },
  ]) {
    let calls = 0;
    const report = await checkConfiguredSandboxes(env, async () => { calls++; return new Response(); });
    assert.equal(report.ok, false);
    assert.equal(calls, 0);
  }
});

test("3DS validates the exact HTTPS origin and grant byte length and shares the Braintree sandbox ping", async () => {
  for (const origin of ["http://challenge.test", "https://user@challenge.test", "https://challenge.test/path", "bad"]) {
    const report = inspectSandboxEnv({ ...braintree, ...threeDS, ARCHWAY_3DS_CHALLENGE_ORIGIN: origin, ARCHWAY_3DS_GRANT_SECRET: "a".repeat(31) });
    assert.deepEqual(report.adapters.find(a => a.id === "braintree_3ds")?.invalid, ["ARCHWAY_3DS_CHALLENGE_ORIGIN", "ARCHWAY_3DS_GRANT_SECRET"]);
  }
  for (const success of [true, false]) {
    const calls: Request[] = [];
    const report = await checkConfiguredSandboxes({ ...braintree, ...threeDS }, async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({ data: { ping: success ? "pong" : null } });
    });
    assert.equal(report.ok, success);
    assert.equal(report.adapters.find(a => a.id === "braintree_3ds")?.check, success ? "passed" : "failed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://payments.sandbox.braintree-api.com/graphql");
    assert.deepEqual(await calls[0].json(), { query: "query { ping }" });
    assert.doesNotMatch(JSON.stringify(report), /é|challenge\.test/);
  }
});
