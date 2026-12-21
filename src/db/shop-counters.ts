// A shop's order numbers and legacy ids (the numeric ids in gids), from base.cm__shop_counters (db/0808). Nothing references that row, so
// taking a number blocks no cart, checkout or customer insert, and cm__shops (whose xmin keys the storefront catalog cache) is never written.
//
// Writers take numbers inside their transaction (`allocate*InTx`) and hold the counter row until they commit, so they stay serialized with
// each other. A paid checkout or a renewal is the hot path: its event takes the order's number and a block of legacy ids before its
// transaction opens (`preallocate*`, a short transaction of its own with withTx's lock and statement timeouts, committed before the order's
// transaction takes a connection) and runs only the order's withTx inside `withPreallocatedOrder`. Every allocation the order makes in it (its
// number, the customer, the order, its fulfillment orders, fulfillments, gift cards, a contract, cart metafields) then comes out of that
// block, so the transaction does not lock the counter row: orders of one shop commit side by side.
//
// Lock order: the counter row comes before inventory levels, for every writer. Draft completion and an order without a block take the counter
// row before their stock. An order with a block calls `reserveLegacyIdsBeforeStockInTx` with the most legacy ids the rest of its transaction
// can take, before it takes any stock row: when the block holds fewer, the shortfall comes from the counter row right there (still before
// stock), and the row stays locked to the commit, so whatever the order takes after its stock never waits for the counter row behind a writer
// that holds it and wants the same stock. An order whose block covers its bound never touches the row. A fallback to the row after the
// stock fence with the row not yet held is a broken bound: it is logged (`shop_counters.counter_row_after_stock`) and still served.
//
// The block lives only for the order's transaction: `withPreallocatedOrder` closes it when that settles, so work the transaction's callers
// start afterwards (background email delivery, the Stripe event drain) takes its ids from the row like any other writer. An event whose order
// already exists takes nothing. A transaction that rolls back after preallocating leaves a gap; unused legacy ids of a block are gaps too.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import pg from "pg";
import type { Db, Tx } from "./client.ts";
import { transactionTimeouts, withTx } from "./client.ts";
import { orgSettingsSql, TenantPool } from "./org-scope.ts";
import { prepared } from "./prepared.ts";
import { logger } from "../ops/log.ts";

/** One order's number and a block of `legacyCount` legacy ids from `firstLegacyId`, taken before its transaction. */
export type OrderCounters = { orgId: string; orderNumber: number; firstLegacyId: number; legacyCount: number };
type Row = { orderNumber: number; firstLegacyId: string };
// Legacy ids stay below 2^53 (db/0001's CHECK), so a number holds each one exactly; callers get them as bigint, like every legacy id column.
const ids = (first: number, count: number) => Array.from({ length: count }, (_, i) => BigInt(first + i));

// The customer an order may make, the order, and room for what most orders make in the same transaction (up to 25 cart metafields, fulfillment
// orders and their fulfillments, gift cards, a contract). A larger order tops its block up before its stock (`reserveLegacyIdsBeforeStockInTx`).
export const PREALLOCATED_LEGACY_IDS = 64;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const forCheckout = prepared<[orgId: string, checkoutId: string, legacyCount: number], Row>("preallocate_checkout_order", sql`
  update base.cm__shop_counters set next_order_number = next_order_number + 1, next_legacy_id = next_legacy_id + $3
  where org_id = $1 and not exists (select from base.cm__orders where org_id = $1 and checkout_id = $2)
  returning next_order_number - 1 as "orderNumber", (next_legacy_id - $3)::text as "firstLegacyId"`);

const forRenewal = prepared<[orgId: string, invoiceId: string, legacyCount: number], Row>("preallocate_renewal_order", sql`
  update base.cm__shop_counters set next_order_number = next_order_number + 1, next_legacy_id = next_legacy_id + $3
  where org_id = $1 and not exists (select from base.cm__orders where org_id = $1 and stripe_invoice_id = $2)
  returning next_order_number - 1 as "orderNumber", (next_legacy_id - $3)::text as "firstLegacyId"`);

const forOrder = prepared<[orgId: string, legacyCount: number], Row>("allocate_order_counters", sql`
  update base.cm__shop_counters set next_order_number = next_order_number + 1, next_legacy_id = next_legacy_id + $2
  where org_id = $1
  returning next_order_number - 1 as "orderNumber", (next_legacy_id - $2)::text as "firstLegacyId"`);

