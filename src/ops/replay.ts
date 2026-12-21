// Runs the Stripe events the webhook kept (cm__provider_events with processed_at null: their transaction failed, or a refund waits for its
// order) through the webhook's own handler, oldest first. Each event goes through the same steps as the route (the refund list, the refund
// owner lookup, `receiveEvent`, then closing the sessions a payment marked), so a replay and a redelivery by Stripe cannot differ.
// `receiveEvent` is the gate: it skips an event that is already processed, so a replay can be repeated, and can race a real delivery.
//
// A recovery record is never applied from its stored snapshot:
//   a recovery's own record (see recover.ts): it holds a session read from Stripe at some past time. Replay asks recoverCheckout, which reads
//     the session again and checks it again, so a cached "paid" session is never applied after Stripe has said something else.
// And two kinds of row are not run every time:
//   a row that failed within the cooldown, or that has failed `maxAttempts` times, is skipped and listed, so rows that never succeed cannot fill
//     the oldest-first batch of every run and keep the events behind them from ever being looked at. `eventIds` runs the named rows whatever
//     their history. The history is kept in the row's payload under REPLAY_MARK (the table has no column for it): a fresh delivery by Stripe
//     overwrites the payload and so starts the row's history again, which is what a new delivery deserves.
import { settlementTax } from "../tax/operations.ts";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { CheckoutDeps } from "../checkout/config.ts";
import { closeWithinBudget } from "../checkout/close.ts";
import { checkoutIdOf } from "../checkout/orders.ts";
import { afterEvent } from "../checkout/tax-sale.ts";
import type { SessionLike } from "../checkout/orders.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { boundTo, orgInScope } from "../db/org-scope.ts";
import { providerEvents } from "../db/schema.ts";
import { paymentsFor } from "../shop/payments.ts";
import { detachSpentDiscounts } from "../subscriptions/discounts.ts";
import { invoiceSubscription } from "../subscriptions/webhooks.ts";
import type { InvoiceLike } from "../subscriptions/webhooks.ts";
import { receiveEvent, refundOwnership, withInvoiceLines, withInvoicePayment, withInvoicePaymentError, withLineItems, withRefundList } from "../webhooks/stripe.ts";
import { logger } from "./log.ts";
import { isRecoveryEvent, RECOVERY_PREFIX, recoverCheckout, recoveryEventId, recoverySessionOf } from "./recover.ts";

export type ReplayOutcome = {
  /** Null for an `--event` id that names no waiting row. */
  orgId: string | null;
  eventId: string;
  type: string | null;
  receivedAt: Date | null;
  /** What the event said went wrong the last time. */
  previousError: string | null;
  result: "processed" | "duplicate" | "failed" | "would_process" | "skipped";
  /** The reason, for `failed`. */
  error?: string;
  /** Only the call that first recorded this transition reports it. */
  deadLettered?: boolean;
  /** Why the row was not run, for `skipped`. */
  reason?: string;
};

export type ReplayOptions = {
  orgId?: string;
  limit?: number;
  dryRun?: boolean;
  /** Run exactly these events (they must be waiting). `limit`, the cooldown and the attempt limit do not apply to them. */
  eventIds?: string[];
  /** A row that failed a replay less than this many minutes ago is skipped. 0 turns the wait off. */
  cooldownMinutes?: number;
  /** Automatic recovery waits after each failed replay, repeating the last delay. Explicit cooldownMinutes wins. */
  backoffSeconds?: readonly number[];
  /** No further receipts start at or after this epoch millisecond. */
  deadline?: number;
  signal?: AbortSignal;
  /** A row that has failed this many replays is skipped until it is named in `eventIds`. */
  maxAttempts?: number;
  onOutcome?: (outcome: ReplayOutcome) => void;
};
export const DEFAULT_REPLAY_LIMIT = 100;
export const DEFAULT_COOLDOWN_MINUTES = 15;
export const DEFAULT_MAX_ATTEMPTS = 5;
/** The key under which a failed replay records `{ attempts, lastFailedAt, deadLetteredAt? }` in the row's payload. */
export const REPLAY_MARK = "archway_replay";
/** The most skipped rows one run lists. */
const SKIPPED_LISTED = 500;

