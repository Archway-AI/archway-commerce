// Read-only admin views of incomplete and recovered checkouts:
//   GET /abandoned-checkouts
//   GET /abandoned-checkouts/:checkoutId
// One row per cart (its latest non-recurring checkout), matching src/abandoned/queue.ts. Smooth first-try completed checkouts
// with no reminder, no earlier expired attempt, and no payment recovery are excluded so the list holds incomplete and recovered checkouts.
import type { Context, Hono } from "hono";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { abandonedCheckoutOps, checkouts } from "../db/schema.ts";
import type { Write } from "../content/executors.ts";
import { credentialOf } from "../governance/auth.ts";
import type { Params } from "../governance/port.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { Executors } from "../governance/run.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { ABANDONED_TOPIC } from "../abandoned/queue.ts";
import type { AdminKit } from "./kit.ts";
import { object, readers, userError, uuid, WriteError } from "./input.ts";
import { either, limitArg } from "./paging.ts";

export type RecoveryStatus = "not_recovered" | "recovered";
export type EmailStatus = "not_sent" | "scheduled" | "sent" | "failed";
export type RecoveredVia = "payment_recovery" | "reminder" | "subsequent_order";

export type AbandonedCheckoutOrderRef = {
  id: string;
  number: number;
  financialStatus: string;
  status: string;
  createdAt: string;
};

export type AbandonedCheckoutSummary = {
  id: string;
  cartId: string;
  checkoutNumber: string;
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
  checkoutStatus: "open" | "expired" | "completed";
  recoveryStatus: RecoveryStatus;
  emailStatus: EmailStatus;
  emailQueuedAt: string | null;
  emailDeliveredAt: string | null;
  emailLastError: string | null;
  buyerEmail: string | null;
  customerId: string | null;
  customerName: string | null;
  customerRedacted: boolean;
  currency: string;
  subtotalMinor: string;
  totalMinor: string;
  itemCount: number;
  hasStripeSession: boolean;
  recoveredOrder: AbandonedCheckoutOrderRef | null;
  recoveredVia: RecoveredVia | null;
  archived: boolean;
  archivedAt: string | null;
  blocked: boolean;
  blockedReason: string | null;
  staffNote: string | null;
};

export type AbandonedCheckoutLineView = {
  productId: string | null;
  variantId: string;
  productTitle: string;
  variantTitle: string | null;
  sku: string | null;
  quantity: number;
  unitMinor: string;
  discountMinor: string;
};

export type AbandonedCheckoutDetail = AbandonedCheckoutSummary & {
  buyerPhone: string | null;
  buyerCountry: string | null;
  note: string | null;
  discountCodes: string[];
  discountMinor: string;
  shippingMinor: string | null;
  taxMinor: string | null;
  stripeSessionId: string | null;
  deliveryAddress: Record<string, unknown> | null;
  lines: AbandonedCheckoutLineView[];
  canRecoverPayment: boolean;
  recoveryAttempts: number;
};

type RawRow = {
  checkout_id: string;
  cart_id: string;
  created_at: Date | string;
  last_activity_at: Date | string;
  expires_at: Date | string;
  checkout_status: "open" | "expired" | "completed";
  cart_status: "open" | "checking_out" | "completed";
  buyer_email: string | null;
  buyer_phone: string | null;
  buyer_country: string | null;
  note: string | null;
  delivery_address: Record<string, unknown> | null;
  discount_codes: string[] | null;
  currency: string;
  subtotal_minor: string | number | bigint;
  discount_minor: string | number | bigint;
  shipping_minor: string | number | bigint | null;
  tax_minor: string | number | bigint | null;
  total_minor: string | number | bigint | null;
  stripe_session_id: string | null;
  lines: unknown;
  customer_id: string | null;
  customer_first_name: string | null;
  customer_last_name: string | null;
  customer_redacted: boolean;
  email_queued_at: Date | string | null;
  email_delivered_at: Date | string | null;
  email_last_error: string | null;
  recovered_order_id: string | null;
  recovered_order_number: number | null;
  recovered_order_financial_status: string | null;
  recovered_order_status: string | null;
  recovered_order_created_at: Date | string | null;
  had_payment_recovery: boolean;
  had_earlier_expired: boolean;
  recovery_attempts: number;
  ops_archived_at: Date | string | null;
  ops_staff_note: string | null;
  ops_blocked_reason: string | null;
  /** The list's sort key (bigint, as text): last activity in microseconds since the epoch. */
  activity_us: string;
  recovery_status: RecoveryStatus;
  recovered_via: RecoveredVia | null;
  email_status: EmailStatus;
};

