// Commerce's own record of governed actions, the same in both modes: the request rows, the one-time claim that lets a single caller run an
// approved action, and the append-only receipts. The decider (standalone.ts or base.ts) says yes or no; this file remembers what was asked and done.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { govOutcomeOutbox, govReceipts, govRequests, orders } from "../db/schema.ts";
import { UserError } from "../admin/input.ts";
import { lockCustomersOf, lockFailure } from "../customer/holders.ts";
import { lockOrder } from "../orders/common.ts";
import { orderRefMatch } from "../orders/holds.ts";
import { orderRefKey, orderRefKeys, orderRefKeySql } from "../orders/order-ref.ts";
import { allocateReturnRefund } from "../orders/return-refund-balance.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { lockForBaseRefund } from "../orders/refund.ts";
import { projectedReceipt, type ProcessPlan } from "../returns/process.ts";
import { loadReturn, refundableOf, returnDetail, storeLegacyCredits } from "../returns/store.ts";
import { logger } from "../ops/log.ts";
import type { ActionName } from "./actions.ts";
import { GovernanceError } from "./port.ts";
import { isUnknownOutcome } from "./port.ts";
import type { Actor, Decision, GovernanceMode, GovRequest, Level, Outcome, Params, RequestStatus } from "./port.ts";

/** Time before Commerce expires its own pending requests. */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Row = typeof govRequests.$inferSelect;

export const toRequest = (r: Row): GovRequest => ({
  id: r.id, orgId: r.orgId, action: r.action as ActionName, params: r.params as Params, paramsSha256: r.paramsSha256, movesMoney: r.movesMoney,
  level: r.level as Level, requester: r.requester as Actor, idempotencyKey: r.idempotencyKey, status: r.status, executor: r.executor, approval: r.approval,
  approverId: r.approverId, decisionNote: r.decisionNote, decidedAt: r.decidedAt, reason: r.reason, claimedAt: r.claimedAt, firstRunAt: r.firstRunAt, outcome: (r.outcome ?? null) as Outcome | null,
  baseRequestId: r.baseRequestId, expiresAt: r.expiresAt, createdAt: r.createdAt,
});

type Receipt = {
  orgId: string; requestId: string | null; mode: GovernanceMode; action: string; event: typeof govReceipts.$inferInsert["event"];
  decision?: Decision["decision"]; requester: Pick<Actor, "id" | "display">; approverId?: string | null; note?: string | null; paramsSha256: string; detail?: unknown;
};

/** Adds one line to the append-only log. Joins the caller's transaction when given one. */
function receiptDetailWithProvenance(mode: GovernanceMode, detail: unknown): unknown {
  if (mode !== "action_ledger") return detail ?? null;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    return { decider: "action_ledger", ...(detail as Record<string, unknown>) };
  }
  return detail === undefined || detail === null ? { decider: "action_ledger" } : { decider: "action_ledger", value: detail };
}

export async function appendReceipt(q: Queryable, r: Receipt): Promise<void> {
  const dbMode: "standalone" | "base" = r.mode === "standalone" ? "standalone" : "base";
  await q.insert(govReceipts).values({
    orgId: r.orgId, id: randomUUIDv7(), requestId: r.requestId, mode: dbMode, action: r.action, event: r.event, decision: r.decision ?? null,
    requesterId: r.requester.id, requesterDisplay: r.requester.display, approverId: r.approverId ?? null, note: r.note ?? null, paramsSha256: r.paramsSha256,
    detail: receiptDetailWithProvenance(r.mode, r.detail),
  });
}

const receiptOf = (mode: Receipt["mode"], req: GovRequest, event: Receipt["event"], extra: Partial<Receipt> = {}): Receipt =>
  ({ orgId: req.orgId, requestId: req.id, mode, action: req.action, event, requester: req.requester, paramsSha256: req.paramsSha256, ...extra });

export async function getRequest(q: Queryable, orgId: string, id: string, lock = false): Promise<GovRequest | undefined> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return undefined;
  const query = q.select().from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id.toLowerCase())));
  const [row] = await (lock ? query.for("update") : query);
  return row ? toRequest(row) : undefined;
}

