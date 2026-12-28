import { PeriodMenu } from "../reports/period-menu.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { MetricStrip } from "@archwayai/ui/ui";
import { PlainBadge } from "../../../components/badges.tsx";
import { Page } from "../../../components/page.tsx";
import { DATE_PRESETS, formatPercent, resolveDateRange } from "../../../lib/analytics-helpers.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type {
  AbandonedCheckoutListResponse,
  AnalyticsOverviewResponse,
  CustomerListResponse,
  DiscountView,
  NotificationsListResponse,
  SalesByDiscountReportResponse,
} from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import { computeRecoveryRate, reportedSessions, summarizeDiscountCampaigns } from "../../../lib/marketing.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import type { CustomerEventsView } from "../../../lib/settings-types.ts";

export const metadata: Metadata = { title: "Marketing" };
export const dynamic = "force-dynamic";

const card = "rounded-[var(--radius-lg)] border border-line bg-surface p-4";

const actionLink = "inline-flex min-h-8 items-center gap-1.5 rounded-[var(--radius-sm)] border border-line bg-surface px-3 py-1 text-[13px] font-medium text-fg hover:border-line-strong hover:bg-hover";

export default async function MarketingPage({
  searchParams,
}: {
  searchParams: Promise<{ preset?: string; from?: string; to?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;
  const { preset, from, to } = resolveDateRange(params);
  const reportQuery = new URLSearchParams({ from, to });

  const [
    overviewRes,
    discountReportRes,
    discountsRes,
    abandonedRes,
    notificationsRes,
    subscribersRes,
    pixelsRes,
  ] = await Promise.all([
    engineOrgFetch<AnalyticsOverviewResponse>(session, `/reports/overview?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&compare=none&interval=day&cards=metrics,sales_by_channel,returning,sessions`),
    engineOrgFetch<SalesByDiscountReportResponse>(session, `/reports/sales-by-discount?${reportQuery.toString()}`),
    engineOrgFetch<{ discounts: DiscountView[] }>(session, "/discounts?limit=50"),
    engineOrgFetch<AbandonedCheckoutListResponse>(session, "/abandoned-checkouts?limit=5"),
    engineOrgFetch<NotificationsListResponse>(session, "/notifications"),
    engineOrgFetch<CustomerListResponse>(session, "/customers?marketing=subscribed&limit=100"),
    session.principal.role === "agent"
      ? Promise.resolve(null)
      : engineOrgFetch<CustomerEventsView>(session, "/customer-events"),
  ]);

  const overview = overviewRes.ok ? overviewRes.data : null;
  const currency = overview?.currency;
  const discountCurrency = discountReportRes.ok ? discountReportRes.data.currency : null;
  const channels = overview?.cards?.sales_by_channel?.rows ?? [];
  const discounts = discountsRes.ok ? discountsRes.data.discounts : [];
  const discountRows = discountReportRes.ok ? discountReportRes.data.rows : [];
  const campaigns = summarizeDiscountCampaigns(discounts, discountRows);
  const currentCampaigns = campaigns.rows.filter(row => row.status === "active" || row.status === "scheduled");

  const abandonedCounts = abandonedRes.ok ? abandonedRes.data.counts : { all: 0, notRecovered: 0, recovered: 0 };
  const recoveryRate = computeRecoveryRate(abandonedCounts.recovered, abandonedCounts.all);

  const abandonedTemplate = notificationsRes.ok
    ? notificationsRes.data.notifications.find((n) => n.handle === "abandoned_checkout") ?? null
    : null;
  const subscriberCount = subscribersRes.ok ? subscribersRes.data.customers.length : 0;
  const hasMoreSubscribers = subscribersRes.ok ? Boolean(subscribersRes.data.pageInfo.nextCursor) : false;
  const activePixelCount = pixelsRes?.ok ? pixelsRes.data.pixels.filter((p) => p.status === "connected").length : 0;
  const sessions = reportedSessions(overview?.metrics, activePixelCount > 0);

  return (
    <Page
      title="Marketing"
      secondary={[
        <PeriodMenu key="dates" field="preset" value={preset} options={DATE_PRESETS} params={params} />,
        { label: "Customer groups", variant: "outline", action: "segments.view", href: "/segments" },
      ]}
      more={[
        { label: "Full analytics", action: "analytics.view", href: `/analytics?${reportQuery}` },
        { label: "Sales by discount", action: "reports.view", href: `/reports/sales-by-discount?${reportQuery}` },
        { label: "Notifications", action: "notifications.view", href: "/settings/notifications" },
      ]}
      primary={{ label: "Create discount", action: "cm.discount.create", href: "/discounts/new" }}
    >


      <MetricStrip className="mb-4" label="Marketing" data-testid="marketing-kpis" items={[
        { label: "Visits to the store", value: sessions?.toLocaleString(), caption: overview
          ? sessions === null && session.principal.role !== "agent" ? <Link href="/settings/customer-events" className="underline">Check customer events</Link>
          : `${sessions === null ? "" : "Known bots excluded · "}${overview.metrics.orders} orders · ${formatPercent(overview.metrics.returning_customer_rate)} returning customers` : "Report unavailable" },
        { label: "Sales from discounts", value: discountCurrency && discountRows.every(r => Number.isSafeInteger(r.net_sales))
          ? formatMoney(campaigns.attributedNetSalesMinor, discountCurrency) : null,
          caption: discountReportRes.ok ? `${campaigns.attributedOrders} attributed orders · ${discountCurrency ?? "Currency unknown"}` : "Report unavailable" },
        { label: "Email subscribers", value: subscribersRes.ok ? `${subscriberCount}${hasMoreSubscribers ? "+" : ""}` : null,
          caption: <Link className="underline" href="/customers?marketing=subscribed">View current subscribers</Link> },
        { label: "Abandoned checkouts recovered, all time", value: abandonedRes.ok ? `${abandonedCounts.recovered} of ${abandonedCounts.all}` : null,
          caption: abandonedRes.ok && recoveryRate !== null ? `${recoveryRate}% recovered` : abandonedRes.ok ? null : "Count unavailable" },
      ]} />
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
        <section className={card} aria-labelledby="marketing-channels-heading" data-testid="marketing-channels">
          <div className="-mx-4 -mt-4 mb-2 flex items-center justify-between gap-2 border-b border-line px-4 py-3">
            <div>
              <h2 id="marketing-channels-heading" className="text-sm font-medium text-fg">
                Sales by channel
              </h2>
              <p className="text-xs text-muted">{currency ?? "Currency unknown"}</p>
            </div>
            <Link
              href={`/reports/sales-by-channel?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`}
              prefetch={false}
              className={actionLink}
            >
              Full report
            </Link>
          </div>
          {!overview ? <p role="alert">Channel sales unavailable.</p> : channels.length === 0 ? (
            <p className="mt-4 text-sm text-muted">No channel sales recorded in this date range.</p>
          ) : (
            <div className="-mx-4 -mb-4">
              <div className="relative min-w-0 max-w-full overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm [&_th]:h-9 [&_th]:font-normal [&_th]:text-xs [&_th]:text-dim [&_td]:h-11 [&_td:first-child]:pl-4 [&_th:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:last-child]:pr-4">
                  <thead>
                    <tr className="border-b border-line text-muted">
                      <th className="py-1.5 pr-3 font-medium">Channel</th>
                      <th className="py-1.5 px-2 text-right font-medium">Orders</th>
                      <th className="py-1.5 pl-2 text-right font-medium">Net sales</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {channels.map((row) => (
                      <tr key={row.channel}>
                        <td className="py-2 pr-3 text-fg">{row.channel}</td>
                        <td className="py-2 px-2 text-right tabular-nums text-fg">{row.orders}</td>
                        <td className="whitespace-nowrap py-2 pl-2 text-right tabular-nums text-fg">{currency ? formatMoney(row.net_sales, currency) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        <section className={card + " commerce-row-status"} aria-labelledby="marketing-campaigns-heading" data-testid="marketing-campaigns">
          <div className="-mx-4 -mt-4 mb-2 flex items-center justify-between gap-2 border-b border-line px-4 py-3">
            <div>
              <h2 id="marketing-campaigns-heading" className="text-sm font-medium text-fg">
                Active discounts
              </h2>
              <p className="text-xs text-muted">
                {discounts.length >= 50 && "Showing discounts from the first 50 loaded."}
              </p>
            </div>
            <Link
              href="/discounts"
              prefetch={false}
              className={actionLink}
            >
              All discounts
            </Link>
          </div>

          {!discountsRes.ok || !discountReportRes.ok ? <p role="alert">Discount results unavailable.</p> : currentCampaigns.length === 0 ? (
            <div className="mt-4 rounded-[var(--radius-md)] border border-dashed border-line p-4 text-center">

              <p className="mt-1.5 text-sm font-medium text-fg">No active promotions yet</p>
              <p className="mt-0.5 text-xs text-muted">Create a discount code or automatic promotion to measure campaign attribution.</p>
            </div>
          ) : (
            <div className="-mx-4 -mb-4">
              <div className="relative min-w-0 max-w-full overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm [&_th]:h-9 [&_th]:font-normal [&_th]:text-xs [&_th]:text-dim [&_td]:h-11 [&_td:first-child]:pl-4 [&_th:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:last-child]:pr-4">
                  <thead>
                    <tr className="border-b border-line text-muted">
                      <th className="py-1.5 pr-3 font-medium">Discount</th>
                      <th className="py-1.5 px-2 font-medium">Method</th>
                      <th className="py-1.5 px-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {currentCampaigns.slice(0, 8).map((row, idx) => (
                      <tr key={row.id ?? `${row.code ?? row.label}-${idx}`}>
                        <td className="py-2 pr-3">
                          {row.id ? (
                            <Link href={`/discounts/${row.id}`} prefetch={false} className="font-medium text-fg hover:underline">
                              {row.label}
                            </Link>
                          ) : (
                            <span className="font-medium text-fg">{row.label}</span>
                          )}
                          <div className="text-[13px] text-muted">
                            {row.code !== row.label && row.code}
                          </div>
                        </td>
                        <td className="py-2 px-2">{row.method}</td>
                        <td className="py-2 px-2">
                          <PlainBadge
                            label={row.status === "active" ? "Active" : row.status === "scheduled" ? "Scheduled" : "Expired"}
                            tone={row.status === "active" ? "success" : row.status === "scheduled" ? "warning" : "neutral"}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      </div>

        <aside className="min-w-0 space-y-4" data-testid="marketing-automations">
          <section className={card}>
            <h2 className="-mx-4 -mt-4 mb-3 border-b border-line px-4 py-3 font-medium">Abandoned checkout email</h2>
            <p className="commerce-row-status my-3 flex justify-between gap-3 text-sm">Sends to shoppers who left {abandonedTemplate ? <PlainBadge label={abandonedTemplate.enabled ? "On" : "Off"} tone={abandonedTemplate.enabled ? "success" : "neutral"} /> : "Not known"}</p>
            <div className="flex flex-wrap justify-between gap-2">
              <Link href="/abandoned-checkouts" className={actionLink}>Review checkouts</Link>
              <Link href="/settings/notifications/abandoned_checkout" className={actionLink}>Edit email</Link>
            </div>
          </section>
          <section className={card}>
            <h2 className="-mx-4 -mt-4 mb-3 border-b border-line px-4 py-3 font-medium">Tracking</h2>
            <p className="commerce-row-status my-3 flex justify-between text-sm">Pixels <span>{pixelsRes?.ok ? `${activePixelCount} connected` : "Not known"}</span></p>
            <Link href="/settings/customer-events" className={actionLink}>Manage pixels</Link>
          </section>
          <section className={card}>
            <h2 className="-mx-4 -mt-4 mb-3 border-b border-line px-4 py-3 font-medium">Groups</h2>
            <p className="mb-3 flex justify-between text-sm">Saved groups <span>Not known</span></p>
            <div className="flex flex-wrap gap-2">
              <Link href="/segments" className={actionLink}>Open groups</Link>
            </div>
          </section>
        </aside>
      </div>
    </Page>
  );
}
