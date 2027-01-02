// A billing attempt asked for through the Admin GraphQL API (Shopify's subscriptionBillingAttemptCreate, CORE-SUB-2 item 4). It never makes a charge
// of its own design. It claims a billing cycle, once, and then either pays the open invoice Stripe made for that cycle (a renewal whose charge failed)
// or asks Stripe for nothing and waits for Stripe's own schedule to charge the cycle on its date. It moves no billing date and resets no Stripe cycle.
// The outcome always comes from the invoice's events, through the one renewal path (webhooks.ts applyInvoicePaid and applyInvoiceFailed), which
// makes the order, the attempt and its webhook; the claim is linked to that attempt by its invoice.
//
// The cycle index is the one cyclesOf (customer-api.ts) counts: cycles below `cyclesBilled` are paid, and the next unbilled cycle is `cyclesBilled`.
// A failed renewal leaves the contract's `cyclesBilled` where it was, so the one unpaid invoice of a contract is the invoice of cycle `cyclesBilled`.
// When that is not certain (two unpaid invoices, or a later cycle paid while one stayed unpaid), nothing is paid.
//
// At most one charge per cycle: the claim is unique per (contract, cycle index) and per invoice, and is made under the contract's row lock before any
// Stripe call; the Stripe idempotency key is the claim's cycle (bill-cycle-<contract>-<index>), not the caller's key; and Stripe pays an invoice once.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { routeColumns } from "../payments/events.ts";
import { logger } from "../ops/log.ts";
import { billMitCycle, type MitCycleTarget } from "./mit-scheduler.ts";
import type { PaymentGatewayPort } from "../payments/port.ts";
import type { TaxProviderPort } from "../tax/port.ts";
import { addInterval, skipHeld, requireStripeBilling } from "./contracts.ts";
import type { ContractRow } from "./contracts.ts";
import { cyclesOf } from "./customer-api.ts";
import { requireOwner } from "./ownership.ts";

export type CycleChargeRow = typeof cm.subscriptionCycleCharges.$inferSelect;
type AttemptRow = typeof cm.subscriptionBillingAttempts.$inferSelect;
export type CycleSelector = { index?: number | null; date?: string | null };
export type ExpectedInvoiceTarget = {
  readonly invoiceId: string;
  readonly amountMinor: string;
  readonly currency: string;
};

export type BillCycleInput = {
  contractId: string;
  idempotencyKey: string;
  originTime: string | null;
  selector: CycleSelector | null;
  /** The requesting app must own the contract. Undefined for a person. */
  app?: string;
  /** Bind a bulk action to the selected version, date and invoice even if it runs after approval. */
  bulkTarget?: cm.BulkCycleTarget;
  /** Bind a Stripe renewal retry to the invoice id, balance, and currency approved by governance. */
  expectedInvoiceTarget?: ExpectedInvoiceTarget | null;
  /** Bind an Archway MIT cycle to the approved snapshot, billing revision, and monetary total. */
  mitTarget?: MitCycleTarget | null;
};

/** How far ahead a cycle may be named: the cycles the Admin API lists (subscription-billing.ts). */
const CYCLE_HORIZON = 100;
/** Shopify's rule: a cycle is not billed earlier than 24 hours before its expected date. */
const EARLIEST_BEFORE_MS = 24 * 3_600_000;

type Refusal = { kind: "refuse"; field: string[]; message: string; code: string };
/** What one call for a cycle does, decided from the contract, its attempts and its claims. */
export type CyclePlan =
  | Refusal
  /** The cycle is claimed already: the answer is that claim, and nothing is asked of Stripe. */
  | { kind: "claimed"; claim: CycleChargeRow }
  /** The cycle is paid already: the answer is its success attempt, and nothing is claimed or asked of Stripe. */
  | { kind: "paid"; attempt: AttemptRow }
  /** Claim the cycle and ask Stripe for nothing: Stripe charges it on its own schedule. */
  | { kind: "wait"; index: number }
  /** Claim the cycle and pay its open invoice, once. */
  | { kind: "pay"; index: number; invoiceId: string };

const SELECTOR = ["subscriptionBillingAttemptInput", "billingCycleSelector"];
const refuse = (field: string[], message: string, code: string): Refusal => ({ kind: "refuse", field, message, code });

/**
 * The contract's unpaid invoice: the one invoice with a failed or challenged attempt and no success, when it is certainly the invoice of cycle
 * `cyclesBilled`. "ambiguous": more than one, or a later invoice was paid after it failed, so its cycle is not known.
 */
