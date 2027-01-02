import { gatewayEffect, pollGatewayOperations, type GatewayDelivery } from "../payments/gateway-replay.ts";
import { applyGatewayCheckout, reconcileManualCheckout } from "../payments/gateway-settlement.ts";
import {
  CHECKOUT_RELEASE_FAILED_ERROR,
  hasTerminalPayPalRefundSnapshot,
  isPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_FAILED_ERROR,
  REVERSAL_CLAIM_OPERATION,
  paypalExternalRefundSnapshotId,
  paypalOperationDigest,
  paypalRequestSnapshotId,
  recordPayPalRefundSettlement,
  reversalClaimKey,
  serializePayPalOperation,
  type PayPalGateway,
} from "../payments/paypal-adapter.ts";
import { paymentsFor } from "../shop/payments.ts";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { CheckoutDeps } from "../checkout/config.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { withTx, type Db } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, orders, paymentSnapshots as snapshots, providerOperations as ops, refunds } from "../db/schema.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import type { PaymentGatewayPort, PaymentProviderId, Route } from "../payments/port.ts";
import { adyenReferences, type AdyenStoredEvent } from "../payments/adyen-webhooks.ts";
import { AdyenParentMissing, applyAdyenReceipt } from "../payments/adyen-settlement.ts";
import { applyProviderDispute } from "../checkout/disputes.ts";
import { applyBraintreeSettlement, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, settleDirectRefund } from "../payments/braintree-settlement.ts";
import { revokeOwnedMethod, type StoredBraintreeEvent } from "../webhooks/payments.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { isRecoveryEvent, RECOVERY_PREFIX, recoverCheckout, recoveryEventId, recoverySessionOf } from "./recover.ts";
import { replayStripeReceipt } from "../webhooks/stripe.ts";
import { logger } from "./log.ts";
import { replayAttempts, replayDeadLetteredAt } from "./replay.ts";

const CONCURRENCY = 8;
const BACKOFF = [1, 5, 30, 120];
const PAYPAL_SEARCH_BACKOFF_MINUTES = [1, 5, 15, 60];
const PAYPAL_PENDING_REFUND_POLL_MS = 5 * 60_000;
const PAYPAL_TERMINAL_ERRORS = [
  "conflict",
  "manual_review",
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  "provider:conflict:shipping_address_mismatch",
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  RECONCILED_REFUND_FAILED_ERROR,
  CHECKOUT_RELEASE_FAILED_ERROR,
  LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
];

