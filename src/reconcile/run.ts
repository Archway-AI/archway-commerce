// The Payments check: one run for one shop. It compares what Stripe holds with what Commerce recorded, order by order, and keeps each difference as a finding
// (src/reconcile/store.ts). The pure comparison is src/checkout/reconcile.ts (money, refunds, disputes) and src/reconcile/tax.ts (Stripe Tax).
//
// How a run goes. It has five phases and a cursor, and a call does as much as its time budget allows, then stops and says it is not done:
//   sessions  Stripe's complete sessions of the window, newest first, a page at a time. A paid session no order has is a finding. (Orphans only: an order's
//             own comparison is the orders phase's.)
//   charges   The same for Stripe's charges.
//   refunds   Stripe's refunds created in the window, and `disputes` the same for disputes, whatever the age of the payment they are on. Each is mapped to its
//             order (by payment intent, or charge), and the order is handed to the orders phase. This is what finds a refund or dispute made in the Stripe
//             Dashboard today on an order from last month, or whose webhook was lost, when nothing else about that order changed.
//   orders    Each order placed or changed in the window, each order the two phases above found, and each order that still has an open finding, by id, a batch
//             at a time. Only orders Stripe was asked to be paid for: a checkout session or invoice, or a Stripe payment an order edit collected. Stripe is read
//             for that order only: its session, its charges, each charge's refunds, its disputes, its invoice and its Stripe Tax transactions. The order is read
//             again from Commerce before a difference is kept, because the webhook that explains it may have landed while Stripe was being read.
// A run is a row in cm__reconcile_runs with status `running`, the cursor and a lease. A second call while the lease holds does nothing; a call after it
// lapsed carries on from the cursor. The same difference seen twice is one finding, so a run repeated over the same data changes nothing.
//
// Stripe is read through the port only. Reads are paced, a rate-limit answer is waited out, and a list is never read past MAX_LIST objects.
import { randomUUIDv7 } from "node:crypto";
import type Stripe from "stripe";
import { and, asc, eq, exists, gt, gte, inArray, isNotNull, isNull, like, lte, or, sql } from "drizzle-orm";
import { taggedFor } from "../checkout/environment.ts";
import type { EnvironmentTag } from "../checkout/environment.ts";
import { chargeIsOurs } from "../checkout/orders.ts";
import { reconcile } from "../checkout/reconcile.ts";
import type { Difference, OrderRecord, StripeChargeRecord, StripeDisputeRecord, StripeInvoiceRecord, StripeRefundRecord, StripeSessionRecord } from "../checkout/reconcile.ts";
import { loadOrderRecords } from "../checkout/reconcile-run.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort, TaxTransactionRecord } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { checkouts, orderEdits, orders, paymentTransactions, reconcileFindings, reconcileRuns, refundLines, refunds } from "../db/schema.ts";
import type { ReconcileCursor } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { compareTax, taxIdsOf } from "./tax.ts";
import type { TaxLegs } from "./tax.ts";
import { countOpen, recordFindings, resolveUnseen, syncFlags } from "./store.ts";
import type { Seen } from "./store.ts";

/** Two days back, so a day the cron did not run, or an order placed just before midnight, is still compared. */
export const WINDOW_HOURS = 48;
export const RECONCILE_BUDGET_MS = 50_000;
/** A session lives at most 24 hours before it is paid, so it can predate its order by that much. */
const LOOKBACK_SECONDS = 24 * 3600;
const PAGE = 100;
const BATCH = 20;
/** Orders read from Stripe at the same time. Stripe allows 25 reads a second in test mode and 100 live; four orders at once, then a pause, stays well under both. */
const CONCURRENT = 4;
/** The most objects read from one Stripe list. A list longer than this is not a day's work for one order or one page. */
const MAX_LIST = 500;
const LEASE_MS = 5 * 60_000;
const KEPT_DIFFERENCES = 50;
/** The most orders the refunds and disputes of a window may hand the orders phase. Past it the rest are named in the log, not read (a window with that many refunded orders is not a normal one). */
const MAX_DISCOVERED = 2000;
/**
 * A run still `running` this long after it began is given up and a new one covers today (the window overlaps). A run is carried on by every call until it
 * finishes, so this is a bound on a run that is not getting anywhere, not a day's deadline: the production cron calls hourly, a call reads what its budget allows,
 * and a shop with more orders in its window than one call reads needs several calls. The window is two days and the sessions look back one more.
 */
export const STALE_RUN_HOURS = 72;
/** A run whose cursor is where it was at the last STALL_LIMIT calls that took it is not getting anywhere (a call that dies in the same place, for example): it is closed as failed. */
const STALL_LIMIT = 3;

