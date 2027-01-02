import { createHash, randomUUIDv7, timingSafeEqual } from "node:crypto";
import { and, eq, lte } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { recordSaleTax } from "../checkout/tax-sale.ts";
import { lockHolders } from "../customer/holders.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  type BulkCycleTarget, subscriptionContracts as contracts, subscriptionCycleCharges as claims, subscriptionCycleChargeAttempts as retries,
  subscriptionBillingAttempts as attempts, paymentAccounts, paymentSnapshots, orders, outbox, providerOperations,
} from "../db/schema.ts";
import { routeColumns } from "../payments/events.ts";
import { isLivePaymentsAllowed, type PaymentGatewayPort, type Payment, type Route } from "../payments/port.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { logger } from "../ops/log.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { keyedDigest } from "../shop/secrets.ts";
import type { TaxProviderPort } from "../tax/port.ts";
import { addInterval, queueContractEvent, queueContractTransition, skipHeld, type ContractRow } from "./contracts.ts";
import { requireMitMethod } from "./mit-consent.ts";
import { type MitQuote, previewMitTax, quoteMitTax, prepareMitSnapshot, hasMitStock, createMitOrder, mitTotal, mitQuoteUsable } from "./mit-order.ts";
import { requireOwner } from "./ownership.ts";

export type ClaimState = "ready" | "claimed" | "sent" | "unknown" | "challenged" | "retry_due" | "paid" | "failed" | "skipped";
/** Pinned MIT cycle snapshot, billing revision, and monetary total carried from governance approval into payment dispatch. */
export type MitCycleTarget = {
  readonly snapshotId: string;
  readonly billingRevision: number;
  readonly totalMinor: string;
  readonly currency: string;
};
type Claim = typeof claims.$inferSelect;
type Locked = {
  tx: Tx; c: ContractRow; claim: Claim; now: Date;
  afterCommit?: { kind: "duplicate" } | { kind: "tax"; tax: TaxProviderPort; checkoutId: string };
};
const engine = "archway_mit";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const mitAttemptKey = (claim: Claim) => claim.attemptNumber ? digest(`${claim.idempotencyKey}:${claim.attemptNumber}`) : claim.idempotencyKey;
const contractWhere = (org: string, id: string) => and(eq(contracts.orgId, org), eq(contracts.id, id), eq(contracts.billingEngine, engine));
const claimWhere = (org: string, id: string) => and(eq(claims.orgId, org), eq(claims.id, id), eq(claims.billingEngine, engine));
const due = (c: ContractRow, now: Date) => c.status === "active" && c.nextBillingAt && c.nextBillingAt <= now &&
  !skipHeld(c, now) && !c.skippedDates.some(date => date.getTime() === c.nextBillingAt?.getTime());
const challengeLifetimeMs = 15 * 60_000;
const invalid = () => new WriteError(409, "MIT cycle is unavailable or has changed");

/** Reads a ready/existing frozen MIT snapshot for the current unbilled cycle so governance can pin its revision and total before approval. */
export async function findMitCycleTarget(q: Queryable, orgId: string, c: ContractRow, cycleIndex: number): Promise<MitCycleTarget | null> {
  if (c.billingEngine !== engine || cycleIndex !== c.cyclesBilled) return null;
  const [existing] = await q
    .select({ snapshotId: claims.snapshotId, billingRevision: claims.billingRevision, claimState: claims.claimState })
    .from(claims)
    .where(and(eq(claims.orgId, orgId), eq(claims.contractId, c.id), eq(claims.cycleIndex, cycleIndex), eq(claims.billingEngine, engine)))
    .limit(1);
  if (!existing?.snapshotId || existing.claimState === "paid" || existing.billingRevision !== c.billingRevision) return null;
  const [snapshot] = await q
    .select()
    .from(paymentSnapshots)
    .where(and(eq(paymentSnapshots.orgId, orgId), eq(paymentSnapshots.id, existing.snapshotId)))
    .limit(1);
  if (!snapshot || snapshot.currency !== c.currency) return null;
  const money = snapshot.money as { contractId?: unknown; cycleIndex?: unknown; totalMinor?: unknown } | null;
  if (!money || money.contractId !== c.id || money.cycleIndex !== cycleIndex) return null;
  return {
    snapshotId: existing.snapshotId,
    billingRevision: existing.billingRevision,
    totalMinor: mitTotal(snapshot).toString(),
    currency: snapshot.currency,
  };
}

