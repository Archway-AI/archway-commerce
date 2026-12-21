// An exchange charge is a Stripe sale, so it is claimed the way every Stripe sale is (db/0624: a unique payment intent and a unique Checkout Session
// among succeeded sales). Exchanges cannot be created through the API while the fence stands (orders/fence.ts), so these tests write the return and its
// settlement rows by hand and then send the real Stripe events through the real webhook.
//   * The order's first sale has its own intent. The exchange charge is a second sale with its own, and both stay.
//   * The webhook sees the exchange's payment again (the same event, the payment intent's event, a session-only first sight): one sale, one credit.
//   * A charge whose payment another sale already holds is refused loudly. It is not booked twice and not skipped quietly.
//   * db/0719's backfill, on a database that already has 0624, books charges that succeeded before it, with the identity set.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const FILE = readFileSync(new URL("../../db/0719_order_exchange_paid.sql", import.meta.url), "utf8");

describe("exchange charges are claimed like every Stripe sale (db/0624)", () => {
  let w: OrderWorld;
  let n = 0;
  before(async () => { w = await orderWorld("f14exid"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** A placed order (its first sale has its own payment intent) and a return with a pending exchange charge of 10.00 on it. */
  async function withCharge(o: { intent?: string | null; session?: string | null; status?: "pending" | "succeeded" } = {}) {
    const k = ++n;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const returnId = crypto.randomUUID();
    await w.t.pool.query(
      `insert into base.cm__returns (org_id, id, legacy_id, order_id, number, status, requested_by, net_difference_minor, approved_at)
       values ($1, $2, $3, $4, 1, 'open', 'test', 1000, now())`, [w.shop.orgId, returnId, 9_000_000 + k, order.id]);
    const settlementId = crypto.randomUUID();
    const session = o.session === undefined ? `cs_test_f14_${k}` : o.session;
    await w.t.pool.query(
      `insert into base.cm__return_settlements (org_id, id, return_id, order_id, direction, method, status, amount_minor, currency, stripe_payment_intent_id, stripe_checkout_session_id)
       values ($1, $2, $3, $4, 'charge', 'payment_link', $5, 1000, $6, $7, $8)`,
      [w.shop.orgId, settlementId, returnId, order.id, o.status ?? "pending", order.currency, o.intent ?? null, session]);
    return { order, returnId, settlementId, session: session as string };
  }

  const sessionEvent = (x: { order: Json; returnId: string; settlementId: string; session: string }, pi: string | null) => stripeEvent("checkout.session.completed", {
    id: x.session, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: pi,
    metadata: { org_id: w.shop.orgId, order_id: x.order.id, return_id: x.returnId, return_settlement_id: x.settlementId },
  });
  const intentEvent = (x: { order: Json; returnId: string; settlementId: string }, pi: string) => stripeEvent("payment_intent.succeeded", {
    id: pi, object: "payment_intent", amount: 1000, currency: "cad",
    metadata: { org_id: w.shop.orgId, order_id: x.order.id, return_id: x.returnId, return_settlement_id: x.settlementId },
  });
  const sales = async (orderId: string) => (await w.t.pool.query(
    `select provider_payment_id as pay, stripe_session_id as session, stripe_object_id as object, provider_event_id as event, amount_minor::text as amount
     from base.cm__payment_transactions where org_id = $1 and order_id = $2 and kind = 'sale' and status = 'succeeded' order by created_at, id`, [w.shop.orgId, orderId])).rows;
  const money = async (orderId: string) => (await w.t.pool.query(
    "select captured_minor::text as captured, exchange_paid_minor::text as exchange from base.cm__orders where id = $1", [orderId])).rows[0];

  test("an exchange charge on an order whose first sale has its own intent is a second sale with its own identity, booked once", async () => {
    const x = await withCharge();
    const first = await sales(x.order.id);
    assert.equal(first.length, 1);
    assert.match(first[0].pay, /^pi_test_ord_/);
    const before = await money(x.order.id);

    const ev = sessionEvent(x, "pi_f14_exchange_a");
    assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200, "a replayed webhook");

    const after = await sales(x.order.id);
    assert.equal(after.length, 2, JSON.stringify(after));
    assert.deepEqual(after[1], { pay: "pi_f14_exchange_a", session: x.session, object: "pi_f14_exchange_a", event: `exchange:${x.settlementId}`, amount: "1000" });
    assert.deepEqual(after[0], first[0], "the first sale is untouched");
    assert.deepEqual(await money(x.order.id), { captured: String(BigInt(before.captured) + 1000n), exchange: "1000" });
    const { rows: [s] } = await w.t.pool.query("select status from base.cm__return_settlements where id = $1", [x.settlementId]);
    assert.equal(s.status, "succeeded");
  });

  test("the webhook also sees the exchange's payment: the payment intent's event and the session's event book one sale between them, in either order", async () => {
    for (const intentFirst of [true, false]) {
      const x = await withCharge();
      const pi = `pi_f14_exchange_${intentFirst ? "i" : "s"}`;
      const before = await money(x.order.id);
      const events = intentFirst ? [intentEvent(x, pi), sessionEvent(x, pi), intentEvent(x, pi)] : [sessionEvent(x, pi), intentEvent(x, pi), sessionEvent(x, pi)];
      for (const ev of events) assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
      const booked = (await sales(x.order.id)).filter((s) => s.event.startsWith("exchange:"));
      assert.equal(booked.length, 1, `intentFirst=${intentFirst}: ${JSON.stringify(booked)}`);
      assert.equal(booked[0].pay, pi);
      assert.deepEqual(await money(x.order.id), { captured: String(BigInt(before.captured) + 1000n), exchange: "1000" }, `intentFirst=${intentFirst}`);
    }
  });

  test("a charge seen by its session alone is claimed by the session, once", async () => {
    const x = await withCharge();
    assert.equal((await deliver(w.app, w.shop.orgId, sessionEvent(x, null))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, sessionEvent(x, null))).status, 200);
    const booked = (await sales(x.order.id)).filter((s) => s.event.startsWith("exchange:"));
    assert.deepEqual(booked.map((s) => [s.pay, s.session]), [[x.session, x.session]]);
  });

  test("a charge whose payment another sale already holds is refused: not booked twice, not skipped quietly", async () => {
    const x = await withCharge();
    const [{ pay: held }] = await sales(x.order.id);
    const before = await money(x.order.id);
    // Stripe names the order's own payment intent as the exchange's payment: one payment, one sale.
    const res = await deliver(w.app, w.shop.orgId, sessionEvent(x, held));
    assert.notEqual(res.status, 200, "the webhook fails so that Stripe sends it again and a person sees it");
    assert.equal((await sales(x.order.id)).length, 1, "no second sale of the same payment");
    assert.deepEqual(await money(x.order.id), before, "the order is not credited by a charge that was refused");
    const { rows: [s] } = await w.t.pool.query("select status from base.cm__return_settlements where id = $1", [x.settlementId]);
    assert.equal(s.status, "pending", "the settlement stays pending");
  });

  test("db/0719's backfill, on a database migrated to 0624, books charges that succeeded before it, with their identity, once", async () => {
    const withIntent = await withCharge({ intent: "pi_f14_back_a", status: "succeeded" });
    const sessionOnly = await withCharge({ intent: null, session: "cs_test_f14_back_b", status: "succeeded" });
    const neither = await withCharge({ intent: null, session: null, status: "succeeded" });
    const failedCharge = await withCharge({ intent: "pi_f14_back_failed", status: "pending" });
    const all = [withIntent, sessionOnly, neither, failedCharge];
    const was = new Map<string, Json>();
    for (const x of all) was.set(x.order.id, await money(x.order.id));
    // Stand where 0719 starts: no column, no 'exchange:' sales (the settlements above succeeded without being booked).
    await w.t.pool.query("alter table base.cm__orders drop column exchange_paid_minor");
    const client = await w.t.pool.connect();
    try {
      await runMigrationFile(client, FILE);
      await runMigrationFile(client, FILE); // replay: nothing changes
    } finally { client.release(); }

    const booked = async (x: { order: Json }) => (await sales(x.order.id)).filter((s) => s.event.startsWith("exchange:"));
    assert.deepEqual((await booked(withIntent)).map((s) => [s.pay, s.session, s.object]), [["pi_f14_back_a", withIntent.session, "pi_f14_back_a"]]);
    assert.deepEqual((await booked(sessionOnly)).map((s) => [s.pay, s.session, s.object]), [["cs_test_f14_back_b", "cs_test_f14_back_b", "cs_test_f14_back_b"]]);
    const [lone] = await booked(neither);
    assert.deepEqual([lone.pay, lone.session], [lone.object, null], "no intent and no session: the settlement's own id is the identity");
    assert.deepEqual(await booked(failedCharge), [], "a charge that never succeeded books nothing");
    for (const x of [withIntent, sessionOnly, neither]) {
      assert.deepEqual(await money(x.order.id), { captured: String(BigInt(was.get(x.order.id)!.captured) + 1000n), exchange: "1000" });
    }
    assert.deepEqual(await money(failedCharge.order.id), { captured: was.get(failedCharge.order.id)!.captured, exchange: "0" });
    const { rows: ix } = await w.t.pool.query("select indexname from pg_indexes where indexname in ('cm__stripe_sale_payment_once', 'cm__stripe_sale_session_once')");
    assert.equal(ix.length, 2, "0624's unique indexes are in force while 0719 runs");
    const refs = new Set(all.map((x) => `#${x.order.number}`));
    assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => refs.has(v.ref))), "");
  });
});
