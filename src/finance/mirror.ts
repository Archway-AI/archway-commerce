import { getTableColumns, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.ts";
import { balanceTransactions, payouts } from "../db/schema.ts";
import type { Route } from "../payments/port.ts";
import { PAYOUT_STATUS } from "./mapping.ts";

// One reversible column map for live writes, the final comparison and Stripe's admin projection.
const names: Record<string, string> = {
  stripe_created_at: "provider_created_at", stripe_payout_id: "provider_payout_id",
  stripe_balance_transaction_id: "provider_balance_txn_id", stripe_type: "provider_type",
  charge_id: "provider_charge_id", payment_intent_id: "provider_payment_id",
  refund_id: "provider_refund_id", dispute_id: "provider_dispute_id",
};
type Feed = "payouts" | "balance_transactions";

function projection(feed: Feed) {
  const payout = feed === "payouts";
  const table = payout ? payouts : balanceTransactions;
  const legacy = Object.values(getTableColumns(table)).map(c => c.name);
  const provider = legacy.map(name => !payout && name === "amount_minor" ? "gross_minor" : names[name] ?? name);
  return {
    table, target: sql.identifier("cm__provider_" + feed), view: sql.identifier("cm__finance_" + feed + "_v"),
    key: payout ? "stripe_payout_id" : "stripe_balance_transaction_id",
    legacy, provider, fields: sql.raw(provider.map((col, i) => `p.${col} as ${legacy[i]}`).join(", ")),
  };
}

const owner = sql`select * from base.cm__provider_finance_state where payment_provider = 'stripe' and is_owner`;
function source(feed: Feed) {
  const { table, view, fields, legacy } = projection(feed);
  return sql`
    select ${sql.raw(legacy.join(", "))} from ${table} l
      where not exists (${owner} and org_id = l.org_id and feed = ${feed})
    union all
    select ${fields} from base.${view} p
      join (${owner} and feed = ${feed}) f using (org_id, payment_provider, provider_account_id, merchant_account_id)
      ${feed === "payouts" ? sql`where p.kind = 'payout'` : sql``}`;
}

const qb = new QueryBuilder();
export const payoutRows = qb.$with("stripe_payouts", getTableColumns(payouts)).as(source("payouts"));
export const transactionRows = qb.$with("stripe_transactions", getTableColumns(balanceTransactions)).as(source("balance_transactions"));

export function scope(route: Route) {
  return sql`org_id = ${route.orgId} and payment_provider = 'stripe'
    and provider_account_id = ${route.accountId} and merchant_account_id = ${route.merchantAccountId}`;
}

export const payoutRank = (alias: "t" | "excluded" | "cm__payouts") => sql`case ${sql.raw(alias)}.status
  ${sql.join(Object.entries(PAYOUT_STATUS).map(([status, value]) => sql`when ${status} then ${value.rank}::int`), sql` `)} end`;

/** Copy only the just-written batch, or the entire cache during a locked handoff. */
export async function mirror(tx: Tx, route: Route, feed: Feed, ids?: string[]) {
  const { table, target, key, legacy, provider } = projection(feed);
  const payout = feed === "payouts";
  const updated = provider.filter(c => !["org_id", names[key], "legacy_id", "livemode", "created_at", "provider_created_at"].includes(c));
  const result = await tx.execute(sql`
    insert into base.${target} as t (${sql.raw(provider.join(", "))}, payment_provider, provider_account_id, merchant_account_id
      ${payout ? sql`, kind` : sql``})
    select ${sql.raw(legacy.join(", "))}, 'stripe', ${route.accountId}, ${route.merchantAccountId} ${payout ? sql`, 'payout'` : sql``}
    from ${table} where org_id = ${route.orgId} and livemode = ${route.live}
      ${ids ? sql`and ${sql.identifier(key)} = any(${sql.param(ids)}::text[])` : sql``}
    on conflict (org_id, payment_provider, provider_account_id, merchant_account_id, ${sql.identifier(names[key])})
    do update set ${sql.raw(updated.map(c => `${c} = excluded.${c}`).join(", "))}
    where t.legacy_id = excluded.legacy_id and t.livemode = excluded.livemode and t.updated_at <= excluded.updated_at
      ${payout ? sql`and t.kind = 'payout' and ${payoutRank("t")} <= ${payoutRank("excluded")}`
        : sql`and (t.status <> 'available' or excluded.status = 'available')`}
      ${ids ? sql`` : payout ? sql`and (t.amount_minor,t.currency) = (excluded.amount_minor,excluded.currency)`
        : sql`and (t.gross_minor,t.fee_minor,t.net_minor,t.currency) = (excluded.gross_minor,excluded.fee_minor,excluded.net_minor,excluded.currency)`}`);
  if (ids && result.rowCount !== ids.length) throw new Error("Finance mirror conflict");
}

export async function compareFeed(tx: Tx, route: Route, feed: Feed) {
  const { table, view, fields, legacy } = projection(feed);
  // Full row equality also checks every payout's due marker, including never-listed payouts.
  const result = await tx.execute(sql`
    with original as (select ${sql.raw(legacy.join(", "))} from ${table} where org_id = ${route.orgId} and livemode = ${route.live}),
      copied as (select ${fields} from base.${view} p where ${scope(route)}
        ${feed === "payouts" ? sql`and kind = 'payout'` : sql``})
    select 1 where (select count(*) from original) <> (select count(*) from copied)
      or exists (select from copied where livemode <> ${route.live})
      or exists (select * from original except select * from copied)`);
  if (result.rowCount) throw new Error(`Finance parity mismatch for ${feed}`);
}
