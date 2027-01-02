import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, isNull, like, ne, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { recordSaleTax } from "../checkout/tax-sale.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx, type Db, type Queryable, type Tx } from "../db/client.ts";
import { fulfillmentHolds, govRequests, landedCostQuotes, orderEdits, orderLines, orders, paymentAccounts, paymentTransactions, providerOperations as ops } from "../db/schema.ts";
import { fraudGate } from "../fraud/store.ts";
import { finishTender, heldTender, readHeldTender } from "../giftcards/tender.ts";
import { finishStoreCreditTender, heldStoreCreditTender, readHeldStoreCreditTender } from "../customer/store-credit-tender.ts";
import { prepareLandedCostCommit, validCaptureQuote } from "../landed-cost/service.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import type { Amount, Payment, PaymentGatewayPort } from "../payments/port.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import { editFlag, withSegment } from "./attention.ts";
import { cancelInput, cancelOrderNow, checkCancellation, type CancelApproval, type CancelInput } from "./cancel.ts";
import { cancelReservation, findOrder, lockOrder, queueOrderPaid, type OrderRow } from "./common.ts";
import { currentTotal } from "./edit.ts";

export type CaptureDeps = {
  stripe?: StripePort;
  checkout?: Pick<CheckoutDeps, "registry" | "adyenGateway" | "tax" | "taxFor">;
  paymentsShop?: string;
  now?: Date;
};
type Request = CaptureDeps & { requestId: string; actor: string; amountMinor?: bigint; cancel?: CancelInput; approval?: CancelApproval };
type Operation = typeof ops.$inferSelect;
type Reservation = Operation | { reconcile: Operation } | { settled: OrderRow } | "invalid";
const call = { retries: 0, timeoutMs: 10000 } as const;
const keyOf = (o: OrderRow) => and(eq(orders.orgId, o.orgId), eq(orders.id, o.id));
const conflict = (message: string): never => { throw new WriteError(409, message); };
function awaitingConfirmation(): never {
  throw Object.assign(new WriteError(409, "Authorization operation pending reconciliation"), { outcomeUnknown: true });
}

export const expiryPrefix = "Payment authorization ";

function identity(order: OrderRow) {
  const { orgId, paymentProvider, providerAccountId, merchantAccountId, providerPaymentId } = order;
  if (!paymentProvider || !providerAccountId || !merchantAccountId || !providerPaymentId || order.captureMethod === "automatic")
    return conflict("Missing manual authorization route");
  return { orgId, paymentProvider, providerAccountId, merchantAccountId, providerPaymentId };
}

async function gatewayFor(db: Db, order: OrderRow, deps: CaptureDeps): Promise<PaymentGatewayPort> {
  const { orgId, paymentProvider, providerAccountId: accountId, merchantAccountId } = identity(order);
  if (deps.paymentsShop && deps.paymentsShop !== orgId) return conflict("Payment shop mismatch");
  const [account] = await db.select().from(paymentAccounts).where(and(eq(paymentAccounts.orgId, orgId),
    eq(paymentAccounts.id, accountId), eq(paymentAccounts.paymentProvider, paymentProvider)));
  if (!account) return conflict("Payment account unavailable");
  const route = { orgId, paymentProvider, accountId, merchantAccountId, live: account.live };
  const gateway = deps.checkout?.registry?.(orgId, { db, route, currency: order.currency }).get(merchantAccountId)
    ?? (paymentProvider === "adyen" ? deps.checkout?.adyenGateway?.(db, route)
      : paymentProvider === "stripe" && account.authMode === "byok" && deps.stripe ? new StripeGatewayAdapter(route, deps.stripe) : undefined);
  if (!gateway?.capabilities.supportsManualCapture || gateway.route.orgId !== orgId || gateway.route.accountId !== accountId ||
    gateway.route.merchantAccountId !== merchantAccountId || gateway.route.paymentProvider !== paymentProvider || gateway.route.live !== account.live)
    return conflict("Original authorization gateway unavailable");
  return gateway;
}

async function pending(tx: Tx, order: OrderRow) {
  const route = identity(order);
  const [op] = await tx.select().from(ops).where(and(eq(ops.orgId, order.orgId), eq(ops.paymentProvider, route.paymentProvider),
    eq(ops.providerAccountId, route.providerAccountId), eq(ops.merchantAccountId, route.merchantAccountId),
    like(ops.operationKey, `order:${order.id}:%`),
    inArray(ops.state, ["sent", "unknown"]))).for("update");
  return op;
}

