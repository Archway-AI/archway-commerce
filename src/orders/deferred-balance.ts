// A pre-order's or try-before-you-buy order's remaining balance (db/0895 cm__order_payment_schedules). Checkout charges the deposit and saves the
// card (src/checkout/start.ts); the order is placed partially paid with one schedule for the rest. The balance is collected when it is due (the
// cron sweep, runDuePaymentSchedules) or when a person asks (cm.order.collect_balance): off session with the saved card, or, when the card needs the
// buyer or is declined, through a hosted payment link the buyer pays. A schedule is charged at most once: each attempt's idempotency key names it.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { WriteError } from "../admin/input.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { tagMetadata } from "../checkout/environment.ts";
import type { EventCtx, SessionLike } from "../checkout/orders.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { fulfillmentHolds, fulfillmentOrders, orderPaymentSchedules, orders } from "../db/schema.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { fromStripeAmount, sumMinor, sumMinorSql, toStripeAmount } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { balanceDueAt, deferredBalance } from "../subscriptions/deferred.ts";
import type { LineDeferredPlan } from "../subscriptions/deferred.ts";
import { lockOrder, orderPayload, queueEvent, queueOrderPaid } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { recordStripeSale } from "./payment-intents.ts";
import { orderBrief } from "./views.ts";

export type ScheduleRow = typeof orderPaymentSchedules.$inferSelect;

/** The hold a pre-order with no release date keeps on its fulfilment orders until a person releases it. */
export const PREORDER_HOLD = "archway:preorder";

type PlacedLine = { unitMinor: string; quantity: number; discountMinor: string; deferredPlan?: LineDeferredPlan };

/**
 * Places a new order's deferred balance, in the order's transaction, before its payment is settled (settleLockedPayment reads the schedule): one
 * schedule for the balance, due when the plan says, charged to the customer Stripe made at checkout. The fulfilment waits for the release: an exact
 * time schedules the order's fulfilment orders then, an unknown one holds them.
 */
export async function placeDeferredBalance(tx: Tx, order: OrderRow, lines: readonly PlacedLine[], stripeCustomerId: string | null, now: Date) {
  const balance = deferredBalance(lines);
  if (!balance) return;
  const { terms, remainingMinor } = balance;
  if (remainingMinor > 0n) {
    const dueAt = balanceDueAt(terms, order.createdAt);
    await tx.insert(orderPaymentSchedules).values({
      orgId: order.orgId, id: randomUUIDv7(), orderId: order.id, amountMinor: remainingMinor, currency: order.currency, dueAt,
      nextAttemptAt: dueAt, stripeCustomerId, createdAt: now, updatedAt: now,
    });
  }
  if (terms.fulfillmentTrigger === "ASAP") return;
  const fos = await tx.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, order.orgId), eq(fulfillmentOrders.orderId, order.id), inArray(fulfillmentOrders.status, ["open", "scheduled"])));
  if (!fos.length) return;
  if (terms.fulfillmentTrigger === "EXACT_TIME") {
    await tx.update(fulfillmentOrders).set({ fulfillAt: new Date(terms.fulfillmentExactTime!), updatedAt: now, version: sql`${fulfillmentOrders.version} + 1` })
      .where(and(eq(fulfillmentOrders.orgId, order.orgId), inArray(fulfillmentOrders.id, fos.map((f) => f.id))));
  } else {
    const legacy = await allocateLegacyIds(tx, order.orgId, fos.length);
    await tx.insert(fulfillmentHolds).values(fos.map((fo, i) => ({
      orgId: order.orgId, id: randomUUIDv7(), legacyId: legacy[i]!, orderId: order.id, fulfillmentOrderId: fo.id, handle: PREORDER_HOLD,
      reason: "other" as const, reasonNotes: "A pre-order: held until it is released", externalId: null, heldBy: PREORDER_HOLD, createdAt: now,
    })));
  }
  await syncFulfillmentOrders(tx, order, now);
}

