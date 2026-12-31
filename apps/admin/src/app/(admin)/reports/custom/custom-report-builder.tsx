"use client";

import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, Plus, Trash2 } from "lucide-react";
import { Card, EmptyState } from "../../../../components/ui.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import {
  canRun,
  changeDataset,
  filterValueFromInput,
  filterValueToInput,
  initialBuilderState,
  opsFor,
  specFromState,
  stateFromRecord,
  toggleKey,
  type BuilderState,
} from "../../../../lib/custom-report-helpers.ts";
import type {
  CustomReportDataset,
  CustomReportFieldsResponse,
  CustomReportRecord,
  CustomReportRunResponse,
} from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";
const LABEL = "mb-1 block text-xs font-medium text-muted";

const PRESET_LABELS: Record<string, string> = {
  today: "Today", yesterday: "Yesterday", last_7_days: "Last 7 days", last_30_days: "Last 30 days", last_90_days: "Last 90 days",
  this_month: "This month", last_month: "Last month", year_to_date: "Year to date", all_time: "All time", custom: "Custom range",
};

export function CustomReportBuilder({ fields, report }: { fields: CustomReportFieldsResponse; report?: CustomReportRecord }) {
  const router = useRouter();
  const uid = useId();
  const [state, setState] = useState<BuilderState>(() => (report ? stateFromRecord(report) : initialBuilderState(fields.datasets[0])));
  const [preview, setPreview] = useState<CustomReportRunResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);

  const dataset = fields.datasets.find((d) => d.dataset === state.dataset) ?? fields.datasets[0]!;
  const patch = (changes: Partial<BuilderState>) => setState((s) => ({ ...s, ...changes }));
  const spec = useMemo(() => specFromState(state), [state]);
  const runnable = canRun(state);
  const sortable = [...state.dimensions, ...state.metrics];

  // The live preview: every change that can run is sent to the ad-hoc endpoint after a short pause. A slower earlier answer never replaces a later one.
  useEffect(() => {
    if (!runnable) return;
    const mine = ++sequence.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      const res = await callAdminApi<CustomReportRunResponse>("/reports/custom/run", { method: "POST", body: { dataset: state.dataset, spec } });
      if (mine !== sequence.current) return;
      setLoading(false);
      if (res.ok && res.data) { setPreview(res.data); setPreviewError(null); } else { setPreview(null); setPreviewError(res.error); }
    }, 350);
    return () => clearTimeout(timer);
  }, [runnable, state.dataset, spec]);

  async function save() {
    if (!state.name.trim()) { setFeedback({ kind: "error", message: "Name the report before saving." }); return; }
    setBusy(true);
    const body = { name: state.name.trim(), description: state.description.trim() || null, dataset: state.dataset, spec };
    const res = report
      ? await callAdminApi<{ report: CustomReportRecord }>(`/reports/custom/${report.id}`, { method: "PATCH", body })
      : await callAdminApi<{ report: CustomReportRecord }>("/reports/custom", { method: "POST", body });
    setBusy(false);
    if (res.pending) { setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, level: res.pending.level }); return; }
    if (!res.ok || !res.data) { setFeedback({ kind: "error", message: res.error ?? "The report was not saved." }); return; }
    setFeedback({ kind: "ok", message: "Report saved." });
    if (!report) router.push(`/reports/custom/${res.data.report.id}`);
    else router.refresh();
  }

  async function remove() {
    if (!report) return;
    setBusy(true);
    const res = await callAdminApi(`/reports/custom/${report.id}`, { method: "DELETE", body: {} }).catch(() => null);
    setBusy(false);
    setConfirmDelete(false);
    if (!res) { setFeedback({ kind: "error", message: "Could not confirm deletion. Reload your reports to check." }); return; }
    if (res.pending) { setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, level: res.pending.level }); return; }
    if (!res.ok) { setFeedback({ kind: "error", message: res.error ?? "The report was not deleted." }); return; }
    router.push("/reports");
  }

  const dimOf = (key: string) => dataset.dimensions.find((d) => d.key === key);
  const cell = (m: { key: string; kind: "count" | "money" }, v: string | number | null | undefined) => {
    if (v === null || v === undefined) return "—";
    return m.kind === "money" ? formatMoney(v, preview?.currency ?? "USD") : Number(v).toLocaleString("en-US");
  };

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <div className="space-y-4">
        {report && (
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete “${report.name}”?`}
            description="This cannot be undone."
            confirmLabel="Delete report"
            danger
            busy={busy}
            onConfirm={remove}
          />
        )}
        <Card title="Report">
          <div className="space-y-3">
            <div>
              <label htmlFor={`${uid}-name`} className={LABEL}>Name</label>
              <input id={`${uid}-name`} className={FIELD} value={state.name} maxLength={120} onChange={(e) => patch({ name: e.target.value })} />
            </div>
            <div>
              <label htmlFor={`${uid}-desc`} className={LABEL}>Description</label>
              <textarea id={`${uid}-desc`} className={FIELD} rows={2} maxLength={2000} value={state.description} onChange={(e) => patch({ description: e.target.value })} />
            </div>
            <div>
              <label htmlFor={`${uid}-dataset`} className={LABEL}>Dataset</label>
              <NativeSelect id={`${uid}-dataset`} className={FIELD} value={state.dataset} onChange={(e) => setState((s) => changeDataset(s, fields, e.target.value as CustomReportDataset))}>
                {fields.datasets.map((d) => <option key={d.dataset} value={d.dataset}>{d.dataset[0]!.toUpperCase() + d.dataset.slice(1)}</option>)}
              </NativeSelect>
            </div>
          </div>
        </Card>

        <Card title={`Dimensions (up to ${fields.limits.dimensions})`}>
          <fieldset className="space-y-1.5">
            <legend className="sr-only">Dimensions</legend>
            {dataset.dimensions.map((d) => (
              <label key={d.key} className="flex items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={state.dimensions.includes(d.key)}
                  disabled={!state.dimensions.includes(d.key) && state.dimensions.length >= fields.limits.dimensions}
                  onChange={() => patch({ dimensions: toggleKey(state.dimensions, d.key, fields.limits.dimensions) })} />
                {d.label}
              </label>
            ))}
          </fieldset>
        </Card>

        <Card title="Metrics">
          <fieldset className="space-y-1.5">
            <legend className="sr-only">Metrics</legend>
            {dataset.metrics.map((m) => (
              <label key={m.key} className="flex items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={state.metrics.includes(m.key)} onChange={() => patch({ metrics: toggleKey(state.metrics, m.key, fields.limits.metrics) })} />
                {m.label}
              </label>
            ))}
          </fieldset>
          {state.metrics.length === 0 && <p className="mt-2 text-xs text-danger">Pick at least one metric.</p>}
        </Card>

        {dataset.dated && (
          <Card title="Date range">
            <div className="space-y-3">
              <NativeSelect aria-label="Date range" className={FIELD} value={state.preset} onChange={(e) => patch({ preset: e.target.value })}>
                {fields.datePresets.map((p) => <option key={p} value={p}>{PRESET_LABELS[p] ?? p}</option>)}
              </NativeSelect>
              {state.preset === "custom" && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor={`${uid}-from`} className={LABEL}>From</label>
                    <input id={`${uid}-from`} type="date" className={FIELD} value={state.from} onChange={(e) => patch({ from: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-to`} className={LABEL}>To</label>
                    <input id={`${uid}-to`} type="date" className={FIELD} value={state.to} onChange={(e) => patch({ to: e.target.value })} />
                  </div>
                </div>
              )}
            </div>
          </Card>
        )}

        <Card title={`Filters (up to ${fields.limits.filters})`}>
          <div className="space-y-3">
            {state.filters.map((f, i) => {
              const kind = dimOf(f.field)?.kind ?? "text";
              const update = (changes: Partial<typeof f>) => patch({ filters: state.filters.map((x, j) => (j === i ? { ...x, ...changes } : x)) });
              return (
                <div key={i} className="space-y-1.5 rounded-[var(--radius-sm)] border border-line p-2">
                  <div className="grid grid-cols-2 gap-2">
                    <NativeSelect aria-label={`Filter ${i + 1} field`} className={FIELD} value={f.field}
                      onChange={(e) => update({ field: e.target.value, op: "eq", value: "" })}>
                      {dataset.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
                    </NativeSelect>
                    <NativeSelect aria-label={`Filter ${i + 1} operator`} className={FIELD} value={f.op}
                      onChange={(e) => { const op = e.target.value as typeof f.op; update({ op, value: filterValueFromInput(op, filterValueToInput(f.value)) }); }}>
                      {opsFor(kind).map((op) => <option key={op} value={op}>{op}</option>)}
                    </NativeSelect>
                  </div>
                  <div className="flex gap-2">
                    <input aria-label={`Filter ${i + 1} value`} className={FIELD} placeholder={f.op === "in" ? "a, b, c" : kind === "time" ? "YYYY-MM-DD" : "value"}
                      value={filterValueToInput(f.value)} onChange={(e) => update({ value: filterValueFromInput(f.op, e.target.value) })} />
                    <button type="button" aria-label={`Remove filter ${i + 1}`} className={BUTTON_SECONDARY} onClick={() => patch({ filters: state.filters.filter((_, j) => j !== i) })}>
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
            <button type="button" className={BUTTON_SECONDARY} disabled={state.filters.length >= fields.limits.filters || dataset.dimensions.length === 0}
              onClick={() => patch({ filters: [...state.filters, { field: dataset.dimensions[0]!.key, op: "eq", value: "" }] })}>
              <Plus className="size-4" aria-hidden="true" /> Add filter
            </button>
          </div>
        </Card>

        <Card title="Sort and size">
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-3 sm:col-span-1">
              <label htmlFor={`${uid}-sort`} className={LABEL}>Sort by</label>
              <NativeSelect id={`${uid}-sort`} className={FIELD} value={state.sortBy} onChange={(e) => patch({ sortBy: e.target.value })}>
                <option value="">Default</option>
                {sortable.map((k) => <option key={k} value={k}>{dimOf(k)?.label ?? dataset.metrics.find((m) => m.key === k)?.label ?? k}</option>)}
              </NativeSelect>
            </div>
            <div>
              <label htmlFor={`${uid}-dir`} className={LABEL}>Direction</label>
              <NativeSelect id={`${uid}-dir`} className={FIELD} value={state.sortDir} onChange={(e) => patch({ sortDir: e.target.value as "asc" | "desc" })}>
                <option value="desc">Descending</option>
                <option value="asc">Ascending</option>
              </NativeSelect>
            </div>
            <div>
              <label htmlFor={`${uid}-limit`} className={LABEL}>Rows</label>
              <input id={`${uid}-limit`} type="number" min={1} max={fields.limits.rows} className={FIELD} value={state.limit}
                onChange={(e) => patch({ limit: Math.min(fields.limits.rows, Math.max(1, Math.trunc(Number(e.target.value)) || 1)) })} />
            </div>
          </div>
        </Card>
      </div>

      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON_PRIMARY} disabled={busy} onClick={save}>{report ? "Save changes" : "Save report"}</button>
          {report && (
            <>
              <a className={BUTTON_SECONDARY} href={`/api/admin/reports/custom/${report.id}/run.csv`} download>
                <Download className="size-4" aria-hidden="true" /> Export CSV
              </a>
              <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={() => setConfirmDelete(true)}>
                <Trash2 className="size-4" aria-hidden="true" /> Delete
              </button>
            </>
          )}
          <Link href="/reports" className="ml-auto text-xs font-medium text-muted hover:text-fg">All reports</Link>
        </div>
        <GovernedFeedback feedback={feedback} />

        <section aria-live="polite" aria-busy={loading} className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5 text-xs text-muted">
            <span className="font-medium text-fg">Preview</span>
            <span>{!runnable ? "" : loading ? "Running…" : preview ? `${preview.rows.length} row${preview.rows.length === 1 ? "" : "s"}${preview.truncated ? " (more not shown)" : ""}` : ""}</span>
          </div>
          {!runnable ? (
            <div className="p-6"><EmptyState title="Choose what to measure" description="Pick a metric (and a date for a custom range) to see rows." /></div>
          ) : previewError ? (
            <div role="alert" className="banner banner-err m-3"><p className="font-medium">{previewError}</p></div>
          ) : preview && preview.rows.length === 0 ? (
            <div className="p-6"><EmptyState title="No rows" description="Nothing matched these filters and dates." /></div>
          ) : preview ? (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm tabular-nums">
                <thead>
                  <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                    {preview.dimensions.map((d) => <th key={d} className="px-4 py-2.5">{dataset.dimensions.find((x) => x.key === d)?.label ?? d}</th>)}
                    {preview.metrics.map((m) => <th key={m.key} className="px-4 py-2.5 text-right">{m.label}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {preview.rows.map((row, i) => (
                    <tr key={i} className="hover:bg-hover">
                      {preview.dimensions.map((d) => <td key={d} className="px-4 py-2.5 font-medium text-fg">{row[d] ?? "—"}</td>)}
                      {preview.metrics.map((m) => <td key={m.key} className="px-4 py-2.5 text-right">{cell(m, row[m.key])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-6 text-sm text-muted">Running…</div>
          )}
        </section>
      </div>
    </div>
  );
}
