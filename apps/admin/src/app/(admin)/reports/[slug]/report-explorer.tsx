"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { BarChart3, Code2, Eye, Play, Search, SlidersHorizontal, Table2 } from "lucide-react";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { formatDeltaPercent } from "../../../../lib/analytics-helpers.ts";

export type ReportMetricItem = {
  id: string;
  label: string;
  group: string;
  currentText: string;
  previousText?: string | null;
  deltaPct?: number | null;
  targetMet?: boolean | null;
};

export function ReportExplorer({
  slug,
  querySpec,
  metrics,
  compareSummary,
  targetText,
  chart,
  table,
}: {
  slug: string;
  querySpec: string;
  metrics: readonly ReportMetricItem[];
  compareSummary?: string | null;
  targetText?: string | null;
  chart?: ReactNode;
  table: ReactNode;
}) {
  const router = useRouter();
  const [queryOpen, setQueryOpen] = useState(false);
  const [queryDraft, setQueryDraft] = useState(querySpec);
  const [viz, setViz] = useState<"both" | "chart" | "table">("both");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [metricSearch, setMetricSearch] = useState("");
  const [visibleMetrics, setVisibleMetrics] = useState<string[]>(() => metrics.map((m) => m.id));

  const groups = useMemo(() => {
    const q = metricSearch.trim().toLowerCase();
    const map = new Map<string, ReportMetricItem[]>();
    for (const m of metrics) {
      if (q && !m.label.toLowerCase().includes(q) && !m.group.toLowerCase().includes(q)) continue;
      map.set(m.group, [...(map.get(m.group) ?? []), m]);
    }
    return [...map.entries()];
  }, [metrics, metricSearch]);

  const shownMetrics = metrics.filter((m) => visibleMetrics.includes(m.id));

  function toggleMetric(id: string, on: boolean) {
    setVisibleMetrics((prev) => (on ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)));
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          {compareSummary && (
            <span className="rounded-full border border-line bg-surface px-2.5 py-1 text-fg" data-testid="report-compare-badge">
              Comparing against {compareSummary}
            </span>
          )}
          {targetText && (
            <span className="rounded-full border border-line bg-surface px-2.5 py-1 text-fg" data-testid="report-target-badge">
              Target: {targetText}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Visualization" className="inline-flex rounded-[var(--radius-sm)] border border-line bg-surface p-0.5 text-xs">
            {([
              ["both", "All", Eye],
              ...(chart ? [["chart", "Chart", BarChart3] as const] : []),
              ["table", "Table", Table2],
            ] as const).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                aria-pressed={viz === key}
                onClick={() => setViz(key)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                  viz === key ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"
                }`}
              >
                <Icon className="size-3.5" aria-hidden />
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            aria-expanded={queryOpen}
            onClick={() => setQueryOpen((v) => !v)}
            data-testid="toggle-report-query"
            className={BUTTON_SECONDARY}
          >
            <Code2 className="mr-1.5 size-3.5" aria-hidden />
            Query
          </button>

          <button
            type="button"
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((v) => !v)}
            data-testid="toggle-report-builder"
            className={BUTTON_SECONDARY}
          >
            <SlidersHorizontal className="mr-1.5 size-3.5" aria-hidden />
            Metrics ({shownMetrics.length}/{metrics.length})
          </button>
        </div>
      </div>

      {queryOpen && (
        <section aria-label="Report query" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5" data-testid="report-query-panel">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-fg">Report query ({slug})</h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setQueryDraft(querySpec)}
                className="text-xs text-muted hover:text-fg"
              >
                Reset
              </button>
              <button
                type="button"
                onClick={() => router.refresh()}
                className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] bg-primary px-2.5 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover"
              >
                <Play className="size-3" aria-hidden />
                Run
              </button>
            </div>
          </div>
          <textarea
            aria-label="Report query specification"
            rows={5}
            spellCheck={false}
            value={queryDraft}
            onChange={(e) => setQueryDraft(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg p-2.5 font-mono text-xs leading-relaxed text-fg"
          />
        </section>
      )}

      <div className={sidebarOpen ? "grid gap-4 lg:grid-cols-[minmax(0,1fr)_270px] lg:items-start" : ""}>
        <div className="min-w-0 space-y-4">
          {shownMetrics.length > 0 && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="report-kpi-grid">
              {shownMetrics.map((m) => {
                const pct = formatDeltaPercent(m.deltaPct);
                return (
                  <div key={m.id} className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted">{m.label}</span>
                      {pct && (
                        <span
                          className={`rounded-full border px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${
                            (m.deltaPct ?? 0) > 0
                              ? "border-line bg-surface-strong text-fg"
                              : (m.deltaPct ?? 0) < 0
                                ? "border-danger/30 bg-danger/10 text-danger"
                                : "border-line text-muted"
                          }`}
                        >
                          {pct}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xl font-semibold tabular-nums text-fg">{m.currentText}</p>
                    {m.previousText && (
                      <p className="mt-0.5 text-xs tabular-nums text-muted">Prev: {m.previousText}</p>
                    )}
                    {m.targetMet !== undefined && m.targetMet !== null && (
                      <p className="mt-0.5 text-[11px] font-medium text-muted">
                        {m.targetMet ? "Target met" : "Below target"}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {chart && viz !== "table" && chart}
          {viz !== "chart" && table}
        </div>

        {sidebarOpen && (
          <aside aria-label="Customize metrics" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5 text-xs" data-testid="report-builder-sidebar">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="font-semibold text-fg">Metrics &amp; columns</h2>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setVisibleMetrics(metrics.map((m) => m.id))} className="text-fg underline underline-offset-2">
                  All
                </button>
                <button type="button" onClick={() => setVisibleMetrics([])} className="text-muted hover:text-fg">
                  Clear
                </button>
              </div>
            </div>
            <label className="relative mb-3 block">
              <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted" aria-hidden />
              <input
                type="search"
                aria-label="Search metrics"
                placeholder="Search metrics"
                value={metricSearch}
                onChange={(e) => setMetricSearch(e.target.value)}
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-7 pr-2 text-xs text-fg"
              />
            </label>
            <div className="space-y-3">
              {groups.map(([group, list]) => (
                <div key={group}>
                  <p className="mb-1.5 font-semibold text-muted">{group}</p>
                  <ul className="space-y-1.5">
                    {list.map((m) => (
                      <li key={m.id}>
                        <label className="flex cursor-pointer items-center gap-2 text-fg">
                          <input
                            type="checkbox"
                            checked={visibleMetrics.includes(m.id)}
                            onChange={(e) => toggleMetric(m.id, e.target.checked)}
                            className="size-3.5"
                          />
                          <span>{m.label}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {groups.length === 0 && <p className="text-muted">No matching metrics.</p>}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
