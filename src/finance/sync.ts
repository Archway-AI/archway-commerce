// Copies the shop's Stripe balance, payouts and balance transactions into its cache (docs/finance.md) and keeps the cache within FRESH_FOR_MS of Stripe.
//
//   ensureFresh       a finance read calls it: syncs first when the last good sync is older than FRESH_FOR_MS, then says how fresh the cache is
//   upsertPayout      the one place that decides whether a payout is new (`payouts/create`) or changed (`payouts/update`); the sync and the
//                     `payout.*` webhooks both go through it, so a payout seen by both is announced once
//   linkOrders        resolves each unlinked transaction's order from its charge, payment intent, refund or dispute; runs on every sync
//
// Every step reads what is stored and applies only the difference, so a run that stops anywhere is finished by the next one: synced_at moves only
// when a whole run succeeded, and a payout's transactions count as listed only when its listing finished after the payout last changed.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, getTableColumns, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { CallOptions } from "../checkout/stripe.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { balanceTransactions, financeState, outbox, paymentAccounts, payouts, providerFinanceState } from "../db/schema.ts";
import { stripeConnection } from "../payments/events.ts";
import type { Route } from "../payments/port.ts";
import { compareFeed, mirror, payoutRank, payoutRows, scope } from "./mirror.ts";
import { decimal, gid } from "../format.ts";
import { PAYOUT_STATUS, transactionType } from "./mapping.ts";
import { FinanceError, payoutFromStripe } from "./port.ts";
import type { Amount, FinancePort, StripeBalanceTxn, StripePayout } from "./port.ts";

/** How old the cache may be before a read syncs it. */
export const FRESH_FOR_MS = 5 * 60_000;
/** After a failed sync, reads answer from the cache for this long before Stripe is asked again. */
const RETRY_AFTER_MS = 60_000;
/** A sync holds the shop's lease this long; a lease past its time belongs to a run that crashed or outlived it. */
const LEASE_MS = 2 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Payouts are listed from the newest one known less this overlap (a recent payout can still change status), or this far back on the first run. */
const PAYOUT_OVERLAP_MS = 30 * DAY;
const FIRST_PAYOUTS_MS = 90 * DAY;
/** Transactions not yet in a payout: listed from the last good sync less an hour, or this far back on the first run. */
const FIRST_RECENT_MS = 30 * DAY;
/** Payouts whose transactions are listed in one sync, newest first. A payout's page lists its own when it is opened. */
const PAYOUTS_PER_SYNC = 10;
/** At most this many payouts or recent transactions are read from one list per sync. A payout's own listing is read whole. */
const MAX_LISTED = 5_000;
const PAGE = 100;
const CONCURRENCY = 4;
/** A person is waiting for the page: one try per request, 8 s each. */
export const FINANCE_CALL: CallOptions = { timeoutMs: 8_000, retries: 0 };

// ---- payouts ------------------------------------------------------------------------------------

type PayoutRow = typeof payouts.$inferSelect;

function payoutEvent(orgId: string, row: PayoutRow, topic: "payouts/create" | "payouts/update") {
  return { orgId, id: randomUUIDv7(), topic, payload: {
    id: Number(row.legacyId), admin_graphql_api_id: gid("ShopifyPaymentsPayout", row.legacyId), stripe_payout_id: row.stripePayoutId,
    status: PAYOUT_STATUS[row.status].shopify.toLowerCase(), date: row.arrivalDate.toISOString().slice(0, 10), currency: row.currency,
    amount: decimal(row.amountMinor, row.currency), issued_at: row.stripeCreatedAt.toISOString(),
  } };
}

export type PayoutChange = "created" | "updated" | "unchanged";

