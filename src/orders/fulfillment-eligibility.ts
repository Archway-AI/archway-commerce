// Authoritative pre-fulfillment eligibility check for an order: combines financial/cancellation state,
// authorization/capture readiness (including `manual_on_fulfill`), order-level holds, Stripe/Archway
// risk assessment readiness, third-party fraud gates, DDP landed-cost gates, open/lost chargeback
// disputes, active fulfilment-order holds/schedules/submissions, unpaid exchange balances, and
// refund-aware per-line remaining quantities.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { disputes, fulfillmentHolds, fulfillmentOrders, giftCardLedger, shops, storeCreditHolds } from "../db/schema.ts";
import { fraudGate } from "../fraud/store.ts";
import { unpaidExchangeReturnIds } from "../fulfillment/service.ts";
import { landedCostGate } from "../landed-cost/gate-actions.ts";
import { cancelReservation, findOrder } from "./common.ts";
import type { OrderRow, PaymentTiming } from "./common.ts";
import { negateMinor, sumMinor } from "../money/money.ts";
import { outstanding } from "./edit-balance.ts";
import { hasStripeRiskResult } from "./risk.ts";
import { lineStates } from "./state.ts";

export type FulfillmentBlockerCode =
  | "order_cancelled"
  | "order_cancelling"
  | "order_on_hold"
  | "payment_not_captured"
  | "authorization_expired"
  | "payment_pending"
  | "payment_voided"
  | "payment_refunded"
  | "open_dispute"
  | "fraud_gate_active"
  | "landed_cost_gate_active"
  | "high_risk_order"
  | "awaiting_stripe_risk"
  | "fulfillment_order_on_hold"
  | "fulfillment_order_scheduled"
  | "fulfillment_order_submitted"
  | "unpaid_exchange_balance";

export type FulfillmentBlocker = {
  code: FulfillmentBlockerCode;
  message: string;
};

export type FulfillmentEligibilityLine = {
  lineItemId: string;
  sku: string | null;
  orderedQuantity: number;
  fulfilledQuantity: number;
  confirmedCancelledQuantity: number;
  pendingCancelledQuantity: number;
  returnedQuantity: number;
  noRestockRefundedQuantity: number;
  currentQuantity: number;
  remainingQuantity: number;
  refundableQuantity: number;
  eligibleQuantity: number;
};

export type OrderFulfillmentEligibility = {
  eligible: boolean;
  orderId: string;
  orderNumber: number;
  status: OrderRow["status"];
  financialStatus: OrderRow["financialStatus"];
  fulfillmentStatus: OrderRow["fulfillmentStatus"];
  riskLevel: OrderRow["riskLevel"];
  isHeld: boolean;
  holdReason: string | null;
  holdResolution: OrderRow["holdResolution"];
  blockers: FulfillmentBlocker[];
  gates: {
    fraud: { status: "none" | "active" | "satisfied"; holdingEvaluationIds: string[]; handles: string[] };
    landedCost: "none" | "active" | "satisfied";
    stripeRiskReady: boolean;
    holdHighRiskOrders: boolean;
    openDisputes: { id: string; kind: string; status: string; reason: string }[];
    activeFulfillmentHolds: { id: string; fulfillmentOrderId: string; handle: string; reason: string }[];
    scheduledFulfillmentOrders: { id: string; fulfillAt: string | null }[];
    submittedFulfillmentOrders: { id: string }[];
  };
  lines: FulfillmentEligibilityLine[];
};

export type SnapshotEligibility = {
  riskLevel: OrderRow["riskLevel"];
  holdReason: string | null;
  fulfillmentEligible: boolean;
  fulfillmentBlockers: FulfillmentBlockerCode[];
};

const openDisputePredicate = sql`not (${disputes.status} in ('won', 'warning_closed') or (${disputes.status} = 'closed' and ${disputes.outcome} = 'won'))`;

const canAwaitStripeRisk = (order: OrderRow) =>
  order.status !== "cancelled" && (order.financialStatus === "paid" || order.financialStatus === "partially_refunded" || order.financialStatus === "authorized");

