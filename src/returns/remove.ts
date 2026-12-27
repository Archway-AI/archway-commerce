import { and, eq, inArray, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { returnLines, returns, reverseDeliveryLines } from "../db/schema.ts";
import { queueReturnUpdate } from "../events/return-update.ts";
import type { Actor } from "../governance/port.ts";
import { positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { refundableOrderBalance } from "../orders/base-refund-reservation.ts";
import { lockOrder } from "../orders/common.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { returnRefundClaims } from "../orders/return-refund-balance.ts";
import { deliveriesOf } from "./delivery.ts";
import { computeRestockingFee } from "./policy.ts";
import { stampReturnReceipt } from "./process.ts";
import { dispositionsOf, type Disposition } from "./reverse.ts";
import {
  checkReturnAccess, directRefundedUnits, loadReturn, presentReturn, queueReturnEvent, returnClaims,
  returnDetail, returnLineCredit, storeLegacyCredits, type ItemQuantity,
} from "./store.ts";

export type RemovePlan = {
  id: string;
  expectedVersion: number;
  returnLineItems: ItemQuantity[];
  exchangeLineItems: { exchangeLineItemId: string; quantity: number }[];
};

const itemField = (index: number, key: keyof ItemQuantity) => ["returnLineItems", String(index), key];

export function validateRemovePlan(plan: RemovePlan): void {
  if (plan.exchangeLineItems.length) {
    throw new UserError(422, "Editing exchanges is unavailable.", { field: "exchangeLineItems", code: "FEATURE_NOT_ENABLED" });
  }
  if (!plan.returnLineItems.length) {
    throw new UserError(422, "Provide at least one return line item.", { field: "returnLineItems", code: "BLANK" });
  }
  const seen = new Set<string>();
  for (const [index, item] of plan.returnLineItems.entries()) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      throw new UserError(422, "Remove a positive quantity.", { field: itemField(index, "quantity"), code: "INVALID" });
    }
    if (seen.has(item.returnLineItemId)) {
      throw new UserError(422, "Provide each return line only once.", { field: itemField(index, "returnLineItemId"), code: "INVALID" });
    }
    seen.add(item.returnLineItemId);
  }
}

// A package may include units the customer never sent. Only the inspected
// prefix of a package is binding. Its offset can include earlier receipts.
async function inspectedPackageUnits(tx: Tx, orgId: string, dispositions: Disposition[]) {
  const inspected = new Map<string, number>();
  const packaged = new Map<string, number>();
  for (const d of dispositions) {
    if (d.deliveryLineId) packaged.set(d.deliveryLineId, (packaged.get(d.deliveryLineId) ?? 0) + d.quantity);
  }
  if (packaged.size) {
    const packages = await tx.select({
      id: reverseDeliveryLines.id, lineId: reverseDeliveryLines.returnLineItemId, offset: reverseDeliveryLines.unitOffset,
    }).from(reverseDeliveryLines).where(and(eq(reverseDeliveryLines.orgId, orgId), inArray(reverseDeliveryLines.id, [...packaged.keys()])));
    for (const pkg of packages) {
      inspected.set(pkg.lineId, Math.max(inspected.get(pkg.lineId) ?? 0, pkg.offset + packaged.get(pkg.id)!));
    }
  }
  return inspected;
}

