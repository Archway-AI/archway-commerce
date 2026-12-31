import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { CsvImportDialogButton } from "../../../components/csv-import-dialog.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, dash, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { fullName, locationOf, type EngineCustomer } from "./customer-data.ts";

export const metadata: Metadata = { title: "Customers" };
export const dynamic = "force-dynamic";

const subscribedQuery = "marketing=subscribed";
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

  const complete = !loaded.error && !loaded.nextCursor && !params.cursor && !params.marketing && !params.orders && !params.q && !params.tag;
  const subscribers = complete && loaded.items.every(c => c.acceptsMarketing != null)
    ? loaded.items.filter(c => c.acceptsMarketing).length : undefined;
  const withoutOrders = complete && loaded.items.every(c => c.ordersCount != null)
    ? loaded.items.filter(c => c.ordersCount === 0).length : undefined;
  let items = loaded.items;
  if (params.orders === "0") items = items.filter((c) => c.ordersCount === 0);
  if (params.orders === "1") items = items.filter((c) => c.ordersCount === 1);
  if (params.orders === "2") items = items.filter((c) => c.ordersCount != null && c.ordersCount >= 2);

  const rows: IndexRow[] = items.map((c) => {
    const name = fullName(c);
    const location = locationOf(c.defaultAddress ?? null, c);
    const orders = c.ordersCount;
    const spent = c.totalSpentMinor;
    const currency = c.currency ?? session.principal.currency;
    return {
      id: c.id,
      label: c.email && name !== c.email ? `${name} (${c.email})` : name,
      sort: { name, orders: orders ?? -1, spent: spent == null ? -1 : Number(spent) },
      cells: {
        name: (
          <RowLink href={`/customers/${c.id}`}>
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-strong text-xs">
                {[c.firstName, c.lastName].map(part => part?.trim().at(0)).join("").toUpperCase() || name.at(0)?.toUpperCase()}
              </span>
              <span className="min-w-0 wrap-anywhere">
                {name}
                {c.email && name !== c.email && <span className="block text-xs font-normal text-muted">{c.email}</span>}
              </span>
            </span>
          </RowLink>
        ),
        location: location || dash,
        subscription: <span className="text-sm text-muted"><span className="stock-phone">Gets email · </span>{c.acceptsMarketing == null ? dash : c.acceptsMarketing ? "Yes" : "No"}</span>,
        orders: orders == null ? dash : <span className="tabular-nums">{formatInt(orders)}</span>,
        spent: spent == null ? dash : <span className="tabular-nums font-medium">{formatMoney(spent, currency)}</span>,
        tags: c.tags && c.tags.length > 0 ? c.tags.join(", ") : dash,
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/customers", params, loaded.nextCursor);

  return (
    <Page
      title="Customers"
      primary={{ label: "Add customer", action: "cm.customer.create", href: "/customers/new" }}
      more={[{ label: "Merge customers", action: "cm.customer.merge", href: "/customers/merge" }]}
      secondary={[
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
        resource="customers"
        staffId={session.principal.id}
        columns={[
          { key: "name", label: "Customer", sortable: true },
          { key: "location", label: "Lives in" },
          { key: "subscription", label: "Gets email" },
          { key: "orders", label: "Orders", align: "right", sortable: true },
          { key: "spent", label: "Spent", align: "right", sortable: true },
          { key: "tags", label: "Tags", defaultHidden: true },
        ]}
        rows={rows}
        filters={[
          { key: "marketing", label: "Email subscription", type: "select", options: [{ value: "subscribed", label: "Subscribed" }, { value: "unsubscribed", label: "Not subscribed" }] },
          { key: "tag", label: "Tagged with", type: "text" },
          { key: "orders", label: "Number of orders", type: "select", options: ORDER_COUNTS },
        ]}
        params={params}
        allCount={complete ? loaded.items.length : undefined}
        tabs={[
          { key: subscribedQuery, label: subscribers == null ? "Gets email" : `Gets email ${formatInt(subscribers)}`, query: subscribedQuery },
          { key: "orders=0", label: withoutOrders == null ? "No orders yet" : `No orders yet ${formatInt(withoutOrders)}`, query: "orders=0" },
        ]}
        views={views}
        availableTags={[...new Set(items.flatMap((c) => c.tags ?? []))]}
        // Order counts are filtered on this page. A store-wide read would also select excluded customers.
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
            confirm: "Send account invitations by email to the selected customers ({n})?",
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
