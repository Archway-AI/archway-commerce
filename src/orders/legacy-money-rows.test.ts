// Money-timeline rows the writers of the previous revision (m1/v1) left with no write_seq, and db/0732 (TAXREC6). The old schema did not store
// when an old row took effect against another (a lock wait, Base's round trip, a historic refund repaired later), so db/0732 does not guess it:
// an order with LEGACY MONEY HISTORY (a row with no number and another row it must be ordered against) makes the file stop before it changes a
// row, and lists the order. An order whose rows cannot be in the wrong order (the payment recorded with the order, at most one other row with no
// number and nothing numbered to place it against) is numbered. The shapes are built from the head writers, then the numbers the old writers did
// not store are removed (scripts/taxrec6-legacy-m1v1.mjs in the lane builds the same shapes with the m1/v1 writers themselves).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { backfillRefundRecords } from "../checkout/backfill-refunds.ts";
import { orders } from "../db/schema.ts";
import { directRefundRoom, outstanding } from "./edit-balance.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { ADMIN_TOKEN, numberMoneyTimeline, orderWorld, upgradeMoneyTimeline, type OrderWorld } from "./test-support.ts";

const LEGACY = /db\/0732: (\d+) orders? carr(?:y|ies) money history written by an earlier revision whose order cannot be recovered from the stored data\. Re-seed the database with this revision's seed \(the demo is synthetic\), then run again\. No row was changed\. Every order: node scripts\/number-money-timeline\.ts --list/;
const UNNUMBERED = "Money timeline has a row with no number";
const run = promisify(execFile);