function unpaidInvoice(attempts: readonly AttemptRow[]): string | null | "ambiguous" {
  const paid = new Set(attempts.filter((a) => a.status === "success").map((a) => a.stripeInvoiceId));
  const unpaid = [...new Set(attempts.filter((a) => a.status !== "success" && !paid.has(a.stripeInvoiceId)).map((a) => a.stripeInvoiceId))];
  if (unpaid.length === 0) return null;
  if (unpaid.length > 1) return "ambiguous";
  const firstFailure = Math.min(...attempts.filter((a) => a.stripeInvoiceId === unpaid[0]).map((a) => a.attemptedAt.getTime()));
  return attempts.some((a) => a.status === "success" && a.attemptedAt.getTime() > firstFailure) ? "ambiguous" : unpaid[0];
}

/** The success attempt of a paid cycle: the k-th success, when every paid cycle has one. */
function paidAttempt(c: ContractRow, attempts: readonly AttemptRow[], index: number): AttemptRow | undefined {
  const successes = attempts.filter((a) => a.status === "success").sort((a, b) => a.attemptedAt.getTime() - b.attemptedAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime());
  return successes.length === c.cyclesBilled ? successes[index] : undefined;
}

/** Why a contract in this status is not billed, or null when it is active. */
function statusRefusal(c: ContractRow) {
  const contract = ["subscriptionContractId"];
  if (c.status === "cancelled" || c.status === "expired" || c.status === "failed") return refuse(contract, `This subscription is ${c.status}`, "CONTRACT_TERMINATED");
  if (c.status === "paused") return refuse(contract, "This subscription is paused", "CONTRACT_PAUSED");
  if (c.status !== "active") return refuse(contract, `This subscription is ${c.status}`, "INVALID");
  return null;
}

/** What a call for the selected cycle (or the current one) does. Pure: the caller reads the rows, under the contract's lock when it will write. */
export function planCycle(c: ContractRow, attempts: readonly AttemptRow[], claims: readonly CycleChargeRow[], selector: CycleSelector | null, now: Date): CyclePlan {
  const contract = ["subscriptionContractId"];
  if (c.billingEngine !== "stripe_billing") return refuse(contract, "This contract is not billed by Stripe", "INVALID");
  const inactive = statusRefusal(c);
  if (inactive) return inactive;
  const open = unpaidInvoice(attempts);
  const billed = c.cyclesBilled;
  const cycles = cyclesOf(c, CYCLE_HORIZON);

  let index: number;
  if (selector?.index != null) index = selector.index;
  else if (selector?.date != null) {
    // While an invoice is unpaid, cyclesOf may date its cycle by the next period (Stripe moved the period on): only its index names it surely.
    if (open !== null) return refuse(SELECTOR, `This subscription has an unpaid invoice: only its billing cycle (${billed}) can be billed, by its index`, "CYCLE_START_DATE_OUT_OF_RANGE");
    const at = new Date(selector.date).getTime();
    const hit = cycles.find((x) => x.at.getTime() <= at && at < addInterval(x.at, c.billingInterval, c.billingIntervalCount).getTime());
    if (!hit) return refuse(SELECTOR, "No upcoming billing cycle holds this date", "CYCLE_START_DATE_OUT_OF_RANGE");
    index = hit.index;
  } else {
    const next = cycles.find((x) => !x.skipped);
    if (open === null && !next) return refuse(contract, "This subscription has no billing cycle to bill", "INVALID");
    index = open === null ? next!.index : billed;
  }

  const claim = claims.find((x) => x.cycleIndex === index);
  if (claim) return { kind: "claimed", claim };
  if (index < billed) {
    const attempt = paidAttempt(c, attempts, index);
    return attempt ? { kind: "paid", attempt } : refuse(SELECTOR, "This billing cycle is already billed", "INVALID");
  }
  if (open === "ambiguous") return refuse(contract, "This subscription has more than one unpaid invoice: Stripe retries them on its own schedule", "INVALID");
  if (open !== null) {
    if (index !== billed) return refuse(SELECTOR, `This subscription has an unpaid invoice: only its billing cycle (${billed}) can be billed`, "CYCLE_INDEX_OUT_OF_RANGE");
    const holder = claims.find((x) => x.stripeInvoiceId === open);
    if (holder) return { kind: "claimed", claim: holder };
    // Stripe voids invoices while it holds a skip: nothing is paid then.
    if (skipHeld(c, now)) return refuse(contract, "This subscription has a skipped billing cycle ahead", "BILLING_CYCLE_SKIPPED");
    return { kind: "pay", index, invoiceId: open };
  }
  const x = cycles.find((y) => y.index === index);
  if (!x) return refuse(SELECTOR, "No upcoming billing cycle has this index", "CYCLE_INDEX_OUT_OF_RANGE");
  if (x.skipped) return refuse(SELECTOR, "This billing cycle is skipped", "BILLING_CYCLE_SKIPPED");
  if (x.at.getTime() > now.getTime() + EARLIEST_BEFORE_MS) {
    return refuse(SELECTOR, "A billing cycle cannot be billed more than 24 hours before its expected date", "BILLING_CYCLE_CHARGE_BEFORE_EXPECTED_DATE");
  }
  return { kind: "wait", index };
}

