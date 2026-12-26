import { and, asc, desc, eq, gte } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { fulfillments, orderLines, orders, products, returnLines, returns, shops } from "../db/schema.ts";
import { inboundGid, iso } from "../format.ts";
import { shownBody } from "../governance/run.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { orderLineColumns } from "../orders/state.ts";
import { evaluateOrderReturnEligibility, loadReturnPolicy } from "../returns/policy.ts";
import { allReasonDefinitions, reasonDefinitionOf, reasonOfDefinitionId } from "../returns/reasons.ts";
import {
  checkedRequestPlan, parseRequestBody, returnClaims, returnName, shippedReturnLines,
  type OrderRow, type ReturnLineRow, type ReturnRow,
} from "../returns/store.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, derivedLegacyId, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { emptyConnection, paginate, type Connection, type PageArgs } from "./paging.ts";
import { findOrderByGid, loadFulfillmentNode, orderNode } from "./queries.ts";
import { evalSearch, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";
import { shipmentLocationScope } from "./shipment-scopes.ts";

type SearchPage = PageArgs & { query?: string | null };
type ReasonArgs = SearchPage & { ids?: string[] | null; handles?: string[] | null; sortKey?: "ID" | "HANDLE" | "NAME" | null };

function reasonDefinitions(args: ReasonArgs) {
  const ids = args.ids && new Set(args.ids.map(inboundGid));
  const handles = args.handles && new Set(args.handles);
  const query = parseSearchQuery(args.query);
  const rows = allReasonDefinitions().filter((r) => (!ids || ids.has(r.id)) && (!handles || handles.has(r.handle))
    && evalSearch(query, r, (item, field, op, value, prefix) => {
      if (op === "=" && (field === "handle" || field === "name" || field === "id")) return matchText(item[field], value, prefix, field !== "name");
      throw new GraphQLError("Unsupported return reason search filter", { extensions: { code: "BAD_USER_INPUT" } });
    }, (item, value, prefix) => matchText(item.name, value, prefix) || matchText(item.handle, value, prefix)));
  const key = args.sortKey === "NAME" ? "name" : args.sortKey === "HANDLE" ? "handle" : "id";
  rows.sort((a, b) => a[key].localeCompare(b[key]));
  return paginate("ReturnReasonDefinition", rows, (r) => r.id, args);
}

async function visibleReturn(ctx: AdminGraphqlCtx, gid: string) {
  const id = parseTypedGid(gid, "Return");
  if (!id) return null;
  const since = ordersCutoff(ctx.credential);
  const [row] = await ctx.db.select({ ret: returns, order: orders }).from(returns)
    .innerJoin(orders, and(eq(orders.orgId, returns.orgId), eq(orders.id, returns.orderId)))
    .where(and(eq(returns.orgId, ctx.orgId), id.kind === "legacy" ? eq(returns.legacyId, id.legacyId) : eq(returns.id, id.id),
      since ? gte(orders.createdAt, since) : undefined));
  return row ?? null;
}

function lineNode(ret: ReturnRow, line: ReturnLineRow) {
  return {
    __typename: "ReturnLineItem",
    id: adminGid("ReturnLineItem", line.id),
    createdAt: iso(ret.createdAt),
    quantity: line.quantity,
    customerNote: line.customerNote,
    returnReasonNote: line.customerNote ?? "",
    returnReasonDefinition: reasonDefinitionOf(line.reason),
    processedQuantity: line.receivedQuantity,
    unprocessedQuantity: line.quantity - line.receivedQuantity,
    processableQuantity: ret.status === "open" ? line.quantity - line.receivedQuantity : 0,
  };
}

function returnNode(ctx: AdminGraphqlCtx, order: OrderRow, ret: ReturnRow) {
  const lines = () => once(ctx, `return-lines:${ret.id}`, () => ctx.db.select().from(returnLines)
    .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.returnId, ret.id))).orderBy(asc(returnLines.id)));
  return {
    __typename: "Return",
    id: adminGid("Return", ret.legacyId),
    name: returnName(order, ret),
    order: () => orderNode(ctx, order),
    status: ret.status.toUpperCase(),
    createdAt: iso(ret.createdAt),
    closedAt: ret.closedAt && iso(ret.closedAt),
    requestApprovedAt: ret.approvedAt && iso(ret.approvedAt),
    decline: ret.declineReason && { reason: ret.declineReason.toUpperCase(), note: ret.declineNote },
    totalQuantity: async () => (await lines()).reduce((sum, l) => sum + l.quantity, 0),
    returnLineItems: async (args: PageArgs & { processingStatus?: "PROCESSED" | "PROCESSABLE" | null }) => {
      const rows = (await lines()).map((line) => lineNode(ret, line))
        .filter((line) => !args.processingStatus || (args.processingStatus === "PROCESSED" ? line.processedQuantity : line.processableQuantity) > 0);
      return paginate("ReturnLineItem", rows, (line) => line.id, args);
    },
  };
}

