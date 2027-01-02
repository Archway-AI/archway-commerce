// Test helpers for the money ledger: an order with lines, the model cases' names turned into uuids, and today's rows of a snapshot.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Entry } from "./ledger.ts";
import type { Snap } from "./ledger-cases.ts";

type Pool = pg.Pool | pg.PoolClient;
let counter = 0;

export type OrderOptions = { lines: string[]; currency?: string; taxesIncluded?: boolean; shopCurrency?: string | null; shopTotal?: bigint; exchangeRate?: string | null; orgId?: string };

/** An org, an order and one order line per id in `lines` (ids are uuids; quantities and prices are placeholders the ledger never reads). */
export async function insertOrder(db: Pool, o: OrderOptions) {
  const orgId = o.orgId ?? randomUUID();
  const orderId = randomUUID();
  if (!o.orgId) await db.query("insert into base.orgs (id, name) values ($1, 'ledger test')", [orgId]);
  const n = ++counter + Math.floor(Math.random() * 1e9);
  const shop = o.shopCurrency ? [o.shopCurrency, (o.shopTotal ?? 0n).toString()] : [null, null];
  const rate = o.exchangeRate ?? "1";
  await db.query(`
    insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor, financial_status,
      stripe_checkout_session_id, placed_at, taxes_included, shop_currency, exchange_rate, shop_subtotal_minor, shop_discount_minor, shop_shipping_minor, shop_tax_minor, shop_total_minor)
    values ($1, $2, $3::bigint, $3::int, $4, 0, 0, 0, 'paid', $5, now(), $6, $7::char(3), $9::numeric, $8::bigint, case when $7::text is null then null else 0 end,
      case when $7::text is null then null else 0 end, case when $7::text is null then null else 0 end, $8::bigint)`,
    [orgId, orderId, n, o.currency ?? "EUR", `cs_ledger_${orderId}`, o.taxesIncluded ?? false, shop[0], shop[1], rate]);
  const lines = o.lines.map(() => randomUUID());
  for (const id of lines)
    await db.query(`insert into base.cm__order_lines (org_id, id, order_id, product_title, variant_title, quantity, unit_price_minor)
      values ($1, $2, $3, 'Ledger test line', 'Default', 1, 0)`, [orgId, id, orderId]);
  return { orgId, orderId, lineIds: Object.fromEntries(o.lines.map((name, i) => [name, lines[i]])) as Record<string, string> };
}

// ---- names in the model's cases (lines "B", refunds "r1", requests "q1") become uuids, consistently in both directions ----
export class Names {
  private readonly toId = new Map<string, string>();
  private readonly toName = new Map<string, string>();
  constructor(seed: Record<string, string> = {}) { for (const [n, id] of Object.entries(seed)) this.set(n, id); }
  set(name: string, id: string) { this.toId.set(name, id); this.toName.set(id, name); }
  id(name: string) { let v = this.toId.get(name); if (!v) this.set(name, (v = randomUUID())); return v; }
  has(name: string) { return this.toId.has(name); }
  /** Replaces every uuid this map made in a string with its name. */
  name(s: string) { return s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => this.toName.get(u) ?? u); }
}

// The command fields that hold ids of rows (lines, refunds, edits, requests, returns, disputes, payment transactions).
const ID_FIELDS = new Set(["line", "refundId", "editId", "requestId", "returnId", "disputeId", "txnId"]);
/** The command with its ids as uuids. A payment with no txnId gets one (the payment transaction row's id), named after its ref. */
export function mapCommand<T>(cmd: T, names: Names): T {
  const walk = (v: unknown, key: string, parent: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key, parent));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k, key)]));
    if (typeof v !== "string") return v;
    if ((ID_FIELDS.has(key) || (key === "ref" && parent === "facts")) && v !== "shipping") return names.id(v);
    return v;
  };
  const c = walk(cmd, "", "") as Record<string, unknown>;
  if (c.type === "pay" && c.txnId == null) c.txnId = names.id(c.ref as string);
  return c as T;
}

/** An entry with its uuids named again, without the columns the database owns (id, hash), for comparing with the planner's entry. */
export function namedEntry(e: Entry, names: Names) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) if (k !== "command_hash") out[k] = typeof v === "string" ? names.name(v) : v;
  return out;
}

