"use client";

import { DataTable } from "@archwayai/ui/ui";
import { relativeDate } from "../../../../../lib/inv/dates.ts";
import { signed } from "../../../../../lib/inv/format.ts";
import { activityLabel, adjustmentChanges } from "../../../../../lib/inv/labels.ts";
import type { AdjustmentRow } from "../../../../../lib/inv/types.ts";

export function AdjustmentHistory({ rows, now, zone }: { rows: AdjustmentRow[]; now: Date; zone: string | null }) {
  return (
    <DataTable label="Adjustment history" rows={rows} rowId={row => row.id}
      compactColumns={["date", "actor", "reason", "change"]}
      columns={[
        { id: "date", label: "Date", phone: "secondary", cell: r => relativeDate(r.createdAt, now, zone, { withTime: true }) },
        { id: "actor", label: "Adjusted by", phone: "primary", cell: r => r.actor ?? "System" },
        { id: "reason", label: "Reason", phone: "state", cell: activityLabel },
        { id: "location", label: "Location", cell: r => r.locationName },
        { id: "change", label: "Change", phone: "value", cell: r => adjustmentChanges(r).map(c => `${c.label} ${signed(c.delta)}`).join(" · ") },
        { id: "reference", label: "Reference", cell: r => r.referenceDocumentUri ?? r.note ?? "—" },
      ]} />
  );
}
