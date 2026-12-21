// Makes a checkout whose payment Stripe reports, but whose webhook never arrived, end up with a paid order. Two cases (the sweep lists the first as `paid`):
//   no order:       the webhook that makes it was lost. The order is created, already paid.
//   a pending order: its `completed` event came (a delayed payment method) and `async_payment_succeeded` was lost. The order is settled.
//
// Stripe is asked for the session. Only a session that is complete, paid, and names this checkout is used. The session is then run through
// the webhook's own path as a `checkout.session.async_payment_succeeded` event with a fixed id (`evt_recover_<session id>`): that path
// creates the order when there is none and settles it when it is pending, under the cart lock, so recovery is the same code as the real
// webhook and one sale, one stock commit and one confirmation come out whichever of the two runs first. The event is marked as a recovery
// (see RECOVERY_MARK) so nothing mistakes it for something Stripe sent, and a second call, a concurrent one, or the real webhook arriving
// late finds the order paid and changes nothing. A checkout whose order is not pending is answered without asking Stripe.
//
// The outcome is read from what was written, not from what was expected: another writer can win between recovery's look and its commit.
import { paymentsShopMessage, servesShop } from "./payments-shop.ts";
import { and, eq, or } from "drizzle-orm";
import type { CheckoutDeps } from "../checkout/config.ts";
import { checkoutSession, sameRoute, type CheckoutRoute } from "../checkout/release.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import type { Route } from "../payments/port.ts";
import { closeWithinBudget } from "../checkout/close.ts";
import { checkoutIdOf } from "../checkout/orders.ts";
import type { OrderRow, SessionLike } from "../checkout/orders.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import type { StripeEvent, StripePort, RetrievedSession } from "../checkout/stripe.ts";
import type Stripe from "stripe";
import { dueAtSignupMinor } from "../subscriptions/checkout.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { readSavedCard } from "../subscriptions/payment-methods.ts";
import { syncCheckoutContract } from "../subscriptions/contract-create.ts";
import type { SubscriptionLike } from "../subscriptions/contracts.ts";
import { checkouts, giftCardLedger, orders, paymentTransactions, subscriptionContracts } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { paymentsFor } from "../shop/payments.ts";
import { type EventHints, receiveEvent, withLineItems } from "../webhooks/stripe.ts";
import { logger } from "./log.ts";

