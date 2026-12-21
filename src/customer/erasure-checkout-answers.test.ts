// An erasure that runs while the same shopper checks out never deadlocks either side, and every lock failure on these paths answers a retryable 409, never 500.
//
// The cycle: the erasure holds the customer's row (FOR UPDATE) and then wants the person's carts; the paid-checkout webhook held the cart and then, at the order insert, wanted the
// same customer row (the foreign key takes KEY SHARE). Each waited for the other and Postgres killed one. The fix is ONE lock order, customer rows before carts, written beside src/customer/holders.ts: every
// path that makes an order takes the customers it names first.
//
// Part 1 parks the cycle deterministically: the test's own session does what the erasure does first (holds the customer FOR UPDATE, then asks for the cart), and a paid webhook for that buyer runs.
// Part 2 is the lesson-39 rounds on an idle machine: the real routes (admin API, the storefront GraphQL, Stripe's webhook), the erasure and every writer of the same person at the same moment, round after round.
// Part 3 is the answers: a lock that cannot be had is a 409 the caller sends again.
//
// The three parts are split across erasure-checkout.test.ts (part 1), erasure-checkout-rounds.test.ts (part 2) and erasure-checkout-answers.test.ts (part 3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { beginCheckout, deliver } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import { draft, holdRow, mk, untilWaiting } from "./erasure-test-support.ts";
import { buyer, withEnv, storefront, custId, deadlocks, timed, paidEvent, line, ordersOfSession, rounds, codeOf } from "./erasure-checkout-test-support.ts";

// ---- Part 3: a lock that cannot be had is a 409 the caller sends again ---------------------------------------------------------------------------------------------------------------------------------


test("an erasure that waits too long for a row it needs, or loses a deadlock, answers 409 IN_PROGRESS, stays approved, and the same request runs", async () => {
  const w = await orderWorld("b15busy");
  try {
    const a = await mk(w, "busy-a@zqr-b15.test", "Zqrbusy");
    const dr = await draft(w, "Zqrbusy", { customerId: a });
    // The erasure locks the person's drafts: another request holds one of them past the lock timeout.
    const held = await holdRow(w, "select id from base.cm__draft_orders where org_id = $1 and id = $2 for update", [w.shop.orgId, dr.id]);
    let first: { status: number; json: any };
    try {
      await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => {
        const via = await w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "busy" });
        first = via;
      });
    } finally { await held.release(); }
    assert.equal(first!.status, 409, JSON.stringify(first!.json));
    assert.equal(codeOf(first!.json), "IN_PROGRESS");
    assert.match(first!.json.error, /nothing was changed.*again/i);
    assert.equal((await w.t.pool.query("select redacted_at is not null e from base.cm__customers where id = $1", [a])).rows[0].e, false, "nothing was changed");
    const [req] = (await w.t.pool.query("select status, claimed_at is not null claimed from base.cm__gov_requests where org_id = $1 and action = 'cm.customers.redact' order by created_at desc limit 1", [w.shop.orgId])).rows;
    assert.deepEqual(req, { status: "approved", claimed: false }, "not failed for good: the claim is given back");
    const second = await w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "busy again" });
    assert.equal(second.status, 200, JSON.stringify(second.json).slice(0, 200));
  } finally { await w.done(); }
});

