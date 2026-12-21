/** The Home date-range picker: presets only, resolved to a from/to pair on the server. */
export const HOME_RANGES = {
  today: { label: "Today", days: 1 },
  "7d": { label: "Last 7 days", days: 7 },
  "30d": { label: "Last 30 days", days: 30 },
  "90d": { label: "Last 90 days", days: 90 },
} as const;
export type HomeRangeKey = keyof typeof HOME_RANGES;

export function resolveRange(key: string | undefined, now: Date): { key: HomeRangeKey; from: Date; to: Date; label: string } {
  const k: HomeRangeKey = key !== undefined && key in HOME_RANGES ? (key as HomeRangeKey) : "7d";
  const { days, label } = HOME_RANGES[k];
  const from =
    k === "today"
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      : new Date(now.getTime() - days * 24 * 3_600_000);
  return { key: k, from, to: now, label };
}

type Metric = { metric: string; value: number | null; state: string };

/** Finds a traffic metric by a name pattern; the engine names them site_traffic/<name>. */
export function pickMetric(metrics: readonly Metric[], pattern: RegExp): Metric | undefined {
  return metrics.find((m) => pattern.test(m.metric));
}

export function formatMetric(m: Metric | undefined): string {
  if (!m || m.value === null) return "No data";
  return m.state === "count" ? m.value.toLocaleString("en-US") : `${(m.value * 100).toFixed(2)}%`;
}

/** A shop is new while it has no orders; the setup guide shows until the first one arrives. */
export const isNewShop = (orderCount: number): boolean => orderCount === 0;
