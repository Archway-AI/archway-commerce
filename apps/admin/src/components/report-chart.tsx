"use client";

import { Chart } from "@archwayai/ui/ui";

export function ReportChart({ label, data, max, labels, kind }: {
  label: string;
  data: { label: string; value: number }[];
  max: number;
  labels: Record<string, string>;
  kind: "share" | "line" | "bars";
}) {
  return <Chart label={label} kind={kind} data={data} max={max} formatValue={value => labels[value] ?? "—"} />;
}
