// money: the money, order, refund, return and subscription tests, the static money check, the property tests, and the invariants on a seeded shop.
import type { Suite } from "../run.ts";
import { folderPatterns, invariants, moneyArithmetic, repoTests, resetDatabase } from "./steps.ts";

export const money: Suite = {
  name: "money",
  summary: "tests of src/money, src/orders, src/returns, src/subscriptions and, when it exists, src/refunds (optional) (scripts/test.ts; a required folder with no tests fails), check-money-arithmetic, test:pbt, then check-invariants on a database seeded offline",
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
      { kind: "run", name: "money property tests (test:pbt)", command: ["node", "--test", "src/money/property.test.ts"], env: { DATABASE_URL: url } },
      { kind: "run", name: "seed an offline shop (seed-minimal)", command: ["node", ".agents/skills/verify-commerce/scripts/seed-minimal.ts"], env: { DATABASE_URL: url }, gate: true },
      invariants(ctx),
    ];
  },
};
