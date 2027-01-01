// The Finance admin routes (docs/finance.md) through the real app: who may read them, the Shopify shapes they answer with, their filters, pages and CSV
// exports, and what a shop without a Stripe key sees. Stripe is FakeFinance; the order and its dispute are made through the real checkout webhooks.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { adminDepsFromEnv, adminRoutes } from "../admin/routes.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { disputes, financeState, fraudAccounts, fraudEvaluations, fraudOperations, fulfillments, orders, payouts, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { parseCsv } from "../importer/csv.ts";
import { setLogSink } from "../ops/log.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { FakeFinance } from "./fake.ts";
import type { FakeTransaction } from "./fake.ts";
import { stripeDisputeStatusesOf } from "./mapping.ts";
import type { FinancePort } from "./port.ts";

type Json = any;
const TOKEN = "finance-routes-shared-admin-token";
const DAY = 86_400_000;
const NOW = Date.now();
const at = (days: number) => new Date(Math.floor((NOW - days * DAY) / 1000) * 1000);
const isoOf = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const txn = (id: string, o: Partial<FakeTransaction>): FakeTransaction => ({
  id, type: "charge", reportingCategory: "charge", amountMinor: 0n, feeMinor: 0n, netMinor: 0n, currency: "CAD", status: "available", created: at(4), availableOn: at(3),
  source: null, chargeId: null, paymentIntentId: null, refundId: null, disputeId: null, livemode: false, ...o,
});

