import type {
  CustomFilterOp,
  CustomReportDataset,
  CustomReportFieldsResponse,
  CustomReportFilter,
  CustomReportSpec,
  FunnelStageKey,
} from "./engine-types.ts";

/** Basis points as a percentage: 7500 is "75.0%". A rate the engine could not work out (null: nothing to divide by) shows a dash, never 0%. */
export function formatBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return "—";
  return `${(bps / 100).toFixed(1)}%`;
}

/** A funnel bar's width as a whole percentage of the first stage, held between 0 and 100 (orders the pixel never saw can exceed the sessions). */
export function funnelBarWidth(count: number, first: number): number {
  if (!(first > 0) || !(count > 0)) return 0;
  return Math.min(100, Math.max(1, Math.round((count / first) * 100)));
}

export const STAGE_TONES: Record<FunnelStageKey, string> = {
  sessions: "bg-primary",
  added_to_cart: "bg-primary/80",
  reached_checkout: "bg-primary/60",
  completed_orders: "bg-primary/40",
};

export type BuilderState = {
  name: string;
  description: string;
  dataset: CustomReportDataset;
  dimensions: string[];
  metrics: string[];
  filters: CustomReportFilter[];
  preset: string;
  from: string;
  to: string;
  sortBy: string;
  sortDir: "asc" | "desc";
  limit: number;
};

type Dataset = CustomReportFieldsResponse["datasets"][number];

export function initialBuilderState(dataset: Dataset | undefined): BuilderState {
  return {
    name: "", description: "", dataset: dataset?.dataset ?? "sales",
    dimensions: dataset?.dated ? ["day"].filter((d) => dataset.dimensions.some((x) => x.key === d)) : [],
    metrics: dataset?.metrics.slice(0, 1).map((m) => m.key) ?? [],
    filters: [], preset: dataset?.dated === false ? "all_time" : "last_30_days", from: "", to: "", sortBy: "", sortDir: "desc", limit: 100,
  };
}

/** The saved spec back into the form's state. */
export function stateFromRecord(record: { name: string; description: string | null; dataset: CustomReportDataset; spec: CustomReportSpec }): BuilderState {
  const { spec } = record;
  return {
    name: record.name, description: record.description ?? "", dataset: record.dataset, dimensions: [...spec.dimensions], metrics: [...spec.metrics],
    filters: spec.filters.map((f) => ({ ...f })), preset: spec.dateRange.preset, from: spec.dateRange.from ?? "", to: spec.dateRange.to ?? "",
    sortBy: spec.sortBy ?? "", sortDir: spec.sortDir, limit: spec.limit,
  };
}

/** What the engine's spec parser takes. Nothing here is SQL: names and values only, which the engine checks against its own allowlists. */
export function specFromState(state: BuilderState): CustomReportSpec {
  const custom = state.preset === "custom";
  return {
    dimensions: state.dimensions,
    metrics: state.metrics,
    filters: state.filters,
    dateRange: {
      preset: state.preset,
      ...(custom && state.from ? { from: state.from } : {}),
      ...(custom && state.to ? { to: state.to } : {}),
    },
    ...(state.sortBy && [...state.dimensions, ...state.metrics].includes(state.sortBy) ? { sortBy: state.sortBy } : {}),
    sortDir: state.sortDir,
    limit: state.limit,
  };
}

/** Adds the key when absent, removes it when present; a full list refuses the add. */
export function toggleKey(list: readonly string[], key: string, max: number): string[] {
  if (list.includes(key)) return list.filter((k) => k !== key);
  return list.length >= max ? [...list] : [...list, key];
}

/** A dataset's change keeps the picks it also has and drops the rest, so a stale dimension or metric is never sent. */
export function changeDataset(state: BuilderState, fields: CustomReportFieldsResponse, dataset: CustomReportDataset): BuilderState {
  const next = fields.datasets.find((d) => d.dataset === dataset);
  if (!next) return state;
  const dims = new Set(next.dimensions.map((d) => d.key));
  const metrics = new Set(next.metrics.map((m) => m.key));
  const kept: BuilderState = {
    ...state, dataset,
    dimensions: state.dimensions.filter((d) => dims.has(d)),
    metrics: state.metrics.filter((m) => metrics.has(m)),
    filters: state.filters.filter((f) => dims.has(f.field)),
    preset: next.dated ? state.preset : "all_time",
  };
  if (kept.metrics.length === 0 && next.metrics[0]) kept.metrics = [next.metrics[0].key];
  if (kept.sortBy && ![...kept.dimensions, ...kept.metrics].includes(kept.sortBy)) kept.sortBy = "";
  return kept;
}

/** The ops a filter field offers: ordering ops only on a time dimension. */
export function opsFor(kind: "time" | "text"): CustomFilterOp[] {
  return kind === "time" ? ["eq", "neq", "in", "gte", "lte"] : ["eq", "neq", "in"];
}

/** A filter's value as typed: a comma-separated list for `in`, else the text. */
export function filterValueFromInput(op: CustomFilterOp, input: string): string | string[] {
  return op === "in" ? input.split(",").map((v) => v.trim()).filter(Boolean) : input.trim();
}

export function filterValueToInput(value: string | string[]): string {
  return Array.isArray(value) ? value.join(", ") : value;
}

/** Whether the form holds enough to run: at least one metric and a custom range that names a date. */
export function canRun(state: BuilderState): boolean {
  if (state.metrics.length === 0) return false;
  if (state.preset === "custom" && !state.from && !state.to) return false;
  return !state.filters.some((f) => (Array.isArray(f.value) ? f.value.length === 0 : f.value === ""));
}
