import type pg from "pg";

export type PaymentCursor = { table: string; after: string };
export type BackfillOptions = {
  orgId: string;
  live: boolean;
  resolveAccount?: (orgId: string, live: boolean) => Promise<{ accountId: string; live: boolean } | null>;
  batchSize?: number;
  cursor?: PaymentCursor;
  onBatch?: (cursor: PaymentCursor) => Promise<void>;
};

type Route = { status: "ready" | "pending"; providerAccountId: string; merchantAccountId: string };
type Quarantine = { status: "quarantined"; reason: string };
type TableParity = {
  source: number;
  matched: number;
  quarantined: number;
  firstQuarantinedKey?: string;
  currencies: Record<string, { source: string; matched: string }>;
};
type Parity = { gaps: number; quarantined: number; reason?: string; tables: Record<string, TableParity> };

// All SQL fragments are static. The writer and the independent full scan use the same
// legacy projection. A candidate without sufficient evidence counts as a quarantine.
type Copy = {
  table: string;
  key?: string;
  candidate: string;
  proof: string;
  join?: string;
  fields: Record<string, string>;
  amount?: string;
  targetAmount?: string;
  currency?: string;
  mirror?: { key: string; mutable: string[] };
};
const ids = { provider_account_id: "$2::uuid", merchant_account_id: "$3::uuid" };
const route = { payment_provider: "'stripe'::text", ...ids };
const orderJoin = "left join base.cm__orders o on (o.org_id,o.id) = (s.org_id,s.order_id)";
const sessionMode = (field: string) => `coalesce(${field}, '') !~ (case when $4 then '^cs_test_' else '^cs_live_' end)`;
const nativeOrder = `o.id is not null and o.source is distinct from 'shopify' and not o.manual_payment
  and (o.payment_provider is null or (o.payment_provider = 'stripe' and o.provider_account_id = $2 and o.merchant_account_id = $3))
  and (o.provider_payment_id is null or o.provider_payment_id = o.stripe_payment_intent_id)
  and (o.provider_session_id is null or o.provider_session_id = o.stripe_checkout_session_id)`;
const stripeOrder = `${nativeOrder} and ${sessionMode("o.stripe_checkout_session_id")} and (o.stripe_checkout_session_id ~ '^cs_.+' or o.stripe_payment_intent_id ~ '^pi_.+' or o.stripe_invoice_id ~ '^in_.+')`;
const contractJoin = "left join base.cm__subscription_contracts c on (c.org_id,c.id) = (s.org_id,s.contract_id)";
const contractProof = `c.billing_engine = 'stripe_billing' and c.stripe_subscription_id ~ '^sub_.+'
  and (c.payment_provider is null or (c.payment_provider = 'stripe' and c.provider_account_id = $2 and c.merchant_account_id = $3))
  and (c.provider_subscription_id is null or c.provider_subscription_id = c.stripe_subscription_id)`;
