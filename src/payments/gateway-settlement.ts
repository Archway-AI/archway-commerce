import { and, eq, isNotNull, isNull, or, inArray } from "drizzle-orm";
import { ensureOrder, settlePayment } from "../checkout/orders.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { carts, checkouts, orders, paymentSnapshots as snapshots, providerOperations as ops } from "../db/schema.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { minorAsNumber, subtractMinor } from "../money/money.ts";
import { settlePaidMitClaim } from "../subscriptions/mit-scheduler.ts";
import { settleDirectRefund } from "./braintree-settlement.ts";
import { cardOperations, onRoute } from "./card-operations.ts";
import {
  CHECKOUT_RELEASE_FAILED_ERROR,
  isPayPalPostCaptureMismatchCode,
  isPayPalShippingVerified,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  paypalOperationDigest,
  paypalRequestSnapshotId,
  paypalResponseSnapshotId,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  RECONCILED_VOID_PENDING_ERROR,
  serializePayPalOperation,
} from "./paypal-adapter.ts";
import type { Payment, Refund, Route } from "./port.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function reconcileManualCheckout(tx: Tx, route: Route, payment: Payment, now: Date) {
  const { paymentId, checkoutId, state, amount } = payment;
  if (!paymentId) throw new Error("Missing payment reference");
  const validCheckoutId = checkoutId && UUID_RE.test(checkoutId) ? checkoutId : null;
  let [order] = validCheckoutId
    ? await tx.select().from(orders).where(and(
      eq(orders.orgId, route.orgId), eq(orders.checkoutId, validCheckoutId), eq(orders.paymentProvider, route.paymentProvider),
      eq(orders.providerAccountId, route.accountId), eq(orders.merchantAccountId, route.merchantAccountId),
      eq(orders.providerPaymentId, paymentId))).for("update")
    : [];
  if (!order && route.paymentProvider === "paypal" && payment.chargeId) {
    const candidates = await tx.select().from(orders).where(and(
      eq(orders.orgId, route.orgId), eq(orders.paymentProvider, "paypal"),
      eq(orders.providerAccountId, route.accountId), eq(orders.merchantAccountId, route.merchantAccountId),
      validCheckoutId ? eq(orders.checkoutId, validCheckoutId) : undefined,
      payment.sessionId ? eq(orders.providerSessionId, payment.sessionId) : eq(orders.providerChargeId, payment.chargeId),
    )).limit(2).for("update");
    if (candidates.length === 1 && candidates[0].captureMethod !== "automatic" &&
        (!candidates[0].providerChargeId || candidates[0].providerChargeId === payment.chargeId)) {
      order = candidates[0];
    }
  }
  if (!order || order.captureMethod === "automatic") return false;
  if (route.paymentProvider === "paypal" && order.providerSessionId !== payment.sessionId)
    throw new Error("PayPal authorization session mismatch");
  if (order.financialStatus === "authorized" && (state === "paid" || state === "voided" || state === "expired" ||
    (route.paymentProvider === "paypal" && state === "declined"))) {
    const { settleManualOperation } = await import("../orders/capture.ts");
    await settleManualOperation(tx, order, order.providerPaymentId ?? paymentId, state === "expired" ? "voided" : state, amount, now, payment.chargeId);
  }
  return true;
}

export function settleGatewayCheckout(db: Db, route: Route, payment: Payment, now: Date, opts?: { shippingVerified?: boolean }) {
  return withTx(db, tx => applyGatewayCheckout(tx, route, payment, now, opts), { orgId: route.orgId });
}

async function hasFrozenPayPalShipping(
  tx: Tx,
  route: Route,
  sessionId: string,
  bound: { giftDeliveryAddress: unknown; lines: unknown },
): Promise<boolean> {
  const [createOp] = await tx.select({ requestDigest: ops.requestDigest }).from(ops).where(and(
    onRoute(route),
    eq(ops.operation, "createSession"),
    eq(ops.remoteId, sessionId),
  )).limit(1);
  if (createOp) {
    const [reqSnap] = await tx.select({ money: snapshots.money }).from(snapshots).where(and(
      eq(snapshots.orgId, route.orgId),
      eq(snapshots.id, paypalRequestSnapshotId(createOp.requestDigest)),
    )).limit(1);
    const req = reqSnap?.money as Record<string, unknown> | undefined;
    if (req?.shippingRequired === false && !bound.giftDeliveryAddress) return false;
    if (req?.shippingRequired === true || (req?.shippingAddress != null && typeof req.shippingAddress === "object")) {
      return true;
    }
  }
  if (bound.giftDeliveryAddress != null) return true;
  if (Array.isArray(bound.lines) && bound.lines.some((l) => Boolean((l as { requiresShipping?: unknown } | null)?.requiresShipping))) {
    return true;
  }
  return false;
}

