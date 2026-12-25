import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import type { CustomerBulkRow } from "../../../../lib/resource-bulk.ts";
import { CustomerBulkEditor } from "./customer-bulk-editor.tsx";

export const metadata: Metadata = { title: "Bulk edit customers" };
export const dynamic = "force-dynamic";

type RawCustomerDetail = {
  id: string;
  redacted?: boolean;
  version?: number;
  email?: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  tags?: string[];
  taxExempt?: boolean;
  note?: string | null;
};

export default async function CustomerBulkPage({
  searchParams,
}: {
  searchParams: Promise<{ ids?: string }>;
}) {
  const session = await requireServerSession();
  const { ids } = await searchParams;
  const requested = (ids ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);

  let customers: RawCustomerDetail[] = [];
  if (requested.length > 0) {
    const batchRes = await engineOrgFetch<{ customers: RawCustomerDetail[] }>(
      session,
      `/customers?ids=${encodeURIComponent(requested.join(","))}&limit=${requested.length}`,
    );
    if (batchRes.ok) {
      const byId = new Map(batchRes.data.customers.map((c) => [c.id, c]));
      customers = requested.map((id) => byId.get(id)).filter((c): c is RawCustomerDetail => Boolean(c));
    }
  } else {
    const listRes = await engineOrgFetch<{ customers: RawCustomerDetail[] }>(session, "/customers?first=25&redacted=false&includePhone=true");
    customers = listRes.ok ? listRes.data.customers : [];
  }

  const rows: CustomerBulkRow[] = customers.flatMap((c) => {
    if (c.redacted) return [];
    return [
      {
        id: c.id,
        version: c.version ?? 1,
        email: c.email ?? "",
        firstName: c.firstName ?? "",
        lastName: c.lastName ?? "",
        phone: c.phone ?? "",
        tags: (c.tags ?? []).join(", "),
        taxExempt: Boolean(c.taxExempt),
        note: c.note ?? "",
      },
    ];
  });

  return (
    <Page title="Bulk edit customers" breadcrumb={[{ label: "Customers", href: "/customers" }]} fullWidth>
      <CustomerBulkEditor initialRows={rows} />
    </Page>
  );
}
