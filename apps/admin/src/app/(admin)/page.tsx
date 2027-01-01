import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { CardSkeleton } from "../../components/card-skeleton.tsx";
import type { SessionData } from "../../lib/session.ts";
import { HomeSetupCollapsedPill, HomeSetupGuide } from "../../components/home-setup-guide.tsx";
import { Page } from "../../components/page.tsx";
import { Card, EmptyState, StatCard, StatusBadge, approvalTone, financialTone } from "../../components/ui.tsx";
import { engineOrgFetch } from "../../lib/engine.ts";
import type { AnalyticsOverviewResponse, ApprovalsListResponse, MetricsResponse, OrderListResponse, ProductListResponse } from "../../lib/engine-types.ts";
import { formatDateTime, formatInt, formatMoney } from "../../lib/format.ts";
import { HOME_RANGES, formatMetric, homeReportDays, pickMetric, resolveRange } from "../../lib/home-range.ts";
import { formatCalendarDate } from "../../lib/analytics-helpers.ts";
import { roleLabel } from "../../lib/nav.ts";
import { requireServerSession } from "../../lib/principal.ts";
import type { PaymentsView } from "../../lib/settings-types.ts";
import { buildSetupGuide, hasSetupGuideSteps, resolveSetupGuideMode, setupGuideReads } from "../../lib/setup-guide.ts";
import { getShopTimezone } from "../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Home" };
export const dynamic = "force-dynamic";

