// Writers of a draft take the customers' rows before the draft's, in id order, as erasure and merge do; and an erasure that runs between a completion's read and its lock leaves
// a clean 409, not a 500. Each test parks one transaction deterministically (a row lock the test holds, a gate in the Stripe fake; never a sleep for ordering), starts the other writer
// through the real admin route or service, lets the first go on, and looks at what each answered and what is left. A deadlock shows as a 500 from one of them.
//   F2: a merge of A and B against the reassignment of A's draft to B (the reassignment took B and then A; the merge A and then B).
//   F4: a completion whose draft was erased after it read it.
//   F5: erasure against a completion, whichever started first, for a draft that is the customer's and for one that only carries their address.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { draft, erase, gateReports, holdRow, holdRows, idOf, mk, pause, releaseHolds, settledOrWaiting, sweep, until, untilWaiting } from "./erasure-test-support.ts";

const anyOf = async (w: OrderWorld, address: string) => (await w.t.pool.query(`select 'draft' k from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text like $2
  union all select 'outbox' from base.cm__outbox where org_id = $1 and payload::text like $2
  union all select 'request' from base.cm__gov_requests where org_id = $1 and (params::text like $2 or coalesce(outcome::text, '') like $2)
  union all select 'order' from base.cm__orders o where org_id = $1 and to_jsonb(o)::text like $2`, [w.shop.orgId, `%${address}%`])).rows.map((r) => r.k);

