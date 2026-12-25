import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertSecretFree, checkConfiguredSandboxes, inspectSandboxEnv, main, parseArgs, sandboxReceipt } from "./verify-vendor-sandboxes.ts";

const script = fileURLToPath(new URL("./verify-vendor-sandboxes.ts", import.meta.url));
const stripe = { STRIPE_SECRET_KEY: "sk_test_fixture" };
const braintree = {
  BRAINTREE_ENVIRONMENT: "sandbox", BRAINTREE_MERCHANT_ID: "merchant",
  BRAINTREE_PUBLIC_KEY: "public", BRAINTREE_PRIVATE_KEY: "private",
};
const authorize = {
  AUTHORIZENET_ENVIRONMENT: "sandbox", AUTHORIZENET_API_LOGIN_ID: "login", AUTHORIZENET_TRANSACTION_KEY: "fixture",
};

function run(env: NodeJS.ProcessEnv, exit: number, args: string[] = []) {
  const result = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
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
    "signifyd", "nofraud", "zonos", "shipengine", "easypost", "shipbob", "shipstation", "shipstation_v2",
  ].sort());
  assert.ok(report.adapters.every(a => a.status === "unconfigured" && !a.check));
  assert.equal(run({}, 0).match(/unconfigured/g)?.length, 19);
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
    if (request.url.includes("signifyd.com") || request.url.includes("nofraud.com")) return new Response(null, { status: 404 });
    if (request.url.endsWith("query.php")) return new Response("<nm_response/>");
    if (request.url.endsWith("/ping")) return Response.json({ authenticated: true });
    if (request.url.endsWith("/graphql")) return Response.json({ data: { __typename: "Query" } });
    return Response.json({});
  });
  assert.equal(report.ok, true);
  assert.equal(calls.size, 11);
  assert.equal(report.adapters.filter(a => a.check === "passed").length, 11);
  assert.deepEqual(report.adapters.filter(a => a.status === "configured-sandbox").map(a => a.id).filter(id => id.startsWith("shipstation")), ["shipstation_v2"]);
  assert.doesNotMatch(JSON.stringify(report), /fixture/);
  function request(url: string | RegExp, method: string, header?: string) {
    const req = typeof url === "string" ? calls.get("https://" + url) : [...calls.values()].find(r => url.test(r.url));
    assert.ok(req, String(url));
    assert.equal(req.method, method);
    assert.equal(req.redirect, "error");
    if (header) assert.ok(req.headers.has(header));
    else assert.equal([...req.headers].length, 0);
    return req;
  }
  const signifyd = request(/^https:\/\/api\.signifyd\.com\/v3\/orders\/[0-9a-f-]{36}\/decision$/, "GET", "authorization");
  assert.equal(signifyd.headers.get("authorization"), "Basic " + Buffer.from("fixture:").toString("base64"));
  request(/^https:\/\/apitest\.nofraud\.com\/api\/v1\/status_by_url\/fixture\/[0-9a-f-]{36}$/, "GET");
  request("sandbox-rest.avatax.com/api/v2/utilities/ping", "GET", "authorization");
  request("api.shipengine.com/v1/carriers", "GET", "api-key");
  request("api.shipstation.com/v2/carriers", "GET", "api-key");
  request("api.easypost.com/v2/shipments?page_size=1", "GET", "authorization");
  request("sandbox-api.shipbob.com/2026-07/channel", "GET", "authorization");
  assert.deepEqual(await request("checkout-test.adyen.com/v71/paymentMethods", "POST", "x-api-key").json(), { merchantAccount: "merchant" });
  assert.equal(request("api.sandbox.anrok.com/v1/seller/jurisdictions", "GET", "authorization").headers.get("authorization"), "Bearer fixture");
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

const shipstationV1 = { SHIPSTATION_ENVIRONMENT: "sandbox", SHIPSTATION_API_KEY: "fixture", SHIPSTATION_API_SECRET: "secret" };