const RECOVERY_STATUSES = new Set<string>(["not_recovered", "recovered"]);
const EMAIL_STATUSES = new Set<string>(["not_sent", "scheduled", "sent", "failed"]);
const CHECKOUT_STATUSES = new Set<string>(["open", "expired", "completed"]);

const iso = (v: Date | string | null | undefined): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function parseLines(raw: unknown): AbandonedCheckoutLineView[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is SnapshotLine => Boolean(item && typeof item === "object"))
    .map((l) => ({
      productId: typeof l.productId === "string" ? l.productId : null,
      variantId: typeof l.variantId === "string" ? l.variantId : "",
      productTitle: typeof l.productTitle === "string" ? l.productTitle : "Item",
      variantTitle: typeof l.variantTitle === "string" && l.variantTitle ? l.variantTitle : null,
      sku: typeof l.sku === "string" && l.sku ? l.sku : null,
      quantity: typeof l.quantity === "number" && Number.isFinite(l.quantity) ? l.quantity : 1,
      unitMinor: l.unitMinor !== undefined && l.unitMinor !== null ? String(l.unitMinor) : "0",
      discountMinor: l.discountMinor !== undefined && l.discountMinor !== null ? String(l.discountMinor) : "0",
    }));
}

type Classification = { recoveryStatus: RecoveryStatus; recoveredVia: RecoveredVia | null };

const classificationOf = (r: RawRow): Classification => ({ recoveryStatus: r.recovery_status, recoveredVia: r.recovered_via });

function mapSummary(r: RawRow, allowPii: boolean, classification: Classification): AbandonedCheckoutSummary {
  const redacted = Boolean(r.customer_redacted);
  const canSeePii = allowPii && !redacted;
  const fullName = [r.customer_first_name, r.customer_last_name].filter((s) => Boolean(s && s.trim())).join(" ").trim() || null;
  const lines = parseLines(r.lines);
  const itemCount = lines.reduce((sum, l) => sum + l.quantity, 0);
  const recoveredOrder: AbandonedCheckoutOrderRef | null = r.recovered_order_id && r.recovered_order_number !== null
    ? {
        id: r.recovered_order_id,
        number: Number(r.recovered_order_number),
        financialStatus: r.recovered_order_financial_status ?? "pending",
        status: r.recovered_order_status ?? "open",
        createdAt: iso(r.recovered_order_created_at) ?? new Date(0).toISOString(),
      }
    : null;
  return {
    id: r.checkout_id,
    cartId: r.cart_id,
    checkoutNumber: `#${r.checkout_id.slice(-8)}`,
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    lastActivityAt: iso(r.last_activity_at) ?? new Date(0).toISOString(),
    expiresAt: iso(r.expires_at) ?? new Date(0).toISOString(),
    checkoutStatus: r.checkout_status,
    recoveryStatus: classification.recoveryStatus,
    emailStatus: r.email_status,
    emailQueuedAt: iso(r.email_queued_at),
    emailDeliveredAt: iso(r.email_delivered_at),
    // A bounce quotes the address it was sent to.
    emailLastError: canSeePii ? (r.email_last_error ?? null) : null,
    buyerEmail: canSeePii ? (r.buyer_email?.trim() || null) : null,
    customerId: r.customer_id ?? null,
    customerName: canSeePii ? fullName : null,
    customerRedacted: redacted,
    currency: r.currency,
    subtotalMinor: String(r.subtotal_minor),
    totalMinor: String(r.total_minor ?? r.subtotal_minor),
    itemCount,
    hasStripeSession: Boolean(r.stripe_session_id),
    recoveredOrder,
    recoveredVia: classification.recoveredVia,
    archived: r.ops_archived_at !== null && r.ops_archived_at !== undefined,
    archivedAt: iso(r.ops_archived_at),
    blocked: r.email_status === "failed" || Boolean(r.ops_blocked_reason && r.ops_blocked_reason.trim()),
    blockedReason: canSeePii ? (r.ops_blocked_reason ?? (r.email_status === "failed" ? r.email_last_error ?? "Recovery email delivery failed" : null)) : null,
    staffNote: allowPii ? (r.ops_staff_note ?? null) : null,
  };
}