const engine = { billing_engine: "'stripe_billing'::text" };
const session = (field: string) => `case when s.${field} ~ '^cs_.+' then s.${field} end`;
const object = "s.payload #> '{data,object}'";
function eventId(prefix: string, field: string) {
  const related = `coalesce(${object} #>> '{${field},id}', ${object} ->> '${field}')`;
  return `case when ${object} ->> 'id' ~ '^${prefix}_.+' then ${object} ->> 'id'
    when ${related} ~ '^${prefix}_.+' then ${related} end`;
}
const finance = {
  ...route, legacy_id: "s.legacy_id", status: "s.status", currency: "s.currency",
  provider_created_at: "s.stripe_created_at", livemode: "s.livemode",
  created_at: "s.created_at", updated_at: "s.updated_at",
};
const copies: Copy[] = [
  {
    table: "checkouts", candidate: "s.stripe_session_id is not null and s.stripe_session_id !~ '^(free_|manual_|shopify:|gift_|invoice:)'",
    proof: `s.stripe_session_id ~ '^(cs|pi)_.+' and ${sessionMode("s.stripe_session_id")}`, amount: "s.total_minor",
    fields: { ...route, provider_session_id: session("stripe_session_id"),
      provider_payment_id: "case when s.stripe_session_id ~ '^pi_' then s.stripe_session_id end",
      billing_engine: "case when s.mode in ('subscription','recurring') then 'stripe_billing' end" },
  },
  {
    table: "orders", candidate: `not s.manual_payment and s.source is distinct from 'shopify'
      and s.stripe_checkout_session_id !~ '^(manual[:_]|free_|gift_|draft_|shopify:|synthetic[:_])'`,
    proof: `${sessionMode("s.stripe_checkout_session_id")} and (s.stripe_checkout_session_id ~ '^cs_.+' or s.stripe_checkout_session_id = s.stripe_payment_intent_id and s.stripe_payment_intent_id ~ '^pi_.+'
      or s.stripe_checkout_session_id = 'invoice:' || s.stripe_invoice_id and s.stripe_invoice_id ~ '^in_.+')
      and (s.stripe_payment_intent_id is null or s.stripe_payment_intent_id ~ '^pi_.+')
      and (s.stripe_charge_id is null or s.stripe_charge_id ~ '^ch_.+')
      and (s.stripe_invoice_id is null or s.stripe_invoice_id ~ '^in_.+')`,
    amount: "s.stripe_amount_total_minor", targetAmount: "s.provider_amount_total_minor",
    fields: { ...route, provider_session_id: session("stripe_checkout_session_id"), provider_payment_id: "s.stripe_payment_intent_id",
      provider_invoice_id: "s.stripe_invoice_id", provider_charge_id: "s.stripe_charge_id", provider_amount_total_minor: "s.stripe_amount_total_minor" },
  },
  {
    table: "draft_orders", candidate: "s.stripe_checkout_session_id is not null and s.stripe_checkout_session_id !~ '^(manual_|free_|draft_|shopify:)'",
    proof: `s.stripe_checkout_session_id ~ '^cs_.+' and ${sessionMode("s.stripe_checkout_session_id")}`, amount: "s.total_minor",
    fields: { ...route, provider_session_id: "s.stripe_checkout_session_id" },
  },
  {
    table: "payment_transactions", join: orderJoin, amount: "s.amount_minor",
    candidate: "s.provider = 'stripe' and s.stripe_object_id !~ '^(manual[:_]|free_|gift_|shopify:|synthetic[:_])' and o.source is distinct from 'shopify'",
    proof: `${nativeOrder} and ${sessionMode("s.stripe_session_id")} and s.stripe_object_id ~ '^(cs|pi|ch|re|dp|in|pyr)_.+'`,
    fields: { ...ids, provider_object_id: "s.stripe_object_id", provider_session_id: session("stripe_session_id"),
      provider_charge_id: "case when s.stripe_object_id ~ '^ch_' then s.stripe_object_id end" },
  },
  {
    table: "payment_attempts", join: orderJoin, candidate: "o.source is distinct from 'shopify'",
    proof: `(s.order_id is null or (${nativeOrder})) and s.stripe_payment_intent_id ~ '^pi_.+'`,
    amount: "s.amount_minor", fields: { ...route, provider_payment_id: "s.stripe_payment_intent_id" },
  },
  {
    table: "refunds", join: orderJoin, amount: "s.amount_minor", currency: "o.currency",
    candidate: `s.gift_transaction_id is null and o.source is distinct from 'shopify' and o.manual_payment is not true
      and coalesce(s.stripe_refund_id,'') !~ '^(shopify:|manual[:_]|gift_|synthetic[:_])'
      and (s.stripe_refund_id is not null or s.payment_intent is not null or o.stripe_amount_total_minor > 0)`,
    proof: `${stripeOrder} and (s.stripe_refund_id is null or s.stripe_refund_id ~ '^(re|pyr)_.+')
      and (s.payment_intent is null or s.payment_intent ~ '^pi_.+')`,
    fields: { ...route, provider_refund_id: "s.stripe_refund_id", provider_payment_id: "coalesce(s.payment_intent,o.stripe_payment_intent_id)" },
  },
  {
    table: "refund_plans", key: "request_id", join: orderJoin, amount: "s.stripe_minor", targetAmount: "s.provider_minor", currency: "o.currency",
    candidate: "s.stripe_minor > 0 and o.source is distinct from 'shopify' and o.manual_payment is not true",
    proof: stripeOrder, fields: { ...route, provider_minor: "s.stripe_minor" },
  },
  {
    table: "disputes", join: orderJoin, candidate: "s.stripe_dispute_id !~ '^shopify:' and o.source is distinct from 'shopify'",
    proof: `${nativeOrder} and s.stripe_dispute_id ~ '^dp_.+' and (s.stripe_charge_id is null or s.stripe_charge_id ~ '^ch_.+')
      and (s.payment_intent is null or s.payment_intent ~ '^pi_.+')`,
    amount: "s.amount_minor", fields: { ...route, provider_dispute_id: "s.stripe_dispute_id", provider_charge_id: "s.stripe_charge_id",
      provider_payment_id: "s.payment_intent" },
  },
  {
    table: "return_settlements", join: orderJoin,
    candidate: "o.source is distinct from 'shopify' and (s.stripe_payment_intent_id is not null or s.stripe_checkout_session_id is not null)",
    proof: `${nativeOrder} and ${sessionMode("s.stripe_checkout_session_id")} and (s.stripe_payment_intent_id is null or s.stripe_payment_intent_id ~ '^pi_.+') and (s.stripe_checkout_session_id is null or s.stripe_checkout_session_id ~ '^cs_.+')`,
    amount: "s.amount_minor", fields: { ...route, provider_payment_id: "s.stripe_payment_intent_id", provider_session_id: "s.stripe_checkout_session_id" },
  },
  {
    table: "agent_payment_attempts", candidate: "true", proof: "s.provider_key ~ '^agentpay_' and (s.provider_payment_id is null or s.provider_payment_id ~ '^pi_.+')",
    amount: "s.amount_minor", fields: { ...route, provider_charge_id: "s.charge_id" },
  },
  {
    table: "reconcile_findings", join: orderJoin,
    candidate: `o.source is distinct from 'shopify' and o.manual_payment is not true and s.subject_ref !~ '^(manual[:_]|free_|gift_|shopify:)'
      and (s.stripe_minor is not null or s.stripe_status is not null or s.payment_intent is not null or s.subject_ref ~ '^(cs|pi|ch|dp|re|in)_'
        or s.kind in ('order_without_stripe_payment','refund_not_at_stripe','dispute_not_at_stripe','tax_sale_missing_at_stripe','tax_reversal_missing_at_stripe'))`,
    proof: `(s.order_id is null or (${nativeOrder})) and (s.payment_intent is null or s.payment_intent ~ '^pi_.+')`,
    amount: "s.stripe_minor", targetAmount: "s.provider_minor", fields: { ...route, provider_minor: "s.stripe_minor", provider_status: "s.stripe_status", provider_payment_id: "s.payment_intent" },
  },
  {
    table: "provider_events", key: "event_id", candidate: "s.provider = 'stripe' and s.event_id !~ '^(evt_recover_|synthetic[:_]|recover[:_]|direct:|shopify:)' and not (s.payload ? 'archway_recovery')",
    proof: `s.event_id ~ '^evt_.+' and (s.payload->>'livemode' is null or s.payload->>'livemode' = $4::boolean::text)
      and (s.payload->>'account' is null or exists (select from base.cm__payment_accounts a
        where a.org_id = s.org_id and a.id = $2 and a.merchant_ref = s.payload->>'account'))`,
    fields: { ...ids, provider_payment_id: eventId("pi", "payment_intent"), provider_charge_id: eventId("ch", "charge"),
      provider_refund_id: eventId("re", "refund"), provider_dispute_id: eventId("dp", "dispute") },
  },
  {
    table: "subscription_contracts", candidate: "s.billing_engine = 'stripe_billing'", proof: "s.stripe_subscription_id ~ '^sub_.+'",
    fields: { ...route, provider_subscription_id: "s.stripe_subscription_id", provider_customer_id: "s.stripe_customer_id",
      provider_payment_method_id: "s.stripe_payment_method_id", provider_payment_method_synced_at: "s.stripe_payment_method_synced_at" },
  },
  {
    table: "subscription_drafts", join: contractJoin, candidate: "s.contract_id is not null or s.stripe_restore_due_at is not null",
    proof: contractProof, fields: { ...route, ...engine, provider_restore_due_at: "s.stripe_restore_due_at" },
  },
  {
    table: "subscription_discounts", join: contractJoin, candidate: "s.contract_id is not null or s.stripe_coupon_id is not null",
    proof: contractProof, fields: { ...engine, provider_coupon_id: "s.stripe_coupon_id", provider_detached_at: "s.stripe_detached_at" },
  },
  {
    table: "subscription_cycle_charges", join: contractJoin, candidate: "s.billing_engine = 'stripe_billing'",
    proof: `${contractProof} and (s.stripe_invoice_id is null or s.stripe_invoice_id ~ '^in_.+')`,
    fields: { ...route, provider_invoice_id: "s.stripe_invoice_id" },
  },
  {
    table: "subscription_billing_attempts", join: contractJoin, candidate: "s.billing_engine = 'stripe_billing'",
    proof: `${contractProof} and s.stripe_invoice_id ~ '^in_.+'`, amount: "s.amount_minor",
    fields: { ...route, provider_invoice_id: "s.stripe_invoice_id" },
  },
  {
    table: "customer_payment_methods", candidate: "true", proof: "s.stripe_payment_method_id ~ '^pm_.+' and s.stripe_customer_id ~ '^cus_.+'",
    fields: { ...route, provider_payment_method_id: "s.stripe_payment_method_id", provider_customer_id: "s.stripe_customer_id" },
  },
  {
    table: "payouts", key: "stripe_payout_id", mirror: {
      key: "provider_payout_id", mutable: ["status", "arrival_date", "automatic", "livemode", "updated_at"],
    }, candidate: "true", proof: "s.livemode = $4",
    amount: "s.amount_minor", targetAmount: "m.amount_minor", fields: { ...finance, provider_payout_id: "s.stripe_payout_id", kind: "'payout'::text",
      amount_minor: "s.amount_minor", arrival_date: "s.arrival_date", automatic: "s.automatic" },
  },
  {
    table: "balance_transactions", key: "stripe_balance_transaction_id", mirror: {
      key: "provider_balance_txn_id",
      mutable: ["provider_payout_id", "status", "available_on", "reporting_category", "provider_type",
        "provider_charge_id", "provider_payment_id", "provider_refund_id", "provider_dispute_id",
        "order_id", "source_id", "source_kind", "updated_at"],
    },
    candidate: "true", proof: "s.livemode = $4", amount: "s.amount_minor", targetAmount: "m.gross_minor",
    fields: { ...finance, provider_balance_txn_id: "s.stripe_balance_transaction_id", provider_payout_id: "s.stripe_payout_id",
      order_id: "s.order_id", source_id: "s.source_id", source_kind: "s.source_kind", provider_type: "s.stripe_type",
      reporting_category: "s.reporting_category", gross_minor: "s.amount_minor", fee_minor: "s.fee_minor", net_minor: "s.net_minor",
      available_on: "s.available_on", provider_charge_id: "s.charge_id", provider_payment_id: "s.payment_intent_id",
      provider_refund_id: "s.refund_id", provider_dispute_id: "s.dispute_id" },
  },
];

