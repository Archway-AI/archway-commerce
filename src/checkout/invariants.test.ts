import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { isTest, sourceFiles, withoutComments } from "../shop/files.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { seedShop, testDatabase } from "./test-support.ts";

/** Rejects tests that filter out `on_hand_equals_ledger` from checkInvariants() instead of seeding ledger rows. */
export function findInvariantFilterWorkarounds(files: { path: string; code: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, code } of files) {
    if (path === "src/checkout/invariants.test.ts") continue;
    if (/\.filter\([\s\S]{0,80}?on_hand_equals_ledger/.test(code)) {
      problems.push(`${path}: filters out on_hand_equals_ledger from checkInvariants(); keep stock and inventoryAdjustments in sync instead`);
    }
  }
  return problems;
}

describe("money and stock invariants test discipline", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("inv_guard"); });
  after(() => t.drop());

  test("seedShop starts with zero money and stock invariant violations (including on_hand_equals_ledger)", async () => {
    await seedShop(t.db);
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("no test file filters out on_hand_equals_ledger from checkInvariants()", () => {
    const tests = sourceFiles("src").filter((f) => isTest(f.path)).map((f) => ({ path: f.path, code: withoutComments(f.text) }));
    assert.deepEqual(findInvariantFilterWorkarounds(tests), []);
  });
});
