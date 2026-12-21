// One-off repair: refund payment transactions that have no cm__refunds row. Orders refunded before refunds were recorded as rows
// (L13) have the money movement (`cm__payment_transactions`, kind refund) and the order's refunded_minor, but no refund record.
// Each missing row takes the transaction's Stripe object id as its stripe_refund_id, so it stays linked the way new rows are.
// That id names one refund only when one succeeded refund transaction carries it. The writer before refund records named each partial refund of
// a charge by the charge (two refunds, two transactions, one id). cm__refunds holds one row per Stripe id and no column names a row's
// transaction, so such a charge cannot get a row per refund without a schema change: it is written nothing and named (`shared`), and the run
// fails, rather than one row that counts one of its refunds (Codex TAXREV13 P1, TAXREC15 item 3).
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { paymentTransactions, refunds } from "../db/schema.ts";

export type MissingRefund = {
  orgId: string;
  orderId: string;
  stripeRefundId: string;
  amountMinor: bigint;
  status: "pending" | "succeeded" | "failed";
  createdAt: Date;
};

/** A Stripe id that more than one succeeded refund transaction carries: refunds the backfill cannot give one row each. */
export type SharedCharge = { orgId: string; orderId: string; stripeObjectId: string; transactions: number };

export const sharedChargeRefunds = (db: Db): Promise<SharedCharge[]> =>
  db.select({ orgId: paymentTransactions.orgId, orderId: paymentTransactions.orderId, stripeObjectId: sql<string>`${paymentTransactions.stripeObjectId}`,
    transactions: sql<number>`count(*)::int` }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.kind, "refund"), eq(paymentTransactions.status, "succeeded")))
    .groupBy(paymentTransactions.orgId, paymentTransactions.orderId, paymentTransactions.stripeObjectId).having(sql`count(*) > 1`)
    .orderBy(paymentTransactions.orgId, paymentTransactions.orderId, paymentTransactions.stripeObjectId);

const missingRefundRows = async (db: Db, shared: SharedCharge[]): Promise<MissingRefund[]> => (await db.select({
    orgId: paymentTransactions.orgId, orderId: paymentTransactions.orderId, stripeRefundId: sql<string>`${paymentTransactions.stripeObjectId}`,
    amountMinor: paymentTransactions.amountMinor, status: paymentTransactions.status, createdAt: paymentTransactions.createdAt,
  }).from(paymentTransactions)
    .leftJoin(refunds, and(eq(refunds.orgId, paymentTransactions.orgId), eq(refunds.stripeRefundId, paymentTransactions.stripeObjectId)))
    .where(and(eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.kind, "refund"), isNull(refunds.id)))
    .orderBy(paymentTransactions.createdAt, paymentTransactions.stripeObjectId))
    .filter((m) => !shared.some((x) => x.orgId === m.orgId && x.stripeObjectId === m.stripeRefundId));

/** Lists the missing rows; with `apply`, writes them in one transaction. Safe to run again: a row that exists is not written twice. */
export async function backfillRefundRecords(db: Db, opts: { apply: boolean }): Promise<{ missing: MissingRefund[]; written: number; shared: SharedCharge[] }> {
  const shared = await sharedChargeRefunds(db);
  const missing = await missingRefundRows(db, shared);
  if (!opts.apply || !missing.length) return { missing, written: 0, shared };
  const written = await withTx(db, async (tx) => {
    let n = 0;
    for (const m of missing) {
      const done = await tx.insert(refunds).values({
        orgId: m.orgId, id: randomUUIDv7(), orderId: m.orderId, amountMinor: m.amountMinor, reason: null,
        stripeRefundId: m.stripeRefundId, status: m.status, createdAt: m.createdAt,
        // A historic refund was paid before every numbered write but the placement payments that funded it: null counts there (orders/edit-balance.ts timelineMoney), where the column default would number it after a later order edit that cut a line.
        writeSeq: null,
      }).onConflictDoNothing().returning({ id: refunds.id });
      n += done.length;
    }
    return n;
  });
  return { missing, written, shared };
}