describe("finance admin routes", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  let shop: Shop;
  let other: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let keys: Record<"owner" | "staff" | "agent" | "otherOwner", { id: string; key: string }>;
  let order: typeof orders.$inferSelect;
  const PAID_ARRIVAL = at(3);
  const NEXT_ARRIVAL = at(-2);

  const stripe = new FakeStripe();
  const fake = new FakeFinance({
    balance: { available: [{ amountMinor: 12_345n, currency: "CAD" }], pending: [{ amountMinor: 2_397n, currency: "CAD" }] },
    payouts: [
      { id: "po_r_paid", status: "paid", amountMinor: 3_839n, currency: "CAD", arrivalDate: PAID_ARRIVAL, created: at(4), automatic: true, livemode: false },
      { id: "po_r_next", status: "in_transit", amountMinor: 0n, currency: "CAD", arrivalDate: NEXT_ARRIVAL, created: at(0.5), automatic: true, livemode: false },
    ],
    transactions: [
      { ...txn("txn_r_charge", { amountMinor: 4_500n, feeMinor: 161n, netMinor: 4_339n, created: at(5), availableOn: at(4), source: { id: "ch_r_1", kind: "charge" }, chargeId: "ch_r_1", paymentIntentId: "pi_r_1" }), payout: "po_r_paid" },
      { ...txn("txn_r_refund", { type: "refund", reportingCategory: "refund", amountMinor: -500n, netMinor: -500n, source: { id: "re_r_1", kind: "refund" }, chargeId: "ch_r_1", paymentIntentId: "pi_r_1", refundId: "re_r_1" }), payout: "po_r_paid" },
      txn("txn_r_dispute", { type: "adjustment", reportingCategory: "dispute", amountMinor: -1_500n, feeMinor: 1_500n, netMinor: -3_000n, created: at(1), availableOn: at(1), source: { id: "dp_r_1", kind: "dispute" }, disputeId: "dp_r_1" }),
      txn("txn_r_pending", { amountMinor: 2_500n, feeMinor: 103n, netMinor: 2_397n, status: "pending", created: at(0.2), availableOn: at(-2) }),
    ],
  });

  const call = async (key: string, path: string, root = `/admin/v1/orgs/${shop.orgId}`, on = app) => {
    const res = await on.request(`${root}${path}`, { headers: { authorization: `Bearer ${key}` } });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() as Json };
  };
  const grant = async (keyId: string, scope: string, by = keys.owner.key) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}/keys/${keyId}/scopes`, { method: "POST", headers: { authorization: `Bearer ${by}`, "content-type": "application/json" }, body: JSON.stringify({ scope }) });
    return res.status;
  };

  const placeOrder = async (target: Shop, paymentIntent: string) => {
    const c = await beginCheckout(app, target, stripe, [{ variant: target.B, quantity: 1 }]);
    const placed = await deliver(app, target.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: c.checkout.id, orgId: target.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent })));
    assert.equal(placed.status, 200);
    const [placedOrder] = await t.db.select().from(orders).where(and(eq(orders.orgId, target.orgId), eq(orders.stripePaymentIntentId, paymentIntent)));
    return placedOrder;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("fin1routes");
    shop = await seedShop(t.db, { stockA: 3 });
    other = await seedShop(t.db, { stockA: 3 });
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: { ...adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }), finance: fake },
      outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ledger bot", onBehalfOf: staff.id });
    const otherOwner = await createKey(t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Oscar" });
    keys = { owner, staff, agent, otherOwner };

    order = await placeOrder(shop, "pi_r_1");
    const disputed = await deliver(app as never, shop.orgId, stripeEvent("charge.dispute.created", {
      id: "dp_r_1", object: "dispute", amount: 1500, currency: "cad", charge: "ch_r_1", payment_intent: "pi_r_1", reason: "fraudulent", status: "needs_response",
      created: Math.floor(at(1).getTime() / 1000), evidence_details: { due_by: Math.floor(at(-6).getTime() / 1000), has_evidence: false, submission_count: 0 },
    }));
    assert.equal(disputed.status, 200);
  });
  after(async () => { await t.drop(); restoreLog(); });

  const PATHS = ["/finance/summary", "/finance/payouts", "/finance/payouts/export.csv", "/finance/payouts/po_r_paid", "/finance/payouts/po_r_paid/transactions.csv",
    "/finance/transactions", "/finance/disputes", "/finance/disputes/dp_r_1"];

  test("staff and agents without the finance scope get 403 in Shopify's userErrors shape on every finance route; the owner and the shared token get 200", async () => {
    for (const path of PATHS) {
      for (const key of [keys.staff.key, keys.agent.key]) {
        const refused = await call(key, path);
        assert.equal(refused.status, 403, path);
        assert.deepEqual(refused.json.userErrors.map((e: Json) => [e.field, e.code]), [[null, "ACCESS_DENIED"]], path);
      }
      assert.equal((await call(keys.owner.key, path)).status, 200, path);
      assert.equal((await call(TOKEN, path)).status, 200, path);
    }
    assert.equal((await call(keys.otherOwner.key, "/finance/summary")).status, 401, "another shop's owner is not this shop's");
  });

  test("an owner grants finance to a staff key and an agent key, which then read the routes; owners, customer_pii on people, and non-owners asking are refused", async () => {
    assert.equal(await grant(keys.staff.id, "finance", keys.staff.key), 403, "only an owner grants");
    assert.equal(await grant(keys.owner.id, "finance"), 400, "an owner already sees the finances");
    assert.equal(await grant(keys.staff.id, "customer_pii"), 400, "customer_pii stays agent-only");
    assert.equal((await call(keys.staff.key, "/finance/summary")).status, 403);

    assert.equal(await grant(keys.staff.id, "finance"), 200);
    assert.equal(await grant(keys.agent.id, "finance"), 200);
    assert.equal((await call(keys.staff.key, "/finance/payouts")).status, 200);
    assert.equal((await call(keys.agent.key, "/finance/transactions")).status, 200);
    const me = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${keys.staff.key}` } });
    assert.deepEqual(((await me.json()) as Json).scopes, ["finance"], "the admin can show Finance to this staff key");
    const ownerMe = await app.request("/admin/v1/me", { headers: { authorization: `Bearer ${keys.owner.key}` } });
    assert.deepEqual(((await ownerMe.json()) as Json).scopes, []);
  });

  test("the summary: balance, pending balance, next and recent payouts, the period's totals per currency, and dispute counts", async () => {
    const s = (await call(keys.owner.key, "/finance/summary")).json;
    assert.deepEqual([s.configured, s.stale, s.lastError, typeof s.syncedAt], [true, false, null, "string"]);
    assert.deepEqual(s.balance, [{ amount: "123.45", currencyCode: "CAD" }]);
    assert.deepEqual(s.pendingBalance, [{ amount: "23.97", currencyCode: "CAD" }]);
    assert.equal(s.nextPayout.stripePayoutId, "po_r_next");
    assert.equal(s.nextPayout.status, "IN_TRANSIT");
    assert.deepEqual(s.recentPayouts.map((p: Json) => p.stripePayoutId), ["po_r_next", "po_r_paid"]);
    // Charges 45.00 + 25.00, a refund of 5.00, a dispute of 15.00 with its 15.00 fee; fees 1.61 + 1.03 + 15.00.
    assert.deepEqual(s.totals, [{
      currencyCode: "CAD", charges: { amount: "70.0", currencyCode: "CAD" }, refunds: { amount: "-5.0", currencyCode: "CAD" }, fees: { amount: "17.64", currencyCode: "CAD" },
      disputes: { amount: "-15.0", currencyCode: "CAD" }, net: { amount: "32.36", currencyCode: "CAD" },
    }]);
    assert.deepEqual(s.disputes, { open: 1, total: 1 });
    const empty = (await call(keys.owner.key, `/finance/summary?from=${isoOf(at(-10)).slice(0, 10)}`)).json;
    assert.deepEqual(empty.totals, []);
    assert.equal(empty.disputes.total, 0);
    assert.equal(empty.disputes.open, 1, "open disputes are counted whatever the period");
  });

  test("payouts: ShopifyPaymentsPayout shape, newest payout date first, status filter, pages", async () => {
    const [legacy] = await t.db.select({ id: payouts.legacyId }).from(payouts).where(and(eq(payouts.orgId, shop.orgId), eq(payouts.stripePayoutId, "po_r_paid")));
    const list = (await call(keys.owner.key, "/finance/payouts")).json;
    assert.deepEqual(list.payouts.map((p: Json) => p.stripePayoutId), ["po_r_next", "po_r_paid"]);
    assert.equal(list.nextCursor, null);
    const m = (amount: string) => ({ amount, currencyCode: "CAD" });
    assert.deepEqual(list.payouts[1], {
      id: `gid://shopify/ShopifyPaymentsPayout/${legacy.id}`, stripePayoutId: "po_r_paid", issuedAt: isoOf(at(4)), arrivalDate: isoOf(PAID_ARRIVAL), status: "PAID",
      transactionType: "DEPOSIT", net: m("38.39"),
      summary: { chargesGross: m("45.0"), chargesFee: m("1.61"), refundsGross: m("-5.0"), refundsFee: m("0.0"), adjustmentsGross: m("0.0"), adjustmentsFee: m("0.0") },
    });
    assert.deepEqual((await call(keys.owner.key, "/finance/payouts?status=PAID")).json.payouts.map((p: Json) => p.stripePayoutId), ["po_r_paid"]);
    const bad = await call(keys.owner.key, "/finance/payouts?status=LOST");
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.userErrors[0].field, ["status"]);

    const first = (await call(keys.owner.key, "/finance/payouts?limit=1")).json;
    assert.deepEqual(first.payouts.map((p: Json) => p.stripePayoutId), ["po_r_next"]);
    const second = (await call(keys.owner.key, `/finance/payouts?limit=1&cursor=${first.nextCursor}`)).json;
    assert.deepEqual(second.payouts.map((p: Json) => p.stripePayoutId), ["po_r_paid"]);
    assert.equal(second.nextCursor, null);
  });

  test("a payout by its number, gid or Stripe id, with its transactions linked to their order and payout; an unknown payout is 404", async () => {
    const byStripe = (await call(keys.owner.key, "/finance/payouts/po_r_paid")).json;
    const number = byStripe.payout.id.split("/").at(-1);
    assert.deepEqual((await call(keys.owner.key, `/finance/payouts/${number}`)).json, byStripe);
    assert.deepEqual((await call(keys.owner.key, `/finance/payouts/${encodeURIComponent(byStripe.payout.id)}`)).json, byStripe);
    assert.deepEqual(byStripe.transactions.map((x: Json) => [x.stripeBalanceTransactionId, x.type, x.sourceType, x.sourceId]),
      [["txn_r_refund", "REFUND", "REFUND", "re_r_1"], ["txn_r_charge", "CHARGE", "CHARGE", "ch_r_1"]]);
    const charge = byStripe.transactions[1];
    assert.deepEqual(charge.associatedOrder, { id: `gid://shopify/Order/${order.legacyId}`, orderId: order.id, name: `#${order.number}` });
    assert.deepEqual(charge.associatedPayout, { id: byStripe.payout.id, status: "PAID", arrivalDate: isoOf(PAID_ARRIVAL) });
    assert.deepEqual([charge.amount, charge.fee, charge.net, charge.status, charge.test], [{ amount: "45.0", currencyCode: "CAD" }, { amount: "1.61", currencyCode: "CAD" }, { amount: "43.39", currencyCode: "CAD" }, "available", true]);
    const missing = await call(keys.owner.key, "/finance/payouts/po_nope");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.userErrors[0].code, "NOT_FOUND");
  });

  test("transactions: newest first, filtered by type, payout and date; a pending one says so and has no payout yet", async () => {
    const all = (await call(keys.owner.key, "/finance/transactions")).json;
    assert.deepEqual(all.transactions.map((x: Json) => x.stripeBalanceTransactionId), ["txn_r_pending", "txn_r_dispute", "txn_r_refund", "txn_r_charge"]);
    const pending = all.transactions[0];
    assert.deepEqual([pending.status, pending.associatedPayout, pending.associatedOrder, pending.availableOn], ["pending", null, null, isoOf(at(-2))]);
    const dispute = all.transactions[1];
    assert.deepEqual([dispute.type, dispute.associatedOrder?.orderId], ["DISPUTE_WITHDRAWAL", order.id], "linked through the dispute");
    assert.deepEqual((await call(keys.owner.key, "/finance/transactions?type=REFUND")).json.transactions.map((x: Json) => x.stripeBalanceTransactionId), ["txn_r_refund"]);
    assert.deepEqual((await call(keys.owner.key, "/finance/transactions?payoutId=po_r_paid")).json.transactions.length, 2);
    assert.deepEqual((await call(keys.owner.key, "/finance/transactions?payoutId=po_unknown")).json.transactions, []);
    assert.deepEqual((await call(keys.owner.key, "/finance/transactions?payoutId=none")).json.transactions.map((x: Json) => x.stripeBalanceTransactionId),
      ["txn_r_pending", "txn_r_dispute"], "payoutId=none: the transactions in no payout yet");
    const firstPending = (await call(keys.owner.key, "/finance/transactions?payoutId=none&limit=1")).json;
    assert.deepEqual((await call(keys.owner.key, `/finance/transactions?payoutId=none&limit=1&cursor=${firstPending.nextCursor}`)).json.transactions.map((x: Json) => x.stripeBalanceTransactionId),
      ["txn_r_dispute"], "and its pages stay inside the filter");
    assert.deepEqual((await call(keys.owner.key, `/finance/transactions?from=${encodeURIComponent(isoOf(at(2)))}`)).json.transactions.length, 2);
    assert.equal((await call(keys.owner.key, "/finance/transactions?type=TIP")).status, 400);
    assert.equal((await call(keys.owner.key, "/finance/transactions?from=yesterday")).status, 400);
  });

  test("disputes: ShopifyPaymentsDispute shape with the order and Stripe's dashboard link, by number, gid or Stripe id, and the status filter", async () => {
    const list = (await call(keys.owner.key, "/finance/disputes")).json;
    assert.equal(list.disputes.length, 1);
    const d = list.disputes[0];
    assert.match(d.id, /^gid:\/\/shopify\/ShopifyPaymentsDispute\/\d+$/);
    assert.deepEqual({ ...d, id: undefined }, {
      paymentProvider: "stripe", providerDisputeId: "dp_r_1", providerDashboardUrl: "https://dashboard.stripe.com/test/disputes/dp_r_1",
      canSubmitEvidence: false, evidenceSubmissionCount: 0, fraudGuarantee: null,
      id: undefined, stripeDisputeId: "dp_r_1", amount: { amount: "15.0", currencyCode: "CAD" }, type: "CHARGEBACK", status: "NEEDS_RESPONSE",
      reasonDetails: { reason: "fraudulent", networkReasonCode: null }, evidenceDueBy: isoOf(at(-6)), evidenceSentOn: null, finalizedOn: null, initiatedAt: isoOf(at(1)),
      order: { id: `gid://shopify/Order/${order.legacyId}`, orderId: order.id, name: `#${order.number}` }, stripeDashboardUrl: "https://dashboard.stripe.com/test/disputes/dp_r_1",
    });
    for (const ref of ["dp_r_1", d.id.split("/").at(-1), encodeURIComponent(d.id)]) assert.deepEqual((await call(keys.owner.key, `/finance/disputes/${ref}`)).json, { dispute: { ...d, suggestedFulfillment: null } });
    assert.deepEqual((await call(keys.owner.key, "/finance/disputes?status=WON")).json.disputes, []);
    assert.equal((await call(keys.owner.key, "/finance/disputes?status=NEEDS_RESPONSE")).json.disputes.length, 1);
    assert.equal((await call(keys.owner.key, "/finance/disputes/dp_nope")).status, 404);
  });

  test("CSV exports in Shopify's columns: the payouts, and one payout's transactions", async () => {
    const res = await call(keys.owner.key, "/finance/payouts/export.csv");
    assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="payouts.csv"/);
    assert.deepEqual(parseCsv(res.text), [
      ["Payout Date", "Status", "Charges", "Refunds", "Adjustments", "Fees", "Total", "Currency"],
      [NEXT_ARRIVAL.toISOString().slice(0, 10), "in_transit", "0.0", "0.0", "0.0", "0.0", "0.0", "CAD"],
      [PAID_ARRIVAL.toISOString().slice(0, 10), "paid", "45.0", "-5.0", "0.0", "1.61", "38.39", "CAD"],
    ]);
    assert.equal(parseCsv((await call(keys.owner.key, "/finance/payouts/export.csv?status=PAID")).text).length, 2);

    const detail = (await call(keys.owner.key, "/finance/payouts/po_r_paid")).json;
    const number = detail.payout.id.split("/").at(-1);
    const txns = await call(keys.owner.key, "/finance/payouts/po_r_paid/transactions.csv");
    assert.match(txns.headers.get("content-disposition") ?? "", new RegExp(`filename="payout-${number}-transactions.csv"`));
    assert.deepEqual(parseCsv(txns.text), [
      ["Transaction Date", "Type", "Order", "Payout Status", "Payout Date", "Payout ID", "Available On", "Amount", "Fee", "Net", "Currency"],
      [isoOf(at(4)), "refund", `#${order.number}`, "paid", PAID_ARRIVAL.toISOString().slice(0, 10), number, at(3).toISOString().slice(0, 10), "-5.0", "0.0", "-5.0", "CAD"],
      [isoOf(at(5)), "charge", `#${order.number}`, "paid", PAID_ARRIVAL.toISOString().slice(0, 10), number, at(4).toISOString().slice(0, 10), "45.0", "1.61", "43.39", "CAD"],
    ]);
  });

  test("when Stripe is down the routes answer from the cache with stale: true and the error", async () => {
    await t.db.update(financeState).set({ syncedAt: new Date(NOW - 10 * 60_000) }).where(eq(financeState.orgId, shop.orgId));
    fake.fail = true;
    try {
      const s = (await call(keys.owner.key, "/finance/summary")).json;
      assert.equal(s.stale, true);
      assert.match(s.lastError, /^Stripe: /);
      assert.deepEqual(s.balance, [{ amount: "123.45", currencyCode: "CAD" }]);
      const list = (await call(keys.owner.key, "/finance/payouts")).json;
      assert.deepEqual([list.stale, list.payouts.length], [true, 2]);
    } finally {
      fake.fail = false;
      await t.db.update(financeState).set({ attemptedAt: null, lastError: null }).where(eq(financeState.orgId, shop.orgId));
    }
  });

  test("a process bound to one shop's payment credentials (as createShopApp binds each shop) serves that shop's finances and refuses another's", async () => {
    const bound = (paymentsShop: string) => adminRoutes(t.db, { finance: fake, paymentsShop });
    assert.equal((await call(keys.owner.key, "/finance/summary", undefined, bound(shop.orgId) as never)).status, 200);
    const refused = await call(keys.owner.key, "/finance/summary", undefined, bound(other.orgId) as never);
    assert.deepEqual([refused.status, refused.json.code], [503, "PAYMENTS_SHOP_MISMATCH"]);
  });

  test("a shop without a Stripe key answers configured: false with empty lists; another shop never sees this one's cache", async () => {
    const empty = new FakeFinance();
    const make = (finance?: FinancePort) => createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: { ...adminDepsFromEnv({}), ...(finance ? { finance } : {}) }, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
    const bare = await make();
    const s = (await call(keys.owner.key, "/finance/summary", undefined, bare)).json;
    assert.deepEqual([s.configured, s.stale, s.balance, s.pendingBalance, s.nextPayout, s.recentPayouts, s.totals], [false, false, [], [], null, [], []]);
    assert.deepEqual((await call(keys.owner.key, "/finance/payouts", undefined, bare)).json.payouts, []);
    assert.deepEqual((await call(keys.owner.key, "/finance/transactions", undefined, bare)).json.transactions, []);
    assert.equal((await call(keys.owner.key, "/finance/payouts/po_r_paid", undefined, bare)).status, 404);
    assert.equal((await call(keys.owner.key, "/finance/payouts/export.csv", undefined, bare)).text.trim(), "Payout Date,Status,Charges,Refunds,Adjustments,Fees,Total,Currency");

    const otherApp = await make(empty);
    const root = `/admin/v1/orgs/${other.orgId}`;
    assert.deepEqual((await call(keys.otherOwner.key, "/finance/payouts", root, otherApp)).json.payouts, []);
    assert.deepEqual((await call(keys.otherOwner.key, "/finance/transactions", root, otherApp)).json.transactions, []);
    assert.deepEqual((await call(keys.otherOwner.key, "/finance/disputes", root, otherApp)).json.disputes, []);
    assert.equal((await call(keys.otherOwner.key, "/finance/payouts/po_r_paid", root, otherApp)).status, 404);
  });

  test("V-W4-DSP1 filters, counts and resolves provider disputes without Stripe credentials", async () => {
    assert.deepEqual(stripeDisputeStatusesOf("NEEDS_RESPONSE"), ["warning_needs_response", "needs_response", "open"]);
    assert.deepEqual(stripeDisputeStatusesOf("ACCEPTED"), ["closed"]);
    assert.deepEqual(stripeDisputeStatusesOf("WON"), ["won", "warning_closed"]);
    assert.deepEqual(stripeDisputeStatusesOf("LOST"), ["lost"]);
    const { db } = t;
    const { orgId } = shop;
    const bare = await createApp(db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
    const get = (path: string) => call(keys.owner.key, `/finance/disputes${path}`, undefined, bare);
    const stripe = (await get("/dp_r_1")).json.dispute;
    const collision = stripe.id.split("/").at(-1);
    const base = { orgId, orderId: order.id, kind: "chargeback", amountMinor: 100n, currency: "CAD", reason: "fraudulent", openedAt: at(2) } as const;
    await db.insert(disputes).values([
      { ...base, id: randomUUIDv7(), stripeDisputeId: "du_closed", status: "warning_closed", outcome: "closed", closedAt: at(1) },
      { ...base, id: randomUUIDv7(), stripeDisputeId: "dp_review", status: "under_review" },
    ]);
    const adyen = "8826123456789012";
    const overflow = "9223372036854775808";
    const fixtures = [
      ["braintree", "bt-123", "bt-close", "won"],
      ["adyen", adyen, "8826123456789013", "lost"],
      ["nmi", "nmi:123", overflow, "closed"],
    ] as const;
    for (const [paymentProvider, open, closed, outcome] of fixtures) {
      const account = await registerPaymentAccount(db, orgId, { paymentProvider, merchantRef: paymentProvider, live: false });
      const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "default" });
      const route = { ...base, paymentProvider, providerAccountId: account.id, merchantAccountId: merchant.id };
      await db.insert(disputes).values([
        { ...route, id: randomUUIDv7(), providerDisputeId: open, status: "open" },
        { ...route, id: randomUUIDv7(), providerDisputeId: closed, status: "closed", outcome, closedAt: at(1) },
        { ...route, id: randomUUIDv7(), providerDisputeId: paymentProvider === "adyen" ? collision : "shared", status: "lost", outcome: "lost", closedAt: at(1) },
      ]);
      if (paymentProvider === "nmi") {
        await db.insert(disputes).values({ ...route, id: randomUUIDv7(), providerDisputeId: "nmi-win", status: "won", outcome: "won", closedAt: at(1) });
      }
      await db.update(shops).set({ defaultPaymentProvider: paymentProvider, defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
      const detail = (await get(`/${open}`)).json.dispute;
      assert.equal(detail.paymentProvider, paymentProvider);
      assert.equal(detail.status, "NEEDS_RESPONSE");
      assert.equal(detail.providerDashboardUrl, null);
      assert.equal(detail.stripeDashboardUrl, null);
      assert.equal(detail.canSubmitEvidence, false);
      assert.equal(detail.evidenceSentOn, null);
      assert.deepEqual((await get(`/${encodeURIComponent(detail.id)}`)).json.dispute, detail);
    }

    const fraudAccountId = randomUUIDv7();
    const fraudProvider = "signifyd";
    await db.insert(fraudAccounts).values({ orgId, id: fraudAccountId, fraudProvider, accountRef: "signifyd", guaranteeEnabled: true });
    const evaluationId = randomUUIDv7();
    const evaluation = { orgId, orderId: order.id, fraudAccountId, fraudProvider, mode: "pre_auth", state: "submitted", holdUntilDecision: false } as const;
    await db.insert(fraudEvaluations).values([
      { ...evaluation, id: evaluationId, idempotencyKey: "claim", guarantee: "submitted", claimId: "claim-1", createdAt: at(4) },
      { ...evaluation, id: randomUUIDv7(), idempotencyKey: "fallback", guarantee: "approved", createdAt: at(3) },
    ]);
    await db.insert(fraudOperations).values({ orgId, fraudProvider, fraudAccountId, evaluationId, operation: "claim",
      operationKey: `claim:${adyen}`, requestDigest: "digest", state: "confirmed", remoteId: "claim-1" });
    const list = (await get("")).json.disputes;
    assert.equal(list.length, 13);
    assert.equal(new Set(list.map((d: { id: string }) => d.id)).size, list.length);
    for (const d of list) {
      assert.deepEqual(d.fraudGuarantee, d.providerDisputeId === adyen
        ? { provider: "signifyd", guaranteeStatus: "submitted", claimId: "claim-1" }
        : { provider: "signifyd", guaranteeStatus: "approved", claimId: null });
      assert.deepEqual((await get(`/${encodeURIComponent(d.id.replace("shopify", "archway"))}`)).json.dispute, { ...d, suggestedFulfillment: null });
    }
    const expected = {
      NEEDS_RESPONSE: ["dp_r_1", "bt-123", adyen, "nmi:123"], ACCEPTED: [overflow],
      UNDER_REVIEW: ["dp_review"], WON: ["du_closed", "bt-close", "nmi-win"], LOST: ["8826123456789013", collision, "shared", "shared"],
    };
    for (const [status, ids] of Object.entries(expected)) {
      const rows = (await get(`?status=${status}`)).json.disputes;
      assert.deepEqual(rows.map((d: { providerDisputeId: string }) => d.providerDisputeId).sort(), ids.sort());
      assert.ok(rows.every((d: { status: string }) => d.status === status));
    }
    assert.deepEqual((await call(keys.owner.key, "/finance/summary", undefined, bare)).json.disputes, { open: 5, total: 13 });
    for (const ref of [collision, "shared"]) {
      const response = await get(`/${ref}`);
      assert.equal(response.status, 409);
      assert.deepEqual(response.json.userErrors, [{ field: ["disputeId"], code: "AMBIGUOUS_DISPUTE_ID", message: "Ambiguous dispute identifier; pass the dispute GID." }]);
    }
    assert.equal((await get(`/${overflow}`)).json.dispute.status, "ACCEPTED");
    assert.equal((await get(`/${encodeURIComponent(stripe.id)}`)).json.dispute.stripeDisputeId, "dp_r_1");
    for (const ref of [adyen, collision, encodeURIComponent(stripe.id)]) {
      assert.equal((await call(keys.otherOwner.key, `/finance/disputes/${ref}`, `/admin/v1/orgs/${other.orgId}`, bare)).status, 404);
    }
    for (const ref of ["999999999999", "a".repeat(256), encodeURIComponent("gid://shopify/ShopifyPaymentsDispute/" + overflow)]) {
      assert.equal((await get(`/${ref}`)).status, 404);
    }
  });

  test("two disputes share one order guarantee but only the matching dispute receives the claim", async () => {
    const { db } = t;
    const { orgId } = other;
    const { id: orderId } = await placeOrder(other, "pi_two");
    const base = { orgId, orderId, kind: "chargeback", status: "needs_response", amountMinor: 100n, currency: "CAD", reason: "fraudulent" } as const;
    await db.insert(disputes).values([
      { ...base, id: randomUUIDv7(), stripeDisputeId: "dp_a", openedAt: at(1) },
      { ...base, id: randomUUIDv7(), stripeDisputeId: "dp_b", openedAt: at(2) },
    ]);
    const fraudAccountId = randomUUIDv7();
    const evaluationId = randomUUIDv7();
    const fraudProvider = "signifyd";
    await db.insert(fraudAccounts).values({ orgId, id: fraudAccountId, fraudProvider, accountRef: "signifyd", guaranteeEnabled: true });
    await db.insert(fraudEvaluations).values({ orgId, orderId, fraudProvider, fraudAccountId, id: evaluationId, mode: "pre_auth",
      state: "submitted", holdUntilDecision: false, idempotencyKey: "two", guarantee: "submitted", claimId: "claim-a" });
    const shipping = { orgId, orderId, locationId: other.locationId, trackingCompany: "UPS" };
    await db.insert(fulfillments).values([
      { ...shipping, id: randomUUIDv7(), trackingNumber: "tracked", status: "success", createdAt: at(3) },
      { ...shipping, id: randomUUIDv7(), trackingNumber: "cancelled", status: "cancelled", createdAt: at(2) },
    ]);
    const detail = await call(keys.otherOwner.key, "/finance/disputes/dp_a", `/admin/v1/orgs/${orgId}`);
    assert.deepEqual(detail.json.dispute.suggestedFulfillment, {
      shippingCarrier: "UPS", shippingTrackingNumber: "tracked", suggestedShippingDate: at(3).toISOString(),
    });
    const claim = { orgId, fraudProvider, fraudAccountId, evaluationId, operation: "claim", requestDigest: "digest", state: "confirmed" } as const;
    const list = async () => (await call(keys.otherOwner.key, "/finance/disputes", `/admin/v1/orgs/${orgId}`)).json.disputes;
    assert.deepEqual((await list()).map((d: Json) => d.fraudGuarantee.claimId), [null, null]);
    await db.insert(fraudOperations).values({ ...claim, operationKey: "claim:dp_a", remoteId: "claim-a" });
    const rows = await list();
    assert.deepEqual(rows.map((d: Json) => [d.providerDisputeId, d.fraudGuarantee]), [
      ["dp_a", { provider: "signifyd", guaranteeStatus: "submitted", claimId: "claim-a" }],
      ["dp_b", { provider: "signifyd", guaranteeStatus: "submitted", claimId: null }],
    ]);
    await db.insert(fraudOperations).values({ ...claim, operationKey: "claim:dp_b", remoteId: "claim-b" });
    assert.deepEqual((await list()).map((d: Json) => d.fraudGuarantee.claimId), ["claim-a", "claim-b"]);
  });

  test("disputes filter by orderId and orderRef in SQL and finance GET routes share read-only transactions under RLS with zero client overlap", async (ctx) => {
    const otherRoot = `/admin/v1/orgs/${other.orgId}`;
    const secondOrder = await placeOrder(other, "pi_other_filter_2");
    await t.db.insert(disputes).values({
      orgId: other.orgId, id: randomUUIDv7(), orderId: secondOrder.id, stripeDisputeId: "dp_other_order2",
      kind: "chargeback", status: "needs_response", amountMinor: 900n, currency: "CAD", reason: "general", openedAt: at(0.5),
    });

    const byUuid = await call(keys.otherOwner.key, `/finance/disputes?orderId=${secondOrder.id}`, otherRoot);
    assert.equal(byUuid.status, 200);
    assert.deepEqual(byUuid.json.disputes.map((d: Json) => d.stripeDisputeId), ["dp_other_order2"]);

    const byNumber = await call(keys.otherOwner.key, `/finance/disputes?orderRef=${secondOrder.number}`, otherRoot);
    assert.equal(byNumber.status, 200);
    assert.deepEqual(byNumber.json.disputes.map((d: Json) => d.stripeDisputeId), ["dp_other_order2"]);

    const byRefUuid = await call(keys.otherOwner.key, `/finance/disputes?orderRef=${secondOrder.id}`, otherRoot);
    assert.equal(byRefUuid.status, 200);
    assert.deepEqual(byRefUuid.json.disputes.map((d: Json) => d.stripeDisputeId), ["dp_other_order2"]);

    const byStatusAndRef = await call(keys.otherOwner.key, `/finance/disputes?orderRef=${secondOrder.number}&status=WON`, otherRoot);
    assert.equal(byStatusAndRef.status, 200);
    assert.deepEqual(byStatusAndRef.json.disputes, []);

    assert.deepEqual((await call(keys.otherOwner.key, "/finance/disputes?orderRef=999999", otherRoot)).json.disputes, []);
    assert.deepEqual((await call(keys.otherOwner.key, "/finance/disputes?orderRef=not-an-order", otherRoot)).json.disputes, []);
    assert.deepEqual((await call(keys.otherOwner.key, `/finance/disputes?orderId=${order.id}&orderRef=${secondOrder.number}`, otherRoot)).json.disputes, []);

    const badOrderId = await call(keys.otherOwner.key, "/finance/disputes?orderId=not-a-uuid", otherRoot);
    assert.equal(badOrderId.status, 400);
    assert.deepEqual(badOrderId.json.userErrors[0].field, ["orderId"]);

    // Verify zero pg.Client overlap under restricted tenant RLS role on finance GET routes.
    const { admin, app: restricted } = await restrictedTestDatabase(ctx, "fin_ro_tx");
    const rShop = await seedShop(admin.db, { stockA: 1 });
    const rOwner = await createKey(admin.db, { orgId: rShop.orgId, kind: "person", role: "owner", display: "Fin RO" });
    const rApp = adminRoutes(restricted.db, { finance: new FakeFinance() });
    const active = new WeakMap<pg.Client, number>();
    let overlaps = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(query, client: pg.Client, args) {
        const pending = active.get(client) ?? 0;
        if (pending) overlaps++;
        active.set(client, pending + 1);
        const done = () => active.set(client, active.get(client)! - 1);
        const cb = args.at(-1);
        if (typeof cb === "function") args[args.length - 1] = (...v: unknown[]) => { done(); return cb(...v); };
        const res = Reflect.apply(query, client, args);
        if (res instanceof Promise) res.then(done, done);
        return res;
      },
    });
    try {
      for (const path of ["/finance/summary", "/finance/payouts", "/finance/transactions", "/finance/disputes"]) {
        const res = await rApp.request(`/admin/v1/orgs/${rShop.orgId}${path}`, { headers: { authorization: `Bearer ${rOwner.key}` } });
        assert.equal(res.status, 200, path);
      }
      assert.equal(overlaps, 0);
    } finally {
      pg.Client.prototype.query = original;
    }
  });
});
