import type { Metadata } from "next";
import { MetricStrip } from "@archwayai/ui/ui";
import { actionLabel } from "../../lib/action-label.ts";
import { RecentOrders } from "./recent-orders.tsx";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { CardSkeleton } from "../../components/card-skeleton.tsx";
import type { SessionData } from "../../lib/session.ts";
import { HomeSetupGuide } from "../../components/home-setup-guide.tsx";
import { BUTTON_OUTLINE, Page } from "../../components/page.tsx";
import { Card, EmptyState } from "../../components/ui.tsx";
import { engineOrgFetch } from "../../lib/engine.ts";
import type { AnalyticsOverviewResponse, ApprovalsListResponse, LowStockReportResponse, MetricsResponse, OrderPeriodSummaryResponse, OrderListResponse, ProductListResponse } from "../../lib/engine-types.ts";
import { relativeDate } from "../../lib/relative.ts";
import { formatApprovalAmount, formatInt, formatMoney } from "../../lib/format.ts";
import { HOME_RANGES, formatMetric, homeReportDays, pickMetric, resolveRange } from "../../lib/home-range.ts";
import { RangeMenu } from "../../components/range-menu.tsx";
import { requireServerSession } from "../../lib/principal.ts";
import type { PaymentsView } from "../../lib/settings-types.ts";
import { buildSetupGuide, hasSetupGuideSteps, resolveSetupGuideMode, setupGuideReads } from "../../lib/setup-guide.ts";
import { getShopTimezone } from "../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Home" };
export const dynamic = "force-dynamic";

const TASK_ACTION = `${BUTTON_OUTLINE} max-md:min-h-11`;