function orderStatusBlockers(order: OrderRow, now: Date): FulfillmentBlocker[] {
  const blockers: FulfillmentBlocker[] = [];
  if (order.status === "cancelled") {
    blockers.push({ code: "order_cancelled", message: `order #${order.number} is cancelled` });
  }
  if (cancelReservation(order, now)) {
    blockers.push({ code: "order_cancelling", message: `order #${order.number} is being cancelled` });
  }
  if (order.holdReason !== null && order.holdResolution === null) {
    blockers.push({ code: "order_on_hold", message: `order #${order.number} is on hold pending merchant review` });
  }
  if (order.financialStatus === "authorized") {
    if (order.captureMethod === "manual_on_fulfill") {
      if (!order.authorizationExpiresAt || order.authorizationExpiresAt <= now) {
        blockers.push({ code: "authorization_expired", message: `order #${order.number} payment authorization has expired` });
      }
    } else {
      blockers.push({ code: "payment_not_captured", message: `order #${order.number} requires payment capture before fulfillment` });
    }
  } else if (order.financialStatus === "pending") {
    blockers.push({ code: "payment_pending", message: `order #${order.number} is not paid yet` });
  } else if (order.financialStatus === "voided") {
    blockers.push({ code: "payment_voided", message: `order #${order.number} payment was voided` });
  } else if (order.financialStatus === "refunded") {
    blockers.push({ code: "payment_refunded", message: `order #${order.number} is fully refunded` });
  }
  return blockers;
}

/**
 * Commit-time fulfillment eligibility snapshot attached to `archway_v1` `commerce.order.paid` payloads
 * so downstream fulfillment workers see active holds, fraud/DDP gates, open disputes, and pending
 * Stripe Radar checks immediately without trusting payment capture alone as permission to ship or print.
 */
export async function computePaidSnapshotEligibility(
  db: Queryable,
  order: OrderRow,
  opts: {
    now?: Date;
    timing?: PaymentTiming;
    awaitsStripeRisk?: boolean;
    riskAssessment?: { riskReady: boolean; holdHighRiskOrders: boolean };
  } = {},
): Promise<SnapshotEligibility> {
  const now = opts.now ?? new Date();
  const blockers: FulfillmentBlockerCode[] = orderStatusBlockers(order, now).map((b) => b.code);
  const delayed = opts.timing !== "placement";

  const fraud = await fraudGate(db, order);
  const landedCost = await landedCostGate(db, order);
  let riskPolicy = opts.riskAssessment;
  if (!riskPolicy) {
    const [shopRow] = await db.select({ holdHighRiskOrders: shops.holdHighRiskOrders }).from(shops).where(eq(shops.orgId, order.orgId));
    const stripeReady = opts.awaitsStripeRisk && order.stripePaymentIntentId !== null
      ? await hasStripeRiskResult(db, order.orgId, order.stripePaymentIntentId)
      : true;
    riskPolicy = {
      holdHighRiskOrders: shopRow?.holdHighRiskOrders ?? true,
      riskReady: stripeReady,
    };
  }
  if (delayed) {
    const activeHolds = await db.select({ id: fulfillmentHolds.id }).from(fulfillmentHolds)
      .where(and(eq(fulfillmentHolds.orgId, order.orgId), eq(fulfillmentHolds.orderId, order.id), isNull(fulfillmentHolds.releasedAt)))
      .limit(1);
    const openDisputes = await db.select({ id: disputes.id }).from(disputes)
      .where(and(eq(disputes.orgId, order.orgId), eq(disputes.orderId, order.id), openDisputePredicate))
      .limit(1);
    const unpaidExchanges = await unpaidExchangeReturnIds(db, order.orgId, order.id);
    if (openDisputes.length > 0) blockers.push("open_dispute");
    if (activeHolds.length > 0) blockers.push("fulfillment_order_on_hold");
    if (unpaidExchanges.size > 0) blockers.push("unpaid_exchange_balance");
  }
  if (fraud.status === "active") blockers.push("fraud_gate_active");
  if (landedCost === "active") blockers.push("landed_cost_gate_active");

  const { riskReady, holdHighRiskOrders } = riskPolicy;
  if (order.riskLevel === "HIGH" && holdHighRiskOrders && order.holdResolution !== "released") {
    blockers.push("high_risk_order");
  }
  if (
    opts.awaitsStripeRisk
    && canAwaitStripeRisk(order)
    && order.stripePaymentIntentId !== null
    && holdHighRiskOrders
    && order.holdResolution !== "released"
    && fraud.status !== "satisfied"
    && !riskReady
  ) {
    blockers.push("awaiting_stripe_risk");
  }

  return {
    riskLevel: order.riskLevel,
    holdReason: order.holdResolution === null ? order.holdReason : null,
    fulfillmentEligible: blockers.length === 0,
    fulfillmentBlockers: blockers,
  };
}

