// An erasure leaves nothing behind that needs a manual repeat, and a data export or another person's erasure never reaches someone else's rows.
//
// The rule (src/customer/holders.ts): a writer that stamps a row with a person (a draft or cart given an address, a governed request that names one) takes that person's customer row before its own
// row. The erasure holds the row from its start to its commit, so the writer commits before the erasure reads (and is erased) or waits and writes after it, when nobody holds the address: nothing
// is stamped with the erased person. Each test parks the erasure at its last write with a row lock the test holds (read back from pg_stat_activity; no sleeps for ordering), runs the writers through
// the real routes (the admin API, the cart write the storefront and agents call), and checks what the database holds.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { writeCart } from "../cart/cart.ts";
import { settleRequest } from "../governance/ledger.ts";
import { orderExecutors } from "../orders/executors.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { addr, draft, holdRow, mk, untilWaiting, waiting } from "./erasure-test-support.ts";

const redact = (w: OrderWorld, id: string) => w.admin("POST", `/customers/${id}/privacy/redact`, { force: true, by: "mike", reason: "test" });
const exportOf = (w: OrderWorld, id: string) => w.admin("POST", `/customers/${id}/privacy/data-request`, { by: "mike", reason: "test" });
const buyer = (tok: string, email: string) => ({ email, phone: "+14165550777", deliveryAddressPreferences: [{ deliveryAddress: { firstName: tok, lastName: `${tok}last`, address1: `1 ${tok} Street`, city: "Toronto", province: "ON", zip: "M5V 2T6", country: "CA" } }] });
const cartFor = async (w: OrderWorld, tok: string, email: string) => {
  const made = await writeCart((w.shop as any).ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }], buyerIdentity: buyer(tok, email) } } as never);
  assert.deepEqual(made.userErrors, []);
  return made;
};
/** Every row that carries the token, and who it is stamped with or labelled for: the person's own id, or none. */
const mentions = async (w: OrderWorld, like: string) => (await w.t.pool.query(`
  select 'draft' k, id::text, email_holder_id::text who from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text ilike $2
  union all select 'cart', id::text, email_holder_id::text from base.cm__carts c where org_id = $1 and to_jsonb(c)::text ilike $2
  union all select 'outbox:' || topic, id::text, subject_customer_ids::text from base.cm__outbox where org_id = $1 and payload::text ilike $2
  union all select 'request:' || action, id::text, subject_customer_ids::text from base.cm__gov_requests where org_id = $1 and (params::text ilike $2 or coalesce(outcome::text, '') ilike $2 or coalesce(execution_result::text, '') ilike $2)
  union all select 'receipt:' || event, id::text, null from base.cm__gov_receipts where org_id = $1 and coalesce(detail::text, '') ilike $2 order by 1, 2`, [w.shop.orgId, like])).rows as { k: string; id: string; who: string | null }[];
/** What a repeat of the erasure could change: a hash of every row that carries the token. */
const fingerprint = async (w: OrderWorld, like: string) => (await w.t.pool.query(`
  select 'draft' k, md5(to_jsonb(d)::text) h from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text ilike $2
  union all select 'cart', md5(to_jsonb(c)::text) from base.cm__carts c where org_id = $1 and to_jsonb(c)::text ilike $2
  union all select 'outbox', md5(o.payload::text) from base.cm__outbox o where org_id = $1 and payload::text ilike $2
  union all select 'request', md5(r.params::text || coalesce(r.outcome::text, '')) from base.cm__gov_requests r where org_id = $1 and (params::text ilike $2 or coalesce(outcome::text, '') ilike $2)
  order by 1, 2`, [w.shop.orgId, like])).rows;
const mentionsA = (rows: { who: string | null }[], a: string) => rows.filter((r) => r.who?.includes(a));

/** `waiting` once `n` backends wait for a lock; `finished` if the writers all finish first (nothing parked them). Never rejects. */
async function parked(w: OrderWorld, writers: Promise<unknown>[], n: number): Promise<"waiting" | "finished"> {
  const done = Promise.all(writers).then(() => "finished" as const, () => "finished" as const);
  const polling = (async () => { for (let i = 0; i < 1000; i++) { if ((await waiting(w)) >= n) return "waiting" as const; await new Promise((r) => setTimeout(r, 10)); } return "finished" as const; })();
  return Promise.race([done, polling]);
}