const forLegacyIds = prepared<[orgId: string, count: number], { firstLegacyId: string }>("allocate_legacy_ids", sql`
  update base.cm__shop_counters set next_legacy_id = next_legacy_id + $2 where org_id = $1
  returning (next_legacy_id - $2)::text as "firstLegacyId"`);

const lockOrderNumber = prepared<[orgId: string], { nextOrderNumber: number }>("lock_order_number", sql`
  select next_order_number as "nextOrderNumber" from base.cm__shop_counters where org_id = $1 for update`);

const raiseOrderNumber = prepared<[orgId: string, minNext: number], { nextOrderNumber: number }>("raise_order_number", sql`
  update base.cm__shop_counters set next_order_number = greatest(next_order_number, $2) where org_id = $1
  returning next_order_number as "nextOrderNumber"`);

/** What is left of a preallocated block in the order transaction `withPreallocatedOrder` runs: ranges of legacy ids [next, end). */
type Block = {
  orgId: string;
  orderNumber: number | null;
  ranges: { next: number; end: number }[];
  /** The transaction holds the counter row (it took ids from it): later fallbacks wait for nothing. */
  rowHeld: boolean;
  /** The order has passed `reserveLegacyIdsBeforeStockInTx`: it may hold stock rows from here on. */
  fenced: boolean;
  /** The order transaction settled: nothing may take ids from the block any more. */
  closed: boolean;
};
const blocks = new AsyncLocalStorage<Block>();

const preallocation = (orgId: string, row: Row | undefined): OrderCounters | null =>
  row ? { orgId, orderNumber: row.orderNumber, firstLegacyId: Number(row.firstLegacyId), legacyCount: PREALLOCATED_LEGACY_IDS } : null;

/**
 * The number and legacy ids of the order a paid checkout makes, in a short transaction of its own on `db` (withTx's lock and statement
 * timeouts: a writer that holds the counter row makes it fail with a lock timeout, never hang). Call it before the order's transaction, never
 * inside one of the same pool: it needs a connection of its own. Null when the checkout already has its order: a redelivered event takes nothing.
 */
export async function preallocateCheckoutOrderCounters(db: Db, orgId: string, checkoutId: string): Promise<OrderCounters | null> {
  // One simple-query message runs both statements in one implicit transaction. PostgreSQL releases the
  // counter lock before the application handles the reply, even if the checkout worker is busy.
  const pool = (db as Db & { $client?: unknown }).$client;
  if (pool instanceof TenantPool && typeof checkoutId === "string" && UUID.test(checkoutId)) {
    const settings = orgSettingsSql(orgId, transactionTimeouts());
    // The simple protocol has no bind parameters. Only validated UUIDs and the fixed block size enter
    // the checkout statement. Invoice ids and noncanonical checkout ids stay on the parameterized path.
    const update = forCheckout.sql.replaceAll("$1", pg.escapeLiteral(orgId))
      .replaceAll("$2", pg.escapeLiteral(checkoutId)).replaceAll("$3", String(PREALLOCATED_LEGACY_IDS));
    const client = await pool.connect();
    try {
      const results = await client.query<Row>(settings + "; " + update) as unknown as pg.QueryResult<Row>[];
      if (results.length !== 2 || results[1].command !== "UPDATE") throw new Error("Unexpected checkout allocation result");
      return preallocation(orgId, results[1].rows[0]);
    } finally {
      client.release();
    }
  }
  return preallocation(orgId, (await withTx(db, (tx) => forCheckout(tx, orgId, checkoutId, PREALLOCATED_LEGACY_IDS), { orgId }))[0]);
}

/** The same for a renewal's order. Null when the invoice already has its order. */
export async function preallocateRenewalOrderCounters(db: Db, orgId: string, invoiceId: string): Promise<OrderCounters | null> {
  return preallocation(orgId, (await withTx(db, (tx) => forRenewal(tx, orgId, invoiceId, PREALLOCATED_LEGACY_IDS), { orgId }))[0]);
}

/**
 * Runs `run` (the order's withTx, and nothing else: no work that outlives the transaction) with `counters` as the source of the allocations
 * below; with null, as it is. The block is closed when `run` settles, so a task `run` left behind cannot take ids from it.
 */
export async function withPreallocatedOrder<T>(counters: OrderCounters | null, run: () => Promise<T>): Promise<T> {
  if (!counters) return run();
  const block: Block = {
    orgId: counters.orgId, orderNumber: counters.orderNumber, ranges: [{ next: counters.firstLegacyId, end: counters.firstLegacyId + counters.legacyCount }],
    rowHeld: false, fenced: false, closed: false,
  };
  try {
    return await blocks.run(block, run);
  } finally {
    block.closed = true;
  }
}