/** Authoritative read-only pre-fulfillment eligibility check over live order, risk, gate, dispute, hold, and refund state. */
export async function evaluateOrderFulfillmentEligibility(
  db: Queryable,
  order: OrderRow,
  now: Date = new Date(),
): Promise<OrderFulfillmentEligibility> {
  const { orgId } = order;
  const checkManualOnFulfillBalance = order.financialStatus === "authorized" && order.captureMethod === "manual_on_fulfill";
  const states = await lineStates(db, orgId, order.id);
  const fraud = await fraudGate(db, order);
  const landedCost = await landedCostGate(db, order);
  const activeHolds = await db.select({
    id: fulfillmentHolds.id,
    fulfillmentOrderId: fulfillmentHolds.fulfillmentOrderId,
    handle: fulfillmentHolds.handle,
    reason: fulfillmentHolds.reason,
  }).from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, orgId), eq(fulfillmentHolds.orderId, order.id), isNull(fulfillmentHolds.releasedAt)));
  const foRows = await db.select({
    id: fulfillmentOrders.id,
    status: fulfillmentOrders.status,
    requestStatus: fulfillmentOrders.requestStatus,
    fulfillAt: fulfillmentOrders.fulfillAt,
  }).from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.orderId, order.id)));
  const openDisputes = await db.select({
    id: disputes.id,
    kind: disputes.kind,
    status: disputes.status,
    reason: disputes.reason,
  }).from(disputes).where(and(eq(disputes.orgId, orgId), eq(disputes.orderId, order.id), openDisputePredicate));
  const unpaidExchanges = await unpaidExchangeReturnIds(db, orgId, order.id);
  const [shopRow] = await db.select({ holdHighRiskOrders: shops.holdHighRiskOrders }).from(shops).where(eq(shops.orgId, orgId));
  const stripeRiskReady = order.stripePaymentIntentId ? await hasStripeRiskResult(db, orgId, order.stripePaymentIntentId) : true;
  const unpaidBalance = checkManualOnFulfillBalance ? await outstanding(db, order) : 0n;

  let heldGiftMinor = 0n;
  let heldStoreCreditMinor = 0n;
  if (checkManualOnFulfillBalance && order.checkoutId) {
    const entries = await db.select({
      giftCardId: giftCardLedger.giftCardId,
      kind: giftCardLedger.kind,
      amountMinor: giftCardLedger.amountMinor,
    }).from(giftCardLedger).where(and(
      eq(giftCardLedger.orgId, orgId),
      eq(giftCardLedger.refType, "checkout"),
      eq(giftCardLedger.refId, order.checkoutId),
    ));
    const closed = new Set(entries.filter((e) => e.kind === "release" || e.kind === "commit").map((e) => e.giftCardId));
    heldGiftMinor = sumMinor(
      entries
        .filter((e) => e.kind === "pending" && !closed.has(e.giftCardId))
        .map((e) => negateMinor(e.amountMinor)),
    );
    const [creditHold] = await db.select({ amountMinor: storeCreditHolds.amountMinor })
      .from(storeCreditHolds)
      .where(and(
        eq(storeCreditHolds.orgId, orgId),
        eq(storeCreditHolds.checkoutId, order.checkoutId),
        eq(storeCreditHolds.status, "pending"),
      ));
    heldStoreCreditMinor = creditHold?.amountMinor ?? 0n;
  }

  const holdHighRiskOrders = shopRow?.holdHighRiskOrders ?? true;
  const blockers: FulfillmentBlocker[] = orderStatusBlockers(order, now);

  const coverableByAuthorization = sumMinor([order.authorizedMinor, heldGiftMinor, heldStoreCreditMinor]);
  if (checkManualOnFulfillBalance && unpaidBalance > coverableByAuthorization) {
    blockers.push({
      code: "payment_not_captured",
      message: "Payment must cover the full order before shipment",
    });
  }
  if (openDisputes.length > 0) {
    blockers.push({
      code: "open_dispute",
      message: `order #${order.number} has ${openDisputes.length} open or lost dispute(s)`,
    });
  }
  if (fraud.status === "active") {
    blockers.push({
      code: "fraud_gate_active",
      message: `order #${order.number} is held pending fraud decision`,
    });
  }
  if (landedCost === "active") {
    blockers.push({
      code: "landed_cost_gate_active",
      message: `order #${order.number} is held pending DDP landed-cost confirmation`,
    });
  }
  if (order.riskLevel === "HIGH" && holdHighRiskOrders && order.holdResolution !== "released") {
    blockers.push({
      code: "high_risk_order",
      message: `order #${order.number} is rated HIGH risk and has not been released`,
    });
  }
  if (
    canAwaitStripeRisk(order)
    && order.stripePaymentIntentId !== null
    && holdHighRiskOrders
    && order.holdResolution !== "released"
    && fraud.status !== "satisfied"
    && !stripeRiskReady
  ) {
    blockers.push({
      code: "awaiting_stripe_risk",
      message: `order #${order.number} is awaiting Stripe Radar risk signals before fulfillment`,
    });
  }
  if (activeHolds.length > 0) {
    blockers.push({
      code: "fulfillment_order_on_hold",
      message: `order #${order.number} has ${activeHolds.length} active fulfillment hold(s)`,
    });
  }

  const activeFos = foRows.filter((fo) => fo.status !== "closed" && fo.status !== "cancelled");
  const scheduledFulfillmentOrders = activeFos
    .filter((fo) => fo.status === "scheduled")
    .map((fo) => ({ id: fo.id, fulfillAt: fo.fulfillAt ? fo.fulfillAt.toISOString() : null }));
  const submittedFulfillmentOrders = activeFos
    .filter((fo) => fo.requestStatus === "submitted")
    .map((fo) => ({ id: fo.id }));
  const allBlockedByFoState = activeFos.length > 0 && activeFos.every((fo) => fo.status === "scheduled" || fo.requestStatus === "submitted");
  if (allBlockedByFoState && scheduledFulfillmentOrders.length > 0) {
    blockers.push({
      code: "fulfillment_order_scheduled",
      message: `order #${order.number} fulfillment is scheduled for a future time`,
    });
  }
  if (allBlockedByFoState && submittedFulfillmentOrders.length > 0) {
    blockers.push({
      code: "fulfillment_order_submitted",
      message: `order #${order.number} fulfillment is already submitted to a fulfillment service`,
    });
  }

  const orderBlocked = blockers.length > 0;
  let hasUnpaidExchangeRemaining = false;
  const lines: FulfillmentEligibilityLine[] = states.map((s) => {
    const unpaidExchange = s.line.addedByReturnId !== null && unpaidExchanges.has(s.line.addedByReturnId);
    if (unpaidExchange && s.remaining > 0) hasUnpaidExchangeRemaining = true;
    const pendingCancelledQuantity = Math.max(0, s.cancelledByRefund - s.confirmedCancelled);
    const eligibleQuantity = orderBlocked || unpaidExchange || order.status === "cancelled" ? 0 : s.remaining;
    return {
      lineItemId: s.line.id,
      sku: s.line.sku,
      orderedQuantity: s.ordered,
      fulfilledQuantity: s.fulfilled,
      confirmedCancelledQuantity: s.confirmedCancelled,
      pendingCancelledQuantity,
      returnedQuantity: s.returnedByRefund,
      noRestockRefundedQuantity: s.noRestockRefunded,
      currentQuantity: s.currentQuantity,
      remainingQuantity: order.status === "cancelled" ? 0 : s.remaining,
      refundableQuantity: s.refundableQuantity,
      eligibleQuantity,
    };
  });

  if (hasUnpaidExchangeRemaining) {
    blockers.push({
      code: "unpaid_exchange_balance",
      message: `order #${order.number} has exchange items whose balance is not paid yet`,
    });
  }

  const eligible = !orderBlocked && lines.some((l) => l.eligibleQuantity > 0);

  return {
    eligible,
    orderId: order.id,
    orderNumber: order.number,
    status: order.status,
    financialStatus: order.financialStatus,
    fulfillmentStatus: order.fulfillmentStatus,
    riskLevel: order.riskLevel,
    isHeld: order.holdReason !== null && order.holdResolution === null,
    holdReason: order.holdResolution === null ? order.holdReason : null,
    holdResolution: order.holdResolution,
    blockers,
    gates: {
      fraud: {
        status: fraud.status,
        holdingEvaluationIds: fraud.holding,
        handles: fraud.handles,
      },
      landedCost,
      stripeRiskReady,
      holdHighRiskOrders,
      openDisputes,
      activeFulfillmentHolds: activeHolds,
      scheduledFulfillmentOrders,
      submittedFulfillmentOrders,
    },
    lines,
  };
}

/** Looks up an order by UUID, number, or legacy ID and returns its authoritative pre-fulfillment eligibility. */
export async function getOrderFulfillmentEligibility(
  db: Queryable,
  orgId: string,
  ref: string,
  now: Date = new Date(),
): Promise<OrderFulfillmentEligibility> {
  const order = await findOrder(db, orgId, ref);
  return evaluateOrderFulfillmentEligibility(db, order, now);
}