function mapDetail(r: RawRow, allowPii: boolean, classification: Classification): AbandonedCheckoutDetail {
  const summary = mapSummary(r, allowPii, classification);
  const canSeePii = allowPii && !summary.customerRedacted;
  return {
    ...summary,
    buyerPhone: canSeePii ? (r.buyer_phone ?? null) : null,
    buyerCountry: r.buyer_country ?? null,
    note: r.note ?? null,
    discountCodes: Array.isArray(r.discount_codes) ? r.discount_codes : [],
    discountMinor: String(r.discount_minor ?? "0"),
    shippingMinor: r.shipping_minor !== null && r.shipping_minor !== undefined ? String(r.shipping_minor) : null,
    taxMinor: r.tax_minor !== null && r.tax_minor !== undefined ? String(r.tax_minor) : null,
    stripeSessionId: r.stripe_session_id ?? null,
    deliveryAddress: canSeePii && r.delivery_address && typeof r.delivery_address === "object" ? r.delivery_address : null,
    lines: parseLines(r.lines),
    canRecoverPayment: classification.recoveryStatus === "not_recovered" && Boolean(r.stripe_session_id),
    recoveryAttempts: Number(r.recovery_attempts ?? 0),
  };
}

/**
 * Every candidate cart's latest non-recurring checkout with what the list shows and filters on, as the CTE `listed`
 * (only the carts the list includes: `recovery_status` is set).
 *
 * Pre-filtering `candidate_carts` before joining orders/customers/sha256 is lossless: a completed cart whose checkouts
 * are all completed with no close request, no abandoned outbox event, no recovery governance request, and no stripe
 * recovery provider event can never receive a non-null `recovery_status` in `classified`.
 */