/** The open block of `orgId` in this async context, if any. */
function openBlock(orgId: string): Block | null {
  const block = blocks.getStore();
  return block && !block.closed && block.orgId === orgId ? block : null;
}

const left = (block: Block) => block.ranges.reduce((n, r) => n + r.end - r.next, 0);

/** `count` legacy ids from the block, if it still holds them. */
function fromBlock(block: Block, count: number): bigint[] | null {
  if (left(block) < count) return null;
  const out: bigint[] = [];
  for (const range of block.ranges) {
    const take = Math.min(count - out.length, range.end - range.next);
    out.push(...ids(range.next, take));
    range.next += take;
    if (out.length === count) break;
  }
  block.ranges = block.ranges.filter((r) => r.next < r.end);
  return out;
}

/** `count` legacy ids from the counter row (null: no such shop), which stays locked until the transaction commits. */
async function fromRow(tx: Tx, orgId: string, count: number): Promise<bigint[] | null> {
  const [row] = await forLegacyIds(tx, orgId, count);
  return row ? ids(Number(row.firstLegacyId), count) : null;
}

/**
 * One order number and `legacyCount` legacy ids, in order: from the preallocated block when there is one, else in the transaction, where the
 * counter row stays locked until it commits.
 */
export async function allocateOrderCountersInTx(tx: Tx, orgId: string, legacyCount: number): Promise<{ orderNumber: number; legacyIds: bigint[] }> {
  const block = openBlock(orgId);
  if (block && block.orderNumber !== null) {
    const orderNumber = block.orderNumber;
    block.orderNumber = null;
    const legacyIds = await allocateLegacyIdsInTx(tx, orgId, legacyCount);
    if (!legacyIds) throw new Error(`Shop ${orgId} has no counters`);
    return { orderNumber, legacyIds };
  }
  const [row] = await forOrder(tx, orgId, legacyCount);
  if (!row) throw new Error(`Shop ${orgId} has no counters`);
  if (block) block.rowHeld = true;
  return { orderNumber: row.orderNumber, legacyIds: ids(Number(row.firstLegacyId), legacyCount) };
}

/** `count` legacy ids, in order (null: no such shop): from the preallocated block when it holds them, else from the counter row, locked until commit. */
export async function allocateLegacyIdsInTx(tx: Tx, orgId: string, count: number): Promise<bigint[] | null> {
  const block = openBlock(orgId);
  const reserved = block && fromBlock(block, count);
  if (reserved) return reserved;
  if (block?.fenced && !block.rowHeld) {
    // The bound given to reserveLegacyIdsBeforeStockInTx was short: this order may hold stock rows and now waits for the counter row.
    logger.error("shop_counters.counter_row_after_stock", new Error("legacy id block ran out after the stock fence"), { orgId, count });
  }
  const taken = await fromRow(tx, orgId, count);
  if (block && taken) block.rowHeld = true;
  return taken;
}

/**
 * Called by an order with `worstCase`, the most legacy ids the rest of its transaction can take, before it takes any stock row. When the open
 * block of `orgId` holds fewer, the shortfall is added to it from the counter row now (the counter row before inventory levels, the lock order
 * of every writer), so nothing after the stock waits for the counter row. Without a block the order took its number from the row and holds it.
 */
export async function reserveLegacyIdsBeforeStockInTx(tx: Tx, orgId: string, worstCase: number): Promise<void> {
  const block = openBlock(orgId);
  if (!block) return;
  const shortfall = worstCase - left(block);
  if (shortfall > 0 && !block.rowHeld) {
    const [row] = await forLegacyIds(tx, orgId, shortfall);
    if (!row) throw new Error(`Shop ${orgId} has no counters`);
    const first = Number(row.firstLegacyId);
    block.ranges.push({ next: first, end: first + shortfall });
    block.rowHeld = true;
  }
  block.fenced = true;
}

/** The next order number, with the counter row locked until the transaction commits (an import picks its number under it). Null for no shop. */
export async function lockOrderNumberInTx(tx: Tx, orgId: string): Promise<number | null> {
  const [row] = await lockOrderNumber(tx, orgId);
  return row?.nextOrderNumber ?? null;
}

/** Raises the next order number to at least `minNext` (never lowers it). */
export async function bumpOrderNumberFloorInTx(tx: Tx, orgId: string, minNext: number): Promise<void> {
  const [row] = await raiseOrderNumber(tx, orgId, minNext);
  if (!row) throw new Error(`Shop ${orgId} has no counters`);
}