/** The balance still to collect on an order: its pending and overdue schedules. */
export async function openSchedules(tx: Tx, orgId: string, orderId: string): Promise<ScheduleRow[]> {
  return tx.select().from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.orderId, orderId), inArray(orderPaymentSchedules.status, ["pending", "overdue"])))
    .orderBy(asc(orderPaymentSchedules.createdAt), asc(orderPaymentSchedules.id));
}

/**
 * Closes what an order still owes (its pending and overdue schedules), in the transaction that cancels the order: the sweep never charges them and
 * no person can collect them. Returns the closed rows, whose payment links the caller expires.
 */
export async function closeOpenSchedules(tx: Tx, orgId: string, orderId: string, now: Date): Promise<ScheduleRow[]> {
  return tx.update(orderPaymentSchedules).set({ status: "cancelled", nextAttemptAt: null, paymentUrl: null, paymentSessionExpiresAt: null, updatedAt: now })
    .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.orderId, orderId), inArray(orderPaymentSchedules.status, ["pending", "overdue"])))
    .returning();
}

// ---- collection ---------------------------------------------------------------------------------

/** A transaction with the shop's org bound (row-level security), as a cron sweep runs outside any request. */
const inOrg = <T>(db: Db, orgId: string, fn: (tx: Tx) => Promise<T>) => withTx(db, fn, { orgId });

/** What collecting a balance needs: Stripe, and where the payment link sends the buyer back to. */
export type BalanceDeps = { stripe: StripePort; pay: Pick<CheckoutDeps, "storefrontUrl" | "tag"> };
export type BalanceOutcome = "paid" | "processing" | "requires_action" | "declined";

/** The metadata key that names the schedule a payment intent or a payment link pays. */
const SCHEDULE_KEY = "order_payment_schedule_id";
const LINK_LIFETIME_S = 24 * 3600 - 60;

export const scheduleIdOf = (orgId: string, o: { metadata?: Record<string, string> | null | unknown }): string | null => {
  const m = o.metadata as Record<string, string | undefined> | null | undefined;
  return m?.org_id === orgId && m[SCHEDULE_KEY] ? m[SCHEDULE_KEY]! : null;
};

// A completed, unpaid Checkout Session has no reusable URL, but still owns the payment.
export function balanceSessionProcessing(s: ScheduleRow) {
  return Boolean(s.paymentSessionId && !s.paymentUrl && (s.status === "pending" || s.status === "overdue"));
}

export function activeBalanceLink(s: ScheduleRow, now: Date) {
  return s.paymentSessionId && s.paymentSessionExpiresAt && s.paymentSessionExpiresAt > now &&
    !s.paymentIntentId && (s.status === "pending" || s.status === "overdue") ? s.paymentUrl : null;
}

export const scheduleView = (s: ScheduleRow) => ({
  id: s.id, paymentTermsType: s.paymentTermsType, amountMinor: s.amountMinor.toString(), currency: s.currency, dueAt: s.dueAt?.toISOString() ?? null,
  status: s.status, attemptCount: s.attemptCount, lastError: s.lastError, paymentUrl: activeBalanceLink(s, new Date()), paidAt: s.paidAt?.toISOString() ?? null,
  createdAt: s.createdAt.toISOString(),
});

/** An order's payment schedules, as GET /orders/:idOrNumber/payment-schedules answers. */
export async function paymentSchedulesOf(db: Db, order: OrderRow) {
  const rows = await db.select().from(orderPaymentSchedules).where(and(eq(orderPaymentSchedules.orgId, order.orgId), eq(orderPaymentSchedules.orderId, order.id)))
    .orderBy(asc(orderPaymentSchedules.createdAt), asc(orderPaymentSchedules.id));
  const open = rows.filter((r) => r.status === "pending" || r.status === "overdue");
  return { currency: order.currency, remainingBalanceMinor: sumMinor(open.map((r) => r.amountMinor)).toString(), schedules: rows.map(scheduleView) };
}

