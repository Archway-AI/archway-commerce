// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeStripe } from "../../src/checkout/test-support.ts";
import { defaultRegistry, REQUIRED, REQUIRED_IN_PROCESS, REQUIRED_IN_PROCESS_SIMULATION, REQUIRED_POSTGRES, reportProblems, runMixedTaxScenario, runProviderMatrix, writeEvidence, type Registry, type Report } from "./provider-matrix-harness.ts";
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
  const result = await runScenario("tax-refund", { env: ENV, fetch: fake.fetch as typeof fetch });
  assert.ok(result.ok, JSON.stringify(result.steps.filter((s) => !s.ok)));
  const untagged = fake.requests.filter((r) => r.method === "POST" && CREATE_PATHS.includes(r.path) && !r.metadata.archway_validation).map((r) => r.path);
  assert.deepEqual([...new Set(untagged)], ["tax/calculations"]);
  const calc = fake.requests.find((r) => r.method === "POST" && r.path === "tax/calculations");
  assert.equal(calc?.params["line_items[1][tax_code]"], "txcd_00000000");
});

test("Elements checkout uses production ui_mode=elements, subscriptions recover past-due renewals, and full gift card skips Stripe", async () => {
  const checkoutFake = new FakeStripeHttp();
  const checkoutRes = await runScenario("checkout", { env: ENV, fetch: checkoutFake.fetch as typeof fetch });
  assert.ok(checkoutRes.ok, JSON.stringify(checkoutRes.steps.filter((s) => !s.ok)));
  const sessions = checkoutFake.requests.filter((r) => r.method === "POST" && r.path === "checkout/sessions");
  assert.equal(sessions.some((r) => r.params.ui_mode === "elements"), true);
  assert.equal(sessions.some((r) => r.params.ui_mode === "custom"), false);

  const subFake = new FakeStripeHttp();
  const subRes = await runScenario("subscriptions", { env: ENV, fetch: subFake.fetch as typeof fetch, sleep: async () => {} });
  assert.ok(subRes.ok, JSON.stringify(subRes.steps.filter((s) => !s.ok)));
  assert.equal(subFake.requests.some((r) => r.method === "POST" && /^test_helpers\/test_clocks\/[^/]+\/advance$/.test(r.path)), true);
  assert.equal(subFake.requests.some((r) => r.method === "POST" && /^invoices\/[^/]+\/pay$/.test(r.path)), true);

  const gcFake = new FakeStripeHttp();
  const gcRes = await runScenario("giftcards", { env: ENV, fetch: gcFake.fetch as typeof fetch });
  assert.ok(gcRes.ok, JSON.stringify(gcRes.steps.filter((s) => !s.ok)));
  const gcCoupons = gcFake.requests.filter((r) => r.method === "POST" && r.path === "coupons");
  assert.deepEqual(gcCoupons.map((r) => r.params.amount_off), ["1200", "1475"], "full 1500 gift card must not call Stripe");
});

test("mixed-tax scenario fails when txcd_00000000 is removed from the exempt line (negative mutation test)", async () => {
  const ok = await runMixedTaxScenario();
  assert.match(ok.terminalProviderState, /sale tax 825 \(exempt 0\), exempt reversal tax 0, taxable reversal tax -413/);
  await assert.rejects(() => runMixedTaxScenario({ omitExemptTaxCode: true }), /exempt \$50 line tax to equal 0, got 413/);
});

