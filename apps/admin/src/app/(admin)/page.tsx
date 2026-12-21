import type { Metadata } from "next";
import Link from "next/link";
import { Page } from "../../components/page.tsx";
import { Card, EmptyState, StatCard, StatusBadge, approvalTone, financialTone } from "../../components/ui.tsx";
import { engineOrgFetch } from "../../lib/engine.ts";
import type { ApprovalsListResponse, MetricsResponse, OrderListResponse } from "../../lib/engine-types.ts";
import { formatDateShort, formatDateTime, formatMoney } from "../../lib/format.ts";
import { HOME_RANGES, formatMetric, isNewShop, pickMetric, resolveRange } from "../../lib/home-range.ts";
import { requireServerSession } from "../../lib/principal.ts";
import { getShopTimezone } from "../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Home" };
export const dynamic = "force-dynamic";

const SETUP_STEPS = [
  { label: "Add your first product", href: "/products/new", action: "cm.product.create" },
  { label: "Set up shipping and taxes", href: "/settings", action: "settings.open" },
  { label: "Create a discount", href: "/discounts/new", action: "cm.discount.create" },
  { label: "Add a page to your storefront", href: "/content/pages", action: "cm.page.create" },
  { label: "Invite staff", href: "/users", action: "cm.keys.mint" },
] as const;

export default async function HomePage({ searchParams }: { searchParams: Promise<{ range?: string }> }) {
  const session = await requireServerSession();
  const { principal } = session;
  const range = resolveRange((await searchParams).range, new Date());

  const ordersQuery = new URLSearchParams({ limit: "100", created_at_min: range.from.toISOString(), created_at_max: range.to.toISOString() });
  const metricsQuery = new URLSearchParams({ from: range.from.toISOString(), to: range.to.toISOString(), trafficBasis: "completed-purchase-session-days" });
  const [ordersRes, recentRes, approvalsRes, metricsRes, timeZone] = await Promise.all([
    engineOrgFetch<OrderListResponse>(session, `/orders?${ordersQuery.toString()}`),
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=6"),
    engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
    engineOrgFetch<MetricsResponse>(session, `/metrics?${metricsQuery.toString()}`),
    getShopTimezone(session),
  ]);

  const orders = ordersRes.ok ? ordersRes.data.orders : [];
  const recentOrders = recentRes.ok ? recentRes.data.orders : [];
  const approvals = approvalsRes.ok ? approvalsRes.data.approvals : [];
  const metrics = metricsRes.ok ? metricsRes.data.metrics : [];
  const salesMinor = orders.filter((o) => o.financialStatus !== "voided").reduce((n, o) => n + BigInt(o.totals.totalMinor || "0"), 0n);
  const currency = orders[0]?.currency ?? recentOrders[0]?.currency ?? principal.currency;
  const recentApprovals = approvals.slice(0, 6);
  const newShop = isNewShop(recentOrders.length);

  return (
    <Page title="Home" subtitle={`${principal.orgName} · Signed in as ${principal.name} (${principal.role})`}
      primary={{ label: `Review approvals (${approvals.length})`, action: "cm.approval.review", href: "/approvals?status=pending" }}>
      <nav aria-label="Date range" className="mb-4 flex flex-wrap items-center gap-1.5">
        {(Object.entries(HOME_RANGES) as [keyof typeof HOME_RANGES, { label: string }][]).map(([key, r]) => (
          <Link key={key} href={key === "7d" ? "/" : `/?range=${key}`} aria-current={range.key === key ? "true" : undefined} data-archway-action="home.range"
            className={`rounded-[var(--radius-sm)] border px-3 py-1 text-sm ${range.key === key ? "border-line-strong bg-surface-strong font-medium text-fg" : "border-line text-muted hover:bg-hover"}`}>
            {r.label}
          </Link>
        ))}
        <span className="ml-2 text-xs text-muted">{formatDateShort(range.from.toISOString(), timeZone)} – {formatDateShort(range.to.toISOString(), timeZone)}</span>
      </nav>

      {(!ordersRes.ok || !approvalsRes.ok) && (
        <div role="alert" className="banner banner-err mb-6">
          Could not load some dashboard metrics from the engine: {!ordersRes.ok ? ordersRes.error : !approvalsRes.ok ? approvalsRes.error : ""}
        </div>
      )}

      {newShop && (
        <Card title="Setup guide" description="A few steps to get this shop ready to sell." className="mb-6">
          <ol className="space-y-2" data-testid="setup-guide">
            {SETUP_STEPS.filter((s) => s.href !== "/users" || principal.role === "owner").map((s, i) => (
              <li key={s.href} className="flex items-center gap-3 text-sm">
                <span className="flex size-6 items-center justify-center rounded-full border border-line-strong text-xs text-muted">{i + 1}</span>
                <Link href={s.href} data-archway-action={s.action} className="font-medium text-fg hover:underline">{s.label}</Link>
              </li>
            ))}
          </ol>
        </Card>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Total sales" value={formatMoney(salesMinor, currency)} hint={range.label} href="/orders" />
        <StatCard label="Orders" value={String(orders.length)} hint={range.label} href="/orders" />
        <StatCard label="Sessions" value={formatMetric(pickMetric(metrics, /sessions?$/))} hint={range.label} href="/reports" />
        <StatCard label="Conversion rate" value={formatMetric(pickMetric(metrics, /conversion/))} hint={range.label} href="/reports" />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card
          title="Pending approvals"
          description="Requests waiting for a second person to approve."
          actions={
            <Link href="/approvals" className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg">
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
            <Link href="/orders" className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg">
              View all
            </Link>
          }
        >
          {recentOrders.length === 0 ? (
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
                      className="text-sm font-semibold text-fg hover:underline"
                    >
                      #{order.number}
                    </Link>
                    <p className="truncate text-xs text-muted">
                      {order.email} · {order.lineCount} {order.lineCount === 1 ? "item" : "items"}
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
