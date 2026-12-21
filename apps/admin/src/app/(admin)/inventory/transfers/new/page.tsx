import type { Metadata } from "next";
import { PageFrame } from "../../../../../components/inv-ui/page-frame.tsx";
import { getLocations } from "../../../../../lib/inv/reads.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { TransferForm } from "../transfer-form.tsx";

export const metadata: Metadata = { title: "Create transfer" };
export const dynamic = "force-dynamic";

export default async function NewTransferPage() {
  const session = await requireServerSession();
  const locations = await getLocations(session);
  return (
    <PageFrame title="Create transfer" back={{ href: "/inventory/transfers", label: "Transfers" }}>
      <TransferForm mode="create" locations={locations.map((l) => ({ id: l.id, name: l.name }))} />
    </PageFrame>
  );
}
