"use client";

import { DataTable } from "@archwayai/ui/ui";

export function IndexTableSkeleton() {
  return (
    <div aria-busy="true" data-testid="index-skeleton">
      <DataTable state="loading" label="records" rows={[]} rowId={String} columns={[]} />
    </div>
  );
}