/** True when Stripe answered that the card was refused or needs the buyer: nothing was charged. */
const cardRefused = (error: unknown): boolean => (error as { type?: string } | null)?.type === "StripeCardError";
const needsBuyer = (error: unknown): boolean => (error as { code?: string } | null)?.code === "authentication_required";
const callRefused = (error: unknown): boolean => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 409 && status !== 429;
};
const outcomeUnknown = (what: string, error: unknown) =>
  new WriteError(502, `${what} The outcome is unknown: ${error instanceof Error ? error.message : String(error)}. Send the same request again.`);

const lockSchedule = async (tx: Tx, orgId: string, id: string) =>
  (await tx.select().from(orderPaymentSchedules).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, id))).for("update"))[0];

/**
 * Books a schedule's payment, in a transaction that holds the order: a succeeded sale named by the payment intent (its key `balance:<schedule id>`,
 * which scripts/check-invariants.sql order_single_settled_sale knows is a second sale by design), the order's captured amount, and
 * the schedule paid. When no schedule is left open the order is paid: `orders/paid` (as a separate payment) and `orders/updated` are queued. A
 * schedule already paid books nothing (a webhook and the caller can both arrive).
 */
async function bookBalance(tx: Tx, order: OrderRow, schedule: ScheduleRow, paymentIntent: string, sessionId: string | null, now: Date,
  route?: EventCtx["route"]): Promise<{ order: OrderRow; schedule: ScheduleRow }> {
  if (schedule.status === "paid") return { order, schedule };
  const { inserted, transaction } = await recordStripeSale(tx, {
    orgId: order.orgId, orderId: order.id, amountMinor: schedule.amountMinor, currency: schedule.currency, providerCurrency: schedule.currency,
    stripeObjectId: paymentIntent, stripeSessionId: sessionId ?? undefined, providerEventId: `balance:${schedule.id}`, createdAt: now,
  }, route, order);
  if (!inserted && transaction.orderId !== order.id) throw new Error(`Balance ${schedule.id} paid ${paymentIntent}, which is already booked for another order`);
  const [paid] = await tx.update(orderPaymentSchedules).set({ status: "paid", paidAt: now, paymentIntentId: paymentIntent, nextAttemptAt: null,
    paymentUrl: null, paymentSessionExpiresAt: null, lastError: null, updatedAt: now })
    .where(and(eq(orderPaymentSchedules.orgId, order.orgId), eq(orderPaymentSchedules.id, schedule.id))).returning();
  if (!inserted) return { order, schedule: paid! };
  const rest = (await openSchedules(tx, order.orgId, order.id)).length;
  const [after] = await tx.update(orders).set({
    capturedMinor: sumMinorSql([orders.capturedMinor, sql`${schedule.amountMinor}`]),
    ...(rest === 0 && order.financialStatus === "partially_paid" ? { financialStatus: "paid" as const } : {}),
    updatedAt: now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id))).returning();
  if (after!.financialStatus === "paid" && order.financialStatus !== "paid") {
    await queueOrderPaid(tx, after!, { timing: "separate", paymentMinor: schedule.amountMinor });
  }
  await queueEvent(tx, order.orgId, "orders/updated", orderPayload(after!, { payment_collected_minor: schedule.amountMinor.toString(), order_payment_schedule_id: schedule.id }));
  return { order: after!, schedule: paid! };
}

/** The card the checkout saved: the schedule's, else the deposit's payment intent's. A failed read is no card: nothing is charged. */
async function savedCard(stripe: StripePort, order: OrderRow, schedule: ScheduleRow): Promise<{ customer: string; paymentMethod: string } | null> {
  if (schedule.stripeCustomerId && schedule.stripePaymentMethodId) return { customer: schedule.stripeCustomerId, paymentMethod: schedule.stripePaymentMethodId };
  const deposit = order.providerPaymentId ?? order.stripePaymentIntentId;
  if (!deposit) return null;
  try {
    const pi = await stripe.retrievePaymentIntent(deposit, STRIPE_CLIENT_CALL);
    const customer = schedule.stripeCustomerId ?? pi.customer;
    return customer && pi.payment_method ? { customer, paymentMethod: pi.payment_method } : null;
  } catch (error) {
    logger.warn("order.balance_saved_card_unread", { orgId: order.orgId, orderId: order.id, reason: (error as Error).message });
    return null;
  }
}

