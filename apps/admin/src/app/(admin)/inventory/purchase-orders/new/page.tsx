import type { Metadata } from "next";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { getLocations, getShop } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { PurchaseOrderForm } from "../purchase-order-form.tsx";

export const metadata: Metadata = { title: "Create purchase order" };
export const dynamic = "force-dynamic";

export default async function NewPurchaseOrderPage() {
  const session = await requireServerSession();
  const [locations, shop] = await Promise.all([getLocations(session), getShop(session)]);
  return (
    <PageFrame title="Create purchase order" back={{ href: "/inventory/purchase-orders", label: "Purchase orders" }}>
      <PurchaseOrderForm mode="create" shopCurrency={shop.currencyCode} locations={locations.map((l) => ({ id: l.id, name: l.name }))} />
    </PageFrame>
  );
}