export function returnOrderResolvers(ctx: AdminGraphqlCtx, order: OrderRow) {
  return {
    returns: async (args: SearchPage): Promise<Connection<unknown>> => {
      const since = ordersCutoff(ctx.credential);
      if (since && order.createdAt < since) return emptyConnection();
      const query = parseSearchQuery(args.query);
      const rows = await once(ctx, `order-returns:${order.id}`, () => ctx.db.select().from(returns)
        .where(and(eq(returns.orgId, ctx.orgId), eq(returns.orderId, order.id))).orderBy(asc(returns.createdAt), asc(returns.id)));
      const filtered = rows.filter((row) => evalSearch(query, row, (item, field, op, value, prefix) => {
        if (field === "id") return matchId(item.legacyId, item.id, value, "Return", op);
        if (field === "created_at") return matchDate(item.createdAt, op, value);
        if (field === "status" && op === "=") return matchText(item.status, value, prefix, true);
        if (field === "name" && op === "=") return matchText(returnName(order, item), value, prefix);
        throw new GraphQLError("Unsupported return search filter", { extensions: { code: "BAD_USER_INPUT" } });
      }, (item, value, prefix) => matchText(returnName(order, item), value, prefix)));
      return paginate("Return", filtered, (row) => row.id, args, (row) => returnNode(ctx, order, row));
    },
  };
}

type Shipment = { id: string; createdAt: Date; lines: { orderLineId: string; quantity: number }[] };

