import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { FulfillmentBadge, PaymentBadge, PlainBadge } from "../../../components/badges.tsx";
import { RangeMenu } from "../../../components/range-menu.tsx";
import { OrderMetrics, OrderTotals } from "./order-metrics.tsx";
import { filterQuery } from "../../../lib/index-query.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ApprovalsListResponse, PaymentsCheckResponse, OrderListResponse, OrderPeriodSummaryResponse } from "../../../lib/engine-types.ts";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { HOME_RANGES, resolveRange } from "../../../lib/home-range.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { relativeDate } from "../../../lib/relative.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Orders" };
export const dynamic = "force-dynamic";

const FINANCIAL = ["pending", "authorized", "partially_paid", "paid", "partially_refunded", "refunded", "voided"] as const;
const FULFILLMENT = ["unfulfilled", "partial", "fulfilled"] as const;
const STATUS = [["open", "Open"], ["closed", "Archived"], ["cancelled", "Canceled"]] as const;
const label = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const RANGES = Object.entries(HOME_RANGES).map(([key, v]) => ({ key, label: v.label }));

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const now = new Date();
  const query = new URLSearchParams({ limit: "20" });
  for (const k of ["financial_status", "fulfillment_status", "status", "tag", "q", "created_at_min", "created_at_max", "cursor", "sort"] as const) {
    if (params[k]) query.set(k, params[k]);
  }

  // Resolve shop timezone in parallel with the orders list and views so Orders summary uses the same
  // inclusive calendar-day window as Analytics (/reports/overview).
  const tzPromise = getShopTimezone(session);
  const summaryPromise = tzPromise.then((timeZone) => {
    const range = resolveRange(params.range ?? "30d", now, timeZone);
    const summaryQuery = new URLSearchParams({ created_at_min: range.from.toISOString() });
    return engineOrgFetch<OrderPeriodSummaryResponse>(session, `/orders/summary?${summaryQuery.toString()}`)
      .then((summaryRes) => ({ timeZone, range, summaryRes }));
  });

  const [res, { timeZone, range, summaryRes }, views, approvals, approvalCount, payments] = await Promise.all([
    engineOrgFetch<OrderListResponse>(session, `/orders?${query.toString()}`),
    summaryPromise,
    savedViewsFor(session, "orders"),
    engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
    engineOrgFetch<{ count: number }>(session, "/approvals/count?status=pending"),
    engineOrgFetch<PaymentsCheckResponse>(session, "/payments-check?first=1"),
  ]);

  // The engine caps the list. A partial page cannot establish how many refunds await review.
  const pendingRefunds = approvals.ok && approvalCount.ok && Array.isArray(approvals.data.approvals)
    && approvals.data.approvals.length === approvalCount.data.count
    ? approvals.data.approvals.filter(item => item.action === "cm.payment.refund") : null;
  const refund = pendingRefunds?.length === 1 ? pendingRefunds[0]?.params : null;
  const refundAmount = typeof refund?.amountMinor === "string" && /^\d+$/.test(refund.amountMinor) && typeof refund.currency === "string"
    ? formatMoney(refund.amountMinor, refund.currency) : null;
  const checks = payments.ok && payments.data.lastCheck?.finishedAt ? payments.data.openCount : null;
  const orders = res.ok ? res.data.orders : [];

  const rows: IndexRow[] = orders.map((o) => ({
    id: o.id,
    linkValue: String(o.number),
    itemCount: o.itemCount,
    label: `order #${o.number}`,
    sort: { order: o.number, date: o.created, customer: o.customerName ?? o.email, total: Number(o.totals.totalMinor) },
    cells: {
      order: (
        <span className="inline-flex items-center gap-2 whitespace-nowrap">
          <RowLink strong={false} href={`/orders/${o.number}`}>{o.number}</RowLink>
          {o.hold && !o.hold.resolution && <PlainBadge label="Held" tone="warning" />}
        </span>
      ),
      date: <span className="whitespace-nowrap text-[13px] text-muted">{relativeDate(o.created, now, timeZone)}</span>,
      customer: (
        <span className="block max-w-[200px] truncate whitespace-nowrap" title={o.customerName ?? (o.email || "No customer")}>
          {o.customerName ?? (o.email || "No customer")}<span className="sm:hidden">, {relativeDate(o.created, now, timeZone)}</span>
        </span>
      ),
      next: <span className="inline-flex items-center gap-1 whitespace-nowrap text-[13px] text-muted">
        {((o.hold && !o.hold.resolution) || o.attentionReason || (o.status === "open" && (o.financialStatus === "pending" || o.riskLevel === "HIGH" || o.riskLevel === "MEDIUM" || (o.financialStatus === "paid" && o.fulfillmentStatus === "unfulfilled")))) &&
          <span aria-hidden className="size-1.5 rounded-full bg-[var(--ds-warning-dot)]" />}{o.hold && !o.hold.resolution ? "Review hold"
        : o.attentionReason ? "Needs attention"
        : o.status === "cancelled" ? "Cancelled"
        : o.riskLevel === "HIGH" || o.riskLevel === "MEDIUM" ? "Review risk"
        : o.status === "closed" ? "Archived"
        : o.financialStatus === "pending" ? "Check payment"
        : o.financialStatus === "paid" && o.fulfillmentStatus === "unfulfilled" ? "Pack"
        : o.fulfillmentStatus === "fulfilled" ? "Fulfilled"
        : o.fulfillmentStatus === "partial" ? "Partly fulfilled"
        : "—"}</span>,
      channel: o.channel ? (
        <span className="block max-w-[160px] truncate whitespace-nowrap" title={o.channel}>
          {o.channel}
        </span>
      ) : "",
      total: <span className="whitespace-nowrap tabular-nums">{formatMoney(o.totals.totalMinor, o.currency)}</span>,
      payment: <PaymentBadge status={o.financialStatus} />,
      fulfillment: <FulfillmentBadge status={o.fulfillmentStatus} />,
      items: (
        <span className="whitespace-nowrap tabular-nums">
          {formatInt(o.itemCount ?? o.lineCount)} {(o.itemCount ?? o.lineCount) === 1 ? "item" : "items"}
        </span>
      ),
      delivery: o.shippingMethodTitle ? (
        <span className="block max-w-[180px] truncate whitespace-nowrap" title={o.shippingMethodTitle}>
          {o.shippingMethodTitle}
        </span>
      ) : "",
      tags: o.tags && o.tags.length > 0 ? (
        <span className="block max-w-[180px] truncate whitespace-nowrap" title={o.tags.join(", ")}>
          {o.tags.join(", ")}
        </span>
      ) : "",
    },
  }));

  // Server-aggregated metrics over the full selected period (no 100-row cap).
  const summary = summaryRes.ok ? summaryRes.data : null;
  const firstDay = res.ok && !orders.length && !filterQuery(params) && !params.cursor;
  const { prevHref, nextHref } = pageHrefs("/orders", params, res.ok ? res.data.pageInfo.nextCursor : null);

  return (
    <Page
      title="Orders"
      secondary={firstDay || !res.ok ? [] : [
        <ExportDialogButton
          key="export"
          resource="orders"
          entityPlural="orders"
          params={params}
          action="orders.export"
        />,
      ]}
      primary={firstDay || !res.ok ? undefined : { label: "Create order", action: "cm.draft_order.create", href: "/drafts/new" }}
    >
      <div className={firstDay
        ? "[&_[data-slot=empty-state]]:pt-8 [&_[data-slot=empty-state]_a]:mt-4"
        : "[&_[data-slot=empty-state]]:pt-12 [&_[data-slot=empty-state]_p]:text-sm [&_[data-slot=empty-state][role=alert]]:pt-8"}>
        <IndexTable
          controls={<>
            <RangeMenu range={range.key} ranges={RANGES} basePath="/orders" params={params} />
            <ExportDialogButton phoneMenu resource="orders" entityPlural="orders" params={params} action="orders.export" />
          </>}
          summary={orders.length > 0 && <OrderMetrics refunds={pendingRefunds?.length ?? null} refundAmount={refundAmount} checks={checks} summary={summary} range={range.label} />}
          resource="orders"
          staffId={session.principal.id}
          serverSort
          defaultSort="date_desc"
          columns={[
            { key: "order", label: "Order", sortable: true },
            { key: "date", label: "Date", sortable: true },
            { key: "customer", label: "Customer", sortable: true },
            ...(orders.some(o => o.channel) ? [{ key: "channel", label: "Channel" }] : []),
            { key: "next", label: "Next step" },
            { key: "payment", label: "Payment", defaultHidden: true },
            { key: "fulfillment", label: "Fulfillment", defaultHidden: true },
            { key: "items", label: "Items" },
            ...(orders.some(o => o.shippingMethodTitle) ? [{ key: "delivery", label: "Delivery" }] : []),
            { key: "tags", label: "Tags" },
            { key: "total", label: "Total", align: "right", sortable: true },
          ]}
          rows={rows}
          tabs={[
            { key: "unfulfilled", label: "To pack", query: "fulfillment_status=unfulfilled&status=open" },
            { key: "unpaid", label: "Unpaid", query: "financial_status=pending" },
            { key: "open", label: "Open", query: "status=open" },
            { key: "archived", label: "Archived", query: "status=closed" },
          ]}
          filters={[
            { key: "financial_status", label: "Payment status", type: "select", options: FINANCIAL.map((v) => ({ value: v, label: label(v) })) },
            { key: "fulfillment_status", label: "Fulfillment status", type: "select", options: FULFILLMENT.map((v) => ({ value: v, label: label(v) })) },
            { key: "status", label: "Status", type: "select", options: STATUS.map(([value, l]) => ({ value, label: l })) },
            { key: "tag", label: "Tagged with", type: "text" },
            { key: "created_at_min", label: "Created from", type: "date" },
            { key: "created_at_max", label: "Created to", type: "date" },
          ]}
          params={params}
          views={views}
          availableTags={[...new Set(orders.flatMap((o) => o.tags ?? []))]}
          selectAllConfig={{
            listPath: "/orders",
            responseKey: "orders",
            linkField: "number",
            query: {
              financial_status: params.financial_status ?? "",
              fulfillment_status: params.fulfillment_status ?? "",
              status: params.status ?? "",
              tag: params.tag ?? "",
              q: params.q ?? "",
              created_at_min: params.created_at_min ?? "",
              created_at_max: params.created_at_max ?? "",
            },
          }}
          selectionLinks={[
            { label: "Print packing slips", action: "orders.packing_slips", href: "/orders/packing-slips", param: "orders", useLinkValue: true },
          ]}
          bulkActions={[
            {
              label: "Mark as fulfilled",
              overflow: true,
              action: "cm.fulfillment.create",
              method: "POST",
              path: "/orders/{id}/fulfillments",
              body: {},
            },
            {
              label: "Capture payments",
              overflow: true,
              action: "cm.orders.capture",
              method: "POST",
              path: "/orders/{id}/capture",
              body: {},
              confirm: "Capture authorized payment for {n} order(s)?",
            },
            {
              label: "Release hold",
              action: "cm.order.release_hold",
              method: "POST",
              path: "/orders/{id}/hold",
              body: { resolution: "released", by: session.principal.name, note: "Released from Orders bulk action" },
              confirm: "Release hold on {n} order(s)?",
              overflow: true,
            },
            {
              label: "Add tags",
              overflow: true,
              action: "cm.tags.bulk_update",
              kind: "tags",
              tagMode: "add",
              tagResource: "order",
              method: "POST",
              path: "/tags/bulk",
            },
            {
              label: "Remove tags",
              action: "cm.tags.bulk_update",
              kind: "tags",
              tagMode: "remove",
              tagResource: "order",
              method: "POST",
              path: "/tags/bulk",
              overflow: true,
            },
            {
              label: "Archive orders",
              action: "cm.order.bulk_status",
              kind: "batch",
              method: "POST",
              path: "/orders/bulk-status",
              body: { action: "close" },
            },
            {
              label: "Unarchive orders",
              action: "cm.order.bulk_status",
              kind: "batch",
              method: "POST",
              path: "/orders/bulk-status",
              body: { action: "open" },
              overflow: true,
            },
            {
              label: "Cancel orders",
              action: "cm.order.cancel",
              method: "POST",
              path: "/orders/{id}/cancel",
              body: { reason: "other", restock: true, by: session.principal.name, cancelSubscription: false },
              tone: "danger",
              confirm: "Cancel {n} selected order(s)? Items will be restocked. Refund payments separately. Active subscriptions will continue. This cannot be undone.",
              overflow: true,
            },
          ]}
          prevHref={prevHref}
          nextHref={nextHref}
          empty={{ icon: "orders", text: "No orders yet", showImport: session.principal.role !== "agent", actionLabel: "Create order", actionHref: "/drafts/new", actionName: "cm.draft_order.create" }}
          searchPlaceholder="Search and filter"
          error={res.ok ? undefined : res.error}
        />
      </div>
      {orders.length > 0 && <div className="order-period-totals"><OrderTotals range={range.label} summary={summary} /></div>}
    </Page>
  );
}
