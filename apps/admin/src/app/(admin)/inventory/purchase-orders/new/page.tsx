import type { Metadata } from "next";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { getItemsByIds, getLocations, getShop } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { PurchaseOrderForm } from "../purchase-order-form.tsx";

export const metadata: Metadata = { title: "Create purchase order" };
export const dynamic = "force-dynamic";

export default async function NewPurchaseOrderPage({
  searchParams,
}: {
  searchParams: Promise<{ items?: string }>;
}) {
  const session = await requireServerSession();
  const { items: rawItems } = await searchParams;
  const itemIds = (rawItems ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100);
  const [locations, shop, found] = await Promise.all([
    getLocations(session),
    getShop(session),
    itemIds.length > 0 ? getItemsByIds(session, itemIds) : Promise.resolve(new Map()),
  ]);
  const initialLines = itemIds
    .map((id) => found.get(id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .map((item) => ({
      inventoryItemId: item.inventoryItemId,
      productTitle: item.productTitle,
      variantTitle: item.variantTitle,
      sku: item.sku,
      imageUrl: item.imageUrl,
      quantity: "1",
      unitCost: "",
    }));
  return (
    <PageFrame title="Create purchase order" back={{ href: "/inventory/purchase-orders", label: "Purchase orders" }}>
      <PurchaseOrderForm mode="create" shopCurrency={shop.currencyCode} locations={locations.map((l) => ({ id: l.id, name: l.name }))} initialLines={initialLines} />
    </PageFrame>
  );
}