function paypalDueOperationsSql() {
  return sql`(o.payment_provider = 'paypal' and o.operation <> ${REVERSAL_CLAIM_OPERATION} and (
    (
      (o.next_due_at is null or o.next_due_at <= now())
      and (o.last_error_code is null or o.last_error_code <> all(${sql.param(PAYPAL_TERMINAL_ERRORS)}::text[]))
      and (o.state = 'unknown' or (o.state = 'sent' and (o.lease_until is null or o.lease_until <= now())))
    ) or (
      o.operation = 'confirm'
      and o.state = 'unknown'
      and o.last_error_code = ${CHECKOUT_RELEASE_FAILED_ERROR}
      and o.next_due_at is not null
      and o.next_due_at <= now()
    ) or (
      o.state = 'confirmed'
      and o.operation in ('refund', 'refund_poll', 'confirm')
      and o.next_due_at is not null
      and o.next_due_at <= now()
    ) or (
      o.state = 'confirmed'
      and o.operation = 'confirm'
      and o.next_due_at is null
      and exists (
        select 1 from base.cm__checkouts c
        left join base.cm__payment_snapshots s
          on s.org_id = o.org_id
          and s.id = case
            when o.request_digest ~ '^[0-9a-fA-F]{32}' then left(o.request_digest, 32)::uuid
            else null
          end
        where c.org_id = o.org_id
          and c.payment_provider = 'paypal'
          and c.provider_account_id = o.provider_account_id
          and c.merchant_account_id = o.merchant_account_id
          and c.status = 'open'
          and (
            o.operation_key = 'paypal_confirm_' || c.id::text
            or (o.remote_id is not null and c.provider_payment_id = o.remote_id)
            or (s.money->>'checkoutId' is not null and c.id::text = s.money->>'checkoutId')
            or (s.money->>'sessionId' is not null and c.provider_session_id = s.money->>'sessionId')
          )
          and not exists (
            select 1 from base.cm__orders ord
            where ord.org_id = c.org_id and ord.checkout_id = c.id
          )
      )
    )
  ))`;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const empty = () => ({ processed: 0, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 });
type Counts = ReturnType<typeof empty> & { busy?: boolean };
type Payments = Pick<CheckoutDeps, "stripe" | "paymentsShop" | "scheduledRegistry" | "registry">;
type ReplayHandler = (db: Db, deps: Payments, orgId: string, row: Claim, takeLease: () => Promise<string>) => Promise<"processed" | "duplicate" | "skipped">;

// Register a decoder only when it can service its receipts. Stripe replay can need remote reads, so it needs a configured connection.
// Verified Adyen and Braintree receipts can be serviced even after account retirement.
function replayHandlers(deps: Payments, experimental: boolean, env?: NodeJS.ProcessEnv) {
  const handlers = new Map<PaymentProviderId, ReplayHandler>();
  handlers.set("braintree", replayBraintree);
  if (experimental) {
    const gateway: ReplayHandler = (db, d, orgId, row, takeLease) => replayGateway(db, d, orgId, row, takeLease, env);
    handlers.set("adyen", replayAdyen);
    handlers.set("nmi", gateway);
    handlers.set("authorizenet", gateway);
  }
  if (deps.stripe) handlers.set("stripe", replayStripe);
  return handlers;
}

// A session lock cannot span statements through a transaction pooler. Claim a dedicated schedule slot
// under a transaction lock, then release the connection before any Stripe I/O. A crashed run expires.
// Use the database timestamp (including microseconds) as the token so a late release cannot clear a successor.
async function claim(db: Db, orgId: string, providers: PaymentProviderId[], experimental: boolean) {
  const gatewayDue = experimental ? sql`(o.payment_provider in ('nmi', 'authorizenet') and o.operation <> ${REVERSAL_CLAIM_OPERATION} and o.next_due_at <= now()) or ` : sql``;
  const { rows } = await db.execute<{ token: string | null }>(sql`
    with waiting as materialized (
      select 1 from base.cm__provider_events
      where org_id = ${orgId} and provider = any(${sql.param(providers)}::text[]) and processed_at is null
      union all
      select 1 from base.cm__provider_operations o
      where o.org_id = ${orgId} and (
        ${gatewayDue}
        ${paypalDueOperationsSql()}
      )
      union all
      select 1 from base.cm__refunds r
      where r.org_id = ${orgId}
        and r.payment_provider = 'paypal'
        and r.status = 'pending'
        and r.provider_refund_id is not null
        and not exists (
          select 1 from base.cm__provider_operations o
          where o.org_id = r.org_id
            and o.payment_provider = 'paypal'
            and o.provider_account_id = r.provider_account_id
            and o.merchant_account_id = r.merchant_account_id
            and o.operation in ('refund', 'refund_poll')
            and o.remote_id = r.provider_refund_id
            and o.next_due_at is not null
            and o.next_due_at > now()
        )
      limit 1
    ), gate as materialized (
      select pg_try_advisory_xact_lock(hashtextextended(${"archway:stripe-replay-worker:" + orgId}, 0)) as locked from waiting
    ), claimed as (
      insert into base.cm__shop_cron_schedule as slot (org_id, job, attempted_at)
      select ${orgId}::uuid, 'stripe-replay-lease', clock_timestamp() from gate where locked
      on conflict (org_id, job) do update set attempted_at = excluded.attempted_at
      where slot.attempted_at < clock_timestamp() - interval '2 minutes'
      returning attempted_at::text as token
    ) select token from waiting left join claimed on true
  `);
  return rows[0];
}

export async function drainProviderEvents(db: Db, deps: Payments, orgId: string, deadline = Date.now() + 8000, limit = 25, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<Counts> {
  if ((orgInScope() && orgInScope() !== orgId) || (deps.paymentsShop && deps.paymentsShop !== orgId)) throw new Error("Stripe replay shop mismatch");
  return withOrg(orgId, async () => {
    const counts = empty();
    const experimental = areExperimentalAdaptersEnabled(env);
    const handlers = replayHandlers(deps, experimental, env);
    const providers = [...handlers.keys()];
    const stopped = () => signal?.aborted || Date.now() >= deadline;
    const bound = Number.isSafeInteger(limit) ? Math.min(limit, 100) : 0;
    if (stopped() || bound <= 0) return counts;
    const slot = await claim(db, orgId, providers, experimental);
    if (!slot) return counts;
    if (!slot.token) return { ...counts, busy: true };
    let token = slot.token;
    // The deadline stops new events. A slow in-flight event can outlive it, so renew until it finishes.
    let renewing: Promise<void> | undefined;
    const active = new Set<Claim>();
    const renew = async () => {
      const batch = [...active];
      const { rows } = await db.execute<{ token: string }>(sql`update base.cm__shop_cron_schedule
        set attempted_at = clock_timestamp()
        where org_id = ${orgId} and job = 'stripe-replay-lease' and attempted_at = ${token}::timestamptz
        returning attempted_at::text as token`);
      if (!rows.length) throw new Error("Stripe replay lease lost");
      token = rows[0].token;
      if (!batch.length) return;
      const renewed = await db.execute<{ provider: PaymentProviderId; event_id: string; fence: string }>(sql`
        update base.cm__provider_events set lease_until = clock_timestamp() + interval '2 minutes'
        where ${ownedBatch(orgId, batch)} returning provider, event_id, lease_until::text as fence`);
      for (const next of renewed.rows) {
        const row = batch.find(r => r.provider === next.provider && r.event_id === next.event_id)!;
        row.fence = next.fence;
      }
      if (renewed.rows.length !== batch.length) throw new Error("Receipt lease lost");
    };
    const heartbeat = setInterval(() => {
      renewing ??= withOrg(orgId, renew).catch(error => logger.error("stripe.replay.renewal_failed", error, { orgId }))
        .finally(() => { renewing = undefined; });
    }, 30_000).unref();
    const replay = async (row: Claim) => {
      if (stopped()) return;
      // Hand the final timestamp to settlement only after any heartbeat in flight has finished.
      const takeLease = async () => {
        active.delete(row);
        await renewing;
        return row.fence;
      };
      try {
        if (row.attempt_count > BACKOFF.length) {
          await takeLease();
          const exhausted = await db.execute(sql`update base.cm__provider_events set lease_until = null, next_attempt_at = null,
            terminal_disposition = 'dead_letter', last_error = 'replay_exhausted' where ${owned(orgId, row)} returning event_id`);
          counts.deadLettered += exhausted.rows.length;
          counts.skipped++;
          return;
        }
        const handler = handlers.get(row.provider)!;
        const result = await handler(db, deps, orgId, row, takeLease);
        counts[result]++;
      } catch (error) {
        await takeLease();
        const reasonCode = error instanceof Error && error.message === "Receipt lease lost" ? "lease_lost"
          : error instanceof Error && /route mismatch$/.test(error.message) ? "route_mismatch"
            : error instanceof AdyenParentMissing ? "parent_missing" : "replay_failed";
        logger.warn("provider.replay.failed", { orgId, provider: row.provider, eventId: row.event_id, reasonCode, attemptCount: row.attempt_count + 1 });
        const outcome = await failReceipt(db, orgId, row);
        if (!outcome) counts.skipped++;
        else {
          counts.failed++;
          if (outcome.dead) {
            counts.deadLettered++;
            logger.warn("provider.webhook.dead_letter", { orgId, provider: row.provider, eventId: row.event_id });
          }
        }
      } finally {
        active.delete(row);
      }
    };
    try {
      let claimed = 0;
      while (claimed < bound && !stopped()) {
        await renewing;
        if (stopped()) break;
        const batch = await claimBatch(db, orgId, token, providers, Math.min(CONCURRENCY, bound - claimed));
        if (!batch.length) {
          if (!claimed && !stopped()) {
            const held = await db.execute(sql`select 1 from base.cm__provider_events where org_id = ${orgId}
              and provider = any(${sql.param(providers)}::text[]) and processed_at is null and (terminal_disposition is not null
                or next_attempt_at > now() or lease_until > now() or ${replayDeadLetteredAt} is not null) limit 500`);
            counts.skipped = held.rows.length;
          }
          break;
        }
        claimed += batch.length;
        for (const row of batch) active.add(row);
        // Keyless subscription and invoice events can share a lifecycle even in versioned envelopes.
        const width = batch.some(row => row.keyless) ? 1 : batch.length;
        for (let i = 0; i < batch.length && !stopped(); i += width) {
          const results = await Promise.allSettled(batch.slice(i, i + width).map(replay));
          const failed = results.find(result => result.status === "rejected");
          if (failed) throw failed.reason;
        }
      }
      if (!stopped()) {
        const gatewayDue = experimental ? sql`(o.payment_provider in ('nmi', 'authorizenet') and o.operation <> ${REVERSAL_CLAIM_OPERATION} and o.next_due_at <= now()) or ` : sql``;
        const due = await db.execute(sql`select 1 from (
          select 1 from base.cm__provider_operations o
          where o.org_id = ${orgId} and (
            ${gatewayDue}
            ${paypalDueOperationsSql()}
          )
          union all
          select 1 from base.cm__refunds r
          where r.org_id = ${orgId}
            and r.payment_provider = 'paypal'
            and r.status = 'pending'
            and r.provider_refund_id is not null
            and not exists (
              select 1 from base.cm__provider_operations o
              where o.org_id = r.org_id
                and o.payment_provider = 'paypal'
                and o.provider_account_id = r.provider_account_id
                and o.merchant_account_id = r.merchant_account_id
                and o.operation in ('refund', 'refund_poll')
                and o.remote_id = r.provider_refund_id
                and o.next_due_at is not null
                and o.next_due_at > now()
            )
        ) due_work limit 1`);
        if (due.rows.length) {
          const gateways = await replayGateways(db, deps, orgId, env);
          for (const gateway of gateways.values()) {
            if (isExperimentalProvider(gateway.route.paymentProvider) && !experimental) continue;
            if (gateway.route.paymentProvider === "paypal") {
              await pollPayPalOperations(db, gateway, new Date(), stopped);
            } else {
              await pollGatewayOperations(db, gateway, new Date(), stopped);
            }
          }
        }
      }
      return counts;
    } finally {
      clearInterval(heartbeat);
      await renewing;
      try {
        if (active.size) await db.execute(sql`update base.cm__provider_events set lease_until = null
          where ${ownedBatch(orgId, [...active])}`);
      } finally {
        await db.execute(sql`delete from base.cm__shop_cron_schedule
          where org_id = ${orgId} and job = 'stripe-replay-lease' and attempted_at = ${token}::timestamptz`);
      }
    }
  });
}

type Claim = {
  keyless: boolean;
  provider: PaymentProviderId; event_id: string; type: string; payload: unknown; fence: string; attempt_count: number;
  provider_account_id: string | null; merchant_account_id: string | null;
};

// Rank before locking. A live lease keeps the entire payment out of the batch,
// even if its original worker has already lost the shop slot.
async function claimBatch(db: Db, orgId: string, token: string, providers: PaymentProviderId[], batchSize = CONCURRENCY) {
  const { rows } = await db.execute<Claim>(sql`
    with ranked as (
      select org_id, provider, event_id, row_number() over (
        partition by provider, coalesce(provider_payment_id, provider_charge_id, provider_dispute_id, provider_refund_id, event_id)
        order by coalesce(lease_until > now(), false) desc, received_at, event_id
      ) as position
      from base.cm__provider_events
      where org_id = ${orgId} and provider = any(${sql.param(providers)}::text[]) and processed_at is null
        and terminal_disposition is null and (next_attempt_at is null or next_attempt_at <= now())
        and ${replayDeadLetteredAt} is null
    ), due as (
      select org_id, provider, event_id, least(${BACKOFF.length + 1}, greatest(attempt_count, ${replayAttempts})) as attempts
      from base.cm__provider_events join ranked using (org_id, provider, event_id)
      where position = 1 and processed_at is null and (lease_until is null or lease_until <= now())
        and terminal_disposition is null and (next_attempt_at is null or next_attempt_at <= now())
        and ${replayDeadLetteredAt} is null
        and exists (select from base.cm__shop_cron_schedule where org_id = ${orgId}
          and job = 'stripe-replay-lease' and attempted_at = ${token}::timestamptz)
      order by received_at, event_id, provider limit ${batchSize} for update of cm__provider_events skip locked
    ), claimed as (
      update base.cm__provider_events e set lease_until = clock_timestamp() + interval '2 minutes',
        attempt_count = due.attempts
      from due where (e.org_id, e.provider, e.event_id) = (due.org_id, due.provider, due.event_id)
      returning e.provider, e.event_id, e.type, e.payload, e.attempt_count, e.lease_until::text as fence,
        e.provider_account_id, e.merchant_account_id, e.received_at,
        coalesce(e.provider_payment_id, e.provider_charge_id, e.provider_dispute_id, e.provider_refund_id) is null as keyless
    ) select * from claimed order by received_at, event_id, provider`);
  return rows;
}

function owned(orgId: string, row: Claim, fence = row.fence) {
  return sql`org_id = ${orgId} and provider = ${row.provider} and event_id = ${row.event_id}
    and processed_at is null and lease_until = ${fence}::timestamptz and lease_until > clock_timestamp()`;
}

function ownedBatch(orgId: string, batch: Claim[]) {
  return sql`org_id = ${orgId} and processed_at is null and lease_until > clock_timestamp()
    and event_id = any(${sql.param(batch.map(row => row.event_id))}::text[])
    and (provider, event_id, lease_until) in (${sql.join(batch.map(row =>
      sql`(${row.provider}, ${row.event_id}, ${row.fence}::timestamptz)`), sql`, `)})`;
}

async function failReceipt(db: Db, orgId: string, row: Claim) {
  // Mirror retry history for the legacy CLI and health reader until they drain.
  const { rows } = await db.execute<{ dead: boolean }>(sql`update base.cm__provider_events
    set attempt_count = attempt_count + 1, lease_until = null, last_error = 'replay_failed',
      next_attempt_at = now() + (${sql.param(BACKOFF)}::int[])[attempt_count + 1] * interval '1 minute',
      terminal_disposition = case when attempt_count >= ${BACKOFF.length} then 'dead_letter' end,
      payload = case when jsonb_typeof(payload) = 'object' then jsonb_set(payload, '{archway_replay}',
        jsonb_strip_nulls(jsonb_build_object('attempts', attempt_count + 1, 'lastFailedAt', now(),
          'deadLetteredAt', case when attempt_count >= ${BACKOFF.length} then now() end))) else payload end
    where ${owned(orgId, row)} returning terminal_disposition = 'dead_letter' as dead`);
  return rows[0];
}

async function replayStripe(db: Db, deps: Payments, orgId: string, row: Claim, takeLease: () => Promise<string>): ReturnType<ReplayHandler> {
  await assertStripeRoute(db, orgId, row);
  if (row.event_id.startsWith(RECOVERY_PREFIX) || isRecoveryEvent(row.payload)) {
    const session = recoverySessionOf(row.payload) ?? row.event_id.slice(RECOVERY_PREFIX.length);
    if (!session.startsWith("cs_") || recoveryEventId(session) !== row.event_id) throw new Error("Invalid recovery");
    const result = await recoverCheckout(db, deps, orgId, session, {}, takeLease);
    if (result.outcome === "already_ordered") {
      await takeLease();
      await db.execute(sql`update base.cm__provider_events set processed_at = now(), last_error = null,
        lease_until = null, next_attempt_at = null where ${owned(orgId, row)}`);
      return "duplicate";
    }
    return "processed";
  }
  return replayStripeReceipt(db, deps.stripe, orgId, row, takeLease);
}

/**
 * An Adyen receipt: take the final lease (no heartbeat runs after this), then in one transaction lock the receipt under that fence, re-read its
 * route from the org's own accounts (Adyen, the stored mode, the stored merchant account), apply its effect and mark it processed. Nothing here
 * calls Adyen, so no lock is held across network I/O. Any failure rolls the effect back with the receipt; the caller records the retry.
 */
async function replayAdyen(db: Db, _deps: Payments, orgId: string, row: Claim, takeLease: () => Promise<string>): ReturnType<ReplayHandler> {
  const fence = await takeLease();
  return withTx(db, async (tx) => {
    const receipt = owned(orgId, row, fence);
    const { rows } = await tx.execute<{ payload: AdyenStoredEvent; received_at: string; provider_payment_id: string | null;
      provider_charge_id: string | null; provider_refund_id: string | null; provider_dispute_id: string | null }>(sql`
      select payload, received_at::text, provider_payment_id, provider_charge_id, provider_refund_id, provider_dispute_id
      from base.cm__provider_events
      where ${receipt} and terminal_disposition is null and envelope_version = 1
        and provider_account_id = ${row.provider_account_id} and merchant_account_id = ${row.merchant_account_id}
      for update`);
    const locked = rows[0];
    const event = locked?.payload;
    if (!event || event.version !== 1 || event.eventCode !== row.type || typeof event.live !== "boolean") throw new Error("Invalid Adyen receipt");
    // The indexed references were derived from the signed tuple at storage; a payload that disagrees with them is not this receipt.
    const refs = adyenReferences(event);
    if (refs.providerPaymentId !== locked.provider_payment_id || refs.providerChargeId !== locked.provider_charge_id ||
        refs.providerRefundId !== locked.provider_refund_id || refs.providerDisputeId !== locked.provider_dispute_id) throw new Error("Invalid Adyen receipt");
    const account = await tx.execute<{ external_ref: string }>(sql`select m.external_ref from base.cm__payment_accounts a
      join base.cm__payment_merchant_accounts m on m.org_id = a.org_id and m.provider_account_id = a.id
      where a.org_id = ${orgId} and a.payment_provider = 'adyen' and a.live = ${event.live}
        and a.id = ${row.provider_account_id} and m.id = ${row.merchant_account_id}`);
    if (account.rows.length !== 1 || account.rows[0].external_ref !== event.merchantAccountCode) throw new Error("Adyen route mismatch");
    const route: Route = Object.freeze({ orgId, paymentProvider: "adyen", accountId: row.provider_account_id!, merchantAccountId: row.merchant_account_id!, live: event.live });
    await applyAdyenReceipt(tx, route, { eventId: row.event_id, payload: event, receivedAt: new Date(locked.received_at) }, new Date());
    const done = await tx.execute(sql`update base.cm__provider_events set processed_at = now(), last_error = null,
      lease_until = null, next_attempt_at = null where ${receipt} returning event_id`);
    if (!done.rows.length) throw new Error("Receipt lease lost");
    return "processed" as const;
  }, { orgId });
}

async function replayBraintree(db: Db, _deps: Payments, orgId: string, row: Claim, takeLease: () => Promise<string>): ReturnType<ReplayHandler> {
  const fence = await takeLease();
  return withTx(db, async tx => {
    const receipt = owned(orgId, row, fence);
    const { rows } = await tx.execute<{ payload: StoredBraintreeEvent }>(sql`
      select payload from base.cm__provider_events
      where ${receipt} and terminal_disposition is null and envelope_version = 1
        and provider_account_id = ${row.provider_account_id} and merchant_account_id = ${row.merchant_account_id}
        and provider_payment_id is not distinct from payload->>'providerPaymentId'
        and provider_refund_id is not distinct from payload->>'providerRefundId'
        and provider_dispute_id is not distinct from payload->>'providerDisputeId'
      for update`);
    const event = rows[0]?.payload;
    if (!event || event.version !== 1 || event.quarantined || event.eventId !== row.event_id ||
        event.notificationKind !== row.type || event.route?.orgId !== orgId || event.route.paymentProvider !== "braintree" ||
        event.route.accountId !== row.provider_account_id || event.route.merchantAccountId !== row.merchant_account_id)
      throw new Error("Invalid Braintree receipt");
    const { route } = event;
    const account = await tx.execute(sql`select 1 from base.cm__payment_accounts a
      join base.cm__payment_merchant_accounts m on m.org_id = a.org_id and m.provider_account_id = a.id
      where a.org_id = ${orgId} and a.payment_provider = 'braintree' and a.live = ${route.live}
        and a.id = ${route.accountId} and m.id = ${route.merchantAccountId}`);
    if (!account.rows.length) throw new Error("Braintree route mismatch");

    const now = new Date();
    // JSONB stores bigint minor units as base-ten strings.
    const amount = event.kind === "refund" ? event.refund.amount : event.kind === "payment" ? event.payment.amount :
      event.kind === "dispute" ? event.amount : null;
    if (amount) {
      if (!/^\d+$/.test(String(amount.minor))) throw new Error("Invalid Braintree amount");
      amount.minor = BigInt(amount.minor);
    }
    switch (event.kind) {
      case "dispute":
        if (event.id !== event.providerDisputeId || event.paymentId !== event.providerPaymentId)
          throw new Error("Braintree dispute mismatch");
        if (await applyProviderDispute(tx, event, now) === "unknown_order") throw new Error("unknown_order");
        break;
      case "refund":
      case "payment":
        await applyBraintreeSettlement(tx, event, now);
        break;
      case "method":
        await revokeOwnedMethod(tx, event);
        break;
      case "ignored":
        break;
      default:
        throw new Error("Unsupported Braintree receipt");
    }
    const done = await tx.execute(sql`update base.cm__provider_events set processed_at = now(), last_error = null,
      lease_until = null, next_attempt_at = null where ${receipt} returning event_id`);
    if (!done.rows.length) throw new Error("Receipt lease lost");
    return "processed" as const;
  }, { orgId });
}

function replayGateways(db: Db, deps: Payments, orgId: string, env?: NodeJS.ProcessEnv) {
  if (deps.scheduledRegistry) return deps.scheduledRegistry(db, orgId);
  if (deps.registry) return deps.registry(orgId);
  return paymentsFor(orgId, env).scheduledRegistry?.(db, orgId) ?? new Map<string, PaymentGatewayPort>();
}

async function retryPayPalReconciledCheckoutRelease(
  db: Db,
  route: Route,
  op: typeof ops.$inferSelect,
  now: Date,
) {
  const onPayPalRoute = and(
    eq(ops.orgId, route.orgId),
    eq(ops.paymentProvider, "paypal"),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
  );
  const where = and(onPayPalRoute, eq(ops.operationKey, op.operationKey), eq(ops.attemptFence, op.attemptFence));
  const nextDueAt = new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS);
  const ORDER_PLACED_RETRY = Symbol("order_placed_retry");
  const runTx = () => withTx(db, async (tx) => {
    const [reqSnap] = /^[0-9a-f]{32}/i.test(op.requestDigest)
      ? await tx.select({ money: snapshots.money }).from(snapshots).where(and(
        eq(snapshots.orgId, route.orgId),
        eq(snapshots.id, paypalRequestSnapshotId(op.requestDigest)),
      )).limit(1)
      : [];
    const req = reqSnap?.money as Record<string, unknown> | undefined;
    const sessionId = typeof req?.sessionId === "string" && req.sessionId ? req.sessionId : null;
    const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
    const keyCheckoutId = op.operationKey.startsWith("paypal_confirm_")
      ? op.operationKey.slice("paypal_confirm_".length)
      : "";
    const matchPredicates = [
      ...(UUID_RE.test(keyCheckoutId) ? [eq(checkouts.id, keyCheckoutId)] : []),
      ...(reqCheckoutId ? [eq(checkouts.id, reqCheckoutId)] : []),
      ...(sessionId ? [eq(checkouts.providerSessionId, sessionId)] : []),
      ...(op.remoteId ? [eq(checkouts.providerPaymentId, op.remoteId)] : []),
    ];
    const [chk] = matchPredicates.length > 0
      ? await tx.select({
        id: checkouts.id,
        providerSessionId: checkouts.providerSessionId,
        providerPaymentId: checkouts.providerPaymentId,
      }).from(checkouts).where(and(
        eq(checkouts.orgId, route.orgId),
        eq(checkouts.paymentProvider, "paypal"),
        eq(checkouts.providerAccountId, route.accountId),
        eq(checkouts.merchantAccountId, route.merchantAccountId),
        or(...matchPredicates),
      )).limit(1)
      : [];
    // Global lock order: orders -> provider_operations -> (customers -> carts ->) checkouts.
    const [placedOrder] = chk
      ? await tx.select().from(orders)
        .where(and(eq(orders.orgId, route.orgId), eq(orders.checkoutId, chk.id))).for("update")
      : [];
    const [lockedOp] = await tx.select().from(ops).where(where).for("update");
    if (!lockedOp || lockedOp.state !== "unknown" || lockedOp.lastErrorCode !== CHECKOUT_RELEASE_FAILED_ERROR) return;
    if (chk) {
      const releaseSessionId = sessionId ?? chk.providerSessionId;
      const releaseExpect = !chk.providerPaymentId
        ? {
          stripeSessionId: releaseSessionId,
          route: {
            paymentProvider: "paypal" as const,
            providerAccountId: route.accountId,
            merchantAccountId: route.merchantAccountId,
          },
          paypalRefused: true,
        }
        : undefined;
      const released = await releaseCheckout(tx, route.orgId, chk.id, releaseExpect, undefined, lockedOp.remoteId ?? undefined);
      if (!released) {
        const [currentChk] = await tx.select({ status: checkouts.status }).from(checkouts)
          .where(and(eq(checkouts.orgId, route.orgId), eq(checkouts.id, chk.id))).limit(1);
        if (currentChk?.status === "open") {
          logger.warn("paypal.checkout_release_failed", {
            orgId: route.orgId,
            provider: "paypal",
            operationKey: lockedOp.operationKey,
            checkoutId: chk.id,
            remoteId: lockedOp.remoteId,
          });
          await tx.update(ops).set({
            state: "unknown",
            lastErrorCode: CHECKOUT_RELEASE_FAILED_ERROR,
            leaseUntil: null,
            nextDueAt,
            updatedAt: now,
          }).where(where);
          return;
        }
        if (currentChk?.status === "completed") {
          if (!placedOrder) throw ORDER_PLACED_RETRY;
          const prefix = "PayPal payment reversed after order placement";
          await editFlag(tx, placedOrder, (current) => withSegment(current, prefix, `${prefix}. Review manually.`), now);
        }
      }
    }
    await tx.update(ops).set({
      state: "refused",
      lastErrorCode: "reconciled_refunded",
      leaseUntil: null,
      nextDueAt: null,
      updatedAt: now,
    }).where(where);
  }, { orgId: route.orgId });
  try {
    await runTx();
  } catch (err) {
    if (err !== ORDER_PLACED_RETRY) throw err;
    await runTx();
  }
}

export async function pollPayPalOperations(db: Db, gateway: PaymentGatewayPort, now: Date, stopped: () => boolean = () => false) {
  const { route } = gateway;
  return withOrg(route.orgId, async () => {
    const onPayPalRoute = and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, "paypal"),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
    );
    const due = await db.select().from(ops).where(and(
      onPayPalRoute,
      ne(ops.operation, REVERSAL_CLAIM_OPERATION),
      or(
        and(
          or(isNull(ops.nextDueAt), lte(ops.nextDueAt, now)),
          or(isNull(ops.lastErrorCode), notInArray(ops.lastErrorCode, PAYPAL_TERMINAL_ERRORS)),
          or(eq(ops.state, "unknown"), and(eq(ops.state, "sent"), or(isNull(ops.leaseUntil), lte(ops.leaseUntil, now)))),
        ),
        and(
          eq(ops.operation, "confirm"),
          eq(ops.state, "unknown"),
          eq(ops.lastErrorCode, CHECKOUT_RELEASE_FAILED_ERROR),
          isNotNull(ops.nextDueAt),
          lte(ops.nextDueAt, now),
        ),
        and(
          eq(ops.state, "confirmed"),
          inArray(ops.operation, ["refund", "confirm"]),
          isNotNull(ops.nextDueAt),
          lte(ops.nextDueAt, now),
        ),
        and(
          eq(ops.state, "confirmed"),
          eq(ops.operation, "confirm"),
          isNull(ops.nextDueAt),
          sql`exists (
            select 1 from base.cm__checkouts c
            left join base.cm__payment_snapshots s
              on s.org_id = ${ops.orgId}
              and s.id = case
                when ${ops.requestDigest} ~ '^[0-9a-fA-F]{32}' then left(${ops.requestDigest}, 32)::uuid
                else null
              end
            where c.org_id = ${ops.orgId}
              and c.payment_provider = 'paypal'
              and c.provider_account_id = ${ops.providerAccountId}
              and c.merchant_account_id = ${ops.merchantAccountId}
              and c.status = 'open'
              and (
                ${ops.operationKey} = 'paypal_confirm_' || c.id::text
                or (${ops.remoteId} is not null and c.provider_payment_id = ${ops.remoteId})
                or (s.money->>'checkoutId' is not null and c.id::text = s.money->>'checkoutId')
                or (s.money->>'sessionId' is not null and c.provider_session_id = s.money->>'sessionId')
              )
              and not exists (
                select 1 from base.cm__orders ord
                where ord.org_id = c.org_id and ord.checkout_id = c.id
              )
          )`,
        ),
      ),
    )).orderBy(sql`coalesce(${ops.nextDueAt}, ${ops.updatedAt})`, ops.createdAt).limit(25);
    for (const op of due) {
      if (stopped()) return;
      const where = and(onPayPalRoute, eq(ops.operationKey, op.operationKey), eq(ops.attemptFence, op.attemptFence));
      try {
        if (op.operation === "confirm" && op.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR) {
          await retryPayPalReconciledCheckoutRelease(db, route, op, now);
          continue;
        }
        const read = await gateway.findOperation(op.operationKey, { timeoutMs: 5000, retries: 1 });
        if (read.ok && read.value) {
          const result = read.value;
          await withTx(db, async tx => {
            if ("status" in result) {
              if (op.operation === "refund") {
                const [order] = await tx.select().from(orders).where(and(
                  eq(orders.orgId, route.orgId),
                  eq(orders.paymentProvider, "paypal"),
                  eq(orders.providerAccountId, route.accountId),
                  eq(orders.merchantAccountId, route.merchantAccountId),
                  or(eq(orders.providerChargeId, result.paymentId), eq(orders.providerPaymentId, result.paymentId)),
                )).for("update");
                if (order?.providerPaymentId && UUID_RE.test(op.operationKey)) {
                  await tx.update(refunds).set({ providerRefundId: result.id }).where(and(
                    eq(refunds.orgId, route.orgId),
                    eq(refunds.orderId, order.id),
                    eq(refunds.id, op.operationKey),
                    eq(refunds.providerPaymentId, order.providerPaymentId),
                    isNull(refunds.providerRefundId),
                  ));
                }
                if (result.status === "pending") {
                  const alreadyTerminal = await hasTerminalPayPalRefundSnapshot(tx, route.orgId, op.requestDigest);
                  await tx.update(ops).set({
                    lastErrorCode: null,
                    nextDueAt: alreadyTerminal ? null : new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS),
                    updatedAt: now,
                  }).where(where);
                  return;
                }
                if (order?.providerPaymentId) {
                  const settled = await settleDirectRefund(tx, {
                    kind: "refund",
                    route,
                    version: 1,
                    eventId: op.operationKey,
                    occurredAt: now.toISOString(),
                    providerPaymentId: order.providerPaymentId,
                    providerChargeId: result.paymentId,
                    providerRefundId: result.id,
                    refund: { ...result, paymentId: order.providerPaymentId },
                  }, now);
                  if (settled === "late_credit") return;
                }
                if (result.status === "failed") {
                  const claimKey = op.operationKey.startsWith("recon_refund_") ? reversalClaimKey(op.operationKey) : null;
                  if (claimKey) {
                    await tx.select({ key: ops.operationKey }).from(ops).where(and(
                      onPayPalRoute,
                      inArray(ops.operationKey, [op.operationKey, claimKey].sort()),
                    )).orderBy(asc(ops.operationKey)).for("update");
                  }
                  await tx.update(ops).set({
                    state: "refused",
                    remoteId: result.id,
                    lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
                    leaseUntil: null,
                    nextDueAt: null,
                    updatedAt: now,
                  }).where(where);
                  if (claimKey) {
                    await tx.update(ops).set({
                      state: "refused",
                      lastErrorCode: "reconciled_failed",
                      leaseUntil: null,
                      nextDueAt: null,
                      updatedAt: now,
                    }).where(and(onPayPalRoute, eq(ops.operation, REVERSAL_CLAIM_OPERATION), eq(ops.operationKey, claimKey)));
                  }
                  return;
                }
              }
            } else if (op.operation === "confirm") {
              const keyCheckoutId = op.operationKey.startsWith("paypal_confirm_")
                ? op.operationKey.slice("paypal_confirm_".length)
                : "";
              const targetCheckoutId = UUID_RE.test(result.checkoutId)
                ? result.checkoutId
                : UUID_RE.test(keyCheckoutId)
                  ? keyCheckoutId
                  : null;
              const [checkout] = targetCheckoutId
                ? await tx.select({ id: checkouts.id }).from(checkouts).where(and(
                  eq(checkouts.orgId, route.orgId),
                  eq(checkouts.id, targetCheckoutId),
                  eq(checkouts.paymentProvider, "paypal"),
                  eq(checkouts.providerAccountId, route.accountId),
                  eq(checkouts.merchantAccountId, route.merchantAccountId),
                )).limit(1)
                : result.sessionId
                  ? await tx.select({ id: checkouts.id }).from(checkouts).where(and(
                    eq(checkouts.orgId, route.orgId),
                    eq(checkouts.providerSessionId, result.sessionId),
                    eq(checkouts.paymentProvider, "paypal"),
                    eq(checkouts.providerAccountId, route.accountId),
                    eq(checkouts.merchantAccountId, route.merchantAccountId),
                  )).limit(1)
                  : [];
              if (checkout) {
                const paymentToApply = result.checkoutId === checkout.id ? result : { ...result, checkoutId: checkout.id };
                await applyGatewayCheckout(tx, route, paymentToApply, now, { shippingVerified: true });
              }
              if (result.state === "processing") {
                await tx.update(ops).set({
                  state: "unknown",
                  ...(result.paymentId ? { remoteId: result.paymentId } : {}),
                  lastErrorCode: PAYPAL_CAPTURE_PENDING_ERROR,
                  nextDueAt: new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS),
                  updatedAt: now,
                }).where(where);
                return;
              }
            } else if (op.operation === "capture" || op.operation === "void") {
              if (UUID_RE.test(result.checkoutId) || result.chargeId) {
                await reconcileManualCheckout(tx, route, result, now);
              }
            }
            const settledClaimKey =
              (op.operation === "refund" && op.operationKey.startsWith("recon_refund_") && "status" in result && result.status === "succeeded")
              || (op.operation === "void" && op.operationKey.startsWith("recon_void_") && "state" in result && result.state === "voided")
                ? reversalClaimKey(op.operationKey)
                : null;
            if (settledClaimKey) {
              await tx.select({ key: ops.operationKey }).from(ops).where(and(
                onPayPalRoute,
                inArray(ops.operationKey, [op.operationKey, settledClaimKey].sort()),
              )).orderBy(asc(ops.operationKey)).for("update");
            }
            await tx.update(ops).set({ nextDueAt: null, lastErrorCode: null, updatedAt: now })
              .where(and(where, or(isNull(ops.lastErrorCode), ne(ops.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR))));
            if (settledClaimKey) {
              await tx.update(ops).set({
                state: "confirmed",
                lastErrorCode: null,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: now,
              }).where(and(onPayPalRoute, eq(ops.operation, REVERSAL_CLAIM_OPERATION), eq(ops.operationKey, settledClaimKey)));
            }
          }, { orgId: route.orgId });
          continue;
        }
        const postCaptureMismatch = !read.ok && read.error.kind === "provider" && read.error.reason === "shipping_address_mismatch_after_capture";
        const mismatch = !read.ok && read.error.kind === "provider" && read.error.reason === "shipping_address_mismatch";
        const ambiguousRefund = !read.ok && read.error.kind === "provider" && read.error.reason === "ambiguous_refund";
        const conflict = !read.ok && read.error.code === "conflict";
        if (postCaptureMismatch) {
          logger.warn("paypal.shipping_address_mismatch_after_capture", {
            orgId: route.orgId,
            provider: "paypal",
            operation: op.operation,
            operationKey: op.operationKey,
            remoteId: op.remoteId,
          });
          await withTx(db, async tx => {
            const [latest] = await tx.select({ remoteId: ops.remoteId }).from(ops).where(where).limit(1);
            const paymentRef = latest?.remoteId ?? op.remoteId;
            // Global lock order: orders -> provider_operations.
            const [existingOrder] = paymentRef
              ? await tx.select().from(orders).where(and(
                eq(orders.orgId, route.orgId),
                eq(orders.paymentProvider, "paypal"),
                eq(orders.providerAccountId, route.accountId),
                eq(orders.merchantAccountId, route.merchantAccountId),
                or(eq(orders.providerPaymentId, paymentRef), eq(orders.providerChargeId, paymentRef)),
              )).for("update")
              : [];
            await tx.update(ops).set({
              state: "unknown",
              lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
              nextDueAt: null,
              updatedAt: now,
            }).where(and(where, inArray(ops.state, ["sent", "unknown"])));
            if (existingOrder) {
              const prefix = "PayPal post-capture shipping address mismatch";
              await editFlag(tx, existingOrder, current => withSegment(current, prefix, `${prefix} (${PAYPAL_POST_CAPTURE_MISMATCH_ERROR}).`), now);
            }
          }, { orgId: route.orgId });
          continue;
        }
        if (ambiguousRefund) {
          logger.warn("paypal.refund_ambiguous", {
            orgId: route.orgId,
            provider: "paypal",
            operation: op.operation,
            operationKey: op.operationKey,
          });
          await withTx(db, async tx => {
            const [reqSnap] = await tx.select({ money: snapshots.money }).from(snapshots).where(and(
              eq(snapshots.orgId, route.orgId),
              eq(snapshots.id, paypalRequestSnapshotId(op.requestDigest)),
            )).limit(1);
            const rawPaymentId = (reqSnap?.money as { paymentId?: unknown } | undefined)?.paymentId;
            const captureId = typeof rawPaymentId === "string" ? rawPaymentId : null;
            // Global lock order: orders -> provider_operations.
            const [order] = captureId
              ? await tx.select().from(orders).where(and(
                eq(orders.orgId, route.orgId),
                eq(orders.paymentProvider, "paypal"),
                eq(orders.providerAccountId, route.accountId),
                eq(orders.merchantAccountId, route.merchantAccountId),
                or(eq(orders.providerChargeId, captureId), eq(orders.providerPaymentId, captureId)),
              )).for("update")
              : [];
            await tx.update(ops).set({
              state: "unknown",
              lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
              nextDueAt: null,
              updatedAt: now,
            }).where(and(where, inArray(ops.state, ["sent", "unknown"])));
            if (order) {
              const prefix = `PayPal refund ${op.operationKey} requires manual review`;
              await editFlag(tx, order, current => withSegment(current, prefix, `${prefix} (ambiguous candidate refunds).`), now);
            }
          }, { orgId: route.orgId });
          continue;
        }
        if ((op.state === "confirmed" && (op.operation === "refund" || op.operation === "confirm") && !conflict) ||
            (op.operation === "confirm" && op.lastErrorCode === PAYPAL_CAPTURE_PENDING_ERROR && !conflict)) {
          await db.update(ops).set({
            nextDueAt: new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS),
            updatedAt: now,
          }).where(and(where, eq(ops.state, op.state)));
          continue;
        }
        const index = PAYPAL_SEARCH_BACKOFF_MINUTES.findIndex((_, i) => op.lastErrorCode === "search_" + i) + 1;
        const delay = conflict ? null : PAYPAL_SEARCH_BACKOFF_MINUTES[index];
        if (!delay) logger.warn("paypal.payment_attention", { orgId: route.orgId, provider: "paypal", operation: op.operation });
        await db.update(ops).set({
          lastErrorCode: delay ? "search_" + index : mismatch ? "provider:conflict:shipping_address_mismatch" : conflict ? "conflict" : "manual_review",
          nextDueAt: delay ? new Date(now.getTime() + delay * 60_000) : null,
          updatedAt: now,
        }).where(and(where, eq(ops.state, op.state)));
      } catch {
        logger.warn("paypal.reconciliation_failed", { orgId: route.orgId, provider: "paypal", operation: op.operation });
        await db.update(ops).set({ nextDueAt: new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS), updatedAt: now }).where(where);
      }
    }
    if (!stopped() && isPayPalGateway(gateway)) {
      await sweepUnscheduledPayPalPendingRefunds(db, gateway, now, stopped);
    }
  });
}