describe("a writer that stamps a row with a person waits for their erasure", () => {
  test("a draft, a cart and the requests that carry the address are written after the erasure and are stamped with nobody; a repeat has nothing to sweep", async () => {
    const w = await orderWorld("b14window");
    try {
      const A = "window-a@zqr-window.test";
      const a = await mk(w, A, "Zqrwindow");
      const l = await mk(w, "window-l@yqr-window.test", "Yqrlive");
      const d0 = await draft(w, "Yqrd0", {});
      const dl = await draft(w, "Yqrdl", { customerId: l });
      // The erasure parks at its last write: the test holds the row of A's address history, which it deletes at the end. Everything it read is read by then.
      const hold = await holdRow(w, "select 1 from base.cm__customer_emails where org_id = $1 and customer_id = $2 for update", [w.shop.orgId, a]);
      const erasing = redact(w, a);
      await untilWaiting(w, 1);
      // Four writers give A's address to rows while the erasure runs: an existing ownerless draft, a new draft, a live customer's draft, a cart.
      const writers = [
        w.admin("PATCH", `/draft-orders/${d0.id}`, { expectedVersion: d0.version, email: A, note: "Zqrnote typed during", shippingAddress: addr("1 Zqrduring Street", "Zqrduring") }),
        w.admin("POST", "/draft-orders", { email: A, note: "Zqrnote new during", shippingAddress: addr("2 Zqrduring Street", "Zqrnew"), lines: [{ title: "Zqrline during", quantity: 1, priceMinor: 500 }] }),
        w.admin("PATCH", `/draft-orders/${dl.id}`, { expectedVersion: dl.version, email: A, note: "Zqrnote on the live draft" }),
        cartFor(w, "Zqrcartduring", A),
      ];
      try { assert.equal(await parked(w, writers, 5), "waiting", "each writer waits for the erasure of the person whose address it writes"); } finally { await hold.release(); }
      const first = await erasing;
      assert.equal(first.status, 200, JSON.stringify(first.json).slice(0, 200));
      const results = await Promise.all(writers);
      for (const r of results.slice(0, 3) as { status: number; json: unknown }[]) assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json).slice(0, 200));
      // The writes were made after the erasure: they exist, and none of them is stamped with, or labelled for, A.
      const rows = await mentions(w, "%zqr%");
      assert.ok(rows.some((r) => r.k === "draft") && rows.some((r) => r.k === "cart") && rows.some((r) => r.k.startsWith("request:")), "the writes were made");
      assert.deepEqual(mentionsA(rows, a), [], "no row about what was typed during the erasure is stamped with or labelled for the erased person");
      assert.deepEqual((await w.t.pool.query("select 1 from base.cm__draft_orders where org_id = $1 and email_holder_id = $2 union all select 1 from base.cm__carts where org_id = $1 and email_holder_id = $2", [w.shop.orgId, a])).rows, [], "no draft or cart is stamped with A");
      // The repeat is a no-op: it answers with the first request, and changes no row.
      const before = await fingerprint(w, "%zqr%");
      const again = await redact(w, a);
      assert.equal(again.status, 200);
      assert.equal(again.json.alreadyRedacted, true);
      assert.equal(again.json.requestId, first.json.requestId);
      assert.deepEqual(await fingerprint(w, "%zqr%"), before, "a repeat of the erasure has nothing to sweep");
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });

  test("the data export of the next holder of the address does not list what was typed under it before they held it; their erasure takes it", async () => {
    const w = await orderWorld("b14export");
    try {
      const A = "export-a@zqr-window.test";
      const a = await mk(w, A, "Zqrexport");
      const d0 = await draft(w, "Yqrd0", {});
      const hold = await holdRow(w, "select 1 from base.cm__customer_emails where org_id = $1 and customer_id = $2 for update", [w.shop.orgId, a]);
      const erasing = redact(w, a);
      await untilWaiting(w, 1);
      const writers = [
        w.admin("PATCH", `/draft-orders/${d0.id}`, { expectedVersion: d0.version, email: A, note: "Zqrnote typed during", shippingAddress: addr("1 Zqrduring Street", "Zqrduring") }),
        cartFor(w, "Zqrcartduring", A),
      ];
      try { assert.equal(await parked(w, writers, 3), "waiting", "each writer waits for the erasure of the person whose address it writes"); } finally { await hold.release(); }
      assert.equal((await erasing).status, 200);
      await Promise.all(writers);
      // The address passes to a new customer E (an order). Their export lists their own cart, never the one written under the address before they held it.
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: A });
      const e = order.customerId!;
      assert.notEqual(e, a);
      await cartFor(w, "Zqrowncart", A);
      const exp = await exportOf(w, e);
      assert.equal(exp.status, 200, JSON.stringify(exp.json).slice(0, 200));
      const text = JSON.stringify(exp.json);
      assert.ok(text.includes("Zqrowncart"), "their own cart, written while they held the address, is listed");
      assert.ok(!text.includes("Zqrcartduring"), "the cart written under the address before they held it is not");
      assert.ok(!text.includes("Zqrduring") && !text.includes("Zqrnote typed during"), "nor is the draft");
      // Their erasure takes the rows written under the address before they held it (a prospect's rows: nobody held the address then, and they were the next to).
      assert.equal((await redact(w, e)).status, 200);
      assert.deepEqual((await mentions(w, "%zqr%")).filter((r) => !r.k.startsWith("order")), [], "nothing typed under the address is left");
    } finally { await w.done(); }
  });

  test("a row still stamped with an erased person is not nobody's: the next holder's export does not list it and their erasure leaves it; the erased person's repeat sweeps it", async () => {
    const w = await orderWorld("b14erased");
    try {
      const A = "erased-a@zqr-window.test";
      const a = await mk(w, A, "Zqrerased");
      assert.equal((await redact(w, a)).status, 200);
      // A row an earlier version left behind: written under A's address, stamped with A, after A's erasure (it carries A's data and the erased person's stamp).
      const cart = await cartFor(w, "Zqrleftover", "left-over@zqr-window.test");
      await w.t.pool.query("update base.cm__carts set buyer_email = $2, buyer_phone = '+14165550999' where org_id = $1 and token = $3", [w.shop.orgId, A, cart.cart!.credentials.token]);
      await w.t.pool.query("update base.cm__carts set email_holder_id = $2 where org_id = $1 and token = $3", [w.shop.orgId, a, cart.cart!.credentials.token]);
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: A });
      const e = order.customerId!;
      const exp = await exportOf(w, e);
      assert.ok(!JSON.stringify(exp.json).includes("Zqrleftover"), "the export of the next holder does not list a cart stamped with the erased person");
      assert.equal((await redact(w, e)).status, 200);
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__carts where org_id = $1 and email_holder_id = $2 and buyer_email = $3", [w.shop.orgId, a, A])).rows[0].n, 1, "the next holder's erasure leaves it: it is not theirs");
      const again = await redact(w, a);
      assert.equal(again.json.alreadyRedacted, true);
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__carts where org_id = $1 and email_holder_id = $2 and buyer_email is not null", [w.shop.orgId, a])).rows[0].n, 0, "the erased person's own repeat sweeps it by their id");
    } finally { await w.done(); }
  });
});

