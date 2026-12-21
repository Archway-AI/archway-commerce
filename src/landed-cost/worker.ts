import { and, asc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { landedCostOperations as ops, landedCostQuotes, orders, refunds } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { lockOrder, type OrderRow } from "../orders/common.ts";
import type { Failure } from "../payments/port.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { releaseLandedCost } from "./gate-actions.ts";
import { forOrder, orderPort, prepareLandedCostCancel } from "./operations.ts";
import type { LandedCostPort } from "./port.ts";
import type { ZonosLandedCostPort } from "./zonos-adapter.ts";

type Op = typeof ops.$inferSelect;
type Outcome = { state: "confirmed" | "unknown" | "refused"; remoteId?: string; guaranteed?: boolean; code?: string };
const options = { timeoutMs: 2500, retries: 0 } as const;
const pending = () => inArray(ops.state, ["prepared", "sent", "unknown"]);
const due = (now: Date) => and(inArray(ops.operation, ["commit", "cancel", "drawback"]),
  pending(), or(isNull(ops.leaseUntil), lte(ops.leaseUntil, now)),
  or(isNull(ops.nextDueAt), lte(ops.nextDueAt, now)));
const operation = (op: Op) => and(eq(ops.orgId, op.orgId), eq(ops.landedCostProvider, op.landedCostProvider),
  eq(ops.landedCostAccountId, op.landedCostAccountId), eq(ops.operationKey, op.operationKey));
const match = (op: Op) => and(operation(op), eq(ops.attemptFence, op.attemptFence));

function failure(error: Failure): Outcome {
  return { state: error.kind === "retryable" || (error.kind === "provider" && error.unknown) ? "unknown" : "refused", code: error.code };
}

async function lookup(port: LandedCostPort, orderId: string) {
  const zonos = port as Partial<ZonosLandedCostPort>;
  return zonos.findOrder?.({ orderId }, options);
}

async function send(port: LandedCostPort, order: OrderRow, op: Op, deadline: number, quote?: typeof landedCostQuotes.$inferSelect): Promise<Outcome> {
  const key = op.operationKey;
  if (op.operation === "commit") {
    if (!quote?.remoteQuoteId || !quote.expiresAt) return { state: "refused", code: "missing_quote" };
    if (op.state !== "prepared" || key.split(":").length > 3) {
      const found = await lookup(port, order.id);
      if (!found || !found.ok) return { state: Date.now() >= deadline ? "refused" : "unknown", code: "lookup_failed" };
      if (found.value) {
        const { orderRef, guaranteed, landedCostId, status } = found.value;
        if (!orderRef || status !== "OPEN" || landedCostId !== quote.remoteQuoteId) return { state: "refused", code: "conflict" };
        return { state: "confirmed", remoteId: orderRef, guaranteed };
      }
    }
    if (Date.now() >= deadline) return { state: "refused", code: "expired" };
    const result = await port.commit({ key, orderId: order.id, snapshotId: quote.id, quoteId: quote.remoteQuoteId,
      quoteExpiresAt: quote.expiresAt.toISOString() }, options);
    if (!result.ok) return failure(result.error);
    return result.value.orderRef ? { state: "confirmed", remoteId: result.value.orderRef, guaranteed: result.value.guaranteed }
      : { state: "unknown", code: "missing_reference" };
  }
  let orderRef = order.landedCostOrderRef;
  if (op.operation === "cancel") {
    if (!orderRef) {
      const found = await lookup(port, order.id);
      if (!found || !found.ok) return { state: "unknown", code: "lookup_failed" };
      if (!found.value) return { state: "confirmed" };
      orderRef = found.value.orderRef;
    }
    if (!orderRef) return { state: "unknown", code: "missing_reference" };
    const result = await port.cancel({ key, orderRef }, options);
    return result.ok ? { state: "confirmed", remoteId: orderRef } : failure(result.error);
  }
  if (!port.requestDrawback || !orderRef) return { state: "refused", code: "missing_drawback" };
  const [, refundId, duty, tax] = key.split(":");
  const result = await port.requestDrawback({ key, orderRef, refundId, currency: order.currency,
    dutyMinor: BigInt(duty), importTaxMinor: BigInt(tax) }, options);
  if (!result.ok) return failure(result.error);
  return { state: result.value.state === "confirmed" ? "confirmed" : "unknown", remoteId: result.value.drawbackRef };
}

async function finish(tx: Tx, order: OrderRow, op: Op, result: Outcome, deadline: number) {
  const now = new Date();
  const delay = [1, 5, 30, 120][Math.min(3, op.attemptFence - 2)];
  const nextDueAt = result.state === "unknown" ? new Date(Math.min(deadline, now.getTime() + delay * 60_000)) : null;
  const [written] = await tx.update(ops).set({ state: result.state, remoteId: result.remoteId ?? op.remoteId,
    leaseUntil: null, nextDueAt, lastErrorCode: result.code ?? null, updatedAt: now })
    .where(and(match(op), eq(ops.state, "sent"))).returning();
  if (!written) return;
  if (result.state === "refused") {
    const prefix = op.operation === "commit" ? "landed_cost:" : `landed_cost_${op.operation}:`;
    await editFlag(tx, order, flag => withSegment(flag, prefix, `${prefix} ${op.operation} failed, review required`), now);
  }
  if (op.operation === "commit" && result.state === "confirmed") {
    await tx.update(orders).set({ landedCostOrderRef: result.remoteId, landedCostGuaranteed: result.guaranteed })
      .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
    if (order.status === "cancelled") await prepareLandedCostCancel(tx, order);
    else await releaseLandedCost(tx, order, "archway:gate");
  }
}

async function claim(tx: Tx, candidate: Op) {
  const now = new Date();
  const order = await lockOrder(tx, candidate.orgId, candidate.orderId!);
  if (order.landedCostAccountId !== candidate.landedCostAccountId || order.landedCostMode !== "ddp") return;
  const [op] = await tx.select().from(ops).where(and(match(candidate), due(now))).for("update");
  if (!op) return;
  let quote: typeof landedCostQuotes.$inferSelect | undefined;
  let deadline = Infinity;
  let refusal: string | undefined;
  if (op.operation === "commit") {
    if (order.status === "cancelled") return prepareLandedCostCancel(tx, order);
    if (order.financialStatus === "pending" || order.financialStatus === "authorized") {
      await tx.update(ops).set({ nextDueAt: new Date(now.getTime() + 60_000) }).where(match(op));
      return;
    }
    if (order.financialStatus === "voided" || order.financialStatus === "refunded") return prepareLandedCostCancel(tx, order);
    const quoteId = op.operationKey.split(":")[2] ?? order.landedCostQuoteId;
    if (quoteId) [quote] = await tx.select().from(landedCostQuotes).where(and(eq(landedCostQuotes.orgId, order.orgId),
      eq(landedCostQuotes.checkoutId, order.checkoutId!), eq(landedCostQuotes.id, quoteId),
      eq(landedCostQuotes.landedCostAccountId, op.landedCostAccountId)));
    const hours = (await currentShopSettings(tx, order.orgId)).landedCost.commitDeadlineHours;
    deadline = Math.min(quote?.expiresAt?.getTime() ?? 0, op.createdAt.getTime() + hours * 3600_000);
    if (op.state === "prepared" && now.getTime() >= deadline) refusal = "expired";
  } else if (op.operation === "cancel") {
    const [busy] = await tx.select().from(ops).where(and(forOrder(order), eq(ops.operation, "commit"),
      eq(ops.lastErrorCode, "cancelled"), gt(ops.leaseUntil, now))).limit(1);
    if (busy) return;
  } else {
    const [refund] = await tx.select().from(refunds).where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id),
      eq(refunds.id, op.operationKey.split(":")[1])));
    if (refund?.status === "pending") {
      await tx.update(ops).set({ nextDueAt: new Date(now.getTime() + 60_000) }).where(match(op));
      return;
    }
    if (refund?.status !== "succeeded") refusal = "refund_failed";
  }
  const [sent] = await tx.update(ops).set({ state: "sent", attemptFence: op.attemptFence + 1,
    leaseUntil: new Date(now.getTime() + 60_000), updatedAt: now }).where(match(op)).returning();
  if (refusal) return finish(tx, order, sent, { state: "refused", code: refusal }, deadline);
  let port: LandedCostPort;
  try { port = await orderPort(tx, order); }
  catch { return finish(tx, order, sent, { state: "refused", code: "configuration" }, deadline); }
  return { order, op, sent, quote, port, deadline };
}