const thrown = (r: Refusal): never => {
  throw new WriteError(422, r.message, [{ field: r.field, message: r.message, code: r.code }]);
};

async function contractRows(q: Queryable, orgId: string, contractId: string) {
  const a = cm.subscriptionBillingAttempts;
  const s = cm.subscriptionCycleCharges;
  const attempts = await q.select().from(a).where(and(eq(a.orgId, orgId), eq(a.contractId, contractId))).orderBy(asc(a.createdAt), asc(a.id));
  const claims = await q.select().from(s).where(and(eq(s.orgId, orgId), eq(s.contractId, contractId)));
  return { attempts, claims };
}

/** Plans a Stripe subscription cycle read-only and resolves the unpaid invoice target (id, recorded amount, currency) for governance pinning. */
export async function findStripeInvoiceTarget(
  q: Queryable,
  orgId: string,
  c: ContractRow,
  selector: CycleSelector | null,
  now = new Date(),
): Promise<{ readonly cycleIndex: number; readonly target: ExpectedInvoiceTarget } | null> {
  if (c.billingEngine !== "stripe_billing") return null;
  const { attempts, claims } = await contractRows(q, orgId, c.id);
  const planned = planCycle(c, attempts, claims, selector, now);
  let cycleIndex: number;
  let invoiceId: string | null;
  if (planned.kind === "pay") {
    cycleIndex = planned.index;
    invoiceId = planned.invoiceId;
  } else if (planned.kind === "claimed" && planned.claim.stripeInvoiceId) {
    cycleIndex = planned.claim.cycleIndex;
    invoiceId = planned.claim.stripeInvoiceId;
  } else {
    return null;
  }
  const latest = [...attempts]
    .reverse()
    .find((a) => a.stripeInvoiceId === invoiceId && a.currency.toUpperCase() === c.currency.toUpperCase());
  if (!latest) return null;
  return {
    cycleIndex,
    target: {
      invoiceId,
      amountMinor: latest.amountMinor.toString(),
      currency: latest.currency.toUpperCase(),
    },
  };
}

const idOf = (ref: string | { id: string } | null | undefined) => (typeof ref === "string" ? ref : ref?.id ?? null);

/** Why Stripe's invoice is not one to pay from here, or null: it must be open, a cycle invoice of this contract's subscription, in its currency (and match approved monetary terms when pinned). */
async function notPayable(
  stripe: StripePort,
  c: ContractRow,
  invoiceId: string,
  expectedTarget?: ExpectedInvoiceTarget | null,
): Promise<{ status: string | null; why: string | null; termsChanged?: boolean }> {
  const inv = await stripe.retrieveInvoice(invoiceId, STRIPE_CLIENT_CALL);
  const subscription = idOf(inv.parent?.subscription_details?.subscription) ?? idOf((inv as { subscription?: string | { id: string } | null }).subscription);
  const invCurrency = (inv.currency ?? "").toUpperCase();
  const why = inv.status !== "open" ? `is ${inv.status ?? "in no state"}, not open`
    : inv.billing_reason !== "subscription_cycle" ? "is not a billing cycle's invoice"
    : subscription !== c.stripeSubscriptionId ? "is not this subscription's"
    : invCurrency !== c.currency.toUpperCase() ? `is in ${invCurrency}, not ${c.currency}` : null;
  if (why) return { status: inv.status ?? null, why };
  if (expectedTarget) {
    const raw = inv as { amount_remaining?: unknown; amount_due?: unknown };
    const liveMinor =
      typeof raw.amount_remaining === "number" && Number.isSafeInteger(raw.amount_remaining) && raw.amount_remaining >= 0
        ? raw.amount_remaining
        : typeof raw.amount_due === "number" && Number.isSafeInteger(raw.amount_due) && raw.amount_due >= 0
          ? raw.amount_due
          : null;
    if (
      invoiceId !== expectedTarget.invoiceId ||
      invCurrency !== expectedTarget.currency.toUpperCase() ||
      liveMinor === null ||
      BigInt(liveMinor).toString() !== expectedTarget.amountMinor
    ) {
      return {
        status: inv.status ?? null,
        why: `changed from approved monetary terms (${expectedTarget.amountMinor} ${expectedTarget.currency})`,
        termsChanged: true,
      };
    }
  }
  return { status: inv.status ?? null, why: null };
}

