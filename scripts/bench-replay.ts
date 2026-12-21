import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { chargeObject, FakeStripe, seedShop, stripeEvent } from "../src/checkout/test-support.ts";
import type { Db } from "../src/db/client.ts";
import { orders, providerEvents } from "../src/db/schema.ts";
import { drainProviderEvents } from "../src/ops/provider-replay-worker.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../src/payments/accounts.ts";

export async function benchReplay(db: Db, measure: (name: string, n: number, fn: () => Promise<void>) => Promise<void>, admin: Db) {
  const { orgId } = await seedShop(admin);
  const merchantRef = "acct_replay_" + orgId;
  const account = await registerPaymentAccount(admin, orgId, { paymentProvider: "stripe", merchantRef, accepting: true, live: false });
  const merchant = await registerMerchantAccount(admin, orgId, { providerAccountId: account.id, externalRef: merchantRef });
  const route = { orgId, providerAccountId: account.id, merchantAccountId: merchant.id };
  const stripe = new FakeStripe();
  const list = stripe.listRefunds.bind(stripe);
  stripe.listRefunds = async function* (params) {
    await delay(25);
    yield* list(params);
  };
  const rows = Array.from({ length: 25 }, (_, i) => ({
    ...route, id: randomUUIDv7(), number: i + 1, legacyId: BigInt(i + 1), currency: "CAD", placedAt: new Date(),
    paymentProvider: "stripe" as const, financialStatus: "paid" as const, subtotalMinor: 1000n, totalMinor: 1000n,
    capturedMinor: 1000n, providerAmountTotalMinor: 1000n, stripeAmountTotalMinor: 1000n,
    stripeCheckoutSessionId: "cs_replay_" + i, providerSessionId: "cs_replay_" + i,
    stripeChargeId: "ch_replay_" + i, providerChargeId: "ch_replay_" + i,
    stripePaymentIntentId: "pi_replay_" + i, providerPaymentId: "pi_replay_" + i,
  }));
  await admin.insert(orders).values(rows);
  await admin.insert(providerEvents).values(rows.map(({ providerPaymentId, providerChargeId }, i) => {
    stripe.refundsByCharge.set(providerChargeId, [{ id: "re_replay_" + i, amount: 100, status: "succeeded" }]);
    const payload = stripeEvent("charge.refunded", chargeObject({ orgId, id: providerChargeId, paymentIntent: providerPaymentId, amountRefunded: 100 }));
    return { ...route, provider: "stripe", providerPaymentId, providerChargeId, eventId: payload.id, type: payload.type, payload, envelopeVersion: 1 };
  }));
  await measure("replay", rows.length, async () => {
    const result = await drainProviderEvents(db, { stripe }, orgId, Date.now() + 30_000, rows.length);
    assert.deepEqual(result, { processed: rows.length, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 });
  });
  assert.equal(stripe.refundListCalls.length, rows.length);
  assert.equal(new Set(stripe.refundListCalls).size, rows.length);
  const settled = await admin.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(settled.length, rows.length);
  for (const order of settled) {
    assert.equal(order.financialStatus, "partially_refunded");
    assert.equal(order.refundedMinor, 100n);
  }
}
