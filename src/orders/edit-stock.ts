// Where an order edit's stock goes. The units an edit adds are committed where the order holds the variant now, and the units it takes off are
// let go where the lines that lost them were assigned (the fulfilment order's location), because a move of a fulfilment order puts the order's
// committed stock at another location. Both edit paths use it: the one-step edit (edit.ts) and the committed session (edit-session.ts).
import type { Tx } from "../db/client.ts";
import type { OrderLineComponent } from "../db/schema.ts";
import { heldRanked, readSnapshot, unitsReleasedAt } from "../fulfillment/orders.ts";
import type { OrderRow } from "./common.ts";
import { move, perVariant, stockLocation } from "./stock.ts";

/** Units taken off one order line by an edit. */
export type StockCut = { lineId: string; units: number; variantId: string | null; components: OrderLineComponent[]; restock: boolean };

/**
 * `keep` is the net change in committed units per variant (more units: positive; fewer, put back on sale: negative). `writeOff` is what leaves the
 * shelf with the order (a correction, negative): both commitment and on hand go down.
 */
export async function moveEditedStock(tx: Tx, orgId: string, order: OrderRow, editId: string, input: { keep: Map<string, number>; writeOff: Map<string, number>; cuts: StockCut[] }) {
  const held = await heldRanked(tx, orgId, order.id);
  const restockAt = new Map<string, Map<string, number>>();
  const writeOffAt = new Map<string, Map<string, number>>();
  if (input.cuts.length) {
    const snapshot = await readSnapshot(tx, order);
    for (const c of input.cuts) {
      const planned = c.restock ? restockAt : writeOffAt;
      for (const [locationId, units] of unitsReleasedAt(snapshot, c.lineId, c.units)) {
        for (const [variantId, quantity] of perVariant([{ variantId: c.variantId, quantity: units, components: c.components }])) {
          const at = planned.get(variantId) ?? new Map<string, number>();
          at.set(locationId, (at.get(locationId) ?? 0) + quantity);
          planned.set(variantId, at);
        }
      }
    }
  }
  const variantIds = [...new Set([...input.keep.keys(), ...input.writeOff.keys()])].sort();
  for (const variantId of variantIds) {
    const delta = input.keep.get(variantId) ?? 0;
    if (delta > 0) {
      // More units: where the order holds this variant now (the highest ranked place), which is where its fulfilment order is after a move; only an
      // order that holds none of it (all shipped, or a new variant) falls back to where it was first placed.
      const at = held.get(variantId)?.[0]?.locationId ?? await stockLocation(tx, orgId, order.id, variantId, true);
      if (at) await move(tx, orgId, { variantId, locationId: at, committed: delta, reason: "order_placed", refType: "order_edit", refId: editId });
    }
    const entries = (held.get(variantId) ?? []).slice().reverse();
    const releases = [
      { restock: false, remaining: -(input.writeOff.get(variantId) ?? 0), preferred: writeOffAt.get(variantId), at: new Map<string, number>() },
      { restock: true, remaining: Math.max(0, -delta), preferred: restockAt.get(variantId), at: new Map<string, number>() },
    ];
    const take = (release: (typeof releases)[number], entry: (typeof entries)[number], limit: number) => {
      const quantity = Math.min(release.remaining, entry.quantity, limit);
      if (quantity <= 0) return;
      entry.quantity -= quantity;
      release.remaining -= quantity;
      release.at.set(entry.locationId, (release.at.get(entry.locationId) ?? 0) + quantity);
    };
    // Match both kinds of cut before using stock held at other locations for legacy orders.
    for (const release of releases) {
      for (const entry of entries) take(release, entry, release.preferred?.get(entry.locationId) ?? 0);
    }
    for (const release of releases) {
      for (const entry of entries) take(release, entry, entry.quantity);
      for (const [locationId, quantity] of release.at) {
        await move(tx, orgId, {
          variantId, locationId, committed: -quantity, onHand: release.restock ? undefined : -quantity,
          reason: release.restock ? "order_cancelled" : "correction", refType: "order_edit", refId: editId,
        });
      }
    }
  }
}