describe("db/0732 and money history written by the previous revision", () => {
  let w: OrderWorld;
  let fake: FakeBase;
  let askBase: (orderId: string, amountMinor: number) => Response | Promise<Response>;
  before(async () => {
    w = await orderWorld("legacyrows", { stockA: 500 });
    await w.t.pool.query("update base.cm__shops set tax_mode='none', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    w.stripe.taxRateBps = 0;
    fake = await new FakeBase().start();
    fake.setRule(w.shop.orgId, "cm.payment.refund", { level: 2 });
    const base = w.adminWith(baseGovernance(w.t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 10_000 }));
    askBase = (orderId, amountMinor) => base.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderId}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ amountMinor, reason: "Customer service" }) });
  });
  after(async () => { await fake.stop(); await settleBackgroundEmails(); await w.done(); });

  const row = async (orderId: string) => (await w.db.select().from(orders).where(eq(orders.id, orderId)))[0];
  const baseRefunds = async (orderId: string, amountMinor: number) => {
    const r = await askBase(orderId, amountMinor);
    assert.equal(r.status, 409);
    assert.equal((await r.json() as { error?: string }).error, "executed_by_base");
  };
  const lineOf = async (orderId: string) => (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, orderId])).rows[0].id as string;
  const cut = async (orderId: string, quantity: number) => {
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(orderId)}/quantity`, { quantity });
    return w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
  };
  /** An edit that adds one A (CAD 20.00), collected by payment link: the amount the link asks. */
  const addALink = async (orderId: string) => {
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    return [...w.stripe.sessions.values()].filter(x => x.params.metadata?.order_id === orderId).at(-1)?.params.line_items![0].price_data!.unit_amount;
  };
  /** One edit: B's quantity set to `toB` (null: unchanged), `addA` units of A added. */
  const edit = async (orderId: string, toB: number | null, addA: number, collectBalance: string) => {
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, {}, 201);
    if (toB !== null) await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(orderId)}/quantity`, { quantity: toB });
    if (addA) await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: addA }, 201);
    return w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance }, 201);
  };
  /** A payment an old writer stored for this order, stamped `offsetMs` after the order (negative: before it, a writer whose clock is behind). */
  const paymentAt = (orderId: string, amountMinor: number, offsetMs: number) => w.t.pool.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind,
      status, amount_minor, currency, stripe_object_id, provider_event_id, created_at) select $1, gen_random_uuid(), $2, 'sale', 'succeeded', $3, 'CAD',
      'pi_edit_' || gen_random_uuid(), 'evt_' || gen_random_uuid(), created_at + $4 * interval '1 millisecond' from base.cm__orders where org_id = $1 and id = $2`,
    [w.shop.orgId, orderId, amountMinor, offsetMs]);
  /** A payment recorded after the order, as the old edit payment webhook stored it. */
  const latePayment = (orderId: string, amountMinor: number) => paymentAt(orderId, amountMinor, 60_000);
  /** Rewrites the append-only payments table as an old writer left it (the fixture runs with its triggers off). */
  const asStored = async (statements: [string, unknown[]][]) => {
    const c = await w.t.pool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      for (const [text, values] of statements) await c.query(text, values);
      await c.query("commit");
    } catch (error) {
      await c.query("rollback");
      throw error;
    } finally {
      c.release();
    }
  };
  /** The checkout's payment split in two, as a checkout paid by two tenders stored it (Codex: CAD 12.00 + 8.00 gift cards on CAD 20.00, the receipt
   * 0.662519 s after the order). The second is a gift card the checkout redeemed (provider_event_id: the checkout's id), or, `linked` false, a later
   * payment with no link to the checkout (a second payment's link, a cashier). Both stamped `offsetMs` after the order. */
  const splitPayment = (orderId: string, secondMinor: number, offsetMs: number, linked = true) => asStored([
    [`update base.cm__payment_transactions p set amount_minor = p.amount_minor - $3, created_at = o.created_at + $4 * interval '1 millisecond'
      from base.cm__orders o where o.org_id = p.org_id and o.id = p.order_id and p.org_id = $1 and p.order_id = $2 and p.kind = 'sale'`, [w.shop.orgId, orderId, secondMinor, offsetMs]],
    [`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id, provider,
        gift_card_id, created_at) select $1, gen_random_uuid(), $2, 'sale', 'succeeded', $3, currency, 'hold_' || gen_random_uuid(),
        case when $5 then checkout_id::text else 'evt_' || gen_random_uuid() end, 'gift_card', gen_random_uuid(), created_at + $4 * interval '1 millisecond'
      from base.cm__orders where org_id = $1 and id = $2`, [w.shop.orgId, orderId, secondMinor, offsetMs, linked]],
  ]);
  /** The order's one payment made a later mark-as-paid (manual: no link to a checkout), stamped `offsetMs` after the order (TR7-R1: m1/v1 stamps the
   * order with the application clock and the payment with the database's; a database clock behind puts a later payment before the order). */
  const asMarkedPaid = (orderId: string, offsetMs: number) => asStored([
    [`update base.cm__payment_transactions p set kind = 'manual', provider = 'manual', stripe_object_id = 'manual_' || p.id, stripe_session_id = null,
        created_at = o.created_at + $3 * interval '1 millisecond'
      from base.cm__orders o where o.org_id = p.org_id and o.id = p.order_id and p.org_id = $1 and p.order_id = $2 and p.kind = 'sale'`, [w.shop.orgId, orderId, offsetMs]],
  ]);
  /** What the old writers stored: a Base refund request with no write_seq and no asked_seq, payments with no number. */
  const asOldWriters = async (orderId: string) => {
    await w.t.pool.query(`update base.cm__gov_requests set write_seq = null, asked_seq = null, created_at = uuid_extract_timestamp(id)
      where org_id = $1 and action = 'cm.payment.refund' and params ->> 'idOrNumber' = $2`, [w.shop.orgId, orderId]);
    await w.t.pool.query("update base.cm__payment_transactions set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, orderId]);
  };
  /** Every money-timeline row's number and every order's flag: the abort must leave all of it as it was. */
  const snapshot = async () => (await w.t.pool.query(`select
      (select string_agg(id || ':' || coalesce(write_seq::text, '-'), ',' order by id) from base.cm__order_edits) as edits,
      (select string_agg(id || ':' || coalesce(write_seq::text, '-'), ',' order by id) from base.cm__refunds) as refunds,
      (select string_agg(id || ':' || coalesce(write_seq::text, '-'), ',' order by id) from base.cm__payment_transactions) as payments,
      (select string_agg(id || ':' || coalesce(write_seq::text, '-') || ':' || coalesce(asked_seq::text, '-'), ',' order by id) from base.cm__gov_requests) as requests,
      (select string_agg(id || ':' || version || ':' || coalesce(attention_reason, '-'), ',' order by id) from base.cm__orders) as orders`)).rows[0];
  /** db/0732 stops: the message, and the order numbers it lists for this shop. */
  const refused = async () => {
    const error = await upgradeMoneyTimeline(w.t.url).then(() => null, (e: Error) => e);
    assert.ok(error, "db/0732 stops");
    assert.match(error.message, LEGACY);
    return { message: error.message, listed: listedIn(error.message) };
  };
  const listedIn = (text: string) => [...text.matchAll(new RegExp(`org ${w.shop.orgId} order #(\\d+)`, "g"))].map(m => Number(m[1])).sort((a, b) => a - b);
  /** The read-only listing an operator runs before the migration. */
  const listCommand = async () => {
    const { stdout } = await run(process.execPath, ["scripts/number-money-timeline.ts", "--list"], { env: { ...process.env, DATABASE_URL: w.t.url } });
    return stdout;
  };
  /** Test cleanup only, so the next test's db/0732 run is not stopped by this one's order: every row with no number takes one, payments first (in
   * their time order), then edits, then refunds. Not a supported resolution (docs/migrations.md "0732": re-seed). */
  const resolve = async (orderId: string) => {
    for (const table of ["cm__payment_transactions", "cm__order_edits", "cm__refunds"]) {
      await w.t.pool.query(`update base.${table} t set write_seq = s.n from (select x.id, nextval('base.cm__money_write_seq') as n from base.${table} x
        where x.org_id = $1 and x.order_id = $2 and x.write_seq is null order by x.created_at, x.id) s
        where t.org_id = $1 and t.id = s.id`, [w.shop.orgId, orderId]);
    }
    await w.t.pool.query(`update base.cm__gov_requests set write_seq = coalesce(write_seq, nextval('base.cm__money_write_seq')) where org_id = $1
      and action = 'cm.payment.refund' and params ->> 'idOrNumber' = $2`, [w.shop.orgId, orderId]);
    await w.t.pool.query(`update base.cm__gov_requests set asked_seq = coalesce(asked_seq, write_seq) where org_id = $1
      and action = 'cm.payment.refund' and params ->> 'idOrNumber' = $2`, [w.shop.orgId, orderId]);
  };
  const seqOf = async (table: string, orderId: string) =>
    (await w.t.pool.query(`select write_seq from base.${table} where org_id = $1 and order_id = $2 order by id`, [w.shop.orgId, orderId])).rows.map(r => r.write_seq as string | null);

  test("an empty shop and a database with only numbered rows pass, and nothing changes", async () => {
    await upgradeMoneyTimeline(w.t.url);
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(order.id, 2);
    await baseRefunds(order.id, 300);
    const before = await snapshot();
    await upgradeMoneyTimeline(w.t.url);
    assert.deepEqual(await snapshot(), before);
    assert.match(await listCommand(), /^connected to database \S+ as role \S+: it sees every row\nOrders db\/0732 would refuse on a database that has not applied it[^\n]*the repair accepts it\.\n0 orders carry legacy money history\.\n0 refund transactions have no refund record\.\n(This database has no migration ledger, so this list cannot establish that db\/0732 finished[^\n]*\n)?$/);
  });

  test("an order with no legacy history is numbered: a plain paid order, and a paid order with numbered edits keeps their numbers", async () => {
    const plain = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    const edited = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(edited.id, 2);
    await asOldWriters(plain.id);
    await asOldWriters(edited.id);
    const edits = await seqOf("cm__order_edits", edited.id);
    await upgradeMoneyTimeline(w.t.url);
    assert.ok((await seqOf("cm__payment_transactions", plain.id)).every(s => s !== null));
    const [payment] = await seqOf("cm__payment_transactions", edited.id);
    assert.ok(payment !== null && BigInt(payment) < BigInt(edits[0]!), "the payment recorded with the order goes before its edits");
    assert.deepEqual(await seqOf("cm__order_edits", edited.id), edits, "numbered rows are never touched");
    assert.equal(await addALink(edited.id), 1000);
  });

  test("an order whose one old Base request has nothing to be ordered against is numbered, asked where it was stored", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await baseRefunds(order.id, 300);
    await asOldWriters(order.id);
    await upgradeMoneyTimeline(w.t.url);
    const { rows: [q] } = await w.t.pool.query("select write_seq, asked_seq from base.cm__gov_requests where org_id = $1 and params ->> 'idOrNumber' = $2", [w.shop.orgId, order.id]);
    assert.ok(q.write_seq !== null);
    assert.equal(q.asked_seq, q.write_seq);
  });

  // The shapes of Codex's TAXREV4 P1s and the definition's cases. Each stops db/0732 with nothing changed; the list command prints the same orders.
  const shapes: [string, (orderId: string) => Promise<void>][] = [
    ["a goodwill Base refund and an edit that waited for the order's lock (TAXREV4 P1 1)", async (id) => { await baseRefunds(id, 163); await cut(id, 2); }],
    ["a cut whose credit Base refunded while an edit added goods (TAXREV4 P1 2, the in-flight ask)", async (id) => { await cut(id, 2); await baseRefunds(id, 1000); }],
    ["a historic refund repaired from its transaction beside an edit (TAXREV4 P1 3)", async (id) => {
      await cut(id, 2);
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 163, reason: "Goodwill" })).status, 201);
      await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, id]);
    }],
    ["two old Base refund requests and no edit", async (id) => { await baseRefunds(id, 100); await baseRefunds(id, 200); }],
    ["a numbered refund and an old Base refund request", async (id) => {
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 100, reason: "Goodwill" })).status, 201);
      await baseRefunds(id, 200);
    }],
    ["an edit and a payment recorded after the order (an edit's payment link)", async (id) => {
      await edit(id, null, 1, "later");
      await latePayment(id, 2000);
    }],
    ["an edit and a refund from before db/0517", async (id) => {
      await cut(id, 2);
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 500, reason: "Edit credit" })).status, 201);
      await w.t.pool.query("update base.cm__order_edits set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, id]);
      await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, id]);
    }],
    // An m1/v1 refund (numbered, its created_at on the database clock) beside an edit and a Base refund or a
    // payment the old writers stored with no number. The order between them matters and was not stored: each stops db/0732.
    ["refund 846, an edit that cuts 4 to 1 and adds an A, then a Base refund of 3053", async (id) => {
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 846, reason: "Goodwill" })).status, 201);
      await edit(id, 1, 1, "later");
      await baseRefunds(id, 3053);
    }],
    ["an edit that cuts 4 to 3, refund 783, an edit that adds 2 A, then a Base refund of 196", async (id) => {
      await cut(id, 3);
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 783, reason: "Goodwill" })).status, 201);
      await edit(id, null, 2, "later");
      await baseRefunds(id, 196);
    }],
    ["refund 663, an edit that adds 2 A, then a payment of 4000 for it", async (id) => {
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 663, reason: "Goodwill" })).status, 201);
      await edit(id, null, 2, "later");
      await latePayment(id, 4000);
    }],
    // TAXREV5 P1 1: a timestamp cannot say a payment was made with the order. Two payments and an edit or refund: whatever the payments' times,
    // the order between them is not stored, so db/0732 stops.
    ["refund 663, an edit that adds 2 A, its payment of 4000 stamped in the order's own second (the Stripe edit link)", async (id) => {
      assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 663, reason: "Goodwill" })).status, 201);
      await edit(id, null, 2, "later");
      await paymentAt(id, 4000, 0);
    }],
    ...[-3000, -2069, 0, 3000].map(ms => [`refund 163, an addition of 1 A, its 2000 collected by a cashier whose clock reads ${ms} ms against the order's`,
      async (id: string) => {
        assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: 163, reason: "Goodwill" })).status, 201);
        await edit(id, null, 1, "later");
        await paymentAt(id, 2000, ms);
      }] as [string, (orderId: string) => Promise<void>]),
    ["the checkout's payment and a later payment with no link to it in the same instant, then one numbered edit", async (id) => {
      await splitPayment(id, 800, 0, false);
      await cut(id, 3);
    }],
    ["a numbered refund and a historic refund with no number (two refunds: listed, as intended)", async (id) => {
      for (const amountMinor of [100, 200]) assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor, reason: "Goodwill" })).status, 201);
      await w.t.pool.query(`update base.cm__refunds set write_seq = null where org_id = $1 and id = (select id from base.cm__refunds where org_id = $1
        and order_id = $2 order by amount_minor limit 1)`, [w.shop.orgId, id]);
    }],
    // The order's only payment is a LATER mark-as-paid, stamped before the order by a database clock 0.3 s or 3 s behind. It is
    // not a placement payment (no link to a checkout), so it is not put first: refund, edit and payment cannot be ordered, and db/0732 stops.
    ...([[-300, 663, 2], [-3000, 663, 2], [-300, 520, 1], [-300, 163, 1], [0, 846, 2], [300, 783, 1]] as const).map(([ms, goodwill, addA]) => [
      `refund ${goodwill}, an edit that adds ${addA} A, then the order's only payment, a mark-as-paid stamped ${ms} ms against the order`,
      async (id: string) => {
        assert.equal((await w.admin("POST", `/orders/${id}/refunds`, { amountMinor: goodwill, reason: "Goodwill" })).status, 201);
        await edit(id, null, addA, "later");
        await asMarkedPaid(id, ms);
      }] as [string, (orderId: string) => Promise<void>]),
  ];
  for (const [name, write] of shapes) {
    test(`legacy money history stops db/0732 with nothing changed: ${name}`, async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      await write(order.id);
      await asOldWriters(order.id);
      const before = await snapshot();
      const { listed } = await refused();
      assert.deepEqual(listed, [order.number]);
      assert.deepEqual(await snapshot(), before, "row counts, numbers and flags are as they were");
      assert.deepEqual(listedIn(await listCommand()), [order.number]);
      // Run again: it stops again, the same way (nothing was half done).
      assert.deepEqual((await refused()).listed, [order.number]);
      assert.deepEqual(await snapshot(), before);
      await resolve(order.id);
      await upgradeMoneyTimeline(w.t.url);
    });
  }

  test("two payments beside an edit, refund or request are listed as such: the stop names the kind", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
    assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 663, reason: "Goodwill" })).status, 201);
    await edit(order.id, null, 2, "later");
    await paymentAt(order.id, 4000, 0);
    await asOldWriters(order.id);
    const { message } = await refused();
    assert.match(message, new RegExp(`order #${order.number}: payments\\+edit/refund/request: `));
    assert.match(await listCommand(), new RegExp(`order #${order.number}: payments\\+edit/refund/request: `));
    await resolve(order.id);
    await upgradeMoneyTimeline(w.t.url);
  });

  // The order of payments among themselves changes no balance. An order whose rows are all payments is numbered, whatever their times
  // and links (two later payments and nothing else).
  for (const [name, ms, linked] of [["0.66 s after the order (Codex's two gift cards)", 662.519, true], ["in the order's instant", 0, true],
    ["3 s before the order", -3000, true], ["a later payment with no link to the checkout", 60_000, false]] as const) {
    test(`a checkout paid by two tenders, the second ${name}, with no edit, refund or request, is numbered and owes what one payment owes`, async () => {
      const control = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      const split = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      await splitPayment(split.id, 800, ms, linked);
      await asOldWriters(control.id);
      await asOldWriters(split.id);
      assert.equal(listedIn(await listCommand()).length, 0);
      await upgradeMoneyTimeline(w.t.url);
      assert.ok((await seqOf("cm__payment_transactions", split.id)).every(s => s !== null));
      assert.equal(await addALink(split.id), await addALink(control.id));
    });
  }

  // Both tenders link to the checkout (Codex's immediate split gift card + Stripe, then one numbered edit): both are placement payments, so the
  // order is numbered, not stopped (the brief allowed a stop; the stored link proves the place), and the edit asks what it asks on one payment.
  for (const ms of [-3000, 0, 662.519]) {
    test(`a checkout paid by two linked tenders (the second ${ms} ms against the order), then one numbered edit: numbered, the balance of one payment`, async () => {
      const control = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      const split = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      await splitPayment(split.id, 800, ms);
      for (const o of [control, split]) { await cut(o.id, 3); await asOldWriters(o.id); }
      assert.equal(listedIn(await listCommand()).length, 0);
      await upgradeMoneyTimeline(w.t.url);
      const edits = await seqOf("cm__order_edits", split.id);
      assert.ok((await seqOf("cm__payment_transactions", split.id)).every(s => s !== null && BigInt(s) < BigInt(edits[0]!)));
      assert.equal(await addALink(split.id), await addALink(control.id));
    });
  }

  // TR7-R1: one placement payment, a refund and an edit (m1/v1 numbered both) is numbered, and owes what the same order never stripped owes.
  for (const ms of [-3000, -300, 0, 3000]) {
    test(`the checkout's payment (stamped ${ms} ms against the order), a refund of 663 and an edit adding 2 A: numbered, the same balance`, async () => {
      const control = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      const old = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
      for (const o of [control, old]) {
        assert.equal((await w.admin("POST", `/orders/${o.id}/refunds`, { amountMinor: 663, reason: "Goodwill" })).status, 201);
        await edit(o.id, null, 2, "later");
      }
      await asStored([[`update base.cm__payment_transactions p set created_at = o.created_at + $3 * interval '1 millisecond' from base.cm__orders o
        where o.org_id = p.org_id and o.id = p.order_id and p.org_id = $1 and p.order_id = $2 and p.kind = 'sale'`, [w.shop.orgId, old.id, ms]]]);
      await asOldWriters(old.id);
      assert.equal(listedIn(await listCommand()).length, 0);
      await upgradeMoneyTimeline(w.t.url);
      assert.equal(await outstanding(w.db, await row(old.id)), await outstanding(w.db, await row(control.id)));
      assert.equal(await outstanding(w.db, await row(old.id)), 4000n, "the goodwill was the customer's before the edit: the edit owes its full 4000");
    });
  }

  // Codex's control (TAXREV5): an unpaid checkout, a cut, then its settlement in a later second. Its one payment is numbered first; the cut's credit stays.
  test("the checkout's own payment is numbered before its rows whatever its time: a settlement stamped after a cut keeps the cut's credit", async () => {
    const control = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    const settled = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    for (const o of [control, settled]) await cut(o.id, 2);
    await asStored([["update base.cm__payment_transactions set created_at = now() + interval '1 minute' where org_id = $1 and order_id = $2", [w.shop.orgId, settled.id]]]);
    for (const o of [control, settled]) await asOldWriters(o.id);
    await upgradeMoneyTimeline(w.t.url);
    const [payment] = await seqOf("cm__payment_transactions", settled.id);
    const [cutSeq] = await seqOf("cm__order_edits", settled.id);
    assert.ok(payment !== null && BigInt(payment) < BigInt(cutSeq!));
    assert.equal(await addALink(settled.id), await addALink(control.id));
  });

  test("several legacy orders are listed together, and an order without legacy history beside them is not numbered either", async () => {
    const a = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    const b = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    const plain = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    for (const o of [a, b]) { await cut(o.id, 2); await baseRefunds(o.id, 163); await asOldWriters(o.id); }
    await asOldWriters(plain.id);
    const before = await snapshot();
    const { message, listed } = await refused();
    assert.match(message, /db\/0732: 2 orders carry/);
    assert.deepEqual(listed, [a.number, b.number].sort((x, y) => x - y));
    assert.match(message, /edit, Base refund request \(no number\)|Base refund request \(no number\), edit/);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(listedIn(await listCommand()), listed);
    for (const o of [a, b]) await resolve(o.id);
    await upgradeMoneyTimeline(w.t.url);
    assert.ok((await seqOf("cm__payment_transactions", plain.id)).every(s => s !== null));
  });

  // TAXREV3 P1 2: a Base request stored with no number after db/0732 (the explicit-null fallback) on an order with numbered rows. The engine refuses
  // to guess its place; the repair does not guess it either: it lists the order, a person resolves it, and the repair then clears the flag.
  test("a Base request stored with no number after db/0732 is refused with 409 and flagged; the repair lists it instead of guessing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(order.id, 2);
    await baseRefunds(order.id, 748);
    await w.t.pool.query(`update base.cm__gov_requests set write_seq = null, asked_seq = null where org_id = $1 and action = 'cm.payment.refund'
      and params ->> 'idOrNumber' = $2`, [w.shop.orgId, order.id]);
    const begin = await w.admin("POST", `/orders/${order.id}/edit-sessions`, {});
    assert.equal(begin.status, 409);
    assert.ok((await row(order.id)).attentionReason?.includes(UNNUMBERED));
    const error = await numberMoneyTimeline(w.t.url).then(() => null, (e: Error) => e);
    assert.match(String(error?.message), /^money timeline: the repair numbered 0 orders and skipped 1 order whose row with no number cannot be placed among the order's money rows/);
    assert.doesNotMatch(String(error?.message), /earlier revision|Re-seed/);
    assert.deepEqual(listedIn(String(error?.message)), [order.number]);
    await resolve(order.id);
    await numberMoneyTimeline(w.t.url);
    assert.equal((await row(order.id)).attentionReason, null);
    assert.equal(await addALink(order.id), 1748);
  });

  // TAXREV4 P3: a Base request that failed, was rejected or expired is not on the money timeline, so it needs no number and raises no warning.
  for (const status of ["failed", "rejected", "expired"]) {
    test(`a ${status} Base request with no number does not flag its order, and the repair leaves no warning`, async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
      await cut(order.id, 2);
      await baseRefunds(order.id, 300);
      const where = "org_id = $1 and action = 'cm.payment.refund' and params ->> 'idOrNumber' = $2";
      await w.t.pool.query(`update base.cm__gov_requests set status = $3 where ${where}`, [w.shop.orgId, order.id, status]);
      await w.t.pool.query(`update base.cm__gov_requests set write_seq = null, asked_seq = null where ${where}`, [w.shop.orgId, order.id]);
      assert.equal((await row(order.id)).attentionReason, null);
      await numberMoneyTimeline(w.t.url);
      assert.equal((await row(order.id)).attentionReason, null);
    });
  }

  // TAXREV4 P3: the standalone command waits at most 5 s for an order a writer holds (as db/0732 does), skips it, and a re-run numbers it.
  test("number-money-timeline.ts skips an order another transaction holds after 5 s and exits 1; run again, it numbers it", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await asOldWriters(order.id);
    const holder = await w.t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__orders where org_id = $1 and id = $2 for update", [w.shop.orgId, order.id]);
      const started = Date.now();
      const out = await run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url }, timeout: 20_000 })
        .then(() => ({ code: 0, stderr: "" }), (e: { code?: number; killed?: boolean; stderr?: string }) => ({ code: e.killed ? -1 : e.code, stderr: e.stderr ?? "" }));
      assert.equal(out.code, 1, "it gave up on the held order instead of waiting");
      assert.match(out.stderr, /locked by another transaction/);
      assert.ok(Date.now() - started < 15_000);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    assert.ok((await seqOf("cm__payment_transactions", order.id)).every(s => s === null));
    await run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } });
    assert.ok((await seqOf("cm__payment_transactions", order.id)).every(s => s !== null));
  });

  // TR6-R1 1: the backfill (scripts/backfill-refund-records.ts, a one-off; no webhook runs it) can still write a historic refund after the deploy.
  // It corrects the past, so it counts first: a later numbered edit reads the same balance as on an order whose refund was numbered first.
  test("a historic refund with no number counts first: a later edit asks what it asks after the same refund numbered first", async () => {
    const asked = [];
    for (const historic of [false, true]) {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
      assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 500, reason: "Goodwill" })).status, 201);
      if (historic) await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
      await cut(order.id, 2);
      asked.push(await addALink(order.id));
      await resolve(order.id);
    }
    assert.equal(asked[1], asked[0]);
  });

  test("a historic refund the backfill wrote with no number is not refused by the engine", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(order.id, 2);
    assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 1000, reason: "Edit credit" })).status, 201);
    await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    // A historic refund counts before every numbered row (edit-balance.ts timelineMoney): it does not settle the cut's credit.
    assert.equal(await addALink(order.id), 1000);
    assert.equal((await row(order.id)).attentionReason, null);
    // TR7-R1 P3 2: the repair command does not refuse it (no "earlier revision", no stop) and leaves it as its writer stored it.
    const out = await run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } });
    assert.equal(out.stdout, "Numbered.\n");
    assert.equal(out.stderr, "");
    assert.deepEqual(await seqOf("cm__refunds", order.id), [null]);
    assert.equal((await row(order.id)).attentionReason, null);
    await resolve(order.id);
  });

  // TAXREC13 item 2 (Codex TAXREV11 P1b): the historic receipt shape, a succeeded refund transaction with no refund row, then an edit; the shipped
  // backfill (checkout/backfill-refunds.ts) writes the row with no number after db/0732, by design: it counts first. The list does not call that
  // order legacy money history: it names it HISTORIC, apart from the legacy count, and the engine reads it as it reads the same refund numbered first.
  test("after db/0732, an order whose only row with no number is a backfilled historic refund is listed HISTORIC, not LEGACY, and reads as the refund numbered first", async () => {
    const historic = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await w.t.pool.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id)
      values ($1, gen_random_uuid(), $2, 'refund', 'succeeded', 100, 'CAD', 're_hist_' || gen_random_uuid(), 'evt_' || gen_random_uuid())`, [w.shop.orgId, historic.id]);
    await w.t.pool.query("update base.cm__orders set refunded_minor = refunded_minor + 100 where org_id = $1 and id = $2", [w.shop.orgId, historic.id]);
    const control = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    assert.equal((await w.admin("POST", `/orders/${control.id}/refunds`, { amountMinor: 100, reason: "Goodwill" })).status, 201);
    assert.equal(await addALink(historic.id), await addALink(control.id));
    await backfillRefundRecords(w.db, { apply: true });
    assert.deepEqual(await seqOf("cm__refunds", historic.id), [null], "the backfill wrote the historic refund with no number");
    assert.equal(await outstanding(w.db, await row(historic.id)), await outstanding(w.db, await row(control.id)));
    for (const command of [listCommand, async () => { await run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } }); return listCommand(); }]) {
      const out = await command();
      assert.match(out, new RegExp(`^HISTORIC  org ${w.shop.orgId} order #${historic.number}: `, "m"));
      assert.doesNotMatch(out, new RegExp(`^LEGACY  org ${w.shop.orgId} order #${historic.number}:`, "m"));
      assert.match(out, /^0 orders carry legacy money history\.$/m);
    }
    await resolve(historic.id);
  });

  // TAXREC14 item 1 (Codex TAXREV12 P1): a CAD 10 sale captured CAD 12, the CAD 2 excess refunded before refunds had records, the backfill run
  // after db/0732, a CAD 20 addition. The placement capture funded the refund, so the refund settles the CAD 2 it made and the link asks CAD 20, as
  // it does when the same refund is numbered through Admin. Direct refund room is the CAD 10 the customer has net paid.
  test("a historic refund of an overcapture's excess, backfilled after db/0732, settles that excess once: the CAD 20 addition asks CAD 20", async () => {
    const asked: number[] = [];
    const room: bigint[] = [];
    const before: bigint[] = [];
    for (const historic of [false, true]) {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], {});
      await asStored([
        ["update base.cm__payment_transactions set amount_minor = 1200 where org_id = $1 and order_id = $2 and kind = 'sale'", [w.shop.orgId, order.id]],
        ["update base.cm__orders set captured_minor = 1200, attention_reason = null where org_id = $1 and id = $2", [w.shop.orgId, order.id]],
      ]);
      if (historic) {
        await w.t.pool.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id)
          values ($1, gen_random_uuid(), $2, 'refund', 'succeeded', 200, 'CAD', 're_hist_' || gen_random_uuid(), 'evt_' || gen_random_uuid())`, [w.shop.orgId, order.id]);
        await w.t.pool.query("update base.cm__orders set refunded_minor = refunded_minor + 200, financial_status = 'partially_refunded' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
        assert.equal((await backfillRefundRecords(w.db, { apply: true })).written, 1);
        assert.deepEqual(await seqOf("cm__refunds", order.id), [null]);
      } else {
        assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 200, reason: "Overcapture" })).status, 201);
      }
      before.push(await outstanding(w.db, await row(order.id)));
      asked.push(await addALink(order.id) as number);
      room.push((await directRefundRoom(w.db, await row(order.id))).refundable);
      await resolve(order.id);
    }
    assert.deepEqual({ before, asked, room }, { before: [0n, 0n], asked: [2000, 2000], room: [1000n, 1000n] }, "numbered control, then the backfilled refund");
  });

  // TAXREC14 item 2 (Codex TAXREV12 P2): db/0732 stopped at its final numbering call on a ledgerless database (the procedure installed), leaving a
  // numbered edit, an UNNUMBERED placement sale and an unnumbered historic refund. The engine refuses the order, so --list must not call it
  // HISTORIC: the placement payment counts as a row with no number. With no ledger, completion is not established: no all-clear.
  test("--list names an order LEGACY when its placement sale has no number beside a historic refund, and gives no all-clear without a ledger", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(order.id, 2);
    await w.t.pool.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id)
      values ($1, gen_random_uuid(), $2, 'refund', 'succeeded', 100, 'CAD', 're_hist_' || gen_random_uuid(), 'evt_' || gen_random_uuid())`, [w.shop.orgId, order.id]);
    await w.t.pool.query("update base.cm__orders set refunded_minor = refunded_minor + 100 where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    await backfillRefundRecords(w.db, { apply: true });
    await w.t.pool.query("update base.cm__payment_transactions set write_seq = null where org_id = $1 and order_id = $2 and kind = 'sale'", [w.shop.orgId, order.id]);
    assert.equal((await w.admin("POST", `/orders/${order.id}/edit-sessions`, {})).status, 409, "the engine refuses the order");
    const out = await listCommand();
    assert.match(out, new RegExp(`^LEGACY  org ${w.shop.orgId} order #${order.number}: .*placement payment \\(no number\\)`, "m"));
    assert.doesNotMatch(out, new RegExp(`^HISTORIC  org ${w.shop.orgId} order #${order.number}:`, "m"));
    assert.doesNotMatch(out, /nothing to do/);
    assert.match(out, /no migration ledger.*cannot establish that db\/0732 finished/);
    // The placement sale numbered, the refund alone has no number: HISTORIC, still with no all-clear while there is no ledger. A ledger with no
    // db/0732 entry: LEGACY (unchanged). With the entry: HISTORIC, nothing to do.
    await w.t.pool.query("update base.cm__payment_transactions set write_seq = nextval('base.cm__money_write_seq') - 1000000 where org_id = $1 and order_id = $2 and kind = 'sale'", [w.shop.orgId, order.id]);
    const historicNoLedger = await listCommand();
    assert.match(historicNoLedger, new RegExp(`^HISTORIC  org ${w.shop.orgId} order #${order.number}: edit, refund \\(no number\\)$`, "m"));
    assert.doesNotMatch(historicNoLedger, /nothing to do/);
    await w.t.pool.query(`create table base.cm__schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
      insert into base.cm__schema_migrations (name, checksum) values ('0731_base_refund_write_seq.sql', repeat('0', 64))`);
    try {
      assert.match(await listCommand(), new RegExp(`^LEGACY  org ${w.shop.orgId} order #${order.number}: `, "m"));
      await w.t.pool.query("insert into base.cm__schema_migrations (name, checksum) values ('0732_money_timeline_seq.sql', repeat('0', 64))");
      const done = await listCommand();
      assert.match(done, new RegExp(`^HISTORIC  org ${w.shop.orgId} order #${order.number}: `, "m"));
      assert.match(done, /as designed: nothing to do\.$/m);
      assert.doesNotMatch(done, /no migration ledger/);
    } finally {
      await w.t.pool.query("drop table base.cm__schema_migrations");
    }
    await resolve(order.id);
  });

  // TR7-R1 P3 4 and brief item 4: the repair answers plainly on a database db/0732 has not applied; --list is one read-only SELECT, the text db/0732 runs.
  test("--list runs in a read-only session, and its SELECT is the text db/0732's check and rows function run", async () => {
    const readOnly = new URL(w.t.url);
    readOnly.searchParams.set("options", "-c default_transaction_read_only=on");
    const { stdout } = await run(process.execPath, ["scripts/number-money-timeline.ts", "--list"], { env: { ...process.env, DATABASE_URL: readOnly.href } });
    assert.match(stdout, /orders? carr(y|ies) legacy money history\.\n\d+ refund transactions? (has|have) no refund record[^\n]*\n(This database has no migration ledger[^\n]*\n)?$/);
    const { readFileSync } = await import("node:fs");
    const fragment = readFileSync(new URL("../../scripts/sql/money-timeline-legacy.sql", import.meta.url), "utf8");
    const migration = readFileSync(new URL("../../db/0732_money_timeline_seq.sql", import.meta.url), "utf8");
    assert.ok(migration.includes(`RETURNS TABLE (org_id uuid, order_id uuid, number integer, kinds text) LANGUAGE sql STABLE AS $fn$\n${fragment}$fn$;`));
    const rows = /cm__money_timeline_rows\(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL\)\nRETURNS TABLE [^\n]+\n([\s\S]*?)\n\$fn\$;/.exec(migration)?.[1];
    assert.ok(rows && fragment.includes(`  FROM (\n${rows}\n  ) r JOIN`), "the list's inner SELECT is the rows function's body");
    const hidden = readFileSync(new URL("../../scripts/sql/money-timeline-hidden.sql", import.meta.url), "utf8");
    assert.ok(migration.includes(`  hidden := (\n${hidden});\n`), "scripts/sql/money-timeline-hidden.sql is the visibility SELECT db/0732 and the repair run");
    // TAXREC10: the chain's own check, at the top of db/0724, db/0727 and db/0728, is one text with the file's name, and says what db/0732 says.
    const chain = readFileSync(new URL("../../scripts/sql/tax-chain-visibility.sql", import.meta.url), "utf8");
    for (const file of ["0724_tax_recalculation", "0727_tax_snapshot_recovery", "0728_renewal_tax_recovery"]) {
      const text = readFileSync(new URL(`../../db/${file}.sql`, import.meta.url), "utf8");
      assert.ok(text.includes(chain.replaceAll("db/0724 ", `db/${file.slice(0, 4)} `)), `db/${file} carries scripts/sql/tax-chain-visibility.sql`);
    }
    // TAXREC11 item 3: --list's visibility SELECT is the chain's, the nine tables, byte for byte.
    const listed = readFileSync(new URL("../../scripts/sql/tax-chain-hidden.sql", import.meta.url), "utf8");
    assert.ok(chain.includes(`\n  ${listed.trimEnd().replace(" AS hidden\n", " INTO hidden\n")};\n  IF hidden IS NOT NULL THEN\n`), "scripts/sql/tax-chain-hidden.sql is the SELECT of scripts/sql/tax-chain-visibility.sql");
    const message = / must run as a role that sees every row[^']*: nothing was changed'/.exec(chain)?.[0];
    assert.ok(message && migration.includes(`'db/0732 and its repair${message}`), "db/0732 raises the chain's message");
    const notice: string[] = [];
    const c = await w.t.pool.connect();
    c.on("notice", n => notice.push(n.message ?? ""));
    try { await c.query("CALL base.cm__money_timeline_number()"); await c.query("CALL base.cm__money_timeline_number()"); } finally { c.release(); }
    assert.deepEqual(notice, []);
  });

  // Codex TAXREV6 P3 1: under forced tenant row-level security, a role that does not bypass it (pg_read_all_data, no app.org_id) sees no order,
  // and the list said "0 orders carry legacy money history" with exit 0. The list says what it saw: it warns and exits 1.
  test("--list as a role row-level security filters warns that it covers only the rows visible to that role and exits 1", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
    await edit(order.id, null, 1, "later");
    await latePayment(order.id, 2000);
    await asOldWriters(order.id);
    await w.t.pool.query(`alter table base.cm__orders enable row level security; alter table base.cm__orders force row level security;
      create policy taxrec8_tenant on base.cm__orders using (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))`);
    try {
      assert.deepEqual(listedIn(await listCommand()), [order.number], "a role that sees every row lists it");
      const reader = new URL(w.t.url);
      reader.searchParams.set("options", "-c role=pg_read_all_data -c default_transaction_read_only=on");
      const out = await run(process.execPath, ["scripts/number-money-timeline.ts", "--list"], { env: { ...process.env, DATABASE_URL: reader.href } })
        .then(r => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
      assert.equal(out.code, 1);
      assert.match(out.stderr, /result covers only orders visible to this role/);
      assert.match(out.stderr, /base\.cm__orders/);
    } finally {
      await w.t.pool.query("drop policy taxrec8_tenant on base.cm__orders; alter table base.cm__orders no force row level security; alter table base.cm__orders disable row level security");
    }
    await resolve(order.id);
    await upgradeMoneyTimeline(w.t.url);
  });

  // Codex TAXREV6 P3 2: the runner interrupted after db/0732 installed its procedure and before its last statement leaves no ledger entry for the
  // file. The repair must not answer "Numbered.": it says the file has not finished and exits 1. With the entry, it numbers. (The test database is
  // built without the runners' ledger; this test makes one, as the runner left it.)
  test("the repair after an interrupted db/0732 (procedure installed, no ledger entry) says the migration has not finished and exits 1", async () => {
    await w.t.pool.query(`create table base.cm__schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
      insert into base.cm__schema_migrations (name, checksum) values ('0731_base_refund_write_seq.sql', repeat('0', 64))`);
    try {
      const repair = () => run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } })
        .then(r => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
      const interrupted = await repair();
      assert.equal(interrupted.code, 1);
      assert.equal(interrupted.stdout, "");
      assert.match(interrupted.stderr, /db\/0732 has not finished: rerun the migration/);
      await w.t.pool.query("insert into base.cm__schema_migrations (name, checksum) values ('0732_money_timeline_seq.sql', repeat('0', 64))");
      const finished = await repair();
      assert.equal(finished.code, 0);
      assert.equal(finished.stdout, "Numbered.\n");
    } finally {
      await w.t.pool.query("drop table base.cm__schema_migrations");
    }
  });

  // The repair numbers what it can. An order it cannot place is skipped and listed (its own savepoint), the orders after it in
  // the same batch of 20 are numbered, and the command exits 1 naming the skipped order. The closing error
  // names only the orders this run skipped (not a healthy edited order with a historic refund), says how many it numbered, and claims no flag and
  // no "No row was changed": the other orders were numbered, and the engine's 409 is what guards a skipped order.
  test("the repair skips an order it cannot place, numbers the next order of the same batch, lists only the skipped one and exits 1", async () => {
    const healthy = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await cut(healthy.id, 2);
    assert.equal((await w.admin("POST", `/orders/${healthy.id}/refunds`, { amountMinor: 1000, reason: "Edit credit" })).status, 201);
    await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, healthy.id]);
    const blocked = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
    await edit(blocked.id, null, 1, "later");
    await latePayment(blocked.id, 2000);
    await asOldWriters(blocked.id);
    const plain = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await asOldWriters(plain.id);
    assert.ok(blocked.id < plain.id, "the blocked order comes first in the batch");
    const out = await run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } })
      .then(r => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
    assert.equal(out.code, 1);
    assert.match(out.stderr, /money timeline: the repair numbered (\d+) orders? and skipped 1 order whose row with no number cannot be placed among the order's money rows/);
    assert.ok(Number(/numbered (\d+) order/.exec(out.stderr)![1]) >= 1, "it says it numbered the plain order");
    assert.match(out.stderr, /keeps? (its|their) missing numbers/);
    assert.doesNotMatch(out.stderr, /No row was changed|flagged/);
    // Brief item 3 and Codex TAXREV8 P3 (a): no unconditional 409 promise; the engine refuses only with a numbered edit beside the gap.
    assert.match(out.stderr, /A skipped order keeps its missing numbers\. The engine refuses its money \(409\) only when the order has a numbered edit beside an unnumbered edit, payment or Base refund request; otherwise it reads the order \(docs\/migrations\.md "0732"\)\./);
    assert.doesNotMatch(out.stderr, /the engine answers 409 for its money until/);
    assert.deepEqual(listedIn(out.stderr), [blocked.number], "only the skipped order is named, not the healthy one with a historic refund");
    assert.ok((await seqOf("cm__payment_transactions", plain.id)).every(s => s !== null), "the next order of the batch is numbered");
    assert.ok((await seqOf("cm__payment_transactions", blocked.id)).every(s => s === null), "the skipped order is unchanged");
    await resolve(blocked.id);
    await resolve(healthy.id);
  });

  // Codex TAXREV8 P3 (b): two repairs at once both waited on the repairable order's lock and both said they numbered it. Each counts an order
  // only when the order still had a row to number once it held the order's lock.
  test("two repairs at once: the orders each says it numbered add up to the orders numbered", async () => {
    const blocked = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
    await edit(blocked.id, null, 1, "later");
    await latePayment(blocked.id, 2000);
    await asOldWriters(blocked.id);
    const plain = await w.place([{ variant: w.shop.B, quantity: 3 }], {});
    await asOldWriters(plain.id);
    const holder = await w.t.pool.connect();
    const repair = () => run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: w.t.url } })
      .then(r => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
    let outs: { code: number; stdout: string; stderr: string }[];
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__orders where org_id = $1 and id = $2 for update", [w.shop.orgId, plain.id]);
      const both = Promise.all([repair(), repair()]);
      await new Promise(resolve => setTimeout(resolve, 1500));
      await holder.query("commit");
      outs = await both;
    } finally {
      holder.release();
    }
    const counts = outs.map(o => Number(/the repair numbered (\d+) orders?/.exec(o.stderr)?.[1]));
    assert.deepEqual(outs.map(o => o.code), [1, 1]);
    assert.equal(counts[0] + counts[1], 1, `each repair's count: ${counts.join(", ")}`);
    assert.ok((await seqOf("cm__payment_transactions", plain.id)).every(s => s !== null), "the plain order is numbered");
    await resolve(blocked.id);
  });
});