export async function sweepLandedCost(db: Db, orgId: string, until = Date.now() + 50_000) {
  const batch = await withTx(db, tx => tx.select().from(ops).where(and(eq(ops.orgId, orgId), due(new Date())))
    .orderBy(asc(ops.nextDueAt), asc(ops.createdAt)).limit(50), { orgId });
  for (const candidate of batch) {
    if (Date.now() + 5000 >= until) break;
    try {
      const attempt = await withTx(db, tx => claim(tx, candidate), { orgId });
      if (!attempt) continue;
      const { order, op, sent, quote, port, deadline } = attempt;
      const result = await send(port, order, op, deadline, quote).catch((): Outcome => ({ state: "unknown", code: "transport" }));
      await withTx(db, async tx => finish(tx, await lockOrder(tx, orgId, order.id), sent, result, deadline), { orgId });
    } catch (err) {
      const now = new Date();
      await withTx(db, async tx => {
        await tx.update(ops).set({ nextDueAt: new Date(now.getTime() + 300_000), updatedAt: now })
          .where(and(operation(candidate), pending()));
      }, { orgId }).catch(() => logger.warn("landed_cost.backoff_failed", { orgId, orderId: candidate.orderId }));
      logger.warn("landed_cost.operation_failed", { orgId, orderId: candidate.orderId, operation: candidate.operation,
        errorType: err instanceof Error ? err.name : "unknown" });
    }
  }
}
