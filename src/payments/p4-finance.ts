import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { financeState, outbox, payouts, providerPayouts } from "../db/schema.ts";
import { FakeFinance } from "../finance/fake.ts";
import { FinanceError, type StripePayout } from "../finance/port.ts";
import { applyPayoutEvent, FINANCE_CALL, handoffFinanceToProvider, syncFinance, upsertPayoutsBatch } from "../finance/sync.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { stripeConnection } from "./events.ts";

const now = new Date("2026-01-01T12:00:00Z");
const payout = (id: string, status: StripePayout["status"] = "paid"): StripePayout => ({
  id, status, amountMinor: 1000n, currency: "CAD", arrivalDate: now, created: now, automatic: true, livemode: false,
});

test("payout pages preserve rank, report only changes and hand off just the owner's mode", async t => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p4finance");
  const { orgId } = await seedShop(admin.db);
  const write = (...rows: StripePayout[]) => withTx(db, tx => upsertPayoutsBatch(tx, orgId, rows, now), { orgId });
  assert.deepEqual(await write({ ...payout("po_old"), livemode: true }), ["created"]);
  await assert.rejects(write(payout("po_rolled_back"), payout("po_old")), /Payout mode mismatch/);
  await assert.rejects(write(payout("po_a"), { ...payout("po_b"), livemode: true }), /Payout mode mismatch/);
  await withOrg(orgId, async () => {
    const account = await registerPaymentAccount(db, orgId, {
      paymentProvider: "stripe", merchantRef: "acct_finance", live: false, accepting: true,
    });
    await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: account.merchantRef });
    const route = await stripeConnection(db, orgId, false);
    assert.ok(route);
    assert.deepEqual(await write(payout("po_a"), payout("po_b", "pending")), ["created", "created"]);
    assert.deepEqual(await write(payout("po_a", "in_transit"), payout("po_b"), payout("po_c")), ["unchanged", "updated", "created"]);
    assert.deepEqual(await write(payout("po_a"), payout("po_b"), { ...payout("po_c"), amountMinor: 2000n }), ["unchanged", "unchanged", "updated"]);
    await handoffFinanceToProvider(db, orgId, route, now);
    assert.equal(await withTx(db, tx => applyPayoutEvent(tx, orgId, {
      id: "po_foreign", amount: 1000, currency: "cad", status: "paid", arrival_date: 1, created: 1, automatic: true, livemode: true,
    }, now)), "unchanged");
    const rows = await db.select().from(payouts).where(eq(payouts.orgId, orgId)).orderBy(payouts.stripePayoutId);
    assert.deepEqual(rows.map(r => r.stripePayoutId), ["po_a", "po_b", "po_c", "po_old"]);
    const copies = await db.select().from(providerPayouts).where(eq(providerPayouts.orgId, orgId)).orderBy(providerPayouts.providerPayoutId);
    assert.deepEqual(copies.map(r => [r.providerPayoutId, r.status, r.amountMinor, r.legacyId]),
      rows.slice(0, 3).map(r => [r.stripePayoutId, "paid", r.amountMinor, r.legacyId]));
    const events = await db.select().from(outbox).where(eq(outbox.orgId, orgId));
    assert.deepEqual(events.map(e => [e.topic, (e.payload as { stripe_payout_id: string }).stripe_payout_id]).sort(), [
      ["payouts/create", "po_a"], ["payouts/create", "po_b"], ["payouts/create", "po_c"], ["payouts/create", "po_old"],
      ["payouts/update", "po_b"], ["payouts/update", "po_c"],
    ]);
  });
});

test("payout details overlap at most four calls and retain the finance call budget", async t => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p4details");
  const { orgId } = await seedShop(admin.db);
  const fake = new FakeFinance({ payouts: Array.from({ length: 10 }, (_, i) => payout("po_" + i)) });
  const read = fake.listBalanceTransactions.bind(fake);
  let active = 0, peak = 0;
  fake.listBalanceTransactions = async function* (params, options) {
    assert.deepEqual(options, FINANCE_CALL);
    if (params.payout) {
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
    }
    yield* read(params, options);
  };
  assert.equal(await syncFinance(db, orgId, fake, now), "synced");
  assert.equal(peak, 4);
  assert.equal(fake.calls.filter(c => c === "listBalanceTransactions").length, 11);
});

test("a finance outage cannot mask another detail worker losing its lease", async t => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p4lostlease");
  const { orgId } = await seedShop(admin.db);
  const fake = new FakeFinance({ payouts: [payout("po_first"), payout("po_second")] });
  let started = 0;
  fake.listBalanceTransactions = async function* (params) {
    if (!params.payout) return;
    if (++started === 1) throw new FinanceError("unavailable");
    await admin.db.update(financeState).set({ syncLeaseUntil: null }).where(eq(financeState.orgId, orgId));
  };
  await assert.rejects(syncFinance(db, orgId, fake, now), /Finance lease lost/);
});
