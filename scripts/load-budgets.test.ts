import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetFailures } from "../load/budgets.ts";
import type { Budgets, Results, Stats } from "../load/budgets.ts";

const ok: Stats = { requests: 1000, errors: 0, rps: 500, p50: 10, p95: 50, p99: 90, statements: 5, statementsMax: 6 };
const run = (scenarios: Record<string, Stats>): Results => ({ name: "t", shops: 1, concurrency: 8, durationSeconds: 5, at: "", scenarios });
const budgets: Budgets = { scenarios: { product_page: { p95Ms: 120, p99Ms: 300, maxStatements: 10, minRps: 100 } } };

test("a run inside every budget has no failures", () => {
  assert.deepEqual(budgetFailures(budgets, run({ product_page: ok })), []);
});

test("each broken budget is named", () => {
  const slow = { ...ok, p95: 130, p99: 400, statementsMax: 11, rps: 50, errors: 5 };
  const failures = budgetFailures(budgets, run({ product_page: slow }));
  assert.equal(failures.length, 5);
  for (const word of ["p95", "p99", "statements", "req/s", "error rate"]) assert.ok(failures.some((f) => f.includes(word)), word);
});

test("a budgeted scenario the run did not measure fails, and a scenario with no requests counts as all errors", () => {
  assert.match(budgetFailures(budgets, run({}))[0], /not measured/);
  assert.match(budgetFailures(budgets, run({ product_page: { ...ok, requests: 0 } }))[0], /error rate/);
});