/**
 * Collects an order's remaining balance (`scheduleId`: that schedule, else the first open one). A short transaction claims the attempt; Stripe is
 * asked outside any transaction, off session with the saved card, under the key `bal:<org>:<schedule>:<attempt>`; the answer is written back. The
 * attempt number moves only when an attempt fails, so a repeated call (a retry, the cron and a person at once) asks Stripe with the same key and is
 * charged once. A card that needs the buyer, or is declined, leaves a hosted payment link on the schedule and the error it failed with; a schedule
 * past its due date is then overdue.
 */
export async function collectOrderBalance(db: Db, deps: BalanceDeps, orgId: string, orderRef: string, scheduleId?: string, now = new Date()) {
  const claimed = await inOrg(db, orgId, async (tx) => {
    const order = await lockOrder(tx, orgId, orderRef);
    await assertStripeRoute(tx, orgId, order);
    // A cancelled or wholly refunded order owes nothing more. Its open schedules stop being swept (the cron would otherwise ask every tick); the
    // refusal is returned, not thrown, so that stop is kept.
    const refusal = order.status === "cancelled" ? "a cancelled order has no balance to collect"
      : order.financialStatus === "refunded" || order.financialStatus === "voided" ? `a ${order.financialStatus} order has no balance to collect` : null;
    if (refusal) {
      await tx.update(orderPaymentSchedules).set({ nextAttemptAt: null, updatedAt: now }).where(and(eq(orderPaymentSchedules.orgId, orgId),
        eq(orderPaymentSchedules.orderId, order.id), inArray(orderPaymentSchedules.status, ["pending", "overdue"]), isNotNull(orderPaymentSchedules.nextAttemptAt)));
      return { refusal, order: null, schedule: null } as const;
    }
    const open = await openSchedules(tx, orgId, order.id);
    const target = scheduleId ? open.find((s) => s.id === scheduleId) : open[0];
    if (!target) throw new WriteError(409, scheduleId ? "that payment schedule is not open on this order" : "this order has no remaining balance to collect");
    return { refusal: null, order, schedule: (await lockSchedule(tx, orgId, target.id))! };
  });
  if (claimed.refusal !== null) throw new WriteError(409, claimed.refusal);
  const { order } = claimed;
  let { schedule } = claimed;
  const result = (outcome: BalanceOutcome, s: ScheduleRow, o: OrderRow) => {
    const view = scheduleView(s);
    return { outcome, schedule: view, order: orderBrief(o), paymentUrl: view.paymentUrl };
  };

  if (balanceSessionProcessing(schedule)) return result("processing", schedule, order);

  // An earlier off-session PaymentIntent may still be processing, or may have settled/failed while its webhook was delayed or after Stripe pruned
  // its 24-hour idempotency key. Reconcile that intent with Stripe before creating a second charge or a payment link.
  if (schedule.paymentIntentId) {
    let existing: Awaited<ReturnType<StripePort["retrievePaymentIntent"]>>;
    try {
      existing = await deps.stripe.retrievePaymentIntent(schedule.paymentIntentId, STRIPE_CLIENT_CALL);
    } catch (error) {
      throw outcomeUnknown("Stripe did not report the status of the earlier balance payment.", error);
    }
    if (existing.status === "succeeded") {
      const done = await inOrg(db, orgId, async (tx) => {
        const locked = await lockOrder(tx, orgId, order.id);
        const s = (await lockSchedule(tx, orgId, schedule.id))!;
        return bookBalance(tx, locked, s, existing.id, null, new Date());
      });
      return result("paid", done.schedule, done.order);
    }
    if (existing.status === "processing") {
      return result("processing", schedule, order);
    }
    if (existing.status === "canceled" || existing.status === "requires_payment_method") {
      const cleared = await inOrg(db, orgId, async (tx) => {
        const locked = await lockOrder(tx, orgId, order.id);
        const s = (await lockSchedule(tx, orgId, schedule.id))!;
        if (s.status === "paid" || s.status === "cancelled" || s.paymentIntentId !== existing.id) {
          return { order: locked, schedule: s };
        }
        const at = new Date();
        const [row] = await tx.update(orderPaymentSchedules).set({
          attemptCount: s.attemptCount + 1,
          paymentIntentId: null,
          nextAttemptAt: null,
          lastError: existing.last_payment_error?.message ?? `The payment is ${existing.status}`,
          status: s.dueAt && s.dueAt <= at ? "overdue" : "pending",
          updatedAt: at,
        }).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, s.id))).returning();
        return { order: locked, schedule: row! };
      });
      if (cleared.schedule.status === "paid") return result("paid", cleared.schedule, cleared.order);
      if (cleared.schedule.status === "cancelled") throw new WriteError(409, "that payment schedule is not open on this order");
      schedule = cleared.schedule;
    } else {
      throw outcomeUnknown(`The earlier balance payment is ${existing.status}.`, new Error(`payment_intent ${existing.id}`));
    }
  }

  // The link the last attempt left is closed first, so the buyer cannot pay it as well as the card being charged now (or a second link).
  const oldSession = schedule.paymentSessionId;
  if (oldSession) {
    await retireBalanceLink(deps.stripe, oldSession);
    // A timeout in the next charge must not leave the retired link available for reminders.
    await inOrg(db, orgId, tx => tx.update(orderPaymentSchedules).set({
      paymentSessionId: null, paymentUrl: null, paymentSessionExpiresAt: null, updatedAt: new Date(),
    }).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, schedule.id), eq(orderPaymentSchedules.paymentSessionId, oldSession))));
  }
  const card = await savedCard(deps.stripe, order, schedule);
  const attempt = schedule.attemptCount + 1;
  const key = `bal:${orgId}:${schedule.id}:${attempt}`;
  const tags = { org_id: orgId, order_id: order.id, [SCHEDULE_KEY]: schedule.id, attempt: String(attempt), ...tagMetadata(deps.pay.tag) };

  let failure: { outcome: Exclude<BalanceOutcome, "paid" | "processing">; message: string };
  if (!card) failure = { outcome: "requires_action", message: "No saved card to charge off session" };
  else {
    try {
      const pi = await deps.stripe.createPaymentIntent({
        amount: toStripeAmount(schedule.amountMinor, schedule.currency), currency: schedule.currency.toLowerCase(), customer: card.customer, payment_method: card.paymentMethod,
        confirm: true, off_session: true, description: `Remaining balance of order #${order.number}`, metadata: tags,
      }, key, STRIPE_CLIENT_CALL);
      if (pi.status === "succeeded") {
        const done = await inOrg(db, orgId, async (tx) => {
          const locked = await lockOrder(tx, orgId, order.id);
          const s = (await lockSchedule(tx, orgId, schedule.id))!;
          if (s.status !== "paid") await tx.update(orderPaymentSchedules).set({ stripeCustomerId: card.customer, stripePaymentMethodId: card.paymentMethod })
            .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, s.id)));
          return bookBalance(tx, locked, { ...s, stripePaymentMethodId: card.paymentMethod }, pi.id, null, new Date());
        });
        return result("paid", done.schedule, done.order);
      }
      if (pi.status === "processing") {
        // Confirm the intent has not already settled or failed asynchronously before recording it as processing.
        const live = await deps.stripe.retrievePaymentIntent(pi.id, STRIPE_CLIENT_CALL).catch(() => null);
        if (live?.status === "succeeded") {
          const done = await inOrg(db, orgId, async (tx) => {
            const locked = await lockOrder(tx, orgId, order.id);
            const s = (await lockSchedule(tx, orgId, schedule.id))!;
            if (s.status !== "paid") await tx.update(orderPaymentSchedules).set({ stripeCustomerId: card.customer, stripePaymentMethodId: card.paymentMethod })
              .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, s.id)));
            return bookBalance(tx, locked, { ...s, stripePaymentMethodId: card.paymentMethod }, pi.id, null, new Date());
          });
          return result("paid", done.schedule, done.order);
        }
        if (live && (live.status === "canceled" || live.status === "requires_payment_method")) {
          failure = { outcome: "declined", message: live.last_payment_error?.message ?? `The payment is ${live.status}` };
        } else {
          // An in-flight processing intent may settle asynchronously: do not mint a hosted link (double-charge risk) or advance attemptCount.
          const pending = await inOrg(db, orgId, async (tx) => {
            const locked = await lockOrder(tx, orgId, order.id);
            const s = (await lockSchedule(tx, orgId, schedule.id))!;
            if (s.status === "paid" || s.status === "cancelled" || s.attemptCount !== schedule.attemptCount) return { order: locked, schedule: s };
            const at = new Date();
            const [row] = await tx.update(orderPaymentSchedules).set({
              nextAttemptAt: null, paymentIntentId: pi.id, lastError: "The payment is processing",
              stripeCustomerId: card.customer, stripePaymentMethodId: card.paymentMethod,
              paymentSessionId: null, paymentUrl: null, paymentSessionExpiresAt: null, updatedAt: at,
            }).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, s.id))).returning();
            return { order: locked, schedule: row! };
          });
          return result(pending.schedule.status === "paid" ? "paid" : "processing", pending.schedule, pending.order);
        }
      } else {
        failure = { outcome: "requires_action", message: `The payment is ${pi.status}` };
      }
    } catch (error) {
      if (!cardRefused(error) && !callRefused(error)) throw outcomeUnknown("Stripe did not answer the balance charge.", error);
      failure = { outcome: cardRefused(error) && !needsBuyer(error) ? "declined" : "requires_action", message: error instanceof Error ? error.message : String(error) };
    }
  }

  // The card cannot pay without the buyer: a hosted page they pay on. The attempt is counted, so the next one asks Stripe afresh.
  let link: { id: string; url: string | null } | null = null;
  const expiresAt = Math.floor(now.getTime() / 1000) + LINK_LIFETIME_S;
  try {
    link = await deps.stripe.createSession({
      mode: "payment", adaptive_pricing: { enabled: false },
      line_items: [{ quantity: 1, price_data: { currency: schedule.currency.toLowerCase(), unit_amount: toStripeAmount(schedule.amountMinor, schedule.currency), product_data: { name: `Remaining balance · Order #${order.number}` } } }],
      ...(card ? { customer: card.customer } : order.email ? { customer_email: order.email } : {}),
      metadata: tags, payment_intent_data: { metadata: tags },
      expires_at: expiresAt,
      success_url: `${deps.pay.storefrontUrl}/?order_balance=${order.number}`, cancel_url: `${deps.pay.storefrontUrl}/`,
    }, `${key}:link`, STRIPE_CLIENT_CALL);
  } catch (error) {
    logger.error("order.balance_link_failed", error, { orgId, orderId: order.id });
  }
  const failed = await inOrg(db, orgId, async (tx) => {
    const locked = await lockOrder(tx, orgId, order.id);
    const s = (await lockSchedule(tx, orgId, schedule.id))!;
    if (s.status === "paid" || s.attemptCount !== schedule.attemptCount) return { order: locked, schedule: s };
    const at = new Date();
    const [row] = await tx.update(orderPaymentSchedules).set({
      attemptCount: attempt, lastError: failure.message, nextAttemptAt: null, status: s.dueAt && s.dueAt <= at ? "overdue" : "pending",
      ...(card ? { stripeCustomerId: card.customer, stripePaymentMethodId: card.paymentMethod } : {}),
      paymentSessionId: link?.url ? link.id : null, paymentUrl: link?.url ?? null,
      paymentSessionExpiresAt: link?.url ? new Date(expiresAt * 1000) : null, updatedAt: at,
    }).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, s.id))).returning();
    return { order: locked, schedule: row! };
  });
  return result(failed.schedule.status === "paid" ? "paid" : failure.outcome, failed.schedule, failed.order);
}

