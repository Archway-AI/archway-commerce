import type { Metadata } from "next";
import { Card, EmptyState, StatCard, StatusBadge } from "../../../../components/ui.tsx";
import { Page } from "../../../../components/page.tsx";
import { LiveUpdates, ReportsFilterBar } from "./reports-filter.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { MetricValue, MetricsResponse } from "../../../../lib/engine-types.ts";
import { formatDateShort, formatDateTime, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Traffic and orders" };
export const dynamic = "force-dynamic";

type Briefing = MetricsResponse & {
  operations: { orders: number; revenueMinor: string; refundedMinor: string; currency: string };
};

const RANGES = {
  live: { label: "Last 5 minutes", minutes: 5 },
  "7d": { label: "Last 7 days", minutes: 7 * 24 * 60 },
  "30d": { label: "Last 30 days", minutes: 30 * 24 * 60 },
  "90d": { label: "Last 90 days", minutes: 90 * 24 * 60 },
};

function formatMetricLabel(name: string): string {
  const short = name.replace(/^site_traffic\//, "");
  return short.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function formatMetricValue(m: MetricValue): string {
  if (m.value === null) return "No data";
  if (m.state === "count") return m.value.toLocaleString("en-US");
  return `${(m.value * 100).toFixed(2)}%`;
}

export default async function TrafficAndOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; trafficBasis?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;
  const rangeKey = params.range && Object.hasOwn(RANGES, params.range) ? params.range as keyof typeof RANGES : "7d";
  const range = RANGES[rangeKey];
  const live = rangeKey === "live";
  const basis =
    params.trafficBasis === "purchase-session-days" ||
    params.trafficBasis === "completed-purchase-session-days"
      ? params.trafficBasis
      : "completed-purchase-session-days";

  const to = new Date();
  const from = new Date(to.getTime() - range.minutes * 60_000);

  const metricsQuery = new URLSearchParams({
    from: from.toISOString(),
    to: to.toISOString(),
    trafficBasis: basis,
  });
  const [metricsRes, timeZone] = await Promise.all([
    engineOrgFetch<Briefing>(session, `/metrics?${metricsQuery.toString()}`),
    getShopTimezone(session),
  ]);

  const metrics = metricsRes.ok ? metricsRes.data.metrics : [];
  const operations = metricsRes.ok ? metricsRes.data.operations : null;
  const subtitle = live
    ? `${range.label} · Updated ${formatDateTime(to.toISOString(), timeZone)}`
    : `${formatDateShort(from.toISOString(), timeZone)} – ${formatDateShort(to.toISOString(), timeZone)}`;

  return (
    <Page
      title={live ? "Live view" : "Traffic and orders"}
      breadcrumb={[{ label: "Reports", href: "/reports" }]}
      subtitle={subtitle}
      secondary={live ? [<LiveUpdates key="updates" />] : []}
    >
    <div className="space-y-6">

      <Card>
        <ReportsFilterBar
          key={`${rangeKey}:${basis}`}
          initialRange={rangeKey}
          initialBasis={basis}
          ranges={Object.entries(RANGES).map(([value, r]) => ({ value, label: r.label }))}
        />
      </Card>

      {!metricsRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load traffic metrics: {metricsRes.error}
        </div>
      )}

      {operations && (
        <div className="grid gap-4 sm:grid-cols-3">
          <StatCard label="Orders placed" value={String(operations.orders)} href="/orders" />
          <StatCard label="Revenue" hint={`After refunds · ${operations.currency}`} value={formatMoney(operations.revenueMinor, operations.currency)} />
          <StatCard label="Total refunded" value={formatMoney(operations.refundedMinor, operations.currency)} />
        </div>
      )}

      {metricsRes.ok && <Card
        title="Site traffic & funnel metrics"
        description="Sessions and visitors are counted once per UTC day. Rates based on small samples are flagged."
      >
        {metrics.length === 0 ? (
          <EmptyState
            title="No metric data returned"
            description="Storefront events will populate page views, sessions, cart additions, and conversion rates here."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th className="pb-2 pr-4">Metric</th>
                  <th className="pb-2 pr-4 text-right">Value</th>
                  <th className="pb-2 pr-4 text-right">Numerator / Denominator</th>
                  <th className="pb-2 text-right">Quality</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {metrics.map((m) => (
                  <tr key={m.metric}>
                    <td className="py-2.5 pr-4">
                      <p className="font-medium text-fg">{formatMetricLabel(m.metric)}</p>
                      <p className="font-mono text-xs text-muted">{m.metric}</p>
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums font-semibold text-fg">
                      {formatMetricValue(m)}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums text-xs text-muted">
                      {m.denominator !== null ? `${m.numerator ?? 0} / ${m.denominator}` : `${m.numerator ?? 0}`}
                    </td>
                    <td className="py-2.5 text-right">
                      <StatusBadge
                        label={m.state}
                        tone={
                          m.state === "ok" || m.state === "count"
                            ? "success"
                            : m.state === "low-sample"
                              ? "warning"
                              : "neutral"
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>}
    </div>
    </Page>
  );
}
