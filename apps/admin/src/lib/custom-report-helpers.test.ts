import { describe, expect, it } from "vitest";
import {
  canRun,
  changeDataset,
  filterValueFromInput,
  filterValueToInput,
  formatBps,
  funnelBarWidth,
  initialBuilderState,
  opsFor,
  specFromState,
  stateFromRecord,
  toggleKey,
} from "./custom-report-helpers.ts";
import type { CustomReportFieldsResponse } from "./engine-types.ts";

const fields: CustomReportFieldsResponse = {
  datasets: [
    {
      dataset: "sales", dated: true,
      dimensions: [{ key: "day", label: "Day", kind: "time" }, { key: "channel", label: "Channel", kind: "text" }],
      metrics: [{ key: "orders", label: "Orders", kind: "count" }, { key: "net_sales", label: "Net sales", kind: "money" }],
    },
    {
      dataset: "inventory", dated: false,
      dimensions: [{ key: "location", label: "Location", kind: "text" }],
      metrics: [{ key: "on_hand", label: "On hand", kind: "count" }],
    },
  ],
  datePresets: ["last_30_days", "custom", "all_time"],
  filterOps: ["eq", "neq", "in", "gte", "lte"],
  limits: { dimensions: 3, metrics: 12, filters: 10, inValues: 50, rows: 1000 },
};

describe("formatBps", () => {
  it("shows basis points as a percentage and an unknown rate as a dash, not 0%", () => {
    expect(formatBps(7500)).toBe("75.0%");
    expect(formatBps(3333)).toBe("33.3%");
    expect(formatBps(0)).toBe("0.0%");
    expect(formatBps(null)).toBe("—");
    expect(formatBps(undefined)).toBe("—");
    expect(formatBps(Number.NaN)).toBe("—");
  });
});

describe("funnelBarWidth", () => {
  it("is relative to the first stage, bounded, and zero when either side is empty", () => {
    expect(funnelBarWidth(50, 200)).toBe(25);
    expect(funnelBarWidth(1, 10_000)).toBe(1);
    expect(funnelBarWidth(300, 200)).toBe(100);
    expect(funnelBarWidth(0, 200)).toBe(0);
    expect(funnelBarWidth(5, 0)).toBe(0);
  });
});

describe("toggleKey", () => {
  it("adds, removes and refuses past the limit", () => {
    expect(toggleKey(["a"], "b", 3)).toEqual(["a", "b"]);
    expect(toggleKey(["a", "b"], "a", 3)).toEqual(["b"]);
    expect(toggleKey(["a", "b"], "c", 2)).toEqual(["a", "b"]);
  });
});

describe("builder state", () => {
  it("starts on the first metric, grouped by day for a dated dataset", () => {
    const s = initialBuilderState(fields.datasets[0]);
    expect(s).toMatchObject({ dataset: "sales", dimensions: ["day"], metrics: ["orders"], preset: "last_30_days", limit: 100 });
    expect(initialBuilderState(fields.datasets[1])).toMatchObject({ dimensions: [], preset: "all_time" });
  });

  it("changing the dataset drops picks the new one lacks and keeps a metric chosen", () => {
    const s = { ...initialBuilderState(fields.datasets[0]), metrics: ["net_sales"], sortBy: "net_sales", filters: [{ field: "channel", op: "eq" as const, value: "x" }] };
    const next = changeDataset(s, fields, "inventory");
    expect(next).toMatchObject({ dataset: "inventory", dimensions: [], metrics: ["on_hand"], filters: [], sortBy: "", preset: "all_time" });
    expect(changeDataset(s, fields, "sales")).toEqual(s);
  });

  it("sends names and values only, and a range only for the custom preset", () => {
    const s = { ...initialBuilderState(fields.datasets[0]), from: "2026-01-01", to: "2026-01-31", sortBy: "orders" };
    expect(specFromState(s).dateRange).toEqual({ preset: "last_30_days" });
    expect(specFromState({ ...s, preset: "custom" }).dateRange).toEqual({ preset: "custom", from: "2026-01-01", to: "2026-01-31" });
    expect(specFromState(s).sortBy).toBe("orders");
    expect(specFromState({ ...s, sortBy: "not_selected" }).sortBy).toBeUndefined();
  });

  it("round-trips a saved report", () => {
    const state = stateFromRecord({
      name: "n", description: null, dataset: "sales",
      spec: { dimensions: ["day"], metrics: ["orders"], filters: [{ field: "channel", op: "in", value: ["a", "b"] }], dateRange: { preset: "custom", from: "2026-01-01" }, sortDir: "asc", limit: 10 },
    });
    expect(state.description).toBe("");
    expect(specFromState(state)).toEqual({
      dimensions: ["day"], metrics: ["orders"], filters: [{ field: "channel", op: "in", value: ["a", "b"] }], dateRange: { preset: "custom", from: "2026-01-01" }, sortDir: "asc", limit: 10,
    });
  });

  it("offers ordering ops on time dimensions only and parses an in list", () => {
    expect(opsFor("time")).toContain("gte");
    expect(opsFor("text")).not.toContain("gte");
    expect(filterValueFromInput("in", " a, b ,,c ")).toEqual(["a", "b", "c"]);
    expect(filterValueFromInput("eq", " a ")).toBe("a");
    expect(filterValueToInput(["a", "b"])).toBe("a, b");
  });

  it("will not run without a metric, a custom date or a filter value", () => {
    const s = initialBuilderState(fields.datasets[0]);
    expect(canRun(s)).toBe(true);
    expect(canRun({ ...s, metrics: [] })).toBe(false);
    expect(canRun({ ...s, preset: "custom" })).toBe(false);
    expect(canRun({ ...s, preset: "custom", from: "2026-01-01" })).toBe(true);
    expect(canRun({ ...s, filters: [{ field: "channel", op: "in", value: [] }] })).toBe(false);
  });
});
