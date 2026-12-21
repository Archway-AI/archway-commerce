// Counts for an alert, read-only: what is waiting for a person or for a retry. Nothing here calls Stripe or writes.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { providerEvents, shops } from "../db/schema.ts";
import { replayAttempts, replayDeadLetteredAt } from "./replay.ts";
import type { OpsHealth } from "./health-contract.ts";

export type { OpsHealth } from "./health-contract.ts";

/** A provider event unprocessed for longer than this is stuck, not in flight (Stripe retries within minutes at first). */
export const STALE_EVENT_MINUTES = 10;
/** The sweep runs every 5 minutes, so an open checkout is only a problem once it has been past expiry for longer than this. */
export const CHECKOUT_GRACE_MINUTES = 10;
/** The attempt limit of both deliverers (src/webhooks/outbox.ts and src/email/deliver.ts, each `MAX_ATTEMPTS`): a row at it is never claimed again. */
export const OUTBOX_MAX_ATTEMPTS = 12;
const OUTBOX_AGE_ALERT_SECONDS = 600;

/** `orgId` narrows the counts to one org; without it they cover the whole database (one org in Milestone 1). */
export async function opsHealth(db: Db, opts: { orgId?: string; now?: Date } = {}): Promise<OpsHealth> {
  // A SECURITY DEFINER function (db/0749_rls_lookups.sql): the counts span every org when none is given, and under row-level security an
  // ordinary read would count only the org in scope, so it would answer zeros. It refuses (42501) rather than do that.
  const result = await db.execute(sql`select *, row_security_active('base.cm__provider_events') as scoped from base.cm_ops_health(${opts.orgId ?? null}::uuid, ${opts.now ?? null}::timestamptz,
    ${STALE_EVENT_MINUTES}::integer, ${CHECKOUT_GRACE_MINUTES}::integer, ${OUTBOX_MAX_ATTEMPTS}::integer)`);
  const row = result.rows[0] as Record<string, string | number | Date | null>;
  const reconciledAt = row.reconcile_at === null ? null : new Date(row.reconcile_at as string | Date).toISOString();
  return {
    checkedAt: new Date(row.checked_at as string | Date).toISOString(),
    stripeEvents: await providerBacklog(db, opts.orgId, Boolean(row.scoped)),
    counts: {
      heldOrders: Number(row.held), ordersWithAttention: Number(row.attention), staleProviderEvents: Number(row.stale),
      openCheckoutsPastExpiry: Number(row.lapsed), outboxRowsOutOfAttempts: Number(row.exhausted),
      undeliveredOutboxRows: Number(row.undelivered),
      oldestUndeliveredOutboxAgeSeconds: row.oldest_age_seconds === null ? null : Math.max(0, Number(row.oldest_age_seconds)),
      cancelledOrdersWithRefundOwed: Number(row.owed), reconcileDifferences: Number(row.reconcile_differences),
      paymentDeclinesLastHour: Number(row.declines_hour), paymentDeclinesLast24h: Number(row.declines_day),
    },
    lastReconcileAt: reconciledAt,
    thresholds: {
      staleEventMinutes: STALE_EVENT_MINUTES, checkoutGraceMinutes: CHECKOUT_GRACE_MINUTES, outboxMaxAttempts: OUTBOX_MAX_ATTEMPTS,
      oldestUndeliveredOutboxAgeSeconds: OUTBOX_AGE_ALERT_SECONDS, paymentDeclinesLastHour: null, paymentDeclinesLast24h: null,
    },
  };
}

/** Every provider whose verified receipts the replay worker consumes (src/ops/provider-replay-worker.ts). */
export const REPLAYED_PROVIDERS = ["stripe", "braintree", "adyen", "nmi", "authorizenet"] as const;

// cm_ops_health has already refused cross-shop access. Without a new SECURITY DEFINER function,
// a restricted system login must read the tenant table once per shop, including disabled shops.
// A receipt acknowledged to its provider and still unprocessed is always counted: dead-lettered by the worker (terminal_disposition) or by the
// legacy CLI (payload mark), retrying when either has recorded an attempt, else pending.
async function providerBacklog(db: Db, orgId: string | undefined, scoped: boolean) {
  const dead = sql`(coalesce(${providerEvents.terminalDisposition} = 'dead_letter', false) or ${replayDeadLetteredAt} is not null)`;
  const attempts = sql`greatest(${providerEvents.attemptCount}, ${replayAttempts})`;
  const count = async (id?: string) => {
    const [row] = await db.select({
      pending: sql<number>`count(*) filter (where not ${dead} and ${attempts} <= 0)`.mapWith(Number),
      retrying: sql<number>`count(*) filter (where not ${dead} and ${attempts} > 0)`.mapWith(Number),
      deadLettered: sql<number>`count(*) filter (where ${dead})`.mapWith(Number),
    }).from(providerEvents).where(and(inArray(providerEvents.provider, [...REPLAYED_PROVIDERS]), isNull(providerEvents.processedAt),
      id ? eq(providerEvents.orgId, id) : undefined));
    return row;
  };
  if (orgId) return withOrg(orgId, () => count(orgId));
  if (!scoped) return count();
  const total = { pending: 0, retrying: 0, deadLettered: 0 };
  for (const { id } of await db.select({ id: shops.orgId }).from(shops)) {
    const row = await withOrg(id, () => count(id));
    total.pending += row.pending;
    total.retrying += row.retrying;
    total.deadLettered += row.deadLettered;
  }
  return total;
}
