import type { Metadata } from "next";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { getItemsByIds, getLocations } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { TransferForm } from "../transfer-form.tsx";

export const metadata: Metadata = { title: "Create transfer" };
export const dynamic = "force-dynamic";

export default async function NewTransferPage({
  searchParams,
}: {
  searchParams: Promise<{ items?: string }>;
}) {
  const session = await requireServerSession();
  const { items: rawItems } = await searchParams;
  const itemIds = (rawItems ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 100);
  const [locations, found] = await Promise.all([
    getLocations(session),
    itemIds.length > 0 ? getItemsByIds(session, itemIds) : Promise.resolve(new Map()),
  ]);
  const initialLines = itemIds
    .map((id) => found.get(id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .map((item) => ({ item, quantity: 1 }));
  return (
    <PageFrame title="Create transfer" back={{ href: "/inventory/transfers", label: "Transfers" }}>
      <TransferForm mode="create" locations={locations.map((l) => ({ id: l.id, name: l.name }))} initialLines={initialLines} />
    </PageFrame>
  );
}
