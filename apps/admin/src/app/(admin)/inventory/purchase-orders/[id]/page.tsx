import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DataTable, type Column } from "../../../../../components/inv-ui/data-table.tsx";
import { Money } from "../../../../../components/inv-ui/money.tsx";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { ProductCell } from "../../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../../components/inv-ui/status-badge.tsx";
import { card } from "../../../../../components/inv-ui/styles.ts";
import { relativeDate } from "../../../../../lib/inv/dates.ts";
import { hasRealVariant, plural } from "../../../../../lib/inv/format.ts";
import { getPurchaseOrder } from "../../../../../lib/inv/po-reads.ts";
import { calendarDate, PO_STATUS, remainingOnLine, toMinor, type PurchaseOrderLine } from "../../../../../lib/inv/po-types.ts";
import { minorToInput } from "../../../../../lib/format.ts";
import { getItemsByIds, getLocations, getShop } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { PurchaseOrderActions, ReceiveItemsButton, type ReceiveLine } from "./purchase-order-actions.tsx";

export const metadata: Metadata = { title: "Purchase order" };
export const dynamic = "force-dynamic";

export default async function PurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const po = await getPurchaseOrder(session, id);
  if (!po) notFound();

  const [locations, shop, items] = await Promise.all([
    getLocations(session, { includeInactive: true }),
    getShop(session),
    getItemsByIds(session, po.lineItems.map((l) => l.inventoryItemId)),
  ]);
  const destination = locations.find((l) => l.id === po.destinationLocationId);
  const now = new Date();
  const status = PO_STATUS[po.status];
  const started = po.status !== "DRAFT";
  const anyRejected = po.lineItems.some((l) => l.rejectedQuantity > 0);
  const currency = po.currencyCode;

  const receiveLines: ReceiveLine[] = po.lineItems
    .filter((l) => remainingOnLine(l) > 0)
    .map((l) => ({
      lineId: l.id,
      title: l.productTitle,
      variant: hasRealVariant(l.variantTitle) ? l.variantTitle : null,
      sku: l.sku,
      imageUrl: items.get(l.inventoryItemId)?.imageUrl ?? null,
      remaining: remainingOnLine(l),
    }));
  const canReceive = (po.status === "ORDERED" || po.status === "PARTIALLY_RECEIVED") && receiveLines.length > 0;

  const columns: Column<PurchaseOrderLine>[] = [
    {
      key: "product",
      header: "Product",
      cell: (l) => (
        <ProductCell
          url={items.get(l.inventoryItemId)?.imageUrl ?? null}
          title={l.productTitle}
          variant={hasRealVariant(l.variantTitle) ? l.variantTitle : null}
          sku={l.sku}
          href={items.get(l.inventoryItemId) ? `/products/${items.get(l.inventoryItemId)!.productId}` : undefined}
        />
      ),
    },
    { key: "cost", header: "Cost per unit", align: "right", cell: (l) => <Money amount={l.unitCost.amount} currency={currency} />, className: "hidden sm:table-cell" },
    { key: "qty", header: "Quantity", align: "right", cell: (l) => l.quantity },
    ...(started
      ? ([
          {
            key: "received",
            header: "Received",
            cell: (l: PurchaseOrderLine) => <Progress received={l.receivedQuantity} rejected={l.rejectedQuantity} total={l.quantity} />,
            width: "9rem",
          },
          ...(anyRejected ? [{ key: "rejected", header: "Rejected", align: "right", cell: (l: PurchaseOrderLine) => l.rejectedQuantity, className: "hidden sm:table-cell" } as Column<PurchaseOrderLine>] : []),
        ] as Column<PurchaseOrderLine>[])
      : []),
    {
      key: "total",
      header: "Total",
      align: "right",
      cell: (l) => <Money amount={minorToInput((toMinor(l.unitCost.amount, currency) ?? 0) * l.quantity, currency)} currency={currency} />,
    },
  ];

  return (
    <PageFrame
      title={po.name}
      back={{ href: "/inventory/purchase-orders", label: "Purchase orders" }}
      badges={<StatusBadge label={status.label} tone={status.tone} />}
      subtitle={`Created ${relativeDate(po.createdAt, now, shop.ianaTimezone, { withTime: true })}${po.supplier.name ? ` · ${po.supplier.name}` : ""}`}
      actions={<PurchaseOrderActions key={po.version} purchaseOrder={po} destinationName={destination?.name ?? "the destination"} />}
    >
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <section className={card}>
            <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-fg">Items</h2>
                <p className="text-xs text-muted">
                  {started ? `${po.totals.received} of ${plural(po.totals.quantity, "unit")} received` : plural(po.totals.quantity, "unit")}
                </p>
              </div>
              {canReceive && <ReceiveItemsButton key={po.version} purchaseOrder={po} destinationName={destination?.name ?? "the destination"} receiveLines={receiveLines} />}
            </div>
            <DataTable label="Items on this purchase order" columns={columns} rows={po.lineItems} rowKey={(l) => l.id} />
            <dl className="space-y-1.5 border-t border-line px-4 py-3 text-sm">
              <div className="flex justify-between">
                <dt className="text-muted">Items</dt>
                <dd className="tabular-nums">{plural(po.totals.quantity, "unit")}</dd>
              </div>
              <div className="flex justify-between font-semibold text-fg">
                <dt>Total</dt>
                <dd>
                  <Money amount={po.totals.cost.amount} currency={po.totals.cost.currencyCode} />
                </dd>
              </div>
            </dl>
          </section>
        </div>

        <div className="space-y-4">
          <aside aria-label="Summary" className={`${card} divide-y divide-line text-sm`}>
            <h2 className="px-4 py-3 text-sm font-semibold text-fg">Summary</h2>
            <Detail title="Destination" value={destination?.name ?? "—"} sub={destination?.address.city ?? null} />
            <Detail title="Estimated arrival" value={calendarDate(po.expectedDate, now.getFullYear())} />
            {po.orderedAt ? <Detail title="Ordered" value={relativeDate(po.orderedAt, now, shop.ianaTimezone, { withTime: true })} /> : null}
            {po.closedAt ? <Detail title="Closed" value={relativeDate(po.closedAt, now, shop.ianaTimezone, { withTime: true })} /> : null}
            <Detail title="Reference number" value={po.referenceNumber ?? "—"} />
            <Detail title="Payment terms" value={po.paymentTerms ?? "—"} />
            <Detail title="Currency" value={currency} />
            <Detail title="Tags" value={po.tags.length ? po.tags.join(", ") : "—"} />
            <Detail title="Note" value={po.note ?? "—"} />
          </aside>
          <aside aria-label="Supplier" className={`${card} divide-y divide-line text-sm`}>
            <h2 className="px-4 py-3 text-sm font-semibold text-fg">Supplier</h2>
            <Detail title="Name" value={po.supplier.name} />
            {po.supplier.email ? <Detail title="Email" value={po.supplier.email} /> : null}
            {po.supplier.phone ? <Detail title="Phone" value={po.supplier.phone} /> : null}
          </aside>
        </div>
      </div>
    </PageFrame>
  );
}

function Progress({ received, rejected, total }: { received: number; rejected: number; total: number }) {
  const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  return (
    <div className="min-w-[7rem]">
      <p className="text-[13px] tabular-nums text-fg">
        {received} of {total}
        {rejected > 0 ? <span className="text-muted"> · {rejected} rejected</span> : null}
      </p>
      <div role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={received} aria-label="Received" className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-strong">
        <div className="h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function Detail({ title, value, sub }: { title: string; value: string; sub?: string | null }) {
  return (
    <div className="px-4 py-3">
      <p className="text-xs font-medium text-muted">{title}</p>
      <p className="mt-0.5 break-words text-fg">{value}</p>
      {sub ? <p className="text-xs text-muted">{sub}</p> : null}
    </div>
  );
}
