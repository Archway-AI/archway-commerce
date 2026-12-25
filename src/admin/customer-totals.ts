import { inArray, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";

type Totals = { ordersCount: number; totalSpentMinor: string | null };

export async function customerTotals(db: Queryable, orgId: string, ids: string[]) {
  if (!ids.length) return new Map<string, Totals>();
  // MKT adds the frozen shop currency and total to the order. Reading those two
  // keys from the row also works on databases with only the import migrations.
  const { rows } = await db.execute<Totals & { customerId: string }>(sql`
    with amounts as (
      select o.customer_id, o.captured_minor, o.refunded_minor, o.total_minor,
        case when o.currency = s.currency then o.total_minor
             when to_jsonb(o)->>'shop_currency' = s.currency
             then (to_jsonb(o)->>'shop_total_minor')::bigint end as shop_total
      from base.cm__orders o join base.cm__shops s on s.org_id = o.org_id
      where o.org_id = ${orgId} and ${inArray(sql`o.customer_id`, ids)}
    ), spend as (
      select customer_id, case
        when captured_minor = refunded_minor then 0
        when shop_total = total_minor then captured_minor - refunded_minor
        when total_minor > 0 then round(captured_minor::numeric * shop_total / total_minor)
                                - round(refunded_minor::numeric * shop_total / total_minor)
      end as net from amounts
    )
    select customer_id as "customerId", count(*)::int as "ordersCount",
      case when count(net) = count(*) then sum(net)::text end as "totalSpentMinor"
    from spend group by customer_id`);
  return new Map(rows.map(({ customerId, ...totals }) => [customerId, totals]));
}