/** PostgreSQL 18 returns OLD for conflicts only. Unchanged and regressing rows stay locked but emit no event. */
export async function upsertPayoutsBatch(tx: Tx, orgId: string, batch: readonly StripePayout[], now: Date, lease?: Lease): Promise<PayoutChange[]> {
  if (!batch.length) return [];
  const live = batch[0].livemode;
  if (batch.some(p => p.livemode !== live)) throw new Error("Payout mode mismatch");
  const route = await writeRoute(tx, orgId, live, lease);
  const changed = await tx.insert(payouts).values(batch.map(p => ({
    orgId, stripePayoutId: p.id, status: p.status, amountMinor: p.amountMinor, currency: p.currency, arrivalDate: p.arrivalDate,
    stripeCreatedAt: p.created, automatic: p.automatic, livemode: live, createdAt: now, updatedAt: now,
  }))).onConflictDoUpdate({
    target: [payouts.orgId, payouts.stripePayoutId],
    set: {
      status: excluded(payouts.status), amountMinor: excluded(payouts.amountMinor), currency: excluded(payouts.currency),
      arrivalDate: excluded(payouts.arrivalDate), updatedAt: sql`greatest(${payouts.updatedAt}, excluded.updated_at)`,
    },
    setWhere: sql`${payouts.livemode} = excluded.livemode and ${payoutRank("excluded")} >= ${payoutRank("cm__payouts")}
      and (${payouts.status}, ${payouts.amountMinor}, ${payouts.currency}, ${payouts.arrivalDate}) is distinct from
        (excluded.status, excluded.amount_minor, excluded.currency, excluded.arrival_date)`,
  }).returning({ ...getTableColumns(payouts), created: sql<boolean>`old.org_id is null` });

  if (changed.length !== batch.length) {
    const [mismatch] = await tx.select({ id: payouts.stripePayoutId }).from(payouts)
      .where(and(eq(payouts.orgId, orgId), inArray(payouts.stripePayoutId, batch.map(p => p.id)), ne(payouts.livemode, live))).limit(1);
    if (mismatch) throw new Error("Payout mode mismatch");
  }
  if (changed.length) {
    if (route) await mirror(tx, route, "payouts", changed.map(row => row.stripePayoutId));
    await tx.insert(outbox).values(changed.map(row => payoutEvent(orgId, row, row.created ? "payouts/create" : "payouts/update")));
  }
  const changes = new Map(changed.map(row => [row.stripePayoutId, row.created ? "created" : "updated"] as const));
  return batch.map(p => changes.get(p.id) ?? "unchanged");
}

export async function upsertPayout(tx: Tx, orgId: string, p: StripePayout, now: Date, lease?: Lease): Promise<PayoutChange> {
  return (await upsertPayoutsBatch(tx, orgId, [p], now, lease))[0];
}

class OppositeFinanceMode extends Error {}

/** A verified delivery for the other mode can no longer write this shop's provider-owned feeds. */
export async function applyPayoutEvent(tx: Tx, orgId: string, object: unknown, now: Date): Promise<PayoutChange> {
  try {
    return await upsertPayout(tx, orgId, payoutFromStripe(object as Parameters<typeof payoutFromStripe>[0]), now);
  } catch (error) {
    if (error instanceof OppositeFinanceMode) return "unchanged";
    throw error;
  }
}

// ---- balance transactions -----------------------------------------------------------------------

const excluded = (column: AnyPgColumn) => sql.raw(`excluded.${column.name}`);