export const requireRequest = async (q: Queryable, orgId: string, id: string, lock = false): Promise<GovRequest> => {
  const found = await getRequest(q, orgId, id, lock);
  if (!found) throw new GovernanceError(404, "not_found", "no such request");
  return found;
};

/** Expires local pending requests. Base owns decisions for requests it holds.
 *  Checks cheaply with a read-only index probe first so GET /approvals does not open a write transaction when nothing is due. */
export async function expireDue(db: Db, orgId: string, mode: Receipt["mode"], now: Date): Promise<void> {
  const [stale] = await withOrg(orgId, () => db.select({ id: govRequests.id }).from(govRequests)
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.status, "pending"), isNull(govRequests.baseRequestId), lte(govRequests.expiresAt, now)))
    .limit(1));
  if (!stale) return;
  await withTx(db, async (tx) => {
    const due = await tx.update(govRequests).set({ status: "expired", updatedAt: now })
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.status, "pending"), isNull(govRequests.baseRequestId), lte(govRequests.expiresAt, now))).returning();
    for (const row of due) await appendReceipt(tx, receiptOf(mode, toRequest(row), "expired"));
  }, { orgId });
}

/** What a request holds when the decider reports it already ran (Base runs money, and may have run the rest): Commerce keeps the state, not a result of its own. */
export const REMOTE_EXECUTED: Outcome = { ok: true, detail: { executedBy: "base" } };

export type NewRequest = {
  orgId: string; action: ActionName; params: Params; paramsSha256: string; movesMoney: boolean; level: Level; requester: Actor; idempotencyKey: string;
  status: "pending" | "approved" | "executed"; executor: "commerce" | "base"; approval: GovRequest["approval"]; approverId?: string | null; reason: string; note?: string | null;
  baseRequestId?: string | null; receiptDetail?: Record<string, unknown>; now: Date;
  /** When Base was asked, before its reply: a Base refund settles the credit the order had then (orders/edit-balance.ts). Defaults to `now`. */
  askedAt?: Date;
  /** Where Base was asked among the order's money writes (baseRefundAskSeq, db/0732): the late-Base rule compares this with the other writes' write_seq. */
  askedSeq?: bigint | null;
};

/** The request this key already made, if any. The same key with other parameters is a conflict, not a replay. */
export async function findByKey(q: Queryable, orgId: string, key: string, action: string, paramsSha256: string): Promise<GovRequest | undefined> {
  const [row] = await q.select().from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.idempotencyKey, key)));
  if (!row) return undefined;
  if (row.paramsSha256 !== paramsSha256 || row.action !== action) {
    throw new GovernanceError(409, "idempotency_conflict", "that idempotency key was already used for a different action or different parameters");
  }
  return toRequest(row);
}

/**
 * What an Idempotency-Key already made in this org, whoever asked: the action and its stored parameters. A route reads this BEFORE its planner, because
 * a planner reads the state the first try changed (a refund that used the order up, a balance a payment closed) and then refuses or computes other
 * parameters, so the retry of a request that worked never reached `findByKey`.
 */
export async function priorByKey(q: Queryable, orgId: string, key: string): Promise<{ action: ActionName; params: Params } | undefined> {
  const [row] = await q.select({ action: govRequests.action, params: govRequests.params }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.idempotencyKey, key)));
  return row ? { action: row.action as ActionName, params: row.params as Params } : undefined;
}

/** Inserts the request and its first receipt together. A concurrent insert of the same key loses and returns the winner's row. */
export async function insertRequest(db: Db, mode: Receipt["mode"], n: NewRequest): Promise<GovRequest> {
  return insertRequestIn(db, mode, n).catch((error) => {
    // The customer's row is held by an erasure (or a merge) and the wait ran out, or the two deadlocked: nothing was recorded. A 409 the caller can send again, never a 500.
    if (lockFailure(error)) throw new GovernanceError(409, "in_progress", "another change to this customer is running; nothing was recorded. Send the same request again");
    throw error;
  });
}

