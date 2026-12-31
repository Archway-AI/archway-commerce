import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DataTable, type Column } from "../../../../../components/inv-ui/data-table.tsx";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { ProductCell } from "../../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../../components/inv-ui/status-badge.tsx";
import { card } from "../../../../../components/inv-ui/styles.ts";
import { relativeDate } from "../../../../../lib/inv/dates.ts";
import { hasRealVariant, plural } from "../../../../../lib/inv/format.ts";
import { TRANSFER_STATUS } from "../../../../../lib/inv/labels.ts";
import { getItemsByIds, getLocations, getShop, getTransfer } from "../../../../../lib/inv/reads.ts";
import type { InventoryItem, TransferLine } from "../../../../../lib/inv/types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { TransferActions, type ReceiveLine } from "./transfer-actions.tsx";

export const metadata: Metadata = { title: "Transfer" };
export const dynamic = "force-dynamic";

const outstanding = (l: TransferLine) => Math.max(0, l.shippedQuantity - l.receivedQuantity - l.rejectedQuantity);

export default async function TransferPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const transfer = await getTransfer(session, id);
  if (!transfer) notFound();

  const [locations, shop, items] = await Promise.all([
    getLocations(session, { includeInactive: true }),
    getShop(session),
    getItemsByIds(session, transfer.lineItems.map((l) => l.inventoryItemId)),
  ]);
  const place = new Map(locations.map((l) => [l.id, l]));
  const originName = place.get(transfer.originLocationId)?.name ?? "Unknown location";
  const destinationName = place.get(transfer.destinationLocationId)?.name ?? "Unknown location";
  const now = new Date();
  const status = TRANSFER_STATUS[transfer.status];
  const shipped = transfer.status !== "DRAFT" && transfer.shippedAt !== null;

  const receiveLines: ReceiveLine[] = transfer.lineItems
    .filter((l) => outstanding(l) > 0)
    .map((l) => {
      const item = items.get(l.inventoryItemId);
      return {
        lineId: l.id,
        title: item?.productTitle ?? "Product",
        variant: item && hasRealVariant(item.variantTitle) ? item.variantTitle : null,
        sku: item?.sku ?? null,
        imageUrl: item?.imageUrl ?? null,
        outstanding: outstanding(l),
      };
    });

  type Row = { line: TransferLine; item: InventoryItem | undefined };
  const rows: Row[] = transfer.lineItems.map((line) => ({ line, item: items.get(line.inventoryItemId) }));
  const columns: Column<Row>[] = [
    {
      key: "product",
      header: "Product",
      cell: ({ item, line }) => (
        <>
        {item ? (
          <ProductCell url={item.imageUrl} title={item.productTitle} variant={hasRealVariant(item.variantTitle) ? item.variantTitle : null} href={`/products/${item.productId}`} />
        ) : (
          <span className="text-muted">Product no longer available</span>
        )}
        <div className="mt-1 text-[13px] text-muted sm:hidden">
          SKU {item?.sku ?? "—"}
          {shipped && <div>Rejected {line.rejectedQuantity} · On the way {transfer.status === "CANCELED" ? 0 : outstanding(line)}</div>}
        </div>
        </>
      ),
    },
    { key: "sku", header: "SKU", className: "hidden whitespace-nowrap text-muted sm:table-cell", cell: ({ item }) => item?.sku ?? "—" },
    { key: "qty", header: "Quantity", align: "right", cell: ({ line }) => line.totalQuantity },
    ...(shipped
      ? ([
          { key: "received", header: "Received", align: "right", cell: ({ line }) => line.receivedQuantity },
          { key: "rejected", header: "Rejected", className: "hidden sm:table-cell", align: "right", cell: ({ line }: Row) => line.rejectedQuantity },
          { key: "remaining", header: "On the way", className: "hidden sm:table-cell", align: "right", cell: ({ line }) => (transfer.status === "CANCELED" ? 0 : outstanding(line)) },
        ] as Column<Row>[])
      : []),
  ];

  return (
    <PageFrame
      title={transfer.name}
      back={{ href: "/inventory/transfers", label: "Transfers" }}
      badges={<StatusBadge label={status.label} tone={status.tone} />}
      subtitle={`Created ${relativeDate(transfer.dateCreated, now, shop.ianaTimezone, { withTime: true })}`}
      actions={<TransferActions transfer={transfer} originName={originName} destinationName={destinationName} receiveLines={receiveLines} />}
    >
      <div className="grid items-start gap-4 lg:grid-cols-3">
        <section className={`${card} lg:col-span-2`}>
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-medium text-fg">Items</h2>
            <p className="text-[13px] text-muted">
              {shipped ? `${transfer.receivedQuantity} of ${plural(transfer.totalQuantity, "unit")} received` : plural(transfer.totalQuantity, "unit")}
            </p>
          </div>
          <DataTable label="Items in this transfer" columns={columns} rows={rows} rowKey={({ line }) => line.id} />
        </section>

        <aside className={`${card} h-fit pb-2 text-[13px]`}>
          <h2 className="border-b! border-line! px-4 py-3 text-sm font-medium">Summary</h2>
          <Detail title="Origin" value={originName} />
          <Detail title="Destination" value={destinationName} />
          {transfer.shippedAt ? <Detail title="Marked in transit" value={relativeDate(transfer.shippedAt, now, shop.ianaTimezone, { withTime: true })} /> : null}
          {transfer.completedAt ? <Detail title={transfer.status === "CANCELED" ? "Canceled" : "Received"} value={relativeDate(transfer.completedAt, now, shop.ianaTimezone, { withTime: true })} /> : null}
          <Detail title="Reference number" value={transfer.referenceName ?? "—"} />
          <Detail title="Tags" value={transfer.tags.length ? transfer.tags.join(", ") : "—"} />
          <Detail title="Note" value={transfer.note ?? "—"} />
        </aside>
      </div>
    </PageFrame>
  );
}

function Detail({ title, value, sub }: { title: string; value: string; sub?: string | null }) {
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-4 px-4 py-1 text-right">
      <p className="text-left text-muted">{title}</p>
      <p className="text-fg">{value}</p>
      {sub ? <p className="col-start-2 text-xs text-muted">{sub}</p> : null}
    </div>
  );
}

