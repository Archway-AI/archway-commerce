import type { InventoryRecord } from "../../../lib/engine-types.ts";
import { pagingQuery } from "../../../lib/reads.ts";

export function inventoryListQuery(params: Record<string, string>): URLSearchParams {
  const q = params.q?.trim() ?? "";
  return pagingQuery(params, q ? { q } : {});
}

export function unavailableCount(
  record: Pick<InventoryRecord, "onHand" | "available" | "committed" | "reserved">,
): number {
  if (typeof record.onHand === "number" && Number.isFinite(record.onHand)) {
    const derived = record.onHand - record.available - (record.committed ?? 0) - (record.reserved ?? 0);
    return Math.max(0, derived);
  }
  return 0;
}
