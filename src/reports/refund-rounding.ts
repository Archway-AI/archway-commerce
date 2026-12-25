import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** Round the running share before and after this part so the allocated parts add up. */
export const allocatedMinor = (part: SQL, running: SQL, shop: SQL, original: SQL): SQL =>
  sql`round((${running})::numeric * ${shop} / ${original}) - round((${running} - ${part})::numeric * ${shop} / ${original})`;

/**
 * Compute the allocation over each order's full refund history before callers select a report period.
 * When `orderFilter` is supplied (e.g. orders that have at least one succeeded refund in the target
 * period), only those orders' refund partitions are scanned while keeping every running sum exact.
 */
export const succeededRefunds = (orgId: string, orderFilter?: SQL): SQL => sql`(
  select r.*, sum(r.amount_minor) over w as cum_amount, sum(r.shipping_minor) over w as cum_shipping, sum(r.tax_minor) over w as cum_tax
  from base.cm__refunds r where r.org_id = ${orgId} and r.status = 'succeeded'
    ${orderFilter ? sql`and r.order_id in (${orderFilter})` : sql``}
  window w as (partition by r.order_id order by r.created_at, r.id))`;
