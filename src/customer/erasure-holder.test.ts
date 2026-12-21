// Erasure uses the address holder at the time of the address write (db/0622, `email_holder_id`). It ignores the row creation time.
// Rows about the shop are never a customer's, by their kind (db/0623: cm_about_shop), whatever address the shop used then; a customer who uses a staff address is erased and suppressed
// like any other; a request shared with another customer loses only the erased person's values, also in what is still queued for Base; a draft given to another customer takes that
// customer's address, and completing a draft never makes an erased address a customer again. Real Postgres, real flows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import { deliverDue, reportOutcome } from "../governance/outcome-outbox.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { shopDetails } from "./erasure-test-support.ts";
import { emailHash, redactCustomer } from "./privacy.ts";

const pause = () => new Promise((r) => setTimeout(r, 20));
const idOf = (r: any) => String(r.customer?.id ?? r.id);
const addr = (street: string, first: string) => ({ address1: street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: first });
const erase = (w: OrderWorld, id: string) => withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, id, { by: "mike", reason: "test" }, true, new Date()));
const mk = async (w: OrderWorld, email: string, first: string) => idOf(await w.ok("POST", "/customers", { email, firstName: first, note: `cnote-${first}` }, 201));
async function setEmail(w: OrderWorld, id: string, email: string) {
  const got = (await w.admin("GET", `/customers/${id}`)).json;
  await w.ok("PATCH", `/customers/${id}`, { expectedVersion: got.version, email });
}
const draft = async (w: OrderWorld, tok: string, body: Record<string, unknown>) =>
  (await w.ok("POST", "/draft-orders", { note: `dnote-${tok}`, shippingAddress: addr(`1 ${tok} Street`, tok), lines: [{ title: `dline-${tok}`, quantity: 1, priceMinor: 500 }], ...body }, 201)).draftOrder;
