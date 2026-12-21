// Exchange financial settlement:
// When an approved exchange has a positive price difference (customer owes more for the replacement variant),
// `settleExchangeCharge` collects it through Stripe:
//   1. `saved_payment_method`: retrieves the original order's Stripe PaymentIntent for its saved customer + payment_method
//      and confirms a new off-session PaymentIntent with `requestId` as idempotency key.
//   2. `payment_link`: creates a Stripe Checkout Session payment link (the shopper pays there; Stripe's webhook settles it
//      via `settleExchangeWebhook`).
//   3. `auto` (default): tries saved_payment_method when the original order has one, and falls back to payment_link when none
//      is saved or off-session confirmation requires authentication.
//
// Stripe is never called inside a DB transaction. Idempotent on `requestId` (governance request id).
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { tagMetadata } from "../checkout/environment.ts";
import { paymentIntentOf } from "../checkout/orders.ts";
import type { EventCtx, SessionLike } from "../checkout/orders.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { orders, paymentTransactions, returnSettlements } from "../db/schema.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import { recordStripeSale, routeMatches } from "../orders/payment-intents.ts";
import type { ExecResult } from "../governance/run.ts";
import { logger } from "../ops/log.ts";
import { lockOrder } from "../orders/common.ts";
import { fenceRefusal } from "../orders/fence.ts";
import type { CompletePayment } from "../orders/drafts.ts";
import { lockReturnMoney, presentReturn, queueReturnEvent, returnDetail, returnName } from "./store.ts";
import type { ReturnDetail } from "./store.ts";

export type ExchangeSettleMode = "auto" | "saved_payment_method" | "payment_link";

export function parseSettleMode(raw: unknown): ExchangeSettleMode {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (raw === "auto" || raw === "saved_payment_method" || raw === "payment_link") return raw;
  throw new UserError(400, "mode must be auto, saved_payment_method, or payment_link", { field: "mode" });
}

export const returnSettlementIdOf = (orgId: string, session: Pick<SessionLike, "metadata">): string | null => {
  const m = session.metadata as Record<string, string | undefined> | null | undefined;
  return m?.org_id === orgId && m.return_settlement_id ? m.return_settlement_id : null;
};

const SESSION_LIFETIME_S = 24 * 3600 - 60;

