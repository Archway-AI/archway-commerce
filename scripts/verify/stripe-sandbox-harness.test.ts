// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeStripe } from "../../src/checkout/test-support.ts";
import { defaultRegistry, REQUIRED, reportProblems, runProviderMatrix, writeEvidence, type Registry, type Report } from "./provider-matrix-harness.ts";
import { guardedFetch, liveRefusal, main, runScenario, SCENARIOS } from "./stripe-sandbox-harness.ts";
import { FakeStripeHttp } from "./stripe-http-fake.ts";
import { CREATE_PATHS, tagStripePort, UNTAGGABLE_PATHS } from "./stripe-tag.ts";

const HARNESS = fileURLToPath(new URL("./stripe-sandbox-harness.ts", import.meta.url));
const RUNID = "run12345";
const ENV = { STRIPE_SECRET_KEY: "sk_test_FAKE0000000000000000", ARCHWAY_VALIDATION: RUNID };
const lines: string[] = [];
const quiet = (line: string) => void lines.push(line);

test("every scenario runs offline, and every Stripe object it creates carries archway_validation=<runid>", async () => {
  for (const name of SCENARIOS) {
    const fake = new FakeStripeHttp();
    const result = await runScenario(name, { env: ENV, fetch: fake.fetch as typeof fetch, sleep: async () => {} });
    assert.ok(result.ok, `${name}: ${JSON.stringify(result.steps.filter((s) => !s.ok))}`);
    assert.ok(result.steps.length >= 2, name);
    const writes = fake.requests.filter((r) => r.method === "POST");
    if (name === "apple-pay-domain") assert.equal(fake.requests.length, 0, "the route check makes no Stripe request");
    else assert.ok(writes.length > 0, `${name} made no write`);
    for (const r of writes) {
      if (!CREATE_PATHS.includes(r.path) || UNTAGGABLE_PATHS.includes(r.path)) continue;
      assert.equal(r.metadata.archway_validation, RUNID, `${name}: POST /v1/${r.path} is untagged`);
    }
    // the objects a Checkout Session makes carry the tag too
    for (const r of writes.filter((w) => w.path === "checkout/sessions" && w.params.mode === "payment")) {
      assert.equal(r.params["payment_intent_data[metadata][archway_validation]"], RUNID, `${name}: session PaymentIntent`);
    }
    // no request left for another host or with another key: FakeStripeHttp throws on both, so reaching here proves neither happened
  }
});

test("the tax calculation is the one write that cannot carry the tag, and it is the only one left out", async () => {
  const fake = new FakeStripeHttp();
  await runScenario("tax-refund", { env: ENV, fetch: fake.fetch as typeof fetch });
  const untagged = fake.requests.filter((r) => r.method === "POST" && CREATE_PATHS.includes(r.path) && !r.metadata.archway_validation).map((r) => r.path);
  assert.deepEqual([...new Set(untagged)], ["tax/calculations"]);
});

test("the harness refuses without a sk_test_ key and a run id, and never sends a request", async () => {
  let sent = 0;
  const fetchImpl = (async () => { sent++; return new Response("{}"); }) as typeof fetch;
  const cases: [Record<string, string>, RegExp][] = [
    [{ ARCHWAY_VALIDATION: RUNID }, /not set/],
    [{ ...ENV, STRIPE_SECRET_KEY: "rk_test_FAKE0000000000000000" }, /sk_test_/],
    [{ ...ENV, STRIPE_SECRET_KEY: "sk_live_FAKE0000000000000000" }, /live Stripe key/],
    [{ ...ENV, OTHER: "rk_live_FAKE0000000000000000" }, /OTHER/],
    [{ STRIPE_SECRET_KEY: ENV.STRIPE_SECRET_KEY }, /ARCHWAY_VALIDATION/],
    [{ ...ENV, ARCHWAY_ALLOW_LIVE_STRIPE: "1" }, /ARCHWAY_ALLOW_LIVE_STRIPE/],
  ];
  for (const [env, reason] of cases) {
    assert.match(liveRefusal(env) ?? "", reason);
    await assert.rejects(runScenario("checkout", { env, fetch: fetchImpl }), reason);
    const out: string[] = [];
    assert.equal(await main(["--scenario", "checkout"], { env, fetch: fetchImpl, log: (l) => out.push(l) }), 2);
    assert.ok(!out.join("\n").includes("FAKE0000"), "a key is never echoed");
  }
  assert.equal(liveRefusal(ENV), undefined);
  assert.equal(sent, 0);
  assert.equal(await main(["--scenario", "nope"], { env: ENV, log: quiet }), 2);
  assert.equal(await main(["--bogus"], { env: ENV, log: quiet }), 2);
});

