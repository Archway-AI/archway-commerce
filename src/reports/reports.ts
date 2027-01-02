// Reports query layer: single source of truth for all analytics overview cards, report tables, and CSV exports.
// Money is whole minor units (`money: "minor_units"`) in the shop's currency, using the frozen amounts on orders and refunds.
//
// Semantic-layer metric names (Archway semantic layer):
//   gross_sales, discounts, returns, net_sales, shipping, taxes, total_sales, orders,
//   average_order_value, returning_customer_rate, units_sold, sessions.
// Legacy v1 endpoints (/reports/sales, /reports/orders) preserve their original column names (shipping_charges, units_ordered)
// while sharing the exact same underlying SQL queries and rules:
//   * a sale is an order that is not cancelled and not voided; it is dated by `placed_at`;
//   * a return is a succeeded refund of such an order, dated by the refund's `created_at`; its shipping and tax parts are
//     taken out of `returns` and netted against `shipping` and `taxes`;
//   * gross_sales = sum of line price x quantity; discounts = the orders' discounts; net_sales = gross_sales - discounts - returns;
//     a gift card line is no sale (a liability until spent): it is in none of them, nor in units or the ledger's charged amount, and a refund line
//     on one is no return (a refund that names no lines stays a return);
//     total_sales = net_sales + shipping + taxes (shipping and taxes net of what was refunded) + return_fees;
//   * an imported order's retained return fee (a restocking or return shipping fee; src/orders/imported-refunds.ts) is Shopify's own figure: the
//     refund that kept it returned its items, shipping and tax as it named them, so those are the sales reversal, shipping and tax returned, and
//     the fee, what it named beyond what it paid, is return_fees, dated with the refund (help.shopify.com sales report terms: "Return fees ...
//     This doesn't include the returned item value"). A report with no retained fee in its range has no return_fees field: a native order has none;
//   * units_sold = quantity ordered on sales in the period minus line-attributed quantity returned on refunds in the period;
//   * sessions = distinct browser session-days in `base.cm__events` within the period (same definition as site_traffic/sessions);
//   * a day, week (starting Monday) or month is in `timezone` (default: shop's iana_timezone, else UTC); `from` and `to` are
//     calendar dates in that zone, `to` inclusive.
// Manual sales include the edits collected at settlement. Later edits have no effect on the recorded sale.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { sessionEventSql } from "../collect/bot-sql.ts";
import { WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import {
  editPriceDifferenceShop, lineGross, orderChargedWithEdits, orderGrossWithEdits,
  taxLiabilityEditChangeNet, taxLiabilityEditTaxableSales, taxLiabilityEditUnclassifiedSales,
  taxLiabilityOrderGrossSales, taxLiabilityOrderTaxableSales, taxLiabilityOrderUnclassifiedSales,
  taxLiabilityPlacedLineNet, taxLiabilityRefundTaxableSales, taxLiabilityRefundUnclassifiedSales, unitsCost,
} from "../money/report-sql.ts";
import { minorAsNumber, positiveMinor, shareMinor, subtractMinor, sumMinor, sumMinorSql } from "../money/money.ts";
import { RETAINED_RETURN_FEES, STATED_REFUNDS } from "../orders/imported-refunds.ts";
import { allocatedMinor, succeededRefunds } from "./refund-rounding.ts";

export type Interval = "day" | "week" | "month" | "total";
export type Range = { from: string | null; to: string | null; interval: Interval; timezone: string };
export type ChannelType = "storefront" | "agent" | "draft" | "subscription" | "import" | "custom";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Validates a YYYY-MM-DD calendar date string, throwing WriteError(400) if invalid. */
export function parseDay(value: string | undefined, name: string): string | null {
  if (value === undefined || value === "") return null;
  if (!DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new WriteError(400, `${name} must be a date, YYYY-MM-DD`);
  }
  return value;
}

/** Validates an IANA time zone string. */
export function parseTimezone(value: string | undefined, fallback = "UTC"): string {
  const tz = value === undefined || value === "" ? fallback : value;
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch {
    throw new WriteError(400, "timezone must be an IANA time zone such as America/Toronto");
  }
  return tz;
}

/** `from` and `to` as dates, `interval` and `timezone`, from a query string. Nothing else is accepted, so nothing else reaches the SQL. */
export function parseRange(query: (name: string) => string | undefined, defaultTimezone = "UTC"): Range {
  const interval = query("interval") ?? "day";
  if (interval !== "day" && interval !== "week" && interval !== "month" && interval !== "total") {
    throw new WriteError(400, "interval must be day, week, month or total");
  }
  const timezone = parseTimezone(query("timezone"), defaultTimezone);
  const from = parseDay(query("from"), "from");
  const to = parseDay(query("to"), "to");
  if (from && to && from > to) throw new WriteError(400, "from must not be after to");
  return { from, to, interval, timezone };
}

export const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The bucket a timestamp falls in, as text: a date for day, week and month, "total" for one bucket. */
export const bucket = (r: Range, ts: SQL): SQL =>
  r.interval === "total" ? sql`'total'` : sql`(date_trunc(${sql.raw(`'${r.interval}'`)}, ${ts} at time zone ${r.timezone}))::date::text`;

/** `ts` is on or after `from` and before the day after `to`, in the zone.
 *  Combines a widened timestamptz index bound (±2 days) with the exact local-timestamp check so Postgres uses
 *  B-tree indexes on `ts` while preserving exact local-midnight parity across ambiguous fall-back DST hours
 *  (e.g. Atlantic/Azores, America/Havana where 00:00–00:59 repeats). */
export const within = (r: Range, ts: SQL): SQL => sql`(${r.from ? sql`${ts} >= ((${r.from}::timestamp at time zone ${r.timezone}) - interval '2 days') and (${ts} at time zone ${r.timezone}) >= ${r.from}::timestamp` : sql`true`}
  and ${r.to ? sql`${ts} < ((${nextDay(r.to)}::timestamp at time zone ${r.timezone}) + interval '2 days') and (${ts} at time zone ${r.timezone}) < ${nextDay(r.to)}::timestamp` : sql`true`})`;

export const SALE = sql`o.status <> 'cancelled' and o.financial_status <> 'voided'`;
// Manual edits enter the reports when their payment settles. An added line has no placed quantity.
const saleQuantity = sql`coalesce(l.manual_paid_quantity, case when o.manual_payment and l.added_by_edit_id is not null then 0 else l.quantity end)`;
export const saleSize = sql`cross join lateral (select ${saleQuantity} as qty) sized`;
// netOf in orders/edit.ts allocates the original line discount to the sold units, rounded down.
export const saleDiscount = sql`case when sized.qty = l.quantity then l.discount_minor else div(l.discount_minor::numeric * sized.qty, l.quantity) end`;
// A gift card line sells a liability, not goods: Shopify leaves it out of every sales report, and counts the card when it is spent
// (help.shopify.com/manual/reports-and-analytics/shopify-reports/report-types/order-sales). An imported line's own flag is what its source
// said, true or false, and wins over the product its SKU names now; a line whose flag is null (sold here, or a source that did not say) is
// judged by its product.
export const giftCardLine = sql`coalesce(l.is_gift_card, exists (select 1 from base.cm__products p where p.org_id = l.org_id and p.id = l.product_id and p.is_gift_card))`;
/** An order's sold lines in its own currency: gross, discount and units of every line, and apart what its gift card lines were sold for. Units leave gift cards out. */
export const orderSale = sql`cross join lateral (
  select coalesce(sum(l.unit_price_minor * sized.qty), 0) as gross,
    coalesce(sum(${saleDiscount}), 0) as discount,
    coalesce(sum(sized.qty) filter (where not g.gift), 0) as units,
    coalesce(sum(l.unit_price_minor * sized.qty) filter (where g.gift), 0) as gift_gross,
    coalesce(sum(${saleDiscount}) filter (where g.gift), 0) as gift_discount
  from base.cm__order_lines l ${saleSize} cross join lateral (select ${giftCardLine} as gift) g
  where l.org_id = o.org_id and l.order_id = o.id) sums`;

// Money in reports is in the shop's currency. An order sold in another currency (a market) holds its own shop-currency amounts (`shop_*`, db/0283);
// every other order has none, and its own amounts already are the shop's. The parts of such an order (its lines, its refunds) are turned into shop
// money by one allocation per order: each part takes the rounded share of the running sum up to it, less what the parts before it took. The parts
// then add up to the order's own shop amount to the minor unit, whichever way they are grouped. Rounding each part on its own would not (two
// CAD 0.01 lines at CAD 2 per USD are USD 0.005 each: 0.01 apiece, 0.02 together, on an order that holds USD 0.01).
// `x` is the part, `cum` the running sum up to and including it, `shop` and `own` the order's amounts the parts add up to.
const allocated = (x: SQL, cum: SQL, shop: SQL, own: SQL): SQL => sql`(case when o.shop_total_minor is null or ${own} = 0 then ${x}
  else ${allocatedMinor(x, cum, shop, own)} end)::bigint`;
// An order's gift card lines in the shop's currency. They take the first share of the order's allocation (sales by product orders its lines that way),
// so the goods take the rest to the minor unit. The report takes them off gross and discounts, and the ledger off what was charged.
export const giftColumns = sql`${allocated(sql`sums.gift_gross`, sql`sums.gift_gross`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gift_gross,
  ${allocated(sql`sums.gift_discount`, sql`sums.gift_discount`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as gift_discount`;
/** A refund `f`'s lines: what its gift card lines gave back (amount and tax, own currency), and the quantity it returns of other lines. A refund that
 * names no lines (an amount only) has neither, so all of it stays a return. */
const refundSale = sql`cross join lateral (
  select coalesce(sum(rl.amount_minor) filter (where g.gift), 0) as gift_amount,
    coalesce(sum(rl.tax_minor) filter (where g.gift), 0) as gift_tax,
    coalesce(sum(rl.quantity) filter (where not g.gift), 0) as qty_returned
  from base.cm__refund_lines rl left join base.cm__order_lines l on l.org_id = rl.org_id and l.id = rl.order_line_id
    cross join lateral (select ${giftCardLine} as gift) g
  where rl.org_id = f.org_id and rl.refund_id = f.id) rls`;
// What a refund gave back on gift card lines, tax apart, in the shop's currency: it is no return, as their sale was no sale. Their tax stays in the
// refund's tax, as the sold side keeps it in the order's tax. Needs `f`, `o` and `${refundSale}`.
const giftReturnedColumn = allocated(sql`(rls.gift_amount - rls.gift_tax)`, sql`(rls.gift_amount - rls.gift_tax)`, sql`o.shop_total_minor`, sql`o.total_minor`);
/** For the briefing (collect/metrics.ts), over an order `o`: what its gift card lines were sold for, in the shop's currency. */
export const giftCardSoldOf = sql`(select g.gift_gross - g.gift_discount from (select 1) one ${orderSale} cross join lateral (select ${giftColumns}) g)`;
/** For the briefing, over a refund `f` of an order `o`: what it gave back on gift card lines, as the reports leave it out of returns. */
export const giftCardReturnedOf = sql`(select ${giftReturnedColumn} from (select 1) one ${refundSale})`;
/**
 * What a refund of an imported order kept as a fee, apart by what it named: its lines' subtotals against what it paid for them, and its shipping
 * and tax beyond what it paid (src/orders/imported-refunds.ts statedBeyondPaid). Only a refund that kept a fee as the importer reads one: the
 * order has a retained fee, and the refund paid something and returned a line (src/importer/writes.ts keptReturnFees). 0 on every other refund.
 * An imported order holds no shop-currency amounts, so these need no allocation. The fee itself is worked out with the money module
 * (feesOf). Needs `f` and `o`.
 */
const keptFee = sql`cross join lateral (
  select coalesce(sum(rl.subtotal_minor), 0) as subtotals, coalesce(sum(rl.amount_minor), 0) as paid, coalesce(bool_or(rl.restock_type = 'RETURN'), false) as returned
  from base.cm__refund_lines rl where rl.org_id = f.org_id and rl.refund_id = f.id) fl
  cross join lateral (select o.shopify_history -> ${STATED_REFUNDS} -> f.stripe_refund_id as stated,
    o.source is not null and jsonb_typeof(o.shopify_history -> ${RETAINED_RETURN_FEES}) = 'number' and (o.shopify_history ->> ${RETAINED_RETURN_FEES})::numeric > 0
      and f.amount_minor > 0 and fl.returned as kept) k`;
/** Succeeded refunds of the shop's orders with their amounts in the shop currency; one allocation per order over all its refunds, in the order they were made. When `r` is given, only orders with a succeeded refund in `r` are partitioned and only refunds inside `r` join line/fee details. */
export const refundsInShop = (orgId: string, r?: Range): SQL => {
  const orderFilter = r && (r.from || r.to)
    ? sql`select distinct r2.order_id from base.cm__refunds r2 where r2.org_id = ${orgId} and r2.status = 'succeeded' and ${within(r, sql`r2.created_at`)}`
    : undefined;
  return sql`(
    with gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
    scoped_refunds as (
      select f.*
      from ${succeededRefunds(orgId, orderFilter)} f
      where ${r ? within(r, sql`f.created_at`) : sql`true`}
    ),
    rls as (
      select rl.refund_id,
        coalesce(sum(rl.amount_minor) filter (where g.gift), 0) as gift_amount,
        coalesce(sum(rl.tax_minor) filter (where g.gift), 0) as gift_tax,
        coalesce(sum(rl.quantity) filter (where not g.gift), 0) as qty_returned,
        coalesce(sum(rl.subtotal_minor), 0) as subtotals,
        coalesce(sum(rl.amount_minor), 0) as paid,
        coalesce(bool_or(rl.restock_type = 'RETURN'), false) as returned
      from scoped_refunds f
      join base.cm__refund_lines rl on rl.org_id = f.org_id and rl.refund_id = f.id
      left join base.cm__order_lines l on l.org_id = rl.org_id and l.id = rl.order_line_id
      left join gift_products gp on gp.id = l.product_id
      cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
      group by rl.refund_id
    )
    select f.org_id, f.id, f.order_id, f.created_at,
      case when k.kept then coalesce(rls.subtotals, 0) else 0 end as fee_subtotals,
      case when k.kept then coalesce(rls.paid, 0) else 0 end as fee_paid,
      case when k.kept then coalesce((k.stated ->> 'shipping')::bigint, 0) else 0 end as fee_shipping,
      case when k.kept then coalesce((k.stated ->> 'tax')::bigint, 0) else 0 end as fee_tax,
      ${allocated(sql`f.amount_minor`, sql`f.cum_amount`, sql`o.shop_total_minor`, sql`o.total_minor`)} as amount_minor,
      ${allocated(sql`f.shipping_minor`, sql`f.cum_shipping`, sql`o.shop_total_minor`, sql`o.total_minor`)} as shipping_minor,
      ${allocated(sql`f.tax_minor`, sql`f.cum_tax`, sql`o.shop_total_minor`, sql`o.total_minor`)} as tax_minor,
      ${allocated(sql`(coalesce(rls.gift_amount, 0) - coalesce(rls.gift_tax, 0))`, sql`(coalesce(rls.gift_amount, 0) - coalesce(rls.gift_tax, 0))`, sql`o.shop_total_minor`, sql`o.total_minor`)} as gift_returned,
      coalesce(rls.qty_returned, 0) as qty_returned
    from scoped_refunds f
    join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id
    left join rls on rls.refund_id = f.id
    cross join lateral (select o.shopify_history -> ${STATED_REFUNDS} -> f.stripe_refund_id as stated,
      o.source is not null and jsonb_typeof(o.shopify_history -> ${RETAINED_RETURN_FEES}) = 'number' and (o.shopify_history ->> ${RETAINED_RETURN_FEES})::numeric > 0
        and f.amount_minor > 0 and coalesce(rls.returned, false) as kept) k
    where ${SALE})`;
};
// What an order's edits added or took off (staged and one-step edits), in the shop currency, for the ledger. An order in the shop
// currency reports its lines as they are now, so its sold side has the edits already. A market order's frozen shop amounts do not, so its edits
// are added to its gross at the order's own rate (shop total over own total), rounded per edit as the briefing does (collect/metrics.ts).
// A manual order reports its settled edits instead (manual_paid_edit_minor).
export const editedLines = sql`(case when o.manual_payment then 0 else (select coalesce(sum(case when o.shop_total_minor is null then e.price_difference_minor
    else round(e.price_difference_minor::numeric * o.shop_total_minor / nullif(o.total_minor, 0)) end), 0)::bigint
  from base.cm__order_edits e where e.org_id = o.org_id and e.order_id = o.id) end)`;
export const n = (v: unknown) => Number(v ?? 0);
export type Row = Record<string, unknown>;
export const rowsOf = async (db: Db, query: SQL) => (await db.execute<Row>(query)).rows;

export type ShopMeta = { currency: string | null; timezone: string };

/** Shop currency and configured IANA timezone (defaults to UTC if unset). */
export async function shopMeta(db: Db, orgId: string): Promise<ShopMeta> {
  const [row] = await rowsOf(db, sql`select currency, iana_timezone from base.cm__shops where org_id = ${orgId}`);
  const currency = (row?.currency as string | undefined) ?? null;
  const rawTz = (row?.iana_timezone as string | null | undefined) ?? null;
  let timezone = "UTC";
  if (rawTz) {
    try { new Intl.DateTimeFormat("en", { timeZone: rawTz }); timezone = rawTz; } catch { timezone = "UTC"; }
  }
  return { currency, timezone };
}

/** Symmetric half-up integer rounding of total_sales / orders in minor units. */
export function aovMinor(total: number, orders: number): number | null {
  if (orders <= 0) return null;
  return total >= 0
    ? Math.floor((total * 2 + orders) / (orders * 2))
    : -Math.floor((-total * 2 + orders) / (orders * 2));
}

const SALE_COLUMNS = ["orders", "gross_sales", "discounts", "returns", "net_sales", "shipping_charges", "taxes", "total_sales"] as const;
/** A report's columns, with return_fees before total_sales when its totals carry one. */
export const withReturnFees = (columns: readonly string[], totals: { return_fees?: number }): string[] =>
  totals.return_fees === undefined ? [...columns] : columns.flatMap((c) => c === "total_sales" ? ["return_fees", c] : [c]);

type SalesBucket = {
  orders: number;
  units_sold: number;
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
  shipping: number;
  taxes: number;
  /** Only in a report whose range holds a retained return fee. */
  return_fees?: number;
  total_sales: number;
};

const zeroBucket = (): SalesBucket => ({
  orders: 0, units_sold: 0, gross_sales: 0, discounts: 0, returns: 0, net_sales: 0, shipping: 0, taxes: 0, total_sales: 0,
});

/** A bucket's retained fees, from its refunds' fee columns (refundsInShop): the items' part is what their subtotals name beyond what was paid. */
function feesOf(x: Row) {
  const items = positiveMinor(subtractMinor(BigInt(String(x.fee_subtotals ?? 0)), BigInt(String(x.fee_paid ?? 0))));
  const shipping = BigInt(String(x.fee_shipping ?? 0)), tax = BigInt(String(x.fee_tax ?? 0));
  return { items: minorAsNumber(items), shipping: minorAsNumber(shipping), tax: minorAsNumber(tax), total: minorAsNumber(sumMinor([items, shipping, tax])) };
}

type OverallSalesSummary = {
  currency: string | null;
  feeReturns?: number;
  totals: {
    orders: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    total_sales: number;
  };
};

async function querySalesBuckets(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const [sold, returned, meta] = await Promise.all([
    rowsOf(db, sql`
      with gift_products as (
        select id from base.cm__products where org_id = ${orgId} and is_gift_card
      ),
      ord as (
        select o.id, o.placed_at, o.manual_payment, o.manual_paid_edit_minor,
          o.shop_total_minor, o.total_minor, o.shop_subtotal_minor, o.subtotal_minor,
          o.shop_discount_minor, o.discount_minor, o.shop_shipping_minor, o.shipping_minor,
          o.shop_tax_minor, o.tax_minor
        from base.cm__orders o
        where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}
      ),
      line_sums as (
        select l.order_id,
          coalesce(sum(${lineGross}), 0) as gross,
          coalesce(sum(${saleDiscount}), 0) as discount,
          coalesce(sum(sized.qty) filter (where not g.gift), 0) as units,
          coalesce(sum(${lineGross}) filter (where g.gift), 0) as gift_gross,
          coalesce(sum(${saleDiscount}) filter (where g.gift), 0) as gift_discount
        from ord o
        join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = o.id ${saleSize}
        left join gift_products gp on gp.id = l.product_id
        cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
        group by l.order_id
      ),
      edit_sums as (
        select e.order_id,
          coalesce(sum(${editPriceDifferenceShop}), 0)::bigint as edit_diff
        from ord o
        join base.cm__order_edits e on e.org_id = ${orgId} and e.order_id = o.id
        where not o.manual_payment
        group by e.order_id
      ),
      s as (
        select ${bucket(r, sql`o.placed_at`)} as b,
          coalesce(o.shop_shipping_minor, o.shipping_minor) as shipping_minor,
          coalesce(o.shop_tax_minor, o.tax_minor) as tax_minor,
          ${orderGrossWithEdits} as gross,
          coalesce(ls.units, 0) as units,
          coalesce(o.shop_discount_minor, case when o.manual_payment then coalesce(ls.discount, 0) else o.discount_minor end) as discount_minor,
          ${allocated(sql`coalesce(ls.gift_gross, 0)`, sql`coalesce(ls.gift_gross, 0)`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gift_gross,
          ${allocated(sql`coalesce(ls.gift_discount, 0)`, sql`coalesce(ls.gift_discount, 0)`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as gift_discount,
          ${orderChargedWithEdits} as charged
        from ord o
        left join line_sums ls on ls.order_id = o.id
        left join edit_sums es on es.order_id = o.id
      )
      select b, count(*)::int as orders, sum(units)::int as units, sum(gross)::text as gross, sum(discount_minor)::text as discounts,
        sum(shipping_minor)::text as shipping, sum(tax_minor)::text as taxes,
        sum(gift_gross)::text as gift_gross, sum(gift_discount)::text as gift_discount,
        sum(charged)::text as charged
      from s group by b`),
    rowsOf(db, sql`
      with x as (
        select ${bucket(r, sql`f.created_at`)} as b, f.amount_minor, f.shipping_minor, f.tax_minor, f.gift_returned, f.qty_returned,
          f.fee_subtotals, f.fee_paid, f.fee_shipping, f.fee_tax
        from ${refundsInShop(orgId, r)} f)
      select b, sum(amount_minor - shipping_minor - tax_minor)::text as returns,
        sum(amount_minor)::text as refunded,
        sum(shipping_minor)::text as shipping, sum(tax_minor)::text as taxes, sum(qty_returned)::int as qty_returned, sum(gift_returned)::text as gift_returned,
        sum(fee_subtotals)::text as fee_subtotals, sum(fee_paid)::text as fee_paid, sum(fee_shipping)::text as fee_shipping, sum(fee_tax)::text as fee_tax
      from x group by b`),
    opts?.currency !== undefined ? Promise.resolve({ currency: opts.currency }) : shopMeta(db, orgId),
  ]);

  const byBucket = new Map<string, SalesBucket>();
  const at = (b: string) => byBucket.get(b) ?? byBucket.set(b, zeroBucket()).get(b)!;
  let ledgerChargedRaw = 0;
  let ledgerGiftGross = 0;
  let ledgerGiftDiscount = 0;
  for (const s of sold) {
    const row = at(String(s.b));
    const giftGross = n(s.gift_gross);
    const giftDiscount = n(s.gift_discount);
    row.orders = n(s.orders);
    row.units_sold += n(s.units);
    row.gross_sales = n(s.gross) - giftGross;
    row.discounts = n(s.discounts) - giftDiscount;
    row.shipping += n(s.shipping);
    row.taxes += n(s.taxes);
    ledgerChargedRaw += n(s.charged);
    ledgerGiftGross += giftGross;
    ledgerGiftDiscount += giftDiscount;
  }
  const fees = new Map<string, number>();
  let feeReturns = 0;
  let ledgerRefundedRaw = 0;
  let ledgerGiftReturned = 0;
  for (const x of returned) {
    const row = at(String(x.b));
    const fee = feesOf(x);
    const giftReturned = n(x.gift_returned);
    row.returns = n(x.returns) + fee.items - giftReturned;
    row.units_sold -= n(x.qty_returned);
    row.shipping -= n(x.shipping) + fee.shipping;
    row.taxes -= n(x.taxes) + fee.tax;
    fees.set(String(x.b), fee.total);
    feeReturns += fee.items;
    ledgerRefundedRaw += n(x.refunded);
    ledgerGiftReturned += giftReturned;
  }
  // A report with a retained fee in its range shows return_fees, before total_sales, in every row; one without keeps its shape.
  const withFees = [...fees.values()].some((f) => f !== 0);
  const shaped = (row: SalesBucket, fee: number): SalesBucket => {
    const { total_sales, ...rest } = row;
    return withFees ? { ...rest, return_fees: fee, total_sales } : row;
  };
  const rows = [...byBucket].sort(([a], [b]) => a.localeCompare(b)).map(([date, row]) => {
    const fee = fees.get(date) ?? 0;
    row.net_sales = row.gross_sales - row.discounts - row.returns;
    row.total_sales = row.net_sales + row.shipping + row.taxes + fee;
    return { date, ...shaped(row, fee) };
  });
  const sum = zeroBucket();
  for (const row of rows) {
    sum.orders += row.orders;
    sum.units_sold += row.units_sold;
    sum.gross_sales += row.gross_sales;
    sum.discounts += row.discounts;
    sum.returns += row.returns;
    sum.net_sales += row.net_sales;
    sum.shipping += row.shipping;
    sum.taxes += row.taxes;
    sum.total_sales += row.total_sales;
  }
  const totals = shaped(sum, [...fees.values()].reduce((a, f) => a + f, 0));

  // The order ledger, summed over the same sales and returns without rescanning orders or refunds:
  // what customers were charged less gift card liabilities, less what was refunded excluding gift card refunds.
  const charged = ledgerChargedRaw - ledgerGiftGross + ledgerGiftDiscount;
  const refunded = ledgerRefundedRaw - ledgerGiftReturned;
  const ledgerTotal = charged - refunded;
  return {
    currency: meta.currency,
    rows,
    totals,
    /** What the sales reversals hold of a retained fee: the returned lines' value beyond what they paid. */
    feeReturns,
    reconciliation: {
      order_ledger_charged: charged,
      order_ledger_refunded: refunded,
      order_ledger_total: ledgerTotal,
      total_sales: totals.total_sales,
      reconciles: ledgerTotal === totals.total_sales,
    },
  };
}

/** Sales over time (v1 compatible shape: keeps `shipping_charges`). */
export async function salesOverTime(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const core = await querySalesBuckets(db, orgId, r, opts);
  const v1 = (x: SalesBucket) => ({
    orders: x.orders, gross_sales: x.gross_sales, discounts: x.discounts, returns: x.returns, net_sales: x.net_sales, shipping_charges: x.shipping, taxes: x.taxes,
    ...(x.return_fees === undefined ? {} : { return_fees: x.return_fees }), total_sales: x.total_sales,
  });
  return {
    report: "sales", money: "minor_units" as const, currency: core.currency, ...r,
    columns: ["date", ...withReturnFees(SALE_COLUMNS, core.totals)], rows: core.rows.map((x) => ({ date: x.date, ...v1(x) })), totals: v1(core.totals),
    reconciliation: core.reconciliation,
  };
}

const SEMANTIC_SALE_COLUMNS = ["orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"] as const;

/** Sales over time using the Archway semantic-layer metric names (`shipping`, `units_sold`). */
export async function salesOverTimeSemantic(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const core = await querySalesBuckets(db, orgId, r, opts);
  return {
    report: "sales_over_time" as const,
    money: "minor_units" as const,
    currency: core.currency,
    ...r,
    columns: ["date", ...withReturnFees(SEMANTIC_SALE_COLUMNS, core.totals)],
    rows: core.rows,
    totals: core.totals,
    reconciliation: core.reconciliation,
  };
}

type SalesByItemBase = {
  product_title: string;
  orders: number;
  quantity_ordered: number;
  quantity_returned: number;
  net_quantity: number;
  units_sold: number;
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
};
export type ProductSalesRow = SalesByItemBase & { product_id: string | null };
export type VariantSalesRow = SalesByItemBase & { variant_id: string | null; variant_title: string | null; sku: string | null };

/**
 * Sales by product or by variant: what each sold in the period, and what came back through refund lines
 * in the period (dated by refund `created_at` so refunds count in the period they happen).
 */
export async function salesByProduct<T extends "product" | "variant", S extends boolean = false>(
  db: Db,
  orgId: string,
  r: Range,
  by: T,
  opts?: { overall?: OverallSalesSummary; skipReconciliation?: S; currency?: string | null },
): Promise<{
  report: T extends "product" ? "sales_by_product" : "sales_by_variant";
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  interval: Interval;
  timezone: string;
  rows: (T extends "product" ? ProductSalesRow : VariantSalesRow)[];
  totals: { quantity_ordered: number; quantity_returned: number; units_sold: number; gross_sales: number; discounts: number; returns: number; net_sales: number };
  reconciliation: S extends true ? null : { gross_sales: number; discounts: number; returns: number; return_fees_in_returns?: number; unattributed_returns: number; gross_sales_reconcile: boolean; discounts_reconcile: boolean };
}> {
  const key = by === "product" ? sql`l.product_id` : sql`l.variant_id`;
  const [lines, overall] = await Promise.all([
    rowsOf(db, sql`
      with gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
      ids as (select o.id from base.cm__orders o where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}),
      parts as (
        select l.*, sized.qty as sale_qty, ${saleDiscount} as sale_discount, g.gift,
          sum(${lineGross}) over w as cum_gross, sum(${saleDiscount}) over w as cum_discount
        from base.cm__order_lines l
        join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id ${saleSize}
        left join gift_products gp on gp.id = l.product_id
        cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
        where l.org_id = ${orgId} and l.order_id in (select id from ids) window w as (partition by l.order_id order by g.gift desc, l.id)),
      lines_sold as (
        select ${key} as k, l.product_title, l.variant_title, l.sku, l.order_id, l.sale_qty as quantity,
          ${allocated(sql`l.unit_price_minor * l.sale_qty`, sql`l.cum_gross`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gross,
          ${allocated(sql`l.sale_discount`, sql`l.cum_discount`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as discount_minor
        from parts l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id
        where l.sale_qty > 0 and not l.gift),
      sold as (
        select k, max(product_title) as product_title, ${by === "variant" ? sql`max(variant_title)` : sql`null::text`} as variant_title,
          ${by === "variant" ? sql`max(sku)` : sql`null::text`} as sku, count(distinct order_id)::int as orders, sum(quantity)::int as quantity_ordered,
          sum(gross)::bigint as gross_sales, sum(discount_minor)::bigint as discounts
        from lines_sold group by k),
      refunded_orders as (
        select distinct rl.order_id from base.cm__refund_lines rl join base.cm__refunds f on f.org_id = rl.org_id and f.id = rl.refund_id and f.status = 'succeeded'
        where rl.org_id = ${orgId} and ${within(r, sql`f.created_at`)}),
      taken as (
        select rl.order_line_id, rl.order_id, rl.quantity, rl.amount_minor, f.created_at,
          sum(rl.amount_minor) over (partition by rl.order_id order by f.created_at, f.id, rl.order_line_id) as cum
        from base.cm__refund_lines rl join base.cm__refunds f on f.org_id = rl.org_id and f.id = rl.refund_id and f.status = 'succeeded'
        where rl.org_id = ${orgId} and rl.order_id in (select order_id from refunded_orders)),
      back as (
        select ${key} as k, max(l.product_title) as product_title, ${by === "variant" ? sql`max(l.variant_title)` : sql`null::text`} as variant_title,
          ${by === "variant" ? sql`max(l.sku)` : sql`null::text`} as sku, sum(t.quantity)::int as quantity_returned,
          sum(${allocated(sql`t.amount_minor`, sql`t.cum`, sql`o.shop_total_minor`, sql`o.total_minor`)})::bigint as returns
        from taken t
        join base.cm__order_lines l on l.org_id = ${orgId} and l.id = t.order_line_id
        join base.cm__orders o on o.org_id = ${orgId} and o.id = t.order_id
        left join gift_products gp on gp.id = l.product_id
        where ${SALE} and ${within(r, sql`t.created_at`)} and not coalesce(l.is_gift_card, gp.id is not null)
        group by ${key})
      select coalesce(s.k, b.k)::text as id,
        coalesce(s.product_title, b.product_title) as product_title,
        coalesce(s.variant_title, b.variant_title) as variant_title,
        coalesce(s.sku, b.sku) as sku,
        coalesce(s.orders, 0)::int as orders,
        coalesce(s.quantity_ordered, 0)::int as quantity_ordered,
        coalesce(b.quantity_returned, 0)::int as quantity_returned,
        coalesce(s.gross_sales, 0)::text as gross_sales,
        coalesce(s.discounts, 0)::text as discounts,
        coalesce(b.returns, 0)::text as returns
      from sold s full outer join back b on coalesce(s.k::text, '__null__') = coalesce(b.k::text, '__null__')
      order by coalesce(s.gross_sales, 0) desc, coalesce(s.k, b.k)`),
    opts?.overall
      ? Promise.resolve(opts.overall)
      : opts?.skipReconciliation
        ? Promise.resolve(null)
        : querySalesBuckets(db, orgId, { ...r, interval: "total" }, opts?.currency !== undefined ? { currency: opts.currency } : undefined),
  ]);

  const rows = lines.map((l) => {
    const ordered = n(l.quantity_ordered);
    const returned = n(l.quantity_returned);
    const unitsSold = ordered - returned;
    const gross = n(l.gross_sales);
    const discounts = n(l.discounts);
    const returns = n(l.returns);
    return {
      ...(by === "product"
        ? { product_id: (l.id as string | null) ?? null }
        : { variant_id: (l.id as string | null) ?? null, variant_title: (l.variant_title as string | null) ?? null, sku: (l.sku as string | null) ?? null }),
      product_title: String(l.product_title ?? "Custom item"),
      orders: n(l.orders),
      quantity_ordered: ordered,
      quantity_returned: returned,
      net_quantity: unitsSold,
      units_sold: unitsSold,
      gross_sales: gross,
      discounts,
      returns,
      net_sales: gross - discounts - returns,
    };
  });
  const sum = (c: "quantity_ordered" | "quantity_returned" | "units_sold" | "gross_sales" | "discounts" | "returns" | "net_sales") =>
    rows.reduce((t, x) => t + x[c], 0);
  const totals = {
    quantity_ordered: sum("quantity_ordered"),
    quantity_returned: sum("quantity_returned"),
    units_sold: sum("units_sold"),
    gross_sales: sum("gross_sales"),
    discounts: sum("discounts"),
    returns: sum("returns"),
    net_sales: sum("net_sales"),
  };
  const overallTotals = overall?.totals ?? null;
  const kept = overall?.feeReturns ?? 0;
  return {
    report: (by === "product" ? "sales_by_product" : "sales_by_variant") as T extends "product" ? "sales_by_product" : "sales_by_variant",
    money: "minor_units" as const,
    currency: overall?.currency ?? opts?.currency ?? null,
    ...r,
    rows: rows as (T extends "product" ? ProductSalesRow : VariantSalesRow)[],
    totals,
    reconciliation: (overallTotals
      ? {
          gross_sales: overallTotals.gross_sales,
          discounts: overallTotals.discounts,
          returns: overallTotals.returns,
          ...(kept === 0 ? {} : { return_fees_in_returns: kept }),
          unattributed_returns: overallTotals.returns - kept - totals.returns,
          gross_sales_reconcile: overallTotals.gross_sales === totals.gross_sales,
          discounts_reconcile: overallTotals.discounts === totals.discounts,
        }
      : null) as S extends true ? null : { gross_sales: number; discounts: number; returns: number; return_fees_in_returns?: number; unattributed_returns: number; gross_sales_reconcile: boolean; discounts_reconcile: boolean },
  };
}

/**
 * Sales by discount: groups orders and refunds by applied `cm__order_discounts` (code, automatic, or draft/import).
 * Refunds on discounted orders count in the period the refund happens (`f.created_at`).
 */
export async function salesByDiscount(db: Db, orgId: string, r: Range, opts?: { overall?: OverallSalesSummary; currency?: string | null }) {
  const [sold, returned, distinctRows, overall] = await Promise.all([
    rowsOf(db, sql`
      with gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
      base_ord as (
        select o.id as order_id, o.manual_payment,
          coalesce(o.shop_shipping_minor, o.shipping_minor) as shipping_minor,
          coalesce(o.shop_tax_minor, o.tax_minor) as tax_minor,
          o.shop_total_minor, o.total_minor, o.shop_subtotal_minor, o.subtotal_minor,
          o.shop_discount_minor, o.discount_minor
        from base.cm__orders o
        where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}
      ),
      raw_od as (
        select d.*, sum(d.amount_minor) over (partition by d.order_id order by d.id) as cum_amount,
          sum(d.amount_minor) over (partition by d.order_id) as order_amount
        from base.cm__order_discounts d
        where d.org_id = ${orgId} and d.order_id in (select order_id from base_ord)
      ),
      disc_ord as (
        select o.* from base_ord o where o.order_id in (select distinct order_id from raw_od)
      ),
      line_sums as (
        select l.order_id,
          coalesce(sum(${lineGross}), 0) as gross,
          coalesce(sum(sized.qty) filter (where not g.gift), 0) as units,
          coalesce(sum(${lineGross}) filter (where g.gift), 0) as gift_gross,
          coalesce(sum(${saleDiscount}) filter (where g.gift), 0) as gift_discount
        from disc_ord o
        join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = o.order_id ${saleSize}
        left join gift_products gp on gp.id = l.product_id
        cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
        group by l.order_id
      ),
      edit_sums as (
        select e.order_id,
          coalesce(sum(${editPriceDifferenceShop}), 0)::bigint as edit_diff
        from disc_ord o
        join base.cm__order_edits e on e.org_id = ${orgId} and e.order_id = o.order_id
        where not o.manual_payment
        group by e.order_id
      ),
      ord as (
        select o.order_id, o.shipping_minor, o.tax_minor,
          ${orderGrossWithEdits} as gross,
          coalesce(ls.units, 0) as units,
          o.shop_total_minor, o.total_minor, o.shop_discount_minor, o.discount_minor,
          ${allocated(sql`coalesce(ls.gift_gross, 0)`, sql`coalesce(ls.gift_gross, 0)`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gift_gross,
          ${allocated(sql`coalesce(ls.gift_discount, 0)`, sql`coalesce(ls.gift_discount, 0)`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as gift_discount
        from disc_ord o
        left join line_sums ls on ls.order_id = o.order_id
        left join edit_sums es on es.order_id = o.order_id
      ),
      od as (
        select d.*, ${allocated(sql`d.amount_minor`, sql`d.cum_amount`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as shop_amount_minor,
          (case when d.order_amount = 0 then 0 else ${allocatedMinor(sql`d.amount_minor`, sql`d.cum_amount`, sql`o.gift_discount`, sql`d.order_amount`)} end)::bigint as gift_share
        from raw_od d
        join ord o on o.order_id = d.order_id
      )
      select coalesce(od.discount_code_id::text, 'code:' || upper(od.code)) as k,
        max(od.discount_code_id::text) as discount_id,
        max(od.code) as code,
        coalesce(max(dc.title), max(od.code)) as title,
        max(od.kind) as kind,
        coalesce(max(dc.method), 'manual') as method,
        count(distinct od.order_id)::int as orders,
        coalesce(sum(ord.units), 0)::int as units_sold,
        coalesce(sum(ord.gross), 0)::text as gross_sales, coalesce(sum(ord.gift_gross), 0)::text as gift_gross,
        coalesce(sum(od.shop_amount_minor), 0)::text as discounts, coalesce(sum(od.gift_share), 0)::text as gift_discount,
        coalesce(sum(ord.shipping_minor), 0)::text as shipping,
        coalesce(sum(ord.tax_minor), 0)::text as taxes
      from od
      join ord on ord.order_id = od.order_id
      left join base.cm__discount_codes dc on dc.org_id = od.org_id and dc.id = od.discount_code_id
      group by coalesce(od.discount_code_id::text, 'code:' || upper(od.code))`),
    rowsOf(db, sql`
      with ref as (
        select f.order_id, sum(f.amount_minor - f.shipping_minor - f.tax_minor) as returns,
          sum(f.shipping_minor) as shipping, sum(f.tax_minor) as taxes,
          coalesce(sum(f.qty_returned), 0) as qty_returned, sum(f.gift_returned) as gift_returned
        from ${refundsInShop(orgId, r)} f
        group by f.order_id
      )
      select coalesce(od.discount_code_id::text, 'code:' || upper(od.code)) as k,
        max(od.discount_code_id::text) as discount_id,
        max(od.code) as code,
        coalesce(max(dc.title), max(od.code)) as title,
        max(od.kind) as kind,
        coalesce(max(dc.method), 'manual') as method,
        coalesce(sum(ref.returns), 0)::text as returns,
        coalesce(sum(ref.shipping), 0)::text as shipping,
        coalesce(sum(ref.taxes), 0)::text as taxes,
        coalesce(sum(ref.qty_returned), 0)::int as qty_returned, coalesce(sum(ref.gift_returned), 0)::text as gift_returned
      from base.cm__order_discounts od
      join ref on ref.order_id = od.order_id
      left join base.cm__discount_codes dc on dc.org_id = od.org_id and dc.id = od.discount_code_id
      where od.org_id = ${orgId}
      group by coalesce(od.discount_code_id::text, 'code:' || upper(od.code))`),
    rowsOf(db, sql`
      with gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
      ord as (
        select o.id, o.manual_payment,
          coalesce(o.shop_shipping_minor, o.shipping_minor) as shipping_minor,
          coalesce(o.shop_tax_minor, o.tax_minor) as tax_minor,
          o.shop_total_minor, o.total_minor, o.shop_subtotal_minor, o.subtotal_minor,
          o.shop_discount_minor, o.discount_minor
        from base.cm__orders o
        where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}
          and exists (select 1 from base.cm__order_discounts od where od.org_id = ${orgId} and od.order_id = o.id)
      ),
      line_sums as (
        select l.order_id,
          coalesce(sum(${lineGross}), 0) as gross,
          coalesce(sum(${saleDiscount}), 0) as discount,
          coalesce(sum(sized.qty) filter (where not g.gift), 0) as units,
          coalesce(sum(${lineGross}) filter (where g.gift), 0) as gift_gross,
          coalesce(sum(${saleDiscount}) filter (where g.gift), 0) as gift_discount
        from ord o
        join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = o.id ${saleSize}
        left join gift_products gp on gp.id = l.product_id
        cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
        group by l.order_id
      ),
      edit_sums as (
        select e.order_id,
          coalesce(sum(${editPriceDifferenceShop}), 0)::bigint as edit_diff
        from ord o
        join base.cm__order_edits e on e.org_id = ${orgId} and e.order_id = o.id
        where not o.manual_payment
        group by e.order_id
      ),
      s as (
        select o.id, o.shipping_minor, o.tax_minor,
          ${orderGrossWithEdits} as gross,
          coalesce(ls.units, 0) as units,
          coalesce(o.shop_discount_minor, case when o.manual_payment then coalesce(ls.discount, 0) else o.discount_minor end) as discount_minor,
          ${allocated(sql`coalesce(ls.gift_gross, 0)`, sql`coalesce(ls.gift_gross, 0)`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gift_gross,
          ${allocated(sql`coalesce(ls.gift_discount, 0)`, sql`coalesce(ls.gift_discount, 0)`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as gift_discount
        from ord o
        left join line_sums ls on ls.order_id = o.id
        left join edit_sums es on es.order_id = o.id
      ),
      rf as (
        select f.amount_minor - f.shipping_minor - f.tax_minor as returns, f.shipping_minor, f.tax_minor, f.gift_returned, f.qty_returned
        from ${refundsInShop(orgId, r)} f
        where exists (select 1 from base.cm__order_discounts od where od.org_id = ${orgId} and od.order_id = f.order_id)
      )
      select
        (select count(*)::int from s) as orders,
        (select coalesce(sum(units), 0)::int from s) - (select coalesce(sum(qty_returned), 0)::int from rf) as units_sold,
        (select coalesce(sum(gross), 0)::text from s) as gross_sales,
        (select coalesce(sum(discount_minor), 0)::text from s) as discounts,
        (select coalesce(sum(gift_gross), 0)::text from s) as gift_gross,
        (select coalesce(sum(gift_discount), 0)::text from s) as gift_discount,
        (select coalesce(sum(returns), 0)::text from rf) as returns,
        (select coalesce(sum(gift_returned), 0)::text from rf) as gift_returned,
        ((select coalesce(sum(shipping_minor), 0) from s) - (select coalesce(sum(shipping_minor), 0) from rf))::text as shipping,
        ((select coalesce(sum(tax_minor), 0) from s) - (select coalesce(sum(tax_minor), 0) from rf))::text as taxes`),
    opts?.overall
      ? Promise.resolve(opts.overall)
      : salesOverTimeSemantic(db, orgId, { ...r, interval: "total" }, opts?.currency !== undefined ? { currency: opts.currency } : undefined),
  ]);

  type DiscountRow = {
    discount_id: string | null;
    code: string;
    title: string;
    kind: string;
    method: string;
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  };
  const map = new Map<string, DiscountRow>();
  for (const s of sold) {
    const k = String(s.k);
    map.set(k, {
      discount_id: (s.discount_id as string | null) ?? null,
      code: String(s.code),
      title: String(s.title),
      kind: String(s.kind),
      method: String(s.method),
      orders: n(s.orders),
      units_sold: n(s.units_sold),
      gross_sales: n(s.gross_sales) - n(s.gift_gross),
      discounts: n(s.discounts) - n(s.gift_discount),
      returns: 0,
      net_sales: 0,
      shipping: n(s.shipping),
      taxes: n(s.taxes),
      total_sales: 0,
    });
  }
  for (const x of returned) {
    const k = String(x.k);
    const cur = map.get(k) ?? {
      discount_id: (x.discount_id as string | null) ?? null,
      code: String(x.code),
      title: String(x.title),
      kind: String(x.kind),
      method: String(x.method),
      orders: 0, units_sold: 0, gross_sales: 0, discounts: 0, returns: 0, net_sales: 0, shipping: 0, taxes: 0, total_sales: 0,
    };
    cur.returns += n(x.returns) - n(x.gift_returned);
    cur.units_sold -= n(x.qty_returned);
    cur.shipping -= n(x.shipping);
    cur.taxes -= n(x.taxes);
    map.set(k, cur);
  }
  const rows = [...map.values()]
    .map((row) => {
      row.net_sales = row.gross_sales - row.discounts - row.returns;
      row.total_sales = row.net_sales + row.shipping + row.taxes;
      return row;
    })
    .sort((a, b) => b.discounts - a.discounts || b.orders - a.orders || a.code.localeCompare(b.code));

  const [distinctTotals] = distinctRows;
  const gross = n(distinctTotals.gross_sales) - n(distinctTotals.gift_gross);
  const discounts = n(distinctTotals.discounts) - n(distinctTotals.gift_discount);
  const returns = n(distinctTotals.returns) - n(distinctTotals.gift_returned);
  const shipping = n(distinctTotals.shipping);
  const taxes = n(distinctTotals.taxes);
  const netSales = gross - discounts - returns;
  const totals = {
    orders: n(distinctTotals.orders),
    units_sold: n(distinctTotals.units_sold),
    gross_sales: gross,
    discounts,
    returns,
    net_sales: netSales,
    shipping,
    taxes,
    total_sales: netSales + shipping + taxes,
  };
  return {
    report: "sales_by_discount" as const,
    money: "minor_units" as const,
    currency: overall.currency,
    ...r,
    columns: ["code", "title", "kind", "method", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
    rows,
    totals,
    // Each order's discount is split over its discounts, so the rows' discounts add up to the totals' even where an order stacked several; a row
    // that keeps a share the totals leave out shows here.
    reconciliation: {
      discounts: overall.totals.discounts,
      discounts_reconcile: overall.totals.discounts === totals.discounts,
      rows_discounts: rows.reduce((t, row) => t + row.discounts, 0),
      rows_reconcile: rows.reduce((t, row) => t + row.discounts, 0) === totals.discounts,
    },
  };
}

/** Raw order provenance fields extracted from `cm__orders` columns and `attributes` JSONB. */
export type RawOrderProvenance = {
  agentChannel: string | null;
  ucpProfile: string | null;
  acpAgent: string | null;
  salesChannel: string | null;
  provenance: string | null;
  hasDraft: boolean;
  hasSubscription: boolean;
  source: string | null;
};

/** Pure domain classifier: turns order provenance into a canonical channel name and channel_type. */
export function classifyOrderChannel(p: RawOrderProvenance): { channel: string; channel_type: ChannelType } {
  const clean = (v: string | null | undefined) => {
    const s = (v ?? "").trim();
    return s.length > 0 ? s : null;
  };

  const agentChannel = clean(p.agentChannel);
  if (agentChannel) return { channel: agentChannel, channel_type: "agent" };

  const ucpProfile = clean(p.ucpProfile);
  if (ucpProfile) {
    try {
      const host = new URL(ucpProfile).hostname.replace(/^www\./, "");
      if (host) return { channel: `UCP Agent (${host})`, channel_type: "agent" };
    } catch { /* fall through */ }
    return { channel: "UCP Agent", channel_type: "agent" };
  }

  const acpAgent = clean(p.acpAgent);
  if (acpAgent) return { channel: `ACP Agent (${acpAgent})`, channel_type: "agent" };

  const salesChannel = clean(p.salesChannel);
  if (salesChannel) {
    const low = salesChannel.toLowerCase();
    if (low === "ucp" || low === "ucp_agent") return { channel: "UCP Agent", channel_type: "agent" };
    if (low === "acp" || low === "acp_agent") return { channel: "ACP Agent", channel_type: "agent" };
    if (low.startsWith("agent:") || low.startsWith("agent ")) {
      const rest = salesChannel.replace(/^agent[:\s]+/i, "").trim();
      return { channel: rest ? `Agent (${rest})` : "Agent", channel_type: "agent" };
    }
    if (low.includes("agent")) return { channel: salesChannel, channel_type: "agent" };
    if (low === "online store" || low === "online_store" || low === "storefront" || low === "web") {
      return { channel: "Online Store", channel_type: "storefront" };
    }
    if (low === "draft orders" || low === "draft_orders" || low === "draft") {
      return { channel: "Draft Orders", channel_type: "draft" };
    }
    return { channel: salesChannel, channel_type: "custom" };
  }

  const prov = clean(p.provenance);
  if (prov) {
    const low = prov.toLowerCase();
    if (low.startsWith("agent:")) {
      const rest = prov.slice(6).trim();
      return { channel: rest || "Agent", channel_type: "agent" };
    }
    if (low === "ucp") return { channel: "UCP Agent", channel_type: "agent" };
    if (low === "acp") return { channel: "ACP Agent", channel_type: "agent" };
    return { channel: prov, channel_type: low.includes("agent") ? "agent" : "custom" };
  }

  if (p.hasDraft) return { channel: "Draft Orders", channel_type: "draft" };
  if (p.hasSubscription) return { channel: "Subscriptions", channel_type: "subscription" };
  if (p.source === "shopify") return { channel: "Shopify Import", channel_type: "import" };
  return { channel: "Online Store", channel_type: "storefront" };
}

const provenanceLateral = sql`left join lateral (
  select
    max(a->>'value') filter (where lower(a->>'key') in ('agent_channel', 'agent_name')) as agent_channel,
    max(a->>'value') filter (where lower(a->>'key') = 'ucp_agent_profile') as ucp_profile,
    max(a->>'value') filter (where lower(a->>'key') in ('acp_agent', 'acp_agent_id')) as acp_agent,
    max(a->>'value') filter (where lower(a->>'key') in ('sales_channel', 'channel', 'source_name')) as sales_channel,
    max(a->>'value') filter (where lower(a->>'key') in ('provenance', 'order_provenance')) as provenance
  from jsonb_array_elements(o.attributes) a
) prov on o.attributes is not null and jsonb_typeof(o.attributes) = 'array' and jsonb_array_length(o.attributes) > 0`;

/**
 * Sales by channel, including agent channels from order provenance (UCP, ACP, custom agent attributes),
 * Draft Orders, Subscriptions, Shopify Import, and Online Store. Reconciles 100% with sales over time.
 */
export async function salesByChannel(
  db: Db,
  orgId: string,
  r: Range,
  opts?: { overall?: OverallSalesSummary; skipReconciliation?: boolean; currency?: string | null },
) {
  const [sold, returned, overall] = await Promise.all([
    rowsOf(db, sql`
      with gift_products as (select id from base.cm__products where org_id = ${orgId} and is_gift_card),
      ord as (
        select o.id, o.attributes, o.draft_order_id, o.subscription_contract_id, o.source, o.manual_payment,
          o.shop_total_minor, o.total_minor, o.shop_subtotal_minor, o.subtotal_minor,
          o.shop_discount_minor, o.discount_minor, o.shop_shipping_minor, o.shipping_minor,
          o.shop_tax_minor, o.tax_minor
        from base.cm__orders o
        where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}
      ),
      line_sums as (
        select l.order_id,
          coalesce(sum(${lineGross}), 0) as gross,
          coalesce(sum(${saleDiscount}), 0) as discount,
          coalesce(sum(sized.qty) filter (where not g.gift), 0) as units,
          coalesce(sum(${lineGross}) filter (where g.gift), 0) as gift_gross,
          coalesce(sum(${saleDiscount}) filter (where g.gift), 0) as gift_discount
        from ord o
        join base.cm__order_lines l on l.org_id = ${orgId} and l.order_id = o.id ${saleSize}
        left join gift_products gp on gp.id = l.product_id
        cross join lateral (select coalesce(l.is_gift_card, gp.id is not null) as gift) g
        group by l.order_id
      ),
      edit_sums as (
        select e.order_id,
          coalesce(sum(${editPriceDifferenceShop}), 0)::bigint as edit_diff
        from ord o
        join base.cm__order_edits e on e.org_id = ${orgId} and e.order_id = o.id
        where not o.manual_payment
        group by e.order_id
      ),
      s as (
        select prov.agent_channel, prov.ucp_profile, prov.acp_agent, prov.sales_channel, prov.provenance,
          (o.draft_order_id is not null) as has_draft,
          (o.subscription_contract_id is not null) as has_sub,
          o.source,
          coalesce(o.shop_shipping_minor, o.shipping_minor) as shipping_minor,
          coalesce(o.shop_tax_minor, o.tax_minor) as tax_minor,
          ${orderGrossWithEdits} as gross,
          coalesce(ls.units, 0) as units,
          coalesce(o.shop_discount_minor, case when o.manual_payment then coalesce(ls.discount, 0) else o.discount_minor end) as discount_minor,
          ${allocated(sql`coalesce(ls.gift_gross, 0)`, sql`coalesce(ls.gift_gross, 0)`, sql`o.shop_subtotal_minor`, sql`o.subtotal_minor`)} as gift_gross,
          ${allocated(sql`coalesce(ls.gift_discount, 0)`, sql`coalesce(ls.gift_discount, 0)`, sql`o.shop_discount_minor`, sql`o.discount_minor`)} as gift_discount
        from ord o
        left join line_sums ls on ls.order_id = o.id
        left join edit_sums es on es.order_id = o.id
        ${provenanceLateral}
      )
      select agent_channel, ucp_profile, acp_agent, sales_channel, provenance, has_draft, has_sub, source,
        count(*)::int as orders, sum(units)::int as units, sum(gross)::text as gross,
        sum(discount_minor)::text as discounts, sum(shipping_minor)::text as shipping, sum(tax_minor)::text as taxes,
        sum(gift_gross)::text as gift_gross, sum(gift_discount)::text as gift_discount
      from s
      group by agent_channel, ucp_profile, acp_agent, sales_channel, provenance, has_draft, has_sub, source`),
    rowsOf(db, sql`
      with x as (
        select prov.agent_channel, prov.ucp_profile, prov.acp_agent, prov.sales_channel, prov.provenance,
          (o.draft_order_id is not null) as has_draft,
          (o.subscription_contract_id is not null) as has_sub,
          o.source,
          f.amount_minor, f.shipping_minor, f.tax_minor, f.gift_returned, f.qty_returned
        from ${refundsInShop(orgId, r)} f
        join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id
        ${provenanceLateral}
      )
      select agent_channel, ucp_profile, acp_agent, sales_channel, provenance, has_draft, has_sub, source,
        sum(amount_minor - shipping_minor - tax_minor)::text as returns,
        sum(shipping_minor)::text as shipping, sum(tax_minor)::text as taxes, sum(qty_returned)::int as qty_returned, sum(gift_returned)::text as gift_returned
      from x
      group by agent_channel, ucp_profile, acp_agent, sales_channel, provenance, has_draft, has_sub, source`),
    opts?.overall
      ? Promise.resolve(opts.overall)
      : opts?.skipReconciliation
        ? Promise.resolve(null)
        : salesOverTimeSemantic(db, orgId, { ...r, interval: "total" }, opts?.currency !== undefined ? { currency: opts.currency } : undefined),
  ]);

  type ChannelRow = {
    channel: string;
    channel_type: ChannelType;
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  };
  const byChannel = new Map<string, ChannelRow>();
  const keyOf = (r: Row) => classifyOrderChannel({
    agentChannel: (r.agent_channel as string | null) ?? null,
    ucpProfile: (r.ucp_profile as string | null) ?? null,
    acpAgent: (r.acp_agent as string | null) ?? null,
    salesChannel: (r.sales_channel as string | null) ?? null,
    provenance: (r.provenance as string | null) ?? null,
    hasDraft: Boolean(r.has_draft),
    hasSubscription: Boolean(r.has_sub),
    source: (r.source as string | null) ?? null,
  });
  const at = (c: { channel: string; channel_type: ChannelType }) => {
    const k = `${c.channel_type}:${c.channel}`;
    return byChannel.get(k) ?? byChannel.set(k, {
      channel: c.channel, channel_type: c.channel_type,
      orders: 0, units_sold: 0, gross_sales: 0, discounts: 0, returns: 0, net_sales: 0, shipping: 0, taxes: 0, total_sales: 0,
    }).get(k)!;
  };

  for (const s of sold) {
    const row = at(keyOf(s));
    row.orders += n(s.orders);
    row.units_sold += n(s.units);
    row.gross_sales += n(s.gross) - n(s.gift_gross);
    row.discounts += n(s.discounts) - n(s.gift_discount);
    row.shipping += n(s.shipping);
    row.taxes += n(s.taxes);
  }
  for (const x of returned) {
    const row = at(keyOf(x));
    row.returns += n(x.returns) - n(x.gift_returned);
    row.units_sold -= n(x.qty_returned);
    row.shipping -= n(x.shipping);
    row.taxes -= n(x.taxes);
  }

  const computed = [...byChannel.values()].map((row) => {
    row.net_sales = row.gross_sales - row.discounts - row.returns;
    row.total_sales = row.net_sales + row.shipping + row.taxes;
    return row;
  }).sort((a, b) => b.total_sales - a.total_sales || b.orders - a.orders || a.channel.localeCompare(b.channel));

  const totals = zeroBucket();
  for (const row of computed) {
    totals.orders += row.orders;
    totals.units_sold += row.units_sold;
    totals.gross_sales += row.gross_sales;
    totals.discounts += row.discounts;
    totals.returns += row.returns;
    totals.net_sales += row.net_sales;
    totals.shipping += row.shipping;
    totals.taxes += row.taxes;
    totals.total_sales += row.total_sales;
  }

  const rows = computed.map((row) => ({
    ...row,
    share: totals.total_sales > 0 ? Number((row.total_sales / totals.total_sales).toFixed(4)) : 0,
  }));

  const overallTotals = overall?.totals ?? null;
  return {
    report: "sales_by_channel" as const,
    money: "minor_units" as const,
    currency: overall?.currency ?? opts?.currency ?? null,
    ...r,
    columns: ["channel", "channel_type", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
    rows,
    totals,
    reconciliation: overallTotals
      ? {
          total_sales: overallTotals.total_sales,
          orders: overallTotals.orders,
          reconciles: overallTotals.total_sales === totals.total_sales && overallTotals.orders === totals.orders,
        }
      : null,
  };
}

/** Orders over time. `orders` is every recorded order on its creation date (the semantic layer's commerce_core/orders, cancelled ones included). */
export async function ordersOverTime(db: Db, orgId: string, r: Range) {
  const rows = await rowsOf(db, sql`
    with s as (select ${bucket(r, sql`o.placed_at`)} as b, (o.status = 'cancelled' or o.financial_status = 'voided') as cancelled, o.financial_status = 'paid' as paid,
        (select coalesce(sum(${saleQuantity}), 0) from base.cm__order_lines l where l.org_id = o.org_id and l.order_id = o.id) as units
      from base.cm__orders o where o.org_id = ${orgId} and ${within(r, sql`o.placed_at`)})
    select b, count(*)::int as orders, count(*) filter (where cancelled)::int as cancelled_orders, count(*) filter (where not cancelled)::int as active_orders,
      count(*) filter (where not cancelled and paid)::int as paid_orders,
      coalesce(sum(units) filter (where not cancelled), 0)::int as units_ordered from s group by b order by b`);
  const out = rows.map((x) => ({ date: String(x.b), orders: n(x.orders), cancelled_orders: n(x.cancelled_orders), active_orders: n(x.active_orders), paid_orders: n(x.paid_orders), units_ordered: n(x.units_ordered) }));
  const totals = out.reduce((t, x) => ({ orders: t.orders + x.orders, cancelled_orders: t.cancelled_orders + x.cancelled_orders, active_orders: t.active_orders + x.active_orders, paid_orders: t.paid_orders + x.paid_orders, units_ordered: t.units_ordered + x.units_ordered }),
    { orders: 0, cancelled_orders: 0, active_orders: 0, paid_orders: 0, units_ordered: 0 });
  const [ledger] = await rowsOf(db, sql`select count(*)::int as orders from base.cm__orders o where o.org_id = ${orgId} and ${within(r, sql`o.placed_at`)}`);
  return { report: "orders", ...r, columns: ["date", "orders", "cancelled_orders", "active_orders", "paid_orders", "units_ordered"], rows: out, totals, reconciliation: { order_ledger_orders: n(ledger.orders), reconciles: n(ledger.orders) === totals.orders } };
}

/** Orders over time with canonical `units_sold` (net of line-attributed returns in each bucket). */
export async function ordersOverTimeSemantic(db: Db, orgId: string, r: Range) {
  const base = await ordersOverTime(db, orgId, r);
  const returned = await rowsOf(db, sql`
    select ${bucket(r, sql`f.created_at`)} as b, coalesce(sum(rl.quantity), 0)::int as qty_returned
    from base.cm__refund_lines rl
    join base.cm__refunds f on f.org_id = rl.org_id and f.id = rl.refund_id and f.status = 'succeeded'
    join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id
    where rl.org_id = ${orgId} and ${SALE} and ${within(r, sql`f.created_at`)}
    group by 1`);
  const byDate = new Map(base.rows.map((row) => [row.date, { ...row, units_sold: row.units_ordered }]));
  for (const x of returned) {
    const date = String(x.b);
    const row = byDate.get(date) ?? { date, orders: 0, cancelled_orders: 0, active_orders: 0, paid_orders: 0, units_ordered: 0, units_sold: 0 };
    row.units_sold -= n(x.qty_returned);
    byDate.set(date, row);
  }
  const rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const unitsSold = rows.reduce((sum, row) => sum + row.units_sold, 0);
  return {
    report: "orders_over_time" as const,
    ...r,
    columns: ["date", "orders", "active_orders", "cancelled_orders", "paid_orders", "units_sold"],
    rows,
    totals: { ...base.totals, units_sold: unitsSold },
    reconciliation: base.reconciliation,
  };
}

/** Average order value: total_sales over the sales' orders, in minor units rounded half up. The same buckets and rules as the sales report. */
export async function averageOrderValue(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const sales = await salesOverTime(db, orgId, r, opts);
  return {
    report: "average_order_value", money: "minor_units" as const, currency: sales.currency, ...r,
    columns: ["date", "orders", "total_sales", "average_order_value"],
    rows: sales.rows.map((x) => ({ date: x.date, orders: x.orders, total_sales: x.total_sales, average_order_value: aovMinor(x.total_sales, x.orders) })),
    totals: { orders: sales.totals.orders, total_sales: sales.totals.total_sales, average_order_value: aovMinor(sales.totals.total_sales, sales.totals.orders) },
  };
}

/**
 * Returning-customer rate: of the identified customers who ordered in the bucket, the share who had ordered before or in it for the second time or more
 * (a customer's n-th sale, counted over all their sales, is what is looked at: n >= 2 makes them returning). A fraction between 0 and 1.
 */
export async function returningCustomerRate(db: Db, orgId: string, r: Range) {
  // Single pass: probe prior orders ONLY for customers who ordered inside `r` via EXISTS on
  // cm__orders_org_customer_placed_ix (org_id, customer_id, placed_at DESC), instead of scanning
  // the org's entire historical order table before `from`.
  const prior = r.from
    ? sql`select pc.customer_id
      from (select distinct customer_id from period_raw) pc
      where exists (
        select 1 from base.cm__orders o
        where o.org_id = ${orgId}
          and o.customer_id = pc.customer_id
          and ${SALE}
          and o.placed_at < ((${r.from}::timestamp at time zone ${r.timezone}) + interval '2 days')
          and (o.placed_at at time zone ${r.timezone}) < ${r.from}::timestamp
      )`
    : sql`select null::uuid as customer_id where false`;
  const combined = await rowsOf(db, sql`
    with period_raw as (
      select o.customer_id, o.placed_at, o.id, ${bucket(r, sql`o.placed_at`)} as b
      from base.cm__orders o
      where o.org_id = ${orgId} and o.customer_id is not null and ${SALE} and ${within(r, sql`o.placed_at`)}
    ),
    prior_custs as (${prior}),
    cust_period as (
      select p.b, p.customer_id,
        row_number() over (partition by p.customer_id order by p.placed_at, p.id) as rn_in_period,
        (pc.customer_id is not null) as had_prior
      from period_raw p
      left join prior_custs pc on pc.customer_id = p.customer_id
    ),
    by_bucket as (
      select b, customer_id, bool_or(had_prior or rn_in_period >= 2) as is_ret
      from cust_period
      group by b, customer_id
    ),
    by_total as (
      select customer_id, bool_or(had_prior or rn_in_period >= 2) as is_ret
      from cust_period
      group by customer_id
    )
    select false as is_total, b, count(*)::int as customers, count(*) filter (where is_ret)::int as returning_customers
    from by_bucket
    group by b
    union all
    select true as is_total, null::text as b, count(*)::int as customers, count(*) filter (where is_ret)::int as returning_customers
    from by_total
    order by is_total asc, b asc`);
  const bucketRows = combined.filter((x) => !x.is_total);
  const all = combined.find((x) => Boolean(x.is_total)) ?? { customers: 0, returning_customers: 0 };
  const out = bucketRows.map((x) => ({
    date: String(x.b),
    customers: n(x.customers),
    returning_customers: n(x.returning_customers),
    returning_customer_rate: n(x.customers) ? Number((n(x.returning_customers) / n(x.customers)).toFixed(4)) : null,
  }));
  return {
    report: "returning_customer_rate", ...r, columns: ["date", "customers", "returning_customers", "returning_customer_rate"], rows: out,
    totals: { customers: n(all.customers), returning_customers: n(all.returning_customers), returning_customer_rate: n(all.customers) ? Number((n(all.returning_customers) / n(all.customers)).toFixed(4)) : null },
  };
}

/**
 * Storefront and checkout sessions from `base.cm__events`, counted as distinct session-days per bucket in the requested timezone (matching
 * `@archway-ai/semantic-layer` `site_traffic/sessions`): the pixel's browser sessions plus the server's purchases the browser never reported
 * (an ad blocker, no pixel), a session seen by both counted once, and bot agents left out (collect/bot-sql.ts sessionEventSql).
 */
export async function sessionsOverTime(db: Db, orgId: string, r: Range) {
  const rows = await rowsOf(db, sql`
    with e as (
      select ${bucket(r, sql`occurred_at`)} as b,
        (occurred_at at time zone ${r.timezone})::date::text || '|' || session_id as session_day
      from base.cm__events ev
      where ev.org_id = ${orgId} and ${within(r, sql`occurred_at`)} and ${sessionEventSql("ev")}
    )
    select b, count(distinct session_day)::int as sessions from e group by b order by b`);
  const out = rows.map((x) => ({ date: String(x.b), sessions: n(x.sessions) }));
  const totalSessions = out.reduce((sum, x) => sum + x.sessions, 0);
  return {
    report: "sessions" as const,
    ...r,
    columns: ["date", "sessions"],
    rows: out,
    totals: { sessions: totalSessions },
  };
}

/** Inventory on hand (Shopify's total: sellable stock plus the unavailable states) and its value at the variant's price (no unit cost is kept), per variant and location. Bundles hold none: see their components. */
export async function inventoryOnHand(db: Db, orgId: string, filter: { locationId?: string }) {
  const rows = await rowsOf(db, sql`
    select v.id as variant_id, p.title as product_title, v.title as variant_title, v.sku, loc.id as location_id, loc.name as location, v.price_minor::text as price,
      t.on_hand, i.committed, i.reserved, (i.on_hand - i.committed - i.reserved) as available, i.incoming, (t.on_hand::bigint * v.price_minor)::text as inventory_value
    from base.cm__inventory_levels i
    join base.cm__variants v on v.org_id = i.org_id and v.id = i.variant_id
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id
    cross join lateral (select i.on_hand + i.damaged + i.quality_control + i.safety_stock + i.other_unavailable as on_hand) t
    where i.org_id = ${orgId} and ${filter.locationId ? sql`i.location_id = ${filter.locationId}` : sql`true`}
    order by p.title, v.position, loc.name, v.id`);
  const out = rows.map((x) => ({
    variant_id: x.variant_id as string,
    product_title: String(x.product_title),
    variant_title: String(x.variant_title),
    sku: (x.sku as string | null) ?? null,
    location_id: x.location_id as string,
    location: String(x.location),
    price: n(x.price),
    on_hand: n(x.on_hand),
    committed: n(x.committed),
    reserved: n(x.reserved),
    available: n(x.available),
    incoming: n(x.incoming),
    inventory_value: n(x.inventory_value),
  }));
  const totals = out.reduce((t, x) => ({ on_hand: t.on_hand + x.on_hand, committed: t.committed + x.committed, reserved: t.reserved + x.reserved, available: t.available + x.available, incoming: t.incoming + x.incoming, inventory_value: t.inventory_value + x.inventory_value }),
    { on_hand: 0, committed: 0, reserved: 0, available: 0, incoming: 0, inventory_value: 0 });
  const { currency } = await shopMeta(db, orgId);
  return { report: "inventory", money: "minor_units" as const, currency, value_basis: "on_hand x variant price", rows: out, totals };
}

/** Levels at or under their low-stock threshold, the emptiest first. */
export async function lowStock(db: Db, orgId: string) {
  const rows = await rowsOf(db, sql`
    select v.id as variant_id, p.id as product_id, p.title as product_title, v.title as variant_title, v.sku, loc.id as location_id, loc.name as location,
      (i.on_hand - i.committed - i.reserved) as available, i.low_stock_threshold as threshold, i.incoming
    from base.cm__inventory_levels i
    join base.cm__variants v on v.org_id = i.org_id and v.id = i.variant_id
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id
    where i.org_id = ${orgId} and i.low_stock_threshold is not null and i.on_hand - i.committed - i.reserved <= i.low_stock_threshold
    order by (i.on_hand - i.committed - i.reserved), p.title, v.id`);
  return {
    report: "low_stock",
    rows: rows.map((x) => ({
      variant_id: x.variant_id as string,
      // The operator MCP's briefing reads the product from here (commerce_products_get).
      product_id: x.product_id as string,
      product_title: String(x.product_title),
      variant_title: String(x.variant_title),
      sku: (x.sku as string | null) ?? null,
      location_id: x.location_id as string,
      location: String(x.location),
      available: n(x.available),
      threshold: n(x.threshold),
      incoming: n(x.incoming),
    })),
  };
}

export const qualifyingSale = sql`${SALE} and o.shopify_history ->> 'test' is distinct from 'true'`;

const basisPoints = (part: bigint, whole: bigint) =>
  whole > 0n ? minorAsNumber(shareMinor(part, 10000n, whole)) : 0;

function cohortTotals(customers: number, first: bigint, total: bigint) {
  return {
    customers,
    firstOrderRevenueMinor: minorAsNumber(first),
    totalRevenueMinor: minorAsNumber(total),
    ltvMinor: customers ? minorAsNumber(shareMinor(total, 1n, BigInt(customers))) : 0,
  };
}

export async function customerCohorts(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const currency = opts?.currency !== undefined ? opts.currency : (await shopMeta(db, orgId)).currency;
  const rows = await rowsOf(db, sql`
    with ranked as (
      select o.id, o.placed_at, coalesce(o.customer_id::text, lower(o.email)) as customer,
        first_value(o.placed_at) over history as acquired, row_number() over history as purchase
      from base.cm__orders o where o.org_id = ${orgId} and ${qualifyingSale}
        and (o.customer_id is not null or nullif(o.email, '') is not null)
        and ${r.to ? within({ ...r, from: null }, sql`o.placed_at`) : sql`o.placed_at <= now()`}
      window history as (partition by coalesce(o.customer_id::text, lower(o.email)) order by o.placed_at, o.id)
    ), monthly as (
      select date_trunc('month', h.acquired at time zone ${r.timezone}) as cohort,
        date_trunc('month', h.placed_at at time zone ${r.timezone}) as activity,
        count(distinct h.customer)::int as active, count(*)::int as orders,
        sum(s.revenue) filter (where h.purchase = 1) as first_revenue,
        sum(s.gift) filter (where h.purchase = 1) as first_gift, sum(s.revenue) as revenue, sum(s.gift) as gift
      from ranked h join base.cm__orders o on o.org_id = ${orgId} and o.id = h.id
      cross join lateral (select coalesce(o.shop_total_minor, o.total_minor) as revenue, ${giftCardSoldOf} as gift) s
      where ${within(r, sql`h.acquired`)}
      group by 1, 2
    ), cohorts as (
      select cohort, max(active) filter (where activity = cohort) as customers,
        sum(first_revenue) as first_revenue, sum(first_gift) as first_gift,
        sum(revenue) as total_revenue, sum(gift) as total_gift
      from monthly group by cohort
    )
    select to_char(c.cohort, 'YYYY-MM') as month, c.customers, c.first_revenue, c.first_gift, c.total_revenue, c.total_gift,
      i as period, m.active, m.orders, m.revenue, m.gift
    from cohorts c cross join generate_series(0, 12) i
    left join monthly m on m.cohort = c.cohort and m.activity = c.cohort + make_interval(months => i)
    where c.cohort + make_interval(months => i) <= coalesce(${r.to}::timestamp, now() at time zone ${r.timezone})
    order by c.cohort, i`);
  type Period = { monthOffset: number; activeCustomers: number; orders: number; revenueMinor: number; retentionBps: number };
  const cohorts: (ReturnType<typeof cohortTotals> & { cohortMonth: string; periods: Period[] })[] = [];
  const first: bigint[] = [], total: bigint[] = [];
  let customers = 0;
  for (const row of rows) {
    const cohortMonth = String(row.month);
    let cohort = cohorts.at(-1);
    if (!cohort || cohort.cohortMonth !== cohortMonth) {
      const initial = subtractMinor(BigInt(String(row.first_revenue)), BigInt(String(row.first_gift)));
      const cumulative = subtractMinor(BigInt(String(row.total_revenue)), BigInt(String(row.total_gift)));
      cohort = { cohortMonth, ...cohortTotals(n(row.customers), initial, cumulative), periods: [] };
      cohorts.push(cohort);
      customers += cohort.customers;
      first.push(initial);
      total.push(cumulative);
    }
    cohort.periods.push({
      monthOffset: n(row.period), activeCustomers: n(row.active), orders: n(row.orders),
      revenueMinor: minorAsNumber(subtractMinor(BigInt(String(row.revenue ?? 0)), BigInt(String(row.gift ?? 0)))),
      retentionBps: basisPoints(BigInt(n(row.active)), BigInt(cohort.customers)),
    });
  }
  return {
    report: "customer_cohorts", ...r, interval: "month", currency, money: "minor_units",
    cohorts, totals: cohortTotals(customers, sumMinor(first), sumMinor(total)),
  };
}

function liabilityTotals(row: Row) {
  const grossSales = BigInt(String(row.gross_sales));
  const taxable = BigInt(String(row.taxable_sales));
  const unclassified = BigInt(String(row.unclassified_sales ?? 0));
  const hasMixedHistorical = Boolean(row.has_mixed_historical) || unclassified !== 0n;
  const gross = BigInt(String(row.gross));
  const refunded = subtractMinor(BigInt(String(row.refunded)), BigInt(String(row.edit_tax)));
  const net = subtractMinor(gross, refunded);
  return {
    currency: String(row.currency), orderCount: n(row.orders),
    grossSalesMinor: minorAsNumber(grossSales),
    taxableSalesMinor: minorAsNumber(taxable),
    unclassifiedSalesMinor: unclassified.toString(),
    basisSource: hasMixedHistorical ? "mixed_historical" as const : "recorded" as const,
    shippingTaxMinor: minorAsNumber(String(row.shipping_tax)),
    grossTaxMinor: minorAsNumber(gross), refundedTaxMinor: minorAsNumber(refunded),
    netTaxLiabilityMinor: minorAsNumber(net), effectiveRateBps: basisPoints(net, taxable),
  };
}

export async function taxLiability(db: Db, orgId: string, r: Range) {
  const amounts = await rowsOf(db, sql`
    with refund_rows as (
      select
        f.id,
        f.order_id,
        coalesce(
          rp.request_id::text,
          case when f.gift_transaction_id is not null and gpt.provider_event_id is not null then gpt.provider_event_id else f.id::text end
        ) as group_key,
        f.amount_minor::bigint as amount_minor,
        f.shipping_minor::bigint as shipping_minor,
        f.tax_minor::bigint as tax_minor,
        f.duty_minor::bigint as duty_minor,
        f.import_tax_minor::bigint as import_tax_minor,
        f.customs_fee_minor::bigint as customs_fee_minor
      from base.cm__refunds f
      left join base.cm__payment_transactions gpt
        on gpt.org_id = f.org_id and gpt.id = f.gift_transaction_id
        and gpt.kind = 'refund' and gpt.provider in ('gift_card', 'store_credit')
      left join lateral (
        select p.request_id
        from base.cm__refund_plans p
        where p.org_id = f.org_id and p.order_id = f.order_id
          and (
            p.request_id = f.id
            or (gpt.provider_event_id is not null and p.request_id::text = gpt.provider_event_id)
            or (
              jsonb_typeof(p.result -> 'allocation') = 'array'
              and exists (
                select 1 from jsonb_array_elements(p.result -> 'allocation') a
                where a ->> 'refundId' = f.id::text
              )
            )
          )
        limit 1
      ) rp on true
      where f.org_id = ${orgId} and f.status = 'succeeded' and ${within(r, sql`f.created_at`)}
    ), refund_groups as (
      select
        rr.order_id,
        rr.group_key,
        array_agg(rr.id) as refund_ids,
        sum(rr.amount_minor)::bigint as amount_minor,
        sum(rr.shipping_minor)::bigint as shipping_minor,
        sum(rr.tax_minor)::bigint as tax_minor,
        sum(rr.duty_minor)::bigint as duty_minor,
        sum(rr.import_tax_minor)::bigint as import_tax_minor,
        sum(rr.customs_fee_minor)::bigint as customs_fee_minor
      from refund_rows rr
      group by rr.order_id, rr.group_key
    ), refund_events as (
      select
        f.order_id,
        ${taxLiabilityRefundTaxableSales} as taxable_sales,
        ${taxLiabilityRefundUnclassifiedSales} as unclassified_sales,
        f.tax_minor::bigint as refunded
      from refund_groups f
      join base.cm__orders o on o.org_id = ${orgId} and o.id = f.order_id
      left join lateral (
        select
          count(*)::int as line_count,
          coalesce(bool_or(l.tax_minor > 0 or l.tax_recovery_state = 'known'), false) as line_tax_known
        from base.cm__order_lines l
        where l.org_id = o.org_id and l.order_id = o.id
          and l.added_by_edit_id is null and l.added_by_return_id is null
      ) olo on true
      left join lateral (
        select
          count(*)::int as line_count,
          coalesce(sum(rl.tax_minor), 0)::bigint as line_tax_sum,
          coalesce(sum(rl.amount_minor) filter (
            where rl.tax_minor > 0 or coalesce(l.edited_tax_minor, l.tax_minor, 0) > 0 or coalesce(l.tax_minor, 0) > 0
          ), 0)::bigint as recorded_taxable_line_amount,
          coalesce(sum(rl.amount_minor) filter (
            where rl.tax_minor = 0 and coalesce(l.edited_tax_minor, l.tax_minor, 0) = 0 and coalesce(l.tax_minor, 0) = 0
              and l.tax_recovery_state is distinct from 'known'
              and not coalesce(l.is_gift_card, false)
          ), 0)::bigint as unclassified_line_amount
        from base.cm__refund_lines rl
        left join base.cm__order_lines l on l.org_id = rl.org_id and l.id = rl.order_line_id
        where rl.org_id = ${orgId} and rl.order_id = f.order_id and rl.refund_id = any(f.refund_ids)
      ) rls on true
    ), events as (
      select o.id as order_id, 1 as orders,
        ${taxLiabilityOrderGrossSales} as gross_sales,
        ${taxLiabilityOrderTaxableSales} as taxable_sales,
        ${taxLiabilityOrderUnclassifiedSales} as unclassified_sales,
        coalesce(o.shipping_tax_minor, 0)::bigint as shipping_tax, o.tax_minor::bigint as gross, 0::bigint as refunded, 0::bigint as edit_tax
      from base.cm__orders o
      left join lateral (
        select
          count(*)::int as line_count,
          coalesce(sum(l.tax_minor), 0)::bigint as line_tax_sum,
          coalesce(bool_or(l.tax_minor > 0 or l.tax_recovery_state = 'known'), false) as line_tax_known,
          coalesce(sum(${taxLiabilityPlacedLineNet}) filter (where l.tax_minor > 0), 0)::bigint as taxed_line_sales,
          coalesce(sum(${taxLiabilityPlacedLineNet}) filter (
            where l.tax_minor = 0 and l.tax_recovery_state is distinct from 'known' and not coalesce(l.is_gift_card, false)
          ), 0)::bigint as unclassified_line_sales
        from base.cm__order_lines l
        where l.org_id = o.org_id and l.order_id = o.id
          and l.added_by_edit_id is null and l.added_by_return_id is null
      ) ol on true
      where o.org_id = ${orgId} and ${within(r, sql`o.placed_at`)}
      union all
      select re.order_id, 0, 0::bigint, re.taxable_sales, re.unclassified_sales, 0::bigint, 0::bigint, re.refunded, 0::bigint
      from refund_events re
      where re.refunded <> 0 or re.taxable_sales <> 0 or re.unclassified_sales <> 0
      union all
      select e.order_id, 0, 0::bigint,
        ${taxLiabilityEditTaxableSales},
        ${taxLiabilityEditUnclassifiedSales},
        0::bigint, 0::bigint, 0::bigint, e.tax_difference_minor::bigint
      from base.cm__order_edits e
      join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
      left join lateral (
        select
          count(*)::int as line_count,
          coalesce(bool_or(l.tax_minor > 0 or l.tax_recovery_state = 'known'), false) as line_tax_known
        from base.cm__order_lines l
        where l.org_id = o.org_id and l.order_id = o.id
          and l.added_by_edit_id is null and l.added_by_return_id is null
      ) olo on true
      left join lateral (
        select
          count(*) filter (where c ? 'grossMinor' and c ? 'taxChangeMinor')::int as recorded_count,
          coalesce(sum((c ->> 'taxChangeMinor')::bigint) filter (where c ? 'grossMinor' and c ? 'taxChangeMinor'), 0)::bigint as change_tax_sum,
          coalesce(sum(${taxLiabilityEditChangeNet}) filter (
            where c ? 'grossMinor' and c ? 'taxChangeMinor' and (c ->> 'taxChangeMinor')::bigint <> 0
          ), 0)::bigint as taxed_change_net
        from jsonb_array_elements(e.changes) c
      ) ed on true
      where e.org_id = ${orgId}
        and (e.tax_difference_minor <> 0 or exists (
          select 1 from jsonb_array_elements(e.changes) c
          where c ? 'taxChangeMinor' and (c ->> 'taxChangeMinor')::bigint <> 0
        ))
        and ${within(r, sql`e.created_at`)}
    ), jurisdictions as (
      select ev.*, o.currency, o.taxes_included, coalesce(o.tax_provider, 'UNSPECIFIED') as provider,
        coalesce(upper(nullif(trim(a.address ->> 'countryCode'), '')), 'UNSPECIFIED') as country,
        coalesce(upper(nullif(trim(a.address ->> 'provinceCode'), '')), 'UNSPECIFIED') as province
      from events ev join base.cm__orders o on o.org_id = ${orgId} and o.id = ev.order_id
      cross join lateral (select case when nullif(trim(o.shipping_address ->> 'countryCode'), '') is null
        then o.billing_address else o.shipping_address end as address) a
      where ${qualifyingSale}
    )
    select currency, country, province, provider, taxes_included, grouping(country) as summary,
      sum(orders) as orders, sum(gross_sales) as gross_sales, sum(taxable_sales) as taxable_sales,
      sum(unclassified_sales) as unclassified_sales, bool_or(unclassified_sales <> 0) as has_mixed_historical,
      sum(shipping_tax) as shipping_tax, sum(gross) as gross, sum(refunded) as refunded, sum(edit_tax) as edit_tax
    from jurisdictions group by grouping sets ((currency, country, province, provider, taxes_included), (currency))
    order by currency, country, province, provider, taxes_included`);
  const rows = amounts.filter((x) => !x.summary).map((x) => ({
    countryCode: String(x.country), provinceCode: String(x.province), taxProvider: String(x.provider),
    taxesIncluded: Boolean(x.taxes_included), ...liabilityTotals(x),
  }));
  const totals = amounts.filter((x) => x.summary).map(liabilityTotals);
  const basisSource = totals.some((t) => t.basisSource === "mixed_historical") ? "mixed_historical" as const : "recorded" as const;
  const unclassifiedSalesMinor = totals.length > 1
    ? null
    : totals.length === 1
      ? totals[0].unclassifiedSalesMinor
      : "0";
  return {
    report: "tax_liability", ...r, money: "minor_units",
    basisSource,
    unclassifiedSalesMinor,
    note: "Grouped by ship-to country and state/province, using billing when ship-to is unavailable. Taxable sales include recorded taxed lines and shipping, net of taxable refunds and signed order edits. Historical orders without persisted line-level tax (including line-less historical orders) are tracked separately in unclassifiedSalesMinor rather than inferred from current catalog settings. Refunded tax includes signed order edit adjustments.",
    rows,
    totals,
  };
}

// ---- Analytics depth: conversion funnel, COGS profit and margin, inventory sell-through ----

/** `part` as basis points of `whole`, half-up, or null when there is nothing to divide by (a zero stage is no rate, never 0 or Infinity). */
export function rateBps(part: number, whole: number): number | null {
  return whole > 0 ? Math.floor((part * 20000 + whole) / (whole * 2)) : null;
}

const FUNNEL_STAGES = [
  { key: "sessions", label: "Sessions" },
  { key: "added_to_cart", label: "Added to cart" },
  { key: "reached_checkout", label: "Reached checkout" },
  { key: "completed_orders", label: "Completed purchase" },
] as const;

type FunnelCounts = { sessions: number; added_to_cart: number; reached_checkout: number; completed_orders: number };

function funnelRates(c: FunnelCounts) {
  return {
    add_to_cart_bps: rateBps(c.added_to_cart, c.sessions),
    cart_to_checkout_bps: rateBps(c.reached_checkout, c.added_to_cart),
    checkout_to_purchase_bps: rateBps(c.completed_orders, c.reached_checkout),
    conversion_bps: rateBps(c.completed_orders, c.sessions),
  };
}

/**
 * Conversion funnel: sessions, sessions that added to cart, sessions that reached checkout (distinct bot-filtered browser session-days from
 * `cm__events`, the same session rule as the sessions report), then completed orders (sales dated by `placed_at`, test orders left out).
 * Stage rates are basis points of the previous stage and null when that stage is 0. Orders the pixel never saw (blocked browser) can make the last
 * stage exceed the one before it; the rate then shows above 10000 rather than being clamped.
 */
export async function conversionFunnel(db: Db, orgId: string, r: Range) {
  const seen = await rowsOf(db, sql`
    with e as (
      select ${bucket(r, sql`occurred_at`)} as b, ev.name,
        (occurred_at at time zone ${r.timezone})::date::text || '|' || session_id as session_day
      from base.cm__events ev
      where ev.org_id = ${orgId} and ${within(r, sql`occurred_at`)} and ${sessionEventSql("ev")}
    )
    select b, count(distinct session_day)::int as sessions,
      count(distinct session_day) filter (where name = 'product_added_to_cart')::int as added_to_cart,
      count(distinct session_day) filter (where name = 'checkout_started')::int as reached_checkout
    from e group by b`);
  const placed = await rowsOf(db, sql`
    select ${bucket(r, sql`o.placed_at`)} as b, count(*)::int as completed_orders
    from base.cm__orders o where o.org_id = ${orgId} and ${qualifyingSale} and ${within(r, sql`o.placed_at`)} group by b`);
  const byBucket = new Map<string, FunnelCounts>();
  const at = (b: string) => byBucket.get(b) ?? byBucket.set(b, { sessions: 0, added_to_cart: 0, reached_checkout: 0, completed_orders: 0 }).get(b)!;
  for (const x of seen) Object.assign(at(String(x.b)), { sessions: n(x.sessions), added_to_cart: n(x.added_to_cart), reached_checkout: n(x.reached_checkout) });
  for (const x of placed) at(String(x.b)).completed_orders = n(x.completed_orders);
  const rows = [...byBucket].sort(([a], [b]) => a.localeCompare(b)).map(([date, c]) => ({ date, ...c, ...funnelRates(c) }));
  const totals: FunnelCounts = { sessions: 0, added_to_cart: 0, reached_checkout: 0, completed_orders: 0 };
  for (const x of rows) for (const k of Object.keys(totals) as (keyof FunnelCounts)[]) totals[k] += x[k];
  const stages = FUNNEL_STAGES.map((s, i) => {
    const count = totals[s.key];
    const previous = i === 0 ? null : totals[FUNNEL_STAGES[i - 1].key];
    const stageRate = previous === null ? null : rateBps(count, previous);
    return {
      stage: s.key, label: s.label, count,
      rate_from_previous_bps: stageRate,
      drop_off_bps: stageRate === null ? null : Math.max(0, 10000 - stageRate),
      rate_from_sessions_bps: rateBps(count, totals.sessions),
    };
  });
  return {
    report: "conversion_funnel" as const,
    ...r,
    columns: ["date", "sessions", "added_to_cart", "reached_checkout", "completed_orders", "add_to_cart_bps", "cart_to_checkout_bps", "checkout_to_purchase_bps", "conversion_bps"],
    stages,
    rows,
    totals: { ...totals, ...funnelRates(totals) },
  };
}

/**
 * Profit by product: net sales (the sales-by-product figures, so it reconciles with the sales reports) against the cost of goods sold, which is
 * the variant's `cost_minor` times the units sold on the period's sales (an order's own sale quantity; returned units are not netted back, since a
 * returned item is not always restocked). A product with a unit sold on a variant that has no cost is `cost_recorded: false`: its COGS, gross profit
 * and margin are null, never 0, so a missing cost cannot pass as a 100% margin. Totals count only products with a recorded cost in profit and margin.
 * Cost is the variant's cost now (the catalog keeps no cost history).
 */
export async function profitByProduct(db: Db, orgId: string, r: Range, opts?: { currency?: string | null }) {
  const sales = await salesByProduct(db, orgId, r, "product", opts);
  const costs = await rowsOf(db, sql`
    select l.product_id::text as id,
      coalesce(sum(sized.qty) filter (where v.cost_minor is not null), 0)::int as units_costed,
      coalesce(sum(sized.qty) filter (where v.cost_minor is null), 0)::int as units_uncosted,
      coalesce(sum(${unitsCost}) filter (where v.cost_minor is not null), 0)::text as cost
    from base.cm__orders o
    join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id ${saleSize}
    left join base.cm__variants v on v.org_id = l.org_id and v.id = l.variant_id
    cross join lateral (select ${giftCardLine} as gift) g
    where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)} and sized.qty > 0 and not g.gift
    group by l.product_id`);
  const costOf = new Map(costs.map((c) => [c.id === null ? "" : String(c.id), c]));
  const rows = sales.rows.map((p) => {
    const c = costOf.get(p.product_id ?? "");
    const costed = n(c?.units_costed), uncosted = n(c?.units_uncosted);
    const recorded = uncosted === 0;
    const cost = costed > 0 ? n(c?.cost) : null;
    const cogs = recorded ? (cost ?? 0) : null;
    const profit = cogs === null ? null : p.net_sales - cogs;
    return {
      product_id: p.product_id, product_title: p.product_title, units_sold: p.units_sold, net_sales: p.net_sales,
      units_costed: costed, units_uncosted: uncosted, cost_recorded: recorded, cost_minor: cost, cogs,
      gross_profit: profit, gross_margin_bps: profit === null ? null : rateBps(profit, p.net_sales),
    };
  }).sort((a, b) => (b.gross_profit ?? Number.NEGATIVE_INFINITY) - (a.gross_profit ?? Number.NEGATIVE_INFINITY) || b.net_sales - a.net_sales);
  const costedRows = rows.filter((x) => x.cost_recorded);
  const sum = (xs: typeof rows, f: (x: (typeof rows)[number]) => number) => xs.reduce((t, x) => t + f(x), 0);
  const costedNet = sum(costedRows, (x) => x.net_sales);
  const cogs = sum(costedRows, (x) => x.cogs ?? 0);
  const profit = costedNet - cogs;
  const netSales = sum(rows, (x) => x.net_sales);
  return {
    report: "profit_by_product" as const,
    money: "minor_units" as const,
    currency: sales.currency,
    from: r.from, to: r.to, interval: r.interval, timezone: r.timezone,
    columns: ["product_title", "units_sold", "net_sales", "cost_recorded", "cogs", "gross_profit", "gross_margin_bps"],
    rows,
    totals: {
      units_sold: sum(rows, (x) => x.units_sold), net_sales: netSales, costed_net_sales: costedNet,
      uncosted_net_sales: netSales - costedNet, uncosted_products: rows.length - costedRows.length,
      cogs, gross_profit: profit, gross_margin_bps: rateBps(profit, costedNet),
    },
    reconciliation: {
      net_sales: sales.totals.net_sales,
      sales_report_net_sales: sales.totals.gross_sales - sales.totals.discounts - sales.totals.returns,
      reconciles: netSales === sales.totals.gross_sales - sales.totals.discounts - sales.totals.returns,
    },
  };
}

export const todayIn = (timezone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
export const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/**
 * Inventory sell-through per variant: units sold in the period (sales-by-variant units, net of returns), the stock available now across locations
 * (`ending_inventory`, on hand less committed and reserved, never below 0), and the stock the period started with, taken as ending plus sold (the
 * catalog keeps no stock history, so receipts inside the period are not separated out). sell_through = sold / (sold + ending); days remaining =
 * ending stock at the period's sales pace, null when nothing sold. The window is `from`..`to`, default the 30 days ending today in the shop's zone.
 */
export async function inventorySellThrough(db: Db, orgId: string, range: Range, opts?: { currency?: string | null }) {
  const to = range.to ?? todayIn(range.timezone);
  const from = range.from ?? new Date((dayNumber(to) - 29) * 86_400_000).toISOString().slice(0, 10);
  const r: Range = { ...range, from, to, interval: "total" };
  const days = dayNumber(to) - dayNumber(from) + 1;
  const sold = await salesByProduct(db, orgId, r, "variant", opts);
  const stock = await rowsOf(db, sql`
    select v.id::text as variant_id, p.title as product_title, v.title as variant_title, v.sku,
      sum(i.on_hand + i.damaged + i.quality_control + i.safety_stock + i.other_unavailable)::int as on_hand,
      sum(greatest(i.on_hand - i.committed - i.reserved, 0))::int as available
    from base.cm__inventory_levels i
    join base.cm__variants v on v.org_id = i.org_id and v.id = i.variant_id
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    where i.org_id = ${orgId}
    group by v.id, p.title, v.title, v.sku, v.position order by p.title, v.position, v.id`);
  const unitsOf = new Map(sold.rows.filter((x) => x.variant_id).map((x) => [x.variant_id as string, x.units_sold]));
  const rows = stock.map((s) => {
    const units = Math.max(0, unitsOf.get(String(s.variant_id)) ?? 0);
    const ending = n(s.available);
    const pace = units / days;
    return {
      variant_id: String(s.variant_id), product_title: String(s.product_title), variant_title: String(s.variant_title), sku: (s.sku as string | null) ?? null,
      starting_inventory: ending + units, units_sold: units, ending_inventory: ending, on_hand: n(s.on_hand),
      sell_through_bps: rateBps(units, units + ending),
      avg_daily_units: Math.round(pace * 100) / 100,
      days_of_inventory_remaining: units > 0 ? Math.round((ending / pace) * 10) / 10 : null,
    };
  });
  const tracked = new Set(rows.map((x) => x.variant_id));
  const untracked = sold.rows.filter((x) => !x.variant_id || !tracked.has(x.variant_id)).reduce((t, x) => t + Math.max(0, x.units_sold), 0);
  const total = rows.reduce((t, x) => ({ units: t.units + x.units_sold, ending: t.ending + x.ending_inventory, on_hand: t.on_hand + x.on_hand }), { units: 0, ending: 0, on_hand: 0 });
  const pace = total.units / days;
  return {
    report: "inventory_sell_through" as const,
    from, to, days, timezone: range.timezone,
    columns: ["product_title", "variant_title", "sku", "starting_inventory", "units_sold", "ending_inventory", "sell_through_bps", "avg_daily_units", "days_of_inventory_remaining"],
    rows,
    totals: {
      starting_inventory: total.ending + total.units, units_sold: total.units, ending_inventory: total.ending, on_hand: total.on_hand,
      sell_through_bps: rateBps(total.units, total.units + total.ending),
      avg_daily_units: Math.round(pace * 100) / 100,
      days_of_inventory_remaining: total.units > 0 ? Math.round((total.ending / pace) * 10) / 10 : null,
      units_sold_without_stock_level: untracked,
    },
  };
}
