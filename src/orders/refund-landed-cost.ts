import { and, eq } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { landedCostOperations, landedCostQuotes } from "../db/schema.ts";
import { planLandedCostRefund, type LandedCostComponents } from "../landed-cost/port.ts";
import { minMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { currentShopSettings } from "../shop/settings.ts";
import type { OrderRow } from "./common.ts";
import { LANDED_FIELDS, refundError, returnedLineShare, type LineCalcInput, type RefundMathResult, type LandedRefundInput } from "./refund-calc.ts";

const zero = { dutyMinor: 0n, importTaxMinor: 0n, customsFeeMinor: 0n };
type Line = LineCalcInput & { quoteLineId: string | null; fulfilled: number };
type Snapshot = { lineDuties: Record<string, { dutyMinor: string; importTaxMinor: string }> };

export function landedAmounts(value: LandedCostComponents) {
  return { dutyMinor: String(value.dutyMinor), importTaxMinor: String(value.importTaxMinor), customsFeeMinor: String(value.customsFeeMinor) };
}

export async function priceLandedRefund(db: Queryable, order: OrderRow, input: LandedRefundInput & { amountMinor?: number },
  math: RefundMathResult, lines: Line[], completesMerchandise: boolean, alreadyRefunded: LandedCostComponents) {
  const explicit = LANDED_FIELDS.some(field => input[field] !== undefined);
  for (const field of LANDED_FIELDS) {
    const amount = input[field] ?? 0;
    if (!Number.isSafeInteger(amount) || amount < 0) throw refundError(400, "Invalid landed-cost refund amount", field);
    if (amount && order.landedCostMode !== "ddp") throw refundError(409, "This order collected no landed cost", field);
  }
  if (order.landedCostMode !== "ddp") return { ...math, ...zero, landedCostMinor: 0n, drawback: null };
  const operations = await db.select().from(landedCostOperations).where(and(
    eq(landedCostOperations.orgId, order.orgId), eq(landedCostOperations.orderId, order.id),
    eq(landedCostOperations.landedCostAccountId, order.landedCostAccountId!), eq(landedCostOperations.state, "confirmed")));
  const policy = (await currentShopSettings(db, order.orgId)).landedCost.refundPolicy;
  const beforeShipment = order.fulfillmentStatus === "unfulfilled";
  const cancelled = beforeShipment && operations.some(op => op.operation === "cancel");
  const allowsFullComponentRefund = cancelled || (beforeShipment && order.status !== "cancelled" && !order.landedCostOrderRef);
  const confirmed = { dutyMinor: 0n, importTaxMinor: 0n };
  for (const op of operations) {
    if (op.operation !== "drawback") continue;
    const match = /^drawback:[^:]+:(\d+):(\d+)$/.exec(op.operationKey);
    if (!match) continue;
    confirmed.dutyMinor = sumMinor([confirmed.dutyMinor, BigInt(match[1])]);
    confirmed.importTaxMinor = sumMinor([confirmed.importTaxMinor, BigInt(match[2])]);
  }
  const share = { ...zero };
  if (lines.length) {
    const [quote] = await db.select().from(landedCostQuotes).where(and(eq(landedCostQuotes.orgId, order.orgId),
      eq(landedCostQuotes.id, order.landedCostQuoteId!), eq(landedCostQuotes.checkoutId, order.checkoutId!)));
    for (const line of lines) {
      if (line.quoteLineId === null || (!allowsFullComponentRefund && line.fulfilled < line.quantity)) continue;
      const value = (quote?.lineSnapshot as Snapshot | undefined)?.lineDuties?.[line.quoteLineId];
      if (!value) throw refundError(409, "This line has no recorded customs allocation", "refundLineItems");
      for (const field of ["dutyMinor", "importTaxMinor"] as const) {
        share[field] = sumMinor([share[field], returnedLineShare(order.currency, BigInt(value[field]), line)]);
      }
    }
  }
  if (cancelled && completesMerchandise) share.customsFeeMinor = order.customsFeeMinor;
  const stated = input.amountMinor === undefined ? math.explicitTransactionsTotalMinor : BigInt(input.amountMinor);
  const fullCancel = allowsFullComponentRefund && !lines.length && stated === math.maximumRefundableMinor;
  const requested = { ...zero };
  for (const field of LANDED_FIELDS) {
    const room = subtractMinor(order[field], alreadyRefunded[field]);
    if (room < 0n) throw refundError(409, "Earlier refunds exceed the collected amount", field);
    let cap = lines.length ? minMinor(room, share[field]) : room;
    if (beforeShipment && !allowsFullComponentRefund) cap = 0n;
    if (!beforeShipment && policy === "refund_after_drawback" && field !== "customsFeeMinor") {
      cap = lines.length ? 0n : minMinor(cap, positiveMinor(subtractMinor(confirmed[field], alreadyRefunded[field])));
    }
    requested[field] = explicit ? BigInt(input[field] ?? 0) : fullCancel || lines.length ? cap : 0n;
    if (requested[field] > cap) throw refundError(409, "Landed-cost refund exceeds the remaining component or line share", field);
  }
  const plan = planLandedCostRefund({
    policy, situation: allowsFullComponentRefund ? "cancel_before_fulfillment" : "return_after_delivery",
    drawbackConfirmed: operations.some(op => op.operation === "drawback"), collected: order, alreadyRefunded, requested,
    otherMinor: math.calculatedTotalMinor,
  });
  if (explicit) for (const field of LANDED_FIELDS) {
    if (plan[field] !== requested[field]) throw refundError(409, "This component is not refundable under the current policy", field);
  }
  const outstanding = sumMinor(LANDED_FIELDS.map(field => subtractMinor(order[field], alreadyRefunded[field])));
  const withheldLandedCost = subtractMinor(outstanding, plan.landedCostMinor);
  const maximumRefundableMinor = positiveMinor(subtractMinor(math.maximumRefundableMinor, withheldLandedCost));
  const payableMinor = minMinor(plan.amountMinor, maximumRefundableMinor);
  if (sumMinor([math.shippingMinor, plan.landedCostMinor]) > (stated ?? payableMinor)) {
    throw refundError(409, "Refund components exceed the refund amount", "amountMinor");
  }
  const drawback = !beforeShipment && order.landedCostOrderRef && !operations.some(op => op.operation === "waive")
    && (share.dutyMinor || share.importTaxMinor) ? share : null;
  return { ...math, dutyMinor: plan.dutyMinor, importTaxMinor: plan.importTaxMinor, customsFeeMinor: plan.customsFeeMinor,
    landedCostMinor: plan.landedCostMinor, calculatedTotalMinor: plan.amountMinor, payableMinor, maximumRefundableMinor, drawback };
}