function presentSettlement(row: typeof returnSettlements.$inferSelect) {
  return {
    id: row.id,
    returnId: row.returnId,
    orderId: row.orderId,
    direction: row.direction,
    method: row.method,
    status: row.status,
    amountMinor: String(row.amountMinor),
    currency: row.currency,
    stripePaymentIntentId: row.stripePaymentIntentId,
    stripeCheckoutSessionId: row.stripeCheckoutSessionId,
    paymentUrl: row.paymentUrl,
    govRequestId: row.govRequestId,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Outstanding positive balance owed by the customer on this return/exchange (minor units). */
export function outstandingExchangeChargeMinor(d: Awaited<ReturnType<typeof returnDetail>>): bigint {
  if (d.ret.netDifferenceMinor <= 0n) return 0n;
  const covered = d.settlements
    .filter((s) => s.direction === "charge" && (s.status === "succeeded" || s.status === "pending"))
    .reduce((sum, s) => sum + s.amountMinor, 0n);
  return d.ret.netDifferenceMinor > covered ? d.ret.netDifferenceMinor - covered : 0n;
}

/**
 * What settle requests that are asked for but not yet started will charge: pending (for a person) or approved, with no settlement row yet.
 * A request with a row is already counted in the return's settlements. The planner subtracts this, so a second admin is told the balance is spoken for.
 */
export async function waitingExchangeChargeMinor(db: Db, orgId: string, returnId: string): Promise<bigint> {
  const { rows } = await db.execute<{ total: string | null }>(sql`
    select sum((r.params->>'amountMinor')::bigint)::text as total
    from base.cm__gov_requests r
    where r.org_id = ${orgId} and r.action = 'cm.return.settle_exchange' and r.params->>'returnId' = ${returnId}
      and r.status in ('pending', 'approved')
      and not exists (select 1 from base.cm__return_settlements s where s.org_id = r.org_id and s.gov_request_id = r.id)`);
  return BigInt(rows[0]?.total ?? 0);
}

type SettlementRow = typeof returnSettlements.$inferSelect;
const paymentOf = (row: SettlementRow) => row.providerPaymentId ?? row.stripePaymentIntentId;
const sessionOf = (row: SettlementRow) => row.providerSessionId ?? row.stripeCheckoutSessionId;
const paymentFields = (id: string | null) => ({ providerPaymentId: id, stripePaymentIntentId: id });
const sessionFields = (id: string) => ({ providerSessionId: id, stripeCheckoutSessionId: id });

/**
 * Books an exchange charge that has just succeeded: a succeeded sale named by its payment intent (Finance links the payout's balance
 * transaction to the order by it, src/finance/sync.ts), and the order's captured amount and exchange_paid_minor, which its current total counts (db/0719).
 * Called once, in the transaction that moves the row to succeeded, with the order locked; the sale's key ('exchange:<settlement id>') makes a second call
 * do nothing.
 */
async function bookExchangeCharge(tx: Tx, row: SettlementRow, now: Date, route?: EventCtx["route"]): Promise<void> {
  if (row.direction !== "charge" || row.status !== "succeeded") return;
  const providerEventId = `exchange:${row.id}`;
  const [already] = await tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, row.orgId), eq(paymentTransactions.providerEventId, providerEventId), eq(paymentTransactions.kind, "sale"))).limit(1);
  if (already) return;
  // The sale is claimed by its payment (db/0624): by the payment intent, else by the Checkout Session, as every Stripe sale is. A payment that is
  // already booked as another sale is never booked again, and is never skipped quietly either: the charge is real, so the booking fails loudly.
  const stripeObjectId = paymentOf(row) ?? sessionOf(row) ?? row.id;
  const { inserted, transaction } = await recordStripeSale(tx, {
    orgId: row.orgId, orderId: row.orderId, amountMinor: row.amountMinor, currency: row.currency, providerCurrency: row.currency,
    stripeObjectId, stripeSessionId: sessionOf(row), providerEventId, createdAt: now,
  }, route);
  if (!inserted) throw new Error(`Exchange charge ${row.id} paid ${stripeObjectId}, which is already booked as a sale (${transaction.providerEventId}) of order ${transaction.orderId}`);
  await tx.update(orders).set({
    capturedMinor: sql`${orders.capturedMinor} + ${row.amountMinor}`, exchangePaidMinor: sql`${orders.exchangePaidMinor} + ${row.amountMinor}`,
    // The status follows the money, as a refund sets it (checkout/orders.ts): an order refunded in full that is then paid a balance
    // is partially refunded. Only a paid order can have a return, so the order is paid, partially refunded or refunded here.
    financialStatus: sql`case when ${orders.financialStatus} not in ('paid', 'partially_refunded', 'refunded') then ${orders.financialStatus}
      when ${orders.refundedMinor} = 0 then 'paid' when ${orders.refundedMinor} >= ${orders.capturedMinor} + ${row.amountMinor} then 'refunded'
      else 'partially_refunded' end`,
    updatedAt: now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, row.orgId), eq(orders.id, row.orderId)));
}

/** Locks the settlement's order, then the settlement (the order first, as every writer of the order's money does). */
async function lockSettlement(tx: Tx, ctx: EventCtx, id: string): Promise<SettlementRow | undefined> {
  const { orgId } = ctx;
  const [found] = await tx.select({ orderId: returnSettlements.orderId }).from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, id)));
  if (!found) return undefined;
  const order = await lockOrder(tx, orgId, found.orderId);
  await assertStripeRoute(tx, orgId, order, ctx.route);
  const [row] = await tx.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, id))).for("update");
  if (row && (row.orderId !== order.id || row.direction !== "charge" || !routeMatches(order, row))) {
    throw new Error("Exchange payment route mismatch");
  }
  return row;
}
type Saved = { customer: string; payment_method: string };

/** True when Stripe answered that the card was refused: nothing was charged, and a payment link is the next thing to offer. */
const cardRefused = (error: unknown): boolean => (error as { type?: string } | null)?.type === "StripeCardError";
/** True when Stripe answered that it would not do the call (a 4xx other than a conflict or a rate limit): nothing was made. */
const callRefused = (error: unknown): boolean => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 409 && status !== 429;
};
/** Any other failure (a timeout, a dropped connection, a 5xx) leaves it unknown whether Stripe made the charge. The same request, with the same keys, finds out. */
const outcomeUnknown = (what: string, error: unknown) => Object.assign(
  new WriteError(502, `${what} The outcome is unknown: ${error instanceof Error ? error.message : String(error)}. Send the same request again.`),
  { outcomeUnknown: true as const },
);

