import { and, asc, eq, ne } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { returnLines, returns } from "../db/schema.ts";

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
  return Array.from(Map.groupBy(rows, row => row.id).values(), group => {
    const { id, status, approvedAt, declinedAt, closedAt, shipping } = group[0];
    return {
      id, status, approvedAt: approvedAt?.toISOString() ?? null, declinedAt: declinedAt?.toISOString() ?? null,
      closedAt: closedAt?.toISOString() ?? null, returnShippingFeeMinor: String(shipping),
      lines: group.map(({ line }) => ({
        id: line.id, quantity: line.quantity, processedQuantity: line.processedQuantity, restockedQuantity: line.restockedQuantity,
        restockingFee: { percentage: Number(line.percentage), amountMinor: String(line.fee) },
      })),
    };
  });
}

export type RelatedReturns = Awaited<ReturnType<typeof relatedReturns>>;