/** Refuses unless Stripe holds the invoice open, as a cycle invoice of this contract's subscription, in its currency (and matching pinned amount/currency). A read: it charges nothing. */
async function checkOpenInvoice(stripe: StripePort, c: ContractRow, invoiceId: string, expectedTarget?: ExpectedInvoiceTarget | null): Promise<void> {
  const { why, termsChanged } = await notPayable(stripe, c, invoiceId, expectedTarget);
  if (termsChanged) throw new WriteError(409, `Stripe's invoice ${invoiceId} ${why}. Request a fresh approval.`);
  if (why) thrown(refuse(["subscriptionContractId"], `Stripe's invoice ${invoiceId} for this billing cycle ${why}: it is not paid from here`, "INVALID"));
}

/** A card refusal Stripe answered the pay call with: the charge was refused, and Stripe sends invoice.payment_failed. */
const cardRefusal = (error: unknown) => {
  const e = error as { type?: string; code?: string; decline_code?: string; message?: string } | null;
  return e?.type === "StripeCardError" ? { code: e.code ?? "card_declined", declineCode: e.decline_code ?? null, message: e.message ?? "The card was declined" } : null;
};

type RetryRow = typeof cm.subscriptionCycleChargeAttempts.$inferSelect;
/** One attempt of a claimed cycle: the claim itself (attempt 0) or a retry's row. */
type Attempt = { number: number; id: string; key: string; createdAt: Date; paySentAt: Date | null; payUnansweredAt: Date | null; payErrorCode: string | null };
/** A pay call to make once its transaction committed: the invoice, the Stripe key, and the row that records how it went. */
type Send = { invoiceId: string; stripeKey: string; row: { table: "claim" | "retry"; id: string }; made: boolean };

/** A pay call sent this long ago with no answer and no outcome is taken for lost (a crash): the next call sends it again with the same key. */
const PAY_LOST_MS = 2 * 60_000;

const asAttempt = (claim: CycleChargeRow): Attempt => ({ number: 0, id: claim.id, key: claim.idempotencyKey, createdAt: claim.createdAt, paySentAt: claim.paySentAt, payUnansweredAt: claim.payUnansweredAt, payErrorCode: claim.payErrorCode });
const retryAttempt = (r: RetryRow): Attempt => ({ number: r.attemptNumber, id: r.id, key: r.idempotencyKey, createdAt: r.createdAt, paySentAt: r.paySentAt, payUnansweredAt: r.payUnansweredAt, payErrorCode: r.payErrorCode });
/** The Stripe key of an attempt's pay call: the cycle's for attempt 0 (as before retries existed), the claim's and its number for a retry. */
const stripeKeyOf = (claim: CycleChargeRow, a: Attempt) => a.number === 0 ? `bill-cycle-${claim.contractId}-${claim.cycleIndex}` : `bill-cycle-${claim.id}-${a.number}`;

/**
 * A call for a cycle that is claimed already, under the contract's lock (DESIGN-retry.md). L is the claim's latest attempt.
 *   not paid; L's pay unanswered, or sent long ago    -> L's pay again with L's own Stripe key
 *   the caller's key is an attempt's                  -> that attempt
 *   paid                                              -> L, nothing asked of Stripe
 *   L declined, or failed after it was made           -> Stripe's invoice read now: open -> attempt n+1 pays it; paid -> L; void -> refused
 *   otherwise (in flight, or waiting for events)      -> L
 */
