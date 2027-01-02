import type { Metadata } from "next";
import { Package, ShoppingBag, Truck } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { DiscountStatusBadge } from "../../../components/badges.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { DiscountView } from "../../../lib/engine-types.ts";
import { formatInt } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { CreateDiscountMenu } from "./create-menu.tsx";
import { statusOf, summaryOf, typeLabel, typeOf } from "./discount-info.ts";

export const metadata: Metadata = { title: "Discounts" };
export const dynamic = "force-dynamic";

function Combinations({ d }: { d: DiscountView }) {
  const items = [
    { on: d.combinesWith.product, label: "Product discounts", Icon: Package },
    { on: d.combinesWith.order, label: "Order discounts", Icon: ShoppingBag },
    { on: d.combinesWith.shipping, label: "Shipping discounts", Icon: Truck },
  ];
  return (
    <span className="inline-flex items-center gap-1.5">
      {items.map(({ on, label, Icon }) => (
        <span key={label} title={`${label}: ${on ? "can combine" : "cannot combine"}`} className={on ? "text-fg" : "text-dim opacity-40"}>
          <Icon className="size-3.5" aria-hidden />
          <span className="sr-only">{label}: {on ? "can combine" : "cannot combine"}</span>
        </span>
      ))}
    </span>
  );
}

export default async function DiscountsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const now = new Date();
  const [res, views] = await Promise.all([
    engineOrgFetch<{ discounts: DiscountView[] }>(session, "/discounts"),
    savedViewsFor(session, "discounts"),
  ]);
  let items = res.ok ? res.data.discounts : [];
  if (params.q) items = items.filter((d) => matchesNeedle(params.q!, d.code, d.title));
  if (params.method) items = items.filter((d) => d.method === params.method);
  if (params.status) items = items.filter((d) => statusOf(d, now) === params.status);

  const paged = slicePage(items, params);
  const { prevHref, nextHref } = pageHrefs("/discounts", params, paged.nextCursor);

  const rows: IndexRow[] = paged.items.map((d) => {
    const name = d.code || d.title || "Untitled";
    return {
      id: d.id,
      label: name,
      version: d.version,
      sort: { title: name, used: d.usedCount },
      cells: {
        title: (
          <span className="block min-w-[220px]">
            <RowLink href={`/discounts/${d.id}`}>{d.code ? <span className="font-mono">{d.code}</span> : name}</RowLink>
            <span className="block max-w-[420px] truncate text-[13px] text-muted">{summaryOf(d, session.principal.currency)}</span>
          </span>
        ),
        status: <DiscountStatusBadge status={statusOf(d, now)} />,
        method: <span className="text-muted">{d.method === "code" ? "Code" : "Automatic"}</span>,
        eligibility: <span className="whitespace-nowrap text-muted">{d.customerIds.length > 0 ? "Specific customers" : "All customers"}</span>,
        type: <span className="whitespace-nowrap">{typeLabel(typeOf(d))}</span>,
        combinations: <Combinations d={d} />,
        used: <span className="tabular-nums text-muted">{formatInt(d.usedCount)}{d.usageLimit ? ` / ${formatInt(d.usageLimit)}` : ""}</span>,
      },
    };
  });

  return (
    <Page
      title="Discounts"
      secondary={[
        <ExportDialogButton
          key="export"
          resource="discounts"
          entityPlural="discounts"
          params={params}
          action="discounts.export"
        />,
      ]}
      primary={<CreateDiscountMenu />}
    >
      <IndexTable
        resource="discounts"
        staffId={session.principal.id}
        columns={[
          { key: "title", label: "Title", sortable: true },
          { key: "status", label: "Status" },
          { key: "method", label: "Method" },
          { key: "eligibility", label: "Eligibility" },
          { key: "type", label: "Type" },
          { key: "combinations", label: "Combinations" },
          { key: "used", label: "Used", align: "right", sortable: true },
        ]}
        rows={rows}
        filters={[
          { key: "method", label: "Method", type: "select", options: [{ value: "code", label: "Code" }, { value: "automatic", label: "Automatic" }] },
          { key: "status", label: "Status", type: "select", options: [{ value: "active", label: "Active" }, { value: "scheduled", label: "Scheduled" }, { value: "expired", label: "Expired" }] },
        ]}
        params={params}
        views={views}
        bulkActions={[
          {
            label: "Activate",
            action: "cm.discount.update",
            method: "PATCH",
            path: "/discounts/{id}?expectedVersion={version}",
            body: { active: true },
          },
          {
            label: "Deactivate",
            action: "cm.discount.update",
            method: "PATCH",
            path: "/discounts/{id}?expectedVersion={version}",
            body: { active: false },
          },
          {
            label: "Delete discounts",
            action: "cm.discount.delete",
            method: "DELETE",
            path: "/discounts/{id}?expectedVersion={version}",
            tone: "danger",
            confirm: "Delete {n} discount(s)?",
            overflow: true,
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "discounts", text: "Create a code or automatic discount to reward your customers.", actionLabel: "Create discount", actionHref: "/discounts/new", actionName: "cm.discount.create" }}
        searchPlaceholder="Search discounts"
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
