import { sql, type SQL } from "drizzle-orm";
import { outbox, webhookDeliveries } from "../db/schema.ts";

/**
 * The rows a claim takes, locked: their keys and `next_attempt_at`, the time each was due (a claimer that gives a lease back untried puts the row
 * back at that time). One shop's backlog cannot crowd out the rest: past `limit` due rows across two or more shops, candidates are ranked
 * per shop.
 */
export function pickDue(table: typeof outbox | typeof webhookDeliveries, eligible: SQL, limit: number, onlyOrgId?: string): SQL {
  const ids = table === outbox ? sql`id` : sql`subscription_id, outbox_id`;
  const order = table === outbox ? sql`next_attempt_at, created_at, id` : sql`next_attempt_at, created_at`;
  const fifo = (filter: SQL) => sql`
    select org_id, ${ids}, next_attempt_at from ${table}
    where ${filter} and ${eligible}
    order by ${order} limit ${limit} for update skip locked`;
  if (onlyOrgId) return fifo(sql`org_id = ${onlyOrgId}`);

  // The overflow probe needs any limit + 1 rows. Follow the partial index order so a
  // storefront probe never has to walk the global pending queue in time order.
  const probeOrder = table === outbox ? sql`org_id, ${order}` : sql`next_attempt_at`;
  const byAge = sql`next_attempt_at, created_at, ${ids}`;
  const sameRow = table === outbox ? sql`id = ranked.id`
    : sql`subscription_id = ranked.subscription_id and outbox_id = ranked.outbox_id`;
  // Three branches, one per backlog shape:
  // - small: at most `limit` rows are due, so FIFO over all of them with FOR UPDATE SKIP LOCKED.
  // - single_org: more than `limit` rows are due, all for one shop. Ranking has nothing to share out, so the claim locks
  //   with FOR UPDATE SKIP LOCKED straight off that shop's claim index, with no pre-lock candidate cap. Concurrent
  //   claimers on one hot shop each skip the others' locks and fill their batch while due rows remain.
  // - large: more than `limit` rows are due across two or more shops, ranked fairly per shop.
  //
  // active_orgs walks the shops with due rows: each probe advances to a strictly greater shop ID, and the walk ends
  // with one null row. A fixed shop cutoff would starve higher IDs.
  //
  // Per-shop reads filter with a singleton `org_id = any(array[...])` and sort on `org_id` first. Under plain
  // `org_id = active_orgs.org_id` the planner's equivalence class drops `org_id` from the sort pathkey and can walk the
  // global pending index (cm__outbox_pending_ix), once per active shop, reading hundreds of thousands of rows. The
  // `any` form plus the leading `org_id` sort keeps each read on the per-shop claim index.
  //
  // In large, the two candidate pages (generate_series(0, 1)) bound the ranking cost, and the outer limit stops after
  // page zero unless another worker took enough candidates to require a second page. With more than two shared claimers
  // holding row locks on one hot shop during a multi-shop burst, a claim can return short, even 0, while due rows
  // remain. A short shared claim never proves the queue is empty. Forced-RLS schedules claim per shop (`onlyOrgId`),
  // which locks with FOR UPDATE SKIP LOCKED directly and has no candidate cap.
  return sql`
    with recursive backlog as materialized (
      select exists(select 1 from ${table} where ${eligible} order by ${probeOrder} offset ${limit}) as overflow
    ), active_orgs(org_id) as (
      (select org_id from ${table} where (select overflow from backlog) and ${eligible}
       order by org_id limit 1)
      union all
      (select (
        select org_id from ${table} where org_id > active_orgs.org_id and ${eligible}
        order by org_id limit 1
      ) from active_orgs where org_id is not null limit 1)
    ), shops as materialized (
      select count(*) as n from active_orgs where org_id is not null
    )
    select * from (${fifo(sql`not (select overflow from backlog)`)}) small
    union all
    select * from (
      select org_id, ${ids}, next_attempt_at from ${table}
      where (select n from shops) = 1 and org_id = any(array[(select org_id from active_orgs where org_id is not null limit 1)]) and ${eligible}
      order by org_id, ${order} limit ${limit} for update skip locked
    ) single_org
    union all
    select * from (
      select locked.* from generate_series(0, 1) pages(page)
      cross join lateral (
        select candidate.org_id, ${ids}, row_number() over (partition by candidate.org_id order by ${byAge}) as org_rank
        from active_orgs
        cross join lateral (
          select * from (
            select org_id, ${byAge} from ${table}
            where org_id = any(array[active_orgs.org_id]) and ${eligible}
            order by org_id, ${byAge} limit ${2 * limit}
          ) available
          limit ${limit} offset pages.page * ${limit}::bigint
        ) candidate
        where active_orgs.org_id is not null
        order by org_rank, ${byAge}
      ) ranked
      cross join lateral (
        select org_id, ${ids}, next_attempt_at from ${table}
        where org_id = ranked.org_id and ${sameRow} and ${eligible}
        for update skip locked
      ) locked
      where (select n from shops) > 1
      limit ${limit}
    ) large`;
}