// ---- today's rows of a snapshot: the stored values P1 compares with, and the request, refund and dispute statuses P6c and P10 read ----
/** Request rows must exist before an entry names one (FK); they start approved and take their snapshot status in writeToday. */
export async function insertRequest(db: Pool, orgId: string, id: string) {
  await db.query(`
    insert into base.cm__gov_requests (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key,
      status, executor, reason, expires_at)
    values ($1, $2, 'refund', '{}', 'x', true, 1, '{}', 'tester', $3, 'approved', 'commerce', 'ledger test', now() + interval '1 day')
    on conflict do nothing`, [orgId, id, `ledger-${id}`]);
}

/** Writes a snapshot's today rows (call inside a transaction that is rolled back after the rules ran). */
export async function writeToday(db: Pool, orgId: string, orderId: string, s: Pick<Snap, "stored" | "sources" | "header">,
  names: Names, opts: { financialStatus?: string | null } = {}) {
  const id = (x: string) => names.id(x);
  const st = s.stored;
  await db.query(`update base.cm__orders set subtotal_minor = $3, total_minor = $3, status = $4${opts.financialStatus ? ", financial_status = $5" : ""}
    where org_id = $1 and id = $2`, [orgId, orderId, (st?.orderTotal ?? 0n).toString(), s.header.cancelled ? "cancelled" : "open",
    ...(opts.financialStatus ? [opts.financialStatus] : [])]);
  if (st) {
    for (const e of st.edits)
      await db.query("insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor) values ($1, $2, $3, 'ledger test', '[]', $4)",
        [orgId, id(e.id!), orderId, e.price_difference_minor.toString()]);
    for (const r of st.refunds)
      await db.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, shipping_minor, status) values ($1, $2, $3, $4, $5, $6)",
        [orgId, id(r.id!), orderId, r.amount_minor.toString(), (r.shipping_minor ?? 0n).toString(), r.status]);
    for (const l of st.refundLines)
      await db.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, subtotal_minor, tax_minor) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [orgId, id(l.refund_id!), orderId, id(l.order_line_id), l.quantity.toString(), l.amount_minor.toString(), (l.subtotal_minor ?? 0n).toString(), (l.tax_minor ?? 0n).toString()]);
    for (const p of st.paymentTxns)
      await db.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        [orgId, id(p.id!), orderId, p.kind, p.status, p.amount_minor!.toString(), s.header.currency ?? "EUR", p.kind === "manual" ? "manual" : "stripe", `obj_${id(p.id!)}`]);
  }
  const src = s.sources;
  if (!src) return;
  for (const [k, status] of Object.entries(src.status)) {
    const [kind, name] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
    if (kind === "refund" && !st?.refunds.some((r) => r.id === name))
      await db.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, $2, $3, 0, $4)", [orgId, id(name), orderId, status]);
    if (kind === "gov_request") {
      await insertRequest(db, orgId, id(name));
      await db.query("update base.cm__gov_requests set status = $3 where org_id = $1 and id = $2", [orgId, id(name), status]);
    }
    if (kind === "dispute")
      await db.query(`insert into base.cm__disputes (org_id, id, order_id, stripe_dispute_id, kind, amount_minor, currency, reason, status, opened_at, outcome)
        values ($1, $2, $3, $4, 'chargeback', 0, $5, 'general', $6, now(), $7)`,
        [orgId, id(name), orderId, `dp_${id(name)}`, s.header.currency ?? "EUR", status === "closed" ? "lost" : "needs_response", status === "closed" ? "lost" : null]);
  }
  for (const [name, r] of Object.entries(src.requests as Record<string, { status: string; approval: string }>)) {
    await insertRequest(db, orgId, id(name));
    await db.query("update base.cm__gov_requests set status = $3, approval = $4 where org_id = $1 and id = $2", [orgId, id(name), r.status, r.approval]);
  }
}

/** The rule rows of one order (every query of 2.3 in db/0723). */
export async function ruleRows(db: Pool, orgId: string, orderId: string) {
  const { rows } = await db.query<{ rule: string; detail: unknown }>("select rule, detail from base.cm_money_rule_rows($1, $2)", [orgId, orderId]);
  return rows;
}
