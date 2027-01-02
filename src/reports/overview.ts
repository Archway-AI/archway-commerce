// Analytics overview dashboard query composer: builds every card of the Shopify-shaped Analytics overview
// from the single reports query layer (reports.ts), with comparison period and percentage deltas.
import { WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import {
  aovMinor,
  parseDay,
  parseTimezone,
  returningCustomerRate,
  salesByChannel,
  salesByProduct,
  salesOverTimeSemantic,
  sessionsOverTime,
  shopMeta,
} from "./reports.ts";
import type { Interval, Range, ShopMeta } from "./reports.ts";

export type CompareMode = "previous_period" | "previous_year" | "custom" | "none";

export type OverviewCard = "metrics" | "sales_by_product" | "sales_by_channel" | "returning" | "sessions";
const ALL_OVERVIEW_CARDS: readonly OverviewCard[] = ["metrics", "sales_by_product", "sales_by_channel", "returning", "sessions"];

export type OverviewParams = {
  range: Range;
  compare: CompareMode;
  comparisonRange: Range | null;
  topProductsLimit: number;
  cards?: ReadonlySet<OverviewCard>;
};

export type MetricDelta = {
  current: number | null;
  previous: number | null;
  diff: number | null;
  pct_change: number | null;
};

export type OverviewMetrics = {
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
  shipping: number;
  taxes: number;
  /** Only when the range or its comparison holds a retained return fee, as in the sales report. */
  return_fees?: number;
  total_sales: number;
  orders: number;
  average_order_value: number | null;
  returning_customer_rate: number | null;
  units_sold: number;
  sessions: number;
};

const DAY_MS = 86_400_000;

export function todayInZone(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function shiftDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function shiftYear(day: string, deltaYears: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const targetYear = y + deltaYears;
  const maxDay = new Date(Date.UTC(targetYear, m, 0)).getUTCDate();
  const clamped = Math.min(d, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`;
}

export function computeDelta(current: number | null, previous: number | null): MetricDelta {
  if (current === null || previous === null) {
    return { current, previous, diff: null, pct_change: null };
  }
  const rawDiff = current - previous;
  const diff = Number.isInteger(current) && Number.isInteger(previous) ? rawDiff : Number(rawDiff.toFixed(4));
  const pct_change = previous === 0 ? null : Number((rawDiff / Math.abs(previous)).toFixed(4));
  return { current, previous, diff, pct_change };
}

/** Parses query parameters for GET /reports/overview. Defaults to last 30 days ending today in the shop timezone. */
export function parseOverviewParams(
  query: (name: string) => string | undefined,
  defaultTimezone = "UTC",
  now = new Date(),
): OverviewParams {
  const intervalRaw = query("interval") ?? "day";
  if (intervalRaw !== "day" && intervalRaw !== "week" && intervalRaw !== "month" && intervalRaw !== "total") {
    throw new WriteError(400, "interval must be day, week, month or total");
  }
  const interval: Interval = intervalRaw;
  const timezone = parseTimezone(query("timezone"), defaultTimezone);
  const explicitFrom = parseDay(query("from"), "from");
  const explicitTo = parseDay(query("to"), "to");

  let from = explicitFrom;
  let to = explicitTo;
  if (!from && !to) {
    to = todayInZone(timezone, now);
    from = shiftDay(to, -29);
  } else if (from && !to) {
    to = todayInZone(timezone, now);
  } else if (!from && to) {
    from = shiftDay(to, -29);
  }
  if (from && to && from > to) throw new WriteError(400, "from must not be after to");

  const compareFrom = parseDay(query("compareFrom"), "compareFrom");
  const compareTo = parseDay(query("compareTo"), "compareTo");
  const compareRaw = query("compare") ?? (compareFrom || compareTo ? "custom" : "previous_period");
  if (compareRaw !== "previous_period" && compareRaw !== "previous_year" && compareRaw !== "custom" && compareRaw !== "none") {
    throw new WriteError(400, "compare must be previous_period, previous_year, custom or none");
  }
  const compare: CompareMode = compareRaw;

  let comparisonRange: Range | null = null;
  if (compare === "custom") {
    if (!compareFrom || !compareTo) throw new WriteError(400, "compare=custom requires both compareFrom and compareTo");
    if (compareFrom > compareTo) throw new WriteError(400, "compareFrom must not be after compareTo");
    comparisonRange = { from: compareFrom, to: compareTo, interval, timezone };
  } else if (compare === "previous_period" && from && to) {
    const span = diffDays(from, to) + 1;
    comparisonRange = { from: shiftDay(from, -span), to: shiftDay(from, -1), interval, timezone };
  } else if (compare === "previous_year" && from && to) {
    comparisonRange = { from: shiftYear(from, -1), to: shiftYear(to, -1), interval, timezone };
  }

  const limitRaw = query("topProductsLimit");
  let topProductsLimit = 5;
  if (limitRaw !== undefined && limitRaw !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
      throw new WriteError(400, "topProductsLimit must be an integer between 1 and 50");
    }
    topProductsLimit = parsed;
  }

  const cardsRaw = query("cards")?.trim();
  let cards: ReadonlySet<OverviewCard> | undefined;
  if (cardsRaw) {
    const requested = cardsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    for (const c of requested) {
      if (!(ALL_OVERVIEW_CARDS as readonly string[]).includes(c)) {
        throw new WriteError(400, `cards must be a comma-separated subset of ${ALL_OVERVIEW_CARDS.join(", ")}`);
      }
    }
    if (requested.length) cards = new Set(requested as OverviewCard[]);
  }

  return { range: { from, to, interval, timezone }, compare, comparisonRange, topProductsLimit, ...(cards ? { cards } : {}) };
}

/**
 * Analytics overview: every card shaped on Shopify's Analytics dashboard, computed from the single reports query layer.
 */
export async function analyticsOverview(db: Db, orgId: string, params: OverviewParams, opts?: { meta?: ShopMeta }) {
  const { range, compare, comparisonRange, topProductsLimit, cards } = params;
  const want = (card: OverviewCard) => !cards || cards.has(card);
  const meta = opts?.meta ?? await shopMeta(db, orgId);

  // Run current period cards in one wave, then comparison period in a second wave to bound peak DB pool
  // concurrency (<= 5 connections per request instead of 8-10) while skipping duplicate `querySalesBuckets`
  // inside `salesByProduct` / `salesByChannel` (overview already reconciles via `sales.reconciliation`).
  // Callers that only need a subset (e.g. Home KPIs or Marketing) pass `?cards=` to skip unneeded scans.
  const [sales, byProduct, byChannel, returning, sessions] = await Promise.all([
    salesOverTimeSemantic(db, orgId, range, { currency: meta.currency }),
    want("sales_by_product")
      ? salesByProduct(db, orgId, range, "product", { skipReconciliation: true, currency: meta.currency })
      : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof salesByProduct<"product", true>>>["rows"] }),
    want("sales_by_channel")
      ? salesByChannel(db, orgId, range, { skipReconciliation: true, currency: meta.currency })
      : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof salesByChannel>>["rows"] }),
    want("returning")
      ? returningCustomerRate(db, orgId, range)
      : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof returningCustomerRate>>["rows"], totals: { customers: 0, returning_customers: 0, returning_customer_rate: null } }),
    want("sessions")
      ? sessionsOverTime(db, orgId, range)
      : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof sessionsOverTime>>["rows"], totals: { sessions: 0 } }),
  ]);
  const comp = comparisonRange
    ? await Promise.all([
        salesOverTimeSemantic(db, orgId, comparisonRange, { currency: meta.currency }),
        want("returning")
          ? returningCustomerRate(db, orgId, comparisonRange)
          : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof returningCustomerRate>>["rows"], totals: { customers: 0, returning_customers: 0, returning_customer_rate: null } }),
        want("sessions")
          ? sessionsOverTime(db, orgId, comparisonRange)
          : Promise.resolve({ rows: [] as Awaited<ReturnType<typeof sessionsOverTime>>["rows"], totals: { sessions: 0 } }),
      ])
    : null;

  // Total sales = net sales + shipping + taxes + return fees: a fee in either range is a figure of both, so the card's rows add up.
  const withFees = sales.totals.return_fees !== undefined || comp?.[0].totals.return_fees !== undefined;
  const feeOf = (totals: { return_fees?: number }) => withFees ? { return_fees: totals.return_fees ?? 0 } : {};

  const metrics: OverviewMetrics = {
    gross_sales: sales.totals.gross_sales,
    discounts: sales.totals.discounts,
    returns: sales.totals.returns,
    net_sales: sales.totals.net_sales,
    shipping: sales.totals.shipping,
    taxes: sales.totals.taxes,
    ...feeOf(sales.totals),
    total_sales: sales.totals.total_sales,
    orders: sales.totals.orders,
    average_order_value: aovMinor(sales.totals.total_sales, sales.totals.orders),
    returning_customer_rate: returning.totals.returning_customer_rate,
    units_sold: sales.totals.units_sold,
    sessions: sessions.totals.sessions,
  };

  const comparison_metrics: OverviewMetrics | null = comp
    ? {
        gross_sales: comp[0].totals.gross_sales,
        discounts: comp[0].totals.discounts,
        returns: comp[0].totals.returns,
        net_sales: comp[0].totals.net_sales,
        shipping: comp[0].totals.shipping,
        taxes: comp[0].totals.taxes,
        ...feeOf(comp[0].totals),
        total_sales: comp[0].totals.total_sales,
        orders: comp[0].totals.orders,
        average_order_value: aovMinor(comp[0].totals.total_sales, comp[0].totals.orders),
        returning_customer_rate: comp[1].totals.returning_customer_rate,
        units_sold: comp[0].totals.units_sold,
        sessions: comp[2].totals.sessions,
      }
    : null;

  const d = <K extends keyof OverviewMetrics>(key: K): MetricDelta =>
    computeDelta(metrics[key] ?? null, comparison_metrics ? comparison_metrics[key] ?? null : null);

  const deltas: { [K in keyof OverviewMetrics]: MetricDelta } = {
    gross_sales: d("gross_sales"),
    discounts: d("discounts"),
    returns: d("returns"),
    net_sales: d("net_sales"),
    shipping: d("shipping"),
    taxes: d("taxes"),
    ...(withFees ? { return_fees: d("return_fees") } : {}),
    total_sales: d("total_sales"),
    orders: d("orders"),
    average_order_value: d("average_order_value"),
    returning_customer_rate: d("returning_customer_rate"),
    units_sold: d("units_sold"),
    sessions: d("sessions"),
  };

  const topProducts = [...byProduct.rows]
    .sort((a, b) => b.units_sold - a.units_sold || b.net_sales - a.net_sales || a.product_title.localeCompare(b.product_title))
    .slice(0, topProductsLimit)
    .map((p) => ({
      product_id: (p.product_id as string | null) ?? null,
      product_title: p.product_title,
      orders: p.orders,
      quantity_ordered: p.quantity_ordered,
      quantity_returned: p.quantity_returned,
      units_sold: p.units_sold,
      gross_sales: p.gross_sales,
      discounts: p.discounts,
      returns: p.returns,
      net_sales: p.net_sales,
    }));

  const breakdownRows = [
    { metric: "gross_sales" as const, label: "Gross sales", amount: metrics.gross_sales, comparison: comparison_metrics?.gross_sales ?? null, delta: deltas.gross_sales },
    { metric: "discounts" as const, label: "Discounts", amount: metrics.discounts, comparison: comparison_metrics?.discounts ?? null, delta: deltas.discounts },
    { metric: "returns" as const, label: "Returns", amount: metrics.returns, comparison: comparison_metrics?.returns ?? null, delta: deltas.returns },
    { metric: "net_sales" as const, label: "Net sales", amount: metrics.net_sales, comparison: comparison_metrics?.net_sales ?? null, delta: deltas.net_sales },
    { metric: "shipping" as const, label: "Shipping", amount: metrics.shipping, comparison: comparison_metrics?.shipping ?? null, delta: deltas.shipping },
    { metric: "taxes" as const, label: "Taxes", amount: metrics.taxes, comparison: comparison_metrics?.taxes ?? null, delta: deltas.taxes },
    ...(withFees ? [{ metric: "return_fees" as const, label: "Return fees", amount: metrics.return_fees ?? 0, comparison: comparison_metrics?.return_fees ?? null, delta: d("return_fees") }] : []),
    { metric: "total_sales" as const, label: "Total sales", amount: metrics.total_sales, comparison: comparison_metrics?.total_sales ?? null, delta: deltas.total_sales },
  ];

  const returningSeries = returning.rows.map((r) => ({
    date: r.date,
    customers: r.customers,
    returning_customers: r.returning_customers,
    first_time_customers: r.customers - r.returning_customers,
    returning_customer_rate: r.returning_customer_rate,
  }));
  const compReturningSeries = comp
    ? comp[1].rows.map((r) => ({
        date: r.date,
        customers: r.customers,
        returning_customers: r.returning_customers,
        first_time_customers: r.customers - r.returning_customers,
        returning_customer_rate: r.returning_customer_rate,
      }))
    : [];

  return {
    report: "overview" as const,
    money: "minor_units" as const,
    currency: meta.currency,
    timezone: range.timezone,
    interval: range.interval,
    period: { from: range.from, to: range.to },
    comparison_period: comparisonRange ? { mode: compare, from: comparisonRange.from!, to: comparisonRange.to! } : null,
    metrics,
    comparison_metrics,
    deltas,
    cards: {
      total_sales_over_time: {
        total_sales: metrics.total_sales,
        comparison_total_sales: comparison_metrics?.total_sales ?? null,
        delta: deltas.total_sales,
        series: sales.rows.map((r) => ({ date: r.date, total_sales: r.total_sales, net_sales: r.net_sales, gross_sales: r.gross_sales })),
        comparison_series: comp ? comp[0].rows.map((r) => ({ date: r.date, total_sales: r.total_sales, net_sales: r.net_sales, gross_sales: r.gross_sales })) : [],
      },
      sales_breakdown: {
        rows: breakdownRows,
      },
      orders_over_time: {
        orders: metrics.orders,
        units_sold: metrics.units_sold,
        comparison_orders: comparison_metrics?.orders ?? null,
        comparison_units_sold: comparison_metrics?.units_sold ?? null,
        delta: deltas.orders,
        units_delta: deltas.units_sold,
        series: sales.rows.map((r) => ({ date: r.date, orders: r.orders, units_sold: r.units_sold })),
        comparison_series: comp ? comp[0].rows.map((r) => ({ date: r.date, orders: r.orders, units_sold: r.units_sold })) : [],
      },
      average_order_value: {
        average_order_value: metrics.average_order_value,
        comparison_average_order_value: comparison_metrics?.average_order_value ?? null,
        delta: deltas.average_order_value,
        series: sales.rows.map((r) => ({ date: r.date, orders: r.orders, total_sales: r.total_sales, average_order_value: aovMinor(r.total_sales, r.orders) })),
        comparison_series: comp ? comp[0].rows.map((r) => ({ date: r.date, orders: r.orders, total_sales: r.total_sales, average_order_value: aovMinor(r.total_sales, r.orders) })) : [],
      },
      top_products: {
        sort_by: "units_sold" as const,
        rows: topProducts,
      },
      sales_by_channel: {
        rows: byChannel.rows,
      },
      returning_customer_rate: {
        returning_customer_rate: metrics.returning_customer_rate,
        comparison_returning_customer_rate: comparison_metrics?.returning_customer_rate ?? null,
        delta: deltas.returning_customer_rate,
        customers: returning.totals.customers,
        returning_customers: returning.totals.returning_customers,
        first_time_customers: returning.totals.customers - returning.totals.returning_customers,
        series: returningSeries,
        comparison_series: compReturningSeries,
      },
      sessions: {
        sessions: metrics.sessions,
        comparison_sessions: comparison_metrics?.sessions ?? null,
        delta: deltas.sessions,
        series: sessions.rows,
        comparison_series: comp ? comp[2].rows : [],
      },
    },
    reconciliation: sales.reconciliation,
  };
}
