"use client";

import Link from "next/link";

import { calendarLabel } from "@/lib/calendar-label.ts";

import { Checkbox as SharedCheckbox, Disclosure, Input as SharedInput } from "@archwayai/ui/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { SaveBar } from "@/components/save-bar.tsx";
import { useRouter } from "next/navigation";
import { Plus, TriangleAlert, Trash2 } from "lucide-react";
import { Card, EmptyState } from "../../../../components/ui.tsx";
import { SelectField } from "@archwayai/ui/ui";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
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

function metricLabel(metric: { key: string; label: string }) {
  if (metric.key === "on_hand") return "In stock";
  if (metric.key === "available") return "Ready to sell";
  return metric.label;
}

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";
const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";

const PRESET_LABELS: Record<string, string> = {
  today: "Today", yesterday: "Yesterday", last_7_days: "Last 7 days", last_30_days: "Last 30 days", last_90_days: "Last 90 days",
  this_month: "This month", last_month: "Last month", year_to_date: "Year to date", all_time: "All time", custom: "Custom range",
};

export function CustomReportBuilder({ fields, report }: { fields: CustomReportFieldsResponse; report?: CustomReportRecord }) {
  const router = useRouter();
  const uid = useId();
  const [state, setState] = useState<BuilderState>(() => (report ? stateFromRecord(report) : initialBuilderState(fields.datasets[0])));
  const [baseline, setBaseline] = useState(state);
  const dirty = JSON.stringify(state) !== JSON.stringify(baseline);
  const writing = useRef(false);
  const [result, setResult] = useState<{ state: BuilderState; data: CustomReportRunResponse | null; error: string | null } | null>(null);
  const preview = result?.state === state ? result.data : null;
  const previewError = result?.state === state ? result.error : null;
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);


  const dataset = fields.datasets.find((d) => d.dataset === state.dataset) ?? fields.datasets[0]!;
  const patch = (changes: Partial<BuilderState>) => setState((s) => ({ ...s, ...changes }));
  const metricOrder = ["orders", "units_sold", "net_sales", "returns"];
  const metricRank = (key: string) => {
    const rank = metricOrder.indexOf(key);
    return rank < 0 ? metricOrder.length : rank;
  };
  const metrics = [...dataset.metrics].sort((a, b) => metricRank(a.key) - metricRank(b.key));
  const spec = useMemo(() => specFromState(state), [state]);
  const runnable = canRun(state);
  const loading = runnable && result?.state !== state;
  const sortable = [...state.dimensions, ...state.metrics];

  // The live preview: every change that can run is sent to the ad-hoc endpoint after a short pause. A slower earlier answer never replaces a later one.
  useEffect(() => {
    if (!runnable) return;
    let active = true;
    const timer = setTimeout(async () => {
      const res = await callAdminApi<CustomReportRunResponse>("/reports/custom/run", { method: "POST", body: { dataset: state.dataset, spec } }).catch(() => null);
      if (active) setResult(res?.ok && res.data
        ? { state, data: res.data, error: null }
        : { state, data: null, error: res?.error || "Could not load the preview." });
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [runnable, state, spec]);

  async function save() {
    if (!state.name.trim()) { setFeedback({ kind: "error", message: "Name the report before saving." }); return; }
    if (writing.current) return;
    setUnconfirmed(false);
    writing.current = true;
    setBusy(true);
    const body = {
      ...(!report || state.name !== baseline.name ? { name: state.name.trim() } : {}),
      ...(!report || state.description !== baseline.description ? { description: state.description.trim() || null } : {}),
      ...(!report || state.dataset !== baseline.dataset ? { dataset: state.dataset } : {}),
      ...(!report || JSON.stringify(spec) !== JSON.stringify(specFromState(baseline)) ? { spec } : {}),
    };
    const res = await (report
      ? callAdminApi<{ report: CustomReportRecord }>(`/reports/custom/${report.id}`, { method: "PATCH", body })
      : callAdminApi<{ report: CustomReportRecord }>("/reports/custom", { method: "POST", body })).catch(() => null);
    writing.current = false;
    setBusy(false);
    if (!res || res.status >= 500 || (res.ok && !res.pending && !res.data?.report?.id)) {
      setUnconfirmed(true);
      setFeedback({ kind: "error", message: "Save could not be confirmed" });
      return;
    }
    if (res.pending) { setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, level: res.pending.level }); return; }
    if (!res.ok || !res.data) { setFeedback({ kind: "error", message: res.error ?? "The report was not saved." }); return; }
    setFeedback({ kind: "ok", message: "Report saved." });
    const saved = stateFromRecord(res.data.report);
    setBaseline(saved);
    setState(saved);
    if (!report) router.push(`/reports/custom/${res.data.report.id}`);
    else router.refresh();
  }

  async function remove() {
    if (!report || !window.confirm(`Delete "${report.name}"? This cannot be undone.`)) return;
    if (writing.current) return;
    setUnconfirmed(false);
    writing.current = true;
    setBusy(true);
    const res = await callAdminApi(`/reports/custom/${report.id}`, { method: "DELETE", body: {} }).catch(() => null);
    writing.current = false;
    setBusy(false);
    if (!res || res.status >= 500) {
      setUnconfirmed(true);
      setFeedback({ kind: "error", message: "Deletion could not be confirmed" });
      return;
    }
    if (res.pending) { setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, level: res.pending.level }); return; }
    if (!res.ok) { setFeedback({ kind: "error", message: res.error ?? "The report was not deleted." }); return; }
    setBaseline(state);
    router.push("/reports");
  }

  const metricOf = (key: string) => dataset.metrics.find(m => m.key === key);
  const dimOf = (key: string) => dataset.dimensions.find((d) => d.key === key);
  const cell = (m: { key: string; kind: "count" | "money" }, v: string | number | null | undefined) => {
    if (v == null || !String(v).trim() || !Number.isFinite(Number(v))) return "—";
    return m.kind === "money" ? (preview?.currency ? formatMoney(v, preview.currency) : "—") : Number(v).toLocaleString("en-US");
  };

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,22.5rem)_minmax(0,1fr)]">
      <SaveBar alwaysVisible dirty={dirty} saving={busy} disabled={!runnable}
        action={report ? "cm.report.update" : "cm.report.create"} onSave={save}
        onDiscard={() => { setState(baseline); setFeedback(null); setUnconfirmed(false); }}
        hideDiscard={!report}
        secondary={report ? <>
          <button type="button" className={BUTTON_SECONDARY + " text-danger"} disabled={busy} onClick={remove}>Delete</button>
          {dirty || !runnable ? <button type="button" className={BUTTON_SECONDARY} disabled>Export CSV</button> : <a className={BUTTON_SECONDARY} href={`/api/admin/reports/custom/${report.id}/run.csv`} download>Export CSV</a>}
        </> : <Link prefetch={false} className={BUTTON_SECONDARY} href="/reports">Cancel</Link>} />
      {feedback && <div className="min-w-0 lg:col-span-2">
        {unconfirmed && feedback.kind === "error" ? <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface p-3 text-sm">
          <TriangleAlert aria-hidden className="size-4 text-warning" /><strong>{feedback.message}</strong>
          <span className="text-muted">Check the saved report before trying again.</span>
          <Link prefetch={false} href="/reports#custom-reports" target="_blank" rel="noopener" className={BUTTON_SECONDARY + " ml-auto"}>Open reports</Link>
        </div> : <GovernedFeedback feedback={feedback} />}
      </div>}
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <Card title="Report">
          <div className="space-y-3">
            <div>
              <label htmlFor={`${uid}-name`} className={LABEL}>Name</label>
              <input id={`${uid}-name`} className={FIELD} value={state.name} maxLength={120} onChange={(e) => patch({ name: e.target.value })} />
            </div>
            <div>
              <label htmlFor={`${uid}-desc`} className={LABEL}>Description</label>
              <textarea id={`${uid}-desc`} className={FIELD + " resize-none"} rows={1} maxLength={2000} value={state.description} onChange={(e) => patch({ description: e.target.value })} />
            </div>
            <div>
              <label htmlFor={`${uid}-dataset`} className={LABEL}>Data</label>
              <SelectField id={`${uid}-dataset`} value={state.dataset} onValueChange={(value) => setState((s) => changeDataset(s, fields, value as CustomReportDataset))} options={fields.datasets.map(d => ({ value: d.dataset, label: d.dataset[0]!.toUpperCase() + d.dataset.slice(1) }))} />
            </div>
          </div>
        </Card>

        <Card title={`Group by, up to ${fields.limits.dimensions}`}>
          <fieldset className="space-y-1.5">
            <legend className="sr-only">Dimensions</legend>
            {dataset.dimensions.map((d) => (
              <label key={d.key} className="flex items-center gap-2 text-sm text-fg">
                <SharedCheckbox checked={state.dimensions.includes(d.key)}
                  disabled={!state.dimensions.includes(d.key) && state.dimensions.length >= fields.limits.dimensions}
                  onCheckedChange={() => patch({ dimensions: toggleKey(state.dimensions, d.key, fields.limits.dimensions) })} />
                {d.label}
              </label>
            ))}
          </fieldset>
        </Card>

        <Card title="Metrics">
          <fieldset className="space-y-1.5">
            <legend className="sr-only">Metrics</legend>
            {metrics.map((m) => (
              <label key={m.key} className="flex items-center gap-2 text-sm text-fg">
                <SharedCheckbox checked={state.metrics.includes(m.key)} onCheckedChange={() => patch({ metrics: toggleKey(state.metrics, m.key, fields.limits.metrics) })} />
                {metricLabel(m)}
              </label>
            ))}
          </fieldset>
          {state.metrics.length === 0 && <p className="mt-2 text-xs text-danger">Pick at least one metric.</p>}
        </Card>

        <Card title="Date and filters">
          {!dataset.dated && <p className="text-[13px] text-muted">Date range · Current inventory</p>}
          {dataset.dated && (
            <div className="space-y-3">
              <label className={LABEL} htmlFor={uid + "-preset"}>Date range</label>
              <SelectField id={uid + "-preset"} aria-label="Date range" value={state.preset} onValueChange={(value) => patch({ preset: value })} options={fields.datePresets.map(p => ({ value: p, label: PRESET_LABELS[p] ?? p }))} />
              {state.preset === "custom" && (
                <div className="grid sm:grid-cols-2 gap-2">
                  <div>
                    <label htmlFor={`${uid}-from`} className={LABEL}>From</label>
                    <SharedInput id={`${uid}-from`} type="date" className={FIELD} value={state.from} onChange={(e) => patch({ from: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor={`${uid}-to`} className={LABEL}>To</label>
                    <SharedInput id={`${uid}-to`} type="date" className={FIELD} value={state.to} onChange={(e) => patch({ to: e.target.value })} />
                  </div>
                </div>
              )}
            </div>
          )}
          <div className="mt-3 space-y-3">
            {state.filters.map((f, i) => {
              const kind = dimOf(f.field)?.kind ?? "text";
              const update = (changes: Partial<typeof f>) => patch({ filters: state.filters.map((x, j) => (j === i ? { ...x, ...changes } : x)) });
              return (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,0.75fr)_minmax(0,1.25fr)_auto] items-center gap-1 [&_button]:min-w-0 [&_button]:px-1.5 [&_button]:text-[13px] [&_button]:font-medium">
                  <div className="contents">
                    <SelectField aria-label={`Filter ${i + 1} field`} value={f.field}
                      onValueChange={(value) => update({ field: value, op: "eq", value: "" })} options={dataset.dimensions.map(d => ({ value: d.key, label: d.label }))} />
                    <SelectField aria-label={`Filter ${i + 1} operator`} value={f.op}
                      onValueChange={(value) => { const op = value as typeof f.op; update({ op, value: filterValueFromInput(op, filterValueToInput(f.value)) }); }} options={opsFor(kind).map(op => ({ value: op, label: op === "eq" ? "is" : op }))} />
                  </div>
                  <div className="contents">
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
              <Plus className="size-3.5" aria-hidden /> Add filter
            </button>
            {state.filters.length >= fields.limits.filters && <p className="text-xs text-muted">Limit of {fields.limits.filters} filters reached.</p>}
          </div>
        </Card>

        <Card title="Sort and size">
          <div className="grid grid-cols-2 gap-3">
            <div className="min-w-0">
              <label htmlFor={`${uid}-sort`} className={LABEL}>Sort by</label>
              <SelectField id={`${uid}-sort`} value={state.sortBy || "default"} onValueChange={(value) => patch({ sortBy: value === "default" ? "" : value })} options={[{ value: "default", label: "Default" }, ...sortable.map(k => ({ value: k, label: dimOf(k)?.label ?? metricLabel(metricOf(k) ?? { key: k, label: k }) }))]} />
            </div>
            <div>
              <label htmlFor={`${uid}-dir`} className={LABEL}>Direction</label>
              <SelectField id={`${uid}-dir`} value={state.sortDir} onValueChange={(value) => patch({ sortDir: value as "asc" | "desc" })} options={[{ value: "desc", label: "Largest first" }, { value: "asc", label: "Smallest first" }]} />
            </div>
            <div className="col-span-2">
              <label htmlFor={`${uid}-limit`} className={LABEL}>Rows <span className="font-normal text-muted">(1–{fields.limits.rows})</span></label>
              <input id={`${uid}-limit`} type="number" min={1} max={fields.limits.rows} className={FIELD} value={state.limit}
                onChange={(e) => patch({ limit: Math.min(fields.limits.rows, Math.max(1, Math.trunc(Number(e.target.value)) || 1)) })} />
            </div>
          </div>
        </Card>
      </fieldset>

      <div className="min-w-0 space-y-4">

        <section aria-live="polite" aria-busy={loading}>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-[15px] font-semibold">Preview</h2>
            <span className="text-[13px] text-muted">{!runnable ? "" : loading ? "Running…" : preview ? `${preview.rows.length} row${preview.rows.length === 1 ? "" : "s"}` : ""}</span>
          </div>
          {preview?.truncated && <p className="mb-2 text-sm">Row limit reached. Additional rows are omitted.</p>}
          <div className="overflow-hidden rounded-lg border border-line bg-surface">
          {!runnable ? (
            <div className="p-6"><EmptyState title="Choose what to measure" description="Pick a metric (and a date for a custom range) to see rows." /></div>
          ) : previewError ? (
            <div role="alert" className="m-3 flex items-center justify-between text-sm"><p>{previewError}</p><button type="button" className={BUTTON_SECONDARY} onClick={() => patch({})}>Try again</button></div>
          ) : preview && preview.rows.length === 0 ? (
            <div className="p-6"><EmptyState title="No rows" description="Nothing matched these filters and dates." /></div>
          ) : preview ? (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm tabular-nums">
                <thead>
                  <tr className="border-b border-line text-xs text-muted [&_th]:font-normal">
                    {preview.dimensions.map((d) => <th key={d} className="px-4 py-2.5">{dataset.dimensions.find((x) => x.key === d)?.label ?? d}</th>)}
                    {preview.metrics.map((m) => <th key={m.key} className="px-4 py-2.5 text-right">{metricLabel(m)}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {preview.rows.map((row, i) => (
                    <tr key={i} className="hover:bg-hover">
                      {preview.dimensions.map((d) => <td key={d} className="px-4 py-2.5 text-fg">{typeof row[d] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(row[d])) ? calendarLabel(String(row[d])) : row[d] ?? "—"}</td>)}
                      {preview.metrics.map((m) => <td key={m.key} className="px-4 py-2.5 text-right">{cell(m, row[m.key])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-6 text-sm text-muted">Running…</div>
          )}
          </div>
          {preview && report && !dirty && <p className="mt-2 text-xs text-muted">CSV reruns these filters with the same row limit. Results may change.</p>}
          {preview && <Disclosure className="mt-2 text-[13px] text-muted" summary="More"><p className="my-2">{preview.from ? calendarLabel(preview.from) : "All dates"}{preview.to && " – " + calendarLabel(preview.to)} · {preview.timezone} · {preview.currency ?? "Currency unavailable"}. </p><button type="button" className={BUTTON_SECONDARY} onClick={() => patch({})}>Refresh preview</button></Disclosure>}
        </section>
      </div>
    </div>
  );
}
