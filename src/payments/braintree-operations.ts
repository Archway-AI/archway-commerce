import { recordCheckoutDecline } from "../checkout/payment-attempts.ts";
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { checkouts, orders, paymentSnapshots as snapshots, paymentTransactions, providerOperations as ops, refunds } from "../db/schema.ts";
import type { Purchase, Refund, RefundCandidate, Route } from "./port.ts";
import { rejectProvider } from "./braintree-sdk.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BRAINTREE_AMBIGUOUS_REFUND_ERROR = "ambiguous_refund_manual_review";

export type Facts = {
  checkoutId: string;
  sessionId: string | null;
  minor: string;
  currency: string;
  capture?: Purchase["capture"];
  threeDSecureRequired?: boolean;
  authenticationDigest?: string;
  consentId?: string;
  customerDigest?: string;
  cycleId?: string;
  parentId?: string;
  refundOrderId?: string;
};

export const digest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_, v) =>
        typeof v === "bigint"
          ? v.toString()
          : v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
            : v,
      ),
    )
    .digest("hex");

export const braintreeRefundOrderId = (operationKey: string) =>
  `rf_${digest(["braintree:refund", operationKey]).slice(0, 32)}`;

export const braintreeManualResolutionSnapshotId = (requestDigest: string) =>
  digest(["braintree:refund:manual_resolution", requestDigest]).slice(0, 32);

export const braintreeAmbiguousCandidatesSnapshotId = (requestDigest: string) =>
  digest(["braintree:refund:ambiguous_candidates", requestDigest]).slice(0, 32);

export function scoped(route: Route, table: typeof ops | typeof checkouts = ops) {
  return and(
    eq(table.orgId, route.orgId),
    eq(table.paymentProvider, "braintree"),
    eq(table.providerAccountId, route.accountId),
    eq(table.merchantAccountId, route.merchantAccountId),
  );
}

export async function renewAdjustment(tx: Tx, prior: typeof ops.$inferSelect, attemptFence: number, now: Date, nextDueAt: Date | null) {
  const route = and(eq(ops.orgId, prior.orgId), eq(ops.paymentProvider, prior.paymentProvider),
    eq(ops.providerAccountId, prior.providerAccountId), eq(ops.merchantAccountId, prior.merchantAccountId));
  const [lease] = await tx.select({ key: ops.operationKey }).from(ops).where(and(route,
    eq(ops.operation, "order_" + prior.operation), eq(ops.requestDigest, prior.operationKey),
    eq(ops.state, "sent"), eq(ops.attemptFence, attemptFence), gt(ops.leaseUntil, now))).for("update");
  if (!lease) return false;
  const [renewed] = await tx.update(ops).set({ state: "sent", attemptFence, updatedAt: now, lastErrorCode: null, nextDueAt })
    .where(and(route, eq(ops.operationKey, prior.operationKey), eq(ops.attemptFence, prior.attemptFence),
      inArray(ops.state, ["sent", "unknown"]))).returning();
  return !!renewed;
}

