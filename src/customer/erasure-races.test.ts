// Erasure against writers that run at the same moment. Each test parks one transaction deterministically (a row lock or an advisory lock that the test holds, never a sleep),
// lets the other writer run through the real admin or cart route, then lets the first go on, and looks at the rows. Real Postgres, real flows.
//   F1: erasure locks the drafts and carts it is about to wipe, and wipes only the ones still theirs when it does.
//   F2: a draft cannot be given to a customer whose erasure is running.
//   F3: a request shared with another customer loses the erased person's values by who held the address when the OUTCOME was written (not when the request was made).
//   F5: an app's events are about the shop: no customer's erasure touches them.
// A replacement report for Base records the later outcome. See erasure-lock-order.test.ts for lock ordering.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { writeCart } from "../cart/cart.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import { deliverDue, reportOutcome } from "../governance/outcome-outbox.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { addr, draft, erase, holdRow, idOf, mk, pause, settledOrWaiting, untilWaiting } from "./erasure-test-support.ts";

const buyer = (tok: string, email: string) => ({ email, phone: "+14165550777", deliveryAddressPreferences: [{ deliveryAddress: { firstName: tok, lastName: `${tok}last`, address1: `1 ${tok} Street`, city: "Toronto", province: "ON", zip: "M5V 2T6", country: "CA" } }] });
async function cart(w: OrderWorld, identity?: unknown) {
  const r = await writeCart((w.shop as any).ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }], ...(identity ? { buyerIdentity: identity } : {}) } } as any);
  assert.deepEqual(r.userErrors, []);
  return `gid://shopify/Cart/${r.cart!.credentials.token}?key=${r.cart!.credentials.key}`;
}
async function setBuyer(w: OrderWorld, gid: string, identity: unknown) {
  const r = await writeCart((w.shop as any).ctx, { kind: "buyer", buyerIdentity: identity } as any, gid);
  assert.deepEqual(r.userErrors, []);
}

describe("erasure wipes only the drafts and carts that are still theirs when it does", () => {
  test("a draft given to another customer while the erasure runs is not wiped", async () => {
    const w = await orderWorld("b12f1draft");
    try {
      const a = await mk(w, "f1d-a@zqr-erase.test", "Zqrfirst");
      const b = await mk(w, "f1d-b@zqr-erase.test", "Yqrsecond");
      const d = await draft(w, "Zqrdraft", { customerId: a });
      const [{ id: createRequest }] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.create' and outcome::text like $2", [w.shop.orgId, `%${d.id}%`])).rows;
      // The erasure has read the drafts that are A's; it is parked on the request that made this one (which it scrubs next); the staff then give the draft to B.
      const hold = await holdRow(w, "select 1 from base.cm__gov_requests where org_id = $1 and id = $2 for update", [w.shop.orgId, createRequest]);
      const erasing = erase(w, a);
      await untilWaiting(w, 1);
      const reassigning = w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: b, note: "Yqrnote given to B", shippingAddress: addr("1 Yqrb Street", "Yqrb") });
      await settledOrWaiting(w, reassigning, 2);
      await hold.release();
      await erasing;
      const res = await reassigning;
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const row = (await w.t.pool.query("select customer_id = $2 as is_b, email, note, shipping_address::text addr from base.cm__draft_orders where id = $1", [d.id, b])).rows[0];
      assert.equal(row.is_b, true, "the draft is B's");
      assert.equal(row.email, "f1d-b@zqr-erase.test", "it carries B's address");
      assert.equal(row.note, "Yqrnote given to B", "B's note stays");
      assert.ok(row.addr.includes("1 Yqrb Street"), "B's street stays");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__draft_orders where org_id = $1 and (note like '%Zqr%' or email like '%f1d-a@%' or shipping_address::text like '%Zqr%')", [w.shop.orgId])).rows[0].n, 0, "nothing of A is left on any draft");
    } finally { await w.done(); }
  });

  test("a cart whose address is changed to another customer's while the erasure runs is not wiped", async () => {
    const w = await orderWorld("b12f1cart");
    try {
      const A = "f1c-a@zqr-erase.test";
      const B = "f1c-b@zqr-erase.test";
      const a = await mk(w, A, "Zqrcarta");
      await mk(w, B, "Yqrcartb");
      const gid = await cart(w, buyer("Zqrcartbuyer", A));
      // The writer that gives the cart B's address is parked, inside its transaction and after it changed the row, by a trigger of this test database that waits for an advisory lock of the test.
      await w.t.pool.query(`create or replace function base.zz_park() returns trigger language plpgsql as $f$ begin perform pg_advisory_xact_lock(4242); return new; end $f$`);
      await w.t.pool.query(`create trigger zz_park after update of buyer_email on base.cm__carts for each row when (lower(new.buyer_email) = '${B}') execute function base.zz_park()`);
      const gate = await w.t.pool.connect();
      await gate.query("select pg_advisory_lock(4242)");
      const retyping = setBuyer(w, gid, buyer("Yqrcartbuyer", B));
      await untilWaiting(w, 1);
      const erasing = erase(w, a);
      await untilWaiting(w, 2);
      await gate.query("select pg_advisory_unlock(4242)"); gate.release();
      await Promise.all([retyping, erasing]);
      const rows = (await w.t.pool.query("select buyer_email, delivery_address::text addr from base.cm__carts where org_id = $1", [w.shop.orgId])).rows;
      assert.deepEqual(rows.map((r) => r.buyer_email), [B], "the cart is B's, with B's address");
      assert.ok(rows[0].addr.includes("Yqrcartbuyer"), "and B's delivery address");
      assert.equal(JSON.stringify(rows).includes("Zqr"), false, "nothing of A is left on it");
    } finally { await w.done(); }
  });
});

