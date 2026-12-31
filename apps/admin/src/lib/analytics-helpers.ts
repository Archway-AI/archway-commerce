import { dayInZone } from "./home-range.ts";

// Analytics date presets, comparison ranges and delta formatting.

export type DatePresetKey = "today" | "7d" | "30d" | "90d" | "custom";
export type CompareOption = "previous_period" | "previous_year" | "weekday_previous_year" | "custom" | "none";
export type IntervalOption = "day" | "week" | "month";

export const COMPARE_OPTIONS: readonly { key: CompareOption; label: string }[] = [
  { key: "none", label: "No comparison" },
  { key: "previous_period", label: "Previous period" },
  { key: "previous_year", label: "Previous year" },
  { key: "weekday_previous_year", label: "Previous year (match day of week)" },
  { key: "custom", label: "Custom period" },
];

export const DATE_PRESETS: readonly { key: DatePresetKey; label: string; days?: number }[] = [
  { key: "today", label: "Today", days: 1 },
  { key: "7d", label: "Last 7 days", days: 7 },
  { key: "30d", label: "Last 30 days", days: 30 },
  { key: "90d", label: "Last 90 days", days: 90 },
  { key: "custom", label: "Custom range" },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function todayDateString(now = new Date(), timezone = "UTC"): string {
  return dayInZone(timezone, now);
}

export function shiftCalendarDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function resolveDateRange(
  params: { preset?: string; from?: string; to?: string },
  now = new Date(),
  timezone = "UTC",
): { preset: DatePresetKey; from: string; to: string } {
  const validDay = (v?: string) => (v && DAY_RE.test(v) && Number.isFinite(Date.parse(v)) ? v : null);
  const explicitFrom = validDay(params.from);
  const explicitTo = validDay(params.to);

  if (params.preset === "custom" || (explicitFrom && explicitTo && !params.preset)) {
    const to = explicitTo ?? todayDateString(now, timezone);
    const from = explicitFrom ?? shiftCalendarDay(to, -29);
    return { preset: "custom", from: from <= to ? from : to, to };
  }

  const key: DatePresetKey =
    params.preset === "today" || params.preset === "7d" || params.preset === "30d" || params.preset === "90d"
      ? params.preset
      : "30d";
  const to = todayDateString(now, timezone);
  const days = DATE_PRESETS.find((p) => p.key === key)?.days ?? 30;
  const from = shiftCalendarDay(to, -(days - 1));
  return { preset: key, from, to };
}

export function resolveCompareOption(value?: string): CompareOption {
  if (
    value === "previous_year" ||
    value === "weekday_previous_year" ||
    value === "custom" ||
    value === "none" ||
    value === "previous_period"
  ) {
    return value;
  }
  return "previous_period";
}

export function computeComparisonRange(
  from: string,
  to: string,
  compare: CompareOption,
  customFrom?: string,
  customTo?: string,
): { from: string; to: string; label: string } | null {
  if (compare === "none" || !DAY_RE.test(from) || !DAY_RE.test(to)) return null;
  const spanDays = Math.max(1, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1);
  if (compare === "previous_period") {
    const prevTo = shiftCalendarDay(from, -1);
    const prevFrom = shiftCalendarDay(prevTo, -(spanDays - 1));
    return { from: prevFrom, to: prevTo, label: "Previous period" };
  }
  if (compare === "weekday_previous_year") {
    return {
      from: shiftCalendarDay(from, -364),
      to: shiftCalendarDay(to, -364),
      label: "Previous year (weekday-matched)",
    };
  }
  if (compare === "previous_year") {
    const shiftYear = (day: string) => {
      const [y, m, d] = day.split("-").map(Number);
      const dt = new Date(Date.UTC((y ?? 2026) - 1, (m ?? 1) - 1, d ?? 1));
      return dt.toISOString().slice(0, 10);
    };
    return { from: shiftYear(from), to: shiftYear(to), label: "Previous year" };
  }
  const cFrom = customFrom && DAY_RE.test(customFrom) ? customFrom : shiftCalendarDay(from, -spanDays);
  const cTo = customTo && DAY_RE.test(customTo) ? customTo : shiftCalendarDay(cFrom, spanDays - 1);
  return { from: cFrom <= cTo ? cFrom : cTo, to: cTo, label: "Custom comparison" };
}

export function computeDelta(current: number, previous: number | null | undefined): number | null {
  if (previous === null || previous === undefined || !Number.isFinite(previous)) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return (current - previous) / Math.abs(previous);
}

export function buildReportQuerySpec(opts: {
  slug: string;
  metrics: readonly string[];
  dimension: string;
  from?: string | undefined;
  to?: string | undefined;
  interval?: string | undefined;
  compareLabel?: string | null | undefined;
  compareFrom?: string | undefined;
  compareTo?: string | undefined;
  locationId?: string | undefined;
  target?: string | undefined;
}): string {
  const lines = [
    `FROM ${opts.slug.replace(/-/g, "_")}`,
    `  SHOW ${opts.metrics.join(", ")}`,
    `  GROUP BY ${opts.dimension}${opts.interval ? ` (${opts.interval})` : ""}`,
  ];
  if (opts.from && opts.to) lines.push(`  SINCE ${opts.from} UNTIL ${opts.to}`);
  if (opts.compareLabel && opts.compareFrom && opts.compareTo) {
    lines.push(`  COMPARE TO ${opts.compareFrom}..${opts.compareTo} -- ${opts.compareLabel}`);
  }
  if (opts.locationId) lines.push(`  WHERE location_id = '${opts.locationId}'`);
  if (opts.target) lines.push(`  TARGET ${opts.target}`);
  return lines.join("\n");
}

export function resolveIntervalOption(value?: string, from?: string, to?: string): IntervalOption {
  if (value === "day" || value === "week" || value === "month") return value;
  if (from && to) {
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
    if (days > 90) return "month";
    if (days > 45) return "week";
  }
  return "day";
}

export function formatCalendarDate(day: string | null | undefined): string {
  if (!day || !DAY_RE.test(day)) return day ?? "—";
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(d);
}

export function formatAxisDate(day: string): string {
  if (!DAY_RE.test(day)) return day;
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(d);
}

export function formatPercent(fraction: number | null | undefined, digits = 1): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return "—";
  return `${(fraction * 100).toFixed(digits)}%`;
}

export function formatDeltaPercent(pctChange: number | null | undefined): string | null {
  if (pctChange === null || pctChange === undefined || !Number.isFinite(pctChange)) return null;
  const pct = pctChange * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function buildReportQueryString(opts: {
  from?: string | undefined;
  to?: string | undefined;
  interval?: string | undefined;
  locationId?: string | undefined;
}): string {
  const sp = new URLSearchParams();
  if (opts.from) sp.set("from", opts.from);
  if (opts.to) sp.set("to", opts.to);
  if (opts.interval) sp.set("interval", opts.interval);
  if (opts.locationId) sp.set("locationId", opts.locationId);
  const str = sp.toString();
  return str ? `?${str}` : "";
}
