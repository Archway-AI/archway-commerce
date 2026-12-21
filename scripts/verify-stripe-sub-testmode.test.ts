// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedUrl, testObject, validateEnvironment, verificationMode } from "./verify-stripe-sub-testmode.ts";

test("the subscription rehearsal refuses credentials other than a literal test secret before setup", () => {
  const fake = "sk_test_" + "x".repeat(24);
  const live = ["sk", "live", "placeholder"].join("_");
  for (const key of [undefined, "", live, "rk_test_", "sk_test_", "sk_test_short", " " + fake, fake + "\n", fake + "_suffix"]) {
    assert.throws(() => validateEnvironment({ STRIPE_SECRET_KEY: key }), /Requires only/);
  }
  assert.throws(() => validateEnvironment({ STRIPE_SECRET_KEY: fake, OTHER: live }), /Requires only/);
  assert.throws(() => validateEnvironment({ STRIPE_SECRET_KEY: fake, DEBUG: "*" }), /diagnostic/);
  validateEnvironment({ STRIPE_SECRET_KEY: fake });
});

test("every Stripe response must explicitly say it is in test mode", () => {
  assert.throws(() => testObject({}), /response mode/);
  assert.throws(() => testObject({ livemode: true }), /response mode/);
  assert.equal(testObject({ livemode: false }).livemode, false);
});

test("hosted checkout accepts only the current test session at Stripe's own HTTPS origin", () => {
  const id = ["cs", "test", "placeholder"].join("_");
  const url = "https://checkout.stripe.com/c/pay/" + id;
  const session = { id, livemode: false, url };
  assert.equal(hostedUrl(session), url);
  for (const invalid of [null, url + "other", url.replace(".com", ".com.example.com"), url.replace("https:", "http:"), url.replace("//", "//user@")]) {
    assert.throws(() => hostedUrl({ ...session, url: invalid }), /Stripe-hosted/);
  }
  assert.throws(() => hostedUrl({ ...session, livemode: true }), /response mode/);
});

test("renewal-only is explicit and unknown flags cannot start a verification run", () => {
  assert.equal(verificationMode([]), "all");
  assert.equal(verificationMode(["--renewal-only"]), "renewal");
  assert.throws(() => verificationMode(["--renewal"]), /Usage/);
  assert.throws(() => verificationMode(["--renewal-only", "--all"]), /Usage/);
});
