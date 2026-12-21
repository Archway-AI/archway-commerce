// NMI and Authorize.Net do not provide durable idempotency. A sent operation may
// only be resolved by a provider read. A new key cannot bypass an unanswered sale.
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { checkouts, paymentSnapshots as snapshots, providerOperations as ops, subscriptionCycleCharges as claims } from "../db/schema.ts";
import { openSecret, sealSecret } from "../shop/secrets.ts";
import { digest, renewAdjustment } from "./braintree-operations.ts";
import type { Amount, Failure, PaymentState, Result, Route, Vault, Write } from "./port.ts";

export const GATEWAY_SEARCH_BACKOFF_MINUTES = [1, 5, 30, 120] as const;
const firstSearchAt = (now: Date) => new Date(now.getTime() + GATEWAY_SEARCH_BACKOFF_MINUTES[0] * 60_000);

export type Facts = {
  checkoutId: string; sessionId: string | null; minor: string; currency: string;
  reference: string; capture: "auto" | "manual"; consentId?: string | null;
  cycleId?: string | null; parentId?: string | null;
};
export type Receipt = {
  id: string; state: PaymentState; held?: boolean; settlementPending?: boolean; vault?: Vault; captured?: Amount;
};
export const amountOf = (facts: Facts): Amount => ({ minor: BigInt(facts.minor), currency: facts.currency });
export const conflict = (unknown = true) => ({ ok: false, error: { kind: "provider", code: "conflict", unknown } } as const);
export const unsupported = () => ({ ok: false, error: { kind: "provider", code: "unsupported", unknown: false } } as const);
export const success = <T>(value: T) => ({ ok: true, value } as const);
export function onRoute(route: Route, t: typeof ops | typeof checkouts | typeof claims = ops) {
  return and(eq(t.orgId, route.orgId), eq(t.paymentProvider, route.paymentProvider),
    eq(t.providerAccountId, route.accountId), eq(t.merchantAccountId, route.merchantAccountId));
}

const responseId = (requestDigest: string) => digest(["response", requestDigest]).slice(0, 32);

