import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../../components/page.tsx";
import { EmptyState } from "../../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { CustomReportFieldsResponse, CustomReportRecord } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { CustomReportBuilder } from "../custom-report-builder.tsx";

export const metadata: Metadata = { title: "Custom report" };
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function CustomReportPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const [fields, saved] = await Promise.all([
    engineOrgFetch<CustomReportFieldsResponse>(session, "/reports/custom/fields"),
    engineOrgFetch<{ report: CustomReportRecord }>(session, `/reports/custom/${id}`),
  ]);
  if (!saved.ok && saved.status === 404) notFound();
  return (
    <Page title={saved.ok ? saved.data.report.name : "Custom report"} breadcrumb={[{ label: "Reports", href: "/reports" }]} subtitle="Custom report">
      {fields.ok && saved.ok
        ? <CustomReportBuilder fields={fields.data} report={saved.data.report} />
        : <EmptyState title="This report could not be loaded" description={(!fields.ok ? fields.error : !saved.ok ? saved.error : "") || "Try again."} />}
    </Page>
  );
}
