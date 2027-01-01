// Who holds an address, and the customer rows a writer must hold before it writes a copy of that address.
//
// A draft, a cart or a governed request that carries an address is stamped, when it is written, with the customer who holds the address then (db/0622, db/0623: a trigger reads
// `cm__customer_emails` at the write). An erasure of that customer reads the rows stamped with them, and locks their customer row until it commits. A writer that stamped a row with the
// person while their erasure ran, and committed after the erasure had read, left a row the erasure never saw. The rule that closes it for good: a writer takes the row of every customer
// its row will be stamped with BEFORE it takes the row it writes, and keeps it until it commits. The erasure holds the customer's row from its start to its commit, so the two cannot
// interleave: the writer either commits first (the erasure reads its row) or waits, and then writes after the erasure, when nobody holds the address any more (the history that said so
// is deleted with the person), so nothing is stamped with them.
//
// The mode is FOR KEY SHARE: it conflicts with the erasure's FOR UPDATE and with every change of a customer's email (a key column: `unique (org_id, email)`), so the holder cannot change
// while a writer holds it; and it does not conflict with an ordinary update of the customer (FOR NO KEY UPDATE), so a writer that later updates the same row in its transaction
// (placing an order) does not deadlock with another writer that holds it too. The customers are taken in id order, as merge and draft completion take theirs.
//
// THE LOCK ORDER. One order, everywhere a transaction holds a customer row and a row that an erasure also takes. Write a new writer to it; a writer that takes these in another order
// can deadlock with an erasure, and Postgres kills one of the two (the checkout that pays for the erased person, or the erasure):
//   1. the erasure's per-shop advisory lock (erasure only; no writer takes it);
//   2. customer rows, in id order: FOR KEY SHARE for a writer (`lockHolders`, below), FOR UPDATE for the erasure and the merge;
//   3. the rows the customer is named on, each family in the order its code documents (an erasure: drafts, then carts, each in id order; a checkout: its cart, then its checkouts, `lockCartOf`);
//   4. the shop's counter row (cm__shop_counters: it numbers orders; a paid checkout or renewal preallocates and skips it), then discount codes in code order, then stock in (variant, location) order, then everything else.
// The order insert's foreign key takes KEY SHARE on its customer. A writer that makes an order before it holds the customer row waits for the erasure at that insert while it holds its cart, and the
// erasure waits for that cart: a cycle. So every path that makes an order (the paid-checkout webhook `ensureOrder`, a draft's completion, a subscription's renewal, an import) takes
// the customers it will name FIRST, here, before it takes its cart, draft, contract or the counter row. A transaction that holds the counter row and waits for a customer chains every other
// order writer behind an erasure the same way, so the counter row comes after the customer row on every one of these paths too.
// Lock failures (a deadlock, a wait that ran out) on the paths that go through here answer a retryable 409, never 500 (`lockFailure`): nothing was written, and the same request can be sent again.

import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { WriteError } from "../admin/input.ts";
import { pgError } from "../checkout/db-errors.ts";

/** The address changed hands while a writer took the customers: the writer refused before it wrote anything, and the same request sent again resolves it afresh. */
export class AddressChangedHands extends WriteError {
  readonly notRun = true;
  constructor() { super(409, "the address changed hands while this was written; send the request again", [{ field: null, message: "the address changed hands while this was written; send the request again", code: "IN_PROGRESS" }]); }
}

/** A customer's row is held by another transaction (an erasure of them, a merge) and the wait for it ran out (55P03) or ended in a deadlock (40P01). Nothing was written: the same request sent again runs. */
export class HoldersBusy extends WriteError {
  readonly notRun = true;
  constructor() { super(409, "another change to this customer is running; nothing was written. Send the same request again", [{ field: null, message: "another change to this customer is running; nothing was written. Send the same request again", code: "IN_PROGRESS" }]); }
}