export type RunOptions = {
  orgId: string;
  stripe: StripePort;
  tag: EnvironmentTag;
  /** The end of the window. A resumed run keeps the window it began with. */
  now?: Date;
  startedBy?: "cron" | "owner";
  windowHours?: number;
  /** How long one call may work before it stops with the run unfinished. Default 50 seconds, inside a serverless function's limit. */
  maxMs?: number;
  /** Absolute deadline shared by the hourly scheduler, in the same units as the clock. */
  deadline?: number;
  /** The wait after each group of CONCURRENT orders is read. Default 60 ms. An order costs four Stripe reads or more, one after the other, so a call reads perhaps 50 to 200 orders in its budget. */
  paceMs?: number;
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
};

export type RunResult = {
  runId: string | null;
  /** `complete`: finished. `running`: stopped at the time budget, to be carried on by the next call. `failed`: ended without finishing. `busy`: another call holds the run. */
  status: "complete" | "running" | "failed" | "busy";
  /** Findings first seen by this call, findings it resolved, and findings open for the shop when it stopped. */
  opened: number;
  resolved: number;
  open: number;
  /** Orders read from Stripe by this call, and the ones whose Stripe read failed. */
  orders: number;
  failedOrders: number;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

type Ctx = RunOptions & { runId: string; since: number; until: number; sinceAt: Date; untilAt: Date; now: Date; sleep: (ms: number) => Promise<void> };

const isRateLimited = (error: unknown) => (error as { statusCode?: number })?.statusCode === 429 || (error as { type?: string })?.type === "StripeRateLimitError";
const isMissing = (error: unknown) => (error as { code?: string })?.code === "resource_missing";

/** A Stripe read that waits out a rate limit (1 s, 2 s, 4 s) and gives up after three waits. */
async function polite<T>(ctx: Ctx, read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); } catch (error) {
      if (!isRateLimited(error) || attempt >= 3) throw error;
      await ctx.sleep(1000 * 2 ** attempt);
    }
  }
}

/** At most `max` objects of a Stripe list, read through the port's iterator (the SDK's pages are fetched as the loop needs them). */
async function take<T>(ctx: Ctx, list: () => AsyncIterable<T>, max = MAX_LIST): Promise<T[]> {
  return polite(ctx, async () => {
    const out: T[] = [];
    for await (const item of list()) { out.push(item); if (out.length >= max) break; }
    return out;
  });
}

const intentOf = (c: { payment_intent?: string | { id: string } | null }) => (typeof c.payment_intent === "string" ? c.payment_intent : (c.payment_intent?.id ?? null));

function sessionRecord(s: Stripe.Checkout.Session | Partial<Stripe.Checkout.Session> & { id: string }, inWindow: boolean): StripeSessionRecord {
  return { id: s.id, inWindow, status: s.status ?? null, paymentStatus: s.payment_status ?? "unpaid", amountTotal: s.amount_total ?? 0, currency: s.currency ?? "", paymentIntent: typeof s.payment_intent === "string" ? s.payment_intent : null, orderEditId: s.metadata?.order_edit_id ?? null };
}

// ---- the run row ---------------------------------------------------------------------------------------

type Row = typeof reconcileRuns.$inferSelect;

/** Takes the shop's running run (when its lease lapsed) or starts one. Null: another call holds it. */
async function acquire(db: Db, o: RunOptions, now: Date, clock: () => number): Promise<Row | null> {
  const lease = new Date(clock() + LEASE_MS);
  const [running] = await db.select().from(reconcileRuns).where(and(eq(reconcileRuns.orgId, o.orgId), eq(reconcileRuns.status, "running"))).limit(1);
  if (o.deadline !== undefined && clock() >= o.deadline) return null;
  if (running) {
    if (running.leasedUntil && running.leasedUntil.getTime() > clock()) return null;
    // A run is carried on from its cursor until it finishes. It is given up only when it is old (STALE_RUN_HOURS) or when its cursor has not moved over the last
    // STALL_LIMIT calls that took it: `mark` is where the cursor was when the previous call took the run.
    const cursor = running.cursor;
    const stalled = !!cursor && cursor.mark?.phase === cursor.phase && cursor.mark.after === cursor.after;
    const stalls = stalled ? (cursor.stalls ?? 0) + 1 : 0;
    const stale = now.getTime() - running.ranAt.getTime() > STALE_RUN_HOURS * 3600_000 || stalls >= STALL_LIMIT;
    const carried = cursor ? { ...cursor, mark: { phase: cursor.phase, after: cursor.after }, stalls } : cursor;
    // Compare-and-set on the lease, so two calls that read the same lapsed lease cannot both take it. What a given-up run found stays.
    const [taken] = await db.update(reconcileRuns).set(stale ? { status: "failed", finishedAt: now, leasedUntil: null } : { leasedUntil: lease, cursor: carried }).where(and(eq(reconcileRuns.orgId, o.orgId), eq(reconcileRuns.id, running.id),
      running.leasedUntil ? eq(reconcileRuns.leasedUntil, running.leasedUntil) : isNull(reconcileRuns.leasedUntil))).returning();
    if (!taken) return null;
    if (!stale) return taken;
    if (o.deadline !== undefined && clock() >= o.deadline) return null;
  }
  const sinceAt = new Date(now.getTime() - (o.windowHours ?? WINDOW_HOURS) * 3600_000);
  const cursor: ReconcileCursor = { phase: "sessions", after: null, fails: 0, counted: { sessions: 0, charges: 0, orders: 0 } };
  try {
    const [created] = await db.insert(reconcileRuns).values({
      orgId: o.orgId, id: randomUUIDv7(), ranAt: now, sinceAt, untilAt: now, environment: o.tag.env,
      sessions: 0, charges: 0, orders: 0, differenceCount: 0, differences: [], status: "running", cursor, leasedUntil: lease, startedBy: o.startedBy ?? "cron",
    }).returning();
    return created ?? null;
  } catch (error) {
    // The unique index of running runs: another call started one a moment ago.
    if ((error as { code?: string; cause?: { code?: string } })?.code === "23505" || (error as { cause?: { code?: string } })?.cause?.code === "23505") return null;
    throw error;
  }
}