test("ShipStation V1 (key and secret) and V2 (TEST_ key alone) are told apart, and each probes its own API read-only", async () => {
  const v1 = inspectSandboxEnv(shipstationV1);
  assert.equal(v1.adapters.find(a => a.id === "shipstation")?.status, "configured-sandbox");
  assert.equal(v1.adapters.find(a => a.id === "shipstation_v2")?.status, "unconfigured");
  const v2 = inspectSandboxEnv({ SHIPSTATION_API_KEY: "TEST_fixture" });
  assert.equal(v2.adapters.find(a => a.id === "shipstation")?.status, "unconfigured");
  assert.equal(v2.adapters.find(a => a.id === "shipstation_v2")?.status, "configured-sandbox");

  const calls: Request[] = [];
  const report = await checkConfiguredSandboxes(shipstationV1, async (input, init) => {
    calls.push(new Request(input, init));
    return Response.json([]);
  });
  assert.equal(report.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ssapi.shipstation.com/stores");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.get("authorization"), "Basic " + Buffer.from("fixture:secret").toString("base64"));
  const adapter = report.adapters.find(a => a.id === "shipstation")!;
  assert.equal(adapter.check, "passed");
  assert.match(adapter.notes!.join(" "), /no sandbox host/);
  assert.doesNotMatch(JSON.stringify(report), /fixture/);
});

test("ShipStation V1 needs an explicit sandbox designation, and production is refused before any request", async () => {
  let calls = 0;
  const counting = async () => { calls++; return new Response(); };
  const { SHIPSTATION_ENVIRONMENT: _, ...undesignated } = shipstationV1;
  const missing = await checkConfiguredSandboxes(undesignated, counting);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.adapters.find(a => a.id === "shipstation")?.missing, ["SHIPSTATION_ENVIRONMENT"]);
  const production = await checkConfiguredSandboxes({ ...shipstationV1, SHIPSTATION_ENVIRONMENT: "production" }, counting);
  assert.deepEqual(production.refusals, [{ name: "SHIPSTATION_ENVIRONMENT", rule: "production environment" }]);
  const opaque = await checkConfiguredSandboxes({ SHIPSTATION_API_KEY: "v2-live-key" }, counting);
  assert.deepEqual(opaque.refusals, [{ name: "SHIPSTATION_API_KEY", rule: "sandbox key required" }]);
  assert.equal(calls, 0);
});

const fraudAndTax = {
  ANROK_ENVIRONMENT: "sandbox", ANROK_API_KEY: "anrok-fixture",
  SIGNIFYD_ENVIRONMENT: "sandbox", SIGNIFYD_API_KEY: "signifyd-fixture",
  NOFRAUD_ENVIRONMENT: "sandbox", NOFRAUD_API_KEY: "nofraud-fixture",
};

test("Anrok, Signifyd and NoFraud authenticate: 401 and 403 fail, an unknown fraud case (404) passes, an unknown Anrok route fails", async () => {
  const outcome = async (status: number, body: unknown = {}) => {
    const report = await checkConfiguredSandboxes(fraudAndTax, async () => status === 404 ? new Response(null, { status }) : Response.json(body, { status }));
    assert.doesNotMatch(JSON.stringify(report), /fixture/);
    return Object.fromEntries(report.adapters.filter(a => a.check).map(a => [a.id, [a.check, a.httpStatus]]));
  };
  for (const status of [401, 403, 500]) {
    assert.deepEqual(await outcome(status), { anrok: ["failed", status], signifyd: ["failed", status], nofraud: ["failed", status] });
  }
  assert.deepEqual(await outcome(404), { anrok: ["failed", 404], signifyd: ["passed", 404], nofraud: ["passed", 404] });
  assert.deepEqual(await outcome(200), { anrok: ["passed", 200], signifyd: ["passed", 200], nofraud: ["passed", 200] });
  assert.equal((await outcome(200, { Errors: ["invalid token"] })).nofraud[0], "failed");
});

test("a check records the HTTP status, latency and time, and the receipt carries them without any credential", async () => {
  const report = await checkConfiguredSandboxes({ ...stripe, ...shipstationV1 }, async input =>
    String(input).endsWith("/tax/settings") ? new Response("sk_test_fixture rejected", { status: 401 }) : Response.json({}));
  const receipt = sandboxReceipt(report, "check", { ...stripe, ...shipstationV1 }, "2026-12-21T00:00:00.000Z");
  assert.equal(receipt.ok, false);
  assert.equal(receipt.mode, "check");
  const byId = Object.fromEntries(receipt.providers.map(p => [p.provider, p]));
  assert.deepEqual(Object.keys(byId.stripe).sort(), ["checkedAt", "configured", "httpStatus", "latencyMs", "notes", "provider", "status"]);
  assert.equal(byId.stripe.status, "passed");
  assert.equal(byId.stripe.httpStatus, 200);
  assert.equal(typeof byId.stripe.latencyMs, "number");
  assert.ok(!Number.isNaN(Date.parse(byId.stripe.checkedAt!)));
  assert.deepEqual([byId.stripe_tax.status, byId.stripe_tax.httpStatus], ["failed", 401]);
  assert.deepEqual([byId.paypal.configured, byId.paypal.status, byId.paypal.httpStatus, byId.paypal.checkedAt], [false, "unconfigured", null, null]);
  assert.doesNotMatch(JSON.stringify(receipt), /fixture|sk_test/);
});

