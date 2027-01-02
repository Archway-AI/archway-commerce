import { createHash } from "node:crypto";
import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { FulfillmentBadge, PaymentBadge, PlainBadge } from "../../../components/badges.tsx";
import { OrderMetrics } from "./order-metrics.tsx";
import { MetricsStrip } from "../../../components/metrics-strip.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ApprovalsListResponse, OrderListResponse, OrderPeriodSummaryResponse, OrderSummary, PaymentsCheckResponse } from "../../../lib/engine-types.ts";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { HOME_RANGES, buildTrailingDailySpark, dayInZone, resolveRange } from "../../../lib/home-range.ts";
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

function orderCue(order: OrderSummary) {
  if (order.status === "cancelled") return "Cancelled";
  if (order.attentionReason) return "Needs attention";
  if (order.riskLevel === "HIGH" || order.riskLevel === "MEDIUM") return "Review risk";
  if (order.status === "closed") return "Archived";
  if (order.financialStatus === "pending") return "Check payment";
  if (order.financialStatus === "partially_paid") return "Partially paid";
  if (order.financialStatus === "authorized") return "Authorized";
  if (order.financialStatus === "refunded") return "Refunded";
  if (order.financialStatus === "partially_refunded") return "Partly refunded";
  if (order.financialStatus === "voided") return "Voided";
  if (order.fulfillmentStatus === "fulfilled") return "Fulfilled";
  if (order.fulfillmentStatus === "partial") return "Partly fulfilled";
  if (order.fulfillmentStatus === "unfulfilled") return "Unfulfilled";
  return null;
}

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  // Keep selection and approval notices only for the same store, operator and grants.
  const { principal } = session;
  const tableScope = createHash("sha256").update(JSON.stringify([
    principal.orgId, principal.consoleStoreId, principal.id, principal.role, principal.scopes,
  ])).digest("hex");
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

  const list = engineOrgFetch<OrderListResponse>(session, `/orders?${query.toString()}`);
  const tasks = list.then(async result => {
    if (!result.ok || result.data.orders.length === 0) return null;
    const { role, scopes } = session.principal;
    const [approvals, approvalCount, payments] = await Promise.all([
      engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
      engineOrgFetch<{ count: number }>(session, "/approvals/count?status=pending"),
      role === "owner" || scopes?.includes("finance")
        ? engineOrgFetch<PaymentsCheckResponse>(session, "/payments-check?first=1")
        : null,
    ]);
    return { approvals, approvalCount, payments };
  });
  const [res, { timeZone, range, summaryRes }, views, orderTasks] = await Promise.all([
    list,
    summaryPromise,
    savedViewsFor(session, "orders"),
    tasks,
  ]);

  const orders = res.ok ? res.data.orders : [];

  const rows: IndexRow[] = orders.map((o) => ({
    id: o.id,
    linkValue: String(o.number),
    label: `order #${o.number}`,
    sort: { order: o.number, date: o.created, customer: o.customerName ?? o.email, total: Number(o.totals.totalMinor) },
    cells: {
      order: (
        <RowLink href={`/orders/${o.number}`}>
          <span className="inline-flex items-center gap-2 whitespace-nowrap max-sm:min-h-11 max-sm:flex-col max-sm:items-start max-sm:justify-center max-sm:gap-0.5">
            <span>#{o.number}</span>
            {o.hold && !o.hold.resolution ? <PlainBadge label="Held" tone="warning" /> : (
              <span className="text-[13px] font-normal text-muted">{orderCue(o)}</span>
            )}
          </span>
        </RowLink>
      ),
      date: <span className="whitespace-nowrap">{relativeDate(o.created, now, timeZone)}</span>,
      customer: (
        <span className="block max-w-[200px] truncate whitespace-nowrap" title={o.customerName ?? (o.email || "No customer")}>
          {o.customerName ?? (o.email || "No customer")}
        </span>
      ),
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
          {o.itemCount == null
            ? `${formatInt(o.lineCount)} ${o.lineCount === 1 ? "line" : "lines"}`
            : `${formatInt(o.itemCount)} ${o.itemCount === 1 ? "item" : "items"}`}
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
  const days = Math.max(1, Math.min(14, range.key === "today" ? 1 : HOME_RANGES[range.key].days));
  const todayYmd = dayInZone(timeZone, now);
  const perDay = (pick: (d: OrderPeriodSummaryResponse["daily"][number]) => number) =>
    buildTrailingDailySpark(summary?.daily ?? [], days, todayYmd, pick);
  const metrics = [
    { label: "Orders", value: summary ? formatInt(summary.ordersCount) : "No data", empty: !summary, spark: perDay((d) => d.orders) },
    { label: "Items ordered", value: summary ? formatInt(summary.itemsOrdered) : "No data", empty: !summary, spark: perDay((d) => d.items) },
    { label: "Returns", value: summary ? formatInt(summary.returnsCount) : "No data", empty: !summary },
    { label: "Orders fulfilled", value: summary ? formatInt(summary.fulfilledCount) : "No data", empty: !summary, spark: perDay((d) => d.fulfilled) },
  ];

  const { prevHref, nextHref } = pageHrefs("/orders", params, res.ok ? res.data.pageInfo.nextCursor : null);

  return (
    <Page
      title="Orders"
      secondary={[
        <ExportDialogButton
          key="export"
          resource="orders"
          entityPlural="orders"
          params={params}
          action="orders.export"
        />,
      ]}
      primary={{ label: "Create order", action: "cm.draft_order.create", href: "/drafts/new" }}
    >
      {orderTasks && <OrderMetrics summary={summary} range={range.label} {...orderTasks} />}
      <MetricsStrip range={range.key} ranges={RANGES} basePath="/orders" params={params} metrics={metrics} />
      <IndexTable
        key={tableScope}
        resource="orders"
        staffId={session.principal.id}
        serverSort
        defaultSort="date_desc"
        columns={[
          { key: "order", label: "Order", sortable: true },
          { key: "total", label: "Total", align: "right", sortable: true },
          { key: "customer", label: "Customer", sortable: true },
          { key: "date", label: "Date", sortable: true },
          { key: "payment", label: "Payment status" },
          { key: "fulfillment", label: "Fulfillment status" },
          { key: "items", label: "Items" },
          { key: "delivery", label: "Delivery method" },
          { key: "channel", label: "Channel" },
          { key: "tags", label: "Tags" },
        ]}
        rows={rows}
        tabs={[
          { key: "unfulfilled", label: "Unfulfilled", query: "fulfillment_status=unfulfilled" },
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
            action: "cm.fulfillment.create",
            method: "POST",
            path: "/orders/{id}/fulfillments",
            body: {},
          },
          {
            label: "Capture payments",
            action: "cm.orders.capture",
            method: "POST",
            path: "/orders/{id}/capture",
            body: {},
            confirm: "Capture authorized payment for {n} order(s)? Check each order and its approvals first. Repeating a request could charge a customer twice.",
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
            label: "Add tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "add",
            tagResource: "order",
            method: "POST",
            path: "/tags/bulk",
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
            label: "Unarchive orders",
            action: "cm.order.bulk_status",
            kind: "batch",
            method: "POST",
            path: "/orders/bulk-status",
            body: { action: "open" },
            overflow: true,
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
            label: "Cancel orders",
            action: "cm.order.cancel",
            method: "POST",
            path: "/orders/{id}/cancel",
            body: { reason: "other", restock: true, by: session.principal.name, cancelSubscription: false },
            tone: "danger",
            confirm: "Cancel selected orders ({n}) and restock their items? This won’t cancel subscriptions. Check refund status separately.",
            overflow: true,
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "orders", text: "Your orders will show here.", actionLabel: "Create order", actionHref: "/drafts/new", actionName: "cm.draft_order.create" }}
        searchPlaceholder="Search and filter"
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
