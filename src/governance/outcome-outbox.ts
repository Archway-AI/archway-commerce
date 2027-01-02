// Inline delivery and cron share one durable report per request. A committed claim
// UUID fences the reply, and next_attempt_at is the lease deadline while claimed.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { govOutcomeOutbox } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { paramsDigest } from "./canonical.ts";
import { checkedOutcome, isRunnable, lockOutcomeCustomers, requireRequest, settleLockedRequest, withCustomerLocks } from "./ledger.ts";
import { GovernanceError, isActionLedgerRef, isUnknownOutcome } from "./port.ts";
import type { DeliveryResult, GovernanceMode, GovRequest, Outcome } from "./port.ts";

const BASE_DELAY_MS = 10_000;
const MAX_DELAY_MS = 15 * 60_000;
/** The shortest time a claimed row is left alone. */
const LEASE_MS = 60_000;
/** Time added to a run's longest possible length: the database work around the sends. */
const LEASE_MARGIN_MS = 30_000;
const MAX_SENDS_PER_CLAIM = 2;
/** The adapter's own timeout for one send, when the caller does not say. */
const DEFAULT_SEND_TIMEOUT_MS = 5_000;
/** How long a report Base called invalid (400) waits before it is sent again. */
const INVALID_RETRY_MS = 60 * 60_000;
const DEFAULT_BATCH = 25;

/** How long the rows of one run stay claimed: the whole batch at the slowest a send can be, so a second deliverer never takes a row the first has not reached. */
const leaseMs = (sends: number, sendTimeoutMs: number) => Math.max(LEASE_MS, sends * sendTimeoutMs + LEASE_MARGIN_MS);

/** The wait after the n-th failed try: 10 s, then double each time, up to 15 minutes. It never gives up: a report that Base has not heard is the one that matters. */
const backoffMs = (attempts: number) => Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), MAX_DELAY_MS);

/** What is written to a log about an outcome: what it said, not what the action returned (that is on the request). */
const summary = (o: Outcome) => (isUnknownOutcome(o) ? { unknown: true, reason: o.reason } : o.ok ? { ok: true } : { ok: false, error: o.error });

type ReportKey = { orgId: string; requestId: string };
type ReportClaim = ReportKey & { claimId: string; baseRequestId: string | null; outcome: Outcome; attempts: number };
type Send = (baseRequestId: string, outcome: Outcome) => Promise<SendFailure | null>;
type Finished = { request: GovRequest; status?: "delivered" | "retrying" | "refused"; failure?: SendFailure };

export type SendFailure = { kind: "unavailable" | "invalid" | "refused" | "already_settled"; code: string; message: string; error?: GovernanceError };

const reportKey = ({ orgId, requestId }: ReportKey) =>
  and(eq(govOutcomeOutbox.orgId, orgId), eq(govOutcomeOutbox.requestId, requestId));

async function lockReport(tx: Tx, key: ReportKey) {
  const [row] = await tx.select().from(govOutcomeOutbox).where(reportKey(key)).for("update");
  return row;
}

async function takeClaim(tx: Tx, request: GovRequest, key: ReportKey, outcome: Outcome, attempts: number, now: Date, lease: number): Promise<ReportClaim> {
  const claimId = randomUUID();
  const row = { outcome, attempts, claimId, state: "pending" as const, nextAttemptAt: new Date(now.getTime() + lease), deliveredAt: null, lastError: null, updatedAt: now };
  // `created_at` is when the stored outcome was written: it moves when a different outcome replaces the stored one (an "unknown" report ended by its answer), and stays when only the
  // bookkeeping of a retry changes. An erasure scrubs the outcome by who held an address at that time (privacy.ts).
  await tx.insert(govOutcomeOutbox).values({ orgId: key.orgId, requestId: key.requestId, ...row, createdAt: now }).onConflictDoUpdate({
    target: [govOutcomeOutbox.orgId, govOutcomeOutbox.requestId],
    set: { ...row, createdAt: sql`case when ${govOutcomeOutbox.outcome} = ${JSON.stringify(outcome)}::jsonb then ${govOutcomeOutbox.createdAt} else ${now}::timestamptz end` },
  });
  return { orgId: key.orgId, requestId: key.requestId, claimId, outcome, attempts, baseRequestId: request.baseRequestId };
}