test("the receipt reports missing and invalid names only, and refusals by name and rule", () => {
  const partial = sandboxReceipt(inspectSandboxEnv({ BRAINTREE_PUBLIC_KEY: "fixture", EASYPOST_API_KEY: "bad-fixture" }), "inspect", {});
  const braintreeEntry = partial.providers.find(p => p.provider === "braintree")!;
  assert.equal(braintreeEntry.status, "misconfigured");
  assert.ok(braintreeEntry.notes.includes("missing BRAINTREE_PRIVATE_KEY"));
  assert.deepEqual(partial.providers.find(p => p.provider === "easypost")!.notes, ["invalid EASYPOST_API_KEY"]);
  const refused = sandboxReceipt(inspectSandboxEnv({ STRIPE_SECRET_KEY: "sk_live_fixture" }), "inspect", {});
  assert.deepEqual(refused.refusals, [{ name: "STRIPE_SECRET_KEY", rule: "live key" }]);
  assert.deepEqual(refused.providers, []);
  assert.doesNotMatch(JSON.stringify([partial, refused]), /fixture|sk_live/);
});

test("assertSecretFree refuses any credential value from the environment or anything shaped like a credential, without naming the value", () => {
  const env = { ZONOS_API_TOKEN: "zonos-token-fixture", ZONOS_ACCOUNT_NUMBER: "account", ADYEN_ENVIRONMENT: "test" };
  assert.doesNotThrow(() => assertSecretFree(JSON.stringify({ notes: ["test account ok", "missing STRIPE_PLATFORM_TEST_SECRET_KEY"] }), env));
  for (const text of ["zonos-token-fixture", "sk_test_x", "rk_live_x", "EZTKabc", "TEST_abc", "Bearer abc", "Basic abc"]) {
    assert.throws(() => assertSecretFree(`{"notes":["${text}"]}`, env), (e: Error) => !e.message.includes(text), text);
  }
});

test("--json prints the receipt, --receipt writes it, and neither contacts a vendor without --check", async () => {
  const lines: string[] = [];
  const errors: string[] = [];
  const written = new Map<string, string>();
  let calls = 0;
  const io = { fetch: async () => { calls++; return new Response(); }, out: (l: string) => lines.push(l), err: (l: string) => errors.push(l), write: (p: string, t: string) => written.set(p, t) };
  assert.equal(await main(["--json", "--receipt", "out.json"], stripe, io), 0);
  assert.equal(calls, 0);
  const printed = JSON.parse(lines.join("\n"));
  assert.equal(printed.mode, "inspect");
  assert.deepEqual(JSON.parse(written.get("out.json")!), printed);
  assert.equal(printed.providers.find((p: { provider: string }) => p.provider === "stripe").status, "configured-sandbox");
  assert.doesNotMatch(lines.join("") + [...written.values()].join(""), /sk_test|fixture/);

  lines.length = 0;
  assert.equal(await main(["--check", "--receipt=check.json"], stripe, { ...io, fetch: async () => { calls++; return Response.json({}); } }), 0);
  assert.equal(calls, 2);
  assert.equal(JSON.parse(written.get("check.json")!).mode, "check");
  assert.ok(lines.some(l => l === "stripe configured-sandbox passed"));

  assert.deepEqual(parseArgs(["--deep"]), { check: true, deep: true, json: false });
  for (const bad of [["--receipt"], ["--receipt", "--json"], ["--live"], ["--receipt=x", "--key=sk_test_fixture"]]) {
    errors.length = 0;
    assert.equal(await main(bad, {}, io), 2, bad.join(" "));
    assert.doesNotMatch(errors.join(""), /fixture/);
  }
});