async function mark(tx: Tx, op: Operation, state: "unknown" | "confirmed" | "refused", now: Date) {
  if (state !== "unknown" && ["braintree", "nmi", "authorizenet"].includes(op.paymentProvider)) {
    await tx.update(ops).set({ state, remoteId: state === "confirmed" ? op.remoteId : null, nextDueAt: null, lastErrorCode: null, updatedAt: now })
      .where(and(eq(ops.orgId, op.orgId), eq(ops.paymentProvider, op.paymentProvider), eq(ops.providerAccountId, op.providerAccountId),
        eq(ops.merchantAccountId, op.merchantAccountId), eq(ops.operationKey, op.requestDigest),
        eq(ops.operation, op.operation === "order_capture" ? "capture" : "void"), inArray(ops.state, ["sent", "unknown"])));
  }
  await tx.update(ops).set({ state, updatedAt: now, leaseUntil: null }).where(and(eq(ops.orgId, op.orgId),
    eq(ops.operationKey, op.operationKey), eq(ops.merchantAccountId, op.merchantAccountId), inArray(ops.state, ["sent", "unknown"])));
}

type CaptureEdit = Pick<typeof orderEdits.$inferSelect, "priceDifferenceMinor" | "changes">;

function captureEdits(db: Queryable, o: OrderRow) {
  return db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor, changes: orderEdits.changes })
    .from(orderEdits).where(and(eq(orderEdits.orgId, o.orgId), eq(orderEdits.orderId, o.id)));
}

function captureBalance(o: OrderRow, edits: CaptureEdit[], gift: bigint, credit: bigint) {
  return subtractMinor(currentTotal(o, edits), gift, credit);
}

async function partialCaptureRefusal(db: Queryable, o: OrderRow, edits: CaptureEdit[], supported: boolean) {
  if (o.taxProvider === "stripe_tax") return "Stripe Tax requires full capture";
  if (!supported || o.landedCostMode === "ddp" || o.taxMinor || (o.taxProvider && o.taxProvider !== "none"))
    return "Cannot release the remainder with this route or tax allocation";
  const lines = await db.select({ id: orderLines.id, editedQuantity: orderLines.editedQuantity })
    .from(orderLines).where(and(eq(orderLines.orgId, o.orgId), eq(orderLines.orderId, o.id)));
  const changes = edits.flatMap(e => e.changes);
  if (!changes.length || changes.some(c => c.toQuantity >= c.fromQuantity || !lines.some(l => l.id === c.lineId && l.editedQuantity === c.toQuantity)))
    return "Partial capture requires a documented order reduction";
  return null;
}

// A single capture must cover the entire remaining order balance. The writer checks it
// again with locked holds and the original gateway's negotiated capabilities.
export async function readCaptureBalance(db: Queryable, o: OrderRow, now = new Date()): Promise<bigint> {
  if (!await validCaptureQuote(db, o, now)) return 0n;
  const [edits, gift, credit] = await Promise.all([
    captureEdits(db, o),
    o.checkoutId ? readHeldTender(db, o.orgId, o.checkoutId) : 0n,
    o.checkoutId ? readHeldStoreCreditTender(db, o.orgId, o.checkoutId) : 0n,
  ]);
  const balance = captureBalance(o, edits, gift, credit);
  if (balance <= 0n || balance > o.authorizedMinor) return 0n;
  if (balance < o.authorizedMinor) {
    // Only these routes support a final partial without a separate gateway opt-in.
    const supported = o.paymentProvider === "stripe" || o.paymentProvider === "braintree" || o.paymentProvider === "paypal";
    if (await partialCaptureRefusal(db, o, edits, supported)) return 0n;
  }
  return balance;
}