/** Stores a batch of transactions. `payout`: the payout whose listing named them; a listing without one keeps the payout already known. */
async function upsertTransactions(tx: Tx, orgId: string, txns: StripeBalanceTxn[], payout: string | null, now: Date, lease?: Lease): Promise<void> {
  if (!txns.length) return;
  const route = await writeRoute(tx, orgId, txns[0].livemode, lease);
  if (txns.some(t => t.livemode !== txns[0].livemode)) throw new Error("Mixed transaction modes");
  const bt = balanceTransactions;
  await tx.insert(bt).values(txns.map((t) => ({
    orgId, stripeBalanceTransactionId: t.id, type: transactionType(t.reportingCategory, t.amountMinor), stripeType: t.type, reportingCategory: t.reportingCategory,
    amountMinor: t.amountMinor, feeMinor: t.feeMinor, netMinor: t.netMinor, currency: t.currency, status: t.status, stripeCreatedAt: t.created, availableOn: t.availableOn,
    sourceId: t.source?.id ?? null, sourceKind: t.source?.kind ?? null, chargeId: t.chargeId, paymentIntentId: t.paymentIntentId, refundId: t.refundId, disputeId: t.disputeId,
    stripePayoutId: payout, livemode: t.livemode, createdAt: now, updatedAt: now,
  }))).onConflictDoUpdate({
    target: [bt.orgId, bt.stripeBalanceTransactionId],
    set: {
      type: excluded(bt.type), stripeType: excluded(bt.stripeType), reportingCategory: excluded(bt.reportingCategory), amountMinor: excluded(bt.amountMinor),
      feeMinor: excluded(bt.feeMinor), netMinor: excluded(bt.netMinor), currency: excluded(bt.currency),
      status: sql`case when ${bt.status} = 'available' then 'available' else ${excluded(bt.status)} end`, stripeCreatedAt: excluded(bt.stripeCreatedAt),
      availableOn: excluded(bt.availableOn), sourceId: excluded(bt.sourceId), sourceKind: excluded(bt.sourceKind), chargeId: excluded(bt.chargeId),
      paymentIntentId: excluded(bt.paymentIntentId), refundId: excluded(bt.refundId), disputeId: excluded(bt.disputeId), livemode: excluded(bt.livemode),
      stripePayoutId: sql`coalesce(${excluded(bt.stripePayoutId)}, ${bt.stripePayoutId})`,
      updatedAt: sql`greatest(${bt.updatedAt}, ${now})`,
    },
  });
  if (route) {
    if (payout) await mirror(tx, route, "payouts", [payout]);
    await mirror(tx, route, "balance_transactions", txns.map(t => t.id));
  }
}

async function copyTransactions(db: Db, orgId: string, items: AsyncIterable<StripeBalanceTxn>, payout: string | null, now: Date, lease?: Lease, max = Infinity): Promise<void> {
  let batch: StripeBalanceTxn[] = [];
  let seen = 0;
  for await (const t of items) {
    batch.push(t);
    if (batch.length === PAGE) { await withTx(db, (tx) => upsertTransactions(tx, orgId, batch, payout, now, lease)); batch = []; }
    if (++seen >= max) break;
  }
  await withTx(db, (tx) => upsertTransactions(tx, orgId, batch, payout, now, lease));
}

/** Lists one payout's transactions whole and marks them listed as of `listStart`. A manual payout cannot be listed at Stripe; it is marked as is. */
async function syncPayoutTransactionsOnce(db: Db, orgId: string, port: FinancePort, payout: Pick<PayoutRow, "stripePayoutId" | "automatic">, listStart = new Date(), lease?: Lease): Promise<void> {
  if (payout.automatic) {
    await copyTransactions(db, orgId, port.listBalanceTransactions({ payout: payout.stripePayoutId, limit: PAGE }, FINANCE_CALL), payout.stripePayoutId, listStart, lease);
  }
  await withTx(db, async tx => {
    const route = await writeRoute(tx, orgId, port.livemode, lease);
    await tx.update(payouts).set({ transactionsSyncedAt: sql`greatest(${payouts.transactionsSyncedAt}, ${listStart})` }).where(and(eq(payouts.orgId, orgId), eq(payouts.stripePayoutId, payout.stripePayoutId)));
    if (route) await mirror(tx, route, "payouts", [payout.stripePayoutId]);
  });
}

/** syncPayoutTransactions, bound to the shop it is given (db/org-scope.ts). */
export function syncPayoutTransactions(db: Db, orgId: string, port: FinancePort, payout: Pick<PayoutRow, "stripePayoutId" | "automatic">, listStart = new Date()): Promise<void> {
  return withOrg(orgId, () => syncPayoutTransactionsOnce(db, orgId, port, payout, listStart));
}

/** Whether a payout's transactions need listing: never listed, or the payout changed after the last listing began. */
export const transactionsDue = (p: Pick<PayoutRow, "transactionsSyncedAt" | "updatedAt">): boolean => !p.transactionsSyncedAt || p.transactionsSyncedAt < p.updatedAt;

/**
 * Links each unlinked transaction to its order: by payment intent (the order's own, or one an order edit collected), by charge, by refund, by dispute.
 * Rows that link to nothing (another app's charge on the same Stripe account, a fee) stay null and are tried again on the next sync.
 */