async function patchDraft(w: OrderWorld, id: string, body: Record<string, unknown>) {
  const cur = (await w.admin("GET", `/draft-orders/${id}`)).json.draftOrder;
  return (await w.ok("PATCH", `/draft-orders/${id}`, { expectedVersion: cur.version, ...body })).draftOrder;
}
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
const draftRow = async (w: OrderWorld, id: string) => (await w.t.pool.query("select email, note, to_jsonb(d)::text j from base.cm__draft_orders d where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];
const cartByNote = async (w: OrderWorld, tok: string) => (await w.t.pool.query("select buyer_email, to_jsonb(c)::text j from base.cm__carts c where org_id = $1 and delivery_address::text like $2", [w.shop.orgId, `%${tok}%`])).rows;

describe("a cart or draft is the customer's who held its address when it was written", () => {
  test("a draft made before a handover and given the new holder's address after it: erasing the old holder leaves it, erasing the new holder takes it", async () => {
    const w = await orderWorld("b11draft");
    try {
      const X = "handover-x@zqh-erase.test";
      const a = await mk(w, X, "Zqholda");
      const d = await draft(w, "Yqhdraft", { email: "walkin@zqh-erase.test" });
      await pause();
      await setEmail(w, a, "handover-a2@zqh-erase.test");
      await pause();
      const b = await mk(w, X, "Yqhnewb");
      await pause();
      await patchDraft(w, d.id, { email: X });
      const before = await draftRow(w, d.id);
      const [{ id: createReq }] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.create' and outcome::text like $2", [w.shop.orgId, `%${d.id}%`])).rows;
      await erase(w, a);
      assert.equal((await draftRow(w, d.id)).j, before.j, "the draft, given the address while B held it, is not the old holder's");
      await erase(w, b);
      const after = await draftRow(w, d.id);
      assert.deepEqual([after.email, after.note], [null, null], "it is the new holder's, and goes with them");
      const created = (await w.t.pool.query("select params, outcome from base.cm__gov_requests where id = $1", [createReq])).rows;
      assert.equal(JSON.stringify(created[0]).match(/Yqhdraft|walkin@/), null, "the request that made the draft, which names it only in its answer, goes with it");
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });

  test("a cart opened before a handover, the buyer typed the address after it: erasing the old holder leaves it, erasing the new holder takes it", async () => {
    const w = await orderWorld("b11cart");
    try {
      const X = "cart-x@zqh-erase.test";
      const a = await mk(w, X, "Zqhcarta");
      const gid = await cart(w);
      await pause();
      await setEmail(w, a, "cart-a2@zqh-erase.test");
      await pause();
      const b = await mk(w, X, "Yqhcartb");
      await pause();
      await setBuyer(w, gid, buyer("Yqhcartbuyer", X));
      const [before] = await cartByNote(w, "Yqhcartbuyer");
      assert.equal(before.buyer_email, X);
      await erase(w, a);
      assert.deepEqual((await cartByNote(w, "Yqhcartbuyer")).map((r) => r.j), [before.j], "the cart, whose address was typed while B held it, is not the old holder's");
      await erase(w, b);
      assert.deepEqual(await cartByNote(w, "Yqhcartbuyer"), [], "it is the new holder's, and its address goes with them");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__carts where org_id = $1 and buyer_email = $2", [w.shop.orgId, X])).rows[0].n, 0);
    } finally { await w.done(); }
  });
});

describe("rows about the shop and staff addresses", () => {
  test("an address the shop used earlier, now a customer's: erasing that customer leaves the shop's requests, receipts and a pending agent request as they were", async () => {
    const w = await orderWorld("b11oldshop");
    try {
      const OLD = "oldshop@zqh-shop.test";
      await shopDetails(w, { contactEmail: OLD, staffNotificationAddresses: [OLD] });
      await w.ok("PATCH", "/shop", { name: "Yqhshop Name" }, 200);
      const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
      const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
      const pending = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/shop/details`, { method: "PATCH", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Yqhshop Held", contactEmail: OLD }) });
      assert.equal(pending.status, 202, await pending.clone().text());
      await shopDetails(w, { contactEmail: "newshop@zqh-shop.test", staffNotificationAddresses: ["other@zqh-shop.test"] });
      await pause();
      const n = await mk(w, OLD, "Zqhshopcust");
      const shopRows = async () => (await w.t.pool.query(`select 'r' || id::text k, to_jsonb(r)::text v from base.cm__gov_requests r where org_id = $1 and action like 'cm.shop%'
        union all select 'c' || g.id::text, to_jsonb(g)::text from base.cm__gov_receipts g join base.cm__gov_requests r on r.org_id = g.org_id and r.id = g.request_id where g.org_id = $1 and r.action like 'cm.shop%'
        union all select 'o' || id::text, to_jsonb(o)::text from base.cm__outbox o where org_id = $1 and topic like 'shop/%' order by 1`, [w.shop.orgId])).rows;
      const before = await shopRows();
      assert.ok(before.filter((r) => r.v.includes(OLD)).length >= 3, "the shop's rows carry its old address");
      await erase(w, n);
      assert.deepEqual(await shopRows(), before, "erasing the customer who holds the shop's old address changes none of the shop's rows");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action like 'cm.shop%' and status = 'pending' and params ->> 'redacted' is null", [w.shop.orgId])).rows[0].n, 1,
        "the agent's request still waits with its parameters");
    } finally { await w.done(); }
  });

  test("a customer whose address is on the staff list: their draft and cart go, and the address is suppressed", async () => {
    const w = await orderWorld("b11staff");
    try {
      const S = "staffer@zqh-staff.test";
      await shopDetails(w, { staffNotificationAddresses: [S] });
      const a = await mk(w, S, "Zqhstaffcust");
      await pause();
      const d = await draft(w, "Zqhstaffdraft", { email: S });
      await cart(w, buyer("Zqhstaffcart", S));
      await erase(w, a);
      const row = await draftRow(w, d.id);
      assert.deepEqual([row.email, row.note], [null, null], "the draft made with their address while they held it is theirs");
      assert.deepEqual(await cartByNote(w, "Zqhstaffcart"), [], "and the cart");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = $2", [w.shop.orgId, emailHash(S)])).rows[0].n, 1, "the address is suppressed");
      assert.deepEqual((await w.t.pool.query("select staff_notification_addresses s from base.cm__shops where org_id = $1", [w.shop.orgId])).rows[0].s, [S], "the shop's staff list is the shop's: it stays");
    } finally { await w.done(); }
  });
});

describe("a request that names two customers, its answer queued for Base", () => {
  test("erasing one takes their values from the request and from what Base will be told, and keeps the other's", async () => {
    const w = await orderWorld("b11shared");
    try {
      const a = await mk(w, "zqh-one@zqh-shared.test", "Zqhonefirst");
      const b = await mk(w, "yqh-two@zqh-shared.test", "Yqhtwofirst");
      const queued = await insertRequest(w.t.db, "base", { orgId: w.shop.orgId, action: "cm.customer.merge", params: { customerOneId: b, customerTwoId: a, note: "Zqhparamnote" }, paramsSha256: randomUUID(),
        movesMoney: false, level: 1, requester: { kind: "person", id: randomUUID(), display: "S", role: "staff", orgId: w.shop.orgId }, idempotencyKey: randomUUID(), status: "approved", executor: "commerce",
        approval: "policy", reason: "r", baseRequestId: `breq_${randomUUID()}`, now: new Date() } as any);
      await w.t.pool.query("update base.cm__gov_requests set executor = 'base' where org_id = $1 and id = $2", [w.shop.orgId, queued.id]);
      const outcome = { ok: true, detail: { status: 200, body: { customers: [{ id: a, email: "zqh-one@zqh-shared.test", firstName: "Zqhonefirst", note: "Zqhoutnote" }, { id: b, email: "yqh-two@zqh-shared.test", firstName: "Yqhtwofirst" }] } } };
      await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: queued.id }, outcome as any, async () => ({ kind: "unavailable", code: "down", message: "Base was down" }) as any, () => new Date(), 1000);
      const [labels] = (await w.t.pool.query("select subject_customer_ids::text[] s from base.cm__gov_requests where id = $1", [queued.id])).rows;
      assert.deepEqual([...labels.s].sort(), [a, b].sort(), "the request names both");
      await erase(w, a);
      const sent: string[] = [];
      await deliverDue(w.t.db, async (_id: string, o: unknown) => { sent.push(JSON.stringify(o)); return null; }, () => new Date(Date.now() + 3_600_000), { orgId: w.shop.orgId });
      const req = JSON.stringify((await w.t.pool.query("select params, outcome from base.cm__gov_requests where id = $1", [queued.id])).rows[0]);
      for (const text of [...sent, req]) {
        assert.deepEqual(text.match(/Zqh[a-z]+|zqh-one@/g), null, `nothing of the erased customer: ${text}`);
        assert.ok(text.includes("Yqhtwofirst") && text.includes("yqh-two@zqh-shared.test"), `the other customer's values stay: ${text}`);
      }
      assert.equal(sent.length, 1, "Base is told once");
    } finally { await w.done(); }
  });
});

describe("a draft given to another customer, and an erased address on a draft", () => {
  test("a draft reassigned by customer id takes the new customer's address; erasing the first customer leaves the new customer's draft", async () => {
    const w = await orderWorld("b11reassign");
    try {
      const a = await mk(w, "zqh-first@zqh-draft.test", "Zqhfirst");
      const b = await mk(w, "yqh-second@zqh-draft.test", "Yqhsecond");
      const d = await draft(w, "Zqhreassign", { customerId: a });
      assert.equal(d.email, "zqh-first@zqh-draft.test");
      const moved = await patchDraft(w, d.id, { customerId: b });
      assert.deepEqual([moved.customerId, moved.email], [b, "yqh-second@zqh-draft.test"], "the draft takes B's address");
      await erase(w, a);
      const listed = JSON.stringify((await w.admin("GET", `/draft-orders/${d.id}`)).json);
      assert.equal(listed.includes("zqh-first@"), false, "the draft no longer shows A's address");
      assert.ok(listed.includes("yqh-second@zqh-draft.test"));
    } finally { await w.done(); }
  });

  test("a draft of another customer that was given A's address while A held it: erasing A takes the address from it and keeps the rest", async () => {
    const w = await orderWorld("b11otherdraft");
    try {
      const a = await mk(w, "zqo-first@zqo-draft.test", "Zqofirst");
      const b = await mk(w, "yqo-second@zqo-draft.test", "Yqosecond");
      const d = await draft(w, "Yqoother", { customerId: b, email: "zqo-first@zqo-draft.test" });
      assert.deepEqual([d.customerId, d.email], [b, "zqo-first@zqo-draft.test"], "the staff gave B's draft A's address");
      await erase(w, a);
      const after = await draftRow(w, d.id);
      assert.equal(after.email, null, "A's address is gone from B's draft");
      assert.equal(after.note, "dnote-Yqoother", "the rest of B's draft stays");
      assert.ok(after.j.includes("1 Yqoother Street"));
    } finally { await w.done(); }
  });

  test("completing a draft that carries an erased address is refused, and no customer is made with it", async () => {
    const w = await orderWorld("b11complete");
    try {
      const X = "zqh-gone@zqh-draft.test";
      const a = await mk(w, X, "Zqhgone");
      await erase(w, a);
      const d = await draft(w, "Zqhwalkin", { email: X });
      const res = await w.admin("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version, paymentPending: true });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__customers where org_id = $1 and lower(email) = $2", [w.shop.orgId, X])).rows[0].n, 0, "no live customer holds the erased address");
    } finally { await w.done(); }
  });
});
