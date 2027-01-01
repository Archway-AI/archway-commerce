import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Download } from "lucide-react";
import { BUTTON_PRIMARY, Page } from "../../../../components/page.tsx";
import { TimeSeriesChart } from "../../../../components/analytics-charts.tsx";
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
import { formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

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
  const locationId = (sp.locationId ?? "").trim();
  const compare = sp.compare ? resolveCompareOption(sp.compare) : "none";
  const targetRaw = (sp.target ?? "").trim();
  const targetNum = targetRaw && Number.isFinite(Number(targetRaw)) ? Number(targetRaw) : null;
  const compareRange = def?.supportsDateRange ? computeComparisonRange(from, to, compare, sp.compareFrom, sp.compareTo) : null;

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
  const compareSummary = compareRange
    ? `${compareRange.label} (${formatCalendarDate(compareRange.from)} to ${formatCalendarDate(compareRange.to)})`
    : null;

  const currency =
    (reportRes.ok && typeof (reportRes.data as { currency?: string | null }).currency === "string"
      ? (reportRes.data as { currency: string }).currency
      : null) ?? session.principal.currency;
  const fmtMoney = (v: number | null | undefined) => formatMoney(v, currency);
  const fmtMoneyAxis = (v: number) => formatMoney(Math.round(v), currency);
  const fmtInt = (v: number) => Math.round(v).toLocaleString("en-US");
  const locations = locationsRes && locationsRes.ok ? locationsRes.data.locations : [];

  return (
    <Page
      title={def?.name ?? slug}
      breadcrumb={[{ label: "Reports", href: "/reports" }]}
      subtitle={def ? def.category : undefined}
      primary={
        <a href={csvHref} download className={BUTTON_PRIMARY}>
          <Download className="size-4" aria-hidden="true" />
          Export CSV
        </a>
      }
    >
    <div className="space-y-5">
      {/* Filter bar (date range / interval / location) */}
      {(def?.supportsDateRange || def?.supportsLocationFilter) && (
        <section className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5">
          <form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {def.supportsDateRange && (
              <>
                <div>
                  <label htmlFor="rpt-preset" className="mb-1 block text-xs font-medium text-muted">
                    Date range
                  </label>
                  <NativeSelect
                    id="rpt-preset"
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
                  <label htmlFor="rpt-from" className="mb-1 block text-xs font-medium text-muted">
                    From
                  </label>
                  <input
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
                  <input
                    id="rpt-to"
                    name="to"
                    type="date"
                    defaultValue={to}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                  />
                </div>
                <div>
                  <label htmlFor="rpt-compare" className="mb-1 block text-xs font-medium text-muted">
                    Compare to
                  </label>
                  <NativeSelect
                    id="rpt-compare"
                    name="compare"
                    defaultValue={compare}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                  >
                    {COMPARE_OPTIONS.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div>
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
                </div>
                {compare === "custom" && (
                  <>
                    <div>
                      <label htmlFor="rpt-cfrom" className="mb-1 block text-xs font-medium text-muted">
                        Compare from
                      </label>
                      <input
                        id="rpt-cfrom"
                        name="compareFrom"
                        type="date"
                        defaultValue={compareRange?.from ?? ""}
                        className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                      />
                    </div>
                    <div>
                      <label htmlFor="rpt-cto" className="mb-1 block text-xs font-medium text-muted">
                        Compare to
                      </label>
                      <input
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
                <NativeSelect
                  id="rpt-interval"
                  name="interval"
                  defaultValue={interval}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                >
                  <option value="day">Day</option>
                  <option value="week">Week</option>
                  <option value="month">Month</option>
                </NativeSelect>
              </div>
            )}

            {def.supportsLocationFilter && (
              <div className="sm:col-span-2">
                <label htmlFor="rpt-location" className="mb-1 block text-xs font-medium text-muted">
                  Location
                </label>
                <NativeSelect
                  id="rpt-location"
                  name="locationId"
                  defaultValue={locationId}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
                >
                  <option value="">All locations</option>
                  {locations.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.name}
                    </option>
                  ))}
                </NativeSelect>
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

      {!reportRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load report: {reportRes.error}
        </div>
      )}

      {reportRes.ok && slug === "sales-over-time" && (
        <SalesOverTimeView
          data={reportRes.data as SalesOverTimeReportResponse}
          prev={prevData as SalesOverTimeReportResponse | null}
          compareSummary={compareSummary}
          targetNum={targetNum}
          querySpec={buildReportQuerySpec({
            slug,
            metrics: ["total_sales", "net_sales", "orders", "units_sold", "discounts", "returns"],
            dimension: "day",
            from,
            to,
            interval,
            compareLabel: compareRange?.label,
            compareFrom: compareRange?.from,
            compareTo: compareRange?.to,
            target: targetRaw || undefined,
          })}
          fmtMoney={fmtMoney}
          fmtMoneyAxis={fmtMoneyAxis}
        />
      )}
      {reportRes.ok && (slug === "sales-by-product" || slug === "sales-by-variant") && (
        <SalesByProductView data={reportRes.data as SalesByProductReportResponse} isVariant={slug === "sales-by-variant"} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "sales-by-discount" && (
        <SalesByDiscountView data={reportRes.data as SalesByDiscountReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "sales-by-channel" && (
        <SalesByChannelView data={reportRes.data as SalesByChannelReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "orders-over-time" && (
        <OrdersOverTimeView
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
            compareLabel: compareRange?.label,
            compareFrom: compareRange?.from,
            compareTo: compareRange?.to,
            target: targetRaw || undefined,
          })}
          fmtInt={fmtInt}
        />
      )}
      {reportRes.ok && slug === "inventory-value" && (
        <InventoryValueView data={reportRes.data as InventoryValueReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "average-order-value" && (
        <AverageOrderValueView data={reportRes.data as AverageOrderValueReportResponse} fmtMoney={fmtMoney} fmtMoneyAxis={fmtMoneyAxis} />
      )}
      {reportRes.ok && slug === "returning-customer-rate" && (
        <ReturningCustomerView data={reportRes.data as ReturningCustomerRateReportResponse} />
      )}
      {reportRes.ok && slug === "customer-cohorts" && (
        <CustomerCohortsView data={reportRes.data as CustomerCohortsReport} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "tax-liability" && (
        <TaxLiabilityView data={reportRes.data as TaxLiabilityReport} />
      )}
      {reportRes.ok && slug === "sessions" && (
        <SessionsView data={reportRes.data as SessionsReportResponse} fmtInt={fmtInt} />
      )}
      {reportRes.ok && slug === "conversion-funnel" && (
        <ConversionFunnelView data={reportRes.data as ConversionFunnelReportResponse} />
      )}
      {reportRes.ok && slug === "profit-by-product" && (
        <ProfitByProductView data={reportRes.data as ProfitByProductReportResponse} fmtMoney={fmtMoney} />
      )}
      {reportRes.ok && slug === "inventory-sell-through" && (
        <InventorySellThroughView data={reportRes.data as InventorySellThroughReportResponse} />
      )}
      {reportRes.ok && slug === "low-stock" && (
        <LowStockView data={reportRes.data as LowStockReportResponse} />
      )}
    </div>
    </Page>
  );
}

function SalesOverTimeView({
  data,
  prev,
  compareSummary,
  targetNum,
  querySpec,
  fmtMoney,
  fmtMoneyAxis,
}: {
  data: SalesOverTimeReportResponse;
  prev: SalesOverTimeReportResponse | null;
  compareSummary: string | null;
  targetNum: number | null;
  querySpec: string;
  fmtMoney: (v: number | null | undefined) => string;
  fmtMoneyAxis: (v: number) => string;
}) {
  const targetMinor = targetNum !== null ? Math.round(targetNum * 100) : null;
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
      currentText: fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0),
      previousText: prev ? fmtMoney(prev.totals.discounts > 0 ? -prev.totals.discounts : 0) : null,
      deltaPct: prev ? computeDelta(data.totals.discounts, prev.totals.discounts) : null,
    },
    {
      id: "returns",
      label: "Returns",
      group: "Adjustments",
      currentText: fmtMoney(data.totals.returns > 0 ? -data.totals.returns : 0),
      previousText: prev ? fmtMoney(prev.totals.returns > 0 ? -prev.totals.returns : 0) : null,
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
            comparison={prev ? prev.rows.map((r) => ({ label: r.date, value: r.total_sales })) : []}
            formatValue={fmtMoneyAxis}
            height={180}
          />
        </Card>
      }
      table={
        <DataTableCard empty={data.rows.length === 0}>
          <table className="w-full border-collapse text-left text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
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
                  <td className="whitespace-nowrap px-4 py-2.5 font-medium text-fg">{formatCalendarDate(r.date)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.discounts > 0 ? -r.discounts : 0)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.returns > 0 ? -r.returns : 0)}</td>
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
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : 0)}</td>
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
  data,
  isVariant,
  fmtMoney,
}: {
  data: SalesByProductReportResponse;
  isVariant: boolean;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Units sold" value={data.totals.units_sold.toLocaleString("en-US")} />
        <StatCard label="Gross sales" value={fmtMoney(data.totals.gross_sales)} />
        <StatCard label="Discounts" value={fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)} />
        <StatCard label="Net sales" value={fmtMoney(data.totals.net_sales)} />
      </div>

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

      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Product</th>
              {isVariant && <th className="px-4 py-2.5">Variant</th>}
              {isVariant && <th className="px-4 py-2.5">SKU</th>}
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Units sold</th>
              <th className="px-4 py-2.5 text-right">Gross sales</th>
              <th className="px-4 py-2.5 text-right">Discounts</th>
              <th className="px-4 py-2.5 text-right">Returns</th>
              <th className="px-4 py-2.5 text-right">Net sales</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r, idx) => (
              <tr key={r.product_id ?? r.variant_id ?? idx} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{r.product_title}</td>
                {isVariant && <td className="px-4 py-2.5 text-muted">{r.variant_title ?? "—"}</td>}
                {isVariant && <td className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>}
                <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.discounts > 0 ? -r.discounts : 0)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.returns > 0 ? -r.returns : 0)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.net_sales)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={isVariant ? 3 : 1}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">—</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : 0)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.net_sales)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
    </div>
  );
}

