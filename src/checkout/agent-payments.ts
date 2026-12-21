// Finishes the agent payments whose outcome nobody saw: a charge whose answer was lost, a payment the provider is still processing, a payment taken
// with no order yet. Run by the checkout sweep cron. The rule it keeps is the one in release.ts: stock is given back only when no payment can
// still succeed, and an order always follows money taken.
import { settlementTax } from "../tax/operations.ts";
import { and, asc, eq, inArray, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agentIdempotency, agentPaymentAttempts, checkouts, delegatedPaymentTokens } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { servesShop } from "../ops/payments-shop.ts";
import { ATTEMPT_ABANDON_MS, ATTEMPT_QUIET_MS, LIVE_ATTEMPT_STATUSES } from "./attempts.ts";
import { moveAttempt, rowCheckout, settleDirectOrder } from "./core.ts";
import type { DirectContext } from "./core.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import { releaseCheckout, attemptMatchesCheckout, type CheckoutRoute } from "./release.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { CheckoutDeps } from "./config.ts";
import { recordSaleTax } from "./tax-sale.ts";

export { ATTEMPT_ABANDON_MS, ATTEMPT_QUIET_MS };

const REDACTED_CONTEXT: DirectContext = { buyer: { email: "" }, shippingAddress: null, billingAddress: null };

export type AgentPaymentSweep = { settled: number; released: number; waiting: number; purged: number };

/** Replay answers past their retention and vault tokens that are spent or expired hold buyer data nobody may use again: removed here, whatever the traffic. */
async function purgeExpiredAgentRecords(db: Db, now: Date, paymentsShop: string | undefined): Promise<number> {
  const shopOnly = <T extends { orgId: any }>(table: T) => (paymentsShop ? eq(table.orgId, paymentsShop) : undefined);
  const replay = await db.delete(agentIdempotency).where(and(lt(agentIdempotency.expiresAt, now), shopOnly(agentIdempotency))).returning({ orgId: agentIdempotency.orgId });
  const tokens = await db.delete(delegatedPaymentTokens)
    .where(and(or(lt(delegatedPaymentTokens.expiresAt, now), isNotNull(delegatedPaymentTokens.usedAt)), shopOnly(delegatedPaymentTokens))).returning({ orgId: delegatedPaymentTokens.orgId });
  return replay.length + tokens.length;
}

export async function reconcileAgentPayments(db: Db, deps: Pick<CheckoutDeps, "stripe" | "tax" | "paymentsShop">, opts: { now?: Date; limit?: number } = {}): Promise<AgentPaymentSweep> {
  const now = opts.now ?? new Date();
  const result: AgentPaymentSweep = { settled: 0, released: 0, waiting: 0, purged: 0 };
  result.purged = await purgeExpiredAgentRecords(db, now, deps.paymentsShop);
  const due = await db.select({ attempt: agentPaymentAttempts, checkout: checkouts }).from(agentPaymentAttempts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, agentPaymentAttempts.orgId), eq(checkouts.id, agentPaymentAttempts.checkoutId)))
    .where(and(inArray(agentPaymentAttempts.status, [...LIVE_ATTEMPT_STATUSES]), lt(agentPaymentAttempts.updatedAt, new Date(now.getTime() - ATTEMPT_QUIET_MS))))
    .orderBy(asc(agentPaymentAttempts.updatedAt)).limit(opts.limit ?? 20);

  for (const { attempt, checkout } of due) {
    if (!servesShop(deps.paymentsShop, attempt.orgId)) continue;
    const c = rowCheckout(checkout);
    try {
      await assertStripeRoute(db, attempt.orgId, checkout);
      if (!attemptMatchesCheckout(attempt, checkout)) {
        throw new Error("Payment attempt route mismatch");
      }
      const paidId = attempt.status === "succeeded" ? attempt.providerPaymentId : null;
      let paid = paidId ? { id: paidId, amountReceived: Number(attempt.amountMinor), currency: attempt.currency, chargeId: attempt.providerChargeId ?? attempt.chargeId } : null;
      if (!paid) {
        if (!deps.stripe) { result.waiting++; continue; }
        const found = await deps.stripe.findPaymentIntent(attempt.id, STRIPE_CLIENT_CALL);
        if (attempt.providerPaymentId && found?.id !== attempt.providerPaymentId) { result.waiting++; continue; }
        if (found?.status === "succeeded") {
          await moveAttempt(db, attempt.orgId, attempt.id, "succeeded", { ...routeColumns(checkout), providerPaymentId: found.id, chargeId: found.chargeId, providerChargeId: found.chargeId });
          paid = { id: found.id, amountReceived: found.amountReceived, currency: found.currency, chargeId: found.chargeId };
        } else if (found?.status === "processing") {
          result.waiting++;
          continue;
        } else if (found) {
          // A payment that is neither taken nor processing is ended at the provider; only then does the stock go back.
          if (found.status !== "canceled") await deps.stripe.cancelPaymentIntent(found.id, `${attempt.providerKey}_cancel`, STRIPE_CLIENT_CALL);
          if (await withRelease(db, attempt.orgId, attempt.checkoutId, checkout, "canceled")) result.released++;
          continue;
        } else if (now.getTime() - attempt.createdAt.getTime() >= ATTEMPT_ABANDON_MS) {
          if (await withRelease(db, attempt.orgId, attempt.checkoutId, checkout, "abandoned")) result.released++;
          continue;
        } else {
          result.waiting++;
          continue;
        }
      }
      // The context is gone only when the buyer was redacted while this payment was still open (src/customer/privacy.ts). Money was taken, so the order
      // follows anyway: with no email, no customer and no address, flagged for a person (ensureOrder).
      const context = (attempt.settlementContext as DirectContext | null) ?? REDACTED_CONTEXT;
      if (context === REDACTED_CONTEXT) logger.error("checkout.agent_payment_settled_without_context", new Error("payment taken, buyer redacted"), { orgId: attempt.orgId, checkoutId: attempt.checkoutId, attemptId: attempt.id });
      await settleDirectOrder(db, deps, c, context, paid, checkout.taxCalculationId, attempt.id, now);
      const tax = settlementTax(deps.stripe, deps.tax);
      if (checkout.taxCalculationId && tax) await recordSaleTax(db, tax, c.orgId, c.checkoutId).catch((error) => logger.error("checkout.agent_tax_record_failed", error, { orgId: c.orgId, checkoutId: c.checkoutId }));
      result.settled++;
    } catch (error) {
      result.waiting++;
      logger.error("checkout.agent_payment_reconcile_failed", error, { orgId: attempt.orgId, checkoutId: attempt.checkoutId, attemptId: attempt.id });
    }
  }
  return result;
}

const withRelease = (db: Db, orgId: string, checkoutId: string, route: CheckoutRoute, to: "canceled" | "abandoned") =>
  db.transaction((tx) => releaseCheckout(tx, orgId, checkoutId, { stripeSessionId: null, route }, to));