function returnable(ctx: AdminGraphqlCtx, order: OrderRow) {
  return once(ctx, `returnable:${order.id}`, async () => {
    if (await fenceRefusal(ctx.db, order, "return")) return [];
    const location = ctx.credential.app?.scopes.has("read_orders") ? undefined : shipmentLocationScope(ctx, fulfillments.locationId);
    const [shipments, policy, { claimed }, rows, visible] = await Promise.all([
      shippedReturnLines(ctx.db, ctx.orgId, order.id),
      loadReturnPolicy(ctx.db, ctx.orgId),
      returnClaims(ctx.db, ctx.orgId, order.id),
      ctx.db.select({ line: orderLineColumns, isFinalSale: products.isFinalSale, tags: products.tags })
        .from(orderLines).leftJoin(products, and(eq(products.orgId, orderLines.orgId), eq(products.id, orderLines.productId)))
        .where(and(eq(orderLines.orgId, ctx.orgId), eq(orderLines.orderId, order.id))),
      location ? ctx.db.select({ id: fulfillments.id }).from(fulfillments)
        .where(and(eq(fulfillments.orgId, ctx.orgId), eq(fulfillments.orderId, order.id), eq(fulfillments.status, "success"), location)) : null,
    ]);
    // Resolve split shipments across the whole order before restricting which locations this app can see.
    const visibleIds = visible && new Set(visible.map(row => row.id));
    const productsById = new Map<string, { isFinalSale: boolean; tags: string[] }>();
    const lines = [];
    for (const { line, isFinalSale, tags } of rows) {
      const shipped = shipments.get(line.id);
      if (!shipped || (visibleIds && !visibleIds.has(shipped.fulfillmentId))) continue;
      if (line.taxRecoveryState === "pending" || line.taxRecoveryState === "review") continue;
      if (line.productId && isFinalSale !== null) productsById.set(line.productId, { isFinalSale, tags: tags ?? [] });
      lines.push({ ...line, editedQuantity: Math.min(line.editedQuantity ?? line.quantity, shipped.quantity) });
    }
    const [latest] = await ctx.db.select({ at: fulfillments.createdAt }).from(fulfillments)
      .where(and(eq(fulfillments.orgId, ctx.orgId), eq(fulfillments.orderId, order.id), eq(fulfillments.status, "success")))
      .orderBy(desc(fulfillments.createdAt)).limit(1);
    const eligibility = evaluateOrderReturnEligibility({
      order, policy, lines, productsById, latestFulfilledAt: latest?.at ?? null,
      returnedByLineId: new Map(Array.from(claimed, ([id, claim]) => [id, claim.used])),
    });
    const allowed = new Map(eligibility.lines.filter((line) => line.returnable).map((line) => [line.orderLineId, line.remainingQuantity]));
    const groups = new Map<string, Shipment>();
    for (const row of shipments.values()) {
      if (!row) continue;
      const quantity = allowed.get(row.orderLineId);
      if (!quantity) continue;
      let group = groups.get(row.fulfillmentId);
      if (!group) {
        group = { id: row.fulfillmentId, createdAt: row.createdAt, lines: [] };
        groups.set(row.fulfillmentId, group);
      }
      group.lines.push({ orderLineId: row.orderLineId, quantity });
    }
    return [...groups.values()];
  });
}

function shipmentNode(ctx: AdminGraphqlCtx, order: OrderRow, shipment: Shipment) {
  const fulfillment = () => loadFulfillmentNode(ctx, order, shipment.id);
  return {
    __typename: "ReturnableFulfillment",
    id: adminGid("ReturnableFulfillment", shipment.id),
    createdAt: iso(shipment.createdAt),
    fulfillment,
    returnableFulfillmentLineItems: async (args: PageArgs) => {
      const source = await fulfillment();
      return paginate("ReturnableFulfillmentLineItem", shipment.lines, (item) => item.orderLineId, args, (item) => ({
        quantity: item.quantity,
        fulfillmentLineItem: () => source?.fulfillmentLineByOrderLine(item.orderLineId),
      }));
    },
  };
}

// Each shop has one effective profile from its creation, even before a merchant edits it.
function defaultProfile(ctx: AdminGraphqlCtx) {
  return once(ctx, "return-policy-profile", async () => {
    const [shop] = await ctx.db.select({ createdAt: shops.createdAt }).from(shops).where(eq(shops.orgId, ctx.orgId));
    if (!shop) return null;
    const policy = await loadReturnPolicy(ctx.db, ctx.orgId);
    return {
      __typename: "ReturnPolicyProfile",
      id: adminGid("ReturnPolicyProfile", derivedLegacyId(ctx.orgId)),
      name: null,
      default: true,
      createdAt: iso(shop.createdAt),
      updatedAt: policy.updatedAt && iso(policy.updatedAt),
      returnRules: {
        canAcceptReturns: policy.returnWindowDays > 0,
        returnWindowDays: policy.returnWindowDays,
        extendWindowToBusinessDay: false,
      },
    };
  });
}

