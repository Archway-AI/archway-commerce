import { Disclosure } from "@archwayai/ui/ui";
import { ReportChart } from "./report-chart.tsx";
import type { MetricDelta } from "../lib/engine-types.ts";
import { formatDeltaPercent } from "../lib/analytics-helpers.ts";

export function DeltaBadge({ delta }: { delta: MetricDelta | null | undefined }) {
  const change = formatDeltaPercent(delta?.pct_change);
  const isNew = delta?.previous === 0 && (delta.current ?? 0) > 0;
  return <span className="text-xs tabular-nums text-muted">{change ?? (isNew ? "New" : "—")}</span>;
}

export type ChartPoint = { label: string; value: number };

// Keep formatters on the server. The shared chart only plots nonnegative values.
function series(label: string, data: ChartPoint[], max: number, labels: Record<string, string>, kind: "line" | "share" | "bars") {
  if (data.some(p => p.value < 0 || !Number.isFinite(p.value))) {
    return <ul aria-label={label}>{data.map((p, index) =>
      <li className="flex justify-between gap-3 text-sm" key={index}>{p.label}<span>{labels[p.value] ?? "—"}</span></li>)}</ul>;
  }
  return <ReportChart label={label} kind={kind} data={data} max={max} labels={labels} />;
}

export function TimeSeriesChart({ title, current, comparison = [], comparisonLabel, formatValue, maxY, kind = "line", figuresInMore = false, legendInHeading = false }: {
  title: string;
  current: readonly ChartPoint[];
  comparison?: readonly ChartPoint[];
  comparisonLabel?: string | null;
  formatValue: (v: number) => string;
  height?: number;
  figuresInMore?: boolean;
  legendInHeading?: boolean;
  maxY?: number;
  kind?: "line" | "bars";
}) {
  const values = [...current, ...comparison].map(p => p.value).filter(Number.isFinite);
  const peak = Math.max(0, ...values);
  const max = maxY === undefined ? peak : Math.min(maxY, peak * 1.1);
  const labels = Object.fromEntries([...values, max, max / 2, 0].map(v => [v, formatValue(v)]));
  // Pair buckets only when both periods have the same resolution and length.
  if (current.length > 1 && current.length === comparison.length &&
    values.length === current.length * 2 && values.every(value => value >= 0 && value <= max)) {
    const x = (i: number) => (i + 0.5) * 600 / current.length;
    const y = (v: number) => 150 - 140 * v / (max || 1);
    const width = 360 / current.length;
    return (
      <figure className="min-w-0 space-y-2 text-xs">
        <figcaption className={legendInHeading ? "sr-only" : "flex flex-wrap justify-between gap-2"}>
          <span className="text-[color:var(--ds-chart-teal)]">Selected period</span>
          <span className="text-muted">┄ {comparisonLabel ?? "Previous period"}</span>
        </figcaption>
        <svg aria-label={title} role="img" viewBox="0 0 600 156" preserveAspectRatio="none" className="h-40 w-full">
          {[10, 80, 150].map(h => <line key={h} x1="0" x2="600" y1={h} y2={h} stroke="currentColor" opacity=".12" />)}
          {kind === "bars" && current.map((p, i) => (
            <rect key={i} className="text-[color:var(--ds-chart-teal)]" fill="currentColor" x={x(i) - width / 2} y={y(p.value)} width={width} height={150 - y(p.value)}>
              <title>{`${p.label} · ${labels[p.value]}`}</title>
            </rect>
          ))}
          {(kind === "bars" ? [comparison] : [current, comparison]).map(points => (
            <polyline key={points === current ? "current" : "previous"}
              points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(" ")}
              className={points === current ? "text-[color:var(--ds-chart-teal)]" : "text-muted"}
              strokeDasharray={points === current ? undefined : "5 4"} vectorEffect="non-scaling-stroke"
              strokeWidth={2} stroke="currentColor" fill="none" />
          ))}
          {current.map((p, i) => (
            <rect key={i} x={i * 600 / current.length} width={600 / current.length} height="156" fill="transparent">
              <title>{`${p.label} · ${labels[p.value]} / ${comparison[i]!.label} · ${labels[comparison[i]!.value]}`}</title>
            </rect>
          ))}
        </svg>
        <div className="flex justify-between text-dim">{current.filter((_, index) =>
          index === 0 || index === current.length - 1 || (current.length >= 8 && index % Math.ceil(current.length / 4) === 0)
        ).map((point, index) => <span key={index}>{point.label}</span>)}</div>
        {!figuresInMore && <Disclosure summary="View figures" className="text-muted">
          {current.map((p, i) => <div className="flex flex-wrap justify-between gap-2" key={i}>
            <span>{p.label} · {labels[p.value]}</span>
            <span>{comparison[i]!.label} · {labels[comparison[i]!.value]}</span>
          </div>)}
        </Disclosure>}
      </figure>
    );
  }
  return <div className="min-w-0 space-y-2">
    {comparison.length > 0 && <p className="text-xs text-muted">Selected period</p>}
    {series(title, [...current], max, labels, kind)}
    {comparison.length > 0 && <>
      <p className="text-xs text-muted">{comparisonLabel ?? `${comparison[0]?.label} to ${comparison.at(-1)?.label}`}</p>
      {series(title + " comparison", [...comparison], max, labels, kind)}
    </>}
  </div>;
}

export type BarListItem = {
  id: string;
  label: string;
  badge?: string | undefined;
  badgeTone?: "info" | "neutral" | undefined;
  sublabel?: string | undefined;
  value: number;
  formattedValue: string;
};

export function HorizontalBarList({
  items,
  emptyLabel = "No data in this date range",
}: {
  items: readonly BarListItem[];
  emptyLabel?: string;
}) {
  if (!items.length) return <p className="text-sm text-muted">{emptyLabel}</p>;
  const points = items.map(item => ({ label: [item.label, item.badge, item.sublabel].filter(Boolean).join(" · "), value: item.value }));
  const labels = Object.fromEntries(items.map(item => [item.value, item.formattedValue]));
  return series("Breakdown", points, Math.max(...points.map(p => p.value)), labels, "share");
}