export async function linkOrders(db: Db, orgId: string, lease?: Lease): Promise<void> {
  await withTx(db, async tx => {
    await lockLegacy(tx, orgId);
    const { rows } = await tx.execute<{ id: string; livemode: boolean }>(sql`
      with found as (
        select t.stripe_balance_transaction_id as id, coalesce(
          (select o.id from base.cm__orders o where o.org_id = t.org_id and o.stripe_payment_intent_id = t.payment_intent_id),
          (select o.id from base.cm__orders o where o.org_id = t.org_id and o.stripe_charge_id = t.charge_id limit 1),
          (select p.order_id from base.cm__payment_transactions p where p.org_id = t.org_id and p.stripe_object_id = t.payment_intent_id
             and p.kind = 'sale' and p.provider = 'stripe' and p.status = 'succeeded' limit 1),
          (select r.order_id from base.cm__refunds r where r.org_id = t.org_id and r.stripe_refund_id = t.refund_id limit 1),
          (select d.order_id from base.cm__disputes d where d.org_id = t.org_id and d.stripe_dispute_id = t.dispute_id)
        ) as order_id
        from base.cm__balance_transactions t
        where t.org_id = ${orgId} and t.order_id is null and num_nonnulls(t.payment_intent_id, t.charge_id, t.refund_id, t.dispute_id) > 0
      )
      update base.cm__balance_transactions t set order_id = found.order_id, updated_at = now()
      from found where t.org_id = ${orgId} and t.stripe_balance_transaction_id = found.id and found.order_id is not null
      returning t.stripe_balance_transaction_id as id, t.livemode`);
    if (!rows.length) return;
    const route = await writeRoute(tx, orgId, rows[0].livemode, lease);
    if (route) await mirror(tx, route, "balance_transactions", rows.map(r => r.id));
  }, { orgId });
}

// ---- the sync -----------------------------------------------------------------------------------

type State = typeof financeState.$inferSelect;
const owned = (orgId: string) => and(eq(providerFinanceState.orgId, orgId), eq(providerFinanceState.paymentProvider, "stripe"),
  eq(providerFinanceState.isOwner, true), sql`feed in ('payouts','balance_transactions')`);

async function stateOf(q: Queryable, orgId: string) {
  const [state] = await q.select().from(providerFinanceState).where(and(owned(orgId), eq(providerFinanceState.feed, "balance_transactions")));
  return state ?? (await q.select().from(financeState).where(eq(financeState.orgId, orgId)))[0];
}

const amountsJson = (list: Amount[]) => list.map((a) => ({ currency: a.currency, amountMinor: a.amountMinor.toString() }));
type Lease = { route?: Route; until: Date; payoutSince?: Date | null; recentSince?: Date | null };

async function lockLegacy(tx: Tx, orgId: string) {
  await tx.insert(financeState).values({ orgId }).onConflictDoNothing();
  const [row] = await tx.select().from(financeState).where(eq(financeState.orgId, orgId)).for("update");
  return row;
}

function sameOwner(feeds: (typeof providerFinanceState.$inferSelect)[], route: Route) {
  return feeds.length === 2 && feeds.every(f => f.providerAccountId === route.accountId && f.merchantAccountId === route.merchantAccountId);
}

// An expired worker might still return from Stripe after another worker claimed or handed off.
async function writeRoute(tx: Tx, orgId: string, live: boolean, lease?: Lease) {
  const state = await lockLegacy(tx, orgId);
  const feeds = await tx.select().from(providerFinanceState).where(owned(orgId));
  if (!lease && feeds.length === 2 && feeds[0].providerAccountId === feeds[1].providerAccountId &&
      feeds[0].merchantAccountId === feeds[1].merchantAccountId) {
    const [account] = await tx.select({ live: paymentAccounts.live }).from(paymentAccounts)
      .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, feeds[0].providerAccountId)));
    if (account && account.live !== live) throw new OppositeFinanceMode("Finance owner mismatch");
  }
  const route = await stripeConnection(tx, orgId, live);
  if (feeds.length && (!route || !sameOwner(feeds, route))) throw new Error("Finance owner mismatch");
  if (lease && (lease.route
    ? !sameOwner(feeds, lease.route) || feeds.some(f => f.syncLeaseUntil?.getTime() !== lease.until.getTime())
    : feeds.length || state.syncLeaseUntil?.getTime() !== lease.until.getTime()))
    throw new Error("Finance lease lost");
  return route;
}