const insertRequestIn = (db: Db, mode: Receipt["mode"], n: NewRequest): Promise<GovRequest> =>
  withTx(db, async (tx) => {
    // The request is labelled, when it is written, with the customers its parameters name (db/0623: by id, by order or draft, by the holder of an address). An erasure of one of them reads the
    // requests labelled with them and holds their row until it commits, so a request written meanwhile would be labelled with the person and never read. This writer takes those rows first
    // (shared, in id order, before any other row here) and so waits for the erasure, and is labelled after it (src/customer/holders.ts).
    await lockCustomersOf(tx, n.orgId, async () => (await tx.execute<{ id: string }>(sql`select unnest(case when base.cm_about_shop(${n.action}) then array[]::uuid[]
      else base.cm_subject_customers(${n.orgId}::uuid, null, ${JSON.stringify(n.params)}::jsonb, clock_timestamp(), false) end) as id`)).rows.map((r) => r.id));
    // A Base refund settles the credit the order had when Base was asked: it takes the order's lock and checks the credit after the request row exists (orders/edit-balance.ts).
    const overdrawn = n.action === "cm.payment.refund" && n.executor === "base" ? await lockForBaseRefund(tx, n.orgId, n.params) : null;
    let returnLineAmounts: Record<string, string> | undefined;
    if (n.action === "cm.payment.refund" && typeof n.params.returnId === "string") {
      const ret = await loadReturn(tx, n.orgId, n.params.returnId);
      const locked = await lockOrder(tx, n.orgId, ret.orderId);
      const fenced = await fenceRefusal(tx, locked, "refund_items");
      if (fenced) throw new UserError(409, fenced);
      await storeLegacyCredits(tx, n.orgId, ret.orderId);
      const detail = await returnDetail(tx, n.orgId, n.params.returnId, true);
      const replay = await findByKey(tx, n.orgId, n.idempotencyKey, n.action, n.paramsSha256);
      if (replay) return replay;
      const projected = n.params.processReturn
        ? new Map(projectedReceipt(detail, n.params.processReturn as ProcessPlan).lines.map(line => [line.id, line.receivedQuantity]))
        : undefined;
      const { refundableMinor, remaining, fees } = await refundableOf(tx, n.orgId, detail, projected);
      const amount = BigInt(n.params.amountMinor as number);
      if (amount > refundableMinor) {
        throw new UserError(409, "The requested amount exceeds the remaining refundable value of this return.", { field: projected ? "input.financialTransfer.issueRefund.orderTransactions" : "amountMinor" });
      }
      // Each line's fee comes off that line, the rest is shared in proportion: the same credits whatever order the lines come in.
      const credits = allocateReturnRefund(amount, [...remaining].map(([lineId, left]) => ({ lineId, left, fee: fees.get(lineId) ?? 0n })));
      returnLineAmounts = Object.fromEntries(Object.entries(credits).map(([line, credit]) => [line, String(credit)]));
    }
    const [row] = await tx.insert(govRequests).values({
      returnLineAmounts, orgId: n.orgId, id: randomUUIDv7(), action: n.action, params: n.params, paramsSha256: n.paramsSha256, movesMoney: n.movesMoney, level: n.level, requester: n.requester,
      requesterId: n.requester.id, idempotencyKey: n.idempotencyKey, status: n.status, executor: n.executor, approval: n.approval, approverId: n.approverId ?? null,
      decidedAt: n.status === "pending" ? null : n.now,
      ...(n.status === "executed" ? { outcome: REMOTE_EXECUTED } : {}), decisionNote: n.note ?? null, reason: n.reason, baseRequestId: n.baseRequestId ?? null,
      expiresAt: new Date(n.now.getTime() + PENDING_TTL_MS), createdAt: n.askedAt ?? n.now, updatedAt: n.now,
      // Under the order's lock (lockForBaseRefund): the request's place among the order's refunds and edits (db/0731), as theirs is.
      writeSeq: n.action === "cm.payment.refund" && n.executor === "base" ? sql`nextval('base.cm__money_write_seq')` : null,
      askedSeq: n.action === "cm.payment.refund" && n.executor === "base" ? n.askedSeq ?? null : null,
    }).onConflictDoNothing({ target: [govRequests.orgId, govRequests.idempotencyKey] }).returning();
    if (!row) return (await findByKey(tx, n.orgId, n.idempotencyKey, n.action, n.paramsSha256))!;
    const request = toRequest(row);
    await overdrawn?.(request.id);
    await appendReceipt(tx, receiptOf(mode, request, "requested", {
      decision: n.status === "pending" ? "needs_approval" : "allow", approverId: n.approverId, note: n.note ?? n.reason, detail: { level: n.level, approval: n.approval, executor: n.executor, ...(n.receiptDetail ?? {}) },
    }));
    return request;
  }, { orgId: n.orgId });