export function cardOperations(db: Db, route: Route, clock: () => Date) {
  const { orgId, paymentProvider, accountId: providerAccountId, merchantAccountId } = route;
  const where = (key: string) => and(onRoute(route), eq(ops.operationKey, key));
  const linked = and(eq(snapshots.orgId, ops.orgId), sql`${snapshots.id} = left(${ops.requestDigest},32)::uuid`);
  const m = snapshots.money;
  async function read(filter: SQL | undefined) {
    const rows = await db.select({ op: ops, facts: {
      checkoutId: sql<string>`${m}->>'checkoutId'`, sessionId: sql<string | null>`${m}->>'sessionId'`,
      currency: snapshots.currency, minor: sql<string>`${m}->>'minor'`, capture: sql<"manual" | "auto">`${m}->>'capture'`,
      consentId: sql<string | null>`${m}->>'consentId'`, reference: sql<string>`${m}->>'reference'`,
      parentId: sql<string | null>`${m}->>'parentId'`, cycleId: sql<string | null>`${m}->>'cycleId'`,
    } }).from(ops).innerJoin(snapshots, linked).where(and(onRoute(route), filter)).limit(2);
    return rows.length === 1 ? rows[0] : null;
  }

  async function response(requestDigest: string): Promise<Receipt | null> {
    const [row] = await db.select({ id: sql<string>`${m}->>'id'`, state: sql<PaymentState>`${m}->>'state'`,
      held: sql<boolean>`(${m}->>'held_for_review')::boolean`, encrypted: snapshots.customerDetailsCiphertext })
      .from(snapshots).where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, responseId(requestDigest))));
    if (!row) return null;
    const { id, state, held, encrypted } = row;
    if (!encrypted) return { id, state, held };
    const { keyId, ciphertext } = JSON.parse(encrypted.toString());
    const vault = JSON.parse(openSecret(orgId, { name: "card:" + requestDigest, keyId, ciphertext }));
    return { id, state, held, vault };
  }

  async function finish(key: string, result: Awaited<Result<Receipt>>, fence?: number) {
    const now = clock();
    const error: Failure | null = result.ok ? null : result.error;
    const receipt = result.ok ? result.value : null;
    const unknown = (error?.kind === "retryable" && error.outcome === "unknown") || (error?.kind === "provider" && error.unknown);
    const state = receipt ? "confirmed" : unknown ? "unknown" : "refused";
    await db.transaction(async tx => {
      const [row] = await tx.update(ops).set({
        state, remoteId: receipt?.id, updatedAt: now, lastErrorCode: receipt?.held ? "held_for_review" : error?.code ?? null,
        nextDueAt: unknown ? firstSearchAt(now) : receipt?.held ? new Date(now.getTime() + 900000)
          : receipt ? sql`case when ${ops.operation} in ('confirm','chargeMit','refund') then ${now.toISOString()}::timestamptz end` : null,
      }).where(and(where(key), inArray(ops.state, ["sent", "unknown"]), fence === undefined ? undefined : eq(ops.attemptFence, fence))).returning();
      if (!row || !receipt) return;
      const [request] = await tx.select({ currency: snapshots.currency, sessionId: sql<string>`${m}->>'sessionId'` })
        .from(snapshots).where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, row.requestDigest.slice(0,32))));
      const { id, state: paymentState, vault } = receipt;
      const secret = vault ? sealSecret(orgId, "card:" + row.requestDigest, JSON.stringify(vault), key) : null;
      await tx.insert(snapshots).values({
        orgId, id: responseId(row.requestDigest), currency: request.currency, createdAt: now, tax: {}, lines: [],
        money: { id, state: paymentState, held_for_review: !!receipt.held },
        customerDetailsCiphertext: secret && Buffer.from(JSON.stringify(secret)),
      });
      if (row.operation === "confirm") {
        const [bound] = await tx.update(checkouts).set({ providerPaymentId: id })
          .where(and(onRoute(route, checkouts), eq(checkouts.providerSessionId, request.sessionId),
            sql`(${checkouts.providerPaymentId} is null or ${checkouts.providerPaymentId} = ${id})`)).returning({ id: checkouts.id });
        if (!bound) throw new Error("Payment session binding changed");
      }
    });
  }

  async function write(operation: string, request: Write, facts: Facts, scope: string,
    send: () => Result<Receipt>, before?: (tx: Tx) => Promise<boolean>, attemptFence = 1): Result<Receipt> {
    const operationKey = request.key;
    if (!operationKey.trim()) return conflict(false);
    const requestDigest = digest([route, operation, request, facts.reference]);
    const now = clock();
    const existing = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([route, scope])},0))`);
      const [prior] = await tx.select().from(ops).where(where(operationKey));
      if (prior && (operation === "capture" || operation === "void") && prior.requestDigest === requestDigest &&
        prior.attemptFence < attemptFence && ["sent", "unknown"].includes(prior.state)) {
        return await renewAdjustment(tx, prior, attemptFence, now, firstSearchAt(now)) ? null : "blocked";
      }
      const retryMit = operation === "chargeMit" && prior?.state === "refused" && prior.requestDigest === requestDigest &&
        prior.attemptFence < attemptFence && ["timeout", "rate", "unavailable"].includes(prior.lastErrorCode ?? "");
      if (prior && !retryMit) {
        if (prior.state === "refused") return "refused";
        return prior.requestDigest === requestDigest && prior.attemptFence === attemptFence && prior.state === "confirmed" ? prior : "blocked";
      }
      const [blocked] = await tx.select({ key: ops.operationKey }).from(ops).innerJoin(snapshots, linked)
        .where(and(onRoute(route), sql`${m}->>'scope' = ${scope}`,
          inArray(ops.state, operation === "refund" || operation === "void" ? ["sent","unknown"] : ["sent","unknown","confirmed"]))).limit(1);
      if (blocked) return "blocked";
      if (before && !await before(tx)) return "refused";
      const nextDueAt = firstSearchAt(now);
      if (retryMit) {
        const [sent] = await tx.update(ops).set({ state: "sent", attemptFence, updatedAt: now, lastErrorCode: null, nextDueAt })
          .where(and(where(operationKey), eq(ops.state, "refused"), eq(ops.attemptFence, prior.attemptFence))).returning();
        return sent ? null : "blocked";
      }
      const [prepared] = await tx.insert(ops).values({
        orgId, paymentProvider, providerAccountId, merchantAccountId, operationKey, operation, requestDigest, attemptFence,
        state: "prepared", createdAt: now, updatedAt: now,
      }).onConflictDoNothing().returning();
      if (!prepared) throw new Error("Concurrent operation key");
      await tx.insert(snapshots).values({ orgId, id: requestDigest.slice(0, 32), money: { ...facts, scope },
        lines: [], tax: {}, currency: facts.currency, createdAt: now });
      await tx.update(ops).set({ state: "sent", nextDueAt }).where(where(operationKey));
      return null;
    });
    if (existing === "blocked" || existing === "refused") return conflict(existing === "blocked");
    if (existing) {
      const receipt = await response(requestDigest);
      return receipt ? success(receipt) : conflict();
    }
    const result = await send();
    await finish(operationKey, result, attemptFence);
    return result;
  }
  return { read, response, finish, write };
}
