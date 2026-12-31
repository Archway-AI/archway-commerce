import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PageFrame } from "../../../../../../components/inv-ui/page-frame.tsx";
import { getItemsByIds, getLocations, getTransfer } from "../../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../../lib/principal.ts";
import { TransferForm } from "../../transfer-form.tsx";

export const metadata: Metadata = { title: "Edit transfer" };
export const dynamic = "force-dynamic";

export default async function EditTransferPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const transfer = await getTransfer(session, id);
  if (!transfer) notFound();
  if (transfer.status !== "DRAFT") redirect(`/inventory/transfers/${id}`);
  const [locations, items] = await Promise.all([getLocations(session), getItemsByIds(session, transfer.lineItems.map((l) => l.inventoryItemId))]);
  const lines = transfer.lineItems.flatMap((l) => {
    const item = items.get(l.inventoryItemId);
    return item ? [{ item, quantity: l.totalQuantity }] : [];
  });
  return (
    <PageFrame title={`Edit ${transfer.name}`} badges={<span className="text-sm text-muted">· Draft</span>} back={{ href: "/inventory/transfers", label: "Transfers" }}>
      <TransferForm mode="edit" transfer={transfer} locations={locations.map((l) => ({ id: l.id, name: l.name }))} initialLines={lines} />
    </PageFrame>
  );
}