function countUnavailable(count: number | null | undefined, status: number): boolean {
  return count == null && status !== 401 && status !== 403;
}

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
      .then((overviewRes) => ({ timeZone, overviewRes }));
  });
  const [{ timeZone, overviewRes }, recentRes, approvalsRes, metricsRes, shippingRes, stockRes, approvalCountRes] = await Promise.all([
    overviewPromise,
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=6"),
    engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
    engineOrgFetch<MetricsResponse>(session, `/metrics?${metricsQuery.toString()}`),
    engineOrgFetch<OrderPeriodSummaryResponse>(session, "/orders/summary?fields=open_unfulfilled"),
    engineOrgFetch<LowStockReportResponse>(session, "/reports/low-stock"),
    engineOrgFetch<{ count: number }>(session, "/approvals/count?status=pending"),
  ]);

  const lowStock = stockRes.ok && stockRes.data.report === "low_stock" && stockRes.data.rows.length === 1 ? stockRes.data.rows[0] : null;
  const stockCount = stockRes.ok && stockRes.data.report === "low_stock"
    ? new Set(stockRes.data.rows.map(row => row.product_id)).size : null;
  const approvalCount = approvalCountRes.ok ? approvalCountRes.data.count : null;
  const shippingCount = shippingRes.ok ? shippingRes.data.openUnfulfilledCount : undefined;
  const overview = overviewRes.ok ? overviewRes.data : null;
  const recentOrders = recentRes.ok ? recentRes.data.orders : [];
  const approvals = approvalsRes.ok ? approvalsRes.data.approvals : [];
  const metrics = metricsRes.ok ? metricsRes.data.metrics : [];
  const salesMinor = overview?.metrics.total_sales;
  const orderCount = overview?.metrics.orders;
  const currency = overview?.currency ?? recentOrders[0]?.currency ?? principal.currency;
  const recentApprovals = approvals.slice(0, 6);
  const totalOrdersCount = Math.max(recentOrders.length, orderCount ?? 0);
  const guideMode = resolveSetupGuideMode({
    hasVisibleSteps: hasSetupGuideSteps(principal.role, principal.scopes),
    ordersLoaded: recentRes.ok,
    totalOrdersCount,
    forceInspect: forceInspectSetup,
  });
  const homeHref = (opts: { rangeKey?: keyof typeof HOME_RANGES; setup?: boolean }) => {
    const q = new URLSearchParams();
    const r = opts.rangeKey ?? range.key;
    if (r !== "7d") q.set("range", r);
    if (opts.setup) q.set("setup", "1");
    const qs = q.toString();
    return qs ? `/?${qs}` : "/";
  };

  const dashboard = (
      <div className="space-y-4">
        <Card
          title="Needs you"
          className="[&_[data-slot=card-title]]:text-xs! [&_[data-slot=card-title]]:text-muted!"
          actions={(approvalCount == null || approvalCount > recentApprovals.length) && (
            <Link href="/approvals?status=pending" data-archway-action="cm.approval.review" prefetch={false} className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg">
              {approvalCount != null ? `Review approvals (${formatInt(approvalCount)})` : "Review approvals"}
            </Link>
          )}
        >
          {!approvalsRes.ok ? <p>Could not load approvals.</p> : recentApprovals.length === 0 ? (
            <EmptyState
              title="No pending approvals"
              description="Requests that need review will appear here."
            />
          ) : (
            <ul className="divide-y divide-line">
              {recentApprovals.map((item) => {
                const amount = item.movesMoney ? formatApprovalAmount(item) : null;
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <Link
                        href={`/approvals/${encodeURIComponent(item.id)}`}
                        prefetch={false}
                        className="text-sm font-semibold text-fg hover:underline"
                      >
                        {approvalCount === 1 && item.action === "cm.payment.refund" ? "1 refund waits for approval" : actionLabel(item.action)}
                      </Link>
                      <p className="break-words text-[13px] text-muted">
                        {amount && <span>{amount} · </span>}
                        {item.movesMoney && "Moves money · "}Requested by {item.requester.display} · {relativeDate(item.createdAt, now, timeZone)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Link href={`/approvals/${encodeURIComponent(item.id)}`} prefetch={false} className={TASK_ACTION}>Review</Link>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="mt-3 divide-y divide-line border-t border-line text-sm">
            <div className="flex items-center justify-between gap-3 py-3">
              <span className="font-semibold">{shippingCount == null ? "Orders to ship · Not known" : `${formatInt(shippingCount)} ${shippingCount === 1 ? "order" : "orders"} to ship`}</span>
              <Link className={TASK_ACTION} prefetch={false} href="/orders?status=open&fulfillment_status=unfulfilled">See orders</Link>
            </div>
            <div className="flex items-center justify-between gap-3 pt-3">
              {lowStock ? (
                <span>
                  <Link href={`/products/${encodeURIComponent(lowStock.product_id)}`} prefetch={false} className="font-medium hover:underline">{lowStock.product_title} is running low</Link>
                  <span className="block text-[13px] text-muted">{formatInt(lowStock.available)} left in {lowStock.location}</span>
                </span>
              ) : <span>{stockCount == null ? "Low stock · Not known" : `${formatInt(stockCount)} ${stockCount === 1 ? "product" : "products"} low on stock`}</span>}
              <Link className={TASK_ACTION} prefetch={false} href={lowStock ? `/products/${encodeURIComponent(lowStock.product_id)}` : "/inventory/levels?view=low"}>{lowStock ? "See product" : "See products"}</Link>
            </div>
          </div>
        </Card>

        <MetricStrip className="[&_.aui-num]:text-lg!" label={range.label} items={[
          { label: "Sales", value: salesMinor != null ? formatMoney(salesMinor, currency) : null, href: "/orders" },
          { label: "Orders", value: orderCount != null ? formatInt(orderCount) : null, href: "/orders" },
          { label: "Visits", value: formatMetric(pickMetric(metrics, /sessions?$/)), href: "/reports" },
          { label: "Visits that buy", value: formatMetric(pickMetric(metrics, /conversion/)), href: "/reports" },
        ].map(({ label, value, href }) => value == null || value === "No data"
          ? { label, value: "–", caption: <Link href={href}>Unavailable for this period</Link> }
          : { label, value, caption: <Link href={href}>{range.label}</Link> })} />
        {!recentRes.ok ? <p role="alert">Could not load orders.</p> : recentOrders.length === 0 ? (
          <EmptyState title="No orders yet" description="Completed checkouts will appear here automatically." />
        ) : (
          <RecentOrders orders={recentOrders.map(order => ({
            number: order.number,
            customerName: order.customerName ?? null,
            email: order.email,
            total: order.totals.totalMinor,
            currency: order.currency,
            financialStatus: order.financialStatus,
            fulfillmentStatus: order.fulfillmentStatus,
          }))} />
        )}
        <Link href="/orders" prefetch={false} className="inline-block text-sm font-medium hover:underline">
          View all orders
        </Link>
        <Link className="ms-4 inline-block text-sm underline" prefetch={false} href="/abandoned-checkouts?recovery_status=not_recovered">Unrecovered checkouts</Link>
      </div>
  );
  const setupOnly = guideMode === "expanded" && totalOrdersCount === 0 && !forceInspectSetup && !approvalCount && !shippingCount && !stockCount && !approvals.length;
  // The setup guide can hide the task rows. Keep outages visible without naming restricted tasks.
  const countsUnavailable =
    countUnavailable(approvalCount, approvalCountRes.status) ||
    countUnavailable(shippingCount, shippingRes.status) ||
    countUnavailable(stockCount, stockRes.status);
  const homeIncomplete = !overviewRes.ok || !approvalsRes.ok || !recentRes.ok || !metricsRes.ok;
  return (
    <Page title="Home" secondary={setupOnly ? [] : [
      <div key="range" className="[&_button]:text-[13px]! [&_button]:font-medium!"><RangeMenu basePath="/" range={range.key} params={forceInspectSetup ? { setup: "1" } : {}}
        ranges={Object.entries(HOME_RANGES).map(([key, r]) => ({ key, label: r.label }))} /></div>,
    ]}>
      {(homeIncomplete || countsUnavailable) && (
        <div role="alert" className="banner banner-err mb-6">
          {homeIncomplete ? "Could not load part of Home." : "Some task counts are unavailable."}{" "}
          <a href={homeHref({ setup: forceInspectSetup })} className="inline-flex items-center whitespace-nowrap underline max-md:min-h-11">Try again</a>
        </div>
      )}

      {guideMode === "expanded" && (
        <Suspense fallback={<CardSkeleton label="Loading setup guide" />}>
          <SetupGuide session={session} forceInspect={forceInspectSetup} dismissHref={homeHref({ setup: false })}>
            {setupOnly ? dashboard : null}
          </SetupGuide>
        </Suspense>
      )}
      {!setupOnly && dashboard}
    </Page>
  );
}

async function SetupGuide({ session, forceInspect, dismissHref, children }: { session: SessionData; forceInspect: boolean; dismissHref: string; children: ReactNode }) {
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
  // The dashboard can be nested here, so a guide with nothing to show must still render it.
  if (!guide.visible) return children;
  return <HomeSetupGuide guide={guide} forceInspect={forceInspect} dismissHref={dismissHref}>{children}</HomeSetupGuide>;
}
