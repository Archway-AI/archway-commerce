import { TriangleAlert } from "lucide-react";
import { calendarLabel } from "@/lib/calendar-label.ts";
import { Disclosure, Input as SharedInput } from "@archwayai/ui/ui";
import { PeriodMenu } from "../period-menu.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { BUTTON_SECONDARY, Page } from "../../../../components/page.tsx";
import { HorizontalBarList, TimeSeriesChart } from "../../../../components/analytics-charts.tsx";
import { Card, EmptyState, StatCard, StatusBadge } from "../../../../components/ui.tsx";
import {
  buildReportQuerySpec,
  buildReportQueryString,
  COMPARE_OPTIONS,
  computeComparisonRange,
  computeDelta,
  DATE_PRESETS,
  formatCalendarDate,
  formatPercent,
  resolveCompareOption,
  resolveDateRange,
  resolveIntervalOption,
} from "../../../../lib/analytics-helpers.ts";
import { ConversionFunnelView, InventorySellThroughView, ProfitByProductView } from "./depth-views.tsx";
import { ReportExplorer, type ReportMetricItem } from "./report-explorer.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type {
  AverageOrderValueReportResponse,
  ConversionFunnelReportResponse,
  InventorySellThroughReportResponse,
  ProfitByProductReportResponse,
  InventoryValueReportResponse,
  LocationsListResponse,
  LowStockReportResponse,
  OrdersOverTimeReportResponse,
  ReportCatalogResponse,
  ReturningCustomerRateReportResponse,
  SalesByChannelReportResponse,
  SalesByDiscountReportResponse,
  SalesByProductReportResponse,
  SalesOverTimeReportResponse,
  SessionsReportResponse,
} from "../../../../lib/engine-types.ts";
import { formatMoney, minorUnits, moneyProblem } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { SelectField } from "@archwayai/ui/ui";

export const dynamic = "force-dynamic";

type ReportSearchParams = {
  preset?: string;
  from?: string;
  to?: string;
  interval?: string;
  locationId?: string;
  compare?: string;
  compareFrom?: string;
  compareTo?: string;
  target?: string;
};

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const label = slug
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  return { title: `${label} · Reports` };
}

