import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { DataTable, type Column } from "../../../../components/inv-ui/data-table.tsx";
import { InventoryTabs } from "../../../../components/inv-ui/inventory-tabs.tsx";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { Money } from "../../../../components/inv-ui/money.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { btn, card } from "../../../../components/inv-ui/styles.ts";
import { getLocations } from "../../../../lib/inv/reads.ts";
import { getPurchaseOrders } from "../../../../lib/inv/po-reads.ts";
import { calendarDate, isPurchaseOrderStatus, PO_STATUS, PO_TABS, type PurchaseOrder } from "../../../../lib/inv/po-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";

export const metadata: Metadata = { title: "Purchase orders" };
export const dynamic = "force-dynamic";

export default async function PurchaseOrdersPage({ searchParams }: { searchParams: Promise<{ status?: string; q?: string; after?: string }> }) {
  const session = await requireServerSession();
  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const status = isPurchaseOrderStatus(params.status) ? params.status : undefined;

  const [page, locations] = await Promise.all([
    getPurchaseOrders(session, { status, q: q || undefined, after: params.after }),
    getLocations(session, { includeInactive: true }),
  ]);
  const place = new Map(locations.map((l) => [l.id, l.name]));
  const thisYear = new Date().getFullYear();
  const filtered = status !== undefined || q !== "";

  const columns: Column<PurchaseOrder>[] = [
    {
      key: "po",
      header: "Purchase order",
      cell: (po) => (
        <div>
          <Link href={`/inventory/purchase-orders/${po.id}`} className="font-medium text-fg hover:underline">
            {po.name}
          </Link>
          {po.referenceNumber ? <p className="text-xs text-muted">{po.referenceNumber}</p> : null}
        </div>
      ),
    },
    { key: "supplier", header: "Supplier", cell: (po) => po.supplier.name, className: "hidden sm:table-cell" },
    { key: "destination", header: "Destination", cell: (po) => place.get(po.destinationLocationId) ?? "—", className: "hidden md:table-cell" },
    { key: "status", header: "Status", cell: (po) => <StatusBadge label={PO_STATUS[po.status].label} tone={PO_STATUS[po.status].tone} /> },
    {
      key: "received",
      header: "Received",
      cell: (po) => (po.status === "DRAFT" ? <span className="text-muted">—</span> : `${po.totals.received} of ${po.totals.quantity}`),
      className: "hidden sm:table-cell",
    },
    { key: "expected", header: "Expected arrival", cell: (po) => <span className="whitespace-nowrap text-muted">{calendarDate(po.expectedDate, thisYear)}</span>, className: "hidden lg:table-cell" },
    { key: "total", header: "Total", align: "right", cell: (po) => <Money amount={po.totals.cost.amount} currency={po.totals.cost.currencyCode} /> },
  ];

  const href = (s: string | null) => {
    const qs = new URLSearchParams();
    if (s) qs.set("status", s);
    if (q) qs.set("q", q);
    const text = qs.toString();
    return text ? `/inventory/purchase-orders?${text}` : "/inventory/purchase-orders";
  };

  return (
    <div>
      <InventoryTabs />
      <PageFrame
        title="Purchase orders"
        icon={ClipboardList}
        actions={
          <Link href="/inventory/purchase-orders/new" className={btn.primary}>
            <Plus className="size-4" aria-hidden />
            Create purchase order
          </Link>
        }
      >
        <section className={card}>
          <ListToolbar
            tabs={PO_TABS.map((t) => ({ label: t.label, href: href(t.status), active: (t.status ?? undefined) === status }))}
            q={q}
            placeholder="Search purchase orders"
            hidden={{ status }}
          />
          <DataTable
            label="Purchase orders"
            columns={columns}
            rows={page.purchaseOrders}
            rowKey={(po) => po.id}
            empty={
              filtered ? (
                <p className="text-sm text-muted">No purchase orders match this view.</p>
              ) : (
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-fg">Manage what you order from suppliers</p>
                  <p className="text-sm text-muted">Create a purchase order to track stock you have ordered, and receive it when it arrives.</p>
                  <Link href="/inventory/purchase-orders/new" className={`${btn.primary} mt-2`}>
                    Create purchase order
                  </Link>
                </div>
              )
            }
          />
          {page.nextCursor ? (
            <div className="flex justify-center border-t border-line px-3 py-2">
              <Link
                href={`${href(status ?? null)}${href(status ?? null).includes("?") ? "&" : "?"}after=${encodeURIComponent(page.nextCursor)}`}
                className={btn.plain}
              >
                Next page
              </Link>
            </div>
          ) : null}
        </section>
      </PageFrame>
    </div>
  );
}