// Old or malformed history counts as no history. A bad cast here would block selection of the entire queue.
const attemptsText = sql`(${providerEvents.payload} #>> ${`{${REPLAY_MARK},attempts}`}::text[])`;
const failedAtText = sql`(${providerEvents.payload} #>> ${`{${REPLAY_MARK},lastFailedAt}`}::text[])`;
export const replayDeadLetteredAt = sql<string | null>`(${providerEvents.payload} #>> ${`{${REPLAY_MARK},deadLetteredAt}`}::text[])`;
export const replayAttempts = sql<number>`case when pg_input_is_valid(${attemptsText}, 'integer') then ${attemptsText}::int else 0 end`;
const failedAtSql = sql<string | null>`case when pg_input_is_valid(${failedAtText}, 'timestamptz') then ${failedAtText} end`;

export async function replayStripeEvents(db: Db, deps: Pick<CheckoutDeps, "stripe" | "tax" | "paymentsShop">, opts: ReplayOptions = {}): Promise<ReplayOutcome[]> {
  const bound = orgInScope();
  const orgId = opts.orgId ?? deps.paymentsShop ?? bound;
  if (bound && orgId !== bound) throw new Error("Cannot replay another shop's events");
  return boundTo(orgId, () => replayBatch(db, deps, { ...opts, orgId }));
}