/** Writes the receipt for an action that was refused. Nothing else is stored: no request exists. */
export const recordDenied = (db: Db, mode: Receipt["mode"], orgId: string, action: string, requester: Actor, paramsSha256: string, reason: string, code?: string) =>
  appendReceipt(db, { orgId, requestId: null, mode, action, event: "denied", decision: "deny", requester, paramsSha256, note: reason, detail: { code } });

/** A claim this old on a resumable action is taken to be dead (its caller crashed): Stripe calls are bounded far below it. */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

/**
 * Lets exactly one caller run an approved action. The first caller to set `claimed_at` gets the request back; every other caller, and
 * every later one, gets null. Only Commerce's own actions can be claimed (Base runs the rest). A caller that crashes after the claim leaves
 * the request `approved` with `claimed_at` set: it is not run again by itself, and the operator sees it there. The exception is a `resumable`
 * action (`reclaimAfterMs`): its executor finds its own committed work, so a claim older than that is taken over.
 */
export async function claimRequest(db: Db, orgId: string, id: string, reclaimAfterMs?: number, requireUnheldShop = false): Promise<GovRequest | null> {
  const unclaimed = reclaimAfterMs === undefined ? isNull(govRequests.claimedAt)
    : or(isNull(govRequests.claimedAt), lte(govRequests.claimedAt, sql`now() - ${`${reclaimAfterMs} milliseconds`}::interval`));
  // Test the shop hold in the UPDATE's snapshot. A hold that appeared since approval also blocks a stale-claim takeover.
  const shopMayRun = requireUnheldShop ? sql`not exists (${baseHolds(db, orgId)})` : undefined;
  // The first claim also starts the request's clock (`first_run_at`): later claims, and requests that ran before the column existed (their last claim), keep it.
  const [row] = await db.update(govRequests).set({ claimedAt: sql`now()`, firstRunAt: sql`coalesce(${govRequests.firstRunAt}, ${govRequests.claimedAt}, now())` })
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id), inArray(govRequests.status, [...RUNNABLE]), eq(govRequests.executor, "commerce"), isNull(govRequests.executionResult), unclaimed, shopMayRun)).returning();
  return row ? toRequest(row) : null;
}

/** Gives back the claim of a request whose executor gave up before it changed anything (`notRun`, run.ts): it is as it was before the claim, so the same request runs again. */
export async function releaseClaim(db: Db, orgId: string, id: string): Promise<void> {
  await db.update(govRequests).set({ claimedAt: null }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id), inArray(govRequests.status, [...RUNNABLE])));
}

/** The statuses a request can be run from: approved and not yet started, or started with an end that is not known (the same key runs it again). */
const RUNNABLE = ["approved", "outcome_unknown"] as const;
export const isRunnable = (s: RequestStatus): boolean => (RUNNABLE as readonly string[]).includes(s);

export async function storeExecutionResult(tx: Tx, orgId: string, id: string, result: { status: number; body: unknown }): Promise<void> {
  await tx.update(govRequests).set({ executionResult: result })
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id), eq(govRequests.status, "approved")));
}

export async function executionResult(db: Db, orgId: string, id: string): Promise<unknown> {
  const [row] = await db.select({ result: govRequests.executionResult }).from(govRequests)
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id)));
  return row?.result;
}

export async function clearExecutionResult(db: Db, orgId: string, id: string): Promise<void> {
  await db.update(govRequests).set({ executionResult: null })
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, id)));
}

