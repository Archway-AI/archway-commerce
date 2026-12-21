// Ends the Stripe sessions of checkouts that a payment marked for closure (cm__checkouts.close_requested_at, see db/0004_money_r2.sql).
//
// The order transaction only marks them: a session that is still open can be paid in another tab at any moment, so its hold (stock and
// discount use) must stay until Stripe says the session is over. This runs after that transaction commits, never inside it, and is
// best effort: a failure is logged and leaves the mark, so the sweeper (which reads the same mark) and the `checkout.session.expired`
// event finish the job. The hold is given back only when Stripe confirms: the expire call succeeded, or the session reads `expired`.
// A session that reads `complete` was paid first: it is left alone, and its own `completed` event makes a second order that is held for refund.
import { and, eq, isNotNull } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { checkouts } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { dropCoupon } from "./coupon.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { checkoutSession, releaseCheckout } from "./release.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { StripePort } from "./stripe.ts";

export type CloseResult = { closed: number; kept: number };

/** How long a request that is answering a shopper or Stripe spends ending sessions: Stripe calls that take longer leave the mark for the sweeper. */
export const CLOSE_BUDGET_MS = 3_000;

/**
 * `closeMarkedCheckouts` for a request that must answer soon (the webhook, and the checkout that finds its cart already paid): each Stripe call is
 * bounded by what is left of `budgetMs`, and the request stops waiting for the rest (plus a little for the database work around the calls) after it.
 * The work is not cancelled, it never rejects, and whatever it did not finish stays marked for the sweeper.
 */
export async function closeWithinBudget(db: Db, stripe: StripePort, orgId: string, checkoutId: string | null, budgetMs: number = CLOSE_BUDGET_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs + 500); });
  try { await Promise.race([closeMarkedCheckouts(db, stripe, orgId, checkoutId, { budgetMs }), late]); } finally { clearTimeout(timer); }
}

/**
 * `checkoutId` is the paid checkout (or any checkout of the cart): its cart's marked checkouts are closed. Null does nothing.
 * `budgetMs` bounds the Stripe work: each call is given what is left of it, and a row reached after it ran out is kept for the sweeper.
 */
export async function closeMarkedCheckouts(db: Db, stripe: StripePort, orgId: string, checkoutId: string | null, opts: { budgetMs?: number } = {}): Promise<CloseResult> {
  const result: CloseResult = { closed: 0, kept: 0 };
  if (!checkoutId) return result;
  const deadline = opts.budgetMs === undefined ? null : Date.now() + opts.budgetMs;
  const left = () => (deadline === null ? undefined : Math.max(0, deadline - Date.now()));
  try {
    const [paid] = await db.select({ cartId: checkouts.cartId }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
    if (!paid) return result;
    const marked = await db.select({ id: checkouts.id, ...checkoutSession }).from(checkouts)
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, paid.cartId), eq(checkouts.status, "open"), isNotNull(checkouts.closeRequestedAt))).orderBy(checkouts.id);
    for (const row of marked) {
      if (!row.stripeSessionId) { result.kept++; continue; } // its session is still being made: startCheckout reads the mark when it stores the id, and ends the session then
      if (left() === 0) { result.kept++; continue; }
      try {
        await assertStripeRoute(db, orgId, row);
        if (left() === 0) { result.kept++; continue; }
        const over = await sessionIsOver(stripe, row.stripeSessionId, left);
        if (!over) { result.kept++; continue; }
        if (!await withTx(db, (tx) => releaseCheckout(tx, orgId, row.id, { stripeSessionId: row.stripeSessionId, route: row }))) {
          result.kept++;
          continue;
        }
        await dropCoupon(stripe, row.id, left());
        result.closed++;
      } catch (error) {
        result.kept++;
        logger.error("checkout.close_failed", error, { orgId, checkoutId: row.id, sessionId: row.stripeSessionId });
      }
    }
  } catch (error) {
    logger.error("checkout.close_failed", error, { orgId, checkoutId });
  }
  return result;
}

/** Expires the session and reports whether Stripe says it is over. A session that cannot be expired is asked about: only `expired` counts. */
async function sessionIsOver(stripe: StripePort, sessionId: string, left: () => number | undefined): Promise<boolean> {
  // The budget is read again for each call, so the second one gets only what the first left.
  const call = () => {
    const timeoutMs = left();
    // A caller that names no budget gets the client's own bound. One that names a budget spends only what is left of it, and does not retry.
    return timeoutMs === undefined ? STRIPE_CLIENT_CALL : { timeoutMs: Math.max(1, timeoutMs), retries: 0 as const };
  };
  try {
    await stripe.expireSession(sessionId, call());
    return true;
  } catch (expireError) {
    try {
      const session = await stripe.retrieveSession(sessionId, call());
      if (session.id === sessionId && session.status === "expired") return true;
      logger.warn("checkout.close_kept", { sessionId, status: session.status, reason: expireError instanceof Error ? expireError.message : String(expireError) });
    } catch (lookupError) {
      logger.warn("checkout.close_kept", { sessionId, reason: lookupError instanceof Error ? lookupError.message : String(lookupError) });
    }
    return false;
  }
}