// Immutable reconciliation facts live alongside the original checkout or MIT snapshot.
// Derive the lookup UUID from the full scoped digest. Never snapshot a nonce or vault token.
export function operationStore(db: Db, route: Route) {
  const { orgId, accountId: providerAccountId, merchantAccountId } = route;
  const where = (key: string) => and(scoped(route), eq(ops.operationKey, key));
  const read = async (key: string) => {
    const [row] = await db.select().from(ops).where(where(key));
    if (!row) return null;
    const [snapshot] = await db
      .select()
      .from(snapshots)
      .where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, row.requestDigest.slice(0, 32))));
    if (!snapshot) rejectProvider("conflict", true);
    return { ...row, facts: snapshot.money as Facts };
  };
  async function byRemote(id: string, operations: string[]) {
    const [row] = await db
      .select()
      .from(ops)
      .where(and(scoped(route), eq(ops.remoteId, id), inArray(ops.operation, operations)));
    if (!row) rejectProvider("invalid");
    return (await read(row.operationKey))!;
  }

  async function pending(sessionId: string) {
    const [row] = await db
      .select({ key: ops.operationKey })
      .from(ops)
      .innerJoin(snapshots, and(eq(snapshots.orgId, ops.orgId), sql`${snapshots.id} = left(${ops.requestDigest},32)::uuid`))
      .where(
        and(
          scoped(route),
          eq(ops.operation, "confirm"),
          inArray(ops.state, ["sent", "unknown", "confirmed"]),
          sql`${snapshots.money}->>'sessionId' = ${sessionId}`,
        ),
      )
      .limit(1);
    return !!row;
  }

  async function begin(
    operation: string,
    request: { key: string },
    facts: Facts,
    scope: string,
    now: Date,
    before?: (tx: Tx) => Promise<void>,
    attemptFence = 1,
  ) {
    const operationKey = request.key;
    const requestDigest = digest([route, operation, request]);
    if (!operationKey.trim()) rejectProvider("invalid");
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([orgId, merchantAccountId, scope])},0))`);
      const [previous] = await tx.select().from(ops).where(where(operationKey));
      if (previous && (operation === "capture" || operation === "void") && previous.requestDigest === requestDigest &&
        previous.attemptFence < attemptFence && ["sent", "unknown"].includes(previous.state)) {
        if (!await renewAdjustment(tx, previous, attemptFence, now, null)) rejectProvider("conflict", true);
        return null;
      }
      if (previous) {
        if (previous.requestDigest !== requestDigest || previous.state !== "confirmed" || !previous.remoteId)
          rejectProvider("conflict", previous.state !== "refused");
        return previous.remoteId;
      }
      const [blocked] = await tx
        .select({ id: snapshots.id })
        .from(ops)
        .innerJoin(snapshots, and(eq(snapshots.orgId, ops.orgId), sql`${snapshots.id} = left(${ops.requestDigest},32)::uuid`))
        .where(
          and(
            scoped(route),
            inArray(ops.operation, ["createSession", "confirm", "chargeMit", "refund", "capture", "void"]),
            inArray(ops.state, ["sent", "unknown", ...(["confirm", "chargeMit", "createSession"].includes(operation) ? ["confirmed"] : [])]),
            sql`${snapshots.money}->>'scope' = ${scope}`,
          ),
        )
        .limit(1);
      if (blocked) rejectProvider("conflict", true);
      if (before) await before(tx);
      const [prepared] = await tx
        .insert(ops)
        .values({
          orgId,
          paymentProvider: "braintree",
          providerAccountId,
          merchantAccountId,
          operation,
          operationKey,
          requestDigest,
          state: "prepared",
          attemptFence,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!prepared) rejectProvider("conflict", true);
      await tx
        .insert(snapshots)
        .values({
          orgId,
          id: requestDigest.slice(0, 32),
          money: { ...facts, scope },
          currency: facts.currency,
          lines: [],
          tax: {},
          createdAt: now,
        });
      await tx
        .update(ops)
        .set({ state: "sent", remoteId: operation === "createSession" ? facts.sessionId : null })
        .where(where(operationKey));
      return null;
    });
  }

  async function finish(
    key: string,
    state: "confirmed" | "refused" | "unknown",
    remoteId: string | undefined,
    now: Date,
    lastErrorCode?: string,
    declinedPaymentId?: string,
    fence?: number,
  ) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .update(ops)
        .set({
          state,
          remoteId,
          lastErrorCode: lastErrorCode ?? null,
          updatedAt: now,
          nextDueAt:
            state === "refused" ? null : sql`case when ${ops.operation} in ('confirm','chargeMit','refund') then ${now.toISOString()}::timestamptz end`,
        })
        .where(and(where(key), inArray(ops.state, ["sent", "unknown"]), fence === undefined ? undefined : eq(ops.attemptFence, fence)))
        .returning();
      if (row?.operation === "confirm" && ((remoteId && state === "confirmed") || declinedPaymentId)) {
        const [snapshot] = await tx
          .select()
          .from(snapshots)
          .where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, row.requestDigest.slice(0, 32))));
        const facts = snapshot.money as Facts;
        if (declinedPaymentId) {
          return recordCheckoutDecline(tx, route, {
            checkoutId: facts.checkoutId, paymentId: declinedPaymentId, code: lastErrorCode ?? "other",
            amount: { minor: BigInt(facts.minor), currency: facts.currency }, now,
          });
        }
        await tx
          .update(checkouts)
          .set({ providerPaymentId: remoteId })
          .where(and(scoped(route, checkouts), eq(checkouts.providerSessionId, facts.sessionId!)));
      }
    });
  }

  async function claimedRefundIdsIn(q: Db | Tx, key: string, parentId: string): Promise<Set<string>> {
    const [opRows, txRows, refundRows] = await Promise.all([
      q.select({ id: ops.remoteId }).from(ops).where(and(
        scoped(route),
        eq(ops.operation, "refund"),
        ne(ops.operationKey, key),
        isNotNull(ops.remoteId),
      )),
      q.select({ id: paymentTransactions.providerObjectId }).from(paymentTransactions).where(and(
        eq(paymentTransactions.orgId, orgId),
        eq(paymentTransactions.provider, "braintree"),
        eq(paymentTransactions.providerAccountId, providerAccountId),
        eq(paymentTransactions.merchantAccountId, merchantAccountId),
        eq(paymentTransactions.kind, "refund"),
        eq(paymentTransactions.providerPaymentId, parentId),
        ne(paymentTransactions.providerEventId, key),
        isNotNull(paymentTransactions.providerObjectId),
      )),
      q.select({ id: refunds.providerRefundId }).from(refunds).where(and(
        eq(refunds.orgId, orgId),
        eq(refunds.paymentProvider, "braintree"),
        eq(refunds.providerAccountId, providerAccountId),
        eq(refunds.merchantAccountId, merchantAccountId),
        eq(refunds.providerPaymentId, parentId),
        ...(UUID_RE.test(key) ? [ne(refunds.id, key)] : []),
        isNotNull(refunds.providerRefundId),
      )),
    ]);
    return new Set([
      ...opRows.map(r => r.id!),
      ...txRows.map(r => r.id!),
      ...refundRows.map(r => r.id!),
    ]);
  }

  async function claimedRefundIds(key: string, parentId: string) {
    return claimedRefundIdsIn(db, key, parentId);
  }

  async function hasOtherUnboundRefunds(key: string, parentId: string): Promise<boolean> {
    const [otherOps, otherRefunds] = await Promise.all([
      db.select({ key: ops.operationKey })
        .from(ops)
        .innerJoin(snapshots, and(eq(snapshots.orgId, ops.orgId), sql`${snapshots.id} = left(${ops.requestDigest},32)::uuid`))
        .where(and(
          scoped(route),
          eq(ops.operation, "refund"),
          ne(ops.operationKey, key),
          inArray(ops.state, ["prepared", "sent", "unknown"]),
          isNull(ops.remoteId),
          sql`${snapshots.money}->>'parentId' = ${parentId}`,
        ))
        .limit(1),
      db.select({ id: refunds.id })
        .from(refunds)
        .where(and(
          eq(refunds.orgId, orgId),
          eq(refunds.paymentProvider, "braintree"),
          eq(refunds.providerAccountId, providerAccountId),
          eq(refunds.merchantAccountId, merchantAccountId),
          eq(refunds.providerPaymentId, parentId),
          eq(refunds.status, "pending"),
          isNull(refunds.providerRefundId),
          ...(UUID_RE.test(key) ? [ne(refunds.id, key)] : []),
        ))
        .limit(1),
    ]);
    return otherOps.length > 0 || otherRefunds.length > 0;
  }

  async function claimRefundRemoteId(key: string, parentId: string, remoteId: string, at: Date): Promise<"claimed" | "conflict"> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([orgId, merchantAccountId, "payment:" + parentId])},0))`);
      const [row] = await tx.select().from(ops).where(where(key)).for("update");
      if (!row || row.operation !== "refund" || row.state === "refused" || (row.remoteId && row.remoteId !== remoteId)) {
        return "conflict";
      }
      const claimed = await claimedRefundIdsIn(tx, key, parentId);
      if (claimed.has(remoteId)) return "conflict";
      await tx.update(ops).set({
        state: "confirmed",
        remoteId,
        lastErrorCode: null,
        nextDueAt: at,
        updatedAt: at,
      }).where(and(where(key), inArray(ops.state, ["sent", "unknown", "confirmed"])));
      return "claimed";
    });
  }

  async function markAmbiguousRefund(key: string, at: Date, candidates?: readonly RefundCandidate[]): Promise<void> {
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(ops).where(where(key)).for("update");
      if (row && candidates && candidates.length > 0) {
        await tx.insert(snapshots).values({
          orgId,
          id: braintreeAmbiguousCandidatesSnapshotId(row.requestDigest),
          money: {
            kind: "braintree_ambiguous_refund_candidates",
            operationKey: key,
            candidates,
            recordedAt: at.toISOString(),
          },
          currency: candidates[0].currency,
          lines: [],
          tax: {},
          createdAt: at,
        }).onConflictDoNothing();
      }
      await tx.update(ops).set({
        state: "unknown",
        lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
        nextDueAt: null,
        updatedAt: at,
      }).where(and(where(key), inArray(ops.state, ["sent", "unknown"])));
    });
  }

  async function recordManualRefundResolution(params: {
    operationKey: string;
    parentId: string;
    refund: Refund;
    actor: string;
    reason?: string;
    at: Date;
    settle?: (tx: Tx) => Promise<unknown>;
  }): Promise<void> {
    const { operationKey, parentId, refund, actor, reason, at, settle } = params;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([orgId, merchantAccountId, "payment:" + parentId])},0))`);
      // Global lock order: orders -> refunds -> provider_operations.
      const [order] = await tx.select({ id: orders.id }).from(orders).where(and(
        eq(orders.orgId, orgId),
        eq(orders.paymentProvider, "braintree"),
        eq(orders.providerAccountId, providerAccountId),
        eq(orders.merchantAccountId, merchantAccountId),
        eq(orders.providerPaymentId, parentId),
      )).for("update");
      if (order) {
        await tx.select({ id: refunds.id }).from(refunds).where(and(
          eq(refunds.orgId, orgId),
          eq(refunds.orderId, order.id),
          eq(refunds.providerPaymentId, parentId),
          UUID_RE.test(operationKey)
            ? or(eq(refunds.id, operationKey), eq(refunds.providerRefundId, refund.id))
            : eq(refunds.providerRefundId, refund.id),
        )).orderBy(refunds.id).for("update");
      }
      const [row] = await tx.select().from(ops).where(where(operationKey)).for("update");
      if (!row || row.operation !== "refund" || row.state === "refused") rejectProvider("invalid");
      if (row.remoteId && row.remoteId !== refund.id) rejectProvider("conflict");
      const claimed = await claimedRefundIdsIn(tx, operationKey, parentId);
      if (claimed.has(refund.id)) rejectProvider("conflict");
      await tx.insert(snapshots).values({
        orgId,
        id: braintreeManualResolutionSnapshotId(row.requestDigest),
        money: {
          kind: "braintree_manual_refund_resolution",
          operationKey,
          parentId,
          refundTransactionId: refund.id,
          actor,
          reason: reason ?? null,
          resolvedAt: at.toISOString(),
          status: refund.status,
          amount: { currency: refund.amount.currency, minor: String(refund.amount.minor) },
        },
        currency: refund.amount.currency,
        lines: [],
        tax: {},
        createdAt: at,
      }).onConflictDoNothing();
      await tx.update(ops).set({
        state: "confirmed",
        remoteId: refund.id,
        lastErrorCode: refund.status === "failed" ? "declined" : null,
        nextDueAt: refund.status === "pending" ? at : null,
        updatedAt: at,
      }).where(where(operationKey));
      if (order) {
        if (UUID_RE.test(operationKey)) {
          await tx.update(refunds).set({ providerRefundId: refund.id }).where(and(
            eq(refunds.orgId, orgId),
            eq(refunds.orderId, order.id),
            eq(refunds.id, operationKey),
            eq(refunds.providerPaymentId, parentId),
            isNull(refunds.providerRefundId),
          ));
        }
        if ((refund.status === "succeeded" || refund.status === "failed") && settle) {
          await settle(tx);
        }
      }
    });
  }

  return {
    begin,
    finish,
    read,
    byRemote,
    pending,
    claimedRefundIds,
    hasOtherUnboundRefunds,
    claimRefundRemoteId,
    markAmbiguousRefund,
    recordManualRefundResolution,
  };
}