describe("a merge and the reassignment of a draft between the same two customers", () => {
  test("neither waits for the other for good: no deadlock, no 500", async () => {
    const w = await orderWorld("b13merge");
    try {
      // No notes: two different notes are a merge blocker, and this test is about the locks.
      const plain = async (email: string) => idOf(await w.ok("POST", "/customers", { email }, 201));
      const a = await plain("mg-a@zqr-lock.test");
      await pause();
      const b = await plain("mg-b@zqr-lock.test");
      assert.ok(a < b, "A sorts before B, so the merge takes A first");
      const d = await draft(w, "Zqrmg", { customerId: a });
      // The test holds A's row; the merge queues on A, and the reassignment (to B) queues behind it.
      const hold = await holdRow(w, "select 1 from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      const merging = w.admin("POST", "/customers/merge", { customerOneId: b, customerTwoId: a });
      await untilWaiting(w, 1);
      const reassigning = w.admin("PATCH", `/draft-orders/${d.id}`, { customerId: b, expectedVersion: d.version });
      await untilWaiting(w, 2);
      await hold.release();
      const [m, r] = await Promise.all([merging, reassigning]);
      assert.ok(m.status < 500, `the merge answered ${m.status}: ${JSON.stringify(m.json).slice(0, 200)}`);
      assert.ok(r.status < 500, `the reassignment answered ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`);
      assert.equal(m.status, 200, JSON.stringify(m.json).slice(0, 200));
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });
});

describe("a draft erased after a completion read it", () => {
  test("the completion is refused with a 409, no order is made, and the Stripe session it made is let go", async () => {
    const w = await orderWorld("b13f4");
    try {
      const A = "f4-a@zqr-lock.test";
      const a = await mk(w, A, "Zqrf4");
      const d = await draft(w, "Zqrf4d", { customerId: a });
      // The completion has read the draft and is making its Stripe session; the test holds it there until the erasure is done.
      let reached!: () => void;
      const atStripe = new Promise<void>((r) => { reached = r; });
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      const made = w.stripe.createSession.bind(w.stripe);
      w.stripe.createSession = async (...args: Parameters<typeof made>) => { reached(); await gate; return made(...args); };
      try {
        const completing = w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
        await atStripe;
        await erase(w, a);
        open();
        const res = await completing;
        assert.equal(res.status, 409, `${res.status}: ${JSON.stringify(res.json).slice(0, 200)}`);
        assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__orders where draft_order_id = $1", [d.id])).rows[0].n, 0, "no order was made");
        assert.equal((await w.t.pool.query("select status from base.cm__draft_orders where id = $1", [d.id])).rows[0].status, "open", "the draft is still open");
        assert.ok([...w.stripe.sessions.values()].every((s) => s.status === "expired"), "the payment link nobody can use is expired");
        assert.deepEqual(await anyOf(w, A), [], "the address is nowhere");
      } finally { open(); w.stripe.createSession = made; }
    } finally { await w.done(); }
  });
});

describe("erasure and the completion of a draft, whichever starts first", () => {
  for (const owner of ["the customer's own draft", "a draft of another customer that carries the address"] as const) {
    test(`${owner}: the completion holds the draft and is held at the shop row; the erasure starts`, async () => {
      const w = await orderWorld(`b13dl1${owner.startsWith("the") ? "a" : "b"}`);
      try {
        const A = `dl1-${owner.startsWith("the") ? "a" : "b"}@zqr-lock.test`;
        const a = await mk(w, A, "Zqrdl");
        const b = await mk(w, `dl1-other-${owner.startsWith("the") ? "a" : "b"}@zqr-lock.test`, "Yqrdlother");
        const d = owner.startsWith("the") ? await draft(w, "Zqrdl1", { customerId: a }) : await draft(w, "Zqrdl1", { customerId: b, email: A });
        // The completion has the draft (and, with the fix, its customers) and waits for the shop row, which every order writer takes first; the test holds it.
        const shop = await holdRow(w, "select 1 from base.cm__shops where org_id = $1 for update", [w.shop.orgId]);
        const completing = w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
        await untilWaiting(w, 1);
        const erasing = erase(w, a).then(() => "erased" as const, (e: Error) => e.message);
        await settledOrWaiting(w, erasing, 2);
        await shop.release();
        const [res, outcome] = await Promise.all([completing, erasing]);
        assert.equal(outcome, "erased", `the erasure: ${outcome}`);
        assert.ok(res.status < 500, `the completion answered ${res.status}: ${JSON.stringify(res.json).slice(0, 200)}`);
        assert.equal(res.status, 201, JSON.stringify(res.json).slice(0, 200));
        assert.ok((await w.t.pool.query("select redacted_at from base.cm__customers where id = $1", [a])).rows[0].redacted_at, "the customer is erased");
        assert.deepEqual(await anyOf(w, A), [], "and the address is nowhere, not even on the order the completion made");
      } finally { await w.done(); }
    });
  }

  // A completion is made, runs and is settled in three transactions. The erasure can run entirely between the second and the third: the order is made (and scrubbed with the person), and then
  // the request's outcome, which echoes the order and so the address, arrives. A gate holds the third step back (the settle takes the customers' rows before the request's, so no lock the test holds on
  // the request can park it between the order and the erasure any more); the settle starts when the test says. The next case covers settlement during erasure.
  for (const kind of ["complete", "update"] as const) {
    test(`a draft of another customer that carries the address, ${kind}: the erasure runs between the executor and the settling of the request, and the settled request does not keep the address`, async () => {
      const w = await orderWorld(`b13dl3${kind[0]}`);
      let gate: ReturnType<typeof gateReports> | undefined;
      try {
        const A = `dl3${kind[0]}-a@zqr-lock.test`;
        const a = await mk(w, A, "Zqrdl3");
        const b = await mk(w, `dl3${kind[0]}-other@zqr-lock.test`, "Yqrdl3other");
        const d = await draft(w, "Zqrdl3d", { customerId: b, email: A });
        gate = gateReports(w); // after the setup: it is governed writes too
        const writing = writeOf(w, kind, d);
        await gate.reached;
        await erase(w, a);
        gate.open();
        const res = await writing;
        assert.equal(res.status, kind === "complete" ? 201 : 200, JSON.stringify(res.json).slice(0, 200));
        assert.ok((await w.t.pool.query("select redacted_at from base.cm__customers where id = $1", [a])).rows[0].redacted_at, "the customer is erased");
        assert.equal((await w.t.pool.query("select status from base.cm__gov_requests where org_id = $1 and action = $2", [w.shop.orgId, `cm.draft_order.${kind}`])).rows[0].status, "executed");
        assert.deepEqual(await sweep(w, A), [], "and the address is nowhere, not even in the settled request or its receipt");
      } finally { gate?.restore(); await releaseHolds(); await w.done(); }
    });
  }

  test("the erasure holds the customer and the draft; the completion that starts then waits and is refused with a 409", async () => {
    const w = await orderWorld("b13dl2");
    try {
      const A = "dl2-a@zqr-lock.test";
      const a = await mk(w, A, "Zqrdl2");
      const d = await draft(w, "Zqrdl2d", { customerId: a });
      const [{ id: createRequest }] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.create' and outcome::text like $2", [w.shop.orgId, `%${d.id}%`])).rows;
      // The erasure has taken A and the draft, and waits for the request that made the draft (which it scrubs next); the test holds that row.
      const request = await holdRow(w, "select 1 from base.cm__gov_requests where id = $1 for update", [createRequest]);
      const erasing = erase(w, a).then(() => "erased" as const, (e: Error) => e.message);
      await untilWaiting(w, 1);
      const completing = w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
      await settledOrWaiting(w, completing, 2);
      await request.release();
      const [res, outcome] = await Promise.all([completing, erasing]);
      assert.equal(outcome, "erased", `the erasure: ${outcome}`);
      assert.equal(res.status, 409, `${res.status}: ${JSON.stringify(res.json).slice(0, 200)}`);
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__orders where draft_order_id = $1", [d.id])).rows[0].n, 0, "no order was made");
      assert.deepEqual(await anyOf(w, A), [], "the address is nowhere");
    } finally { await w.done(); }
  });
});

// A governed request is made, runs and is settled in three transactions, and the settle stamps the request with the customers its outcome names. A draft of another customer that carries
// A's address answers with the address, and the request's parameters do not label A. An erasure of A that has read the requests and has not committed does not find that request again: if the settle then
// runs without waiting for it, the address stays in the request's outcome, its receipt and its subject list for good. So the settle takes the rows of the customers the request and its outcome
// name first (shared, in id order), as every other writer does, and then waits for the erasure and reads it as committed.
type Kind = "update" | "complete";
const writeOf = (w: OrderWorld, kind: Kind, d: { id: string; version: number }) => kind === "update"
  ? w.admin("PATCH", `/draft-orders/${d.id}`, { note: "dnote-changed", expectedVersion: d.version })
  : w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version });
