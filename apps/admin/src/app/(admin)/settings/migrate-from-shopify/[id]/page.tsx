import { Pill, SectionCard, SettingsFrame, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { relativeDate } from "../../../../../lib/relative.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ImportResult, type ImportJob, type Report } from "../import-form.tsx";

export default async function ImportReport({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const back = { href: "/settings/migrate-from-shopify", label: "Import from Shopify" };
  const error = (message: string) => <SettingsFrame title="Import report" back={back}><p role="alert" className="banner banner-err">{message}</p></SettingsFrame>;
  if (session.principal.role === "agent") return error("Only shop staff can view an import.");
  if (!/^[a-f0-9-]{36}$/i.test(id)) return error("Import not found.");
  const path = `/import-jobs/${id}`;
  const job = await engineOrgFetch<ImportJob>(session, path);
  if (!job.ok) return error(job.error);
  if (job.data.id !== id) return error("Import not found.");
  const run = job.data;
  const date = relativeDate(run.createdAt);
  if (run.status === "queued" || run.status === "running") {
    const kind = run.dryRun ? "Preview" : "Import";
    return (
      <SettingsFrame back={back} title={`${kind} of ${date}`}
        actions={<div className="flex gap-2">
          <a className={secondaryButton} href={`/settings/migrate-from-shopify/${id}`}>Refresh</a>
          <button type="button" className={secondaryButton} disabled>Download report</button>
        </div>}>
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-hover px-4 py-3 text-sm">
          <strong className="font-medium">{kind} {run.status === "queued" ? "queued" : "in progress"}</strong>
          <span className="text-xs text-muted">Shopify store {kind.toLowerCase()} {run.status === "queued" ? "queued" : "started"} on {date}.</span>
        </div>
        <SectionCard title="Import status">
          <div className="grid justify-items-start gap-1">
            <Pill>{run.status === "running" ? "Running" : "Queued"}</Pill>
            <p className="text-xs text-muted">{run.stage.replaceAll("_", " ")} · {run.total === null ? `${run.completed} records processed` : `${run.completed} of ${run.total} records processed`}</p>
          </div>
        </SectionCard>
      </SettingsFrame>
    );
  }
  const report = await engineOrgFetch<Report>(session, path + "/report");
  if (!report.ok) return error(report.error);
  if (report.data.json.dryRun !== job.data.dryRun) return error("This report does not match the run.");
  return <SettingsFrame back={back} title={`${job.data.dryRun ? "Preview" : "Import"} of ${date}`}>
    <ImportResult job={job.data} report={report.data} />
  </SettingsFrame>;
}
