// Traffic metrics over cm__events, named like @archway-ai/semantic-layer's `site_traffic` coordinates so the two line up: counts of canonical event ids
// (a duplicate delivery counts once; a genuine repeat counts), session-days and visitor-days (a session or visitor counted once per reporting day),
// and rates. Bot agents are left out of every count (collect/bot-sql.ts); sessions also count the server's purchases the browser never reported (sessionEventSql), while add-to-cart and conversion rates stay within what the browser saw. A rate has no default basis (the semantic layer's rule): the caller chooses `trafficBasis`, and a small denominator is flagged, not hidden.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { isBotEventSql, sessionEventSql } from "./bot-sql.ts";
import { MAX_ATTEMPTS } from "../events/webhooks.ts";
import { allocatedOrderGift, lineGross, lineSaleDiscount } from "../money/report-sql.ts";
import { allocatedMinor, succeededRefunds } from "../reports/refund-rounding.ts";
import { giftCardReturnedOf } from "../reports/reports.ts";

export const METRICS = [
  "site_traffic/page_views", "site_traffic/sessions", "site_traffic/unique_visitors", "site_traffic/add_to_carts", "site_traffic/checkouts_started",
  "site_traffic/checkouts_completed", "site_traffic/add_to_cart_rate", "site_traffic/conversion_rate", "site_traffic/checkout_completion_rate",
] as const;
export type MetricName = (typeof METRICS)[number];
export const TRAFFIC_BASES = ["purchase-session-days", "completed-purchase-session-days"] as const;
export type TrafficBasis = (typeof TRAFFIC_BASES)[number];

/** Denominator floors the semantic layer uses: below one, the value is returned with `lowSample: true`. */
export const FLOORS = { sessionDays: 100, visitorDays: 100, checkoutStarts: 30 } as const;

export type MetricValue = { metric: MetricName; value: number | null; numerator: number | null; denominator: number | null; lowSample: boolean; state: "ok" | "zero-denominator" | "low-sample" | "count" };
type Window = { from: Date; to: Date };

/** Orders are counted on placement. Revenue is shop-currency sales, plus what order edits collected (a paid edit takes money
 * beyond the placed total, dated when it was paid; GAP: a manual order's edits settled by "mark as paid", dated when that payment was
 * recorded), less successful refunds in this window. Gift card lines are no sale (a liability until spent), so what they were sold for and what
 * refunds gave back on them are left out, as the sales reports do (reports/reports.ts). */
