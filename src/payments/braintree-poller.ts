import { and, asc, desc, eq, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { releaseCheckout } from "../checkout/release.ts";
import type { Db } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, orders, providerOperations as ops, refunds, subscriptionCycleCharges as claims } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { mitAttemptKey, settlePaidMitClaim } from "../subscriptions/mit-scheduler.ts";
import type { PaymentGatewayPort, Route } from "./port.ts";
import type { CommerceBraintree } from "./braintree-adapter.ts";
import { BRAINTREE_AMBIGUOUS_REFUND_ERROR, operationStore, scoped } from "./braintree-operations.ts";
import { LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, settleDirectRefund } from "./braintree-settlement.ts";
import {
  analyzeReversalHistory,
  CHECKOUT_RELEASE_FAILED_ERROR,
  escapeSqlLike,
  parseReversalClaimKey,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  RECONCILED_VOID_PENDING_ERROR,
  REVERSAL_CLAIM_OPERATION,
  reversalClaimKey,
} from "./paypal-adapter.ts";

export const BRAINTREE_SETTLEMENT_DECLINED_ERROR = "settlement_declined";

const options = { timeoutMs: 10_000, retries: 1 } as const;
const interval = 5 * 60_000;
const escalation = 15 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function finishReconciledBraintreeReversal(
  db: Db,
  orgId: string,
  route: Route,
  where: ReturnType<typeof and>,
  op: { operationKey: string; remoteId: string | null; facts: { checkoutId?: string } },
  now: Date,
  nextDueAt: Date,
  opts: { reconciledErrorCode?: string; claimKeysToRetire?: readonly string[] } = {},
) {
  const reconciledErrorCode = opts.reconciledErrorCode ?? "reconciled_refunded";
  const claimKeysToRetire = [...new Set(opts.claimKeysToRetire ?? [])];
  const ORDER_PLACED_RETRY = Symbol("order_placed_retry");
  const runTx = () => db.transaction(async (tx) => {
    // Global lock order: orders -> provider_operations sorted by operationKey -> (customers -> carts ->) checkouts.
    const [placedOrder] = op.facts.checkoutId
      ? await tx.select().from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, op.facts.checkoutId))).for("update")
      : [];
    const keysToLock = [op.operationKey, ...claimKeysToRetire].sort();
    await tx.select({ key: ops.operationKey }).from(ops).where(and(
      scoped(route, ops),
      inArray(ops.operationKey, keysToLock),
    )).orderBy(asc(ops.operationKey)).for("update");
    if (claimKeysToRetire.length > 0) {
      await tx.update(ops).set({
        state: "confirmed",
        lastErrorCode: null,
        leaseUntil: null,
        nextDueAt: null,
        updatedAt: now,
      }).where(and(
        scoped(route, ops),
        eq(ops.operation, REVERSAL_CLAIM_OPERATION),
        inArray(ops.operationKey, claimKeysToRetire),
      ));
    }
    await tx.update(ops).set({
      state: "refused",
      lastErrorCode: reconciledErrorCode,
      leaseUntil: null,
      nextDueAt: null,
      updatedAt: now,
    }).where(where);
    if (!op.facts.checkoutId) return;
    const released = await releaseCheckout(tx, orgId, op.facts.checkoutId, undefined, undefined, op.remoteId ?? undefined);
    if (released) return;
    const [chk] = await tx.select({ status: checkouts.status }).from(checkouts)
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, op.facts.checkoutId))).limit(1);
    if (chk?.status === "open") {
      logger.warn("braintree.checkout_release_failed", {
        orgId,
        provider: "braintree",
        operationKey: op.operationKey,
        checkoutId: op.facts.checkoutId,
        remoteId: op.remoteId,
      });
      await tx.update(ops).set({
        state: "unknown",
        lastErrorCode: CHECKOUT_RELEASE_FAILED_ERROR,
        nextDueAt,
        updatedAt: now,
      }).where(where);
    } else if (chk?.status === "completed") {
      if (!placedOrder) throw ORDER_PLACED_RETRY;
      const prefix = "Braintree payment reversed after order placement";
      await editFlag(tx, placedOrder, (current) => withSegment(current, prefix, `${prefix}. Review manually.`), now);
    }
  });
  try {
    await runTx();
  } catch (err) {
    if (err !== ORDER_PLACED_RETRY) throw err;
    await runTx();
  }
}