async function retryClaimed(tx: Tx, stripe: StripePort, c: ContractRow, claim: CycleChargeRow, attempts: readonly AttemptRow[], input: BillCycleInput, originTime: Date | null, now: Date)
  : Promise<{ shownId: string; send: Send | null }> {
  const r = cm.subscriptionCycleChargeAttempts;
  const retries = await tx.select().from(r).where(and(eq(r.orgId, c.orgId), eq(r.claimId, claim.id))).orderBy(asc(r.attemptNumber));
  const all = [asAttempt(claim), ...retries.map(retryAttempt)];
  const last = all.at(-1)!;
  const rowOf = (a: Attempt) => ({ table: a.number === 0 ? "claim" as const : "retry" as const, id: a.id });
  const events = claim.stripeInvoiceId ? attempts.filter((a) => a.contractId === claim.contractId && a.stripeInvoiceId === claim.stripeInvoiceId) : [];
  const paid = events.some((a) => a.status === "success");
  const failedSince = events.some((a) => a.status !== "success" && a.createdAt >= last.createdAt);
  const own = all.find((a) => a.key === input.idempotencyKey);
  if (!paid && claim.stripeInvoiceId && last.paySentAt && !last.payErrorCode && !failedSince
    && (last.payUnansweredAt || now.getTime() - last.paySentAt.getTime() > PAY_LOST_MS)) {
    if (input.expectedInvoiceTarget) {
      const { status, why, termsChanged } = await notPayable(stripe, c, claim.stripeInvoiceId, input.expectedInvoiceTarget);
      if (status === "paid") return { shownId: (own ?? last).id, send: null };
      if (termsChanged) throw new WriteError(409, `Stripe's invoice ${claim.stripeInvoiceId} ${why}. Request a fresh approval.`);
      if (why) thrown(refuse(["subscriptionContractId"], `Stripe's invoice ${claim.stripeInvoiceId} for this billing cycle ${why}: it is not paid from here`, "INVALID"));
    }
    await markSent(tx, c.orgId, rowOf(last), now);
    return { shownId: (own ?? last).id, send: { invoiceId: claim.stripeInvoiceId, stripeKey: stripeKeyOf(claim, last), row: rowOf(last), made: false } };
  }
  if (own) return { shownId: own.id, send: null };
  if (paid || !claim.stripeInvoiceId || !(last.payErrorCode || failedSince)) return { shownId: last.id, send: null };
  const { status, why, termsChanged } = await notPayable(stripe, c, claim.stripeInvoiceId, input.expectedInvoiceTarget);
  if (status === "paid") return { shownId: last.id, send: null };
  if (termsChanged) throw new WriteError(409, `Stripe's invoice ${claim.stripeInvoiceId} ${why}. Request a fresh approval.`);
  if (status === "void") thrown(refuse(["subscriptionContractId"], "Stripe voided this billing cycle's invoice: it is not paid from here", "INVALID"));
  if (why) thrown(refuse(["subscriptionContractId"], `Stripe's invoice ${claim.stripeInvoiceId} for this billing cycle ${why}: it is not paid from here`, "INVALID"));
  const [made] = await tx.insert(r).values({
    orgId: c.orgId, id: randomUUIDv7(), claimId: claim.id, contractId: c.id, attemptNumber: last.number + 1, idempotencyKey: input.idempotencyKey, originTime,
    paySentAt: now, createdAt: now,
  }).returning();
  const next = retryAttempt(made);
  return { shownId: next.id, send: { invoiceId: claim.stripeInvoiceId, stripeKey: stripeKeyOf(claim, next), row: rowOf(next), made: true } };
}

/** Marks an attempt's pay call as sent (again): a call that finds it so, within PAY_LOST_MS, does not send it too. */
async function markSent(q: Queryable, orgId: string, row: Send["row"], now: Date) {
  const t = row.table === "claim" ? cm.subscriptionCycleCharges : cm.subscriptionCycleChargeAttempts;
  await q.update(t).set({ paySentAt: now, payUnansweredAt: null }).where(and(eq(t.orgId, orgId), eq(t.id, row.id)));
}

function changedBulkCycle(c: ContractRow, input: BillCycleInput, now: Date) {
  const target = input.bulkTarget;
  return target && (target.engine !== c.billingEngine || target.version !== c.version || target.expectedAt !== c.nextBillingAt?.toISOString()
    || input.selector?.index !== c.cyclesBilled || skipHeld(c, now) || (input.app !== undefined && input.app !== c.appId));
}

