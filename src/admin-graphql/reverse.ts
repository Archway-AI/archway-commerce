import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { ordersCutoff } from "../apps/guard.ts";
import { orders, returnDispositions, returnLines, returns } from "../db/schema.ts";
import { iso } from "../format.ts";
import { dispositionsOf, type Disposition } from "../returns/reverse.ts";
import type { OrderRow, ReturnLineRow, ReturnRow } from "../returns/store.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, isUuid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { findLocationByGid, loadFulfillmentNode, locationNode, orderNode, resolveNodeById } from "./queries.ts";
import { visibleShipmentIds, type ReturnContext } from "./returns.ts";

export function returnLinesOf(ctx: AdminGraphqlCtx, returnId: string) {
  return once(ctx, `return-lines:${returnId}`, () => ctx.db.select().from(returnLines)
    .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.returnId, returnId))).orderBy(asc(returnLines.id)));
}

function historyOf(ctx: AdminGraphqlCtx, returnId: string) {
  return once(ctx, `reverse-dispositions:${returnId}`, () => dispositionsOf(ctx.db, ctx.orgId, returnId));
}

function dispositionNode(ctx: AdminGraphqlCtx, d: Disposition) {
  return {
    __typename: "ReverseFulfillmentOrderDisposition",
    id: adminGid("ReverseFulfillmentOrderDisposition", d.id),
    createdAt: d.createdAt,
    quantity: d.quantity,
    type: d.dispositionType,
    location: async () => {
      if (!d.locationId) return null;
      const location = await findLocationByGid(ctx, adminGid("Location", d.locationId));
      return location ? locationNode(ctx, location) : null;
    },
  };
}

function lineNode(ctx: AdminGraphqlCtx, order: OrderRow, createdAt: string, line: ReturnLineRow, history: Disposition[]) {
  return {
    __typename: "ReverseFulfillmentOrderLineItem",
    id: adminGid("ReverseFulfillmentOrderLineItem", line.id),
    createdAt,
    totalQuantity: line.quantity,
    dispositions: () => history.map(d => dispositionNode(ctx, d)),
    fulfillmentLineItem: async () => {
      const visible = await visibleShipmentIds(ctx, order);
      if (!line.fulfillmentId || (visible && !visible.has(line.fulfillmentId))) return null;
      return (await loadFulfillmentNode(ctx, order, line.fulfillmentId))?.fulfillmentLineByOrderLine(line.orderLineId);
    },
  };
}

// A shipment's first immutable return line names its reverse order. No shipment or
// approval means no reverse order, even if a legacy return has received units.
async function reverseGroups(ctx: ReturnContext, order: OrderRow, ret: ReturnRow) {
  if (!ret.approvedAt) return [];
  const createdAt = iso(ret.approvedAt);
  const receipt = ctx.returnReceipt?.row.id === ret.id ? ctx.returnReceipt : undefined;
  const lines = (await returnLinesOf(ctx, ret.id)).filter(line => line.fulfillmentId);
  if (!lines.length) return [];
  // Older transition receipts carry a timestamp but no saved disposition list.
  const rows = receipt?.dispositions ?? await historyOf(ctx, ret.id);
  const history = receipt && !receipt.dispositions ? rows.filter(d => Date.parse(d.createdAt) <= receipt.asOf.getTime()) : rows;
  const byLine = Map.groupBy(history, d => d.returnLineItemId);
  const complete = (line: ReturnLineRow) => {
    // The counter includes stock returned before disposition history was recorded.
    const restocked = receipt?.restocked.get(line.id) ?? line.restockedQuantity;
    const other = (byLine.get(line.id) ?? []).reduce((n, d) => n + (d.dispositionType === "RESTOCKED" ? 0 : d.quantity), 0);
    return restocked + other >= line.quantity;
  };
  return Array.from(Map.groupBy(lines, line => line.fulfillmentId).values(), group => ({
    __typename: "ReverseFulfillmentOrder",
    id: adminGid("ReverseFulfillmentOrder", group[0].id),
    createdAt,
    order: () => orderNode(ctx, order),
    status: ret.status === "canceled" ? "CANCELED" : ret.status === "closed" || group.every(complete) ? "CLOSED" : "OPEN",
    thirdPartyConfirmation: null,
    lineItems: (args: PageArgs) => paginate("ReverseFulfillmentOrderLineItem", group, line => line.id, args,
      line => lineNode(ctx, order, createdAt, line, byLine.get(line.id) ?? [])),
  }));
}

export function reverseOrders(ctx: ReturnContext, order: OrderRow, ret: ReturnRow) {
  return async (args: PageArgs) => paginate("ReverseFulfillmentOrder", await reverseGroups(ctx, order, ret), group => group.id, args);
}

export async function reverseLinesForReceipt(ctx: AdminGraphqlCtx, order: OrderRow, ret: ReturnRow, ids: readonly string[], dispositions: readonly Disposition[]) {
  if (!ret.approvedAt) return [];
  const createdAt = iso(ret.approvedAt);
  const byLine = Map.groupBy(dispositions, d => d.returnLineItemId);
  const lines = new Map((await returnLinesOf(ctx, ret.id)).map(line => [line.id, line]));
  return ids.flatMap(id => {
    const line = lines.get(id);
    return line?.fulfillmentId ? [lineNode(ctx, order, createdAt, line, byLine.get(id) ?? [])] : [];
  });
}

export function reverseFulfillmentOrder(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
  return resolveNodeById(ctx, args.id, "ReverseFulfillmentOrder");
}

type ReverseType = "ReverseFulfillmentOrder" | "ReverseFulfillmentOrderLineItem" | "ReverseFulfillmentOrderDisposition";

export async function resolveReverseNode(ctx: AdminGraphqlCtx, type: ReverseType, id: string) {
  if (!isUuid(id)) return null;
  const since = ordersCutoff(ctx.credential);
  const target = type === "ReverseFulfillmentOrderDisposition"
    ? inArray(returnLines.id, ctx.db.select({ id: returnDispositions.returnLineItemId }).from(returnDispositions)
      .where(and(eq(returnDispositions.orgId, ctx.orgId), eq(returnDispositions.id, id))))
    : eq(returnLines.id, id);
  const [row] = await ctx.db.select({ order: orders, ret: returns, line: returnLines }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .innerJoin(orders, and(eq(orders.orgId, returns.orgId), eq(orders.id, returns.orderId)))
    .where(and(eq(returnLines.orgId, ctx.orgId), target, isNotNull(returnLines.fulfillmentId), since ? gte(orders.createdAt, since) : undefined));
  if (!row?.ret.approvedAt) return null;
  if (type === "ReverseFulfillmentOrder") {
    const groups = await reverseGroups(ctx, row.order, row.ret);
    return groups.find(group => group.id === adminGid(type, id)) ?? null;
  }
  const history = await historyOf(ctx, row.ret.id);
  if (type === "ReverseFulfillmentOrderLineItem") {
    return lineNode(ctx, row.order, iso(row.ret.approvedAt), row.line, history.filter(d => d.returnLineItemId === id));
  }
  const disposition = history.find(d => d.id === id);
  return disposition ? dispositionNode(ctx, disposition) : null;
}
