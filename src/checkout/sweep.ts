// Ends the checkouts whose Stripe session is over or must end, and gives their holds back. Two passes, closure first:
//
//  1. Closure. A payment on a cart marks the cart's other open checkouts (`close_requested_at`, set by the order code): their sessions can
//     still be paid in another tab, so each session is ended at Stripe now, and the hold is given back only when Stripe confirms. This
//     pass has its own query, its own share of the run's time, and goes first, so slow ordinary rows cannot hold it up.
//  2. Due holds. A hold lasts five minutes longer than its session, so an open checkout past its expiry has a session that is already
//     over. This covers a missed `expired` webhook.
//
// The rule for both: a checkout that has a Stripe session is released only after Stripe itself says the session is over, which is an
// `expired` answer or a successful expire call. No Stripe client, a Stripe error, a call that did not answer in time, a status that is
// not `expired`, or a session that is paid all leave the hold in place (and say so), because releasing under a paid session gives the
// stock and the discount use to the next shopper and lets the cart pay twice.
//
// Every row is handled on its own: an error on one is logged and the sweep goes on. The run is bounded by time, and so is every step of
// it, the database work as well as Stripe: a Stripe call, a release, and the note that puts a row back each get at most the time the run
// has left (and at most `callTimeoutMs`), and a wait for a row lock is cut off after `LOCK_WAIT_MS`. Every row the run looked at and left
// open is put back (`sweep_retry_at`), whether Stripe failed, did not answer, or answered that the session is paid and waits for its
// order. Both passes visit rows in the order they became eligible, even when every cooldown has passed between runs. The end of the run keeps a
// short tail for those notes, so the last row looked at is put back too.
import { and, eq, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { checkouts } from "../db/schema.ts";
import { log, logger } from "../ops/log.ts";
import { pgError } from "./db-errors.ts";
import { dropCoupon } from "./coupon.ts";
import { releaseCheckout } from "./release.ts";
import type { CallOptions, StripePort } from "./stripe.ts";

export type SweepResult = {
  released: number;
  /** Sessions Stripe reports as complete although their checkout has no order yet. Their holds stay; the webhook (or a person) must settle them. */
  paid: string[];
  /** Checkouts (by session id, or checkout id when there is none) whose Stripe state could not be established this run. Their holds stay. */
  unresolved: string[];
  /** Checkouts marked for closure whose session Stripe confirmed over this run (ended by this run, or already ended). */
  closed: number;
};

const DEFAULT_LIMIT = 50;
/** Wall-clock budget for one run: a cron function must finish inside its own time limit (10 s on a default plan). */
const DEFAULT_BUDGET_MS = 8_000;
/** The part of the budget the closure pass may use; the due pass then still has the rest, and gets the unused part too. */
const CLOSE_SHARE = 0.4;
/** The most one Stripe call may take. stripe-node alone would allow 10 s a try. */
const DEFAULT_CALL_TIMEOUT_MS = 2_500;
/** With less time than this left, no call is started. */
const MIN_CALL_MS = 100;
/** Minimum wait before checking a session again. */
export const RETRY_AFTER_MS = 8 * 60 * 1000;
/** The most a database step of the sweep waits for a row lock: a row a request holds is not worth more of the run than this. */
const LOCK_WAIT_MS = 500;
/** The tail of the run kept for putting rows back: no Stripe call is started in it. */
const NOTE_TAIL_MS = 250;
const PAGE = 100;
const CLOSE_BATCH = 20;

type Row = { providerSessionId: string | null; orgId: string; id: string; stripeSessionId: string | null; eligibleAt: string };

/**
 * Runs `run` in one transaction whose statements may take `ms` at most and wait at most `LOCK_WAIT_MS` for a lock. `withTx` has fixed
 * timeouts (15 s and 5 s), which are longer than the time a cron run may have left. Set per transaction, as in `withTx`.
 */
class SweepDeadline extends Error {}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const boundedTx = <T>(db: Db, until: number, run: (tx: Tx) => Promise<T>, orgId?: string): Promise<T> => {
  if (orgId !== undefined && !UUID.test(orgId)) throw new Error("Invalid transaction org ID");
  return db.transaction(async (tx) => {
    const statement = Math.floor(until - Date.now());
    if (statement < 1) throw new SweepDeadline("Checkout sweep database budget expired");
    await tx.execute(sql`select set_config('app.org_id', ${orgId ?? ""}, true), set_config('statement_timeout', ${String(statement)}, true), set_config('lock_timeout', ${String(Math.min(statement, LOCK_WAIT_MS))}, true), set_config('idle_in_transaction_session_timeout', '30000', true)`);
    if (Date.now() >= until) throw new SweepDeadline("Checkout sweep database budget expired");
    return run(tx);
  });
};

export type SweepOptions = {
  now?: Date;
  stripe?: StripePort;
  /** Only this shop's checkouts are swept (the payments shop, src/ops/payments-shop.ts). */
  paymentsShop?: string;
  /** Most releases in the due pass. */
  limit?: number;
  /** Wall-clock budget of the whole run, in ms. */
  budgetMs?: number;
  /** Part of that budget for the closure pass. Default 40%. */
  closeBudgetMs?: number;
  /** The most one Stripe call may take, in ms. */
  callTimeoutMs?: number;
  pageSize?: number;
  /** Rows the closure pass reads at a time. */
  closeBatch?: number;
};

export async function sweepExpiredCheckouts(db: Db, opts: SweepOptions = {}): Promise<SweepResult> {
  const now = opts.now ?? new Date();
  const { stripe } = opts;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const pageSize = opts.pageSize ?? PAGE;
  const closeBatch = opts.closeBatch ?? CLOSE_BATCH;
  const callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  /** No Stripe call is started after this, so the rows looked at last can still be put back before `deadline`. */
  const workDeadline = deadline - Math.min(NOTE_TAIL_MS, Math.floor(budgetMs * 0.25));
  const closeDeadline = Math.min(workDeadline, startedAt + (opts.closeBudgetMs ?? Math.floor(budgetMs * CLOSE_SHARE)));
  const result: SweepResult = { released: 0, paid: [], unresolved: [], closed: 0 };
  const timeLeft = (until: number) => until - Date.now() >= MIN_CALL_MS;
  const retryAt = new Date(now.getTime() + RETRY_AFTER_MS);
  const onlyShop = opts.paymentsShop ? eq(checkouts.orgId, opts.paymentsShop) : undefined;
  const dueNow = or(isNull(checkouts.sweepRetryAt), lte(checkouts.sweepRetryAt, now));

  /**
   * One step of the run (a Stripe call or a database transaction), given the time the run has left (at most `callTimeoutMs`). The step
   * bounds its own request or statements, and this bounds the wait itself, which also covers waiting for a pool connection.
   */
  async function call<T>(until: number, run: (options: CallOptions) => Promise<T>): Promise<T> {
    const ms = Math.min(callTimeoutMs, until - Date.now());
    if (ms < MIN_CALL_MS) throw new Error("no time left in this run for another step");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = run({ timeoutMs: ms, retries: 0 });
    answer.catch(() => {}); // a call that loses the race may still fail later; nobody is waiting for it then
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Stripe did not answer within ${ms} ms`)), ms + 50); });
    try { return await Promise.race([answer, expired]); } finally { clearTimeout(timer); }
  }

  /** A database transaction as one bounded step of the run: it ends by the run's deadline, whatever it waits for. */
  async function inTx<T>(run: (tx: Tx) => Promise<T>, until = deadline, orgId = opts.paymentsShop): Promise<T> {
    const budget = Math.min(until, Date.now() + callTimeoutMs);
    const ms = budget - Date.now();
    if (ms < 1) throw new SweepDeadline("Checkout sweep database budget expired");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SweepDeadline("Checkout sweep database budget expired")), ms);
    });
    try {
      return await Promise.race([boundedTx(db, budget, run, orgId), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function readPage<T>(until: number, select: (tx: Tx) => Promise<T[]>): Promise<T[]> {
    try {
      return await inTx(select, until);
    } catch (error) {
      const code = pgError(error)?.code;
      if (error instanceof SweepDeadline || code === "57014" || code === "55P03") return [];
      throw error;
    }
  }

  /** Puts the row back until `retryAt`. Never throws: failing to note it (a lock, no time left) only means the next run looks again. */
  async function putBack(row: Row) {
    try {
      await inTx((tx) => tx.update(checkouts).set({ sweepRetryAt: retryAt }).where(and(eq(checkouts.orgId, row.orgId), eq(checkouts.id, row.id), eq(checkouts.status, "open"))), deadline, row.orgId);
    } catch (error) {
      logger.warn("checkout.sweep_retry_not_noted", { orgId: row.orgId, checkoutId: row.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Looks at one open checkout: asks Stripe about its session and releases the hold when the session is over.
   * Returns "released" or "over" (the session is over; for closure that is the whole job) or undefined (the hold stays).
   */
  async function look(row: Row, until: number, closure: boolean): Promise<"over" | undefined> {
    const { stripeSessionId } = row;
    let over = false;
    try {
      if (stripeSessionId) {
        if (!stripe) { result.unresolved.push(stripeSessionId); return; }
        const session = await call(until, (o) => stripe.retrieveSession(stripeSessionId, o));
        if (session.status === "complete") {
          if (!result.paid.includes(stripeSessionId)) result.paid.push(stripeSessionId);
          log("error", closure ? "checkout.sweep_second_payment" : "checkout.sweep_paid_without_order", { orgId: row.orgId, checkoutId: row.id, sessionId: stripeSessionId, paymentStatus: session.payment_status });
          await putBack(row); // nothing to do until its own event settles it; do not read it again at the head of the queue
          return;
        }
        if (session.status === "open") {
          // Throws when the session completed since the read above; then the hold stays and the next look sees it complete.
          await call(until, (o) => stripe.expireSession(stripeSessionId, o));
        } else if (session.status !== "expired") {
          throw new Error(`Stripe reports session status ${session.status}, which is neither expired nor open`);
        }
        over = true;
      }
      const released = await inTx((tx) => releaseCheckout(tx, row.orgId, row.id, { stripeSessionId: row.providerSessionId ?? stripeSessionId }), deadline, row.orgId);
      // Not released: a payment on it may still succeed (an agent payment attempt, see reconcileAgentPayments), or it is no longer open. Look again later.
      if (!released) await putBack(row);
      if (released && !row.providerSessionId && stripe && timeLeft(until)) await dropCoupon(stripe, row.id, Math.min(callTimeoutMs, until - Date.now()));
      if (released && !closure) result.released++;
      return "over";
    } catch (error) {
      result.unresolved.push(stripeSessionId ?? row.id);
      logger.error("checkout.sweep_failed", error, { orgId: row.orgId, checkoutId: row.id, sessionId: stripeSessionId, sessionOver: over });
      await putBack(row);
    }
  }

  async function sweepPass(closure: boolean, until: number, batch: number) {
    // A retry queues behind rows already eligible and ahead of rows that first become due after its retry time.
    const scheduledAt = closure ? checkouts.closeRequestedAt : checkouts.expiresAt;
    const eligibleAt = sql`greatest(${scheduledAt}, ${checkouts.sweepRetryAt})`;
    const eligible = closure ? and(isNotNull(checkouts.closeRequestedAt), isNotNull(checkouts.stripeSessionId)) : lt(checkouts.expiresAt, now);
    const hasBudget = () => timeLeft(until) && (closure || result.released < limit);
    let after: Row | undefined;
    while (hasBudget()) {
      // Keep the cursor's full Postgres timestamp precision, including ties within one JavaScript millisecond.
      const pastCursor = after && sql`(${eligibleAt}, ${checkouts.id}, ${checkouts.orgId}) > (${after.eligibleAt}::timestamptz, ${after.id}::uuid, ${after.orgId}::uuid)`;
      const page: Row[] = await readPage(until, (tx) => tx.select({
        providerSessionId: sql<string | null>`case when ${checkouts.paymentProvider} in ('braintree','adyen','nmi','authorizenet','paypal') then ${checkouts.providerSessionId} end`,
        orgId: checkouts.orgId, id: checkouts.id, stripeSessionId: checkouts.stripeSessionId, eligibleAt: sql<string>`${eligibleAt}::text`,
      }).from(checkouts).where(and(eq(checkouts.status, "open"), eligible, dueNow, pastCursor, onlyShop))
        .orderBy(eligibleAt, checkouts.id, checkouts.orgId).limit(batch));
      for (const row of page) {
        if (!hasBudget()) return;
        if ((await look(row, until, closure)) === "over" && closure) result.closed++;
      }
      if (page.length < batch || !page.length) return;
      after = page.at(-1);
    }
  }

  if (stripe) await sweepPass(true, closeDeadline, closeBatch);
  else {
    const stuck = await readPage(closeDeadline, (tx) => tx.select({ id: checkouts.id, stripeSessionId: checkouts.stripeSessionId }).from(checkouts)
      .where(and(eq(checkouts.status, "open"), isNotNull(checkouts.closeRequestedAt), isNotNull(checkouts.stripeSessionId), onlyShop)).limit(closeBatch));
    for (const row of stuck) result.unresolved.push(row.stripeSessionId ?? row.id);
  }

  await sweepPass(false, workDeadline, pageSize);

  if (!stripe && result.unresolved.length) logger.warn("checkout.sweep_no_stripe_client", { checkouts: result.unresolved.length });
  return result;
}