export const returnQueryResolvers = {
  returnPolicyProfile: async (_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => {
    const profile = await defaultProfile(ctx);
    return profile?.id === inboundGid(args.id) ? profile : null;
  },
  returnPolicyProfiles: async (_: unknown, args: PageArgs & { default?: boolean | null }, ctx: AdminGraphqlCtx) => {
    const profile = args.default === false ? null : await defaultProfile(ctx);
    return paginate("ReturnPolicyProfile", profile ? [profile] : [], (row) => row.id, args);
  },
  return: async (_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => {
    const result = await visibleReturn(ctx, args.id);
    return result ? returnNode(ctx, result.order, result.ret) : null;
  },
  returnReasonDefinitions: (_: unknown, args: ReasonArgs) => reasonDefinitions(args),
  returnableFulfillments: async (_: unknown, args: PageArgs & { orderId: string }, ctx: AdminGraphqlCtx) => {
    const order = await findOrderByGid(ctx, args.orderId);
    if (!order) return emptyConnection();
    return paginate("ReturnableFulfillment", await returnable(ctx, order), (row) => row.id, args, (row) => shipmentNode(ctx, order, row));
  },
  returnableFulfillment: async (_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => {
    const id = parseTypedGid(args.id, "ReturnableFulfillment");
    if (id?.kind !== "uuid") return null;
    const [f] = await ctx.db.select({ orderId: fulfillments.orderId }).from(fulfillments)
      .where(and(eq(fulfillments.orgId, ctx.orgId), eq(fulfillments.id, id.id)));
    if (!f) return null;
    const order = await findOrderByGid(ctx, adminGid("Order", f.orderId));
    if (!order) return null;
    const shipment = (await returnable(ctx, order)).find((s) => s.id === id.id);
    return shipment ? shipmentNode(ctx, order, shipment) : null;
  },
};

export async function resolveReturnNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseAdminGid(rawId);
  switch (id?.type) {
    case "Return": return returnQueryResolvers.return(null, { id: rawId }, ctx);
    case "ReturnableFulfillment": return returnQueryResolvers.returnableFulfillment(null, { id: rawId }, ctx);
    case "ReturnPolicyProfile": return returnQueryResolvers.returnPolicyProfile(null, { id: rawId }, ctx);
    case "ReturnLineItem": {
      const lineId = parseTypedGid(rawId, "ReturnLineItem");
      if (lineId?.kind !== "uuid") return null;
      const since = ordersCutoff(ctx.credential);
      const [row] = await ctx.db.select({ line: returnLines, ret: returns }).from(returnLines)
        .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
        .innerJoin(orders, and(eq(orders.orgId, returns.orgId), eq(orders.id, returns.orderId)))
        .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.id, lineId.id), since ? gte(orders.createdAt, since) : undefined));
      return row ? lineNode(row.ret, row.line) : null;
    }
    default: return null;
  }
}

type LineInput = {
  fulfillmentLineItemId: string;
  quantity: number;
  returnReasonDefinitionId?: string | null;
  customerNote?: string | null;
  returnReasonNote?: string | null;
  restockingFee?: { percentage: number } | null;
};
type StartInput = {
  orderId: string;
  returnLineItems: LineInput[];
  requestedAt?: string | null;
  returnShippingFee?: { amount: { amount: string; currencyCode: string } } | null;
};
type DecisionInput = { id: string; notifyCustomer?: boolean | null; declineReason?: string; declineNote?: string | null };

