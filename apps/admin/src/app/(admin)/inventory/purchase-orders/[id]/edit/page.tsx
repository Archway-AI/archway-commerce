import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PageFrame } from "../../../../../../components/inv-ui/page-frame.tsx";
import { getPurchaseOrder } from "../../../../../../lib/inv/po-reads.ts";
import type { DraftLine } from "../../../../../../lib/inv/po-types.ts";
import { getItemsByIds, getLocations, getShop } from "../../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../../lib/principal.ts";
import { PurchaseOrderForm } from "../../purchase-order-form.tsx";

export const metadata: Metadata = { title: "Edit purchase order" };
export const dynamic = "force-dynamic";

export default async function EditPurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const po = await getPurchaseOrder(session, id);
  if (!po) notFound();
  if (po.status !== "DRAFT") redirect(`/inventory/purchase-orders/${id}`);
  const [locations, shop, items] = await Promise.all([
    getLocations(session),
    getShop(session),
    getItemsByIds(session, po.lineItems.map((l) => l.inventoryItemId)),
  ]);
  const lines: DraftLine[] = po.lineItems.map((l) => ({
    inventoryItemId: l.inventoryItemId,
    productTitle: l.productTitle,
    variantTitle: l.variantTitle,
    sku: l.sku,
    imageUrl: items.get(l.inventoryItemId)?.imageUrl ?? null,
    quantity: String(l.quantity),
    unitCost: l.unitCost.amount,
  }));
  return (
    <PageFrame title={`Edit draft ${po.name}`} back={{ href: "/inventory/purchase-orders", label: "Purchase orders" }}>
      <PurchaseOrderForm mode="edit" purchaseOrder={po} shopCurrency={shop.currencyCode} locations={locations.map((l) => ({ id: l.id, name: l.name }))} initialLines={lines} />
    </PageFrame>
  );
}
