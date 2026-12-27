// Subscription contracts: Archway's record of a Stripe subscription, what changes it from Stripe's side (webhooks.ts) and what changes it from ours
// (cancel, pause, resume, skip: governed actions, run by the executors in executors.ts).
//
// The order of work for a change we make is Stripe first, then the database: the Stripe call is made outside any transaction (as everywhere in
// Commerce, except that a pause, a resume, an Admin status update or a new next billing date holds the contract's row across it) and carries the governance request id as its
// idempotency key, so a retry of the same request makes the same change once. The contract row then follows in one transaction with its outbox event. When Stripe's own
// event arrives after that it finds the contract already in the state it reports, and changes nothing.
import { createHash } from "node:crypto";
import { and, desc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { UserError, WriteError } from "../admin/input.ts";
import { queueContentEvent } from "../content/common.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { requireMitMethod } from "./mit-consent.ts";
import { requireOwner, requireShopApp } from "./ownership.ts";
import { canonicalJson } from "../governance/canonical.ts";
import * as cm from "../db/schema.ts";
import type { IntervalUnit } from "../db/schema.ts";
import { gid } from "../format.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { CallOptions, StripePort } from "../checkout/stripe.ts";

export type ContractRow = typeof cm.subscriptionContracts.$inferSelect;

export function stripeBillingId(c: ContractRow): string {
  if (c.billingEngine !== "stripe_billing" || !c.stripeSubscriptionId) throw new WriteError(409, "This contract is not billed by Stripe");
  return c.stripeSubscriptionId;
}

/** Draft previews, contract reads and renewals all inherit the checkout details until overridden. */
export function contractShipping(c: ContractRow, origin?: Pick<typeof cm.orders.$inferSelect, "shippingMethod" | "shippingAddress"> | null) {
  const method = origin?.shippingMethod as { title?: string; kind?: string; rateId?: string } | null | undefined;
  return {
    address: c.deliveryMethod?.address ?? origin?.shippingAddress ?? null,
    title: c.deliveryMethod?.title ?? method?.title ?? null,
    originMethod: method,
  };
}

export type ContractAction = "cancel" | "pause" | "resume" | "skip" | "fail";

export function addInterval(from: Date, unit: IntervalUnit, count: number): Date {
  const d = new Date(from.getTime());
  if (unit === "DAY") d.setUTCDate(d.getUTCDate() + count);
  else if (unit === "WEEK") d.setUTCDate(d.getUTCDate() + 7 * count);
  else {
    // A month or a year after the 31st is the last day of that month, as Stripe's billing anchors work.
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + (unit === "MONTH" ? count : 12 * count));
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return d;
}

export async function readContracts(db: Queryable, orgId: string, only: { customerId?: string; originOrderId?: string; id?: string; legacyId?: bigint; limit?: number } = {}): Promise<ContractRow[]> {
  const t = cm.subscriptionContracts;
  const query = db.select().from(t).where(and(
    eq(t.orgId, orgId),
    only.customerId ? eq(t.customerId, only.customerId) : undefined,
    only.originOrderId ? eq(t.originOrderId, only.originOrderId) : undefined,
    only.id ? eq(t.id, only.id) : undefined,
    only.legacyId !== undefined ? eq(t.legacyId, only.legacyId) : undefined,
  )).orderBy(desc(t.legacyId));
  return only.limit !== undefined ? query.limit(only.limit) : query;
}

const contractPayload = (c: ContractRow) => ({
  id: Number(c.legacyId), admin_graphql_api_id: gid("SubscriptionContract", c.legacyId), status: c.status.toUpperCase(), customer_id: c.customerId, currency: c.currency,
  origin_order_id: c.originOrderId, next_billing_date: c.nextBillingAt?.toISOString() ?? null, last_payment_status: c.lastPaymentStatus?.toUpperCase() ?? null,
  billing_policy: { interval: c.billingInterval, interval_count: c.billingIntervalCount }, delivery_policy: { interval: c.deliveryInterval, interval_count: c.deliveryIntervalCount },
  lines: c.lines.map((l) => ({ variant_id: l.variantId, title: l.productTitle, quantity: l.quantity, price: l.unitMinor, selling_plan_id: l.sellingPlanId })),
  updated_at: c.updatedAt.toISOString(),
});
export const queueContractEvent = (tx: Tx, orgId: string, topic: "subscription_contracts/create" | "subscription_contracts/update" | "subscription_contracts/cancel" | "subscription_contracts/pause" | "subscription_contracts/activate" | "subscription_contracts/fail" | "subscription_contracts/expire", c: ContractRow) =>
  queueContentEvent(tx, orgId, topic, contractPayload(c));

/** Shopify's per-transition topics beside `update`: a contract paused, brought back to active from a pause or a failure, or failed. */
export async function queueContractTransition(tx: Tx, orgId: string, before: ContractRow["status"], row: ContractRow) {
  if (row.status === before) return;
  if (row.status === "expired") await queueContractEvent(tx, orgId, "subscription_contracts/expire", row);
  else if (row.status === "paused") await queueContractEvent(tx, orgId, "subscription_contracts/pause", row);
  else if (row.status === "failed") await queueContractEvent(tx, orgId, "subscription_contracts/fail", row);
  else if (row.status === "active" && (before === "paused" || before === "failed")) await queueContractEvent(tx, orgId, "subscription_contracts/activate", row);
}

/** The Stripe subscription's period end, wherever this API version puts it (the subscription, or its first item). */
export function periodEnd(sub: { current_period_end?: number | null; items?: { data?: { current_period_end?: number | null }[] } | null }): Date | null {
  const at = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
  return typeof at === "number" ? new Date(at * 1000) : null;
}

export type SubscriptionLike = {
  id: string; status: string; metadata?: Record<string, string> | null; customer?: string | { id: string } | null;
  current_period_end?: number | null; items?: { data?: { current_period_end?: number | null }[] } | null;
  pause_collection?: { behavior: string; resumes_at?: number | null } | null; canceled_at?: number | null;
  /** The card Stripe bills the subscription to. Absent from an object that does not carry it (a partial read), which then changes nothing. */
  default_payment_method?: string | { id: string } | null;
  /** Set by the webhook's reader (subscriptionReader) on a subscription it read from Stripe: when Stripe answered, in Stripe's seconds. */
  archway_read_at?: number;
};

/** The contract's status for a Stripe subscription. A pause with a resume date is a skip: the contract stays active and its next billing date moves. */
export function statusOf(sub: SubscriptionLike): { status: ContractRow["status"]; skipping: boolean } {
  switch (sub.status) {
    case "canceled": return { status: "cancelled", skipping: false };
    case "unpaid": case "incomplete_expired": return { status: "failed", skipping: false };
    case "paused": return { status: "paused", skipping: false };
    default:
      if (sub.pause_collection) return sub.pause_collection.resumes_at ? { status: "active", skipping: true } : { status: "paused", skipping: false };
      return { status: "active", skipping: false };
  }
}

const second = (d: Date) => Math.floor(d.getTime() / 1000);

/**
 * Keeps the contract's card (db/0788) in step with `sub`, by the card's own time, apart from `updated_at`: a card change is no news of the contract's
 * billing or lifecycle, so it neither makes an older invoice or status event stale nor is made stale by one. `now` is the time of `sub` (its event's,
 * or the read's), or `archway_read_at` when later: a card read from Stripe is as new as the read, whatever event asked for it. A `sub` that does not
 * carry the card (a partial read), or is older than the card's time, changes nothing. One as new or newer sets the card and moves its time, to the
 * same card too, so that an older event delivered later cannot put back a card a newer one replaced. The version stays and nothing is queued: no
 * draft changes the card and no contract webhook carries it. Returns the contract as it now is.
 */
export async function syncCard(tx: Tx, contract: ContractRow, sub: Pick<SubscriptionLike, "default_payment_method" | "archway_read_at">, now: Date): Promise<ContractRow> {
  stripeBillingId(contract);
  const card = sub.default_payment_method;
  const synced = contract.stripePaymentMethodSyncedAt;
  const read = sub.archway_read_at === undefined ? null : new Date(sub.archway_read_at * 1000);
  const of = read && read > now ? read : now;
  if (card === undefined || (synced && second(of) < second(synced))) return contract;
  const id = typeof card === "string" ? card : card?.id ?? null;
  const at = synced && synced > of ? synced : of;
  if (id === contract.stripePaymentMethodId && synced?.getTime() === at.getTime()) return contract;
  const t = cm.subscriptionContracts;
  const [row] = await tx.update(t).set({ stripePaymentMethodId: id, stripePaymentMethodSyncedAt: at, providerPaymentMethodId: id, providerPaymentMethodSyncedAt: at })
    .where(and(eq(t.orgId, contract.orgId), eq(t.id, contract.id))).returning();
  return row;
}

/**
 * Brings a contract in line with what Stripe says the subscription is. Returns the updated row, or null when nothing changed. `unchecked`: `sub` is an
 * event's, on a server that cannot ask Stripe whether it still holds.
 */
export async function syncContract(tx: Tx, orgId: string, contract: ContractRow, sub: SubscriptionLike, now: Date, opts: { unchecked?: boolean } = {}): Promise<ContractRow | null> {
  stripeBillingId(contract);
  await settleDeadUnskip(tx, contract, sub);
  // The card first, by its own time: a skip already done ends the sync below.
  const carded = await syncCard(tx, contract, sub, now);
  const unchanged = carded === contract ? null : carded;
  const { status, skipping } = statusOf(sub);
  let next = periodEnd(sub);
  if (skipping) {
    const skips = cm.subscriptionSkips;
    const resumesAt = new Date(sub.pause_collection!.resumes_at! * 1000);
    const [intent] = await tx.select().from(skips).where(and(
      eq(skips.orgId, orgId), eq(skips.contractId, contract.id), eq(skips.resumesAt, resumesAt),
    )).orderBy(desc(skips.completedAt)).limit(1);
    if (intent && !intent.completedAt) return completeSkip(tx, carded, intent, now);
    // A skip already done changes nothing, except on a paused contract: there it is a resume that kept the skip (pauseOrResume), which the row may
    // not have (its run failed after Stripe took it). Only Stripe's subscription as it is now says so: an unchecked event may be the skip's own, late.
    if (intent && (contract.status !== "paused" || opts.unchecked)) return unchanged;
    if (!intent && next) next = addInterval(next, contract.billingInterval, contract.billingIntervalCount);
  }
  // Until a skipped date comes, a paused Stripe period still ends on it, and a pause of ours says so: the next billing date is never a skipped one.
  // With no pause Stripe charges that date, and it is the next billing date.
  const skippedAt = new Set(contract.skippedDates.map((d) => d.getTime()));
  while (sub.pause_collection && next && skippedAt.has(next.getTime())) next = addInterval(next, contract.billingInterval, contract.billingIntervalCount);
  if (status === "cancelled" || status === "failed") next = null;
  const cancelledAt = status === "cancelled" ? contract.cancelledAt ?? (sub.canceled_at ? new Date(sub.canceled_at * 1000) : now) : contract.cancelledAt;
  const pausedAt = status === "paused" ? contract.pausedAt ?? now : null;
  const nextBillingAt = next ?? (status === "cancelled" || status === "failed" ? null : contract.nextBillingAt);
  const stripeCustomerId = typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? contract.stripeCustomerId;
  const same = contract.status === status && contract.nextBillingAt?.getTime() === nextBillingAt?.getTime() && contract.stripeCustomerId === stripeCustomerId
    && contract.pausedAt?.getTime() === pausedAt?.getTime() && contract.cancelledAt?.getTime() === cancelledAt?.getTime();
  if (same) return unchanged;
  const t = cm.subscriptionContracts;
  const [row] = await tx.update(t).set({ status, nextBillingAt, pausedAt, cancelledAt, stripeCustomerId, updatedAt: now, version: contract.version + 1 })
    .where(and(eq(t.orgId, orgId), eq(t.id, contract.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  await queueContractTransition(tx, orgId, contract.status, row);
  if (status === "cancelled" && contract.status !== "cancelled") await queueContractEvent(tx, orgId, "subscription_contracts/cancel", row);
  return row;
}

// ---- what a customer or staff does to a contract --------------------------------------------------

/** A pause voids the invoices Stripe would make; a skip pauses until just after the next one, which is then voided (impliedPause). */
export const SKIP_RESUME_AFTER_MS = 12 * 3_600_000;
/** When Stripe's pause for a skip of `skippedAt` ends, to the second. Every version of skipContract has sent this, before db/0281 kept it in a row too. */
const skipResumesAt = (skippedAt: Date) => new Date(Math.floor((skippedAt.getTime() + SKIP_RESUME_AFTER_MS) / 1000) * 1000);
/** Stripe refuses a `resumes_at` that is not in its future. A derived one this close is over: the request reaches Stripe later, by Stripe's clock. */
const RESUMES_AT_MARGIN_MS = 10_000;

/** The contract as the action finds it, with the refusal a caller sees when the action does not apply. `done`: nothing to do (cancelling a cancelled contract). */
function check(action: ContractAction, c: ContractRow | undefined, customerId: string | null, statusUpdate = false): { done: boolean } {
  if (!c || (customerId && c.customerId !== customerId)) throw new WriteError(404, "Subscription contract not found");
  // Admin GraphQL sets a status. Repeating the current live status is a no-op, but even a second cancel
  // is refused once terminated. A retry with the original key replays the earlier governance result.
  if (statusUpdate || action === "fail") {
    if (c.status === "cancelled" || c.status === "expired") {
      throw new UserError(409, "A terminated subscription contract cannot change status", { code: "CONTRACT_TERMINATED" });
    }
    if ((action === "pause" && c.status === "paused") || (action === "resume" && c.status === "active") ||
      (action === "fail" && c.status === "failed")) return { done: true };
  }
  if (action === "cancel") {
    if (c.status === "cancelled" || c.status === "expired") return { done: true };
    return { done: false };
  }
  if (c.status === "cancelled" || c.status === "expired" || c.status === "failed") throw new WriteError(409, `This subscription is ${c.status}`);
  if (action === "pause" && c.status !== "active") throw new WriteError(409, "This subscription is not active");
  if (action === "resume" && c.status !== "paused") throw new WriteError(409, "This subscription is not paused");
  if (action === "skip" && (c.status !== "active" || !c.nextBillingAt)) throw new WriteError(409, "This subscription has no upcoming billing date to skip");
  return { done: false };
}

/** `app`: the requesting app, which must own the contract (ownership.ts); undefined for a person, an agent key or a customer. */
export type ChangeInput = { contractId: string; customerId: string | null; by: string; requestId: string; statusUpdate?: boolean; expectedCycleAt?: string; app?: string; expectedVersion?: number; expectedBillingRevision?: number };
type Skip = typeof cm.subscriptionSkips.$inferSelect;

function queueCycleEvent(tx: Tx, c: ContractRow, at: Date, skipped: boolean) {
  const previous = c.billingEngine === "stripe_billing" ? c.skippedDates.filter(d => d > c.updatedAt && d < at).length : 0;
  return queueContentEvent(tx, c.orgId, skipped ? "subscription_billing_cycles/skip" : "subscription_billing_cycles/unskip", {
    subscription_contract_id: Number(c.legacyId), cycle_index: c.cyclesBilled + previous, cycle_start_at: at.toISOString(),
    cycle_end_at: addInterval(at, c.billingInterval, c.billingIntervalCount).toISOString(),
    contract_edit: null, billing_attempt_expected_date: at.toISOString(), skipped, edited: true,
  });
}

async function completeSkip(tx: Tx, c: ContractRow, skip: Skip, now: Date): Promise<ContractRow> {
  const { orgId } = c;
  const s = cm.subscriptionSkips;
  const [completed] = await tx.update(s).set({ completedAt: now })
    .where(and(eq(s.orgId, orgId), eq(s.requestId, skip.requestId), isNull(s.completedAt))).returning();
  if (!completed) return c;
  const nextBillingAt = c.status === "active" && (!c.nextBillingAt || c.nextBillingAt < skip.nextBillingAt)
    ? skip.nextBillingAt : c.nextBillingAt;
  const skippedDates = c.skippedDates.some((d) => d.getTime() === skip.skippedAt.getTime()) ? c.skippedDates : [...c.skippedDates, skip.skippedAt];
  const t = cm.subscriptionContracts;
  const [row] = await tx.update(t).set({ nextBillingAt, skippedDates, ...cycleRevision(c), updatedAt: now > c.updatedAt ? now : c.updatedAt, version: c.version + 1 })
    .where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  await queueCycleEvent(tx, row, skip.skippedAt, true);
  return row;
}

async function skipContract(db: Db, stripe: StripePort, orgId: string, input: ChangeInput, now: Date) {
  const t = cm.subscriptionContracts;
  const s = cm.subscriptionSkips;
  const lock = async (tx: Tx) => (await tx.select().from(t)
    .where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update"))[0];
  const byRequest = and(eq(s.orgId, orgId), eq(s.requestId, input.requestId), eq(s.contractId, input.contractId));

  const { contract, intent } = await withTx(db, async (tx) => {
    const contract = await lock(tx);
    if (!contract || (input.customerId && contract.customerId !== input.customerId)) throw new WriteError(404, "Subscription contract not found");
    // A skip this request already began is finished whoever owns the contract now: Stripe may hold its pause. Only a new one needs the owner.
    const [existing] = await tx.select().from(s).where(byRequest);
    if (existing) return { contract, intent: existing };
    requireOwner(input.app, contract);
    check("skip", contract, input.customerId);
    stripeBillingId(contract);
    const [pending] = await tx.select({ id: s.requestId }).from(s)
      .where(and(eq(s.orgId, orgId), eq(s.contractId, contract.id), isNull(s.completedAt)));
    if (pending) throw Object.assign(new WriteError(409, "Another skip is pending for this subscription"), { notRun: true });
    const [unskipping] = await tx.select({ id: s.requestId }).from(s)
      .where(and(eq(s.orgId, orgId), eq(s.contractId, contract.id), isNotNull(s.unskipStartedAt)));
    if (unskipping) throw busy();
    const skippedAt = contract.nextBillingAt!;
    if (input.expectedCycleAt !== undefined && skippedAt.toISOString() !== input.expectedCycleAt) {
      throw new WriteError(409, "The next billing cycle has changed");
    }
    const resumesAt = skipResumesAt(skippedAt);
    const [intent] = await tx.insert(s).values({
      orgId, contractId: contract.id, requestId: input.requestId, skippedAt, resumesAt,
      nextBillingAt: addInterval(skippedAt, contract.billingInterval, contract.billingIntervalCount),
    }).returning();
    return { contract, intent };
  });
  if (intent.completedAt) return summarize(contract);
  try {
    await stripe.updateSubscription(stripeBillingId(contract), {
      pause_collection: { behavior: "void", resumes_at: intent.resumesAt.getTime() / 1000 },
    }, `sub-skip-${input.requestId}`, STRIPE_CLIENT_CALL);
    return await withTx(db, async (tx) => {
      const c = await lock(tx);
      const [still] = await tx.select({ id: s.requestId }).from(s).where(byRequest);
      if (still) return summarize(await completeSkip(tx, c, intent, now));
      // A pause settled this skip as one Stripe never took (settleStranded) while this run was away, and this run's change landed since: Stripe is
      // given back the pause the contract's rows imply, and the skip is refused.
      const pause = await impliedPause(tx, c, now);
      if (pause !== null) await stripe.updateSubscription(stripeBillingId(c), { pause_collection: pause }, `sub-skip-${input.requestId}-restore`, STRIPE_CLIENT_CALL);
      throw new WriteError(409, "This skip was given up while it ran: the subscription changed");
    });
  } catch (error) {
    if (error instanceof WriteError) throw error;
    const e = error as { type?: string; statusCode?: number } | null;
    if (e?.type === "StripeInvalidRequestError" && e.statusCode === 400) {
      await db.delete(s).where(and(byRequest, isNull(s.completedAt)));
      throw error;
    }
    throw Object.assign(new WriteError(502, "The subscription skip outcome is unknown. Retry the same request."), { outcomeUnknown: true, cause: error });
  }
}

/**
 * A pause or a resume, under the contract's lock from its check to its write and across Stripe's calls. Stripe is given the pause the contract's rows
 * imply once the action is done (impliedPause): a pause with no end, and for a resume the pause of the last skip still held, else none. No other pause,
 * resume, skip or unskip moves Stripe's pause meanwhile (each takes the lock first).
 *
 * Before a pause, a skip or an unskip of the contract that a run left between its Stripe change and its row is settled (settleStranded); while one may
 * still be running the pause is refused before Stripe, and governance keeps the request to run again (busy). So a contract can always be paused. A
 * held skip written before db/0281 has no row: a resume sends the pause that skip sent (skipResumesAt).
 *
 * A failure after Stripe changed leaves the row as it was, and governance does not run the same request again (neither action is resumable).
 * Stripe's customer.subscription.updated brings Stripe's state to the row (syncContract): a pause, or a resume, with or without a skip it kept. Then
 * the contract can be paused or resumed by a new request.
 */
async function pauseOrResume(db: Db, stripe: StripePort, orgId: string, action: "pause" | "resume", input: ChangeInput, now: Date) {
  const t = cm.subscriptionContracts;
  return withTx(db, async (tx) => {
    const [locked] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update");
    requireOwner(input.app, locked);
    if (check(action, locked, input.customerId, input.statusUpdate).done) return summarize(locked);
    const c = action === "pause" ? await settleStranded(tx, stripe, locked, now) : locked;
    const status = action === "pause" ? "paused" : "active";
    const pause = await pauseOf(tx, c, status, now);
    // A resume's key names the skip it keeps: the same request run again once that skip is over sends another pause, under a key of its own.
    const until = action === "resume" && pause ? `-${pause.resumes_at}` : "";
    const updated = await stripe.updateSubscription(stripeBillingId(c), { pause_collection: pause }, `sub-${action}-${input.requestId}${until}`, STRIPE_CLIENT_CALL);
    if (action === "resume" && updated?.status === "paused") {
      throw new WriteError(409, "This subscription is paused by Stripe itself (its trial ended without a payment method): Archway cannot resume it");
    }
    const [row] = await tx.update(t).set({ ...statusFields(status, now), updatedAt: now, version: c.version + 1 })
      .where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
    await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
    await queueContractTransition(tx, orgId, c.status, row);
    return summarize(row);
  }, { orgId });
}

type StatusFields = Pick<Partial<ContractRow>, "status" | "pausedAt" | "cancelledAt" | "nextBillingAt">;

/** What a pause or a resume sets on the contract. */
const statusFields = (status: "active" | "paused", now: Date): StatusFields => ({ status, pausedAt: status === "paused" ? now : null });

/** The pause Stripe is given for a contract moved to `status`. Never null: an ended contract is refused before (check), and a held skip with no row implies the pause it sent. */
const pauseOf = async (tx: Tx, c: ContractRow, status: "active" | "paused", now: Date) => (await impliedPause(tx, { ...c, status }, now, { unrecorded: "derive" }))!;

/** What a draft stages beyond its lines: the status the commit moves the contract to and its next billing date. Null: left as it is. */
export type StagedChange = { status: "active" | "paused" | "cancelled" | null; nextBillingAt: Date | null };

/**
 * Whether Stripe refused a call outright, so it changed nothing: a 400, 402, 403 or 404 that is not an idempotency error (that one says an earlier
 * call with the key may have changed it). Stripe saves no answer for a refused call, so a retry of a try that may have landed is never answered so.
 */
export const stripeRefused = (error: unknown) => {
  const e = error as { type?: string; statusCode?: number } | null;
  return !!e && [400, 402, 403, 404].includes(e.statusCode ?? 0) && e.type !== "StripeIdempotencyError";
};

/**
 * What a draft's commit changes on a locked contract beyond its lines (a draft's `status` and `nextBillingDate`), judged whole before Stripe is asked to
 * change anything: the status as the pause, resume or cancel action judges it, the date as subscriptionContractSetNextBillingDate does on the contract as
 * the status change leaves it, with the skips and unskips a run left unfinished settled first (settleStranded; refused while one may be running). A
 * status the contract already has is no change.
 *
 * `set`: the fields for the commit's one write, which builds on `settled`'s version. `send`: the one Stripe call, or null when there is nothing to ask
 * of Stripe. A resume and its date are one update, so Stripe takes both or neither: a date it refuses cannot leave the subscription unpaused.
 *
 * Stripe is read here, so a change an earlier commit made without hearing the answer is seen and not sent again: a cancel is a DELETE, whose
 * idempotency key Stripe ignores. `attempt` is the draft's count of commits that began (drafts.ts beginCommit), committed before this one asks. With
 * the draft, the contract and the change it makes the key: the same for the two tries of one call, and another for a commit that has read that
 * Stripe does not hold the change, which Stripe would otherwise answer from the first key's saved answer, changing nothing.
 *
 * `send` throws a WriteError when Stripe refused the change, so nothing changed. Any other failure leaves the outcome unknown: the contract's row stays
 * as it was, and the next commit of the draft, or Stripe's customer.subscription.updated (syncContract), finds out.
 */
export async function planStagedChange(tx: Tx, stripe: StripePort, locked: ContractRow, to: StagedChange, of: { draftId: string; attempt: number }, now: Date):
  Promise<{ settled: ContractRow; set: StatusFields; send: ((alive: () => Promise<unknown>) => Promise<void>) | null }> {
  const refuse = (message: string): never => refuseContract(["draftId"], message);
  const stagedAction = to.status === null ? null : to.status === "cancelled" ? "cancel" : to.status === "paused" ? "pause"
    : to.status === "active" ? "resume" : refuse("A subscription draft status must be active, paused or cancelled");
  const action = to.status === locked.status ? null : stagedAction;
  const date = to.nextBillingAt;
  if (!action && !date) return { settled: locked, set: {}, send: null };
  if (action) check(action, locked, null);
  let settled = locked;
  if (date) {
    const moved = await settleForDate(tx, stripe, locked, to.status ?? locked.status, date, now);
    if (moved.problem) return refuse(moved.problem.message);
    settled = moved.settled;
  } else if (action === "pause") settled = await settleStranded(tx, stripe, locked, now);

  const set: StatusFields = { ...(action === "cancel" ? cancelFields(now) : action ? statusFields(action === "pause" ? "paused" : "active", now) : {}), ...(date ? { nextBillingAt: date } : {}) };
  const pause = action === "pause" || action === "resume" ? await pauseOf(tx, settled, action === "pause" ? "paused" : "active", now) : undefined;
  const params: Stripe.SubscriptionUpdateParams = { ...(pause !== undefined ? { pause_collection: pause } : {}), ...(date ? trialUntil(date) : {}) };
  const id = stripeBillingId(settled);
  // Stripe's own status says it too: a subscription Stripe paused itself (`paused`) holds no pause_collection, and is not active.
  const done = (sub: Stripe.Subscription) => action === "cancel" ? sub.status === "canceled"
    : statusOf(sub).status === (action === "pause" ? "paused" : "active") && (pause === undefined || holds(sub.pause_collection, pause)) && (!date || sub.trial_end === params.trial_end);

  const sub = await readForChange(stripe, id);
  if (sub.status === "canceled" && action !== "cancel") throw new WriteError(409, "This subscription has ended at Stripe: it can no longer be changed");
  // Stripe pauses a subscription itself when its trial ends with no payment method. Only Stripe's resume endpoint, which Archway does not call, ends that.
  if (sub.status === "paused" && action === "resume") {
    return refuse("This subscription is paused by Stripe itself (its trial ended without a payment method): Archway cannot resume it");
  }
  if (done(sub)) return { settled, set, send: null };
  const change = createHash("sha256").update(canonicalJson({ contractId: locked.id, action, params })).digest("hex").slice(0, 16);
  const key = `sub-draft-${action ?? "next-billing"}-${of.draftId}-${change}${of.attempt ? `-${of.attempt}` : ""}`;
  const send = async (alive: () => Promise<unknown>) => {
    try {
      await (action === "cancel" ? stripe.cancelSubscription(id, key, STRIPE_CANCEL_CALL) : stripe.updateSubscription(id, params, key, STRIPE_CLIENT_CALL));
    } catch (error) {
      // Stripe says how it ended, when it can be asked now: a call that timed out may have landed, and a refused cancel may be of a subscription just ended.
      await alive();
      const after = await stripe.retrieveSubscription(id, STRIPE_CLIENT_CALL).catch(() => null);
      if (after && done(after)) return;
      // A cancel's 404 is also how Stripe answers a subscription that has ended: only Stripe read after it says the cancel changed nothing.
      if (!stripeRefused(error) || (action === "cancel" && !after)) throw error;
      const message = `Stripe refused the subscription's new status or next billing date (${(error as Error).message}): the contract was not changed`;
      throw Object.assign(new WriteError(422, message, [{ field: ["draftId"], message, code: "INVALID" }]), { cause: error });
    }
  };
  return { settled, set, send };
}

/** The subscription as Stripe holds it, before a change that depends on it. Nothing was asked of Stripe yet, so when it cannot be read the same request may run again (notRun). */
async function readForChange(stripe: StripePort, id: string): Promise<Stripe.Subscription> {
  try {
    return await stripe.retrieveSubscription(id, STRIPE_CLIENT_CALL);
  } catch (error) {
    throw Object.assign(new WriteError(503, "Stripe could not be reached to read this subscription before changing it: try again"), { notRun: true, cause: error });
  }
}

/**
 * Before a next billing date, under the contract's lock: a skip or an unskip that a run left unfinished is settled, or refused as busy while it may be
 * running (settleStranded). Either moves the same billing date and Stripe's pause, and its row may not show it yet (`skippedDates`). `problem`: why the
 * date cannot be set on the contract in `status`, judged again on what was settled.
 */
async function settleForDate(tx: Tx, stripe: StripePort, c: ContractRow, status: ContractRow["status"], date: Date, now: Date) {
  const problem = nextBillingProblem({ ...c, status }, date, now);
  if (problem) return { settled: c, problem };
  const settled = await settleStranded(tx, stripe, c, now);
  return { settled, problem: nextBillingProblem({ ...settled, status }, date, now) };
}

/** changeContract, bound to the org it acts for (db/org-scope.ts). */
export function requireStripeBilling(stripe: StripePort | undefined): asserts stripe is StripePort {
  if (!stripe) throw new WriteError(503, "Stripe Billing is unavailable");
}

const cycleRevision = (c: ContractRow) => c.billingEngine === "archway_mit" ? { billingRevision: c.billingRevision + 1 } : {};

/** The caller holds the contract lock. A committed send freezes the entire cycle, including dunning amounts. */
export async function checkMitEdit(tx: Tx, c: ContractRow, statusOnly = false) {
  if (c.billingEngine !== "archway_mit") throw new WriteError(409, "Expected a merchant-billed contract");
  const s = cm.subscriptionCycleCharges;
  const [claim] = await tx.select().from(s).where(and(eq(s.orgId, c.orgId), eq(s.contractId, c.id),
    eq(s.billingEngine, "archway_mit"), eq(s.cycleIndex, c.cyclesBilled))).for("update");
  if (!claim) return;
  if (claim.claimState === "ready" && !claim.paySentAt && claim.attemptNumber === 0) return;
  if (statusOnly && claim.claimState === "retry_due") return;
  throw busy();
}

async function changeMit(tx: Tx, c: ContractRow, action: ContractAction | "expire", input: ChangeInput, now: Date) {
  requireOwner(input.app, c);
  if (action === "expire") {
    if (c.status === "expired") return summarize(c);
    if (c.status === "cancelled") throw new WriteError(409, "This subscription is cancelled");
  } else if (check(action, c, input.customerId, input.statusUpdate).done) return summarize(c);
  if ((input.expectedVersion !== undefined && c.version !== input.expectedVersion)
    || (input.expectedBillingRevision !== undefined && c.billingRevision !== input.expectedBillingRevision)) {
    if (action === "fail") throw new WriteError(409, "The subscription has changed since it was selected for failure");
    throw busy();
  }
  if (action === "cancel") return summarize(await cancelContractRow(tx, c.orgId, c, now));
  await checkMitEdit(tx, c, action !== "skip");
  if (action === "skip") {
    const s = cm.subscriptionSkips;
    const [existing] = await tx.select().from(s).where(and(eq(s.orgId, c.orgId), eq(s.contractId, c.id), eq(s.requestId, input.requestId)));
    if (existing) return summarize(c);
    const skippedAt = c.nextBillingAt!;
    if (input.expectedCycleAt !== undefined && skippedAt.toISOString() !== input.expectedCycleAt) throw busy();
    const [skip] = await tx.insert(s).values({
      orgId: c.orgId, contractId: c.id, requestId: input.requestId, skippedAt, resumesAt: skipResumesAt(skippedAt),
      nextBillingAt: addInterval(skippedAt, c.billingInterval, c.billingIntervalCount),
    }).returning();
    return summarize(await completeSkip(tx, c, skip, now));
  }
  if (action === "resume") await requireMitMethod(tx, c.orgId, c, now);
  const t = cm.subscriptionContracts;
  const status = { expire: "expired", fail: "failed", pause: "paused", resume: "active" } as const;
  const [row] = await tx.update(t).set({
    status: status[action],
    nextBillingAt: action === "expire" || action === "fail" ? null : c.nextBillingAt, pausedAt: action === "pause" ? now : null,
    version: c.version + 1, updatedAt: now,
  }).where(and(eq(t.orgId, c.orgId), eq(t.id, c.id))).returning();
  await queueContractEvent(tx, c.orgId, "subscription_contracts/update", row);
  await queueContractTransition(tx, c.orgId, c.status, row);
  return summarize(row);
}

export function expireContract(db: Db, orgId: string, contractId: string, now = new Date()) {
  return withTx(db, async (tx) => {
    const t = cm.subscriptionContracts;
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, contractId), eq(t.billingEngine, "archway_mit"))).for("update");
    if (!c) throw new WriteError(404, "Merchant-billed contract not found");
    return changeMit(tx, c, "expire", { contractId, customerId: null, by: "system", requestId: "" }, now);
  }, { orgId });
}

export function changeContract(db: Db, stripe: StripePort | undefined, orgId: string, action: ContractAction, input: ChangeInput, now = new Date()) {
  return withOrg(orgId, () => changeContractOnce(db, stripe, orgId, action, input, now));
}

/** Admin status updates hold the contract lock across Stripe so ownership cannot change between the check and the call. */
async function changeContractOnce(db: Db, stripe: StripePort | undefined, orgId: string, action: ContractAction, input: ChangeInput, now = new Date()) {
  const local = await withTx(db, async (tx) => {
    const t = cm.subscriptionContracts;
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId),
      action === "fail" ? undefined : eq(t.billingEngine, "archway_mit"))).for("update");
    if (c?.billingEngine === "archway_mit") return changeMit(tx, c, action, input, now);
    if (action === "fail" && c) {
      requireOwner(input.app, c);
      if (check(action, c, input.customerId).done) return summarize(c);
    }
  }, { orgId });
  if (local) return local;
  if (action === "fail") throw new WriteError(409, "Only merchant-billed subscriptions can be marked failed");
  requireStripeBilling(stripe);
  if (action === "skip") return skipContract(db, stripe, orgId, input, now);
  if (action !== "cancel") return pauseOrResume(db, stripe, orgId, action, input, now);
  if (!input.statusUpdate) {
    const [seen] = await readContracts(db, orgId, { id: input.contractId });
    requireOwner(input.app, seen);
    if (check(action, seen, input.customerId).done) return summarize(seen);
    await cancelStripeSubscription(stripe, seen, input.requestId);
  }

  return withTx(db, async (tx) => {
    const t = cm.subscriptionContracts;
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update");
    requireOwner(input.app, c);
    if (check(action, c, input.customerId, input.statusUpdate).done) return summarize(c);
    if (input.statusUpdate) await cancelStripeSubscription(stripe, c, input.requestId);
    return summarize(await cancelContractRow(tx, orgId, c, now));
  });
}