/** The row the executor is parked on: the draft's for an update, the shop's (it numbers orders) for a completion. */
const executorRow = (w: OrderWorld, kind: Kind, d: { id: string }) => kind === "update"
  ? holdRow(w, "select 1 from base.cm__draft_orders where id = $1 for update", [d.id])
  : holdRow(w, "select 1 from base.cm__shops where org_id = $1 for update", [w.shop.orgId]);
const executed = async (w: OrderWorld, kind: Kind, d: { id: string; version: number }) => kind === "update"
  ? (await w.t.pool.query("select version from base.cm__draft_orders where id = $1", [d.id])).rows[0].version !== d.version
  : (await w.t.pool.query("select count(*)::int n from base.cm__orders where draft_order_id = $1", [d.id])).rows[0].n > 0;
const requestOf = async (w: OrderWorld, kind: Kind, d: { id: string }) =>
  (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = $2 and params::text like $3", [w.shop.orgId, `cm.draft_order.${kind}`, `%${d.id}%`])).rows[0].id as string;
const statusOf = async (w: OrderWorld, id: string) => (await w.t.pool.query("select status, outcome, subject_customer_ids from base.cm__gov_requests where id = $1", [id])).rows[0] as { status: string; outcome: unknown; subject_customer_ids: string[] };
const carried = async (w: OrderWorld, tok: string) => {
  const A = `${tok}-a@zqr-f19.test`;
  const a = await mk(w, A, `Zqr${tok}`);
  const b = await mk(w, `${tok}-other@zqr-f19.test`, `Yqr${tok}other`);
  return { A, a, b, d: await draft(w, `Zqr${tok}d`, { customerId: b, email: A }) };
};
/** The erasure deletes the person's address history near its end, after it has read the requests: holding those rows makes it slow, as a customer with many rows would. */
const slowErasure = (w: OrderWorld, a: string) => holdRows(w, "select 1 from base.cm__customer_emails where org_id = $1 and customer_id = $2 for update", [w.shop.orgId, a]);

describe("a settle that runs while the erasure is in flight", () => {
  for (const kind of ["update", "complete"] as const) {
    test(`${kind}: the erasure has read the requests and has not committed; the settle waits for it, and the settled request keeps no address`, async () => {
      const w = await orderWorld(`b19m2${kind[0]}`);
      try {
        const { A, a, d } = await carried(w, `m2${kind[0]}`);
        const first = await executorRow(w, kind, d);
        const writing = writeOf(w, kind, d);
        await untilWaiting(w, 1);
        const request = await requestOf(w, kind, d);
        const history = await slowErasure(w, a);
        const erasing = erase(w, a).then(() => "erased" as const, (e: Error) => e.message);
        await untilWaiting(w, 2); // the executor (on the draft or the shop row) and the erasure (on A's row, which the executor holds shared)
        await first.release();
        await until("the executor committed", () => executed(w, kind, d));
        // The settle must not end while the erasure is in flight: it waits for it (two backends wait: the erasure on the history, the settle on A). Where it ends, the request has left "approved".
        const how = await Promise.race([writing.then(() => "settle ended"), untilWaiting(w, 2).then(() => "settle waits")]);
        assert.equal(how, "settle waits", "the settle waits for the erasure that is in flight");
        assert.equal((await statusOf(w, request)).status, "approved");
        await history.release();
        const [res, erasure] = await Promise.all([writing, erasing]);
        assert.equal(erasure, "erased");
        assert.equal(res.status, kind === "update" ? 200 : 201, JSON.stringify(res.json).slice(0, 200));
        assert.ok((await w.t.pool.query("select redacted_at from base.cm__customers where id = $1", [a])).rows[0].redacted_at, "the customer is erased");
        const after = await statusOf(w, request);
        assert.equal(after.status, "executed");
        assert.deepEqual(await sweep(w, A), [], "the address is nowhere: not in the request's outcome, its subject list or its receipt");
      } finally { await releaseHolds(); await w.done(); }
    });

    test(`${kind}: the settle is parked on the request's row and the erasure starts; the erasure waits for the settle's customers and the address is nowhere`, async () => {
      const w = await orderWorld(`b19m${kind[0]}`);
      try {
        const { A, a, d } = await carried(w, `m${kind[0]}`);
        const first = await executorRow(w, kind, d);
        const writing = writeOf(w, kind, d);
        await untilWaiting(w, 1);
        const request = await requestOf(w, kind, d);
        const held = await holdRow(w, "select 1 from base.cm__gov_requests where id = $1 for update", [request]);
        await first.release();
        await until("the executor committed", () => executed(w, kind, d));
        await untilWaiting(w, 1); // the settle, on the request's row
        const history = await slowErasure(w, a);
        const erasing = erase(w, a).then(() => "erased" as const, (e: Error) => e.message);
        await untilWaiting(w, 2); // the settle and the erasure
        await held.release();
        await until("the settle committed", async () => (await statusOf(w, request)).status !== "approved");
        await history.release();
        const [res, erasure] = await Promise.all([writing, erasing]);
        assert.equal(erasure, "erased");
        assert.equal(res.status, kind === "update" ? 200 : 201, JSON.stringify(res.json).slice(0, 200));
        assert.ok((await w.t.pool.query("select redacted_at from base.cm__customers where id = $1", [a])).rows[0].redacted_at, "the customer is erased");
        assert.deepEqual(await sweep(w, A), [], "the address is nowhere: not in the request's outcome, its subject list or its receipt");
      } finally { await releaseHolds(); await w.done(); }
    });
  }

  // A settle whose lock wait runs out (the customer's row is held longer than the lock timeout) is tried again, and then ends with the status and without the body: the request is not left approved with
  // no outcome while the caller was answered. The test holds A's row the way a long erasure would, and short of the executor: the gate lets the settle start after.
  test("a settle whose wait for the customers' rows keeps running out ends the request without its body, and the caller still gets its result", async () => {
    const w = await orderWorld("b19busy");
    let gate: ReturnType<typeof gateReports> | undefined;
    const was = process.env.DATABASE_LOCK_TIMEOUT_MS;
    try {
      const { A, a, d } = await carried(w, "busy");
      gate = gateReports(w);
      const writing = writeOf(w, "update", d);
      await gate.reached;
      const held = await holdRow(w, "select 1 from base.cm__customers where org_id = $1 and id = $2 for update", [w.shop.orgId, a]);
      process.env.DATABASE_LOCK_TIMEOUT_MS = "300";
      gate.open();
      const res = await writing;
      process.env.DATABASE_LOCK_TIMEOUT_MS = was;
      assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 200));
      assert.equal(res.json.draftOrder.note, "dnote-changed", "the caller gets the result the action had");
      const request = await requestOf(w, "update", d);
      const after = await statusOf(w, request);
      assert.equal(after.status, "executed", "the request is not left approved with no outcome");
      assert.deepEqual(after.outcome, { ok: true, detail: { status: 200, body: { redacted: true } } }, "it keeps the status and no body");
      assert.equal((await w.t.pool.query("select execution_result is null as gone from base.cm__gov_requests where id = $1", [request])).rows[0].gone, true);
      await held.release();
      const holds = (await w.t.pool.query(`select (select count(*)::int from base.cm__gov_requests where id = $1 and (coalesce(outcome::text, '') || coalesce(subject_emails::text, '')) ilike $2) as requests,
        (select count(*)::int from base.cm__gov_receipts where request_id = $1 and (coalesce(detail::text, '') || coalesce(note, '')) ilike $2) as receipts`, [request, `%${A}%`])).rows[0];
      assert.deepEqual(holds, { requests: 0, receipts: 0 }, "the settled request and its receipts hold no address (the draft, and the request that made it, still do: nobody was erased)");
    } finally { if (was === undefined) delete process.env.DATABASE_LOCK_TIMEOUT_MS; else process.env.DATABASE_LOCK_TIMEOUT_MS = was; gate?.restore(); await releaseHolds(); await w.done(); }
  });
});
