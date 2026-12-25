import type { Metadata } from "next";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { bulkOperationRow } from "../../../../lib/bulk-operations.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { BulkOperationsTable } from "./bulk-operations-table.tsx";
import { loadBulkOperations } from "./load.ts";

export const metadata: Metadata = { title: "Bulk operations" };
export const dynamic = "force-dynamic";

/** The shop's bulk query and mutation runs, newest first. A run that has not finished can be canceled. */
export default async function BulkOperationsPage() {
  const session = await requireServerSession();
  const { operations, error } = await loadBulkOperations(session);
  const rows = operations.map((op) => bulkOperationRow(op, session.principal.timezone));

  return (
    <SettingsFrame title="Bulk operations" subtitle="Large exports and imports that apps ran on this store. Showing the latest runs, newest first.">
      {error ? <div role="alert" className="banner banner-err">{error}</div> : <BulkOperationsTable rows={rows} />}
    </SettingsFrame>
  );
}