async function sendClaim(db: Db, claim: ReportClaim, send: Send, now: () => Date, lease: number, mode: GovernanceMode = "base"): Promise<Finished> {
  const failure: SendFailure | null = claim.baseRequestId
    ? await send(claim.baseRequestId, claim.outcome).catch((error): SendFailure => ({ kind: "unavailable", code: "send_failed", message: error instanceof Error ? error.message : String(error) }))
    : { kind: "refused", code: "no_base_request", message: "the request has no Base request id" };

  // The customers' rows come before the request's (an erasure takes them in that order), so an erasure still running is waited for and read as committed. The body that is queued is the checked one:
  // when the check ends this report with the status only (the erasure ran after the report was queued), the queue row keeps the same, so a later delivery does not send what the request no longer holds.
  const finished = await withCustomerLocks(claim.outcome, (outcome, lockCustomers) => withTx<Finished | ReportClaim>(db, async (tx) => {
    if (lockCustomers) await lockOutcomeCustomers(tx, claim.orgId, claim.requestId, outcome);
    const request = await requireRequest(tx, claim.orgId, claim.requestId, true);
    const row = await lockReport(tx, claim);
    if (row?.state !== "pending" || row.claimId !== claim.claimId) return { request };

    const at = now();
    if (isUnknownOutcome(claim.outcome) && !isUnknownOutcome(row.outcome as Outcome)) {
      return takeClaim(tx, request, claim, row.outcome as Outcome, 1, at, lease);
    }

    const key = reportKey(claim);
    const cleared = { claimId: null, updatedAt: at };
    const checked = await checkedOutcome(tx, request, outcome);
    if (checked !== outcome) await tx.update(govOutcomeOutbox).set({ outcome: checked }).where(key);
    if (failure?.kind === "refused") {
      await tx.update(govOutcomeOutbox).set({ ...cleared, state: "refused", lastError: failure.code }).where(key);
      return { request, status: "refused", failure };
    }

    const settled = !isUnknownOutcome(checked) && isRunnable(request.status)
      ? await settleLockedRequest(tx, mode, request, checked) : request;
    if (!failure || failure.kind === "already_settled") {
      await tx.update(govOutcomeOutbox).set({ ...cleared, state: "delivered", deliveredAt: at, lastError: failure?.code ?? null }).where(key);
      return { request: settled, status: "delivered" };
    }

    const invalid = failure.kind === "invalid";
    await tx.update(govOutcomeOutbox).set({
      ...cleared, nextAttemptAt: new Date(at.getTime() + (invalid ? INVALID_RETRY_MS : backoffMs(claim.attempts))),
      lastError: invalid ? `${failure.code}: ${failure.message}` : failure.message,
    }).where(key);
    return { request: settled, status: "retrying" };
  }, { orgId: claim.orgId }));

  if ("claimId" in finished) {
    const final = await sendClaim(db, finished, send, now, lease, mode);
    return { request: final.request, status: final.status };
  }
  return finished;
}

export async function reportOutcome(db: Db, key: ReportKey, outcome: Outcome, send: Send, now: () => Date, sendTimeoutMs: number, mode: GovernanceMode = "base"): Promise<GovRequest> {
  const lease = leaseMs(1, sendTimeoutMs);
  const targetMode: "base" | "action_ledger" = mode === "action_ledger" ? "action_ledger" : "base";
  // The customers' rows first, then the request's, as everywhere (an erasure holds a customer until it commits). What is queued, sent to Base and settled is the outcome after the check that the settle
  // makes (`checkedOutcome`): an erasure that committed before this transaction, or ran while it waited, leaves the status and no body.
  const claim = await withCustomerLocks(outcome, (outcome, lockCustomers) => withTx<ReportClaim | GovRequest>(db, async (tx) => {
    if (lockCustomers) await lockOutcomeCustomers(tx, key.orgId, key.requestId, outcome);
    const current = await requireRequest(tx, key.orgId, key.requestId, true);
    if (current.baseRequestId !== null) {
      const originMode: "base" | "action_ledger" = isActionLedgerRef(current.baseRequestId) ? "action_ledger" : "base";
      if (originMode !== targetMode) {
        throw new GovernanceError(
          409,
          targetMode === "action_ledger" ? "not_authorized_by_action_ledger" : "not_authorized_by_base",
          `request ${current.id} originated in ${originMode} mode and cannot be reported in ${targetMode} mode`,
        );
      }
    }
    if (current.status === "closed" || (current.executor === "commerce" && (current.status === "executed" || current.status === "failed"))) return current;
    outcome = await checkedOutcome(tx, current, outcome);
    const row = await lockReport(tx, key);
    const unknown = isUnknownOutcome(outcome);
    const priorIsFinal = !!row && !isUnknownOutcome(row.outcome as Outcome);
    if (row?.state === "closed" || (unknown && priorIsFinal)) return current;
    const at = now();
    if (row?.state === "pending" && row.claimId && row.nextAttemptAt > at) {
      if (!unknown && !priorIsFinal) {
        await tx.update(govOutcomeOutbox).set({ outcome, attempts: 0, updatedAt: at, createdAt: at }).where(reportKey(key));
        return current;
      }
      return unknown ? settleLockedRequest(tx, mode, current, outcome) : current;
    }
    if (priorIsFinal && row.state === "refused") {
      if (paramsDigest(row.outcome as Outcome) !== paramsDigest(outcome)) {
        logger.error("governance.outcome_not_queued", new Error("the request already has a refused final report"), {
          ...key, outcome: summary(outcome), why: row.lastError,
        });
      }
      throw new GovernanceError(409, row.lastError ?? "report_refused", "Base refused this request's final outcome");
    }
    if (priorIsFinal && row.state === "delivered") return current;

    if (unknown) {
      const marked = await settleLockedRequest(tx, mode, current, outcome);
      if (marked.status !== "outcome_unknown") return marked;
    }
    const toSend = priorIsFinal ? row.outcome as Outcome : outcome;
    const attempts = row?.state === "pending" && priorIsFinal === !unknown ? row.attempts + 1 : 1;
    return takeClaim(tx, current, key, toSend, attempts, at, lease);
  }, { orgId: key.orgId }));
  if (!("claimId" in claim)) return claim;
  const result = await sendClaim(db, claim, send, now, lease, mode);
  if (result.failure) {
    throw result.failure.error ?? new GovernanceError(409, result.failure.code, result.failure.message);
  }
  return result.request;
}