test("the guard refuses an untagged create, a wrong tag, an unknown write and a foreign host before sending", async () => {
  let sent = 0;
  const guarded = guardedFetch((async () => { sent++; return new Response("{}"); }) as typeof fetch, RUNID);
  const post = (path: string, body: string, host = "api.stripe.com") => guarded(`https://${host}/v1/${path}`, { method: "POST", body });
  await assert.rejects(post("refunds", "amount=1"), /no archway_validation/);
  await assert.rejects(post("coupons", "metadata[archway_validation]=other"), /no archway_validation/);
  await assert.rejects(post("accounts", "x=1"), /not a write/);
  await assert.rejects(post("payment_intents/pi_1/confirm_all", "x=1"), /not a write/);
  await assert.rejects(post("refunds", "x=1", "evil.example.test"), /evil\.example\.test/);
  assert.equal(sent, 0);
  await post("refunds", `metadata[archway_validation]=${RUNID}`);
  await post("tax/calculations", "currency=usd");
  await post("payment_intents/pi_1/capture", "amount_to_capture=1");
  assert.equal(sent, 3);
});

test("the CLI exits 2 on a missing key or a live key, without echoing the value", () => {
  const run = (env: Record<string, string>) => spawnSync(process.execPath, [HARNESS, "--scenario", "checkout"], { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });
  const none = run({ ARCHWAY_VALIDATION: RUNID });
  assert.equal(none.status, 2, none.stderr);
  const live = run({ ...ENV, STRIPE_SECRET_KEY: "sk_live_FAKE0000000000000000" });
  assert.equal(live.status, 2);
  assert.ok(!(live.stdout + live.stderr).includes("FAKE0000"));
});

test("tagStripePort adds the tag to what a port creates and leaves the port alone without one", async () => {
  const stripe = new FakeStripe();
  assert.equal(tagStripePort(stripe, undefined), stripe);
  const tagged = tagStripePort(stripe, RUNID);
  await tagged.createCoupon({ amount_off: 100, currency: "cad", duration: "once", metadata: { keep: "1" } }, "k1");
  await tagged.createSession({ mode: "payment", success_url: "https://x.test", metadata: { keep: "1" }, line_items: [] }, "k2");
  assert.deepEqual(stripe.coupons[0].metadata, { keep: "1", archway_validation: RUNID });
  const session = [...stripe.sessions.values()][0].params;
  assert.deepEqual(session.metadata, { keep: "1", archway_validation: RUNID });
  assert.deepEqual(session.payment_intent_data?.metadata, { archway_validation: RUNID });
});

const tmp = () => mkdtempSync(join(tmpdir(), "matrix-"));