test("a governed request that waits too long for the customer's row answers 409 in_progress, and the same one runs once the row is free", async () => {
  const w = await orderWorld("b15ledger");
  try {
    const a = await mk(w, "ledger-a@zqr-b15.test", "Zqrledger");
    const version = ((await w.admin("GET", `/customers/${a}`)).json as any).version;
    // An erasure of A (or a merge) holds A's row; a request that names A is recorded by a writer that takes the row first.
    const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let res: { status: number; json: any };
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => { res = await w.admin("PATCH", `/customers/${a}`, { note: "late", expectedVersion: version }); }); } finally { await held.release(); }
    assert.equal(res!.status, 409, JSON.stringify(res!.json));
    assert.equal(res!.json.code, "in_progress");
    assert.match(res!.json.error, /Send the same request again/);
    assert.equal((await w.admin("PATCH", `/customers/${a}`, { note: "late", expectedVersion: version })).status, 200);
    // A draft written for A: the same, from the writer that takes A's row.
    const held2 = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let res2: { status: number; json: any };
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => { res2 = await w.admin("POST", "/draft-orders", { customerId: a, note: "late", lines: [{ title: "l", quantity: 1, priceMinor: 500 }] }); }); } finally { await held2.release(); }
    assert.equal(res2!.status, 409, JSON.stringify(res2!.json));
    assert.ok(codeOf(res2!.json) === "in_progress" || codeOf(res2!.json) === "IN_PROGRESS", JSON.stringify(res2!.json));
  } finally { await w.done(); }
});

