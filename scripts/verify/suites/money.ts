// money: the money, order, refund, return, subscription and release-safety regression tests, the static money check, the property tests,
// the offline provider matrix (Stripe, Stripe Tax, PayPal, Braintree against in-process fakes + Postgres recovery scenarios because DATABASE_URL is set),
// and the invariants on a seeded shop.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RunStep, Suite } from "../run.ts";
import { folderPatterns, invariants, moneyArithmetic, repoTests, resetDatabase } from "./steps.ts";

export const RELEASE_SAFETY_TESTS = [
  "src/checkout/checkout.test.ts",
  "src/checkout/store-credit.test.ts",
  "src/checkout/braintree-3ds.test.ts",
  "src/shop/payments-usable.test.ts",
  "src/shop/payments-admin.test.ts",
  "src/payments/paypal-async-refund.test.ts",
  "src/payments/reconciliation-api.test.ts",
  "src/tax/variant-taxable.test.ts",
  "src/tax/stripe-amount-bounds.test.ts",
  "src/reports/tax-liability.test.ts",
  "scripts/verify/stripe-sandbox-harness.test.ts",
] as const;

export const money: Suite = {
  name: "money",
  summary: "tests of src/money, src/orders, src/returns, src/subscriptions, optional src/refunds, and release-safety checkout/payment/tax/reporting regressions, check-money-arithmetic, provider matrix simulation (evidence in provider-matrix.json), test:pbt, then check-invariants on a seeded shop",
  estimate: "about 10-20 min",
  needs: ["database"],
  async plan(ctx) {
    const { patterns, missing } = folderPatterns(ctx, ["src/money", "src/orders", "src/returns", "src/subscriptions"], ["src/refunds"]);
    const presentSafety = RELEASE_SAFETY_TESTS.filter((file) => existsSync(join(ctx.repo, file)));
    const missingSafety: RunStep[] = RELEASE_SAFETY_TESTS
      .filter((file) => !existsSync(join(ctx.repo, file)))
      .map((file) => ({
        kind: "run",
        name: `${file} regression`,
        command: ["node", "scripts/test.ts", file],
        required: true,
        fail: `${file} is missing (required release-safety regression test)`,
      }));
    const { url } = ctx.db();
    return [
      resetDatabase(ctx),
      repoTests(ctx, "money, order, refund, return and subscription tests", [...patterns, ...presentSafety]),
      ...missing,
      ...missingSafety,
      moneyArithmetic,
      {
        kind: "run", name: "provider matrix simulation (Stripe, Stripe Tax, PayPal, Braintree)", timeoutMs: 10 * 60_000, expect: /\b22\/22 scenarios passed \(0 missing, 3 postgres-backed\b/,
        command: ["node", "scripts/verify/stripe-sandbox-harness.ts", "--simulate", "--require-postgres", "--out", join(ctx.out, "provider-matrix.json")], env: { DATABASE_URL: url },
      },
      { kind: "run", name: "money property tests (test:pbt)", command: ["node", "--test", "src/money/property.test.ts"], env: { DATABASE_URL: url } },
      { kind: "run", name: "seed an offline shop (seed-minimal)", command: ["node", ".agents/skills/verify-commerce/scripts/seed-minimal.ts"], env: { DATABASE_URL: url }, gate: true },
      invariants(ctx),
    ];
  },
};