async function sweepUnscheduledPayPalPendingRefunds(
  db: Db,
  gateway: PayPalGateway,
  now: Date,
  stopped: () => boolean,
) {
  const { route } = gateway;
  const pendingRows = await db.select({
    refundId: refunds.id,
    orderId: refunds.orderId,
    amountMinor: refunds.amountMinor,
    providerPaymentId: refunds.providerPaymentId,
    providerRefundId: refunds.providerRefundId,
    currency: orders.currency,
    providerChargeId: orders.providerChargeId,
  })
    .from(refunds)
    .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
    .where(and(
      eq(refunds.orgId, route.orgId),
      eq(refunds.paymentProvider, "paypal"),
      eq(refunds.providerAccountId, route.accountId),
      eq(refunds.merchantAccountId, route.merchantAccountId),
      eq(refunds.status, "pending"),
      isNotNull(refunds.providerRefundId),
      sql`not exists (
        select 1 from base.cm__provider_operations o
        where o.org_id = ${refunds.orgId}
          and o.payment_provider = 'paypal'
          and o.provider_account_id = ${refunds.providerAccountId}
          and o.merchant_account_id = ${refunds.merchantAccountId}
          and o.operation in ('refund', 'refund_poll')
          and o.remote_id = ${refunds.providerRefundId}
          and o.next_due_at is not null
          and o.next_due_at > ${now}
      )`,
    ))
    .orderBy(refunds.createdAt)
    .limit(25);

  const onPayPalRoute = and(
    eq(ops.orgId, route.orgId),
    eq(ops.paymentProvider, "paypal"),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
  );

  for (const row of pendingRows) {
    if (stopped()) return;
    const providerRefundId = row.providerRefundId;
    const providerPaymentId = row.providerPaymentId;
    const captureId = row.providerChargeId ?? providerPaymentId;
    if (!providerRefundId || !providerPaymentId || !captureId) continue;
    const expectedAmount = { currency: row.currency, minor: row.amountMinor };
    const [existingRefundOp] = await db.select().from(ops).where(and(
      onPayPalRoute,
      eq(ops.operation, "refund"),
      eq(ops.remoteId, providerRefundId),
    )).limit(1);
    const pollKey = `paypal_ext_refund_${providerRefundId}`;
    const pollDigest = paypalOperationDigest(route, "refund_poll", pollKey, {
      providerRefundId,
      captureId,
      providerPaymentId,
    });
    const nextPollAt = new Date(now.getTime() + PAYPAL_PENDING_REFUND_POLL_MS);

    try {
      const live = await gateway.retrieveRefund(providerRefundId, captureId, expectedAmount, { timeoutMs: 5000, retries: 1 });
      if (!live.ok || !live.value) {
        await withTx(db, async tx => {
          if (existingRefundOp) {
            await tx.update(ops).set({ nextDueAt: nextPollAt, updatedAt: now }).where(and(
              onPayPalRoute, eq(ops.operationKey, existingRefundOp.operationKey),
            ));
          } else {
            await tx.insert(ops).values({
              orgId: route.orgId,
              paymentProvider: "paypal",
              providerAccountId: route.accountId,
              merchantAccountId: route.merchantAccountId,
              operationKey: pollKey,
              operation: "refund_poll",
              requestDigest: pollDigest,
              state: "confirmed",
              remoteId: providerRefundId,
              nextDueAt: nextPollAt,
              createdAt: now,
              updatedAt: now,
            }).onConflictDoUpdate({
              target: [ops.orgId, ops.paymentProvider, ops.providerAccountId, ops.merchantAccountId, ops.operationKey],
              set: { nextDueAt: nextPollAt, updatedAt: now },
            });
          }
        }, { orgId: route.orgId });
        continue;
      }

      const refund = live.value;
      await withTx(db, async tx => {
        await tx.insert(snapshots).values({
          orgId: route.orgId,
          id: paypalExternalRefundSnapshotId(route, refund.id, refund.status),
          money: {
            kind: "paypal_external_refund_observation",
            value: serializePayPalOperation(refund),
            observedAt: now.toISOString(),
          },
          currency: refund.amount.currency,
          lines: [],
          tax: {},
          createdAt: now,
        }).onConflictDoNothing();

        // Global lock order: orders -> refunds -> provider_operations.
        if (refund.status === "succeeded" || refund.status === "failed") {
          const settled = await settleDirectRefund(tx, {
            kind: "refund",
            route,
            version: 1,
            eventId: existingRefundOp ? existingRefundOp.operationKey : `paypal:ext_refund:${refund.id}:${refund.status}`,
            occurredAt: now.toISOString(),
            providerPaymentId,
            providerChargeId: captureId,
            providerRefundId: refund.id,
            refund: { ...refund, paymentId: providerPaymentId },
          }, now);
          if (settled === "late_credit") return;
        }

        if (existingRefundOp) {
          if (existingRefundOp.operationKey.startsWith("recon_refund_") && refund.status !== "pending") {
            await tx.select({ key: ops.operationKey }).from(ops).where(and(
              onPayPalRoute,
              inArray(ops.operationKey, [existingRefundOp.operationKey, reversalClaimKey(existingRefundOp.operationKey)].sort()),
            )).orderBy(asc(ops.operationKey)).for("update");
          }
          await recordPayPalRefundSettlement(tx, route, existingRefundOp, refund, now);
          if (refund.status === "pending") {
            const alreadyTerminal = await hasTerminalPayPalRefundSnapshot(tx, route.orgId, existingRefundOp.requestDigest);
            await tx.update(ops).set({
              nextDueAt: alreadyTerminal ? null : nextPollAt,
              updatedAt: now,
            }).where(and(onPayPalRoute, eq(ops.operationKey, existingRefundOp.operationKey)));
          }
        } else {
          const pollNextDueAt = refund.status === "pending" ? nextPollAt : null;
          const pollState = refund.status === "failed" ? "refused" : "confirmed";
          const pollError = refund.status === "failed" ? PAYPAL_REFUND_FAILED_ERROR : null;
          await tx.insert(ops).values({
            orgId: route.orgId,
            paymentProvider: "paypal",
            providerAccountId: route.accountId,
            merchantAccountId: route.merchantAccountId,
            operationKey: pollKey,
            operation: "refund_poll",
            requestDigest: pollDigest,
            state: pollState,
            remoteId: refund.id,
            lastErrorCode: pollError,
            nextDueAt: pollNextDueAt,
            createdAt: now,
            updatedAt: now,
          }).onConflictDoUpdate({
            target: [ops.orgId, ops.paymentProvider, ops.providerAccountId, ops.merchantAccountId, ops.operationKey],
            set: { state: pollState, remoteId: refund.id, nextDueAt: pollNextDueAt, lastErrorCode: pollError, updatedAt: now },
          });
        }
      }, { orgId: route.orgId });
    } catch {
      logger.warn("paypal.external_refund_reconciliation_failed", {
        orgId: route.orgId,
        provider: "paypal",
        providerRefundId,
      });
    }
  }
}