function SalesByDiscountView({
  data,
  fmtMoney,
}: {
  data: SalesByDiscountReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Discounted orders" value={data.totals.orders.toLocaleString("en-US")} />
        <StatCard label="Total discounts" value={fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)} />
        <StatCard label="Net sales" value={fmtMoney(data.totals.net_sales)} />
        <StatCard label="Total sales" value={fmtMoney(data.totals.total_sales)} />
      </div>

      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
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
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.discounts > 0 ? -r.discounts : 0)}</td>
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
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)}</td>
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
  data,
  fmtMoney,
}: {
  data: SalesByChannelReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Channels" value={String(data.rows.length)} />
        <StatCard label="Orders" value={data.totals.orders.toLocaleString("en-US")} />
        <StatCard label="Net sales" value={fmtMoney(data.totals.net_sales)} />
        <StatCard label="Total sales" value={fmtMoney(data.totals.total_sales)} />
      </div>

      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Sales channel</th>
              <th className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Units sold</th>
              <th className="px-4 py-2.5 text-right">Gross sales</th>
              <th className="px-4 py-2.5 text-right">Discounts</th>
              <th className="px-4 py-2.5 text-right">Returns</th>
              <th className="px-4 py-2.5 text-right">Total sales</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={`${r.channel_type}:${r.channel}`} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{r.channel}</td>
                <td className="px-4 py-2.5">
                  <StatusBadge label={r.channel_type} tone={r.channel_type === "agent" ? "info" : "neutral"} />
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.orders}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.gross_sales)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.discounts > 0 ? -r.discounts : 0)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{fmtMoney(r.returns > 0 ? -r.returns : 0)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.total_sales)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={2}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.orders}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.units_sold}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.gross_sales)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.discounts > 0 ? -data.totals.discounts : 0)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.returns > 0 ? -data.totals.returns : 0)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.total_sales)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
    </div>
  );
}