/** Claims and cutover serialize on the same row. Once handed off, only feed leases can advance. */
function claim(db: Db, orgId: string, now: Date, live: boolean) {
  return withTx(db, async (tx): Promise<Lease | null> => {
    const until = new Date(now.getTime() + LEASE_MS);
    const legacy = await lockLegacy(tx, orgId);
    const feeds = await tx.select().from(providerFinanceState).where(owned(orgId)).for("update");
    if (!feeds.length) {
      if (legacy.syncLeaseUntil && legacy.syncLeaseUntil > now) return null;
      await tx.update(financeState).set({ syncLeaseUntil: until, updatedAt: now }).where(eq(financeState.orgId, orgId));
      return { until };
    }
    const route = await stripeConnection(tx, orgId, live);
    if (!route || !sameOwner(feeds, route)) throw new Error("Finance owner mismatch");
    if (feeds.some(f => f.syncLeaseUntil && f.syncLeaseUntil > now)) return null;
    await tx.update(providerFinanceState).set({ syncLeaseUntil: until, updatedAt: now }).where(owned(orgId));
    return { until, route, payoutSince: feeds.find(f => f.feed === "payouts")?.watermark,
      recentSince: feeds.find(f => f.feed === "balance_transactions")?.watermark };
  });
}

const sanitized = "The finance sync failed. See the server log.";

async function finish(db: Db, orgId: string, lease: Lease, fields: Partial<State>) {
  await withTx(db, async tx => {
    const state = await lockLegacy(tx, orgId);
    if (!lease.route) {
      if (state.syncLeaseUntil?.getTime() === lease.until.getTime())
        await tx.update(financeState).set(fields).where(eq(financeState.orgId, orgId));
      return;
    }
    await tx.update(providerFinanceState).set({
      ...fields, lastError: fields.lastError ? sanitized : null,
      watermark: fields.syncedAt ? sql`case when feed = 'payouts' then ${payoutWatermark(lease.route, fields.syncedAt)}
        else ${new Date(fields.syncedAt.getTime() - HOUR)}::timestamptz end` : undefined,
    }).where(and(owned(orgId), scope(lease.route), eq(providerFinanceState.syncLeaseUntil, lease.until)));
  });
}

function payoutWatermark(route: Route, now: Date) {
  return sql`coalesce(
      (select max(provider_created_at) from base.cm__provider_payouts where ${scope(route)} and kind = 'payout')
        - ${PAYOUT_OVERLAP_MS} * interval '1 millisecond', ${new Date(now.getTime() - FIRST_PAYOUTS_MS)}::timestamptz)`;
}

