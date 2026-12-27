import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { govRequests, returnDispositions, returnLines, returns, reverseDeliveries } from "../db/schema.ts";
import { deliveriesOf, type Delivery } from "./delivery.ts";

// Order.returns is reachable from a mutation receipt. Record the other
// returns' mutable quantities and states under the same order lock, without
// copying customer notes, addresses, tracking numbers or label URLs.
export async function relatedReturns(tx: Tx, orgId: string, orderId: string, currentId: string) {
  const rows = await tx.select({
    id: returns.id, status: returns.status, approvedAt: returns.approvedAt, declinedAt: returns.declinedAt,
    closedAt: returns.closedAt, shipping: returns.returnShippingFeeMinor,
    line: { id: returnLines.id, quantity: returnLines.quantity, processedQuantity: returnLines.receivedQuantity,
      restockedQuantity: returnLines.restockedQuantity, percentage: returnLines.restockingFeePercent, fee: returnLines.restockingFeeMinor },
  }).from(returns)
    .innerJoin(returnLines, and(eq(returnLines.orgId, returns.orgId), eq(returnLines.returnId, returns.id)))
    .where(and(eq(returns.orgId, orgId), eq(returns.orderId, orderId), ne(returns.id, currentId)))
    .orderBy(asc(returns.createdAt), asc(returns.id), asc(returnLines.id));
  if (!rows.length) return [];
  const groups = Map.groupBy(rows, row => row.id);
  const inspections = await tx.select({ id: returnDispositions.id, lineId: returnDispositions.returnLineItemId })
    .from(returnDispositions).where(and(eq(returnDispositions.orgId, orgId), inArray(returnDispositions.returnLineItemId, rows.map(row => row.line.id))));
  const byLine = Map.groupBy(inspections, row => row.lineId);
  const packages = await tx.select({ id: reverseDeliveries.id, returnId: reverseDeliveries.returnId, version: reverseDeliveries.version })
    .from(reverseDeliveries).where(and(eq(reverseDeliveries.orgId, orgId), inArray(reverseDeliveries.returnId, [...groups.keys()])));
  const byReturn = Map.groupBy(packages, row => row.returnId);
  return Array.from(groups.values(), group => {
    const { id, status, approvedAt, declinedAt, closedAt, shipping } = group[0];
    return {
      id, status, approvedAt: approvedAt?.toISOString() ?? null, declinedAt: declinedAt?.toISOString() ?? null,
      closedAt: closedAt?.toISOString() ?? null, returnShippingFeeMinor: String(shipping),
      inspectionIds: group.flatMap(({ line }) => (byLine.get(line.id) ?? []).map(item => item.id)),
      packages: (byReturn.get(id) ?? []).map(({ id, version }) => ({ id, version })),
      lines: group.map(({ line }) => ({
        id: line.id, quantity: line.quantity, processedQuantity: line.processedQuantity, restockedQuantity: line.restockedQuantity,
        restockingFee: { percentage: Number(line.percentage), amountMinor: String(line.fee) },
      })),
    };
  });
}

export type RelatedReturns = Awaited<ReturnType<typeof relatedReturns>>;

// Fetch a superseded shipping revision only when selected. Its governed
// receipt is erased with the customer. Never substitute newer private links.
export async function deliveriesAtReceipt(db: Queryable, orgId: string, snapshot: RelatedReturns[number]) {
  if (!snapshot.packages.length) return [];
  const versions = new Map(snapshot.packages.map(item => [item.id, item.version]));
  const rows = (await deliveriesOf(db, orgId, snapshot.id)).filter(item => versions.has(item.id));
  const changed = rows.filter(row => row.version !== versions.get(row.id));
  if (!changed.length) return rows;
  const prior = await db.select({
    delivery: sql<Delivery | null>`case when ${govRequests.outcome} is null then ${govRequests.executionResult} #> '{body,delivery}'
      else ${govRequests.outcome} #> '{detail,body,delivery}' end`,
  }).from(govRequests).where(and(eq(govRequests.orgId, orgId),
    inArray(govRequests.action, ["cm.return.delivery_create", "cm.return.delivery_update"]),
    sql`${govRequests.params} ->> 'id' = ${snapshot.id}`));
  const saved = new Map<string, Delivery>();
  for (const { delivery } of prior) {
    if (delivery?.returnId === snapshot.id && versions.get(delivery.id) === delivery.version) saved.set(delivery.id, delivery);
  }
  return rows.map(row => row.version === versions.get(row.id) ? row :
    saved.get(row.id) ?? { ...row, label: null, tracking: null });
}
