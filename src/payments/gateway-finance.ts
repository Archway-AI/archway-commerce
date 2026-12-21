import { and, eq, inArray, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { orders, providerBalanceTransactions as movements, providerFinanceState as feeds, providerPayouts as batches } from "../db/schema.ts";
import type { PaymentGatewayPort } from "./port.ts";

export async function syncGatewayBatches(db: Db, gateway: PaymentGatewayPort, now = new Date()) {
  const { finance, route } = gateway;
  const { orgId, paymentProvider, accountId: providerAccountId, merchantAccountId, live } = route;
  if (!finance || (paymentProvider !== "nmi" && paymentProvider !== "authorizenet" && paymentProvider !== "paypal")) return;
  const identity = { orgId, paymentProvider, providerAccountId, merchantAccountId };
  const paypal = paymentProvider === "paypal";
  const feed = paypal ? "balance_transactions" : "payouts";
  const lease = new Date(now.getTime() + 120_000);
  const claim = { syncLeaseUntil: lease, attemptedAt: now, updatedAt: now };
  const [state] = await withTx(db, tx => tx.insert(feeds).values({ ...identity, feed, ...claim })
    .onConflictDoUpdate({
      target: [feeds.orgId, feeds.paymentProvider, feeds.providerAccountId, feeds.merchantAccountId, feeds.feed],
      set: claim,
      setWhere: sql`(${feeds.syncLeaseUntil} is null or ${feeds.syncLeaseUntil} <= now())
        and (${feeds.attemptedAt} is null or ${feeds.attemptedAt} < now() - interval '5 minutes')`,
    }).returning(), { orgId });
  if (!state) return;
  const owned = and(eq(feeds.orgId, orgId), eq(feeds.paymentProvider, paymentProvider),
    eq(feeds.providerAccountId, providerAccountId), eq(feeds.merchantAccountId, merchantAccountId),
    eq(feeds.feed, feed), eq(feeds.syncLeaseUntil, lease), sql`${feeds.syncLeaseUntil} > clock_timestamp()`);
  const since = paypal && state.pageCursor && state.cursor ? state.cursor : state.watermark ? new Date(state.watermark.getTime() - 86_400_000).toISOString()
    : paypal ? new Date(now.getTime() - 30 * 86_400_000).toISOString() : now.toISOString().slice(0, 10) + "T00:00:00.000Z";
  const query = { since, cursor: state.pageCursor };
  const options = { retries: 1, timeoutMs: 5000 } as const;
  const page = paypal ? await finance.listBalanceTransactions(query, options) : await finance.listPayouts(query, options);
  const balance = paypal ? await finance.getBalance(options) : null;
  const windowEnd = paypal && state.pageCursor ? new Date(Number(state.pageCursor.split("/")[1])) : now;
  await withTx(db, async tx => {
    const [locked] = await tx.select({ feed: feeds.feed }).from(feeds).where(owned).for("update");
    if (!locked) throw new Error("Finance lease lost");
    if (page.ok) {
      const refs = page.value.rows.flatMap(row => "paymentId" in row && row.paymentId ? [row.paymentId, row.id] : []);
      const sales = refs.length ? await tx.select({ id: orders.id, charge: orders.providerChargeId, currency: orders.currency }).from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.paymentProvider, paymentProvider), eq(orders.providerAccountId, providerAccountId),
          eq(orders.merchantAccountId, merchantAccountId), inArray(orders.providerChargeId, refs))) : [];
      const byCharge = new Map(sales.map(row => [row.charge, row]));
      for (const row of page.value.rows) {
        if ("kind" in row && row.kind !== "batch") throw new Error("Unexpected gateway payout");
        if ("gross" in row && !row.payoutId) continue;
        const batch = "kind" in row ? row : { id: row.payoutId!, kind: "payout" as const, amount: row.gross, state: row.state!, created: row.created };
        const fields = { status: batch.state, amountMinor: batch.amount.minor, currency: batch.amount.currency,
          providerCreatedAt: new Date(batch.created), updatedAt: now };
        await tx.insert(batches).values({ ...identity, ...fields, providerPayoutId: batch.id, kind: batch.kind, livemode: live })
          .onConflictDoUpdate({
            target: [batches.orgId, batches.paymentProvider, batches.providerAccountId, batches.merchantAccountId, batches.providerPayoutId],
            set: fields,
          });
      }
      for (const row of page.value.rows) {
        if ("kind" in row) continue;
        if (!row.state || (row.fee && !row.net)) throw new Error("Invalid PayPal transaction");
        const charge = byCharge.has(row.id) ? row.id : row.paymentId;
        const sale = byCharge.get(charge);
        if (sale && sale.currency !== row.gross.currency) throw new Error("PayPal transaction currency mismatch");
        const fields = { providerPayoutId: row.payoutId, providerType: row.type, providerPaymentId: row.paymentId,
          orderId: sale?.id ?? null, providerChargeId: charge, providerRefundId: row.type === "T1107" ? row.id : null,
          grossMinor: row.gross.minor, feeMinor: row.fee?.minor ?? 0n, netMinor: row.net?.minor ?? row.gross.minor,
          currency: row.gross.currency, status: row.state, providerCreatedAt: new Date(row.created), updatedAt: now };
        await tx.insert(movements).values({ ...identity, ...fields, providerBalanceTxnId: row.id, livemode: live })
          .onConflictDoUpdate({
            target: [movements.orgId, movements.paymentProvider, movements.providerAccountId, movements.merchantAccountId, movements.providerBalanceTxnId],
            set: fields,
          });
      }
    }
    const [finished] = await tx.update(feeds).set({
      syncLeaseUntil: null, updatedAt: now,
      ...(paypal && page.ok ? { cursor: page.value.next ? since : null } : {}),
      ...(balance?.ok ? { available: balance.value?.map(a => ({ currency: a.currency, amountMinor: String(a.minor) })) } : {}),
      ...(page.ok ? { lastError: balance && !balance.ok ? balance.error.code : null, pageCursor: page.value.next,
        ...(page.value.next === null ? { watermark: windowEnd, syncedAt: now } : {}) } : { lastError: page.error.code }),
    }).where(owned).returning({ feed: feeds.feed });
    if (!finished) throw new Error("Finance lease lost");
  }, { orgId });
}
