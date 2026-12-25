// Custom reports: a declarative spec (dataset, dimensions, metrics, filters, date preset, sort, limit) compiled to one SQL statement.
//
// Nothing a caller sends is ever written into the SQL text. Dimension, metric, filter field and sort names are looked up in the allowlists below
// and only the allowlisted fragment (a constant of this file) is used; every filter value, the time zone, the dates and the limit are bound
// parameters. A name that is not in the allowlist is a 400 before any query is built, so there is no path from a spec to arbitrary SQL.
//
// The money rules are the built-in reports' (reports.ts): a sale is a non-cancelled, non-voided order dated by `placed_at`; gift card lines are no
// sale; amounts are in the shop's currency (market orders use their frozen shop amounts). Two differences, kept deliberately simple:
//   * returns are dated with the order they refund (a built-in report dates them with the refund), so a period's returns are those of its orders;
//   * gross_profit is the net sales of the lines whose variant has a cost (after discounts and returns) less the cost of the units sold on them (cost
//     now, no history; returned units are not netted back), as in the profit-by-product report. A line with no cost adds no profit and no cost, so
//     it cannot pass as a 100% margin, and a row with no costed line has gross_profit null.
// Order datasets (sales, orders) are one row per order; products is one row per sold line, so it offers only line-additive metrics.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { WriteError, assertKnownKeys, object } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { lineGrossShop, lineProfit, orderDiscounts, orderGross, orderRate, orderShippingNet, orderTaxNet, refundReturns, stockValue } from "../money/report-sql.ts";
import { formatMinorDecimal } from "./catalog.ts";
import { toCsv } from "../importer/csv.ts";
import {
  SALE, editedLines, giftCardLine, giftColumns, orderSale, parseDay, parseTimezone, refundsInShop, rowsOf, saleDiscount, saleSize, shopMeta, todayIn, dayNumber, within,
} from "./reports.ts";
import type { Range } from "./reports.ts";

