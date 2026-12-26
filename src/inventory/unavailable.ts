// inventoryMoveQuantities: stock moves between the sellable pool (`available`) and the unavailable states (damaged, quality_control, safety_stock,
// other_unavailable), or from one unavailable state to another, at one location for one item. Each side is its own ledger row, so a move is two rows and
// Shopify's `on_hand` (the pool plus the four states) does not change. `committed`, `reserved`, `incoming` and `on_hand` cannot be moved by hand: they
// belong to orders, checkouts, transfers and purchase orders. All changes succeed or none does. See docs/inventory-states.md.
import { userError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { BUCKET_NAMES, lockLevels, move, queueLevelEvents, quantityNamed, requireLocation, requireStocked } from "./ledger.ts";
import type { BucketName } from "./ledger.ts";
import type { moveInput } from "./input.ts";

const MOVABLE: readonly string[] = ["available", ...BUCKET_NAMES];

export async function moveQuantities(tx: Tx, orgId: string, input: ReturnType<typeof moveInput>, actor?: string) {
  const path = (i: number, side: "from" | "to", field: string) => ["input", "changes", i, side, field];
  // What is wrong with the request itself comes first, before anything is read.
  for (const [i, c] of input.changes.entries()) {
    for (const side of ["from", "to"] as const) {
      if (!MOVABLE.includes(c[side].name)) {
        throw userError(400, path(i, side, "name"), `${c[side].name} cannot be moved; name available, damaged, quality_control, safety_stock or other_unavailable`, "INVALID_NAME");
      }
    }
    if (c.from.locationId !== c.to.locationId) throw userError(400, path(i, "to", "locationId"), "Both sides of a move must be at the same location", "DIFFERENT_LOCATIONS");
    if (c.from.inventoryItemId !== c.to.inventoryItemId) throw userError(400, path(i, "to", "inventoryItemId"), "Both sides of a move must be the same inventory item", "DIFFERENT_INVENTORY_ITEMS");
    if (c.from.name === c.to.name) throw userError(400, path(i, "to", "name"), "A move must go from one quantity name to another", "SAME_QUANTITY_NAME");
  }
  const byVariant = await requireStocked(tx, orgId, input.changes.map((c) => c.from.inventoryItemId), ["input", "changes"]);
  for (const [i, c] of input.changes.entries()) {
    await requireStocked(tx, orgId, [c.from.inventoryItemId], path(i, "from", "inventoryItemId"));
    await requireLocation(tx, orgId, c.from.locationId, path(i, "from", "locationId"));
  }
  const levels = await lockLevels(tx, orgId, input.changes.map((c) => ({ variantId: c.from.inventoryItemId, locationId: c.from.locationId })), byVariant);
  // Compare both sides against the locked opening balances, before moving any units.
  for (const [i, change] of input.changes.entries()) {
    for (const side of ["from", "to"] as const) {
      const end = change[side];
      if (end.changeFromQuantity == null) continue;
      const level = levels.get(`${end.inventoryItemId}|${end.locationId}`)!;
      const current = quantityNamed(level, end.name as "available" | BucketName);
      if (current !== end.changeFromQuantity) {
        throw userError(409, path(i, side, "changeFromQuantity"), `Current quantity is ${current}, not ${end.changeFromQuantity}`, "CHANGE_FROM_QUANTITY_STALE");
      }
    }
  }
  const changes = [];
  for (const [i, c] of input.changes.entries()) {
    for (const [side, sign] of [["from", -1], ["to", 1]] as const) {
      const end = c[side];
      const delta = sign * c.quantity;
      // A level that sells past zero may hold a negative pool; a move never takes the pool under zero.
      // Units that orders hold (committed, reserved) are not available to move, even where the level sells past zero.
      const held = levels.get(`${end.inventoryItemId}|${end.locationId}`)!;
      if (end.name === "available" && delta < 0 && held.onHand - held.committed - held.reserved + delta < 0) {
        throw userError(409, path(i, side, "quantity"), "There is not that much available stock to move", "INVALID_QUANTITY_TOO_LOW");
      }
      const after = await move(tx, orgId, levels, {
        variantId: end.inventoryItemId, locationId: end.locationId, reason: input.reason, actor, referenceUri: input.referenceDocumentUri,
        ...(end.name === "available" ? { onHand: delta } : { bucket: { name: end.name as BucketName, delta } }),
        note: [input.referenceDocumentUri, end.ledgerDocumentUri].filter(Boolean).join(" ") || null, path: path(i, side, "quantity"),
      });
      changes.push({
        name: end.name, delta, inventoryItemId: end.inventoryItemId, locationId: end.locationId,
        quantityAfterChange: quantityNamed(after, end.name as "available" | BucketName), ledgerDocumentUri: end.ledgerDocumentUri ?? null,
      });
    }
  }
  await queueLevelEvents(tx, orgId, levels, input.changes.map((c) => `${c.from.inventoryItemId}|${c.from.locationId}`));
  return { inventoryAdjustmentGroup: { reason: input.reason, referenceDocumentUri: input.referenceDocumentUri ?? null, changes }, userErrors: [] };
}