test("FakeStripeHttp honors txcd_00000000 for exclusive and inclusive calculations and line-level reversals", async () => {
  const fake = new FakeStripeHttp();
  const call = (path: string, body: Record<string, string>) => fake.fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_fake", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  }).then(async (r) => ({ status: r.status, body: await r.json() as Record<string, unknown> }));

  const inclusive = await call("tax/calculations", {
    currency: "usd",
    "line_items[0][amount]": "10825",
    "line_items[0][reference]": "inc-taxable",
    "line_items[0][tax_code]": "txcd_99999999",
    "line_items[0][tax_behavior]": "inclusive",
    "line_items[1][amount]": "5000",
    "line_items[1][reference]": "inc-exempt",
    "line_items[1][tax_code]": "txcd_00000000",
    "line_items[1][tax_behavior]": "inclusive",
  });
  assert.equal(inclusive.status, 200);
  assert.equal(inclusive.body.tax_amount_inclusive, 825);
  assert.equal(inclusive.body.tax_amount_exclusive, 0);
  assert.equal(inclusive.body.amount_total, 15825);
  const incLines = (inclusive.body.line_items as { data: { reference: string; amount_tax: number }[] }).data;
  assert.equal(incLines[0].amount_tax, 825);
  assert.equal(incLines[1].amount_tax, 0);

  const tx = await call("tax/transactions/create_from_calculation", { calculation: String(inclusive.body.id), reference: "sale-inc-1" });
  const txLines = (tx.body.line_items as { data: { id: string; reference: string }[] }).data;
  const badExemptRev = await call("tax/transactions/create_reversal", {
    original_transaction: String(tx.body.id),
    mode: "partial",
    reference: "rev-bad-exempt",
    "line_items[0][original_line_item]": txLines[1].id,
    "line_items[0][amount]": "-5000",
    "line_items[0][amount_tax]": "-100",
    "line_items[0][reference]": "inc-exempt",
  });
  assert.equal(badExemptRev.status, 400);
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
    assert.deepEqual(reportProblems(report, REQUIRED_IN_PROCESS), []);
    assert.deepEqual(reportProblems(report, REQUIRED_IN_PROCESS_SIMULATION, { requirePostgres: false }), []);
    assert.deepEqual([...new Set(report.entries.map((e) => e.provider))].sort(), ["braintree", "paypal", "stripe", "stripe-tax"]);
    assert.equal(REQUIRED_IN_PROCESS.length, 19);
    assert.equal(REQUIRED_POSTGRES.length, 3);
    assert.equal(REQUIRED.length, 22);
    assert.equal(REQUIRED_IN_PROCESS_SIMULATION.length, 21);
    assert.equal(report.entries.length, 21);
    const ids = report.entries.map((e) => `${e.provider}/${e.scenario}`);
    for (const id of REQUIRED_IN_PROCESS_SIMULATION) assert.ok(ids.includes(id), id);
    const byId = new Map(report.entries.map((e) => [`${e.provider}/${e.scenario}`, e]));
    assert.match(byId.get("stripe-tax/mixed-taxable-non-taxable-refund")!.terminalProviderState, /txcd_00000000/);
    assert.match(byId.get("stripe-tax/mixed-taxable-non-taxable-refund")!.finalLocalState, /taxable=825, exempt=0, exemptRev=0, taxableRev=-413/);
    assert.match(byId.get("paypal/address-agreement-and-pending-refund-failure")!.terminalProviderState, /SET_PROVIDED_ADDRESS\/NO_SHIPPING; refund FAILED/);
    assert.match(byId.get("braintree/lost-settled-refund-recovers")!.finalLocalState, /recovered 1/);
    assert.match(byId.get("braintree/unrelated-external-refund-not-adopted")!.finalLocalState, /refused silent adoption/);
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

    // Default reportProblems(report) enforces the full 22-scenario release contract including all 3 PostgreSQL-backed entries.
    const defaultProblems = reportProblems(report);
    assert.ok(defaultProblems.some((p) => p.includes("stripe-tax/checkout-refund-postgres did not pass")), defaultProblems.join("; "));
    assert.ok(defaultProblems.some((p) => p.includes("braintree/lost-settled-refund-recovers") && p.includes("postgres backing")), defaultProblems.join("; "));
    assert.ok(defaultProblems.some((p) => p.includes("braintree/unrelated-external-refund-not-adopted") && p.includes("postgres backing")), defaultProblems.join("; "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default reportProblems enforces all 22 release scenarios and requires postgres backing on all 3 PG scenarios", async () => {
  const full22: Report = {
    schema: "archway.provider-matrix/v1",
    commit: "0".repeat(40),
    generatedAt: "2027-01-01T00:00:00.000Z",
    backing: "postgres+in-process",
    status: "pass",
    missing: [],
    entries: REQUIRED.map((id) => {
      const slash = id.indexOf("/");
      const provider = id.slice(0, slash) as Report["entries"][number]["provider"];
      const scenario = id.slice(slash + 1);
      const isPg = (REQUIRED_POSTGRES as readonly string[]).includes(id);
      return {
        commit: "0".repeat(40),
        adapterVersion: "test-adapter",
        provider,
        scenario,
        executedAt: "2027-01-01T00:00:00.000Z",
        terminalProviderState: "ok",
        finalLocalState: "ok",
        status: "pass",
        backing: isPg ? "postgres" : "in-process",
      };
    }),
  };
  assert.equal(full22.entries.length, 22);
  assert.deepEqual(reportProblems(full22), []);

  // Dropping any of the 3 PostgreSQL scenarios (Stripe Tax or either Braintree recovery scenario) must fail default reportProblems().
  for (const pgId of REQUIRED_POSTGRES) {
    const dropped: Report = {
      ...full22,
      entries: full22.entries.filter((e) => `${e.provider}/${e.scenario}` !== pgId),
    };
    const problems = reportProblems(dropped);
    assert.ok(
      problems.some((p) => p.includes(`${pgId} did not pass`)),
      `removing ${pgId} must produce a missing-scenario problem, got: ${problems.join("; ")}`,
    );
  }

  // Downgrading any of the 3 PostgreSQL scenarios' backing from "postgres" to "in-process" must fail default reportProblems().
  for (const pgId of REQUIRED_POSTGRES) {
    const downgraded: Report = {
      ...full22,
      entries: full22.entries.map((e) => (`${e.provider}/${e.scenario}` === pgId ? { ...e, backing: "in-process" } : e)),
    };
    const problems = reportProblems(downgraded);
    assert.ok(
      problems.some((p) => p.includes(pgId) && p.includes("postgres backing")),
      `downgrading ${pgId} to in-process must fail reportProblems(), got: ${problems.join("; ")}`,
    );
  }

  // Running --simulate --require-postgres without DATABASE_URL fails non-zero (in-process main() and CLI subprocess).
  const outLines: string[] = [];
  const exitCode = await main(["--simulate", "--require-postgres"], { env: {}, log: (l) => outLines.push(l) });
  assert.notEqual(exitCode, 0);
  assert.match(outLines.join("\n"), /--require-postgres requires DATABASE_URL/);

  const cliRun = spawnSync(process.execPath, [HARNESS, "--simulate", "--require-postgres"], {
    env: { PATH: process.env.PATH! },
    encoding: "utf8",
  });
  assert.notEqual(cliRun.status, 0, cliRun.stdout + cliRun.stderr);
  assert.match(cliRun.stdout + cliRun.stderr, /--require-postgres requires DATABASE_URL/);

  // Even with a custom in-process registry, --simulate --require-postgres fails non-zero because PG scenarios are missing or in-process.
  const registryLines: string[] = [];
  const registryExit = await main(["--simulate", "--require-postgres"], {
    env: {},
    registry: defaultRegistry({}),
    log: (l) => registryLines.push(l),
  });
  assert.equal(registryExit, 1, registryLines.join("\n"));
  assert.match(registryLines.join("\n"), /stripe-tax\/checkout-refund-postgres/);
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

test("with DATABASE_URL set, provider matrix runs real Postgres Braintree adapter recovery and webhooks duplicate guard", { skip: !process.env.DATABASE_URL }, async () => {
  const log: string[] = [];
  const dir = tmp();
  try {
    const out = join(dir, "provider-matrix.json");
    assert.equal(await main(["--simulate", "--require-postgres", "--out", out], { env: process.env, log: (l) => log.push(l) }), 0, log.join("\n"));
    assert.match(log.join("\n"), /\b22\/22 scenarios passed \(0 missing, 3 postgres-backed\b/);
    const report = JSON.parse(readFileSync(out, "utf8")) as Report;
    assert.equal(report.status, "pass", JSON.stringify(report.entries.filter((e) => e.status !== "pass")));
    assert.equal(report.backing, "postgres+in-process");
    assert.equal(report.entries.length, 22);
    assert.deepEqual(reportProblems(report), []);
    const byId = new Map(report.entries.map((e) => [`${e.provider}/${e.scenario}`, e]));
    assert.equal(byId.get("stripe-tax/checkout-refund-postgres")?.backing, "postgres");
    assert.equal(byId.get("braintree/lost-settled-refund-recovers")?.backing, "postgres");
    assert.equal(byId.get("braintree/unrelated-external-refund-not-adopted")?.backing, "postgres");
    assert.match(byId.get("braintree/lost-settled-refund-recovers")!.finalLocalState, /braintreeGateway \+ pollBraintreeTransactions/);
    assert.match(byId.get("braintree/unrelated-external-refund-not-adopted")!.finalLocalState, /refused silent adoption/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const fake = new FakeStripeHttp();
  const wh = await runScenario("webhooks", { env: { ...ENV, DATABASE_URL: process.env.DATABASE_URL }, fetch: fake.fetch as typeof fetch });
  assert.ok(wh.ok, JSON.stringify(wh.steps.filter((s) => !s.ok)));
  assert.ok(wh.steps.some((s) => /production Stripe webhook route/.test(s.name) && s.ok));
});
