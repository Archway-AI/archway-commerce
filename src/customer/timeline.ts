// The customer timeline: a read-only feed built from rows that already exist (outbox events, orders, consent history, sent emails) and the staff
// comments written here. Newest first, paged by a cursor. The feed holds short sentences and ids, never the event payloads, because those hold the
// customer's personal fields.
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { customerComments, customers } from "../db/schema.ts";
import { UserError } from "../admin/input.ts";
import { gid, money } from "../format.ts";
import { queueCustomerEvent } from "./events.ts";

const EVENT_LABELS: Record<string, string> = {
  "customers/create": "Customer created",
  "customers/update": "Customer details updated",
  "customers/enable": "Customer account enabled",
  "customers/data_request": "Personal data request answered",
  "customers/redact": "Personal data erased",
  "customers/merge": "Another customer was merged into this one",
  "customer_addresses/create": "Address added",
  "customer_addresses/update": "Address updated",
  "customer_addresses/delete": "Address deleted",
  "customer_sessions/create": "Signed in to the customer account",
  "customer_invites/create": "Account invitation requested",
};
const EMAIL_LABELS: Record<string, string> = {
  "orders/create": "Order confirmation email sent", "orders/cancelled": "Order cancelled email sent", "refunds/create": "Refund email sent",
  "fulfillments/create": "Shipping email sent", "fulfillments/update": "Shipping update email sent", "returns/receive": "Return received email sent",
  "customer_invites/create": "Account invitation email sent",
};
const SOURCES: Record<string, string> = { admin: "by staff", import: "imported", checkout: "at checkout", storefront_form: "storefront form" };
const CONSENT_STATES: Record<string, string> = { subscribed: "subscribed", unsubscribed: "unsubscribed", pending: "has a pending confirmation", not_subscribed: "is not subscribed" };

export type TimelineEntry = { id: string; kind: "event" | "order" | "email" | "consent" | "comment" | "credit"; at: string; summary: string; author?: string; orderId?: string };

export function commentMessage(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 5000 || value.includes("\0")) {
    throw new UserError(400, "message must contain 1 to 5000 characters", { field: ["message"], code: "INVALID" });
  }
  return value.trim();
}

/** `limit` (1 to 200, default 50) and `before`: the `nextCursor` of the page before. */
export function timelinePaging(q: Record<string, string | undefined>): { limit: number; before?: { at: string; id: string } } {
  const limit = q.limit === undefined ? 50 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new UserError(400, "limit must be a whole number from 1 to 200", { field: ["limit"], code: "INVALID" });
  if (q.before === undefined) return { limit };
  const [at, ...rest] = q.before.split("|");
  if (!at || Number.isNaN(new Date(at).getTime()) || rest.length === 0) throw new UserError(400, "before is not a cursor from this timeline", { field: ["before"], code: "INVALID" });
  return { limit, before: { at, id: rest.join("|") } };
}

