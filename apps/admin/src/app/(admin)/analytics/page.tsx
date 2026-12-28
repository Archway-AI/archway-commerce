import { calendarLabel } from "@/lib/calendar-label.ts";
import { Disclosure } from "@archwayai/ui/ui";
import { Input as SharedInput } from "@archwayai/ui/ui";
import { PeriodMenu } from "../reports/period-menu.tsx";
import { COMPARE_OPTIONS } from "@/lib/analytics-helpers.ts";
import type { Metadata } from "next";
import Link from "next/link";

import { BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { DeltaBadge, TimeSeriesChart } from "../../../components/analytics-charts.tsx";
import { Card } from "../../../components/ui.tsx";
import {
  buildReportQueryString,
  DATE_PRESETS,
  formatCalendarDate,
  formatPercent,
  resolveCompareOption,
  resolveDateRange,
  resolveIntervalOption,
} from "../../../lib/analytics-helpers.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { AnalyticsOverviewResponse } from "../../../lib/engine-types.ts";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { SelectField, MetricStrip } from "@archwayai/ui/ui";

export const metadata: Metadata = { title: "Analytics" };
export const dynamic = "force-dynamic";

type AnalyticsSearchParams = {
  preset?: string;
  from?: string;
  to?: string;
  compare?: string;
  interval?: string;
};

export default async function AnalyticsOverviewPage({
  searchParams,
}: {
  searchParams: Promise<AnalyticsSearchParams>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;
  const { preset, from, to } = resolveDateRange(params);
  const compare = resolveCompareOption(params.compare);
  const interval = resolveIntervalOption(params.interval, from, to);

  const apiQuery = new URLSearchParams({ from, to, compare, interval });
  const res = await engineOrgFetch<AnalyticsOverviewResponse>(session, `/reports/overview?${apiQuery.toString()}`);

  const data = res.ok ? res.data : null;
  const currency = data?.currency ?? session.principal.currency;
  const reportLinkQuery = buildReportQueryString({ from, to, interval });
  const rangeOnlyQuery = buildReportQueryString({ from, to });

  const fmtMoney = (v: number | null | undefined) => formatMoney(v, currency);

  const fmtInt = (v: number) => formatInt(v);

  const compLabel = data?.comparison_period
    ? `Compared to ${formatCalendarDate(data.comparison_period.from)} – ${formatCalendarDate(data.comparison_period.to)}`
    : "No comparison period";

  const rangeLabel = `${calendarLabel(from)} to ${calendarLabel(to)}`;
  const channelPeak = Math.max(0, ...(data?.cards.sales_by_channel.rows.map(row => row.total_sales) ?? []));

  const charts = data ? [
    {
      title: "Total sales over time",
      current: data.cards.total_sales_over_time.series.map(point => ({ label: calendarLabel(point.date), value: point.total_sales })),
      comparison: data.cards.total_sales_over_time.comparison_series.map(point => ({ label: calendarLabel(point.date), value: point.total_sales })),
      formatValue: fmtMoney,
    },
    {
      title: "Average order value over time",
      current: data.cards.average_order_value.series.filter((p) => p.average_order_value !== null).map((p) => ({ label: calendarLabel(p.date), value: p.average_order_value! })),
      comparison: data.cards.average_order_value.comparison_series.filter((p) => p.average_order_value !== null).map((p) => ({ label: calendarLabel(p.date), value: p.average_order_value! })),
      formatValue: fmtMoney,
    },
    {
      title: "Returning customer rate over time",
      current: data.cards.returning_customer_rate.series.filter((p) => p.returning_customer_rate !== null).map((p) => ({ label: calendarLabel(p.date), value: (p.returning_customer_rate ?? 0) * 100 })),
      comparison: data.cards.returning_customer_rate.comparison_series.filter((p) => p.returning_customer_rate !== null).map((p) => ({ label: calendarLabel(p.date), value: (p.returning_customer_rate ?? 0) * 100 })),
      formatValue: (v: number) => `${Number(v.toFixed(1))}%`,
    },
  ] : [];

  return (
    <Page
      title="Analytics"
      secondary={[
        <PeriodMenu key="dates" field="preset" value={preset} options={DATE_PRESETS} params={params} />,
        <PeriodMenu key="compare" field="compare" value={compare} options={COMPARE_OPTIONS.filter(c => ["none", "previous_period", "previous_year"].includes(c.key))} params={params} />,
        <PeriodMenu key="interval" field="interval" value={interval} options={["day", "week", "month"].map(key => ({ key, label: key[0]!.toUpperCase() + key.slice(1) }))} params={params} />,
        <Link key="live" href="/reports/briefing?range=live" prefetch={false} className={BUTTON_SECONDARY}>
          Live view
        </Link>,
        <Link key="reports" href={`/reports${rangeOnlyQuery}`} prefetch={false} className={BUTTON_SECONDARY}>
          Reports
        </Link>,
      ]}
    >
    <div className="space-y-6">
      {!res.ok && (
        <div role="alert" className="banner banner-err">
          Could not load analytics: {res.error}
        </div>
      )}

      {data && (
        <>
          {compare !== "none" && !data.comparison_metrics && (
            <p className="mb-2 text-[13px] text-muted">Comparison totals are unavailable for the selected period.</p>
          )}
          <MetricStrip className="[&_dd+dd]:text-[13px]! [&_dd+dd]:text-dim!" label="Store totals" items={[
            { label: "Total sales", value: fmtMoney(data.metrics.total_sales), caption: data.comparison_metrics && fmtMoney(data.comparison_metrics.total_sales) + " before" },
            { label: "Orders", value: fmtInt(data.metrics.orders), caption: data.comparison_metrics && fmtInt(data.comparison_metrics.orders) + " before" },
            { label: "Average order value", value: fmtMoney(data.metrics.average_order_value), caption: data.comparison_metrics && fmtMoney(data.comparison_metrics.average_order_value) + " before" },
            { label: "Returning customer rate", value: formatPercent(data.metrics.returning_customer_rate), caption: data.comparison_metrics && formatPercent(data.comparison_metrics.returning_customer_rate) + " before" },
          ]} />
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2.15fr)_minmax(0,1fr)]">
            <div className="grid min-w-0 gap-4">
              <Card title="Total sales over time" actions={<div className="flex flex-wrap gap-3 text-xs text-dim">
                <span><span className="text-[color:var(--ds-chart-teal)]">━</span> {rangeLabel}</span>
                {data.comparison_period && <span>┄ {calendarLabel(data.comparison_period.from)} to {calendarLabel(data.comparison_period.to)}</span>}
              </div>}>
                <TimeSeriesChart {...charts[0]!} comparisonLabel={compLabel} figuresInMore legendInHeading />
              </Card>
              <div className="grid gap-3 sm:grid-cols-2">
                {[
                  { title: "Orders over time", id: "metric-orders", total: data.cards.orders_over_time.orders, points: data.cards.orders_over_time.series.map(point => ({label: calendarLabel(point.date), value: point.orders})) },
                  { title: "Sessions over time", id: "metric-sessions", total: data.cards.sessions.sessions, points: data.cards.sessions.series.map(point => ({label: calendarLabel(point.date), value: point.sessions})) },
                ].map(card => <Card key={card.id}>
                  <h2 className="text-[13px] text-muted">{card.title}</h2>
                  <p data-testid={card.id} className="text-2xl font-semibold tabular-nums">{fmtInt(card.total)}</p>
                  <p className="mb-4 text-[13px] text-dim">{rangeLabel}</p>
                  <TimeSeriesChart title={card.title} current={card.points} kind="bars" formatValue={fmtInt}/>
                </Card>)}
              </div>
            <Card
              title="Top products by units sold"
              actions={
                <Link
                  href={`/reports/sales-by-product${rangeOnlyQuery}`}
                  prefetch={false}
                  className={BUTTON_SECONDARY}
                >
                  View report
                </Link>
              }
            >
              {data.cards.top_products.rows.length ? <div className="min-w-0 max-w-full overflow-x-auto"><table className="w-full text-left text-sm"><thead className="border-b border-line text-xs text-muted"><tr><th className="py-2 font-normal">Product</th><th className="text-right font-normal">Units</th></tr></thead>
                <tbody className="divide-y divide-line">{data.cards.top_products.rows.map((product, i) => <tr key={product.product_id ?? i}><td className="py-2.5">{product.product_title}</td><td className="text-right tabular-nums">{formatInt(product.units_sold)}</td></tr>)}</tbody>
              </table></div> : <p className="text-sm text-muted">No product sales in this date range.</p>}
            </Card>
            </div>
            <div className="grid min-w-0 gap-4">
              <Card title="Total sales breakdown">
                <dl className="space-y-3 text-[13px]">{data.cards.sales_breakdown.rows.map(row => {
                  const deduction = row.metric === "discounts" || row.metric === "returns";
                  return <div key={row.metric} className="flex justify-between gap-2" data-testid={`breakdown-${row.metric}`}>
                    <dt className="text-muted">{row.label}</dt>
                    <dd className={row.metric === "total_sales" || row.metric === "net_sales" ? "font-medium tabular-nums" : "tabular-nums"}>{fmtMoney(deduction && row.amount > 0 ? -row.amount : row.amount)}</dd>
                  </div>;
                })}</dl>
              </Card>
              <Card title="Sales by channel">
                {data.cards.sales_by_channel.rows.length ? <ul className="space-y-3">
                  {data.cards.sales_by_channel.rows.map(row => <li key={`${row.channel_type}:${row.channel}`} className="text-[13px]">
                    <div className="flex justify-between gap-2"><span>{row.channel}</span><span className="tabular-nums">{fmtMoney(row.total_sales)}</span></div>
                    <span className="sr-only">{formatInt(row.orders)} {row.orders === 1 ? "order" : "orders"}</span>
                    {row.total_sales >= 0 && channelPeak > 0 && <div className="mt-1 h-1.5 rounded-full bg-surface-strong"><div className="h-full rounded-full bg-[color:var(--ds-chart-teal)]" style={{width: `${row.total_sales / channelPeak * 100}%`}} /></div>}
                  </li>)}
                </ul> : <p className="text-sm text-muted">No channel sales in this date range.</p>}
              </Card>
            </div>

          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card
              title="Average order value"
              actions={
                <Link
                  href={`/reports/average-order-value${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                </Link>
              }
            >
              <div className="mb-3 flex flex-wrap items-baseline gap-2.5">
                <p className="text-2xl font-semibold tracking-tight text-fg tabular-nums" data-testid="metric-aov">
                  {data.cards.average_order_value.average_order_value !== null
                    ? fmtMoney(data.cards.average_order_value.average_order_value)
                    : "—"}
                </p>
                <DeltaBadge delta={data.cards.average_order_value.delta} />
              </div>
              <p className="mb-3 text-xs text-muted">
                {data.cards.average_order_value.comparison_average_order_value !== null
                  ? `vs ${fmtMoney(data.cards.average_order_value.comparison_average_order_value)} prior`
                  : "Total sales divided by orders"}
              </p>
              <TimeSeriesChart {...charts[1]!} comparisonLabel={compLabel} figuresInMore />
            </Card>

            <Card
              title="Returning customer rate"
              actions={
                <Link
                  href={`/reports/returning-customer-rate${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                </Link>
              }
            >
              <div className="mb-3 flex flex-wrap items-baseline gap-2.5">
                <p className="text-2xl font-semibold tracking-tight text-fg tabular-nums" data-testid="metric-rcr">
                  {formatPercent(data.cards.returning_customer_rate.returning_customer_rate)}
                </p>
                <DeltaBadge delta={data.cards.returning_customer_rate.delta} />
              </div>
              <p className="mb-3 text-xs text-muted tabular-nums">
                {formatInt(data.cards.returning_customer_rate.returning_customers)} returning ·{" "}
                {formatInt(data.cards.returning_customer_rate.first_time_customers)} first-time
              </p>
              <TimeSeriesChart {...charts[2]!} comparisonLabel={compLabel} figuresInMore maxY={100} />
            </Card>
          </div>
        </>
      )}
      <Disclosure summary="More" openOnError>
        <nav aria-label="Related reports" className="mb-4 flex flex-wrap gap-3 text-sm underline">
          <Link href={`/reports/sales-over-time${reportLinkQuery}`}>Sales over time</Link>
          <Link href={`/reports/orders-over-time${reportLinkQuery}`}>Orders over time</Link>
          <Link href={`/reports/sessions${reportLinkQuery}`}>Sessions</Link>
          <Link href={`/reports/sales-by-channel${rangeOnlyQuery}`}>Sales by channel</Link>
        </nav>
        {data && <p className="mb-4 text-sm text-muted">{formatInt(data.cards.orders_over_time.units_sold)} units sold. Sessions count storefront and checkout visits, exclude bots and include purchases missed by the browser pixel.</p>}
        <form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div>
            <label htmlFor="anl-preset" className="mb-1 flex items-center gap-1 text-xs font-medium text-muted">
              Date range
            </label>
            <SelectField id="anl-preset"
              name="preset"
              defaultValue={preset} options={DATE_PRESETS.map(p => ({ value: p.key, label: p.label }))} />
          </div>

          <div>
            <label htmlFor="anl-from" className="mb-1 block text-xs font-medium text-muted">
              From
            </label>
            <SharedInput
              id="anl-from"
              name="from"
              type="date"
              defaultValue={from}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
            />
          </div>

          <div>
            <label htmlFor="anl-to" className="mb-1 block text-xs font-medium text-muted">
              To
            </label>
            <SharedInput
              id="anl-to"
              name="to"
              type="date"
              defaultValue={to}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
            />
          </div>

          <div>
            <label htmlFor="anl-compare" className="mb-1 block text-xs font-medium text-muted">
              Compare to
            </label>
            <SelectField id="anl-compare"
              name="compare"
              defaultValue={compare} options={[{ value: "previous_period", label: "Previous period" }, { value: "previous_year", label: "Previous year" }, { value: "none", label: "No comparison" }]} />
          </div>

          <div>
            <label htmlFor="anl-interval" className="mb-1 block text-xs font-medium text-muted">
              Group by
            </label>
            <SelectField id="anl-interval"
              name="interval"
              defaultValue={interval} options={[{ value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }]} />
          </div>

          <div className="flex items-end gap-2">
            <button
              type="submit"
              className="flex-1 rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              Apply
            </button>
            <Link
              href="/analytics"
              prefetch={false}
              className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-sm font-medium text-fg hover:bg-hover"
            >
              Reset
            </Link>
          </div>
        </form>
        <div className="mt-4 grid gap-4 text-[13px] lg:grid-cols-3">
          {charts.map(({ title, current, comparison, formatValue }) => (
            <section key={title}>
              <h3 className="font-medium">{title}</h3>
              {[current, comparison].map((series, index) => series.length > 0 && (
                <div key={index}>
                  <p className="my-2 text-muted">{index ? compLabel : rangeLabel}</p>
                  <dl>{series.map(({ label, value }, i) => (
                    <div key={i} className="flex justify-between gap-2">
                      <dt>{label}</dt><dd className="tabular-nums">{formatValue(value)}</dd>
                    </div>
                  ))}</dl>
                </div>
              ))}
            </section>
          ))}
        </div>
      </Disclosure>
    </div>
    </Page>
  );
}