// ---- the phases ----------------------------------------------------------------------------------------

/** The orders Stripe's sessions and charges point at: by session id, by payment intent, and by an order edit's payment intent. */
async function ordersForStripe(db: Db, orgId: string, sessionIds: string[], intentIds: string[]): Promise<(typeof orders.$inferSelect)[]> {
  const edits = intentIds.length ? await db.select({ orderId: paymentTransactions.orderId }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId),
    inArray(paymentTransactions.providerPaymentId, intentIds), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"))) : [];
  const editedIds = [...new Set(edits.map((t) => t.orderId))];
  if (!sessionIds.length && !intentIds.length) return [];
  return db.select().from(orders).where(and(eq(orders.orgId, orgId), or(
    sessionIds.length ? inArray(orders.stripeCheckoutSessionId, sessionIds) : undefined,
    intentIds.length ? inArray(orders.stripePaymentIntentId, intentIds) : undefined,
    editedIds.length ? inArray(orders.id, editedIds) : undefined,
  )));
}

type Outcome = { seen: Seen[]; examinedRefs: string[]; differences: Difference[] };

/** The paid sessions of one page that no order has. */
async function sessionsPage(db: Db, c: Ctx, after: string | null): Promise<{ last: string | null; full: boolean; counted: number; out: Outcome; orphanIntents: string[] }> {
  const items = await take(c, () => c.stripe.listSessions({ created: { gte: c.since - LOOKBACK_SECONDS, lte: c.until }, limit: PAGE, ...(after ? { starting_after: after } : {}) }, STRIPE_CLIENT_CALL), PAGE);
  const records: StripeSessionRecord[] = [];
  for (const s of items) {
    if (s.metadata?.org_id !== c.orgId || !taggedFor(s.metadata, c.tag.env, c.tag.host)) continue;
    records.push(sessionRecord(s, s.created >= c.since));
  }
  const rows = await ordersForStripe(db, c.orgId, records.map((r) => r.id), records.flatMap((r) => (r.paymentIntent ? [r.paymentIntent] : [])));
  const unowned = reconcile({ sessions: records, charges: [], orders: await loadOrderRecords(db, c.orgId, rows, () => false) }).filter((d) => d.finding?.kind === "payment_without_order");
  // A payment Stripe has already paid back in full holds no money: the shopper has it again, and no order is owed. It is not a difference to keep open.
  const found: Difference[] = [];
  const orphanIntents: string[] = [];
  for (const d of unowned) {
    const intent = records.find((r) => r.id === d.finding!.subjectRef)?.paymentIntent;
    const paid = intent ? (await take(c, () => c.stripe.listCharges({ payment_intent: intent, limit: PAGE }, STRIPE_CLIENT_CALL))).filter((ch) => ch.status === "succeeded") : [];
    if (paid.length && paid.every((ch) => ch.amount_refunded >= ch.amount_captured)) continue;
    found.push(d);
    if (intent) orphanIntents.push(intent);
  }
  return {
    last: items.at(-1)?.id ?? after, full: items.length >= PAGE, counted: records.length, orphanIntents,
    out: { seen: found.map((d) => ({ orderId: null, figures: d.finding! })), examinedRefs: records.filter((r) => r.status === "complete").map((r) => r.id), differences: found },
  };
}