describe("a draft is not given to a customer whose erasure is running", () => {
  test("giving a draft to A while A is being erased is refused, and A's address does not reach the draft, its events or its request", async () => {
    const w = await orderWorld("b12f2");
    try {
      const A = "f2-a@zqr-erase.test";
      const a = await mk(w, A, "Zqrerased");
      const b = await mk(w, "f2-b@zqr-erase.test", "Yqrbystander");
      const d = await draft(w, "Yqrdraft", { customerId: b });
      // The erasure of A has taken A's row and is parked on A's address history (the last thing it deletes).
      const hold = await holdRow(w, "select 1 from base.cm__customer_emails where org_id = $1 and customer_id = $2 for update", [w.shop.orgId, a]);
      const erasing = erase(w, a);
      await untilWaiting(w, 1);
      const giving = w.admin("PATCH", `/draft-orders/${d.id}`, { expectedVersion: d.version, customerId: a, note: "Zqrnote for A" });
      await settledOrWaiting(w, giving, 2);
      await hold.release();
      await erasing;
      const res = await giving;
      assert.equal(res.status, 409, JSON.stringify(res.json));
      const row = (await w.t.pool.query("select customer_id = $2 as is_b, email, note from base.cm__draft_orders where id = $1", [d.id, b])).rows[0];
      assert.deepEqual([row.is_b, row.email, row.note], [true, "f2-b@zqr-erase.test", "dnote-Yqrdraft"], "the draft stays B's, as it was");
      const holders = (await w.t.pool.query(`select 'draft' k from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text like $2
        union all select 'outbox' from base.cm__outbox where org_id = $1 and payload::text like $2 union all select 'request' from base.cm__gov_requests where org_id = $1 and (params::text like $2 or coalesce(outcome::text, '') like $2)`, [w.shop.orgId, `%${A}%`])).rows;
      assert.deepEqual(holders, [], "A's address is nowhere");
      // The repeated erasure has nothing to find.
      const again = await w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "again" });
      assert.equal(again.status, 200);
      assert.equal(again.json.alreadyRedacted, true);
    } finally { await w.done(); }
  });
});