async function assertMitTargetMatches(tx: Tx, c: ContractRow, claim: Claim | undefined, mitTarget: MitCycleTarget, now: Date, tax?: TaxProviderPort): Promise<void> {
  if (
    !claim ||
    claim.snapshotId !== mitTarget.snapshotId ||
    claim.billingRevision !== mitTarget.billingRevision ||
    c.billingRevision !== mitTarget.billingRevision ||
    c.currency !== mitTarget.currency
  ) {
    throw invalid();
  }
  const snapshot = await snapshotOf({ tx, c, claim, now });
  if (snapshot.currency !== mitTarget.currency || mitTotal(snapshot).toString() !== mitTarget.totalMinor) {
    throw invalid();
  }
  if (claim.claimState !== "paid" && !mitQuoteUsable(snapshot, tax, now)) {
    throw invalid();
  }
}

async function existingCycle(tx: Tx, c: ContractRow, now: Date, tax: TaxProviderPort | undefined, mode: "preview" | "lock") {
  const query = tx.select().from(claims).where(and(eq(claims.orgId, c.orgId), eq(claims.contractId, c.id),
    eq(claims.cycleIndex, c.cyclesBilled), eq(claims.billingEngine, engine)));
  const [existing] = await (mode === "lock" ? query.for("update") : query);
  if (existing && (existing.claimState !== "ready" || existing.attemptNumber > 0)) return { existing, reusable: true };
  if (existing?.snapshotId && existing.billingRevision === c.billingRevision) {
    const snapshot = await snapshotOf({ tx, c, claim: existing, now });
    if (mitQuoteUsable(snapshot, tax, now)) return { existing, reusable: true };
  }
  return { existing, reusable: false };
}

async function prepare(tx: Tx, c: ContractRow, now: Date, tax?: TaxProviderPort, quote?: MitQuote) {
  const { orgId, id: contractId, cyclesBilled: cycleIndex, billingRevision } = c;
  if (!due(c, now)) return null;
  const { existing, reusable } = await existingCycle(tx, c, now, tax, "lock");
  if (reusable) return existing;
  await requireMitMethod(tx, orgId, c, now);
  const snapshot = await hasMitStock(tx, orgId, c) ? await prepareMitSnapshot(tx, c, tax, now, quote) : null;
  const values = { snapshotId: snapshot?.id ?? null, billingRevision, originTime: c.nextBillingAt };
  if (existing) {
    const [updated] = await tx.update(claims).set(values).where(claimWhere(orgId, existing.id)).returning();
    return updated;
  }
  const [claim] = await tx.insert(claims).values({
    ...routeColumns(c), ...values, orgId, id: randomUUIDv7(), contractId, cycleIndex, billingEngine: engine,
    claimState: "ready", claimFence: 0, createdAt: now, idempotencyKey: digest(`mit:${orgId}:${contractId}:${cycleIndex}`),
  }).returning();
  return claim;
}

const candidate = { id: contracts.id, customerId: contracts.customerId, revision: contracts.billingRevision, index: contracts.cyclesBilled };
type Candidate = { id: string; customerId: string; revision: number; index: number };
const elapsed = (deadline?: number) => deadline !== undefined && Date.now() >= deadline;

