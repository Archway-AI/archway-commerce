import { and, eq, gte, inArray, or } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { fulfillmentHolds, fulfillmentOrders, orders } from "../db/schema.ts";
import { holdInput, releaseInput } from "../fulfillment/holds.ts";
import { shownBody } from "../governance/run.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { fulfillmentHoldNode, fulfillmentOrderNode } from "./queries.ts";

const HOLD_CODES = new Set([
  "FULFILLMENT_ORDER_NOT_FOUND", "TAKEN", "GREATER_THAN_ZERO", "FULFILLMENT_ORDER_HOLD_LIMIT_REACHED",
  "DUPLICATE_FULFILLMENT_HOLD_HANDLE", "INVALID_LINE_ITEM_QUANTITY", "FULFILLMENT_ORDER_NOT_SPLITTABLE",
  "DUPLICATED_FULFILLMENT_ORDER_LINE_ITEMS", "INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);
const RELEASE_CODES = new Set(["FULFILLMENT_ORDER_NOT_FOUND", "INVALID_ACCESS", "INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

type HoldArgs = {
  id: string;
  fulfillmentHold: {
    reason: string;
    reasonNotes?: string | null;
    notifyMerchant?: boolean | null;
    externalId?: string | null;
    handle?: string | null;
    fulfillmentOrderLineItems?: { id: string; quantity: number }[] | null;
  };
};
type ReleaseArgs = { id: string; holdIds?: string[] | null; externalId?: string | null };

async function targetOrder(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "FulfillmentOrder");
  if (!id) throw new UserError(400, "Expected a FulfillmentOrder ID", { field: "id" });
  const condition = id.kind === "uuid" ? eq(fulfillmentOrders.id, id.id) : eq(fulfillmentOrders.legacyId, id.legacyId);
  const since = ordersCutoff(ctx.credential);
  const [target] = await ctx.db.select({ order: orders, fulfillmentOrder: fulfillmentOrders }).from(fulfillmentOrders)
    .innerJoin(orders, and(eq(orders.orgId, fulfillmentOrders.orgId), eq(orders.id, fulfillmentOrders.orderId)))
    .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), condition, since ? gte(orders.createdAt, since) : undefined));
  if (!target) throw new UserError(404, "Fulfillment order not found", { field: "id", code: "FULFILLMENT_ORDER_NOT_FOUND" });
  return target;
}

async function payloadOrder(ctx: AdminGraphqlCtx, order: typeof orders.$inferSelect, id: string) {
  const [fo] = await ctx.db.select().from(fulfillmentOrders)
    .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), eq(fulfillmentOrders.id, id)));
  return fo ? fulfillmentOrderNode(ctx, order, { ...fo, id: adminGid("FulfillmentOrder", fo.legacyId), storedId: fo.id }) : null;
}

function holdBody(input: HoldArgs["fulfillmentHold"]) {
  if (input.notifyMerchant === true) throw new UserError(400, "Merchant notification is unsupported", { field: "notifyMerchant" });
  const lines = input.fulfillmentOrderLineItems;
  const body = {
    reason: input.reason,
    reasonNotes: input.reasonNotes,
    handle: input.handle || undefined,
    externalId: input.externalId,
    fulfillmentOrderLineItems: lines?.length ? lines.map((line, index) => {
      const id = parseTypedGid(line.id, "FulfillmentOrderLineItem");
      if (id?.kind !== "uuid") {
        throw new UserError(400, "Expected a FulfillmentOrderLineItem ID", { field: ["fulfillmentOrderLineItems", String(index), "id"] });
      }
      return { id: id.id, quantity: line.quantity };
    }) : undefined,
  };
  holdInput(body);
  return body;
}

