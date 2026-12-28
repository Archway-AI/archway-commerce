import type { Metadata } from "next";
import { PlainBadge } from "../../../components/badges.tsx";
import { relativeDate } from "../../../lib/relative.ts";
import { Page } from "../../../components/page.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import type { ReturnSummary } from "../../../lib/engine-types.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { matchesReturn, formatNetBalance, returnStatusWord } from "../../../lib/returns.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { canWrite } from "../../../lib/staff-roles.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Returns" };
export const dynamic = "force-dynamic";

const STATUSES = ["requested", "open", "declined", "closed", "canceled"] as const;

export default async function ReturnsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [loaded, views, timeZone] = await Promise.all([
    loadList<"returns", ReturnSummary>(session, "/returns", "returns", pagingQuery(params, { status: params.status ?? "" })),
    savedViewsFor(session, "returns"),
    getShopTimezone(session),
  ]);
  // The returns endpoint only filters by status. Search only complete lists,
  // so an empty result never hides a match on another page.
  const searchable = !params.cursor && !loaded.nextCursor;
  const query = searchable ? params.q?.trim() : undefined;
  const items = query ? loaded.items.filter(item => matchesReturn(item, query)) : loaded.items;
  const rows: IndexRow[] = items.map((r) => ({
    id: r.id,
    label: r.name ?? "return",
    cells: {
      return: <RowLink strong={false} href={`/returns/${r.id}`}>{r.name ?? "Return"}</RowLink>,
      order: r.order ? <RowLink href={`/orders/${r.order.number}`} strong={false}><span className="font-normal">{r.order.number}</span></RowLink> : "—",
      type: r.isExchange ? "Exchange" : "Return",
      status: <PlainBadge label={returnStatusWord(r.status)} tone={r.status === "DECLINED" ? "critical" : r.status === "REQUESTED" ? "warning" : "neutral"} />,
      requested: <span className="whitespace-nowrap text-[13px] text-muted">{relativeDate(r.requestedAt, new Date(), timeZone)}</span>,
      items: r.totalQuantity ?? "—",
      balance: formatNetBalance(r),
    },
  }));
  const { prevHref, nextHref } = pageHrefs("/returns", params, loaded.nextCursor);

  return (
    <Page title="Orders" secondary={[{ label: "Return rules", variant: "outline", action: "cm.return_policy.set", href: "/settings/return-policy" }]}>
      <IndexTable
        resource="returns"
        staffId={session.principal.id}
        columns={[
          { key: "return", label: "Return" },
          { key: "order", label: "Order" },
          { key: "type", label: "Type" },
          { key: "status", label: "Status" },
          { key: "requested", label: "Requested" },
          { key: "items", label: "Items", align: "right" },
          { key: "balance", label: "Balance", align: "right" },
        ]}
        searchable={searchable}
        rows={rows}
        filters={[{ key: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) })) }]}
        params={params}
        tabs={[
          { key: "requested", label: "Requested", query: "status=requested" },
          { key: "open", label: "Open", query: "status=open" },
          { key: "closed", label: "Closed", query: "status=closed" },
          { key: "declined", label: "Declined", query: "status=declined" },
        ]}
        views={views}
        bulkActions={canWrite(session.principal.role, session.principal.scopes, "write_orders") ? [
          { label: "Approve returns", action: "cm.return.approve", confirm: "Approving opens the return. If a request includes replacement items, their stock is reserved. Approval can notify customers. Receive items and settle balances separately.", method: "POST", path: "/returns/{id}/approve" },
          { label: "Decline returns", action: "cm.return.decline", method: "POST", path: "/returns/{id}/decline", body: { declineReason: "OTHER" }, tone: "danger", confirm: "Decline {n} return(s)?" },
        ] : []}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "returns", text: "Return requests from customers will show here. Start a return from an order." }}
        error={loaded.error}
      />
    </Page>
  );
}