/**
 * The pay call, after the transaction that claimed the cycle (or made the retry) committed: under the contract's lock again, so a cancel or pause
 * committed in between is seen and one that comes later waits for the pay. A contract no longer active is refused; a claim or retry this call made
 * is released (its pay was never sent), so nothing shows an attempt that was not made.
 */
async function payUnderLock(db: Db, stripe: StripePort, orgId: string, input: BillCycleInput, send: Send, now: Date): Promise<void> {
  const { contractId } = input;
  const t = cm.subscriptionContracts;
  const refused = await withTx(db, async (tx) => {
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, contractId))).for("update");
    const why = !c ? refuse(["subscriptionContractId"], "Subscription contract does not exist", "CONTRACT_NOT_FOUND")
      : changedBulkCycle(c, input, now) ? refuse(["billingAttemptExpectedDateRange"], "The selected billing cycle changed", "INVALID")
      : statusRefusal(c);
    if (why) {
      if (send.made) {
        const r = send.row.table === "claim" ? cm.subscriptionCycleCharges : cm.subscriptionCycleChargeAttempts;
        await tx.delete(r).where(and(eq(r.orgId, orgId), eq(r.id, send.row.id)));
      }
      return why;
    }
    await sendPay(tx, stripe, orgId, send, now);
    return null;
  }, { orgId });
  if (refused) thrown(refused);
}

/**
 * The pay call itself. A decline is kept on its row (the attempt shows it at once); a call that ended with no answer is marked so, and the next
 * call for the cycle sends it again with the same key. Any outcome comes from Stripe's events.
 */
async function sendPay(db: Queryable, stripe: StripePort, orgId: string, send: Send, now: Date): Promise<void> {
  const t = send.row.table === "claim" ? cm.subscriptionCycleCharges : cm.subscriptionCycleChargeAttempts;
  const mine = and(eq(t.orgId, orgId), eq(t.id, send.row.id));
  try {
    await stripe.payInvoice(send.invoiceId, send.stripeKey, STRIPE_CLIENT_CALL);
  } catch (error) {
    const refused = cardRefusal(error);
    const e = error as { type?: string } | null;
    if (refused) {
      await db.update(t).set({ payErrorCode: refused.code, payDeclineCode: refused.declineCode, payErrorMessage: refused.message }).where(and(mine, isNull(t.payErrorCode)));
    } else if (e?.type !== "StripeInvalidRequestError") {
      // No answer: the charge may or may not have been made. Stripe's events say which; the next call sends the same pay again (same key).
      logger.warn("subscription.cycle_pay_unanswered", { orgId, row: send.row.id, error: String((error as Error)?.message ?? error) });
      await db.update(t).set({ payUnansweredAt: now }).where(mine);
    } else {
      // Stripe refused the request itself (the invoice is paid or not payable): nothing was charged by this call; the outcome comes from the events.
      logger.warn("subscription.cycle_pay_refused", { orgId, row: send.row.id, error: String((error as Error)?.message ?? error) });
    }
  }
}

/**
 * The claim of one cycle of a contract. Callers hold the contract's lock and have planned the cycle as unclaimed; the unique key on
 * (org, contract, cycle index) (db/0743) refuses a second claim of a cycle all the same.
 */
export async function insertClaim(tx: Tx, row: Omit<typeof cm.subscriptionCycleCharges.$inferInsert, "id">): Promise<CycleChargeRow> {
  const t = cm.subscriptionContracts;
  const [contract] = await tx.select({ engine: t.billingEngine }).from(t)
    .where(and(eq(t.orgId, row.orgId), eq(t.id, row.contractId))).for("share");
  if (!contract || contract.engine !== (row.billingEngine ?? "stripe_billing")
    || (contract.engine === "archway_mit" && row.stripeInvoiceId != null)) throw new WriteError(409, "Billing engine mismatch");
  const [claim] = await tx.insert(cm.subscriptionCycleCharges).values({ ...row, id: randomUUIDv7() }).returning();
  return claim;
}

/**
 * Claims a contract's billing cycle and pays its open invoice once, or waits for Stripe's schedule; a call for a claimed cycle may retry it
 * (retryClaimed). Returns the attempt to show, or the success attempt of a cycle paid already. A refusal changes nothing.
 */
