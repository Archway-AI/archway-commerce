import { sql } from "drizzle-orm";
import type { StripePort } from "../checkout/stripe.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { connectStripePort } from "../shop/payments.ts";
import { connectEnabled } from "./stripe-connect-config.ts";

const prefix = "payment_method_domain:";

const active = (orgId: string) => sql`
  from base.cm__payment_accounts a
  join base.cm__payment_merchant_accounts m on m.org_id = a.org_id and m.provider_account_id = a.id
    and m.payment_provider = 'stripe' and m.external_ref = a.merchant_ref and m.active
  join base.cm__shops s on s.org_id = a.org_id and s.disabled_at is null
  where a.org_id = ${orgId} and a.payment_provider = 'stripe' and a.auth_mode = 'connect_standard' and a.retired_at is null`;

export async function enqueueConnectDomains(tx: Tx, orgId: string, host?: string) {
  await tx.execute(sql`
    with accounts as (select a.org_id, a.id, m.id as merchant_id ${active(orgId)}),
    hosts as (${host ? sql`select ${host}::text as host` : sql`
      select host from base.cm__domains where org_id = ${orgId} and verified
      union select substr(feed, length(${prefix}::text) + 1) from base.cm__provider_finance_state
        where org_id = ${orgId} and payment_provider = 'stripe' and starts_with(feed, ${prefix})`})
    insert into base.cm__provider_finance_state
      (org_id, payment_provider, provider_account_id, merchant_account_id, feed, page_cursor)
    select org_id, 'stripe', id, merchant_id, ${prefix} || host, gen_random_uuid()::text
    from accounts cross join hosts order by id, host
    on conflict (org_id, payment_provider, provider_account_id, merchant_account_id, feed)
    do update set synced_at = null, attempted_at = null, page_cursor = excluded.page_cursor, updated_at = now()`);
}

type DomainPort = Pick<StripePort, "ensurePaymentMethodDomain" | "validatePaymentMethodDomain" | "disablePaymentMethodDomain">;
type Options = {
  env?: NodeJS.ProcessEnv;
  port?: (live: boolean, account: string, env: NodeJS.ProcessEnv) => DomainPort;
  deadline?: number;
  queuedOnly?: boolean;
};
type Registration = { id: string; managed: boolean; applePay: string; googlePay: string };
type Job = { account: string; live: boolean; parent: string; merchant: string; feed: string; generation: string };

export async function connectDomainStatus(db: Db, orgId: string, accountId: string) {
  const { rows } = await db.execute<{ host: string; applePay: string; googlePay: string }>(sql`
    select d.host, case when f.last_error is not null then 'retrying' else coalesce(f.cursor::jsonb ->> 'applePay', 'pending') end as "applePay",
      case when f.last_error is not null then 'retrying' else coalesce(f.cursor::jsonb ->> 'googlePay', 'pending') end as "googlePay"
    from base.cm__domains d left join base.cm__provider_finance_state f on f.org_id = d.org_id
      and f.payment_provider = 'stripe' and f.provider_account_id = ${accountId} and f.feed = ${prefix} || d.host
    where d.org_id = ${orgId} and d.verified order by d.host`);
  return rows;
}

export async function reconcileConnectPaymentMethodDomains(db: Db, orgId: string, opts: Options = {}) {
  const env = opts.env ?? process.env;
  const test = connectEnabled(false, env);
  const live = connectEnabled(true, env);
  if (!test && !live) return;
  return withOrg(orgId, async () => {
    if (!opts.queuedOnly) await withTx(db, tx => enqueueConnectDomains(tx, orgId), { orgId });
    const { rows } = await db.execute<Job>(sql`
      with accounts as (select a.id, m.id as merchant_id, a.live, a.merchant_ref ${active(orgId)})
      select a.merchant_ref as account, a.live, a.id as parent, a.merchant_id as merchant,
        f.feed, f.page_cursor as generation
      from base.cm__provider_finance_state f join accounts a on a.id = f.provider_account_id and a.merchant_id = f.merchant_account_id
      where f.org_id = ${orgId} and f.payment_provider = 'stripe' and starts_with(f.feed, ${prefix})
        and (case when a.live then ${live}::boolean else ${test} end) and f.synced_at is null
        and (f.sync_lease_until is null or f.sync_lease_until < now())
        and (f.attempted_at is null or f.attempted_at < now() - interval '1 minute')
      order by f.attempted_at nulls first, f.updated_at, f.feed limit 50`);
    for (const job of rows) {
      if (opts.deadline && Date.now() >= opts.deadline) return;
      await reconcileHost(db, orgId, job, env, opts);
    }
  });
}

