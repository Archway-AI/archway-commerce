import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { customerBulkRow, type RawCustomerDetail } from "../../../../lib/resource-bulk.ts";
import { CustomerBulkEditor } from "./customer-bulk-editor.tsx";

export const metadata: Metadata = { title: "Bulk edit customers" };
export const dynamic = "force-dynamic";

export default async function CustomerBulkPage({
  searchParams,
}: {
  searchParams: Promise<{ ids?: string }>;
}) {
  const session = await requireServerSession();
  const { ids } = await searchParams;
  const requested = [...new Set((ids ?? "").split(",").map((x) => x.trim()).filter(Boolean))].slice(0, 50);

  let failed = false;
  let customers: RawCustomerDetail[] = [];
  if (requested.length > 0) {
    const batchRes = await engineOrgFetch<{ customers: RawCustomerDetail[] }>(
      session,
      `/customers?ids=${encodeURIComponent(requested.join(","))}&limit=${requested.length}`,
    );
    failed = !batchRes.ok;
    if (batchRes.ok) {
      const byId = new Map(batchRes.data.customers.map((c) => [c.id, c]));
      customers = requested.map((id) => byId.get(id)).filter((c): c is RawCustomerDetail => Boolean(c));
    }
  } else {
    const listRes = await engineOrgFetch<{ customers: RawCustomerDetail[] }>(session, "/customers?first=25&redacted=false&includePhone=true");
    failed = !listRes.ok;
    customers = listRes.ok ? listRes.data.customers : [];
  }

  const rows = customers.flatMap(c => customerBulkRow(c) ?? []);

  return (
    <Page title={failed ? "Edit customers" : `Edit ${rows.length} customer${rows.length === 1 ? "" : "s"}`} breadcrumb={[{ label: "Customers", href: "/customers" }]} fullWidth>
      {failed ? <p role="alert">Could not load customers.</p> : <>
        {rows.length < Math.max(requested.length, customers.length) && <p role="alert">Some customers are unavailable and cannot be edited.</p>}
        <CustomerBulkEditor initialRows={rows} />
      </>}
    </Page>
  );
}