/** Call after draining scheduled and on-demand workers. Any failed comparison rolls back the entire switch. */
export async function handoffFinanceToProvider(db: Db, orgId: string, route: Route, now = new Date()) {
  await withTx(db, async tx => {
    const legacy = await lockLegacy(tx, orgId);
    if (legacy.syncLeaseUntil && legacy.syncLeaseUntil > now) throw new Error("Active legacy finance lease");
    if (route.orgId !== orgId || route.paymentProvider !== "stripe") throw new Error("Finance route mismatch");
    await tx.execute(sql`select 1 from base.cm__shops s join base.cm__payment_accounts a using (org_id)
      join base.cm__payment_merchant_accounts m on (m.org_id,m.provider_account_id) = (a.org_id,a.id)
      where s.org_id = ${orgId} and a.id = ${route.accountId} and m.id = ${route.merchantAccountId} for share of s,a,m`);
    const verified = await stripeConnection(tx, orgId, route.live);
    if (!verified || verified.accountId !== route.accountId || verified.merchantAccountId !== route.merchantAccountId)
      throw new Error("Finance route mismatch");
    const owners = await tx.select().from(providerFinanceState).where(owned(orgId)).for("update");
    if (owners.length) {
      if (sameOwner(owners, route)) return;
      throw new Error("Finance owner mismatch");
    }
    for (const feed of ["payouts", "balance_transactions"] as const) {
      await mirror(tx, route, feed);
      await compareFeed(tx, route, feed);
    }
    const seeded = await tx.execute(sql`
      insert into base.cm__provider_finance_state as t
        (org_id,payment_provider,provider_account_id,merchant_account_id,feed,is_owner,page_cursor,watermark,
          available,pending,synced_at,attempted_at,last_error,updated_at)
      select org_id,'stripe',${route.accountId},${route.merchantAccountId},feed,true,null,
        case when feed = 'balance_transactions' then coalesce(synced_at - ${HOUR} * interval '1 millisecond',
          ${new Date(now.getTime() - FIRST_RECENT_MS)}::timestamptz) else ${payoutWatermark(route, now)} end,
        available,pending,synced_at,attempted_at,case when last_error is not null then ${sanitized} end,updated_at
      from base.cm__finance_state cross join (values ('payouts'),('balance_transactions')) feeds(feed) where org_id = ${orgId}
      on conflict (org_id,payment_provider,provider_account_id,merchant_account_id,feed) do update set
        is_owner=true, page_cursor=null, cursor=null, sync_lease_until=null, watermark=excluded.watermark,
        available=excluded.available, pending=excluded.pending, synced_at=excluded.synced_at,
        attempted_at=excluded.attempted_at, last_error=excluded.last_error, updated_at=excluded.updated_at
      where t.sync_lease_until is null or t.sync_lease_until <= ${now}`);
    const parity = await tx.execute(sql`select 1 from base.cm__provider_finance_state f
      where ${scope(route)} and is_owner and feed in ('payouts','balance_transactions') and exists (
        select from base.cm__finance_state l where l.org_id = f.org_id
          and (l.available,l.pending,l.synced_at,l.attempted_at,l.updated_at)
            is not distinct from (f.available,f.pending,f.synced_at,f.attempted_at,f.updated_at))`);
    if (seeded.rowCount !== 2 || parity.rowCount !== 2) throw new Error("Finance balance parity mismatch");
    await tx.update(financeState).set({ syncLeaseUntil: null }).where(eq(financeState.orgId, orgId));
  }, { orgId });
}

async function run(db: Db, orgId: string, port: FinancePort, started: Date, lease: Lease): Promise<void> {
  const balance = await port.getBalance(FINANCE_CALL);

  const [newest] = await db.select({ created: payouts.stripeCreatedAt }).from(payouts).where(eq(payouts.orgId, orgId)).orderBy(desc(payouts.stripeCreatedAt)).limit(1);
  const payoutsSince = lease.payoutSince ?? new Date(newest ? newest.created.getTime() - PAYOUT_OVERLAP_MS : started.getTime() - FIRST_PAYOUTS_MS);
  let listed = 0;
  const batch = new Map<string, StripePayout>();
  const flush = async () => {
    await withTx(db, tx => upsertPayoutsBatch(tx, orgId, [...batch.values()], started, lease));
    batch.clear();
  };
  for await (const p of port.listPayouts({ createdGte: payoutsSince, limit: PAGE }, FINANCE_CALL)) {
    if (p.livemode !== port.livemode) throw new Error("Payout mode mismatch");
    // A repeated ID on a page boundary must see the preceding transition, not replace it.
    if (batch.has(p.id)) await flush();
    batch.set(p.id, p);
    if (batch.size === PAGE) await flush();
    if (++listed >= MAX_LISTED) break;
  }
  if (batch.size) await flush();

  const lastGood = (await stateOf(db, orgId))?.syncedAt;
  const recentSince = lease.recentSince ?? new Date(lastGood ? lastGood.getTime() - HOUR : started.getTime() - FIRST_RECENT_MS);
  await copyTransactions(db, orgId, port.listBalanceTransactions({ createdGte: recentSince, limit: PAGE }, FINANCE_CALL), null, started, lease, MAX_LISTED);

  const due = await db.with(payoutRows).select().from(payoutRows)
    .where(and(eq(payoutRows.orgId, orgId), or(isNull(payoutRows.transactionsSyncedAt), lt(payoutRows.transactionsSyncedAt, payoutRows.updatedAt))))
    .orderBy(desc(payoutRows.stripeCreatedAt)).limit(PAYOUTS_PER_SYNC);
  for (let i = 0; i < due.length; i += CONCURRENCY) {
    // Never release the lease on an early failure while another page is still writing.
    const results = await Promise.allSettled(due.slice(i, i + CONCURRENCY)
      .map(p => syncPayoutTransactionsOnce(db, orgId, port, p, started, lease)));
    const failures = results.filter(r => r.status === "rejected");
    // A provider outage is recoverable, but it must never mask a lost lease or failed write.
    const failure = failures.find(r => !(r.reason instanceof FinanceError)) ?? failures[0];
    if (failure) throw failure.reason;
  }

  await linkOrders(db, orgId, lease);
  await finish(db, orgId, lease, {
    available: amountsJson(balance.available), pending: amountsJson(balance.pending), syncedAt: started, attemptedAt: started, lastError: null, syncLeaseUntil: null, updatedAt: new Date(),
  });
}