export default async function ReportDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<ReportSearchParams>;
}) {
  const session = await requireServerSession();
  const { slug } = await params;
  const sp = await searchParams;

  const catalogRes = await engineOrgFetch<ReportCatalogResponse>(session, "/reports");
  const def = catalogRes.ok ? catalogRes.data.reports.find((r) => r.slug === slug) : null;
  if (catalogRes.ok && !def) {
    notFound();
  }

  const { preset, from, to } = resolveDateRange(sp);
  const interval = resolveIntervalOption(sp.interval, from, to);
  const locationId = sp.locationId === "all" ? "" : (sp.locationId ?? "").trim();
  const compare = resolveCompareOption(sp.compare);
  const targetRaw = (sp.target ?? "").trim();
  const targetNum = targetRaw && Number.isFinite(Number(targetRaw)) ? Number(targetRaw) : null;
  const hasTarget = slug === "sales-over-time" || slug === "orders-over-time";
  const canCompare = Boolean(def?.supportsDateRange);
  const compareRange = canCompare ? computeComparisonRange(from, to, compare, sp.compareFrom, sp.compareTo) : null;

  const qs = buildReportQueryString({
    from: def?.supportsDateRange ? from : undefined,
    to: def?.supportsDateRange ? to : undefined,
    interval: def?.supportsInterval ? interval : undefined,
    locationId: def?.supportsLocationFilter && locationId ? locationId : undefined,
  });
  const compareQs = compareRange
    ? buildReportQueryString({
        from: compareRange.from,
        to: compareRange.to,
        interval: def?.supportsInterval ? interval : undefined,
        locationId: def?.supportsLocationFilter && locationId ? locationId : undefined,
      })
    : null;

  const endpoint = def ? `${def.endpoint}${qs}` : `/reports/${slug}${qs}`;
  const compareEndpoint = compareQs ? `${def ? def.endpoint : `/reports/${slug}`}${compareQs}` : null;
  const csvHref = `/api/admin${def ? def.csvEndpoint : `/reports/${slug}.csv`}${qs}`;

  const [reportRes, compareRes, locationsRes] = await Promise.all([
    engineOrgFetch<unknown>(session, endpoint),
    compareEndpoint ? engineOrgFetch<unknown>(session, compareEndpoint) : Promise.resolve(null),
    def?.supportsLocationFilter
      ? engineOrgFetch<LocationsListResponse>(session, "/locations")
      : Promise.resolve(null),
  ]);
  const prevData = compareRes?.ok ? compareRes.data : null;
  const compareSummary = compareRes?.ok && compareRange
    ? `${compareRange.label} (${formatCalendarDate(compareRange.from)} to ${formatCalendarDate(compareRange.to)})`
    : null;

  const currency =
    (reportRes.ok && typeof (reportRes.data as { currency?: string | null }).currency === "string"
      ? (reportRes.data as { currency: string }).currency
      : null) ?? session.principal.currency;
  const targetError = slug === "sales-over-time" ? moneyProblem(targetRaw, currency, true) : null;
  const fmtMoney = (v: number | null | undefined) => formatMoney(v, currency);
  const fmtMoneyAxis = (v: number) => formatMoney(v, currency);
  const fmtInt = (v: number) => Math.round(v).toLocaleString("en-US");
  const locations = locationsRes && locationsRes.ok ? locationsRes.data.locations : [];

  const filters = (
    <>

      {/* Filter bar (date range / interval / location) */}
      {(def?.supportsDateRange || def?.supportsLocationFilter) && (
        <section className="min-w-0">
          <form id="report-filters" method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {def.supportsDateRange && (
              <>
                <div>
                  <label htmlFor="rpt-preset" className="mb-1 block text-xs font-medium text-muted">
                    Date range
                  </label>
                  <SelectField id="rpt-preset" className="[&_button]:text-[13px]! [&_button]:font-medium!"
                    name="preset"
                    defaultValue={preset} options={DATE_PRESETS.map(p => ({ value: p.key, label: p.label }))} />
                </div>
                <div>
                  <label htmlFor="rpt-from" className="mb-1 block text-xs font-medium text-muted">
                    From
                  </label>
                  <SharedInput
                    id="rpt-from"
                    name="from"
                    type="date"
                    defaultValue={from}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                  />
                </div>
                <div>
                  <label htmlFor="rpt-to" className="mb-1 block text-xs font-medium text-muted">
                    To
                  </label>
                  <SharedInput
                    id="rpt-to"
                    name="to"
                    type="date"
                    defaultValue={to}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                  />
                </div>
                {canCompare && <>
                <div>
                  <label htmlFor="rpt-compare" className="mb-1 block text-[13px] text-dim">
                    Compare
                  </label>
                  <SelectField id="rpt-compare" className="[&_button]:text-[13px]! [&_button]:font-medium!"
                    name="compare"
                    defaultValue={compare} options={COMPARE_OPTIONS.map(c => ({ value: c.key, label: c.label }))} />
                </div>
                {hasTarget && <div>
                  <label htmlFor="rpt-target" className="mb-1 block text-xs font-medium text-muted">
                    Target (optional)
                  </label>
                  <input
                    id="rpt-target"
                    name="target"
                    type="number"
                    step="any"
                    defaultValue={targetRaw}
                    placeholder="e.g. 5000"
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm tabular-nums text-fg"
                  />
                  {targetError && <p role="alert" className="text-sm text-danger">{targetError}</p>}
                </div>}
                </>}
                {canCompare && compare === "custom" && (
                  <>
                    <div>
                      <label htmlFor="rpt-cfrom" className="mb-1 block text-xs font-medium text-muted">
                        Compare from
                      </label>
                      <SharedInput
                        id="rpt-cfrom"
                        name="compareFrom"
                        type="date"
                        defaultValue={compareRange?.from ?? ""}
                        className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                      />
                    </div>
                    <div>
                      <label htmlFor="rpt-cto" className="mb-1 block text-xs font-medium text-muted">
                        Compare
                      </label>
                      <SharedInput
                        id="rpt-cto"
                        name="compareTo"
                        type="date"
                        defaultValue={compareRange?.to ?? ""}
                        className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                      />
                    </div>
                  </>
                )}
              </>
            )}

            {def.supportsInterval && (
              <div>
                <label htmlFor="rpt-interval" className="mb-1 block text-xs font-medium text-muted">
                  Group by
                </label>
                <SelectField id="rpt-interval"
                  name="interval"
                  defaultValue={interval} options={[{ value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }]} />
              </div>
            )}

            {def.supportsLocationFilter && (
              <div className="sm:col-span-2">
                <label htmlFor="rpt-location" className="mb-1 block text-xs font-medium text-muted">
                  Location
                </label>
                <SelectField id="rpt-location" name="locationId" defaultValue={locationId || "all"}
                  options={[{ value: "all", label: "All locations" }, ...locations.map(loc => ({ value: loc.id, label: loc.name }))]} />
              </div>
            )}

            <div className="flex items-end gap-2">
              <button
                type="submit"
                className="flex-1 rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                Apply
              </button>
              <Link
                href={`/reports/${slug}`}
                prefetch={false}
                className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-sm font-medium text-fg hover:bg-hover"
              >
                Reset
              </Link>
            </div>
          </form>
        </section>
      )}
    </>
  );

  const compareNotice = compareRes && !compareRes.ok && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface px-4 py-3 text-sm">
    <TriangleAlert className="size-4 text-warning" aria-hidden /><strong>Comparison could not load</strong>
    <span className="text-[13px] text-muted">{reportRes.ok && `${slug.startsWith("sales-") ? "Sales" : "Figures"} for ${calendarLabel(from)} to ${calendarLabel(to)} are still available. `}{compareRes.error}</span>
    <button type="submit" form="report-filters" className={BUTTON_SECONDARY + " ml-auto"}>Try again</button>
  </div>;
  type ReportRead = typeof reportRes;
  function renderReport(reportRes: ReportRead, prior = false) {
    const range = prior && compareRange ? compareRange : { from, to };
    const period = def?.supportsDateRange ? `${calendarLabel(range.from)} to ${calendarLabel(range.to)}` : "";
    return <>
      {reportRes.ok && slug === "sales-over-time" && (
        <SalesOverTimeView
          period={period}
          data={reportRes.data as SalesOverTimeReportResponse}
          prev={prevData as SalesOverTimeReportResponse | null}
          compareSummary={compareSummary}
          targetMinor={minorUnits(targetRaw, currency)}
          querySpec={buildReportQuerySpec({
            slug,
            metrics: ["total_sales", "net_sales", "orders", "units_sold", "discounts", "returns"],
            dimension: "day",
            from,
            to,
            interval,
            compareLabel: compareRes?.ok ? compareRange?.label : undefined,
            compareFrom: compareRange?.from,
            compareTo: compareRange?.to,
            target: targetError ? undefined : targetRaw || undefined,
          })}
          fmtMoney={fmtMoney}
          fmtMoneyAxis={fmtMoneyAxis}
        />
      )}
      {reportRes.ok && (slug === "sales-by-product" || slug === "sales-by-variant") && (
        <SalesByProductView period={period} data={reportRes.data as SalesByProductReportResponse} isVariant={slug === "sales-by-variant"} fmtMoney={v => fmtMoney(v).replace(/\.00$/, "")} previous={prevData as SalesByProductReportResponse | null} notice={!prior && compareNotice} />
      )}
      {reportRes.ok && slug === "sales-by-discount" && (
        <SalesByDiscountView period={period} data={reportRes.data as SalesByDiscountReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "sales-by-channel" && (
        <SalesByChannelView period={period} data={reportRes.data as SalesByChannelReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "orders-over-time" && (
        <OrdersOverTimeView
          period={period}
          data={reportRes.data as OrdersOverTimeReportResponse}
          prev={prevData as OrdersOverTimeReportResponse | null}
          compareSummary={compareSummary}
          targetNum={targetNum}
          querySpec={buildReportQuerySpec({
            slug,
            metrics: ["orders", "active_orders", "paid_orders", "cancelled_orders", "units_sold"],
            dimension: "day",
            from,
            to,
            interval,
            compareLabel: compareRes?.ok ? compareRange?.label : undefined,
            compareFrom: compareRange?.from,
            compareTo: compareRange?.to,
            target: targetError ? undefined : targetRaw || undefined,
          })}
          fmtInt={fmtInt}
        />
      )}
      {reportRes.ok && slug === "inventory-value" && (
        <InventoryValueView data={reportRes.data as InventoryValueReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "average-order-value" && (
        <AverageOrderValueView period={period} data={reportRes.data as AverageOrderValueReportResponse} fmtMoney={fmtMoney} fmtMoneyAxis={fmtMoneyAxis} />
      )}
      {reportRes.ok && slug === "returning-customer-rate" && (
        <ReturningCustomerView period={period} data={reportRes.data as ReturningCustomerRateReportResponse} />
      )}
      {reportRes.ok && slug === "customer-cohorts" && (
        <CustomerCohortsView period={period} data={reportRes.data as CustomerCohortsReport} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "tax-liability" && (
        <TaxLiabilityView period={period} data={reportRes.data as TaxLiabilityReport} />
      )}
      {reportRes.ok && slug === "sessions" && (
        <SessionsView period={period} data={reportRes.data as SessionsReportResponse} fmtInt={fmtInt} />
      )}
      {reportRes.ok && slug === "conversion-funnel" && (
        <ConversionFunnelView data={reportRes.data as ConversionFunnelReportResponse} />
      )}
      {reportRes.ok && slug === "profit-by-product" && (
        <ProfitByProductView period={period} data={reportRes.data as ProfitByProductReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "inventory-sell-through" && (
        <InventorySellThroughView period={period} data={reportRes.data as InventorySellThroughReportResponse} />
      )}
      {reportRes.ok && slug === "low-stock" && (
        <LowStockView data={reportRes.data as LowStockReportResponse} />
      )}
    </>;
  }
  return (
    <Page
      title={slug === "customer-cohorts" ? "Customer cohorts" : def?.name ?? slug}
      subtitle={[
        def?.supportsLocationFilter && locationId && (locations.find(loc => loc.id === locationId)?.name ?? "Selected location (name not known)"),
        def?.supportsDateRange && preset === "custom" && `${formatCalendarDate(from)} to ${formatCalendarDate(to)}`,
      ].filter(Boolean).join(" · ")}
      breadcrumb={[{ label: "Analytics", href: "/analytics" }]}
      secondary={[
        def?.supportsDateRange && <PeriodMenu key="dates" field="preset" value={preset} options={DATE_PRESETS} params={sp} />,
        canCompare && <PeriodMenu key="compare" field="compare" value={compare} options={COMPARE_OPTIONS} params={sp} />,
      ]}
      primary={
        <a href={csvHref} download className={BUTTON_SECONDARY}>
          Export CSV
        </a>
      }
    >
    <div className="space-y-5 [&_thead_th]:font-normal">
      {!catalogRes.ok && <p role="alert">Report settings unavailable. {catalogRes.error}</p>}

      {(slug !== "sales-by-product" || !reportRes.ok) && compareNotice}
      {locationsRes && !locationsRes.ok && <p role="alert">Locations unavailable. {locationsRes.error}</p>}
      {!reportRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load report: {reportRes.error}
        </div>
      )}

      {renderReport(reportRes)}
      <p className="text-[13px] text-muted">CSV reruns the report without comparisons or targets. Results may change.</p>
      <Disclosure summary="More" open={Boolean(targetError)} openOnError>
        {filters}
        {compareRange && prevData != null && !hasTarget && slug !== "sales-by-product" && <div className="my-4"><h2 className="mb-2 font-medium">{compareSummary}</h2>{compareRes && renderReport(compareRes, true)}</div>}
      </Disclosure>
    </div>
    </Page>
  );
}

function SalesOverTimeView({
  period,
  data,
  prev,
  compareSummary,
  targetMinor,
  querySpec,
  fmtMoney,
  fmtMoneyAxis,
}: {
  period: string;
  data: SalesOverTimeReportResponse;
  prev: SalesOverTimeReportResponse | null;
  compareSummary: string | null;
  targetMinor: number | null;
  querySpec: string;
  fmtMoney: (v: number | null | undefined) => string;
  fmtMoneyAxis: (v: number) => string;
}) {
  const metrics: ReportMetricItem[] = [
    {
      id: "total_sales",
      label: "Total sales",
      group: "Sales",
      currentText: fmtMoney(data.totals.total_sales),
      previousText: prev ? fmtMoney(prev.totals.total_sales) : null,
      deltaPct: prev ? computeDelta(data.totals.total_sales, prev.totals.total_sales) : null,
      targetMet: targetMinor !== null ? data.totals.total_sales >= targetMinor : null,
    },
    {
      id: "net_sales",
      label: "Net sales",
      group: "Sales",
      currentText: fmtMoney(data.totals.net_sales),
      previousText: prev ? fmtMoney(prev.totals.net_sales) : null,
      deltaPct: prev ? computeDelta(data.totals.net_sales, prev.totals.net_sales) : null,
    },
    {
      id: "orders",
      label: "Orders",
      group: "Volume",
      currentText: data.totals.orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.orders, prev.totals.orders) : null,
    },
    {
      id: "units_sold",
      label: "Units sold",
      group: "Volume",
      currentText: data.totals.units_sold.toLocaleString("en-US"),
      previousText: prev ? prev.totals.units_sold.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.units_sold, prev.totals.units_sold) : null,
    },
    {
      id: "gross_sales",
      label: "Gross sales",
      group: "Sales",
      currentText: fmtMoney(data.totals.gross_sales),
      previousText: prev ? fmtMoney(prev.totals.gross_sales) : null,
      deltaPct: prev ? computeDelta(data.totals.gross_sales, prev.totals.gross_sales) : null,
    },
    {
      id: "discounts",
      label: "Discounts",
      group: "Adjustments",
      currentText: fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts),
      previousText: prev ? fmtMoney(prev.totals.discounts > 0 ? -prev.totals.discounts : prev.totals.discounts) : null,
      deltaPct: prev ? computeDelta(data.totals.discounts, prev.totals.discounts) : null,
    },
    {
      id: "returns",
      label: "Returns",
      group: "Adjustments",
      currentText: fmtMoney(data.totals.returns > 0 ? -data.totals.returns : data.totals.returns),
      previousText: prev ? fmtMoney(prev.totals.returns > 0 ? -prev.totals.returns : prev.totals.returns) : null,
      deltaPct: prev ? computeDelta(data.totals.returns, prev.totals.returns) : null,
    },
  ];
  return (
    <ReportExplorer
      slug="sales-over-time"
      querySpec={querySpec}
      metrics={metrics}
      compareSummary={compareSummary}
      targetText={targetMinor !== null ? fmtMoney(targetMinor) : null}
      chart={
        <Card title="Total sales over time">
          <TimeSeriesChart
            title="Total sales over time"
            current={data.rows.map((r) => ({ label: r.date, value: r.total_sales }))}
            comparisonLabel={compareSummary}
            comparison={prev ? prev.rows.map((r) => ({ label: r.date, value: r.total_sales })) : []}
            formatValue={fmtMoneyAxis}
            height={180}
          />
        </Card>
      }
      table={
        <DataTableCard period={period} empty={data.rows.length === 0}>
          <table className="w-full border-collapse text-left text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line text-xs font-medium text-muted">
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5 text-right">Orders</th>
                <th className="px-4 py-2.5 text-right">Units sold</th>
                <th className="px-4 py-2.5 text-right">Gross sales</th>
                <th className="px-4 py-2.5 text-right">Discounts</th>
                <th className="px-4 py-2.5 text-right">Returns</th>
                <th className="px-4 py-2.5 text-right">Net sales</th>
                <th className="px-4 py-2.5 text-right">Shipping</th>
                <th className="px-4 py-2.5 text-right">Taxes</th>
                <th className="px-4 py-2.5 text-right">Total sales</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.rows.map((r) => (
                <tr key={r.date} className="hover:bg-hover">
                  <td className="whitespace-nowrap px-4 py-2.5 text-fg">{calendarLabel(r.date)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.discounts > 0 ? -r.discounts : r.discounts)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.returns > 0 ? -r.returns : r.returns)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.net_sales)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.shipping)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.taxes)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.total_sales)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
                <td className="px-4 py-2.5">Summary</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : data.totals.returns)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.net_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.shipping)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.taxes)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.total_sales)}</td>
              </tr>
            </tfoot>
          </table>
        </DataTableCard>
      }
    />
  );
}

