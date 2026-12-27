import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { ordersCutoff } from "../apps/guard.ts";
import { orders, returnDispositions, returnLines, returns, reverseDeliveries, reverseDeliveryLines } from "../db/schema.ts";
import { iso } from "../format.ts";
import { deliveriesOf, type Delivery } from "../returns/delivery.ts";
import { deliveriesAtReceipt } from "../returns/history.ts";
import { computeRestockingFee } from "../returns/policy.ts";
import { dispositionComplete, dispositionsOf, type Disposition } from "../returns/reverse.ts";
import type { OrderRow, ReturnLineRow, ReturnRow } from "../returns/store.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, isUuid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { findLocationByGid, loadFulfillmentNode, locationNode, orderNode, resolveNodeById } from "./queries.ts";
import { visibleShipmentIds, type ReturnContext } from "./returns.ts";

export function returnLinesOf(ctx: ReturnContext, returnId: string) {
  return once(ctx, `return-lines:${returnId}`, async () => {
    const lines = await ctx.db.select().from(returnLines)
      .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.returnId, returnId))).orderBy(asc(returnLines.id));
    const receipt = ctx.returnReceipt;
    const snapshot = receipt?.row.id === returnId ? receipt : receipt?.related?.find(item => item.id === returnId);
    if (!snapshot) return lines;
    const saved = new Map(snapshot.lines.map(item => [item.id, item]));
    return lines.map(line => {
      const item = saved.get(line.id);
      if (!item) return { ...line, quantity: 0 };
      // Processing receipts from before edits kept the received counts only.
      const fee = item.restockingFee;
      const restockingFeeMinor = fee !== undefined ? BigInt(fee?.amountMinor ?? 0)
        : line.originalCreditMinor === null ? line.restockingFeeMinor
        : computeRestockingFee(line.originalCreditMinor, Number(line.restockingFeePercent));
      return {
        ...line, quantity: item.quantity ?? line.originalQuantity ?? line.quantity,
        receivedQuantity: item.processedQuantity, restockedQuantity: item.restockedQuantity,
        restockingFeeMinor, restockingFeePercent: fee ? String(fee.percentage) : line.restockingFeePercent,
      };
    });
  });
}

function historyOf(ctx: ReturnContext, returnId: string) {
  const ids = ctx.returnReceipt?.related?.find(row => row.id === returnId)?.inspectionIds;
  return once(ctx, `reverse-dispositions:${returnId}`, () => dispositionsOf(ctx.db, ctx.orgId, returnId, ids));
}

function shipmentLines(ctx: ReturnContext, ret: ReturnRow) {
  return once(ctx, `reverse-lines:${ret.id}`, async () => {
    const receipt = ctx.returnReceipt?.row.id === ret.id ? ctx.returnReceipt : undefined;
    const lines = (await returnLinesOf(ctx, ret.id)).filter(line => line.fulfillmentId);
    // Older transition receipts carry a timestamp but no saved disposition list.
    const rows = receipt?.dispositions ?? await historyOf(ctx, ret.id);
    const history = receipt && !receipt.dispositions ? rows.filter(d => Date.parse(d.createdAt) <= receipt.asOf.getTime()) : rows;
    return {
      lines, byId: new Map(lines.map(line => [line.id, line])),
      byLine: Map.groupBy(history, d => d.returnLineItemId), byPackageLine: Map.groupBy(history, d => d.deliveryLineId),
    };
  });
}