function OrdersOverTimeView({
  data,
  prev,
  compareSummary,
  targetNum,
  querySpec,
  fmtInt,
}: {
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
      label: "Total orders",
      group: "Orders",
      currentText: data.totals.orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.orders, prev.totals.orders) : null,
      targetMet: targetNum !== null ? data.totals.orders >= targetNum : null,
    },
    {
      id: "active_orders",
      label: "Active orders",
      group: "Orders",
      currentText: data.totals.active_orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.active_orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.active_orders, prev.totals.active_orders) : null,
    },
    {
      id: "cancelled_orders",
      label: "Cancelled",
      group: "Orders",
      currentText: data.totals.cancelled_orders.toLocaleString("en-US"),
      previousText: prev ? prev.totals.cancelled_orders.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.cancelled_orders, prev.totals.cancelled_orders) : null,
    },
    {
      id: "units_sold",
      label: "Units sold",
      group: "Volume",
      currentText: data.totals.units_sold.toLocaleString("en-US"),
      previousText: prev ? prev.totals.units_sold.toLocaleString("en-US") : null,
      deltaPct: prev ? computeDelta(data.totals.units_sold, prev.totals.units_sold) : null,
    },
  ];
  return (
    <ReportExplorer
      slug="orders-over-time"
      querySpec={querySpec}
      metrics={metrics}
      compareSummary={compareSummary}
      targetText={targetNum !== null ? fmtInt(targetNum) : null}
      chart={
        <Card title="Orders over time">
          <TimeSeriesChart
            title="Orders over time"
            current={data.rows.map((r) => ({ label: r.date, value: r.orders }))}
            comparison={prev ? prev.rows.map((r) => ({ label: r.date, value: r.orders })) : []}
            formatValue={fmtInt}
            height={180}
          />
        </Card>
      }
      table={
        <DataTableCard empty={data.rows.length === 0}>
          <table className="w-full border-collapse text-left text-sm tabular-nums">
            <thead>
              <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5 text-right">Orders</th>
                <th className="px-4 py-2.5 text-right">Active</th>
                <th className="px-4 py-2.5 text-right">Paid</th>
                <th className="px-4 py-2.5 text-right">Cancelled</th>
                <th className="px-4 py-2.5 text-right">Units sold</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.rows.map((r) => (
                <tr key={r.date} className="hover:bg-hover">
                  <td className="whitespace-nowrap px-4 py-2.5 font-medium text-fg">{formatCalendarDate(r.date)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{r.orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.active_orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.paid_orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.cancelled_orders}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.units_sold}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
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
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Inventory value" value={fmtMoney(data.totals.inventory_value)} hint="Valued at variant price" />
        <StatCard label="On hand" value={data.totals.on_hand.toLocaleString("en-US")} />
        <StatCard label="Available" value={data.totals.available.toLocaleString("en-US")} />
        <StatCard label="Incoming" value={data.totals.incoming.toLocaleString("en-US")} />
      </div>

      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Product</th>
              <th className="px-4 py-2.5">Variant</th>
              <th className="px-4 py-2.5">SKU</th>
              <th className="px-4 py-2.5">Location</th>
              <th className="px-4 py-2.5 text-right">Price</th>
              <th className="px-4 py-2.5 text-right">On hand</th>
              <th className="px-4 py-2.5 text-right">Available</th>
              <th className="px-4 py-2.5 text-right">Incoming</th>
              <th className="px-4 py-2.5 text-right">Inventory value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={`${r.variant_id}:${r.location_id}`} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{r.product_title}</td>
                <td className="px-4 py-2.5 text-muted">{r.variant_title}</td>
                <td className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>
                <td className="px-4 py-2.5 text-muted">{r.location}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(r.price)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.on_hand}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.available}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.incoming}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{fmtMoney(r.inventory_value)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong bg-surface-strong font-semibold text-fg">
              <td className="px-4 py-2.5" colSpan={5}>Summary</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.on_hand}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.available}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{data.totals.incoming}</td>
              <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(data.totals.inventory_value)}</td>
            </tr>
          </tfoot>
        </table>
      </DataTableCard>
    </div>
  );
}