/** The succeeded charges of one page that no order has, except the ones of a payment already listed as an orphan session (`listedIntents`): one unpaired payment is one finding. */
async function chargesPage(db: Db, c: Ctx, after: string | null, listedIntents: ReadonlySet<string>): Promise<{ last: string | null; full: boolean; counted: number; out: Outcome; orphanIntents: string[] }> {
  const items = await take(c, () => c.stripe.listCharges({ created: { gte: c.since - LOOKBACK_SECONDS, lte: c.until }, limit: PAGE, ...(after ? { starting_after: after } : {}) }, STRIPE_CLIENT_CALL), PAGE);
  const ours: Stripe.Charge[] = [];
  for (const ch of items) {
    if (ch.status !== "succeeded") continue;
    const named = ch.metadata?.org_id;
    if (named ? named !== c.orgId || !taggedFor(ch.metadata, c.tag.env, c.tag.host) : !(await chargeIsOurs(db, c.orgId, ch))) continue;
    ours.push(ch);
  }
  // A charge paid back in full holds no money, so an order is not owed for it.
  const records: StripeChargeRecord[] = ours.filter((ch) => ch.amount_refunded < ch.amount_captured && !listedIntents.has(intentOf(ch) ?? "")).map((ch) => ({ id: ch.id, inWindow: ch.created >= c.since, paymentIntent: intentOf(ch), amount: ch.amount, amountCaptured: ch.amount_captured, amountRefunded: ch.amount_refunded, currency: ch.currency }));
  const rows = await ordersForStripe(db, c.orgId, [], records.flatMap((r) => (r.paymentIntent ? [r.paymentIntent] : [])));
  const found = reconcile({ sessions: [], charges: records, orders: await loadOrderRecords(db, c.orgId, rows, () => false) }).filter((d) => d.finding?.kind === "payment_without_order");
  return {
    last: items.at(-1)?.id ?? after, full: items.length >= PAGE, counted: records.length, orphanIntents: [],
    out: { seen: found.map((d) => ({ orderId: null, figures: d.finding! })), examinedRefs: ours.map((ch) => ch.id), differences: found },
  };
}

/**
 * One page of the window's refunds or disputes, as the orders they belong to. A refund or dispute names its payment intent (and its charge): the order that owns
 * the intent, its edit's payment intent or the charge. One that no order here owns is not an order's difference (an orphan payment is the charges phase's).
 */
async function discoveryPage(db: Db, c: Ctx, phase: "refunds" | "disputes", after: string | null): Promise<{ last: string | null; full: boolean; orderIds: string[] }> {
  const params = { created: { gte: c.since, lte: c.until }, limit: PAGE, ...(after ? { starting_after: after } : {}) };
  const items: { id: string; payment_intent?: string | { id: string } | null; charge?: string | { id: string } | null }[] = phase === "refunds"
    ? await take(c, () => c.stripe.listRefunds(params, STRIPE_CLIENT_CALL), PAGE)
    : await take(c, () => c.stripe.listDisputes(params, STRIPE_CLIENT_CALL), PAGE);
  const idOf = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? null));
  const intents = [...new Set(items.flatMap((i) => idOf(i.payment_intent) ?? []))];
  const chargeIds = [...new Set(items.flatMap((i) => idOf(i.charge) ?? []))];
  const edits = intents.length ? await db.select({ orderId: paymentTransactions.orderId }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, c.orgId),
    inArray(paymentTransactions.providerPaymentId, intents), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"))) : [];
  const owned = intents.length || chargeIds.length ? await db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, c.orgId), or(
    intents.length ? inArray(orders.stripePaymentIntentId, intents) : undefined,
    chargeIds.length ? inArray(orders.stripeChargeId, chargeIds) : undefined,
  ))) : [];
  return { last: items.at(-1)?.id ?? after, full: items.length >= PAGE, orderIds: [...new Set([...owned.map((o) => o.id), ...edits.map((e) => e.orderId)])] };
}

type OrderRow = typeof orders.$inferSelect;

/** An order Stripe was asked to be paid for: a checkout session, or an invoice. Any other order can still have taken a Stripe payment (an order edit's). */
const hasStripeCheckout = (row: Pick<OrderRow, "stripeCheckoutSessionId">) => row.stripeCheckoutSessionId?.startsWith("cs_") || row.stripeCheckoutSessionId?.startsWith("invoice:");

/** What Stripe holds for one order, as the comparison reads it. */
type StripeSide = { session: StripeSessionRecord | null; automaticTax: { enabled: boolean; amountTax: bigint }; charges: StripeChargeRecord[]; disputes: StripeDisputeRecord[]; invoice: StripeInvoiceRecord | null; tax: Map<string, TaxTransactionRecord | null> };