async function validateCapture(tx: Tx, o: OrderRow, minor: bigint, gateway: PaymentGatewayPort, now: Date) {
  if (!o.authorizationExpiresAt || o.authorizationExpiresAt <= now) conflict("Authorization expired");
  if ((o.holdReason && !o.holdResolution) || (await fraudGate(tx, o)).status === "active") conflict("Order is on hold");
  const [hold] = await tx.select({ id: fulfillmentHolds.id }).from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, o.orgId),
    eq(fulfillmentHolds.orderId, o.id), isNull(fulfillmentHolds.releasedAt), o.landedCostMode === "ddp" ? ne(fulfillmentHolds.handle, "landed_cost:zonos") : undefined));
  if (hold) conflict("Fulfillment is on hold");
  if (minor <= 0n || minor > o.authorizedMinor) conflict("Invalid capture amount");
  const edits = await captureEdits(tx, o);
  if (minor < o.authorizedMinor) {
    const refusal = await partialCaptureRefusal(tx, o, edits, !!gateway.capabilities.supportsFinalPartialCapture);
    if (refusal) conflict(refusal);
  }
  const gift = o.checkoutId ? await heldTender(tx, o.orgId, o.checkoutId) : 0n;
  const credit = o.checkoutId ? await heldStoreCreditTender(tx, o.orgId, o.checkoutId) : 0n;
  if (minor !== captureBalance(o, edits, gift, credit)) conflict("Capture and held gift tender must cover the payable balance");
  return validCaptureQuote(tx, o, now);
}

async function recordTransaction(tx: Tx, order: OrderRow, kind: "capture" | "void", key: string, amountMinor: bigint, now: Date, chargeId?: string | null) {
  const { orgId, paymentProvider: provider, providerAccountId, merchantAccountId, providerPaymentId } = identity(order);
  await tx.insert(paymentTransactions).values({ orgId, id: randomUUIDv7(), orderId: order.id, provider, providerAccountId,
    merchantAccountId, providerPaymentId, providerSessionId: order.providerSessionId, providerObjectId: providerPaymentId,
    providerChargeId: chargeId ?? order.providerChargeId, kind, amountMinor, currency: order.currency, providerCurrency: order.currency,
    status: "succeeded", providerEventId: `manual_${kind}:${key}`, createdAt: now,
    stripeObjectId: provider === "stripe" ? providerPaymentId : null, stripeSessionId: order.stripeCheckoutSessionId });
}

// The provider webhook may confirm a void before the request returns. The
// reservation identifies the governed cancellation that chose the stock and notice options.
async function reservedCancellation(tx: Tx, order: OrderRow, op: Operation | undefined) {
  if (op?.operation !== "order_void") return;
  const requestId = op.operationKey.split(":")[2];
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId ?? "")) return;
  const [row] = await tx.select({ params: govRequests.params, requester: govRequests.requester }).from(govRequests).where(and(
    eq(govRequests.orgId, order.orgId), eq(govRequests.id, requestId), eq(govRequests.action, "cm.order.cancel"),
  ));
  if (!row) return;
  const params = row.params as { idOrNumber?: string; body?: unknown };
  if (params.idOrNumber !== order.id || !params.body) return;
  return { cancel: cancelInput(params.body), actor: (row.requester as { display: string }).display };
}

export async function confirmAuthorizationRelease(tx: Tx, orgId: string, orderId: string, reason: string | null,
  now = new Date(), request?: Request): Promise<OrderRow> {
  const order = await lockOrder(tx, orgId, orderId);
  if (order.financialStatus === "voided") return order;
  if (order.financialStatus !== "authorized") return conflict("Order is not authorized");
  const op = await pending(tx, order);
  if (op) await mark(tx, op, op.operation === "order_void" ? "confirmed" : "refused", now);
  await recordTransaction(tx, order, "void", op?.operationKey ?? orderId, order.authorizedMinor, now);
  if (order.checkoutId) {
    await finishTender(tx, orgId, order.checkoutId);
    if (order.storeCreditMinor > 0n) await finishStoreCreditTender(tx, orgId, order.checkoutId, undefined, now);
  }
  if (order.landedCostQuoteId) await tx.update(landedCostQuotes).set({ expiresAt: now })
    .where(and(eq(landedCostQuotes.orgId, orgId), eq(landedCostQuotes.id, order.landedCostQuoteId)));
  await tx.update(orders).set({ financialStatus: "voided", attentionReason: withSegment(order.attentionReason, expiryPrefix,
    reason ? expiryPrefix + reason : null) }).where(keyOf(order));
  const decision = request?.cancel ? request : await reservedCancellation(tx, order, op);
  const input = decision?.cancel ?? { reason: "other", note: null, by: null, cancelSubscription: false, restock: true };
  return cancelOrderNow(tx, orgId, orderId, input, decision?.actor ?? request?.actor ?? "system", now);
}