/**
 * One sync of the shop's cache, under its lease. A Stripe failure is recorded (last_error) and the cache kept; any other failure is recorded
 * without its message (which can hold row data) and thrown.
 */
async function syncFinanceOnce(db: Db, orgId: string, port: FinancePort, now = new Date()): Promise<"synced" | "busy" | "failed"> {
  const lease = await claim(db, orgId, now, port.livemode);
  if (!lease) return "busy";
  try {
    await run(db, orgId, port, now, lease);
    return "synced";
  } catch (error) {
    const lastError = error instanceof FinanceError ? `Stripe: ${error.message}`.slice(0, 2000) : "the finance sync failed; see the server log";
    await finish(db, orgId, lease, { attemptedAt: now, lastError, syncLeaseUntil: null, updatedAt: new Date() });
    if (error instanceof FinanceError) return "failed";
    throw error;
  }
}

/** syncFinance, bound to the shop it is given (db/org-scope.ts). */
export function syncFinance(db: Db, orgId: string, port: FinancePort, now = new Date()): Promise<"synced" | "busy" | "failed"> {
  return withOrg(orgId, () => syncFinanceOnce(db, orgId, port, now));
}

export type Freshness = { configured: boolean; stale: boolean; syncedAt: Date | null; lastError: string | null };

const age = (since: Date | null | undefined, now: Date) => (since ? now.getTime() - since.getTime() : Infinity);

/** Syncs when the cache is older than FRESH_FOR_MS (and Stripe did not just fail), then says how fresh it is. No port: no Stripe key, nothing cached. */
async function ensureFreshOnce(db: Db, orgId: string, port: FinancePort | undefined, now = new Date()): Promise<Freshness> {
  if (!port) return { configured: false, stale: false, syncedAt: null, lastError: null };
  let state = await stateOf(db, orgId);
  const due = age(state?.syncedAt, now) >= FRESH_FOR_MS && !(state?.lastError && age(state.attemptedAt, now) < RETRY_AFTER_MS);
  if (due) {
    await syncFinance(db, orgId, port, now);
    state = await stateOf(db, orgId);
  }
  return { configured: true, stale: age(state?.syncedAt, now) >= FRESH_FOR_MS, syncedAt: state?.syncedAt ?? null, lastError: state?.lastError ?? null };
}

/** ensureFresh, bound to the shop it is given (db/org-scope.ts). */
export function ensureFresh(db: Db, orgId: string, port: FinancePort | undefined, now = new Date()): Promise<Freshness> {
  return withOrg(orgId, () => ensureFreshOnce(db, orgId, port, now));
}

/** The cached balance, as stored by the last good sync. */
export async function cachedBalance(q: Queryable, orgId: string): Promise<{ available: Amount[]; pending: Amount[] }> {
  const state = await stateOf(q, orgId);
  const parse = (value: unknown): Amount[] => (Array.isArray(value) ? value : []).map((a: { currency: string; amountMinor: string }) => ({ currency: a.currency, amountMinor: BigInt(a.amountMinor) }));
  return { available: parse(state?.available), pending: parse(state?.pending) };
}
