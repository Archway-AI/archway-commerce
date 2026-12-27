import { and, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { ordersCutoff } from "../apps/guard.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { orders, paymentAccounts, paymentTransactions as payments, refunds } from "../db/schema.ts";
import { iso, money } from "../format.ts";
import { negateMinor } from "../money/money.ts";
import { shopifyTransactionAmount } from "../orders/imported-refunds.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, isUuid, parseTypedGid } from "./gids.ts";
import { paginateInSql, type PageArgs } from "./paging.ts";
import { orderNode } from "./queries.ts";
import { searchId } from "./search.ts";
import { boolMatches, dateMatches, searchInSql } from "./sql-search.ts";

const kind = "TenderTransaction";
type Payment = typeof payments.$inferSelect;
type Args = PageArgs & { query?: string | null };

function tenderScope(ctx: AdminGraphqlCtx) {
  const cutoff = ordersCutoff(ctx.credential);
  return and(
    eq(payments.orgId, ctx.orgId), eq(payments.status, "succeeded"), gt(payments.amountMinor, 0n),
    inArray(payments.kind, ["sale", "capture", "manual", "refund"]),
    // A refund can fail at the bank after an earlier success. Its prior ledger rows remain for audit.
    sql`(${payments.kind} <> 'refund' or exists (
      select 1 from ${refunds} where ${refunds.orgId} = ${payments.orgId}
        and ${refunds.orderId} = ${payments.orderId} and ${refunds.status} = 'succeeded'
        and (${refunds.giftTransactionId} = ${payments.id} or (
          coalesce(${refunds.paymentProvider}, 'stripe') = ${payments.provider}
          and coalesce(${refunds.providerRefundId}, ${refunds.stripeRefundId})
            = coalesce(${payments.providerObjectId}, ${payments.stripeObjectId})
        ))
    ))`,
    cutoff ? sql`exists (select 1 from ${orders}
      where ${orders.orgId} = ${payments.orgId} and ${orders.id} = ${payments.orderId}
        and ${gte(orders.createdAt, cutoff)})` : undefined,
  )!;
}

function testAccounts(ctx: AdminGraphqlCtx) {
  return once(ctx, "tender-test-accounts", async () => {
    const rows = await ctx.db.select({ id: paymentAccounts.id }).from(paymentAccounts)
      .where(and(eq(paymentAccounts.orgId, ctx.orgId), eq(paymentAccounts.live, false)));
    return new Set(rows.map(row => row.id));
  });
}

async function relatedOrder(ctx: AdminGraphqlCtx, id: string) {
  const load = await once(ctx, "tender-orders", async () => tickBatch(async ids => {
    const cutoff = ordersCutoff(ctx.credential);
    const rows = await ctx.db.select().from(orders).where(and(
      eq(orders.orgId, ctx.orgId), inArray(orders.id, ids), cutoff ? gte(orders.createdAt, cutoff) : undefined,
    ));
    return new Map(rows.map(row => [row.id, row]));
  }));
  return load(id);
}

function tender(ctx: AdminGraphqlCtx, payment: Payment) {
  const imported = payment.providerEventId.startsWith("import:shopify:");
  const reference = payment.providerObjectId ?? payment.stripeObjectId;
  const local = payment.provider === "gift_card" || payment.provider === "store_credit" || payment.provider === "manual";
  const session = reference === payment.providerSessionId || reference === payment.stripeSessionId;
  return {
    __typename: kind,
    id: adminGid(kind, payment.id),
    createdAt: iso(payment.createdAt),
    processedAt: iso(payment.createdAt),
    amount: async () => {
      const currency = payment.currency.trim();
      if (payment.kind !== "refund") return money(payment.amountMinor, currency);
      const order = imported ? await relatedOrder(ctx, payment.orderId) : undefined;
      const refunded = order ? shopifyTransactionAmount(order, payment) : payment.amountMinor;
      return money(negateMinor(refunded), currency);
    },
    order: async () => {
      const row = await relatedOrder(ctx, payment.orderId);
      return row ? orderNode(ctx, row) : null;
    },
    paymentMethod: imported ? null : payment.provider,
    remoteReference: imported || local || session ? null : reference,
    test: async () => payment.providerAccountId !== null && (await testAccounts(ctx)).has(payment.providerAccountId),
  };
}

export async function tenderNode(ctx: AdminGraphqlCtx, rawId: string) {
  const parsed = parseTypedGid(rawId, kind);
  if (parsed?.kind !== "uuid") return null;
  const load = await once(ctx, "tender-nodes", async () => tickBatch(async ids => {
    const rows = await ctx.db.select().from(payments).where(and(tenderScope(ctx), inArray(payments.id, ids)));
    return new Map(rows.map(row => [row.id, tender(ctx, row)]));
  }));
  return await load(parsed.id) ?? null;
}

export const tenderQueryResolvers = {
  tenderTransactions: async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const testIds = await testAccounts(ctx);
    const filter = searchInSql(args.query, (field, op, value) => {
      switch (field) {
        case "id": {
          const id = searchId(value, kind);
          return isUuid(id) ? sql`${payments.id} ${sql.raw(op)} ${id}::uuid` : sql`false`;
        }
        case "processed_at": return dateMatches(sql`date_trunc('second', ${payments.createdAt})`, op, value);
        case "test": return boolMatches(sql`coalesce(${inArray(payments.providerAccountId, [...testIds])}, false)`, value);
        // Commerce records no point-of-sale device on these payments.
        case "point_of_sale_device_id": return sql`false`;
      }
    }, () => undefined);
    return paginateInSql(ctx.db, payments, kind, tenderScope(ctx), filter,
      { columns: [payments.createdAt, payments.id] }, args, row => tender(ctx, row));
  },
};
