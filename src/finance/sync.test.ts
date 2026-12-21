// The finance cache (src/finance/sync.ts) against a real Postgres: what a sync stores and announces, that it converges however often it runs and
// wherever a run stopped, that the payout.* webhooks and the sync announce a payout once between them, how transactions find their orders, and when a
// read asks Stripe at all. Stripe is FakeFinance; orders are made through the real checkout webhook.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, like } from "drizzle-orm";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { balanceTransactions, financeState, orders, outbox, payouts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { FakeFinance } from "./fake.ts";
import type { FakeTransaction } from "./fake.ts";
import { FinanceError } from "./port.ts";
import type { FinancePort, StripePayout } from "./port.ts";
import { cachedBalance, ensureFresh, syncFinance, upsertPayout } from "./sync.ts";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const payout = (id: string, o: Partial<StripePayout> = {}): StripePayout => ({
  id, status: "paid", amountMinor: 1000n, currency: "CAD", arrivalDate: ago(2), created: ago(3), automatic: true, livemode: false, ...o,
});
const txn = (id: string, o: Partial<FakeTransaction> = {}): FakeTransaction => ({
  id, type: "charge", reportingCategory: "charge", amountMinor: 1000n, feeMinor: 30n, netMinor: 970n, currency: "CAD", status: "available", created: ago(4),
  availableOn: ago(3), source: null, chargeId: null, paymentIntentId: null, refundId: null, disputeId: null, livemode: false, ...o,
});

/** A small account: a paid payout with a charge and a refund in it, a payout in transit with a charge, and a pending charge in no payout yet. */
const account = () => new FakeFinance({
  balance: { available: [{ amountMinor: 1250n, currency: "CAD" }], pending: [{ amountMinor: 970n, currency: "CAD" }] },
  payouts: [payout("po_paid", { amountMinor: 470n, created: ago(6), arrivalDate: ago(4) }), payout("po_moving", { status: "in_transit", amountMinor: 970n, created: ago(1), arrivalDate: ago(-1) })],
  transactions: [
    txn("txn_c1", { created: ago(8), payout: "po_paid" }),
    txn("txn_r1", { type: "refund", reportingCategory: "refund", amountMinor: -500n, feeMinor: 0n, netMinor: -500n, created: ago(7), payout: "po_paid" }),
    txn("txn_c2", { created: ago(2), payout: "po_moving" }),
    txn("txn_c3", { created: ago(0.5), status: "pending", availableOn: ago(-2) }),
  ],
});