export function isBraintreeGateway(g: PaymentGatewayPort): g is CommerceBraintree {
  return g.route.paymentProvider === "braintree" && "inspect" in g && typeof g.inspect === "function";
}

function checkScope(gateway: CommerceBraintree, orgId: string) {
  if (gateway.route.orgId !== orgId || gateway.route.paymentProvider !== "braintree" || (orgInScope() && orgInScope() !== orgId))
    throw new Error("Invalid Braintree poll scope");
}

export function reconcileUnknownBraintreeMitClaim(db: Db, gateway: CommerceBraintree, orgId: string, claimId: string, now: Date) {
  checkScope(gateway, orgId);
  const { route } = gateway;
  return withOrg(orgId, async () => {
    const [claim] = await db
      .select()
      .from(claims)
      .where(
        and(
          eq(claims.orgId, orgId),
          eq(claims.id, claimId),
          eq(claims.billingEngine, "archway_mit"),
          eq(claims.paymentProvider, "braintree"),
          eq(claims.providerAccountId, route.accountId),
          eq(claims.merchantAccountId, route.merchantAccountId),
        ),
      );
    if (!claim || !claim.paySentAt || !["unknown", "sent"].includes(claim.claimState!)) throw new Error("Invalid Braintree claim");
    const key = mitAttemptKey(claim);
    const op = await operationStore(db, route).read(key);
    let conflict =
      !!op &&
      (op.attemptFence !== claim.claimFence ||
        op.facts.cycleId !== claim.id ||
        op.facts.checkoutId !== claim.snapshotId ||
        op.operation !== "chargeMit");
    if (op && !conflict) {
      const result = await gateway.findOperation(key, options);
      if (result.ok && result.value && "state" in result.value && result.value.state === "paid") {
        await settlePaidMitClaim(db, orgId, claimId, op.attemptFence, route, result.value, now);
        return { settled: true, escalate: false };
      }
      if (!result.ok && result.error.code === "conflict") conflict = true;
    }
    const escalate = conflict || now.getTime() - claim.paySentAt.getTime() >= escalation;
    const code = conflict ? "conflict" : "unresolved";
    if (escalate) logger.warn("braintree.mit_attention", { provider: "braintree", operation: "chargeMit", correlationId: claimId, code });
    await db
      .update(ops)
      .set({ lastErrorCode: escalate ? code : null, nextDueAt: new Date(now.getTime() + interval), updatedAt: now })
      .where(and(scoped(route), eq(ops.operationKey, key), eq(ops.attemptFence, claim.claimFence)));
    return { settled: false, escalate };
  });
}