test("a customer PATCH that times out after approval releases the claim and a retry runs exactly once", async () => {
  const w = await orderWorld("b15patch");
  try {
    const a = await mk(w, "patch-a@zqr-b15.test", "Zqrpatch");
    const read = async () => (await w.t.pool.query("select version, note from base.cm__customers where org_id = $1 and id = $2", [w.shop.orgId, a])).rows[0];
    const before = await read();
    const patch = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/customers/${a}`, {
      method: "PATCH", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": "patch-once" },
      body: JSON.stringify({ expectedVersion: before.version, note: "late" }),
    });
    const requests = async () => (await w.t.pool.query(`select id, status, claimed_at is not null as claimed, outcome, execution_result
      from base.cm__gov_requests where org_id = $1 and idempotency_key = 'patch-once'`, [w.shop.orgId])).rows;
    // The ledger already took and released its shared lock. An erasure now holds the row when the real executor asks for it.
    const update = w.runtime.executors["cm.customer.update"]!;
    w.runtime.executors["cm.customer.update"] = async (ctx, params) => {
      w.runtime.executors["cm.customer.update"] = update;
      const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      try { return await update(ctx, params); } finally { await held.release(); }
    };
    await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => {
      const first = await patch();
      assert.equal(first.status, 409);
      assert.equal(codeOf(await first.json()), "IN_PROGRESS");
    });
    assert.deepEqual(await read(), before);
    const [req] = await requests();
    assert.deepEqual(req, { id: req.id, status: "approved", claimed: false, outcome: null, execution_result: null });

    const retry = await patch();
    assert.equal(retry.status, 200);
    const replay = await patch();
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), await retry.json());
    assert.deepEqual(await read(), { version: before.version + 1, note: "late" });
    assert.deepEqual((await requests()).map(({ id, status }) => ({ id, status })), [{ id: req.id, status: "executed" }]);
  } finally { await w.done(); }
});

test("a cart write that waits too long for the buyer's row, or finds the address has changed hands, is a Storefront user error, never an error of the request", async () => {
  const w = await orderWorld("b15cart");
  try {
    const sf = await storefront(w);
    const A = "cart-a@zqr-b15.test";
    const a = await mk(w, A, "Zqrcart");
    // 1. The buyer's row is held (an erasure of them): the write waits for the lock timeout.
    const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let busy: Awaited<ReturnType<typeof sf.cartCreate>>;
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => { busy = await sf.cartCreate(A); }); } finally { await held.release(); }
    assert.equal(busy!.status, 200, JSON.stringify(busy!.json));
    assert.equal(busy!.userErrors[0]?.code, "SERVICE_UNAVAILABLE", JSON.stringify(busy!.json));
    assert.match(busy!.userErrors[0].message, /try again/i);
    // 2. The address changes hands while the write waits for the holder's row: the holder is given another address and a new customer takes this one, in the transaction that holds the row.
    const gate = await w.t.pool.connect();
    let moved: Awaited<ReturnType<typeof sf.cartCreate>>;
    try {
      await gate.query("begin");
      await gate.query("select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      const writing = sf.cartCreate(A);
      await untilWaiting(w, 1);
      await gate.query("update base.cm__customers set email = 'cart-moved@zqr-b15.test' where org_id = $1 and id = $2", [w.shop.orgId, a]);
      await gate.query("insert into base.cm__customers (org_id, id, legacy_id, email) select $1, gen_random_uuid(), coalesce(max(legacy_id), 0) + 1, $2 from base.cm__customers where org_id = $1", [w.shop.orgId, A]);
      await gate.query("commit");
      moved = await writing;
    } finally { gate.release(); }
    assert.equal(moved!.status, 200, JSON.stringify(moved!.json));
    assert.equal(moved!.userErrors[0]?.code, "SERVICE_UNAVAILABLE", JSON.stringify(moved!.json));
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__carts where org_id = $1 and buyer_email = $2", [w.shop.orgId, A])).rows[0].n, 0, "nothing was saved");
    // The same write sent again runs.
    assert.deepEqual((await sf.cartCreate(A)).userErrors, []);
  } finally { await w.done(); }
});

test("the redelivery of a stored failed event and the real erasure of its buyer, round after round: the order is made once, no deadlock, no 500", { timeout: 600_000 }, async () => {
  const w = await orderWorld("b15redeliver");
  try {
    const before = await deadlocks(w);
    const bad: string[] = [];
    for (let i = 0; i < rounds; i++) {
      const A = `rd-a${i}@zqr-b15.test`;
      await w.place(line(w), { email: A }); const a = await custId(w, A);
      const started = await beginCheckout(w.app, w.shop, w.stripe, line(w), [], A);
      const event = paidEvent(w, started, A, `pi_b15_rd_${i}`);
      const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "300" }, async () => { assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 409); }); } finally { await held.release(); }
      const [er, hook] = await Promise.all([
        timed(() => w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "rd" })),
        timed(() => deliver(w.app, w.shop.orgId, event)),
      ]);
      for (const r of [er, hook]) if (r.status >= 500) bad.push(`round ${i} ${JSON.stringify(r)}`);
      // A busy answer (409) is sent again.
      if (er.status !== 200) assert.equal((await w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "rd again" })).status, 200);
      if (hook.status !== 200) assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
      assert.equal(await ordersOfSession(w, started.sessionId), 1, `round ${i}: one order`);
      assert.equal((await w.t.pool.query("select redacted_at is not null e from base.cm__customers where id = $1", [a])).rows[0].e, true, `round ${i}: erased`);
    }
    assert.deepEqual({ answers500: bad, deadlocks: (await deadlocks(w)) - before }, { answers500: [], deadlocks: 0 });
  } finally { await w.done(); }
});

test("completing a draft for a customer whose row is held answers 409, stays retryable, and runs once the row is free", async () => {
  const w = await orderWorld("b15complete");
  try {
    const a = await mk(w, "complete-a@zqr-b15.test", "Zqrcomplete");
    const d = await draft(w, "Zqrcomplete", { customerId: a, email: "complete-a@zqr-b15.test" });
    const held = await holdRow(w, "select id from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
    let res: { status: number; json: any };
    try { await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "600" }, async () => { res = await w.admin("POST", `/draft-orders/${d.id}/complete`, { paymentPending: true, expectedVersion: d.version }); }); } finally { await held.release(); }
    assert.ok(res!.status === 409, JSON.stringify(res!.json));
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__orders where org_id = $1 and draft_order_id = $2", [w.shop.orgId, d.id])).rows[0].n, 0, "no order");
    const again = await w.admin("POST", `/draft-orders/${d.id}/complete`, { paymentPending: true, expectedVersion: d.version });
    assert.equal(again.status, 201, JSON.stringify(again.json).slice(0, 300));
  } finally { await w.done(); }
});