export async function removeFromReturn(tx: Tx, orgId: string, plan: RemovePlan, requestId: string, app?: Actor["app"]) {
  validateRemovePlan(plan);
  const peek = await loadReturn(tx, orgId, plan.id);
  const order = await lockOrder(tx, orgId, peek.orderId);
  const before = await returnDetail(tx, orgId, plan.id, true);
  await checkReturnAccess(tx, orgId, order, app);
  const { ret, lines } = before;
  if (ret.version !== plan.expectedVersion || ret.status !== "open") {
    throw new UserError(409, "Read the current open return before removing items.", { field: "returnId", code: "INVALID_STATE" });
  }
  const fenced = await fenceRefusal(tx, order, "return");
  if (fenced || before.exchangeLines.length || ret.exchangeTotalMinor !== 0n) {
    throw new UserError(409, fenced ?? "Editing exchanges is unavailable.", { field: "returnId", code: "NOT_EDITABLE" });
  }
  const claims = (await returnRefundClaims(tx, orgId, order.id)).filter(claim => claim.returnId === ret.id);
  const unallocated = claims.some(c => c.status !== "executed" || !c.lines.size)
    || before.settlements.some(s => s.status !== "failed" && (s.status === "pending" || !claims.some(c => c.requestId === s.govRequestId)));
  if (unallocated || order.status === "cancelled" || order.financialStatus === "refunded"
    || (order.capturedMinor > 0n && await refundableOrderBalance(tx, order) <= 0n)) {
    throw new UserError(409, "The order or return has a refund or settlement that prevents editing.", { field: "returnId", code: "NOT_EDITABLE" });
  }

  const history = await returnClaims(tx, orgId, order.id);
  const direct = directRefundedUnits(history);
  const dispositions = await dispositionsOf(tx, orgId, ret.id);
  const packaged = await inspectedPackageUnits(tx, orgId, dispositions);
  const byId = new Map(lines.map(line => [line.id, line]));
  const changes = plan.returnLineItems.map((item, index) => {
    const line = byId.get(item.returnLineItemId);
    if (!line) throw new UserError(404, "Return line item not found.", { field: itemField(index, "returnLineItemId"), code: "NOT_FOUND" });
    const quantity = line.quantity - item.quantity;
    const field = itemField(index, "quantity");
    if (quantity < 0) throw new UserError(422, "Quantity exceeds the return line.", { field, code: "INVALID" });
    const usage = history.claimed.get(line.orderLineId)!;
    const remaining = usage.used - usage.cancelled - item.quantity;
    const minimum = Math.max(history.inspected.get(line.id)!, direct.get(line.id) ?? 0, packaged.get(line.id) ?? 0);
    if (remaining < history.physical.get(line.orderLineId)! || quantity < minimum || claims.some(c => c.lines.has(line.orderLineId))) {
      throw new UserError(409, "Cannot remove processed, inspected or refunded units.", { field, code: "NOT_EDITABLE" });
    }
    const tax = before.orderLines.get(line.orderLineId)?.taxRecoveryState;
    if (tax === "pending" || tax === "review" || line.creditMinor === null || line.creditTaxMinor === null) {
      throw new UserError(409, "The original return credit needs reconciliation.", { field, code: "NOT_EDITABLE" });
    }
    const credit = returnLineCredit(line, quantity);
    return {
      id: line.id, quantity, creditMinor: credit.gross, creditTaxMinor: credit.tax,
      restockingFeeMinor: computeRestockingFee(credit.gross, Number(line.restockingFeePercent)),
      originalQuantity: line.originalQuantity ?? line.quantity,
      originalCreditMinor: line.originalCreditMinor ?? line.creditMinor,
      originalCreditTaxMinor: line.originalCreditTaxMinor ?? line.creditTaxMinor,
    };
  });

  const updated = new Map(changes.map(change => [change.id, change]));
  const retained = lines.map(line => updated.get(line.id) ?? line).filter(line => line.quantity > 0);
  if (retained.some(line => line.creditMinor === null)) {
    throw new UserError(409, "The remaining return credit needs reconciliation.", { field: "returnId", code: "NOT_EDITABLE" });
  }
  const closed = !retained.length;
  const returnValueMinor = sumMinor(retained.map(line => line.creditMinor!));
  const restockingFeeMinor = sumMinor(retained.map(line => line.restockingFeeMinor));
  const returnShippingFeeMinor = closed ? 0n : ret.returnShippingFeeMinor;
  const credit = positiveMinor(subtractMinor(returnValueMinor, restockingFeeMinor, returnShippingFeeMinor));

  // Freeze other historical reservations before releasing any of their siblings.
  await storeLegacyCredits(tx, orgId, order.id);
  for (const { id, ...change } of changes) {
    await tx.update(returnLines).set(change).where(and(eq(returnLines.orgId, orgId), eq(returnLines.returnId, ret.id), eq(returnLines.id, id)));
  }
  await tx.update(returns).set({
    status: closed ? "closed" : "open", closedAt: closed ? sql`now()` : null,
    returnValueMinor, restockingFeeMinor, returnShippingFeeMinor, netDifferenceMinor: subtractMinor(ret.exchangeTotalMinor, credit),
    updatedAt: sql`now()`, version: ret.version + 1,
  }).where(and(eq(returns.orgId, orgId), eq(returns.id, ret.id)));
  const after = await returnDetail(tx, orgId, ret.id);
  await queueReturnUpdate(tx, orgId, before, after, plan.returnLineItems);
  if (closed) await queueReturnEvent(tx, orgId, "returns/close", after, false);
  await stampReturnReceipt(tx, orgId, requestId);
  return { return: presentReturn(after), deliveries: await deliveriesOf(tx, orgId, ret.id), dispositions };
}
