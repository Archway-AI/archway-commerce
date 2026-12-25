import { describe, expect, it } from "vitest";
import {
  buildTrailingDailySpark,
  formatMetric,
  isNewShop,
  pickMetric,
  resolveRange,
  startOfDayInZone,
} from "../../src/lib/home-range.ts";

const NOW = new Date("2026-12-06T15:30:00Z");

describe("resolveRange", () => {
  it("defaults to the last 7 days for an unknown key", () => {
    const r = resolveRange("nonsense", NOW);
    expect(r.key).toBe("7d");
    expect(NOW.getTime() - r.from.getTime()).toBe(7 * 24 * 3_600_000);
  });
  it("starts Today at midnight UTC when no timezone is given", () => {
    expect(resolveRange("today", NOW).from.toISOString()).toBe("2026-12-06T00:00:00.000Z");
  });
  it("covers 30 and 90 days", () => {
    expect(NOW.getTime() - resolveRange("30d", NOW).from.getTime()).toBe(30 * 24 * 3_600_000);
    expect(resolveRange("90d", NOW).label).toBe("Last 90 days");
  });
  it("aligns preset start to inclusive calendar-day midnight in the shop timezone", () => {
    // 2026-12-24T18:30:00Z is 2026-12-24 10:30 PST in America/Los_Angeles.
    // 30 inclusive calendar days = 2026-11-25 00:00 PST (= 2026-11-25T08:00:00Z) .. now.
    const dec24 = new Date("2026-12-24T18:30:00Z");
    expect(resolveRange("30d", dec24, "America/Los_Angeles").from.toISOString()).toBe("2026-11-25T08:00:00.000Z");
    expect(resolveRange("today", dec24, "America/Los_Angeles").from.toISOString()).toBe("2026-12-24T08:00:00.000Z");
    // PDT (UTC-7) summer check
    expect(startOfDayInZone("2026-07-15", "America/Los_Angeles").toISOString()).toBe("2026-07-15T07:00:00.000Z");
  });
});

describe("buildTrailingDailySpark", () => {
  it("keeps only the trailing bucketCount days instead of folding older days into bucket 0", () => {
    const daily = [
      { day: "2026-11-25", orders: 999 }, // 29 days ago -> outside 14d spark window, must be excluded
      { day: "2026-12-10", orders: 500 }, // 14 days ago -> outside 14d window (indices 0..13 are 13..0 days ago)
      { day: "2026-12-11", orders: 10 },  // 13 days ago -> index 0
      { day: "2026-12-23", orders: 25 },  // 1 day ago -> index 12
      { day: "2026-12-24", orders: 12 },  // today -> index 13
    ];
    const spark = buildTrailingDailySpark(daily, 14, "2026-12-24", (d) => d.orders);
    expect(spark).toHaveLength(14);
    expect(spark[0]).toBe(10);
    expect(spark[12]).toBe(25);
    expect(spark[13]).toBe(12);
    expect(spark.reduce((a, b) => a + b, 0)).toBe(47);
  });
});

describe("metrics and setup guide", () => {
  const metrics = [
    { metric: "site_traffic/sessions", value: 1200, state: "count" },
    { metric: "site_traffic/conversion_rate", value: 0.0234, state: "ok" },
    { metric: "site_traffic/bounce", value: null, state: "zero-denominator" },
  ];
  it("formats a count, a rate and a missing value", () => {
    expect(formatMetric(pickMetric(metrics, /sessions$/))).toBe("1,200");
    expect(formatMetric(pickMetric(metrics, /conversion/))).toBe("2.34%");
    expect(formatMetric(pickMetric(metrics, /bounce/))).toBe("No data");
    expect(formatMetric(pickMetric(metrics, /nothing/))).toBe("No data");
  });
  it("shows the setup guide only while the shop has no orders", () => {
    expect(isNewShop(0)).toBe(true);
    expect(isNewShop(3)).toBe(false);
  });
});