/** `sendTimeoutMs` bounds one send. Claim the batch for long enough to reach its last row. */
export async function deliverDue(db: Db, send: Send, clock: () => Date, opts: { orgId?: string; limit?: number; sendTimeoutMs?: number; mode?: GovernanceMode } = {}): Promise<DeliveryResult> {
  const limit = opts.limit ?? DEFAULT_BATCH;
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const now = clock();
  const claimId = randomUUID();
  const leasedUntil = new Date(now.getTime() + leaseMs(MAX_SENDS_PER_CLAIM * limit, sendTimeoutMs));
  const targetMode: "base" | "action_ledger" = (opts.mode ?? "base") === "action_ledger" ? "action_ledger" : "base";
  // The claim spans every org, or only `opts.orgId` when one is given (a SECURITY DEFINER function, db/0947_gov_outcome_claim_mode.sql), filtering
  // by originating governance mode before applying LIMIT so legacy reports cannot starve current-mode delivery.
  const claimed = await db.execute<ReportKey>(sql`
    select org_id as "orgId", request_id as "requestId"
    from base.cm_gov_outcome_claim_for_mode(${claimId}::uuid, ${now}::timestamptz, ${leasedUntil}::timestamptz, ${limit}::bigint, ${opts.orgId ?? null}::uuid, ${targetMode}::text)`);
  const result: DeliveryResult = { claimed: claimed.rows.length, delivered: 0, retrying: 0, refused: 0 };

  for (const key of claimed.rows) {
    const claim = await withTx(db, async (tx): Promise<ReportClaim | "wrong_mode" | null> => {
      const request = await requireRequest(tx, key.orgId, key.requestId, true);
      const row = await lockReport(tx, key);
      if (row?.state !== "pending" || row.claimId !== claimId || row.nextAttemptAt <= clock()) return null;
      const originMode: "base" | "action_ledger" = isActionLedgerRef(request.baseRequestId) ? "action_ledger" : "base";
      if (originMode !== targetMode) {
        await tx.update(govOutcomeOutbox).set({ claimId: null, nextAttemptAt: new Date(now.getTime() + 1_000), updatedAt: now }).where(reportKey(key));
        return "wrong_mode";
      }
      const outcome = row.outcome as Outcome;
      if (isUnknownOutcome(outcome) && request.status !== "outcome_unknown") {
        await tx.update(govOutcomeOutbox).set({ state: "delivered", claimId: null, deliveredAt: now, lastError: "superseded: the request ended here", updatedAt: now }).where(reportKey(key));
        return null;
      }
      const attempts = row.attempts + 1;
      await tx.update(govOutcomeOutbox).set({ attempts }).where(reportKey(key));
      return { ...key, outcome, attempts, claimId, baseRequestId: request.baseRequestId };
    }, { orgId: key.orgId });
    if (claim === "wrong_mode") {
      result.claimed--;
      continue;
    }
    if (!claim) continue;
    const finished = await sendClaim(db, claim, send, clock, leaseMs(1, sendTimeoutMs), opts.mode ?? "base");
    if (finished.status) result[finished.status]++;
  }
  return result;
}