/** What an ok outcome keeps when it keeps no body: the status, and a marker where the body was (the same stub an erasure leaves). */
export const withoutBody = <O extends Outcome>(outcome: O): O => {
  if (isUnknownOutcome(outcome) || !outcome.ok) return outcome;
  const status = (outcome.detail as { status?: unknown } | undefined)?.status;
  return { ok: true, detail: { ...(typeof status === "number" ? { status } : {}), body: { redacted: true } } } as O;
};

/**
 * The outcome a request may store: the one it was given, or, when it names an erased customer, the status without the body. A request is made, runs and is settled in three transactions, and an
 * erasure of a person the request names may run between any two of them. What it scrubbed of the request then is all it could scrub: the outcome of a request that had not ended was not there yet.
 * So an outcome that arrives for a request that names an erased customer keeps the status and not the body, which echoes what the request carried. The caller that ran the action still gets its own result.
 * The request is labelled with the customers its outcome names when the outcome is written (db/0623), so the labels it has are not all of them: a completion's parameters name only its draft, and
 * its outcome names the order of the person whose address the draft carried. The check reads the labels the outcome will take as well, resolved as the trigger resolves them. A person erased
 * before this outcome was written has no address history left to resolve an address by, so an address in the outcome that is on the erasure list (cm__redacted_emails) and that no live customer holds now counts too (a person who signs up again with an erased address is a new person).
 * The check reads what is committed, so the caller holds the customers' rows first (`lockOutcomeCustomers`): an erasure still running is then waited for, and read as committed.
 */
export async function checkedOutcome<O extends Outcome>(tx: Tx, current: Pick<GovRequest, "orgId" | "id">, outcome: O): Promise<O> {
  if (isUnknownOutcome(outcome) || !outcome.ok) return outcome;
  const doc = JSON.stringify(outcome);
  const { rows } = await tx.execute<{ erased: boolean }>(sql`select
      exists (select 1 from base.cm__customers c where c.org_id = r.org_id and c.redacted_at is not null and c.id = any(coalesce(r.subject_customer_ids, array[]::uuid[])))
      or (not base.cm_about_shop(r.action) and (
        exists (select 1 from base.cm__customers c where c.org_id = r.org_id and c.redacted_at is not null
          and c.id = any(base.cm_subject_customers(r.org_id, null::text, ${doc}::jsonb, clock_timestamp(), false)))
        or exists (select 1 from unnest(base.cm_json_emails(${doc}::jsonb)) e join base.cm__redacted_emails x on x.org_id = r.org_id and x.email_sha256 = encode(sha256(convert_to(e, 'UTF8')), 'hex')
          where not exists (select 1 from base.cm__customers h where h.org_id = r.org_id and h.redacted_at is null and lower(btrim(h.email)) = e)))) as erased
    from base.cm__gov_requests r where r.org_id = ${current.orgId} and r.id = ${current.id}`);
  return rows[0]?.erased ? withoutBody(outcome) : outcome;
}

/**
 * Takes the rows of the customers an outcome will be stamped with (db/0623: the ones the request already names, and the ones the outcome names), shared and in id order, before any request row,
 * as `insertRequestIn` does for the parameters. An erasure holds a customer's row until it commits, so a settle of a request that names that customer waits for it, and `checkedOutcome` then reads the
 * erasure as committed. Without this the settle ran at once, read no erasure, and stored the address in the outcome, its receipt and its subject list after the erasure had read the request.
 */
export async function lockOutcomeCustomers(tx: Tx, orgId: string, id: string, outcome: Outcome): Promise<void> {
  if (isUnknownOutcome(outcome) || !outcome.ok) return;
  const doc = JSON.stringify(outcome);
  await lockCustomersOf(tx, orgId, async () => (await tx.execute<{ id: string }>(sql`select unnest(case when base.cm_about_shop(r.action) then array[]::uuid[]
    else coalesce(r.subject_customer_ids, array[]::uuid[]) || base.cm_subject_customers(r.org_id, null::text, ${doc}::jsonb, clock_timestamp(), false) end) as id
    from base.cm__gov_requests r where r.org_id = ${orgId} and r.id = ${id}`)).rows.map((r) => r.id));
}

