import { sql } from "drizzle-orm";

// A locking SELECT followed by UPDATE in the same statement can revisit an old tuple
// after waiting for its replacement. Another checkout queued on that tuple can then
// wait for us while we wait for it. Queue on stable shop/variant keys first, in one
// order across both statements. The level locks still protect against other writers.
export function checkoutStockLocks(orgId: string, variants: string[]) {
  const keys = [...new Set(variants)].sort().map(id => `checkout-stock:${orgId}:${id}`);
  return sql`(select count(*) from (
    select pg_advisory_xact_lock(hashtextextended(k, 0))
    from unnest(${sql.param(keys)}::text[]) as keys(k)
  ) as locked_keys) = ${keys.length}`;
}
