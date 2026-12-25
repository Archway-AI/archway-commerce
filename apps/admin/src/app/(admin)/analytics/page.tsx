import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Calendar, FileSpreadsheet } from "lucide-react";
import { BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { DeltaBadge, HorizontalBarList, TimeSeriesChart } from "../../../components/analytics-charts.tsx";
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
import { formatInt, formatMoney, formatMoneyAxis } from "../../../lib/format.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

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
  const fmtMoneyAxis = (v: number) => formatMoneyAxis(v, currency);
  const fmtInt = (v: number) => formatInt(v);

  const compLabel = data?.comparison_period
    ? `Compared to ${formatCalendarDate(data.comparison_period.from)} – ${formatCalendarDate(data.comparison_period.to)}`
    : "No comparison period";

  return (
    <Page
      title="Analytics"
      subtitle={`${formatCalendarDate(from)} – ${formatCalendarDate(to)}${data ? ` · ${compLabel} · ${currency}` : ""}`}
      secondary={[
        <Link key="live" href="/reports/briefing?range=live" prefetch={false} className={BUTTON_SECONDARY}>
          Live view
        </Link>,
        <Link key="reports" href={`/reports${rangeOnlyQuery}`} prefetch={false} className={BUTTON_SECONDARY}>
          <FileSpreadsheet className="size-4 text-muted" aria-hidden="true" />
          Reports
        </Link>,
      ]}
    >
    <div className="space-y-6">
      {/* Date range & comparison controls */}
      <section className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5 sm:p-4">
        <form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div>
            <label htmlFor="anl-preset" className="mb-1 flex items-center gap-1 text-xs font-medium text-muted">
              <Calendar className="size-3.5" aria-hidden="true" />
              Date range
            </label>
            <NativeSelect
              id="anl-preset"
              name="preset"
              defaultValue={preset}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
            >
              {DATE_PRESETS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div>
            <label htmlFor="anl-from" className="mb-1 block text-xs font-medium text-muted">
              From
            </label>
            <input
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
            <input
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
            <NativeSelect
              id="anl-compare"
              name="compare"
              defaultValue={compare}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
            >
              <option value="previous_period">Previous period</option>
              <option value="previous_year">Previous year</option>
              <option value="none">No comparison</option>
            </NativeSelect>
          </div>

          <div>
            <label htmlFor="anl-interval" className="mb-1 block text-xs font-medium text-muted">
              Group by
            </label>
            <NativeSelect
              id="anl-interval"
              name="interval"
              defaultValue={interval}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
            >
              <option value="day">Day</option>
              <option value="week">Week</option>
              <option value="month">Month</option>
            </NativeSelect>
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
      </section>

      {!res.ok && (
        <div role="alert" className="banner banner-err">
          Could not load analytics: {res.error}
        </div>
      )}

      {data && (
        <>
          {/* Row 1: Total sales over time (2/3) + Total sales breakdown (1/3) */}
          <div className="grid gap-4 lg:grid-cols-3">
            <Card
              title="Total sales over time"
              actions={
                <Link
                  href={`/reports/sales-over-time${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              }
              className="lg:col-span-2"
            >
              <div className="mb-4 flex flex-wrap items-baseline gap-3">
                <p className="text-2xl font-semibold tracking-tight text-fg tabular-nums" data-testid="metric-total-sales">
                  {fmtMoney(data.cards.total_sales_over_time.total_sales)}
                </p>
                <DeltaBadge delta={data.cards.total_sales_over_time.delta} />
                {data.cards.total_sales_over_time.comparison_total_sales !== null && (
                  <span className="text-xs text-muted">
                    vs {fmtMoney(data.cards.total_sales_over_time.comparison_total_sales)}
                  </span>
                )}
              </div>
              <TimeSeriesChart
                title="Total sales over time"
                current={data.cards.total_sales_over_time.series.map((p) => ({ label: p.date, value: p.total_sales }))}
                comparison={data.cards.total_sales_over_time.comparison_series.map((p) => ({ label: p.date, value: p.total_sales }))}
                formatValue={fmtMoneyAxis}
                height={190}
              />
            </Card>

            <Card
              title="Total sales breakdown"
              actions={
                <Link
                  href={`/reports/sales-over-time${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              }
            >
              <dl className="divide-y divide-line text-sm">
                {data.cards.sales_breakdown.rows.map((row) => {
                  const isSubtotal = row.metric === "net_sales" || row.metric === "total_sales";
                  const isNegativeDisplay = row.metric === "discounts" || row.metric === "returns";
                  const displayedAmount = isNegativeDisplay && row.amount > 0 ? -row.amount : row.amount;
                  return (
                    <div
                      key={row.metric}
                      className={`flex items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0 ${
                        isSubtotal ? "font-semibold text-fg" : "text-fg"
                      }`}
                      data-testid={`breakdown-${row.metric}`}
                    >
                      <dt className={isSubtotal ? "font-semibold" : "text-muted"}>{row.label}</dt>
                      <dd className="flex items-center gap-2 tabular-nums">
                        <span className="tabular-nums">{fmtMoney(displayedAmount)}</span>
                        <DeltaBadge delta={row.delta} invertTone={row.metric === "returns"} />
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </Card>
          </div>

          {/* Row 2: Orders over time, Average order value, Returning customer rate */}
          <div className="grid gap-4 lg:grid-cols-3">
            <Card
              title="Orders over time"
              actions={
                <Link
                  href={`/reports/orders-over-time${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              }
            >
              <div className="mb-3 flex flex-wrap items-baseline gap-2.5">
                <p className="text-2xl font-semibold tracking-tight text-fg tabular-nums" data-testid="metric-orders">
                  {formatInt(data.cards.orders_over_time.orders)}
                </p>
                <DeltaBadge delta={data.cards.orders_over_time.delta} />
              </div>
              <p className="mb-3 text-xs text-muted tabular-nums">
                {formatInt(data.cards.orders_over_time.units_sold)} units sold
              </p>
              <TimeSeriesChart
                title="Orders over time"
                current={data.cards.orders_over_time.series.map((p) => ({ label: p.date, value: p.orders }))}
                comparison={data.cards.orders_over_time.comparison_series.map((p) => ({ label: p.date, value: p.orders }))}
                formatValue={fmtInt}
                height={145}
              />
            </Card>

            <Card
              title="Average order value"
              actions={
                <Link
                  href={`/reports/average-order-value${reportLinkQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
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
              <TimeSeriesChart
                title="Average order value over time"
                current={data.cards.average_order_value.series
                  .filter((p) => p.average_order_value !== null)
                  .map((p) => ({ label: p.date, value: p.average_order_value! }))}
                comparison={data.cards.average_order_value.comparison_series
                  .filter((p) => p.average_order_value !== null)
                  .map((p) => ({ label: p.date, value: p.average_order_value! }))}
                formatValue={fmtMoneyAxis}
                height={145}
              />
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
                  <ArrowRight className="size-3.5" aria-hidden="true" />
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
              <TimeSeriesChart
                title="Returning customer rate over time"
                current={data.cards.returning_customer_rate.series
                  .filter((p) => p.returning_customer_rate !== null)
                  .map((p) => ({ label: p.date, value: (p.returning_customer_rate ?? 0) * 100 }))}
                comparison={data.cards.returning_customer_rate.comparison_series
                  .filter((p) => p.returning_customer_rate !== null)
                  .map((p) => ({ label: p.date, value: (p.returning_customer_rate ?? 0) * 100 }))}
                formatValue={(v) => `${Math.round(v)}%`}
                maxY={100}
                height={145}
              />
            </Card>
          </div>

          {/* Row 3: Top products by units sold + Sales by channel */}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card
              title="Top products by units sold"
              actions={
                <Link
                  href={`/reports/sales-by-product${rangeOnlyQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              }
            >
              <HorizontalBarList
                items={data.cards.top_products.rows.map((p, idx) => ({
                  id: p.product_id ?? `${p.product_title}-${idx}`,
                  label: p.product_title,
                  value: p.units_sold,
                  formattedValue: `${formatInt(p.units_sold)} units`,
                  sublabel: fmtMoney(p.net_sales),
                }))}
                emptyLabel="No product sales in this date range"
              />
            </Card>

            <Card
              title="Sales by channel"
              actions={
                <Link
                  href={`/reports/sales-by-channel${rangeOnlyQuery}`}
                  prefetch={false}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
                >
                  View report
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              }
            >
              <HorizontalBarList
                items={data.cards.sales_by_channel.rows.map((c) => ({
                  id: `${c.channel_type}:${c.channel}`,
                  label: c.channel,
                  badge: c.channel_type === "agent" ? "Agent" : undefined,
                  badgeTone: c.channel_type === "agent" ? "info" : undefined,
                  value: c.total_sales,
                  formattedValue: fmtMoney(c.total_sales),
                  sublabel: `${formatInt(c.orders)} ${c.orders === 1 ? "order" : "orders"}`,
                }))}
                emptyLabel="No channel sales in this date range"
              />
            </Card>
          </div>

          {/* Row 4: Storefront & checkout sessions: browser pixel plus server-side purchases, deduped, bots filtered */}
          <Card
            title="Sessions over time"
            description="Storefront & checkout sessions (bot-filtered): the browser pixel plus server-side purchases it missed, counted once."
            actions={
              <Link
                href={`/reports/sessions${reportLinkQuery}`}
                prefetch={false}
                className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
              >
                View report
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            }
          >
            <div className="mb-3 flex flex-wrap items-baseline gap-2.5">
              <p className="text-2xl font-semibold tracking-tight text-fg tabular-nums" data-testid="metric-sessions">
                {formatInt(data.cards.sessions.sessions)}
              </p>
              <DeltaBadge delta={data.cards.sessions.delta} />
              {data.cards.sessions.comparison_sessions !== null && (
                <span className="text-xs text-muted tabular-nums">
                  vs {formatInt(data.cards.sessions.comparison_sessions)} prior
                </span>
              )}
            </div>
            <TimeSeriesChart
              title="Sessions over time"
              current={data.cards.sessions.series.map((p) => ({ label: p.date, value: p.sessions }))}
              comparison={data.cards.sessions.comparison_series.map((p) => ({ label: p.date, value: p.sessions }))}
              formatValue={fmtInt}
              height={145}
            />
          </Card>
        </>
      )}
    </div>
    </Page>
  );
}