async function claimCandidate(db: Db, orgId: string, row: Candidate, now: Date, tax: TaxProviderPort | undefined,
  options: { scheduled: true; deadline?: number } | { scheduled: false; app?: string; cycleIndex?: number; bulkTarget?: BulkCycleTarget; mitTarget?: MitCycleTarget }) {
  const { id, customerId, revision, index } = row;
  const deadline = options.scheduled ? options.deadline : undefined;
  const where = and(contractWhere(orgId, id), eq(contracts.customerId, customerId));
  const unchanged = (c: ContractRow) => c.billingRevision === revision && c.cyclesBilled === index;
  let quote: MitQuote | undefined;
  if (tax && tax.id !== "none" && (options.scheduled || !options.mitTarget)) {
    const invoice = await db.transaction(async tx => {
      const [c] = await tx.select().from(contracts).where(where);
      if (!c || !unchanged(c) || !due(c, now)) return;
      if (!options.scheduled) {
        requireOwner(options.app, c);
        if (options.cycleIndex !== undefined && options.cycleIndex !== index) return;
      }
      if ((await existingCycle(tx, c, now, tax, "preview")).reusable) return;
      await requireMitMethod(tx, orgId, c, now, "preview");
      if (await hasMitStock(tx, orgId, c)) return previewMitTax(tx, c, tax, now);
    }, { accessMode: "read only" });
    if (invoice && !elapsed(deadline)) quote = await quoteMitTax(db, orgId, tax, invoice, deadline);
  }
  if (elapsed(deadline)) return null;
  return db.transaction(async tx => {
    await lockHolders(tx, orgId, { ids: [customerId] });
    const [c] = await tx.select().from(contracts).where(where).for("update", options.scheduled ? { skipLocked: true } : {});
    if (!c || elapsed(deadline)) return null;
    if (!options.scheduled) {
      requireOwner(options.app, c);
      const { cycleIndex, bulkTarget, mitTarget } = options;
      if (bulkTarget) {
        if (bulkTarget.version !== c.version || bulkTarget.expectedAt !== c.nextBillingAt?.toISOString() || cycleIndex !== c.cyclesBilled) throw invalid();
        const [current] = await tx.select({ id: claims.id }).from(claims).where(and(eq(claims.orgId, orgId),
          eq(claims.contractId, id), eq(claims.cycleIndex, c.cyclesBilled)));
        if (current) throw invalid();
      }
      if (cycleIndex !== undefined && cycleIndex !== c.cyclesBilled) {
        const [prior] = await tx.select().from(claims).where(and(eq(claims.orgId, orgId), eq(claims.contractId, id),
          eq(claims.cycleIndex, cycleIndex), eq(claims.billingEngine, engine), eq(claims.claimState, "paid")));
        if (prior && (!mitTarget || (prior.snapshotId === mitTarget.snapshotId && prior.billingRevision === mitTarget.billingRevision))) {
          return prior;
        }
        if (mitTarget) throw invalid();
        return null;
      }
      if (mitTarget) {
        const [existing] = await tx.select().from(claims).where(and(eq(claims.orgId, orgId),
          eq(claims.contractId, id), eq(claims.cycleIndex, c.cyclesBilled), eq(claims.billingEngine, engine))).for("update");
        await assertMitTargetMatches(tx, c, existing, mitTarget, now, tax);
        if (!due(c, now)) throw invalid();
        return existing!;
      }
    }
    return unchanged(c) ? prepare(tx, c, now, tax, quote) : null;
  });
}

export function claimMitCycle(db: Db, orgId: string, contractId: string, now: Date, tax?: TaxProviderPort, app?: string, cycleIndex?: number, bulkTarget?: BulkCycleTarget, mitTarget?: MitCycleTarget) {
  return withOrg(orgId, async () => {
    const [row] = await db.select(candidate).from(contracts).where(contractWhere(orgId, contractId));
    return row ? claimCandidate(db, orgId, row, now, tax, { scheduled: false, app, cycleIndex, bulkTarget, mitTarget }) : null;
  });
}

const CONCURRENCY = 8;
const SCAN_LIMIT = 500;
async function parallel<T>(rows: T[], concurrency: number, deadline: number | undefined, work: (row: T, i: number) => Promise<void>) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Invalid MIT concurrency");
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(rows.length, concurrency) }, async () => {
    while (next < rows.length && !elapsed(deadline)) {
      const i = next++;
      await work(rows[i], i);
    }
  }));
}

async function forDueMitCycles(db: Db, orgId: string, now: Date, tax: TaxProviderPort | undefined, concurrency: number,
  deadline: number | undefined, visit: (claim: Claim, i: number) => Promise<void>) {
  return withOrg(orgId, async () => {
    if (elapsed(deadline)) return;
    if ((await currentShopSettings(db, orgId)).subscriptions.billingAuthority === "external") {
      logger.info("mit.scheduler.skipped_external_authority", { orgId });
      return;
    }
    const dueWhere = and(eq(contracts.orgId, orgId), eq(contracts.billingEngine, engine),
      eq(contracts.status, "active"), lte(contracts.nextBillingAt, now));
    const rows = await db.select(candidate).from(contracts).where(dueWhere).orderBy(contracts.nextBillingAt, contracts.id).limit(SCAN_LIMIT);
    await parallel(rows, concurrency, deadline, async (row, i) => {
      try {
        const claim = await claimCandidate(db, orgId, row, now, tax, { scheduled: true, deadline });
        if (claim && !elapsed(deadline)) await visit(claim, i);
      } catch (error) {
        logger.warn("mit.claim.skipped", {
          orgId, contractId: row.id, reason: error instanceof WriteError ? "refused" : "prepare_failed",
        });
      }
    });
  });
}