/** Whether Stripe holds a skip of this contract: collection stays paused until 12 hours after a skipped date (skipContract). */
export const skipHeld = (c: ContractRow, now: Date) => c.skippedDates.some((d) => d.getTime() + SKIP_RESUME_AFTER_MS > now.getTime());

/** Why a held skip of `skippedAt` cannot be unskipped now, or null. Only the last one can: Stripe's one pause covers every skip before it. */
function unskipRefusal(c: ContractRow | undefined, skippedAt: Date, now: Date): string | null {
  if (!c) return "Subscription contract does not exist";
  if (c.status !== "active") return `This subscription is ${c.status}: only an active contract has a skipped cycle to unskip`;
  if (skippedAt.getTime() <= now.getTime()) return "This billing cycle is in the past";
  if (!c.skippedDates.some((d) => d.getTime() === skippedAt.getTime())) return "This billing cycle is not skipped";
  if (c.skippedDates.some((d) => d.getTime() > skippedAt.getTime())) return "A later billing cycle is skipped: unskip it first";
  return null;
}

const CYCLES_BUSY = "Another change to this subscription's billing cycles is in progress: try again";

/**
 * A refusal, before Stripe is asked anything, while another change to the contract's billing cycles may still be running. Governance gives the request
 * back (notRun): it is not spent, so the same request runs when sent again (a customer's is keyed by the contract's version, which this does not move).
 */
