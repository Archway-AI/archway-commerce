import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import type { MetricDelta } from "../lib/engine-types.ts";
import { formatAxisDate, formatDeltaPercent } from "../lib/analytics-helpers.ts";

export function DeltaBadge({
  delta,
  invertTone = false,
}: {
  delta: MetricDelta | null | undefined;
  invertTone?: boolean;
}) {
  const formatted = formatDeltaPercent(delta?.pct_change);
  if (!formatted) {
    if (delta && delta.previous === 0 && (delta.current ?? 0) > 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-strong px-2 py-0.5 text-[11px] font-medium text-muted">
          New
        </span>
      );
    }
    return (
      <span className="inline-flex items-center text-xs text-dim" aria-label="No comparison change">
        —
      </span>
    );
  }
  const pct = delta?.pct_change ?? 0;
  const isPositive = pct > 0;
  const isNegative = pct < 0;
  const good = invertTone ? isNegative : isPositive;
  const bad = invertTone ? isPositive : isNegative;
  const cls = good
    ? "border-success/30 bg-success/10 text-success"
    : bad
      ? "border-danger/30 bg-danger/10 text-danger"
      : "border-line bg-surface-strong text-muted";

  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums ${cls}`}>
      {isPositive ? (
        <TrendingUp className="size-3" aria-hidden="true" />
      ) : isNegative ? (
        <TrendingDown className="size-3" aria-hidden="true" />
      ) : (
        <Minus className="size-3" aria-hidden="true" />
      )}
      {formatted}
    </span>
  );
}

export type ChartPoint = { label: string; value: number };

/** Lightweight responsive SVG dual-line chart (current solid + comparison dashed) styled with semantic tokens. */
export function TimeSeriesChart({
  title,
  current,
  comparison = [],
  formatValue,
  height = 160,
  maxY,
}: {
  title: string;
  current: readonly ChartPoint[];
  comparison?: readonly ChartPoint[];
  formatValue: (v: number) => string;
  height?: number;
  /** Optional upper bound for the Y-axis (e.g. 100 for percentage charts so 10% headroom never draws >100%). */
  maxY?: number | undefined;
}) {
  if (current.length === 0 && comparison.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-[var(--radius-md)] border border-dashed border-line bg-bg/50 px-4 text-xs text-muted"
        style={{ height }}
      >
        No data in this date range
      </div>
    );
  }

  const width = 480;
  const padL = 56;
  const padR = 14;
  const padT = 12;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const allValues = [...current.map((p) => p.value), ...comparison.map((p) => p.value), 0];
  const rawMin = Math.min(...allValues);
  const rawMax = Math.max(...allValues);
  const span = rawMax - rawMin || 1;
  const minV = rawMin < 0 ? rawMin - span * 0.1 : 0;
  const paddedMax = rawMax + span * 0.1;
  const maxV = maxY !== undefined ? Math.min(paddedMax, maxY) : paddedMax;
  const vRange = maxV - minV || 1;

  const toY = (v: number) => {
    const clamped = maxY !== undefined ? Math.min(v, maxY) : v;
    return padT + plotH - ((clamped - minV) / vRange) * plotH;
  };
  const buildPath = (pts: readonly ChartPoint[]) => {
    if (pts.length === 0) return "";
    if (pts.length === 1) {
      const y = toY(pts[0]!.value).toFixed(1);
      return `M ${padL} ${y} L ${width - padR} ${y}`;
    }
    return pts
      .map((p, i) => {
        const x = padL + (i / (pts.length - 1)) * plotW;
        const y = toY(p.value);
        return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(" ");
  };

  const currentPath = buildPath(current);
  const compPath = buildPath(comparison);
  const baselineY = toY(0);

  const areaPath =
    current.length >= 2
      ? `${currentPath} L ${(width - padR).toFixed(1)} ${baselineY.toFixed(1)} L ${padL} ${baselineY.toFixed(1)} Z`
      : "";

  const ticks = [maxV, minV + vRange / 2, minV];
  const xLabels =
    current.length >= 3
      ? [current[0]!, current[Math.floor(current.length / 2)]!, current[current.length - 1]!]
      : current.length === 2
        ? [current[0]!, current[1]!]
        : current.length === 1
          ? [current[0]!]
          : [];

  return (
    <div className="w-full">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={title}
        className="w-full overflow-visible"
        style={{ height }}
      >
        {ticks.map((t, idx) => {
          const y = toY(t);
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="var(--ds-line)" strokeWidth="1" />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--ds-muted)">
                {formatValue(t)}
              </text>
            </g>
          );
        })}

        {areaPath && <path d={areaPath} fill="var(--ds-primary)" fillOpacity="0.08" />}

        {compPath && (
          <path
            d={compPath}
            fill="none"
            stroke="var(--ds-muted)"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {currentPath && (
          <path
            d={currentPath}
            fill="none"
            stroke="var(--ds-primary)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}

        {current.map((p, i) => {
          const x = current.length === 1 ? padL + plotW / 2 : padL + (i / (current.length - 1)) * plotW;
          const y = toY(p.value);
          return (
            <circle key={p.label} cx={x} cy={y} r="3" fill="var(--ds-primary)">
              <title>{`${formatAxisDate(p.label)}: ${formatValue(p.value)}`}</title>
            </circle>
          );
        })}

        {xLabels.map((p, idx) => {
          const x =
            xLabels.length === 1
              ? padL + plotW / 2
              : padL + (idx / (xLabels.length - 1)) * plotW;
          const anchor = idx === 0 ? "start" : idx === xLabels.length - 1 ? "end" : "middle";
          return (
            <text key={`${p.label}-${idx}`} x={x} y={height - 6} textAnchor={anchor} fontSize="10" fill="var(--ds-muted)">
              {formatAxisDate(p.label)}
            </text>
          );
        })}
      </svg>

      {comparison.length > 0 && (
        <div className="mt-1 flex items-center justify-end gap-4 text-[11px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3.5 rounded bg-primary" />
            Current period
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0 w-3.5 border-t border-dashed border-muted" />
            Comparison period
          </span>
        </div>
      )}
    </div>
  );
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
  if (items.length === 0) {
    return (
      <div className="flex h-32 items-center justify-center rounded-[var(--radius-md)] border border-dashed border-line bg-bg/50 px-4 text-xs text-muted">
        {emptyLabel}
      </div>
    );
  }
  const max = Math.max(...items.map((i) => Math.max(i.value, 0)), 1);

  return (
    <ul className="space-y-3">
      {items.map((item) => {
        const pct = Math.max(0, Math.min(100, (Math.max(item.value, 0) / max) * 100));
        return (
          <li key={item.id} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-fg">{item.label}</span>
                {item.badge && (
                  <span
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${
                      item.badgeTone === "info"
                        ? "border-info/30 bg-info/10 text-info"
                        : "border-line bg-surface-strong text-muted"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <span className="tabular-nums text-sm font-semibold text-fg">{item.formattedValue}</span>
                {item.sublabel && <span className="ml-2 text-xs text-muted">{item.sublabel}</span>}
              </div>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-strong">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${Math.max(pct, item.value > 0 ? 3 : 0)}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