async function returnPlan(ctx: AdminGraphqlCtx, action: Action, input: StartInput) {
  const order = await findOrderByGid(ctx, input.orderId);
  if (!order) throw new UserError(404, "Order not found", { field: "orderId", code: "NOT_FOUND" });
  // Another shipment may have split the line since the original request. Recover only the
  // caller's shipment identities so governance can compare the freshly parsed input on retry.
  const prior = await findPriorGovRequest(ctx, action);
  const recorded = prior ? checkedRequestPlan(prior.plan) : null;
  const shipments = recorded?.orderId === order.id
    ? recorded.lines
    : (await shippedReturnLines(ctx.db, ctx.orgId, order.id)).values();
  const byGid = new Map<string, { fulfillmentId: string; orderLineId: string }>();
  for (const row of shipments) {
    if (!row?.fulfillmentId) continue;
    const id = adminGid("FulfillmentLineItem", derivedLegacyId(`${row.fulfillmentId}:${row.orderLineId}`));
    if (byGid.has(id)) throw new UserError(409, "Ambiguous fulfillment line", { field: "returnLineItems" });
    byGid.set(id, { fulfillmentId: row.fulfillmentId, orderLineId: row.orderLineId });
  }
  const returnLineItems = input.returnLineItems.map((line, i) => {
    const row = byGid.get(inboundGid(line.fulfillmentLineItemId));
    if (!row) throw new UserError(404, "Expected a unique successful fulfillment line on this order", {
      field: `returnLineItems[${i}].fulfillmentLineItemId`, code: "NOT_FOUND",
    });
    const id = line.returnReasonDefinitionId;
    const reason = id == null ? "unknown" : reasonOfDefinitionId(id);
    if (!reason || (id != null && reasonDefinitionOf(reason)?.id !== inboundGid(id))) {
      throw new UserError(400, "Unknown return reason definition", { field: `returnLineItems[${i}].returnReasonDefinitionId` });
    }
    return { ...line, lineItemId: row.orderLineId, returnReason: reason, fulfillmentId: row.fulfillmentId };
  });
  const plan = parseRequestBody(order.id, { ...input, returnLineItems }, { source: "admin" });
  for (const [i, line] of plan.lines.entries()) line.fulfillmentId = returnLineItems[i].fulfillmentId;
  return plan;
}

const codes = new Set(["INVALID", "NOT_FOUND", "INVALID_STATE", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
type Action = "cm.return.request" | "cm.return.create" | "cm.return.approve" | "cm.return.decline" | "cm.return.close";

async function changeReturn(ctx: AdminGraphqlCtx, action: Action, input: StartInput | DecisionInput) {
  const field = [action === "cm.return.close" ? "id" : action === "cm.return.create" ? "returnInput" : "input"];
  const refused = (errors: GenericUserError[]) => ({
    return: null,
    userErrors: errors.map((error) => {
      if (!error.field || error.field[0] === field[0] || action === "cm.return.close") return error;
      const path = error.field.map((part) => {
        if (part === "lineItemId") return "fulfillmentLineItemId";
        if (part === "customerNote" && action === "cm.return.create") return "returnReasonNote";
        return part;
      });
      return { ...error, field: [...field, ...path] };
    }),
  });
  try {
    let params;
    if ("orderId" in input) {
      params = { plan: await returnPlan(ctx, action, input) };
    } else {
      if (input.notifyCustomer) throw new UserError(400, "Customer notification is unavailable", { field: "notifyCustomer" });
      const target = await visibleReturn(ctx, input.id);
      if (!target) throw new UserError(404, "Return not found", { field: "id", code: "NOT_FOUND" });
      params = action === "cm.return.decline"
        ? { id: target.ret.id, declineReason: input.declineReason?.toLowerCase(), declineNote: input.declineNote ?? null }
        : { id: target.ret.id };
    }
    const ran = await runGoverned(ctx, action, params, { field, allowedCodes: codes });
    if (!ran.ok) return refused(ran.userErrors);
    const saved = shownBody(ran.result) as { return: { id: string } };
    ctx.memo.clear();
    const target = await visibleReturn(ctx, adminGid("Return", saved.return.id));
    return { return: target && returnNode(ctx, target.order, target.ret), userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field, codes);
    if (!userErrors) throw error;
    return refused(userErrors);
  }
}

export const returnMutationResolvers = {
  returnRequest: (_: unknown, args: { input: StartInput }, ctx: AdminGraphqlCtx) => changeReturn(ctx, "cm.return.request", args.input),
  returnCreate: (_: unknown, args: { returnInput: StartInput }, ctx: AdminGraphqlCtx) => changeReturn(ctx, "cm.return.create", args.returnInput),
  returnApproveRequest: (_: unknown, args: { input: DecisionInput }, ctx: AdminGraphqlCtx) => changeReturn(ctx, "cm.return.approve", args.input),
  returnDeclineRequest: (_: unknown, args: { input: DecisionInput }, ctx: AdminGraphqlCtx) => changeReturn(ctx, "cm.return.decline", args.input),
  returnClose: (_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => changeReturn(ctx, "cm.return.close", args),
};