async function withVisibility<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    const tables = ["shops", "shop_secrets", "payment_accounts", "payment_merchant_accounts", "provider_payouts",
      "provider_balance_transactions", ...copies.map(copy => copy.table)];
    const { rows: [role] } = await client.query(`
      select (rolsuper or rolbypassrls) and not exists (
        select from unnest($1::text[]) t where pg_catalog.row_security_active(('base.cm__' || t)::regclass)
      ) as visible from pg_catalog.pg_roles where rolname = current_user`, [tables]);
    if (!role?.visible) throw new PaymentBackfillError("Payment backfill requires BYPASSRLS and full visibility on every source and target");
    return await run(client);
  } finally {
    client.release();
  }
}

async function transaction<T>(client: pg.PoolClient, run: () => Promise<T>, readOnly = false) {
  await client.query(readOnly ? "begin isolation level repeatable read read only" : "begin");
  try {
    await client.query("set local lock_timeout = '5s'");
    if (!readOnly) await client.query("set local statement_timeout = '30s'");
    const result = await run();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

const source = (copy: Copy) => `base.cm__${copy.table} s ${copy.join ?? ""}`;
const obligations = copies.map(copy =>
  `exists (select from ${source(copy)} where s.org_id = $1 and (${copy.candidate}))`).join(" or ");

export class PaymentBackfillError extends Error {}
class OwnershipConflict extends PaymentBackfillError {}

async function bootstrap(client: pg.PoolClient, options: BackfillOptions): Promise<Route | Quarantine> {
  const { orgId, live, resolveAccount } = options;
  const resolved = await resolveAccount?.(orgId, live);
  const pending = `pending:${orgId}:${live ? "live" : "test"}`;
  try {
    return await transaction(client, async (): Promise<Route> => {
      const { rows: [shop] } = await client.query(`
        select stripe_account_id from base.cm__shops where org_id = $1`, [orgId]);
      if (!shop) throw new OwnershipConflict("Unknown shop");
      const ref = resolved?.accountId ?? shop.stripe_account_id;
      if ((resolved && (resolved.live !== live || shop.stripe_account_id && shop.stripe_account_id !== ref))
        || (ref != null && !/^acct_[A-Za-z0-9_-]+$/.test(ref))) throw new OwnershipConflict("Stripe ownership or mode mismatch");

      const { rows: [conflicts] } = await client.query(`
        select exists (select from base.cm__shops where org_id <> $1 and stripe_account_id = $3)
          or exists (select from base.cm__payouts where org_id = $1 and livemode <> $2)
          or exists (select from base.cm__balance_transactions where org_id = $1 and livemode <> $2)
          or exists (select from base.cm__provider_events where org_id = $1 and provider = 'stripe' and event_id !~ '^evt_recover_' and not (payload ? 'archway_recovery')
              and (payload->>'livemode' <> $2::boolean::text or payload->>'account' <> $3))
          as conflict`, [orgId, live, ref]);
      if (conflicts.conflict) throw new OwnershipConflict("Legacy Stripe mode or account mismatch");
      // Check configuration presence only. The operator supplies account resolution separately.
      if (!ref && (await client.query(`select 1 from base.cm__shop_secrets
        where org_id = $1 and name = 'stripe.secretKey'`, [orgId])).rowCount)
        throw new OwnershipConflict("Configured Stripe account needs resolution");
      if (!ref && (await client.query(`select ${obligations} as owed`, [orgId])).rows[0].owed)
        throw new OwnershipConflict("Missing account for Stripe obligations");

      // Recheck the ownership evidence under lock after the history scans.
      const locked = await client.query(`select from base.cm__shops
        where org_id = $1 and stripe_account_id is not distinct from $2 for no key update`, [orgId, shop.stripe_account_id]);
      if (!locked.rowCount) throw new OwnershipConflict("Stripe connection changed during bootstrap");

      const { rows: [existing] } = await client.query(`
        select id, merchant_ref, accepting from base.cm__payment_accounts
        where org_id = $1 and payment_provider = 'stripe' and live = $2 and retired_at is null for update`, [orgId, live]);
      if (existing && existing.merchant_ref !== (ref ?? pending)) {
        if (existing.merchant_ref !== pending || existing.accepting) throw new OwnershipConflict("Conflicting active connection");
        await client.query(`update base.cm__payment_accounts set retired_at = now(), updated_at = now()
          where org_id = $1 and id = $2`, [orgId, existing.id]);
      }
      let account = existing?.merchant_ref === (ref ?? pending) ? existing : undefined;
      if (!account) {
        const result = await client.query(`insert into base.cm__payment_accounts
          (org_id,id,payment_provider,merchant_ref,live,accepting)
          values ($1,gen_random_uuid(),'stripe',$2,$3,false) on conflict do nothing returning id`, [orgId, ref ?? pending, live]);
        account = result.rows[0];
      }
      if (!account || (!ref && account.accepting)) throw new OwnershipConflict("Conflicting Stripe principal");
      const externalRef = ref ?? pending;
      await client.query(`insert into base.cm__payment_merchant_accounts
        (org_id,payment_provider,provider_account_id,id,external_ref,is_default)
        values ($1,'stripe',$2,gen_random_uuid(),$3,true) on conflict do nothing`, [orgId, account.id, externalRef]);
      const { rows } = await client.query(`select id, external_ref, active, is_default from base.cm__payment_merchant_accounts
        where org_id = $1 and provider_account_id = $2 for update`, [orgId, account.id]);
      if (rows.length !== 1 || rows[0].external_ref !== externalRef || !rows[0].active || !rows[0].is_default)
        throw new OwnershipConflict("Ambiguous Stripe merchant");
      return { status: ref ? "ready" : "pending", providerAccountId: account.id, merchantAccountId: rows[0].id };
    });
  } catch (error) {
    if (error instanceof OwnershipConflict) return { status: "quarantined", reason: error.message };
    throw error;
  }
}

export function bootstrapStripeAccount(pool: pg.Pool, options: BackfillOptions) {
  return withVisibility(pool, client => bootstrap(client, options));
}

// For in-place copies, populated neutral values are evidence, never overwrite targets.
// A missing legacy value gives us nothing to copy (dual writes can know more).
function projection(copy: Copy) {
  const key = copy.key ?? "id";
  const mirror = copy.mirror;
  const fields = Object.entries(copy.fields);
  const mirrorJoin = copy.mirror ? `left join base.cm__provider_${copy.table} m
    on m.org_id = s.org_id and m.payment_provider = 'stripe' and m.provider_account_id = $2
    and m.merchant_account_id = $3 and m.${copy.mirror.key} = s.${key}` : "";
  // Use the same immutable fields for the scan and the conflict guard at write time.
  const immutable = fields.filter(([name]) => !mirror?.mutable.includes(name));
  const conflict = mirror
    ? `(m.org_id is not null and (${immutable.map(([name, value]) => `m.${name} is distinct from (${value})`).join(" or ")}))
       or (m.org_id is null and exists (select from base.cm__provider_${copy.table} other
         where other.org_id = s.org_id and other.legacy_id = s.legacy_id))`
    : fields.map(([name, value]) =>
      `(s.${name} is not null and (${value}) is not null and s.${name} is distinct from (${value}))`).join(" or ");
  const gap = mirror
    ? `m.org_id is null or ${mirror.mutable.map(name => `m.${name} is distinct from (${copy.fields[name]})`).join(" or ")}`
    : fields.map(([name, value]) => `(s.${name} is null and (${value}) is not null)`).join(" or ")
      + (copy.table === "checkouts" ? " or (s.status = 'open' and s.checkout_handle is null)" : "");
  return {
    key, fields, immutable, from: `${source(copy)} ${mirrorJoin}`,
    eligible: `s.org_id = $1 and (${copy.candidate})`,
    safe: `($2::uuid is not null and $3::uuid is not null and $4::boolean is not null and (${copy.proof}) is true and not (${conflict}))`,
    gap: `(${gap})`,
  };
}

function batchSql(copy: Copy) {
  const { key, fields, immutable, from, eligible, safe, gap } = projection(copy);
  const columns = fields.map(([name]) => name);
  const payoutReady = copy.table === "balance_transactions" ? `and (s.stripe_payout_id is null or exists (
    select from base.cm__provider_payouts p where p.org_id = s.org_id and p.payment_provider = 'stripe'
      and p.provider_account_id = $2 and p.merchant_account_id = $3 and p.provider_payout_id = s.stripe_payout_id))` : "";
  const handle = copy.table === "checkouts" ? `,
      checkout_handle = case when t.status = 'open' and t.checkout_handle is null
        then encode(sha256(convert_to(gen_random_uuid()::text || ':' || gen_random_uuid()::text, 'utf8')), 'hex')
        else t.checkout_handle end` : "";
  const write = copy.mirror
    ? `insert into base.cm__provider_${copy.table} as t (org_id,${columns.join(",")})
       select $1,${columns.join(",")} from batch
       on conflict (org_id, payment_provider, provider_account_id, merchant_account_id, ${copy.mirror.key})
       do update set ${copy.mirror.mutable.map(name => `${name} = excluded.${name}`).join(", ")}
       where t.updated_at <= excluded.updated_at and ${immutable.map(([name]) => `t.${name} is not distinct from excluded.${name}`).join(" and ")}`
    : `update base.cm__${copy.table} t set ${columns.map(name => `${name} = coalesce(t.${name}, b.${name})`).join(", ")}${handle}
       from batch b where t.org_id = $1 and t.${key} = b.pk ${copy.table === "provider_events" ? "and t.provider = 'stripe'" : ""}`;
  return `with batch as materialized (
    select s.${key} as pk, ${fields.map(([name, value]) => `(${value}) as ${name}`).join(", ")}
    from ${from} where ${eligible} and ${safe} and ${gap} ${payoutReady}
      and (s.${key} > $5 or $5 is null)
    order by s.${key} limit $6 for update of s skip locked
  ), written as (${write})
  select pk::text as cursor from batch order by batch.pk desc limit 1`;
}

async function scan(client: pg.PoolClient, options: BackfillOptions, failure?: string): Promise<Parity> {
  const { orgId, live } = options;
  return transaction(client, async () => {
    const shop = await client.query("select from base.cm__shops where org_id = $1", [orgId]);
    if (!shop.rowCount) throw new PaymentBackfillError("Unknown shop");
    const { rows } = await client.query(`
      select a.id, m.id as merchant from base.cm__shops s
      join base.cm__payment_accounts a using (org_id)
      join base.cm__payment_merchant_accounts m on m.org_id = s.org_id and m.provider_account_id = a.id
      where s.org_id = $1 and a.payment_provider = 'stripe' and a.live = $2 and a.retired_at is null
        and a.merchant_ref ~ '^acct_.+' and (s.stripe_account_id is null or s.stripe_account_id = a.merchant_ref)
        and not exists (select from base.cm__shops owner where owner.org_id <> a.org_id and owner.stripe_account_id = a.merchant_ref)
        and m.external_ref = a.merchant_ref and m.is_default and m.active
        and not exists (select from base.cm__payment_merchant_accounts other
          where other.org_id = a.org_id and other.provider_account_id = a.id and other.id <> m.id)`, [orgId, live]);
    const connection = !failure && rows.length === 1 ? rows[0] : undefined;
    const params = [orgId, connection?.id ?? null, connection?.merchant ?? null, live];
    const report: Parity = { gaps: 0, quarantined: 0, tables: {} };
    if (failure) report.reason = failure;
    for (const copy of copies) {
      const { from, eligible, safe, gap, key } = projection(copy);
      const currency = copy.amount ? copy.currency ?? "s.currency" : "null::text";
      const { rows: groups } = await client.query(`
        with audit as (
          select s.${key}::text as pk, ${currency} as currency, ${copy.amount ?? "null::bigint"} as amount,
            ${copy.targetAmount ?? copy.amount ?? "null::bigint"} as target_amount, ${safe} as safe, ${gap} as missing
          from ${from} where ${eligible}
        )
        select currency, count(*)::int as source, count(*) filter (where not safe)::int as quarantined,
          min(pk) filter (where not safe) as first_conflict, count(*) filter (where safe and not missing)::int as matched,
          coalesce(sum(amount),0)::text as total, coalesce(sum(target_amount) filter (where safe and not missing),0)::text as copied
        from audit group by currency`, params);
      const table: TableParity = { source: 0, matched: 0, quarantined: 0, currencies: {} };
      for (const row of groups) {
        table.source += row.source;
        table.matched += row.matched;
        table.quarantined += row.quarantined;
        if (row.first_conflict && (!table.firstQuarantinedKey || row.first_conflict < table.firstQuarantinedKey))
          table.firstQuarantinedKey = row.first_conflict;
        if (row.currency) table.currencies[row.currency] = { source: row.total, matched: row.copied };
      }
      if (copy.mirror) {
        const { rows: [extra] } = await client.query(`
          select count(*)::int as n from base.cm__provider_${copy.table} m
          where m.org_id = $1 and m.payment_provider = 'stripe' and m.livemode = $4
            and not exists (select from base.cm__${copy.table} s where s.org_id = m.org_id and s.${key} = m.${copy.mirror.key}
              and m.provider_account_id = $2 and m.merchant_account_id = $3)`, params);
        table.quarantined += extra.n;
        report.gaps += extra.n;
      }
      report.tables[copy.table] = table;
      report.gaps += table.source - table.matched;
      report.quarantined += table.quarantined;
    }
    return report;
  }, true);
}

export function verifyPaymentBackfillParity(pool: pg.Pool, options: BackfillOptions) {
  return withVisibility(pool, client => scan(client, options));
}

export function backfillPaymentsForOrg(pool: pg.Pool, options: BackfillOptions) {
  return withVisibility(pool, async client => {
    const { orgId, live, batchSize = 500, cursor } = options;
    const start = cursor ? copies.findIndex(copy => copy.table === cursor.table) : 0;
    if (start < 0 || !Number.isSafeInteger(batchSize) || batchSize < 1) throw new PaymentBackfillError("Invalid payment batch or cursor");
    const account = await bootstrap(client, options);
    if (account.status === "quarantined") return scan(client, options, account.reason);
    if (account.status === "pending") return scan(client, options);
    const params = [orgId, account.providerAccountId, account.merchantAccountId, live];
    for (const copy of copies.slice(start)) {
      const sql = batchSql(copy);
      let after = cursor?.table === copy.table ? cursor.after : null;
      for (;;) {
        const { rows } = await transaction(client, async () => {
          const valid = await client.query(`
            select from base.cm__payment_accounts a join base.cm__payment_merchant_accounts m
              on m.org_id = a.org_id and m.provider_account_id = a.id
            join base.cm__shops s on s.org_id = a.org_id
            where a.org_id = $1 and a.id = $2 and m.id = $3 and a.live = $4 and a.retired_at is null
              and not exists (select from base.cm__shops owner where owner.org_id <> a.org_id and owner.stripe_account_id = a.merchant_ref)
              and m.active and m.is_default and not exists (select from base.cm__payment_merchant_accounts other
                where other.org_id = a.org_id and other.provider_account_id = a.id and other.id <> m.id)
              and (s.stripe_account_id is null or s.stripe_account_id = a.merchant_ref)
            for share of a,m,s`, params);
          if (!valid.rowCount) throw new PaymentBackfillError("Stripe connection changed during backfill");
          return client.query<{ cursor: string }>(sql, [...params, after, batchSize]);
        });
        if (!rows.length) break;
        after = rows[0].cursor;
        await options.onBatch?.({ table: copy.table, after });
      }
    }
    return scan(client, options);
  });
}
