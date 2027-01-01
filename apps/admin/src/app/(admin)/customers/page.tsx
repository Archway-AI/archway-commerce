import { createHash } from "node:crypto";
import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { CsvImportDialogButton } from "../../../components/csv-import-dialog.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { PlainBadge } from "../../../components/badges.tsx";
import { formatInt, supportedCurrencyCode } from "../../../lib/format.ts";
import { filterQuery, pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, dash, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { customerAmount, customerMinor, fullName, locationOf, type EngineCustomer } from "./customer-data.ts";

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
  const orderFilter = params.orders?.trim();
  const invalidFilter = Boolean(orderFilter) && !ORDER_COUNTS.some(option => option.value === orderFilter);
  const countOf = (c: EngineCustomer) =>
    typeof c.ordersCount === "number" && Number.isSafeInteger(c.ordersCount) && c.ordersCount >= 0 ? c.ordersCount : null;
  const items = loaded.items.filter(c => {
    if (!orderFilter) return true;
    const count = countOf(c);
    return !invalidFilter && count !== null && (orderFilter === "2" ? count >= 2 : count === Number(orderFilter));
  });

  const { principal } = session;
  const currency = supportedCurrencyCode(principal.currency);
  // IndexTable sorts this page by number. Rank exact minor units before crossing the client boundary.
  const amounts = items.map(c => customerMinor(c.totalSpentMinor));
  const ranked = amounts.filter(n => n !== null).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const rows: IndexRow[] = items.map((c, index) => {
    const name = fullName(c);
    const location = locationOf(c.defaultAddress ?? null, c);
    const orders = countOf(c);
    const spent = amounts[index] ?? null;
    return {
      id: c.id,
      label: name,
      sort: { name, ...(orders === null ? {} : { orders }), ...(!currency || spent === null ? {} : { spent: ranked.indexOf(spent) }) },
      cells: {
        name: <RowLink href={`/customers/${c.id}`}>{name}</RowLink>,
        subscription: c.acceptsMarketing === undefined ? dash : <PlainBadge label={c.acceptsMarketing ? "Subscribed" : "Not subscribed"} tone={c.acceptsMarketing ? "success" : "neutral"} />,
        location: location || dash,
        orders: <span className="tabular-nums">{orders === null ? "Unavailable" : formatInt(orders)}</span>,
        spent: <span className="tabular-nums">{customerAmount(spent, currency)}</span>,
        tags: c.tags && c.tags.length > 0 ? c.tags.join(", ") : dash,
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/customers", params, loaded.nextCursor);

  // Remount only the customer table when its targets change, including an open confirmation.
  const selectionScope = createHash("sha256").update(JSON.stringify([
    principal.orgId, principal.consoleStoreId, principal.id, principal.role, principal.scopes,
    filterQuery(params), params.cursor, rows.map(row => row.id),
  ])).digest("hex");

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
      {!loaded.error && orderFilter && (
        <p role="status" className="mb-3 text-sm text-muted">
          {invalidFilter ? "Choose a valid number of orders." : (
            <>The order count filter and selection apply to this page only. Exports ignore this filter.
              {loaded.items.some(c => countOf(c) === null) && " Customers with unavailable order counts are excluded."}
            </>
          )}
        </p>
      )}
      <IndexTable
        key={selectionScope}
        resource="customers"
        staffId={session.principal.id}
        columns={[
          { key: "name", label: "Customer name", sortable: true },
          { key: "subscription", label: "Email subscription" },
          { key: "location", label: "Location" },
          { key: "orders", label: "Orders", align: "right", sortable: true },
          { key: "spent", label: "Net amount spent", align: "right", sortable: true },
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
        selectAllConfig={orderFilter ? undefined : {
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
        empty={{
          icon: "customers",
          text: "Customers appear here after their first order.",
          filteredText: orderFilter ? "No customers match on this page." : undefined,
        }}
        searchPlaceholder="Search customers"
        error={loaded.error}
      />
    </Page>
  );
}
