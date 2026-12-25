import { sql, type SQL } from "drizzle-orm";

// A locking SELECT followed by UPDATE in the same statement can revisit an old tuple
// after waiting for its replacement. Another checkout queued on that tuple can then
// wait for us while we wait for it. Queue on stable shop/variant keys first, in one
// order across both statements. The level locks still protect against other writers.
//
// Acquire the advisory locks in a leading materialized CTE rather than an inline
// WHERE subselect: under contention, LockRows triggers EvalPlanQual (EPQ) on the
// updated tuple and re-evaluates inline InitPlans under LockRows, calling
// pg_advisory_xact_lock twice per operation. A leading materialized CTE executes
// once at query start and serves its cached row to any EPQ re-check.
export function checkoutStockLocks(orgId: string, variants: string[], gate?: SQL) {
  const keys = [...new Set(variants)].sort().map(id => `checkout-stock:${orgId}:${id}`);
  return {
    cte: sql`stock_locks as materialized (
      select count(*) as n from (
        select pg_advisory_xact_lock(hashtextextended(k, 0))
        from unnest(${sql.param(keys)}::text[]) as keys(k)
        ${gate ? sql`where ${gate}` : sql``}
      ) as locked_keys
    )`,
    predicate: sql`(select n from stock_locks) = ${keys.length}`,
  };
}