test("the CLI writes a 0600 receipt file with no credential in it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-receipt-"));
  try {
    const path = join(dir, "receipt.json");
    const output = run({ ...stripe, ...shipstationV1 }, 0, ["--receipt", path]);
    assert.match(output, /stripe configured-sandbox/);
    const text = readFileSync(path, "utf8");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const receipt = JSON.parse(text);
    assert.equal(receipt.providers.find((p: { provider: string }) => p.provider === "shipstation").configured, true);
    assert.doesNotMatch(text + output, /fixture|sk_test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const deepEnv = {
  ...stripe, ...braintree, BRAINTREE_MERCHANT_ACCOUNT_ID: "acct", ...authorize, ...paypal, ...fraudAndTax,
  ADYEN_ENVIRONMENT: "test", ADYEN_API_KEY: "adyen-fixture", ADYEN_MERCHANT_ACCOUNT: "merchant",
  NMI_ENVIRONMENT: "sandbox", NMI_SECURITY_KEY: "nmi-fixture",
  AVALARA_ENVIRONMENT: "sandbox", AVALARA_ACCOUNT_ID: "account", AVALARA_LICENSE_KEY: "avalara-fixture", AVALARA_COMPANY_CODE: "DEFAULT",
  ZONOS_ENVIRONMENT: "sandbox", ZONOS_ACCOUNT_NUMBER: "account", ZONOS_API_TOKEN: "zonos-fixture",
  SHIPENGINE_API_KEY: "TEST_fixture", EASYPOST_API_KEY: "EZTKfixture", SHIPBOB_ENVIRONMENT: "sandbox", SHIPBOB_ACCESS_TOKEN: "shipbob-fixture",
};

/** A local stand-in for every sandbox, by host and path: the replies the engine's adapters parse. */
function sandboxes(calls: Request[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    const { host, pathname } = new URL(request.url);
    const route = host + pathname;
    if (route === "api.easypost.com/v2/shipments" && request.method === "POST") {
      return Response.json({ id: "shp_1", rates: [{ id: "rate_1", carrier: "USPS", service: "Priority", currency: "USD", rate: "7.58" }] });
    }
    if (route === "api.shipengine.com/v1/carriers") return Response.json({ carriers: [{ carrier_id: "se-1" }, { carrier_id: "se-2" }] });
    if (route === "api.shipengine.com/v1/rates") {
      return Response.json({ rate_response: { rates: [{ rate_id: "r1", carrier_code: "ups", service_code: "ups_ground", shipping_amount: { currency: "usd", amount: 9.1 } }] } });
    }
    if (route === "sandbox-api.shipbob.com/2026-07/channel") return Response.json([{ id: 1 }, { id: 2 }]);
    if (route === "api.stripe.com/v1/payment_intents") return Response.json({ object: "list", data: [{ livemode: false }] });
    if (route === "payments.sandbox.braintree-api.com/graphql") return Response.json({ data: { ping: "pong" } });
    if (host === "api.sandbox.braintreegateway.com") return new Response("<merchant-account/>");
    if (route === "apitest.authorize.net/xml/v1/request.api") return Response.json({ batchList: [], messages: { resultCode: "Ok", message: [] } });
    if (route === "api-m.sandbox.paypal.com/v1/oauth2/token") return Response.json({ access_token: "private-token", token_type: "Bearer", expires_in: 3600 });
    if (route === "api-m.sandbox.paypal.com/v1/reporting/balances") return Response.json({ balances: [] });
    if (route === "checkout-test.adyen.com/v71/paymentMethods") return Response.json({ paymentMethods: [{ type: "scheme" }] });
    if (route === "secure.nmi.com/api/query.php") return new Response("<nm_response></nm_response>");
    if (route === "sandbox-rest.avatax.com/api/v2/utilities/ping") return Response.json({ authenticated: true });
    if (route === "sandbox-rest.avatax.com/api/v2/companies") return Response.json({ value: [{ id: 1 }] });
    if (route === "api.sandbox.anrok.com/v1/seller/jurisdictions") return Response.json({ jurisdictions: [] });
    if (host === "api.signifyd.com" || host === "apitest.nofraud.com") return new Response(null, { status: 404 });
    if (route === "api.zonos.com/graphql") return Response.json({ data: { __typename: "Query", organization: { id: "org" } } });
    return Response.json({});
  };
}

test("--deep runs read-only and test-mode calls through the engine adapters, all against local stand-ins", async () => {
  const calls: Request[] = [];
  const report = await checkConfiguredSandboxes(deepEnv, sandboxes(calls), { deep: true });
  const deep = Object.fromEntries(report.adapters.filter(a => a.deep).map(a => [a.id, a.deep]));
  assert.deepEqual(deep, {
    stripe: "passed", stripe_tax: "skipped", paypal: "passed", braintree: "passed", adyen: "passed", nmi: "passed", authorizenet: "passed",
    avalara: "passed", anrok: "passed", signifyd: "passed", nofraud: "passed", zonos: "passed", shipengine: "passed", easypost: "passed", shipbob: "passed",
  });
  assert.equal(report.ok, true);
  for (const request of calls) {
    assert.equal(request.redirect, "error", request.url);
    assert.ok(/sandbox|test|^https:\/\/(api\.stripe\.com|api\.easypost\.com|api\.shipengine\.com|api\.signifyd\.com|api\.zonos\.com|secure\.nmi\.com)\//.test(request.url), request.url);
  }
  // Nothing is bought, captured or created beyond EasyPost's test-mode rate shipment and ShipEngine's rate quote.
  const writes = calls.filter(r => r.method !== "GET").map(r => new URL(r.url).host + new URL(r.url).pathname);
  for (const path of writes) {
    assert.ok(!/label|purchase|buy|charge|capture|payment_intents|transactions\/create|createOrUpdate|checkouts|sales/i.test(path), path);
  }
  const rate = calls.find(r => r.url === "https://api.shipengine.com/v1/rates")!;
  assert.deepEqual((await rate.json()).rate_options.carrier_ids, ["se-1", "se-2"]);
  const shipment = await calls.find(r => r.url === "https://api.easypost.com/v2/shipments" && r.method === "POST")!.json();
  assert.equal(shipment.shipment.to_address.country, "US");
  const notes = Object.fromEntries(report.adapters.map(a => [a.id, (a.notes ?? []).join("; ")]));
  assert.match(notes.easypost, /1 test-mode rates quoted; no label bought/);
  assert.match(notes.shipengine, /2 sandbox carriers; 1 sandbox rates quoted/);
  assert.match(notes.shipbob, /2 sandbox channels/);
  const receipt = sandboxReceipt(report, "deep", deepEnv);
  assert.doesNotMatch(JSON.stringify(receipt), /fixture|private-token/);
});

test("--deep failures are reported without provider text, and a failed check skips the deep step", async () => {
  const calls: Request[] = [];
  const healthy = sandboxes(calls);
  const report = await checkConfiguredSandboxes(deepEnv, async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/v1/rates") || url.includes("/v2/shipments") && init?.method === "POST") return Response.json({ error: { message: "TEST_fixture EZTKfixture" } }, { status: 422 });
    if (url.includes("/v1/payment_intents")) return Response.json({ object: "list", data: [{ livemode: true }] });
    if (url.includes("/2026-07/channel")) return new Response("shipbob-fixture", { status: 401 });
    if (url.includes("/companies")) return Response.json({ value: [] });
    return healthy(input, init);
  }, { deep: true });
  const of = (id: string) => report.adapters.find(a => a.id === id)!;
  for (const id of ["shipengine", "easypost", "stripe", "avalara"]) {
    assert.equal(of(id).check, "passed", id);
    assert.equal(of(id).deep, "failed", id);
    assert.ok(of(id).notes!.includes("deep check failed"), id);
  }
  assert.equal(of("shipbob").check, "failed");
  assert.equal(of("shipbob").deep, "skipped");
  assert.equal(report.ok, false);
  const receipt = sandboxReceipt(report, "deep", deepEnv);
  assert.equal(receipt.providers.find(p => p.provider === "easypost")!.status, "failed");
  assert.doesNotMatch(JSON.stringify(receipt), /fixture/);
});

test("--deep refuses live keys exactly as --check does, before any request", async () => {
  for (const env of [{ ...deepEnv, EASYPOST_API_KEY: "EZAKfixture" }, { ...deepEnv, SHIPENGINE_API_KEY: "live_fixture" }, { ...deepEnv, STRIPE_SECRET_KEY: "sk_live_fixture" }, { ...deepEnv, SHIPBOB_ENVIRONMENT: "production" }]) {
    let calls = 0;
    const report = await checkConfiguredSandboxes(env, async () => { calls++; return new Response(); }, { deep: true });
    assert.equal(calls, 0);
    assert.equal(report.ok, false);
    assert.deepEqual(report.adapters, []);
  }
});
