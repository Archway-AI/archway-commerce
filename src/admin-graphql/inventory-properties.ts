import { eq, sql } from "drizzle-orm";
import { inventoryAdjustments as changes, inventoryLevels as levels, inventoryReservations } from "../db/schema.ts";
import { BUCKET_NAMES, BUCKETS, quantityNamed } from "../inventory/ledger.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";

const components = ["available", "committed", "reserved", ...BUCKET_NAMES];
const quantities = ["on_hand", ...components, "incoming"];

export function levelQuantity(level: typeof levels.$inferSelect, name: string) {
  if (name === "committed" || name === "reserved") return level[name];
  if (name === "available" || name === "incoming" || name === "on_hand") return quantityNamed(level, name);
  const bucket = BUCKET_NAMES.find((k) => k === name);
  return bucket ? quantityNamed(level, bucket) : 0;
}

// Only the usage flag needs history. A bucket that has since been emptied is still in use.
function usedNames(ctx: AdminGraphqlCtx) {
  return once(ctx, "inventory-quantity-usage", async () => {
    const used = new Set<string>();
    const [current] = await ctx.db.select({
      tracked: sql<boolean>`count(*) > 0`,
      committed: sql<boolean>`bool_or(${levels.committed} <> 0)`,
      reserved: sql<boolean>`bool_or(${levels.reserved} <> 0)`,
      incoming: sql<boolean>`bool_or(${levels.incoming} <> 0)`,
      buckets: sql<boolean[]>`array[${sql.join(BUCKET_NAMES.map((name) => sql`bool_or(${levels[BUCKETS[name].prop]} <> 0)`), sql`, `)}]`,
    }).from(levels).where(eq(levels.orgId, ctx.orgId));
    const [history] = await ctx.db.select({
      committed: sql<boolean>`bool_or(${changes.committedDelta} <> 0)`,
      incoming: sql<boolean>`bool_or(${changes.incomingDelta} <> 0)`,
      buckets: sql<string[]>`array_remove(array_agg(distinct ${changes.unavailableName}), null)`,
    }).from(changes).where(eq(changes.orgId, ctx.orgId));
    if (current.tracked) used.add("on_hand").add("available");
    if (current.committed || history.committed) used.add("committed");
    if (current.incoming || history.incoming) used.add("incoming");
    if (current.reserved || (await ctx.db.select({ id: inventoryReservations.id }).from(inventoryReservations)
      .where(eq(inventoryReservations.orgId, ctx.orgId)).limit(1)).length) used.add("reserved");
    BUCKET_NAMES.forEach((name, i) => {
      if (current.buckets[i] || history.buckets?.includes(name)) used.add(name);
    });
    return used;
  });
}

export function inventoryProperties(ctx: AdminGraphqlCtx) {
  return {
    quantityNames: quantities.map((name) => ({
      name,
      displayName: name[0].toUpperCase() + name.slice(1).replaceAll("_", " "),
      belongsTo: components.includes(name) ? ["on_hand"] : [],
      comprises: name === "on_hand" ? components : [],
      isInUse: async () => (await usedNames(ctx)).has(name),
    })),
  };
}