/**
 * Expires a schedule's earlier payment link. An expiry that fails is checked: a link already expired is fine; one the buyer completed is paid (its
 * webhook books it), so nothing is charged; anything else is unknown, and nothing is charged either.
 */
async function retireBalanceLink(stripe: StripePort, sessionId: string): Promise<void> {
  try {
    await stripe.expireSession(sessionId, STRIPE_CLIENT_CALL);
  } catch {
    const remote = await stripe.retrieveSession(sessionId, STRIPE_CLIENT_CALL).catch(() => undefined);
    if (remote?.status === "expired") return;
    if (remote?.status === "complete") throw new WriteError(409, "the buyer has paid this balance on its payment link; the payment is recorded when Stripe reports it");
    throw outcomeUnknown("Stripe did not confirm that the earlier payment link is closed.", new Error(`session ${sessionId}`));
  }
}

/** Exponential backoff bounds for transient/unknown balance collection failures (attemptCount stays unchanged to preserve Stripe idempotency). */
export const TRANSIENT_BACKOFF_MIN_MS = 15 * 60_000;
export const TRANSIENT_BACKOFF_MAX_MS = 24 * 60 * 60_000;

async function deferFailedSchedule(db: Db, orgId: string, scheduleId: string, error: unknown, now: Date): Promise<void> {
  await inOrg(db, orgId, async (tx) => {
    const locked = await lockSchedule(tx, orgId, scheduleId);
    if (!locked || (locked.status !== "pending" && locked.status !== "overdue") || locked.nextAttemptAt === null || locked.nextAttemptAt > now) {
      return;
    }
    const prevDelayMs = locked.lastError && locked.updatedAt
      ? locked.nextAttemptAt.getTime() - locked.updatedAt.getTime()
      : 0;
    const delayMs = prevDelayMs >= TRANSIENT_BACKOFF_MIN_MS
      ? Math.min(TRANSIENT_BACKOFF_MAX_MS, prevDelayMs * 2)
      : TRANSIENT_BACKOFF_MIN_MS;
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await tx.update(orderPaymentSchedules).set({
      nextAttemptAt: new Date(now.getTime() + delayMs),
      lastError: message,
      updatedAt: now,
    }).where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.id, scheduleId)));
  });
}