async function readOrder(db: Db, c: Ctx, row: OrderRow, record: OrderRecord, legs: Omit<TaxLegs, "session">): Promise<StripeSide> {
  const side: StripeSide = { session: null, automaticTax: { enabled: false, amountTax: 0n }, charges: [], disputes: [], invoice: null, tax: new Map() };
  if (record.invoiceId && row.stripeCheckoutSessionId === `invoice:${record.invoiceId}`) {
    try {
      const invoice = await polite(c, () => c.stripe.retrieveInvoice(record.invoiceId!, STRIPE_CLIENT_CALL));
      side.invoice = { id: invoice.id, status: invoice.status, amountPaid: invoice.amount_paid, currency: invoice.currency };
    } catch (error) { if (!isMissing(error)) throw error; }
  } else if (row.stripeCheckoutSessionId?.startsWith("cs_")) {
    try {
      const s = await polite(c, () => c.stripe.retrieveSession(row.stripeCheckoutSessionId!, STRIPE_CLIENT_CALL));
      side.session = sessionRecord(s, true);
      side.automaticTax = { enabled: s.automatic_tax?.enabled === true, amountTax: BigInt(s.total_details?.amount_tax ?? 0) };
    } catch (error) { if (!isMissing(error)) throw error; }
  }
  // The order's own payment intent and the ones its edits were paid with.
  const intents = [...new Set([row.stripePaymentIntentId, ...(record.editPayments ?? []).map((e) => e.paymentIntent)].filter((i): i is string => !!i))];
  for (const intent of intents) {
    for (const ch of await take(c, () => c.stripe.listCharges({ payment_intent: intent, limit: PAGE }, STRIPE_CLIENT_CALL))) {
      if (ch.status !== "succeeded") continue;
      const list: StripeRefundRecord[] = (await take(c, () => c.stripe.listRefunds({ charge: ch.id, limit: PAGE }, STRIPE_CLIENT_CALL))).map((r) => ({ id: r.id, amount: r.amount, status: r.status }));
      side.charges.push({ id: ch.id, inWindow: true, paymentIntent: intentOf(ch) ?? intent, amount: ch.amount, amountCaptured: ch.amount_captured, amountRefunded: ch.amount_refunded, currency: ch.currency, refunds: list });
    }
    for (const d of await take(c, () => c.stripe.listDisputes({ payment_intent: intent, limit: PAGE }, STRIPE_CLIENT_CALL))) side.disputes.push({ id: d.id, paymentIntent: intent, amount: d.amount, status: d.status });
  }
  const ids = taxIdsOf({ ...legs, session: null });
  for (const id of ids) side.tax.set(id, await polite(c, () => c.stripe.retrieveTaxTransaction(id, STRIPE_CLIENT_CALL)));
  return side;
}

/**
 * The orders a run reads, after the id `after`: placed or changed in the window, found by the window's refunds and disputes (`found`), or holding an open
 * finding. Only orders Stripe can hold a payment for: a checkout session or invoice, or a succeeded Stripe sale (an order edit's payment).
 */
async function nextOrders(db: Db, c: Ctx, after: string | null, found: readonly string[]): Promise<OrderRow[]> {
  // The window's own instants, not their whole seconds: an order placed in the second the run started is in it.
  const start = c.sinceAt;
  const end = c.untilAt;
  // The ids to read are one subquery of three index reads (placed in the window, changed in the window, holding an open finding), not a list built in memory:
  // an IN-list of every open order, redone for every batch, grows with the shop (LESSONS 11).
  const placed = db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, c.orgId), gte(orders.placedAt, start), lte(orders.placedAt, end)));
  const changed = db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, c.orgId), gte(orders.updatedAt, start), lte(orders.updatedAt, end)));
  const held = db.select({ id: sql<string>`${reconcileFindings.orderId}` }).from(reconcileFindings)
    .where(and(eq(reconcileFindings.orgId, c.orgId), isNull(reconcileFindings.resolvedAt), isNotNull(reconcileFindings.orderId)));
  const stripeSale = db.select({ one: sql`1` }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orders.orgId), eq(paymentTransactions.orderId, orders.id),
    eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"), like(paymentTransactions.providerPaymentId, "pi\\_%")));
  return db.select().from(orders).where(and(
    eq(orders.orgId, c.orgId), after ? gt(orders.id, after) : undefined,
    or(like(orders.stripeCheckoutSessionId, "cs\\_%"), like(orders.stripeCheckoutSessionId, "invoice:%"), exists(stripeSale)),
    or(sql`${orders.id} in (${placed.union(changed).union(held)})`, found.length ? inArray(orders.id, [...found]) : undefined),
  )).orderBy(asc(orders.id)).limit(BATCH);
}

/** What Commerce holds for a batch of orders, read at one moment: the comparison's records, and what the tax comparison reads. */
type CommerceSide = { records: OrderRecord[]; legs: Map<string, Omit<TaxLegs, "session">> };