export function abandonedCheckoutCte(orgId: string, checkoutId?: string) {
  const candidates = checkoutId
    ? sql`
      select c.cart_id
      from base.cm__checkouts c
      where c.org_id = ${orgId} and c.id = ${checkoutId} and c.mode <> 'recurring'
    `
    : sql`
      select k.id as cart_id
      from base.cm__carts k
      where k.org_id = ${orgId} and k.status <> 'completed'
      union
      select c.cart_id
      from base.cm__checkouts c
      where c.org_id = ${orgId} and (c.status <> 'completed' or c.close_requested_at is not null)
      union
      select (ob.payload ->> 'cartId')::uuid as cart_id
      from base.cm__outbox ob
      where ob.org_id = ${orgId}
        and ob.topic = ${ABANDONED_TOPIC}
        and (ob.payload ->> 'cartId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      union
      select c.cart_id
      from base.cm__checkouts c
      where c.org_id = ${orgId}
        and c.id in (
          select (gr.params ->> 'ref')::uuid
          from base.cm__gov_requests gr
          where gr.org_id = ${orgId}
            and gr.action = 'cm.checkout.recover'
            and (gr.params ->> 'ref') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        )
      union
      select c.cart_id
      from base.cm__checkouts c
      where c.org_id = ${orgId}
        and c.stripe_session_id in (
          select gr.params ->> 'ref'
          from base.cm__gov_requests gr
          where gr.org_id = ${orgId}
            and gr.action = 'cm.checkout.recover'
            and gr.params ->> 'ref' is not null
        )
      union
      select c.cart_id
      from base.cm__provider_events pe
      join base.cm__checkouts c
        on c.org_id = ${orgId}
        and c.stripe_session_id = substring(pe.event_id from 13)
      where pe.org_id = ${orgId} and pe.provider = 'stripe' and left(pe.event_id, 12) = 'evt_recover_'
    `;
  return sql`
    with candidate_carts as (${candidates}),
    latest as (
      select distinct on (k.org_id, k.id)
        c.id as checkout_id,
        k.id as cart_id,
        c.created_at,
        greatest(c.created_at, k.updated_at) as last_activity_at,
        (extract(epoch from greatest(c.created_at, k.updated_at)) * 1000000)::bigint as activity_us,
        c.expires_at,
        c.status as checkout_status,
        c.close_requested_at,
        k.status as cart_status,
        k.buyer_email,
        k.buyer_phone,
        k.buyer_country,
        coalesce(c.note, k.note) as note,
        coalesce(c.gift_delivery_address, k.delivery_address) as delivery_address,
        c.discount_codes,
        c.currency,
        c.subtotal_minor,
        c.discount_minor,
        c.shipping_minor,
        c.tax_minor,
        c.total_minor,
        c.stripe_session_id,
        c.lines
      from candidate_carts cc_cand
      join base.cm__carts k on k.org_id = ${orgId} and k.id = cc_cand.cart_id
      join base.cm__checkouts c on c.org_id = k.org_id and c.cart_id = k.id
      where c.mode <> 'recurring'
        ${checkoutId ? sql`and c.id = ${checkoutId}` : sql``}
      order by k.org_id, k.id, c.created_at desc, c.id desc
    ),
    recover_requests as (
      select gr.params ->> 'ref' as ref, count(*)::int as attempts, bool_or(gr.status = 'executed') as executed
      from base.cm__gov_requests gr
      where gr.org_id = ${orgId} and gr.action = 'cm.checkout.recover'
      group by 1
    ),
    closed_checkouts as (
      select prev.cart_id, count(*)::int as n
      from base.cm__checkouts prev
      where prev.org_id = ${orgId}
        and prev.cart_id in (select cart_id from latest)
        and (prev.status = 'expired' or prev.close_requested_at is not null)
      group by prev.cart_id
    ),
    cart_orders as (
      select distinct on (oc.cart_id) oc.cart_id, o.id, o.number, o.financial_status, o.status, o.created_at
      from base.cm__checkouts oc
      join base.cm__orders o on o.org_id = oc.org_id and o.checkout_id = oc.id
      where oc.org_id = ${orgId}
        and oc.cart_id in (select cart_id from latest)
        and o.status <> 'cancelled'
      order by oc.cart_id, o.created_at desc, o.id desc
    ),
    email_orders as (
      select distinct on (l.cart_id) l.cart_id, o.id, o.number, o.financial_status, o.status, o.created_at
      from latest l
      join base.cm__orders o on o.org_id = ${orgId} and o.status <> 'cancelled' and lower(o.email) = lower(l.buyer_email) and o.created_at >= l.created_at
      where l.buyer_email <> ''
      order by l.cart_id, o.created_at desc, o.id desc
    ),
    buyers as (
      select distinct on (lower(u.email)) lower(u.email) as email_lower, u.id, u.first_name, u.last_name, u.redacted_at
      from base.cm__customers u
      where u.org_id = ${orgId} and lower(u.email) in (select lower(buyer_email) from latest where buyer_email <> '')
      order by lower(u.email), u.created_at desc
    ),
    joined as (
      select
        l.*,
        cust.id as customer_id,
        cust.first_name as customer_first_name,
        cust.last_name as customer_last_name,
        (cust.redacted_at is not null or re.email_sha256 is not null) as customer_redacted,
        ob.created_at as email_queued_at,
        ob.delivered_at as email_delivered_at,
        ob.last_error as email_last_error,
        coalesce(co.id, eo.id) as recovered_order_id,
        case when co.id is not null then co.number else eo.number end as recovered_order_number,
        case when co.id is not null then co.financial_status else eo.financial_status end as recovered_order_financial_status,
        case when co.id is not null then co.status else eo.status end as recovered_order_status,
        case when co.id is not null then co.created_at else eo.created_at end as recovered_order_created_at,
        (coalesce(by_id.executed, false) or coalesce(by_session.executed, false) or pe.event_id is not null) as had_payment_recovery,
        coalesce(cc.n, 0) - (case when l.checkout_status = 'expired' or l.close_requested_at is not null then 1 else 0 end) > 0 as had_earlier_expired,
        coalesce(by_id.attempts, 0) + coalesce(by_session.attempts, 0) as recovery_attempts,
        ops.archived_at as ops_archived_at,
        ops.staff_note as ops_staff_note,
        ops.blocked_reason as ops_blocked_reason
      from latest l
      left join base.cm__abandoned_checkout_ops ops on ops.org_id = ${orgId} and ops.checkout_id = l.checkout_id
      left join buyers cust on l.buyer_email <> '' and cust.email_lower = lower(l.buyer_email)
      left join base.cm__redacted_emails re on re.org_id = ${orgId} and l.buyer_email <> ''
        and re.email_sha256 = encode(sha256(convert_to(lower(btrim(l.buyer_email)), 'UTF8')), 'hex')
      left join base.cm__outbox ob on ob.org_id = ${orgId} and ob.topic = ${ABANDONED_TOPIC} and (ob.payload ->> 'cartId') = l.cart_id::text
      left join cart_orders co on co.cart_id = l.cart_id
      left join email_orders eo on eo.cart_id = l.cart_id
      left join recover_requests by_id on by_id.ref = l.checkout_id::text
      left join recover_requests by_session on by_session.ref = l.stripe_session_id
      left join base.cm__provider_events pe on pe.org_id = ${orgId} and pe.provider = 'stripe' and pe.event_id = 'evt_recover_' || l.stripe_session_id
      left join closed_checkouts cc on cc.cart_id = l.cart_id
    ),
    classified as (
      select j.*,
        case
          when j.recovered_order_id is null and j.cart_status <> 'completed' and j.checkout_status <> 'completed' then 'not_recovered'
          when j.recovered_order_id is not null
            and (j.had_payment_recovery or j.email_queued_at is not null or j.had_earlier_expired or j.checkout_status = 'expired') then 'recovered'
        end as recovery_status,
        case
          when j.recovered_order_id is null or not (j.had_payment_recovery or j.email_queued_at is not null or j.had_earlier_expired or j.checkout_status = 'expired') then null
          when j.had_payment_recovery then 'payment_recovery'
          when j.email_queued_at is not null then 'reminder'
          else 'subsequent_order'
        end as recovered_via,
        case
          when j.email_queued_at is null then 'not_sent'
          when j.email_delivered_at is not null then 'sent'
          when nullif(j.email_last_error, '') is not null then 'failed'
          else 'scheduled'
        end as email_status
      from joined j
    ),
    listed as (select * from classified where recovery_status is not null)`;
}