export async function settleManualOperation(
  tx: Tx,
  order: OrderRow,
  paymentId: string,
  state: "paid" | "voided" | "declined",
  amount: Amount,
  now: Date,
  chargeId?: string | null,
  request?: Request,
  reconciledCapture?: { operationKey: string; amountMinor: bigint },
): Promise<OrderRow> {
  const { orgId, id } = order;
  if (order.financialStatus !== "authorized") return order;
  if (identity(order).providerPaymentId !== paymentId || amount.currency !== order.currency) return conflict("Authorization mismatch");
  const op = await pending(tx, order);
  if (state === "voided" && amount.minor === order.authorizedMinor)
    return confirmAuthorizationRelease(tx, orgId, id, op?.operation === "order_void" ? null : "canceled by provider", now, request);
  const usingReconciledCapture = state === "paid" && !op && reconciledCapture !== undefined;
  if (state === "voided" || (!usingReconciledCapture && (!op || op.operation !== "order_capture"))) {
    const reason = state === "voided" ? "void amount does not match authorization" : "capture has no matching request";
    return editFlag(tx, order, old => withSegment(old, "Provider settlement ", "Provider settlement " + reason + ", verification required"), now);
  }
  const captureOpKey = op ? op.operationKey : reconciledCapture!.operationKey;
  if (op) {
    if (String(amount.minor) !== op.operationKey.split(":").at(-1)) return conflict("Capture amount mismatch");
    if (order.paymentProvider === "adyen") {
      const [dispatch] = await tx.select({ remoteId: ops.remoteId }).from(ops).where(and(
        eq(ops.orgId, orgId), eq(ops.paymentProvider, "adyen"), eq(ops.providerAccountId, op.providerAccountId),
        eq(ops.merchantAccountId, op.merchantAccountId), eq(ops.operationKey, op.requestDigest), eq(ops.operation, "capture")));
      if (!dispatch || !chargeId || (dispatch.remoteId && dispatch.remoteId !== chargeId)) return conflict("Adyen capture reference mismatch");
    }
  } else if (amount.minor !== reconciledCapture!.amountMinor || amount.minor <= 0n || amount.minor > order.authorizedMinor) {
    return conflict("Capture amount mismatch");
  }
  if (state === "declined") {
    if (op) await mark(tx, op, "refused", now);
    return editFlag(tx, order, current => withSegment(current, "Capture failed", "Capture failed, review before retrying"), now);
  }
  await recordTransaction(tx, order, "capture", captureOpKey, amount.minor, now, chargeId);
  const gift = order.checkoutId ? sumMinor([
    await finishTender(tx, orgId, order.checkoutId, id),
    order.storeCreditMinor > 0n ? await finishStoreCreditTender(tx, orgId, order.checkoutId, id, now) : 0n,
  ]) : 0n;
  const capturedMinor = sumMinor([amount.minor, gift]);
  const attention = withSegment(withSegment(order.attentionReason, expiryPrefix, null), "DDP quote ", null);
  const [paid] = await tx.update(orders).set({ capturedMinor, financialStatus: "paid", updatedAt: now,
    providerChargeId: chargeId ?? order.providerChargeId, stripeChargeId: order.paymentProvider === "stripe" ? chargeId ?? order.stripeChargeId : null, version: sql`${orders.version} + 1`,
    attentionReason: withSegment(attention, "Capture failed", null) }).where(keyOf(order)).returning();
  if (op) await mark(tx, op, "confirmed", now);
  await prepareLandedCostCommit(tx, paid);
  await queueOrderPaid(tx, paid, { timing: "separate", paymentMinor: amount.minor, awaitsStripeRisk: paid.paymentProvider === "stripe" });
  return paid;
}

export async function recordCaptureSaleTax(db: Db, order: OrderRow, deps: CaptureDeps) {
  if (order.financialStatus !== "paid" || !order.checkoutId) return;
  const tax = (order.taxProvider && deps.checkout?.taxFor?.(order.taxProvider)) || deps.checkout?.tax || deps.stripe;
  if (tax) await recordSaleTax(db, tax, order.orgId, order.checkoutId).catch(error =>
    logger.error("tax.capture_sale_failed", error, { orgId: order.orgId, orderId: order.id }));
}

const afterCapture = recordCaptureSaleTax;

function matches(order: OrderRow, payment: Payment) {
  if (order.paymentProvider === "paypal" && payment.state === "paid") {
    return Boolean(payment.chargeId && payment.paymentId === payment.chargeId && payment.sessionId &&
      payment.sessionId === order.providerSessionId && payment.amount.currency === order.currency &&
      (!payment.checkoutId || payment.checkoutId === order.checkoutId));
  }
  return payment.paymentId === order.providerPaymentId && payment.amount.currency === order.currency &&
    (!order.checkoutId || payment.checkoutId === order.checkoutId);
}