test("simulated mode runs every provider without credentials and emits a valid structured evidence report", async () => {
  const dir = tmp();
  try {
    const out = join(dir, "nested", "provider-matrix.json");
    const log: string[] = [];
    assert.equal(await main(["--simulate", "--out", out], { env: {}, log: (l) => log.push(l) }), 0, log.join("\n"));
    const report = JSON.parse(readFileSync(out, "utf8")) as Report;
    assert.equal(report.status, "pass");
    assert.deepEqual(report.missing, []);
    assert.deepEqual(reportProblems(report), []);
    assert.deepEqual([...new Set(report.entries.map((e) => e.provider))].sort(), ["braintree", "paypal", "stripe", "stripe-tax"]);
    assert.equal(REQUIRED.length, 20);
    assert.equal(report.entries.length, 20);
    const ids = report.entries.map((e) => `${e.provider}/${e.scenario}`);
    for (const id of REQUIRED) assert.ok(ids.includes(id), id);
    const byId = new Map(report.entries.map((e) => [`${e.provider}/${e.scenario}`, e]));
    assert.match(byId.get("stripe-tax/mixed-taxable-non-taxable-refund")!.terminalProviderState, /txcd_00000000/);
    assert.match(byId.get("paypal/address-agreement-and-pending-refund-failure")!.terminalProviderState, /SET_PROVIDED_ADDRESS\/NO_SHIPPING; refund FAILED/);
    assert.match(byId.get("braintree/lost-settled-refund-recovers")!.finalLocalState, /recovered 1 refund/);
    for (const e of report.entries) {
      assert.deepEqual(Object.keys(e).filter((k) => k !== "backing").sort(), ["adapterVersion", "commit", "executedAt", "finalLocalState", "provider", "scenario", "status", "terminalProviderState"]);
      assert.equal(e.status, "pass", `${e.provider}/${e.scenario}: ${e.finalLocalState}`);
      assert.match(e.commit, /^[0-9a-f]{40}$|^unknown$/);
      assert.ok(!Number.isNaN(Date.parse(e.executedAt)));
      assert.notEqual(e.terminalProviderState, "unknown");
    }
    // the states were read back from the providers' fakes and the code's own machines: they differ between scenarios
    assert.ok(new Set(report.entries.map((e) => e.terminalProviderState)).size > 8);
    assert.doesNotMatch(readFileSync(out, "utf8"), /sk_(?:test|live)_|whsec_|Bearer|pm_card_|postgres:\/\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the matrix fails closed when a required scenario is missing, when one fails, and when the report is not sanitized", async () => {
  const full = defaultRegistry({});
  const without = Object.fromEntries(Object.entries(full).filter(([id]) => id !== "paypal/void-and-expiry")) as Registry;
  const missing = await runProviderMatrix({ env: {}, registry: without });
  assert.equal(missing.status, "fail");
  assert.deepEqual(missing.missing, ["paypal/void-and-expiry"]);
  assert.equal(missing.entries.find((e) => e.scenario === "void-and-expiry")?.status, "fail");

  const broken: Registry = { ...full, "stripe/void-authorization": { provider: "stripe", run: async () => { throw new Error("capture was accepted after the void"); } } };
  const failed = await runProviderMatrix({ env: {}, registry: broken });
  assert.equal(failed.status, "fail");
  const entry = failed.entries.find((e) => e.scenario === "void-authorization")!;
  assert.equal(entry.status, "fail");
  assert.match(entry.finalLocalState, /capture was accepted/);
  assert.ok(reportProblems(failed).some((p) => p.includes("stripe/void-authorization did not pass")));

  assert.equal((await runProviderMatrix({ env: {}, registry: {} })).status, "fail");

  const dir = tmp();
  try {
    const out = join(dir, "m.json");
    const log: string[] = [];
    assert.equal(await main(["--simulate", "--out", out], { env: {}, registry: broken, log: (l) => log.push(l) }), 1);
    assert.match(log.join("\n"), /FAIL {2}stripe {2}void-authorization/);
    assert.equal(JSON.parse(readFileSync(out, "utf8")).status, "fail", "the failing report is still written, as evidence");

    const leaky = await runProviderMatrix({ env: {}, registry: { ...full, "stripe/void-authorization": { provider: "stripe", run: async () => ({ terminalProviderState: "sk_test_FAKE0000000000000000", finalLocalState: "voided" }) } } });
    assert.equal(leaky.status, "fail");
    assert.throws(() => writeEvidence(join(dir, "leak.json"), leaky), /shaped like a key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