/** How many times a settle that runs out of lock wait on the customers' rows is tried before it keeps the status without the body. */
const SETTLE_TRIES = 3;

/**
 * Runs one transaction that settles or reports an outcome and takes the customers' rows first. `attempt` gets the outcome and whether to take those rows. A lock wait that ran out, a deadlock or an address
 * that changed hands rolled the whole transaction back, so it is run again in a new one. If it keeps failing (an erasure that runs longer than the lock wait), the request ends all the same, with its status
 * and without its body and without the customers' rows: the caller that ran the action has been answered, and a request left `approved` with no outcome would stay so until the same key came again.
 */
export async function withCustomerLocks<T>(outcome: Outcome, attempt: (outcome: Outcome, lockCustomers: boolean) => Promise<T>): Promise<T> {
  for (let tries = 1; tries <= SETTLE_TRIES; tries++) {
    try { return await attempt(outcome, true); } catch (error) { if (!lockFailure(error)) throw error; }
  }
  logger.warn("governance.settle_without_body", { tries: SETTLE_TRIES, reason: "the customers' rows stayed held" });
  return attempt(withoutBody(outcome), false);
}

/**
 * Scrubs bearer query credentials (such as `?key=<hex>` on hosted checkout URLs) before writing to the append-only
 * `cm__gov_receipts` audit table, while `cm__gov_requests.outcome` keeps the exact response for `Idempotency-Key` replay.
 */
function scrubReceiptDetail(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubReceiptDetail);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "checkoutUrl" || key === "checkout_url") && typeof v === "string") {
      const parsed = URL.parse(v);
      out[key] = parsed ? `${parsed.origin}${parsed.pathname}` : "[redacted]";
    } else {
      out[key] = scrubReceiptDetail(v);
    }
  }
  return out;
}

/** Updates a request already locked by this transaction, with one receipt for the transition. */
export async function settleLockedRequest(tx: Tx, mode: Receipt["mode"], current: GovRequest, outcome: Outcome): Promise<GovRequest> {
  if (current.status === "executed" || current.status === "failed") return current;
  if (!isRunnable(current.status)) throw new GovernanceError(409, "not_approved", `the request is ${current.status}, not approved, so it has no outcome to report`);
  const key = and(eq(govRequests.orgId, current.orgId), eq(govRequests.id, current.id));
  if (isUnknownOutcome(outcome)) {
    const [row] = await tx.update(govRequests).set({ status: "outcome_unknown", outcome, claimedAt: null, updatedAt: sql`now()` }).where(key).returning();
    const request = toRequest(row);
    await appendReceipt(tx, receiptOf(mode, request, "outcome_unknown", { approverId: request.approverId, note: outcome.reason, detail: { reason: outcome.reason } }));
    return request;
  }
  outcome = await checkedOutcome(tx, current, outcome);
  const status = outcome.ok ? "executed" : "failed";
  const [row] = await tx.update(govRequests).set({ status, outcome, updatedAt: sql`now()` }).where(key).returning();
  const request = toRequest(row);
  await appendReceipt(tx, receiptOf(mode, request, status, {
    approverId: request.approverId, note: outcome.ok ? null : outcome.error, detail: outcome.ok ? scrubReceiptDetail(outcome.detail ?? null) : { error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) },
  }));
  if (request.level === 2 && outcome.ok) logger.info("governance.notify", { orgId: current.orgId, requestId: current.id, action: request.action, requester: request.requester.display });
  return request;
}

/** Records how the action ended. The optional write shares the transaction of a new final outcome. */
export async function settleRequest(db: Db, mode: Receipt["mode"], orgId: string, id: string, outcome: Outcome, then?: (tx: Tx, request: GovRequest) => Promise<void>): Promise<GovRequest> {
  return withCustomerLocks(outcome, (o, lockCustomers) => withTx(db, async (tx) => {
    if (lockCustomers) await lockOutcomeCustomers(tx, orgId, id, o);
    const current = await requireRequest(tx, orgId, id, true);
    const settled = await settleLockedRequest(tx, mode, current, o);
    if (then && current.status !== settled.status && !isUnknownOutcome(o)) await then(tx, settled);
    return settled;
  }, { orgId }));
}

