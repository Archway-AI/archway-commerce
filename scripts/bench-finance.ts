import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { seedShop } from "../src/checkout/test-support.ts";
import type { Db } from "../src/db/client.ts";
import { withOrg } from "../src/db/org-scope.ts";
import { balanceTransactions, outbox, payouts } from "../src/db/schema.ts";
import { FakeFinance } from "../src/finance/fake.ts";
import type { FinancePort } from "../src/finance/port.ts";
import { syncFinance } from "../src/finance/sync.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../src/payments/accounts.ts";

async function* pages<T>(items: AsyncIterable<T>, limit = 100) {
  let seen = 0;
  await delay(10);
  for await (const item of items) {
    if (seen && seen % limit === 0) await delay(10);
    seen++;
    yield item;
  }
}

export async function benchFinance(db: Db, measure: (name: string, n: number, fn: () => Promise<void>) => Promise<void>, admin: Db) {
  const { orgId } = await seedShop(admin);
  const account = await registerPaymentAccount(admin, orgId, {
    paymentProvider: "stripe", merchantRef: "acct_" + orgId, live: false, accepting: true,
  });
  await registerMerchantAccount(admin, orgId, { providerAccountId: account.id, externalRef: account.merchantRef });
  const now = new Date("2026-12-01T12:00:00Z");
  const created = new Date("2026-11-28T12:00:00Z");
  const fake = new FakeFinance({
    payouts: Array.from({ length: 200 }, (_, i) => ({
      id: "po_" + i, status: "paid", amountMinor: 48500n, currency: "CAD", arrivalDate: now,
      created: new Date(now.getTime() - i * 60_000), automatic: i < 10, livemode: false,
    })),
    transactions: Array.from({ length: 500 }, (_, i) => ({
      id: "txn_" + i, payout: "po_" + Math.floor(i / 50), type: "charge", reportingCategory: "charge",
      amountMinor: 1000n, feeMinor: 30n, netMinor: 970n, currency: "CAD", status: "available", created,
      availableOn: now, source: null, chargeId: "ch_" + i, paymentIntentId: "pi_" + i, refundId: null, disputeId: null, livemode: false,
    })),
  });
  const port: FinancePort = {
    livemode: false,
    getBalance: async o => { await delay(10); return fake.getBalance(o); },
    listPayouts: (p, o) => pages(fake.listPayouts(p, o), p.limit),
    listBalanceTransactions: (p, o) => pages(fake.listBalanceTransactions(p, o), p.limit),
  };
  await withOrg(orgId, async () => {
    await measure("finance", 200, async () => {
      assert.equal(await syncFinance(db, orgId, port, now), "synced");
    });
    assert.equal(fake.calls.filter(c => c === "listBalanceTransactions").length, 11);
    assert.deepEqual(await db.select({ n: count() }).from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "payouts/create"))), [{ n: 200 }]);
    assert.deepEqual(await db.select({ n: count() }).from(payouts).where(eq(payouts.orgId, orgId)), [{ n: 200 }]);
    assert.deepEqual(await db.select({ n: count() }).from(balanceTransactions)
      .where(and(eq(balanceTransactions.orgId, orgId), isNotNull(balanceTransactions.stripePayoutId))), [{ n: 500 }]);
  });
}