describe("a shared request is scrubbed by who held the address when its outcome was written", () => {
  test("a held request approved after the address changed hands: erasing the new holder takes their address from the outcome and the receipts, and leaves the old holder's in the parameters", async () => {
    const w = await orderWorld("b12f3route");
    try {
      const X = "f3-x@zqr-erase.test";
      const x1 = await mk(w, X, "Zqrfirstholder");
      const b = await mk(w, "f3-b@zqr-erase.test", "Yqrowner");
      const d = await draft(w, "Yqrf3", { customerId: b });
      const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
      const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
      const held = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/draft-orders/${d.id}`, { method: "PATCH", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json", "x-archway-approval": "required" },
        body: JSON.stringify({ expectedVersion: d.version, email: X }) });
      assert.equal(held.status, 202, await held.clone().text());
      const [{ id: requestId }] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.update' and status = 'pending'", [w.shop.orgId])).rows;
      await pause();
      await w.ok("PATCH", `/customers/${x1}`, { expectedVersion: (await w.admin("GET", `/customers/${x1}`)).json.version, email: "f3-x1new@zqr-erase.test" });
      await pause();
      const x2 = await mk(w, X, "Zqrsecondholder");
      await pause();
      await w.ok("POST", `/approvals/${requestId}/approve`, {});
      const mentions = async () => (await w.t.pool.query(`select (params::text like $2) as in_params, (coalesce(outcome::text, '') like $2) as in_outcome, (coalesce(execution_result::text, '') like $2) as in_result,
        (select count(*)::int from base.cm__gov_receipts g where g.request_id = r.id and coalesce(g.detail::text, '') like $2) as in_receipts from base.cm__gov_requests r where id = $1`, [requestId, `%${X}%`])).rows[0];
      const before = await mentions();
      assert.ok(before.in_outcome || before.in_result || before.in_receipts > 0, `the request ran with the address in its answer: ${JSON.stringify(before)}`);
      await erase(w, x2);
      const after = await mentions();
      assert.deepEqual([after.in_outcome, after.in_result, after.in_receipts], [false, false, 0], "the address is gone from what the request answered and from its receipts");
      assert.equal(after.in_params, before.in_params, "the parameters, written while the first holder held the address, are not the second holder's");
    } finally { await w.done(); }
  });

  test("an outcome queued for Base, written after the address changed hands, loses the new holder's address; the owner's values stay", async () => {
    const w = await orderWorld("b12f3base");
    try {
      const X = "f3b-x@zqr-erase.test";
      // The request is made before the address changes hands (its `now`), but is recorded after the customer writes: a request that Base still holds pauses the shop's local writes.
      const madeAt = new Date();
      await pause();
      const x1 = await mk(w, X, "Zqrbfirst");
      const b = await mk(w, "f3b-b@zqr-erase.test", "Yqrbowner");
      await pause();
      await w.ok("PATCH", `/customers/${x1}`, { expectedVersion: (await w.admin("GET", `/customers/${x1}`)).json.version, email: "f3b-x1new@zqr-erase.test" });
      await pause();
      const x2 = await mk(w, X, "Zqrbsecond");
      await pause();
      const queued = await insertRequest(w.t.db, "base", { orgId: w.shop.orgId, action: "cm.draft_order.update", params: { id: randomUUID(), body: { customerId: b, note: "Yqrparamnote" } }, paramsSha256: randomUUID(),
        movesMoney: false, level: 1, requester: { kind: "person", id: randomUUID(), display: "S", role: "staff", orgId: w.shop.orgId }, idempotencyKey: randomUUID(), status: "approved", executor: "commerce",
        approval: "policy", reason: "r", baseRequestId: `breq_${randomUUID()}`, now: madeAt } as any);
      await w.t.pool.query("update base.cm__gov_requests set executor = 'base' where org_id = $1 and id = $2", [w.shop.orgId, queued.id]);
      const outcome = { ok: true, detail: { status: 200, body: { draft_order: { id: 1, email: X, customer: { id: b, first_name: "Yqrbowner" }, note: "Yqroutnote" } } } };
      await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: queued.id }, outcome as any, async () => ({ kind: "unavailable", code: "down", message: "Base was down" }) as any, () => new Date(), 1000);
      const [labels] = (await w.t.pool.query("select subject_customer_ids::text[] s from base.cm__gov_requests where id = $1", [queued.id])).rows;
      assert.ok(labels.s.includes(x2) && labels.s.includes(b), `the request names both customers: ${JSON.stringify(labels)}`);
      await erase(w, x2);
      const sent: string[] = [];
      await deliverDue(w.t.db, async (_id: string, o: unknown) => { sent.push(JSON.stringify(o)); return null; }, () => new Date(Date.now() + 3_600_000), { orgId: w.shop.orgId });
      const stored = JSON.stringify((await w.t.pool.query("select params, outcome from base.cm__gov_requests where id = $1", [queued.id])).rows[0]);
      assert.equal(sent.length, 1, "Base is told once");
      for (const text of [...sent, stored]) {
        assert.equal(text.includes(X), false, `the new holder's address is gone: ${text}`);
        assert.ok(text.includes("Yqrbowner"), `the owner's values stay: ${text}`);
      }
    } finally { await w.done(); }
  });
});