export const CUSTOM_DATASETS = ["sales", "orders", "products", "inventory"] as const;
export type CustomDataset = (typeof CUSTOM_DATASETS)[number];
export const DATE_PRESETS = ["today", "yesterday", "last_7_days", "last_30_days", "last_90_days", "this_month", "last_month", "year_to_date", "all_time", "custom"] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];
export const FILTER_OPS = ["eq", "neq", "in", "gte", "lte"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export const MAX_DIMENSIONS = 3;
export const MAX_METRICS = 12;
export const MAX_FILTERS = 10;
export const MAX_IN_VALUES = 50;
export const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 100;

export type CustomFilter = { field: string; op: FilterOp; value: string | string[] };
export type CustomSpec = {
  dimensions: string[];
  metrics: string[];
  filters: CustomFilter[];
  dateRange: { preset: DatePreset; from?: string; to?: string };
  timezone?: string;
  sortBy?: string;
  sortDir: "asc" | "desc";
  limit: number;
};

type DimKind = "time" | "text";
type Dim = { label: string; kind: DimKind; expr: (tz: string) => SQL };
type Metric = { label: string; kind: "count" | "money"; expr: SQL };
type Source = { dims: Record<string, Dim>; metrics: Record<string, Metric>; dated: boolean; base: (orgId: string, r: Range, cols: SQL) => SQL };

/** The columns an order's (or line's) row is aggregated from; every name a column of the `s` CTE, prefixed so no output name can collide with it. */
const col = (name: string): SQL => sql.raw(name);
const trunc = (unit: "day" | "week" | "month", ts: SQL) => (tz: string): SQL => sql`(date_trunc(${sql.raw(`'${unit}'`)}, ${ts} at time zone ${tz}))::date::text`;

const CHANNEL = sql`case when o.agent_source is not null then 'agent:' || o.agent_source when o.draft_order_id is not null then 'draft'
  when o.subscription_contract_id is not null then 'subscription' when o.source is not null then 'import' else 'online_store' end`;
const COUNTRY = sql`coalesce(upper(nullif(trim(o.shipping_address ->> 'countryCode'), '')), 'UNSPECIFIED')`;
const DISCOUNT_CODE = sql`coalesce((select min(upper(od.code)) from base.cm__order_discounts od where od.org_id = o.org_id and od.order_id = o.id), 'NONE')`;

const named = (label: string, kind: DimKind, expr: Dim["expr"]): Dim => ({ label, kind, expr });
const orderDims = (): Record<string, Dim> => ({
  day: named("Day", "time", trunc("day", sql`o.placed_at`)),
  week: named("Week (Monday)", "time", trunc("week", sql`o.placed_at`)),
  month: named("Month", "time", trunc("month", sql`o.placed_at`)),
  channel: named("Channel", "text", () => CHANNEL),
  country_code: named("Ship-to country", "text", () => COUNTRY),
  discount_code: named("Discount code (first alphabetically)", "text", () => DISCOUNT_CODE),
  financial_status: named("Financial status", "text", () => sql`o.financial_status`),
});

const money = (label: string, expr: SQL): Metric => ({ label, kind: "money", expr });
const count = (label: string, expr: SQL): Metric => ({ label, kind: "count", expr });
/** A sum that is 0, not null, over no rows. */
const total = (e: SQL): SQL => sql`coalesce(sum(${e}), 0)`;
const NET = sql`(x_gross - x_discounts - x_returns)`;

const orderMetrics = (): Record<string, Metric> => ({
  orders: count("Orders", sql`count(*)`),
  units_sold: count("Units sold", total(sql`x_units`)),
  gross_sales: money("Gross sales", total(sql`x_gross`)),
  discounts: money("Discounts", total(sql`x_discounts`)),
  returns: money("Returns", total(sql`x_returns`)),
  net_sales: money("Net sales", total(sql`${NET}`)),
  shipping: money("Shipping", total(sql`x_shipping`)),
  taxes: money("Taxes", total(sql`x_taxes`)),
  total_sales: money("Total sales", total(sql`${NET} + x_shipping + x_taxes`)),
  average_order_value: money("Average order value", sql`round(sum(${NET} + x_shipping + x_taxes)::numeric / nullif(count(*), 0))`),
  gross_profit: money("Gross profit (costed lines)", sql`sum(x_profit)`),
});
const pick = <T>(all: Record<string, T>, keys: string[]): Record<string, T> => Object.fromEntries(keys.map((k) => [k, all[k]]));

/** What succeeded refunds gave back on the line `l`: its quantity and amount, in the order's currency. */
const lineRefunds = sql`select coalesce(sum(rl.quantity), 0) as qty, coalesce(sum(rl.amount_minor), 0) as amount
  from base.cm__refund_lines rl join base.cm__refunds f on f.org_id = rl.org_id and f.id = rl.refund_id and f.status = 'succeeded'
  where rl.org_id = l.org_id and rl.order_line_id = l.id`;

/** Order grain: one row per sale order, its amounts in the shop currency. */
function orderBase(orgId: string, r: Range, cols: SQL): SQL {
  return sql`select ${cols},
      ${orderGross(editedLines)} as x_gross,
      ${orderDiscounts} as x_discounts,
      coalesce(rf.ret, 0)::bigint as x_returns,
      ${orderShippingNet} as x_shipping,
      ${orderTaxNet} as x_taxes,
      (sums.units - coalesce(rf.qty, 0))::bigint as x_units,
      pf.profit as x_profit
    from base.cm__orders o ${orderSale}
    cross join lateral (select ${giftColumns}) g
    left join (
      select f.order_id, ${refundReturns} as ret, sum(f.shipping_minor) as shp,
        sum(f.tax_minor) as tx, sum(f.qty_returned) as qty
      from ${refundsInShop(orgId)} f group by f.order_id) rf on rf.order_id = o.id
    cross join lateral (
      select round(sum(${lineProfit(saleDiscount)}) filter (where v.cost_minor is not null and not gi.gift))::bigint as profit
      from base.cm__order_lines l ${saleSize}
      cross join lateral (select ${giftCardLine} as gift) gi
      left join base.cm__variants v on v.org_id = l.org_id and v.id = l.variant_id
      cross join lateral (select ${orderRate} as rate) fx
      left join lateral (${lineRefunds}) rt on true
      where l.org_id = o.org_id and l.order_id = o.id) pf
    where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)}`;
}

/** Line grain: one row per sold, non-gift-card line, each amount at its order's rate to the shop currency, rounded per line. */
function lineBase(orgId: string, r: Range, cols: SQL): SQL {
  return sql`select ${cols}, o.id as x_order,
      ${lineGrossShop} as x_gross,
      round(${saleDiscount} * fx.rate)::bigint as x_discounts,
      round(rt.amount * fx.rate)::bigint as x_returns,
      (sized.qty - rt.qty)::bigint as x_units,
      case when v.cost_minor is not null then round(${lineProfit(saleDiscount)})::bigint end as x_profit
    from base.cm__orders o
    join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id ${saleSize}
    cross join lateral (select ${giftCardLine} as gift) gi
    left join base.cm__products p on p.org_id = l.org_id and p.id = l.product_id
    left join base.cm__variants v on v.org_id = l.org_id and v.id = l.variant_id
    cross join lateral (select ${orderRate} as rate) fx
    left join lateral (${lineRefunds}) rt on true
    where o.org_id = ${orgId} and ${SALE} and ${within(r, sql`o.placed_at`)} and sized.qty > 0 and not gi.gift`;
}

function inventoryBase(orgId: string, _r: Range, cols: SQL): SQL {
  return sql`select ${cols}, v.id as x_variant,
      (i.on_hand + i.damaged + i.quality_control + i.safety_stock + i.other_unavailable)::bigint as x_on_hand,
      (i.on_hand - i.committed - i.reserved)::bigint as x_available, i.committed::bigint as x_committed, i.reserved::bigint as x_reserved,
      i.incoming::bigint as x_incoming,
      ${stockValue} as x_value
    from base.cm__inventory_levels i
    join base.cm__variants v on v.org_id = i.org_id and v.id = i.variant_id
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id
    where i.org_id = ${orgId}`;
}

const productDims = (): Record<string, Dim> => ({
  product_title: named("Product", "text", () => sql`coalesce(l.product_title, '')`),
  vendor: named("Vendor", "text", () => sql`coalesce(p.vendor, '')`),
  product_type: named("Product type", "text", () => sql`coalesce(p.product_type, '')`),
});

export function sources(): Record<CustomDataset, Source> {
  const od = orderDims();
  const om = orderMetrics();
  return {
    sales: { dims: od, metrics: om, dated: true, base: orderBase },
    orders: {
      dims: od,
      metrics: pick(om, ["orders", "units_sold", "gross_sales", "discounts", "net_sales", "shipping", "taxes", "total_sales", "average_order_value"]),
      dated: true, base: orderBase,
    },
    products: {
      dims: { ...pick(od, ["day", "week", "month", "channel", "country_code", "discount_code", "financial_status"]), ...productDims() },
      metrics: {
        ...pick(om, ["units_sold", "gross_sales", "discounts", "returns", "net_sales", "gross_profit"]),
        orders: count("Orders", sql`count(distinct x_order)`),
      },
      dated: true, base: lineBase,
    },
    inventory: {
      dims: {
        ...productDims(),
        product_title: named("Product", "text", () => sql`coalesce(p.title, '')`),
        location: named("Location", "text", () => sql`loc.name`),
        sku: named("SKU", "text", () => sql`coalesce(v.sku, '')`),
      },
      metrics: {
        on_hand: count("On hand", total(sql`x_on_hand`)),
        available: count("Available", total(sql`x_available`)),
        committed: count("Committed", total(sql`x_committed`)),
        reserved: count("Reserved", total(sql`x_reserved`)),
        incoming: count("Incoming", total(sql`x_incoming`)),
        variants: count("Variants", sql`count(distinct x_variant)`),
        inventory_value: money("Inventory value (on hand x price)", total(sql`x_value`)),
      },
      dated: false, base: inventoryBase,
    },
  };
}

/** What a builder may pick, per dataset, for the Admin UI and the API's own error messages. */
export function customReportFields() {
  const all = sources();
  return {
    datasets: CUSTOM_DATASETS.map((d) => ({
      dataset: d,
      dated: all[d].dated,
      dimensions: Object.entries(all[d].dims).map(([key, v]) => ({ key, label: v.label, kind: v.kind })),
      metrics: Object.entries(all[d].metrics).map(([key, v]) => ({ key, label: v.label, kind: v.kind })),
    })),
    datePresets: DATE_PRESETS,
    filterOps: FILTER_OPS,
    limits: { dimensions: MAX_DIMENSIONS, metrics: MAX_METRICS, filters: MAX_FILTERS, inValues: MAX_IN_VALUES, rows: MAX_LIMIT },
  };
}

const bad = (message: string) => new WriteError(400, message);
const NAME = /^[a-z_]+$/;
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function names(value: unknown, field: string, allowed: Record<string, unknown>, min: number, max: number): string[] {
  if (!Array.isArray(value)) throw bad(`${field} must be a list`);
  if (value.length < min || value.length > max) throw bad(`${field} must hold ${min === max ? min : `${min} to ${max}`} entr${max === 1 ? "y" : "ies"}`);
  const seen = new Set<string>();
  for (const v of value) {
    if (typeof v !== "string" || !NAME.test(v) || !own(allowed, v)) throw bad(`Unknown ${field.replace(/s$/, "")} ${typeof v === "string" ? JSON.stringify(v.slice(0, 40)) : typeof v}; allowed: ${Object.keys(allowed).join(", ")}`);
    if (seen.has(v)) throw bad(`${field} lists ${v} twice`);
    seen.add(v);
  }
  return [...seen];
}

function filterValue(f: Record<string, unknown>, dim: Dim, index: number): string | string[] {
  const at = `filters[${index}]`;
  const one = (v: unknown): string => {
    if (typeof v !== "string" || !v.isWellFormed() || v.includes("\0") || v.length === 0 || v.length > 200) throw bad(`${at}.value must be text of 1 to 200 characters`);
    if (dim.kind === "time") parseDay(v, `${at}.value`);
    return v;
  };
  if (f.op === "in") {
    if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > MAX_IN_VALUES) throw bad(`${at}.value must list 1 to ${MAX_IN_VALUES} values for in`);
    return f.value.map(one);
  }
  if (Array.isArray(f.value)) throw bad(`${at}.value must be a single value unless op is in`);
  return one(f.value);
}

