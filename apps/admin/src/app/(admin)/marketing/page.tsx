import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Mail, Percent, Radio, ShoppingBag, Users } from "lucide-react";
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
import { formatMoney, fractionDigitsForCurrency } from "../../../lib/format.ts";
import { audienceDisplay, promotionDisplay, recoveryDisplay, reportCurrency } from "../../../lib/marketing-display.ts";
import { reportedSessions } from "../../../lib/marketing.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import type { CustomerEventsView } from "../../../lib/settings-types.ts";

export const metadata: Metadata = { title: "Marketing" };
export const dynamic = "force-dynamic";

const card = "rounded-[var(--radius-lg)] border border-line bg-surface p-4";

const actionLink = "inline-flex min-h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border border-line bg-surface px-2 py-1 text-xs font-medium text-fg hover:border-line-strong hover:bg-hover";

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
  const channelCurrency = reportCurrency(overview?.currency, fractionDigitsForCurrency);
  const channels = overview?.cards?.sales_by_channel?.rows ?? null;
  const discounts = discountsRes.ok ? discountsRes.data?.discounts ?? null : null;
  const report = discountReportRes.ok ? discountReportRes.data : null;
  const discountRows = report?.rows ?? null;
  const discountCurrency = reportCurrency(report?.currency, fractionDigitsForCurrency);
  const campaigns = promotionDisplay(discounts, discountRows);
  const recovery = recoveryDisplay(
    abandonedRes.ok ? abandonedRes.data?.counts ?? null : null,
    notificationsRes.ok ? notificationsRes.data?.notifications?.find((n) => n.handle === "abandoned_checkout")?.enabled : undefined,
  );
  const audience = audienceDisplay(
    subscribersRes.ok ? subscribersRes.data : null,
    pixelsRes?.ok ? pixelsRes.data?.pixels ?? null : null,
  );
  const sessions = reportedSessions(overview?.metrics, audience.tracking);

  return (
    <Page
      title="Marketing"
      secondary={[
        { label: "Customer segments", action: "segments.view", href: "/segments" },
        { label: "Full analytics", action: "analytics.view", href: `/analytics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` },
      ]}
      primary={{ label: "Create discount", action: "cm.discount.create", href: "/discounts/new" }}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Date range">
          {DATE_PRESETS.map((p) => {
            const active = preset === p.key;
            return (
              <Link
                key={p.key}
                href={`/marketing?preset=${p.key}`}
                prefetch={false}
                aria-current={active ? "page" : undefined}
                className={`rounded-[var(--radius-sm)] border px-2.5 py-1 text-xs font-medium ${
                  active
                    ? "border-fg bg-surface-strong text-fg"
                    : "border-line bg-surface text-muted hover:bg-hover hover:text-fg"
                }`}
              >
                {p.label}
              </Link>
            );
          })}
        </div>
        <span className="text-xs text-muted">
          Sessions and sales from {from} to {to}. This date range does not apply to subscriber or checkout counts.
        </span>
      </div>

      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="marketing-kpis">
        <div className={card}>
          <div className="text-xs text-muted" title="Storefront & checkout sessions (bot-filtered)">Online sessions</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-fg">
            {sessions?.toLocaleString() ?? "—"}
          </div>
          <div className="mt-1 text-xs text-muted">
            {overview?.metrics
              ? `${overview.metrics.orders.toLocaleString()} orders · Returning: ${formatPercent(overview.metrics.returning_customer_rate)}`
              : "Report unavailable. Try again later."}
          </div>
          {overview && sessions === null && (
            <p className="mt-1 text-xs text-muted">
              No session data.{" "}
              {session.principal.role !== "agent" && (
                <Link href="/settings/customer-events" prefetch={false} className="font-medium text-primary hover:underline">Check customer events</Link>
              )}
            </p>
          )}
        </div>

        <div className={card}>
          <div className="text-xs text-muted">Sales from discounts</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-fg">
            {campaigns.attributedNetSalesMinor === null || !discountCurrency
              ? "Unavailable" : formatMoney(campaigns.attributedNetSalesMinor, discountCurrency)}
          </div>
          <div className="mt-1 text-xs text-muted">
            {campaigns.attributedOrders === null ? "Orders unavailable" :
              `${campaigns.attributedOrders} attributed ${campaigns.attributedOrders === 1 ? "order" : "orders"}`}
            {" · "}{campaigns.activeCount === null ? "Status unavailable" : `${campaigns.activeCount} active in the loaded list`}
          </div>
        </div>

        <div className={card}>
          <div className="text-xs text-muted">Email marketing subscribers</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-fg">
            {audience.subscriberCount}
          </div>
          <div className="mt-1 text-xs text-muted">
            <Link href="/customers?marketing=subscribed" prefetch={false} className={actionLink}>
              View subscribed customers
            </Link>
          </div>
        </div>

        <div className={card}>
          <div className="text-xs text-muted">Abandoned checkouts recovered</div>
          <div className="mt-1 text-xl font-semibold tabular-nums text-fg">
            {recovery.summary}
          </div>
          <div className="mt-1 text-xs text-muted">
            {recovery.rate}
          </div>
        </div>
      </div>

      <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className={card} aria-labelledby="marketing-channels-heading" data-testid="marketing-channels">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 id="marketing-channels-heading" className="text-sm font-semibold text-fg">
                Sales by channel
              </h2>
              <p className="text-xs text-muted">Attributed revenue and orders across storefront, draft, and agent channels.</p>
            </div>
            <Link
              href={`/reports/sales-by-channel?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`}
              prefetch={false}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-fg underline-offset-2 hover:underline"
            >
              Report <ArrowRight className="size-3" aria-hidden />
            </Link>
          </div>
          {channels === null ? (
            <p className="mt-4 text-sm text-muted">Channel sales unavailable.</p>
          ) : channels.length === 0 ? (
            <p className="mt-4 text-sm text-muted">No channel sales recorded in this date range.</p>
          ) : (
            <div className="relative mt-3 min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-xs">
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
                      <td className="py-2 pr-3 font-medium text-fg">{row.channel}</td>
                      <td className="py-2 px-2 text-right tabular-nums text-muted">{row.orders ?? "Unavailable"}</td>
                      <td className="whitespace-nowrap py-2 pl-2 text-right tabular-nums text-fg">{channelCurrency ? formatMoney(row.net_sales, channelCurrency) : "Unavailable"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={card} aria-labelledby="marketing-campaigns-heading" data-testid="marketing-campaigns">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 id="marketing-campaigns-heading" className="text-sm font-semibold text-fg">
                Promotions &amp; discount attribution
              </h2>
              <p className="text-xs text-muted">
                {discounts ? `${campaigns.activeCount} active · ${campaigns.scheduledCount} scheduled among ${discounts.length} loaded discounts.` : "Discount list unavailable."}
                {!discountRows && " Sales and orders unavailable."}
              </p>
            </div>
            <Link
              href="/discounts"
              prefetch={false}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-fg underline-offset-2 hover:underline"
            >
              All discounts <ArrowRight className="size-3" aria-hidden />
            </Link>
          </div>

          {campaigns.rows.length === 0 && (!discounts || !discountRows) ? (
            <p className="mt-4 text-sm text-muted">Promotion data incomplete. Check again later.</p>
          ) : campaigns.rows.length === 0 ? (
            <div className="mt-4 rounded-[var(--radius-md)] border border-dashed border-line p-4 text-center">
              <Percent className="mx-auto size-5 text-muted" aria-hidden />
              <p className="mt-1.5 text-sm font-medium text-fg">No active promotions yet</p>
              <p className="mt-0.5 text-xs text-muted">Create a discount code or automatic promotion to measure campaign attribution.</p>
              <Link
                href="/discounts/new"
                prefetch={false}
                className="mt-2.5 inline-flex h-8 items-center rounded-[var(--radius-sm)] bg-primary px-3 text-xs font-semibold text-on-primary hover:bg-primary-hover"
              >
                Create discount
              </Link>
            </div>
          ) : (
            <div className="relative mt-3 min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="py-1.5 pr-3 font-medium">Promotion</th>
                    <th className="py-1.5 px-2 font-medium">Status</th>
                    <th className="py-1.5 px-2 text-right font-medium">Orders</th>
                    <th className="py-1.5 pl-2 text-right font-medium">Net sales</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {campaigns.rows.slice(0, 8).map((row, idx) => (
                    <tr key={row.id ?? `${row.code ?? row.label}-${idx}`}>
                      <td className="py-2 pr-3">
                        {row.id ? (
                          <Link href={`/discounts/${row.id}`} prefetch={false} className="font-medium text-fg hover:underline">
                            {row.label}
                          </Link>
                        ) : (
                          <span className="font-medium text-fg">{row.label}</span>
                        )}
                        <div className="text-[11px] text-muted">
                          {row.code ? `Code: ${row.code}` : row.method}
                        </div>
                      </td>
                      <td className="py-2 px-2">
                        <PlainBadge
                          label={row.status === null ? "Unavailable" : row.status === "active" ? "Active" : row.status === "scheduled" ? "Scheduled" : "Expired"}
                          tone={row.status === "active" ? "success" : row.status === "scheduled" ? "warning" : "neutral"}
                        />
                      </td>
                      <td className="py-2 px-2 text-right tabular-nums text-muted">{row.orders ?? "Unavailable"}</td>
                      <td className="whitespace-nowrap py-2 pl-2 text-right tabular-nums text-fg">
                        {row.netSalesMinor === null || !discountCurrency ? "Unavailable" : formatMoney(row.netSalesMinor, discountCurrency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className={`mb-4 ${card}`} aria-labelledby="marketing-automations-heading" data-testid="marketing-automations">
        <h2 id="marketing-automations-heading" className="text-sm font-semibold text-fg">
          Automations &amp; conversion tracking
        </h2>
        <p className="mt-0.5 text-xs text-muted">
          Follow up on abandoned checkouts, manage tracking, and reach subscribers.
        </p>

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="flex flex-col justify-between rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <ShoppingBag className="size-3.5 text-muted" aria-hidden />
                  Abandoned checkout recovery
                </span>
                <PlainBadge
                  label={recovery.status}
                  tone={recovery.status === "Enabled" ? "success" : "neutral"}
                />
              </div>
              <p className="mt-1.5 text-xs text-muted">
                {recovery.detail}
              </p>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link href="/abandoned-checkouts" prefetch={false} className={actionLink}>
                Review checkouts
              </Link>
              <Link href="/settings/notifications/abandoned_checkout" prefetch={false} className={actionLink}>
                Edit template
              </Link>
            </div>
          </div>

          <div className="flex flex-col justify-between rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Radio className="size-3.5 text-muted" aria-hidden />
                  Events and pixels
                </span>
                <PlainBadge
                  label={audience.activePixels}
                  tone={audience.tracking ? "success" : "neutral"}
                />
              </div>
              <p className="mt-1.5 text-xs text-muted">
                {audience.pixelSummary}
              </p>
            </div>
            <div className="mt-3">
              <Link href="/settings/customer-events" prefetch={false} className={actionLink}>
                Manage pixels
              </Link>
            </div>
          </div>

          <div className="flex flex-col justify-between rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Users className="size-3.5 text-muted" aria-hidden />
                  Audience segments
                </span>
                <PlainBadge label={audience.optedIn} tone="info" />
              </div>
              <p className="mt-1.5 text-xs text-muted">
                Build reusable customer segments from marketing consent, tags, and search filters.
              </p>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link href="/segments" prefetch={false} className={actionLink}>
                Open segments
              </Link>
              <Link href="/settings/notifications" prefetch={false} className={actionLink}>
                <Mail className="size-3" aria-hidden /> Notifications
              </Link>
            </div>
          </div>
        </div>
      </section>

      <div className="rounded-[var(--radius-md)] border border-line bg-surface-subtle px-3.5 py-2.5 text-xs text-muted">
        <p className="font-medium text-fg">Measuring a promotion?</p>
        <p className="mt-1">Compare discount sales across channels and check which customer events your store tracks. For ad spend, open your ad platform.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Link href="/discounts" prefetch={false} className={actionLink}>Discounts</Link>
          <Link href="/reports/sales-by-channel" prefetch={false} className={actionLink}>Sales by channel</Link>
          <Link href="/settings/customer-events" prefetch={false} className={actionLink}>Events and pixels</Link>
        </div>
      </div>
    </Page>
  );
}