describe("a draft given to a customer is stamped with that customer", () => {
  test("a leftover stamped with an erased person, given to the customer who now holds the address, is theirs: the erased person's repeat does not take its address", async () => {
    const w = await orderWorld("b14assign");
    try {
      const X = "assign-x@zqr-window.test";
      const a = await mk(w, X, "Zqrassign");
      const d = await draft(w, "Yqrassign", {});
      assert.equal((await redact(w, a)).status, 200);
      // The leftover: a draft that carries X and is stamped with the erased A (the stamp trigger moves the stamp only when the address changes, so set it after).
      await w.t.pool.query("update base.cm__draft_orders set email = $3 where org_id = $1 and id = $2", [w.shop.orgId, d.id, X]);
      await w.t.pool.query("update base.cm__draft_orders set email_holder_id = $3 where org_id = $1 and id = $2", [w.shop.orgId, d.id, a]);
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: X });
      const a2 = order.customerId!;
      const given = await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: a2 });
      assert.equal(given.status, 200, JSON.stringify(given.json).slice(0, 200));
      const [row] = (await w.t.pool.query("select email, customer_id::text c, email_holder_id::text h from base.cm__draft_orders where org_id = $1 and id = $2", [w.shop.orgId, d.id])).rows;
      assert.equal(row.h, a2, "it is stamped with the customer it was given to");
      assert.equal((await redact(w, a)).json.alreadyRedacted, true);
      const [after] = (await w.t.pool.query("select email, customer_id::text c from base.cm__draft_orders where org_id = $1 and id = $2", [w.shop.orgId, d.id])).rows;
      assert.equal(after.email, X, "the new owner's address is still on their draft");
      assert.equal(after.c, a2);
    } finally { await w.done(); }
  });
});

