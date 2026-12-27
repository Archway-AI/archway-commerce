import { randomUUIDv7 } from "node:crypto";
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import { gid } from "../format.ts";
import type { ItemQuantity, ReturnDetail } from "../returns/store.ts";

type FeeChange = { admin_graphql_api_id: string; before_minor: string; after_minor: string | null };
type FeeChanges = { updates: FeeChange[]; removals: FeeChange[] };

function recordFee(changes: FeeChanges, id: string, before: bigint, after: bigint | null) {
  if (before === after) return;
  const list = after === null ? changes.removals : changes.updates;
  list.push({ admin_graphql_api_id: id, before_minor: String(before), after_minor: after === null ? null : String(after) });
}

/** Record only this removal. A later edit may finish the return before a subscriber gets the first event. */
function updatePayload(before: ReturnDetail, after: ReturnDetail, items: readonly ItemQuantity[]) {
  const remaining = new Map(after.lines.map(line => [line.id, line]));
  const restocking: FeeChanges = { updates: [], removals: [] };
  for (const line of before.lines) {
    if (Number(line.restockingFeePercent) === 0 && line.restockingFeeMinor === 0n) continue;
    const kept = remaining.get(line.id);
    recordFee(restocking, gid("RestockingFee", line.id), line.restockingFeeMinor, kept?.quantity ? kept.restockingFeeMinor : null);
  }
  const shipping: FeeChanges = { updates: [], removals: [] };
  if (before.ret.returnShippingFeeMinor > 0n) {
    recordFee(shipping, gid("ReturnShippingFee", before.ret.id), before.ret.returnShippingFeeMinor, after.ret.returnShippingFeeMinor || null);
  }
  return {
    id: Number(after.ret.legacyId), admin_graphql_api_id: gid("Return", after.ret.legacyId), order_id: Number(after.order.legacyId),
    return_line_items: { removals: items.map(item => ({ admin_graphql_api_id: gid("ReturnLineItem", item.returnLineItemId), delta: item.quantity })) },
    restocking_fees: restocking, return_shipping_fees: shipping,
  };
}

export type ReturnUpdatePayload = ReturnType<typeof updatePayload>;

export async function queueReturnUpdate(tx: Tx, orgId: string, before: ReturnDetail, after: ReturnDetail, items: readonly ItemQuantity[]) {
  const payload = updatePayload(before, after, items);
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "returns/update", payload });
}