export async function billCycle(db: Db, stripe: StripePort | undefined, orgId: string, input: BillCycleInput, now = new Date(),
  gateway?: PaymentGatewayPort | ((orgId: string) => ReadonlyMap<string, PaymentGatewayPort>), tax?: TaxProviderPort): Promise<{ claimId: string } | { attemptId: string }> {
  const t = cm.subscriptionContracts;
  const originTime = input.originTime === null ? null : new Date(input.originTime);
  const target = input.bulkTarget;
  const changed = () => new WriteError(409, "The selected billing cycle changed");
  const decide = async (q: Queryable, c: ContractRow | undefined) => {
    if (!c) return { plan: refuse(["subscriptionContractId"], "Subscription contract does not exist", "CONTRACT_NOT_FOUND"), attempts: [] };
    // Before Stripe is read, and again under the lock.
    requireOwner(input.app, c);
    if (changedBulkCycle(c, input, now)) throw changed();
    if (originTime && originTime < c.createdAt) {
      return { plan: refuse(["subscriptionBillingAttemptInput", "originTime"], "Origin time is before the contract was created", "ORIGIN_TIME_BEFORE_CONTRACT_CREATION"), attempts: [] };
    }
    if (input.mitTarget != null) throw changed();
    const { attempts, claims } = await contractRows(q, orgId, c.id);
    const plan = planCycle(c, attempts, claims, input.selector, now);
    // Never turn a second bulk submission into a retry of an unanswered payment or a newly outstanding invoice.
    if (target && plan.kind !== "refuse" && (plan.kind === "claimed" || plan.kind === "paid"
      || target.invoiceId !== (plan.kind === "pay" ? plan.invoiceId : null))) throw changed();
    if (input.expectedInvoiceTarget != null && plan.kind !== "refuse") {
      const expectedId = input.expectedInvoiceTarget.invoiceId;
      const matched =
        (plan.kind === "pay" && plan.invoiceId === expectedId) ||
        (plan.kind === "claimed" && plan.claim.stripeInvoiceId === expectedId) ||
        (plan.kind === "paid" && plan.attempt.stripeInvoiceId === expectedId);
      if (!matched) {
        throw new WriteError(409, "The subscription's unpaid invoice changed while this attempt was made. Try again.");
      }
    }
    return { plan, attempts };
  };

  // Stripe is read before the lock for a new claim; the plan is decided again under the lock, and only the invoice read here is paid. Every
  // transaction binds the shop's org, so hosted row-level security (db/activation/tenant_rls.sql) shows its rows.
  const { seen, plan: first } = await withTx(db, async (tx) => {
    const [row] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId)));
    if (row?.billingEngine === "archway_mit") {
      requireOwner(input.app, row);
      if (changedBulkCycle(row, input, now) || input.expectedInvoiceTarget != null) throw changed();
      if (originTime && originTime < row.createdAt) throw new WriteError(422, "Origin time is before the contract was created");
      return { seen: row, plan: null };
    }
    return { seen: row, plan: (await decide(tx, row)).plan };
  }, { orgId, accessMode: "read only" });
  if (first === null) {
    const selected = typeof gateway === "function" ? gateway(orgId).get(seen.merchantAccountId ?? "") : gateway;
    if (!selected) throw new WriteError(503, "No payment gateway for this subscription");
    if (input.selector?.date != null) {
      const at = new Date(input.selector.date);
      if (!seen.nextBillingAt || !(seen.nextBillingAt <= at && at < addInterval(seen.nextBillingAt, seen.billingInterval, seen.billingIntervalCount))) {
        throw new WriteError(409, "The billing cycle date changed");
      }
    }
    return billMitCycle(db, orgId, seen.id, selected, now, input.app, input.selector?.index ?? seen.cyclesBilled, tax, target, input.mitTarget ?? undefined);
  }
  requireStripeBilling(stripe);
  if (first.kind === "refuse") thrown(first);
  if (first.kind === "pay") await checkOpenInvoice(stripe, seen, first.invoiceId, input.expectedInvoiceTarget);

  const made = await withTx(db, async (tx): Promise<{ attemptId: string } | { shownId: string; send: Send | null }> => {
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, input.contractId))).for("update");
    const { plan, attempts } = await decide(tx, c);
    if (plan.kind === "refuse") return thrown(plan);
    if (plan.kind === "paid") return { attemptId: plan.attempt.id };
    if (plan.kind === "claimed") return retryClaimed(tx, stripe, c, plan.claim, attempts, input, originTime, now);
    if (plan.kind === "pay" && (first.kind !== "pay" || first.invoiceId !== plan.invoiceId)) {
      throw new WriteError(409, "The subscription's unpaid invoice changed while this attempt was made. Try again.");
    }
    const claim = await insertClaim(tx, {
      ...routeColumns(c), providerInvoiceId: plan.kind === "pay" ? plan.invoiceId : null,
      orgId, contractId: c.id, cycleIndex: plan.index, idempotencyKey: input.idempotencyKey, originTime,
      stripeInvoiceId: plan.kind === "pay" ? plan.invoiceId : null, paySentAt: plan.kind === "pay" ? now : null, createdAt: now,
    });
    return { shownId: claim.id, send: plan.kind === "pay" ? { invoiceId: plan.invoiceId, stripeKey: stripeKeyOf(claim, asAttempt(claim)), row: { table: "claim", id: claim.id }, made: true } : null };
  }, { orgId });
  if ("attemptId" in made) return made;
  if (made.send) await payUnderLock(db, stripe, orgId, input, made.send, now);
  return { claimId: made.shownId };
}