async function replayBatch(db: Db, deps: Pick<CheckoutDeps, "stripe" | "tax" | "paymentsShop">, opts: ReplayOptions): Promise<ReplayOutcome[]> {
  const expired = () => opts.signal?.aborted || (opts.deadline !== undefined && Date.now() >= opts.deadline);
  if (expired()) return [];
  const schedule = opts.cooldownMinutes === undefined && opts.backoffSeconds?.length ? opts.backoffSeconds : undefined;
  const cooldownMinutes = opts.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const waiting = and(eq(providerEvents.provider, "stripe"), isNull(providerEvents.processedAt), opts.orgId ? eq(providerEvents.orgId, opts.orgId) : undefined, deps.paymentsShop ? eq(providerEvents.orgId, deps.paymentsShop) : undefined);
  const oldestFirst = [asc(providerEvents.receivedAt), asc(providerEvents.eventId)] as const;
  const outcomes: ReplayOutcome[] = [];
  const report = (outcome: ReplayOutcome) => { outcomes.push(outcome); opts.onOutcome?.(outcome); };

  let rows: (typeof providerEvents.$inferSelect)[];
  let skippedRows: { orgId: string; eventId: string; type: string; receivedAt: Date; lastError: string | null; attempts: number; lastFailedAt: string | null; deadLetteredAt: string | null }[] = [];
  let missing: string[] = [];
  if (opts.eventIds?.length) {
    rows = await db.select().from(providerEvents).where(and(waiting, inArray(providerEvents.eventId, opts.eventIds))).orderBy(...oldestFirst);
    const found = new Set(rows.map((r) => r.eventId));
    missing = [...new Set(opts.eventIds)].filter((id) => !found.has(id));
  } else {
    const held: SQL[] = [sql`${replayAttempts} >= ${maxAttempts}`, sql`${replayDeadLetteredAt} is not null`];
    if (schedule) {
      const delays = sql`array[${sql.join(schedule.map(delay => sql`${delay}::int`), sql`, `)}]`;
      const delay = sql`(${delays})[least(${replayAttempts}, ${schedule.length})]`;
      held.push(sql`${failedAtSql}::timestamptz + ${delay} * interval '1 second' > ${new Date().toISOString()}::timestamptz`);
    } else if (cooldownMinutes > 0) {
      const cutoff = new Date(Date.now() - cooldownMinutes * 60_000).toISOString();
      held.push(sql`${failedAtSql}::timestamptz > ${cutoff}::timestamptz`);
    }
    const isHeld = or(...held)!;
    rows = await db.select().from(providerEvents).where(and(waiting, sql`not coalesce(${isHeld}, false)`)).orderBy(...oldestFirst).limit(opts.limit ?? DEFAULT_REPLAY_LIMIT);
    skippedRows = await db.select({
      orgId: providerEvents.orgId, eventId: providerEvents.eventId, type: providerEvents.type, receivedAt: providerEvents.receivedAt, lastError: providerEvents.lastError,
      attempts: replayAttempts, lastFailedAt: failedAtSql, deadLetteredAt: replayDeadLetteredAt,
    }).from(providerEvents).where(and(waiting, sql`coalesce(${isHeld}, false)`)).orderBy(
      // Give pre-worker exhausted rows a turn to acquire their terminal marker even in a large backlog.
      sql`(${replayAttempts} >= ${maxAttempts} and ${replayDeadLetteredAt} is null) desc`, ...oldestFirst,
    ).limit(SKIPPED_LISTED);
  }

  for (const row of rows) {
    if (expired()) break;
    const { orgId } = row;
    const event = row.payload as StripeEvent;
    const base = { orgId, eventId: row.eventId, type: row.type, receivedAt: row.receivedAt, previousError: row.lastError };
    if (opts.dryRun) { report({ ...base, result: "would_process" }); continue; }
    let candidate = event;
    let outcome: ReplayOutcome;
    try {
      const recovery = row.eventId.startsWith(RECOVERY_PREFIX) || isRecoveryEvent(row.payload);
      // Old synthetic receipts omitted the event mode. Recovery verifies a freshly retrieved session instead.
      if (event.livemode !== paymentsFor(orgId).livemode && !(recovery && event.livemode === undefined)) {
        throw new Error("stored event mode does not match this server's Stripe key");
      }
      if (recovery) outcome = { ...base, result: await replayRecovery(db, deps, row) };
      else {
        candidate = await withInvoicePaymentError(deps.stripe, orgId, await withInvoicePayment(db, deps.stripe, orgId, await withInvoiceLines(deps.stripe, orgId, await withLineItems(deps.stripe, orgId, await withRefundList(deps.stripe, orgId, event)))));
        const receipt = await receiveEvent(db, orgId, candidate, { replay: true, refundOwned: await refundOwnership(db, deps.stripe, orgId, event), stripe: deps.stripe });
        outcome = { ...base, result: receipt === "processed" ? "processed" : "duplicate" };
        if (deps.stripe && (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")) {
          await closeWithinBudget(db, deps.stripe, orgId, checkoutIdOf(orgId, event.data.object as unknown as SessionLike));
        }
        await afterEvent(db, deps.stripe, orgId, event, settlementTax(deps.stripe, deps.tax));
        if (deps.stripe && event.type === "invoice.paid") await detachSpentDiscounts(db, deps.stripe, orgId, invoiceSubscription(event.data.object as unknown as InvoiceLike));
      }
    } catch (error) {
      const reason = String(((error as { cause?: Error }).cause ?? (error as Error)).message).slice(0, 500);
      logger.warn("replay.event_failed", { orgId, eventId: row.eventId, type: row.type, reason });
      const transitioned = await recordFailure(db, row, maxAttempts, { original: row.payload, candidate, reason });
      outcome = { ...base, result: "failed", error: reason, ...(transitioned && { deadLettered: true }) };
    }
    report(outcome);
  }

  for (const id of missing) report({ orgId: opts.orgId ?? null, eventId: id, type: null, receivedAt: null, previousError: null, result: "skipped", reason: "not an unprocessed Stripe event (it is processed, unknown, or of another org)" });
  for (const row of skippedRows) {
    const failedAt = row.lastFailedAt ? new Date(row.lastFailedAt) : null;
    const transitioned = !opts.dryRun && !expired() && !row.deadLetteredAt && row.attempts >= maxAttempts
      && await recordFailure(db, row, maxAttempts);
    const reason = row.deadLetteredAt || row.attempts >= maxAttempts
      ? `failed ${row.attempts} attempts; dead-lettered (run it by name with --event ${row.eventId})`
      : schedule ? `waiting ${schedule[Math.min(row.attempts, schedule.length) - 1]} seconds after attempt ${row.attempts}`
      : `failed ${Math.max(0, Math.round((Date.now() - (failedAt?.getTime() ?? Date.now())) / 60_000))} minute(s) ago; it waits ${cooldownMinutes} (run it by name with --event ${row.eventId})`;
    report({ orgId: row.orgId, eventId: row.eventId, type: row.type, receivedAt: row.receivedAt, previousError: row.lastError, result: "skipped", reason, ...(transitioned && { deadLettered: true }) });
  }
  return outcomes;
}

/** Applies a recovery's record by recovering again from Stripe's current answer. Whatever the row held is not applied. */
async function replayRecovery(db: Db, deps: Pick<CheckoutDeps, "stripe">, row: typeof providerEvents.$inferSelect): Promise<"processed" | "duplicate"> {
  const sessionId = recoverySessionOf(row.payload) ?? row.eventId.slice(RECOVERY_PREFIX.length);
  if (!sessionId.startsWith("cs_") || recoveryEventId(sessionId) !== row.eventId) {
    throw new Error("recovery receipt does not identify a matching Stripe session");
  }
  const recovered = await recoverCheckout(db, deps, row.orgId, sessionId);
  // Recovery had nothing to apply (the real webhook got there): the record has nothing left to wait for, and says so.
  await db.update(providerEvents).set({ processedAt: new Date(), lastError: "superseded: the order was already settled when this recovery was replayed" })
    .where(and(eq(providerEvents.orgId, row.orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, row.eventId), isNull(providerEvents.processedAt)));
  return recovered.outcome === "already_ordered" ? "duplicate" : "processed";
}

/** Increment the locked row, or mark an already exhausted legacy receipt without spending another attempt.
 * PostgreSQL 18 RETURNING OLD/NEW identifies the single writer that made the transition, even for concurrent --event calls. */
async function recordFailure(
  db: Db,
  row: Pick<typeof providerEvents.$inferSelect, "orgId" | "eventId" | "type" | "lastError">,
  maxAttempts: number,
  failure?: { original: unknown; candidate: StripeEvent; reason: string },
): Promise<boolean> {
  const { orgId, eventId, type } = row;
  const now = new Date().toISOString();
  const attempts = failure ? sql`greatest(${replayAttempts}, 0)::bigint + 1` : replayAttempts;
  const history = failure
    ? sql`jsonb_build_object('attempts', ${attempts}, 'lastFailedAt', ${now}::text)`
    : sql`(${providerEvents.payload} -> ${REPLAY_MARK}::text)`;
  const dead = sql`coalesce(${replayDeadLetteredAt}, case when ${attempts} >= ${maxAttempts} then ${now}::text end)`;
  // Keep an enriched refund list only while the original payload is current. A redelivery resets the history.
  const payload = failure && failure.original !== failure.candidate ? sql`case
    when (${providerEvents.payload} - ${REPLAY_MARK}::text) = (${JSON.stringify(failure.original)}::jsonb - ${REPLAY_MARK}::text)
    then ${JSON.stringify(failure.candidate)}::jsonb else ${providerEvents.payload} end` : providerEvents.payload;
  const current = failure
    ? sql`(${providerEvents.payload} ? ${REPLAY_MARK} or ${providerEvents.payload} = ${JSON.stringify(failure.original)}::jsonb)`
    : sql`${replayAttempts} >= ${maxAttempts} and ${replayDeadLetteredAt} is null`;
  try {
    const [updated] = await db.update(providerEvents).set({
      payload: sql`jsonb_set(${payload}, ${`{${REPLAY_MARK}}`}::text[], ${history} || jsonb_strip_nulls(jsonb_build_object('deadLetteredAt', ${dead})))`,
      lastError: failure?.reason,
    }).where(and(eq(providerEvents.orgId, orgId), eq(providerEvents.provider, "stripe"), eq(providerEvents.eventId, eventId), isNull(providerEvents.processedAt), current))
      .returning({
        attempts: replayAttempts,
        transitioned: sql<boolean>`(old.payload #>> ${`{${REPLAY_MARK},deadLetteredAt}`}::text[]) is null and ${replayDeadLetteredAt} is not null`,
      });
    if (!updated?.transitioned) return false;
    const reason = failure?.reason ?? row.lastError ?? "replay attempts exhausted";
    logger.error("stripe.webhook.dead_letter", new Error(reason), { orgId, eventId, type, attempts: updated.attempts, reason });
    return true;
  } catch (error) {
    logger.warn("replay.history_not_recorded", { eventId, reason: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