async function readCommerce(db: Db, c: Ctx, rows: OrderRow[]): Promise<CommerceSide> {
  const records = await loadOrderRecords(db, c.orgId, rows, () => true);
  for (const [i, row] of rows.entries()) records[i]!.noCheckout = !hasStripeCheckout(row);
  const ids = rows.map((r) => r.id);
  const checkoutIds = rows.flatMap((r) => (r.checkoutId ? [r.checkoutId] : []));
  const checkoutRows = checkoutIds.length ? await db.select({ id: checkouts.id, taxMode: checkouts.taxMode, taxCalculationId: checkouts.taxCalculationId, taxTransactionId: checkouts.taxTransactionId })
    .from(checkouts).where(and(eq(checkouts.orgId, c.orgId), inArray(checkouts.id, checkoutIds))) : [];
  const refundRows = await db.select().from(refunds).where(and(eq(refunds.orgId, c.orgId), inArray(refunds.orderId, ids)));
  const edited = new Set((await db.select({ orderId: orderEdits.orderId }).from(orderEdits).where(and(eq(orderEdits.orgId, c.orgId), inArray(orderEdits.orderId, ids)))).map((e) => e.orderId));
  // A refund of order lines, or an order that was refunded to a gift card as well, is not a flat refund: its Stripe Tax reversal is not the refund's amount (src/reconcile/tax.ts).
  const lined = new Set((await db.select({ refundId: refundLines.refundId }).from(refundLines).where(and(eq(refundLines.orgId, c.orgId), inArray(refundLines.orderId, ids)))).map((l) => l.refundId));
  const mixed = new Set(refundRows.filter((r) => r.giftTransactionId).map((r) => r.orderId));
  const legs = new Map<string, Omit<TaxLegs, "session">>();
  for (const row of rows) {
    const checkout = checkoutRows.find((x) => x.id === row.checkoutId);
    legs.set(row.id, {
      order: { number: row.number, currency: row.currency, taxMinor: row.taxMinor, capturedMinor: row.capturedMinor, edited: edited.has(row.id) },
      checkout: checkout ? { taxMode: checkout.taxMode, taxCalculationId: checkout.taxCalculationId, taxTransactionId: checkout.taxTransactionId } : null,
      refunds: refundRows.filter((r) => r.orderId === row.id && !r.giftTransactionId).map((r) => ({
        id: r.id, stripeRefundId: r.stripeRefundId, amountMinor: r.amountMinor, status: r.status, taxReversalId: r.taxReversalId, taxCorrectionId: r.taxCorrectionId, createdAt: r.createdAt,
        flat: !lined.has(r.id) && !mixed.has(row.id),
      })),
    });
  }
  return { records, legs };
}

/** The differences of the orders `rows`, found by comparing what Stripe held (`sides`) with what Commerce holds (`commerce`), by order. */
function compareOrders(c: Ctx, rows: OrderRow[], commerce: CommerceSide, sides: ReadonlyMap<string, StripeSide>): Map<string, Difference[]> {
  const readable = rows.filter((r) => sides.has(r.id));
  const differences = reconcile({
    sessions: readable.flatMap((r) => (sides.get(r.id)!.session ? [sides.get(r.id)!.session!] : [])),
    charges: readable.flatMap((r) => sides.get(r.id)!.charges),
    invoices: readable.flatMap((r) => (sides.get(r.id)!.invoice ? [sides.get(r.id)!.invoice!] : [])),
    disputes: readable.flatMap((r) => sides.get(r.id)!.disputes),
    orders: commerce.records.filter((_, i) => sides.has(rows[i]!.id)),
  });
  const byNumber = new Map(rows.map((r) => [r.number, r.id]));
  const byOrder = new Map<string, Difference[]>();
  const add = (orderId: string, d: Difference) => { if (d.finding) byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), d]); };
  for (const d of differences) if (d.finding?.orderNumber !== undefined) { const id = byNumber.get(d.finding.orderNumber); if (id) add(id, d); }
  for (const row of readable) {
    const side = sides.get(row.id)!;
    const l = commerce.legs.get(row.id)!;
    for (const d of compareTax({ ...l, session: side.session && side.automaticTax.enabled ? { id: side.session.id, automaticTax: true, amountTax: side.automaticTax.amountTax } : null }, side.tax, c.now)) add(row.id, d);
  }
  return byOrder;
}

