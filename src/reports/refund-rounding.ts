import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** Round the running share before and after this part so the allocated parts add up. */
export const allocatedMinor = (part: SQL, running: SQL, shop: SQL, original: SQL): SQL =>
  sql`round((${running})::numeric * ${shop} / ${original}) - round((${running} - ${part})::numeric * ${shop} / ${original})`;

/** Compute the allocation over the order's full refund history before callers select a report period. */
export const succeededRefunds = (orgId: string): SQL => sql`(
  select r.*, sum(r.amount_minor) over w as cum_amount, sum(r.shipping_minor) over w as cum_shipping, sum(r.tax_minor) over w as cum_tax
  from base.cm__refunds r where r.org_id = ${orgId} and r.status = 'succeeded'
  window w as (partition by r.order_id order by r.created_at, r.id))`;