function SalesByProductView({
  period,
  data,
  isVariant,
  previous,
  notice,
  fmtMoney,
}: {
  period: string;
  data: SalesByProductReportResponse;
  isVariant: boolean;
  previous: SalesByProductReportResponse | null;
  notice: React.ReactNode;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <ReportExplorer
        notice={notice}
        additionalColumns="Orders and detailed totals"
        slug={isVariant ? "sales-by-variant" : "sales-by-product"}
        querySpec={buildReportQuerySpec({
          slug: isVariant ? "sales-by-variant" : "sales-by-product",
          dimension: isVariant ? "variant" : "product",
          metrics: ["net_sales", "gross_sales", "units_sold", "discounts"],
          from: data.from ?? undefined, to: data.to ?? undefined,
        })}
        metrics={[
          { id: "total_sales", group: "Sales", label: "Total sales", currentText: fmtMoney(data.totals.total_sales),
            explanation: data.totals.total_sales == null ? "Shipping and tax are not included in this report." : undefined },
          { id: "net_sales", group: "Sales", label: "Net sales", currentText: fmtMoney(data.totals.net_sales), previousText: previous ? fmtMoney(previous.totals.net_sales) : null },
          { id: "orders", group: "Orders", label: "Orders", currentText: data.totals.orders?.toLocaleString("en-US") ?? "—",
            explanation: data.totals.orders == null ? `An order can include several ${isVariant ? "variants" : "products"}. No unique count is available.` : undefined },
          { id: "gross_sales", initiallyHidden: true, group: "Sales", label: "Gross sales", currentText: fmtMoney(data.totals.gross_sales) },
          { id: "units_sold", group: "Sales", label: "Units sold", currentText: data.totals.units_sold.toLocaleString("en-US") },
          { id: "discounts", initiallyHidden: true, group: "Sales", label: "Discounts", currentText: fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts) },
        ]}
        chart={data.rows.length > 0 && <Card title={isVariant ? "Net sales by variant" : "Net sales by product"}>
        <HorizontalBarList items={data.rows.slice(0, 5).map((row, i) => ({
          id: String(i), label: [row.product_title, row.variant_title].filter(Boolean).join(" · "),
          value: row.net_sales, formattedValue: fmtMoney(row.net_sales),
        }))} />
      </Card>}
        table={<>
      {data.reconciliation.unattributed_returns !== 0 && (
        <div role="status" className="banner banner-info">
          {fmtMoney(data.reconciliation.unattributed_returns)} in order-level refunds were issued without specific line items and are not attributed to individual products.
        </div>
      )}

      {data.reconciliation.return_fees_in_returns !== undefined && (
        <div role="status" className="banner banner-info">
          {fmtMoney(data.reconciliation.return_fees_in_returns)} in return fees were kept from returned items. They are in the sales report&apos;s returns, not in a product&apos;s.
        </div>
      )}

      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Product</th>
              {isVariant && <th className="px-4 py-2.5">Variant</th>}
              {isVariant && <th className="px-4 py-2.5">SKU</th>}
              <th data-extra-column className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Units sold</th>
              <th className="px-4 py-2.5 text-right">Gross sales</th>
              <th className="px-4 py-2.5 text-right">Discounts</th>
              <th className="px-4 py-2.5 text-right">Returns</th>
              <th className="px-4 py-2.5 text-right">Net sales</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r, idx) => (
              <tr key={(isVariant ? r.variant_id : r.product_id) ?? idx} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{r.product_title}</td>
                {isVariant && <td className="px-4 py-2.5 text-muted">{r.variant_title ?? "—"}</td>}
                {isVariant && <td className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>}
                <td data-extra-column className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.discounts > 0 ? -r.discounts : r.discounts)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.returns > 0 ? -r.returns : r.returns)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.net_sales)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot data-extra-column>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={isVariant ? 3 : 1}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">—</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : data.totals.returns)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.net_sales)}</td>
            </tr>
          </tfoot>
        </table>
        <p className="border-t border-line px-4 py-2 text-xs text-muted">Totals match the figures above.</p>
      </DataTableCard>
        </>}
      />
    </div>
  );
}