export async function readOperations(db: Queryable, orgId: string, { from, to }: Window) {
  // Legacy orders predate the Markets snapshot columns. Read the optional fields only for a foreign sale.
  const shopTotal = sql`case when o.currency = shop.currency then o.total_minor
    when to_jsonb(o)->>'shop_currency' = shop.currency then (to_jsonb(o)->>'shop_total_minor')::bigint end`;
  const refundedOrderFilter = sql`select distinct r2.order_id from base.cm__refunds r2
    where r2.org_id = ${orgId} and r2.status = 'succeeded' and r2.created_at >= ${from} and r2.created_at < ${to}`;
  const { rows } = await db.execute<{
    currency: string; orders: number; revenueMinor: string; refunds: number; refundedMinor: string;
    failedWebhooks: number; pendingApprovals: number;
  }>(sql`
    with shop as (select currency from base.cm__shops where org_id = ${orgId}),
    gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
    period_orders as (
      select o.*
      from base.cm__orders o
      where o.org_id = ${orgId} and o.placed_at >= ${from} and o.placed_at < ${to}
    ),
    gift_sold as (
      select l.order_id,
        coalesce(sum(${lineGross}), 0) as gift_gross,
        coalesce(sum(${lineSaleDiscount}), 0) as gift_discount
      from period_orders o
      join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = o.id
      left join gift_products gp on gp.id = l.product_id
      cross join lateral (select coalesce(l.manual_paid_quantity, case when o.manual_payment and l.added_by_edit_id is not null then 0 else l.quantity end) as qty) sized
      where o.status <> 'cancelled' and o.financial_status <> 'voided'
        and coalesce(l.is_gift_card, gp.id is not null)
      group by l.order_id
    ),
    sales as (
      select count(*)::int as orders,
        coalesce(sum(${shopTotal}) filter (where o.status <> 'cancelled' and o.financial_status <> 'voided'), 0) as charged,
        coalesce(sum(
          ${allocatedOrderGift(sql`coalesce(gs.gift_gross, 0)`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`, allocatedMinor)}
          - ${allocatedOrderGift(sql`coalesce(gs.gift_discount, 0)`, sql`o.shop_discount_minor`, sql`o.discount_minor`, allocatedMinor)}
        ) filter (where o.status <> 'cancelled' and o.financial_status <> 'voided'), 0) as gift
      from period_orders o
      left join gift_sold gs on gs.order_id = o.id
      cross join shop
    ), edits as (
      select coalesce(sum(case when o.currency = shop.currency then e.paid_minor
        else round(e.paid_minor::numeric * (${shopTotal}) / nullif(o.total_minor, 0)) end), 0) as collected
      from base.cm__order_edits e join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id cross join shop
      where e.org_id = ${orgId} and e.paid_minor > 0 and e.paid_at >= ${from} and e.paid_at < ${to}
        and o.status <> 'cancelled' and o.financial_status <> 'voided'
    ), settled as (
      select coalesce(sum(case when o.currency = shop.currency then o.manual_paid_edit_minor
        else round(o.manual_paid_edit_minor::numeric * (${shopTotal}) / nullif(o.total_minor, 0)) end), 0) as edits
      from base.cm__payment_transactions t join base.cm__orders o on o.org_id = t.org_id and o.id = t.order_id cross join shop
      where t.org_id = ${orgId} and t.kind = 'manual' and t.status = 'succeeded' and t.created_at >= ${from} and t.created_at < ${to}
        and o.manual_paid_edit_minor <> 0 and o.status <> 'cancelled' and o.financial_status <> 'voided'
    ), refunds as (
      select count(*)::int as count, coalesce(sum(case when o.currency = shop.currency then f.amount_minor
        else ${allocatedMinor(sql`f.amount_minor`, sql`f.cum_amount`, sql`(${shopTotal})`, sql`nullif(o.total_minor, 0)`)} end), 0) as amount,
        coalesce(sum(${giftCardReturnedOf}) filter (where o.status <> 'cancelled' and o.financial_status <> 'voided'), 0) as gift
      from ${succeededRefunds(orgId, refundedOrderFilter)} f join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id cross join shop
      where f.created_at >= ${from} and f.created_at < ${to}
    )
    select shop.currency, sales.orders, (sales.charged - sales.gift + edits.collected + settled.edits - refunds.amount + refunds.gift)::text as "revenueMinor",
      refunds.count as refunds, refunds.amount::text as "refundedMinor",
      (select count(*)::int from base.cm__webhook_deliveries where org_id = ${orgId}
       and delivered_at is null and last_error is not null and attempts >= ${MAX_ATTEMPTS}
       and created_at >= ${from} and created_at < ${to}) as "failedWebhooks",
      (select count(*)::int from base.cm__gov_requests where org_id = ${orgId}
       and status = 'pending' and expires_at > now()) as "pendingApprovals"
    from shop cross join sales cross join edits cross join settled cross join refunds`);
  return rows[0];
}

/** The traffic counts query; exported so a test can EXPLAIN it. */
export function countsSql(orgId: string, w: Window, basis?: TrafficBasis): SQL {
  const purchaseNames = basis === "purchase-session-days" ? ["purchase"] : ["purchase", "checkout_completed"];
  const names = sql.join(purchaseNames.map((n) => sql`${n}`), sql`, `);
  const day = (at: SQL) => sql`(${at} at time zone 'UTC')::date::text`;
  return sql`
    -- Look two hours across either boundary for a purchase or its browser twin. All other counts use the exact window.
    with padded as (select org_id, event_id, name, source, client_id, session_id, occurred_at, context from base.cm__events ev
                    where org_id = ${orgId} and occurred_at >= ${w.from}::timestamptz - interval '2 hours'
                      and occurred_at < ${w.to}::timestamptz + interval '2 hours' and not ${isBotEventSql("ev")}),
         all_e as (select * from padded where occurred_at >= ${w.from} and occurred_at < ${w.to}),
         e as (select * from all_e where source = 'browser'),
         s as (select * from all_e ev where ${sessionEventSql("ev")}),
         -- A purchase stands in the browser session that made it, on the day the browser saw it: the browser's row when it has one (a server row the
         -- dispatcher wrote before the thank-you page's beacon arrived holds a srv: id and may fall on the previous UTC day), else the server row's own.
         -- Each event id has at most one browser row per shop.
         tw as (select event_id, session_id, occurred_at from padded
                where source = 'browser' and session_id is not null and session_id <> ''),
         p as (select coalesce(tw.occurred_at, pr.occurred_at) as occurred_at, coalesce(tw.session_id, pr.session_id) as session_id
               from padded pr left join tw on tw.event_id = pr.event_id
               where pr.name in (${names}) and coalesce(tw.session_id, pr.session_id) is not null and coalesce(tw.session_id, pr.session_id) <> ''),
         -- Only a session the browser saw counts, so the numerator is drawn from the population visitor-days measures, and a pixel-blocked purchase raises neither.
         bs as (select distinct session_id from e where session_id is not null and session_id <> '')
    select
      (select count(distinct event_id) from e where name = 'page_viewed') as page_views,
      (select count(distinct ${day(sql`occurred_at`)} || '|' || session_id) from s) as session_days,
      (select count(distinct ${day(sql`occurred_at`)} || '|' || session_id) from e where session_id is not null and session_id <> '') as browser_session_days,
      (select count(distinct ${day(sql`occurred_at`)} || '|' || client_id) from e where client_id is not null and client_id <> '') as visitor_days,
      (select count(distinct event_id) from e where name = 'product_added_to_cart') as add_to_carts,
      (select count(distinct event_id) from e where name = 'checkout_started') as checkouts_started,
      (select count(distinct event_id) from all_e where name = 'checkout_completed') as checkouts_completed,
      (select count(distinct ${day(sql`p.occurred_at`)} || '|' || p.session_id) from p join bs on bs.session_id = p.session_id
       where p.occurred_at >= ${w.from} and p.occurred_at < ${w.to}) as purchase_session_days`;
}

async function counts(db: Queryable, orgId: string, w: Window, basis?: TrafficBasis) {
  const { rows } = await db.execute<Record<string, string>>(countsSql(orgId, w, basis));
  const r = rows[0];
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])) as Record<"page_views" | "session_days" | "browser_session_days" | "visitor_days" | "add_to_carts" | "checkouts_started" | "checkouts_completed" | "purchase_session_days", number>;
}

const count = (metric: MetricName, n: number): MetricValue => ({ metric, value: n, numerator: n, denominator: null, lowSample: false, state: "count" });
function rate(metric: MetricName, num: number, den: number, floor: number): MetricValue {
  if (den === 0) return { metric, value: null, numerator: num, denominator: den, lowSample: false, state: "zero-denominator" };
  const low = den < floor;
  return { metric, value: num / den, numerator: num, denominator: den, lowSample: low, state: low ? "low-sample" : "ok" }; // a fraction, and it may exceed one
}

export async function readMetrics(db: Queryable, orgId: string, w: Window, opts: { basis?: TrafficBasis } = {}): Promise<MetricValue[]> {
  const c = await counts(db, orgId, w, opts.basis);
  const out: MetricValue[] = [
    count("site_traffic/page_views", c.page_views), count("site_traffic/sessions", c.session_days), count("site_traffic/unique_visitors", c.visitor_days),
    count("site_traffic/add_to_carts", c.add_to_carts), count("site_traffic/checkouts_started", c.checkouts_started), count("site_traffic/checkouts_completed", c.checkouts_completed),
    // an add to cart is only seen by the browser, so it divides by the sessions the browser saw (a pixel-less shop has none, not a 0% rate)
    rate("site_traffic/add_to_cart_rate", c.add_to_carts, c.browser_session_days, FLOORS.sessionDays),
    rate("site_traffic/checkout_completion_rate", c.checkouts_completed, c.checkouts_started, FLOORS.checkoutStarts),
  ];
  if (opts.basis) out.push(rate("site_traffic/conversion_rate", c.purchase_session_days, c.visitor_days, FLOORS.visitorDays));
  return out;
}