function AverageOrderValueView({
  data,
  fmtMoney,
  fmtMoneyAxis,
}: {
  data: AverageOrderValueReportResponse;
  fmtMoney: (v: number | null | undefined) => string;
  fmtMoneyAxis: (v: number) => string;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Average order value" value={data.totals.average_order_value !== null ? fmtMoney(data.totals.average_order_value) : "—"} />
        <StatCard label="Orders" value={data.totals.orders.toLocaleString("en-US")} />
        <StatCard label="Total sales" value={fmtMoney(data.totals.total_sales)} />
      </div>
      <Card title="Average order value over time">
        <TimeSeriesChart
          title="Average order value over time"
          current={data.rows.filter((r) => r.average_order_value !== null).map((r) => ({ label: r.date, value: r.average_order_value! }))}
          formatValue={fmtMoneyAxis}
          height={180}
        />
      </Card>
      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Orders</th>
              <th className="px-4 py-2.5 text-right">Total sales</th>
              <th className="px-4 py-2.5 text-right">Average order value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{formatCalendarDate(r.date)}</td>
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
    </div>
  );
}

function ReturningCustomerView({ data }: { data: ReturningCustomerRateReportResponse }) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Returning customer rate" value={formatPercent(data.totals.returning_customer_rate)} />
        <StatCard label="Returning customers" value={data.totals.returning_customers.toLocaleString("en-US")} />
        <StatCard label="Total ordering customers" value={data.totals.customers.toLocaleString("en-US")} />
      </div>
      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Customers</th>
              <th className="px-4 py-2.5 text-right">Returning</th>
              <th className="px-4 py-2.5 text-right">Returning rate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{formatCalendarDate(r.date)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.customers}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.returning_customers}</td>
                <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-fg">{formatPercent(r.returning_customer_rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </DataTableCard>
    </div>
  );
}

