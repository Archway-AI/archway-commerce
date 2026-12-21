// Finds abandoned checkouts and queues ONE reminder for each, as an outbox row of topic `checkouts/abandoned`. The email deliverer
// (src/email/deliver.ts) sends it; this file never sends anything.
//
// A cart is abandoned when a checkout was started on it, the shopper gave an email, and nothing has happened for `afterHours`: the
// newer of the checkout's start and the cart's last change is that old. It is left alone when
//   - the cart is completed, or any live (not cancelled) order came from one of the cart's checkouts: the shopper paid;
//   - the same email placed a live order after this checkout began: they bought another way;
//   - the email belongs to a customer who was erased (redacted_at), or its hash is on the suppression list (cm__redacted_emails): an erased
//     customer's own row holds a placeholder, so the list is what remembers the address;
//   - the checkout is older than MAX_AGE (a first run must not mail a backlog of old carts);
//   - a reminder row for the cart exists already, sent or not.
// The last rule is the database's: a unique index on (org_id, payload ->> 'cartId') for this topic (db/0011) makes a second row for the
// same cart impossible, so two jobs running at once, or one that runs twice, queue exactly one.
//
// The row carries ids only, never the email address: the deliverer reads the cart when it sends, so an address changed or erased in
// between is respected, and the order check runs again at that moment (src/abandoned/compose.ts).
import { randomUUIDv7 } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";

export const ABANDONED_TOPIC = "checkouts/abandoned";
/** A checkout older than this is not reminded about: the reminder is for a shopper who is still likely to come back. */
export const MAX_AGE_HOURS = 24 * 7;

/** `orgId` limits the job to one shop (a test, or a scoped run); without it every shop is served. */
export type QueueOptions = { afterHours: number; now?: Date; limit?: number; orgId?: string };
export type QueueResult = { found: number; queued: number };

type Candidate = { org_id: string; cart_id: string; checkout_id: string; last_activity: Date };

/** The conditions a cart must meet to be reminded, as one query. `now` and the cut-offs are passed in so a test can pin the clock. */
export async function findAbandoned(db: Db, opts: QueueOptions): Promise<Candidate[]> {
  const now = opts.now ?? new Date();
  const quietSince = new Date(now.getTime() - opts.afterHours * 3_600_000);
  const tooOld = new Date(now.getTime() - MAX_AGE_HOURS * 3_600_000);
  const { rows } = await db.execute<Candidate>(sql`
    select org_id, cart_id, checkout_id, last_activity from (
      select distinct on (k.org_id, k.id)
        k.org_id, k.id as cart_id, c.id as checkout_id, k.buyer_email, c.created_at as started_at,
        greatest(c.created_at, k.updated_at) as last_activity
      from base.cm__carts k
      join base.cm__checkouts c on c.org_id = k.org_id and c.cart_id = k.id
      where k.buyer_email is not null and k.buyer_email <> '' and k.status <> 'completed'
        ${opts.orgId ? sql`and k.org_id = ${opts.orgId}` : sql``}
      order by k.org_id, k.id, c.created_at desc
    ) a
    where a.last_activity <= ${quietSince} and a.started_at > ${tooOld}
      and exists (select 1 from base.cm__cart_lines l where l.org_id = a.org_id and l.cart_id = a.cart_id)
      and not exists (
        select 1 from base.cm__orders o join base.cm__checkouts oc on oc.org_id = o.org_id and oc.id = o.checkout_id
        where oc.org_id = a.org_id and oc.cart_id = a.cart_id and o.status <> 'cancelled')
      and not exists (
        select 1 from base.cm__orders o
        where o.org_id = a.org_id and lower(o.email) = lower(a.buyer_email) and o.created_at >= a.started_at and o.status <> 'cancelled')
      and not exists (
        select 1 from base.cm__customers u where u.org_id = a.org_id and u.email = lower(a.buyer_email) and (u.redacted_at is not null or (not u.accepts_marketing and u.marketing_consent_at is not null)))
      and not exists (
        select 1 from base.cm__redacted_emails r where r.org_id = a.org_id and r.email_sha256 = encode(sha256(convert_to(lower(btrim(a.buyer_email)), 'UTF8')), 'hex'))
      and not exists (
        select 1 from base.cm__outbox x where x.org_id = a.org_id and x.topic = ${ABANDONED_TOPIC} and x.payload ->> 'cartId' = a.cart_id::text)
    order by a.last_activity, a.cart_id
    limit ${opts.limit ?? 200}`);
  return rows;
}

/** Queues one reminder per abandoned cart. Safe to run again and to run twice at once. */
/** Bound to `opts.orgId` when it names one shop (org-scope.ts boundTo). */
export function queueAbandonedReminders(db: Db, opts: QueueOptions): Promise<QueueResult> {
  return boundTo(opts.orgId, () => queueAbandonedRemindersOnce(db, opts));
}

async function queueAbandonedRemindersOnce(db: Db, opts: QueueOptions): Promise<QueueResult> {
  const found = await findAbandoned(db, opts);
  let queued = 0;
  for (const c of found) {
    // The unique index decides: a row that lost a race inserts nothing.
    const inserted = await db.execute(sql`
      insert into base.cm__outbox (org_id, id, topic, payload)
      values (${c.org_id}, ${randomUUIDv7()}, ${ABANDONED_TOPIC}, ${JSON.stringify({ cartId: c.cart_id, checkoutId: c.checkout_id, lastActivityAt: new Date(c.last_activity).toISOString() })}::jsonb)
      on conflict (org_id, (payload ->> 'cartId')) where topic = 'checkouts/abandoned' do nothing
      returning id`);
    queued += inserted.rows.length;
  }
  return { found: found.length, queued };
}