/** Moves a pending request to approved or rejected, in a transaction that has the row locked. */
export async function recordDecision(tx: Tx, mode: Receipt["mode"], current: GovRequest, d: {
  verdict: "approve" | "reject"; approver: Pick<Actor, "id"> & { principalId?: string }; note?: string; baseRequestId?: string | null; executor?: "commerce" | "base"; now: Date;
  /** The decider reports the action already ran: the request ends `executed`, and no one here runs it. */
  executed?: boolean;
}): Promise<GovRequest> {
  const status = d.verdict === "approve" ? (d.executed ? "executed" : "approved") : "rejected";
  const [row] = await tx.update(govRequests).set({
    status, ...(d.executed && d.verdict === "approve" ? { outcome: REMOTE_EXECUTED } : {}), approval: d.verdict === "approve" ? "person" : current.approval, approverId: d.approver.id, decisionNote: d.note ?? null, decidedAt: d.now, updatedAt: d.now,
    ...(d.executor ? { executor: d.executor } : {}), ...(d.baseRequestId ? { baseRequestId: d.baseRequestId } : {}),
  }).where(and(eq(govRequests.orgId, current.orgId), eq(govRequests.id, current.id))).returning();
  const request = toRequest(row);
  await appendReceipt(tx, receiptOf(mode, request, status === "rejected" ? "rejected" : "approved", { approverId: d.approver.id, note: d.note ?? null, ...(d.approver.principalId ? { detail: { approverPrincipalId: d.approver.principalId } } : {}) }));
  return request;
}

export type ListRequestsFilter = {
  action?: ActionName;
  orderId?: string;
  targetId?: string;
};

const SHOPIFY_ORDER_GID = /^gid:\/\/shopify\/Order\/(\d{1,18})$/i;
const ORDER_NUMBER_HASH = /^#(\d{1,9})$/;

async function resolveOrderRefKeys(db: Queryable, orgId: string, rawRef: string): Promise<string[]> {
  const trimmed = rawRef.trim();
  const gidMatch = SHOPIFY_ORDER_GID.exec(trimmed);
  const hashMatch = ORDER_NUMBER_HASH.exec(trimmed);
  const match = gidMatch
    ? eq(orders.legacyId, BigInt(gidMatch[1]!))
    : hashMatch
      ? eq(orders.number, Number(hashMatch[1]!))
      : orderRefMatch(trimmed);
  const [order] = match
    ? await db
      .select({ id: orders.id, number: orders.number, legacyId: orders.legacyId })
      .from(orders)
      .where(and(eq(orders.orgId, orgId), match))
      .limit(1)
    : [];
  if (order) {
    return [
      ...orderRefKeys(order),
      `u:#${order.number}`,
      `u:gid://shopify/order/${order.legacyId}`,
    ];
  }
  const keys = gidMatch
    ? [
      ...(gidMatch[1]!.length >= 10 ? [orderRefKey(gidMatch[1]!)] : []),
      `u:gid://shopify/order/${BigInt(gidMatch[1]!)}`,
      `u:${trimmed.toLowerCase()}`,
    ]
    : hashMatch
      ? [`n:${Number(hashMatch[1]!)}`, `u:#${Number(hashMatch[1]!)}`, `u:${trimmed.toLowerCase()}`]
      : [orderRefKey(trimmed), `u:${trimmed.toLowerCase()}`];
  return [...new Set(keys)];
}