function returnDeliveries(ctx: ReturnContext, ret: ReturnRow) {
  return once(ctx, `reverse-deliveries:${ret.id}`, async () => {
    // Receipts predating the delivery table cannot contain a shipment.
    const related = ctx.returnReceipt?.related?.find(row => row.id === ret.id);
    const deliveries = ctx.returnReceipt?.row.id === ret.id
      ? ctx.returnReceipt.deliveries ?? []
      : related?.packages ? await deliveriesAtReceipt(ctx.db, ctx.orgId, related) : await deliveriesOf(ctx.db, ctx.orgId, ret.id);
    // A removal trims the tail of the return line. Intersect each package with
    // the quantity at the receipt, preserving the original packing record.
    const expected = new Map((await returnLinesOf(ctx, ret.id)).map(line => [line.id, line.quantity]));
    const rows = deliveries.flatMap(delivery => {
      const lines = delivery.lines.flatMap(item => {
        const remaining = (expected.get(item.returnLineItemId) ?? 0) - (item.unitOffset ?? 0);
        return remaining > 0 ? [{ ...item, quantity: Math.min(item.quantity, remaining) }] : [];
      });
      return lines.length ? [{ ...delivery, lines }] : [];
    });
    return {
      byOrder: Map.groupBy(rows, row => row.reverseFulfillmentOrderId),
      byId: new Map(rows.map(row => [row.id, row])),
      byLine: new Map(rows.flatMap(row => row.lines.map(line => [line.id, line] as const))),
    };
  });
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
async function groupShipments(ctx: ReturnContext, order: OrderRow, ret: ReturnRow) {
  if (!ret.approvedAt) return [];
  const createdAt = iso(ret.approvedAt);
  const { lines, byLine } = await shipmentLines(ctx, ret);
  const complete = (line: ReturnLineRow) => dispositionComplete(line, byLine.get(line.id) ?? []);
  // Keep the original group key even when its first item is removed.
  const shipments = Array.from(Map.groupBy(lines, line => line.fulfillmentId).values(), group =>
    ({ id: group[0].id, active: group.filter(line => line.quantity > 0) }));
  return shipments.filter(group => group.active.length).map(({ id, active }) => ({
    __typename: "ReverseFulfillmentOrder",
    id: adminGid("ReverseFulfillmentOrder", id),
    createdAt,
    order: () => orderNode(ctx, order),
    status: ret.status === "canceled" ? "CANCELED" : ret.status === "closed" || active.every(complete) ? "CLOSED" : "OPEN",
    thirdPartyConfirmation: null,
    reverseDeliveries: async (args: PageArgs) => {
      const deliveries = (await returnDeliveries(ctx, ret)).byOrder.get(id) ?? [];
      return paginate("ReverseDelivery", deliveries, row => row.id, args, row => deliveryNode(ctx, order, ret, row));
    },
    lineItems: (args: PageArgs) => paginate("ReverseFulfillmentOrderLineItem", active, line => line.id, args,
      line => lineNode(ctx, order, createdAt, line, byLine.get(line.id) ?? [])),
  }));
}

function reverseGroups(ctx: ReturnContext, order: OrderRow, ret: ReturnRow) {
  return once(ctx, `reverse-orders:${ret.id}`, async () => {
    const nodes = await groupShipments(ctx, order, ret);
    return { nodes, byId: new Map(nodes.map(node => [node.id, node])) };
  });
}

export function reverseOrders(ctx: ReturnContext, order: OrderRow, ret: ReturnRow) {
  return async (args: PageArgs) => paginate("ReverseFulfillmentOrder", (await reverseGroups(ctx, order, ret)).nodes, group => group.id, args);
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

export function reverseDelivery(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
  return resolveNodeById(ctx, args.id, "ReverseDelivery");
}

function deliveryLineNode(ctx: ReturnContext, order: OrderRow, ret: ReturnRow, item: Delivery["lines"][number]) {
  return {
    __typename: "ReverseDeliveryLineItem",
    id: adminGid("ReverseDeliveryLineItem", item.id),
    createdAt: item.createdAt,
    quantity: item.quantity,
    dispositions: async () => {
      const { byPackageLine } = await shipmentLines(ctx, ret);
      return (byPackageLine.get(item.id) ?? []).map(d => dispositionNode(ctx, d));
    },
    reverseFulfillmentOrderLineItem: async () => {
      const { byId, byLine } = await shipmentLines(ctx, ret);
      const line = byId.get(item.returnLineItemId);
      return line && ret.approvedAt ? lineNode(ctx, order, iso(ret.approvedAt), line, byLine.get(line.id) ?? []) : null;
    },
  };
}

export async function reverseDeliveryNode(ctx: ReturnContext, order: OrderRow, ret: ReturnRow, id: string) {
  const delivery = (await returnDeliveries(ctx, ret)).byId.get(id);
  return delivery ? deliveryNode(ctx, order, ret, delivery) : null;
}

function deliveryNode(ctx: ReturnContext, order: OrderRow, ret: ReturnRow, delivery: Delivery) {
  const { label, tracking } = delivery;
  return {
    __typename: "ReverseDelivery",
    id: adminGid("ReverseDelivery", delivery.id),
    createdAt: delivery.createdAt,
    deliverable: {
      __typename: "ReverseDeliveryShippingDeliverable",
      label: label && { publicFileUrl: label.fileUrl, createdAt: label.createdAt, updatedAt: label.updatedAt },
      tracking,
    },
    reverseDeliveryLineItems: (args: PageArgs) => paginate("ReverseDeliveryLineItem", delivery.lines, item => item.id, args,
      item => deliveryLineNode(ctx, order, ret, item)),
    reverseFulfillmentOrder: async (): Promise<unknown> => {
      const id = adminGid("ReverseFulfillmentOrder", delivery.reverseFulfillmentOrderId);
      return (await reverseGroups(ctx, order, ret)).byId.get(id) ?? null;
    },
  };
}

type ReverseType = "ReverseFulfillmentOrder" | "ReverseFulfillmentOrderLineItem" | "ReverseFulfillmentOrderDisposition" |
  "ReverseDelivery" | "ReverseDeliveryLineItem";

function targetLine(ctx: AdminGraphqlCtx, type: ReverseType, id: string) {
  switch (type) {
    case "ReverseDelivery":
      return inArray(returnLines.id, ctx.db.select({ id: reverseDeliveries.reverseFulfillmentOrderId }).from(reverseDeliveries)
        .where(and(eq(reverseDeliveries.orgId, ctx.orgId), eq(reverseDeliveries.id, id))));
    case "ReverseDeliveryLineItem":
      return inArray(returnLines.id, ctx.db.select({ id: reverseDeliveryLines.returnLineItemId }).from(reverseDeliveryLines)
        .where(and(eq(reverseDeliveryLines.orgId, ctx.orgId), eq(reverseDeliveryLines.id, id))));
    case "ReverseFulfillmentOrderDisposition":
      return inArray(returnLines.id, ctx.db.select({ id: returnDispositions.returnLineItemId }).from(returnDispositions)
        .where(and(eq(returnDispositions.orgId, ctx.orgId), eq(returnDispositions.id, id))));
    default:
      return eq(returnLines.id, id);
  }
}

export async function resolveReverseNode(ctx: AdminGraphqlCtx, type: ReverseType, id: string) {
  if (!isUuid(id)) return null;
  const since = ordersCutoff(ctx.credential);
  const target = targetLine(ctx, type, id);
  const [row] = await ctx.db.select({ order: orders, ret: returns, line: returnLines }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .innerJoin(orders, and(eq(orders.orgId, returns.orgId), eq(orders.id, returns.orderId)))
    .where(and(eq(returnLines.orgId, ctx.orgId), target, isNotNull(returnLines.fulfillmentId), since ? gte(orders.createdAt, since) : undefined));
  if (!row?.ret.approvedAt) return null;
  if (type === "ReverseDelivery") return reverseDeliveryNode(ctx, row.order, row.ret, id);
  if (type === "ReverseDeliveryLineItem") {
    const item = (await returnDeliveries(ctx, row.ret)).byLine.get(id);
    return item ? deliveryLineNode(ctx, row.order, row.ret, item) : null;
  }
  if (type === "ReverseFulfillmentOrder") {
    const groups = await reverseGroups(ctx, row.order, row.ret);
    return groups.byId.get(adminGid(type, id)) ?? null;
  }
  const history = await historyOf(ctx, row.ret.id);
  if (type === "ReverseFulfillmentOrderLineItem") {
    if (!row.line.quantity) return null;
    return lineNode(ctx, row.order, iso(row.ret.approvedAt), row.line, history.filter(d => d.returnLineItemId === id));
  }
  const disposition = history.find(d => d.id === id);
  return disposition ? dispositionNode(ctx, disposition) : null;
}
