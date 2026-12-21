import { and, eq, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { providerFinanceState as feeds, providerPayouts as batches } from "../db/schema.ts";
import type { PaymentGatewayPort } from "./port.ts";

export async function syncGatewayBatches(db: Db, gateway: PaymentGatewayPort, now = new Date()) {
  const { finance, route } = gateway;
  const { orgId, paymentProvider, accountId: providerAccountId, merchantAccountId, live } = route;
  if (!finance || (paymentProvider !== "nmi" && paymentProvider !== "authorizenet")) return;
  const identity = { orgId, paymentProvider, providerAccountId, merchantAccountId };
  const feed = "payouts";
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
  const since = state.watermark ? new Date(state.watermark.getTime() - 86_400_000).toISOString()
    : now.toISOString().slice(0, 10) + "T00:00:00.000Z";
  const page = await finance.listPayouts({ since, cursor: state.pageCursor }, { retries: 1, timeoutMs: 5000 });
  await withTx(db, async tx => {
    const [locked] = await tx.select({ feed: feeds.feed }).from(feeds).where(owned).for("update");
    if (!locked) throw new Error("Finance lease lost");
    if (page.ok) {
      for (const batch of page.value.rows) {
        if (batch.kind !== "batch") throw new Error("Unexpected gateway payout");
        const fields = { status: batch.state, amountMinor: batch.amount.minor, currency: batch.amount.currency,
          providerCreatedAt: new Date(batch.created), updatedAt: now };
        await tx.insert(batches).values({ ...identity, ...fields, providerPayoutId: batch.id, kind: batch.kind, livemode: live })
          .onConflictDoUpdate({
            target: [batches.orgId, batches.paymentProvider, batches.providerAccountId, batches.merchantAccountId, batches.providerPayoutId],
            set: fields,
          });
      }
    }
    const [finished] = await tx.update(feeds).set({
      syncLeaseUntil: null, updatedAt: now,
      ...(page.ok ? { lastError: null, pageCursor: page.value.next,
        ...(page.value.next === null ? { watermark: now, syncedAt: now } : {}) } : { lastError: page.error.code }),
    }).where(owned).returning({ feed: feeds.feed });
    if (!finished) throw new Error("Finance lease lost");
  }, { orgId });
}