export async function scanAndClaimDueMitCycles(db: Db, orgId: string, now: Date, tax?: TaxProviderPort, concurrency = CONCURRENCY, deadline?: number) {
  const result: Claim[] = [];
  await forDueMitCycles(db, orgId, now, tax, concurrency, deadline, async (claim, i) => { result[i] = claim; });
  return result.filter(Boolean);
}

export async function runDueMitCycles(db: Db, orgId: string, gateways: ReadonlyMap<string, PaymentGatewayPort>,
  now: Date, tax?: TaxProviderPort, deadline?: number, concurrency = CONCURRENCY) {
  if (elapsed(deadline)) return;
  // Cancellation can remove the contract from the due scan while a sender is down.
  const expired = await withOrg(orgId, () => db.select({ id: claims.id }).from(claims).where(and(
    eq(claims.orgId, orgId), eq(claims.billingEngine, engine), eq(claims.claimState, "sent"), lte(claims.leaseUntil, now)))
    .orderBy(claims.leaseUntil, claims.id).limit(SCAN_LIMIT));
  await parallel(expired, concurrency, deadline, async row => {
    try {
      await locked(db, orgId, row.id, now, async l => {
        if (l.claim.claimState === "sent" && l.claim.paySentAt && l.claim.leaseUntil && l.claim.leaseUntil <= now) await unanswered(l);
      });
    } catch {
      logger.warn("mit.expired_lease.failed", { orgId, claimId: row.id });
    }
  });
  await forDueMitCycles(db, orgId, now, tax, concurrency, deadline, async claim => {
    const gateway = claim.merchantAccountId && gateways.get(claim.merchantAccountId);
    if (!gateway || !["ready", "claimed", "retry_due"].includes(claim.claimState!)) return;
    try {
      await dispatchMitClaim(db, gateway, orgId, claim.id, deadline === undefined ? now : new Date(), tax, deadline);
    } catch {
      logger.warn("subscription.mit_dispatch_failed", { orgId, claimId: claim.id });
    }
  });
}

// Every writer follows the same order as customer erasure and contract edits.
function locked<T>(db: Db, orgId: string, id: string, now: Date, run: (l: Locked) => Promise<T>) {
  return withOrg(orgId, async () => {
    const { result, afterCommit } = await db.transaction(async tx => {
      const [peek] = await tx.select({ id: contracts.id, customer: contracts.customerId }).from(claims)
        .innerJoin(contracts, and(eq(contracts.orgId, orgId), eq(contracts.id, claims.contractId), eq(contracts.billingEngine, engine))).where(claimWhere(orgId, id));
      if (!peek) throw invalid();
      await lockHolders(tx, orgId, { ids: [peek.customer] });
      const [c] = await tx.select().from(contracts).where(contractWhere(orgId, peek.id)).for("update");
      const [claim] = await tx.select().from(claims).where(claimWhere(orgId, id)).for("update");
      if (!c || !claim || claim.contractId !== c.id || peek.customer !== c.customerId) throw invalid();
      const lockedClaim: Locked = { tx, c, claim, now };
      const result = await run(lockedClaim);
      return { result, afterCommit: lockedClaim.afterCommit };
    });
    if (afterCommit?.kind === "duplicate") throw invalid();
    if (afterCommit?.kind === "tax") {
      try {
        await recordSaleTax(db, afterCommit.tax, orgId, afterCommit.checkoutId);
      } catch {
        logger.warn("subscription.mit_tax_due", { orgId, orderId: id });
      }
    }
    return result;
  });
}

async function transition({ tx, claim }: Locked, claimState: ClaimState, patch: Partial<Claim> = {}) {
  const [row] = await tx.update(claims).set({ leaseUntil: null, nextAttemptAt: null, ...patch, claimState })
    .where(and(claimWhere(claim.orgId, claim.id), eq(claims.claimFence, claim.claimFence), eq(claims.claimState, claim.claimState!))).returning();
  if (!row) throw invalid();
  return row;
}

async function snapshotOf({ tx, claim }: Locked) {
  if (!claim.snapshotId) throw invalid();
  const [snapshot] = await tx.select().from(paymentSnapshots).where(and(eq(paymentSnapshots.orgId, claim.orgId), eq(paymentSnapshots.id, claim.snapshotId)));
  if (!snapshot) throw invalid();
  const money = snapshot.money as { contractId: string; cycleIndex: number };
  if (money.contractId !== claim.contractId || money.cycleIndex !== claim.cycleIndex) throw invalid();
  return snapshot;
}