describe("an erasure that waits for the shop's erasure lock", () => {
  const send = (w: OrderWorld, id: string, key: string) => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/customers/${id}/privacy/redact`, {
    method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ force: true, by: "mike", reason: "test" }),
  });
  const holdErasureLock = async (w: OrderWorld) => {
    const gate = await w.t.pool.connect();
    await gate.query("select pg_advisory_lock(hashtextextended($1, 0))", [`erasure:${w.shop.orgId}`]);
    let released = false;
    return { release: async () => { if (released) return; released = true; await gate.query("select pg_advisory_unlock(hashtextextended($1, 0))", [`erasure:${w.shop.orgId}`]); gate.release(); } };
  };
  const withEnv = async (vars: Record<string, string>, run: () => Promise<void>) => {
    const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try { await run(); } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };

  test("it waits for the erasure ahead of it longer than a row lock, and runs", async () => {
    const w = await orderWorld("b14ltwait");
    try {
      const a = await mk(w, "ltwait-a@zqr-window.test", "Zqrltwait");
      // A row lock gives up after 0.7 s here; the erasure lock is waited for for 6 s. The erasure ahead holds the lock for 1.6 s.
      await withEnv({ DATABASE_LOCK_TIMEOUT_MS: "700", ERASURE_LOCK_WAIT_MS: "6000" }, async () => {
        const gate = await holdErasureLock(w);
        try {
          const erasing = redact(w, a);
          await untilWaiting(w, 1);
          await new Promise((r) => setTimeout(r, 1600));
          await gate.release();
          const res = await erasing;
          assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 200));
        } finally { await gate.release(); }
      });
      assert.equal((await w.t.pool.query("select redacted_at is not null erased from base.cm__customers where id = $1", [a])).rows[0].erased, true);
    } finally { await w.done(); }
  });

  test("a wait that runs out is a retryable 409: nothing changed, the request is not failed, and the same request sent again runs", async () => {
    const w = await orderWorld("b14ltgone");
    let gate: Awaited<ReturnType<typeof holdErasureLock>> | undefined;
    try {
      const a = await mk(w, "ltgone-a@zqr-window.test", "Zqrltgone");
      gate = await holdErasureLock(w);
      let first: Response;
      await withEnv({ ERASURE_LOCK_WAIT_MS: "800" }, async () => { first = await send(w, a, "lt-key-1"); });
      const body = await first!.json() as { error?: string; userErrors?: { code: string }[] };
      assert.equal(first!.status, 409, JSON.stringify(body));
      assert.equal(body.userErrors?.[0]?.code, "IN_PROGRESS", "busy, not invalid");
      assert.match(body.error ?? "", /still running.*nothing was changed.*again/i);
      const [req] = (await w.t.pool.query("select status, claimed_at is not null claimed, outcome from base.cm__gov_requests where org_id = $1 and action = 'cm.customers.redact' and idempotency_key = 'lt-key-1'", [w.shop.orgId])).rows;
      assert.equal(req.status, "approved", "not failed for good, not unknown: it did not run");
      assert.equal(req.claimed, false, "the claim is given back");
      assert.equal(req.outcome, null);
      assert.equal((await w.t.pool.query("select redacted_at is not null erased from base.cm__customers where id = $1", [a])).rows[0].erased, false, "nothing was changed");
      await gate.release();
      const second = await send(w, a, "lt-key-1");
      assert.equal(second.status, 200, JSON.stringify(await second.json()).slice(0, 200));
      assert.equal((await w.t.pool.query("select redacted_at is not null erased from base.cm__customers where id = $1", [a])).rows[0].erased, true);
      assert.equal((await w.t.pool.query("select status from base.cm__gov_requests where org_id = $1 and idempotency_key = 'lt-key-1'", [w.shop.orgId])).rows[0].status, "executed");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action = 'cm.customers.redact' and idempotency_key = 'lt-key-1'", [w.shop.orgId])).rows[0].n, 1, "one request");
    } finally { await gate?.release(); await w.done(); }
  });
});

describe("a governed draft write that ran after an erasure scrubbed its stored parameters", () => {
  // The write read its parameters, waited at the customer lock for the erasure, and the erasure scrubbed the stored copy meanwhile. The executor is called with the parameters it read before
  // (`stale`), against a request row whose stored parameters are the scrubbed ones: it runs on the stored ones, or does not run.
  const executors = (w: OrderWorld) => orderExecutors({}, () => {});
  const requestOf = async (w: OrderWorld, id: string) => (await w.t.pool.query("select id::text from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.update' and params ->> 'id' = $2 order by created_at desc limit 1", [w.shop.orgId, id])).rows[0].id as string;
  const ctx = (w: OrderWorld, requestId: string) => ({ db: w.t.db, orgId: w.shop.orgId, requestId, requester: { kind: "admin", id: "test" } as never });

  test("a request the erasure took whole does not run, and writes nothing", async () => {
    const w = await orderWorld("b14scrubbed");
    try {
      const A = "scrubbed-a@zqr-window.test";
      await mk(w, A, "Zqrscrubbed");
      const d = await draft(w, "Yqrscrubbed", {});
      assert.equal((await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, note: "Yqrfirst" })).status, 200);
      const requestId = await requestOf(w, d.id);
      await w.t.pool.query("update base.cm__gov_requests set params = '{\"redacted\": true}' where org_id = $1 and id = $2", [w.shop.orgId, requestId]);
      const stale = { id: d.id, expectedVersion: d.version + 1, body: { email: A, note: "Zqrnote typed", shippingAddress: addr("9 Zqrstale Street", "Zqrstale") } };
      await assert.rejects(executors(w)["cm.draft_order.update"]!(ctx(w, requestId), stale as never), /erased before it ran/);
      const [row] = (await w.t.pool.query("select email, note from base.cm__draft_orders where org_id = $1 and id = $2", [w.shop.orgId, d.id])).rows;
      assert.equal(row.email, null);
      assert.equal(row.note, "Yqrfirst");
    } finally { await w.done(); }
  });

  test("a request the erasure scrubbed only of the address runs on the stored parameters: the address is not written back", async () => {
    const w = await orderWorld("b14shared");
    try {
      const A = "shared-a@zqr-window.test";
      await mk(w, A, "Zqrshared");
      const d = await draft(w, "Yqrshared", {});
      assert.equal((await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, note: "Yqrfirst" })).status, 200);
      const requestId = await requestOf(w, d.id);
      await w.t.pool.query("update base.cm__gov_requests set params = $3::jsonb where org_id = $1 and id = $2", [w.shop.orgId, requestId, JSON.stringify({ id: d.id, expectedVersion: d.version + 1, body: { note: "Yqrstored note" } })]);
      const stale = { id: d.id, expectedVersion: d.version + 1, body: { email: A, note: "Yqrstored note" } };
      const done = await executors(w)["cm.draft_order.update"]!(ctx(w, requestId), stale as never);
      assert.equal(done.status, 200);
      const [row] = (await w.t.pool.query("select email, note from base.cm__draft_orders where org_id = $1 and id = $2", [w.shop.orgId, d.id])).rows;
      assert.equal(row.email, null, "the address the erasure removed from the request is not written");
      assert.equal(row.note, "Yqrstored note");
      assert.ok(!JSON.stringify(done.body).includes(A));
    } finally { await w.done(); }
  });

  test("an outcome that arrives after the erasure of a person the request names keeps the status and not the body", async () => {
    const w = await orderWorld("b14settle");
    try {
      const A = "settle-a@zqr-window.test";
      const a = await mk(w, A, "Zqrsettle");
      const d = await draft(w, "Yqrsettle", {});
      assert.equal((await w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: a, note: "Yqrassign" })).status, 200);
      const requestId = await requestOf(w, d.id);
      assert.equal((await redact(w, a)).status, 200);
      // The state the erasure leaves a request that has run and is not settled yet: runnable, no outcome. The caller holds the result it got.
      await w.t.pool.query("update base.cm__gov_requests set status = 'approved', outcome = null where org_id = $1 and id = $2", [w.shop.orgId, requestId]);
      const held = { ok: true as const, detail: { status: 200, body: { draftOrder: { email: A, note: "Zqrnote typed" } } } };
      const settled = await settleRequest(w.t.db, "standalone", w.shop.orgId, requestId, held);
      assert.equal(settled.status, "executed");
      const rows = (await w.t.pool.query("select outcome::text o from base.cm__gov_requests where org_id = $1 and id = $2 union all select detail::text from base.cm__gov_receipts where org_id = $1 and request_id = $2 and event = 'executed'", [w.shop.orgId, requestId])).rows;
      assert.ok(rows.every((r) => !String(r.o).toLowerCase().includes("zqr")), "neither the outcome nor its receipt carries what the caller held");
      assert.ok(rows.some((r) => String(r.o).includes("redacted") && String(r.o).includes("200")));
    } finally { await w.done(); }
  });
});