/** What `q` matches: ids and the checkout number, the recovered order's number, line titles and SKUs, and (for a personal-data reader, on a customer who is not erased) the buyer's email and name. */
export function abandonedCheckoutSearch(q: string, allowPii: boolean) {
  const needle = q.toLowerCase();
  const orderNeedle = needle.replace(/^#/, "");
  const has = (text: SQL) => sql`position(${needle} in lower(${text})) > 0`;
  const fullName = sql`btrim(concat_ws(' ',
    case when btrim(coalesce(l.customer_first_name, '')) <> '' then l.customer_first_name end,
    case when btrim(coalesce(l.customer_last_name, '')) <> '' then l.customer_last_name end))`;
  return sql`(
    ${has(sql`l.checkout_id::text`)}
    or ${has(sql`l.cart_id::text`)}
    or ${has(sql`'#' || right(l.checkout_id::text, 8)`)}
    ${allowPii ? sql`or (not l.customer_redacted and (${has(sql`btrim(coalesce(l.buyer_email, ''))`)} or ${has(fullName)}))` : sql``}
    or (l.recovered_order_number is not null and position(${orderNeedle} in l.recovered_order_number::text) > 0)
    or exists (
      select 1 from jsonb_array_elements(case when jsonb_typeof(l.lines) = 'array' then l.lines else '[]'::jsonb end) e
      where jsonb_typeof(e) = 'object' and (
        ${has(sql`case when jsonb_typeof(e -> 'productTitle') = 'string' then e ->> 'productTitle' else 'Item' end`)}
        or (jsonb_typeof(e -> 'sku') = 'string' and ${has(sql`e ->> 'sku'`)})
      )
    )
  )`;
}

/** The list's cursor: the last row's last activity (microseconds since the epoch) and its checkout id, the key the list is ordered by. */
const CURSOR = /^(\d{1,19})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function cursorOf(c: Context): { activityUs: string; checkoutId: string } | null {
  const raw = either(c, "after", "cursor");
  if (raw === undefined) return null;
  const m = CURSOR.exec(raw.trim().toLowerCase());
  if (!m) throw new WriteError(400, "after must be a cursor from this list's pageInfo.nextCursor");
  return { activityUs: m[1]!, checkoutId: m[2]! };
}

type ListRow = RawRow & { count_all: number; count_not_recovered: number; count_recovered: number; count_blocked: number; count_archived: number };

export async function listAbandonedCheckouts(db: Queryable, orgId: string, c: Context) {
  const after = cursorOf(c);
  const limit = limitArg(c);
  const recoveryFilter = c.req.query("recovery_status")?.trim() || undefined;
  if (recoveryFilter && !RECOVERY_STATUSES.has(recoveryFilter)) {
    throw new WriteError(400, "recovery_status must be not_recovered or recovered");
  }
  const emailFilter = c.req.query("email_status")?.trim() || undefined;
  if (emailFilter && !EMAIL_STATUSES.has(emailFilter)) {
    throw new WriteError(400, "email_status must be not_sent, scheduled, sent or failed");
  }
  const checkoutFilter = c.req.query("checkout_status")?.trim() || undefined;
  if (checkoutFilter && !CHECKOUT_STATUSES.has(checkoutFilter)) {
    throw new WriteError(400, "checkout_status must be open, expired or completed");
  }
  const archivedFilter = c.req.query("archived")?.trim() || "false";
  if (!["false", "true", "all"].includes(archivedFilter)) {
    throw new WriteError(400, "archived must be true, false or all");
  }
  const blockedFilter = c.req.query("blocked")?.trim() || undefined;
  if (blockedFilter && !["true", "false"].includes(blockedFilter)) {
    throw new WriteError(400, "blocked must be true or false");
  }
  const q = c.req.query("q")?.trim() || "";
  const allowPii = mayReadPersonalData(credentialOf(c));
  const isBlockedExpr = sql`(l.email_status = 'failed' or nullif(btrim(coalesce(l.ops_blocked_reason, '')), '') is not null)`;

  const { rows } = await db.execute<ListRow>(sql`
    ${abandonedCheckoutCte(orgId)},
    page as (
      select * from listed l
      where true
        ${archivedFilter === "false" ? sql`and l.ops_archived_at is null` : archivedFilter === "true" ? sql`and l.ops_archived_at is not null` : sql``}
        ${blockedFilter === "true" ? sql`and ${isBlockedExpr}` : blockedFilter === "false" ? sql`and not ${isBlockedExpr}` : sql``}
        ${recoveryFilter ? sql`and l.recovery_status = ${recoveryFilter}` : sql``}
        ${emailFilter ? sql`and l.email_status = ${emailFilter}` : sql``}
        ${checkoutFilter ? sql`and l.checkout_status = ${checkoutFilter}` : sql``}
        ${q ? sql`and ${abandonedCheckoutSearch(q, allowPii)}` : sql``}
        ${after ? sql`and (l.activity_us, l.checkout_id) < (${after.activityUs}::bigint, ${after.checkoutId}::uuid)` : sql``}
      order by l.activity_us desc, l.checkout_id desc
      limit ${limit + 1}
    )
    select counts.*, page.*
    from (
      select
        (count(*) filter (where ops_archived_at is null))::int as count_all,
        (count(*) filter (where ops_archived_at is null and recovery_status = 'not_recovered'))::int as count_not_recovered,
        (count(*) filter (where ops_archived_at is null and recovery_status = 'recovered'))::int as count_recovered,
        (count(*) filter (where ops_archived_at is null and (email_status = 'failed' or nullif(btrim(coalesce(ops_blocked_reason, '')), '') is not null)))::int as count_blocked,
        (count(*) filter (where ops_archived_at is not null))::int as count_archived
      from listed
    ) counts
    left join page on true
    order by page.activity_us desc, page.checkout_id desc
  `);

  const pageRows = rows.filter((r) => r.checkout_id !== null);
  const more = pageRows.length > limit;
  const items = more ? pageRows.slice(0, limit) : pageRows;
  const last = items[items.length - 1];
  const counts = rows[0];
  return {
    abandonedCheckouts: items.map((r) => mapSummary(r, allowPii, classificationOf(r))),
    counts: {
      all: counts?.count_all ?? 0,
      notRecovered: counts?.count_not_recovered ?? 0,
      recovered: counts?.count_recovered ?? 0,
      blocked: counts?.count_blocked ?? 0,
      archived: counts?.count_archived ?? 0,
    },
    pageInfo: { hasNextPage: more, nextCursor: more && last ? `${last.activity_us}_${last.checkout_id}` : null },
  };
}

export async function readAbandonedCheckout(db: Queryable, orgId: string, checkoutId: string, c: Context) {
  const allowPii = mayReadPersonalData(credentialOf(c));
  const { rows } = await db.execute<RawRow>(sql`${abandonedCheckoutCte(orgId, checkoutId)} select * from listed`);
  const row = rows[0];
  if (!row) throw new WriteError(404, "Abandoned checkout not found");
  return { abandonedCheckout: mapDetail(row, allowPii, classificationOf(row)) };
}

const MAX_ARCHIVE_IDS = 100;

export function bulkArchiveAbandonedInput(raw: unknown): { ids: string[]; archived: boolean } {
  const body = object(raw, "body");
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > MAX_ARCHIVE_IDS) {
    throw userError(400, ["ids"], `ids must be an array of 1 to ${MAX_ARCHIVE_IDS} UUIDs`, "INVALID");
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const [i, item] of body.ids.entries()) {
    const parsed = uuid(item, `ids[${i}]`);
    if (!seen.has(parsed)) {
      seen.add(parsed);
      ids.push(parsed);
    }
  }
  const archived = readers.bool(body.archived, "archived");
  return { ids, archived };
}