async function ordersBatch(db: Db, c: Ctx, rows: OrderRow[]): Promise<{ out: Outcome & { byOrder: Map<string, Seen[]> }; examined: string[]; failed: number }> {
  const commerce = await readCommerce(db, c, rows);
  const sides = new Map<string, StripeSide>();
  const examined: string[] = [];
  let failed = 0;
  const readOne = async (row: OrderRow, i: number) => {
    try {
      sides.set(row.id, await readOrder(db, c, row, commerce.records[i]!, commerce.legs.get(row.id)!));
      examined.push(row.id);
    } catch (error) {
      // An order whose Stripe read failed is not compared, so what it holds open stays open: the run said nothing about it.
      failed++;
      logger.error("reconcile.order_unreadable", error, { orgId: c.orgId, orderNumber: row.number });
    }
  };
  for (let from = 0; from < rows.length; from += CONCURRENT) {
    await Promise.all(rows.slice(from, from + CONCURRENT).map((row, k) => readOne(row, from + k)));
    await c.sleep(c.paceMs ?? 60);
  }

  const found = compareOrders(c, rows, commerce, sides);
  // Commerce was read before Stripe was, and Stripe was read slowly: a webhook may have booked what Stripe holds in between, which would be a difference that is
  // not one. An order with a difference is read from Commerce once more, and kept only if the difference is still there.
  const doubted = rows.filter((r) => found.has(r.id));
  if (doubted.length) {
    const fresh = await db.select().from(orders).where(and(eq(orders.orgId, c.orgId), inArray(orders.id, doubted.map((r) => r.id))));
    const freshRows = doubted.flatMap((r) => fresh.find((f) => f.id === r.id) ?? []);
    const again = compareOrders(c, freshRows, await readCommerce(db, c, freshRows), sides);
    for (const r of doubted) { if (again.has(r.id)) found.set(r.id, again.get(r.id)!); else found.delete(r.id); }
  }

  const differences: Difference[] = [];
  const byOrder = new Map<string, Seen[]>();
  const seen: Seen[] = [];
  for (const row of rows) {
    for (const d of found.get(row.id) ?? []) {
      const s = { orderId: row.id, figures: d.finding! };
      seen.push(s);
      byOrder.set(row.id, [...(byOrder.get(row.id) ?? []), s]);
      differences.push(d);
    }
  }
  return { out: { seen, examinedRefs: [], differences, byOrder }, examined, failed };
}

// ---- the run -------------------------------------------------------------------------------------------