/** Whether a Postgres error is a wait for a row that ran out (55P03) or a deadlock (40P01). */
export const lockWaitFailed = (error: unknown): boolean => ["40P01", "55P03"].includes(pgError(error)?.code ?? "");

/** An error that means "nothing was written, send it again": a lock wait that failed, or an address that changed hands. The caller answers a retryable 409, never 500. */
export const lockFailure = (error: unknown): boolean => error instanceof AddressChangedHands || error instanceof HoldersBusy || lockWaitFailed(error);

const normal = (email: string | null | undefined) => (typeof email === "string" ? email.trim().toLowerCase() : "");

const holdersAt = prepared<[orgId: string, emails: string[]], { id: string | null }>("email_holders_now", sql`
  select distinct base.cm_email_holder_at($1::uuid, e, clock_timestamp()) as id from unnest($2::text[]) e`);
const shareCustomers = prepared<[orgId: string, ids: string[]], { id: string }>("customers_key_share", sql`
  select id from base.cm__customers where org_id = $1 and id = any($2::uuid[]) order by id for key share`);
const lockCustomersExclusive = prepared<[orgId: string, ids: string[]], { id: string }>("customers_for_update", sql`
  select id from base.cm__customers where org_id = $1 and id = any($2::uuid[]) order by id for update`);

/** The customers who hold these addresses now, by the function the stamp trigger uses (`cm_email_holder_at` at the moment of the write). */
async function holdersOfAddresses(tx: Tx, orgId: string, emails: string[]): Promise<string[]> {
  if (!emails.length) return [];
  const rows = await holdersAt(tx, orgId, emails);
  return rows.flatMap((r) => (r.id ? [r.id] : []));
}

export type CustomerLockTarget = string | { id: string; exclusive?: boolean };

function normalizeTargets(rows: CustomerLockTarget[]): { ids: string[]; exclusive: boolean } {
  let exclusive = false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row === "string") ids.add(row);
    else {
      ids.add(row.id);
      if (row.exclusive) exclusive = true;
    }
  }
  return { ids: [...ids].sort(), exclusive };
}

/**
 * Takes the rows of the customers `resolve` names, in id order (FOR KEY SHARE by default, or FOR UPDATE when `opts.exclusive` or any target asks for it),
 * then resolves again: the set must not have grown or upgraded from shared to exclusive while the rows were taken (an address that changed hands or a
 * concurrent store-credit hold in between). If it did, the writer refuses with a conflict and nothing is written: taking the new customer or upgrading
 * now would be out of id order. A customer that does not exist is skipped.
 */
export async function lockCustomersOf(
  tx: Tx,
  orgId: string,
  resolve: () => Promise<CustomerLockTarget[]>,
  opts?: { exclusive?: boolean },
): Promise<string[]> {
  const first = normalizeTargets(await resolve());
  if (!first.ids.length) return [];
  const exclusive = Boolean(opts?.exclusive || first.exclusive);
  try {
    if (exclusive) await lockCustomersExclusive(tx, orgId, first.ids);
    else await shareCustomers(tx, orgId, first.ids);
  } catch (error) {
    if (lockWaitFailed(error)) throw new HoldersBusy();
    throw error;
  }
  const taken = new Set(first.ids);
  const second = normalizeTargets(await resolve());
  if (second.ids.some((id) => !taken.has(id)) || (second.exclusive && !exclusive)) throw new AddressChangedHands();
  return first.ids;
}

/** The customers a draft or cart write must hold: the ones it names by id, and whoever holds each address it writes. */
export const lockHolders = (tx: Tx, orgId: string, want: { ids?: (string | null | undefined)[]; emails?: (string | null | undefined)[] }) =>
  lockCustomersOf(tx, orgId, async () => {
    const emails = [...new Set((want.emails ?? []).map(normal).filter(Boolean))];
    return [...(want.ids ?? []).filter((id): id is string => !!id), ...(await holdersOfAddresses(tx, orgId, emails))];
  });