async function checkRoute({ tx, c, claim }: Locked, route: Route) {
  if (route.orgId !== c.orgId || route.paymentProvider === "stripe" || [c, claim].some(row =>
    row.paymentProvider !== route.paymentProvider || row.providerAccountId !== route.accountId || row.merchantAccountId !== route.merchantAccountId)) throw invalid();
  const [account] = await tx.select().from(paymentAccounts).where(and(eq(paymentAccounts.orgId, route.orgId), eq(paymentAccounts.id, route.accountId)));
  if (!account || account.live !== route.live || (route.live && !isLivePaymentsAllowed(route.paymentProvider, process.env))) throw invalid();
}

async function unanswered(l: Locked) {
  const { tx, claim, now } = l;
  if (claim.attemptNumber) await tx.update(retries).set({ payUnansweredAt: now }).where(and(eq(retries.orgId, claim.orgId),
    eq(retries.claimId, claim.id), eq(retries.attemptNumber, claim.attemptNumber)));
  return transition(l, "unknown", { payUnansweredAt: now });
}

async function acquire(l: Locked, gateway: PaymentGatewayPort, tax?: TaxProviderPort) {
  const { c, claim, tx, now } = l;
  const { orgId, attemptNumber } = claim;
  const expired = claim.leaseUntil && claim.leaseUntil <= now;
  if (claim.claimState === "sent" && claim.paySentAt && expired) {
    await unanswered(l);
    return null;
  }
  const reclaim = claim.claimState === "claimed" && !claim.paySentAt && expired;
  if (!(reclaim || claim.claimState === "ready" || claim.claimState === "retry_due") || claim.paySentAt ||
    (claim.nextAttemptAt && claim.nextAttemptAt > now) || !claim.snapshotId || !due(c, now) || c.cyclesBilled !== claim.cycleIndex ||
    c.billingRevision !== claim.billingRevision || c.nextBillingAt?.getTime() !== claim.originTime?.getTime()) return null;
  await checkRoute(l, gateway.route);
  if (!gateway.capabilities.supportsVaultMit || !gateway.capabilities.supportedCurrencies.includes(c.currency)) throw invalid();
  const method = await requireMitMethod(tx, orgId, c, now);
  if (method.providerCustomerId !== c.providerCustomerId || method.sealedPaymentMethodId !== c.providerPaymentMethodId) throw invalid();
  if (!await hasMitStock(tx, orgId, c)) return null;
  const snapshot = await snapshotOf(l);
  if (snapshot.currency !== c.currency || !mitQuoteUsable(snapshot, tax, now)) return null;
  const leaseUntil = new Date(now.getTime() + 60_000);
  const held = await transition(l, "claimed", { claimFence: claim.claimFence + 1, leaseUntil });
  const key = mitAttemptKey(claim);
  if (attemptNumber) await tx.insert(retries).values({
    orgId, id: randomUUIDv7(), claimId: claim.id, contractId: c.id, attemptNumber, idempotencyKey: key,
    originTime: claim.originTime, createdAt: now, paySentAt: now,
  }).onConflictDoUpdate({
    target: [retries.orgId, retries.claimId, retries.attemptNumber],
    set: { paySentAt: now, payUnansweredAt: null },
  });
  await transition({ ...l, claim: held }, "sent", { paySentAt: now, leaseUntil });
  return { fence: held.claimFence, request: {
    key, cycleId: claim.id, claimFence: held.claimFence, attemptNumber, checkoutId: claim.snapshotId, snapshotId: claim.snapshotId,
    amount: { minor: mitTotal(snapshot), currency: c.currency },
    vault: { customerId: method.providerCustomerId, methodId: method.providerPaymentMethodId, consentId: method.consentId,
      mandateRef: method.providerMandateRef, networkTxId: method.networkTxId, schemeRef: method.schemeRef },
  } };
}

async function record(l: Locked, status: "success" | "failure" | "challenged", code?: string, orderId?: string, paymentId?: string) {
  const { tx, c, claim, now } = l;
  const { orgId, attemptNumber } = claim;
  const amountMinor = mitTotal(await snapshotOf(l));
  const [row] = await tx.insert(attempts).values({
    ...routeColumns(c), orgId, id: randomUUIDv7(), billingEngine: engine, contractId: c.id, cycleChargeId: claim.id, attemptNumber,
    eventId: `mit:${c.paymentProvider}:${claim.id}:${attemptNumber}:${status}`, status, orderId, providerPaymentId: paymentId,
    amountMinor, currency: c.currency, errorCode: code, attemptedAt: now, createdAt: now,
  }).returning();
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: `subscription_billing_attempts/${status}`,
    payload: { id: row.id, subscription_contract_id: Number(c.legacyId), invoice_id: null, order_id: row.orderId,
      amount_minor: amountMinor.toString(), currency: c.currency, error_code: row.errorCode, error_message: null,
      ready: true, completed_at: now.toISOString() },
  });
  return row;
}

