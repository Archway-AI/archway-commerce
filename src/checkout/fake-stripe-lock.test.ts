import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { fakeStripeOrigin } from "./fake-stripe-lock.ts";

const valid = {
  ARCHWAY_ENV: "loadtest",
  ARCHWAY_LOADTEST_FAKE_STRIPE: "1",
  STRIPE_SECRET_KEY: "sk_fakestripe_0123456789abcd_-",
  STRIPE_PUBLISHABLE_KEY: "pk_fakestripe_0123456789abcd_-",
  ARCHWAY_FAKE_STRIPE_URL: "http://127.0.0.1:4242",
};

for (const flag of [undefined, "0", "true", " 1", "01"]) {
  test(`flag ${flag} keeps ordinary keys off and rejects either fake key`, () => {
    const env = { ARCHWAY_LOADTEST_FAKE_STRIPE: flag };
    assert.equal(fakeStripeOrigin(env), undefined);
    assert.equal(fakeStripeOrigin({ ...env, STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_PUBLISHABLE_KEY: "pk_test_stub" }), undefined);
    assert.throws(() => fakeStripeOrigin({ ...env, STRIPE_SECRET_KEY: valid.STRIPE_SECRET_KEY }), /FakeStripe/);
    assert.throws(() => fakeStripeOrigin({ ...env, STRIPE_PUBLISHABLE_KEY: valid.STRIPE_PUBLISHABLE_KEY }), /FakeStripe/);
    assert.throws(() => fakeStripeOrigin(env, { secretKey: "sk_fakestripe_short" }), /FakeStripe/);
  });
}

const invalid: Record<string, Array<string | undefined>> = {
  ARCHWAY_ENV: [undefined, "", "production", "Production", "prod", "staging", " loadtest", "loadtest ", "Loadtest"],
  VERCEL_ENV: ["production", "preview", " Production ", "Preview"],
  STRIPE_SECRET_KEY: [undefined, "", "sk_live_", "rk_live_", "sk_test_", "rk_test_", "sk_fakestripe_123456789012345", valid.STRIPE_SECRET_KEY + "."],
  STRIPE_PUBLISHABLE_KEY: [undefined, "", "pk_live_", "pk_test_", "pk_fakestripe_123456789012345", valid.STRIPE_PUBLISHABLE_KEY + " "],
  ARCHWAY_FAKE_STRIPE_URL: [undefined, "", "garbage", "ftp://example.test", "https://user@example.test",
    "http://127.1", "http://localhost:0", "http://localhost:80", "https://example.test/", "https://example.test/path",
    "https://example.test?", "https://example.test#", "https://EXAMPLE.test", "https://example.test:65536"],
};
for (const [name, values] of Object.entries(invalid)) {
  for (const [index, value] of values.entries()) {
    test(`enabled fails closed for ${name} case ${index + 1}`, () => {
      assert.throws(() => fakeStripeOrigin({ ...valid, [name]: value }), /FakeStripe|ARCHWAY_FAKE_STRIPE_URL/);
    });
  }
}

test("only explicit loadtest permits production Node builds", () => {
  const env = { ...valid, NODE_ENV: "production", ARCHWAY_ENV: "loadtest" };
  assert.equal(fakeStripeOrigin(env), valid.ARCHWAY_FAKE_STRIPE_URL);
  assert.throws(() => fakeStripeOrigin({ ...env, ARCHWAY_ENV: undefined }), /FakeStripe/);
  assert.equal(fakeStripeOrigin({ ...valid, ARCHWAY_FAKE_STRIPE_URL: "https://example.test" }), "https://example.test");
});

test("shop credentials cannot cross modes or leak through the SDK cache", () => {
  const empty = settingsFromEnv({});
  const payments = paymentsFromSettings(empty, valid);
  assert.ok(payments.stripe);
  assert.equal(payments.publishableKey, valid.STRIPE_PUBLISHABLE_KEY);
  assert.notEqual(payments.stripe, paymentsFromSettings(empty, { ...valid, ARCHWAY_FAKE_STRIPE_URL: "https://example.test" }).stripe);
  assert.throws(() => paymentsFromSettings(settingsFromEnv(valid), {}), /FakeStripe/);
  assert.throws(() => paymentsFromSettings(settingsFromEnv({ STRIPE_SECRET_KEY: "sk_test_stub" }), valid), /conflict/);
  assert.throws(() => paymentsFromSettings(settingsFromEnv({ STRIPE_PUBLISHABLE_KEY: "pk_live_stub" }), valid), /conflict/);
});

test("standalone boot fails before database setup and does not print key values", () => {
  const result = spawnSync(process.execPath, ["src/server.ts"], {
    env: { ...valid, ARCHWAY_ENV: "production" }, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FakeStripe is forbidden/);
  assert.ok(!result.stderr.includes(valid.STRIPE_SECRET_KEY));
});