export async function listRequests(
  db: Db,
  orgId: string,
  status?: RequestStatus,
  filter?: ListRequestsFilter,
): Promise<GovRequest[]> {
  const where = [
    eq(govRequests.orgId, orgId),
    status
      ? eq(govRequests.status, status)
      : inArray(govRequests.status, ["pending", "approved", "rejected", "executed", "failed", "expired", "outcome_unknown", "closed"]),
  ];

  if (filter?.action) {
    where.push(eq(govRequests.action, filter.action));
  }

  const idOrNumberKey = orderRefKeySql(sql`${govRequests.params} ->> 'idOrNumber'`);
  const orderIdKey = orderRefKeySql(sql`${govRequests.params} ->> 'orderId'`);

  if (filter?.orderId) {
    const keys = await resolveOrderRefKeys(db, orgId, filter.orderId);
    where.push(or(inArray(idOrNumberKey, keys), inArray(orderIdKey, keys))!);
  }

  if (filter?.targetId) {
    const keys = await resolveOrderRefKeys(db, orgId, filter.targetId);
    const lower = filter.targetId.trim().toLowerCase();
    where.push(or(
      inArray(idOrNumberKey, keys),
      inArray(orderIdKey, keys),
      sql`lower(${govRequests.params} ->> 'returnId') = ${lower}`,
      sql`lower(${govRequests.params} ->> 'customerId') = ${lower}`,
      sql`lower(${govRequests.params} ->> 'draftOrderId') = ${lower}`,
      sql`lower(${govRequests.params} ->> 'id') = ${lower}`,
    )!);
  }

  const rows = await db.select().from(govRequests)
    .where(and(...where))
    .orderBy(desc(govRequests.createdAt), desc(govRequests.id)).limit(200);
  return rows.map(toRequest);
}

/** Read-only count of requests in a status (for pending, excludes locally-expired rows without opening a write transaction). */
export async function countRequests(db: Db, orgId: string, status: RequestStatus | undefined, now: Date): Promise<number> {
  const where = [eq(govRequests.orgId, orgId)];
  if (status === "pending") {
    where.push(eq(govRequests.status, "pending"), or(sql`${govRequests.baseRequestId} is not null`, sql`${govRequests.expiresAt} > ${now}`)!);
  } else if (status) {
    where.push(eq(govRequests.status, status));
  } else {
    where.push(inArray(govRequests.status, ["pending", "approved", "rejected", "executed", "failed", "expired", "outcome_unknown", "closed"]));
  }
  const [row] = await withOrg(orgId, () => db.select({ n: sql<number>`count(*)::int` }).from(govRequests).where(and(...where)));
  return row?.n ?? 0;
}

function baseHolds(q: Queryable, orgId?: string) {
  const requests = () => q.select({ orgId: govRequests.orgId, id: govRequests.id, action: govRequests.action,
    status: govRequests.status, createdAt: govRequests.createdAt }).from(govRequests);
  const inBase = and(sql`${govRequests.baseRequestId} is not null`, orgId ? eq(govRequests.orgId, orgId) : undefined);
  const open = sql`${govRequests.status} in ('pending', 'approved', 'outcome_unknown')`;
  return requests().where(and(inBase, open)).unionAll(
    requests().innerJoin(govOutcomeOutbox, and(eq(govOutcomeOutbox.orgId, govRequests.orgId), eq(govOutcomeOutbox.requestId, govRequests.id)))
      .where(and(inBase, sql`not (${open})`, sql`${govOutcomeOutbox.state} = 'pending'`)),
  );
}

/**
 * Requests that Base still holds: they have a Base request id and are pending (a person decides in Base), approved or outcome-unknown (Base waits for the end),
 * or ended here with the outcome queued for Base and not yet delivered. Counted per shop. `orgId` limits it to one shop.
 */
export async function openInBase(q: Queryable, orgId?: string): Promise<{ orgId: string; count: number }[]> {
  const held = baseHolds(q, orgId).as("held");
  return q.select({ orgId: held.orgId, count: sql<number>`count(*)::int` }).from(held).groupBy(held.orgId).orderBy(held.orgId);
}

/** A few of the requests Base still holds for a shop (see `openInBase`): enough for a refusal to name them. */
export async function heldRequests(q: Queryable, orgId: string, limit = 5): Promise<{ id: string; action: string; status: RequestStatus }[]> {
  const held = baseHolds(q, orgId).as("held");
  return q.select({ id: held.id, action: held.action, status: held.status }).from(held).orderBy(held.createdAt).limit(limit);
}