async function updateContract({ tx, c, now }: Locked, changes: Partial<ContractRow>) {
  const [row] = await tx.update(contracts).set({ ...changes, updatedAt: now > c.updatedAt ? now : c.updatedAt, version: c.version + 1 })
    .where(contractWhere(c.orgId, c.id)).returning();
  await queueContractEvent(tx, c.orgId, "subscription_contracts/update", row);
  await queueContractTransition(tx, c.orgId, c.status, row);
}

async function paid(l: Locked, payment: Payment, tax?: TaxProviderPort) {
  const { tx, c, claim, now } = l;
  if (payment.state !== "paid" || !payment.paymentId?.trim() || payment.checkoutId !== claim.snapshotId ||
    payment.amount.currency !== c.currency || payment.amount.minor !== mitTotal(await snapshotOf(l))) throw invalid();
  if (claim.claimState === "paid") {
    if (claim.providerPaymentId !== payment.paymentId) {
      logger.error("mit.duplicate_payment_detected", "Duplicate MIT payment", { orgId: c.orgId, contractId: c.id, claimId: claim.id });
      const [order] = await tx.select({ orgId: orders.orgId, id: orders.id }).from(orders)
        .where(and(eq(orders.orgId, c.orgId), eq(orders.mitClaimId, claim.id))).for("update");
      const prefix = `Duplicate MIT payment detected for claim ${claim.id}: `;
      await editFlag(tx, order, current => withSegment(current, prefix, prefix + "review and refund extra charge"), now);
      l.afterCommit = { kind: "duplicate" };
    }
    const [attempt] = await tx.select().from(attempts).where(and(eq(attempts.orgId, c.orgId), eq(attempts.cycleChargeId, claim.id), eq(attempts.status, "success")));
    return attempt;
  }
  if (!["sent", "unknown", "challenged"].includes(claim.claimState!) || !claim.originTime || c.cyclesBilled !== claim.cycleIndex) throw invalid();
  const order = await createMitOrder(tx, c.orgId, c, claim, payment.paymentId, now);
  if (tax && order.checkoutId) l.afterCommit = { kind: "tax", tax, checkoutId: order.checkoutId };
  const attempt = await record(l, "success", undefined, order.id, payment.paymentId);
  await updateContract(l, {
    cyclesBilled: c.cyclesBilled + 1, nextBillingAt: c.status === "cancelled" ? null : addInterval(claim.originTime, c.billingInterval, c.billingIntervalCount),
    lastPaymentStatus: "succeeded", lastBillingError: null,
  });
  await transition(l, "paid", { providerPaymentId: payment.paymentId });
  return attempt;
}

// Only a verified provider event may enter here. Its attempt fence must come from the original operation.
export function settlePaidMitClaim(db: Db, orgId: string, claimId: string, fence: number, route: Route, payment: Payment, now: Date, tax?: TaxProviderPort) {
  return locked(db, orgId, claimId, now, async l => {
    await checkRoute(l, route);
    if (l.claim.claimFence !== fence) throw invalid();
    return paid(l, payment, tax);
  });
}

function retry(l: Locked, nextAttemptAt: Date) {
  return transition(l, "retry_due", { attemptNumber: l.claim.attemptNumber + 1, nextAttemptAt, paySentAt: null, payUnansweredAt: null });
}

async function decline(l: Locked, code: string, final: boolean) {
  const { c, claim } = l;
  await record(l, "failure", code);
  const days = [1, 3, 7][claim.attemptNumber];
  const stop = final || !days || c.status === "cancelled";
  await updateContract(l, { lastPaymentStatus: "failed", lastBillingError: code, ...(stop && c.status === "active" ? { status: "failed" } : {}) });
  if (stop) await transition(l, "failed");
  else await retry(l, new Date((claim.originTime ?? claim.createdAt).getTime() + days * 86_400_000));
}

function recoveryToken({ c, claim }: Locked, expires: number) {
  const signature = keyedDigest(c.orgId, "mit-recovery", [c.customerId, c.id, claim.id, claim.attemptNumber, claim.claimFence, expires]);
  return `${claim.id}.${expires}.${signature}`;
}

