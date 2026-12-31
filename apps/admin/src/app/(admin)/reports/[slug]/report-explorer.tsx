"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { MetricStrip } from "@archwayai/ui/ui";
import { Search } from "lucide-react";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { formatDeltaPercent } from "../../../../lib/analytics-helpers.ts";

export type ReportMetricItem = {
  id: string;
  label: string;
  group: string;
  currentText: string;
  explanation?: string | undefined;
  previousText?: string | null;
  deltaPct?: number | null;
  initiallyHidden?: boolean;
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
  initialView = "both",
  additionalColumns,
  notice,
}: {
  slug: string;
  querySpec: string;
  metrics: readonly ReportMetricItem[];
  compareSummary?: string | null;
  targetText?: string | null;
  chart?: ReactNode;
  table: ReactNode;
  initialView?: "table" | "both";
  notice?: ReactNode;
  additionalColumns?: string;
}) {
  const router = useRouter();
  const [queryOpen, setQueryOpen] = useState(false);
  const [queryDraft, setQueryDraft] = useState(querySpec);
  const [viz, setViz] = useState<"both" | "chart" | "table">(initialView);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showAdditional, setShowAdditional] = useState(false);
  const [metricSearch, setMetricSearch] = useState("");
  const [visibleMetrics, setVisibleMetrics] = useState<string[]>(() => metrics.filter(m => !m.initiallyHidden).map((m) => m.id));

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
          {shownMetrics.length > 0 && (
            <MetricStrip label="Report totals" data-testid="report-kpi-grid" items={shownMetrics.map(m => ({
              label: m.label,
              value: m.currentText,
              caption: [
                m.explanation,
                formatDeltaPercent(m.deltaPct),
                m.previousText && "Previous " + m.previousText,
                m.targetMet == null ? null : m.targetMet ? "Target met" : "Below target",
              ].filter(Boolean).join(" · "),
            }))} />
          )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {(compareSummary || targetText) && <div className="flex w-full flex-wrap items-center gap-2 text-xs text-muted">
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
        </div>}

        <div className="flex w-full flex-wrap items-center gap-2">
          <div role="group" aria-label="Visualization" className="mr-auto inline-flex gap-1 text-[13px]">
            {([
              ...(chart ? [["chart", "Chart"] as const] : []),
              ["table", "Table"],
              ["both", "All"],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={viz === key}
                onClick={() => setViz(key)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 ${
                  viz === key ? "font-medium bg-surface-strong text-fg" : "text-muted hover:text-fg"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((v) => !v)}
            data-testid="toggle-report-builder"
            className={BUTTON_SECONDARY}
          >
            Choose metrics
          </button>
          <button
            type="button"
            aria-expanded={queryOpen}
            onClick={() => setQueryOpen((v) => !v)}
            data-testid="toggle-report-query"
            className={BUTTON_SECONDARY}
          >
            Edit query
          </button>
          {slug === "orders-over-time" && <button type="button" className={BUTTON_SECONDARY} onClick={() => {
            const target = document.getElementById("rpt-target");
            const disclosure = target?.closest("details");
            if (disclosure) disclosure.open = true;
            target?.focus();
          }}>Set order target</button>}
        </div>
      </div>

      {notice}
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
                Refresh report
              </button>
            </div>
          </div>
          <p className="text-xs text-muted">Edits here are for reference only. Refresh uses the page filters.</p>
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
        <div className={showAdditional ? "min-w-0 space-y-4" : "min-w-0 space-y-4 [&_[data-extra-column]]:hidden"}>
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
            {additionalColumns && <label className="mb-3 flex items-start gap-2 text-fg">
              <SharedCheckbox checked={showAdditional} onCheckedChange={value => setShowAdditional(value === true)} />
              {additionalColumns}
            </label>}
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
                          <SharedCheckbox
                            checked={visibleMetrics.includes(m.id)}
                            onCheckedChange={selectedValue => toggleMetric(m.id, selectedValue === true)}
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
