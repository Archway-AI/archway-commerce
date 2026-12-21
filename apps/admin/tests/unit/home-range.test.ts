import { describe, expect, it } from "vitest";
import { formatMetric, isNewShop, pickMetric, resolveRange } from "../../src/lib/home-range.ts";

const NOW = new Date("2026-12-06T15:30:00Z");

describe("resolveRange", () => {
  it("defaults to the last 7 days for an unknown key", () => {
    const r = resolveRange("nonsense", NOW);
    expect(r.key).toBe("7d");
    expect(NOW.getTime() - r.from.getTime()).toBe(7 * 24 * 3_600_000);
  });
  it("starts Today at midnight UTC", () => {
    expect(resolveRange("today", NOW).from.toISOString()).toBe("2026-12-06T00:00:00.000Z");
  });
  it("covers 30 and 90 days", () => {
    expect(NOW.getTime() - resolveRange("30d", NOW).from.getTime()).toBe(30 * 24 * 3_600_000);
    expect(resolveRange("90d", NOW).label).toBe("Last 90 days");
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
