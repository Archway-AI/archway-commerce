// Keeps a variant of a LOCAL dev server's test shop in stock, so it does not sell out after a few runs. The top-up is a ledger movement
// (src/inventory/ledger.ts), as every change to a level is: setting on_hand directly broke check-invariants (on_hand_equals_ledger).
import { and, eq } from "drizzle-orm";
import { withTx, type Db } from "../../src/db/client.ts";
import { inventoryLevels } from "../../src/db/schema.ts";
import { lockLevels, move } from "../../src/inventory/ledger.ts";

/** Raises every level of the variant that is below `stock` to `stock`, one ledger row each (reason correction). Never lowers stock. */
export async function keepInStock(db: Db, orgId: string, variantId: string, stock = 1000, note = "dev server keeps its test shop in stock") {
  await withTx(db, async (tx) => {
    const places = (await tx.select({ locationId: inventoryLevels.locationId }).from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId)))).map((l) => ({ variantId, locationId: l.locationId, create: false }));
    const levels = await lockLevels(tx, orgId, places, new Map());
    for (const level of [...levels.values()]) {
      if (level.onHand < stock) await move(tx, orgId, levels, { variantId, locationId: level.locationId, reason: "correction", onHand: stock - level.onHand, note });
    }
  }, { orgId });
}