describe("finance sync", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("fin1sync"); });
  after(async () => { await t.drop(); restoreLog(); });

  const shop = () => seedShop(t.db, { stockA: 5 });
  /** What the cache holds, without the columns that only say when or in what order a row was written. */
  const snapshot = async (orgId: string) => ({
    payouts: (await t.db.select().from(payouts).where(eq(payouts.orgId, orgId)).orderBy(payouts.stripePayoutId))
      .map(({ legacyId: _l, createdAt: _c, updatedAt: _u, transactionsSyncedAt: _s, orgId: _o, ...p }) => p),
    transactions: (await t.db.select().from(balanceTransactions).where(eq(balanceTransactions.orgId, orgId)).orderBy(balanceTransactions.stripeBalanceTransactionId))
      .map(({ legacyId: _l, createdAt: _c, updatedAt: _u, orgId: _o, ...r }) => r),
    balance: await cachedBalance(t.db, orgId),
  });
  const announced = async (orgId: string) => (await t.db.select().from(outbox).where(and(eq(outbox.orgId, orgId), like(outbox.topic, "payouts/%"))).orderBy(asc(outbox.id)))
    .map((r) => { const p = r.payload as { stripe_payout_id: string; status: string }; return `${r.topic} ${p.stripe_payout_id} ${p.status}`; });
  const state = async (orgId: string) => (await t.db.select().from(financeState).where(eq(financeState.orgId, orgId)))[0];
  const backdate = (orgId: string, minutes: number) => t.db.update(financeState).set({ syncedAt: new Date(Date.now() - minutes * 60_000) }).where(eq(financeState.orgId, orgId));

  test("a sync copies the balance, the payouts and each payout's transactions; a second sync changes nothing and announces nothing", async () => {
    const { orgId } = await shop();
    const fake = account();
    assert.equal(await syncFinance(t.db, orgId, fake), "synced");
    const first = await snapshot(orgId);
    assert.deepEqual(first.payouts.map((p) => [p.stripePayoutId, p.status, p.amountMinor]), [["po_moving", "in_transit", 970n], ["po_paid", "paid", 470n]]);
    assert.deepEqual(first.transactions.map((r) => [r.stripeBalanceTransactionId, r.type, r.stripePayoutId]),
      [["txn_c1", "CHARGE", "po_paid"], ["txn_c2", "CHARGE", "po_moving"], ["txn_c3", "CHARGE", null], ["txn_r1", "REFUND", "po_paid"]]);
    assert.deepEqual(first.balance, { available: [{ currency: "CAD", amountMinor: 1250n }], pending: [{ currency: "CAD", amountMinor: 970n }] });
    assert.deepEqual((await announced(orgId)).sort(), ["payouts/create po_moving in_transit", "payouts/create po_paid paid"]);

    assert.equal(await syncFinance(t.db, orgId, fake), "synced");
    assert.deepEqual(await snapshot(orgId), first);
    assert.equal((await announced(orgId)).length, 2, "nothing is announced twice");
  });

  test("a sync that fails part way keeps what it stored, records why, and the next run finishes it, announcing each payout once", async () => {
    const [crashed, clean] = [await shop(), await shop()];
    const healthy = account();
    // Stripe drops the connection after the first transaction of the paid payout's listing.
    const flaky: FinancePort = {
      livemode: false, getBalance: (o) => healthy.getBalance(o), listPayouts: (p, o) => healthy.listPayouts(p, o),
      listBalanceTransactions: (p, o) => p.payout !== "po_paid" ? healthy.listBalanceTransactions(p, o) : (async function* () {
        for await (const x of healthy.listBalanceTransactions(p, o)) { yield x; throw new FinanceError("socket hang up"); }
      })(),
    };
    assert.equal(await syncFinance(t.db, crashed.orgId, flaky), "failed");
    const after1 = await state(crashed.orgId);
    assert.equal(after1.syncedAt, null, "a failed run is not a good sync");
    assert.match(after1.lastError ?? "", /^Stripe: socket hang up/);
    assert.equal(after1.syncLeaseUntil, null, "the failed run let go of its lease");

    assert.equal(await syncFinance(t.db, crashed.orgId, healthy), "synced");
    assert.equal(await syncFinance(t.db, clean.orgId, new FakeFinance({ balance: healthy.balance, payouts: healthy.payouts, transactions: healthy.transactions })), "synced");
    assert.deepEqual(await snapshot(crashed.orgId), await snapshot(clean.orgId), "the rerun converges on what one clean run stores");
    assert.deepEqual((await announced(crashed.orgId)).sort(), (await announced(clean.orgId)).sort());
    assert.equal((await state(crashed.orgId)).lastError, null);
  });

  test("a payout that changes status is announced once with payouts/update and its transactions are listed again; a late earlier status changes nothing", async () => {
    const { orgId } = await shop();
    const fake = account();
    await syncFinance(t.db, orgId, fake);
    fake.payouts[1].status = "paid";
    fake.transactions.push(txn("txn_late", { created: ago(1.5), payout: "po_moving" }));
    await syncFinance(t.db, orgId, fake);
    await syncFinance(t.db, orgId, fake);
    assert.deepEqual((await announced(orgId)).filter((e) => e.startsWith("payouts/update")), ["payouts/update po_moving paid"]);
    const [moved] = await t.db.select().from(balanceTransactions).where(and(eq(balanceTransactions.orgId, orgId), eq(balanceTransactions.stripeBalanceTransactionId, "txn_late")));
    assert.equal(moved.stripePayoutId, "po_moving", "the changed payout was listed again");

    const late = await withTx(t.db, (tx) => upsertPayout(tx, orgId, payout("po_moving", { status: "in_transit", amountMinor: 970n, created: ago(1), arrivalDate: ago(-1) }), new Date()));
    assert.equal(late, "unchanged");
    const [row] = await t.db.select().from(payouts).where(and(eq(payouts.orgId, orgId), eq(payouts.stripePayoutId, "po_moving")));
    assert.equal(row.status, "paid");
    assert.equal((await announced(orgId)).length, 3);
  });

  test("payout.* webhooks store the payout and announce it; a redelivery and a later sync announce nothing more", async () => {
    const { orgId } = await shop();
    const app = testApp(t.db, fakeDeps(new FakeStripe()));
    // Read the clock once: every delivery and the expected payload name the same second.
    const arrival = Math.floor(ago(-1).getTime() / 1000);
    const created = Math.floor(ago(1).getTime() / 1000);
    const raw = (status: string) => ({
      id: "po_hook", object: "payout", amount: 2500, currency: "cad", status, arrival_date: arrival, created,
      automatic: true, livemode: false, metadata: {}, type: "bank_account",
    });
    const receipt = async (res: Response) => { assert.equal(res.status, 200); return ((await res.json()) as { receipt: string }).receipt; };
    assert.equal(await receipt(await deliver(app, orgId, stripeEvent("payout.created", raw("pending")))), "processed");
    assert.equal(await receipt(await deliver(app, orgId, stripeEvent("payout.updated", raw("in_transit")))), "processed");
    const paid = stripeEvent("payout.paid", raw("paid"));
    assert.equal(await receipt(await deliver(app, orgId, paid)), "processed");
    assert.equal(await receipt(await deliver(app, orgId, paid)), "duplicate");
    assert.deepEqual(await announced(orgId), ["payouts/create po_hook scheduled", "payouts/update po_hook in_transit", "payouts/update po_hook paid"]);

    const [event] = await t.db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "payouts/create")));
    const [row] = await t.db.select().from(payouts).where(and(eq(payouts.orgId, orgId), eq(payouts.stripePayoutId, "po_hook")));
    assert.deepEqual(event.payload, {
      id: Number(row.legacyId), admin_graphql_api_id: `gid://shopify/ShopifyPaymentsPayout/${row.legacyId}`, stripe_payout_id: "po_hook", status: "scheduled",
      date: new Date(arrival * 1000).toISOString().slice(0, 10), currency: "CAD", amount: "25.0", issued_at: new Date(created * 1000).toISOString(),
    });

    const fake = new FakeFinance({ payouts: [payout("po_hook", { amountMinor: 2500n, arrivalDate: row.arrivalDate, created: row.stripeCreatedAt })] });
    await syncFinance(t.db, orgId, fake);
    assert.equal((await announced(orgId)).length, 3, "the sync saw the same payout and said nothing");
  });

  test("a payout.* webhook of a connected Stripe account is ignored: no payout is stored or announced", async () => {
    const { orgId } = await shop();
    const app = testApp(t.db, fakeDeps(new FakeStripe()));
    const object = { id: "po_foreign_connect", object: "payout", amount: 50000, currency: "usd", status: "paid", arrival_date: 1_700_000_000, created: 1_699_900_000, automatic: true, livemode: false, metadata: {}, type: "bank_account" };
    const event = { ...stripeEvent("payout.paid", object), account: "acct_foreign_connect_999" } as StripeEvent;
    const res = await deliver(app, orgId, event);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { receipt: string }).receipt, "ignored");
    assert.deepEqual(await t.db.select().from(payouts).where(eq(payouts.orgId, orgId)), []);
    assert.deepEqual(await announced(orgId), []);
  });

  test("transactions link to their orders by payment intent, charge, refund and dispute; one that arrives before its order links once the order exists", async () => {
    const s = await shop();
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const paidOrder = async (shopOf: Shop, pi: string) => {
      const c = await beginCheckout(app, shopOf, stripe, [{ variant: shopOf.B, quantity: 1 }]);
      const res = await deliver(app, shopOf.orgId, stripeEvent("checkout.session.completed",
        sessionObject({ checkoutId: c.checkout.id, orgId: shopOf.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi })));
      assert.equal(res.status, 200);
      return (await t.db.select().from(orders).where(and(eq(orders.orgId, shopOf.orgId), eq(orders.stripePaymentIntentId, pi))))[0];
    };
    const order = await paidOrder(s, "pi_link_1");
    assert.equal((await deliver(app, s.orgId, stripeEvent("charge.succeeded", { ...chargeObject({ id: "ch_link_1", paymentIntent: "pi_link_1", amountRefunded: 0, orgId: s.orgId }) }))).status, 200);
    assert.equal((await deliver(app, s.orgId, stripeEvent("charge.refunded", chargeObject({
      id: "ch_link_1", paymentIntent: "pi_link_1", amountRefunded: 500, orgId: s.orgId, refunds: [{ id: "re_link_1", amount: 500, status: "succeeded", created: 1_800_000_000 }],
    })))).status, 200);
    assert.equal((await deliver(app, s.orgId, stripeEvent("charge.dispute.created", {
      id: "dp_link_1", object: "dispute", amount: 1500, currency: "cad", charge: "ch_link_1", payment_intent: "pi_link_1", reason: "fraudulent", status: "needs_response", created: 1_800_000_000,
    }))).status, 200);

    // Each transaction carries only the one id it is linked by.
    const fake = new FakeFinance({ transactions: [
      txn("txn_by_pi", { paymentIntentId: "pi_link_1" }),
      txn("txn_by_charge", { chargeId: "ch_link_1" }),
      txn("txn_by_refund", { type: "refund", reportingCategory: "refund", amountMinor: -500n, refundId: "re_link_1" }),
      txn("txn_by_dispute", { type: "adjustment", reportingCategory: "dispute", amountMinor: -1500n, disputeId: "dp_link_1" }),
      txn("txn_early", { paymentIntentId: "pi_link_2" }),
      txn("txn_fee", { type: "stripe_fee", reportingCategory: "fee", amountMinor: -100n }),
    ] });
    await syncFinance(t.db, s.orgId, fake);
    const links = async () => Object.fromEntries((await t.db.select().from(balanceTransactions).where(eq(balanceTransactions.orgId, s.orgId))).map((r) => [r.stripeBalanceTransactionId, r.orderId]));
    assert.deepEqual(await links(), { txn_by_pi: order.id, txn_by_charge: order.id, txn_by_refund: order.id, txn_by_dispute: order.id, txn_early: null, txn_fee: null });

    const later = await paidOrder(s, "pi_link_2");
    await syncFinance(t.db, s.orgId, fake);
    assert.equal((await links()).txn_early, later.id, "the next sync linked it");
  });

  test("a read syncs only when the cache is older than five minutes; while Stripe is down it answers stale from the cache and does not hammer Stripe", async () => {
    const { orgId } = await shop();
    const fake = account();
    const first = await ensureFresh(t.db, orgId, fake);
    assert.deepEqual([first.configured, first.stale, first.lastError], [true, false, null]);
    const calls = fake.calls.length;
    assert.ok(calls > 0);

    const fresh = await ensureFresh(t.db, orgId, fake);
    assert.equal(fake.calls.length, calls, "a fresh cache asks Stripe nothing");
    assert.equal(fresh.stale, false);

    await backdate(orgId, 4);
    await ensureFresh(t.db, orgId, fake);
    assert.equal(fake.calls.length, calls, "four minutes old is still fresh");

    await backdate(orgId, 6);
    const kept = await snapshot(orgId);
    const syncedAt = (await state(orgId)).syncedAt;
    fake.fail = true;
    fake.balance = { available: [{ amountMinor: 1n, currency: "CAD" }], pending: [] };
    const down = await ensureFresh(t.db, orgId, fake);
    assert.equal(down.stale, true);
    assert.match(down.lastError ?? "", /^Stripe: /);
    assert.deepEqual(down.syncedAt, syncedAt, "the time of the last good sync is kept");
    assert.deepEqual(await snapshot(orgId), kept, "the cache is served as it was");
    const failedCalls = fake.calls.length;
    assert.equal((await ensureFresh(t.db, orgId, fake)).stale, true);
    assert.equal(fake.calls.length, failedCalls, "within a minute of a failure Stripe is not asked again");

    fake.fail = false;
    await t.db.update(financeState).set({ attemptedAt: new Date(Date.now() - 2 * 60_000) }).where(eq(financeState.orgId, orgId));
    const back = await ensureFresh(t.db, orgId, fake);
    assert.deepEqual([back.stale, back.lastError], [false, null]);
    assert.deepEqual((await cachedBalance(t.db, orgId)).available, [{ currency: "CAD", amountMinor: 1n }]);
  });

  test("one sync at a time per shop: reads at once ask Stripe once, a live lease is respected, and a lease left by a crashed run expires", async () => {
    const { orgId } = await shop();
    const fake = account();
    const slow: FinancePort = { ...fake, livemode: false, getBalance: async (o) => { await new Promise((r) => setTimeout(r, 150)); return fake.getBalance(o); },
      listPayouts: (p, o) => fake.listPayouts(p, o), listBalanceTransactions: (p, o) => fake.listBalanceTransactions(p, o) };
    await Promise.all([ensureFresh(t.db, orgId, slow), ensureFresh(t.db, orgId, slow), ensureFresh(t.db, orgId, slow)]);
    assert.equal(fake.calls.filter((c) => c === "getBalance").length, 1);

    await backdate(orgId, 10);
    await t.db.update(financeState).set({ syncLeaseUntil: new Date(Date.now() + 60_000) }).where(eq(financeState.orgId, orgId));
    const busy = await ensureFresh(t.db, orgId, fake);
    assert.equal(busy.stale, true);
    assert.equal(fake.calls.filter((c) => c === "getBalance").length, 1, "another run holds the lease");

    await t.db.update(financeState).set({ syncLeaseUntil: new Date(Date.now() - 1_000) }).where(eq(financeState.orgId, orgId));
    assert.equal((await ensureFresh(t.db, orgId, fake)).stale, false, "a lease past its time is stale");
    assert.equal(fake.calls.filter((c) => c === "getBalance").length, 2);
  });

  test("each shop's cache is its own: the same Stripe ids in two shops are two rows, and one shop's sync never touches the other's", async () => {
    const [a, b] = [await shop(), await shop()];
    await syncFinance(t.db, a.orgId, account());
    const bFake = new FakeFinance({ payouts: [payout("po_paid", { amountMinor: 99n })], transactions: [txn("txn_c1", { amountMinor: 99n, payout: "po_paid" })] });
    await syncFinance(t.db, b.orgId, bFake);
    const [sa, sb] = [await snapshot(a.orgId), await snapshot(b.orgId)];
    assert.equal(sa.payouts.length, 2);
    assert.deepEqual(sb.payouts.map((p) => [p.stripePayoutId, p.amountMinor]), [["po_paid", 99n]]);
    assert.deepEqual(sb.transactions.map((r) => [r.stripeBalanceTransactionId, r.amountMinor]), [["txn_c1", 99n]]);
    assert.equal(sa.transactions.find((r) => r.stripeBalanceTransactionId === "txn_c1")?.amountMinor, 1000n);
    assert.deepEqual(await announced(b.orgId), ["payouts/create po_paid paid"]);
  });

  test("without a Stripe key there is nothing to sync and nothing cached", async () => {
    const { orgId } = await shop();
    assert.deepEqual(await ensureFresh(t.db, orgId, undefined), { configured: false, stale: false, syncedAt: null, lastError: null });
    assert.equal(await state(orgId), undefined);
  });
});
