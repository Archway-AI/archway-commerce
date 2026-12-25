// Units received as damaged or held for quality control: each leaves the destination's incoming and lands in that unavailable state of the level (one
// ledger row per state, reasons `damaged` and `quality_control`, so a receipt that also accepts or rejects units never repeats a ledger key).
import type { Tx } from "../db/client.ts";
import { move } from "./ledger.ts";

type Levels = Parameters<typeof move>[2];

export async function moveUnavailableReceived(
  tx: Tx, orgId: string, levels: Levels,
  r: { variantId: string; locationId: string; damaged: number; qualityControl: number; refType: string; refId: string; note: string; actor?: string; path?: (string | number)[] },
) {
  const { damaged, qualityControl, ...at } = r;
  if (damaged > 0) await move(tx, orgId, levels, { ...at, reason: "damaged", incoming: -damaged, bucket: { name: "damaged", delta: damaged }, note: `${r.note} (damaged)` });
  if (qualityControl > 0) await move(tx, orgId, levels, { ...at, reason: "quality_control", incoming: -qualityControl, bucket: { name: "quality_control", delta: qualityControl }, note: `${r.note} (quality control)` });
}
