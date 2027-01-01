// money: the money, order, refund, return and subscription tests, the static money check, the property tests, the offline provider matrix (Stripe, Stripe Tax,
// PayPal, Braintree against the in-process fakes; it adds the Postgres-backed tax scenario because DATABASE_URL is set), and the invariants on a seeded shop.
import { join } from "node:path";
import type { Suite } from "../run.ts";
import { folderPatterns, invariants, moneyArithmetic, repoTests, resetDatabase } from "./steps.ts";

export const money: Suite = {
  name: "money",
  summary: "tests of src/money, src/orders, src/returns, src/subscriptions and, when it exists, src/refunds (optional) (scripts/test.ts; a required folder with no tests fails), check-money-arithmetic, the offline provider matrix simulation (evidence in provider-matrix.json), test:pbt, then check-invariants on a database seeded offline",
  estimate: "about 10-20 min",
  needs: ["database"],
  async plan(ctx) {
    const { patterns, missing } = folderPatterns(ctx, ["src/money", "src/orders", "src/returns", "src/subscriptions"], ["src/refunds"]);
    const { url } = ctx.db();
    return [
      resetDatabase(ctx),
      repoTests(ctx, "money, order, refund, return and subscription tests", patterns),
      ...missing,
      moneyArithmetic,
      {
        kind: "run", name: "provider matrix simulation (Stripe, Stripe Tax, PayPal, Braintree)", timeoutMs: 10 * 60_000, expect: /\b\d+\/\d+ scenarios passed \(0 missing/,
        command: ["node", "scripts/verify/stripe-sandbox-harness.ts", "--simulate", "--out", join(ctx.out, "provider-matrix.json")], env: { DATABASE_URL: url },
      },
      { kind: "run", name: "money property tests (test:pbt)", command: ["node", "--test", "src/money/property.test.ts"], env: { DATABASE_URL: url } },
      { kind: "run", name: "seed an offline shop (seed-minimal)", command: ["node", ".agents/skills/verify-commerce/scripts/seed-minimal.ts"], env: { DATABASE_URL: url }, gate: true },
      invariants(ctx),
    ];
  },
};