function SalesByDiscountView({
  period,
  data,
  fmtMoney,
}: {
  period: string;
  data: SalesByDiscountReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Discounted orders" value={data.totals.orders.toLocaleString("en-US")} />
        <StatCard label="Total discounts" value={fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts)} />
        <StatCard label="Net sales" value={fmtMoney(data.totals.net_sales)} />
        <StatCard label="Total sales" value={fmtMoney(data.totals.total_sales)} />
      </div>

      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Discount</th>
              <th className="px-4 py-2.5">Method</th>
              <th className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Gross sales</th>
              <th className="px-4 py-2.5 text-right">Discounts</th>
              <th className="px-4 py-2.5 text-right">Net sales</th>
              <th className="px-4 py-2.5 text-right">Total sales</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={`${r.discount_id ?? r.code}`} className="hover:bg-hover">
                <td className="px-4 py-2.5">
                  <p className="font-medium text-fg">{r.title}</p>
                  <p className="font-mono text-xs text-muted">{r.code}</p>
                </td>
                <td className="px-4 py-2.5">
                  <StatusBadge label={r.method} tone="neutral" />
                </td>
                <td className="px-4 py-2.5 text-xs capitalize text-muted">{r.kind.replace(/_/g, " ")}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.discounts > 0 ? -r.discounts : r.discounts)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.net_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.total_sales)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={3}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.orders}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.net_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.total_sales)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
    </div>
  );
}

