import { and, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { providerOperations as ops } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { GATEWAY_SEARCH_BACKOFF_MINUTES, onRoute } from "./card-operations.ts";
import { applyGatewayResult } from "./gateway-settlement.ts";
import type { verifyDelivery } from "./gateway-webhook.ts";
import type { PaymentGatewayPort } from "./port.ts";
import { checkAuthorizeNetDecision } from "./authorizenet-settlement.ts";
import { settleNmiDispute } from "./nmi-settlement.ts";
import { REVERSAL_CLAIM_OPERATION } from "./paypal-adapter.ts";

export type GatewayDelivery = Extract<ReturnType<typeof verifyDelivery>, { ok: true }>["events"][number] & { live: boolean };
const options = { timeoutMs: 5000, retries: 1 } as const;

export async function gatewayEffect(db: Db, gateway: PaymentGatewayPort, event: GatewayDelivery) {
  const { route } = gateway;
  if (event.kind === "billing" || event.kind === "ignored") throw new Error("Unexpected gateway receipt");
  if (event.amount) {
    if (!/^\d+$/.test(String(event.amount.minor))) throw new Error("Invalid gateway amount");
    event.amount.minor = BigInt(event.amount.minor);
  }
  if (event.kind === "dispute") {
    const payment = await gateway.retrievePayment(event.providerPaymentId, options);
    if (!payment.ok || payment.value.paymentId !== event.providerPaymentId) throw new Error("Unknown disputed transaction");
    return (tx: Tx) => settleNmiDispute(tx, route, event, new Date());
  }
  const refund = event.kind === "refund";
  const id = refund ? event.providerRefundId : event.providerPaymentId;
  const rows = await db.select().from(ops).where(and(onRoute(route), eq(ops.remoteId, id),
    inArray(ops.operation, refund ? ["refund"] : ["confirm", "chargeMit"]))).limit(2);
  if (rows.length !== 1) throw new Error("Unknown gateway transaction");
  const op = rows[0];
  const read = !refund && op.lastErrorCode !== "held_for_review" && op.operation === "confirm"
    ? await gateway.retrievePayment(id, options) : await gateway.findOperation(op.operationKey, options);
  if (!read.ok || !read.value) throw new Error("Gateway read unavailable");
  const result = read.value;
  if (refund !== ("status" in result) || (event.providerPaymentId && result.paymentId !== event.providerPaymentId) ||
      (event.amount && (event.amount.currency !== result.amount.currency || event.amount.minor !== result.amount.minor)))
    throw new Error("Gateway receipt mismatch");
  if (route.paymentProvider === "authorizenet") checkAuthorizeNetDecision(event, result);
  return (tx: Tx) => applyGatewayResult(tx, route, op.operationKey, result, new Date());
}

const delays = GATEWAY_SEARCH_BACKOFF_MINUTES.slice(1);
export async function pollGatewayOperations(db: Db, gateway: PaymentGatewayPort, now: Date, stopped: () => boolean) {
  const { route } = gateway;
  if (route.paymentProvider !== "nmi" && route.paymentProvider !== "authorizenet") return;
  const due = await db.select().from(ops).where(and(
    onRoute(route),
    ne(ops.operation, REVERSAL_CLAIM_OPERATION),
    lte(ops.nextDueAt, now),
    inArray(ops.state, ["sent", "unknown", "confirmed"]),
  )).orderBy(ops.nextDueAt).limit(25);
  for (const op of due) {
    if (stopped()) return;
    const where = and(onRoute(route), eq(ops.operationKey, op.operationKey), eq(ops.attemptFence, op.attemptFence));
    try {
      const read = await gateway.findOperation(op.operationKey, options);
      if (read.ok && read.value) {
        const result = read.value;
        await withTx(db, async tx => {
          await applyGatewayResult(tx, route, op.operationKey, result, now);
          const pending = "state" in result
            ? result.state === "processing" || result.state === "authorized" || result.settlementPending
            : result.status === "pending";
          await tx.update(ops).set({ nextDueAt: pending ? new Date(now.getTime() + 900_000) : null }).where(where);
        }, { orgId: route.orgId });
        continue;
      }
      const conflict = !read.ok && read.error.code === "conflict";
      const held = op.lastErrorCode === "held_for_review";
      const index = delays.findIndex((_, i) => op.lastErrorCode === "search_" + i) + 1;
      const delay = held ? 15 : conflict ? null : delays[index];
      if (!delay) logger.warn("gateway.payment_attention", { orgId: route.orgId, provider: route.paymentProvider, operation: op.operation });
      await db.update(ops).set({
        lastErrorCode: held ? "held_for_review" : delay ? "search_" + index : conflict ? "conflict" : "manual_review",
        nextDueAt: delay ? new Date(now.getTime() + delay * 60_000) : null,
      }).where(and(where, eq(ops.state, op.state), lte(ops.nextDueAt, now)));
    } catch {
      logger.warn("gateway.reconciliation_failed", { orgId: route.orgId, provider: route.paymentProvider, operation: op.operation });
      await db.update(ops).set({ nextDueAt: sql`now() + interval '5 minutes'` }).where(and(where, lte(ops.nextDueAt, now)));
    }
  }
}
