import { and, eq, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { fraudAccounts, fraudEvaluations, fraudOperations, orders } from "../db/schema.ts";
import { fraudPortFor, type FraudAccount } from "../fraud/config.ts";
import type { ActiveFraudProviderId, FraudProviderPort } from "../fraud/port.ts";
import { activeAttempt, claimDueOperation, claimQueuedEvaluation, orderSubject, recordSaleOutcome } from "../fraud/service.ts";
import { areExperimentalAdaptersEnabled } from "../payments/experimental.ts";
import { shopSettings } from "../shop/settings.ts";
import { applyFraudReceipt, FRAUD_PROVIDERS, type FraudReceiptOutcome } from "../webhooks/fraud.ts";
import { logger } from "./log.ts";

export const FRAUD_REPLAY_JOB = "fraud-replay-lease";
const BACKOFF = [1, 5, 30, 120];
const empty = () => ({ processed: 0, duplicate: 0, failed: 0, deadLettered: 0, submitted: 0, operations: 0 });
export type FraudWorkerCounts = ReturnType<typeof empty> & { busy?: boolean };

export type FraudWorkerDeps = {
  portFor?: (orgId: string, account: FraudAccount & { id: string }) => FraudProviderPort | null;
  now?: () => Date;
  stopped?: () => boolean;
  env?: NodeJS.ProcessEnv;
};

const defaultPort = (env?: NodeJS.ProcessEnv) => (orgId: string, account: FraudAccount) =>
  fraudPortFor(shopSettings(orgId) as Parameters<typeof fraudPortFor>[0], account, { env });

async function claimSlot(db: Db, orgId: string): Promise<string | null | undefined> {
  const { rows } = await db.execute<{ token: string | null }>(sql`
    with gate as materialized (
      select pg_try_advisory_xact_lock(hashtextextended(${"archway:fraud-replay-worker:" + orgId}, 0)) as locked
    ), claimed as (
      insert into base.cm__shop_cron_schedule as slot (org_id, job, attempted_at)
      select ${orgId}::uuid, ${FRAUD_REPLAY_JOB}, clock_timestamp() from gate where locked
      on conflict (org_id, job) do update set attempted_at = excluded.attempted_at
      where slot.attempted_at < clock_timestamp() - interval '2 minutes'
      returning attempted_at::text as token
    ) select (select token from claimed) as token`);
  return rows[0]?.token;
}

async function releaseSlot(db: Db, orgId: string, token: string) {
  await db.execute(sql`delete from base.cm__shop_cron_schedule where org_id = ${orgId} and job = ${FRAUD_REPLAY_JOB} and attempted_at = ${token}::timestamptz`);
}

type Receipt = { provider: ActiveFraudProviderId; event_id: string; attempt_count: number };

async function claimReceipts(db: Db, orgId: string, limit: number): Promise<Receipt[]> {
  const { rows } = await db.execute<Receipt>(sql`
    with due as (
      select org_id, provider, event_id from base.cm__provider_events
      where org_id = ${orgId} and provider = any(${sql.param([...FRAUD_PROVIDERS])}::text[]) and processed_at is null
        and terminal_disposition is null and (next_attempt_at is null or next_attempt_at <= now()) and (lease_until is null or lease_until <= now())
      order by received_at, event_id limit ${limit} for update skip locked
    ) update base.cm__provider_events e set lease_until = clock_timestamp() + interval '2 minutes'
      from due where (e.org_id, e.provider, e.event_id) = (due.org_id, due.provider, due.event_id)
      returning e.provider, e.event_id, e.attempt_count`);
  return rows;
}

async function failReceipt(db: Db, orgId: string, r: Receipt, code: string): Promise<boolean> {
  const { rows } = await db.execute<{ dead: boolean }>(sql`update base.cm__provider_events
    set attempt_count = attempt_count + 1, lease_until = null, last_error = ${code},
      next_attempt_at = case when attempt_count >= ${BACKOFF.length} then null
        else now() + (${sql.param(BACKOFF)}::int[])[attempt_count + 1] * interval '1 minute' end,
      terminal_disposition = case when attempt_count >= ${BACKOFF.length} then 'dead_letter' end
    where org_id = ${orgId} and provider = ${r.provider} and event_id = ${r.event_id} and processed_at is null
    returning terminal_disposition = 'dead_letter' as dead`);
  return rows[0]?.dead ?? false;
}

export async function drainFraudWork(db: Db, orgId: string, deps: FraudWorkerDeps = {}, deadline = Date.now() + 8000, limit = 25): Promise<FraudWorkerCounts> {
  if (!areExperimentalAdaptersEnabled(deps.env)) return empty();
  return withOrg(orgId, async () => {
    const counts = empty();
    const now = deps.now ?? (() => new Date());
    const portFor = deps.portFor ?? defaultPort(deps.env);
    const token = await claimSlot(db, orgId);
    if (!token) return { ...counts, busy: true };
    const stopped = () => Date.now() >= deadline || deps.stopped?.();
    try {
      for (const r of await claimReceipts(db, orgId, limit)) {
        if (stopped()) break;
        let outcome: FraudReceiptOutcome | "replay_failed";
        try {
          outcome = await withTx(db, (tx) => applyFraudReceipt(tx, orgId, r.provider, r.event_id, now()), { orgId });
        } catch {
          outcome = "replay_failed";
        }
        if (outcome === "processed" || outcome === "duplicate") {
          counts[outcome]++;
          continue;
        }
        logger.warn("fraud.replay.failed", { orgId, provider: r.provider, eventId: r.event_id, reasonCode: outcome, attemptCount: r.attempt_count + 1 });
        counts.failed++;
        if (await failReceipt(db, orgId, r, outcome)) counts.deadLettered++;
      }
      for (const [counter, claim] of [["submitted", claimQueuedEvaluation], ["operations", claimDueOperation]] as const) {
        for (let i = 0; i < limit; i++) {
          if (stopped()) break;
          let op: Operation | null = null;
          try {
            op = await withTx(db, (tx) => claim(tx, orgId, now()), { orgId });
            if (!op) break;
            await runOperation(db, op, portFor, now);
            counts[counter]++;
          } catch {
            counts.failed++;
            logger.warn("fraud.operation.failed", { orgId, operation: op?.operation, attemptCount: op?.attemptFence });
            if (op) {
              await retryOperation(db, op, "operation_failed", now()).catch(() => logger.warn("fraud.operation.backoff_failed", { orgId }));
            }
          }
        }
      }
      return counts;
    } finally {
      await releaseSlot(db, orgId, token);
    }
  });
}

type Operation = typeof fraudOperations.$inferSelect;

async function accountOf(db: Db, orgId: string, id: string) {
  const [a] = await db.select().from(fraudAccounts).where(and(eq(fraudAccounts.orgId, orgId), eq(fraudAccounts.id, id)));
  return a;
}

const retryAt = (now: Date, attempt: number) => new Date(now.getTime() + BACKOFF[Math.min(attempt - 1, BACKOFF.length - 1)] * 60_000);

async function retryOperation(db: Db, op: Operation, code: string, now: Date) {
  await withTx(db, (tx) => tx.update(fraudOperations).set({ state: "unknown", leaseUntil: null, lastErrorCode: code,
    nextDueAt: retryAt(now, op.attemptFence), updatedAt: now }).where(activeAttempt(op)), { orgId: op.orgId });
}

async function runOperation(db: Db, op: Operation, portFor: NonNullable<FraudWorkerDeps["portFor"]>, now: () => Date) {
  const { orgId } = op;
  const where = activeAttempt(op);
  const account = await accountOf(db, orgId, op.fraudAccountId);
  const port = account ? portFor(orgId, { provider: account.fraudProvider, live: account.live, id: account.id }) : null;
  const [e] = op.evaluationId ? await db.select().from(fraudEvaluations).where(and(eq(fraudEvaluations.orgId, orgId), eq(fraudEvaluations.id, op.evaluationId))) : [];
  if (!port || !e) return retryOperation(db, op, "unavailable", now());
  if (op.operation === "sale") {
    const [order] = e.orderId ? await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, e.orderId))) : [];
    if (!order || e.state !== "submitted") {
      await withTx(db, (tx) => tx.update(fraudOperations).set({ state: "refused", leaseUntil: null, nextDueAt: null, updatedAt: now() }).where(where), { orgId });
      return;
    }
    const outcome = await port.submitSale(await orderSubject(db, order, e, null), { timeoutMs: 10_000, retries: 0 });
    const at = now();
    await withTx(db, (tx) => recordSaleOutcome(tx, op, e, outcome, at, retryAt(at, op.attemptFence)), { orgId });
    return;
  }
  const caseId = e.providerCaseId ?? e.checkoutId ?? "";
  let claimAmount: { minor: bigint; currency: string } | undefined;
  if (op.operation === "claim" && e.orderId) {
    const [order] = await db.select({ totalMinor: orders.totalMinor, currency: orders.currency }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, e.orderId)));
    if (order && order.totalMinor > 0n) claimAmount = { minor: order.totalMinor, currency: order.currency };
  }
  const result = op.operation === "cancellation" ? await port.recordCancellation({ key: op.operationKey, caseId }, { timeoutMs: 10_000, retries: 0 })
    : op.operation === "claim" && port.submitClaim
      ? await port.submitClaim({ key: op.operationKey, caseId, disputeId: op.operationKey.slice("claim:".length), reason: "chargeback", ...(claimAmount ? { amount: claimAmount } : {}) }, { timeoutMs: 10_000, retries: 0 })
      : null;
  if (result === null) {
    await withTx(db, (tx) => tx.update(fraudOperations).set({ state: "refused", leaseUntil: null, nextDueAt: null, lastErrorCode: "unsupported", updatedAt: now() }).where(where), { orgId });
    return;
  }
  if (result.ok) {
    const remoteId = result.value && typeof result.value === "object" && "claimId" in result.value ? String(result.value.claimId) : null;
    await withTx(db, (tx) => tx.update(fraudOperations).set({ state: "confirmed", remoteId, leaseUntil: null, nextDueAt: null, lastErrorCode: null, updatedAt: now() }).where(where), { orgId });
  } else if (result.error.kind === "retryable" || (result.error.kind === "provider" && result.error.unknown)) {
    await retryOperation(db, op, result.error.code, now());
  } else {
    await withTx(db, (tx) => tx.update(fraudOperations).set({ state: "refused", leaseUntil: null, nextDueAt: null, lastErrorCode: result.error.code, updatedAt: now() }).where(where), { orgId });
  }
}
