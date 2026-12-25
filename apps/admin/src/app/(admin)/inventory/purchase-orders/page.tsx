import type { Metadata } from "next";
import Link from "next/link";
import { Plus } from "lucide-react";
import { InventoryTabs } from "../../../../components/inv-ui/inventory-tabs.tsx";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { btn, card } from "../../../../components/inv-ui/styles.ts";
import { getLocations } from "../../../../lib/inv/reads.ts";
import { getPurchaseOrders } from "../../../../lib/inv/po-reads.ts";
import { calendarDate, isPurchaseOrderStatus, PO_TABS } from "../../../../lib/inv/po-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { PurchaseOrdersTable, type PurchaseOrderTableRow } from "./purchase-orders-table.tsx";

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

  const tableRows: PurchaseOrderTableRow[] = page.purchaseOrders.map((po) => ({
    id: po.id,
    name: po.name,
    referenceNumber: po.referenceNumber,
    supplierName: po.supplier.name,
    destinationName: place.get(po.destinationLocationId) ?? "—",
    status: po.status,
    version: po.version,
    receivedQuantity: po.totals.received,
    totalQuantity: po.totals.quantity,
    expectedLabel: calendarDate(po.expectedDate, thisYear),
    totalAmount: po.totals.cost.amount,
    currencyCode: po.totals.cost.currencyCode,
  }));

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
          <PurchaseOrdersTable rows={tableRows} filtered={filtered} />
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
