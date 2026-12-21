// What the erasure race tests share: a shop made through the real admin routes, and the ways to park a transaction deterministically (a row lock or an advisory lock
// that the test holds, read back from pg_stat_activity), never a sleep for ordering.
import assert from "node:assert/strict";
import { withTx } from "../db/client.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { redactCustomer } from "./privacy.ts";

export const idOf = (r: any) => String(r.customer?.id ?? r.id);
export const pause = () => new Promise((r) => setTimeout(r, 20));
export const addr = (street: string, first: string) => ({ address1: street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: first });
export const erase = (w: OrderWorld, id: string) => withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, id, { by: "mike", reason: "test" }, true, new Date()), { orgId: w.shop.orgId });
/** PATCH /shop/details with the digest of the staff recipient list the caller read, which a write that carries the list must send (src/shop/details-version.test.ts). */
export const shopDetails = async (w: OrderWorld, patch: Record<string, unknown>) => {
  const digest = (await w.admin("GET", "/shop/details")).json.shop.staffNotificationDigest as string;
  return w.ok("PATCH", "/shop/details", { ...patch, expectedDigest: digest }, 200);
};
export const mk = async (w: OrderWorld, email: string, first: string) => idOf(await w.ok("POST", "/customers", { email, firstName: first, note: `cnote-${first}` }, 201));
export const draft = async (w: OrderWorld, tok: string, body: Record<string, unknown>) =>
  (await w.ok("POST", "/draft-orders", { note: `dnote-${tok}`, shippingAddress: addr(`1 ${tok} Street`, tok), lines: [{ title: `dline-${tok}`, quantity: 1, priceMinor: 500 }], ...body }, 201)).draftOrder;
/** How many backends of this test's database wait for a lock. */
export const waiting = async (w: Pick<OrderWorld, "t">) => (await w.t.pool.query("select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n as number;
/** Resolves once at least `n` backends wait for a lock (polls; fails after 10 s). */
export async function untilWaiting(w: Pick<OrderWorld, "t">, n: number) {
  for (let i = 0; i < 1000; i++) { if ((await waiting(w)) >= n) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`fewer than ${n} backends wait for a lock after 10 s`);
}
/** Waits until the second writer has either finished (nothing in the way) or is held up by a lock (the first one's). Either way it is now safe to let the first go on. */
export const settledOrWaiting = (w: Pick<OrderWorld, "t">, second: Promise<unknown>, n: number) => Promise.race([second.then(() => "finished"), untilWaiting(w, n).then(() => "waiting")]);

const open = new Set<() => Promise<void>>();
/** Releases every lock this file's helpers still hold: a test that failed halfway must not leave a session open, or dropping its database waits for ever. */
export const releaseHolds = async () => { for (const release of [...open]) await release(); };
async function hold(w: OrderWorld, query: string, args: unknown[], rows: (n: number) => boolean) {
  const client = await w.t.pool.connect();
  await client.query("begin");
  const { rowCount } = await client.query(query, args);
  assert.ok(rows(rowCount ?? 0), "the row to hold exists");
  const release = async () => { if (!open.delete(release)) return; await client.query("commit"); client.release(); };
  open.add(release);
  return { release };
}
/** A session of the test's own that holds a row lock until released: parks whoever needs that row. */
export const holdRow = (w: OrderWorld, query: string, args: unknown[]) => hold(w, query, args, (n) => n === 1);

/** Like `holdRow`, for a query that names more than one row (the address history of a customer has one row per address they held). */
export const holdRows = (w: OrderWorld, query: string, args: unknown[]) => hold(w, query, args, (n) => n >= 1);

/** Polls until `done` is true (fails after 30 s). It watches the database, it does not order anything: every order in these tests comes from a lock the test holds. */
export async function until(what: string, done: () => Promise<boolean>) {
  for (let i = 0; i < 3000; i++) { if (await done()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`not reached after 30 s: ${what}`);
}

/**
 * Holds back the settling of governed requests, as a lock the test holds would hold back a transaction: the first `report` waits at the gate until `open()`. `reached` resolves when it is there,
 * so the governed write before it (the executor) has committed and its request is not yet settled. Nothing about a lock order is changed by it: the settle starts when the test says.
 */
export function gateReports(w: OrderWorld, gov: Pick<OrderWorld["runtime"]["gov"], "report"> = w.runtime.gov) {
  const real = gov.report.bind(gov);
  let reach!: () => void;
  const reached = new Promise<void>((r) => { reach = r; });
  let go!: () => void;
  const opened = new Promise<void>((r) => { go = r; });
  gov.report = async (...args: Parameters<typeof real>) => { reach(); await opened; return real(...args); };
  return { reached, open: () => go(), restore: () => { go(); gov.report = real; } };
}

/** Every stored place an address can be, named apart (the requests' outcome, results and subject lists, the receipts' detail and note, the Base queue, the webhook bodies, the order, the customer), sorted. */
export const sweep = async (w: OrderWorld, address: string) => (await w.t.pool.query(`
  select 'draft' k from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text ilike $2
  union all select 'event-outbox' from base.cm__outbox where org_id = $1 and payload::text ilike $2
  union all select 'request.params' from base.cm__gov_requests where org_id = $1 and params::text ilike $2
  union all select 'request.outcome' from base.cm__gov_requests where org_id = $1 and coalesce(outcome::text, '') ilike $2
  union all select 'request.execution_result' from base.cm__gov_requests where org_id = $1 and coalesce(execution_result::text, '') ilike $2
  union all select 'request.subject_emails' from base.cm__gov_requests where org_id = $1 and coalesce(subject_emails::text, '') ilike $2
  union all select 'receipt.detail' from base.cm__gov_receipts where org_id = $1 and coalesce(detail::text, '') ilike $2
  union all select 'receipt.note' from base.cm__gov_receipts where org_id = $1 and coalesce(note, '') ilike $2
  union all select 'base-outcome-queue' from base.cm__gov_outcome_outbox where org_id = $1 and outcome::text ilike $2
  union all select 'webhook-delivery.body' from base.cm__webhook_deliveries where org_id = $1 and coalesce(body, '') ilike $2
  union all select 'order' from base.cm__orders o where org_id = $1 and to_jsonb(o)::text ilike $2
  union all select 'customer' from base.cm__customers c where org_id = $1 and to_jsonb(c)::text ilike $2
  union all select 'address-history' from base.cm__customer_emails where org_id = $1 and email ilike $2`, [w.shop.orgId, `%${address}%`])).rows.map((r) => r.k as string).sort();