function SalesByChannelView({
  period,
  data,
  fmtMoney,
}: {
  period: string;
  data: SalesByChannelReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <ReportExplorer slug="sales-by-channel" additionalColumns="Channel type, units, gross sales, discounts, returns and totals" initialView="both" querySpec={buildReportQuerySpec({ slug: "sales-by-channel", dimension: "channel", metrics: ["channels", "orders", "net_sales", "total_sales"] })}
        metrics={[
          { id: "channels", group: "Sales", label: "Channels", currentText: String(data.rows.length) },
          { id: "orders", group: "Sales", label: "Orders", currentText: data.totals.orders.toLocaleString("en-US") },
          { id: "net_sales", group: "Sales", label: "Net sales", currentText: fmtMoney(data.totals.net_sales) },
          { id: "total_sales", group: "Sales", label: "Total sales", currentText: fmtMoney(data.totals.total_sales) }
        ]}
        chart={<Card title="Sales by channel"><TimeSeriesChart title="Sales by channel" current={data.rows.map(r => ({ label: r.channel, value: r.net_sales }))} formatValue={fmtMoney} /></Card>}
        table={<>


      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Sales channel</th>
              <th data-extra-column className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th data-extra-column className="px-4 py-2.5 text-right">Units sold</th>
              <th data-extra-column className="px-4 py-2.5 text-right">Gross sales</th>
              <th data-extra-column className="px-4 py-2.5 text-right">Discounts</th>
              <th data-extra-column className="px-4 py-2.5 text-right">Returns</th>
              <th className="px-4 py-2.5 text-right">Net sales</th>
              <th className="px-4 py-2.5 text-right">Total sales</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={`${r.channel_type}:${r.channel}`} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{r.channel}</td>
                <td data-extra-column className="px-4 py-2.5">
                  <StatusBadge label={r.channel_type} tone={r.channel_type === "agent" ? "info" : "neutral"} />
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td data-extra-column className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                <td data-extra-column className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                <td data-extra-column className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.discounts > 0 ? -r.discounts : r.discounts)}</td>
                <td data-extra-column className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.returns > 0 ? -r.returns : r.returns)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.net_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.total_sales)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot data-extra-column>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={2}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.orders}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : data.totals.discounts)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : data.totals.returns)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.net_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.total_sales)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
        </>} />
    </div>
  );
}

function OrdersOverTimeView({
  period,
  data,
  prev,
  compareSummary,
  targetNum,
  querySpec,
  fmtInt,
}: {
  period: string;
  data: OrdersOverTimeReportResponse;
  prev: OrdersOverTimeReportResponse | null;
  compareSummary: string | null;
  targetNum: number | null;
  querySpec: string;
  fmtInt: (v: number) => string;
}) {
  const metrics: ReportMetricItem[] = [
    {
      id: "orders",
      label: "Orders",
      group: "Orders",
      currentText: data.totals.orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.orders, prev.totals.orders) : null,
      targetMet: targetNum !== null ? data.totals.orders >= targetNum : null,
    },
    {
      id: "active_orders",
      initiallyHidden: true,
      label: "Active orders",
      group: "Orders",
      currentText: data.totals.active_orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.active_orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.active_orders, prev.totals.active_orders) : null,
    },
    {
      id: "cancelled_orders",
      initiallyHidden: true,
      label: "Canceled",
      group: "Orders",
      currentText: data.totals.cancelled_orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.cancelled_orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.cancelled_orders, prev.totals.cancelled_orders) : null,
    },
    {
      id: "units_sold",
      initiallyHidden: true,
      label: "Units sold",
      group: "Volume",
      currentText: data.totals.units_sold.toLocaleString("en-US"),
      previousText: prev ? prev.totals.units_sold.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.units_sold, prev.totals.units_sold) : null,
    },
  ];
  return (
    <ReportExplorer
      initialView="table"
        slug="orders-over-time" additionalColumns="Units sold and totals"
      querySpec={querySpec}
      metrics={metrics}
      compareSummary={compareSummary}
      targetText={targetNum !== null ? fmtInt(targetNum) : null}
      chart={
        <Card title="Orders over time">
          <TimeSeriesChart
            title="Orders over time"
            current={data.rows.map((r) => ({ label: r.date, value: r.orders }))}
            comparisonLabel={compareSummary}
            comparison={prev ? prev.rows.map((r) => ({ label: r.date, value: r.orders })) : []}
            formatValue={fmtInt}
            height={180}
          />
        </Card>
      }
      table={
        <DataTableCard period={period} empty={data.rows.length === 0}>
          <table className="w-full border-collapse text-left text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line text-xs font-medium text-muted">
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5 text-right">Orders</th>
                <th className="px-4 py-2.5 text-right">Active</th>
                <th className="px-4 py-2.5 text-right">Paid</th>
                <th className="px-4 py-2.5 text-right">Canceled</th>
                <th data-extra-column className="px-4 py-2.5 text-right">Units sold</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.rows.map((r) => (
                <tr key={r.date} className="hover:bg-hover">
                  <td className="whitespace-nowrap px-4 py-2.5 text-fg">{calendarLabel(r.date)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{r.orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.active_orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.paid_orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.cancelled_orders}</td>
                  <td data-extra-column className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                </tr>
              ))}
            </tbody>
            <tfoot data-extra-column>
              <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
                <td className="px-4 py-2.5">Summary</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.active_orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.paid_orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.cancelled_orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
              </tr>
            </tfoot>
          </table>
        </DataTableCard>
      }
    />
  );
}