/** What the original order's card can be charged with off-session. A failed lookup reads as "no saved card": it charges nothing. */
async function savedCardOf(stripe: StripePort, d: ReturnDetail, orgId: string): Promise<Saved | null> {
  const paymentId = d.order.providerPaymentId ?? d.order.stripePaymentIntentId;
  if (!paymentId) return null;
  try {
    const orig = await stripe.retrievePaymentIntent(paymentId, STRIPE_CLIENT_CALL);
    return orig.customer && orig.payment_method ? { customer: orig.customer, payment_method: orig.payment_method } : null;
  } catch (err) {
    logger.warn("return.exchange_retrieve_pi_failed", { orgId, returnId: d.ret.id, reason: (err as Error).message });
    return null;
  }
}

/**
 * Collects the exchange balance. The money is spoken for before Stripe is asked (VRET HIGH 3): under a lock on the return, a `pending` settlement row
 * for this request is written, counted against what the return owes; then Stripe is called outside any transaction with keys made from the request
 * id; then the row is finished. A second request sees the first one's row and is refused. A call whose outcome is unknown leaves the row pending and
 * the request approved, and sending the same request again finishes the same row with the same Stripe keys. Only a refused card falls back to a
 * payment link, never a timeout.
 */
export async function settleExchangeCharge(
  db: Db,
  stripe: StripePort,
  pay: CompletePayment,
  orgId: string,
  requestId: string,
  input: { returnId: string; amountMinor: number; mode: ExchangeSettleMode },
): Promise<ExecResult> {
  const own = () => db.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.govRequestId, requestId)));
  let [row] = await own();
  let d: ReturnDetail;
  if (row) {
    d = await returnDetail(db, orgId, row.returnId);
  } else {
    d = await returnDetail(db, orgId, input.returnId);
    // The fence (orders/fence.ts): exchanges are refused everywhere. A charge already started (a row exists) is finished above; no new one starts.
    const fenced = await fenceRefusal(db, d.order, "exchange");
    if (fenced) throw new UserError(409, fenced);
    if (d.ret.status !== "open" && d.ret.status !== "closed") {
      throw new UserError(409, `this return is ${d.ret.status}: only an approved return can settle an exchange balance`);
    }
    await assertStripeRoute(db, orgId, d.order);
    // Reads only: a card that cannot be charged is known before anything is written.
    const saved = input.mode === "payment_link" ? null : await savedCardOf(stripe, d, orgId);
    if (input.mode === "saved_payment_method" && !saved) {
      throw new UserError(409, `Order #${d.order.number} does not have a saved Stripe payment method; use mode "payment_link" or "auto"`);
    }
    row = await withTx(db, async (tx) => {
      await lockReturnMoney(tx, orgId, input.returnId);
      const [again] = await tx.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.govRequestId, requestId)));
      if (again) return again;
      const fresh = await returnDetail(tx, orgId, input.returnId);
      if (fresh.ret.status !== "open" && fresh.ret.status !== "closed") {
        throw new UserError(409, `this return is ${fresh.ret.status}: only an approved return can settle an exchange balance`);
      }
      const owed = outstandingExchangeChargeMinor(fresh);
      if (owed <= 0n) throw new UserError(409, "No outstanding exchange balance remains to charge on this return: it is paid, or a charge or payment link is already open");
      if (BigInt(input.amountMinor) > owed) {
        throw new UserError(409, `at most ${owed} (minor units) can be charged on this exchange, not ${input.amountMinor}`, { field: "amountMinor" });
      }
      const [made] = await tx.insert(returnSettlements).values({
        orgId, id: randomUUIDv7(), returnId: fresh.ret.id, orderId: fresh.order.id, direction: "charge",
        method: saved ? "saved_payment_method" : "payment_link", status: "pending", amountMinor: BigInt(input.amountMinor),
        currency: fresh.order.currency, govRequestId: requestId, ...routeColumns(fresh.order),
      }).returning();
      return made;
    });
    d = await returnDetail(db, orgId, input.returnId);
  }
  const respond = async (settlement: SettlementRow): Promise<ExecResult> => ({
    status: 201,
    body: {
      settlement: presentSettlement(settlement),
      ...(settlement.paymentUrl ? { paymentUrl: settlement.paymentUrl } : {}),
      return: presentReturn(await returnDetail(db, orgId, settlement.returnId)),
    },
  });
  // A row that is finished, or already has its Stripe object, has nothing left to ask Stripe.
  if (row.status !== "pending" || paymentOf(row) || sessionOf(row)) return respond(row);
  await assertStripeRoute(db, orgId, d.order);
  if (!routeMatches(d.order, row)) throw new Error("Exchange payment route mismatch");

  const amount = Number(row.amountMinor);
  const currency = d.order.currency.toLowerCase();
  const tags = {
    org_id: orgId,
    order_id: d.order.id,
    return_id: d.ret.id,
    return_settlement_id: row.id,
    governance_request_id: requestId,
    ...tagMetadata(pay.tag),
  };
  const finish = async (patch: Partial<typeof returnSettlements.$inferInsert>, event: boolean): Promise<SettlementRow> => withTx(db, async (tx) => {
    const order = await lockOrder(tx, orgId, row.orderId);
    if (!routeMatches(order, row)) throw new Error("Exchange payment route mismatch");
    const now = new Date();
    const [done] = await tx.update(returnSettlements).set({ ...patch, updatedAt: now })
      .where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, row.id), eq(returnSettlements.status, "pending"))).returning();
    // A webhook may have finished the row while Stripe answered: its answer stands.
    if (!done) return (await tx.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, row.id))))[0];
    await bookExchangeCharge(tx, done, now);
    if (event && done.status === "succeeded") await queueReturnEvent(tx, orgId, "returns/process", await returnDetail(tx, orgId, row.returnId));
    return done;
  });
  const failed = (message: string) => finish({ status: "failed", errorMessage: message }, false);

  // The saved card.
  let declined: string | null = null;
  if (row.method === "saved_payment_method") {
    const saved = await savedCardOf(stripe, d, orgId);
    if (!saved) throw outcomeUnknown("The saved card of this order could not be read to finish the charge.", new Error("lookup failed"));
    try {
      const pi = await stripe.createPaymentIntent(
        {
          amount, currency, customer: saved.customer, payment_method: saved.payment_method, confirm: true, off_session: true,
          description: `Exchange balance for Return ${returnName(d.order, d.ret)}`, metadata: tags,
        },
        requestId,
        STRIPE_CLIENT_CALL,
      );
      return respond(await finish({ ...paymentFields(pi.id), status: pi.status === "succeeded" ? "succeeded" : "pending" }, true));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (cardRefused(err)) {
        logger.warn("return.exchange_off_session_failed", { orgId, returnId: d.ret.id, reason: message });
        if (input.mode === "saved_payment_method") {
          await failed(message);
          throw new UserError(409, `Could not charge saved payment method: ${message}`);
        }
        declined = message;
      } else if (callRefused(err)) {
        await failed(message);
        throw new UserError(409, `Stripe refused the charge: ${message}`);
      } else {
        throw outcomeUnknown("Stripe did not answer the card charge.", err);
      }
    }
  }

  // The payment link: asked for, or the way on from a refused card.
  try {
    const session = await stripe.createSession(
      {
        mode: "payment",
        adaptive_pricing: { enabled: false },
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency,
              unit_amount: amount,
              product_data: {
                name: `Exchange balance · Return ${returnName(d.order, d.ret)}`,
                description: d.exchangeLines.map((e) => `${e.quantity} × ${e.productTitle}`).join(", ").slice(0, 400) || undefined,
              },
            },
          },
        ],
        customer_email: d.order.email ?? undefined,
        metadata: tags,
        payment_intent_data: { metadata: tags },
        expires_at: Math.floor(Date.now() / 1000) + SESSION_LIFETIME_S,
        success_url: `${pay.storefrontUrl}/?exchange_return=${encodeURIComponent(returnName(d.order, d.ret))}`,
        cancel_url: `${pay.storefrontUrl}/`,
      },
      `${requestId}:link`,
      STRIPE_CLIENT_CALL,
    );
    if (!session.url) throw new Error("Stripe returned a checkout session without a URL");
    return respond(await finish({ method: "payment_link", ...sessionFields(session.id), paymentUrl: session.url, errorMessage: declined }, false));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!callRefused(err)) throw outcomeUnknown("Stripe did not answer the exchange payment link.", err);
    logger.error("return.exchange_payment_link_failed", err, { orgId, returnId: d.ret.id });
    await failed(message);
    throw new UserError(502, `Stripe did not create the exchange payment link: ${message}`);
  }
}

