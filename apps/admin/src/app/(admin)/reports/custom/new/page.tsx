import type { Metadata } from "next";
import { Page } from "../../../../../components/page.tsx";
import { EmptyState } from "../../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { CustomReportFieldsResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { CustomReportBuilder } from "../custom-report-builder.tsx";

export const metadata: Metadata = { title: "New custom report" };
export const dynamic = "force-dynamic";

export default async function NewCustomReportPage() {
  const session = await requireServerSession();
  const fields = await engineOrgFetch<CustomReportFieldsResponse>(session, "/reports/custom/fields");
  return (
    <Page title="New custom report" breadcrumb={[{ label: "Reports", href: "/reports" }]}>
      {fields.ok ? <CustomReportBuilder fields={fields.data} /> : <EmptyState title="The report builder is unavailable" description={fields.error} />}
    </Page>
  );
}
