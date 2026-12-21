// The budget check: a run's results against load/budgets.json. Pure, so scripts/load-budgets.test.ts can pin its behaviour.
export type Stats = { requests: number; errors: number; rps: number; p50: number; p95: number; p99: number; statements: number; statementsMax: number };
export type Results = { name: string; shops: number; concurrency: number; durationSeconds: number; at: string; scenarios: Record<string, Stats> };
/** Per scenario: latency ceilings in ms, the most database statements one request may run (the probe's worst), and the error rate (default 0). */
export type Budget = { p95Ms: number; p99Ms?: number; maxStatements?: number; maxErrorRate?: number; minRps?: number };
export type Budgets = { scenarios: Record<string, Budget> };

/** One line per broken budget. A scenario with a budget that the run did not measure is a failure too: a check that silently skips is no check. */
export function budgetFailures(budgets: Budgets, results: Results): string[] {
  const out: string[] = [];
  for (const [name, budget] of Object.entries(budgets.scenarios)) {
    const s = results.scenarios[name];
    if (!s) { out.push(`${name}: budgeted but not measured in this run`); continue; }
    if (s.p95 > budget.p95Ms) out.push(`${name}: p95 ${s.p95} ms is over the ${budget.p95Ms} ms budget`);
    if (budget.p99Ms !== undefined && s.p99 > budget.p99Ms) out.push(`${name}: p99 ${s.p99} ms is over the ${budget.p99Ms} ms budget`);
    if (budget.maxStatements !== undefined && s.statementsMax > budget.maxStatements) out.push(`${name}: ${s.statementsMax} statements in one request, budget ${budget.maxStatements}`);
    if (budget.minRps !== undefined && s.rps < budget.minRps) out.push(`${name}: ${s.rps} req/s is under the ${budget.minRps} req/s budget`);
    const rate = s.requests ? s.errors / s.requests : 1;
    if (rate > (budget.maxErrorRate ?? 0)) out.push(`${name}: error rate ${(rate * 100).toFixed(2)}% (${s.errors} of ${s.requests}) is over ${((budget.maxErrorRate ?? 0) * 100).toFixed(2)}%`);
  }
  return out;
}
