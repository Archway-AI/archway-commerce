import { recordCheckoutDecline } from "../checkout/payment-attempts.ts";
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { checkouts, paymentSnapshots as snapshots, providerOperations as ops } from "../db/schema.ts";
import type { Purchase, Route } from "./port.ts";
import { rejectProvider } from "./braintree-sdk.ts";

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
  return { begin, finish, read, byRemote, pending };
}
