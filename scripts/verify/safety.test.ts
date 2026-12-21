// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { liveKeyVariables, redact, stripeTestKeyProblem } from "./safety.ts";

test("finds live keys by value and returns names only", () => {
  assert.deepEqual(liveKeyVariables({ B: "rk_live_FAKE0000000000000000", A: "sk_live_FAKE0000000000000000", C: "sk_test_x", D: "my sk_live_ is quoted", E: undefined }), ["A", "B", "D"]); // anywhere in the value (PR #89 review)
});

test("stripe-sandbox accepts a sk_test_ key only", () => {
  assert.equal(stripeTestKeyProblem({ STRIPE_SECRET_KEY: "sk_test_FAKE" }), undefined);
  for (const value of [undefined, "", "rk_test_FAKE", "sk_live_FAKE0000000000000000", "pk_test_FAKE"]) {
    const problem = stripeTestKeyProblem({ STRIPE_SECRET_KEY: value });
    assert.ok(problem, String(value));
    assert.ok(!problem!.includes("FAKE"), "the key is never quoted");
  }
});

test("redacts keys, webhook secrets, engine keys, bearer tokens and URL passwords, and is idempotent", () => {
  const text = [
    "STRIPE_SECRET_KEY=sk_live_FAKE0000000000000000", "key rk_live_FAKE0000000000000000", "sk_test_51Abcdefghijklmnop", "pk_test_fake_publishable_key",
    "whsec_test_secret_for_unit_tests", "owner cmk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg", "token cmpub_abcdefghijklmnopqrstuvwxyz",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz", "postgres://postgres:dev@127.0.0.1:5432/commerce_t_x",
  ].join("\n");
  const out = redact(text);
  for (const secret of ["FAKE0000", "51Abcdefgh", "fake_publishable", "secret_for_unit", "AbCdEfGhIj", "abcdefghijklmnopqrstuvwxyz", ":dev@"]) {
    assert.ok(!out.includes(secret), `${secret} survived:\n${out}`);
  }
  assert.match(out, /sk_live_\[redacted\]/);
  assert.match(out, /postgres:\/\/postgres:\[redacted\]@127\.0\.0\.1:5432\/commerce_t_x/);
  assert.equal(redact(out), out);
  assert.equal(redact("nothing secret: task_list risk_assess 0 violation(s)"), "nothing secret: task_list risk_assess 0 violation(s)");
});