async function reconcileHost(db: Db, orgId: string, job: Job, env: NodeJS.ProcessEnv, opts: Options) {
  const { account, live, parent, merchant, feed, generation } = job;
  const host = feed.slice(prefix.length);
  const key = sql`org_id = ${orgId} and payment_provider = 'stripe' and provider_account_id = ${parent}
    and merchant_account_id = ${merchant} and feed = ${feed}`;
  const lease = new Date(Date.now() + 60_000);
  const claim = await db.execute<{ registration: Registration | null }>(sql`update base.cm__provider_finance_state set sync_lease_until = ${lease}, attempted_at = now()
    where ${key} and page_cursor = ${generation} and synced_at is null and (sync_lease_until is null or sync_lease_until < now())
    returning cursor::jsonb as registration`);
  if (!claim.rowCount) return;
  const desired = async () => {
    const { rows } = await db.execute<{ verified: boolean }>(sql`
      select exists(select from base.cm__domains where org_id = ${orgId} and host = ${host} and verified) as verified
      ${active(orgId)} and a.id = ${parent} and m.id = ${merchant} and a.live = ${live} and a.merchant_ref = ${account}`);
    return rows[0]?.verified;
  };
  let registration = claim.rows[0].registration;
  let complete = false;
  let failed = false;
  try {
    const verified = await desired();
    if (verified === undefined || !connectEnabled(live, env)) return;
    const port = (opts.port ?? connectStripePort)(live, account, env);
    const options = () => ({ timeoutMs: Math.min(8000, Math.max(1, (opts.deadline ?? Infinity) - Date.now())), retries: 0 as const });
    const idempotency = `connect-domain:${parent}:${generation}`;
    if (!verified) {
      if (registration?.managed) {
        if (!port.disablePaymentMethodDomain) throw new Error("Stripe domain removal unavailable");
        const disabled = await port.disablePaymentMethodDomain(registration.id, idempotency + ":disable", options());
        if (disabled.id !== registration.id || disabled.domain_name !== host || disabled.enabled !== false || disabled.livemode !== live) throw new Error("Stripe domain removal failed");
      }
      registration = null;
      complete = true;
      return;
    }
    if (!port.ensurePaymentMethodDomain || !port.validatePaymentMethodDomain) throw new Error("Stripe domain registration unavailable");
    let changed = false;
    const domain = await port.ensurePaymentMethodDomain(host, idempotency, options(), async () => {
      if (!await desired() || !connectEnabled(live, env)) throw new Error("Stripe domain ownership changed");
      changed = true;
    });
    if (domain.domain_name !== host || domain.livemode !== live || !domain.enabled || !domain.id) throw new Error("Stripe domain mismatch");
    registration = { id: domain.id, managed: changed || (registration?.id === domain.id && registration.managed),
      applePay: domain.apple_pay.status, googlePay: domain.google_pay.status };
    if (!await desired() || !connectEnabled(live, env)) return;
    const result = await port.validatePaymentMethodDomain(domain.id, options());
    if (result.id !== domain.id || result.domain_name !== host || result.livemode !== live || !result.enabled) throw new Error("Stripe domain validation mismatch");
    registration.applePay = result.apple_pay.status;
    registration.googlePay = result.google_pay.status;
    complete = registration.applePay === "active" && registration.googlePay === "active";
  } catch {
    failed = true;
  } finally {
    await db.execute(sql`update base.cm__provider_finance_state set cursor = ${registration && JSON.stringify(registration)},
      synced_at = case when ${complete} and page_cursor = ${generation} then now() end,
      last_error = ${failed ? "Stripe domain reconciliation failed" : null}, sync_lease_until = null, updated_at = now()
      where ${key} and sync_lease_until = ${lease}`);
  }
}