/** The cron sweep: every open schedule of the shop whose next attempt is due, oldest first, each collected once per sweep. */
export async function runDuePaymentSchedules(
  db: Db,
  deps: BalanceDeps,
  orgId: string,
  now = new Date(),
  limit = 50,
  deadline?: number,
  clock: () => number = Date.now,
): Promise<{ attempted: number; failed: number }> {
  const due = await inOrg(db, orgId, (tx) => tx.select({ id: orderPaymentSchedules.id, orderId: orderPaymentSchedules.orderId }).from(orderPaymentSchedules).where(and(
    eq(orderPaymentSchedules.orgId, orgId), inArray(orderPaymentSchedules.status, ["pending", "overdue"]),
    isNotNull(orderPaymentSchedules.nextAttemptAt), lte(orderPaymentSchedules.nextAttemptAt, now),
  )).orderBy(asc(orderPaymentSchedules.nextAttemptAt), asc(orderPaymentSchedules.id)).limit(limit));
  let attempted = 0;
  let failed = 0;
  for (const s of due) {
    if (deadline !== undefined && clock() >= deadline) break;
    attempted += 1;
    try {
      await collectOrderBalance(db, deps, orgId, s.orderId, s.id, now);
    } catch (error) {
      failed += 1;
      await deferFailedSchedule(db, orgId, s.id, error, now).catch((backoffError) =>
        logger.error("order.balance_backoff_failed", backoffError, { orgId, scheduleId: s.id }));
      logger.error("order.balance_collection_failed", error, { orgId, scheduleId: s.id });
    }
  }
  return { attempted, failed };
}