async function clearPayPalConfirmSchedule(tx: Tx, route: Route, checkoutId: string, paymentId: string, now: Date) {
  const key = UUID_RE.test(checkoutId) ? `paypal_confirm_${checkoutId}` : null;
  await tx.update(ops).set({
    leaseUntil: null,
    nextDueAt: null,
    updatedAt: now,
  }).where(and(
    onRoute(route),
    eq(ops.operation, "confirm"),
    eq(ops.state, "confirmed"),
    isNotNull(ops.nextDueAt),
    key ? or(eq(ops.operationKey, key), eq(ops.remoteId, paymentId)) : eq(ops.remoteId, paymentId),
  ));
}

export async function applyGatewayCheckout(tx: Tx, route: Route, payment: Payment, now: Date, opts?: { shippingVerified?: boolean }) {
  const { orgId, paymentProvider } = route;
  const { sessionId, checkoutId, paymentId, amount, state } = payment;
  if (paymentProvider !== "nmi" && paymentProvider !== "authorizenet" && paymentProvider !== "paypal") throw new Error("Gateway route mismatch");
  if (state === "processing" && paymentProvider !== "paypal") return;
  if (!sessionId || !paymentId) throw new Error("Missing payment reference");
  if (await reconcileManualCheckout(tx, route, payment, now)) {
    if (paymentProvider === "paypal") await clearPayPalConfirmSchedule(tx, route, checkoutId, paymentId, now);
    return;
  }
  if (paymentProvider === "paypal") {
    const [bound] = await tx.select({
      capture: checkouts.captureMethod,
      giftDeliveryAddress: checkouts.giftDeliveryAddress,
      lines: checkouts.lines,
      providerPaymentId: checkouts.providerPaymentId,
    }).from(checkouts)
      .where(and(onRoute(route, checkouts), eq(checkouts.id, checkoutId), eq(checkouts.providerSessionId, sessionId),
        eq(checkouts.currency, amount.currency), or(isNull(checkouts.providerPaymentId), eq(checkouts.providerPaymentId, paymentId))))
      .limit(1);
    if (!bound || (state === "paid" && bound.capture !== "automatic") || (state === "authorized" && bound.capture === "automatic"))
      throw new Error("PayPal order binding mismatch");
    // Global lock order: orders (locked above in reconcileManualCheckout) -> provider_operations -> checkouts.
    const operationKey = `paypal_confirm_${checkoutId}`;
    const requestDigest = paypalOperationDigest(route, "confirm", operationKey, { sessionId });
    const lockedOps = await tx.select().from(ops).where(and(
      onRoute(route),
      eq(ops.operation, "confirm"),
      or(eq(ops.operationKey, operationKey), eq(ops.remoteId, paymentId)),
    )).orderBy(ops.operationKey).for("update");
    if (lockedOps.some((o) =>
      o.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR
      || (o.state === "refused" && (o.lastErrorCode === "reconciled_refunded" || o.lastErrorCode === "reconciled_voided")),
    )) {
      return;
    }
    const existingOp = lockedOps.find((o) => o.operationKey === operationKey && o.requestDigest === requestDigest);
    const mismatchOp = lockedOps.find((o) =>
      o.state !== "confirmed" && (
        isPayPalPostCaptureMismatchCode(o.lastErrorCode)
        || o.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR
        || o.lastErrorCode === RECONCILED_VOID_PENDING_ERROR
        || o.lastErrorCode === RECONCILED_REFUND_FAILED_ERROR
      ),
    );
    const bindCheckoutPayment = async () => {
      if (bound.providerPaymentId === paymentId) return;
      const [updated] = await tx.update(checkouts).set({ providerPaymentId: paymentId })
        .where(and(onRoute(route, checkouts), eq(checkouts.id, checkoutId), eq(checkouts.providerSessionId, sessionId),
          eq(checkouts.currency, amount.currency), or(isNull(checkouts.providerPaymentId), eq(checkouts.providerPaymentId, paymentId))))
        .returning({ id: checkouts.id });
      if (!updated) throw new Error("PayPal order binding mismatch");
    };
    const shippingVerified = Boolean(opts?.shippingVerified) || isPayPalShippingVerified(payment);
    if (
      mismatchOp &&
      !shippingVerified &&
      (state === "paid" || state === "authorized" || state === "processing")
    ) {
      await tx.update(ops).set({
        ...(mismatchOp.remoteId ? {} : { remoteId: paymentId }),
        ...(mismatchOp.lastErrorCode === PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING && !mismatchOp.nextDueAt ? { nextDueAt: now } : {}),
        updatedAt: now,
      }).where(and(onRoute(route), eq(ops.operationKey, mismatchOp.operationKey), eq(ops.operation, "confirm")));
      await bindCheckoutPayment();
      return;
    }
    await tx.insert(snapshots).values({
      orgId,
      id: paypalRequestSnapshotId(requestDigest),
      money: { operation: "confirm", sessionId },
      currency: amount.currency,
      lines: [],
      tax: {},
      createdAt: now,
    }).onConflictDoNothing();
    const alreadyConfirmed = existingOp?.state === "confirmed"
      && existingOp.remoteId === paymentId
      && !isPayPalPostCaptureMismatchCode(existingOp.lastErrorCode);
    if (
      !shippingVerified &&
      !alreadyConfirmed &&
      (state === "paid" || state === "authorized" || state === "processing") &&
      await hasFrozenPayPalShipping(tx, route, sessionId, bound)
    ) {
      if (!existingOp) {
        await tx.insert(ops).values({
          orgId, paymentProvider, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
          operationKey, operation: "confirm", remoteId: paymentId, requestDigest, state: "unknown",
          lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING, nextDueAt: now, createdAt: now, updatedAt: now,
        }).onConflictDoNothing();
      } else if (existingOp.state !== "refused") {
        await tx.update(ops).set({
          state: "unknown",
          remoteId: existingOp.remoteId ?? paymentId,
          leaseUntil: null,
          lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
          nextDueAt: now,
          updatedAt: now,
        }).where(and(
          onRoute(route), eq(ops.operationKey, operationKey), eq(ops.operation, "confirm"),
          eq(ops.requestDigest, requestDigest), inArray(ops.state, ["prepared", "sent", "unknown"]),
        ));
      }
      await bindCheckoutPayment();
      return;
    }
    if (state === "processing") {
      if (!existingOp) {
        await tx.insert(ops).values({
          orgId, paymentProvider, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
          operationKey, operation: "confirm", remoteId: paymentId, requestDigest, state: "unknown",
          lastErrorCode: PAYPAL_CAPTURE_PENDING_ERROR, nextDueAt: now, createdAt: now, updatedAt: now,
        }).onConflictDoNothing();
      } else if (existingOp.state !== "confirmed") {
        await tx.update(ops).set({
          state: "unknown", remoteId: paymentId, leaseUntil: null,
          lastErrorCode: PAYPAL_CAPTURE_PENDING_ERROR, nextDueAt: existingOp.nextDueAt ?? now, updatedAt: now,
        }).where(and(
          onRoute(route), eq(ops.operationKey, operationKey), eq(ops.operation, "confirm"),
          eq(ops.requestDigest, requestDigest), inArray(ops.state, ["prepared", "sent", "unknown"]),
        ));
      }
      await bindCheckoutPayment();
      return;
    }
    await tx.insert(snapshots).values({
      orgId,
      id: paypalResponseSnapshotId(requestDigest),
      money: { value: serializePayPalOperation(payment) },
      currency: amount.currency,
      lines: [],
      tax: {},
      createdAt: now,
    }).onConflictDoNothing();
    if (!existingOp) {
      await tx.insert(ops).values({
        orgId, paymentProvider, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
        operationKey, operation: "confirm", remoteId: paymentId, requestDigest, state: "confirmed",
        createdAt: now, updatedAt: now,
      }).onConflictDoNothing();
    } else {
      await tx.update(ops).set({
        state: "confirmed", remoteId: paymentId, leaseUntil: null, lastErrorCode: null, updatedAt: now,
      }).where(and(
        onRoute(route), eq(ops.operationKey, operationKey), eq(ops.operation, "confirm"),
        eq(ops.requestDigest, requestDigest), inArray(ops.state, ["prepared", "sent", "unknown", "confirmed"]),
      ));
    }
    await bindCheckoutPayment();
  }
  const [checkout] = await tx.select({ email: carts.buyerEmail, status: checkouts.status,
    capture: checkouts.captureMethod, total: checkouts.totalMinor, gift: checkouts.giftCardMinor }).from(checkouts)
    .innerJoin(carts, and(eq(carts.orgId, orgId), eq(carts.id, checkouts.cartId)))
    .where(and(onRoute(route, checkouts), eq(checkouts.id, checkoutId), eq(checkouts.providerSessionId, sessionId),
      eq(checkouts.providerPaymentId, paymentId), eq(checkouts.currency, amount.currency)));
  if (checkout?.total == null || (checkout.capture === "automatic" && checkout.gift !== 0n) || subtractMinor(checkout.total, checkout.gift) !== amount.minor) throw new Error("Gateway checkout identity mismatch");
  if (state === "processing") return;
  if (state === "declined" || state === "voided" || state === "expired") {
    const released = checkout.status === "open" && await releaseCheckout(tx, orgId, checkoutId, undefined, undefined, paymentId);
    if (!released) {
      const [order] = await tx.select({ orgId: orders.orgId, id: orders.id }).from(orders).where(and(
        eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId), eq(orders.paymentProvider, paymentProvider),
        eq(orders.providerAccountId, route.accountId), eq(orders.merchantAccountId, route.merchantAccountId),
        eq(orders.providerPaymentId, paymentId))).for("update");
      const prefix = paymentProvider + " settlement requires review";
      if (order) await editFlag(tx, order, current => withSegment(current, prefix, prefix + " (" + state + ")"), now);
    }
    if (paymentProvider === "paypal") await clearPayPalConfirmSchedule(tx, route, checkoutId, paymentId, now);
    return;
  }
  if (state === "authorized" && checkout.capture === "automatic") {
    if (paymentProvider === "paypal") await clearPayPalConfirmSchedule(tx, route, checkoutId, paymentId, now);
    return;
  }
  if (state !== "paid" && state !== "authorized") throw new Error("Unexpected payment state");
  const [confirmed] = await tx.select({ key: ops.operationKey }).from(ops).where(and(onRoute(route),
    eq(ops.operation, "confirm"), eq(ops.remoteId, paymentId), eq(ops.state, "confirmed"),
    or(isNull(ops.lastErrorCode), inArray(ops.lastErrorCode, ["search_0", "search_1", "search_2"]))));
  if (!confirmed) throw new Error("Payment has no confirmed operation");
  const ctx = { orgId, route, eventId: `${paymentProvider}:${paymentId}:${state}`, now };
  const placed = await ensureOrder(tx, ctx, {
    id: sessionId, client_reference_id: checkoutId, metadata: { org_id: orgId }, payment_intent: paymentId,
    payment_status: state === "authorized" ? "unpaid" : "paid", authorizationExpiresAt: payment.authorizationExpiresAt,
    customer_email: checkout.email, customer_details: null, charge_id: payment.chargeId,
    amount_total: minorAsNumber(amount.minor), currency: amount.currency,
  }, { livemode: route.live, settledBy: true });
  if (!placed) throw new Error("Missing checkout");
  if (!placed.created && state === "paid") await settlePayment(tx, ctx, placed.order.id, { sessionId, paymentIntent: paymentId },
    amount.minor, "succeeded", amount.currency);
  if (paymentProvider === "paypal") await clearPayPalConfirmSchedule(tx, route, checkoutId, paymentId, now);
}

export async function applyGatewayResult(tx: Tx, route: Route, key: string, result: Payment | Refund, now: Date) {
  const record = await cardOperations(tx, route, () => now).read(eq(ops.operationKey, key));
  if (!record) throw new Error("Unknown gateway operation");
  const { op, facts } = record;
  if ("status" in result) {
    if (op.operation !== "refund" || result.id !== op.remoteId || result.paymentId !== facts.parentId)
      throw new Error("Refund identity mismatch");
    if (result.status === "pending") return;
    await settleDirectRefund(tx, { kind: "refund", eventId: key, occurredAt: now.toISOString(), route, version: 1,
      providerRefundId: result.id, providerPaymentId: result.paymentId, refund: result }, now);
  } else if (op.operation === "chargeMit") {
    if (result.state === "paid" && facts.cycleId)
      await settlePaidMitClaim(tx, route.orgId, facts.cycleId, op.attemptFence, route, result, now);
  } else {
    await applyGatewayCheckout(tx, route, result, now);
  }
}
