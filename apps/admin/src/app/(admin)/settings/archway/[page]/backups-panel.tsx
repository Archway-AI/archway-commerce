"use client";

// Settings > Archway Commerce > Data > Backups: the schedule, "Run backup now", and the snapshots with their signed download links
// (src/ops/backups-routes.ts). The engine makes the file; a link lives 15 minutes and is made again on every load of this page.
import { useRef, useState } from "react";
import { Field, SelectInput, TextInput } from "../../../../../components/settings-kit.tsx";
import { NoticeBanner, Pill, SectionCard, Toggle, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";
import { formatDateTime } from "../../../../../lib/format.ts";
import type { SettingsRetry } from "../../../../../lib/settings-write.ts";

export type BackupSnapshot = {
  id: string; trigger: "manual" | "scheduled"; status: "pending" | "completed" | "failed"; tableCount: number; rowCount: string; byteSize: string;
  manifestSha256: string | null; errorCode: string | null; createdAt: string; completedAt: string | null; expiresAt: string | null; downloadUrl: string | null;
};
export type BackupSchedule = { enabled: boolean; cadence: "daily" | "weekly"; retentionDays: number; lastRunAt: string | null; nextRunAt: string | null };
export type BackupsView = { snapshots: BackupSnapshot[]; schedule: BackupSchedule; downloads: boolean };

const size = (bytes: string) => { const n = Number(bytes); return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`; };
const STATUS = { pending: ["Running", "info"], completed: ["Ready", "success"], failed: ["Failed", "danger"] } as const;

export function BackupsPanel({ view }: { view: BackupsView }) {
  const retry = useRef<SettingsRetry["current"]>(null) as SettingsRetry;
  const write = useSettingsWrite(retry);
  const [enabled, setEnabled] = useState(view.schedule.enabled);
  const [cadence, setCadence] = useState<string>(view.schedule.cadence);
  const [days, setDays] = useState(String(view.schedule.retentionDays));
  const daysError = write.errors.find((u) => u.field?.includes("retentionDays"))?.message;

  const saveSchedule = () => write.run("/backups/schedule", { method: "PUT", body: { enabled, cadence, retentionDays: Number(days) } }, "Backup schedule saved.");
  const runNow = () => write.run("/backups", { body: {} }, "Backup made. It is listed below.");

  return (
    <>
      <SectionCard title="Backups" description="A copy of the store's data without passwords, API keys or payment credentials, kept privately. Each backup is a compressed NDJSON file.">
        <NoticeBanner notice={write.notice} />
        <fieldset disabled={write.busy} className="grid gap-4 sm:grid-cols-3">
          <div className="sm:col-span-3"><Toggle id="backup-enabled" checked={enabled} onChange={setEnabled} label="Enabled" /></div>
          <Field id="backup-cadence" label="Frequency"><SelectInput id="backup-cadence" value={cadence} onChange={setCadence} options={[{ value: "daily", label: "Daily" }, { value: "weekly", label: "Weekly" }]} /></Field>
          <Field id="backup-retention" label="Retention days" help="Kept for 7 to 365 days, then removed." error={daysError}><TextInput id="backup-retention" type="number" value={days} onChange={setDays} error={daysError} /></Field>
        </fieldset>
        <p className="text-xs text-muted">
          {!view.schedule.enabled ? "Scheduled backups are off." : view.schedule.nextRunAt ? `Next backup ${formatDateTime(view.schedule.nextRunAt)}.` : "Next backup time unavailable."}
          {view.schedule.lastRunAt ? ` Last scheduled backup ${formatDateTime(view.schedule.lastRunAt)}.` : ""}
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={saveSchedule} disabled={write.busy} className={primaryButton}>Save schedule</button>
          <button type="button" onClick={runNow} disabled={write.busy} className={secondaryButton}>{write.busy ? "Working…" : "Run backup now"}</button>
        </div>
      </SectionCard>
      <SectionCard title="Snapshot history" description={view.downloads ? "Download links work for 15 minutes. Reload this page for a new one." : "This deployment has no signing secret, so backups cannot be downloaded."}>
        {view.snapshots.length ? (
          <div className="min-w-0 max-w-full overflow-x-auto">
            <table className="w-full text-left text-sm" aria-label="Snapshot history">
              <thead><tr className="text-xs text-muted">{["Made", "Type", "Status", "Size", "Rows", "Kept until", ""].map((h) => <th key={h} scope="col" className="py-1.5 pr-3 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-line">
                {view.snapshots.map((s) => (
                  <tr key={s.id}>
                    <td className="py-2 pr-3">{formatDateTime(s.createdAt)}</td>
                    <td className="py-2 pr-3">{s.trigger === "manual" ? "Manual" : "Scheduled"}</td>
                    <td className="py-2 pr-3"><Pill tone={STATUS[s.status][1]}>{STATUS[s.status][0]}</Pill>{s.errorCode && s.status === "failed" ? <span className="ml-1 text-xs text-muted">{s.errorCode.replace(/_/g, " ")}</span> : null}</td>
                    <td className="py-2 pr-3 tabular-nums">{s.status === "completed" ? size(s.byteSize) : "—"}</td>
                    <td className="py-2 pr-3 tabular-nums">{s.status === "completed" ? Number(s.rowCount).toLocaleString("en-US") : "—"}</td>
                    <td className="py-2 pr-3">{s.expiresAt ? formatDateTime(s.expiresAt) : "—"}</td>
                    <td className="py-2">{s.downloadUrl ? <a href={s.downloadUrl} className="font-medium text-fg underline underline-offset-4" download>Download</a> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-muted">No backups yet. Choose Run backup now to make the first one.</p>}
      </SectionCard>
    </>
  );
}