const CHARGE_TIMEOUT_MS = 30_000;
// nextAttemptAt is durable. Eviction or a worker change only resets the next delay for this attempt.
const unsentDelayMinutes = new Map<string, 15 | 30>();

export async function dispatchMitClaim(db: Db, gateway: PaymentGatewayPort, orgId: string, claimId: string, now: Date, tax?: TaxProviderPort,
  deadline?: number, bulk?: { app?: string; version: number }, mitTarget?: MitCycleTarget) {
  const send = await locked(db, orgId, claimId, now, async l => {
    if (deadline !== undefined && deadline - Date.now() < CHARGE_TIMEOUT_MS) return null;
    if (bulk) {
      requireOwner(bulk.app, l.c);
      if (bulk.version !== l.c.version) throw invalid();
    }
    if (mitTarget) {
      if (l.claim.claimState === "paid") return null;
      await assertMitTargetMatches(l.tx, l.c, l.claim, mitTarget, now, tax);
    }
    return acquire(l, gateway, tax);
  });
  if (!send) return null;
  let result: Awaited<ReturnType<PaymentGatewayPort["chargeMit"]>>;
  try {
    result = await gateway.chargeMit(send.request, { timeoutMs: CHARGE_TIMEOUT_MS, retries: 0 });
  } catch {
    result = { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } };
  }
  return locked(db, orgId, claimId, now, async l => {
    if (l.claim.claimFence !== send.fence) throw invalid();
    const minutes = unsentDelayMinutes.get(send.request.key) ?? 5;
    unsentDelayMinutes.delete(send.request.key);
    if (l.claim.claimState === "paid") {
      if (result.ok && result.value.state === "paid") await paid(l, result.value, tax);
      return null;
    }
    if (!["sent", "unknown"].includes(l.claim.claimState!)) throw invalid();
    if (result.ok && (result.value.checkoutId !== send.request.checkoutId || result.value.amount.currency !== send.request.amount.currency ||
        result.value.amount.minor !== send.request.amount.minor)) {
      await unanswered(l);
    } else if (result.ok && result.value.state === "paid" && result.value.paymentId) {
      await paid(l, result.value, tax);
    } else if (result.ok ? result.value.state === "action" : result.error.kind === "decline" && result.error.code === "authentication") {
      await record(l, "challenged", "authentication");
      await transition(l, "challenged");
      return { token: recoveryToken(l, now.getTime() + challengeLifetimeMs) };
    } else if (!result.ok && result.error.kind === "decline") {
      await decline(l, result.error.code, result.error.final);
    } else if (!result.ok && result.error.kind === "retryable" && result.error.outcome === "unsent") {
      if (l.claim.attemptNumber) await l.tx.update(retries).set({ paySentAt: null, payUnansweredAt: null }).where(and(
        eq(retries.orgId, orgId), eq(retries.claimId, claimId), eq(retries.attemptNumber, l.claim.attemptNumber)));
      if (minutes > 5) logger.warn("mit.unsent.repeated", { orgId, claimId });
      await transition(l, "retry_due", {
        nextAttemptAt: new Date(now.getTime() + minutes * 60_000), paySentAt: null, payUnansweredAt: null,
      });
      unsentDelayMinutes.set(send.request.key, minutes === 5 ? 15 : 30);
      if (unsentDelayMinutes.size > 4096) unsentDelayMinutes.delete(unsentDelayMinutes.keys().next().value!);
    } else if (result.ok && result.value.state === "declined") {
      await decline(l, "declined", false);
    } else {
      await unanswered(l);
    }
    return null;
  });
}

// An authenticated customer surface can recover the same link after a worker restart.
// It is never included in the public billing-attempt webhook or governance ledger.
export function mitChallengeToken(db: Db, orgId: string, claimId: string, customerId: string, now: Date) {
  return locked(db, orgId, claimId, now, async l => {
    if (l.c.customerId !== customerId || l.claim.claimState !== "challenged") throw invalid();
    const [challenge] = await l.tx.select().from(attempts).where(and(eq(attempts.orgId, orgId),
      eq(attempts.cycleChargeId, claimId), eq(attempts.attemptNumber, l.claim.attemptNumber), eq(attempts.status, "challenged")));
    if (!challenge) throw invalid();
    const expires = challenge.attemptedAt.getTime() + challengeLifetimeMs;
    if (expires > now.getTime()) return recoveryToken(l, expires);
    if (l.c.status !== "active") throw invalid();
    return recoveryToken(l, now.getTime() + challengeLifetimeMs);
  });
}