export function abandonedNoteInput(raw: unknown): { staffNote: string | null } {
  const body = object(raw, "body");
  if (body.staffNote === null) return { staffNote: null };
  if (typeof body.staffNote !== "string") {
    throw userError(400, ["staffNote"], "staffNote must be a string or null", "INVALID");
  }
  const trimmed = body.staffNote.trim();
  if ([...trimmed].length > 2000) {
    throw userError(400, ["staffNote"], "staffNote must be at most 2000 characters", "INVALID");
  }
  return { staffNote: trimmed || null };
}

export async function runBulkArchiveAbandoned(
  tx: Tx,
  orgId: string,
  input: { ids: string[]; archived: boolean },
  now = new Date(),
): Promise<{ updated: number; archived: boolean; ids: string[] }> {
  const existing = await tx
    .select({ id: checkouts.id })
    .from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), inArray(checkouts.id, input.ids)));
  const foundIds = existing.map((r) => r.id);
  const archivedAt = input.archived ? now : null;
  for (const checkoutId of foundIds) {
    await tx
      .insert(abandonedCheckoutOps)
      .values({ orgId, checkoutId, archivedAt, updatedAt: now })
      .onConflictDoUpdate({
        target: [abandonedCheckoutOps.orgId, abandonedCheckoutOps.checkoutId],
        set: { archivedAt, updatedAt: now },
      });
  }
  return { updated: foundIds.length, archived: input.archived, ids: foundIds };
}