export async function runReconcile(db: Db, o: RunOptions): Promise<RunResult> {
  const now = o.now ?? new Date();
  const clock = o.clock ?? Date.now;
  const started = clock();
  const budget = o.maxMs ?? RECONCILE_BUDGET_MS;
  const expired = () => o.deadline === undefined ? clock() - started > budget : clock() >= o.deadline;
  const row = await acquire(db, o, now, clock);
  if (!row) return { runId: null, status: "busy", opened: 0, resolved: 0, open: await countOpen(db, o.orgId), orders: 0, failedOrders: 0 };
  const c: Ctx = { ...o, runId: row.id, since: Math.floor(row.sinceAt.getTime() / 1000), until: Math.floor(row.untilAt.getTime() / 1000), sinceAt: row.sinceAt, untilAt: row.untilAt, now, sleep: o.sleep ?? realSleep };
  const cursor: ReconcileCursor = structuredClone(row.cursor ?? { phase: "sessions", after: null, fails: 0, counted: { sessions: 0, charges: 0, orders: 0 } });
  const kept: Row["differences"] = [...row.differences];
  const result: RunResult = { runId: row.id, status: "running", opened: 0, resolved: 0, open: 0, orders: 0, failedOrders: 0 };
  /** Saves where the run is. `release`: the call is stopping on purpose, so the next call may carry on at once; otherwise the lease is renewed. */
  const checkpoint = async (release = false) => db.update(reconcileRuns).set({
    cursor, leasedUntil: release ? null : new Date(clock() + LEASE_MS), sessions: cursor.counted.sessions, charges: cursor.counted.charges, orders: cursor.counted.orders,
    differences: kept, differenceCount: await countOpen(db, c.orgId),
  }).where(and(eq(reconcileRuns.orgId, c.orgId), eq(reconcileRuns.id, c.runId)));
  const apply = async (out: Outcome, scope: { orderIds?: string[]; subjectRefs?: string[] }) => {
    const recorded = await recordFindings(db, c.orgId, c.runId, c.now, out.seen);
    const resolved = await resolveUnseen(db, c.orgId, c.runId, new Date(), scope);
    const flagged = [...new Set([...out.seen.flatMap((s) => (s.orderId ? [s.orderId] : [])), ...resolved.orderIds, ...(scope.orderIds ?? [])])];
    await syncFlags(db, c.orgId, flagged);
    result.opened += recorded.opened;
    result.resolved += resolved.resolved;
    for (const d of out.differences) logger.error("ops.reconcile.difference", new Error(`${d.kind}: ${d.detail}`), { orgId: c.orgId, kind: d.kind, ref: d.ref });
    for (const d of out.differences) if (kept.length < KEPT_DIFFERENCES && !kept.some((k) => k.kind === d.kind && k.ref === d.ref)) kept.push({ kind: d.kind, ref: d.ref, detail: d.detail });
  };

  try {
    for (;;) {
      if (expired()) { await checkpoint(true); result.open = await countOpen(db, c.orgId); return result; }
      if (cursor.phase === "sessions" || cursor.phase === "charges") {
        const sessionsHere = cursor.phase === "sessions";
        const page = sessionsHere ? await sessionsPage(db, c, cursor.after) : await chargesPage(db, c, cursor.after, new Set(cursor.orphanIntents));
        if (sessionsHere) cursor.orphanIntents = [...new Set([...(cursor.orphanIntents ?? []), ...page.orphanIntents])].slice(-MAX_LIST);
        await apply(page.out, { subjectRefs: page.out.examinedRefs });
        cursor.counted[cursor.phase] += page.counted;
        cursor.after = page.last;
        if (!page.full) { cursor.phase = cursor.phase === "sessions" ? "charges" : "refunds"; cursor.after = null; }
      } else if (cursor.phase === "refunds" || cursor.phase === "disputes") {
        const page = await discoveryPage(db, c, cursor.phase, cursor.after);
        const found = new Set([...(cursor.discovered ?? []), ...page.orderIds]);
        if (found.size > MAX_DISCOVERED) logger.error("reconcile.discovery_truncated", new Error(`${found.size} orders had a refund or dispute in the window`), { orgId: c.orgId, kept: MAX_DISCOVERED });
        cursor.discovered = [...found].slice(0, MAX_DISCOVERED);
        cursor.after = page.last;
        if (!page.full) { cursor.phase = cursor.phase === "refunds" ? "disputes" : "orders"; cursor.after = null; }
      } else {
        const rows = await nextOrders(db, c, cursor.after, cursor.discovered ?? []);
        if (!rows.length) break;
        const batch = await ordersBatch(db, c, rows);
        // Resolution is scoped to the orders that were read in full: a failed read leaves that order's findings as they were.
        await apply(batch.out, { orderIds: batch.examined });
        cursor.counted.orders += batch.examined.length;
        cursor.fails += batch.failed;
        result.orders += batch.examined.length;
        result.failedOrders += batch.failed;
        cursor.after = rows.at(-1)!.id;
        if (rows.length < BATCH) break;
      }
      await checkpoint();
    }
    // The last sweep: a Stripe record no order owned that an order now owns, but that has left the window, is read by neither page loop.
    await resolveOrphansWithOrders(db, c);
    const failed = cursor.fails > 0;
    cursor.phase = "orders";
    await db.update(reconcileRuns).set({
      cursor, status: failed ? "failed" : "complete", finishedAt: new Date(), leasedUntil: null, sessions: cursor.counted.sessions, charges: cursor.counted.charges, orders: cursor.counted.orders,
      differences: kept, differenceCount: await countOpen(db, c.orgId),
    }).where(and(eq(reconcileRuns.orgId, c.orgId), eq(reconcileRuns.id, c.runId)));
    result.status = failed ? "failed" : "complete";
  } catch (error) {
    await db.update(reconcileRuns).set({ cursor, status: "failed", finishedAt: new Date(), leasedUntil: null, differences: kept }).where(and(eq(reconcileRuns.orgId, c.orgId), eq(reconcileRuns.id, c.runId)));
    result.open = await countOpen(db, c.orgId);
    throw error;
  }
  result.open = await countOpen(db, c.orgId);
  return result;
}

/**
 * An open "payment without an order" finding whose payment an order has now is resolved, however old it is: the order holds its session or its charge, or its
 * payment intent (as its own, or as an order edit's payment booked in cm__payment_transactions, which names the payment intent and sometimes the session).
 * One statement, no list of ids read first.
 */
async function resolveOrphansWithOrders(db: Db, c: Ctx): Promise<void> {
  const owned = db.select({ one: sql`1` }).from(orders).where(and(eq(orders.orgId, reconcileFindings.orgId),
    or(eq(orders.stripeCheckoutSessionId, reconcileFindings.subjectRef), eq(orders.stripeChargeId, reconcileFindings.subjectRef), eq(orders.stripePaymentIntentId, reconcileFindings.paymentIntent))));
  const booked = db.select({ one: sql`1` }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, reconcileFindings.orgId), eq(paymentTransactions.kind, "sale"),
    eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"),
    or(eq(paymentTransactions.providerPaymentId, reconcileFindings.paymentIntent), eq(paymentTransactions.providerPaymentId, reconcileFindings.subjectRef), eq(paymentTransactions.stripeSessionId, reconcileFindings.subjectRef))));
  await db.update(reconcileFindings).set({ resolvedAt: new Date() }).where(and(eq(reconcileFindings.orgId, c.orgId), isNull(reconcileFindings.resolvedAt),
    isNull(reconcileFindings.orderId), or(like(reconcileFindings.subjectRef, "cs\\_%"), like(reconcileFindings.subjectRef, "ch\\_%")), or(exists(owned), exists(booked))));
}
