import type { Metadata } from "next";
import { Inbox } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { FulfillmentBadge, PaymentBadge, PlainBadge } from "../../../components/badges.tsx";
import { MetricsStrip } from "../../../components/metrics-strip.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { OrderListResponse, OrderPeriodSummaryResponse } from "../../../lib/engine-types.ts";
import { exportHref } from "../../../lib/export.ts";
import { formatMoney } from "../../../lib/format.ts";
import { HOME_RANGES, resolveRange } from "../../../lib/home-range.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { relativeDate } from "../../../lib/relative.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Orders" };
export const dynamic = "force-dynamic";

const FINANCIAL = ["pending", "authorized", "paid", "partially_refunded", "refunded", "voided"] as const;
const FULFILLMENT = ["unfulfilled", "partial", "fulfilled"] as const;
const STATUS = [["open", "Open"], ["closed", "Archived"], ["cancelled", "Canceled"]] as const;
const label = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const RANGES = Object.entries(HOME_RANGES).map(([key, v]) => ({ key, label: v.label }));

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const now = new Date();
  const range = resolveRange(params.range ?? "30d", now);

  const query = new URLSearchParams({ limit: "20" });
  for (const k of ["financial_status", "fulfillment_status", "status", "tag", "q", "created_at_min", "created_at_max", "cursor", "sort"] as const) {
    if (params[k]) query.set(k, params[k]);
  }
  const summaryQuery = new URLSearchParams({ created_at_min: range.from.toISOString() });

  const [res, summaryRes, views, timeZone] = await Promise.all([
    engineOrgFetch<OrderListResponse>(session, `/orders?${query.toString()}`),
    engineOrgFetch<OrderPeriodSummaryResponse>(session, `/orders/summary?${summaryQuery.toString()}`),
    savedViewsFor(session, "orders"),
    getShopTimezone(session),
  ]);

  const orders = res.ok ? res.data.orders : [];

  const rows: IndexRow[] = orders.map((o) => ({
    id: o.id,
    label: `order #${o.number}`,
    sort: { order: o.number, date: o.created, customer: o.customerName ?? o.email, total: Number(o.totals.totalMinor) },
    cells: {
      order: (
        <span className="whitespace-nowrap">
          <RowLink href={`/orders/${o.number}`}>#{o.number}</RowLink>
          {o.hold && !o.hold.resolution && <span className="ml-2"><PlainBadge label="Held" tone="warning" /></span>}
        </span>
      ),
      date: <span className="whitespace-nowrap">{relativeDate(o.created, now, timeZone)}</span>,
      customer: <span className="block max-w-[220px] truncate" title={o.customerName ?? (o.email || "No customer")}>{o.customerName ?? (o.email || "No customer")}</span>,
      fulfillBy: "",
      channel: o.channel ?? "",
      total: formatMoney(o.totals.totalMinor, o.currency),
      payment: <PaymentBadge status={o.financialStatus} />,
      fulfillment: <FulfillmentBadge status={o.fulfillmentStatus} />,
      items: <span className="whitespace-nowrap">{o.itemCount ?? o.lineCount} {(o.itemCount ?? o.lineCount) === 1 ? "item" : "items"}</span>,
      deliveryStatus: "",
      delivery: o.shippingMethodTitle ?? "",
      tags: o.tags && o.tags.length > 0 ? o.tags.join(", ") : "",
    },
  }));

  // Server-aggregated metrics over the full selected period (no 100-row cap).
  const summary = summaryRes.ok ? summaryRes.data : null;
  const days = Math.max(1, Math.min(14, range.key === "today" ? 1 : HOME_RANGES[range.key].days));
  const perDay = (pick: (d: OrderPeriodSummaryResponse["daily"][number]) => number) => {
    const buckets = new Array<number>(Math.min(days, 14)).fill(0);
    for (const d of summary?.daily ?? []) {
      const ago = Math.max(0, Math.floor((now.getTime() - new Date(`${d.day}T12:00:00Z`).getTime()) / 86_400_000));
      const i = buckets.length - 1 - Math.min(ago, buckets.length - 1);
      buckets[i] = (buckets[i] ?? 0) + pick(d);
    }
    return buckets;
  };
  const metrics = [
    { label: "Orders", value: summary ? String(summary.ordersCount) : "No data", empty: !summary, spark: perDay((d) => d.orders) },
    { label: "Items ordered", value: summary ? String(summary.itemsOrdered) : "No data", empty: !summary, spark: perDay((d) => d.items) },
    { label: "Returns", value: summary ? String(summary.returnsCount) : "No data", empty: !summary },
    { label: "Orders fulfilled", value: summary ? String(summary.fulfilledCount) : "No data", empty: !summary, spark: perDay((d) => d.fulfilled) },
    { label: "Orders delivered", value: "No data", empty: true },
    { label: "Order to fulfillment time", value: "No data", empty: true },
  ];

  const { prevHref, nextHref } = pageHrefs("/orders", params, res.ok ? res.data.pageInfo.nextCursor : null);

  return (
    <Page
      title="Orders"
      icon={Inbox}
      secondary={[{ label: "Export", action: "orders.export", href: exportHref("orders", params) }]}
      primary={{ label: "Create order", action: "cm.draft_order.create", href: "/drafts/new" }}
    >
      <MetricsStrip range={range.key} ranges={RANGES} basePath="/orders" params={params} metrics={metrics} />
      <IndexTable
        resource="orders"
        staffId={session.principal.id}
        serverSort
        defaultSort="date_desc"
        columns={[
          { key: "order", label: "Order", sortable: true },
          { key: "date", label: "Date", sortable: true },
          { key: "customer", label: "Customer", sortable: true },
          { key: "fulfillBy", label: "Fulfill by" },
          { key: "channel", label: "Channel" },
          { key: "total", label: "Total", align: "right", sortable: true },
          { key: "payment", label: "Payment status" },
          { key: "fulfillment", label: "Fulfillment status" },
          { key: "items", label: "Items" },
          { key: "deliveryStatus", label: "Delivery status" },
          { key: "delivery", label: "Delivery method" },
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
        bulkActions={[
          {
            label: "Mark as fulfilled",
            action: "cm.fulfillment.create",
            method: "POST",
            path: "/orders/{id}/fulfillments",
            body: {},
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
            label: "Remove tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "remove",
            tagResource: "order",
            method: "POST",
            path: "/tags/bulk",
          },
          {
            label: "Cancel orders",
            action: "cm.order.cancel",
            method: "POST",
            path: "/orders/{id}/cancel",
            body: { reason: "other", restock: true, by: session.principal.name, cancelSubscription: false },
            tone: "danger",
            confirm: "Cancel {n} order(s) and restock their items?",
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