/**
 * A Stripe Checkout Session event of a balance's payment link. True when the session is one (handled here): a paid session books the schedule,
 * once; an expired one leaves the schedule open, for another link.
 */
export async function settleBalanceWebhook(tx: Tx, ctx: EventCtx, type: string, session: SessionLike): Promise<boolean> {
  const id = scheduleIdOf(ctx.orgId, session);
  if (!id) return false;
  const [found] = await tx.select({ orderId: orderPaymentSchedules.orderId }).from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, id)));
  if (!found) throw new Error(`Stripe session ${session.id} names payment schedule ${id}, which does not exist`);
  const order = await lockOrder(tx, ctx.orgId, found.orderId);
  await assertStripeRoute(tx, ctx.orgId, order, ctx.route);
  const schedule = (await lockSchedule(tx, ctx.orgId, id))!;
  const paid = type === "checkout.session.async_payment_succeeded" || (type === "checkout.session.completed" && session.payment_status === "paid");
  if (schedule.status === "paid") return true;
  if (!paid) {
    // A completed but unpaid session is still settling. Keep its ID to
    // match later events and prevent a duplicate collection or reminder.
    const terminal = type === "checkout.session.expired" || type === "checkout.session.async_payment_failed";
    if (schedule.paymentSessionId === session.id && (schedule.paymentUrl || terminal)) {
      await tx.update(orderPaymentSchedules).set({
        paymentUrl: null, paymentSessionExpiresAt: null, updatedAt: ctx.now,
        ...(terminal && { paymentSessionId: null }),
      }).where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, id)));
    }
    return true;
  }
  const intent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (!intent) throw new Error(`Stripe session ${session.id} paid payment schedule ${id} with no payment intent`);
  await bookBalance(tx, order, schedule, intent, session.id, ctx.now, ctx.route);
  return true;
}