/** The spec a caller sent, checked against the allowlists and normalized: a 400 for anything not named there. */
export function parseCustomSpec(dataset: unknown, input: unknown): CustomSpec {
  if (typeof dataset !== "string" || !(CUSTOM_DATASETS as readonly string[]).includes(dataset)) throw bad(`dataset must be one of ${CUSTOM_DATASETS.join(", ")}`);
  const source = sources()[dataset as CustomDataset];
  const spec = object(input, "spec");
  assertKnownKeys(spec, ["dimensions", "metrics", "filters", "dateRange", "timezone", "sortBy", "sortDir", "limit"]);
  const dimensions = names(spec.dimensions ?? [], "dimensions", source.dims, 0, MAX_DIMENSIONS);
  const metrics = names(spec.metrics, "metrics", source.metrics, 1, MAX_METRICS);

  const rawFilters = spec.filters ?? [];
  if (!Array.isArray(rawFilters) || rawFilters.length > MAX_FILTERS) throw bad(`filters must be a list of at most ${MAX_FILTERS}`);
  const filters = rawFilters.map((raw, i): CustomFilter => {
    const f = object(raw, `filters[${i}]`);
    assertKnownKeys(f, ["field", "op", "value"]);
    if (typeof f.field !== "string" || !NAME.test(f.field) || !own(source.dims, f.field)) throw bad(`Unknown filter field ${typeof f.field === "string" ? JSON.stringify(f.field.slice(0, 40)) : typeof f.field}; allowed: ${Object.keys(source.dims).join(", ")}`);
    if (typeof f.op !== "string" || !(FILTER_OPS as readonly string[]).includes(f.op)) throw bad(`filters[${i}].op must be one of ${FILTER_OPS.join(", ")}`);
    const dim = source.dims[f.field];
    if ((f.op === "gte" || f.op === "lte") && dim.kind !== "time") throw bad(`filters[${i}]: ${f.op} applies to day, week and month only`);
    return { field: f.field, op: f.op as FilterOp, value: filterValue(f, dim, i) };
  });

  const range = spec.dateRange === undefined ? { preset: "last_30_days" } : object(spec.dateRange, "dateRange");
  assertKnownKeys(range, ["preset", "from", "to"]);
  if (typeof range.preset !== "string" || !(DATE_PRESETS as readonly string[]).includes(range.preset)) throw bad(`dateRange.preset must be one of ${DATE_PRESETS.join(", ")}`);
  const preset = range.preset as DatePreset;
  const from = parseDay(range.from as string | undefined, "dateRange.from") ?? undefined;
  const to = parseDay(range.to as string | undefined, "dateRange.to") ?? undefined;
  if (preset !== "custom" && (from || to)) throw bad("dateRange.from and to apply to the custom preset only");
  if (preset === "custom" && !from && !to) throw bad("dateRange.custom needs from or to");
  if (from && to && from > to) throw bad("dateRange.from must not be after to");

  if (spec.timezone !== undefined && typeof spec.timezone !== "string") throw bad("timezone must be an IANA time zone");
  const timezone = spec.timezone === undefined ? undefined : parseTimezone(spec.timezone);

  let sortBy: string | undefined;
  if (spec.sortBy !== undefined) {
    if (typeof spec.sortBy !== "string" || ![...dimensions, ...metrics].includes(spec.sortBy)) throw bad("sortBy must be one of the chosen dimensions or metrics");
    sortBy = spec.sortBy;
  }
  if (spec.sortDir !== undefined && spec.sortDir !== "asc" && spec.sortDir !== "desc") throw bad("sortDir must be asc or desc");
  const limit = spec.limit === undefined ? DEFAULT_LIMIT : spec.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`);

  return {
    dimensions, metrics, filters,
    dateRange: { preset: source.dated ? preset : "all_time", ...(source.dated && from ? { from } : {}), ...(source.dated && to ? { to } : {}) },
    ...(timezone ? { timezone } : {}),
    ...(sortBy ? { sortBy } : {}),
    sortDir: (spec.sortDir as "asc" | "desc" | undefined) ?? "desc",
    limit,
  };
}

const addDays = (day: string, delta: number) => new Date((dayNumber(day) + delta) * 86_400_000).toISOString().slice(0, 10);

/** The calendar dates a preset names, in the zone, as of `today`. */
export function resolveDateRange(range: CustomSpec["dateRange"], today: string): { from: string | null; to: string | null } {
  const monthStart = `${today.slice(0, 7)}-01`;
  switch (range.preset) {
    case "today": return { from: today, to: today };
    case "yesterday": return { from: addDays(today, -1), to: addDays(today, -1) };
    case "last_7_days": return { from: addDays(today, -6), to: today };
    case "last_30_days": return { from: addDays(today, -29), to: today };
    case "last_90_days": return { from: addDays(today, -89), to: today };
    case "this_month": return { from: monthStart, to: today };
    case "last_month": {
      const end = addDays(monthStart, -1);
      return { from: `${end.slice(0, 7)}-01`, to: end };
    }
    case "year_to_date": return { from: `${today.slice(0, 4)}-01-01`, to: today };
    case "custom": return { from: range.from ?? null, to: range.to ?? null };
    default: return { from: null, to: null };
  }
}

export type CustomRunResult = {
  report: "custom";
  dataset: CustomDataset;
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  timezone: string;
  columns: string[];
  dimensions: string[];
  metrics: { key: string; label: string; kind: "count" | "money" }[];
  rows: Record<string, string | number | null>[];
  truncated: boolean;
};

/** Runs a parsed spec for the shop. Reads only; the one statement is built from allowlisted fragments and bound values. */
export async function runCustomReport(db: Db, orgId: string, dataset: CustomDataset, spec: CustomSpec): Promise<CustomRunResult> {
  const source = sources()[dataset];
  const meta = await shopMeta(db, orgId);
  const timezone = spec.timezone ?? meta.timezone;
  const { from, to } = resolveDateRange(spec.dateRange, todayIn(timezone));
  const range: Range = { from, to, interval: "total", timezone };

  const needed = [...new Set([...spec.dimensions, ...spec.filters.map((f) => f.field)])];
  const cols = needed.length === 0 ? sql`1 as x_one` : sql.join(needed.map((d) => sql`${source.dims[d].expr(timezone)} as ${col(`x_${d}`)}`), sql`, `);

  const where = spec.filters.length === 0 ? sql`true` : sql.join(spec.filters.map((f) => {
    const c = col(`x_${f.field}`);
    const values = Array.isArray(f.value) ? f.value : [f.value];
    switch (f.op) {
      case "eq": return sql`${c} = ${values[0]}`;
      case "neq": return sql`${c} is distinct from ${values[0]}`;
      case "gte": return sql`${c} >= ${values[0]}`;
      case "lte": return sql`${c} <= ${values[0]}`;
      default: return sql`${c} in (${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
    }
  }), sql` and `);

  const select = [
    ...spec.dimensions.map((d) => sql`${col(`x_${d}`)} as ${col(d)}`),
    ...spec.metrics.map((m) => sql`(${source.metrics[m].expr})::text as ${col(m)}`),
  ];
  const groupBy = spec.dimensions.length === 0 ? sql`` : sql`group by ${sql.join(spec.dimensions.map((_, i) => sql.raw(String(i + 1))), sql`, `)}`;
  const timeFirst = spec.dimensions.find((d) => source.dims[d].kind === "time");
  const sortBy = spec.sortBy ?? timeFirst ?? spec.metrics[0];
  const dir = sortBy === timeFirst && !spec.sortBy ? sql`asc` : spec.sortDir === "asc" ? sql`asc` : sql`desc`;
  if (!NAME.test(sortBy)) throw bad("sortBy is not a column");
  // A metric is selected as text, so ordering by its alias would sort lexicographically ("999" > "25000"); order by the numeric expression instead.
  const sortKey = sortBy in source.metrics ? sql`(${source.metrics[sortBy].expr})` : col(sortBy);
  const tieBreak = spec.dimensions.filter((d) => d !== sortBy).map((d) => sql`, ${col(d)}`);

  const rows = await rowsOf(db, sql`
    with s as (${source.base(orgId, range, cols)})
    select ${sql.join(select, sql`, `)} from s where ${where} ${groupBy}
    order by ${sortKey} ${dir} nulls last ${sql.join(tieBreak, sql``)} limit ${spec.limit + 1}`);

  const metricDefs = spec.metrics.map((key) => ({ key, label: source.metrics[key].label, kind: source.metrics[key].kind }));
  const shaped = rows.slice(0, spec.limit).map((r) => {
    const out: Record<string, string | number | null> = {};
    for (const d of spec.dimensions) out[d] = r[d] === null || r[d] === undefined ? null : String(r[d]);
    for (const m of spec.metrics) out[m] = r[m] === null || r[m] === undefined ? null : Number(r[m]);
    return out;
  });
  return {
    report: "custom", dataset, money: "minor_units", currency: meta.currency, from, to, timezone,
    columns: [...spec.dimensions, ...spec.metrics], dimensions: spec.dimensions, metrics: metricDefs, rows: shaped, truncated: rows.length > spec.limit,
  };
}

export function customReportCsv(result: CustomRunResult): string {
  const money = result.metrics.some((m) => m.kind === "money");
  const header = [...result.dimensions, ...(money ? ["currency"] : []), ...result.metrics.map((m) => m.key)];
  return toCsv(header, result.rows.map((r) => [
    ...result.dimensions.map((d) => r[d] ?? ""),
    ...(money ? [result.currency ?? ""] : []),
    ...result.metrics.map((m) => {
      const v = r[m.key];
      if (v === null || v === undefined) return "";
      return m.kind === "money" ? formatMinorDecimal(v as number, result.currency) : v;
    }),
  ]));
}