function SessionsView({ data, fmtInt }: { data: SessionsReportResponse; fmtInt: (v: number) => string }) {
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        <StatCard label="Total sessions" value={data.totals.sessions.toLocaleString("en-US")} />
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
      <DataTableCard empty={data.rows.length === 0}>
        <table className="w-full border-collapse text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5 text-right">Sessions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((r) => (
              <tr key={r.date} className="hover:bg-hover">
                <td className="px-4 py-2.5 font-medium text-fg">{formatCalendarDate(r.date)}</td>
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
  return (
    <DataTableCard empty={data.rows.length === 0}>
      <table className="w-full border-collapse text-left text-sm tabular-nums">
        <thead>
          <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
            <th className="px-4 py-2.5">Product</th>
            <th className="px-4 py-2.5">Variant</th>
            <th className="px-4 py-2.5">SKU</th>
            <th className="px-4 py-2.5">Location</th>
            <th className="px-4 py-2.5 text-right">Available</th>
            <th className="px-4 py-2.5 text-right">Threshold</th>
            <th className="px-4 py-2.5 text-right">Incoming</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.rows.map((r) => (
            <tr key={`${r.variant_id}:${r.location_id}`} className="hover:bg-hover">
              <td className="px-4 py-2.5 font-medium text-fg">{r.product_title}</td>
              <td className="px-4 py-2.5 text-muted">{r.variant_title}</td>
              <td className="px-4 py-2.5 font-mono text-xs text-muted">{r.sku ?? "—"}</td>
              <td className="px-4 py-2.5 text-muted">{r.location}</td>
              <td className="px-4 py-2.5 text-right tabular-nums font-semibold text-danger">{r.available}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.threshold}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-muted">{r.incoming}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DataTableCard>
  );
}

function DataTableCard({ empty, children }: { empty: boolean; children: React.ReactNode }) {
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
      <div className="min-w-0 max-w-full overflow-x-auto">{children}</div>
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

function CustomerCohortsView({ data, fmtMoney }: { data: CustomerCohortsReport; fmtMoney: (v: number) => string }) {
  const months = Array.from({ length: data.cohorts.reduce((max, c) => Math.max(max, c.periods.length), 0) }, (_, i) => i);
  const values = (row: CohortTotals) => (
    <>
      <td>{row.customers.toLocaleString("en-US")}</td>
      <td>{fmtMoney(row.firstOrderRevenueMinor)}</td>
      <td>{fmtMoney(row.totalRevenueMinor)}</td>
      <td>{fmtMoney(row.ltvMinor)}</td>
    </>
  );
  return (
    <DataTableCard empty={!data.cohorts.length}>
      <table className="w-full border-collapse whitespace-nowrap text-right text-sm tabular-nums [&_td]:px-4 [&_td]:py-2.5 [&_th]:px-4 [&_th]:py-2.5">
        <caption className="px-4 py-3 text-left text-sm whitespace-normal text-muted">
          Month 0 is the first purchase month. Each cell shows the share and count of customers who ordered that month.
          A dash marks months beyond the selected range.
        </caption>
        <thead className="border-b border-line bg-surface-strong text-xs text-muted">
          <tr>
            <th scope="col" className="text-left">Cohort</th>
            <th scope="col">Customers</th>
            <th scope="col">First order revenue</th>
            <th scope="col">Total revenue</th>
            <th scope="col">LTV</th>
            {months.map((month) => <th key={month} scope="col">Month {month}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.cohorts.map((c) => (
            <tr key={c.cohortMonth} className="hover:bg-hover">
              <th scope="row" className="sticky left-0 bg-surface text-left font-medium">{c.cohortMonth}</th>
              {values(c)}
              {months.map((month) => {
                const period = c.periods[month];
                return period ? (
                  <td key={month} title={`${period.orders} orders · ${fmtMoney(period.revenueMinor)}`}>
                    {formatPercent(period.retentionBps / 10000, 2)}
                    <span className="block text-xs text-muted">{period.activeCustomers.toLocaleString("en-US")} active</span>
                  </td>
                ) : <td key={month} className="text-muted">—</td>;
              })}
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t border-line-strong bg-surface-strong font-semibold">
          <tr>
            <th scope="row" className="text-left">Summary</th>
            {values(data.totals)}
            <td colSpan={months.length} />
          </tr>
        </tfoot>
      </table>
    </DataTableCard>
  );
}

type TaxBasisSource = "recorded" | "mixed_historical";

type TaxTotals = {
  currency: string;
  orderCount: number;
  grossSalesMinor?: number | string;
  taxableSalesMinor: number | string;
  unclassifiedSalesMinor?: string | number | null | undefined;
  basisSource?: TaxBasisSource;
  shippingTaxMinor: number | string;
  grossTaxMinor: number | string;
  refundedTaxMinor: number | string;
  netTaxLiabilityMinor: number | string;
  effectiveRateBps: number;
};

type TaxLiabilityReport = {
  note: string;
  basisSource?: TaxBasisSource;
  unclassifiedSalesMinor?: string | number | null | undefined;
  totals: TaxTotals[];
  rows: Array<TaxTotals & {
    countryCode: string;
    provinceCode: string;
    taxProvider: string;
    taxesIncluded: boolean;
  }>;
};

function isNonZeroMinor(value: string | number | null | undefined): boolean {
  if (value === undefined || value === null || value === "") return false;
  try {
    return BigInt(typeof value === "number" ? Math.trunc(value) : value.trim()) !== 0n;
  } catch {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed !== 0;
  }
}

function TaxLiabilityView({ data }: { data: TaxLiabilityReport }) {
  const showGrossSales = data.rows.some((r) => r.grossSalesMinor !== undefined) || data.totals.some((r) => r.grossSalesMinor !== undefined);
  const hasUnclassifiedAmount =
    isNonZeroMinor(data.unclassifiedSalesMinor) ||
    data.rows.some((r) => isNonZeroMinor(r.unclassifiedSalesMinor)) ||
    data.totals.some((t) => isNonZeroMinor(t.unclassifiedSalesMinor));
  const hasMixedHistorical =
    data.basisSource === "mixed_historical" ||
    data.rows.some((r) => r.basisSource === "mixed_historical") ||
    data.totals.some((t) => t.basisSource === "mixed_historical") ||
    hasUnclassifiedAmount;
  const hasRecordedBasis =
    !hasMixedHistorical &&
    (data.basisSource === "recorded" ||
      data.rows.some((r) => r.basisSource === "recorded") ||
      data.totals.some((t) => t.basisSource === "recorded"));
  const showUnclassifiedColumn = hasMixedHistorical;

  const unclassifiedSummary = data.totals
    .filter((t) => isNonZeroMinor(t.unclassifiedSalesMinor))
    .map((t) => formatMoney(t.unclassifiedSalesMinor, t.currency));

  const values = (row: TaxTotals) => {
    const rowMixed = row.basisSource === "mixed_historical" || isNonZeroMinor(row.unclassifiedSalesMinor);
    return (
      <>
        <td className="text-left">{row.currency}</td>
        <td>{row.orderCount.toLocaleString("en-US")}</td>
        {showGrossSales && <td>{formatMoney(row.grossSalesMinor ?? 0, row.currency)}</td>}
        <td>{formatMoney(row.taxableSalesMinor, row.currency)}</td>
        {showUnclassifiedColumn && (
          <>
            <td>{formatMoney(row.unclassifiedSalesMinor ?? 0, row.currency)}</td>
            <td className="text-left">
              <StatusBadge
                label={rowMixed ? "Mixed historical" : "Verified"}
                tone={rowMixed ? "warning" : "success"}
              />
            </td>
          </>
        )}
        <td>{formatMoney(row.shippingTaxMinor, row.currency)}</td>
        <td>{formatMoney(row.grossTaxMinor, row.currency)}</td>
        <td>{formatMoney(row.refundedTaxMinor, row.currency)}</td>
        <td className="font-semibold">{formatMoney(row.netTaxLiabilityMinor, row.currency)}</td>
        <td>{formatPercent(row.effectiveRateBps / 10000, 2)}</td>
      </>
    );
  };

  return (
    <div className="space-y-4">
      {data.rows.length > 0 && hasMixedHistorical && (
        <div role="status" data-testid="tax-basis-callout" className="banner banner-warn space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge label="Unclassified historical sales" tone="warning" />
            {unclassifiedSummary.length > 0 ? (
              <span className="text-xs font-medium text-fg tabular-nums">
                {unclassifiedSummary.join(" · ")} unclassified
              </span>
            ) : isNonZeroMinor(data.unclassifiedSalesMinor) ? (
              <span className="text-xs font-medium text-fg tabular-nums">
                {formatMoney(data.unclassifiedSalesMinor, data.totals[0]?.currency ?? data.rows[0]?.currency ?? "USD")} unclassified
              </span>
            ) : null}
          </div>
          <p className="text-xs text-fg">
            Some orders in this period predate line-level tax classification. Unclassified historical sales are shown separately from verified line-recorded taxable sales so estimates are never confused with recorded tax bases.
          </p>
        </div>
      )}
      {data.rows.length > 0 && hasRecordedBasis && (
        <div role="status" data-testid="tax-basis-callout" className="banner banner-ok flex flex-wrap items-center gap-2">
          <StatusBadge label="Verified line-recorded taxable sales" tone="success" />
          <span className="text-xs text-fg">
            All taxable sales in this period come from recorded line-level tax classifications.
          </span>
        </div>
      )}
      <DataTableCard empty={!data.rows.length}>
        <table className="w-full border-collapse whitespace-nowrap text-right text-sm tabular-nums [&_td]:px-4 [&_td]:py-2.5 [&_th]:px-4 [&_th]:py-2.5">
          <caption className="px-4 py-3 text-left text-sm whitespace-normal text-muted">{data.note}</caption>
          <thead className="border-b border-line bg-surface-strong text-xs text-muted">
            <tr>
              {["Country", "State / province", "Tax provider", "Tax included", "Currency"].map((label) => (
                <th key={label} scope="col" className="text-left">{label}</th>
              ))}
              {[
                "Orders",
                ...(showGrossSales ? ["Gross sales"] : []),
                "Taxable sales",
                ...(showUnclassifiedColumn ? ["Unclassified historical sales", "Tax basis"] : []),
                "Shipping tax",
                "Gross tax",
                "Refunded tax",
                "Net liability",
                "Effective rate",
              ].map((label) => (
                <th key={label} scope="col" className={label === "Tax basis" ? "text-left" : undefined}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {data.rows.map((row) => (
              <tr key={JSON.stringify([row.countryCode, row.provinceCode, row.taxProvider, row.taxesIncluded, row.currency])} className="hover:bg-hover">
                <th scope="row" className="text-left font-medium">{row.countryCode}</th>
                <td className="text-left">{row.provinceCode}</td>
                <td className="text-left">{row.taxProvider}</td>
                <td className="text-left">{row.taxesIncluded ? "Yes" : "No"}</td>
                {values(row)}
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-line-strong bg-surface-strong font-semibold">
            {data.totals.map((row) => (
              <tr key={row.currency}>
                <th scope="row" colSpan={4} className="text-left">Summary</th>
                {values(row)}
              </tr>
            ))}
          </tfoot>
        </table>
      </DataTableCard>
    </div>
  );
}
