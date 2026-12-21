// Analytics date presets, comparison ranges and delta formatting.

export type DatePresetKey = "today" | "7d" | "30d" | "90d" | "custom";
export type CompareOption = "previous_period" | "previous_year" | "none";
export type IntervalOption = "day" | "week" | "month";

export const DATE_PRESETS: readonly { key: DatePresetKey; label: string; days?: number }[] = [
  { key: "today", label: "Today", days: 1 },
  { key: "7d", label: "Last 7 days", days: 7 },
  { key: "30d", label: "Last 30 days", days: 30 },
  { key: "90d", label: "Last 90 days", days: 90 },
  { key: "custom", label: "Custom range" },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function todayDateString(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function shiftCalendarDay(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function resolveDateRange(
  params: { preset?: string; from?: string; to?: string },
  now = new Date(),
): { preset: DatePresetKey; from: string; to: string } {
  const validDay = (v?: string) => (v && DAY_RE.test(v) ? v : null);
  const explicitFrom = validDay(params.from);
  const explicitTo = validDay(params.to);

  if (params.preset === "custom" || (explicitFrom && explicitTo && !params.preset)) {
    const to = explicitTo ?? todayDateString(now);
    const from = explicitFrom ?? shiftCalendarDay(to, -29);
    return { preset: "custom", from: from <= to ? from : to, to };
  }

  const key: DatePresetKey =
    params.preset === "today" || params.preset === "7d" || params.preset === "30d" || params.preset === "90d"
      ? params.preset
      : "30d";
  const to = todayDateString(now);
  const days = DATE_PRESETS.find((p) => p.key === key)?.days ?? 30;
  const from = shiftCalendarDay(to, -(days - 1));
  return { preset: key, from, to };
}

export function resolveCompareOption(value?: string): CompareOption {
  if (value === "previous_year" || value === "none" || value === "previous_period") return value;
  return "previous_period";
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
