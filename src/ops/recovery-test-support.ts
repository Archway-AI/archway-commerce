import assert from "node:assert/strict";
import { after, beforeEach } from "node:test";
import { asc, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import { beginCheckout, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders, providerEvents } from "../db/schema.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { outboxDepsFromEnv, settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { setLogSink } from "./log.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

/** The fake Stripe, made to answer `retrieveSession` the way the real client does: with the whole session, not three fields of it. */
export class RecoveryStripe extends FakeStripe {
  retrieved: string[] = [];
  /** Runs once, during the next retrieve (after recovery has looked at the checkout, before it applies anything): a webhook arriving mid-recovery. */
  onRetrieve: (() => Promise<void>) | null = null;
  /** Sessions the shopper paid, as Stripe would return them. */
  full = new Map<string, Record<string, unknown>>();
  override async retrieveSession(id: string, options?: { timeoutMs?: number }) {
    this.retrieved.push(id);
    const hook = this.onRetrieve;
    this.onRetrieve = null;
    await hook?.();
    const narrow = await super.retrieveSession(id);
    const full = this.full.get(id);
    return (full ? { ...full, status: narrow.status, payment_status: narrow.payment_status } : { ...narrow, livemode: false }) as typeof narrow;
  }
  /** The shopper pays at Stripe; no webhook is sent. */
  pay(c: { checkout: { id: string; totalMinor: bigint | null }; sessionId: string }, orgId: string, over: Partial<Parameters<typeof sessionObject>[0]> = {}, raw: Record<string, unknown> = {}) {
    this.complete(c.sessionId, over.paymentStatus ?? "paid");
    this.full.set(c.sessionId, { livemode: false, ...sessionObject({ checkoutId: c.checkout.id, orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}`, ...over }), ...raw });
  }
}

const ADMIN = testKey("recovery-admin-token-for-tests");
const CRON = "cron-secret-for-tests";
export const asAdmin = { authorization: `Bearer ${ADMIN}` };
export const asCron = { authorization: `Bearer ${CRON}` };
export const opsDeps = (cron: string | null = CRON) => ({ admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({ ...(cron ? { CRON_SECRET: cron } : {}) }), email: emailDepsFromEnv({}) });

export function recoveryFixture() {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: RecoveryStripe;
  let app: ReturnType<typeof testApp>;
  const unmute = setLogSink(() => {}); // refused recoveries and failed replays are logged as errors
  let n = 0;
  after(async () => {
    await settleBackgroundDeliveries();
    await t?.drop();
    unmute();
  });
  // A database of its own for each test: replay and health look at every org of their database.
  beforeEach(async () => {
    await settleBackgroundDeliveries();
    await t?.drop();
    t = await testDatabase(`k3_${++n}`);
    shop = await seedShop(t.db, { stockA: 5 });
    await seedKey(t.db, shop.orgId, ADMIN);
    stripe = new RecoveryStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  const begin = (quantity = 1) => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity }]);
  const ordersOf = () => t.db.select().from(orders).where(eq(orders.orgId, shop.orgId)).orderBy(asc(orders.number));
  const eventsOf = () => t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId)).orderBy(asc(providerEvents.receivedAt), asc(providerEvents.eventId));
  /** Keeps an event the way the webhook keeps one whose transaction failed: stored, unprocessed, with the reason. */
  const keep = (event: StripeEvent, receivedAt: Date, orgId = shop.orgId) =>
    t.db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, payload: event, receivedAt, lastError: "connection reset" });
  const completedEvent = (c: Awaited<ReturnType<typeof begin>>, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}`, ...over }));
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
  const deps = () => fakeDeps(stripe);
  /** Every money and stock invariant holds. */
  const noViolations = async () => { const found = await checkInvariants(t.pool); assert.deepEqual(found, [], formatViolations(found)); };

  const current = () => ({ t, shop, stripe, app });
  return { current, begin, ordersOf, eventsOf, keep, completedEvent, minutesAgo, deps, noViolations };
}
