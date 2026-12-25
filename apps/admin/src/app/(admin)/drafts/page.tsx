import type { Metadata } from "next";
import Link from "next/link";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import { PlainBadge } from "../../../components/badges.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { DraftOrderListResponse } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import { flat } from "../../../lib/list-page.tsx";
import { relativeDate } from "../../../lib/relative.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Drafts" };
export const dynamic = "force-dynamic";

export default async function DraftsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [res, views, timeZone] = await Promise.all([
    engineOrgFetch<DraftOrderListResponse>(session, "/draft-orders"),
    savedViewsFor(session, "drafts"),
    getShopTimezone(session),
  ]);
  let drafts = res.ok ? res.data.draftOrders : [];
  if (params.status) drafts = drafts.filter((d) => d.status === params.status);
  if (params.q) drafts = drafts.filter((d) => `${d.name} ${d.email ?? ""}`.toLowerCase().includes(params.q!.toLowerCase()));

  const rows: IndexRow[] = drafts.map((d) => ({
    id: d.id,
    label: `draft ${d.name}`,
    version: d.version,
    cells: {
      draft: <Link href={`/drafts/${d.id}`} prefetch={false} className="font-semibold hover:underline">{d.name}</Link>,
      date: relativeDate(d.created, new Date(), timeZone),
      customer: d.email ?? "No customer",
      status: <PlainBadge label={d.status === "completed" ? "Completed" : "Open"} tone={d.status === "completed" ? "neutral" : "warning"} />,
      items: d.lines.reduce((n, l) => n + l.quantity, 0),
      tags: d.tags && d.tags.length > 0 ? d.tags.join(", ") : "",
      total: formatMoney(d.totals.totalMinor, d.currency),
    },
  }));

  return (
    <Page title="Drafts" primary={{ label: "Create order", action: "cm.draft_order.create", href: "/drafts/new" }}>
      <IndexTable
        resource="drafts"
        staffId={session.principal.id}
        columns={[
          { key: "draft", label: "Draft" },
          { key: "date", label: "Date" },
          { key: "customer", label: "Customer" },
          { key: "status", label: "Status" },
          { key: "items", label: "Items" },
          { key: "tags", label: "Tags", defaultHidden: true },
          { key: "total", label: "Total", align: "right" },
        ]}
        rows={rows}
        filters={[{ key: "status", label: "Status", type: "select", options: [{ value: "open", label: "Open" }, { value: "completed", label: "Completed" }] }]}
        params={params}
        views={views}
        availableTags={[...new Set(drafts.flatMap((d) => d.tags ?? []))]}
        bulkActions={[
          {
            label: "Add tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "add",
            tagResource: "draft_order",
            method: "POST",
            path: "/tags/bulk",
          },
          {
            label: "Remove tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "remove",
            tagResource: "draft_order",
            method: "POST",
            path: "/tags/bulk",
            overflow: true,
          },
          {
            label: "Delete drafts",
            action: "cm.draft_order.delete",
            method: "DELETE",
            path: "/draft-orders/{id}?expectedVersion={version}",
            tone: "danger",
            confirm: "Delete {n} draft order(s)?",
            overflow: true,
          },
        ]}
        empty={{ icon: "drafts", text: "Draft orders you create for customers will show here.", actionLabel: "Create order", actionHref: "/drafts/new", actionName: "cm.draft_order.create" }}
        searchPlaceholder="Search and filter"
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