async function replayGateway(db: Db, deps: Payments, orgId: string, row: Claim, takeLease: () => Promise<string>, env?: NodeJS.ProcessEnv): ReturnType<ReplayHandler> {
  const gateway = row.merchant_account_id && (await replayGateways(db, deps, orgId, env)).get(row.merchant_account_id);
  if (!gateway || gateway.route.orgId !== orgId || gateway.route.paymentProvider !== row.provider ||
      gateway.route.accountId !== row.provider_account_id || gateway.route.merchantAccountId !== row.merchant_account_id)
    throw new Error("Gateway route mismatch");
  const { rows } = await db.execute<{ payload: GatewayDelivery }>(sql`
    select payload from base.cm__provider_events
    where ${owned(orgId, row)} and terminal_disposition is null and envelope_version = 1
      and provider_account_id = ${row.provider_account_id} and merchant_account_id = ${row.merchant_account_id}
      and provider_payment_id is not distinct from payload->>'providerPaymentId'
      and provider_refund_id is not distinct from payload->>'providerRefundId'
      and provider_dispute_id is not distinct from payload->>'providerDisputeId'`);
  const event = rows[0]?.payload;
  if (!event || event.eventId !== row.event_id || event.kind !== row.type || event.live !== gateway.route.live)
    throw new Error("Invalid gateway receipt");
  const effect = await gatewayEffect(db, gateway, event);
  const fence = await takeLease();
  return withTx(db, async tx => {
    const marked = await tx.execute(sql`update base.cm__provider_events set processed_at = now(), last_error = null,
      lease_until = null, next_attempt_at = null where ${owned(orgId, row, fence)}
      and terminal_disposition is null and payload = ${JSON.stringify(row.payload)}::jsonb returning event_id`);
    if (!marked.rows.length) throw new Error("Receipt lease lost");
    await effect(tx);
    return "processed" as const;
  }, { orgId });
}