function InventoryValueView({
  data,
  fmtMoney,
}: {
  data: InventoryValueReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <ReportExplorer slug="inventory-value" additionalColumns="SKU and totals" initialView="table" querySpec={buildReportQuerySpec({ slug: "inventory-value", dimension: "variant", metrics: ["inventory_value", "on_hand", "available", "incoming"] })}
        metrics={[
          { id: "inventory_value", group: "Inventory", label: "Inventory value", currentText: fmtMoney(data.totals.inventory_value), explanation: "At current prices" },
          { id: "on_hand", group: "Inventory", label: "In stock", currentText: data.totals.on_hand.toLocaleString("en-US") },
          { id: "available", group: "Inventory", label: "Ready to sell", currentText: data.totals.available.toLocaleString("en-US") },
          { id: "incoming", group: "Inventory", label: "On the way", currentText: data.totals.incoming.toLocaleString("en-US") }
        ]}
        chart={<Card title="Inventory value"><HorizontalBarList items={data.rows.slice(0, 5).map((r, i) => ({ id: String(i), label: r.product_title + " · " + r.location, value: r.inventory_value, formattedValue: fmtMoney(r.inventory_value) }))} /></Card>}
        table={<>


      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Product</th>
              <th data-extra-column className="px-4 py-2.5">SKU</th>
              <th className="px-4 py-2.5">Location</th>
              <th className="px-4 py-2.5 text-right">Price</th>
              <th className="px-4 py-2.5 text-right">In stock</th>
              <th className="px-4 py-2.5 text-right">Ready to sell</th>
              <th className="px-4 py-2.5 text-right">On the way</th>
              <th className="px-4 py-2.5 text-right">Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={`${r.variant_id}:${r.location_id}`} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{[r.product_title, r.variant_title].filter(Boolean).join(", ")}</td>
                <td data-extra-column className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>
                <td className="px-4 py-2.5 text-muted">{r.location}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.price)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.on_hand}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.available}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.incoming}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-fg">{fmtMoney(r.inventory_value)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot data-extra-column>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={4}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.on_hand}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.available}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.incoming}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.inventory_value)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
        </>} />
    </div>
  );
}