describe("a Base report that replaces another is the outcome of the later time", () => {
  test("a final outcome that replaces a queued 'unknown' one loses the address of whoever held it when it replaced it", async () => {
    const w = await orderWorld("b13f3q");
    try {
      const X = "f3q-x@zqr-erase.test";
      const x1 = await mk(w, X, "Zqrqfirst");
      const x2 = await mk(w, "f3q-x2tmp@zqr-erase.test", "Zqrqsecond");
      const b = await mk(w, "f3q-b@zqr-erase.test", "Yqrqowner");
      const d = await draft(w, "Yqrf3q", { customerId: b });
      const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
      const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
      const held = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/draft-orders/${d.id}`, { method: "PATCH", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json", "x-archway-approval": "required" },
        body: JSON.stringify({ expectedVersion: d.version, email: X }) });
      assert.equal(held.status, 202, await held.clone().text());
      const [{ id: requestId }] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.update' and status = 'pending'", [w.shop.orgId])).rows;
      await w.t.pool.query("update base.cm__gov_requests set status = 'approved', decided_at = now(), executor = 'base', base_request_id = 'breq_' || gen_random_uuid() where org_id = $1 and id = $2", [w.shop.orgId, requestId]);
      const down = async () => ({ kind: "unavailable", code: "down", message: "Base was down" }) as any;
      const key = { orgId: w.shop.orgId, requestId };
      // Base is down. The first report is "outcome unknown", queued while the first customer holds the address.
      await pause();
      await reportOutcome(w.t.db, key, { unknown: true, reason: "the draft write timed out" } as any, down, () => new Date(), 1000);
      // The address changes hands.
      await pause();
      // (In Base mode the shop takes local writes while Base is down; this standalone world pauses them, so the handover is written by SQL: the history trigger records it the same way.)
      await w.t.pool.query("update base.cm__customers set email = 'f3q-x1new@zqr-erase.test', updated_at = clock_timestamp() where org_id = $1 and id = $2", [w.shop.orgId, x1]);
      await pause();
      await w.t.pool.query("update base.cm__customers set email = $3, updated_at = clock_timestamp() where org_id = $1 and id = $2", [w.shop.orgId, x2, X]);
      await pause();
      // The retry ends it: its outcome names the address, and replaces the queued one.
      const outcome = { ok: true, detail: { status: 200, body: { draftOrder: { id: d.id, customerId: b, email: X, note: "Yqrqoutnote" } } } };
      await reportOutcome(w.t.db, key, outcome as any, down, () => new Date(), 1000);
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__gov_outcome_outbox where request_id = $1 and outcome::text like $2", [requestId, `%${X}%`])).rows[0].n, 1, "the report waiting for Base names the address");
      await erase(w, x2);
      const sent: string[] = [];
      await deliverDue(w.t.db, async (_id: string, o: unknown) => { sent.push(JSON.stringify(o)); return null; }, () => new Date(Date.now() + 3_600_000), { orgId: w.shop.orgId });
      assert.equal(sent.length, 1, "Base is told once");
      assert.equal(sent[0].includes(X), false, `the report to Base does not carry the erased person's address: ${sent[0]}`);
      assert.ok(sent[0].includes("Yqrqoutnote"), "and keeps what is not theirs");
    } finally { await w.done(); }
  });
  test("a retry of the same outcome keeps the time it was written", async () => {
    const w = await orderWorld("b13f3retry");
    try {
      const madeAt = new Date();
      const b = await mk(w, "f3r-b@zqr-erase.test", "Yqrretry");
      const queued = await insertRequest(w.t.db, "base", { orgId: w.shop.orgId, action: "cm.draft_order.update", params: { id: randomUUID(), body: { customerId: b } }, paramsSha256: randomUUID(),
        movesMoney: false, level: 1, requester: { kind: "person", id: randomUUID(), display: "S", role: "staff", orgId: w.shop.orgId }, idempotencyKey: randomUUID(), status: "approved", executor: "commerce",
        approval: "policy", reason: "r", baseRequestId: `breq_${randomUUID()}`, now: madeAt } as any);
      await w.t.pool.query("update base.cm__gov_requests set executor = 'base' where org_id = $1 and id = $2", [w.shop.orgId, queued.id]);
      const down = async () => ({ kind: "unavailable", code: "down", message: "Base was down" }) as any;
      const at = async () => (await w.t.pool.query("select created_at from base.cm__gov_outcome_outbox where request_id = $1", [queued.id])).rows[0].created_at as Date;
      const outcome = { ok: true, detail: { status: 200, body: { draft_order: { id: 1 } } } };
      await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: queued.id }, outcome as any, down, () => new Date(), 1000);
      const first = await at();
      await pause();
      await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: queued.id }, outcome as any, down, () => new Date(), 1000);
      assert.equal((await at()).getTime(), first.getTime(), "the outcome did not change, so neither did its time");
    } finally { await w.done(); }
  });
});

