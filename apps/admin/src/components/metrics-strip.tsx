"use client";

import Link from "next/link";
import { CalendarDays, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";

export type Metric = {
  label: string;
  value: string;
  /** Points for the small line under the value; omitted when empty. */
  spark?: readonly number[] | undefined;
  tone?: "default" | "critical" | "muted" | undefined;
  /** When true (or value is "No data"), renders a muted empty state without a misleading flat sparkline. */
  empty?: boolean | undefined;
};

function Spark({ points }: { points: readonly number[] | undefined }) {
  const pts = points && points.length >= 2 ? points : [0, 0];
  const max = Math.max(...pts, 1);
  const w = 56;
  const h = 14;
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${((i / (pts.length - 1)) * w).toFixed(1)} ${(h - 1 - (p / max) * (h - 3)).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden className="shrink-0 text-info">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The metrics strip starts with a date range and shows a label, value and sparkline for each metric. */
export function MetricsStrip({
  range,
  ranges,
  basePath,
  params,
  metrics,
}: {
  range: string;
  ranges: readonly { key: string; label: string }[];
  basePath: string;
  params: Record<string, string>;
  metrics: readonly Metric[];
}) {
  const hrefFor = (key: string) => {
    const q = new URLSearchParams(params);
    q.set("range", key);
    q.delete("cursor");
    return `${basePath}?${q.toString()}`;
  };
  const currentLabel = ranges.find((r) => r.key === range)?.label ?? range;

  return (
    <section
      aria-label="Summary"
      data-testid="metrics-strip"
      className="mb-3 flex flex-col gap-3 rounded-[var(--radius-lg)] border border-line bg-surface px-3 py-2.5 lg:flex-row lg:items-center"
    >
      <div className="shrink-0">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-line bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover cursor-pointer"
            >
              <CalendarDays className="size-3.5 text-muted" aria-hidden />
              <span>{currentLabel}</span>
              <ChevronDown className="size-3 text-muted" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-36">
            {ranges.map((r) => (
              <DropdownMenuItem key={r.key} asChild>
                <Link href={hrefFor(r.key)} prefetch={false}>{r.label}</Link>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <dl className="grid flex-1 grid-cols-2 gap-x-5 gap-y-3 sm:grid-cols-3 lg:flex lg:flex-wrap lg:gap-x-6">
        {metrics.map((m) => {
          const isEmpty = m.empty || m.value === "No data";
          return (
            <div key={m.label} className="min-w-[120px] lg:flex-1">
              <dt className="text-xs font-semibold leading-snug text-fg">{m.label}</dt>
              <dd className="mt-0.5 flex items-center justify-between gap-2">
                <span
                  className={`text-xs ${
                    m.tone === "critical"
                      ? "text-danger"
                      : isEmpty || m.tone === "muted"
                        ? "text-muted"
                        : "font-medium tabular-nums text-fg"
                  }`}
                >
                  {m.value}
                </span>
                {!isEmpty && <Spark points={m.spark} />}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