function AverageOrderValueView({
  period,
  data,
  fmtMoney,
  fmtMoneyAxis,
}: {
  period: string;
  data: AverageOrderValueReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
  fmtMoneyAxis: (v: number) => string;
}) {
  return (
    <div className="space-y-5">
      <ReportExplorer slug="average-order-value" initialView="both" querySpec={buildReportQuerySpec({ slug: "average-order-value", dimension: "day", metrics: ["average_order_value", "orders", "total_sales"] })}
        metrics={[
          { id: "average_order_value", group: "Orders", label: "Average order value", currentText: data.totals.average_order_value !== null ? fmtMoney(data.totals.average_order_value) : "—" },
          { id: "orders", group: "Orders", label: "Orders", currentText: data.totals.orders.toLocaleString("en-US") },
          { id: "total_sales", group: "Orders", label: "Total sales", currentText: fmtMoney(data.totals.total_sales) }
        ]}
        chart={<Card title="Average order value">
        <TimeSeriesChart
          title="Average order value"
          current={data.rows.filter((r) => r.average_order_value !== null).map((r) => ({ label: r.date, value: r.average_order_value! }))}
          formatValue={fmtMoneyAxis}
          height={180}
        />
      </Card>}
        table={<>


      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Total sales</th>
              <th className="px-4 py-2.5 text-right">Average order value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{calendarLabel(r.date)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.total_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">
                  {r.average_order_value !== null ? fmtMoney(r.average_order_value) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTableCard>
        </>} />
    </div>
  );
}

function ReturningCustomerView({ period, data }: { period: string; data: ReturningCustomerRateReportResponse }) {
  return (
    <div className="space-y-5">
      <ReportExplorer slug="returning-customer-rate" initialView="both" querySpec={buildReportQuerySpec({ slug: "returning-customer-rate", dimension: "day", metrics: ["returning_customer_rate", "returning_customers", "customers"] })}
        metrics={[
          { id: "returning_customer_rate", group: "Customers", label: "Returning customer rate", currentText: formatPercent(data.totals.returning_customer_rate) },
          { id: "returning_customers", group: "Customers", label: "Returning customers", currentText: data.totals.returning_customers.toLocaleString("en-US") },
          { id: "customers", group: "Customers", label: "Ordering customers", currentText: data.totals.customers.toLocaleString("en-US") }
        ]}
        chart={<Card title="Returning customer rate"><TimeSeriesChart title="Returning customer rate" current={data.rows.flatMap(r => r.returning_customer_rate == null ? [] : [{ label: calendarLabel(r.date), value: r.returning_customer_rate }])} formatValue={formatPercent} /></Card>}
        table={<>

      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Customers</th>
              <th className="px-4 py-2.5 text-right">Returning</th>
              <th className="px-4 py-2.5 text-right">Returning rate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{calendarLabel(r.date)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.customers}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.returning_customers}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{formatPercent(r.returning_customer_rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTableCard>
        </>} />
    </div>
  );
}

function SessionsView({ period, data, fmtInt }: { period: string; data: SessionsReportResponse; fmtInt: (v: number) => string }) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <StatCard label="Sessions" hint="One browser session per UTC day. The same visitor can have multiple sessions." value={data.totals.sessions.toLocaleString("en-US")} />
        <StatCard label="Reporting buckets" value={String(data.rows.length)} />
      </div>
      <Card title="Sessions over time">
        <TimeSeriesChart
          title="Sessions over time"
          current={data.rows.map((r) => ({ label: r.date, value: r.sessions }))}
          formatValue={fmtInt}
          height={180}
        />
      </Card>
      <DataTableCard period={period} empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Sessions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 text-fg">{calendarLabel(r.date)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{r.sessions}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTableCard>
    </div>
  );
}

function LowStockView({ data }: { data: LowStockReportResponse }) {
  if (!data.rows.length) return <EmptyState title="No low stock items" description="No stock levels match the current filters." />;
  return (
    <ReportExplorer slug="low-stock" additionalColumns="SKU, location and incoming stock" initialView="table" querySpec={buildReportQuerySpec({ slug: "low-stock", dimension: "variant", metrics: ["available", "threshold"] })}
      metrics={[{ id: "items", group: "Inventory", label: "Items below alert", currentText: String(data.rows.length) },
        { id: "location", group: "Inventory", label: "Location", currentText: [...new Set(data.rows.map(r => r.location))].join(", ") }]}
      chart={<Card title="Ready to sell"><HorizontalBarList items={data.rows.slice(0, 5).map(r => ({ id: r.variant_id + r.location_id, label: r.product_title + " · " + r.variant_title, value: r.available, formattedValue: String(r.available) }))} /></Card>}
      table={<DataTableCard empty={data.rows.length === 0}>
      <table className="w-full border-collapse text-left text-sm tabular-nums">
        <thead>
          <tr className="border-b border-line text-xs font-medium text-muted">
            <th className="px-4 py-2.5">Product</th>
            <th data-extra-column className="px-4 py-2.5">SKU</th>
            <th data-extra-column className="px-4 py-2.5">Location</th>
            <th className="px-4 py-2.5 text-right">Ready to sell</th>
            <th className="px-4 py-2.5 text-right">Alert at</th>
            <th data-extra-column className="px-4 py-2.5 text-right">On the way</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.rows.map((r) => (
            <tr key={`${r.variant_id}:${r.location_id}`} className="hover:bg-hover">
              <td className="px-4 py-2.5 text-fg">{r.product_title}{r.variant_title && " · " + r.variant_title}</td>
              <td data-extra-column className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>
              <td data-extra-column className="px-4 py-2.5 text-muted">{r.location}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-fg">{r.available}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.threshold}</td>
              <td data-extra-column className="px-4 py-2.5 text-right tabular-nums text-muted">{r.incoming}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DataTableCard>} />
  );
}

function DataTableCard({ empty, children, period }: { period?: string; empty: boolean; children: React.ReactNode }) {
  if (empty) {
    return (
      <EmptyState
        title="No rows for this selection"
        description="Try widening the date range or adjusting filters."
      />
    );
  }
  return (
    <section className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
      <div className="min-w-0 max-w-full overflow-x-auto [&_thead_th]:font-normal">{children}</div>
      {period && <p className="border-t border-line px-4 py-3 text-[13px] text-muted">{period}</p>}
    </section>
  );
}

type CohortTotals = {
  customers: number;
  firstOrderRevenueMinor: number;
  totalRevenueMinor: number;
  ltvMinor: number;
};

type CustomerCohortsReport = {
  totals: CohortTotals;
  cohorts: Array<CohortTotals & {
    cohortMonth: string;
    periods: Array<{
      monthOffset: number;
      activeCustomers: number;
      orders: number;
      revenueMinor: number;
      retentionBps: number;
    }>;
  }>;
};

function CustomerCohortsView({ period, data, fmtMoney }: { period: string; data: CustomerCohortsReport; fmtMoney: (v: number) => string }) {
  const months = Array.from({ length: data.cohorts.reduce((max, c) => Math.max(max, ...c.periods.map(p => p.monthOffset + 1)), 0) }, (_, i) => i);
  const values = (row: CohortTotals) => (
    <>
      <td>{row.customers.toLocaleString("en-US")}</td>
      <td data-extra-column>{fmtMoney(row.firstOrderRevenueMinor)}</td>
      <td>{fmtMoney(row.totalRevenueMinor)}</td>
      <td>{fmtMoney(row.ltvMinor)}</td>
    </>
  );
  return (
    <ReportExplorer slug="customer-cohorts" additionalColumns="First order revenue, first purchase month and totals" initialView="table"
      querySpec={buildReportQuerySpec({ slug: "customer-cohorts", dimension: "cohort_month", metrics: ["customers", "total_revenue", "ltv"] })}
      metrics={[
        { id: "customers", group: "Customers", initiallyHidden: true, label: "Customers", currentText: data.totals.customers.toLocaleString("en-US") },
        { id: "sales", group: "Sales", initiallyHidden: true, label: "Sales to date", currentText: fmtMoney(data.totals.totalRevenueMinor) },
        { id: "value", group: "Sales", initiallyHidden: true, label: "Value per customer", currentText: fmtMoney(data.totals.ltvMinor) },
      ]}
      chart={<Card title="Customers by cohort"><HorizontalBarList items={data.cohorts.map(c => ({ id: c.cohortMonth, label: c.cohortMonth,
        value: c.customers, formattedValue: c.customers.toLocaleString("en-US") }))} /></Card>}
      table={<DataTableCard period={period} empty={!data.cohorts.length}>
      <table className="w-full border-collapse whitespace-nowrap text-right text-sm tabular-nums [&_td]:px-4 [&_td]:py-2.5 [&_th]:px-4 [&_th]:py-2.5">
        <caption className="px-4 py-3 text-left text-sm whitespace-normal text-muted">
          <span className="block max-w-[calc(100vw-4.5rem)]">
            Month 0 is the first purchase month. Each percentage shows the share of customers who ordered that month.
            A dash marks months beyond the selected range.
          </span>
        </caption>
        <thead className="border-b border-line text-xs text-muted">
          <tr>
            <th scope="col" className="text-left">Cohort</th>
            <th scope="col">Customers</th>
            <th data-extra-column scope="col">First order revenue</th>
            <th scope="col">Sales to date</th>
            <th scope="col">Value per customer</th>
            {months.map((month) => <th key={month} data-extra-column={month === 0 || undefined} scope="col">Month {month}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.cohorts.map((c) => (
            <tr key={c.cohortMonth} className="hover:bg-hover">
              <th scope="row" className="sticky left-0 bg-surface text-left font-medium">{new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(c.cohortMonth.slice(0, 7) + "-01T00:00:00Z"))}</th>
              {values(c)}
              {months.map((month) => {
                const period = c.periods.find(p => p.monthOffset === month);
                return period ? (
                  <td key={month} className="relative" data-extra-column={month === 0 || undefined} title={`${period.activeCustomers.toLocaleString("en-US")} active · ${period.orders} orders · ${fmtMoney(period.revenueMinor)}`}>
                    {formatPercent(period.retentionBps / 10000, period.retentionBps % 100 ? 2 : 0)}
                    <span className="sr-only">{period.activeCustomers.toLocaleString("en-US")} active</span>
                  </td>
                ) : <td key={month} data-extra-column={month === 0 || undefined} className="text-muted">—</td>;
              })}
            </tr>
          ))}
        </tbody>
        <tfoot data-extra-column className="border-t border-line-strong bg-surface-strong font-semibold">
          <tr>
            <th scope="row" className="text-left">Summary</th>
            {values(data.totals)}
            <td colSpan={months.length} />
          </tr>
        </tfoot>
      </table>
    </DataTableCard>} />
  );
}

type TaxTotals = {
  currency: string;
  orderCount: number;
  taxableSalesMinor: number;
  shippingTaxMinor: number;
  grossTaxMinor: number;
  refundedTaxMinor: number;
  netTaxLiabilityMinor: number;
  effectiveRateBps: number;
};

type TaxLiabilityReport = {
  note: string;
  totals: TaxTotals[];
  rows: Array<TaxTotals & {
    countryCode: string;
    provinceCode: string;
    taxProvider: string;
    taxesIncluded: boolean;
  }>;
};

function TaxLiabilityView({ period, data }: { period: string; data: TaxLiabilityReport }) {
  const multipleCurrencies = data.totals.length > 1;
  const values = (row: TaxTotals) => (
    <>
      <td data-extra-column={!multipleCurrencies || undefined} className="text-left">{row.currency}</td>
      <td data-extra-column>{row.orderCount.toLocaleString("en-US")}</td>
      <td data-extra-column>{formatMoney(row.taxableSalesMinor, row.currency)}</td>
      <td data-extra-column>{formatMoney(row.shippingTaxMinor, row.currency)}</td>
      <td>{formatMoney(row.grossTaxMinor, row.currency)}</td>
      <td>{formatMoney(row.refundedTaxMinor === 0 ? 0 : -row.refundedTaxMinor, row.currency)}</td>
      <td>{formatMoney(row.netTaxLiabilityMinor, row.currency)}</td>
      <td data-extra-column>{row.taxableSalesMinor === 0 ? "—" : formatPercent(row.effectiveRateBps / 10000, 2)}</td>
    </>
  );
  return (
    <ReportExplorer additionalColumns="Tax basis, provider, effective rate and totals" slug="tax-liability" initialView="table" querySpec={buildReportQuerySpec({ slug: "tax-liability", dimension: "region", metrics: ["gross_tax", "refunded_tax", "net_tax_liability"] })}
      metrics={data.totals.map(row => ({ id: row.currency, label: data.totals.length === 1 ? "Tax collected" : "Tax collected · " + row.currency, group: "Tax", currentText: formatMoney(row.grossTaxMinor, row.currency) }))}
      chart={<div className="grid gap-3 sm:grid-cols-2">{data.totals.map(total => <Card key={total.currency} title={"Tax collected · " + total.currency}>
        <HorizontalBarList items={data.rows.filter(row => row.currency === total.currency).map((row, index) => ({
          id: String(index), label: [row.countryCode, row.provinceCode, row.taxProvider].filter(Boolean).join(" · "),
          value: row.grossTaxMinor, formattedValue: formatMoney(row.grossTaxMinor, row.currency),
        }))} />
      </Card>)}</div>}
      table={<DataTableCard period={period} empty={!data.rows.length}>
      <table className="w-full border-collapse whitespace-nowrap text-right text-sm tabular-nums [&_td]:px-4 [&_td]:py-2.5 [&_th]:px-4 [&_th]:py-2.5">
        <caption className="px-4 py-3 text-left text-sm whitespace-normal text-muted">{data.note}</caption>
        <thead className="border-b border-line text-xs text-muted">
          <tr>
            <th scope="col" className="text-left">Region</th>
            {["Tax provider", "Tax included", "Currency", "Orders", "Taxable sales", "Shipping tax"].map(label =>
              <th key={label} data-extra-column={label !== "Currency" || !multipleCurrencies || undefined} scope="col">{label}</th>)}
            <th scope="col">Collected</th><th scope="col">Refunded</th><th scope="col">Owed</th>
            <th scope="col" data-extra-column>Effective rate</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.rows.map((row) => (
            <tr key={JSON.stringify([row.countryCode, row.provinceCode, row.taxProvider, row.taxesIncluded, row.currency])} className="hover:bg-hover">
              <th scope="row" className="text-left font-medium">{[row.provinceCode, row.countryCode].filter(Boolean).join(", ")}</th>
              <td data-extra-column className="text-left">{row.taxProvider}</td>
              <td data-extra-column className="text-left">{row.taxesIncluded ? "Yes" : "No"}</td>
              {values(row)}
            </tr>
          ))}
        </tbody>
        <tfoot data-extra-column className="border-t border-line-strong bg-surface-strong font-semibold">
          {data.totals.map((row) => (
            <tr key={row.currency}>
              <th scope="row" colSpan={3} className="text-left">Summary</th>
              {values(row)}
            </tr>
          ))}
        </tfoot>
      </table>
    </DataTableCard>} />
  );
}