/**
 * Handles a Stripe Checkout Session webhook for an exchange balance payment link.
 * Returns true if the session belonged to a return settlement (handled here), false otherwise.
 */
export async function settleExchangeWebhook(tx: Tx, ctx: EventCtx, type: string, session: SessionLike): Promise<boolean> {
  const { orgId } = ctx;
  const settlementId = returnSettlementIdOf(orgId, session);
  if (!settlementId) return false;
  const row = await lockSettlement(tx, ctx, settlementId);
  if (!row) throw new Error(`Stripe session ${session.id} names return settlement ${settlementId}, which does not exist`);

  if (sessionOf(row) && sessionOf(row) !== session.id) throw new Error("Exchange session mismatch");
  if (type === "checkout.session.async_payment_failed" || type === "checkout.session.expired") {
    // An expired link takes no payment any more (VRET MED 5): the row stops holding the balance.
    if (row.status === "pending") {
      await tx.update(returnSettlements).set({ ...sessionFields(session.id), status: "failed", errorMessage: type === "checkout.session.expired" ? "The payment link expired" : "Async payment failed", updatedAt: ctx.now })
        .where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, row.id)));
    }
    return true;
  }

  const paid = type === "checkout.session.async_payment_succeeded" || (type === "checkout.session.completed" && session.payment_status === "paid");
  if (!paid || row.status === "succeeded") return true;

  const intent = paymentIntentOf(session.payment_intent);
  if (intent && paymentOf(row) && intent !== paymentOf(row)) throw new Error("Exchange payment mismatch");
  const [done] = await tx.update(returnSettlements).set({
    status: "succeeded",
    ...sessionFields(session.id), ...paymentFields(intent ?? paymentOf(row)),
    updatedAt: ctx.now,
  }).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, row.id))).returning();
  await bookExchangeCharge(tx, done, ctx.now, ctx.route);
  const fresh = await returnDetail(tx, orgId, row.returnId);
  await queueReturnEvent(tx, orgId, "returns/process", fresh);
  return true;
}