/**
 * In the event's transaction, under the contract's lock: a claim of the cycle an invoice bills, that waited for Stripe's schedule, takes that invoice.
 * `cycle`: the cycle the invoice bills (the contract's `cyclesBilled` before it is paid). An invoice already claimed stays with its claim.
 */
export async function linkCycleCharge(tx: Tx, orgId: string, contractId: string, invoiceId: string, cycle: number): Promise<void> {
  const s = cm.subscriptionCycleCharges;
  const [held] = await tx.select({ id: s.id }).from(s).where(and(eq(s.orgId, orgId), eq(s.contractId, contractId), eq(s.billingEngine, "stripe_billing"), eq(s.stripeInvoiceId, invoiceId)));
  if (held) return;
  await tx.update(s).set({ stripeInvoiceId: invoiceId, providerInvoiceId: invoiceId })
    .where(and(eq(s.orgId, orgId), eq(s.contractId, contractId), eq(s.billingEngine, "stripe_billing"), eq(s.cycleIndex, cycle), isNull(s.stripeInvoiceId)));
}

/**
 * Whether an attempt is the claim's outcome, so the APIs show it as the claim: its invoice's success, or a failure Stripe reported after the claim was
 * made. A failure of the invoice from before the claim (the renewal that left it unpaid) stays an attempt of its own.
 */
export const claimTakes = (claim: CycleChargeRow, a: AttemptRow) => claim.billingEngine === "archway_mit"
  ? a.billingEngine === "archway_mit" && a.contractId === claim.contractId && a.cycleChargeId === claim.id
  : claim.stripeInvoiceId !== null && a.contractId === claim.contractId
  && a.stripeInvoiceId === claim.stripeInvoiceId && (a.status === "success" || a.createdAt >= claim.createdAt);

/** A claimed cycle's attempts, as the APIs show them: the claim (attempt 0), then each retry, in order. */
export type ShownClaimAttempt = { id: string; idempotencyKey: string; createdAt: Date };

/**
 * Which of a claim's attempts (in order) an invoice event's attempt that the claim takes belongs to: a success to the latest; a failure to the latest
 * made at or before it.
 */
export function ownerIndex(mine: readonly ShownClaimAttempt[], a: AttemptRow): number {
  if (a.billingEngine === "archway_mit") return a.attemptNumber ?? 0;
  if (a.status === "success") return mine.length - 1;
  let at = 0;
  for (let i = 0; i < mine.length; i++) if (mine[i].createdAt <= a.createdAt) at = i;
  return at;
}

/** The attempt shown for an invoice event's attempt: the claim or the retry it belongs to, if a claim takes it. */
export async function claimOfAttempt(q: Queryable, a: AttemptRow): Promise<ShownClaimAttempt | undefined> {
  const s = cm.subscriptionCycleCharges;
  const r = cm.subscriptionCycleChargeAttempts;
  const key = a.billingEngine === "archway_mit" ? a.cycleChargeId && eq(s.id, a.cycleChargeId) : a.stripeInvoiceId && eq(s.stripeInvoiceId, a.stripeInvoiceId);
  if (!key) return undefined;
  const [claim] = await q.select().from(s).where(and(eq(s.orgId, a.orgId), eq(s.contractId, a.contractId), key));
  if (!claim || !claimTakes(claim, a)) return undefined;
  const retries = await q.select().from(r).where(and(eq(r.orgId, a.orgId), eq(r.claimId, claim.id))).orderBy(asc(r.attemptNumber));
  const mine = [claim, ...retries];
  return mine[ownerIndex(mine, a)];
}
