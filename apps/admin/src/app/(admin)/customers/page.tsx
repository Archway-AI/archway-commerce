import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { CsvImportDialogButton } from "../../../components/csv-import-dialog.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { PlainBadge } from "../../../components/badges.tsx";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, dash, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { fullName, locationOf, type EngineCustomer } from "./customer-data.ts";

export const metadata: Metadata = { title: "Customers" };
export const dynamic = "force-dynamic";

const ORDER_COUNTS = [{ value: "0", label: "No orders" }, { value: "1", label: "1 order" }, { value: "2", label: "2 or more orders" }];

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [loaded, views] = await Promise.all([
    loadList<"customers", EngineCustomer>(session, "/customers", "customers", pagingQuery(params, {
      redacted: "false",
      includeStats: "true",
      includeDefaultAddress: "true",
      q: params.q ?? "",
      marketing: params.marketing ?? "",
      tag: params.tag ?? "",
    })),
    savedViewsFor(session, "customers"),
  ]);
  const countOf = (c: EngineCustomer) => c.ordersCount ?? 0;

  let items = loaded.items;
  if (params.orders === "0") items = items.filter((c) => countOf(c) === 0);
  if (params.orders === "1") items = items.filter((c) => countOf(c) === 1);
  if (params.orders === "2") items = items.filter((c) => countOf(c) >= 2);

  const rows: IndexRow[] = items.map((c) => {
    const name = fullName(c);
    const location = locationOf(c.defaultAddress ?? null, c);
    const orders = c.ordersCount ?? 0;
    const spent = c.totalSpentMinor ?? "0";
    const currency = c.currency ?? session.principal.currency;
    return {
      id: c.id,
      label: name,
      sort: { name, orders, spent: Number(spent) },
      cells: {
        name: <RowLink href={`/customers/${c.id}`}>{name}</RowLink>,
        subscription: c.acceptsMarketing === undefined ? dash : <PlainBadge label={c.acceptsMarketing ? "Subscribed" : "Not subscribed"} tone={c.acceptsMarketing ? "success" : "neutral"} />,
        location: location || dash,
        orders: <span className="tabular-nums">{formatInt(orders)}</span>,
        spent: <span className="tabular-nums">{formatMoney(spent, currency)}</span>,
        tags: c.tags && c.tags.length > 0 ? c.tags.join(", ") : dash,
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/customers", params, loaded.nextCursor);

  return (
    <Page
      title="Customers"
      primary={{ label: "Add customer", action: "cm.customer.create", href: "/customers/new" }}
      secondary={[
        { label: "Merge customers", action: "cm.customer.merge", href: "/customers/merge" },
        <CsvImportDialogButton
          key="import"
          resource="customers"
          entityPlural="customers"
          shopCurrency={session.principal.currency}
        />,
        <ExportDialogButton
          key="export"
          resource="customers"
          entityPlural="customers"
          params={params}
          action="customers.export"
        />,
      ]}
    >
      <IndexTable
        key={params.orders ?? ""}
        resource="customers"
        staffId={session.principal.id}
        columns={[
          { key: "name", label: "Customer name", sortable: true },
          { key: "subscription", label: "Email subscription" },
          { key: "location", label: "Location" },
          { key: "orders", label: "Orders", align: "right", sortable: true },
          { key: "spent", label: "Amount spent", align: "right", sortable: true },
          { key: "tags", label: "Tags", defaultHidden: true },
        ]}
        rows={rows}
        filters={[
          { key: "marketing", label: "Email subscription", type: "select", options: [{ value: "subscribed", label: "Subscribed" }, { value: "unsubscribed", label: "Not subscribed" }] },
          { key: "tag", label: "Tagged with", type: "text" },
          { key: "orders", label: "Number of orders", type: "select", options: ORDER_COUNTS },
        ]}
        params={params}
        views={views}
        availableTags={[...new Set(items.flatMap((c) => c.tags ?? []))]}
        selectAllConfig={params.orders ? undefined : {
          listPath: "/customers",
          responseKey: "customers",
          query: {
            redacted: "false",
            q: params.q ?? "",
            marketing: params.marketing ?? "",
            tag: params.tag ?? "",
          },
        }}
        selectionLinks={[
          { label: "Bulk edit", action: "cm.customer.update", href: "/customers/bulk" },
          { label: "Merge customers", action: "cm.customer.merge", href: "/customers/merge", min: 2, max: 2 },
        ]}
        bulkActions={[
          {
            label: "Add tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "add",
            tagResource: "customer",
            method: "POST",
            path: "/tags/bulk",
          },
          {
            label: "Remove tags",
            action: "cm.tags.bulk_update",
            kind: "tags",
            tagMode: "remove",
            tagResource: "customer",
            method: "POST",
            path: "/tags/bulk",
            overflow: true,
          },
          {
            label: "Send account invite",
            action: "cm.customer.send_invite",
            method: "POST",
            path: "/customers/{id}/send-invite",
            body: {},
            overflow: true,
          },
          {
            label: "Erase personal data",
            action: "cm.customers.redact",
            method: "POST",
            path: "/customers/{id}/privacy/redact",
            body: { by: session.principal.name, reason: "Bulk erasure from Customers list" },
            tone: "danger",
            confirm: "Erase personal data for {n} customer(s)? This cannot be undone.",
            overflow: true,
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "customers", text: "Customers appear here after their first order." }}
        searchPlaceholder="Search customers"
        error={loaded.error}
      />
    </Page>
  );
}