const busy = () => Object.assign(new WriteError(409, CYCLES_BUSY), { notRun: true });

/** Whether Stripe holds the pause `implied` ("": none; null: none to compare). */
const holds = (held: { behavior: string; resumes_at?: number | null } | null | undefined, implied: Stripe.SubscriptionUpdateParams["pause_collection"] | null) =>
  implied === "" ? !held : !!implied && !!held && held.behavior === implied.behavior && (held.resumes_at ?? null) === (implied.resumes_at ?? null);

/** The row half of an unskip: `skippedAt` leaves the contract's skipped dates and is its next billing date again, with one subscription_contracts/update. */
async function giveBackCycle(tx: Tx, c: ContractRow, skippedAt: Date, now: Date): Promise<ContractRow> {
  const t = cm.subscriptionContracts;
  const skippedDates = c.skippedDates.filter((d) => d.getTime() !== skippedAt.getTime());
  const [row] = await tx.update(t).set({ nextBillingAt: skippedAt, skippedDates, ...cycleRevision(c), updatedAt: now, version: c.version + 1 })
    .where(and(eq(t.orgId, c.orgId), eq(t.id, c.id))).returning();
  await queueContractEvent(tx, c.orgId, "subscription_contracts/update", row);
  await queueCycleEvent(tx, row, skippedAt, false);
  return row;
}