export const returnSettlementIdOfIntent = (orgId: string, intent: { metadata?: Record<string, string> | null }): string | null =>
  intent.metadata?.org_id === orgId && intent.metadata.return_settlement_id ? intent.metadata.return_settlement_id : null;

/**
 * Handles a payment intent event for an exchange charge (VRET MED 5): the card charge Stripe settled later, or a payment link's payment.
 * `succeeded` pays the row; `canceled` fails it; `payment_failed` fails a card charge (nothing retries it), and leaves a payment link open,
 * because Stripe's page lets the shopper try another card. Returns true when the payment intent belongs to a return settlement.
 */
export async function settleExchangeIntent(
  tx: Tx, ctx: EventCtx, type: string,
  intent: { id: string; metadata?: Record<string, string> | null; last_payment_error?: { message?: string | null } | null },
): Promise<boolean> {
  const { orgId } = ctx;
  const settlementId = returnSettlementIdOfIntent(orgId, intent);
  if (!settlementId) return false;
  const row = await lockSettlement(tx, ctx, settlementId);
  if (!row) throw new Error(`Stripe payment intent ${intent.id} names return settlement ${settlementId}, which does not exist`);
  if (paymentOf(row) && paymentOf(row) !== intent.id) throw new Error("Exchange payment mismatch");
  const set = (patch: Partial<typeof returnSettlements.$inferInsert>) => tx.update(returnSettlements).set({ ...patch, updatedAt: ctx.now })
    .where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.id, row.id))).returning();

  if (type === "payment_intent.succeeded") {
    if (row.status === "succeeded") return true;
    const [done] = await set({ status: "succeeded", ...paymentFields(intent.id), errorMessage: null });
    await bookExchangeCharge(tx, done, ctx.now, ctx.route);
    await queueReturnEvent(tx, orgId, "returns/process", await returnDetail(tx, orgId, row.returnId));
    return true;
  }
  if (row.status !== "pending") return true;
  if (type === "payment_intent.canceled") {
    await set({ status: "failed", ...paymentFields(intent.id), errorMessage: "The payment was canceled" });
  } else if (type === "payment_intent.payment_failed" && row.method === "saved_payment_method") {
    await set({ status: "failed", ...paymentFields(intent.id), errorMessage: intent.last_payment_error?.message ?? "The payment failed" });
  }
  return true;
}

/** Records a refund settlement row for a return when a refund request naming `returnId` executes. */
export async function recordReturnRefundSettlement(
  tx: Tx,
  orgId: string,
  returnId: string,
  orderId: string,
  amountMinor: bigint,
  currency: string,
  govRequestId: string,
) {
  const order = await lockOrder(tx, orgId, orderId);
  await tx.insert(returnSettlements).values({
    ...routeColumns(order), orgId,
    id: randomUUIDv7(),
    returnId,
    orderId,
    direction: "refund",
    method: "refund",
    status: "succeeded",
    amountMinor,
    currency,
    govRequestId,
  }).onConflictDoNothing();
}

export { sql };