type VerifiedPayment = { kind: "paid"; route: Route; payment: Payment };
type Replacement = { kind: "replacement"; methodId: string; definitiveNonCharge: true };

// The transition out of challenged consumes the token. No subsequent attempt can reuse its number or fence.
export async function completeMitChallengeRecovery(db: Db, orgId: string, token: string, customerId: string,
  resolution: VerifiedPayment | Replacement, now: Date, tax?: TaxProviderPort) {
  const [id, exp] = token.split(".");
  if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(Number(exp)) || Number(exp) <= now.getTime()) throw invalid();
  return locked(db, orgId, id, now, async l => {
    const { c, claim, tx } = l;
    const expected = Buffer.from(recoveryToken(l, Number(exp)));
    if (claim.claimState !== "challenged" || c.customerId !== customerId || expected.length !== Buffer.byteLength(token) ||
      !timingSafeEqual(expected, Buffer.from(token))) throw invalid();
    if (resolution.kind === "paid") {
      await checkRoute(l, resolution.route);
      await paid(l, resolution.payment, tax);
      return;
    }
    if (!resolution.definitiveNonCharge || c.status !== "active" || resolution.methodId === c.customerPaymentMethodId) throw invalid();
    const method = await requireMitMethod(tx, orgId, { ...c, customerPaymentMethodId: resolution.methodId }, now);
    if (!claim.paySentAt || method.updatedAt < claim.paySentAt) throw invalid();
    await record(l, "failure", "authentication_replaced");
    await updateContract(l, { customerPaymentMethodId: method.id, providerCustomerId: method.providerCustomerId,
      providerPaymentMethodId: method.sealedPaymentMethodId, providerPaymentMethodSyncedAt: now, billingRevision: c.billingRevision + 1 });
    await transition(l, "retry_due", { attemptNumber: claim.attemptNumber + 1, nextAttemptAt: now, paySentAt: null,
      billingRevision: c.billingRevision + 1, payUnansweredAt: null });
  });
}

type Decision = { fence: number; operator: string; evidence: string } &
  ({ kind: "paid"; payment: Payment } | { kind: "definitive_non_charge" });

export function reconcileUnknownMitClaim(db: Db, gateway: PaymentGatewayPort, orgId: string, claimId: string, decision: Decision, now: Date, tax?: TaxProviderPort) {
  return locked(db, orgId, claimId, now, async l => {
    const { c, claim, tx } = l;
    await checkRoute(l, gateway.route);
    if (!decision.operator.trim() || !decision.evidence.trim() || decision.fence !== claim.claimFence) throw invalid();
    if (claim.claimState === "paid" && decision.kind === "paid") return paid(l, decision.payment, tax);
    if (claim.claimState !== "unknown") throw invalid();
    await tx.insert(providerOperations).values({
      orgId, paymentProvider: gateway.route.paymentProvider, providerAccountId: gateway.route.accountId,
      merchantAccountId: gateway.route.merchantAccountId, operationKey: `mit-reconcile:${mitAttemptKey(claim)}`, operation: "mit_reconcile",
      state: decision.kind === "paid" ? "confirmed" : "refused", attemptFence: decision.fence, requestDigest: digest(JSON.stringify([decision.kind, decision.operator, decision.evidence, decision.fence])),
      remoteId: JSON.stringify({ operator: decision.operator, evidence: decision.evidence }), createdAt: now, updatedAt: now,
    });
    if (decision.kind === "paid") return paid(l, decision.payment, tax);
    if (decision.kind !== "definitive_non_charge") throw invalid();
    await record(l, "failure", "definitive_non_charge");
    if (c.status === "cancelled") await transition(l, "failed");
    else await retry(l, now);
    return null;
  });
}

export async function billMitCycle(db: Db, orgId: string, contractId: string, gateway: PaymentGatewayPort, now: Date,
  app?: string, cycleIndex?: number, tax?: TaxProviderPort, bulkTarget?: BulkCycleTarget, mitTarget?: MitCycleTarget) {
  const claim = await claimMitCycle(db, orgId, contractId, now, tax, app, cycleIndex, bulkTarget, mitTarget);
  if (!claim) throw invalid();
  await dispatchMitClaim(db, gateway, orgId, claim.id, now, tax, undefined, bulkTarget && { app, version: bulkTarget.version }, mitTarget);
  return { claimId: claim.id };
}