export class RecoverError extends Error {
  readonly status: 400 | 404 | 409 | 502 | 503;
  constructor(status: RecoverError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

/** `created`: recovery made the order, paid. `settled`: the order existed pending and recovery paid it. `already_ordered`: nothing was left to do (or another writer did it first). */
export type RecoverResult = {
  outcome: "created" | "settled" | "already_ordered";
  order: { id: string; number: number; checkoutId: string | null; financialStatus: OrderRow["financialStatus"]; status: OrderRow["status"]; holdReason: string | null };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most one Stripe read may take. */
const STRIPE_READ_MS = 8_000;

const summarize = (o: OrderRow): RecoverResult["order"] =>
  ({ id: o.id, number: o.number, checkoutId: o.checkoutId, financialStatus: o.financialStatus, status: o.status, holdReason: o.holdReason });

export type Retrieved = SessionLike & { status: string | null; livemode: boolean };

/** Preserve the full Stripe wire for settlement while validating a routed status in a single read. */
export async function readSessionStatus(stripe: StripePort, route: Route | null, checkoutId: string, sessionId: string, timeoutMs: number): Promise<Retrieved> {
  const options = { timeoutMs, retries: 0 as const };
  if (!route) return await stripe.retrieveSession(sessionId, options) as unknown as Retrieved;
  const client = stripe.forRoute?.(route) ?? stripe;
  let wire: RetrievedSession | undefined;
  const gateway = new StripeGatewayAdapter(route, {
    ...client,
    async retrieveSession(id, call) {
      wire = await client.retrieveSession(id, call);
      return wire;
    },
  });
  const result = await gateway.retrieveSessionStatus(sessionId, options);
  if (!result.ok || !wire || result.value.checkoutId !== checkoutId) throw new RecoverError(502, "Stripe session could not be verified");
  return wire as unknown as Retrieved;
}

export async function recoveryRoute(db: Db, orgId: string, checkout: { id: string; sessionId: string; route?: CheckoutRoute }) {
  const [saved] = await db.select({ ...checkoutSession, captureMethod: checkouts.captureMethod }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.id)));
  if (!saved || saved.stripeSessionId !== checkout.sessionId || (checkout.route && !sameRoute(saved, checkout.route))) {
    throw new RecoverError(409, "Checkout session or payment route changed");
  }
  const route = await assertStripeRoute(db, orgId, saved).catch(() => { throw new RecoverError(409, "Checkout payment route unavailable"); });
  return { saved, route };
}

/** The subscription as Stripe holds it now. A read that fails makes and changes nothing: 502. */
async function readSubscription(stripe: NonNullable<CheckoutDeps["stripe"]>, id: string): Promise<Stripe.Subscription> {
  try {
    return await stripe.retrieveSubscription(id, { timeoutMs: STRIPE_READ_MS, retries: 0 });
  } catch (error) {
    throw new RecoverError(502, `subscription ${id} could not be read from Stripe: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Gives a checkout's contract the state Stripe holds for its subscription. Idempotent: a contract already in that state is left as it is. */
async function applySubscription(db: Db, orgId: string, checkoutId: string, sub: Stripe.Subscription, stripe: NonNullable<CheckoutDeps["stripe"]>) {
  const pm = await readSavedCard(stripe, orgId, sub.default_payment_method);
  await withTx(db, (tx) => syncCheckoutContract(tx, orgId, checkoutId, sub as unknown as SubscriptionLike, new Date(), pm));
}

/** Whether the checkout's whole total is held on gift cards that are still open: what a zero-due session may rest on. */
/** Whether a checkout is a trial's signup that owes nothing at signup (dueAtSignupMinor): Stripe completes it with `no_payment_required`. */
async function trialOwesNothing(db: Db, orgId: string, checkoutId: string): Promise<boolean> {
  const [checkout] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  if (!checkout || checkout.status === "expired" || checkout.mode !== "subscription") return false;
  return dueAtSignupMinor({ lines: checkout.lines as SnapshotLine[], discountMinor: checkout.discountMinor, shippingMinor: checkout.shippingMinor ?? 0n }) === 0n;
}

async function tenderCoversCheckout(db: Db, orgId: string, checkoutId: string): Promise<boolean> {
  const [checkout] = await db.select({ total: checkouts.totalMinor, gift: checkouts.giftCardMinor, status: checkouts.status }).from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  if (!checkout || checkout.status === "expired" || checkout.gift <= 0n || checkout.total !== checkout.gift) return false;
  const entries = await db.select({ kind: giftCardLedger.kind, card: giftCardLedger.giftCardId, amount: giftCardLedger.amountMinor }).from(giftCardLedger)
    .where(and(eq(giftCardLedger.orgId, orgId), eq(giftCardLedger.refType, "checkout"), eq(giftCardLedger.refId, checkoutId)));
  const closed = new Set(entries.filter((e) => e.kind === "commit" || e.kind === "release").map((e) => e.card));
  const held = entries.filter((e) => e.kind === "pending" && !closed.has(e.card)).reduce((sum, e) => sum - e.amount, 0n);
  return held === checkout.gift;
}

/** The key a recovery's synthetic event carries at the top of its payload. Stripe's own events never have it. */
export const RECOVERY_MARK = "archway_recovery";
export const RECOVERY_PREFIX = "evt_recover_";
export const recoveryEventId = (sessionId: string) => `${RECOVERY_PREFIX}${sessionId}`;
type Mark = { sessionId: string; checkoutId: string; recoveredAt: string };
const markOf = (payload: unknown): Mark | null => {
  const mark = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)[RECOVERY_MARK] : null;
  return typeof mark === "object" && mark !== null && typeof (mark as Mark).sessionId === "string" ? (mark as Mark) : null;
};
/** Whether a stored event is a recovery's own record rather than a Stripe delivery. Replay must not apply its cached session: see replay.ts. */
export const isRecoveryEvent = (payload: unknown): boolean => markOf(payload) !== null;
/** The Stripe session a recovery's stored event was about. */
export const recoverySessionOf = (payload: unknown): string | null => markOf(payload)?.sessionId ?? null;

/** Whether `ref` names a Stripe session (`cs_...`) rather than a checkout id. Throws RecoverError(400) when it is neither. */
export function checkoutRef(ref: string): boolean {
  const bySession = ref.startsWith("cs_");
  if (!bySession && !UUID.test(ref)) throw new RecoverError(400, "the checkout id must be a UUID, or a Stripe session id starting with cs_");
  return bySession;
}

/**
 * `ref` is the checkout id, or the Stripe session id (`cs_...`) that the sweep prints.
 * `email`, when given, sends the confirmation the new order queued, as the webhook does.
 */
export async function recoverCheckout(db: Db, deps: Pick<CheckoutDeps, "stripe" | "paymentsShop">, orgId: string, ref: string, opts: { email?: EmailDeps } = {}, leaseToken?: EventHints["leaseToken"]): Promise<RecoverResult> {
  if (!servesShop(deps.paymentsShop, orgId)) throw new RecoverError(409, paymentsShopMessage);
  const bySession = checkoutRef(ref);
  const candidates = await db.select({ id: checkouts.id, ...checkoutSession }).from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), bySession
      ? or(eq(checkouts.stripeSessionId, ref), eq(checkouts.providerSessionId, ref))
      : eq(checkouts.id, ref.toLowerCase()))).limit(2);
  const checkout = candidates.length === 1 ? candidates[0] : null;
  if (!checkout || (bySession && checkout.stripeSessionId !== ref)) throw new RecoverError(404, `no checkout ${ref} in this org`);

  const orderOf = async () => (await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id))))[0];
  const route = await assertStripeRoute(db, orgId, checkout).catch(() => { throw new RecoverError(409, "Checkout payment route unavailable"); });
  const existing = await orderOf();
  if (existing?.paymentProvider && !sameRoute(existing, checkout)) throw new RecoverError(409, "Order and checkout payment routes differ");
  // Only a pending order has anything left to settle: paid, refunded and voided orders are final. A subscription's contract still takes Stripe's
  // state (a cancellation lost while the order was made by the webhook, or by a recovery that stopped part way); any other answer costs no Stripe call.
  if (existing && (existing.financialStatus !== "pending" || existing.status === "cancelled")) {
    const [contract] = await db.select({ subscriptionId: subscriptionContracts.stripeSubscriptionId }).from(subscriptionContracts)
      .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.checkoutId, checkout.id)));
    if (contract?.subscriptionId) {
      if (!deps.stripe) throw new RecoverError(503, "Stripe is not configured here (set STRIPE_SECRET_KEY), so the subscription cannot be read");
      await applySubscription(db, orgId, checkout.id, await readSubscription(deps.stripe, contract.subscriptionId), deps.stripe);
    }
    return { outcome: "already_ordered", order: summarize(existing) };
  }

  const sessionId = checkout.stripeSessionId;
  if (!sessionId) throw new RecoverError(409, `checkout ${checkout.id} has no Stripe session, so nothing was paid through it`);
  const { stripe } = deps;
  if (!stripe) throw new RecoverError(503, "Stripe is not configured here (set STRIPE_SECRET_KEY), so the session cannot be read");

  let session: Retrieved;
  try {
    session = await readSessionStatus(stripe, route, checkout.id, sessionId, STRIPE_READ_MS);
  } catch (error) {
    logger.error("recover.stripe_read_failed", error, { orgId, checkoutId: checkout.id, sessionId });
    throw new RecoverError(502, `session ${sessionId} could not be read from Stripe: ${error instanceof Error ? error.message : String(error)}`);
  }
  return recoverReadSession(db, stripe, orgId, { id: checkout.id, sessionId, route: checkout }, session, existing, opts, leaseToken);
}

/**
 * The rest of `recoverCheckout`, for a caller that has already read the session from Stripe (the thank-you page's status fallback,
 * src/checkout/status-reconcile.ts). `existing` is the checkout's order as the caller last saw it, if any. Throws RecoverError as recoverCheckout does.
 */
export async function recoverReadSession(
  db: Db, stripe: NonNullable<CheckoutDeps["stripe"]>, orgId: string, checkout: { id: string; sessionId: string; route?: CheckoutRoute }, session: Retrieved, existing: OrderRow | undefined,
  opts: { email?: EmailDeps } = {}, leaseToken?: EventHints["leaseToken"],
): Promise<RecoverResult> {
  const { sessionId } = checkout;
  const { route, saved } = await recoveryRoute(db, orgId, checkout);
  if (route && saved.captureMethod !== "automatic") stripe = stripe.forRoute?.(route) ?? stripe;
  const orderOf = async () => (await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id))))[0];
  if (session.id !== sessionId) throw new RecoverError(502, `Stripe answered with session ${session.id} for ${sessionId}`);
  if (session.livemode !== paymentsFor(orgId).livemode) throw new RecoverError(409, "session mode does not match this server's Stripe key");
  if (session.status !== "complete") throw new RecoverError(409, `Stripe reports session ${sessionId} as ${session.status}, not complete: nothing to recover`);
  // A session with nothing due (a gift card paid it all, or a free trial's signup) reads `no_payment_required`, not `paid`. It is recovered only
  // when this checkout itself expected to owe nothing: it still holds the whole tender, or it is a trial with nothing payable at signup. The order
  // then settles through the webhook's own path, which commits the cards and attaches the subscription's contract.
  const zeroDue = session.payment_status === "no_payment_required" && session.amount_total === 0
    && (await tenderCoversCheckout(db, orgId, checkout.id) || await trialOwesNothing(db, orgId, checkout.id));
  const manual = saved.captureMethod !== "automatic" && session.payment_status === "unpaid";
  if (session.payment_status !== "paid" && !manual && !zeroDue) {
    throw new RecoverError(409, `Stripe reports session ${sessionId} as complete but ${session.payment_status}, not paid: ${existing ? `order #${existing.number} stays pending` : "no order is created for it"}`);
  }
  if (!session.metadata || typeof session.amount_total !== "number" || typeof session.currency !== "string") {
    throw new RecoverError(502, `the Stripe client returned a partial session for ${sessionId} (no metadata, amount or currency), which is not enough to make an order`);
  }
  const named = checkoutIdOf(orgId, session);
  if (named !== checkout.id) throw new RecoverError(409, `session ${sessionId} names checkout ${named ?? "none"} of this org, not ${checkout.id}`);

  // A subscription's contract is what Stripe holds now, not what the recovery day would make it: its period (a trial ends when Stripe says) and a
  // cancellation that came while the order was missing. Read before anything is made, so a subscription that cannot be read makes nothing.
  const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null;
  const subscription = session.mode === "subscription" && subscriptionId ? await readSubscription(stripe, subscriptionId) : null;
  // The type that creates a missing order and settles a pending one, for either arrangement of the lost and the late webhook (see the top). The
  // subscription rides on the session, so the contract takes its state in the order's own transaction (src/subscriptions/contract-create.ts).
  const mark: Mark = { sessionId, checkoutId: checkout.id, recoveredAt: new Date().toISOString() };
  const object = subscription ? { ...session, archway_subscription: subscription } : session;
  const event = { id: recoveryEventId(sessionId), object: "event", livemode: session.livemode, type: manual ? "checkout.session.completed" : "checkout.session.async_payment_succeeded", created: Math.floor(Date.now() / 1000), data: { object }, [RECOVERY_MARK]: mark } as unknown as StripeEvent;
  // A retrieved session, like an event, leaves its line items out: fetch them for each line's own tax (VFREF M4).
  const receipt = await receiveEvent(db, orgId, await withLineItems(stripe, orgId, event), { recovery: true, stripe, route, leaseToken, replay: leaseToken !== undefined });
  const order = await orderOf();
  if (!order) throw new Error(`recovery of checkout ${checkout.id} stored its event (${receipt}) but no order exists`);

  // Did this call's own event record the payment? A `duplicate` receipt means a concurrent or earlier recovery did, and a missing row means the webhook did: nothing here changed.
  const sales = await db.select({ status: paymentTransactions.status, eventId: paymentTransactions.providerEventId }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, manual ? "authorization" : "sale")));
  // A gift-funded order moves no card money, so it has no sale row of this event: it is recovered when it did not exist before and is paid now.
  const paidHere = receipt === "processed" && (zeroDue ? !existing && order.financialStatus === "paid" : sales.some((x) => x.status === "succeeded" && x.eventId === event.id));
  // A pending sale row is what the `completed` event of a delayed payment leaves behind: it means the order was there, pending, before this paid it.
  const outcome: RecoverResult["outcome"] = !paidHere ? "already_ordered" : sales.some((x) => x.status === "pending") ? "settled" : "created";
  logger.warn("recover.applied", { orgId, checkoutId: checkout.id, sessionId, orderId: order.id, receipt, outcome });

  // What the webhook does after its commit: send the mail the order queued, and end the sessions of the cart's other checkouts.
  if (opts.email) void deliverEmailsInBackground(db, opts.email);
  if (paidHere) await closeWithinBudget(db, stripe, orgId, checkout.id);
  return { outcome, order: summarize(order) };
}
