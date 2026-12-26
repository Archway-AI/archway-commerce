import { userError } from "../admin/input.ts";
import type { inventoryLevels } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { activationPlan, checkUpdateCount, deactivationAlerts } from "../inventory/activation.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseInventoryLevelGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { findInventoryItemByGid, findLocationByGid, inventoryItemNode, inventoryLevelNode } from "./queries.ts";

type Update = { locationId: string; activate: boolean };
type Args = { inventoryLevelId: string } | { inventoryItemId: string; inventoryItemUpdates: Update[] };
type Level = typeof inventoryLevels.$inferSelect;

export async function deactivationAlert(ctx: AdminGraphqlCtx, level: Level) {
  const reasons = await once(ctx, `deactivation-alerts:${level.variantId}`, () =>
    deactivationAlerts(ctx.db, ctx.orgId, level.variantId));
  return reasons.has(level.locationId) ? reasons.get(level.locationId) : "This location does not stock the item.";
}

const action = "cm.inventory.toggle_activation";
const allowedCodes = new Set([
  "GENERIC_ERROR", "CANNOT_DEACTIVATE_FROM_ONLY_LOCATION", "INCOMING_INVENTORY_AT_LOCATION", "COMMITTED_INVENTORY_AT_LOCATION",
  "RESERVED_INVENTORY_AT_LOCATION", "FAILED_TO_UNSTOCK_FROM_LOCATION", "INVENTORY_MANAGED_BY_3RD_PARTY", "LOCATION_NOT_FOUND",
  "INVENTORY_ITEM_NOT_FOUND", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

async function prepare(ctx: AdminGraphqlCtx, args: Args) {
  const graphqlDigest = paramsDigest(args);
  const prior = await findPriorGovRequest(ctx, action);
  if (prior) {
    if (prior.graphqlDigest !== graphqlDigest) throw userError(409, [], "Idempotency key already used with different parameters.", "GENERIC_ERROR");
    return prior;
  }
  const single = "inventoryLevelId" in args;
  const level = single ? parseInventoryLevelGid(args.inventoryLevelId) : null;
  if (single && !level) throw userError(400, ["inventoryLevelId"], "Invalid inventory level ID.", "GENERIC_ERROR");
  const item = await findInventoryItemByGid(ctx, single ? adminGid("InventoryItem", level!.itemLegacyId) : args.inventoryItemId);
  if (!item) throw userError(404, ["inventoryItemId"], "Inventory item not found.", "INVENTORY_ITEM_NOT_FOUND");
  const updates: Update[] = [];
  if (single) {
    updates.push({ locationId: level!.locationId, activate: false });
  } else {
    checkUpdateCount(args.inventoryItemUpdates.length);
    for (const [index, input] of args.inventoryItemUpdates.entries()) {
      const location = await findLocationByGid(ctx, input.locationId);
      if (!location) throw userError(404, ["inventoryItemUpdates", index, "locationId"], "Location not found.", "LOCATION_NOT_FOUND");
      updates.push({ locationId: location.id, activate: input.activate });
    }
  }
  const { expectedState } = await activationPlan(ctx.db, ctx.orgId, item.id, updates);
  return { body: { inventoryItemId: item.id, updates, expectedState }, graphqlDigest };
}

async function toggle(_parent: unknown, args: Args, ctx: AdminGraphqlCtx) {
  const single = "inventoryLevelId" in args;
  const field = [single ? "inventoryLevelId" : "inventoryItemUpdates"];
  const failure = (errors: GenericUserError[]) => ({
    userErrors: single ? errors.map(error => ({ ...error, field })) : errors,
  });
  try {
    const params = await prepare(ctx, args);
    const result = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode: "GENERIC_ERROR" });
    if (!result.ok) return failure(result.userErrors);
    ctx.memo.clear();
    if (single) return { userErrors: [] };
    const item = await findInventoryItemByGid(ctx, args.inventoryItemId);
    if (!item) return { userErrors: [] };
    const { inventoryLevels } = shownBody(result.result) as { inventoryLevels: Level[] };
    const nodes = [];
    for (const level of inventoryLevels) {
      const location = await findLocationByGid(ctx, adminGid("Location", level.locationId));
      if (location) nodes.push(inventoryLevelNode(ctx, level, item, location));
    }
    return { inventoryItem: inventoryItemNode(ctx, item), inventoryLevels: nodes, userErrors: [] };
  } catch (error) {
    const errors = mapWriteError(error, field, allowedCodes, "GENERIC_ERROR");
    if (!errors) throw error;
    return failure(errors);
  }
}

export const inventoryActivationMutationResolvers = {
  inventoryDeactivate: toggle,
  inventoryBulkToggleActivation: toggle,
};