export default async function HomePage({ searchParams }: { searchParams: Promise<{ range?: string; setup?: string }> }) {
  const session = await requireServerSession();
  const { principal } = session;
  const query = await searchParams;
  const now = new Date();
  const range = resolveRange(query.range, now);
  const forceInspectSetup = query.setup === "1";
  const metricsQuery = new URLSearchParams({
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    trafficBasis: "completed-purchase-session-days",
    includeOperations: "false",
  });
  // Start all non-timezone reads in parallel with /shop so timezone resolution never blocks the rest of Home.
  const tzPromise = getShopTimezone(session);
  const overviewPromise = tzPromise.then((timeZone) => {
    const days = homeReportDays(range.key, now, timeZone);
    const overviewQuery = new URLSearchParams({
      from: days.from,
      to: days.to,
      timezone: timeZone,
      compare: "none",
      interval: "day",
      cards: "metrics",
    });
    return engineOrgFetch<AnalyticsOverviewResponse>(session, `/reports/overview?${overviewQuery.toString()}`)
      .then((overviewRes) => ({ timeZone, days, overviewRes }));
  });
  const [{ timeZone, days, overviewRes }, recentRes, approvalsRes, metricsRes] = await Promise.all([
    overviewPromise,
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=6"),
    engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
    engineOrgFetch<MetricsResponse>(session, `/metrics?${metricsQuery.toString()}`),
  ]);

  const overview = overviewRes.ok ? overviewRes.data : null;
  const recentOrders = recentRes.ok ? recentRes.data.orders : [];
  const approvals = approvalsRes.ok ? approvalsRes.data.approvals : [];
  const metrics = metricsRes.ok ? metricsRes.data.metrics : [];
  const salesMinor = overview?.metrics.total_sales ?? 0;
  const orderCount = overview?.metrics.orders ?? 0;
  const currency = overview?.currency ?? recentOrders[0]?.currency ?? principal.currency;
  const recentApprovals = approvals.slice(0, 6);
  const totalOrdersCount = Math.max(recentOrders.length, orderCount);
  const guideMode = resolveSetupGuideMode({
    hasVisibleSteps: hasSetupGuideSteps(principal.role, principal.scopes),
    ordersLoaded: recentRes.ok,
    totalOrdersCount,
    forceInspect: forceInspectSetup,
  });
  const failedRead = [overviewRes, recentRes, approvalsRes, metricsRes].find((result) => !result.ok);
  const homeHref = (opts: { rangeKey?: keyof typeof HOME_RANGES; setup?: boolean }) => {
    const q = new URLSearchParams();
    const r = opts.rangeKey ?? range.key;
    if (r !== "7d") q.set("range", r);
    if (opts.setup) q.set("setup", "1");
    const qs = q.toString();
    return qs ? `/?${qs}` : "/";
  };

  return (
    <Page title="Home" subtitle={`${principal.orgName}. Signed in as ${principal.name} (${roleLabel(principal.role)})`}
      primary={{ label: `Review approvals (${formatInt(approvals.length)})`, action: "cm.approval.review", href: "/approvals?status=pending" }}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="Date range" className="flex flex-wrap items-center gap-1.5">
          {(Object.entries(HOME_RANGES) as [keyof typeof HOME_RANGES, { label: string }][]).map(([key, r]) => (
            <Link key={key} href={homeHref({ rangeKey: key, setup: forceInspectSetup })} prefetch={false} aria-current={range.key === key ? "true" : undefined} data-archway-action="home.range"
              className={`rounded-[var(--radius-sm)] border px-3 py-1 text-sm ${range.key === key ? "border-line-strong bg-surface-strong font-medium text-fg" : "border-line text-muted hover:bg-hover"}`}>
              {r.label}
            </Link>
          ))}
          <span className="ml-2 text-xs text-muted">{formatCalendarDate(days.from)} – {formatCalendarDate(days.to)}</span>
        </nav>
        {guideMode === "collapsed" && (
          <HomeSetupCollapsedPill inspectHref={homeHref({ setup: true })} />
        )}
      </div>

      {failedRead && (
        <div role="alert" className="banner banner-err mb-6">
          Could not load some dashboard data: {failedRead.error}
        </div>
      )}

      {guideMode === "expanded" && (
        <Suspense fallback={<CardSkeleton label="Loading setup guide" />}>
          <SetupGuide session={session} forceInspect={forceInspectSetup} dismissHref={homeHref({ setup: false })} />
        </Suspense>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Total sales" value={formatMoney(salesMinor, currency)} hint={range.label} href="/orders" />
        <StatCard label="Orders" value={formatInt(orderCount)} hint={range.label} href="/orders" />
        <StatCard label="Sessions" value={formatMetric(pickMetric(metrics, /sessions?$/))} hint={range.label} href="/reports" />
        <StatCard label="Conversion rate" value={formatMetric(pickMetric(metrics, /conversion/))} hint={range.label} href="/reports" />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card
          title="Pending approvals"
          description="Requests waiting for a second person to approve."
          actions={
            <Link href="/approvals" prefetch={false} className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg">
              View all
            </Link>
          }
        >
          {recentApprovals.length === 0 ? (
            <EmptyState
              title="No pending approvals"
              description="Requests that need review will appear here."
            />
          ) : (
            <ul className="divide-y divide-line">
              {recentApprovals.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <Link
                      href={`/approvals/${item.id}`}
                      prefetch={false}
                      className="block truncate font-mono text-sm font-medium text-fg hover:underline"
                    >
                      {item.action}
                    </Link>
                    <p className="truncate text-xs text-muted">
                      Requested by {item.requester.display} · {formatDateTime(item.createdAt, timeZone)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {item.movesMoney && <StatusBadge label="Money" tone="danger" />}
                    <StatusBadge label={item.status} tone={approvalTone(item.status)} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card
          title="Recent orders"
          description="Latest orders captured in this store."
          actions={
            <Link href="/orders" prefetch={false} className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg">
              View all
            </Link>
          }
        >
          {!recentRes.ok ? (
            <p className="text-sm text-muted">Recent orders are unavailable. Refresh to try again.</p>
          ) : recentOrders.length === 0 ? (
            <EmptyState
              title="No orders yet"
              description="Completed checkouts will appear here automatically."
            />
          ) : (
            <ul className="divide-y divide-line">
              {recentOrders.map((order) => (
                <li key={order.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <Link
                      href={`/orders/${order.number}`}
                      prefetch={false}
                      className="text-sm font-semibold text-fg hover:underline"
                    >
                      #{order.number}
                    </Link>
                    <p className="truncate text-xs text-muted tabular-nums">
                      {order.email} · {formatInt(order.lineCount)} {order.lineCount === 1 ? "item" : "items"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <StatusBadge label={order.financialStatus} tone={financialTone(order.financialStatus)} />
                    <span className="tabular-nums text-sm font-medium text-fg">
                      {formatMoney(order.totals.totalMinor, order.currency)}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Page>
  );
}

async function SetupGuide({ session, forceInspect, dismissHref }: { session: SessionData; forceInspect: boolean; dismissHref: string }) {
  const { role, scopes } = session.principal;
  const reads = setupGuideReads(role, scopes);
  const [productsRes, paymentsRes] = await Promise.all([
    reads.products ? engineOrgFetch<ProductListResponse>(session, "/products?first=1&status=active") : null,
    reads.payments ? engineOrgFetch<PaymentsView>(session, "/payments") : null,
  ]);
  const guide = buildSetupGuide({
    role,
    scopes,
    activeProductsCount: productsRes?.ok ? productsRes.data.products.length : null,
    payments: paymentsRes?.ok ? paymentsRes.data : null,
  });
  return guide.visible ? <HomeSetupGuide guide={guide} forceInspect={forceInspect} dismissHref={dismissHref} /> : null;
}
