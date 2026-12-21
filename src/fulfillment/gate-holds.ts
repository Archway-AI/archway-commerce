import { randomUUIDv7 } from "node:crypto";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Tx } from "../db/client.ts";
import type { HoldReason } from "../db/schema.ts";
import { fulfillmentHolds } from "../db/schema.ts";
import { landedCostGate } from "../landed-cost/gate-actions.ts";
import { landedCostHoldHandle } from "../landed-cost/gate.ts";
import { fraudGate } from "../fraud/store.ts";
import type { OrderRow } from "../orders/common.ts";
import type { HoldRow, Snapshot } from "./orders.ts";

export const GATE_HOLDER = "archway:gate";

export type GateHold = { handle: string; reason: HoldReason; note: string };
type Gate = (tx: Tx, order: OrderRow) => Promise<GateHold[]>;

const FRAUD_NOTE = "Held by the fraud check: released when the fraud provider approves, or when a person records an audited override";

const GATES: readonly Gate[] = [
  async (tx, order) => await landedCostGate(tx, order) === "active" ? [{
    handle: landedCostHoldHandle(order.landedCostProvider ?? "zonos"), reason: "other",
    note: "Waiting for duties and taxes to be registered with the landed-cost provider",
  }] : [],
  async (tx, order) => (await fraudGate(tx, order)).handles.map((handle) => ({ handle, reason: "high_risk_of_fraud" as const, note: FRAUD_NOTE })),
];

const sum = (m: Map<string, number> | undefined) => [...(m?.values() ?? [])].reduce((a, b) => a + b, 0);

export async function ensureGateHolds(tx: Tx, order: OrderRow, s: Snapshot, now: Date): Promise<string[]> {
  if (order.status === "cancelled" || order.source === "shopify") return [];
  const wanted: GateHold[] = [];
  for (const gate of GATES) wanted.push(...await gate(tx, order));
  if (!wanted.length) return [];
  const missing: { foId: string; hold: GateHold }[] = [];
  for (const fo of s.fos) {
    if (sum(s.shipped.get(fo.id)) >= sum(s.assigned.get(fo.id))) continue;
    const live = s.holds.get(fo.id) ?? [];
    for (const hold of wanted) if (!live.some((h) => h.handle === hold.handle && h.releasedAt === null)) missing.push({ foId: fo.id, hold });
  }
  if (!missing.length) return [];
  const legacy = await allocateLegacyIds(tx, order.orgId, missing.length);
  const rows = await tx.insert(fulfillmentHolds).values(missing.map(({ foId, hold }, i) => ({
    orgId: order.orgId, id: randomUUIDv7(), legacyId: legacy[i], orderId: order.id, fulfillmentOrderId: foId, handle: hold.handle,
    reason: hold.reason, reasonNotes: hold.note, externalId: null, heldBy: GATE_HOLDER, createdAt: now,
  }))).onConflictDoNothing().returning();
  for (const row of rows as HoldRow[]) s.holds.set(row.fulfillmentOrderId, [...(s.holds.get(row.fulfillmentOrderId) ?? []), row]);
  return [...new Set(rows.map((r) => r.fulfillmentOrderId))];
}