// Card and wallet settlement does not reliably emit a transaction webhook. Continue polling
// submitted transactions even after booking. A later reversal needs review, never another sale.
export function pollBraintreeTransactions(db: Db, gateway: CommerceBraintree, orgId: string, now: Date, deadline = Infinity) {
  checkScope(gateway, orgId);
  const { route } = gateway;
  return withOrg(orgId, async () => {
    // A scheduler can crash between committing its sent fence and entering the adapter.
    // No durable provider attempt means no safe search match and no authority to resend.
    const orphaned = await db
      .select()
      .from(claims)
      .where(
        and(
          eq(claims.orgId, orgId),
          eq(claims.paymentProvider, "braintree"),
          eq(claims.providerAccountId, route.accountId),
          eq(claims.merchantAccountId, route.merchantAccountId),
          eq(claims.claimState, "unknown"),
          lte(claims.paySentAt, new Date(now.getTime() - escalation)),
        ),
      );
    if (orphaned.length) {
      const known = await db
        .select({ key: ops.operationKey })
        .from(ops)
        .where(and(scoped(route), eq(ops.operation, "chargeMit"), inArray(ops.operationKey, orphaned.map(mitAttemptKey))));
      const keys = new Set(known.map((row) => row.key));
      for (const claim of orphaned)
        if (!keys.has(mitAttemptKey(claim)))
          logger.warn("braintree.mit_attention", { provider: "braintree", operation: "chargeMit", correlationId: claim.id, code: "unresolved" });
    }
    const due = await db
      .select()
      .from(ops)
      .where(
        and(
          scoped(route),
          inArray(ops.operation, ["confirm", "chargeMit", "refund"]),
          or(
            isNull(ops.lastErrorCode),
            notInArray(ops.lastErrorCode, [
              BRAINTREE_AMBIGUOUS_REFUND_ERROR,
              BRAINTREE_SETTLEMENT_DECLINED_ERROR,
              RECONCILED_REFUND_FAILED_ERROR,
              LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
            ]),
          ),
          or(
            and(eq(ops.state, "confirmed"), lte(ops.nextDueAt, now)),
            and(inArray(ops.state, ["sent", "unknown"]), or(isNull(ops.nextDueAt), lte(ops.nextDueAt, now))),
          ),
        ),
      )
      .orderBy(ops.nextDueAt, ops.createdAt)
      .limit(100);
    let processed = 0;
    for (const row of due) {
      if (Date.now() + 2 * options.timeoutMs > deadline) break;
      processed++;
      const where = and(scoped(route), eq(ops.operationKey, row.operationKey));
      const nextDueAt = new Date(now.getTime() + interval);
      await db.update(ops).set({ nextDueAt }).where(where);
      try {
        const op = await operationStore(db, route).read(row.operationKey);
        if (!op) continue;
        if (op.operation === "confirm" && op.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR) {
          await finishReconciledBraintreeReversal(db, orgId, route, where, op, now, nextDueAt);
          continue;
        }
        if (op.operation === "confirm" && op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR) {
          const refundBase = `recon_refund_${op.operationKey}`;
          const childOps = await db.select().from(ops).where(and(
            scoped(route),
            eq(ops.operation, "refund"),
            or(
              eq(ops.operationKey, refundBase),
              sql`${ops.operationKey} LIKE ${escapeSqlLike(refundBase) + "\\_%"} ESCAPE '\\'`,
            ),
          )).orderBy(desc(ops.createdAt));
          const history = analyzeReversalHistory("recon_refund", op.operationKey, childOps);
          if (history.kind === "ambiguous") {
            logger.warn("braintree.reconciled_refund_ambiguous", {
              orgId,
              provider: "braintree",
              operationKey: op.operationKey,
              reason: history.reason,
              childKeys: history.rows.map((r) => r.operationKey),
            });
            await db.update(ops).set({
              state: "unknown",
              lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
              nextDueAt: null,
              updatedAt: now,
            }).where(where);
            continue;
          }
          const refundOp = history.kind === "latest" ? history.row : undefined;
          let outcome: "pending" | "succeeded" | "failed" | "ambiguous" = "pending";
          if (refundOp) {
            if (refundOp.state === "refused" && !refundOp.remoteId) {
              outcome = "failed";
            } else {
              const found = await gateway.findOperation(refundOp.operationKey, options);
              if (found.ok && found.value && "status" in found.value) {
                outcome = found.value.status;
              } else if (!found.ok && found.error.kind === "provider" && found.error.reason === "ambiguous_refund") {
                outcome = "ambiguous";
              } else {
                logger.warn("braintree.reconciled_refund_lookup_uncertain", {
                  orgId,
                  provider: "braintree",
                  operationKey: op.operationKey,
                  refundOperationKey: refundOp.operationKey,
                  refundId: refundOp.remoteId ?? null,
                  reason: found.ok ? "missing" : `${found.error.kind}:${found.error.code}`,
                });
              }
            }
          }
          if (outcome === "succeeded") {
            await finishReconciledBraintreeReversal(db, orgId, route, where, op, now, nextDueAt, {
              reconciledErrorCode: "reconciled_refunded",
              claimKeysToRetire: refundOp ? [reversalClaimKey(refundOp.operationKey)] : [],
            });
          } else if (outcome === "ambiguous") {
            logger.warn("braintree.reconciled_refund_ambiguous", {
              orgId,
              provider: "braintree",
              operationKey: op.operationKey,
              refundOperationKey: refundOp?.operationKey ?? null,
            });
            await db.update(ops).set({
              state: "unknown",
              lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
              nextDueAt: null,
              updatedAt: now,
            }).where(where);
          } else if (outcome === "failed") {
            logger.warn("braintree.reconciled_refund_failed", {
              orgId,
              provider: "braintree",
              operationKey: op.operationKey,
              remoteId: op.remoteId,
              refundId: refundOp?.remoteId ?? null,
            });
            await db.transaction(async (tx) => {
              const claimKey = refundOp ? reversalClaimKey(refundOp.operationKey) : null;
              const keysToLock = [
                op.operationKey,
                ...(refundOp && refundOp.state !== "refused" ? [refundOp.operationKey] : []),
                ...(claimKey ? [claimKey] : []),
              ].sort();
              await tx.select({ key: ops.operationKey }).from(ops).where(and(
                scoped(route, ops),
                inArray(ops.operationKey, keysToLock),
              )).orderBy(asc(ops.operationKey)).for("update");
              if (refundOp && refundOp.state !== "refused") {
                await tx.update(ops).set({
                  state: "refused",
                  lastErrorCode: "reconciled_failed",
                  leaseUntil: null,
                  nextDueAt: null,
                  updatedAt: now,
                }).where(and(scoped(route, ops), eq(ops.operationKey, refundOp.operationKey)));
              }
              if (claimKey) {
                await tx.update(ops).set({
                  state: "refused",
                  lastErrorCode: "reconciled_failed",
                  leaseUntil: null,
                  nextDueAt: null,
                  updatedAt: now,
                }).where(and(
                  scoped(route, ops),
                  eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                  eq(ops.operationKey, claimKey),
                ));
              }
              await tx.update(ops).set({
                state: "unknown",
                lastErrorCode: RECONCILED_REFUND_FAILED_ERROR,
                nextDueAt: null,
                updatedAt: now,
              }).where(where);
            });
          }
          continue;
        }
        if (op.operation === "confirm" && op.lastErrorCode === RECONCILED_VOID_PENDING_ERROR) {
          const voidBase = `recon_void_${op.operationKey}`;
          const claimBase = `recon_claim_${voidBase}`;
          const [childOps, claimOps] = await Promise.all([
            db.select().from(ops).where(and(
              scoped(route),
              eq(ops.operation, "void"),
              or(
                eq(ops.operationKey, voidBase),
                sql`${ops.operationKey} LIKE ${escapeSqlLike(voidBase) + "\\_%"} ESCAPE '\\'`,
              ),
            )).orderBy(desc(ops.createdAt)),
            db.select().from(ops).where(and(
              scoped(route),
              eq(ops.operation, REVERSAL_CLAIM_OPERATION),
              or(
                eq(ops.operationKey, claimBase),
                sql`${ops.operationKey} LIKE ${escapeSqlLike(claimBase) + "\\_%"} ESCAPE '\\'`,
              ),
            )),
          ]);
          const matchedClaimKeys = claimOps
            .filter((row) => parseReversalClaimKey("recon_void", op.operationKey, row.operationKey) !== null)
            .map((row) => row.operationKey);
          const history = analyzeReversalHistory("recon_void", op.operationKey, childOps);
          if (history.kind === "ambiguous") {
            logger.warn("braintree.reconciled_void_ambiguous", {
              orgId,
              provider: "braintree",
              operationKey: op.operationKey,
              reason: history.reason,
              childKeys: history.rows.map((r) => r.operationKey),
            });
            await db.update(ops).set({
              state: "unknown",
              lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
              nextDueAt: null,
              updatedAt: now,
            }).where(where);
            continue;
          }
          const voidOp = history.kind === "latest" ? history.row : undefined;
          const claimKeysToRetire = [
            ...new Set([
              ...matchedClaimKeys,
              ...(voidOp ? [reversalClaimKey(voidOp.operationKey)] : []),
            ]),
          ];
          let outcome: "pending" | "voided" | "failed" = "pending";
          if (voidOp) {
            if (voidOp.state === "confirmed") {
              outcome = "voided";
            } else if (voidOp.state === "refused" && !voidOp.remoteId) {
              outcome = "failed";
            } else {
              const found = await gateway.findOperation(voidOp.operationKey, options);
              if (found.ok && found.value && "state" in found.value && found.value.state === "voided") {
                outcome = "voided";
              }
            }
          }
          if (outcome === "pending" && op.remoteId) {
            const inspected = await gateway.inspect(op.remoteId, options);
            if (inspected.ok && inspected.value.payment.state === "voided") {
              outcome = "voided";
            }
          }
          if (outcome === "voided") {
            await finishReconciledBraintreeReversal(db, orgId, route, where, op, now, nextDueAt, {
              reconciledErrorCode: "reconciled_voided",
              claimKeysToRetire,
            });
          } else if (outcome === "failed") {
            await db.transaction(async (tx) => {
              const keysToLock = [op.operationKey, ...claimKeysToRetire].sort();
              await tx.select({ key: ops.operationKey }).from(ops).where(and(
                scoped(route, ops),
                inArray(ops.operationKey, keysToLock),
              )).orderBy(asc(ops.operationKey)).for("update");
              if (claimKeysToRetire.length > 0) {
                await tx.update(ops).set({
                  state: "refused",
                  lastErrorCode: "reconciled_failed",
                  leaseUntil: null,
                  nextDueAt: null,
                  updatedAt: now,
                }).where(and(
                  scoped(route, ops),
                  eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                  inArray(ops.operationKey, claimKeysToRetire),
                ));
              }
              await tx.update(ops).set({
                state: "unknown",
                lastErrorCode: RECONCILED_REFUND_FAILED_ERROR,
                nextDueAt: null,
                updatedAt: now,
              }).where(where);
            });
          }
          continue;
        }
        if (op.operation === "refund") {
          const found = await gateway.findOperation(op.operationKey, options);
          if (!found.ok) {
            if (found.error.kind === "provider" && found.error.reason === "ambiguous_refund") {
              await db.transaction(async (tx) => {
                // Global lock order: orders -> provider_operations.
                const [order] = op.facts.parentId
                  ? await tx
                    .select()
                    .from(orders)
                    .where(
                      and(
                        eq(orders.orgId, orgId),
                        eq(orders.paymentProvider, "braintree"),
                        eq(orders.providerAccountId, route.accountId),
                        eq(orders.merchantAccountId, route.merchantAccountId),
                        eq(orders.providerPaymentId, op.facts.parentId),
                      ),
                    )
                    .for("update")
                  : [];
                await tx.update(ops).set({
                  state: "unknown",
                  lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
                  nextDueAt: null,
                  updatedAt: now,
                }).where(where);
                if (order) {
                  const prefix = `Braintree refund ${op.operationKey} requires manual review`;
                  await editFlag(tx, order, (current) => withSegment(current, prefix, `${prefix} (ambiguous candidate refunds).`), now);
                }
              });
            }
            continue;
          }
          if (!found.value || !("status" in found.value)) continue;
          const refund = found.value;
          if (refund.status === "pending") {
            if (UUID_RE.test(op.operationKey)) {
              await db.transaction(async (tx) => {
                const [order] = await tx
                  .select({ id: orders.id })
                  .from(orders)
                  .where(
                    and(
                      eq(orders.orgId, orgId),
                      eq(orders.paymentProvider, "braintree"),
                      eq(orders.providerAccountId, route.accountId),
                      eq(orders.merchantAccountId, route.merchantAccountId),
                      eq(orders.providerPaymentId, refund.paymentId),
                    ),
                  )
                  .for("update");
                if (order) {
                  await tx
                    .update(refunds)
                    .set({ providerRefundId: refund.id })
                    .where(
                      and(
                        eq(refunds.orgId, orgId),
                        eq(refunds.orderId, order.id),
                        eq(refunds.id, op.operationKey),
                        eq(refunds.providerPaymentId, refund.paymentId),
                        isNull(refunds.providerRefundId),
                      ),
                    );
                }
              });
            }
            continue;
          }
          await db.transaction(async (tx) => {
            const [order] = await tx
              .select({ id: orders.id })
              .from(orders)
              .where(
                and(
                  eq(orders.orgId, orgId),
                  eq(orders.paymentProvider, "braintree"),
                  eq(orders.providerAccountId, route.accountId),
                  eq(orders.merchantAccountId, route.merchantAccountId),
                  eq(orders.providerPaymentId, refund.paymentId),
                ),
              )
              .for("update");
            if (order && UUID_RE.test(op.operationKey)) {
              await tx
                .update(refunds)
                .set({ providerRefundId: refund.id })
                .where(
                  and(
                    eq(refunds.orgId, orgId),
                    eq(refunds.orderId, order.id),
                    eq(refunds.id, op.operationKey),
                    eq(refunds.providerPaymentId, refund.paymentId),
                    isNull(refunds.providerRefundId),
                  ),
                );
            }
            const settled = await settleDirectRefund(
              tx,
              {
                kind: "refund",
                route,
                version: 1,
                eventId: op.operationKey,
                occurredAt: now.toISOString(),
                providerPaymentId: refund.paymentId,
                providerRefundId: refund.id,
                refund,
              },
              now,
            );
            if (settled !== "late_credit") {
              const claimKey = op.operationKey.startsWith("recon_refund_") ? reversalClaimKey(op.operationKey) : null;
              if (claimKey) {
                await tx.select({ key: ops.operationKey }).from(ops).where(and(
                  scoped(route, ops),
                  inArray(ops.operationKey, [op.operationKey, claimKey].sort()),
                )).orderBy(asc(ops.operationKey)).for("update");
              }
              await tx
                .update(ops)
                .set({ updatedAt: now, nextDueAt: null, lastErrorCode: refund.status === "failed" ? "declined" : null })
                .where(and(where, or(isNull(ops.lastErrorCode), ne(ops.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR))));
              if (claimKey) {
                await tx.update(ops).set({
                  state: refund.status === "failed" ? "refused" : "confirmed",
                  lastErrorCode: refund.status === "failed" ? "reconciled_failed" : null,
                  leaseUntil: null,
                  nextDueAt: null,
                  updatedAt: now,
                }).where(and(
                  scoped(route, ops),
                  eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                  eq(ops.operationKey, claimKey),
                ));
              }
            }
          });
          continue;
        }
        let id = op.remoteId;
        if (!id && op.facts.cycleId) {
          await reconcileUnknownBraintreeMitClaim(db, gateway, orgId, op.facts.cycleId, now);
          continue;
        }
        if (!id) {
          const found = await gateway.findOperation(op.operationKey, options);
          if (!found.ok || !found.value?.paymentId) continue;
          id = found.value.paymentId;
        }
        const response = await gateway.inspect(id, options);
        if (!response.ok) {
          if (op.facts.cycleId && (response.error.code === "conflict" || now.getTime() - row.createdAt.getTime() >= escalation))
            logger.warn("braintree.mit_attention", {
              provider: "braintree",
              operation: "chargeMit",
              correlationId: op.facts.cycleId,
              code: response.error.code,
            });
          continue;
        }
        const { payment, status } = response.value;
        const failed = ["declined", "voided", "expired"].includes(payment.state);
        let bookedOrderDeclined = false;
        if (failed) {
          await db.transaction(async (tx) => {
            const [order] = await tx
              .select()
              .from(orders)
              .where(
                and(
                  eq(orders.orgId, orgId),
                  eq(orders.paymentProvider, "braintree"),
                  eq(orders.providerAccountId, route.accountId),
                  eq(orders.merchantAccountId, route.merchantAccountId),
                  eq(orders.providerPaymentId, id),
                ),
              )
              .for("update");
            if (order && (order.capturedMinor > 0n || status === "settlement_declined")) {
              bookedOrderDeclined = true;
              const prefix = "Braintree settlement requires review";
              await editFlag(tx, order, (current) => withSegment(current, prefix, prefix + " (" + status + ")"), now);
              await tx
                .update(ops)
                .set({
                  state: "unknown",
                  updatedAt: now,
                  nextDueAt: null,
                  lastErrorCode: status === "settlement_declined" ? BRAINTREE_SETTLEMENT_DECLINED_ERROR : "manual_review",
                })
                .where(where);
            }
          });
        }
        if (op.facts.cycleId) {
          if (payment.state === "paid") await settlePaidMitClaim(db, orgId, op.facts.cycleId, op.attemptFence, route, payment, now);
          else if (payment.state === "processing" && now.getTime() - row.createdAt.getTime() >= escalation)
            logger.warn("braintree.mit_attention", {
              provider: "braintree",
              operation: "chargeMit",
              correlationId: op.facts.cycleId,
              code: "unresolved",
            });
          else if (failed)
            logger.warn("braintree.mit_attention", {
              provider: "braintree",
              operation: "chargeMit",
              correlationId: op.facts.cycleId,
              code: "declined",
            });
        } else if (!bookedOrderDeclined && (payment.state === "paid" || payment.state === "authorized" || failed)) {
          const { settleBraintreeCheckout } = await import("../checkout/braintree.ts");
          await settleBraintreeCheckout(db, route, payment, now);
        }
        if (!bookedOrderDeclined) {
          await db
            .update(ops)
            .set(
              status === "settled"
                ? { state: "confirmed", updatedAt: now, nextDueAt: null, lastErrorCode: null }
                : { updatedAt: now, nextDueAt: failed ? null : nextDueAt, lastErrorCode: failed ? "declined" : null },
            )
            .where(where);
        }
      } catch {
        logger.warn("braintree.poll_failed", {
          provider: "braintree",
          operation: row.operation,
          correlationId: row.requestDigest.slice(0, 32),
          code: "unavailable",
        });
      }
    }
    return processed;
  });
}