/** A mark read back is the mark only to the millisecond (a Date's precision; Postgres keeps microseconds): a write that takes "the mark it read" compares so. */
const markIs = (column: typeof cm.subscriptionSkips.unskipStartedAt, at: Date) => sql`date_trunc('milliseconds', ${column}) = ${at}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the run of a skip or an unskip that left its mark may still be going: its governance request is claimed, and the claim is younger than the
 * window after which governance takes a claim for dead and lets the request run again (DEAD_AFTER_MS). A request governance has ended (failed,
 * outcome unknown, executed) or whose claim is stale runs no more. A run governance has no request of (a direct call) is live while its mark's own
 * time is in that window; a skip's mark has none, so it is live.
 */
async function mayStillRun(tx: Tx, orgId: string, requestId: string, markedAt: Date | null): Promise<boolean> {
  const g = cm.govRequests;
  const [request] = UUID.test(requestId) ? await tx.select({
    live: sql<boolean>`${g.status} in ('approved', 'outcome_unknown') and ${g.claimedAt} is not null and ${g.claimedAt} > now() - ${`${DEAD_AFTER_MS} milliseconds`}::interval`,
  }).from(g).where(and(eq(g.orgId, orgId), eq(g.id, requestId))) : [];
  if (request) return request.live;
  return markedAt === null || markedAt.getTime() > Date.now() - DEAD_AFTER_MS;
}

/**
 * Before a pause or a new next billing date, under the contract's lock: a skip or an unskip of the contract that a run left between Stripe and its row, and that no run is doing
 * now (mayStillRun), is settled as Stripe says it ended, read now (a governance status alone does not say what Stripe did).
 *   a skip      Stripe holds its pause (its resumes_at): it is completed. Otherwise it goes, so its request run again finds the contract paused and
 *               is refused before Stripe.
 *   an unskip   Stripe holds the pause the rows imply without its date: the cycle is given back and the mark cleared, its request id kept, so that
 *               request run again answers the unskip done. Otherwise the mark and its request id go, so that request run again is refused before
 *               Stripe (the contract is paused).
 * Each write takes only the mark it read. While one may still be running, the pause is refused before Stripe (busy). Returns the contract as settled.
 */
async function settleStranded(tx: Tx, stripe: StripePort, c: ContractRow, now: Date): Promise<ContractRow> {
  const s = cm.subscriptionSkips;
  const open = await tx.select().from(s).where(and(eq(s.orgId, c.orgId), eq(s.contractId, c.id), or(isNull(s.completedAt), isNotNull(s.unskipStartedAt))));
  if (!open.length) return c;
  for (const r of open) {
    const skipping = r.completedAt === null;
    if (await mayStillRun(tx, c.orgId, skipping ? r.requestId : r.unskipRequestId ?? "", skipping ? null : r.unskipStartedAt)) throw busy();
  }
  let sub: Stripe.Subscription;
  try {
    sub = await stripe.retrieveSubscription(stripeBillingId(c), STRIPE_CLIENT_CALL);
  } catch (error) {
    throw Object.assign(new WriteError(503, "Stripe could not be reached to settle an unfinished change to this subscription: try again"), { notRun: true, cause: error });
  }
  let settled = c;
  for (const r of open) {
    const own = and(eq(s.orgId, c.orgId), eq(s.requestId, r.requestId));
    if (r.completedAt === null) {
      if (sub.pause_collection?.resumes_at === r.resumesAt.getTime() / 1000) settled = await completeSkip(tx, settled, r, now);
      else await tx.delete(s).where(and(own, isNull(s.completedAt)));
      continue;
    }
    const mark = and(own, markIs(s.unskipStartedAt, r.unskipStartedAt!));
    const skipped = settled.skippedDates.some((d) => d.getTime() === r.skippedAt.getTime());
    const without = { ...settled, skippedDates: settled.skippedDates.filter((d) => d.getTime() !== r.skippedAt.getTime()) };
    if (skipped && holds(sub.pause_collection, await impliedPause(tx, without, now))) {
      settled = await giveBackCycle(tx, settled, r.skippedAt, now);
      await tx.update(s).set({ unskipStartedAt: null }).where(mark);
    } else {
      await tx.update(s).set({ unskipStartedAt: null, unskipRequestId: null }).where(mark);
    }
  }
  return settled;
}

/**
 * The Stripe pause a contract's rows imply: a paused contract's (void, no end); an active one's, until 12 hours after its last skipped date still
 * held, as that skip sent it (its row's resumes_at), or none. Null: nothing to send (an ended contract, or a held skip with no row). With
 * `unrecorded: "derive"`, a held skip with no row (written before db/0281) implies the pause it sent (skipResumesAt), or none once that pause is over
 * or about to be.
 */
async function impliedPause(db: Queryable, c: ContractRow, now: Date, opts: { unrecorded?: "derive" } = {}): Promise<Stripe.SubscriptionUpdateParams["pause_collection"] | null> {
  if (c.status === "paused") return { behavior: "void" };
  if (c.status !== "active") return null;
  const last = c.skippedDates.filter((d) => d.getTime() + SKIP_RESUME_AFTER_MS > now.getTime()).sort((a, b) => b.getTime() - a.getTime())[0];
  if (!last) return "";
  const s = cm.subscriptionSkips;
  const [held] = await db.select().from(s).where(and(eq(s.orgId, c.orgId), eq(s.contractId, c.id), eq(s.skippedAt, last)))
    .orderBy(desc(s.completedAt)).limit(1);
  if (held) return { behavior: "void", resumes_at: held.resumesAt.getTime() / 1000 };
  if (opts.unrecorded !== "derive") return null;
  const derived = skipResumesAt(last);
  return derived.getTime() > now.getTime() + RESUMES_AT_MARGIN_MS ? { behavior: "void", resumes_at: derived.getTime() / 1000 } : "";
}

/** The governance window after which a claimed request is taken for dead and may run again (ledger.ts STALE_CLAIM_MS). */
export const DEAD_AFTER_MS = 5 * 60 * 1000;

/**
 * An unskip's mark older than the window in which its request may still be running, when Stripe's event shows the pause the contract's skips imply:
 * the unskip died before Stripe took its change, so nothing is unfinished and the mark goes (with its request id: the same request, run again, starts
 * over). A mark Stripe disagrees with is an unskip that reached Stripe: its request finishes it when run again (cm.subscription.unskip is resumable).
 */
async function settleDeadUnskip(tx: Tx, c: ContractRow, sub: SubscriptionLike): Promise<void> {
  const s = cm.subscriptionSkips;
  const dead = and(eq(s.orgId, c.orgId), eq(s.contractId, c.id), isNotNull(s.unskipStartedAt), lte(s.unskipStartedAt, sql`now() - ${`${DEAD_AFTER_MS} milliseconds`}::interval`));
  const [marked] = await tx.select({ id: s.requestId, at: s.unskipStartedAt }).from(s).where(dead).limit(1);
  if (!marked) return;
  // As of now, not of the event: the pause the skips imply today is what Stripe must hold today.
  if (holds(sub.pause_collection, await impliedPause(tx, c, new Date()))) {
    await tx.update(s).set({ unskipStartedAt: null, unskipRequestId: null }).where(and(eq(s.orgId, c.orgId), eq(s.requestId, marked.id), markIs(s.unskipStartedAt, marked.at!)));
  }
}

type UnskipInput = { contractId: string; skippedAt: string; requestId: string; app?: string; customerId?: string };

/** unskipContract, bound to the org it acts for (db/org-scope.ts). */
export function unskipContract(db: Db, stripe: StripePort | undefined, orgId: string, input: UnskipInput, now = new Date()) {
  return withOrg(orgId, () => unskipContractOnce(db, stripe, orgId, input, now));
}

/**
 * Gives a skipped cycle back (subscriptionBillingCycleUnskip): the last skip that Stripe still holds.
 *
 *   1. Under the contract's lock, before Stripe is asked anything: every check, and the skip's row marked as being given back by this request, with a
 *      time of this run's own (its token: later than any mark before it, so a run of the same request that resumes a mark takes it over, and the
 *      mark is fresh for settleDeadUnskip). While a mark is there a skip, a pause or another unskip of the contract is refused, so nothing else moves
 *      Stripe's pause meanwhile.
 *   2. Stripe, keyed by the request and the run's token: collection pauses until the end of the skip before it, if one is still held, else not at all.
 *   3. Under the lock again, only while the mark is still this run's: the date leaves `skippedDates`, the next billing date is that cycle again, one
 *      subscription_contracts/update, the mark cleared.
 *
 * After a failure or refusal in 2 or 3, under the lock: a run whose mark it still is gives Stripe the pause the contract's rows imply and clears the
 * mark with its request id, so the same request run again starts over. A run whose mark another run of the request took over leaves Stripe to that
 * run, which acts under the lock after this run's Stripe call landed. A run whose mark is gone (the other run finished, or gave Stripe back the rows'
 * pause) gives Stripe the pause the rows imply once more, as its own call may have landed after; it answers the contract as it is when the cycle is
 * unskipped there. If the restore fails too, the outcome is unknown: the mark stays and the same request can be run again. The skip's own row stays
 * completed, so a late Stripe event that still shows its pause changes nothing (syncContract).
 */
async function unskipContractOnce(db: Db, stripe: StripePort | undefined, orgId: string, input: UnskipInput, now = new Date()) {
  const skippedAt = new Date(input.skippedAt);
  function checkCustomer(c: ContractRow | undefined) {
    if (input.customerId !== undefined && c?.customerId !== input.customerId) throw new WriteError(404, "Subscription contract not found");
  }
  function refuse(c: ContractRow | undefined): asserts c is ContractRow {
    checkCustomer(c);
    const why = unskipRefusal(c, skippedAt, now);
    if (why) throw new WriteError(422, why, [{ field: ["billingCycleInput", "selector"], message: why, code: "INVALID" }]);
  }
  const t = cm.subscriptionContracts;
  const s = cm.subscriptionSkips;
  const lock = async (tx: Tx) => (await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update"))[0];
  const mine = and(eq(s.orgId, orgId), eq(s.contractId, input.contractId), eq(s.unskipRequestId, input.requestId));
  const markOf = async (tx: Tx) => (await tx.select({ at: s.unskipStartedAt }).from(s).where(mine))[0]?.at ?? null;
  const unskipped = (c: ContractRow) => !c.skippedDates.some((d) => d.getTime() === skippedAt.getTime());

  const started = await withTx(db, async (tx) => {
    const c = await lock(tx);
    checkCustomer(c);
    if (!c) refuse(c);
    if (c.billingEngine === "archway_mit") {
      requireOwner(input.app, c);
      if ((await tx.select().from(s).where(mine)).length) return { done: c };
      await checkMitEdit(tx, c);
      refuse(c);
      const [record] = await tx.select().from(s).where(and(eq(s.orgId, orgId), eq(s.contractId, c.id), eq(s.skippedAt, skippedAt),
        isNotNull(s.completedAt), isNull(s.unskipRequestId))).for("update");
      if (!record || record.nextBillingAt.getTime() !== c.nextBillingAt?.getTime()) throw busy();
      await tx.update(s).set({ unskipRequestId: input.requestId }).where(and(eq(s.orgId, orgId), eq(s.requestId, record.requestId)));
      return { done: await giveBackCycle(tx, c, skippedAt, now) };
    }
    requireStripeBilling(stripe);
    stripeBillingId(c);
    const [marked] = await tx.select().from(s).where(mine);
    if (marked && !marked.unskipStartedAt) return { done: c };
    const token = new Date(Math.max(now.getTime(), Date.now(), (marked?.unskipStartedAt?.getTime() ?? 0) + 1));
    if (marked) {
      await tx.update(s).set({ unskipStartedAt: token }).where(mine);
    } else {
      // An unskip this request already marked is finished whoever owns the contract now (Stripe may hold its change). Only a new one needs the owner.
      requireOwner(input.app, c);
      refuse(c);
      const [running] = await tx.select({ id: s.requestId }).from(s)
        .where(and(eq(s.orgId, orgId), eq(s.contractId, c.id), or(isNull(s.completedAt), isNotNull(s.unskipStartedAt))));
      if (running) throw busy();
      const [skip] = await tx.select().from(s).where(and(eq(s.orgId, orgId), eq(s.contractId, c.id), eq(s.skippedAt, skippedAt))).orderBy(desc(s.completedAt)).limit(1);
      if (!skip) throw new WriteError(409, "The skip of this billing cycle is not recorded");
      await tx.update(s).set({ unskipRequestId: input.requestId, unskipStartedAt: token }).where(and(eq(s.orgId, orgId), eq(s.requestId, skip.requestId)));
    }
    const pause = await impliedPause(tx, { ...c, skippedDates: c.skippedDates.filter((d) => d.getTime() !== skippedAt.getTime()) }, now);
    if (pause === null) throw new WriteError(409, "The earlier skip of this subscription is not recorded");
    return { contract: c, pause, token };
  }, { orgId });
  if (started.done) return summarize(started.done);
  requireStripeBilling(stripe);
  const { token } = started;
  const run = `sub-unskip-${input.requestId}-${token.getTime()}`;
  const isMine = (at: Date | null) => at !== null && at.getTime() === token.getTime();
  try {
    await stripe.updateSubscription(stripeBillingId(started.contract), { pause_collection: started.pause }, run, STRIPE_CLIENT_CALL);
    return await withTx(db, async (tx) => {
      const c = await lock(tx);
      if (!isMine(await markOf(tx))) throw new WriteError(409, CYCLES_BUSY);
      refuse(c);
      const row = await giveBackCycle(tx, c, skippedAt, now);
      await tx.update(s).set({ unskipStartedAt: null }).where(and(mine, markIs(s.unskipStartedAt, token)));
      return summarize(row);
    }, { orgId });
  } catch (error) {
    let settled: ContractRow | null = null;
    try {
      await withTx(db, async (tx) => {
        const c = await lock(tx);
        const at = await markOf(tx);
        if (at !== null && !isMine(at)) return;
        const pause = c ? await impliedPause(tx, c, now) : null;
        if (pause !== null) await stripe.updateSubscription(stripeBillingId(c), { pause_collection: pause }, `${run}-restore`, STRIPE_CLIENT_CALL);
        // The mark and its request id go together: (request id, no mark) is what a finished unskip leaves (step 1 answers it done).
        if (at !== null) await tx.update(s).set({ unskipStartedAt: null, unskipRequestId: null }).where(and(mine, markIs(s.unskipStartedAt, at)));
        else if (c && unskipped(c)) settled = c;
      }, { orgId });
    } catch {
      throw Object.assign(new WriteError(502, "The subscription unskip outcome is unknown. Retry the same request."), { outcomeUnknown: true, cause: error });
    }
    if (settled) return summarize(settled);
    throw error;
  }
}

/** Stripe's limit on a trial, which is how the next charge moves: 730 days. */
export const NEXT_BILLING_MAX_MS = 730 * 86_400_000;

/** A refusal in Shopify's SubscriptionContractUserError shape. */
const refuseContract = (field: string[], message: string): never => {
  throw new WriteError(422, message, [{ field, message, code: "INVALID" }]);
};

/** Why a contract's next billing date cannot be set to `date` now, or null: the field Shopify's error names (`contractId` or `date`) and the message. */
export function nextBillingProblem(c: ContractRow, date: Date, now: Date): { field: "contractId" | "date"; message: string } | null {
  if (c.status !== "active") return { field: "contractId", message: `This subscription is ${c.status}: only an active contract has a next billing date to set` };
  if (skipHeld(c, now)) return { field: "contractId", message: "This subscription has a skipped billing cycle ahead" };
  if (Number.isNaN(date.getTime())) return { field: "date", message: "The next billing date is not a date" };
  if (date.getTime() <= now.getTime()) return { field: "date", message: "The next billing date must be in the future" };
  if (date.getTime() > now.getTime() + NEXT_BILLING_MAX_MS) return { field: "date", message: "The next billing date must be within 730 days" };
  return null;
}

/** Stripe's half of moving the next charge to `date`: the subscription is on trial until then, with nothing prorated. */
const trialUntil = (date: Date) => ({ trial_end: date.getTime() / 1000, proration_behavior: "none" }) as const;

/** setNextBillingDate, bound to the org it acts for (db/org-scope.ts). */
export function setNextBillingDate(db: Db, stripe: StripePort | undefined, orgId: string, input: { contractId: string; date: string; requestId: string; app?: string }, now = new Date()) {
  return withOrg(orgId, () => setNextBillingDateOnce(db, stripe, orgId, input, now));
}

/**
 * Moves a contract's next charge to `date` (to the second, as Stripe keeps it), under the contract's lock from its check to its write and across
 * Stripe's call, as a pause does (pauseOrResume): a skip or an unskip takes the lock first, so none begins meanwhile, and one begun before is settled or
 * refuses this (settleForDate). Stripe, keyed by the governance request id: the subscription is on trial until that second (`trial_end`), with nothing
 * prorated, so its next invoice is a cycle's invoice then. Then the contract's next billing date and its subscription_contracts/update, together.
 * Stripe's customer.subscription.updated that follows says `trialing` until that second, which syncContract reads as active with that date: it changes
 * nothing.
 */
async function setNextBillingDateOnce(db: Db, stripe: StripePort | undefined, orgId: string, input: { contractId: string; date: string; requestId: string; app?: string }, now = new Date()) {
  const date = new Date(Math.floor(new Date(input.date).getTime() / 1000) * 1000);
  const t = cm.subscriptionContracts;
  return withTx(db, async (tx) => {
    const [locked] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update");
    if (!locked) return refuseContract(["contractId"], "Subscription contract does not exist");
    requireOwner(input.app, locked);
    let c = locked;
    if (c.billingEngine === "archway_mit") {
      await checkMitEdit(tx, c);
      const problem = nextBillingProblem(c, date, now);
      if (problem) return refuseContract([problem.field], problem.message);
    } else {
      requireStripeBilling(stripe);
      const { settled, problem } = await settleForDate(tx, stripe, locked, locked.status, date, now);
      if (problem) return refuseContract([problem.field], problem.message);
      c = settled;
      await stripe.updateSubscription(stripeBillingId(c), trialUntil(date), `sub-next-billing-${input.requestId}`, STRIPE_CLIENT_CALL);
    }
    if (c.nextBillingAt?.getTime() === date.getTime()) return summarize(c);
    const [row] = await tx.update(t).set({ nextBillingAt: date, ...cycleRevision(c), updatedAt: now, version: c.version + 1 }).where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
    await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
    return summarize(row);
  }, { orgId });
}

/** What a cancel sets on the contract: it ends, with no next billing date and no pause. */
const cancelFields = (now: Date): StatusFields => ({ status: "cancelled", cancelledAt: now, nextBillingAt: null, pausedAt: null });

/**
 * The row half of a cancel, in the caller's transaction: the contract ends, and `subscription_contracts/update` and `subscription_contracts/cancel`
 * are queued with it. The caller holds the row's lock and has seen that it is not cancelled yet.
 */
export async function cancelContractRow(tx: Tx, orgId: string, c: ContractRow, now: Date): Promise<ContractRow> {
  const t = cm.subscriptionContracts;
  const [row] = await tx.update(t).set({ ...cancelFields(now), updatedAt: now, version: c.version + 1 })
    .where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  await queueContractEvent(tx, orgId, "subscription_contracts/cancel", row);
  return row;
}

/**
 * A cancel is one try. It is a DELETE, whose idempotency key Stripe ignores, so a retry of a try whose answer was lost finds the subscription ended and
 * is answered 404, as if the cancel had failed. A try that got no answer has an unknown outcome until Stripe is read.
 */
export const STRIPE_CANCEL_CALL: CallOptions = { ...STRIPE_CLIENT_CALL, retries: 0 };

/** Stripe's half of a cancel: the subscription ends, once however often the same governance request runs (its id is the idempotency key). */
export const cancelStripeSubscription = (stripe: StripePort, c: ContractRow, requestId: string) => stripe.cancelSubscription(stripeBillingId(c), `sub-cancel-${requestId}`, STRIPE_CANCEL_CALL);

export const summarize = (c: ContractRow) => ({ id: c.id, legacyId: Number(c.legacyId), status: c.status, nextBillingAt: c.nextBillingAt?.toISOString() ?? null, version: c.version });

export const present = (c: ContractRow) => ({
  ...summarize(c), gid: gid("SubscriptionContract", c.legacyId), customerId: c.customerId, currency: c.currency, stripeSubscriptionId: c.stripeSubscriptionId,
  originOrderId: c.originOrderId, billing: { interval: c.billingInterval, intervalCount: c.billingIntervalCount },
  delivery: { interval: c.deliveryInterval, intervalCount: c.deliveryIntervalCount }, lines: c.lines, skippedDates: c.skippedDates.map((d) => d.toISOString()),
  lastPaymentStatus: c.lastPaymentStatus, lastBillingError: c.lastBillingError, cyclesBilled: c.cyclesBilled, createdAt: c.createdAt.toISOString(),
  cancelledAt: c.cancelledAt?.toISOString() ?? null, pausedAt: c.pausedAt?.toISOString() ?? null, appId: c.appId,
});

/**
 * Gives a contract to an app of the shop, or back to the shop (`appId` null): cm.subscription.assign_app, an owner's. Under the contract's lock, so an app's
 * action that holds the lock finishes first and any after it sees the new owner. A draft the previous app opened is then refused (ownership.ts).
 */
export async function assignContractApp(tx: Tx, orgId: string, contractId: string, appId: string | null, now: Date) {
  const t = cm.subscriptionContracts;
  const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, contractId))).for("update");
  if (!c) throw new WriteError(404, "Subscription contract not found");
  await requireShopApp(tx, orgId, appId);
  if (c.appId === appId) return { contractId: c.id, appId, version: c.version };
  const [row] = await tx.update(t).set({ appId, updatedAt: now > c.updatedAt ? now : c.updatedAt, version: c.version + 1 })
    .where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  return { contractId: row.id, appId: row.appId, version: row.version };
}