export async function runUpdateAbandonedNote(
  tx: Tx,
  orgId: string,
  checkoutId: string,
  input: { staffNote: string | null },
  now = new Date(),
): Promise<{ checkoutId: string; staffNote: string | null; updatedAt: string }> {
  const [found] = await tx
    .select({ id: checkouts.id })
    .from(checkouts)
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  if (!found) throw new WriteError(404, "Abandoned checkout not found");
  await tx
    .insert(abandonedCheckoutOps)
    .values({ orgId, checkoutId, staffNote: input.staffNote, updatedAt: now })
    .onConflictDoUpdate({
      target: [abandonedCheckoutOps.orgId, abandonedCheckoutOps.checkoutId],
      set: { staffNote: input.staffNote, updatedAt: now },
    });
  return { checkoutId, staffNote: input.staffNote, updatedAt: now.toISOString() };
}

export function abandonedCheckoutExecutors(write: Write): Executors {
  return {
    "cm.abandoned_checkout.bulk_archive": write(200, (tx, orgId, p: Params) =>
      runBulkArchiveAbandoned(tx, orgId, bulkArchiveAbandonedInput(p.body)),
    ),
    "cm.abandoned_checkout.update_note": write(200, (tx, orgId, p: Params) =>
      runUpdateAbandonedNote(tx, orgId, uuid(p.checkoutId, "checkoutId"), abandonedNoteInput(p.body)),
    ),
  };
}

export function registerAbandonedCheckoutRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id } = kit;
  app.get(`${org}/abandoned-checkouts`, read((db, orgId, c) => listAbandonedCheckouts(db, orgId, c)));
  app.get(`${org}/abandoned-checkouts/:checkoutId`, read((db, orgId, c) => readAbandonedCheckout(db, orgId, id(c, "checkoutId"), c)));
  app.post(`${org}/abandoned-checkouts/bulk-archive`, write("cm.abandoned_checkout.bulk_archive", async (_orgId, body) => {
    bulkArchiveAbandonedInput(body);
    return { body };
  }));
  app.patch(`${org}/abandoned-checkouts/:checkoutId/note`, write("cm.abandoned_checkout.update_note", async (_orgId, body, c) => {
    abandonedNoteInput(body);
    return { checkoutId: id(c, "checkoutId"), body };
  }));
}