describe("an app's events are about the shop, not a customer", () => {
  test("erasing the customer who now holds the shop's old address leaves the app/uninstalled event as it was", async () => {
    const w = await orderWorld("b12f5", { events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false } });
    try {
      const OLD = "f5-shop@zqr-erase.test";
      await w.ok("PATCH", "/shop/details", { contactEmail: OLD }, 200);
      const made = await w.ok("POST", "/apps", { title: "Leaver", kind: "custom", scopes: ["read_products"] }, 201);
      await w.ok("POST", `/apps/${made.app.id}/install`, {});
      await w.ok("POST", `/apps/${made.app.id}/uninstall`, {});
      await w.ok("PATCH", "/shop/details", { contactEmail: "f5-new@zqr-erase.test" }, 200);
      await pause();
      const c = await mk(w, OLD, "Zqrshopcust");
      const rows = async () => (await w.t.pool.query(`select 'o' || id::text k, payload::text v from base.cm__outbox where org_id = $1 and topic like 'app/%'
        union all select 'r' || id::text, to_jsonb(r)::text from base.cm__gov_requests r where org_id = $1 and action like 'cm.app.%' order by 1`, [w.shop.orgId])).rows;
      const before = await rows();
      assert.ok(before.some((r) => r.v.includes(OLD)), "the app's event carries the shop's old address");
      await erase(w, c);
      assert.deepEqual(await rows(), before, "none of the app rows changed");
    } finally { await w.done(); }
  });
});
