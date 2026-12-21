import type { Metadata } from "next";
import { Users } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { PlainBadge } from "../../../components/badges.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { OrderListResponse } from "../../../lib/engine-types.ts";
import { exportHref } from "../../../lib/export.ts";
import { formatMoney } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, dash, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { fullName, locationOf, totalsByEmail, type EngineCustomer } from "./customer-data.ts";

export const metadata: Metadata = { title: "Customers" };
export const dynamic = "force-dynamic";

const ORDER_COUNTS = [{ value: "0", label: "No orders" }, { value: "1", label: "1 order" }, { value: "2", label: "2 or more orders" }];

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [loaded, ordersRes, views] = await Promise.all([
    loadList<"customers", EngineCustomer>(session, "/customers", "customers", pagingQuery(params, {
      redacted: "false", q: params.q ?? "", marketing: params.marketing ?? "", tag: params.tag ?? "",
    })),
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=100"),
    savedViewsFor(session, "customers"),
  ]);
  const totals = totalsByEmail(ordersRes.ok ? ordersRes.data.orders : []);
  const countOf = (email: string) => totals.get(email.toLowerCase())?.count ?? 0;

  let items = loaded.items;
  if (params.orders === "0") items = items.filter((c) => countOf(c.email) === 0);
  if (params.orders === "1") items = items.filter((c) => countOf(c.email) === 1);
  if (params.orders === "2") items = items.filter((c) => countOf(c.email) >= 2);

  // The list carries no address, so the location comes from each customer's saved default address.
  const details = await Promise.all(items.map((c) => engineOrgFetch<EngineCustomer>(session, `/customers/${encodeURIComponent(c.id)}`)));

  const rows: IndexRow[] = items.map((c, i) => {
    const name = fullName(c);
    const detail = details[i]?.ok ? details[i].data : null;
    const location = locationOf(detail?.defaultAddress ?? detail?.addresses?.[0] ?? null, c);
    const t = totals.get(c.email.toLowerCase());
    const orders = t?.count ?? c.ordersCount ?? 0;
    const spent = t ? t.spentMinor.toString() : (c.totalSpentMinor ?? "0");
    const currency = c.currency ?? session.principal.currency;
    return {
      id: c.id,
      label: name,
      sort: { name, orders, spent: Number(spent) },
      cells: {
        name: <RowLink href={`/customers/${c.id}`}>{name}</RowLink>,
        subscription: c.acceptsMarketing === undefined ? dash : <PlainBadge label={c.acceptsMarketing ? "Subscribed" : "Not subscribed"} tone={c.acceptsMarketing ? "success" : "neutral"} />,
        location: location || dash,
        orders: <span className="tabular-nums">{orders}</span>,
        spent: <span className="tabular-nums">{formatMoney(spent, currency)}</span>,
        tags: c.tags && c.tags.length > 0 ? c.tags.join(", ") : dash,
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/customers", params, loaded.nextCursor);

  return (
    <Page
      title="Customers"
      icon={Users}
      primary={{ label: "Add customer", action: "cm.customer.create", href: "/customers/new" }}
      secondary={[
        { label: "Merge customers", action: "cm.customer.merge", href: "/customers/merge" },
        { label: "Import", action: "cm.import.start", href: "/settings/migrate-from-shopify?focus=customers" },
        { label: "Export", action: "customers.export", href: exportHref("customers", params) },
      ]}
    >
      <IndexTable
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
