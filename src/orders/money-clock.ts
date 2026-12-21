// Times for events that an order's money timeline sorts together across processes (an order edit's id, the moment Base was asked). Two
// application servers' clocks, or one server's clock read at two points of a request, can order two such events wrongly, so they are read
// from the database clock (dbNow in src/db/clock.ts), one clock for every process.
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db, Queryable } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { orderRefMatch } from "./holds.ts";
import { dbNow } from "../db/clock.ts";

/** The database clock's time now (dbNow: the moment of the call, not the transaction's start), as a Date. */
export async function databaseTime(q: Queryable): Promise<Date> {
  const { rows } = await q.execute<{ ms: string }>(sql`select floor(extract(epoch from ${dbNow()}) * 1000)::bigint::text as ms`);
  return new Date(Number(rows[0].ms));
}

/** A UUIDv7 whose timestamp is `at`, as `randomUUIDv7` makes one for the moment it is called. */
export function uuidV7At(at: Date): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(at.getTime(), 0, 6);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The place, among the order's money writes, at which Base is asked for a refund: a number from base.cm__money_write_seq (db/0517), taken under the
 * order's lock as an edit's, a refund's, a payment's and the stored request's are. A write that took its number earlier was committed before Base
 * was asked; one with a later number came after. Null when the parameters name no order here (the request is refused when it is stored).
 */
export async function baseRefundAskSeq(db: Db, orgId: string, params: Record<string, unknown>): Promise<bigint | null> {
  const match = typeof params.idOrNumber === "string" ? orderRefMatch(params.idOrNumber) : undefined;
  if (!match) return null;
  return withTx(db, async (tx) => {
    const [order] = await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1).for("update");
    if (!order) return null;
    const { rows } = await tx.execute<{ seq: string }>(sql`select nextval('base.cm__money_write_seq')::text as seq`);
    return BigInt(rows[0].seq);
  });
}