export async function customerTimeline(db: Db, orgId: string, customerId: string, paging: ReturnType<typeof timelinePaging>) {
  const [c] = await db.select({ id: customers.id, legacyId: customers.legacyId }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
  if (!c) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "NOT_FOUND" });
  const legacy = c.legacyId.toString();
  const before = paging.before ? sql`where (at, id) < (${paging.before.at}::timestamptz, ${paging.before.id}::text)` : sql``;
  const { rows } = await db.execute<{ id: string; kind: TimelineEntry["kind"]; at: Date; topic: string | null; text: string | null; author: string | null; order_id: string | null; at_us: string }>(sql`
    select *, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_us from (
      select 'event:' || id::text as id, 'event' as kind, created_at as at, topic, null::text as text, null::text as author, null::text as order_id
        from base.cm__outbox where org_id = ${orgId} and base.cm_timeline_customer_id(topic, payload) = any(array[${legacy}::text] || array(select m.removed_legacy_id::text from base.cm__customer_merges m where m.org_id = ${orgId} and m.kept_customer_id = ${customerId}))
      union all
      select 'order:' || o.id::text, 'order', o.placed_at, null, coalesce(o.display_name, '#' || o.number::text) || '|' || o.total_minor::text || ' ' || o.currency, null, o.id::text
        from base.cm__orders o where o.org_id = ${orgId} and o.customer_id = ${customerId}
      union all
      select 'email:' || e.id::text, 'email', e.delivered_at, e.topic, null, null, o.id::text
        from base.cm__outbox e join base.cm__orders o on o.org_id = e.org_id and o.legacy_id::text = base.cm_timeline_order_id(e.topic, e.payload)
        where e.org_id = ${orgId} and o.customer_id = ${customerId} and e.delivered_at is not null and e.last_error is null
          and e.topic in ('orders/create', 'orders/cancelled', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'returns/receive')
      union all
      select 'email:' || e.id::text, 'email', e.delivered_at, e.topic, null, null, null
        from base.cm__outbox e where e.org_id = ${orgId} and e.topic = 'customer_invites/create' and e.payload ->> 'customer_id' = ${legacy} and e.delivered_at is not null and e.last_error is null
      union all
      select 'consent:' || k.id::text, 'consent', k.consented_at, k.state, k.channel || '|' || k.source, null, null
        from base.cm__customer_consents k where k.org_id = ${orgId} and k.customer_id = ${customerId}
      union all
      select 'credit:' || s.request_id, 'credit', min(s.created_at), s.kind, s.currency || '|' || sum(s.amount_minor)::text, null, null
        from base.cm__store_credit_entries s where s.org_id = ${orgId} and s.customer_id = ${customerId} group by s.request_id, s.kind, s.currency
      union all
      select 'comment:' || m.id::text, 'comment', m.created_at, null, m.message, m.author, null
        from base.cm__customer_comments m where m.org_id = ${orgId} and m.customer_id = ${customerId}
    ) t ${before} order by at desc, id desc limit ${paging.limit + 1}`);
  const page = rows.slice(0, paging.limit);
  const entries: TimelineEntry[] = page.map((r) => {
    const at = new Date(r.at).toISOString();
    if (r.kind === "event") return { id: r.id, kind: r.kind, at, summary: EVENT_LABELS[r.topic ?? ""] ?? r.topic ?? "Event" };
    if (r.kind === "email") return { id: r.id, kind: r.kind, at, summary: EMAIL_LABELS[r.topic ?? ""] ?? "Email sent", ...(r.order_id ? { orderId: r.order_id } : {}) };
    if (r.kind === "order") { const [name, total] = (r.text ?? "").split("|"); const [minor, currency] = total.split(" "); return { id: r.id, kind: r.kind, at, summary: `Placed order ${name} (${money(minor, currency).amount} ${currency})`, orderId: r.order_id! }; }
    if (r.kind === "consent") { const [channel, source] = (r.text ?? "").split("|"); return { id: r.id, kind: r.kind, at, summary: `${channel === "sms" ? "SMS" : "Email"} marketing: ${CONSENT_STATES[r.topic ?? ""] ?? r.topic} (${SOURCES[source] ?? source})` }; }
    if (r.kind === "credit") { const [currency, minor] = (r.text ?? "").split("|"); return { id: r.id, kind: r.kind, at, summary: `Store credit ${r.topic === "credit" ? "added" : "taken"}: ${money(minor.replace("-", ""), currency).amount} ${currency}` }; }
    return { id: r.id, kind: "comment", at, summary: r.text ?? "", author: r.author ?? undefined };
  });
  const last = page.at(-1);
  return { timeline: entries, nextCursor: rows.length > paging.limit && last ? `${last.at_us}|${last.id}` : null };
}

/** Adds a staff comment inside the caller's transaction. `id` is the governance request id, so a replay finds the same comment. */
export async function addCommentIn(tx: Tx, orgId: string, customerId: string, message: string, author: string, id: string, now: Date) {
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (!c || c.redactedAt) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "NOT_FOUND" });
  const [row] = await tx.insert(customerComments).values({ orgId, id, customerId, author, message, createdAt: now }).onConflictDoNothing().returning();
  if (!row) return { comment: { id, kind: "comment", at: now.toISOString(), summary: message, author } };
  await queueCustomerEvent(tx, orgId, "customers/comment_added", { id: Number(c.legacyId), admin_graphql_api_id: gid("Customer", c.legacyId), comment_id: row.id });
  return { comment: { id: row.id, kind: "comment", at: row.createdAt.toISOString(), summary: row.message, author: row.author } };
}