export async function reconcileAuthorization(db: Db, order: OrderRow, deps: CaptureDeps) {
  const gateway = await gatewayFor(db, order, deps);
  const paymentId = identity(order).providerPaymentId;
  const result = await gateway.retrievePayment(paymentId, call);
  if (!result.ok || !matches(order, result.value)) return order;
  return applyAuthorization(db, order, deps, result.value);
}

async function applyAuthorization(db: Db, order: OrderRow, deps: CaptureDeps, payment: Payment) {
  const { state, amount, chargeId } = payment;
  const paymentId = identity(order).providerPaymentId;
  const now = deps.now ?? new Date();
  const updated = await withTx(db, async tx => {
    const current = await lockOrder(tx, order.orgId, order.id);
    if (current.financialStatus !== "authorized" || current.providerPaymentId !== paymentId) return current;
    if (state === "expired" && amount.minor === current.authorizedMinor)
      return confirmAuthorizationRelease(tx, order.orgId, order.id, "expired at provider", now);
    if (state === "paid" || state === "voided") return settleManualOperation(tx, current, paymentId, state, amount, now, chargeId);
    return current;
  });
  await afterCapture(db, updated, deps);
  return updated;
}

async function perform(db: Db, orgId: string, ref: string, request: Request, operation: "order_capture" | "order_void") {
  const seen = await findOrder(db, orgId, ref);
  const capture = operation === "order_capture";
  const minor = capture ? request.amountMinor ?? seen.authorizedMinor : seen.authorizedMinor;
  const operationKey = `order:${seen.id}:${request.requestId}:${minor}`;
  const { providerPaymentId: paymentId, ...route } = identity(seen);
  const key = createHash("sha256").update([orgId, operation, operationKey, paymentId].join("/")).digest("hex");
  const expected = capture ? "paid" : "voided";
  const confirmed = async (source: Queryable, order: OrderRow) => {
    if (order.financialStatus !== expected) return false;
    const [completed] = await source.select({ key: ops.operationKey }).from(ops).where(and(eq(ops.orgId, orgId),
      eq(ops.operationKey, operationKey), eq(ops.requestDigest, key), eq(ops.state, "confirmed")));
    return Boolean(completed);
  };
  if (await confirmed(db, seen)) return seen;
  const gateway = await gatewayFor(db, seen, request);
  const reserve = (proof?: Operation): Promise<Reservation> => withTx(db, async tx => {
    const order = await lockOrder(tx, orgId, seen.id);
    // The matching webhook can settle while we wait for the order lock or for a provider read.
    if (await confirmed(tx, order)) return { settled: order };
    if (request.cancel) await checkCancellation(tx, order, request.approval);
    const now = request.now ?? new Date();
    if (order.financialStatus !== "authorized" || order.status === "cancelled" || cancelReservation(order, now) ||
      order.providerPaymentId !== paymentId || order.merchantAccountId !== route.merchantAccountId ||
      order.providerAccountId !== route.providerAccountId || order.paymentProvider !== route.paymentProvider)
      return conflict("Order is not available for authorization settlement");
    const active = await pending(tx, order);
    if (active?.leaseUntil && active.leaseUntil > now) return conflict("Authorization operation in progress");
    if (proof && (active?.operationKey !== proof.operationKey || active.attemptFence !== proof.attemptFence))
      return conflict("Authorization operation changed during reconciliation");
    // A governed cancellation chooses stock, notice and comment effects.
    // Another request must not adopt that choice or replace it with its own.
    if (active?.operation === "order_void" && active.operationKey !== operationKey &&
        (request.cancel || await reservedCancellation(tx, order, active))) {
      return conflict("Another cancellation is waiting for authorization settlement.");
    }
    if (active && !proof) return { reconcile: active };
    const [authorization] = await tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.kind, "authorization"), eq(paymentTransactions.status, "succeeded"),
      eq(paymentTransactions.provider, route.paymentProvider), eq(paymentTransactions.providerAccountId, route.providerAccountId),
      eq(paymentTransactions.merchantAccountId, route.merchantAccountId), eq(paymentTransactions.providerPaymentId, paymentId),
      eq(paymentTransactions.amountMinor, order.authorizedMinor), eq(paymentTransactions.currency, order.currency)));
    if (!authorization || order.capturedMinor || order.refundedMinor) return conflict("Authorization ledger mismatch");
    if (capture && !await validateCapture(tx, order, minor, gateway, now)) {
      await editFlag(tx, order, old => withSegment(old, "DDP quote ", "DDP quote expired or inconsistent, review required"), now);
      return "invalid" as const;
    }
    const leaseUntil = new Date(now.getTime() + 60000);
    if (active) {
      if (active.operation === operation && active.operationKey.endsWith(`:${minor}`)) {
        const [renewed] = await tx.update(ops).set({ state: "sent", attemptFence: active.attemptFence + 1, leaseUntil, updatedAt: now })
          .where(and(eq(ops.orgId, orgId), eq(ops.paymentProvider, route.paymentProvider), eq(ops.providerAccountId, route.providerAccountId),
            eq(ops.merchantAccountId, route.merchantAccountId), eq(ops.operationKey, active.operationKey), eq(ops.attemptFence, active.attemptFence))).returning();
        return renewed ?? conflict("Authorization lease lost");
      }
      if (capture) return conflict("Different authorization operation pending");
      await mark(tx, active, "refused", now);
    }
    const [op] = await tx.insert(ops).values({ ...route, operationKey, operation, requestDigest: key, remoteId: paymentId,
      state: "sent", leaseUntil, createdAt: now, updatedAt: now }).onConflictDoNothing().returning();
    return op ?? conflict("Authorization request already attempted");
  });
  let reservation = await reserve();
  if (typeof reservation === "object" && "reconcile" in reservation) {
    const result = await gateway.retrievePayment(paymentId, call);
    if (!result.ok || !matches(seen, result.value)) return awaitingConfirmation();
    if (result.value.state !== "authorized") {
      const current = await applyAuthorization(db, seen, request, result.value);
      if (current.financialStatus === expected) return current;
      if (current.financialStatus !== "authorized") return conflict("Authorization already settled");
      return awaitingConfirmation();
    }
    if (result.value.amount.minor !== seen.authorizedMinor) return awaitingConfirmation();
    if (route.paymentProvider === "adyen") {
      const [dispatch] = await db.select({ state: ops.state }).from(ops).where(and(eq(ops.orgId, orgId),
        eq(ops.paymentProvider, route.paymentProvider), eq(ops.providerAccountId, route.providerAccountId),
        eq(ops.merchantAccountId, route.merchantAccountId), eq(ops.operationKey, reservation.reconcile.requestDigest)));
      if (dispatch && dispatch.state !== "refused") return awaitingConfirmation();
    }
    reservation = await reserve(reservation.reconcile);
  }
  if (reservation === "invalid") return conflict("DDP quote requires review");
  if ("settled" in reservation) return reservation.settled;
  if ("reconcile" in reservation) return awaitingConfirmation();
  const dispatch = { key: reservation.requestDigest, paymentId };
  const options = { ...call, attemptFence: reservation.attemptFence };
  const result = await (capture ? gateway.capture({ ...dispatch, amount: { minor, currency: seen.currency } }, options)
    : gateway.void(dispatch, options)).catch(() => null);
  const updated = await withTx(db, async tx => {
    const order = await lockOrder(tx, orgId, seen.id);
    if (order.financialStatus !== "authorized") return order;
    const now = request.now ?? new Date();
    const active = await pending(tx, order);
    if (active?.operationKey !== reservation.operationKey || active.attemptFence !== reservation.attemptFence) return order;
    if (result?.ok && matches(order, result.value) && result.value.state === expected && result.value.amount.minor === minor)
      return settleManualOperation(tx, order, paymentId, expected, result.value.amount, now, result.value.chargeId, request);
    const error = result && !result.ok ? result.error : null;
    const refused = error ? (error.kind === "decline" ? error.final : error.kind === "provider" ? !error.unknown : error.outcome === "unsent")
      : result?.ok && matches(order, result.value) && result.value.state === "declined";
    await mark(tx, reservation, refused ? "refused" : "unknown", now);
    return refused ? "declined" : "pending";
  });
  if (updated === "pending") return awaitingConfirmation();
  if (updated === "declined") return conflict("Authorization operation declined");
  if (updated.financialStatus !== expected) return conflict("Authorization result needs review");
  await afterCapture(db, updated, request);
  return updated;
}

export const captureAuthorizedOrder = (db: Db, orgId: string, ref: string, request: Request) =>
  perform(db, orgId, ref, request, "order_capture");
export const voidAuthorizedOrder = (db: Db, orgId: string, ref: string, request: Request) =>
  perform(db, orgId, ref, request, "order_void");