/**
 * payment_intent.succeeded or payment_intent.payment_failed of a balance's payment intent (its metadata names the schedule):
 * - succeeded: reconciles an off-session charge whose answer was lost or settled asynchronously, once.
 * - payment_failed: unblocks a processing off-session intent (matching paymentIntentId) so a fresh retry can use the next attempt key.
 */
export async function settleBalanceIntent(tx: Tx, ctx: EventCtx, type: string,
  intent: { id: string; status?: string | null; amount?: number | null; currency?: string | null; metadata?: Record<string, string> | null; last_payment_error?: { message?: string | null } | null }): Promise<boolean> {
  const id = scheduleIdOf(ctx.orgId, intent);
  if (!id) return false;
  if (type === "payment_intent.payment_failed") {
    const [found] = await tx.select({ orderId: orderPaymentSchedules.orderId }).from(orderPaymentSchedules)
      .where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, id)));
    if (!found) return true;
    const order = await lockOrder(tx, ctx.orgId, found.orderId);
    await assertStripeRoute(tx, ctx.orgId, order, ctx.route);
    const schedule = (await lockSchedule(tx, ctx.orgId, id))!;
    if (schedule.status === "paid" || schedule.status === "cancelled" || schedule.paymentIntentId !== intent.id) return true;
    await tx.update(orderPaymentSchedules).set({
      attemptCount: schedule.attemptCount + 1,
      paymentIntentId: null,
      nextAttemptAt: null,
      lastError: intent.last_payment_error?.message ?? "The payment failed",
      status: schedule.dueAt && schedule.dueAt <= ctx.now ? "overdue" : "pending",
      updatedAt: ctx.now,
    }).where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, schedule.id)));
    return true;
  }
  if (type !== "payment_intent.succeeded" || intent.status !== "succeeded") return true;
  const [found] = await tx.select({ orderId: orderPaymentSchedules.orderId }).from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, id)));
  if (!found) throw new Error(`Stripe payment intent ${intent.id} names payment schedule ${id}, which does not exist`);
  const order = await lockOrder(tx, ctx.orgId, found.orderId);
  await assertStripeRoute(tx, ctx.orgId, order, ctx.route);
  const schedule = (await lockSchedule(tx, ctx.orgId, id))!;
  if (schedule.status === "paid") return true;
  if (!intent.currency || intent.currency.toUpperCase() !== schedule.currency || intent.amount == null
    || fromStripeAmount(intent.amount, schedule.currency) !== schedule.amountMinor) throw new Error(`Stripe payment intent ${intent.id} does not match payment schedule ${id}`);
  await bookBalance(tx, order, schedule, intent.id, null, ctx.now, ctx.route);
  return true;
}