async function releaseBody(ctx: AdminGraphqlCtx, foId: string, { holdIds, externalId }: ReleaseArgs) {
  const ids = holdIds?.map((gid, index) => {
    const id = parseTypedGid(gid, "FulfillmentHold");
    if (!id) throw new UserError(400, "Expected a FulfillmentHold ID", { field: ["holdIds", String(index)] });
    return id;
  });
  let matches: string[] | undefined;
  const input = {
    holdIds: ids?.map((id) => id.kind === "uuid" ? id.id : adminGid("FulfillmentHold", id.legacyId)),
    externalId,
  };
  releaseInput(input);
  if (ids?.length) {
    const legacy = ids.flatMap((id) => id.kind === "legacy" ? [id.legacyId] : []);
    const uuids = ids.flatMap((id) => id.kind === "uuid" ? [id.id] : []);
    const rows = await ctx.db.select({ id: fulfillmentHolds.id, legacyId: fulfillmentHolds.legacyId })
      .from(fulfillmentHolds).where(and(
        eq(fulfillmentHolds.orgId, ctx.orgId),
        eq(fulfillmentHolds.fulfillmentOrderId, foId),
        or(inArray(fulfillmentHolds.legacyId, legacy), inArray(fulfillmentHolds.id, uuids)),
      ));
    matches = ids.map((id, index) => {
      const row = rows.find((row) => id.kind === "uuid" ? row.id === id.id : row.legacyId === id.legacyId);
      if (!row) throw new UserError(404, "Fulfillment hold not found", { field: ["holdIds", String(index)] });
      return row.id;
    });
  }
  return { holdIds: matches ?? input.holdIds, externalId };
}

function holdErrors(errors: GenericUserError[]) {
  return {
    fulfillmentHold: null,
    fulfillmentOrder: null,
    remainingFulfillmentOrder: null,
    userErrors: errors.map((error) => error.field?.[0] === "id"
      ? error
      : { ...error, field: ["fulfillmentHold", ...(error.field ?? [])] }),
  };
}

export const fulfillmentHoldMutationResolvers = {
  fulfillmentOrderHold: async (_parent: unknown, args: HoldArgs, ctx: AdminGraphqlCtx) => {
    try {
      const body = holdBody(args.fulfillmentHold);
      const { order, fulfillmentOrder: fo } = await targetOrder(ctx, args.id);
      const ran = await runGoverned(ctx, "cm.fulfillment_order.hold", { id: fo.id, body }, { allowedCodes: HOLD_CODES });
      if (!ran.ok) return holdErrors(ran.userErrors);
      const result = shownBody(ran.result) as { fulfillmentHold: { id: string } };
      ctx.memo.clear();
      const [fulfillmentOrder, [hold]] = await Promise.all([
        payloadOrder(ctx, order, fo.id),
        ctx.db.select().from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, ctx.orgId), eq(fulfillmentHolds.id, result.fulfillmentHold.id))),
      ]);
      return {
        fulfillmentOrder,
        fulfillmentHold: hold ? fulfillmentHoldNode(hold) : null,
        remainingFulfillmentOrder: null,
        userErrors: [],
      };
    } catch (error) {
      const errors = mapWriteError(error, [], HOLD_CODES);
      if (errors) return holdErrors(errors);
      throw error;
    }
  },
  fulfillmentOrderReleaseHold: async (_parent: unknown, args: ReleaseArgs, ctx: AdminGraphqlCtx) => {
    try {
      const { order, fulfillmentOrder: fo } = await targetOrder(ctx, args.id);
      const body = await releaseBody(ctx, fo.id, args);
      const ran = await runGoverned(ctx, "cm.fulfillment_order.release_hold", { id: fo.id, body }, { field: ["id"], allowedCodes: RELEASE_CODES });
      if (!ran.ok) return { fulfillmentOrder: null, userErrors: ran.userErrors };
      ctx.memo.clear();
      return { fulfillmentOrder: await payloadOrder(ctx, order, fo.id), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, ["id"], RELEASE_CODES);
      if (errors) return { fulfillmentOrder: null, userErrors: errors };
      throw error;
    }
  },
};
