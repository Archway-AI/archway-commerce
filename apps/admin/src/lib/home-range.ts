import { formatInt } from "./format.ts";

/** The Home date-range picker: presets only, resolved to a from/to pair on the server. */
export const HOME_RANGES = {
  today: { label: "Today", days: 1 },
  "7d": { label: "Last 7 days", days: 7 },
  "30d": { label: "Last 30 days", days: 30 },
  "90d": { label: "Last 90 days", days: 90 },
} as const;
export type HomeRangeKey = keyof typeof HOME_RANGES;

/** UTC instant corresponding to 00:00:00 of calendar date `ymd` (YYYY-MM-DD) in `timeZone` (DST-safe). */
export function startOfDayInZone(ymd: string, timeZone: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  const targetUtcMs = Date.UTC(y!, m! - 1, d!, 0, 0, 0, 0);
  let utcMs = targetUtcMs;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
    const shownUtcMs = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour === "24" ? "0" : parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const diff = shownUtcMs - targetUtcMs;
    if (diff === 0) break;
    utcMs -= diff;
  }
  return new Date(utcMs);
}

export function resolveRange(
  key: string | undefined,
  now: Date,
  timeZone?: string,
): { key: HomeRangeKey; from: Date; to: Date; label: string } {
  const k: HomeRangeKey = key !== undefined && key in HOME_RANGES ? (key as HomeRangeKey) : "7d";
  const { days, label } = HOME_RANGES[k];
  if (timeZone) {
    const reportDays = homeReportDays(k, now, timeZone);
    return { key: k, from: startOfDayInZone(reportDays.from, timeZone), to: now, label };
  }
  const from =
    k === "today"
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      : new Date(now.getTime() - days * 24 * 3_600_000);
  return { key: k, from, to: now, label };
}

/** Builds a fixed-length trailing daily sparkline without folding older days into bucket 0. */
export function buildTrailingDailySpark<T extends { readonly day: string }>(
  daily: readonly T[],
  bucketCount: number,
  todayYmd: string,
  pick: (entry: T) => number,
): number[] {
  const count = Math.max(1, Math.min(14, bucketCount));
  const buckets = new Array<number>(count).fill(0);
  const todayMs = Date.parse(`${todayYmd}T00:00:00Z`);
  for (const entry of daily) {
    const dayMs = Date.parse(`${entry.day}T00:00:00Z`);
    if (!Number.isFinite(dayMs)) continue;
    const ago = Math.round((todayMs - dayMs) / 86_400_000);
    if (ago < 0 || ago >= count) continue;
    const i = count - 1 - ago;
    buckets[i] = (buckets[i] ?? 0) + pick(entry);
  }
  return buckets;
}

/** The shop's calendar day for an instant, YYYY-MM-DD in `timeZone` (the engine's todayInZone). */
export function dayInZone(timeZone: string, now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * The preset as /reports/overview calendar days in the shop's zone: `to` is today there, `from` is `days - 1` earlier, both
 * inclusive, the same way the Analytics presets count. The engine accepts only YYYY-MM-DD for `from` and `to`.
 */
export function homeReportDays(key: HomeRangeKey, now: Date, timeZone: string): { from: string; to: string } {
  const to = dayInZone(timeZone, now);
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - (HOME_RANGES[key].days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

type Metric = { metric: string; value: number | null; state: string };

/** Finds a traffic metric by a name pattern; the engine names them site_traffic/<name>. */
export function pickMetric(metrics: readonly Metric[], pattern: RegExp): Metric | undefined {
  return metrics.find((m) => pattern.test(m.metric));
}

export function formatMetric(m: Metric | undefined): string {
  if (!m || m.value === null) return "No data";
  return m.state === "count" ? formatInt(m.value) : `${(m.value * 100).toFixed(2)}%`;
}

/** A shop is new while it has no orders; the setup guide shows until the first one arrives. */
export const isNewShop = (orderCount: number): boolean => orderCount === 0;
