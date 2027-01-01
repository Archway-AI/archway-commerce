import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isTest, sourceFiles, withoutComments } from "./files.ts";
import { paymentsFor, trialTestPayments } from "./payments.ts";
import { settingsFromEnv, useSettingsSource } from "./settings.ts";

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";

const withEnvs = <T>(byOrg: Record<string, Record<string, string>>, run: () => T): T => {
  const restore = useSettingsSource((orgId) => settingsFromEnv(byOrg[orgId] ?? {}));
  try { return run(); } finally { restore(); }
};

describe("paymentsFor(orgId)", () => {
  test("a shop with no key has no client and is in test mode", () => {
    withEnvs({}, () => {
      const p = paymentsFor(A);
      assert.equal(p.stripe, undefined);
      assert.equal(p.taxStatus, undefined);
      assert.equal(p.taxRegistrations, undefined);
      assert.equal(p.livemode, false);
      assert.equal(p.dashboardBase, "https://dashboard.stripe.com/test");
    });
  });

  test("rechecks the deployment before reusing a cached simulator client", () => {
    const env = {
      ARCHWAY_ENV: "loadtest", ARCHWAY_LOADTEST_FAKE_STRIPE: "1", ARCHWAY_FAKE_STRIPE_URL: "http://127.0.0.1:4242",
      STRIPE_SECRET_KEY: "sk_fakestripe_0123456789abcdef", STRIPE_PUBLISHABLE_KEY: "pk_fakestripe_0123456789abcdef",
    };
    assert.ok(paymentsFor(A, env).stripe);
    assert.throws(() => paymentsFor(A, { ...env, ARCHWAY_ENV: "staging" }), /FakeStripe/);
  });

  test("each shop gets the client of its own key, and one key is one client", () => {
    withEnvs({ [A]: { STRIPE_SECRET_KEY: "sk_test_a", STRIPE_WEBHOOK_SECRET: "whsec_a", STRIPE_PUBLISHABLE_KEY: "pk_test_a" }, [B]: { STRIPE_SECRET_KEY: "sk_test_b", STRIPE_WEBHOOK_SECRET: "whsec_b" } }, () => {
      const a = paymentsFor(A);
      const b = paymentsFor(B);
      assert.ok(a.stripe && b.stripe);
      assert.notEqual(a.stripe, b.stripe);
      assert.equal(paymentsFor(A).stripe, a.stripe);
      assert.ok(a.taxRegistrations && b.taxRegistrations);
      assert.notEqual(a.taxRegistrations, b.taxRegistrations);
      assert.equal(paymentsFor(A).taxRegistrations, a.taxRegistrations);
      assert.deepEqual([a.webhookSecret, b.webhookSecret, a.publishableKey, b.publishableKey], ["whsec_a", "whsec_b", "pk_test_a", undefined]);
    });
  });

  test("a live secret or restricted key is live mode and links to the live dashboard", () => {
    withEnvs({ [A]: { STRIPE_SECRET_KEY: "sk_live_a" }, [B]: { STRIPE_SECRET_KEY: "rk_live_b" } }, () => {
      for (const org of [A, B]) {
        assert.equal(paymentsFor(org).livemode, true);
        assert.equal(paymentsFor(org).dashboardBase, "https://dashboard.stripe.com");
      }
    });
  });
});

test("the trial rehearsal adapter refuses live, restricted and publishable keys", () => {
  for (const prefix of ["sk_live_", "rk_live_", "rk_test_", "pk_test_"]) {
    const settings = settingsFromEnv({ STRIPE_SECRET_KEY: prefix + "x".repeat(24) });
    assert.equal(trialTestPayments(settings), undefined);
  }
});

describe("Stripe is reached only through paymentsFor", () => {
  const code = sourceFiles("src", "scripts", "conformance").filter((f) => !f.path.startsWith("src/customer/customer-account.schema")).map((f) => ({ ...f, code: withoutComments(f.text) }));
  // The adapters wrap stripe-node behind a port. Only src/shop/payments.ts calls them.
  const ADAPTERS = ["src/checkout/stripe.ts", "src/tax/status.ts", "src/tax/registrations.ts", "src/finance/port.ts"];
  // These tests and offline/test-only verification harnesses point an adapter at a fake or guarded transport to verify the adapter itself.
  const ADAPTER_TESTS = [
    "src/checkout/sweep.test.ts", "src/checkout/checkout.test.ts", "src/ops/recovery.test.ts", "src/tax/status.test.ts",
    "src/tax/registrations.test.ts", "src/finance/port.test.ts", "src/checkout/tax-sale.test.ts", "src/returns/historical-tax.test.ts",
    "src/checkout/stripe-connect.test.ts", "src/subscriptions/card-custody.test.ts", "src/tax/stripe-amount-bounds.test.ts",
    "scripts/verify/provider-matrix-harness.ts", "scripts/verify/stripe-sandbox-harness.ts",
  ];
  test("only the adapters construct a Stripe client", () => {
    const offenders = code.filter((f) => /\bnew\s+Stripe\s*\(/.test(f.code) && !ADAPTERS.includes(f.path)).map((f) => f.path);
    assert.deepEqual(offenders, []);
    const imports = code.filter((f) => /^import\s+(?!type\b)\w+\s+from\s+"stripe"/m.test(f.code) && !ADAPTERS.includes(f.path)).map((f) => f.path);
    assert.deepEqual(imports, [], "importing the stripe-node value is how a client gets built; use paymentsFor(orgId)");
  });

  test("only src/shop/payments.ts calls the adapters", () => {
    const offenders = code
      .filter((f) => /\b(stripePort|stripeTrialTestPort|stripeTaxStatus|stripeTaxRegistrations|stripeFinance)\s*\(/.test(f.code) && ![...ADAPTERS, ...ADAPTER_TESTS, "src/shop/payments.ts"].includes(f.path))
      .map((f) => f.path);
    assert.deepEqual(offenders, [], "build a client with paymentsFor(orgId) (or paymentsFromSettings for deps built at startup)");
  });

  test("only src/shop/payments.ts and the startup refusal decide that a key is live", () => {
    const offenders = code.filter((f) => /\[sr\]k_live_/.test(f.code) && !isTest(f.path) && !["src/shop/payments.ts", "src/checkout/config.ts"].includes(f.path)).map((f) => f.path);
    assert.deepEqual(offenders, [], "ask paymentsFor(orgId).livemode");
  });

  test("the scan sees the files it should", () => {
    assert.ok(code.some((f) => f.path === "src/checkout/stripe.ts") && code.some((f) => f.path === "scripts/lib/stripe-env.ts") && code.length > 100);
  });
});
